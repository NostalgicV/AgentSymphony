<p align="center">
  <img src="assets/icon.png" width="96" height="96" alt="AgentWeave Logo" />
</p>

<h1 align="center">AgentWeave</h1>

<p align="center">
  <strong>Weave Models. Ship Faster.</strong><br/>
  即插即用的多模型编织桌面工作台 · Local-First Rust (Tauri v2) Multi-Model AI Coding &amp; Orchestration Workbench
</p>

<p align="center">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-Tauri%20v2%20%2B%20Axum-4f46e5?style=flat-square" />
  <img alt="React" src="https://img.shields.io/badge/UI-React%2019%20%2B%20Precision%20Minimalist-0ea5e9?style=flat-square" />
  <img alt="Storage" src="https://img.shields.io/badge/Storage-SQLite%20WAL-10b981?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" />
</p>

---

**AgentWeave** 是一款基于 **纯 Rust 单体后端（Tauri v2 + Axum + SQLite WAL）** 与 **React 19** 构建的本地优先（Local-First）多模型 AI 工程与编排桌面工作台。

它打破了“一个对话绑定一个模型、普通对话与编排器割裂”的限制，原生整合 **Antigravity CLI（Gemini ACP）**、**Codex CLI（ChatGPT 订阅）**、**OpenAI / Responses / Anthropic API** 与 **WorkBuddy**，零常驻 Node.js 后台进程，单二进制内嵌 HTTP/WS 网关、内置 MCP 服务与本地 WebView2 桌面壳。

---

## 核心特性

- **模型即插即用 & 对话动态装配台（`SessionAssembly`）**
  - 对话中途随时切换主脑引擎、模型与思考强度（原会话无缝续接，不新建对话）；
  - 三档专精热插拔：**单模型直做** / **编排器预设（支持会话内路由开关、额外加挂与单专精参数覆写）** / **自由装配（任意勾选专精组合，并可一键另存为全局编排器画布）**；
  - 对话流内自动记录 **装配变更时间线分割线**，全引擎内置 **抗上下文压缩高优先级装配锚点**（OpenAI `system` / Codex `developer_instructions` / ACP 嵌入式锚点）。
- **`#专精` 单轮临时借用**
  - 即使处于纯单模型模式，也可在输入框键入 `#专精名` 单轮临时调用任意专精模型，实时展示委派卡片并将结果自动汇流回主脑，不改变当前对话装配。
- **可视化多编排器画布 & 并行安全执行**
  - 按任务与强度（轻量速修 / 标准研发 / 深度攻坚 / 日志排障等）可视化拖拽连线编排中枢与专精角色；
  - 支持 **Git Worktree 并行编码隔离**、同仓写互斥锁、自适应动态超时与活跃续期、防雪球派单、专精会话复用、自动共享上下文板（Shared Context Board）与只读安全命令自动放行。
- **非线性分支画布 & 智能上下文合并**
  - 从任意历史轮次命名分叉（原生分叉 + 历史快照分叉混合兜底），在泳道式 DAG 关系图中清晰区分分叉主脉与专精委派卫星轨；
  - 多会话智能合并（直注 / 蒸馏交接 `handoff.md` + `epoch-mcp` 分页回查原文 + 自动捕捉工作区 Git Diff）。
- **双视图会话看板、规则库与全引擎可观测性**
  - 实时并行调度看板 + 分类管理；项目规则自动同步 `.agents/rules/dev-epoch-*.md`（通过 `.git/info/exclude` 零 Git 污染）；
  - 全引擎归一化 Token 明细、单轮上下文窗口环形占用表、多引擎剩余额度监控与流式交错思考/工具时间线。

---

## 技术架构

```text
AgentWeave Desktop (Pure Rust · Tauri v2)
├── rust/src-tauri              # WebView2 桌面壳、原生文件/目录/通知 IPC、内嵌网关启动
├── rust/crates/epoch-server    # Axum HTTP REST + WebSocket 实时事件总线与会话路由
├── rust/crates/epoch-providers # Antigravity ACP / Codex CLI / OpenAI·Responses·Anthropic / WorkBuddy / MCP 池
├── rust/crates/epoch-orch      # SessionAssembly、动态编排协议、共享上下文、自适应超时与写互斥锁
├── rust/crates/epoch-core      # SQLite WAL 台账存储、工作区检索引擎、Git Worktree、Transcript 解析与规则同步
├── rust/crates/epoch-mcp       # 原生独立 MCP 二进制（多会话分页回查 + 中枢委派桥接 + 运维 MCP）
└── src/web                     # React 19 前端（esbuild 单文件打包至 dist/workbench.html）
```

---

## 快速开始

### 环境要求
- **Node.js** `>= 22.5`（用于打包前端与运行 JS 单测）
- **Rust** 工具链（stable）及 Windows MSVC 构建环境（用于编译纯 Rust 桌面端）
- 按需安装本地引擎：`Antigravity CLI (agy)`、`Codex CLI (codex)`，或直接配置 OpenAI / Anthropic 兼容 API Key。

### 构建与运行

```powershell
# 1. 安装前端构建依赖
npm install

# 2. 构建前端单文件产物 dist/workbench.html（修改 src/web/* 后仅需此步，约 1 秒）
npm run build

# 3. 运行 Rust 全量单元测试
node scripts/cargo-run.mjs test --offline

# 4. 编译 Release 版桌面端（Tauri v2 + epoch-server + epoch-mcp）
node scripts/cargo-run.mjs build --release --offline

# 5. 启动桌面端，或创建 Windows 桌面与开始菜单快捷方式
npm run desktop:rust
npm run install:shortcuts
```

### 常用开发命令

```powershell
# 离线演示模式（不消耗真实模型额度）
npm run desktop:rust:demo

# 仅启动纯 Rust HTTP + WebSocket 服务
npm run server:rust

# 运行前端与核心逻辑回归测试
node --test test/board.test.mjs test/markdown.test.mjs test/progress-timeline.test.mjs test/acp-runtime.test.mjs
```

---

## 文档导航

| 文档 | 说明 |
| :--- | :--- |
| [项目与功能全景 (`docs/PROJECT_OVERVIEW.md`)](docs/PROJECT_OVERVIEW.md) | 产品定位与各功能模块详解 |
| [开发与架构指南 (`docs/DEVELOPMENT_GUIDE.md`)](docs/DEVELOPMENT_GUIDE.md) | 纯 Rust 6-Crate 架构、构建/发布流程、存储与前后端契约 |
| [编排器与多模型接入 (`docs/ORCHESTRATOR_AND_PROVIDERS.md`)](docs/ORCHESTRATOR_AND_PROVIDERS.md) | 中枢—专精协议设计、多供应商与 MCP 集成说明 |
| [接口与事件参考 (`docs/API_AND_EVENTS.md`)](docs/API_AND_EVENTS.md) | HTTP REST API 与 WebSocket 实时事件协议 |

---

## License

[MIT License](LICENSE)
