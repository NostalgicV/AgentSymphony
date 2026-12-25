use std::path::Path;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn build_codex_command(bin: &str) -> Command {
    #[cfg(windows)]
    {
        let low = bin.to_ascii_lowercase();
        if low.ends_with(".cmd") || low.ends_with(".bat") {
            let mut cmd = Command::new("cmd.exe");
            cmd.args(["/C", bin]);
            cmd.creation_flags(CREATE_NO_WINDOW);
            return cmd;
        }
    }
    let mut cmd = Command::new(bin);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

pub fn resolve_codex_binary() -> String {
    if let Ok(env_bin) = std::env::var("DEV_EPOCH_CODEX_BIN") {
        if !env_bin.trim().is_empty() && Path::new(env_bin.trim()).exists() {
            return env_bin.trim().to_string();
        }
    }
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            for rel in [
                r"Programs\OpenAI\Codex\bin\codex.exe",
                r"OpenAI\Codex\bin\codex.exe",
            ] {
                let p = Path::new(&local).join(rel);
                if p.exists() {
                    return p.to_string_lossy().to_string();
                }
            }
        }
        if let Ok(appdata) = std::env::var("APPDATA") {
            // Prefer the vendored native codex.exe over codex.cmd to avoid cmd.exe quoting issues
            for arch_dir in [
                r"npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe",
                r"npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-arm64\vendor\aarch64-pc-windows-msvc\bin\codex.exe",
            ] {
                let p = Path::new(&appdata).join(arch_dir);
                if p.exists() {
                    return p.to_string_lossy().to_string();
                }
            }
            for name in ["codex.exe", "codex.cmd"] {
                let p = Path::new(&appdata).join("npm").join(name);
                if p.exists() {
                    return p.to_string_lossy().to_string();
                }
            }
        }
    }
    "codex".to_string()
}

pub fn read_codex_local_models() -> Value {
    let codex_home = std::env::var("CODEX_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".codex"));

    let mut default_model = String::new();
    let mut default_effort = String::new();
    let mut models: Vec<Value> = Vec::new();
    let mut index_by_id: std::collections::HashMap<String, usize> = std::collections::HashMap::new();

    if let Ok(cfg_text) = std::fs::read_to_string(codex_home.join("config.toml")) {
        for line in cfg_text.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('#') {
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("model") {
                if let Some(val) = rest.trim_start().strip_prefix('=') {
                    let clean = val.trim().trim_matches(|c| c == '"' || c == '\'').trim();
                    if !clean.is_empty() && default_model.is_empty() {
                        default_model = clean.to_string();
                    }
                }
            } else if let Some(rest) = trimmed.strip_prefix("model_reasoning_effort") {
                if let Some(val) = rest.trim_start().strip_prefix('=') {
                    let clean = val.trim().trim_matches(|c| c == '"' || c == '\'').trim();
                    if !clean.is_empty() && default_effort.is_empty() {
                        default_effort = clean.to_string();
                    }
                }
            }
        }
    }

    if !default_model.is_empty() {
        index_by_id.insert(default_model.clone(), models.len());
        models.push(json!({
            "id": default_model,
            "name": format!("{default_model} (默认)"),
            "reasoningLevels": ["low", "medium", "high", "xhigh"],
            "contextWindow": 0
        }));
    }

    if let Ok(raw) = std::fs::read_to_string(codex_home.join("models_cache.json")) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            let mut arr = parsed
                .get("models")
                .or_else(|| parsed.get("data"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            arr.sort_by_key(|m| {
                if m.get("visibility").and_then(|v| v.as_str()) == Some("list") || m.get("visibility").is_none() {
                    0
                } else {
                    1
                }
            });
            for m in arr {
                let slug = m
                    .get("slug")
                    .or_else(|| m.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if slug.is_empty() || slug == "gpt-reserve" {
                    continue;
                }
                let name = m
                    .get("display_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or(slug);
                let levels: Vec<String> = m
                    .get("supported_reasoning_levels")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| {
                                x.as_str()
                                    .or_else(|| x.get("effort").and_then(|e| e.as_str()))
                                    .map(String::from)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let ctx_win = m
                    .get("context_window")
                    .or_else(|| m.get("max_context_tokens"))
                    .or_else(|| m.get("context_length"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                if let Some(&idx) = index_by_id.get(slug) {
                    if let Some(entry) = models.get_mut(idx).and_then(|v| v.as_object_mut()) {
                        if !levels.is_empty() {
                            entry.insert("reasoningLevels".into(), json!(levels));
                        }
                        if ctx_win > 0 {
                            entry.insert("contextWindow".into(), json!(ctx_win));
                        }
                    }
                    continue;
                }
                index_by_id.insert(slug.to_string(), models.len());
                models.push(json!({
                    "id": slug,
                    "name": name,
                    "reasoningLevels": levels,
                    "contextWindow": ctx_win
                }));
            }
        }
    }

    json!({
        "defaultModel": default_model,
        "defaultReasoningEffort": default_effort,
        "models": models
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexExecOutput {
    pub ok: bool,
    pub thread_id: String,
    pub text: String,
    pub duration_ms: u128,
    pub usage: Option<Value>,
}

/// Option A sandbox mapping for Codex CLI:
/// - Explicit `sandboxReadonly: true` -> `read-only`
/// - Specialist child -> `workspace-write` (unless `sandboxReadonly`)
/// - Orchestrator Hub:
///   - `allowWrite == false` -> `read-only`
///   - `delegationMode == "hybrid"` -> `workspace-write`
///   - `strict-delegate` (default) -> `read-only` (physically prevents Hub from editing code)
/// - Normal standalone Codex conversation -> `workspace-write`
pub fn codex_sandbox_mode_for_session(doc: &Value, orch_enabled: bool, orchestrator: Option<&Value>) -> &'static str {
    if doc.get("sandboxReadonly").and_then(|v| v.as_bool()) == Some(true) {
        return "read-only";
    }
    if doc.get("isSpecialistChild").and_then(|v| v.as_bool()) == Some(true) {
        return "workspace-write";
    }
    if orch_enabled {
        let allow_write = orchestrator
            .and_then(|o| o.get("policy"))
            .and_then(|p| p.get("allowWrite"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if !allow_write {
            return "read-only";
        }
        let delegation_mode = orchestrator
            .and_then(|o| o.get("policy"))
            .and_then(|p| p.get("delegationMode"))
            .and_then(|v| v.as_str())
            .unwrap_or("strict-delegate");
        return if delegation_mode == "hybrid" {
            "workspace-write"
        } else {
            "read-only"
        };
    }
    "workspace-write"
}

/// Parses a single JSONL line from `codex exec --json`.
#[derive(Debug, Clone, PartialEq)]
pub enum CodexJsonlEvent {
    ThreadStarted(String),
    Text { item_id: String, text: String, completed: bool },
    Thinking { item_id: String, text: String, completed: bool },
    ToolCall(Value),
    Usage(Value),
    Error(String),
}

pub fn parse_codex_jsonl_line(line: &str) -> Option<CodexJsonlEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match ev_type {
        "thread.started" => val
            .get("thread_id")
            .and_then(|v| v.as_str())
            .map(|s| CodexJsonlEvent::ThreadStarted(s.to_string())),
        "item.started" | "item.completed" | "item.updated" => {
            let item = val.get("item")?;
            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let item_id = item
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let completed = ev_type == "item.completed";
            if item_type == "agent_message" {
                let text = item.get("text").and_then(|v| v.as_str()).unwrap_or("");
                if text.is_empty() {
                    return None;
                }
                return Some(CodexJsonlEvent::Text {
                    item_id,
                    text: text.to_string(),
                    completed,
                });
            }
            if item_type == "reasoning" {
                let text = item
                    .get("text")
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        item.get("summary")
                            .and_then(|s| s.as_array())
                            .and_then(|a| a.first())
                            .and_then(|x| x.as_str().or_else(|| x.get("text").and_then(|t| t.as_str())))
                    })
                    .unwrap_or("");
                if text.is_empty() {
                    return None;
                }
                return Some(CodexJsonlEvent::Thinking {
                    item_id,
                    text: text.to_string(),
                    completed,
                });
            }
            if matches!(item_type, "command_execution" | "file_change" | "mcp_tool_call" | "web_search") {
                let call_id = if item_id.is_empty() { "codex-tc".to_string() } else { item_id };
                let status = match item.get("status").and_then(|v| v.as_str()) {
                    Some("completed") => "completed",
                    Some("failed") => "failed",
                    _ if completed => "completed",
                    _ => "in_progress",
                };
                let (name, title, input, output) = match item_type {
                    "command_execution" => {
                        let cmd = item.get("command").and_then(|v| v.as_str()).unwrap_or("shell");
                        let out = item.get("aggregated_output").and_then(|v| v.as_str()).unwrap_or("");
                        let mut inp = json!({ "command": cmd });
                        if let Some(code) = item.get("exit_code").and_then(|v| v.as_i64()) {
                            inp["exitCode"] = json!(code);
                        }
                        ("command_execution".to_string(), cmd.to_string(), inp, out.to_string())
                    }
                    "file_change" => {
                        let changes = item.get("changes").cloned().unwrap_or_else(|| json!([]));
                        let label = changes
                            .as_array()
                            .and_then(|a| a.first())
                            .and_then(|c| c.get("path"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("文件变更")
                            .to_string();
                        ("file_change".to_string(), label, changes, String::new())
                    }
                    "mcp_tool_call" => {
                        let tool = item.get("tool").and_then(|v| v.as_str()).unwrap_or("mcp");
                        let server = item.get("server").and_then(|v| v.as_str()).unwrap_or("");
                        let t = if server.is_empty() { tool.to_string() } else { format!("{server}:{tool}") };
                        let inp = item.get("arguments").cloned().unwrap_or(Value::Null);
                        let out = item.get("result").map(|v| v.to_string()).unwrap_or_default();
                        (tool.to_string(), t, inp, out)
                    }
                    _ => {
                        let q = item.get("query").and_then(|v| v.as_str()).unwrap_or("web_search");
                        ("web_search".to_string(), q.to_string(), json!({ "query": q }), String::new())
                    }
                };
                return Some(CodexJsonlEvent::ToolCall(json!({
                    "callId": call_id,
                    "name": name,
                    "title": title,
                    "status": status,
                    "input": input,
                    "output": output
                })));
            }
            None
        }
        "turn.completed" => val.get("usage").cloned().map(CodexJsonlEvent::Usage),
        "error" | "turn.failed" => {
            let msg = val
                .get("message")
                .or_else(|| val.get("error").and_then(|e| e.get("message")))
                .and_then(|v| v.as_str())
                .unwrap_or("Codex 执行失败");
            Some(CodexJsonlEvent::Error(msg.to_string()))
        }
        _ => None,
    }
}

/// Runs `codex exec` or `codex exec resume <thread_id>` directly from Rust without Node overhead.
pub async fn run_codex_exec(
    cwd: &str,
    prompt: &str,
    model: &str,
    resume_thread_id: Option<&str>,
    sandbox_readonly: bool,
    timeout_secs: u64,
) -> Result<CodexExecOutput, String> {
    let started = Instant::now();
    let bin = resolve_codex_binary();
    let mut cmd = build_codex_command(&bin);
    cmd.arg("exec");
    if let Some(tid) = resume_thread_id.filter(|s| !s.trim().is_empty()) {
        cmd.args(["resume", tid.trim()]);
    }
    cmd.args(["--json", "--skip-git-repo-check"]);
    if !model.trim().is_empty() {
        cmd.args(["--model", model.trim()]);
    }
    if sandbox_readonly {
        cmd.args(["--sandbox", "read-only"]);
    }
    cmd.arg(prompt);
    if !cwd.trim().is_empty() && Path::new(cwd.trim()).is_dir() {
        cmd.current_dir(cwd.trim());
    }
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 Codex CLI ({bin}) 失败: {e}"))?;
    let stdout = child.stdout.take().ok_or("无法读取 Codex stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let mut thread_id = resume_thread_id.unwrap_or("").to_string();
    let mut texts_by_id: Vec<(String, String)> = Vec::new();
    let mut usage = None;
    let mut last_err = None;

    let read_res = tokio::time::timeout(Duration::from_secs(timeout_secs.max(15)), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(ev) = parse_codex_jsonl_line(&line) {
                match ev {
                    CodexJsonlEvent::ThreadStarted(tid) => thread_id = tid,
                    CodexJsonlEvent::Text { item_id, text, .. } => {
                        if !item_id.is_empty() {
                            if let Some(existing) = texts_by_id.iter_mut().find(|(id, _)| id == &item_id) {
                                existing.1 = text;
                                continue;
                            }
                        }
                        texts_by_id.push((item_id, text));
                    }
                    CodexJsonlEvent::Usage(u) => usage = Some(u),
                    CodexJsonlEvent::Error(e) => last_err = Some(e),
                    CodexJsonlEvent::Thinking { .. } | CodexJsonlEvent::ToolCall(_) => {}
                }
            }
        }
    })
    .await;

    let texts: Vec<String> = texts_by_id.into_iter().map(|(_, t)| t).collect();

    if read_res.is_err() {
        let _ = child.kill().await;
        return Err(format!("Codex CLI 执行超时 ({timeout_secs}s)"));
    }

    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() && texts.is_empty() {
        return Err(last_err.unwrap_or_else(|| format!("Codex exited with {status}")));
    }
    Ok(CodexExecOutput {
        ok: true,
        thread_id,
        text: texts.join("\n\n"),
        duration_ms: started.elapsed().as_millis(),
        usage,
    })
}

pub async fn probe_codex_version() -> Value {
    static CACHED: OnceLock<Value> = OnceLock::new();
    if let Some(v) = CACHED.get() {
        return v.clone();
    }
    let bin = resolve_codex_binary();
    let mut cmd = build_codex_command(&bin);
    cmd.arg("--version")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let res = match tokio::time::timeout(Duration::from_secs(6), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
            // Extract semver token like "0.42.0" from "codex-cli 0.42.0"
            let ver = raw
                .split_whitespace()
                .find(|tok| tok.chars().next().map(|c| c.is_ascii_digit() || c == 'v').unwrap_or(false))
                .map(|s| s.trim_start_matches('v').to_string())
                .unwrap_or_else(|| raw.clone());
            json!({
                "ok": true,
                "available": true,
                "binary": bin,
                "executable": bin,
                "version": ver
            })
        }
        _ => json!({
            "ok": false,
            "available": false,
            "binary": bin,
            "executable": bin,
            "version": Value::Null
        }),
    };
    if res.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        let _ = CACHED.set(res.clone());
    }
    res
}

/// Reads the most recent Codex local session rollout JSONL under `~/.codex/sessions`
/// to extract ChatGPT/Codex rate-limit buckets and token telemetry.
pub fn query_codex_quota_local() -> Value {
    let codex_home = std::env::var("CODEX_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".codex"));
    let sessions_root = codex_home.join("sessions");
    if !sessions_root.is_dir() {
        return json!({
            "ok": false,
            "engine": "codex",
            "message": "本机未检测到 Codex 会话记录，请先在 Codex CLI 登录并运行一次对话"
        });
    }

    // Collect newest .jsonl rollout files (walk year/month/day descending, check up to 8 newest)
    let mut files: Vec<std::path::PathBuf> = Vec::new();
    let mut stack = vec![sessions_root];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
        for ent in entries {
            let p = ent.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                files.push(p);
            }
        }
    }
    files.sort_by(|a, b| {
        let bm = b.metadata().and_then(|m| m.modified()).ok();
        let am = a.metadata().and_then(|m| m.modified()).ok();
        bm.cmp(&am)
    });

    for fp in files.into_iter().take(8) {
        let Ok(raw) = std::fs::read_to_string(&fp) else {
            continue;
        };
        for line in raw.lines().rev() {
            if !line.contains("rate_limits") {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let Some(rl) = obj.get("payload").and_then(|p| p.get("rate_limits")) else {
                continue;
            };
            let mut buckets = Vec::new();
            for (key, label) in [("primary", "主窗口限额"), ("secondary", "周/次窗口限额")] {
                if let Some(win) = rl.get(key).filter(|v| v.is_object()) {
                    let used_pct = win.get("used_percent").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let rem_pct = (100.0 - used_pct).clamp(0.0, 100.0);
                    let mins = win.get("window_minutes").and_then(|v| v.as_u64()).unwrap_or(0);
                    let win_str = if mins >= 1440 {
                        format!("{}天", mins / 1440)
                    } else if mins >= 60 {
                        format!("{}小时", mins / 60)
                    } else if mins > 0 {
                        format!("{mins}分钟")
                    } else {
                        String::new()
                    };
                    let reset_time = win
                        .get("resets_at")
                        .and_then(|v| v.as_i64())
                        .map(|ts| format!("{ts}"))
                        .unwrap_or_default();
                    buckets.push(json!({
                        "id": key,
                        "name": label,
                        "window": win_str,
                        "remainingFraction": rem_pct / 100.0,
                        "remainingPct": rem_pct.round() as i64,
                        "resetTime": reset_time
                    }));
                }
            }
            if !buckets.is_empty() {
                return json!({
                    "ok": true,
                    "engine": "codex",
                    "description": "来自本机 Codex 最近会话遥测",
                    "groups": [{
                        "name": "Codex 限额",
                        "buckets": buckets
                    }]
                });
            }
        }
    }

    json!({
        "ok": false,
        "engine": "codex",
        "message": "本机 Codex 会话中暂无限额遥测数据"
    })
}

/// Extracts the latest single-request context window occupancy (`last_token_usage` + `model_context_window`)
/// from a Codex rollout JSONL string. Unlike `turn.completed.usage` (which sums ALL tool calls in a turn),
/// `last_token_usage` accurately reflects the current context window usage.
pub fn parse_codex_rollout_context_window(raw: &str) -> Option<Value> {
    for line in raw.lines().rev() {
        if !line.contains("token_count") {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(payload) = obj.get("payload") else {
            continue;
        };
        if payload.get("type").and_then(|v| v.as_str()) != Some("token_count") {
            continue;
        }
        let Some(info) = payload.get("info") else {
            continue;
        };
        let size = info
            .get("model_context_window")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let last = info.get("last_token_usage");
        let used = last
            .and_then(|u| u.get("total_tokens").and_then(|v| v.as_u64()))
            .filter(|&n| n > 0)
            .or_else(|| {
                last.map(|u| {
                    let inp = u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let out = u.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    inp + out
                })
                .filter(|&n| n > 0)
            })
            .unwrap_or(0);
        if used > 0 {
            return Some(if size > 0 {
                json!({ "used": used, "size": size })
            } else {
                json!({ "used": used })
            });
        }
    }
    None
}

/// Finds the Codex rollout JSONL matching `thread_id` under `~/.codex/sessions/YYYY/MM/DD`
/// and returns its latest single-request `{ used, size? }` context window reading.
pub fn read_codex_rollout_context_window(thread_id: &str) -> Option<Value> {
    let tid = thread_id.trim();
    if tid.is_empty() {
        return None;
    }
    let codex_home = std::env::var("CODEX_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".codex"));
    let sessions_root = codex_home.join("sessions");
    if !sessions_root.is_dir() {
        return None;
    }
    let suffix = format!("-{tid}.jsonl");

    let list_desc = |dir: &Path| -> Vec<std::path::PathBuf> {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return vec![];
        };
        let mut items: Vec<_> = rd.flatten().map(|e| e.path()).collect();
        items.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
        items
    };

    for y_dir in list_desc(&sessions_root) {
        if !y_dir.is_dir() {
            continue;
        }
        for m_dir in list_desc(&y_dir) {
            if !m_dir.is_dir() {
                continue;
            }
            for d_dir in list_desc(&m_dir) {
                if !d_dir.is_dir() {
                    continue;
                }
                for f in list_desc(&d_dir) {
                    if f.file_name()
                        .and_then(|n| n.to_str())
                        .map(|s| s.ends_with(&suffix))
                        .unwrap_or(false)
                    {
                        let raw = std::fs::read_to_string(&f).ok()?;
                        return parse_codex_rollout_context_window(&raw);
                    }
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_codex_rollout_last_token_usage_instead_of_cumulative_total() {
        let raw = r#"{"payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":876000},"last_token_usage":{"input_tokens":52000,"output_tokens":1200,"total_tokens":53200},"model_context_window":272000}}}"#;
        let cw = parse_codex_rollout_context_window(raw).unwrap();
        assert_eq!(cw["used"], 53200);
        assert_eq!(cw["size"], 272000);
    }

    #[test]
    fn parses_codex_exec_jsonl_events() {
        assert_eq!(
            parse_codex_jsonl_line(r#"{"type":"thread.started","thread_id":"thr_123"}"#),
            Some(CodexJsonlEvent::ThreadStarted("thr_123".into()))
        );
        assert_eq!(
            parse_codex_jsonl_line(
                r#"{"type":"item.completed","item":{"id":"msg_1","type":"agent_message","text":"Done!"}}"#
            ),
            Some(CodexJsonlEvent::Text {
                item_id: "msg_1".into(),
                text: "Done!".into(),
                completed: true
            })
        );
        assert_eq!(
            parse_codex_jsonl_line(
                r#"{"type":"item.updated","item":{"id":"rs_1","type":"reasoning","summary":["Check files"]}}"#
            ),
            Some(CodexJsonlEvent::Thinking {
                item_id: "rs_1".into(),
                text: "Check files".into(),
                completed: false
            })
        );
        assert_eq!(
            codex_sandbox_mode_for_session(&json!({}), true, Some(&json!({ "policy": { "allowWrite": true, "delegationMode": "strict-delegate" } }))),
            "read-only"
        );
        assert_eq!(
            codex_sandbox_mode_for_session(&json!({}), true, Some(&json!({ "policy": { "allowWrite": true, "delegationMode": "hybrid" } }))),
            "workspace-write"
        );
        assert_eq!(
            codex_sandbox_mode_for_session(&json!({}), false, None),
            "workspace-write"
        );
    }
}
