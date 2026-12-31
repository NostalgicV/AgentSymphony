use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use rand::RngCore;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, watch, Mutex};
use tokio::task::AbortHandle;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use epoch_core::rules::resolve_project_active_rules;
use epoch_core::secrets::SecretsStore;
use epoch_core::store::SqliteStore;
use epoch_core::transcript::{
    default_brain_root, parse_transcript_lines, scan_local_transcript_sessions, transcript_paths,
};
use epoch_core::workspace_tools::{
    assert_inside_workspace, list_workspace_files, search_workspace_text,
};
use epoch_orch::assembly::{
    build_assembly_compact_anchor, build_assembly_hub_guide, resolve_effective_assembly,
};

use crate::codex_runner::{
    build_codex_command, codex_sandbox_mode_for_session, parse_codex_jsonl_line,
    probe_codex_version, query_codex_quota_local, read_codex_local_models,
    read_codex_rollout_context_window, resolve_codex_binary, CodexJsonlEvent,
};
use crate::events::ProviderEventBus;
use crate::mcp_pool::{call_stdio_mcp_tool, list_mcp_tools_for_agent, mcp_env_secret_key, slugify_mcp_id};
use crate::openai_compat::{
    anthropic_thinking_budget, ask_question_tool, build_provider_headers, hub_orchestrator_tools,
    normalize_api_format, normalize_custom_headers, parse_responses_sse_data_line,
    parse_sse_data_line, provider_secret_key, readonly_workspace_tools, resolve_api_base_url,
    to_anthropic_messages, to_anthropic_tools, to_responses_input, to_responses_tools, SseDelta,
    ThinkTagSplitter,
};
use crate::quota::{query_agy_quota, query_deepseek_balance, resolve_agy_binary};
use crate::workbuddy::{
    parse_codebuddy_usage_update, query_workbuddy_credits, run_workbuddy_acp_prompt,
    CodeBuddyEvent,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Parse Unix ms (number) or ISO-8601/RFC3339 timestamp string into epoch milliseconds.
fn parse_ts_ms(val: Option<&Value>) -> Option<i64> {
    let v = val?;
    if let Some(n) = v.as_i64() {
        if n <= 0 {
            return None;
        }
        return Some(if n < 10_000_000_000 { n * 1000 } else { n });
    }
    if let Some(f) = v.as_f64() {
        if f <= 0.0 || !f.is_finite() {
            return None;
        }
        let n = f.round() as i64;
        return Some(if n < 10_000_000_000 { n * 1000 } else { n });
    }
    let s = v.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(n) = s.parse::<i64>() {
        if n > 0 {
            return Some(if n < 10_000_000_000 { n * 1000 } else { n });
        }
    }
    parse_iso8601_ms(s)
}

fn parse_iso8601_ms(s: &str) -> Option<i64> {
    // Expected: YYYY-MM-DDTHH:MM:SS(.fff...)?(Z|+HH:MM|-HH:MM)
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: i64 = s[5..7].parse().ok()?;
    let day: i64 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let min: i64 = s[14..16].parse().ok()?;
    let sec: i64 = s[17..19].parse().ok()?;
    let mut rest = &s[19..];
    let mut ms: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits: String = after_dot.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let mut padded = digits.chars().take(3).collect::<String>();
            while padded.len() < 3 {
                padded.push('0');
            }
            ms = padded.parse().unwrap_or(0);
        }
        rest = &after_dot[digits.len()..];
    }
    let mut tz_offset_sec: i64 = 0;
    if let Some(tz) = rest.strip_prefix('+').or_else(|| rest.strip_prefix('-')) {
        let sign = if rest.starts_with('-') { -1 } else { 1 };
        let clean: String = tz.chars().filter(|c| c.is_ascii_digit()).collect();
        if clean.len() >= 4 {
            let tzh: i64 = clean[0..2].parse().unwrap_or(0);
            let tzm: i64 = clean[2..4].parse().unwrap_or(0);
            tz_offset_sec = sign * (tzh * 3600 + tzm * 60);
        }
    }
    // Howard Hinnant days_from_civil
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let total_sec = days * 86400 + hour * 3600 + min * 60 + sec - tz_offset_sec;
    Some(total_sec * 1000 + ms)
}

fn now_iso() -> String {
    let ms = now_ms().max(0) as u128;
    let secs = (ms / 1000) as i64;
    let sub_ms = ms % 1000;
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

pub fn new_uuid_like() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

pub fn normalize_usage(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let pick_u64 = |keys: &[&str]| -> u64 {
        for k in keys {
            if let Some(v) = obj.get(*k) {
                if let Some(n) = v.as_u64() {
                    if n > 0 {
                        return n;
                    }
                } else if let Some(f) = v.as_f64() {
                    if f > 0.0 && f.is_finite() {
                        return f.round() as u64;
                    }
                }
            }
        }
        0
    };
    let input_tokens = pick_u64(&["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]);
    let output_tokens = pick_u64(&["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]);
    let mut cached_read = pick_u64(&[
        "cachedReadTokens",
        "cached_read_tokens",
        "cached_input_tokens",
        "prompt_cache_hit_tokens",
    ]);
    if cached_read == 0 {
        cached_read = obj
            .get("prompt_tokens_details")
            .or_else(|| obj.get("input_tokens_details"))
            .and_then(|d| d.get("cached_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
    }
    let cached_write = pick_u64(&[
        "cachedWriteTokens",
        "cached_write_tokens",
        "cache_write_input_tokens",
        "cache_creation_input_tokens",
    ]);
    let mut thought_tokens = pick_u64(&[
        "thoughtTokens",
        "thought_tokens",
        "reasoningTokens",
        "reasoning_tokens",
        "reasoning_output_tokens",
    ]);
    if thought_tokens == 0 {
        thought_tokens = obj
            .get("completion_tokens_details")
            .or_else(|| obj.get("output_tokens_details"))
            .and_then(|d| d.get("reasoning_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
    }
    let explicit_total = pick_u64(&["totalTokens", "total_tokens"]);
    let mut unified_input = input_tokens;
    if explicit_total > 0
        && cached_read > 0
        && input_tokens + cached_read + output_tokens == explicit_total
        && input_tokens + output_tokens != explicit_total
    {
        unified_input = input_tokens + cached_read;
    }
    let total_tokens = if explicit_total > 0 {
        explicit_total
    } else {
        unified_input + output_tokens
    };
    if total_tokens == 0 && unified_input == 0 && output_tokens == 0 && thought_tokens == 0 {
        return None;
    }
    let mut out = json!({
        "inputTokens": unified_input,
        "outputTokens": output_tokens,
        "totalTokens": if total_tokens > 0 { total_tokens } else { unified_input + output_tokens }
    });
    if cached_read > 0 {
        out["cachedReadTokens"] = json!(cached_read);
    }
    if cached_write > 0 {
        out["cachedWriteTokens"] = json!(cached_write);
    }
    if thought_tokens > 0 {
        out["thoughtTokens"] = json!(thought_tokens);
    }
    Some(out)
}

fn is_full_auto_mode(mode: &str) -> bool {
    matches!(
        mode.trim().to_ascii_lowercase().as_str(),
        "auto" | "yolo" | "full-auto" | "full_auto" | "bypass" | "bypasspermissions"
    )
}

fn is_workbench_mcp_server(server_name: &str) -> bool {
    let srv = server_name.trim();
    srv == "dev_epoch_workbench" || srv.starts_with("dev_epoch_workbench_")
}

fn is_builtin_merge_mcp_server(server_name: &str) -> bool {
    let srv = server_name.trim();
    !is_workbench_mcp_server(srv) && (srv == "dev_epoch" || srv.starts_with("dev_epoch_"))
}

fn is_workbench_readonly_tool(tool_name: &str) -> bool {
    matches!(
        tool_name.trim(),
        "wb_list_sessions"
            | "wb_get_session_overview"
            | "wb_list_projects_and_categories"
            | "wb_list_rules"
            | "wb_list_orchestration"
            | "wb_list_operations"
    )
}

fn is_workbench_destructive_call(tool_name: &str, raw_input_val: Option<&Value>) -> bool {
    let t = tool_name.trim();
    if matches!(
        t,
        "wb_delete_session" | "wb_delete_rule" | "wb_delete_agent" | "wb_delete_orchestrator"
    ) {
        return true;
    }
    if t == "wb_manage_category" {
        let action = raw_input_val
            .and_then(|v| {
                v.get("action")
                    .or_else(|| v.get("Arguments").and_then(|a| a.get("action")))
                    .or_else(|| v.get("arguments").and_then(|a| a.get("action")))
            })
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        return action.eq_ignore_ascii_case("remove");
    }
    false
}

fn should_auto_approve_workbench_mcp(
    wb_mode: &str,
    tool_name: &str,
    raw_input_val: Option<&Value>,
) -> bool {
    if wb_mode == "off" {
        return false;
    }
    if is_workbench_destructive_call(tool_name, raw_input_val) {
        return false;
    }
    if is_workbench_readonly_tool(tool_name) {
        return true;
    }
    wb_mode == "auto"
}

fn is_external_mcp_permission_call(server_name: &str, tool_name: &str) -> bool {
    let srv = server_name.trim();
    !srv.is_empty()
        && !tool_name.trim().is_empty()
        && !is_workbench_mcp_server(srv)
        && !is_builtin_merge_mcp_server(srv)
}

fn resolve_outer_id_from_store(store: &Value, maybe_slot_id: &str) -> String {
    if let Some(host) = store
        .get("sessions")
        .and_then(|s| s.get(maybe_slot_id))
        .and_then(|b| b.get("relayHostId"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        return host.to_string();
    }
    maybe_slot_id.to_string()
}

pub fn parse_session_key(key: &str) -> (String, String, String) {
    let parts: Vec<&str> = key.splitn(3, ':').collect();
    if parts.len() == 3 {
        (parts[0].to_string(), parts[1].to_string(), parts[2].to_string())
    } else {
        ("agy".to_string(), "local".to_string(), key.to_string())
    }
}

/// Match a logical reasoning effort (e.g. `"medium"`, `"high"`) against Antigravity ACP's
/// dynamic `configOptions` (whose `id` may be `thought_level`, `thinking_level`, `reasoning_effort`, etc.).
pub fn resolve_agy_reasoning_option(
    config_options: Option<&Value>,
    target_effort: &str,
) -> Option<(String, String)> {
    let target = target_effort.trim().to_lowercase();
    if target.is_empty() {
        return None;
    }
    let arr = config_options?.as_array()?;
    for opt in arr {
        let oid = opt.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let oname = opt.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let hay = format!("{oid} {oname}").to_lowercase();
        if !(hay.contains("thought")
            || hay.contains("thinking")
            || hay.contains("reason")
            || hay.contains("effort"))
        {
            continue;
        }
        let Some(choices) = opt.get("options").and_then(|v| v.as_array()) else {
            continue;
        };
        if let Some(choice) = choices.iter().find(|c| {
            let cv = c.get("value").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
            let cn = c.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
            cv == target || cn == target
        }) {
            if let Some(val) = choice.get("value").and_then(|v| v.as_str()) {
                return Some((oid.to_string(), val.to_string()));
            }
        }
    }
    None
}

pub fn normalize_permission_options(raw: Option<&Value>) -> Vec<Value> {
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return vec![];
    };
    arr.iter()
        .filter_map(|opt| {
            let option_id = opt
                .get("optionId")
                .or_else(|| opt.get("option_id"))
                .or_else(|| opt.get("id"))
                .and_then(|v| v.as_str())?
                .to_string();
            let name = opt
                .get("name")
                .or_else(|| opt.get("label"))
                .and_then(|v| v.as_str())
                .unwrap_or(&option_id)
                .to_string();
            let kind = opt
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| {
                    if option_id.to_lowercase().contains("allow") {
                        "allow_once"
                    } else {
                        "reject_once"
                    }
                })
                .to_string();
            Some(json!({
                "optionId": option_id,
                "name": name,
                "kind": kind
            }))
        })
        .collect()
}

pub fn elicitation_schema_to_questions(params: &Value) -> Value {
    let schema = params
        .get("requestedSchema")
        .or_else(|| params.get("schema"))
        .filter(|v| v.is_object());
    let props = schema
        .and_then(|s| s.get("properties"))
        .and_then(|v| v.as_object());
    let Some(props) = props.filter(|m| !m.is_empty()) else {
        let fallback_q = params
            .get("message")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("请回复你的选择或补充信息");
        return json!([{
            "id": "response",
            "question": fallback_q,
            "freeTextOnly": true,
            "allowCustom": true,
            "required": true,
            "options": []
        }]);
    };

    let required_arr = schema
        .and_then(|s| s.get("required"))
        .and_then(|v| v.as_array());
    let has_required_field = required_arr.is_some();
    let required_set: HashSet<String> = required_arr
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let mut questions: Vec<Value> = Vec::with_capacity(props.len());
    let mut companion_others: Vec<(String, String, String)> = Vec::new(); // (other_key, target_desc_low, base_key)
    for (key, prop) in props {
        let ptype = prop
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("string");
        let is_array = ptype == "array";
        let item_schema = if is_array {
            prop.get("items").unwrap_or(prop)
        } else {
            prop
        };
        let one_of = item_schema
            .get("oneOf")
            .or_else(|| item_schema.get("anyOf"))
            .and_then(|v| v.as_array());
        let enum_vals = item_schema.get("enum").and_then(|v| v.as_array());
        let enum_names = item_schema
            .get("enumNames")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut options = Vec::new();
        if let Some(arr) = one_of {
            for o in arr {
                let val = o
                    .get("const")
                    .cloned()
                    .or_else(|| o.get("enum").and_then(|e| e.as_array()).and_then(|a| a.first().cloned()))
                    .or_else(|| o.get("title").cloned())
                    .unwrap_or_else(|| json!(""));
                let label = o
                    .get("title")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| {
                        val.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| val.to_string())
                    });
                let desc = o
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                options.push(json!({
                    "value": val,
                    "label": label,
                    "description": desc
                }));
            }
        } else if let Some(arr) = enum_vals {
            for (i, v) in arr.iter().enumerate() {
                let label = enum_names
                    .get(i)
                    .and_then(|n| n.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| {
                        v.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| v.to_string())
                    });
                options.push(json!({
                    "value": v,
                    "label": label,
                    "description": ""
                }));
            }
        } else if ptype == "boolean" {
            options.push(json!({ "value": true, "label": "是", "description": "" }));
            options.push(json!({ "value": false, "label": "否", "description": "" }));
        }

        let prop_title = prop.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
        let prop_desc = prop.get("description").and_then(|v| v.as_str()).unwrap_or("").trim();
        let desc_low = prop_desc.to_lowercase();

        // Detect ACP companion "Other" optional free-form fields (e.g. `q1_other` with
        // title="Other", description="Optional free-form answer to: <parent question>")
        // so we fold them into the parent question's built-in "+ 其他" input instead of
        // rendering bogus extra required questions.
        if options.is_empty()
            && !is_array
            && (desc_low.starts_with("optional free-form answer to:")
                || (prop_title.eq_ignore_ascii_case("other") && desc_low.contains("optional")))
        {
            let target_q = prop_desc
                .split_once(':')
                .map(|(_, rest)| rest.trim().to_lowercase())
                .unwrap_or_default();
            let base_key = key
                .strip_suffix("_other")
                .or_else(|| key.strip_suffix("_custom"))
                .unwrap_or("")
                .to_string();
            companion_others.push((key.clone(), target_q, base_key));
            continue;
        }

        let question_text = if !prop_title.is_empty() {
            prop_title
        } else if !prop_desc.is_empty() {
            prop_desc
        } else {
            key.as_str()
        };
        let description = if !prop_title.is_empty() && !prop_desc.is_empty() && prop_desc != prop_title {
            prop_desc
        } else {
            ""
        };
        let input_type = if is_array {
            item_schema.get("type").and_then(|v| v.as_str()).unwrap_or("string")
        } else {
            ptype
        };
        let is_optional_hint = desc_low.starts_with("optional ")
            || desc_low.starts_with("optional:")
            || prop_desc.starts_with("可选");
        let is_required = if has_required_field {
            required_set.contains(key)
        } else {
            !is_optional_hint
        };
        questions.push(json!({
            "id": key,
            "question": question_text,
            "description": description,
            "multiSelect": is_array,
            "allowCustom": ptype != "boolean",
            "freeTextOnly": options.is_empty(),
            "inputType": input_type,
            "required": is_required,
            "options": options
        }));
    }

    // Attach each companion "Other" field to its matching parent question; if unmatched, keep as optional.
    for (other_key, target_q, base_key) in companion_others {
        let matched_idx = questions.iter().position(|q| {
            let qid = q.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let qtxt = q.get("question").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
            (!base_key.is_empty() && qid == base_key)
                || (!target_q.is_empty() && (qtxt == target_q || qtxt.starts_with(&target_q) || target_q.starts_with(&qtxt)))
        });
        if let Some(idx) = matched_idx {
            if let Some(obj) = questions[idx].as_object_mut() {
                obj.insert("otherFieldId".into(), json!(other_key));
                obj.insert("allowCustom".into(), json!(true));
            }
        } else {
            questions.push(json!({
                "id": other_key,
                "question": "其他补充说明",
                "description": "",
                "multiSelect": false,
                "allowCustom": true,
                "freeTextOnly": true,
                "inputType": "string",
                "required": false,
                "options": []
            }));
        }
    }
    Value::Array(questions)
}

pub fn map_answers_to_elicitation_content(questions: &Value, raw_answers: Option<&Value>) -> Value {
    let mut content = serde_json::Map::new();
    let Some(q_arr) = questions.as_array() else {
        return Value::Object(content);
    };
    let Some(ans_map) = raw_answers.and_then(|v| v.as_object()) else {
        return Value::Object(content);
    };
    for q in q_arr {
        let Some(qid) = q.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(ans) = ans_map.get(qid) else {
            continue;
        };
        if ans.is_null() {
            continue;
        }
        let multi = q.get("multiSelect").and_then(|v| v.as_bool()).unwrap_or(false);
        let free_only = q.get("freeTextOnly").and_then(|v| v.as_bool()).unwrap_or(false);
        let input_type = q.get("inputType").and_then(|v| v.as_str()).unwrap_or("string");
        let other_field_id = q.get("otherFieldId").and_then(|v| v.as_str()).unwrap_or("");
        let custom = ans
            .get("custom")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if multi {
            let mut list: Vec<Value> = ans
                .get("selected")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if !custom.is_empty() {
                if !other_field_id.is_empty() {
                    content.insert(other_field_id.to_string(), json!(custom));
                } else {
                    list.push(json!(custom));
                }
            }
            content.insert(qid.to_string(), Value::Array(list));
        } else if free_only {
            let text = if let Some(s) = ans.as_str() {
                s.to_string()
            } else if !custom.is_empty() {
                custom.to_string()
            } else {
                ans.get("value")
                    .map(|v| {
                        v.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| v.to_string())
                    })
                    .unwrap_or_default()
            };
            if (input_type == "number" || input_type == "integer") && !text.trim().is_empty() {
                if let Ok(n) = text.trim().parse::<f64>() {
                    if n.is_finite() {
                        let v = if input_type == "integer" {
                            json!(n.round() as i64)
                        } else {
                            json!(n)
                        };
                        content.insert(qid.to_string(), v);
                        continue;
                    }
                }
            }
            content.insert(qid.to_string(), json!(text));
        } else if !custom.is_empty() {
            if !other_field_id.is_empty() {
                content.insert(other_field_id.to_string(), json!(custom));
                if let Some(val) = ans.get("value").filter(|v| !v.is_null()) {
                    content.insert(qid.to_string(), val.clone());
                }
            } else {
                content.insert(qid.to_string(), json!(custom));
            }
        } else if let Some(val) = ans.get("value").filter(|v| !v.is_null()) {
            content.insert(qid.to_string(), val.clone());
        } else if let Some(first) = ans
            .get("selected")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first().cloned())
        {
            content.insert(qid.to_string(), first);
        }
    }
    Value::Object(content)
}

pub fn normalize_ui_attachments(attachments: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for att in attachments {
        let kind = att.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        if kind == "image" {
            let mime = att
                .get("mimeType")
                .and_then(|v| v.as_str())
                .unwrap_or("image/png");
            let name = att
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("image.png");
            let raw_str = att
                .get("dataUrl")
                .or_else(|| att.get("data"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !raw_str.is_empty() {
                let data_url = if raw_str.starts_with("data:") {
                    raw_str.to_string()
                } else {
                    format!("data:{mime};base64,{raw_str}")
                };
                out.push(json!({
                    "kind": "image",
                    "name": name,
                    "mimeType": mime,
                    "dataUrl": data_url
                }));
            }
        } else if kind == "file" {
            let path = att.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let name = att.get("name").and_then(|v| v.as_str()).unwrap_or(path);
            if !path.is_empty() {
                out.push(json!({
                    "kind": "file",
                    "name": name,
                    "path": path
                }));
            }
        }
    }
    out
}

pub fn resolve_epoch_mcp_binary() -> Option<String> {
    if let Ok(env_bin) = std::env::var("DEV_EPOCH_RUST_MCP_BIN") {
        if Path::new(&env_bin).exists() {
            return Some(env_bin);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join("epoch-mcp.exe");
            if sibling.exists() {
                return Some(sibling.to_string_lossy().to_string());
            }
            let sibling_unix = dir.join("epoch-mcp");
            if sibling_unix.exists() {
                return Some(sibling_unix.to_string_lossy().to_string());
            }
        }
        for anc in exe.ancestors().skip(1).take(5) {
            let cand = anc.join("rust").join("target").join("release").join("epoch-mcp.exe");
            if cand.exists() {
                return Some(cand.to_string_lossy().to_string());
            }
        }
    }
    let rel = PathBuf::from("rust/target/release/epoch-mcp.exe");
    if rel.exists() {
        return Some(rel.to_string_lossy().to_string());
    }
    None
}

#[derive(Clone)]
struct PendingInteraction {
    spec: Value,
    tx: Arc<Mutex<Option<oneshot::Sender<Value>>>>,
}

#[derive(Clone, Default)]
struct LiveAgySession {
    native_id: String,
    cwd: String,
    title: String,
    loaded: bool,
    transcript_hydrated: bool,
    orchestrator_enabled: bool,
    models: Option<Value>,
    modes: Option<Value>,
    config_options: Option<Value>,
    context_window: Option<Value>,
    current_turn_id: Option<String>,
    messages: Vec<Value>,
    turns: Vec<Value>,
    updated_at: i64,
    created_at: i64,
}

#[derive(Clone)]
pub struct QueuedPrompt {
    pub queue_id: String,
    pub prompt: String,
    pub attachments: Vec<Value>,
    pub resources: Vec<Value>,
}

/// Complete Pure-Rust Multi-Engine Session Runtime (ZERO Node.js subprocesses!).
#[derive(Clone)]
pub struct EpochRuntime {
    pub data_dir: PathBuf,
    pub store: SqliteStore,
    pub secrets: SecretsStore,
    pub events: ProviderEventBus,
    pub demo_mode: bool,

    // Bridge endpoint info for `epoch-mcp.exe` callbacks
    bridge_endpoint: Arc<Mutex<Option<(String, String)>>>,

    // Antigravity ACP child process & RPC state
    agy_bin: String,
    agy_app_data_dir: String,
    agy_next_id: Arc<AtomicU64>,
    agy_stdin: Arc<Mutex<Option<ChildStdin>>>,
    agy_child: Arc<Mutex<Option<Child>>>,
    agy_pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    agy_connected: Arc<Mutex<bool>>,
    agy_connecting: Arc<Mutex<bool>>,
    agy_default_meta: Arc<Mutex<Value>>,
    agy_sessions: Arc<Mutex<HashMap<String, LiveAgySession>>>,
    ignoring_replay: Arc<Mutex<HashSet<String>>>,
    loading_sessions: Arc<Mutex<HashSet<String>>>,
    mcp_tag_to_session: Arc<Mutex<HashMap<String, String>>>,

    // Live per-session state, queues & active abort handles
    session_states: Arc<Mutex<HashMap<String, String>>>,
    queued_prompts: Arc<Mutex<HashMap<String, Vec<QueuedPrompt>>>>,
    active_aborts: Arc<Mutex<HashMap<String, AbortHandle>>>,
    active_turn_done: Arc<Mutex<HashMap<String, watch::Receiver<bool>>>>,

    // Interactive approvals & questions (shared by ACP + MCP bridge)
    pending_approvals: Arc<Mutex<HashMap<String, PendingInteraction>>>,
    pending_questions: Arc<Mutex<HashMap<String, PendingInteraction>>>,

    http: reqwest::Client,
}

impl EpochRuntime {
    pub fn new(
        data_dir: PathBuf,
        store: SqliteStore,
        secrets: SecretsStore,
        events: ProviderEventBus,
        demo_mode: bool,
    ) -> Self {
        let agy_app_data_dir =
            std::env::var("DEV_EPOCH_AGY_APP_DATA_DIR").unwrap_or_else(|_| "antigravity-cli".into());
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .expect("reqwest client");

        let rt = Self {
            data_dir,
            store,
            secrets,
            events,
            demo_mode,
            bridge_endpoint: Arc::new(Mutex::new(None)),
            agy_bin: resolve_agy_binary(),
            agy_app_data_dir,
            agy_next_id: Arc::new(AtomicU64::new(1)),
            agy_stdin: Arc::new(Mutex::new(None)),
            agy_child: Arc::new(Mutex::new(None)),
            agy_pending: Arc::new(Mutex::new(HashMap::new())),
            agy_connected: Arc::new(Mutex::new(false)),
            agy_connecting: Arc::new(Mutex::new(false)),
            agy_default_meta: Arc::new(Mutex::new(json!({}))),
            agy_sessions: Arc::new(Mutex::new(HashMap::new())),
            ignoring_replay: Arc::new(Mutex::new(HashSet::new())),
            loading_sessions: Arc::new(Mutex::new(HashSet::new())),
            mcp_tag_to_session: Arc::new(Mutex::new(HashMap::new())),
            session_states: Arc::new(Mutex::new(HashMap::new())),
            queued_prompts: Arc::new(Mutex::new(HashMap::new())),
            active_aborts: Arc::new(Mutex::new(HashMap::new())),
            active_turn_done: Arc::new(Mutex::new(HashMap::new())),
            pending_approvals: Arc::new(Mutex::new(HashMap::new())),
            pending_questions: Arc::new(Mutex::new(HashMap::new())),
            http,
        };

        rt.hydrate_disk_catalog_sync();
        rt
    }

    pub async fn set_bridge_endpoint(&self, url: String, token: String) {
        *self.bridge_endpoint.lock().await = Some((url, token));
    }

    pub async fn resolve_session_by_tag(&self, tag: &str) -> String {
        self.mcp_tag_to_session
            .lock()
            .await
            .get(tag)
            .cloned()
            .unwrap_or_default()
    }

    pub async fn resolve_agy_reasoning_for_session(
        &self,
        session_id: &str,
        target_effort: &str,
    ) -> Option<(String, String)> {
        let (provider, _, native_id) = parse_session_key(session_id);
        if provider != "agy" {
            return None;
        }
        let live_co = self
            .agy_sessions
            .lock()
            .await
            .get(&native_id)
            .and_then(|r| r.config_options.clone());
        if let Some(hit) = resolve_agy_reasoning_option(live_co.as_ref(), target_effort) {
            return Some(hit);
        }
        let default_co = self
            .agy_default_meta
            .lock()
            .await
            .get("configOptions")
            .cloned();
        resolve_agy_reasoning_option(default_co.as_ref(), target_effort)
    }

    pub async fn invalidate_agy_loaded_for_mcp(&self, session_id: &str) {
        let (provider, _, native_id) = parse_session_key(session_id);
        if provider != "agy" || native_id.is_empty() {
            return;
        }
        let busy = self
            .session_states
            .lock()
            .await
            .get(session_id)
            .map(|s| matches!(s.as_str(), "running" | "waiting_approval" | "waiting_input"))
            .unwrap_or(false);
        if busy {
            return;
        }
        if let Some(rec) = self.agy_sessions.lock().await.get_mut(&native_id) {
            rec.loaded = false;
        }
    }

    pub async fn get_session_mode(&self, session_id: &str) -> String {
        let (provider, _, native_id) = parse_session_key(session_id);
        if provider != "agy" || native_id.is_empty() {
            return String::new();
        }
        let map = self.agy_sessions.lock().await;
        let Some(rec) = map.get(&native_id) else {
            return String::new();
        };
        if let Some(opts) = rec.config_options.as_ref().and_then(|v| v.as_array()) {
            for opt in opts {
                if opt.get("id").and_then(|v| v.as_str()) == Some("mode") {
                    if let Some(val) = opt
                        .get("currentValue")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                    {
                        return val.trim().to_string();
                    }
                }
            }
        }
        rec.modes
            .as_ref()
            .and_then(|m| m.get("currentModeId"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    }

    pub async fn finalize_interrupted_turn(&self, session_id: &str, status: &str, error: &str) -> String {
        let (provider, _, native_id) = parse_session_key(session_id);
        let mut partial_text = String::new();
        let mut ended_turn_id = String::new();
        if provider == "agy" && !native_id.is_empty() {
            let mut map = self.agy_sessions.lock().await;
            if let Some(rec) = map.get_mut(&native_id) {
                if let Some(tid) = rec.current_turn_id.take() {
                    ended_turn_id = tid;
                }
                for t in rec.turns.iter_mut().rev() {
                    let is_target = (!ended_turn_id.is_empty()
                        && t.get("id").and_then(|v| v.as_str()) == Some(ended_turn_id.as_str()))
                        || (ended_turn_id.is_empty()
                            && t.get("status").and_then(|v| v.as_str()) == Some("inProgress"));
                    if is_target {
                        if ended_turn_id.is_empty() {
                            ended_turn_id = t.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        }
                        t["status"] = json!(status);
                    }
                }
                if !ended_turn_id.is_empty() {
                    for m in rec.messages.iter_mut() {
                        if m.get("turnId").and_then(|v| v.as_str()) == Some(ended_turn_id.as_str()) {
                            m["turnStatus"] = json!(status);
                            m["canFork"] = json!(true);
                            if m.get("role").and_then(|v| v.as_str()) == Some("assistant") {
                                if let Some(txt) = m.get("text").and_then(|v| v.as_str()) {
                                    partial_text = txt.to_string();
                                }
                            }
                        }
                    }
                }
            }
        }
        self.set_session_state(session_id, "idle").await;
        if !ended_turn_id.is_empty() {
            self.events.emit(json!({
                "type": "chat.turn_end",
                "sessionId": session_id,
                "turnId": ended_turn_id,
                "status": status,
                "error": error
            }));
        }
        partial_text
    }

    pub async fn active_turn_id_for(&self, session_id: &str) -> String {
        let (provider, _, native_id) = parse_session_key(session_id);
        if provider == "agy" {
            let map = self.agy_sessions.lock().await;
            if let Some(rec) = map.get(&native_id) {
                if let Some(tid) = &rec.current_turn_id {
                    return tid.clone();
                }
                if let Some(last) = rec.turns.last().and_then(|t| t.get("id")).and_then(|v| v.as_str()) {
                    return last.to_string();
                }
            }
        } else if provider == "openai" || provider == "codex" {
            let sub = if provider == "openai" { "openai-sessions" } else { "codex-sessions" };
            let path = self.data_dir.join(sub).join(format!("{native_id}.json"));
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
                    if let Some(last) = doc
                        .get("turns")
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.last())
                        .and_then(|t| t.get("id"))
                        .and_then(|v| v.as_str())
                    {
                        return last.to_string();
                    }
                }
            }
        }
        String::new()
    }

    fn hydrate_disk_catalog_sync(&self) {
        // 1. Hydrate session-catalog.json (sessions + defaultMeta)
        let catalog_file = self.data_dir.join("session-catalog.json");
        if let Ok(raw) = fs::read_to_string(&catalog_file) {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                if let Some(dm) = parsed.get("defaultMeta").filter(|v| v.is_object()) {
                    if let Ok(mut guard) = self.agy_default_meta.try_lock() {
                        *guard = dm.clone();
                    }
                }
                let rows = parsed
                    .get("sessions")
                    .and_then(|v| v.as_array())
                    .or_else(|| parsed.as_array());
                if let Some(arr) = rows {
                    if let Ok(mut map) = self.agy_sessions.try_lock() {
                        for item in arr {
                            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
                            let (prov, _, native_id) = parse_session_key(id);
                            if prov != "agy" || native_id.is_empty() {
                                continue;
                            }
                            map.entry(native_id.clone()).or_insert_with(|| LiveAgySession {
                                native_id,
                                cwd: item.get("cwd").and_then(|v| v.as_str()).unwrap_or("").into(),
                                title: item.get("title").and_then(|v| v.as_str()).unwrap_or("未命名对话").into(),
                                created_at: parse_ts_ms(item.get("createdAt")).unwrap_or(0),
                                updated_at: parse_ts_ms(item.get("updatedAt")).unwrap_or(0),
                                ..Default::default()
                            });
                        }
                    }
                }
            }
        }

        // 2. Hydrate turn-usage.json (per-session contextWindow)
        let usage_file = self.data_dir.join("turn-usage.json");
        if let Ok(raw) = fs::read_to_string(&usage_file) {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                if let Some(meta_obj) = parsed.get("meta").and_then(|v| v.as_object()) {
                    if let Ok(mut map) = self.agy_sessions.try_lock() {
                        for (sid, mval) in meta_obj {
                            let (prov, _, native_id) = parse_session_key(sid);
                            if prov != "agy" || native_id.is_empty() {
                                continue;
                            }
                            if let Some(cw) = mval.get("contextWindow").filter(|v| v.is_object()) {
                                let entry = map.entry(native_id.clone()).or_insert_with(|| LiveAgySession {
                                    native_id,
                                    ..Default::default()
                                });
                                entry.context_window = Some(cw.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    fn persist_context_window(&self, session_id: &str, cw: &Value) {
        let usage_file = self.data_dir.join("turn-usage.json");
        let mut doc = fs::read_to_string(&usage_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .filter(|v| v.is_object())
            .unwrap_or_else(|| json!({ "sessions": {}, "meta": {} }));
        if doc.get("meta").and_then(|v| v.as_object()).is_none() {
            doc["meta"] = json!({});
        }
        if let Some(meta_map) = doc.get_mut("meta").and_then(|v| v.as_object_mut()) {
            let entry = meta_map.entry(session_id.to_string()).or_insert_with(|| json!({}));
            entry["contextWindow"] = cw.clone();
            entry["updatedAt"] = json!(now_ms());
        }
        let _ = fs::create_dir_all(&self.data_dir);
        let _ = fs::write(&usage_file, serde_json::to_string_pretty(&doc).unwrap_or_default());
    }

    fn persist_turn_usage(&self, session_id: &str, turn_index: usize, turn_id: &str, usage: &Value, model: &str) {
        let usage_file = self.data_dir.join("turn-usage.json");
        let mut doc = fs::read_to_string(&usage_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .filter(|v| v.is_object())
            .unwrap_or_else(|| json!({ "sessions": {}, "meta": {} }));
        if doc.get("sessions").and_then(|v| v.as_object()).is_none() {
            doc["sessions"] = json!({});
        }
        if let Some(sess_map) = doc.get_mut("sessions").and_then(|v| v.as_object_mut()) {
            let entry = sess_map
                .entry(session_id.to_string())
                .or_insert_with(|| json!({}));
            if entry.is_array() {
                if let Some(arr) = entry.as_array_mut() {
                    arr.push(json!({
                        "turnIndex": turn_index,
                        "turnId": turn_id,
                        "usage": usage,
                        "model": model,
                        "recordedAt": now_ms()
                    }));
                }
            } else if let Some(obj) = entry.as_object_mut() {
                obj.insert(
                    turn_id.to_string(),
                    json!({
                        "turnIndex": turn_index,
                        "turnId": turn_id,
                        "usage": usage,
                        "model": model,
                        "recordedAt": now_ms()
                    }),
                );
            }
        }
        let _ = fs::create_dir_all(&self.data_dir);
        let _ = fs::write(&usage_file, serde_json::to_string_pretty(&doc).unwrap_or_default());
    }

    fn hydrate_turn_usage_into_transcript(&self, session_id: &str, messages: &mut [Value], turns: &mut [Value]) {
        let usage_file = self.data_dir.join("turn-usage.json");
        let Ok(raw) = fs::read_to_string(&usage_file) else {
            return;
        };
        let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
            return;
        };
        let Some(sess_entry) = doc.get("sessions").and_then(|s| s.get(session_id)) else {
            return;
        };
        let mut by_tid: HashMap<String, (Value, String)> = HashMap::new();
        let mut by_idx: HashMap<usize, (Value, String)> = HashMap::new();
        let mut collect_item = |v: &Value| {
            let Some(u) = v.get("usage").and_then(normalize_usage) else {
                return;
            };
            let model = v.get("model").and_then(|m| m.as_str()).unwrap_or("").to_string();
            if let Some(tid) = v.get("turnId").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                by_tid.insert(tid.to_string(), (u.clone(), model.clone()));
            }
            if let Some(idx) = v.get("turnIndex").and_then(|x| x.as_u64()) {
                by_idx.insert(idx as usize, (u, model));
            }
        };
        if let Some(arr) = sess_entry.as_array() {
            for (i, item) in arr.iter().enumerate() {
                let mut cloned = item.clone();
                if cloned.get("turnIndex").is_none() {
                    cloned["turnIndex"] = json!(i);
                }
                collect_item(&cloned);
            }
        } else if let Some(obj) = sess_entry.as_object() {
            for (k, item) in obj {
                let mut cloned = item.clone();
                if cloned.get("turnId").is_none() {
                    cloned["turnId"] = json!(k);
                }
                if cloned.get("turnIndex").is_none() {
                    if let Ok(n) = k.parse::<usize>() {
                        cloned["turnIndex"] = json!(n);
                    }
                }
                collect_item(&cloned);
            }
        }
        if by_tid.is_empty() && by_idx.is_empty() {
            return;
        }
        for (i, t) in turns.iter_mut().enumerate() {
            let tid = t.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let hit = by_tid.get(&tid).or_else(|| by_idx.get(&i));
            if let Some((u, model)) = hit {
                t["usage"] = u.clone();
                if !model.is_empty() {
                    t["model"] = json!(model);
                }
                for m in messages.iter_mut() {
                    if m.get("role").and_then(|v| v.as_str()) == Some("assistant")
                        && m.get("turnId").and_then(|v| v.as_str()) == Some(tid.as_str())
                    {
                        m["usage"] = u.clone();
                        if !model.is_empty() {
                            m["model"] = json!(model);
                        }
                    }
                }
            }
        }
    }

    /// Non-blocking background Antigravity ACP warmup on startup.
    pub fn spawn_warm_start(&self) {
        if self.demo_mode {
            return;
        }
        let rt = self.clone();
        tokio::spawn(async move {
            if rt.connect_agy().await.is_ok() {
                let _ = rt.refresh_agy_list().await;
                // Warm-load the most recent session once so agy_default_meta (models/modes/configOptions) populates immediately
                let first_sid = {
                    let map = rt.agy_sessions.lock().await;
                    map.values()
                        .max_by_key(|r| r.updated_at)
                        .map(|r| (format!("agy:local:{}", r.native_id), r.cwd.clone()))
                };
                if let Some((sid, cwd)) = first_sid {
                    rt.spawn_warm_load_agy_session(sid, cwd);
                }
            }
        });
    }

    pub async fn pending_approvals_snapshot(&self) -> Vec<Value> {
        self.pending_approvals
            .lock()
            .await
            .values()
            .map(|p| p.spec.clone())
            .collect()
    }

    pub async fn pending_questions_snapshot(&self) -> Vec<Value> {
        self.pending_questions
            .lock()
            .await
            .values()
            .map(|p| p.spec.clone())
            .collect()
    }

    async fn set_session_state(&self, session_id: &str, state: &str) {
        self.session_states
            .lock()
            .await
            .insert(session_id.to_string(), state.to_string());
        self.events.emit(json!({
            "type": "session.status",
            "sessionId": session_id,
            "state": state,
            "checkedAt": now_ms()
        }));
    }

    pub async fn get_statuses(&self, ids: &[String]) -> Value {
        let states = self.session_states.lock().await;
        let now = now_ms();
        let mut map = serde_json::Map::new();
        for id in ids {
            let st = states.get(id).map(|s| s.as_str()).unwrap_or("idle");
            map.insert(id.clone(), json!({ "state": st, "checkedAt": now }));
        }
        json!({ "statuses": map })
    }

    pub async fn engine_status(&self) -> Vec<Value> {
        let agy_ok = *self.agy_connected.lock().await;
        let agy_connecting = *self.agy_connecting.lock().await;
        let mut default_meta = self.agy_default_meta.lock().await.clone();
        let mut agy_models = default_meta
            .get("models")
            .and_then(|m| m.get("availableModels"))
            .cloned()
            .unwrap_or_else(|| json!([]));
        let mut agy_cfg = default_meta
            .get("configOptions")
            .cloned()
            .unwrap_or_else(|| json!([]));
        if agy_models.as_array().map(|a| a.is_empty()).unwrap_or(true)
            || agy_cfg.as_array().map(|a| a.is_empty()).unwrap_or(true)
        {
            let map = self.agy_sessions.lock().await;
            for rec in map.values() {
                if agy_models.as_array().map(|a| a.is_empty()).unwrap_or(true) {
                    if let Some(m) = rec.models.as_ref().and_then(|v| v.get("availableModels")) {
                        if m.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
                            agy_models = m.clone();
                        }
                    }
                }
                if agy_cfg.as_array().map(|a| a.is_empty()).unwrap_or(true) {
                    if let Some(co) = &rec.config_options {
                        if co.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
                            agy_cfg = co.clone();
                            default_meta["configOptions"] = co.clone();
                        }
                    }
                }
                if !agy_models.as_array().map(|a| a.is_empty()).unwrap_or(true)
                    && !agy_cfg.as_array().map(|a| a.is_empty()).unwrap_or(true)
                {
                    break;
                }
            }
        }
        let pending_approvals = self.pending_approvals.lock().await.len();

        let store = self.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
        let prov_count = store
            .get("providers")
            .and_then(|v| v.as_object())
            .map(|m| m.len())
            .unwrap_or(0);
        let codex_probe = probe_codex_version().await;
        let codex_available = codex_probe.get("available").and_then(|v| v.as_bool()).unwrap_or(false);
        let codex_local = read_codex_local_models();

        vec![
            json!({
                "id": "agy",
                "engine": "agy",
                "name": "Antigravity (Gemini)",
                "connected": if self.demo_mode { true } else { agy_ok },
                "connecting": if self.demo_mode { false } else { agy_connecting },
                "online": if self.demo_mode { true } else { agy_ok },
                "status": if self.demo_mode || agy_ok { "ready" } else if agy_connecting { "connecting" } else { "offline" },
                "models": agy_models,
                "configOptions": agy_cfg,
                "pendingApprovals": pending_approvals,
                "runtime": "rust-acp"
            }),
            json!({
                "id": "openai",
                "engine": "openai",
                "name": "OpenAI / Anthropic 中转站",
                "connected": prov_count > 0,
                "connecting": false,
                "online": prov_count > 0,
                "status": if prov_count > 0 { "ready" } else { "unconfigured" },
                "providerCount": prov_count,
                "runtime": "rust-reqwest"
            }),
            json!({
                "id": "codex",
                "engine": "codex",
                "name": "Codex CLI",
                "available": codex_available,
                "connected": codex_available,
                "connecting": false,
                "online": codex_available,
                "version": codex_probe.get("version").cloned().unwrap_or(Value::Null),
                "executable": codex_probe.get("executable").cloned().unwrap_or_else(|| json!(resolve_codex_binary())),
                "defaultModel": codex_local.get("defaultModel").cloned().unwrap_or_else(|| json!("")),
                "defaultReasoningEffort": codex_local.get("defaultReasoningEffort").cloned().unwrap_or_else(|| json!("")),
                "models": codex_local.get("models").cloned().unwrap_or_else(|| json!([])),
                "status": if codex_available { "ready" } else { "offline" },
                "runtime": "rust-codex"
            }),
        ]
    }

    // =========================================================================
    // Antigravity ACP Connection & RPC
    // =========================================================================

    pub async fn connect_agy(&self) -> Result<Value, String> {
        if self.demo_mode {
            return Ok(json!({ "ok": true, "demo": true }));
        }
        {
            if *self.agy_connected.lock().await && self.agy_stdin.lock().await.is_some() {
                return Ok(json!({ "ok": true }));
            }
        }

        *self.agy_connecting.lock().await = true;
        self.events.emit(json!({
            "type": "engine.status",
            "engine": "agy",
            "connected": false,
            "connecting": true
        }));

        let mut cmd = Command::new(&self.agy_bin);
        cmd.arg("acp");
        if !self.agy_app_data_dir.is_empty() {
            cmd.args(["--app-data-dir", &self.agy_app_data_dir]);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                *self.agy_connecting.lock().await = false;
                self.events.emit(json!({
                    "type": "engine.status",
                    "engine": "agy",
                    "connected": false,
                    "connecting": false
                }));
                return Err(format!("无法启动 Antigravity CLI ({}): {e}", self.agy_bin));
            }
        };
        let stdin = child.stdin.take().ok_or("无法打开 agy stdin")?;
        let stdout = child.stdout.take().ok_or("无法打开 agy stdout")?;

        *self.agy_stdin.lock().await = Some(stdin);
        *self.agy_child.lock().await = Some(child);

        let rt_bg = self.clone();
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
                rt_bg.handle_agy_incoming(msg).await;
            }
            *rt_bg.agy_connected.lock().await = false;
            *rt_bg.agy_connecting.lock().await = false;
            *rt_bg.agy_stdin.lock().await = None;
            {
                let mut sess_map = rt_bg.agy_sessions.lock().await;
                for rec in sess_map.values_mut() {
                    rec.loaded = false;
                }
            }
            let mut map = rt_bg.agy_pending.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("Antigravity ACP 连接已断开".into()));
            }
            rt_bg.events.emit(json!({
                "type": "engine.status",
                "engine": "agy",
                "connected": false,
                "connecting": false
            }));
        });

        let init = match self
            .agy_request(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": { "readTextFile": false, "writeTextFile": false },
                        "terminal": false,
                        "elicitation": { "form": {} }
                    },
                    "clientInfo": { "name": "dev-epoch-workbench-rust", "version": "1.0.0" }
                }),
                Duration::from_secs(25),
            )
            .await
        {
            Ok(v) => v,
            Err(e) => {
                *self.agy_connecting.lock().await = false;
                *self.agy_connected.lock().await = false;
                self.events.emit(json!({
                    "type": "engine.status",
                    "engine": "agy",
                    "connected": false,
                    "connecting": false
                }));
                return Err(e);
            }
        };

        *self.agy_connecting.lock().await = false;
        *self.agy_connected.lock().await = true;
        self.events.emit(json!({
            "type": "engine.status",
            "engine": "agy",
            "connected": true,
            "connecting": false
        }));
        Ok(init)
    }

    pub async fn reconnect_agy(&self) -> Result<Value, String> {
        *self.agy_connected.lock().await = false;
        *self.agy_stdin.lock().await = None;
        if let Some(mut c) = self.agy_child.lock().await.take() {
            let _ = c.kill().await;
        }
        self.connect_agy().await?;
        let _ = self.refresh_agy_list().await;
        Ok(json!({ "ok": true }))
    }

    async fn agy_write_raw(&self, payload: &Value) -> Result<(), String> {
        let encoded = serde_json::to_string(payload).map_err(|e| e.to_string())?;
        let mut guard = self.agy_stdin.lock().await;
        let Some(stdin) = guard.as_mut() else {
            return Err("Antigravity ACP 未连接".into());
        };
        stdin
            .write_all(format!("{encoded}\n").as_bytes())
            .await
            .map_err(|e| format!("写入 ACP 失败: {e}"))?;
        let _ = stdin.flush().await;
        Ok(())
    }

    async fn agy_notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.agy_write_raw(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }))
        .await
    }

    pub async fn agy_request_unbounded(
        &self,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let id = self.agy_next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.agy_pending.lock().await.insert(id, tx);

        if let Err(e) = self
            .agy_write_raw(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params
            }))
            .await
        {
            self.agy_pending.lock().await.remove(&id);
            return Err(e);
        }

        match rx.await {
            Ok(res) => res,
            Err(_) => Err("ACP 通道已关闭".into()),
        }
    }

    pub async fn agy_request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = self.agy_next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.agy_pending.lock().await.insert(id, tx);

        if let Err(e) = self
            .agy_write_raw(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params
            }))
            .await
        {
            self.agy_pending.lock().await.remove(&id);
            return Err(e);
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("ACP 通道已关闭".into()),
            Err(_) => {
                self.agy_pending.lock().await.remove(&id);
                Err(format!("ACP 请求 {method} 超时 ({}s)", timeout.as_secs()))
            }
        }
    }

    async fn handle_agy_incoming(&self, msg: Value) {
        // 1. Response to an outbound request
        if let Some(id_val) = msg.get("id").and_then(|v| v.as_u64()) {
            if msg.get("method").is_none() {
                let tx = self.agy_pending.lock().await.remove(&id_val);
                if let Some(tx) = tx {
                    if let Some(err) = msg.get("error") {
                        let emsg = err
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("ACP error")
                            .to_string();
                        let _ = tx.send(Err(emsg));
                    } else {
                        let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(json!({}))));
                    }
                }
                return;
            }
        }

        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or(json!({}));

        // 2. Inbound JSON-RPC Request from agy acp (requires reply with matching id)
        if let Some(req_id) = msg.get("id").cloned() {
            let rt_clone = self.clone();
            let method_owned = method.to_string();
            tokio::spawn(async move {
                rt_clone
                    .handle_agy_server_request(req_id, &method_owned, params)
                    .await;
            });
            return;
        }

        // 3. Notification (`session/update`)
        if method == "session/update" {
            self.handle_agy_session_update(&params).await;
        }
    }

    async fn handle_agy_server_request(&self, rpc_id: Value, method: &str, params: Value) {
        match method {
            "session/request_permission" => {
                let native_id = params
                    .get("sessionId")
                    .or_else(|| params.get("session_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let session_id = format!("agy:local:{native_id}");
                let request_id = format!("apr-{}", new_uuid_like());
                let tool_call = params
                    .get("toolCall")
                    .or_else(|| params.get("tool_call"))
                    .cloned()
                    .unwrap_or(json!({}));
                let kind = tool_call
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("execute")
                    .to_string();
                let title = tool_call
                    .get("title")
                    .or_else(|| tool_call.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("工具权限请求")
                    .to_string();
                let detail = tool_call
                    .get("rawInput")
                    .or_else(|| tool_call.get("raw_input"))
                    .or_else(|| tool_call.get("args"))
                    .map(|v| {
                        if let Some(s) = v.as_str() {
                            s.to_string()
                        } else {
                            serde_json::to_string_pretty(v).unwrap_or_default()
                        }
                    })
                    .unwrap_or_default();
                let options = normalize_permission_options(params.get("options"));

                // Auto-approve (1) workbench's own readonly internal MCP tools (wait_delegation / list_specialists / epoch_read)
                // and (2) safe read-only tools/commands on delegated specialist child sessions!
                let raw_input_val = tool_call
                    .get("rawInput")
                    .or_else(|| tool_call.get("raw_input"))
                    .or_else(|| tool_call.get("args"));
                let mcp_tool_name = raw_input_val
                    .and_then(|v| v.get("ToolName").or_else(|| v.get("toolName")))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let mcp_server_name = raw_input_val
                    .and_then(|v| v.get("ServerName").or_else(|| v.get("serverName")))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let is_builtin_readonly_mcp = is_builtin_merge_mcp_server(mcp_server_name)
                    && matches!(
                        mcp_tool_name,
                        "wait_delegation" | "wait_delegations" | "list_specialists" | "epoch_read" | "update_acceptance_checklist"
                    );

                let store_snap = self.store.read_fresh_snapshot().ok();
                let is_specialist_session = store_snap
                    .as_ref()
                    .and_then(|st| {
                        st.get("sessions")
                            .and_then(|s| s.get(&session_id))
                            .and_then(|b| b.get("delegatedFrom"))
                            .and_then(|v| v.as_str())
                            .map(|s| !s.is_empty())
                    })
                    .unwrap_or(false);
                let auto_approve_wb_mcp = if is_workbench_mcp_server(mcp_server_name) && !is_specialist_session {
                    let wb_mode = store_snap
                        .as_ref()
                        .map(|st| {
                            let outer = resolve_outer_id_from_store(st, &session_id);
                            epoch_orch::assembly::resolve_effective_workbench_mcp_mode(st, &outer)
                        })
                        .unwrap_or_else(|| "auto".into());
                    should_auto_approve_workbench_mcp(&wb_mode, mcp_tool_name, raw_input_val)
                } else {
                    false
                };

                let live_mode = self.get_session_mode(&session_id).await;
                let effective_mode = if !live_mode.is_empty() {
                    live_mode
                } else {
                    store_snap
                        .as_ref()
                        .and_then(|st| {
                            st.get("sessionPrefs")
                                .and_then(|p| p.get(&session_id))
                                .and_then(|x| x.get("config"))
                                .and_then(|c| c.get("mode"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.trim().to_string())
                        })
                        .unwrap_or_default()
                };
                // Antigravity ACP always prompts for dynamically mounted external MCP tools even in Auto/yolo mode.
                // Honor the user's explicit full-auto mode for MCP calls so Auto sessions flow without interruptions.
                let auto_approve_mcp = is_full_auto_mode(&effective_mode)
                    && is_external_mcp_permission_call(mcp_server_name, mcp_tool_name);

                let cmd_text = raw_input_val
                    .and_then(|v| {
                        v.get("CommandLine")
                            .or_else(|| v.get("command"))
                            .or_else(|| v.get("cmd"))
                            .and_then(|s| s.as_str())
                    })
                    .unwrap_or(&title);
                let tool_name_or_kind = tool_call
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&kind);
                let safe_specialist_ro = is_specialist_session
                    && (epoch_orch::is_safe_readonly_agy_approval(&kind, cmd_text)
                        || epoch_orch::is_safe_readonly_agy_approval(tool_name_or_kind, cmd_text));

                if is_builtin_readonly_mcp || auto_approve_wb_mcp || auto_approve_mcp || safe_specialist_ro {
                    let allow_opt = options
                        .iter()
                        .find(|o| {
                            o.get("kind")
                                .and_then(|v| v.as_str())
                                .map(|k| k.starts_with("allow"))
                                .unwrap_or(false)
                        })
                        .and_then(|o| o.get("optionId").and_then(|v| v.as_str()))
                        .unwrap_or("allow_once");
                    let _ = self
                        .agy_write_raw(&json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {
                                "outcome": {
                                    "outcome": "selected",
                                    "optionId": allow_opt
                                }
                            }
                        }))
                        .await;
                    return;
                }

                let spec = json!({
                    "requestId": request_id,
                    "sessionId": session_id,
                    "kind": kind,
                    "title": title,
                    "detail": detail,
                    "toolCall": tool_call,
                    "options": options,
                    "createdAt": now_ms()
                });
                let (tx, rx) = oneshot::channel();
                self.pending_approvals.lock().await.insert(
                    request_id.clone(),
                    PendingInteraction {
                        spec: spec.clone(),
                        tx: Arc::new(Mutex::new(Some(tx))),
                    },
                );
                self.set_session_state(&session_id, "waiting_approval").await;
                self.events.emit(json!({
                    "type": "chat.approval_request",
                    "sessionId": session_id,
                    "approval": spec
                }));

                let decision = rx.await.unwrap_or(json!({ "cancelled": true }));
                self.pending_approvals.lock().await.remove(&request_id);
                self.events.emit(json!({
                    "type": "chat.approval_resolved",
                    "sessionId": session_id,
                    "requestId": request_id
                }));
                self.set_session_state(&session_id, "running").await;

                let outcome = if decision.get("cancelled").and_then(|v| v.as_bool()) == Some(true) {
                    json!({ "outcome": "cancelled" })
                } else {
                    let opt_id = decision
                        .get("optionId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("allow_once");
                    json!({ "outcome": "selected", "optionId": opt_id })
                };
                let _ = self
                    .agy_write_raw(&json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": { "outcome": outcome }
                    }))
                    .await;
            }
            "elicitation/create" => {
                let native_id = params
                    .get("sessionId")
                    .or_else(|| params.get("session_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let session_id = if native_id.is_empty() {
                    String::new()
                } else {
                    format!("agy:local:{native_id}")
                };
                let title = params
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("需要你的确认")
                    .to_string();
                let questions = elicitation_schema_to_questions(&params);
                match self
                    .ask_interactive_question(&session_id, &title, questions.clone())
                    .await
                {
                    Ok(ans) => {
                        let action = if ans.get("cancelled").and_then(|v| v.as_bool()) == Some(true) {
                            "cancel"
                        } else if ans.get("declined").and_then(|v| v.as_bool()) == Some(true) {
                            "decline"
                        } else {
                            "accept"
                        };
                        let result = if action == "accept" {
                            let content = map_answers_to_elicitation_content(
                                &questions,
                                ans.get("answers"),
                            );
                            json!({ "action": "accept", "content": content })
                        } else {
                            json!({ "action": action })
                        };
                        let _ = self
                            .agy_write_raw(&json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": result
                            }))
                            .await;
                    }
                    Err(_) => {
                        let _ = self
                            .agy_write_raw(&json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": { "action": "cancel" }
                            }))
                            .await;
                    }
                }
            }
            "fs/read_text_file" => {
                let p = params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                match fs::read_to_string(p) {
                    Ok(content) => {
                        let _ = self
                            .agy_write_raw(&json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": { "content": content }
                            }))
                            .await;
                    }
                    Err(e) => {
                        let _ = self
                            .agy_write_raw(&json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "error": { "code": -32000, "message": e.to_string() }
                            }))
                            .await;
                    }
                }
            }
            "fs/write_text_file" => {
                let p = params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let content = params.get("content").and_then(|v| v.as_str()).unwrap_or("");
                match fs::write(p, content) {
                    Ok(_) => {
                        let _ = self
                            .agy_write_raw(&json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": {}
                            }))
                            .await;
                    }
                    Err(e) => {
                        let _ = self
                            .agy_write_raw(&json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "error": { "code": -32000, "message": e.to_string() }
                            }))
                            .await;
                    }
                }
            }
            _ => {
                let _ = self
                    .agy_write_raw(&json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "error": { "code": -32601, "message": format!("Method not supported: {method}") }
                    }))
                    .await;
            }
        }
    }

    async fn handle_agy_session_update(&self, params: &Value) {
        let Some(native_id) = params
            .get("sessionId")
            .or_else(|| params.get("session_id"))
            .and_then(|v| v.as_str())
        else {
            return;
        };
        let session_id = format!("agy:local:{native_id}");
        let Some(update) = params.get("update") else {
            return;
        };
        let kind = update
            .get("sessionUpdate")
            .or_else(|| update.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let extract_text = || -> String {
            if let Some(s) = update.get("content").and_then(|v| v.as_str()) {
                return s.to_string();
            }
            if let Some(s) = update
                .get("content")
                .and_then(|c| c.get("text"))
                .and_then(|v| v.as_str())
            {
                return s.to_string();
            }
            update
                .get("text")
                .or_else(|| update.get("delta"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };

        let ignoring_replay = self.ignoring_replay.lock().await.contains(native_id);
        let mut sessions = self.agy_sessions.lock().await;
        let rec = sessions
            .entry(native_id.to_string())
            .or_insert_with(|| LiveAgySession {
                native_id: native_id.to_string(),
                created_at: now_ms(),
                updated_at: now_ms(),
                ..Default::default()
            });
        if !ignoring_replay {
            rec.updated_at = now_ms();
        }
        let turn_id = rec
            .current_turn_id
            .clone()
            .unwrap_or_else(|| format!("turn-{}", rec.turns.len() + 1));

        match kind {
            "agent_message_chunk" | "agent_thought_chunk" => {
                if ignoring_replay {
                    return;
                }
                let text = extract_text();
                if text.is_empty() {
                    return;
                }
                let channel = if kind == "agent_thought_chunk" {
                    "thinking"
                } else {
                    "text"
                };
                let at = now_iso();
                let item_id = format!("{turn_id}-assistant");
                if let Some(last) = rec.messages.last_mut().filter(|m| {
                    m.get("turnId").and_then(|v| v.as_str()) == Some(turn_id.as_str())
                        && m.get("role").and_then(|v| v.as_str()) == Some("assistant")
                }) {
                    if channel == "thinking" {
                        let prev = last.get("thinking").and_then(|v| v.as_str()).unwrap_or("");
                        last["thinking"] = json!(format!("{prev}{text}"));
                        if let Some(acts) = last.get_mut("activities").and_then(|v| v.as_array_mut()) {
                            if let Some(last_act) = acts.last_mut().filter(|a| a.get("kind").and_then(|v| v.as_str()) == Some("thought")) {
                                let pt = last_act.get("text").and_then(|v| v.as_str()).unwrap_or("");
                                last_act["text"] = json!(format!("{pt}{text}"));
                                last_act["endedAt"] = json!(at);
                            } else {
                                acts.push(json!({ "kind": "thought", "text": text, "startedAt": at, "endedAt": at }));
                            }
                        }
                    } else {
                        let prev = last.get("text").and_then(|v| v.as_str()).unwrap_or("");
                        last["text"] = json!(format!("{prev}{text}"));
                        if let Some(acts) = last.get_mut("activities").and_then(|v| v.as_array_mut()) {
                            if let Some(last_act) = acts.last_mut().filter(|a| a.get("kind").and_then(|v| v.as_str()) == Some("text")) {
                                let pt = last_act.get("text").and_then(|v| v.as_str()).unwrap_or("");
                                last_act["text"] = json!(format!("{pt}{text}"));
                                last_act["endedAt"] = json!(at);
                            } else {
                                acts.push(json!({ "kind": "text", "text": text, "startedAt": at, "endedAt": at }));
                            }
                        }
                    }
                } else {
                    let init_act_kind = if channel == "thinking" { "thought" } else { "text" };
                    let init_acts = vec![json!({ "kind": init_act_kind, "text": text, "startedAt": at, "endedAt": at })];
                    rec.messages.push(json!({
                        "seq": rec.messages.len() + 1,
                        "itemId": item_id,
                        "turnId": turn_id,
                        "turnStatus": "inProgress",
                        "role": "assistant",
                        "text": if channel == "text" { text.clone() } else { String::new() },
                        "thinking": if channel == "thinking" { text.clone() } else { String::new() },
                        "toolCalls": [],
                        "activities": init_acts,
                        "time": at,
                        "canFork": false
                    }));
                }
                self.events.emit(json!({
                    "type": "chat.delta",
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "itemId": item_id,
                    "role": "assistant",
                    "channel": channel,
                    "text": text
                }));
            }
            "tool_call" | "tool_call_update" => {
                if ignoring_replay {
                    return;
                }
                let call_id = update
                    .get("toolCallId")
                    .or_else(|| update.get("callId"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("tc")
                    .to_string();
                let title = update
                    .get("title")
                    .or_else(|| update.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool")
                    .to_string();
                let status = update
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("in_progress")
                    .to_string();
                let tc = json!({
                    "callId": call_id,
                    "name": title,
                    "title": title,
                    "status": status,
                    "input": update.get("rawInput").or_else(|| update.get("input")).cloned().unwrap_or(Value::Null),
                    "output": update.get("rawOutput").or_else(|| update.get("content")).cloned().unwrap_or(json!(""))
                });
                // Persist tool_call into current assistant message so reload retains it
                if let Some(last) = rec.messages.last_mut().filter(|m| {
                    m.get("turnId").and_then(|v| v.as_str()) == Some(turn_id.as_str())
                        && m.get("role").and_then(|v| v.as_str()) == Some("assistant")
                }) {
                    if let Some(list) = last.get_mut("toolCalls").and_then(|v| v.as_array_mut()) {
                        if let Some(existing) = list.iter_mut().find(|x| x.get("callId").and_then(|v| v.as_str()) == Some(call_id.as_str())) {
                            *existing = tc.clone();
                        } else {
                            list.push(tc.clone());
                            if let Some(acts) = last.get_mut("activities").and_then(|v| v.as_array_mut()) {
                                acts.push(json!({ "kind": "tool", "callId": call_id }));
                            }
                        }
                    }
                } else {
                    rec.messages.push(json!({
                        "seq": rec.messages.len() + 1,
                        "itemId": format!("{turn_id}-assistant"),
                        "turnId": turn_id,
                        "turnStatus": "inProgress",
                        "role": "assistant",
                        "text": "",
                        "thinking": "",
                        "toolCalls": [tc.clone()],
                        "activities": [{ "kind": "tool", "callId": call_id }],
                        "time": now_iso(),
                        "canFork": false
                    }));
                }
                self.events.emit(json!({
                    "type": "chat.tool_call",
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "toolCall": tc
                }));
            }
            "config_option_update" => {
                if let Some(co) = update.get("configOptions") {
                    rec.config_options = Some(co.clone());
                    drop(sessions);
                    // Only seed global default metadata if empty so one session's live mode (e.g. Auto)
                    // never overwrites the CLI default shown in Settings / New Chat.
                    let mut dm = self.agy_default_meta.lock().await;
                    let has_cfg = dm
                        .get("configOptions")
                        .and_then(|v| v.as_array())
                        .map(|a| !a.is_empty())
                        .unwrap_or(false);
                    if !has_cfg {
                        dm["configOptions"] = co.clone();
                    }
                    drop(dm);
                    self.events.emit(json!({
                        "type": "chat.meta",
                        "sessionId": session_id,
                        "configOptions": co
                    }));
                }
            }
            "current_mode_update" => {
                if let Some(mode_id) = update.get("currentModeId").or_else(|| update.get("modeId")).and_then(|v| v.as_str()) {
                    if let Some(modes) = rec.modes.as_mut() {
                        modes["currentModeId"] = json!(mode_id);
                    }
                    let modes_clone = rec.modes.clone();
                    drop(sessions);
                    if let Some(m) = modes_clone {
                        self.events.emit(json!({
                            "type": "chat.meta",
                            "sessionId": session_id,
                            "modes": m
                        }));
                    }
                }
            }
            "session_info_update" => {
                if let Some(t) = update.get("title").and_then(|v| v.as_str()) {
                    if !t.trim().is_empty() {
                        rec.title = t.trim().to_string();
                    }
                }
                self.events.emit(json!({
                    "type": "chat.meta",
                    "sessionId": session_id,
                    "title": rec.title,
                    "cwd": rec.cwd
                }));
            }
            "usage_update" => {
                let used = update.get("used").and_then(|v| v.as_u64()).unwrap_or(0);
                let size = update.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
                if size > 0 {
                    let cw = json!({ "used": used, "size": size });
                    rec.context_window = Some(cw.clone());
                    drop(sessions);
                    self.persist_context_window(&session_id, &cw);
                    self.events.emit(json!({
                        "type": "chat.meta",
                        "sessionId": session_id,
                        "contextWindow": cw
                    }));
                }
            }
            _ => {}
        }
    }

    fn resolve_session_external_mcp_ids(
        store: &Value,
        session_id: &str,
        outer_id: &str,
        doc: Option<&Value>,
    ) -> Vec<String> {
        let is_specialist = doc
            .and_then(|d| d.get("isSpecialistChild"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || store
                .get("sessions")
                .and_then(|s| s.get(session_id))
                .and_then(|b| b.get("delegatedFrom"))
                .and_then(|v| v.as_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false);
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        let mut push_list = |ids: Vec<String>| {
            for id in ids {
                let clean = id.trim().to_string();
                if !clean.is_empty() && seen.insert(clean.clone()) {
                    out.push(clean);
                }
            }
        };
        if let Some(d) = doc {
            if let Some(arr) = d.get("mcpServerIds").and_then(|v| v.as_array()) {
                push_list(arr.iter().filter_map(|x| x.as_str().map(String::from)).collect());
            }
        }
        if !is_specialist {
            let eff = resolve_effective_assembly(store, outer_id);
            push_list(eff.mcp_server_ids);
        }
        out
    }

    fn build_external_mcp_entries_acp(
        &self,
        external_mcp_ids: &[String],
        store: &Value,
    ) -> Vec<Value> {
        let mut out = Vec::new();
        let Some(servers_map) = store.get("mcpServers").and_then(|v| v.as_object()) else {
            return out;
        };
        let mut used_names: HashSet<String> = HashSet::new();
        used_names.insert("dev_epoch".into());
        used_names.insert("dev_epoch_workbench".into());
        for id in external_mcp_ids {
            let Some(srv) = servers_map.get(id) else {
                continue;
            };
            if srv.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
                continue;
            }
            let sname = srv.get("name").and_then(|v| v.as_str()).unwrap_or(id);
            let mut key = slugify_mcp_id(sname, id);
            if key.is_empty() || !used_names.insert(key.clone()) {
                let alt = slugify_mcp_id(id, id);
                if alt.is_empty() || !used_names.insert(alt.clone()) {
                    continue;
                }
                key = alt;
            }
            let transport = srv.get("transport").and_then(|v| v.as_str()).unwrap_or("stdio");
            if transport == "stdio" {
                let cmd = srv.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
                if cmd.is_empty() {
                    continue;
                }
                let args: Vec<Value> = srv
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| json!(s)))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut env_arr: Vec<Value> = Vec::new();
                let mut env_seen: HashSet<String> = HashSet::new();
                if let Some(env_keys) = srv.get("envKeys").and_then(|v| v.as_array()) {
                    for ek_val in env_keys {
                        if let Some(ek) = ek_val.as_str().filter(|s| !s.is_empty()) {
                            let val = self.secrets.get(&mcp_env_secret_key(id, ek));
                            if !val.is_empty() && env_seen.insert(ek.to_string()) {
                                env_arr.push(json!({ "name": ek, "value": val }));
                            }
                        }
                    }
                }
                if let Some(env_obj) = srv.get("env").and_then(|v| v.as_object()) {
                    for (ek, ev) in env_obj {
                        if let Some(vs) = ev.as_str() {
                            if !vs.is_empty() && env_seen.insert(ek.clone()) {
                                env_arr.push(json!({ "name": ek, "value": vs }));
                            }
                        }
                    }
                }
                out.push(json!({
                    "name": key,
                    "command": cmd,
                    "args": args,
                    "env": env_arr
                }));
            } else if let Some(url) = srv.get("url").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                out.push(json!({
                    "type": if transport == "sse" { "sse" } else { "http" },
                    "name": key,
                    "url": url.trim(),
                    "headers": []
                }));
            }
        }
        out
    }

    async fn build_mcp_servers_payload(
        &self,
        session_tag: &str,
        orchestrator_enabled: bool,
        external_mcp_ids: &[String],
        store: &Value,
        wb_mode: &str,
    ) -> Value {
        let mut servers: Vec<Value> = Vec::new();
        if let Some(mcp_bin) = resolve_epoch_mcp_binary() {
            let bridge_opt = self.bridge_endpoint.lock().await.clone();
            let mut env = vec![json!({
                "name": "DEV_EPOCH_WORKBENCH_HOME",
                "value": self.data_dir.to_string_lossy().to_string()
            })];
            if let Some((ref url, ref token)) = bridge_opt {
                env.push(json!({ "name": "DEV_EPOCH_BRIDGE_URL", "value": url }));
                env.push(json!({ "name": "DEV_EPOCH_BRIDGE_TOKEN", "value": token }));
                if !session_tag.is_empty() {
                    env.push(json!({ "name": "DEV_EPOCH_SESSION_TAG", "value": session_tag }));
                }
                if orchestrator_enabled {
                    env.push(json!({ "name": "DEV_EPOCH_ORCHESTRATOR", "value": "1" }));
                }
            }
            servers.push(json!({
                "name": "dev_epoch",
                "command": mcp_bin,
                "args": ["merge"],
                "env": env
            }));

            // Mount built-in workbench self-management MCP (`dev_epoch_workbench`) for primary sessions only
            if wb_mode != "off" {
                if let Some((url, token)) = bridge_opt {
                    let mut wb_env = vec![
                        json!({
                            "name": "DEV_EPOCH_WORKBENCH_HOME",
                            "value": self.data_dir.to_string_lossy().to_string()
                        }),
                        json!({ "name": "DEV_EPOCH_BRIDGE_URL", "value": url }),
                        json!({ "name": "DEV_EPOCH_BRIDGE_TOKEN", "value": token }),
                        json!({ "name": "DEV_EPOCH_WB_MODE", "value": wb_mode }),
                    ];
                    if !session_tag.is_empty() {
                        wb_env.push(json!({ "name": "DEV_EPOCH_SESSION_TAG", "value": session_tag }));
                    }
                    servers.push(json!({
                        "name": "dev_epoch_workbench",
                        "command": mcp_bin,
                        "args": ["workbench"],
                        "env": wb_env
                    }));
                }
            }
        }
        servers.extend(self.build_external_mcp_entries_acp(external_mcp_ids, store));
        Value::Array(servers)
    }

    pub async fn refresh_agy_list(&self) -> Result<(), String> {
        let res = self
            .agy_request("session/list", json!({}), Duration::from_secs(20))
            .await?;
        let arr = res
            .get("sessions")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut map = self.agy_sessions.lock().await;
        let mut disk_rows = Vec::new();
        for item in arr {
            let native_id = item
                .get("sessionId")
                .or_else(|| item.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if native_id.is_empty() {
                continue;
            }
            let cwd = item.get("cwd").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("未命名对话")
                .to_string();
            let parsed_updated = parse_ts_ms(item.get("updatedAt").or_else(|| item.get("updated_at")));
            let parsed_created = parse_ts_ms(item.get("createdAt").or_else(|| item.get("created_at")));

            let entry = map.entry(native_id.clone()).or_insert_with(|| LiveAgySession {
                native_id: native_id.clone(),
                ..Default::default()
            });
            let updated_at = parsed_updated.unwrap_or(entry.updated_at);
            let created_at = parsed_created.unwrap_or_else(|| if entry.created_at > 0 { entry.created_at } else { updated_at });
            if !cwd.is_empty() {
                entry.cwd = cwd.clone();
            }
            if entry.title.is_empty() || entry.title == "未命名对话" {
                entry.title = title.clone();
            }
            if updated_at > 0 {
                entry.updated_at = updated_at;
            }
            if created_at > 0 {
                entry.created_at = created_at;
            }

            disk_rows.push(json!({
                "id": format!("agy:local:{native_id}"),
                "cwd": entry.cwd,
                "title": entry.title,
                "createdAt": entry.created_at,
                "updatedAt": entry.updated_at
            }));
        }
        drop(map);
        let default_meta = self.agy_default_meta.lock().await.clone();
        let _ = fs::create_dir_all(&self.data_dir);
        let _ = fs::write(
            self.data_dir.join("session-catalog.json"),
            serde_json::to_string_pretty(&json!({
                "updatedAt": now_ms(),
                "sessions": disk_rows,
                "defaultMeta": default_meta
            }))
            .unwrap_or_default(),
        );
        Ok(())
    }

    // =========================================================================
    // Unified Catalog & Conversation Loading (agy + openai + codex)
    // =========================================================================

    fn read_disk_json_sessions(&self, sub_dir: &str, engine: &str) -> Vec<Value> {
        let dir = self.data_dir.join(sub_dir);
        let Ok(rd) = fs::read_dir(&dir) else {
            return vec![];
        };
        let mut out = Vec::new();
        for ent in rd.flatten() {
            if !ent.path().extension().map(|e| e == "json").unwrap_or(false) {
                continue;
            }
            let Ok(raw) = fs::read_to_string(ent.path()) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let native_id = val
                .get("nativeId")
                .and_then(|v| v.as_str())
                .map(String::from)
                .or_else(|| ent.path().file_stem().map(|s| s.to_string_lossy().to_string()))
                .unwrap_or_default();
            if native_id.is_empty() {
                continue;
            }
            let id = val
                .get("id")
                .and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| format!("{engine}:local:{native_id}"));
            out.push(json!({
                "id": id,
                "ref": { "provider": engine, "hostId": "local", "nativeId": native_id },
                "engine": engine,
                "providerId": val.get("providerId").cloned().unwrap_or_else(|| json!("")),
                "model": val.get("model").cloned().unwrap_or_else(|| json!("")),
                "cwd": val.get("cwd").cloned().unwrap_or_else(|| json!("")),
                "title": val.get("title").cloned().unwrap_or_else(|| json!("未命名对话")),
                "createdAt": val.get("createdAt").cloned().unwrap_or_else(|| json!(0)),
                "updatedAt": val.get("updatedAt").cloned().unwrap_or_else(|| json!(0)),
                "state": "idle",
                "persisted": true
            }));
        }
        out
    }

    pub async fn list_all_sessions(&self, fresh: bool) -> (Vec<Value>, Option<String>, bool) {
        let mut warning = None;
        let warming = !self.demo_mode && !*self.agy_connected.lock().await;
        if fresh && !self.demo_mode {
            if let Err(e) = self.connect_agy().await {
                warning = Some(format!("暂时无法连接 Antigravity CLI：{e}"));
            } else if let Err(e) = self.refresh_agy_list().await {
                warning = Some(format!("刷新会话列表失败：{e}"));
            }
        }

        let states = self.session_states.lock().await.clone();
        let mut by_id: HashMap<String, Value> = HashMap::new();

        // 1. Live / hydrated Antigravity sessions
        {
            let agy_map = self.agy_sessions.lock().await;
            for rec in agy_map.values() {
                let id = format!("agy:local:{}", rec.native_id);
                let st = states.get(&id).cloned().unwrap_or_else(|| "idle".into());
                by_id.insert(
                    id.clone(),
                    json!({
                        "id": id,
                        "ref": { "provider": "agy", "hostId": "local", "nativeId": rec.native_id },
                        "engine": "agy",
                        "cwd": rec.cwd,
                        "title": if rec.title.is_empty() { "未命名对话" } else { &rec.title },
                        "createdAt": rec.created_at,
                        "updatedAt": rec.updated_at,
                        "state": st,
                        "checkedAt": now_ms(),
                        "contextWindow": rec.context_window,
                        "persisted": true
                    }),
                );
            }
        }

        // 2. Fallback brain transcript scan when catalog is empty and not demo
        if by_id.is_empty() && !self.demo_mode {
            for s in scan_local_transcript_sessions(None) {
                let id = s.id.clone();
                if let Ok(mut val) = serde_json::to_value(s) {
                    if let Some(st) = states.get(&id) {
                        val["state"] = json!(st);
                    }
                    by_id.insert(id, val);
                }
            }
        }

        // 3. OpenAI & Codex persisted sessions
        for mut row in self.read_disk_json_sessions("openai-sessions", "openai") {
            let id = row["id"].as_str().unwrap_or("").to_string();
            if let Some(st) = states.get(&id) {
                row["state"] = json!(st);
            }
            by_id.insert(id, row);
        }
        for mut row in self.read_disk_json_sessions("codex-sessions", "codex") {
            let id = row["id"].as_str().unwrap_or("").to_string();
            if let Some(st) = states.get(&id) {
                row["state"] = json!(st);
            }
            by_id.insert(id, row);
        }

        let mut list: Vec<Value> = by_id.into_values().collect();
        list.sort_by(|a, b| {
            let bu = b.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
            let au = a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
            bu.cmp(&au)
        });
        (list, warning, warming)
    }

    /// Hydrate `transcript_full.jsonl` (with fallback to `transcript.jsonl`) into `self.agy_sessions[native_id]`.
    /// Tracks hydration via `transcript_hydrated` so early live deltas after a restart never hide history.
    async fn hydrate_agy_transcript_into_rec(&self, native_id: &str, fallback_cwd: &str, fallback_title: &str) {
        let already_hydrated = {
            let map = self.agy_sessions.lock().await;
            map.get(native_id).map(|r| r.transcript_hydrated).unwrap_or(false)
        };
        if already_hydrated {
            return;
        }
        let brain_root = default_brain_root();
        let (compact, full) = transcript_paths(native_id, &brain_root);
        let mut parsed_opt = None;
        for fp in [full, compact] {
            if !fp.exists() {
                continue;
            }
            let Ok(bytes) = fs::read(&fp) else {
                continue;
            };
            let raw = String::from_utf8_lossy(&bytes);
            let parsed = parse_transcript_lines(&raw);
            if !parsed.messages.is_empty() || !parsed.turns.is_empty() {
                parsed_opt = Some(parsed);
                break;
            }
        }
        let Some(parsed) = parsed_opt else {
            return;
        };
        let mut messages = serde_json::to_value(parsed.messages)
            .ok()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        let mut turns = serde_json::to_value(parsed.turns)
            .ok()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        if messages.is_empty() && turns.is_empty() {
            return;
        }
        let full_sid = format!("agy:local:{native_id}");
        self.hydrate_turn_usage_into_transcript(&full_sid, &mut messages, &mut turns);
        let mut map = self.agy_sessions.lock().await;
        let rec = map.entry(native_id.to_string()).or_insert_with(|| LiveAgySession {
            native_id: native_id.to_string(),
            cwd: fallback_cwd.to_string(),
            title: fallback_title.to_string(),
            ..Default::default()
        });
        if !rec.transcript_hydrated {
            if rec.messages.is_empty() {
                rec.messages = messages;
                rec.turns = turns;
            } else {
                // Live turn(s) arrived before hydration (e.g. right after server restart).
                // Prepend historical turns/messages before the first matching live user message to avoid duplicates.
                let norm = |s: &str| -> String {
                    s.split_whitespace().collect::<Vec<_>>().join(" ")
                };
                let first_live_user = rec
                    .messages
                    .iter()
                    .find(|m| m.get("role").and_then(|v| v.as_str()) == Some("user"))
                    .and_then(|m| m.get("text").and_then(|v| v.as_str()))
                    .map(norm)
                    .filter(|s| !s.is_empty());
                let cut_msg_idx = first_live_user.and_then(|needle| {
                    let last_hist_user = messages
                        .iter()
                        .rposition(|m| m.get("role").and_then(|v| v.as_str()) == Some("user"))?;
                    let last_text = messages[last_hist_user]
                        .get("text")
                        .and_then(|v| v.as_str())
                        .map(norm)?;
                    if last_text == needle {
                        Some(last_hist_user)
                    } else {
                        None
                    }
                });
                let hist_msgs = match cut_msg_idx {
                    Some(idx) => &messages[..idx],
                    None => &messages[..],
                };
                let keep_turn_ids: HashSet<String> = hist_msgs
                    .iter()
                    .filter_map(|m| m.get("turnId").and_then(|v| v.as_str()).map(String::from))
                    .collect();
                let mut merged_msgs = hist_msgs.to_vec();
                let existing_items: HashSet<String> = hist_msgs
                    .iter()
                    .filter_map(|m| m.get("itemId").and_then(|v| v.as_str()).map(String::from))
                    .collect();
                for m in &rec.messages {
                    let iid = m.get("itemId").and_then(|v| v.as_str()).unwrap_or("");
                    if iid.is_empty() || !existing_items.contains(iid) {
                        merged_msgs.push(m.clone());
                    }
                }
                for (i, m) in merged_msgs.iter_mut().enumerate() {
                    m["seq"] = json!(i + 1);
                }
                let mut merged_turns: Vec<Value> = turns
                    .into_iter()
                    .filter(|t| {
                        t.get("id")
                            .and_then(|v| v.as_str())
                            .map(|tid| keep_turn_ids.contains(tid))
                            .unwrap_or(false)
                    })
                    .collect();
                let existing_turns: HashSet<String> = merged_turns
                    .iter()
                    .filter_map(|t| t.get("id").and_then(|v| v.as_str()).map(String::from))
                    .collect();
                for t in &rec.turns {
                    let tid = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    if tid.is_empty() || !existing_turns.contains(tid) {
                        merged_turns.push(t.clone());
                    }
                }
                rec.messages = merged_msgs;
                rec.turns = merged_turns;
            }
            rec.transcript_hydrated = true;
        }
    }

    /// Background non-blocking `session/load` so composer immediately gets `models`, `modes`, `configOptions`.
    fn spawn_warm_load_agy_session(&self, session_id: String, fallback_cwd: String) {
        if self.demo_mode {
            return;
        }
        let rt = self.clone();
        tokio::spawn(async move {
            let (_, _, native_id) = parse_session_key(&session_id);
            if native_id.is_empty() {
                return;
            }
            {
                let map = rt.agy_sessions.lock().await;
                if map.get(&native_id).map(|r| r.loaded).unwrap_or(false) {
                    return;
                }
            }
            {
                let mut loading = rt.loading_sessions.lock().await;
                if !loading.insert(native_id.clone()) {
                    return;
                }
            }
            let _ = rt.ensure_agy_session_loaded(&session_id, &native_id, &fallback_cwd).await;
            rt.loading_sessions.lock().await.remove(&native_id);
        });
    }

    async fn ensure_agy_session_loaded(
        &self,
        session_id: &str,
        native_id: &str,
        fallback_cwd: &str,
    ) -> Result<(), String> {
        let already = {
            let map = self.agy_sessions.lock().await;
            map.get(native_id).map(|r| r.loaded).unwrap_or(false)
        };
        if already {
            return Ok(());
        }
        self.connect_agy().await?;
        self.hydrate_agy_transcript_into_rec(native_id, fallback_cwd, "").await;

        let store = self.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
        let outer_id = resolve_outer_id_from_store(&store, session_id);
        let binding = store
            .get("sessions")
            .and_then(|s| s.get(&outer_id).or_else(|| s.get(session_id)));
        let cwd = binding
            .and_then(|b| b.get("project"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                self.agy_sessions
                    .try_lock()
                    .ok()
                    .and_then(|m| m.get(native_id).map(|r| r.cwd.clone()))
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| fallback_cwd.to_string());
        let is_specialist_child = store
            .get("sessions")
            .and_then(|s| s.get(session_id))
            .and_then(|b| b.get("delegatedFrom"))
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        let eff_asm = resolve_effective_assembly(&store, &outer_id);
        let orch_on = !is_specialist_child && eff_asm.enabled;
        let ext_mcp_ids = Self::resolve_session_external_mcp_ids(&store, session_id, &outer_id, None);

        let wb_mode = if is_specialist_child {
            "off".to_string()
        } else {
            epoch_orch::assembly::resolve_effective_workbench_mcp_mode(&store, &outer_id)
        };
        let tag = new_uuid_like();
        self.mcp_tag_to_session.lock().await.insert(tag.clone(), session_id.to_string());
        let mcp_servers = self
            .build_mcp_servers_payload(&tag, orch_on, &ext_mcp_ids, &store, &wb_mode)
            .await;

        // Guard against ACP replaying historical chunks onto our already-hydrated transcript
        self.ignoring_replay.lock().await.insert(native_id.to_string());
        let loaded_res = self
            .agy_request(
                "session/load",
                json!({ "sessionId": native_id, "cwd": cwd, "mcpServers": mcp_servers }),
                Duration::from_secs(30),
            )
            .await;
        self.ignoring_replay.lock().await.remove(native_id);
        let loaded = loaded_res?;

        let mut models = loaded.get("models").cloned();
        let mut modes = loaded.get("modes").cloned();
        let mut config_options = loaded.get("configOptions").cloned();

        // Re-apply persisted sessionPrefs[session_id].config (e.g. Auto mode / model / reasoning)
        // to the live ACP session so ACP actually runs in the user's selected mode instead of default Ask mode!
        if let Some(cfg_map) = store
            .get("sessionPrefs")
            .and_then(|p| p.get(session_id))
            .and_then(|x| x.get("config"))
            .and_then(|v| v.as_object())
        {
            for (cfg_id, cfg_val) in cfg_map {
                let Some(val_str) = cfg_val.as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                if let Ok(set_res) = self
                    .agy_request(
                        "session/set_config_option",
                        json!({
                            "sessionId": native_id,
                            "configId": cfg_id,
                            "value": val_str
                        }),
                        Duration::from_secs(15),
                    )
                    .await
                {
                    if let Some(co) = set_res.get("configOptions") {
                        config_options = Some(co.clone());
                    }
                    if cfg_id == "model" {
                        if let Some(m) = models.as_mut().and_then(|v| v.as_object_mut()) {
                            m.insert("currentModelId".into(), json!(val_str));
                        }
                    } else if cfg_id == "mode" {
                        if let Some(md) = modes.as_mut().and_then(|v| v.as_object_mut()) {
                            md.insert("currentModeId".into(), json!(val_str));
                        }
                    }
                }
            }
        }

        let meta_newly_populated = {
            let mut dm = self.agy_default_meta.lock().await;
            let had_models = dm
                .get("models")
                .and_then(|m| m.get("availableModels"))
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            let had_cfg = dm
                .get("configOptions")
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            if !had_models {
                if let Some(m) = &models {
                    dm["models"] = m.clone();
                }
            }
            if dm.get("modes").is_none() {
                if let Some(md) = &modes {
                    dm["modes"] = md.clone();
                }
            }
            if !had_cfg {
                if let Some(co) = &config_options {
                    dm["configOptions"] = co.clone();
                }
            }
            let has_models = dm
                .get("models")
                .and_then(|m| m.get("availableModels"))
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            let has_cfg = dm
                .get("configOptions")
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            (!had_models && has_models) || (!had_cfg && has_cfg)
        };
        if meta_newly_populated {
            let dm_snap = self.agy_default_meta.lock().await.clone();
            let cat_path = self.data_dir.join("session-catalog.json");
            let mut cat_doc = fs::read_to_string(&cat_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .filter(|v| v.is_object())
                .unwrap_or_else(|| json!({ "sessions": [] }));
            cat_doc["defaultMeta"] = dm_snap;
            cat_doc["updatedAt"] = json!(now_ms());
            let _ = fs::create_dir_all(&self.data_dir);
            let _ = fs::write(&cat_path, serde_json::to_string_pretty(&cat_doc).unwrap_or_default());
            self.events.emit(json!({ "type": "catalog.updated", "reason": "agy-meta" }));
        }
        {
            let mut map = self.agy_sessions.lock().await;
            let rec = map.entry(native_id.to_string()).or_insert_with(|| LiveAgySession {
                native_id: native_id.to_string(),
                cwd: cwd.clone(),
                ..Default::default()
            });
            rec.loaded = true;
            rec.orchestrator_enabled = orch_on;
            if let Some(m) = &models {
                rec.models = Some(m.clone());
            }
            if let Some(md) = &modes {
                rec.modes = Some(md.clone());
            }
            if let Some(co) = &config_options {
                rec.config_options = Some(co.clone());
            }
        }
        self.events.emit(json!({
            "type": "chat.meta",
            "sessionId": session_id,
            "models": models,
            "modes": modes,
            "configOptions": config_options
        }));
        Ok(())
    }

    pub async fn get_conversation(&self, session_id: &str, fallback_cwd: &str, fallback_title: &str) -> Result<Value, String> {
        let (provider, _, native_id) = parse_session_key(session_id);
        let state = self
            .session_states
            .lock()
            .await
            .get(session_id)
            .cloned()
            .unwrap_or_else(|| "idle".into());
        let queued: Vec<Value> = self
            .queued_prompts
            .lock()
            .await
            .get(session_id)
            .map(|q| {
                q.iter()
                    .map(|item| {
                        json!({
                            "queueId": item.queue_id,
                            "prompt": item.prompt,
                            "attachmentCount": item.attachments.len()
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let pending_approvals: Vec<Value> = self
            .pending_approvals
            .lock()
            .await
            .values()
            .filter(|p| p.spec.get("sessionId").and_then(|v| v.as_str()) == Some(session_id))
            .map(|p| p.spec.clone())
            .collect();
        let pending_questions: Vec<Value> = self
            .pending_questions
            .lock()
            .await
            .values()
            .filter(|p| {
                let sid = p.spec.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                sid.is_empty() || sid == session_id
            })
            .map(|p| p.spec.clone())
            .collect();

        if provider == "openai" || provider == "codex" {
            let sub = if provider == "openai" {
                "openai-sessions"
            } else {
                "codex-sessions"
            };
            let path = self.data_dir.join(sub).join(format!("{native_id}.json"));
            let mut doc = if let Ok(raw) = fs::read_to_string(&path) {
                serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({}))
            } else {
                json!({
                    "id": session_id,
                    "nativeId": native_id,
                    "engine": provider,
                    "cwd": fallback_cwd,
                    "title": if fallback_title.is_empty() { "新对话" } else { fallback_title },
                    "messages": [],
                    "turns": []
                })
            };
            doc["id"] = json!(session_id);
            doc["state"] = json!(state);
            doc["engine"] = json!(provider);
            doc["queuedPrompts"] = json!(queued);
            doc["pendingApprovals"] = json!(pending_approvals);
            doc["pendingQuestions"] = json!(pending_questions);
            if provider == "openai" {
                let store = self.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
                let pid = doc.get("providerId").and_then(|v| v.as_str()).unwrap_or("");
                let cur_model = doc.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let cur_effort = doc.get("reasoningEffort").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if let Some(prov) = store.get("providers").and_then(|p| p.get(pid)) {
                    let api_fmt = normalize_api_format(prov.get("apiFormat").and_then(|v| v.as_str()).unwrap_or("openai"));
                    let mut seen_models = HashSet::new();
                    let mut prov_models: Vec<Value> = Vec::new();
                    let mut push_m = |m: &str| {
                        let clean = m.trim();
                        if !clean.is_empty() && seen_models.insert(clean.to_string()) {
                            prov_models.push(json!({ "value": clean, "name": clean }));
                        }
                    };
                    if let Some(def_m) = prov.get("defaultModel").and_then(|v| v.as_str()) {
                        push_m(def_m);
                    }
                    if let Some(arr) = prov.get("models").and_then(|v| v.as_array()) {
                        for m in arr {
                            if let Some(s) = m.as_str() {
                                push_m(s);
                            }
                        }
                    }
                    push_m(&cur_model);
                    let eff_model = if !cur_model.is_empty() {
                        cur_model
                    } else {
                        prov.get("defaultModel").and_then(|v| v.as_str()).unwrap_or("").to_string()
                    };
                    let mut effort_opts = vec![
                        json!({ "value": "", "name": "默认" }),
                        json!({ "value": "low", "name": "Low" }),
                        json!({ "value": "medium", "name": "Medium" }),
                        json!({ "value": "high", "name": "High" }),
                    ];
                    if api_fmt == "openai-responses" {
                        effort_opts.push(json!({ "value": "xhigh", "name": "Extra" }));
                    }
                    doc["models"] = json!({ "currentModelId": eff_model });
                    doc["configOptions"] = json!([
                        { "id": "model", "name": "模型", "category": "model", "type": "select", "currentValue": eff_model, "options": prov_models },
                        { "id": "reasoning_effort", "name": "思考强度", "category": "reasoning", "type": "select", "currentValue": cur_effort, "options": effort_opts }
                    ]);
                }
            } else if provider == "codex" {
                let codex_local = read_codex_local_models();
                let default_model = codex_local.get("defaultModel").and_then(|v| v.as_str()).unwrap_or("");
                let default_effort = codex_local.get("defaultReasoningEffort").and_then(|v| v.as_str()).unwrap_or("");
                let cur_model = doc
                    .get("model")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(default_model)
                    .to_string();
                let cur_effort = doc.get("reasoningEffort").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let mut seen_models = HashSet::new();
                let mut model_opts: Vec<Value> = Vec::new();
                let mut selected_levels: Vec<String> = Vec::new();
                if let Some(arr) = codex_local.get("models").and_then(|v| v.as_array()) {
                    for m in arr {
                        let id = m.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if id.is_empty() {
                            continue;
                        }
                        if id == cur_model {
                            selected_levels = m
                                .get("reasoningLevels")
                                .and_then(|v| v.as_array())
                                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                                .unwrap_or_default();
                        }
                        if seen_models.insert(id.to_string()) {
                            let label = m.get("name").and_then(|v| v.as_str()).unwrap_or(id);
                            model_opts.push(json!({ "value": id, "name": label }));
                        }
                    }
                }
                if !cur_model.is_empty() && seen_models.insert(cur_model.clone()) {
                    model_opts.insert(0, json!({ "value": cur_model, "name": cur_model }));
                }
                if selected_levels.is_empty() {
                    selected_levels = vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()];
                }
                let mut effort_opts = vec![json!({
                    "value": "",
                    "name": if default_effort.is_empty() { "默认".to_string() } else { format!("默认 ({default_effort})") }
                })];
                for lv in selected_levels {
                    effort_opts.push(json!({ "value": lv, "name": lv }));
                }
                doc["models"] = json!({ "currentModelId": cur_model });
                doc["configOptions"] = json!([
                    { "id": "model", "name": "模型", "category": "model", "type": "select", "currentValue": cur_model, "options": model_opts },
                    { "id": "reasoning_effort", "name": "思考强度", "category": "reasoning", "type": "select", "currentValue": cur_effort, "options": effort_opts }
                ]);
                if doc
                    .get("contextWindow")
                    .and_then(|v| v.get("used"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    == 0
                {
                    if let Some(tid) = doc.get("codexThreadId").and_then(|v| v.as_str()) {
                        if let Some(cw) = read_codex_rollout_context_window(tid) {
                            doc["contextWindow"] = cw;
                        }
                    }
                }
            }
            if doc.get("messages").is_none() {
                doc["messages"] = json!([]);
            }
            if doc.get("turns").is_none() {
                doc["turns"] = json!([]);
            }
            return Ok(doc);
        }

        // Antigravity session: hydrate transcript.jsonl directly into agy_sessions so subsequent sends never wipe history
        self.hydrate_agy_transcript_into_rec(&native_id, fallback_cwd, fallback_title).await;
        let live_opt = self.agy_sessions.lock().await.get(&native_id).cloned();
        let messages = live_opt
            .as_ref()
            .map(|r| r.messages.clone())
            .unwrap_or_default();
        let turns = live_opt
            .as_ref()
            .map(|r| r.turns.clone())
            .unwrap_or_default();

        // Trigger background session/load if not yet loaded so composer gets live models/modes/configOptions
        if !live_opt.as_ref().map(|r| r.loaded).unwrap_or(false) {
            let warm_cwd = live_opt
                .as_ref()
                .filter(|r| !r.cwd.is_empty())
                .map(|r| r.cwd.clone())
                .unwrap_or_else(|| fallback_cwd.to_string());
            self.spawn_warm_load_agy_session(session_id.to_string(), warm_cwd);
        }

        let default_meta = self.agy_default_meta.lock().await.clone();
        let cwd = live_opt
            .as_ref()
            .filter(|r| !r.cwd.is_empty())
            .map(|r| r.cwd.clone())
            .unwrap_or_else(|| fallback_cwd.to_string());
        let title = live_opt
            .as_ref()
            .filter(|r| !r.title.is_empty())
            .map(|r| r.title.clone())
            .unwrap_or_else(|| {
                if fallback_title.is_empty() {
                    "未命名对话".into()
                } else {
                    fallback_title.to_string()
                }
            });

        Ok(json!({
            "id": session_id,
            "engine": "agy",
            "title": title,
            "cwd": cwd,
            "state": state,
            "messages": messages,
            "turns": turns,
            "models": live_opt.as_ref().and_then(|r| r.models.clone()).or_else(|| default_meta.get("models").cloned()),
            "modes": live_opt.as_ref().and_then(|r| r.modes.clone()).or_else(|| default_meta.get("modes").cloned()),
            "configOptions": live_opt.as_ref().and_then(|r| r.config_options.clone()).or_else(|| default_meta.get("configOptions").cloned()),
            "contextWindow": live_opt.as_ref().and_then(|r| r.context_window.clone()),
            "pendingApprovals": pending_approvals,
            "pendingQuestions": pending_questions,
            "queuedPrompts": queued,
            "partial": false,
            "warning": Value::Null
        }))
    }

    // =========================================================================
    // Session Creation, Forking, Renaming, Deleting, Model Switching
    // =========================================================================

    pub async fn create_session(&self, opts: &Value) -> Result<String, String> {
        let engine = opts.get("engine").and_then(|v| v.as_str()).unwrap_or("agy");
        let cwd = opts.get("cwd").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let prompt = opts.get("prompt").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let title = opts.get("title").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let model = opts.get("model").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let provider_id = opts.get("providerId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let reasoning_effort = opts.get("reasoningEffort").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let orch_enabled = opts.get("orchestratorEnabled").and_then(|v| v.as_bool()).unwrap_or(false)
            || !opts.get("orchestratorId").and_then(|v| v.as_str()).unwrap_or("").is_empty();
        let attachments = opts.get("attachments").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let resources = opts.get("resources").and_then(|v| v.as_array()).cloned().unwrap_or_default();

        let effective_title = if !title.is_empty() {
            title
        } else if !prompt.trim().is_empty() {
            prompt.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(60).collect()
        } else {
            "新对话".into()
        };

        if engine == "openai" || engine == "codex" {
            let native_id = new_uuid_like();
            let session_id = format!("{engine}:local:{native_id}");
            let sub = if engine == "openai" { "openai-sessions" } else { "codex-sessions" };
            let dir = self.data_dir.join(sub);
            let _ = fs::create_dir_all(&dir);
            let now = now_ms();
            let doc = json!({
                "id": session_id,
                "nativeId": native_id,
                "engine": engine,
                "providerId": provider_id,
                "model": model,
                "reasoningEffort": reasoning_effort,
                "cwd": cwd,
                "title": effective_title,
                "orchestratorEnabled": orch_enabled,
                "orchestratorId": opts.get("orchestratorId").cloned().unwrap_or_else(|| json!("")),
                "systemPrompt": opts.get("systemPrompt").cloned().unwrap_or_else(|| json!("")),
                "mcpServerIds": opts.get("mcpServerIds").cloned().unwrap_or_else(|| json!([])),
                "allowWorkspaceRead": opts.get("allowWorkspaceRead").and_then(|v| v.as_bool()).unwrap_or(true),
                "sandboxReadonly": opts.get("sandboxReadonly").and_then(|v| v.as_bool()).unwrap_or(false),
                "isSpecialistChild": opts.get("isSpecialistChild").and_then(|v| v.as_bool()).unwrap_or(false),
                "allowedSpecialistIds": opts.get("allowedSpecialistIds").cloned().unwrap_or(Value::Null),
                "messages": [],
                "turns": [],
                "llmHistory": [],
                "createdAt": now,
                "updatedAt": now
            });
            fs::write(
                dir.join(format!("{native_id}.json")),
                serde_json::to_string_pretty(&doc).unwrap_or_default(),
            )
            .map_err(|e| format!("保存会话失败: {e}"))?;

            if !prompt.trim().is_empty() || !attachments.is_empty() {
                let _ = self
                    .send_prompt(&json!({
                        "sessionId": session_id,
                        "prompt": prompt,
                        "attachments": attachments,
                        "resources": resources
                    }))
                    .await;
            }
            return Ok(session_id);
        }

        // Antigravity (`agy`)
        if self.demo_mode {
            let native_id = new_uuid_like();
            let sid = format!("agy:local:{native_id}");
            self.agy_sessions.lock().await.insert(
                native_id.clone(),
                LiveAgySession {
                    native_id,
                    cwd,
                    title: effective_title,
                    loaded: true,
                    transcript_hydrated: true,
                    orchestrator_enabled: orch_enabled,
                    created_at: now_ms(),
                    updated_at: now_ms(),
                    ..Default::default()
                },
            );
            return Ok(sid);
        }

        self.connect_agy().await?;
        let store_snap = self.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
        let init_mcp_ids: Vec<String> = opts
            .get("mcpServerIds")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let init_wb_mode = opts
            .get("workbenchMcpMode")
            .and_then(|v| v.as_str())
            .map(|s| epoch_orch::assembly::normalize_workbench_mcp_mode(Some(s), "auto"))
            .unwrap_or_else(|| {
                if opts.get("isSpecialistChild").and_then(|v| v.as_bool()) == Some(true) {
                    "off".into()
                } else {
                    epoch_orch::assembly::resolve_effective_workbench_mcp_mode(&store_snap, "")
                }
            });
        let session_tag = new_uuid_like();
        let mcp_servers = self
            .build_mcp_servers_payload(&session_tag, orch_enabled, &init_mcp_ids, &store_snap, &init_wb_mode)
            .await;
        let res = self
            .agy_request(
                "session/new",
                json!({ "cwd": cwd, "mcpServers": mcp_servers }),
                Duration::from_secs(30),
            )
            .await?;
        let native_id = res
            .get("sessionId")
            .or_else(|| res.get("session_id"))
            .and_then(|v| v.as_str())
            .ok_or("Antigravity CLI 未返回会话标识")?
            .to_string();
        let sid = format!("agy:local:{native_id}");
        self.mcp_tag_to_session.lock().await.insert(session_tag, sid.clone());

        if let Some(m) = res.get("models") {
            self.agy_default_meta.lock().await["models"] = m.clone();
        }
        if let Some(md) = res.get("modes") {
            self.agy_default_meta.lock().await["modes"] = md.clone();
        }
        if let Some(co) = res.get("configOptions") {
            self.agy_default_meta.lock().await["configOptions"] = co.clone();
        }

        self.agy_sessions.lock().await.insert(
            native_id.clone(),
            LiveAgySession {
                native_id: native_id.clone(),
                cwd: cwd.clone(),
                title: effective_title,
                loaded: true,
                transcript_hydrated: true,
                orchestrator_enabled: orch_enabled,
                models: res.get("models").cloned(),
                modes: res.get("modes").cloned(),
                config_options: res.get("configOptions").cloned(),
                created_at: now_ms(),
                updated_at: now_ms(),
                ..Default::default()
            },
        );

        if !model.is_empty() {
            if let Err(e) = self
                .set_model(&json!({ "sessionId": sid, "configId": "model", "value": model }))
                .await
            {
                eprintln!("[epoch-create] failed to apply initial model '{model}' on {sid}: {e}");
            }
        }
        if !reasoning_effort.is_empty() {
            if let Err(e) = self
                .set_model(&json!({ "sessionId": sid, "configId": "reasoning_effort", "value": reasoning_effort }))
                .await
            {
                eprintln!("[epoch-create] failed to apply initial reasoning_effort '{reasoning_effort}' on {sid}: {e}");
            }
        }
        let mode_val = opts.get("mode").and_then(|v| v.as_str()).unwrap_or("").trim();
        if !mode_val.is_empty() {
            if let Err(e) = self
                .set_model(&json!({ "sessionId": sid, "configId": "mode", "value": mode_val }))
                .await
            {
                eprintln!("[epoch-create] failed to apply initial mode '{mode_val}' on {sid}: {e}");
            }
        }
        if !prompt.trim().is_empty() || !attachments.is_empty() || !resources.is_empty() {
            let _ = self
                .send_prompt(&json!({
                    "sessionId": sid,
                    "prompt": prompt,
                    "attachments": attachments,
                    "resources": resources
                }))
                .await;
        }
        Ok(sid)
    }

    pub async fn fork_agy_native(
        &self,
        parent_session_id: &str,
        title: &str,
        orch_enabled: bool,
        fallback_cwd: &str,
        external_mcp_ids: &[String],
        store: &Value,
    ) -> Result<String, String> {
        let (_, _, parent_native) = parse_session_key(parent_session_id);
        self.connect_agy().await?;
        let wb_mode = epoch_orch::assembly::resolve_effective_workbench_mcp_mode(
            store,
            &resolve_outer_id_from_store(store, parent_session_id),
        );
        let session_tag = new_uuid_like();
        let mcp_servers = self
            .build_mcp_servers_payload(&session_tag, orch_enabled, external_mcp_ids, store, &wb_mode)
            .await;
        let (parent_cwd, parent_models, parent_modes, parent_cfg, parent_ctx) = {
            let map = self.agy_sessions.lock().await;
            if let Some(r) = map.get(&parent_native) {
                (
                    r.cwd.clone(),
                    r.models.clone(),
                    r.modes.clone(),
                    r.config_options.clone(),
                    r.context_window.clone(),
                )
            } else {
                (String::new(), None, None, None, None)
            }
        };
        let cwd = if !parent_cwd.trim().is_empty() {
            parent_cwd
        } else {
            fallback_cwd.trim().to_string()
        };
        let res = self
            .agy_request(
                "session/fork",
                json!({ "sessionId": parent_native, "cwd": cwd, "mcpServers": mcp_servers }),
                Duration::from_secs(30),
            )
            .await?;
        let child_native = res
            .get("sessionId")
            .or_else(|| res.get("session_id"))
            .and_then(|v| v.as_str())
            .ok_or("Antigravity CLI session/fork 未返回子会话标识")?
            .to_string();
        let child_id = format!("agy:local:{child_native}");
        self.mcp_tag_to_session.lock().await.insert(session_tag, child_id.clone());
        let models = res.get("models").cloned().or(parent_models);
        let modes = res.get("modes").cloned().or(parent_modes);
        let config_options = res.get("configOptions").cloned().or(parent_cfg);
        self.agy_sessions.lock().await.insert(
            child_native,
            LiveAgySession {
                cwd,
                title: if title.trim().is_empty() { "分支对话".into() } else { title.trim().into() },
                loaded: true,
                transcript_hydrated: true,
                orchestrator_enabled: orch_enabled,
                models,
                modes,
                config_options,
                context_window: parent_ctx,
                created_at: now_ms(),
                updated_at: now_ms(),
                ..Default::default()
            },
        );
        Ok(child_id)
    }

    pub async fn rename_session(&self, session_id: &str, title: &str) -> Result<String, String> {
        let clean = title.trim().to_string();
        if clean.is_empty() {
            return Err("标题不能为空".into());
        }
        let (provider, _, native_id) = parse_session_key(session_id);
        if provider == "agy" {
            if let Some(rec) = self.agy_sessions.lock().await.get_mut(&native_id) {
                rec.title = clean.clone();
            }
        } else if provider == "openai" || provider == "codex" {
            let sub = if provider == "openai" { "openai-sessions" } else { "codex-sessions" };
            let path = self.data_dir.join(sub).join(format!("{native_id}.json"));
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(mut doc) = serde_json::from_str::<Value>(&raw) {
                    doc["title"] = json!(clean);
                    let _ = fs::write(&path, serde_json::to_string_pretty(&doc).unwrap_or_default());
                }
            }
        }
        Ok(clean)
    }

    pub async fn update_session_cwd(&self, session_id: &str, new_cwd: &str) -> bool {
        let clean = new_cwd.trim();
        if clean.is_empty() {
            return false;
        }
        let (provider, _, native_id) = parse_session_key(session_id);
        if provider == "openai" || provider == "codex" {
            let sub = if provider == "openai" { "openai-sessions" } else { "codex-sessions" };
            let path = self.data_dir.join(sub).join(format!("{native_id}.json"));
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(mut doc) = serde_json::from_str::<Value>(&raw) {
                    doc["cwd"] = json!(clean);
                    doc["updatedAt"] = json!(now_ms());
                    if fs::write(&path, serde_json::to_string_pretty(&doc).unwrap_or_default()).is_ok() {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub async fn delete_session(&self, session_id: &str) {
        let (provider, _, native_id) = parse_session_key(session_id);
        if provider == "agy" {
            self.agy_sessions.lock().await.remove(&native_id);
        } else if provider == "openai" || provider == "codex" {
            let sub = if provider == "openai" { "openai-sessions" } else { "codex-sessions" };
            let _ = fs::remove_file(self.data_dir.join(sub).join(format!("{native_id}.json")));
        }
    }

    pub async fn set_model(&self, body: &Value) -> Result<Value, String> {
        let session_id = body.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
        let config_id = body.get("configId").and_then(|v| v.as_str()).unwrap_or("model");
        let value = body.get("value").and_then(|v| v.as_str()).unwrap_or("");
        let (provider, _, native_id) = parse_session_key(session_id);

        if provider == "openai" || provider == "codex" {
            let sub = if provider == "openai" { "openai-sessions" } else { "codex-sessions" };
            let path = self.data_dir.join(sub).join(format!("{native_id}.json"));
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(mut doc) = serde_json::from_str::<Value>(&raw) {
                    if config_id == "model" {
                        doc["model"] = json!(value);
                    } else if config_id == "reasoning_effort" || config_id == "reasoningEffort" {
                        doc["reasoningEffort"] = json!(value);
                    }
                    let _ = fs::write(&path, serde_json::to_string_pretty(&doc).unwrap_or_default());
                }
            }
            if let Ok(updated_conv) = self.get_conversation(session_id, "", "").await {
                let out_models = updated_conv.get("models").cloned();
                let out_co = updated_conv.get("configOptions").cloned();
                self.events.emit(json!({
                    "type": "chat.meta",
                    "sessionId": session_id,
                    "models": out_models,
                    "configOptions": out_co
                }));
                return Ok(json!({
                    "ok": true,
                    "models": out_models,
                    "configOptions": out_co
                }));
            }
            return Ok(json!({ "ok": true }));
        }

        if self.demo_mode {
            return Ok(json!({ "ok": true }));
        }
        self.ensure_agy_session_loaded(session_id, &native_id, "").await?;
        let (effective_config_id, effective_value) = if config_id == "reasoning_effort"
            || config_id == "reasoningEffort"
        {
            if let Some((cid, cval)) = self.resolve_agy_reasoning_for_session(session_id, value).await {
                (cid, cval)
            } else {
                (config_id.to_string(), value.to_string())
            }
        } else {
            (config_id.to_string(), value.to_string())
        };
        let res = self
            .agy_request(
                "session/set_config_option",
                json!({
                    "sessionId": native_id,
                    "configId": effective_config_id,
                    "value": effective_value
                }),
                Duration::from_secs(15),
            )
            .await?;
        let (out_models, out_modes, out_co) = {
            let mut map = self.agy_sessions.lock().await;
            let rec = map.entry(native_id.clone()).or_insert_with(|| LiveAgySession {
                native_id: native_id.clone(),
                ..Default::default()
            });
            if let Some(co) = res.get("configOptions") {
                rec.config_options = Some(co.clone());
            }
            if effective_config_id == "model" && !effective_value.is_empty() {
                if let Some(m) = rec.models.as_mut().and_then(|v| v.as_object_mut()) {
                    m.insert("currentModelId".into(), json!(effective_value));
                }
            } else if effective_config_id == "mode" && !effective_value.is_empty() {
                if let Some(md) = rec.modes.as_mut().and_then(|v| v.as_object_mut()) {
                    md.insert("currentModeId".into(), json!(effective_value));
                }
            }
            (rec.models.clone(), rec.modes.clone(), rec.config_options.clone())
        };
        self.events.emit(json!({
            "type": "chat.meta",
            "sessionId": session_id,
            "models": out_models,
            "modes": out_modes,
            "configOptions": out_co
        }));
        Ok(json!({
            "ok": true,
            "resolvedConfigId": effective_config_id,
            "resolvedValue": effective_value,
            "models": out_models,
            "modes": out_modes,
            "configOptions": out_co
        }))
    }

    // =========================================================================
    // Streaming Chat Execution (agy / openai / codex) + Steering Queue
    // =========================================================================

    pub async fn send_prompt(&self, body: &Value) -> Result<Value, String> {
        let session_id = body
            .get("sessionId")
            .and_then(|v| v.as_str())
            .ok_or("缺少 sessionId")?
            .to_string();
        let prompt = body.get("prompt").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let steer_mode = body.get("steerMode").and_then(|v| v.as_str()).unwrap_or("");
        let attachments = body.get("attachments").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let resources = body.get("resources").and_then(|v| v.as_array()).cloned().unwrap_or_default();

        let is_running = self
            .session_states
            .lock()
            .await
            .get(&session_id)
            .map(|s| matches!(s.as_str(), "running" | "waiting_approval" | "waiting_input"))
            .unwrap_or(false);

        if is_running {
            if steer_mode == "interrupt" {
                let _ = self.interrupt(&session_id).await;
            } else {
                let qid = format!("q-{}", &new_uuid_like()[..8]);
                let mut qmap = self.queued_prompts.lock().await;
                let entry = qmap.entry(session_id.clone()).or_default();
                entry.push(QueuedPrompt {
                    queue_id: qid.clone(),
                    prompt: prompt.clone(),
                    attachments,
                    resources,
                });
                let snapshot: Vec<Value> = entry
                    .iter()
                    .map(|q| json!({ "queueId": q.queue_id, "prompt": q.prompt, "attachmentCount": q.attachments.len() }))
                    .collect();
                drop(qmap);
                self.events.emit(json!({
                    "type": "chat.queue_updated",
                    "sessionId": session_id,
                    "queuedPrompts": snapshot
                }));
                return Ok(json!({ "ok": true, "queued": true, "queueId": qid, "queuedPrompts": snapshot }));
            }
        }

        let (provider, _, _) = parse_session_key(&session_id);
        let turn_id = format!("turn-{}", &new_uuid_like()[..8]);
        let ui_att = normalize_ui_attachments(&attachments);
        let user_msg = json!({
            "seq": now_ms(),
            "itemId": format!("{turn_id}-user"),
            "turnId": turn_id,
            "turnStatus": "inProgress",
            "role": "user",
            "text": prompt,
            "attachments": ui_att,
            "time": now_iso(),
            "canFork": true
        });
        self.set_session_state(&session_id, "running").await;
        self.events.emit(json!({
            "type": "chat.turn_start",
            "sessionId": session_id,
            "turnId": turn_id,
            "userMessage": user_msg
        }));

        let rt = self.clone();
        let sid_clone = session_id.clone();
        let mut cur_turn_id = turn_id.clone();
        let mut cur_prompt = prompt;
        let mut cur_attachments = attachments;
        let mut cur_resources = resources;

        let (done_tx, done_rx) = watch::channel(false);
        self.active_turn_done
            .lock()
            .await
            .insert(session_id.clone(), done_rx);

        let handle = tokio::spawn(async move {
            loop {
                let outcome = match provider.as_str() {
                    "openai" => {
                        rt.run_openai_turn(
                            &sid_clone,
                            &cur_turn_id,
                            &cur_prompt,
                            &cur_attachments,
                            &cur_resources,
                        )
                        .await
                        .map(|(_, u)| u)
                    }
                    "codex" => {
                        rt.run_codex_turn(
                            &sid_clone,
                            &cur_turn_id,
                            &cur_prompt,
                            &cur_attachments,
                            &cur_resources,
                        )
                        .await
                        .map(|(_, u)| u)
                    }
                    _ => {
                        rt.run_agy_turn(
                            &sid_clone,
                            &cur_turn_id,
                            &cur_prompt,
                            &cur_attachments,
                            &cur_resources,
                        )
                        .await
                        .map(|(_, u)| u)
                    }
                };
                match outcome {
                    Ok(usage) => {
                        rt.set_session_state(&sid_clone, "idle").await;
                        rt.events.emit(json!({
                            "type": "chat.turn_end",
                            "sessionId": sid_clone,
                            "turnId": cur_turn_id,
                            "status": "completed",
                            "usage": usage
                        }));
                    }
                    Err(err) => {
                        rt.set_session_state(&sid_clone, "error").await;
                        rt.events.emit(json!({
                            "type": "chat.turn_end",
                            "sessionId": sid_clone,
                            "turnId": cur_turn_id,
                            "status": "failed",
                            "error": err
                        }));
                    }
                }
                // Drain next queued steering prompt cleanly inside the same task
                let next_q = {
                    let mut qmap = rt.queued_prompts.lock().await;
                    qmap.get_mut(&sid_clone).and_then(|v| {
                        if v.is_empty() { None } else { Some(v.remove(0)) }
                    })
                };
                let Some(q) = next_q else {
                    break;
                };
                let rem: Vec<Value> = rt
                    .queued_prompts
                    .lock()
                    .await
                    .get(&sid_clone)
                    .map(|v| {
                        v.iter()
                            .map(|i| {
                                json!({
                                    "queueId": i.queue_id,
                                    "prompt": i.prompt,
                                    "attachmentCount": i.attachments.len()
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                rt.events.emit(json!({
                    "type": "chat.queue_updated",
                    "sessionId": sid_clone,
                    "queuedPrompts": rem
                }));
                cur_turn_id = format!("turn-{}", &new_uuid_like()[..8]);
                cur_prompt = q.prompt;
                cur_attachments = q.attachments;
                cur_resources = q.resources;
                let next_ui_att = normalize_ui_attachments(&cur_attachments);
                let next_user_msg = json!({
                    "seq": now_ms(),
                    "itemId": format!("{cur_turn_id}-user"),
                    "turnId": cur_turn_id,
                    "turnStatus": "inProgress",
                    "role": "user",
                    "text": cur_prompt,
                    "attachments": next_ui_att,
                    "time": now_iso(),
                    "canFork": true
                });
                rt.set_session_state(&sid_clone, "running").await;
                rt.events.emit(json!({
                    "type": "chat.turn_start",
                    "sessionId": sid_clone,
                    "turnId": cur_turn_id,
                    "userMessage": next_user_msg
                }));
            }
            let _ = done_tx.send(true);
            rt.active_turn_done.lock().await.remove(&sid_clone);
            rt.active_aborts.lock().await.remove(&sid_clone);
        });
        self.active_aborts
            .lock()
            .await
            .insert(session_id.clone(), handle.abort_handle());

        Ok(json!({ "ok": true, "turnId": turn_id }))
    }

    /// Synchronously executes a single turn on any engine (`openai` / `codex` / `agy`)
    /// and returns `{ ok, status, turnId, text, usage }` for Orchestrator delegation.
    pub async fn send_prompt_and_wait(&self, body: &Value) -> Result<Value, String> {
        let session_id = body
            .get("sessionId")
            .and_then(|v| v.as_str())
            .ok_or("缺少 sessionId")?
            .to_string();
        let prompt = body.get("prompt").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let attachments = body
            .get("attachments")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let resources = body
            .get("resources")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let (provider, _, _) = parse_session_key(&session_id);
        let turn_id = format!("turn-{}", &new_uuid_like()[..8]);
        let ui_att = normalize_ui_attachments(&attachments);
        let user_msg = json!({
            "seq": now_ms(),
            "itemId": format!("{turn_id}-user"),
            "turnId": turn_id,
            "turnStatus": "inProgress",
            "role": "user",
            "text": prompt,
            "attachments": ui_att,
            "time": now_iso(),
            "canFork": true
        });
        self.set_session_state(&session_id, "running").await;
        self.events.emit(json!({
            "type": "chat.turn_start",
            "sessionId": session_id,
            "turnId": turn_id,
            "userMessage": user_msg
        }));

        let outcome = match provider.as_str() {
            "openai" => {
                self.run_openai_turn(&session_id, &turn_id, &prompt, &attachments, &resources)
                    .await
            }
            "codex" => {
                self.run_codex_turn(&session_id, &turn_id, &prompt, &attachments, &resources)
                    .await
            }
            _ => {
                self.run_agy_turn(&session_id, &turn_id, &prompt, &attachments, &resources)
                    .await
            }
        };

        match outcome {
            Ok((text, usage)) => {
                self.set_session_state(&session_id, "idle").await;
                self.events.emit(json!({
                    "type": "chat.turn_end",
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "status": "completed",
                    "usage": usage
                }));
                Ok(json!({
                    "ok": true,
                    "status": "completed",
                    "turnId": turn_id,
                    "text": text,
                    "usage": usage
                }))
            }
            Err(err) => {
                self.set_session_state(&session_id, "error").await;
                self.events.emit(json!({
                    "type": "chat.turn_end",
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "status": "failed",
                    "error": err
                }));
                Err(err)
            }
        }
    }

    async fn run_agy_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        prompt: &str,
        attachments: &[Value],
        resources: &[Value],
    ) -> Result<(String, Option<Value>), String> {
        let (_, _, native_id) = parse_session_key(session_id);
        if self.demo_mode {
            let reply = format!("（Pure Rust 离线演示模式）已收到你的消息：\n\n> {prompt}\n\n当前运行于纯 Rust Tauri v2 + SQLite WAL 单体架构，零 Node 子进程。");
            self.events.emit(json!({
                "type": "chat.delta",
                "sessionId": session_id,
                "turnId": turn_id,
                "itemId": format!("{turn_id}-assistant"),
                "role": "assistant",
                "channel": "text",
                "text": reply
            }));
            return Ok((reply, None));
        }

        self.ensure_agy_session_loaded(session_id, &native_id, "").await?;

        let mut ui_attachments: Vec<Value> = Vec::new();
        let mut blocks: Vec<Value> = Vec::new();
        let has_full_orch_resource = resources.iter().any(|r| {
            r.get("uri")
                .and_then(|v| v.as_str())
                .map(|u| u == "dev-epoch://orchestrator-hub-guide.md")
                .unwrap_or(false)
        });
        if !has_full_orch_resource {
            let store = self.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
            let is_specialist_child = store
                .get("sessions")
                .and_then(|s| s.get(session_id))
                .and_then(|b| b.get("delegatedFrom"))
                .and_then(|v| v.as_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false);
            if !is_specialist_child {
                let outer_id = resolve_outer_id_from_store(&store, session_id);
                let eff_assembly = resolve_effective_assembly(&store, &outer_id);
                let had_orch_history = store
                    .get("sessions")
                    .and_then(|s| s.get(&outer_id))
                    .and_then(|b| b.get("hadOrchestratorHistory"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if eff_assembly.enabled || had_orch_history || !eff_assembly.mcp_server_ids.is_empty() {
                    let anchor = build_assembly_compact_anchor(&eff_assembly);
                    blocks.push(json!({
                        "type": "resource",
                        "resource": {
                            "uri": "dev-epoch://assembly-state.md",
                            "mimeType": "text/markdown",
                            "text": format!("{anchor}\n<!-- /dev-epoch-context -->")
                        }
                    }));
                }
            }
        }
        for res in resources {
            if let (Some(uri), Some(text)) = (
                res.get("uri").and_then(|v| v.as_str()),
                res.get("text").and_then(|v| v.as_str()),
            ) {
                let wrapped_text = if uri.starts_with("dev-epoch://") && !text.contains("<!-- /dev-epoch-context -->") {
                    format!("{text}\n<!-- /dev-epoch-context -->")
                } else {
                    text.to_string()
                };
                blocks.push(json!({
                    "type": "resource",
                    "resource": {
                        "uri": uri,
                        "mimeType": res.get("mimeType").and_then(|v| v.as_str()).unwrap_or("text/markdown"),
                        "text": wrapped_text
                    }
                }));
            }
        }
        for att in attachments {
            let kind = att.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "image" {
                let mime = att.get("mimeType").and_then(|v| v.as_str()).unwrap_or("image/png");
                let name = att.get("name").and_then(|v| v.as_str()).unwrap_or("image.png");
                let raw_str = att.get("data").or_else(|| att.get("dataUrl")).and_then(|v| v.as_str()).unwrap_or("");
                if !raw_str.is_empty() {
                    let (b64, data_url) = if let Some((_, b)) = raw_str.split_once("base64,") {
                        (b.to_string(), raw_str.to_string())
                    } else {
                        (raw_str.to_string(), format!("data:{mime};base64,{raw_str}"))
                    };
                    blocks.push(json!({
                        "type": "image",
                        "mimeType": mime,
                        "data": b64
                    }));
                    ui_attachments.push(json!({
                        "kind": "image",
                        "name": name,
                        "mimeType": mime,
                        "dataUrl": data_url
                    }));
                }
            } else if kind == "file" {
                let path = att.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let name = att.get("name").and_then(|v| v.as_str()).unwrap_or(path);
                if !path.is_empty() {
                    ui_attachments.push(json!({
                        "kind": "file",
                        "name": name,
                        "path": path
                    }));
                    let cwd = self
                        .agy_sessions
                        .lock()
                        .await
                        .get(&native_id)
                        .map(|r| r.cwd.clone())
                        .unwrap_or_default();
                    let full_path = if Path::new(path).is_absolute() || cwd.is_empty() {
                        PathBuf::from(path)
                    } else {
                        Path::new(&cwd).join(path)
                    };
                    if let Ok(content) = fs::read_to_string(&full_path) {
                        let clipped: String = content.chars().take(64_000).collect();
                        blocks.push(json!({
                            "type": "resource",
                            "resource": {
                                "uri": format!("file:///{}", full_path.to_string_lossy().replace('\\', "/")),
                                "mimeType": "text/plain",
                                "text": clipped
                            }
                        }));
                    }
                }
            }
        }
        if !prompt.is_empty() {
            blocks.push(json!({ "type": "text", "text": prompt }));
        }

        {
            let mut map = self.agy_sessions.lock().await;
            let rec = map.entry(native_id.clone()).or_insert_with(|| LiveAgySession {
                native_id: native_id.clone(),
                ..Default::default()
            });
            rec.current_turn_id = Some(turn_id.to_string());
            rec.turns.push(json!({ "id": turn_id, "status": "inProgress", "startedAt": now_iso() }));
            let mut user_msg = json!({
                "seq": rec.messages.len() + 1,
                "itemId": format!("{turn_id}-user"),
                "turnId": turn_id,
                "turnStatus": "inProgress",
                "role": "user",
                "text": prompt,
                "time": now_iso(),
                "canFork": true
            });
            if !ui_attachments.is_empty() {
                user_msg["attachments"] = json!(ui_attachments);
            }
            rec.messages.push(user_msg);
        }

        let mut res = Err(String::new());
        for attempt in 0..16 {
            let attempt_res = self
                .agy_request_unbounded(
                    "session/prompt",
                    json!({ "sessionId": native_id, "prompt": blocks }),
                )
                .await;
            match attempt_res {
                Ok(v) => {
                    res = Ok(v);
                    break;
                }
                Err(e) => {
                    let low = e.to_lowercase();
                    if attempt < 15
                        && (low.contains("being cancelled") || low.contains("wait for it to finish"))
                    {
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        continue;
                    }
                    res = Err(e);
                    break;
                }
            }
        }

        let final_status = if res.is_ok() { "completed" } else { "failed" };
        let norm_usage = res
            .as_ref()
            .ok()
            .and_then(|v| v.get("usage"))
            .and_then(normalize_usage);
        let mut assistant_text = String::new();
        let mut used_model = String::new();
        let mut turn_idx_for_persist = 0usize;
        {
            let mut map = self.agy_sessions.lock().await;
            if let Some(rec) = map.get_mut(&native_id) {
                used_model = rec
                    .models
                    .as_ref()
                    .and_then(|m| m.get("currentModelId"))
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        rec.config_options.as_ref().and_then(|co| {
                            co.as_array().and_then(|arr| {
                                arr.iter()
                                    .find(|o| o.get("id").and_then(|v| v.as_str()) == Some("model"))
                                    .and_then(|o| o.get("currentValue").and_then(|v| v.as_str()))
                            })
                        })
                    })
                    .unwrap_or("")
                    .to_string();
                for (i, t) in rec.turns.iter_mut().enumerate() {
                    if t.get("id").and_then(|v| v.as_str()) == Some(turn_id) {
                        turn_idx_for_persist = i;
                        t["status"] = json!(final_status);
                        if let Some(u) = &norm_usage {
                            t["usage"] = u.clone();
                        }
                        if !used_model.is_empty() {
                            t["model"] = json!(used_model);
                        }
                    }
                }
                for m in &mut rec.messages {
                    if m.get("turnId").and_then(|v| v.as_str()) == Some(turn_id) {
                        m["turnStatus"] = json!(final_status);
                        m["canFork"] = json!(true);
                        if m.get("role").and_then(|v| v.as_str()) == Some("assistant") {
                            if let Some(txt) = m.get("text").and_then(|v| v.as_str()) {
                                assistant_text = txt.to_string();
                            }
                            if let Some(u) = &norm_usage {
                                m["usage"] = u.clone();
                            }
                            if !used_model.is_empty() {
                                m["model"] = json!(used_model);
                            }
                        }
                    }
                }
            }
        }
        if let Some(u) = &norm_usage {
            self.persist_turn_usage(session_id, turn_idx_for_persist, turn_id, u, &used_model);
        }
        let _ok_res = res?;
        Ok((assistant_text, norm_usage))
    }

    async fn execute_openai_tool(
        &self,
        session_id: &str,
        cwd: &str,
        name: &str,
        args: &Value,
        store: &Value,
        mcp_routing: &HashMap<String, (String, String)>,
    ) -> Result<String, String> {
        match name {
            "ws_list_files" => {
                let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(30).min(60) as usize;
                let res = list_workspace_files(cwd, q, limit);
                let paths: Vec<String> = res.files.into_iter().map(|f| f.path).collect();
                Ok(if paths.is_empty() {
                    "未匹配到文件".into()
                } else {
                    paths.join("\n")
                })
            }
            "ws_read_file" => {
                let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let (abs, clean_rel) = assert_inside_workspace(cwd, rel).map_err(|e| e.to_string())?;
                let raw = fs::read_to_string(&abs).map_err(|e| format!("读取 {clean_rel} 失败: {e}"))?;
                let lines: Vec<&str> = raw.lines().collect();
                let start = args.get("startLine").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as usize;
                let end = args
                    .get("endLine")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(lines.len())
                    .min(lines.len());
                if start > end {
                    return Ok(format!("{clean_rel}（共 {} 行，范围为空）", lines.len()));
                }
                let slice = lines[start - 1..end].join("\n");
                let clipped: String = slice.chars().take(48_000).collect();
                Ok(format!("// {clean_rel} (L{start}-L{end} / {})\n{clipped}", lines.len()))
            }
            "ws_search_text" => {
                let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                let filter = args.get("fileFilter").and_then(|v| v.as_str()).unwrap_or("");
                Ok(search_workspace_text(cwd, q, filter, 60))
            }
            "ask_user_question" => {
                let title = args.get("title").and_then(|v| v.as_str()).unwrap_or("请选择");
                let questions = args.get("questions").cloned().unwrap_or_else(|| json!([]));
                let ans = self.ask_interactive_question(session_id, title, questions).await?;
                Ok(serde_json::to_string_pretty(&ans).unwrap_or_default())
            }
            "list_specialists" | "delegate_task" | "wait_delegation" | "wait_delegations" | "update_acceptance_checklist" => {
                let (bridge_url, bridge_token) = self
                    .bridge_endpoint
                    .lock()
                    .await
                    .clone()
                    .ok_or("本地编排桥接尚未初始化")?;
                let endpoint = match name {
                    "list_specialists" => "/api/internal/list-specialists",
                    "delegate_task" => "/api/internal/delegate-task",
                    "update_acceptance_checklist" => "/api/internal/acceptance-checklist",
                    _ => "/api/internal/wait-delegation",
                };
                let mut payload = args.clone();
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("callerSessionId".into(), json!(session_id));
                }
                let resp = self
                    .http
                    .post(format!("{bridge_url}{endpoint}"))
                    .header("x-epoch-token", bridge_token)
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("调用编排工具 {name} 失败: {e}"))?;
                let status = resp.status();
                let body_text = resp.text().await.unwrap_or_default();
                if !status.is_success() {
                    return Err(format!("编排工具 {name} 返回 HTTP {}：{body_text}", status.as_u16()));
                }
                Ok(body_text)
            }
            _ => {
                if let Some((server_id, raw_tool)) = mcp_routing.get(name) {
                    let cfg = store
                        .get("mcpServers")
                        .and_then(|m| m.get(server_id))
                        .ok_or_else(|| format!("MCP 服务 {server_id} 不存在"))?;
                    return call_stdio_mcp_tool(cfg, &self.secrets, raw_tool, args.clone()).await;
                }
                Err(format!("未知工具：{name}"))
            }
        }
    }

    async fn run_openai_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        prompt: &str,
        attachments: &[Value],
        resources: &[Value],
    ) -> Result<(String, Option<Value>), String> {
        let (_, _, native_id) = parse_session_key(session_id);
        let sess_path = self.data_dir.join("openai-sessions").join(format!("{native_id}.json"));
        let mut doc: Value = fs::read_to_string(&sess_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_else(|| json!({ "id": session_id, "nativeId": native_id, "messages": [], "turns": [], "llmHistory": [] }));

        let store = self.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
        let provider_id = doc.get("providerId").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let prov = if !provider_id.is_empty() {
            store.get("providers").and_then(|p| p.get(&provider_id)).cloned()
        } else {
            store.get("providers").and_then(|p| p.as_object()).and_then(|m| m.values().next().cloned())
        }
        .ok_or("未找到对应的模型供应商配置")?;

        let api_format = normalize_api_format(prov.get("apiFormat").and_then(|v| v.as_str()).unwrap_or("openai"));
        let base_url = resolve_api_base_url(prov.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""), api_format);
        let pid = prov.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let api_key = self.secrets.get(&provider_secret_key(pid));
        let custom_headers = prov.get("customHeaders").map(normalize_custom_headers).unwrap_or_default();
        let model = doc
            .get("model")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| prov.get("defaultModel").and_then(|v| v.as_str()))
            .unwrap_or("deepseek-chat")
            .to_string();
        let reasoning_effort = doc
            .get("reasoningEffort")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let cwd = doc.get("cwd").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let is_specialist = doc.get("isSpecialistChild").and_then(|v| v.as_bool()).unwrap_or(false);
        let allow_ws_read = doc.get("allowWorkspaceRead").and_then(|v| v.as_bool()).unwrap_or(true);
        let outer_id = resolve_outer_id_from_store(&store, session_id);
        let eff_assembly = resolve_effective_assembly(&store, &outer_id);
        let orch_enabled = !is_specialist && eff_assembly.enabled;

        // Build system prompt (specialist prompt + active project rules + orchestrator hub guide)
        let mut sys_parts: Vec<String> = Vec::new();
        if let Some(sp) = doc.get("systemPrompt").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            sys_parts.push(sp.trim().to_string());
        }
        if !cwd.is_empty() && !is_specialist {
            let active = resolve_project_active_rules(&store, &cwd);
            if let Some(rules) = active.get("rules").and_then(|v| v.as_array()) {
                if !rules.is_empty() {
                    let mut block = String::from("# 项目生效规则（必须严格遵守）\n");
                    for r in rules {
                        let t = r.get("title").and_then(|v| v.as_str()).unwrap_or("");
                        let c = r.get("content").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if !c.is_empty() {
                            block.push_str(&format!("\n## {t}\n{c}\n"));
                        }
                    }
                    sys_parts.push(block);
                }
            }
        }
        if orch_enabled {
            doc["hadOrchestratorHistory"] = json!(true);
            sys_parts.push(build_assembly_hub_guide(&eff_assembly));
        } else if !is_specialist
            && (doc.get("hadOrchestratorHistory").and_then(|v| v.as_bool()).unwrap_or(false)
                || !eff_assembly.mcp_server_ids.is_empty())
        {
            sys_parts.push(build_assembly_compact_anchor(&eff_assembly));
        }
        if sys_parts.is_empty() {
            sys_parts.push("你是开发迭代工作台中的工程助手，请用简洁、准确的中文回答技术问题。".into());
        }
        let system_text = sys_parts.join("\n\n");

        // Assemble user content (attachments + resources + prompt)
        let ui_attachments = normalize_ui_attachments(attachments);
        let mut context_chunks: Vec<String> = Vec::new();
        for att in attachments {
            if att.get("kind").and_then(|v| v.as_str()) == Some("file") {
                if let Some(path) = att.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    let full_path = if Path::new(path).is_absolute() || cwd.is_empty() {
                        PathBuf::from(path)
                    } else {
                        Path::new(&cwd).join(path)
                    };
                    if let Ok(content) = fs::read_to_string(&full_path) {
                        let clipped: String = content.chars().take(48_000).collect();
                        context_chunks.push(format!("--- 工作区文件：{path} ---\n{clipped}"));
                    }
                }
            }
        }
        for res in resources {
            if let Some(text) = res.get("text").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let name = res.get("name").and_then(|v| v.as_str()).unwrap_or("context");
                context_chunks.push(format!("--- 上下文：{name} ---\n{text}"));
            }
        }
        let combined_prompt = if context_chunks.is_empty() {
            prompt.to_string()
        } else {
            format!("{}\n\n{}", context_chunks.join("\n\n"), prompt).trim().to_string()
        };
        let image_urls: Vec<String> = ui_attachments
            .iter()
            .filter(|a| a.get("kind").and_then(|v| v.as_str()) == Some("image"))
            .filter_map(|a| a.get("dataUrl").and_then(|v| v.as_str()).map(String::from))
            .collect();
        let llm_user_content = if image_urls.is_empty() {
            json!(combined_prompt)
        } else {
            let mut parts: Vec<Value> = image_urls
                .iter()
                .map(|u| json!({ "type": "image_url", "image_url": { "url": u } }))
                .collect();
            parts.push(json!({
                "type": "text",
                "text": if combined_prompt.is_empty() { "请分析这些图片。" } else { &combined_prompt }
            }));
            json!(parts)
        };

        // Assemble tools (readonly workspace + hub orchestrator + ask_user_question + external MCP)
        let mut tool_defs: Vec<Value> = Vec::new();
        if allow_ws_read && !cwd.is_empty() {
            tool_defs.extend(readonly_workspace_tools());
        }
        if orch_enabled {
            tool_defs.extend(hub_orchestrator_tools());
        }
        if !is_specialist {
            tool_defs.push(ask_question_tool());
        }
        let mcp_server_ids = Self::resolve_session_external_mcp_ids(&store, session_id, &outer_id, Some(&doc));
        let (mcp_tools, mcp_routing) = if !mcp_server_ids.is_empty() && api_format != "workbuddy" {
            list_mcp_tools_for_agent(&mcp_server_ids, &store, &self.secrets).await
        } else {
            (vec![], HashMap::new())
        };
        tool_defs.extend(mcp_tools);

        // Append user message to history
        let mut history = doc
            .get("llmHistory")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        history.push(json!({ "role": "user", "content": llm_user_content }));

        let item_id = format!("{turn_id}-assistant");
        let reasoning_kind = if api_format == "openai-responses" { "summary" } else { "thinking" };
        let mut acc_text = String::new();
        let mut acc_thinking = String::new();
        let mut all_tool_calls: Vec<Value> = Vec::new();
        let mut all_activities: Vec<Value> = Vec::new();
        let mut total_usage: Option<Value> = None;
        let mut use_stream_options = true;
        let mut use_reasoning_param = true;
        let mut allow_anthropic_thinking = true;

        // Immediately persist the user message + in-progress assistant placeholder so opening
        // a running OpenAI / WorkBuddy specialist conversation shows live progress right away!
        let mut live_messages = doc.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let mut live_turns = doc.get("turns").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let seq_base = live_messages.len();
        let mut init_user = json!({
            "seq": seq_base + 1,
            "itemId": format!("{turn_id}-user"),
            "turnId": turn_id,
            "turnStatus": "inProgress",
            "role": "user",
            "text": prompt,
            "time": now_iso(),
            "canFork": false
        });
        if !ui_attachments.is_empty() {
            init_user["attachments"] = json!(ui_attachments);
        }
        let user_msg_idx = live_messages.len();
        live_messages.push(init_user);
        let asst_msg_idx = live_messages.len();
        live_messages.push(json!({
            "seq": seq_base + 2,
            "itemId": item_id,
            "turnId": turn_id,
            "turnStatus": "inProgress",
            "role": "assistant",
            "text": "",
            "thinking": "",
            "reasoningKind": reasoning_kind,
            "engine": "openai",
            "toolCalls": [],
            "activities": [],
            "model": model,
            "time": now_iso(),
            "canFork": false
        }));
        let turn_idx = live_turns.len();
        live_turns.push(json!({
            "id": turn_id,
            "status": "inProgress",
            "model": model,
            "startedAt": now_iso()
        }));
        let flush_oai = |doc: &mut Value,
                         live_messages: &Vec<Value>,
                         live_turns: &Vec<Value>,
                         history: &Vec<Value>| {
            doc["messages"] = json!(live_messages);
            doc["turns"] = json!(live_turns);
            doc["llmHistory"] = json!(history);
            doc["updatedAt"] = json!(now_ms());
            let _ = fs::create_dir_all(self.data_dir.join("openai-sessions"));
            let _ = fs::write(&sess_path, serde_json::to_string_pretty(doc).unwrap_or_default());
        };
        flush_oai(&mut doc, &live_messages, &live_turns, &history);

        // WorkBuddy now runs directly over official `@tencent-ai/codebuddy-code --acp`
        // (zero dependency on DeepSeek Harness / `dsh-connect-workbuddy`).
        if api_format == "workbuddy" {
            let tag = new_uuid_like();
            let mcp_servers: Vec<Value> = if !is_specialist {
                let wb_mode = epoch_orch::assembly::resolve_effective_workbench_mcp_mode(
                    &store,
                    &resolve_outer_id_from_store(&store, session_id),
                );
                self.mcp_tag_to_session.lock().await.insert(tag.clone(), session_id.to_string());
                self.build_mcp_servers_payload(&tag, orch_enabled, &mcp_server_ids, &store, &wb_mode)
                    .await
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
            } else {
                self.build_external_mcp_entries_acp(&mcp_server_ids, &store)
            };

            let readonly_mode = is_specialist && doc.get("capability").and_then(|v| v.as_str()).unwrap_or("readonly") != "write";
            let prev_cb_sid = doc
                .get("codebuddySessionId")
                .and_then(|v| v.as_str())
                .map(String::from);
            let turn_started_iso = now_iso();
            let mut wb_err: Option<String> = None;
            let mut last_flush = Instant::now();
            let mut on_ev = |ev: CodeBuddyEvent| match ev {
                CodeBuddyEvent::Text(t) => {
                    if !t.is_empty() {
                        acc_text.push_str(&t);
                        self.events.emit(json!({
                            "type": "chat.delta",
                            "sessionId": session_id,
                            "turnId": turn_id,
                            "itemId": item_id,
                            "role": "assistant",
                            "channel": "text",
                            "text": t
                        }));
                        if last_flush.elapsed() >= Duration::from_millis(600) {
                            if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                                m["text"] = json!(acc_text);
                                m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
                                m["toolCalls"] = json!(all_tool_calls);
                            }
                            flush_oai(&mut doc, &live_messages, &live_turns, &history);
                            last_flush = Instant::now();
                        }
                    }
                }
                CodeBuddyEvent::Thinking(t) => {
                    if !t.is_empty() {
                        acc_thinking.push_str(&t);
                        self.events.emit(json!({
                            "type": "chat.delta",
                            "sessionId": session_id,
                            "turnId": turn_id,
                            "itemId": item_id,
                            "role": "assistant",
                            "channel": "thinking",
                            "reasoningKind": "thinking",
                            "text": t
                        }));
                        if last_flush.elapsed() >= Duration::from_millis(600) {
                            if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                                m["thinking"] = json!(acc_thinking);
                                m["toolCalls"] = json!(all_tool_calls);
                            }
                            flush_oai(&mut doc, &live_messages, &live_turns, &history);
                            last_flush = Instant::now();
                        }
                    }
                }
                CodeBuddyEvent::ToolCall(tc) => {
                    let cid = tc.get("toolCallId").or_else(|| tc.get("id")).and_then(|v| v.as_str()).unwrap_or("cb-tc").to_string();
                    let title = tc.get("title").or_else(|| tc.get("name")).and_then(|v| v.as_str()).unwrap_or("tool").to_string();
                    let status = tc.get("status").and_then(|v| v.as_str()).unwrap_or("in_progress").to_string();
                    let normalized = json!({
                        "toolCallId": cid,
                        "name": title,
                        "title": title,
                        "kind": tc.get("kind").and_then(|v| v.as_str()).unwrap_or("tool"),
                        "status": status
                    });
                    if let Some(pos) = all_tool_calls.iter().position(|x| x.get("toolCallId").and_then(|v| v.as_str()) == Some(cid.as_str())) {
                        all_tool_calls[pos] = normalized.clone();
                    } else {
                        all_tool_calls.push(normalized.clone());
                    }
                    self.events.emit(json!({
                        "type": "chat.tool_call",
                        "sessionId": session_id,
                        "turnId": turn_id,
                        "itemId": item_id,
                        "toolCall": normalized
                    }));
                    if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                        m["toolCalls"] = json!(all_tool_calls);
                    }
                    flush_oai(&mut doc, &live_messages, &live_turns, &history);
                    last_flush = Instant::now();
                }
                CodeBuddyEvent::Usage(u) => {
                    if let Some((parsed, size)) = parse_codebuddy_usage_update(&u) {
                        let used = parsed.get("totalTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                        if used > 0 {
                            let cw = if size > 0 {
                                json!({ "used": used, "size": size })
                            } else {
                                json!({ "used": used })
                            };
                            doc["contextWindow"] = cw.clone();
                            self.events.emit(json!({
                                "type": "chat.meta",
                                "sessionId": session_id,
                                "contextWindow": cw
                            }));
                        }
                    }
                }
            };

            let res = run_workbuddy_acp_prompt(
                &base_url,
                &api_key,
                Some(&self.data_dir),
                &model,
                &reasoning_effort,
                &system_text,
                &combined_prompt,
                &cwd,
                readonly_mode,
                mcp_servers,
                prev_cb_sid.as_deref(),
                &mut on_ev,
            )
            .await;
            drop(on_ev);
            self.mcp_tag_to_session.lock().await.remove(&tag);

            match res {
                Ok((new_cb_sid, u)) => {
                    if !new_cb_sid.is_empty() {
                        doc["codebuddySessionId"] = json!(new_cb_sid);
                    }
                    total_usage = u;
                }
                Err(e) => {
                    wb_err = Some(e);
                }
            }

            let ended_iso = now_iso();
            if !acc_thinking.is_empty() {
                all_activities.push(json!({
                    "kind": "thought",
                    "text": acc_thinking,
                    "startedAt": turn_started_iso,
                    "endedAt": ended_iso
                }));
            }
            if !all_tool_calls.is_empty() {
                all_activities.push(json!({
                    "kind": "tools",
                    "toolCalls": all_tool_calls,
                    "startedAt": turn_started_iso,
                    "endedAt": ended_iso
                }));
            }
            if !acc_text.trim().is_empty() {
                all_activities.push(json!({
                    "kind": "text",
                    "text": acc_text,
                    "startedAt": turn_started_iso,
                    "endedAt": ended_iso
                }));
            }

            if let Some(err_msg) = wb_err {
                if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                    m["turnStatus"] = json!("failed");
                    m["text"] = json!(acc_text);
                    m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
                    m["toolCalls"] = json!(all_tool_calls);
                    m["activities"] = json!(all_activities);
                }
                if let Some(t) = live_turns.get_mut(turn_idx) {
                    t["status"] = json!("failed");
                }
                flush_oai(&mut doc, &live_messages, &live_turns, &history);
                return Err(err_msg);
            }

            history.push(json!({ "role": "assistant", "content": acc_text }));
            if let Some(m) = live_messages.get_mut(user_msg_idx) {
                m["turnStatus"] = json!("completed");
                m["canFork"] = json!(true);
            }
            if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                m["turnStatus"] = json!("completed");
                m["text"] = json!(acc_text);
                m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
                m["toolCalls"] = json!(all_tool_calls);
                m["activities"] = json!(all_activities);
                m["usage"] = total_usage.clone().unwrap_or(Value::Null);
                m["canFork"] = json!(true);
            }
            if let Some(t) = live_turns.get_mut(turn_idx) {
                t["status"] = json!("completed");
                t["completedAt"] = json!(ended_iso);
                if let Some(u) = &total_usage {
                    t["usage"] = u.clone();
                }
            }
            flush_oai(&mut doc, &live_messages, &live_turns, &history);
            return Ok((acc_text, total_usage));
        }

        const MAX_ROUNDS: usize = 24;
        let mut final_round_text = String::new();
        let mut incomplete_max_rounds = false;
        let mut used_synthesis_round = false;
        for round in 0..=MAX_ROUNDS {
            let is_synthesis_round = round == MAX_ROUNDS;
            if is_synthesis_round {
                used_synthesis_round = true;
            }
            let active_tools: &[Value] = if is_synthesis_round { &[] } else { &tool_defs };
            let round_started = now_iso();
            let mut step_text = String::new();
            let mut step_thinking = String::new();
            let mut step_err: Option<String> = None;
            let mut round_usage: Option<Value> = None;
            let mut pending_calls: std::collections::BTreeMap<usize, (String, String, String)> =
                std::collections::BTreeMap::new();
            let mut think_splitter = ThinkTagSplitter::default();

            let emit_text = |t: String, step_text: &mut String, acc_text: &mut String| {
                if t.is_empty() {
                    return;
                }
                step_text.push_str(&t);
                acc_text.push_str(&t);
                self.events.emit(json!({
                    "type": "chat.delta",
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "itemId": item_id,
                    "role": "assistant",
                    "channel": "text",
                    "text": t
                }));
            };
            let emit_thinking = |t: String, step_thinking: &mut String, acc_thinking: &mut String| {
                if t.is_empty() {
                    return;
                }
                step_thinking.push_str(&t);
                acc_thinking.push_str(&t);
                self.events.emit(json!({
                    "type": "chat.delta",
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "itemId": item_id,
                    "role": "assistant",
                    "channel": "thinking",
                    "reasoningKind": reasoning_kind,
                    "text": t
                }));
            };

            let mut handle_ev = |ev: SseDelta| match ev {
                SseDelta::Text(t) => {
                    if api_format == "openai" || api_format == "workbuddy" {
                        for (is_think, seg) in think_splitter.push(&t) {
                            if is_think {
                                emit_thinking(seg, &mut step_thinking, &mut acc_thinking);
                            } else {
                                emit_text(seg, &mut step_text, &mut acc_text);
                            }
                        }
                    } else {
                        emit_text(t, &mut step_text, &mut acc_text);
                    }
                }
                SseDelta::Thinking(t) => {
                    emit_thinking(t, &mut step_thinking, &mut acc_thinking);
                }
                SseDelta::ToolCallStart { index, id, name } => {
                    let entry = pending_calls
                        .entry(index)
                        .or_insert_with(|| (String::new(), String::new(), String::new()));
                    if !id.is_empty() {
                        entry.0 = id;
                    }
                    if !name.is_empty() {
                        entry.1 = name;
                    }
                }
                SseDelta::ToolCallArgs { index, args_delta } => {
                    let entry = pending_calls
                        .entry(index)
                        .or_insert_with(|| (String::new(), String::new(), String::new()));
                    entry.2.push_str(&args_delta);
                }
                SseDelta::Usage(u) => {
                    let merge_usage = |target: &mut Option<Value>, incoming: &Value| {
                        if let Some(prev) = target.as_mut() {
                            let pi = prev.get("inputTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                            let po = prev.get("outputTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                            let pc = prev.get("cachedReadTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                            let pt = prev.get("thoughtTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                            let ni = incoming.get("inputTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                            let no = incoming.get("outputTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                            let nc = incoming.get("cachedReadTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                            let nt = incoming.get("thoughtTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                            let mut merged = json!({
                                "inputTokens": pi + ni,
                                "outputTokens": po + no,
                                "cachedReadTokens": pc + nc,
                                "totalTokens": pi + ni + po + no
                            });
                            if pt + nt > 0 {
                                merged["thoughtTokens"] = json!(pt + nt);
                            }
                            *prev = merged;
                        } else {
                            *target = Some(incoming.clone());
                        }
                    };
                    merge_usage(&mut round_usage, &u);
                    merge_usage(&mut total_usage, &u);
                }
                SseDelta::Error(msg) => {
                    step_err = Some(msg);
                }
                SseDelta::Done => {}
            };

            if api_format == "openai-responses" {
                let headers = build_provider_headers(&api_key, api_format, &custom_headers);
                let url = format!("{base_url}/responses");
                let resp_input = to_responses_input(&history);
                let resp_tools = to_responses_tools(active_tools);
                let make_resp_body = |inc_reasoning: bool| {
                    let mut b = json!({
                        "model": model,
                        "instructions": system_text,
                        "input": resp_input,
                        "stream": true
                    });
                    if inc_reasoning && !reasoning_effort.is_empty() {
                        b["reasoning"] = json!({
                            "effort": reasoning_effort,
                            "summary": "auto"
                        });
                    }
                    if !resp_tools.is_empty() {
                        b["tools"] = json!(resp_tools);
                    }
                    b
                };

                let mut resp = self
                    .http
                    .post(&url)
                    .headers(headers.clone())
                    .json(&make_resp_body(use_reasoning_param))
                    .send()
                    .await
                    .map_err(|e| format!("请求 Responses 接口失败: {e}"))?;
                if resp.status().as_u16() == 400 && use_reasoning_param && !reasoning_effort.is_empty() {
                    let err_t = resp.text().await.unwrap_or_default();
                    let low = err_t.to_lowercase();
                    if low.contains("reasoning") || low.contains("summary") || low.contains("effort") {
                        use_reasoning_param = false;
                        resp = self
                            .http
                            .post(&url)
                            .headers(headers)
                            .json(&make_resp_body(false))
                            .send()
                            .await
                            .map_err(|e| format!("请求 Responses 接口失败: {e}"))?;
                    } else {
                        let short: String = err_t.chars().take(300).collect();
                        return Err(format!("模型返回 HTTP 400：{short}"));
                    }
                }
                if !resp.status().is_success() {
                    let status = resp.status();
                    let err_text = resp.text().await.unwrap_or_default();
                    let short: String = err_text.chars().take(300).collect();
                    return Err(format!("模型返回 HTTP {}：{short}", status.as_u16()));
                }
                let mut buf = String::new();
                let mut cur_event = String::new();
                let mut stream = resp.bytes_stream();
                while let Some(chunk_res) = stream.next().await {
                    let chunk = chunk_res.map_err(|e| format!("读取流式响应失败: {e}"))?;
                    buf.push_str(&String::from_utf8_lossy(&chunk));
                    while let Some(pos) = buf.find('\n') {
                        let line = buf[..pos].trim().to_string();
                        buf = buf[pos + 1..].to_string();
                        if let Some(ev_name) = line.strip_prefix("event:") {
                            cur_event = ev_name.trim().to_string();
                            continue;
                        }
                        if let Some(data) = line.strip_prefix("data:") {
                            for ev in parse_responses_sse_data_line(&cur_event, data) {
                                handle_ev(ev);
                            }
                        } else if line.is_empty() {
                            cur_event.clear();
                        }
                    }
                }
            } else if api_format == "anthropic" {
                let headers = build_provider_headers(&api_key, api_format, &custom_headers);
                let url = format!("{base_url}/v1/messages");
                let anth_msgs = to_anthropic_messages(&history);
                let anth_tools = to_anthropic_tools(active_tools);
                let make_anth_body = |enable_think: bool| {
                    let budget = if enable_think {
                        anthropic_thinking_budget(&reasoning_effort)
                    } else {
                        0
                    };
                    let mut b = json!({
                        "model": model,
                        "max_tokens": if budget > 0 { (budget + 4096).max(8192) } else { 8192 },
                        "system": system_text,
                        "messages": anth_msgs,
                        "stream": true
                    });
                    if budget > 0 {
                        b["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
                    }
                    if !anth_tools.is_empty() {
                        b["tools"] = json!(anth_tools);
                    }
                    b
                };

                let mut resp = self
                    .http
                    .post(&url)
                    .headers(headers.clone())
                    .json(&make_anth_body(allow_anthropic_thinking))
                    .send()
                    .await
                    .map_err(|e| format!("请求模型接口失败: {e}"))?;
                if resp.status().as_u16() == 400
                    && allow_anthropic_thinking
                    && anthropic_thinking_budget(&reasoning_effort) > 0
                {
                    let err_t = resp.text().await.unwrap_or_default();
                    if err_t.to_lowercase().contains("thinking") || err_t.to_lowercase().contains("budget_tokens") {
                        allow_anthropic_thinking = false;
                        resp = self
                            .http
                            .post(&url)
                            .headers(headers)
                            .json(&make_anth_body(false))
                            .send()
                            .await
                            .map_err(|e| format!("请求模型接口失败: {e}"))?;
                    } else {
                        let short: String = err_t.chars().take(300).collect();
                        return Err(format!("模型返回 HTTP 400：{short}"));
                    }
                }
                if !resp.status().is_success() {
                    let status = resp.status();
                    let err_text = resp.text().await.unwrap_or_default();
                    let short: String = err_text.chars().take(300).collect();
                    return Err(format!("模型返回 HTTP {}：{short}", status.as_u16()));
                }
                let mut buf = String::new();
                let mut stream = resp.bytes_stream();
                while let Some(chunk_res) = stream.next().await {
                    let chunk = chunk_res.map_err(|e| format!("读取流式响应失败: {e}"))?;
                    buf.push_str(&String::from_utf8_lossy(&chunk));
                    while let Some(pos) = buf.find('\n') {
                        let line = buf[..pos].trim().to_string();
                        buf = buf[pos + 1..].to_string();
                        let Some(data) = line.strip_prefix("data:") else {
                            continue;
                        };
                        for ev in parse_sse_data_line("anthropic", data) {
                            handle_ev(ev);
                        }
                    }
                }
            } else {
                let headers = build_provider_headers(&api_key, api_format, &custom_headers);
                let url = format!("{base_url}/chat/completions");
                let mut msgs_with_sys = vec![json!({ "role": "system", "content": system_text })];
                msgs_with_sys.extend(history.clone());
                let make_oai_body = |inc_usage: bool, inc_reasoning: bool| {
                    let mut b = json!({
                        "model": model,
                        "stream": true,
                        "messages": msgs_with_sys
                    });
                    if inc_usage {
                        b["stream_options"] = json!({ "include_usage": true });
                    }
                    if inc_reasoning && !reasoning_effort.is_empty() {
                        b["reasoning_effort"] = json!(reasoning_effort);
                    }
                    if !active_tools.is_empty() {
                        b["tools"] = json!(active_tools);
                    }
                    b
                };

                let mut resp = self
                    .http
                    .post(&url)
                    .headers(headers.clone())
                    .json(&make_oai_body(use_stream_options, use_reasoning_param))
                    .send()
                    .await
                    .map_err(|e| format!("请求模型接口失败: {e}"))?;
                if resp.status().as_u16() == 400 && (use_stream_options || (use_reasoning_param && !reasoning_effort.is_empty())) {
                    let err_t = resp.text().await.unwrap_or_default();
                    let low = err_t.to_lowercase();
                    let drop_so = use_stream_options && (low.contains("stream_options") || low.contains("include_usage"));
                    let drop_re = use_reasoning_param && !reasoning_effort.is_empty() && (low.contains("reasoning_effort") || low.contains("reasoning"));
                    if drop_so || drop_re {
                        if drop_so { use_stream_options = false; }
                        if drop_re { use_reasoning_param = false; }
                        resp = self
                            .http
                            .post(&url)
                            .headers(headers)
                            .json(&make_oai_body(use_stream_options, use_reasoning_param))
                            .send()
                            .await
                            .map_err(|e| format!("请求模型接口失败: {e}"))?;
                    } else {
                        let short: String = err_t.chars().take(300).collect();
                        return Err(format!("模型返回 HTTP 400：{short}"));
                    }
                }
                if !resp.status().is_success() {
                    let status = resp.status();
                    let err_text = resp.text().await.unwrap_or_default();
                    let short: String = err_text.chars().take(300).collect();
                    return Err(format!("模型返回 HTTP {}：{short}", status.as_u16()));
                }
                let mut buf = String::new();
                let mut stream = resp.bytes_stream();
                while let Some(chunk_res) = stream.next().await {
                    let chunk = chunk_res.map_err(|e| format!("读取流式响应失败: {e}"))?;
                    buf.push_str(&String::from_utf8_lossy(&chunk));
                    while let Some(pos) = buf.find('\n') {
                        let line = buf[..pos].trim().to_string();
                        buf = buf[pos + 1..].to_string();
                        let Some(data) = line.strip_prefix("data:") else {
                            continue;
                        };
                        for ev in parse_sse_data_line("openai", data) {
                            handle_ev(ev);
                        }
                    }
                }
            }

            drop(handle_ev);
            if api_format == "openai" || api_format == "workbuddy" {
                for (is_think, seg) in think_splitter.finish() {
                    if is_think {
                        emit_thinking(seg, &mut step_thinking, &mut acc_thinking);
                    } else {
                        emit_text(seg, &mut step_text, &mut acc_text);
                    }
                }
            }
            let _ = emit_text;
            let _ = emit_thinking;

            if let Some(err_msg) = step_err {
                if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                    m["turnStatus"] = json!("failed");
                    m["text"] = json!(acc_text);
                    m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
                    m["toolCalls"] = json!(all_tool_calls);
                    m["activities"] = json!(all_activities);
                }
                if let Some(t) = live_turns.get_mut(turn_idx) {
                    t["status"] = json!("failed");
                }
                flush_oai(&mut doc, &live_messages, &live_turns, &history);
                return Err(err_msg);
            }

            let round_ended = now_iso();
            if !step_thinking.is_empty() {
                all_activities.push(json!({
                    "kind": "thought",
                    "text": step_thinking,
                    "startedAt": round_started,
                    "endedAt": round_ended
                }));
            }
            if !step_text.trim().is_empty() {
                all_activities.push(json!({
                    "kind": "text",
                    "text": step_text,
                    "startedAt": round_started,
                    "endedAt": round_ended
                }));
            }
            if let Some(ru) = &round_usage {
                let ru_used = ru
                    .get("totalTokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or_else(|| {
                        ru.get("inputTokens").and_then(|v| v.as_u64()).unwrap_or(0)
                            + ru.get("outputTokens").and_then(|v| v.as_u64()).unwrap_or(0)
                    });
                if ru_used > 0 {
                    doc["contextWindow"] = json!({ "used": ru_used });
                }
            }
            if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                m["text"] = json!(acc_text);
                m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
                m["toolCalls"] = json!(all_tool_calls);
                m["activities"] = json!(all_activities);
            }
            flush_oai(&mut doc, &live_messages, &live_turns, &history);

            final_round_text = step_text.trim().to_string();
            if pending_calls.is_empty() {
                history.push(json!({ "role": "assistant", "content": step_text }));
                break;
            }
            if is_synthesis_round {
                incomplete_max_rounds = true;
                break;
            }

            // Record assistant tool_calls turn in llmHistory and execute each tool
            let mut oai_tool_calls = Vec::new();
            for (idx, (raw_id, name, args_str)) in &pending_calls {
                let call_id = if raw_id.is_empty() {
                    format!("call_{round}_{idx}")
                } else {
                    raw_id.clone()
                };
                oai_tool_calls.push(json!({
                    "id": call_id,
                    "type": "function",
                    "function": { "name": name, "arguments": if args_str.is_empty() { "{}" } else { args_str } }
                }));
            }
            history.push(json!({
                "role": "assistant",
                "content": step_text,
                "tool_calls": oai_tool_calls
            }));

            for (idx, (raw_id, name, args_str)) in pending_calls {
                let call_id = if raw_id.is_empty() {
                    format!("call_{round}_{idx}")
                } else {
                    raw_id
                };
                let parsed_args: Value = serde_json::from_str(&args_str).unwrap_or_else(|_| json!({}));
                let running_tc = json!({
                    "callId": call_id,
                    "name": name,
                    "title": name,
                    "status": "in_progress",
                    "input": parsed_args,
                    "output": ""
                });
                self.events.emit(json!({
                    "type": "chat.tool_call",
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "toolCall": running_tc
                }));

                let tc_started = now_iso();
                let exec_res = self
                    .execute_openai_tool(session_id, &cwd, &name, &parsed_args, &store, &mcp_routing)
                    .await;
                let tc_ended = now_iso();
                let (tc_status, out_text) = match exec_res {
                    Ok(s) => ("completed", s),
                    Err(e) => ("failed", format!("工具执行失败：{e}")),
                };
                const TOOL_OUT_MAX_CHARS: usize = 12_000;
                let out_char_count = out_text.chars().count();
                let clipped_out: String = if out_char_count > TOOL_OUT_MAX_CHARS {
                    let head: String = out_text.chars().take(TOOL_OUT_MAX_CHARS).collect();
                    format!("{head}\n\n…（输出共 {out_char_count} 字符，已按上限截断至 {TOOL_OUT_MAX_CHARS} 字符；如需查看后续内容请指定 startLine/endLine 或缩小搜索词）")
                } else {
                    out_text
                };
                let done_tc = json!({
                    "callId": call_id,
                    "name": name,
                    "title": name,
                    "status": tc_status,
                    "input": parsed_args,
                    "output": clipped_out,
                    "startedAt": tc_started,
                    "endedAt": tc_ended
                });
                all_tool_calls.push(done_tc.clone());
                all_activities.push(json!({
                    "kind": "tool",
                    "callId": call_id,
                    "startedAt": tc_started,
                    "endedAt": tc_ended
                }));
                if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                    m["toolCalls"] = json!(all_tool_calls);
                    m["activities"] = json!(all_activities);
                }
                flush_oai(&mut doc, &live_messages, &live_turns, &history);
                self.events.emit(json!({
                    "type": "chat.tool_call",
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "toolCall": done_tc
                }));
                history.push(json!({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": clipped_out
                }));
            }
            if round + 1 == MAX_ROUNDS {
                history.push(json!({
                    "role": "user",
                    "content": "（系统提示：已达到工具调用轮次上限，不再允许调用工具。请立即基于上方已收集到的全部代码与工具证据，直接输出完整、结构化的最终结论；如有尚未核实的部分请如实列出缺口。）"
                }));
            }
        }

        // Prevent falsely marking a specialist turn as completed when it hit MAX_ROUNDS without
        // producing a final answer after its tool calls, or produced empty output altogether.
        let had_tools = !all_tool_calls.is_empty();
        let return_text = if is_specialist && !final_round_text.is_empty() {
            final_round_text.clone()
        } else {
            acc_text.clone()
        };
        let failure_reason: Option<String> = if incomplete_max_rounds
            || (used_synthesis_round && final_round_text.is_empty())
            || (is_specialist && had_tools && final_round_text.is_empty())
        {
            Some(if had_tools {
                format!(
                    "专精模型在执行 {} 次工具调用后未产出最终结论（已达 {MAX_ROUNDS} 轮上限或上游提前终止）",
                    all_tool_calls.len()
                )
            } else {
                "专精模型未返回任何有效内容".into()
            })
        } else if return_text.trim().is_empty() {
            Some("模型未返回任何有效文本内容（可能上游提前结束或上下文超限）".into())
        } else {
            None
        };

        if let Some(err_msg) = failure_reason {
            if let Some(m) = live_messages.get_mut(user_msg_idx) {
                m["turnStatus"] = json!("failed");
                m["canFork"] = json!(true);
            }
            if let Some(m) = live_messages.get_mut(asst_msg_idx) {
                m["turnStatus"] = json!("failed");
                m["text"] = json!(acc_text);
                m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
                m["toolCalls"] = json!(all_tool_calls);
                m["activities"] = json!(all_activities);
                m["canFork"] = json!(true);
                if let Some(u) = &total_usage {
                    m["usage"] = u.clone();
                }
            }
            if let Some(t) = live_turns.get_mut(turn_idx) {
                t["status"] = json!("failed");
                t["usage"] = total_usage.clone().unwrap_or(Value::Null);
            }
            if let Some(u) = &total_usage {
                self.persist_turn_usage(session_id, turn_idx, turn_id, u, &model);
            }
            flush_oai(&mut doc, &live_messages, &live_turns, &history);
            return Err(err_msg);
        }

        if let Some(m) = live_messages.get_mut(user_msg_idx) {
            m["turnStatus"] = json!("completed");
            m["canFork"] = json!(true);
        }
        if let Some(m) = live_messages.get_mut(asst_msg_idx) {
            m["turnStatus"] = json!("completed");
            m["text"] = json!(acc_text);
            m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
            m["toolCalls"] = json!(all_tool_calls);
            m["activities"] = json!(all_activities);
            m["canFork"] = json!(true);
            if let Some(u) = &total_usage {
                m["usage"] = u.clone();
            }
        }
        if let Some(t) = live_turns.get_mut(turn_idx) {
            t["status"] = json!("completed");
            t["usage"] = total_usage.clone().unwrap_or(Value::Null);
        }
        if let Some(u) = &total_usage {
            self.persist_turn_usage(session_id, turn_idx, turn_id, u, &model);
        }
        flush_oai(&mut doc, &live_messages, &live_turns, &history);

        Ok((return_text, total_usage))
    }

    async fn build_codex_mcp_cli_args(
        &self,
        session_tag: &str,
        orch_enabled: bool,
        external_mcp_ids: &[String],
        store: &Value,
        wb_mode: &str,
    ) -> Vec<String> {
        let mut args = Vec::new();
        let toml_str = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into());

        // Mount built-in `epoch-mcp merge` so Codex Hub / chat gets specialist delegation & ask_user_question
        if let Some(mcp_bin) = resolve_epoch_mcp_binary() {
            let bridge_opt = self.bridge_endpoint.lock().await.clone();
            args.push("-c".into());
            args.push(format!("mcp_servers.dev_epoch.command={}", toml_str(&mcp_bin)));
            args.push("-c".into());
            args.push("mcp_servers.dev_epoch.args=[\"merge\"]".into());
            args.push("-c".into());
            args.push(format!(
                "mcp_servers.dev_epoch.env.DEV_EPOCH_WORKBENCH_HOME={}",
                toml_str(&self.data_dir.to_string_lossy())
            ));
            if let Some((ref url, ref token)) = bridge_opt {
                args.push("-c".into());
                args.push(format!("mcp_servers.dev_epoch.env.DEV_EPOCH_BRIDGE_URL={}", toml_str(url)));
                args.push("-c".into());
                args.push(format!("mcp_servers.dev_epoch.env.DEV_EPOCH_BRIDGE_TOKEN={}", toml_str(token)));
                if !session_tag.is_empty() {
                    args.push("-c".into());
                    args.push(format!("mcp_servers.dev_epoch.env.DEV_EPOCH_SESSION_TAG={}", toml_str(session_tag)));
                }
                if orch_enabled {
                    args.push("-c".into());
                    args.push("mcp_servers.dev_epoch.env.DEV_EPOCH_ORCHESTRATOR=\"1\"".into());
                }
            }

            if wb_mode != "off" {
                if let Some((url, token)) = bridge_opt {
                    args.push("-c".into());
                    args.push(format!("mcp_servers.dev_epoch_workbench.command={}", toml_str(&mcp_bin)));
                    args.push("-c".into());
                    args.push("mcp_servers.dev_epoch_workbench.args=[\"workbench\"]".into());
                    args.push("-c".into());
                    args.push(format!(
                        "mcp_servers.dev_epoch_workbench.env.DEV_EPOCH_WORKBENCH_HOME={}",
                        toml_str(&self.data_dir.to_string_lossy())
                    ));
                    args.push("-c".into());
                    args.push(format!("mcp_servers.dev_epoch_workbench.env.DEV_EPOCH_BRIDGE_URL={}", toml_str(&url)));
                    args.push("-c".into());
                    args.push(format!("mcp_servers.dev_epoch_workbench.env.DEV_EPOCH_BRIDGE_TOKEN={}", toml_str(&token)));
                    args.push("-c".into());
                    args.push(format!("mcp_servers.dev_epoch_workbench.env.DEV_EPOCH_WB_MODE={}", toml_str(wb_mode)));
                    if !session_tag.is_empty() {
                        args.push("-c".into());
                        args.push(format!("mcp_servers.dev_epoch_workbench.env.DEV_EPOCH_SESSION_TAG={}", toml_str(session_tag)));
                    }
                }
            }
        }

        // Also forward any external MCP servers explicitly attached to a specialist or session assembly
        let servers = store.get("mcpServers").and_then(|v| v.as_object());
        let mut used_codex_keys: HashSet<String> = HashSet::new();
        used_codex_keys.insert("dev_epoch".into());
        used_codex_keys.insert("dev_epoch_workbench".into());
        for id in external_mcp_ids {
            let Some(srv) = servers.and_then(|m| m.get(id)) else {
                continue;
            };
            if srv.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
                continue;
            }
            let sname = srv.get("name").and_then(|v| v.as_str()).unwrap_or(id);
            let mut key = slugify_mcp_id(sname, id);
            if key.is_empty() || !used_codex_keys.insert(key.clone()) {
                let alt = slugify_mcp_id(id, id);
                if alt.is_empty() || !used_codex_keys.insert(alt.clone()) {
                    continue;
                }
                key = alt;
            }
            let transport = srv.get("transport").and_then(|v| v.as_str()).unwrap_or("stdio");
            if transport == "stdio" {
                let cmd = srv.get("command").and_then(|v| v.as_str()).unwrap_or("");
                if cmd.is_empty() {
                    continue;
                }
                args.push("-c".into());
                args.push(format!("mcp_servers.{key}.command={}", toml_str(cmd)));
                let sargs = srv.get("args").cloned().unwrap_or_else(|| json!([]));
                args.push("-c".into());
                args.push(format!("mcp_servers.{key}.args={}", serde_json::to_string(&sargs).unwrap_or_else(|_| "[]".into())));
                if let Some(scwd) = srv.get("cwd").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    args.push("-c".into());
                    args.push(format!("mcp_servers.{key}.cwd={}", toml_str(scwd)));
                }
                if let Some(env_keys) = srv.get("envKeys").and_then(|v| v.as_array()) {
                    for ek_val in env_keys {
                        if let Some(ek) = ek_val.as_str().filter(|s| !s.is_empty()) {
                            let secret_val = self.secrets.get(&mcp_env_secret_key(id, ek));
                            if !secret_val.is_empty() {
                                args.push("-c".into());
                                args.push(format!("mcp_servers.{key}.env.{ek}={}", toml_str(&secret_val)));
                            }
                        }
                    }
                }
            } else if let Some(url) = srv.get("url").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                args.push("-c".into());
                args.push(format!("mcp_servers.{key}.url={}", toml_str(url)));
            }
        }
        args
    }

    async fn run_codex_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        prompt: &str,
        attachments: &[Value],
        resources: &[Value],
    ) -> Result<(String, Option<Value>), String> {
        let (_, _, native_id) = parse_session_key(session_id);
        let sess_path = self.data_dir.join("codex-sessions").join(format!("{native_id}.json"));
        let mut doc: Value = fs::read_to_string(&sess_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_else(|| json!({ "id": session_id, "nativeId": native_id, "messages": [], "turns": [] }));

        let store = self.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
        let cwd = doc.get("cwd").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let model = doc.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let reasoning_effort = doc.get("reasoningEffort").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let prev_thread = doc.get("codexThreadId").and_then(|v| v.as_str()).map(String::from);
        let is_resume = prev_thread.as_deref().map(|s| !s.is_empty()).unwrap_or(false);
        let is_specialist = doc.get("isSpecialistChild").and_then(|v| v.as_bool()).unwrap_or(false);
        let outer_id = resolve_outer_id_from_store(&store, session_id);
        let eff_assembly = resolve_effective_assembly(&store, &outer_id);
        let orch_enabled = !is_specialist && eff_assembly.enabled;
        let synth_orch = if orch_enabled {
            Some(json!({
                "policy": {
                    "allowWrite": eff_assembly.allow_write,
                    "delegationMode": eff_assembly.delegation_mode
                }
            }))
        } else {
            None
        };
        let sandbox_mode = codex_sandbox_mode_for_session(&doc, orch_enabled, synth_orch.as_ref());
        let applied_rev = doc.get("appliedAssemblyRev").and_then(|v| v.as_u64()).unwrap_or(0);
        let applied_orch_on = doc.get("appliedOrchestratorEnabled").and_then(|v| v.as_bool()).unwrap_or(false);
        let ui_attachments = normalize_ui_attachments(attachments);

        // Assemble optional specialist prompt + project rules + dynamic assembly guide + @file + resources
        let mut prompt_parts: Vec<String> = Vec::new();
        if !is_resume {
            if let Some(sp) = doc.get("systemPrompt").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                prompt_parts.push(sp.trim().to_string());
            }
            if !cwd.is_empty() && !is_specialist {
                let active = resolve_project_active_rules(&store, &cwd);
                if let Some(rules) = active.get("rules").and_then(|v| v.as_array()) {
                    if !rules.is_empty() {
                        let mut rb = String::from("# 项目生效规则（必须严格遵守）\n");
                        for r in rules {
                            let t = r.get("title").and_then(|v| v.as_str()).unwrap_or("");
                            let c = r.get("content").and_then(|v| v.as_str()).unwrap_or("").trim();
                            if !c.is_empty() {
                                rb.push_str(&format!("\n## {t}\n{c}\n"));
                            }
                        }
                        prompt_parts.push(rb);
                    }
                }
            }
        }
        let had_orch_history = doc
            .get("hadOrchestratorHistory")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || applied_orch_on;
        let rev_changed = applied_rev != eff_assembly.assembly.revision || applied_orch_on != orch_enabled;
        if orch_enabled && (!is_resume || rev_changed) {
            prompt_parts.push(build_assembly_hub_guide(&eff_assembly));
        } else if is_resume && applied_orch_on && !orch_enabled {
            prompt_parts.push(build_assembly_hub_guide(&eff_assembly));
        }
        if orch_enabled {
            doc["hadOrchestratorHistory"] = json!(true);
        }
        doc["appliedAssemblyRev"] = json!(eff_assembly.assembly.revision);
        doc["appliedOrchestratorEnabled"] = json!(orch_enabled);
        let codex_dev_instructions: Option<String> = if !is_specialist
            && (orch_enabled || (is_resume && had_orch_history) || !eff_assembly.mcp_server_ids.is_empty())
        {
            Some(build_assembly_compact_anchor(&eff_assembly))
        } else {
            None
        };

        let mut temp_images: Vec<PathBuf> = Vec::new();
        for att in attachments {
            let kind = att.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "file" {
                if let Some(path) = att.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    let fp = if Path::new(path).is_absolute() || cwd.is_empty() {
                        PathBuf::from(path)
                    } else {
                        Path::new(&cwd).join(path)
                    };
                    if let Ok(content) = fs::read_to_string(&fp) {
                        let clipped: String = content.chars().take(48_000).collect();
                        prompt_parts.push(format!("--- 工作区文件：{path} ---\n{clipped}"));
                    }
                }
            } else if kind == "image" {
                let raw_str = att.get("data").or_else(|| att.get("dataUrl")).and_then(|v| v.as_str()).unwrap_or("");
                let b64 = raw_str.split_once("base64,").map(|(_, b)| b).unwrap_or(raw_str);
                if let Ok(bytes) = B64.decode(b64.trim()) {
                    let img_path = std::env::temp_dir().join(format!("epoch-codex-{}.png", &new_uuid_like()[..8]));
                    if fs::write(&img_path, bytes).is_ok() {
                        temp_images.push(img_path);
                    }
                }
            }
        }
        for res in resources {
            if let Some(text) = res.get("text").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                prompt_parts.push(text.to_string());
            }
        }
        prompt_parts.push(prompt.to_string());
        let effective_prompt = prompt_parts.join("\n\n");

        // Register MCP tag so `epoch-mcp.exe` callbacks resolve back to this Codex session
        let session_tag = new_uuid_like();
        self.mcp_tag_to_session.lock().await.insert(session_tag.clone(), session_id.to_string());
        let mcp_server_ids = Self::resolve_session_external_mcp_ids(&store, session_id, &outer_id, Some(&doc));
        let wb_mode = if is_specialist {
            "off".to_string()
        } else {
            epoch_orch::assembly::resolve_effective_workbench_mcp_mode(&store, &outer_id)
        };
        let mcp_cli_args = self
            .build_codex_mcp_cli_args(&session_tag, orch_enabled, &mcp_server_ids, &store, &wb_mode)
            .await;

        let bin = resolve_codex_binary();
        let mut cmd = build_codex_command(&bin);
        cmd.arg("exec");
        if let Some(tid) = prev_thread.as_deref().filter(|s| !s.is_empty()) {
            cmd.args(["resume", tid]);
        }
        cmd.args(["--json", "--skip-git-repo-check"]);
        // IMPORTANT: `codex exec resume` rejects `--sandbox`; use `-c sandbox_mode=...` on resume
        if is_resume {
            cmd.args(["-c", &format!("sandbox_mode=\"{sandbox_mode}\"")]);
        } else {
            cmd.args(["--sandbox", sandbox_mode]);
        }
        if !model.is_empty() {
            cmd.args(["--model", &model]);
        }
        if !reasoning_effort.is_empty() {
            cmd.args(["-c", &format!("model_reasoning_effort=\"{reasoning_effort}\"")]);
        }
        if let Some(dev_inst) = &codex_dev_instructions {
            if let Ok(encoded) = serde_json::to_string(dev_inst) {
                cmd.args(["-c", &format!("developer_instructions={encoded}")]);
            }
        }
        for arg in &mcp_cli_args {
            cmd.arg(arg);
        }
        for img in &temp_images {
            cmd.arg("--image").arg(img);
        }
        // Pass prompt via stdin (`-`) to avoid Windows command-line escaping & 32KB length limits
        cmd.arg("-");
        if !cwd.is_empty() && Path::new(&cwd).is_dir() {
            cmd.current_dir(&cwd);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd.spawn().map_err(|e| format!("启动 Codex 失败: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            let bytes = effective_prompt.into_bytes();
            tokio::spawn(async move {
                let _ = stdin.write_all(&bytes).await;
                let _ = stdin.shutdown().await;
            });
        }
        let stderr_handle = child.stderr.take().map(|stderr| {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                let mut tail: Vec<String> = Vec::new();
                while let Ok(Some(line)) = reader.next_line().await {
                    let t = line.trim();
                    if t.is_empty() {
                        continue;
                    }
                    tail.push(t.to_string());
                    if tail.len() > 24 {
                        tail.remove(0);
                    }
                }
                tail.join("\n")
            })
        });
        let stdout = child.stdout.take().ok_or("无法读取 Codex stdout")?;
        let mut lines = BufReader::new(stdout).lines();

        let item_id = format!("{turn_id}-assistant");
        let mut thread_id = prev_thread.unwrap_or_default();
        let mut seen_text_by_item: HashMap<String, String> = HashMap::new();
        let mut seen_think_by_item: HashMap<String, String> = HashMap::new();
        let mut text_item_order: Vec<String> = Vec::new();
        let mut think_item_order: Vec<String> = Vec::new();
        let mut text_act_idx: HashMap<String, usize> = HashMap::new();
        let mut think_act_idx: HashMap<String, usize> = HashMap::new();
        let mut all_tool_calls: Vec<Value> = Vec::new();
        let mut all_activities: Vec<Value> = Vec::new();
        let mut usage = None;
        let mut last_err: Option<String> = None;

        // Immediately persist user message + in-progress assistant placeholder so opening a running
        // Codex conversation shows the task brief & live streaming progress immediately!
        let mut messages = doc.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let mut turns = doc.get("turns").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let seq_base = messages.len();
        let mut user_entry = json!({
            "seq": seq_base + 1,
            "itemId": format!("{turn_id}-user"),
            "turnId": turn_id,
            "turnStatus": "inProgress",
            "role": "user",
            "text": prompt,
            "time": now_iso(),
            "canFork": false
        });
        if !ui_attachments.is_empty() {
            user_entry["attachments"] = json!(ui_attachments);
        }
        let user_msg_idx = messages.len();
        messages.push(user_entry);
        let asst_msg_idx = messages.len();
        messages.push(json!({
            "seq": seq_base + 2,
            "itemId": item_id,
            "turnId": turn_id,
            "turnStatus": "inProgress",
            "role": "assistant",
            "text": "",
            "thinking": "",
            "reasoningKind": "summary",
            "engine": "codex",
            "toolCalls": [],
            "activities": [],
            "model": model,
            "time": now_iso(),
            "canFork": false
        }));
        let turn_idx = turns.len();
        turns.push(json!({
            "id": turn_id,
            "status": "inProgress",
            "model": model,
            "startedAt": now_iso()
        }));
        let _ = fs::create_dir_all(self.data_dir.join("codex-sessions"));
        let flush_codex = |doc: &mut Value,
                           messages: &Vec<Value>,
                           turns: &Vec<Value>,
                           thread_id: &str| {
            doc["codexThreadId"] = json!(thread_id);
            doc["messages"] = json!(messages);
            doc["turns"] = json!(turns);
            doc["updatedAt"] = json!(now_ms());
            let _ = fs::write(&sess_path, serde_json::to_string_pretty(doc).unwrap_or_default());
        };
        flush_codex(&mut doc, &messages, &turns, &thread_id);

        let compute_acc = |order: &[String], map: &HashMap<String, String>| -> String {
            order
                .iter()
                .filter_map(|id| map.get(id).map(|s| s.as_str()))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n")
        };

        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(ev) = parse_codex_jsonl_line(&line) {
                let at = now_iso();
                match ev {
                    CodexJsonlEvent::ThreadStarted(tid) => {
                        thread_id = tid;
                        flush_codex(&mut doc, &messages, &turns, &thread_id);
                    }
                    CodexJsonlEvent::Text { item_id: raw_id, text, .. } => {
                        let key = if raw_id.is_empty() {
                            format!("text-{}", text_item_order.len())
                        } else {
                            raw_id
                        };
                        let prev = seen_text_by_item.get(&key).cloned().unwrap_or_default();
                        let delta = if prev.is_empty() {
                            text_item_order.push(key.clone());
                            if text_item_order.len() > 1 { format!("\n\n{text}") } else { text.clone() }
                        } else if text.starts_with(&prev) {
                            text[prev.len()..].to_string()
                        } else if text == prev {
                            String::new()
                        } else {
                            String::new()
                        };
                        seen_text_by_item.insert(key.clone(), text.clone());
                        if let Some(&idx) = text_act_idx.get(&key) {
                            if let Some(act) = all_activities.get_mut(idx) {
                                act["text"] = json!(text);
                                act["endedAt"] = json!(at);
                            }
                        } else {
                            text_act_idx.insert(key, all_activities.len());
                            all_activities.push(json!({
                                "kind": "text",
                                "text": text,
                                "startedAt": at,
                                "endedAt": at
                            }));
                        }
                        let acc_text = compute_acc(&text_item_order, &seen_text_by_item);
                        if let Some(m) = messages.get_mut(asst_msg_idx) {
                            m["text"] = json!(acc_text);
                            m["activities"] = json!(all_activities);
                        }
                        flush_codex(&mut doc, &messages, &turns, &thread_id);
                        if !delta.is_empty() {
                            self.events.emit(json!({
                                "type": "chat.delta",
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "itemId": item_id,
                                "role": "assistant",
                                "channel": "text",
                                "text": delta
                            }));
                        }
                    }
                    CodexJsonlEvent::Thinking { item_id: raw_id, text, .. } => {
                        let key = if raw_id.is_empty() {
                            format!("think-{}", think_item_order.len())
                        } else {
                            raw_id
                        };
                        let prev = seen_think_by_item.get(&key).cloned().unwrap_or_default();
                        let delta = if prev.is_empty() {
                            think_item_order.push(key.clone());
                            if think_item_order.len() > 1 { format!("\n\n{text}") } else { text.clone() }
                        } else if text.starts_with(&prev) {
                            text[prev.len()..].to_string()
                        } else if text == prev {
                            String::new()
                        } else {
                            String::new()
                        };
                        seen_think_by_item.insert(key.clone(), text.clone());
                        if let Some(&idx) = think_act_idx.get(&key) {
                            if let Some(act) = all_activities.get_mut(idx) {
                                act["text"] = json!(text);
                                act["endedAt"] = json!(at);
                            }
                        } else {
                            think_act_idx.insert(key, all_activities.len());
                            all_activities.push(json!({
                                "kind": "thought",
                                "text": text,
                                "startedAt": at,
                                "endedAt": at
                            }));
                        }
                        let acc_thinking = compute_acc(&think_item_order, &seen_think_by_item);
                        if let Some(m) = messages.get_mut(asst_msg_idx) {
                            m["thinking"] = json!(acc_thinking);
                            m["activities"] = json!(all_activities);
                        }
                        flush_codex(&mut doc, &messages, &turns, &thread_id);
                        if !delta.is_empty() {
                            self.events.emit(json!({
                                "type": "chat.delta",
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "itemId": item_id,
                                "role": "assistant",
                                "channel": "thinking",
                                "reasoningKind": "summary",
                                "text": delta
                            }));
                        }
                    }
                    CodexJsonlEvent::ToolCall(mut tc) => {
                        let cid = tc.get("callId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        if let Some(existing) = all_tool_calls.iter_mut().find(|x| x.get("callId").and_then(|v| v.as_str()) == Some(cid.as_str())) {
                            if let Some(st) = existing.get("startedAt").cloned() {
                                tc["startedAt"] = st;
                            }
                            tc["endedAt"] = json!(at);
                            *existing = tc.clone();
                        } else {
                            tc["startedAt"] = json!(at);
                            tc["endedAt"] = json!(at);
                            all_tool_calls.push(tc.clone());
                            all_activities.push(json!({
                                "kind": "tool",
                                "callId": cid,
                                "startedAt": at,
                                "endedAt": at
                            }));
                        }
                        if let Some(m) = messages.get_mut(asst_msg_idx) {
                            m["toolCalls"] = json!(all_tool_calls);
                            m["activities"] = json!(all_activities);
                        }
                        flush_codex(&mut doc, &messages, &turns, &thread_id);
                        self.events.emit(json!({
                            "type": "chat.tool_call",
                            "sessionId": session_id,
                            "turnId": turn_id,
                            "toolCall": tc
                        }));
                    }
                    CodexJsonlEvent::Usage(u) => usage = normalize_usage(&u),
                    CodexJsonlEvent::Error(e) => {
                        last_err = Some(e);
                    }
                }
            }
        }
        let status = child.wait().await.map_err(|e| format!("等待 Codex 退出失败: {e}"))?;
        let stderr_tail = if let Some(h) = stderr_handle {
            h.await.unwrap_or_default()
        } else {
            String::new()
        };
        for img in temp_images {
            let _ = fs::remove_file(img);
        }

        let acc_text = compute_acc(&text_item_order, &seen_text_by_item);
        let acc_thinking = compute_acc(&think_item_order, &seen_think_by_item);

        if let Some(err_msg) = last_err.or_else(|| {
            if !status.success() && acc_text.is_empty() {
                if !stderr_tail.is_empty() {
                    Some(format!("Codex CLI 执行失败：{stderr_tail}"))
                } else {
                    Some(format!("Codex CLI 异常退出（{status}）"))
                }
            } else {
                None
            }
        }) {
            if acc_text.is_empty() {
                if let Some(m) = messages.get_mut(asst_msg_idx) {
                    m["turnStatus"] = json!("failed");
                    m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
                    m["toolCalls"] = json!(all_tool_calls);
                    m["activities"] = json!(all_activities);
                }
                if let Some(t) = turns.get_mut(turn_idx) {
                    t["status"] = json!("failed");
                }
                flush_codex(&mut doc, &messages, &turns, &thread_id);
                return Err(err_msg);
            }
        }

        if let Some(m) = messages.get_mut(user_msg_idx) {
            m["turnStatus"] = json!("completed");
            m["canFork"] = json!(true);
        }
        if let Some(m) = messages.get_mut(asst_msg_idx) {
            m["turnStatus"] = json!("completed");
            m["text"] = json!(acc_text);
            m["thinking"] = if acc_thinking.is_empty() { Value::Null } else { json!(acc_thinking) };
            m["toolCalls"] = json!(all_tool_calls);
            m["activities"] = json!(all_activities);
            m["canFork"] = json!(true);
            if let Some(u) = &usage {
                m["usage"] = u.clone();
            }
        }
        if let Some(t) = turns.get_mut(turn_idx) {
            t["status"] = json!("completed");
            t["usage"] = usage.clone().unwrap_or(Value::Null);
        }
        if let Some(u) = &usage {
            self.persist_turn_usage(session_id, turn_idx, turn_id, u, &model);
        }
        if let Some(cw) = read_codex_rollout_context_window(&thread_id) {
            doc["contextWindow"] = cw.clone();
            self.persist_context_window(session_id, &cw);
            self.events.emit(json!({
                "type": "chat.meta",
                "sessionId": session_id,
                "contextWindow": cw
            }));
        }
        flush_codex(&mut doc, &messages, &turns, &thread_id);

        Ok((acc_text, usage))
    }

    pub async fn interrupt(&self, session_id: &str) -> Result<Value, String> {
        // Cancel any pending approvals or questions belonging to this session first
        let apr_ids: Vec<String> = self
            .pending_approvals
            .lock()
            .await
            .iter()
            .filter(|(_, p)| p.spec.get("sessionId").and_then(|v| v.as_str()) == Some(session_id))
            .map(|(k, _)| k.clone())
            .collect();
        for rid in apr_ids {
            let _ = self.respond_approval(&json!({ "requestId": rid, "cancelled": true })).await;
        }
        let qst_ids: Vec<String> = self
            .pending_questions
            .lock()
            .await
            .iter()
            .filter(|(_, p)| p.spec.get("sessionId").and_then(|v| v.as_str()) == Some(session_id))
            .map(|(k, _)| k.clone())
            .collect();
        for rid in qst_ids {
            let _ = self.respond_question(&json!({ "requestId": rid, "cancelled": true })).await;
        }
        let (provider, _, native_id) = parse_session_key(session_id);
        if provider == "agy" {
            if *self.agy_connected.lock().await {
                let _ = self
                    .agy_notify("session/cancel", json!({ "sessionId": native_id }))
                    .await;
            }
            // Wait gracefully up to 4.5s for ACP's cancelled `session/prompt` to settle before
            // returning so immediate follow-up prompts ("打断改发") never race with cancellation.
            let done_rx_opt = self.active_turn_done.lock().await.get(session_id).cloned();
            if let Some(mut rx) = done_rx_opt {
                let _ = tokio::time::timeout(Duration::from_millis(4500), async {
                    while !*rx.borrow() {
                        if rx.changed().await.is_err() {
                            break;
                        }
                    }
                })
                .await;
            }
            if let Some(abort) = self.active_aborts.lock().await.remove(session_id) {
                abort.abort();
            }
            self.active_turn_done.lock().await.remove(session_id);
        } else {
            if let Some(abort) = self.active_aborts.lock().await.remove(session_id) {
                abort.abort();
            }
            self.active_turn_done.lock().await.remove(session_id);
        }
        self.set_session_state(session_id, "idle").await;
        Ok(json!({ "ok": true }))
    }

    pub async fn cancel_queued_prompt(&self, session_id: &str, queue_id: &str) -> Value {
        let mut qmap = self.queued_prompts.lock().await;
        if let Some(list) = qmap.get_mut(session_id) {
            list.retain(|q| q.queue_id != queue_id);
        }
        let snapshot: Vec<Value> = qmap
            .get(session_id)
            .map(|v| v.iter().map(|i| json!({ "queueId": i.queue_id, "prompt": i.prompt, "attachmentCount": i.attachments.len() })).collect())
            .unwrap_or_default();
        drop(qmap);
        self.events.emit(json!({
            "type": "chat.queue_updated",
            "sessionId": session_id,
            "queuedPrompts": snapshot
        }));
        json!({ "ok": true, "queuedPrompts": snapshot })
    }

    pub async fn promote_queued_prompt(&self, session_id: &str, queue_id: &str) -> Result<Value, String> {
        let (item, snapshot) = {
            let mut qmap = self.queued_prompts.lock().await;
            let Some(list) = qmap.get_mut(session_id) else {
                return Err("排队消息已不存在".into());
            };
            let Some(idx) = list.iter().position(|q| q.queue_id == queue_id) else {
                return Err("排队消息已不存在".into());
            };
            let removed = list.remove(idx);
            let snap: Vec<Value> = list
                .iter()
                .map(|i| {
                    json!({
                        "queueId": i.queue_id,
                        "prompt": i.prompt,
                        "attachmentCount": i.attachments.len()
                    })
                })
                .collect();
            (removed, snap)
        };
        self.events.emit(json!({
            "type": "chat.queue_updated",
            "sessionId": session_id,
            "queuedPrompts": snapshot
        }));
        let _ = self.interrupt(session_id).await;
        let mut res = self
            .send_prompt(&json!({
                "sessionId": session_id,
                "prompt": item.prompt,
                "attachments": item.attachments,
                "resources": item.resources,
                "steerMode": "interrupt"
            }))
            .await?;
        if let Some(obj) = res.as_object_mut() {
            obj.insert("queuedPrompts".into(), json!(snapshot));
        }
        Ok(res)
    }

    pub async fn respond_approval(&self, body: &Value) -> Result<Value, String> {
        let req_id = body
            .get("requestId")
            .and_then(|v| v.as_str())
            .ok_or("缺少 requestId")?;
        let pending = self
            .pending_approvals
            .lock()
            .await
            .remove(req_id)
            .ok_or("审批请求已失效或已处理")?;
        if let Some(tx) = pending.tx.lock().await.take() {
            let _ = tx.send(body.clone());
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn ask_interactive_question(
        &self,
        session_id: &str,
        title: &str,
        questions: Value,
    ) -> Result<Value, String> {
        let request_id = format!("qst-{}", new_uuid_like());
        let spec = json!({
            "requestId": request_id,
            "sessionId": session_id,
            "title": title,
            "questions": questions,
            "createdAt": now_ms()
        });
        let (tx, rx) = oneshot::channel();
        self.pending_questions.lock().await.insert(
            request_id.clone(),
            PendingInteraction {
                spec: spec.clone(),
                tx: Arc::new(Mutex::new(Some(tx))),
            },
        );
        if !session_id.is_empty() {
            self.set_session_state(session_id, "waiting_input").await;
        }
        self.events.emit(json!({
            "type": "chat.question_request",
            "sessionId": session_id,
            "question": spec
        }));

        let answer = rx.await.unwrap_or(json!({ "cancelled": true }));
        self.pending_questions.lock().await.remove(&request_id);
        self.events.emit(json!({
            "type": "chat.question_resolved",
            "sessionId": session_id,
            "requestId": request_id
        }));
        if !session_id.is_empty() {
            self.set_session_state(session_id, "running").await;
        }
        Ok(answer)
    }

    pub async fn respond_question(&self, body: &Value) -> Result<Value, String> {
        let req_id = body
            .get("requestId")
            .and_then(|v| v.as_str())
            .ok_or("缺少 requestId")?;
        let pending = self
            .pending_questions
            .lock()
            .await
            .remove(req_id)
            .ok_or("提问卡片已失效或已回答")?;
        if let Some(tx) = pending.tx.lock().await.take() {
            let _ = tx.send(body.clone());
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn query_quota(&self, engine: &str, provider_id: &str) -> Value {
        if engine == "openai" {
            let store = self.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
            let prov = if !provider_id.is_empty() {
                store.get("providers").and_then(|p| p.get(provider_id)).cloned()
            } else {
                store.get("providers").and_then(|p| p.as_object()).and_then(|m| m.values().next().cloned())
            };
            if let Some(p) = prov {
                let base_url = p.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("");
                let api_fmt = normalize_api_format(p.get("apiFormat").and_then(|v| v.as_str()).unwrap_or("openai"));
                let pname = p.get("name").and_then(|v| v.as_str()).unwrap_or("供应商");
                if api_fmt == "workbuddy" {
                    return query_workbuddy_credits(pname, base_url).await;
                }
                if base_url.to_lowercase().contains("deepseek") {
                    let pid = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let key = self.secrets.get(&provider_secret_key(pid));
                    return query_deepseek_balance(pname, base_url, &key).await;
                }
            }
            return json!({ "ok": false, "engine": "openai", "message": "该供应商暂不支持余额查询" });
        }
        if engine == "codex" {
            return query_codex_quota_local();
        }
        query_agy_quota().await
    }

    pub async fn shutdown(&self) {
        *self.agy_connected.lock().await = false;
        *self.agy_connecting.lock().await = false;
        *self.agy_stdin.lock().await = None;
        if let Some(mut c) = self.agy_child.lock().await.take() {
            let _ = c.kill().await;
        }
        let mut aborts = self.active_aborts.lock().await;
        for (_, h) in aborts.drain() {
            h.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_acp_permission_options_camel_and_snake() {
        let raw = json!([
            { "option_id": "allow_once", "label": "Allow once", "kind": "allow_once" },
            { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
        ]);
        let opts = normalize_permission_options(Some(&raw));
        assert_eq!(opts.len(), 2);
        assert_eq!(opts[0]["optionId"], "allow_once");
        assert_eq!(opts[0]["name"], "Allow once");
        assert_eq!(opts[0]["kind"], "allow_once");
        assert_eq!(opts[1]["optionId"], "reject_once");
        assert_eq!(opts[1]["name"], "Reject");
    }

    #[test]
    fn normalizes_ui_image_and_file_attachments() {
        let raw = vec![
            json!({ "kind": "image", "name": "shot.png", "mimeType": "image/png", "data": "iVBORw0KGgo=" }),
            json!({ "kind": "file", "name": "runtime.rs", "path": "rust/crates/epoch-providers/src/runtime.rs" }),
        ];
        let out = normalize_ui_attachments(&raw);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["dataUrl"], "data:image/png;base64,iVBORw0KGgo=");
        assert_eq!(out[1]["path"], "rust/crates/epoch-providers/src/runtime.rs");
    }

    #[test]
    fn resolves_dynamic_agy_reasoning_config_option() {
        let co = json!([
            { "id": "model", "name": "Model", "options": [{ "value": "gemini-4-neon", "name": "Gemini Neon" }] },
            { "id": "thought_level", "name": "Thinking Level", "options": [
                { "value": "low", "name": "Low" },
                { "value": "medium", "name": "Medium" },
                { "value": "high", "name": "High" }
            ]}
        ]);
        assert_eq!(
            resolve_agy_reasoning_option(Some(&co), "medium"),
            Some(("thought_level".into(), "medium".into()))
        );
        assert_eq!(
            resolve_agy_reasoning_option(Some(&co), "HIGH"),
            Some(("thought_level".into(), "high".into()))
        );
        assert_eq!(resolve_agy_reasoning_option(Some(&co), "nonexistent"), None);
    }

    #[tokio::test]
    async fn promote_queued_prompt_emits_queue_updated_and_returns_remaining() {
        let tmp = std::env::temp_dir().join(format!("epoch-queue-test-{}", new_uuid_like()));
        let _ = fs::create_dir_all(&tmp);
        let store = SqliteStore::open(&tmp.join("epoch.db")).unwrap();
        let secrets = SecretsStore::new(&tmp);
        let events = ProviderEventBus::default();
        let mut rx = events.subscribe();
        let rt = EpochRuntime::new(tmp.clone(), store, secrets, events, true);

        let sid = "agy:local:demo-q";
        {
            let mut qmap = rt.queued_prompts.lock().await;
            qmap.insert(
                sid.into(),
                vec![
                    QueuedPrompt { queue_id: "q-1".into(), prompt: "first".into(), attachments: vec![], resources: vec![] },
                    QueuedPrompt { queue_id: "q-2".into(), prompt: "second".into(), attachments: vec![], resources: vec![] },
                ],
            );
        }

        let res = rt.promote_queued_prompt(sid, "q-1").await.unwrap();
        assert_eq!(res["queuedPrompts"].as_array().unwrap().len(), 1);
        assert_eq!(res["queuedPrompts"][0]["queueId"], "q-2");

        let mut saw_queue_updated = false;
        while let Ok(ev) = rx.try_recv() {
            if ev.get("type").and_then(|v| v.as_str()) == Some("chat.queue_updated") {
                assert_eq!(ev["sessionId"], sid);
                assert_eq!(ev["queuedPrompts"].as_array().unwrap().len(), 1);
                assert_eq!(ev["queuedPrompts"][0]["queueId"], "q-2");
                saw_queue_updated = true;
                break;
            }
        }
        assert!(saw_queue_updated, "promote_queued_prompt must emit chat.queue_updated");

        let _ = rt.interrupt(sid).await;
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_acp_elicitation_schema_and_maps_typed_answers() {
        let params = json!({
            "message": "The agent has 2 questions.",
            "requestedSchema": {
                "type": "object",
                "required": ["q1", "q2"],
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "订单范围包含哪些类型？",
                        "oneOf": [
                            { "const": "all", "title": "(Recommended) 全部订单" },
                            { "const": "unmanned", "title": "仅无人门店订单" }
                        ]
                    },
                    "q2": {
                        "type": "array",
                        "title": "需要返回哪些字段？",
                        "items": {
                            "type": "string",
                            "enum": ["status", "amount", "store"],
                            "enumNames": ["订单状态", "实付金额", "门店名称"]
                        }
                    }
                }
            }
        });
        let qs = elicitation_schema_to_questions(&params);
        let arr = qs.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["id"], "q1");
        assert_eq!(arr[0]["freeTextOnly"], false);
        assert_eq!(arr[0]["multiSelect"], false);
        assert_eq!(arr[0]["options"].as_array().unwrap().len(), 2);
        assert_eq!(arr[1]["id"], "q2");
        assert_eq!(arr[1]["multiSelect"], true);
        assert_eq!(arr[1]["options"][1]["label"], "实付金额");

        let content = map_answers_to_elicitation_content(
            &qs,
            Some(&json!({
                "q1": { "value": "all", "custom": "", "customActive": false },
                "q2": { "selected": ["status", "store"], "custom": "时间", "customActive": true }
            })),
        );
        assert_eq!(content["q1"], "all");
        assert_eq!(content["q2"], json!(["status", "store", "时间"]));
    }

    #[test]
    fn folds_acp_optional_other_companion_fields_into_parent_question() {
        let params = json!({
            "message": "The agent has 2 questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "你说的「没反应」是哪种操作？",
                        "enum": ["hotkey", "close_btn"]
                    },
                    "q1_other": {
                        "type": "string",
                        "title": "Other",
                        "description": "Optional free-form answer to: 你说的「没反应」是哪种操作？"
                    },
                    "q2": {
                        "type": "string",
                        "title": "你目前设置的是什么键？",
                        "enum": ["alt_q", "custom"]
                    },
                    "q2_other": {
                        "type": "string",
                        "title": "Other",
                        "description": "Optional free-form answer to: 你目前设置的是什么键？"
                    }
                }
            }
        });
        let qs = elicitation_schema_to_questions(&params);
        let arr = qs.as_array().unwrap();
        assert_eq!(arr.len(), 2, "companion Other fields must not inflate question count");
        assert_eq!(arr[0]["otherFieldId"], "q1_other");
        assert_eq!(arr[1]["otherFieldId"], "q2_other");

        let mapped = map_answers_to_elicitation_content(
            &qs,
            Some(&json!({
                "q1": { "value": "hotkey", "custom": "", "customActive": false },
                "q2": { "value": null, "custom": "Ctrl+Shift+Q", "customActive": true }
            })),
        );
        assert_eq!(mapped["q1"], "hotkey");
        assert!(mapped.get("q1_other").is_none());
        assert_eq!(mapped["q2_other"], "Ctrl+Shift+Q");
    }

    #[test]
    fn builds_external_mcp_acp_entries_with_secrets_and_skips_disabled_or_collision() {
        let dir = tempfile::tempdir().unwrap();
        let store = SqliteStore::open(dir.path()).unwrap();
        let secrets = SecretsStore::new(dir.path());
        secrets.set(&mcp_env_secret_key("mcp-sls", "SLS_TOKEN"), "secret-xyz").unwrap();
        let rt = EpochRuntime::new(
            dir.path().to_path_buf(),
            store,
            secrets,
            ProviderEventBus::default(),
            true,
        );
        let store_val = json!({
            "mcpServers": {
                "mcp-sls": {
                    "id": "mcp-sls",
                    "name": "SLS日志",
                    "transport": "stdio",
                    "command": "node",
                    "args": ["sls.js"],
                    "envKeys": ["SLS_TOKEN"],
                    "enabled": true
                },
                "mcp-http": {
                    "id": "mcp-http",
                    "name": "Remote Docs",
                    "transport": "http",
                    "url": "https://example.com/mcp",
                    "enabled": true
                },
                "mcp-off": {
                    "id": "mcp-off",
                    "name": "Disabled",
                    "transport": "stdio",
                    "command": "node",
                    "enabled": false
                },
                "mcp-dup": {
                    "id": "mcp-dup",
                    "name": "dev_epoch",
                    "transport": "stdio",
                    "command": "node",
                    "enabled": true
                }
            }
        });
        let entries = rt.build_external_mcp_entries_acp(
            &[
                "mcp-sls".into(),
                "mcp-http".into(),
                "mcp-off".into(),
                "mcp-dup".into(),
            ],
            &store_val,
        );
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0]["command"], "node");
        assert_eq!(entries[0]["env"], json!([{ "name": "SLS_TOKEN", "value": "secret-xyz" }]));
        assert_eq!(entries[1]["type"], "http");
        assert_eq!(entries[1]["url"], "https://example.com/mcp");
        assert_eq!(entries[2]["name"], "mcp_dup");
    }

    #[test]
    fn recognizes_full_auto_modes_for_mcp_auto_approval() {
        assert!(is_full_auto_mode("auto"));
        assert!(is_full_auto_mode("Auto"));
        assert!(is_full_auto_mode("yolo"));
        assert!(is_full_auto_mode("full_auto"));
        assert!(!is_full_auto_mode("auto_edit"));
        assert!(!is_full_auto_mode("default"));
        assert!(!is_full_auto_mode("plan"));
        assert!(!is_full_auto_mode(""));
        assert!(is_external_mcp_permission_call("alibabacloud_sls", "sls_resolve_logstores"));
        assert!(!is_external_mcp_permission_call("", "sls_resolve_logstores"));
        assert!(!is_external_mcp_permission_call("dev_epoch_workbench", "wb_delete_rule"));
        assert!(!is_external_mcp_permission_call("dev_epoch_workbench_83b45cd6", "wb_get_session_overview"));
        assert!(!is_external_mcp_permission_call("dev_epoch", "delegate_task"));
        assert!(!is_external_mcp_permission_call("dev_epoch_ab12cd34", "list_specialists"));
        assert!(is_workbench_mcp_server("dev_epoch_workbench"));
        assert!(is_workbench_mcp_server("dev_epoch_workbench_83b45cd6"));
        assert!(!is_workbench_mcp_server("dev_epoch_ab12cd34"));
        assert!(is_builtin_merge_mcp_server("dev_epoch"));
        assert!(is_builtin_merge_mcp_server("dev_epoch_ab12cd34"));
        assert!(!is_builtin_merge_mcp_server("dev_epoch_workbench_83b45cd6"));
    }

    #[test]
    fn workbench_mcp_permission_gates_destructive_and_readonly_properly() {
        assert!(should_auto_approve_workbench_mcp("readonly", "wb_list_sessions", None));
        assert!(!should_auto_approve_workbench_mcp("readonly", "wb_update_session_meta", None));
        assert!(should_auto_approve_workbench_mcp("auto", "wb_update_session_meta", None));
        assert!(should_auto_approve_workbench_mcp("auto", "wb_upsert_orchestrator", None));
        assert!(!should_auto_approve_workbench_mcp("auto", "wb_delete_session", None));
        assert!(!should_auto_approve_workbench_mcp("auto", "wb_delete_rule", None));
        assert!(!should_auto_approve_workbench_mcp("auto", "wb_delete_agent", None));
        assert!(!should_auto_approve_workbench_mcp("auto", "wb_delete_orchestrator", None));
        assert!(should_auto_approve_workbench_mcp(
            "auto",
            "wb_manage_category",
            Some(&json!({ "action": "add" }))
        ));
        assert!(!should_auto_approve_workbench_mcp(
            "auto",
            "wb_manage_category",
            Some(&json!({ "action": "remove" }))
        ));
        assert!(!should_auto_approve_workbench_mcp("off", "wb_list_sessions", None));
    }
}
