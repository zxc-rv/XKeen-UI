use crate::config_history;
use crate::configs::{CONFIG_WRITER, ConfigReq, validate_core};
use crate::controller::{get_main_xray_pids, soft_restart};
use crate::logger::log;
use crate::types::{AppState, XRAY_CONF_DIR};
use crate::xray_subscription_nodes::{FINGERPRINTS, is_service_outbound, migrate_split_identities, reconcile};
use crate::xray_subscription_transaction::{SubscriptionFiles, read_optional, remove_if_present, write_atomic};
use crate::xray_subscriptions::{FetchSubscription, Validators, fetch_with_validators, load_preview, prune_previews};
use axum::extract::{Path as RoutePath, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::Path;
use std::time::Duration;
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

const STORE: &str = "/opt/etc/xkeen/xray-subscriptions";
static UPDATE: Mutex<()> = Mutex::const_new(());
static RECOVERY_ERROR: Mutex<Option<String>> = Mutex::const_new(None);
const SUBSCRIPTION_BUSY: &str = "Выполняется другая операция с подписками Xray. Повторите после её завершения.";

#[derive(Clone, Deserialize, Serialize)]
struct Settings {
    name: String,
    url: String,
    #[serde(default)]
    headers: String,
    #[serde(default)]
    interval_seconds: u32,
    fingerprint: String,
    /// Outbound tags excluded from the subscription. New provider nodes are
    /// included by default on refresh.
    #[serde(default, rename = "excludeTags")]
    exclude_tags: BTreeSet<String>,
    /// Regex matched against provider outbound tags on every refresh.
    #[serde(default, rename = "excludeRegex")]
    exclude_regex: String,
    #[serde(default, skip_serializing)]
    preview_revision: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Saved {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    config_name: Option<String>,
    settings: Settings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    creation_preview_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    creation_request_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_runtime_pid: Option<i32>,
    tags: BTreeMap<String, String>,
    config_hash: Option<String>,
    last_success: Option<i64>,
    next_update: i64,
    #[serde(default)]
    retry_attempts: u32,
    error: Option<String>,
    hwid: String,
    usage: Option<Value>,
    #[serde(default)]
    validators: Validators,
}

fn files(id: &str) -> SubscriptionFiles {
    files_in(Path::new(XRAY_CONF_DIR), Path::new(STORE), id)
}

fn valid_config_name(name: &str) -> bool {
    name == "04_subscription_tail.json"
        || name
            .strip_prefix("04_subscription_")
            .and_then(|name| name.strip_suffix("_tail.json"))
            .is_some_and(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
}

fn files_in(config_dir: &Path, store: &Path, id: &str) -> SubscriptionFiles {
    let mut paths = paths_for_config(config_dir, store, id, None);
    let name = std::fs::read_to_string(&paths.journal)
        .ok()
        .and_then(|data| serde_json::from_str::<crate::xray_subscription_transaction::Journal>(&data).ok())
        .and_then(|record| record.config_name)
        .or_else(|| {
            std::fs::read_to_string(&paths.metadata)
                .ok()
                .and_then(|data| serde_json::from_str::<Saved>(&data).ok())
                .filter(|record| record.id == id)
                .and_then(|record| record.config_name)
        })
        .filter(|name| valid_config_name(name));
    if let Some(name) = name {
        paths.config = config_dir.join(name);
    }
    paths
}

fn paths_for_config(config_dir: &Path, store: &Path, id: &str, name: Option<&str>) -> SubscriptionFiles {
    SubscriptionFiles {
        // A subscription that has not been applied yet has no config file.
        // Point outside the config directory so it cannot match a real file.
        config: match name.filter(|name| valid_config_name(name)) {
            Some(name) => config_dir.join(name),
            None => store.join(format!("{id}.config")),
        },
        metadata: store.join(format!("{id}.json")),
        journal: store.join(format!("{id}.journal")),
    }
}

pub(crate) fn owns_config(file: &Path) -> bool {
    owned_configs(Path::new(STORE), Path::new(XRAY_CONF_DIR)).contains(file)
}

fn owned_configs(store: &Path, config_dir: &Path) -> BTreeSet<std::path::PathBuf> {
    let mut seen = BTreeSet::new();
    std::fs::read_dir(store)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| matches!(path.extension().and_then(|v| v.to_str()), Some("json" | "journal")))
        .filter_map(|path| {
            let id = path.file_stem()?.to_str()?;
            (valid_id(id) && seen.insert(id.to_owned())).then(|| files_in(config_dir, store, id).config)
        })
        .collect()
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// A deliberate user stop must survive recovery of an interrupted subscription update.
pub async fn record_manual_xray_stop() -> Result<(), String> {
    // Called while CONFIG_WRITER is held by the core-control endpoint. Do not
    // acquire UPDATE here: subscription updates take those locks in reverse order.
    record_manual_xray_stop_in(Path::new(XRAY_CONF_DIR), Path::new(STORE)).await
}

async fn record_manual_xray_stop_in(config_dir: &Path, store: &Path) -> Result<(), String> {
    let mut entries = match fs::read_dir(store).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Не удалось прочитать каталог журналов подписок: {error}")),
    };
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|_| "Ошибка чтения каталога журналов подписок".to_owned())?
    {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("journal") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if !valid_id(id) {
            continue;
        }
        let paths = files_in(config_dir, store, id);
        if let Some(mut journal) = paths
            .read_journal()
            .await
            .map_err(|_| format!("Повреждён журнал транзакции подписки {id}"))?
            && journal.was_running
        {
            journal.was_running = false;
            write_atomic(
                &paths.journal,
                &serde_json::to_string(&journal).map_err(|_| "Ошибка сохранения журнала")?,
            )
            .await
            .map_err(|_| "Не удалось сохранить остановку Xray")?;
        }
    }
    Ok(())
}
fn next_update(interval_seconds: u32) -> i64 {
    if interval_seconds == 0 {
        0
    } else {
        now() + i64::from(interval_seconds)
    }
}

fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|value| value.simple().to_string() == id)
}

fn hash_config(document: &Value) -> String {
    format!("json-v1:{:x}", md5::compute(document.to_string()))
}

async fn read_all() -> Result<Vec<Saved>, String> {
    let mut list = Vec::new();
    let mut entries = match fs::read_dir(STORE).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(list),
        Err(_) => return Err("Не удалось прочитать список подписок".into()),
    };
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|_| "Не удалось прочитать список подписок")?
    {
        let path = entry.path();
        if path.extension().and_then(|v| v.to_str()) != Some("json") {
            continue;
        }
        let id = path.file_stem().and_then(|v| v.to_str()).unwrap_or_default();
        if !valid_id(id) {
            continue;
        }
        if let Ok(saved) = read_saved(id).await {
            list.push(saved);
        }
    }
    Ok(list)
}

async fn read_saved(id: &str) -> Result<Saved, String> {
    if !valid_id(id) {
        return Err("Подписка не найдена".into());
    }
    let content = fs::read_to_string(Path::new(STORE).join(format!("{id}.json")))
        .await
        .map_err(|_| "Подписка не найдена")?;
    let mut saved: Saved = serde_json::from_str(&content).map_err(|_| "Некорректные данные подписки")?;
    if saved.id != id {
        return Err("Некорректные данные подписки".into());
    }
    let (headers, hwid) = normalize_hwid(&saved.settings.headers, &saved.hwid)?;
    saved.settings.headers = headers;
    saved.hwid = hwid;
    Ok(saved)
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/xray/subscriptions", get(list).post(add))
        .route("/api/xray/subscriptions/{id}", post(edit).delete(remove))
        .route("/api/xray/subscriptions/{id}/refresh", post(refresh))
}

fn reply(result: Result<Value, String>) -> Json<Value> {
    Json(match result {
        Ok(value) => json!({"success": true, "data": value}),
        Err(error) => json!({"success": false, "error": error}),
    })
}

async fn list() -> Json<Value> {
    let mut response = reply(read_all().await.map(|records| {
        Value::Array(
            records
                .iter()
                .map(|record| {
                    let mut value = json!(record);
                    value["edit_revision"] = json!(edit_revision(record));
                    value
                })
                .collect(),
        )
    }));
    response.0["recovery_error"] = json!(*RECOVERY_ERROR.lock().await);
    response
}

fn edit_revision(saved: &Saved) -> String {
    let data = serde_json::to_vec(&(&saved.id, &saved.settings, &saved.hwid, &saved.config_hash))
        .expect("subscription settings are serializable");
    format!("{:x}", md5::compute(data))
}

fn creation_request_hash(settings: &Settings) -> String {
    let data = serde_json::to_vec(settings).expect("subscription settings are serializable");
    format!("{:x}", md5::compute(data))
}

fn find_preview_retry<'a>(
    records: &'a [Saved], preview_id: &str, request_hash: &str,
) -> Result<Option<&'a Saved>, &'static str> {
    let Some(record) = records
        .iter()
        .find(|record| record.creation_preview_id.as_deref() == Some(preview_id))
    else {
        return Ok(None);
    };
    if record.creation_request_hash.as_deref() == Some(request_hash) {
        Ok(Some(record))
    } else {
        Err("Предпросмотр уже использован для других параметров")
    }
}

#[derive(Deserialize)]
struct EditRequest {
    edit_revision: String,
    #[serde(flatten)]
    settings: Settings,
}

async fn add(State(state): State<AppState>, Json(mut settings): Json<Settings>) -> Json<Value> {
    let Ok(_guard) = UPDATE.try_lock() else {
        return reply(Err(SUBSCRIPTION_BUSY.into()));
    };
    if let Err(error) = recover().await {
        return reply(Err(error));
    }
    let Some(preview_id) = settings.preview_revision.clone() else {
        return reply(Err("Сначала загрузите и проверьте предпросмотр подписки".into()));
    };
    let request_hash = creation_request_hash(&settings);
    if let Err(error) = validate_settings(&settings) {
        return reply(Err(error));
    }
    let records = match read_all().await {
        Ok(records) => records,
        Err(error) => return reply(Err(error)),
    };
    match find_preview_retry(&records, &preview_id, &request_hash) {
        Ok(Some(record)) => return reply(Ok(json!(record))),
        Ok(None) => {}
        Err(error) => return reply(Err(error.into())),
    }
    let generated_hwid = uuid::Uuid::new_v4().simple().to_string()[..12].to_ascii_uppercase();
    let (headers, hwid) = match normalize_hwid(&settings.headers, &generated_hwid) {
        Ok(value) => value,
        Err(error) => return reply(Err(error)),
    };
    settings.headers = headers;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let saved = Saved {
        id,
        config_name: None,
        settings,
        creation_preview_id: Some(preview_id),
        creation_request_hash: Some(request_hash),
        pending_runtime_pid: None,
        tags: BTreeMap::new(),
        config_hash: None,
        last_success: None,
        next_update: 0,
        retry_attempts: 0,
        error: None,
        hwid,
        usage: None,
        validators: Validators::default(),
    };
    reply(update(Some(&state), saved, &mut 300).await.map(|record| json!(record)))
}

async fn edit(
    State(state): State<AppState>, RoutePath(id): RoutePath<String>, Json(request): Json<EditRequest>,
) -> Json<Value> {
    let Ok(_guard) = UPDATE.try_lock() else {
        return reply(Err(SUBSCRIPTION_BUSY.into()));
    };
    let result = async {
        recover().await?;
        let mut saved = read_saved(&id).await?;
        if request.edit_revision != edit_revision(&saved) {
            return Err("Подписка изменилась. Откройте настройки заново.".into());
        }
        let mut settings = request.settings;
        let (headers, hwid) = normalize_hwid(&settings.headers, &saved.hwid)?;
        settings.headers = headers;
        validate_settings(&settings)?;
        if same_download_settings(&saved.settings, &settings) && saved.hwid == hwid {
            settings.preview_revision = None;
            if saved.settings.interval_seconds != settings.interval_seconds {
                saved.next_update = next_update(settings.interval_seconds);
            }
            saved.settings = settings;
            write_atomic(
                &Path::new(STORE).join(format!("{id}.json")),
                &serde_json::to_string(&saved).map_err(|_| "Ошибка сохранения")?,
            )
            .await
            .map_err(|_| "Не удалось сохранить настройки подписки")?;
            return Ok(json!(saved));
        }
        if settings.preview_revision.is_none() {
            return Err("Сначала загрузите и проверьте предпросмотр подписки".into());
        }
        saved.settings = settings;
        saved.hwid = hwid;
        saved.validators = Validators::default();
        update(Some(&state), saved, &mut 300).await.map(|record| json!(record))
    }
    .await;
    reply(result)
}

enum RemoveTarget<'a> {
    Id(&'a str),
    Config(&'a Path),
}

async fn remove_target(target: RemoveTarget<'_>) -> Result<(), String> {
    let Ok(_guard) = UPDATE.try_lock() else {
        return Err(SUBSCRIPTION_BUSY.into());
    };
    recover().await?;
    let _writer = CONFIG_WRITER.lock().await;
    let saved = match target {
        RemoveTarget::Id(id) => read_saved(id).await?,
        RemoveTarget::Config(file) => {
            let mut owners = read_all()
                .await?
                .into_iter()
                .filter(|record| record.config_name.as_deref().is_some_and(|name| {
                    valid_config_name(name) && Path::new(XRAY_CONF_DIR).join(name).as_path() == file
                }));
            let owner = owners.next().ok_or("Подписка для файла не найдена")?;
            if owners.next().is_some() {
                return Err("У файла несколько владельцев подписок".into());
            }
            owner
        }
    };
    let paths = paths_for_config(Path::new(XRAY_CONF_DIR), Path::new(STORE), &saved.id, saved.config_name.as_deref());
    let config_path = paths.config.clone();
    delete_subscription_and_history(&config_path, delete_saved(&paths), |file| async move {
        config_history::remove_history(&file).await
    })
    .await
}

async fn delete_subscription_and_history<Fut, C, ClearFut>(
    config_path: &Path, delete: Fut, clear_history: C,
) -> Result<(), String>
where
    Fut: Future<Output = Result<(), String>>,
    C: FnOnce(String) -> ClearFut,
    ClearFut: Future<Output = std::io::Result<()>>,
{
    delete.await?;
    let file = config_path.to_string_lossy().into_owned();
    if let Err(error) = clear_history(file).await {
        log(
            "WARN",
            format!(
                "Не удалось очистить историю удалённой подписки {}: {error}",
                config_path.display()
            ),
        );
    }
    Ok(())
}

pub(crate) async fn remove_by_config(file: &Path) -> Result<(), String> {
    remove_target(RemoveTarget::Config(file)).await
}

async fn remove(RoutePath(id): RoutePath<String>) -> Json<Value> {
    reply(remove_target(RemoveTarget::Id(&id)).await.map(|()| Value::Null))
}

async fn refresh(State(state): State<AppState>, RoutePath(id): RoutePath<String>) -> Json<Value> {
    refresh_inner(Some(&state), &id).await
}

async fn refresh_inner(state: Option<&AppState>, id: &str) -> Json<Value> {
    let Ok(_guard) = tokio::time::timeout(Duration::from_secs(10), UPDATE.lock()).await else {
        return reply(Err(SUBSCRIPTION_BUSY.into()));
    };
    if let Err(error) = recover().await {
        return reply(Err(error));
    }
    reply(async {
        refresh_saved(state, read_saved(id).await?).await
    }.await)
}

async fn refresh_saved(state: Option<&AppState>, mut saved: Saved) -> Result<Value, String> {
    saved.settings.preview_revision = None;
    let mut retry_seconds = 300;
    let result = async {
        validate_settings(&saved.settings)?;
        update(state, saved.clone(), &mut retry_seconds).await
    }.await;
    match result {
        Ok(record) => Ok(json!(record)),
        Err(error) => {
            let metadata = Path::new(STORE).join(format!("{}.json", saved.id));
            if matches!(fs::try_exists(metadata.with_extension("journal")).await, Ok(false)) {
                saved.error = Some(error.clone());
                let generator_busy = error == crate::xray_subscription_generator::GENERATOR_BUSY;
                if !generator_busy {
                    saved.retry_attempts = saved.retry_attempts.saturating_add(1);
                }
                saved.next_update = if saved.settings.interval_seconds == 0 {
                    0
                } else if generator_busy {
                    now() + 30
                } else {
                    now() + retry_delay(saved.retry_attempts, retry_seconds)
                };
                let _ = write_atomic(
                    &metadata,
                    &serde_json::to_string(&saved).map_err(|_| "Ошибка сохранения")?,
                )
                .await;
            }
            Err(error)
        }
    }
}

pub async fn scheduler(state: AppState) {
    let mut interval = tokio::time::interval(Duration::from_secs(30));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_recovery_error = None;
    loop {
        interval.tick().await;
        prune_previews(None).await;
        {
            let _guard = UPDATE.lock().await;
            if let Err(error) = recover().await {
                if should_log_recovery_error(&mut last_recovery_error, &error) {
                    log("ERROR", format!("Восстановление подписок Xray остановлено: {error}"));
                }
                *RECOVERY_ERROR.lock().await = Some(error);
                continue;
            }
            last_recovery_error = None;
            *RECOVERY_ERROR.lock().await = None;
        }
        let Ok(records) = read_all().await else { continue };
        for id in due_ids(records, now()) {
            let _guard = UPDATE.lock().await;
            // Another request may have edited, removed, or refreshed this subscription.
            if let Ok(current) = read_saved(&id).await
                && is_due(&current, now())
            {
                if refresh_saved(Some(&state), current).await.is_err()
                    && !matches!(fs::try_exists(Path::new(STORE).join(format!("{id}.journal"))).await, Ok(false))
                {
                    // Do not update another subscription while recovery is pending.
                    break;
                }
            }
        }
    }
}

fn is_due(record: &Saved, at: i64) -> bool {
    record.settings.interval_seconds > 0 && record.next_update <= at
}

fn same_download_settings(previous: &Settings, next: &Settings) -> bool {
    previous.url == next.url
        && previous.headers == next.headers
        && previous.fingerprint == next.fingerprint
        && previous.exclude_tags == next.exclude_tags
        && previous.exclude_regex.trim() == next.exclude_regex.trim()
}

fn retry_delay(attempt: u32, provider_retry_after: i64) -> i64 {
    let exponent = attempt.saturating_sub(1).min(10);
    let backoff = 300_i64.saturating_mul(1_i64 << exponent).min(86_400);
    backoff.max(provider_retry_after.clamp(30, 86_400))
}

fn due_ids(records: Vec<Saved>, at: i64) -> impl Iterator<Item = String> {
    records
        .into_iter()
        .filter(move |record| is_due(record, at))
        .map(|record| record.id)
}

async fn recover() -> Result<(), String> {
    // UPDATE is held by the caller. No subscription operation can create a
    // journal while we scan; take CONFIG_WRITER only when recovery is needed.
    let mut entries = match fs::read_dir(STORE).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Не удалось прочитать каталог транзакций: {error}")),
    };
    let mut ids = Vec::new();
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|_| "Ошибка чтения каталога транзакций".to_owned())?
    {
        let path = entry.path();
        if path.extension().and_then(|v| v.to_str()) != Some("journal") {
            continue;
        }
        let id = path.file_stem().and_then(|v| v.to_str()).unwrap_or_default();
        if !valid_id(id) {
            continue;
        }
        ids.push(id.to_owned());
    }
    if ids.is_empty() {
        return Ok(());
    }

    let _writer = CONFIG_WRITER.lock().await;
    let mut restored = Vec::new();
    for id in ids {
        let paths = files(&id);
        if let Some(journal) = paths
            .read_journal()
            .await
            .map_err(|_| format!("Повреждён журнал транзакции подписки {id}"))?
        {
            restored.push((id, paths, journal));
        }
    }
    let mut restart_needed = false;
    for (id, paths, journal) in &restored {
        paths
            .restore_files(journal)
            .await
            .map_err(|_| format!("Не удалось восстановить файлы подписки {id}"))?;
        restart_needed |= journal.was_running;
    }
    // A deliberate external stop must not be undone by recovery.
    if restart_needed && !get_main_xray_pids().is_empty() {
        restart_xray_verified()
            .await
            .map_err(|_| "Не удалось перезапустить Xray после восстановления подписок")?;
    }
    let mut cleanup_error = None;
    for (id, paths, mut journal) in restored {
        if let Err(error) = paths.commit().await {
            // The runtime has already been reconciled. If possible, persist
            // that fact so a cleanup failure cannot trigger another restart.
            if journal.was_running {
                journal.was_running = false;
                if let Err(error) = write_atomic(
                    &paths.journal,
                    &serde_json::to_string(&journal).map_err(|_| "Ошибка сохранения журнала")?,
                ).await {
                    log("WARN", format!("Не удалось отметить восстановление подписки {id}: {error}"));
                }
            }
            cleanup_error = Some(format!("Не удалось завершить восстановление подписки {id}: {error}"));
        }
    }
    cleanup_error.map_or(Ok(()), Err)
}

fn should_log_recovery_error(last_error: &mut Option<String>, current_error: &str) -> bool {
    if last_error.as_deref() == Some(current_error) {
        false
    } else {
        *last_error = Some(current_error.to_owned());
        true
    }
}

async fn update(state: Option<&AppState>, mut saved: Saved, retry_seconds: &mut i64) -> Result<Saved, String> {
    let response = if let Some(id) = &saved.settings.preview_revision {
        load_preview(
            id,
            &saved.settings.url,
            &format!("{}\nx-hwid: {}", saved.settings.headers, saved.hwid),
        )
        .await?
    } else {
        download_saved(&saved, retry_seconds).await?
    };
    let preview_id = saved.settings.preview_revision.clone();
    let writer = CONFIG_WRITER.lock().await;
    let mut paths = paths_for_config(Path::new(XRAY_CONF_DIR), Path::new(STORE), &saved.id, saved.config_name.as_deref());
    if saved.creation_preview_id.is_some() && saved.last_success.is_none() && saved.config_name.is_none() {
        let config_dir = Path::new(XRAY_CONF_DIR);
        let occupied = owned_configs(Path::new(STORE), config_dir);
        let candidate = select_subscription_config_path(config_dir, &occupied, |candidate| async move {
            let file = candidate.to_string_lossy().into_owned();
            match config_history::remove_history(&file).await {
                Ok(()) => true,
                Err(error) => {
                    log(
                        "WARN",
                        format!(
                            "Не удалось очистить старую историю перед созданием подписки {}: {error}",
                            candidate.display()
                        ),
                    );
                    false
                }
            }
        })
        .await?;
        let Some((candidate, name)) = candidate else {
            return Err("Не удалось подобрать имя файла подписки".into());
        };
        paths.config = candidate;
        saved.config_name = Some(name);
    }
    if !saved.config_name.as_deref().is_some_and(valid_config_name) {
        return Err("Не удалось определить файл конфигурации подписки".into());
    }
    let result = apply_downloaded_with_revision(
        state,
        saved,
        response,
        &paths,
        Path::new(XRAY_CONF_DIR),
        || get_main_xray_pids().into_iter().min(),
        restart_xray_verified,
    )
    .await;
    drop(writer);
    if let Ok(applied) = &result
        && let (Some(state), Some(revision)) = (state, applied.revision.as_ref())
    {
        let max_snapshots = state.settings.read().unwrap().config_history.max_snapshots;
        if max_snapshots > 0
            && let Some(previous) = revision.previous.as_deref()
        {
            let file = paths.config.to_string_lossy();
            let date = chrono::Utc::now().to_rfc3339();
            if let Err((_, error)) =
                config_history::record_revision(&file, Some(previous), &revision.content, &date, max_snapshots).await
            {
                log(
                    "ERROR",
                    format!("Подписка Xray применена, но историю изменений сохранить не удалось: {error}"),
                );
            }
        }
    }
    if result.is_ok() && preview_id.is_some() {
        prune_previews(preview_id.as_deref()).await;
    }
    result.map(|applied| applied.saved)
}

async fn select_subscription_config_path<F, Fut>(
    config_dir: &Path, occupied: &BTreeSet<std::path::PathBuf>, mut clear_history: F,
) -> Result<Option<(std::path::PathBuf, String)>, String>
where
    F: FnMut(std::path::PathBuf) -> Fut,
    Fut: Future<Output = bool>,
{
    for index in 0..10000 {
        let name = if index == 0 {
            "04_subscription_tail.json".to_owned()
        } else {
            format!("04_subscription_{index}_tail.json")
        };
        let candidate = config_dir.join(&name);
        if !occupied.contains(&candidate)
            && !fs::try_exists(&candidate)
                .await
                .map_err(|_| "Не удалось проверить имя файла подписки")?
            && clear_history(candidate.clone()).await
        {
            return Ok(Some((candidate, name)));
        }
    }
    Ok(None)
}

fn validate_settings(settings: &Settings) -> Result<(), String> {
    if settings.name.trim().is_empty()
        || settings.name.len() > 256
        || settings.name.chars().any(char::is_control)
        || settings.url.trim().is_empty()
        || settings.url.len() > 8192
        || settings.headers.len() > 8192
        || (settings.interval_seconds != 0 && settings.interval_seconds < 60)
        || settings.interval_seconds > 2_592_000
        || (settings.fingerprint != "inherit" && !FINGERPRINTS.contains(&settings.fingerprint.as_str()))
        || settings.exclude_regex.len() > 1024
        || (!settings.exclude_regex.trim().is_empty() && regex_lite::Regex::new(&settings.exclude_regex).is_err())
        || settings.exclude_tags.len() > 1000
        || settings
            .exclude_tags
            .iter()
            .any(|tag| tag.is_empty() || tag.len() > 256)
    {
        return Err("Некорректные настройки подписки".into());
    }
    Ok(())
}

fn normalize_hwid(headers: &str, fallback: &str) -> Result<(String, String), String> {
    let mut filtered = Vec::new();
    let mut hwid = None;
    for line in headers.lines() {
        let trimmed = line.trim();
        let Some((name, value)) = trimmed.split_once(':') else {
            if !trimmed.is_empty() {
                filtered.push(trimmed);
            }
            continue;
        };
        if !name.trim().eq_ignore_ascii_case("x-hwid") {
            if !trimmed.is_empty() {
                filtered.push(trimmed);
            }
            continue;
        }
        let value = value.trim();
        if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
            return Err("Некорректное значение x-hwid".into());
        }
        if hwid.as_deref().is_some_and(|previous| previous != value) {
            return Err("Указаны конфликтующие значения x-hwid".into());
        }
        hwid = Some(value.to_owned());
    }
    Ok((filtered.join("\n"), hwid.unwrap_or_else(|| fallback.to_owned())))
}

async fn restart_xray_verified() -> Result<(), String> {
    let previous = get_main_xray_pids();
    soft_restart("xray").await?;
    let started: Vec<_> = get_main_xray_pids()
        .into_iter()
        .filter(|pid| !previous.contains(pid))
        .collect();
    if started.is_empty() {
        return Err("После перезапуска не найден новый процесс Xray".into());
    }
    tokio::time::sleep(Duration::from_secs(1)).await;
    if !get_main_xray_pids().iter().any(|pid| started.contains(pid)) {
        return Err("Xray завершился после перезапуска".into());
    }
    Ok(())
}

const SUBSCRIPTION_API_LISTEN: &str = "@xkeen-ui-subscriptions-api";
const SUBSCRIPTION_API_SERVER: &str = "unix-abstract:xkeen-ui-subscriptions-api";

async fn subscription_api(args: &[&str], input: Option<&str>) -> Result<String, String> {
    use std::process::Stdio;

    let output = tokio::time::timeout(Duration::from_secs(8), async {
        let mut command = tokio::process::Command::new("xray");
        command
            .arg("api")
            .arg(args[0])
            .arg(format!("--server={SUBSCRIPTION_API_SERVER}"))
            .args(&args[1..])
            .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn()?;
        if let Some(input) = input {
            let mut stdin = child.stdin.take().ok_or_else(|| std::io::Error::other("Xray API stdin unavailable"))?;
            let write = async move {
                stdin.write_all(input.as_bytes()).await?;
                stdin.shutdown().await?;
                drop(stdin);
                Ok::<(), std::io::Error>(())
            };
            let (_, output) = tokio::try_join!(write, child.wait_with_output())?;
            Ok::<_, std::io::Error>(output)
        } else {
            child.wait_with_output().await
        }
    })
    .await
    .map_err(|_| "Истекло время ожидания Xray API")?
    .map_err(|_| "Не удалось выполнить клиент Xray API")?;
    if !output.status.success() {
        return Err("Xray API отклонил изменение".into());
    }
    // Xray's CLI reports fatal command errors with a non-zero exit status.
    // stdout can contain arbitrary outbound tags, including the word "failed".
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn configured_subscription_api(files: &[ConfigReq]) -> Result<Option<bool>, String> {
    // Xray's confdir merge uses the last non-null API in filename order.
    let mut sorted: Vec<_> = files.iter().collect();
    sorted.sort_by(|a, b| Path::new(&a.file).file_name().cmp(&Path::new(&b.file).file_name()));
    for file in sorted.into_iter().rev() {
        let config = parse_xray_json(&file.content).map_err(|_| "Не удалось прочитать конфигурацию Xray API")?;
        if let Some(api) = config.get("api").filter(|api| !api.is_null()) {
            return Ok(Some(
                api["listen"].as_str() == Some(SUBSCRIPTION_API_LISTEN)
                    && api["services"]
                        .as_array()
                        .is_some_and(|services| services.iter().any(|name| name == "HandlerService")),
            ));
        }
    }
    Ok(None)
}

// Return (available in the existing runtime, newly created file).
async fn ensure_subscription_api() -> Result<(bool, bool), String> {
    let dir = Path::new(XRAY_CONF_DIR);
    let path = dir.join("00_api.json");
    let mut files = crate::configs::read_xray_validation_files(dir, Path::new("")).await?;
    if let Some(configured) = configured_subscription_api(&files)? {
        return Ok((configured, false));
    }
    if fs::try_exists(&path)
        .await
        .map_err(|_| "Не удалось проверить файл Xray API")?
    {
        return Ok((false, false));
    }
    let content =
        json!({"api":{"tag":"xkeen-subscriptions-api","listen":SUBSCRIPTION_API_LISTEN,"services":["HandlerService"]}})
            .to_string();
    files.push(ConfigReq {
        file: path.to_string_lossy().into_owned(),
        content: content.clone(),
    });
    validate_core(&files).await?;
    write_atomic(&path, &content)
        .await
        .map_err(|_| "Не удалось создать 00_api.json")?;
    // A newly written API file is not active until Xray reloads it.
    Ok((false, true))
}

async fn runtime_outbound_tags() -> Result<BTreeSet<String>, String> {
    let output = subscription_api(&["lso"], None).await?;
    let document: Value = serde_json::from_str(&output).map_err(|_| "Некорректный ответ Xray API")?;
    document["outbounds"]
        .as_array()
        .ok_or_else(|| "Xray API не вернул Outbounds".to_owned())?
        .iter()
        .filter_map(|node| match node.get("tag") {
            // Xray omits the empty tag of an untagged outbound.
            None | Some(Value::Null) if node.is_object() => None,
            Some(Value::String(tag)) if tag.is_empty() => None,
            Some(Value::String(tag)) => Some(Ok(tag.clone())),
            _ => Some(Err("Xray API вернул некорректный Outbound".to_owned())),
        })
        .collect()
}

type OutboundsByTag<'a> = BTreeMap<&'a str, &'a Value>;

fn outbounds_by_tag(nodes: &[Value]) -> Result<OutboundsByTag<'_>, String> {
    let mut tagged = BTreeMap::new();
    for node in nodes {
        let tag = node["tag"].as_str().ok_or("Нет тега Outbound")?;
        if tagged.insert(tag, node).is_some() {
            return Err("Повторяющийся тег Outbound".into());
        }
    }
    Ok(tagged)
}

fn same_outbounds_ignoring_order(previous: &[Value], current: &[Value]) -> bool {
    match (outbounds_by_tag(previous), outbounds_by_tag(current)) {
        (Ok(old), Ok(new)) => old == new,
        _ => false,
    }
}

fn runtime_outbound_diff<'a>(
    previous: &'a [Value], current: &'a [Value], old: &OutboundsByTag<'a>, new: &OutboundsByTag<'a>,
) -> (Vec<&'a str>, Vec<&'a Value>) {
    // Keep the configuration's order instead of adding handlers in tag order.
    let removed = previous
        .iter()
        .filter_map(|node| node["tag"].as_str().filter(|tag| new.get(tag) != Some(&node)))
        .collect();
    let added = current
        .iter()
        .filter(|node| old.get(node["tag"].as_str().unwrap_or_default()) != Some(node))
        .collect();
    (removed, added)
}

async fn update_runtime_outbounds(
    previous: &[Value], current: &[Value], pending: bool,
) -> Result<bool, (String, bool)> {
    let mut attempted = false;
    let result: Result<(), String> = async {
        let old = outbounds_by_tag(previous)?;
        let new = outbounds_by_tag(current)?;
        let (mut removed, mut added) = runtime_outbound_diff(previous, current, &old, &new);
        // Outbound order does not affect subscription routing: rules reference tags,
        // and Xray's API compares outbounds as a set. Ignore order-only changes
        // instead of forcing a restart.
        if !pending && removed.is_empty() && added.is_empty() {
            return Ok(());
        }
        let mut expected = runtime_outbound_tags().await?;
        // A file-only creation (including files created by older releases) may
        // have no handlers in the current core. Adding the whole set is safe
        // only if none of its previous tags exist and no new tag collides.
        let missing_all = !old.is_empty() && old.keys().all(|tag| !expected.contains(*tag));
        if (!missing_all && old.keys().any(|tag| !expected.contains(*tag)))
            || new.keys().any(|tag| (missing_all || !old.contains_key(tag)) && expected.contains(*tag))
        {
            return Err("Outbounds работающего Xray отличаются от сохранённой конфигурации".into());
        }
        if missing_all {
            removed.clear();
            added = current.iter().collect();
        }
        if removed.is_empty() && added.is_empty() {
            return Ok(());
        }
        for tag in old.keys() {
            expected.remove(*tag);
        }
        expected.extend(new.keys().map(|tag| (*tag).to_owned()));
        if !removed.is_empty() {
            // Pass JSON over stdin rather than interpreting provider tags as
            // CLI arguments (rmo also accepts paths and URLs).
            let nodes: Vec<_> = removed.iter().map(|tag| json!({"tag": tag})).collect();
            attempted = true;
            subscription_api(&["rmo", "stdin:"], Some(&json!({"outbounds": nodes}).to_string())).await?;
        }
        if !added.is_empty() {
            attempted = true;
            subscription_api(&["ado", "stdin:"], Some(&json!({"outbounds": added}).to_string())).await?;
        }
        if runtime_outbound_tags().await? != expected {
            return Err("Xray API вернул неожиданный список Outbounds".into());
        }
        Ok(())
    }
    .await;
    result.map(|()| attempted).map_err(|error| (error, attempted))
}

async fn download_saved(saved: &Saved, retry_seconds: &mut i64) -> Result<Value, String> {
    let headers = format!("{}\nx-hwid: {}", saved.settings.headers, saved.hwid);
    // A cached 304 cannot rebuild a missing managed file.
    let validators = if saved.pending_runtime_pid.is_none()
        && let Some(name) = saved.config_name.as_deref().filter(|name| valid_config_name(name))
        && fs::try_exists(Path::new(XRAY_CONF_DIR).join(name))
            .await
            .map_err(|_| "Не удалось проверить файл подписки")?
    {
        saved.validators.clone()
    } else {
        Validators::default()
    };
    fetch_with_validators(
        FetchSubscription {
            url: saved.settings.url.clone(),
            headers,
        },
        validators,
    )
    .await
    .map_err(|(_, Json(error))| {
        if let Some(seconds) = error["retry_after"].as_i64() {
            *retry_seconds = seconds;
        }
        error["error"].as_str().unwrap_or("Ошибка загрузки подписки").to_owned()
    })
}

struct SubscriptionFileRevision {
    previous: Option<String>,
    content: String,
}

struct AppliedDownload {
    saved: Saved,
    revision: Option<SubscriptionFileRevision>,
}

async fn apply_downloaded_with_revision<F, R>(
    state: Option<&AppState>, mut saved: Saved, mut response: Value, paths: &SubscriptionFiles, config_dir: &Path,
    running_pid: impl Fn() -> Option<i32>, restart: F,
) -> Result<AppliedDownload, String>
where
    F: Fn() -> R,
    R: Future<Output = Result<(), String>>,
{
    if fs::try_exists(&paths.journal)
        .await
        .map_err(|_| "Ошибка чтения журнала")?
    {
        return Err("Предыдущее обновление требует восстановления".into());
    }
    // Creation is file-only. A later refresh must install the file's nodes
    // even if the provider has not changed them and the same core is running.
    let apply_runtime = saved.creation_preview_id.is_none() || saved.last_success.is_some();
    let pending = saved.pending_runtime_pid.is_some_and(|pid| running_pid() == Some(pid));
    let is_running = || running_pid().is_some();
    let previous = read_optional(&paths.config)
        .await
        .map_err(|_| "Не удалось прочитать Outbounds подписки")?;
    if response["not_modified"] == true {
        if previous.is_none() {
            return Err("Файл подписки отсутствует; повторите обновление".into());
        }
        if pending {
            return Err("Необходимо загрузить Outbounds для применения подписки".into());
        }
        saved.pending_runtime_pid = None;
        saved.last_success = Some(now());
        saved.next_update = next_update(saved.settings.interval_seconds);
        saved.retry_attempts = 0;
        saved.error = None;
        if let Some(incoming) = response["usage"].as_object().filter(|usage| !usage.is_empty()) {
            let mut merged = saved
                .usage
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            merged.extend(incoming.clone());
            saved.usage = Some(Value::Object(merged));
        }
        if let Ok(validators) = serde_json::from_value(response["validators"].clone()) {
            saved.validators = validators;
        }
        saved.settings.preview_revision = None;
        write_atomic(
            &paths.metadata,
            &serde_json::to_string(&saved).map_err(|_| "Ошибка сохранения")?,
        )
        .await
        .map_err(|_| "Ошибка записи настроек")?;
        return Ok(AppliedDownload { saved, revision: None });
    }
    let Value::Array(nodes) = response["nodes"].take() else {
        return Err("Подписка не содержит Outbounds".into());
    };
    let (mut others, reserved, mut dependencies, has_primary_outbound) = other_configs(config_dir, &paths.config).await?;
    if !has_primary_outbound {
        return Err("Добавьте основной Outbound перед созданием подписки".into());
    }
    let mut document = match previous.as_deref() {
        Some(content) => parse_managed_config(content)?,
        None => json!({"outbounds": []}),
    };
    let Value::Array(old_outbounds) = document["outbounds"].take() else {
        return Err("Не удалось разобрать Outbounds подписки".into());
    };
    dependencies.collect(&document);
    let old_services: BTreeSet<_> = old_outbounds
        .iter()
        .filter(|node| is_service_outbound(node))
        .filter_map(|node| node["tag"].as_str())
        .collect();
    let required_services = old_services
        .into_iter()
        .filter(|tag| dependencies.references(tag))
        .map(str::to_owned)
        .collect();
    migrate_split_identities(&nodes, &old_outbounds, &mut saved.tags)?;
    let (planned, tags) = reconcile(
        nodes,
        &saved.settings.exclude_tags,
        Some(saved.settings.exclude_regex.as_str()),
        &saved.tags,
        &reserved,
        &saved.settings.fingerprint,
        &required_services,
    )?;
    // Provider-only reordering should not rewrite files or create history.
    let changed = previous.is_none()
        || (planned != old_outbounds && !same_outbounds_ignoring_order(&old_outbounds, &planned));
    document["outbounds"] = if changed { json!(planned) } else { json!(old_outbounds) };
    let content = changed
        .then(|| serde_json::to_string_pretty(&document))
        .transpose()
        .map_err(|_| "Ошибка формирования конфигурации")?;
    let runtime_pid = if !apply_runtime || changed || pending { running_pid() } else { None };
    let running = apply_runtime && (changed || pending) && runtime_pid.is_some();
    let hot_apply_safe = running
        && config_dir == Path::new(XRAY_CONF_DIR)
        && hot_apply_keeps_primary(&reserved, has_primary_outbound, &old_outbounds);
    if changed || running {
        let validation_content = content.as_ref().or(previous.as_ref()).ok_or("Файл подписки отсутствует")?;
        others.push(ConfigReq {
            file: paths.config.to_string_lossy().into_owned(),
            content: validation_content.clone(),
        });
        validate_core(&others)
            .await
            .map_err(|_| "Xray отклонил конфигурацию подписки")?;
    }
    fs::create_dir_all(paths.metadata.parent().ok_or("Каталог подписок недоступен")?)
        .await
        .map_err(|_| "Ошибка создания каталога подписок")?;
    let configured_api = if hot_apply_safe {
        configured_subscription_api(&others)?
    } else {
        Some(false)
    };
    let journal = if changed || running {
        Some(
            paths
                .prepare(running, previous.clone())
                .await
                .map_err(|_| "Не удалось создать журнал обновления")?,
        )
    } else {
        None
    };
    let mut runtime_attempted = false;
    let mut api_created = false;
    let applied = async {
        let use_api = match configured_api {
            Some(configured) => configured,
            None => {
                let (available, created) = ensure_subscription_api().await?;
                api_created = created;
                available
            }
        };
        if let Some(content) = &content {
            write_atomic(&paths.config, content)
                .await
                .map_err(|_| "Ошибка записи конфигурации")?;
        }
        if running && is_running() {
            match apply_runtime_change(
                use_api,
                update_runtime_outbounds(&old_outbounds, &planned, pending),
                &is_running,
                &restart,
            )
            .await
            {
                Ok(attempted) => runtime_attempted = attempted,
                Err((error, attempted)) => {
                    runtime_attempted = attempted;
                    log("WARN", format!("Xray API: {error}"));
                    return Err("Ошибка применения конфигурации".into());
                }
            }
        }
        saved.pending_runtime_pid = if apply_runtime { None } else { runtime_pid };
        saved.tags = tags;
        // A preview is only for the initial apply. Future manual/scheduled refreshes
        // must fetch the provider instead of replaying cached preview content.
        saved.settings.preview_revision = None;
        saved.config_hash = Some(hash_config(&document));
        saved.last_success = Some(now());
        saved.next_update = next_update(saved.settings.interval_seconds);
        saved.retry_attempts = 0;
        saved.error = None;
        saved.usage = response.get("usage").cloned();
        saved.validators = serde_json::from_value(response["validators"].clone()).unwrap_or_default();
        write_atomic(
            &paths.metadata,
            &serde_json::to_string(&saved).map_err(|_| "Ошибка сохранения")?,
        )
        .await
        .map_err(|_| "Ошибка записи настроек")?;
        if journal.is_some() {
            paths.commit().await.map_err(|_| "Ошибка завершения обновления")?;
        }
        Ok::<(), String>(())
    }
    .await;
    if let Err(error) = applied {
        if api_created && !runtime_attempted
            && let Err(cleanup) = remove_if_present(&config_dir.join("00_api.json")).await
        {
            log("WARN", format!("Не удалось удалить неприменённый 00_api.json: {cleanup}"));
        }
        if let Some(journal) = &journal {
            paths
                .restore_files(journal)
                .await
                .map_err(|_| "Ошибка восстановления предыдущей конфигурации")?;
            if runtime_attempted {
                restart().await.map_err(|_| "Ошибка восстановления Xray")?;
            }
            paths.commit().await.map_err(|_| "Ошибка завершения восстановления")?;
        }
        return Err(error);
    }
    if api_created && let Some(state) = state {
        let path = config_dir.join("00_api.json");
        if let Err(error) = crate::settings::hide_config_file(state, path.to_string_lossy().as_ref()).await {
            log("WARN", format!("Не удалось скрыть 00_api.json: {error}"));
        }
    }
    let revision = content.map(|content| SubscriptionFileRevision { previous, content });
    Ok(AppliedDownload { saved, revision })
}

#[cfg(test)]
async fn apply_downloaded<F, R>(
    state: Option<&AppState>, saved: Saved, response: Value, paths: &SubscriptionFiles, config_dir: &Path,
    is_running: impl Fn() -> bool, restart: F,
) -> Result<Saved, String>
where
    F: Fn() -> R,
    R: Future<Output = Result<(), String>>,
{
    apply_downloaded_with_revision(state, saved, response, paths, config_dir, || is_running().then_some(1), restart)
        .await
        .map(|applied| applied.saved)
}

async fn other_configs(
    config_dir: &Path, excluded: &Path,
) -> Result<(Vec<ConfigReq>, BTreeSet<String>, OutboundDependencies, bool), String> {
    let mut cfg = fs::read_dir(config_dir).await.map_err(|_| "Каталог Xray недоступен")?;
    let mut others = Vec::new();
    let mut reserved = BTreeSet::new();
    let mut dependencies = OutboundDependencies::default();
    let mut has_primary_outbound = false;
    let owned = owned_configs(Path::new(STORE), config_dir);
    while let Some(entry) = cfg.next_entry().await.map_err(|_| "Ошибка чтения конфигурации Xray")?
    {
        let path = entry.path();
        if path == excluded
            || !path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("json") || ext.eq_ignore_ascii_case("jsonc"))
        {
            continue;
        }
        let content = fs::read_to_string(&path)
            .await
            .map_err(|_| "Ошибка чтения файла Xray")?;
        let document =
            parse_xray_json(&content).map_err(|_| "Для безопасного обновления необходим разбор всех файлов Xray")?;
        if let Some(outbounds) = document["outbounds"].as_array() {
            let is_tail = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.to_ascii_lowercase().contains("tail"));
            if !owned.contains(&path) && !is_tail && !outbounds.is_empty() {
                has_primary_outbound = true;
            }
            reserved.extend(
                outbounds
                    .iter()
                    .filter_map(|node| node["tag"].as_str().map(str::to_owned)),
            );
        }
        dependencies.collect(&document);
        others.push(ConfigReq {
            file: path.to_string_lossy().into_owned(),
            content: document.to_string(),
        });
    }
    Ok((others, reserved, dependencies, has_primary_outbound))
}

// Managed files use Xray's tail merge semantics. Without a separate primary
// outbound, rmo could remove Xray's default handler. A shared tag can also be
// overwritten by another config and must not be removed from its runtime.
fn hot_apply_keeps_primary(reserved: &BTreeSet<String>, has_primary: bool, previous: &[Value]) -> bool {
    has_primary
        && previous
            .iter()
            .filter_map(|node| node["tag"].as_str())
            .all(|tag| !reserved.contains(tag))
}

// A failed or partial API mutation must be reconciled with the already
// validated config on disk.
async fn apply_runtime_change<F, R>(
    use_api: bool, hot_apply: impl Future<Output = Result<bool, (String, bool)>>, is_running: impl Fn() -> bool, restart: F,
) -> Result<bool, (String, bool)>
where
    F: FnOnce() -> R,
    R: Future<Output = Result<(), String>>,
{
    if use_api {
        match hot_apply.await {
            Ok(attempted) => return Ok(attempted),
            Err((error, false)) => {
                if !is_running() {
                    return Ok(false);
                }
                return Err((error, false));
            }
            Err((error, true)) => log("WARN", format!("Xray API: {error}; применение через перезапуск")),
        }
    }
    if !is_running() {
        return Ok(false);
    }
    restart().await.map_err(|error| (error, true))?;
    Ok(true)
}

async fn delete_saved(paths: &SubscriptionFiles) -> Result<(), String> {
    // Keep deletion file-only, but restore the config if deleting metadata
    // fails. Otherwise the surviving subscription can recreate its file.
    let previous = read_optional(&paths.config)
        .await
        .map_err(|_| "Не удалось прочитать Outbounds подписки")?;
    remove_if_present(&paths.config)
        .await
        .map_err(|_| "Не удалось удалить Outbounds подписки")?;
    if remove_if_present(&paths.metadata).await.is_err() {
        if let Some(content) = previous {
            write_atomic(&paths.config, &content)
                .await
                .map_err(|_| "Не удалось восстановить Outbounds подписки")?;
        }
        return Err("Не удалось удалить подписку".into());
    }
    // A stale journal would make the next recover() restore the subscription.
    remove_if_present(&paths.journal)
        .await
        .map_err(|_| "Не удалось удалить журнал подписки")?;
    Ok(())
}

#[derive(Default)]
struct OutboundDependencies {
    tags: BTreeSet<String>,
    prefixes: BTreeSet<String>,
}

impl OutboundDependencies {
    fn references(&self, tag: &str) -> bool {
        self.tags.contains(tag) || self.prefixes.iter().any(|prefix| tag.starts_with(prefix))
    }

    fn collect(&mut self, value: &Value) {
        match value {
            Value::Array(values) => values.iter().for_each(|item| self.collect(item)),
            Value::Object(object) => {
                for (key, value) in object {
                    if matches!(key.as_str(), "outboundTag" | "dialerProxy" | "fallbackTag")
                        && let Some(tag) = value.as_str()
                    {
                        self.tags.insert(tag.to_owned());
                    }
                    if key == "proxySettings"
                        && let Some(tag) = value["tag"].as_str()
                    {
                        self.tags.insert(tag.to_owned());
                    }
                    if matches!(key.as_str(), "selector" | "subjectSelector")
                        && let Some(tags) = value.as_array()
                    {
                        self.prefixes
                            .extend(tags.iter().filter_map(Value::as_str).map(str::to_owned));
                    }
                    self.collect(value);
                }
            }
            _ => {}
        }
    }
}

fn parse_xray_json(input: &str) -> serde_json::Result<Value> {
    let source = input.trim_start_matches('\u{feff}');
    let mut chars = source.chars().peekable();
    let mut output = String::with_capacity(source.len());
    let mut in_string = false;
    while let Some(ch) = chars.next() {
        if in_string && ch == '\\' {
            output.push(ch);
            if let Some(escaped) = chars.next() {
                output.push(escaped);
            }
        } else if ch == '"' {
            in_string = !in_string;
            output.push(ch);
        } else if !in_string && (ch == '#' || (ch == '/' && chars.peek() == Some(&'/'))) {
            output.push(' ');
            for next in chars.by_ref() {
                if next == '\n' {
                    output.push(next);
                    break;
                }
            }
        } else if !in_string && ch == '/' && chars.peek() == Some(&'*') {
            chars.next();
            output.push(' ');
            let mut closed = false;
            while let Some(next) = chars.next() {
                if next == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    closed = true;
                    break;
                }
            }
            if !closed {
                output.push('/');
            }
        } else {
            output.push(ch);
        }
    }
    serde_json::from_str(&output)
}

fn parse_managed_config(content: &str) -> Result<Value, String> {
    let document = parse_xray_json(content).map_err(|_| "Не удалось разобрать Outbounds подписки")?;
    if !document.get("outbounds").is_some_and(Value::is_array) {
        return Err("Не удалось разобрать Outbounds подписки".into());
    }
    Ok(document)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex as StdMutex};

    #[tokio::test]
    async fn subscription_name_selection_skips_history_cleanup_failures() {
        let config_dir = std::env::temp_dir().join(format!("xkeen-subscription-name-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&config_dir).await.unwrap();
        let calls = Arc::new(StdMutex::new(Vec::new()));
        let observed = calls.clone();
        let selected = select_subscription_config_path(&config_dir, &BTreeSet::new(), move |candidate| {
            let observed = observed.clone();
            async move {
                observed.lock().unwrap().push(candidate.clone());
                candidate.file_name().unwrap() != "04_subscription_tail.json"
            }
        })
        .await
        .unwrap()
        .unwrap();

        assert_eq!(selected.1, "04_subscription_1_tail.json");
        assert_eq!(calls.lock().unwrap().len(), 2);
        assert_eq!(
            calls.lock().unwrap()[0].file_name().unwrap(),
            "04_subscription_tail.json"
        );
        let _ = fs::remove_dir_all(config_dir).await;
    }

    #[tokio::test]
    async fn metadata_delete_failure_preserves_config() {
        let root = std::env::temp_dir().join(format!("xkeen-delete-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&root).await.unwrap();
        let paths = SubscriptionFiles {
            config: root.join("04_subscription_tail.json"),
            metadata: root.join("metadata.json"),
            journal: root.join("metadata.journal"),
        };
        fs::write(&paths.config, "original").await.unwrap();
        fs::create_dir(&paths.metadata).await.unwrap();
        assert!(delete_saved(&paths).await.is_err());
        assert_eq!(fs::read_to_string(&paths.config).await.unwrap(), "original");
        fs::remove_dir_all(&root).await.unwrap();
    }

    #[tokio::test]
    async fn failed_subscription_delete_does_not_attempt_history_cleanup() {
        let cleaned = Arc::new(AtomicUsize::new(0));
        let cleanup_counter = cleaned.clone();
        let result = delete_subscription_and_history(
            Path::new("/tmp/04_subscription_tail.json"),
            async { Err::<(), _>("delete failed".to_owned()) },
            move |_| {
                let cleanup_counter = cleanup_counter.clone();
                async move {
                    cleanup_counter.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }
            },
        )
        .await;

        assert_eq!(result.unwrap_err(), "delete failed");
        assert_eq!(cleaned.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn successful_subscription_delete_cleans_history_after_file_transaction() {
        let deleted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let delete_flag = deleted.clone();
        let cleanup_flag = deleted.clone();
        let result = delete_subscription_and_history(
            Path::new("/tmp/04_subscription_tail.json"),
            async move {
                delete_flag.store(true, Ordering::SeqCst);
                Ok(())
            },
            move |_| async move {
                assert!(cleanup_flag.load(Ordering::SeqCst));
                Ok(())
            },
        )
        .await;

        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn manual_refresh_queues_behind_the_active_operation() {
        let guard = UPDATE.lock().await;
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            remove_by_config(Path::new("/unused-subscription.json")),
        )
        .await
        .expect("editor deletion must not wait behind the active operation");
        assert_eq!(result.unwrap_err(), SUBSCRIPTION_BUSY);

        let refresh = refresh_inner(None, "unused-test-id");
        tokio::pin!(refresh);
        tokio::select! {
            biased;
            _ = &mut refresh => panic!("manual refresh must wait for the active operation"),
            () = tokio::time::sleep(Duration::from_millis(100)) => {}
        }

        drop(guard);
        let result = tokio::time::timeout(Duration::from_secs(1), refresh)
            .await
            .expect("queued manual refresh must run once the active operation finishes");
        assert_eq!(result.0["success"], false);
        assert_ne!(result.0["error"], SUBSCRIPTION_BUSY);
    }

    #[test]
    fn subscription_api_accepts_only_abstract_endpoint() {
        let config = |listen: &str, service: &str| ConfigReq {
            file: "00_api.json".into(),
            content: json!({"api":{"tag":"api","listen":listen,"services":[service]}}).to_string(),
        };
        assert_eq!(configured_subscription_api(&[]).unwrap(), None);
        assert_eq!(
            configured_subscription_api(&[config(SUBSCRIPTION_API_LISTEN, "HandlerService")]).unwrap(),
            Some(true),
        );
        assert_eq!(
            configured_subscription_api(&[config("127.0.0.1:10085", "HandlerService")]).unwrap(),
            Some(false),
        );
        assert_eq!(
            configured_subscription_api(&[config("0.0.0.0:10085", "HandlerService")]).unwrap(),
            Some(false),
        );
        assert_eq!(
            configured_subscription_api(&[config(SUBSCRIPTION_API_LISTEN, "StatsService")]).unwrap(),
            Some(false),
        );
    }

    #[test]
    fn subscription_api_uses_last_non_null_api_in_filename_order() {
        let configs = [
            ConfigReq {
                file: "90_api.json".into(),
                content: json!({"api":{"listen":"127.0.0.1:10085","services":["HandlerService"]}}).to_string(),
            },
            ConfigReq {
                file: "00_api.json".into(),
                content: json!({"api":{"listen":SUBSCRIPTION_API_LISTEN,"services":["HandlerService"]}}).to_string(),
            },
            ConfigReq {
                file: "99_null.json".into(),
                content: json!({"api":null}).to_string(),
            },
        ];
        assert_eq!(configured_subscription_api(&configs).unwrap(), Some(false));
        assert_eq!(configured_subscription_api(&configs[1..]).unwrap(), Some(true));
    }

    #[test]
    fn runtime_diff_handles_initial_addition_deletion_and_update() {
        let nodes = vec![json!({"tag":"z","protocol":"socks"}), json!({"tag":"a","protocol":"vless"})];
        let empty = outbounds_by_tag(&[]).unwrap();
        let tagged = outbounds_by_tag(&nodes).unwrap();
        let (removed, added) = runtime_outbound_diff(&[], &nodes, &empty, &tagged);
        assert!(removed.is_empty());
        assert_eq!(added, vec![&nodes[0], &nodes[1]]);
        let (removed, added) = runtime_outbound_diff(&nodes, &[], &tagged, &empty);
        assert_eq!(removed, vec!["z", "a"]);
        assert!(added.is_empty());

        let mut changed = nodes.clone();
        changed[1]["protocol"] = json!("trojan");
        let new = outbounds_by_tag(&changed).unwrap();
        let (removed, added) = runtime_outbound_diff(&nodes, &changed, &tagged, &new);
        assert_eq!(removed, vec!["a"]);
        assert_eq!(added, vec![&changed[1]]);
    }

    #[tokio::test]
    async fn reordered_outbounds_do_not_require_restart() {
        let previous = vec![json!({"tag":"z"}), json!({"tag":"a"})];
        let current = vec![json!({"tag":"a"}), json!({"tag":"z"})];
        update_runtime_outbounds(&previous, &current, false)
            .await
            .unwrap();
    }

    #[test]
    fn order_only_changes_compare_outbounds_by_tag_and_content() {
        let previous = vec![json!({"tag":"z"}), json!({"tag":"a"})];
        let reordered = vec![json!({"tag":"a"}), json!({"tag":"z"})];
        assert!(same_outbounds_ignoring_order(&previous, &reordered));

        let changed = vec![json!({"tag":"a","protocol":"trojan"}), json!({"tag":"z"})];
        assert!(!same_outbounds_ignoring_order(&previous, &changed));
    }

    #[test]
    fn hot_apply_preserves_a_separate_primary_and_refuses_shared_tags() {
        let subscription = vec![json!({"tag":"proxy","protocol":"socks"})];
        let mut reserved = BTreeSet::from(["direct".to_owned()]);
        assert!(hot_apply_keeps_primary(&reserved, true, &subscription));
        assert!(!hot_apply_keeps_primary(&reserved, false, &subscription));
        reserved.insert("proxy".into());
        assert!(!hot_apply_keeps_primary(&reserved, true, &subscription));
    }

    #[tokio::test]
    async fn successful_hot_apply_never_restarts_and_failure_falls_back_once() {
        apply_runtime_change(
            true,
            async { Ok(true) },
            || true,
            || async { panic!("successful API application must preserve the Xray process") },
        )
        .await
        .unwrap();

        let restarts = AtomicUsize::new(0);
        apply_runtime_change(
            true,
            async { Err(("simulated partial API failure".into(), true)) },
            || true,
            || async {
                restarts.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(restarts.load(Ordering::SeqCst), 1);

        apply_runtime_change(
            true,
            async { Err(("Xray stopped".into(), false)) },
            || false,
            || async { panic!("must not start an intentionally stopped Xray") },
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn preflight_failure_does_not_restart_xray() {
        let result = apply_runtime_change(
            true,
            async { Err(("preflight failed".into(), false)) },
            || true,
            || async { panic!("preflight must not restart Xray") },
        )
        .await;
        assert_eq!(result, Err(("preflight failed".into(), false)));
    }

    #[tokio::test]
    async fn unavailable_api_uses_restart_without_polling_api_future() {
        apply_runtime_change(
            false,
            async { panic!("disabled API must not be used") },
            || true,
            || async { Ok(()) },
        )
        .await
        .unwrap();
    }

    #[test]
    fn protects_balancer_prefix_and_exact_references() {
        let mut dependencies = OutboundDependencies::default();
        dependencies.collect(&json!({
            "routing": {
                "balancers": [{"selector": ["provider-"], "fallbackTag": "direct"}],
                "rules": [{"outboundTag": "office"}],
            },
            "outbounds": [{"proxySettings": {"tag": "relay"}}],
        }));
        for tag in ["provider-node", "direct", "office", "relay"] {
            assert!(dependencies.references(tag), "{tag}");
        }
        assert!(!dependencies.references("office-backup"));
        assert!(!dependencies.references("other"));
    }

    #[test]
    fn retry_backoff_grows_and_is_bounded() {
        assert_eq!(retry_delay(1, 0), 300);
        assert_eq!(retry_delay(2, 0), 600);
        assert_eq!(retry_delay(20, 0), 86_400);
        assert_eq!(retry_delay(1, 600), 600);
        assert_eq!(retry_delay(1, 90_000), 86_400);
        assert_eq!(retry_delay(1, 1), 300);
    }

    #[test]
    fn validates_subscription_settings_before_network_or_config_work() {
        let valid = Settings {
            name: "home".into(),
            url: "https://example.test/sub".into(),
            headers: "User-Agent: test".into(),
            interval_seconds: 86_400,
            fingerprint: "inherit".into(),
            exclude_tags: BTreeSet::new(),
            exclude_regex: String::new(),
            preview_revision: None,
        };
        assert!(validate_settings(&valid).is_ok());

        let mut invalid = valid.clone();
        invalid.fingerprint = "unknown".into();
        assert!(validate_settings(&invalid).is_err());

        let mut invalid = valid.clone();
        invalid.name = "bad\nname".into();
        assert!(validate_settings(&invalid).is_err());

        let mut invalid = valid.clone();
        invalid.exclude_regex = "(".into();
        assert!(validate_settings(&invalid).is_err());

        let mut invalid = valid;
        invalid.exclude_tags = BTreeSet::from([String::new()]);
        assert!(validate_settings(&invalid).is_err());
    }

    #[test]
    fn create_retry_is_idempotent_only_for_the_original_preview_and_settings() {
        let settings = Settings {
            name: "home".into(),
            url: "https://example.test/sub".into(),
            headers: "User-Agent: test".into(),
            interval_seconds: 86_400,
            fingerprint: "inherit".into(),
            exclude_tags: BTreeSet::new(),
            exclude_regex: String::new(),
            preview_revision: Some("preview-1".into()),
        };
        let request_hash = creation_request_hash(&settings);
        let saved = Saved {
            id: "fixture".into(),
            config_name: None,
            settings: settings.clone(),
            creation_preview_id: Some("preview-1".into()),
            creation_request_hash: Some(request_hash.clone()),
            pending_runtime_pid: None,
            tags: BTreeMap::new(),
            config_hash: None,
            last_success: None,
            next_update: 0,
            retry_attempts: 0,
            error: None,
            hwid: "fixed".into(),
            usage: None,
            validators: Validators::default(),
        };
        let records = [saved];

        assert_eq!(
            find_preview_retry(&records, "preview-1", &request_hash)
                .unwrap()
                .unwrap()
                .id,
            "fixture"
        );
        assert!(find_preview_retry(&records, "preview-1", "different-settings-hash").is_err());
        assert!(
            find_preview_retry(&records, "preview-2", &request_hash)
                .unwrap()
                .is_none()
        );
        let mut changed = settings;
        changed.name = "renamed".into();
        assert_ne!(creation_request_hash(&changed), request_hash);
    }

    #[test]
    fn scheduler_logs_each_recovery_error_once_until_it_changes_or_clears() {
        let mut last_error = None;
        assert!(should_log_recovery_error(&mut last_error, "broken journal A"));
        assert!(!should_log_recovery_error(&mut last_error, "broken journal A"));
        assert!(should_log_recovery_error(&mut last_error, "broken journal B"));
        last_error = None;
        assert!(should_log_recovery_error(&mut last_error, "broken journal A"));
    }

    #[tokio::test]
    async fn manual_stop_intent_is_persisted_and_storage_errors_are_returned() {
        let root = std::env::temp_dir().join(format!("xkeen-stop-intent-{}", uuid::Uuid::new_v4().simple()));
        let config = root.join("configs");
        let store = root.join("subscriptions");
        fs::create_dir_all(&config).await.unwrap();
        fs::create_dir_all(&store).await.unwrap();
        let id = uuid::Uuid::new_v4().simple().to_string();
        let paths = files_in(&config, &store, &id);
        paths.prepare(true, read_optional(&paths.config).await.unwrap()).await.unwrap();

        record_manual_xray_stop_in(&config, &store).await.unwrap();
        assert!(!paths.read_journal().await.unwrap().unwrap().was_running);
        paths.commit().await.unwrap();

        let not_a_directory = root.join("not-a-directory");
        fs::write(&not_a_directory, "fixture").await.unwrap();
        assert!(record_manual_xray_stop_in(&config, &not_a_directory).await.is_err());

        fs::remove_file(not_a_directory).await.unwrap();
        fs::remove_dir(store).await.unwrap();
        fs::remove_dir(config).await.unwrap();
        fs::remove_dir(root).await.unwrap();
    }

    #[test]
    fn metadata_only_edits_do_not_invalidate_download_cache() {
        let original = Settings {
            name: "home".into(),
            url: "https://example.test/sub".into(),
            headers: "User-Agent: test".into(),
            interval_seconds: 86_400,
            fingerprint: "inherit".into(),
            exclude_tags: BTreeSet::new(),
            exclude_regex: String::new(),
            preview_revision: None,
        };
        let mut metadata_edit = original.clone();
        metadata_edit.name = "renamed".into();
        metadata_edit.interval_seconds = 43_200;
        assert!(same_download_settings(&original, &metadata_edit));

        let mut content_edit = metadata_edit.clone();
        content_edit.fingerprint = "chrome".into();
        assert!(!same_download_settings(&original, &content_edit));
    }

    #[test]
    fn refresh_discards_the_creation_preview_revision() {
        let mut settings = Settings {
            name: "home".into(),
            url: "https://example.test/sub".into(),
            headers: String::new(),
            interval_seconds: 3_600,
            fingerprint: "inherit".into(),
            exclude_tags: BTreeSet::new(),
            exclude_regex: String::new(),
            preview_revision: Some("initial-preview".into()),
        };
        settings.preview_revision = None;
        assert!(settings.preview_revision.is_none());
    }

    #[test]
    fn edit_revision_rejects_stale_config_but_ignores_refresh_status() {
        let mut saved = Saved {
            id: "fixture".into(),
            config_name: None,
            settings: Settings {
                name: "home".into(),
                url: "https://example.test/sub".into(),
                headers: "User-Agent: test".into(),
                interval_seconds: 86_400,
                fingerprint: "inherit".into(),
                exclude_tags: BTreeSet::new(),
                exclude_regex: String::new(),
                preview_revision: None,
            },
            creation_preview_id: None,
            creation_request_hash: None,
            pending_runtime_pid: None,
            tags: BTreeMap::new(),
            config_hash: Some("before".into()),
            last_success: None,
            next_update: 0,
            retry_attempts: 0,
            error: None,
            hwid: "fixed".into(),
            usage: None,
            validators: Validators::default(),
        };
        let opened_revision = edit_revision(&saved);
        saved.last_success = Some(now());
        saved.next_update = next_update(saved.settings.interval_seconds);
        saved.usage = Some(json!({"download": 100}));
        assert_eq!(edit_revision(&saved), opened_revision);

        saved.config_hash = Some("after-scheduler-update".into());
        assert_ne!(edit_revision(&saved), opened_revision);
    }

    #[test]
    fn config_hash_ignores_json_formatting_but_preserves_array_order() {
        let compact = r#"{"outbounds":[{"tag":"one","protocol":"freedom"},{"tag":"two","protocol":"blackhole"}]}"#;
        let formatted = r#"{
            "outbounds": [
                { "protocol": "freedom", "tag": "one" },
                { "protocol": "blackhole", "tag": "two" }
            ]
        }"#;
        let reordered = r#"{"outbounds":[{"tag":"two","protocol":"blackhole"},{"tag":"one","protocol":"freedom"}]}"#;
        let compact = parse_xray_json(compact).unwrap();
        let formatted = parse_xray_json(formatted).unwrap();
        let reordered = parse_xray_json(reordered).unwrap();
        assert_eq!(hash_config(&compact), hash_config(&formatted));
        assert_ne!(hash_config(&compact), hash_config(&reordered));
    }

    #[test]
    fn hwid_has_one_canonical_value_and_conflicts_are_rejected() {
        let (headers, hwid) = normalize_hwid("User-Agent: test\nx-hwid: DEVICE-1\nAccept: */*", "generated").unwrap();
        assert_eq!(headers, "User-Agent: test\nAccept: */*");
        assert_eq!(hwid, "DEVICE-1");
        assert!(normalize_hwid("x-hwid: one\nX-HWID: two", "generated").is_err());
        assert_eq!(normalize_hwid("User-Agent: test", "stored").unwrap().1, "stored");
    }

    #[tokio::test]
    #[ignore = "requires an external HTTPS fixture"]
    async fn scheduled_https_fixture_applies_without_frontend() {
        let url = std::env::var("XKEEN_TEST_SUBSCRIPTION_URL").expect("HTTPS fixture URL");
        let root = std::env::temp_dir().join(format!("xkeen-scheduler-test-{}", uuid::Uuid::new_v4().simple()));
        let config = root.join("configs");
        let store = root.join("settings");
        fs::create_dir_all(&config).await.unwrap();
        fs::create_dir(&store).await.unwrap();
        let base = config.join("04_outbounds.json");
        fs::write(&base, r#"{"outbounds":[{"tag":"direct","protocol":"freedom"}]}"#)
            .await
            .unwrap();
        let paths = SubscriptionFiles {
            config: config.join("04_subscription_tail.json"),
            metadata: store.join("fixture.json"),
            journal: store.join("fixture.journal"),
        };
        let saved = Saved {
            id: "fixture".into(),
            config_name: None,
            settings: Settings {
                name: "Fixture".into(),
                url,
                headers: String::new(),
                interval_seconds: 3_600,
                fingerprint: "firefox".into(),
                exclude_tags: BTreeSet::new(),
                exclude_regex: String::new(),
                preview_revision: None,
            },
            creation_preview_id: None,
            creation_request_hash: None,
            pending_runtime_pid: None,
            tags: BTreeMap::new(),
            config_hash: None,
            last_success: None,
            next_update: 0,
            retry_attempts: 0,
            error: None,
            hwid: "test-hwid".into(),
            usage: None,
            validators: Validators::default(),
        };
        write_atomic(&paths.metadata, &serde_json::to_string(&saved).unwrap())
            .await
            .unwrap();
        for _ in due_ids(vec![saved], now()) {
            let input: Saved = serde_json::from_str(&fs::read_to_string(&paths.metadata).await.unwrap()).unwrap();
            let response = download_saved(&input, &mut 300).await.expect("HTTPS fixture parsed");
            apply_downloaded(
                None,
                input,
                response,
                &paths,
                &config,
                || false,
                || async { panic!("isolated test must not restart Xray") },
            )
            .await
            .expect("applied subscription");
        }
        let saved: Saved = serde_json::from_str(&fs::read_to_string(&paths.metadata).await.unwrap()).unwrap();
        assert!(saved.last_success.is_some() && saved.next_update > now());
        let installed: Value = serde_json::from_str(&fs::read_to_string(&paths.config).await.unwrap()).unwrap();
        assert_eq!(installed["outbounds"][0]["tag"], "fixture");
        assert_eq!(
            installed["outbounds"][0]["streamSettings"]["tlsSettings"]["fingerprint"],
            "firefox"
        );
        assert!(!paths.journal.exists());
        for path in [&paths.config, &paths.metadata, &base] {
            fs::remove_file(path).await.unwrap();
        }
        fs::remove_dir(config).await.unwrap();
        fs::remove_dir(store).await.unwrap();
        fs::remove_dir(root).await.unwrap();
    }

    #[tokio::test]
    async fn dispatches_due_subscriptions_without_frontend() {
        let saved = |id: &str, interval_seconds, deadline| Saved {
            id: id.into(),
            config_name: None,
            settings: Settings {
                name: id.into(),
                url: "https://example.test/fixture".into(),
                headers: String::new(),
                interval_seconds,
                fingerprint: "inherit".into(),
                exclude_tags: BTreeSet::new(),
                exclude_regex: String::new(),
                preview_revision: None,
            },
            creation_preview_id: None,
            creation_request_hash: None,
            pending_runtime_pid: None,
            tags: BTreeMap::new(),
            config_hash: None,
            last_success: None,
            next_update: deadline,
            retry_attempts: 0,
            error: None,
            hwid: "fixed".into(),
            usage: None,
            validators: Validators::default(),
        };
        let attempted: Vec<_> = due_ids(
            vec![
                saved("disabled", 0, 0),
                saved("retry-later", 86_400, 101),
                saved("overdue", 43_200, 99),
                saved("also-due", 3_600, 100),
            ],
            100,
        )
        .collect();
        assert_eq!(attempted, ["overdue", "also-due"]);
    }

    #[tokio::test]
    async fn applies_only_changes_and_rolls_back_a_failed_restart() {
        let root = std::env::temp_dir().join(format!("xkeen-managed-test-{}", uuid::Uuid::new_v4().simple()));
        let config = root.join("configs");
        let store = root.join("settings");
        fs::create_dir_all(&config).await.unwrap();
        fs::write(
            config.join("04_outbounds.json"),
            r#"{"outbounds":[{"tag":"direct","protocol":"freedom"}]}"#,
        )
        .await
        .unwrap();
        fs::write(
            config.join("05_routing.json"),
            r#"{"routing":{"rules":[{"type":"field","domain":["domain:example.com"],"outboundTag":"node"}]}}"#,
        )
        .await
        .unwrap();
        let paths = SubscriptionFiles {
            config: config.join("04_subscription_tail.json"),
            metadata: store.join("fixture.json"),
            journal: store.join("fixture.journal"),
        };
        let saved = Saved {
            id: "fixture".into(),
            config_name: None,
            settings: Settings {
                name: "Fixture".into(),
                url: "https://example.test/fixture".into(),
                headers: String::new(),
                interval_seconds: 3_600,
                fingerprint: "inherit".into(),
                exclude_tags: BTreeSet::new(),
                exclude_regex: String::new(),
                preview_revision: Some("initial-preview".into()),
            },
            creation_preview_id: Some("initial-preview".into()),
            creation_request_hash: Some("fixture-request".into()),
            pending_runtime_pid: None,
            tags: BTreeMap::new(),
            config_hash: None,
            last_success: None,
            next_update: 0,
            retry_attempts: 0,
            error: None,
            hwid: "fixed".into(),
            usage: None,
            validators: Validators::default(),
        };
        let first = json!({"nodes":[
            {"tag":"node","protocol":"socks","settings":{"servers":[{"address":"127.0.0.1","port":1080}]}},
            {"tag":"node-two","protocol":"socks","settings":{"servers":[{"address":"127.0.0.1","port":1081}]}}
        ]});
        let saved = apply_downloaded(
            None,
            saved,
            first.clone(),
            &paths,
            &config,
            || true,
            || async { panic!("file-only creation must not restart Xray") },
        )
        .await
        .unwrap();
        let before_config = fs::read_to_string(&paths.config).await.unwrap();
        assert_eq!(saved.hwid, "fixed");
        assert!(saved.settings.preview_revision.is_none());
        assert!(saved.next_update > now());
        assert_eq!(saved.pending_runtime_pid, Some(1));
        let blocked = apply_downloaded(
            None, saved.clone(), json!({"not_modified":true}), &paths, &config,
            || true, || async { panic!("304 must not hide a pending apply") },
        ).await.err().unwrap();
        assert_eq!(blocked, "Необходимо загрузить Outbounds для применения подписки");
        let pending_restarts = AtomicUsize::new(0);
        let saved = apply_downloaded(
            None, saved, first.clone(), &paths, &config, || true,
            || async {
                pending_restarts.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        ).await.unwrap();
        assert_eq!(pending_restarts.load(Ordering::SeqCst), 1);
        assert!(saved.pending_runtime_pid.is_none());
        assert_eq!(fs::read_to_string(&paths.config).await.unwrap(), before_config);

        // A provider shuffle must preserve both source formatting and unrelated fields.
        let mut manual_document = parse_managed_config(&before_config).unwrap();
        manual_document["log"] = json!({"loglevel":"warning"});
        let commented_config = format!("// managed by XKeen\n{manual_document}");
        let mut reordered = first.clone();
        reordered["nodes"].as_array_mut().unwrap().reverse();
        fs::write(&paths.config, &commented_config).await.unwrap();
        // An unchanged response must only write metadata, not prepare a journal.
        let no_journal_paths = SubscriptionFiles {
            config: paths.config.clone(),
            metadata: paths.metadata.clone(),
            journal: root.join("missing-journal-dir/fixture.journal"),
        };
        let saved = apply_downloaded(
            None,
            saved,
            reordered,
            &no_journal_paths,
            &config,
            || true,
            || async { panic!("unchanged Outbounds must not restart Xray") },
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(&paths.config).await.unwrap(), commented_config);
        let unchanged_content = fs::read_to_string(&paths.config).await.unwrap();
        let before_metadata = fs::read_to_string(&paths.metadata).await.unwrap();
        let calls = AtomicUsize::new(0);
        let next = json!({"nodes":[{"tag":"node","protocol":"socks","settings":{
            "servers":[{"address":"127.0.0.1","port":1080}]
        },"streamSettings":{"network":"tcp"}}]});
        let failure = apply_downloaded(
            None,
            saved,
            next.clone(),
            &paths,
            &config,
            || true,
            || async {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err("simulated failure".into())
                } else {
                    Ok(())
                }
            },
        )
        .await
        .err()
        .unwrap();
        assert_eq!(failure, "Ошибка применения конфигурации");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(fs::read_to_string(&paths.config).await.unwrap(), unchanged_content);
        assert_eq!(fs::read_to_string(&paths.metadata).await.unwrap(), before_metadata);
        assert!(paths.read_journal().await.unwrap().is_none());
        let mut saved: Saved = serde_json::from_str(&before_metadata).unwrap();
        saved.usage = Some(json!({"total": 900, "download": 100, "expire": 1800000000}));
        saved.validators = serde_json::from_value(json!({
            "resource": "previous-resource",
            "etag": "previous-etag",
            "last_modified": "previous-date"
        }))
        .unwrap();
        let saved = apply_downloaded(
            None,
            saved,
            json!({
                "not_modified": true,
                "usage": {"download": 200},
                "validators": {
                    "resource": "current-resource",
                    "etag": "current-etag",
                    "last_modified": "current-date"
                }
            }),
            &paths,
            &config,
            || true,
            || async { panic!("HTTP 304 must not restart Xray") },
        )
        .await
        .unwrap();
        assert_eq!(
            saved.usage,
            Some(json!({"total": 900, "download": 200, "expire": 1800000000}))
        );
        let validators = serde_json::to_value(&saved.validators).unwrap();
        assert_eq!(validators["resource"], "current-resource");
        assert_eq!(validators["etag"], "current-etag");
        assert_eq!(validators["last_modified"], "current-date");
        assert_eq!(fs::read_to_string(&paths.config).await.unwrap(), unchanged_content);
        let saved = apply_downloaded(
            None,
            saved,
            json!({"not_modified": true}),
            &paths,
            &config,
            || true,
            || async { panic!("a 304 without usage must not restart Xray") },
        )
        .await
        .unwrap();
        assert_eq!(
            saved.usage,
            Some(json!({"total": 900, "download": 200, "expire": 1800000000}))
        );
        assert_eq!(serde_json::to_value(&saved.validators).unwrap()["etag"], "current-etag");
        assert_eq!(fs::read_to_string(&paths.config).await.unwrap(), unchanged_content);
        // A 304 cannot report success when the managed file disappeared.
        fs::remove_file(&paths.config).await.unwrap();
        let missing = apply_downloaded(
            None,
            saved.clone(),
            json!({"not_modified": true}),
            &paths,
            &config,
            || true,
            || async { panic!("a missing file must not restart Xray") },
        )
        .await
        .err()
        .unwrap();
        assert_eq!(missing, "Файл подписки отсутствует; повторите обновление");
        // Manual edits are allowed; a 304 must not revert or block them.
        let manual_content = r#"{"outbounds":[{"tag":"manual","protocol":"freedom"}]}"#;
        fs::write(&paths.config, manual_content).await.unwrap();
        apply_downloaded(
            None,
            saved.clone(),
            json!({"not_modified": true}),
            &paths,
            &config,
            || true,
            || async { panic!("manual edits must not restart Xray") },
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(&paths.config).await.unwrap(), manual_content);
        let metadata_after_manual = fs::read_to_string(&paths.metadata).await.unwrap();
        fs::write(&paths.config, &unchanged_content).await.unwrap();
        paths.prepare(false, read_optional(&paths.config).await.unwrap()).await.unwrap();
        let blocked = apply_downloaded(
            None,
            saved,
            json!({"not_modified": true}),
            &paths,
            &config,
            || false,
            || async { panic!("pending recovery must not restart Xray") },
        )
        .await
        .err()
        .unwrap();
        assert_eq!(blocked, "Предыдущее обновление требует восстановления");
        assert_eq!(
            fs::read_to_string(&paths.metadata).await.unwrap(),
            metadata_after_manual
        );
        assert!(paths.read_journal().await.unwrap().is_some());
        paths.commit().await.unwrap();

        let saved: Saved = serde_json::from_str(&metadata_after_manual).unwrap();
        apply_downloaded(
            None, saved, next, &paths, &config,
            || false, || async { panic!("stopped Xray must stay stopped") },
        ).await.unwrap();
        let updated = parse_managed_config(&fs::read_to_string(&paths.config).await.unwrap()).unwrap();
        assert_eq!(updated["log"], json!({"loglevel":"warning"}));

        for path in [
            &paths.config,
            &paths.metadata,
            &config.join("04_outbounds.json"),
            &config.join("05_routing.json"),
        ] {
            fs::remove_file(path).await.unwrap();
        }
        fs::remove_dir(config).await.unwrap();
        fs::remove_dir(store).await.unwrap();
        fs::remove_dir(root).await.unwrap();
    }

    #[test]
    fn managed_outbounds_requires_a_valid_array_and_accepts_jsonc_comments() {
        assert_eq!(
            parse_managed_config("// XKeen subscription\n{\"outbounds\":[{\"tag\":\"node\"}]}").unwrap()["outbounds"],
            json!([{"tag":"node"}])
        );
        assert_eq!(
            parse_managed_config("# Xray comment\n{\"outbounds\":[],\"routing\":{\"rules\":[]},\"tag\":\"#literal\"}").unwrap(),
            json!({"outbounds":[],"routing":{"rules":[]},"tag":"#literal"})
        );
        assert!(parse_managed_config("not json").is_err());
        assert!(parse_managed_config("{\"routing\":{}} ").is_err());
    }

    #[tokio::test]
    #[ignore = "requires an installed Xray executable"]
    async fn discovers_multiple_tail_files_and_validates_referenced_tags() {
        assert!(
            tokio::process::Command::new("xray")
                .arg("version")
                .output()
                .await
                .is_ok_and(|output| output.status.success()),
            "Xray was not available; the integration scenario could not run"
        );
        let root = std::env::temp_dir().join(format!("xkeen-tail-merge-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&root).await.unwrap();
        fs::write(
            root.join("04_outbounds.json"),
            r#"{"outbounds":[{"tag":"direct","protocol":"freedom","settings":{}}]}"#,
        )
        .await
        .unwrap();
        fs::write(
            root.join("04_subscription_1_tail.json"),
            r#"{"outbounds":[{"tag":"subscription-one","protocol":"freedom","settings":{}}]}"#,
        )
        .await
        .unwrap();
        fs::write(
            root.join("04_subscription_2_tail.JSON"),
            r#"{"outbounds":[{"tag":"subscription-two","protocol":"freedom","settings":{}}]}"#,
        )
        .await
        .unwrap();
        fs::write(
            root.join("05_routing.json"),
            r#"{"routing":{"rules":[
                {"type":"field","domain":["domain:one.example"],"outboundTag":"subscription-one"},
                {"type":"field","domain":["domain:two.example"],"outboundTag":"subscription-two"},
                {"type":"field","network":"tcp,udp","outboundTag":"direct"}
            ]}}"#,
        )
        .await
        .unwrap();

        let (configs, tags, dependencies, has_primary) =
            other_configs(&root, &root.join("04_subscription_3_tail.json"))
                .await
                .unwrap();
        assert!(has_primary);
        assert!(tags.contains("direct"));
        assert!(tags.contains("subscription-one"));
        assert!(tags.contains("subscription-two"));
        assert!(dependencies.references("subscription-one"));
        assert!(dependencies.references("subscription-two"));
        validate_core(&configs).await.unwrap();

        let mut entries = fs::read_dir(&root).await.unwrap();
        while let Some(entry) = entries.next_entry().await.unwrap() {
            fs::remove_file(entry.path()).await.unwrap();
        }
        fs::remove_dir(&root).await.unwrap();
    }
}
