<p align="center">
  <img src="assets/agentsymphony-banner.png" width="440" alt="AgentSymphony Logo" />
</p>

<p align="center">
  <strong>Conduct Models. Ship in Harmony.</strong><br/>
  即插即用的多模型交响编排桌面工作台 · Local-First Rust (Tauri v2) Multi-Model AI Coding &amp; Orchestration Workbench
</p>

<p align="center">
  <a href="https://github.com/NostalgicV/AgentSymphony/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/NostalgicV/AgentSymphony?style=flat-square&color=4f46e5" /></a>
  <img alt="Rust" src="https://img.shields.io/badge/Rust-Tauri%20v2%20%2B%20Axum-4f46e5?style=flat-square" />
  <img alt="React" src="https://img.shields.io/badge/UI-React%2019%20%2B%20Precision%20Minimalist-0ea5e9?style=flat-square" />
  <img alt="Storage" src="https://img.shields.io/badge/Storage-SQLite%20WAL-10b981?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" />
</p>

<p align="center">
  <a href="README.md">English</a> &nbsp;|&nbsp; <strong>简体中文</strong>
</p>

---

**AgentSymphony** 是一款基于 **纯 Rust 单体后端（Tauri v2 + Axum + SQLite WAL）** 与 **React 19** 构建的本地优先（Local-First）多模型 AI 工程与编排桌面工作台。

它打破了“一个对话绑定一个模型、普通对话与编排器割裂”的限制，原生整合 **Antigravity CLI（Gemini ACP）**、**Codex CLI（ChatGPT 订阅）**、**OpenAI / Responses / Anthropic API** 与 **WorkBuddy**。零常驻 Node.js 后台进程，单二进制内嵌 HTTP/WS 网关、原生 MCP 服务与本地 WebView2 桌面壳，让单模型独奏与多专精交响合奏在同一条对话流里自由切换。

---

## 功能亮点与界面预览

### 1. 多引擎实时对话、专精并行委派与 `#专精` 单轮借用

- **精简双行顶栏 + 悬浮指挥舱**：左侧聚焦标题、分类与装配胶囊，下方展示状态、工作区路径、生效规则与共享上下文板；支持多模态贴图、`@文件` 引用、`/` 提示词模板、运行中排队插话与打断改发。
- **实时专精委派卡 & 装配时间线**：对话流内自动记录 **装配切换分割线**，通过左色条卡片实时追踪 Codex / Gemini / API 专精的 **Git Worktree 并行隔离状态**、耗时与 Token 明细，并内置验收清单与分模型 Token 累计。
- **`#专精` 单轮临时借用**：即使在纯单模型模式下，也可以在输入框输入 `#专精名` 单轮临时借用任意专精执行并将结果汇流回主脑，不修改当前会话装配。

![多引擎实时对话与专精委派](docs/screenshots/01-chat-orchestration.png)

---

### 2. 对话模型装配台（即插即用 · 抗压缩热插拔）

- **主脑槽随时热切换**：在原对话内无缝切换 `Antigravity / Codex CLI / OpenAI / Anthropic / DeepSeek` 主脑、模型与思考强度，明确标注引擎本地权限（`可读写工作区` vs `只读工作区 + MCP`），不新建会话。
- **三档专精装配槽**：
  - **单模型**：一键卸载全部专精，历史专精结论仍保留在上下文中；
  - **编排器预设**：支持在当前对话独立开关某条路由、额外加挂专精，以及行内覆写单专精的模型/思考强度/超时（仅作用于本会话，不污染全局画布）；
  - **自由装配**：任意勾选专精组合并可一键 **「另存为全局编排器画布」**。
- **全引擎抗上下文压缩锚点**：OpenAI 顶层 `system`、Codex CLI `developer_instructions`、Antigravity 嵌入式 `dev-epoch://assembly-state.md`（界面自动无痕剥离），确保长对话压缩后模型依然严格遵守当前装配纪律。

![对话模型装配台](docs/screenshots/02-session-assembly.png)

---

### 3. 可视化多编排器画布（AI Orchestrator）

- 按任务类型与推理强度管理多套编排器（如 **标准研发 / 轻量速修 / 深度攻坚 / 线上排障**），拖拽节点连线定义中枢到专精的只读调研线（青绿）与编码写盘线（琥珀）。
- 内置 **同仓写互斥锁**、**Git Worktree 并行编码隔离**、**自适应动态超时与活跃续期**、**只读安全命令引号感知白名单** 与 **防雪球派单护栏**。

![可视化多编排器画布](docs/screenshots/03-orchestrator-canvas.png)

---

### 4. 分支脉络与专精卫星轨画布（Branch & Merge DAG）

- 支持从任意历史轮次命名分叉（原生分叉 + 历史快照分叉混合兜底），在泳道式 DAG 画布中清晰区分 **主干分叉脉络** 与 **专精委派卫星轨**（可折叠收纳），右侧「来龙去脉」面板一键定位上下游并执行多会话 **智能上下文合并（直注 / 蒸馏交接 `handoff.md` + MCP 分页回查）**。

![分支关系与专精卫星轨画布](docs/screenshots/04-branch-canvas.png)

---

### 5. 双视图并行会话看板（Session Command Board）

- 自动聚合全部工作区主对话（子专精折叠为角标并实时冒泡待授权/待回复提醒），支持 **实时状态视图（待办 / 进行中 / 待我处理 / 待验收 / 已完成）** 与 **分类检索视图** 一键切换，直接导出 Markdown 发版清单。

![双视图并行会话看板](docs/screenshots/05-session-board.png)

---

### 6. 浅色 / 深曜石双主题（Precision Minimalist Light & Dark）

- 全站内置浅色精密光感与 **深曜石暗色主题（Obsidian Dark `#0E1117`）**，高对比护眼配色与统一微光状态指示，适合长时间编码与多线并行调度。

![深曜石暗色主题](docs/screenshots/06-dark-theme.png)

---

## 技术架构

```text
AgentSymphony Desktop (Pure Rust · Tauri v2)
├── rust/src-tauri              # WebView2 桌面壳、原生文件/目录/通知 IPC、内嵌网关启动
├── rust/crates/epoch-server    # Axum HTTP REST + WebSocket 实时事件总线与会话路由
├── rust/crates/epoch-providers # Antigravity ACP / Codex CLI / OpenAI·Responses·Anthropic / WorkBuddy / MCP 池
├── rust/crates/epoch-orch      # SessionAssembly、动态编排协议、共享上下文、自适应超时与写互斥锁
├── rust/crates/epoch-core      # SQLite WAL 台账存储、工作区检索引擎、Git Worktree、Transcript 解析与规则同步
├── rust/crates/epoch-mcp       # 原生独立 MCP 二进制（多会话分页回查 + 中枢委派桥接 + 运维 MCP）
└── src/web                     # React 19 前端（esbuild 单文件打包至 dist/workbench.html）
```

---

## 下载安装（Windows x64）

普通用户无需安装 Node.js 或 Rust 环境，直接前往 **[GitHub Releases](https://github.com/NostalgicV/AgentSymphony/releases)** 下载开箱即用安装包：

- **Windows 安装向导（`*-setup.exe` / `*.msi`）**：双击一键安装，自动创建桌面/开始菜单快捷方式并支持标准卸载。
- **便携绿色免安装版（`*_windows_x64_portable.zip`）**：解压到任意目录，直接双击 `AgentSymphony.exe` 启动。

---

## 快速开始（从源码构建）

### 环境要求
- **Node.js** `>= 22.5`（用于打包前端与运行 JS 单测）
- **Rust** 工具链（stable）及 Windows MSVC 构建环境（用于编译纯 Rust 桌面端）
- 按需安装本地引擎：`Antigravity CLI (agy)`、`Codex CLI (codex)`，或直接配置 OpenAI / Anthropic / DeepSeek 等兼容 API Key。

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
| [English README (`README.md`)](README.md) | 英文主页与功能预览 |
| [项目与功能全景 (`docs/PROJECT_OVERVIEW.md`)](docs/PROJECT_OVERVIEW.md) | 产品定位与各功能模块详解 |
| [开发与架构指南 (`docs/DEVELOPMENT_GUIDE.md`)](docs/DEVELOPMENT_GUIDE.md) | 纯 Rust 6-Crate 架构、构建/发布流程、存储与前后端契约 |
| [编排器与多模型接入 (`docs/ORCHESTRATOR_AND_PROVIDERS.md`)](docs/ORCHESTRATOR_AND_PROVIDERS.md) | 中枢—专精协议设计、多供应商与 MCP 集成说明 |
| [接口与事件参考 (`docs/API_AND_EVENTS.md`)](docs/API_AND_EVENTS.md) | HTTP REST API 与 WebSocket 实时事件协议 |

---

## License

[MIT License](LICENSE)
