//! Утилита «Импорт Amnezia Premium»: подписка `vpn://` → per-country AWG-конфиги из gateway.
//!
//! Формат подписки (amnezia-vpn/amnezia-client, `apiUtils::getPremiumV2VpnKey`):
//! `vpn://` + base64url( `0x000000ff` (AMNEZIA_CONFIG_SIGNATURE) + zlib(JSON) ).
//! В JSON — только API-ключ; серверы по странам отдаёт gateway.
//!
//! Протокол gateway (amnezia-vpn/libagw, `gateway/envelope.go`):
//! POST `{endpoint}v1/config` c телом
//! `{"key_payload": b64(RSA-PKCS1v15(pub, {"aes_key","aes_iv","aes_salt"})),
//!   "api_payload": b64(AES-256-CBC-PKCS7(payload_json))}`;
//! ответ — сырой AES-256-CBC-шифртекст (тот же ключ, iv[:16]), после дешифрования JSON.
//!
//! Failover (libagw `client.go`/`storage.go`): при недоступности прямого адреса
//! клиент тянет список relay-прокси из публичных storage-файлов
//! `endpoints.json` (base64 → AES-256-CBC, ключ = sha512(PEM ключа gateway))
//! и шлёт запрос через relay (relay — reverse-proxy gateway'а).
//!
//! Число запросов к API сводится к минимуму: защита Amnezia Premium реагирует
//! на частые запросы (аккаунт уходит в trial). Поэтому: последняя рабочая
//! base и список relay кэшируются на уровне процесса (24ч), прямой gateway
//! не ретраится 30 минут после срыва, а relay предварительно не проверяются
//! по lmbd-health — запрос идёт в relay напрямую (мёртвый relay просто не
//! ответит). В устойчивом режиме один «Получить страны» = ровно N POST
//! `v1/config` по числу стран, без лишних обращений.

use crate::types::AppState;
use aes::Aes256;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use base64::Engine;
use cbc::cipher::block_padding::Pkcs7;
use cbc::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use curve25519_dalek::edwards::EdwardsPoint;
use flate2::read::ZlibDecoder;
use rand::RngCore;
use rsa::RsaPublicKey;
use rsa::pkcs1v15::Pkcs1v15Encrypt;
use rsa::pkcs8::DecodePublicKey;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
use std::io::Read;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Версия клиента, которую gateway считает актуальной (gateway отдаёт
/// «client version update is required» для слишком старых; проверял
/// 5.1.1.10 — актуальная версия amnezia-client).
const CLIENT_APP_VERSION: &str = "5.1.1.10";

const GATEWAY_ENDPOINT: &str = "http://gw.amnezia.org:80/";
const GATEWAY_TIMEOUT: Duration = Duration::from_secs(15);
const RELAY_TIMEOUT: Duration = Duration::from_secs(15);
const VPN_MAGIC: [u8; 4] = [0x00, 0x00, 0x00, 0xff];
const PRIVATE_KEY_PLACEHOLDER: &str = "$WIREGUARD_CLIENT_PRIVATE_KEY";

/// Storage-базы, из которых gateway failover тянет список relay-прокси
/// (libagw `buildStorageURLs`; константы сборки amnezia-client:
/// `PROD_S3_ENDPOINT` / `FALLBACK_S3_ENDPOINT`).
const PROXY_LIST_BASES_PRIMARY: &[&str] = &[
    "https://s3.eu-north-1.amazonaws.com/amnezia/",
    "https://storage.googleapis.com/lambda-list/",
    "https://amnzstrg01.blob.core.windows.net/lambda-list/",
    "https://objectstorage.eu-zurich-1.oraclecloud.com/n/zrhfyaq6qxvh/b/lambda-list/o/",
];
const PROXY_LIST_BASES_FALLBACK: &[&str] = &[
    "https://storage.mwsapis.ru/lambda-list/",
    "https://s3.cloudruserapi.net/lambda-list/",
    "https://188.225.57.22/lambda-list/",
];

/// RSA-публичный ключ prod-gateway (из бинаря amnezia-client;
/// `PROD_AGW_PUBLIC_KEY_B64` — CI-константа сборки приложения).
const GATEWAY_PUBLIC_KEY_PEM_B64: &str = "LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQ0lqQU5CZ2txaGtpRzl3MEJBUUVGQUFPQ0FnOEFNSUlDQ2dLQ0FnRUFqNW14bC80REwzU2s4OW50eHM1RwpYM0phd0dRV0lvcTZydk5rT3pOR3VOZ2VkTlMyK3BpNmhabDNJemwxSW85b200S2lVbE1UNm1nTE8xaFRyOXErCnM3Q1lobHZyb0ZBN0VydWNGKzlMKzdGQ3QwSWdpMGtJSy9SMi92eGQvMkhhVXJvcm4vYVN2dnV0a1l3YmZ4cVcKU3d0ekUrUnVCZURXR3ZFdDkzN09XMG9xWU9OUFl2OUU0VDU2RHovRVo2djJ0OGVqQW5LTGJHRC9Hb2NNbWlwSwo3ZXRGU2lTTUFCMlJtYXp0cVRxNE5sZUJlcGZPODBYcFlsVzlwQ1NYdUhjRTh3eEhjemt6eHNieU1BTXNHL0szCnZVUVk2cVB0b2hxcXpTU0J3YS84dTJwdE5IQmVvcjdsN0RkWVhlUi9OcWNjNHo5MlZVa1o1bE9WUjRldmtTNVYKL3dRcXA1dG5PSkVqM05qVWhFaFhGb05FYXBiWmQxYmg2aVFvVWs3akMxVGR2S0ovblBLR1pBc0hScHIwck5LegpmeC9OL09vNmxyMnloLytwczZWeFRrYlBtQjZFODVXT08zVXZqSW1aVVkwWFFkQmpXbGUvNGlKTGRFQzc3TnIwCmpYaGRnZXlwdWN5NmprQjZpQkhNZVZNbHJOTUVWN1V4b0JSL2NDTng1NXp1LzhzbWw1QnlpRHZDRFQ3c1JvbU4KTmdWdDVTL0ZhVmpZdXpGVWlmSjEyVG9DaFhGZ0VTS0ZtdXNvN1dsdUVhV3ZNSUdSRWRyTXJLUUtIZllMT3pXRgoyQjVaSkRxdzRvMDNmVTRKLzZydzYxTTFiK3JqVnBYTWpQbnpjMkErUmdjalR2WHY5NTVnZlprd2U0bHQ1d2svCjNqOHpNVm8zK3pMck1UQWFFZUlVTTBVQ0F3RUFBUT09Ci0tLS0tRU5EIFBVQkxJQyBLRVktLS0tLQ==";

/// Список relay действует 24ч: storage-файлы меняются редко, а повторный
/// запрос на каждый клик только добавляет нагрузку.
const RELAYS_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// Прямой gateway после срыва не ретраится 30 минут.
const DIRECT_RETRY_AFTER: Duration = Duration::from_secs(30 * 60);

/// Последняя успешная base (прямой gateway или relay). Живёт на уровне
/// процесса: следующий клик начинает с неё, без failover-обхода.
fn working_base() -> &'static Mutex<Option<String>> {
    static M: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(None))
}

/// Список relay из storage, закэшированный на RELAYS_TTL.
type RelayCache = (Vec<String>, Instant);

fn relays_cache() -> &'static Mutex<Option<RelayCache>> {
    static M: OnceLock<Mutex<Option<RelayCache>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(None))
}

/// Момент последнего срыва прямого gateway (пока не пройдёт DIRECT_RETRY_AFTER).
fn direct_failed_at() -> &'static Mutex<Option<Instant>> {
    static M: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(None))
}

/// Исход запроса envelope к одному адресу.
enum GatewayOutcome {
    /// Адрес ответил штатно.
    Ok(Value),
    /// Gateway ответил ошибкой API (409-лимит, 401 и т.п.) — failover бессмыслен.
    Api(FetchError),
    /// Gateway требует captcha (анти-абьюз; amnezia-client `fillCaptchaInfoFromResponse`):
    /// тело несёт captcha_id + captcha_image + hint, запрос повторяется с решением.
    Captcha { id: String, image: String, hint: String },
    /// Адрес не отвечал или ответ не расшифровался — пробуем следующий.
    Unreachable(FetchError),
}

type FetchError = (StatusCode, Json<Value>);

#[derive(Deserialize)]
pub struct ListAmneziaPremium {
    pub(crate) vpn_key: String,
    /// Captcha-флоу (amnezia-client): id вызова + решение пользователя
    /// (повторный запрос после captcha-ответа gateway).
    #[serde(default)]
    pub(crate) captcha_id: Option<String>,
    #[serde(default)]
    pub(crate) captcha_solution: Option<String>,
}

#[derive(Deserialize)]
pub struct ConfigAmneziaPremium {
    pub(crate) vpn_key: String,
    pub(crate) country_code: String,
    #[serde(default)]
    pub(crate) captcha_id: Option<String>,
    #[serde(default)]
    pub(crate) captcha_solution: Option<String>,
}

#[derive(Deserialize)]
struct VpnKeyApiConfig {
    #[serde(rename = "service_type")]
    pub service_type: String,
    #[serde(rename = "service_protocol")]
    pub service_protocol: String,
    #[serde(rename = "user_country_code")]
    pub user_country_code: String,
}

#[derive(Deserialize)]
struct VpnKeyAuthData {
    #[serde(rename = "api_key")]
    pub api_key: String,
}

#[derive(Deserialize)]
struct VpnKey {
    name: String,
    #[serde(rename = "api_config")]
    api_config: VpnKeyApiConfig,
    #[serde(rename = "auth_data")]
    auth_data: VpnKeyAuthData,
}

fn error(message: &str) -> FetchError {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": message })))
}

/// Captcha-вызов уходит фронтенду как есть: HTTP 200, статус — в теле
/// (панель открывает диалог с картинкой и повторяет запрос с решением).
fn captcha_error(id: String, image: String, hint: String) -> FetchError {
    (
        StatusCode::OK,
        Json(json!({
            "error": "captcha_required",
            "captcha": { "id": id, "image": image, "hint": hint },
        })),
    )
}

/// Декодит base64url-блок подписки: magic + zlib(JSON).
fn decode_vpn_payload(payload: &str) -> Result<Value, FetchError> {
    let mut b64 = payload.trim().to_string();
    while b64.len() % 4 != 0 {
        b64.push('=');
    }
    let data = base64::engine::general_purpose::URL_SAFE
        .decode(&b64)
        .map_err(|_| error("Некорректная base64url-строка в подписке"))?;
    if data.len() < 4 || data[..4] != VPN_MAGIC {
        return Err(error("Файл не похож на подписку Amnezia Premium (нет сигнатуры)"));
    }
    let mut decoder = ZlibDecoder::new(&data[4..]);
    let mut json_bytes = Vec::new();
    decoder
        .read_to_end(&mut json_bytes)
        .map_err(|_| error("Не удалось распаковать данные подписки (zlib)"))?;
    serde_json::from_slice(&json_bytes).map_err(|_| error("Некорректный JSON в подписке"))
}

/// `vpn://<base64url>` → JSON подписки.
fn decode_vpn_key(uri: &str) -> Result<VpnKey, FetchError> {
    let payload = uri
        .trim()
        .strip_prefix("vpn://")
        .ok_or_else(|| error("Ожидается ссылка вида vpn://…"))?;
    let value = decode_vpn_payload(payload)?;
    let vpn_key: VpnKey = serde_json::from_value(value)
        .map_err(|_| error("В подписке отсутствуют обязательные поля (api_config/auth_data)"))?;
    if vpn_key.api_config.service_protocol != "awg" {
        return Err(error(&format!(
            "Протокол «{}» не поддерживается, ожидается awg",
            vpn_key.api_config.service_protocol
        )));
    }
    Ok(vpn_key)
}

/// WireGuard-пара: приватный скаляр (clamped) и публичный ключ (basepoint-множение).
fn gen_wg_keypair() -> Result<(String, String), FetchError> {
    let mut secret = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut secret);
    secret[0] &= 248;
    secret[31] &= 127;
    secret[31] |= 64;
    let public = EdwardsPoint::mul_base_clamped(secret).to_montgomery();
    Ok((
        base64::engine::general_purpose::STANDARD.encode(secret),
        base64::engine::general_purpose::STANDARD.encode(public.0),
    ))
}

/// PEM prod-ключа gateway (б64-константа → строка).
fn gateway_pem() -> Result<String, FetchError> {
    String::from_utf8(
        base64::engine::general_purpose::STANDARD
            .decode(GATEWAY_PUBLIC_KEY_PEM_B64)
            .map_err(|_| error("Некорректный встроенный ключ gateway (base64)"))?,
    )
    .map_err(|_| error("Некорректный встроенный ключ gateway (UTF-8)"))
}

/// Ключ/iv для шифра списка relay-прокси: первые 48 байт sha512 от PEM-строки
/// gateway (libagw `deriveProxyListKeyIV`).
fn proxy_list_key_iv() -> ([u8; 32], [u8; 16]) {
    let pem = gateway_pem().expect("встроенный ключ gateway валиден");
    let hash: [u8; 64] = Sha512::digest(pem.as_bytes()).into();
    let mut key = [0u8; 32];
    let mut iv = [0u8; 16];
    key.copy_from_slice(&hash[..32]);
    iv.copy_from_slice(&hash[32..48]);
    (key, iv)
}

/// Тело `endpoints.json` из storage: base64 → AES-256-CBC-PKCS7 → JSON-массив URL.
fn decode_proxy_list(body: &str) -> Option<Vec<String>> {
    let ct = base64::engine::general_purpose::STANDARD.decode(body.trim()).ok()?;
    let (key, iv) = proxy_list_key_iv();
    let pt = cbc::Decryptor::<Aes256>::new(&key.into(), &iv.into())
        .decrypt_padded_vec_mut::<Pkcs7>(&ct)
        .ok()?;
    serde_json::from_slice(&pt).ok()
}

/// Список relay-прокси из публичных storage (libagw `buildStorageURLs`):
/// по каждой базе — файл `endpoints-<service>-<country>`, затем `endpoints.json`.
async fn fetch_proxy_list(client: &reqwest::Client, service_type: &str, user_country_code: &str) -> Vec<String> {
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(format!("endpoints-{service_type}-{user_country_code}").as_bytes());
    let groups: [&[&str]; 2] = [PROXY_LIST_BASES_PRIMARY, PROXY_LIST_BASES_FALLBACK];
    for group in groups {
        for want_token in [true, false] {
            for base in group {
                let file = if want_token {
                    format!("{token}.json")
                } else {
                    "endpoints.json".to_string()
                };
                let url = format!("{base}{file}");
                let Ok(resp) = client.get(&url).timeout(Duration::from_secs(8)).send().await else {
                    continue;
                };
                if !resp.status().is_success() {
                    continue;
                }
                let Ok(body) = resp.text().await else {
                    continue;
                };
                if let Some(list) = decode_proxy_list(&body)
                    && !list.is_empty()
                {
                    return list;
                }
            }
        }
    }
    Vec::new()
}

/// Envelope-запрос к gateway (или relay-прокси gateway'а): дешифрованный JSON.
async fn gateway_post(client: &reqwest::Client, base: &str, payload: &Value, timeout: Duration) -> GatewayOutcome {
    let mut key = [0u8; 32];
    let mut iv = [0u8; 32];
    let mut salt = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut key);
    rand::rngs::OsRng.fill_bytes(&mut iv);
    rand::rngs::OsRng.fill_bytes(&mut salt);
    let b64 = base64::engine::general_purpose::STANDARD;

    let keys_json = json!({
        "aes_key": b64.encode(key),
        "aes_iv": b64.encode(iv),
        "aes_salt": b64.encode(salt),
    });
    // Ошибки этой части — локальные (встроенный ключ/шифрование), не зависят
    // от адреса, поэтому — Unreachable.
    let pem = match gateway_pem() {
        Ok(pem) => pem,
        Err(e) => return GatewayOutcome::Unreachable(e),
    };
    let rsa_pub = match RsaPublicKey::from_public_key_pem(&pem) {
        Ok(pubkey) => pubkey,
        Err(_) => return GatewayOutcome::Unreachable(error("Ошибка встроенного ключа gateway")),
    };
    let enc_keys = match rsa_pub.encrypt(
        &mut rand::rngs::OsRng,
        Pkcs1v15Encrypt,
        keys_json.to_string().as_bytes(),
    ) {
        Ok(enc) => enc,
        Err(_) => return GatewayOutcome::Unreachable(error("Ошибка шифрования запроса (RSA)")),
    };

    let pt = payload.to_string().into_bytes();
    let mut iv16 = [0u8; 16];
    iv16.copy_from_slice(&iv[..16]);
    let api_ct = cbc::Encryptor::<Aes256>::new(&key.into(), &iv16.into()).encrypt_padded_vec_mut::<Pkcs7>(&pt);

    let body = json!({
        "key_payload": b64.encode(enc_keys),
        "api_payload": b64.encode(api_ct),
    });

    let resp = match client
        .post(format!("{base}v1/config"))
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .timeout(timeout)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(e) => return GatewayOutcome::Unreachable(error(&format!("Адрес недоступен: {e}"))),
    };
    let http_status = resp.status();
    let raw = match resp.bytes().await {
        Ok(raw) => raw,
        Err(e) => return GatewayOutcome::Unreachable(error(&format!("Ошибка чтения ответа: {e}"))),
    };

    let decrypted = if raw.len() >= 16 && raw.len() % 16 == 0 {
        let mut iv16 = [0u8; 16];
        iv16.copy_from_slice(&iv[..16]);
        cbc::Decryptor::<Aes256>::new(&key.into(), &iv16.into())
            .decrypt_padded_vec_mut::<Pkcs7>(&raw)
            .ok()
    } else {
        None
    };
    let text = match decrypted {
        Some(bytes) => match String::from_utf8(bytes) {
            Ok(text) => text,
            Err(_) => return GatewayOutcome::Unreachable(error("Ответ gateway повреждён")),
        },
        None => String::from_utf8_lossy(&raw).into_owned(),
    };
    let doc = match serde_json::from_str::<Value>(&text) {
        Ok(doc) => doc,
        // Не JSON → адрес не ведёт себя как gateway (чужой ответ, мёртвый relay).
        Err(_) => return GatewayOutcome::Unreachable(error("Адрес не отвечает как gateway")),
    };

    let inner_status = doc
        .get("http_status")
        .and_then(Value::as_u64)
        .unwrap_or(http_status.as_u16() as u64);

    // Captcha-вызов (402 + captcha_id/captcha_image) — независимо от http_status:
    // как в клиенте, считаем captcha-маркеры, а не код.
    if let (Some(id), Some(image)) = (
        doc.get("captcha_id").and_then(Value::as_str),
        doc.get("captcha_image").and_then(Value::as_str),
    ) {
        let hint = doc
            .get("hint")
            .and_then(Value::as_str)
            .unwrap_or("Введите цифры с картинки");
        return GatewayOutcome::Captcha {
            id: id.to_string(),
            image: image.to_string(),
            hint: hint.to_string(),
        };
    }

    if !(200..300).contains(&inner_status) {
        let message = doc.get("message").and_then(Value::as_str).unwrap_or("ошибка gateway");
        // 409 без фраз «лимит устройств»/«trial уже использован»: gateway отказывает
        // перевыпустить конфиг — по текущему конфигу ещё жива сессия (напр. телефон
        // подключён). Маркируем кодом: фронт покажет контекстную подсказку, а не «ошибку».
        let lowered = message.to_ascii_lowercase();
        let conflict = inner_status == 409
            && !lowered.contains("limit of allowable configurations")
            && !lowered.contains("trial subscription already used");
        return GatewayOutcome::Api((
            StatusCode::BAD_GATEWAY,
            Json(if conflict {
                json!({
                    "error": "Гейтвей вернул 409: конфликт конфигураций подписки.",
                    "code": "conflict_409",
                })
            } else {
                json!({ "error": gateway_error_message(inner_status, message) })
            }),
        ));
    }
    GatewayOutcome::Ok(doc)
}

/// Русская подсказка под код/фразу gateway-ошибки (маппинг из amnezia-client
/// `apiUtils::checkApiResponseErrors`); не покрытые коды — оригинальный текст.
fn gateway_error_message(status: u64, message: &str) -> String {
    let lowered = message.to_ascii_lowercase();
    let mapped: Option<&str> = match (status, lowered.as_str()) {
        (429, _) => Some("Слишком много запросов к gateway Amnezia — подождите минуту и попробуйте снова."),
        (422, m) if m.contains("failed to retrieve subscription information. is it activated?") => {
            Some("Подписка неактивна — проверьте, что она активирована (личный кабинет amnezia.org).")
        }
        (409, m) if m.contains("trial subscription already used") => {
            Some("Триальная подписка уже использована — активировать её можно только один раз.")
        }
        (409, m) if m.contains("limit of allowable configurations") => Some(
            "Лимит активных подключений подписки исчерпан — освободите место в разделе устройств личного кабинета Amnezia.",
        ),
        (402, m) if m.contains("invalid_captcha") => Some("Неверное решение капчи — введите цифры ещё раз."),
        (402, _) => Some("Не найдена активная подписка Amnezia Premium."),
        (401, _) => Some("Не удалось авторизоваться в аккаунте Amnezia — попробуйте позже."),
        (404, _) => Some("Подписка не найдена на gateway."),
        (408, _) => Some("Gateway не ответил вовремя — попробуйте позже."),
        (501, _) => Some("Gateway требует более новую версию клиента — попробуйте позже."),
        _ => None,
    };
    mapped.map(str::to_string).unwrap_or_else(|| message.to_string())
}

/// Стабильный device-id (installation_uuid) для gateway: UUIDv5 от MAC
/// физического интерфейса. Один роутер — одно «устройство» подписки.
fn stable_device_id() -> String {
    let mut names: Vec<String> = std::fs::read_dir("/sys/class/net")
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
        .collect();
    names.sort();
    let mut physical = Vec::new();
    let mut other = Vec::new();
    for name in names {
        if name == "lo" {
            continue;
        }
        let is_physical = std::path::Path::new(&format!("/sys/class/net/{name}/device")).is_dir();
        if is_physical {
            physical.push(name);
        } else {
            other.push(name);
        }
    }
    for name in physical.iter().chain(other.iter()) {
        if let Ok(mac) = std::fs::read_to_string(format!("/sys/class/net/{name}/address")) {
            // Формат в /sys — aa:bb:cc:dd:ee:ff, точки-разделители убираем.
            let mac = mac.trim().to_lowercase().replace(':', "");
            if mac.len() == 12 && mac.chars().all(|c| c.is_ascii_hexdigit()) {
                return uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_URL, format!("xkeen-ui/{mac}").as_bytes())
                    .to_string();
            }
        }
    }
    uuid::Uuid::new_v4().to_string()
}

/// Таймаут для base: прямой gateway отвечает быстро (или молчит — короткий
/// таймаут), relay может тянуть дольше.
fn base_timeout(base: &str) -> Duration {
    if base == GATEWAY_ENDPOINT {
        GATEWAY_TIMEOUT.min(Duration::from_secs(8))
    } else {
        RELAY_TIMEOUT
    }
}

/// Клиент gateway с failover (libagw `Client::Post`):
/// 1) последняя рабочая base; 2) прямой gateway; 3) relay-прокси из storage.
struct Agw<'a> {
    client: &'a reqwest::Client,
    service_type: String,
    user_country_code: String,
    working: Option<String>,
    relays: Vec<String>,
    relays_loaded: bool,
}

impl<'a> Agw<'a> {
    fn new(client: &'a reqwest::Client, service_type: String, user_country_code: String) -> Self {
        Self {
            client,
            service_type,
            user_country_code,
            working: None,
            relays: Vec::new(),
            relays_loaded: false,
        }
    }

    /// Базовый адрес, через который прошёл последний успешный запрос
    /// (прямой gateway или relay).
    fn via(&self) -> Option<&str> {
        self.working.as_deref()
    }

    async fn post(&mut self, payload: &Value) -> Result<Value, FetchError> {
        // 1) Последняя рабочая base (кэш на уровне процесса: следующий клик
        //    начинает с неё — ноль лишних обращений в устойчивом режиме).
        //    Guard снимаем до await: MutexGuard не Send и не может жить через точку ожидания.
        let cached_base = working_base().lock().unwrap().clone();
        if let Some(base) = cached_base {
            match gateway_post(self.client, &base, payload, base_timeout(&base)).await {
                GatewayOutcome::Ok(doc) => {
                    self.working = Some(base);
                    return Ok(doc);
                }
                GatewayOutcome::Captcha { id, image, hint } => return Err(captcha_error(id, image, hint)),
                GatewayOutcome::Api(e) => return Err(e),
                GatewayOutcome::Unreachable(_) => *working_base().lock().unwrap() = None,
            }
        }

        // 2) Прямой gateway (пропускаем, если он недавно не отвечал).
        let mut last_err = if direct_failed_at()
            .lock()
            .unwrap()
            .is_some_and(|t| t.elapsed() < DIRECT_RETRY_AFTER)
        {
            error("Прямой gateway временно недоступен")
        } else {
            match gateway_post(self.client, GATEWAY_ENDPOINT, payload, base_timeout(GATEWAY_ENDPOINT)).await {
                GatewayOutcome::Ok(doc) => {
                    *working_base().lock().unwrap() = Some(GATEWAY_ENDPOINT.to_string());
                    self.working = Some(GATEWAY_ENDPOINT.to_string());
                    return Ok(doc);
                }
                GatewayOutcome::Captcha { id, image, hint } => return Err(captcha_error(id, image, hint)),
                GatewayOutcome::Api(e) => return Err(e),
                GatewayOutcome::Unreachable(e) => {
                    *direct_failed_at().lock().unwrap() = Some(Instant::now());
                    e
                }
            }
        };

        // 3) Relay-прокси из storage (список кэшируется на 24ч).
        //    Предварительного lmbd-health-проверки нет: relay — reverse-proxy,
        //    запрос идёт в него напрямую, мёртвый relay просто не ответит.
        if !self.relays_loaded {
            let cached = relays_cache()
                .lock()
                .unwrap()
                .clone()
                .and_then(|(list, fetched_at)| (fetched_at.elapsed() < RELAYS_TTL).then_some(list));
            self.relays = match cached {
                Some(list) => list,
                None => fetch_proxy_list(self.client, &self.service_type, &self.user_country_code).await,
            };
            if !self.relays.is_empty() {
                *relays_cache().lock().unwrap() = Some((self.relays.clone(), Instant::now()));
            }
            self.relays_loaded = true;
        }
        for relay in &self.relays {
            match gateway_post(self.client, relay, payload, RELAY_TIMEOUT).await {
                GatewayOutcome::Ok(doc) => {
                    *working_base().lock().unwrap() = Some(relay.clone());
                    self.working = Some(relay.clone());
                    return Ok(doc);
                }
                GatewayOutcome::Captcha { id, image, hint } => return Err(captcha_error(id, image, hint)),
                GatewayOutcome::Api(e) => return Err(e),
                GatewayOutcome::Unreachable(e) => last_err = e,
            }
        }
        Err(last_err)
    }
}

/// `config`-поле ответа gateway = вложенный vpn-key (`vpn://` + base64url).
fn extract_country_config(doc: &Value) -> Result<Value, FetchError> {
    let raw = doc
        .get("config")
        .and_then(Value::as_str)
        .ok_or_else(|| error("В ответе gateway отсутствует поле config"))?
        .trim();
    let key = raw.strip_prefix("vpn://").unwrap_or(raw);
    let value = decode_vpn_payload(key)?;
    let containers = value.get("containers").and_then(Value::as_array).and_then(|list| {
        list.iter()
            .find(|c| c.get("container").and_then(Value::as_str) == Some("amnezia-awg"))
    });
    let ini = containers
        .and_then(|c| c.get("awg"))
        .and_then(|awg| awg.get("last_config"))
        .and_then(Value::as_str)
        .map(|lc| {
            serde_json::from_str::<Value>(lc)
                .ok()
                .and_then(|j| j.get("config").and_then(Value::as_str).map(str::to_string))
        })
        .ok_or_else(|| error("В ответе gateway отсутствует AWG-конфиг"))?;
    let host = value
        .get("hostName")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| error("В ответе gateway отсутствует hostName"))?;
    Ok(json!({ "host": host, "ini": ini, "api_config": value.get("api_config").cloned().unwrap_or(Value::Null) }))
}

fn country_list(api_config: &Value) -> Vec<(String, String, String, Vec<String>)> {
    api_config
        .get("available_countries")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|c| {
                    let code = c.get("server_country_code")?.as_str()?.to_string();
                    let l10n = c
                        .get("server_country_code_l10n")
                        .and_then(Value::as_str)
                        .unwrap_or(&code)
                        .to_string();
                    let name = c
                        .get("server_country_name")
                        .and_then(Value::as_str)
                        .unwrap_or(&code)
                        .to_string();
                    let protocols: Vec<String> = c
                        .get("available_protocols")
                        .and_then(Value::as_array)
                        .map(|p| p.iter().filter_map(Value::as_str).map(str::to_string).collect())
                        .unwrap_or_default();
                    Some((code, l10n, name, protocols))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Тело запроса gateway: данные подписки + свежий WG-публичный ключ;
/// `server_country` задаёт страну (None = страна по умолчанию),
/// `captcha` — id вызова + решение (повторный запрос после captcha-ответа).
fn base_payload(
    vpn_key: &VpnKey, device_id: &str, pub_key: &str, server_country: Option<&str>, captcha: Option<(&str, &str)>,
) -> Value {
    let mut payload = json!({
        "os_version": "linux",
        "app_version": CLIENT_APP_VERSION,
        "cli_name": "XKeen-UI",
        "app_language": "ru",
        "installation_uuid": device_id,
        "user_country_code": vpn_key.api_config.user_country_code,
        "service_type": vpn_key.api_config.service_type,
        "service_protocol": "awg",
        "public_key": pub_key,
        "auth_data": { "api_key": vpn_key.auth_data.api_key },
    });
    if let Some(code) = server_country {
        payload["server_country_code"] = json!(code);
    }
    if let Some((id, solution)) = captcha {
        if !id.is_empty() {
            payload["captcha_id"] = json!(id);
        }
        if !solution.is_empty() {
            payload["captcha_solution"] = json!(solution);
        }
    }
    payload
}

/// Дата окончания подписки из api_config ответа gateway.
fn subscription_end_date(api_config: &Value) -> Option<String> {
    api_config
        .pointer("/subscription/end_date")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Trial-деградация: серверы-заглушки 127.0.0.x в INI.
fn device_warning_for(ini: &str) -> Option<&'static str> {
    let endpoint = ini
        .find("Endpoint = ")
        .and_then(|i| ini[i..].split(['\n', '\r']).next().map(|line| line.trim()));
    parse_endpoint(endpoint)
        .is_some_and(|(host, _)| host.starts_with("127."))
        .then_some(
            "Подписка возвращает тестовые адреса (127.0.0.x) — gateway перевёл её в режим trial. Это состояние действует для всех устройств подписки: сбросить его можно в личном кабинете amnezia.org (раздел «Устройства» — отвязать лишние) или через саппорт Amnezia.",
        )
}

/// `POST /api/amnezia-premium/list` — ровно один запрос gateway: список стран
/// (только AWG) + дата окончания подписки. Конфиги (INI) стран не запрашиваются —
/// это задача эндпоинта `config`.
pub async fn list(
    State(state): State<AppState>, Json(input): Json<ListAmneziaPremium>,
) -> Result<Json<Value>, FetchError> {
    let vpn_key = decode_vpn_key(&input.vpn_key)?;
    let (_, pub_key) = gen_wg_keypair()?;
    let device_id = stable_device_id();
    let captcha = (
        input.captcha_id.as_deref().unwrap_or(""),
        input.captcha_solution.as_deref().unwrap_or(""),
    );

    let mut agw = Agw::new(
        &state.http_client,
        vpn_key.api_config.service_type.clone(),
        vpn_key.api_config.user_country_code.clone(),
    );
    let doc = agw
        .post(&base_payload(&vpn_key, &device_id, &pub_key, None, Some(captcha)))
        .await?;
    let first_config = extract_country_config(&doc)?;
    let api_config = first_config.get("api_config").cloned().unwrap_or(Value::Null);
    let end_date = subscription_end_date(&api_config);
    let default_code = api_config
        .get("server_country_code")
        .and_then(Value::as_str)
        .map(str::to_string);

    let countries = country_list(&api_config)
        .into_iter()
        .filter(|(_, _, _, protocols)| protocols.is_empty() || protocols.iter().any(|p| p == "awg"))
        .map(|(code, l10n, name, protocols)| {
            json!({
                "code": code,
                "l10n": l10n,
                "name": name,
                "protocols": protocols,
                "is_default": default_code.as_deref() == Some(code.as_str()),
            })
        })
        .collect::<Vec<_>>();

    if countries.is_empty() {
        return Err(error("Gateway не вернул ни одной доступной страны для AWG"));
    }

    let device_warning = first_config
        .get("ini")
        .and_then(Value::as_str)
        .and_then(device_warning_for);

    Ok(Json(json!({
        "name": vpn_key.name,
        "end_date": end_date,
        "via": agw.via().map(str::to_string),
        "device_warning": device_warning,
        "countries": countries,
    })))
}

/// `POST /api/amnezia-premium/config` — ровно один запрос gateway: INI
/// (wireguard) для указанной страны со свежесгенерированной WG-парой.
pub async fn config(
    State(state): State<AppState>, Json(input): Json<ConfigAmneziaPremium>,
) -> Result<Json<Value>, FetchError> {
    let code = input.country_code.trim();
    let vpn_key = decode_vpn_key(&input.vpn_key)?;
    let (priv_key, pub_key) = gen_wg_keypair()?;
    let device_id = stable_device_id();
    let captcha = (
        input.captcha_id.as_deref().unwrap_or(""),
        input.captcha_solution.as_deref().unwrap_or(""),
    );

    let mut agw = Agw::new(
        &state.http_client,
        vpn_key.api_config.service_type.clone(),
        vpn_key.api_config.user_country_code.clone(),
    );
    let doc = agw
        .post(&base_payload(&vpn_key, &device_id, &pub_key, Some(code), Some(captcha)))
        .await?;
    let cfg = extract_country_config(&doc)?;
    let mut ini = cfg.get("ini").and_then(Value::as_str).unwrap_or("").to_string();
    ini = ini.replace(PRIVATE_KEY_PLACEHOLDER, &priv_key);
    let (host, port) = parse_endpoint(
        ini.find("Endpoint = ")
            .and_then(|i| ini[i..].split(['\n', '\r']).next().map(|line| line.trim())),
    )
    .ok_or_else(|| error("В AWG-конфиге отсутствует Endpoint"))?;

    let api_config = cfg.get("api_config").cloned().unwrap_or(Value::Null);
    let end_date = subscription_end_date(&api_config);
    let (l10n, name, protocols) = country_list(&api_config)
        .into_iter()
        .find(|(c, _, _, _)| c == code)
        .map(|(_, l10n, name, protocols)| (l10n, name, protocols))
        .unwrap_or_else(|| (code.to_string(), code.to_string(), Vec::new()));

    Ok(Json(json!({
        "name": vpn_key.name,
        "end_date": end_date,
        "via": agw.via().map(str::to_string),
        "device_warning": device_warning_for(&ini),
        "country": {
            "code": code,
            "l10n": l10n,
            "name": name,
            "protocols": protocols,
            "host": host,
            "port": port,
            "ini": ini,
        },
    })))
}

// ---------- Локальный кэш списка стран (файл на устройстве) ----------
// После первого успешного запроса список хранится в файле на устройстве:
// панель открывается без обращения к gateway (защита Amnezia чувствительна
// к частоте POST), кэш работает из любого браузера и переживает перезагрузку
// устройства. Обновление списка — явное действие, кэш при этом перезаписывается.

fn list_cache_path() -> std::path::PathBuf {
    std::path::Path::new(crate::types::XKEEN_CONF_DIR).join("amnezia-premium-list-cache.json")
}

type CacheError = (StatusCode, Json<Value>);

fn cache_error(status: StatusCode, message: &str) -> CacheError {
    (status, Json(json!({ "error": message })))
}

/// `GET /api/amnezia-premium/list-cache` — кэшированный на устройстве список стран.
/// 404 — кэш пуст (ещё не было ни одного успешного запроса gateway).
pub async fn list_cache_get() -> Result<Json<Value>, CacheError> {
    let raw = tokio::fs::read_to_string(list_cache_path())
        .await
        .map_err(|_| cache_error(StatusCode::NOT_FOUND, "Кэш списка стран пуст"))?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|_| cache_error(StatusCode::NOT_FOUND, "Кэш списка стран повреждён"))?;
    Ok(Json(value))
}

/// `PUT /api/amnezia-premium/list-cache` — сохраняет список стран в файл на устройстве.
pub async fn list_cache_put(Json(value): Json<Value>) -> Result<StatusCode, CacheError> {
    let path = list_cache_path();
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| {
            cache_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("Не удалось создать каталог кэша: {e}"),
            )
        })?;
    }
    let text = serde_json::to_string(&value).map_err(|e| {
        cache_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Не удалось сериализовать кэш: {e}"),
        )
    })?;
    tokio::fs::write(&path, text).await.map_err(|e| {
        cache_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Не удалось сохранить кэш списка стран: {e}"),
        )
    })?;
    Ok(StatusCode::NO_CONTENT)
}

/// Строка INI `Endpoint = host:port` → (host, port).
fn parse_endpoint(endpoint: Option<&str>) -> Option<(String, u16)> {
    let mut endpoint = endpoint?.trim();
    if let Some(idx) = endpoint.find('=') {
        endpoint = endpoint[idx + 1..].trim();
    }
    let sep = endpoint.rfind(':')?;
    let host = endpoint[..sep].trim().to_string();
    let port: u16 = endpoint[sep + 1..].trim().parse().ok()?;
    if host.is_empty() {
        return None;
    }
    Some((host, port))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn decode_vpn_key_roundtrip() {
        // Реальная структура подписки (данные обезличены).
        let json = json!({
            "name": "Test Premium",
            "config_version": 2,
            "api_config": {
                "service_type": "amnezia-premium",
                "service_protocol": "awg",
                "user_country_code": "ru"
            },
            "auth_data": { "api_key": "abc.def" }
        });
        let zlibbed = {
            let mut e = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
            e.write_all(json.to_string().as_bytes()).unwrap();
            e.finish().unwrap()
        };
        let mut data = VPN_MAGIC.to_vec();
        data.extend_from_slice(&zlibbed);
        let uri = format!("vpn://{}", base64::engine::general_purpose::URL_SAFE.encode(data));
        let key = decode_vpn_key(&uri).expect("decode");
        assert_eq!(key.name, "Test Premium");
        assert_eq!(key.auth_data.api_key, "abc.def");
    }

    #[test]
    fn endpoint_parsing() {
        assert_eq!(
            parse_endpoint(Some("89.125.45.72:5888")),
            Some(("89.125.45.72".into(), 5888))
        );
        assert_eq!(
            parse_endpoint(Some("Endpoint = 89.125.45.72:5888")),
            Some(("89.125.45.72".into(), 5888))
        );
        assert_eq!(parse_endpoint(None), None);
        assert_eq!(parse_endpoint(Some("no-port")), None);
    }

    #[test]
    fn keypair_is_valid_x25519() {
        let (priv_b64, pub_b64) = gen_wg_keypair().expect("keygen");
        assert_eq!(priv_b64.len(), 44);
        assert_eq!(pub_b64.len(), 44);
        let secret = base64::engine::general_purpose::STANDARD.decode(&priv_b64).unwrap();
        assert_eq!(secret[0] & 7, 0, "clamping: lower 3 bits zero");
        assert_eq!(secret[31] & 128, 0, "clamping: top bit zero");
        assert_eq!(secret[31] & 64, 64, "clamping: cofactor bit set");
    }

    /// Live-проверка envelope + failover против реального gateway.
    /// Ключ подписки — через `AGW_VPN_KEY` (vpn://…):
    /// `AGW_VPN_KEY=vpn://… cargo +nightly test -- --ignored --exact live_gateway_smoke`
    #[tokio::test]
    #[ignore]
    async fn live_gateway_smoke() {
        let vpn_key = std::env::var("AGW_VPN_KEY").expect("AGW_VPN_KEY");
        let decoded = decode_vpn_key(&vpn_key).expect("decode");
        let client = reqwest::Client::new();
        let (_, pub_key) = gen_wg_keypair().expect("keygen");
        let payload = json!({
            "os_version": "linux",
            "app_version": CLIENT_APP_VERSION,
            "cli_name": "XKeen-UI",
            "app_language": "ru",
            "installation_uuid": stable_device_id(),
            "user_country_code": decoded.api_config.user_country_code,
            "service_type": decoded.api_config.service_type,
            "service_protocol": "awg",
            "public_key": pub_key,
            "auth_data": { "api_key": decoded.auth_data.api_key },
        });
        let mut agw = Agw::new(
            &client,
            decoded.api_config.service_type.clone(),
            decoded.api_config.user_country_code.clone(),
        );
        let doc = agw.post(&payload).await.expect("gateway");
        assert_eq!(doc.get("http_status").and_then(Value::as_u64), Some(201));
        let cfg = extract_country_config(&doc).expect("extract country config");
        let host = cfg.get("host").and_then(Value::as_str).expect("host");
        let ini = cfg.get("ini").and_then(Value::as_str).expect("ini");
        assert!(!host.is_empty());
        assert!(ini.contains("[Interface]"));
        assert!(ini.contains("[Peer]"));
        eprintln!("via: {:?} host: {host}", agw.via());
    }

    #[test]
    fn post_futures_are_send() {
        // Регрессия: axum-хендлер требует Send-будущее; MutexGuard не может
        // жить через await (edition 2021: временные в scrutinee if-let живут
        // до конца блока).
        fn assert_send<T: Send>(_: &T) {}
        let client = reqwest::Client::new();
        let payload = json!({});
        assert_send(&gateway_post(
            &client,
            "http://127.0.0.1:1/",
            &payload,
            Duration::from_secs(1),
        ));
        let mut agw = Agw::new(&client, "s".into(), "ru".into());
        assert_send(&agw.post(&payload));
    }

    #[test]
    fn proxy_list_roundtrip() {
        // Шифруем список так, как это делает storage, и проверяем декод.
        let (key, iv) = proxy_list_key_iv();
        let pt = br#"[ "https://relay-a.example/", "https://relay-b.example/" ]"#;
        let ct = cbc::Encryptor::<Aes256>::new(&key.into(), &iv.into()).encrypt_padded_vec_mut::<Pkcs7>(pt);
        let body = base64::engine::general_purpose::STANDARD.encode(&ct);
        let list = decode_proxy_list(&body).expect("decode");
        assert_eq!(list, vec!["https://relay-a.example/", "https://relay-b.example/"]);
        assert!(decode_proxy_list("not-base64!!!").is_none());
    }

    #[test]
    fn proxy_list_key_iv_stable() {
        // sha512(PEM) → key 32B + iv 16B; детерминированно от вложенного ключа.
        let (k1, i1) = proxy_list_key_iv();
        let (k2, i2) = proxy_list_key_iv();
        assert_eq!(k1, k2);
        assert_eq!(i1, i2);
        assert!(!k1.iter().all(|b| *b == 0));
    }
}
