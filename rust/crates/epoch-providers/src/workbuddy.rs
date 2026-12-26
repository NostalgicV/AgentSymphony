use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

use crate::openai_compat::ProviderTestResult;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Default model suggestions per region when `session/new` does not return a full catalog.
const CN_FALLBACK_MODELS: &[&str] = &[
    "deepseek-v4.1-flash",
    "default-model",
    "fast-model",
    "balanced-model",
    "deep-model",
    "hy4",
    "hy3",
    "glm-5.3",
    "glm-5.3-flash",
    "kimi-k3",
    "kimi-k2.8-preview",
];

const GLOBAL_FALLBACK_MODELS: &[&str] = &[
    "balanced-model",
    "fast-model",
    "deep-model",
    "primary-model",
    "default-model",
    "gpt-6-astra",
    "gpt-5.6-sol",
    "gpt-5.5",
    "gemini-3.5-flash",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkBuddyRegion {
    Cn,
    Global,
}

impl WorkBuddyRegion {
    pub fn from_base_url(base_url: &str) -> Self {
        let s = base_url.trim().to_ascii_lowercase();
        if s.contains("global") || s.contains("intl") || s.contains("overseas") || s.contains("external") {
            Self::Global
        } else {
            Self::Cn
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::Cn => "cn",
            Self::Global => "global",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Cn => "国内版",
            Self::Global => "国际版",
        }
    }

    pub fn auth_method_id(self) -> &'static str {
        match self {
            Self::Cn => "internal",
            Self::Global => "external",
        }
    }

    pub fn config_dir(self, data_dir: Option<&Path>) -> PathBuf {
        let base = data_dir
            .map(PathBuf::from)
            .or_else(|| dirs::home_dir().map(|h| h.join(".dev-epoch-workbench")))
            .unwrap_or_else(|| PathBuf::from("."));
        match self {
            Self::Cn => base.join("codebuddy-cn"),
            Self::Global => base.join("codebuddy-global"),
        }
    }

    pub fn fallback_models(self) -> Vec<String> {
        let list = match self {
            Self::Cn => CN_FALLBACK_MODELS,
            Self::Global => GLOBAL_FALLBACK_MODELS,
        };
        list.iter().map(|s| (*s).to_string()).collect()
    }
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

/// Resolve `@tencent-ai/codebuddy-code` entrypoint without relying on `cmd.exe /C` wrapper on Windows
/// so `kill_on_drop` terminates the real ACP process cleanly with zero orphaned child trees.
pub fn resolve_codebuddy_acp_command() -> (String, Vec<String>) {
    if let Ok(bin) = std::env::var("DEV_EPOCH_CODEBUDDY_BIN") {
        let trimmed = bin.trim();
        if !trimmed.is_empty() {
            if trimmed.to_ascii_lowercase().ends_with(".cmd") {
                return ("cmd.exe".into(), vec!["/C".into(), trimmed.into(), "--acp".into(), "--acp-transport".into(), "stdio".into()]);
            }
            return (trimmed.into(), vec!["--acp".into(), "--acp-transport".into(), "stdio".into()]);
        }
    }

    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let entry = Path::new(&appdata)
                .join("npm")
                .join("node_modules")
                .join("@tencent-ai")
                .join("codebuddy-code")
                .join("bin")
                .join("codebuddy");
            if entry.exists() {
                return (
                    resolve_node_binary(),
                    vec![
                        entry.to_string_lossy().to_string(),
                        "--acp".into(),
                        "--acp-transport".into(),
                        "stdio".into(),
                    ],
                );
            }
            let cmd_bin = Path::new(&appdata).join("npm").join("codebuddy.cmd");
            if cmd_bin.exists() {
                return (
                    "cmd.exe".into(),
                    vec![
                        "/C".into(),
                        cmd_bin.to_string_lossy().to_string(),
                        "--acp".into(),
                        "--acp-transport".into(),
                        "stdio".into(),
                    ],
                );
            }
        }
    }

    #[cfg(not(windows))]
    {
        for cand in [
            "/usr/local/bin/codebuddy",
            "/opt/homebrew/bin/codebuddy",
        ] {
            if Path::new(cand).exists() {
                return (cand.into(), vec!["--acp".into(), "--acp-transport".into(), "stdio".into()]);
            }
        }
    }

    ("codebuddy".into(), vec!["--acp".into(), "--acp-transport".into(), "stdio".into()])
}

fn build_codebuddy_cmd(
    region: WorkBuddyRegion,
    api_key: &str,
    data_dir: Option<&Path>,
    extra_args: &[String],
) -> Command {
    let (prog, mut args) = resolve_codebuddy_acp_command();
    args.extend(extra_args.iter().cloned());
    let mut cmd = Command::new(&prog);
    cmd.args(&args);

    let cfg_dir = region.config_dir(data_dir);
    let _ = std::fs::create_dir_all(&cfg_dir);
    cmd.env("CODEBUDDY_CONFIG_DIR", &cfg_dir);

    match region {
        WorkBuddyRegion::Cn => {
            cmd.env("CODEBUDDY_INTERNET_ENVIRONMENT", "internal");
        }
        WorkBuddyRegion::Global => {
            cmd.env_remove("CODEBUDDY_INTERNET_ENVIRONMENT");
        }
    }

    if !api_key.trim().is_empty() {
        cmd.env("CODEBUDDY_API_KEY", api_key.trim());
    } else {
        cmd.env_remove("CODEBUDDY_API_KEY");
    }

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// Extract model IDs from CodeBuddy ACP `session/new` response (`models.availableModels` or `configOptions`).
fn extract_models_from_acp(loaded: &Value, region: WorkBuddyRegion) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |id: &str| {
        let clean = id.trim();
        if !clean.is_empty() && !out.iter().any(|x| x == clean) {
            out.push(clean.to_string());
        }
    };
    if let Some(arr) = loaded
        .get("models")
        .and_then(|m| m.get("availableModels"))
        .and_then(|v| v.as_array())
    {
        for item in arr {
            if let Some(id) = item
                .get("modelId")
                .or_else(|| item.get("id"))
                .or_else(|| item.get("value"))
                .and_then(|v| v.as_str())
            {
                push(id);
            } else if let Some(id) = item.as_str() {
                push(id);
            }
        }
    }
    if let Some(opts) = loaded.get("configOptions").and_then(|v| v.as_array()) {
        for opt in opts {
            if opt.get("id").and_then(|v| v.as_str()) == Some("model") {
                if let Some(choices) = opt.get("options").and_then(|v| v.as_array()) {
                    for c in choices {
                        if let Some(v) = c.get("value").and_then(|x| x.as_str()) {
                            push(v);
                        }
                    }
                }
            }
        }
    }
    if out.is_empty() {
        out = region.fallback_models();
    }
    out
}

fn format_auth_required_error(region: WorkBuddyRegion) -> String {
    format!(
        "WorkBuddy 官方 ACP（{}）尚未登录。请点击「登录官方账号」完成 {} 授权，或填入 CODEBUDDY_API_KEY。",
        region.label(),
        if region == WorkBuddyRegion::Cn { "微信" } else { "Google / GitHub" }
    )
}

#[derive(Debug, Clone)]
pub enum CodeBuddyEvent {
    Text(String),
    Thinking(String),
    ToolCall(Value),
    Usage(Value),
}

/// Decide whether a `session/request_permission` tool call should be auto-allowed in readonly mode.
/// CodeBuddy ACP omits `toolCall.kind` on permission requests and instead puts the tool name
/// inside `_meta["codebuddy.ai/toolName"]` (e.g. `Read`, `Glob`, `Grep`, `Bash`, `mcp__server__tool`).
pub fn is_readonly_codebuddy_tool_allowed(tool_call: &Value, raw_input: &Value) -> bool {
    let kind = tool_call
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(kind.as_str(), "read" | "search" | "fetch" | "list" | "think") {
        return true;
    }
    if matches!(kind.as_str(), "edit" | "write" | "delete") {
        return false;
    }

    let tool_name = tool_call
        .get("_meta")
        .and_then(|m| m.get("codebuddy.ai/toolName"))
        .or_else(|| tool_call.get("title"))
        .or_else(|| tool_call.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let low = tool_name.to_ascii_lowercase();

    // Always block file-mutating built-in tools
    if matches!(
        low.as_str(),
        "write" | "edit" | "multiedit" | "notebookedit" | "delete" | "createfile" | "replacefile"
    ) {
        return false;
    }

    // Explicitly allow read-only built-in & MCP schema/resource lookup tools
    if matches!(
        low.as_str(),
        "read"
            | "glob"
            | "grep"
            | "ls"
            | "webfetch"
            | "websearch"
            | "todoread"
            | "taskoutput"
            | "toolsearch"
            | "listmcpresources"
            | "readmcpresource"
            | "list_mcp_resources"
            | "read_mcp_resource"
    ) {
        return true;
    }

    // CodeBuddy uses `DeferExecuteTool` to load/invoke deferred MCP tool schemas.
    // Validate the inner tool name/command instead of blindly rejecting the wrapper.
    if low == "deferexecutetool" || low == "defer_execute_tool" {
        let inner_name = raw_input
            .get("toolName")
            .or_else(|| raw_input.get("tool_name"))
            .or_else(|| raw_input.get("name"))
            .or_else(|| raw_input.get("tool"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if inner_name.is_empty() {
            return true;
        }
        if matches!(
            inner_name.as_str(),
            "write" | "edit" | "multiedit" | "notebookedit" | "delete" | "createfile" | "replacefile"
        ) {
            return false;
        }
        if inner_name == "bash" || inner_name == "shell" || inner_name == "command" {
            let cmd = raw_input
                .get("arguments")
                .or_else(|| raw_input.get("input"))
                .or_else(|| raw_input.get("params"))
                .and_then(|a| a.get("command").or_else(|| a.get("CommandLine")))
                .or_else(|| raw_input.get("command"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            return !cmd.trim().is_empty() && is_safe_readonly_command_hint(cmd);
        }
        let mutating = ["insert", "update", "delete", "drop", "truncate", "alter", "create_table", "exec_write", "write_file", "edit_file"];
        return !mutating.iter().any(|kw| inner_name.contains(kw));
    }

    // Allow attached MCP tools (e.g., `mcp__demo-mysql__query`, `mcp__cloud-logs__...`),
    // while still blocking clearly mutating tool names as a safety belt.
    if low.starts_with("mcp__") {
        let mutating = ["insert", "update", "delete", "drop", "truncate", "alter", "create_table", "exec_write", "write_file", "edit_file"];
        return !mutating.iter().any(|kw| low.contains(kw));
    }

    // For shell/Bash calls, reuse our quote-aware readonly PowerShell/shell whitelist
    if low == "bash" || low == "shell" || low == "command" || kind == "execute" {
        let cmd = raw_input
            .get("command")
            .or_else(|| raw_input.get("CommandLine"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return !cmd.trim().is_empty() && is_safe_readonly_command_hint(cmd);
    }

    false
}

fn is_safe_readonly_command_hint(cmd: &str) -> bool {
    let low = cmd.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    let blocked = [
        "rm ", "del ", "remove-item", "set-content", "add-content", "out-file",
        "mv ", "move-item", "cp ", "copy-item", "git commit", "git push", "git reset",
        "git checkout --", "npm install", "pip install", ">>", " > ",
    ];
    if blocked.iter().any(|b| low.contains(b)) {
        return false;
    }
    let allowed_prefixes = [
        "ls", "dir", "cat ", "type ", "head ", "tail ", "grep ", "rg ", "find ",
        "pwd", "echo ", "date", "git status", "git diff", "git log", "git show",
        "get-childitem", "get-content", "select-string", "wc ", "sed -n",
    ];
    // Validate every `;` or `&&` segment outside quotes so chained commands like
    // `date -d ...; date -d ...` work while `date; curl ...` or `date; rm ...` are blocked.
    let mut segs: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_s = false;
    let mut in_d = false;
    let chars: Vec<char> = low.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\'' && !in_d {
            in_s = !in_s;
            cur.push(ch);
        } else if ch == '"' && !in_s {
            in_d = !in_d;
            cur.push(ch);
        } else if !in_s && !in_d && ch == ';' {
            if !cur.trim().is_empty() {
                segs.push(cur.trim().to_string());
            }
            cur.clear();
        } else if !in_s && !in_d && ch == '&' && chars.get(i + 1) == Some(&'&') {
            if !cur.trim().is_empty() {
                segs.push(cur.trim().to_string());
            }
            cur.clear();
            i += 1;
        } else {
            cur.push(ch);
        }
        i += 1;
    }
    if !cur.trim().is_empty() {
        segs.push(cur.trim().to_string());
    }
    !segs.is_empty()
        && segs.iter().all(|s| {
            allowed_prefixes
                .iter()
                .any(|p| s.starts_with(p) || s == p.trim())
        })
}

/// Parse CodeBuddy ACP `usage_update` notifications where actual token counts live in `_meta.usage`.
pub fn parse_codebuddy_usage_update(update: &Value) -> Option<(Value, u64)> {
    let size = update.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    let inner = update.get("_meta").and_then(|m| m.get("usage"));
    if let Some(u) = inner {
        let input_tok = u
            .get("prompt_tokens")
            .or_else(|| u.get("input_tokens"))
            .or_else(|| u.get("inputTokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let output_tok = u
            .get("completion_tokens")
            .or_else(|| u.get("output_tokens"))
            .or_else(|| u.get("outputTokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let cached_tok = u
            .get("prompt_cache_hit_tokens")
            .or_else(|| u.get("cache_read_input_tokens"))
            .or_else(|| {
                u.get("prompt_tokens_details")
                    .and_then(|d| d.get("cached_tokens"))
            })
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let thought_tok = u
            .get("completion_tokens_details")
            .and_then(|d| d.get("reasoning_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let total = input_tok + output_tok;
        if total > 0 {
            let mut obj = json!({
                "inputTokens": input_tok,
                "outputTokens": output_tok,
                "cachedReadTokens": cached_tok,
                "totalTokens": total
            });
            if thought_tok > 0 {
                obj["thoughtTokens"] = json!(thought_tok);
            }
            return Some((obj, size));
        }
    }
    let used = update.get("used").and_then(|v| v.as_u64()).unwrap_or(0);
    if used > 0 {
        return Some((
            json!({
                "inputTokens": used,
                "outputTokens": 0,
                "totalTokens": used
            }),
            size,
        ));
    }
    None
}

struct EphemeralAcpConn {
    child: Child,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    stderr_tail: Arc<Mutex<Vec<String>>>,
    next_id: AtomicU64,
}

impl EphemeralAcpConn {
    async fn spawn(
        region: WorkBuddyRegion,
        api_key: &str,
        data_dir: Option<&Path>,
        extra_args: &[String],
        event_tx: Option<tokio::sync::mpsc::UnboundedSender<CodeBuddyEvent>>,
        readonly_mode: bool,
    ) -> Result<Self, String> {
        let mut cmd = build_codebuddy_cmd(region, api_key, data_dir, extra_args);
        let mut child = cmd.spawn().map_err(|e| {
            format!("无法启动 WorkBuddy 官方 ACP（@tencent-ai/codebuddy-code）：{e}。请确认已全局安装 @tencent-ai/codebuddy-code。")
        })?;
        let stdin = child.stdin.take().ok_or("无法打开 codebuddy stdin")?;
        let stdout = child.stdout.take().ok_or("无法打开 codebuddy stdout")?;
        let stderr_tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        if let Some(stderr) = child.stderr.take() {
            let tail_bg = stderr_tail.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let t = line.trim();
                    if t.is_empty() {
                        continue;
                    }
                    let mut buf = tail_bg.lock().await;
                    buf.push(t.chars().take(400).collect());
                    if buf.len() > 24 {
                        buf.remove(0);
                    }
                }
            });
        }
        let stdin_arc = Arc::new(Mutex::new(Some(stdin)));
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let pending_bg = pending.clone();
        let stdin_bg = stdin_arc.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                // JSON-RPC response to our outgoing request
                if let Some(id_val) = msg.get("id").and_then(|v| v.as_u64()) {
                    if msg.get("method").is_none() {
                        if let Some(tx) = pending_bg.lock().await.remove(&id_val) {
                            if let Some(err) = msg.get("error") {
                                let code = err.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
                                let emsg = err
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("CodeBuddy ACP error");
                                let _ = tx.send(Err(if code == -32000 {
                                    format!("AUTH_REQUIRED:{emsg}")
                                } else {
                                    emsg.to_string()
                                }));
                            } else {
                                let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(json!({}))));
                            }
                        }
                        continue;
                    }

                    // Server -> Client RPC request (e.g. session/request_permission)
                    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    if method == "session/request_permission" {
                        let params = msg.get("params").cloned().unwrap_or(json!({}));
                        let options = params.get("options").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                        let allow_opt = options
                            .iter()
                            .find(|o| {
                                o.get("kind")
                                    .and_then(|v| v.as_str())
                                    .map(|k| k.starts_with("allow"))
                                    .unwrap_or(false)
                            })
                            .and_then(|o| o.get("optionId").or_else(|| o.get("option_id")).and_then(|v| v.as_str()));
                        let deny_opt = options
                            .iter()
                            .find(|o| {
                                o.get("kind")
                                    .and_then(|v| v.as_str())
                                    .map(|k| k.starts_with("reject") || k.starts_with("deny"))
                                    .unwrap_or(false)
                            })
                            .and_then(|o| o.get("optionId").or_else(|| o.get("option_id")).and_then(|v| v.as_str()));
                        let tc = params.get("toolCall").cloned().unwrap_or(json!({}));
                        let raw_input = tc.get("rawInput").or_else(|| tc.get("input")).cloned().unwrap_or(json!({}));
                        let should_allow = if readonly_mode {
                            is_readonly_codebuddy_tool_allowed(&tc, &raw_input)
                        } else {
                            true
                        };
                        let outcome = if should_allow {
                            if let Some(oid) = allow_opt {
                                json!({ "outcome": "selected", "optionId": oid })
                            } else {
                                json!({ "outcome": "cancelled" })
                            }
                        } else if let Some(oid) = deny_opt {
                            json!({ "outcome": "selected", "optionId": oid })
                        } else {
                            json!({ "outcome": "cancelled" })
                        };
                        let resp_line = serde_json::to_string(&json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "result": { "outcome": outcome }
                        }))
                        .unwrap_or_default();
                        if let Some(st) = stdin_bg.lock().await.as_mut() {
                            let _ = st.write_all(format!("{resp_line}\n").as_bytes()).await;
                            let _ = st.flush().await;
                        }
                        continue;
                    }

                    // Unsupported client request: return empty error cleanly so agent never hangs
                    let err_line = serde_json::to_string(&json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "error": { "code": -32601, "message": format!("Method not handled: {method}") }
                    }))
                    .unwrap_or_default();
                    if let Some(st) = stdin_bg.lock().await.as_mut() {
                        let _ = st.write_all(format!("{err_line}\n").as_bytes()).await;
                        let _ = st.flush().await;
                    }
                    continue;
                }

                // Notifications (`session/update`)
                if msg.get("method").and_then(|v| v.as_str()) == Some("session/update") {
                    if let Some(tx) = &event_tx {
                        let update = msg
                            .get("params")
                            .and_then(|p| p.get("update"))
                            .cloned()
                            .unwrap_or(Value::Null);
                        let kind = update
                            .get("sessionUpdate")
                            .or_else(|| update.get("type"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        match kind {
                            "agent_message_chunk" => {
                                let txt = update
                                    .get("content")
                                    .and_then(|c| c.get("text"))
                                    .or_else(|| update.get("text"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                if !txt.is_empty() {
                                    let _ = tx.send(CodeBuddyEvent::Text(txt.to_string()));
                                }
                            }
                            "agent_thought_chunk" => {
                                let txt = update
                                    .get("content")
                                    .and_then(|c| c.get("text"))
                                    .or_else(|| update.get("text"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                if !txt.is_empty() {
                                    let _ = tx.send(CodeBuddyEvent::Thinking(txt.to_string()));
                                }
                            }
                            "tool_call" | "tool_call_update" => {
                                let _ = tx.send(CodeBuddyEvent::ToolCall(update));
                            }
                            "usage_update" => {
                                let _ = tx.send(CodeBuddyEvent::Usage(update));
                            }
                            _ => {}
                        }
                    }
                }
            }
            *stdin_bg.lock().await = None;
            let mut map = pending_bg.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("CodeBuddy ACP 进程已退出".into()));
            }
        });

        Ok(Self {
            child,
            stdin: stdin_arc,
            pending,
            stderr_tail,
            next_id: AtomicU64::new(1),
        })
    }

    async fn format_stderr_hint(&self) -> String {
        let lines = self.stderr_tail.lock().await;
        if lines.is_empty() {
            String::new()
        } else {
            format!("（stderr: {}）", lines.iter().rev().take(3).rev().cloned().collect::<Vec<_>>().join(" | "))
        }
    }

    async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        let payload = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))
        .map_err(|e| e.to_string())?;
        {
            let mut guard = self.stdin.lock().await;
            let Some(stdin) = guard.as_mut() else {
                self.pending.lock().await.remove(&id);
                return Err("CodeBuddy ACP 未连接".into());
            };
            if let Err(e) = stdin.write_all(format!("{payload}\n").as_bytes()).await {
                self.pending.lock().await.remove(&id);
                return Err(format!("写入 CodeBuddy ACP 失败: {e}"));
            }
            let _ = stdin.flush().await;
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("CodeBuddy ACP 通道已关闭".into()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("CodeBuddy ACP 请求 {method} 超时 ({}s)", timeout.as_secs()))
            }
        }
    }

    async fn initialize(&self) -> Result<Value, String> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": { "name": "dev-epoch-workbench", "version": "1.0.0" }
            }),
            Duration::from_secs(20),
        )
        .await
    }

    async fn close(mut self) {
        *self.stdin.lock().await = None;
        let _ = self.child.kill().await;
    }
}

pub async fn test_workbuddy_provider(base_url: &str, model: &str) -> ProviderTestResult {
    test_workbuddy_provider_with_key(base_url, model, "", None).await
}

pub async fn test_workbuddy_provider_with_key(
    base_url: &str,
    model: &str,
    api_key: &str,
    data_dir: Option<&Path>,
) -> ProviderTestResult {
    let started = Instant::now();
    let region = WorkBuddyRegion::from_base_url(base_url);
    let conn = match EphemeralAcpConn::spawn(region, api_key, data_dir, &[], None, true).await {
        Ok(c) => c,
        Err(err) => {
            return ProviderTestResult {
                ok: false,
                models: vec![],
                message: err.clone(),
                latency_ms: started.elapsed().as_millis(),
                error: Some(err),
            }
        }
    };

    if let Err(err) = conn.initialize().await {
        conn.close().await;
        return ProviderTestResult {
            ok: false,
            models: vec![],
            message: err.clone(),
            latency_ms: started.elapsed().as_millis(),
            error: Some(err),
        };
    }

    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".into());
    let new_res = conn
        .request(
            "session/new",
            json!({ "cwd": cwd, "mcpServers": [] }),
            Duration::from_secs(25),
        )
        .await;
    conn.close().await;

    match new_res {
        Ok(loaded) => {
            let models = extract_models_from_acp(&loaded, region);
            let target = model.trim();
            let message = if !target.is_empty() && !models.iter().any(|m| m == target) {
                format!(
                    "WorkBuddy 官方 ACP（{}）连接成功，发现 {} 个模型（默认模型「{target}」不在列表中，可从下拉替换）",
                    region.label(),
                    models.len()
                )
            } else {
                format!(
                    "WorkBuddy 官方 ACP（{}）连接成功，发现 {} 个可用模型（零 DSH 插件依赖）",
                    region.label(),
                    models.len()
                )
            };
            ProviderTestResult {
                ok: true,
                models,
                message,
                latency_ms: started.elapsed().as_millis(),
                error: None,
            }
        }
        Err(e) if e.starts_with("AUTH_REQUIRED:") => {
            let msg = format_auth_required_error(region);
            ProviderTestResult {
                ok: false,
                models: region.fallback_models(),
                message: msg.clone(),
                latency_ms: started.elapsed().as_millis(),
                error: Some(msg),
            }
        }
        Err(e) => ProviderTestResult {
            ok: false,
            models: vec![],
            message: e.clone(),
            latency_ms: started.elapsed().as_millis(),
            error: Some(e),
        },
    }
}

/// Trigger official CodeBuddy ACP OAuth authentication for Domestic (`internal` / WeChat)
/// or International (`external` / Google/GitHub) inside its isolated region config dir.
pub async fn authenticate_workbuddy_region(
    base_url: &str,
    data_dir: Option<&Path>,
) -> Result<Value, String> {
    let region = WorkBuddyRegion::from_base_url(base_url);
    let conn = EphemeralAcpConn::spawn(region, "", data_dir, &[], None, true).await?;
    conn.initialize().await?;
    let auth_res = conn
        .request(
            "authenticate",
            json!({ "methodId": region.auth_method_id() }),
            Duration::from_secs(180),
        )
        .await;
    conn.close().await;
    match auth_res {
        Ok(val) => Ok(json!({
            "ok": true,
            "region": region.key(),
            "methodId": region.auth_method_id(),
            "message": format!("WorkBuddy 官方 ACP（{}）登录成功！", region.label()),
            "detail": val
        })),
        Err(e) => Err(format!("WorkBuddy 官方 ACP（{}）登录失败：{e}", region.label())),
    }
}

pub async fn probe_workbuddy_model(
    base_url: &str,
    model: &str,
    reasoning_effort: &str,
    provider_name: &str,
) -> Value {
    probe_workbuddy_model_with_key(base_url, model, reasoning_effort, provider_name, "", None).await
}

pub async fn probe_workbuddy_model_with_key(
    base_url: &str,
    model: &str,
    reasoning_effort: &str,
    provider_name: &str,
    api_key: &str,
    data_dir: Option<&Path>,
) -> Value {
    let target = model.trim();
    if target.is_empty() {
        return json!({ "ok": false, "engine": "openai", "error": "请填写要检测的 WorkBuddy 模型名称" });
    }
    let started = Instant::now();
    let region = WorkBuddyRegion::from_base_url(base_url);
    let mut extra = vec!["--model".into(), target.to_string()];
    if !reasoning_effort.trim().is_empty() {
        extra.push("--effort".into());
        extra.push(reasoning_effort.trim().to_string());
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let conn = match EphemeralAcpConn::spawn(region, api_key, data_dir, &extra, Some(tx), true).await {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "engine": "openai", "model": target, "error": e }),
    };
    if let Err(e) = conn.initialize().await {
        conn.close().await;
        return json!({ "ok": false, "engine": "openai", "model": target, "error": e });
    }
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".into());
    let loaded = match conn
        .request("session/new", json!({ "cwd": cwd, "mcpServers": [] }), Duration::from_secs(25))
        .await
    {
        Ok(v) => v,
        Err(e) if e.starts_with("AUTH_REQUIRED:") => {
            conn.close().await;
            return json!({
                "ok": false,
                "engine": "openai",
                "model": target,
                "error": format_auth_required_error(region)
            });
        }
        Err(e) => {
            conn.close().await;
            return json!({ "ok": false, "engine": "openai", "model": target, "error": e });
        }
    };
    let sid = loaded.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let prompt_res = conn
        .request(
            "session/prompt",
            json!({
                "sessionId": sid,
                "prompt": [{ "type": "text", "text": "Reply with OK" }]
            }),
            Duration::from_secs(30),
        )
        .await;
    conn.close().await;

    let mut reply = String::new();
    while let Ok(ev) = rx.try_recv() {
        if let CodeBuddyEvent::Text(t) = ev {
            reply.push_str(&t);
        }
    }
    match prompt_res {
        Ok(_) => {
            let ms = started.elapsed().as_millis();
            let prefix = if provider_name.is_empty() { String::new() } else { format!("{provider_name} · ") };
            json!({
                "ok": true,
                "engine": "openai",
                "model": target,
                "durationMs": ms,
                "reply": reply.trim().chars().take(80).collect::<String>(),
                "message": format!("{prefix}WorkBuddy 官方 ACP 模型「{target}」可用（{ms}ms）")
            })
        }
        Err(e) if e.starts_with("AUTH_REQUIRED:") => json!({
            "ok": false,
            "engine": "openai",
            "model": target,
            "error": format_auth_required_error(region)
        }),
        Err(e) => json!({ "ok": false, "engine": "openai", "model": target, "error": e }),
    }
}

pub async fn query_workbuddy_credits(provider_name: &str, base_url: &str) -> Value {
    let region = WorkBuddyRegion::from_base_url(base_url);
    json!({
        "ok": false,
        "engine": "openai",
        "providerName": format!("{provider_name} ({})", region.label()),
        "message": "已切换为官方 CodeBuddy ACP 直连（零 DSH 插件依赖）；官方 ACP 暂未暴露积分余额查询接口，请在 WorkBuddy 客户端或官网控制台查看积分。"
    })
}

/// Run a full streaming turn over official `@tencent-ai/codebuddy-code --acp`.
#[allow(clippy::too_many_arguments)]
pub async fn run_workbuddy_acp_prompt(
    base_url: &str,
    api_key: &str,
    data_dir: Option<&Path>,
    model: &str,
    reasoning_effort: &str,
    system_prompt: &str,
    prompt: &str,
    cwd: &str,
    readonly_mode: bool,
    mcp_servers: Vec<Value>,
    existing_session_id: Option<&str>,
    on_event: &mut (dyn FnMut(CodeBuddyEvent) + Send),
) -> Result<(String, Option<Value>), String> {
    let region = WorkBuddyRegion::from_base_url(base_url);
    let mut extra: Vec<String> = Vec::new();
    if !model.trim().is_empty() {
        extra.push("--model".into());
        extra.push(model.trim().to_string());
    }
    if !reasoning_effort.trim().is_empty() {
        extra.push("--effort".into());
        extra.push(reasoning_effort.trim().to_string());
    }
    if !system_prompt.trim().is_empty() {
        extra.push("--append-system-prompt".into());
        extra.push(system_prompt.trim().chars().take(12_000).collect());
    }
    if readonly_mode {
        // Use `default` + disallowed file-mutation tools instead of `plan`,
        // so readonly DBA / SLS specialists actually invoke MCP & search tools instead of planning forever.
        extra.push("--permission-mode".into());
        extra.push("default".into());
        extra.push("--disallowedTools".into());
        extra.push("Write,Edit,MultiEdit,NotebookEdit".into());
    }

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let conn = EphemeralAcpConn::spawn(region, api_key, data_dir, &extra, Some(tx), readonly_mode).await?;
    if let Err(e) = conn.initialize().await {
        conn.close().await;
        return Err(e);
    }

    let effective_cwd = if !cwd.trim().is_empty() && Path::new(cwd).is_dir() {
        cwd.to_string()
    } else {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| ".".into())
    };

    // Try resuming existing native ACP session if provided; fall back to `session/new` cleanly.
    let mut active_cb_sid = String::new();
    if let Some(prev_sid) = existing_session_id.filter(|s| !s.trim().is_empty()) {
        if conn
            .request(
                "session/load",
                json!({ "sessionId": prev_sid, "cwd": effective_cwd, "mcpServers": mcp_servers.clone() }),
                Duration::from_secs(25),
            )
            .await
            .is_ok()
        {
            active_cb_sid = prev_sid.to_string();
        }
    }
    if active_cb_sid.is_empty() {
        match conn
            .request(
                "session/new",
                json!({ "cwd": effective_cwd, "mcpServers": mcp_servers }),
                Duration::from_secs(25),
            )
            .await
        {
            Ok(loaded) => {
                active_cb_sid = loaded
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
            }
            Err(e) if e.starts_with("AUTH_REQUIRED:") => {
                conn.close().await;
                return Err(format_auth_required_error(region));
            }
            Err(e) => {
                conn.close().await;
                return Err(e);
            }
        }
    }

    let sid_for_prompt = active_cb_sid.clone();
    let prompt_text = prompt.to_string();
    let (done_tx, mut done_rx) = oneshot::channel::<Result<Value, String>>();
    let conn_arc = Arc::new(conn);
    let conn_req = conn_arc.clone();
    tokio::spawn(async move {
        let res = conn_req
            .request(
                "session/prompt",
                json!({
                    "sessionId": sid_for_prompt,
                    "prompt": [{ "type": "text", "text": prompt_text }]
                }),
                Duration::from_secs(600),
            )
            .await;
        let _ = done_tx.send(res);
    });

    let mut usage: Option<Value> = None;
    let prompt_result = loop {
        tokio::select! {
            ev = rx.recv() => {
                match ev {
                    Some(CodeBuddyEvent::Usage(u)) => {
                        if let Some((parsed, _size)) = parse_codebuddy_usage_update(&u) {
                            usage = Some(parsed);
                        }
                        on_event(CodeBuddyEvent::Usage(u));
                    }
                    Some(other) => on_event(other),
                    None => {}
                }
            }
            done = &mut done_rx => {
                // Drain any buffered streaming events emitted right before RPC completion
                while let Ok(ev) = rx.try_recv() {
                    match ev {
                        CodeBuddyEvent::Usage(u) => {
                            if let Some((parsed, _size)) = parse_codebuddy_usage_update(&u) {
                                usage = Some(parsed);
                            }
                            on_event(CodeBuddyEvent::Usage(u));
                        }
                        other => on_event(other),
                    }
                }
                break done.map_err(|_| "CodeBuddy ACP 响应通道关闭".to_string())?;
            }
        }
    };

    let stderr_hint = conn_arc.format_stderr_hint().await;
    // Cleanly terminate ephemeral ACP child process
    *conn_arc.stdin.lock().await = None;
    drop(conn_arc);

    match prompt_result {
        Ok(res) => {
            if usage.is_none() {
                if let Some(u) = res.get("usage").filter(|v| v.is_object()) {
                    let i = u.get("inputTokens").or_else(|| u.get("input_tokens")).and_then(|v| v.as_u64()).unwrap_or(0);
                    let o = u.get("outputTokens").or_else(|| u.get("output_tokens")).and_then(|v| v.as_u64()).unwrap_or(0);
                    if i + o > 0 {
                        usage = Some(json!({ "inputTokens": i, "outputTokens": o, "totalTokens": i + o }));
                    }
                }
            }
            Ok((active_cb_sid, usage))
        }
        Err(e) if e.starts_with("AUTH_REQUIRED:") => Err(format_auth_required_error(region)),
        Err(e) => Err(format!("{e}{stderr_hint}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dual_regions_and_isolates_config_dirs() {
        let base = Path::new("C:/tmp/epoch-test");
        assert_eq!(WorkBuddyRegion::from_base_url("workbuddy://cn"), WorkBuddyRegion::Cn);
        assert_eq!(WorkBuddyRegion::from_base_url("workbuddy://global"), WorkBuddyRegion::Global);
        assert_eq!(WorkBuddyRegion::from_base_url("workbuddy://intl"), WorkBuddyRegion::Global);
        assert_eq!(WorkBuddyRegion::Cn.auth_method_id(), "internal");
        assert_eq!(WorkBuddyRegion::Global.auth_method_id(), "external");
        assert_ne!(
            WorkBuddyRegion::Cn.config_dir(Some(base)),
            WorkBuddyRegion::Global.config_dir(Some(base))
        );
    }

    #[test]
    fn extracts_models_from_acp_or_falls_back() {
        let empty = json!({});
        assert!(!extract_models_from_acp(&empty, WorkBuddyRegion::Cn).is_empty());
        assert!(!extract_models_from_acp(&empty, WorkBuddyRegion::Global).is_empty());
        let live = json!({
            "models": {
                "availableModels": [
                    { "modelId": "deepseek-v4.1-flash" },
                    { "id": "glm-5.3" }
                ]
            }
        });
        assert_eq!(
            extract_models_from_acp(&live, WorkBuddyRegion::Cn),
            vec!["deepseek-v4.1-flash", "glm-5.3"]
        );
    }

    #[test]
    fn resolves_node_binary_non_empty() {
        assert!(!resolve_node_binary().is_empty());
    }

    #[test]
    fn readonly_permission_allows_mcp_and_reads_but_blocks_writes() {
        let mcp_call = json!({
            "toolCallId": "c1",
            "_meta": { "codebuddy.ai/toolName": "mcp__aliyun-dms-prod-readonly__execute_query" }
        });
        assert!(is_readonly_codebuddy_tool_allowed(&mcp_call, &json!({})));

        let mcp_drop = json!({
            "toolCallId": "c2",
            "_meta": { "codebuddy.ai/toolName": "mcp__mysql__drop_table" }
        });
        assert!(!is_readonly_codebuddy_tool_allowed(&mcp_drop, &json!({})));

        let write_call = json!({
            "toolCallId": "c3",
            "_meta": { "codebuddy.ai/toolName": "Edit" }
        });
        assert!(!is_readonly_codebuddy_tool_allowed(&write_call, &json!({})));

        let glob_call = json!({
            "toolCallId": "c4",
            "_meta": { "codebuddy.ai/toolName": "Glob" }
        });
        assert!(is_readonly_codebuddy_tool_allowed(&glob_call, &json!({})));

        let bash_ls = json!({
            "toolCallId": "c5",
            "_meta": { "codebuddy.ai/toolName": "Bash" }
        });
        assert!(is_readonly_codebuddy_tool_allowed(&bash_ls, &json!({ "command": "ls -la" })));
        assert!(is_readonly_codebuddy_tool_allowed(
            &bash_ls,
            &json!({ "command": "date -d '2026-11-01 00:00:00' +%s; date -d '2026-12-01 00:00:00' +%s" })
        ));
        assert!(!is_readonly_codebuddy_tool_allowed(&bash_ls, &json!({ "command": "date; rm -rf foo" })));
        assert!(!is_readonly_codebuddy_tool_allowed(&bash_ls, &json!({ "command": "rm -rf foo" })));

        let defer_call = json!({
            "toolCallId": "c6",
            "_meta": { "codebuddy.ai/toolName": "DeferExecuteTool" }
        });
        assert!(is_readonly_codebuddy_tool_allowed(&defer_call, &json!({ "toolName": "mcp__sls__query_logs" })));
        assert!(is_readonly_codebuddy_tool_allowed(&defer_call, &json!({})));
        assert!(!is_readonly_codebuddy_tool_allowed(&defer_call, &json!({ "toolName": "mcp__mysql__drop_table" })));
        assert!(!is_readonly_codebuddy_tool_allowed(&defer_call, &json!({ "toolName": "Edit" })));
    }

    #[test]
    fn parses_codebuddy_usage_update_meta() {
        let update = json!({
            "used": 25845,
            "size": 1000000,
            "_meta": {
                "usage": {
                    "prompt_tokens": 25845,
                    "completion_tokens": 28,
                    "prompt_cache_hit_tokens": 512,
                    "completion_tokens_details": { "reasoning_tokens": 26 }
                }
            }
        });
        let (u, size) = parse_codebuddy_usage_update(&update).unwrap();
        assert_eq!(size, 1000000);
        assert_eq!(u["inputTokens"], 25845);
        assert_eq!(u["outputTokens"], 28);
        assert_eq!(u["cachedReadTokens"], 512);
        assert_eq!(u["thoughtTokens"], 26);
        assert_eq!(u["totalTokens"], 25873);
    }
}
