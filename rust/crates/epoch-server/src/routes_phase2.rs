use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use epoch_core::rules::{
    builtin_presets, normalize_project_path_key, normalize_rule_input,
    resolve_project_active_rules, sync_project_rules_to_workspace, RULES_BUDGET_TOKENS,
    RULE_FILE_MAX_BYTES,
};
use epoch_providers::mcp_pool::{
    default_codex_config_path, mcp_env_secret_key, normalize_mcp_server_input,
    parse_codex_toml_mcp_servers, parse_standard_mcp_json, test_stdio_mcp_server,
};
use epoch_providers::openai_compat::{
    normalize_api_format, normalize_custom_headers, provider_secret_key, test_openai_provider,
};
use epoch_providers::workbuddy::{
    authenticate_workbuddy_region, test_workbuddy_provider_with_key,
};

use crate::{check_api_auth, AppState};

fn safe_key(k: &str) -> Result<String, String> {
    let trimmed = k.trim();
    if matches!(trimmed, "__proto__" | "constructor" | "prototype") {
        return Err("不允许的标识符".into());
    }
    Ok(trimmed.to_string())
}

fn bad_req(msg: impl Into<String>) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": msg.into() }))).into_response()
}

fn collect_projects_to_sync(store: &Value, rule_id: &str, was_global: bool, is_global: bool) -> Vec<String> {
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

pub async fn handle_get_rules(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = match state.store.read_fresh_snapshot() {
        Ok(s) => s,
        Err(e) => return bad_req(e.to_string()),
    };
    let mut rules: Vec<Value> = store
        .get("rules")
        .and_then(|v| v.as_object())
        .map(|m| m.values().cloned().collect())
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
    Json(json!({
        "rules": rules,
        "projectRules": store.get("projectRules").cloned().unwrap_or_else(|| json!({})),
        "presets": builtin_presets(),
        "limits": {
            "perFileMaxBytes": RULE_FILE_MAX_BYTES,
            "maxTokens": RULES_BUDGET_TOKENS
        }
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct ProjectQuery {
    pub project: Option<String>,
}

pub async fn handle_get_rules_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<ProjectQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = match state.store.read_fresh_snapshot() {
        Ok(s) => s,
        Err(e) => return bad_req(e.to_string()),
    };
    let project = params.project.unwrap_or_default();
    Json(resolve_project_active_rules(&store, &project)).into_response()
}

pub async fn handle_save_rule(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let outcome = state.store.update_store(|store| {
        if !store.get("rules").map(|v| v.is_object()).unwrap_or(false) {
            store["rules"] = json!({});
        }
        let existing = input
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| safe_key(id).ok())
            .and_then(|id| store["rules"].get(&id).cloned());
        let was_global = existing
            .as_ref()
            .and_then(|e| e.get("global"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let saved = normalize_rule_input(&input, existing.as_ref())
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let saved_id = saved["id"].as_str().unwrap().to_string();
        let is_global = saved["global"].as_bool().unwrap_or(false);
        let kind_changed_to_prompt = existing
            .as_ref()
            .and_then(|e| e.get("kind"))
            .and_then(|v| v.as_str())
            == Some("rule")
            && saved["kind"].as_str() == Some("prompt");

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
        Ok((saved, projects))
    });

    let (saved, projects) = match outcome {
        Ok(pair) => pair,
        Err(e) => return bad_req(e.to_string()),
    };

    let latest = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let synced_projects: Vec<Value> = projects
        .iter()
        .map(|p| sync_project_rules_to_workspace(p, &latest))
        .collect();

    Json(json!({
        "ok": true,
        "rule": saved,
        "syncedProjects": synced_projects
    }))
    .into_response()
}

pub async fn handle_delete_rule(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let id = match safe_key(input.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少规则 ID"),
    };
    let outcome = state.store.update_store(|store| {
        let existing = store
            .get("rules")
            .and_then(|v| v.get(&id))
            .cloned()
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("规则不存在".into()))?;
        let was_global = existing.get("global").and_then(|v| v.as_bool()).unwrap_or(false);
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
        Ok(projects)
    });
    let projects = match outcome {
        Ok(p) => p,
        Err(e) => return bad_req(e.to_string()),
    };
    let latest = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let synced_projects: Vec<Value> = projects
        .iter()
        .map(|p| sync_project_rules_to_workspace(p, &latest))
        .collect();
    Json(json!({ "ok": true, "id": id, "syncedProjects": synced_projects })).into_response()
}

pub async fn handle_import_rule_presets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let all_presets = builtin_presets();
    let wanted: Vec<_> = if let Some(keys) = input.get("presetKeys").and_then(|v| v.as_array()) {
        if keys.is_empty() {
            all_presets
        } else {
            let set: HashSet<&str> = keys.iter().filter_map(|v| v.as_str()).collect();
            all_presets
                .into_iter()
                .filter(|p| set.contains(p.preset_key.as_str()))
                .collect()
        }
    } else {
        all_presets
    };

    let outcome = state.store.update_store(|store| {
        if !store.get("rules").map(|v| v.is_object()).unwrap_or(false) {
            store["rules"] = json!({});
        }
        let mut existing_titles: HashSet<String> = store["rules"]
            .as_object()
            .map(|m| {
                m.values()
                    .filter_map(|r| r.get("title").and_then(|v| v.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();

        let mut added = Vec::new();
        let mut skipped = Vec::new();
        for preset in &wanted {
            if existing_titles.contains(&preset.title) {
                skipped.push(preset.title.clone());
                continue;
            }
            let val = serde_json::to_value(preset).unwrap_or(json!({}));
            if let Ok(rule) = normalize_rule_input(&val, None) {
                let rid = rule["id"].as_str().unwrap().to_string();
                existing_titles.insert(preset.title.clone());
                store["rules"][&rid] = rule.clone();
                added.push(rule);
            }
        }
        Ok((added, skipped))
    });

    match outcome {
        Ok((added, skipped)) => Json(json!({ "ok": true, "added": added, "skipped": skipped })).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_set_project_rules(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let project_input = input
        .get("project")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if project_input.is_empty() {
        return bad_req("缺少项目路径");
    }

    let project_key = match state.store.update_store(|store| {
        if !store.get("rules").map(|v| v.is_object()).unwrap_or(false) {
            store["rules"] = json!({});
        }
        if !store.get("projectRules").map(|v| v.is_object()).unwrap_or(false) {
            store["projectRules"] = json!({});
        }
        let key = normalize_project_path_key(store, &project_input);
        let prev = store["projectRules"]
            .get(&key)
            .cloned()
            .unwrap_or_else(|| json!({ "ruleIds": [], "disabledGlobalIds": [], "syncMode": "local" }));
        let next_rule_ids: Vec<String> = if let Some(arr) = input.get("ruleIds").and_then(|v| v.as_array()) {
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
        let next_disabled: Vec<String> = if let Some(arr) = input.get("disabledGlobalIds").and_then(|v| v.as_array()) {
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
        let sync_mode = match input.get("syncMode").and_then(|v| v.as_str()) {
            Some("shared") => "shared",
            Some("local") => "local",
            _ => prev.get("syncMode").and_then(|v| v.as_str()).unwrap_or("local"),
        };
        store["projectRules"][&key] = json!({
            "ruleIds": next_rule_ids,
            "disabledGlobalIds": next_disabled,
            "syncMode": sync_mode,
        });
        Ok(key)
    }) {
        Ok(k) => k,
        Err(e) => return bad_req(e.to_string()),
    };

    let latest = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let sync = sync_project_rules_to_workspace(&project_key, &latest);
    Json(json!({ "ok": true, "sync": sync })).into_response()
}

pub async fn handle_sync_rules_now(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = match state.store.read_fresh_snapshot() {
        Ok(s) => s,
        Err(e) => return bad_req(e.to_string()),
    };
    let targets: Vec<String> = if let Some(p) = input.get("project").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        vec![normalize_project_path_key(&store, p)]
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

#[derive(Deserialize)]
pub struct DelegationsQuery {
    #[serde(rename = "parentSessionId")]
    pub parent_session_id: Option<String>,
}

pub async fn handle_get_delegations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<DelegationsQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = match state.store.read_fresh_snapshot() {
        Ok(s) => s,
        Err(e) => return bad_req(e.to_string()),
    };
    let parent_filter = params.parent_session_id.unwrap_or_default();
    let mut list: Vec<Value> = store
        .get("delegations")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .filter(|d| {
                    parent_filter.is_empty()
                        || d.get("parentSessionId").and_then(|v| v.as_str())
                            == Some(parent_filter.as_str())
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    list.sort_by(|a, b| {
        let bs = b.get("startedAt").and_then(|v| v.as_str()).unwrap_or("");
        let as_ = a.get("startedAt").and_then(|v| v.as_str()).unwrap_or("");
        bs.cmp(as_)
    });
    Json(json!({ "delegations": list })).into_response()
}

pub async fn handle_save_provider(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let name = input.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if name.is_empty() || name.chars().count() > 80 {
        return bad_req("供应商名称须为 1–80 个字符");
    }
    let base_url = input
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .trim_end_matches('/')
        .to_string();
    if base_url.is_empty() || url::Url::parse(&base_url).is_err() {
        return bad_req("Base URL 格式无效");
    }
    let mut models: Vec<String> = if let Some(arr) = input.get("models").and_then(|v| v.as_array()) {
        let mut seen = HashSet::new();
        arr.iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty() && seen.insert(s.clone()))
            .take(60)
            .collect()
    } else if let Some(s) = input.get("models").and_then(|v| v.as_str()) {
        let mut seen = HashSet::new();
        s.split(|c: char| c == '\n' || c == '\r' || c == ',' || c == '，')
            .map(str::trim)
            .filter(|x| !x.is_empty() && seen.insert((*x).to_string()))
            .take(60)
            .map(String::from)
            .collect()
    } else {
        vec![]
    };
    let default_model = input
        .get("defaultModel")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| models.first().cloned())
        .unwrap_or_default();
    if !default_model.is_empty() && !models.contains(&default_model) {
        models.insert(0, default_model.clone());
    }

    let saved = match state.store.update_store(|store| {
        if !store.get("providers").map(|v| v.is_object()).unwrap_or(false) {
            store["providers"] = json!({});
        }
        let existing = input
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| safe_key(id).ok())
            .and_then(|id| store["providers"].get(&id).cloned());
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let id = existing
            .as_ref()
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
            .unwrap_or_else(|| format!("prov-{:08x}", (nanos & 0xffff_ffff) as u32));
        let api_format = normalize_api_format(
            input
                .get("apiFormat")
                .and_then(|v| v.as_str())
                .or_else(|| existing.as_ref().and_then(|e| e.get("apiFormat")).and_then(|v| v.as_str()))
                .unwrap_or("openai"),
        );
        let custom_headers = if let Some(ch) = input.get("customHeaders") {
            normalize_custom_headers(ch)
        } else if let Some(ch) = existing.as_ref().and_then(|e| e.get("customHeaders")) {
            normalize_custom_headers(ch)
        } else {
            BTreeMap::new()
        };
        let now = format!("{}", SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0));
        let mut prov = json!({
            "id": id,
            "name": name,
            "kind": "openai-compat",
            "apiFormat": api_format,
            "baseUrl": base_url,
            "defaultModel": default_model,
            "models": models,
            "createdAt": existing.as_ref().and_then(|e| e.get("createdAt")).cloned().unwrap_or_else(|| json!(now)),
            "updatedAt": now,
        });
        if !custom_headers.is_empty() {
            prov["customHeaders"] = json!(custom_headers);
        }
        store["providers"][&id] = prov.clone();
        Ok(prov)
    }) {
        Ok(p) => p,
        Err(e) => return bad_req(e.to_string()),
    };

    let pid = saved["id"].as_str().unwrap_or("");
    let skey = provider_secret_key(pid);
    if let Some(key) = input.get("apiKey").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        let _ = state.secrets.set(&skey, key.trim());
    } else if input.get("clearApiKey").and_then(|v| v.as_bool()) == Some(true) {
        let _ = state.secrets.delete(&skey);
    }

    let mut out = saved.clone();
    out["hasApiKey"] = json!(state.secrets.has(&skey));
    out["apiKeyMasked"] = json!(state.secrets.masked(&skey));
    Json(json!({ "ok": true, "provider": out })).into_response()
}

pub async fn handle_delete_provider(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let id = match safe_key(input.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少供应商 ID"),
    };
    if let Err(e) = state.store.update_store(|store| {
        let map = store
            .get_mut("providers")
            .and_then(|v| v.as_object_mut())
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("供应商不存在".into()))?;
        if map.remove(&id).is_none() {
            return Err(epoch_core::store::StoreError::InvalidFormat("供应商不存在".into()));
        }
        Ok(())
    }) {
        return bad_req(e.to_string());
    }
    let _ = state.secrets.delete(&provider_secret_key(&id));
    Json(json!({ "ok": true, "id": id })).into_response()
}

pub async fn handle_test_provider(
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
        .and_then(|id| store.get("providers").and_then(|p| p.get(id)).cloned());
    let api_format = normalize_api_format(
        input
            .get("apiFormat")
            .and_then(|v| v.as_str())
            .or_else(|| existing.as_ref().and_then(|e| e.get("apiFormat")).and_then(|v| v.as_str()))
            .unwrap_or("openai"),
    );

    let base_url = input
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .or_else(|| existing.as_ref().and_then(|e| e.get("baseUrl")).and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let api_key = input
        .get("apiKey")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .and_then(|e| e.get("id"))
                .and_then(|v| v.as_str())
                .map(|id| state.secrets.get(&provider_secret_key(id)))
                .unwrap_or_default()
        });
    let model = input
        .get("defaultModel")
        .or_else(|| input.get("model"))
        .and_then(|v| v.as_str())
        .or_else(|| existing.as_ref().and_then(|e| e.get("defaultModel")).and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let custom_headers = input
        .get("customHeaders")
        .or_else(|| existing.as_ref().and_then(|e| e.get("customHeaders")))
        .map(normalize_custom_headers)
        .unwrap_or_default();

    let res = if api_format == "workbuddy" {
        let wb_res = test_workbuddy_provider_with_key(
            &base_url,
            &model,
            &api_key,
            Some(&state.runtime.data_dir),
        )
        .await;
        if !wb_res.ok {
            return bad_req(wb_res.error.unwrap_or(wb_res.message));
        }
        wb_res
    } else {
        test_openai_provider(&base_url, &api_key, &model, api_format, &custom_headers).await
    };
    if let (Some(ex), false) = (&existing, res.models.is_empty()) {
        if let Some(eid) = ex.get("id").and_then(|v| v.as_str()) {
            let discovered = res.models.clone();
            let eid = eid.to_string();
            let _ = state.store.update_store(|st| {
                if let Some(prov) = st.get_mut("providers").and_then(|p| p.get_mut(&eid)) {
                    let mut seen: HashSet<String> = prov
                        .get("models")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    let mut merged: Vec<String> = prov
                        .get("models")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    for m in discovered {
                        if seen.insert(m.clone()) {
                            merged.push(m);
                        }
                    }
                    merged.truncate(60);
                    prov["models"] = json!(merged);
                }
                Ok(())
            });
        }
    }
    Json(res).into_response()
}

pub async fn handle_workbuddy_login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let base_url = input
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("workbuddy://cn");
    match authenticate_workbuddy_region(base_url, Some(&state.runtime.data_dir)).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => bad_req(e),
    }
}

pub async fn handle_save_mcp_server(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let raw_env: Option<BTreeMap<String, String>> = input
        .get("env")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        });

    let outcome = state.store.update_store(|store| {
        if !store.get("mcpServers").map(|v| v.is_object()).unwrap_or(false) {
            store["mcpServers"] = json!({});
        }
        let mut existing = input
            .get("id")
            .and_then(|v| v.as_str())
            .and_then(|id| safe_key(id).ok())
            .and_then(|id| store["mcpServers"].get(&id).cloned());
        if existing.is_none() && input.get("upsertByName").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(name) = input.get("name").and_then(|v| v.as_str()).map(str::trim) {
                existing = store["mcpServers"]
                    .as_object()
                    .and_then(|m| m.values().find(|s| s.get("name").and_then(|v| v.as_str()) == Some(name)).cloned());
            }
        }
        let is_update = existing.is_some();
        let mut normalized_input = input.clone();
        if let Some(env_map) = &raw_env {
            let mut keys: Vec<String> = existing
                .as_ref()
                .and_then(|e| e.get("envKeys"))
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            for k in env_map.keys() {
                if !k.is_empty() && !keys.contains(k) {
                    keys.push(k.clone());
                }
            }
            normalized_input["envKeys"] = json!(keys);
        }
        let saved = normalize_mcp_server_input(&normalized_input, existing.as_ref())
            .map_err(epoch_core::store::StoreError::InvalidFormat)?;
        let sid = saved["id"].as_str().unwrap().to_string();
        store["mcpServers"][&sid] = saved.clone();
        Ok((saved, is_update))
    });

    let (mut saved, updated) = match outcome {
        Ok(pair) => pair,
        Err(e) => return bad_req(e.to_string()),
    };
    let sid = saved["id"].as_str().unwrap_or("").to_string();
    if let Some(env_map) = raw_env {
        for (k, v) in env_map {
            if !v.trim().is_empty() {
                let _ = state.secrets.set(&mcp_env_secret_key(&sid, &k), v.trim());
            }
        }
    }
    let env_status: BTreeMap<String, String> = saved
        .get("envKeys")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str())
                .map(|k| (k.to_string(), state.secrets.masked(&mcp_env_secret_key(&sid, k))))
                .collect()
        })
        .unwrap_or_default();
    saved["envStatus"] = json!(env_status);
    Json(json!({ "ok": true, "updated": updated, "server": saved })).into_response()
}

pub async fn handle_delete_mcp_server(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let id = match safe_key(input.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少 MCP ID"),
    };
    if let Err(e) = state.store.update_store(|store| {
        let map = store
            .get_mut("mcpServers")
            .and_then(|v| v.as_object_mut())
            .ok_or_else(|| epoch_core::store::StoreError::InvalidFormat("MCP 服务不存在".into()))?;
        if map.remove(&id).is_none() {
            return Err(epoch_core::store::StoreError::InvalidFormat("MCP 服务不存在".into()));
        }
        if let Some(agents) = store.get_mut("agents").and_then(|v| v.as_object_mut()) {
            for agent in agents.values_mut() {
                if let Some(arr) = agent.get_mut("mcpServerIds").and_then(|v| v.as_array_mut()) {
                    arr.retain(|x| x.as_str() != Some(id.as_str()));
                }
            }
        }
        Ok(())
    }) {
        return bad_req(e.to_string());
    }
    let _ = state.secrets.delete_prefix(&format!("mcp:{id}:"));
    Json(json!({ "ok": true, "id": id })).into_response()
}

pub async fn handle_test_mcp_server(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let id = match safe_key(input.get("id").and_then(|v| v.as_str()).unwrap_or("")) {
        Ok(k) if !k.is_empty() => k,
        _ => return bad_req("缺少 MCP ID"),
    };
    let store = state.store.read_fresh_snapshot().unwrap_or_else(|_| json!({}));
    let Some(srv) = store.get("mcpServers").and_then(|m| m.get(&id)).cloned() else {
        return bad_req("请先保存该 MCP 服务再测试连接");
    };
    let transport = srv.get("transport").and_then(|v| v.as_str()).unwrap_or("stdio");
    if transport != "stdio" {
        return bad_req("当前纯 Rust 版本内置支持 Stdio MCP 探测，HTTP/SSE MCP 将在连接时按需协商");
    }

    let command = srv.get("command").and_then(|v| v.as_str()).unwrap_or("");
    let cwd = srv.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
    let args: Vec<String> = srv
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let mut env_map = BTreeMap::new();
    if let Some(keys) = srv.get("envKeys").and_then(|v| v.as_array()) {
        for k in keys.iter().filter_map(|x| x.as_str()) {
            let val = state.secrets.get(&mcp_env_secret_key(&id, k));
            if !val.is_empty() {
                env_map.insert(k.to_string(), val);
            }
        }
    }

    match test_stdio_mcp_server(command, &args, cwd, &env_map).await {
        Ok(mut res) => {
            let now = format!("{}", SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0));
            let tools = res.get("tools").cloned().unwrap_or_else(|| json!([]));
            let _ = state.store.update_store(|st| {
                if let Some(s) = st.get_mut("mcpServers").and_then(|m| m.get_mut(&id)) {
                    s["cachedTools"] = tools;
                    s["lastTestedAt"] = json!(now);
                }
                Ok(())
            });
            res["lastTestedAt"] = json!(now);
            Json(res).into_response()
        }
        Err(e) => bad_req(e),
    }
}

pub async fn handle_import_mcp_json(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let raw = input
        .get("json")
        .or_else(|| input.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let entries = match parse_standard_mcp_json(raw) {
        Ok(list) => list,
        Err(e) => return bad_req(e),
    };
    let mut added = Vec::new();
    for mut item in entries {
        item["upsertByName"] = json!(true);
        let resp = handle_save_mcp_server(State(state.clone()), headers.clone(), Json(item)).await;
        if resp.status().is_success() {
            if let Ok(bytes) = axum::body::to_bytes(resp.into_body(), usize::MAX).await {
                if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                    if let Some(srv) = v.get("server") {
                        added.push(srv.clone());
                    }
                }
            }
        }
    }
    Json(json!({ "ok": true, "added": added })).into_response()
}

pub async fn handle_import_codex_mcp(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let source_path = input
        .get("sourcePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| default_codex_config_path().to_string_lossy().to_string());
    let Ok(toml_text) = fs::read_to_string(&source_path) else {
        return bad_req(format!("未找到 Codex 配置文件：{source_path}"));
    };
    let entries = parse_codex_toml_mcp_servers(&toml_text);
    if entries.is_empty() {
        return bad_req("在 Codex 配置中未找到可导入的 MCP 服务");
    }
    let mut added = Vec::new();
    let mut updated = Vec::new();
    for mut item in entries {
        item["upsertByName"] = json!(true);
        let resp = handle_save_mcp_server(State(state.clone()), headers.clone(), Json(item)).await;
        if resp.status().is_success() {
            if let Ok(bytes) = axum::body::to_bytes(resp.into_body(), usize::MAX).await {
                if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                    if let Some(srv) = v.get("server") {
                        if v.get("updated").and_then(|b| b.as_bool()) == Some(true) {
                            updated.push(srv.clone());
                        } else {
                            added.push(srv.clone());
                        }
                    }
                }
            }
        }
    }
    let total = added.len() + updated.len();
    Json(json!({
        "ok": true,
        "sourcePath": source_path,
        "added": added,
        "updated": updated,
        "total": total
    }))
    .into_response()
}

// ---------- Phase 2B: Native Rust Ledger, Prefs, Operations & Merge Context ----------

pub async fn handle_ledger_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_project(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_ledger_version(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_version(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_ledger_task(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_task(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_ledger_task_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_task_delete(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_ledger_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_status(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_ledger_label_color(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_label_color(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_ledger_unbind(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_unbind(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_session_pref(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match epoch_core::ledger::handle_session_pref(&state.store, &body) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e.to_string()),
    }
}

pub async fn handle_get_operations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = match state.store.read_fresh_snapshot() {
        Ok(s) => s,
        Err(e) => return bad_req(e.to_string()),
    };
    let ops: Vec<Value> = store
        .get("operations")
        .and_then(|v| v.as_object())
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(json!({ "operations": ops })).into_response()
}

#[derive(Deserialize)]
pub struct MergeContextQuery {
    pub id: Option<String>,
    #[serde(rename = "sourceId")]
    pub source_id: Option<String>,
    pub cursor: Option<String>,
}

pub async fn handle_get_merge_context(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<MergeContextQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let store = match state.store.read_fresh_snapshot() {
        Ok(s) => s,
        Err(e) => return bad_req(e.to_string()),
    };
    match epoch_core::merge::read_merge_context(
        state.store.directory(),
        &store,
        params.id.as_deref().unwrap_or(""),
        params.source_id.as_deref(),
        params.cursor.as_deref(),
    ) {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad_req(e),
    }
}
