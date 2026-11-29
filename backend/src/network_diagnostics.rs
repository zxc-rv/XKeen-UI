use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const MAX_TARGET_LEN: usize = 2048;
const MAX_OUTPUT: usize = 512 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetRequest {
    target: String,
    #[serde(default)]
    method: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticResponse {
    success: bool,
    output: String,
    exit_code: Option<i32>,
    elapsed_ms: u128,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl DiagnosticResponse {
    fn failure(error: impl Into<String>) -> Self {
        Self {
            success: false,
            output: String::new(),
            exit_code: None,
            elapsed_ms: 0,
            truncated: false,
            error: Some(error.into()),
        }
    }
}

struct ProcessOutput {
    status: Option<i32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    truncated: bool,
    elapsed_ms: u128,
}

pub async fn post_curl(Json(request): Json<TargetRequest>) -> Response {
    let url = match validate_url(&request.target) {
        Ok(url) => url,
        Err(error) => return response(StatusCode::BAD_REQUEST, DiagnosticResponse::failure(error)),
    };

    let method = request.method.as_deref().unwrap_or("GET").to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "HEAD") {
        return response(
            StatusCode::BAD_REQUEST,
            DiagnosticResponse::failure("Поддерживаются только GET и HEAD"),
        );
    }

    let Some(curl) = find_binary(&["/opt/bin/curl", "/opt/usr/bin/curl", "/usr/bin/curl", "/bin/curl"]) else {
        return response(StatusCode::NOT_FOUND, DiagnosticResponse::failure("Не найден curl"));
    };

    let mut args = vec![
        "--disable".to_string(),
        "--silent".to_string(),
        "--show-error".to_string(),
        "--location".to_string(),
        "--max-redirs".to_string(),
        "5".to_string(),
        "--max-time".to_string(),
        "15".to_string(),
        "--max-filesize".to_string(),
        "524288".to_string(),
        "--proto".to_string(),
        "=http,https".to_string(),
        "--proto-redir".to_string(),
        "=http,https".to_string(),
        "--write-out".to_string(),
        "\n\nHTTP %{http_code} · %{time_total}s · %{size_download} bytes\n".to_string(),
    ];
    if method == "HEAD" {
        args.push("--head".to_string());
    }
    args.extend(["--".to_string(), url]);

    run_and_respond(curl, args, Duration::from_secs(18)).await
}

pub async fn post_ping(Json(request): Json<TargetRequest>) -> Response {
    let target = request.target.trim();
    if !valid_host_or_ip(target) {
        return response(
            StatusCode::BAD_REQUEST,
            DiagnosticResponse::failure("Введите домен или IP-адрес"),
        );
    }

    let Some(ping) = find_binary(&["/opt/bin/ping", "/usr/bin/ping", "/bin/ping"]) else {
        return response(StatusCode::NOT_FOUND, DiagnosticResponse::failure("Не найден ping"));
    };

    let args = vec![
        "-c".to_string(),
        "4".to_string(),
        "-W".to_string(),
        "2".to_string(),
        target.to_string(),
    ];
    run_and_respond(ping, args, Duration::from_secs(12)).await
}

pub async fn post_dns(Json(request): Json<TargetRequest>) -> Response {
    let target = request.target.trim().trim_end_matches('.');
    if !valid_host_or_ip(target) {
        return response(StatusCode::BAD_REQUEST, DiagnosticResponse::failure("Введите домен или IP-адрес"));
    }
    let Some(nslookup) = find_binary(&["/opt/bin/nslookup", "/usr/bin/nslookup", "/bin/nslookup"]) else {
        return response(StatusCode::NOT_FOUND, DiagnosticResponse::failure("Не найдена утилита nslookup"));
    };
    run_and_respond(nslookup, vec![target.to_owned()], Duration::from_secs(12)).await
}

pub async fn post_ipinfo(Json(request): Json<TargetRequest>) -> Response {
    let target = request.target.trim();
    if !valid_host_or_ip(target) {
        return response(
            StatusCode::BAD_REQUEST,
            DiagnosticResponse::failure("Введите домен или IP-адрес"),
        );
    }

    let Some(ipinfo) = find_binary(&["/opt/bin/ipinfo", "/opt/usr/bin/ipinfo", "/usr/bin/ipinfo", "/bin/ipinfo"]) else {
        return response(
            StatusCode::NOT_FOUND,
            DiagnosticResponse::failure("Не найдена утилита ipinfo. Установите пакет Ipinfo."),
        );
    };

    let args = vec![target.to_owned()];
    run_and_respond(ipinfo, args, Duration::from_secs(120)).await
}

fn response(status: StatusCode, body: DiagnosticResponse) -> Response {
    (status, Json(body)).into_response()
}

fn validate_url(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_TARGET_LEN {
        return Err("Введите URL длиной до 2048 символов".into());
    }
    let url = reqwest::Url::parse(raw).map_err(|_| "Введите полный URL, начиная с http:// или https://")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Разрешены только HTTP/HTTPS URL без логина и пароля".into());
    }
    Ok(url.to_string())
}

fn valid_host_or_ip(target: &str) -> bool {
    if target.is_empty() || target.len() > 253 || target.starts_with('-') {
        return false;
    }
    if target.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    target.split('.').all(|part| {
        !part.is_empty()
            && part.len() <= 63
            && !part.starts_with('-')
            && !part.ends_with('-')
            && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    })
}

fn find_binary(candidates: &[&str]) -> Option<String> {
    candidates
        .iter()
        .find(|path| Path::new(path).is_file())
        .map(|path| (*path).to_string())
}

async fn run_and_respond(binary: String, args: Vec<String>, timeout: Duration) -> Response {
    match run_limited(&binary, &args, timeout).await {
        Ok(result) => {
            let mut output = String::from_utf8_lossy(&result.stdout).into_owned();
            let stderr = String::from_utf8_lossy(&result.stderr).trim().to_string();
            if !stderr.is_empty() {
                if !output.is_empty() {
                    output.push_str("\n");
                }
                output.push_str(&stderr);
            }
            response(
                StatusCode::OK,
                DiagnosticResponse {
                    success: result.status == Some(0),
                    output,
                    exit_code: result.status,
                    elapsed_ms: result.elapsed_ms,
                    truncated: result.truncated,
                    error: None,
                },
            )
        }
        Err(error) => response(StatusCode::BAD_GATEWAY, DiagnosticResponse::failure(error)),
    }
}

async fn run_limited(binary: &str, args: &[String], timeout: Duration) -> Result<ProcessOutput, String> {
    let started = Instant::now();
    let mut command = Command::new(binary);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|error| format!("Не удалось запустить команду: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Не удалось прочитать вывод команды".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Не удалось прочитать ошибки команды".to_string())?;
    let stdout_task = tokio::spawn(read_limited(stdout, MAX_OUTPUT));
    let stderr_task = tokio::spawn(read_limited(stderr, 16 * 1024));

    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) => status.code(),
        Ok(Err(error)) => return Err(format!("Ошибка выполнения команды: {error}")),
        Err(_) => {
            let _ = child.kill().await;
            return Err("Проверка превысила лимит времени".into());
        }
    };

    let (stdout, stdout_truncated) = stdout_task
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    let (stderr, stderr_truncated) = stderr_task
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    Ok(ProcessOutput {
        status,
        stdout,
        stderr,
        truncated: stdout_truncated || stderr_truncated,
        elapsed_ms: started.elapsed().as_millis(),
    })
}

async fn read_limited<R: tokio::io::AsyncRead + Unpin>(mut reader: R, max_bytes: usize) -> io::Result<(Vec<u8>, bool)> {
    let mut output = Vec::with_capacity(max_bytes.min(8192));
    let mut buffer = [0u8; 8192];
    let mut truncated = false;
    loop {
        let read = reader.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        let remaining = max_bytes.saturating_sub(output.len());
        output.extend_from_slice(&buffer[..read.min(remaining)]);
        truncated |= read > remaining;
    }
    Ok((output, truncated))
}
