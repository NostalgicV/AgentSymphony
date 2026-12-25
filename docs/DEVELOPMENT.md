# 本地开发、构建与排障手册 (`DEVELOPMENT.md`)

## 1. 构建系统 (`scripts/build.mjs`)

项目采用 **零前端框架构建复杂度** 的 `esbuild` 打包方案，执行 `npm run build` 会一次性产出 4 组构建产物到 `dist/`：

1. **`dist/server.mjs`**：本地 HTTP + WebSocket 后端服务（Node ESM bundle）。
2. **`dist/merge-mcp-server.mjs`**：注入给 Antigravity 会话的桥接 Stdio MCP 服务。
3. **`dist/aliyun-workbench-mcp.mjs`**：阿里云 Workbench CLI 三环境隔离 Stdio MCP 服务。
4. **`dist/public/app.js` + `dist/public/theme.css` + `dist/public/index.html`**：React 19 单页前端资源。

> 每次修改 `src/` 下任意前后端代码后，执行 `npm run build` 并重启 Electron 桌面端即可生效。

---

## 2. 常用环境变量

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DEV_EPOCH_WORKBENCH_HOME` | `~/.dev-epoch-workbench` | 台账、密钥、会话缓存与 Token 记录存储目录 |
| `DEV_EPOCH_AGY_BIN` | 自动探测 `%LOCALAPPDATA%\agy\bin\agy.exe` 或 `PATH` | 指定 Antigravity CLI 可执行文件路径 |
| `DEV_EPOCH_CODEX_BIN` | 自动探测本机 `codex.exe` | 指定 Codex CLI 可执行文件路径 |
| `DEV_EPOCH_WORKBUDDY_PLUGIN_DIR` | `~/.dsh/profiles/desktop/node_modules/dsh-connect-workbuddy` | 指定本机 `dsh-connect-workbuddy` 插件目录 |
| `DEV_EPOCH_PORT` | `4190` | 本地 Web 服务监听端口（`0` 为随机可用端口） |

---

## 3. 测试与校验指南

### 3.1 单元测试（Node 原生 `node --test`）
```powershell
# 运行全部单元测试（推荐）
npm test

# 单独运行 ACP 运行时、冷启动、合并、分叉、规则同步、插话测试（19 项）
npm run test:acp

# 单独运行编排器、写互斥锁、Anthropic 中转站、Codex 会话复用、Workbench 护栏测试（11 项）
npm run test:orch

# 一键构建 + 全量单测
npm run check
```

### 3.2 端到端 UI 测试（Playwright + Edge）
```powershell
npm run test:ui
```
`test/ui.mjs` 会启动离线演示服务并在无头 Edge 中验证首页、关系图、看板、对话流、权限审批、提问卡片、规则库、编排器配置、Token 与额度面板等交互流程，断言零控制台报错与零未捕获异常。

---

## 4. 常见问题排查

### Q1：修改代码后桌面端没有看到更新？
- 确认已运行 `npm run build` 重新打包 `dist/`，并完全退出（关闭所有窗口）后重新打开桌面端。

### Q2：重启后历史中枢会话提示没有 `delegate_task`？
- 已在 `agy-acp-runtime.mjs` + `service.mjs` 中通过 `setSessionMetaLookup` 修复，重启后 `session/load` 会自动从 `store.json` 回读 `orchestratorEnabled` 并重新挂载编排 MCP。若仍异常，可检查 `store.json` 中对应会话记录是否包含 `"orchestratorEnabled": true`。

### Q3：重命名对话重启后是否会回退？
- 不会。重命名已持久化到 `store.sessionPrefs[sessionId].title`，重启后优先覆盖底层引擎自动生成的标题。

### Q4：Antigravity 只读专精（如代码审查 / 架构分析）被权限拦截提前终止？
- 只读审批白名单位于 `src/core/orchestrator.mjs` 的 `isSafeReadonlyAgyApproval` / `isReadonlyShellSegment`。若遇到新的安全只读命令（如特定只读 PowerShell cmdlet）被误拦，可在该白名单中按只读语义放行并补充单测。

### Q5：WorkBuddy 模型连接提示未登录或插件未找到？
- 先在终端执行 `node %USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-connect-workbuddy\lib\bin.js status` 确认本机 WorkBuddy 登录态与剩余积分正常；若插件安装在自定义路径，配置 `DEV_EPOCH_WORKBUDDY_PLUGIN_DIR` 环境变量即可。

### Q6：如何安全备份或迁移本机配置？
- 备份整个 `~/.dev-epoch-workbench/` 目录即可完整保留项目、迭代、任务、规则库、专精角色、供应商与外部 MCP 配置。注意：`secrets.json` 包含明文 API Key，**切勿提交到任何 Git 仓库或公开分享**。
