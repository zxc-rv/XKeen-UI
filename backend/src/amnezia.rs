use crate::configs::parse_mihomo_api_creds;
use crate::logger::log;
use crate::types::{AppState, MIHOMO_CONF_DIR, XKEEN_CONF_DIR};
use aes::Aes256;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD as B64URL};
use cbc::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit, block_padding::Pkcs7};
use flate2::read::ZlibDecoder;
use rand::RngCore;
use rand::seq::SliceRandom;
use rsa::RsaPublicKey;
use rsa::pkcs1v15::Pkcs1v15Encrypt;
use rsa::pkcs8::DecodePublicKey;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Digest;
use std::fs;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::sync::LazyLock;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use x25519_dalek::{PublicKey, StaticSecret};

const GATEWAY_ENDPOINT: &str = "http://gw.amnezia.org:80/";
const S3_PRIMARY_ENDPOINTS: [&str; 4] = [
    "https://s3.eu-north-1.amazonaws.com/amnezia/",
    "https://storage.googleapis.com/lambda-list/",
    "https://amnzstrg01.blob.core.windows.net/lambda-list/",
    "https://objectstorage.eu-zurich-1.oraclecloud.com/n/zrhfyaq6qxvh/b/lambda-list/o/",
];
const S3_FALLBACK_ENDPOINTS: [&str; 3] = [
    "https://storage.mwsapis.ru/lambda-list/",
    "https://s3.cloudruserapi.net/lambda-list/",
    "https://188.225.57.22/lambda-list/",
];
const HEALTH_PATH: &str = "lmbd-health";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
const PROXY_STORAGE_TIMEOUT: Duration = Duration::from_secs(3);
const PROXY_HEALTH_TIMEOUT: Duration = Duration::from_secs(1);
const APP_VERSION: &str = "5.1.1.10";
const CLI_NAME: &str = "XKeen-UI";
const DISTRIBUTION: &str = "github";
const APP_LANGUAGE: &str = "ru";
const OS_VERSION: &str = "Linux";
const PROVIDER_NAME: &str = "Amnezia-Premium";
const NODE_NAME: &str = "Amnezia Premium";
const RELAY_NODE_NAME: &str = "Amnezia Relay";
const LEGACY_NODE_NAME: &str = "amnezia";
const DEFAULT_COUNTRY: &str = "nl";
const ACCOUNT_CACHE_TTL: Duration = Duration::from_secs(300);
const STATE_FILE: &str = "amnezia.json";
const FAVORITES_FILE: &str = "amnezia-favorites.json";

static PROD_PUBLIC_KEY_PEM: &str = include_str!("amnezia/prod_pubkey.pem");
static ACCOUNT_CACHE: LazyLock<Mutex<Option<(Instant, Value)>>> = LazyLock::new(|| Mutex::new(None));

#[derive(Clone, Copy, PartialEq, Eq)]
enum TransportKind {
    Ok,
    Timeout,
    ConnError,
}

struct SendResult {
    kind: TransportKind,
    status: u16,
    body: Vec<u8>,
}

struct GatewayEnvelope {
    req_body: String,
    key: Vec<u8>,
    iv32: Vec<u8>,
    salt: Vec<u8>,
    request_id: String,
}

struct AttemptResult {
    send: SendResult,
    body: Vec<u8>,
    decrypt_ok: bool,
}

fn classify_transport_error(e: &reqwest::Error) -> TransportKind {
    if e.is_timeout() {
        TransportKind::Timeout
    } else {
        TransportKind::ConnError
    }
}

async fn http_send(
    state: &AppState, get: bool, url: &str, body: Option<&str>, timeout: Duration, request_id: &str,
) -> SendResult {
    let builder = if get {
        state.http_client.get(url)
    } else {
        state.http_client.post(url)
    };
    let builder = builder.timeout(timeout).header("Content-Type", "application/json");
    let builder = if request_id.is_empty() {
        builder
    } else {
        builder.header("X-Client-Request-ID", request_id)
    };
    let request = match body {
        Some(b) => builder.body(b.to_string()),
        None => builder,
    };
    match request.send().await {
        Err(e) => SendResult {
            kind: classify_transport_error(&e),
            status: 0,
            body: Vec::new(),
        },
        Ok(resp) => {
            let status = resp.status().as_u16();
            match resp.bytes().await {
                Ok(bytes) => SendResult {
                    kind: TransportKind::Ok,
                    status,
                    body: bytes.to_vec(),
                },
                Err(e) => SendResult {
                    kind: classify_transport_error(&e),
                    status,
                    body: Vec::new(),
                },
            }
        }
    }
}

fn bytes_contains(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

const NO_BYPASS_BODY_PATTERNS: [&str; 5] = [
    "No active configuration found for",
    "No non-revoked public key found for",
    "Account not found.",
    "QR session not found",
    "Session not found",
];
const UPDATE_REQUEST_PATTERN: &str = "client version update is required";
const UNPROCESSABLE_SUBSCRIPTION_MESSAGE: &str = "Failed to retrieve subscription information. Is it activated?";

fn api_status(body: &[u8]) -> (i64, String) {
    let doc: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => return (-1, String::new()),
    };
    let status = doc.get("http_status").and_then(|v| v.as_i64()).unwrap_or(-1);
    let message = doc
        .get("message")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    (status, message)
}

fn should_bypass_proxy(kind: TransportKind, body: &[u8], decrypt_ok: bool) -> bool {
    if !decrypt_ok {
        return true;
    }
    let (status, message) = api_status(body);
    if kind == TransportKind::Timeout {
        return true;
    }
    if bytes_contains(body, b"html") {
        return true;
    }
    match status {
        408 => false,
        404 => !NO_BYPASS_BODY_PATTERNS
            .iter()
            .any(|p| bytes_contains(body, p.as_bytes())),
        501 => !bytes_contains(body, UPDATE_REQUEST_PATTERN.as_bytes()),
        409 => false,
        402 => false,
        422 => message != UNPROCESSABLE_SUBSCRIPTION_MESSAGE,
        _ => !matches!(kind, TransportKind::Ok),
    }
}

fn attempt_accepted(a: &AttemptResult) -> bool {
    !should_bypass_proxy(a.send.kind, &a.body, a.decrypt_ok)
}

fn build_gateway_envelope(payload: &Value) -> Result<GatewayEnvelope, String> {
    let body_json = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    let rsa_pub = parse_prod_public_key()?;
    let (ciphertext, key, iv32, salt) = aes_cbc_encrypt(&body_json)?;
    let keys_json = json!({
        "aes_key": B64.encode(&key),
        "aes_iv": B64.encode(&iv32),
        "aes_salt": B64.encode(&salt),
    })
    .to_string();
    let mut rng = rand::rngs::OsRng;
    let enc_keys = rsa_pub
        .encrypt(&mut rng, Pkcs1v15Encrypt, keys_json.as_bytes())
        .map_err(|e| format!("Ошибка шифрования запроса: {e}"))?;
    let req_body = json!({
        "key_payload": B64.encode(&enc_keys),
        "api_payload": B64.encode(&ciphertext),
    });
    let req_body = serde_json::to_string(&req_body).map_err(|e| e.to_string())?;
    Ok(GatewayEnvelope {
        req_body,
        key,
        iv32,
        salt,
        request_id: new_uuid_v4(),
    })
}

async fn gateway_attempt(state: &AppState, base: &str, endpoint: &str, env: &GatewayEnvelope) -> AttemptResult {
    let url = join_url(base, endpoint);
    let sr = http_send(
        state,
        false,
        &url,
        Some(&env.req_body),
        REQUEST_TIMEOUT,
        &env.request_id,
    )
    .await;
    let send = SendResult {
        kind: sr.kind,
        status: sr.status,
        body: Vec::new(),
    };
    match aes_cbc_decrypt(&sr.body, &env.key, &env.iv32, &env.salt) {
        Ok(plain) => AttemptResult {
            send,
            body: plain,
            decrypt_ok: true,
        },
        Err(_) => AttemptResult {
            send,
            body: sr.body,
            decrypt_ok: false,
        },
    }
}

fn describe_gateway_failure(att: &AttemptResult) -> String {
    if att.decrypt_ok {
        let (status, message) = api_status(&att.body);
        let detail = if message.is_empty() {
            format!("статус {status}")
        } else {
            message
        };
        format!("Шлюз Amnezia: {detail}")
    } else {
        "Не удалось получить ответ шлюза Amnezia (прямой доступ и зеркала прокси недоступны)".to_string()
    }
}

fn finish_gateway_call(att: AttemptResult, working_proxy: String) -> Result<(Value, String), String> {
    let (status, message) = api_status(&att.body);
    if status >= 400 {
        let detail = if message.is_empty() {
            format!("статус {status}")
        } else {
            message
        };
        return Err(format!("Шлюз Amnezia: {detail}"));
    }
    let text = String::from_utf8(att.body).map_err(|_| "Ответ шлюза не является UTF-8")?;
    let value: Value = serde_json::from_str(&text).map_err(|e| format!("Некорректный JSON от шлюза: {e}"))?;
    Ok((value, working_proxy))
}

fn join_url(base: &str, path: &str) -> String {
    let b = base.trim_end_matches('/');
    let p = path.trim_start_matches('/');
    if p.is_empty() {
        b.to_string()
    } else {
        format!("{b}/{p}")
    }
}

fn shuffle<T>(items: &mut [T]) {
    let mut rng = rand::thread_rng();
    items.shuffle(&mut rng);
}

fn derive_proxy_list_key_iv(pem: &str) -> ([u8; 32], [u8; 16]) {
    let pem = pem.trim_end_matches('\n');
    let sum = sha2::Sha512::digest(pem.as_bytes());
    let key: [u8; 32] = sum[..32].try_into().expect("32-byte key");
    let iv: [u8; 16] = sum[32..48].try_into().expect("16-byte iv");
    (key, iv)
}

fn decode_proxy_list(body: &[u8]) -> Result<Vec<String>, String> {
    let ct = B64
        .decode(body)
        .map_err(|e| format!("Список прокси не является base64: {e}"))?;
    let (key, iv) = derive_proxy_list_key_iv(PROD_PUBLIC_KEY_PEM);
    let plain = cbc::Decryptor::<Aes256>::new(&key.into(), &iv.into())
        .decrypt_padded_vec_mut::<Pkcs7>(&ct)
        .map_err(|_| "Не удалось расшифровать список прокси".to_string())?;
    let raw: Vec<Value> = serde_json::from_slice(&plain).map_err(|e| format!("Список прокси не является JSON: {e}"))?;
    Ok(raw.iter().filter_map(|v| v.as_str().map(String::from)).collect())
}

fn build_storage_urls(service_type: &str, user_country: &str) -> Vec<String> {
    let mut primary: Vec<String> = S3_PRIMARY_ENDPOINTS.iter().map(|s| s.to_string()).collect();
    let mut fallback: Vec<String> = S3_FALLBACK_ENDPOINTS.iter().map(|s| s.to_string()).collect();
    shuffle(&mut primary);
    shuffle(&mut fallback);
    let token = if service_type.is_empty() {
        None
    } else {
        let t = format!("endpoints-{service_type}-{user_country}");
        Some(B64URL.encode(t.as_bytes()))
    };
    let mut out = Vec::new();
    let push_group = |bases: &Vec<String>, urls: &mut Vec<String>| {
        if let Some(token) = &token {
            for base in bases {
                urls.push(join_url(base, &format!("{token}.json")));
            }
        }
        for base in bases {
            urls.push(join_url(base, "endpoints.json"));
        }
    };
    push_group(&primary, &mut out);
    push_group(&fallback, &mut out);
    out
}

async fn resolve_proxy_list(state: &AppState, service_type: &str, user_country: &str) -> Vec<String> {
    for url in build_storage_urls(service_type, user_country) {
        let sr = http_send(state, true, &url, None, PROXY_STORAGE_TIMEOUT, "").await;
        if sr.kind != TransportKind::Ok || sr.status >= 300 {
            continue;
        }
        if let Ok(list) = decode_proxy_list(&sr.body)
            && !list.is_empty()
        {
            return list;
        }
    }
    Vec::new()
}

async fn pick_healthy_proxy(state: &AppState, proxies: &[String]) -> Option<(String, usize)> {
    for (i, proxy) in proxies.iter().enumerate() {
        let url = join_url(proxy, HEALTH_PATH);
        let sr = http_send(state, true, &url, None, PROXY_HEALTH_TIMEOUT, "").await;
        if sr.kind == TransportKind::Ok && sr.status < 400 {
            return Some((proxy.clone(), i));
        }
    }
    None
}

/// Запрос к шлюзу Amnezia с failover-механизмом libagw: сначала сохранённый
/// прокси, затем прямой доступ, затем расшифрованный список зеркал прокси.
/// Возвращает ответ и актуальный working_proxy ("" — прямой доступ).
async fn gateway_call(
    state: &AppState, endpoint: &str, payload: &Value, link: &AmneziaLink, working_proxy: String,
) -> Result<(Value, String), String> {
    let env = build_gateway_envelope(payload)?;
    if !working_proxy.is_empty() {
        let att = gateway_attempt(state, &working_proxy, endpoint, &env).await;
        if attempt_accepted(&att) {
            log(
                "INFO",
                format!("Amnezia: запрос через сохранённый прокси {working_proxy}"),
            );
            return finish_gateway_call(att, working_proxy);
        }
        log("WARN", format!("Amnezia: сохранённый прокси {working_proxy} отброшен"));
    }

    let att = gateway_attempt(state, GATEWAY_ENDPOINT, endpoint, &env).await;
    if attempt_accepted(&att) {
        return finish_gateway_call(att, String::new());
    }
    log(
        "WARN",
        "Amnezia: прямой доступ к шлюзу недоступен, переключаюсь на зеркала прокси".to_string(),
    );
    let mut last = att;

    let mut proxies = resolve_proxy_list(state, &link.service_type, &link.user_country_code).await;
    proxies.retain(|p| p != &working_proxy);
    shuffle(&mut proxies);
    if proxies.is_empty() {
        return Err(describe_gateway_failure(&last));
    }

    let picked = pick_healthy_proxy(state, &proxies).await.map(|(p, _)| p);
    if let Some(ref p) = picked {
        let att = gateway_attempt(state, p, endpoint, &env).await;
        if attempt_accepted(&att) {
            log("INFO", format!("Amnezia: запрос прошёл через прокси {p}"));
            return finish_gateway_call(att, p.clone());
        }
        last = att;
    }
    for proxy in &proxies {
        if picked.as_deref() == Some(proxy.as_str()) {
            continue;
        }
        let att = gateway_attempt(state, proxy, endpoint, &env).await;
        if attempt_accepted(&att) {
            log("INFO", format!("Amnezia: запрос прошёл через прокси {proxy}"));
            return finish_gateway_call(att, proxy.clone());
        }
        last = att;
    }
    let err = describe_gateway_failure(&last);
    log("ERROR", format!("Amnezia: все зеркала прокси недоступны: {err}"));
    Err(err)
}

#[derive(Clone, Debug)]
struct AmneziaLink {
    service_type: String,
    service_protocol: String,
    user_country_code: String,
    api_key: String,
}

#[derive(Clone, Debug)]
struct AmneziaState {
    link: String,
    installation_uuid: String,
    active_country: String,
    working_proxy: String,
    updated_at: String,
    expires_at: Option<String>,
    protocol: String,
}

fn state_path() -> String {
    format!("{XKEEN_CONF_DIR}/{STATE_FILE}")
}

fn mihomo_conf_file() -> String {
    format!("{MIHOMO_CONF_DIR}/config.yaml")
}

fn provider_file() -> String {
    format!("{MIHOMO_CONF_DIR}/profiles/amnezia.yaml")
}

fn json_api(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

fn api_ok(data: Value) -> Response {
    json_api(StatusCode::OK, json!({ "success": true, "data": data }))
}

fn api_err(status: StatusCode, message: &str) -> Response {
    json_api(status, json!({ "success": false, "error": message }))
}

fn decode_server_payload(encoded: &str) -> Result<String, String> {
    let key = encoded.trim().trim_start_matches("vpn://");
    let key = key.trim().trim_end_matches('=');
    let raw = B64URL
        .decode(key)
        .map_err(|e| format!("Некорректный ключ (base64): {e}"))?;
    if raw.len() < 4 {
        return Err("Ключ слишком короткий".into());
    }
    if &raw[..4] == b"\x00\x00\x00\xff" {
        let mut decoder = ZlibDecoder::new(&raw[4..]);
        let mut plain = Vec::new();
        decoder
            .read_to_end(&mut plain)
            .map_err(|e| format!("Не удалось распаковать ключ: {e}"))?;
        return String::from_utf8(plain).map_err(|_| "Ключ содержит не-UTF8 данные".into());
    }
    String::from_utf8(raw).map_err(|_| "Ключ содержит не-UTF8 данные".into())
}

fn parse_link(raw_link: &str) -> Result<AmneziaLink, String> {
    let plain = decode_server_payload(raw_link)?;
    let v: Value = serde_json::from_str(&plain).map_err(|e| format!("Некорректный JSON в ключе: {e}"))?;
    let service_type = v["api_config"]["service_type"]
        .as_str()
        .ok_or("В ключе нет api_config.service_type")?
        .to_string();
    let service_protocol = v["api_config"]["service_protocol"]
        .as_str()
        .ok_or("В ключе нет api_config.service_protocol")?
        .to_string();
    let user_country_code = v["api_config"]["user_country_code"]
        .as_str()
        .unwrap_or("ru")
        .to_string();
    let api_key = v["auth_data"]["api_key"]
        .as_str()
        .ok_or("В ключе нет auth_data.api_key")?
        .to_string();
    Ok(AmneziaLink {
        service_type,
        service_protocol,
        user_country_code,
        api_key,
    })
}

fn load_state() -> Option<AmneziaState> {
    let raw = fs::read_to_string(state_path()).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let link = v.get("link")?.as_str()?.to_string();
    let installation_uuid = v.get("installation_uuid")?.as_str()?.to_string();
    if link.is_empty() || installation_uuid.is_empty() {
        return None;
    }
    let active_country = v
        .get("active_country")
        .and_then(|c| c.as_str())
        .filter(|c| !c.is_empty())
        .unwrap_or(DEFAULT_COUNTRY)
        .to_string();
    let updated_at = v.get("updated_at").and_then(|c| c.as_str()).unwrap_or("").to_string();
    let working_proxy = v
        .get("working_proxy")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string();
    let expires_at = v
        .get("expires_at")
        .and_then(|c| c.as_str())
        .filter(|c| !c.is_empty())
        .map(String::from);
    let protocol = v
        .get("protocol")
        .and_then(|c| c.as_str())
        .filter(|c| *c == "awg" || *c == "vless")
        .unwrap_or("awg")
        .to_string();
    Some(AmneziaState {
        link,
        installation_uuid,
        active_country,
        working_proxy,
        updated_at,
        expires_at,
        protocol,
    })
}

fn save_state(state: &AmneziaState) -> Result<(), String> {
    let path = state_path();
    if let Some(dir) = std::path::Path::new(&path).parent() {
        fs::create_dir_all(dir).map_err(|e| format!("Не удалось создать каталог настроек: {e}"))?;
    }
    let mut body = json!({
        "link": state.link,
        "installation_uuid": state.installation_uuid,
        "active_country": state.active_country,
        "working_proxy": state.working_proxy,
        "updated_at": state.updated_at,
    });
    if let Some(ea) = &state.expires_at {
        body["expires_at"] = json!(ea);
    }
    body["protocol"] = json!(state.protocol);
    let serialized = serde_json::to_string_pretty(&body).expect("json serialize");
    let tmp = format!("{path}.tmp");
    fs::write(&tmp, &serialized).map_err(|e| format!("Не удалось сохранить состояние: {e}"))?;
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    fs::rename(&tmp, &path).map_err(|e| format!("Не удалось сохранить состояние: {e}"))
}

fn clear_state() -> Result<(), String> {
    match fs::remove_file(state_path()) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Не удалось удалить состояние: {e}")),
    }
}

fn new_uuid_v4() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(b).to_string()
}

fn generate_x25519_keypair() -> (String, String) {
    let secret = StaticSecret::random_from_rng(rand::rngs::OsRng);
    let public = PublicKey::from(&secret);
    (B64.encode(secret.as_bytes()), B64.encode(public.to_bytes()))
}

fn parse_prod_public_key() -> Result<RsaPublicKey, String> {
    RsaPublicKey::from_public_key_pem(PROD_PUBLIC_KEY_PEM)
        .map_err(|e| format!("Ошибка встроенного публичного ключа шлюза: {e}"))
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; len];
    rand::thread_rng().fill_bytes(&mut buf);
    buf
}

type AesCbcMaterial = (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>);

fn aes_cbc_encrypt(payload: &[u8]) -> Result<AesCbcMaterial, String> {
    let key = random_bytes(32);
    let iv32 = random_bytes(32);
    let salt = random_bytes(8);
    let key_arr: [u8; 32] = key.as_slice().try_into().expect("32-byte key");
    let iv: [u8; 16] = iv32[..16].try_into().expect("16-byte iv");
    let ciphertext =
        cbc::Encryptor::<Aes256>::new(&key_arr.into(), &iv.into()).encrypt_padded_vec_mut::<Pkcs7>(payload);
    Ok((ciphertext, key, iv32, salt))
}

fn aes_cbc_decrypt(payload: &[u8], key: &[u8], iv32: &[u8], _salt: &[u8]) -> Result<Vec<u8>, String> {
    let key_arr: [u8; 32] = key.try_into().map_err(|_| "Неверный ключ шифрования".to_string())?;
    let iv: [u8; 16] = iv32[..16]
        .try_into()
        .map_err(|_| "Неверный вектор инициализации".to_string())?;
    cbc::Decryptor::<Aes256>::new(&key_arr.into(), &iv.into())
        .decrypt_padded_vec_mut::<Pkcs7>(payload)
        .map_err(|_| "Повреждённый ответ шлюза (ошибка расшифрования)".into())
}

async fn fetch_config(state: &AppState, st: &AmneziaState, link: &AmneziaLink) -> Result<(Value, String), String> {
    let protocol = if st.protocol == "vless" { "vless" } else { "awg" };
    let (payload_public_key, awg_private) = match protocol {
        "vless" => (new_uuid_v4().replace('-', ""), None),
        _ => {
            let (priv_b64, pub_b64) = generate_x25519_keypair();
            (pub_b64, Some(priv_b64))
        }
    };
    let payload = json!({
        "os_version": OS_VERSION,
        "app_version": APP_VERSION,
        "cli_name": CLI_NAME,
        "distribution": DISTRIBUTION,
        "app_language": APP_LANGUAGE,
        "installation_uuid": st.installation_uuid,
        "user_country_code": link.user_country_code,
        "server_country_code": st.active_country,
        "service_type": link.service_type,
        "service_protocol": protocol,
        "public_key": payload_public_key,
        "auth_data": { "api_key": link.api_key },
    });
    let (response, working_proxy) = gateway_call(state, "v1/config", &payload, link, st.working_proxy.clone()).await?;
    let config_str = response["config"]
        .as_str()
        .ok_or("В ответе v1/config нет поля config")?
        .to_string();
    let plain = decode_server_payload(&config_str)?;
    let plain = match &awg_private {
        Some(priv_b64) => plain.replace("$WIREGUARD_CLIENT_PRIVATE_KEY", priv_b64),
        None => plain,
    };
    let parsed: Value = serde_json::from_str(&plain).map_err(|e| format!("Некорректный конфиг сервера: {e}"))?;
    let expires_at = parsed["api_config"]["public_key"]["expires_at"]
        .as_str()
        .map(str::to_string);
    let cc = if protocol == "vless" {
        parse_vless_config(&parsed)?
    } else {
        let last_config = parsed["containers"][0]["awg"]["last_config"]
            .as_str()
            .ok_or("В ответе сервера нет containers[0].awg.last_config")?;
        let mut cc: Value = serde_json::from_str(last_config).map_err(|e| format!("Некорректный last_config: {e}"))?;
        let as_obj = cc.as_object_mut().ok_or("last_config не является объектом")?;
        as_obj.insert("client_pub_key".into(), json!(payload_public_key));
        let priv_empty = as_obj
            .get("client_priv_key")
            .and_then(|v| v.as_str())
            .map(|s| s.is_empty())
            .unwrap_or(true);
        if priv_empty {
            as_obj.insert("client_priv_key".into(), json!(awg_private.unwrap()));
        }
        cc
    };
    let mut cc = cc;
    if let Some(ea) = expires_at {
        cc.as_object_mut().map(|o| o.insert("expires_at".into(), json!(ea)));
    }
    Ok((cc, working_proxy))
}

fn parse_vless_config(parsed: &Value) -> Result<Value, String> {
    let last_config = parsed["containers"][0]["xray"]["last_config"]
        .as_str()
        .ok_or("В ответе сервера нет containers[0].xray.last_config")?;
    let cfg: Value = serde_json::from_str(last_config).map_err(|e| format!("Некорректный xray last_config: {e}"))?;
    let outbounds = cfg["outbounds"].as_array().ok_or("В xray конфиге нет outbounds")?;
    let mut mains: Vec<(&Value, Option<&str>)> = Vec::new();
    let mut plain: Vec<&Value> = Vec::new();
    for ob in outbounds {
        if ob["protocol"].as_str() != Some("vless") {
            continue;
        }
        let dialer = ob["streamSettings"]["sockopt"]["dialerProxy"]
            .as_str()
            .filter(|s| !s.is_empty());
        match dialer {
            Some(dp) => mains.push((ob, Some(dp))),
            None => plain.push(ob),
        }
    }
    let (main, relay): (&Value, Option<&Value>) = match (mains.first().copied(), plain.first().copied()) {
        (Some((ob, _)), relay) => (ob, relay),
        (None, Some(ob)) if plain.len() == 1 => (ob, None),
        _ => {
            return Err("В xray конфиге не найдена основная VLESS-нода".into());
        }
    };
    let pick = |ob: &Value, key: &str| ob[key].as_str().map(str::to_string);
    let main_user = &main["settings"]["vnext"][0]["users"][0];
    let dialer = main["streamSettings"]["sockopt"]["dialerProxy"].as_str();
    let mut out = json!({
        "protocol": "vless",
        "hostName": main["settings"]["vnext"][0]["address"],
        "port": main["settings"]["vnext"][0]["port"],
        "uuid": main_user["id"],
        "flow": pick(main_user, "flow"),
        "network": main["streamSettings"]["network"],
        "security": main["streamSettings"]["security"],
        "fingerprint": pick(&main["streamSettings"]["realitySettings"], "fingerprint"),
        "reality_public_key": pick(&main["streamSettings"]["realitySettings"], "publicKey"),
        "dialer_proxy": dialer,
    });
    if let Some(relay) = relay {
        let relay_user = &relay["settings"]["vnext"][0]["users"][0];
        out["relay"] = json!({
            "hostName": relay["settings"]["vnext"][0]["address"],
            "port": relay["settings"]["vnext"][0]["port"],
            "uuid": relay_user["id"],
            "flow": pick(relay_user, "flow"),
            "network": relay["streamSettings"]["network"],
            "security": relay["streamSettings"]["security"],
            "fingerprint": pick(&relay["streamSettings"]["realitySettings"], "fingerprint"),
            "reality_public_key": pick(&relay["streamSettings"]["realitySettings"], "publicKey"),
            "xmux_max_connections": relay["streamSettings"]["xhttpSettings"]["xmux"]["maxConnections"],
        });
    }
    Ok(out)
}

fn keepalive_seconds(raw: &str) -> u32 {
    raw.split('-')
        .next_back()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(30)
}

fn yaml_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn get_scalar(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

fn build_provider_yaml(cc: &Value) -> String {
    if cc.get("protocol").and_then(|v| v.as_str()) == Some("vless") {
        return build_vless_yaml(cc);
    }
    let get = |k: &str| get_scalar(&cc[k]).to_string();
    let has_awg = [
        "Jc",
        "Jmin",
        "Jmax",
        "S1",
        "S2",
        "S3",
        "S4",
        "H1",
        "H2",
        "H3",
        "H4",
        "I1",
        "I2",
        "HeaderProtectionKey",
    ]
    .iter()
    .any(|k| !get(k).is_empty());
    let mut b = String::new();
    b.push_str("proxies:\n");
    b.push_str(&format!("  - name: {NODE_NAME}\n"));
    b.push_str("    type: wireguard\n");
    b.push_str(&format!("    server: {}\n", get("hostName")));
    b.push_str(&format!("    port: {}\n", get("port")));
    let mut client_ip = get("client_ip");
    if !client_ip.is_empty() && !client_ip.contains('/') {
        client_ip.push_str("/32");
    }
    if !client_ip.is_empty() {
        b.push_str(&format!("    ip: {client_ip}\n"));
    }
    let priv_key = get("client_priv_key");
    if !priv_key.is_empty() {
        b.push_str(&format!("    private-key: {priv_key}\n"));
    }
    let pub_key = get("server_pub_key");
    if !pub_key.is_empty() {
        b.push_str(&format!("    public-key: {pub_key}\n"));
    }
    let psk = get("psk_key");
    if !psk.is_empty() {
        b.push_str(&format!("    pre-shared-key: {psk}\n"));
    }
    let mtu = if get("mtu").is_empty() { "1280" } else { &get("mtu") };
    b.push_str(&format!("    mtu: {mtu}\n"));
    b.push_str("    udp: true\n");
    b.push_str(&format!(
        "    persistent-keepalive: {}\n",
        keepalive_seconds(&get("persistent_keep_alive"))
    ));
    if has_awg {
        b.push_str("    amnezia-wg-option:\n");
        b.push_str("      version: 3\n");
        for (yaml_key, src_key) in [
            ("jc", "Jc"),
            ("jmin", "Jmin"),
            ("jmax", "Jmax"),
            ("s1", "S1"),
            ("s2", "S2"),
            ("s3", "S3"),
            ("s4", "S4"),
        ] {
            let v = get(src_key);
            if !v.is_empty() {
                b.push_str(&format!("      {yaml_key}: {v}\n"));
            }
        }
        for (yaml_key, src_key) in [
            ("h1", "H1"),
            ("h2", "H2"),
            ("h3", "H3"),
            ("h4", "H4"),
            ("i1", "I1"),
            ("i2", "I2"),
        ] {
            let v = get(src_key);
            if !v.is_empty() {
                b.push_str(&format!("      {yaml_key}: {}\n", yaml_quote(&v)));
            }
        }
        for (yaml_key, src_key) in [
            ("header-protection-key", "HeaderProtectionKey"),
            ("content-padding-addition", "ContentPaddingAddition"),
            ("rekey-after-time", "RekeyAfterTime"),
            ("rekey-timeout", "RekeyTimeout"),
            ("reject-after-time", "RejectAfterTime"),
            ("keepalive-timeout", "KeepaliveTimeout"),
            ("max-handshake-attempts", "MaxHandshakeAttempts"),
        ] {
            let v = get(src_key);
            if !v.is_empty() {
                b.push_str(&format!("      {yaml_key}: {v}\n"));
            }
        }
    }
    if let Some(ea) = cc.get("expires_at").and_then(|v| v.as_str())
        && !ea.is_empty()
    {
        b.push_str(&format!("    # expires-at: {ea}\n"));
    }
    b
}

fn build_vless_yaml(cc: &Value) -> String {
    let g = |k: &str| get_scalar(&cc[k]).to_string();
    let mut b = String::new();
    b.push_str("proxies:\n");
    b.push_str(&format!("  - name: {NODE_NAME}\n"));
    b.push_str("    type: vless\n");
    b.push_str(&format!("    server: {}\n", g("hostName")));
    b.push_str(&format!("    port: {}\n", g("port")));
    b.push_str(&format!("    uuid: {}\n", g("uuid")));
    b.push_str("    tls: true\n");
    b.push_str("    udp: true\n");
    let network = g("network");
    if !network.is_empty() {
        b.push_str(&format!("    network: {network}\n"));
    }
    let flow = g("flow");
    if !flow.is_empty() {
        b.push_str(&format!("    flow: {flow}\n"));
    }
    let fingerprint = g("fingerprint");
    if !fingerprint.is_empty() {
        b.push_str(&format!("    client-fingerprint: {fingerprint}\n"));
    }
    let pk = g("reality_public_key");
    if !pk.is_empty() {
        b.push_str("    reality-opts:\n");
        b.push_str(&format!("      public-key: {pk}\n"));
    }
    if cc.get("relay").is_some()
        && cc
            .get("dialer_proxy")
            .and_then(|v| v.as_str())
            .is_some_and(|dp| !dp.is_empty())
    {
        b.push_str(&format!("    dialer-proxy: {RELAY_NODE_NAME}\n"));
    }
    if let Some(ea) = cc.get("expires_at").and_then(|v| v.as_str())
        && !ea.is_empty()
    {
        b.push_str(&format!("    # expires-at: {ea}\n"));
    }
    b
}

fn relay_block_yaml(cc: &Value) -> Option<String> {
    let relay = cc.get("relay")?;
    let g = |k: &str| get_scalar(&relay[k]).to_string();
    if g("hostName").is_empty() || g("port").is_empty() || g("uuid").is_empty() {
        return None;
    }
    let mut b = String::new();
    b.push_str(&format!("  - name: {RELAY_NODE_NAME}\n"));
    b.push_str("    type: vless\n");
    b.push_str(&format!("    server: {}\n", g("hostName")));
    b.push_str(&format!("    port: {}\n", g("port")));
    b.push_str(&format!("    uuid: {}\n", g("uuid")));
    b.push_str("    tls: true\n");
    b.push_str("    udp: true\n");
    let network = g("network");
    if !network.is_empty() {
        b.push_str(&format!("    network: {network}\n"));
    }
    let flow = g("flow");
    if !flow.is_empty() {
        b.push_str(&format!("    flow: {flow}\n"));
    }
    let fingerprint = g("fingerprint");
    if !fingerprint.is_empty() {
        b.push_str(&format!("    client-fingerprint: {fingerprint}\n"));
    }
    let pk = g("reality_public_key");
    if !pk.is_empty() {
        b.push_str("    reality-opts:\n");
        b.push_str(&format!("      public-key: {pk}\n"));
    }
    if network == "xhttp"
        && let Some(mc) = relay["xmux_max_connections"].as_u64()
    {
        b.push_str("    xhttp-opts:\n");
        b.push_str("      reuse-settings:\n");
        b.push_str(&format!("        max-connections: {mc}\n"));
    }
    Some(b)
}

fn sync_relay_block_in_text(content: &str, block: Option<&str>) -> Option<String> {
    let mut out: Vec<String> = content.lines().map(|l| l.to_string()).collect();
    let proxies_idx = out.iter().position(|l| l.trim().starts_with("proxies:"))?;
    let mut j = proxies_idx + 1;
    let mut relay_start = None;
    while j < out.len() {
        let l = out[j].as_str();
        if !l.trim().is_empty() && indent_of(l) == 0 {
            break;
        }
        if let Some(name) = l.trim().strip_prefix("- name:")
            && name.trim().trim_matches('"') == RELAY_NODE_NAME
        {
            let mut end = j + 1;
            while end < out.len() {
                let t = out[end].as_str();
                if t.trim().is_empty() || indent_of(t) == 0 {
                    break;
                }
                if indent_of(t) == 2 && t.trim().starts_with("- name:") {
                    break;
                }
                end += 1;
            }
            relay_start = Some((j, end));
            break;
        }
        j += 1;
    }
    if let Some((start, end)) = relay_start {
        out.drain(start..end);
    }
    let mut new_out = out;
    if let Some(block) = block {
        let mut lines: Vec<String> = block.lines().map(|l| l.to_string()).collect();
        while lines.last().is_some_and(|l| l.trim().is_empty()) {
            lines.pop();
        }
        new_out.splice(proxies_idx + 1..proxies_idx + 1, lines);
    }
    let new_content = new_out.join("\n") + if content.ends_with('\n') { "\n" } else { "" };
    (new_content != content).then_some(new_content)
}

fn sync_relay_in_config(block: Option<String>) -> Result<bool, String> {
    let main_config = mihomo_conf_file();
    let content = fs::read_to_string(&main_config).map_err(|e| format!("Не удалось прочитать config.yaml: {e}"))?;
    let Some(new_content) = sync_relay_block_in_text(&content, block.as_deref()) else {
        return Ok(false);
    };
    write_file_atomic(&main_config, &new_content, 0o600)?;
    Ok(true)
}

fn clash_target(state: &AppState) -> Option<(reqwest::Client, String, Option<String>)> {
    let conf = fs::read_to_string(mihomo_conf_file()).ok()?;
    let creds = parse_mihomo_api_creds(&conf);
    match (creds.unix_path, creds.port) {
        (Some(socket), _) => {
            let client = reqwest::Client::builder().unix_socket(socket).build().ok()?;
            Some((client, "http://127.0.0.1".to_string(), None))
        }
        (None, Some(port)) => Some((
            state.http_client.clone(),
            format!("http://127.0.0.1:{port}"),
            creds.secret,
        )),
        (None, None) => None,
    }
}

fn clash_request(state: &AppState, method: &str, path: &str) -> Option<reqwest::RequestBuilder> {
    let (client, base, secret) = clash_target(state)?;
    let mut req = client
        .request(method.parse().expect("valid method"), format!("{base}{path}"))
        .timeout(Duration::from_secs(15));
    if let Some(secret) = &secret {
        req = req.bearer_auth(secret);
    }
    Some(req)
}

async fn clash_get_json(state: &AppState, path: &str) -> Result<Value, String> {
    let req = clash_request(state, "GET", path).ok_or_else(|| "Mihomo API недоступен".to_string())?;
    let response = req.send().await.map_err(|e| format!("Mihomo API недоступен: {e}"))?;
    let status = response.status();
    let value: Value = response
        .json()
        .await
        .map_err(|e| format!("Некорректный ответ Mihomo API: {e}"))?;
    if status.is_client_error() || status.is_server_error() {
        let message = value.get("message").and_then(|m| m.as_str()).unwrap_or("").to_string();
        return Err(format!("Mihomo вернул {status}: {message}"));
    }
    Ok(value)
}

async fn clash_put(state: &AppState, path: &str) -> Result<(), String> {
    let req = clash_request(state, "PUT", path).ok_or_else(|| "Mihomo API недоступен".to_string())?;
    let response = req.send().await.map_err(|e| format!("Mihomo API недоступен: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Mihomo вернул {status} для {path}"));
    }
    Ok(())
}

// mihomo >= 1.19.34's updateConfigs decodes the PUT body as JSON {path, payload};
// an empty body answers 400 "Body invalid". Send {} to reload mihomo's own config path.
async fn reload_mihomo_config(state: &AppState) -> Result<(), String> {
    let Some(req) = clash_request(state, "PUT", "/configs?force=true") else {
        return Err("Mihomo API недоступен".into());
    };
    let response = req
        .json(&json!({}))
        .send()
        .await
        .map_err(|e| format!("Mihomo API недоступен: {e}"))?;
    let status = response.status();
    if status.is_success() {
        return Ok(());
    }
    let v: Value = response.json().await.unwrap_or(Value::Null);
    let msg = v.get("message").and_then(|m| m.as_str()).unwrap_or("");
    Err(format!("Mihomo вернул {status}: {msg}"))
}

async fn mihomo_has_provider(state: &AppState) -> bool {
    provider_api(state).await.is_some()
}

async fn provider_api(state: &AppState) -> Option<Value> {
    let names = [PROVIDER_NAME, "amnezia"];
    for name in names {
        if let Ok(v) = clash_get_json(state, &format!("/providers/proxies/{name}")).await {
            return Some(v);
        }
    }
    None
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

fn validate_config_injection(content: &str) -> Result<(), String> {
    let docs = yaml_rust2::YamlLoader::load_from_str(content)
        .map_err(|e| format!("После правки config.yaml стал некорректным YAML: {e}"))?;
    let doc = docs.first().ok_or("config.yaml: пустой документ")?;
    let groups = doc["proxy-groups"].as_vec().ok_or("config.yaml: нет proxy-groups")?;
    let proxy_group = groups
        .iter()
        .find(|g| g["name"].as_str() == Some("PROXY"))
        .ok_or("config.yaml: не найдена группа PROXY")?;
    let use_list = proxy_group["use"].as_vec().ok_or("config.yaml: у PROXY нет use:")?;
    if !use_list.iter().any(|c| is_amnezia_name(c.as_str())) {
        return Err("config.yaml: amnezia не попала в use: группы PROXY".into());
    }
    let providers = doc["proxy-providers"]
        .as_hash()
        .ok_or("config.yaml: нет proxy-providers")?;
    if !providers.iter().any(|(k, _)| is_amnezia_name(k.as_str())) {
        return Err("config.yaml: нет провайдера amnezia в proxy-providers".into());
    }
    Ok(())
}

fn is_amnezia_name(name: Option<&str>) -> bool {
    matches!(name, Some(PROVIDER_NAME) | Some("amnezia"))
}

fn ensure_provider_in_config() -> Result<bool, String> {
    let main_config = mihomo_conf_file();
    let content = fs::read_to_string(&main_config).map_err(|e| format!("Не удалось прочитать config.yaml: {e}"))?;
    let mut out: Vec<String> = content.lines().map(|l| l.to_string()).collect();
    let mut changed = false;

    let provider_idx = out.iter().position(|l| l.trim().starts_with("proxy-providers:"));
    match provider_idx {
        Some(idx) => {
            let mut j = idx + 1;
            while j < out.len() {
                let l = out[j].as_str();
                if !l.trim().is_empty() && indent_of(l) == 0 {
                    break;
                }
                if is_amnezia_name(l.trim_start().split_once(':').map(|(k, _)| k.trim())) {
                    break;
                }
                j += 1;
            }
            if !(j < out.len() && is_amnezia_name(out[j].trim_start().split_once(':').map(|(k, _)| k.trim()))) {
                out.insert(j, format!("  {PROVIDER_NAME}:"));
                out.insert(j + 1, "    type: file".into());
                out.insert(j + 2, "    path: ./profiles/amnezia.yaml".into());
                changed = true;
            }
        }
        None => {
            out.push("proxy-providers:".into());
            out.push(format!("  {PROVIDER_NAME}:"));
            out.push("    type: file".into());
            out.push("    path: ./profiles/amnezia.yaml".into());
            changed = true;
        }
    }

    let proxy_name_idx = out
        .iter()
        .position(|l| l.trim() == "- name: PROXY" || l.trim() == "name: PROXY");
    if let Some(start) = proxy_name_idx {
        let group_indent = indent_of(&out[start]);
        let field_indent = group_indent + 2;
        let mut use_idx = None;
        let mut end = start + 1;
        while end < out.len() {
            let l = &out[end];
            if !l.trim().is_empty() && indent_of(l) < group_indent {
                break;
            }
            if l.trim().starts_with("name:") && indent_of(l) == group_indent {
                break;
            }
            if l.trim_start().starts_with("use:") && indent_of(l) > group_indent {
                use_idx = Some(end);
            }
            end += 1;
        }
        match use_idx {
            Some(ui) => {
                let list_indent = indent_of(&out[ui]);
                let mut list_end = ui + 1;
                let mut has_amnezia = false;
                while list_end < out.len() {
                    let l = &out[list_end];
                    if l.trim().is_empty() {
                        list_end += 1;
                        continue;
                    }
                    if indent_of(l) <= list_indent {
                        break;
                    }
                    if is_amnezia_name(l.trim().strip_prefix("- ")) {
                        has_amnezia = true;
                    }
                    list_end += 1;
                }
                if !has_amnezia {
                    out.insert(list_end, format!("{}- {PROVIDER_NAME}", " ".repeat(list_indent + 2)));
                    changed = true;
                }
            }
            None => {
                out.insert(start + 1, format!("{}- {PROVIDER_NAME}", " ".repeat(field_indent + 2)));
                out.insert(start + 1, format!("{}use:", " ".repeat(field_indent)));
                changed = true;
            }
        }
    }

    if !changed {
        return Ok(false);
    }
    let rendered = out.join("\n") + "\n";
    validate_config_injection(&rendered)?;
    let tmp = format!("{main_config}.amnezia-tmp");
    fs::write(&tmp, &rendered).map_err(|e| format!("Не удалось сохранить config.yaml: {e}"))?;
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o644));
    fs::rename(&tmp, &main_config)
        .map_err(|e| format!("Не удалось заменить config.yaml: {e}"))
        .map(|_| true)
}

fn write_file_atomic(file: &str, content: &str, mode: u32) -> Result<(), String> {
    if let Some(dir) = std::path::Path::new(file)
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
    {
        fs::create_dir_all(dir).map_err(|e| format!("Не удалось создать каталог {dir:?}: {e}"))?;
    }
    let tmp = format!("{file}.tmp");
    fs::write(&tmp, content).map_err(|e| format!("Не удалось сохранить {file}: {e}"))?;
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(mode));
    fs::rename(&tmp, file).map_err(|e| format!("Не удалось заменить {file}: {e}"))
}

async fn refresh_provider(state: &AppState) {
    let url = format!("/providers/proxies/{PROVIDER_NAME}");
    let mut last_err = None;
    for _ in 0..3 {
        match clash_put(state, &url).await {
            Ok(()) => {
                last_err = None;
                break;
            }
            Err(e) => last_err = Some(e),
        }
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }
    if let Some(e) = &last_err {
        log("WARN", format!("Amnezia: обновление провайдера через API: {e}"));
    }
}

async fn write_provider_yaml(state: &AppState, cc: &Value) -> Result<(), String> {
    let yaml = build_provider_yaml(cc);
    validate_provider_yaml(&yaml)?;
    write_file_atomic(&provider_file(), &yaml, 0o600)?;
    refresh_provider(state).await;
    match provider_api(state).await {
        Some(v) => {
            let proxies = v
                .get("proxies")
                .and_then(|p| p.as_array())
                .map(|p| p.len())
                .unwrap_or(0);
            if proxies == 0 {
                return Err(
                    "Профиль amnezia.yaml записан, но mihomo не загрузил из него ни одной ноды — проверьте файл".into(),
                );
            }
        }
        None => {
            return Err("Профиль amnezia.yaml записан, но mihomo не регистрирует провайдер amnezia".into());
        }
    }
    Ok(())
}

fn validate_provider_yaml(yaml: &str) -> Result<(), String> {
    let mut have_port = false;
    let mut have_host = false;
    for line in yaml.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("port:") {
            have_port = trimmed.split_once(':').map(|(_, v)| v.trim().is_empty()) == Some(false);
        }
        if trimmed.starts_with("server:") {
            have_host = trimmed.split_once(':').map(|(_, v)| v.trim().is_empty()) == Some(false);
        }
    }
    let is_vless = yaml.contains("type: vless");
    if !is_vless && !have_port {
        return Err("В конфиге сервера нет поля port — не удалось построить ноду".into());
    }
    if !is_vless && !have_host {
        return Err("В конфиге сервера нет адреса (hostName) — не удалось построить ноду".into());
    }
    Ok(())
}

async fn activate_device(
    state: &AppState, st: &AmneziaState, link: &AmneziaLink, select: bool,
) -> Result<(String, Option<String>), String> {
    let (cc, working_proxy) = fetch_config(state, st, link).await?;
    if !mihomo_has_provider(state).await {
        let changed = ensure_provider_in_config()?;
        if changed {
            log("INFO", "Amnezia: провайдер добавлен в config.yaml".to_string());
        }
        reload_mihomo_config(state).await?;
        wait_provider_loaded(state).await;
    }
    let relay_block = (cc.get("protocol").and_then(|v| v.as_str()) == Some("vless") && cc.get("relay").is_some())
        .then(|| relay_block_yaml(&cc))
        .flatten();
    let had_relay = relay_block.is_some();
    if let Ok(true) = sync_relay_in_config(relay_block) {
        log(
            "INFO",
            if had_relay {
                "Amnezia: relay-нода обновлена в config.yaml (статическая, нужна для dialer-proxy)".to_string()
            } else {
                "Amnezia: relay-нода удалена из config.yaml (AWG)".to_string()
            },
        );
        reload_mihomo_config(state).await?;
        wait_provider_loaded(state).await;
    }
    write_provider_yaml(state, &cc).await?;
    if select || amnezia_node_selected(state).await {
        select_node_in_proxy_group(state).await;
    }
    let expires_at = cc.get("expires_at").and_then(|v| v.as_str()).map(str::to_string);
    Ok((working_proxy, expires_at))
}

async fn amnezia_node_selected(state: &AppState) -> bool {
    let Some(req) = clash_request(state, "GET", "/proxies/PROXY") else {
        return false;
    };
    let Ok(resp) = req.send().await else {
        return false;
    };
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    is_amnezia_node(v.get("now").and_then(|n| n.as_str()))
}

fn is_amnezia_node(name: Option<&str>) -> bool {
    matches!(name, Some(NODE_NAME) | Some("amnezia"))
}

async fn select_node_in_proxy_group(state: &AppState) {
    let path = "/proxies/PROXY";
    let Some(req) = clash_request(state, "PUT", path) else {
        log(
            "WARN",
            "Amnezia: Mihomo API недоступен, ноду в PROXY не выбрал".to_string(),
        );
        return;
    };
    let result = req.json(&json!({ "name": NODE_NAME })).send().await;
    match result {
        Ok(r) => {
            let status = r.status();
            if status.is_success() {
                return;
            }
            let v: Value = r.json().await.unwrap_or(Value::Null);
            let msg = v.get("message").and_then(|m| m.as_str()).unwrap_or("");
            log(
                "WARN",
                format!("Amnezia: не удалось выбрать ноду {NODE_NAME} в PROXY: {status} {msg}"),
            );
        }
        Err(e) => log("WARN", format!("Amnezia: Mihomo API недоступен: {e}")),
    }
}

async fn wait_provider_loaded(state: &AppState) {
    for _ in 0..40 {
        if mihomo_has_provider(state).await {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
}

async fn node_info(state: &AppState) -> Value {
    let provider = provider_api(state).await;
    let info = provider.as_ref().map(node_from_provider);
    let mut info = info.unwrap_or_else(|| json!({ "alive": null, "delay_ms": null, "host": null, "port": null }));
    // mihomo's provider node JSON omits server/port, so recover them from the file.
    let (host, port) = node_address_from_file();
    if info.get("host").and_then(|v| v.as_str()).is_none() {
        info["host"] = json!(host);
    }
    if info.get("port").map(|v| v.is_null()).unwrap_or(true) {
        info["port"] = json!(port);
    }
    // vless provider nodes have no own delay endpoint (dialer-proxy chain is not
    // probeable by name), so probe the PROXY group the node is selected in.
    let protocol = load_state().map(|st| st.protocol).unwrap_or_default();
    if protocol == "vless"
        && let Some(delay) = group_delay_ms(state, "PROXY").await
    {
        info["alive"] = json!(true);
        info["delay_ms"] = json!(delay);
    }
    info
}

async fn group_delay_ms(state: &AppState, group: &str) -> Option<u32> {
    let path = format!(
        "/proxies/{}/delay?url=http%3A%2F%2Fcp.cloudflare.com%2Fgenerate_204&timeout=8000",
        group.replace(' ', "%20")
    );
    let req = clash_request(state, "GET", &path)?;
    let resp = req.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.unwrap_or_default();
    let start = body.rfind("\"delay\":")?;
    let num = &body[start + 9..];
    let end = num.find(|c: char| !c.is_ascii_digit()).unwrap_or(num.len());
    num[..end].parse().ok()
}

fn node_address_from_file() -> (Option<String>, Option<u16>) {
    let content = match std::fs::read_to_string(provider_file()) {
        Ok(c) => c,
        Err(_) => return (None, None),
    };
    let mut host = None;
    let mut port = None;
    let mut in_node = false;
    for line in content.lines() {
        let t = line.trim();
        if let Some(name) = t.strip_prefix("- name:") {
            in_node = is_node_name(Some(name.trim().trim_matches('"')));
            continue;
        }
        if !in_node {
            continue;
        }
        if let Some(v) = t.strip_prefix("server: ") {
            host = Some(v.trim().trim_matches('"').to_string());
        } else if let Some(v) = t.strip_prefix("port: ") {
            port = v.trim().parse().ok();
        }
    }
    (host, port)
}

fn node_from_provider(provider: &Value) -> Value {
    let node = provider.get("proxies").and_then(|p| p.as_array()).and_then(|list| {
        list.iter()
            .find(|n| is_node_name(n.get("name").and_then(|v| v.as_str())))
    });
    let Some(node) = node else {
        return json!({ "alive": null, "delay_ms": null, "host": null, "port": null });
    };
    json!({
        "alive": node.get("alive"),
        "delay_ms": node.get("delay").or_else(|| node.get("extra"))
            .and_then(|e| e.get("http://www.gstatic.com/generate_204"))
            .and_then(|h| h.get("history"))
            .and_then(|h| h.as_array())
            .and_then(|h| h.last())
            .and_then(|e| e.get("delay")),
        "host": node.get("hostname").or_else(|| node.get("server")),
        "port": node.get("port"),
    })
}

fn is_node_name(name: Option<&str>) -> bool {
    matches!(name, Some(NODE_NAME) | Some(LEGACY_NODE_NAME))
}

fn state_from_value(st: Option<&AmneziaState>) -> Value {
    match st {
        None => json!({
            "has_key": false,
            "status": "inactive",
            "installation_uuid": null,
            "active_country": null,
            "updated_at": null,
        }),
        Some(st) => json!({
            "has_key": true,
            "status": "active",
            "installation_uuid": st.installation_uuid,
            "active_country": st.active_country,
            "working_proxy": st.working_proxy,
            "updated_at": st.updated_at,
            "expires_at": st.expires_at,
            "protocol": st.protocol,
        }),
    }
}

fn account_cache_get() -> Option<Value> {
    let guard = ACCOUNT_CACHE.lock().ok()?;
    let (at, data) = guard.as_ref()?;
    (at.elapsed() < ACCOUNT_CACHE_TTL).then(|| data.clone())
}

fn account_cache_set(data: Value) {
    if let Ok(mut guard) = ACCOUNT_CACHE.lock() {
        *guard = Some((Instant::now(), data));
    }
}

fn account_cache_invalidate() {
    if let Ok(mut guard) = ACCOUNT_CACHE.lock() {
        *guard = None;
    }
}

async fn fetch_account_info(
    state: &AppState, st: &AmneziaState, link: &AmneziaLink,
) -> Result<(Value, String), String> {
    let payload = json!({
        "os_version": OS_VERSION,
        "app_version": APP_VERSION,
        "cli_name": CLI_NAME,
        "distribution": DISTRIBUTION,
        "app_language": APP_LANGUAGE,
        "installation_uuid": st.installation_uuid,
        "user_country_code": link.user_country_code,
        "service_type": link.service_type,
        "auth_data": { "api_key": link.api_key },
        "cli_version": APP_VERSION,
        "subscription_status": "active",
    });
    gateway_call(state, "v1/account_info", &payload, link, st.working_proxy.clone()).await
}

async fn revoke_config(state: &AppState, st: &AmneziaState, link: &AmneziaLink) -> Result<(), String> {
    let payload = json!({
        "os_version": OS_VERSION,
        "app_version": APP_VERSION,
        "cli_name": CLI_NAME,
        "distribution": DISTRIBUTION,
        "app_language": APP_LANGUAGE,
        "installation_uuid": st.installation_uuid,
        "user_country_code": link.user_country_code,
        "server_country_code": st.active_country,
        "service_type": link.service_type,
        "auth_data": { "api_key": link.api_key },
    });
    gateway_call(state, "v1/revoke_config", &payload, link, st.working_proxy.clone())
        .await
        .map(|_| ())
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros, true)
}

#[derive(Deserialize)]
pub struct ActivateRequest {
    key: String,
}

#[derive(Deserialize)]
pub struct SelectRequest {
    country: String,
}

pub async fn get_status(State(state): State<AppState>) -> impl IntoResponse {
    let st = load_state();
    let mut data = state_from_value(st.as_ref());
    data["provider_exists"] = json!(mihomo_has_provider(&state).await);
    data["node"] = node_info(&state).await;
    api_ok(data)
}

pub async fn get_account(State(state): State<AppState>) -> impl IntoResponse {
    let st = match load_state() {
        Some(st) => st,
        None => return api_err(StatusCode::BAD_REQUEST, "Ключ не добавлен"),
    };
    let link = match parse_link(&st.link) {
        Ok(l) => l,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, &e),
    };
    if let Some(cached) = account_cache_get() {
        return api_ok(cached);
    }
    match fetch_account_info(&state, &st, &link).await {
        Ok((data, working_proxy)) => {
            if working_proxy != st.working_proxy {
                let mut next = st.clone();
                next.working_proxy = working_proxy;
                if let Err(e) = save_state(&next) {
                    log("WARN", format!("Amnezia: не удалось сохранить working_proxy: {e}"));
                }
            }
            account_cache_set(data.clone());
            api_ok(data)
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, &e),
    }
}

pub async fn activate(State(state): State<AppState>, Json(body): Json<ActivateRequest>) -> impl IntoResponse {
    let key = body.key.trim().to_string();
    if key.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "Введите ключ Amnezia Premium");
    }
    let link = match parse_link(&key) {
        Ok(l) => l,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, &e),
    };
    let keep_uuid = load_state().filter(|s| s.link == key).map(|s| s.installation_uuid);
    let mut st = AmneziaState {
        link: key,
        installation_uuid: keep_uuid.unwrap_or_else(new_uuid_v4),
        active_country: DEFAULT_COUNTRY.to_string(),
        working_proxy: String::new(),
        updated_at: now_iso(),
        expires_at: None,
        protocol: if link.service_protocol == "vless" {
            "vless".into()
        } else {
            "awg".into()
        },
    };
    match activate_device(&state, &st, &link, true).await {
        Ok((working_proxy, expires_at)) => {
            st.working_proxy = working_proxy;
            st.expires_at = expires_at;
        }
        Err(e) => return api_err(StatusCode::BAD_GATEWAY, &e),
    }
    if let Err(e) = save_state(&st) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, &e);
    }
    account_cache_invalidate();
    let mut data = state_from_value(Some(&st));
    data["node"] = node_info(&state).await;
    data["message"] = json!("Устройство зарегистрировано, активирована локация по умолчанию");
    api_ok(data)
}

pub async fn select_country(State(state): State<AppState>, Json(body): Json<SelectRequest>) -> impl IntoResponse {
    let st = match load_state() {
        Some(st) => st,
        None => return api_err(StatusCode::BAD_REQUEST, "Ключ не добавлен"),
    };
    let link = match parse_link(&st.link) {
        Ok(l) => l,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, &e),
    };
    let country = body.country.trim().to_ascii_lowercase();
    if country.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "Укажите страну");
    }
    if let Some(cached) = account_cache_get()
        && let Some(list) = cached.get("available_countries").and_then(|c| c.as_array())
    {
        let available = list
            .iter()
            .filter_map(|c| c.get("server_country_code").and_then(|v| v.as_str()))
            .map(String::from)
            .collect::<Vec<_>>();
        if !available.is_empty() && !available.contains(&country) {
            return api_err(StatusCode::BAD_REQUEST, "Страна не входит в доступные локации");
        }
    }
    let mut next = st.clone();
    next.active_country = country.clone();
    next.updated_at = now_iso();
    match activate_device(&state, &next, &link, true).await {
        Ok((working_proxy, expires_at)) => {
            next.working_proxy = working_proxy;
            next.expires_at = expires_at;
            if let Err(e) = save_state(&next) {
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, &e);
            }
            account_cache_invalidate();
            let mut data = state_from_value(Some(&next));
            data["node"] = node_info(&state).await;
            data["message"] = json!(format!("Активная локация: {country}"));
            api_ok(data)
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, &e),
    }
}

pub async fn refresh_config(State(state): State<AppState>) -> impl IntoResponse {
    let st = match load_state() {
        Some(st) => st,
        None => return api_err(StatusCode::BAD_REQUEST, "Ключ не добавлен"),
    };
    let link = match parse_link(&st.link) {
        Ok(l) => l,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, &e),
    };
    let mut next = st.clone();
    next.updated_at = now_iso();
    match activate_device(&state, &next, &link, true).await {
        Ok((working_proxy, expires_at)) => {
            next.working_proxy = working_proxy;
            next.expires_at = expires_at;
            if let Err(e) = save_state(&next) {
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, &e);
            }
            account_cache_invalidate();
            let mut data = state_from_value(Some(&next));
            data["node"] = node_info(&state).await;
            data["message"] = json!(format!("Конфиг обновлён, активная локация: {}", next.active_country));
            api_ok(data)
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, &e),
    }
}

#[derive(Deserialize)]
pub struct ProtocolRequest {
    protocol: String,
}

pub async fn set_protocol(State(state): State<AppState>, Json(body): Json<ProtocolRequest>) -> impl IntoResponse {
    let protocol = body.protocol.trim().to_ascii_lowercase();
    if protocol != "awg" && protocol != "vless" {
        return api_err(StatusCode::BAD_REQUEST, "Протокол должен быть awg или vless");
    }
    let st = match load_state() {
        Some(st) => st,
        None => return api_err(StatusCode::BAD_REQUEST, "Ключ не добавлен"),
    };
    if st.protocol == protocol {
        let data = state_from_value(Some(&st));
        return api_ok(data);
    }
    let link = match parse_link(&st.link) {
        Ok(l) => l,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, &e),
    };
    let mut next = st.clone();
    next.protocol = protocol.clone();
    next.updated_at = now_iso();
    match activate_device(&state, &next, &link, true).await {
        Ok((working_proxy, expires_at)) => {
            next.working_proxy = working_proxy;
            next.expires_at = expires_at;
            if let Err(e) = save_state(&next) {
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, &e);
            }
            account_cache_invalidate();
            let mut data = state_from_value(Some(&next));
            data["node"] = node_info(&state).await;
            data["message"] = json!(format!("Протокол переключён на {protocol}"));
            api_ok(data)
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, &e),
    }
}

pub async fn get_config() -> impl IntoResponse {
    match std::fs::read_to_string(provider_file()) {
        Ok(text) if text.trim().is_empty() || text.trim() == "proxies: []" => {
            api_err(StatusCode::NOT_FOUND, "Конфиг пуст")
        }
        Ok(text) => api_ok(json!({ "content": text })),
        Err(_) => api_err(StatusCode::NOT_FOUND, "Конфиг не найден"),
    }
}

pub async fn delete(State(state): State<AppState>) -> impl IntoResponse {
    let (link, st) = match load_state() {
        Some(st) => match parse_link(&st.link) {
            Ok(l) => (l, st),
            Err(_) => {
                if let Err(e) = clear_state() {
                    return api_err(StatusCode::INTERNAL_SERVER_ERROR, &e);
                }
                account_cache_invalidate();
                return api_ok(
                    json!({ "has_key": false, "status": "inactive", "message": "Ключ был некорректным, локальное состояние очищено" }),
                );
            }
        },
        None => {
            account_cache_invalidate();
            return api_ok(json!({ "has_key": false, "status": "inactive" }));
        }
    };
    let revoke_result = revoke_config(&state, &st, &link).await;
    if let Err(e) = clear_state() {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, &e);
    }
    account_cache_invalidate();
    // no refresh PUT: mihomo's parser rejects an empty file provider, so it always
    // returns 503; the stale in-memory node stays alive until a restart or re-add.
    if let Err(e) = write_file_atomic(&provider_file(), "proxies: []\n", 0o600) {
        log(
            "WARN",
            format!("Amnezia: не удалось очистить profiles/amnezia.yaml: {e}"),
        );
    }
    match sync_relay_in_config(None) {
        Ok(true) => {
            log("INFO", "Amnezia: relay-нода удалена из config.yaml".to_string());
            let _ = reload_mihomo_config(&state).await;
        }
        Ok(false) => {}
        Err(e) => log(
            "WARN",
            format!("Amnezia: не удалось удалить relay-ноду из config.yaml: {e}"),
        ),
    }
    let message = match revoke_result {
        Ok(()) => {
            "Устройство отозвано у Amnezia Premium, локальный ключ удалён. Слот устройства снова свободен".to_string()
        }
        Err(e) => format!(
            "Локальный ключ удалён, но устройство не удалось отозвать у Amnezia Premium: {e}. Слот будет занят, пока вы снова не активируете ключ"
        ),
    };
    api_ok(json!({ "has_key": false, "status": "inactive", "message": message }))
}

fn favorites_path() -> String {
    format!("{XKEEN_CONF_DIR}/{FAVORITES_FILE}")
}

fn load_favorites() -> Vec<String> {
    let raw = match fs::read_to_string(favorites_path()) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let v: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    v.get("favorites")
        .and_then(|f| f.as_array())
        .map(|arr| arr.iter().filter_map(|c| c.as_str().map(str::to_uppercase)).collect())
        .unwrap_or_default()
}

fn normalize_favorites(codes: Vec<String>) -> Vec<String> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out = Vec::new();
    for c in codes {
        let c = c.trim().to_uppercase();
        if !c.is_empty() && seen.insert(c.clone()) {
            out.push(c);
        }
    }
    out
}

fn save_favorites(codes: &[String]) -> Result<(), String> {
    let body = json!({ "favorites": codes });
    write_file_atomic(
        &favorites_path(),
        &serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?,
        0o600,
    )
}

#[derive(Deserialize)]
pub struct FavoritesRequest {
    favorites: Vec<String>,
}

pub async fn get_favorites() -> impl IntoResponse {
    let codes = load_favorites();
    api_ok(json!({ "favorites": codes }))
}

pub async fn put_favorites(Json(body): Json<FavoritesRequest>) -> impl IntoResponse {
    let normalized = normalize_favorites(body.favorites);
    match save_favorites(&normalized) {
        Ok(()) => api_ok(json!({ "favorites": load_favorites() })),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

pub async fn startup_check(state: AppState) {
    let mut api_up = false;
    for _ in 0..24 {
        if mihomo_api_up(&state).await {
            api_up = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    }
    if !api_up {
        log(
            "WARN",
            "Amnezia: Mihomo API не поднялся за 2 минуты, стартовое обновление пропущено".to_string(),
        );
        return;
    }
    let Some(st) = load_state() else {
        return;
    };
    let Some(ea) = st.expires_at.as_deref() else {
        return;
    };
    if !config_expired(ea) {
        return;
    }
    if matches!(amnezia_node_alive(&state).await, Some(true)) {
        log(
            "INFO",
            format!("Amnezia: конфиг истёк ({ea}), но сессия ещё жива — не обновляю"),
        );
        return;
    }
    let Ok(link) = parse_link(&st.link) else {
        return;
    };
    log(
        "INFO",
        format!("Amnezia: конфиг истёк ({ea}), запрашиваю новый при старте"),
    );
    let mut next = st.clone();
    next.updated_at = now_iso();
    match activate_device(&state, &next, &link, false).await {
        Ok((working_proxy, new_expires_at)) => {
            next.working_proxy = working_proxy;
            next.expires_at = new_expires_at;
            if let Err(e) = save_state(&next) {
                log(
                    "WARN",
                    format!("Amnezia: не удалось сохранить состояние после стартового обновления: {e}"),
                );
            } else {
                account_cache_invalidate();
                log("INFO", "Amnezia: стартовое обновление конфига выполнено".to_string());
            }
        }
        Err(e) if e.contains("409") => {
            log(
                "INFO",
                "Amnezia: шлюз ответил 409 — сессия по текущему конфигу ещё жива, оставляю его".to_string(),
            );
        }
        Err(e) => {
            log("WARN", format!("Amnezia: стартовое обновление не удалось: {e}"));
        }
    }
}

async fn mihomo_api_up(state: &AppState) -> bool {
    let Some(req) = clash_request(state, "GET", "/version") else {
        return false;
    };
    matches!(
        req.send().await.ok(),
        Some(resp) if resp.status().is_success()
    )
}

async fn amnezia_node_alive(state: &AppState) -> Option<bool> {
    for name in [NODE_NAME, "amnezia"] {
        let path = format!(
            "/proxies/{}/delay?url=http%3A%2F%2Fcp.cloudflare.com%2Fgenerate_204&timeout=8000",
            name.replace(' ', "%20")
        );
        let req = clash_request(state, "GET", &path)?;
        match req.send().await {
            Ok(resp) if resp.status() == StatusCode::NOT_FOUND => continue,
            Ok(resp) if resp.status().is_success() => {
                let body = resp.text().await.unwrap_or_default();
                return Some(body_has_delay(&body));
            }
            Ok(_) => return Some(false),
            Err(_) => return None,
        }
    }
    None
}

fn body_has_delay(body: &str) -> bool {
    body.contains("\"delay\":")
}

fn config_expired(expires_at: &str) -> bool {
    let normalized = expires_at.replace(' ', "T");
    match chrono::DateTime::parse_from_rfc3339(&normalized) {
        Ok(t) => chrono::Utc::now() >= t.with_timezone(&chrono::Utc),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn get_scalar_reads_numbers_and_strings() {
        let v = json!({ "port": 3347, "mtu": "1280", "udp": true, "hostName": "93.93.99.232" });
        assert_eq!(get_scalar(&v["port"]), "3347");
        assert_eq!(get_scalar(&v["mtu"]), "1280");
        assert_eq!(get_scalar(&v["udp"]), "true");
        assert_eq!(get_scalar(&v["hostName"]), "93.93.99.232");
        assert_eq!(get_scalar(&Value::Null), "");
        assert_eq!(get_scalar(&json!({"a": 1})), "");
    }

    #[test]
    fn config_expired_reads_gateway_format() {
        assert!(config_expired("2020-01-01 10:00:00.000000+00:00"));
        let future = (chrono::Utc::now() + chrono::Duration::hours(3))
            .format("%Y-%m-%d %H:%M:%S.000000+00:00")
            .to_string();
        assert!(!config_expired(&future));
        assert!(!config_expired("not-a-date"));
    }

    #[test]
    fn normalize_favorites_trims_uppercases_and_dedupes() {
        let out = normalize_favorites(vec![
            " us ".into(),
            "US".into(),
            "us-was".into(),
            "".into(),
            "   ".into(),
            "FI".into(),
        ]);
        assert_eq!(out, vec!["US", "US-WAS", "FI"]);
        assert_eq!(normalize_favorites(vec![]), Vec::<String>::new());
    }

    #[test]
    fn parse_vless_config_extracts_main_and_relay() {
        let parsed = json!({
            "containers": [{
                "container": "amnezia-xray",
                "xray": { "last_config": json!({
                    "inbounds": [],
                    "outbounds": [
                        {
                            "protocol": "vless", "tag": "proxy",
                            "settings": { "vnext": [{ "address": "89.105.210.226", "port": 443, "users": [{ "id": "u-main", "encryption": "none", "flow": "xtls-rprx-vision" }] }] },
                            "streamSettings": {
                                "network": "tcp", "security": "reality",
                                "realitySettings": { "fingerprint": "firefox", "serverName": "", "publicKey": "PK-main", "shortId": "", "spiderX": "" },
                                "sockopt": { "dialerProxy": "proxy-relay" }
                            }
                        },
                        {
                            "protocol": "vless", "tag": "proxy-relay",
                            "settings": { "vnext": [{ "port": 443, "users": [{ "id": "u-relay", "flow": "", "encryption": "none" }], "address": "93.93.101.40" }] },
                            "streamSettings": {
                                "network": "xhttp", "security": "reality",
                                "xhttpSettings": { "xmux": { "maxConnections": 4 } },
                                "realitySettings": { "shortId": "", "publicKey": "PK-relay", "serverName": "", "fingerprint": "qq" }
                            }
                        },
                        { "tag": "dns-out", "protocol": "dns" }
                    ]
                }).to_string() }
            }],
            "api_config": { "public_key": { "expires_at": "2026-12-18 13:53:10.151552+00:00" } }
        });
        let cc = parse_vless_config(&parsed).expect("parse vless");
        assert_eq!(cc["hostName"], "89.105.210.226");
        assert_eq!(cc["port"], 443);
        assert_eq!(cc["uuid"], "u-main");
        assert_eq!(cc["flow"], "xtls-rprx-vision");
        assert_eq!(cc["network"], "tcp");
        assert_eq!(cc["reality_public_key"], "PK-main");
        assert_eq!(cc["dialer_proxy"], "proxy-relay");
        assert_eq!(cc["relay"]["hostName"], "93.93.101.40");
        assert_eq!(cc["relay"]["uuid"], "u-relay");
        assert_eq!(cc["relay"]["network"], "xhttp");
        assert_eq!(cc["relay"]["reality_public_key"], "PK-relay");
        assert_eq!(cc["relay"]["xmux_max_connections"], 4);
    }

    #[test]
    fn parse_vless_config_requires_a_vless_outbound() {
        let parsed = json!({
            "containers": [{
                "xray": { "last_config": json!({
                    "outbounds": [
                        { "tag": "dns-out", "protocol": "dns" }
                    ]
                }).to_string() }
            }]
        });
        let err = parse_vless_config(&parsed).expect_err("no vless outbound");
        assert!(err.contains("основная"), "unexpected error: {err}");
    }

    #[test]
    fn parse_vless_config_single_hop_without_relay() {
        let parsed = json!({
            "containers": [{
                "xray": { "last_config": json!({
                    "outbounds": [
                        {
                            "protocol": "vless", "tag": "proxy",
                            "settings": { "vnext": [{ "address": "5.6.7.8", "port": 443, "users": [{ "id": "u1" }] }] },
                            "streamSettings": { "network": "tcp", "security": "reality", "realitySettings": { "publicKey": "pk" } }
                        }
                    ]
                }).to_string() }
            }]
        });
        let cc = parse_vless_config(&parsed).expect("parse single hop");
        assert_eq!(cc["hostName"], "5.6.7.8");
        assert!(cc.get("relay").map(|r| r.is_null()).unwrap_or(true));
        let yaml = build_vless_yaml(&cc);
        assert!(!yaml.contains(RELAY_NODE_NAME), "relay node must be absent: {yaml}");
        assert!(yaml.contains(&format!("- name: {NODE_NAME}")), "{yaml}");
    }

    #[test]
    fn build_vless_yaml_emits_only_main_with_dialer_proxy() {
        let cc = json!({
            "protocol": "vless",
            "hostName": "89.105.210.226", "port": 443,
            "uuid": "u-main", "flow": "xtls-rprx-vision",
            "network": "tcp", "security": "reality",
            "fingerprint": "firefox", "reality_public_key": "PK-main",
            "dialer_proxy": "proxy-relay",
            "relay": {
                "hostName": "93.93.101.40", "port": 443,
                "uuid": "u-relay", "network": "xhttp",
                "fingerprint": "qq", "reality_public_key": "PK-relay",
                "xmux_max_connections": 4
            },
            "expires_at": "2026-12-18 13:53:10.151552+00:00"
        });
        let yaml = build_vless_yaml(&cc);
        assert!(
            !yaml.contains(&format!("- name: {RELAY_NODE_NAME}")),
            "relay must not be a node in provider yaml: {yaml}"
        );
        assert!(yaml.contains(&format!("- name: {NODE_NAME}")), "{yaml}");
        assert!(yaml.contains(&format!("dialer-proxy: {RELAY_NODE_NAME}")), "{yaml}");
        assert!(yaml.contains("flow: xtls-rprx-vision"), "{yaml}");
        assert!(yaml.contains("public-key: PK-main"), "{yaml}");
        assert!(!yaml.contains("public-key: PK-relay"), "{yaml}");
        assert!(yaml.contains("# expires-at: 2026-12-18"), "{yaml}");
        let block = relay_block_yaml(&cc).expect("relay block");
        assert!(block.contains(&format!("  - name: {RELAY_NODE_NAME}")), "{block}");
        assert!(block.contains("server: 93.93.101.40"), "{block}");
        assert!(block.contains("network: xhttp"), "{block}");
        assert!(block.contains("max-connections: 4"), "{block}");
        assert!(block.contains("public-key: PK-relay"), "{block}");
        assert!(!block.contains("dialer-proxy"), "{block}");
    }

    #[test]
    fn sync_relay_block_inserts_replaces_and_removes() {
        let block = Some("  - name: Amnezia Relay\n    type: vless\n    server: 1.1.1.1\n".to_string());
        let src = "mixed-port: 1080\nproxies:\n  - name: A\n    type: http\n    server: 2.2.2.2\n    port: 1\nproxy-groups:\n  - name: PROXY\n";
        let inserted = sync_relay_block_in_text(src, block.as_deref()).expect("insert");
        assert!(inserted.contains("  - name: Amnezia Relay"), "{inserted}");
        assert!(inserted.contains("  - name: A"), "{inserted}");
        let replaced = sync_relay_block_in_text(
            &inserted,
            Some("  - name: Amnezia Relay\n    type: vless\n    server: 3.3.3.3\n"),
        )
        .expect("replace");
        assert!(replaced.contains("server: 3.3.3.3"), "{replaced}");
        assert!(!replaced.contains("server: 1.1.1.1"), "{replaced}");
        assert_eq!(replaced.matches("Amnezia Relay").count(), 1);
        let removed = sync_relay_block_in_text(&replaced, None).expect("remove");
        assert!(!removed.contains("Amnezia Relay"), "{removed}");
        assert!(removed.contains("  - name: A"), "{removed}");
        let unchanged = sync_relay_block_in_text(&removed, None);
        assert!(unchanged.is_none(), "no change must return None");
    }

    #[test]
    fn is_amnezia_node_matches_current_and_legacy_names() {
        assert!(is_amnezia_node(Some("Amnezia Premium")));
        assert!(is_amnezia_node(Some("amnezia")));
        assert!(!is_amnezia_node(Some("AWG_Premium_FI")));
        assert!(!is_amnezia_node(None));
    }

    #[test]
    fn body_has_delay_only_for_successful_probes() {
        assert!(body_has_delay("{\"delay\":65}\n"));
        assert!(body_has_delay("{\"delay\":0}"));
        assert!(!body_has_delay(""));
        assert!(!body_has_delay("{\"message\":\"Resource not found\"}"));
    }

    #[test]
    fn validate_provider_yaml_catches_empty_port() {
        let good = "proxies:\n  - name: amnezia\n    server: 1.2.3.4\n    port: 51820\n";
        assert!(validate_provider_yaml(good).is_ok());
        let bad_port = "proxies:\n  - name: amnezia\n    server: 1.2.3.4\n    port: \n";
        assert!(validate_provider_yaml(bad_port).is_err());
        let bad_host = "proxies:\n  - name: amnezia\n    server: \n    port: 51820\n";
        assert!(validate_provider_yaml(bad_host).is_err());
    }

    #[test]
    fn validate_config_injection_accepts_proper_use() {
        let good = "proxy-providers:\n  amnezia:\n    type: file\nproxy-groups:\n  - name: PROXY\n    type: select\n    proxies:\n      - A\n    use:\n      - amnezia\n";
        assert!(validate_config_injection(good).is_ok());
        let good_premium = "proxy-providers:\n  Amnezia-Premium:\n    type: file\n    path: ./profiles/amnezia.yaml\nproxy-groups:\n  - name: PROXY\n    type: select\n    proxies:\n      - A\n    use:\n      - Amnezia-Premium\n";
        assert!(validate_config_injection(good_premium).is_ok());
        let no_amnezia = "proxy-providers:\n  amnezia:\n    type: file\nproxy-groups:\n  - name: PROXY\n    type: select\n    use:\n      - other\n";
        assert!(validate_config_injection(no_amnezia).is_err());
        let broken = "proxy-providers:\n  amnezia:\n    type: file\nproxy-groups:\n  - name: PROXY\n  bad: [\n";
        assert!(validate_config_injection(broken).is_err());
    }

    #[test]
    fn build_provider_yaml_renders_numeric_port() {
        let cc = json!({
            "hostName": "93.93.99.232",
            "port": 3347,
            "client_ip": "100.113.238.81",
            "client_priv_key": "AAA=",
            "server_pub_key": "BBB=",
            "psk_key": "CCC=",
            "mtu": "1280",
            "persistent_keep_alive": "30",
            "Jc": "4", "Jmin": "10", "Jmax": "80",
            "S1": "216", "S2": "152", "S3": "1261", "S4": "12",
            "H1": "1", "H2": "2", "H3": "3", "H4": "4",
            "I1": "<b 0x40>", "I2": "<b 0x40><r 9>",
            "HeaderProtectionKey": "YYY=",
            "ContentPaddingAddition": "10-100",
            "RekeyAfterTime": "100-120",
            "RekeyTimeout": "3-8",
            "RejectAfterTime": "150-180",
            "KeepaliveTimeout": "7-13",
            "MaxHandshakeAttempts": "15-20",
        });
        let y = build_provider_yaml(&cc);
        assert!(y.contains("name: Amnezia Premium\n"));
        assert!(y.contains("server: 93.93.99.232\n"));
        assert!(y.contains("port: 3347\n"));
        assert!(y.contains("ip: 100.113.238.81/32\n"));
        assert!(y.contains("i1: \"<b 0x40>\"\n"));
        assert!(validate_provider_yaml(&y).is_ok());
    }

    #[test]
    fn injection_into_group_without_use_stays_valid() {
        let src = "proxy-providers:\n  # amnezia:\n  #   type: file\nproxies:\n  - name: A\nproxy-groups:\n  - name: PROXY\n    type: select\n    proxies:\n      - A\n    url: http://www.gstatic.com/generate_204\n    interval: 300\n    # use:\n    # - amnezia\ngeox-url:\n  geosite: x\n";
        let mut out: Vec<String> = src.lines().map(|l| l.to_string()).collect();
        let idx = out
            .iter()
            .position(|l| l.trim() == "- name: PROXY" || l.trim() == "name: PROXY")
            .unwrap();
        let group_indent = indent_of(&out[idx]);
        let field_indent = group_indent + 2;
        out.insert(idx + 1, format!("{}use:", " ".repeat(field_indent)));
        out.insert(idx + 2, format!("{}- {PROVIDER_NAME}", " ".repeat(field_indent + 2)));
        let rendered = out.join("\n") + "\n";
        let docs = yaml_rust2::YamlLoader::load_from_str(&rendered).expect("must parse");
        let doc = &docs[0];
        let groups = doc["proxy-groups"].as_vec().unwrap();
        let g = groups.iter().find(|g| g["name"].as_str() == Some("PROXY")).unwrap();
        let uses = g["use"].as_vec().unwrap();
        assert!(uses.iter().any(|u| u.as_str() == Some(PROVIDER_NAME)));
        assert!(g["proxies"].as_vec().is_some());
        assert_eq!(g["interval"].as_i64(), Some(300));
    }

    #[test]
    fn should_bypass_proxy_matches_libagw_rules() {
        use TransportKind::*;
        assert!(should_bypass_proxy(Ok, b"blocked page", false));
        assert!(should_bypass_proxy(Timeout, b"{}", true));
        assert!(should_bypass_proxy(ConnError, b"{}", true));
        assert!(should_bypass_proxy(Ok, br#"{"message":"<html>block</html>"}"#, true));
        assert!(should_bypass_proxy(Ok, br#"{"http_status":404,"message":"x"}"#, true));
        assert!(!should_bypass_proxy(
            Ok,
            br#"{"http_status":404,"message":"Account not found."}"#,
            true
        ));
        assert!(should_bypass_proxy(Ok, br#"{"http_status":501,"message":"x"}"#, true));
        assert!(!should_bypass_proxy(
            Ok,
            br#"{"http_status":501,"message":"client version update is required"}"#,
            true
        ));
        assert!(!should_bypass_proxy(Ok, br#"{"http_status":409,"message":"x"}"#, true));
        assert!(!should_bypass_proxy(Ok, br#"{"http_status":408,"message":"x"}"#, true));
        assert!(!should_bypass_proxy(Ok, br#"{"http_status":402,"message":"x"}"#, true));
        assert!(should_bypass_proxy(Ok, br#"{"http_status":422,"message":"x"}"#, true));
        assert!(!should_bypass_proxy(
            Ok,
            br#"{"http_status":422,"message":"Failed to retrieve subscription information. Is it activated?"}"#,
            true
        ));
        assert!(!should_bypass_proxy(Ok, b"", true));
    }

    #[test]
    fn storage_token_uses_base64url_of_endpoints_key() {
        let token = B64URL.encode(b"endpoints-amnezia-premium-ru");
        assert_eq!(token, "ZW5kcG9pbnRzLWFtbmV6aWEtcHJlbWl1bS1ydQ");
        let urls = build_storage_urls("amnezia-premium", "ru");
        let with_token = urls.iter().filter(|u| u.contains(&token));
        assert_eq!(with_token.count(), 7, "4 primary + 3 fallback token URLs");
        let bare = urls.iter().filter(|u| u.ends_with("endpoints.json"));
        assert_eq!(bare.count(), 7);
        assert_eq!(urls.len(), 14);
    }

    #[test]
    fn decode_proxy_list_reads_real_fixture() {
        let body = include_str!("../tests/proxy_list_fixture.b64")
            .trim()
            .as_bytes()
            .to_vec();
        let list = decode_proxy_list(&body).expect("fixture must decode");
        assert!(list.len() >= 2);
        assert!(list.iter().all(|u| u.starts_with("http")));
    }
}
