use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use epoch_core::ledger::{
    clean_category_ids, default_categories, handle_bind, handle_categories_with_sessions,
    workspace_category_key,
};
use epoch_core::rules::{
    builtin_presets, normalize_project_path_key, normalize_rule_input,
    resolve_project_active_rules, sync_project_rules_to_workspace, RULES_BUDGET_TOKENS,
    RULE_FILE_MAX_BYTES,
};
use epoch_core::wb_audit::{
    list_ai_operations, record_ai_operation_in_store, undo_ai_operation, AuditSnapshot,
};
use epoch_orch::assembly::{
    assembly_to_orchestrator_input, extract_session_assembly, normalize_assembly_input,
    resolve_effective_assembly, resolve_effective_workbench_mcp_mode,
};
use epoch_orch::presets::{normalize_agent_input, normalize_orchestrator_input};
use epoch_providers::runtime::parse_session_key;

use crate::routes_assembly::apply_session_assembly_core;
use crate::routes_runtime::{bad_req, move_session_project_in_store, resolve_outer_session_id};
use crate::{check_api_auth, AppState};

fn safe_key(k: &str) -> Result<String, String> {
    let trimmed = k.trim();
    if matches!(trimmed, "__proto__" | "constructor" | "prototype") {
        return Err("不允许的标识符".into());
    }
    Ok(trimmed.to_string())
}

fn now_iso_utc() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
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
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{sub_ms:03}Z")
}

fn is_hidden_relay_slot(store: &Value, sid: &str) -> bool {
    store
        .get("sessions")
        .and_then(|s| s.get(sid))
        .and_then(|b| b.get("relayHostId"))
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false)
}

async fn resolve_caller_outer_id(state: &Arc<AppState>, body: &Value, store: &Value) -> String {
    if let Some(cid) = body
        .get("callerSessionId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
    {
        return resolve_outer_session_id(store, cid.trim());
    }
    let tag = body
        .get("sessionTag")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if tag.is_empty() {
        return String::new();
    }
    let raw = state.runtime.resolve_session_by_tag(tag).await;
    if raw.is_empty() {
        String::new()
    } else {
        resolve_outer_session_id(store, &raw)
    }
}

/// Defense-in-depth server-side check: rejects mutating calls if caller resolves to `off` or `readonly`.
async fn authorize_wb_call(
    state: &Arc<AppState>,
    body: &Value,
    is_write: bool,
) -> Result<(String, Value), String> {
    let store = state
        .store
        .read_fresh_snapshot()
        .map_err(|e| e.to_string())?;
    let caller_id = resolve_caller_outer_id(state, body, &store).await;
    let mode = resolve_effective_workbench_mcp_mode(&store, &caller_id);
    if mode == "off" {
        return Err("当前会话已关闭工作台管理 MCP".into());
    }
    if is_write && mode != "auto" {
        return Err("当前会话处于工作台管理 MCP 只读模式，禁止执行写入/修改操作".into());
    }
    Ok((caller_id, store))
}

fn emit_wb_updated(state: &Arc<AppState>, scope: &str, reason: &str, session_id: Option<&str>) {
    let mut payload = json!({
        "type": "catalog.updated",
        "reason": format!("ai-wb-{reason}"),
        "scope": scope
    });
    if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
        payload["sessionId"] = json!(sid);
    }
    state.event_bus.emit(payload);
}

fn collect_projects_to_sync(
    store: &Value,
    rule_id: &str,
    was_global: bool,
    is_global: bool,
) -> Vec<String> {
    let mut all_projects = HashSet::new();
    for bucket in ["projects", "projectRules"] {
        if let Some(map) = store.get(bucket).and_then(|v| v.as_object()) {
            for k in map.keys() {
                all_projects.insert(k.clone());
            }
        }
    }
    all_projects
        .into_iter()
        .filter(|proj| {
            if was_global || is_global {
                return true;
            }
            store
                .get("projectRules")
                .and_then(|pr| pr.get(proj))
                .and_then(|cfg| cfg.get("ruleIds"))
                .and_then(|arr| arr.as_array())
                .map(|ids| ids.iter().any(|id| id.as_str() == Some(rule_id)))
                .unwrap_or(false)
        })
        .collect()
}

fn sync_projects_list(state: &Arc<AppState>, projects: &[String]) -> Vec<Value> {
    if projects.is_empty() {
        return Vec::new();
    }
    let latest = state
        .store
        .read_fresh_snapshot()
        .unwrap_or_else(|_| json!({}));
    projects
        .iter()
        .map(|p| sync_project_rules_to_workspace(p, &latest))
        .collect()
}

fn has_any_pref_entry(map: &serde_json::Map<String, Value>) -> bool {
    map.get("pinned").and_then(|v| v.as_bool()) == Some(true)
        || map.get("archived").and_then(|v| v.as_bool()) == Some(true)
        || map.get("deleted").and_then(|v| v.as_bool()) == Some(true)
        || map
            .get("title")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        || map
            .get("category")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false)
        || map
            .get("categories")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        || map
            .get("boardStatus")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false)
        || map
            .get("summary")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false)
        || map
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        || map
            .get("repos")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        || map.get("config").is_some()
}

fn apply_session_meta_patch(
    store: &mut Value,
    sid: &str,
    patch: &Value,
    before: &mut AuditSnapshot,
) -> Result<Value, String> {
    let clean_sid = safe_key(sid)?;
    if clean_sid.is_empty() {
        return Err("缺少 sessionId".into());
    }
    let outer_id = resolve_outer_session_id(store, &clean_sid);
    if !store.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
        store["sessionPrefs"] = json!({});
    }

    before.capture_entry(store, "sessionPrefs", &outer_id);
    if patch.get("title").is_some() && store.get("sessions").and_then(|m| m.get(&outer_id)).is_some()
    {
        before.capture_entry(store, "sessions", &outer_id);
    }

    let mut next = store["sessionPrefs"]
        .get(&outer_id)
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let mut changed_fields: Vec<String> = Vec::new();

    if let Some(title_raw) = patch.get("title").and_then(|v| v.as_str()) {
        let title = title_raw.trim().chars().take(120).collect::<String>();
        if title.is_empty() {
            next.remove("title");
        } else {
            next.insert("title".into(), json!(title));
            if let Some(s) = store
                .get_mut("sessions")
                .and_then(|m| m.get_mut(&outer_id))
                .and_then(|v| v.as_object_mut())
            {
                s.insert("title".into(), json!(title));
            }
        }
        changed_fields.push("title".into());
    }
    if let Some(b) = patch.get("pinned").and_then(|v| v.as_bool()) {
        if b {
            next.insert("pinned".into(), json!(true));
        } else {
            next.remove("pinned");
        }
        changed_fields.push("pinned".into());
    }
    if let Some(b) = patch.get("archived").and_then(|v| v.as_bool()) {
        if b {
            next.insert("archived".into(), json!(true));
        } else {
            next.remove("archived");
        }
        changed_fields.push("archived".into());
    }
    if let Some(bs_raw) = patch.get("boardStatus").and_then(|v| v.as_str()) {
        let bs = bs_raw.trim();
        if bs.is_empty() || bs == "auto" {
            next.remove("boardStatus");
            next.remove("boardStatusAt");
        } else if matches!(bs, "inbox" | "review" | "done") {
            next.insert("boardStatus".into(), json!(bs));
            next.insert("boardStatusAt".into(), json!(now_iso_utc()));
        } else {
            return Err(format!("无效的看板状态：{bs}"));
        }
        changed_fields.push("boardStatus".into());
    }
    if let Some(sum_raw) = patch.get("summary").and_then(|v| v.as_str()) {
        let sum: String = sum_raw.trim().chars().take(400).collect();
        if sum.is_empty() {
            next.remove("summary");
        } else {
            next.insert("summary".into(), json!(sum));
        }
        changed_fields.push("summary".into());
    }
    if let Some(cats_v) = patch.get("categories") {
        let cats = clean_category_ids(cats_v);
        next.remove("category");
        if cats.is_empty() {
            next.remove("categories");
        } else {
            next.insert("categories".into(), json!(cats));
        }
        changed_fields.push("categories".into());
    } else if let Some(cat_raw) = patch.get("category").and_then(|v| v.as_str()) {
        let cat = cat_raw.trim();
        next.remove("category");
        if cat.is_empty() || cat == "uncategorized" {
            next.remove("categories");
        } else {
            safe_key(cat)?;
            next.insert("categories".into(), json!([cat]));
        }
        changed_fields.push("categories".into());
    }
    if let Some(tags_v) = patch.get("tags") {
        let incoming: Vec<String> = tags_v
            .as_array()
            .map(|arr| {
                let mut seen = HashSet::new();
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().chars().take(24).collect::<String>()))
                    .filter(|s| !s.is_empty() && seen.insert(s.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let mode = patch
            .get("tagsMode")
            .and_then(|v| v.as_str())
            .unwrap_or("replace");
        let existing_tags: Vec<String> = next
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let final_tags: Vec<String> = match mode {
            "add" => {
                let mut seen = HashSet::new();
                let mut out = Vec::new();
                for t in existing_tags.into_iter().chain(incoming.into_iter()) {
                    if seen.insert(t.clone()) && out.len() < 12 {
                        out.push(t);
                    }
                }
                out
            }
            "remove" => {
                let rm: HashSet<String> = incoming.into_iter().collect();
                existing_tags
                    .into_iter()
                    .filter(|t| !rm.contains(t))
                    .collect()
            }
            _ => incoming.into_iter().take(12).collect(),
        };
        if final_tags.is_empty() {
            next.remove("tags");
        } else {
            next.insert("tags".into(), json!(final_tags));
        }
        changed_fields.push("tags".into());
    }

    if changed_fields.is_empty() {
        return Err("未提供可更新的字段（支持 title / tags / categories / pinned / archived / boardStatus / summary）".into());
    }

    let next_val = Value::Object(next.clone());
    if has_any_pref_entry(&next) {
        store["sessionPrefs"][&outer_id] = next_val.clone();
    } else if let Some(m) = store["sessionPrefs"].as_object_mut() {
        m.remove(&outer_id);
    }

    Ok(json!({
        "sessionId": outer_id,
        "changedFields": changed_fields,
        "pref": next_val
    }))
}

fn auto_layout_orchestrator(orch: &mut Value) {
    let has_layout = orch
        .get("layout")
        .and_then(|l| l.get("nodes"))
        .and_then(|n| n.as_object())
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    if has_layout {
        return;
    }
    let routes = orch
        .get("routes")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut nodes = serde_json::Map::new();
    let count = routes.len();
    for (idx, r) in routes.iter().enumerate() {
        let Some(aid) = r.get("targetAgentId").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
        else {
            continue;
        };
        let col = idx % 2;
        let row = idx / 2;
        let total_rows = (count + 1) / 2;
        let y_offset = (row as i64 - (total_rows as i64 / 2)) * 180;
        let x = if col == 0 { 360 } else { 660 };
        nodes.insert(aid.to_string(), json!({ "x": x, "y": y_offset }));
    }
    orch["layout"] = json!({
        "hub": { "x": 0, "y": 0 },
        "nodes": nodes,
        "detachedAgentIds": []
    });
}

fn build_session_summary_row(store: &Value, raw: &Value) -> Value {
    let id = raw.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let binding = store.get("sessions").and_then(|m| m.get(id));
    let pref = store.get("sessionPrefs").and_then(|m| m.get(id));
    let title = pref
        .and_then(|p| p.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| raw.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
        .or_else(|| binding.and_then(|b| b.get("title")).and_then(|v| v.as_str()))
        .unwrap_or(id);
    let cwd = raw
        .get("cwd")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| binding.and_then(|b| b.get("project")).and_then(|v| v.as_str()))
        .unwrap_or("");
    let categories: Vec<String> = pref
        .map(|p| {
            if let Some(arr) = p.get("categories").and_then(|v| v.as_array()) {
                arr.iter().filter_map(|x| x.as_str().map(String::from)).collect()
            } else if let Some(c) = p.get("category").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                vec![c.to_string()]
            } else {
                Vec::new()
            }
        })
        .unwrap_or_default();
    let tags: Vec<String> = pref
        .and_then(|p| p.get("tags"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let eff = resolve_effective_assembly(store, id);
    let fallback_engine = parse_session_key(id).0;
    let engine = raw
        .get("engine")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&fallback_engine);
    json!({
        "id": id,
        "title": title,
        "engine": engine,
        "model": raw.get("model").cloned().unwrap_or_else(|| json!("")),
        "state": raw.get("state").cloned().unwrap_or_else(|| json!("idle")),
        "cwd": cwd,
        "project": binding.and_then(|b| b.get("project")).cloned().unwrap_or_else(|| json!("")),
        "versions": binding.and_then(|b| b.get("versions")).cloned().unwrap_or_else(|| json!([])),
        "tasks": binding.and_then(|b| b.get("tasks")).cloned().unwrap_or_else(|| json!([])),
        "labels": binding.and_then(|b| b.get("labels")).cloned().unwrap_or_else(|| json!([])),
        "categories": categories,
        "tags": tags,
        "pinned": pref.and_then(|p| p.get("pinned")).and_then(|v| v.as_bool()).unwrap_or(false),
        "archived": pref.and_then(|p| p.get("archived")).and_then(|v| v.as_bool()).unwrap_or(false),
        "boardStatus": pref.and_then(|p| p.get("boardStatus")).cloned().unwrap_or_else(|| json!("auto")),
        "summary": pref.and_then(|p| p.get("summary")).cloned().unwrap_or_else(|| json!("")),
        "updatedAt": raw.get("updatedAt").cloned().unwrap_or_else(|| json!(0)),
        "assemblyMode": eff.assembly.mode,
        "orchestratorPreset": eff.preset_name,
        "specialistCount": eff.specialists.len(),
        "mcpServerCount": eff.mcp_server_ids.len(),
        "isSpecialist": binding.and_then(|b| b.get("delegatedFrom")).and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false),
    })
}

async fn collect_visible_sessions(state: &Arc<AppState>, store: &Value) -> Vec<Value> {
    let (catalog_sessions, _, _) = state.runtime.list_all_sessions(false).await;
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
        if id.is_empty() || deleted_ids.contains(&id) || is_hidden_relay_slot(store, &id) {
            continue;
        }
        by_id.insert(id, s);
    }
    if let Some(bindings) = store.get("sessions").and_then(|v| v.as_object()) {
        for (id, binding) in bindings {
            if deleted_ids.contains(id) || is_hidden_relay_slot(store, id) {
                continue;
            }
            let (prov, _, native_id) = parse_session_key(id);
            by_id.entry(id.clone()).or_insert_with(|| {
                json!({
                    "id": id,
                    "cwd": binding.get("project").cloned().unwrap_or_else(|| json!("")),
                    "title": binding.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(&native_id),
                    "engine": prov,
                    "state": "idle",
                    "updatedAt": 0
                })
            });
        }
    }
    let mut rows: Vec<Value> = by_id
        .values()
        .map(|raw| build_session_summary_row(store, raw))
        .collect();
    rows.sort_by(|a, b| {
        let bp = b.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
        let ap = a.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
        bp.cmp(&ap).then_with(|| {
            let bu = b.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
            let au = a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
            bu.cmp(&au)
        })
    });
    rows
}

// =========================================================================
// A. Conversations & Organization
// =========================================================================

pub async fn handle_wb_list_sessions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, store) = match authorize_wb_call(&state, &body, false).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let all = collect_visible_sessions(&state, &store).await;
    let project_q = body.get("project").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
    let category_q = body.get("category").and_then(|v| v.as_str()).unwrap_or("").trim();
    let tag_q = body.get("tag").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
    let keyword_q = body.get("query").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
    let board_q = body.get("boardStatus").and_then(|v| v.as_str()).unwrap_or("").trim();
    let include_archived = body.get("includeArchived").and_then(|v| v.as_bool()).unwrap_or(false);
    let include_specialists = body.get("includeSpecialists").and_then(|v| v.as_bool()).unwrap_or(false);
    let limit = body.get("limit").and_then(|v| v.as_u64()).unwrap_or(50).clamp(1, 200) as usize;
    let offset = body.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;

    let filtered: Vec<Value> = all
        .into_iter()
        .filter(|s| {
            if !include_archived && s.get("archived").and_then(|v| v.as_bool()) == Some(true) {
                return false;
            }
            if !include_specialists && s.get("isSpecialist").and_then(|v| v.as_bool()) == Some(true) {
                return false;
            }
            if !project_q.is_empty() {
                let p = s.get("project").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                let c = s.get("cwd").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                if !p.contains(&project_q) && !c.contains(&project_q) {
                    return false;
                }
            }
            if !category_q.is_empty() {
                let cats = s.get("categories").and_then(|v| v.as_array());
                if category_q == "uncategorized" {
                    if cats.map(|a| !a.is_empty()).unwrap_or(false) {
                        return false;
                    }
                } else if !cats
                    .map(|a| a.iter().any(|x| x.as_str() == Some(category_q)))
                    .unwrap_or(false)
                {
                    return false;
                }
            }
            if !tag_q.is_empty() {
                let matched = s
                    .get("tags")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().any(|x| x.as_str().unwrap_or("").to_lowercase() == tag_q))
                    .unwrap_or(false);
                if !matched {
                    return false;
                }
            }
            if !board_q.is_empty() && s.get("boardStatus").and_then(|v| v.as_str()).unwrap_or("auto") != board_q {
                return false;
            }
            if !keyword_q.is_empty() {
                let title = s.get("title").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                let summary = s.get("summary").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                let tags_str = s
                    .get("tags")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" ").to_lowercase())
                    .unwrap_or_default();
                if !title.contains(&keyword_q) && !summary.contains(&keyword_q) && !tags_str.contains(&keyword_q) {
                    return false;
                }
            }
            true
        })
        .collect();
    let total = filtered.len();
    let page: Vec<Value> = filtered.into_iter().skip(offset).take(limit).collect();

    Json(json!({
        "callerSessionId": caller_id,
        "total": total,
        "offset": offset,
        "sessions": page
    }))
    .into_response()
}

pub async fn handle_wb_get_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, store) = match authorize_wb_call(&state, &body, false).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let requested = body
        .get("sessionId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(caller_id.as_str());
    let outer_id = resolve_outer_session_id(&store, requested);
    if outer_id.is_empty() {
        return bad_req("缺少 sessionId");
    }
    let max_msgs = body.get("maxMessages").and_then(|v| v.as_u64()).unwrap_or(8).clamp(0, 20) as usize;
    let binding = store.get("sessions").and_then(|m| m.get(&outer_id)).cloned();
    let pref = store.get("sessionPrefs").and_then(|m| m.get(&outer_id)).cloned();
    let eff = resolve_effective_assembly(&store, &outer_id);
    let cwd = binding
        .as_ref()
        .and_then(|b| b.get("project"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let title = pref
        .as_ref()
        .and_then(|p| p.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let mut recent_messages: Vec<Value> = Vec::new();
    if max_msgs > 0 {
        if let Ok(conv) = state.runtime.get_conversation(&outer_id, cwd, title).await {
            if let Some(msgs) = conv.get("messages").and_then(|v| v.as_array()) {
                for m in msgs.iter().rev().take(max_msgs).rev() {
                    let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let text: String = m
                        .get("text")
                        .or_else(|| m.get("content"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .chars()
                        .take(360)
                        .collect();
                    if !text.trim().is_empty() {
                        recent_messages.push(json!({ "role": role, "snippet": text }));
                    }
                }
            }
        }
    }

    Json(json!({
        "sessionId": outer_id,
        "binding": binding.unwrap_or_else(|| json!({})),
        "pref": pref.unwrap_or_else(|| json!({})),
        "assembly": eff.assembly,
        "effectiveWorkbenchMcpMode": resolve_effective_workbench_mcp_mode(&store, &outer_id),
        "recentMessages": recent_messages
    }))
    .into_response()
}

pub async fn handle_wb_list_meta(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, store) = match authorize_wb_call(&state, &body, false).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let mut tag_counts: BTreeMap<String, usize> = BTreeMap::new();
    if let Some(prefs) = store.get("sessionPrefs").and_then(|v| v.as_object()) {
        for p in prefs.values() {
            if p.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                continue;
            }
            if let Some(arr) = p.get("tags").and_then(|v| v.as_array()) {
                for t in arr.iter().filter_map(|x| x.as_str()) {
                    *tag_counts.entry(t.to_string()).or_insert(0) += 1;
                }
            }
        }
    }
    let categories = store
        .get("categories")
        .cloned()
        .unwrap_or_else(default_categories);
    Json(json!({
        "callerSessionId": caller_id,
        "projects": store.get("projects").cloned().unwrap_or_else(|| json!({})),
        "statuses": store.get("statuses").cloned().unwrap_or_else(|| json!([])),
        "categories": categories,
        "workspaceCategories": store.get("workspaceCategories").cloned().unwrap_or_else(|| json!({})),
        "labelColors": store.get("labelColors").cloned().unwrap_or_else(|| json!({})),
        "tagCounts": tag_counts,
        "settings": {
            "workbenchMcpMode": resolve_effective_workbench_mcp_mode(&store, ""),
            "defaultPermissionMode": store.get("settings").and_then(|s| s.get("defaultPermissionMode")).cloned().unwrap_or_else(|| json!(""))
        }
    }))
    .into_response()
}

pub async fn handle_wb_update_session_meta(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let target_sid = body
        .get("sessionId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(caller_id.as_str())
        .to_string();
    if target_sid.is_empty() {
        return bad_req("缺少 sessionId");
    }

    let result = state.store.update_store(|store| {
        let mut before = AuditSnapshot::new();
        let updated = apply_session_meta_patch(store, &target_sid, &body, &mut before)
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let out_sid = updated["sessionId"].as_str().unwrap_or(&target_sid).to_string();
        let fields = updated["changedFields"]
            .as_array()
            .map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join("、"))
            .unwrap_or_default();
        let summary = format!("更新对话元数据（{fields}）：{out_sid}");
        let op = record_ai_operation_in_store(
            store,
            "update_session_meta",
            &summary,
            &caller_id,
            "sessions",
            &before,
            vec![out_sid.clone()],
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "updated": updated, "operation": op }))
    });

    match result {
        Ok(v) => {
            emit_wb_updated(&state, "sessions", "session-meta", v["updated"]["sessionId"].as_str());
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_wb_organize_batch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let dry_run = body.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
    let (caller_id, snap) = match authorize_wb_call(&state, &body, !dry_run).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let Some(actions) = body.get("actions").and_then(|v| v.as_array()) else {
        return bad_req("缺少 actions 数组");
    };
    if actions.is_empty() || actions.len() > 80 {
        return bad_req("actions 数量须在 1–80 条之间");
    }

    if dry_run {
        let mut plan = Vec::new();
        for item in actions {
            let sid = item.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
            let outer_id = resolve_outer_session_id(&snap, sid);
            plan.push(json!({
                "sessionId": outer_id,
                "changes": item
            }));
        }
        return Json(json!({ "ok": true, "dryRun": true, "count": plan.len(), "plan": plan }))
            .into_response();
    }

    let result = state.store.update_store(|store| {
        let mut before = AuditSnapshot::new();
        let mut affected = Vec::new();
        let mut results = Vec::new();
        for item in actions {
            let sid = item
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if sid.is_empty() {
                continue;
            }
            let outer_id = resolve_outer_session_id(store, sid);
            if let Some(target_proj) = item
                .get("targetProject")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                before.capture_entry(store, "sessions", &outer_id);
                before.capture_entry(store, "sessionPrefs", &outer_id);
                let cats = item.get("categories").map(clean_category_ids);
                let _ = move_session_project_in_store(store, &outer_id, target_proj, cats.as_deref());
                affected.push(outer_id.clone());
                results.push(json!({ "sessionId": outer_id, "movedTo": target_proj }));
            }
            let has_meta = ["title", "tags", "categories", "category", "pinned", "archived", "boardStatus", "summary"]
                .iter()
                .any(|k| item.get(*k).is_some());
            if has_meta {
                let res = apply_session_meta_patch(store, &outer_id, item, &mut before)
                    .map_err(epoch_core::store::StoreError::InvalidFormat)?;
                if !affected.contains(&outer_id) {
                    affected.push(outer_id.clone());
                }
                results.push(res);
            }
        }
        let custom_summary = body
            .get("summary")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("批量整理 {} 条对话", affected.len()));
        let op = record_ai_operation_in_store(
            store,
            "organize_sessions_batch",
            &custom_summary,
            &caller_id,
            "sessions",
            &before,
            affected,
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "dryRun": false, "results": results, "operation": op }))
    });

    match result {
        Ok(v) => {
            emit_wb_updated(&state, "sessions", "batch-organize", None);
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_wb_manage_category(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, before_snap) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let workspace = body.get("workspace").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();

    let mut before = AuditSnapshot::new();
    before.capture_whole_bucket(&before_snap, "categories");
    before.capture_whole_bucket(&before_snap, "workspaceCategories");
    if action == "remove" {
        before.capture_whole_bucket(&before_snap, "sessionPrefs");
    }

    let mut session_ws_map = HashMap::new();
    if action == "remove" {
        let (sessions, _, _) = state.runtime.list_all_sessions(false).await;
        for s in sessions {
            let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let cwd = s.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            if !sid.is_empty() && !cwd.is_empty() {
                session_ws_map.insert(sid.to_string(), workspace_category_key(cwd));
            }
        }
    }

    let res = match handle_categories_with_sessions(&state.store, &body, &session_ws_map) {
        Ok(v) => v,
        Err(e) => return bad_req(e.to_string()),
    };

    let op = state
        .store
        .update_store(|store| {
            let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let target = if workspace.is_empty() { "全局" } else { "工作区" };
            let summary = format!("{target}分类 {action}{}", if name.is_empty() { String::new() } else { format!("：{name}") });
            Ok(record_ai_operation_in_store(
                store,
                "manage_category",
                &summary,
                &caller_id,
                "categories",
                &before,
                vec![workspace.clone()],
                vec![],
                true,
            ))
        })
        .ok();

    emit_wb_updated(&state, "categories", "category", None);
    let mut out = res;
    if let Some(op_v) = op {
        out["operation"] = op_v;
    }
    Json(out).into_response()
}

pub async fn handle_wb_move_session_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let sid = body.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let target_project = body
        .get("targetProject")
        .or_else(|| body.get("project"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if sid.is_empty() || target_project.is_empty() {
        return bad_req("缺少 sessionId 或 targetProject");
    }
    let categories: Option<Vec<String>> = body.get("categories").map(clean_category_ids);

    let outcome = state.store.update_store(|store| {
        let outer_id = resolve_outer_session_id(store, &sid);
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "sessions", &outer_id);
        before.capture_entry(store, "sessionPrefs", &outer_id);
        before.capture_entry(store, "projects", &target_project);

        let (out_id, slot_ids, has_agy) =
            move_session_project_in_store(store, &outer_id, &target_project, categories.as_deref());
        let op = record_ai_operation_in_store(
            store,
            "move_session_project",
            &format!("移动对话到项目：{target_project}"),
            &caller_id,
            "sessions",
            &before,
            vec![out_id.clone()],
            vec![],
            true,
        );
        Ok((out_id, slot_ids, has_agy, op))
    });

    match outcome {
        Ok((out_id, slot_ids, has_agy, op)) => {
            if body.get("syncCwd").and_then(|v| v.as_bool()).unwrap_or(true) {
                for slot in &slot_ids {
                    let _ = state.runtime.update_session_cwd(slot, &target_project).await;
                }
            }
            emit_wb_updated(&state, "sessions", "move-project", Some(&out_id));
            Json(json!({
                "ok": true,
                "sessionId": out_id,
                "project": target_project,
                "agyCwdFixed": has_agy,
                "operation": op
            }))
            .into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_wb_bind_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, before_snap) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let sid = body.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let project = body.get("project").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let outer_id = resolve_outer_session_id(&before_snap, &sid);
    let mut before = AuditSnapshot::new();
    before.capture_entry(&before_snap, "sessions", &outer_id);
    if !project.is_empty() {
        before.capture_entry(&before_snap, "projects", &project);
    }
    let mut patched_body = body.clone();
    patched_body["sessionId"] = json!(outer_id);
    let mut res = match handle_bind(&state.store, &patched_body) {
        Ok(v) => v,
        Err(e) => return bad_req(e.to_string()),
    };
    if let Ok(op) = state.store.update_store(|store| {
        Ok(record_ai_operation_in_store(
            store,
            "bind_session_ledger",
            &format!("绑定对话到项目/迭代：{project}"),
            &caller_id,
            "sessions",
            &before,
            vec![outer_id.clone()],
            vec![],
            true,
        ))
    }) {
        res["operation"] = op;
    }
    emit_wb_updated(&state, "sessions", "bind", Some(&outer_id));
    Json(res).into_response()
}

pub async fn handle_wb_delete_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let sid = body.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if sid.is_empty() {
        return bad_req("缺少 sessionId");
    }
    // Soft-delete via sessionPrefs.deleted so it is safely undoable from the AI audit log.
    let outcome = state.store.update_store(|store| {
        let outer_id = resolve_outer_session_id(store, &sid);
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "sessionPrefs", &outer_id);
        if !store.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
            store["sessionPrefs"] = json!({});
        }
        let mut next = store["sessionPrefs"]
            .get(&outer_id)
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        next.insert("deleted".into(), json!(true));
        store["sessionPrefs"][&outer_id] = Value::Object(next);
        let op = record_ai_operation_in_store(
            store,
            "delete_session",
            &format!("移除对话（可撤销）：{outer_id}"),
            &caller_id,
            "sessions",
            &before,
            vec![outer_id.clone()],
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "deletedId": outer_id, "softDeleted": true, "operation": op }))
    });
    match outcome {
        Ok(v) => {
            emit_wb_updated(&state, "sessions", "delete", v["deletedId"].as_str());
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

// =========================================================================
// B. Rules & Prompts
// =========================================================================

pub async fn handle_wb_list_rules(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (_, store) = match authorize_wb_call(&state, &body, false).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let kind_filter = body.get("kind").and_then(|v| v.as_str()).unwrap_or("").trim();
    let project = body.get("project").and_then(|v| v.as_str()).unwrap_or("").trim();
    let mut rules: Vec<Value> = store
        .get("rules")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .filter(|r| kind_filter.is_empty() || r.get("kind").and_then(|v| v.as_str()) == Some(kind_filter))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    rules.sort_by(|a, b| {
        let bp = b.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
        let ap = a.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
        bp.cmp(&ap).then_with(|| {
            let bu = b.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("");
            let au = a.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("");
            bu.cmp(au)
        })
    });
    let active_for_project = if project.is_empty() {
        Value::Null
    } else {
        resolve_project_active_rules(&store, project)
    };
    Json(json!({
        "rules": rules,
        "projectRules": store.get("projectRules").cloned().unwrap_or_else(|| json!({})),
        "activeForProject": active_for_project,
        "presets": builtin_presets(),
        "limits": {
            "perFileMaxBytes": RULE_FILE_MAX_BYTES,
            "maxTokens": RULES_BUDGET_TOKENS
        }
    }))
    .into_response()
}

pub async fn handle_wb_upsert_rule(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let outcome = state.store.update_store(|store| {
        if !store.get("rules").map(|v| v.is_object()).unwrap_or(false) {
            store["rules"] = json!({});
        }
        let existing_id = body
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| safe_key(id).ok())
            .filter(|id| !id.is_empty());
        let existing = existing_id
            .as_ref()
            .and_then(|id| store["rules"].get(id).cloned());
        let was_global = existing
            .as_ref()
            .and_then(|e| e.get("global"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let saved = normalize_rule_input(&body, existing.as_ref())
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let saved_id = saved["id"].as_str().unwrap().to_string();
        let is_global = saved["global"].as_bool().unwrap_or(false);
        let title = saved["title"].as_str().unwrap_or("");
        let kind_label = if saved["kind"].as_str() == Some("prompt") { "提示词" } else { "规则" };

        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "rules", &saved_id);
        let kind_changed_to_prompt = existing
            .as_ref()
            .and_then(|e| e.get("kind"))
            .and_then(|v| v.as_str())
            == Some("rule")
            && saved["kind"].as_str() == Some("prompt");
        if kind_changed_to_prompt {
            before.capture_whole_bucket(store, "projectRules");
        }
        store["rules"][&saved_id] = saved.clone();
        if kind_changed_to_prompt {
            if let Some(prs) = store.get_mut("projectRules").and_then(|v| v.as_object_mut()) {
                for cfg in prs.values_mut() {
                    for arr_key in ["ruleIds", "disabledGlobalIds"] {
                        if let Some(arr) = cfg.get_mut(arr_key).and_then(|v| v.as_array_mut()) {
                            arr.retain(|x| x.as_str() != Some(saved_id.as_str()));
                        }
                    }
                }
            }
        }
        let projects = collect_projects_to_sync(store, &saved_id, was_global, is_global);
        let verb = if existing.is_some() { "更新" } else { "新建" };
        let op = record_ai_operation_in_store(
            store,
            "upsert_rule",
            &format!("{verb}{kind_label}：{title}"),
            &caller_id,
            "rules",
            &before,
            vec![saved_id.clone()],
            projects.clone(),
            true,
        );
        Ok((saved, projects, op))
    });
    let (saved, projects, op) = match outcome {
        Ok(x) => x,
        Err(e) => return bad_req(e.to_string()),
    };
    let synced = sync_projects_list(&state, &projects);
    emit_wb_updated(&state, "rules", "upsert-rule", None);
    Json(json!({
        "ok": true,
        "rule": saved,
        "syncedProjects": synced,
        "operation": op
    }))
    .into_response()
}

pub async fn handle_wb_set_project_rules(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let project_input = body.get("project").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if project_input.is_empty() {
        return bad_req("缺少项目路径 project");
    }
    let outcome = state.store.update_store(|store| {
        if !store.get("rules").map(|v| v.is_object()).unwrap_or(false) {
            store["rules"] = json!({});
        }
        if !store.get("projectRules").map(|v| v.is_object()).unwrap_or(false) {
            store["projectRules"] = json!({});
        }
        let key = normalize_project_path_key(store, &project_input);
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "projectRules", &key);
        let prev = store["projectRules"]
            .get(&key)
            .cloned()
            .unwrap_or_else(|| json!({ "ruleIds": [], "disabledGlobalIds": [], "syncMode": "local" }));
        let next_rule_ids: Vec<String> = if let Some(arr) = body.get("ruleIds").and_then(|v| v.as_array()) {
            let mut seen = HashSet::new();
            arr.iter()
                .filter_map(|v| v.as_str())
                .filter(|id| {
                    store["rules"]
                        .get(*id)
                        .and_then(|r| r.get("kind"))
                        .and_then(|k| k.as_str())
                        == Some("rule")
                        && seen.insert(id.to_string())
                })
                .map(String::from)
                .collect()
        } else {
            prev.get("ruleIds")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default()
        };
        let next_disabled: Vec<String> = if let Some(arr) = body.get("disabledGlobalIds").and_then(|v| v.as_array()) {
            let mut seen = HashSet::new();
            arr.iter()
                .filter_map(|v| v.as_str())
                .filter(|id| {
                    store["rules"]
                        .get(*id)
                        .and_then(|r| r.get("global"))
                        .and_then(|g| g.as_bool())
                        == Some(true)
                        && seen.insert(id.to_string())
                })
                .map(String::from)
                .collect()
        } else {
            prev.get("disabledGlobalIds")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default()
        };
        let sync_mode = match body.get("syncMode").and_then(|v| v.as_str()) {
            Some("shared") => "shared",
            Some("local") => "local",
            _ => prev.get("syncMode").and_then(|v| v.as_str()).unwrap_or("local"),
        };
        store["projectRules"][&key] = json!({
            "ruleIds": next_rule_ids,
            "disabledGlobalIds": next_disabled,
            "syncMode": sync_mode,
        });
        let op = record_ai_operation_in_store(
            store,
            "set_project_rules",
            &format!("配置项目规则：{key}"),
            &caller_id,
            "rules",
            &before,
            vec![key.clone()],
            vec![key.clone()],
            true,
        );
        Ok((key, op))
    });
    let (key, op) = match outcome {
        Ok(x) => x,
        Err(e) => return bad_req(e.to_string()),
    };
    let latest = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let sync = sync_project_rules_to_workspace(&key, &latest);
    emit_wb_updated(&state, "rules", "project-rules", None);
    Json(json!({ "ok": true, "sync": sync, "operation": op })).into_response()
}

pub async fn handle_wb_sync_rules(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (_, store) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let targets: Vec<String> = if let Some(p) = body.get("project").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        vec![normalize_project_path_key(&store, p.trim())]
    } else {
        let mut set = HashSet::new();
        for bucket in ["projects", "projectRules"] {
            if let Some(m) = store.get(bucket).and_then(|v| v.as_object()) {
                for k in m.keys() {
                    set.insert(k.clone());
                }
            }
        }
        set.into_iter().collect()
    };
    let results: Vec<Value> = targets
        .iter()
        .map(|p| sync_project_rules_to_workspace(p, &store))
        .collect();
    Json(json!({ "ok": true, "results": results })).into_response()
}

pub async fn handle_wb_delete_rule(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let id = match safe_key(body.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少规则 ID"),
    };
    let outcome = state.store.update_store(|store| {
        let existing = store
            .get("rules")
            .and_then(|v| v.get(&id))
            .cloned()
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("规则不存在".into()))?;
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "rules", &id);
        before.capture_whole_bucket(store, "projectRules");
        let was_global = existing.get("global").and_then(|v| v.as_bool()).unwrap_or(false);
        let title = existing.get("title").and_then(|v| v.as_str()).unwrap_or(&id);
        let projects = collect_projects_to_sync(store, &id, was_global, false);
        if let Some(rules) = store.get_mut("rules").and_then(|v| v.as_object_mut()) {
            rules.remove(&id);
        }
        if let Some(prs) = store.get_mut("projectRules").and_then(|v| v.as_object_mut()) {
            for cfg in prs.values_mut() {
                for arr_key in ["ruleIds", "disabledGlobalIds"] {
                    if let Some(arr) = cfg.get_mut(arr_key).and_then(|v| v.as_array_mut()) {
                        arr.retain(|x| x.as_str() != Some(id.as_str()));
                    }
                }
            }
        }
        let op = record_ai_operation_in_store(
            store,
            "delete_rule",
            &format!("删除规则/提示词：{title}"),
            &caller_id,
            "rules",
            &before,
            vec![id.clone()],
            projects.clone(),
            true,
        );
        Ok((projects, op))
    });
    let (projects, op) = match outcome {
        Ok(x) => x,
        Err(e) => return bad_req(e.to_string()),
    };
    let synced = sync_projects_list(&state, &projects);
    emit_wb_updated(&state, "rules", "delete-rule", None);
    Json(json!({ "ok": true, "id": id, "syncedProjects": synced, "operation": op })).into_response()
}

// =========================================================================
// C. Orchestrators, Specialists & Session Assembly
// =========================================================================

pub async fn handle_wb_list_orchestration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, store) = match authorize_wb_call(&state, &body, false).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    // Safe non-secret provider metadata only (never reads SecretsStore)
    let providers: Vec<Value> = store
        .get("providers")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .map(|p| {
                    json!({
                        "id": p.get("id"),
                        "name": p.get("name"),
                        "apiFormat": p.get("apiFormat"),
                        "enabled": p.get("enabled"),
                        "models": p.get("models").cloned().unwrap_or_else(|| json!([])),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    // Safe non-secret MCP metadata only (names/tools, never env values)
    let mcp_servers: Vec<Value> = store
        .get("mcpServers")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .map(|s| {
                    json!({
                        "id": s.get("id"),
                        "name": s.get("name"),
                        "transport": s.get("transport"),
                        "enabled": s.get("enabled"),
                        "envKeys": s.get("envKeys").cloned().unwrap_or_else(|| json!([])),
                        "cachedTools": s.get("cachedTools").cloned().unwrap_or_else(|| json!([])),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let caller_asm = if caller_id.is_empty() {
        Value::Null
    } else {
        json!(extract_session_assembly(&store, &caller_id))
    };

    Json(json!({
        "callerSessionId": caller_id,
        "callerAssembly": caller_asm,
        "agents": store.get("agents").and_then(|v| v.as_object()).map(|m| m.values().cloned().collect::<Vec<_>>()).unwrap_or_default(),
        "orchestrators": store.get("orchestrators").and_then(|v| v.as_object()).map(|m| m.values().cloned().collect::<Vec<_>>()).unwrap_or_default(),
        "providers": providers,
        "mcpServers": mcp_servers,
    }))
    .into_response()
}

pub async fn handle_wb_upsert_agent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let outcome = state.store.update_store(|store| {
        if !store.get("agents").map(|v| v.is_object()).unwrap_or(false) {
            store["agents"] = json!({});
        }
        let existing = body
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| store["agents"].get(id).cloned());
        let saved = normalize_agent_input(&body, existing.as_ref())
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let id = saved["id"].as_str().unwrap().to_string();
        let name = saved["name"].as_str().unwrap_or(&id);
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "agents", &id);
        store["agents"][&id] = saved.clone();
        let verb = if existing.is_some() { "更新" } else { "新建" };
        let op = record_ai_operation_in_store(
            store,
            "upsert_agent",
            &format!("{verb}专精角色：{name}"),
            &caller_id,
            "orchestration",
            &before,
            vec![id.clone()],
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "agent": saved, "operation": op }))
    });
    match outcome {
        Ok(v) => {
            emit_wb_updated(&state, "orchestration", "upsert-agent", None);
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_wb_upsert_orchestrator(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let outcome = state.store.update_store(|store| {
        if !store.get("orchestrators").map(|v| v.is_object()).unwrap_or(false) {
            store["orchestrators"] = json!({});
        }
        let existing = body
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| store["orchestrators"].get(id).cloned());
        let mut saved = normalize_orchestrator_input(&body, existing.as_ref())
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        auto_layout_orchestrator(&mut saved);
        let id = saved["id"].as_str().unwrap().to_string();
        let name = saved["name"].as_str().unwrap_or(&id);
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "orchestrators", &id);
        if saved.get("isDefault").and_then(|v| v.as_bool()) == Some(true) {
            let prev_defaults: Vec<String> = store["orchestrators"]
                .as_object()
                .map(|map| {
                    map.iter()
                        .filter(|(k, o)| {
                            k.as_str() != id.as_str()
                                && o.get("isDefault").and_then(|v| v.as_bool()) == Some(true)
                        })
                        .map(|(k, _)| k.clone())
                        .collect()
                })
                .unwrap_or_default();
            for k in &prev_defaults {
                before.capture_entry(store, "orchestrators", k);
            }
            if let Some(map) = store["orchestrators"].as_object_mut() {
                for k in prev_defaults {
                    if let Some(o) = map.get_mut(&k) {
                        o["isDefault"] = json!(false);
                    }
                }
            }
        }
        store["orchestrators"][&id] = saved.clone();
        let verb = if existing.is_some() { "更新" } else { "新建" };
        let op = record_ai_operation_in_store(
            store,
            "upsert_orchestrator",
            &format!("{verb}编排器：{name}"),
            &caller_id,
            "orchestration",
            &before,
            vec![id.clone()],
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "orchestrator": saved, "operation": op }))
    });
    match outcome {
        Ok(v) => {
            emit_wb_updated(&state, "orchestration", "upsert-orchestrator", None);
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_wb_clone_orchestrator(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let src_id = body.get("id").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let new_name = body.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let outcome = state.store.update_store(|store| {
        let Some(mut src) = store.get("orchestrators").and_then(|m| m.get(&src_id)).cloned() else {
            return Err(epoch_core::store::StoreError::InvalidFormat("源编排器不存在".into()));
        };
        if let Some(obj) = src.as_object_mut() {
            obj.remove("id");
            let base = obj.get("name").and_then(|v| v.as_str()).unwrap_or("编排器");
            obj.insert(
                "name".into(),
                json!(if new_name.is_empty() { format!("{base}（副本）") } else { new_name.clone() }),
            );
            obj.insert("isDefault".into(), json!(false));
        }
        let cloned = normalize_orchestrator_input(&src, None)
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let id = cloned["id"].as_str().unwrap().to_string();
        let name = cloned["name"].as_str().unwrap_or(&id);
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "orchestrators", &id);
        store["orchestrators"][&id] = cloned.clone();
        let op = record_ai_operation_in_store(
            store,
            "clone_orchestrator",
            &format!("克隆编排器：{name}"),
            &caller_id,
            "orchestration",
            &before,
            vec![id.clone()],
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "orchestrator": cloned, "operation": op }))
    });
    match outcome {
        Ok(v) => {
            emit_wb_updated(&state, "orchestration", "clone-orchestrator", None);
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_wb_apply_assembly(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, before_snap) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let raw_target = body
        .get("sessionId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "self")
        .unwrap_or(caller_id.as_str())
        .to_string();
    if raw_target.is_empty() {
        return bad_req("缺少 sessionId");
    }
    let outer_id = resolve_outer_session_id(&before_snap, &raw_target);
    let mut before = AuditSnapshot::new();
    before.capture_entry(&before_snap, "sessions", &outer_id);
    let assembly_input = body.get("assembly").unwrap_or(&body);

    let mut res = match apply_session_assembly_core(&state, &outer_id, assembly_input, None, false).await {
        Ok(v) => v,
        Err(e) => return bad_req(e),
    };

    if let Ok(op) = state.store.update_store(|store| {
        let mode = res.get("assembly").and_then(|a| a.get("mode")).and_then(|v| v.as_str()).unwrap_or("");
        Ok(record_ai_operation_in_store(
            store,
            "apply_session_assembly",
            &format!("调整会话装配（{mode}）：{outer_id}"),
            &caller_id,
            "orchestration",
            &before,
            vec![outer_id.clone()],
            vec![],
            true,
        ))
    }) {
        res["operation"] = op;
    }
    res["note"] = json!("装配变更已持久化；若修改当前活跃会话的编排开关或外部 MCP，将在下一轮对话生效。");
    Json(res).into_response()
}

pub async fn handle_wb_save_assembly_preset(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, snap) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let raw_target = body
        .get("sessionId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "self")
        .unwrap_or(caller_id.as_str());
    let outer_id = resolve_outer_session_id(&snap, raw_target);
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let description = body.get("description").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if outer_id.is_empty() || name.is_empty() {
        return bad_req("缺少 sessionId 或新编排器名称 name");
    }
    let eff = resolve_effective_assembly(&snap, &outer_id);
    if !eff.enabled || eff.specialists.is_empty() {
        return bad_req("该会话尚未装配任何可用专精");
    }
    let (root_prov, _, _) = parse_session_key(&outer_id);
    let ab = snap.get("sessions").and_then(|s| s.get(&outer_id)).and_then(|b| b.get("activeBackend"));
    let hub_engine = ab.and_then(|a| a.get("engine")).and_then(|v| v.as_str()).unwrap_or(&root_prov);
    let hub_provider_id = ab.and_then(|a| a.get("providerId")).and_then(|v| v.as_str()).unwrap_or("");
    let hub_model = ab.and_then(|a| a.get("model")).and_then(|v| v.as_str()).unwrap_or("");
    let hub_reasoning = ab.and_then(|a| a.get("reasoningEffort")).and_then(|v| v.as_str()).unwrap_or("");
    let switch_to_preset = body.get("switchToPreset").and_then(|v| v.as_bool()).unwrap_or(true);

    let raw_orch = assembly_to_orchestrator_input(
        &eff,
        &name,
        &description,
        hub_engine,
        hub_provider_id,
        hub_model,
        hub_reasoning,
    );

    let outcome = state.store.update_store(|store| {
        if !store.get("orchestrators").map(|v| v.is_object()).unwrap_or(false) {
            store["orchestrators"] = json!({});
        }
        let mut before = AuditSnapshot::new();
        let saved = normalize_orchestrator_input(&raw_orch, None)
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let id = saved["id"].as_str().unwrap().to_string();
        before.capture_entry(store, "orchestrators", &id);
        store["orchestrators"][&id] = saved.clone();
        if switch_to_preset {
            before.capture_entry(store, "sessions", &outer_id);
            let cur_asm = extract_session_assembly(store, &outer_id);
            let next_asm = normalize_assembly_input(
                &json!({
                    "mode": "preset",
                    "presetId": id,
                    "specialistIds": [],
                    "disabledSpecialistIds": [],
                    "overrides": {},
                    "policyOverride": {},
                    "mcpServerIds": cur_asm.mcp_server_ids
                }),
                Some(&cur_asm),
            );
            if let Some(b) = store.get_mut("sessions").and_then(|s| s.get_mut(&outer_id)) {
                b["assembly"] = json!(next_asm);
                b["orchestratorEnabled"] = json!(true);
                b["orchestratorId"] = json!(id);
            }
        }
        let op = record_ai_operation_in_store(
            store,
            "save_assembly_preset",
            &format!("保存会话装配为编排器：{name}"),
            &caller_id,
            "orchestration",
            &before,
            vec![id.clone(), outer_id.clone()],
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "orchestrator": saved, "sessionId": outer_id, "operation": op }))
    });
    match outcome {
        Ok(v) => {
            emit_wb_updated(&state, "orchestration", "save-assembly-preset", Some(&outer_id));
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_wb_delete_agent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let id = match safe_key(body.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少专精角色 ID"),
    };
    let outcome = state.store.update_store(|store| {
        let existing = store
            .get("agents")
            .and_then(|m| m.get(&id))
            .cloned()
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("专精角色不存在".into()))?;
        let name = existing.get("name").and_then(|v| v.as_str()).unwrap_or(&id);
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "agents", &id);
        before.capture_whole_bucket(store, "orchestrators");
        if let Some(map) = store.get_mut("agents").and_then(|v| v.as_object_mut()) {
            map.remove(&id);
        }
        if let Some(orchs) = store.get_mut("orchestrators").and_then(|v| v.as_object_mut()) {
            for orch in orchs.values_mut() {
                if let Some(routes) = orch.get_mut("routes").and_then(|v| v.as_array_mut()) {
                    routes.retain(|r| r.get("targetAgentId").and_then(|v| v.as_str()) != Some(id.as_str()));
                }
            }
        }
        let op = record_ai_operation_in_store(
            store,
            "delete_agent",
            &format!("删除专精角色：{name}"),
            &caller_id,
            "orchestration",
            &before,
            vec![id.clone()],
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "id": id, "operation": op }))
    });
    match outcome {
        Ok(v) => {
            emit_wb_updated(&state, "orchestration", "delete-agent", None);
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_wb_delete_orchestrator(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (caller_id, _) = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let id = match safe_key(body.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少编排器 ID"),
    };
    let outcome = state.store.update_store(|store| {
        let existing = store
            .get("orchestrators")
            .and_then(|m| m.get(&id))
            .cloned()
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("编排器不存在".into()))?;
        let name = existing.get("name").and_then(|v| v.as_str()).unwrap_or(&id);
        let mut before = AuditSnapshot::new();
        before.capture_entry(store, "orchestrators", &id);
        if let Some(map) = store.get_mut("orchestrators").and_then(|v| v.as_object_mut()) {
            map.remove(&id);
        }
        let op = record_ai_operation_in_store(
            store,
            "delete_orchestrator",
            &format!("删除编排器：{name}"),
            &caller_id,
            "orchestration",
            &before,
            vec![id.clone()],
            vec![],
            true,
        );
        Ok(json!({ "ok": true, "id": id, "operation": op }))
    });
    match outcome {
        Ok(v) => {
            emit_wb_updated(&state, "orchestration", "delete-orchestrator", None);
            Json(v).into_response()
        }
        Err(e) => bad_req(e.to_string()),
    }
}

// =========================================================================
// D. Audit Log & One-Click Undo (internal MCP + public frontend UI)
// =========================================================================

#[derive(Deserialize)]
pub struct WbOpsQuery {
    pub limit: Option<usize>,
}

pub async fn handle_wb_get_operations_public(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<WbOpsQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = match state.store.read_fresh_snapshot() {
        Ok(s) => s,
        Err(e) => return bad_req(e.to_string()),
    };
    let ops = list_ai_operations(&store, params.limit.unwrap_or(60));
    Json(json!({ "operations": ops })).into_response()
}

pub async fn handle_wb_list_operations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let (_, store) = match authorize_wb_call(&state, &body, false).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let limit = body.get("limit").and_then(|v| v.as_u64()).unwrap_or(30) as usize;
    let ops = list_ai_operations(&store, limit);
    Json(json!({ "operations": ops })).into_response()
}

async fn perform_undo(state: &Arc<AppState>, op_id: &str) -> Result<Value, String> {
    let res = undo_ai_operation(&state.store, op_id).map_err(|e| e.to_string())?;
    let sync_projects: Vec<String> = res
        .get("syncProjects")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let synced = sync_projects_list(state, &sync_projects);
    let scope = res.get("scope").and_then(|v| v.as_str()).unwrap_or("sessions");
    emit_wb_updated(state, scope, "undo", None);
    let mut out = res;
    out["syncedProjects"] = json!(synced);
    Ok(out)
}

pub async fn handle_wb_undo_internal(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let _ = match authorize_wb_call(&state, &body, true).await {
        Ok(x) => x,
        Err(e) => return bad_req(e),
    };
    let op_id = body.get("opId").and_then(|v| v.as_str()).unwrap_or("");
    match perform_undo(&state, op_id).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_wb_undo_public(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let op_id = body.get("opId").and_then(|v| v.as_str()).unwrap_or("");
    match perform_undo(&state, op_id).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::{Request, StatusCode};
    use epoch_core::secrets::SecretsStore;
    use epoch_core::store::SqliteStore;
    use epoch_orch::{ActiveRunRegistry, WorkspaceWriteLocks};
    use epoch_providers::events::ProviderEventBus;
    use epoch_providers::runtime::EpochRuntime;
    use tempfile::tempdir;
    use tower::ServiceExt;

    fn make_wb_app(dir: &std::path::Path) -> (axum::Router, SqliteStore) {
        let store = SqliteStore::open(dir).unwrap();
        let secrets = SecretsStore::new(dir);
        let _ = secrets.set("provider:p1:apiKey", "sk-super-secret-value");
        let bus = ProviderEventBus::default();
        let rt = EpochRuntime::new(dir.to_path_buf(), store.clone(), secrets.clone(), bus.clone(), true);
        let state = Arc::new(AppState {
            token: "wb-tok".into(),
            html: String::new(),
            store: store.clone(),
            secrets,
            write_locks: WorkspaceWriteLocks::new(),
            active_runs: ActiveRunRegistry::new(),
            delegation_runs: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            specialist_sessions: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            event_bus: bus,
            runtime: rt,
            demo_mode: true,
        });
        (crate::build_router(state), store)
    }

    async fn post_wb(app: &axum::Router, uri: &str, body: Value) -> (StatusCode, Value) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(uri)
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "wb-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let val: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, val)
    }

    #[tokio::test]
    async fn workbench_mcp_lifecycle_audit_undo_and_readonly_gate() {
        let dir = tempdir().unwrap();
        let (app, store) = make_wb_app(&dir.path().join("data"));

        store
            .update_store(|st| {
                st["providers"] = json!({
                    "p1": { "id": "p1", "name": "DemoAPI", "apiFormat": "openai", "enabled": true, "models": ["m1"] }
                });
                st["sessions"]["agy:local:main"] = json!({ "project": "D:\\Demo", "title": "主会话" });
                st["sessionPrefs"]["agy:local:main"] = json!({ "tags": ["orig"] });
                Ok(())
            })
            .unwrap();

        // 1. Update session meta (add tags + summary) and verify undo restores original
        let (st, res) = post_wb(
            &app,
            "/api/internal/wb/update-session-meta",
            json!({
                "callerSessionId": "agy:local:main",
                "sessionId": "agy:local:main",
                "tags": ["ai-tagged", "rust"],
                "tagsMode": "add",
                "summary": "AI 自动摘要",
                "boardStatus": "review"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "res={res}");
        assert_eq!(res["updated"]["pref"]["tags"], json!(["orig", "ai-tagged", "rust"]));
        let meta_op_id = res["operation"]["id"].as_str().unwrap().to_string();

        // 2. Create prompt & specialist & orchestrator (auto-layout + zero secrets)
        let (st, rule_res) = post_wb(
            &app,
            "/api/internal/wb/upsert-rule",
            json!({
                "callerSessionId": "agy:local:main",
                "title": "自动审查提示词",
                "kind": "prompt",
                "slashCommand": "autorev",
                "content": "请按 P0/P1/P2 审查"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "rule_res={rule_res}");
        let rule_id = rule_res["rule"]["id"].as_str().unwrap().to_string();

        let (st, ag_res) = post_wb(
            &app,
            "/api/internal/wb/upsert-agent",
            json!({
                "callerSessionId": "agy:local:main",
                "name": "测试专精",
                "engine": "openai",
                "providerId": "p1",
                "model": "m1",
                "capability": "readonly"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "ag_res={ag_res}");
        let ag_id = ag_res["agent"]["id"].as_str().unwrap().to_string();

        let (st, orch_res) = post_wb(
            &app,
            "/api/internal/wb/upsert-orchestrator",
            json!({
                "callerSessionId": "agy:local:main",
                "name": "AI 编排",
                "routes": [{ "targetAgentId": ag_id, "label": "调研" }]
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "orch_res={orch_res}");
        assert!(orch_res["orchestrator"]["layout"]["nodes"].get(&ag_id).is_some());

        let (st, list_orch) = post_wb(
            &app,
            "/api/internal/wb/list-orchestration",
            json!({ "callerSessionId": "agy:local:main" }),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(!list_orch.to_string().contains("sk-super-secret-value"));

        // 3. Undo session meta update and rule creation
        let (st, undo_res) = post_wb(&app, "/api/wb/undo", json!({ "opId": meta_op_id })).await;
        assert_eq!(st, StatusCode::OK, "undo_res={undo_res}");
        let snap = store.read_snapshot().unwrap();
        assert_eq!(snap["sessionPrefs"]["agy:local:main"]["tags"], json!(["orig"]));
        assert!(snap["sessionPrefs"]["agy:local:main"].get("summary").is_none());

        let rule_op_id = rule_res["operation"]["id"].as_str().unwrap().to_string();
        let (st, _) = post_wb(&app, "/api/wb/undo", json!({ "opId": rule_op_id })).await;
        assert_eq!(st, StatusCode::OK);
        assert!(store.read_snapshot().unwrap()["rules"].get(&rule_id).is_none());

        // 4. Readonly mode blocks writes on server side
        store
            .update_store(|st| {
                st["settings"]["workbenchMcpMode"] = json!("readonly");
                Ok(())
            })
            .unwrap();
        let (st, err_res) = post_wb(
            &app,
            "/api/internal/wb/update-session-meta",
            json!({ "callerSessionId": "agy:local:main", "pinned": true }),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        assert!(err_res["error"].as_str().unwrap_or("").contains("只读"));
    }
}
