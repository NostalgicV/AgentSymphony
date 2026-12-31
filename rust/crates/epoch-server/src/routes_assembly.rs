use std::collections::HashSet;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use epoch_orch::assembly::{
    assembly_to_orchestrator_input, build_assembly_exit_notice, build_assembly_hub_guide,
    extract_session_assembly, normalize_assembly_input, resolve_effective_assembly,
    EffectiveAssembly,
};
use epoch_orch::presets::normalize_orchestrator_input;
use epoch_providers::runtime::parse_session_key;

use crate::routes_runtime::{
    bad_req, resolve_active_backend_id, resolve_outer_session_id, switch_hub_core,
};
use crate::{check_api_auth, AppState};

fn now_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn assembly_short_label(eff: &EffectiveAssembly) -> String {
    if !eff.enabled {
        return "单模型".into();
    }
    if eff.assembly.mode == "preset" {
        if !eff.preset_name.is_empty() {
            return eff.preset_name.clone();
        }
        return "编排器".into();
    }
    format!("自由装配（{} 专精）", eff.specialists.len())
}

fn preview_names(names: &[String], max_items: usize) -> String {
    if names.is_empty() {
        return "无专精".into();
    }
    if names.len() <= max_items {
        return names.join("、");
    }
    format!("{} 等 {} 个", names[..max_items].join("、"), names.len())
}

fn resolve_mcp_names(store: &Value, ids: &[String]) -> Vec<String> {
    let map = store.get("mcpServers").and_then(|v| v.as_object());
    ids.iter()
        .map(|id| {
            map.and_then(|m| m.get(id))
                .and_then(|s| s.get("name"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(id.as_str())
                .to_string()
        })
        .collect()
}

fn build_assembly_history_record(
    store: &Value,
    prev: &EffectiveAssembly,
    next: &EffectiveAssembly,
    after_turn_id: &str,
    hub_label: &str,
) -> Option<Value> {
    let prev_ids: HashSet<&str> = prev.specialists.iter().map(|s| s.agent_id.as_str()).collect();
    let next_ids: HashSet<&str> = next.specialists.iter().map(|s| s.agent_id.as_str()).collect();

    let added: Vec<String> = next
        .specialists
        .iter()
        .filter(|s| !prev_ids.contains(s.agent_id.as_str()))
        .map(|s| s.agent_name.clone())
        .collect();
    let removed: Vec<String> = prev
        .specialists
        .iter()
        .filter(|s| !next_ids.contains(s.agent_id.as_str()))
        .map(|s| s.agent_name.clone())
        .collect();
    let active: Vec<String> = next.specialists.iter().map(|s| s.agent_name.clone()).collect();

    let prev_mcp_set: HashSet<&str> = prev.mcp_server_ids.iter().map(|s| s.as_str()).collect();
    let next_mcp_set: HashSet<&str> = next.mcp_server_ids.iter().map(|s| s.as_str()).collect();
    let added_mcp_ids: Vec<String> = next
        .mcp_server_ids
        .iter()
        .filter(|id| !prev_mcp_set.contains(id.as_str()))
        .cloned()
        .collect();
    let removed_mcp_ids: Vec<String> = prev
        .mcp_server_ids
        .iter()
        .filter(|id| !next_mcp_set.contains(id.as_str()))
        .cloned()
        .collect();
    let added_mcps = resolve_mcp_names(store, &added_mcp_ids);
    let removed_mcps = resolve_mcp_names(store, &removed_mcp_ids);
    let active_mcps = resolve_mcp_names(store, &next.mcp_server_ids);

    let mode_changed = prev.assembly.mode != next.assembly.mode;
    let preset_changed = prev.assembly.preset_id != next.assembly.preset_id;
    let policy_changed =
        prev.delegation_mode != next.delegation_mode || prev.allow_write != next.allow_write;
    let overrides_changed = prev.assembly.overrides != next.assembly.overrides;
    let mcp_changed = !added_mcps.is_empty() || !removed_mcps.is_empty();

    if !mode_changed
        && !preset_changed
        && added.is_empty()
        && removed.is_empty()
        && !policy_changed
        && !overrides_changed
        && !mcp_changed
    {
        return None;
    }

    let from_label = assembly_short_label(prev);
    let to_label = assembly_short_label(next);

    let mut text = if prev.enabled && !next.enabled {
        format!("已卸载专精：{from_label} → 单模型直做")
    } else if !prev.enabled && next.enabled {
        if next.assembly.mode == "preset" {
            format!("已切换装配：单模型 → {to_label}（{}）", preview_names(&active, 3))
        } else {
            format!("已装配专精：单模型 → 自由装配（{}）", preview_names(&active, 3))
        }
    } else if mode_changed || (next.assembly.mode == "preset" && preset_changed) {
        format!("已切换装配：{from_label} → {to_label}（{}）", preview_names(&active, 3))
    } else if !added.is_empty() || !removed.is_empty() || policy_changed || overrides_changed {
        let mut parts: Vec<String> = Vec::new();
        if !added.is_empty() {
            parts.push(format!("+{}", preview_names(&added, 3)));
        }
        if !removed.is_empty() {
            parts.push(format!("-{}", preview_names(&removed, 3)));
        }
        if prev.delegation_mode != next.delegation_mode {
            parts.push(if next.delegation_mode == "hybrid" {
                "改为混合直做".into()
            } else {
                "改为严格委派".into()
            });
        }
        if prev.allow_write != next.allow_write {
            parts.push(if next.allow_write {
                "开启编码写盘".into()
            } else {
                "切为严格只读".into()
            });
        }
        if overrides_changed && parts.is_empty() {
            parts.push("更新专精参数覆写".into());
        }
        format!("已调整「{to_label}」：{}", parts.join(" · "))
    } else {
        "已调整外部 MCP".into()
    };

    if mcp_changed {
        let mut mp = Vec::new();
        if !added_mcps.is_empty() {
            mp.push(format!("+MCP:{}", preview_names(&added_mcps, 2)));
        }
        if !removed_mcps.is_empty() {
            mp.push(format!("-MCP:{}", preview_names(&removed_mcps, 2)));
        }
        if text == "已调整外部 MCP" {
            text = format!("已调整外部 MCP：{}", mp.join(" · "));
        } else {
            text.push_str(&format!(" · {}", mp.join(" · ")));
        }
    }

    if !hub_label.is_empty() {
        text.push_str(&format!(" · 主脑 → {hub_label}"));
    }

    let ts = now_ms_u64();
    Some(json!({
        "id": format!("asm-ev-{ts}"),
        "at": ts,
        "afterTurnId": after_turn_id,
        "fromMode": prev.assembly.mode,
        "toMode": next.assembly.mode,
        "fromLabel": from_label,
        "toLabel": to_label,
        "addedSpecialists": added,
        "removedSpecialists": removed,
        "activeSpecialists": active,
        "addedMcps": added_mcps,
        "removedMcps": removed_mcps,
        "activeMcps": active_mcps,
        "delegationMode": if next.enabled { next.delegation_mode.as_str() } else { "" },
        "allowWrite": next.allow_write,
        "hubLabel": hub_label,
        "text": text
    }))
}

fn should_reload_agy_for_assembly_change(
    prev_enabled: bool,
    next_enabled: bool,
    prev_mcps: &[String],
    next_mcps: &[String],
) -> bool {
    let turning_on_orch = !prev_enabled && next_enabled;
    let mcp_changed = prev_mcps != next_mcps;
    turning_on_orch || mcp_changed
}

/// Apply a `SessionAssembly` update onto `outer_id` (Single Source of Truth)
/// and optionally switch the primary brain (`hub`) atomically in the same request.
pub async fn apply_session_assembly_core(
    state: &Arc<AppState>,
    raw_session_id: &str,
    assembly_input: &Value,
    hub_input: Option<&Value>,
    auto_continue: bool,
) -> Result<Value, String> {
    let snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let outer_id = resolve_outer_session_id(&snap, raw_session_id);
    if outer_id.is_empty() {
        return Err("缺少 sessionId".into());
    }
    let prev_eff = resolve_effective_assembly(&snap, &outer_id);
    let prev_active_sid = resolve_active_backend_id(&snap, &outer_id);
    let after_turn_id = state.runtime.active_turn_id_for(&prev_active_sid).await;
    let next_asm = normalize_assembly_input(assembly_input, Some(&prev_eff.assembly));

    // Persist assembly ONLY on `outer_id` and strip any legacy copies on hidden relay slots
    let updated_store = state
        .store
        .update_store(|store| {
            if !store.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
                store["sessions"] = json!({});
            }
            let (prov, host, nid) = parse_session_key(&outer_id);
            let mut binding = store["sessions"].get(&outer_id).cloned().unwrap_or_else(|| {
                json!({
                    "ref": { "provider": prov, "hostId": host, "nativeId": nid },
                    "project": "",
                    "versions": [],
                    "tasks": [],
                    "labels": [],
                    "note": ""
                })
            });

            let enabled = next_asm.mode != "off";
            binding["assembly"] = json!(next_asm);
            binding["orchestratorEnabled"] = json!(enabled);
            if enabled || prev_eff.enabled {
                binding["hadOrchestratorHistory"] = json!(true);
            }
            if next_asm.mode == "preset" && !next_asm.preset_id.is_empty() {
                binding["orchestratorId"] = json!(next_asm.preset_id);
            } else if let Some(o) = binding.as_object_mut() {
                o.remove("orchestratorId");
            }
            if !next_asm.specialist_ids.is_empty() {
                binding["allowedSpecialistIds"] = json!(next_asm.specialist_ids);
            } else if let Some(o) = binding.as_object_mut() {
                o.remove("allowedSpecialistIds");
            }

            // Clean stale orchestrator flags from hidden relay slots so SSOT never drifts
            let slot_ids: Vec<String> = binding
                .get("backendSlots")
                .and_then(|v| v.as_object())
                .map(|m| {
                    m.values()
                        .filter_map(|v| v.as_str().map(String::from))
                        .filter(|sid| sid != &outer_id)
                        .collect()
                })
                .unwrap_or_default();
            store["sessions"][&outer_id] = binding;
            for slot_sid in slot_ids {
                if let Some(sobj) = store["sessions"].get_mut(&slot_sid).and_then(|v| v.as_object_mut()) {
                    sobj.remove("orchestratorEnabled");
                    sobj.remove("orchestratorId");
                    sobj.remove("allowedSpecialistIds");
                    sobj.remove("pendingOrchestratorResource");
                }
            }
            Ok(store.clone())
        })
        .map_err(|e| e.to_string())?;

    let eff = resolve_effective_assembly(&updated_store, &outer_id);
    let hub_label = hub_input
        .filter(|v| v.is_object())
        .map(|h| {
            let eng = h.get("engine").and_then(|v| v.as_str()).unwrap_or("");
            let model = h.get("model").and_then(|v| v.as_str()).unwrap_or("");
            let prov_id = h.get("providerId").and_then(|v| v.as_str()).unwrap_or("");
            match eng {
                "codex" => format!("Codex · {}", if model.is_empty() { "默认" } else { model }),
                "openai" => {
                    let pname = updated_store
                        .get("providers")
                        .and_then(|p| p.get(prov_id))
                        .and_then(|x| x.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("API");
                    format!("{pname} · {}", if model.is_empty() { "默认" } else { model })
                }
                "agy" => format!("Gemini · {}", if model.is_empty() { "默认" } else { model }),
                _ => String::new(),
            }
        })
        .unwrap_or_default();

    if let Some(ev_rec) = build_assembly_history_record(&updated_store, &prev_eff, &eff, &after_turn_id, &hub_label) {
        let _ = state.store.update_store(|store| {
            if let Some(obj) = store["sessions"].get_mut(&outer_id).and_then(|v| v.as_object_mut()) {
                let mut hist = obj
                    .get("assemblyHistory")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                hist.push(ev_rec.clone());
                if hist.len() > 60 {
                    let drop_n = hist.len() - 60;
                    hist.drain(0..drop_n);
                }
                obj.insert("assemblyHistory".into(), json!(hist));
            }
            Ok(())
        });
    }

    let guide_text = if eff.enabled {
        Some(build_assembly_hub_guide(&eff))
    } else if prev_eff.enabled {
        Some(build_assembly_exit_notice())
    } else {
        None
    };

    if let Some(text) = guide_text {
        let pending_res = json!({
            "uri": "dev-epoch://orchestrator-hub-guide.md",
            "name": "orchestrator-hub-guide.md",
            "mimeType": "text/markdown",
            "text": text
        });
        let _ = state.store.update_store(|store| {
            if let Some(obj) = store["sessions"].get_mut(&outer_id).and_then(|v| v.as_object_mut()) {
                obj.insert("pendingOrchestratorResource".into(), pending_res.clone());
            }
            Ok(())
        });
    } else {
        let _ = state.store.update_store(|store| {
            if let Some(obj) = store["sessions"].get_mut(&outer_id).and_then(|v| v.as_object_mut()) {
                obj.remove("pendingOrchestratorResource");
            }
            Ok(())
        });
    }

    // Reload an idle `agy` session only when orchestration turns ON (so `dev_epoch` mounts
    // delegation tools) or when external MCPs actually changed. On `on -> off` with unchanged
    // MCPs, keep the live session intact: backend hard-gates + per-turn anchor already enforce
    // solo mode, while forcing a redundant `session/load` can break proxied MCPs like SLS.
    let active_sid = resolve_active_backend_id(&updated_store, &outer_id);
    let wb_mode_changed = prev_eff.assembly.workbench_mcp_mode != eff.assembly.workbench_mcp_mode;
    if active_sid.starts_with("agy:")
        && (wb_mode_changed
            || should_reload_agy_for_assembly_change(
                prev_eff.enabled,
                eff.enabled,
                &prev_eff.mcp_server_ids,
                &eff.mcp_server_ids,
            ))
    {
        state.runtime.invalidate_agy_loaded_for_mcp(&active_sid).await;
    }

    // Optional atomic primary-brain switch in the same operation
    let mut hub_result: Option<Value> = None;
    if let Some(hub) = hub_input.filter(|v| v.is_object()) {
        let mut sw = hub.clone();
        sw["sessionId"] = json!(outer_id);
        sw["autoContinue"] = json!(auto_continue);
        hub_result = Some(switch_hub_core(state, &sw).await?);
    } else if auto_continue {
        let _ = state
            .runtime
            .send_prompt(&json!({
                "sessionId": active_sid,
                "prompt": if eff.enabled {
                    "会话装配已更新，请按最新专精配置继续推进当前任务。"
                } else {
                    "已切换为单模型直做模式，请基于当前上下文直接继续推进。"
                }
            }))
            .await;
    }

    state.event_bus.emit(json!({
        "type": "catalog.updated",
        "reason": "assembly",
        "sessionId": outer_id
    }));

    Ok(json!({
        "ok": true,
        "sessionId": outer_id,
        "assembly": eff.assembly,
        "orchestratorEnabled": eff.enabled,
        "orchestratorId": eff.assembly.preset_id,
        "allowWrite": eff.allow_write,
        "delegationMode": eff.delegation_mode,
        "effectiveSpecialists": eff.specialists,
        "effectiveMcpServerIds": eff.mcp_server_ids,
        "hub": hub_result
    }))
}

pub async fn handle_set_session_assembly(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let session_id = input
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if session_id.is_empty() {
        return bad_req("缺少 sessionId");
    }
    let assembly_input = input.get("assembly").unwrap_or(&input);
    let hub_input = input.get("hub").filter(|v| v.is_object());
    let auto_continue = input
        .get("autoContinue")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    match apply_session_assembly_core(&state, &session_id, assembly_input, hub_input, auto_continue).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_save_assembly_preset(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let session_id = input
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let name = input
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if session_id.is_empty() {
        return bad_req("缺少 sessionId");
    }
    if name.is_empty() {
        return bad_req("请输入新编排器名称");
    }
    let description = input
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let switch_to_preset = input
        .get("switchToPreset")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let snap = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let outer_id = resolve_outer_session_id(&snap, &session_id);
    let eff = resolve_effective_assembly(&snap, &outer_id);
    if !eff.enabled || eff.specialists.is_empty() {
        return bad_req("当前会话尚未装配任何可用专精，请先勾选至少 1 个专精再保存为编排器");
    }

    let binding = snap.get("sessions").and_then(|s| s.get(&outer_id));
    let active_backend = binding.and_then(|b| b.get("activeBackend"));
    let (root_prov, _, _) = parse_session_key(&outer_id);
    let hub_engine = active_backend
        .and_then(|a| a.get("engine"))
        .and_then(|v| v.as_str())
        .unwrap_or(&root_prov)
        .to_string();
    let hub_provider_id = active_backend
        .and_then(|a| a.get("providerId"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let hub_model = active_backend
        .and_then(|a| a.get("model"))
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            snap.get("sessionPrefs")
                .and_then(|p| p.get(&outer_id))
                .and_then(|x| x.get("config"))
                .and_then(|c| c.get("model"))
                .and_then(|v| v.as_str())
                .map(String::from)
        })
        .unwrap_or_default();
    let hub_reasoning = active_backend
        .and_then(|a| a.get("reasoningEffort"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let raw_orch = assembly_to_orchestrator_input(
        &eff,
        &name,
        &description,
        &hub_engine,
        &hub_provider_id,
        &hub_model,
        &hub_reasoning,
    );
    let saved_orch = match state.store.update_store(|store| {
        if !store.get("orchestrators").map(|v| v.is_object()).unwrap_or(false) {
            store["orchestrators"] = json!({});
        }
        let saved = normalize_orchestrator_input(&raw_orch, None)
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let id = saved["id"].as_str().unwrap().to_string();
        store["orchestrators"][&id] = saved.clone();
        if switch_to_preset {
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
        Ok(saved)
    }) {
        Ok(o) => o,
        Err(e) => return bad_req(e.to_string()),
    };

    state.event_bus.emit(json!({
        "type": "catalog.updated",
        "reason": "save-assembly-preset",
        "sessionId": outer_id
    }));
    Json(json!({
        "ok": true,
        "orchestrator": saved_orch,
        "sessionId": outer_id
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::should_reload_agy_for_assembly_change;

    #[test]
    fn skips_redundant_agy_reload_on_orch_to_solo_when_mcps_unchanged() {
        let same = vec!["mcp-sls".to_string(), "mcp-dms".to_string()];
        let changed = vec!["mcp-dms".to_string()];
        assert!(!should_reload_agy_for_assembly_change(true, false, &same, &same));
        assert!(should_reload_agy_for_assembly_change(false, true, &same, &same));
        assert!(should_reload_agy_for_assembly_change(false, false, &same, &changed));
        assert!(should_reload_agy_for_assembly_change(true, false, &same, &changed));
        assert!(!should_reload_agy_for_assembly_change(true, true, &same, &same));
    }
}
