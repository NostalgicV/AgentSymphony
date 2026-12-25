use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdout, Command};

use crate::openai_compat::ProviderTestResult;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn now_iso() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let secs = ms.div_euclid(1000);
    let sub_ms = ms.rem_euclid(1000);
    let days = secs.div_euclid(86400);
    let sec_of_day = secs.rem_euclid(86400);
    let hour = sec_of_day / 3600;
    let min = (sec_of_day % 3600) / 60;
    let sec = sec_of_day % 60;
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{sub_ms:03}Z")
}

pub fn resolve_workbuddy_cli_script() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("DEV_EPOCH_WORKBUDDY_CLI") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for anc in exe.ancestors().skip(1).take(6) {
            let cand = anc.join("scripts").join("workbuddy-cli.mjs");
            if cand.exists() {
                return Some(cand);
            }
        }
    }
    let rel = PathBuf::from("scripts/workbuddy-cli.mjs");
    if rel.exists() {
        return Some(rel);
    }
    None
}

pub fn resolve_node_binary() -> String {
    if let Ok(p) = std::env::var("DEV_EPOCH_NODE_BIN") {
        if Path::new(&p).exists() {
            return p;
        }
    }
    #[cfg(windows)]
    {
        for cand in [
            r"C:\Program Files\nodejs\node.exe",
            r"C:\Program Files (x86)\nodejs\node.exe",
        ] {
            if Path::new(cand).exists() {
                return cand.to_string();
            }
        }
    }
    "node".to_string()
}

async fn run_workbuddy_json(cmd_name: &str, payload: Value, timeout_secs: u64) -> Result<Value, String> {
    let script = resolve_workbuddy_cli_script()
        .ok_or_else(|| "未找到 WorkBuddy 适配器脚本 scripts/workbuddy-cli.mjs".to_string())?;
    let node_bin = resolve_node_binary();
    let mut cmd = Command::new(&node_bin);
    cmd.arg(&script)
        .arg(cmd_name)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 WorkBuddy 本机插件桥接（需要本机 Node）：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let encoded = serde_json::to_vec(&payload).unwrap_or_default();
        let _ = stdin.write_all(&encoded).await;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait_with_output())
        .await
        .map_err(|_| format!("WorkBuddy {cmd_name} 请求超时（>{timeout_secs}s）"))?
        .map_err(|e| format!("执行 WorkBuddy 插件失败：{e}"))?;

    let raw_out = String::from_utf8_lossy(&output.stdout);
    let last_line = raw_out
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim();

    // On Windows, native N-API teardown (e.g. Turing SDK / libuv) can occasionally exit non-zero
    // AFTER valid JSON was already flushed to stdout. Accept parsed JSON if present.
    if let Ok(parsed) = serde_json::from_str::<Value>(last_line) {
        if parsed.is_object() {
            return Ok(parsed);
        }
    }

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = raw_out.trim().to_string();
        let msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("WorkBuddy 桥接退出码 {:?}", output.status.code())
        };
        return Err(msg);
    }

    serde_json::from_str::<Value>(last_line)
        .map_err(|e| format!("解析 WorkBuddy 返回结果失败：{e}"))
}

pub async fn test_workbuddy_provider(base_url: &str, model: &str) -> ProviderTestResult {
    let started = Instant::now();
    let url = if base_url.trim().is_empty() {
        "workbuddy://cn"
    } else {
        base_url.trim()
    };
    match run_workbuddy_json("test", json!({ "baseUrl": url, "model": model }), 25).await {
        Ok(val) => {
            let models: Vec<String> = val
                .get("models")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let message = val
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("WorkBuddy 连接成功")
                .to_string();
            ProviderTestResult {
                ok: val.get("ok").and_then(|v| v.as_bool()).unwrap_or(true),
                models,
                message,
                latency_ms: started.elapsed().as_millis(),
                error: None,
            }
        }
        Err(err) => ProviderTestResult {
            ok: false,
            models: vec![],
            message: err.clone(),
            latency_ms: started.elapsed().as_millis(),
            error: Some(err),
        },
    }
}

pub async fn probe_workbuddy_model(
    base_url: &str,
    model: &str,
    reasoning_effort: &str,
    provider_name: &str,
) -> Value {
    let url = if base_url.trim().is_empty() {
        "workbuddy://cn"
    } else {
        base_url.trim()
    };
    match run_workbuddy_json(
        "probe",
        json!({
            "baseUrl": url,
            "model": model,
            "reasoningEffort": reasoning_effort,
            "providerName": provider_name
        }),
        30,
    )
    .await
    {
        Ok(val) => val,
        Err(err) => json!({
            "ok": false,
            "engine": "openai",
            "model": model,
            "error": err
        }),
    }
}

pub async fn query_workbuddy_credits(provider_name: &str, base_url: &str) -> Value {
    let url = if base_url.trim().is_empty() {
        "workbuddy://cn"
    } else {
        base_url.trim()
    };
    match run_workbuddy_json("credits", json!({ "baseUrl": url }), 20).await {
        Ok(val) => {
            if let Some(c) = val.get("credits").filter(|v| v.is_object()) {
                let total = c.get("total").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let formatted = c
                    .get("formatted")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| format!("{total:.2} 积分"));
                let nickname = c.get("nickname").and_then(|v| v.as_str()).unwrap_or("");
                let label = if nickname.is_empty() {
                    provider_name.to_string()
                } else {
                    format!("{provider_name} · {nickname}")
                };
                return json!({
                    "ok": true,
                    "engine": "openai",
                    "providerName": label,
                    "fetchedAt": now_iso(),
                    "balances": [{
                        "currency": "积分",
                        "total": formatted,
                        "granted": "",
                        "toppedUp": ""
                    }]
                });
            }
            json!({
                "ok": false,
                "engine": "openai",
                "providerName": provider_name,
                "message": "未能获取到 WorkBuddy 积分信息，请确认本机已登录 WorkBuddy"
            })
        }
        Err(err) => json!({
            "ok": false,
            "engine": "openai",
            "providerName": provider_name,
            "message": err
        }),
    }
}

pub struct WorkBuddyChatProcess {
    pub child: Child,
    pub lines: tokio::io::Lines<BufReader<ChildStdout>>,
}

pub async fn spawn_workbuddy_chat_stream(
    base_url: &str,
    body: &Value,
) -> Result<WorkBuddyChatProcess, String> {
    let script = resolve_workbuddy_cli_script()
        .ok_or_else(|| "未找到 WorkBuddy 适配器脚本 scripts/workbuddy-cli.mjs".to_string())?;
    let node_bin = resolve_node_binary();
    let url = if base_url.trim().is_empty() {
        "workbuddy://cn"
    } else {
        base_url.trim()
    };

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&script)
        .arg("chat")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 WorkBuddy 对话桥接：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let payload = json!({ "baseUrl": url, "body": body });
        let encoded = serde_json::to_vec(&payload).unwrap_or_default();
        stdin
            .write_all(&encoded)
            .await
            .map_err(|e| format!("写入 WorkBuddy 请求失败：{e}"))?;
        let _ = stdin.shutdown().await;
    }
    let stdout = child.stdout.take().ok_or("无法读取 WorkBuddy 流式输出")?;
    let lines = BufReader::new(stdout).lines();
    Ok(WorkBuddyChatProcess { child, lines })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_node_binary_non_empty() {
        assert!(!resolve_node_binary().is_empty());
    }
}
