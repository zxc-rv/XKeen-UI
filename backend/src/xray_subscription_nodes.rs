use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub const FINGERPRINTS: &[&str] = &["chrome", "firefox", "safari", "iOS", "android", "edge", "360", "qq", "random"];

pub fn apply_fingerprint(node: &mut Value, fingerprint: &str) {
    if fingerprint == "inherit" {
        return;
    }
    let Some(stream) = node.get_mut("streamSettings") else {
        return;
    };
    if !stream.is_object() {
        return;
    }
    set_stream_fingerprint(stream, fingerprint);
    if stream["network"] == "xhttp"
        && let Some(download) = stream.pointer_mut("/xhttpSettings/extra/downloadSettings")
    {
        set_stream_fingerprint(download, fingerprint);
    }
}

fn set_stream_fingerprint(stream: &mut Value, fingerprint: &str) {
    let section = match stream.get("security").and_then(Value::as_str) {
        Some("tls") => "tlsSettings",
        Some("reality") => "realitySettings",
        _ => return,
    };
    if let Some(fields) = stream.as_object_mut() {
        let security = fields.entry(section).or_insert_with(|| serde_json::json!({}));
        if let Some(settings) = security.as_object_mut() {
            settings.insert("fingerprint".into(), fingerprint.into());
        }
    }
}

/// A subscription identity uses the protocol, endpoint, and authentication material.
/// Mutable display, TLS, REALITY, and transport settings deliberately do not participate.
pub fn stable_identity(node: &Value) -> Option<String> {
    let protocol = node.get("protocol")?.as_str()?;
    let settings = node.get("settings")?;
    for key in ["vnext", "servers"] {
        if let Some(servers) = settings
            .get(key)
            .and_then(Value::as_array)
            .filter(|servers| servers.len() > 1)
        {
            let mut endpoints = servers.clone();
            for endpoint in &mut endpoints {
                if let Some(address) = endpoint.get("address").and_then(Value::as_str) {
                    endpoint["address"] = address.trim().into();
                }
            }
            endpoints.sort_by_cached_key(|endpoint| serde_json::to_string(endpoint).unwrap_or_default());
            let material = serde_json::to_vec(&serde_json::json!({
                "protocol": protocol,
                "servers": endpoints,
            }))
            .ok()?;
            return Some(format!("node-v2:{:x}", md5::compute(material)));
        }
    }
    let (endpoint, auth) = if let Some(server) = settings.pointer("/vnext/0") {
        let users = server.get("users")?.as_array()?;
        let auth: Vec<_> = users
            .iter()
            .map(|user| {
                serde_json::json!({
                    "id": user.get("id"),
                    "email": user.get("email"),
                    "flow": user.get("flow"),
                    "encryption": user.get("encryption"),
                    "alterId": user.get("alterId"),
                })
            })
            .collect();
        (server, serde_json::Value::Array(auth))
    } else if let Some(server) = settings.pointer("/servers/0") {
        let auth = serde_json::json!({
            "method": server.get("method"),
            "password": server.get("password"),
            "users": server.get("users"),
        });
        (server, auth)
    } else {
        let auth = serde_json::json!({
            "id": settings.get("id"),
            "method": settings.get("method"),
            "password": settings.get("password"),
            "hysteriaAuth": node.pointer("/streamSettings/hysteriaSettings/auth"),
        });
        (settings, auth)
    };
    let address = endpoint.get("address")?.as_str()?.trim();
    let port = endpoint.get("port")?.as_u64()?;
    if address.is_empty() || port == 0 {
        return None;
    }
    let material = serde_json::to_vec(&serde_json::json!({
        "protocol": protocol,
        "address": address,
        "port": port,
        "auth": auth,
    }))
    .ok()?;
    Some(format!("node-v1:{:x}", md5::compute(material)))
}

pub fn subscription_identities(
    nodes: &[Value], known_tags: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, &'static str> {
    let mut groups = BTreeMap::<String, Vec<(&str, &Value)>>::new();
    let mut provider_tags = BTreeSet::new();
    for node in nodes {
        let tag = node
            .get("tag")
            .and_then(Value::as_str)
            .filter(|tag| !tag.trim().is_empty())
            .ok_or("У узла подписки отсутствует тег")?;
        if !provider_tags.insert(tag) {
            return Err("В подписке повторяются теги узлов");
        }
        groups
            .entry(stable_identity(node).unwrap_or_else(|| tag.to_owned()))
            .or_default()
            .push((tag, node));
    }

    let mut assigned = BTreeSet::new();
    let mut result = BTreeMap::new();
    for (base, group) in groups {
        let prefix = format!("{base}:");
        let previously_split = known_tags
            .range(prefix.clone()..)
            .next()
            .is_some_and(|(key, _)| key.starts_with(&prefix));
        if group.len() > 1 && known_tags.contains_key(&base) {
            return Err("Появилось несколько узлов с прежним идентификатором; требуется повторный выбор");
        }
        for (tag, node) in &group {
            let identity = if group.len() > 1 || previously_split {
                transport_identity(&base, node)?
            } else {
                base.clone()
            };
            if !assigned.insert(identity.clone()) {
                return Err("Подписка содержит неоднозначные дубликаты подключений");
            }
            result.insert((*tag).to_owned(), identity);
        }
    }
    Ok(result)
}

fn transport_identity(base: &str, node: &Value) -> Result<String, &'static str> {
    let mut stream = node["streamSettings"].clone();
    for path in [
        "/tlsSettings",
        "/realitySettings",
        "/xhttpSettings/extra/downloadSettings/tlsSettings",
        "/xhttpSettings/extra/downloadSettings/realitySettings",
    ] {
        if let Some(settings) = stream.pointer_mut(path).and_then(Value::as_object_mut) {
            settings.remove("fingerprint");
        }
    }
    let material = serde_json::to_vec(&stream).map_err(|_| "Не удалось определить транспорт узла")?;
    Ok(format!("{base}:{:x}", md5::compute(material)))
}

pub fn migrate_split_identities(
    downloaded: &[Value], installed: &[Value], known_tags: &mut BTreeMap<String, String>,
    selection: &mut Option<BTreeSet<String>>,
) -> Result<(), &'static str> {
    let incoming = subscription_identities(downloaded, &BTreeMap::new())?;
    for old in installed {
        let Some(base) = stable_identity(old) else { continue };
        let prefix = format!("{base}:");
        if !incoming.values().any(|id| id.starts_with(&prefix))
            || known_tags.get(&base).map(String::as_str) != old["tag"].as_str()
        {
            continue;
        }
        let candidate = transport_identity(&base, old)?;
        if !incoming.values().any(|id| id == &candidate) {
            return Err("Не удалось однозначно сопоставить ранее установленный узел с новым списком");
        }
        let tag = known_tags.remove(&base).ok_or("Не найден прежний тег узла")?;
        if known_tags.insert(candidate.clone(), tag).is_some() {
            return Err("Неоднозначное сопоставление прежнего тега узла");
        }
        if let Some(selected) = selection
            && selected.remove(&base)
        {
            selected.insert(candidate);
        }
    }
    Ok(())
}

pub fn reconcile(
    mut downloaded: Vec<Value>, selection: Option<&BTreeSet<String>>, known_tags: &BTreeMap<String, String>,
    reserved: &BTreeSet<String>, fingerprint: &str,
) -> Result<(Vec<Value>, BTreeMap<String, String>), &'static str> {
    if fingerprint != "inherit" && !FINGERPRINTS.contains(&fingerprint) {
        return Err("Неизвестный Fingerprint");
    }
    let provider_to_identity = subscription_identities(&downloaded, known_tags)?;
    let identities: BTreeSet<_> = provider_to_identity.values().collect();
    let mut planned = BTreeMap::new();
    let mut occupied = reserved.clone();
    for (provider_tag, identity) in &provider_to_identity {
        if let Some(tag) = known_tags.get(identity).or_else(|| known_tags.get(provider_tag)) {
            if !occupied.insert(tag.clone()) {
                return Err("Тег подписки конфликтует с существующим Outbound");
            }
            planned.insert(identity.clone(), tag.clone());
        }
    }
    if let Some(selected) = selection
        && selected
            .iter()
            .any(|identity| !identities.contains(identity) && !provider_to_identity.contains_key(identity))
    {
        return Err("Ранее выбранные узлы не найдены; предыдущая конфигурация сохранена");
    }
    for (provider_tag, identity) in &provider_to_identity {
        if planned.contains_key(identity) {
            continue;
        }
        let mut tag = provider_tag.clone();
        let mut suffix = 2;
        while !occupied.insert(tag.clone()) {
            tag = format!("{provider_tag}-{suffix}");
            suffix += 1;
        }
        planned.insert(identity.clone(), tag);
    }
    downloaded.retain(|node| {
        selection.is_none_or(|selected| {
            node["tag"].as_str().is_some_and(|tag| {
                provider_to_identity
                    .get(tag)
                    .is_some_and(|identity| selected.contains(identity) || selected.contains(tag))
            })
        })
    });
    if downloaded.is_empty() {
        return Err("После выбора узлов подписка не содержит подключений; предыдущая конфигурация сохранена");
    }
    let available: BTreeSet<_> = downloaded
        .iter()
        .filter_map(|node| node["tag"].as_str().map(str::to_owned))
        .collect();
    let mut provider_to_tag = BTreeMap::new();
    for (provider_tag, identity) in &provider_to_identity {
        if let Some(tag) = planned.get(identity) {
            provider_to_tag.insert(provider_tag.clone(), tag.clone());
        }
    }
    for node in &mut downloaded {
        let old = node["tag"].as_str().ok_or("Некорректный тег")?;
        let identity = provider_to_identity
            .get(old)
            .ok_or("Не удалось определить узел подписки")?;
        node["tag"] = planned[identity].clone().into();
        for pointer in [
            "/proxySettings/tag",
            "/streamSettings/sockopt/dialerProxy",
            "/streamSettings/xhttpSettings/extra/downloadSettings/sockopt/dialerProxy",
        ] {
            if let Some(reference) = node.pointer_mut(pointer) {
                let name = reference.as_str().ok_or("Некорректная ссылка на Outbound")?;
                if available.contains(name) {
                    *reference = provider_to_tag
                        .get(name)
                        .ok_or("Не удалось сопоставить зависимый Outbound")?
                        .clone()
                        .into();
                } else if provider_to_tag.contains_key(name) || !reserved.contains(name) {
                    return Err("Зависимый Outbound отсутствует среди выбранных узлов или в конфигурации");
                }
            }
        }
        apply_fingerprint(node, fingerprint);
    }
    Ok((downloaded, planned))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fingerprint_preserves_inherited_and_overrides_xhttp_download() {
        let original = json!({"streamSettings": {
            "network": "xhttp",
            "security": "tls",
            "tlsSettings": {"fingerprint": "chrome", "serverName": "upload.example"},
            "xhttpSettings": {"extra": {"downloadSettings": {
                "security": "reality",
                "realitySettings": {"fingerprint": "safari", "shortId": "1234"}
            }}}
        }});
        let mut node = original.clone();
        apply_fingerprint(&mut node, "inherit");
        assert_eq!(node, original);
        apply_fingerprint(&mut node, "firefox");
        let stream = &node["streamSettings"];
        assert_eq!(
            stream["tlsSettings"],
            json!({"fingerprint":"firefox","serverName":"upload.example"})
        );
        assert_eq!(
            stream["xhttpSettings"]["extra"]["downloadSettings"]["realitySettings"],
            json!({"fingerprint":"firefox","shortId":"1234"})
        );
    }

    #[test]
    fn keeps_tags_and_rewrites_dependencies() {
        let nodes = vec![
            json!({"tag":"proxy","protocol":"vless","proxySettings":{"tag":"relay"},"streamSettings":{"security":"tls","tlsSettings":{"fingerprint":"chrome"}}}),
            json!({"tag":"relay","protocol":"freedom"}),
        ];
        let reserved = BTreeSet::from(["relay".to_owned()]);
        let known = BTreeMap::from([("proxy".to_owned(), "proxy-original".to_owned())]);
        let (updated, _) = reconcile(nodes.clone(), None, &known, &reserved, "firefox").unwrap();
        assert_eq!(updated[0]["tag"], "proxy-original");
        assert_eq!(updated[0]["proxySettings"]["tag"], "relay-2");
        assert_eq!(updated[0]["streamSettings"]["tlsSettings"]["fingerprint"], "firefox");
        let selected = BTreeSet::from(["proxy".to_owned()]);
        assert!(reconcile(nodes, Some(&selected), &known, &reserved, "inherit").is_err());
    }

    #[test]
    fn refuses_to_replace_subscription_with_empty_selection() {
        let nodes = vec![json!({"tag":"node-1","protocol":"vless"})];
        let selected = BTreeSet::from(["removed-node".to_owned()]);

        let error = reconcile(nodes, Some(&selected), &BTreeMap::new(), &BTreeSet::new(), "inherit").unwrap_err();

        assert!(error.contains("предыдущая конфигурация сохранена"));
    }

    #[test]
    fn manual_selection_omits_new_nodes_while_all_mode_includes_them() {
        let current = json!({
            "tag":"current",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"current.example","port":443,"users":[{"id":"current-id"}]}]}
        });
        let added = json!({
            "tag":"added",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"added.example","port":443,"users":[{"id":"added-id"}]}]}
        });
        let selection = BTreeSet::from([stable_identity(&current).unwrap()]);

        let (manual, _) = reconcile(
            vec![current.clone(), added.clone()],
            Some(&selection),
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
        )
        .unwrap();
        let (all, _) = reconcile(
            vec![current, added],
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
        )
        .unwrap();

        assert_eq!(manual.len(), 1);
        assert_eq!(manual[0]["tag"], "current");
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn identity_survives_provider_rename_and_transport_changes() {
        let original = json!({
            "tag":"old name",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"example.com","port":443,"users":[{"id":"uuid","encryption":"none","flow":"xtls-rprx-vision"}]}]},
            "streamSettings":{"network":"ws","security":"reality","realitySettings":{"serverName":"old.example","shortId":"1234","fingerprint":"chrome"}}
        });
        let changed = json!({
            "tag":"new name",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"example.com","port":443,"users":[{"id":"uuid","encryption":"none","flow":"xtls-rprx-vision"}]}]},
            "streamSettings":{"network":"xhttp","security":"reality","realitySettings":{"serverName":"new.example","shortId":"5678","fingerprint":"firefox"}}
        });

        assert_eq!(stable_identity(&original), stable_identity(&changed));
    }

    #[test]
    fn identity_includes_all_vnext_servers_without_changing_transport_stability() {
        let node = |second_address: &str| {
            json!({
                "tag":second_address,
                "protocol":"vless",
                "settings":{"vnext":[
                    {"address":"primary.example","port":443,"users":[{"id":"uuid","encryption":"none"}]},
                    {"address":second_address,"port":8443,"users":[{"id":"backup","encryption":"none"}]}
                ]},
                "streamSettings":{"network":"ws","security":"tls","tlsSettings":{"serverName":"edge.example"}}
            })
        };
        let first = node("backup-a.example");
        let second = node("backup-b.example");
        let reordered = json!({
            "tag":"renamed",
            "protocol":"vless",
            "settings":{"vnext":[
                {"address":"backup-a.example","port":8443,"users":[{"id":"backup","encryption":"none"}]},
                {"address":"primary.example","port":443,"users":[{"id":"uuid","encryption":"none"}]}
            ]},
            "streamSettings":{"network":"grpc","security":"tls","tlsSettings":{"serverName":"new-edge.example"}}
        });

        assert_ne!(stable_identity(&first), stable_identity(&second));
        assert_eq!(stable_identity(&first), stable_identity(&reordered));
        let (reconciled, tags) = reconcile(
            vec![first.clone(), second.clone()],
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
        )
        .unwrap();
        assert_eq!(reconciled.len(), 2);
        assert_eq!(tags.len(), 2);
        let mut duplicate = first.clone();
        duplicate["tag"] = "duplicate label".into();
        assert!(
            reconcile(
                vec![first, duplicate],
                None,
                &BTreeMap::new(),
                &BTreeSet::new(),
                "inherit"
            )
            .is_err()
        );
    }

    #[test]
    fn reconciles_distinct_transports_that_share_endpoint_and_auth() {
        let tcp = json!({
            "tag": "tcp",
            "protocol": "vless",
            "settings": {"vnext": [{"address": "edge.example", "port": 443, "users": [{"id": "uuid"}]}]},
            "streamSettings": {"network": "tcp", "security": "tls", "tlsSettings": {"serverName": "tcp.example"}}
        });
        let mut xhttp = tcp.clone();
        xhttp["tag"] = "xhttp".into();
        xhttp["streamSettings"]["network"] = "xhttp".into();
        xhttp["streamSettings"]["tlsSettings"]["serverName"] = "xhttp.example".into();

        assert_eq!(stable_identity(&tcp), stable_identity(&xhttp));
        let pair = [tcp.clone(), xhttp.clone()];
        let legacy = stable_identity(&tcp).unwrap();
        let mut installed = tcp.clone();
        installed["tag"] = "installed-tcp".into();
        let mut legacy_tags = BTreeMap::from([(legacy.clone(), "installed-tcp".into())]);
        let mut legacy_selection = Some(BTreeSet::from([legacy]));
        migrate_split_identities(&pair, &[installed], &mut legacy_tags, &mut legacy_selection).unwrap();
        let (migrated, _) = reconcile(
            pair.to_vec(),
            legacy_selection.as_ref(),
            &legacy_tags,
            &BTreeSet::new(),
            "inherit",
        )
        .unwrap();
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0]["tag"], "installed-tcp");
        assert_eq!(migrated[0]["streamSettings"]["network"], "tcp");
        let (nodes, tags) = reconcile(pair.to_vec(), None, &BTreeMap::new(), &BTreeSet::new(), "inherit").unwrap();
        assert_eq!(nodes.len(), 2);
        assert_eq!(tags.len(), 2);
        let ids = subscription_identities(&pair, &BTreeMap::new()).unwrap();
        let selection = BTreeSet::from([ids["xhttp"].clone()]);
        xhttp["tag"] = "renamed".into();
        for update in [vec![xhttp.clone(), tcp.clone()], vec![xhttp]] {
            let (nodes, _) = reconcile(update, Some(&selection), &tags, &BTreeSet::new(), "inherit").unwrap();
            assert_eq!(nodes.len(), 1);
            assert_eq!(nodes[0]["tag"], "xhttp");
        }
        assert!(reconcile(vec![tcp], Some(&selection), &tags, &BTreeSet::new(), "inherit").is_err());
    }

    #[test]
    fn reconciles_renamed_node_to_its_previous_tag() {
        let old = json!({
            "tag":"old label",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"example.com","port":443,"users":[{"id":"uuid","encryption":"none"}]}]},
            "streamSettings":{"network":"ws","security":"tls","tlsSettings":{"serverName":"old.example"}}
        });
        let renamed = json!({
            "tag":"new label",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"example.com","port":443,"users":[{"id":"uuid","encryption":"none"}]}]},
            "streamSettings":{"network":"grpc","security":"tls","tlsSettings":{"serverName":"new.example"}}
        });
        let identity = stable_identity(&old).unwrap();
        let known = BTreeMap::from([(identity.clone(), "user-stable-tag".to_owned())]);
        let selection = BTreeSet::from([identity.clone()]);

        let (updated, tags) = reconcile(vec![renamed], Some(&selection), &known, &BTreeSet::new(), "inherit").unwrap();

        assert_eq!(updated[0]["tag"], "user-stable-tag");
        assert_eq!(tags.get(&identity).map(String::as_str), Some("user-stable-tag"));
    }
}
