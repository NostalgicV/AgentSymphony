# 本地 HTTP API 与 WebSocket 事件参考 (`API_AND_EVENTS.md`)

本地服务默认监听 `http://127.0.0.1:4190`（Electron 桌面端自动选择可用端口）。所有 `/api/*` 请求（除静态资源）均携带单进程随机生成的 Bearer Token（由 `http-server.mjs` 注入到前端页面与本地桥接环境变量 `DEV_EPOCH_BRIDGE_TOKEN`）。

---

## 1. 状态、工作区与台账接口

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/state?fresh=0\|1` | 获取全局台账、合并后的多引擎会话列表（含持久化自定义标题、模型与上下文遥测）、引擎状态 |
| `GET` | `/engines` | 获取 Antigravity / Codex / OpenAI-compat 引擎在线状态与可用模型目录 |
| `POST` | `/engines/reconnect` | 重连底层 `agy acp` 进程 |
| `GET` | `/quota?engine=agy\|codex\|openai&providerId=...&force=0\|1` | 查询对应引擎/供应商剩余额度（Antigravity 额度 / ChatGPT Codex 5h & 周限额 / DeepSeek 余额 / WorkBuddy 积分） |
| `GET` | `/projects?id=...` | 获取可用于新建会话的本地项目工作区列表 |
| `GET` | `/workspace/files?cwd=...&q=...&limit=30` | 搜索工作区文件（供 `@` 引用补全） |
| `GET` | `/workspace/diff?cwd=...` | 获取工作区 Git 变更清单与 Diff |
| `POST` | `/workspace/diff/revert` | 回滚工作区单个文件的未提交修改 |
| `GET` | `/workspace/file-preview?path=...&cwd=...` | 安全读取本地代码/文本/图片供右侧预览抽屉展示 |
| `POST` | `/bind` | 绑定会话到项目、迭代、任务与标签 |
| `POST` | `/import-store` | 无损导入旧版 `~/.dev-epoch-openai/store.json` 或 DSH 台账 |

---

## 2. 会话与实时对话接口

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/conversation?id=...` | 读取会话完整消息、思考过程、工具调用、专精委派记录、生效规则与待审批/待回答项 |
| `GET` | `/statuses?ids=...` | 批量查询会话实时运行态（`idle` / `running` / `approval` / `error`） |
| `POST` | `/session/create` | 新建对话（支持首条多模态图片/文件、模型与思考强度、开启编排器中枢） |
| `POST` | `/session/fork` | 混合分叉（最新轮次走原生 `session/fork`，历史轮次走截止轮次快照软分叉） |
| `POST` | `/merge/prepare` | 预检多会话合并来源并计算自适应策略（`direct` / `distilled`） |
| `POST` | `/session/merge` | 执行 2–10 个会话的智能合并，生成 `handoff.md` 并挂载 `merge-mcp-server` |
| `POST` | `/session/rename` | 重命名会话并持久化到 `store.sessionPrefs[id].title` |
| `POST` | `/session/pref` | 更新会话偏好（置顶 `pinned`、归档 `archived` 等） |
| `POST` | `/session/recover` | 恢复未完成/异常中断的创建/分叉/合并操作 |
| `POST` | `/chat/send` | 发送消息（运行中支持 `steerMode: 'queue' \| 'interrupt'` 实现插话） |
| `POST` | `/chat/interrupt` | 中断当前轮次生成 |
| `POST` | `/chat/queue/cancel` | 取消已排队的插话消息 |
| `POST` | `/chat/queue/interrupt` | 将排队中的插话立即提升为打断重发 |
| `POST` | `/chat/approve` | 响应 Antigravity 权限申请（批准/拒绝） |
| `POST` | `/chat/answer` | 提交 AI 交互式提问卡片的用户回答 |
| `POST` | `/chat/model` | 动态切换当前会话模型、思考强度或权限模式 |

---

## 3. 编排器、供应商、外部 MCP 与规则库接口

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/orchestrator/meta` | 获取编排器全量配置（专精角色、供应商含脱敏掩码、外部 MCP、内置预设与模板） |
| `GET` | `/delegations?parentSessionId=...` | 查询专精委派执行记录 |
| `POST` | `/provider` / `/provider/delete` | 新增/编辑/删除模型供应商（支持 `apiFormat: openai \| anthropic \| workbuddy` 与 `customHeaders`，API Key 独立写入 `secrets.json`） |
| `POST` | `/provider/test` | 测试供应商连接并自动拉取可用模型列表 |
| `POST` | `/agent` / `/agent/delete` | 新增/编辑/删除专精角色 |
| `POST` | `/agent/test` | 实测专精所选引擎与模型是否可用 |
| `POST` | `/agents/presets` | 导入内置专精角色预设 |
| `POST` | `/delegation/cancel` | 取消运行中或排队中的专精委派任务 |
| `POST` | `/mcp-server` / `/mcp-server/delete` | 新增/编辑/删除外部 Stdio/HTTP MCP（env 密钥独立写入 `secrets.json`） |
| `POST` | `/mcp-server/test` | 连接外部 MCP 并拉取暴露工具列表 |
| `POST` | `/mcp-servers/import` | 粘贴标准 `{"mcpServers": {...}}` JSON 批量导入 |
| `POST` | `/mcp-servers/import-codex` | 从 `~/.codex/config.toml` 一键导入外部 MCP |
| `GET` | `/rules` / `/rules/project` | 查询规则与提示词库及项目绑定状态 |
| `POST` | `/rule` / `/rule/delete` / `/rules/presets` | 管理规则/提示词条目与内置预设 |
| `POST` | `/rules/project` / `/rules/sync` | 绑定项目规则并同步到目标仓库 `.agents/rules/dev-epoch-*.md` |

---

## 4. 内部 MCP 桥接端点（仅本地 `merge-mcp-server` 调用）

- `POST /internal/list-specialists`：按 `sessionTag` / `callerSessionId` 返回允许调用的专精清单
- `POST /internal/delegate-task`：派发专精任务（内置防重复派单与 115s 分段等待）
- `POST /internal/wait-delegation`：继续分段等待指定 `runId` 完成
- `POST /internal/ask-question`：阻塞等待前端用户在提问弹窗中提交答案
- `GET /merge_context`：分页读取多会话合并上下文快照

---

## 5. WebSocket 实时事件类型

前端通过 `/ws` 订阅实时推送事件（均包含 `type` 与 `sessionId`）：

- `chat.delta`：流式增量文本（`channel: 'text' | 'thinking'`）
- `chat.tool_call`：工具调用开始/状态更新/完成
- `chat.turn_start` / `chat.turn_end`：轮次起止、最终状态、合并 Token 统计与模型名
- `chat.meta`：标题、模型选项、上下文窗口占用（`contextWindow`）更新
- `chat.approval` / `chat.question`：权限审批请求与交互式提问卡片触发/消解
- `chat.queue_updated` / `chat.steer_injected`：运行中插话队列变化与热注入通知
- `delegation.updated`：专精委派状态实时变更（`queued` / `running` / `completed` / `failed` / `cancelled`）与阶段进度
- `session.status`：全局会话状态切换（驱动侧边栏与看板徽标实时刷新）
