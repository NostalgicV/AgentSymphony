# Dev Epoch · Antigravity Studio — 项目与功能全景文档

> **项目名称**：`dev-epoch-workbench`（Dev Epoch · Antigravity Studio）
> **当前版本**：`1.0.0`（Pure-Rust Tauri v2 + SQLite WAL + React 19 单体桌面版）
> **更新日期**：2026-12-23

---

## 一、项目定位与核心价值

**Dev Epoch · Antigravity Studio** 是一款面向个人全栈研发与多模型并行协作的**本地桌面 AI 开发工作台**。

它把以下原本分散在多个 CLI、IDE 和终端窗口中的能力，统一收敛到一个启动极快、零常驻 Node 后台进程的纯 Rust 原生桌面应用中：

1. **多引擎统一对话**：同一界面原生驱动 **Antigravity CLI（ACP）**、**Codex CLI**、**OpenAI 兼容 API（DeepSeek / Ollama / LM Studio）**、**Anthropic Messages 中转站（AnyRouter 等）**、以及 **WorkBuddy 本机插件**。
2. **中枢—专精可视化编排**：支持配置多套面向不同任务类型与强度的 AI 编排器，中枢负责澄清需求、拆解派单与验收，只读调研/代码审查/重型编码/远程运维分别由对应专精模型隔离执行。
3. **研发脉络与可观测性**：将项目、迭代、分支/合并关系画布、实时会话看板、规则与提示词库、Token/上下文/多引擎剩余额度监控、Git Diff 审查与单文件回滚融为一体。

---

## 二、核心功能全景手册

### 1. 多引擎实时对话工作区（`src/web/chat-pane.mjs`）

- **流式展示与富文本渲染**（`markdown.mjs`）
  - 支持流式正文、可折叠思考链（`thinking`）、工具调用进度与输入/输出折叠卡片。
  - 文件路径链接自动识别文件类型图标（`.rs` / `.mjs` / `.java` / `.md` / 目录等），点击直接打开右侧**文件预览抽屉**并定位到指定行号（`#L10-L20`）。
  - 支持代码块高亮与一键复制、表格、任务列表；采用 `requestAnimationFrame` 增量合批与 60 条消息滑动窗口优化超长对话流畅度。
- **智能输入框与草稿持久化**（`composer-drafts.mjs`）
  - 支持粘贴/上传最多 4 张图片、`@` 模糊检索并引用工作区文件、`/` 快捷插入规则模板与提示词。
  - **跨对话草稿自动保留**：中途切换对话或功能模块时，未发送文字与附件不会丢失，并在侧边栏展示「草稿」标记。
  - **会话级配置持久化**：每个会话选择的模型、思考强度（Low / Medium / High / XHigh）与权限档位（Auto / Default）独立持久化在 `sessionPrefs[id].config`，重启或切换会话后自动同步给底层引擎。
- **运行中插话（Steering）与优雅打断**
  - 模型生成或等待审批期间不锁输入框：`Enter` 将新指令加入排队/热注入队列，`Ctrl+Enter` 立即打断当前轮次并改发。
  - 打断后优雅等待 ACP 取消落定并自动退避重试，避免 `the running prompt is being cancelled` 竞态报错。
- **交互式审批、提问与专精卡片**
  - **权限审批卡片**：支持解析命令摘要与「完整参数」展开；对专精会话的安全只读命令（引号感知切分，如 `git grep -E "a|b"`）与工作台内置只读 MCP（`wait_delegation` / `list_specialists` / `epoch_read`）自动放行，减少无效弹窗。
  - **AI 交互式提问卡片**：兼容 ACP `elicitation/create` 与 MCP `ask_user_question`，支持单选、多选与自由输入。
  - **内嵌专精委派卡片**：按 `parentTurnId` 精准锚定到对应轮次，展示实时状态、Token 消耗与耗时，点击「查看专精轮次 →」可进入专精实时对话，顶部提供「← 返回中枢」双向跳转。
- **工作区辅助与导出**
  - **轮次目录与全量搜索（`Ctrl+F`）**：快速定位任意历史轮次、工具批与委派记录。
  - **Git Diff 抽屉**：实时查看当前工作区变更文件数与增删行数，支持逐文件审查与单文件一键回滚。
  - **导出 Markdown 笔记**：通过原生系统保存对话框导出完整对话记录。
- **可观测性（Token / 上下文 / 剩余额度）**
  - 顶部汇总展示中枢 + 所有专精合并 Token 消耗（含输入、输出、缓存命中与推理 Token 明细，跨重启从 `turn-usage.json` 自动回填）。
  - 输入框内置圆形上下文窗口占用仪表盘（自动持久化与恢复）。
  - 一键查询多引擎剩余额度：Antigravity 配额分组、ChatGPT Codex 本地遥测限额、DeepSeek 账户余额、WorkBuddy 积分。

---

### 2. 侧边栏与工作区导航（`src/web/workbench.mjs`）

- **工作区分组与快速操作**：按本地目录聚合会话，支持折叠分组、目录内一键「+ 新建对话」、全局搜索与命令面板（`Ctrl+K`）。
- **轻量会话管理**：支持置顶、归档、重命名、删除、自定义分类与草稿标记。
- **专精委派树状折叠**：所有专精（Antigravity / Codex / OpenAI / WorkBuddy）子会话自动绑定父中枢工作区与 `delegatedFrom`，默认以紧凑内联徽标收纳在父对话行内（零额外占位行）；展开后按专精分组展示并带引擎徽标，单子会话支持一键直达。

---

### 3. 双视图会话看板（`src/web/board-view.mjs` & `src/shared/board-shared.mjs`）

针对单人多 AI 并行协作场景重设计的双视图看板：

1. **实时会话看板（默认）**
   - 自动聚合全部工作区的活跃会话，按真实运行状态分列（`进行中 / 待处理 / 待验收 / 已完成`），自动高亮等待审批、待回答或异常的会话。
   - 支持按工作区自定义分类（增/改/配色/排序/删除/重置）、手动拖拽改状态（写入 `boardStatus` 覆盖标记，避免轮询跳回）、填写一句话摘要与标签，快速定位历史对话续跑。
2. **轻量迭代计划视图**
   - 保留传统项目 → 迭代 → 任务维度，支持任务拖拽换列与排序、在任务下直接新建或绑定已有对话，便于发版整理与阶段复盘。

---

### 4. 分支关系画布、混合分叉与智能合并（`src/web/conversation-graph.mjs`）

- **泳道式 DAG 关系画布**
  - 按工作区泳道组织，支持 **项目 → 迭代 → 任务** 级联筛选，带平滑缩放/平移相机（`graph-camera.mjs`）与右侧来龙去脉检查器。
  - **视觉语义区分**：明确区分「原生分叉 / 历史快照分叉」「多会话合并汇聚」与「中枢—专精委派」三种关系边与节点样式。
- **混合分叉（弹窗命名）**（`fork-modal.mjs`）
  - 在对话轮次或分支画布节点点击分叉时弹出命名窗口，支持指定分支名称、目标与标签。
  - 最新轮次走原生 `session/fork`，历史轮次自动降级为截止轮次快照软分叉，互不干扰父对话。
- **多会话智能上下文合并**
  - 预检阶段自动计算源会话总字数并捕获工作区 Git Diff：
    - `<= 18,000 字`：走 **直注模式（`direct`）**，将清洗后的完整上下文直接写入 `handoff.md`。
    - `> 18,000 字`：自动切换 **蒸馏 + MCP 分页模式（`mcp`）**，保留核心要点与 `epoch_read(mergeId, sourceId, cursor)` 坐标，新会话按需分页回查原文。
  - 自动继承并去重所有源会话标签（`inheritedLabels`）。

---

### 5. AI 编排器与多模型协作（`src/web/orchestrator-view.mjs` & `orchestrator-canvas.mjs`）

- **多编排器可视化画布**
  - 支持创建多套独立编排器（内置 4 套预设：轻量速修 / 标准研发 / 深度攻坚 / 只读巡检），按任务类型与强度区分，支持一键克隆与预览中枢引导词。
  - 拖拽式画布连线中枢与各专精节点，可为每条连线单独配置触发条件（`whenToUse` / `whenNotToUse`）、优先级、执行模式与会话复用策略。
- **专精角色与供应商管理**
  - 专精角色支持绑定 `Antigravity` / `Codex CLI` / `OpenAI API` / `Anthropic API` / `WorkBuddy`，下拉列表直接展示所选供应商/引擎支持的全部模型与思考强度。
  - 供应商卡片内置一键模板（WorkBuddy 国内/国际、DeepSeek 官方、AnyRouter、通用 OpenAI、Ollama、LM Studio），支持连通性测试与自动拉取模型列表。
- **工程级安全与可靠性护栏**
  - 严格的 **2 层委派深度限制**（中枢 → 专精）与环路拦截。
  - **同仓库写互斥锁**（`WorkspaceWriteLocks`）：编码写任务自动串行保护，只读调研/审查支持并发。
  - **防雪球注册表**（`ActiveRunRegistry`）：禁止同一中枢对同一仓库重复派发同一专精，长任务自动返回 `running` / `already_running` 并由 `wait_delegation` 阻塞续等，支持随时真实中止（`cancel_delegation`）。
  - **全引擎 16 轮 Tool Calling 循环**：OpenAI / Anthropic / WorkBuddy 对话与专精均支持工作区只读检索工具、外部 Stdio MCP 工具、中枢派单工具与交互式提问。

---

### 6. 规则与提示词库 + 外部/内置 MCP（`src/web/rules-view.mjs`）

- **规则与提示词库**
  - 区分「全局/项目规则」与「提示词模板」，带 Token 预算监控与内置预设一键导入。
  - 支持将生效规则自动同步到目标仓库 `.agents/rules/dev-epoch-*.md`，并自动写入 `.git/info/exclude` 实现**零 Git 污染**；同时在首回合自动附加延迟规则/编排器资源块。
- **外部 MCP 统一托管**
  - 支持 Stdio / HTTP MCP 管理、标准 JSON 导入、一键读取本机 Codex `config.toml` 导入，敏感环境变量统一加密隔离在 `~/.dev-epoch-workbench/secrets.json`。
- **内置原生 Rust MCP（`epoch-mcp.exe`）**
  - `epoch-mcp merge`：提供 `epoch_read`、`ask_user_question`、`list_specialists`、`delegate_task`、`wait_delegation`。
  - `epoch-mcp aliyun --env prod|test|personal`：三环境硬隔离阿里云 Workbench 服务器运维 MCP，生产环境强制只读并内置高危命令拦截（`rm -rf`、`drop database` 等）。

---

## 三、功能演进历史（Vibe 迭代归档）

项目在完成初版后迁移至自身工作台内持续迭代，以下是 `Vibe` 工作区下全部核心迭代的演进脉络：

| 阶段 / 对话主题 | 核心交付内容 |
| :--- | :--- |
| **初版基线（`SeassionIDE`）** | Electron + Node + React 19 首版闭环：Antigravity ACP 流式对话、项目/迭代台账、规则库同步、基础分支图与单编排器。 |
| **分叉问题优化** | 分支画布直接支持发起分叉；新增分叉命名弹窗（`fork-modal.mjs`），统一原生分叉与历史快照软分叉体验。 |
| **对话输入框优化** | 新增跨会话草稿持久化（`composer-drafts.mjs`）与会话级模型/思考强度/模式持久化（`sessionPrefs.config`），切换页面不再丢失输入与配置。 |
| **编排器优化** | 升级为多编排器可视化拖拽画布（`orchestrator-canvas.mjs`），支持多套强度模板、连线级路由策略覆写与真实模型下拉选择。 |
| **对话展示优化** | 重构 Markdown 渲染器（文件类型图标链接、行号预览、表格/任务列表）、思考与工具时间线、审批/提问卡片与长对话性能优化。 |
| **编排器对话问题** | 完善专精只读安全命令白名单、防雪球写互斥锁、115s 分段等待机制与多引擎会话复用。 |
| **侧边栏优化** | 收起态专精委派改为父行内联计数徽标（零额外行高），优化悬停交互与展开态树状视觉层级。 |
| **分支画布优化** | 在泳道关系画布中明确区分「分叉子对话」与「专精委派对话」的节点/连线语义与检查器展示。 |
| **对话看板** | 重构为双视图看板（实时 AI 会话调度台 + 轻量迭代计划），支持工作区自定义分类、手动状态覆盖与快速历史回溯。 |
| **架构优化（纯 Rust 迁移）** | 完成 **Tauri v2 + 6-Crate Pure-Rust 单体后端 + SQLite WAL + React 19 性能优化**，彻底移除常驻 Node Worker，并 100% 对齐全部功能与前后端契约。 |
