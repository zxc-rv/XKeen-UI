use crate::types::*;
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::header::{CONTENT_LENGTH, CONTENT_TYPE};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Json, Response};
use memmap2::{Advice, MmapOptions};
use prost::bytes::Buf;
use prost::encoding::{DecodeContext, WireType, decode_key, decode_varint, skip_field};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::net::IpAddr;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime};
use tokio::task;

/// Файл geo-базы в объединённом списке `/api/geo` (`files`) — по одному на каждый `.dat`,
/// независимо от того, в какой директории он лежит. `source` различает источники: `xray` —
/// файлы `XRAY_ASSET_DIR` (их же читают `/api/geo/site`/`/api/geo/ip`), `mihomo` — файлы из
/// `MIHOMO_CONF_DIR` (geosite.dat/geoip.dat, скачанные mihomo по `geox-url`); имена в этих
/// директориях могут совпадать, поэтому по одному имени файл определить нельзя.
#[derive(Serialize, Clone)]
pub struct GeoFileEntry {
    name: String,
    source: &'static str,
    /// `site` (geosite) или `ip` (geoip).
    kind: &'static str,
    mtime: i64,
    size: u64,
    /// Число записей верхнего уровня (тегов) — 0, если файл читается, но записей не содержит.
    tag_count: u32,
    /// Откуда mihomo скачивает файл (`geox-url` из конфига mihomo), только для `source: "mihomo"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    geox_url: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct GeoFilesResponse {
    site_files: Vec<String>,
    ip_files: Vec<String>,
    /// Время изменения файла (unix-секунды), по имени файла.
    mtimes: HashMap<String, i64>,
    /// Объединённый список всех geo-файлов (xray + mihomo) — для браузера содержимого.
    files: Vec<GeoFileEntry>,
}

#[derive(Serialize)]
struct GeoQueryResponse {
    categories: Vec<String>,
}

/// Параметры `GET /api/geo/file`: файл и источник (`xray` | `mihomo`).
#[derive(Deserialize)]
pub struct GeoFileParams {
    file: String,
    #[serde(default)]
    source: Option<String>,
}

fn read_len_delim<'a>(buf: &mut &'a [u8]) -> Option<&'a [u8]> {
    let len = decode_varint(buf).ok()? as usize;
    if buf.remaining() < len {
        return None;
    }
    let slice = &buf[..len];
    buf.advance(len);
    Some(slice)
}

fn find_categories<F: FnMut(&[u8]) -> bool>(data: &[u8], mut matches: F) -> Vec<String> {
    let mut found = Vec::new();
    let mut buf = data;
    while buf.has_remaining() {
        let Ok((tag, wt)) = decode_key(&mut buf) else {
            break;
        };
        let Some(entry) = (tag == 1 && wt == WireType::LengthDelimited)
            .then(|| read_len_delim(&mut buf))
            .flatten()
        else {
            let _ = skip_field(wt, tag, &mut buf, DecodeContext::default());
            continue;
        };
        let mut buf2 = entry;
        let mut country_code = "";
        while buf2.has_remaining() {
            let Ok((tag, wt)) = decode_key(&mut buf2) else {
                break;
            };
            match (tag, wt) {
                (1, WireType::LengthDelimited) => {
                    let Some(s) = read_len_delim(&mut buf2) else {
                        break;
                    };
                    country_code = std::str::from_utf8(s).unwrap_or("");
                }
                (2, WireType::LengthDelimited) => {
                    let Some(payload) = read_len_delim(&mut buf2) else {
                        break;
                    };
                    if matches(payload) {
                        found.push(country_code.to_string());
                        break;
                    }
                }
                _ => {
                    let _ = skip_field(wt, tag, &mut buf2, DecodeContext::default());
                }
            }
        }
    }
    found
}

pub(crate) fn parse_cidr_and_match(mut buf: &[u8], target_v4: Option<u32>, target_v6: Option<u128>) -> bool {
    let (mut cidr_ip, mut prefix) = (&[][..], 0u32);
    while buf.has_remaining() {
        let Ok((t, wt)) = decode_key(&mut buf) else {
            break;
        };
        match (t, wt) {
            (1, WireType::LengthDelimited) => {
                let Some(s) = read_len_delim(&mut buf) else {
                    break;
                };
                cidr_ip = s;
            }
            (2, WireType::Varint) => {
                let Ok(v) = decode_varint(&mut buf) else {
                    break;
                };
                prefix = v as u32;
            }
            _ => {
                let _ = skip_field(wt, t, &mut buf, DecodeContext::default());
            }
        }
    }
    match (cidr_ip.len(), target_v4, target_v6) {
        (4, Some(t), _) => {
            prefix <= 32 && {
                let n = u32::from_be_bytes(cidr_ip.try_into().unwrap());
                prefix == 0 || (t >> (32 - prefix)) == (n >> (32 - prefix))
            }
        }
        (16, _, Some(t)) => {
            prefix <= 128 && {
                let n = u128::from_be_bytes(cidr_ip.try_into().unwrap());
                prefix == 0 || (t >> (128 - prefix)) == (n >> (128 - prefix))
            }
        }
        _ => false,
    }
}

pub(crate) fn parse_domain_and_match(mut buf: &[u8], dom_low: &str) -> bool {
    let (mut domain_type, mut value) = (0i32, "");
    while buf.has_remaining() {
        let Ok((t, wt)) = decode_key(&mut buf) else {
            break;
        };
        match (t, wt) {
            (1, WireType::Varint) => {
                let Ok(v) = decode_varint(&mut buf) else {
                    break;
                };
                domain_type = v as i32;
            }
            (2, WireType::LengthDelimited) => {
                let Some(s) = read_len_delim(&mut buf) else {
                    break;
                };
                value = std::str::from_utf8(s).unwrap_or("");
            }
            _ => {
                let _ = skip_field(wt, t, &mut buf, DecodeContext::default());
            }
        }
    }
    match domain_type {
        0 => dom_low.contains(value),
        1 => Regex::new(value).is_ok_and(|re: regex_lite::Regex| re.is_match(dom_low)),
        2 => {
            dom_low == value
                || (dom_low.len() > value.len()
                    && dom_low.ends_with(value)
                    && dom_low.as_bytes()[dom_low.len() - value.len() - 1] == b'.')
        }
        3 => dom_low == value,
        _ => false,
    }
}

fn detect_geo_file_type(data: &[u8]) -> (bool, bool) {
    let mut buf = data;
    let mut entry = loop {
        let Ok((tag, wt)) = decode_key(&mut buf) else {
            return (false, false);
        };
        if tag == 1 && wt == WireType::LengthDelimited {
            let Some(entry) = read_len_delim(&mut buf) else {
                return (false, false);
            };
            break entry;
        }
        if skip_field(wt, tag, &mut buf, DecodeContext::default()).is_err() {
            return (false, false);
        }
    };
    while entry.has_remaining() {
        let Ok((tag, wt)) = decode_key(&mut entry) else {
            break;
        };
        if tag == 2 && wt == WireType::LengthDelimited {
            let Some(mut sub) = read_len_delim(&mut entry) else {
                break;
            };
            while sub.has_remaining() {
                let Ok((sub_tag, sub_wt)) = decode_key(&mut sub) else {
                    break;
                };
                match (sub_tag, sub_wt) {
                    (1, WireType::Varint) => return (true, false),
                    (1, WireType::LengthDelimited) => return (false, true),
                    (2, WireType::Varint) => return (false, true),
                    (2, WireType::LengthDelimited) => return (true, false),
                    _ => {
                        let _ = skip_field(sub_wt, sub_tag, &mut sub, DecodeContext::default());
                    }
                }
            }
            break;
        }
        let _ = skip_field(wt, tag, &mut entry, DecodeContext::default());
    }
    (false, false)
}

fn count_entries(data: &[u8]) -> u32 {
    let mut n = 0u32;
    let mut buf = data;
    while buf.has_remaining() {
        let Ok((tag, wt)) = decode_key(&mut buf) else {
            break;
        };
        if tag != 1 || wt != WireType::LengthDelimited {
            if skip_field(wt, tag, &mut buf, DecodeContext::default()).is_err() {
                break;
            }
            continue;
        }
        if read_len_delim(&mut buf).is_none() {
            break;
        }
        n += 1;
    }
    n
}

/// Читаем `geox-url` (geosite, geoip) из конфига mihomo. Только чтение — конфиг не изменяем.
fn read_mihomo_geox_urls() -> (Option<String>, Option<String>) {
    let Ok(conf) = std::fs::read_to_string(MIHOMO_CONF) else {
        return (None, None);
    };
    let Ok(docs) = yaml_rust2::YamlLoader::load_from_str(&conf) else {
        return (None, None);
    };
    let Some(doc) = docs.first() else {
        return (None, None);
    };
    let Some(geox) = doc["geox-url"].as_hash() else {
        return (None, None);
    };
    let url = |key: &str| {
        geox.iter()
            .find(|(k, _)| k.as_str() == Some(key))
            .and_then(|(_, v)| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    (url("geosite"), url("geoip"))
}

/// Get the list of all geo files (xray and mihomo).
pub fn list_geo_files(cache_arc: Arc<RwLock<crate::types::GeoCache>>) -> Result<GeoFilesResponse, String> {
    let mut site_files = Vec::new();
    let mut ip_files = Vec::new();
    let mut mtimes = HashMap::new();
    let mut files = Vec::new();
    let mut new_cache_entries = Vec::new();

    if let Ok(dir) = std::fs::read_dir(XRAY_ASSET_DIR) {
        for entry in dir.flatten() {
            let path = entry.path();
            if !entry.file_type().is_ok_and(|ft| ft.is_file()) {
                continue;
            }
            if path.extension().is_none_or(|ext| ext != "dat") {
                continue;
            }

            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            let cached = cache_arc.read().unwrap().get(&name).cloned();
            let (is_site, is_ip) = match cached {
                Some((cached_time, s, i)) if cached_time == mtime => (s, i),
                _ => {
                    let result = File::open(&path)
                        .ok()
                        .and_then(|f| unsafe { MmapOptions::new().map(&f) }.ok())
                        .map(|mmap| detect_geo_file_type(&mmap))
                        .unwrap_or((false, false));
                    new_cache_entries.push((name.clone(), mtime, result.0, result.1));
                    result
                }
            };
            if !(is_site || is_ip) {
                continue;
            }
            let mtime_secs = mtime
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            mtimes.insert(name.clone(), mtime_secs);
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            let tag_count = File::open(&path)
                .ok()
                .and_then(|f| unsafe { MmapOptions::new().map(&f) }.ok())
                .map(|mmap| count_entries(&mmap))
                .unwrap_or(0);
            files.push(GeoFileEntry {
                name: name.clone(),
                source: "xray",
                kind: if is_site { "site" } else { "ip" },
                mtime: mtime_secs,
                size,
                tag_count,
                geox_url: None,
            });
            if is_site {
                site_files.push(name.clone());
            }
            if is_ip {
                ip_files.push(name);
            }
        }
    }

    // Файлы mihomo: geosite.dat / geoip.dat (case-insensitive), скачиваются по geox-url.
    let (geox_site, geox_ip) = read_mihomo_geox_urls();
    if let Ok(dir) = std::fs::read_dir(MIHOMO_CONF_DIR) {
        for entry in dir.flatten() {
            let path = entry.path();
            if !entry.file_type().is_ok_and(|ft| ft.is_file()) {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let lower = name.to_lowercase();
            if lower != "geosite.dat" && lower != "geoip.dat" {
                continue;
            }
            let is_site = lower == "geosite.dat";
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            let mtime_secs = mtime
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            let tag_count = File::open(&path)
                .ok()
                .and_then(|f| unsafe { MmapOptions::new().map(&f) }.ok())
                .map(|mmap| count_entries(&mmap))
                .unwrap_or(0);
            files.push(GeoFileEntry {
                name: name.to_string(),
                source: "mihomo",
                kind: if is_site { "site" } else { "ip" },
                mtime: mtime_secs,
                size,
                tag_count,
                geox_url: if is_site { geox_site.clone() } else { geox_ip.clone() },
            });
        }
    }

    if !new_cache_entries.is_empty() {
        let mut cache = cache_arc.write().unwrap();
        for (name, mtime, s, i) in new_cache_entries {
            cache.insert(name, (mtime, s, i));
        }
    }

    site_files.sort();
    ip_files.sort();
    files.sort_by(|a, b| (a.source, &a.name).cmp(&(b.source, &b.name)));
    Ok(GeoFilesResponse {
        site_files,
        ip_files,
        mtimes,
        files,
    })
}

pub async fn get_geo(State(state): State<AppState>) -> impl IntoResponse {
    let cache = state.geo_cache.clone();
    match task::spawn_blocking(move || list_geo_files(cache)).await {
        Ok(Ok(data)) => Json(ApiResponse {
            success: true,
            error: None,
            data: Some(data),
        }),
        Ok(Err(e)) => Json(ApiResponse::<GeoFilesResponse> {
            success: false,
            error: Some(e),
            data: None,
        }),
        Err(e) => Json(ApiResponse::<GeoFilesResponse> {
            success: false,
            error: Some(format!("Task panic: {}", e)),
            data: None,
        }),
    }
}

pub async fn get_geoip(
    State(state): State<AppState>, Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    geo_query_handler(params, true, Some(state.http_client)).await
}

pub async fn get_geosite(
    State(_): State<AppState>, Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    geo_query_handler(params, false, None).await
}

/// Сырой `.dat`-файл для client-side разбора в браузере.
/// `Content-Length` позволяет клиенту показать прогресс загрузки.
pub async fn get_geo_file(State(_): State<AppState>, Query(params): Query<GeoFileParams>) -> Response {
    let source: &'static str = match params.source.as_deref().unwrap_or("xray") {
        "mihomo" => "mihomo",
        "xray" => "xray",
        other => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ApiResponse::<()> {
                    success: false,
                    error: Some(format!("Неизвестный источник: {other}")),
                    data: None,
                }),
            )
                .into_response();
        }
    };
    let base = if source == "mihomo" {
        Path::new(MIHOMO_CONF_DIR)
    } else {
        Path::new(XRAY_ASSET_DIR)
    };
    let Some(path) = Path::new(&params.file)
        .file_name()
        .map(|n| base.join(n))
        .filter(|p| p.starts_with(base))
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(ApiResponse::<()> {
                success: false,
                error: Some("Некорректное имя файла".into()),
                data: None,
            }),
        )
            .into_response();
    };
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if source == "mihomo" && !matches!(name.to_lowercase().as_str(), "geosite.dat" | "geoip.dat") {
        return (
            StatusCode::BAD_REQUEST,
            Json(ApiResponse::<()> {
                success: false,
                error: Some("Некорректное имя файла".into()),
                data: None,
            }),
        )
            .into_response();
    }
    let file = params.file.clone();
    let loaded = task::spawn_blocking(move || -> Result<Vec<u8>, (u16, String)> {
        let meta = std::fs::metadata(&path).map_err(|_| (404, format!("Файл не найден: {file}")))?;
        if meta.len() == 0 {
            return Err((404, format!("Файл пуст: {file}")));
        }
        std::fs::read(&path).map_err(|_| (500, "Ошибка чтения файла".to_string()))
    })
    .await;
    match loaded {
        Ok(Ok(data)) => {
            let len = data.len();
            let mut resp = Response::new(Body::from(data));
            let headers = resp.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
            headers.insert(CONTENT_LENGTH, HeaderValue::from(len));
            resp
        }
        Ok(Err((code, msg))) => (
            StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            Json(ApiResponse::<()> {
                success: false,
                error: Some(msg),
                data: None,
            }),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ApiResponse::<()> {
                success: false,
                error: Some(format!("Ошибка: {e}")),
                data: None,
            }),
        )
            .into_response(),
    }
}

pub(crate) async fn resolve_domain(client: &reqwest::Client, domain: &str) -> Result<IpAddr, String> {
    #[derive(serde::Deserialize)]
    struct DohResponse {
        #[serde(rename = "Answer")]
        answer: Option<Vec<DohAnswer>>,
    }
    #[derive(serde::Deserialize)]
    struct DohAnswer {
        data: String,
    }

    const PROVIDERS: &[&str] = &["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"];

    for provider in PROVIDERS {
        for qtype in ["A", "AAAA"] {
            let Ok(resp) = client
                .get(*provider)
                .header("accept", "application/dns-json")
                .query(&[("name", domain), ("type", qtype)])
                .timeout(Duration::from_secs(5))
                .send()
                .await
            else {
                continue;
            };
            let Ok(parsed): Result<DohResponse, _> = resp.json().await else {
                continue;
            };
            if let Some(answers) = parsed.answer {
                for answer in answers {
                    if let Ok(ip) = answer.data.parse::<IpAddr>() {
                        return Ok(ip);
                    }
                }
            }
        }
    }
    Err(format!("Не удалось разрешить домен: {}", domain))
}

async fn geo_query_handler(
    params: HashMap<String, String>, is_ip: bool, client: Option<reqwest::Client>,
) -> impl IntoResponse {
    let key = if is_ip { "ip" } else { "domain" };
    let (Some(filename), Some(target)) = (params.get("file"), params.get(key)) else {
        return Json(ApiResponse::<GeoQueryResponse> {
            success: false,
            error: Some(format!("Отсутствует file или {key}")),
            data: None,
        });
    };
    let base = Path::new(XRAY_ASSET_DIR);
    let Some(path) = Path::new(filename)
        .file_name()
        .map(|n| base.join(n))
        .filter(|p| p.starts_with(base))
    else {
        return Json(ApiResponse::<GeoQueryResponse> {
            success: false,
            error: Some("Некорректное имя файла".into()),
            data: None,
        });
    };
    let target = target.clone();

    let resolved_ip: Option<IpAddr> = if is_ip {
        match target.parse::<IpAddr>() {
            Ok(ip) => Some(ip),
            Err(_) => match client.as_ref() {
                Some(c) => match resolve_domain(c, &target).await {
                    Ok(ip) => Some(ip),
                    Err(e) => {
                        return Json(ApiResponse::<GeoQueryResponse> {
                            success: false,
                            error: Some(e),
                            data: None,
                        });
                    }
                },
                None => {
                    return Json(ApiResponse::<GeoQueryResponse> {
                        success: false,
                        error: Some(format!("Некорректный IP: {}", target)),
                        data: None,
                    });
                }
            },
        }
    } else {
        None
    };

    let result = task::spawn_blocking(move || -> Result<Vec<String>, String> {
        let file = File::open(&path).map_err(|e| format!("Ошибка открытия: {}", e))?;
        let mmap = unsafe {
            MmapOptions::new()
                .map(&file)
                .map_err(|e| format!("Ошибка mmap: {}", e))?
        };
        mmap.advise(Advice::Sequential).ok();
        if is_ip {
            let (v4, v6) = match resolved_ip.unwrap() {
                IpAddr::V4(v4) => (Some(u32::from(v4)), None),
                IpAddr::V6(v6) => (None, Some(u128::from(v6))),
            };
            Ok(find_categories(&mmap, |buf| parse_cidr_and_match(buf, v4, v6)))
        } else {
            let dom_low = target.to_lowercase();
            Ok(find_categories(&mmap, |buf| parse_domain_and_match(buf, &dom_low)))
        }
    })
    .await;

    match result {
        Ok(Ok(categories)) => Json(ApiResponse {
            success: true,
            error: None,
            data: Some(GeoQueryResponse { categories }),
        }),
        Ok(Err(e)) => Json(ApiResponse::<GeoQueryResponse> {
            success: false,
            error: Some(e),
            data: None,
        }),
        Err(e) => Json(ApiResponse::<GeoQueryResponse> {
            success: false,
            error: Some(format!("Ошибка: {}", e)),
            data: None,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn varint(v: u64, out: &mut Vec<u8>) {
        let mut v = v;
        while v >= 0x80 {
            out.push((v as u8) | 0x80);
            v >>= 7;
        }
        out.push(v as u8);
    }

    fn tag(field: u32, wire: u8, out: &mut Vec<u8>) {
        varint((field as u64) << 3 | wire as u64, out);
    }

    fn len_delim(field: u32, payload: &[u8], out: &mut Vec<u8>) {
        tag(field, 2, out);
        varint(payload.len() as u64, out);
        out.extend_from_slice(payload);
    }

    fn encode_domain(kind: i32, value: &str, attrs: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        tag(1, 0, &mut out);
        varint(kind as u64, &mut out);
        len_delim(2, value.as_bytes(), &mut out);
        for a in attrs {
            let mut attr = Vec::new();
            len_delim(1, a.as_bytes(), &mut attr);
            len_delim(3, &attr, &mut out);
        }
        out
    }

    fn encode_geosite(code: &str, domains: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        len_delim(1, code.as_bytes(), &mut out);
        for d in domains {
            len_delim(2, d, &mut out);
        }
        out
    }

    fn encode_geosite_list(entries: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        for e in entries {
            len_delim(1, e, &mut out);
        }
        out
    }

    #[test]
    fn count_entries_basic_and_garbage() {
        let data = encode_geosite_list(&[
            encode_geosite("A", &[encode_domain(2, "a.com", &[])]),
            encode_geosite("B", &[encode_domain(2, "b.com", &[])]),
            encode_geosite("C", &[]),
        ]);
        assert_eq!(count_entries(&data), 3);
        assert_eq!(count_entries(b""), 0);
        assert_eq!(count_entries(b"\xff\xff\xff not protobuf"), 0);
    }
}
