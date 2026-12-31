use std::time::Duration;

use serde_json::{json, Value};

use crate::{BoxFuture, McpHandler};

pub struct WorkbenchMcpServer {
    bridge_url: String,
    bridge_token: String,
    session_tag: String,
    mode: String, // "readonly" | "auto"
    http: reqwest::Client,
}

impl WorkbenchMcpServer {
    pub fn from_env() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .expect("reqwest client");
        let mode = match std::env::var("DEV_EPOCH_WB_MODE")
            .unwrap_or_else(|_| "auto".into())
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "readonly" | "read-only" | "read_only" => "readonly".into(),
            _ => "auto".into(),
        };
        Self {
            bridge_url: std::env::var("DEV_EPOCH_BRIDGE_URL").unwrap_or_default(),
            bridge_token: std::env::var("DEV_EPOCH_BRIDGE_TOKEN").unwrap_or_default(),
            session_tag: std::env::var("DEV_EPOCH_SESSION_TAG").unwrap_or_default(),
            mode,
            http,
        }
    }

    fn is_readonly(&self) -> bool {
        self.mode == "readonly"
    }

    async fn post_bridge(&self, path: &str, mut body: Value) -> Result<Value, String> {
        if self.bridge_url.is_empty() || self.bridge_token.is_empty() {
            return Err("未配置本地桥接地址 DEV_EPOCH_BRIDGE_URL".into());
        }
        if let Some(obj) = body.as_object_mut() {
            if !self.session_tag.is_empty() && !obj.contains_key("sessionTag") {
                obj.insert("sessionTag".into(), json!(self.session_tag));
            }
        }
        let url = format!("{}{path}", self.bridge_url.trim_end_matches('/'));
        let resp = self
            .http
            .post(url)
            .header("content-type", "application/json")
            .header("x-epoch-token", &self.bridge_token)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("工作台桥接请求失败: {e}"))?;
        let status = resp.status();
        let val: Value = resp
            .json()
            .await
            .map_err(|e| format!("解析工作台桥接响应失败: {e}"))?;
        if !status.is_success() {
            let msg = val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("工作台 MCP 调用失败");
            return Err(msg.to_string());
        }
        Ok(val)
    }
}

impl McpHandler for WorkbenchMcpServer {
    fn server_info(&self) -> Value {
        json!({
            "name": "dev-epoch-workbench-admin",
            "title": "Dev Epoch 工作台自管理 MCP",
            "version": "1.0.0"
        })
    }

    fn list_tools(&self) -> Vec<Value> {
        let mut tools = vec![
            // === R: Read-only tools (available in both `readonly` and `auto`) ===
            json!({
                "name": "wb_list_sessions",
                "description": "检索工作台里的对话列表（支持按项目、分类、标签、看板状态、关键词过滤及分页），返回标题、摘要、标签、分类、所属项目、装配模式等元数据。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "project": { "type": "string", "description": "项目路径关键字筛选" },
                        "category": { "type": "string", "description": "分类 ID，传 uncategorized 可筛选未分类" },
                        "tag": { "type": "string", "description": "自由标签精确筛选" },
                        "boardStatus": { "type": "string", "enum": ["auto", "inbox", "review", "done"] },
                        "query": { "type": "string", "description": "搜索标题、摘要或标签" },
                        "includeArchived": { "type": "boolean" },
                        "includeSpecialists": { "type": "boolean" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "offset": { "type": "integer", "minimum": 0 }
                    }
                }
            }),
            json!({
                "name": "wb_get_session_overview",
                "description": "读取单条对话的详情（元信息、偏好、标签、项目绑定、装配配置、以及最近几条消息摘要）。不传 sessionId 时默认查询当前会话。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "sessionId": { "type": "string" },
                        "maxMessages": { "type": "integer", "minimum": 0, "maximum": 20 }
                    }
                }
            }),
            json!({
                "name": "wb_list_projects_and_categories",
                "description": "列出工作台全部项目/迭代、任务状态列、全局与工作区分类表、已有自由标签统计及颜色配置。",
                "inputSchema": { "type": "object", "properties": {} }
            }),
            json!({
                "name": "wb_list_rules",
                "description": "列出工作台里的规则（kind=rule，会同步到 .agents/rules/）与提示词模板（kind=prompt，支持 /slash 快捷调用），可同时查看指定项目的生效列表与 Token 预算。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "kind": { "type": "string", "enum": ["rule", "prompt"] },
                        "project": { "type": "string", "description": "可选：同时返回该项目当前生效的规则与预算" }
                    }
                }
            }),
            json!({
                "name": "wb_list_orchestration",
                "description": "列出已配置的专精角色（agents）、编排器预设（orchestrators）、可用模型供应商与外部 MCP 名称/工具清单（不含任何密钥或环境变量值），以及当前会话装配。",
                "inputSchema": { "type": "object", "properties": {} }
            }),
            json!({
                "name": "wb_list_operations",
                "description": "查看最近的 AI 工作台操作审计记录（均支持通过 wb_undo_operation 一键撤销）。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
                    }
                }
            }),
        ];

        if self.is_readonly() {
            return tools;
        }

        // === W: Reversible write tools (logged to audit trail, one-click undoable) ===
        tools.extend([
            json!({
                "name": "wb_update_session_meta",
                "description": "更新单条对话的标题、自由标签、分类、置顶、归档、看板状态或摘要。操作会写入审计日志，支持一键撤销。不传 sessionId 时默认作用于当前会话。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "sessionId": { "type": "string" },
                        "title": { "type": "string" },
                        "tags": { "type": "array", "items": { "type": "string" } },
                        "tagsMode": { "type": "string", "enum": ["replace", "add", "remove"], "description": "默认 replace；增量打标请传 add" },
                        "categories": { "type": "array", "items": { "type": "string" } },
                        "category": { "type": "string" },
                        "pinned": { "type": "boolean" },
                        "archived": { "type": "boolean" },
                        "boardStatus": { "type": "string", "enum": ["auto", "inbox", "review", "done"] },
                        "summary": { "type": "string", "description": "≤400字对话摘要" }
                    }
                }
            }),
            json!({
                "name": "wb_organize_sessions_batch",
                "description": "批量整理多条对话（打标、分类、归档、改看板状态、移项目、写摘要）。建议先传 dryRun=true 预览计划，再正式执行；整批操作作为一条审计记录支持一键撤销。",
                "inputSchema": {
                    "type": "object",
                    "required": ["actions"],
                    "properties": {
                        "dryRun": { "type": "boolean" },
                        "summary": { "type": "string", "description": "本次批量整理的简短说明" },
                        "actions": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 80,
                            "items": {
                                "type": "object",
                                "required": ["sessionId"],
                                "properties": {
                                    "sessionId": { "type": "string" },
                                    "title": { "type": "string" },
                                    "tags": { "type": "array", "items": { "type": "string" } },
                                    "tagsMode": { "type": "string", "enum": ["replace", "add", "remove"] },
                                    "categories": { "type": "array", "items": { "type": "string" } },
                                    "pinned": { "type": "boolean" },
                                    "archived": { "type": "boolean" },
                                    "boardStatus": { "type": "string", "enum": ["auto", "inbox", "review", "done"] },
                                    "summary": { "type": "string" },
                                    "targetProject": { "type": "string" }
                                }
                            }
                        }
                    }
                }
            }),
            json!({
                "name": "wb_manage_category",
                "description": "管理对话分类（add / rename / recolor / move / remove / reset）。注意：remove 删除分类属于高危操作，会弹出审批确认卡片。",
                "inputSchema": {
                    "type": "object",
                    "required": ["action"],
                    "properties": {
                        "action": { "type": "string", "enum": ["add", "rename", "recolor", "move", "remove", "reset"] },
                        "workspace": { "type": "string", "description": "留空则操作全局分类；传入工作区路径则操作该工作区独立分类" },
                        "id": { "type": "string" },
                        "name": { "type": "string" },
                        "color": { "type": "string", "description": "HEX 颜色，如 #6366f1" },
                        "direction": { "type": "string", "enum": ["up", "down"] }
                    }
                }
            }),
            json!({
                "name": "wb_move_session_project",
                "description": "将对话移动到指定目标项目（原地保留装配与历史，同步更新 Antigravity 规则注入）。",
                "inputSchema": {
                    "type": "object",
                    "required": ["sessionId", "targetProject"],
                    "properties": {
                        "sessionId": { "type": "string" },
                        "targetProject": { "type": "string" },
                        "categories": { "type": "array", "items": { "type": "string" } },
                        "syncCwd": { "type": "boolean" }
                    }
                }
            }),
            json!({
                "name": "wb_bind_session_ledger",
                "description": "将对话绑定到指定项目、迭代、需求任务与标签备注（无损保留已有装配、中继与历史字段）。",
                "inputSchema": {
                    "type": "object",
                    "required": ["sessionId", "project"],
                    "properties": {
                        "sessionId": { "type": "string" },
                        "project": { "type": "string" },
                        "versions": { "type": "array", "items": { "type": "string" } },
                        "tasks": { "type": "array", "items": { "type": "string" } },
                        "labels": { "type": "array", "items": { "type": "string" } },
                        "note": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "wb_upsert_rule",
                "description": "新增或更新一条规则（kind=rule，自动同步到相关项目的 .agents/rules/）或提示词模板（kind=prompt，可配 slashCommand）。",
                "inputSchema": {
                    "type": "object",
                    "required": ["title", "content"],
                    "properties": {
                        "id": { "type": "string", "description": "传入已有 ID 则更新，省略则新建" },
                        "title": { "type": "string" },
                        "kind": { "type": "string", "enum": ["rule", "prompt"] },
                        "trigger": { "type": "string", "enum": ["always", "glob", "auto"] },
                        "glob": { "type": "string" },
                        "description": { "type": "string" },
                        "slashCommand": { "type": "string" },
                        "tags": { "type": "array", "items": { "type": "string" } },
                        "global": { "type": "boolean" },
                        "pinned": { "type": "boolean" },
                        "content": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "wb_set_project_rules",
                "description": "配置某个项目启用的规则 ID 列表、禁用的全局规则以及同步模式（local/shared），并自动同步工作区 .agents/rules/。",
                "inputSchema": {
                    "type": "object",
                    "required": ["project"],
                    "properties": {
                        "project": { "type": "string" },
                        "ruleIds": { "type": "array", "items": { "type": "string" } },
                        "disabledGlobalIds": { "type": "array", "items": { "type": "string" } },
                        "syncMode": { "type": "string", "enum": ["local", "shared"] }
                    }
                }
            }),
            json!({
                "name": "wb_sync_rules",
                "description": "立即将规则同步到指定项目（或全部项目）的 .agents/rules/dev-epoch-*.md。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "project": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "wb_upsert_agent",
                "description": "新增或更新一个专精角色（可指定引擎 agy/codex/openai、providerId、model、只读/写盘 capability、systemPrompt、挂载已配置的 mcpServerIds、timeoutSec）。",
                "inputSchema": {
                    "type": "object",
                    "required": ["name"],
                    "properties": {
                        "id": { "type": "string" },
                        "name": { "type": "string" },
                        "description": { "type": "string" },
                        "engine": { "type": "string", "enum": ["agy", "codex", "openai"] },
                        "providerId": { "type": "string" },
                        "model": { "type": "string" },
                        "reasoningEffort": { "type": "string" },
                        "capability": { "type": "string", "enum": ["readonly", "write"] },
                        "allowWorkspaceRead": { "type": "boolean" },
                        "useWorktree": { "type": "boolean" },
                        "sessionMode": { "type": "string", "enum": ["reuse", "ephemeral"] },
                        "mcpServerIds": { "type": "array", "items": { "type": "string" } },
                        "systemPrompt": { "type": "string" },
                        "timeoutSec": { "type": "integer", "minimum": 30, "maximum": 1200 },
                        "pinned": { "type": "boolean" }
                    }
                }
            }),
            json!({
                "name": "wb_upsert_orchestrator",
                "description": "新增或更新一个编排器预设（名称、任务类型、强度、主脑提示词、策略 policy、专精路由 routes）；未提供 layout 时会自动生成画布节点坐标。",
                "inputSchema": {
                    "type": "object",
                    "required": ["name"],
                    "properties": {
                        "id": { "type": "string" },
                        "name": { "type": "string" },
                        "description": { "type": "string" },
                        "taskType": { "type": "string", "enum": ["general", "quick-fix", "feature", "research", "review", "ops"] },
                        "intensity": { "type": "string", "enum": ["light", "standard", "heavy"] },
                        "isDefault": { "type": "boolean" },
                        "hubEngine": { "type": "string", "enum": ["agy", "codex", "openai"] },
                        "hubProviderId": { "type": "string" },
                        "hubModel": { "type": "string" },
                        "hubReasoningEffort": { "type": "string" },
                        "hubSystemPrompt": { "type": "string" },
                        "policy": { "type": "object" },
                        "routes": { "type": "array", "items": { "type": "object" } },
                        "layout": { "type": "object" }
                    }
                }
            }),
            json!({
                "name": "wb_clone_orchestrator",
                "description": "克隆一个现有编排器预设作为变体。",
                "inputSchema": {
                    "type": "object",
                    "required": ["id"],
                    "properties": {
                        "id": { "type": "string" },
                        "name": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "wb_apply_session_assembly",
                "description": "为指定会话（默认当前会话 self）热插拔装配台配置（off/preset/custom、专精列表、参数覆写、外部 mcpServerIds、workbenchMcpMode 覆盖）。",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "sessionId": { "type": "string", "description": "传 self 或省略则作用于当前会话" },
                        "mode": { "type": "string", "enum": ["off", "preset", "custom"] },
                        "presetId": { "type": "string" },
                        "specialistIds": { "type": "array", "items": { "type": "string" } },
                        "disabledSpecialistIds": { "type": "array", "items": { "type": "string" } },
                        "overrides": { "type": "object" },
                        "policyOverride": { "type": "object" },
                        "mcpServerIds": { "type": "array", "items": { "type": "string" } },
                        "workbenchMcpMode": { "type": "string", "enum": ["", "off", "readonly", "auto"] }
                    }
                }
            }),
            json!({
                "name": "wb_save_assembly_as_preset",
                "description": "将当前（或指定）会话正在使用的装配配置保存为新的全局编排器预设。",
                "inputSchema": {
                    "type": "object",
                    "required": ["name"],
                    "properties": {
                        "sessionId": { "type": "string" },
                        "name": { "type": "string" },
                        "description": { "type": "string" },
                        "switchToPreset": { "type": "boolean" }
                    }
                }
            }),
            json!({
                "name": "wb_undo_operation",
                "description": "根据审计记录 ID（opId）一键撤销之前由 AI 执行的工作台操作，并自动重同步相关规则文件。",
                "inputSchema": {
                    "type": "object",
                    "required": ["opId"],
                    "properties": {
                        "opId": { "type": "string" }
                    }
                }
            }),
            // === D: Destructive delete tools (ALWAYS require explicit user confirmation) ===
            json!({
                "name": "wb_delete_session",
                "description": "【高危·需用户确认】从工作台移除指定对话（软删除，仍可从操作日志撤销）。日常整理请优先使用 archived=true 归档。",
                "inputSchema": {
                    "type": "object",
                    "required": ["sessionId"],
                    "properties": {
                        "sessionId": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "wb_delete_rule",
                "description": "【高危·需用户确认】删除指定的规则或提示词模板并同步清理 .agents/rules/。",
                "inputSchema": {
                    "type": "object",
                    "required": ["id"],
                    "properties": {
                        "id": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "wb_delete_agent",
                "description": "【高危·需用户确认】删除指定的专精角色并从引用它的编排器路由中移除。",
                "inputSchema": {
                    "type": "object",
                    "required": ["id"],
                    "properties": {
                        "id": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "wb_delete_orchestrator",
                "description": "【高危·需用户确认】删除指定的编排器预设。",
                "inputSchema": {
                    "type": "object",
                    "required": ["id"],
                    "properties": {
                        "id": { "type": "string" }
                    }
                }
            }),
        ]);

        tools
    }

    fn call_tool<'a>(&'a self, name: &'a str, args: Value) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            let route = match name {
                "wb_list_sessions" => Some("/api/internal/wb/list-sessions"),
                "wb_get_session_overview" => Some("/api/internal/wb/get-session"),
                "wb_list_projects_and_categories" => Some("/api/internal/wb/list-meta"),
                "wb_update_session_meta" => Some("/api/internal/wb/update-session-meta"),
                "wb_organize_sessions_batch" => Some("/api/internal/wb/organize-batch"),
                "wb_manage_category" => Some("/api/internal/wb/manage-category"),
                "wb_move_session_project" => Some("/api/internal/wb/move-session-project"),
                "wb_bind_session_ledger" => Some("/api/internal/wb/bind-session"),
                "wb_delete_session" => Some("/api/internal/wb/delete-session"),
                "wb_list_rules" => Some("/api/internal/wb/list-rules"),
                "wb_upsert_rule" => Some("/api/internal/wb/upsert-rule"),
                "wb_set_project_rules" => Some("/api/internal/wb/set-project-rules"),
                "wb_sync_rules" => Some("/api/internal/wb/sync-rules"),
                "wb_delete_rule" => Some("/api/internal/wb/delete-rule"),
                "wb_list_orchestration" => Some("/api/internal/wb/list-orchestration"),
                "wb_upsert_agent" => Some("/api/internal/wb/upsert-agent"),
                "wb_upsert_orchestrator" => Some("/api/internal/wb/upsert-orchestrator"),
                "wb_clone_orchestrator" => Some("/api/internal/wb/clone-orchestrator"),
                "wb_apply_session_assembly" => Some("/api/internal/wb/apply-assembly"),
                "wb_save_assembly_as_preset" => Some("/api/internal/wb/save-assembly-preset"),
                "wb_delete_agent" => Some("/api/internal/wb/delete-agent"),
                "wb_delete_orchestrator" => Some("/api/internal/wb/delete-orchestrator"),
                "wb_list_operations" => Some("/api/internal/wb/list-operations"),
                "wb_undo_operation" => Some("/api/internal/wb/undo"),
                _ => None,
            };

            let res = match route {
                Some(path) => self.post_bridge(path, args).await,
                None => Err(format!("未知工作台工具: {name}")),
            };

            match res {
                Ok(val) => {
                    let text = serde_json::to_string_pretty(&val).unwrap_or_default();
                    json!({
                        "content": [{ "type": "text", "text": text }],
                        "structuredContent": val
                    })
                }
                Err(e) => json!({
                    "isError": true,
                    "content": [{ "type": "text", "text": e }]
                }),
            }
        })
    }
}
