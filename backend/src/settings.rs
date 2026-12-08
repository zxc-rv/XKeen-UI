use crate::types::*;
use axum::extract::State;
use axum::response::{IntoResponse, Json};

pub async fn get_settings(State(state): State<AppState>) -> impl IntoResponse {
    let s = state.settings.read().unwrap();
    Json(
        serde_json::json!({ "success": true, "gui": s.gui, "updater": s.updater, "log": s.log, "clash_api": s.clash_api, "auth": { "enabled": s.auth.enabled }, "plugins": s.plugins, "ui": s.ui, "config_history": s.config_history }),
    )
}

pub async fn patch_settings(State(state): State<AppState>, Json(patch): Json<serde_json::Value>) -> impl IntoResponse {
    let _guard = state.app_config_lock.lock().await;
    let mut file_json = tokio::fs::read_to_string(APP_CONFIG)
        .await
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or(serde_json::json!({}));

    let patch_sets_tz = patch.get("log").and_then(|l| l.get("timezone")).is_some();

    json_merge(&mut file_json, patch);

    if let serde_json::Value::Object(ref mut map) = file_json
        && let Some(legacy) = map.remove("timezoneOffset")
        && !patch_sets_tz
        && let Some(log) = map.entry("log").or_insert(serde_json::json!({})).as_object_mut()
    {
        log.insert("timezone".into(), legacy);
    }

    let mut settings: AppSettings = match serde_json::from_value(file_json.clone()) {
        Ok(s) => s,
        Err(e) => return Json(serde_json::json!({"success": false, "error": e.to_string()})),
    };

    if settings.log.timezone < -12 || settings.log.timezone > 14 {
        return Json(serde_json::json!({"success": false, "error": "Неверный часовой пояс"}));
    }
    if settings.config_history.max_snapshots > MAX_CONFIG_HISTORY_SNAPSHOTS {
        return Json(serde_json::json!({"success": false, "error": "Количество снимков должно быть от 0 до 100"}));
    }
    settings.clash_api.ping_url = settings.clash_api.ping_url.trim().to_string();
    if settings.clash_api.ping_url.is_empty() {
        return Json(serde_json::json!({"success": false, "error": "URL пинг-теста не может быть пустым"}));
    }
    if settings.clash_api.ping_timeout == 0 {
        return Json(serde_json::json!({"success": false, "error": "Таймаут пинг-теста должен быть больше 0"}));
    }
    if let Err(e) = settings.validate_plugins() {
        return Json(serde_json::json!({"success": false, "error": e}));
    }
    for (name, url) in [("Xray", &settings.updater.xray_repo), ("Mihomo", &settings.updater.mihomo_repo)] {
        if url.trim().is_empty() {
            return Json(
                serde_json::json!({"success": false, "error": format!("URL репозитория {} не может быть пустым", name)}),
            );
        }
        if !crate::updater::valid_repo_url(url) {
            return Json(
                serde_json::json!({"success": false, "error": format!("Некорректный URL репозитория {}", name)}),
            );
        }
    }
    if settings.updater.auto_check_ui > MAX_CHECK_INTERVAL_HOURS
        || settings.updater.auto_check_core > MAX_CHECK_INTERVAL_HOURS
    {
        return Json(
            serde_json::json!({"success": false, "error": format!("Интервал автопроверки: 0–{} ч", MAX_CHECK_INTERVAL_HOURS)}),
        );
    }
    file_json["updater"]["auto_check_ui"] = settings.updater.auto_check_ui.into();
    file_json["updater"]["auto_check_core"] = settings.updater.auto_check_core.into();
    file_json["config_history"]["max_snapshots"] = settings.config_history.max_snapshots.into();
    settings.normalize_proxies();
    settings.ui.hidden_files = {
        let mut seen = std::collections::HashSet::new();
        settings
            .ui
            .hidden_files
            .iter()
            .map(|f| f.trim())
            .filter(|f| !f.is_empty() && seen.insert((*f).to_string()))
            .map(|f| f.to_string())
            .collect()
    };

    *state.settings.write().unwrap() = settings;

    match write_settings(&file_json).await {
        Ok(_) => Json(serde_json::json!({"success": true})),
        Err(e) => Json(serde_json::json!({"success": false, "error": e.to_string()})),
    }
}

async fn write_settings(file_json: &serde_json::Value) -> std::io::Result<()> {
    tokio::fs::create_dir_all(XKEEN_CONF_DIR).await?;
    let serialized = serde_json::to_string_pretty(file_json).unwrap();
    let tmp = format!("{}.tmp", APP_CONFIG);
    tokio::fs::write(&tmp, &serialized).await?;
    tokio::fs::rename(&tmp, APP_CONFIG).await
}

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
pub(crate) async fn hide_config_file(state: &AppState, file: &str) -> Result<(), String> {
    let _guard = state.app_config_lock.lock().await;
    let mut hidden = state.settings.read().unwrap().ui.hidden_files.clone();
    if hidden.iter().any(|entry| entry == file) {
        return Ok(());
    }
    hidden.push(file.to_owned());
    let mut file_json = match tokio::fs::read_to_string(APP_CONFIG).await {
        Ok(content) => serde_json::from_str::<serde_json::Value>(&content).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e.to_string()),
    };
    json_merge(&mut file_json, serde_json::json!({"ui": {"hidden_files": hidden}}));
    write_settings(&file_json).await.map_err(|e| e.to_string())?;
    state.settings.write().unwrap().ui.hidden_files = hidden;
    Ok(())
}

fn json_merge(a: &mut serde_json::Value, b: serde_json::Value) {
    match (a, b) {
        (serde_json::Value::Object(a), serde_json::Value::Object(b)) => {
            for (k, v) in b {
                json_merge(a.entry(k).or_insert(serde_json::Value::Null), v);
            }
        }
        (a, b) => *a = b,
    }
}
