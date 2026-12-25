use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

pub fn provider_templates() -> Value {
    json!([
        {
            "key": "deepseek-official",
            "name": "DeepSeek 官方",
            "apiFormat": "openai",
            "baseUrl": "https://api.deepseek.com/v1",
            "defaultModel": "deepseek-chat",
            "models": ["deepseek-chat", "deepseek-reasoner"],
            "note": "官方 OpenAI 兼容端点，支持 deepseek-chat 与 deepseek-reasoner（思考链 + 工具调用）"
        },
        {
            "key": "anyrouter-claude",
            "name": "AnyRouter 中转 (Claude)",
            "apiFormat": "anthropic",
            "baseUrl": "https://anyrouter.top",
            "defaultModel": "claude-sonnet-4-20250514",
            "models": ["claude-sonnet-4-20250514", "claude-opus-4-20250514", "claude-3-7-sonnet-20250219"],
            "note": "AnyRouter / Claude Code 中转站（Anthropic Messages 协议，填根域名即可自动拼接 /v1/messages）"
        },
        {
            "key": "openai-responses",
            "name": "OpenAI Responses (GPT-5 / o3)",
            "apiFormat": "openai-responses",
            "baseUrl": "https://api.openai.com/v1",
            "defaultModel": "gpt-5",
            "models": ["gpt-5", "gpt-5-mini", "o3", "o4-mini"],
            "note": "官方 / 兼容 Responses API（/v1/responses），支持推理摘要、工具调用与 reasoning_tokens"
        },
        {
            "key": "custom-openai",
            "name": "通用中转站 (OpenAI)",
            "apiFormat": "openai",
            "baseUrl": "https://anyrouter.top/v1",
            "defaultModel": "gpt-4.1",
            "models": ["gpt-4.1", "gpt-4o-mini", "claude-sonnet-4-20250514"],
            "note": "适配 AnyRouter / OneAPI / NewAPI / OpenRouter 等任意 OpenAI Chat Completions 中转站"
        },
        {
            "key": "ollama-local",
            "name": "本地 Ollama (DeepSeek)",
            "apiFormat": "openai",
            "baseUrl": "http://127.0.0.1:11434/v1",
            "defaultModel": "deepseek-r1:latest",
            "models": ["deepseek-r1:latest", "deepseek-coder-v2:latest", "qwen2.5-coder:latest"],
            "note": "无需 API Key，直连本机 Ollama OpenAI 兼容端口"
        },
        {
            "key": "lmstudio-local",
            "name": "本地 LM Studio",
            "apiFormat": "openai",
            "baseUrl": "http://127.0.0.1:1234/v1",
            "defaultModel": "local-model",
            "models": ["local-model"],
            "note": "直连本机 LM Studio Local Server"
        }
    ])
}

pub fn builtin_specialist_presets() -> Value {
    json!([
        {
            "presetKey": "spec-mcp-researcher",
            "name": "MCP 资料调研专精",
            "description": "只读调用外部 MCP 工具与检索工作区代码，将零散资料压缩为高信噪比结构化结论汇报给中枢",
            "engine": "openai",
            "model": "deepseek-chat",
            "capability": "readonly",
            "allowWorkspaceRead": true,
            "outputSchemaMode": "structured",
            "timeoutSec": 180,
            "systemPrompt": "你是「资料调研与信息整理专精模型」，向中枢编排器汇报。\n1. 严格只读边界：只负责检索外部 MCP、文档与代码，严禁修改本地文件。\n2. 输出高信噪比：直接给出关键事实、文件路径/行号证据与核心结论。"
        },
        {
            "presetKey": "spec-codex-coder",
            "name": "重型编码专精 (Codex)",
            "description": "基于 Codex workspace-write 沙箱完成具体代码实现、重构与单测验证，返回清晰改动清单",
            "engine": "codex",
            "model": "",
            "capability": "write",
            "allowWorkspaceRead": true,
            "outputSchemaMode": "structured",
            "timeoutSec": 360,
            "systemPrompt": "你是「重型编码执行专精模型」，接收中枢委派的明确开发任务。\n1. 围绕任务简报实施最小、干净的改动。\n2. 改动后在工作区运行构建或测试验证并汇报结果。"
        },
        {
            "presetKey": "spec-codex-reviewer",
            "name": "独立代码审查专精",
            "description": "以独立只读视角审阅变更 Diff、边界条件、并发安全与潜在回归风险，按 P0/P1/P2 分级汇报",
            "engine": "codex",
            "model": "",
            "capability": "readonly",
            "allowWorkspaceRead": true,
            "outputSchemaMode": "structured",
            "timeoutSec": 240,
            "systemPrompt": "你是「独立代码审查专精模型」，处于只读沙箱，不修改文件。\n按 P0（阻断）/ P1（隐患）/ P2（建议）分级列出具体文件路径、行号与最小修复建议。"
        },
        {
            "presetKey": "spec-gemini-architect",
            "name": "长上下文架构专精 (Gemini)",
            "description": "依托 Antigravity 长上下文优势梳理跨模块调用链、设计方案对比与迁移风险评估",
            "engine": "agy",
            "model": "",
            "capability": "readonly",
            "allowWorkspaceRead": true,
            "outputSchemaMode": "structured",
            "timeoutSec": 240,
            "systemPrompt": "你是「长上下文架构分析专精模型」，专注全局视角分析，不直接改动生产代码。"
        }
    ])
}

pub fn builtin_orchestrator_presets() -> Value {
    json!([
        {
            "presetKey": "orch-light-quickfix",
            "name": "轻量速修",
            "description": "适用于小改动、Bug 快速定位与日常问答；允许中枢直接处理极小调整",
            "taskType": "quick-fix",
            "intensity": "light",
            "isDefault": false,
            "hubEngine": "agy",
            "hubModel": "",
            "hubReasoningEffort": "low",
            "hubSystemPrompt": "",
            "policy": { "delegationMode": "hybrid", "allowWrite": true, "requireReviewStep": false, "maxConcurrentReadonly": 2, "defaultTimeoutSec": 180, "summaryMaxChars": 2000, "sessionReuseDefault": "reuse" },
            "routes": []
        },
        {
            "presetKey": "orch-standard-dev",
            "name": "标准研发",
            "description": "适用于常规功能开发、接口迭代与缺陷修复；严格分工、编码串行互斥",
            "taskType": "feature",
            "intensity": "standard",
            "isDefault": true,
            "hubEngine": "agy",
            "hubModel": "",
            "hubReasoningEffort": "medium",
            "hubSystemPrompt": "",
            "policy": { "delegationMode": "strict-delegate", "allowWrite": true, "requireReviewStep": false, "maxConcurrentReadonly": 4, "defaultTimeoutSec": 240, "summaryMaxChars": 3500, "sessionReuseDefault": "reuse" },
            "routes": []
        },
        {
            "presetKey": "orch-heavy-deep",
            "name": "深度攻坚",
            "description": "适用于复杂架构演进、跨仓重构与疑难排障；编码后强制独立审查闭环",
            "taskType": "feature",
            "intensity": "heavy",
            "isDefault": false,
            "hubEngine": "agy",
            "hubModel": "",
            "hubReasoningEffort": "high",
            "hubSystemPrompt": "涉及关键路径或跨仓库改动时，先并行调研，再分阶段派单编码，并在编码完成后走独立审查路由验收。",
            "policy": { "delegationMode": "strict-delegate", "allowWrite": true, "requireReviewStep": true, "maxConcurrentReadonly": 4, "defaultTimeoutSec": 420, "summaryMaxChars": 6000, "sessionReuseDefault": "reuse" },
            "routes": []
        },
        {
            "presetKey": "orch-readonly-ops",
            "name": "只读调研与巡检",
            "description": "适用于代码梳理、数据库/日志/线上只读巡检；硬禁止任何写入类委派",
            "taskType": "research",
            "intensity": "standard",
            "isDefault": false,
            "hubEngine": "agy",
            "hubModel": "",
            "hubReasoningEffort": "medium",
            "hubSystemPrompt": "当前为严格只读编排模式：所有结论必须给出文件路径、行号或工具原始证据。",
            "policy": { "delegationMode": "strict-delegate", "allowWrite": false, "requireReviewStep": false, "maxConcurrentReadonly": 6, "defaultTimeoutSec": 240, "summaryMaxChars": 4500, "sessionReuseDefault": "reuse" },
            "routes": []
        }
    ])
}

pub fn intensity_meta() -> Value {
    json!({
        "light": { "label": "轻量速修", "short": "轻量", "cls": "int-light", "desc": "快响应、低开销，适合小改动、快速定位与简单问答" },
        "standard": { "label": "标准研发", "short": "标准", "cls": "int-standard", "desc": "均衡质量与速度，适合日常功能开发与迭代任务" },
        "heavy": { "label": "深度攻坚", "short": "深度", "cls": "int-heavy", "desc": "高推理强度与严格复审闭环，适合复杂架构与跨仓重构" }
    })
}

pub fn task_meta() -> Value {
    json!({
        "general": { "label": "通用协作", "short": "通用" },
        "quick-fix": { "label": "速修 / Bug", "short": "速修" },
        "feature": { "label": "功能开发", "short": "研发" },
        "research": { "label": "只读调研", "short": "调研" },
        "review": { "label": "架构与审查", "short": "审查" },
        "ops": { "label": "运维 / 巡检", "short": "运维" }
    })
}

fn rand_hex8() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:08x}", ((nanos ^ (std::process::id() as u128)) & 0xffff_ffff) as u32)
}

fn now_ts() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    secs.to_string()
}

pub fn normalize_agent_input(input: &Value, existing: Option<&Value>) -> Result<Value, String> {
    let get_str = |k: &str| -> String {
        input
            .get(k)
            .and_then(|v| v.as_str())
            .or_else(|| existing.and_then(|e| e.get(k)).and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let name = get_str("name");
    if name.is_empty() || name.chars().count() > 80 {
        return Err("专精角色名称须为 1–80 个字符".into());
    }
    let engine = match get_str("engine").as_str() {
        "agy" => "agy",
        "codex" => "codex",
        _ => "openai",
    };
    let capability = match get_str("capability").as_str() {
        "write" => "write",
        _ => "readonly",
    };
    let id = existing
        .and_then(|e| e.get("id"))
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            let i = get_str("id");
            if i.is_empty() { None } else { Some(i) }
        })
        .unwrap_or_else(|| format!("agent-{}", rand_hex8()));

    let mcp_server_ids: Vec<String> = input
        .get("mcpServerIds")
        .or_else(|| existing.and_then(|e| e.get("mcpServerIds")))
        .and_then(|v| v.as_array())
        .map(|a| {
            let mut seen = HashSet::new();
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .filter(|s| !s.is_empty() && seen.insert(s.clone()))
                .collect()
        })
        .unwrap_or_default();

    let timeout_sec = input
        .get("timeoutSec")
        .or_else(|| existing.and_then(|e| e.get("timeoutSec")))
        .and_then(|v| v.as_u64())
        .unwrap_or(240)
        .clamp(30, 1200);

    let now = now_ts();
    Ok(json!({
        "id": id,
        "name": name,
        "description": get_str("description"),
        "engine": engine,
        "providerId": get_str("providerId"),
        "model": get_str("model"),
        "reasoningEffort": get_str("reasoningEffort").to_lowercase(),
        "capability": capability,
        "allowWorkspaceRead": input.get("allowWorkspaceRead").and_then(|v| v.as_bool()).or_else(|| existing.and_then(|e| e.get("allowWorkspaceRead")).and_then(|v| v.as_bool())).unwrap_or(true),
        "useWorktree": input.get("useWorktree").and_then(|v| v.as_bool()).or_else(|| existing.and_then(|e| e.get("useWorktree")).and_then(|v| v.as_bool())).unwrap_or(false),
        "sessionMode": match get_str("sessionMode").as_str() { "ephemeral" => "ephemeral", _ => "reuse" },
        "mcpServerIds": mcp_server_ids,
        "systemPrompt": get_str("systemPrompt"),
        "outputSchemaMode": match get_str("outputSchemaMode").as_str() { "freeform" => "freeform", _ => "structured" },
        "timeoutSec": timeout_sec,
        "pinned": input.get("pinned").and_then(|v| v.as_bool()).or_else(|| existing.and_then(|e| e.get("pinned")).and_then(|v| v.as_bool())).unwrap_or(false),
        "createdAt": existing.and_then(|e| e.get("createdAt")).cloned().unwrap_or_else(|| json!(now)),
        "updatedAt": now,
    }))
}

pub fn normalize_orchestrator_input(
    input: &Value,
    existing: Option<&Value>,
) -> Result<Value, String> {
    let get_str = |k: &str| -> String {
        input
            .get(k)
            .and_then(|v| v.as_str())
            .or_else(|| existing.and_then(|e| e.get(k)).and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let name = get_str("name");
    if name.is_empty() || name.chars().count() > 80 {
        return Err("编排器名称须为 1–80 个字符".into());
    }
    let id = existing
        .and_then(|e| e.get("id"))
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            let i = get_str("id");
            if i.is_empty() { None } else { Some(i) }
        })
        .unwrap_or_else(|| format!("orch-{}", rand_hex8()));

    let intensity = match get_str("intensity").as_str() {
        "light" => "light",
        "heavy" => "heavy",
        _ => "standard",
    };
    let task_type = match get_str("taskType").as_str() {
        t @ ("general" | "quick-fix" | "feature" | "research" | "review" | "ops") => t.to_string(),
        _ => "general".into(),
    };
    let policy = input
        .get("policy")
        .or_else(|| existing.and_then(|e| e.get("policy")))
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "delegationMode": "strict-delegate",
                "allowWrite": true,
                "requireReviewStep": false,
                "maxConcurrentReadonly": 4,
                "defaultTimeoutSec": 240,
                "summaryMaxChars": 3500,
                "sessionReuseDefault": "reuse"
            })
        });
    let routes = input
        .get("routes")
        .or_else(|| existing.and_then(|e| e.get("routes")))
        .cloned()
        .unwrap_or_else(|| json!([]));
    let layout = input
        .get("layout")
        .or_else(|| existing.and_then(|e| e.get("layout")))
        .cloned()
        .unwrap_or_else(|| json!({ "hub": { "x": 0, "y": 0 }, "nodes": {}, "detachedAgentIds": [] }));

    let now = now_ts();
    Ok(json!({
        "id": id,
        "name": name,
        "description": get_str("description"),
        "taskType": task_type,
        "intensity": intensity,
        "isDefault": input.get("isDefault").and_then(|v| v.as_bool()).or_else(|| existing.and_then(|e| e.get("isDefault")).and_then(|v| v.as_bool())).unwrap_or(false),
        "pinned": input.get("pinned").and_then(|v| v.as_bool()).or_else(|| existing.and_then(|e| e.get("pinned")).and_then(|v| v.as_bool())).unwrap_or(false),
        "hubEngine": match get_str("hubEngine").as_str() { "openai" => "openai", "codex" => "codex", _ => "agy" },
        "hubProviderId": get_str("hubProviderId"),
        "hubModel": get_str("hubModel"),
        "hubReasoningEffort": get_str("hubReasoningEffort").to_lowercase(),
        "hubSystemPrompt": get_str("hubSystemPrompt"),
        "policy": policy,
        "routes": routes,
        "layout": layout,
        "createdAt": existing.and_then(|e| e.get("createdAt")).cloned().unwrap_or_else(|| json!(now)),
        "updatedAt": now,
    }))
}

pub fn build_orchestrator_hub_guide(
    orchestrator: Option<&Value>,
    agents_by_id: &HashMap<String, Value>,
) -> String {
    let name = orchestrator
        .and_then(|o| o.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("默认编排器");
    let allow_write = orchestrator
        .and_then(|o| o.get("policy"))
        .and_then(|p| p.get("allowWrite"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let delegation_mode = orchestrator
        .and_then(|o| o.get("policy"))
        .and_then(|p| p.get("delegationMode"))
        .and_then(|v| v.as_str())
        .unwrap_or("strict-delegate");

    let mut lines = vec![
        format!("# AI 编排器中枢模式 · {name}"),
        "你当前担任「中枢编排模型」，已挂载 MCP 服务 `dev_epoch`（包含 `list_specialists`、`delegate_task`、`wait_delegation` 与 `update_acceptance_checklist` 工具；调用时请直接使用 `dev_epoch` 服务名）。".into(),
    ];
    if !allow_write {
        lines.push("1. **严格只读边界**：当前编排器禁止写入类委派，请仅调度只读专精收集证据。".into());
    } else if delegation_mode == "hybrid" {
        lines.push("1. **混合轻量模式**：微小修改可直接完成，多文件或需沙箱验证任务请调用 `delegate_task`。".into());
    } else {
        lines.push("1. **严格分工**：中枢专注需求澄清、方案拆解、派单与验收，编码任务通过 `delegate_task` 委派给专精模型。".into());
    }
    lines.push("2. **先立验收清单**：开工前先调用 `update_acceptance_checklist` 写 3–6 条可验证的验收项（功能点 + 构建/单测命令），推进过程中实时更新状态（`in_progress` / `passed` / `failed`）。".into());
    lines.push("3. **长任务分段等待、动态超时与并行隔离**：派发 `delegate_task` 时可按任务强度与专精能力传入 `timeoutSec`（60–3600s，如简单核查 180–300s、多文件编码 600–900s、跨模块重构+编译单测 900–1500s；留空则系统自动估算，且专精持续活跃推进时会自动顺延）。若返回 `running` / `already_running`，立即调用 `wait_delegation(runId)` 继续等待，切勿重复派单；多个互不冲突的编码任务可传 `useWorktree: true` 真并行执行。".into());
    if allow_write {
        lines.push("4. **自动验证与自愈闭环**：编码专精完成后，自动验证构建/单测（或委派只读审查专精复核）。若失败则将报错交回编码专精修复重试（最多 2 轮）；全部通过或确实无法自行解决/存在需求歧义时，才向用户交付最终验收摘要或提问拍板。".into());
    }

    if let Some(extra) = orchestrator
        .and_then(|o| o.get("hubSystemPrompt"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
    {
        lines.push(String::new());
        lines.push("## 编排器附加指令".into());
        lines.push(extra.trim().into());
    }

    let routes = orchestrator
        .and_then(|o| o.get("routes"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if !routes.is_empty() {
        lines.push(String::new());
        lines.push("## 已连接调度路由".into());
        for r in routes {
            if r.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
                continue;
            }
            let Some(aid) = r.get("targetAgentId").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(agent) = agents_by_id.get(aid) else {
                continue;
            };
            let aname = agent.get("name").and_then(|v| v.as_str()).unwrap_or(aid);
            let rlabel = r.get("label").and_then(|v| v.as_str()).unwrap_or(aname);
            let cap = if agent.get("capability").and_then(|v| v.as_str()) == Some("write") {
                "编码可写"
            } else {
                "只读"
            };
            let eng = agent.get("engine").and_then(|v| v.as_str()).unwrap_or("openai");
            let when = r.get("whenToUse").and_then(|v| v.as_str()).unwrap_or("");
            lines.push(format!("- **{rlabel}** → `{aid}` **{aname}**（{cap} · {eng}）{}", if when.is_empty() { String::new() } else { format!("：{when}") }));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_all_three_hub_engines() {
        let codex = normalize_orchestrator_input(
            &json!({ "name": "Codex Hub", "hubEngine": "codex", "hubModel": "gpt-5" }),
            None,
        )
        .unwrap();
        assert_eq!(codex["hubEngine"], "codex");
        assert_eq!(codex["hubModel"], "gpt-5");

        let oai = normalize_orchestrator_input(
            &json!({ "name": "OAI Hub", "hubEngine": "openai", "hubProviderId": "p1" }),
            None,
        )
        .unwrap();
        assert_eq!(oai["hubEngine"], "openai");

        let agy = normalize_orchestrator_input(
            &json!({ "name": "Agy Hub", "hubEngine": "unknown" }),
            None,
        )
        .unwrap();
        assert_eq!(agy["hubEngine"], "agy");
    }
}
