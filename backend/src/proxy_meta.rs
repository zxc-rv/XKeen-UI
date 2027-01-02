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
    pub finalmask: bool,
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

fn has_enabled_finalmask(proxy: &Yaml) -> bool {
    let Some(fm) = yaml_get(proxy, "finalmask") else {
        return false;
    };
    if let Some(enabled) = yaml_get(fm, "enabled").and_then(|v| v.as_bool()) {
        return enabled;
    }
    if fm.as_bool() == Some(true) {
        return true;
    }
    matches!(fm, Yaml::Hash(m) if !m.is_empty())
        || matches!(fm, Yaml::Array(a) if !a.is_empty())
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
        let finalmask = has_enabled_finalmask(proxy);
        let tfo = yaml_bool(proxy, "tfo");
        let mptcp = yaml_bool(proxy, "mptcp");
        out.insert(
            name.to_string(),
            ProxyMeta {
                network,
                smux,
                xmux,
                finalmask,
                tfo,
                mptcp,
            },
        );
    }
}

fn resolve_provider_path(raw: &str, base_dir: &Path) -> PathBuf {
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        base_dir.join(p)
    }
}

fn resolve_provider_file_path(provider: &Yaml, base_dir: &Path) -> Option<PathBuf> {
    if let Some(raw_path) = yaml_str(provider, "path") {
        let trimmed = raw_path.trim();
        if !trimmed.is_empty() {
            return Some(resolve_provider_path(trimmed, base_dir));
        }
    }
    let url = yaml_str(provider, "url").filter(|u| !u.trim().is_empty())?;
    Some(base_dir.join("proxies").join(format!("{:x}", md5::compute(url))))
}

fn parse_quoted_str(s: &str) -> Option<&str> {
    let s = s.trim();
    if s.len() >= 2 && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\''))) {
        Some(&s[1..s.len() - 1])
    } else {
        None
    }
}

fn parse_override_name_rename(expr: &str) -> Option<(String, String)> {
    let (lhs, rhs) = expr.split_once(")=").or_else(|| expr.split_once(") ="))?;
    let new_name = parse_quoted_str(rhs)?;
    let (_, after_eq) = lhs.split_once(".name")?;
    let (_, after_cmp) = after_eq.split_once("==")?;
    let (old_part, _) = after_cmp.split_once(')')?;
    let old_name = parse_quoted_str(old_part)?;
    Some((old_name.to_string(), new_name.to_string()))
}

fn apply_provider_overrides(provider: &Yaml, map: &mut HashMap<String, ProxyMeta>) {
    let Some(override_cfg) = yaml_get(provider, "override") else {
        return;
    };

    let prefix = yaml_str(override_cfg, "additional-prefix").unwrap_or("");
    let suffix = yaml_str(override_cfg, "additional-suffix").unwrap_or("");
    if !prefix.is_empty() || !suffix.is_empty() {
        let renamed: HashMap<String, ProxyMeta> = map
            .drain()
            .map(|(k, v)| (format!("{prefix}{k}{suffix}"), v))
            .collect();
        *map = renamed;
    }

    if let Some(exprs) = yaml_get(override_cfg, "override-expr").and_then(|v| v.as_vec()) {
        for expr in exprs {
            if let Some(expr_str) = expr.as_str()
                && let Some((old_name, new_name)) = parse_override_name_rename(expr_str)
                && let Some(meta) = map.remove(&old_name)
            {
                map.insert(new_name, meta);
            }
        }
    }
}

fn load_meta_map_from(config_path: &Path, base_dir: &Path) -> HashMap<String, ProxyMeta> {
    let mut out = HashMap::new();
    let Ok(content) = fs::read_to_string(config_path) else {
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
            let mut provider_map = HashMap::new();
            if let Some(payload) = yaml_get(provider, "payload") {
                collect_proxies(payload, &mut provider_map);
            }
            if let Some(path) = resolve_provider_file_path(provider, base_dir)
                && let Ok(pcontent) = fs::read_to_string(&path)
                && let Ok(pdocs) = YamlLoader::load_from_str(&pcontent)
                && let Some(pdoc) = pdocs.first()
                && let Some(proxies) = yaml_get(pdoc, "proxies")
            {
                collect_proxies(proxies, &mut provider_map);
            }
            apply_provider_overrides(provider, &mut provider_map);
            out.extend(provider_map);
        }
    }

    out
}

fn load_meta_map() -> HashMap<String, ProxyMeta> {
    load_meta_map_from(Path::new(MIHOMO_CONF), Path::new(MIHOMO_BASE_DIR))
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "xkeen_ui_proxy_meta_{label}_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn scans_explicit_path_and_default_md5_provider_without_extension() {
        let base_dir = make_temp_dir("two_providers");
        let providers_dir = base_dir.join("proxy_providers");
        let proxies_cache_dir = base_dir.join("proxies");
        fs::create_dir_all(&providers_dir).unwrap();
        fs::create_dir_all(&proxies_cache_dir).unwrap();

        let sub1_path = providers_dir.join("sub1.yaml");
        fs::write(
            &sub1_path,
            r#"
proxies:
  - name: sub1-vless-ws
    type: vless
    network: ws
    smux:
      enabled: true
"#,
        )
        .unwrap();

        let sub2_url = "https://example.com/subscription/no-path";
        let sub2_hash = format!("{:x}", md5::compute(sub2_url));
        let sub2_path = proxies_cache_dir.join(&sub2_hash);
        fs::write(
            &sub2_path,
            r#"
proxies:
  - name: sub2-hy2
    type: hysteria2
    mptcp: true
  - name: sub2-xhttp
    type: vless
    network: xhttp
    xhttp-opts:
      reuse-settings:
        max-concurrency: 4
"#,
        )
        .unwrap();

        let sub3_url = "https://example.com/subscription/empty-path";
        let sub3_hash = format!("{:x}", md5::compute(sub3_url));
        let sub3_path = proxies_cache_dir.join(&sub3_hash);
        fs::write(
            &sub3_path,
            r#"
proxies:
  - name: sub3-trojan
    type: trojan
    tfo: true
"#,
        )
        .unwrap();

        let config_path = base_dir.join("config.yaml");
        fs::write(
            &config_path,
            format!(
                r#"
proxy-providers:
  sub1:
    type: http
    url: https://example.com/subscription/with-path
    path: ./proxy_providers/sub1.yaml
  sub2:
    type: http
    url: {sub2_url}
  sub3:
    type: http
    url: {sub3_url}
    path: ""
  sub4-inline:
    type: inline
    payload:
      - name: inline-ss
        type: ss
"#
            ),
        )
        .unwrap();

        let meta = load_meta_map_from(&config_path, &base_dir);
        assert_eq!(meta.len(), 5);

        let sub1 = meta.get("sub1-vless-ws").expect("sub1 missing");
        assert_eq!(sub1.network.as_deref(), Some("ws"));
        assert!(sub1.smux);
        assert!(!sub1.xmux);

        let sub2_hy2 = meta.get("sub2-hy2").expect("sub2-hy2 missing");
        assert_eq!(sub2_hy2.network.as_deref(), Some("udp"));
        assert!(sub2_hy2.mptcp);

        let sub2_xhttp = meta.get("sub2-xhttp").expect("sub2-xhttp missing");
        assert_eq!(sub2_xhttp.network.as_deref(), Some("xhttp"));
        assert!(sub2_xhttp.xmux);

        let sub3 = meta.get("sub3-trojan").expect("sub3 missing");
        assert_eq!(sub3.network.as_deref(), Some("tcp"));
        assert!(sub3.tfo);

        let inline = meta.get("inline-ss").expect("inline missing");
        assert_eq!(inline.network.as_deref(), Some("tcp"));

        let _ = fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn resolve_provider_file_path_handles_absolute_relative_and_missing_path() {
        let base_dir = Path::new("/opt/etc/mihomo");
        let docs = YamlLoader::load_from_str(
            r#"
abs:
  path: /custom/dir/p.yaml
  url: https://example.com/a
rel:
  path: ./sub/p.yaml
  url: https://example.com/b
md5_only:
  url: https://example.com/c
neither:
  type: http
"#,
        )
        .unwrap();
        let doc = &docs[0];

        assert_eq!(
            resolve_provider_file_path(yaml_get(doc, "abs").unwrap(), base_dir),
            Some(PathBuf::from("/custom/dir/p.yaml"))
        );
        assert_eq!(
            resolve_provider_file_path(yaml_get(doc, "rel").unwrap(), base_dir),
            Some(base_dir.join("./sub/p.yaml"))
        );
        assert_eq!(
            resolve_provider_file_path(yaml_get(doc, "md5_only").unwrap(), base_dir),
            Some(
                base_dir
                    .join("proxies")
                    .join(format!("{:x}", md5::compute("https://example.com/c")))
            )
        );
        assert_eq!(
            resolve_provider_file_path(yaml_get(doc, "neither").unwrap(), base_dir),
            None
        );
    }
}
