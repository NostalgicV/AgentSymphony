use std::time::Duration;

use serde_json::{json, Value};

use crate::{BoxFuture, McpHandler};

pub struct MergeMcpServer {
    bridge_url: String,
    bridge_token: String,
    session_tag: String,
    orchestrator_on: bool,
    http: reqwest::Client,
}

impl MergeMcpServer {
    pub fn from_env() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(180))
            .build()
            .expect("reqwest client");
        Self {
            bridge_url: std::env::var("DEV_EPOCH_BRIDGE_URL").unwrap_or_default(),
            bridge_token: std::env::var("DEV_EPOCH_BRIDGE_TOKEN").unwrap_or_default(),
            session_tag: std::env::var("DEV_EPOCH_SESSION_TAG").unwrap_or_default(),
            orchestrator_on: std::env::var("DEV_EPOCH_ORCHESTRATOR").as_deref() == Ok("1"),
            http,
        }
    }

    async fn post_bridge(&self, path: &str, body: Value) -> Result<Value, String> {
        if self.bridge_url.is_empty() || self.bridge_token.is_empty() {
            return Err("未配置本地桥接地址 DEV_EPOCH_BRIDGE_URL".into());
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
            .map_err(|e| format!("桥接请求失败: {e}"))?;
        let status = resp.status();
        let val: Value = resp
            .json()
            .await
            .map_err(|e| format!("解析桥接响应失败: {e}"))?;
        if !status.is_success() {
            let msg = val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("桥接调用失败");
            return Err(msg.to_string());
        }
        Ok(val)
    }

    async fn get_bridge(&self, path: &str) -> Result<Value, String> {
        if self.bridge_url.is_empty() || self.bridge_token.is_empty() {
            return Err("未配置本地桥接地址 DEV_EPOCH_BRIDGE_URL".into());
        }
        let url = format!("{}{path}", self.bridge_url.trim_end_matches('/'));
        let resp = self
            .http
            .get(url)
            .header("x-epoch-token", &self.bridge_token)
            .send()
            .await
            .map_err(|e| format!("桥接请求失败: {e}"))?;
        let status = resp.status();
        let val: Value = resp
            .json()
            .await
            .map_err(|e| format!("解析桥接响应失败: {e}"))?;
        if !status.is_success() {
            let msg = val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("桥接调用失败");
            return Err(msg.to_string());
        }
        Ok(val)
    }
}

impl McpHandler for MergeMcpServer {
    fn server_info(&self) -> Value {
        json!({
            "name": "dev-epoch-workbench-merge",
            "title": "开发迭代上下文快照 (Rust)",
            "version": "1.0.0"
        })
    }

    fn list_tools(&self) -> Vec<Value> {
        let mut tools = vec![json!({
            "name": "epoch_read",
            "description": "读取固定上下文快照。先传 {\"resource\":\"merge_context\",\"id\":\"<记录ID>\"} 获取来源清单；再对每个来源传 sourceId 与 cursor（首页为 \"0\"），持续按 nextCursor 分页读取直到 null。",
            "inputSchema": {
                "type": "object",
                "required": ["resource", "id"],
                "properties": {
                    "resource": { "type": "string", "enum": ["merge_context"] },
                    "id": { "type": "string" },
                    "sourceId": { "type": "string" },
                    "cursor": { "type": "string" }
                }
            }
        })];

        if !self.bridge_url.is_empty() && !self.bridge_token.is_empty() {
            tools.push(json!({
                "name": "ask_user_question",
                "description": "当存在需要用户澄清的需求决策、方案选型或偏好确认时，在工作台界面弹出交互式提问卡片并等待用户提交回答。",
                "inputSchema": {
                    "type": "object",
                    "required": ["questions"],
                    "properties": {
                        "title": { "type": "string" },
                        "questions": { "type": "array", "minItems": 1, "maxItems": 8 }
                    }
                }
            }));

            if self.orchestrator_on {
                tools.push(json!({
                    "name": "list_specialists",
                    "description": "列出工作台「AI 编排器」中已配置的专精角色清单。",
                    "inputSchema": { "type": "object", "properties": {} }
                }));
                tools.push(json!({
                    "name": "delegate_task",
                    "description": "向专精模型委派子任务。默认快速异步派发（约 1.5s 内若未完成即返回 status=\"running\" 和 runId），方便在同一轮内连续派发多个并行任务而不相互阻塞。所有并行任务派发完毕后，请调用 wait_delegations(runIds=[...]) 批量等待（或单个任务调 wait_delegation(runId)）。",
                    "inputSchema": {
                        "type": "object",
                        "required": ["agentId", "brief"],
                        "properties": {
                            "agentId": { "type": "string" },
                            "brief": { "type": "string" },
                            "cwd": { "type": "string" },
                            "files": { "type": "array", "items": { "type": "string" } },
                            "expectedOutput": { "type": "string" },
                            "newSession": { "type": "boolean" },
                            "async": { "type": "boolean", "description": "可选：默认 true（快速异步派发，便于并发）；传 false 则在本次调用内同步最多等待 115s。" },
                            "timeoutSec": { "type": "integer", "minimum": 60, "maximum": 3600, "description": "可选：根据任务复杂度与专精模型能力估算的超时秒数（60-3600）。简单核查 180-300s，多文件编码 600-900s，跨模块重构+编译单测 900-1500s；留空则自动估算，且活跃推进时会自动顺延。" },
                            "useWorktree": { "type": "boolean", "description": "编码写任务是否自动创建独立 Git Worktree 隔离执行，支持同仓库多写任务真并行" }
                        }
                    }
                }));
                tools.push(json!({
                    "name": "wait_delegation",
                    "description": "继续等待单个正在运行的专精委派任务。",
                    "inputSchema": {
                        "type": "object",
                        "required": ["runId"],
                        "properties": {
                            "runId": { "type": "string" }
                        }
                    }
                }));
                tools.push(json!({
                    "name": "wait_delegations",
                    "description": "批量并发等待多个正在运行的专精委派任务。默认 waitMode=\"all\" 等待全部完成（超时会返回已完成的结果和 pendingRunIds）；waitMode=\"any\" 在任意一个完成后立即返回。",
                    "inputSchema": {
                        "type": "object",
                        "required": ["runIds"],
                        "properties": {
                            "runIds": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 12 },
                            "waitMode": { "type": "string", "enum": ["all", "any"] }
                        }
                    }
                }));
                tools.push(json!({
                    "name": "update_acceptance_checklist",
                    "description": "维护当前需求的验收清单（开工前写 3-6 条可验证验收项，推进和自动验证后实时更新状态，方便用户回来一键验收）。",
                    "inputSchema": {
                        "type": "object",
                        "required": ["items"],
                        "properties": {
                            "summary": { "type": "string", "description": "简短的需求交付摘要（1句话）" },
                            "items": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "required": ["id", "label", "status"],
                                    "properties": {
                                        "id": { "type": "string" },
                                        "label": { "type": "string" },
                                        "status": { "type": "string", "enum": ["pending", "in_progress", "passed", "failed", "skipped"] },
                                        "verifyCmd": { "type": "string" },
                                        "note": { "type": "string" }
                                    }
                                }
                            }
                        }
                    }
                }));
            }
        }
        tools
    }

    fn call_tool<'a>(&'a self, name: &'a str, args: Value) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            let res = match name {
                "epoch_read" => {
                    let id = args.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let source_id = args.get("sourceId").and_then(|v| v.as_str()).unwrap_or("");
                    let cursor = args.get("cursor").and_then(|v| v.as_str()).unwrap_or("");
                    let mut qs = format!("/api/merge_context?id={id}");
                    if !source_id.is_empty() {
                        qs.push_str(&format!("&sourceId={source_id}"));
                    }
                    if !cursor.is_empty() {
                        qs.push_str(&format!("&cursor={cursor}"));
                    }
                    self.get_bridge(&qs).await
                }
                "ask_user_question" => {
                    self.post_bridge(
                        "/api/internal/ask-question",
                        json!({
                            "sessionTag": self.session_tag,
                            "title": args.get("title"),
                            "questions": args.get("questions")
                        }),
                    )
                    .await
                }
                "list_specialists" => {
                    self.post_bridge(
                        "/api/internal/list-specialists",
                        json!({ "sessionTag": self.session_tag }),
                    )
                    .await
                }
                "delegate_task" => {
                    let sync_wait = args.get("async").and_then(|v| v.as_bool()) == Some(false);
                    let wait_ms = if sync_wait { 115_000 } else { 1_500 };
                    self.post_bridge(
                        "/api/internal/delegate-task",
                        json!({
                            "sessionTag": self.session_tag,
                            "agentId": args.get("agentId"),
                            "brief": args.get("brief"),
                            "cwd": args.get("cwd"),
                            "files": args.get("files"),
                            "expectedOutput": args.get("expectedOutput"),
                            "newSession": args.get("newSession").and_then(|v| v.as_bool()).unwrap_or(false),
                            "timeoutSec": args.get("timeoutSec"),
                            "useWorktree": args.get("useWorktree").and_then(|v| v.as_bool()),
                            "waitTimeoutMs": wait_ms
                        }),
                    )
                    .await
                }
                "wait_delegation" => {
                    self.post_bridge(
                        "/api/internal/wait-delegation",
                        json!({
                            "runId": args.get("runId"),
                            "waitTimeoutMs": 115_000
                        }),
                    )
                    .await
                }
                "wait_delegations" => {
                    self.post_bridge(
                        "/api/internal/wait-delegation",
                        json!({
                            "runIds": args.get("runIds"),
                            "waitMode": args.get("waitMode").and_then(|v| v.as_str()).unwrap_or("all"),
                            "waitTimeoutMs": 115_000
                        }),
                    )
                    .await
                }
                "update_acceptance_checklist" => {
                    self.post_bridge(
                        "/api/internal/acceptance-checklist",
                        json!({
                            "sessionTag": self.session_tag,
                            "summary": args.get("summary"),
                            "items": args.get("items")
                        }),
                    )
                    .await
                }
                other => Err(format!("未知工具: {other}")),
            };

            match res {
                Ok(val) => {
                    let text = if name == "ask_user_question" {
                        val.get("summary")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| serde_json::to_string(&val).unwrap_or_default())
                    } else if name == "list_specialists" {
                        serde_json::to_string_pretty(val.get("specialists").unwrap_or(&json!([])))
                            .unwrap_or_default()
                    } else {
                        serde_json::to_string(&val).unwrap_or_default()
                    };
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
