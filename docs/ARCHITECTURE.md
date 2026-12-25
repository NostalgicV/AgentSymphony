# 系统架构设计 (`ARCHITECTURE.md`)

## 1. 总体分层架构

```mermaid
flowchart TB
  subgraph UI["前端渲染层 (Electron / Browser)"]
    Web["React 19 SPA<br/>(src/web/app.mjs · workbench.mjs · chat-pane.mjs · conversation-graph.mjs · orchestrator-view.mjs · rules-view.mjs)"]
    Bridge["HTTP + WebSocket 客户端<br/>(src/web/bridge.mjs)"]
  end

  subgraph Shell["桌面宿主层 (Electron)"]
    Main["electron/main.mjs<br/>单实例锁 · 原生目录选择器 · 系统托盘/通知 · 内嵌服务托管"]
    Preload["electron/preload.cjs<br/>contextBridge 安全桥接"]
  end

  subgraph Server["本地服务与业务核心层 (Node.js)"]
    Http["src/server/http-server.mjs<br/>Token 鉴权 · REST API · WS 广播 · 静态资源"]
    Service["src/core/service.mjs<br/>EpochService 业务编排总入口"]
    Orch["src/core/orchestrator.mjs<br/>专精委派 · 写互斥锁 · 会话复用 · 只读审批白名单"]
    McpPool["src/core/mcp-client-pool.mjs<br/>外部 Stdio/HTTP MCP 连接池与白名单路由"]
    Merge["src/core/context-merge.mjs<br/>混合分叉 · 智能上下文合并 · handoff.md"]
    Rules["src/core/rules-sync.mjs<br/>项目规则同步 .agents/rules + .git/info/exclude"]
    WsTools["src/core/workspace-tools.mjs<br/>全仓搜索(rg) · 文件预览 · Git Diff/回滚"]
  end

  subgraph Providers["多引擎运行时路由层 (src/providers/provider-router.mjs)"]
    Agy["agy-acp-runtime.mjs<br/>Antigravity CLI (agy acp JSON-RPC 2.0)"]
    Oai["openai-compat-runtime.mjs<br/>OpenAI / Anthropic Messages / WorkBuddy"]
    Wb["workbuddy-bridge.mjs<br/>dsh-connect-workbuddy 本机插件桥接"]
    Codex["codex-worker-runner.mjs<br/>Codex CLI (exec / exec resume / app-server)"]
  end

  subgraph LocalMCP["内置本地 Stdio MCP 服务 (src/mcp/)"]
    MergeMcp["merge-mcp-server.mjs<br/>epoch_read · ask_user_question · list_specialists · delegate_task · wait_delegation"]
    AliMcp["aliyun-workbench-mcp.mjs<br/>prod(只读) / test / personal 三环境硬隔离"]
  end

  subgraph Storage["本地持久化层 (~/.dev-epoch-workbench/)"]
    Store["store.json + store.json.bak<br/>台账(项目/迭代/任务/会话/规则/供应商/专精/MCP/委派)"]
    Secrets["secrets.json (0600)<br/>API Key 与 MCP env 密钥隔离存储"]
    Usage["turn-usage.json + session-catalog.json<br/>轮次 Token 统计与冷启动目录缓存"]
    OaiSess["openai-sessions/ · codex-sessions/<br/>非 ACP 会话记录持久化"]
  end

  Web --> Bridge --> Http --> Service
  Main --> Http
  Main --> Preload --> Web
  Service --> Orch
  Service --> McpPool
  Service --> Merge
  Service --> Rules
  Service --> WsTools
  Service --> Agy
  Service --> Oai
  Service --> Codex
  Oai --> Wb
  Oai --> McpPool
  Agy -.->|挂载 Stdio MCP| MergeMcp
  MergeMcp -.->|回呼本地 Bridge| Http
  McpPool -.->|Stdio/HTTP| AliMcp
  Service --> Store
  Service --> Secrets
  Agy --> Usage
  Oai --> OaiSess
  Codex --> OaiSess
```

---

## 2. 目录结构与模块职责

```text
D:\VibeProject\GUI
├── electron/
│   ├── main.mjs                # Electron 主进程：拉起内嵌 HTTP 服务、窗口管理、系统通知、目录选择
│   └── preload.cjs             # 安全预加载桥接（desktop API）
├── scripts/
│   ├── build.mjs               # esbuild 构建脚本（server / merge-mcp / aliyun-workbench-mcp / React UI）
│   ├── make-icon.mjs           # 生成应用图标 assets/icon.ico & icon.png
│   ├── install-shortcuts.mjs   # 生成 Windows 桌面与开始菜单快捷方式（无黑框启动）
│   └── probe-agy.mjs           # 只读探针：检测本机 agy acp 协议版本与能力
├── src/
│   ├── server/
│   │   ├── http-server.mjs     # 本地 127.0.0.1 HTTP + WebSocket 服务器与静态前端托管
│   │   └── demo.mjs            # 离线演示模式 Mock 运行时
│   ├── core/
│   │   ├── service.mjs         # EpochService：所有业务接口、会话/供应商/MCP/规则/额度路由
│   │   ├── orchestrator.mjs    # AI 编排器引擎：派单、分段等待、防重复派单、写锁、只读审批
│   │   ├── mcp-client-pool.mjs # 外部 MCP 连接池、工具命名空间隔离、JSON/Codex TOML 导入
│   │   ├── ledger.mjs          # 项目 / 迭代 / 任务 / 状态列 / 标签台账核心操作
│   │   ├── context-merge.mjs   # 多会话自适应合并（direct / distilled）与快照管理
│   │   ├── merge-prompt.mjs    # 合并提示词与 handoff.md 生成
│   │   ├── merge-lineage.mjs   # 分叉/合并血缘解析
│   │   ├── merge-labels.mjs    # 合并标签继承计算
│   │   ├── conversation-graph.mjs # 关系图拓扑构建与筛选
│   │   ├── conversation-status.mjs # 会话状态归一化
│   │   ├── rules-sync.mjs      # 规则库管理与 .agents/rules/dev-epoch-*.md 无污染同步
│   │   ├── workspace-tools.mjs # rg 全仓搜索、安全路径校验、文件预览、Git Diff/Revert
│   │   ├── workspaces.mjs      # 工作区归属与路径规范化
│   │   ├── task-order.mjs      # 看板任务拖拽排序
│   │   └── export-markdown.mjs # 对话导出 Markdown（精简版 / 完整版）
│   ├── providers/
│   │   ├── provider-router.mjs # 统一路由 agy: / openai: / codex: 三类会话 ID
│   │   ├── agy-acp-runtime.mjs # Antigravity ACP 进程管理、流式事件、冷启动缓存、插话、额度
│   │   ├── openai-compat-runtime.mjs # OpenAI / Anthropic / WorkBuddy 流式对话、工具循环与额度
│   │   ├── workbuddy-bridge.mjs # 复用本机 dsh-connect-workbuddy 的模型目录、流式与积分接口
│   │   ├── codex-worker-runner.mjs # Codex CLI 执行、会话续接(resume)、Rollout 上下文与额度读取
│   │   ├── transcript-reader.mjs # 解析本地 brain transcript.jsonl 实现秒开历史对话
│   │   └── jsonl.mjs           # 流式 JSONL 行解析（保留 U+2028/U+2029 与多字节 UTF-8）
│   ├── mcp/
│   │   ├── merge-mcp-server.mjs # 注入给 Antigravity 会话的桥接 MCP（合并上下文 + 提问 + 编排）
│   │   └── aliyun-workbench-mcp.mjs # 阿里云 Workbench CLI 三环境隔离 MCP
│   ├── storage/
│   │   ├── store.mjs           # 原子落盘 + write.lock 排他锁 + 乐观并发 revision + .bak 备份
│   │   └── secrets.mjs         # 独立密钥库（secrets.json，0600 权限，脱敏掩码）
│   ├── shared/
│   │   ├── session-id.mjs      # 统一会话键格式 <engine>:<host>:<nativeId>
│   │   ├── token-usage.mjs     # 跨引擎 Token 归一化与上下文窗口大小推断
│   │   ├── orchestrator-shared.mjs # 引擎元数据、供应商模板、内置专精预设
│   │   └── rules-shared.mjs    # 规则模板变量解析与渲染
│   └── web/
│       ├── main.mjs            # React 入口
│       ├── app.mjs             # 全局状态、导航与四视图容器
│       ├── workbench.mjs       # 左侧工作区/会话树、新建对话弹窗、全局工作台布局
│       ├── chat-pane.mjs       # 对话主视图：流式渲染、委派卡片、插话、Token/上下文/额度栏
│       ├── conversation-graph.mjs # 分支关系图 DAG 画布与来龙去脉侧栏
│       ├── graph-camera.mjs    # 画布缩放与平移控制
│       ├── orchestrator-view.mjs # 编排器配置中心（专精角色 / 模型供应商 / 外部 MCP）
│       ├── rules-view.mjs      # 规则与提示词库管理视图
│       ├── file-preview-drawer.mjs # 右侧代码/图片/文件预览抽屉
│       ├── diff-drawer.mjs     # Git Diff 抽屉与单文件回滚
│       ├── command-palette.mjs # Ctrl+K 全局命令面板
│       ├── markdown.mjs        # Markdown 渲染与可点击文件路径胶囊
│       ├── studio-select.mjs   # 自定义下拉选择组件
│       ├── bridge.mjs          # 前端 HTTP/WS 请求与实时事件订阅
│       └── theme.css           # 浅色/深色双主题样式系统
└── test/
    ├── acp-runtime.test.mjs    # ACP 运行时、冷启动、合并、分叉、规则同步、插话单测（19 项）
    ├── orchestrator.test.mjs   # 编排器、写锁、中转站双协议、Codex 复用、Workbench 护栏单测（11 项）
    └── ui.mjs                  # Playwright Edge 端到端 UI 自动化测试
```

---

## 3. 关键架构设计决策

### 3.1 冷启动秒开策略
- `agy acp` 首次握手与 `session/list` 耗时较长，若阻塞首屏会导致打开窗口空白。
- `AgyAcpRuntime` 在磁盘缓存 `session-catalog.json`，首次启动优先返回本地目录缓存 + 直接解析 `~/.gemini/antigravity/brain/<id>/transcript.jsonl` 渲染历史消息，同时在后台异步完成 `connect()`、`session/list` 同步与 `session/load` 预热。

### 3.2 数据与密钥物理隔离
- 数据根目录默认 `~/.dev-epoch-workbench/`（可通过 `DEV_EPOCH_WORKBENCH_HOME` 覆盖）：
  - **`store.json`**：仅保存非敏感结构化台账；所有写入经 `Store.exclusive()` 文件锁 + 临时文件 `fsync` + `.bak` 备份 + 原子 `renameSync`。
  - **`secrets.json`**：独立保存模型供应商 API Key 与外部 MCP 环境变量密钥（`0600` 权限），`GET /state` 与台账导出永远只返回掩码（如 `sk-a…9f2c`）。
  - **`turn-usage.json`**：持久化 Antigravity 每轮 Token 与上下文占用，避免重启后历史轮次丢失统计。

### 3.3 统一会话键与标题持久化
- 所有会话统一使用 `<provider>:local:<nativeId>` 键（`agy:local:...`、`openai:local:...`、`codex:local:...`），由 `ProviderRouter` 透明分发。
- 用户重命名或手动指定的标题统一持久化在 `store.sessionPrefs[sessionId].title`，并在 `GET /state` 与 `GET /conversation` 覆盖底层引擎自动标题，确保重启后不会回退。
