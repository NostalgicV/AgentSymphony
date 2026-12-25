# Dev Epoch · Antigravity Studio — 开发与架构文档

> 本文档面向项目维护者与二次开发者，完整说明当前 **纯 Rust 单体桌面版（Tauri v2 + Axum + SQLite WAL + React 19）** 的系统架构、代码目录、构建测试流程、存储与协议契约以及排障指南。

---

## 一、总体技术架构

```mermaid
flowchart TB
  subgraph Desktop["Tauri v2 原生桌面壳 (rust/src-tauri)"]
    WV["Windows WebView2 (React 19 SPA: dist/workbench.html)"]
    IPC["Tauri Commands (pick_directory / open_path / save_markdown_file / notify)"]
  end

  subgraph Server["纯 Rust 内嵌网关 (epoch-server · Axum HTTP + WS)"]
    REST["REST API (/api/* · x-epoch-token 同源鉴权)"]
    WS["WebSocket 事件总线 (/ws · broadcast)"]
    ORCH["编排委派调度器 (LiveDelegation · ActiveRunRegistry · WorkspaceWriteLocks)"]
  end

  subgraph Runtime["多引擎原生运行时 (epoch-providers)"]
    AGY["Antigravity ACP (agy acp · JSON-RPC stdio)"]
    OAI["OpenAI / Anthropic (reqwest 流式 + 16 轮 Tool Calling)"]
    WB["WorkBuddy 按需适配器 (scripts/workbuddy-cli.mjs · 用完即退)"]
    CDX["Codex CLI (codex exec --json · 支持 .cmd)"]
    EXTMCP["外部 Stdio MCP 工具调用池 (mcp_pool.rs)"]
  end

  subgraph Storage["核心存储与本地工具 (epoch-core)"]
    SQLITE["SQLite WAL (epoch.db) + 双写镜像 (store.json / .bak)"]
    SEC["密钥隔离存储 (secrets.json · 0600)"]
    TOOLS["ignore 高速文件检索 / Git Diff / 规则同步 / Transcript 解析"]
  end

  MCP["原生独立二进制 (epoch-mcp.exe · merge / aliyun)"]

  WV <--> REST
  WV <--> WS
  WV <--> IPC
  REST --> ORCH
  REST --> Runtime
  REST --> Storage
  ORCH --> Runtime
  AGY -.挂载.-> MCP
  MCP -.本地回连 /api/internal/*.-> REST
```

### 架构关键特征
- **零常驻 Node 进程**：桌面端启动后仅运行单个 `dev-epoch-workbench-tauri.exe`（内置 Axum 网关 + WebView2）；仅当用户显式使用 `WorkBuddy` 供应商时按需瞬时拉起 `scripts/workbuddy-cli.mjs` 并在请求结束后立即退出。
- **动态加载前端产物**：`dev-epoch-workbench-tauri.exe` 启动时从磁盘读取 `dist/workbench.html` 并注入单次会话鉴权 Token（仅修改前端代码时只需 `npm run build`，无需重编 Rust）。
- **数据双写兼容**：`epoch-core::store::SqliteStore` 使用 SQLite WAL（`epoch.db`）作为高并发主库，同时原子双写 `store.json` + `store.json.bak`，与旧版 Node 数据目录 `%USERPROFILE%\.dev-epoch-workbench` 100% 互通。

---

## 二、仓库目录与 6-Crate Workspace 说明

```text
D:\VibeProject\GUI\
├── rust/                              # 纯 Rust Workspace（主力后端与桌面壳）
│   ├── Cargo.toml                     # 6-Crate Workspace 声明
│   ├── crates/
│   │   ├── epoch-core/                # 存储(SQLite WAL)、密钥、台账、规则同步、工作区工具、Transcript、Merge
│   │   ├── epoch-mcp/                 # 独立 Stdio MCP 二进制 (epoch-mcp.exe): merge + aliyun 三环境隔离
│   │   ├── epoch-orch/                # 编排护栏(写互斥锁/反雪球/引号感知只读白名单) + 预设与引导词
│   │   ├── epoch-providers/           # EpochRuntime: ACP/OpenAI/Anthropic/WorkBuddy/Codex/额度/外部MCP
│   │   └── epoch-server/              # Axum HTTP + WebSocket 单体网关与全部 /api/* 路由
│   └── src-tauri/                     # Tauri v2 桌面壳(单实例锁/窗口位置记忆/原生文件对话框)
├── src/
│   ├── web/                           # React 19 前端源码（无框架依赖，esbuild 打包为单文件 HTML）
│   │   ├── workbench.mjs              # 主壳、侧边栏、新建对话弹窗、全局 WS 监听
│   │   ├── chat-pane.mjs              # 对话区、输入框、rAF 流式合批、审批/提问/委派卡片、Token/额度弹窗
│   │   ├── board-view.mjs             # 双视图会话看板（实时调度台 + 迭代计划）
│   │   ├── conversation-graph.mjs     # 泳道 DAG 分支与委派关系画布
│   │   ├── orchestrator-view.mjs      # AI 编排器 / 专精 / 供应商 / 外部 MCP 管理界面
│   │   ├── orchestrator-canvas.mjs    # 可视化拖拽编排画布
│   │   ├── rules-view.mjs             # 规则与提示词库管理
│   │   ├── markdown.mjs               # React.memo Markdown 渲染器与文件行号链接
│   │   ├── composer-drafts.mjs        # 跨会话草稿持久化
│   │   └── theme.css                  # Light/Dark 设计系统与 content-visibility 渲染优化
│   ├── shared/                        # 前后端共享常量与工具（board/orchestrator/rules/session/token）
│   ├── providers/workbuddy-bridge.mjs # WorkBuddy 本机插件桥接核心（供 workbuddy-cli.mjs 按需调用）
│   └── ...                            # 保留的 Node 参考实现与回归单测基线
├── scripts/
│   ├── build.mjs                      # esbuild 前端与脚本打包入口 -> dist/workbench.html
│   ├── cargo-run.mjs                  # 自动探测 VS 2022 MSVC + Windows SDK 并代理执行 cargo
│   ├── install-shortcuts.mjs          # 生成 Windows 桌面与开始菜单快捷方式（指向 Tauri Release exe）
│   └── workbuddy-cli.mjs              # WorkBuddy 单次按需 CLI 适配器
├── test/                              # Node 单元测试与 Playwright 端到端 UI 测试
├── dist/                              # 构建产物（workbench.html 等）
└── docs/                              # 项目文档与开发文档
```

---

## 三、开发环境准备（Windows）

| 依赖 | 要求 | 说明 |
| :--- | :--- | :--- |
| **Rust Toolchain** | `rustc >= 1.85` (`x86_64-pc-windows-msvc`) | 当前环境为 `1.100.1` |
| **Visual Studio Build Tools** | VS 2022 MSVC + Windows 10/11 SDK | `scripts/cargo-run.mjs` 会自动注入 `PATH` / `LIB` / `INCLUDE`，无需手动开 Developer PowerShell |
| **WebView2 Runtime** | Windows 10/11 内置 | Tauri v2 渲染引擎 |
| **Node.js** | `>= 22.5` | 仅用于前端 `esbuild` 打包、Node 回归测试、以及按需调用本机 WorkBuddy 插件 |
| **外部 CLI（按需）** | `agy.exe` / `codex.cmd` / `workbench.exe` | Antigravity ACP、Codex CLI（支持 `.cmd` 自动经 `cmd.exe /C` 调用）、阿里云运维 CLI |

---

## 四、常用构建、测试与发布命令

### 1. 前端构建（修改 `src/web/*` 后执行，约 1 秒生效）
```powershell
npm run build
```
> 产物输出至 `dist/workbench.html`。重启 Tauri 桌面端即可生效，**无需重编 Rust**。

### 2. Rust 全量单元测试（离线模式，无需联网）
```powershell
node scripts/cargo-run.mjs test --offline
```
> 覆盖 6 个 Crate 共 18 项单元测试（SQLite WAL、密钥、台账、规则同步、工作区检索、Transcript、Merge 分页、阿里云防误删、编排互斥锁与引号感知白名单、SSE 双协议解析、Codex JSONL、Quota 格式化、WorkBuddy、纯 Rust 网关端到端生命周期）。

### 3. 编译 Release 桌面端二进制
```powershell
# 常规全量编译（生成 dev-epoch-workbench-tauri.exe / epoch-server.exe / epoch-mcp.exe）
node scripts/cargo-run.mjs build --release --offline

# 若当前正在运行桌面端窗口（Windows 会锁定正在运行的 exe），先安全重命名再增量编译：
$exe = "D:\VibeProject\GUI\rust\target\release\dev-epoch-workbench-tauri.exe"
if (Test-Path $exe) { Move-Item -Force $exe "$exe.old.$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()).exe" }
node scripts/cargo-run.mjs build --release --offline --bin dev-epoch-workbench-tauri --bin epoch-server
```

### 4. 运行与安装快捷方式
```powershell
# 直接启动纯 Rust 桌面端（或离线演示模式）
npm run desktop:rust
npm run desktop:rust:demo

# 创建/刷新 Windows 桌面与开始菜单快捷方式
npm run install:shortcuts

# 运行 Node 侧契约/UI 测试
npm run test:acp
npm run test:orch
npm run test:ui
```

---

## 五、本地数据目录与存储契约

默认数据目录：`%USERPROFILE%\.dev-epoch-workbench`（可通过 `DEV_EPOCH_WORKBENCH_HOME` 覆盖；演示模式使用其下的 `demo-store/`）。

| 文件 / 目录 | 作用 |
| :--- | :--- |
| `epoch.db` (+ `-wal` / `-shm`) | SQLite WAL 主存储，保存完整台账快照与版本号 |
| `store.json` / `store.json.bak` | 与 SQLite 原子双写的 JSON 镜像，确保随时可人工查看与向下兼容 |
| `secrets.json` | 敏感密钥独立存储（供应商 API Key、外部 MCP 环境变量），绝不写入 `store.json` |
| `session-catalog.json` | Antigravity 会话目录缓存与 `defaultMeta`（模型/模式/配置选项，加速冷启动） |
| `turn-usage.json` | 各会话 `contextWindow` 与逐轮归一化 Token 消耗（`sessions[sid]` + `meta[sid]`） |
| `openai-sessions/*.json` | OpenAI / Anthropic / WorkBuddy 会话历史、工具调用、LLM 上下文与配置 |
| `codex-sessions/*.json` | Codex 会话历史、`codexThreadId`（支持 `exec resume`）、工具调用与实时落盘进度 |
| `merges/<mergeId>/` | 多会话合并或软分叉生成的 `handoff.md` 与各来源 `source-N.txt` 快照 |
| `window-bounds.json` | 桌面端窗口宽高与坐标记忆 |

---

## 六、核心 API、WebSocket 与前后端关键契约

### 1. 鉴权约定
- 所有 `/api/*` 请求必须来自本机同源 `127.0.0.1` / `localhost` 并携带请求头 `x-epoch-token: <token>`。
- WebSocket 连接地址：`ws://127.0.0.1:<port>/ws?token=<token>`。

### 2. 核心 REST 路由分组（`rust/crates/epoch-server/src/lib.rs`）
- **状态与引擎**：`GET /health`、`GET /api/rust/status`、`GET /api/state?fresh=1`、`GET /api/engines`、`POST /api/engines/reconnect`、`GET /api/statuses`、`GET /api/quota?engine=&providerId=`
- **对话与流式控制**：`GET /api/conversation?id=`、`POST /api/session/create|fork|merge|rename|delete|recover|pref`、`POST /api/chat/send|interrupt|approve|answer|model`、`POST /api/chat/queue/cancel|interrupt`
- **工作区与合并**：`GET /api/workspace/files|file-preview|diff`、`POST /api/workspace/diff/revert`、`POST /api/merge/prepare`、`GET /api/merge_context`
- **台账与看板**：`POST /api/project|version|task|task/delete|status|label-color|bind|unbind|categories|fork-record|import-store`
- **规则与提示词**：`GET /api/rules`、`GET/POST /api/rules/project`、`POST /api/rule|rule/delete|rules/presets|rules/sync`
- **编排器与供应商/MCP**：`GET /api/orchestrator/meta`、`GET /api/delegations`、`POST /api/provider|provider/delete|provider/test`、`POST /api/mcp-server|delete|test`、`POST /api/mcp-servers/import|import-codex`、`POST /api/agent|delete|test`、`POST /api/orchestrator|delete|clone|presets|preview`、`POST /api/session/orchestrator`
- **内部 MCP 桥接**：`POST /api/internal/ask-question|list-specialists|delegate-task|wait-delegation`、`POST /api/delegation/cancel`

### 3. WebSocket 实时事件契约
- `hello`：建连立即下发 `pendingApprovals`、`pendingQuestions`
- `engine.status`：`{ engine, connected, connecting }`
- `session.status`：`{ sessionId, state }`（`idle` / `running` / `waiting_approval` / `waiting_input` / `error`）
- `chat.turn_start` / `chat.delta` / `chat.tool_call` / `chat.turn_end` / `chat.meta` / `chat.queue_updated`
- `chat.approval_request` / `chat.approval_resolved` / `chat.question_request` / `chat.question_resolved`
- `delegation.updated` / `catalog.updated`

### 4. 前后端易漏字段检查清单（二次开发必读）
改动后端接口时务必保证以下字段契约不被破坏：
1. `GET /api/engines`：每个引擎必须同时带 `id` 和 `engine`（`"agy"` / `"openai"` / `"codex"`）；Codex 必须带 `available`、`version`、`executable`、`defaultModel`、`models`；Antigravity 必须带 `connected`、`connecting`、`configOptions`。
2. `GET /api/conversation`：必须返回 `pendingApprovals`、`pendingQuestions`、`queuedPrompts`、`delegations`、`models`、`modes`、`configOptions`、`contextWindow`，并叠加 `sessionPrefs[id].config`。
3. `delegations[runId]`：必须包含 `parentSessionId`、`parentTurnId`、`childSessionId`、**ISO-8601** 格式 `startedAt`/`completedAt`、`progressText`、`durationMs`、`usage`；同时子会话必须写入 `store.sessions[childId]`（`project = 父中枢工作区`、`delegatedFrom = parentSessionId`）。
4. `usage` 对象：所有引擎统一归一化为驼峰 `{ inputTokens, outputTokens, cachedReadTokens?, cachedWriteTokens?, thoughtTokens?, totalTokens }`。
5. `session/prompt`：ACP 调用必须使用**无硬超时** `agy_request_unbounded`，并在 `interrupt()` 后等待取消落定；`session/load` 期间通过 `ignoring_replay` 屏蔽历史回放，加载完成后重放 `sessionPrefs.config`。

---

## 七、常见问题与排障

| 现象 | 排查要点 |
| :--- | :--- |
| Windows 下 `cargo` 提示找不到 `link.exe` | 请使用 `node scripts/cargo-run.mjs ...`，它会自动定位 VS 2022 MSVC 与 Windows SDK。 |
| Release 编译报 `os error 5 (拒绝访问)` | 说明旧版桌面端进程仍在运行锁定 `.exe`。先重命名 `dev-epoch-workbench-tauri.exe` 再编译，或关闭窗口后重编；若未改 `epoch-mcp`，加 `--bin dev-epoch-workbench-tauri --bin epoch-server`。 |
| 窗口白屏提示「请通过本地工作台服务或桌面端打开」 | 检查 `epoch-server/src/lib.rs` 的 `handle_index` 是否只替换了 `<meta name="epoch-token" content="__EPOCH_WORKBENCH_TOKEN__">` 的第一处匹配（不可全局替换 JS 校验字面量）。 |
| WorkBuddy 测试连接失败 | 确认本机已安装 DeepSeek Harness 的 `dsh-connect-workbuddy` 插件并已登录 WorkBuddy；可运行 `'{"baseUrl":"workbuddy://cn"}' \| node scripts/workbuddy-cli.mjs test` 单独验证。 |
| 历史对话或 Token 未显示 | 检查 `%USERPROFILE%\.gemini\antigravity-cli\brain\<nativeId>\.system_generated\logs\transcript.jsonl` 与 `%USERPROFILE%\.dev-epoch-workbench\turn-usage.json`。 |
