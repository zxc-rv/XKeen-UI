use axum::Json;
use axum::http::StatusCode;
use reqwest::cookie::Jar;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, LOCATION, USER_AGENT};
use reqwest::{RequestBuilder, Url};
use serde::Deserialize;
use serde_json::{Value, json};
#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
use std::collections::VecDeque;
use std::io::Read;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

const MAX_BYTES: usize = 1024 * 1024;
pub(crate) const DEFAULT_USER_AGENT_VALUE: &str = "default";
pub(crate) const DEFAULT_USER_AGENT: &str = concat!("XKeen-UI/v", env!("CARGO_PKG_VERSION"));
type FetchError = (StatusCode, Json<Value>);

#[derive(Deserialize)]
pub struct FetchSubscription {
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) headers: String,
}

fn error(message: &str) -> FetchError {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": message })))
}

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && !ip.is_unspecified()
                && !ip.is_broadcast()
                && a != 0
                && a < 224
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 198 && (18..=19).contains(&b))
                && !(a == 192 && b == 0)
                && !(a == 192 && b == 88 && c == 99)
        }
        IpAddr::V6(ip) => {
            let segments = ip.segments();
            // Only global unicast. Exclude transition and special-purpose prefixes.
            segments[0] & 0xe000 == 0x2000
                && segments[0] != 0x2002
                && !(segments[0] == 0x2001 && (segments[1] < 0x0200 || segments[1] == 0xdb8))
        }
    }
}

struct Downloaded {
    content: String,
    usage: serde_json::Map<String, Value>,
    profile_title: Option<String>,
    support_url: Option<String>,
}

pub async fn fetch(Json(input): Json<FetchSubscription>) -> Result<Json<Value>, FetchError> {
    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    let url = input.url.clone();
    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    let headers = input.headers.clone();
    let response = fetch_subscription(input).await?;
    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    let response = remember_preview(&url, &headers, response).await?;
    Ok(Json(response))
}

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
struct CachedPreview {
    id: String,
    profile: String,
    expires: tokio::time::Instant,
    body: String,
}

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
const MAX_PREVIEW_ENTRIES: usize = 4;
#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
const MAX_PREVIEW_CACHE_BYTES: usize = 4 * 1024 * 1024;
#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
static PREVIEW: tokio::sync::Mutex<VecDeque<CachedPreview>> = tokio::sync::Mutex::const_new(VecDeque::new());

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
async fn remember_preview(url: &str, headers: &str, mut response: Value) -> Result<Value, FetchError> {
    let body = response.to_string();
    if body.len() > 2 * MAX_BYTES {
        return Err(error("Предпросмотр подписки превышает 2 МБ"));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let mut previews = PREVIEW.lock().await;
    let now = tokio::time::Instant::now();
    previews.retain(|preview| preview.expires > now);
    while previews.len() >= MAX_PREVIEW_ENTRIES
        || previews.iter().map(|preview| preview.body.len()).sum::<usize>() + body.len() > MAX_PREVIEW_CACHE_BYTES
    {
        previews.pop_back();
    }
    previews.push_front(CachedPreview {
        id: id.clone(),
        profile: subscription_revision(url, headers, &Value::Null),
        expires: now + Duration::from_secs(300),
        body,
    });
    response["preview_revision"] = json!(id);
    Ok(response)
}

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
pub(crate) async fn load_preview(id: &str, url: &str, headers: &str) -> Result<Value, String> {
    let mut cached = PREVIEW.lock().await;
    let now = tokio::time::Instant::now();
    cached.retain(|preview| preview.expires > now);
    let profile = subscription_revision(url, headers, &Value::Null);
    let preview = cached
        .iter()
        .find(|preview| preview.id == id && preview.profile == profile)
        .ok_or("Предпросмотр устарел. Загрузите подписку снова.")?;
    serde_json::from_str(&preview.body).map_err(|_| "Не удалось прочитать предпросмотр".into())
}

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
pub(crate) async fn prune_previews(used: Option<&str>) {
    let now = tokio::time::Instant::now();
    PREVIEW
        .lock()
        .await
        .retain(|preview| preview.expires > now && used != Some(preview.id.as_str()));
}

#[cfg(any(test, target_arch = "aarch64", target_arch = "mips"))]
fn subscription_revision(url: &str, headers: &str, response: &Value) -> String {
    let canonical = parse_request_headers(headers).ok().map(|headers| {
        let mut values = std::collections::BTreeMap::new();
        for (name, value) in &headers {
            values.insert(name.as_str().to_owned(), value.as_bytes().to_vec());
        }
        values
            .entry("user-agent".into())
            .or_insert_with(|| DEFAULT_USER_AGENT.as_bytes().to_vec());
        values
    });
    let nodes = &response["nodes"];
    let invalid_headers = canonical.is_none().then_some(headers);
    let payload = serde_json::to_vec(&(url.trim(), canonical, invalid_headers, nodes)).unwrap_or_default();
    format!("{:x}", md5::compute(payload))
}

pub(crate) fn parse_request_headers(raw: &str) -> Result<HeaderMap, &'static str> {
    let mut headers = HeaderMap::new();
    if raw.len() > 8192 {
        return Err("Заголовки превышают 8 КБ");
    }
    for line in raw.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let (key, value) = line.split_once(':').ok_or("Формат заголовка: Имя: значение")?;
        let key = HeaderName::from_bytes(key.trim().as_bytes()).map_err(|_| "Некорректное имя заголовка")?;
        if matches!(
            key.as_str(),
            "host"
                | "content-length"
                | "transfer-encoding"
                | "connection"
                | "upgrade"
                | "proxy-authorization"
                | "if-none-match"
                | "if-modified-since"
                | "accept-encoding"
        ) {
            return Err("Этот заголовок нельзя установить вручную");
        }
        let value = value.trim();
        let value = if key == USER_AGENT && value.eq_ignore_ascii_case(DEFAULT_USER_AGENT_VALUE) {
            HeaderValue::from_static(DEFAULT_USER_AGENT)
        } else {
            HeaderValue::from_str(value).map_err(|_| "Некорректное значение заголовка")?
        };
        if key.as_str() == "x-hwid" && headers.get(&key).is_some_and(|previous| previous != value) {
            return Err("Указаны конфликтующие значения x-hwid");
        }
        headers.insert(key, value);
    }
    Ok(headers)
}

pub(crate) async fn fetch_subscription(input: FetchSubscription) -> Result<Value, FetchError> {
    let url = Url::parse(&input.url).map_err(|_| error("Некорректный URL подписки"))?;
    let headers = parse_request_headers(&input.headers).map_err(error)?;
    let Downloaded {
        content,
        usage,
        profile_title,
        support_url,
    } = tokio::time::timeout(Duration::from_secs(20), download(url, headers))
        .await
        .map_err(|_| error("Подписка не ответила вовремя"))??;
    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    {
        let nodes = crate::xray_subscription_generator::parse(content)
            .await
            .map_err(error)?;
        crate::xray_subscription_nodes::validate_provider_tags(&nodes).map_err(error)?;
        Ok(json!({
            "nodes": nodes,
            "usage": usage,
            "managed": true,
            "profile_title": profile_title,
            "support_url": support_url,
        }))
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "mips")))]
    Ok(json!({
        "content": content,
        "usage": usage,
        "profile_title": profile_title,
        "support_url": support_url,
    }))
}

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
pub async fn preview(Json(input): Json<PreviewSubscription>) -> Result<Json<Value>, FetchError> {
    let nodes = crate::xray_subscription_generator::parse(input.content)
        .await
        .map_err(error)?;
    crate::xray_subscription_nodes::validate_provider_tags(&nodes).map_err(error)?;
    Ok(Json(json!({ "nodes": nodes })))
}

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
#[derive(Deserialize)]
pub struct PreviewSubscription {
    content: String,
}

fn add_origin_headers(request: RequestBuilder, initial: &Url, url: &Url, headers: &HeaderMap) -> RequestBuilder {
    if url.origin() == initial.origin() {
        request.headers(headers.clone())
    } else {
        request
    }
}

fn prepare_subscription_addresses(
    host: &str, port: u16, resolved: std::io::Result<Vec<SocketAddr>>,
) -> Result<Vec<SocketAddr>, FetchError> {
    let addresses = resolved.map_err(|reason| {
        crate::logger::log(
            "WARN",
            format!("Xray subscription DNS lookup failed for {host}: {reason}"),
        );
        error(&format!("Не удалось разрешить домен {host}: {reason}"))
    })?;
    if addresses.is_empty() {
        crate::logger::log(
            "WARN",
            format!("Xray subscription DNS lookup returned no addresses for {host}"),
        );
        return Err(error(&format!("Не удалось разрешить домен {host}: адреса не найдены")));
    }
    if addresses.iter().any(|addr| !public_address(addr.ip())) {
        return Err(error("Адрес подписки должен быть публичным"));
    }
    Ok(addresses
        .into_iter()
        .map(|addr| SocketAddr::new(addr.ip(), port))
        .collect())
}

fn subscription_host(url: &Url) -> Result<&str, FetchError> {
    match url.host_str() {
        Some(host) if !host.is_empty() => Ok(host),
        _ => Err(error("Укажите адрес подписки")),
    }
}

fn parse_public_ip_host(host: &str) -> Result<Option<IpAddr>, FetchError> {
    let raw = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(host);
    let Ok(ip) = raw.parse::<IpAddr>() else {
        return Ok(None);
    };
    if !public_address(ip) {
        return Err(error("Адрес подписки должен быть публичным"));
    }
    Ok(Some(ip))
}

async fn download(url: Url, headers: HeaderMap) -> Result<Downloaded, FetchError> {
    download_with_client(url, headers, async |host, port, cookies| {
        if parse_public_ip_host(host)?.is_some() {
            return subscription_client(cookies)
                .build()
                .map_err(|_| error("Не удалось создать запрос"));
        }
        let resolved = crate::resolver::lookup_addresses(host, false).await;
        let addresses = prepare_subscription_addresses(host, port, resolved)?;
        subscription_client(cookies)
            .resolve_to_addrs(host, &addresses)
            .build()
            .map_err(|_| error("Не удалось создать запрос"))
    })
    .await
}

fn subscription_client(cookies: Arc<Jar>) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .user_agent(DEFAULT_USER_AGENT)
        .cookie_provider(cookies)
        .redirect(reqwest::redirect::Policy::none())
}

async fn download_with_client(
    mut url: Url, headers: HeaderMap,
    mut client_for: impl AsyncFnMut(&str, u16, Arc<Jar>) -> Result<reqwest::Client, FetchError>,
) -> Result<Downloaded, FetchError> {
    let initial = url.clone();
    let cookies = Arc::new(Jar::default());
    for _ in 0..=4 {
        let host = subscription_host(&url)?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err(error("Нужен HTTPS URL без логина и пароля"));
        }
        let client = client_for(host, url.port_or_known_default().unwrap_or(443), cookies.clone()).await?;
        let request = || {
            let request = client.get(url.clone()).header("accept-encoding", "gzip");
            add_origin_headers(request, &initial, &url, &headers)
        };
        let request_error = |_| error(&format!("Не удалось загрузить подписку с {host}"));
        let mut response = request().send().await.map_err(request_error)?;
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            let retry_after = retry_delay(response.headers());
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({ "error": "Провайдер ограничил частоту запросов", "retry_after": retry_after })),
            ));
        }
        if response.status().is_redirection() {
            let target = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| error("Сервер не указал адрес перенаправления"))?;
            url = url.join(target).map_err(|_| error("Некорректное перенаправление"))?;
            continue;
        }
        if !response.status().is_success() {
            return Err(error(&format!(
                "{host}: сервер подписки вернул HTTP {}",
                response.status().as_u16()
            )));
        }
        let usage = subscription_usage(response.headers());
        let profile_title = response.headers().get("profile-title").and_then(|value| {
            let text = std::str::from_utf8(value.as_bytes()).ok()?.trim();
            let title = if let Some(encoded) = text.strip_prefix("base64:") {
                #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
                {
                    use base64::Engine as _;
                    use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
                    String::from_utf8(
                        STANDARD
                            .decode(encoded)
                            .or_else(|_| STANDARD_NO_PAD.decode(encoded))
                            .ok()?,
                    )
                    .ok()?
                }
                #[cfg(not(any(target_arch = "aarch64", target_arch = "mips")))]
                {
                    let _ = encoded;
                    return None;
                }
            } else {
                text.to_owned()
            };
            (!title.trim().is_empty() && title.len() <= 256 && !title.chars().any(char::is_control)).then_some(title)
        });
        let support_url = subscription_support_url(response.headers());
        let header = |key| {
            response
                .headers()
                .get(key)
                .and_then(|value| value.to_str().ok())
                .filter(|value| value.len() <= 1024)
                .map(str::to_owned)
        };
        let encoding = header("content-encoding");
        let is_gzip = content_encoding_is_gzip(encoding.as_deref())?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| error("Не удалось прочитать подписку"))?
        {
            if bytes.len() + chunk.len() > MAX_BYTES {
                return Err(error("Подписка превышает 1 МБ"));
            }
            bytes.extend_from_slice(&chunk);
        }
        let content = if is_gzip {
            tokio::task::spawn_blocking(move || decompress_gzip(&bytes))
                .await
                .map_err(|_| error("Ошибка распаковки подписки"))??
        } else {
            bytes
        };
        let content = String::from_utf8(content).map_err(|_| error("Подписка не в кодировке UTF-8"))?;
        return Ok(Downloaded {
            content,
            usage,
            profile_title,
            support_url,
        });
    }
    Err(error("Слишком много перенаправлений"))
}

fn content_encoding_is_gzip(value: Option<&str>) -> Result<bool, FetchError> {
    match value.map(str::trim).unwrap_or("identity").to_ascii_lowercase().as_str() {
        "" | "identity" => Ok(false),
        "gzip" => Ok(true),
        _ => Err(error("Провайдер вернул неподдерживаемый Content-Encoding")),
    }
}

fn retry_delay(headers: &HeaderMap) -> u64 {
    let delay = headers
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value.parse::<u64>().ok().or_else(|| {
                chrono::DateTime::parse_from_rfc2822(value)
                    .ok()
                    .map(|date| (date.timestamp() - chrono::Utc::now().timestamp()).max(0) as u64)
            })
        });
    delay.unwrap_or(300).clamp(30, 86400)
}

fn decompress_gzip(compressed: &[u8]) -> Result<Vec<u8>, FetchError> {
    let mut expanded = Vec::new();
    flate2::read::MultiGzDecoder::new(compressed)
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut expanded)
        .map_err(|_| error("Ошибка распаковки подписки"))?;
    if expanded.len() > MAX_BYTES {
        return Err(error("Подписка превышает 1 МБ после распаковки"));
    }
    Ok(expanded)
}

fn subscription_support_url(headers: &HeaderMap) -> Option<String> {
    let value = headers.get("support-url")?;
    let url = std::str::from_utf8(value.as_bytes()).ok()?.trim();
    if url.is_empty() || url.len() > 1024 || url.chars().any(char::is_control) {
        return None;
    }
    let parsed = Url::parse(url).ok()?;
    matches!(parsed.scheme(), "http" | "https").then(|| url.to_owned())
}

fn subscription_usage(headers: &HeaderMap) -> serde_json::Map<String, Value> {
    headers
        .get("subscription-userinfo")
        .and_then(|value| value.to_str().ok())
        .into_iter()
        .flat_map(|value| value.split(';'))
        .filter_map(|field| {
            let (key, value) = field.split_once('=')?;
            let key = key.trim().to_ascii_lowercase();
            if !matches!(key.as_str(), "upload" | "download" | "total" | "expire") {
                return None;
            }
            let number: u64 = value.trim().parse().ok()?;
            Some((key, json!(number)))
        })
        .collect()
}

pub fn preview_routes() -> axum::Router<crate::types::AppState> {
    let router = axum::Router::new();
    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    let router = router.route("/api/xray/subscriptions/preview", axum::routing::post(preview));
    router
}

pub fn managed_routes() -> axum::Router<crate::types::AppState> {
    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    return crate::xray_managed_subscriptions::routes();
    #[cfg(not(any(target_arch = "aarch64", target_arch = "mips")))]
    axum::Router::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    static PREVIEW_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    #[tokio::test]
    async fn cached_preview_is_bound_to_the_download_profile() {
        let _test_guard = PREVIEW_TEST_LOCK.lock().await;
        let url = "https://example.test/sub";
        let headers = "x-hwid: fixture";
        let response = json!({"nodes": [{"tag": "fixture"}]});
        let preview = remember_preview(url, headers, response.clone()).await.unwrap();
        let id = preview["preview_revision"].as_str().unwrap();
        assert_eq!(load_preview(id, url, headers).await.unwrap(), response);
        assert!(load_preview(id, url, "x-hwid: different").await.is_err());
        assert!(load_preview(id, "https://example.test/other", headers).await.is_err());
        PREVIEW.lock().await.front_mut().unwrap().expires = tokio::time::Instant::now();
        assert!(load_preview(id, url, headers).await.is_err());
        assert!(PREVIEW.lock().await.iter().all(|entry| entry.id != id));
    }

    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    #[tokio::test]
    async fn concurrent_tabs_keep_their_own_preview_revisions() {
        let _test_guard = PREVIEW_TEST_LOCK.lock().await;
        let first = remember_preview(
            "https://example.test/first",
            "User-Agent: first",
            json!({"nodes":[{"tag":"first"}]}),
        )
        .await
        .unwrap();
        let second = remember_preview(
            "https://example.test/second",
            "User-Agent: second",
            json!({"nodes":[{"tag":"second"}]}),
        )
        .await
        .unwrap();

        assert_eq!(
            load_preview(
                first["preview_revision"].as_str().unwrap(),
                "https://example.test/first",
                "User-Agent: first"
            )
            .await
            .unwrap()["nodes"][0]["tag"],
            "first"
        );
        assert_eq!(
            load_preview(
                second["preview_revision"].as_str().unwrap(),
                "https://example.test/second",
                "User-Agent: second"
            )
            .await
            .unwrap()["nodes"][0]["tag"],
            "second"
        );
    }

    #[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
    #[tokio::test]
    async fn preview_cache_evicts_old_entries_at_its_bound() {
        let _test_guard = PREVIEW_TEST_LOCK.lock().await;
        let mut revisions = Vec::new();
        for index in 0..=MAX_PREVIEW_ENTRIES {
            let url = format!("https://example.test/{index}");
            let response = remember_preview(&url, "", json!({"nodes":[{"tag":index}]}))
                .await
                .unwrap();
            revisions.push((url, response["preview_revision"].as_str().unwrap().to_owned()));
        }

        let cached = PREVIEW.lock().await;
        assert_eq!(cached.len(), MAX_PREVIEW_ENTRIES);
        assert!(!cached.iter().any(|preview| preview.id == revisions[0].1));
        assert!(cached.iter().any(|preview| preview.id == revisions.last().unwrap().1));
    }

    #[test]
    fn public_address_rejects_reserved_ipv4_and_accepts_public_addresses() {
        for address in ["127.0.0.1", "10.0.0.1", "169.254.1.1", "192.0.0.8", "192.88.99.1", "224.0.0.1"] {
            assert!(!public_address(address.parse().unwrap()), "{address}");
        }
        for address in ["8.8.8.8", "2606:4700:4700::1111"] {
            assert!(public_address(address.parse().unwrap()), "{address}");
        }
        assert!(!public_address("::ffff:8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn custom_headers_are_only_sent_to_initial_origin() {
        let initial = Url::parse("https://provider.example/start").unwrap();
        let headers =
            parse_request_headers("Authorization: fixture\nCookie: demo=1\nx-hwid: fixture\nx-custom: fixture")
                .unwrap();
        let client = reqwest::Client::new();
        for (target, expected) in [
            ("/next", true),
            ("https://provider.example:443/next", true),
            ("https://provider.example:8443/next", false),
            ("https://other.example/next", false),
            ("http://provider.example/next", false),
        ] {
            let url = initial.join(target).unwrap();
            let request = add_origin_headers(client.get(url.clone()), &initial, &url, &headers)
                .build()
                .unwrap();
            for name in headers.keys() {
                assert_eq!(request.headers().contains_key(name), expected, "{target}: {name}");
            }
        }
    }

    #[tokio::test]
    async fn subscription_client_uses_xkeen_ui_as_the_default_user_agent() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                assert!(request.len() < 8192);
                request.push(stream.read_u8().await.unwrap());
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
            String::from_utf8(request).unwrap().to_ascii_lowercase()
        });

        subscription_client(Arc::new(Jar::default()))
            .build()
            .unwrap()
            .get(format!("http://{address}/"))
            .send()
            .await
            .unwrap();

        assert!(
            server
                .await
                .unwrap()
                .contains(&format!("user-agent: {}\r\n", DEFAULT_USER_AGENT.to_ascii_lowercase()))
        );
    }

    #[tokio::test]
    #[ignore = "requires a temporary TLS certificate for provider.example and other.example"]
    async fn cross_origin_https_redirect_strips_custom_headers() {
        use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use tokio_rustls::TlsAcceptor;

        let cert = std::fs::read(std::env::var("XKEEN_TEST_TLS_CERT").unwrap()).unwrap();
        let key = std::fs::read(std::env::var("XKEEN_TEST_TLS_KEY").unwrap()).unwrap();
        let root = reqwest::Certificate::from_der(&cert).unwrap();
        let tls = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![CertificateDer::from(cert)], PrivatePkcs8KeyDer::from(key).into())
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(tls));
        let server = tokio::spawn(async move {
            for hop in 0..2 {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = acceptor.accept(stream).await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    assert!(request.len() < 8192);
                    request.push(stream.read_u8().await.unwrap());
                }
                let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
                let sensitive = ["authorization:", "cookie:", "x-hwid:", "x-custom:"];
                assert!(sensitive.iter().all(|header| request.contains(header) == (hop == 0)));
                if hop == 0 {
                    let response = format!(
                        "HTTP/1.1 302 Found\r\nLocation: https://other.example:{}/end\r\nSet-Cookie: fixture=1; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        address.port()
                    );
                    stream.write_all(response.as_bytes()).await.unwrap();
                } else {
                    stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                        .await
                        .unwrap();
                }
                stream.shutdown().await.unwrap();
            }
        });
        let url = Url::parse(&format!("https://provider.example:{}/start", address.port())).unwrap();
        let headers =
            parse_request_headers("Authorization: fixture\nCookie: demo=1\nx-hwid: fixture\nx-custom: fixture")
                .unwrap();
        let fetched = tokio::time::timeout(
            Duration::from_secs(5),
            download_with_client(url, headers, async |host, _, cookies| {
                subscription_client(cookies)
                    .add_root_certificate(root.clone())
                    .resolve(host, address)
                    .build()
                    .map_err(|_| error("Не удалось создать тестовый запрос"))
            }),
        )
        .await
        .unwrap()
        .unwrap();
        server.await.unwrap();
        assert_eq!(fetched.content, "ok");
    }

    #[test]
    fn default_user_agent_header_resolves_to_the_panel_version() {
        let headers = parse_request_headers("User-Agent: default").unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|value| value.to_str().ok()),
            Some(DEFAULT_USER_AGENT)
        );

        let headers = parse_request_headers("User-Agent: custom").unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|value| value.to_str().ok()),
            Some("custom")
        );
    }

    #[test]
    fn preview_revision_uses_the_effective_request_headers() {
        let revision = |headers| subscription_revision("https://example.test/sub", headers, &Value::Null);
        let default_headers = format!("user-agent: {DEFAULT_USER_AGENT}\nx-hwid : test ");
        assert_eq!(revision("X-HWID: test"), revision(&default_headers));
        assert_eq!(
            revision("User-Agent: default\nX-HWID: test"),
            revision(&default_headers)
        );
        assert_eq!(
            revision("User-Agent: custom\nX-HWID: test"),
            revision("x-hwid:test\nuser-agent:custom")
        );
        assert_eq!(
            revision("User-Agent: first\nuser-agent: second"),
            revision("User-Agent: second")
        );
        assert_ne!(revision("Cookie: token=one"), revision("Cookie: token=two"));
    }

    #[test]
    fn preview_revision_is_bound_to_request_profile_and_nodes_not_usage() {
        let response = json!({
            "nodes":[{"tag":"node","protocol":"vless"}],
            "usage":{"download":10}
        });
        let initial = subscription_revision("https://example.test/sub", "User-Agent: test", &response);
        let mut updated_usage = response.clone();
        updated_usage["usage"]["download"] = json!(20);
        assert_eq!(
            initial,
            subscription_revision("https://example.test/sub", "User-Agent: test", &updated_usage)
        );
        assert_ne!(
            initial,
            subscription_revision("https://example.test/other", "User-Agent: test", &response)
        );
        assert_ne!(
            initial,
            subscription_revision("https://example.test/sub", "User-Agent: other", &response)
        );
    }

    #[tokio::test]
    #[ignore = "requires an external HTTPS test service"]
    async fn same_origin_cookie_redirect_and_request_headers() {
        let origin = std::env::var("XKEEN_TEST_HTTP_ORIGIN").expect("HTTPS test origin");
        let url = Url::parse(&format!("{origin}/cookies/set?sample=xkeen-fixture")).unwrap();
        let cookies = download(url, HeaderMap::new()).await.unwrap();
        let document: Value = serde_json::from_str(&cookies.content).unwrap();
        assert_eq!(document["cookies"]["sample"], "xkeen-fixture");

        let mut headers = HeaderMap::new();
        headers.insert("x-xkeen-fixture", HeaderValue::from_static("custom-header"));
        headers.insert("cookie", HeaderValue::from_static("manual=fixture"));
        let url = Url::parse(&format!("{origin}/headers")).unwrap();
        let echoed = download(url, headers).await.unwrap();
        let document: Value = serde_json::from_str(&echoed.content).unwrap();
        assert_eq!(document["headers"]["X-Xkeen-Fixture"], "custom-header");
        assert_eq!(document["headers"]["Cookie"], "manual=fixture");

        let url = Url::parse(&format!("{origin}/headers")).unwrap();
        let default_ua = download(url.clone(), HeaderMap::new()).await.unwrap();
        let document: Value = serde_json::from_str(&default_ua.content).unwrap();
        assert_eq!(document["headers"]["User-Agent"], DEFAULT_USER_AGENT);

        let mut headers = HeaderMap::new();
        headers.insert("user-agent", HeaderValue::from_static("fixture-agent/1.0"));
        headers.insert("x-hwid", HeaderValue::from_static("fixture-device"));
        let overridden = download(url, headers).await.unwrap();
        let document: Value = serde_json::from_str(&overridden.content).unwrap();
        assert_eq!(document["headers"]["User-Agent"], "fixture-agent/1.0");
        assert_eq!(document["headers"]["X-Hwid"], "fixture-device");

        let url = Url::parse(&format!("{origin}/gzip")).unwrap();
        let gzipped = download(url, HeaderMap::new()).await.unwrap();
        let document: Value = serde_json::from_str(&gzipped.content).unwrap();
        assert!(document["gzipped"].as_bool().unwrap_or(false));
    }

    #[test]
    fn gzip_honors_decompressed_limit() {
        use std::io::Write;
        let compress = |size| {
            let mut writer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            writer.write_all(&vec![b'x'; size]).unwrap();
            writer.finish().unwrap()
        };
        assert_eq!(decompress_gzip(&compress(MAX_BYTES)).unwrap().len(), MAX_BYTES);
        assert!(decompress_gzip(&compress(MAX_BYTES + 1)).is_err());
    }

    #[test]
    fn content_encoding_tokens_are_case_insensitive() {
        assert!(!content_encoding_is_gzip(None).unwrap());
        assert!(!content_encoding_is_gzip(Some(" Identity ")).unwrap());
        assert!(content_encoding_is_gzip(Some("GZip")).unwrap());
        assert!(content_encoding_is_gzip(Some("br")).is_err());
    }

    #[test]
    fn retry_after_accepts_seconds_and_http_dates() {
        let mut headers = HeaderMap::new();
        assert_eq!(retry_delay(&headers), 300);
        headers.insert("retry-after", HeaderValue::from_static("600"));
        assert_eq!(retry_delay(&headers), 600);
        let date = (chrono::Utc::now() + chrono::Duration::minutes(10))
            .format("%a, %d %b %Y %H:%M:%S GMT")
            .to_string();
        headers.insert("retry-after", HeaderValue::from_str(&date).unwrap());
        assert!((598..=600).contains(&retry_delay(&headers)));
    }

    #[test]
    fn reads_only_safe_support_url_header() {
        let mut headers = HeaderMap::new();
        assert_eq!(subscription_support_url(&headers), None);
        headers.insert(
            "support-url",
            HeaderValue::from_static(" https://example.test/support "),
        );
        assert_eq!(
            subscription_support_url(&headers).as_deref(),
            Some("https://example.test/support")
        );
        headers.insert("support-url", HeaderValue::from_static("http://example.test/help"));
        assert_eq!(
            subscription_support_url(&headers).as_deref(),
            Some("http://example.test/help")
        );
        headers.insert("support-url", HeaderValue::from_static("javascript:alert(1)"));
        assert_eq!(subscription_support_url(&headers), None);
        headers.insert("support-url", HeaderValue::from_static("not a url"));
        assert_eq!(subscription_support_url(&headers), None);
    }

    #[test]
    fn reads_only_known_numeric_subscription_fields() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "subscription-userinfo",
            HeaderValue::from_static("upload=0; download=3221225472; total=10737418240; expire=1800000000; secret=123"),
        );
        let usage = subscription_usage(&headers);
        assert_eq!(
            json!(usage),
            json!({"upload": 0, "download": 3221225472u64, "total": 10737418240u64, "expire": 1800000000})
        );
    }

    #[test]
    fn ignores_missing_and_malformed_usage() {
        let mut headers = HeaderMap::new();
        assert!(subscription_usage(&headers).is_empty());
        headers.insert(
            "subscription-userinfo",
            HeaderValue::from_static("expire=tomorrow; upload=-1; download=invalid"),
        );
        assert!(subscription_usage(&headers).is_empty());
    }

    #[test]
    fn prepare_subscription_addresses_applies_port_and_preserves_ssrf_and_dns_errors() {
        let ok = prepare_subscription_addresses(
            "sub.example",
            8443,
            Ok(vec![
                SocketAddr::new("8.8.8.8".parse().unwrap(), 0),
                SocketAddr::new("2606:4700:4700::1111".parse().unwrap(), 0),
            ]),
        )
        .unwrap();
        assert_eq!(
            ok,
            vec![
                SocketAddr::new("8.8.8.8".parse().unwrap(), 8443),
                SocketAddr::new("2606:4700:4700::1111".parse().unwrap(), 8443),
            ]
        );

        let (_, Json(private_err)) = prepare_subscription_addresses(
            "sub.example",
            443,
            Ok(vec![
                SocketAddr::new("8.8.8.8".parse().unwrap(), 0),
                SocketAddr::new("127.0.0.1".parse().unwrap(), 0),
            ]),
        )
        .unwrap_err();
        assert_eq!(private_err["error"], "Адрес подписки должен быть публичным");

        let (_, Json(empty_err)) = prepare_subscription_addresses("sub.example", 443, Ok(vec![])).unwrap_err();
        let empty_msg = empty_err["error"].as_str().unwrap();
        assert!(
            empty_msg.contains("Не удалось разрешить домен sub.example"),
            "{empty_msg}"
        );
        assert!(!empty_msg.contains("публичным"), "{empty_msg}");

        let (_, Json(dns_err)) = prepare_subscription_addresses(
            "sub.example",
            443,
            Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "IPv4: timeout; IPv6: nxdomain",
            )),
        )
        .unwrap_err();
        let dns_msg = dns_err["error"].as_str().unwrap();
        assert!(dns_msg.contains("Не удалось разрешить домен sub.example"), "{dns_msg}");
        assert!(dns_msg.contains("IPv4: timeout; IPv6: nxdomain"), "{dns_msg}");
    }

    #[test]
    fn subscription_host_accepts_domains_and_ip_literals() {
        assert_eq!(
            subscription_host(&Url::parse("https://sub.example.com/path").unwrap()).unwrap(),
            "sub.example.com"
        );
        assert_eq!(
            subscription_host(&Url::parse("https://1.2.3.4:8443/sub").unwrap()).unwrap(),
            "1.2.3.4"
        );
        assert_eq!(
            subscription_host(&Url::parse("https://[2606:4700:4700::1111]:8443/sub").unwrap()).unwrap(),
            "[2606:4700:4700::1111]"
        );
        assert!(subscription_host(&Url::parse("mailto:user@example.com").unwrap()).is_err());
    }

    #[test]
    fn parse_public_ip_host_distinguishes_domains_public_ips_and_private_ips() {
        assert_eq!(parse_public_ip_host("sub.example.com").unwrap(), None);
        assert_eq!(
            parse_public_ip_host("1.1.1.1").unwrap(),
            Some("1.1.1.1".parse().unwrap())
        );
        assert_eq!(
            parse_public_ip_host("[2606:4700:4700::1111]").unwrap(),
            Some("2606:4700:4700::1111".parse().unwrap())
        );

        for private in ["127.0.0.1", "192.168.1.1", "10.0.0.1", "[::1]", "[fc00::1]"] {
            let (_, Json(err)) = parse_public_ip_host(private).unwrap_err();
            assert_eq!(err["error"], "Адрес подписки должен быть публичным", "{private}");
        }
    }

    #[tokio::test]
    async fn download_rejects_private_ip_as_non_public_instead_of_requiring_domain() {
        let url = Url::parse("https://127.0.0.1:8443/sub").unwrap();
        let Err((_, Json(err))) = download(url, HeaderMap::new()).await else {
            panic!("expected private IP error");
        };
        assert_eq!(err["error"], "Адрес подписки должен быть публичным");
    }
}
