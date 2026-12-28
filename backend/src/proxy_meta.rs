use crate::types::MIHOMO_CONF;
use axum::response::{IntoResponse, Json};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use yaml_rust2::{Yaml, YamlLoader};

const MIHOMO_BASE_DIR: &str = "/opt/etc/mihomo";

#[derive(Debug, Clone, Serialize, Default)]
pub struct ProxyMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network: Option<String>,
    pub smux: bool,
    pub xmux: bool,
    pub tfo: bool,
    pub mptcp: bool,
}

fn yaml_get<'a>(node: &'a Yaml, key: &str) -> Option<&'a Yaml> {
    match node {
        Yaml::Hash(map) => map.get(&Yaml::String(key.to_string())),
        _ => None,
    }
}

fn yaml_str<'a>(node: &'a Yaml, key: &str) -> Option<&'a str> {
    yaml_get(node, key).and_then(|v| v.as_str())
}

fn yaml_bool(node: &Yaml, key: &str) -> bool {
    yaml_get(node, key).and_then(|v| v.as_bool()).unwrap_or(false)
}

fn has_enabled_xmux(proxy: &Yaml) -> bool {
    if let Some(xmux) = yaml_get(proxy, "xmux") {
        if let Some(enabled) = yaml_get(xmux, "enabled").and_then(|v| v.as_bool()) {
            return enabled;
        }
        if matches!(xmux, Yaml::Hash(m) if !m.is_empty()) {
            return true;
        }
        if xmux.as_bool() == Some(true) {
            return true;
        }
    }
    if let Some(xhttp) = yaml_get(proxy, "xhttp-opts") {
        if let Some(reuse) = yaml_get(xhttp, "reuse-settings") {
            if let Some(enabled) = yaml_get(reuse, "enabled").and_then(|v| v.as_bool()) {
                return enabled;
            }
            if matches!(reuse, Yaml::Hash(m) if !m.is_empty()) {
                return true;
            }
        }
        if let Some(xmux) = yaml_get(xhttp, "xmux") {
            if let Some(enabled) = yaml_get(xmux, "enabled").and_then(|v| v.as_bool()) {
                return enabled;
            }
            if matches!(xmux, Yaml::Hash(m) if !m.is_empty()) {
                return true;
            }
        }
    }
    false
}

fn infer_network(proxy_type: &str, explicit: Option<&str>) -> Option<String> {
    if let Some(net) = explicit.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()) {
        return Some(net);
    }
    match proxy_type {
        "hysteria2" | "hysteria" | "tuic" | "wireguard" | "mieru" => Some("udp".to_string()),
        "vless" | "vmess" | "trojan" | "ss" | "shadowsocks" | "ssr" | "socks5" | "http" | "anytls" => {
            Some("tcp".to_string())
        }
        _ => None,
    }
}

fn collect_proxies(node: &Yaml, out: &mut HashMap<String, ProxyMeta>) {
    let Some(list) = node.as_vec() else { return };
    for proxy in list {
        let Some(name) = yaml_str(proxy, "name").map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let proxy_type = yaml_str(proxy, "type").unwrap_or("").trim().to_ascii_lowercase();
        let network = infer_network(&proxy_type, yaml_str(proxy, "network"));
        let smux = yaml_get(proxy, "smux")
            .map(|s| yaml_bool(s, "enabled"))
            .unwrap_or(false);
        let xmux = has_enabled_xmux(proxy);
        let tfo = yaml_bool(proxy, "tfo");
        let mptcp = yaml_bool(proxy, "mptcp");
        out.insert(
            name.to_string(),
            ProxyMeta {
                network,
                smux,
                xmux,
                tfo,
                mptcp,
            },
        );
    }
}

fn resolve_provider_path(raw: &str) -> PathBuf {
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        Path::new(MIHOMO_BASE_DIR).join(p)
    }
}

fn load_meta_map() -> HashMap<String, ProxyMeta> {
    let mut out = HashMap::new();
    let Ok(content) = fs::read_to_string(MIHOMO_CONF) else {
        return out;
    };
    let Ok(docs) = YamlLoader::load_from_str(&content) else {
        return out;
    };
    let Some(doc) = docs.first() else {
        return out;
    };

    if let Some(proxies) = yaml_get(doc, "proxies") {
        collect_proxies(proxies, &mut out);
    }

    if let Some(Yaml::Hash(providers)) = yaml_get(doc, "proxy-providers") {
        for (_name, provider) in providers {
            if let Some(payload) = yaml_get(provider, "payload") {
                collect_proxies(payload, &mut out);
            }
            if let Some(raw_path) = yaml_str(provider, "path") {
                let path = resolve_provider_path(raw_path);
                if let Ok(pcontent) = fs::read_to_string(&path) {
                    if let Ok(pdocs) = YamlLoader::load_from_str(&pcontent) {
                        if let Some(pdoc) = pdocs.first() {
                            if let Some(proxies) = yaml_get(pdoc, "proxies") {
                                collect_proxies(proxies, &mut out);
                            }
                        }
                    }
                }
            }
        }
    }

    out
}

pub async fn get_proxy_meta() -> impl IntoResponse {
    let meta = tokio::task::spawn_blocking(load_meta_map)
        .await
        .unwrap_or_default();
    Json(serde_json::json!({
        "success": true,
        "meta": meta,
    }))
}
