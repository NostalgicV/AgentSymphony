use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn resolve_agy_binary() -> String {
    if let Ok(env_bin) = std::env::var("DEV_EPOCH_AGY_BIN") {
        if !env_bin.trim().is_empty() {
            return env_bin.trim().to_string();
        }
    }
    if let Some(home) = dirs::home_dir() {
        let candidates = [
            home.join("AppData")
                .join("Local")
                .join("agy")
                .join("bin")
                .join("agy.exe"),
            home.join(".local").join("bin").join("agy.exe"),
            home.join(".antigravity").join("bin").join("agy.exe"),
        ];
        for c in candidates {
            if c.exists() {
                return c.to_string_lossy().to_string();
            }
        }
    }
    "agy".to_string()
}

/// Transform raw `agy usage --json` output into the exact `{ ok, engine, fetchedAt, description, groups }` shape expected by `QuotaPopover`.
pub fn format_agy_quota_json(parsed: &Value) -> Value {
    let data = parsed
        .get("command")
        .and_then(|c| c.get("data"))
        .or_else(|| parsed.get("data"))
        .unwrap_or(parsed);

    let description = data
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let raw_groups = data
        .get("groups")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let groups: Vec<Value> = raw_groups
        .into_iter()
        .map(|g| {
            let name = g
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("Models")
                .to_string();
            let g_desc = g
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let buckets: Vec<Value> = g
                .get("buckets")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|b| {
                    let frac = b
                        .get("remaining_fraction")
                        .or_else(|| b.get("remainingFraction"))
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0)
                        .clamp(0.0, 1.0);
                    let window = b
                        .get("window")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let b_name = match window.as_str() {
                        "5h" => "5 小时剩余".to_string(),
                        "weekly" => "每周剩余".to_string(),
                        _ => b
                            .get("name")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&window)
                            .to_string(),
                    };
                    let id = b
                        .get("id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&window)
                        .to_string();
                    let reset_time = b
                        .get("reset_time")
                        .or_else(|| b.get("resetTime"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let b_desc = b
                        .get("description")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    json!({
                        "id": id,
                        "name": b_name,
                        "window": window,
                        "remainingFraction": frac,
                        "remainingPct": (frac * 100.0).round() as i64,
                        "resetTime": reset_time,
                        "description": b_desc
                    })
                })
                .collect();
            json!({
                "name": name,
                "description": g_desc,
                "buckets": buckets
            })
        })
        .collect();

    json!({
        "ok": true,
        "engine": "agy",
        "fetchedAt": now_ms(),
        "description": description,
        "groups": groups
    })
}

pub async fn query_agy_quota() -> Value {
    let bin = resolve_agy_binary();
    let mut cmd = Command::new(&bin);
    cmd.args(["usage", "--json"]);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = match tokio::time::timeout(Duration::from_secs(15), cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => {
            return json!({
                "ok": false,
                "engine": "agy",
                "message": format!("执行 agy usage 失败: {e}")
            });
        }
        Err(_) => {
            return json!({
                "ok": false,
                "engine": "agy",
                "message": "查询 Antigravity 额度超时"
            });
        }
    };

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() || stdout.is_empty() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return json!({
            "ok": false,
            "engine": "agy",
            "message": if stderr.is_empty() { "agy usage 返回空输出".into() } else { stderr }
        });
    }

    match serde_json::from_str::<Value>(&stdout) {
        Ok(parsed) => format_agy_quota_json(&parsed),
        Err(e) => json!({
            "ok": false,
            "engine": "agy",
            "message": format!("解析 agy usage JSON 失败: {e}")
        }),
    }
}

pub async fn query_deepseek_balance(provider_name: &str, base_url: &str, api_key: &str) -> Value {
    let base = base_url.trim().trim_end_matches('/');
    let root = base.strip_suffix("/v1").unwrap_or(base);
    let url = format!("{root}/user/balance");
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build()
    {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "engine": "openai", "message": e.to_string() }),
    };

    match client
        .get(&url)
        .header("authorization", format!("Bearer {api_key}"))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let parsed: Value = resp.json().await.unwrap_or(json!({}));
            let balances: Vec<Value> = parsed
                .get("balance_infos")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|b| {
                    json!({
                        "currency": b.get("currency").and_then(|v| v.as_str()).unwrap_or("CNY"),
                        "totalBalance": b.get("total_balance").and_then(|v| v.as_str()).unwrap_or("0"),
                        "grantedBalance": b.get("granted_balance").and_then(|v| v.as_str()).unwrap_or("0"),
                        "toppedUpBalance": b.get("topped_up_balance").and_then(|v| v.as_str()).unwrap_or("0")
                    })
                })
                .collect();
            json!({
                "ok": true,
                "engine": "openai",
                "providerName": provider_name,
                "fetchedAt": now_ms(),
                "balances": balances
            })
        }
        Ok(resp) => json!({
            "ok": false,
            "engine": "openai",
            "message": format!("查询余额失败：HTTP {}", resp.status().as_u16())
        }),
        Err(e) => json!({
            "ok": false,
            "engine": "openai",
            "message": format!("查询余额网络错误：{e}")
        }),
    }
}

pub fn resolve_codex_sessions_dir() -> PathBuf {
    if let Ok(home) = std::env::var("CODEX_HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home.trim()).join("sessions");
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".codex")
        .join("sessions")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_agy_quota_into_ui_groups_and_buckets() {
        let raw = json!({
            "command": {
                "data": {
                    "description": "Account quota",
                    "groups": [{
                        "name": "Gemini Models",
                        "description": "Gemini Neon",
                        "buckets": [{
                            "id": "g-5h",
                            "window": "5h",
                            "remaining_fraction": 0.72,
                            "reset_time": "2026-12-23T18:00:00Z"
                        }]
                    }]
                }
            }
        });
        let out = format_agy_quota_json(&raw);
        assert_eq!(out["ok"], true);
        assert_eq!(out["groups"][0]["name"], "Gemini Models");
        assert_eq!(out["groups"][0]["buckets"][0]["remainingPct"], 72);
        assert_eq!(out["groups"][0]["buckets"][0]["name"], "5 小时剩余");
    }
}
