# AI 编排器与多模型接入指南 (`ORCHESTRATOR_AND_PROVIDERS.md`)

## 1. 中枢 + 专精编排机制

### 1.1 角色分工
- **中枢模型（Hub）**：开启「启用 AI 编排器中枢」的对话（支持 Antigravity 或任意 OpenAI/Anthropic/WorkBuddy 模型），自动挂载三个编排工具：
  - `list_specialists`：获取当前可用专精清单（ID、引擎、模型、只读/编码权限、已绑定外部 MCP）。
  - `delegate_task`：向指定专精派单（支持 `cwd` 跨仓库指定、`files`、`expectedOutput`、`newSession`）。
  - `wait_delegation`：对仍在运行的长任务分段续等。
- **专精模型（Specialist）**：在「编排器 → 专精角色」中配置，每个专精独立指定：
  - 底层引擎（`agy` / `codex` / `openai`）、模型与思考强度（`reasoningEffort`）；
  - 权限边界：`readonly`（只读调研 / 代码审查 / DBA / 日志分析 / 线上巡检）或 `write`（编码执行）；
  - 外部 MCP 白名单（`mcpServerIds`）与工作区读取开关（`allowWorkspaceRead`）；
  - 会话模式：`reuse`（默认，同中枢按 `(专精, 仓库)` 复用会话上下文）或 `ephemeral`（每次全新会话）。

### 1.2 工程级稳定性护栏
| 护栏机制 | 实现位置 | 解决的问题 |
| :--- | :--- | :--- |
| **分段等待（115s/片）** | `merge-mcp-server.mjs` + `orchestrator.mjs` | 避免编码专精超过 180s MCP 单次调用超时而被误判失败 |
| **防重复套娃派单** | `orchestrator.mjs` (`already_running`) | 同中枢同专精同仓库已有任务在跑时，直接返回运行中的 `runId` 要求改用 `wait_delegation` |
| **同仓库写互斥锁** | `orchestrator.mjs` (`workspaceWriteLocks`) | 多个编码任务指向同一本地目录时自动排队串行，防止文件写冲突 |
| **只读专精审批白名单** | `orchestrator.mjs` (`isSafeReadonlyAgyApproval`) | 自动放行安全读文件、`git diff/log/status` 与多行只读 PowerShell，严格拦截写盘/删除/重定向 |
| **重启自动恢复编排工具** | `agy-acp-runtime.mjs` (`setSessionMetaLookup`) | 应用重启后 `session/load` / `session/fork` 自动从台账回读 `orchestratorEnabled`，重新挂载 `delegate_task` |
| **中枢摘要预算裁剪** | `orchestrator.mjs` (`truncateForHubSummary`) | 专精返回给中枢的摘要上限 3,500 字符，完整记录保留在专精会话中，防止中枢上下文爆炸 |

---

## 2. 支持的 5 类模型引擎与协议

| 类型 | 配置入口 | 协议 / 底层方式 | 思考链 / 工具调用 | 额度 / 余额查询 |
| :--- | :--- | :--- | :--- | :--- |
| **Antigravity (Gemini)** | 内置引擎 | `agy acp` JSON-RPC 2.0 | 原生支持 | `agy usage --json` |
| **Codex CLI (ChatGPT)** | 专精引擎 (`codex`) | `codex exec` / `exec resume` | 原生支持 | `codex app-server` `account/rateLimits/read` + rollout 回退 |
| **OpenAI 兼容 API** | 供应商 (`apiFormat: openai`) | `POST /v1/chat/completions`（裸域名自动补 `/v1`） | SSE 流式 + `reasoning_content` + `tools` | DeepSeek 官方支持 `GET /user/balance` |
| **Anthropic Messages 中转站** | 供应商 (`apiFormat: anthropic`) | `POST /v1/messages`（自动归一化域名，携带 `x-api-key` + `Bearer` + `anthropic-version`） | SSE 流式 + `thinking_delta` + `tool_use` + 缓存 Token | 视中转站而定 |
| **WorkBuddy 本机插件** | 供应商 (`apiFormat: workbuddy`) | 动态加载本机 `dsh-connect-workbuddy` 核心模块，免填 API Key | SSE 流式 + `reasoning_content` + `tools` + 1M 上下文 | 实时读取 WorkBuddy 剩余积分 |

### 常见中转站配置示例（以 `https://anyrouter.top` 为例）
1. 进入 **编排器 → 模型供应商**。
2. 点击快捷模板 **`+ AnyRouter 中转 (Claude)`**（Anthropic Messages 协议，Base URL 填 `https://anyrouter.top` 即可）或 **`+ 通用中转站 (OpenAI)`**（OpenAI 兼容协议，Base URL 填 `https://anyrouter.top/v1`）。
3. 填入 `sk-...` API Key；若中转站有特殊要求，可在「自定义请求头」中按行填写 `Key: Value`（如 `User-Agent: ...`）。
4. 点击 **测试连接** → **保存供应商**，即可在新建对话或专精角色中选用。

### WorkBuddy 免密接入说明
- 前置条件：本机已登录 WorkBuddy 桌面端，且 DeepSeek Harness 已安装 `dsh-connect-workbuddy` 插件（默认路径 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-connect-workbuddy`，可通过 `DEV_EPOCH_WORKBUDDY_PLUGIN_DIR` 覆盖）。
- 在「模型供应商」中选用 **`+ WorkBuddy (国内版)`**（`workbuddy://cn`）或 **`+ WorkBuddy (国际版)`**（`workbuddy://global`），无需填写 API Key，点击「测试连接」即可拉取实时可用模型列表，并在聊天输入框右下角「剩余额度」查看剩余积分。

---

## 3. 内置阿里云 Workbench 三环境隔离 MCP

源码位于 [src/mcp/aliyun-workbench-mcp.mjs](../src/mcp/aliyun-workbench-mcp.mjs)，构建后输出至 `dist/aliyun-workbench-mcp.mjs`，通过 `--env` 参数启动三个完全隔离的 Stdio MCP 实例：

| MCP 服务名 | 启动参数 | 权限边界 | 代码层安全硬隔离 |
| :--- | :--- | :--- | :--- |
| `aliyun-workbench-prod` | `--env prod` | **严格只读**（`wb_list_servers`、`wb_read_remote_file`、`wb_exec_readonly`） | 仅放行线上 `10.0.x.x` 生产 ECS；无上传/写入工具；命令层拦截写重定向、`rm`、`systemctl restart`、`docker restart`、`curl -X POST` 等；越权访问其他环境实例直接拦截 |
| `aliyun-workbench-test` | `--env test` | 读写 + 文件上传下载（5 个工具） | 仅放行 `192.168.x.x` / dev / test / demo ECS；越权访问线上生产实例直接拦截；拦截 `rm -rf /`、`mkfs`、`shutdown` 等高危破坏性命令 |
| `aliyun-workbench-personal` | `--env personal` | 读写 + 文件上传下载（5 个工具） | 仅放行个人账号 `personal` 的北京 SWAS 实例；越权访问公司 ECS 直接拦截；拦截高危破坏性命令 |

凭证直接复用本机 `workbench.exe` 与 `~/.workbench/config.json`，台账与密钥库均不存储任何阿里云 AK/SK。
