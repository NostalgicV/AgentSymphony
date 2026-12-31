// Migrated from dsh-dev-epoch (MIT). No DSH runtime is required.
import * as React from 'react';
import { bridge, subscribeEvents } from './bridge.mjs';
import { listWorkspaces,workspaceOf as sessionWorkspace,sameWorkspace } from '../core/workspaces.mjs';
import { MergeConversationModal, MergeHistoryModal, MergeSources } from './context-merge.mjs';
import { MergeLineageButton, MergeLineageView, MergeLineageBoundary } from './merge-lineage.mjs';
import { mergeLineageIndex } from '../core/merge-lineage.mjs';
import { ConversationGraph } from './conversation-graph.mjs';
import { compareTaskOrder } from '../core/task-order.mjs';
import { isLiveSessionKey } from '../shared/session-id.mjs';
import { StudioSelect } from './studio-select.mjs';
import { ForkSessionModal, countChildForks, suggestForkTitle } from './fork-modal.mjs';
import { DualBoardView } from './board-view.mjs';
import { getCategories, getSessionCategoryIds, resolveCategory, cleanTags, hexToRgba, UNCATEGORIZED_ID, UNCATEGORIZED_META } from '../shared/board-shared.mjs';
const h = React.createElement;
/**
 * 带悬停反馈的元素工厂：可点元素自动打上 `data-de-click`，让注入的样式表接管 hover。
 * 内联样式表达不了 `:hover` —— 没有悬停反馈是最"AI 生成"的观感特征，这里统一补上。
 */
const clickable = (type, props, ...children) =>
	React.createElement(type, props?.onClick === undefined ? props : { "data-de-click": "1", ...props }, ...children);

const NS = "dsh-dev-epoch";
const API = "/api/dev-epoch";
const LOG = "[dev-epoch]";
const PANEL_ID = NS;

const STATUSES = [
	{ id: "open", zh: "打开", en: "Open" },
	{ id: "review", zh: "评审", en: "Review" },
	{ id: "coding", zh: "编码", en: "Coding" },
	{ id: "integration", zh: "联调", en: "Integration" },
	{ id: "testing", zh: "测试", en: "Testing" },
	{ id: "release", zh: "上线", en: "Release" },
];
const STATUS_ZH = { open: "打开", review: "评审", coding: "编码", integration: "联调", testing: "测试", release: "上线" };

const ZH = {
	statusName: "状态名称",
	addStatusHint: "新增一个看板状态列",
	addStatus: "新增状态",
	columnMenu: "编辑状态列",
	statusColor: "状态颜色",
	moveUp: "向前移动",
	moveDown: "向后移动",
	removeStatus: "删除状态列，任务移到首列",
	panelTitle: "迭代",
	tabHome: "首页",
	tabCanvas: "画布",
	tabBoard: "会话看板",
	homeSubtitle: "工作区、迭代与任务的全局概览",
	statWorkspaces: "工作区",
	statVersions: "迭代",
	statVersionsHint: "进行中 {n}",
	statTasks: "需求任务",
	statTasksHint: "已完成 {n}",
	statConversations: "对话",
	statConversationsHint: "已绑定 {n}",
	statUnbound: "未绑定对话",
	statUnboundHint: "点「画布」可以挑一条挂到迭代上",
	homeStatusTitle: "任务状态分布",
	homeWorkspacesTitle: "工作区",
	homeWorkspacesEmpty: "还没有工作区。在左侧栏开一个新会话，或到「画布」里绑定一次。",
	homeVersionsTitle: "迭代",
	homeVersionsEmpty: "还没有迭代。点下面的「新建迭代」开始。",
	homeRecentTitle: "最近的对话",
	homeRecentEmpty: "还没有对话。",
	openCanvas: "打开画布",
	versionActive: "进行中",
	versionDone: "已完成",
	tasksUnit: "任务",
	conversationsUnit: "对话",
	noVersionYet: "还没有迭代",
	recentUnbound: "未绑定",
	quickCreate: "新建迭代",
	homeOrphanVersions: "未归类",
	boundTo: "挂载于",
	back: "返回会话",
	refresh: "刷新",
	loading: "加载中…",
	loadFailed: "加载失败：",
	emptyCanvas: "还没有对话。去左侧栏开一个新会话，它会出现在这里。",
	emptySessions: "没有匹配的对话。",
	createVersion: "新建迭代",
	projectPath: "项目路径（工作区根）",
	moveHint: "选另一个项目 = 在这本台账里把它移过去（会话文件仍留在原目录，不复制、不删除）",
	cwdDiffers: "原目录",
	useProject: "用这个目录",
	versionId: "版本号 / 迭代号",
	versionName: "显示名",
	versionNote: "备注",
	submit: "保存",
	cancel: "取消",
	bind: "绑定",
	bindTitle: "把这条对话挂到迭代 / 任务",
	bindHint: "选项目、迭代与需求任务，保存后它会出现在看板上。",
	labels: "标签（逗号分隔）",
	unbind: "解除绑定",
	openInChat: "在会话中打开",
	openConversation: "查看对话",
	openBoard: "查看迭代",
	collapse: "收起分支",
	expand: "展开分支",
	branchFrom: "从本轮结束处分叉",
	branchTitle: "从本轮结束处分叉",
	branchNameHint: "给新分支起个名字。子对话会保留本轮所有消息，不包含后续轮次。",
	branchNamePlaceholder: "分支名字",
	branchConfirm: "创建分支",
	branchFailed: "分叉失败：",
	branchWord: "分支",
	branching: "分叉中…",
	branchHint: "保留到本轮结束，之后两边各自继续。",
	inheritedDivider: "以上是从父对话继承的上下文",
	noBinding: "未绑定",
	bound: "已绑定",
	storePath: "数据文件",
	newTask: "新建需求任务",
	taskTitle: "需求任务名",
	noTasks: "这一列还没有任务",
	noVersions: "还没有迭代，先新建一个",
	conversationsOf: "对话",
	emptyConversations: "这个任务还没有对话",
	attachExisting: "挂一条已有对话",
	renameTitle: "重命名对话",
	renameHint: "改的是这条对话在宿主里的真标题 —— 画布、侧栏、会话头会同时变。",
	renameEmpty: "标题不能为空",
	renameFailed: "重命名失败：",
	renameUnavailable: "宿主没有提供可用的重命名接口",
	rename: "重命名",
	renaming: "保存中…",
	labelFilter: "标签",
	filterByLabel: "按标签筛选",
	clearLabelFilter: "取消这个标签筛选",
	clearFilter: "全部清除",
	labelColor: "标签颜色",
	noLabels: "还没有标签",
	running: "运行中",
	idle: "空闲",
	cold: "未接入（只存在磁盘）",
	openInHarnessHint: "在宿主里打开这条会话（可以直接继续聊）",
	branchView: "在插件里看对话内容 / 选分叉点",
	branchCount: "个分支",
	expandBranch: "展开分支",
	collapseBranch: "收起分支",
	forkedFrom: "由其他对话分叉而来",
	newConversation: "新建对话",
	creating: "创建中…",
	createConversationFailed: "新建对话失败：",
	noSessionService: "尚未连接 Antigravity CLI，请检查连接状态或点击重连。",
	newConversationHint: "在当前工作区创建 Antigravity 对话并绑定到这个任务",
	pickSession: "选一条对话…",
	pickConversation: "选择对话",
	forTask: "挂到任务：",
	searchConversationHint: "按对话名或标签搜索…",
	noConversationMatch: "没有匹配的对话",
	pickOneFirst: "先在上面选一条对话",
	modeBind: "绑定这条对话",
	modeBindHint: "把这条对话直接挂到当前任务上（会话本身不动，只是多一个归属）。",
	modeFork: "分叉并绑定",
	modeForkHint: "以这条对话为父新建一个分支，然后把这个分支挂到当前任务上，父对话不受影响。",
	forkFailed: "分叉失败：",
	zoomIn: "放大",
	zoomOut: "缩小",
	zoomReset: "复位",
	panHint: "拖动空白处平移画布，滚轮上下移动，Shift+滚轮左右移动",
	workspace: "工作区",
	allWorkspaces: "全部工作区",
	hideActions: "收起按钮",
	showActions: "展开按钮",
	actionsCollapsedHint: "按钮已收起，鼠标移到对话行上逐个显示",
	plusBranch: "个分支",
	messageCount: "条消息",
	deleteTask: "删除任务",
	confirmDelete: "确认删除",
	deletingTask: "删除中…",
	confirmDeleteTask: "删除这个任务？挂在它上面的对话只会解除关联，对话本身不动。",
	renameTask: "重命名任务",
	renameTaskTitle: "重命名需求任务",
	renameTaskHint: "只改这条任务的名字，状态、所属迭代和挂在上面的对话都不动。",
	renameTaskEmpty: "任务名不能为空",
	renameTaskFailed: "重命名任务失败：",
	unlink: "解除关联",
	unlinkHint: "把这条对话从这个任务上摘掉（对话本身、它与迭代的绑定都不动）",
	unlinkDone: "已解除该对话与任务的关联",
	untitled: "（无标题）",
};
const EN = {
	statusName: "Status name",
	addStatusHint: "Add a board column",
	addStatus: "Add status",
	columnMenu: "Edit column",
	statusColor: "Status color",
	moveUp: "Move earlier",
	moveDown: "Move later",
	removeStatus: "Remove column; move tasks to first column",
	panelTitle: "Iterations",
	tabHome: "Home",
	tabCanvas: "Canvas",
	tabBoard: "Board",
	homeSubtitle: "Workspaces, iterations and tasks at a glance",
	statWorkspaces: "Workspaces",
	statVersions: "Iterations",
	statVersionsHint: "{n} active",
	statTasks: "Tasks",
	statTasksHint: "{n} done",
	statConversations: "Conversations",
	statConversationsHint: "{n} attached",
	statUnbound: "Unattached",
	statUnboundHint: "Pick one in Canvas to attach it",
	homeStatusTitle: "Tasks by status",
	homeWorkspacesTitle: "Workspaces",
	homeWorkspacesEmpty: "No workspaces yet. Start a conversation in the sidebar, or attach one in Canvas.",
	homeVersionsTitle: "Iterations",
	homeVersionsEmpty: "No iterations yet — create one below.",
	homeRecentTitle: "Recent conversations",
	homeRecentEmpty: "No conversations yet.",
	openCanvas: "Open canvas",
	versionActive: "active",
	versionDone: "done",
	tasksUnit: " tasks",
	conversationsUnit: " conversations",
	noVersionYet: "no iteration yet",
	recentUnbound: "unattached",
	quickCreate: "New iteration",
	homeOrphanVersions: "Unassigned",
	boundTo: "attached to",
	back: "Back",
	refresh: "Refresh",
	loading: "Loading…",
	loadFailed: "Failed: ",
	emptyCanvas: "No conversations yet. Start one from the sidebar and it shows up here.",
	emptySessions: "No matching conversation.",
	createVersion: "New iteration",
	projectPath: "Project path (workspace root)",
	moveHint: "Picking another project moves it in this ledger (the session file stays where it is — nothing is copied or deleted)",
	cwdDiffers: "original folder",
	useProject: "Use this folder",
	versionId: "Version / iteration id",
	versionName: "Display name",
	versionNote: "Note",
	submit: "Save",
	cancel: "Cancel",
	bind: "Attach",
	bindTitle: "Attach this conversation",
	bindHint: "Pick a project, iteration and requirement task.",
	labels: "Labels (comma separated)",
	unbind: "Detach",
	openInChat: "Open in chat",
	openConversation: "Open conversation",
	openBoard: "Open iteration",
	collapse: "Collapse branches",
	expand: "Expand branches",
	branchFrom: "Branch from here",
	branchTitle: "Branch from here",
	branchNameHint: "Name the branch. It retains this entire turn and excludes later turns.",
	branchNamePlaceholder: "Branch name",
	branchConfirm: "Create branch",
	branchFailed: "Branch failed: ",
	branchWord: "branch",
	branching: "Branching…",
	branchHint: "Retain history through the end of this turn.",
	inheritedDivider: "Inherited context from the parent conversation",
	noBinding: "unattached",
	bound: "attached",
	storePath: "Data file",
	newTask: "New task",
	taskTitle: "Task name",
	noTasks: "Nothing in this column",
	noVersions: "No iterations yet",
	conversationsOf: "Conversations",
	emptyConversations: "No conversation on this task",
	attachExisting: "Attach an existing conversation",
	renameTitle: "Rename conversation",
	renameHint: "Renames the session's real title in the host — canvas, sidebar and header all change.",
	renameEmpty: "The title must not be empty",
	renameFailed: "Rename failed: ",
	renameUnavailable: "The host exposes no usable rename API",
	rename: "Rename",
	renaming: "Saving…",
	labelFilter: "Labels",
	filterByLabel: "Filter by label",
	clearLabelFilter: "Remove this label filter",
	clearFilter: "Clear all",
	labelColor: "Label colour",
	noLabels: "No labels yet",
	running: "Running",
	idle: "Idle",
	cold: "Not loaded",
	openInHarnessHint: "Open this conversation in the host (keeps chatting there)",
	branchView: "Inspect messages / pick a fork point here",
	branchCount: "branches",
	expandBranch: "Expand branches",
	collapseBranch: "Collapse branches",
	forkedFrom: "Forked from another conversation",
	newConversation: "New conversation",
	creating: "Creating…",
	createConversationFailed: "Could not create the conversation: ",
	noSessionService: "The host exposes no sessions service, so a new conversation cannot be created (try refreshing)",
	newConversationHint: "Write an initial message, create the desktop chat and bind it to this task",
	pickSession: "Pick a conversation…",
	pickConversation: "Pick a conversation",
	forTask: "Attach to task: ",
	searchConversationHint: "Search by title or label…",
	noConversationMatch: "No matching conversation",
	pickOneFirst: "Pick a conversation above first",
	modeBind: "Attach this conversation",
	modeBindHint: "Attach the conversation to this task as-is (the session itself is untouched — it just gains an owner).",
	modeFork: "Fork and attach",
	modeForkHint: "Fork a new branch off this conversation, then attach the branch to this task. The source stays untouched.",
	forkFailed: "Fork failed: ",
	zoomIn: "Zoom in",
	zoomOut: "Zoom out",
	zoomReset: "Reset",
	panHint: "Drag empty space to pan, wheel to scroll, Shift+wheel for sideways",
	workspace: "Workspace",
	allWorkspaces: "All workspaces",
	hideActions: "Hide buttons",
	showActions: "Show buttons",
	actionsCollapsedHint: "Buttons hidden — hover a row to reveal them",
	plusBranch: " branches",
	messageCount: " messages",
	deleteTask: "Delete task",
	confirmDelete: "Confirm delete",
	deletingTask: "Deleting…",
	confirmDeleteTask: "Delete this task? Conversations stay, only the link is removed.",
	renameTask: "Rename task",
	renameTaskTitle: "Rename requirement task",
	renameTaskHint: "Renames only this task — status, iteration and its conversations are untouched.",
	renameTaskEmpty: "The task name must not be empty",
	renameTaskFailed: "Rename failed: ",
	unlink: "Unlink",
	unlinkHint: "Detach this conversation from the task (the conversation and its iteration binding stay)",
	unlinkDone: "Conversation detached from this task",
	untitled: "(untitled)",
};

let dict = ZH;
const t = (key) => dict[key] ?? key;
/**
 * 当前生效的任务状态清单（看板列的唯一来源）。
 * 后端的 `store.statuses` 才是真源：可改名、可加列、可删列、可调序；
 * `STATUSES` / `STATUS_ZH` 只是"从没改过"时的内置种子（还带英文名，便于 i18n）。
 */
let statusList = STATUSES.map((item) => ({ id: item.id, name: "", color: "" }));
function setStatusList(next) {
	const list = Array.isArray(next) ? next : [];
	statusList = list.length > 0 ? list.map(item=>({...item,name:item.name || '',color:item.color || ''})) : STATUSES.map((item) => ({ id: item.id, name: "", color: "" }));
}
const builtinStatus = (id) => STATUSES.find((item) => item.id === id);
const statusLabel = (id) => {
	const entry = statusList.find((item) => item.id === id);
	if (entry !== undefined && entry.name !== "") return entry.name;
	const builtin = builtinStatus(id);
	if (builtin !== undefined) return dict === EN ? builtin.en : builtin.zh;
	return entry?.name || id;
};

/* ── 样式 ──
 * 一律优先吃宿主的设计 token（`--epoch-*` / `--epoch-*`），回落值只是兜底：
 *  · 颜色走 alias 语义色（label-primary / border-l2 / bg-layer-1…），浅色深色自动跟随；
 *  · 圆角、字号、字体也取宿主尺度，避免"插件自造一套视觉语言"；
 *  · 边框用 0.5px hairline，不是到处 1px 灰线 —— 这是"像原生"和"像 AI 生成"最直观的差别。
 */
const token = (name, fallback) => `var(${name}, ${fallback})`;
const T = {
	text: token("--epoch-alias-label-primary", "currentColor"),
	textSecondary: token("--epoch-alias-label-secondary", "rgba(127,127,127,0.9)"),
	textTertiary: token("--epoch-alias-label-tertiary", "rgba(127,127,127,0.72)"),
	caption: token("--epoch-alias-label-caption", "rgba(127,127,127,0.6)"),
	surface: token("--epoch-alias-bg-layer-1", "rgba(127,127,127,0.05)"),
	surface2: token("--epoch-alias-bg-layer-2", "rgba(127,127,127,0.08)"),
	surface3: token("--epoch-alias-bg-layer-3", "rgba(127,127,127,0.12)"),
	elevated: token("--epoch-surface-elevated", "#ffffff"),
	backdrop: token("--epoch-alias-bg-overlay", "rgba(0,0,0,0.28)"),
	base: token("--epoch-alias-bg-base", "transparent"),
	border: token("--epoch-alias-border-l2", "rgba(127,127,127,0.22)"),
	borderStrong: token("--epoch-alias-border-l3", "rgba(127,127,127,0.34)"),
	hairline: token("--epoch-hairline-width", "0.5px"),
	brand: token("--epoch-alias-brand-primary", "rgba(64,140,255,1)"),
	brandText: token("--epoch-alias-brand-text", "rgba(64,140,255,1)"),
	hover: token("--epoch-alias-interactive-bg-hover", "rgba(127,127,127,0.10)"),
	active: token("--epoch-alias-interactive-bg-active", "rgba(127,127,127,0.16)"),
	radiusSm: token("--epoch-radius-sm", "6px"),
	radiusMd: token("--epoch-radius-md", "8px"),
	radiusLg: token("--epoch-radius-lg", "10px"),
	fontText: token("--epoch-font-family-text", "inherit"),
	fontCode: token("--epoch-font-family-code", "ui-monospace, Consolas, monospace"),
};
const C = {
	bg: T.surface,
	muted: T.textSecondary,
	line: T.border,
	text: T.text,
	accent: token("--epoch-alias-interactive-bg-hover-accent", "rgba(64,140,255,0.10)"),
	accentStrong: token("--epoch-alias-button-ghost-active-border", "rgba(64,140,255,0.45)"),
	warn: token("--epoch-alias-state-warn-label", "rgba(245,166,35,0.9)"),
	bad: "rgba(236,19,19,0.9)",
	ok: "rgba(34,197,94,0.9)",
};

/* ── 配色系统 ──
 *  · 任务状态色：固定含义，全局一致（首页堆叠条 / 看板列 / 卡片 / 标签都用它）；
 *  · 工作区色：按路径做稳定哈希，同一工作区在任何地方都是同一个色 —— 靠颜色就能认出"这条属于哪个项目"。
 * 都用 `rgb` 三元组 + 运行时拼 alpha，深色/浅色主题下都不会糊成一片。
 */
const STATUS_RGB = {
	open: "148,163,184",
	review: "245,158,11",
	coding: "99,102,241",
	integration: "139,92,246",
	testing: "16,185,129",
	release: "6,182,212",
};
const WS_PALETTE = [
	"99,102,241",
	"16,185,129",
	"139,92,246",
	"245,158,11",
	"236,72,153",
	"6,182,212",
	"249,115,22",
	"100,116,139",
];
const STATUS_COLORS = Object.fromEntries(Object.entries(STATUS_RGB).map(([id, rgb]) => [id, `rgba(${rgb},0.85)`]));
/** 自定义状态（用户新加的列）没指定颜色时，按 id 哈希从这套色里取。 */
const EXTRA_STATUS_PALETTE = ["99,102,241", "16,185,129", "139,92,246", "245,158,11", "236,72,153", "6,182,212", "249,115,22", "100,116,139"];
/**
 * 某个状态的颜色（"r,g,b"）：用户在 store 里指定的色 > 内置语义色 > 按 id 哈希。
 * 这样自定义列也能有稳定、互不相同的颜色。
 */
const statusRgb = (id) => {
	const entry = statusList.find((item) => item.id === id);
	const custom = entry !== undefined && typeof entry.color === "string" && entry.color !== "" ? hexToRgb(entry.color) : null;
	if (custom !== null) return custom;
	return STATUS_RGB[id] ?? EXTRA_STATUS_PALETTE[hashString(id) % EXTRA_STATUS_PALETTE.length];
};
const rgbOf = (rgb, alpha) => `rgba(${rgb},${alpha})`;
function hashString(value) {
	const text = String(value ?? "");
	let hash = 0;
	for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) | 0;
	return Math.abs(hash);
}
/** 同一个工作区永远同一个颜色（跨视图、跨刷新都稳定）。 */
const workspaceRgb = (path) => WS_PALETTE[hashString(path) % WS_PALETTE.length];

/* ── 标签配色 ──
 * 标签是用户自己起的名词（"支付""重构""线上事故"），所以：
 *  · 没登记过颜色 ⇒ 按名字哈希从调色板取，同名永远同色；
 *  · 用户在界面上改过 ⇒ 用 store.labelColors 里的 #rrggbb（唯一真源在后端）。
 * 颜色统一转成 "r,g,b" 三元组，与状态色 / 工作区色共用 rgbOf() 拼 alpha。
 */
const LABEL_PALETTE = [
	"64,140,255",
	"46,190,120",
	"148,108,255",
	"245,166,35",
	"236,96,150",
	"32,176,190",
	"255,122,72",
	"124,180,60",
	"120,144,255",
	"196,120,60",
];
/** #rgb / #rrggbb → "r,g,b"；非法值返回 null。 */
function hexToRgb(hex) {
	if (typeof hex !== "string") return null;
	const value = hex.trim().replace(/^#/, "");
	if (/^[0-9a-f]{3}$/i.test(value)) {
		return value
			.split("")
			.map((ch) => parseInt(`${ch}${ch}`, 16))
			.join(",");
	}
	if (/^[0-9a-f]{6}$/i.test(value)) {
		return [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16)).join(",");
	}
	return null;
}
/** 自定义色表（由 App 在拿到 /state 后灌进来；没灌也能跑）。 */
let labelColorOverrides = {};
function setLabelColors(next) {
	labelColorOverrides = next !== null && typeof next === "object" ? next : {};
}
/** 某个标签的颜色（"r,g,b"）：自定义优先，否则按名字哈希。 */
function labelRgb(label) {
	const custom = hexToRgb(labelColorOverrides[label]);
	return custom ?? LABEL_PALETTE[hashString(label) % LABEL_PALETTE.length];
}
/** 标签胶囊：底色淡、边框稍深，与状态胶囊区分开（方角 vs 圆角）。 */
const labelChipStyle = (label) => {
	const rgb = labelRgb(label);
	return {
		fontSize: "11px",
		padding: "1px 6px",
		borderRadius: T.radiusSm,
		whiteSpace: "nowrap",
		background: rgbOf(rgb, 0.16),
		border: `1px solid ${rgbOf(rgb, 0.42)}`,
		color: rgbOf(rgb, 1),
	};
};
/** 一条会话的主标签色（第一个标签）；没有标签就退回工作区色。 */
function primaryLabelRgb(binding, session) {
	const first = Array.isArray(binding?.labels) ? binding.labels[0] : undefined;
	if (typeof first === "string" && first !== "") return labelRgb(first);
	return workspaceRgb(binding?.project ?? session?.cwd ?? "");
}

/* ── 标识（marker）：一个标识 = 一个带色图标，文字只进 tooltip ──
 * 画布一行里混着三类信息（项目·迭代 / 标签 / 需求任务），用文字胶囊会互相冒充；
 * 这里改成**三种不同图标 + 各自的颜色**，同类多个就用多个不同颜色的图标：
 *   ▤ 项目·迭代（工作区色）  # 标签（标签自己的颜色）  ◆ 需求任务（任务状态色）
 */
const MARKER_GLYPH = { scope: "▤", label: "#", task: "◆", branch: "⑂" };
const markerStyle = (rgb) => ({
	width: "16px",
	height: "16px",
	lineHeight: "15px",
	textAlign: "center",
	fontSize: "11px",
	fontWeight: 700,
	borderRadius: "4px",
	flexShrink: 0,
	color: rgbOf(rgb, 1),
	background: rgbOf(rgb, 0.14),
	border: `1px solid ${rgbOf(rgb, 0.34)}`,
	cursor: "default",
	userSelect: "none",
});
/** 一个标识：图标 + tooltip；可点（标签用来筛选）。 */
function Marker({ kind, rgb, title, onClick }) {
	return h(
		"span",
		{
			style: { ...markerStyle(rgb), ...(onClick === undefined ? null : { cursor: "pointer" }) },
			title,
			onClick:
				onClick === undefined
					? undefined
					: (event) => {
							event.stopPropagation();
							onClick();
						},
		},
		MARKER_GLYPH[kind] ?? "•",
	);
}
/** 多出来的同类标识折叠成一个「+N」，tooltip 里列出全部。 */
function MoreMarker({ count, titles }) {
	return h(
		"span",
		{
			style: { ...markerStyle("127,127,127"), fontSize: "10px", fontWeight: 600, cursor: "default" },
			title: titles.join(" · "),
		},
		`+${count}`,
	);
}
/** 工作区色的色块（小圆点）。 */
const dotStyle = (rgb, size = 8) => ({
	width: `${size}px`,
	height: `${size}px`,
	borderRadius: "50%",
	background: rgbOf(rgb, 0.85),
	flexShrink: 0,
	boxShadow: `0 0 0 2px ${rgbOf(rgb, 0.18)}`,
});
/** 状态胶囊（比中性 tag 更容易扫读）。 */
const statusChipStyle = (statusId) => ({
	fontSize: "11px",
	padding: "1px 7px",
	borderRadius: "999px",
	whiteSpace: "nowrap",
	background: rgbOf(statusRgb(statusId), 0.20),
	border: `1px solid ${rgbOf(statusRgb(statusId), 0.45)}`,
});
const S = {
	page: { display: "flex", flexDirection: "column", height: "100%", boxSizing: "border-box", overflow: "hidden", background: "var(--st-bg-canvas)", color: "var(--st-ink-1)", fontFamily: "var(--st-font-sans)", fontSize: "13px", lineHeight: 1.5 },
	bar: { display: "flex", alignItems: "center", gap: "8px", padding: "10px 24px", minHeight: "54px", borderBottom: "1px solid var(--st-border)", background: "var(--st-bg-surface)", flexWrap: "nowrap", flexShrink: 0 },
	title: { fontSize: "15px", fontWeight: 650, margin: 0, letterSpacing: "-0.015em" },
	sub: { fontSize: "12.5px", color: "var(--st-ink-3)" },
	spacer: { flex: 1 },
	tab: { fontSize: "13px", padding: "0 4px", height: "44px", display: "inline-flex", alignItems: "center", borderRadius: 0, border: "none", borderBottom: "2px solid transparent", background: "transparent", cursor: "pointer", color: "var(--st-ink-2)", marginRight: "14px" },
	tabOn: { fontSize: "13px", padding: "0 4px", height: "44px", display: "inline-flex", alignItems: "center", borderRadius: 0, border: "none", borderBottom: "2px solid var(--st-accent)", background: "transparent", cursor: "pointer", color: "var(--st-ink-1)", fontWeight: 600, marginRight: "14px" },
	btn: { fontSize: "12.5px", padding: "6px 11px", borderRadius: "8px", border: "1px solid var(--st-border-strong)", background: "var(--st-bg-surface)", cursor: "pointer", color: "var(--st-ink-1)", fontFamily: "inherit", fontWeight: 500, whiteSpace: "nowrap" },
	btnOn: { fontSize: "12.5px", padding: "6px 11px", borderRadius: "8px", border: "1px solid var(--st-accent-border)", background: "var(--st-accent-soft)", cursor: "pointer", color: "var(--st-accent)", fontFamily: "inherit", fontWeight: 600, whiteSpace: "nowrap" },
	btnPrimary: { fontSize: "12.5px", padding: "6px 12px", borderRadius: "8px", border: "1px solid var(--st-accent)", background: "var(--st-accent)", cursor: "pointer", color: "var(--st-accent-ink)", fontFamily: "inherit", fontWeight: 600, whiteSpace: "nowrap" },
	icon: { fontSize: "13px", width: "26px", height: "26px", lineHeight: "24px", textAlign: "center", borderRadius: "6px", border: "1px solid transparent", background: "transparent", cursor: "pointer", color: "var(--st-ink-2)", padding: 0, fontFamily: "inherit" },
	input: { fontSize: "12.5px", padding: "6px 10px", borderRadius: "8px", border: "1px solid var(--st-border-strong)", background: "var(--st-bg-surface)", color: "var(--st-ink-1)", boxSizing: "border-box", fontFamily: "inherit" },
	tag: { fontSize: "11.5px", padding: "2px 8px", borderRadius: "99px", background: "var(--st-bg-hover)", color: "var(--st-ink-2)", whiteSpace: "nowrap", fontWeight: 500 },
	tagAccent: { fontSize: "11.5px", padding: "2px 8px", borderRadius: "99px", background: "var(--st-accent-soft)", color: "var(--st-accent)", whiteSpace: "nowrap", fontWeight: 550 },
	warn: { fontSize: "12.5px", padding: "9px 14px", borderRadius: "10px", background: "var(--st-warn-soft)", border: "1px solid color-mix(in srgb, var(--st-warn) 32%, transparent)", color: "var(--st-ink-1)", margin: "10px 24px" },
	bad: { fontSize: "12.5px", padding: "9px 14px", borderRadius: "10px", background: "var(--st-bad-soft)", border: "1px solid color-mix(in srgb, var(--st-bad) 30%, transparent)", color: "var(--st-bad-ink)", margin: "10px 24px" },
	empty: { fontSize: "13px", color: "var(--st-ink-3)", padding: "36px 20px", textAlign: "center" },
	mono: { fontFamily: "var(--st-font-mono)", fontSize: "11.5px", color: "var(--st-ink-3)", fontVariantNumeric: "tabular-nums" },
	link: { fontSize: "12px", color: "var(--st-ink-2)", textDecoration: "none", cursor: "pointer", background: "transparent", border: "none", padding: "2px 5px", borderRadius: "5px", fontFamily: "inherit", fontWeight: 500 },
	canvasWrap: { position: "relative", flex: 1, overflow: "hidden", cursor: "grab", backgroundColor: "var(--st-bg-canvas)", backgroundImage: "radial-gradient(circle at 1px 1px, color-mix(in srgb, var(--st-ink-3) 26%, transparent) 1.1px, transparent 0)", backgroundSize: "24px 24px" },
	plane: { position: "absolute", left: 0, top: 0, padding: "28px 44px 120px", transformOrigin: "0 0", willChange: "transform" },
	node: { display: "flex", alignItems: "center", gap: "8px", padding: "9px 13px", borderRadius: "11px", border: "1px solid var(--st-border)", background: "var(--st-bg-surface)", maxWidth: "680px", boxShadow: "var(--st-shadow-xs)", overflow: "hidden" },
	nodeCurrent: { borderColor: "var(--st-accent)", background: "var(--st-bg-surface)" },
	nodeTitle: { fontSize: "13.5px", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "320px", letterSpacing: "-0.01em" },
	rail: { width: "1px", background: "var(--st-border)", marginLeft: "50px" },
	conv: { flex: 1, overflow: "auto", padding: "20px 24px", display: "flex", flexDirection: "column", gap: "10px" },
	msg: { borderRadius: "14px", padding: "12px 15px", display: "flex", flexDirection: "column", gap: "6px", maxWidth: "820px", border: "1px solid transparent" },
	msgUser: { background: "var(--wb-user-bubble)" },
	msgAssistant: { background: "var(--st-bg-surface)", borderColor: "var(--st-border)" },
	msgText: { fontSize: "14px", lineHeight: 1.7, whiteSpace: "pre-wrap", wordBreak: "break-word", color: "var(--st-ink-1)" },
	msgHead: { display: "flex", alignItems: "center", gap: "8px" },
	divider: { display: "flex", alignItems: "center", gap: "10px", fontSize: "11.5px", color: "var(--st-ink-3)", margin: "10px 0" },
	dividerLine: { flex: 1, height: "1px", background: "var(--st-border)" },
	boardWrap: { flex: 1, display: "flex", overflow: "hidden", position: "relative" },
	board: { flex: 1, overflow: "auto", padding: "20px 24px", display: "grid", gridAutoFlow: "column", gridAutoColumns: "minmax(268px, 300px)", gap: "14px", alignItems: "start" },
	col: { display: "flex", flexDirection: "column", gap: "10px", border: "1px solid var(--st-border-subtle)", borderRadius: "14px", padding: "12px", minHeight: "180px", background: "var(--st-bg-col)" },
	colHead: { display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", fontWeight: 650, padding: "2px 4px", color: "var(--st-ink-1)" },
	card: { border: "1px solid var(--st-border)", borderRadius: "11px", padding: "12px 14px", display: "flex", flexDirection: "column", gap: "8px", cursor: "pointer", background: "var(--st-bg-surface)", boxShadow: "var(--st-shadow-xs)" },
	cardOn: { borderColor: "var(--st-accent)", background: "var(--st-bg-surface)" },
	cardTitle: { fontSize: "13.5px", fontWeight: 600, wordBreak: "break-word", color: "var(--st-ink-1)" },
	drawer: { width: "348px", borderLeft: "1px solid var(--st-border)", background: "var(--st-bg-surface)", display: "flex", flexDirection: "column", gap: "12px", padding: "18px 20px", overflow: "auto", flexShrink: 0 },
	drawerRow: { display: "flex", flexDirection: "column", gap: "5px", border: "1px solid var(--st-border)", borderRadius: "11px", padding: "10px 12px", cursor: "pointer", background: "var(--st-bg-subtle)" },
	overlay: { position: "fixed", inset: 0, background: "var(--st-backdrop)", backdropFilter: "blur(4px)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999 },
	modal: { width: "480px", maxWidth: "92vw", maxHeight: "86vh", overflow: "auto", borderRadius: "16px", padding: "22px 24px", background: "var(--st-bg-elevated)", color: "var(--st-ink-1)", border: "1px solid var(--st-border-strong)", display: "flex", flexDirection: "column", gap: "13px", boxShadow: "var(--st-shadow-lg)" },
	modalInput: { fontSize: "13px", padding: "8px 11px", borderRadius: "8px", border: "1px solid var(--st-border-strong)", background: "var(--st-bg-subtle)", color: "var(--st-ink-1)", width: "100%", boxSizing: "border-box", fontFamily: "inherit" },
	modalLabel: { fontSize: "12px", color: "var(--st-ink-2)" },
	home: { flex: 1, overflow: "auto", padding: "28px 32px 44px", display: "flex", flexDirection: "column", gap: "20px" },
	statGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))", gap: "12px" },
	stat: { border: "1px solid var(--st-border)", borderRadius: "12px", padding: "16px 18px", display: "flex", flexDirection: "column", gap: "4px", background: "var(--st-bg-surface)" },
	statValue: { fontSize: "28px", fontWeight: 700, lineHeight: 1.15, fontVariantNumeric: "tabular-nums", letterSpacing: "-0.03em" },
	statLabel: { fontSize: "12px", color: "var(--st-ink-2)" },
	statHint: { fontSize: "11.5px", color: "var(--st-ink-3)" },
	section: { display: "flex", flexDirection: "column", gap: "10px" },
	sectionHead: { display: "flex", alignItems: "center", gap: "8px" },
	sectionTitle: { fontSize: "14px", fontWeight: 650, margin: 0, color: "var(--st-ink-1)", letterSpacing: "-0.01em" },
	grid2: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(360px, 1fr))", gap: "16px", alignItems: "start" },
	panel: { border: "1px solid var(--st-border)", borderRadius: "16px", padding: "18px 20px", display: "flex", flexDirection: "column", gap: "12px", background: "var(--st-bg-surface)" },
	wsRow: { display: "flex", alignItems: "center", gap: "10px", padding: "10px 12px", borderRadius: "11px", cursor: "pointer", border: "1px solid var(--st-border-subtle)", background: "var(--st-bg-subtle)" },
	wsName: { fontSize: "13.5px", fontWeight: 600, color: "var(--st-ink-1)" },
	verRow: { display: "flex", alignItems: "center", gap: "8px", padding: "9px 11px", borderRadius: "10px", cursor: "pointer", fontSize: "12.5px", color: "var(--st-ink-2)" },
	statusBar: { height: "10px", borderRadius: "99px", background: "var(--st-bg-hover)", overflow: "hidden", display: "flex", gap: "2px" },
	statusLegend: { display: "flex", gap: "14px", flexWrap: "wrap", fontSize: "12px", color: "var(--st-ink-2)" },
	recentRow: { display: "flex", alignItems: "center", gap: "10px", padding: "10px 12px", borderRadius: "8px", cursor: "pointer", fontSize: "13px", color: "var(--st-ink-1)" },
	labelPopover: { position: "absolute", top: "62px", left: "24px", zIndex: 35, width: "310px", maxHeight: "60vh", overflow: "auto", borderRadius: "14px", border: "1px solid var(--st-border-strong)", background: "var(--st-bg-elevated)", boxShadow: "var(--st-shadow-md)", display: "flex", flexDirection: "column" },
	labelPopoverHead: { display: "flex", alignItems: "center", gap: "8px", padding: "10px 12px", borderBottom: "1px solid var(--st-border)" },
	labelPopoverBody: { display: "flex", flexDirection: "column", gap: "2px", padding: "8px" },
	labelRow: { display: "flex", alignItems: "center", gap: "8px", padding: "6px 8px", borderRadius: "8px", cursor: "pointer" },
};

/* ── 交互态：内联样式写不了 :hover，注入一段极小样式表补上 ──
 * 没有悬停反馈是最"AI 生成"的特征之一：鼠标移上去毫无反应。
 * 用 data 属性 + CSS 变量选色，浅色/深色都跟随宿主 token。
 */
const STYLE_ID = "dsh-dev-epoch-style";
const INTERACTIVE_CSS = `
[data-de-click]:hover:not([disabled]) { background: var(--epoch-alias-interactive-bg-hover, rgba(127,127,127,0.10)); }
[data-de-click]:active:not([disabled]) { background: var(--epoch-alias-interactive-bg-active, rgba(127,127,127,0.16)); }
[data-de-click]:focus-visible { outline: 2px solid var(--epoch-alias-brand-primary, rgba(64,140,255,0.9)); outline-offset: 1px; }
[data-de-row]:hover { background: var(--epoch-alias-interactive-bg-hover, rgba(127,127,127,0.10)) !important; }
[data-de-card]:hover { border-color: var(--epoch-alias-border-l3, rgba(127,127,127,0.34)) !important; }
[data-de-tab]:hover { color: var(--epoch-alias-label-primary, currentColor) !important; }
[data-de-muted]:hover { color: var(--epoch-alias-label-primary, currentColor) !important; }
/* 正在跑的会话：呼吸点。用 transform+opacity 做动画（不触发重排），并尊重「减少动态效果」偏好 */
@keyframes de-running-pulse { 0%, 100% { opacity: 0.35; transform: scale(0.78); } 50% { opacity: 1; transform: scale(1.18); } }
[data-de-running] { display: inline-block; width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
  background: var(--epoch-static-green-500, #22c55e); box-shadow: 0 0 0 2px var(--epoch-static-green-500-a12, rgba(34,197,94,0.20));
  animation: de-running-pulse 1.4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) { [data-de-running] { animation: none; opacity: 1; transform: none; } }
`;
function installStyle() {
	if (typeof document === "undefined") return;
	const existing = document.getElementById(STYLE_ID);
	if (existing !== null && existing !== undefined) {
		// 样式表已经在了（例如插件热更新后模块重新 apply）：内容若变了必须同步，
		// 否则新增的选择器（比如运行中呼吸点）永远不会生效。
		if (existing.textContent !== INTERACTIVE_CSS) existing.textContent = INTERACTIVE_CSS;
		return;
	}
	const style = document.createElement("style");
	style.id = STYLE_ID;
	style.textContent = INTERACTIVE_CSS;
	document.head.appendChild(style);
}

/* ── 小工具 ── */
function fmtTime(ms) {
	if (typeof ms !== "number") return "";
	const d = new Date(ms);
	const p = (n) => String(n).padStart(2, "0");
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function baseName(path) {
	if (typeof path !== "string") return "";
	const parts = path.split(/[\\/]/).filter((x) => x !== "");
	return parts.length === 0 ? path : parts[parts.length - 1];
}
const getJson = path => bridge.get(path);
const postJson = (path, body) => bridge.post(path, body);
const host = bridge.host;
/* Native runtime snapshots are refreshed for visible conversation rows. */
function sessionsSnapshot() {
	const list = host.sessions?.list;
	if (list === undefined || typeof list.getSnapshot !== "function") return undefined;
	try {
		return list.getSnapshot();
	} catch {
		return undefined;
	}
}
/** Expired or unavailable runtime snapshots are explicitly unknown. */
function sessionState(sessionId) {
	const snapshot = sessionsSnapshot();
	if (snapshot === undefined) return "unknown";
	const row = snapshot?.byId?.[sessionId];
	if (row === undefined || row.checkedAt && Date.now()-row.checkedAt>10000) return "unknown";
	return row.state ?? "unknown";
}
/** 订阅运行态变化，返回当前 tick 用于驱动重渲染。 */
function useRunningTick() {
	const [tick, setTick] = React.useState(0);
	React.useEffect(() => {
		return host.sessions?.list?.subscribe?.(() => setTick(value => value + 1));
	}, []);
	return tick;
}
/** 运行中的呼吸点（动画在注入的样式表里，尊重 reduce-motion）。 */
function RunningDot({ title }) {
	// 内联兜底：即使注入的样式表因为热更新没刷新到位，这个点也必须是可见的（7px 绿点）。
	return h("span", {
		"data-de-running": "1",
		title: title ?? t("running"),
		"aria-label": title ?? t("running"),
		style: {
			display: "inline-block",
			width: "7px",
			height: "7px",
			borderRadius: "50%",
			flexShrink: 0,
			background: "var(--epoch-static-green-500, #22c55e)",
			boxShadow: "0 0 0 2px rgba(34,197,94,0.20)",
			animation: "de-running-pulse 1.4s ease-in-out infinite",
		},
	});
}
/** Shared runtime badge for canvas nodes, conversation headers and task rows. */
function SessionState({ id, withText, live, fallbackState }) {
	const rawState = sessionState(id);
	const state = rawState === 'unknown' && fallbackState && fallbackState !== 'unknown' ? fallbackState : rawState;
	const config={running:['运行中','34,197,94'],waiting_approval:['待授权','219,154,37'],waiting_input:['待输入','219,154,37'],idle:['空闲','127,139,131'],unloaded:['未运行','127,139,131'],error:['异常','220,72,72'],unknown:['状态未知','127,139,131']}[state] || ['状态未知','127,139,131'];
	const [label,rgb]=config;
	return h('span',{
		'data-epoch-session-id':id,'data-epoch-session-state':state,'aria-label':label,
		title:state==='unloaded'?'未运行（宿主当前未加载此会话）':label,
		style:{display:'inline-flex',alignItems:'center',gap:4,flexShrink:0,fontSize:10,lineHeight:'18px',whiteSpace:'nowrap',padding:withText?'0 5px':0,borderRadius:T.radiusSm,color:state==='unknown'||state==='unloaded'||state==='idle'?T.textSecondary:`rgb(${rgb})`,background:withText?`rgba(${rgb},0.12)`:'transparent'},
	},state==='running'?h(RunningDot,{title:label}):h('span',{'aria-hidden':true,style:{display:'inline-block',width:6,height:6,borderRadius:'50%',background:state==='unknown'?'transparent':`rgb(${rgb})`,border:state==='unknown'?`1px solid rgb(${rgb})`:'none'}}),withText?label:null);
}

/* ── 会话的工作区归属：宿主的 items 里 workspaceId ↔ path 的映射。 ── */
	function workspaceIdOfPath(path) {
		const source = host.workspaces?.list;
		const items = source?.getSnapshot?.()?.items ?? [];
		const hit = items.find((item) => item.path === path);
		return hit?.workspaceId;
	}
	/**
	 * 在宿主里直接打开这条会话（真正的对话界面，可以继续聊）。
	 * 看板抽屉、首页最近对话都走这里 —— 用户要的是"进对话"，不是看只读记录。
	 * 宿主没提供 openSession 时退化成打开只读对话视图，并让人能看出来是退路。
	 */
	function openInHarness(sessionId, fallbackNavigate) {
		if (typeof host.openSession === "function") {
			return host.openSession(sessionId);
		}
		fallbackNavigate?.({ kind: "conversation", id: sessionId });
		return false;
	}

/* ── 弹窗：绑定 ── */
function BindModal({ data, session, onClose, onDone, onReload }) {
	const projects = Object.values(data.store.projects ?? {});
	// 这条会话在宿主里的真实目录（改不了，只用于提示）。
	const cwd = typeof session.cwd === "string" && session.cwd !== "" ? session.cwd : "";
	// 默认落到它当前归属的项目；没归属时落到自己所在目录（若已登记），否则第一个已登记项目。
	const defaultProject =
		session.binding?.project ??
		(projects.some((item) => item.path === cwd) ? cwd : projects[0]?.path ?? cwd);
	const [project, setProject] = React.useState(defaultProject);
	const [version, setVersion] = React.useState(session.binding?.versions?.[0] ?? "");
	const [taskIds, setTaskIds] = React.useState(session.binding?.tasks ?? []);
	const [labels, setLabels] = React.useState((session.binding?.labels ?? []).join(","));
	const [error, setError] = React.useState(null);
	const [busy, setBusy] = React.useState(false);
	// 这个项目还没有迭代时，就地建一个 —— 否则新项目里根本挂不上。
	const [newVersion, setNewVersion] = React.useState("");
	// 想挂到一个还没登记成项目的工作区时，用它把目录补进项目清单。
	const [newProject, setNewProject] = React.useState("");
	const entry = projects.find((item) => item.path === project);
	const versions = entry?.versions ?? [];
	const tasks = Object.values(data.store.tasks ?? {}).filter((task) => task.project === project);
	const projectOptions = projects.some((item) => item.path === project) || project === ""
		? projects
		: [...projects, { path: project, name: baseName(project) || project, versions: [] }];

	const createProject = async () => {
		const path = newProject.trim();
		if (path === "") return;
		// 只是把输入框里的目录选成当前项目；真正登记由下面建迭代时的 /version 顺带完成。
		setProject(path);
		setNewProject("");
		setVersion("");
		setError(null);
	};

	const createVersion = async () => {
		const id = newVersion.trim();
		if (id === "") return;
		setBusy(true);
		try {
			await postJson("/version", { project, id });
			setNewVersion("");
			setVersion(id);
			setError(null);
			await onReload?.();
		} catch (err) {
			setError(String(err instanceof Error ? err.message : err));
		} finally {
			setBusy(false);
		}
	};

	const save = async () => {
		if (project === "") {
			setError("先选项目");
			return;
		}
		if (version === "") {
			setError("先选迭代");
			return;
		}
		setBusy(true);
		try {
			await postJson("/bind", {
				sessionId: session.id,
				project,
				versions: [version],
				tasks: taskIds,
				labels: labels.split(/[,，]/).map((x) => x.trim()).filter((x) => x !== ""),
			});
			onDone();
		} catch (err) {
			setError(String(err instanceof Error ? err.message : err));
		} finally {
			setBusy(false);
		}
	};

	return h(
		"div",
		{ style: S.overlay, onClick: onClose },
		h(
			"div",
			{ style: S.modal, onClick: (event) => event.stopPropagation() },
			h("div", { style: { fontSize: "14px", fontWeight: 600 } }, t("bindTitle")),
			h("div", { style: S.modalLabel }, t("bindHint")),
			h("div", { style: S.mono }, session.title ?? t("untitled")),
			h("div", { style: S.modalLabel }, "项目"),
			h(
				"select",
				{ style: S.modalInput, value: project, onChange: (event) => { setProject(event.target.value); setVersion(""); setTaskIds([]); setNewVersion(""); } },
				projectOptions.map((item) => h("option", { key: item.path, value: item.path }, item.name ?? baseName(item.path))),
			),
			// 想挂到还没登记成项目的工作区：粘一个绝对路径，建迭代时会顺带把它登记成项目。
			h(
				"div",
				{ style: { display: "flex", gap: "4px" } },
				h("input", {
					style: S.modalInput,
					placeholder: t("projectPath"),
					value: newProject,
					onChange: (event) => setNewProject(event.target.value),
					onKeyDown: (event) => {
						if (event.key === "Enter") void createProject();
					},
				}),
				h("button", { style: S.btn, onClick: () => void createProject(), disabled: busy }, t("useProject")),
			),
			h("div", { style: S.sub }, t("moveHint")),
			cwd !== "" ? h("div", { style: S.mono }, `${t("cwdDiffers")}: ${cwd}${cwd !== project ? "  →  " + (baseName(project) || project) : ""}`) : null,
			h("div", { style: S.modalLabel }, "迭代"),
			versions.length === 0
				? h(
						"div",
						{ style: { display: "flex", flexDirection: "column", gap: "4px" } },
						h("div", { style: { color: T.textTertiary } }, t("noVersions")),
						h(
							"div",
							{ style: { display: "flex", gap: "4px" } },
							h("input", {
								style: S.modalInput,
								placeholder: t("versionId"),
								value: newVersion,
								onChange: (event) => setNewVersion(event.target.value),
								onKeyDown: (event) => {
									if (event.key === "Enter") void createVersion();
								},
							}),
							h("button", { style: S.btnPrimary, onClick: () => void createVersion(), disabled: busy }, t("createVersion")),
						),
					)
				: h(
						"select",
						{ style: S.modalInput, value: version, onChange: (event) => setVersion(event.target.value) },
						h("option", { value: "" }, "—"),
						versions.map((item) => h("option", { key: item.id, value: item.id }, `${item.id}${item.name !== item.id ? ` · ${item.name}` : ""}`)),
					),
			h("div", { style: S.modalLabel }, "需求任务（可多选）"),
			tasks.length === 0
				? h("div", { style: { color: T.textTertiary } }, "这个项目下还没有任务，去看板新建")
				: h(
						"div",
						{ style: { display: "flex", flexDirection: "column", gap: "4px", maxHeight: "160px", overflow: "auto" } },
						tasks.map((task) =>
							h(
								"label",
								{ key: task.id, style: { fontSize: "12px", display: "flex", gap: "6px", alignItems: "center" } },
								h("input", {
									type: "checkbox",
									checked: taskIds.includes(task.id),
									onChange: (event) =>
										setTaskIds(event.target.checked ? [...taskIds, task.id] : taskIds.filter((x) => x !== task.id)),
								}),
								`${task.title} · ${statusLabel(task.status)}`,
							),
						),
					),
			h("div", { style: S.modalLabel }, t("labels")),
			h("input", { style: S.modalInput, value: labels, onChange: (event) => setLabels(event.target.value), placeholder: "支付, 重构" }),
			error !== null ? h("div", { style: { fontSize: "12px", color: "#ff8a8a" } }, error) : null,
			h(
				"div",
				{ style: { display: "flex", gap: "8px", justifyContent: "flex-end" } },
				h("button", { style: S.btn, onClick: onClose }, t("cancel")),
				h("button", { style: S.btnPrimary, onClick: () => void save(), disabled: busy }, t("submit")),
			),
		),
	);
}

/**
 * 改会话标题 —— **改的是宿主那份真标题**（durable title 事件），不是插件里另存一个别名。
 * 这样侧栏、会话头、以及本插件画布上显示的是同一个名字，不会出现"两套标题"。
 *
 * 宿主客户端服务给了两条路，按优先级尝试：
 *  ① `sessions.manager.rename(id, title)`：直接发 rename RPC，不打开历史（最快）；
 *  ② `sessions.retain(id)` → `binding.session.rename(title)`：走 Session 对象，
 *     代价是 retain 会开一次历史，仅作为 ① 不可用时的退化路径。
 * 返回宿主归一化后的标题（宿主会裁剪空白、限长），失败一律抛人话。
 */
async function renameSession(sessionId, title) {
	const next = String(title ?? "").trim();
	if (next === "") throw new Error(t("renameEmpty"));
	const sessions = host.sessions;
	if (sessions === undefined) throw new Error(t("noSessionService"));

	const manager = sessions.manager;
	if (manager !== undefined && typeof manager.rename === "function") {
		const result = await manager.rename(sessionId, next);
		if (result?.ok === true) return result.value?.title ?? next;
		const detail = result?.error?.message ?? result?.error?.code ?? "unknown";
		throw new Error(String(detail));
	}

	if (typeof sessions.retain === "function") {
		const reference = sessions.retain(sessionId, { source: "dsh-dev-epoch" });
		try {
			await reference.ready;
			const renamed = await reference.binding.session.rename(next);
			if (renamed?.ok === true) return renamed.value?.title ?? next;
			throw new Error(String(renamed?.error?.message ?? renamed?.error?.code ?? "unknown"));
		} finally {
			reference.release?.();
		}
	}
	throw new Error(t("renameUnavailable"));
}

/* ── 弹窗：重命名 ── */
function RenameModal({ session, onClose, onDone }) {
	const [value, setValue] = React.useState(session.title ?? "");
	const [busy, setBusy] = React.useState(false);
	const [error, setError] = React.useState(null);

	const submit = async () => {
		const next = value.trim();
		if (next === "") {
			setError(t("renameEmpty"));
			return;
		}
		if (next === (session.title ?? "")) {
			onClose();
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const applied = await renameSession(session.id, next);
			onDone(applied);
		} catch (err) {
			setError(`${t("renameFailed")}${String(err instanceof Error ? err.message : err)}`);
		} finally {
			setBusy(false);
		}
	};

	return h(
		"div",
		{ style: S.overlay, onClick: onClose },
		h(
			"div",
			{ style: S.modal, onClick: (event) => event.stopPropagation() },
			h("div", { style: { fontSize: "14px", fontWeight: 600 } }, t("renameTitle")),
			h("div", { style: S.modalLabel }, t("renameHint")),
			h("input", {
				style: S.modalInput,
				autoFocus: true,
				value,
				onChange: (event) => setValue(event.target.value),
				onKeyDown: (event) => {
					if (event.key === "Enter") void submit();
					if (event.key === "Escape") onClose();
				},
			}),
			parentHasOrchestrator
				? h("label", { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", color: C.ink2, cursor: "pointer" } },
						h("input", {
							type: "checkbox",
							checked: inheritOrchestrator,
							disabled: busy,
							onChange: (event) => setInheritOrchestrator(event.target.checked),
						}),
						h("span", null, parentOrchestratorName ? `继承父对话的编排器（${parentOrchestratorName}）` : "继承父对话的编排器"))
				: null,
			error !== null ? h("div", { style: { fontSize: "12px", color: C.bad } }, error) : null,
			h(
				"div",
				{ style: { display: "flex", gap: "8px", justifyContent: "flex-end" } },
				h("button", { style: S.btn, onClick: onClose }, t("cancel")),
				h("button", { style: S.btnPrimary, onClick: () => void submit(), disabled: busy }, t("submit")),
			),
		),
	);
}

/* ── 弹窗：重命名需求任务 ── */
function TaskRenameModal({ task, onClose, onDone }) {
	const [value, setValue] = React.useState(task.title ?? "");
	const [busy, setBusy] = React.useState(false);
	const [error, setError] = React.useState(null);

	const submit = async () => {
		const next = value.trim();
		if (next === "") {
			setError(t("renameTaskEmpty"));
			return;
		}
		if (next === (task.title ?? "")) {
			onClose();
			return;
		}
		setBusy(true);
		setError(null);
		try {
			// 必须把 status 原样带上：host 的 /task 在没收到合法 status 时会回落成 open，
			// 只改标题会把任务状态悄悄重置 —— 这里显式传现在的状态。
			await postJson("/task", {
				id: task.id,
				project: task.project,
				version: task.version,
				title: next,
				status: task.status,
			});
			onDone(next);
		} catch (err) {
			setError(`${t("renameTaskFailed")}${String(err instanceof Error ? err.message : err)}`);
		} finally {
			setBusy(false);
		}
	};

	return h(
		"div",
		{ style: S.overlay, onClick: onClose },
		h(
			"div",
			{ style: S.modal, onClick: (event) => event.stopPropagation() },
			h("div", { style: { fontSize: "14px", fontWeight: 600 } }, t("renameTaskTitle")),
			h("div", { style: S.modalLabel }, t("renameTaskHint")),
			h("input", {
				style: S.modalInput,
				autoFocus: true,
				value,
				onChange: (event) => setValue(event.target.value),
				onKeyDown: (event) => {
					if (event.key === "Enter") void submit();
					if (event.key === "Escape") onClose();
				},
			}),
			parentHasOrchestrator
				? h("label", { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", color: C.ink2, cursor: "pointer" } },
						h("input", {
							type: "checkbox",
							checked: inheritOrchestrator,
							disabled: busy,
							onChange: (event) => setInheritOrchestrator(event.target.checked),
						}),
						h("span", null, parentOrchestratorName ? `继承父对话的编排器（${parentOrchestratorName}）` : "继承父对话的编排器"))
				: null,
			error !== null ? h("div", { style: { fontSize: "12px", color: C.bad } }, error) : null,
			h(
				"div",
				{ style: { display: "flex", gap: "8px", justifyContent: "flex-end" } },
				h("button", { style: S.btn, onClick: onClose }, t("cancel")),
				h("button", { style: S.btnPrimary, onClick: () => void submit(), disabled: busy }, t("submit")),
			),
		),
	);
}

/* ── 一行标签：色点 + 名字 + 计数 + 颜色选择器 ── */
function LabelRow({ label, count, active, onToggle, onColor }) {
	const rgb = labelRgb(label);
	return h(
		"div",
		{
			"data-de-label": label,
			style: { ...S.labelRow, background: active ? rgbOf(rgb, 0.14) : "transparent" },
			onClick: onToggle,
			title: active ? t("clearLabelFilter") : t("filterByLabel"),
		},
		h("span", { style: dotStyle(rgb, 9) }),
		h("span", { style: { flex: 1, minWidth: 0, fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: rgbOf(rgb, 1) } }, label),
		h("span", { style: { ...S.tag, fontSize: "10px" } }, String(count)),
		// 颜色选择器：点它不触发筛选，选完写回后端
		h("input", {
			type: "color",
			value: /^#[0-9a-f]{6}$/i.test(labelColorOverrides[label] ?? "") ? labelColorOverrides[label] : `#${rgb.split(",").map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`,
			title: t("labelColor"),
			style: { width: "20px", height: "20px", padding: 0, border: "none", background: "transparent", cursor: "pointer" },
			onClick: (event) => event.stopPropagation(),
			onChange: (event) => {
				event.stopPropagation();
				void onColor?.(event.target.value);
			},
		}),
	);
}

/* ── 视图 1：单工作区统一脉络画布 ── */
function CanvasView({ data, reload, navigate, error, initialWorkspace, canvasOptions = {}, initialFocusId, returnTo, onCanvasChange, onWorkspaceChange, onMerge, onNewChat }) {
	const lineage = React.useMemo(() => mergeLineageIndex(data), [data]);
	useRunningTick();
	const allSessions = data.sessions ?? [];
	const bindings = data.store?.sessions ?? {};
	const tasksMap = data.store?.tasks ?? {};
	const workspaceOf = (session) => sessionWorkspace(session, data);
	const workspaces = React.useMemo(() => listWorkspaces(data), [data]);

	const resolveDefaultWorkspace = () => {
		if (initialFocusId) {
			const focusedSession = allSessions.find(s => s.id === initialFocusId);
			const focusedWs = focusedSession ? workspaceOf(focusedSession) : bindings[initialFocusId]?.project || '';
			if (focusedWs) {
				const match = workspaces.find(w => sameWorkspace(w.path, focusedWs));
				return match ? match.path : focusedWs;
			}
		}
		if (typeof initialWorkspace === "string" && initialWorkspace) {
			const match = workspaces.find(w => sameWorkspace(w.path, initialWorkspace));
			if (match) return match.path;
		}
		const withSessions = workspaces.find(w => w.count > 0);
		return withSessions?.path || workspaces[0]?.path || "";
	};

	const [selectedId, setSelectedId] = React.useState(initialFocusId || canvasOptions.selectedId || null);
	const [focusOnly, setFocusOnly] = React.useState(Boolean(canvasOptions.focusOnly));
	const [scope, setScope] = React.useState(canvasOptions.scope === 'unbound' ? 'uncategorized' : (canvasOptions.scope || 'all')); // 'all' | 'lineage' | 'uncategorized'
	const [query, setQuery] = React.useState(canvasOptions.query || '');
	const [bindTarget, setBindTarget] = React.useState(null);
	const [renameTarget, setRenameTarget] = React.useState(null);
	const [forkTarget, setForkTarget] = React.useState(null);
	const [addingProject, setAddingProject] = React.useState(false);
	const [workspace, setWorkspace] = React.useState(resolveDefaultWorkspace);
	const [categoryFilter, setCategoryFilter] = React.useState(canvasOptions.category || '');
	const [labelFilter, setLabelFilter] = React.useState(canvasOptions.labels || []);
	const [labelPickerOpen, setLabelPickerOpen] = React.useState(false);
	const autoSelectedRef = React.useRef(Boolean(initialFocusId || canvasOptions.selectedId));

	React.useEffect(() => {
		if (initialFocusId) {
			setSelectedId(initialFocusId);
			autoSelectedRef.current = true;
			const focusedSession = allSessions.find(s => s.id === initialFocusId);
			const focusedWs = focusedSession ? workspaceOf(focusedSession) : bindings[initialFocusId]?.project || '';
			if (focusedWs) {
				const match = workspaces.find(w => sameWorkspace(w.path, focusedWs));
				const nextWs = match ? match.path : focusedWs;
				if (nextWs && !sameWorkspace(nextWs, workspace)) {
					setWorkspace(nextWs);
					onWorkspaceChange?.(nextWs);
				}
			}
		}
	}, [initialFocusId]);

	// Always ensure a concrete workspace is selected once workspaces load (never "all workspaces")
	React.useEffect(() => {
		if (!workspaces.length) return;
		const valid = workspace && workspaces.some(w => sameWorkspace(w.path, workspace));
		if (!valid) {
			const fallback = workspaces.find(w => w.count > 0)?.path || workspaces[0].path;
			setWorkspace(fallback);
			onWorkspaceChange?.(fallback);
		}
	}, [workspaces, workspace, onWorkspaceChange]);

	const canvasSnapshot = { labels: labelFilter, selectedId, focusOnly, scope, query, category: categoryFilter };
	React.useEffect(() => {
		onCanvasChange?.(canvasSnapshot);
	}, [labelFilter, selectedId, focusOnly, scope, query, categoryFilter, onCanvasChange]);

	// Compute all session IDs participating in any fork or merge relationship
	const relatedIds = React.useMemo(() => {
		const set = new Set();
		for (const session of allSessions) {
			const parentId = bindings[session.id]?.forkFrom?.sessionId || session.nativeForkFrom;
			if (parentId) { set.add(session.id); set.add(parentId); }
			const lin = lineage(session.id);
			if (lin.sources.length) {
				set.add(session.id);
				for (const src of lin.sources) set.add(src.sessionId);
			}
		}
		return set;
	}, [allSessions, bindings, lineage]);

	const wsAllSessions = workspace ? allSessions.filter((item) => sameWorkspace(workspaceOf(item), workspace)) : allSessions;
	const sessionPrefs = data.store?.sessionPrefs ?? {};

	// Map specialist delegation child -> owning hub so category filtering keeps satellite rails attached to their hub
	const delParentByChild = React.useMemo(() => {
		const map = new Map();
		const liveIds = new Set(allSessions.map(s => s.id));
		for (const d of Object.values(data.store?.delegations ?? {})) {
			if (!d?.childSessionId || !d?.parentSessionId || d.childSessionId === d.parentSessionId) continue;
			if (liveIds.has(d.parentSessionId)) map.set(d.childSessionId, d.parentSessionId);
		}
		return map;
	}, [data.store?.delegations, allSessions]);

	// Category catalog derived strictly from selected workspace (matching Session Board)
	const wsCategories = React.useMemo(() => getCategories(data.store, workspace), [data.store, workspace]);
	const wsCatIds = React.useMemo(() => new Set(wsCategories.map(c => c.id)), [wsCategories]);

	const resolveSessionCategories = (session) => {
		const own = getSessionCategoryIds(sessionPrefs[session.id], wsCatIds);
		if (own.length) return own;
		const hubId = delParentByChild.get(session.id);
		if (hubId) {
			const hubCats = getSessionCategoryIds(sessionPrefs[hubId], wsCatIds);
			if (hubCats.length) return hubCats;
		}
		return [];
	};

	// Keep categoryFilter valid if workspace/category list changes
	React.useEffect(() => {
		if (categoryFilter && categoryFilter !== UNCATEGORIZED_ID && !wsCatIds.has(categoryFilter)) {
			setCategoryFilter('');
		}
	}, [wsCatIds, categoryFilter]);

	// Count main (non-delegated) conversations per category so dropdown badges match the Board
	const primaryWsSessions = React.useMemo(
		() => wsAllSessions.filter(s => !delParentByChild.has(s.id)),
		[wsAllSessions, delParentByChild],
	);
	const categoryCounts = React.useMemo(() => {
		const counts = new Map();
		for (const s of primaryWsSessions) {
			const cats = resolveSessionCategories(s);
			if (!cats.length) {
				counts.set(UNCATEGORIZED_ID, (counts.get(UNCATEGORIZED_ID) || 0) + 1);
			} else {
				for (const cid of cats) counts.set(cid, (counts.get(cid) || 0) + 1);
			}
		}
		return counts;
	}, [primaryWsSessions, sessionPrefs, wsCatIds, delParentByChild]);

	const sessionTagsOf = (session) => cleanTags([
		...(sessionPrefs[session.id]?.tags ?? []),
		...(bindings[session.id]?.labels ?? []),
	]);

	const allLabels = React.useMemo(() => {
		const counts = new Map();
		for (const session of wsAllSessions) {
			for (const label of sessionTagsOf(session)) {
				counts.set(label, (counts.get(label) ?? 0) + 1);
			}
		}
		return [...counts.entries()]
			.map(([label, count]) => ({ label, count }))
			.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
	}, [wsAllSessions, bindings, sessionPrefs]);

	const cleanQuery = query.trim().toLowerCase();
	const sessions = wsAllSessions.filter((session) => {
		const binding = bindings[session.id];
		const pref = sessionPrefs[session.id];
		const catIds = resolveSessionCategories(session);
		if (categoryFilter) {
			if (categoryFilter === UNCATEGORIZED_ID) {
				if (catIds.length > 0) return false;
			} else if (!catIds.includes(categoryFilter)) {
				return false;
			}
		}
		if (scope === 'lineage' && !relatedIds.has(session.id)) return false;
		if (scope === 'uncategorized' && catIds.length > 0) return false;
		const tags = sessionTagsOf(session);
		if (labelFilter.length > 0 && !labelFilter.some((label) => tags.includes(label))) return false;
		if (cleanQuery) {
			const ws = workspaceOf(session);
			const catNames = catIds.map(id => resolveCategory(wsCategories, id)?.name || '').join(' ');
			const taskNames = (binding?.tasks ?? []).map(id => tasksMap[id]?.title || '').join(' ');
			const hay = `${session.title || ''} ${ws} ${baseName(ws)} ${catNames} ${tags.join(' ')} ${taskNames} ${pref?.summary || ''} ${binding?.note || ''}`.toLowerCase();
			if (!hay.includes(cleanQuery)) return false;
		}
		return true;
	});

	// Auto-select latest session on initial open or after switching workspace / filters
	React.useEffect(() => {
		if (autoSelectedRef.current || selectedId || !sessions.length) return;
		const sorted = [...sessions].sort((a, b) => {
			const aRel = relatedIds.has(a.id) ? 1 : 0;
			const bRel = relatedIds.has(b.id) ? 1 : 0;
			if (aRel !== bRel) return bRel - aRel;
			return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
		});
		if (sorted[0]) {
			autoSelectedRef.current = true;
			setSelectedId(sorted[0].id);
		}
	}, [sessions, selectedId, relatedIds]);

	const toggleLabel = (label) => {
		setLabelFilter((prev) => (prev.includes(label) ? prev.filter((item) => item !== label) : [...prev, label]));
	};

	return h(
		"div",
		{ className: "st-view", style: { position: "relative" } },
		h(
			"div",
			{ className: "st-topbar st-canvas-topbar" },
			h(StudioSelect, {
				ariaLabel: '画布工作区',
				title: t("workspace"),
				value: workspace,
				placeholder: workspaces.length ? workspaces[0].name : '暂无工作区',
				options: workspaces.map((item) => ({ value: item.path, label: item.name, sub: item.path, badge: String(item.count) })),
				footerAction: { label: '＋ 新建项目', onClick: () => setAddingProject(true) },
				onChange: (nextWs) => {
					setWorkspace(nextWs);
					setCategoryFilter('');
					setFocusOnly(false);
					setLabelFilter([]);
					autoSelectedRef.current = false;
					setSelectedId(null);
					onWorkspaceChange?.(nextWs);
				},
			}),
			h("span", { className: "st-topbar-sub" }, "/"),
			h(StudioSelect, {
				ariaLabel: '画布标签',
				title: '按标签筛选',
				searchable: true,
				searchPlaceholder: '搜索标签名称…',
				value: categoryFilter,
				placeholder: '全部标签',
				options: [
					{ value: '', label: '全部标签', badge: String(primaryWsSessions.length) },
					...wsCategories.map(c => ({
						value: c.id,
						label: c.name,
						dotColor: c.color,
						badge: String(categoryCounts.get(c.id) || 0),
					})),
					{
						value: UNCATEGORIZED_ID,
						label: UNCATEGORIZED_META.name,
						dotColor: UNCATEGORIZED_META.color,
						badge: String(categoryCounts.get(UNCATEGORIZED_ID) || 0),
					},
				],
				onChange: (nextCat) => {
					setCategoryFilter(nextCat);
					if (nextCat && nextCat !== UNCATEGORIZED_ID && scope === 'uncategorized') setScope('all');
					setFocusOnly(false);
					autoSelectedRef.current = false;
					setSelectedId(null);
				},
			}),
			h('div', { role: 'group', 'aria-label': '快速筛选范围', className: 'wb-segmented' },
				h('button', { type: 'button', className: `wb-seg-btn ${scope === 'all' ? 'active' : ''}`, 'aria-pressed': scope === 'all', onClick: () => setScope('all') }, '全部'),
				h('button', { type: 'button', className: `wb-seg-btn ${scope === 'lineage' ? 'active' : ''}`, 'aria-pressed': scope === 'lineage', onClick: () => setScope('lineage') }, '有脉络'),
				h('button', {
					type: 'button',
					className: `wb-seg-btn ${scope === 'uncategorized' ? 'active' : ''}`,
					'aria-pressed': scope === 'uncategorized',
					onClick: () => { setScope('uncategorized'); setCategoryFilter(''); },
				}, '未打标签')),
			h('div', { className: 'st-canvas-search-wrap' },
				h('svg', { className: 'st-canvas-search-icon', width: 13.5, height: 13.5, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
					h('circle', { cx: 9, cy: 9, r: 5.5 }),
					h('path', { d: 'M13.5 13.5L17 17', strokeLinecap: 'round' })),
				h('input', {
					type: 'text',
					className: 'st-canvas-search',
					'aria-label': '搜索画布会话',
					placeholder: '搜索标题、分类或标签…',
					value: query,
					onChange: (e) => setQuery(e.target.value),
				}),
				query ? h('button', {
					type: 'button',
					className: 'st-canvas-search-clear',
					title: '清空搜索',
					'aria-label': '清空搜索',
					onClick: () => setQuery(''),
				}, '×') : null),
			allLabels.length > 0
				? h(
						"span",
						{ style: { display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap" } },
						labelFilter.map((label) =>
							h(
								"button",
								{
									key: label,
									style: { ...labelChipStyle(label), cursor: "pointer", fontFamily: "inherit" },
									title: t("clearLabelFilter"),
									onClick: () => toggleLabel(label),
								},
								`${label} ×`,
							),
						),
						h(
							"button",
							{
								className: `wb-btn wb-btn-sm ${labelFilter.length > 0 ? 'wb-chip-accent' : ''}`,
								onClick: () => setLabelPickerOpen((prev) => !prev),
								title: t("filterByLabel"),
							},
							labelFilter.length > 0 ? `${t("labelFilter")} ${labelFilter.length} ▾` : `${t("labelFilter")} ▾`,
						),
					)
				: null,
			h("span", { className: "wb-mono st-canvas-count" }, (() => {
				const delegatedIds = new Set(Object.values(data.store?.delegations || {}).map(d => d?.childSessionId).filter(Boolean));
				const delCount = sessions.filter(s => delegatedIds.has(s.id)).length;
				return delCount > 0 ? `${sessions.length} 对话 · ${delCount} 委派` : `${sessions.length} 对话`;
			})()),
			h("span", { className: "st-spacer" }),
			h('button', { className: 'wb-btn wb-btn-sm', onClick: () => onMerge({ history: true }) }, '合并记录'),
			h('button', { className: 'wb-btn wb-btn-primary wb-btn-sm', onClick: () => onMerge({ project: workspace, initialIds: [] }) }, '合并上下文'),
			h("button", { className: "wb-icon-btn", title: t("refresh"), 'aria-label': t("refresh"), onClick: () => void reload({ fresh: true }) }, "↻"),
		),
		error !== null ? h("div", { style: S.bad }, `${t("loadFailed")}${error}`) : null,
		data.warning ? h("div", { style: S.warn }, data.warning) : null,
		labelPickerOpen && allLabels.length > 0
			? h(
					"div",
					{ style: S.labelPopover },
					h(
						"div",
						{ style: S.labelPopoverHead },
						h("span", { style: { fontSize: "12.5px", fontWeight: 600 } }, t("filterByLabel")),
						h("span", { style: S.spacer }),
						labelFilter.length > 0
							? h("button", { className: "wb-link-btn", onClick: () => setLabelFilter([]) }, t("clearFilter"))
							: null,
						h("button", { className: "wb-icon-btn", onClick: () => setLabelPickerOpen(false) }, "×"),
					),
					h("div", { style: S.labelPopoverBody }, allLabels.map((item) =>
						h(LabelRow, {
							key: item.label,
							label: item.label,
							count: item.count,
							active: labelFilter.includes(item.label),
							onToggle: () => toggleLabel(item.label),
							onColor: async (color) => {
								await postJson("/label-color", { label: item.label, color });
								const body = await getJson(`/state?t=${Date.now()}`);
								setLabelColors(body.store?.labelColors ?? {});
								await reload();
							},
						}),
					)),
				)
			: null,
		h(MergeLineageBoundary, { title: '会话关系画布', S, navigate }, h(ConversationGraph, {
			data,
			visibleIds: sessions.map(session => session.id),
			focusId: initialFocusId || null,
			focusOnly,
			onToggleFocusOnly: next => setFocusOnly(Boolean(next)),
			selectedId,
			onSelect: setSelectedId,
			navigate,
			returnTo,
			canvasReturn: { kind: 'canvas', workspace, canvas: canvasSnapshot, returnTo },
			S,
			SessionState,
			tagStyle: labelChipStyle,
			onBind: setBindTarget,
			onRename: setRenameTarget,
			onFork: setForkTarget,
			onOpenSession: id => host.openSession ? host.openSession(id) : navigate({ kind: 'conversation', id }),
			onNewChat,
			onMerge,
			onToggleLabel: toggleLabel,
		})),
		renameTarget !== null
			? h(RenameModal, {
					session: renameTarget,
					onClose: () => setRenameTarget(null),
					onDone: () => {
						setRenameTarget(null);
						void reload();
					},
				})
			: null,
		forkTarget !== null
			? (() => {
					const parentBind = data.store?.sessions?.[forkTarget.id] || forkTarget.binding || null;
					const parentHasOrch = Boolean(forkTarget.orchestratorEnabled || parentBind?.orchestratorEnabled || parentBind?.orchestratorId);
					const parentOrchId = parentBind?.orchestratorId || forkTarget.orchestratorId || '';
					const parentOrchName = parentOrchId ? (data.store?.orchestrators?.[parentOrchId]?.name || '') : '';
					return h(ForkSessionModal, {
						title: '在画布中创建分叉',
						parentTitle: forkTarget.title || '会话',
						contextHint: `基于「${forkTarget.title || '该会话'}」的最新轮次创建新分支，原对话不受影响。`,
						suggestedName: suggestForkTitle(forkTarget.title || '会话', countChildForks(data.store?.sessions, forkTarget.id)),
						showOpenToggle: true,
						defaultOpenAfter: false,
						parentHasOrchestrator: parentHasOrch,
						parentOrchestratorName: parentOrchName,
						onCancel: () => setForkTarget(null),
						onConfirm: async ({ name, openAfter, inheritOrchestrator }) => {
							const res = await postJson('/session/fork', {
								parentId: forkTarget.id,
								project: parentBind?.project || forkTarget.workspace || forkTarget.cwd || '',
								versions: forkTarget.versions || [],
								name,
								...(typeof inheritOrchestrator === 'boolean' ? { inheritOrchestrator } : {}),
							});
							setForkTarget(null);
							await reload();
							if (res?.childId) {
								if (openAfter) {
									if (host.openSession) host.openSession(res.childId);
									else navigate({ kind: 'conversation', id: res.childId });
								} else {
									setSelectedId(res.childId);
								}
							}
						},
					});
				})()
			: null,
		bindTarget !== null
			? h(BindModal, {
					data,
					session: bindTarget,
					onClose: () => setBindTarget(null),
					onDone: () => {
						setBindTarget(null);
						void reload();
					},
					onReload: reload,
				})
			: null,
		addingProject
			? h(NewProjectModal, {
					onCancel: () => setAddingProject(false),
					onConfirm: async ({ project: nextPath, name, initialVersion }) => {
						await postJson('/project', { project: nextPath, name, initialVersion });
						setAddingProject(false);
						setWorkspace(nextPath);
						onWorkspaceChange?.(nextPath);
						await reload();
					},
				})
			: null,
	);
}

/**
 * 弹窗：从本轮结束处分叉。
 * 分叉前先问名字 —— 空白分支建出来叫「无标题」，之后一堆分支根本分不清谁是谁；
 * 名字默认填一个可用的建议值，直接回车就能用，也可以改成自己的。
 * 顺序是 fork → 重命名子会话 → 记血缘，任一步失败都会把错误显示出来。
 */
function BranchModal({ message, suggested, parentHasOrchestrator = false, parentOrchestratorName = '', onCancel, onConfirm }) {
	const [value, setValue] = React.useState(suggested);
	const [inheritOrchestrator, setInheritOrchestrator] = React.useState(Boolean(parentHasOrchestrator));
	const [busy, setBusy] = React.useState(false);
	const [error, setError] = React.useState(null);
	const inputRef = React.useRef(null);
	// 组件卸载后再 setState 会报警/无效：卸载后一律不碰自己（取消与失败回写都要走这条）
	const mounted = React.useRef(true);
	React.useEffect(() => () => {
		mounted.current = false;
	}, []);

	// 打开即全选，方便直接改；不回选的话默认名很长，要手动划
	React.useEffect(() => {
		const node = inputRef.current;
		if (node !== null && node !== undefined && typeof node.select === "function") node.select();
	}, []);

	const submit = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await onConfirm(String(value ?? "").trim(), parentHasOrchestrator ? inheritOrchestrator : undefined);
			// 成功路径由调用方负责关窗/跳转；这里只兜底复位，避免留下禁用态
			if (mounted.current) setBusy(false);
		} catch (err) {
			if (mounted.current) {
				setError(`${t("branchFailed")}${String(err instanceof Error ? err.message : err)}`);
				setBusy(false);
			}
		}
	};

	return h(
		"div",
		{ style: S.overlay, onClick: busy ? undefined : onCancel },
		h(
			"div",
			{ style: S.modal, onClick: (event) => event.stopPropagation() },
			h("div", { style: { fontSize: "14px", fontWeight: 600 } }, t("branchTitle")),
			h("div", { style: S.modalLabel }, t("branchNameHint")),
			h("div", { style: { ...S.mono, maxHeight: "80px", overflow: "auto", whiteSpace: "pre-wrap" } }, message.text),
			h("input", {
				ref: inputRef,
				style: S.modalInput,
				autoFocus: true,
				value,
				placeholder: t("branchNamePlaceholder"),
				onChange: (event) => setValue(event.target.value),
				onKeyDown: (event) => {
					if (event.key === "Enter") void submit();
					if (event.key === "Escape" && !busy) onCancel();
				},
			}),
			parentHasOrchestrator
				? h("label", { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", color: C.ink2, cursor: "pointer" } },
						h("input", {
							type: "checkbox",
							checked: inheritOrchestrator,
							disabled: busy,
							onChange: (event) => setInheritOrchestrator(event.target.checked),
						}),
						h("span", null, parentOrchestratorName ? `继承父对话的编排器（${parentOrchestratorName}）` : "继承父对话的编排器"))
				: null,
			error !== null ? h("div", { style: { fontSize: "12px", color: C.bad } }, error) : null,
			h(
				"div",
				{ style: { display: "flex", gap: "8px", justifyContent: "flex-end" } },
				h("button", { style: S.btn, onClick: onCancel, disabled: busy }, t("cancel")),
				h("button", { style: S.btnPrimary, onClick: () => void submit(), disabled: busy }, busy ? t("branching") : t("branchConfirm")),
			),
		),
	);
}

/**
 * 分叉时的默认名字：`父标题 · 分支 N`。
 * N 取「同父下已有的分支数 + 1」，所以连点几次分叉会得到 分支 1 / 分支 2 / 分支 3，
 * 不会出现三个同名「无标题」。名字最终由用户确认，这里只是省一次打字。
 */
function suggestedBranchName(message, parentTitle, siblingCount) {
	const title = typeof parentTitle === "string" && parentTitle.trim() !== "" ? parentTitle.trim() : t("untitled");
	const quote = message?.text ?? "";
	// 用那句话的开头做提示，比纯序号有用；太长就截断
	const snippet = quote.replace(/\s+/g, " ").trim().slice(0, 18);
	const index = Number.isFinite(siblingCount) && siblingCount > 0 ? siblingCount + 1 : 1;
	return snippet === "" ? `${title} · ${t("branchWord")} ${index}` : `${title} · ${snippet}`;
}

/* ── 视图 2：对话（可从本轮结束处分叉） ── */
function ConversationView({ data, id, navigate, reload, backTo }) {
	const lineage = React.useMemo(() => mergeLineageIndex(data)(id), [data, id]);
	useRunningTick();
	const [conversation, setConversation] = React.useState(null);
	const [error, setError] = React.useState(null);
	const [busySeq, setBusySeq] = React.useState(null);
	// 正在分叉的消息（弹窗要显示它那句话作为上下文提示）；null = 没开弹窗
	const [branchTarget, setBranchTarget] = React.useState(null);
	const binding = data.store?.sessions?.[id];
	const task = (binding?.tasks ?? []).map((taskId) => data.store.tasks[taskId]).filter(Boolean)[0];

	React.useEffect(() => {
		let alive = true;
		setConversation(null);
		setError(null);
		// 换了一条对话：上一轮的弹窗/忙碌态必须清掉，否则遮罩会跟着带过来（真机死锁的残留）
		setBranchTarget(null);
		setBusySeq(null);
		getJson(`/conversation?id=${encodeURIComponent(id)}`)
			.then((body) => {
				if (alive) setConversation(body);
			})
			.catch((err) => {
				if (alive) setError(String(err instanceof Error ? err.message : err));
			});
		return () => {
			alive = false;
		};
	}, [id]);

	/**
	 * 真的执行分叉：fork 出子会话 → **立刻按用户给的名字重命名** → 记血缘。
	 *
	 * ⚠️ 这里**不跳转**，只把新会话 id 返回给调用方。原因（真机踩过的死锁）：
	 *   `navigate()` 只会换本视图的 `id` prop，组件实例不重建 ⇒ ConversationView 里的
	 *   `branchTarget` 仍然存在、弹窗停在「分叉中…」，而那时 busy 已置 true、取消键被禁用，
	 *   结果就是**弹窗关不掉**。正确顺序：先关弹窗（setBranchTarget(null)），再跳转。
	 */
	const branchFrom = async (message, name, inheritOrchestrator) => {
		if (host.sessions === undefined) {
			throw new Error(t("noSessionService"));
		}
		setBusySeq(message.seq);
		try {
			const {childId} = await postJson("/session/fork", {
				parentId: id,
				turnId: message.turnId,
				name,
				operationId: message.operationId ??= crypto.randomUUID(),
				project: binding?.project ?? "",
				versions: binding?.versions ?? [],
				...(typeof inheritOrchestrator === 'boolean' ? { inheritOrchestrator } : {}),
				// 不传 tasks：子对话不继承父的任务绑定，免得把任务的对话列表灌满
			});
			await reload();
			return childId;
		} finally {
			setBusySeq(null);
		}
	};

	const messages = conversation?.messages ?? [];
	const inherited = conversation?.inheritedEventCount ?? 0;

	return h(
		"div",
		{ style: S.page },
		h(
			"div",
			{ style: S.bar },
			h("button", { style: S.btn, onClick: () => navigate(backTo || { kind: "canvas" }) }, backTo?.kind === 'merge-lineage' ? '← 合并脉络' : `← ${t("tabCanvas")}`),
			h("h2", { style: S.title }, conversation?.title ?? t("untitled")),
			h(SessionState, { id, withText: true }),
			messages.length > 0 ? h("span", { style: S.sub }, `${messages.length}${t("messageCount")}`) : null,
			binding !== undefined
				? h("span", { style: S.tagAccent }, `${baseName(binding.project)} · ${(binding.versions ?? []).join(",")}`)
				: h("span", { style: S.tag }, t("noBinding")),
			task !== undefined ? h("span", { style: S.tag }, `${task.title} · ${statusLabel(task.status)}`) : null,
			binding?.forkFrom ? h("span", { style: S.tag }, `分叉自 ${baseName(binding.forkFrom.sessionId)}@${binding.forkFrom.point?.turnId ?? binding.forkFrom.atSeq ?? "最新"}`) : null,
			h("span", { style: S.spacer }),
			task !== undefined
				? h("button", { style: S.btn, onClick: () => navigate({ kind: "board", project: task.project, version: task.version }) }, t("openBoard"))
				: null,
			host.openSession !== undefined ? h("button", { style: S.btn, onClick: () => host.openSession(id) }, t("openInChat")) : null,
		),
		error !== null ? h("div", { style: S.bad }, error) : null,
			lineage.merged ? h(MergeSources, { key: lineage.merge?.id || binding?.mergeId || id, sessionId: id, mergeId: lineage.merge?.id || binding?.mergeId, initial: lineage.merge || { sources: lineage.sources }, navigate, S, T }) : null,
		h(
			"div",
			{ style: S.conv },
			conversation === null && error === null ? h("div", { style: S.empty }, t("loading")) : null,
			messages.length === 0 && conversation !== null ? h("div", { style: S.empty }, t("emptySessions")) : null,
			messages.map((message, index) => {
				const previousInherited = index > 0 && messages[index - 1].seq < inherited;
				const showDivider = inherited > 0 && message.seq >= inherited && previousInherited;
				const isInherited = message.seq < inherited;
				return h(
					"div",
					{ key: message.seq, style: { display: "flex", flexDirection: "column", gap: "6px" } },
					showDivider
						? h(
								"div",
								{ style: S.divider },
								h("span", null, t("inheritedDivider")),
								h("span", { style: S.dividerLine }),
							)
						: null,
					h(
						"div",
						{ style: { ...S.msg, ...(message.role === "user" ? S.msgUser : S.msgAssistant) } },
						h(
							"div",
							{ style: S.msgHead },
							h("span", { style: S.tag }, message.role === "user" ? "我" : "助手"),
							h("span", { style: S.mono }, `#${message.seq}`),
							isInherited ? h("span", { style: S.tag }, "继承") : null,
							h("span", { style: S.spacer }),
							h(
								"button",
								{
									style: S.btn,
									title: t("branchHint"),
									disabled: busySeq !== null || !message.canFork,
									onClick: () => setBranchTarget(message),
								},
								busySeq === message.seq ? t("branching") : `⑂ ${t("branchFrom")}`,
							),
						),
						h("div", { style: S.msgText }, message.text),
					),
				);
			}),
		),
		branchTarget !== null
			? h(BranchModal, {
					message: branchTarget,
					parentHasOrchestrator: Boolean(conversation?.orchestratorEnabled || binding?.orchestratorEnabled || binding?.orchestratorId),
					parentOrchestratorName: binding?.orchestratorId ? (data.store?.orchestrators?.[binding.orchestratorId]?.name || '') : '',
					suggested: suggestedBranchName(
						branchTarget,
						conversation?.title ?? data.sessions?.find((item) => item.id === id)?.title,
						Object.values(data.store?.sessions ?? {}).filter((item) => item.forkFrom?.sessionId === id).length,
					),
					onCancel: () => setBranchTarget(null),
					onConfirm: async (name, inheritOrchestrator) => {
						const childId = await branchFrom(branchTarget, name, inheritOrchestrator);
						// 先关弹窗再跳转 —— 顺序反了会留下一个关不掉的「分叉中…」遮罩
						setBranchTarget(null);
						navigate({ kind: "conversation", id: childId });
					},
				})
			: null,
	);
}

/**
 * 选一条已有对话挂到任务上 —— 带搜索、带标签筛选，选中后给两个动作：
 *  ① **绑定这条对话**：直接把这条会话挂到当前任务（归属合并，会话本身不动）；
 *  ② **从它分叉并绑定**：以它为父 fork 一条子对话（重命名）再绑到当前任务 ——
 *     适合"想在它的上下文中另起一支，又不污染原会话"。
 * 搜索同时匹配标题与标签；标签胶囊点一下就筛。
 */
function ConversationPicker({ sessions, bindings, taskTitle, busy, onCancel, onBind, onFork }) {
	const [query, setQuery] = React.useState("");
	const [labelFilter, setLabelFilter] = React.useState([]);
	const [picked, setPicked] = React.useState(null);
	const [forkName, setForkName] = React.useState("");
	const [mode, setMode] = React.useState("bind");

	// 可用标签：从这些会话里出现过的一律列出，带计数
	const labelCounts = new Map();
	for (const session of sessions) {
		for (const label of bindings[session.id]?.labels ?? []) {
			if (typeof label === "string" && label !== "") labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
		}
	}
	const labels = [...labelCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

	const needle = query.trim().toLowerCase();
	const results = sessions.filter((session) => {
		const binding = bindings[session.id];
		const sessionLabels = binding?.labels ?? [];
		if (labelFilter.length > 0 && !labelFilter.some((label) => sessionLabels.includes(label))) return false;
		if (needle === "") return true;
		const title = (session.title ?? "").toLowerCase();
		if (title.includes(needle)) return true;
		// 标签名也参与搜索：输「支付」能搜到打过这个标签的会话
		return sessionLabels.some((label) => String(label).toLowerCase().includes(needle));
	});

	const selected = picked !== null ? sessions.find((session) => session.id === picked) : undefined;

	const choose = (session) => {
		setPicked(session.id);
		// 分叉默认名：父标题 + 一句提示，用户可改
		const parentTitle = session.title ?? t("untitled");
		setForkName(`${parentTitle} · ${t("branchWord")}`);
	};

	return h(
		"div",
		{ style: S.overlay, onClick: busy ? undefined : onCancel },
		h(
			"div",
			{ style: { ...S.modal, width: "520px" }, onClick: (event) => event.stopPropagation() },
			h("div", { style: { fontSize: "14px", fontWeight: 600 } }, t("pickConversation")),
			h("div", { style: S.modalLabel }, `${t("forTask")}${taskTitle}`),
			h("input", {
				style: S.modalInput,
				autoFocus: true,
				placeholder: t("searchConversationHint"),
				value: query,
				onChange: (event) => setQuery(event.target.value),
			}),
			labels.length > 0
				? h(
						"div",
						{ style: { display: "flex", flexWrap: "wrap", gap: "4px" } },
						labels.map(([label, count]) =>
							h(
								"button",
								{
									key: label,
									style: {
										...labelChipStyle(label),
										cursor: "pointer",
										fontFamily: "inherit",
										opacity: labelFilter.length === 0 || labelFilter.includes(label) ? 1 : 0.45,
									},
									onClick: () =>
										setLabelFilter((prev) => (prev.includes(label) ? prev.filter((item) => item !== label) : [...prev, label])),
								},
								`${label} ${count}`,
							),
						),
					)
				: null,
			h(
				"div",
				{ style: { display: "flex", flexDirection: "column", gap: "2px", maxHeight: "260px", overflow: "auto", borderTop: `${T.hairline} solid ${T.border}`, paddingTop: "6px" } },
				results.length === 0
					? h("div", { style: { ...S.empty, padding: "16px" } }, t("noConversationMatch"))
					: results.map((session) => {
							const binding = bindings[session.id];
							const active = picked === session.id;
							return h(
								"div",
								{
									key: session.id,
									style: {
										...S.labelRow,
										gap: "6px",
										background: active ? C.accent : "transparent",
										border: `${T.hairline} solid ${active ? C.accentStrong : "transparent"}`,
									},
									onClick: () => choose(session),
								},
								h("span", { style: { flex: 1, minWidth: 0, fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, session.title ?? t("untitled")),
								...(binding?.labels ?? []).map((label) => h("span", { key: label, style: labelChipStyle(label) }, label)),
								binding?.project ? h("span", { style: S.tag }, baseName(binding.project)) : h("span", { style: S.tag }, t("recentUnbound")),
							);
						}),
			),
			selected !== undefined
				? h(
						"div",
						{ style: { display: "flex", flexDirection: "column", gap: "6px", borderTop: `${T.hairline} solid ${T.border}`, paddingTop: "8px" } },
						h(
							"div",
							{ style: { display: "flex", gap: "6px" } },
							h("button", { style: mode === "bind" ? S.btnOn : S.btn, onClick: () => setMode("bind") }, t("modeBind")),
							h("button", { style: mode === "fork" ? S.btnOn : S.btn, onClick: () => setMode("fork") }, t("modeFork")),
						),
						mode === "bind"
							? h("div", { style: S.modalLabel }, t("modeBindHint"))
							: h(
									"div",
									{ style: { display: "flex", flexDirection: "column", gap: "4px" } },
									h("div", { style: S.modalLabel }, t("modeForkHint")),
									h("input", {
										style: S.modalInput,
										placeholder: t("branchNamePlaceholder"),
										value: forkName,
										onChange: (event) => setForkName(event.target.value),
									}),
								),
						h(
							"div",
							{ style: { display: "flex", justifyContent: "flex-end", gap: "8px" } },
							h("button", { style: S.btn, onClick: onCancel, disabled: busy }, t("cancel")),
							h(
								"button",
								{
									style: S.btnPrimary,
									disabled: busy,
									onClick: () => {
										if (mode === "bind") void onBind(selected.id);
										else void onFork(selected.id, forkName.trim());
									},
								},
								busy ? t("creating") : mode === "bind" ? t("modeBind") : t("modeFork"),
							),
						),
					)
				: h("div", { style: { ...S.modalLabel, textAlign: "right" } }, t("pickOneFirst")),
			h("div", { style: { display: "flex", justifyContent: "flex-end" } },
				h("button", { style: S.btn, onClick: onCancel, disabled: busy }, t("cancel")),
			),
		),
	);
}

/* ── 视图 3：迭代看板（六列状态 + 右侧对话抽屉） ── */
function NewConversationModal({task,onCancel,onConfirm}) {
	const [name,setName]=React.useState(task.title || '新对话');
	const [prompt,setPrompt]=React.useState('');
	const [busy,setBusy]=React.useState(false);
	const [error,setError]=React.useState('');
	const [projects,setProjects]=React.useState(null);
	const [checking,setChecking]=React.useState(true);
	const [checkError,setCheckError]=React.useState('');
	const probeSequence=React.useRef(0),inFlight=React.useRef(false);
	const operationId=React.useRef(crypto.randomUUID());
	const refreshProjects=async()=>{
		const sequence=++probeSequence.current;
		setChecking(true);setCheckError('');setProjects(null);
		try{const result=await getJson('/projects?id='+encodeURIComponent(task.project));if(sequence===probeSequence.current)setProjects(result);}
		catch(e){if(sequence===probeSequence.current)setCheckError(e.message);}
		finally{if(sequence===probeSequence.current)setChecking(false);}
	};
	React.useEffect(()=>{void refreshProjects();return()=>{probeSequence.current++;};},[task.project]);
	const submit=async()=>{if(inFlight.current||checking||!projects?.canCreate||!name.trim())return;inFlight.current=true;setBusy(true);setError('');try{await onConfirm(name.trim(),prompt.trim(),operationId.current);}catch(e){setError(e.message);}finally{inFlight.current=false;setBusy(false);}};
	return h('div',{style:S.overlay},h('section',{role:'dialog','aria-label':'新建对话',style:S.modal},
		h('strong',null,'新建对话'),
		h('div',{style:S.modalLabel},'创建 Antigravity 会话并立即进入实时对话区（首条消息可选，留空即建空会话）。'),
		h('div',{style:{...S.modalLabel,overflowWrap:'anywhere'}},'工作区目录：',task.project),
		h('div',{'aria-live':'polite',style:{...S.modalLabel,overflowWrap:'anywhere'}},checking?'正在检查工作区目录…':checkError || projects?.message),
		h('div',null,h('button',{style:S.btn,disabled:busy||checking,onClick:()=>void refreshProjects()},'刷新检查')),
		h('label',null,'会话名称',h('input',{'aria-label':'会话名称',style:S.modalInput,value:name,onChange:e=>setName(e.target.value),disabled:busy})),
		h('label',null,'首条消息（可选）',h('textarea',{'aria-label':'首条消息',autoFocus:true,style:{...S.modalInput,minHeight:120,resize:'vertical'},placeholder:'输入你想在新对话中讨论的内容（可留空，进入聊天后再发）',value:prompt,onChange:e=>setPrompt(e.target.value),disabled:busy})),
		error?h('div',{role:'alert',style:{color:C.bad,fontSize:12}},error):null,
		h('div',{style:{display:'flex',justifyContent:'flex-end',gap:8}},
			h('button',{style:S.btn,disabled:busy,onClick:onCancel},'取消'),
			h('button',{style:S.btnPrimary,disabled:busy||checking||!projects?.canCreate||!name.trim(),onClick:()=>void submit()},busy?'正在创建…':prompt.trim()?'创建并发送':'创建并进入对话'),
		),
	));
}

// HTML dialogs work inside the MCP Apps sandbox without allow-modals.
// Browser confirm() is blocked there and silently cancels the legacy action.
function TaskDeleteModal({ task, onClose, onConfirm }) {
	const dialogRef=React.useRef(null);
	const returnFocus=React.useRef(document.activeElement);
	const inFlight=React.useRef(false);
	const [busy,setBusy]=React.useState(false);
	const [error,setError]=React.useState('');
	const titleId=React.useId(),descriptionId=React.useId();
	React.useEffect(()=>{
		const dialog=dialogRef.current;
		dialog.showModal();
		return ()=>{dialog.close();if(returnFocus.current?.isConnected)returnFocus.current.focus();};
	},[]);
	const submit=async()=>{
		if(inFlight.current)return;
		inFlight.current=true;setBusy(true);setError('');
		try{await onConfirm(task);onClose();}
		catch(err){setError(String(err instanceof Error ? err.message : err));}
		finally{inFlight.current=false;setBusy(false);}
	};
	return h('dialog',{
		ref:dialogRef,className:'epoch-delete-dialog',role:'alertdialog',
		'aria-modal':true,'aria-labelledby':titleId,'aria-describedby':descriptionId,'aria-busy':busy,
		style:{...S.modal,fontFamily:T.fontText,fontSize:13,lineHeight:1.5},
		onCancel:event=>{event.preventDefault();if(!inFlight.current)onClose();},
	},
		h('strong',{id:titleId},t('deleteTask')),
		h('div',{style:{fontWeight:600,overflowWrap:'anywhere'}},task.title),
		h('div',{id:descriptionId,style:S.modalLabel},t('confirmDeleteTask')),
		error?h('div',{role:'alert',style:{...S.bad,margin:0}},error):null,
		h('div',{style:{display:'flex',justifyContent:'flex-end',gap:8}},
			h('button',{style:S.btn,autoFocus:true,disabled:busy,onClick:onClose},t('cancel')),
			h('button',{style:{...S.btn,color:C.bad,borderColor:C.bad},disabled:busy,onClick:()=>void submit()},busy?t('deletingTask'):t('confirmDelete')),
		),
	);
}

function NewIterationModal({workspace,onCancel,onConfirm}) {
	const [id,setId]=React.useState('');
	const [name,setName]=React.useState('');
	const [busy,setBusy]=React.useState(false);
	const [error,setError]=React.useState('');
	const submit=async()=>{if(busy||!id.trim())return;setBusy(true);setError('');try{await onConfirm(id.trim(),name.trim() || id.trim());}catch(e){setError(e.message);}finally{setBusy(false);}};
	return h('div',{style:S.overlay},h('section',{role:'dialog','aria-label':'新建迭代',style:S.modal},
		h('strong',null,'新建迭代'),
		h('div',{style:S.modalLabel},`工作区：${workspace.name}`),
		h('label',null,'迭代号',h('input',{'aria-label':'迭代号',autoFocus:true,style:S.modalInput,value:id,onChange:e=>setId(e.target.value),disabled:busy})),
		h('label',null,'迭代名称',h('input',{'aria-label':'迭代名称',style:S.modalInput,value:name,onChange:e=>setName(e.target.value),disabled:busy})),
		error?h('div',{role:'alert',style:{color:C.bad,fontSize:12}},error):null,
		h('div',{style:{display:'flex',justifyContent:'flex-end',gap:8}},
			h('button',{style:S.btn,disabled:busy,onClick:onCancel},'取消'),
			h('button',{style:S.btnPrimary,disabled:busy||!id.trim(),onClick:()=>void submit()},busy?'正在保存…':'创建迭代'),
		),
	));
}

/* ── 视图 0：首页（工作区 / 迭代 / 任务 / 对话的总览） ── */
function HomeView({ data, navigate, reload }) {
	const store = data.store ?? { projects: {}, tasks: {}, sessions: {} };
	const projects = Object.values(store.projects ?? {});
	const workspaces=listWorkspaces(data);
	const tasks = Object.values(store.tasks ?? {});
	const bindings = store.sessions ?? {};
	const sessions = data.sessions ?? [];
	const [creating, setCreating] = React.useState(false);
	const [addingProject, setAddingProject] = React.useState(false);
	const [form, setForm] = React.useState({ project: "", id: "" });
	const [busy, setBusy] = React.useState(false);
	const [error, setError] = React.useState(null);

	// 和画布同一套口径：归属优先，没绑定才退回会话自己的 cwd。
	const workspaceOf = (session) => {
		return sessionWorkspace(session,data);
	};
	const workspacePaths = new Set(workspaces.map(item=>item.path));

	const versionList = projects.flatMap((project) =>
		(project.versions ?? []).map((version) => ({ project, version })),
	);
	const activeVersions = versionList.filter((item) => item.version.status !== "done").length;
	const doneTasks = tasks.filter((task) => task.status === "release").length;
	const boundSessions = sessions.filter((session) => bindings[session.id] !== undefined);
	const unboundSessions = sessions.filter((session) => bindings[session.id] === undefined);

	const conversationsInWorkspace = (path) => workspaces.find(item=>sameWorkspace(item.path,path))?.count ?? 0;
	const tasksInWorkspace = (path) => tasks.filter((task) => sameWorkspace(task.project,path)).length;
	const conversationsOfTask = (taskId) =>
		Object.entries(bindings).filter(([, binding]) => (binding.tasks ?? []).includes(taskId)).length;
	const conversationsOfVersion = (projectPath, versionId) =>
		Object.entries(bindings).filter(
			([, binding]) => binding.project === projectPath && (binding.versions ?? []).includes(versionId),
		).length;
	const tasksOfVersion = (projectPath, versionId) =>
		tasks.filter((task) => task.project === projectPath && task.version === versionId).length;

	const byStatus = Object.fromEntries(statusList.map((status) => [status.id, tasks.filter((task) => task.status === status.id).length]));
	const totalTasks = tasks.length;

	const recent = [...sessions].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 8);

	const createVersion = async () => {
		if (form.project.trim() === "" || form.id.trim() === "") {
			setError("项目路径与迭代号都要填");
			return;
		}
		setBusy(true);
		try {
			await postJson("/version", { project: form.project.trim(), id: form.id.trim() });
			setForm({ project: form.project, id: "" });
			setCreating(false);
			setError(null);
			await reload();
		} catch (err) {
			setError(String(err instanceof Error ? err.message : err));
		} finally {
			setBusy(false);
		}
	};

	const statCard = (label, value, hint, rgb) =>
		h(
			"div",
			{ className: "st-kpi-card" },
			h(
				"div",
				{ className: "st-kpi-head" },
				h("span", null, label),
				h("span", { className: "st-kpi-dot", style: { background: rgb ? rgbOf(rgb, 1) : "var(--st-accent)" } }),
			),
			h("div", { className: "st-kpi-val" }, String(value)),
			hint ? h("div", { className: "st-kpi-hint" }, hint) : null,
		);

	return h(
		"div",
		{ className: "st-home-scroll" },
		h(
			"div",
			{ className: "st-home-inner" },
			h(
				"header",
				{ className: "st-home-hero" },
				h(
					"div",
					null,
					h("h1", null, "工作台总览"),
					h("p", null, t("homeSubtitle")),
				),
				h(
					"div",
					{ className: "st-hero-actions" },
					h("button", { className: "wb-btn", onClick: () => navigate({ kind: "canvas" }) }, t("openCanvas")),
					h("button", { className: "wb-btn wb-btn-primary", onClick: () => navigate({ kind: "board" }) }, t("openBoard")),
				),
			),
			error !== null ? h("div", { style: { ...S.bad, margin: 0 } }, error) : null,
			h(
				"section",
				{ className: "st-kpi-grid" },
				statCard(t("statWorkspaces"), workspacePaths.size, "本地开发目录", "99,102,241"),
				statCard(t("statVersions"), versionList.length, t("statVersionsHint").replace("{n}", String(activeVersions)), "139,92,246"),
				statCard(t("statTasks"), totalTasks, t("statTasksHint").replace("{n}", String(doneTasks)), "245,158,11"),
				statCard(t("statConversations"), sessions.length, t("statConversationsHint").replace("{n}", String(boundSessions.length)), "16,185,129"),
				statCard(t("statUnbound"), unboundSessions.length, unboundSessions.length > 0 ? "可在画布中归类绑定" : "全部已归属", "236,72,153"),
			),
			h(
				"section",
				{ className: "st-bento-card" },
				h(
					"div",
					{ className: "st-card-head" },
					h("h3", { className: "st-card-title" }, t("homeStatusTitle")),
					h("span", { className: "st-card-count" }, totalTasks === 0 ? "0" : `${totalTasks}`),
				),
				totalTasks === 0
					? h("div", { className: "st-empty-state", style: { padding: "14px 8px" } }, "暂无需求任务，可在迭代看板中创建。")
					: h(
							"div",
							{ className: "st-progress-track" },
							statusList.filter((status) => byStatus[status.id] > 0).map((status) =>
								h("div", {
									key: status.id,
									className: "st-progress-seg",
									title: `${statusLabel(status.id)}: ${byStatus[status.id]}`,
									style: { width: `${(byStatus[status.id] / totalTasks) * 100}%`, background: rgbOf(statusRgb(status.id), 0.95) },
								}),
							),
						),
				h(
					"div",
					{ className: "st-legend-row" },
					statusList.map((status) =>
						h(
							"span",
							{ key: status.id, className: "st-legend-item" },
							h("span", { className: "st-legend-dot", style: { background: rgbOf(statusRgb(status.id), 1) } }),
							h("span", null, statusLabel(status.id)),
							h("strong", { style: { fontVariantNumeric: "tabular-nums" } }, String(byStatus[status.id])),
						),
					),
				),
			),
			h(
				"div",
				{ className: "st-bento-grid-2" },
				h(
					"section",
					{ className: "st-bento-card" },
					h(
						"div",
						{ className: "st-card-head" },
						h("h3", { className: "st-card-title" }, t("homeWorkspacesTitle")),
						h("span", { className: "st-card-count" }, String(workspacePaths.size)),
						h("span", { className: "st-spacer" }),
						h("button", { className: "wb-btn wb-btn-sm", onClick: () => setAddingProject(true) }, "＋ 新建项目"),
					),
					workspacePaths.size === 0
						? h("div", { className: "st-empty-state" }, t("homeWorkspacesEmpty"))
						: h(
								"div",
								{ className: "st-list-stack" },
								[...workspacePaths].map((path) => {
									const rgb = workspaceRgb(path);
									const name = workspaces.find(item => item.path === path)?.name || baseName(path) || path;
									return h(
										"div",
										{
											key: path,
											className: "st-list-row",
											onClick: () => navigate({ kind: "canvas", workspace: path }),
										},
										h("span", { className: "st-ws-badge", style: { background: rgbOf(rgb, 0.14), color: rgbOf(rgb, 1) } }, name.slice(0, 1).toUpperCase()),
										h(
											"div",
											{ className: "st-row-body" },
											h("span", { className: "st-row-title" }, name),
											h("span", { className: "st-row-sub", title: path }, path),
										),
										h("span", { className: "wb-chip" }, `${conversationsInWorkspace(path)} 对话`),
										h("span", { className: "wb-chip" }, `${tasksInWorkspace(path)} 任务`),
									);
								}),
							),
				),
				h(
					"section",
					{ className: "st-bento-card" },
					h(
						"div",
						{ className: "st-card-head" },
						h("h3", { className: "st-card-title" }, t("homeVersionsTitle")),
						h("span", { className: "st-card-count" }, String(versionList.length)),
						h("span", { className: "st-spacer" }),
						h("button", { className: "wb-btn wb-btn-sm", onClick: () => setCreating((prev) => !prev) }, `＋ ${t("quickCreate")}`),
					),
					creating
						? h(
								"div",
								{ className: "st-inline-form" },
								h("input", {
									className: "wb-input",
									placeholder: t("projectPath"),
									value: form.project,
									onChange: (event) => setForm({ ...form, project: event.target.value }),
								}),
								h("input", {
									className: "wb-input",
									placeholder: t("versionId"),
									value: form.id,
									onChange: (event) => setForm({ ...form, id: event.target.value }),
									onKeyDown: (event) => {
										if (event.key === "Enter") void createVersion();
									},
								}),
								h(
									"div",
									{ style: { display: "flex", gap: "6px", justifyContent: "flex-end" } },
									h("button", { className: "wb-btn wb-btn-sm", onClick: () => setCreating(false) }, t("cancel")),
									h("button", { className: "wb-btn wb-btn-primary wb-btn-sm", onClick: () => void createVersion(), disabled: busy }, t("submit")),
								),
							)
						: null,
					versionList.length === 0
						? h("div", { className: "st-empty-state" }, t("homeVersionsEmpty"))
						: h(
								"div",
								{ className: "st-list-stack" },
								versionList.map(({ project, version }) => {
									const done = version.status === "done";
									return h(
										"div",
										{
											key: `${project.path}::${version.id}`,
											className: "st-list-row",
											onClick: () => navigate({ kind: "board", project: project.path, version: version.id }),
										},
										h("span", { className: "wb-chip wb-chip-accent", style: { fontFamily: "var(--st-font-mono)" } }, version.id),
										h("span", { className: "st-row-title", style: { flex: 1 } }, `${project.name ?? baseName(project.path)}${version.name !== version.id ? ` · ${version.name}` : ""}`),
										h("span", { className: "wb-chip" }, `${tasksOfVersion(project.path, version.id)} 任务`),
										h("span", { className: "wb-chip" }, `${conversationsOfVersion(project.path, version.id)} 对话`),
										h("span", { className: `wb-status-pill ${done ? 'wb-pill-running' : 'wb-chip-accent'}` }, done ? t("versionDone") : t("versionActive")),
									);
								}),
							),
				),
			),
			h(
				"section",
				{ className: "st-bento-card" },
				h(
					"div",
					{ className: "st-card-head" },
					h("h3", { className: "st-card-title" }, t("homeRecentTitle")),
					h("span", { className: "st-card-count" }, String(recent.length)),
					h("span", { className: "st-spacer" }),
					h("button", { className: "wb-ghost-btn", onClick: () => navigate({ kind: "canvas" }) }, "查看全部 →"),
				),
				recent.length === 0
					? h("div", { className: "st-empty-state" }, t("homeRecentEmpty"))
					: h(
							"div",
							{ className: "st-recent-table" },
							recent.map((session) => {
								const binding = bindings[session.id];
								const rgb = workspaceRgb(binding?.project ?? session.cwd ?? "");
								return h(
									"div",
									{
										key: session.id,
										className: "st-recent-row",
										onClick: () => host.openSession ? host.openSession(session.id) : navigate({ kind: "conversation", id: session.id }),
									},
									h("span", { className: "st-tree-accent-dot", style: { background: rgbOf(rgb, 0.9) } }),
									h("span", { className: "st-row-title", style: { flex: 1, fontWeight: 500 } }, session.title ?? t("untitled")),
									binding !== undefined
										? h("span", { className: "wb-chip" }, `${baseName(binding.project)}${binding.versions?.[0] ? ` · ${binding.versions[0]}` : ""}`)
										: h("span", { className: "wb-chip" }, t("recentUnbound")),
									h("span", { className: "wb-mono", style: { flexShrink: 0 } }, fmtTime(session.createdAt)),
								);
							}),
						),
			),
		),
		addingProject
			? h(NewProjectModal, {
					onCancel: () => setAddingProject(false),
					onConfirm: async ({ project: nextPath, name, initialVersion }) => {
						await postJson('/project', { project: nextPath, name, initialVersion });
						setAddingProject(false);
						await reload();
					},
				})
			: null,
	);
}

export function NewProjectModal({ onCancel, onConfirm }) {
	const [projectPath, setProjectPath] = React.useState("");
	const [name, setName] = React.useState("");
	const [initialVersion, setInitialVersion] = React.useState("v0.1");
	const [busy, setBusy] = React.useState(false);
	const [error, setError] = React.useState("");
	const ref = React.useRef(null);

	React.useEffect(() => {
		ref.current?.showModal();
		return () => ref.current?.close();
	}, []);

	const pickDir = async () => {
		if (!window.workbenchDesktop?.pickDirectory) return;
		const picked = await window.workbenchDesktop.pickDirectory();
		if (picked) {
			setProjectPath(picked);
			if (!name.trim()) setName(baseName(picked));
		}
	};

	const submit = async () => {
		const cleanPath = projectPath.trim();
		if (busy || !cleanPath) return;
		setBusy(true);
		setError("");
		try {
			await onConfirm({ project: cleanPath, name: name.trim(), initialVersion: initialVersion.trim() });
		} catch (err) {
			setError(String(err instanceof Error ? err.message : err));
			setBusy(false);
		}
	};

	return h('dialog', { ref, className: 'wb-dialog', 'data-new-project-modal': '1', onCancel: e => { e.preventDefault(); if (!busy) onCancel(); } },
		h('div', { className: 'wb-dialog-head' },
			h('strong', null, '新建项目 / 工作区'),
			h('span', null, '登记一个本地开发目录到工作台，可选同时初始化首个迭代以便直接建任务')),
		h('label', { className: 'wb-field' }, '项目目录（本地绝对路径）',
			h('div', { style: { display: 'flex', gap: 8 } },
				h('input', {
					'aria-label': '项目目录绝对路径',
					autoFocus: true,
					value: projectPath,
					placeholder: '例如 D:\\VibeProject\\MyApp',
					onChange: e => setProjectPath(e.target.value),
					onKeyDown: e => { if (e.key === 'Enter') void submit(); },
					style: { flex: 1 },
				}),
				window.workbenchDesktop?.pickDirectory
					? h('button', { type: 'button', className: 'wb-btn', onClick: () => void pickDir() }, '浏览…')
					: null)),
		h('label', { className: 'wb-field' }, '项目名称（可选）',
			h('input', {
				'aria-label': '项目显示名称',
				value: name,
				placeholder: '留空默认使用目录名',
				onChange: e => setName(e.target.value),
				onKeyDown: e => { if (e.key === 'Enter') void submit(); },
			})),
		h('label', { className: 'wb-field' }, '首个迭代号（可选）',
			h('input', {
				'aria-label': '首个迭代号',
				value: initialVersion,
				placeholder: '例如 v0.1（留空则暂不创建迭代）',
				onChange: e => setInitialVersion(e.target.value),
				onKeyDown: e => { if (e.key === 'Enter') void submit(); },
			})),
		error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error) : null,
		h('div', { className: 'wb-dialog-actions' },
			h('button', { type: 'button', className: 'wb-btn', disabled: busy, onClick: onCancel }, '取消'),
			h('button', { type: 'button', className: 'wb-btn wb-btn-primary', disabled: busy || !projectPath.trim(), onClick: () => void submit() }, busy ? '创建中…' : '创建项目')));
}

/* ── 应用外壳：四个视图 + 数据加载 ── */
export function EpochApp({
	onBack = () => bridge.close(),
	initialView = { kind: "home" },
	standalone = false,
	onViewChange,
	onNewChat,
	onOpenSession,
	onMoveProject,
	onDataChange,
	globalApprovals = [],
	globalQuestions = [],
}) {
	const canvasMemory = React.useRef(initialView.canvas || {});
	const rememberCanvas = React.useCallback(next => { canvasMemory.current = next; }, []);
	const [view, setView] = React.useState(initialView);
	const [activeWorkspace, setActiveWorkspace] = React.useState(initialView.workspace ?? initialView.project ?? '');
	const [data, setData] = React.useState(null);
	const [mergeTarget, setMergeTarget] = React.useState(null);
	const [error, setError] = React.useState(null);

	const reload = React.useCallback(async (opts = {}) => {
		try {
			const fresh = opts && typeof opts === 'object' && opts.fresh ? '&fresh=1' : '';
			const notifyShell = !(opts && typeof opts === 'object' && opts.localOnly);
			const body = await getJson(`/state?t=${Date.now()}${fresh}`);
			setStatusList(body.store?.statuses ?? body.statuses);
			setLabelColors(body.store?.labelColors ?? {});
			setData(body);
			setError(null);
			if (notifyShell) void onDataChange?.(body);
		} catch (err) {
			setError(String(err instanceof Error ? err.message : err));
		}
	}, [onDataChange]);
	React.useEffect(() => {
		void reload({ localOnly: true });
	}, [reload]);
	React.useEffect(() => subscribeEvents(event => {
		if (event.type === 'catalog.updated' || (event.type === 'engine.status' && event.connected)) {
			void reload({ localOnly: true });
		}
	}), [reload]);
	React.useEffect(() => bridge.watchStatuses(() => [...document.querySelectorAll('[data-epoch-session-id]')].filter(el => {
		const rect = el.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
	}).map(el => el.getAttribute('data-epoch-session-id'))), []);

	const navigate = (next) => {
		if (next.kind === 'board') {
			const explicitWs = next.workspace ?? next.project;
			if (explicitWs !== undefined) {
				next = { ...next, workspace: explicitWs, explicitScope: true };
			} else if (activeWorkspace && !next.contextWorkspace && !next.explicitScope) {
				next = { ...next, contextWorkspace: activeWorkspace };
			}
		}
		if (next.kind === 'canvas' && next.workspace === undefined && activeWorkspace) next = { ...next, workspace: activeWorkspace };
		if (next.kind === 'canvas' && next.canvas === undefined) next = { ...next, canvas: canvasMemory.current };
		if (next.project !== undefined || next.workspace !== undefined) setActiveWorkspace(next.project ?? next.workspace);
		setView(next);
		onViewChange?.(next.kind);
		void reload({ localOnly: true });
	};

	if (data === null) {
		return h(
			"div",
			{ className: "st-view" },
			h("div", { className: "st-empty-state", style: { margin: "auto" } }, error !== null ? `${t("loadFailed")}${error}` : t("loading")),
		);
	}

	const body =
		view.kind === 'merge-lineage'
			? h(MergeLineageBoundary, { key: view.id, returnTo: view.returnTo, navigate, S }, h(MergeLineageView, { data, id: view.id, returnTo: view.returnTo, navigate, S, T }))
		: view.kind === "conversation"
			? h(ConversationView, { data, id: view.id, navigate, reload, backTo: view.backTo })
			: view.kind === "board"
				? h(DualBoardView, {
					data,
					selection: view,
					navigate,
					reload,
					onWorkspaceChange: setActiveWorkspace,
					onNewChat,
					onOpenSession,
					onMoveProject,
					globalApprovals,
					globalQuestions,
				})
				: view.kind === "canvas"
					? h(CanvasView, { data, reload, navigate, error, initialWorkspace: view.workspace, canvasOptions: view.canvas || canvasMemory.current, initialFocusId: view.focusId, returnTo: view.returnTo, onCanvasChange: rememberCanvas, onWorkspaceChange: setActiveWorkspace, onMerge: setMergeTarget, onNewChat })
					: h(HomeView, { data, navigate, reload });

	return h(
		"div",
		{ className: "st-view" },
		!standalone
			? h(
					"div",
					{ style: S.bar },
					h("button", { style: S.btn, onClick: onBack }, `← ${t("back")}`),
					h("span", { style: { width: "10px" } }),
					h("button", { "data-de-tab": "1", style: view.kind === "home" ? S.tabOn : S.tab, onClick: () => navigate({ kind: "home" }) }, t("tabHome")),
					h("button", { "data-de-tab": "1", style: view.kind === "canvas" ? S.tabOn : S.tab, onClick: () => navigate({ kind: "canvas" }) }, t("tabCanvas")),
					h("button", { "data-de-tab": "1", style: view.kind === "board" ? S.tabOn : S.tab, onClick: () => navigate({ kind: "board" }) }, t("tabBoard")),
					h("span", { style: S.spacer }),
					error !== null ? h("span", { style: { fontSize: "12px", color: C.bad } }, error) : null,
				)
			: null,
		h("div", { style: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" } }, data.warning ? h("div", { role: "status", style: S.warn }, data.warning) : null, body),
		mergeTarget?.history ? h(MergeHistoryModal, { data, S, T, onClose: () => { setMergeTarget(null); void reload(); }, onSelect: merge => setMergeTarget({ mergeId: merge.id, project: merge.project }) }) : mergeTarget ? h(MergeConversationModal, {
			key: mergeTarget.mergeId || 'new-merge', data, target: mergeTarget, S, T, C,
			onClose: () => { setMergeTarget(null); void reload(); },
			onCreated: async childId => { setMergeTarget(null); await reload(); navigate({ kind: 'conversation', id: childId }); await host.openSession(childId); },
		}) : null,
	);
}

/* ── 侧栏图标 ── */
function EpochIcon(props) {
	const size = props?.size ?? 18;
	return h(
		"svg",
		{ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" },
		h("circle", { cx: 6, cy: 6, r: 2.2 }),
		h("circle", { cx: 6, cy: 18, r: 2.2 }),
		h("circle", { cx: 18, cy: 12, r: 2.2 }),
		h("path", { d: "M6 8.2v7.6" }),
		h("path", { d: "M8.2 6.9c4.2 0 4.6 5.1 7.4 5.1" }),
		h("path", { d: "M8.2 17.1c4.2 0 4.6-5.1 7.4-5.1" }),
	);
}


export {installStyle};
