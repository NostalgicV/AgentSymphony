<p align="center">
  <img src="assets/agentsymphony-banner.png" width="440" alt="AgentSymphony Logo" />
</p>

<p align="center">
  <strong>Conduct Models. Ship in Harmony.</strong><br/>
  Local-First Rust (Tauri v2) Multi-Model AI Coding &amp; Orchestration Workbench · 即插即用的多模型交响编排桌面工作台
</p>

<p align="center">
  <a href="https://github.com/NostalgicV/AgentSymphony/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/NostalgicV/AgentSymphony?style=flat-square&color=4f46e5" /></a>
  <img alt="Rust" src="https://img.shields.io/badge/Rust-Tauri%20v2%20%2B%20Axum-4f46e5?style=flat-square" />
  <img alt="React" src="https://img.shields.io/badge/UI-React%2019%20%2B%20Precision%20Minimalist-0ea5e9?style=flat-square" />
  <img alt="Storage" src="https://img.shields.io/badge/Storage-SQLite%20WAL-10b981?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" />
</p>

<p align="center">
  <strong>English</strong> &nbsp;|&nbsp; <a href="README.zh-CN.md">简体中文</a>
</p>

---

**AgentSymphony** is a **local-first, multi-model AI coding and orchestration desktop workbench** built on a **pure-Rust monolithic backend (Tauri v2 + Axum + SQLite WAL)** and **React 19**.

It breaks the rigid "one conversation locked to one model" workflow by uniting **Antigravity CLI (Gemini ACP)**, **Codex CLI (ChatGPT subscription)**, **OpenAI / Responses / Anthropic APIs**, and **WorkBuddy** inside a single lightweight native binary—zero persistent Node.js daemons, embedded HTTP/WebSocket gateway, native Rust MCP server, and WebView2 desktop shell. Switch seamlessly between **solo model execution** and **multi-specialist orchestration** right inside the same conversation thread.

---

## Key Features & Screenshots

### 1. Multi-Engine Live Chat, Parallel Specialist Delegation & `#Specialist` Direct Borrow

- **Streamlined Two-Line Header & Floating Command Dock**: Keep focus on title, category, and live assembly status with subtle monospace workspace path, active rules, and shared context board underneath. Supports multimodal image paste, `@file` mentions, `/` prompt templates, mid-turn message queueing, and graceful interrupt-steering.
- **Live Specialist Cards & Assembly Timeline**: Inline **assembly change dividers** record every mid-thread switch directly in the conversation stream. Track Codex, Gemini, and API specialists via color-coded cards with **Git Worktree isolation status**, elapsed time, acceptance checklist progress, and per-model token attribution.
- **`#Specialist` Single-Turn Borrow**: Even in pure single-model mode, type `#specialist` in the composer to borrow any specialist for a single turn—live delegation progress streams inline and results flow back to your primary brain without mutating your session assembly.

![Multi-Engine Live Chat & Specialist Delegation](docs/screenshots/01-chat-orchestration.png)

---

### 2. Dynamic Model Assembly Workbench (Plug-and-Play · Compaction-Proof)

- **Hot-Swap Primary Brain In-Place**: Switch primary engine (`Antigravity / Codex CLI / OpenAI / Anthropic / DeepSeek`), model, and reasoning effort mid-conversation without opening a new thread, with explicit local capability badges (`Workspace Read/Write` vs `Read-Only + MCP`).
- **Three-Mode Specialist Rack**:
  - **Solo (`off`)**: Unload all specialists in one click while keeping completed specialist findings in context;
  - **Orchestrator Preset (`preset`)**: Toggle individual routes, attach extra ad-hoc specialists, or override per-specialist model / reasoning effort / timeout scoped only to the current session;
  - **Custom Assembly (`custom`)**: Mix and match any specialists freely and save the combination as a reusable global orchestrator preset in one click.
- **Compaction-Proof High-Priority Anchors**: Enforces current assembly boundaries across long conversations via top-level `system` prompts (OpenAI/Anthropic), per-turn `-c developer_instructions` (Codex CLI), and cleanly stripped ACP embedded resources (`dev-epoch://assembly-state.md`) on Antigravity.

![Dynamic Model Assembly Workbench](docs/screenshots/02-session-assembly.png)

---

### 3. Visual Multi-Orchestrator Canvas

- Design and manage multiple task-specific orchestrators (**Standard Dev / Quick Fix / Deep Architecture / Read-Only Ops Triage**) on an interactive node canvas with color-coded read-only research routes (teal) and write-capable coding routes (amber).
- Built-in **per-repository write mutex locks**, **Git Worktree parallel coding isolation**, **adaptive dynamic timeouts with activity-based auto-extension**, **quote-aware read-only shell whitelisting**, and **anti-snowball delegation guards**.

![Visual Multi-Orchestrator Canvas](docs/screenshots/03-orchestrator-canvas.png)

---

### 4. Branch Lineage & Specialist Satellite DAG Canvas

- Fork any conversation from any historical turn with custom naming (hybrid native fork + snapshot fallback). The swimlane DAG canvas clearly separates **primary fork branches** from collapsible **specialist delegation satellite rails**, complete with a minimap, lineage inspector, and **smart multi-session context merge** (direct injection or distilled `handoff.md` with paginated MCP transcript lookup).

![Branch Lineage & Specialist Satellite DAG Canvas](docs/screenshots/04-branch-canvas.png)

---

### 5. Dual-View Parallel Session Command Board

- Automatically aggregates primary conversation threads across all workspaces (folding child delegations into badges while bubbling approval/input alerts up to parent cards). Toggle between **Live Status View (`Backlog / Running / Needs Attention / Review / Done`)** and **Category & Search View**, and export Markdown release summaries in one click.

![Dual-View Parallel Session Command Board](docs/screenshots/05-session-board.png)

---

### 6. Precision Minimalist Light & Obsidian Dark Themes

- Built-in **Precision Minimalist Light** (`#F8F9FB` / `#F4F5F8`) and **Obsidian Dark** (`#0E1117`) themes with crisp 1px hairlines, tabular monospace telemetry, and cohesive status accents designed for long engineering sessions.

![Obsidian Dark Theme](docs/screenshots/06-dark-theme.png)

---

## Architecture

```text
AgentSymphony Desktop (Pure Rust · Tauri v2)
├── rust/src-tauri              # WebView2 desktop shell, native file/folder/notification IPC, embedded gateway launcher
├── rust/crates/epoch-server    # Axum HTTP REST API + WebSocket live event bus & session router
├── rust/crates/epoch-providers # Antigravity ACP / Codex CLI / OpenAI·Responses·Anthropic / WorkBuddy / MCP pool
├── rust/crates/epoch-orch      # SessionAssembly, dynamic hub protocols, shared context board, adaptive timeout & write locks
├── rust/crates/epoch-core      # SQLite WAL ledger store, workspace search, Git Worktree, transcript parser & rules sync
├── rust/crates/epoch-mcp       # Standalone native Rust MCP binary (paginated merge reader, hub delegation bridge & ops MCP)
└── src/web                     # React 19 frontend (bundled via esbuild into a single dist/workbench.html)
```

---

## Download & Install (Windows x64)

No Node.js or Rust toolchain required for end users — grab a prebuilt package from **[GitHub Releases](https://github.com/NostalgicV/AgentSymphony/releases)**:

- **Windows Installer (`*-setup.exe` / `*.msi`)**: One-click installation wizard with Desktop & Start Menu shortcuts and clean uninstaller.
- **Portable Archive (`*_windows_x64_portable.zip`)**: Unzip anywhere and double-click `AgentSymphony.exe` directly.

---

## Quick Start (Build from Source)

### Prerequisites
- **Node.js** `>= 22.5` (for frontend bundling and JS unit tests)
- **Rust** toolchain (`stable`) + Windows MSVC build tools (for compiling the native Rust desktop app)
- Optional local engines: `Antigravity CLI (agy)`, `Codex CLI (codex)`, or any OpenAI / Anthropic / DeepSeek compatible API key.

### Build & Run

```powershell
# 1. Install frontend build dependencies
npm install

# 2. Bundle single-file frontend dist/workbench.html (~1s after editing src/web/*)
npm run build

# 3. Run full Rust unit test suite
node scripts/cargo-run.mjs test --offline

# 4. Build Release desktop binaries (Tauri v2 + epoch-server + epoch-mcp)
node scripts/cargo-run.mjs build --release --offline

# 5. Launch the native desktop app, or create Windows Desktop & Start Menu shortcuts
npm run desktop:rust
npm run install:shortcuts
```

### Useful Development Commands

```powershell
# Offline demo mode (no live LLM quota consumed)
npm run desktop:rust:demo

# Run standalone pure-Rust HTTP + WebSocket server only
npm run server:rust

# Run JS frontend & core regression tests
node --test test/board.test.mjs test/markdown.test.mjs test/progress-timeline.test.mjs test/acp-runtime.test.mjs
```

---

## Documentation

| Document | Description |
| :--- | :--- |
| [中文主页 (`README.zh-CN.md`)](README.zh-CN.md) | Complete Chinese README with feature walkthroughs |
| [Project Overview (`docs/PROJECT_OVERVIEW.md`)](docs/PROJECT_OVERVIEW.md) | Full product handbook and module breakdown |
| [Development & Architecture Guide (`docs/DEVELOPMENT_GUIDE.md`)](docs/DEVELOPMENT_GUIDE.md) | Pure-Rust 6-crate architecture, build/release workflow, storage & API contracts |
| [Orchestrator & Providers (`docs/ORCHESTRATOR_AND_PROVIDERS.md`)](docs/ORCHESTRATOR_AND_PROVIDERS.md) | Hub-specialist protocol design, provider routing & MCP integration |
| [API & Events Reference (`docs/API_AND_EVENTS.md`)](docs/API_AND_EVENTS.md) | HTTP REST endpoints and real-time WebSocket event schema |

---

## License

[MIT License](LICENSE)
