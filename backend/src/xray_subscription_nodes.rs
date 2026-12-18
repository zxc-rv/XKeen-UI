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

pub fn validate_provider_tags(nodes: &[Value]) -> Result<Vec<String>, &'static str> {
    let mut tags = Vec::with_capacity(nodes.len());
    let mut seen = BTreeSet::new();
    for node in nodes {
        let tag = node
            .get("tag")
            .and_then(Value::as_str)
            .filter(|tag| !tag.trim().is_empty())
            .ok_or("У узла подписки отсутствует тег")?;
        if !seen.insert(tag) {
            return Err("В подписке повторяются теги узлов");
        }
        tags.push(tag.to_owned());
    }
    Ok(tags)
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

#[allow(clippy::too_many_arguments)]
pub fn reconcile(
    mut downloaded: Vec<Value>, exclude_tags: &BTreeSet<String>, exclude_regex: Option<&str>,
    known_tags: &BTreeMap<String, String>, reserved: &BTreeSet<String>, fingerprint: &str,
    required_services: &BTreeSet<String>, (prefix, postfix): (&str, &str),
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
    let provider_tags = validate_provider_tags(&downloaded)?;

    // A node is excluded when the user removed it manually or when its tag
    // matches the persisted filter. New provider nodes are therefore included
    // by default on every refresh.
    let is_excluded = |provider_tag: &str| {
        let installed_tag = known_tags.get(provider_tag).map(String::as_str);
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
        if !is_service_outbound(node) && !is_excluded(tag) {
            available.insert(tag.to_owned());
        }
    }
    if available.is_empty() {
        return Err("После выбора узлов подписка не содержит подключений; предыдущая конфигурация сохранена");
    }
    for (&tag, node) in &by_tag {
        if is_service_outbound(node)
            && known_tags
                .get(tag)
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
    let skip_excluded = |tag: &str| !by_tag.get(tag).is_some_and(|node| is_service_outbound(node)) && is_excluded(tag);
    let decorate = |provider: &str, tag: &str| {
        if by_tag.get(provider).is_some_and(|node| is_service_outbound(node)) {
            tag.to_owned()
        } else {
            format!("{prefix}{tag}{postfix}")
        }
    };
    let mut planned = BTreeMap::new();
    let mut occupied = reserved.clone();
    for provider_tag in provider_tags.iter().filter(|tag| keep_tag(tag) && !skip_excluded(tag)) {
        if let Some(tag) = known_tags.get(provider_tag) {
            if !occupied.insert(decorate(provider_tag, tag)) {
                return Err("Тег подписки конфликтует с существующим Outbound");
            }
            planned.insert(provider_tag.clone(), tag.clone());
        }
    }
    for provider_tag in provider_tags.iter().filter(|tag| keep_tag(tag) && !skip_excluded(tag)) {
        if planned.contains_key(provider_tag) {
            continue;
        }
        let mut tag = provider_tag.clone();
        let mut suffix = 2;
        while !occupied.insert(decorate(provider_tag, &tag)) {
            tag = format!("{provider_tag} {suffix}");
            suffix += 1;
        }
        planned.insert(provider_tag.clone(), tag);
    }
    // Persist base names so subsequent refreshes never apply the affixes twice.
    let mut installed = BTreeMap::new();
    for (provider, tag) in &planned {
        let name = decorate(provider, tag);
        if name.len() > 256 {
            return Err("Слишком длинный тег подключения");
        }
        installed.insert(provider.as_str(), name);
    }
    let downloaded_tags: BTreeSet<String> = by_tag.keys().map(|&tag| tag.to_owned()).collect();
    downloaded.retain(|node| node["tag"].as_str().is_some_and(|tag| available.contains(tag)));
    for node in &mut downloaded {
        let old = node["tag"].as_str().ok_or("Некорректный тег")?;
        let new_tag = installed.get(old).ok_or("Не удалось определить узел подписки")?;
        node["tag"] = new_tag.clone().into();
        for pointer in OUTBOUND_REFERENCE_PATHS {
            if let Some(reference) = node.pointer_mut(pointer) {
                let name = reference.as_str().ok_or("Некорректная ссылка на Outbound")?;
                if available.contains(name) {
                    *reference = installed
                        .get(name)
                        .ok_or("Не удалось сопоставить зависимый Outbound")?
                        .clone()
                        .into();
                } else if downloaded_tags.contains(name) || !reserved.contains(name) {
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
        let (updated, _) = reconcile(
            nodes,
            &BTreeSet::new(),
            None,
            &known,
            &reserved,
            "firefox",
            &BTreeSet::new(),
            ("", ""),
        )
        .unwrap();
        assert_eq!(updated[0]["tag"], "proxy-original");
        assert_eq!(updated[0]["proxySettings"]["tag"], "relay 2");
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
            ("", ""),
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
        let (updated, tags) = reconcile(
            nodes,
            &excluded,
            None,
            &known,
            &reserved,
            "inherit",
            &required,
            ("", ""),
        )
        .unwrap();
        assert_eq!(updated.len(), 4);
        assert_eq!(
            updated[0]["streamSettings"]["xhttpSettings"]["downloadSettings"]["sockopt"]["dialerProxy"],
            "relay 2"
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
                ("", ""),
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
            ("", ""),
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
            ("", ""),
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
            ("", ""),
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
            ("", ""),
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
            ("", ""),
        )
        .unwrap();
        let tags: Vec<_> = refreshed.iter().map(|node| node["tag"].as_str().unwrap()).collect();
        assert_eq!(tags, vec!["🇺🇸 США", "🇩🇪 Германия"]);
    }

    #[test]
    fn reconciles_nodes_by_tag_and_rejects_duplicate_tags() {
        let first = json!({
            "tag": "node-a",
            "protocol": "vless",
            "settings": {"vnext": [{"address": "edge.example", "port": 443, "users": [{"id": "uuid", "encryption": "none"}]}]}
        });
        let mut second = first.clone();
        second["tag"] = "node-b".into();

        let known = BTreeMap::from([("node-a".to_owned(), "custom-a".to_owned())]);
        let (reconciled, tags) = reconcile(
            vec![first.clone(), second],
            &BTreeSet::new(),
            None,
            &known,
            &BTreeSet::new(),
            "inherit",
            &BTreeSet::new(),
            ("", ""),
        )
        .unwrap();
        assert_eq!(reconciled.len(), 2);
        assert_eq!(reconciled[0]["tag"], "custom-a");
        assert_eq!(reconciled[1]["tag"], "node-b");
        assert_eq!(tags.get("node-a").map(String::as_str), Some("custom-a"));
        assert_eq!(tags.get("node-b").map(String::as_str), Some("node-b"));

        assert!(
            reconcile(
                vec![first.clone(), first],
                &BTreeSet::new(),
                None,
                &BTreeMap::new(),
                &BTreeSet::new(),
                "inherit",
                &BTreeSet::new(),
                ("", ""),
            )
            .is_err()
        );
    }

    #[test]
    fn affixes_preserve_base_names_and_service_tags_on_refresh() {
        let nodes = vec![
            json!({"tag":"a","protocol":"vless","proxySettings":{"tag":"b"}}),
            json!({"tag":"b","protocol":"trojan","proxySettings":{"tag":"direct"}}),
            json!({"tag":"direct","protocol":"freedom"}),
        ];
        let mut known = BTreeMap::from([("a".to_string(), "custom".to_string())]);
        for _ in 0..2 {
            let (out, tags) = reconcile(
                nodes.clone(),
                &BTreeSet::new(),
                None,
                &known,
                &BTreeSet::new(),
                "inherit",
                &BTreeSet::new(),
                ("sub-", "-vpn"),
            )
            .unwrap();
            assert_eq!(out[0]["tag"], "sub-custom-vpn");
            assert_eq!(out[0]["proxySettings"]["tag"], "sub-b-vpn");
            assert_eq!(out[1]["tag"], "sub-b-vpn");
            assert_eq!(out[2]["tag"], "direct");
            known = tags;
        }
    }
}
