use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use epoch_core::secrets::SecretsStore;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn mcp_env_secret_key(server_id: &str, env_name: &str) -> String {
    format!("mcp:{server_id}:env:{env_name}")
}

pub fn default_codex_config_path() -> PathBuf {
    if let Ok(home) = std::env::var("CODEX_HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home.trim()).join("config.toml");
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".codex")
        .join("config.toml")
}

pub fn slugify_mcp_id(name: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut prev_us = true;
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_us = false;
        } else if !prev_us {
            out.push('_');
            prev_us = true;
        }
    }
    let clean: String = out.trim_matches('_').chars().take(28).collect();
    if clean.is_empty() {
        fallback.to_string()
    } else {
        clean
    }
}

fn strip_toml_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_double && ch == '\\' {
            escaped = true;
            continue;
        }
        if !in_single && ch == '"' {
            in_double = !in_double;
            continue;
        }
        if !in_double && ch == '\'' {
            in_single = !in_single;
            continue;
        }
        if !in_single && !in_double && ch == '#' {
            return &line[..idx];
        }
    }
    line
}

fn parse_toml_key_segments(header: &str) -> Vec<String> {
    let mut segs = Vec::new();
    let chars: Vec<char> = header.trim().chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && (chars[i] == ' ' || chars[i] == '\t' || chars[i] == '.') {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        if chars[i] == '"' || chars[i] == '\'' {
            let q = chars[i];
            i += 1;
            let mut buf = String::new();
            while i < chars.len() && chars[i] != q {
                if q == '"' && chars[i] == '\\' && i + 1 < chars.len() {
                    i += 1;
                }
                buf.push(chars[i]);
                i += 1;
            }
            if i < chars.len() && chars[i] == q {
                i += 1;
            }
            segs.push(buf);
        } else {
            let start = i;
            while i < chars.len() && chars[i] != '.' && chars[i] != ' ' && chars[i] != '\t' {
                i += 1;
            }
            segs.push(chars[start..i].iter().collect());
        }
    }
    segs
}

fn split_top_level_commas(inner: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut depth = 0i32;
    for ch in inner.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        if in_double && ch == '\\' {
            cur.push(ch);
            escaped = true;
            continue;
        }
        if !in_single && ch == '"' {
            in_double = !in_double;
            cur.push(ch);
            continue;
        }
        if !in_double && ch == '\'' {
            in_single = !in_single;
            cur.push(ch);
            continue;
        }
        if !in_single && !in_double {
            if ch == '[' || ch == '{' {
                depth += 1;
            } else if ch == ']' || ch == '}' {
                depth -= 1;
            } else if ch == ',' && depth == 0 {
                if !cur.trim().is_empty() {
                    parts.push(cur.trim().to_string());
                }
                cur.clear();
                continue;
            }
        }
        cur.push(ch);
    }
    if !cur.trim().is_empty() {
        parts.push(cur.trim().to_string());
    }
    parts
}

fn brackets_balanced(text: &str) -> bool {
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut sq = 0i32;
    let mut curly = 0i32;
    for ch in text.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_double && ch == '\\' {
            escaped = true;
            continue;
        }
        if !in_single && ch == '"' {
            in_double = !in_double;
            continue;
        }
        if !in_double && ch == '\'' {
            in_single = !in_single;
            continue;
        }
        if !in_single && !in_double {
            match ch {
                '[' => sq += 1,
                ']' => sq -= 1,
                '{' => curly += 1,
                '}' => curly -= 1,
                _ => {}
            }
        }
    }
    !in_single && !in_double && sq <= 0 && curly <= 0
}

fn parse_toml_value(raw: &str) -> Value {
    let s = raw.trim();
    if s.is_empty() {
        return Value::String(String::new());
    }
    if s == "true" {
        return Value::Bool(true);
    }
    if s == "false" {
        return Value::Bool(false);
    }
    if s.starts_with('\'') && s.ends_with('\'') && s.len() >= 2 {
        return Value::String(s[1..s.len() - 1].to_string());
    }
    if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
        if let Ok(v) = serde_json::from_str::<Value>(s) {
            return v;
        }
        return Value::String(s[1..s.len() - 1].to_string());
    }
    if s.starts_with('[') && s.ends_with(']') {
        let items: Vec<Value> = split_top_level_commas(&s[1..s.len() - 1])
            .into_iter()
            .map(|p| parse_toml_value(&p))
            .collect();
        return Value::Array(items);
    }
    if s.starts_with('{') && s.ends_with('}') {
        let mut map = serde_json::Map::new();
        for pair in split_top_level_commas(&s[1..s.len() - 1]) {
            if let Some((k_raw, v_raw)) = pair.split_once('=') {
                let k = parse_toml_key_segments(k_raw)
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| k_raw.trim().to_string());
                map.insert(k, parse_toml_value(v_raw));
            }
        }
        return Value::Object(map);
    }
    if let Ok(n) = s.parse::<i64>() {
        return Value::from(n);
    }
    if let Ok(f) = s.parse::<f64>() {
        return json!(f);
    }
    Value::String(s.to_string())
}

pub fn parse_codex_toml_mcp_servers(toml_text: &str) -> Vec<Value> {
    let mut servers: BTreeMap<String, Value> = BTreeMap::new();
    let mut current: Option<(String, String)> = None;
    let mut pending_key: Option<String> = None;
    let mut pending_val = String::new();

    let commit = |servers: &mut BTreeMap<String, Value>,
                  current: &Option<(String, String)>,
                  key_raw: &str,
                  val_raw: &str| {
        let Some((name, sub)) = current else {
            return;
        };
        let key = parse_toml_key_segments(key_raw)
            .into_iter()
            .next()
            .unwrap_or_else(|| key_raw.trim().to_string());
        let val = parse_toml_value(val_raw);
        let rec = servers.entry(name.clone()).or_insert_with(|| {
            json!({
                "name": name,
                "command": "",
                "args": [],
                "cwd": "",
                "url": "",
                "env": {},
                "enabledTools": [],
                "enabled": true
            })
        });
        if sub == "env" {
            if let Some(env_obj) = rec.get_mut("env").and_then(|v| v.as_object_mut()) {
                let s = val
                    .as_str()
                    .map(|x| x.to_string())
                    .unwrap_or_else(|| val.to_string());
                env_obj.insert(key, Value::String(s));
            }
            return;
        }
        let Some(obj) = rec.as_object_mut() else {
            return;
        };
        match key.as_str() {
            "command" => {
                obj.insert(
                    "command".into(),
                    Value::String(val.as_str().unwrap_or("").trim().into()),
                );
            }
            "args" => {
                let arr: Vec<Value> = val
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .map(|x| Value::String(x.as_str().map(|s| s.into()).unwrap_or_else(|| x.to_string())))
                            .collect()
                    })
                    .unwrap_or_default();
                obj.insert("args".into(), Value::Array(arr));
            }
            "cwd" => {
                obj.insert(
                    "cwd".into(),
                    Value::String(val.as_str().unwrap_or("").trim().into()),
                );
            }
            "url" => {
                obj.insert(
                    "url".into(),
                    Value::String(val.as_str().unwrap_or("").trim().into()),
                );
            }
            "enabled" => {
                obj.insert("enabled".into(), Value::Bool(val.as_bool().unwrap_or(true)));
            }
            "disabled" => {
                obj.insert("enabled".into(), Value::Bool(!val.as_bool().unwrap_or(false)));
            }
            "enabled_tools" => {
                let arr: Vec<Value> = val
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .map(|x| Value::String(x.as_str().map(|s| s.into()).unwrap_or_else(|| x.to_string())))
                            .collect()
                    })
                    .unwrap_or_default();
                obj.insert("enabledTools".into(), Value::Array(arr));
            }
            "env" => {
                if let (Some(src), Some(dst)) = (
                    val.as_object(),
                    obj.get_mut("env").and_then(|v| v.as_object_mut()),
                ) {
                    for (ek, ev) in src {
                        let s = ev
                            .as_str()
                            .map(|x| x.to_string())
                            .unwrap_or_else(|| ev.to_string());
                        dst.insert(ek.clone(), Value::String(s));
                    }
                }
            }
            _ => {}
        }
    };

    for raw_line in toml_text.lines() {
        let cleaned = strip_toml_comment(raw_line).trim();
        if cleaned.is_empty() {
            continue;
        }
        if let Some(pk) = pending_key.take() {
            pending_val.push(' ');
            pending_val.push_str(cleaned);
            if brackets_balanced(&pending_val) {
                commit(&mut servers, &current, &pk, &pending_val);
                pending_val.clear();
            } else {
                pending_key = Some(pk);
            }
            continue;
        }

        if cleaned.starts_with('[') && cleaned.ends_with(']') && !cleaned.starts_with("[[") {
            let segs = parse_toml_key_segments(&cleaned[1..cleaned.len() - 1]);
            if segs.first().map(|s| s.as_str()) == Some("mcp_servers") && segs.len() >= 2 {
                if segs.len() == 2 {
                    current = Some((segs[1].clone(), String::new()));
                } else if segs.len() == 3 && segs[2] == "env" {
                    current = Some((segs[1].clone(), "env".into()));
                } else {
                    current = None;
                }
            } else {
                current = None;
            }
            continue;
        }

        if current.is_some() {
            if let Some((k_raw, v_raw)) = cleaned.split_once('=') {
                let v_trim = v_raw.trim();
                if brackets_balanced(v_trim) {
                    commit(&mut servers, &current, k_raw, v_trim);
                } else {
                    pending_key = Some(k_raw.to_string());
                    pending_val = v_trim.to_string();
                }
            }
        }
    }

    servers
        .into_values()
        .filter(|s| {
            let has_cmd = !s.get("command").and_then(|v| v.as_str()).unwrap_or("").is_empty();
            let has_url = !s.get("url").and_then(|v| v.as_str()).unwrap_or("").is_empty();
            has_cmd || has_url
        })
        .map(|mut s| {
            let has_cmd = !s.get("command").and_then(|v| v.as_str()).unwrap_or("").is_empty();
            if let Some(o) = s.as_object_mut() {
                o.insert(
                    "transport".into(),
                    Value::String(if has_cmd { "stdio" } else { "http" }.into()),
                );
            }
            s
        })
        .collect()
}

pub fn parse_standard_mcp_json(raw: &str) -> Result<Vec<Value>, String> {
    let parsed: Value =
        serde_json::from_str(raw.trim()).map_err(|e| format!("MCP JSON 格式错误: {e}"))?;
    let map = parsed
        .get("mcpServers")
        .and_then(|v| v.as_object())
        .or_else(|| parsed.as_object())
        .ok_or_else(|| "未找到 mcpServers 对象".to_string())?;
    let mut list = Vec::new();
    for (name, cfg) in map {
        let Some(obj) = cfg.as_object() else {
            continue;
        };
        let mut item = obj.clone();
        item.entry("name".to_string())
            .or_insert_with(|| Value::String(name.clone()));
        list.push(Value::Object(item));
    }
    if list.is_empty() {
        return Err("JSON 中没有有效的 MCP 服务条目".into());
    }
    Ok(list)
}

pub fn normalize_mcp_server_input(input: &Value, existing: Option<&Value>) -> Result<Value, String> {
    let get_str = |k: &str| -> String {
        input
            .get(k)
            .and_then(|v| v.as_str())
            .or_else(|| existing.and_then(|e| e.get(k)).and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string()
    };
    let name = get_str("name").trim().to_string();
    if name.is_empty() || name.chars().count() > 80 {
        return Err("MCP 名称须为 1–80 个字符".into());
    }
    let transport = match input.get("transport").and_then(|v| v.as_str()) {
        Some("http") => "http",
        Some("sse") => "sse",
        Some("stdio") => "stdio",
        _ => {
            if !get_str("url").trim().is_empty() && get_str("command").trim().is_empty() {
                "http"
            } else {
                existing
                    .and_then(|e| e.get("transport"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("stdio")
            }
        }
    };
    let command = if transport == "stdio" {
        get_str("command").trim().to_string()
    } else {
        String::new()
    };
    let cwd = if transport == "stdio" {
        get_str("cwd").trim().to_string()
    } else {
        String::new()
    };
    let args: Vec<String> = if transport == "stdio" {
        if let Some(arr) = input.get("args").and_then(|v| v.as_array()) {
            arr.iter()
                .map(|a| a.as_str().map(|s| s.to_string()).unwrap_or_else(|| a.to_string()))
                .collect()
        } else if let Some(s) = input.get("args").and_then(|v| v.as_str()) {
            s.lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(String::from)
                .collect()
        } else {
            existing
                .and_then(|e| e.get("args"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default()
        }
    } else {
        vec![]
    };
    let url = if transport != "stdio" {
        get_str("url").trim().to_string()
    } else {
        String::new()
    };

    if transport == "stdio" && command.is_empty() {
        return Err("Stdio 类型 MCP 必须填写启动命令（command）".into());
    }
    if transport != "stdio" {
        if url.is_empty() {
            return Err("HTTP/SSE 类型 MCP 必须填写服务端地址（url）".into());
        }
        url::Url::parse(&url).map_err(|_| "MCP 服务端地址格式无效".to_string())?;
    }

    let description: String = get_str("description").trim().chars().take(300).collect();
    let enabled = input
        .get("enabled")
        .and_then(|v| v.as_bool())
        .or_else(|| existing.and_then(|e| e.get("enabled")).and_then(|v| v.as_bool()))
        .unwrap_or(true);

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let rand_hex = format!("{:04x}", ((nanos ^ (std::process::id() as u128)) & 0xffff) as u16);

    let id = existing
        .and_then(|e| e.get("id"))
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            input
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim().to_string())
        })
        .unwrap_or_else(|| format!("mcp-{}-{rand_hex}", slugify_mcp_id(&name, "srv")));

    let dedup_str_list = |k: &str| -> Vec<String> {
        let mut seen = HashSet::new();
        input
            .get(k)
            .and_then(|v| v.as_array())
            .or_else(|| existing.and_then(|e| e.get(k)).and_then(|v| v.as_array()))
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty() && seen.insert(s.clone()))
                    .collect()
            })
            .unwrap_or_default()
    };

    let env_keys = dedup_str_list("envKeys");
    let enabled_tools = dedup_str_list("enabledTools");
    let cached_tools = input
        .get("cachedTools")
        .or_else(|| existing.and_then(|e| e.get("cachedTools")))
        .cloned()
        .unwrap_or_else(|| json!([]));
    let last_tested_at = input
        .get("lastTestedAt")
        .or_else(|| existing.and_then(|e| e.get("lastTestedAt")))
        .cloned()
        .unwrap_or(Value::Null);
    let now = format!("{}", SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0));
    let created_at = existing
        .and_then(|e| e.get("createdAt"))
        .cloned()
        .unwrap_or_else(|| Value::String(now.clone()));

    Ok(json!({
        "id": id,
        "name": name,
        "transport": transport,
        "command": command,
        "args": args,
        "cwd": cwd,
        "url": url,
        "envKeys": env_keys,
        "enabledTools": enabled_tools,
        "description": description,
        "enabled": enabled,
        "cachedTools": cached_tools,
        "lastTestedAt": last_tested_at,
        "createdAt": created_at,
        "updatedAt": now,
    }))
}

/// Live native Rust Stdio MCP probe (`initialize` + `tools/list`).
pub async fn test_stdio_mcp_server(
    command: &str,
    args: &[String],
    cwd: &str,
    env_map: &BTreeMap<String, String>,
) -> Result<Value, String> {
    let started = Instant::now();
    let mut cmd = Command::new(command);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if !cwd.trim().is_empty() {
        cmd.current_dir(cwd.trim());
    }
    for (k, v) in env_map {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 MCP 命令失败 ({command}): {e}"))?;
    let mut stdin = child.stdin.take().ok_or("无法获取 MCP stdin")?;
    let stdout = child.stdout.take().ok_or("无法获取 MCP stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "dev-epoch-rust", "version": "1.0.0" }
        }
    });
    let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} });
    let list_req = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} });

    let payload = format!(
        "{}\n{}\n{}\n",
        serde_json::to_string(&init_req).unwrap(),
        serde_json::to_string(&notif).unwrap(),
        serde_json::to_string(&list_req).unwrap(),
    );
    stdin
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("写入 MCP 握手失败: {e}"))?;
    stdin.flush().await.ok();

    let tools_val = tokio::time::timeout(Duration::from_secs(15), async {
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(msg) = serde_json::from_str::<Value>(trimmed) {
                if msg.get("id") == Some(&json!(2)) {
                    if let Some(err) = msg.get("error") {
                        return Err(format!("MCP tools/list 错误: {err}"));
                    }
                    let tools = msg
                        .get("result")
                        .and_then(|r| r.get("tools"))
                        .and_then(|t| t.as_array())
                        .cloned()
                        .unwrap_or_default();
                    return Ok(tools);
                }
            }
        }
        Err("MCP 进程在返回工具清单前已退出".to_string())
    })
    .await
    .map_err(|_| "连接 MCP 服务超时 (15s)".to_string())??;

    let _ = child.kill().await;
    let formatted: Vec<Value> = tools_val
        .into_iter()
        .map(|t| {
            json!({
                "name": t.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                "description": t.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            })
        })
        .collect();

    Ok(json!({
        "ok": true,
        "latencyMs": started.elapsed().as_millis(),
        "toolCount": formatted.len(),
        "tools": formatted,
    }))
}

fn resolve_server_env(server_cfg: &Value, secrets: &SecretsStore) -> BTreeMap<String, String> {
    let mut env_map = BTreeMap::new();
    let sid = server_cfg.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if let Some(keys) = server_cfg.get("envKeys").and_then(|v| v.as_array()) {
        for k in keys.iter().filter_map(|v| v.as_str()) {
            let val = secrets.get(&mcp_env_secret_key(sid, k));
            if !val.is_empty() {
                env_map.insert(k.to_string(), val);
            }
        }
    }
    env_map
}

/// Lists tools from all enabled Stdio MCP servers bound to an agent, returning OpenAI function
/// tool definitions and a routing map (`exposed_fn_name -> (server_id, raw_tool_name)`).
pub async fn list_mcp_tools_for_agent(
    server_ids: &[String],
    store: &Value,
    secrets: &SecretsStore,
) -> (Vec<Value>, HashMap<String, (String, String)>) {
    let mut tool_defs = Vec::new();
    let mut routing = HashMap::new();
    let Some(servers_obj) = store.get("mcpServers").and_then(|v| v.as_object()) else {
        return (tool_defs, routing);
    };

    for sid in server_ids {
        let Some(cfg) = servers_obj.get(sid) else {
            continue;
        };
        if cfg.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
            continue;
        }
        if cfg.get("transport").and_then(|v| v.as_str()).unwrap_or("stdio") != "stdio" {
            continue;
        }
        let command = cfg.get("command").and_then(|v| v.as_str()).unwrap_or("");
        if command.is_empty() {
            continue;
        }
        let args: Vec<String> = cfg
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let cwd = cfg.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
        let env_map = resolve_server_env(cfg, secrets);
        let enabled_filter: HashSet<String> = cfg
            .get("enabledTools")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();

        let Ok(raw_tools) = query_stdio_mcp_tools_full(command, &args, cwd, &env_map).await else {
            continue;
        };
        let prefix = slugify_mcp_id(
            cfg.get("name").and_then(|v| v.as_str()).unwrap_or(sid),
            sid,
        );
        for t in raw_tools {
            let raw_name = t.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if raw_name.is_empty() {
                continue;
            }
            if !enabled_filter.is_empty() && !enabled_filter.contains(&raw_name) {
                continue;
            }
            let exposed = format!("mcp__{prefix}__{raw_name}");
            let desc = t.get("description").and_then(|v| v.as_str()).unwrap_or("");
            let schema = t
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
            tool_defs.push(json!({
                "type": "function",
                "function": {
                    "name": exposed,
                    "description": desc,
                    "parameters": schema
                }
            }));
            routing.insert(exposed, (sid.clone(), raw_name));
        }
    }
    (tool_defs, routing)
}

async fn query_stdio_mcp_tools_full(
    command: &str,
    args: &[String],
    cwd: &str,
    env_map: &BTreeMap<String, String>,
) -> Result<Vec<Value>, String> {
    let mut cmd = Command::new(command);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if !cwd.trim().is_empty() {
        cmd.current_dir(cwd.trim());
    }
    for (k, v) in env_map {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let payload = format!(
        "{}\n{}\n{}\n",
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": { "name": "dev-epoch-rust", "version": "1.0.0" } } }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    );
    stdin.write_all(payload.as_bytes()).await.map_err(|e| e.to_string())?;
    stdin.flush().await.ok();

    let tools = tokio::time::timeout(Duration::from_secs(12), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(msg) = serde_json::from_str::<Value>(line.trim()) {
                if msg.get("id") == Some(&json!(2)) {
                    return Ok(msg
                        .get("result")
                        .and_then(|r| r.get("tools"))
                        .and_then(|t| t.as_array())
                        .cloned()
                        .unwrap_or_default());
                }
            }
        }
        Err("MCP exited before tools/list".to_string())
    })
    .await
    .map_err(|_| "MCP tools/list timeout".to_string())??;
    let _ = child.kill().await;
    Ok(tools)
}

/// Calls a single tool on a Stdio MCP server (`initialize` + `tools/call`) with a 45s timeout.
pub async fn call_stdio_mcp_tool(
    server_cfg: &Value,
    secrets: &SecretsStore,
    tool_name: &str,
    arguments: Value,
) -> Result<String, String> {
    let command = server_cfg
        .get("command")
        .and_then(|v| v.as_str())
        .ok_or("MCP 缺少 command")?;
    let args: Vec<String> = server_cfg
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let cwd = server_cfg.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
    let env_map = resolve_server_env(server_cfg, secrets);

    let mut cmd = Command::new(command);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if !cwd.trim().is_empty() {
        cmd.current_dir(cwd.trim());
    }
    for (k, v) in env_map {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 MCP 失败 ({command}): {e}"))?;
    let mut stdin = child.stdin.take().ok_or("无法获取 MCP stdin")?;
    let stdout = child.stdout.take().ok_or("无法获取 MCP stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let payload = format!(
        "{}\n{}\n{}\n",
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": { "name": "dev-epoch-rust", "version": "1.0.0" } } }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": tool_name, "arguments": arguments } }),
    );
    stdin.write_all(payload.as_bytes()).await.map_err(|e| e.to_string())?;
    stdin.flush().await.ok();

    let result = tokio::time::timeout(Duration::from_secs(45), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(msg) = serde_json::from_str::<Value>(line.trim()) {
                if msg.get("id") == Some(&json!(2)) {
                    if let Some(err) = msg.get("error") {
                        return Err(format!("MCP 工具报错: {err}"));
                    }
                    let res = msg.get("result").cloned().unwrap_or(json!({}));
                    if let Some(arr) = res.get("content").and_then(|v| v.as_array()) {
                        let texts: Vec<String> = arr
                            .iter()
                            .filter_map(|c| {
                                c.get("text")
                                    .and_then(|v| v.as_str())
                                    .map(String::from)
                                    .or_else(|| Some(c.to_string()))
                            })
                            .collect();
                        return Ok(texts.join("\n"));
                    }
                    return Ok(serde_json::to_string_pretty(&res).unwrap_or_default());
                }
            }
        }
        Err("MCP 进程在返回 tools/call 结果前已退出".to_string())
    })
    .await
    .map_err(|_| format!("调用 MCP 工具 {tool_name} 超时 (45s)"))??;

    let _ = child.kill().await;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_codex_toml_with_windows_paths_multiline_args_and_env() {
        let toml = r#"
[mcp_servers.aliyun_prod]
command = 'D:\VibeProject\GUI\rust\target\release\epoch-mcp.exe'
args = [
  "aliyun",
  "--env",
  "prod",
]
cwd = 'D:\VibeProject\GUI'
enabled_tools = ["wb_list_servers", "wb_exec_readonly"]

[mcp_servers.aliyun_prod.env]
ALIYUN_WORKBENCH_ENV = "prod"
"#;
        let list = parse_codex_toml_mcp_servers(toml);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["name"], "aliyun_prod");
        assert_eq!(list[0]["transport"], "stdio");
        assert_eq!(list[0]["args"][2], "prod");
        assert_eq!(list[0]["env"]["ALIYUN_WORKBENCH_ENV"], "prod");
    }
}
