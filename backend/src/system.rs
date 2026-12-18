use crate::controller::get_pid;
use crate::types::AppState;
use axum::extract::State;
use axum::response::Json;
use serde::Serialize;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

#[derive(Clone, Copy)]
struct ProcCpuSnapshot {
    pid: i32,
    proc_ticks: u64,
    total_ticks: u64,
}

#[derive(Default)]
struct CpuTracker {
    system_prev: Option<(u64, u64)>,
    proc_prev: Option<ProcCpuSnapshot>,
}

static CPU_TRACKER: OnceLock<Mutex<CpuTracker>> = OnceLock::new();

fn cpu_tracker() -> &'static Mutex<CpuTracker> {
    CPU_TRACKER.get_or_init(|| Mutex::new(CpuTracker::default()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CoreProcessStats {
    pid: i32,
    name: String,
    rss_bytes: u64,
    peak_rss_bytes: u64,
    threads: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_usage: Option<f64>,
}

fn memory_value(data: &serde_json::Value, key: &str) -> Option<u64> {
    data.get(key)?.as_u64().map(|value| value * 1024)
}

fn read_proc_total_and_idle_ticks() -> Option<(u64, u64)> {
    let content = std::fs::read_to_string("/proc/stat").ok()?;
    let cpu_line = content.lines().find(|line| line.starts_with("cpu "))?;
    let mut parts = cpu_line.split_whitespace();
    let _label = parts.next()?;
    let values: Vec<u64> = parts.filter_map(|v| v.parse::<u64>().ok()).collect();
    if values.len() < 4 {
        return None;
    }
    let total: u64 = values.iter().sum();
    let idle = values[3].saturating_add(values.get(4).copied().unwrap_or(0));
    Some((total, idle))
}

fn read_proc_loadavg() -> Option<[f64; 3]> {
    let content = std::fs::read_to_string("/proc/loadavg").ok()?;
    let mut parts = content.split_whitespace();
    let l1 = parts.next()?.parse::<f64>().ok()?;
    let l5 = parts.next()?.parse::<f64>().ok()?;
    let l15 = parts.next()?.parse::<f64>().ok()?;
    Some([l1, l5, l15])
}

fn read_proc_uptime() -> Option<u64> {
    let content = std::fs::read_to_string("/proc/uptime").ok()?;
    let first = content.split_whitespace().next()?;
    first.parse::<f64>().ok().map(|v| v as u64)
}

fn read_proc_conntrack() -> Option<(u64, u64)> {
    let used = std::fs::read_to_string("/proc/sys/net/netfilter/nf_conntrack_count")
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()?;
    let total = std::fs::read_to_string("/proc/sys/net/netfilter/nf_conntrack_max")
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()?;
    Some((used, total))
}

fn read_proc_meminfo_fallback() -> Option<(u64, u64)> {
    let content = std::fs::read_to_string("/proc/meminfo").ok()?;
    let mut mem_total_kb = None;
    let mut mem_avail_kb = None;
    let mut mem_free_kb = None;
    let mut buffers_kb = 0u64;
    let mut cached_kb = 0u64;

    for line in content.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let Some(val) = parts.next().and_then(|v| v.parse::<u64>().ok()) else {
            continue;
        };
        match key {
            "MemTotal:" => mem_total_kb = Some(val),
            "MemAvailable:" => mem_avail_kb = Some(val),
            "MemFree:" => mem_free_kb = Some(val),
            "Buffers:" => buffers_kb = val,
            "Cached:" => cached_kb = val,
            _ => {}
        }
    }

    let total_kb = mem_total_kb?;
    let free_like_kb = mem_avail_kb.or_else(|| mem_free_kb.map(|f| f + buffers_kb + cached_kb))?;
    let used_kb = total_kb.saturating_sub(free_like_kb);
    Some((used_kb * 1024, total_kb * 1024))
}

fn read_pid_ticks(pid: i32) -> Option<u64> {
    let content = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_, rest) = content.rsplit_once(')')?;
    let fields: Vec<&str> = rest.split_whitespace().collect();
    let utime = fields.get(11)?.parse::<u64>().ok()?;
    let stime = fields.get(12)?.parse::<u64>().ok()?;
    Some(utime.saturating_add(stime))
}

fn read_core_process_stats(core_name: &str, total_cpu_ticks: Option<u64>) -> Option<CoreProcessStats> {
    let pid = *get_pid(core_name).first()?;
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;

    let mut rss_kb = None;
    let mut hwm_kb = None;
    let mut threads = 1u32;

    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            rss_kb = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok());
        } else if let Some(rest) = line.strip_prefix("VmHWM:") {
            hwm_kb = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok());
        } else if let Some(rest) = line.strip_prefix("Threads:")
            && let Some(parsed) = rest.split_whitespace().next().and_then(|v| v.parse::<u32>().ok())
        {
            threads = parsed;
        }
    }

    let rss_bytes = rss_kb? * 1024;
    let peak_rss_bytes = hwm_kb.unwrap_or(rss_kb?) * 1024;

    let cpu_usage = match (total_cpu_ticks, read_pid_ticks(pid)) {
        (Some(total_ticks), Some(proc_ticks)) => {
            let mut guard = cpu_tracker().lock().unwrap();
            let usage = guard.proc_prev.and_then(|prev| {
                if prev.pid != pid || total_ticks <= prev.total_ticks || proc_ticks < prev.proc_ticks {
                    return None;
                }
                let delta_total = (total_ticks - prev.total_ticks) as f64;
                let delta_proc = (proc_ticks - prev.proc_ticks) as f64;
                Some(((delta_proc / delta_total) * 100.0).clamp(0.0, 100.0))
            });
            guard.proc_prev = Some(ProcCpuSnapshot {
                pid,
                proc_ticks,
                total_ticks,
            });
            usage
        }
        _ => None,
    };

    Some(CoreProcessStats {
        pid,
        name: core_name.to_string(),
        rss_bytes,
        peak_rss_bytes,
        threads,
        cpu_usage,
    })
}

fn sample_proc_system_cpu(ticks: Option<(u64, u64)>) -> Option<f64> {
    let (total, idle) = ticks?;
    let mut guard = cpu_tracker().lock().unwrap();
    let usage = guard.system_prev.and_then(|(prev_total, prev_idle)| {
        if total <= prev_total || idle < prev_idle {
            return None;
        }
        let delta_total = (total - prev_total) as f64;
        let delta_idle = (idle - prev_idle) as f64;
        Some((((delta_total - delta_idle) / delta_total) * 100.0).clamp(0.0, 100.0))
    });
    guard.system_prev = Some((total, idle));
    usage
}

pub async fn get_system_stats(State(state): State<AppState>) -> Json<serde_json::Value> {
    let core_name = state.core.read().unwrap().name.clone();

    let mut request = state
        .http_client
        .get("http://127.0.0.1:79/rci/show/system")
        .timeout(Duration::from_secs(5));
    if let Some(token) = state.rci_token.as_ref() {
        request = request.header("X-Ndma-Tkn", token);
    }

    let rci_data = match request.send().await {
        Ok(response) if response.status().is_success() => response.json::<serde_json::Value>().await.ok(),
        _ => None,
    };

    let proc_snapshot = tokio::task::spawn_blocking(move || {
        let cpu_ticks = read_proc_total_and_idle_ticks();
        let proc_cpu = sample_proc_system_cpu(cpu_ticks);
        let load_avg = read_proc_loadavg();
        let proc_uptime = read_proc_uptime();
        let proc_conntrack = read_proc_conntrack();
        let proc_mem = read_proc_meminfo_fallback();
        let core_process = read_core_process_stats(&core_name, cpu_ticks.map(|(total, _)| total));
        (proc_cpu, load_avg, proc_uptime, proc_conntrack, proc_mem, core_process)
    })
    .await
    .ok();

    let (proc_cpu, load_avg, proc_uptime, proc_conntrack, proc_mem, core_process) = proc_snapshot.unwrap_or_default();

    let rci_mem_total = rci_data.as_ref().and_then(|d| memory_value(d, "memtotal"));
    let rci_mem_used = rci_data
        .as_ref()
        .and_then(|d| d.get("memory"))
        .and_then(|value| value.as_str())
        .and_then(|value| value.split_once('/'))
        .and_then(|(used, _)| used.parse::<u64>().ok())
        .map(|value| value * 1024);
    let rci_cpu = rci_data
        .as_ref()
        .and_then(|d| d.get("cpuload"))
        .and_then(|value| value.as_f64());

    let memory_used = rci_mem_used.or_else(|| proc_mem.map(|(used, _)| used));
    let memory_total = rci_mem_total.or_else(|| proc_mem.map(|(_, total)| total));
    let cpu_usage = rci_cpu.or(proc_cpu);

    let rci_conntrack = rci_data.as_ref().and_then(|d| {
        let total = d.get("conntotal")?.as_u64()?;
        let free = d.get("connfree")?.as_u64()?;
        Some((total.saturating_sub(free), total))
    });
    let (conn_used, conn_total) = match rci_conntrack.or(proc_conntrack) {
        Some((u, t)) => (Some(u), Some(t)),
        None => (None, None),
    };

    let uptime_seconds = rci_data
        .as_ref()
        .and_then(|d| {
            d.get("uptime")
                .and_then(|v| v.as_str().and_then(|s| s.parse::<u64>().ok()).or_else(|| v.as_u64()))
        })
        .or(proc_uptime);

    match (memory_used, memory_total, cpu_usage) {
        (Some(memory_used), Some(memory_total), Some(cpu_usage)) => {
            let mut payload = serde_json::json!({
                "success": true,
                "memoryUsed": memory_used,
                "memoryTotal": memory_total,
                "cpuUsage": cpu_usage,
            });
            if let Some(obj) = payload.as_object_mut() {
                if let Some(used) = conn_used {
                    obj.insert("connUsed".into(), serde_json::json!(used));
                }
                if let Some(total) = conn_total {
                    obj.insert("connTotal".into(), serde_json::json!(total));
                }
                if let Some(uptime) = uptime_seconds {
                    obj.insert("uptimeSeconds".into(), serde_json::json!(uptime));
                }
                if let Some(load) = load_avg {
                    obj.insert("loadAvg".into(), serde_json::json!(load));
                }
                if let Some(proc_info) = core_process
                    && let Ok(val) = serde_json::to_value(proc_info)
                {
                    obj.insert("coreProcess".into(), val);
                }
            }
            Json(payload)
        }
        _ => Json(serde_json::json!({
            "success": false,
            "error": "Не удалось получить системные метрики",
        })),
    }
}
