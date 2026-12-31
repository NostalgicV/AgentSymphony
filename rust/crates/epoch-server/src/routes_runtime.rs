use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::watch;

use epoch_core::rules::resolve_project_active_rules;
use epoch_core::workspace_tools::get_workspace_diff;
use epoch_core::worktree::{
    apply_worktree_to_repo, create_worktree, get_worktree_diff, remove_worktree, WorktreeInfo,
};
use epoch_orch::assembly::{
    build_assembly_hub_guide, extract_session_assembly, normalize_assembly_input,
    resolve_effective_assembly,
};
use epoch_orch::presets::{
    build_orchestrator_hub_guide, builtin_orchestrator_presets, builtin_specialist_presets,
    intensity_meta, normalize_agent_input, normalize_orchestrator_input, provider_templates,
    task_meta,
};
use epoch_orch::shared_context::{
    build_shared_context_entries, build_shared_context_json, extract_mentioned_files,
    format_shared_context_prompt, resolve_hub_topic,
};
use epoch_orch::{
    check_delegation_guard, compute_adaptive_delegation_timeout, truncate_for_hub_summary,
};
use epoch_providers::codex_runner::probe_codex_version;
use epoch_providers::mcp_pool::mcp_env_secret_key;
use epoch_providers::openai_compat::{
    normalize_api_format, normalize_custom_headers, provider_secret_key, test_openai_provider,
};
use epoch_providers::runtime::{new_uuid_like, parse_session_key};
use epoch_providers::workbuddy::probe_workbuddy_model_with_key;

use crate::routes_assembly::apply_session_assembly_core;
use crate::{check_api_auth, AppState, LiveDelegation};

fn is_hidden_relay_slot(store: &Value, id: &str) -> bool {
    store
        .get("sessions")
        .and_then(|s| s.get(id))
        .and_then(|b| b.get("hiddenByRelay"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

pub(crate) fn resolve_active_backend_id(store: &Value, outer_id: &str) -> String {
    store
        .get("sessions")
        .and_then(|s| s.get(outer_id))
        .and_then(|b| b.get("activeBackend"))
        .and_then(|a| a.get("sessionId"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| outer_id.to_string())
}

pub(crate) fn resolve_outer_session_id(store: &Value, maybe_slot_id: &str) -> String {
    store
        .get("sessions")
        .and_then(|s| s.get(maybe_slot_id))
        .and_then(|b| b.get("relayHostId"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| maybe_slot_id.to_string())
}

fn short_engine_label(engine: &str, provider_name: &str, model: &str) -> String {
    let base = if !provider_name.trim().is_empty() {
        provider_name.trim().to_string()
    } else {
        match engine {
            "agy" => "Antigravity".to_string(),
            "codex" => "Codex".to_string(),
            "openai" => "API".to_string(),
            other => other.to_string(),
        }
    };
    if model.trim().is_empty() {
        base
    } else {
        format!("{base} · {}", model.trim())
    }
}

fn build_hub_relay_packet(
    topic: &str,
    recent_messages: &[Value],
    acceptance: Option<&Value>,
    delegations: &[Value],
    from_label: &str,
    to_label: &str,
) -> String {
    let mut lines = vec![
        "# 会话接力简报（原对话内切换引擎/中枢）".to_string(),
        format!("当前已从 **{from_label}** 无缝切换至 **{to_label}**，以下为原对话关键状态，请直接无缝承接并避免重复已完成工作。"),
    ];
    if !topic.trim().is_empty() {
        lines.push(format!("\n## 当前需求主题\n{}", topic.trim()));
    }
    if let Some(acc) = acceptance {
        if let Some(items) = acc.get("items").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
            lines.push("\n## 当前验收清单状态".into());
            for it in items {
                let st = it.get("status").and_then(|v| v.as_str()).unwrap_or("pending");
                let label = it.get("label").and_then(|v| v.as_str()).unwrap_or("");
                let note = it.get("note").and_then(|v| v.as_str()).unwrap_or("");
                let mark = match st {
                    "passed" => "✅",
                    "failed" => "❌",
                    "in_progress" => "🔄",
                    "skipped" => "⏭",
                    _ => "⬜",
                };
                if note.is_empty() {
                    lines.push(format!("- {mark} {label} ({st})"));
                } else {
                    lines.push(format!("- {mark} {label} ({st}) — {note}"));
                }
            }
        }
    }
    let running_dels: Vec<&Value> = delegations
        .iter()
        .filter(|d| d.get("status").and_then(|v| v.as_str()) == Some("running"))
        .collect();
    if !running_dels.is_empty() {
        lines.push("\n## 正在后台执行的专精任务（切勿重复派单，直接调用 wait_delegation）".into());
        for d in running_dels {
            let rid = d.get("runId").or_else(|| d.get("id")).and_then(|v| v.as_str()).unwrap_or("");
            let name = d.get("agentName").and_then(|v| v.as_str()).unwrap_or("专精");
            let brief: String = d.get("brief").and_then(|v| v.as_str()).unwrap_or("").chars().take(120).collect();
            lines.push(format!("- `runId={rid}` · {name} · {brief}"));
        }
    }
    let active_wts: Vec<&Value> = delegations
        .iter()
        .filter(|d| d.get("worktree").and_then(|w| w.get("status")).and_then(|v| v.as_str()) == Some("active"))
        .collect();
    if !active_wts.is_empty() {
        lines.push("\n## 待合入/审阅的独立 Git Worktree".into());
        for d in active_wts {
            let wt = &d["worktree"];
            let br = wt.get("branch").and_then(|v| v.as_str()).unwrap_or("");
            let files = wt.get("totalFiles").and_then(|v| v.as_u64()).unwrap_or(0);
            lines.push(format!("- 分支 `{br}`（{files} 个文件变更）"));
        }
    }
    let done_dels: Vec<&Value> = delegations
        .iter()
        .filter(|d| {
            let st = d.get("status").and_then(|v| v.as_str()).unwrap_or("");
            st == "completed" || st == "failed"
        })
        .rev()
        .take(5)
        .collect();
    if !done_dels.is_empty() {
        lines.push("\n## 近期已完成专精结论摘要".into());
        for d in done_dels.into_iter().rev() {
            let name = d.get("agentName").and_then(|v| v.as_str()).unwrap_or("专精");
            let st = d.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let sum_raw = d.get("summary").or_else(|| d.get("error")).and_then(|v| v.as_str()).unwrap_or("");
            let sum: String = sum_raw.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(280).collect();
            lines.push(format!("- [{st}] {name}：{sum}"));
        }
    }
    let tail_msgs: Vec<&Value> = recent_messages
        .iter()
        .filter(|m| {
            let r = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
            (r == "user" || r == "assistant")
                && !m.get("text").and_then(|v| v.as_str()).unwrap_or("").trim().is_empty()
        })
        .rev()
        .take(6)
        .collect();
    if !tail_msgs.is_empty() {
        lines.push("\n## 切换前最近对话摘录".into());
        for m in tail_msgs.into_iter().rev() {
            let role = if m.get("role").and_then(|v| v.as_str()) == Some("user") { "用户" } else { "助手" };
            let txt: String = m
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(400)
                .collect();
            lines.push(format!("- **{role}**：{txt}"));
        }
    }
    lines.join("\n")
}

fn stitch_relay_segments(
    segments: &[Value],
    slot_messages: &HashMap<String, Vec<Value>>,
    root_session_id: &str,
) -> Vec<Value> {
    if segments.is_empty() {
        return slot_messages.get(root_session_id).cloned().unwrap_or_default();
    }
    let mut out: Vec<Value> = Vec::new();
    let mut consumed: HashMap<String, usize> = HashMap::new();
    // Legacy relay segments recorded `fromCursor`/`toCursor` from raw runtime messages before
    // `hydrate_fork_history` prepended inherited parent messages to `root_session_id`.
    let root_inherited_len = slot_messages
        .get(root_session_id)
        .map(|msgs| {
            msgs.iter()
                .take_while(|m| m.get("inherited").and_then(|v| v.as_bool()) == Some(true))
                .count()
        })
        .unwrap_or(0);
    for (idx, seg) in segments.iter().enumerate() {
        let from_sid = seg.get("fromSessionId").and_then(|v| v.as_str()).unwrap_or("");
        let to_sid = seg.get("toSessionId").and_then(|v| v.as_str()).unwrap_or("");
        let includes_inherited = seg
            .get("includesInherited")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let from_cursor = seg.get("fromCursor").and_then(|v| v.as_u64()).map(|n| {
            let raw = n as usize;
            if !includes_inherited && from_sid == root_session_id {
                raw.saturating_add(root_inherited_len)
            } else {
                raw
            }
        });
        if let Some(src) = slot_messages.get(from_sid) {
            let start = *consumed.get(from_sid).unwrap_or(&0);
            let end = from_cursor.unwrap_or(src.len()).min(src.len());
            if start < end {
                for (m_i, m) in src[start..end].iter().enumerate() {
                    let mut item = m.clone();
                    if let Some(orig_id) = item.get("itemId").and_then(|v| v.as_str()).map(String::from) {
                        if !orig_id.starts_with("rseg-") {
                            item["itemId"] = json!(format!("rseg-{idx}-{m_i}-{orig_id}"));
                        }
                    }
                    item["seq"] = json!(out.len() + 1);
                    out.push(item);
                }
                consumed.insert(from_sid.to_string(), end);
            }
        }
        let from_label = seg.get("fromLabel").and_then(|v| v.as_str()).unwrap_or("原模型");
        let to_label = seg.get("toLabel").and_then(|v| v.as_str()).unwrap_or("新模型");
        let seg_id = seg.get("id").and_then(|v| v.as_str()).unwrap_or("seg");
        out.push(json!({
            "itemId": format!("relay-sep-{seg_id}"),
            "seq": out.len() + 1,
            "role": "system",
            "kind": "relay_divider",
            "fromLabel": from_label,
            "toLabel": to_label,
            "text": format!("已从 {from_label} 切换至 {to_label}"),
            "at": seg.get("at").cloned().unwrap_or_else(|| json!("")),
        }));
        if let Some(to_cursor_raw) = seg.get("toCursor").and_then(|v| v.as_u64()) {
            let to_cursor = if !includes_inherited && to_sid == root_session_id {
                (to_cursor_raw as usize).saturating_add(root_inherited_len)
            } else {
                to_cursor_raw as usize
            };
            consumed.entry(to_sid.to_string()).or_insert(to_cursor);
        }
    }
    if let Some(last) = segments.last() {
        let last_sid = last.get("toSessionId").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(src) = slot_messages.get(last_sid) {
            let start = *consumed.get(last_sid).unwrap_or(&0);
            if start < src.len() {
                for (m_i, m) in src[start..].iter().enumerate() {
                    let mut item = m.clone();
                    if let Some(orig_id) = item.get("itemId").and_then(|v| v.as_str()).map(String::from) {
                        if !orig_id.starts_with("rseg-last-") {
                            item["itemId"] = json!(format!("rseg-last-{m_i}-{orig_id}"));
                        }
                    }
                    item["seq"] = json!(out.len() + 1);
                    out.push(item);
                }
            }
        }
    }
    out
}

fn extract_msg_ts_ms(msg: &Value) -> Option<u64> {
    for k in ["time", "at"] {
        if let Some(v) = msg.get(k) {
            if let Some(n) = v.as_u64() {
                if n > 0 {
                    return Some(n);
                }
            }
            if let Some(s) = v.as_str() {
                let trimmed = s.trim();
                if let Ok(n) = trimmed.parse::<u64>() {
                    if n > 0 {
                        return Some(n);
                    }
                }
                // Parse ISO-8601 UTC `YYYY-MM-DDTHH:MM:SS(.mmm)?Z` cleanly without external chrono crate
                if trimmed.len() >= 19 && trimmed.as_bytes().get(10) == Some(&b'T') {
                    let y: i64 = trimmed[0..4].parse().ok()?;
                    let mo: i64 = trimmed[5..7].parse().ok()?;
                    let d: i64 = trimmed[8..10].parse().ok()?;
                    let hh: i64 = trimmed[11..13].parse().ok()?;
                    let mm: i64 = trimmed[14..16].parse().ok()?;
                    let ss: i64 = trimmed[17..19].parse().ok()?;
                    // Howard Hinnant's civil-to-days algorithm
                    let y_adj = y - if mo <= 2 { 1 } else { 0 };
                    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
                    let yoe = y_adj - era * 400;
                    let doy = (153 * (mo + if mo > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
                    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
                    let days = era * 146_097 + doe - 719_468;
                    let secs = days * 86_400 + hh * 3600 + mm * 60 + ss;
                    if secs > 0 {
                        return Some((secs as u64) * 1000);
                    }
                }
            }
        }
    }
    None
}

/// Interleave persisted `assemblyHistory` records into `messages` as `assembly_divider`
/// timeline separators, anchored immediately after `afterTurnId` (or by timestamp fallback).
pub(crate) fn inject_assembly_dividers(messages: Vec<Value>, history: &[Value]) -> Vec<Value> {
    if history.is_empty() {
        return messages;
    }
    let msg_len = messages.len();
    let mut last_idx_by_turn: HashMap<String, usize> = HashMap::new();
    for (idx, m) in messages.iter().enumerate() {
        if let Some(tid) = m.get("turnId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            last_idx_by_turn.insert(tid.to_string(), idx);
        }
    }

    let mut buckets: HashMap<usize, Vec<Value>> = HashMap::new();
    for (ev_i, ev) in history.iter().enumerate() {
        let Some(text) = ev.get("text").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let after_tid = ev.get("afterTurnId").and_then(|v| v.as_str()).unwrap_or("").trim();
        let ev_at = ev.get("at").and_then(|v| v.as_u64()).unwrap_or(0);

        let anchor = if !after_tid.is_empty() {
            if let Some(&last_idx) = last_idx_by_turn.get(after_tid) {
                last_idx + 1
            } else if ev_at > 0 {
                messages
                    .iter()
                    .position(|m| extract_msg_ts_ms(m).map(|t| t > ev_at).unwrap_or(false))
                    .unwrap_or(msg_len)
            } else {
                msg_len
            }
        } else if ev_at > 0 {
            messages
                .iter()
                .position(|m| extract_msg_ts_ms(m).map(|t| t > ev_at).unwrap_or(false))
                .unwrap_or(msg_len)
        } else {
            msg_len
        };

        let ev_id = ev
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("asm-{ev_i}"));
        let divider = json!({
            "itemId": format!("asm-div-{ev_id}"),
            "role": "system",
            "kind": "assembly_divider",
            "time": ev_at,
            "text": text,
            "fromMode": ev.get("fromMode").cloned().unwrap_or_else(|| json!("")),
            "toMode": ev.get("toMode").cloned().unwrap_or_else(|| json!("")),
            "fromLabel": ev.get("fromLabel").cloned().unwrap_or_else(|| json!("")),
            "toLabel": ev.get("toLabel").cloned().unwrap_or_else(|| json!("")),
            "addedSpecialists": ev.get("addedSpecialists").cloned().unwrap_or_else(|| json!([])),
            "removedSpecialists": ev.get("removedSpecialists").cloned().unwrap_or_else(|| json!([])),
            "activeSpecialists": ev.get("activeSpecialists").cloned().unwrap_or_else(|| json!([])),
            "addedMcps": ev.get("addedMcps").cloned().unwrap_or_else(|| json!([])),
            "removedMcps": ev.get("removedMcps").cloned().unwrap_or_else(|| json!([])),
            "activeMcps": ev.get("activeMcps").cloned().unwrap_or_else(|| json!([])),
            "delegationMode": ev.get("delegationMode").cloned().unwrap_or_else(|| json!("")),
            "allowWrite": ev.get("allowWrite").cloned().unwrap_or_else(|| json!(true)),
            "hubLabel": ev.get("hubLabel").cloned().unwrap_or_else(|| json!("")),
        });
        buckets.entry(anchor).or_default().push(divider);
    }

    let mut out = Vec::with_capacity(msg_len + history.len());
    for (idx, mut m) in messages.into_iter().enumerate() {
        if let Some(divs) = buckets.remove(&idx) {
            for mut d in divs {
                d["seq"] = json!(out.len() + 1);
                out.push(d);
            }
        }
        m["seq"] = json!(out.len() + 1);
        out.push(m);
    }
    if let Some(tail_divs) = buckets.remove(&msg_len) {
        for mut d in tail_divs {
            d["seq"] = json!(out.len() + 1);
            out.push(d);
        }
    }
    out
}

fn now_iso_utc() -> String {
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

pub(crate) fn bad_req(msg: impl Into<String>) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": msg.into() }))).into_response()
}

fn safe_key(k: &str) -> Result<String, String> {
    let t = k.trim();
    if matches!(t, "__proto__" | "constructor" | "prototype") {
        return Err("不允许的标识符".into());
    }
    Ok(t.to_string())
}

// =========================================================================
// State, Engines, Projects, Statuses, Quota, Conversation
// =========================================================================

#[derive(Deserialize)]
pub struct StateQuery {
    pub fresh: Option<String>,
}

fn is_non_terminal_delegation_status(status: &str) -> bool {
    matches!(status, "running" | "queued" | "waiting_approval" | "waiting_input")
}

pub fn normalize_delegation_snapshot(record: &mut Value, active_ids: &HashSet<String>) {
    let Some(obj) = record.as_object_mut() else { return };
    let status = obj.get("status").and_then(|v| v.as_str()).unwrap_or("");
    if !is_non_terminal_delegation_status(status) {
        return;
    }
    let run_id = obj
        .get("id")
        .or_else(|| obj.get("runId"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !run_id.is_empty() && active_ids.contains(run_id) {
        return;
    }
    let fallback_ts = obj
        .get("completedAt")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| obj.get("finishedAt").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
        .or_else(|| obj.get("startedAt").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
        .map(|s| s.to_string())
        .unwrap_or_else(now_iso_utc);
    obj.insert("status".into(), json!("failed"));
    obj.insert("completedAt".into(), json!(fallback_ts));
    obj.insert("progressText".into(), json!("上次委派因重启或中断未完成"));
    if obj.get("error").map(|v| v.is_null()).unwrap_or(true) {
        obj.insert("error".into(), json!("应用重启或连接中断，上次委派任务已终止"));
    }
    obj.insert("staleReconciled".into(), json!(true));
}

pub async fn reconcile_stale_delegations(state: &AppState) -> usize {
    let active_ids: HashSet<String> = state.active_runs.active_run_ids().await.into_iter().collect();
    let mut reconciled = 0usize;
    let _ = state.store.update_store(|st| {
        let Some(map) = st.get_mut("delegations").and_then(|v| v.as_object_mut()) else {
            return Ok(());
        };
        for (key, rec) in map.iter_mut() {
            let status = rec.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if !is_non_terminal_delegation_status(status) {
                continue;
            }
            let run_id = rec
                .get("id")
                .or_else(|| rec.get("runId"))
                .and_then(|v| v.as_str())
                .unwrap_or(key.as_str());
            if active_ids.contains(run_id) || active_ids.contains(key) {
                continue;
            }
            normalize_delegation_snapshot(rec, &active_ids);
            reconciled += 1;
        }
        Ok(())
    });
    reconciled
}

pub async fn handle_get_state(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<StateQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let fresh = params.fresh.as_deref() == Some("1");
    let mut store = match state.store.read_fresh_snapshot() {
        Ok(s) => s,
        Err(e) => return bad_req(e.to_string()),
    };
    let active_delegation_ids = state.active_runs.active_run_ids().await;
    let active_delegation_set: HashSet<String> = active_delegation_ids.iter().cloned().collect();
    if let Some(dels) = store.get_mut("delegations").and_then(|v| v.as_object_mut()) {
        for rec in dels.values_mut() {
            normalize_delegation_snapshot(rec, &active_delegation_set);
        }
    }

    let (catalog_sessions, warning, warming) = state.runtime.list_all_sessions(fresh).await;

    let deleted_ids: HashSet<String> = store
        .get("sessionPrefs")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .filter(|(_, pref)| pref.get("deleted").and_then(|v| v.as_bool()) == Some(true))
                .map(|(k, _)| k.clone())
                .collect()
        })
        .unwrap_or_default();

    let mut by_id: HashMap<String, Value> = HashMap::new();
    for s in catalog_sessions {
        let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if id.is_empty() || deleted_ids.contains(&id) || is_hidden_relay_slot(&store, &id) {
            continue;
        }
        by_id.insert(id, s);
    }

    if let Some(bindings) = store.get("sessions").and_then(|v| v.as_object()) {
        for (id, binding) in bindings {
            if deleted_ids.contains(id) || is_hidden_relay_slot(&store, id) {
                continue;
            }
            let (prov, host, native_id) = parse_session_key(id);
            let row = by_id.entry(id.clone()).or_insert_with(|| {
                json!({
                    "id": id,
                    "cwd": binding.get("project").cloned().unwrap_or_else(|| json!("")),
                    "title": binding.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(&native_id),
                    "createdAt": 0,
                    "updatedAt": 0,
                    "state": "idle",
                    "engine": prov,
                    "unavailable": !warming && prov == "legacy",
                    "ref": binding.get("ref").cloned().unwrap_or_else(|| json!({ "provider": prov, "hostId": host, "nativeId": native_id }))
                })
            });
            if row.get("cwd").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                if let Some(p) = binding.get("project").and_then(|v| v.as_str()) {
                    row["cwd"] = json!(p);
                }
            }
            let cur_title = row.get("title").and_then(|v| v.as_str()).unwrap_or("");
            if cur_title.is_empty() || cur_title == "未命名对话" {
                if let Some(bt) = binding.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    row["title"] = json!(bt);
                }
            }
        }
    }

    // Apply persisted user custom titles & active relay backend overlay
    let mut relay_backend_ids: Vec<(String, String)> = Vec::new();
    let prefs = store.get("sessionPrefs").and_then(|v| v.as_object());
    for (id, row) in &mut by_id {
        if let Some(t) = prefs
            .and_then(|p| p.get(id))
            .and_then(|p| p.get("title"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            row["title"] = json!(t);
        }
        if let Some(ab) = store
            .get("sessions")
            .and_then(|s| s.get(id))
            .and_then(|b| b.get("activeBackend"))
            .filter(|v| v.is_object())
        {
            row["activeBackend"] = ab.clone();
            if let Some(eng) = ab.get("engine").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                row["engine"] = json!(eng);
            }
            if let Some(m) = ab.get("model").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                row["model"] = json!(m);
            }
            if let Some(bsid) = ab.get("sessionId").and_then(|v| v.as_str()).filter(|s| !s.is_empty() && *s != id.as_str()) {
                relay_backend_ids.push((id.clone(), bsid.to_string()));
            }
        }
    }
    // Overlay live status from activeBackend relay slot (and binding-only sessions) onto outer sidebar row
    let mut status_lookup_ids: Vec<String> = relay_backend_ids.iter().map(|(_, b)| b.clone()).collect();
    for (id, row) in &by_id {
        if row.get("state").and_then(|v| v.as_str()).unwrap_or("idle") == "idle" {
            status_lookup_ids.push(id.clone());
        }
    }
    if !status_lookup_ids.is_empty() {
        let live_val = state.runtime.get_statuses(&status_lookup_ids).await;
        if let Some(status_map) = live_val.get("statuses").and_then(|v| v.as_object()) {
            for (outer_id, row) in &mut by_id {
                if let Some(st) = status_map.get(outer_id).and_then(|v| v.get("state")).and_then(|v| v.as_str()) {
                    if st != "idle" {
                        row["state"] = json!(st);
                    }
                }
            }
            for (outer_id, backend_sid) in relay_backend_ids {
                if let Some(st) = status_map.get(&backend_sid).and_then(|v| v.get("state")).and_then(|v| v.as_str()) {
                    if let Some(row) = by_id.get_mut(&outer_id) {
                        if st != "idle" || row.get("state").and_then(|v| v.as_str()).unwrap_or("idle") == "idle" {
                            row["state"] = json!(st);
                        }
                    }
                }
            }
        }
    }

    let mut sessions: Vec<Value> = by_id.into_values().collect();
    sessions.sort_by(|a, b| {
        let bu = b.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
        let au = a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
        bu.cmp(&au)
    });

    let statuses = store.get("statuses").cloned().unwrap_or_else(|| json!([]));
    let engines = state.runtime.engine_status().await;

    Json(json!({
        "store": store,
        "sessions": sessions,
        "statuses": statuses,
        "statusLabels": { "open": "打开", "review": "评审", "coding": "编码", "integration": "联调", "testing": "测试", "release": "上线" },
        "warning": warning,
        "partial": false,
        "warming": warming,
        "storePath": state.store.db_path().to_string_lossy().to_string(),
        "capabilities": { "fork": "hybrid", "merge": true, "streaming": true, "runtime": "pure-rust" },
        "activeDelegationIds": active_delegation_ids,
        "engines": engines
    }))
    .into_response()
}

pub async fn handle_get_engines(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    Json(json!({ "engines": state.runtime.engine_status().await })).into_response()
}

pub async fn handle_engines_reconnect(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match state.runtime.reconnect_agy().await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}

#[derive(Deserialize)]
pub struct IdQuery {
    pub id: Option<String>,
}

pub async fn handle_get_projects(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<IdQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let cwd = params.id.unwrap_or_default().trim().to_string();
    let can_create = !cwd.is_empty() && Path::new(&cwd).is_dir();
    Json(json!({
        "cwd": cwd,
        "canCreate": can_create,
        "message": if can_create { "" } else { "目录不存在或不是有效工作区路径" }
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct StatusesQuery {
    pub ids: Option<String>,
}

pub async fn handle_get_statuses(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<StatusesQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let ids: Vec<String> = params
        .ids
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    Json(state.runtime.get_statuses(&ids).await).into_response()
}

#[derive(Deserialize)]
pub struct QuotaQuery {
    pub engine: Option<String>,
    #[serde(rename = "providerId")]
    pub provider_id: Option<String>,
}

pub async fn handle_get_quota(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<QuotaQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let engine = params.engine.as_deref().unwrap_or("agy");
    let pid = params.provider_id.as_deref().unwrap_or("");
    Json(state.runtime.query_quota(engine, pid).await).into_response()
}

pub async fn handle_get_conversation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<IdQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let id = params.id.unwrap_or_default().trim().to_string();
    if id.is_empty() {
        return bad_req("缺少会话 id");
    }
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let binding = store.get("sessions").and_then(|s| s.get(&id));
    let pref_title = store
        .get("sessionPrefs")
        .and_then(|p| p.get(&id))
        .and_then(|x| x.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let fallback_cwd = binding
        .and_then(|b| b.get("project"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let fallback_title = if !pref_title.is_empty() {
        pref_title
    } else {
        binding.and_then(|b| b.get("title")).and_then(|v| v.as_str()).unwrap_or("")
    };

    let mut conv = match state.runtime.get_conversation(&id, fallback_cwd, fallback_title).await {
        Ok(c) => c,
        Err(e) => return bad_req(e),
    };
    if !pref_title.is_empty() {
        conv["title"] = json!(pref_title);
    }

    // Hydrate inherited parent history for native forks (agy only writes new steps into child transcript.jsonl)
    let mut visited = HashSet::new();
    visited.insert(id.clone());
    hydrate_fork_history(&state, &store, &id, &mut conv, &mut visited, 0).await;

    let active_backend_early = binding
        .and_then(|b| b.get("activeBackend"))
        .filter(|v| v.is_object());
    let active_sid_early = active_backend_early
        .and_then(|a| a.get("sessionId"))
        .and_then(|v| v.as_str())
        .unwrap_or(&id)
        .to_string();

    // Apply persisted sessionPrefs[id].config ONLY when the root session is the active backend.
    // When relayed to another engine slot (e.g., Codex/OpenAI), apply that slot's own prefs instead
    // so Gemini's model/reasoning settings never leak onto Codex or API providers.
    if active_sid_early == id {
        if let Some(cfg) = store
            .get("sessionPrefs")
            .and_then(|p| p.get(&id))
            .and_then(|x| x.get("config"))
            .and_then(|v| v.as_object())
        {
            if let Some(opts) = conv.get_mut("configOptions").and_then(|v| v.as_array_mut()) {
                for opt in opts.iter_mut() {
                    if let Some(cid) = opt.get("id").and_then(|v| v.as_str()).map(String::from) {
                        if let Some(val) = cfg.get(&cid).and_then(|v| v.as_str()) {
                            if !val.is_empty() {
                                opt["currentValue"] = json!(val);
                            }
                        }
                    }
                }
            }
            if let Some(model_val) = cfg.get("model").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                if let Some(models) = conv.get_mut("models").and_then(|v| v.as_object_mut()) {
                    models.insert("currentModelId".into(), json!(model_val));
                }
            }
            if let Some(mode_val) = cfg.get("mode").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                if let Some(modes) = conv.get_mut("modes").and_then(|v| v.as_object_mut()) {
                    modes.insert("currentModeId".into(), json!(mode_val));
                }
            }
        }
    }

    let eff_asm = resolve_effective_assembly(&store, &id);
    let orch_id = eff_asm.assembly.preset_id.clone();
    let orch_enabled = eff_asm.enabled;
    conv["orchestratorEnabled"] = json!(orch_enabled);
    conv["orchestratorId"] = json!(orch_id);
    conv["assembly"] = json!(eff_asm.assembly);
    conv["effectiveSpecialists"] = json!(eff_asm.specialists);
    conv["effectiveMcpServerIds"] = json!(eff_asm.mcp_server_ids);
    conv["assemblyMeta"] = json!({
        "presetName": eff_asm.preset_name,
        "allowWrite": eff_asm.allow_write,
        "delegationMode": eff_asm.delegation_mode,
        "requireReviewStep": eff_asm.require_review_step,
        "specialistCount": eff_asm.specialists.len(),
        "mcpCount": eff_asm.mcp_server_ids.len()
    });

    if let Some(orch) = store.get("orchestrators").and_then(|o| o.get(&orch_id)) {
        conv["orchestrator"] = json!({
            "id": orch.get("id"),
            "name": orch.get("name"),
            "intensity": orch.get("intensity"),
            "taskType": orch.get("taskType"),
            "description": orch.get("description"),
            "allowWrite": eff_asm.allow_write,
            "delegationMode": eff_asm.delegation_mode,
            "requireReviewStep": eff_asm.require_review_step,
        });
    }

    let active_delegation_set: HashSet<String> =
        state.active_runs.active_run_ids().await.into_iter().collect();
    let mut delegations: Vec<Value> = store
        .get("delegations")
        .and_then(|d| d.as_object())
        .map(|m| {
            m.values()
                .filter(|d| d.get("parentSessionId").and_then(|v| v.as_str()) == Some(id.as_str()))
                .cloned()
                .map(|mut d| {
                    normalize_delegation_snapshot(&mut d, &active_delegation_set);
                    d
                })
                .collect()
        })
        .unwrap_or_default();
    delegations.sort_by(|a, b| {
        let sa = a.get("startedAt").and_then(|v| v.as_str()).unwrap_or("");
        let sb = b.get("startedAt").and_then(|v| v.as_str()).unwrap_or("");
        sa.cmp(sb)
    });
    conv["delegations"] = json!(delegations);
    conv["acceptance"] = store
        .get("sessions")
        .and_then(|s| s.get(&id))
        .and_then(|b| b.get("acceptance"))
        .cloned()
        .unwrap_or(Value::Null);

    // Stitch in-thread engine/Hub relay segments seamlessly when switched
    let relay_segments: Vec<Value> = binding
        .and_then(|b| b.get("relaySegments"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let active_backend = binding
        .and_then(|b| b.get("activeBackend"))
        .filter(|v| v.is_object())
        .cloned();
    if !relay_segments.is_empty() {
        let mut slot_messages: HashMap<String, Vec<Value>> = HashMap::new();
        let root_msgs = conv.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        slot_messages.insert(id.clone(), root_msgs);

        let mut needed_slots: Vec<String> = Vec::new();
        for seg in &relay_segments {
            for k in ["fromSessionId", "toSessionId"] {
                if let Some(sid) = seg.get(k).and_then(|v| v.as_str()) {
                    if !sid.is_empty() && sid != id && !needed_slots.contains(&sid.to_string()) {
                        needed_slots.push(sid.to_string());
                    }
                }
            }
        }
        let mut active_slot_conv: Option<Value> = None;
        let active_sid = active_backend
            .as_ref()
            .and_then(|a| a.get("sessionId"))
            .and_then(|v| v.as_str())
            .unwrap_or(&id)
            .to_string();
        for slot_sid in needed_slots {
            if let Ok(sc) = state.runtime.get_conversation(&slot_sid, fallback_cwd, fallback_title).await {
                let msgs = sc.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                slot_messages.insert(slot_sid.clone(), msgs);
                if slot_sid == active_sid {
                    active_slot_conv = Some(sc);
                }
            }
        }
        conv["messages"] = json!(stitch_relay_segments(&relay_segments, &slot_messages, &id));
        conv["relaySegments"] = json!(relay_segments);
        if let Some(mut ac) = active_slot_conv {
            if let Some(cfg) = store
                .get("sessionPrefs")
                .and_then(|p| p.get(&active_sid))
                .and_then(|x| x.get("config"))
                .and_then(|v| v.as_object())
            {
                if let Some(opts) = ac.get_mut("configOptions").and_then(|v| v.as_array_mut()) {
                    for opt in opts.iter_mut() {
                        if let Some(cid) = opt.get("id").and_then(|v| v.as_str()).map(String::from) {
                            if let Some(val) = cfg.get(&cid).and_then(|v| v.as_str()) {
                                if !val.is_empty() {
                                    opt["currentValue"] = json!(val);
                                }
                            }
                        }
                    }
                }
                if let Some(model_val) = cfg.get("model").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    if let Some(models) = ac.get_mut("models").and_then(|v| v.as_object_mut()) {
                        models.insert("currentModelId".into(), json!(model_val));
                    }
                }
            }
            for key in ["engine", "model", "models", "modes", "configOptions", "contextWindow", "state", "pendingApprovals", "pendingQuestions", "queuedPrompts", "provider"] {
                if let Some(val) = ac.get(key) {
                    conv[key] = val.clone();
                }
            }
        }
    }
    conv["activeBackend"] = active_backend.unwrap_or(Value::Null);

    // Interleave persisted assembly change timeline dividers cleanly between turns
    let assembly_history: Vec<Value> = binding
        .and_then(|b| b.get("assemblyHistory"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if !assembly_history.is_empty() {
        let cur_msgs = conv
            .get("messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        conv["messages"] = json!(inject_assembly_dividers(cur_msgs, &assembly_history));
        conv["assemblyHistory"] = json!(assembly_history);
    }

    let target_project = if !fallback_cwd.is_empty() {
        fallback_cwd.to_string()
    } else {
        conv.get("cwd").and_then(|v| v.as_str()).unwrap_or("").to_string()
    };
    if !target_project.is_empty() {
        let resolved = resolve_project_active_rules(&store, &target_project);
        conv["activeRules"] = resolved;
    }

    Json(conv).into_response()
}

// =========================================================================
// Board Categories, Bind, Fork Record, Import Store
// =========================================================================

pub fn resolve_default_permission_mode(input: &Value, store: &Value) -> String {
    if let Some(explicit) = input
        .get("mode")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return explicit.to_string();
    }
    store
        .get("settings")
        .and_then(|s| s.get("defaultPermissionMode"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

pub fn normalize_composer_max_lines(raw: &Value) -> Option<u64> {
    let n = raw
        .as_i64()
        .or_else(|| raw.as_f64().map(|f| f.round() as i64))
        .or_else(|| raw.as_str().and_then(|s| s.trim().parse::<i64>().ok()))?;
    if n <= 0 {
        return None;
    }
    Some(n.clamp(2, 20) as u64)
}

pub async fn handle_settings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match state.store.update_store(|store| {
        if !store.get("settings").map(|v| v.is_object()).unwrap_or(false) {
            store["settings"] = json!({});
        }
        if let Some(mode) = body.get("defaultPermissionMode").and_then(|v| v.as_str()) {
            let clean = mode.trim();
            if clean.is_empty() {
                if let Some(obj) = store["settings"].as_object_mut() {
                    obj.remove("defaultPermissionMode");
                }
            } else {
                store["settings"]["defaultPermissionMode"] = json!(clean);
            }
        }
        if let Some(raw_lines) = body.get("composerMaxLines") {
            if let Some(lines) = normalize_composer_max_lines(raw_lines) {
                store["settings"]["composerMaxLines"] = json!(lines);
            } else if raw_lines.is_null() {
                if let Some(obj) = store["settings"].as_object_mut() {
                    obj.remove("composerMaxLines");
                }
            }
        }
        if let Some(wb_mode) = body.get("workbenchMcpMode").and_then(|v| v.as_str()) {
            let clean = epoch_orch::assembly::normalize_workbench_mcp_mode(Some(wb_mode), "auto");
            store["settings"]["workbenchMcpMode"] = json!(clean);
        }
        Ok(store["settings"].clone())
    }) {
        Ok(settings) => {
            state
                .event_bus
                .emit(json!({ "type": "catalog.updated", "reason": "settings" }));
            Json(json!({ "ok": true, "settings": settings })).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_workspace_repos_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let cwd = params.get("cwd").cloned().unwrap_or_default();
    match epoch_core::ledger::handle_workspace_repos_get(&state.store, &cwd) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_workspace_repos_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let mut session_ws_map = HashMap::new();
    if body.get("action").and_then(|v| v.as_str()) == Some("remove") {
        let (sessions, _, _) = state.runtime.list_all_sessions(false).await;
        for s in sessions {
            let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let cwd = s.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            if !sid.is_empty() && !cwd.is_empty() {
                session_ws_map.insert(
                    sid.to_string(),
                    epoch_core::ledger::workspace_category_key(cwd),
                );
            }
        }
    }
    match epoch_core::ledger::handle_workspace_repos_post(&state.store, &body, &session_ws_map) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_categories(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let mut session_ws_map = HashMap::new();
    if body.get("action").and_then(|v| v.as_str()) == Some("remove") {
        let (sessions, _, _) = state.runtime.list_all_sessions(false).await;
        for s in sessions {
            let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let cwd = s.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            if !sid.is_empty() && !cwd.is_empty() {
                session_ws_map.insert(
                    sid.to_string(),
                    epoch_core::ledger::workspace_category_key(cwd),
                );
            }
        }
    }
    match epoch_core::ledger::handle_categories_with_sessions(&state.store, &body, &session_ws_map) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_bind(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_bind(&state.store, &body) {
        Ok(v) => {
            state.event_bus.emit(json!({ "type": "catalog.updated", "reason": "bind" }));
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_fork_record(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_fork_record(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_import_store(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let source_path = body
        .get("sourcePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            let home = dirs::home_dir().unwrap_or_default();
            let oai = home.join(".dev-epoch-openai").join("store.json");
            if oai.exists() {
                oai.to_string_lossy().to_string()
            } else {
                home.join(".dev-epoch").join("store.json").to_string_lossy().to_string()
            }
        });
    let Ok(raw) = fs::read_to_string(&source_path) else {
        return bad_req(format!("未找到历史台账文件：{source_path}"));
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return bad_req("历史台账 JSON 格式无效");
    };
    let preview = body.get("preview").and_then(|v| v.as_bool()).unwrap_or(true);
    let summary = json!({
        "preview": preview,
        "sourcePath": source_path,
        "format": format!("v{}", parsed.get("version").and_then(|v| v.as_i64()).unwrap_or(5)),
        "projects": parsed.get("projects").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0),
        "tasks": parsed.get("tasks").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0),
        "conversations": parsed.get("sessions").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0),
    });
    if preview {
        return Json(summary).into_response();
    }
    if let Err(e) = state.store.import_full_snapshot(&parsed, None) {
        return bad_req(e.to_string());
    }
    Json(json!({ "ok": true, "sourcePath": source_path })).into_response()
}

// =========================================================================
// Orchestrator Meta, Agents & Orchestrators CRUD
// =========================================================================

pub async fn handle_get_orchestrator_meta(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));

    let providers: Vec<Value> = store
        .get("providers")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .map(|p| {
                    let mut out = p.clone();
                    let pid = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let sk = provider_secret_key(pid);
                    out["hasApiKey"] = json!(state.secrets.has(&sk));
                    out["apiKeyMasked"] = json!(state.secrets.masked(&sk));
                    out
                })
                .collect()
        })
        .unwrap_or_default();

    let mcp_servers: Vec<Value> = store
        .get("mcpServers")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .map(|s| {
                    let mut out = s.clone();
                    let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let mut env_st = serde_json::Map::new();
                    if let Some(keys) = s.get("envKeys").and_then(|v| v.as_array()) {
                        for k in keys.iter().filter_map(|x| x.as_str()) {
                            env_st.insert(k.into(), json!(state.secrets.masked(&mcp_env_secret_key(sid, k))));
                        }
                    }
                    out["envStatus"] = Value::Object(env_st);
                    out
                })
                .collect()
        })
        .unwrap_or_default();

    let agents: Vec<Value> = store
        .get("agents")
        .and_then(|v| v.as_object())
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    let orchestrators: Vec<Value> = store
        .get("orchestrators")
        .and_then(|v| v.as_object())
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    let active_delegation_set: HashSet<String> =
        state.active_runs.active_run_ids().await.into_iter().collect();
    let delegations: Vec<Value> = store
        .get("delegations")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .take(60)
                .cloned()
                .map(|mut d| {
                    normalize_delegation_snapshot(&mut d, &active_delegation_set);
                    d
                })
                .collect()
        })
        .unwrap_or_default();

    Json(json!({
        "providers": providers,
        "mcpServers": mcp_servers,
        "agents": agents,
        "orchestrators": orchestrators,
        "delegations": delegations,
        "providerTemplates": provider_templates(),
        "agentPresets": builtin_specialist_presets(),
        "orchestratorPresets": builtin_orchestrator_presets(),
        "intensityMeta": intensity_meta(),
        "taskMeta": task_meta(),
        "engines": state.runtime.engine_status().await
    }))
    .into_response()
}

pub async fn handle_save_agent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match state.store.update_store(|store| {
        if !store.get("agents").map(|v| v.is_object()).unwrap_or(false) {
            store["agents"] = json!({});
        }
        let existing = input
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| store["agents"].get(id).cloned());
        let saved = normalize_agent_input(&input, existing.as_ref())
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let id = saved["id"].as_str().unwrap().to_string();
        store["agents"][&id] = saved.clone();
        Ok(saved)
    }) {
        Ok(agent) => Json(json!({ "ok": true, "agent": agent })).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_delete_agent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let id = match safe_key(input.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少专精角色 ID"),
    };
    match state.store.update_store(|store| {
        let map = store
            .get_mut("agents")
            .and_then(|v| v.as_object_mut())
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("专精角色不存在".into()))?;
        if map.remove(&id).is_none() {
            return Err(epoch_core::store::StoreError::InvalidFormat("专精角色不存在".into()));
        }
        if let Some(orchs) = store.get_mut("orchestrators").and_then(|v| v.as_object_mut()) {
            for orch in orchs.values_mut() {
                if let Some(routes) = orch.get_mut("routes").and_then(|v| v.as_array_mut()) {
                    routes.retain(|r| r.get("targetAgentId").and_then(|v| v.as_str()) != Some(id.as_str()));
                }
            }
        }
        Ok(())
    }) {
        Ok(()) => Json(json!({ "ok": true, "id": id })).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_test_agent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let existing = input
        .get("id")
        .and_then(|v| v.as_str())
        .and_then(|id| store.get("agents").and_then(|m| m.get(id)).cloned());
    let engine = input
        .get("engine")
        .and_then(|v| v.as_str())
        .or_else(|| existing.as_ref().and_then(|e| e.get("engine")).and_then(|v| v.as_str()))
        .unwrap_or("openai");
    let model = input
        .get("model")
        .and_then(|v| v.as_str())
        .or_else(|| existing.as_ref().and_then(|e| e.get("model")).and_then(|v| v.as_str()))
        .unwrap_or("");

    match engine {
        "codex" => {
            let v = probe_codex_version().await;
            let ok = v.get("ok").and_then(|b| b.as_bool()).unwrap_or(false);
            Json(json!({
                "ok": ok,
                "engine": "codex",
                "model": model,
                "message": if ok { format!("Codex CLI 可用（{}）", v["version"].as_str().unwrap_or("")) } else { "未检测到 Codex CLI".into() },
                "error": if ok { Value::Null } else { json!("未检测到 Codex CLI") }
            }))
            .into_response()
        }
        "agy" => {
            match state.runtime.connect_agy().await {
                Ok(_) => Json(json!({
                    "ok": true,
                    "engine": "agy",
                    "model": if model.is_empty() { "Antigravity 默认模型" } else { model },
                    "message": "Antigravity CLI (Rust ACP) 连接正常"
                }))
                .into_response(),
                Err(e) => Json(json!({ "ok": false, "engine": "agy", "model": model, "error": e })).into_response(),
            }
        }
        _ => {
            let provider_id = input
                .get("providerId")
                .and_then(|v| v.as_str())
                .or_else(|| existing.as_ref().and_then(|e| e.get("providerId")).and_then(|v| v.as_str()))
                .unwrap_or("");
            let prov = if !provider_id.is_empty() {
                store.get("providers").and_then(|p| p.get(provider_id)).cloned()
            } else {
                store.get("providers").and_then(|p| p.as_object()).and_then(|m| m.values().next().cloned())
            };
            let Some(p) = prov else {
                return Json(json!({ "ok": false, "engine": "openai", "error": "尚未配置模型供应商" })).into_response();
            };
            let pid = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let api_key = state.secrets.get(&provider_secret_key(pid));
            let base_url = p.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("");
            let api_fmt = normalize_api_format(p.get("apiFormat").and_then(|v| v.as_str()).unwrap_or("openai"));
            let custom_headers = p.get("customHeaders").map(normalize_custom_headers).unwrap_or_default();
            let target_model = if model.is_empty() {
                p.get("defaultModel").and_then(|v| v.as_str()).unwrap_or("")
            } else {
                model
            };
            if api_fmt == "workbuddy" {
                let effort = input
                    .get("reasoningEffort")
                    .and_then(|v| v.as_str())
                    .or_else(|| existing.as_ref().and_then(|e| e.get("reasoningEffort")).and_then(|v| v.as_str()))
                    .unwrap_or("");
                let pname = p.get("name").and_then(|v| v.as_str()).unwrap_or("WorkBuddy");
                let res = probe_workbuddy_model_with_key(
                    base_url,
                    target_model,
                    effort,
                    pname,
                    &api_key,
                    Some(&state.runtime.data_dir),
                )
                .await;
                return Json(res).into_response();
            }
            let res = test_openai_provider(base_url, &api_key, target_model, api_fmt, &custom_headers).await;
            Json(res).into_response()
        }
    }
}

pub async fn handle_import_agent_presets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let presets = builtin_specialist_presets();
    let wanted_keys: Option<HashSet<String>> = input
        .get("presetKeys")
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect());

    match state.store.update_store(|store| {
        if !store.get("agents").map(|v| v.is_object()).unwrap_or(false) {
            store["agents"] = json!({});
        }
        let mut names: HashSet<String> = store["agents"]
            .as_object()
            .map(|m| m.values().filter_map(|a| a.get("name").and_then(|v| v.as_str()).map(String::from)).collect())
            .unwrap_or_default();
        let mut added = Vec::new();
        for p in presets.as_array().cloned().unwrap_or_default() {
            if let Some(ref set) = wanted_keys {
                let pk = p.get("presetKey").and_then(|v| v.as_str()).unwrap_or("");
                if !set.contains(pk) {
                    continue;
                }
            }
            let pname = p.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if names.contains(&pname) {
                continue;
            }
            if let Ok(agent) = normalize_agent_input(&p, None) {
                let id = agent["id"].as_str().unwrap().to_string();
                store["agents"][&id] = agent.clone();
                names.insert(pname);
                added.push(agent);
            }
        }
        Ok(added)
    }) {
        Ok(added) => Json(json!({ "ok": true, "added": added })).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_save_orchestrator(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match state.store.update_store(|store| {
        if !store.get("orchestrators").map(|v| v.is_object()).unwrap_or(false) {
            store["orchestrators"] = json!({});
        }
        let existing = input
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| store["orchestrators"].get(id).cloned());
        let saved = normalize_orchestrator_input(&input, existing.as_ref())
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let id = saved["id"].as_str().unwrap().to_string();
        if saved.get("isDefault").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(map) = store["orchestrators"].as_object_mut() {
                for (k, o) in map.iter_mut() {
                    if k != &id {
                        o["isDefault"] = json!(false);
                    }
                }
            }
        }
        store["orchestrators"][&id] = saved.clone();
        Ok(saved)
    }) {
        Ok(orch) => Json(json!({ "ok": true, "orchestrator": orch })).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_delete_orchestrator(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let id = match safe_key(input.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少编排器 ID"),
    };
    match state.store.update_store(|store| {
        let map = store
            .get_mut("orchestrators")
            .and_then(|v| v.as_object_mut())
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("编排器不存在".into()))?;
        if map.remove(&id).is_none() {
            return Err(epoch_core::store::StoreError::InvalidFormat("编排器不存在".into()));
        }
        Ok(())
    }) {
        Ok(()) => Json(json!({ "ok": true, "id": id })).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_clone_orchestrator(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let src_id = input.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    match state.store.update_store(|store| {
        let src = store
            .get("orchestrators")
            .and_then(|m| m.get(&src_id))
            .cloned()
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("源编排器不存在".into()))?;
        let mut cloned = src.clone();
        if let Some(o) = cloned.as_object_mut() {
            o.remove("id");
            let new_name = input
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| format!("{} 副本", src.get("name").and_then(|v| v.as_str()).unwrap_or("编排器")));
            o.insert("name".into(), json!(new_name));
            o.insert("isDefault".into(), json!(false));
            o.insert("pinned".into(), json!(false));
        }
        let saved = normalize_orchestrator_input(&cloned, None)
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let nid = saved["id"].as_str().unwrap().to_string();
        store["orchestrators"][&nid] = saved.clone();
        Ok(saved)
    }) {
        Ok(orch) => Json(json!({ "ok": true, "orchestrator": orch })).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_import_orchestrator_presets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(_input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let presets = builtin_orchestrator_presets();
    match state.store.update_store(|store| {
        if !store.get("orchestrators").map(|v| v.is_object()).unwrap_or(false) {
            store["orchestrators"] = json!({});
        }
        let mut names: HashSet<String> = store["orchestrators"]
            .as_object()
            .map(|m| m.values().filter_map(|o| o.get("name").and_then(|v| v.as_str()).map(String::from)).collect())
            .unwrap_or_default();
        let mut added = Vec::new();
        for p in presets.as_array().cloned().unwrap_or_default() {
            let pname = p.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if names.contains(&pname) {
                continue;
            }
            if let Ok(orch) = normalize_orchestrator_input(&p, None) {
                let id = orch["id"].as_str().unwrap().to_string();
                store["orchestrators"][&id] = orch.clone();
                names.insert(pname);
                added.push(orch);
            }
        }
        Ok(added)
    }) {
        Ok(added) => Json(json!({ "ok": true, "added": added })).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_preview_orchestrator(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let agents: HashMap<String, Value> = store
        .get("agents")
        .and_then(|v| v.as_object())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    let orch = input.get("orchestrator").cloned().or_else(|| {
        input
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| store.get("orchestrators").and_then(|m| m.get(id)).cloned())
    });
    let guide = build_orchestrator_hub_guide(orch.as_ref(), &agents);
    Json(json!({ "ok": true, "guide": guide })).into_response()
}

pub async fn handle_set_session_orchestrator(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let session_id = input.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if session_id.is_empty() {
        return bad_req("缺少 sessionId");
    }
    match apply_session_assembly_core(&state, &session_id, &input, None, false).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => bad_req(e),
    }
}

// =========================================================================
// Session Lifecycle: Create, Fork, Merge, Rename, Delete, Recover
// =========================================================================

pub async fn handle_session_create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let project = input.get("project").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let name = input.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let initial_asm = normalize_assembly_input(input.get("assembly").unwrap_or(&input), None);
    let orch_id = initial_asm.preset_id.clone();
    let orch_enabled = initial_asm.mode != "off";

    let snap_settings = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let eff_mode = resolve_default_permission_mode(&input, &snap_settings);

    let mut create_opts = input.clone();
    create_opts["cwd"] = json!(project);
    create_opts["title"] = json!(name);
    create_opts["orchestratorEnabled"] = json!(orch_enabled);
    create_opts["orchestratorId"] = json!(orch_id);
    if !eff_mode.is_empty() {
        create_opts["mode"] = json!(eff_mode);
    }

    let child_id = match state.runtime.create_session(&create_opts).await {
        Ok(id) => id,
        Err(e) => return bad_req(e),
    };

    let (prov, host, nid) = parse_session_key(&child_id);
    let snap_before = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let pending_rule_res = if !project.is_empty() && prov == "agy" {
        let resolved = resolve_project_active_rules(&snap_before, &project);
        let rules_arr = resolved.get("rules").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        if !rules_arr.is_empty() {
            let mut md = String::from("# 项目生效规则（请严格遵守）\n");
            for r in &rules_arr {
                let t = r.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let c = r.get("content").and_then(|v| v.as_str()).unwrap_or("").trim();
                if !c.is_empty() {
                    md.push_str(&format!("\n## {t}\n{c}\n"));
                }
            }
            Some(json!({
                "uri": "dev-epoch://active-rules.md",
                "name": "active-rules.md",
                "mimeType": "text/markdown",
                "text": md
            }))
        } else {
            None
        }
    } else {
        None
    };
    let pending_orch_res = if orch_enabled && prov == "agy" {
        let agents_map: HashMap<String, Value> = snap_before
            .get("agents")
            .and_then(|v| v.as_object())
            .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
            .unwrap_or_default();
        let orch = snap_before.get("orchestrators").and_then(|m| m.get(&orch_id));
        let guide = build_orchestrator_hub_guide(orch, &agents_map);
        Some(json!({
            "uri": "dev-epoch://orchestrator-hub-guide.md",
            "name": "orchestrator-hub-guide.md",
            "mimeType": "text/markdown",
            "text": guide
        }))
    } else {
        None
    };

    let _ = state.store.update_store(|store| {
        if !store.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
            store["sessions"] = json!({});
        }
        if !store.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
            store["sessionPrefs"] = json!({});
        }
        let mut rec = json!({
            "ref": { "provider": prov, "hostId": host, "nativeId": nid },
            "project": project,
            "versions": input.get("versions").cloned().unwrap_or_else(|| json!([])),
            "tasks": input.get("tasks").cloned().unwrap_or_else(|| json!([])),
            "labels": input.get("labels").cloned().unwrap_or_else(|| json!([])),
            "title": name,
            "assembly": initial_asm,
            "orchestratorEnabled": orch_enabled,
            "orchestratorId": orch_id
        });
        if !initial_asm.specialist_ids.is_empty() {
            rec["allowedSpecialistIds"] = json!(initial_asm.specialist_ids);
        }
        if let Some(rr) = &pending_rule_res {
            rec["pendingRuleResource"] = rr.clone();
        }
        if let Some(or) = &pending_orch_res {
            rec["pendingOrchestratorResource"] = or.clone();
        }
        store["sessions"][&child_id] = rec;
        if orch_enabled && prov == "agy" {
            let eff = resolve_effective_assembly(store, &child_id);
            store["sessions"][&child_id]["pendingOrchestratorResource"] = json!({
                "uri": "dev-epoch://orchestrator-hub-guide.md",
                "name": "orchestrator-hub-guide.md",
                "mimeType": "text/markdown",
                "text": build_assembly_hub_guide(&eff)
            });
        }
        if !name.is_empty() && name != "新对话" {
            store["sessionPrefs"][&child_id]["title"] = json!(name);
        }
        if prov == "agy" && !eff_mode.is_empty() {
            store["sessionPrefs"][&child_id]["config"]["mode"] = json!(eff_mode);
        }
        if let Some(cats_v) = input.get("categories") {
            let cats = epoch_core::ledger::clean_category_ids(cats_v);
            if !cats.is_empty() {
                store["sessionPrefs"][&child_id]["categories"] = json!(cats);
            }
        } else if let Some(cat) = input.get("category").and_then(|v| v.as_str()).filter(|s| !s.is_empty() && *s != "uncategorized") {
            store["sessionPrefs"][&child_id]["categories"] = json!([cat]);
        }
        if let Some(repos_v) = input.get("repos") {
            let repos = epoch_core::ledger::clean_repos(repos_v);
            if !repos.is_empty() {
                store["sessionPrefs"][&child_id]["repos"] = json!(repos);
            }
        }
        Ok(())
    });
    state.event_bus.emit(json!({ "type": "catalog.updated", "reason": "create", "sessionId": child_id }));
    Json(json!({ "ok": true, "childId": child_id })).into_response()
}

pub async fn handle_session_fork(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let parent_id = input.get("parentId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if parent_id.is_empty() {
        return bad_req("缺少 parentId");
    }
    let name = input.get("name").and_then(|v| v.as_str()).unwrap_or("分支对话").trim().to_string();
    let goal = input.get("goal").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let store_snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let parent_binding = store_snap.get("sessions").and_then(|s| s.get(&parent_id)).cloned();
    let project = input
        .get("project")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| parent_binding.as_ref().and_then(|p| p.get("project")).and_then(|v| v.as_str()).map(String::from))
        .unwrap_or_default();
    let turn_id = input
        .get("turnId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let parent_pref_title = store_snap
        .get("sessionPrefs")
        .and_then(|p| p.get(&parent_id))
        .and_then(|x| x.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let parent_title_fallback = if !parent_pref_title.is_empty() {
        parent_pref_title.clone()
    } else {
        parent_binding
            .as_ref()
            .and_then(|p| p.get("title"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let parent_orch_id = parent_binding
        .as_ref()
        .and_then(|p| p.get("orchestratorId"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let inherit_orch = input
        .get("inheritOrchestrator")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let orch_enabled = inherit_orch
        && (parent_binding
            .as_ref()
            .and_then(|p| p.get("orchestratorEnabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || !parent_orch_id.is_empty());
    let child_orch_id = if orch_enabled { parent_orch_id.clone() } else { String::new() };

    // Capture full parent history snapshot (including grandparent lineage) before forking
    let mut parent_conv_opt = state
        .runtime
        .get_conversation(&parent_id, &project, &parent_title_fallback)
        .await
        .ok();
    if let Some(ref mut pconv) = parent_conv_opt {
        let mut visited = HashSet::new();
        visited.insert(parent_id.clone());
        hydrate_fork_history(&state, &store_snap, &parent_id, pconv, &mut visited, 0).await;
    }
    let resolved_parent_title = if !parent_title_fallback.is_empty() {
        parent_title_fallback.clone()
    } else {
        parent_conv_opt
            .as_ref()
            .and_then(|c| c.get("title"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };

    let (parent_prov, _, _) = parse_session_key(&parent_id);
    let parent_eff_asm = resolve_effective_assembly(&store_snap, &parent_id);
    let parent_cfg = store_snap
        .get("sessionPrefs")
        .and_then(|p| p.get(&parent_id))
        .and_then(|x| x.get("config"))
        .and_then(|v| v.as_object());
    let inherited_provider_id = parent_conv_opt
        .as_ref()
        .and_then(|c| c.get("providerId"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let inherited_model = parent_cfg
        .and_then(|c| c.get("model"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            parent_conv_opt
                .as_ref()
                .and_then(|c| c.get("model"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| {
            parent_conv_opt
                .as_ref()
                .and_then(|c| c.get("models"))
                .and_then(|m| m.get("currentModelId"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or("")
        .trim()
        .to_string();
    let inherited_reasoning = parent_cfg
        .and_then(|c| c.get("reasoning_effort"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            parent_conv_opt
                .as_ref()
                .and_then(|c| c.get("reasoningEffort"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or("")
        .trim()
        .to_string();

    let (child_id, fork_mode) = if parent_prov == "agy" && !state.runtime.demo_mode {
        match state
            .runtime
            .fork_agy_native(
                &parent_id,
                &name,
                orch_enabled,
                &project,
                &parent_eff_asm.mcp_server_ids,
                &store_snap,
            )
            .await
        {
            Ok(cid) => (cid, "native"),
            Err(e) => {
                eprintln!("[epoch-fork] native session/fork failed for {parent_id}: {e}");
                return bad_req(format!("分叉失败（未能继承父对话上下文）：{e}"));
            }
        }
    } else if state.runtime.demo_mode {
        match state
            .runtime
            .create_session(&json!({
                "engine": parent_prov,
                "cwd": project,
                "title": name,
                "prompt": goal,
                "orchestratorEnabled": orch_enabled
            }))
            .await
        {
            Ok(cid) => (cid, "native"),
            Err(e) => return bad_req(e),
        }
    } else {
        match state
            .runtime
            .create_session(&json!({
                "engine": parent_prov,
                "providerId": inherited_provider_id,
                "model": inherited_model,
                "reasoningEffort": inherited_reasoning,
                "cwd": project,
                "title": name,
                "prompt": "",
                "orchestratorEnabled": orch_enabled
            }))
            .await
        {
            Ok(cid) => (cid, "soft"),
            Err(e) => return bad_req(e),
        }
    };

    let soft_fork_resource = if let Some(ref pconv) = parent_conv_opt {
        let (snap_turns, snap_msgs) = slice_conv_for_fork(pconv, turn_id.as_deref());
        save_fork_snapshot(
            state.store.directory(),
            &child_id,
            &parent_id,
            &resolved_parent_title,
            turn_id.as_deref(),
            &snap_turns,
            &snap_msgs,
        );
        if fork_mode == "soft" {
            let ctx_md = build_soft_fork_context_markdown(
                &resolved_parent_title,
                &snap_msgs,
                SOFT_FORK_CONTEXT_MAX_CHARS,
            );
            (!ctx_md.is_empty()).then(|| {
                json!({
                    "name": "soft-fork-context.md",
                    "mimeType": "text/markdown",
                    "text": ctx_md
                })
            })
        } else {
            None
        }
    } else {
        None
    };

    let (prov, host, nid) = parse_session_key(&child_id);
    let fork_at = fork_now_iso();
    let fork_point = match &turn_id {
        Some(tid) => json!({ "kind": if fork_mode == "soft" { "snapshot_turn" } else { "turn" }, "turnId": tid }),
        None => json!({ "kind": "latest" }),
    };
    let _ = state.store.update_store(|store| {
        if !store.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
            store["sessions"] = json!({});
        }
        if !store.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
            store["sessionPrefs"] = json!({});
        }
        let inherited_asm = {
            let parent_asm = extract_session_assembly(store, &parent_id);
            if orch_enabled {
                Some(parent_asm)
            } else if !parent_asm.mcp_server_ids.is_empty() {
                Some(normalize_assembly_input(
                    &json!({ "mode": "off", "mcpServerIds": parent_asm.mcp_server_ids }),
                    None,
                ))
            } else {
                None
            }
        };
        let mut binding = json!({
            "ref": { "provider": prov, "hostId": host, "nativeId": nid },
            "project": project,
            "versions": input.get("versions").cloned().unwrap_or_else(|| json!([])),
            "tasks": input.get("tasks").cloned().unwrap_or_else(|| json!([])),
            "labels": input.get("labels").cloned().unwrap_or_else(|| json!([])),
            "title": name,
            "boundAt": fork_at,
            "orchestratorEnabled": orch_enabled,
            "forkFrom": {
                "sessionId": parent_id,
                "mode": fork_mode,
                "point": fork_point,
                "at": fork_at
            }
        });
        if let Some(asm) = inherited_asm {
            binding["assembly"] = json!(asm);
            if !asm.specialist_ids.is_empty() {
                binding["allowedSpecialistIds"] = json!(asm.specialist_ids);
            }
        }
        if !child_orch_id.is_empty() {
            binding["orchestratorId"] = json!(child_orch_id);
        }
        if fork_mode == "soft" {
            if !goal.is_empty() {
                binding["forkContextInjected"] = json!(true);
            } else if let Some(ref res) = soft_fork_resource {
                binding["pendingForkResource"] = res.clone();
                binding["forkContextInjected"] = json!(false);
            }
        }
        store["sessions"][&child_id] = binding;
        if !name.is_empty() {
            store["sessionPrefs"][&child_id]["title"] = json!(name);
        }
        if fork_mode == "soft" {
            if !inherited_model.is_empty() {
                store["sessionPrefs"][&child_id]["config"]["model"] = json!(inherited_model);
            }
            if !inherited_reasoning.is_empty() {
                store["sessionPrefs"][&child_id]["config"]["reasoning_effort"] = json!(inherited_reasoning);
            }
        }
        Ok(())
    });

    if !goal.is_empty() && parent_prov == "agy" {
        let _ = state
            .runtime
            .send_prompt(&json!({ "sessionId": child_id, "prompt": goal }))
            .await;
    } else if !goal.is_empty() && fork_mode == "soft" {
        let mut send_body = json!({ "sessionId": child_id, "prompt": goal });
        if let Some(ref res) = soft_fork_resource {
            send_body["resources"] = json!([res.clone()]);
        }
        let _ = state.runtime.send_prompt(&send_body).await;
    }

    state.event_bus.emit(json!({ "type": "catalog.updated", "reason": "fork", "sessionId": child_id }));
    Json(json!({ "ok": true, "childId": child_id })).into_response()
}

pub async fn handle_merge_prepare(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let sources_req = input
        .get("sources")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if sources_req.is_empty() {
        return bad_req("至少选择一个合并来源会话");
    }
    let project = input.get("project").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let include_git = input.get("includeGit").and_then(|v| v.as_bool()).unwrap_or(true);
    let strategy_override = input
        .get("strategyOverride")
        .and_then(|v| v.as_str())
        .unwrap_or("auto");
    let merge_id = format!("merge-{}", &new_uuid_like()[..10]);
    let merge_dir = state.store.directory().join("merges").join(&merge_id);
    let _ = fs::create_dir_all(&merge_dir);

    let store_snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let mut source_entries = Vec::new();
    let mut captured_texts: Vec<(String, String, String)> = Vec::new();
    let mut total_clean_chars = 0usize;
    let mut inherited_labels: Vec<String> = Vec::new();
    let mut seen_labels: HashSet<String> = HashSet::new();

    for (idx, src) in sources_req.iter().enumerate() {
        let sid = src.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
        if sid.is_empty() {
            continue;
        }
        let requested_turn_id = src
            .get("turnId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let conv = state.runtime.get_conversation(sid, &project, "").await.unwrap_or_else(|_| json!({}));
        let title = conv.get("title").and_then(|v| v.as_str()).unwrap_or(sid).to_string();
        let all_msgs = conv.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();

        // Build ordered turn list (prefer conv.turns, fallback to distinct turnIds in messages)
        let mut turns: Vec<(String, String)> = Vec::new();
        if let Some(arr) = conv.get("turns").and_then(|v| v.as_array()) {
            for t in arr {
                let tid = t.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                if tid.is_empty() {
                    continue;
                }
                let status = t.get("status").and_then(|v| v.as_str()).unwrap_or("completed");
                turns.push((tid.to_string(), status.to_string()));
            }
        }
        if turns.is_empty() {
            let mut seen_t: HashSet<String> = HashSet::new();
            for m in &all_msgs {
                let tid = m.get("turnId").and_then(|v| v.as_str()).unwrap_or("").trim();
                if !tid.is_empty() && seen_t.insert(tid.to_string()) {
                    let status = m
                        .get("turnStatus")
                        .and_then(|v| v.as_str())
                        .unwrap_or_else(|| if m.get("canFork").and_then(|v| v.as_bool()) == Some(false) { "inProgress" } else { "completed" });
                    turns.push((tid.to_string(), status.to_string()));
                }
            }
        }

        // Map each turnId -> short label from its first non-empty message text
        let mut first_msg_by_turn: HashMap<String, String> = HashMap::new();
        for m in &all_msgs {
            let tid = m.get("turnId").and_then(|v| v.as_str()).unwrap_or("").trim();
            if tid.is_empty() || first_msg_by_turn.contains_key(tid) {
                continue;
            }
            let text = m.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let preview: String = text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(48).collect();
            if !preview.is_empty() {
                first_msg_by_turn.insert(tid.to_string(), preview);
            }
        }

        let completed_turns: Vec<&(String, String)> = turns
            .iter()
            .filter(|(_, st)| st == "completed")
            .collect();
        let cutoff_candidates: Vec<&(String, String)> = if !completed_turns.is_empty() {
            completed_turns
        } else {
            turns.iter().collect()
        };

        let through_turn_id = requested_turn_id
            .and_then(|req| cutoff_candidates.iter().find(|(tid, _)| tid == req).map(|(tid, _)| tid.clone()))
            .or_else(|| cutoff_candidates.last().map(|(tid, _)| tid.clone()))
            .unwrap_or_default();

        let mut allowed_turns: HashSet<String> = HashSet::new();
        if !through_turn_id.is_empty() {
            for (tid, st) in &turns {
                if matches!(st.as_str(), "completed" | "interrupted" | "failed") {
                    allowed_turns.insert(tid.clone());
                }
                if tid == &through_turn_id {
                    allowed_turns.insert(tid.clone());
                    break;
                }
            }
        }

        let msgs: Vec<&Value> = all_msgs
            .iter()
            .filter(|m| {
                if !matches!(m.get("role").and_then(|v| v.as_str()), Some("user") | Some("assistant")) {
                    return false;
                }
                if m.get("text").and_then(|v| v.as_str()).unwrap_or("").trim().is_empty() {
                    return false;
                }
                if allowed_turns.is_empty() {
                    return true;
                }
                let tid = m.get("turnId").and_then(|v| v.as_str()).unwrap_or("");
                allowed_turns.contains(tid)
            })
            .collect();

        let turn_count = {
            let set: HashSet<&str> = msgs
                .iter()
                .filter_map(|m| m.get("turnId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
                .collect();
            set.len().max(if msgs.is_empty() { 0 } else { 1 })
        };

        let cutoff_start = cutoff_candidates.len().saturating_sub(50);
        let cutoff_options: Vec<Value> = cutoff_candidates[cutoff_start..]
            .iter()
            .map(|(tid, _)| {
                let label = first_msg_by_turn
                    .get(tid)
                    .cloned()
                    .unwrap_or_else(|| tid.clone());
                json!({ "id": tid, "label": label })
            })
            .collect();

        let mut clean_buf = String::new();
        for m in &msgs {
            let role = if m.get("role").and_then(|v| v.as_str()) == Some("user") { "**用户**" } else { "**助手**" };
            let txt = m.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
            if !txt.is_empty() {
                clean_buf.push_str(&format!("{role}：\n{txt}\n\n"));
            }
        }
        let snap_path = merge_dir.join(format!("source-{}.txt", idx + 1));
        let _ = fs::write(&snap_path, &clean_buf);
        let char_count = clean_buf.chars().count();
        let page_count = (char_count / 10_000) + 1;
        total_clean_chars += char_count;

        // Collect inherited labels from source session bindings
        let mut src_labels = Vec::new();
        if let Some(arr) = store_snap
            .get("sessions")
            .and_then(|s| s.get(sid))
            .and_then(|b| b.get("labels"))
            .and_then(|v| v.as_array())
        {
            for lv in arr.iter().filter_map(|x| x.as_str()) {
                src_labels.push(lv.to_string());
                if seen_labels.insert(lv.to_string()) {
                    inherited_labels.push(lv.to_string());
                }
            }
        }

        let distilled = {
            let head: String = clean_buf.chars().take(1200).collect();
            let tail: String = if char_count > 2200 {
                clean_buf.chars().skip(char_count.saturating_sub(1000)).collect()
            } else {
                String::new()
            };
            if tail.is_empty() {
                head
            } else {
                format!(
                    "{head}\n\n…（原文共 {char_count} 字 / {page_count} 页，需要核对完整细节时请调用 `epoch_read(mergeId=\"{merge_id}\", sourceId=\"{sid}\", cursor=0)` 分页读取）…\n\n{tail}"
                )
            }
        };
        captured_texts.push((title.clone(), clean_buf, distilled));

        source_entries.push(json!({
            "sessionId": sid,
            "title": title,
            "throughTurnId": through_turn_id,
            "turnCount": turn_count,
            "messageCount": msgs.len(),
            "cleanCharCount": char_count,
            "pageCount": page_count,
            "cutoffOptions": cutoff_options,
            "labels": src_labels,
            "snapshotPath": snap_path.to_string_lossy().to_string()
        }));
    }

    let strategy = match strategy_override {
        "direct" => "direct",
        "distilled" | "mcp" => "mcp",
        _ => {
            if total_clean_chars > 18_000 {
                "mcp"
            } else {
                "direct"
            }
        }
    };
    let strategy_label = if strategy == "direct" {
        "直注模式（完整清洗上下文，免额外工具调用）"
    } else {
        "蒸馏交接模式（精炼要点 + 可按需调用 epoch_read 分页回查原文）"
    };
    let mut handoff_lines = vec![
        "# 多会话上下文交接单".to_string(),
        String::new(),
        format!("- **交接单 ID**：`{merge_id}`"),
        format!("- **工作区**：`{project}`"),
        format!("- **交接策略**：{strategy_label}"),
        format!("- **来源数量**：{} 条会话", source_entries.len()),
        String::new(),
    ];
    for (idx, (title, clean, distilled)) in captured_texts.into_iter().enumerate() {
        handoff_lines.push(format!("## 来源 {}：{title}", idx + 1));
        handoff_lines.push(String::new());
        handoff_lines.push(if strategy == "direct" { clean } else { distilled });
        handoff_lines.push(String::new());
    }

    let mut git_summary = json!({
        "isGit": false,
        "totalFiles": 0,
        "totalAdded": 0,
        "totalRemoved": 0,
        "files": []
    });
    if include_git && !project.is_empty() {
        let diff = get_workspace_diff(&project);
        if diff.is_git {
            git_summary = json!({
                "isGit": true,
                "totalFiles": diff.total_files,
                "totalAdded": diff.total_added,
                "totalRemoved": diff.total_removed,
                "files": diff.files.iter().take(20).map(|f| json!({
                    "path": f.path,
                    "status": f.status,
                    "added": f.added,
                    "removed": f.removed
                })).collect::<Vec<_>>()
            });
            if diff.total_files > 0 {
                handoff_lines.push(format!(
                    "## 工作区当前 Git 变更（{} 个文件，+{} / -{}）",
                    diff.total_files, diff.total_added, diff.total_removed
                ));
                for f in &diff.files {
                    handoff_lines.push(format!("- `{}` ({}, +{} / -{})", f.path, f.status, f.added, f.removed));
                }
            }
        }
    }

    let handoff_md = handoff_lines.join("\n");
    let handoff_chars = handoff_md.chars().count();
    let handoff_path = merge_dir.join("handoff.md");
    let _ = fs::write(&handoff_path, &handoff_md);

    let merge_rec = json!({
        "id": merge_id,
        "mode": input.get("mode").and_then(|v| v.as_str()).unwrap_or("merge"),
        "strategy": strategy,
        "project": project,
        "totalCleanChars": total_clean_chars,
        "handoffChars": handoff_chars,
        "gitSummary": git_summary,
        "sources": source_entries,
        "inheritedLabels": inherited_labels,
        "handoffPath": handoff_path.to_string_lossy().to_string()
    });
    let _ = state.store.update_store(|store| {
        if !store.get("merges").map(|v| v.is_object()).unwrap_or(false) {
            store["merges"] = json!({});
        }
        store["merges"][&merge_id] = merge_rec.clone();
        Ok(())
    });

    Json(json!({
        "ok": true,
        "merge": merge_rec,
        "handoffMarkdown": handoff_md
    }))
    .into_response()
}

pub async fn handle_session_merge(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let merge_id = input.get("mergeId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let store_snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let Some(merge) = store_snap.get("merges").and_then(|m| m.get(&merge_id)).cloned() else {
        return bad_req("合并记录不存在，请先预检合并");
    };
    let project = merge.get("project").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let handoff_path = merge.get("handoffPath").and_then(|v| v.as_str()).unwrap_or("");
    let handoff_text = input
        .get("handoff")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| fs::read_to_string(handoff_path).unwrap_or_default());
    let name = input.get("name").and_then(|v| v.as_str()).unwrap_or("合并会话").trim().to_string();
    let goal = input.get("goal").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let prompt = format!("{handoff_text}\n\n---\n\n请基于以上多会话上下文交接单继续推进：\n{goal}");

    let child_id = match state
        .runtime
        .create_session(&json!({
            "engine": "agy",
            "cwd": project,
            "title": name,
            "prompt": prompt
        }))
        .await
    {
        Ok(id) => id,
        Err(e) => return bad_req(e),
    };
    let mut merged_labels: Vec<String> = Vec::new();
    let mut seen_lbl: HashSet<String> = HashSet::new();
    for arr_opt in [
        merge.get("inheritedLabels").and_then(|v| v.as_array()),
        input.get("labels").and_then(|v| v.as_array()),
    ] {
        if let Some(arr) = arr_opt {
            for s in arr.iter().filter_map(|v| v.as_str()) {
                if seen_lbl.insert(s.to_string()) {
                    merged_labels.push(s.to_string());
                }
            }
        }
    }

    let (prov, host, nid) = parse_session_key(&child_id);
    let _ = state.store.update_store(|store| {
        store["sessions"][&child_id] = json!({
            "ref": { "provider": prov, "hostId": host, "nativeId": nid },
            "project": project,
            "versions": input.get("versions").cloned().unwrap_or_else(|| json!([])),
            "tasks": input.get("tasks").cloned().unwrap_or_else(|| json!([])),
            "labels": merged_labels,
            "title": name,
            "mergeId": merge_id,
            "mergeFrom": merge.get("sources").cloned().unwrap_or_else(|| json!([]))
        });
        store["sessionPrefs"][&child_id]["title"] = json!(name);
        Ok(())
    });
    state.event_bus.emit(json!({ "type": "catalog.updated", "reason": "merge", "sessionId": child_id }));
    Json(json!({ "ok": true, "childId": child_id, "operationId": merge_id })).into_response()
}

pub async fn handle_session_recover(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let op_id = input.get("operationId").and_then(|v| v.as_str()).unwrap_or("");
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let Some(op) = store.get("operations").and_then(|o| o.get(op_id)) else {
        return bad_req("操作不存在");
    };
    let Some(cid) = op.get("childId").and_then(|v| v.as_str()) else {
        return bad_req("尚未确认子对话标识");
    };
    Json(json!({ "ok": true, "childId": cid, "operationId": op_id })).into_response()
}

pub async fn handle_session_rename(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let sid = input.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let title = input.get("title").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if sid.is_empty() || title.is_empty() {
        return bad_req("缺少 sessionId 或标题");
    }
    let clean = match state.runtime.rename_session(&sid, &title).await {
        Ok(t) => t,
        Err(e) => return bad_req(e),
    };
    let _ = state.store.update_store(|store| {
        if !store.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
            store["sessionPrefs"] = json!({});
        }
        if !store["sessionPrefs"].get(&sid).map(|v| v.is_object()).unwrap_or(false) {
            store["sessionPrefs"][&sid] = json!({});
        }
        store["sessionPrefs"][&sid]["title"] = json!(clean);
        if let Some(s) = store.get_mut("sessions").and_then(|m| m.get_mut(&sid)) {
            s["title"] = json!(clean);
        }
        Ok(())
    });
    state.event_bus.emit(json!({ "type": "catalog.updated", "reason": "rename", "sessionId": sid }));
    Json(json!({ "ok": true, "title": clean })).into_response()
}

pub fn move_session_project_in_store(
    store: &mut Value,
    session_id: &str,
    target_project: &str,
    categories: Option<&[String]>,
) -> (String, Vec<String>, bool) {
    if !store.get("projects").map(|v| v.is_object()).unwrap_or(false) {
        store["projects"] = json!({});
    }
    if store["projects"].get(target_project).is_none() {
        let name = target_project
            .trim_end_matches(|c| c == '\\' || c == '/')
            .rsplit(|c| c == '\\' || c == '/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(target_project);
        store["projects"][target_project] = json!({
            "path": target_project,
            "name": name,
            "versions": [],
            "createdAt": now_iso_utc()
        });
    }
    if !store.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
        store["sessions"] = json!({});
    }
    if !store.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
        store["sessionPrefs"] = json!({});
    }

    let outer_id = resolve_outer_session_id(store, session_id);
    let (prov, host, nid) = parse_session_key(&outer_id);

    // Collect hidden relay backend slots so codex/openai cwd sync covers all slots
    let mut slot_ids: Vec<String> = vec![outer_id.clone()];
    if let Some(slots) = store["sessions"]
        .get(&outer_id)
        .and_then(|b| b.get("backendSlots"))
        .and_then(|v| v.as_object())
    {
        for v in slots.values() {
            if let Some(sid) = v.as_str().filter(|s| !s.is_empty()) {
                if !slot_ids.contains(&sid.to_string()) {
                    slot_ids.push(sid.to_string());
                }
            }
        }
    }
    let has_agy = slot_ids.iter().any(|sid| parse_session_key(sid).0 == "agy");

    // In-place update: preserve acceptance, assembly, activeBackend, backendSlots, relaySegments, forkFrom, etc.
    let mut rec = store["sessions"]
        .get(&outer_id)
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "ref": { "provider": prov, "hostId": host, "nativeId": nid },
                "labels": [],
                "note": ""
            })
        });
    rec["project"] = json!(target_project);
    rec["versions"] = json!([]);
    rec["tasks"] = json!([]);
    rec["boundAt"] = json!(now_iso_utc());

    // Refresh deferred rule injection for Antigravity sessions so the next turn picks up target project rules
    if prov == "agy" {
        let resolved = resolve_project_active_rules(store, target_project);
        let rules_arr = resolved
            .get("rules")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if !rules_arr.is_empty() {
            let mut md = String::from("# 项目生效规则（请严格遵守）\n");
            for r in &rules_arr {
                let t = r.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let c = r.get("content").and_then(|v| v.as_str()).unwrap_or("").trim();
                if !c.is_empty() {
                    md.push_str(&format!("\n## {t}\n{c}\n"));
                }
            }
            rec["pendingRuleResource"] = json!({
                "uri": "dev-epoch://active-rules.md",
                "name": "active-rules.md",
                "mimeType": "text/markdown",
                "text": md
            });
        } else if let Some(obj) = rec.as_object_mut() {
            obj.remove("pendingRuleResource");
        }
    }

    store["sessions"][&outer_id] = rec;

    if let Some(cats_slice) = categories {
        if !store["sessionPrefs"].get(&outer_id).map(|v| v.is_object()).unwrap_or(false) {
            store["sessionPrefs"][&outer_id] = json!({});
        }
        if let Some(obj) = store["sessionPrefs"][&outer_id].as_object_mut() {
            obj.remove("category");
            if cats_slice.is_empty() {
                obj.remove("categories");
            } else {
                obj.insert("categories".into(), json!(cats_slice));
            }
        }
    }

    (outer_id, slot_ids, has_agy)
}

pub async fn handle_session_move_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let session_id = match safe_key(input.get("sessionId").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少 sessionId"),
    };
    let target_project = input
        .get("targetProject")
        .or_else(|| input.get("project"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if target_project.is_empty() {
        return bad_req("请选择目标项目路径");
    }
    let sync_cwd = input.get("syncCwd").and_then(|v| v.as_bool()).unwrap_or(true);
    let categories: Option<Vec<String>> = if let Some(cats_v) = input.get("categories") {
        Some(epoch_core::ledger::clean_category_ids(cats_v))
    } else if let Some(cat_raw) = input.get("category").and_then(|v| v.as_str()) {
        let cat = cat_raw.trim();
        if cat.is_empty() || cat == "uncategorized" {
            Some(Vec::new())
        } else {
            Some(vec![cat.to_string()])
        }
    } else {
        None
    };

    let (outer_id, slot_ids, has_agy) = match state.store.update_store(|store| {
        Ok(move_session_project_in_store(
            store,
            &session_id,
            &target_project,
            categories.as_deref(),
        ))
    }) {
        Ok(res) => res,
        Err(e) => return bad_req(e.to_string()),
    };

    let mut synced_cwd_count = 0usize;
    if sync_cwd {
        for sid in &slot_ids {
            if state.runtime.update_session_cwd(sid, &target_project).await {
                synced_cwd_count += 1;
            }
        }
    }

    state.event_bus.emit(json!({
        "type": "catalog.updated",
        "reason": "move-project",
        "sessionId": outer_id,
        "project": target_project
    }));

    Json(json!({
        "ok": true,
        "sessionId": outer_id,
        "project": target_project,
        "syncedCwdCount": synced_cwd_count,
        "agyCwdFixed": has_agy
    }))
    .into_response()
}

pub async fn handle_session_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let sid = input.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if sid.is_empty() {
        return bad_req("缺少 sessionId");
    }
    state.runtime.delete_session(&sid).await;
    let _ = fs::remove_file(fork_snapshot_path(state.store.directory(), &sid));
    let _ = state.store.update_store(|store| {
        if let Some(m) = store.get_mut("sessions").and_then(|v| v.as_object_mut()) {
            m.remove(&sid);
        }
        if !store.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
            store["sessionPrefs"] = json!({});
        }
        store["sessionPrefs"][&sid] = json!({ "deleted": true });
        Ok(())
    });
    state.event_bus.emit(json!({ "type": "catalog.updated", "reason": "delete", "sessionId": sid }));
    Json(json!({ "ok": true, "deletedId": sid })).into_response()
}

pub async fn handle_session_open(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    Json(json!({ "ok": true, "navigated": true, "sessionId": input.get("sessionId") })).into_response()
}

// =========================================================================
// Chat Streaming, Interrupt, Steering Queue, Approvals, Questions, Model
// =========================================================================

pub async fn handle_chat_send(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    // Route through active relay backend slot if switched, and inject deferred resources
    if let Some(outer_sid) = body.get("sessionId").and_then(|v| v.as_str()).map(String::from) {
        let snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
        let active_sid = resolve_active_backend_id(&snap, &outer_sid);
        if active_sid != outer_sid {
            body["sessionId"] = json!(active_sid);
        }

        // Single-turn `#专精` direct borrow: run the chosen specialist immediately (even in single-model mode),
        // display its live delegation card, then feed its result back into the primary brain to answer cleanly.
        let direct_agent_id = body
            .get("directAgentId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        if let Some(agent_id) = direct_agent_id {
            let prompt_str = body.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            if prompt_str.is_empty() {
                return bad_req("使用 #专精 直派时请输入具体任务描述");
            }
            let agent_name = snap
                .get("agents")
                .and_then(|m| m.get(&agent_id))
                .and_then(|a| a.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or(&agent_id)
                .to_string();
            let attachments = body.get("attachments").cloned().unwrap_or_else(|| json!([]));
            let resources = body.get("resources").cloned().unwrap_or_else(|| json!([]));
            let state_bg = state.clone();
            let outer_bg = outer_sid.clone();
            let active_bg = active_sid.clone();
            let agent_id_bg = agent_id.clone();
            let agent_name_bg = agent_name.clone();
            tokio::spawn(async move {
                let del_body = json!({
                    "callerSessionId": outer_bg,
                    "agentId": agent_id_bg,
                    "brief": prompt_str,
                    "waitTimeoutMs": 600_000,
                    "directBorrow": true
                });
                let del_res = delegate_task_core(&state_bg, &del_body, true).await;
                let summary_block = match del_res {
                    Ok(v) => {
                        let st = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
                        if st == "completed" {
                            let s = v.get("summary").and_then(|x| x.as_str()).unwrap_or("");
                            format!("# 单轮临时借调专精「{agent_name_bg}」执行结论\n\n{s}")
                        } else {
                            let err = v
                                .get("error")
                                .or_else(|| v.get("message"))
                                .and_then(|x| x.as_str())
                                .unwrap_or("专精未完成");
                            let partial = v.get("partialSummary").and_then(|x| x.as_str()).unwrap_or("");
                            if partial.is_empty() {
                                format!("# 单轮临时借调专精「{agent_name_bg}」未完成\n原因：{err}")
                            } else {
                                format!("# 单轮临时借调专精「{agent_name_bg}」未完成\n原因：{err}\n\n已收集部分进展：\n{partial}")
                            }
                        }
                    }
                    Err(e) => format!("# 单轮临时借调专精「{agent_name_bg}」失败\n原因：{e}"),
                };
                let mut next_res = resources.as_array().cloned().unwrap_or_default();
                next_res.push(json!({
                    "uri": format!("dev-epoch://direct-borrow-{agent_id_bg}.md"),
                    "name": format!("direct-borrow-{agent_name_bg}.md"),
                    "mimeType": "text/markdown",
                    "text": summary_block
                }));
                let _ = state_bg
                    .runtime
                    .send_prompt(&json!({
                        "sessionId": active_bg,
                        "prompt": format!("[#{agent_name_bg}] {prompt_str}\n\n请结合上方临时借调专精「{agent_name_bg}」的执行结果，直接回答或继续推进。"),
                        "attachments": attachments,
                        "resources": next_res
                    }))
                    .await;
            });
            return Json(json!({
                "ok": true,
                "directBorrow": true,
                "agentId": agent_id,
                "agentName": agent_name
            }))
            .into_response();
        }

        let pending_relay = snap
            .get("sessions")
            .and_then(|s| s.get(&active_sid))
            .and_then(|b| b.get("pendingRelayResource"))
            .filter(|v| v.is_object())
            .cloned();
        let mut pending_fork = snap
            .get("sessions")
            .and_then(|s| s.get(&outer_sid).or_else(|| s.get(&active_sid)))
            .and_then(|b| b.get("pendingForkResource"))
            .filter(|v| v.is_object())
            .cloned();
        let mut mark_fork_injected = pending_fork.is_some();
        // Auto-backfill soft-fork context for branches created before pendingForkResource existed
        if pending_fork.is_none() && pending_relay.is_none() && active_sid == outer_sid {
            let outer_binding = snap.get("sessions").and_then(|s| s.get(&outer_sid));
            let already_injected = outer_binding
                .and_then(|b| b.get("forkContextInjected"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let fork_from = outer_binding.and_then(|b| b.get("forkFrom"));
            let is_soft_fork = fork_from
                .and_then(|f| f.get("mode"))
                .and_then(|v| v.as_str())
                == Some("soft");
            if is_soft_fork && !already_injected {
                if let Some(res) =
                    load_or_build_soft_fork_resource(&state, &snap, &outer_sid, fork_from.unwrap())
                        .await
                {
                    pending_fork = Some(res);
                    mark_fork_injected = true;
                } else {
                    mark_fork_injected = true;
                }
            }
        }
        let pending_rule = snap
            .get("sessions")
            .and_then(|s| s.get(&outer_sid).or_else(|| s.get(&active_sid)))
            .and_then(|b| b.get("pendingRuleResource"))
            .filter(|v| v.is_object())
            .cloned();
        let pending_orch = snap
            .get("sessions")
            .and_then(|s| s.get(&outer_sid).or_else(|| s.get(&active_sid)))
            .and_then(|b| b.get("pendingOrchestratorResource"))
            .filter(|v| v.is_object())
            .cloned();
        if pending_relay.is_some()
            || pending_fork.is_some()
            || mark_fork_injected
            || pending_rule.is_some()
            || pending_orch.is_some()
        {
            let mut resources = body
                .get("resources")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if let Some(rel) = pending_relay {
                resources.push(rel);
            }
            if let Some(fk) = pending_fork {
                resources.push(fk);
            }
            if let Some(r) = pending_rule {
                resources.push(r);
            }
            if let Some(o) = pending_orch {
                resources.push(o);
            }
            body["resources"] = json!(resources);
            let _ = state.store.update_store(|st| {
                for key in [&outer_sid, &active_sid] {
                    if let Some(obj) = st
                        .get_mut("sessions")
                        .and_then(|s| s.get_mut(key))
                        .and_then(|v| v.as_object_mut())
                    {
                        obj.remove("pendingRelayResource");
                        obj.remove("pendingForkResource");
                        obj.remove("pendingRuleResource");
                        obj.remove("pendingOrchestratorResource");
                        if mark_fork_injected && key == &outer_sid {
                            obj.insert("forkContextInjected".to_string(), json!(true));
                        }
                    }
                }
                Ok(())
            });
        }
    }
    match state.runtime.send_prompt(&body).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_chat_interrupt(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let outer_sid = body.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    let snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let sid = resolve_active_backend_id(&snap, outer_sid);
    match state.runtime.interrupt(&sid).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_chat_queue_cancel(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let outer_sid = body.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    let snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let sid = resolve_active_backend_id(&snap, outer_sid);
    let qid = body.get("queueId").and_then(|v| v.as_str()).unwrap_or("");
    Json(state.runtime.cancel_queued_prompt(&sid, qid).await).into_response()
}

pub async fn handle_chat_queue_interrupt(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let outer_sid = body.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    let snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let sid = resolve_active_backend_id(&snap, outer_sid);
    let qid = body.get("queueId").and_then(|v| v.as_str()).unwrap_or("");
    match state.runtime.promote_queued_prompt(&sid, qid).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_chat_approve(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match state.runtime.respond_approval(&body).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_chat_answer(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match state.runtime.respond_question(&body).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_chat_model(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let outer_sid = body.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let active_sid = resolve_active_backend_id(&snap, &outer_sid);
    if active_sid != outer_sid {
        body["sessionId"] = json!(active_sid);
    }
    let res = match state.runtime.set_model(&body).await {
        Ok(v) => v,
        Err(e) => return bad_req(e),
    };
    if let (Some(cfg_id), Some(val)) = (
        body.get("configId").and_then(|v| v.as_str()),
        body.get("value").and_then(|v| v.as_str()),
    ) {
        let pref_target_sid = if !active_sid.is_empty() { &active_sid } else { &outer_sid };
        if !pref_target_sid.is_empty() {
            let _ = state.store.update_store(|store| {
                if !store.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
                    store["sessionPrefs"] = json!({});
                }
                if !store["sessionPrefs"].get(pref_target_sid).map(|v| v.is_object()).unwrap_or(false) {
                    store["sessionPrefs"][pref_target_sid] = json!({});
                }
                if !store["sessionPrefs"][pref_target_sid].get("config").map(|v| v.is_object()).unwrap_or(false) {
                    store["sessionPrefs"][pref_target_sid]["config"] = json!({});
                }
                store["sessionPrefs"][pref_target_sid]["config"][cfg_id] = json!(val);
                if cfg_id == "model" && !outer_sid.is_empty() {
                    if let Some(ab) = store
                        .get_mut("sessions")
                        .and_then(|s| s.get_mut(&outer_sid))
                        .and_then(|b| b.get_mut("activeBackend"))
                        .and_then(|a| a.as_object_mut())
                    {
                        let ab_sid = ab.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                        if ab_sid.is_empty() || ab_sid == pref_target_sid.as_str() {
                            ab.insert("model".into(), json!(val));
                        }
                    }
                }
                Ok(())
            });
            // When the Hub conversation's permission mode changes, propagate it to existing agy specialist children
            if cfg_id == "mode" && !val.trim().is_empty() {
                let prefix = format!("{outer_sid}::");
                let child_sids: Vec<String> = state
                    .specialist_sessions
                    .lock()
                    .await
                    .iter()
                    .filter(|(k, sid)| k.starts_with(&prefix) && sid.starts_with("agy:"))
                    .map(|(_, sid)| sid.clone())
                    .collect();
                for csid in child_sids {
                    let _ = state.store.update_store(|st| {
                        if !st.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
                            st["sessionPrefs"] = json!({});
                        }
                        st["sessionPrefs"][&csid]["config"]["mode"] = json!(val);
                        Ok(())
                    });
                    let _ = state
                        .runtime
                        .set_model(&json!({
                            "sessionId": csid,
                            "configId": "mode",
                            "value": val
                        }))
                        .await;
                }
            }
        }
    }
    Json(res).into_response()
}

// =========================================================================
// Internal MCP Bridge (`epoch-mcp.exe` callbacks) & Live Delegation Engine
// =========================================================================

pub async fn handle_internal_ask_question(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let tag = body.get("sessionTag").and_then(|v| v.as_str()).unwrap_or("");
    let session_id = state.runtime.resolve_session_by_tag(tag).await;
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("请选择");
    let questions = body.get("questions").cloned().unwrap_or_else(|| json!([]));
    match state
        .runtime
        .ask_interactive_question(&session_id, title, questions)
        .await
    {
        Ok(ans) => Json(ans).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_internal_list_specialists(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let tag = body.get("sessionTag").and_then(|v| v.as_str()).unwrap_or("");
    let raw_caller_id = match body
        .get("callerSessionId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        Some(cid) => cid.to_string(),
        None => state.runtime.resolve_session_by_tag(tag).await,
    };
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let caller_id = resolve_outer_session_id(&store, &raw_caller_id);
    let eff = resolve_effective_assembly(&store, &caller_id);
    if !eff.enabled {
        return Json(json!({
            "specialists": [],
            "mode": "off",
            "note": "当前会话处于单模型直做模式，未装配任何专精模型，请直接自行处理任务。"
        }))
        .into_response();
    }
    let list: Vec<Value> = eff
        .specialists
        .iter()
        .map(|s| {
            json!({
                "id": s.agent_id,
                "name": s.agent_name,
                "routeLabel": s.route_label,
                "engine": s.engine,
                "model": s.model,
                "reasoningEffort": s.reasoning_effort,
                "capability": s.capability,
                "description": s.description,
                "timeoutSec": s.timeout_sec,
                "whenToUse": s.when_to_use,
                "whenNotToUse": s.when_not_to_use
            })
        })
        .collect();
    Json(json!({
        "specialists": list,
        "mode": eff.assembly.mode,
        "allowWrite": eff.allow_write,
        "delegationMode": eff.delegation_mode
    }))
    .into_response()
}

pub async fn handle_internal_delegate_task(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match delegate_task_core(&state, &body, false).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => bad_req(e),
    }
}

pub(crate) async fn delegate_task_core(
    state: &Arc<AppState>,
    body: &Value,
    bypass_assembly_gate: bool,
) -> Result<Value, String> {
    let tag = body.get("sessionTag").and_then(|v| v.as_str()).unwrap_or("");
    let caller_id = match body
        .get("callerSessionId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        Some(cid) => cid.to_string(),
        None => state.runtime.resolve_session_by_tag(tag).await,
    };
    let agent_id = body.get("agentId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let brief = body.get("brief").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let new_session = body.get("newSession").and_then(|v| v.as_bool()).unwrap_or(false);
    let wait_timeout_ms = if body.get("async").and_then(|v| v.as_bool()) == Some(false) {
        body.get("waitTimeoutMs")
            .and_then(|v| v.as_u64())
            .filter(|&n| n > 0)
            .unwrap_or(115_000)
    } else {
        body.get("waitTimeoutMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(1_500)
    };
    let depth = body.get("depth").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
    check_delegation_guard(depth, None, &agent_id)?;

    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let caller_id = resolve_outer_session_id(&store, &caller_id);
    let Some(agent) = store.get("agents").and_then(|m| m.get(&agent_id)).cloned() else {
        return Err(format!("未找到专精角色：{agent_id}"));
    };
    let eff_assembly = resolve_effective_assembly(&store, &caller_id);
    if !bypass_assembly_gate && !caller_id.is_empty() {
        if !eff_assembly.enabled {
            return Err("当前会话已切换为单模型直做模式，未开启专精委派；请直接自行处理任务，勿再调用 delegate_task。".into());
        }
        if !eff_assembly.allowed_ids.contains(&agent_id) {
            return Err(format!(
                "专精「{agent_id}」不在当前会话已装配专精清单内（请调用 list_specialists 查看允许委派的专精）。"
            ));
        }
    }
    let hub_project = store
        .get("sessions")
        .and_then(|s| s.get(&caller_id))
        .and_then(|b| b.get("project"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let hub_project = if hub_project.is_empty() && !caller_id.is_empty() {
        state
            .runtime
            .get_conversation(&caller_id, "", "")
            .await
            .ok()
            .and_then(|c| c.get("cwd").and_then(|v| v.as_str()).map(String::from))
            .unwrap_or_default()
    } else {
        hub_project
    };
    let cwd = body
        .get("cwd")
        .or_else(|| body.get("cwdOverride"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| hub_project.clone());
    let bind_project = if !hub_project.is_empty() {
        hub_project.clone()
    } else {
        cwd.clone()
    };

    let run_id = format!("del-{}", &new_uuid_like()[..10]);
    let started_inst = Instant::now();
    let parent_turn_id = if !caller_id.is_empty() {
        state.runtime.active_turn_id_for(&caller_id).await
    } else {
        String::new()
    };
    if let Err(existing_run_id) = state
        .active_runs
        .try_register(&caller_id, &agent_id, &cwd, &run_id)
        .await
    {
        return Ok(json!({
            "status": "already_running",
            "runId": existing_run_id,
            "message": "同一专精正在该仓库运行中，请调用 wait_delegation 继续等待"
        }));
    }

    let eff_spec = eff_assembly
        .specialists
        .iter()
        .find(|s| s.agent_id == agent_id);
    let capability = agent.get("capability").and_then(|v| v.as_str()).unwrap_or("readonly").to_string();
    let engine = agent.get("engine").and_then(|v| v.as_str()).unwrap_or("codex").to_string();
    let agent_name = agent.get("name").and_then(|v| v.as_str()).unwrap_or(&agent_id).to_string();
    let model = eff_spec
        .map(|s| s.model.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            agent
                .get("model")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();
    let reasoning_effort = eff_spec
        .map(|s| s.reasoning_effort.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            agent
                .get("reasoningEffort")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();
    let configured_timeout_sec = eff_spec
        .map(|s| s.timeout_sec)
        .filter(|&n| n > 0)
        .or_else(|| agent.get("timeoutSec").and_then(|v| v.as_u64()).filter(|&n| n > 0))
        .unwrap_or(eff_assembly.default_timeout_sec.max(240));
    let explicit_ai_timeout = body
        .get("timeoutSec")
        .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f.round() as u64)))
        .filter(|&n| n > 0);
    let timeout_plan = compute_adaptive_delegation_timeout(
        explicit_ai_timeout,
        configured_timeout_sec,
        &engine,
        &capability,
        &reasoning_effort,
        &brief,
    );
    let timeout_sec = timeout_plan.initial_sec;
    let hard_cap_sec = timeout_plan.hard_cap_sec;
    let idle_sec = timeout_plan.idle_sec;
    let timeout_source = timeout_plan.source;
    let wants_worktree = capability == "write"
        && body
            .get("useWorktree")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| agent.get("useWorktree").and_then(|v| v.as_bool()).unwrap_or(false));
    let worktree_info: Option<WorktreeInfo> = if wants_worktree && !cwd.is_empty() {
        let wt_root = epoch_core::default_data_dir().join("worktrees");
        create_worktree(&cwd, &run_id, &wt_root).ok()
    } else {
        None
    };
    let effective_cwd = worktree_info
        .as_ref()
        .map(|w| w.worktree_path.clone())
        .unwrap_or_else(|| cwd.clone());
    let reuse_key = format!("{caller_id}::{agent_id}::{}", cwd.to_lowercase());
    let brief_snippet: String = brief.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(32).collect();
    let child_title = if brief_snippet.is_empty() {
        format!("[专精] {agent_name}")
    } else {
        format!("[专精] {agent_name} · {brief_snippet}")
    };

    // Resolve or create reusable child session for non-worktree runs (worktree runs always start fresh in isolated dir)
    let existing_child_sid = if !new_session && worktree_info.is_none() {
        state.specialist_sessions.lock().await.get(&reuse_key).cloned()
    } else {
        None
    };
    let reused_session = existing_child_sid.is_some();

    // Inherit the parent Hub conversation's permission mode (`mode`, e.g. yolo / auto_edit / default)
    // instead of letting specialist delegations silently fall back to Antigravity's default Ask mode.
    let active_caller_sid = resolve_active_backend_id(&store, &caller_id);
    let mut inherited_hub_mode = store
        .get("sessionPrefs")
        .and_then(|p| p.get(&caller_id))
        .and_then(|x| x.get("config"))
        .and_then(|c| c.get("mode"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if active_caller_sid != caller_id {
                store
                    .get("sessionPrefs")
                    .and_then(|p| p.get(&active_caller_sid))
                    .and_then(|x| x.get("config"))
                    .and_then(|c| c.get("mode"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            }
        })
        .unwrap_or_default();
    if inherited_hub_mode.is_empty() && active_caller_sid.starts_with("agy:") {
        inherited_hub_mode = state.runtime.get_session_mode(&active_caller_sid).await;
    }
    if inherited_hub_mode.is_empty() && caller_id.starts_with("agy:") && caller_id != active_caller_sid {
        inherited_hub_mode = state.runtime.get_session_mode(&caller_id).await;
    }

    let child_session_id = if let Some(sid) = existing_child_sid {
        // Keep reused specialist session aligned with the latest route override / agent config / Hub mode
        if !model.is_empty() {
            let _ = state
                .runtime
                .set_model(&json!({
                    "sessionId": sid,
                    "configId": "model",
                    "value": model
                }))
                .await;
        }
        if !reasoning_effort.is_empty() {
            let _ = state
                .runtime
                .set_model(&json!({
                    "sessionId": sid,
                    "configId": "reasoning_effort",
                    "value": reasoning_effort
                }))
                .await;
        }
        if engine == "agy" && !inherited_hub_mode.is_empty() {
            let cur_child_mode = state.runtime.get_session_mode(&sid).await;
            if cur_child_mode != inherited_hub_mode {
                let _ = state
                    .runtime
                    .set_model(&json!({
                        "sessionId": sid,
                        "configId": "mode",
                        "value": inherited_hub_mode
                    }))
                    .await;
            }
        }
        sid
    } else {
        let mut create_payload = json!({
            "engine": engine,
            "providerId": agent.get("providerId"),
            "model": model,
            "reasoningEffort": reasoning_effort,
            "cwd": effective_cwd,
            "title": child_title,
            "systemPrompt": agent.get("systemPrompt"),
            "mcpServerIds": agent.get("mcpServerIds"),
            "allowWorkspaceRead": true,
            "sandboxReadonly": capability != "write",
            "isSpecialistChild": true
        });
        if engine == "agy" && !inherited_hub_mode.is_empty() {
            create_payload["mode"] = json!(inherited_hub_mode);
        }
        match state.runtime.create_session(&create_payload).await {
            Ok(sid) => {
                if worktree_info.is_none() {
                    state.specialist_sessions.lock().await.insert(reuse_key.clone(), sid.clone());
                }
                sid
            }
            Err(e) => {
                if let Some(wt) = &worktree_info {
                    let _ = remove_worktree(&wt.repo_cwd, &wt.worktree_path, &wt.branch, true);
                }
                state.active_runs.release(&caller_id, &agent_id, &cwd, &run_id).await;
                return Err(e);
            }
        }
    };

    // Bind specialist child session to the parent Hub's workspace & `delegatedFrom`
    // and persist effective model/reasoning/mode prefs so restarts replay them accurately.
    if !child_session_id.is_empty() && !caller_id.is_empty() {
        let (cprov, chost, cnid) = parse_session_key(&child_session_id);
        let mode_to_persist = if engine == "agy" && !inherited_hub_mode.is_empty() {
            Some(inherited_hub_mode.clone())
        } else {
            None
        };
        let resolved_reasoning_pref: Option<(String, String)> = if !reasoning_effort.is_empty() {
            if engine == "agy" {
                state
                    .runtime
                    .resolve_agy_reasoning_for_session(&child_session_id, &reasoning_effort)
                    .await
                    .or_else(|| Some(("reasoning_effort".into(), reasoning_effort.clone())))
            } else {
                Some(("reasoning_effort".into(), reasoning_effort.clone()))
            }
        } else {
            None
        };
        let model_to_persist = if !model.is_empty() { Some(model.clone()) } else { None };
        let _ = state.store.update_store(|st| {
            if !st.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
                st["sessions"] = json!({});
            }
            let existing = st["sessions"].get(&child_session_id).cloned();
            let mut rec = existing.unwrap_or_else(|| {
                json!({
                    "ref": { "provider": cprov, "hostId": chost, "nativeId": cnid },
                    "versions": [],
                    "tasks": [],
                    "labels": [],
                    "note": ""
                })
            });
            rec["project"] = json!(bind_project);
            rec["delegatedFrom"] = json!(caller_id);
            rec["agentId"] = json!(agent_id);
            rec["agentName"] = json!(agent_name);
            rec["lastDelegationId"] = json!(run_id);
            if rec.get("title").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                rec["title"] = json!(child_title);
            }
            st["sessions"][&child_session_id] = rec;
            if model_to_persist.is_some() || resolved_reasoning_pref.is_some() || mode_to_persist.is_some() {
                if !st.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
                    st["sessionPrefs"] = json!({});
                }
                if let Some(m) = &model_to_persist {
                    st["sessionPrefs"][&child_session_id]["config"]["model"] = json!(m);
                }
                if let Some((rcid, rval)) = &resolved_reasoning_pref {
                    st["sessionPrefs"][&child_session_id]["config"][rcid] = json!(rval);
                }
                if let Some(md) = &mode_to_persist {
                    st["sessionPrefs"][&child_session_id]["config"]["mode"] = json!(md);
                }
            }
            Ok(())
        });
    }

    let shared_entries = build_shared_context_entries(&store, &caller_id, &run_id);
    let hub_topic = resolve_hub_topic(&store, &caller_id);
    let shared_context_count = shared_entries.len();
    let effective_prompt = format_shared_context_prompt(&hub_topic, &shared_entries, &brief);

    let wt_json = worktree_info.as_ref().map(|w| {
        json!({
            "path": w.worktree_path,
            "repoCwd": w.repo_cwd,
            "branch": w.branch,
            "baseCommit": w.base_commit,
            "status": "active",
            "totalFiles": 0,
            "totalAdded": 0,
            "totalRemoved": 0
        })
    });

    let mut del_record = json!({
        "id": run_id,
        "runId": run_id,
        "parentSessionId": caller_id,
        "parentTurnId": parent_turn_id,
        "childSessionId": child_session_id,
        "reusedSession": reused_session,
        "sharedContextCount": shared_context_count,
        "agentId": agent_id,
        "agentName": agent_name,
        "engine": engine,
        "model": model,
        "reasoningEffort": reasoning_effort,
        "capability": capability,
        "cwd": effective_cwd,
        "repoCwd": cwd,
        "brief": brief,
        "status": "running",
        "timeoutSec": timeout_sec,
        "timeoutHardCapSec": hard_cap_sec,
        "timeoutSource": timeout_source,
        "progressText": if worktree_info.is_some() {
            format!("正在独立 Worktree 中由 {agent_name}（{engine}）并行执行…（预算 {timeout_sec}s）")
        } else {
            format!("正在由 {agent_name}（{engine}）执行…（预算 {timeout_sec}s）")
        },
        "startedAt": now_iso_utc(),
        "completedAt": Value::Null,
        "durationMs": 0
    });
    if let Some(wj) = &wt_json {
        del_record["worktree"] = wj.clone();
    }
    let _ = state.store.update_store(|st| {
        if !st.get("delegations").map(|v| v.is_object()).unwrap_or(false) {
            st["delegations"] = json!({});
        }
        st["delegations"][&run_id] = del_record.clone();
        Ok(())
    });
    state.event_bus.emit(json!({ "type": "delegation.updated", "delegation": del_record }));

    let (tx, mut rx) = watch::channel::<Option<Value>>(None);
    let state_bg = state.clone();
    let run_id_bg = run_id.clone();
    let caller_bg = caller_id.clone();
    let agent_bg = agent_id.clone();
    let cwd_bg = cwd.clone();
    let child_sid_bg = child_session_id.clone();
    let wt_bg = worktree_info.clone();
    let tx_bg = tx.clone();

    let task = tokio::spawn(async move {
        // Worktree-isolated write tasks run truly in parallel without holding the shared repo write mutex!
        let write_lock = if capability == "write" && wt_bg.is_none() && !cwd_bg.is_empty() {
            Some(state_bg.write_locks.lock_for(&cwd_bg).await)
        } else {
            None
        };
        let mut timed_out_partial = String::new();
        let res = {
            let _guard = match write_lock.as_ref() {
                Some(m) => Some(m.lock().await),
                None => None,
            };
            let prompt_body = json!({
                "sessionId": child_sid_bg,
                "prompt": effective_prompt
            });
            let mut ev_rx = state_bg.event_bus.subscribe();
            let mut current_deadline_sec = timeout_sec.max(60);
            let mut extensions: u32 = 0;
            let mut last_activity = Instant::now();
            let mut waiting_for_user = false;
            let run_started = Instant::now();
            let turn_fut = state_bg.runtime.send_prompt_and_wait(&prompt_body);
            tokio::pin!(turn_fut);
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            let outcome: Result<Result<Value, String>, String> = loop {
                tokio::select! {
                    r = &mut turn_fut => break Ok(r),
                    ev = ev_rx.recv() => {
                        if let Ok(val) = ev {
                            if val.get("sessionId").and_then(|v| v.as_str()) == Some(child_sid_bg.as_str()) {
                                match val.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                                    "chat.approval_request" | "chat.question_request" => {
                                        waiting_for_user = true;
                                        last_activity = Instant::now();
                                    }
                                    "chat.approval_resolved" | "chat.question_resolved" => {
                                        waiting_for_user = false;
                                        last_activity = Instant::now();
                                    }
                                    "chat.delta" | "chat.tool_call" | "chat.turn_start" => {
                                        waiting_for_user = false;
                                        last_activity = Instant::now();
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    _ = tick.tick() => {
                        if waiting_for_user {
                            last_activity = Instant::now();
                            continue;
                        }
                        let idle_elapsed = last_activity.elapsed().as_secs();
                        if idle_elapsed >= idle_sec {
                            break Err(format!("专精长时间无响应（空闲 >{idle_sec}s）"));
                        }
                        let total_elapsed = run_started.elapsed().as_secs();
                        if total_elapsed >= current_deadline_sec {
                            if idle_elapsed <= 60 && current_deadline_sec < hard_cap_sec {
                                current_deadline_sec = current_deadline_sec.saturating_add(240).min(hard_cap_sec);
                                extensions += 1;
                                let ext_msg = format!(
                                    "检测到专精仍在活跃推进，已自动顺延超时至 {current_deadline_sec}s（第 {extensions} 次）…"
                                );
                                let mut updated = json!({});
                                let _ = state_bg.store.update_store(|st| {
                                    if let Some(d) = st.get_mut("delegations").and_then(|m| m.get_mut(&run_id_bg)) {
                                        d["timeoutSec"] = json!(current_deadline_sec);
                                        d["timeoutExtensions"] = json!(extensions);
                                        d["progressText"] = json!(ext_msg);
                                        updated = d.clone();
                                    }
                                    Ok(())
                                });
                                if updated.is_object() {
                                    state_bg.event_bus.emit(json!({ "type": "delegation.updated", "delegation": updated }));
                                }
                                continue;
                            }
                            let suffix = if extensions > 0 {
                                format!("，已自动顺延 {extensions} 次")
                            } else {
                                String::new()
                            };
                            break Err(format!("专精执行超时（>{current_deadline_sec}s{suffix}）"));
                        }
                    }
                }
            };

            match outcome {
                Ok(Ok(v)) => {
                    let txt = v.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string();
                    let u = v.get("usage").cloned().filter(|u| u.is_object());
                    if txt.trim().is_empty() {
                        Err("专精模型未返回任何有效内容（可能达到轮次上限、上下文超限或上游异常终止）".into())
                    } else {
                        Ok((txt, u))
                    }
                }
                Ok(Err(e)) => Err(e),
                Err(err_msg) => {
                    // Finalize child state and wake the Hub immediately; run ACP cancel in background
                    // so a slow `session/cancel` can never block waking `wait_delegation`.
                    timed_out_partial = state_bg
                        .runtime
                        .finalize_interrupted_turn(&child_sid_bg, "failed", &err_msg)
                        .await;
                    let rt_cancel = state_bg.runtime.clone();
                    let sid_cancel = child_sid_bg.clone();
                    tokio::spawn(async move {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(4),
                            rt_cancel.interrupt(&sid_cancel),
                        )
                        .await;
                    });
                    Err(err_msg)
                }
            }
        };

        state_bg
            .active_runs
            .release(&caller_bg, &agent_bg, &cwd_bg, &run_id_bg)
            .await;

        let elapsed_ms = started_inst.elapsed().as_millis() as u64;
        let completed_at = now_iso_utc();
        let final_payload = match res {
            Ok((text, usage_opt)) => {
                let summary = truncate_for_hub_summary(&text, 3500);
                let mut mentioned_files = extract_mentioned_files(&text);
                let wt_stats = wt_bg.as_ref().map(|wt| {
                    let diff = get_worktree_diff(&wt.worktree_path, &wt.base_commit);
                    let diff_paths: Vec<String> = diff.files.iter().map(|f| f.path.clone()).collect();
                    (diff.total_files, diff.total_added, diff.total_removed, diff_paths)
                });
                if let Some((_, _, _, ref diff_paths)) = wt_stats {
                    for p in diff_paths {
                        if !mentioned_files.iter().any(|x| x.eq_ignore_ascii_case(p)) {
                            mentioned_files.push(p.clone());
                        }
                    }
                }
                let mut updated = json!({});
                let _ = state_bg.store.update_store(|st| {
                    if let Some(d) = st.get_mut("delegations").and_then(|m| m.get_mut(&run_id_bg)) {
                        d["status"] = json!("completed");
                        d["progressText"] = json!("已完成");
                        d["summary"] = json!(summary);
                        if !mentioned_files.is_empty() {
                            d["files"] = json!(mentioned_files);
                        }
                        if let (Some((tf, ta, tr, _)), Some(wt_obj)) = (
                            &wt_stats,
                            d.get_mut("worktree").and_then(|v| v.as_object_mut()),
                        ) {
                            wt_obj.insert("totalFiles".into(), json!(tf));
                            wt_obj.insert("totalAdded".into(), json!(ta));
                            wt_obj.insert("totalRemoved".into(), json!(tr));
                        }
                        if let Some(u) = &usage_opt {
                            d["usage"] = u.clone();
                        }
                        d["completedAt"] = json!(completed_at);
                        d["durationMs"] = json!(elapsed_ms);
                        updated = d.clone();
                    }
                    Ok(())
                });
                state_bg.event_bus.emit(json!({ "type": "delegation.updated", "delegation": updated }));
                json!({
                    "status": "completed",
                    "runId": run_id_bg,
                    "childSessionId": child_sid_bg,
                    "usage": usage_opt,
                    "durationMs": elapsed_ms,
                    "summary": summary,
                    "worktree": updated.get("worktree").cloned().unwrap_or(Value::Null)
                })
            }
            Err(err) => {
                let partial_summary = if !timed_out_partial.trim().is_empty() {
                    truncate_for_hub_summary(&timed_out_partial, 1800)
                } else {
                    String::new()
                };
                let mut updated = json!({});
                let _ = state_bg.store.update_store(|st| {
                    if let Some(d) = st.get_mut("delegations").and_then(|m| m.get_mut(&run_id_bg)) {
                        d["status"] = json!("failed");
                        d["progressText"] = json!(err);
                        d["error"] = json!(err);
                        if !partial_summary.is_empty() {
                            d["summary"] = json!(partial_summary);
                        }
                        d["completedAt"] = json!(completed_at);
                        d["durationMs"] = json!(elapsed_ms);
                        updated = d.clone();
                    }
                    Ok(())
                });
                state_bg.event_bus.emit(json!({ "type": "delegation.updated", "delegation": updated }));
                json!({
                    "status": "failed",
                    "runId": run_id_bg,
                    "childSessionId": child_sid_bg,
                    "durationMs": elapsed_ms,
                    "error": err,
                    "partialSummary": if partial_summary.is_empty() { Value::Null } else { json!(partial_summary) },
                    "suggestion": "该专精任务已停止，请勿继续等待此 runId；请直接基于已有信息汇总、缩小任务范围或调高超时后重新派单。"
                })
            }
        };

        let _ = tx_bg.send(Some(final_payload));
        state_bg.delegation_runs.lock().await.remove(&run_id_bg);
    });

    state.delegation_runs.lock().await.insert(
        run_id.clone(),
        LiveDelegation {
            abort_handle: task.abort_handle(),
            child_session_id: child_session_id.clone(),
            caller_id,
            agent_id,
            cwd,
            rx: rx.clone(),
            tx,
        },
    );

    // Wait briefly (default 1.5s) for instant completion; otherwise return `running`
    // immediately so sibling parallel `delegate_task` calls launch concurrently without blocking.
    let waited = if wait_timeout_ms == 0 {
        Err(())
    } else {
        tokio::time::timeout(Duration::from_millis(wait_timeout_ms), async {
            loop {
                if let Some(done) = rx.borrow().clone() {
                    return done;
                }
                if rx.changed().await.is_err() {
                    return json!({ "status": "cancelled", "runId": run_id });
                }
            }
        })
        .await
        .map_err(|_| ())
    };

    match waited {
        Ok(done_val) => Ok(done_val),
        Err(_) => Ok(json!({
            "status": "running",
            "runId": run_id,
            "childSessionId": child_session_id,
            "message": "专精任务已在后台启动（支持并行派单）。如有其他并行任务请立即继续派发；全部派发后调用 wait_delegations(runIds=[...]) 批量等待（或单个任务调 wait_delegation(runId)），切勿重复派单。"
        })),
    }
}

async fn resolve_delegation_wait_snapshot(state: &Arc<AppState>, run_id: &str) -> Value {
    let live_done = state
        .delegation_runs
        .lock()
        .await
        .get(run_id)
        .and_then(|d| d.rx.borrow().clone());
    if let Some(done) = live_done {
        return done;
    }
    let still_live = state.delegation_runs.lock().await.contains_key(run_id);
    if still_live {
        return json!({
            "status": "running",
            "runId": run_id,
            "message": "专精任务仍在执行中"
        });
    }
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    store
        .get("delegations")
        .and_then(|m| m.get(run_id))
        .cloned()
        .unwrap_or_else(|| json!({ "status": "not_found", "runId": run_id, "error": "未找到委派记录" }))
}

pub async fn handle_internal_wait_delegation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let wait_timeout_ms = body
        .get("waitTimeoutMs")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .unwrap_or(115_000);

    // Batch concurrent wait mode (`runIds`)
    if let Some(arr) = body.get("runIds").and_then(|v| v.as_array()) {
        let mut seen = HashSet::new();
        let run_ids: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty() && seen.insert(s.clone()))
            .take(12)
            .collect();
        if run_ids.is_empty() {
            return bad_req("runIds 不能为空");
        }
        let wait_any = body.get("waitMode").and_then(|v| v.as_str()) == Some("any");

        let mut live_rxs: Vec<(String, watch::Receiver<Option<Value>>)> = Vec::new();
        {
            let guard = state.delegation_runs.lock().await;
            for rid in &run_ids {
                if let Some(d) = guard.get(rid) {
                    if d.rx.borrow().is_none() {
                        live_rxs.push((rid.clone(), d.rx.clone()));
                    }
                }
            }
        }

        if !live_rxs.is_empty() {
            let mut join_set = tokio::task::JoinSet::new();
            for (rid, mut rx) in live_rxs {
                join_set.spawn(async move {
                    loop {
                        if let Some(done) = rx.borrow().clone() {
                            return (rid, done);
                        }
                        if rx.changed().await.is_err() {
                            return (rid, json!({ "status": "cancelled" }));
                        }
                    }
                });
            }
            let _ = tokio::time::timeout(Duration::from_millis(wait_timeout_ms), async {
                if wait_any {
                    let _ = join_set.join_next().await;
                } else {
                    while join_set.join_next().await.is_some() {}
                }
            })
            .await;
            join_set.abort_all();
        }

        let mut results = Vec::with_capacity(run_ids.len());
        let mut pending_run_ids = Vec::new();
        for rid in &run_ids {
            let item = resolve_delegation_wait_snapshot(&state, rid).await;
            if item.get("status").and_then(|v| v.as_str()) == Some("running") {
                pending_run_ids.push(rid.clone());
            }
            results.push(item);
        }
        let all_done = pending_run_ids.is_empty();
        return Json(json!({
            "status": if all_done { "completed" } else { "running" },
            "allDone": all_done,
            "pendingRunIds": pending_run_ids,
            "results": results,
            "message": if all_done {
                "全部并行专精任务已结束"
            } else {
                "仍有部分专精任务在执行中，可再次调用 wait_delegations(runIds=pendingRunIds) 继续等待"
            }
        }))
        .into_response();
    }

    let run_id = body.get("runId").and_then(|v| v.as_str()).unwrap_or("").to_string();

    let live_rx = state
        .delegation_runs
        .lock()
        .await
        .get(&run_id)
        .map(|d| d.rx.clone());

    if let Some(mut rx) = live_rx {
        let waited = tokio::time::timeout(Duration::from_millis(wait_timeout_ms), async {
            loop {
                if let Some(done) = rx.borrow().clone() {
                    return done;
                }
                if rx.changed().await.is_err() {
                    return json!({ "status": "cancelled", "runId": run_id });
                }
            }
        })
        .await;
        if let Ok(done_val) = waited {
            return Json(done_val).into_response();
        }
        return Json(json!({
            "status": "running",
            "runId": run_id,
            "message": "专精任务仍在执行中，可再次调用 wait_delegation(runId) 继续等待"
        }))
        .into_response();
    }

    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let Some(d) = store.get("delegations").and_then(|m| m.get(&run_id)).cloned() else {
        return bad_req(format!("未找到委派记录：{run_id}"));
    };
    Json(d).into_response()
}

pub async fn handle_cancel_delegation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let run_id = body.get("runId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if let Some(live) = state.delegation_runs.lock().await.remove(&run_id) {
        live.abort_handle.abort();
        if !live.child_session_id.is_empty() {
            let _ = state.runtime.interrupt(&live.child_session_id).await;
        }
        state
            .active_runs
            .release(&live.caller_id, &live.agent_id, &live.cwd, &run_id)
            .await;
        let _ = live.tx.send(Some(json!({
            "status": "cancelled",
            "runId": run_id
        })));
    }
    let mut updated = json!({});
    let _ = state.store.update_store(|st| {
        if let Some(d) = st.get_mut("delegations").and_then(|m| m.get_mut(&run_id)) {
            d["status"] = json!("cancelled");
            updated = d.clone();
        }
        Ok(())
    });
    if updated.is_object() {
        state.event_bus.emit(json!({ "type": "delegation.updated", "delegation": updated }));
    }
    Json(json!({ "ok": true, "runId": run_id })).into_response()
}

#[derive(Deserialize)]
pub struct SharedContextQuery {
    #[serde(rename = "parentSessionId")]
    parent_session_id: Option<String>,
}

pub async fn handle_get_shared_context(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SharedContextQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let parent_id = query.parent_session_id.unwrap_or_default();
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    Json(build_shared_context_json(&store, &parent_id)).into_response()
}

pub fn normalize_acceptance_checklist(input: &Value) -> Value {
    let summary = input
        .get("summary")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .chars()
        .take(240)
        .collect::<String>();
    let items: Vec<Value> = input
        .get("items")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(12)
                .enumerate()
                .filter_map(|(idx, raw)| {
                    let obj = raw.as_object()?;
                    let label = obj
                        .get("label")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if label.is_empty() {
                        return None;
                    }
                    let id = obj
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| format!("ac-{}", idx + 1));
                    let status = match obj.get("status").and_then(|v| v.as_str()).unwrap_or("pending") {
                        "in_progress" => "in_progress",
                        "passed" | "done" => "passed",
                        "failed" | "error" => "failed",
                        "skipped" => "skipped",
                        _ => "pending",
                    };
                    let verify_cmd = obj
                        .get("verifyCmd")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("")
                        .chars()
                        .take(200)
                        .collect::<String>();
                    let note = obj
                        .get("note")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("")
                        .chars()
                        .take(280)
                        .collect::<String>();
                    Some(json!({
                        "id": id,
                        "label": label.chars().take(160).collect::<String>(),
                        "status": status,
                        "verifyCmd": verify_cmd,
                        "note": note
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "summary": summary,
        "items": items,
        "updatedAt": now_iso_utc()
    })
}

async fn save_acceptance_for_session(state: &Arc<AppState>, session_id: &str, body: &Value) -> Value {
    let acceptance = normalize_acceptance_checklist(body);
    let _ = state.store.update_store(|st| {
        if !st.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
            st["sessions"] = json!({});
        }
        if !st["sessions"].get(session_id).map(|v| v.is_object()).unwrap_or(false) {
            st["sessions"][session_id] = json!({});
        }
        st["sessions"][session_id]["acceptance"] = acceptance.clone();
        Ok(())
    });
    state.event_bus.emit(json!({
        "type": "acceptance.updated",
        "sessionId": session_id,
        "acceptance": acceptance
    }));
    acceptance
}

pub async fn handle_internal_acceptance_checklist(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let tag = body.get("sessionTag").and_then(|v| v.as_str()).unwrap_or("");
    let raw_caller_id = match body
        .get("callerSessionId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        Some(cid) => cid.to_string(),
        None => state.runtime.resolve_session_by_tag(tag).await,
    };
    if raw_caller_id.is_empty() {
        return bad_req("未能定位对应的主会话");
    }
    let snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let caller_id = resolve_outer_session_id(&snap, &raw_caller_id);
    let acceptance = save_acceptance_for_session(&state, &caller_id, &body).await;
    Json(json!({ "ok": true, "sessionId": caller_id, "acceptance": acceptance })).into_response()
}

pub async fn handle_set_acceptance_checklist(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let session_id = body
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if session_id.is_empty() {
        return bad_req("缺少 sessionId");
    }
    let acceptance = save_acceptance_for_session(&state, &session_id, &body).await;
    Json(json!({ "ok": true, "sessionId": session_id, "acceptance": acceptance })).into_response()
}

pub async fn handle_session_switch_hub(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match switch_hub_core(&state, &body).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => bad_req(e),
    }
}

pub(crate) async fn switch_hub_core(
    state: &Arc<AppState>,
    body: &Value,
) -> Result<Value, String> {
    let outer_id = body
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if outer_id.is_empty() {
        return Err("缺少 sessionId".into());
    }
    let target_engine = body
        .get("engine")
        .and_then(|v| v.as_str())
        .unwrap_or("agy")
        .trim()
        .to_lowercase();
    let target_provider_id = body
        .get("providerId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let target_model = body
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let target_reasoning = body
        .get("reasoningEffort")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let auto_continue = body
        .get("autoContinue")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let binding = store.get("sessions").and_then(|s| s.get(&outer_id)).cloned().unwrap_or_else(|| json!({}));
    let (root_prov, _, _) = parse_session_key(&outer_id);
    let cur_backend = binding.get("activeBackend").cloned();
    let cur_sid = resolve_active_backend_id(&store, &outer_id);
    let cur_engine = cur_backend
        .as_ref()
        .and_then(|a| a.get("engine"))
        .and_then(|v| v.as_str())
        .unwrap_or(&root_prov)
        .to_lowercase();
    let cur_provider_id = cur_backend
        .as_ref()
        .and_then(|a| a.get("providerId"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cur_model = cur_backend
        .as_ref()
        .and_then(|a| a.get("model"))
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            store
                .get("sessionPrefs")
                .and_then(|p| p.get(&outer_id))
                .and_then(|x| x.get("config"))
                .and_then(|c| c.get("model"))
                .and_then(|v| v.as_str())
                .map(String::from)
        })
        .unwrap_or_default();

    let cur_prov_name = if cur_engine == "openai" && !cur_provider_id.is_empty() {
        store
            .get("providers")
            .and_then(|m| m.get(&cur_provider_id))
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("API")
            .to_string()
    } else {
        String::new()
    };
    let target_prov_name = if target_engine == "openai" && !target_provider_id.is_empty() {
        store
            .get("providers")
            .and_then(|m| m.get(&target_provider_id))
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("API")
            .to_string()
    } else {
        String::new()
    };

    // Fast path: same engine + same provider -> switch model in place without creating a slot
    let same_provider = target_engine == cur_engine
        && (target_engine != "openai" || target_provider_id == cur_provider_id);
    if same_provider {
        if !target_model.is_empty() {
            let mut mbody = json!({ "sessionId": cur_sid, "configId": "model", "value": target_model });
            if let Err(e) = state.runtime.set_model(&mbody).await {
                return Err(e);
            }
            if !target_reasoning.is_empty() {
                mbody = json!({ "sessionId": cur_sid, "configId": "reasoning_effort", "value": target_reasoning });
                let _ = state.runtime.set_model(&mbody).await;
            }
            let _ = state.store.update_store(|st| {
                if !st.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
                    st["sessionPrefs"] = json!({});
                }
                st["sessionPrefs"][&cur_sid]["config"]["model"] = json!(target_model);
                st["sessionPrefs"][&outer_id]["config"]["model"] = json!(target_model);
                if let Some(ab) = st
                    .get_mut("sessions")
                    .and_then(|s| s.get_mut(&outer_id))
                    .and_then(|b| b.get_mut("activeBackend"))
                    .and_then(|a| a.as_object_mut())
                {
                    ab.insert("model".into(), json!(target_model));
                    if !target_reasoning.is_empty() {
                        ab.insert("reasoningEffort".into(), json!(target_reasoning));
                    }
                    ab.insert(
                        "label".into(),
                        json!(short_engine_label(&target_engine, &target_prov_name, &target_model)),
                    );
                }
                Ok(())
            });
        } else if !target_reasoning.is_empty() {
            let mbody = json!({ "sessionId": cur_sid, "configId": "reasoning_effort", "value": target_reasoning });
            let _ = state.runtime.set_model(&mbody).await;
        }
        if auto_continue {
            let _ = state
                .runtime
                .send_prompt(&json!({
                    "sessionId": cur_sid,
                    "prompt": "请基于当前上下文继续推进。"
                }))
                .await;
        }
        state.event_bus.emit(json!({ "type": "catalog.updated", "reason": "switch-hub", "sessionId": outer_id }));
        return Ok(json!({
            "ok": true,
            "mode": "in_place",
            "sessionId": outer_id,
            "model": target_model
        }));
    }

    // Cross-engine in-thread relay: reuse or create a hidden backend slot bound to outer_id
    let cwd = binding
        .get("project")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let topic = resolve_hub_topic(&store, &outer_id);
    let eff_asm = resolve_effective_assembly(&store, &outer_id);
    let orch_id = eff_asm.assembly.preset_id.clone();
    let orch_enabled = eff_asm.enabled;

    let mut cur_conv = state
        .runtime
        .get_conversation(&cur_sid, &cwd, &topic)
        .await
        .ok();
    if let Some(ref mut cc) = cur_conv {
        if cur_sid == outer_id {
            let mut visited = HashSet::new();
            visited.insert(outer_id.clone());
            hydrate_fork_history(&state, &store, &outer_id, cc, &mut visited, 0).await;
        }
    }
    let cur_msgs = cur_conv
        .as_ref()
        .and_then(|c| c.get("messages"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let from_cursor = cur_msgs.len();
    let cur_model = if !cur_model.is_empty() {
        cur_model
    } else {
        cur_conv
            .as_ref()
            .and_then(|c| {
                c.get("model")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .or_else(|| c.get("models").and_then(|m| m.get("currentModelId")).and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
                    .or_else(|| {
                        c.get("configOptions")
                            .and_then(|v| v.as_array())
                            .and_then(|arr| arr.iter().find(|o| o.get("id").and_then(|v| v.as_str()) == Some("model")))
                            .and_then(|o| o.get("currentValue").and_then(|v| v.as_str()))
                            .filter(|s| !s.is_empty())
                    })
            })
            .unwrap_or("")
            .to_string()
    };

    let slot_key = format!("{target_engine}:{target_provider_id}");
    let existing_slot = binding
        .get("backendSlots")
        .and_then(|m| m.get(&slot_key))
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            if target_engine == root_prov && target_engine != "openai" {
                Some(outer_id.clone())
            } else {
                None
            }
        });

    let target_sid = if let Some(sid) = existing_slot {
        if !target_model.is_empty() {
            let _ = state
                .runtime
                .set_model(&json!({ "sessionId": sid, "configId": "model", "value": target_model }))
                .await;
        }
        sid
    } else {
        let create_opts = json!({
            "engine": target_engine,
            "providerId": target_provider_id,
            "model": target_model,
            "reasoningEffort": target_reasoning,
            "cwd": cwd,
            "title": if topic.is_empty() { "中枢接力槽位".to_string() } else { topic.clone() },
            "orchestratorEnabled": orch_enabled,
            "orchestratorId": orch_id,
        });
        match state.runtime.create_session(&create_opts).await {
            Ok(sid) => sid,
            Err(e) => return Err(format!("创建目标引擎会话槽位失败：{e}")),
        }
    };

    let to_cursor = if let Ok(mut tc) = state
        .runtime
        .get_conversation(&target_sid, &cwd, &topic)
        .await
    {
        if target_sid == outer_id {
            let mut visited = HashSet::new();
            visited.insert(outer_id.clone());
            hydrate_fork_history(&state, &store, &outer_id, &mut tc, &mut visited, 0).await;
        }
        tc.get("messages")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0)
    } else {
        0
    };

    let from_label = cur_backend
        .as_ref()
        .and_then(|a| a.get("label"))
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| short_engine_label(&cur_engine, &cur_prov_name, &cur_model));
    let to_label = short_engine_label(&target_engine, &target_prov_name, &target_model);

    let acceptance = binding.get("acceptance");
    let delegations: Vec<Value> = store
        .get("delegations")
        .and_then(|m| m.as_object())
        .map(|m| {
            m.values()
                .filter(|d| d.get("parentSessionId").and_then(|v| v.as_str()) == Some(outer_id.as_str()))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    let relay_packet = build_hub_relay_packet(
        &topic,
        &cur_msgs,
        acceptance,
        &delegations,
        &from_label,
        &to_label,
    );
    let now = now_iso_utc();
    let seg_id = format!("s-{}", &new_uuid_like()[..8]);
    let segment = json!({
        "id": seg_id,
        "fromSessionId": cur_sid,
        "toSessionId": target_sid,
        "fromCursor": from_cursor,
        "toCursor": to_cursor,
        "includesInherited": true,
        "fromLabel": from_label,
        "toLabel": to_label,
        "at": now,
    });
    let active_backend = json!({
        "sessionId": target_sid,
        "engine": target_engine,
        "providerId": target_provider_id,
        "model": target_model,
        "reasoningEffort": target_reasoning,
        "label": to_label,
        "switchedAt": now,
    });
    let relay_resource = json!({
        "uri": "dev-epoch://hub-relay-brief.md",
        "name": "hub-relay-brief.md",
        "mimeType": "text/markdown",
        "text": relay_packet,
    });

    let _ = state.store.update_store(|st| {
        if !st.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
            st["sessions"] = json!({});
        }
        if !st["sessions"].get(&outer_id).map(|v| v.is_object()).unwrap_or(false) {
            st["sessions"][&outer_id] = json!({});
        }
        {
            let outer_obj = st["sessions"][&outer_id].as_object_mut().unwrap();
            let slots = outer_obj
                .entry("backendSlots")
                .or_insert_with(|| json!({}));
            if let Some(sm) = slots.as_object_mut() {
                sm.insert(format!("{cur_engine}:{cur_provider_id}"), json!(cur_sid));
                sm.insert(slot_key.clone(), json!(target_sid));
            }
            let segs = outer_obj
                .entry("relaySegments")
                .or_insert_with(|| json!([]));
            if let Some(arr) = segs.as_array_mut() {
                arr.push(segment.clone());
            }
            outer_obj.insert("activeBackend".into(), active_backend.clone());
        }
        if target_sid != outer_id {
            if !st["sessions"].get(&target_sid).map(|v| v.is_object()).unwrap_or(false) {
                st["sessions"][&target_sid] = json!({});
            }
            let slot_obj = st["sessions"][&target_sid].as_object_mut().unwrap();
            slot_obj.insert("hiddenByRelay".into(), json!(true));
            slot_obj.insert("relayHostId".into(), json!(outer_id));
            slot_obj.insert("project".into(), json!(cwd));
            // Do NOT copy orchestratorEnabled/orchestratorId onto hidden relay slots —
            // `outer_id`'s `assembly` is the Single Source of Truth!
            slot_obj.remove("orchestratorEnabled");
            slot_obj.remove("orchestratorId");
            slot_obj.remove("allowedSpecialistIds");
            if !auto_continue {
                slot_obj.insert("pendingRelayResource".into(), relay_resource.clone());
            } else {
                slot_obj.remove("pendingRelayResource");
            }
        } else if !auto_continue {
            st["sessions"][&outer_id]["pendingRelayResource"] = relay_resource.clone();
        }
        Ok(())
    });

    if auto_continue {
        let _ = state
            .runtime
            .send_prompt(&json!({
                "sessionId": target_sid,
                "prompt": "请基于以上接班简报继续推进当前任务。",
                "resources": [relay_resource]
            }))
            .await;
    }

    state.event_bus.emit(json!({
        "type": "chat.relay",
        "sessionId": outer_id,
        "activeBackend": active_backend,
        "segment": segment,
    }));
    state.event_bus.emit(json!({
        "type": "catalog.updated",
        "reason": "switch-hub",
        "sessionId": outer_id,
    }));

    Ok(json!({
        "ok": true,
        "mode": "in_thread",
        "sessionId": outer_id,
        "activeBackend": active_backend,
        "segment": segment,
    }))
}

#[derive(Deserialize)]
pub struct WorktreeRunQuery {
    #[serde(rename = "runId")]
    run_id: Option<String>,
}

pub async fn handle_worktree_diff(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<WorktreeRunQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let run_id = query.run_id.unwrap_or_default();
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let Some(wt) = store
        .get("delegations")
        .and_then(|m| m.get(&run_id))
        .and_then(|d| d.get("worktree"))
    else {
        return bad_req("该委派记录未启用 Git Worktree");
    };
    let wt_path = wt.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let base = wt.get("baseCommit").and_then(|v| v.as_str()).unwrap_or("");
    Json(get_worktree_diff(wt_path, base)).into_response()
}

pub async fn handle_worktree_apply(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let run_id = body.get("runId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let cleanup = body.get("cleanup").and_then(|v| v.as_bool()).unwrap_or(true);
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let Some(wt) = store
        .get("delegations")
        .and_then(|m| m.get(&run_id))
        .and_then(|d| d.get("worktree"))
        .cloned()
    else {
        return bad_req("未找到对应的 Worktree 记录");
    };
    let repo_cwd = wt.get("repoCwd").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let wt_path = wt.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let branch = wt.get("branch").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let base = wt.get("baseCommit").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let applied = match apply_worktree_to_repo(&repo_cwd, &wt_path, &branch, &base) {
        Ok(r) => r,
        Err(e) => return bad_req(e),
    };
    if cleanup {
        let _ = remove_worktree(&repo_cwd, &wt_path, &branch, applied.method != "merge");
    }
    let mut updated = json!({});
    let _ = state.store.update_store(|st| {
        if let Some(d) = st.get_mut("delegations").and_then(|m| m.get_mut(&run_id)) {
            if let Some(wobj) = d.get_mut("worktree").and_then(|v| v.as_object_mut()) {
                wobj.insert("status".into(), json!("applied"));
                wobj.insert("applyMethod".into(), json!(applied.method));
                wobj.insert("appliedFiles".into(), json!(applied.applied_files));
            }
            updated = d.clone();
        }
        Ok(())
    });
    if updated.is_object() {
        state.event_bus.emit(json!({ "type": "delegation.updated", "delegation": updated }));
    }
    Json(applied).into_response()
}

pub async fn handle_worktree_discard(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let run_id = body.get("runId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let Some(wt) = store
        .get("delegations")
        .and_then(|m| m.get(&run_id))
        .and_then(|d| d.get("worktree"))
        .cloned()
    else {
        return bad_req("未找到对应的 Worktree 记录");
    };
    let repo_cwd = wt.get("repoCwd").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let wt_path = wt.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let branch = wt.get("branch").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let _ = remove_worktree(&repo_cwd, &wt_path, &branch, true);
    let mut updated = json!({});
    let _ = state.store.update_store(|st| {
        if let Some(d) = st.get_mut("delegations").and_then(|m| m.get_mut(&run_id)) {
            if let Some(wobj) = d.get_mut("worktree").and_then(|v| v.as_object_mut()) {
                wobj.insert("status".into(), json!("discarded"));
            }
            updated = d.clone();
        }
        Ok(())
    });
    if updated.is_object() {
        state.event_bus.emit(json!({ "type": "delegation.updated", "delegation": updated }));
    }
    Json(json!({ "ok": true, "runId": run_id })).into_response()
}

fn fork_now_iso() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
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
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{sub_ms:03}Z")
}

fn fork_snapshot_path(data_dir: &Path, child_id: &str) -> std::path::PathBuf {
    let safe_name: String = child_id
        .chars()
        .map(|c| match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '_' => c,
            _ => '_',
        })
        .collect();
    data_dir.join("fork-snapshots").join(format!("{safe_name}.json"))
}

fn slice_conv_for_fork(conv: &Value, cutoff_turn_id: Option<&str>) -> (Vec<Value>, Vec<Value>) {
    let turns = conv
        .get("turns")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let messages = conv
        .get("messages")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if let Some(cutoff) = cutoff_turn_id.filter(|s| !s.is_empty()) {
        if let Some(idx) = turns
            .iter()
            .position(|t| t.get("id").and_then(|v| v.as_str()) == Some(cutoff))
        {
            let keep_turns = turns[..=idx].to_vec();
            let keep_ids: HashSet<String> = keep_turns
                .iter()
                .filter_map(|t| t.get("id").and_then(|v| v.as_str()).map(String::from))
                .collect();
            let keep_messages = messages
                .into_iter()
                .filter(|m| match m.get("turnId").and_then(|v| v.as_str()) {
                    Some(tid) => keep_ids.contains(tid),
                    None => true,
                })
                .collect();
            return (keep_turns, keep_messages);
        }
        if let Some(last_idx) = messages
            .iter()
            .rposition(|m| m.get("turnId").and_then(|v| v.as_str()) == Some(cutoff))
        {
            return (turns, messages[..=last_idx].to_vec());
        }
    }
    (turns, messages)
}

fn save_fork_snapshot(
    data_dir: &Path,
    child_id: &str,
    parent_id: &str,
    parent_title: &str,
    cutoff_turn_id: Option<&str>,
    turns: &[Value],
    messages: &[Value],
) {
    if messages.is_empty() {
        return;
    }
    let dir = data_dir.join("fork-snapshots");
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let payload = json!({
        "version": 1,
        "childId": child_id,
        "parentId": parent_id,
        "parentTitle": parent_title,
        "cutoffTurnId": cutoff_turn_id,
        "createdAt": fork_now_iso(),
        "turns": turns,
        "messages": messages
    });
    if let Ok(text) = serde_json::to_string(&payload) {
        let _ = fs::write(fork_snapshot_path(data_dir, child_id), text);
    }
}

const SOFT_FORK_CONTEXT_MAX_CHARS: usize = 32_000;

fn extract_fork_cutoff_turn_id(fork_from: &Value) -> Option<&str> {
    fork_from.get("point").and_then(|p| {
        if matches!(
            p.get("kind").and_then(|v| v.as_str()),
            Some("turn") | Some("snapshot_turn")
        ) {
            p.get("turnId").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
        } else {
            None
        }
    })
}

fn clip_middle_chars(s: &str, max_chars: usize) -> String {
    let total = s.chars().count();
    if total <= max_chars {
        return s.to_string();
    }
    let head_n = max_chars * 2 / 3;
    let tail_n = max_chars.saturating_sub(head_n);
    let head: String = s.chars().take(head_n).collect();
    let tail: String = s.chars().skip(total.saturating_sub(tail_n)).collect();
    format!("{head}\n…（内容过长，已省略 {} 字）…\n{tail}", total.saturating_sub(head_n + tail_n))
}

fn build_soft_fork_context_markdown(
    parent_title: &str,
    messages: &[Value],
    max_chars: usize,
) -> String {
    let mut entries: Vec<String> = Vec::new();
    for m in messages {
        let role = match m.get("role").and_then(|v| v.as_str()) {
            Some("user") => "用户",
            Some("assistant") => "助手",
            _ => continue,
        };
        let text = m.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
        if text.is_empty() {
            continue;
        }
        entries.push(format!("### {role}\n{text}"));
    }
    if entries.is_empty() {
        return String::new();
    }
    let label = if parent_title.trim().is_empty() {
        "父对话"
    } else {
        parent_title.trim()
    };
    let header = format!(
        "Content of dev-epoch://soft-fork-context.md:\n# 分支继承上下文（继承自「{label}」）\n\n当前对话是从「{label}」分叉出的分支。以下为分叉点之前的历史对话记录，请将其作为既有上下文继续回答用户的后续请求（不要重复复述以下历史）：\n\n"
    );
    let footer = "\n\n<!-- /dev-epoch-context -->";
    let body_budget = max_chars.saturating_sub(header.chars().count() + footer.chars().count());

    let full_len: usize = entries.iter().map(|e| e.chars().count() + 2).sum();
    let body = if full_len <= body_budget {
        entries.join("\n\n")
    } else if entries.len() == 1 {
        clip_middle_chars(&entries[0], body_budget)
    } else {
        let first_cap = (body_budget / 6).clamp(400, 2_000).min(body_budget / 2);
        let first = clip_middle_chars(&entries[0], first_cap);
        let marker_reserve = 64;
        let mut remaining = body_budget.saturating_sub(first.chars().count() + marker_reserve);
        let mut tail_rev: Vec<String> = Vec::new();
        for entry in entries[1..].iter().rev() {
            let cost = entry.chars().count() + 2;
            if cost <= remaining {
                tail_rev.push(entry.clone());
                remaining -= cost;
            } else if tail_rev.is_empty() && remaining > 120 {
                tail_rev.push(clip_middle_chars(entry, remaining.saturating_sub(2)));
                break;
            } else {
                break;
            }
        }
        tail_rev.reverse();
        let omitted = entries.len().saturating_sub(1 + tail_rev.len());
        let mut parts = vec![first];
        if omitted > 0 {
            parts.push(format!("…（更早的 {omitted} 条历史消息已省略以控制上下文长度）…"));
        }
        parts.extend(tail_rev);
        parts.join("\n\n")
    };
    format!("{header}{body}{footer}")
}

async fn load_or_build_soft_fork_resource(
    state: &Arc<AppState>,
    store: &Value,
    child_id: &str,
    fork_from: &Value,
) -> Option<Value> {
    let parent_id = fork_from
        .get("sessionId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())?
        .to_string();
    let parent_binding = store.get("sessions").and_then(|s| s.get(&parent_id));
    let parent_pref_title = store
        .get("sessionPrefs")
        .and_then(|p| p.get(&parent_id))
        .and_then(|x| x.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let parent_title_hint = if !parent_pref_title.is_empty() {
        parent_pref_title
    } else {
        parent_binding
            .and_then(|b| b.get("title"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };

    let (parent_title, messages) = if let Some(snap) = read_fork_snapshot(state.store.directory(), child_id) {
        let pt = snap
            .get("parentTitle")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(if parent_title_hint.is_empty() { "父对话" } else { &parent_title_hint })
            .to_string();
        let msgs = snap
            .get("messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        (pt, msgs)
    } else {
        let parent_cwd = parent_binding
            .and_then(|b| b.get("project"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut pconv = state
            .runtime
            .get_conversation(&parent_id, &parent_cwd, &parent_title_hint)
            .await
            .ok()?;
        let mut visited = HashSet::new();
        visited.insert(child_id.to_string());
        visited.insert(parent_id.clone());
        hydrate_fork_history(state, store, &parent_id, &mut pconv, &mut visited, 1).await;
        let cutoff = extract_fork_cutoff_turn_id(fork_from);
        let (turns, msgs) = slice_conv_for_fork(&pconv, cutoff);
        if msgs.is_empty() {
            return None;
        }
        let pt = if !parent_title_hint.is_empty() {
            parent_title_hint
        } else {
            pconv
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("父对话")
                .to_string()
        };
        save_fork_snapshot(
            state.store.directory(),
            child_id,
            &parent_id,
            &pt,
            cutoff,
            &turns,
            &msgs,
        );
        (pt, msgs)
    };

    let ctx_md = build_soft_fork_context_markdown(&parent_title, &messages, SOFT_FORK_CONTEXT_MAX_CHARS);
    if ctx_md.is_empty() {
        None
    } else {
        Some(json!({
            "name": "soft-fork-context.md",
            "mimeType": "text/markdown",
            "text": ctx_md
        }))
    }
}

fn read_fork_snapshot(data_dir: &Path, child_id: &str) -> Option<Value> {
    let raw = fs::read_to_string(fork_snapshot_path(data_dir, child_id)).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let msgs = parsed.get("messages").and_then(|v| v.as_array())?;
    if msgs.is_empty() {
        None
    } else {
        Some(parsed)
    }
}

fn norm_msg_prefix(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect()
}

fn has_inherited_prefix(child_messages: &[Value], inherited_messages: &[Value]) -> bool {
    if inherited_messages.is_empty() {
        return true;
    }
    if child_messages.is_empty() {
        return false;
    }
    let inh_first_user = inherited_messages.iter().find(|m| {
        m.get("role").and_then(|v| v.as_str()) == Some("user")
            && !norm_msg_prefix(m.get("text").and_then(|v| v.as_str()).unwrap_or("")).is_empty()
    });
    let child_first_user = child_messages.iter().find(|m| {
        m.get("role").and_then(|v| v.as_str()) == Some("user")
            && !norm_msg_prefix(m.get("text").and_then(|v| v.as_str()).unwrap_or("")).is_empty()
    });
    if let (Some(im), Some(cm)) = (inh_first_user, child_first_user) {
        let a = norm_msg_prefix(im.get("text").and_then(|v| v.as_str()).unwrap_or(""));
        let b = norm_msg_prefix(cm.get("text").and_then(|v| v.as_str()).unwrap_or(""));
        return a == b;
    }
    child_messages.len() >= inherited_messages.len()
}

fn hydrate_fork_history<'a>(
    state: &'a Arc<AppState>,
    store: &'a Value,
    id: &'a str,
    conv: &'a mut Value,
    visited: &'a mut HashSet<String>,
    depth: usize,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
    Box::pin(async move {
        if depth >= 3 {
            return;
        }
        let binding = store.get("sessions").and_then(|s| s.get(id));
        let fork_from = match binding.and_then(|b| b.get("forkFrom")) {
            Some(f) => f,
            None => return,
        };
        let mode = fork_from.get("mode").and_then(|v| v.as_str()).unwrap_or("native");
        let parent_id = match fork_from
            .get("sessionId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            Some(p) => p.to_string(),
            None => return,
        };
        if visited.contains(&parent_id) {
            return;
        }

        let parent_binding = store.get("sessions").and_then(|s| s.get(&parent_id));
        let parent_pref_title = store
            .get("sessionPrefs")
            .and_then(|p| p.get(&parent_id))
            .and_then(|x| x.get("title"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let parent_cwd = parent_binding
            .and_then(|b| b.get("project"))
            .and_then(|v| v.as_str())
            .or_else(|| conv.get("cwd").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        let parent_title_hint = if !parent_pref_title.is_empty() {
            parent_pref_title.clone()
        } else {
            parent_binding
                .and_then(|b| b.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        };

        let mut source = read_fork_snapshot(state.store.directory(), id);
        if source.is_none() {
            if let Ok(mut pconv) = state
                .runtime
                .get_conversation(&parent_id, &parent_cwd, &parent_title_hint)
                .await
            {
                visited.insert(parent_id.clone());
                hydrate_fork_history(state, store, &parent_id, &mut pconv, visited, depth + 1).await;
                let cutoff = extract_fork_cutoff_turn_id(fork_from);
                let (turns, msgs) = slice_conv_for_fork(&pconv, cutoff);
                if !msgs.is_empty() {
                    let pt = if !parent_title_hint.is_empty() {
                        parent_title_hint.clone()
                    } else {
                        pconv
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or("父对话")
                            .to_string()
                    };
                    source = Some(json!({
                        "parentId": parent_id,
                        "parentTitle": pt,
                        "turns": turns,
                        "messages": msgs
                    }));
                }
            }
        }

        let parent_title = source
            .as_ref()
            .and_then(|s| s.get("parentTitle"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| (!parent_title_hint.is_empty()).then_some(parent_title_hint.as_str()))
            .unwrap_or("父对话")
            .to_string();
        conv["forkFrom"] = json!({
            "sessionId": parent_id,
            "parentTitle": parent_title,
            "mode": mode,
            "point": fork_from.get("point").cloned().unwrap_or(Value::Null),
            "at": fork_from.get("at").cloned().unwrap_or(Value::Null)
        });

        let Some(src) = source else {
            return;
        };
        let inh_msgs_raw = src
            .get("messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let inh_turns_raw = src
            .get("turns")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let child_msgs = conv
            .get("messages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let child_turns = conv
            .get("turns")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        if inh_msgs_raw.is_empty() || has_inherited_prefix(&child_msgs, &inh_msgs_raw) {
            return;
        }

        let tagged_turns: Vec<Value> = inh_turns_raw
            .into_iter()
            .map(|mut t| {
                if let Some(tid) = t.get("id").and_then(|v| v.as_str()).map(String::from) {
                    if !tid.starts_with("inh-") {
                        t["id"] = json!(format!("inh-{tid}"));
                    }
                }
                t["inherited"] = json!(true);
                t
            })
            .collect();

        let tagged_msgs: Vec<Value> = inh_msgs_raw
            .into_iter()
            .enumerate()
            .map(|(idx, mut m)| {
                let item_id = m
                    .get("itemId")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| idx.to_string());
                if !item_id.starts_with("inh-") {
                    m["itemId"] = json!(format!("inh-{item_id}"));
                }
                if let Some(tid) = m.get("turnId").and_then(|v| v.as_str()).map(String::from) {
                    if !tid.starts_with("inh-") {
                        m["turnId"] = json!(format!("inh-{tid}"));
                    }
                }
                m["seq"] = json!(idx + 1);
                m["inherited"] = json!(true);
                m["canFork"] = json!(false);
                m
            })
            .collect();

        let inh_count = tagged_msgs.len();
        let shifted_child_msgs: Vec<Value> = child_msgs
            .into_iter()
            .enumerate()
            .map(|(idx, mut m)| {
                m["seq"] = json!(inh_count + idx + 1);
                m
            })
            .collect();

        let mut merged_turns = tagged_turns;
        merged_turns.extend(child_turns);
        let mut merged_msgs = tagged_msgs;
        merged_msgs.extend(shifted_child_msgs);

        conv["inheritedEventCount"] = json!(inh_count);
        conv["turns"] = json!(merged_turns);
        conv["messages"] = json!(merged_msgs);
    })
}

#[cfg(test)]
mod acceptance_tests {
    use super::*;

    #[test]
    fn normalizes_and_caps_acceptance_checklist() {
        let raw = json!({
            "summary": "  会员分组多门店支持  ",
            "items": [
                { "id": "ac-1", "label": "接口支持 storeIds 过滤", "status": "done", "verifyCmd": "cargo test" },
                { "label": "   ", "status": "pending" },
                { "label": "前端筛选器回归", "status": "invalid_status", "note": "待执行" },
                { "label": "单测失败示例", "status": "error" }
            ]
        });
        let norm = normalize_acceptance_checklist(&raw);
        assert_eq!(norm["summary"], "会员分组多门店支持");
        let items = norm["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["status"], "passed");
        assert_eq!(items[0]["verifyCmd"], "cargo test");
        assert_eq!(items[1]["id"], "ac-3");
        assert_eq!(items[1]["status"], "pending");
        assert_eq!(items[2]["status"], "failed");
    }

    #[test]
    fn relay_packet_and_ping_pong_segment_stitching_work() {
        let store = json!({
            "sessions": {
                "agy:local:hub": {
                    "activeBackend": { "sessionId": "openai:local:wb1", "engine": "openai", "model": "glm-5" }
                },
                "openai:local:wb1": {
                    "hiddenByRelay": true,
                    "relayHostId": "agy:local:hub"
                }
            }
        });
        assert_eq!(resolve_active_backend_id(&store, "agy:local:hub"), "openai:local:wb1");
        assert_eq!(resolve_outer_session_id(&store, "openai:local:wb1"), "agy:local:hub");
        assert!(is_hidden_relay_slot(&store, "openai:local:wb1"));
        assert!(!is_hidden_relay_slot(&store, "agy:local:hub"));

        let packet = build_hub_relay_packet(
            "多门店过滤改造",
            &[json!({ "role": "user", "text": "帮我加 storeIds" })],
            Some(&json!({ "items": [{ "label": "接口改造", "status": "passed", "note": "done" }] })),
            &[
                json!({ "runId": "del-run-1", "agentName": "审查专精", "status": "running", "brief": "审查 diff" }),
                json!({ "runId": "del-wt-1", "agentName": "编码专精", "status": "completed", "summary": "已完成", "worktree": { "branch": "epoch-wt/del-wt-1", "status": "active", "totalFiles": 2 } }),
            ],
            "Antigravity · gemini-4-neon",
            "WorkBuddy · glm-5",
        );
        assert!(packet.contains("多门店过滤改造"));
        assert!(packet.contains("del-run-1"));
        assert!(packet.contains("epoch-wt/del-wt-1"));
        assert!(packet.contains("接口改造"));

        // Ping-pong A -> B -> A stitching preserves exact chronological order
        let mut slot_msgs: HashMap<String, Vec<Value>> = HashMap::new();
        slot_msgs.insert("A".into(), vec![
            json!({ "itemId": "a1", "role": "user", "text": "A1" }),
            json!({ "itemId": "a2", "role": "assistant", "text": "A2" }),
            json!({ "itemId": "a3", "role": "user", "text": "A3-back" }),
        ]);
        slot_msgs.insert("B".into(), vec![
            json!({ "itemId": "b1", "role": "user", "text": "B1" }),
            json!({ "itemId": "b2", "role": "assistant", "text": "B2" }),
        ]);
        let segs = vec![
            json!({ "id": "s1", "fromSessionId": "A", "toSessionId": "B", "fromCursor": 2, "toCursor": 0, "fromLabel": "A", "toLabel": "B" }),
            json!({ "id": "s2", "fromSessionId": "B", "toSessionId": "A", "fromCursor": 2, "toCursor": 2, "fromLabel": "B", "toLabel": "A" }),
        ];
        let stitched = stitch_relay_segments(&segs, &slot_msgs, "A");
        let texts: Vec<&str> = stitched.iter().filter_map(|m| m.get("text").and_then(|v| v.as_str())).collect();
        assert_eq!(texts, vec!["A1", "A2", "已从 A 切换至 B", "B1", "B2", "已从 B 切换至 A", "A3-back"]);

        // Legacy relay segment on a forked root session (missing `includesInherited`) auto-shifts
        // cursor past leading `inherited: true` parent messages so the branch's own Gemini turns stay intact
        let mut fork_slots: HashMap<String, Vec<Value>> = HashMap::new();
        fork_slots.insert("F".into(), vec![
            json!({ "itemId": "p1", "role": "user", "text": "Parent1", "inherited": true }),
            json!({ "itemId": "p2", "role": "assistant", "text": "Parent2", "inherited": true }),
            json!({ "itemId": "c1", "role": "user", "text": "Child1" }),
            json!({ "itemId": "c2", "role": "assistant", "text": "Child2" }),
        ]);
        fork_slots.insert("C".into(), vec![
            json!({ "itemId": "x1", "role": "user", "text": "Codex1" }),
        ]);
        let legacy_segs = vec![
            json!({ "id": "leg1", "fromSessionId": "F", "toSessionId": "C", "fromCursor": 2, "toCursor": 0, "fromLabel": "Gemini", "toLabel": "Codex" }),
        ];
        let leg_stitched = stitch_relay_segments(&legacy_segs, &fork_slots, "F");
        let leg_texts: Vec<&str> = leg_stitched.iter().filter_map(|m| m.get("text").and_then(|v| v.as_str())).collect();
        assert_eq!(leg_texts, vec!["Parent1", "Parent2", "Child1", "Child2", "已从 Gemini 切换至 Codex", "Codex1"]);

        // New relay segment with `includesInherited: true` uses exact cursor without double-shifting
        let new_segs = vec![
            json!({ "id": "new1", "fromSessionId": "F", "toSessionId": "C", "fromCursor": 4, "toCursor": 0, "includesInherited": true, "fromLabel": "Gemini", "toLabel": "Codex" }),
        ];
        let new_stitched = stitch_relay_segments(&new_segs, &fork_slots, "F");
        let new_texts: Vec<&str> = new_stitched.iter().filter_map(|m| m.get("text").and_then(|v| v.as_str())).collect();
        assert_eq!(new_texts, vec!["Parent1", "Parent2", "Child1", "Child2", "已从 Gemini 切换至 Codex", "Codex1"]);
    }

    #[test]
    fn assembly_dividers_anchor_between_turns_and_preserve_order() {
        let msgs = vec![
            json!({ "itemId": "u1", "turnId": "t1", "role": "user", "text": "Q1", "time": 1000 }),
            json!({ "itemId": "a1", "turnId": "t1", "role": "assistant", "text": "A1", "time": 1100 }),
            json!({ "itemId": "u2", "turnId": "t2", "role": "user", "text": "Q2", "time": 2000 }),
            json!({ "itemId": "a2", "turnId": "t2", "role": "assistant", "text": "A2", "time": 2100 }),
        ];
        let history = vec![
            json!({
                "id": "e1",
                "at": 1500,
                "afterTurnId": "t1",
                "fromMode": "off",
                "toMode": "preset",
                "text": "已切换装配：单模型 → 标准研发（编码）"
            }),
            json!({
                "id": "e2",
                "at": 2500,
                "afterTurnId": "t2",
                "fromMode": "preset",
                "toMode": "off",
                "text": "已卸载专精：标准研发 → 单模型直做"
            }),
        ];
        let out = inject_assembly_dividers(msgs, &history);
        let texts: Vec<&str> = out.iter().filter_map(|m| m.get("text").and_then(|v| v.as_str())).collect();
        assert_eq!(
            texts,
            vec![
                "Q1",
                "A1",
                "已切换装配：单模型 → 标准研发（编码）",
                "Q2",
                "A2",
                "已卸载专精：标准研发 → 单模型直做",
            ]
        );
        assert_eq!(out[2]["kind"], "assembly_divider");
        assert_eq!(out[5]["kind"], "assembly_divider");
    }

    #[test]
    fn move_session_project_preserves_state_clears_old_versions_and_updates_category() {
        let mut store = json!({
            "projects": {
                "D:\\ProjA": { "path": "D:\\ProjA", "name": "ProjA", "versions": [{ "id": "v1" }] }
            },
            "sessions": {
                "codex:local:s1": {
                    "project": "D:\\ProjA",
                    "versions": ["v1"],
                    "tasks": ["t1"],
                    "acceptance": { "summary": "ok", "items": [{ "id": "i1", "label": "a", "status": "passed" }] },
                    "assembly": { "mode": "preset", "presetId": "orch-1" },
                    "activeBackend": { "sessionId": "openai:local:slot1", "engine": "openai" },
                    "backendSlots": { "openai:p1": "openai:local:slot1" },
                    "relaySegments": [{ "fromSessionId": "codex:local:s1", "toSessionId": "openai:local:slot1" }],
                    "orchestratorEnabled": true,
                    "orchestratorId": "orch-1"
                },
                "openai:local:slot1": {
                    "hiddenByRelay": true,
                    "relayHostId": "codex:local:s1"
                }
            },
            "sessionPrefs": {
                "codex:local:s1": { "title": "重要对话", "category": "old-cat" }
            }
        });
        let new_cats = vec!["new-cat".to_string(), "extra-tag".to_string()];
        let (outer, slots, has_agy) = move_session_project_in_store(
            &mut store,
            "openai:local:slot1",
            "D:\\ProjB",
            Some(&new_cats),
        );
        assert_eq!(outer, "codex:local:s1");
        assert_eq!(has_agy, false);
        assert!(slots.contains(&"codex:local:s1".to_string()));
        assert!(slots.contains(&"openai:local:slot1".to_string()));
        let rec = &store["sessions"]["codex:local:s1"];
        assert_eq!(rec["project"], "D:\\ProjB");
        assert_eq!(rec["versions"], json!([]));
        assert_eq!(rec["tasks"], json!([]));
        assert_eq!(rec["acceptance"]["summary"], "ok");
        assert_eq!(rec["assembly"]["presetId"], "orch-1");
        assert_eq!(rec["activeBackend"]["sessionId"], "openai:local:slot1");
        assert_eq!(rec["relaySegments"].as_array().unwrap().len(), 1);
        assert!(store["sessionPrefs"]["codex:local:s1"].get("category").is_none());
        assert_eq!(store["sessionPrefs"]["codex:local:s1"]["categories"], json!(["new-cat", "extra-tag"]));
        assert_eq!(store["sessionPrefs"]["codex:local:s1"]["title"], "重要对话");
        assert_eq!(store["projects"]["D:\\ProjB"]["name"], "ProjB");
    }

    #[test]
    fn resolves_effective_permission_mode_with_default_fallback() {
        let store = json!({ "settings": { "defaultPermissionMode": "auto" } });
        assert_eq!(resolve_default_permission_mode(&json!({}), &store), "auto");
        assert_eq!(
            resolve_default_permission_mode(&json!({ "mode": "plan" }), &store),
            "plan"
        );
        assert_eq!(resolve_default_permission_mode(&json!({}), &json!({})), "");
    }

    #[test]
    fn extracts_cutoff_turn_for_native_and_soft_forks() {
        assert_eq!(
            extract_fork_cutoff_turn_id(&json!({ "point": { "kind": "snapshot_turn", "turnId": "turn-1f46d396" } })),
            Some("turn-1f46d396")
        );
        assert_eq!(
            extract_fork_cutoff_turn_id(&json!({ "point": { "kind": "turn", "turnId": "turn-abc" } })),
            Some("turn-abc")
        );
        assert_eq!(
            extract_fork_cutoff_turn_id(&json!({ "point": { "kind": "latest" } })),
            None
        );
    }

    #[test]
    fn builds_bounded_soft_fork_context_markdown_preserving_first_and_recent_messages() {
        let msgs = vec![
            json!({ "role": "user", "text": "拉取无人门店流水" }),
            json!({ "role": "assistant", "text": "已拉取完成" }),
            json!({ "role": "system", "text": "应忽略系统消息" }),
        ];
        let md = build_soft_fork_context_markdown("无人门店流水拉取", &msgs, 4000);
        assert!(md.starts_with("Content of dev-epoch://soft-fork-context.md:\n"));
        assert!(md.ends_with("<!-- /dev-epoch-context -->"));
        assert!(md.contains("继承自「无人门店流水拉取」"));
        assert!(md.contains("拉取无人门店流水"));
        assert!(md.contains("已拉取完成"));
        assert!(!md.contains("应忽略系统消息"));

        assert_eq!(
            build_soft_fork_context_markdown("空父对话", &[json!({ "role": "user", "text": "   " })], 4000),
            ""
        );

        let long_msgs = vec![
            json!({ "role": "user", "text": "最初目标：统计无人门店销售额" }),
            json!({ "role": "assistant", "text": "A".repeat(800) }),
            json!({ "role": "user", "text": "中间追问" }),
            json!({ "role": "assistant", "text": "B".repeat(800) }),
            json!({ "role": "user", "text": "最新结论：保留按门店汇总" }),
        ];
        let bounded = build_soft_fork_context_markdown("无人门店流水拉取", &long_msgs, 700);
        assert!(bounded.contains("最初目标：统计无人门店销售额"));
        assert!(bounded.contains("最新结论：保留按门店汇总"));
        assert!(bounded.contains("已省略"));
    }

    #[test]
    fn normalizes_composer_max_lines_setting() {
        assert_eq!(normalize_composer_max_lines(&json!(8)), Some(8));
        assert_eq!(normalize_composer_max_lines(&json!(1)), Some(2));
        assert_eq!(normalize_composer_max_lines(&json!(99)), Some(20));
        assert_eq!(normalize_composer_max_lines(&json!("12")), Some(12));
        assert_eq!(normalize_composer_max_lines(&json!(0)), None);
        assert_eq!(normalize_composer_max_lines(&json!(null)), None);
    }
}
