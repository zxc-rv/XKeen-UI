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

/// Converts the legacy VLESS `settings.vnext` shape used by JSON subscriptions
/// to the flat outbound format accepted by current Xray.
pub(crate) fn migrate_vless_vnext(node: &mut Value) -> Result<(), &'static str> {
    if node.get("protocol").and_then(Value::as_str) != Some("vless") {
        return Ok(());
    }

    let Some(settings) = node.get_mut("settings").and_then(Value::as_object_mut) else {
        return Ok(());
    };
    let Some(vnext) = settings.get("vnext").cloned() else {
        return Ok(());
    };
    let servers = vnext
        .as_array()
        .ok_or("VLESS settings.vnext должен быть массивом серверов")?;
    if servers.len() != 1 {
        return Err(
            "VLESS settings.vnext должен содержать ровно один сервер; для нескольких серверов нужны отдельные outbounds",
        );
    }

    let server = servers[0]
        .as_object()
        .ok_or("VLESS settings.vnext содержит некорректный сервер")?;
    let address = server
        .get("address")
        .and_then(Value::as_str)
        .filter(|address| !address.trim().is_empty())
        .ok_or("VLESS settings.vnext server требует address")?
        .trim()
        .to_owned();
    let port = server
        .get("port")
        .and_then(Value::as_u64)
        .filter(|port| (1..=u16::MAX as u64).contains(port))
        .ok_or("VLESS settings.vnext server требует корректный port от 1 до 65535")?;
    let users = server
        .get("users")
        .and_then(Value::as_array)
        .ok_or("VLESS settings.vnext server требует одного пользователя")?;
    if users.len() != 1 {
        return Err(
            "VLESS settings.vnext server должен содержать ровно одного пользователя; для нескольких пользователей нужны отдельные outbounds",
        );
    }
    let user = users[0]
        .as_object()
        .ok_or("VLESS settings.vnext содержит некорректного пользователя")?
        .clone();

    let mut flat_fields = vec![("address", Value::String(address)), ("port", Value::from(port))];
    for key in ["id", "encryption", "flow", "level", "email", "seed", "testpre", "testseed"] {
        if let Some(value) = user.get(key) {
            flat_fields.push((key, value.clone()));
        }
    }

    for (key, value) in flat_fields {
        if settings.get(key).is_some_and(|existing| existing != &value) {
            return Err("VLESS settings содержит конфликтующие плоские и vnext-поля");
        }
        settings.entry(key.to_owned()).or_insert(value);
    }
    settings.remove("vnext");
    Ok(())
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
    } else if protocol == "vless" && settings.get("address").is_some() && settings.get("port").is_some() {
        let auth = serde_json::Value::Array(vec![serde_json::json!({
            "id": settings.get("id"),
            "email": settings.get("email"),
            "flow": settings.get("flow"),
            "encryption": settings.get("encryption"),
            "alterId": settings.get("alterId"),
        })]);
        (settings, auth)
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
        // Service outbounds can repeat the same endpoint across JSON profiles.
        // Their local tags, unlike proxy identities, identify those dependencies.
        if group.iter().all(|(_, node)| is_service_outbound(node))
            && (group.len() > 1 || group.iter().any(|(tag, _)| known_tags.contains_key(*tag)))
        {
            for (tag, _) in group {
                if !assigned.insert(tag.to_owned()) {
                    return Err("Подписка содержит неоднозначные дубликаты подключений");
                }
                result.insert(tag.to_owned(), tag.to_owned());
            }
            continue;
        }
        let prefix = format!("{base}:");
        let previously_split = known_tags
            .range(prefix.clone()..)
            .next()
            .is_some_and(|(key, _)| key.starts_with(&prefix));
        if group.len() > 1 && known_tags.contains_key(&base) {
            return Err("Появилось несколько узлов с прежним идентификатором; требуется повторный выбор");
        }
        let transports = if group.len() > 1 || previously_split {
            group.iter().map(|(_, node)| transport_identity(&base, node)).collect::<Result<Vec<_>, _>>()?
        } else {
            Vec::new()
        };
        let mut transport_counts = BTreeMap::<&str, usize>::new();
        for transport in &transports {
            *transport_counts.entry(transport.as_str()).or_default() += 1;
        }
        for (index, (tag, _)) in group.iter().enumerate() {
            let identity = if let Some(transport) = transports.get(index) {
                let tagged = format!("{transport}:tag:{:x}", md5::compute(tag.as_bytes()));
                if transport_counts.get(transport.as_str()).copied().unwrap_or_default() > 1
                    || known_tags.contains_key(&tagged)
                {
                    tagged
                } else {
                    transport.clone()
                }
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
) -> Result<(), &'static str> {
    if known_tags.is_empty() || installed.is_empty() {
        return Ok(());
    }

    // Allow an existing base identity to split, while keeping the identity
    // scheme of groups that have already been split.
    let mut matching_tags = known_tags.clone();
    for old in installed.iter().filter(|node| !is_service_outbound(node)) {
        if let Some(base) = stable_identity(old)
            && matching_tags.get(&base).map(String::as_str) == old["tag"].as_str()
        {
            matching_tags.remove(&base);
        }
    }
    let incoming = subscription_identities(downloaded, &matching_tags)?;
    for old in installed.iter().filter(|node| !is_service_outbound(node)) {
        let Some(base) = stable_identity(old) else { continue };
        let Some(tag) = old["tag"].as_str() else { continue };
        let prefix = format!("{base}:");
        let old_identity = if known_tags.get(&base).is_some_and(|value| value == tag) {
            base.clone()
        } else {
            let Some((identity, _)) = known_tags
                .range(prefix.clone()..)
                .take_while(|(identity, _)| identity.starts_with(&prefix))
                .find(|(_, value)| value.as_str() == tag)
            else {
                continue;
            };
            identity.clone()
        };
        if incoming.values().any(|identity| identity == &old_identity) {
            continue;
        }

        let available = |identity: &str| identity.starts_with(&prefix) && !known_tags.contains_key(identity);
        // Prefer the provider's label within the same endpoint/auth group.
        // For identical transports the saved identity may also encode that
        // label, even when a collision changed the local outbound tag.
        let by_name = incoming.iter().find(|(name, identity)| {
            available(identity)
                && (name.as_str() == tag
                    || old_identity.ends_with(&format!(":tag:{:x}", md5::compute(name.as_bytes()))))
        });
        let candidate = if let Some((_, identity)) = by_name {
            Some(identity)
        } else {
            let transport = transport_identity(&base, old)?;
            let tagged_prefix = format!("{transport}:tag:");
            let mut matching = incoming.values().filter(|identity| {
                available(identity) && (identity.as_str() == transport || identity.starts_with(&tagged_prefix))
            });
            let first = matching.next();
            if matching.next().is_some() {
                return Err("Не удалось однозначно сопоставить ранее установленный узел с новым списком");
            }
            first
        };
        if let Some(candidate) = candidate {
            let candidate = candidate.clone();
            let tag = known_tags.remove(&old_identity).ok_or("Не найден прежний тег узла")?;
            known_tags.insert(candidate, tag);
        } else if old_identity == base && incoming.values().any(|identity| identity.starts_with(&prefix)) {
            // No evidence links the previous unsplit node to a particular
            // member of the new group. Do not silently reassign routing tags.
            return Err("Не удалось однозначно сопоставить ранее установленный узел с новым списком");
        }
    }
    Ok(())
}

pub(crate) const OUTBOUND_REFERENCE_PATHS: &[&str] = &[
    "/proxySettings/tag",
    "/streamSettings/sockopt/dialerProxy",
    "/streamSettings/xhttpSettings/extra/downloadSettings/sockopt/dialerProxy",
    "/streamSettings/xhttpSettings/downloadSettings/sockopt/dialerProxy",
];

pub(crate) fn is_service_outbound(node: &Value) -> bool {
    node["protocol"].as_str().is_some_and(|protocol| {
        ["freedom", "dns", "blackhole", "loopback"]
            .iter()
            .any(|service| protocol.eq_ignore_ascii_case(service))
    })
}

pub fn reconcile(
    mut downloaded: Vec<Value>, exclude_tags: &BTreeSet<String>, exclude_regex: Option<&str>,
    known_tags: &BTreeMap<String, String>, reserved: &BTreeSet<String>, fingerprint: &str,
    required_services: &BTreeSet<String>,
) -> Result<(Vec<Value>, BTreeMap<String, String>), &'static str> {
    if fingerprint != "inherit" && !FINGERPRINTS.contains(&fingerprint) {
        return Err("Неизвестный Fingerprint");
    }
    let exclude_regex = match exclude_regex.map(str::trim).filter(|expression| !expression.is_empty()) {
        Some(expression) => {
            Some(regex_lite::Regex::new(expression).map_err(|_| "Некорректное регулярное выражение фильтра")?)
        }
        None => None,
    };
    let provider_to_identity = subscription_identities(&downloaded, known_tags)?;

    // A node is excluded when the user removed it manually or when its tag
    // matches the persisted filter. New provider nodes are therefore included
    // by default on every refresh.
    let is_excluded = |provider_tag: &str, identity: &str| {
        let installed_tag = known_tags.get(identity).map(String::as_str);
        exclude_tags.contains(provider_tag)
            || installed_tag.is_some_and(|tag| exclude_tags.contains(tag))
            || exclude_regex.as_ref().is_some_and(|regex| {
                regex.is_match(provider_tag) || installed_tag.is_some_and(|tag| regex.is_match(tag))
            })
    };

    // Keep service outbounds when referenced by the selected proxies
    // (including indirect references) or by existing user configs.
    let by_tag: BTreeMap<_, _> = downloaded
        .iter()
        .filter_map(|node| node["tag"].as_str().map(|tag| (tag, node)))
        .collect();
    let mut available = BTreeSet::new();
    for (&tag, node) in &by_tag {
        if !is_service_outbound(node) && !is_excluded(tag, &provider_to_identity[tag]) {
            available.insert(tag.to_owned());
        }
    }
    if available.is_empty() {
        return Err("После выбора узлов подписка не содержит подключений; предыдущая конфигурация сохранена");
    }
    for (&tag, node) in &by_tag {
        if is_service_outbound(node)
            && known_tags
                .get(&provider_to_identity[tag])
                .or_else(|| known_tags.get(tag))
                .is_some_and(|installed| required_services.contains(installed))
        {
            available.insert(tag.to_owned());
        }
    }
    let mut pending: Vec<_> = available.iter().cloned().collect();
    while let Some(tag) = pending.pop() {
        if let Some(node) = by_tag.get(tag.as_str()) {
            for path in OUTBOUND_REFERENCE_PATHS {
                if let Some(reference) = node.pointer(path).and_then(Value::as_str)
                    && by_tag
                        .get(reference)
                        .is_some_and(|dependency| is_service_outbound(dependency))
                    && available.insert(reference.to_owned())
                {
                    pending.push(reference.to_owned());
                }
            }
        }
    }
    let keep_tag =
        |tag: &str| !by_tag.get(tag).is_some_and(|node| is_service_outbound(node)) || available.contains(tag);
    let skip_excluded = |tag: &str, identity: &str| {
        !by_tag.get(tag).is_some_and(|node| is_service_outbound(node)) && is_excluded(tag, identity)
    };
    let mut planned = BTreeMap::new();
    let mut occupied = reserved.clone();
    for (provider_tag, identity) in provider_to_identity
        .iter()
        .filter(|(tag, identity)| keep_tag(tag) && !skip_excluded(tag, identity))
    {
        if let Some(tag) = known_tags.get(identity).or_else(|| known_tags.get(provider_tag)) {
            if !occupied.insert(tag.clone()) {
                return Err("Тег подписки конфликтует с существующим Outbound");
            }
            planned.insert(identity.clone(), tag.clone());
        }
    }
    for (provider_tag, identity) in provider_to_identity
        .iter()
        .filter(|(tag, identity)| keep_tag(tag) && !skip_excluded(tag, identity))
    {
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
    downloaded.retain(|node| node["tag"].as_str().is_some_and(|tag| available.contains(tag)));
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
        for pointer in OUTBOUND_REFERENCE_PATHS {
            if let Some(reference) = node.pointer_mut(pointer) {
                let name = reference.as_str().ok_or("Некорректная ссылка на Outbound")?;
                if available.contains(name) {
                    *reference = provider_to_tag
                        .get(name)
                        .ok_or("Не удалось сопоставить зависимый Outbound")?
                        .clone()
                        .into();
                } else if provider_to_identity.contains_key(name) || !reserved.contains(name) {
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
    fn preserves_split_identity_when_identical_transport_group_shrinks() {
        let a = json!({"tag":"a","protocol":"socks","settings":{"servers":[{"address":"example.test","port":1080}]}});
        let mut b = a.clone();
        b["tag"] = "b".into();
        let initial = subscription_identities(&[a.clone(), b], &BTreeMap::new()).unwrap();
        let known = initial.iter().map(|(tag, identity)| (identity.clone(), tag.clone())).collect();
        let remaining = subscription_identities(&[a], &known).unwrap();
        assert_eq!(remaining["a"], initial["a"]);
    }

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
        let (updated, _) = reconcile(
            nodes,
            &BTreeSet::new(),
            None,
            &known,
            &reserved,
            "firefox",
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(updated[0]["tag"], "proxy-original");
        assert_eq!(updated[0]["proxySettings"]["tag"], "relay-2");
        assert_eq!(updated[0]["streamSettings"]["tlsSettings"]["fingerprint"], "firefox");
    }

    #[test]
    fn removes_unused_service_outbounds_from_large_json_subscriptions() {
        let mut nodes = Vec::new();
        for index in 0..50 {
            nodes.extend([
                json!({"tag": format!("proxy{index}"), "protocol": "vless"}),
                json!({"tag": format!("DIRECT-{index}"), "protocol": "freedom"}),
                json!({"tag": format!("DNS-{index}"), "protocol": "dns", "settings": {
                    "address":"1.1.1.1", "port":53
                }}),
                json!({"tag": format!("REJECT-{index}"), "protocol": "blackhole"}),
            ]);
        }
        let (updated, tags) = reconcile(
            nodes,
            &BTreeSet::new(),
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(updated.len(), 50);
        assert_eq!(tags.len(), 50);
        assert!(updated.iter().all(|node| !is_service_outbound(node)));
    }

    #[test]
    fn keeps_only_required_services_and_excludes_removed_proxy() {
        let nodes = vec![
            json!({"tag":"proxy","protocol":"vless","streamSettings":{"xhttpSettings":{
                "downloadSettings":{"sockopt":{"dialerProxy":"relay"}}
            }}}),
            json!({"tag":"relay","protocol":"freedom","proxySettings":{"tag":"dns"}}),
            json!({"tag":"dns","protocol":"dns"}),
            json!({"tag":"external-service","protocol":"blackhole"}),
            json!({"tag":"unused","protocol":"loopback"}),
            json!({"tag":"not-selected","protocol":"trojan"}),
        ];
        let excluded = BTreeSet::from(["not-selected".to_owned()]);
        let known = BTreeMap::from([("external-service".to_owned(), "installed-service".to_owned())]);
        let required = BTreeSet::from(["installed-service".to_owned()]);
        let reserved = BTreeSet::from(["relay".to_owned()]);
        let (updated, tags) = reconcile(nodes, &excluded, None, &known, &reserved, "inherit", &required).unwrap();
        assert_eq!(updated.len(), 4);
        assert_eq!(
            updated[0]["streamSettings"]["xhttpSettings"]["downloadSettings"]["sockopt"]["dialerProxy"],
            "relay-2"
        );
        assert_eq!(updated[1]["proxySettings"]["tag"], "dns");
        assert_eq!(updated[3]["tag"], "installed-service");
        assert!(!tags.contains_key("unused"));
        assert!(!updated.iter().any(|node| node["tag"] == "not-selected"));
    }

    #[test]
    fn refuses_service_only_subscription() {
        assert!(
            reconcile(
                vec![json!({"tag":"direct","protocol":"freedom"})],
                &BTreeSet::new(),
                None,
                &BTreeMap::new(),
                &BTreeSet::new(),
                "inherit",
                &BTreeSet::new(),
            )
            .is_err()
        );
    }

    #[test]
    fn refuses_to_replace_subscription_with_only_excluded_nodes() {
        let nodes = vec![json!({"tag":"node-1","protocol":"vless"})];
        let excluded = BTreeSet::from(["node-1".to_owned()]);

        let error = reconcile(
            nodes,
            &excluded,
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap_err();

        assert!(error.contains("предыдущая конфигурация сохранена"));
    }

    #[test]
    fn excluded_tags_omit_nodes_while_new_ones_are_included() {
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
        let excluded = BTreeSet::from(["current".to_owned()]);

        let (filtered, _) = reconcile(
            vec![current.clone(), added.clone()],
            &excluded,
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        let (all, _) = reconcile(
            vec![current, added],
            &BTreeSet::new(),
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();

        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0]["tag"], "added");
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn filter_excludes_matching_nodes_and_includes_new_ones() {
        let node = |tag: &str, address: &str| {
            json!({
                "tag": tag,
                "protocol": "vless",
                "settings": {"vnext": [{"address": address, "port": 443, "users": [{"id": "uuid"}]}]}
            })
        };
        let existing = node("🇺🇸 США", "us.example");
        let filtered = node("🇷🇺 Россия", "ru.example");
        let added = node("🇩🇪 Германия", "de.example");
        let filter = Some("🇷🇺|Россия");

        let (initial, _) = reconcile(
            vec![existing.clone(), filtered.clone()],
            &BTreeSet::new(),
            filter,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0]["tag"], "🇺🇸 США");

        let (refreshed, _) = reconcile(
            vec![existing, filtered, added],
            &BTreeSet::new(),
            filter,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        let tags: Vec<_> = refreshed.iter().map(|node| node["tag"].as_str().unwrap()).collect();
        assert_eq!(tags, vec!["🇺🇸 США", "🇩🇪 Германия"]);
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
            &BTreeSet::new(),
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(reconciled.len(), 2);
        assert_eq!(tags.len(), 2);
        let mut duplicate = first.clone();
        duplicate["tag"] = "duplicate label".into();
        assert!(
            reconcile(
                vec![first, duplicate],
                &BTreeSet::new(),
                None,
                &BTreeMap::new(),
                &BTreeSet::new(),
                "inherit",
                &BTreeSet::new(),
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
        let mut legacy_tags = BTreeMap::from([(legacy, "installed-tcp".into())]);
        migrate_split_identities(&pair, &[installed], &mut legacy_tags).unwrap();
        let excluded = BTreeSet::from(["xhttp".to_owned()]);
        let (migrated, _) = reconcile(
            pair.to_vec(),
            &excluded,
            None,
            &legacy_tags,
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0]["tag"], "installed-tcp");
        assert_eq!(migrated[0]["streamSettings"]["network"], "tcp");
        let (nodes, tags) = reconcile(
            pair.to_vec(),
            &BTreeSet::new(),
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(nodes.len(), 2);
        assert_eq!(tags.len(), 2);
        xhttp["tag"] = "renamed".into();
        let excluded = BTreeSet::from(["tcp".to_owned()]);
        for update in [vec![xhttp.clone(), tcp.clone()], vec![xhttp]] {
            let (nodes, _) = reconcile(
                update,
                &excluded,
                None,
                &tags,
                &BTreeSet::new(),
                "inherit",
                &BTreeSet::new(),
            )
            .unwrap();
            assert_eq!(nodes.len(), 1);
            assert_eq!(nodes[0]["tag"], "xhttp");
        }
        assert!(
            reconcile(
                vec![tcp],
                &excluded,
                None,
                &tags,
                &BTreeSet::new(),
                "inherit",
                &BTreeSet::new()
            )
            .is_err()
        );
    }

    #[test]
    fn assigns_distinct_identities_to_same_transport_nodes_with_distinct_tags() {
        let first = json!({
            "tag":"node one",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"edge.example","port":443,"users":[{"id":"uuid","encryption":"none"}]}]},
            "streamSettings":{"network":"tcp","security":"tls","tlsSettings":{"serverName":"edge.example"}}
        });
        let mut second = first.clone();
        second["tag"] = "node two".into();

        let identities = subscription_identities(&[first, second], &BTreeMap::new()).unwrap();

        assert_eq!(identities.len(), 2);
        assert_ne!(identities["node one"], identities["node two"]);
    }

    #[test]
    fn migrates_split_group_when_provider_changes_transport() {
        let old = json!({
            "tag":"node",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"edge.example","port":443,"users":[{"id":"uuid"}]}]},
            "streamSettings":{"network":"tcp","security":"tls","tlsSettings":{"serverName":"old.example"}}
        });
        let mut updated = old.clone();
        updated["streamSettings"]["network"] = "xhttp".into();
        updated["streamSettings"]["tlsSettings"]["serverName"] = "new.example".into();
        let mut duplicate = updated.clone();
        duplicate["tag"] = "another".into();
        let pair = vec![duplicate, updated];
        let base = stable_identity(&old).unwrap();
        let mut known = BTreeMap::from([(base, "node".to_owned())]);
        migrate_split_identities(&pair, &[old], &mut known).unwrap();
        let (nodes, tags) = reconcile(
            pair,
            &BTreeSet::new(),
            None,
            &known,
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(nodes.len(), 2);
        assert!(nodes.iter().any(|node| node["tag"] == "node" && node["streamSettings"]["network"] == "xhttp"));
        assert_eq!(tags.len(), 2);
    }

    #[test]
    fn preserves_installed_tag_when_split_transport_changes() {
        let first = json!({
            "tag":"node",
            "protocol":"vless",
            "settings":{"address":"edge.example","port":443,"id":"uuid"},
            "streamSettings":{"network":"tcp","security":"tls","tlsSettings":{"serverName":"old.example"}}
        });
        let mut second = first.clone();
        second["tag"] = "another".into();
        second["streamSettings"]["network"] = "xhttp".into();
        let (installed, mut known) = reconcile(
            vec![first.clone(), second.clone()],
            &BTreeSet::new(),
            None,
            &BTreeMap::new(),
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();
        let mut updated = first;
        updated["streamSettings"]["tlsSettings"]["serverName"] = "new.example".into();
        let downloaded = vec![second, updated];
        migrate_split_identities(&downloaded, &installed, &mut known).unwrap();
        let incoming = subscription_identities(&downloaded, &known).unwrap();
        assert_eq!(known.get(&incoming["node"]).map(String::as_str), Some("node"));
        assert_eq!(known.get(&incoming["another"]).map(String::as_str), Some("another"));
    }

    #[test]
    fn rejects_split_without_a_unique_name_or_transport_match() {
        let old = json!({
            "tag":"old",
            "protocol":"vless",
            "settings":{"address":"edge.example","port":443,"id":"uuid"},
            "streamSettings":{"network":"tcp"}
        });
        let mut first = old.clone();
        first["tag"] = "new-one".into();
        first["streamSettings"]["network"] = "xhttp".into();
        let mut second = first.clone();
        second["tag"] = "new-two".into();
        let mut known = BTreeMap::from([(stable_identity(&old).unwrap(), "old".to_owned())]);
        let original = known.clone();
        assert!(migrate_split_identities(&[first, second], &[old], &mut known).is_err());
        assert_eq!(known, original);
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

        let (updated, tags) = reconcile(
            vec![renamed],
            &BTreeSet::new(),
            None,
            &known,
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
        )
        .unwrap();

        assert_eq!(updated[0]["tag"], "user-stable-tag");
        assert_eq!(tags.get(&identity).map(String::as_str), Some("user-stable-tag"));
    }
}
