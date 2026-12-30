use crate::logger::log;
use crate::types::*;
use axum::extract::State;
use axum::response::{IntoResponse, Json};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const XRAY_DNS_DISABLED_BACKUP: &str = "/opt/etc/xkeen/xray-dns-disabled.json";

#[derive(Deserialize)]
pub struct DnsEnableReq {
    #[serde(default)]
    pub config_content: String,
    #[serde(default)]
    pub config_file: Option<String>,
    #[serde(default)]
    pub core: Option<String>,
    #[serde(default = "default_true")]
    pub setup_filter: bool,
}

#[derive(Deserialize)]
pub struct DnsDeleteReq {
    #[serde(default)]
    pub core: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsStatusFields {
    pub dns_override: Option<bool>,
    pub dns_mihomo: bool,
    pub dns_xray: bool,
    pub dov_active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dns_xray_file: Option<String>,
    pub has_provider_nameservers: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port_listener: Option<String>,
}

#[derive(Debug, Default)]
struct XrayDnsInspection {
    dns_file: Option<PathBuf>,
    inbound_53_file: Option<PathBuf>,
}

fn sorted_xray_json_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json")))
        .collect();
    files.sort();
    files
}

fn is_port_53_inbound(inbound: &serde_json::Value) -> bool {
    let port_match = match inbound.get("port") {
        Some(serde_json::Value::Number(n)) => n.as_u64() == Some(53),
        Some(serde_json::Value::String(s)) => s.trim() == "53",
        _ => false,
    };
    if !port_match {
        return false;
    }
    let proto = inbound
        .get("protocol")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    proto == "tunnel" || proto == "dokodemo-door"
}

fn inspect_xray_dns_dir(dir: &Path) -> XrayDnsInspection {
    let mut result = XrayDnsInspection::default();
    for path in sorted_xray_json_files(dir) {
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&content) else {
            continue;
        };
        if result.dns_file.is_none() && json.get("dns").is_some_and(|v| v.is_object()) {
            result.dns_file = Some(path.clone());
        }
        if result.inbound_53_file.is_none()
            && json
                .get("inbounds")
                .and_then(|v| v.as_array())
                .is_some_and(|arr| arr.iter().any(is_port_53_inbound))
        {
            result.inbound_53_file = Some(path);
        }
    }
    result
}

fn atomic_write_file(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Ошибка создания каталога {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, content).map_err(|e| format!("Ошибка записи {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Ошибка переименования {}: {e}", path.display())
    })
}

#[derive(Serialize, Deserialize)]
struct XrayDnsBackupEntry {
    file: String,
    inbound: serde_json::Value,
}

fn disable_xray_dns_in_dir(conf_dir: &Path, backup_path: &Path) -> Result<bool, String> {
    let inspection = inspect_xray_dns_dir(conf_dir);
    let Some(inbound_file) = inspection.inbound_53_file else {
        return Ok(false);
    };
    let content = std::fs::read_to_string(&inbound_file)
        .map_err(|e| format!("Ошибка чтения {}: {e}", inbound_file.display()))?;
    let mut json: serde_json::Value = serde_json::from_str(&content)
        .map_err(|e| format!("Ошибка парсинга {}: {e}", inbound_file.display()))?;
    let Some(inbounds) = json.get_mut("inbounds").and_then(|v| v.as_array_mut()) else {
        return Ok(false);
    };

    let Some(idx) = inbounds.iter().position(is_port_53_inbound) else {
        return Ok(false);
    };
    let removed = inbounds.remove(idx);

    let backup = XrayDnsBackupEntry {
        file: inbound_file.to_string_lossy().to_string(),
        inbound: removed,
    };
    let backup_json = serde_json::to_string_pretty(&backup)
        .map_err(|e| format!("Ошибка сериализации резервной копии DNS: {e}"))?;
    atomic_write_file(backup_path, &backup_json)?;

    let updated = serde_json::to_string_pretty(&json)
        .map_err(|e| format!("Ошибка сериализации {}: {e}", inbound_file.display()))?;
    atomic_write_file(&inbound_file, &updated)?;
    Ok(true)
}

fn enable_xray_dns_in_dir(
    conf_dir: &Path, backup_path: &Path, config_file: Option<&str>, config_content: &str,
) -> Result<(), String> {
    // 1. If a DNS config file + content was provided, write it atomically.
    if let Some(file) = config_file
        && !config_content.trim().is_empty()
    {
        let target = Path::new(file);
        if target.parent() == Some(conf_dir) {
            atomic_write_file(target, config_content)?;
        }
    }

    // 2. Ensure a port-53 inbound exists (restore from backup if available).
    let inspection = inspect_xray_dns_dir(conf_dir);
    if inspection.inbound_53_file.is_some() {
        let _ = std::fs::remove_file(backup_path);
        return Ok(());
    }

    let (target_file, inbound_obj) = if let Ok(raw) = std::fs::read_to_string(backup_path)
        && let Ok(entry) = serde_json::from_str::<XrayDnsBackupEntry>(&raw)
    {
        (PathBuf::from(entry.file), entry.inbound)
    } else {
        let candidate = sorted_xray_json_files(conf_dir)
            .into_iter()
            .find(|p| {
                std::fs::read_to_string(p)
                    .ok()
                    .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
                    .is_some_and(|v| v.get("inbounds").and_then(|i| i.as_array()).is_some())
            })
            .unwrap_or_else(|| conf_dir.join("03_inbounds.json"));
        let default_inbound = json!({
            "protocol": "tunnel",
            "port": 53,
            "settings": {
                "allowedNetwork": "tcp,udp"
            },
            "tag": "dns-in-port53"
        });
        (candidate, default_inbound)
    };

    let mut json = if let Ok(content) = std::fs::read_to_string(&target_file)
        && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&content)
    {
        parsed
    } else {
        json!({ "inbounds": [] })
    };

    if let Some(inbounds) = json.get_mut("inbounds").and_then(|v| v.as_array_mut()) {
        if !inbounds.iter().any(is_port_53_inbound) {
            inbounds.insert(0, inbound_obj);
        }
    } else if let Some(obj) = json.as_object_mut() {
        obj.insert("inbounds".to_string(), json!([inbound_obj]));
    }

    let updated = serde_json::to_string_pretty(&json)
        .map_err(|e| format!("Ошибка сериализации {}: {e}", target_file.display()))?;
    atomic_write_file(&target_file, &updated)?;
    let _ = std::fs::remove_file(backup_path);
    Ok(())
}

fn check_dns_mihomo() -> bool {
    let Ok(content) = std::fs::read_to_string(MIHOMO_CONF) else {
        return false;
    };
    let Ok(documents) = yaml_rust2::YamlLoader::load_from_str(&content) else {
        return false;
    };
    documents.first().is_some_and(|document| {
        document["dns"]["enable"].as_bool().unwrap_or(false) && document["dns"]["listen"].as_str() == Some("0.0.0.0:53")
    })
}

fn parse_dns_status(
    dns_override: Option<bool>, has_provider_nameservers: bool, port_listener: Option<String>,
) -> DnsStatusFields {
    let xray_dir = Path::new(XRAY_CONF_DIR);
    let xray = inspect_xray_dns_dir(xray_dir);
    DnsStatusFields {
        dns_override,
        dns_mihomo: check_dns_mihomo(),
        dns_xray: xray.dns_file.is_some() && xray.inbound_53_file.is_some(),
        dov_active: is_xray_dov_active(xray_dir),
        dns_xray_file: xray.dns_file.map(|p| p.to_string_lossy().to_string()),
        has_provider_nameservers,
        port_listener,
    }
}

fn is_xray_dov_active(conf_dir: &Path) -> bool {
    let mut has_dns_out = false;
    let mut has_dns_in_rule = false;
    for path in sorted_xray_json_files(conf_dir) {
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&content) else {
            continue;
        };
        if let Some(outbounds) = json.get("outbounds").and_then(|v| v.as_array())
            && outbounds
                .iter()
                .any(|o| o.get("protocol").and_then(|p| p.as_str()) == Some("dns"))
        {
            has_dns_out = true;
        }
        if let Some(rules) = json.get("routing").and_then(|r| r.get("rules")).and_then(|v| v.as_array())
            && rules.iter().any(|r| {
                r.get("inboundTag")
                    .and_then(|v| v.as_array())
                    .is_some_and(|tags| tags.iter().any(|t| t.as_str() == Some("dns-in")))
            })
        {
            has_dns_in_rule = true;
        }
    }
    has_dns_out && has_dns_in_rule
}

fn find_section_file(conf_dir: &Path, key: &str, default_name: &str) -> PathBuf {
    for path in sorted_xray_json_files(conf_dir) {
        if let Ok(content) = std::fs::read_to_string(&path)
            && let Ok(json) = serde_json::from_str::<serde_json::Value>(&content)
            && json.get(key).is_some()
        {
            return path;
        }
    }
    conf_dir.join(default_name)
}

fn find_proxy_outbound_info(conf_dir: &Path, explicit: Option<&str>) -> Option<(String, Option<String>)> {
    let want = explicit.map(str::trim).filter(|s| !s.is_empty());
    for path in sorted_xray_json_files(conf_dir) {
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&content) else {
            continue;
        };
        let Some(outbounds) = json.get("outbounds").and_then(|v| v.as_array()) else {
            continue;
        };
        for o in outbounds {
            let proto = o
                .get("protocol")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if matches!(proto.as_str(), "freedom" | "blackhole" | "dns" | "") {
                continue;
            }
            let Some(tag) = o.get("tag").and_then(|v| v.as_str()).filter(|t| !t.trim().is_empty()) else {
                continue;
            };
            if let Some(target) = want
                && tag != target
            {
                continue;
            }
            let addr = o
                .get("settings")
                .and_then(|s| s.get("address"))
                .and_then(|a| a.as_str())
                .or_else(|| {
                    o.get("settings")
                        .and_then(|s| s.get("vnext"))
                        .and_then(|v| v.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|item| item.get("address"))
                        .and_then(|a| a.as_str())
                })
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            return Some((tag.to_string(), addr));
        }
    }
    None
}

fn enable_xray_dov_in_dir(conf_dir: &Path, explicit_outbound: Option<&str>) -> Result<String, String> {
    let (proxy_tag, proxy_addr) = find_proxy_outbound_info(conf_dir, explicit_outbound)
        .ok_or_else(|| "Не найден прокси outbound (vless/vmess/trojan/ss) в конфигурации Xray".to_string())?;

    let dns_file = find_section_file(conf_dir, "dns", "02_dns.json");
    let outbounds_file = find_section_file(conf_dir, "outbounds", "04_outbounds.json");
    let routing_file = find_section_file(conf_dir, "routing", "05_routing.json");

    // 1. Patch dns file (set 127.0.0.53, tag "dns-in", and pin proxy domain in dns.hosts if resolvable)
    let mut dns_json = std::fs::read_to_string(&dns_file)
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .unwrap_or_else(|| json!({}));
    if !dns_json.get("dns").is_some_and(|v| v.is_object()) {
        dns_json["dns"] = json!({});
    }
    if let Some(dns_obj) = dns_json.get_mut("dns").and_then(|v| v.as_object_mut()) {
        dns_obj.insert("servers".to_string(), json!(["127.0.0.53"]));
        dns_obj.entry("queryStrategy".to_string()).or_insert_with(|| json!("UseIP"));
        dns_obj.insert("tag".to_string(), json!("dns-in"));

        if let Some(domain) = proxy_addr.as_deref()
            && domain.parse::<std::net::IpAddr>().is_err()
        {
            let already_pinned = dns_obj
                .get("hosts")
                .and_then(|h| h.as_object())
                .is_some_and(|m| m.contains_key(domain));
            if !already_pinned
                && let Ok(mut addrs) = std::net::ToSocketAddrs::to_socket_addrs(&(domain, 443))
                && let Some(resolved) = addrs.find(|a| a.is_ipv4()).or_else(|| addrs.next())
            {
                let hosts = dns_obj.entry("hosts".to_string()).or_insert_with(|| json!({}));
                if let Some(hosts_map) = hosts.as_object_mut() {
                    hosts_map.insert(domain.to_string(), json!(resolved.ip().to_string()));
                }
            }
        }
    }
    let dns_str = serde_json::to_string_pretty(&dns_json).map_err(|e| format!("Ошибка сериализации dns: {e}"))?;
    atomic_write_file(&dns_file, &dns_str)?;

    // 2. Patch outbounds file (add dns-out if absent)
    let mut out_json = std::fs::read_to_string(&outbounds_file)
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .unwrap_or_else(|| json!({ "outbounds": [] }));
    if let Some(arr) = out_json.get_mut("outbounds").and_then(|v| v.as_array_mut()) {
        let has_dns_out = arr.iter().any(|o| {
            o.get("protocol").and_then(|p| p.as_str()) == Some("dns")
                || o.get("tag").and_then(|t| t.as_str()) == Some("dns-out")
        });
        if !has_dns_out {
            arr.push(json!({ "protocol": "dns", "tag": "dns-out" }));
        }
    }
    let out_str = serde_json::to_string_pretty(&out_json).map_err(|e| format!("Ошибка сериализации outbounds: {e}"))?;
    atomic_write_file(&outbounds_file, &out_str)?;

    // 3. Patch routing file (prepend dns-in -> proxy and port 53 -> dns-out)
    let mut rt_json = std::fs::read_to_string(&routing_file)
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .unwrap_or_else(|| json!({ "routing": { "rules": [] } }));
    if !rt_json.get("routing").is_some_and(|v| v.is_object()) {
        rt_json["routing"] = json!({ "rules": [] });
    }
    if !rt_json["routing"].get("rules").is_some_and(|v| v.is_array()) {
        rt_json["routing"]["rules"] = json!([]);
    }
    if let Some(rules) = rt_json["routing"]["rules"].as_array_mut() {
        let has_port53 = rules.iter().any(|r| {
            r.get("outboundTag").and_then(|t| t.as_str()) == Some("dns-out")
                && (r.get("port").and_then(|p| p.as_u64()) == Some(53)
                    || r.get("port").and_then(|p| p.as_str()) == Some("53"))
        });
        if !has_port53 {
            rules.insert(0, json!({ "port": 53, "outboundTag": "dns-out" }));
        }
        let has_dns_in = rules.iter().any(|r| {
            r.get("inboundTag")
                .and_then(|v| v.as_array())
                .is_some_and(|tags| tags.iter().any(|t| t.as_str() == Some("dns-in")))
        });
        if !has_dns_in {
            rules.insert(0, json!({ "inboundTag": ["dns-in"], "outboundTag": proxy_tag }));
        }
    }
    let rt_str = serde_json::to_string_pretty(&rt_json).map_err(|e| format!("Ошибка сериализации routing: {e}"))?;
    atomic_write_file(&routing_file, &rt_str)?;

    Ok(proxy_tag)
}

fn disable_xray_dov_in_dir(conf_dir: &Path) -> Result<bool, String> {
    let mut changed = false;

    // 1. Reset dns.servers from 127.0.0.53 back to standard DoH by IP (keep hosts, queryStrategy, extra fields)
    let dns_file = find_section_file(conf_dir, "dns", "02_dns.json");
    if let Ok(content) = std::fs::read_to_string(&dns_file)
        && let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&content)
        && let Some(dns_obj) = json.get_mut("dns").and_then(|v| v.as_object_mut())
    {
        let is_dov_server = dns_obj
            .get("servers")
            .and_then(|s| s.as_array())
            .is_some_and(|arr| arr.len() == 1 && arr[0].as_str() == Some("127.0.0.53"));
        if is_dov_server {
            dns_obj.insert(
                "servers".to_string(),
                json!(["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"]),
            );
            let out = serde_json::to_string_pretty(&json).map_err(|e| format!("Ошибка сериализации dns: {e}"))?;
            atomic_write_file(&dns_file, &out)?;
            changed = true;
        }
    }

    // 2. Remove dns-out from outbounds
    for path in sorted_xray_json_files(conf_dir) {
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&content) else {
            continue;
        };
        let mut file_changed = false;

        if let Some(arr) = json.get_mut("outbounds").and_then(|v| v.as_array_mut()) {
            let before = arr.len();
            arr.retain(|o| {
                o.get("protocol").and_then(|p| p.as_str()) != Some("dns")
                    && o.get("tag").and_then(|t| t.as_str()) != Some("dns-out")
            });
            if arr.len() != before {
                file_changed = true;
            }
        }

        if let Some(rules) = json
            .get_mut("routing")
            .and_then(|r| r.get_mut("rules"))
            .and_then(|v| v.as_array_mut())
        {
            let before = rules.len();
            rules.retain(|r| {
                let is_dns_in = r
                    .get("inboundTag")
                    .and_then(|v| v.as_array())
                    .is_some_and(|tags| tags.len() == 1 && tags[0].as_str() == Some("dns-in"));
                let is_port53_dns_out = r.get("outboundTag").and_then(|t| t.as_str()) == Some("dns-out")
                    && (r.get("port").and_then(|p| p.as_u64()) == Some(53)
                        || r.get("port").and_then(|p| p.as_str()) == Some("53"));
                !(is_dns_in || is_port53_dns_out)
            });
            if rules.len() != before {
                file_changed = true;
            }
        }

        if file_changed {
            let out = serde_json::to_string_pretty(&json)
                .map_err(|e| format!("Ошибка сериализации {}: {e}", path.display()))?;
            atomic_write_file(&path, &out)?;
            changed = true;
        }
    }

    Ok(changed)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DovEnableReq {
    #[serde(default)]
    pub outbound_tag: Option<String>,
}

pub async fn post_dns_dov(Json(req): Json<DovEnableReq>) -> impl IntoResponse {
    let tag = req.outbound_tag.clone();
    let res = tokio::task::spawn_blocking(move || {
        enable_xray_dov_in_dir(Path::new(XRAY_CONF_DIR), tag.as_deref())
    })
    .await;
    match res {
        Ok(Ok(proxy_tag)) => {
            log("INFO", format!("DNS-over-VLESS включён (outbound: {proxy_tag})"));
            Json(DnsResponse {
                success: true,
                error: None,
                status: None,
            })
        }
        Ok(Err(e)) => {
            log("ERROR", format!("Ошибка включения DNS-over-VLESS: {e}"));
            Json(DnsResponse {
                success: false,
                error: Some(e),
                status: None,
            })
        }
        Err(e) => Json(DnsResponse {
            success: false,
            error: Some(e.to_string()),
            status: None,
        }),
    }
}

pub async fn delete_dns_dov() -> impl IntoResponse {
    let res = tokio::task::spawn_blocking(|| disable_xray_dov_in_dir(Path::new(XRAY_CONF_DIR))).await;
    match res {
        Ok(Ok(_)) => {
            log("INFO", "DNS-over-VLESS отключён, возвращены стандартные DNS-настройки".into());
            Json(DnsResponse {
                success: true,
                error: None,
                status: None,
            })
        }
        Ok(Err(e)) => {
            log("ERROR", format!("Ошибка отключения DNS-over-VLESS: {e}"));
            Json(DnsResponse {
                success: false,
                error: Some(e),
                status: None,
            })
        }
        Err(e) => Json(DnsResponse {
            success: false,
            error: Some(e.to_string()),
            status: None,
        }),
    }
}

fn has_dhcp_nameserver(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(map) => {
            if map
                .get("service")
                .and_then(|s| s.as_str())
                .is_some_and(|s| s.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("dhcp")))
            {
                return true;
            }
            map.values().any(has_dhcp_nameserver)
        }
        serde_json::Value::Array(items) => items.iter().any(has_dhcp_nameserver),
        _ => false,
    }
}

#[derive(serde::Serialize)]
pub struct DnsResponse {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<DnsStatusFields>,
}

fn get_br0_ip() -> Result<String, String> {
    let output = std::process::Command::new("ip")
        .args(["-4", "a", "s", "br0"])
        .output()
        .map_err(|e| format!("Ошибка выполнения ip: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("inet ")
            && let Some(ip) = rest.split('/').next()
        {
            return Ok(ip.to_string());
        }
    }
    Err("Не удалось получить IP адрес br0".into())
}

async fn fetch_rci(state: &AppState, endpoint: &str) -> Result<serde_json::Value, String> {
    let mut req = state
        .http_client
        .get(format!("http://127.0.0.1:79/rci/show/{endpoint}"))
        .timeout(Duration::from_secs(5));
    if let Some(ref token) = state.rci_token {
        req = req.header("X-Ndma-Tkn", token);
    }

    let response = req
        .send()
        .await
        .map_err(|e| format!("Ошибка запроса RCI ({endpoint}): {e}"))?;
    if !response.status().is_success() {
        return Err(format!("RCI ({endpoint}) вернул {}", response.status()));
    }

    response
        .json()
        .await
        .map_err(|e| format!("Ошибка парсинга RCI ({endpoint}): {e}"))
}

async fn fetch_running_config(state: &AppState) -> Result<String, String> {
    let data = fetch_rci(state, "running-config").await?;
    let lines = data
        .get("message")
        .and_then(|m| m.as_array())
        .ok_or_else(|| "В ответе RCI отсутствует массив 'message'".to_string())?;

    let config_str = lines
        .iter()
        .filter_map(|v| v.as_str())
        .collect::<Vec<&str>>()
        .join("\n");

    Ok(config_str)
}

async fn post_rci_batch(state: &AppState, commands: &[serde_json::Value]) -> Result<serde_json::Value, String> {
    let mut req = state
        .http_client
        .post("http://127.0.0.1:79/rci/")
        .json(commands)
        .timeout(Duration::from_secs(10));

    if let Some(ref token) = state.rci_token {
        req = req.header("X-Ndma-Tkn", token);
    }

    let response = req.send().await.map_err(|e| format!("Ошибка POST RCI batch: {e}"))?;

    if !response.status().is_success() {
        return Err(format!("Ошибка RCI: {}", response.status()));
    }

    response
        .json()
        .await
        .map_err(|e| format!("Ошибка парсинга RCI batch: {e}"))
}

fn find_batch_error(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::Object(map) => {
            if let Some(items) = map.get("status").and_then(|s| s.as_array()) {
                for item in items {
                    if item.get("status").and_then(|s| s.as_str()) == Some("error") {
                        let msg = item
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or("неизвестная ошибка RCI");
                        let extra = format!(
                            "{} {}",
                            item.get("ident").and_then(|v| v.as_str()).unwrap_or(""),
                            item.get("code").and_then(|v| v.as_str()).unwrap_or("")
                        )
                        .trim()
                        .to_string();
                        if extra.is_empty() {
                            return Some(msg.to_string());
                        }
                        return Some(format!("{msg} ({extra})"));
                    }
                }
            }
            for v in map.values() {
                if let Some(e) = find_batch_error(v) {
                    return Some(e);
                }
            }
            None
        }
        serde_json::Value::Array(items) => {
            for item in items {
                if let Some(e) = find_batch_error(item) {
                    return Some(e);
                }
            }
            None
        }
        _ => None,
    }
}

fn check_batch_response(resp: &serde_json::Value, steps: &[&str], ignore: &[(usize, &str)]) -> Result<(), String> {
    let items = resp
        .as_array()
        .ok_or_else(|| "Некорректный ответ RCI batch".to_string())?;
    for (i, item) in items.iter().enumerate() {
        let step = steps.get(i).copied().unwrap_or("?");
        if let Some(err) = find_batch_error(item) {
            if let Some((_, component)) = ignore.iter().find(|(idx, _)| *idx == i) {
                log(
                    "WARN",
                    format!("Не удалось очистить {component} (компонент не установлен?)"),
                );
                continue;
            }
            log("ERROR", format!("DNS: '{step}' — ошибка: {err}"));
            return Err(format!("{step}: {err}"));
        }
    }
    Ok(())
}

fn port_53_inodes(table: &str, protocol: &str) -> Vec<u64> {
    let only_listening = protocol.starts_with("tcp");
    table
        .lines()
        .skip(1)
        .map(|line| line.split_whitespace().collect::<Vec<_>>())
        .filter(|fields| {
            fields.len() >= 10
                && fields[1].ends_with(":0035")
                && if only_listening {
                    fields[3] == "0A"
                } else {
                    fields[2].ends_with(":0000")
                }
        })
        .filter_map(|fields| fields[9].parse::<u64>().ok())
        .filter(|inode| *inode != 0)
        .collect()
}

fn port_53_listener() -> Option<String> {
    let mut sockets = HashSet::new();
    for protocol in ["tcp", "udp", "tcp6", "udp6"] {
        let table = std::fs::read_to_string(format!("/proc/net/{protocol}")).unwrap_or_default();
        sockets.extend(
            port_53_inodes(&table, protocol)
                .into_iter()
                .map(|inode| format!("socket:[{inode}]")),
        );
    }
    if sockets.is_empty() {
        return None;
    }

    let mut names = BTreeSet::new();
    for process in std::fs::read_dir("/proc").ok()?.flatten() {
        let Ok(descriptors) = std::fs::read_dir(process.path().join("fd")) else {
            continue;
        };
        let is_listener = descriptors.flatten().any(|descriptor| {
            std::fs::read_link(descriptor.path()).is_ok_and(|link| sockets.contains(link.to_string_lossy().as_ref()))
        });
        if is_listener {
            let name = std::fs::read_to_string(process.path().join("comm")).unwrap_or_default();
            names.insert(name.trim().to_string());
        }
    }
    if names.is_empty() {
        names.insert("unknown".to_string());
    }
    Some(names.into_iter().collect::<Vec<_>>().join(", "))
}

pub async fn get_dns(State(state): State<AppState>) -> impl IntoResponse {
    let (running, name_servers) = tokio::join!(fetch_running_config(&state), fetch_rci(&state, "ip/name-server"));
    let dns_override = match &running {
        Ok(output) => Some(output.contains("opkg dns-override")),
        Err(e) => {
            log(
                "WARN",
                format!("Не удалось получить running-config RCI для статуса DNS: {e}"),
            );
            None
        }
    };
    let has_provider_nameservers = match &name_servers {
        Ok(data) => has_dhcp_nameserver(data),
        Err(e) => {
            if dns_override.is_some() {
                log("WARN", format!("Не удалось получить ip name-server: {e}"));
                true
            } else {
                false
            }
        }
    };
    let mut port_listener = tokio::task::spawn_blocking(port_53_listener).await.ok().flatten();
    for delay_ms in [1000, 2000] {
        if port_listener.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        port_listener = tokio::task::spawn_blocking(port_53_listener).await.ok().flatten();
    }
    Json(DnsResponse {
        success: true,
        error: None,
        status: Some(parse_dns_status(dns_override, has_provider_nameservers, port_listener)),
    })
}

pub async fn post_dns(State(state): State<AppState>, Json(req): Json<DnsEnableReq>) -> impl IntoResponse {
    let br0_ip = match get_br0_ip() {
        Ok(ip) => ip,
        Err(e) => {
            log("ERROR", e.clone());
            return Json(DnsResponse {
                success: false,
                error: Some(e),
                status: None,
            });
        }
    };

    let mut steps: Vec<(&str, serde_json::Value)> = vec![];
    let mut ignore: Vec<(usize, &str)> = vec![];

    if req.setup_filter {
        ignore.push((steps.len(), "DoH"));
        steps.push((
            "Отключение HTTPS DNS-прокси",
            json!({"dns-proxy": {"https": {"upstream": [{"no": true}]}}}),
        ));
        ignore.push((steps.len(), "DoT"));
        steps.push((
            "Отключение TLS DNS-прокси",
            json!({"dns-proxy": {"tls": {"upstream": [{"no": true}]}}}),
        ));
        steps.push((
            "Сброс системных DNS-серверов",
            json!({"ip": {"name-server": [{"no": true}]}}),
        ));
        steps.push((
            "Установка name-server на br0",
            json!({"ip": {"name-server": [{"address": br0_ip}]}}),
        ));
    }
    steps.push(("Включение opkg dns-override", json!({"opkg": {"dns-override": {}}})));
    steps.push((
        "Сохранение конфигурации",
        json!({"system": {"configuration": {"save": {}}}}),
    ));

    let step_names: Vec<&str> = steps.iter().map(|(s, _)| *s).collect();
    let payload: Vec<serde_json::Value> = steps.into_iter().map(|(_, v)| v).collect();
    match post_rci_batch(&state, &payload).await {
        Ok(resp) => {
            if let Err(e) = check_batch_response(&resp, &step_names, &ignore) {
                return Json(DnsResponse {
                    success: false,
                    error: Some(e),
                    status: None,
                });
            }
        }
        Err(e) => {
            log("ERROR", e.clone());
            return Json(DnsResponse {
                success: false,
                error: Some(e),
                status: None,
            });
        }
    }

    tokio::time::sleep(Duration::from_millis(500)).await;

    if req.core.as_deref() == Some("xray") {
        let conf_file = req.config_file.clone();
        let conf_content = req.config_content.clone();
        let res = tokio::task::spawn_blocking(move || {
            enable_xray_dns_in_dir(
                Path::new(XRAY_CONF_DIR),
                Path::new(XRAY_DNS_DISABLED_BACKUP),
                conf_file.as_deref(),
                &conf_content,
            )
        })
        .await;
        match res {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                log("ERROR", format!("Ошибка включения Xray DNS: {e}"));
                return Json(DnsResponse {
                    success: false,
                    error: Some(e),
                    status: None,
                });
            }
            Err(e) => {
                log("ERROR", format!("Внутренняя ошибка Xray DNS: {e}"));
                return Json(DnsResponse {
                    success: false,
                    error: Some(e.to_string()),
                    status: None,
                });
            }
        }
    } else if !req.config_content.is_empty()
        && let Err(e) = tokio::fs::write(MIHOMO_CONF, &req.config_content).await
    {
        log("ERROR", format!("Ошибка записи {MIHOMO_CONF}: {e}"));
    }

    let message = if req.setup_filter {
        format!("Управление DNS включено, name-server установлен: {br0_ip}:53")
    } else {
        "Управление DNS включено".into()
    };
    log("INFO", message);
    Json(DnsResponse {
        success: true,
        error: None,
        status: None,
    })
}

pub async fn delete_dns(State(state): State<AppState>, Json(req): Json<DnsDeleteReq>) -> impl IntoResponse {
    if req.core.as_deref() == Some("xray") {
        let res = tokio::task::spawn_blocking(|| {
            disable_xray_dns_in_dir(Path::new(XRAY_CONF_DIR), Path::new(XRAY_DNS_DISABLED_BACKUP))
        })
        .await;
        if let Ok(Err(e)) = res {
            log("ERROR", format!("Ошибка отключения Xray DNS: {e}"));
            return Json(DnsResponse {
                success: false,
                error: Some(e),
                status: None,
            });
        }
    }

    let has_br0 = match fetch_running_config(&state).await {
        Ok(output) => {
            let br0_ip = get_br0_ip().unwrap_or_default();
            output.contains(&format!("ip name-server {br0_ip}"))
        }
        Err(_) => false,
    };

    let mut steps: Vec<(&str, serde_json::Value)> = vec![(
        "Отключение opkg dns-override",
        json!({"opkg": {"dns-override": {"no": true}}}),
    )];
    if has_br0 {
        steps.push((
            "Сброс системных DNS-серверов",
            json!({"ip": {"name-server": [{"no": true}]}}),
        ));
        steps.push((
            "Установка name-server на 77.88.8.8",
            json!({"ip": {"name-server": [{"address": "77.88.8.8"}]}}),
        ));
    }
    steps.push((
        "Сохранение конфигурации",
        json!({"system": {"configuration": {"save": {}}}}),
    ));

    let step_names: Vec<&str> = steps.iter().map(|(s, _)| *s).collect();
    let payload: Vec<serde_json::Value> = steps.into_iter().map(|(_, v)| v).collect();
    match post_rci_batch(&state, &payload).await {
        Ok(resp) => {
            if let Err(e) = check_batch_response(&resp, &step_names, &[]) {
                return Json(DnsResponse {
                    success: false,
                    error: Some(e),
                    status: None,
                });
            }
        }
        Err(e) => {
            log("ERROR", e.clone());
            return Json(DnsResponse {
                success: false,
                error: Some(e),
                status: None,
            });
        }
    }

    let message = if has_br0 {
        "Управление DNS отключено, name-server установлен: 77.88.8.8:53"
    } else {
        "Управление DNS отключено"
    };
    log("INFO", message.into());
    Json(DnsResponse {
        success: true,
        error: None,
        status: None,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsTestReq {
    pub domain: String,
    #[serde(default = "default_record_type")]
    pub record_type: String,
    #[serde(default = "default_test_mode")]
    pub mode: String,
    #[serde(default)]
    pub server: Option<String>,
}

fn default_record_type() -> String {
    "A".to_string()
}

fn default_test_mode() -> String {
    "active".to_string()
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct DnsTestAnswer {
    pub name: String,
    #[serde(rename = "type")]
    pub record_type: u16,
    #[serde(rename = "TTL")]
    pub ttl: u32,
    pub data: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsTestResp {
    pub success: bool,
    pub ok: bool,
    pub mode: String,
    pub target: String,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rcode: Option<u8>,
    pub answers: Vec<DnsTestAnswer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn record_type_code(name: &str) -> u16 {
    match name.trim().to_ascii_uppercase().as_str() {
        "A" => 1,
        "NS" => 2,
        "CNAME" => 5,
        "SOA" => 6,
        "PTR" => 12,
        "MX" => 15,
        "TXT" => 16,
        "AAAA" => 28,
        "SRV" => 33,
        "HTTPS" => 65,
        "CAA" => 257,
        _ => 1,
    }
}

fn build_dns_query(domain: &str, qtype: u16, txid: u16) -> Result<Vec<u8>, String> {
    let trimmed = domain.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        return Err("Пустое доменное имя".to_string());
    }
    let mut packet = Vec::with_capacity(64);
    packet.extend_from_slice(&txid.to_be_bytes());
    packet.extend_from_slice(&[0x01, 0x00]); // RD=1
    packet.extend_from_slice(&[0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    for label in trimmed.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err(format!("Некорректная метка домена: {label}"));
        }
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&qtype.to_be_bytes());
    packet.extend_from_slice(&1u16.to_be_bytes()); // IN
    Ok(packet)
}

fn read_dns_name(buf: &[u8], mut offset: usize) -> Option<(String, usize)> {
    let mut labels = Vec::new();
    let mut jumped = false;
    let mut next_offset = offset;
    let mut hops = 0;

    while offset < buf.len() {
        if hops > 32 {
            return None;
        }
        let len = buf[offset];
        if len == 0 {
            if !jumped {
                next_offset = offset + 1;
            }
            break;
        }
        if (len & 0xC0) == 0xC0 {
            if offset + 1 >= buf.len() {
                return None;
            }
            let ptr = (((len & 0x3F) as usize) << 8) | (buf[offset + 1] as usize);
            if !jumped {
                next_offset = offset + 2;
                jumped = true;
            }
            offset = ptr;
            hops += 1;
            continue;
        }
        offset += 1;
        let end = offset + (len as usize);
        if end > buf.len() {
            return None;
        }
        labels.push(String::from_utf8_lossy(&buf[offset..end]).to_string());
        offset = end;
        if !jumped {
            next_offset = offset;
        }
    }
    Some((labels.join("."), next_offset))
}

fn parse_dns_response(buf: &[u8]) -> Result<(u8, Vec<DnsTestAnswer>), String> {
    if buf.len() < 12 {
        return Err("Слишком короткий DNS-ответ".to_string());
    }
    let rcode = buf[3] & 0x0F;
    let qdcount = u16::from_be_bytes([buf[4], buf[5]]) as usize;
    let ancount = u16::from_be_bytes([buf[6], buf[7]]) as usize;

    let mut offset = 12;
    for _ in 0..qdcount {
        let (_, next) = read_dns_name(buf, offset).ok_or("Ошибка разбора секции вопроса DNS")?;
        if next + 4 > buf.len() {
            return Err("Неполная секция вопроса DNS".to_string());
        }
        offset = next + 4;
    }

    let mut answers = Vec::new();
    for _ in 0..ancount {
        let Some((name, next)) = read_dns_name(buf, offset) else {
            break;
        };
        if next + 10 > buf.len() {
            break;
        }
        let rtype = u16::from_be_bytes([buf[next], buf[next + 1]]);
        let ttl = u32::from_be_bytes([buf[next + 4], buf[next + 5], buf[next + 6], buf[next + 7]]);
        let rdlen = u16::from_be_bytes([buf[next + 8], buf[next + 9]]) as usize;
        let rdata_start = next + 10;
        let rdata_end = rdata_start + rdlen;
        if rdata_end > buf.len() {
            break;
        }
        let rdata = &buf[rdata_start..rdata_end];
        let data = match rtype {
            1 if rdata.len() == 4 => std::net::Ipv4Addr::new(rdata[0], rdata[1], rdata[2], rdata[3]).to_string(),
            28 if rdata.len() == 16 => {
                let arr: [u8; 16] = rdata.try_into().unwrap();
                std::net::Ipv6Addr::from(arr).to_string()
            }
            2 | 5 | 12 => read_dns_name(buf, rdata_start)
                .map(|(n, _)| n)
                .unwrap_or_else(|| format!("<{rdlen} bytes>")),
            15 if rdata.len() >= 3 => {
                let pref = u16::from_be_bytes([rdata[0], rdata[1]]);
                let host = read_dns_name(buf, rdata_start + 2)
                    .map(|(n, _)| n)
                    .unwrap_or_default();
                format!("{pref} {host}")
            }
            16 => {
                let mut parts = Vec::new();
                let mut i = 0;
                while i < rdata.len() {
                    let l = rdata[i] as usize;
                    i += 1;
                    if i + l <= rdata.len() {
                        parts.push(String::from_utf8_lossy(&rdata[i..i + l]).to_string());
                        i += l;
                    } else {
                        break;
                    }
                }
                parts.join("")
            }
            _ => format!("<{rdlen} bytes>"),
        };
        answers.push(DnsTestAnswer {
            name,
            record_type: rtype,
            ttl,
            data,
        });
        offset = rdata_end;
    }

    Ok((rcode, answers))
}

async fn query_udp_dns(addr: &str, packet: &[u8]) -> Result<(u8, Vec<DnsTestAnswer>), String> {
    let bind_addr = if addr.starts_with('[') { "[::]:0" } else { "0.0.0.0:0" };
    let sock = tokio::net::UdpSocket::bind(bind_addr)
        .await
        .map_err(|e| format!("Ошибка создания UDP-сокета: {e}"))?;
    sock.connect(addr)
        .await
        .map_err(|e| format!("Не удалось подключиться к {addr}: {e}"))?;
    sock.send(packet)
        .await
        .map_err(|e| format!("Ошибка отправки DNS-запроса: {e}"))?;
    let mut buf = vec![0u8; 4096];
    let n = tokio::time::timeout(Duration::from_secs(4), sock.recv(&mut buf))
        .await
        .map_err(|_| format!("Таймаут ответа от {addr}"))?
        .map_err(|e| format!("Ошибка чтения ответа: {e}"))?;
    parse_dns_response(&buf[..n])
}

async fn query_tcp_dns(addr: &str, packet: &[u8]) -> Result<(u8, Vec<DnsTestAnswer>), String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::time::timeout(Duration::from_secs(4), tokio::net::TcpStream::connect(addr))
        .await
        .map_err(|_| format!("Таймаут TCP-подключения к {addr}"))?
        .map_err(|e| format!("Ошибка TCP-подключения к {addr}: {e}"))?;
    let len = (packet.len() as u16).to_be_bytes();
    stream
        .write_all(&len)
        .await
        .map_err(|e| format!("Ошибка записи длины TCP DNS: {e}"))?;
    stream
        .write_all(packet)
        .await
        .map_err(|e| format!("Ошибка отправки TCP DNS: {e}"))?;
    let mut rlen = [0u8; 2];
    tokio::time::timeout(Duration::from_secs(4), stream.read_exact(&mut rlen))
        .await
        .map_err(|_| format!("Таймаут ответа TCP DNS от {addr}"))?
        .map_err(|e| format!("Ошибка чтения длины ответа TCP DNS: {e}"))?;
    let size = u16::from_be_bytes(rlen) as usize;
    let mut buf = vec![0u8; size];
    tokio::time::timeout(Duration::from_secs(4), stream.read_exact(&mut buf))
        .await
        .map_err(|_| format!("Таймаут тела ответа TCP DNS от {addr}"))?
        .map_err(|e| format!("Ошибка чтения тела TCP DNS: {e}"))?;
    parse_dns_response(&buf)
}

fn ensure_host_port(raw: &str, default_port: u16) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('[') {
        if trimmed.contains("]:") {
            trimmed.to_string()
        } else {
            format!("{trimmed}:{default_port}")
        }
    } else if trimmed.matches(':').count() == 1 {
        trimmed.to_string()
    } else if trimmed.contains(':') {
        format!("[{trimmed}]:{default_port}")
    } else {
        format!("{trimmed}:{default_port}")
    }
}

pub async fn post_dns_test(State(state): State<AppState>, Json(req): Json<DnsTestReq>) -> impl IntoResponse {
    let started = Instant::now();
    let mode = if req.mode == "direct" {
        "direct".to_string()
    } else {
        "active".to_string()
    };
    let qtype = record_type_code(&req.record_type);
    let packet = match build_dns_query(&req.domain, qtype, 0x4b58) {
        Ok(p) => p,
        Err(e) => {
            return Json(DnsTestResp {
                success: true,
                ok: false,
                mode,
                target: req.server.unwrap_or_else(|| "127.0.0.1:53".to_string()),
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: None,
                answers: vec![],
                error: Some(e),
            });
        }
    };

    if mode == "active" {
        let target = "127.0.0.1:53".to_string();
        return match query_udp_dns(&target, &packet).await {
            Ok((rcode, answers)) => Json(DnsTestResp {
                success: true,
                ok: rcode == 0,
                mode,
                target,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: Some(rcode),
                answers,
                error: None,
            }),
            Err(e) => Json(DnsTestResp {
                success: true,
                ok: false,
                mode,
                target,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: None,
                answers: vec![],
                error: Some(e),
            }),
        };
    }

    let raw_server = req.server.unwrap_or_default().trim().to_string();
    if raw_server.is_empty() {
        return Json(DnsTestResp {
            success: true,
            ok: false,
            mode,
            target: String::new(),
            latency_ms: started.elapsed().as_millis() as u64,
            rcode: None,
            answers: vec![],
            error: Some("Укажите адрес DNS-сервера для прямой проверки".to_string()),
        });
    }

    let lower = raw_server.to_ascii_lowercase();
    if lower == "localhost" || lower == "fakedns" {
        return Json(DnsTestResp {
            success: true,
            ok: true,
            mode,
            target: raw_server,
            latency_ms: started.elapsed().as_millis() as u64,
            rcode: Some(0),
            answers: vec![],
            error: Some("Встроенный резолвер Xray проверяется в режиме «Активный DNS»".to_string()),
        });
    }

    if lower.starts_with("https://") || lower.starts_with("https+local://") {
        let url = if lower.starts_with("https+local://") {
            format!("https://{}", &raw_server["https+local://".len()..])
        } else {
            raw_server.clone()
        };
        let resp = state
            .http_client
            .post(&url)
            .timeout(Duration::from_secs(5))
            .header("Content-Type", "application/dns-message")
            .header("Accept", "application/dns-message")
            .body(packet)
            .send()
            .await;
        return match resp {
            Ok(r) if r.status().is_success() => match r.bytes().await {
                Ok(bytes) => match parse_dns_response(&bytes) {
                    Ok((rcode, answers)) => Json(DnsTestResp {
                        success: true,
                        ok: rcode == 0,
                        mode,
                        target: raw_server,
                        latency_ms: started.elapsed().as_millis() as u64,
                        rcode: Some(rcode),
                        answers,
                        error: None,
                    }),
                    Err(e) => Json(DnsTestResp {
                        success: true,
                        ok: false,
                        mode,
                        target: raw_server,
                        latency_ms: started.elapsed().as_millis() as u64,
                        rcode: None,
                        answers: vec![],
                        error: Some(e),
                    }),
                },
                Err(e) => Json(DnsTestResp {
                    success: true,
                    ok: false,
                    mode,
                    target: raw_server,
                    latency_ms: started.elapsed().as_millis() as u64,
                    rcode: None,
                    answers: vec![],
                    error: Some(format!("Ошибка чтения DoH-ответа: {e}")),
                }),
            },
            Ok(r) => Json(DnsTestResp {
                success: true,
                ok: false,
                mode,
                target: raw_server,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: None,
                answers: vec![],
                error: Some(format!("DoH-сервер вернул HTTP {}", r.status())),
            }),
            Err(e) => Json(DnsTestResp {
                success: true,
                ok: false,
                mode,
                target: raw_server,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: None,
                answers: vec![],
                error: Some(format!("Ошибка DoH-запроса: {e}")),
            }),
        };
    }

    if let Some(rest) = raw_server
        .strip_prefix("tcp+local://")
        .or_else(|| raw_server.strip_prefix("tcp://"))
    {
        let addr = ensure_host_port(rest, 53);
        return match query_tcp_dns(&addr, &packet).await {
            Ok((rcode, answers)) => Json(DnsTestResp {
                success: true,
                ok: rcode == 0,
                mode,
                target: raw_server,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: Some(rcode),
                answers,
                error: None,
            }),
            Err(e) => Json(DnsTestResp {
                success: true,
                ok: false,
                mode,
                target: raw_server,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: None,
                answers: vec![],
                error: Some(e),
            }),
        };
    }

    if let Some(rest) = raw_server
        .strip_prefix("tls+local://")
        .or_else(|| raw_server.strip_prefix("tls://"))
    {
        let addr = ensure_host_port(rest, 853);
        let conn = tokio::time::timeout(Duration::from_secs(4), tokio::net::TcpStream::connect(&addr)).await;
        return match conn {
            Ok(Ok(_)) => Json(DnsTestResp {
                success: true,
                ok: true,
                mode,
                target: raw_server,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: Some(0),
                answers: vec![],
                error: None,
            }),
            Ok(Err(e)) => Json(DnsTestResp {
                success: true,
                ok: false,
                mode,
                target: raw_server,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: None,
                answers: vec![],
                error: Some(format!("TCP/853 недоступен ({addr}): {e}")),
            }),
            Err(_) => Json(DnsTestResp {
                success: true,
                ok: false,
                mode,
                target: raw_server,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: None,
                answers: vec![],
                error: Some(format!("Таймаут подключения к DoT {addr}")),
            }),
        };
    }

    if let Some(rest) = raw_server
        .strip_prefix("quic+local://")
        .or_else(|| raw_server.strip_prefix("quic://"))
    {
        let addr = ensure_host_port(rest, 853);
        let probe = tokio::net::UdpSocket::bind("0.0.0.0:0").await;
        return match probe {
            Ok(sock) => match sock.connect(&addr).await {
                Ok(()) => Json(DnsTestResp {
                    success: true,
                    ok: true,
                    mode,
                    target: raw_server,
                    latency_ms: started.elapsed().as_millis() as u64,
                    rcode: Some(0),
                    answers: vec![],
                    error: Some("UDP-маршрут к DoQ-порту доступен (полный QUIC handshake проверяется в активном DNS)".to_string()),
                }),
                Err(e) => Json(DnsTestResp {
                    success: true,
                    ok: false,
                    mode,
                    target: raw_server,
                    latency_ms: started.elapsed().as_millis() as u64,
                    rcode: None,
                    answers: vec![],
                    error: Some(format!("DoQ-адрес {addr} недоступен: {e}")),
                }),
            },
            Err(e) => Json(DnsTestResp {
                success: true,
                ok: false,
                mode,
                target: raw_server,
                latency_ms: started.elapsed().as_millis() as u64,
                rcode: None,
                answers: vec![],
                error: Some(format!("Ошибка UDP-сокета: {e}")),
            }),
        };
    }

    let udp_target = raw_server
        .strip_prefix("udp://")
        .unwrap_or(&raw_server);
    let addr = ensure_host_port(udp_target, 53);
    match query_udp_dns(&addr, &packet).await {
        Ok((rcode, answers)) => Json(DnsTestResp {
            success: true,
            ok: rcode == 0,
            mode,
            target: raw_server,
            latency_ms: started.elapsed().as_millis() as u64,
            rcode: Some(rcode),
            answers,
            error: None,
        }),
        Err(e) => Json(DnsTestResp {
            success: true,
            ok: false,
            mode,
            target: raw_server,
            latency_ms: started.elapsed().as_millis() as u64,
            rcode: None,
            answers: vec![],
            error: Some(e),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn xray_dov_enable_and_disable_without_backup() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("xkeen_xray_dov_test_{}_{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let orig_dns = r#"{"dns":{"servers":["https://1.1.1.1/dns-query"]}}"#;
        let orig_out = r#"{"outbounds":[{"protocol":"vless","tag":"vless-reality"},{"protocol":"freedom","tag":"direct"}]}"#;
        let orig_rt = r#"{"routing":{"rules":[{"network":"tcp,udp","outboundTag":"direct"}]}}"#;
        std::fs::write(dir.join("02_dns.json"), orig_dns).unwrap();
        std::fs::write(dir.join("04_outbounds.json"), orig_out).unwrap();
        std::fs::write(dir.join("05_routing.json"), orig_rt).unwrap();

        assert!(!is_xray_dov_active(&dir));
        let tag = enable_xray_dov_in_dir(&dir, None).unwrap();
        assert_eq!(tag, "vless-reality");
        assert!(is_xray_dov_active(&dir));

        let patched_dns: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("02_dns.json")).unwrap()).unwrap();
        assert_eq!(patched_dns["dns"]["servers"], json!(["127.0.0.53"]));
        assert_eq!(patched_dns["dns"]["tag"], "dns-in");

        let patched_out: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("04_outbounds.json")).unwrap()).unwrap();
        assert!(patched_out["outbounds"].as_array().unwrap().iter().any(|o| o["tag"] == "dns-out"));

        let patched_rt: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("05_routing.json")).unwrap()).unwrap();
        assert_eq!(patched_rt["routing"]["rules"][0]["outboundTag"], "vless-reality");
        assert_eq!(patched_rt["routing"]["rules"][1]["outboundTag"], "dns-out");

        // Disable resets to standard DoH by IP and removes dns-out / DoV rules without any backup file
        assert!(disable_xray_dov_in_dir(&dir).unwrap());
        assert!(!is_xray_dov_active(&dir));

        let restored_dns: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("02_dns.json")).unwrap()).unwrap();
        assert_eq!(
            restored_dns["dns"]["servers"],
            json!(["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"])
        );
        let restored_out: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("04_outbounds.json")).unwrap()).unwrap();
        assert_eq!(restored_out["outbounds"].as_array().unwrap().len(), 2);
        let restored_rt: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("05_routing.json")).unwrap()).unwrap();
        assert_eq!(restored_rt["routing"]["rules"].as_array().unwrap().len(), 1);
        assert_eq!(restored_rt["routing"]["rules"][0]["outboundTag"], "direct");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn xray_dns_disable_and_restore_preserves_other_inbounds_and_dns_config() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("xkeen_xray_dns_test_{}_{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let backup = dir.join("disabled_backup.json");

        let dns_file = dir.join("02_dns.json");
        std::fs::write(
            &dns_file,
            r#"{"dns":{"tag":"dns-in","servers":["1.1.1.1"],"customField":true}}"#,
        )
        .unwrap();
        let inbounds_file = dir.join("03_inbounds.json");
        std::fs::write(
            &inbounds_file,
            r#"{"inbounds":[{"protocol":"tunnel","port":53,"tag":"dns"},{"protocol":"tunnel","port":1181,"tag":"tproxy"}]}"#,
        )
        .unwrap();

        let before = inspect_xray_dns_dir(&dir);
        assert_eq!(before.dns_file.as_deref(), Some(dns_file.as_path()));
        assert_eq!(before.inbound_53_file.as_deref(), Some(inbounds_file.as_path()));

        assert!(disable_xray_dns_in_dir(&dir, &backup).unwrap());
        let after_disable = inspect_xray_dns_dir(&dir);
        assert_eq!(after_disable.dns_file.as_deref(), Some(dns_file.as_path()));
        assert!(after_disable.inbound_53_file.is_none());

        // tproxy inbound and dns config must remain intact
        let inb_raw = std::fs::read_to_string(&inbounds_file).unwrap();
        let inb_json: serde_json::Value = serde_json::from_str(&inb_raw).unwrap();
        assert_eq!(inb_json["inbounds"].as_array().unwrap().len(), 1);
        assert_eq!(inb_json["inbounds"][0]["tag"], "tproxy");

        // re-enable restores the exact port-53 inbound
        enable_xray_dns_in_dir(&dir, &backup, None, "").unwrap();
        let after_enable = inspect_xray_dns_dir(&dir);
        assert_eq!(after_enable.inbound_53_file.as_deref(), Some(inbounds_file.as_path()));
        assert!(!backup.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn builds_and_parses_dns_a_query_and_response() {
        let query = build_dns_query("example.com", 1, 0x1234).unwrap();
        assert_eq!(&query[0..2], &[0x12, 0x34]);

        // Minimal synthetic DNS A response for example.com -> 93.184.216.34
        let mut resp = query.clone();
        resp[2] = 0x81; // QR=1, RD=1
        resp[3] = 0x80; // RA=1, RCODE=0
        resp[6] = 0x00;
        resp[7] = 0x01; // ANCOUNT=1
        resp.extend_from_slice(&[
            0xC0, 0x0C, // name ptr to offset 12
            0x00, 0x01, // TYPE A
            0x00, 0x01, // CLASS IN
            0x00, 0x00, 0x00, 0x3C, // TTL 60
            0x00, 0x04, // RDLENGTH 4
            93, 184, 216, 34,
        ]);
        let (rcode, answers) = parse_dns_response(&resp).unwrap();
        assert_eq!(rcode, 0);
        assert_eq!(answers.len(), 1);
        assert_eq!(answers[0].name, "example.com");
        assert_eq!(answers[0].data, "93.184.216.34");
        assert_eq!(answers[0].ttl, 60);
    }

    #[test]
    fn batch_payload_enable_with_filter_shape() {
        let br0_ip = "192.168.1.1";
        let payload = [
            json!({"dns-proxy": {"https": {"upstream": [{"no": true}]}}}),
            json!({"dns-proxy": {"tls": {"upstream": [{"no": true}]}}}),
            json!({"ip": {"name-server": [{"no": true}]}}),
            json!({"ip": {"name-server": [{"address": br0_ip}]}}),
            json!({"opkg": {"dns-override": {}}}),
            json!({"system": {"configuration": {"save": {}}}}),
        ];
        assert_eq!(payload.len(), 6);
        assert_eq!(payload[3]["ip"]["name-server"][0]["address"], json!(br0_ip));
        assert_eq!(payload[5]["system"]["configuration"]["save"], json!({}));
    }

    #[test]
    fn finds_nested_batch_error() {
        let ok = json!([{}, {"status": [{"status": "message", "message": "saving (http/rci)."}]}]);
        assert!(find_batch_error(&ok[0]).is_none());
        assert!(find_batch_error(&ok[1]).is_none());

        let nested = json!({"system": {"configuration": {"save": {"status": [{"status": "error", "code": "1", "ident": "X", "message": "boom"}]}}}});
        assert_eq!(find_batch_error(&nested), Some("boom (X 1)".to_string()));
    }

    #[test]
    fn check_ignores_optional_components() {
        let steps = ["DoH", "DoT", "save"];
        let one_error = json!([
            {"status": [{"status": "error", "message": "no such command"}]},
            {},
            {},
        ]);
        assert!(check_batch_response(&one_error, &steps, &[]).is_err());
        assert!(check_batch_response(&one_error, &steps, &[(0, "DoH")]).is_ok());

        let two_errors = json!([
            {"status": [{"status": "error", "message": "absent"}]},
            {"status": [{"status": "error", "message": "absent"}]},
            {},
        ]);
        assert!(check_batch_response(&two_errors, &steps, &[(0, "DoH")]).is_err());
        assert!(check_batch_response(&two_errors, &steps, &[(0, "DoH"), (1, "DoT")]).is_ok());
    }

    #[test]
    fn handles_real_missing_component_response() {
        let resp = json!([
            {"ip": {"name-server": [{"status": [{"status": "message", "code": "22544390", "ident": "Dns::Manager", "message": "static IPv4 name server list cleared."}]}]}},
            {"dns-proxy": {"tlss": {"upstream": [{}], "status": [{"status": "error", "code": "1179781", "ident": "Core::Configurator", "message": "not found: \"dns-proxy/tlss/upstream\" [admin]."}]}}},
            {"dns-proxy": {"https": {"upstream": [{"status": [{"status": "message", "code": "22610920", "ident": "Dns::Secure::ManagerDoh", "message": "DNS-over-HTTPS name servers cleared."}]}]}}},
            {"system": {"configuration": {"save": {"status": [{"status": "message", "code": "8912996", "ident": "Core::System::StartupConfig", "message": "saving (http/rci)."}]}}}}
        ]);
        let steps = ["name-server", "tls-upstream", "https-upstream", "save"];

        assert!(check_batch_response(&resp, &steps, &[(1, "DoT")]).is_ok());

        let err = check_batch_response(&resp, &steps, &[]).unwrap_err();
        assert!(err.contains("tls-upstream"), "unexpected: {err}");
        assert!(err.contains("not found"), "unexpected: {err}");
    }

    const TABLE_HEADER: &str =
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    const UNCONNECTED_REMOTE: &str = "00000000:0000";

    fn table_row(local: &str, remote: &str, state: &str, inode: u64) -> String {
        format!(
            "   0: {local} {remote} {state} 00000000:00000000 00:00000000 00000000     0        0 {inode} 1 0000000000000000 100 0 0 10 0\n"
        )
    }

    #[test]
    fn parses_tcp_listening_port_53() {
        let table = [
            TABLE_HEADER.to_string(),
            table_row("00000000:0035", UNCONNECTED_REMOTE, "0A", 12345),
            table_row("0100007F:0035", UNCONNECTED_REMOTE, "0A", 0),
            table_row("0100007F:01BB", UNCONNECTED_REMOTE, "0A", 99999),
            table_row("0100007F:0035", UNCONNECTED_REMOTE, "01", 555),
        ]
        .concat();
        assert_eq!(port_53_inodes(&table, "tcp"), vec![12345]);
    }

    #[test]
    fn parses_udp_only_unconnected() {
        let table = [
            TABLE_HEADER.to_string(),
            table_row("00000000:0035", UNCONNECTED_REMOTE, "07", 777),
            table_row("0100007F:0035", "0100007F:DDB0", "01", 888),
        ]
        .concat();
        assert_eq!(port_53_inodes(&table, "udp6"), vec![777]);
    }

    #[test]
    fn detects_dhcp_nameservers() {
        let resp = json!([{"show": {"ip": {"name-server": {"server": [
            {"address": "192.168.1.1", "domain": "", "global": 0, "service": "Dns::Manager", "interface": ""},
            {"address": "62.112.106.130", "domain": "", "global": 65280, "service": "Dhcp::Client-GigabitEthernet1", "interface": "GigabitEthernet1"},
            {"address": "62.112.113.170", "domain": "", "global": 65280, "service": "Dhcp::Client-GigabitEthernet1", "interface": "GigabitEthernet1"},
        ]}}}}]);
        assert!(has_dhcp_nameserver(&resp));

        let static_only = json!([{"show": {"ip": {"name-server": {"server": [
            {"address": "192.168.1.1", "domain": "", "global": 0, "service": "Dns::Manager", "interface": ""},
            {"address": "77.88.8.8", "domain": "", "global": 0, "service": "Dns::Manager", "interface": ""},
        ]}}}}]);
        assert!(!has_dhcp_nameserver(&static_only));

        assert!(!has_dhcp_nameserver(&json!([])));
        assert!(!has_dhcp_nameserver(&json!({})));
        assert!(!has_dhcp_nameserver(&json!([{"show": {"ip": {}}}])));
        assert!(!has_dhcp_nameserver(&json!([{"service": 42}])));
    }
}
