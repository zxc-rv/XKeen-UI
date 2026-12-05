use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};
use tokio::fs;
use tokio::io::AsyncWriteExt;

#[derive(Debug, Deserialize, Serialize)]
pub struct Journal {
    #[serde(default)]
    pub config_name: Option<String>,
    pub previous_config: Option<String>,
    pub previous_metadata: Option<String>,
    pub was_running: bool,
}

pub struct SubscriptionFiles {
    pub config: PathBuf,
    pub metadata: PathBuf,
    pub journal: PathBuf,
}

pub async fn read_optional(path: &Path) -> io::Result<Option<String>> {
    match fs::read_to_string(path).await {
        Ok(content) => Ok(Some(content)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

async fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        fs::File::open(parent).await?.sync_all().await?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub async fn write_atomic(path: &Path, content: &str) -> io::Result<()> {
    let temporary = path.with_extension("pending");
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    options.mode(0o600);
    // Each subscription transaction holds the same writer lock, so the only
    // pending file can be a leftover from an interrupted write.
    remove_if_present(&temporary).await?;
    let mut file = options.open(&temporary).await?;
    file.write_all(content.as_bytes()).await?;
    file.sync_all().await?;
    drop(file);
    fs::rename(&temporary, path).await?;
    sync_directory(path).await
}

pub(super) async fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path).await {
        Ok(()) => sync_directory(path).await,
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

impl SubscriptionFiles {
    pub async fn prepare(&self, was_running: bool) -> io::Result<Journal> {
        if read_optional(&self.journal).await?.is_some() {
            return Err(io::Error::other("Предыдущее обновление требует восстановления"));
        }
        let journal = Journal {
            config_name: self
                .config
                .file_name()
                .and_then(|name| name.to_str())
                .map(str::to_owned),
            previous_config: read_optional(&self.config).await?,
            previous_metadata: read_optional(&self.metadata).await?,
            was_running,
        };
        write_atomic(&self.journal, &serde_json::to_string(&journal)?).await?;
        Ok(journal)
    }

    pub async fn read_journal(&self) -> io::Result<Option<Journal>> {
        read_optional(&self.journal)
            .await?
            .map(|value| serde_json::from_str(&value).map_err(io::Error::from))
            .transpose()
    }

    pub async fn restore_files(&self, journal: &Journal) -> io::Result<()> {
        for (path, previous) in [
            (&self.config, &journal.previous_config),
            (&self.metadata, &journal.previous_metadata),
        ] {
            match previous {
                Some(content) => write_atomic(path, content).await?,
                None => remove_if_present(path).await?,
            }
        }
        Ok(())
    }

    pub async fn commit(&self) -> io::Result<()> {
        remove_if_present(&self.journal).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn restores_replaced_config_and_removes_new_metadata() {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "xkeen-transaction-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&dir).await.unwrap();
        let files = SubscriptionFiles {
            config: dir.join("config.json"),
            metadata: dir.join("metadata.json"),
            journal: dir.join("journal.json"),
        };
        write_atomic(&files.config, "old").await.unwrap();
        files.prepare(true).await.unwrap();
        assert!(files.prepare(false).await.is_err());
        write_atomic(&files.config, "new").await.unwrap();
        write_atomic(&files.metadata, "metadata").await.unwrap();
        let journal = files.read_journal().await.unwrap().unwrap();
        assert!(journal.was_running);
        files.restore_files(&journal).await.unwrap();
        assert_eq!(read_optional(&files.config).await.unwrap().as_deref(), Some("old"));
        assert!(read_optional(&files.metadata).await.unwrap().is_none());
        files.commit().await.unwrap();
        assert!(files.read_journal().await.unwrap().is_none());
        fs::remove_file(&files.config).await.unwrap();
        fs::remove_dir(dir).await.unwrap();
    }
}
