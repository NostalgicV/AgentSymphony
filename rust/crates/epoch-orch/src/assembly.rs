use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpecialistOverride {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reasoning_effort: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_sec: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_write: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_mode: Option<String>,
}

/// First-class plug-and-play assembly configuration stored ONLY on the outer session (`store.sessions[outer_id]["assembly"]`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAssembly {
    /// `"off"` (single model) | `"preset"` (global orchestrator canvas + optional session tweaks) | `"custom"` (ad-hoc specialist rack)
    pub mode: String,
    #[serde(default)]
    pub preset_id: String,
    /// In `"custom"`: the chosen specialists. In `"preset"`: extra ad-hoc specialists added on top of preset routes.
    #[serde(default)]
    pub specialist_ids: Vec<String>,
    /// In `"preset"`: preset specialist IDs temporarily muted for this session only.
    #[serde(default)]
    pub disabled_specialist_ids: Vec<String>,
    /// Per-session temporary model / reasoningEffort / timeoutSec overrides keyed by `agentId`.
    #[serde(default)]
    pub overrides: HashMap<String, SpecialistOverride>,
    #[serde(default)]
    pub policy_override: PolicyOverride,
    /// External MCP server IDs directly mounted on this session (works in `off`, `preset`, and `custom` modes!).
    #[serde(default)]
    pub mcp_server_ids: Vec<String>,
    /// Per-session override for the built-in workbench management MCP (`""` = inherit global, `"off"`, `"readonly"`, `"auto"`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub workbench_mcp_mode: String,
    #[serde(default)]
    pub revision: u64,
}

impl Default for SessionAssembly {
    fn default() -> Self {
        Self {
            mode: "off".into(),
            preset_id: String::new(),
            specialist_ids: Vec::new(),
            disabled_specialist_ids: Vec::new(),
            overrides: HashMap::new(),
            policy_override: PolicyOverride::default(),
            mcp_server_ids: Vec::new(),
            workbench_mcp_mode: String::new(),
            revision: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSpecialist {
    pub agent_id: String,
    pub agent_name: String,
    pub engine: String,
    pub provider_id: String,
    pub capability: String,
    pub description: String,
    pub model: String,
    pub reasoning_effort: String,
    pub timeout_sec: u64,
    pub route_label: String,
    pub priority: String,
    pub execution_mode: String,
    pub when_to_use: String,
    pub when_not_to_use: String,
    pub from_preset: bool,
    pub has_session_override: bool,
}

#[derive(Debug, Clone)]
pub struct EffectiveAssembly {
    pub assembly: SessionAssembly,
    pub enabled: bool,
    pub preset_name: String,
    pub hub_system_prompt: String,
    pub allow_write: bool,
    pub delegation_mode: String,
    pub require_review_step: bool,
    pub default_timeout_sec: u64,
    pub summary_max_chars: usize,
    pub specialists: Vec<EffectiveSpecialist>,
    pub allowed_ids: HashSet<String>,
    /// Enabled external MCP server IDs mounted directly on this session (available even in single-model mode).
    pub mcp_server_ids: Vec<String>,
    /// Actual exposed MCP server keys (slugified to match ACP / Codex / OpenAI tool server names).
    pub mcp_server_labels: Vec<String>,
}

fn dedup_strings(list: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in list {
        let clean = item.trim().to_string();
        if !clean.is_empty() && seen.insert(clean.clone()) {
            out.push(clean);
        }
    }
    out
}

pub fn normalize_assembly_input(
    input: &Value,
    existing: Option<&SessionAssembly>,
) -> SessionAssembly {
    let prev_rev = existing.map(|e| e.revision).unwrap_or(0);
    let raw_mode = input
        .get("mode")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_lowercase());
    let preset_id = input
        .get("presetId")
        .or_else(|| input.get("orchestratorId"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| existing.map(|e| e.preset_id.clone()).unwrap_or_default());

    let specialist_ids: Vec<String> = input
        .get("specialistIds")
        .or_else(|| input.get("allowedSpecialistIds"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            dedup_strings(
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect(),
            )
        })
        .unwrap_or_else(|| existing.map(|e| e.specialist_ids.clone()).unwrap_or_default());

    let disabled_specialist_ids: Vec<String> = input
        .get("disabledSpecialistIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            dedup_strings(
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect(),
            )
        })
        .unwrap_or_else(|| {
            existing
                .map(|e| e.disabled_specialist_ids.clone())
                .unwrap_or_default()
        });

    let mode = match raw_mode.as_deref() {
        Some("off") => "off".to_string(),
        Some("preset") => {
            if preset_id.is_empty() {
                if !specialist_ids.is_empty() {
                    "custom".into()
                } else {
                    "off".into()
                }
            } else {
                "preset".into()
            }
        }
        Some("custom") => "custom".into(),
        _ => {
            // Legacy callers passing orchestratorEnabled / orchestratorId
            let orch_on = input
                .get("orchestratorEnabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if !preset_id.is_empty() && (orch_on || input.get("orchestratorId").is_some()) {
                "preset".into()
            } else if orch_on || !specialist_ids.is_empty() {
                "custom".into()
            } else {
                "off".into()
            }
        }
    };

    let overrides: HashMap<String, SpecialistOverride> = input
        .get("overrides")
        .or_else(|| input.get("specialistOverrides"))
        .and_then(|v| v.as_object())
        .map(|map| {
            let mut out = HashMap::new();
            for (aid, ov) in map {
                let model = ov
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                let reasoning_effort = ov
                    .get("reasoningEffort")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_lowercase())
                    .unwrap_or_default();
                let timeout_sec = ov
                    .get("timeoutSec")
                    .and_then(|v| v.as_u64())
                    .filter(|&n| n > 0)
                    .map(|n| n.clamp(60, 3600));
                if !model.is_empty() || !reasoning_effort.is_empty() || timeout_sec.is_some() {
                    out.insert(
                        aid.trim().to_string(),
                        SpecialistOverride {
                            model,
                            reasoning_effort,
                            timeout_sec,
                        },
                    );
                }
            }
            out
        })
        .unwrap_or_else(|| existing.map(|e| e.overrides.clone()).unwrap_or_default());

    let policy_override = if let Some(po) = input.get("policyOverride").and_then(|v| v.as_object()) {
        PolicyOverride {
            allow_write: po.get("allowWrite").and_then(|v| v.as_bool()),
            delegation_mode: po
                .get("delegationMode")
                .and_then(|v| v.as_str())
                .and_then(|s| match s.trim() {
                    "hybrid" => Some("hybrid".into()),
                    "strict-delegate" => Some("strict-delegate".into()),
                    _ => None,
                }),
        }
    } else {
        existing
            .map(|e| e.policy_override.clone())
            .unwrap_or_default()
    };

    let mcp_server_ids: Vec<String> = input
        .get("mcpServerIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            dedup_strings(
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect(),
            )
        })
        .unwrap_or_else(|| existing.map(|e| e.mcp_server_ids.clone()).unwrap_or_default());

    let workbench_mcp_mode = if let Some(raw_wb) = input.get("workbenchMcpMode").and_then(|v| v.as_str()) {
        match raw_wb.trim().to_ascii_lowercase().as_str() {
            "off" => "off".into(),
            "readonly" => "readonly".into(),
            "auto" => "auto".into(),
            _ => String::new(),
        }
    } else {
        existing
            .map(|e| e.workbench_mcp_mode.clone())
            .unwrap_or_default()
    };

    SessionAssembly {
        mode: mode.clone(),
        preset_id: if mode == "preset" { preset_id } else { String::new() },
        specialist_ids: if mode == "off" { vec![] } else { specialist_ids },
        disabled_specialist_ids: if mode == "preset" {
            disabled_specialist_ids
        } else {
            vec![]
        },
        overrides: if mode == "off" {
            HashMap::new()
        } else {
            overrides
        },
        policy_override: if mode == "off" {
            PolicyOverride::default()
        } else {
            policy_override
        },
        mcp_server_ids,
        workbench_mcp_mode,
        revision: prev_rev.saturating_add(1),
    }
}

/// Extract `SessionAssembly` from `store.sessions[outer_id]`, seamlessly upgrading legacy bindings.
pub fn extract_session_assembly(store: &Value, outer_session_id: &str) -> SessionAssembly {
    let Some(binding) = store.get("sessions").and_then(|s| s.get(outer_session_id)) else {
        return SessionAssembly::default();
    };
    if let Some(asm_val) = binding.get("assembly").filter(|v| v.is_object()) {
        if let Ok(asm) = serde_json::from_value::<SessionAssembly>(asm_val.clone()) {
            return asm;
        }
    }
    // Synthesize from legacy fields
    let orch_id = binding
        .get("orchestratorId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let orch_on = binding
        .get("orchestratorEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || !orch_id.is_empty();
    let legacy_allowed: Vec<String> = binding
        .get("allowedSpecialistIds")
        .and_then(|v| v.as_array())
        .map(|a| {
            dedup_strings(
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect(),
            )
        })
        .unwrap_or_default();

    if !orch_on {
        return SessionAssembly::default();
    }
    if !orch_id.is_empty() {
        return SessionAssembly {
            mode: "preset".into(),
            preset_id: orch_id,
            specialist_ids: Vec::new(),
            disabled_specialist_ids: Vec::new(),
            overrides: HashMap::new(),
            policy_override: PolicyOverride::default(),
            mcp_server_ids: Vec::new(),
            workbench_mcp_mode: String::new(),
            revision: 1,
        };
    }
    let all_ids = if !legacy_allowed.is_empty() {
        legacy_allowed
    } else {
        store
            .get("agents")
            .and_then(|v| v.as_object())
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default()
    };
    SessionAssembly {
        mode: "custom".into(),
        preset_id: String::new(),
        specialist_ids: all_ids,
        disabled_specialist_ids: Vec::new(),
        overrides: HashMap::new(),
        policy_override: PolicyOverride::default(),
        mcp_server_ids: Vec::new(),
        workbench_mcp_mode: String::new(),
        revision: 1,
    }
}

pub fn normalize_workbench_mcp_mode(raw: Option<&str>, default_val: &str) -> String {
    match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "off" | "disabled" => "off".into(),
        "readonly" | "read-only" | "read_only" => "readonly".into(),
        "auto" | "full" | "enabled" => "auto".into(),
        _ => default_val.to_string(),
    }
}

/// Resolve effective workbench management MCP mode (`"off" | "readonly" | "auto"`) for an outer session.
/// Delegated specialist child sessions are ALWAYS forced to `"off"` so they cannot mutate global workbench config.
pub fn resolve_effective_workbench_mcp_mode(store: &Value, outer_session_id: &str) -> String {
    if !outer_session_id.is_empty() {
        let is_specialist = store
            .get("sessions")
            .and_then(|s| s.get(outer_session_id))
            .and_then(|b| b.get("delegatedFrom"))
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if is_specialist {
            return "off".into();
        }
        let asm = extract_session_assembly(store, outer_session_id);
        match asm.workbench_mcp_mode.as_str() {
            "off" | "readonly" | "auto" => return asm.workbench_mcp_mode,
            _ => {}
        }
    }
    let global_raw = store
        .get("settings")
        .and_then(|s| s.get("workbenchMcpMode"))
        .and_then(|v| v.as_str());
    normalize_workbench_mcp_mode(global_raw, "auto")
}

fn slugify_mcp_server_name(name: &str, fallback: &str) -> String {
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

fn resolve_enabled_mcps(store: &Value, raw_ids: &[String]) -> (Vec<String>, Vec<String>) {
    let Some(servers) = store.get("mcpServers").and_then(|v| v.as_object()) else {
        return (Vec::new(), Vec::new());
    };
    let mut seen = HashSet::new();
    let mut used_keys = HashSet::new();
    used_keys.insert("dev_epoch".to_string());
    let mut ids = Vec::new();
    let mut labels = Vec::new();
    for id in raw_ids {
        let clean = id.trim();
        if clean.is_empty() || !seen.insert(clean.to_string()) {
            continue;
        }
        let Some(cfg) = servers.get(clean) else {
            continue;
        };
        if cfg.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
            continue;
        }
        let raw_name = cfg
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(clean);
        let mut key = slugify_mcp_server_name(raw_name, clean);
        if key.is_empty() || !used_keys.insert(key.clone()) {
            let alt = slugify_mcp_server_name(clean, clean);
            if alt.is_empty() || !used_keys.insert(alt.clone()) {
                key = clean.to_string();
            } else {
                key = alt;
            }
        }
        ids.push(clean.to_string());
        labels.push(key);
    }
    (ids, labels)
}

/// Resolve the full effective assembly (policy + effective specialist pool + overrides + external MCPs) for an outer session.
pub fn resolve_effective_assembly(store: &Value, outer_session_id: &str) -> EffectiveAssembly {
    let asm = extract_session_assembly(store, outer_session_id);
    let agents_map = store.get("agents").and_then(|v| v.as_object());
    let (mcp_server_ids, mcp_server_labels) = resolve_enabled_mcps(store, &asm.mcp_server_ids);

    if asm.mode == "off" {
        return EffectiveAssembly {
            assembly: asm,
            enabled: false,
            preset_name: String::new(),
            hub_system_prompt: String::new(),
            allow_write: true,
            delegation_mode: "hybrid".into(),
            require_review_step: false,
            default_timeout_sec: 240,
            summary_max_chars: 3500,
            specialists: Vec::new(),
            allowed_ids: HashSet::new(),
            mcp_server_ids,
            mcp_server_labels,
        };
    }

    let preset = if asm.mode == "preset" && !asm.preset_id.is_empty() {
        store
            .get("orchestrators")
            .and_then(|m| m.get(&asm.preset_id))
    } else {
        None
    };

    let preset_allow_write = preset
        .and_then(|o| o.get("policy"))
        .and_then(|p| p.get("allowWrite"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let preset_del_mode = preset
        .and_then(|o| o.get("policy"))
        .and_then(|p| p.get("delegationMode"))
        .and_then(|v| v.as_str())
        .unwrap_or(if asm.mode == "custom" {
            "hybrid"
        } else {
            "strict-delegate"
        });
    let allow_write = asm.policy_override.allow_write.unwrap_or(preset_allow_write);
    let delegation_mode = asm
        .policy_override
        .delegation_mode
        .clone()
        .unwrap_or_else(|| preset_del_mode.to_string());
    let require_review_step = preset
        .and_then(|o| o.get("policy"))
        .and_then(|p| p.get("requireReviewStep"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let default_timeout_sec = preset
        .and_then(|o| o.get("policy"))
        .and_then(|p| p.get("defaultTimeoutSec"))
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .unwrap_or(240);
    let summary_max_chars = preset
        .and_then(|o| o.get("policy"))
        .and_then(|p| p.get("summaryMaxChars"))
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .unwrap_or(3500) as usize;
    let preset_name = preset
        .and_then(|o| o.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let hub_system_prompt = preset
        .and_then(|o| o.get("hubSystemPrompt"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let disabled_set: HashSet<String> = asm.disabled_specialist_ids.iter().cloned().collect();
    let mut specialists = Vec::new();
    let mut seen = HashSet::new();

    let push_agent = |aid: &str,
                      route: Option<&Value>,
                      from_preset: bool,
                      specialists: &mut Vec<EffectiveSpecialist>,
                      seen: &mut HashSet<String>| {
        if aid.is_empty() || !seen.insert(aid.to_string()) {
            return;
        }
        let Some(agent) = agents_map.and_then(|m| m.get(aid)) else {
            return;
        };
        let cap = agent
            .get("capability")
            .and_then(|v| v.as_str())
            .unwrap_or("readonly")
            .to_string();
        if !allow_write && cap == "write" {
            return;
        }
        let sess_ov = asm.overrides.get(aid);
        let route_ov = route.and_then(|r| r.get("override"));
        let model = sess_ov
            .filter(|o| !o.model.is_empty())
            .map(|o| o.model.clone())
            .or_else(|| {
                route_ov
                    .and_then(|o| o.get("model"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                agent
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_default();
        let reasoning_effort = sess_ov
            .filter(|o| !o.reasoning_effort.is_empty())
            .map(|o| o.reasoning_effort.clone())
            .or_else(|| {
                route_ov
                    .and_then(|o| o.get("reasoningEffort"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_lowercase())
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                agent
                    .get("reasoningEffort")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_lowercase())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_default();
        let timeout_sec = sess_ov
            .and_then(|o| o.timeout_sec)
            .or_else(|| {
                route_ov
                    .and_then(|o| o.get("timeoutSec"))
                    .and_then(|v| v.as_u64())
                    .filter(|&n| n > 0)
            })
            .or_else(|| {
                agent
                    .get("timeoutSec")
                    .and_then(|v| v.as_u64())
                    .filter(|&n| n > 0)
            })
            .unwrap_or(default_timeout_sec);
        let agent_name = agent
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(aid)
            .to_string();
        let route_label = route
            .and_then(|r| r.get("label"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&agent_name)
            .to_string();
        specialists.push(EffectiveSpecialist {
            agent_id: aid.to_string(),
            agent_name,
            engine: agent
                .get("engine")
                .and_then(|v| v.as_str())
                .unwrap_or("openai")
                .to_string(),
            provider_id: agent
                .get("providerId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            capability: cap.clone(),
            description: agent
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            model,
            reasoning_effort,
            timeout_sec,
            route_label,
            priority: route
                .and_then(|r| r.get("priority"))
                .and_then(|v| v.as_str())
                .unwrap_or("primary")
                .to_string(),
            execution_mode: route
                .and_then(|r| r.get("executionMode"))
                .and_then(|v| v.as_str())
                .unwrap_or(if cap == "write" { "sequential" } else { "parallel" })
                .to_string(),
            when_to_use: route
                .and_then(|r| r.get("whenToUse"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            when_not_to_use: route
                .and_then(|r| r.get("whenNotToUse"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            from_preset,
            has_session_override: sess_ov.is_some(),
        });
    };

    if asm.mode == "preset" {
        if let Some(routes) = preset.and_then(|o| o.get("routes")).and_then(|v| v.as_array()) {
            for r in routes {
                if r.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
                    continue;
                }
                let Some(aid) = r.get("targetAgentId").and_then(|v| v.as_str()) else {
                    continue;
                };
                if disabled_set.contains(aid) {
                    continue;
                }
                push_agent(aid, Some(r), true, &mut specialists, &mut seen);
            }
        }
        // Also mount any ad-hoc extra specialists added on top of the preset
        for aid in &asm.specialist_ids {
            if disabled_set.contains(aid) {
                continue;
            }
            push_agent(aid, None, false, &mut specialists, &mut seen);
        }
    } else if asm.mode == "custom" {
        for aid in &asm.specialist_ids {
            push_agent(aid, None, false, &mut specialists, &mut seen);
        }
    }

    let allowed_ids: HashSet<String> = specialists.iter().map(|s| s.agent_id.clone()).collect();
    EffectiveAssembly {
        assembly: asm,
        enabled: true,
        preset_name,
        hub_system_prompt,
        allow_write,
        delegation_mode,
        require_review_step,
        default_timeout_sec,
        summary_max_chars,
        specialists,
        allowed_ids,
        mcp_server_ids,
        mcp_server_labels,
    }
}

/// Compile the runtime Hub collaboration guide from `EffectiveAssembly` (supports both `preset` and `custom`).
pub fn build_assembly_hub_guide(eff: &EffectiveAssembly) -> String {
    if !eff.enabled {
        return build_assembly_exit_notice();
    }
    let title = if eff.assembly.mode == "custom" {
        format!("自由装配模式（{} 个专精）", eff.specialists.len())
    } else if !eff.preset_name.is_empty() {
        eff.preset_name.clone()
    } else {
        "AI 编排器中枢".into()
    };

    let mut lines = vec![
        format!("# AI 编排器中枢模式 · {title}"),
        "你当前担任「中枢编排模型」，已挂载 MCP 服务 `dev_epoch`（包含 `list_specialists`、`delegate_task`、`wait_delegation`、`wait_delegations` 与 `update_acceptance_checklist` 工具；调用时请直接使用 `dev_epoch` 服务名）。".into(),
    ];
    if !eff.allow_write {
        lines.push("1. **严格只读边界**：当前禁止写入类委派，请仅调度只读专精收集证据。".into());
    } else if eff.delegation_mode == "hybrid" {
        lines.push("1. **自由混合协作模式**：你可以直接处理分析、简单修改与问答；遇到适合专业模型完成的子任务（如重型编码、专项调研、代码审查、外部 MCP 查询）时，随时调用 `delegate_task` 委派给下方已装配专精。".into());
    } else {
        lines.push("1. **严格分工**：中枢专注需求澄清、方案拆解、派单与验收，编码任务通过 `delegate_task` 委派给下方已装配专精模型。".into());
    }
    lines.push("2. **先立验收清单**：较复杂需求开工前调用 `update_acceptance_checklist` 写 3–6 条可验证验收项，推进过程中实时更新状态。".into());
    lines.push("3. **真并行异步派发、批量等待与动态超时**：`delegate_task` 默认快速异步返回 `runId`（约 1.5s），遇到多个互不依赖的只读查询或独立 Worktree 写任务时，请连续派发全部 `delegate_task`，然后统一调用 `wait_delegations(runIds=[...])` 并发等待（单任务可调 `wait_delegation(runId)`），切勿重复派单；可按复杂度传 `timeoutSec`（60–3600s，留空自动估算且活跃推进自动顺延）。".into());
    if eff.require_review_step {
        lines.push("4. **编码后强制独立审查**：编码专精完成后必须派发审查专精复核，发现 P0/P1 风险立即返工闭环。".into());
    }
    if !eff.hub_system_prompt.is_empty() {
        lines.push(String::new());
        lines.push("## 编排器附加指令".into());
        lines.push(eff.hub_system_prompt.clone());
    }

    lines.push(String::new());
    if eff.specialists.is_empty() {
        lines.push("（当前尚未装配可用专精；你可以直接完成任务，或提醒用户在顶栏「会话装配台」勾选专精。）".into());
    } else {
        lines.push(format!("## 当前已装配专精清单（共 {} 个 · 仅可委派以下专精）", eff.specialists.len()));
        for s in &eff.specialists {
            let cap = if s.capability == "write" { "编码可写" } else { "只读" };
            let model_tag = if s.model.is_empty() { "default" } else { s.model.as_str() };
            let eff_tag = if s.reasoning_effort.is_empty() {
                String::new()
            } else {
                format!(" · 思考:{}", s.reasoning_effort)
            };
            let detail = if !s.when_to_use.is_empty() {
                format!("：{}", s.when_to_use)
            } else if !s.description.is_empty() {
                format!("：{}", s.description)
            } else {
                String::new()
            };
            lines.push(format!(
                "- **{}** → `{}` **{}**（{cap} · {}/{model_tag}{eff_tag}）{detail}",
                s.route_label, s.agent_id, s.agent_name, s.engine
            ));
            if !s.when_not_to_use.is_empty() {
                lines.push(format!("  - 禁止场景：{}", s.when_not_to_use));
            }
        }
    }
    if !eff.mcp_server_labels.is_empty() {
        let mcps = eff
            .mcp_server_labels
            .iter()
            .map(|m| format!("`{m}`"))
            .collect::<Vec<_>>()
            .join("、");
        lines.push(String::new());
        lines.push("## 当前已直挂外部 MCP 服务".into());
        lines.push(format!(
            "本会话已额外挂载：{mcps}。若底层为懒加载（lazy MCP），使用前请先读取对应 MCP 工具定义/schema 再调用，切勿误判为未接入。"
        ));
    }
    lines.join("\n")
}

pub fn build_assembly_exit_notice() -> String {
    [
        "# 会话模式切换 · 单模型直做模式",
        "用户已在当前对话中卸载全部专精委派并关闭编排模式。",
        "1. 你现在直接作为主模型独立协作：若当前引擎支持文件读写与命令执行，可直接自行修改代码并跑验证，无需再遵守先前的「严格分工禁止自己改代码」约束。",
        "2. 请勿再调用 `delegate_task` 或 `wait_delegation`。",
    ]
    .join("\n")
}

/// Compact, high-priority per-turn anchor designed to survive long-context compaction
/// on Antigravity (ACP resource) and Codex CLI (`developer_instructions`).
pub fn build_assembly_compact_anchor(eff: &EffectiveAssembly) -> String {
    let mcp_line = if !eff.mcp_server_labels.is_empty() {
        let mcps = eff
            .mcp_server_labels
            .iter()
            .map(|m| format!("`{m}`"))
            .collect::<Vec<_>>()
            .join("、");
        Some(format!(
            "已挂载外部 MCP（可能为懒加载，请勿误判为未接入；如需使用请先读取对应 MCP schema 并按真实服务名调用）：{mcps}。"
        ))
    } else {
        None
    };

    if !eff.enabled {
        let mut lines = vec![
            "[当前会话模式 · 单模型直做] 本会话未开启编排模式（或已卸载全部专精），请勿调用 delegate_task / wait_delegation，直接基于当前上下文独立完成任务。".to_string()
        ];
        if let Some(m) = mcp_line {
            lines.push(m);
        }
        return lines.join("\n");
    }
    let policy_str = if !eff.allow_write {
        "严格只读（禁止写入类委派，仅调用只读专精取证）"
    } else if eff.delegation_mode == "hybrid" {
        "混合直做（可直接处理问答与轻量修改；专业/重型子任务调用 dev_epoch.delegate_task）"
    } else {
        "严格委派（中枢负责拆解/派单/验收，不直接改业务代码，编码任务必须调用 dev_epoch.delegate_task）"
    };
    let review_str = if eff.require_review_step {
        "；编码完成后必须派发审查专精复核"
    } else {
        ""
    };
    let mut lines = vec![format!(
        "[当前会话装配 · 必须遵守] 模式：{policy_str}{review_str}。"
    )];
    if eff.specialists.is_empty() {
        lines.push("已装配专精：无（可直接作答或提示用户在顶栏装配台挂载专精）。".into());
    } else {
        let roster: Vec<String> = eff
            .specialists
            .iter()
            .map(|s| {
                let cap = if s.capability == "write" { "可写" } else { "只读" };
                format!("`{}`={}({}/{})", s.agent_id, s.agent_name, cap, s.engine)
            })
            .collect();
        lines.push(format!(
            "已装配专精（仅限以下 agentId，需完整分工细则可调 list_specialists）：{}。",
            roster.join("；")
        ));
    }
    if let Some(m) = mcp_line {
        lines.push(m);
    }
    let extra = eff.hub_system_prompt.trim();
    if !extra.is_empty() {
        let compact_extra: String = extra.split_whitespace().collect::<Vec<_>>().join(" ");
        let clipped: String = compact_extra.chars().take(240).collect();
        lines.push(format!("附加指令：{clipped}"));
    }
    lines.join("\n")
}

/// Convert a session's effective assembly into a global orchestrator preset input payload.
pub fn assembly_to_orchestrator_input(
    eff: &EffectiveAssembly,
    name: &str,
    description: &str,
    hub_engine: &str,
    hub_provider_id: &str,
    hub_model: &str,
    hub_reasoning: &str,
) -> Value {
    let routes: Vec<Value> = eff
        .specialists
        .iter()
        .enumerate()
        .map(|(i, s)| {
            json!({
                "id": format!("route-{}", i + 1),
                "targetAgentId": s.agent_id,
                "label": s.route_label,
                "enabled": true,
                "priority": s.priority,
                "executionMode": s.execution_mode,
                "whenToUse": s.when_to_use,
                "whenNotToUse": s.when_not_to_use,
                "triggerKeywords": [],
                "override": {
                    "model": s.model,
                    "reasoningEffort": s.reasoning_effort,
                    "timeoutSec": s.timeout_sec
                }
            })
        })
        .collect();

    json!({
        "name": name.trim(),
        "description": if description.trim().is_empty() {
            format!("由对话装配台沉淀（{} 个专精）", eff.specialists.len())
        } else {
            description.trim().to_string()
        },
        "taskType": if eff.allow_write { "feature" } else { "research" },
        "intensity": "standard",
        "hubEngine": hub_engine,
        "hubProviderId": hub_provider_id,
        "hubModel": hub_model,
        "hubReasoningEffort": hub_reasoning,
        "hubSystemPrompt": eff.hub_system_prompt,
        "policy": {
            "delegationMode": eff.delegation_mode,
            "allowWrite": eff.allow_write,
            "requireReviewStep": eff.require_review_step,
            "maxConcurrentReadonly": 4,
            "defaultTimeoutSec": eff.default_timeout_sec,
            "summaryMaxChars": eff.summary_max_chars,
            "sessionReuseDefault": "reuse"
        },
        "routes": routes
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_store() -> Value {
        json!({
            "agents": {
                "coder": { "id": "coder", "name": "编码专精", "engine": "codex", "capability": "write", "model": "gpt-6.3", "reasoningEffort": "medium", "timeoutSec": 360 },
                "researcher": { "id": "researcher", "name": "调研专精", "engine": "openai", "capability": "readonly", "model": "deepseek-chat", "timeoutSec": 180 },
                "reviewer": { "id": "reviewer", "name": "审查专精", "engine": "agy", "capability": "readonly", "model": "gemini-4-neon", "reasoningEffort": "medium", "timeoutSec": 240 }
            },
            "orchestrators": {
                "orch-dev": {
                    "id": "orch-dev",
                    "name": "标准研发",
                    "policy": { "allowWrite": true, "delegationMode": "strict-delegate", "defaultTimeoutSec": 240 },
                    "routes": [
                        { "targetAgentId": "coder", "label": "代码实现", "enabled": true, "override": { "reasoningEffort": "high" } },
                        { "targetAgentId": "reviewer", "label": "独立审查", "enabled": true }
                    ]
                }
            },
            "sessions": {}
        })
    }

    #[test]
    fn custom_assembly_allows_plug_and_play_specialists_with_overrides() {
        let mut store = sample_store();
        let asm = normalize_assembly_input(
            &json!({
                "mode": "custom",
                "specialistIds": ["coder", "researcher"],
                "overrides": {
                    "coder": { "model": "gpt-6.3-astra", "reasoningEffort": "xhigh", "timeoutSec": 900 }
                }
            }),
            None,
        );
        store["sessions"]["agy:local:s1"] = json!({ "assembly": asm });
        let eff = resolve_effective_assembly(&store, "agy:local:s1");
        assert!(eff.enabled);
        assert_eq!(eff.delegation_mode, "hybrid");
        assert_eq!(eff.specialists.len(), 2);
        assert!(eff.allowed_ids.contains("coder"));
        assert!(!eff.allowed_ids.contains("reviewer"));
        let coder = eff.specialists.iter().find(|s| s.agent_id == "coder").unwrap();
        assert_eq!(coder.model, "gpt-6.3-astra");
        assert_eq!(coder.reasoning_effort, "xhigh");
        assert_eq!(coder.timeout_sec, 900);
        assert!(build_assembly_hub_guide(&eff).contains("自由装配模式"));
    }

    #[test]
    fn preset_assembly_supports_muting_adding_and_turning_off() {
        let mut store = sample_store();
        let asm = normalize_assembly_input(
            &json!({
                "mode": "preset",
                "presetId": "orch-dev",
                "disabledSpecialistIds": ["reviewer"],
                "specialistIds": ["researcher"]
            }),
            None,
        );
        store["sessions"]["agy:local:s2"] = json!({ "assembly": asm });
        let eff = resolve_effective_assembly(&store, "agy:local:s2");
        assert!(eff.enabled);
        assert_eq!(eff.delegation_mode, "strict-delegate");
        assert!(eff.allowed_ids.contains("coder"));
        assert!(eff.allowed_ids.contains("researcher"));
        assert!(!eff.allowed_ids.contains("reviewer"));

        let off = normalize_assembly_input(&json!({ "mode": "off" }), Some(&eff.assembly));
        assert_eq!(off.revision, 2);
        store["sessions"]["agy:local:s2"]["assembly"] = json!(off);
        let eff_off = resolve_effective_assembly(&store, "agy:local:s2");
        assert!(!eff_off.enabled);
        assert!(eff_off.specialists.is_empty());
        assert!(build_assembly_hub_guide(&eff_off).contains("单模型直做模式"));

        // Verify compaction-proof compact anchors stay concise and accurate
        let anchor_on = build_assembly_compact_anchor(&eff);
        assert!(anchor_on.contains("coder"));
        assert!(anchor_on.contains("researcher"));
        assert!(!anchor_on.contains("reviewer"));
        assert!(anchor_on.contains("严格委派"));
        assert!(anchor_on.chars().count() < 500);
        let anchor_off = build_assembly_compact_anchor(&eff_off);
        assert!(anchor_off.contains("单模型直做"));
        assert!(anchor_off.contains("请勿调用 delegate_task"));
    }

    #[test]
    fn mcp_server_ids_persist_in_solo_mode_and_filter_disabled() {
        let mut store = sample_store();
        store["mcpServers"] = json!({
            "sls": { "id": "sls", "name": "alibabacloud-sls", "enabled": true, "transport": "stdio", "command": "npx" },
            "dba": { "id": "dba", "name": "aliyun-dms-prod-readonly", "enabled": true, "transport": "stdio", "command": "npx" },
            "old": { "id": "old", "name": "已停用", "enabled": false, "transport": "stdio", "command": "npx" }
        });
        let asm = normalize_assembly_input(
            &json!({
                "mode": "off",
                "mcpServerIds": ["sls", "old", "missing", "sls"]
            }),
            None,
        );
        assert_eq!(asm.mode, "off");
        assert_eq!(asm.mcp_server_ids, vec!["sls", "old", "missing"]);
        store["sessions"]["agy:local:solo"] = json!({ "assembly": asm });
        let eff = resolve_effective_assembly(&store, "agy:local:solo");
        assert!(!eff.enabled);
        assert_eq!(eff.mcp_server_ids, vec!["sls"]);
        assert_eq!(eff.mcp_server_labels, vec!["alibabacloud_sls"]);
        let solo_anchor = build_assembly_compact_anchor(&eff);
        assert!(solo_anchor.contains("`alibabacloud_sls`"));
        assert!(solo_anchor.contains("懒加载"));

        // Switching to preset without specifying mcpServerIds preserves existing MCPs
        let preset_asm = normalize_assembly_input(
            &json!({ "mode": "preset", "presetId": "orch-dev" }),
            Some(&eff.assembly),
        );
        assert_eq!(preset_asm.mcp_server_ids, vec!["sls", "old", "missing"]);

        // Switching back to off with explicit replacement updates MCPs cleanly
        let back_off = normalize_assembly_input(
            &json!({ "mode": "off", "mcpServerIds": ["dba"] }),
            Some(&preset_asm),
        );
        assert_eq!(back_off.mcp_server_ids, vec!["dba"]);
    }
}
