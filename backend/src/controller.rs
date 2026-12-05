use crate::logger::log;
use crate::types::*;
use axum::extract::State;
use axum::response::{IntoResponse, Json};
use nix::sys::resource::{Resource, setrlimit};
use nix::sys::signal::{Signal, kill};
use nix::unistd::{Gid, Pid, setgid, setsid};
use serde::Deserialize;
use std::collections::HashSet;
use std::fs::Permissions;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use tokio::fs::{self, set_permissions};
use tokio::process::Command;

const CORE_NAMES: [&str; 2] = ["xray", "mihomo"];

#[derive(Deserialize)]
pub struct ControlReq {
    action: String,
    #[serde(default)]
    core: String,
}

pub fn find_init_file(log_enabled: bool) -> Option<String> {
    let (mut path, mut source) = (None, "fallback");

    if let Ok(content) = std::fs::read_to_string("/opt/sbin/.xkeen/01_info/01_info_variable.sh") {
        let (mut dir, mut file) = (None, None);
        for line in content.lines() {
            let clean = line.split('#').next().unwrap_or("").trim();
            if let Some(v) = clean.strip_prefix("initd_dir=") {
                dir = Some(v.trim_matches(&['"', '\''][..]));
            } else if let Some(v) = clean.strip_prefix("initd_file=") {
                file = Some(v.trim_matches(&['"', '\''][..]));
            }
        }
        if let (Some(d), Some(f)) = (dir, file) {
            path = Some(f.replace("$initd_dir", d));
            source = "var";
        }
    }

    let final_path = path.or_else(|| {
        [S99XKEEN, S24XRAY]
            .into_iter()
            .find(|p| Path::new(p).exists())
            .map(String::from)
    });

    if log_enabled && let Some(p) = &final_path {
        println!("{} [INFO] Defined initd_file ({}): {}", crate::logger::ts(), source, p);
    }

    final_path
}

async fn resolve_init_file(state: &AppState) -> Result<String, String> {
    if let Some(path) = state.init_file.read().unwrap().clone()
        && Path::new(&path).exists()
    {
        return Ok(path);
    }
    let new_path = tokio::task::spawn_blocking(|| find_init_file(false))
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Не найден init файл XKeen".to_string())?;
    println!("{} [INFO] Updated initd_file: {}", crate::logger::ts(), new_path);
    *state.init_file.write().unwrap() = Some(new_path.clone());
    Ok(new_path)
}

pub async fn run_init_command(state: &AppState, args: &[&str]) -> Result<(), String> {
    let path = resolve_init_file(state).await?;
    let mut command = Command::new(&path);
    command.args(args);
    if let Ok(file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(error_log_path())
    {
        command.stdout(file.try_clone().unwrap()).stderr(file);
    }
    match command.status().await {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("{}: {}", path, status)),
        Err(error) => {
            *state.init_file.write().unwrap() = None;
            Err(format!("{}: {}", path, error))
        }
    }
}

fn get_core_info(name: &str) -> CoreInfo {
    match name {
        "mihomo" => CoreInfo {
            name: "mihomo".into(),
            conf_dir: MIHOMO_CONF_DIR.into(),
            is_json: false,
        },
        _ => CoreInfo {
            name: "xray".into(),
            conf_dir: XRAY_CONF_DIR.into(),
            is_json: true,
        },
    }
}

pub fn get_pid(name: &str) -> Vec<i32> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return vec![];
    };
    entries
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let pid = path.file_name()?.to_str()?.parse::<i32>().ok()?;
            let comm = std::fs::read_to_string(path.join("comm")).ok()?;
            (comm.trim_end_matches('\n') == name).then_some(pid)
        })
        .collect()
}

fn is_temporary_xray(cmdline: &[u8]) -> bool {
    cmdline.split(|byte| *byte == 0).any(|arg| {
        arg == b"-test"
            || arg == b"version"
            || arg.starts_with(b"@healthcheck-")
            || arg.starts_with(b"@xkeen-ui-test-cfg-")
    })
}

fn is_managed_xray_process(cmdline: &[u8], environ: &[u8], state: Option<char>) -> bool {
    let arguments: Vec<_> = cmdline.split(|byte| *byte == 0).filter(|arg| !arg.is_empty()).collect();
    if arguments.is_empty() || matches!(state, Some('Z' | 'X')) || is_temporary_xray(cmdline) {
        return false;
    }
    if !arguments.iter().any(|arg| *arg == b"run") {
        return false;
    }
    let has_environment = |key: &[u8], expected: &[u8]| {
        environ
            .split(|byte| *byte == 0)
            .any(|entry| entry.strip_prefix(key).is_some_and(|value| value == expected))
    };
    has_environment(b"XRAY_LOCATION_CONFDIR=", XRAY_CONF_DIR.as_bytes())
        && has_environment(b"XRAY_LOCATION_ASSET=", XRAY_ASSET_DIR.as_bytes())
}

fn process_state(stat: &str) -> Option<char> {
    stat.rsplit_once(") ")?.1.chars().next()
}

/// Xray subprocesses used for pings and config validation are not the managed core.
pub fn get_main_xray_pids() -> Vec<i32> {
    get_pid("xray")
        .into_iter()
        .filter(|pid| {
            let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
            let environ = std::fs::read(format!("/proc/{pid}/environ")).unwrap_or_default();
            let state = std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .ok()
                .and_then(|stat| process_state(&stat));
            is_managed_xray_process(&cmdline, &environ, state)
        })
        .collect()
}

fn running_cores() -> HashSet<&'static str> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return HashSet::new();
    };
    entries
        .flatten()
        .filter_map(|entry| std::fs::read_to_string(entry.path().join("comm")).ok())
        .filter_map(|comm| CORE_NAMES.into_iter().find(|name| *name == comm.trim_end()))
        .collect()
}

pub async fn soft_restart(core: &str) -> Result<(), String> {
    let pids = if core == "xray" {
        get_main_xray_pids()
    } else {
        get_pid(core)
    };
    for pid in pids {
        _ = kill(Pid::from_raw(pid), Signal::SIGKILL);
    }

    let mut cmd = Command::new(core);
    match core {
        "mihomo" => {
            cmd.env("CLASH_HOME_DIR", MIHOMO_CONF_DIR);
        }
        _ => {
            cmd.arg("run");
            cmd.envs([
                ("XRAY_LOCATION_CONFDIR", XRAY_CONF_DIR),
                ("XRAY_LOCATION_ASSET", XRAY_ASSET_DIR),
            ]);
        }
    }

    let lim = if cfg!(target_arch = "aarch64") { 40000 } else { 10000 };
    unsafe {
        cmd.pre_exec(move || {
            setsid()?;
            setgid(Gid::from_raw(11111))?;
            setrlimit(Resource::RLIMIT_NOFILE, lim, lim)?;
            Ok(())
        });
    }

    if let Ok(f) = std::fs::File::options()
        .append(true)
        .create(true)
        .open(error_log_path())
    {
        cmd.stdout(f.try_clone().unwrap()).stderr(f);
    }

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    match child.try_wait() {
        Ok(Some(status)) if !status.success() => {
            return Err(format!("Не удалось перезапустить {}: {}", core, status));
        }
        _ => {
            tokio::spawn(async move {
                _ = child.wait().await;
            });
        }
    }

    Ok(())
}

pub async fn get_control(State(state): State<AppState>) -> impl IntoResponse {
    let running = tokio::task::spawn_blocking(running_cores).await.unwrap_or_default();
    let mut running = running;
    if get_main_xray_pids().is_empty() {
        running.remove("xray");
    } else {
        running.insert("xray");
    }
    let mut current_core = state.core.read().unwrap().clone();

    if !running.contains(current_core.name.as_str()) {
        let alt_core = if current_core.name == "mihomo" {
            "xray"
        } else {
            "mihomo"
        };

        current_core = if running.contains(alt_core) {
            get_core_info(alt_core)
        } else {
            let path = state.init_file.read().unwrap().clone();
            let configuration = match path {
                Some(path) => fs::read_to_string(path).await.unwrap_or_default(),
                None => String::new(),
            };
            get_core_info(if configuration.contains("name_client=\"mihomo\"") {
                "mihomo"
            } else {
                "xray"
            })
        };
        *state.core.write().unwrap() = current_core.clone();
    }

    let mut available_cores = Vec::new();
    for name in CORE_NAMES {
        if fs::metadata(format!("/opt/sbin/{name}")).await.is_ok() {
            available_cores.push(name);
        }
    }
    let running_status = available_cores.iter().any(|name| running.contains(name));

    Json(
        serde_json::json!({ "success": true, "cores": available_cores, "currentCore": current_core.name, "running": running_status }),
    )
}

async fn check_core_config(core: &str) -> Result<(), String> {
    if core == "xray" {
        fs::create_dir_all(XRAY_CONF_DIR).await.ok();
        let has_json = std::fs::read_dir(XRAY_CONF_DIR)
            .map(|dir| dir.flatten().any(|e| e.path().extension().is_some_and(|x| x == "json")))
            .unwrap_or(false);
        if !has_json {
            return Err(
                "Не найдены конфигурационные файлы. Настройте их в /opt/etc/xray/configs перед запуском".into(),
            );
        }
    }
    Ok(())
}

pub async fn error_log_length() -> usize {
    fs::metadata(error_log_path())
        .await
        .map(|metadata| metadata.len() as usize)
        .unwrap_or(0)
}

pub async fn wait_mihomo_ready(start_offset: usize) -> Result<(), String> {
    const MARKER: &[u8] = b"Initial configuration complete";
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    while tokio::time::Instant::now() < deadline {
        let content = fs::read(error_log_path()).await.unwrap_or_default();
        let fresh = content.get(start_offset..).unwrap_or(&content);
        if fresh
            .windows(MARKER.len())
            .any(|window| window.eq_ignore_ascii_case(MARKER))
        {
            return Ok(());
        }
        if tokio::task::spawn_blocking(|| get_pid("mihomo"))
            .await
            .unwrap_or_default()
            .is_empty()
        {
            return Err("Mihomo завершился при запуске".into());
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    if tokio::task::spawn_blocking(|| get_pid("mihomo"))
        .await
        .unwrap_or_default()
        .is_empty()
    {
        return Err("Mihomo не сообщил о готовности за 15с".into());
    }
    log("WARN", "Маркер готовности не найден, но процесс жив".into());
    Ok(())
}

pub async fn post_control(State(state): State<AppState>, Json(req): Json<ControlReq>) -> impl IntoResponse {
    let _writer = crate::configs::CONFIG_WRITER.lock().await;
    match req.action.as_str() {
        "switchCore" => {
            let old = state.core.read().unwrap().name.clone();
            if old == req.core {
                return Json(ApiResponse {
                    success: true,
                    error: None,
                    data: None,
                });
            }

            #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
            if old == "xray"
                && let Err(error) = crate::xray_managed_subscriptions::record_manual_xray_stop().await
            {
                return Json(ApiResponse {
                    success: false,
                    error: Some(error),
                    data: None,
                });
            }

            let init_file = match resolve_init_file(&state).await {
                Ok(p) => p,
                Err(e) => {
                    return Json(ApiResponse {
                        success: false,
                        error: Some(e),
                        data: None,
                    });
                }
            };
            _ = Command::new(&init_file).arg("stop").status().await;

            if let Ok(content) = fs::read_to_string(&init_file).await {
                let new_content = content.replace(
                    &format!("name_client=\"{}\"", old),
                    &format!("name_client=\"{}\"", req.core),
                );
                _ = fs::write(&init_file, new_content).await;
                _ = set_permissions(&init_file, Permissions::from_mode(0o755)).await;
            }

            *state.core.write().unwrap() = get_core_info(&req.core);

            if let Err(e) = check_core_config(&req.core).await {
                log("ERROR", e);
                return Json(ApiResponse {
                    success: false,
                    error: Some(format!(
                        "Не удалось запустить {}{}",
                        req.core[..1].to_uppercase(),
                        &req.core[1..]
                    )),
                    data: None,
                });
            }

            let is_mihomo = req.core == "mihomo";
            if is_mihomo {
                _ = fs::write(error_log_path(), b"").await;
            }
            let log_offset = if is_mihomo { error_log_length().await } else { 0 };

            if let Err(e) = run_init_command(&state, &["start", "on"]).await {
                return Json(ApiResponse {
                    success: false,
                    error: Some(e),
                    data: None,
                });
            }
            if is_mihomo && let Err(e) = wait_mihomo_ready(log_offset).await {
                return Json(ApiResponse {
                    success: false,
                    error: Some(e),
                    data: None,
                });
            }
        }
        "softRestart" => {
            if let Err(e) = soft_restart("xray").await {
                return Json(ApiResponse {
                    success: false,
                    error: Some(e),
                    data: None,
                });
            }
        }
        a if ["start", "stop", "hardRestart"].contains(&a) => {
            let arg = match a {
                "start" => "start",
                "stop" => "stop",
                _ => "restart",
            };

            let cur_name = state.core.read().unwrap().name.clone();
            if (a == "start" || a == "hardRestart")
                && let Err(e) = check_core_config(&cur_name).await
            {
                log("ERROR", e);
                return Json(ApiResponse {
                    success: false,
                    error: Some(format!(
                        "Не удалось запустить {}{}",
                        cur_name[..1].to_uppercase(),
                        &cur_name[1..]
                    )),
                    data: None,
                });
            }
            if cur_name == "mihomo" && (a == "start" || a == "hardRestart") {
                _ = fs::write(error_log_path(), b"").await;
            }

            #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
            if a == "stop"
                && cur_name == "xray"
                && let Err(error) = crate::xray_managed_subscriptions::record_manual_xray_stop().await
            {
                return Json(ApiResponse {
                    success: false,
                    error: Some(error),
                    data: None,
                });
            }

            let args: &[&str] = match a {
                "start" => &["start", "on"],
                "hardRestart" => &["restart", "on"],
                _ => &[arg],
            };

            let mihomo_boot =
                cur_name == "mihomo" && (a == "hardRestart" || (a == "start" && get_pid("mihomo").is_empty()));
            let boot_log_offset = if mihomo_boot { error_log_length().await } else { 0 };

            if let Err(e) = run_init_command(&state, args).await {
                return Json(ApiResponse {
                    success: false,
                    error: Some(e),
                    data: None,
                });
            }

            if mihomo_boot && let Err(e) = wait_mihomo_ready(boot_log_offset).await {
                return Json(ApiResponse {
                    success: false,
                    error: Some(e),
                    data: None,
                });
            }
        }
        _ => {
            return Json(ApiResponse {
                success: false,
                error: Some("Bad action".into()),
                data: None,
            });
        }
    }
    Json(ApiResponse::<()> {
        success: true,
        error: None,
        data: None,
    })
}

#[cfg(test)]
mod xray_process_tests {
    use super::{is_managed_xray_process, is_temporary_xray, process_state};

    #[test]
    fn distinguishes_healthchecks_and_validations_from_main_xray() {
        assert!(is_temporary_xray(b"xray\0-format\0json\0-c\0@healthcheck-12-34\0"));
        assert!(is_temporary_xray(b"xray\0run\0-test\0-format\0json\0"));
        assert!(!is_temporary_xray(b"xray\0run\0"));
    }

    #[test]
    fn identifies_only_live_xkeen_xray_with_expected_config_environment() {
        let args = b"xray\0run\0";
        let environment =
            b"PATH=/opt/bin\0XRAY_LOCATION_CONFDIR=/opt/etc/xray/configs\0XRAY_LOCATION_ASSET=/opt/etc/xray/dat\0";
        assert!(is_managed_xray_process(args, environment, Some('S')));
        assert!(!is_managed_xray_process(b"", environment, Some('S')));
        assert!(!is_managed_xray_process(args, b"", Some('S')));
        assert!(!is_managed_xray_process(
            args,
            b"XRAY_LOCATION_CONFDIR=/tmp/xray\0XRAY_LOCATION_ASSET=/tmp/dat\0",
            Some('S')
        ));
        assert!(!is_managed_xray_process(args, environment, Some('Z')));
        assert!(!is_managed_xray_process(b"xray\0run\0-test\0", environment, Some('S')));
        assert_eq!(process_state("315 (xray) S 1 2 3"), Some('S'));
        assert_eq!(process_state("invalid"), None);
    }
}
