use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

pub fn provider_secret_key(provider_id: &str) -> String {
    format!("provider:{provider_id}:apiKey")
}

pub fn normalize_api_format(value: &str) -> &'static str {
    match value.trim().to_lowercase().as_str() {
        "anthropic" => "anthropic",
        "workbuddy" => "workbuddy",
        "openai-responses" | "responses" => "openai-responses",
        _ => "openai",
    }
}

pub fn normalize_custom_headers(input: &Value) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let is_forbidden = |k: &str| {
        let low = k.to_lowercase();
        low == "host" || low == "content-length"
    };

    if let Some(s) = input.as_str() {
        for raw_line in s.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((k, v)) = line.split_once(':') else {
                continue;
            };
            let k = k.trim();
            let v = v.trim();
            if k.is_empty() || v.is_empty() || is_forbidden(k) {
                continue;
            }
            out.insert(k.to_string(), v.to_string());
            if out.len() >= 16 {
                break;
            }
        }
    } else if let Some(obj) = input.as_object() {
        for (raw_k, raw_v) in obj {
            let k = raw_k.trim();
            let v = raw_v
                .as_str()
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| raw_v.to_string());
            if k.is_empty() || v.is_empty() || is_forbidden(k) {
                continue;
            }
            out.insert(k.to_string(), v);
            if out.len() >= 16 {
                break;
            }
        }
    }
    out
}

pub fn resolve_api_base_url(base_url: &str, api_format: &str) -> String {
    let mut clean = base_url.trim().trim_end_matches('/').to_string();
    if clean.is_empty() {
        return String::new();
    }
    let fmt = normalize_api_format(api_format);
    if fmt == "workbuddy" {
        return clean;
    }
    if fmt == "anthropic" {
        for suffix in ["/v1/messages", "/messages", "/v1"] {
            if clean.to_lowercase().ends_with(suffix) {
                clean.truncate(clean.len() - suffix.len());
            }
        }
        return clean.trim_end_matches('/').to_string();
    }
    for suffix in ["/chat/completions", "/responses", "/models"] {
        if clean.to_lowercase().ends_with(suffix) {
            clean.truncate(clean.len() - suffix.len());
        }
    }
    clean = clean.trim_end_matches('/').to_string();
    if let Ok(u) = Url::parse(&clean) {
        if u.path().is_empty() || u.path() == "/" {
            return format!("{clean}/v1");
        }
    }
    clean
}

pub fn build_provider_headers(
    api_key: &str,
    api_format: &str,
    custom_headers: &BTreeMap<String, String>,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    let fmt = normalize_api_format(api_format);
    if fmt == "anthropic" {
        headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
        if !api_key.is_empty() {
            if let Ok(v) = HeaderValue::from_str(api_key) {
                headers.insert("x-api-key", v);
            }
            if let Ok(v) = HeaderValue::from_str(&format!("Bearer {api_key}")) {
                headers.insert("authorization", v);
            }
        }
    } else if !api_key.is_empty() {
        if let Ok(v) = HeaderValue::from_str(&format!("Bearer {api_key}")) {
            headers.insert("authorization", v);
        }
    }
    for (k, v) in custom_headers {
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(hn, hv);
        }
    }
    headers
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestResult {
    pub ok: bool,
    pub latency_ms: u128,
    pub models: Vec<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub async fn test_openai_provider(
    base_url: &str,
    api_key: &str,
    model: &str,
    api_format: &str,
    custom_headers: &BTreeMap<String, String>,
) -> ProviderTestResult {
    let started = Instant::now();
    let fmt = normalize_api_format(api_format);
    let resolved = resolve_api_base_url(base_url, fmt);
    if resolved.is_empty() {
        return ProviderTestResult {
            ok: false,
            latency_ms: 0,
            models: vec![],
            message: String::new(),
            error: Some("Base URL 不能为空".into()),
        };
    }

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ProviderTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis(),
                models: vec![],
                message: String::new(),
                error: Some(e.to_string()),
            };
        }
    };
    let headers = build_provider_headers(api_key, fmt, custom_headers);

    if fmt == "anthropic" {
        let probe_model = if model.trim().is_empty() {
            "claude-sonnet-4-20250514"
        } else {
            model.trim()
        };
        let url = format!("{resolved}/v1/messages");
        let body = json!({
            "model": probe_model,
            "max_tokens": 8,
            "messages": [{ "role": "user", "content": "hi" }]
        });
        match client.post(&url).headers(headers).json(&body).send().await {
            Ok(resp) => {
                let status = resp.status();
                let latency_ms = started.elapsed().as_millis();
                if status.is_success() {
                    return ProviderTestResult {
                        ok: true,
                        latency_ms,
                        models: vec![probe_model.to_string()],
                        message: format!(
                            "Anthropic 协议连通正常（{probe_model}，{latency_ms}ms，Rust 原生探测）"
                        ),
                        error: None,
                    };
                }
                let text = resp.text().await.unwrap_or_default();
                let short: String = text.chars().take(240).collect();
                ProviderTestResult {
                    ok: false,
                    latency_ms,
                    models: vec![],
                    message: String::new(),
                    error: Some(format!("HTTP {}：{short}", status.as_u16())),
                }
            }
            Err(e) => ProviderTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis(),
                models: vec![],
                message: String::new(),
                error: Some(format!("网络请求失败：{e}")),
            },
        }
    } else {
        // Try GET /models first
        let models_url = format!("{resolved}/models");
        match client.get(&models_url).headers(headers.clone()).send().await {
            Ok(resp) if resp.status().is_success() => {
                let latency_ms = started.elapsed().as_millis();
                let val: Value = resp.json().await.unwrap_or(json!({}));
                let models: Vec<String> = val
                    .get("data")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|m| m.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
                            .take(60)
                            .collect()
                    })
                    .unwrap_or_default();
                return ProviderTestResult {
                    ok: true,
                    latency_ms,
                    message: format!(
                        "连接成功（发现 {} 个模型，{latency_ms}ms，Rust 原生探测）",
                        models.len()
                    ),
                    models,
                    error: None,
                };
            }
            _ => {}
        }

        // Fallback: minimal probe for chat/completions or responses
        let probe_model = if model.trim().is_empty() {
            if fmt == "openai-responses" { "gpt-5-mini" } else { "gpt-4o-mini" }
        } else {
            model.trim()
        };
        let (chat_url, body, ok_label) = if fmt == "openai-responses" {
            (
                format!("{resolved}/responses"),
                json!({
                    "model": probe_model,
                    "input": "hi",
                    "max_output_tokens": 16
                }),
                format!("OpenAI Responses 协议连通正常（{probe_model}，Rust 原生探测）"),
            )
        } else {
            (
                format!("{resolved}/chat/completions"),
                json!({
                    "model": probe_model,
                    "max_tokens": 4,
                    "messages": [{ "role": "user", "content": "hi" }]
                }),
                format!("OpenAI 协议对话连通正常（{probe_model}，Rust 原生探测）"),
            )
        };
        match client.post(&chat_url).headers(headers).json(&body).send().await {
            Ok(resp) => {
                let status = resp.status();
                let latency_ms = started.elapsed().as_millis();
                if status.is_success() {
                    ProviderTestResult {
                        ok: true,
                        latency_ms,
                        models: vec![probe_model.to_string()],
                        message: format!("{ok_label} [{latency_ms}ms]"),
                        error: None,
                    }
                } else {
                    let text = resp.text().await.unwrap_or_default();
                    let short: String = text.chars().take(240).collect();
                    ProviderTestResult {
                        ok: false,
                        latency_ms,
                        models: vec![],
                        message: String::new(),
                        error: Some(format!("HTTP {}：{short}", status.as_u16())),
                    }
                }
            }
            Err(e) => ProviderTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis(),
                models: vec![],
                message: String::new(),
                error: Some(format!("网络请求失败：{e}")),
            },
        }
    }
}

/// Native Rust SSE line parser supporting both OpenAI Chat Completions and Anthropic Messages events,
/// including text, thinking, streaming tool calls, and token usage.
#[derive(Debug, Clone, PartialEq)]
pub enum SseDelta {
    Text(String),
    Thinking(String),
    ToolCallStart { index: usize, id: String, name: String },
    ToolCallArgs { index: usize, args_delta: String },
    Usage(Value),
    Error(String),
    Done,
}

/// Convert OpenAI-style chat history into OpenAI Responses API `input` items.
pub fn to_responses_input(llm_history: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for msg in llm_history {
        let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
        match role {
            "user" => {
                if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
                    out.push(json!({
                        "type": "message",
                        "role": "user",
                        "content": [{ "type": "input_text", "text": s }]
                    }));
                } else if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
                    let mut parts = Vec::new();
                    for part in arr {
                        match part.get("type").and_then(|v| v.as_str()) {
                            Some("text") => {
                                if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                                    parts.push(json!({ "type": "input_text", "text": t }));
                                }
                            }
                            Some("image_url") => {
                                if let Some(url) = part
                                    .get("image_url")
                                    .and_then(|u| u.get("url"))
                                    .and_then(|v| v.as_str())
                                {
                                    parts.push(json!({ "type": "input_image", "image_url": url }));
                                }
                            }
                            _ => {}
                        }
                    }
                    if !parts.is_empty() {
                        out.push(json!({ "type": "message", "role": "user", "content": parts }));
                    }
                }
            }
            "assistant" => {
                if let Some(s) = msg.get("content").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                    out.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": [{ "type": "output_text", "text": s }]
                    }));
                }
                if let Some(tcs) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in tcs {
                        let cid = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        let name = tc.get("function").and_then(|f| f.get("name")).and_then(|v| v.as_str()).unwrap_or("tool");
                        let args = tc.get("function").and_then(|f| f.get("arguments")).and_then(|v| v.as_str()).unwrap_or("{}");
                        out.push(json!({
                            "type": "function_call",
                            "call_id": cid,
                            "name": name,
                            "arguments": args
                        }));
                    }
                }
            }
            "tool" => {
                let cid = msg.get("tool_call_id").and_then(|v| v.as_str()).unwrap_or("");
                let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
                out.push(json!({
                    "type": "function_call_output",
                    "call_id": cid,
                    "output": content
                }));
            }
            _ => {}
        }
    }
    out
}

pub fn to_responses_tools(tool_defs: &[Value]) -> Vec<Value> {
    tool_defs
        .iter()
        .map(|t| {
            let func = t.get("function").unwrap_or(t);
            json!({
                "type": "function",
                "name": func.get("name").and_then(|v| v.as_str()).unwrap_or("tool"),
                "description": func.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "parameters": func.get("parameters").cloned().unwrap_or_else(|| json!({ "type": "object", "properties": {} }))
            })
        })
        .collect()
}

pub fn parse_responses_sse_data_line(event_name: &str, data: &str) -> Vec<SseDelta> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return vec![];
    }
    if trimmed == "[DONE]" {
        return vec![SseDelta::Done];
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return vec![];
    };
    let ev_type = val
        .get("type")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(event_name);
    let mut out = Vec::new();
    match ev_type {
        "response.output_text.delta" => {
            if let Some(d) = val.get("delta").and_then(|v| v.as_str()) {
                if !d.is_empty() {
                    out.push(SseDelta::Text(d.to_string()));
                }
            }
        }
        "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
            if let Some(d) = val.get("delta").and_then(|v| v.as_str()) {
                if !d.is_empty() {
                    out.push(SseDelta::Thinking(d.to_string()));
                }
            }
        }
        "response.reasoning_summary_part.done" => {
            out.push(SseDelta::Thinking("\n\n".to_string()));
        }
        "response.output_item.added" => {
            let idx = val.get("output_index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if let Some(item) = val.get("item") {
                if item.get("type").and_then(|v| v.as_str()) == Some("function_call") {
                    let id = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let name = item
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("tool")
                        .to_string();
                    out.push(SseDelta::ToolCallStart { index: idx, id, name });
                }
            }
        }
        "response.function_call_arguments.delta" => {
            let idx = val.get("output_index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if let Some(d) = val.get("delta").and_then(|v| v.as_str()) {
                if !d.is_empty() {
                    out.push(SseDelta::ToolCallArgs {
                        index: idx,
                        args_delta: d.to_string(),
                    });
                }
            }
        }
        "response.completed" => {
            if let Some(u) = val.get("response").and_then(|r| r.get("usage")) {
                let inp = u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let out_t = u.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let cached = u
                    .get("input_tokens_details")
                    .and_then(|d| d.get("cached_tokens"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let thought = u
                    .get("output_tokens_details")
                    .and_then(|d| d.get("reasoning_tokens"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let total = u.get("total_tokens").and_then(|v| v.as_u64()).unwrap_or(inp + out_t);
                if total > 0 || thought > 0 {
                    let mut uobj = json!({
                        "inputTokens": inp,
                        "outputTokens": out_t,
                        "cachedReadTokens": cached,
                        "totalTokens": total
                    });
                    if thought > 0 {
                        uobj["thoughtTokens"] = json!(thought);
                    }
                    out.push(SseDelta::Usage(uobj));
                }
            }
            out.push(SseDelta::Done);
        }
        "response.failed" | "error" => {
            let msg = val
                .get("error")
                .and_then(|e| e.get("message"))
                .or_else(|| val.get("response").and_then(|r| r.get("error")).and_then(|e| e.get("message")))
                .or_else(|| val.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("Responses API 调用失败");
            out.push(SseDelta::Error(msg.to_string()));
        }
        _ => {}
    }
    out
}

/// Streaming state machine that splits inline `<think>...</think>` blocks out of text chunks.
#[derive(Default)]
pub struct ThinkTagSplitter {
    buf: String,
    in_think: bool,
}

impl ThinkTagSplitter {
    const OPEN: &'static str = "<think>";
    const CLOSE: &'static str = "</think>";

    pub fn push(&mut self, chunk: &str) -> Vec<(bool, String)> {
        self.buf.push_str(chunk);
        let mut out = Vec::new();
        loop {
            let tag = if self.in_think { Self::CLOSE } else { Self::OPEN };
            if let Some(pos) = self.buf.find(tag) {
                if pos > 0 {
                    out.push((self.in_think, self.buf[..pos].to_string()));
                }
                self.buf.drain(..pos + tag.len());
                self.in_think = !self.in_think;
                continue;
            }
            // Hold back a potential partial tag suffix across chunk boundaries
            let keep = Self::partial_suffix_len(&self.buf, tag);
            let emit_len = self.buf.len().saturating_sub(keep);
            if emit_len > 0 {
                // Ensure UTF-8 boundary
                let mut safe = emit_len;
                while safe > 0 && !self.buf.is_char_boundary(safe) {
                    safe -= 1;
                }
                if safe > 0 {
                    out.push((self.in_think, self.buf[..safe].to_string()));
                    self.buf.drain(..safe);
                }
            }
            break;
        }
        out
    }

    pub fn finish(&mut self) -> Vec<(bool, String)> {
        if self.buf.is_empty() {
            return vec![];
        }
        let rem = std::mem::take(&mut self.buf);
        vec![(self.in_think, rem)]
    }

    fn partial_suffix_len(s: &str, tag: &str) -> usize {
        let max_check = (tag.len() - 1).min(s.len());
        for len in (1..=max_check).rev() {
            if s.is_char_boundary(s.len() - len) && s.ends_with(&tag[..len]) {
                return len;
            }
        }
        0
    }
}

pub fn anthropic_thinking_budget(effort: &str) -> u32 {
    match effort.trim().to_lowercase().as_str() {
        "low" => 2048,
        "medium" => 6144,
        "high" | "xhigh" => 12288,
        _ => 0,
    }
}

pub fn to_anthropic_tools(tool_defs: &[Value]) -> Vec<Value> {
    tool_defs
        .iter()
        .map(|t| {
            let func = t.get("function").unwrap_or(t);
            json!({
                "name": func.get("name").and_then(|v| v.as_str()).unwrap_or("tool"),
                "description": func.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "input_schema": func.get("parameters").cloned().unwrap_or_else(|| json!({ "type": "object", "properties": {} }))
            })
        })
        .collect()
}

pub fn to_anthropic_messages(llm_history: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let push_or_merge = |out: &mut Vec<Value>, role: &str, blocks: Vec<Value>| {
        if blocks.is_empty() {
            return;
        }
        if let Some(prev) = out.last_mut() {
            if prev.get("role").and_then(|v| v.as_str()) == Some(role) {
                if let Some(arr) = prev.get_mut("content").and_then(|v| v.as_array_mut()) {
                    arr.extend(blocks);
                    return;
                }
            }
        }
        out.push(json!({ "role": role, "content": blocks }));
    };

    for msg in llm_history {
        let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
        match role {
            "user" => {
                let mut blocks = Vec::new();
                if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
                    if !s.trim().is_empty() {
                        blocks.push(json!({ "type": "text", "text": s }));
                    }
                } else if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
                    for part in arr {
                        let ptype = part.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if ptype == "text" {
                            if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                                if !t.is_empty() {
                                    blocks.push(json!({ "type": "text", "text": t }));
                                }
                            }
                        } else if ptype == "image_url" {
                            if let Some(url) = part
                                .get("image_url")
                                .and_then(|u| u.get("url"))
                                .and_then(|v| v.as_str())
                            {
                                if let Some(rest) = url.strip_prefix("data:") {
                                    if let Some((mime, b64)) = rest.split_once(";base64,") {
                                        blocks.push(json!({
                                            "type": "image",
                                            "source": {
                                                "type": "base64",
                                                "media_type": mime,
                                                "data": b64
                                            }
                                        }));
                                    }
                                }
                            }
                        }
                    }
                }
                if blocks.is_empty() {
                    blocks.push(json!({ "type": "text", "text": " " }));
                }
                push_or_merge(&mut out, "user", blocks);
            }
            "assistant" => {
                let mut blocks = Vec::new();
                if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
                    if !s.is_empty() {
                        blocks.push(json!({ "type": "text", "text": s }));
                    }
                }
                if let Some(tcs) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                    for (idx, tc) in tcs.iter().enumerate() {
                        let id = tc
                            .get("id")
                            .and_then(|v| v.as_str())
                            .map(String::from)
                            .unwrap_or_else(|| format!("toolu_{idx}"));
                        let name = tc
                            .get("function")
                            .and_then(|f| f.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("tool");
                        let args_str = tc
                            .get("function")
                            .and_then(|f| f.get("arguments"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("{}");
                        let input: Value =
                            serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": if input.is_object() { input } else { json!({}) }
                        }));
                    }
                }
                if blocks.is_empty() {
                    blocks.push(json!({ "type": "text", "text": " " }));
                }
                push_or_merge(&mut out, "assistant", blocks);
            }
            "tool" => {
                let id = msg
                    .get("tool_call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("toolu_0");
                let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
                push_or_merge(
                    &mut out,
                    "user",
                    vec![json!({
                        "type": "tool_result",
                        "tool_use_id": id,
                        "content": content
                    })],
                );
            }
            _ => {}
        }
    }
    out
}

pub fn readonly_workspace_tools() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "ws_list_files",
                "description": "按关键词列出当前项目工作区内的文件相对路径（只读）",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "文件名或路径过滤词，留空列出前 40 个文件" },
                        "limit": { "type": "number", "description": "最大返回条数，默认 30，上限 60" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "ws_read_file",
                "description": "读取当前项目工作区内某个文本/代码文件的内容（只读，限制在工作区目录内；大文件支持 startLine/endLine 分段读取）",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "相对于工作区根目录的文件路径" },
                        "startLine": { "type": "number", "description": "可选：起始行号（从 1 开始）" },
                        "endLine": { "type": "number", "description": "可选：结束行号" }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "ws_search_text",
                "description": "在整个项目工作区的源码文件中高速搜索包含指定关键词的行（只读）",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "要搜索的关键词（不区分大小写）" },
                        "fileFilter": { "type": "string", "description": "可选文件名或目录路径过滤词" }
                    },
                    "required": ["query"]
                }
            }
        }),
    ]
}

pub fn hub_orchestrator_tools() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "list_specialists",
                "description": "查看当前可用的专精模型清单（名称、底层引擎与模型、只读/编码权限、职责与挂载的外部 MCP）",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "delegate_task",
                "description": "将子任务委派给指定专精模型执行。默认快速异步派发（约 1.5s 内返回 status=\"running\" 和 runId），可在同一轮并发派发多个独立任务；全部派发后调用 wait_delegations(runIds=[...]) 批量等待（或单个调 wait_delegation(runId)）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "agentId": { "type": "string", "description": "专精角色 ID（先调用 list_specialists 获取）" },
                        "brief": { "type": "string", "description": "清晰、自包含的任务目标、背景约束与验收标准" },
                        "cwd": { "type": "string", "description": "可选：目标仓库或工作区的本地绝对路径" },
                        "files": { "type": "array", "items": { "type": "string" }, "description": "可选：与任务直接相关的文件路径列表" },
                        "expectedOutput": { "type": "string", "description": "可选：期望返回的结构化重点" },
                        "async": { "type": "boolean", "description": "可选：默认 true（快速异步派发便于真并行）；传 false 同步最多等待 115s" },
                        "timeoutSec": { "type": "integer", "description": "可选：根据任务强度与专精模型能力估算的超时秒数（60-3600），留空自动估算且活跃推进会自动顺延" },
                        "newSession": { "type": "boolean", "description": "可选：默认 false 复用已有专精会话；传 true 强制新开" }
                    },
                    "required": ["agentId", "brief"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "wait_delegation",
                "description": "继续等待单个正在执行的专精委派任务（当 delegate_task 返回 running / already_running 时使用）",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "runId": { "type": "string", "description": "委派任务 runId" }
                    },
                    "required": ["runId"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "wait_delegations",
                "description": "批量并发等待多个正在执行的专精委派任务（推荐在并行派发多个 delegate_task 后使用）",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "runIds": { "type": "array", "items": { "type": "string" }, "description": "待等待的 runId 列表（1-12 个）" },
                        "waitMode": { "type": "string", "enum": ["all", "any"], "description": "all 等待全部完成（默认）；any 任意一个完成即返回" }
                    },
                    "required": ["runIds"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "update_acceptance_checklist",
                "description": "维护当前需求的验收清单（开工前写 3-6 条可验证验收项，推进和自动验证后实时更新状态，方便用户回来一键验收）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "summary": { "type": "string", "description": "简短的需求交付摘要（1句话）" },
                        "items": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "id": { "type": "string" },
                                    "label": { "type": "string" },
                                    "status": { "type": "string", "enum": ["pending", "in_progress", "passed", "failed", "skipped"] },
                                    "verifyCmd": { "type": "string" },
                                    "note": { "type": "string" }
                                },
                                "required": ["id", "label", "status"]
                            }
                        }
                    },
                    "required": ["items"]
                }
            }
        }),
    ]
}

pub fn ask_question_tool() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "ask_user_question",
            "description": "当需求存在歧义或需要用户做方案选型时，在工作台界面弹出交互式选择题卡片并等待用户提交回答",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "提问卡片标题" },
                    "questions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "question": { "type": "string" },
                                "description": { "type": "string" },
                                "multiSelect": { "type": "boolean" },
                                "options": { "type": "array", "items": { "type": "string" } }
                            },
                            "required": ["question"]
                        }
                    }
                },
                "required": ["questions"]
            }
        }
    })
}

pub fn parse_sse_data_line(api_format: &str, data: &str) -> Vec<SseDelta> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return vec![];
    }
    if trimmed == "[DONE]" {
        return vec![SseDelta::Done];
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return vec![];
    };
    let mut out = Vec::new();
    if normalize_api_format(api_format) == "anthropic" {
        match val.get("type").and_then(|v| v.as_str()) {
            Some("message_start") => {
                if let Some(u) = val.get("message").and_then(|m| m.get("usage")) {
                    let inp = u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0)
                        + u.get("cache_read_input_tokens").and_then(|v| v.as_u64()).unwrap_or(0)
                        + u.get("cache_creation_input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let out_t = u.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let cached = u.get("cache_read_input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    if inp > 0 || out_t > 0 {
                        out.push(SseDelta::Usage(json!({
                            "inputTokens": inp,
                            "outputTokens": out_t,
                            "cachedReadTokens": cached,
                            "totalTokens": inp + out_t
                        })));
                    }
                }
            }
            Some("content_block_start") => {
                let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if let Some(cb) = val.get("content_block") {
                    if cb.get("type").and_then(|v| v.as_str()) == Some("tool_use") {
                        let id = cb.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let name = cb.get("name").and_then(|v| v.as_str()).unwrap_or("tool").to_string();
                        out.push(SseDelta::ToolCallStart { index: idx, id, name });
                    }
                }
            }
            Some("content_block_delta") => {
                let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if let Some(delta) = val.get("delta") {
                    match delta.get("type").and_then(|v| v.as_str()) {
                        Some("text_delta") => {
                            if let Some(t) = delta.get("text").and_then(|v| v.as_str()) {
                                if !t.is_empty() {
                                    out.push(SseDelta::Text(t.to_string()));
                                }
                            }
                        }
                        Some("thinking_delta") => {
                            if let Some(t) = delta.get("thinking").and_then(|v| v.as_str()) {
                                if !t.is_empty() {
                                    out.push(SseDelta::Thinking(t.to_string()));
                                }
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(j) = delta.get("partial_json").and_then(|v| v.as_str()) {
                                if !j.is_empty() {
                                    out.push(SseDelta::ToolCallArgs {
                                        index: idx,
                                        args_delta: j.to_string(),
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            Some("message_delta") => {
                if let Some(u) = val.get("usage") {
                    let out_t = u.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    if out_t > 0 {
                        out.push(SseDelta::Usage(json!({ "outputTokens": out_t })));
                    }
                }
            }
            Some("message_stop") => out.push(SseDelta::Done),
            _ => {}
        }
    } else {
        if let Some(u) = val.get("usage").filter(|v| v.is_object()) {
            let inp = u
                .get("prompt_tokens")
                .or_else(|| u.get("input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let out_t = u
                .get("completion_tokens")
                .or_else(|| u.get("output_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cached = u
                .get("prompt_tokens_details")
                .and_then(|d| d.get("cached_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let thought = u
                .get("completion_tokens_details")
                .or_else(|| u.get("output_tokens_details"))
                .and_then(|d| d.get("reasoning_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let total = u.get("total_tokens").and_then(|v| v.as_u64()).unwrap_or(inp + out_t);
            if total > 0 || thought > 0 {
                let mut uobj = json!({
                    "inputTokens": inp,
                    "outputTokens": out_t,
                    "cachedReadTokens": cached,
                    "totalTokens": total
                });
                if thought > 0 {
                    uobj["thoughtTokens"] = json!(thought);
                }
                out.push(SseDelta::Usage(uobj));
            }
        }
        if let Some(choice) = val
            .get("choices")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
        {
            if let Some(delta) = choice.get("delta") {
                if let Some(th) = delta
                    .get("reasoning_content")
                    .or_else(|| delta.get("reasoning"))
                    .and_then(|v| v.as_str())
                {
                    if !th.is_empty() {
                        out.push(SseDelta::Thinking(th.to_string()));
                    }
                }
                if let Some(txt) = delta.get("content").and_then(|v| v.as_str()) {
                    if !txt.is_empty() {
                        out.push(SseDelta::Text(txt.to_string()));
                    }
                }
                if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in tcs {
                        let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                        let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let name = tc
                            .get("function")
                            .and_then(|f| f.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !id.is_empty() || !name.is_empty() {
                            out.push(SseDelta::ToolCallStart { index: idx, id, name });
                        }
                        if let Some(args) = tc
                            .get("function")
                            .and_then(|f| f.get("arguments"))
                            .and_then(|v| v.as_str())
                        {
                            if !args.is_empty() {
                                out.push(SseDelta::ToolCallArgs {
                                    index: idx,
                                    args_delta: args.to_string(),
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_urls_and_parses_dual_protocol_sse() {
        assert_eq!(
            resolve_api_base_url("https://api.deepseek.com", "openai"),
            "https://api.deepseek.com/v1"
        );
        assert_eq!(
            resolve_api_base_url("https://anyrouter.top/v1/messages", "anthropic"),
            "https://anyrouter.top"
        );

        let oai = parse_sse_data_line(
            "openai",
            r#"{"choices":[{"delta":{"reasoning_content":"think","content":"hello","tool_calls":[{"index":0,"id":"call_1","function":{"name":"ws_read_file","arguments":"{\"path\":\"a.rs\"}"}}]}}]}"#,
        );
        assert_eq!(oai.len(), 4);
        assert_eq!(oai[0], SseDelta::Thinking("think".into()));
        assert_eq!(oai[1], SseDelta::Text("hello".into()));
        assert_eq!(
            oai[2],
            SseDelta::ToolCallStart {
                index: 0,
                id: "call_1".into(),
                name: "ws_read_file".into()
            }
        );

        let anth = parse_sse_data_line(
            "anthropic",
            r#"{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"step 1"}}"#,
        );
        assert_eq!(anth, vec![SseDelta::Thinking("step 1".into())]);

        let msgs = to_anthropic_messages(&[
            json!({ "role": "user", "content": [{ "type": "image_url", "image_url": { "url": "data:image/png;base64,AAA=" } }, { "type": "text", "text": "hi" }] }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "call_1", "function": { "name": "ws_list_files", "arguments": "{}" } }] }),
            json!({ "role": "tool", "tool_call_id": "call_1", "content": "a.rs" }),
        ]);
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0]["content"][0]["type"], "image");
        assert_eq!(msgs[1]["content"][0]["type"], "tool_use");
        assert_eq!(msgs[2]["content"][0]["type"], "tool_result");

        assert_eq!(
            resolve_api_base_url("https://api.openai.com/v1/responses", "openai-responses"),
            "https://api.openai.com/v1"
        );
        let resp_th = parse_responses_sse_data_line(
            "response.reasoning_summary_text.delta",
            r#"{"delta":"Analyzing files"}"#,
        );
        assert_eq!(resp_th, vec![SseDelta::Thinking("Analyzing files".into())]);
        let resp_done = parse_responses_sse_data_line(
            "response.completed",
            r#"{"response":{"usage":{"input_tokens":100,"output_tokens":40,"output_tokens_details":{"reasoning_tokens":25},"total_tokens":140}}}"#,
        );
        assert_eq!(resp_done.len(), 2);

        let mut sp = ThinkTagSplitter::default();
        let mut out = sp.push("Hi <thi");
        out.extend(sp.push("nk>deep thought</th"));
        out.extend(sp.push("ink>Answer!"));
        out.extend(sp.finish());
        assert_eq!(
            out,
            vec![
                (false, "Hi ".into()),
                (true, "deep thought".into()),
                (false, "Answer!".into()),
            ]
        );
    }
}
