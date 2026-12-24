use crate::types::AppState;
use axum::extract::State;
use axum::response::Json;
use serde_json::Value;
use std::time::Duration;

pub(crate) async fn fetch_rci_timezone(state: &AppState) -> Result<i32, String> {
    match fetch_rci_timezone_inner(state).await {
        Ok(timezone) => Ok(timezone),
        Err(rci_error) => match fetch_date_timezone().await {
            Ok(timezone) => Ok(timezone),
            Err(date_error) => Err(format!("{rci_error}; {date_error}")),
        },
    }
}

async fn fetch_rci_timezone_inner(state: &AppState) -> Result<i32, String> {
    let mut request = state
        .http_client
        .get("http://127.0.0.1:79/rci/show/clock/date")
        .timeout(Duration::from_secs(5));
    if let Some(token) = state.rci_token.as_ref() {
        request = request.header("X-Ndma-Tkn", token);
    }

    let response = request.send().await.map_err(|e| format!("Ошибка запроса RCI: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("RCI вернул {}", response.status()));
    }

    let data = response
        .json::<Value>()
        .await
        .map_err(|e| format!("Ошибка разбора ответа RCI: {e}"))?;
    let tz = data
        .get("tz")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .ok_or_else(|| "RCI не вернул данные часового пояса".to_string())?;

    let std_offset = tz
        .get("stdoffset")
        .and_then(Value::as_i64)
        .ok_or_else(|| "RCI не вернул смещение часового пояса".to_string())?;
    let dst_offset = tz.get("dstoffset").and_then(Value::as_i64).unwrap_or(0);
    let dst_active = match data.get("dst") {
        Some(Value::Bool(active)) => *active,
        Some(Value::String(value)) => value.eq_ignore_ascii_case("active"),
        Some(Value::Number(value)) => value.as_i64().is_some_and(|v| v != 0),
        _ => false,
    };
    let offset_seconds = std_offset + if dst_active { dst_offset } else { 0 };
    let timezone = (offset_seconds / 3600) as i32;

    Ok(timezone)
}

async fn fetch_date_timezone() -> Result<i32, String> {
    let output = tokio::process::Command::new("date")
        .arg("+%z")
        .output()
        .await
        .map_err(|e| format!("Ошибка запуска date: {e}"))?;
    if !output.status.success() {
        return Err(format!("date вернул {}", output.status));
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    parse_date_timezone(&raw).ok_or_else(|| format!("Не удалось разобрать часовой пояс date: {}", raw.trim()))
}

fn parse_date_timezone(raw: &str) -> Option<i32> {
    let value = raw.trim();
    let (sign, rest) = match value.as_bytes().first()? {
        b'+' => (1, &value[1..]),
        b'-' => (-1, &value[1..]),
        _ => return None,
    };
    let rest = rest.replace(':', "");
    if rest.len() != 4 || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let hours: i32 = rest[..2].parse().ok()?;
    let minutes: i32 = rest[2..].parse().ok()?;
    Some(sign * (hours * 3600 + minutes * 60) / 3600)
}

pub async fn get_timezone(State(state): State<AppState>) -> Json<Value> {
    match fetch_rci_timezone(&state).await {
        Ok(timezone) => {
            *state.timezone.write().unwrap() = timezone;
            Json(serde_json::json!({ "success": true, "timezone": timezone }))
        }
        Err(error) => Json(serde_json::json!({ "success": false, "error": error })),
    }
}

fn memory_value(data: &serde_json::Value, key: &str) -> Option<u64> {
    data.get(key)?.as_u64().map(|value| value * 1024)
}

pub async fn get_system_stats(State(state): State<AppState>) -> Json<serde_json::Value> {
    let mut request = state
        .http_client
        .get("http://127.0.0.1:79/rci/show/system")
        .timeout(Duration::from_secs(5));
    if let Some(token) = state.rci_token.as_ref() {
        request = request.header("X-Ndma-Tkn", token);
    }

    let response = match request.send().await {
        Ok(response) if response.status().is_success() => response,
        Ok(response) => {
            let status = response.status();
            return Json(serde_json::json!({
                "success": false,
                "status": status.as_u16(),
                "error": format!("RCI вернул {status}"),
            }));
        }
        Err(error) => return Json(serde_json::json!({ "success": false, "error": error.to_string() })),
    };

    let data = match response.json::<serde_json::Value>().await {
        Ok(data) => data,
        Err(error) => return Json(serde_json::json!({ "success": false, "error": error.to_string() })),
    };
    let memory_total = memory_value(&data, "memtotal");
    let memory_used = data
        .get("memory")
        .and_then(|value| value.as_str())
        .and_then(|value| value.split_once('/'))
        .and_then(|(used, _)| used.parse::<u64>().ok())
        .map(|value| value * 1024);

    match (
        memory_used,
        memory_total,
        data.get("cpuload").and_then(|value| value.as_f64()),
    ) {
        (Some(memory_used), Some(memory_total), Some(cpu_usage)) => Json(serde_json::json!({
            "success": true,
            "memoryUsed": memory_used,
            "memoryTotal": memory_total,
            "cpuUsage": cpu_usage,
        })),
        _ => Json(serde_json::json!({ "success": false, "error": "RCI вернул неполные системные метрики" })),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_date_timezone;

    #[test]
    fn parses_date_timezone_offsets() {
        assert_eq!(parse_date_timezone("+0300\n"), Some(3));
        assert_eq!(parse_date_timezone("-0500"), Some(-5));
        assert_eq!(parse_date_timezone("+05:30"), Some(5));
        assert_eq!(parse_date_timezone("UTC"), None);
    }
}
