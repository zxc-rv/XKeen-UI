use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rquickjs::function::Func;
use rquickjs::{Context, Function, Runtime};
use std::collections::BTreeSet;
use std::time::{Duration, Instant};

const GENERATOR: &str = include_str!("../../frontend/src/lib/generator.js");
const MAX_GENERATED_BYTES: usize = 1024 * 1024;

fn browser_url(input: String) -> String {
    let Ok(url) = reqwest::Url::parse(&input) else {
        return "null".into();
    };
    serde_json::json!({
        "hostname": url.host_str(),
        "port": url.port().map(|port| port.to_string()).unwrap_or_default(),
        "username": url.username(),
        "password": url.password().unwrap_or_default(),
        "hash": url.fragment().map(|fragment| format!("#{fragment}")).unwrap_or_default(),
        "searchParams": url.query_pairs().collect::<Vec<_>>(),
    })
    .to_string()
}

fn bounded_runtime(timeout: Duration) -> rquickjs::Result<Runtime> {
    let runtime = Runtime::new()?;
    runtime.set_memory_limit(8 * 1024 * 1024);
    runtime.set_max_stack_size(128 * 1024);
    let deadline = Instant::now() + timeout;
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    Ok(runtime)
}

fn run_batch(nodes: &[&str]) -> rquickjs::Result<Vec<String>> {
    // MIPS routers need a longer deadline for large subscriptions.
    let timeout_seconds = if cfg!(target_arch = "mips") { 20 } else { 5 };
    let runtime = bounded_runtime(Duration::from_secs(timeout_seconds))?;
    use rquickjs::context::intrinsic::{Eval, Json, RegExp, RegExpCompiler};
    let ctx = Context::custom::<(Eval, Json, RegExpCompiler, RegExp)>(&runtime)?;
    ctx.with(|ctx| {
        let globals = ctx.globals();
        globals.set("parseSubscriptionUrl", Func::from(browser_url))?;
        globals.set(
            "decodeSubscriptionBase64",
            Func::from(|input: String| -> Option<String> {
                STANDARD
                    .decode(input)
                    .ok()
                    .map(|bytes| bytes.into_iter().map(char::from).collect())
            }),
        )?;
        ctx.eval::<(), _>(
            r#"
            globalThis.window = globalThis;
            globalThis.URL = function (uri) {
                const url = JSON.parse(parseSubscriptionUrl(uri));
                if (!url) throw new TypeError('Invalid URL');
                return url;
            };
            globalThis.atob = function (input) {
                const text = decodeSubscriptionBase64(input);
                if (typeof text !== 'string') throw new TypeError('Invalid base64');
                return text;
            };
        "#,
        )?;
        ctx.eval::<(), _>(GENERATOR)?;
        let generate: Function = ctx.eval(
            "(() => { const tags = Object.create(null); const nextIndexes = Object.create(null); return (uri) => { const { content } = generateConfigForCore(uri, 'xray', tag => tags[tag] === true, nextIndexes); tags[JSON.parse(content).tag] = true; return content; }; })()",
        )?;
        let mut bytes = 0;
        nodes.iter().map(|uri| {
            let output: String = generate.call((*uri,))?;
            bytes += output.len();
            if bytes > MAX_GENERATED_BYTES {
                return Err(rquickjs::Error::new_from_js_message("subscription", "outbounds", "output exceeds 1 MiB"));
            }
            Ok(output)
        }).collect()
    })
}

pub async fn parse(body: String) -> Result<Vec<serde_json::Value>, &'static str> {
    static WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let permit = WORKERS
        .try_acquire()
        .map_err(|_| "Генератор занят обработкой другой подписки")?;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        parse_inner(&body)
    })
    .await;
    result.map_err(|_| "Не удалось обработать подписку")?
}

const LEADING_NODE_KEYS: [&str; 4] = ["tag", "protocol", "settings", "streamSettings"];

fn order_node_keys(node: &mut serde_json::Value) {
    if let serde_json::Value::Object(object) = node {
        let mut entries: Vec<_> = std::mem::take(object).into_iter().collect();
        entries.sort_by_key(|(key, _)| {
            LEADING_NODE_KEYS
                .iter()
                .position(|leading| *leading == key.as_str())
                .unwrap_or(LEADING_NODE_KEYS.len())
        });
        object.extend(entries);
    }
}

fn parse_inner(body: &str) -> Result<Vec<serde_json::Value>, &'static str> {
    use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
    use serde_json::Value;
    let invalid = "Некорректная или пустая подписка Xray";
    fn clean(s: &str) -> &str {
        s.trim().trim_start_matches('\u{feff}').trim()
    }
    if body.len() > 1024 * 1024 {
        return Err(invalid);
    }
    let mut source = clean(body);
    let decoded;
    if !source.starts_with(['{', '[']) && !source.contains("://") {
        let compact: String = source.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        let data = [&STANDARD, &STANDARD_NO_PAD, &URL_SAFE, &URL_SAFE_NO_PAD]
            .iter()
            .find_map(|engine| engine.decode(&compact).ok())
            .ok_or(invalid)?;
        decoded = String::from_utf8(data).map_err(|_| invalid)?;
        source = clean(&decoded);
    }
    let is_json = source.starts_with(['{', '[']);
    let mut nodes = if is_json {
        let doc: Value = serde_json::from_str(source).map_err(|_| invalid)?;
        let doc = if doc.is_object() && doc.get("remarks").is_some() && doc.get("outbounds").is_some() {
            Value::Array(vec![doc])
        } else {
            doc
        };
        match doc {
            Value::Object(mut object) => match object.remove("outbounds") {
                Some(Value::Array(nodes)) => nodes,
                _ => return Err(invalid),
            },
            Value::Array(values) if values.iter().all(|v| v.get("outbounds").is_some()) => {
                let mut outbounds = Vec::new();
                let mut merged_tags = BTreeSet::new();
                let mut proxy_number = 0;
                for value in values {
                    let nodes = value["outbounds"].as_array().ok_or(invalid)?;
                    let mut local_tags = BTreeSet::new();
                    for node in nodes {
                        let tag = node
                            .get("tag")
                            .and_then(Value::as_str)
                            .filter(|tag| !tag.trim().is_empty())
                            .ok_or("В JSON отсутствует тег Outbound")?;
                        if !local_tags.insert(tag) {
                            return Err("В одном конфиге JSON повторяются теги Outbound");
                        }
                    }
                    let mut renamed = std::collections::BTreeMap::new();
                    let remarks = value["remarks"].as_str().map(str::trim).filter(|name| !name.is_empty());
                    for node in nodes {
                        let tag = node["tag"].as_str().ok_or(invalid)?;
                        let service = crate::xray_subscription_nodes::is_service_outbound(node);
                        let base = if service {
                            tag.to_owned()
                        } else {
                            proxy_number += 1;
                            remarks
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("proxy{proxy_number}"))
                        };
                        let mut candidate = base.clone();
                        let mut suffix = 2;
                        while merged_tags.contains(&candidate)
                            || (candidate != tag && local_tags.contains(candidate.as_str()))
                        {
                            candidate = format!("{base} {suffix}");
                            suffix += 1;
                        }
                        merged_tags.insert(candidate.clone());
                        renamed.insert(tag, candidate);
                    }
                    for node in nodes {
                        let mut node = node.clone();
                        let tag = node["tag"].as_str().ok_or(invalid)?;
                        node["tag"] = Value::String(renamed[tag].clone());
                        for path in crate::xray_subscription_nodes::OUTBOUND_REFERENCE_PATHS {
                            if let Some(reference) = node.pointer_mut(path)
                                && let Some(replacement) = reference.as_str().and_then(|tag| renamed.get(tag))
                            {
                                *reference = Value::String(replacement.clone());
                            }
                        }
                        outbounds.push(node);
                    }
                    if outbounds.len() > 1000 {
                        return Err(invalid);
                    }
                }
                outbounds
            }
            Value::Array(values) => values,
            _ => return Err(invalid),
        }
    } else {
        let uris: Vec<_> = source
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .take(1001)
            .collect();
        if uris.is_empty() || uris.len() > 1000 {
            return Err(invalid);
        }
        run_batch(&uris)
            .map_err(|_| "Не удалось разобрать один или несколько URI подписки")?
            .into_iter()
            .map(|value| serde_json::from_str(&value).map_err(|_| invalid))
            .collect::<Result<Vec<_>, _>>()?
    };
    if is_json {
        for node in &mut nodes {
            crate::xray_subscription_nodes::migrate_vless_vnext(node)?;
            order_node_keys(node);
        }
    }
    if nodes.is_empty()
        || nodes.len() > 1000
        || nodes
            .iter()
            .any(|node| node.get("protocol").and_then(Value::as_str).is_none_or(str::is_empty))
    {
        return Err(invalid);
    }
    let mut tags = BTreeSet::new();
    for node in &nodes {
        let tag = node
            .get("tag")
            .and_then(Value::as_str)
            .filter(|tag| !tag.trim().is_empty())
            .ok_or("В JSON отсутствует тег Outbound")?;
        if !tags.insert(tag) {
            return Err("В JSON повторяются теги Outbound");
        }
    }
    Ok(nodes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde_json::json;

    #[test]
    fn runtime_interrupts_cpu_and_memory_limits() {
        let run = |source, timeout| {
            let runtime = bounded_runtime(timeout).unwrap();
            let ctx = Context::custom::<rquickjs::context::intrinsic::Eval>(&runtime).unwrap();
            ctx.with(|ctx| {
                assert!(ctx.eval::<(), _>(source).is_err());
                ctx.catch()
                    .as_exception()
                    .and_then(|error| error.message())
                    .unwrap_or_default()
            })
        };
        assert!(run("for (;;) {}", Duration::from_millis(100)).contains("interrupted"));
        assert!(run("'x'.repeat(16 * 1024 * 1024)", Duration::from_secs(5)).contains("out of memory"));
        assert!(parse_inner(URI).is_ok());
    }

    const URI: &str =
        "vless://11111111-2222-4333-8444-555555555555@[2001:db8::1]:9443?type=ws&security=tls#%D0%A2%D0%B5%D1%81%D1%82";

    #[test]
    #[ignore = "explicit ARM64 benchmark"]
    fn benchmark_subscription_generation() {
        fn memory() -> (String, String) {
            let status = std::fs::read_to_string("/proc/self/status").unwrap();
            let field = |key| {
                status
                    .lines()
                    .find_map(|line| line.strip_prefix(key))
                    .unwrap()
                    .trim()
                    .to_owned()
            };
            (field("VmRSS:"), field("VmHWM:"))
        }

        assert!(parse_inner(URI).is_ok());
        eprintln!("after warm-up: {:?}", memory());
        for count in [10, 100, 500, 1000] {
            let plain = (0..count)
                .map(|n| {
                    format!("vless://11111111-2222-4333-8444-555555555555@node{n}.example:443?security=tls#Node-{n}")
                })
                .collect::<Vec<_>>()
                .join("\n");
            let json = serde_json::to_string(&parse_inner(&plain).unwrap()).unwrap();
            for (format, source) in [
                ("URI", plain.clone()),
                ("Base64 URI", STANDARD.encode(&plain)),
                ("JSON", json.clone()),
                ("Base64 JSON", STANDARD.encode(&json)),
            ] {
                let start = Instant::now();
                let parsed = parse_inner(&source).unwrap();
                assert_eq!(parsed.len(), count);
                let elapsed = start.elapsed();
                drop(parsed);
                eprintln!("{format} / {count}: {elapsed:?}; RSS, HWM {:?}", memory());
            }
        }
        for iteration in 1..=100 {
            assert_eq!(parse_inner(URI).unwrap().len(), 1);
            if iteration % 20 == 0 {
                eprintln!("iteration {iteration}: {:?}", memory());
            }
        }
    }

    #[test]
    fn generates_plain_and_base64url_uri_identically() {
        let outbounds = parse_inner(URI).unwrap();
        assert_eq!(outbounds[0]["tag"], "Тест");
        assert_eq!(outbounds[0]["settings"]["port"], 9443);
        assert_eq!(outbounds[0]["streamSettings"]["network"], "ws");
        assert_eq!(parse_inner(&URL_SAFE_NO_PAD.encode(URI)).unwrap(), outbounds);
    }

    #[test]
    fn generates_vmess_from_unpadded_base64url_payload() {
        let payload = json!({
            "add": "vmess.example",
            "port": 443,
            "id": "11111111-2222-4333-8444-555555555555",
            "ps": "p:_?S?IDssK^1<iuo~=HN~kDrn&1eY",
            "net": "ws",
            "tls": "tls"
        })
        .to_string();
        let encoded = URL_SAFE_NO_PAD.encode(payload);
        assert!(encoded.contains('-') && encoded.contains('_'));
        let node = parse_inner(&format!("vmess://{encoded}")).unwrap().remove(0);
        assert_eq!(node["tag"], "p:_?S?IDssK^1<iuo~=HN~kDrn&1eY");
        assert_eq!(node["settings"]["address"], "vmess.example");
    }

    #[test]
    fn generates_supported_proxy_protocols() {
        let vmess = STANDARD.encode(
            json!({
                "add":"vmess.example", "port":443, "id":"11111111-2222-4333-8444-555555555555",
                "ps":"VMess", "net":"ws", "tls":"tls"
            })
            .to_string(),
        );
        let shadowsocks = STANDARD.encode("aes-128-gcm:fixture");
        let body = format!(
            "{URI}\nvmess://{vmess}\ntrojan://fixture@trojan.example:443?security=tls#Trojan\nss://{shadowsocks}@ss.example:443#Shadowsocks\nhy2://fixture@hy.example:443#Hysteria"
        );
        let outbounds = parse_inner(&body).unwrap();
        let protocols: Vec<_> = outbounds
            .iter()
            .map(|node| node["protocol"].as_str().unwrap())
            .collect();
        assert_eq!(protocols, ["vless", "vmess", "trojan", "shadowsocks", "hysteria"]);
        assert_eq!(outbounds[1]["streamSettings"]["network"], "ws");
        assert_eq!(outbounds[2]["settings"]["password"], "fixture");
        assert_eq!(outbounds[3]["settings"]["method"], "aes-128-gcm");
        assert_eq!(outbounds[4]["settings"]["version"], 2);
    }

    #[test]
    fn generates_reality_xhttp_and_grpc_parameters() {
        let xhttp = parse_inner(
            "vless://11111111-2222-4333-8444-555555555555@edge.example:443?security=reality&type=xhttp&sni=front.example&fp=firefox&pbk=public-key&sid=0123456789abcdef&path=%2Fconnect&mode=packet-up#Edge",
        )
        .unwrap()
        .remove(0);
        assert_eq!(xhttp["streamSettings"]["network"], "xhttp");
        assert_eq!(xhttp["streamSettings"]["security"], "reality");
        assert_eq!(
            xhttp["streamSettings"]["realitySettings"]["serverName"],
            "front.example"
        );
        assert_eq!(xhttp["streamSettings"]["realitySettings"]["fingerprint"], "firefox");
        assert_eq!(xhttp["streamSettings"]["realitySettings"]["publicKey"], "public-key");
        assert_eq!(
            xhttp["streamSettings"]["realitySettings"]["shortId"],
            "0123456789abcdef"
        );
        assert_eq!(xhttp["streamSettings"]["xhttpSettings"]["path"], "/connect");
        assert_eq!(xhttp["streamSettings"]["xhttpSettings"]["mode"], "packet-up");

        let grpc = parse_inner(
            "vless://11111111-2222-4333-8444-555555555555@grpc.example:443?security=tls&type=grpc&serviceName=tunnel&mode=multi#Grpc",
        )
        .unwrap()
        .remove(0);
        assert_eq!(grpc["streamSettings"]["network"], "grpc");
        assert_eq!(grpc["streamSettings"]["grpcSettings"]["serviceName"], "tunnel");
        assert_eq!(grpc["streamSettings"]["grpcSettings"]["multiMode"], true);
    }

    #[test]
    fn generates_unique_tags_for_unnamed_nodes() {
        let body = (0..1000)
            .map(|n| format!("vless://11111111-2222-4333-8444-555555555555@node{n}.example:443?security=tls"))
            .collect::<Vec<_>>()
            .join("\n");
        let outbounds = parse_inner(&body).unwrap();
        assert_eq!(outbounds.len(), 1000);
        for (index, node) in outbounds.iter().enumerate() {
            assert_eq!(node["tag"], format!("vless_{}", index + 1));
        }
    }

    #[test]
    fn extracts_only_outbounds_from_json() {
        let node = json!({"tag":"test","protocol":"freedom","settings":{}});
        for doc in [
            json!({"outbounds":[node],"routing":{"rules":[]},"inbounds":[]}),
            json!([{"outbounds":[node]}]),
            json!([node]),
        ] {
            let parsed = parse_inner(&doc.to_string()).unwrap();
            assert_eq!(parsed.len(), 1);
            assert_eq!(parsed.first(), Some(&node));
            let parsed = parse_inner(&STANDARD.encode(doc.to_string())).unwrap();
            assert_eq!(parsed.len(), 1);
            assert_eq!(parsed.first(), Some(&node));
        }
    }

    #[test]
    fn migrates_only_legacy_vless_outbounds_in_mixed_json_subscription() {
        let legacy = json!({
            "tag":"legacy-vless",
            "protocol":"vless",
            "settings":{
                "vnext":[{"address":"edge.example","port":443,"users":[{
                    "id":"11111111-2222-4333-8444-555555555555",
                    "email":"legacy@example",
                    "encryption":"none",
                    "flow":"xtls-rprx-vision",
                    "level":3
                }]}],
                "multiplex":{"enabled":true,"concurrency":8}
            },
            "streamSettings":{"network":"ws","security":"tls","tlsSettings":{"serverName":"front.example"}}
        });
        let flat = json!({
            "tag":"already-flat",
            "protocol":"vless",
            "settings":{"address":"flat.example","port":8443,"id":"22222222-3333-4444-8555-666666666666","encryption":"none"}
        });
        let without_vnext = json!({"tag":"direct","protocol":"freedom","settings":{}});
        let without_legacy_vnext = json!({
            "tag":"already-flat-no-vnext",
            "protocol":"vless",
            "settings":{"address":"flat-no-vnext.example","port":443,"id":"33333333-4444-4555-8666-777777777777","encryption":"none"}
        });
        let expected = json!({
            "tag":"legacy-vless",
            "protocol":"vless",
            "settings":{
                "address":"edge.example",
                "port":443,
                "id":"11111111-2222-4333-8444-555555555555",
                "email":"legacy@example",
                "encryption":"none",
                "flow":"xtls-rprx-vision",
                "level":3,
                "multiplex":{"enabled":true,"concurrency":8}
            },
            "streamSettings":{"network":"ws","security":"tls","tlsSettings":{"serverName":"front.example"}}
        });
        let parsed = parse_inner(
            &json!({"outbounds":[legacy, flat.clone(), without_vnext.clone(), without_legacy_vnext.clone()]})
                .to_string(),
        )
        .unwrap();

        assert_eq!(parsed[0], expected);
        assert_eq!(parsed[1], flat);
        assert_eq!(parsed[2], without_vnext);
        assert_eq!(parsed[3], without_legacy_vnext);
    }

    #[test]
    fn keeps_vless_tag_and_fields_when_migrating_legacy_json() {
        let legacy = json!({
            "tag":"legacy",
            "protocol":"vless",
            "settings":{"vnext":[{"address":"edge.example","port":443,"users":[{
                "id":"11111111-2222-4333-8444-555555555555","email":"legacy@example","encryption":"none","flow":"xtls-rprx-vision"
            }]}]}
        });
        let migrated = parse_inner(&json!({"outbounds":[legacy.clone()]}).to_string())
            .unwrap()
            .remove(0);

        assert_eq!(migrated["tag"], "legacy");
        assert_eq!(migrated["settings"]["address"], "edge.example");
        assert_eq!(migrated["settings"]["port"], 443);
        assert_eq!(migrated["settings"]["id"], "11111111-2222-4333-8444-555555555555");
    }

    #[test]
    fn rejects_legacy_vless_shapes_that_cannot_be_flattened_safely() {
        let make =
            |vnext| json!({"outbounds":[{"tag":"legacy","protocol":"vless","settings":{"vnext":vnext}}]}).to_string();
        let server = json!({"address":"edge.example","port":443,"users":[{"id":"uuid","encryption":"none"}]});
        let multiple_servers = parse_inner(&make(json!([server.clone(), server.clone()]))).unwrap_err();
        assert!(multiple_servers.contains("ровно один сервер"));

        let multiple_users = parse_inner(&make(json!([{
            "address":"edge.example","port":443,"users":[{"id":"one"},{"id":"two"}]
        }])))
        .unwrap_err();
        assert!(multiple_users.contains("ровно одного пользователя"));

        let conflicting_fields = parse_inner(
            &json!({"outbounds":[{
                "tag":"legacy","protocol":"vless","settings":{
                    "address":"other.example","vnext":[server]
                }
            }]})
            .to_string(),
        )
        .unwrap_err();
        assert!(conflicting_fields.contains("конфликтующие плоские"));
    }

    #[test]
    fn rejects_missing_or_duplicate_json_outbound_tags_before_preview() {
        let valid = json!({"tag":"node","protocol":"freedom","settings":{}});
        let duplicate = json!({"outbounds":[valid.clone(), valid.clone()]});
        let missing_tag = json!({"outbounds":[{"protocol":"freedom","settings":{}}]});

        assert!(parse_inner(&duplicate.to_string()).is_err());
        assert!(parse_inner(&missing_tag.to_string()).is_err());
    }

    #[test]
    fn keeps_references_local_when_independent_configs_share_tags() {
        let config = json!({"outbounds":[
            {"tag":"proxy","protocol":"vless","proxySettings":{"tag":"direct"}},
            {"tag":"direct","protocol":"freedom"},
            {"tag":"block","protocol":"blackhole"}
        ]});
        let body = json!([config, config]).to_string();
        for input in [body.clone(), STANDARD.encode(body)] {
            let nodes = parse_inner(&input).unwrap();
            assert_eq!(nodes.len(), 6);
            assert_eq!(nodes[0]["proxySettings"]["tag"], "direct");
            assert_eq!(nodes[0]["tag"], "proxy1");
            assert_eq!(nodes[3]["tag"], "proxy2");
            assert_eq!(nodes[3]["proxySettings"]["tag"], "direct 2");
            assert_eq!(nodes[4]["tag"], "direct 2");
        }
    }

    #[test]
    fn rejects_empty_or_partially_invalid_input() {
        assert!(parse_inner("[]").is_err());
        assert!(parse_inner("<!doctype html>").is_err());
        assert!(parse_inner(&format!("{URI}\nnot-a-node")).is_err());
        assert!(parse_inner(r#"[{"tag":"invalid"}]"#).is_err());
    }
}
