use crate::types::{AppState, S99XKEEN_UI, UpdateSession};
use axum::extract::{Json, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use serde::Deserialize;
use std::process::Stdio;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{Mutex, mpsc};

const XKEEN_BIN: &str = "/opt/sbin/xkeen";
const XKEEN_UI_BIN: &str = "/opt/sbin/xkeen-ui";
const MAX_CUSTOM_COMMAND_LENGTH: usize = 2048;
const MAX_CUSTOM_ARGUMENTS: usize = 64;

static COMMAND_STDIN: LazyLock<Mutex<Option<tokio::process::ChildStdin>>> = LazyLock::new(|| Mutex::new(None));
static COMMAND_NUMERIC_INPUT: AtomicBool = AtomicBool::new(false);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandRequest {
    command: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandInputRequest {
    input: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandControlRequest {
    action: String,
}

pub async fn post_input(Json(req): Json<CommandInputRequest>) -> impl IntoResponse {
    let input = req.input.trim();
    if input.is_empty() || input.len() > 1024 || input.chars().any(|ch| matches!(ch, '\n' | '\r' | '\0')) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "success": false, "error": "Введите одну строку ответа (до 1024 байт)" })),
        );
    }
    if COMMAND_NUMERIC_INPUT.load(Ordering::Relaxed)
        && (input.len() != 1 || !input.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "success": false, "error": "Введите одну цифру" })),
        );
    }
    let mut stdin = COMMAND_STDIN.lock().await;
    let Some(stdin) = stdin.as_mut() else {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "success": false, "error": "Команда сейчас не ожидает ввода" })),
        );
    };
    if let Err(error) = stdin.write_all(format!("{input}\n").as_bytes()).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(
                serde_json::json!({ "success": false, "error": format!("Не удалось передать ответ команде: {error}") }),
            ),
        );
    }
    if let Err(error) = stdin.flush().await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(
                serde_json::json!({ "success": false, "error": format!("Не удалось передать ответ команде: {error}") }),
            ),
        );
    }
    (StatusCode::OK, Json(serde_json::json!({ "success": true })))
}

pub async fn get_instance() -> impl IntoResponse {
    (
        [("cache-control", "no-store")],
        Json(serde_json::json!({ "pid": std::process::id() })),
    )
}

pub async fn post_command(State(state): State<AppState>, Json(req): Json<CommandRequest>) -> impl IntoResponse {
    let parsed = match parse_exec_command(&req.command) {
        Ok(parsed) => parsed,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "success": false, "error": error })),
            );
        }
    };
    let restart = parsed[0] == "xkeen-ui" && parsed[1] == "restart";
    if restart && !std::path::Path::new(S99XKEEN_UI).is_file() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "success": false, "error": "Init-скрипт XKeen UI не найден" })),
        );
    }
    let set_port = parsed[0] == "xkeen-ui" && parsed[1] == "set-port";
    let current_port = if restart || set_port { crate::running_ui_port() } else { None };
    let restart_port = if restart { crate::configured_ui_port().ok() } else { None };
    let requested_port = if set_port {
        parsed[2].parse::<u16>().ok()
    } else {
        restart_port
    };
    if let Some(port) = requested_port
        && Some(port) != current_port
        && std::net::TcpListener::bind(("0.0.0.0", port)).is_err()
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "success": false, "error": format!("Порт {port} недоступен") })),
        );
    }
    if !state.exec_session.try_begin() {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "success": false, "error": "Другая операция уже выполняется" })),
        );
    }
    tokio::spawn(run_command(state, req));
    let response = if restart {
        serde_json::json!({
            "success": true,
            "restart_pid": std::process::id(),
            "restart_port": restart_port,
            "current_port": current_port
        })
    } else {
        serde_json::json!({ "success": true })
    };
    (StatusCode::OK, Json(response))
}

pub async fn post_control(State(state): State<AppState>, Json(req): Json<CommandControlRequest>) -> impl IntoResponse {
    if req.action != "cancel" {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "success": false, "error": "Неизвестное действие" })),
        );
    }
    state.exec_session.cancel();
    (StatusCode::OK, Json(serde_json::json!({ "success": true })))
}

async fn run_command(state: AppState, req: CommandRequest) {
    let session = state.exec_session.clone();
    let result = run_command_inner(&req.command, &session).await;
    *COMMAND_STDIN.lock().await = None;
    COMMAND_NUMERIC_INPUT.store(false, Ordering::Relaxed);
    match result {
        Ok(()) => session.done(true, None),
        Err(error) => {
            session.log("error", format!("⨯ {error}"));
            session.done(false, Some(error));
        }
    }
    session.finish();
}

async fn run_command_inner(command: &str, session: &UpdateSession) -> Result<(), String> {
    let parsed = parse_exec_command(command)?;
    let (program, args) = parsed.split_first().ok_or("Пустая команда")?;
    let binary = if program == "xkeen-ui" { XKEEN_UI_BIN } else { XKEEN_BIN };
    let (label, stage, numeric_input) = command_info(program, args);
    let display_args = std::iter::once(program.clone())
        .chain(args.iter().map(|arg| quote_argument(arg)))
        .collect::<Vec<_>>()
        .join(" ");
    session.stage(stage);
    session.log("info", format!("$ {display_args}"));

    if program == "xkeen-ui" && stage == "restart" {
        session.log("info", "Перезапуск интерфейса...");
        // Give the HTTP acknowledgement a chance to reach the browser.
        tokio::time::sleep(Duration::from_millis(500)).await;
        if session.cancelled() {
            return Err("Операция прервана пользователем".into());
        }

        // Invoke the same init script as the CLI and self-updater. Do not pipe
        // its output or kill it when the current UI server is stopped.
        let status = Command::new(S99XKEEN_UI)
            .arg("restart")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(false)
            .status()
            .await
            .map_err(|e| format!("Не удалось перезапустить XKeen UI: {e}"))?;
        return if status.success() {
            Ok(())
        } else {
            Err(format!("Перезапуск XKeen UI завершился с ошибкой: {status}"))
        };
    }

    let mut ctl = session.ctl_rx.clone();

    let mut child = Command::new(binary)
        .args(args)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Не удалось запустить {label}: {e}"))?;

    COMMAND_NUMERIC_INPUT.store(numeric_input, Ordering::Relaxed);
    let interactive = numeric_input || stage == "custom";
    if interactive {
        *COMMAND_STDIN.lock().await = child.stdin.take();
    } else {
        drop(child.stdin.take());
    }

    let stdout = child.stdout.take().ok_or("Не удалось открыть stdout процесса")?;
    let stderr = child.stderr.take().ok_or("Не удалось открыть stderr процесса")?;
    let (tx, mut rx) = mpsc::unbounded_channel::<(bool, String)>();
    let out_tx = tx.clone();
    let out_reader = tokio::spawn(async move {
        let mut reader = stdout;
        let mut buf = [0u8; 4096];
        while let Ok(size) = reader.read(&mut buf).await {
            if size == 0 {
                break;
            }
            if out_tx
                .send((false, String::from_utf8_lossy(&buf[..size]).into_owned()))
                .is_err()
            {
                break;
            }
        }
    });
    let err_reader = tokio::spawn(async move {
        let mut reader = stderr;
        let mut buf = [0u8; 4096];
        while let Ok(size) = reader.read(&mut buf).await {
            if size == 0 {
                break;
            }
            if tx
                .send((true, String::from_utf8_lossy(&buf[..size]).into_owned()))
                .is_err()
            {
                break;
            }
        }
    });

    let mut output_closed = false;
    let mut output_started = false;
    let mut first_output_chunk = true;
    let mut cancelled = session.cancelled();
    let mut force_killed = false;
    let force_kill_timeout = tokio::time::sleep(Duration::from_secs(0));
    tokio::pin!(force_kill_timeout);
    if cancelled {
        signal_command_group(&mut child, Signal::SIGTERM).await;
        force_kill_timeout
            .as_mut()
            .reset(tokio::time::Instant::now() + Duration::from_secs(3));
    }
    while !output_closed {
        tokio::select! {
            output = rx.recv() => match output {
                Some((is_stderr, mut chunk)) => {
                    if !chunk.is_empty() {
                        if first_output_chunk {
                            first_output_chunk = false;
                            if let Some(rest) = chunk.strip_prefix("\r\n") {
                                chunk = rest.to_owned();
                            } else if let Some(rest) = chunk.strip_prefix('\n') {
                                chunk = rest.to_owned();
                            }
                        }
                        if chunk.is_empty() {
                            continue;
                        }
                        if output_started {
                            session.log_append(if is_stderr { "warn" } else { "info" }, chunk);
                        } else {
                            session.log(if is_stderr { "warn" } else { "info" }, chunk);
                            output_started = true;
                        }
                    }
                }
                None => output_closed = true,
            },
            changed = ctl.changed(), if !cancelled => {
                if changed.is_ok() && session.cancelled() {
                    cancelled = true;
                    signal_command_group(&mut child, Signal::SIGTERM).await;
                    force_kill_timeout
                        .as_mut()
                        .reset(tokio::time::Instant::now() + Duration::from_secs(3));
                }
            },
            _ = &mut force_kill_timeout, if cancelled && !force_killed => {
                force_killed = true;
                signal_command_group(&mut child, Signal::SIGKILL).await;
            }
        }
    }
    let status = child
        .wait()
        .await
        .map_err(|e| format!("Не удалось дождаться завершения {label}: {e}"))?;
    let _ = out_reader.await;
    let _ = err_reader.await;

    if cancelled {
        return Err("Операция прервана пользователем".into());
    }

    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "{label} завершилась с кодом {}",
            status
                .code()
                .map_or_else(|| "неизвестно".into(), |code| code.to_string())
        ))
    }
}

async fn signal_command_group(child: &mut tokio::process::Child, signal: Signal) {
    let signalled = child
        .id()
        .and_then(|pid| i32::try_from(pid).ok())
        .is_some_and(|pid| kill(Pid::from_raw(-pid), signal).is_ok());
    if !signalled {
        let _ = child.kill().await;
    }
}

fn command_info(program: &str, args: &[String]) -> (&'static str, &'static str, bool) {
    if program == "xkeen-ui" {
        return match args {
            [flag] if flag == "restart" => ("Перезапуск XKeen UI", "restart", false),
            [flag] if flag == "status" => ("Статус XKeen UI", "status", false),
            [flag] if flag == "get-port" => ("Настроенный порт XKeen UI", "status", false),
            [flag] if flag == "diagnostics" => ("Диагностика XKeen UI", "diagnostics", false),
            [flag] if flag == "logs" => ("Журнал XKeen UI", "diagnostics", false),
            [flag] if matches!(flag.as_str(), "-v" | "-V" | "--version") => ("Версия XKeen UI", "status", false),
            [flag] if matches!(flag.as_str(), "-h" | "--help") => ("Справка XKeen UI", "status", false),
            [flag, _] if flag == "set-port" => ("Изменение порта XKeen UI", "maintenance", false),
            _ => ("Команда XKeen UI", "status", false),
        };
    }
    match args {
        [flag] if flag == "-status" => ("Статус XKeen", "status", false),
        [flag] if flag == "-v" => ("Версия XKeen", "status", false),
        [flag] if flag == "-diag" => ("Диагностика XKeen", "diagnostics", false),
        [flag] if flag == "-dscp" => ("Статус маршрутизации по DSCP-меткам", "status", true),
        [flag] if flag == "-pr" => ("Проксирование трафика Entware", "status", true),
        [flag] if flag == "-channel" => ("Канал обновлений XKeen", "update", true),
        [flag, auto] if flag == "-uk" && auto == "auto" => ("Обновление XKeen", "update", false),
        [flag] if flag == "-ug" => ("Обновление GeoFile и GeoIPSET", "update", false),
        _ => ("Своя команда", "custom", false),
    }
}

fn parse_exec_command(command: &str) -> Result<Vec<String>, String> {
    if command.len() > MAX_CUSTOM_COMMAND_LENGTH {
        return Err("Команда слишком длинная".into());
    }

    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut escaped = false;
    let mut started = false;

    for ch in command.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            started = true;
            continue;
        }
        if ch == '\\' && quote != Some('\'') {
            escaped = true;
            started = true;
            continue;
        }
        if let Some(active_quote) = quote {
            if ch == active_quote {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '\'' | '"' => {
                quote = Some(ch);
                started = true;
            }
            c if c.is_whitespace() => {
                if started {
                    args.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            _ => {
                current.push(ch);
                started = true;
            }
        }
        if args.len() > MAX_CUSTOM_ARGUMENTS {
            return Err("Слишком много аргументов в команде".into());
        }
    }

    if escaped {
        current.push('\\');
    }
    if quote.is_some() {
        return Err("Проверьте парные кавычки в команде".into());
    }
    if started {
        args.push(current);
    }
    match args.first().map(String::as_str) {
        Some("xkeen") => {
            if args.len() < 2 {
                return Err("После xkeen укажите команду или аргумент".into());
            }
        }
        Some("xkeen-ui") => {
            // Only allow known CLI operations; restart has a dedicated lifecycle.
            match args.as_slice() {
                [_, arg] if matches!(arg.as_str(), "restart" | "status" | "get-port" | "diagnostics" | "logs" | "-v" | "-V" | "--version" | "-h" | "--help") => {}
                [_, arg, port] if arg == "set-port"
                    && port.bytes().all(|byte| byte.is_ascii_digit())
                    && port.parse::<u16>().is_ok_and(|value| value != 0) => {}
                _ => return Err("Недопустимая команда XKeen UI или порт (1–65535)".into()),
            }
        }
        _ => return Err("Команда должна начинаться с xkeen или xkeen-ui".into()),
    }
    if args.len() > MAX_CUSTOM_ARGUMENTS {
        return Err("Слишком много аргументов в команде".into());
    }
    Ok(args)
}

fn quote_argument(arg: &str) -> String {
    if arg.chars().any(char::is_whitespace) {
        format!("\"{}\"", arg.replace('"', "\\\""))
    } else {
        arg.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_supported_ui_commands() {
        for arg in ["restart", "status", "get-port", "diagnostics", "logs", "-v", "-V", "--version", "-h", "--help"] {
            let parsed = parse_exec_command(&format!("xkeen-ui {arg}")).unwrap();
            assert_eq!(parsed, vec!["xkeen-ui".to_owned(), arg.to_owned()]);
            assert!(!command_info(&parsed[0], &parsed[1..]).2);
            assert_ne!(command_info(&parsed[0], &parsed[1..]).1, "custom");
        }
    }

    #[test]
    fn restart_has_dedicated_noninteractive_stage() {
        let parsed = parse_exec_command("xkeen-ui restart").unwrap();
        assert_eq!(command_info(&parsed[0], &parsed[1..]).1, "restart");
        assert!(!command_info(&parsed[0], &parsed[1..]).2);
    }

    #[test]
    fn accepts_valid_port_changes() {
        for port in ["1", "1000", "65535"] {
            let parsed = parse_exec_command(&format!("xkeen-ui set-port {port}")).unwrap();
            assert_eq!(command_info(&parsed[0], &parsed[1..]).1, "maintenance");
        }
    }

    #[test]
    fn rejects_disruptive_or_unknown_ui_commands() {
        for command in [
            "xkeen-ui",
            "xkeen-ui -p 1001",
            "xkeen-ui start",
            "xkeen-ui stop",
            "xkeen-ui restart --help",
            "xkeen-ui reset-password",
            "xkeen-ui setup",
            "xkeen-ui create-init",
            "xkeen-ui set-port",
            "xkeen-ui set-port 0",
            "xkeen-ui set-port 65536",
            "xkeen-ui set-port +1000",
            "xkeen-ui set-port 1000 extra",
            "xkeen-ui status --help",
            "xkeen-ui status; echo test",
            "/opt/sbin/xkeen-ui status",
            "sh -c status",
        ] {
            assert!(parse_exec_command(command).is_err(), "{command}");
        }
    }

    #[test]
    fn preserves_xkeen_commands_and_input_modes() {
        for (command, stage, numeric) in [
            ("xkeen -status", "status", false),
            ("xkeen -uk auto", "update", false),
            ("xkeen -channel", "update", true),
            ("xkeen -pr", "status", true),
            ("xkeen -custom \"two words\"", "custom", false),
        ] {
            let parsed = parse_exec_command(command).unwrap();
            let (_, actual_stage, actual_numeric) = command_info(&parsed[0], &parsed[1..]);
            assert_eq!((actual_stage, actual_numeric), (stage, numeric));
        }
    }
}
