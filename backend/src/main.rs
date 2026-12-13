mod api_relay;
mod auth;
mod backuper;
mod config_history;
mod configs;
mod controller;
mod dns;
mod executor;
mod frontend_embedder;
mod geo;
mod healthchecker;
mod logger;
mod provider_inspector;
mod resolver;
mod route_test;
mod settings;
mod system;
mod types;
mod updater;
mod version;
mod websocket;
#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
mod xray_managed_subscriptions;
#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
mod xray_subscription_generator;
#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
mod xray_subscription_nodes;
#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
mod xray_subscription_transaction;
mod xray_subscriptions;
use crate::logger::{log, ts};
use crate::types::*;
use axum::http::StatusCode;
use axum::routing::{any, get, post};
use axum::{Router, middleware};

use clap::builder::styling::{AnsiColor, Styles};
use clap::{FromArgMatches, Parser, Subcommand};
use colored::Colorize;
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::exit;
use std::sync::{Arc, RwLock};
use tokio::sync::broadcast;
use tower_http::cors::CorsLayer;

const STYLES: Styles = Styles::styled()
    .header(AnsiColor::Yellow.on_default().bold())
    .usage(AnsiColor::Yellow.on_default().bold())
    .literal(AnsiColor::Cyan.on_default().bold())
    .placeholder(AnsiColor::Cyan.on_default());

#[derive(Parser)]
#[command(name = "xkeen-ui", before_help = "", about = "Веб-панель управления сервисом XKeen", disable_version_flag = true, disable_help_subcommand = true, styles = STYLES)]
struct Cli {
    #[arg(
        short = 'p',
        long = "port",
        default_value = "1000",
        help = "Запуск сервиса с указанием порта"
    )]
    port: String,

    #[arg(short = 'd', long = "debug", help = "Режим отладки")]
    debug: bool,

    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Создать init скрипт
    CreateInit,
    /// Изменить порт в init-скрипте (вступает в силу после перезапуска)
    SetPort { port: u16 },
    /// Показать настроенный порт панели
    GetPort,
    /// Показать диагностику панели
    Diagnostics,
    /// Показать последние строки журнала панели
    Logs,
    /// Запустить сервис (трeбуется init скрипт)
    Start,
    /// Остановить сервис (трeбуется init скрипт)
    Stop,
    /// Перезапустить сервис (трeбуется init скрипт)
    Restart,
    /// Статус сервиса (трeбуется init скрипт)
    Status,
    /// Сбросить пароль и перезапустить сервис (трeбуется init скрипт)
    ResetPassword,
    /// Запустить установочный скрипт
    Setup,
}

const XKEEN_UI_INIT_CONTENT: &str = r#"#!/bin/sh

ENABLED=yes
PROCS=xkeen-ui
ARGS="-p 1000"
PREARGS=""
DESC="$PROCS"
PATH=/opt/sbin:/opt/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

. /opt/etc/init.d/rc.func
"#;

const XKEEN_UI_LOG_C: &[u8] = b"/opt/var/log/xkeen-ui.log\0";

fn create_init() -> std::io::Result<()> {
    if let Some(dir) = Path::new(S99XKEEN_UI).parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(S99XKEEN_UI, XKEEN_UI_INIT_CONTENT)?;
    std::fs::set_permissions(S99XKEEN_UI, std::fs::Permissions::from_mode(0o755))
}

// Only edit the literal ARGS assignment used by setup.sh and create-init.
fn init_port_args(content: &str) -> Result<(std::ops::Range<usize>, Cli), String> {
    let assignment = regex_lite::Regex::new(r"(?m)^[ \t]*ARGS[ \t]*=").map_err(|e| e.to_string())?;
    if assignment.find_iter(content).count() != 1 {
        return Err("Не удалось однозначно определить ARGS в init-скрипте".into());
    }
    let pattern = regex_lite::Regex::new(r#"(?m)^[ \t]*ARGS[ \t]*=[ \t]*"([^"\r\n]*)"[ \t]*(?:#[^\r\n]*)?\r?$"#)
        .map_err(|e| e.to_string())?;
    let captures = pattern.captures(content).ok_or("Неподдерживаемый формат ARGS в init-скрипте")?;
    let args = captures.get(1).ok_or("Не удалось прочитать ARGS")?;
    if !args.as_str().chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '=' | ' ' | '\t')) {
        return Err("ARGS содержит нестандартные параметры; init-скрипт не изменён".into());
    }
    let cli = Cli::try_parse_from(std::iter::once("xkeen-ui").chain(args.as_str().split_whitespace()))
        .map_err(|_| "Неподдерживаемые параметры запуска XKeen UI")?;
    if cli.command.is_some() {
        return Err("ARGS содержит команду вместо параметров запуска".into());
    }
    Ok((args.start()..args.end(), cli))
}

fn configured_ui_port() -> Result<u16, String> {
    let content = std::fs::read_to_string(S99XKEEN_UI).map_err(|e| e.to_string())?;
    let (_, cli) = init_port_args(&content)?;
    cli.port.parse::<u16>().ok().filter(|port| *port != 0).ok_or("Некорректный порт в init-скрипте".into())
}

fn running_ui_port() -> Option<u16> {
    Cli::try_parse().ok()?.port.parse().ok()
}

fn update_init_port(content: &str, port: u16) -> Result<String, String> {
    if port == 0 {
        return Err("Порт должен быть в диапазоне 1–65535".into());
    }
    let (range, cli) = init_port_args(content)?;
    let mut updated = content.to_owned();
    updated.replace_range(range, &format!("-p {port}{}", if cli.debug { " -d" } else { "" }));
    Ok(updated)
}

fn set_init_port(port: u16) -> Result<(), String> {
    let path = std::fs::canonicalize(S99XKEEN_UI).map_err(|e| format!("Init-скрипт недоступен: {e}"))?;
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let updated = update_init_port(&content, port)?;
    if updated == content {
        return Ok(());
    }

    let permissions = std::fs::metadata(&path).map_err(|e| e.to_string())?.permissions();
    let temp = path.with_extension(format!("port-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&temp).map_err(|e| e.to_string())?;
    let result = (|| -> io::Result<()> {
        file.write_all(updated.as_bytes())?;
        file.set_permissions(permissions)?;
        file.sync_all()?;
        std::fs::rename(&temp, &path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result.map_err(|e| format!("Не удалось сохранить порт: {e}"))
}

fn exec_init(cmd: &str) -> ! {
    use std::os::unix::process::CommandExt;
    let err = std::process::Command::new(S99XKEEN_UI).arg(cmd).exec();
    eprintln!("{} {}", " Ошибка выполнения команды:".red().bold(), err);
    exit(1);
}

fn open_process_log() -> io::Result<std::fs::File> {
    if let Some(dir) = Path::new(XKEEN_UI_LOG).parent() {
        std::fs::create_dir_all(dir)?;
    }
    OpenOptions::new().create(true).append(true).open(XKEEN_UI_LOG)
}

fn setup_process_logging() {
    if let Err(e) = open_process_log() {
        eprintln!("{} {}: {}", " Не удалось открыть лог".red().bold(), XKEEN_UI_LOG, e);
    }

    install_panic_logger();
    install_crash_signal_handlers();

    if !stdio_is_interactive()
        && let Err(e) = redirect_stderr_to_process_log()
    {
        eprintln!(
            "{} {}: {}",
            " Не удалось перенаправить stderr в".red().bold(),
            XKEEN_UI_LOG,
            e
        );
    }
}

fn stdio_is_interactive() -> bool {
    unsafe { nix::libc::isatty(nix::libc::STDOUT_FILENO) == 1 || nix::libc::isatty(nix::libc::STDERR_FILENO) == 1 }
}

fn redirect_stderr_to_process_log() -> io::Result<()> {
    let file = open_process_log()?;
    nix::unistd::dup2_stderr(&file).map_err(io::Error::from)?;
    Ok(())
}

fn write_process_log(level: &str, msg: &str) {
    if let Ok(mut file) = open_process_log() {
        let _ = writeln!(file, "{} [{}] {}", ts(), level, msg);
    }
}

fn report_process_error(msg: &str) -> ! {
    eprintln!("{} [ERROR] {}", ts(), msg);
    if stdio_is_interactive() {
        write_process_log("ERROR", msg);
    }
    exit(1);
}

fn install_panic_logger() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
            .unwrap_or("<non-string panic payload>");
        let location = info
            .location()
            .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
            .unwrap_or_else(|| "unknown".into());
        let thread = std::thread::current();
        let thread_name = thread.name().unwrap_or("unnamed");
        if let Ok(mut file) = open_process_log() {
            let _ = writeln!(
                file,
                "{} [PANIC] thread={} location={} payload={}",
                ts(),
                thread_name,
                location,
                payload
            );
            let backtrace = std::backtrace::Backtrace::capture();
            if matches!(backtrace.status(), std::backtrace::BacktraceStatus::Captured) {
                let _ = writeln!(file, "Backtrace:\n{}", backtrace);
            }
        }

        default_hook(info);
    }));
}

fn install_crash_signal_handlers() {
    use nix::sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, sigaction};

    let action = SigAction::new(
        SigHandler::Handler(fatal_signal_handler),
        SaFlags::SA_RESETHAND,
        SigSet::empty(),
    );

    for signal in [
        Signal::SIGABRT,
        Signal::SIGBUS,
        Signal::SIGFPE,
        Signal::SIGILL,
        Signal::SIGSEGV,
        Signal::SIGTERM,
    ] {
        unsafe {
            let _ = sigaction(signal, &action);
        }
    }
}

extern "C" fn fatal_signal_handler(sig: i32) {
    let msg = fatal_signal_message(sig);
    unsafe {
        let fd = nix::libc::open(
            XKEEN_UI_LOG_C.as_ptr().cast(),
            nix::libc::O_WRONLY | nix::libc::O_CREAT | nix::libc::O_APPEND,
            0o644,
        );
        if fd >= 0 {
            let _ = nix::libc::write(fd, msg.as_ptr().cast(), msg.len());
            let _ = nix::libc::close(fd);
        }
        let _ = nix::libc::kill(nix::libc::getpid(), sig);
    }
}

fn fatal_signal_message(sig: i32) -> &'static [u8] {
    match sig {
        x if x == nix::libc::SIGABRT => b"[FATAL] received SIGABRT\n",
        x if x == nix::libc::SIGBUS => b"[FATAL] received SIGBUS\n",
        x if x == nix::libc::SIGFPE => b"[FATAL] received SIGFPE\n",
        x if x == nix::libc::SIGILL => b"[FATAL] received SIGILL\n",
        x if x == nix::libc::SIGSEGV => b"[FATAL] received SIGSEGV\n",
        x if x == nix::libc::SIGTERM => b"[FATAL] received SIGTERM\n",
        _ => b"[FATAL] received fatal signal\n",
    }
}

#[tokio::main]
async fn main() {
    if std::env::args().any(|arg| arg == "-v" || arg == "-V" || arg == "--version") {
        let xkeen_config_path = XKEEN_CONF;
        let rci_token = std::fs::read_to_string(xkeen_config_path)
            .ok()
            .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
            .and_then(|json| json.get("xkeen")?.get("rci_token")?.as_str().map(String::from));

        let router_info = if let Ok(client) = reqwest::Client::builder()
            .user_agent("XKeen-UI")
            .timeout(std::time::Duration::from_secs(3))
            .build()
        {
            let mut router_req = client.get("http://127.0.0.1:79/rci/show/version");
            if let Some(ref token) = rci_token {
                router_req = router_req.header("X-Ndma-Tkn", token);
            }
            match router_req.send().await {
                Ok(resp) => resp.json::<serde_json::Value>().await.ok(),
                Err(_) => None,
            }
        } else {
            None
        };

        let device = router_info
            .as_ref()
            .and_then(|i| i["description"].as_str())
            .unwrap_or("");
        let os = router_info.as_ref().and_then(|i| i["title"].as_str()).unwrap_or("");

        println!("  {}", format!("XKeen UI {}", VERSION).cyan().bold());
        println!("  {} {}", "Target:".cyan().bold(), env!("BUILD_TARGET"));
        if !device.is_empty() {
            println!("  {} {}", "Device:".cyan().bold(), device);
        }
        if !os.is_empty() {
            println!("  {} {}", "Keenetic OS:".cyan().bold(), os);
        }
        exit(0);
    }

    let version: &'static str = Box::leak(format!("{} ({})", VERSION, get_arch()).into_boxed_str());
    let mut command = <Cli as clap::CommandFactory>::command().version(version);

    if std::env::args().any(|arg| arg == "-h" || arg == "--help") {
        command.print_help().unwrap();
        println!();
        exit(0);
    }
    let matches = command.get_matches();
    let cli = Cli::from_arg_matches(&matches).unwrap_or_else(|e| e.exit());

    if let Some(command) = cli.command {
        match command {
            Command::Setup => {
                use std::os::unix::process::CommandExt;
                let err = std::process::Command::new("sh")
                    .args([
                        "-c",
                        "curl -L https://raw.githubusercontent.com/zxc-rv/XKeen-UI/main/setup.sh | sh",
                    ])
                    .exec();
                eprintln!(" {} {}", " Ошибка запуска setup:".red().bold(), err);
                exit(1);
            }
            Command::Start | Command::Stop | Command::Restart | Command::Status => {
                if !Path::new(S99XKEEN_UI).exists() {
                    eprintln!(
                        "\n{} отсутствует init скрипт\n Создайте скрипт командой: {}\n",
                        " Ошибка:".red().bold(),
                        "xkeen-ui create-init".green().bold()
                    );
                    exit(1);
                }
                let cmd = match command {
                    Command::Start => "start",
                    Command::Stop => "stop",
                    Command::Restart => "restart",
                    Command::Status => "status",
                    _ => unreachable!(),
                };
                exec_init(cmd);
            }
            Command::GetPort => {
                match configured_ui_port() {
                    Ok(port) => println!("Настроенный порт XKeen UI: {port}"),
                    Err(error) => {
                        eprintln!("{error}");
                        exit(1);
                    }
                }
                exit(0);
            }
            Command::Diagnostics => {
                let running = controller::get_pid("xkeen-ui")
                    .into_iter()
                    .any(|pid| pid != std::process::id() as i32);
                println!("XKeen UI {VERSION} ({})", get_arch());
                println!("Сервис: {}", if running { "запущен" } else { "остановлен" });
                for (label, path) in [("Init-скрипт", S99XKEEN_UI), ("Конфигурация", APP_CONFIG), ("Журнал", XKEEN_UI_LOG)] {
                    println!("{label}: {}", if Path::new(path).is_file() { "найден" } else { "не найден" });
                }
                match configured_ui_port() {
                    Ok(port) => println!("Настроенный порт: {port}"),
                    Err(error) => println!("Настроенный порт: {error}"),
                }
                exit(0);
            }
            Command::Logs => {
                use std::io::{Read, Seek, SeekFrom};
                let result = (|| -> io::Result<()> {
                    let mut file = std::fs::File::open(XKEEN_UI_LOG)?;
                    let start = file.metadata()?.len().saturating_sub(32 * 1024);
                    file.seek(SeekFrom::Start(start))?;
                    let mut data = Vec::new();
                    file.take(32 * 1024).read_to_end(&mut data)?;
                    let text = String::from_utf8_lossy(&data);
                    let text = if start > 0 { text.split_once('\n').map_or("", |(_, rest)| rest) } else { &text };
                    let lines: Vec<_> = text.lines().rev().take(50).collect();
                    if lines.is_empty() {
                        println!("Журнал пуст");
                    } else {
                        for line in lines.into_iter().rev() {
                            println!("{line}");
                        }
                    }
                    Ok(())
                })();
                if let Err(error) = result {
                    eprintln!("Не удалось прочитать журнал XKeen UI: {error}");
                    exit(1);
                }
                exit(0);
            }
            Command::SetPort { port } => {
                if let Err(e) = set_init_port(port) {
                    eprintln!("{} {}", " Ошибка:".red().bold(), e);
                    exit(1);
                }
                println!("Порт XKeen UI: {port}. Для применения выполните xkeen-ui restart.");
                exit(0);
            }
            Command::CreateInit => {
                if let Err(e) = create_init() {
                    eprintln!("{} {}: {}", " Не удалось создать".red().bold(), S99XKEEN_UI, e);
                    exit(1);
                }
                println!("\n{} создан {}\n", " Успех:".green().bold(), S99XKEEN_UI);
                exit(0);
            }
            Command::ResetPassword => {
                let content = std::fs::read_to_string(APP_CONFIG).unwrap_or_default();
                let mut json: serde_json::Value =
                    serde_json::from_str(&content).unwrap_or_else(|_| serde_json::json!({}));

                if !json.is_object() {
                    json = serde_json::json!({});
                }

                let auth = json
                    .as_object_mut()
                    .unwrap()
                    .entry("auth")
                    .or_insert_with(|| serde_json::json!({}));
                if !auth.is_object() {
                    *auth = serde_json::json!({});
                }

                let auth_obj = auth.as_object_mut().unwrap();
                auth_obj.remove("password_hash");
                auth_obj.insert("session_ids".into(), serde_json::json!([]));

                std::fs::write(APP_CONFIG, serde_json::to_string_pretty(&json).unwrap()).unwrap();

                if !Path::new(S99XKEEN_UI).exists() {
                    eprintln!(
                        "\n{} отсутствует init скрипт\n Создайте скрипт командой: {}\n",
                        " Ошибка:".red().bold(),
                        "xkeen-ui create-init".green().bold()
                    );
                    exit(1);
                }
                let current_pid = std::process::id() as i32;
                if controller::get_pid("xkeen-ui")
                    .into_iter()
                    .any(|pid| pid != current_pid)
                {
                    println!("\n{} пароль сброшен\n", " Успех:".green().bold());
                    exec_init("restart");
                }
                println!("\n{} пароль сброшен\n", " Успех:".green().bold());
                exit(0);
            }
        }
    }

    setup_process_logging();
    println!("XKeen UI {} ({})", VERSION, get_arch());

    refresh_xray_log_paths();
    let error_log = error_log_path();
    let access_log = access_log_path();

    for path in [&error_log, &access_log] {
        if let Some(p) = Path::new(path).parent() {
            let _ = std::fs::create_dir_all(p);
        }
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(path);
    }

    println!(
        "{} [INFO] Defined xray logs: access={}, error={}",
        ts(),
        access_log,
        error_log
    );

    let init_file = tokio::task::spawn_blocking(|| controller::find_init_file(true))
        .await
        .unwrap()
        .or_else(|| {
            log("ERROR", "Не удалось найти файл инициализации XKeen".into());
            None
        });

    let geo_cache = Arc::new(RwLock::new(std::collections::HashMap::new()));
    let gc_clone = geo_cache.clone();
    tokio::task::spawn_blocking(move || {
        let _ = crate::geo::list_geo_files(gc_clone);
    });

    let (log_tx, _) = broadcast::channel::<String>(16);
    let log_tx_arc = Arc::new(log_tx);

    let xkeen_config_path = XKEEN_CONF;
    let rci_token = std::fs::read_to_string(xkeen_config_path)
        .ok()
        .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
        .and_then(|json| json.get("xkeen")?.get("rci_token")?.as_str().map(String::from));

    let update_session = UpdateSession::new();
    let exec_session = UpdateSession::with_shared_running(update_session.running.clone());

    let state = AppState {
        core: Arc::new(RwLock::new(detect_core(init_file.as_deref()))),
        settings: Arc::new(RwLock::new(load_settings())),
        init_file: Arc::new(RwLock::new(init_file)),
        http_client: reqwest::Client::builder()
            .user_agent("XKeen-UI")
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(120))
            .dns_resolver(Arc::new(resolver::HostResolver { session: None }))
            .build()
            .unwrap(),
        update_client: reqwest::Client::builder()
            .user_agent("XKeen-UI")
            .connect_timeout(std::time::Duration::from_secs(10))
            .dns_resolver(Arc::new(resolver::HostResolver {
                session: Some(update_session.clone()),
            }))
            .build()
            .unwrap(),
        update_checker: UpdateChecker::default(),
        update_session,
        exec_session,
        geo_cache,
        log_tx: log_tx_arc,
        log_watcher: Arc::new(tokio::sync::Mutex::new(None)),
        app_config_lock: Arc::new(tokio::sync::Mutex::new(())),
        debug: cli.debug,
        rci_token,
    };

    if let Some(ref _token) = state.rci_token {
        log("INFO", "RCI токен успешно загружен".into());
    } else {
        match state
            .http_client
            .get("http://127.0.0.1:79/rci/show/version")
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
        {
            Ok(resp) if resp.status() == StatusCode::FORBIDDEN => {
                log(
                    "ERROR",
                    "Ошибка доступа к RCI. Некоторый функционал может быть недоступен.".into(),
                );
            }
            _ => {}
        }
    }

    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    tokio::spawn(xray_managed_subscriptions::scheduler(state.clone()));

    let secure_api = Router::new()
        .route("/api/xray/subscriptions/fetch", post(xray_subscriptions::fetch))
        .merge(xray_subscriptions::preview_routes())
        .merge(xray_subscriptions::managed_routes())
        .route(
            "/api/control",
            get(controller::get_control).post(controller::post_control),
        )
        .route(
            "/api/configs",
            get(configs::get_configs)
                .put(configs::put_config)
                .post(configs::post_config)
                .delete(configs::delete_config)
                .patch(configs::patch_config),
        )
        .route(
            "/api/configs/history",
            get(config_history::get_config_history)
                .put(config_history::put_config_history)
                .delete(config_history::delete_config_history),
        )
        .route(
            "/api/configs/history/diff",
            post(config_history::post_config_history_diff),
        )
        .route(
            "/api/backup",
            get(backuper::get_backups)
                .put(backuper::put_backup)
                .post(backuper::post_backup)
                .patch(backuper::patch_backup)
                .delete(backuper::delete_backup),
        )
        .route(
            "/api/settings",
            get(settings::get_settings).patch(settings::patch_settings),
        )
        .route("/api/version", get(version::version_handler))
        .route("/api/version/check", get(version::check_updates_handler))
        .route("/api/system", get(system::get_system_stats))
        .route(
            "/api/rule-providers",
            get(provider_inspector::get_rule_providers_content).put(provider_inspector::put_rule_providers_content),
        )
        .route(
            "/api/proxy-providers",
            get(provider_inspector::get_proxy_provider_content).put(provider_inspector::put_proxy_provider_content),
        )
        .route(
            "/api/route-test",
            get(route_test::get_route_test_meta).post(route_test::post_route_test),
        )
        .route(
            "/api/healthcheck",
            get(healthchecker::get_healthcheck).post(healthchecker::post_healthcheck),
        )
        .route("/api/healthcheck/all", post(healthchecker::post_healthcheck_all))
        .route("/api/device-list", get(api_relay::get_device_list))
        .route("/api/update", post(updater::post_update))
        .route("/api/update/control", post(updater::post_update_control))
        .route("/api/exec", get(executor::get_instance).post(executor::post_command))
        .route("/api/exec/input", post(executor::post_input))
        .route("/api/exec/control", post(executor::post_control))
        .route("/api/geo", get(geo::get_geo))
        .route("/api/geo/site", get(geo::get_geosite))
        .route("/api/geo/ip", get(geo::get_geoip))
        .route("/api/geo/file", get(geo::get_geo_file))
        .route(
            "/api/dns",
            get(dns::get_dns).post(dns::post_dns).delete(dns::delete_dns),
        )
        .route("/api/auth/logout", post(auth::post_logout))
        .route("/api/auth/reset", post(auth::post_auth_reset))
        .route("/clash/{*path}", any(api_relay::proxy_http))
        .route("/clash-ws/{*path}", get(api_relay::proxy_ws))
        .route("/ws/log", get(websocket::log_ws_handler))
        .route("/ws/updater", get(websocket::update_ws_handler))
        .route("/ws/exec", get(websocket::exec_ws_handler))
        .route_layer(middleware::from_fn({
            let state = state.clone();
            move |req, next| {
                let state = state.clone();
                async move { auth::auth_middleware(state, req, next).await }
            }
        }));

    let insecure_api = Router::new()
        .route("/api/auth/setup", post(auth::post_setup))
        .route("/api/auth/login", get(auth::get_login_info).post(auth::post_login));

    let app = Router::new()
        .merge(secure_api)
        .merge(insecure_api)
        .fallback(frontend_embedder::serve)
        .layer(CorsLayer::permissive())
        .with_state(state);
    let addr: SocketAddr = format!("0.0.0.0:{}", cli.port)
        .parse()
        .unwrap_or_else(|e| report_process_error(&format!("Error listening on 0.0.0.0:{}: {}", cli.port, e)));
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| report_process_error(&format!("Error listening on {}: {}", addr, e)));
    println!("{} [INFO] Listening on {}", ts(), addr);
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .await
        .unwrap_or_else(|e| report_process_error(&format!("HTTP server error: {}", e)));
}

fn get_arch() -> String {
    let arch = if std::env::consts::ARCH == "mips" && cfg!(target_endian = "little") {
        "mipsle"
    } else {
        std::env::consts::ARCH
    };
    let libc = if cfg!(target_env = "musl") { "musl" } else { "gnu" };
    format!("{}/{}", arch, libc)
}

fn detect_core(init_file: Option<&str>) -> CoreInfo {
    let content = init_file
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    if content.contains("name_client=\"mihomo\"") {
        CoreInfo {
            name: "mihomo".into(),
            conf_dir: MIHOMO_CONF_DIR.into(),
            is_json: false,
        }
    } else {
        CoreInfo {
            name: "xray".into(),
            conf_dir: XRAY_CONF_DIR.into(),
            is_json: true,
        }
    }
}

fn load_settings() -> AppSettings {
    let (content, path) = match std::fs::read_to_string(APP_CONFIG) {
        Ok(c) => (c, APP_CONFIG),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if let Ok(c) = std::fs::read_to_string(APP_CONFIG_LEGACY) {
                if let Err(e) = std::fs::create_dir_all(XKEEN_CONF_DIR) {
                    log("WARN", format!("Не удалось создать {}: {}", XKEEN_CONF_DIR, e));
                }
                if std::fs::rename(APP_CONFIG_LEGACY, APP_CONFIG).is_ok() {
                    log(
                        "INFO",
                        format!("Успешная миграция конфига: {} -> {}", APP_CONFIG_LEGACY, APP_CONFIG),
                    );
                } else {
                    log("WARN", "Не удалось выполнить миграцию конфига".into());
                }
                (c, APP_CONFIG_LEGACY)
            } else {
                return AppSettings::default();
            }
        }
        Err(e) => {
            log("ERROR", format!("Ошибка чтения {}: {}", APP_CONFIG, e));
            return AppSettings::default();
        }
    };

    match serde_json::from_str::<AppSettings>(&content) {
        Ok(mut s) => {
            s.normalize_proxies();
            s
        }
        Err(e) => {
            log("ERROR", format!("Ошибка парсинга {}: {}", path, e));
            AppSettings::default()
        }
    }
}

#[cfg(test)]
mod init_port_tests {
    use super::*;

    #[test]
    fn changes_only_args_and_preserves_debug() {
        let original = "#!/bin/sh\nENABLED=yes\nARGS=\"--debug --port=1000\"\nPREARGS=\"\"\n";
        assert_eq!(
            update_init_port(original, 8080).unwrap(),
            "#!/bin/sh\nENABLED=yes\nARGS=\"-p 8080 -d\"\nPREARGS=\"\"\n"
        );
        assert_eq!(update_init_port("ARGS=\"-p 1000\"\n", 65535).unwrap(), "ARGS=\"-p 65535\"\n");
    }

    #[test]
    fn rejects_invalid_or_dynamic_init_args() {
        for content in [
            "PREARGS=\"\"",
            "ARGS=\"-p $PORT\"",
            "ARGS=\"-p 1000\"\nARGS=\"-p 2000\"",
            "ARGS=\"-p 1000 restart\"",
        ] {
            assert!(update_init_port(content, 8080).is_err());
        }
        assert!(update_init_port("ARGS=\"-p 1000\"", 0).is_err());
    }
}
