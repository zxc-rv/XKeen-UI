use crate::types::*;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Json};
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

/// Тег (запись верхнего уровня `.dat`) в списке содержимого файла.
#[derive(Serialize, Clone)]
pub struct GeoTagInfo {
    /// Код тега в том виде, в котором он записан в файле.
    code: String,
    /// Общее число значений тега (доменов для geosite, CIDR для geoip).
    total: u32,
    /// Число значений, совпавших с запросом `q` (только при `q`).
    #[serde(skip_serializing_if = "Option::is_none")]
    matched: Option<u32>,
    /// Первое совпавшее значение (только при `q` и при наличии совпадений).
    #[serde(skip_serializing_if = "Option::is_none")]
    first_hit: Option<String>,
}

/// Значение тега в списке содержимого: человекочитаемая строка и тип записи GeoSite.
#[derive(Serialize, Clone, PartialEq, Eq)]
pub struct GeoEntry {
    /// Домен (geosite) или «адрес/prefix» (geoip).
    v: String,
    /// Тип домена (geosite): 0 — keyword, 1 — regex, 2 — domain, 3 — full. Для geoip — `None`.
    #[serde(skip_serializing_if = "Option::is_none")]
    t: Option<u8>,
}

/// Ответ `GET /api/geo/contents/search`. Без `tag` — список тегов (`tags`), с `tag` —
/// страница значений тега (`entries` + `total`/`offset`/`limit`/`truncated`).
#[derive(Serialize, Clone)]
pub struct GeoContentsResponse {
    file: String,
    source: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tags: Option<Vec<GeoTagInfo>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    entries: Option<Vec<GeoEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated: Option<bool>,
}

#[derive(Deserialize)]
pub struct GeoContentsParams {
    file: String,
    #[serde(default)]
    source: Option<String>,
    /// Поиск по значениям (без учёта регистра, подстрока).
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    offset: Option<u32>,
    #[serde(default)]
    limit: Option<u32>,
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
    let Ok((1, WireType::LengthDelimited)) = decode_key(&mut buf) else {
        return (false, false);
    };
    let Some(mut entry) = read_len_delim(&mut buf) else {
        return (false, false);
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

/// Тег (code) верхней записи: первое поле 1 LD.
fn entry_code(entry: &[u8]) -> &str {
    let mut buf = entry;
    while buf.has_remaining() {
        let Ok((tag, wt)) = decode_key(&mut buf) else {
            break;
        };
        if tag == 1 && wt == WireType::LengthDelimited {
            return read_len_delim(&mut buf)
                .map(|s| std::str::from_utf8(s).unwrap_or(""))
                .unwrap_or("");
        }
        let _ = skip_field(wt, tag, &mut buf, DecodeContext::default());
    }
    ""
}

/// Проход по верхним записям списка (поле 1 LD). Колбэк получает (тег, срез записи).
fn for_each_entry<'a>(data: &'a [u8], mut f: impl FnMut(&'a str, &'a [u8])) {
    let mut buf = data;
    while buf.has_remaining() {
        let Ok((tag, wt)) = decode_key(&mut buf) else {
            break;
        };
        if tag != 1 || wt != WireType::LengthDelimited {
            let _ = skip_field(wt, tag, &mut buf, DecodeContext::default());
            continue;
        }
        let Some(entry) = read_len_delim(&mut buf) else {
            break;
        };
        f(entry_code(entry), entry);
    }
}

/// Человекочитаемое представление значения для отображения: GeoSite — домен (поле 2 LD)
/// и тип записи (поле 1 varint: 0 — keyword, 1 — regex, 2 — domain, 3 — full),
/// GeoIP — «адрес/prefix» (типа нет). `None` при ошибке декодирования.
fn value_display(is_site: bool, payload: &[u8]) -> Option<(String, Option<u8>)> {
    if is_site {
        let mut typ: Option<u8> = None;
        let mut buf = payload;
        while buf.has_remaining() {
            let Ok((tag, wt)) = decode_key(&mut buf) else {
                break;
            };
            if tag == 2 && wt == WireType::LengthDelimited {
                let s = read_len_delim(&mut buf)?;
                let v = std::str::from_utf8(s).ok()?.to_string();
                return Some((v, typ.filter(|t| *t <= 3)));
            }
            if tag == 1 && wt == WireType::Varint && typ.is_none() {
                if let Ok(v) = decode_varint(&mut buf) {
                    typ = Some(v as u8);
                }
            } else {
                let _ = skip_field(wt, tag, &mut buf, DecodeContext::default());
            }
        }
        return None;
    }

    let mut ip: Option<IpAddr> = None;
    let mut prefix: Option<u32> = None;
    let mut buf = payload;
    while buf.has_remaining() {
        let Ok((tag, wt)) = decode_key(&mut buf) else {
            break;
        };
        match (tag, wt) {
            (1, WireType::LengthDelimited) => {
                let Some(s) = read_len_delim(&mut buf) else {
                    break;
                };
                if s.len() == 4 {
                    ip = Some(IpAddr::from([s[0], s[1], s[2], s[3]]));
                } else if s.len() == 16 {
                    let mut o = [0u8; 16];
                    o.copy_from_slice(s);
                    ip = Some(IpAddr::from(o));
                }
            }
            (2, WireType::Varint) => {
                let Ok(v) = decode_varint(&mut buf) else {
                    break;
                };
                prefix = Some(v as u32);
            }
            _ => {
                let _ = skip_field(wt, tag, &mut buf, DecodeContext::default());
            }
        }
    }
    let ip = ip?;
    let prefix = prefix?;
    let valid = match ip {
        IpAddr::V4(_) => prefix <= 32,
        IpAddr::V6(_) => prefix <= 128,
    };
    valid.then(|| (format!("{ip}/{prefix}"), None))
}

/// Проход по значениям записи (поле 2 LD). Колбэк получает (форму, тип) каждого.
fn for_each_value(entry: &[u8], is_site: bool, mut f: impl FnMut(Option<(String, Option<u8>)>)) {
    let mut buf = entry;
    while buf.has_remaining() {
        let Ok((tag, wt)) = decode_key(&mut buf) else {
            break;
        };
        if tag != 2 || wt != WireType::LengthDelimited {
            let _ = skip_field(wt, tag, &mut buf, DecodeContext::default());
            continue;
        }
        let Some(payload) = read_len_delim(&mut buf) else {
            break;
        };
        f(value_display(is_site, payload));
    }
}

/// Количество верхних записей (тегов) в файле.
fn count_entries(data: &[u8]) -> u32 {
    let mut n = 0u32;
    for_each_entry(data, |_, _| n += 1);
    n
}

/// Все теги со счётчиками: `total` — число значений, `matched`/`first_hit` — при запросе `q`
/// (без учёта регистра, подстрока в названии тега или в значении). Сортировка по имени тега.
fn geo_tag_list(data: &[u8], is_site: bool, q: Option<&str>) -> Vec<GeoTagInfo> {
    let q_low: Option<String> = q.map(str::to_lowercase);
    let mut out: Vec<GeoTagInfo> = Vec::new();
    for_each_entry(data, |code, entry| {
        let name_hit = q_low.as_deref().is_some_and(|q| code.to_lowercase().contains(q));
        let mut total = 0u32;
        let mut matched = 0u32;
        let mut first_hit: Option<String> = None;
        for_each_value(entry, is_site, |val| {
            let Some((val, _)) = val else { return };
            total += 1;
            if q_low
                .as_deref()
                .is_some_and(|q| name_hit || val.to_lowercase().contains(q))
            {
                matched += 1;
                if first_hit.is_none() {
                    first_hit = Some(val);
                }
            }
        });
        let matched = q_low.is_some().then_some(matched);
        out.push(GeoTagInfo {
            code: code.to_string(),
            total,
            matched,
            first_hit,
        });
    });
    out.sort_by(|a, b| a.code.cmp(&b.code));
    out
}

/// Значения тега (без учёта регистра), опциональный фильтр по `q` и пагинация `offset`/`limit`.
/// Возвращает (страница, всего после фильтра). Тег не найден — пустая страница и 0.
fn geo_tag_entries(
    data: &[u8], is_site: bool, tag: &str, q: Option<&str>, offset: u32, limit: u32,
) -> (Vec<GeoEntry>, u32) {
    let tag_low = tag.to_lowercase();
    let q_low: Option<String> = q.map(str::to_lowercase);
    let mut all: Vec<GeoEntry> = Vec::new();
    for_each_entry(data, |code, entry| {
        if code.to_lowercase() != tag_low {
            return;
        }
        for_each_value(entry, is_site, |val| {
            if let Some((v, t)) = val
                && q_low.as_deref().is_none_or(|q| v.to_lowercase().contains(q))
            {
                all.push(GeoEntry { v, t });
            }
        });
    });
    let total = all.len() as u32;
    let offset = offset as usize;
    let page: Vec<GeoEntry> = if offset < all.len() {
        all.drain(offset..).take(limit as usize).collect()
    } else {
        Vec::new()
    };
    (page, total)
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

    for entry in std::fs::read_dir(XRAY_ASSET_DIR).map_err(|e| e.to_string())?.flatten() {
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

/// Содержимое geo-файла: список тегов (без `tag`) или значения тега (`tag`),
/// опциональный поиск `q`, пагинация `offset`/`limit`.
pub async fn get_geo_contents(State(_): State<AppState>, Query(params): Query<GeoContentsParams>) -> impl IntoResponse {
    let source: &'static str = match params.source.as_deref().unwrap_or("xray") {
        "mihomo" => "mihomo",
        "xray" => "xray",
        other => {
            return Json(ApiResponse::<GeoContentsResponse> {
                success: false,
                error: Some(format!("Неизвестный источник: {other}")),
                data: None,
            });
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
        return Json(ApiResponse::<GeoContentsResponse> {
            success: false,
            error: Some("Некорректное имя файла".into()),
            data: None,
        });
    };
    let name_low = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_lowercase();
    if source == "mihomo" && name_low != "geosite.dat" && name_low != "geoip.dat" {
        return Json(ApiResponse::<GeoContentsResponse> {
            success: false,
            error: Some("Некорректное имя файла".into()),
            data: None,
        });
    }
    let q: Option<String> = params.q.filter(|s| !s.is_empty()).map(|s| s.to_lowercase());
    let tag: Option<String> = params.tag.filter(|s| !s.is_empty());
    let offset = params.offset.unwrap_or(0);
    let limit = params.limit.unwrap_or(200).clamp(1, 200);
    let mihomo_site = source == "mihomo" && name_low == "geosite.dat";

    let result = task::spawn_blocking(move || -> Result<GeoContentsResponse, String> {
        let file = File::open(&path).map_err(|_| format!("Файл не найден: {}", params.file))?;
        if file.metadata().map(|m| m.len()).unwrap_or(0) == 0 {
            return Err(format!("Файл пуст: {}", params.file));
        }
        let mmap = unsafe {
            MmapOptions::new()
                .map(&file)
                .map_err(|e| format!("Ошибка mmap: {}", e))?
        };
        mmap.advise(Advice::Sequential).ok();
        let is_site = if source == "mihomo" {
            mihomo_site
        } else {
            let (s, i) = detect_geo_file_type(&mmap);
            if !s && !i {
                return Err(format!("Файл не является geo-файлом: {}", params.file));
            }
            s
        };
        let kind = if is_site { "site" } else { "ip" };
        if let Some(tag) = tag {
            let (entries, total) = geo_tag_entries(&mmap, is_site, &tag, q.as_deref(), offset, limit);
            Ok(GeoContentsResponse {
                file: params.file,
                source: source.to_string(),
                kind: kind.to_string(),
                tag: Some(tag),
                tags: None,
                entries: Some(entries),
                total: Some(total),
                offset: Some(offset),
                limit: Some(limit),
                truncated: Some(total > offset.saturating_add(limit)),
            })
        } else {
            Ok(GeoContentsResponse {
                file: params.file,
                source: source.to_string(),
                kind: kind.to_string(),
                tag: None,
                tags: Some(geo_tag_list(&mmap, is_site, q.as_deref())),
                entries: None,
                total: None,
                offset: None,
                limit: None,
                truncated: None,
            })
        }
    })
    .await;

    match result {
        Ok(Ok(resp)) => Json(ApiResponse {
            success: true,
            error: None,
            data: Some(resp),
        }),
        Ok(Err(e)) => Json(ApiResponse::<GeoContentsResponse> {
            success: false,
            error: Some(e),
            data: None,
        }),
        Err(e) => Json(ApiResponse::<GeoContentsResponse> {
            success: false,
            error: Some(format!("Ошибка: {}", e)),
            data: None,
        }),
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

    fn encode_cidr(ip: &[u8], prefix: u32) -> Vec<u8> {
        let mut out = Vec::new();
        len_delim(1, ip, &mut out);
        tag(2, 0, &mut out);
        varint(prefix as u64, &mut out);
        out
    }

    fn encode_geoip(code: &str, cidrs: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        len_delim(1, code.as_bytes(), &mut out);
        for c in cidrs {
            len_delim(2, c, &mut out);
        }
        out
    }

    fn encode_geoip_list(entries: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        for e in entries {
            len_delim(1, e, &mut out);
        }
        out
    }

    #[test]
    fn value_display_domain() {
        let d = encode_domain(2, "example.com", &[]);
        assert_eq!(value_display(true, &d), Some(("example.com".into(), Some(2))));
        let r = encode_domain(1, r"^example\.com$", &[]);
        assert_eq!(value_display(true, &r), Some((r"^example\.com$".into(), Some(1))));
        let k = encode_domain(0, "gstatic", &[]);
        assert_eq!(value_display(true, &k), Some(("gstatic".into(), Some(0))));
        let f = encode_domain(3, "full.com", &[]);
        assert_eq!(value_display(true, &f), Some(("full.com".into(), Some(3))));
    }

    #[test]
    fn value_display_cidr_v4() {
        let c = encode_cidr(&[1, 2, 3, 0], 24);
        assert_eq!(value_display(false, &c), Some(("1.2.3.0/24".into(), None)));
    }

    #[test]
    fn value_display_cidr_v6() {
        let ip = [0x20u8, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let c = encode_cidr(&ip, 32);
        assert_eq!(value_display(false, &c), Some(("2001:db8::/32".into(), None)));
    }

    #[test]
    fn value_display_cidr_bad_prefix() {
        assert_eq!(value_display(false, &encode_cidr(&[1, 2, 3, 0], 33)), None);
        assert_eq!(
            value_display(false, &encode_cidr(&[1, 2, 3, 0], 0)),
            Some(("1.2.3.0/0".into(), None))
        );
        let v6 = [0u8; 16];
        assert_eq!(value_display(false, &encode_cidr(&v6, 129)), None);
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

    #[test]
    fn tag_list_totals_and_search() {
        let data = encode_geosite_list(&[
            encode_geosite(
                "Google",
                &[encode_domain(2, "google.com", &[]), encode_domain(0, "gstatic", &[])],
            ),
            encode_geosite("CN", &[encode_domain(2, "baidu.com", &[])]),
        ]);

        let tags = geo_tag_list(&data, true, None);
        assert_eq!(tags.len(), 2);
        assert_eq!(tags[0].code, "CN");
        assert_eq!(tags[0].total, 1);
        assert_eq!(tags[0].matched, None);
        assert_eq!(tags[0].first_hit, None);
        assert_eq!(tags[1].code, "Google");
        assert_eq!(tags[1].total, 2);

        // Поиск по значению, без учёта регистра
        let tags = geo_tag_list(&data, true, Some("GOOGLE.COM"));
        let google = tags.iter().find(|t| t.code == "Google").unwrap();
        assert_eq!(google.matched, Some(1));
        assert_eq!(google.first_hit.as_deref(), Some("google.com"));
        let cn = tags.iter().find(|t| t.code == "CN").unwrap();
        assert_eq!(cn.matched, Some(0));
        assert_eq!(cn.first_hit, None);

        // Поиск по имени тега
        let tags = geo_tag_list(&data, true, Some("goo"));
        let google = tags.iter().find(|t| t.code == "Google").unwrap();
        assert_eq!(google.matched, Some(2));
        assert_eq!(google.first_hit.as_deref(), Some("google.com"));
    }

    #[test]
    fn tag_entries_pagination() {
        let mut domains = Vec::new();
        for i in 0..10 {
            domains.push(encode_domain(2, &format!("host{i}.example.com"), &[]));
        }
        let data = encode_geosite_list(&[encode_geosite("TEST", &domains)]);

        let (page, total) = geo_tag_entries(&data, true, "test", None, 0, 4);
        assert_eq!(total, 10);
        assert_eq!(
            page.iter().map(|e| e.v.clone()).collect::<Vec<_>>(),
            vec![
                "host0.example.com",
                "host1.example.com",
                "host2.example.com",
                "host3.example.com"
            ]
        );
        assert_eq!(page[0].t, Some(2));

        let (page, total) = geo_tag_entries(&data, true, "TEST", None, 7, 4);
        assert_eq!(total, 10);
        assert_eq!(page.len(), 3);
        assert_eq!(page[0].v, "host7.example.com");

        let (page, total) = geo_tag_entries(&data, true, "TEST", None, 10, 4);
        assert!(page.is_empty());
        assert_eq!(total, 10);

        let (page, total) = geo_tag_entries(&data, true, "NOPE", None, 0, 4);
        assert!(page.is_empty());
        assert_eq!(total, 0);
    }

    #[test]
    fn tag_entries_q_filter() {
        let data = encode_geosite_list(&[encode_geosite(
            "AI",
            &[
                encode_domain(2, "chatgpt.com", &[]),
                encode_domain(2, "openai.com", &[]),
                encode_domain(2, "midjourney.com", &[]),
            ],
        )]);
        let (page, total) = geo_tag_entries(&data, true, "ai", Some("openai"), 0, 200);
        assert_eq!(total, 1);
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].v, "openai.com");
        assert_eq!(page[0].t, Some(2));
    }

    #[test]
    fn tag_entries_ip_display() {
        let data = encode_geoip_list(&[encode_geoip(
            "RU",
            &[encode_cidr(&[77, 88, 0, 0], 16), encode_cidr(&[192, 168, 1, 0], 24)],
        )]);
        let (page, total) = geo_tag_entries(&data, false, "ru", None, 0, 200);
        assert_eq!(total, 2);
        assert_eq!(page[0].v, "77.88.0.0/16");
        assert_eq!(page[0].t, None);
        assert_eq!(page[1].v, "192.168.1.0/24");
    }
}
