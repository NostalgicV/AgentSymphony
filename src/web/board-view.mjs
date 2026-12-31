import * as React from 'react';
import { bridge } from './bridge.mjs';
import { StudioSelect } from './studio-select.mjs';
import { listWorkspaces } from '../core/workspaces.mjs';
import { useWorkspaceRepos } from './workspace-repos.mjs';
import {
  BOARD_STATUSES,
  BOARD_STATUS_MAP,
  UNCATEGORIZED_ID,
  UNCATEGORIZED_META,
  UNASSIGNED_REPO_ID,
  UNASSIGNED_REPO_LABEL,
  VALID_MANUAL_BOARD_STATUSES,
  buildBoardThreads,
  cleanCategoryIds,
  cleanRepos,
  filterBoardThreads,
  formatBoardMarkdown,
  getCategories,
  hasWorkspaceCategories,
  hexToRgba,
  shortWorkspaceName,
} from '../shared/board-shared.mjs';

const h = React.createElement;
const BOARD_MODE_KEY = 'wb-board-view-mode';
const BOARD_LAYOUT_KEY = 'wb-board-cat-layout';
const BOARD_GROUPBY_KEY = 'wb-board-cat-groupby';
const DONE_COLLAPSED_KEY = 'wb-board-done-collapsed';
const BOARD_FILTERS_KEY = 'wb-board-filters-v1';
const BOARD_SAVED_VIEWS_KEY = 'wb-board-saved-views-v1';
const MAX_INLINE_WORKSPACE_TABS = 6;

const DEFAULT_FILTER_STATE = {
  workspace: '',
  category: '',
  repo: '',
  timeRange: 'all',
  showArchived: false,
  onlyActive: false,
};

function readJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch { /* ignore */ }
}

function readModeFilters(mode) {
  const all = readJsonStorage(BOARD_FILTERS_KEY, {});
  const entry = all && typeof all === 'object' ? all[mode] : null;
  if (!entry || typeof entry !== 'object') return { ...DEFAULT_FILTER_STATE };
  return {
    workspace: typeof entry.workspace === 'string' ? entry.workspace : '',
    category: typeof entry.category === 'string' ? entry.category : '',
    repo: typeof entry.repo === 'string' ? entry.repo : '',
    timeRange: ['all', 'today', '7d', '30d'].includes(entry.timeRange) ? entry.timeRange : 'all',
    showArchived: Boolean(entry.showArchived),
    onlyActive: Boolean(entry.onlyActive),
  };
}

function saveModeFilters(mode, filters) {
  const all = readJsonStorage(BOARD_FILTERS_KEY, {});
  const next = all && typeof all === 'object' ? { ...all } : {};
  next[mode] = {
    workspace: filters.workspace || '',
    category: filters.category || '',
    repo: filters.repo || '',
    timeRange: filters.timeRange || 'all',
    showArchived: Boolean(filters.showArchived),
    onlyActive: Boolean(filters.onlyActive),
  };
  writeJsonStorage(BOARD_FILTERS_KEY, next);
}

export function readSavedBoardViews() {
  const raw = readJsonStorage(BOARD_SAVED_VIEWS_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter(v => v && typeof v.id === 'string' && typeof v.name === 'string' && v.name.trim());
}

function normWsKey(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

const COLOR_PRESETS = [
  // Row 1: vivid primary hues
  '#ef4444', '#f97316', '#f59e0b', '#eab308',
  '#84cc16', '#22c55e', '#10b981', '#14b8a6',
  '#06b6d4', '#0ea5e9', '#3b82f6', '#6366f1',
  // Row 2: rich secondary / deep / neutral hues
  '#8b5cf6', '#a855f7', '#d946ef', '#ec4899',
  '#f43f5e', '#dc2626', '#c2410c', '#b45309',
  '#15803d', '#0f766e', '#1d4ed8', '#64748b',
];

function normalizeHex(hex, fallback = '#6366f1') {
  const clean = String(hex || '').trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(clean)) return clean;
  if (/^#[0-9a-f]{3}$/.test(clean)) {
    return `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`;
  }
  return fallback;
}

function hslToHex(hDeg, sPct, lPct) {
  const s = sPct / 100;
  const l = lPct / 100;
  const k = n => (n + hDeg / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = x => Math.round(255 * x).toString(16).padStart(2, '0');
  return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`;
}

function hexToRgb(hex) {
  const full = normalizeHex(hex).slice(1);
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function colorDist(hexA, hexB) {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

function pickNextColor(existingCats = [], excludeColor = '') {
  const usedSet = new Set();
  const usedList = [];
  for (const cat of existingCats || []) {
    const c = normalizeHex(cat?.color, '');
    if (c && !usedSet.has(c)) {
      usedSet.add(c);
      usedList.push(c);
    }
  }
  const ex = normalizeHex(excludeColor, '');
  if (ex && !usedSet.has(ex)) usedList.push(ex);

  // 1. Prefer unused curated presets maximizing visual distance from existing colors
  const unusedPresets = COLOR_PRESETS.filter(c => !usedSet.has(c) && c !== ex);
  if (unusedPresets.length > 0) {
    if (!usedList.length) return unusedPresets[0];
    let best = unusedPresets[0];
    let bestMinDist = -1;
    for (const cand of unusedPresets) {
      let minDist = Infinity;
      for (const u of usedList) {
        minDist = Math.min(minDist, colorDist(cand, u));
      }
      if (minDist > bestMinDist) {
        bestMinDist = minDist;
        best = cand;
      }
    }
    return best;
  }

  // 2. Beyond 24 tags: generate visually distinct golden-angle HSL colors (never repeat!)
  let bestGen = hslToHex(((usedList.length + 1) * 137.508) % 360, 70, 48);
  let bestGenDist = -1;
  const baseIdx = usedList.length;
  for (let step = 0; step < 36; step += 1) {
    const hue = ((baseIdx + step) * 137.508 + 17) % 360;
    const sat = 66 + (step % 3) * 8;
    const light = 42 + (step % 4) * 5;
    const cand = hslToHex(hue, sat, light);
    if (usedSet.has(cand) || cand === ex) continue;
    let minDist = Infinity;
    for (const u of usedList) {
      minDist = Math.min(minDist, colorDist(cand, u));
    }
    if (minDist > bestGenDist) {
      bestGenDist = minDist;
      bestGen = cand;
    }
  }
  return bestGen;
}

function buildUsedColorMap(cats = [], excludeCatId = '') {
  const map = new Map();
  for (const cat of cats || []) {
    if (!cat || (excludeCatId && cat.id === excludeCatId)) continue;
    const hex = normalizeHex(cat.color, '');
    if (!hex) continue;
    if (!map.has(hex)) map.set(hex, []);
    if (cat.name) map.get(hex).push(cat.name);
  }
  return map;
}

function findDuplicateColorUpdates(cats = []) {
  const seen = new Set();
  const virtualList = [];
  const updates = [];
  for (const cat of cats || []) {
    const cur = normalizeHex(cat?.color, '#6366f1');
    if (!seen.has(cur)) {
      seen.add(cur);
      virtualList.push({ color: cur });
    } else {
      const nextColor = pickNextColor(virtualList, cur);
      seen.add(nextColor);
      virtualList.push({ color: nextColor });
      updates.push({ id: cat.id, name: cat.name, color: nextColor });
    }
  }
  return updates;
}

function LabelColorSwatchRow({ value, onChange, usedMap = null, existingCats = [], disabled = false, compact = false }) {
  const current = normalizeHex(value);
  return h('div', { className: `bd-color-palette-wrap ${compact ? 'compact' : ''}`, 'data-label-color-palette': '1' },
    h('div', { className: 'bd-color-palette' },
      COLOR_PRESETS.map(hex => {
        const active = current === hex;
        const usedBy = usedMap?.get(hex);
        const isUsed = Boolean(usedBy?.length) && !active;
        return h('button', {
          key: hex,
          type: 'button',
          disabled,
          className: `bd-color-swatch ${active ? 'active' : ''} ${isUsed ? 'used' : ''}`,
          'data-color-swatch': hex,
          'aria-label': `选择颜色 ${hex}${usedBy?.length ? `（已用于 ${usedBy.join('、')}）` : ''}`,
          'aria-pressed': active,
          title: usedBy?.length ? `${hex} · 已用于：${usedBy.join('、')}` : hex,
          style: { background: hex },
          onClick: () => onChange?.(hex),
        });
      })),
    h('div', { className: 'bd-color-palette-actions' },
      h('button', {
        type: 'button',
        disabled,
        className: 'bd-custom-color-btn',
        'data-color-shuffle-btn': '1',
        title: '自动分配一个未使用的高区分度新颜色',
        onClick: () => onChange?.(pickNextColor(existingCats, current)),
      }, '换一色'),
      h('label', {
        className: `bd-custom-color-btn ${!COLOR_PRESETS.includes(current) ? 'active' : ''}`,
        title: `自定义颜色（当前 ${current}）`,
      },
      h('input', {
        type: 'color',
        disabled,
        value: current,
        'aria-label': '自定义标签颜色',
        onChange: e => onChange?.(normalizeHex(e.target.value, current)),
      }),
      h('span', {
        className: 'bd-custom-color-dot',
        style: { background: current },
      }),
      !compact ? h('span', null, '自定义') : null)));
}

function fmtRelative(ms) {
  if (!ms) return '';
  const diff = Math.max(0, Date.now() - ms);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}个月前`;
  return `${Math.floor(months / 12)}年前`;
}

function readStorage(key, fallback) {
  try {
    const val = localStorage.getItem(key);
    return val ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, val) {
  try {
    localStorage.setItem(key, val);
  } catch { /* ignore */ }
}

function attentionLabel(reason) {
  if (reason === 'approval') return '待授权';
  if (reason === 'question') return '待回复';
  if (reason === 'error') return '执行异常';
  return '待处理';
}

function statusDotClass(thread) {
  if (thread.effectiveState === 'waiting_approval' || thread.effectiveState === 'waiting_input') return 'warn';
  if (thread.effectiveState === 'error') return 'err';
  if (thread.effectiveState === 'running') return 'running';
  if (thread.boardColumn === 'done' || thread.isArchived) return 'done';
  if (thread.boardColumn === 'review') return 'review';
  return 'idle';
}

function shortEngineLabel(thread) {
  const raw = thread.model || '';
  if (raw) {
    return raw.length > 24 ? `${raw.slice(0, 22)}…` : raw;
  }
  const eng = String(thread.engine || '');
  if (eng === 'codex') return 'Codex';
  if (eng === 'openai') return 'OpenAI';
  return 'Antigravity';
}

export function DualBoardView({
  data,
  selection = {},
  navigate,
  reload,
  onWorkspaceChange,
  onNewChat,
  onOpenSession,
  onMoveProject,
  globalApprovals = [],
  globalQuestions = [],
}) {
  const initialMode = (() => {
    const saved = selection.mode || readStorage(BOARD_MODE_KEY, 'status');
    return saved === 'category' ? 'category' : 'status';
  })();
  const explicitWorkspace = selection.workspace !== undefined
    ? selection.workspace
    : (selection.project !== undefined ? selection.project : undefined);
  const initialFilters = (() => {
    const persisted = readModeFilters(initialMode);
    const hasExplicitWs = explicitWorkspace !== undefined;
    const hasExplicitScope = Boolean(selection.explicitScope || hasExplicitWs || selection.category !== undefined);
    const resolvedWs = hasExplicitWs
      ? (explicitWorkspace || '')
      : (selection.contextWorkspace || persisted.workspace || '');
    const resolvedCat = selection.category !== undefined
      ? (selection.category || '')
      : (hasExplicitScope ? '' : persisted.category);
    return {
      workspace: resolvedWs,
      category: resolvedCat,
      repo: selection.repo !== undefined ? (selection.repo || '') : (hasExplicitScope ? '' : (persisted.repo || '')),
      timeRange: selection.timeRange !== undefined ? selection.timeRange : (hasExplicitScope ? 'all' : persisted.timeRange),
      showArchived: selection.showArchived !== undefined ? Boolean(selection.showArchived) : (hasExplicitScope ? false : persisted.showArchived),
      onlyActive: selection.onlyActive !== undefined
        ? Boolean(selection.onlyActive)
        : (hasExplicitScope ? false : persisted.onlyActive),
    };
  })();

  const [viewMode, setViewMode] = React.useState(initialMode);
  const [catLayout, setCatLayout] = React.useState(() => (
    readStorage(BOARD_LAYOUT_KEY, 'columns') === 'list' ? 'list' : 'columns'
  ));
  const [catGroupBy, setCatGroupBy] = React.useState(() => (
    readStorage(BOARD_GROUPBY_KEY, 'category') === 'repo' ? 'repo' : 'category'
  ));
  const [doneCollapsed, setDoneCollapsed] = React.useState(() => readStorage(DONE_COLLAPSED_KEY, '0') === '1');

  const [query, setQuery] = React.useState(selection.query || '');
  const [workspace, setWorkspace] = React.useState(initialFilters.workspace);
  const [categoryFilter, setCategoryFilter] = React.useState(initialFilters.category);
  const [repoFilter, setRepoFilter] = React.useState(initialFilters.repo);
  const [timeRange, setTimeRange] = React.useState(initialFilters.timeRange);
  const [showArchived, setShowArchived] = React.useState(initialFilters.showArchived);
  const [onlyActive, setOnlyActive] = React.useState(initialFilters.onlyActive);

  // Saved custom views
  const [savedViews, setSavedViews] = React.useState(() => readSavedBoardViews());
  const [savingView, setSavingView] = React.useState(false);
  const [saveViewName, setSaveViewName] = React.useState('');

  const [selectedId, setSelectedId] = React.useState(selection.sessionId || null);
  const [notice, setNotice] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  // Drag & drop state
  const draggedIdRef = React.useRef(null);
  const [draggedId, setDraggedId] = React.useState(null);
  const [dropCol, setDropCol] = React.useState(null);

  // Quick category popover on a card
  const [quickCatCardId, setQuickCatCardId] = React.useState(null);

  // Category CRUD UI state
  const [addingCat, setAddingCat] = React.useState(false);
  const [newCatName, setNewCatName] = React.useState('');
  const [newCatColor, setNewCatColor] = React.useState('#6366f1');
  const [newCatScope, setNewCatScope] = React.useState('');
  const [catMenuId, setCatMenuId] = React.useState(null);
  const [inlineColorOpen, setInlineColorOpen] = React.useState(false);
  const [mgrRowColorId, setMgrRowColorId] = React.useState('');
  const [mgrRowColorPos, setMgrRowColorPos] = React.useState(null);
  const [catDrafts, setCatDrafts] = React.useState({});
  const [catManagerOpen, setCatManagerOpen] = React.useState(false);
  const [catManagerScope, setCatManagerScope] = React.useState('');
  const [mgrNewName, setMgrNewName] = React.useState('');
  const [mgrNewColor, setMgrNewColor] = React.useState(() => COLOR_PRESETS[0]);
  const [confirmDeleteCatId, setConfirmDeleteCatId] = React.useState('');
  const [insRepoDraft, setInsRepoDraft] = React.useState('');
  const draggedFromColRef = React.useRef('');

  // Inspector drafts
  const [summaryDraft, setSummaryDraft] = React.useState('');
  const [tagDraft, setTagDraft] = React.useState('');

  // Export Markdown modal
  const [exportModal, setExportModal] = React.useState(null); // { title, groupBy, onlyCategory? }
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => setNotice(''), 2800);
    return () => clearTimeout(t);
  }, [notice]);

  React.useEffect(() => {
    const closeMenus = e => {
      if (!e.target?.closest?.('.bd-quick-cat-wrap')) setQuickCatCardId(null);
      if (!e.target?.closest?.('.bd-col-menu-wrap')) setCatMenuId(null);
      if (!e.target?.closest?.('.bd-inline-color-wrap')) setInlineColorOpen(false);
      if (!e.target?.closest?.('.bd-mgr-row-color-wrap') && !e.target?.closest?.('[data-mgr-row-color-pop]')) {
        setMgrRowColorId('');
        setMgrRowColorPos(null);
      }
    };
    document.addEventListener('pointerdown', closeMenus);
    return () => document.removeEventListener('pointerdown', closeMenus);
  }, []);

  // Persist per-mode filters whenever changed
  React.useEffect(() => {
    saveModeFilters(viewMode, { workspace, category: categoryFilter, repo: repoFilter, timeRange, showArchived, onlyActive });
  }, [viewMode, workspace, categoryFilter, repoFilter, timeRange, showArchived, onlyActive]);

  const switchMode = next => {
    if (next === viewMode) return;
    const savedNext = readModeFilters(next);
    setViewMode(next);
    writeStorage(BOARD_MODE_KEY, next);
    // Keep current workspace if already narrowed; otherwise restore target mode's remembered workspace
    if (!workspace && savedNext.workspace) setWorkspace(savedNext.workspace);
    setCategoryFilter(savedNext.category);
    setRepoFilter(savedNext.repo || '');
    setTimeRange(savedNext.timeRange);
    setShowArchived(savedNext.showArchived);
    setOnlyActive(savedNext.onlyActive);
  };

  const switchCatGroupBy = next => {
    setCatGroupBy(next);
    writeStorage(BOARD_GROUPBY_KEY, next);
  };

  const applyViewPreset = preset => {
    if (!preset) return;
    const nextMode = preset.mode === 'category' ? 'category' : 'status';
    setViewMode(nextMode);
    writeStorage(BOARD_MODE_KEY, nextMode);
    const nextWs = preset.workspace !== undefined ? (preset.workspace || '') : workspace;
    setWorkspace(nextWs);
    setCategoryFilter(preset.category || '');
    setTimeRange(preset.timeRange || 'all');
    setShowArchived(Boolean(preset.showArchived));
    setOnlyActive(Boolean(preset.onlyActive));
    if (preset.query !== undefined) setQuery(preset.query || '');
    if (nextWs) onWorkspaceChange?.(nextWs);
    saveModeFilters(nextMode, {
      workspace: nextWs,
      category: preset.category || '',
      timeRange: preset.timeRange || 'all',
      showArchived: Boolean(preset.showArchived),
      onlyActive: Boolean(preset.onlyActive),
    });
  };

  const commitSaveView = () => {
    const clean = saveViewName.trim().slice(0, 20);
    if (!clean) return;
    const next = [
      ...savedViews.filter(v => v.name !== clean),
      {
        id: `view_${Date.now().toString(36)}`,
        name: clean,
        mode: viewMode,
        workspace,
        category: categoryFilter,
        timeRange,
        showArchived,
        onlyActive,
      },
    ];
    setSavedViews(next);
    writeJsonStorage(BOARD_SAVED_VIEWS_KEY, next);
    setSaveViewName('');
    setSavingView(false);
    setNotice(`已保存视图「${clean}」`);
  };

  const removeSavedView = id => {
    const next = savedViews.filter(v => v.id !== id);
    setSavedViews(next);
    writeJsonStorage(BOARD_SAVED_VIEWS_KEY, next);
  };

  const switchCatLayout = next => {
    setCatLayout(next);
    writeStorage(BOARD_LAYOUT_KEY, next);
  };

  const toggleDoneCollapsed = () => {
    setDoneCollapsed(prev => {
      const next = !prev;
      writeStorage(DONE_COLLAPSED_KEY, next ? '1' : '0');
      return next;
    });
  };

  const workspaces = React.useMemo(() => listWorkspaces(data || {}), [data]);

  const { categories, threads } = React.useMemo(() => buildBoardThreads({
    store: data?.store || {},
    sessions: data?.sessions || [],
    globalApprovals,
    globalQuestions,
    workspace,
    activeDelegationIds: data?.activeDelegationIds ?? null,
  }), [data?.store, data?.sessions, data?.activeDelegationIds, globalApprovals, globalQuestions, workspace]);

  const isWsCustomized = Boolean(workspace && hasWorkspaceCategories(data?.store, workspace));
  const currentWsLabel = workspace ? shortWorkspaceName(workspace, data?.store?.projects) : '';

  // Keep persisted workspace valid if deleted/renamed
  React.useEffect(() => {
    if (!workspace) return;
    const wKey = normWsKey(workspace);
    const existsInWs = workspaces.some(w => normWsKey(w.path) === wKey);
    const existsInThreads = threads.some(t => normWsKey(t.cwd) === wKey);
    if (workspaces.length > 0 && !existsInWs && !existsInThreads) {
      setWorkspace('');
    }
  }, [workspace, workspaces, threads]);

  // Keep category filter valid when switching workspaces
  React.useEffect(() => {
    if (!categoryFilter || categoryFilter === UNCATEGORIZED_ID) return;
    if (!categories.some(c => c.id === categoryFilter)) {
      setCategoryFilter('');
    }
  }, [categories, categoryFilter]);

  // Per-workspace quick tab stats & cross-workspace urgent/running reminder
  const workspaceTabStats = React.useMemo(() => {
    const byKey = new Map();
    for (const w of workspaces) {
      byKey.set(normWsKey(w.path), { path: w.path, name: w.name || w.path, count: 0, running: 0, attention: 0, lastMs: 0 });
    }
    let allCount = 0;
    let allRunning = 0;
    let allAttention = 0;
    for (const t of threads) {
      if (!showArchived && t.isArchived) continue;
      allCount += 1;
      if (t.boardColumn === 'running') allRunning += 1;
      if (t.boardColumn === 'attention') allAttention += 1;
      const k = normWsKey(t.cwd);
      if (!k) continue;
      let st = byKey.get(k);
      if (!st) {
        st = { path: t.cwd, name: t.workspaceName || t.cwd, count: 0, running: 0, attention: 0, lastMs: 0 };
        byKey.set(k, st);
      }
      st.count += 1;
      if (t.boardColumn === 'running') st.running += 1;
      if (t.boardColumn === 'attention') st.attention += 1;
      st.lastMs = Math.max(st.lastMs, t.lastActiveAtMs || 0);
    }
    const list = [...byKey.values()].sort((a, b) => (
      (b.attention - a.attention)
      || (b.running - a.running)
      || (b.count - a.count)
      || (b.lastMs - a.lastMs)
    ));
    const curKey = normWsKey(workspace);
    let otherActive = 0;
    let otherAttention = 0;
    if (curKey) {
      for (const st of list) {
        if (normWsKey(st.path) !== curKey) {
          otherActive += st.running + st.attention;
          otherAttention += st.attention;
        }
      }
    }
    return { list, allCount, allRunning, allAttention, otherActive, otherAttention };
  }, [workspaces, threads, showArchived, workspace]);

  // Per-label counts inside the active workspace scope (a multi-label thread counts in each label)
  const categoryPillCounts = React.useMemo(() => {
    const scopeList = filterBoardThreads(threads, { workspace, showArchived, timeRange });
    const map = new Map();
    let total = 0;
    let uncat = 0;
    for (const t of scopeList) {
      total += 1;
      const cats = Array.isArray(t.categories) ? t.categories : [];
      if (!cats.length) uncat += 1;
      else {
        for (const cid of cats) map.set(cid, (map.get(cid) || 0) + 1);
      }
    }
    return { total, uncat, map };
  }, [threads, workspace, showArchived, timeRange]);

  const activePresetMatch = id => {
    if (id === 'global-watch') return viewMode === 'status' && !workspace && !categoryFilter && onlyActive && !showArchived;
    if (id === 'recent-7d') return viewMode === 'category' && timeRange === '7d' && !onlyActive && !showArchived;
    return false;
  };

  const openAddCategory = () => {
    const scope = workspace || '';
    const existing = getCategories(data?.store || {}, scope);
    setNewCatScope(scope);
    setNewCatName('');
    setNewCatColor(pickNextColor(existing));
    setInlineColorOpen(false);
    setAddingCat(true);
  };

  const openCatManager = (targetScope = workspace || '') => {
    const scope = targetScope || '';
    const existing = getCategories(data?.store || {}, scope);
    setCatManagerScope(scope);
    setMgrNewName('');
    setMgrNewColor(pickNextColor(existing));
    setMgrRowColorId('');
    setConfirmDeleteCatId('');
    setCatMenuId(null);
    setCatManagerOpen(true);
  };

  const managerCats = React.useMemo(
    () => (catManagerOpen ? getCategories(data?.store || {}, catManagerScope) : []),
    [catManagerOpen, data?.store, catManagerScope],
  );
  const managerUsedColorMap = React.useMemo(() => buildUsedColorMap(managerCats), [managerCats]);
  const managerDupUpdates = React.useMemo(() => findDuplicateColorUpdates(managerCats), [managerCats]);
  const inlineScopeCats = React.useMemo(
    () => (addingCat ? getCategories(data?.store || {}, workspace || newCatScope || '') : []),
    [addingCat, data?.store, workspace, newCatScope],
  );
  const inlineUsedColorMap = React.useMemo(() => buildUsedColorMap(inlineScopeCats), [inlineScopeCats]);
  const managerIsCustomized = Boolean(catManagerScope && hasWorkspaceCategories(data?.store, catManagerScope));
  const managerUsageCounts = React.useMemo(() => {
    const map = new Map();
    if (!catManagerOpen) return map;
    const scopeKey = normWsKey(catManagerScope);
    for (const t of threads) {
      if (scopeKey) {
        if (normWsKey(t.cwd) !== scopeKey) continue;
      } else if (hasWorkspaceCategories(data?.store, t.cwd)) {
        continue;
      }
      for (const cid of t.categories || []) {
        map.set(cid, (map.get(cid) || 0) + 1);
      }
    }
    return map;
  }, [catManagerOpen, catManagerScope, threads, data?.store]);

  const selectedThread = React.useMemo(
    () => (selectedId ? threads.find(t => t.id === selectedId) || null : null),
    [selectedId, threads],
  );
  const activeWsRepos = useWorkspaceRepos(workspace, data?.store);
  const selectedThreadRepos = useWorkspaceRepos(selectedThread?.cwd || '', data?.store);

  const filteredThreads = React.useMemo(() => filterBoardThreads(threads, {
    query,
    workspace,
    category: categoryFilter,
    repo: repoFilter,
    timeRange,
    showArchived,
    onlyActive,
  }), [threads, query, workspace, categoryFilter, repoFilter, timeRange, showArchived, onlyActive]);

  // Combined list of repos in current scope (configured/scanned + any repo assigned on visible threads)
  const scopeRepoNames = React.useMemo(() => {
    const names = new Set();
    if (workspace) {
      for (const r of activeWsRepos) if (r?.name) names.add(r.name);
    }
    const scopeList = workspace ? filterBoardThreads(threads, { workspace, showArchived: true }) : threads;
    for (const t of scopeList) {
      for (const r of t.repos || []) if (r) names.add(r);
    }
    return [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  }, [workspace, activeWsRepos, threads]);

  const repoPillCounts = React.useMemo(() => {
    const scopeList = filterBoardThreads(threads, { workspace, showArchived, timeRange });
    const map = new Map();
    let unassigned = 0;
    for (const t of scopeList) {
      if (!t.repos?.length) unassigned += 1;
      else {
        for (const r of t.repos) map.set(r, (map.get(r) || 0) + 1);
      }
    }
    return { map, unassigned, total: scopeList.length };
  }, [threads, workspace, showArchived, timeRange]);

  React.useEffect(() => {
    setSummaryDraft(selectedThread?.summary || '');
    setTagDraft('');
    setInsRepoDraft('');
  }, [selectedThread?.id, selectedThread?.summary]);

  const counts = React.useMemo(() => {
    const scopeList = workspace ? filterBoardThreads(threads, { workspace, showArchived: true }) : threads;
    const base = { running: 0, attention: 0, archived: 0 };
    for (const t of scopeList) {
      if (t.isArchived) base.archived += 1;
      if (t.boardColumn === 'running') base.running += 1;
      if (t.boardColumn === 'attention') base.attention += 1;
    }
    return base;
  }, [threads, workspace]);

  const totalScopeCount = React.useMemo(() => (
    workspace ? filterBoardThreads(threads, { workspace, showArchived: true }).length : threads.length
  ), [threads, workspace]);

  const openChat = id => {
    if (typeof onOpenSession === 'function') {
      onOpenSession(id);
      return;
    }
    navigate?.({ kind: 'conversation', id });
  };

  const openGraph = id => {
    navigate?.({ kind: 'canvas', focusId: id, canvas: { mode: 'graph' } });
  };

  const updatePref = async (sessionId, patch, message = '') => {
    setBusy(true);
    setError('');
    try {
      await bridge.post('/session/pref', { sessionId, ...patch });
      await reload?.();
      if (message) setNotice(message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runCategory = async (action, id, extra = {}, targetWs = workspace) => {
    setBusy(true);
    setError('');
    try {
      await bridge.post('/categories', { action, id, workspace: targetWs || '', ...extra });
      if (action === 'remove' || action === 'move') setCatMenuId(null);
      await reload?.();
      const scopeHint = targetWs ? `「${shortWorkspaceName(targetWs, data?.store?.projects)}」` : '默认模板';
      if (action === 'add') {
        const existingAfter = [
          ...getCategories(data?.store || {}, targetWs || ''),
          { color: extra.color },
        ];
        const nextAuto = pickNextColor(existingAfter, extra.color || '');
        setNewCatName('');
        setNewCatColor(nextAuto);
        setMgrNewName('');
        setMgrNewColor(nextAuto);
        setInlineColorOpen(false);
        setAddingCat(false);
        setNotice(`已在 ${scopeHint} 新增标签「${extra.name}」`);
      } else if (action === 'remove') {
        setConfirmDeleteCatId('');
        if (categoryFilter === id) setCategoryFilter('');
        setNotice(`已从 ${scopeHint} 删除标签，相关对话已移除该标签`);
      } else if (action === 'reset') {
        setConfirmDeleteCatId('');
        setNotice(`已将 ${scopeHint} 恢复为默认标签`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const addCategory = () => {
    const clean = newCatName.trim();
    if (!clean) return;
    const targetWs = workspace || newCatScope || '';
    void runCategory('add', '', { name: clean, color: newCatColor }, targetWs);
  };

  const dedupeManagerColors = async () => {
    if (busy || !managerDupUpdates.length) return;
    setBusy(true);
    setError('');
    try {
      for (const u of managerDupUpdates) {
        await bridge.post('/categories', {
          action: 'recolor',
          id: u.id,
          workspace: catManagerScope || '',
          color: u.color,
        });
      }
      await reload?.();
      const virtualAll = [
        ...managerCats.map(c => {
          const hit = managerDupUpdates.find(u => u.id === c.id);
          return hit ? { ...c, color: hit.color } : c;
        }),
      ];
      setMgrNewColor(pickNextColor(virtualAll));
      setNotice(`已为 ${managerDupUpdates.length} 个重复颜色的标签自动分配区分色`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const renameCategory = (cat) => {
    const clean = (catDrafts[cat.id] ?? cat.name).trim();
    if (!clean) {
      setError('标签名称不能为空');
      return;
    }
    if (clean === cat.name) return;
    const targetWs = workspace || cat.scopeWorkspace || '';
    void runCategory('rename', cat.id, { name: clean }, targetWs).then(() => {
      setCatDrafts(prev => {
        const next = { ...prev };
        delete next[cat.id];
        return next;
      });
    });
  };

  const startDrag = (e, thread, fromCol = '') => {
    if (busy) {
      e.preventDefault();
      return;
    }
    draggedIdRef.current = thread.id;
    draggedFromColRef.current = fromCol;
    setDraggedId(thread.id);
    e.dataTransfer.setData('text/plain', thread.id);
    e.dataTransfer.effectAllowed = 'move';
  };

  const clearDrag = () => {
    draggedIdRef.current = null;
    draggedFromColRef.current = '';
    setDraggedId(null);
    setDropCol(null);
  };

  const onColDragOver = (e, colId) => {
    if (!draggedIdRef.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropCol !== colId) setDropCol(colId);
  };

  const toggleThreadRepo = (thread, repoName) => {
    if (!thread || !repoName) return;
    const cur = Array.isArray(thread.repos) ? thread.repos : [];
    const next = cur.includes(repoName) ? cur.filter(r => r !== repoName) : cleanRepos([...cur, repoName]);
    void updatePref(thread.id, { repos: next });
  };

  const toggleThreadCategory = (thread, catId) => {
    if (!thread) return;
    const cur = Array.isArray(thread.categories) ? thread.categories : [];
    if (catId === UNCATEGORIZED_ID) {
      if (!cur.length) return;
      void updatePref(thread.id, { categories: [] }, '已清空标签');
      return;
    }
    const next = cur.includes(catId) ? cur.filter(c => c !== catId) : cleanCategoryIds([...cur, catId]);
    void updatePref(thread.id, { categories: next });
  };

  const onColDrop = (e, colId) => {
    const id = draggedIdRef.current || e.dataTransfer.getData('text/plain');
    const fromCol = draggedFromColRef.current;
    clearDrag();
    if (!id) return;
    e.preventDefault();
    const thread = threads.find(t => t.id === id);
    if (!thread) return;

    if (viewMode === 'category' && catGroupBy === 'repo') {
      const cur = Array.isArray(thread.repos) ? thread.repos : [];
      if (colId === UNASSIGNED_REPO_ID) {
        if (!cur.length) return;
        void updatePref(id, { repos: [] }, '已清空关联仓库');
        return;
      }
      if (fromCol && fromCol !== UNASSIGNED_REPO_ID && fromCol !== colId) {
        const next = cleanRepos([...cur.filter(r => r !== fromCol), colId]);
        void updatePref(id, { repos: next }, `已移至仓库「${colId}」`);
        return;
      }
      if (cur.includes(colId)) return;
      void updatePref(id, { repos: cleanRepos([...cur, colId]) }, `已关联仓库「${colId}」`);
      return;
    }

    if (viewMode === 'category') {
      const cur = Array.isArray(thread.categories) ? thread.categories : [];
      if (colId === UNCATEGORIZED_ID) {
        if (!cur.length) return;
        void updatePref(id, { categories: [] }, '已清空标签');
        return;
      }
      const wsCats = thread.workspaceCategories || [];
      const targetMeta = wsCats.find(c => c.id === colId);
      if (!targetMeta) {
        const colObj = categories.find(c => c.id === colId);
        setNotice(`「${colObj?.name || colId}」不属于 ${thread.workspaceName || '该对话所在'} 工作区的标签，请先切换到该工作区添加`);
        return;
      }
      if (fromCol && fromCol !== UNCATEGORIZED_ID && fromCol !== colId && cur.includes(fromCol)) {
        const next = cleanCategoryIds([...cur.filter(c => c !== fromCol), colId]);
        void updatePref(id, { categories: next }, `已移至标签「${targetMeta.name}」`);
        return;
      }
      if (cur.includes(colId)) return;
      void updatePref(id, { categories: cleanCategoryIds([...cur, colId]) }, `已添加标签「${targetMeta.name}」`);
      return;
    }

    // Status view drag rules
    if (!VALID_MANUAL_BOARD_STATUSES.has(colId)) {
      const colName = BOARD_STATUS_MAP.get(colId)?.name || colId;
      setNotice(`「${colName}」由实时运行态自动决定，无需手动拖入`);
      return;
    }
    if (thread.boardColumn === colId && !thread.isAutoColumn) return;
    const patch = colId === 'done'
      ? { boardStatus: 'done' }
      : { boardStatus: colId, ...(thread.isArchived ? { archived: false } : {}) };
    const colName = BOARD_STATUS_MAP.get(colId)?.name || colId;
    void updatePref(id, patch, `已标记为「${colName}」`);
  };

  const saveSummary = () => {
    if (!selectedThread) return;
    const clean = summaryDraft.trim();
    if (clean === selectedThread.summary) return;
    void updatePref(selectedThread.id, { summary: clean }, '备注已保存');
  };

  const addTag = () => {
    if (!selectedThread) return;
    const clean = tagDraft.trim().slice(0, 24);
    if (!clean) return;
    const existing = Array.isArray(selectedThread.pref?.tags) ? selectedThread.pref.tags : [];
    if (existing.includes(clean)) {
      setTagDraft('');
      return;
    }
    setTagDraft('');
    void updatePref(selectedThread.id, { tags: [...existing, clean] });
  };

  const removeTag = tag => {
    if (!selectedThread) return;
    const existing = Array.isArray(selectedThread.pref?.tags) ? selectedThread.pref.tags : [];
    const next = existing.filter(t => t !== tag);
    void updatePref(selectedThread.id, { tags: next });
  };

  const exportMarkdownText = React.useMemo(() => {
    if (!exportModal) return '';
    const subset = exportModal.onlyCategory
      ? filteredThreads.filter(t => t.category === exportModal.onlyCategory)
      : filteredThreads;
    return formatBoardMarkdown({
      title: exportModal.title,
      threads: subset,
      categories,
      groupBy: exportModal.groupBy,
    });
  }, [exportModal, filteredThreads, categories]);

  const copyExport = async () => {
    try {
      await navigator.clipboard.writeText(exportMarkdownText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setNotice('复制失败，请手动选中复制');
    }
  };

  const saveExportFile = async () => {
    const fileName = `${(exportModal?.title || 'board-summary').replace(/[\\/:*?"<>|]/g, '-')}.md`;
    if (window.workbenchDesktop?.saveMarkdownFile) {
      await window.workbenchDesktop.saveMarkdownFile({ defaultName: fileName, content: exportMarkdownText });
      return;
    }
    const blob = new Blob([exportMarkdownText], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const hasFilters = Boolean(query.trim() || workspace || categoryFilter || repoFilter || timeRange !== 'all' || showArchived || onlyActive);

  const clearFilters = () => {
    setQuery('');
    setWorkspace('');
    setCategoryFilter('');
    setRepoFilter('');
    setTimeRange('all');
    setShowArchived(false);
    setOnlyActive(false);
  };

  const renderCard = (thread, cardKeyPrefix = '', colKey = '') => {
    const isSel = selectedId === thread.id;
    const catMetas = Array.isArray(thread.categoryMetas) && thread.categoryMetas.length
      ? thread.categoryMetas
      : [];
    const catIds = Array.isArray(thread.categories) ? thread.categories : [];
    const wsCats = thread.workspaceCategories || [];
    const statusInfo = BOARD_STATUS_MAP.get(thread.boardColumn);
    const dotCls = statusDotClass(thread);
    const hasSubs = thread.forkCount > 0 || thread.delegationCount > 0;
    const delRunning = thread.delegationStats.running;
    const delDone = thread.delegationStats.completed;
    const delFailed = thread.delegationStats.failed;

    return h('div', {
      key: cardKeyPrefix ? `${cardKeyPrefix}::${thread.id}` : thread.id,
      className: `bd-card ${isSel ? 'selected' : ''} ${draggedId === thread.id ? 'dragging' : ''} ${thread.boardColumn === 'attention' ? 'attention' : ''} ${thread.isArchived ? 'archived' : ''} ${thread.isFork ? 'is-fork' : ''}`,
      'data-board-card': thread.id,
      'data-board-fork': thread.isFork ? '1' : undefined,
      'data-board-col': colKey || (viewMode === 'status' ? thread.boardColumn : thread.category),
      'data-epoch-session-id': thread.id,
      draggable: !busy,
      onDragStart: e => startDrag(e, thread, colKey),
      onDragEnd: clearDrag,
      onClick: () => setSelectedId(isSel ? null : thread.id),
    },
    // Top row: dot + title + sub-count badge
    h('div', { className: 'bd-card-head' },
      h('span', { className: `bd-dot ${dotCls}`, title: statusInfo?.name || '' }),
      h('span', { className: 'bd-card-title', title: thread.title },
        thread.isPinned ? h('span', { className: 'bd-pin-mark', title: '已置顶' }, '📌 ') : null,
        thread.title),
      hasSubs ? h('button', {
        type: 'button',
        className: 'bd-sub-badge',
        title: `查看分支关系画布（${thread.forkCount} 个子分叉 · ${thread.delegationCount} 委派）`,
        onClick: e => { e.stopPropagation(); openGraph(thread.id); },
      },
      thread.forkCount > 0 ? `⑂${thread.forkCount}` : null,
      thread.forkCount > 0 && thread.delegationCount > 0 ? ' · ' : null,
      thread.delegationCount > 0 ? `派${thread.delegationCount}` : null) : null),

    // Fork parent lineage pill (since forks are now independent cards!)
    thread.isFork ? h('button', {
      type: 'button',
      className: 'bd-fork-origin',
      title: `分叉自：${thread.parentTitle || thread.parentSessionId}（点击定位父对话）`,
      onClick: e => {
        e.stopPropagation();
        if (threads.some(t => t.id === thread.parentSessionId)) {
          setSelectedId(thread.parentSessionId);
        } else {
          openGraph(thread.id);
        }
      },
    },
    '⑂ ',
    h('span', null, thread.parentTitle ? `来自：${thread.parentTitle}` : '子分叉对话')) : null,

    // Attention banner if waiting/error
    thread.attentionReason ? h('div', { className: `bd-attn-bar ${thread.attentionReason}` },
      h('span', null, attentionLabel(thread.attentionReason)),
      thread.bubbledFrom ? h('span', { className: 'bd-attn-from' }, `来自：${thread.bubbledFrom}`) : null) : null,

    // Summary or delegation live line
    thread.summary
      ? h('div', { className: 'bd-card-summary' }, thread.summary)
      : (delRunning > 0 || delDone > 0 || delFailed > 0)
        ? h('div', { className: 'bd-card-summary muted' },
            [
              delRunning > 0 ? `${delRunning} 个委派运行中` : '',
              delDone > 0 ? `${delDone} 完成` : '',
              delFailed > 0 ? `${delFailed} 失败` : '',
            ].filter(Boolean).join(' · '))
        : null,

    // Label pills (multi-select popover using THIS conversation's workspace labels) + workspace + age
    h('div', { className: 'bd-card-meta' },
      h('div', { className: 'bd-quick-cat-wrap bd-multi-cat-wrap', onClick: e => e.stopPropagation() },
        catMetas.length
          ? h('button', {
              type: 'button',
              className: 'bd-cat-pills-trigger',
              'data-quick-cat-btn': thread.id,
              title: `标签：${catMetas.map(c => c.name).join('、')}（点击多选修改）`,
              onClick: () => setQuickCatCardId(prev => prev === thread.id ? null : thread.id),
            },
            catMetas.slice(0, 3).map(cm => h('span', {
              key: cm.id,
              className: 'bd-cat-pill',
              style: {
                background: hexToRgba(cm.color, 0.14),
                color: cm.color,
                borderColor: hexToRgba(cm.color, 0.3),
              },
            },
            h('span', { className: 'bd-cat-dot', style: { background: cm.color } }),
            cm.name)),
            catMetas.length > 3 ? h('span', { className: 'bd-cat-pill muted' }, `+${catMetas.length - 3}`) : null)
          : h('button', {
              type: 'button',
              className: 'bd-cat-pill',
              'data-quick-cat-btn': thread.id,
              title: `点击添加标签（${thread.workspaceName || '默认'}工作区）`,
              style: {
                background: hexToRgba(UNCATEGORIZED_META.color, 0.12),
                color: UNCATEGORIZED_META.color,
                borderColor: hexToRgba(UNCATEGORIZED_META.color, 0.28),
              },
              onClick: () => setQuickCatCardId(prev => prev === thread.id ? null : thread.id),
            },
            h('span', { className: 'bd-cat-dot', style: { background: UNCATEGORIZED_META.color } }),
            UNCATEGORIZED_META.name),
        quickCatCardId === thread.id ? h('div', { className: 'bd-quick-cat-pop', 'data-quick-cat-pop': '1' },
          h('div', { className: 'bd-quick-cat-head' },
            h('span', null, '标签（多选）'),
            catIds.length > 0 ? h('button', {
              type: 'button',
              className: 'wb-link-btn',
              style: { fontSize: '11px' },
              onClick: () => toggleThreadCategory(thread, UNCATEGORIZED_ID),
            }, '清空') : null),
          wsCats.map(c => {
            const on = catIds.includes(c.id);
            return h('button', {
              key: c.id,
              type: 'button',
              className: `bd-quick-cat-opt ${on ? 'active' : ''}`,
              'data-quick-cat-opt': c.id,
              'aria-pressed': on,
              onClick: () => toggleThreadCategory(thread, c.id),
            },
            h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
            h('span', { style: { flex: 1, textAlign: 'left' } }, c.name),
            on ? h('span', { className: 'bd-opt-check', style: { color: c.color } }, '✓') : null);
          })) : null),
      thread.workspaceName ? h('span', { className: 'bd-ws-label', title: thread.cwd }, thread.workspaceName) : null,
      h('span', { className: 'bd-age' }, fmtRelative(thread.lastActiveAtMs))),

    // Repos + Tags + archived badge
    ((thread.repos?.length > 0) || thread.tags.length > 0 || thread.isArchived) ? h('div', { className: 'bd-card-tags' },
      thread.isArchived ? h('span', { className: 'bd-tag archived' }, '已归档') : null,
      (thread.repos || []).slice(0, 2).map(repo => h('span', {
        key: `r:${repo}`,
        className: 'bd-repo-chip',
        title: `关联仓库：${repo}`,
        onClick: e => { e.stopPropagation(); setRepoFilter(prev => prev === repo ? '' : repo); },
      }, repo)),
      (thread.repos || []).length > 2 ? h('span', { className: 'bd-repo-chip muted' }, `+${thread.repos.length - 2}仓`) : null,
      thread.tags.slice(0, 3).map(tag => h('span', { key: tag, className: 'bd-tag' }, `#${tag}`)),
      thread.tags.length > 3 ? h('span', { className: 'bd-tag muted' }, `+${thread.tags.length - 3}`) : null) : null,

    // Foot: model + hover quick actions
    h('div', { className: 'bd-card-foot' },
      h('span', { className: 'bd-model-label' },
        viewMode === 'category' && statusInfo ? h('span', { className: 'bd-inline-status', style: { color: statusInfo.color } }, `${statusInfo.name} · `) : null,
        shortEngineLabel(thread)),
      h('div', { className: 'bd-card-actions', onClick: e => e.stopPropagation() },
        h('button', {
          type: 'button',
          className: 'bd-mini-btn primary',
          onClick: () => openChat(thread.id),
        }, '打开'),
        onMoveProject ? h('button', {
          type: 'button',
          className: 'bd-mini-btn',
          'data-board-move-project': thread.id,
          title: '移动到其他项目',
          onClick: () => onMoveProject({
            id: thread.id,
            title: thread.title,
            cwd: thread.cwd,
            engine: thread.engine,
          }),
        }, '移动') : null,
        thread.boardColumn !== 'done' && thread.boardColumn !== 'running' && thread.boardColumn !== 'attention'
          ? h('button', {
              type: 'button',
              className: 'bd-mini-btn',
              title: '标记为已完成',
              onClick: () => void updatePref(thread.id, { boardStatus: 'done' }, '已标记完成'),
            }, '完成')
          : null,
        h('button', {
          type: 'button',
          className: 'bd-mini-btn',
          title: thread.isArchived ? '取消归档' : '归档',
          onClick: () => void updatePref(thread.id, { archived: !thread.isArchived, pinned: false }, thread.isArchived ? '已从归档恢复' : '已归档'),
        }, thread.isArchived ? '恢复' : '归档'))));
  };

  const renderStatusColumns = () => {
    const groups = new Map(BOARD_STATUSES.map(s => [s.id, []]));
    for (const t of filteredThreads) {
      groups.get(t.boardColumn)?.push(t);
    }
    return h('div', { className: 'bd-lanes', 'data-board-view': 'status' },
      BOARD_STATUSES.map(col => {
        const items = groups.get(col.id) || [];
        const isDone = col.id === 'done';
        const isCollapsed = isDone && doneCollapsed;
        const isAutoCol = col.id === 'running' || col.id === 'attention';
        return h('div', {
          key: col.id,
          role: 'region',
          'aria-label': col.name,
          className: `bd-col ${isCollapsed ? 'collapsed' : ''} ${dropCol === col.id ? 'drop-active' : ''} ${col.id === 'attention' && items.length ? 'col-urgent' : ''}`,
          'data-board-status': col.id,
          onDragOver: e => onColDragOver(e, col.id),
          onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setDropCol(prev => prev === col.id ? null : prev); },
          onDrop: e => onColDrop(e, col.id),
        },
        h('div', { className: 'bd-col-head' },
          h('span', { className: 'st-col-dot', style: { background: col.color } }),
          h('span', { className: 'st-col-name' }, col.name),
          h('span', { className: 'st-col-count' }, String(items.length)),
          isAutoCol ? h('span', { className: 'bd-auto-badge', title: col.desc }, '自动') : null,
          h('span', { className: 'st-spacer' }),
          isDone ? h('button', {
            type: 'button',
            className: 'wb-icon-btn',
            title: isCollapsed ? '展开已完成列' : '折叠已完成列',
            onClick: toggleDoneCollapsed,
          }, isCollapsed ? '▸' : '▾') : null),
        isCollapsed
          ? h('button', {
              type: 'button',
              className: 'bd-collapsed-hint',
              onClick: toggleDoneCollapsed,
            }, `${items.length} 项已完成，点击展开`)
          : h('div', { className: 'bd-col-body' },
              items.length
                ? items.map(t => renderCard(t))
                : h('div', { className: 'bd-col-empty' }, col.desc)));
      }));
  };

  const renderCategoryColumns = () => {
    if (catGroupBy === 'repo' && catLayout === 'columns') {
      const repoCols = [
        ...scopeRepoNames.map(name => ({ id: name, name, color: '#0ea5e9', isUnassigned: false })),
        { id: UNASSIGNED_REPO_ID, name: UNASSIGNED_REPO_LABEL, color: '#94a3b8', isUnassigned: true },
      ];
      return h('div', { className: 'bd-lanes', 'data-board-view': 'repo' },
        repoCols.map(col => {
          const items = col.isUnassigned
            ? filteredThreads.filter(t => !(t.repos?.length))
            : filteredThreads.filter(t => (t.repos || []).includes(col.id));
          return h('div', {
            key: col.id,
            role: 'region',
            'aria-label': col.name,
            className: `bd-col bd-col-cat ${dropCol === col.id ? 'drop-active' : ''}`,
            'data-board-repo-col': col.id,
            onDragOver: e => onColDragOver(e, col.id),
            onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setDropCol(prev => prev === col.id ? null : prev); },
            onDrop: e => onColDrop(e, col.id),
          },
          h('div', { className: 'bd-col-head' },
            h('span', { className: 'st-col-dot', style: { background: col.color } }),
            h('span', { className: 'st-col-name', title: col.name }, col.name),
            h('span', { className: 'st-col-count' }, String(items.length)),
            h('span', { className: 'st-spacer' }),
            !col.isUnassigned ? h('button', {
              type: 'button',
              className: 'wb-icon-btn',
              title: `导出「${col.name}」为 Markdown`,
              onClick: () => setExportModal({ title: `${col.name} · 对话汇总`, groupBy: 'status' }),
            }, '⤓') : null),
          h('div', { className: 'bd-col-body' },
            items.length
              ? items.map(t => renderCard(t, col.id, col.id))
              : h('div', { className: 'bd-col-empty' }, col.isUnassigned ? '所有对话都已指定仓库' : '拖入对话或点击详情多选关联')));
        }));
    }

    const allCols = [...categories, UNCATEGORIZED_META];
    const groups = new Map(allCols.map(c => [c.id, []]));
    for (const t of filteredThreads) {
      const catList = Array.isArray(t.categories) ? t.categories : [];
      if (!catList.length) {
        groups.get(UNCATEGORIZED_ID).push(t);
      } else {
        let placed = false;
        for (const cid of catList) {
          if (groups.has(cid)) {
            groups.get(cid).push(t);
            placed = true;
          }
        }
        if (!placed) groups.get(UNCATEGORIZED_ID).push(t);
      }
    }

    if (catLayout === 'list') {
      return h('div', { className: 'bd-list-wrap', 'data-board-view': 'category-list' },
        !filteredThreads.length
          ? h('div', { className: 'st-empty-state', style: { margin: '60px auto' } }, '没有匹配的对话，试试调整筛选条件。')
          : h('div', { className: 'bd-list-table' },
              h('div', { className: 'bd-list-head' },
                h('span', null, '会话 / 状态'),
                h('span', null, '标签'),
                h('span', null, '工作区'),
                h('span', null, '时间'),
                h('span', { style: { textAlign: 'right' } }, '操作')),
              filteredThreads.map(t => {
                const st = BOARD_STATUS_MAP.get(t.boardColumn);
                const rowCats = t.workspaceCategories || [];
                const tCatIds = Array.isArray(t.categories) ? t.categories : [];
                const tCatMetas = Array.isArray(t.categoryMetas) ? t.categoryMetas : [];
                const listPopKey = `list::${t.id}`;
                return h('div', {
                  key: t.id,
                  className: `bd-list-row ${selectedId === t.id ? 'selected' : ''}`,
                  'data-board-card': t.id,
                  onClick: () => setSelectedId(selectedId === t.id ? null : t.id),
                },
                h('div', { className: 'bd-list-main' },
                  h('span', { className: `bd-dot ${statusDotClass(t)}` }),
                  h('div', { className: 'bd-list-title-col' },
                    h('div', { className: 'bd-list-title' },
                      t.isFork ? h('span', { className: 'bd-sub-inline', title: `分叉自：${t.parentTitle || ''}` }, '⑂') : null,
                      t.title,
                      t.forkCount > 0 ? h('span', { className: 'bd-sub-inline' }, `⑂${t.forkCount}`) : null,
                      t.delegationCount > 0 ? h('span', { className: 'bd-sub-inline' }, `派${t.delegationCount}`) : null,
                      t.isArchived ? h('span', { className: 'bd-tag archived' }, '已归档') : null),
                    t.summary
                      ? h('div', { className: 'bd-list-sub' }, t.summary)
                      : t.parentTitle
                        ? h('div', { className: 'bd-list-sub' }, `分叉自：${t.parentTitle} · ${st?.name || ''}`)
                        : t.tags.length
                          ? h('div', { className: 'bd-list-sub' }, t.tags.map(tag => `#${tag}`).join(' '))
                          : h('div', { className: 'bd-list-sub' }, `${st?.name || ''} · ${shortEngineLabel(t)}`))),
                h('div', { className: 'bd-quick-cat-wrap bd-multi-cat-wrap', onClick: e => e.stopPropagation() },
                  h('button', {
                    type: 'button',
                    className: 'bd-cat-pills-trigger',
                    'aria-label': `修改 ${t.title} 标签`,
                    title: tCatMetas.length ? `标签：${tCatMetas.map(c => c.name).join('、')}` : '点击添加标签',
                    onClick: () => setQuickCatCardId(prev => prev === listPopKey ? null : listPopKey),
                  },
                  tCatMetas.length
                    ? [
                        ...tCatMetas.slice(0, 2).map(cm => h('span', {
                          key: cm.id,
                          className: 'bd-cat-pill',
                          style: {
                            background: hexToRgba(cm.color, 0.14),
                            color: cm.color,
                            borderColor: hexToRgba(cm.color, 0.3),
                          },
                        },
                        h('span', { className: 'bd-cat-dot', style: { background: cm.color } }),
                        cm.name)),
                        tCatMetas.length > 2 ? h('span', { key: '__more', className: 'bd-cat-pill muted' }, `+${tCatMetas.length - 2}`) : null,
                      ]
                    : h('span', {
                        className: 'bd-cat-pill',
                        style: {
                          background: hexToRgba(UNCATEGORIZED_META.color, 0.12),
                          color: UNCATEGORIZED_META.color,
                          borderColor: hexToRgba(UNCATEGORIZED_META.color, 0.28),
                        },
                      }, '+ 标签')),
                  quickCatCardId === listPopKey ? h('div', { className: 'bd-quick-cat-pop', 'data-quick-cat-pop': '1' },
                    h('div', { className: 'bd-quick-cat-head' },
                      h('span', null, '标签（多选）'),
                      tCatIds.length > 0 ? h('button', {
                        type: 'button',
                        className: 'wb-link-btn',
                        style: { fontSize: '11px' },
                        onClick: () => toggleThreadCategory(t, UNCATEGORIZED_ID),
                      }, '清空') : null),
                    rowCats.map(c => {
                      const on = tCatIds.includes(c.id);
                      return h('button', {
                        key: c.id,
                        type: 'button',
                        className: `bd-quick-cat-opt ${on ? 'active' : ''}`,
                        'aria-pressed': on,
                        onClick: () => toggleThreadCategory(t, c.id),
                      },
                      h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
                      h('span', { style: { flex: 1, textAlign: 'left' } }, c.name),
                      on ? h('span', { className: 'bd-opt-check', style: { color: c.color } }, '✓') : null);
                    })) : null),
                h('span', { className: 'bd-list-ws', title: t.cwd }, t.workspaceName || '—'),
                h('span', { className: 'bd-age' }, fmtRelative(t.lastActiveAtMs)),
                h('div', { className: 'bd-list-ops', onClick: e => e.stopPropagation() },
                  h('button', { type: 'button', className: 'bd-mini-btn primary', onClick: () => openChat(t.id) }, '继续'),
                  h('button', { type: 'button', className: 'bd-mini-btn', onClick: () => openGraph(t.id) }, '图'),
                  h('button', {
                    type: 'button',
                    className: 'bd-mini-btn',
                    onClick: () => void updatePref(t.id, { archived: !t.isArchived, pinned: false }),
                  }, t.isArchived ? '恢复' : '归档')));
              })));
    }

    return h('div', { className: 'bd-lanes', 'data-board-view': 'category' },
      allCols.map(cat => {
        const items = groups.get(cat.id) || [];
        const isUncat = cat.id === UNCATEGORIZED_ID;
        const editTargetWs = workspace || cat.scopeWorkspace || '';
        const editScopeLabel = editTargetWs
          ? `作用于：${shortWorkspaceName(editTargetWs, data?.store?.projects)}`
          : '作用于：默认模板';
        return h('div', {
          key: cat.id,
          role: 'region',
          'aria-label': cat.name,
          className: `bd-col bd-col-cat ${dropCol === cat.id ? 'drop-active' : ''}`,
          'data-board-category': cat.id,
          onDragOver: e => onColDragOver(e, cat.id),
          onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setDropCol(prev => prev === cat.id ? null : prev); },
          onDrop: e => onColDrop(e, cat.id),
        },
        h('div', { className: 'bd-col-head bd-col-menu-wrap' },
          h('span', { className: 'st-col-dot', style: { background: cat.color } }),
          h('span', { className: 'st-col-name' }, cat.name),
          !workspace && cat.scopeLabel ? h('span', { className: 'bd-scope-badge', title: `仅属于 ${cat.scopeLabel} 工作区` }, cat.scopeLabel) : null,
          h('span', { className: 'st-col-count' }, String(items.length)),
          h('span', { className: 'st-spacer' }),
          h('button', {
            type: 'button',
            className: 'wb-icon-btn',
            title: `导出「${cat.name}」为 Markdown`,
            onClick: () => setExportModal({ title: `${cat.name} · 对话汇总`, groupBy: 'status', onlyCategory: cat.id }),
          }, '⤓'),
          !isUncat ? h('button', {
            type: 'button',
            className: 'wb-icon-btn',
            title: '编辑或删除标签',
            'data-cat-menu-btn': cat.id,
            onClick: () => setCatMenuId(prev => prev === cat.id ? null : cat.id),
          }, '⋯') : null,
          catMenuId === cat.id ? h('div', { className: 'bd-cat-menu', 'data-cat-menu': cat.id },
            h('div', { className: 'bd-cat-menu-scope' }, editScopeLabel),
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
              h('input', {
                className: 'wb-input',
                style: { flex: 1, minWidth: 0, fontSize: '12px', padding: '4px 8px' },
                'aria-label': '标签名称',
                value: catDrafts[cat.id] ?? cat.name,
                onChange: e => setCatDrafts(prev => ({ ...prev, [cat.id]: e.target.value })),
                onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) renameCategory(cat); },
              }),
              h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => renameCategory(cat) }, '改名')),
            h('div', { className: 'bd-color-row' },
              COLOR_PRESETS.map(hex => h('button', {
                key: hex,
                type: 'button',
                className: `bd-color-swatch ${cat.color === hex ? 'active' : ''}`,
                style: { background: hex },
                title: hex,
                onClick: () => void runCategory('recolor', cat.id, { color: hex }, editTargetWs),
              }))),
            h('div', { style: { display: 'flex', gap: '6px' } },
              h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => void runCategory('move', cat.id, { direction: 'up' }, editTargetWs) }, '← 前移'),
              h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => void runCategory('move', cat.id, { direction: 'down' }, editTargetWs) }, '后移 →'),
              h('span', { className: 'st-spacer' }),
              h('button', {
                type: 'button',
                className: 'wb-btn wb-btn-sm',
                'data-cat-delete-btn': cat.id,
                style: { color: 'var(--st-bad-ink)' },
                onClick: () => void runCategory('remove', cat.id, {}, editTargetWs),
              }, '删除')),
            !workspace && !cat.scopeWorkspace ? h('button', {
              type: 'button',
              className: 'wb-link-btn',
              style: { alignSelf: 'flex-start', fontSize: '11px' },
              onClick: () => openCatManager(''),
            }, '按工作区管理 / 删除标签…') : null) : null),
        h('div', { className: 'bd-col-body' },
          items.length
            ? items.map(t => renderCard(t, cat.id, cat.id))
            : h('div', { className: 'bd-col-empty' }, isUncat ? '所有对话都已打标签' : '拖入对话或点击卡片添加标签')));
      }));
  };

  const renderInspector = () => {
    if (!selectedThread) return null;
    const t = selectedThread;
    const stInfo = BOARD_STATUS_MAP.get(t.boardColumn);
    const manualStatus = t.pref?.boardStatus && VALID_MANUAL_BOARD_STATUSES.has(t.pref.boardStatus)
      ? t.pref.boardStatus
      : 'auto';
    const wsCats = t.workspaceCategories || [];

    return h('aside', { className: 'st-inspector-drawer bd-inspector', 'data-board-inspector': t.id },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '8px' } },
        h('div', { style: { fontSize: '15px', fontWeight: 650, flex: 1, minWidth: 0, lineHeight: 1.4 } }, t.title),
        h('button', { type: 'button', className: 'wb-icon-btn', title: '关闭详情', onClick: () => setSelectedId(null) }, '×')),

      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        h('span', { className: 'bd-status-chip', style: { background: hexToRgba(stInfo?.color || '#94a3b8', 0.14), color: stInfo?.color || '#64748b' } },
          h('span', { className: `bd-dot ${statusDotClass(t)}` }),
          stInfo?.name || t.boardColumn,
          t.isAutoColumn ? ' · 自动' : ' · 手动'),
        t.workspaceName ? h('span', { className: 'wb-mono' }, t.workspaceName) : null,
        h('span', { className: 'wb-mono' }, fmtRelative(t.lastActiveAtMs))),

      t.isFork ? h('button', {
        type: 'button',
        className: 'bd-ins-parent',
        onClick: () => {
          if (threads.some(item => item.id === t.parentSessionId)) setSelectedId(t.parentSessionId);
          else openGraph(t.id);
        },
      },
      '⑂ 分叉自：',
      h('strong', null, t.parentTitle || '父对话')) : null,

      t.attentionReason ? h('div', { className: `bd-attn-bar ${t.attentionReason}` },
        h('span', null, attentionLabel(t.attentionReason)),
        t.bubbledFrom ? h('span', { className: 'bd-attn-from' }, `来自：${t.bubbledFrom}`) : null) : null,

      // Primary actions
      h('div', { className: 'bd-ins-actions' },
        h('button', { type: 'button', className: 'wb-btn wb-btn-primary', style: { flex: 1 }, onClick: () => openChat(t.id) }, '继续对话'),
        h('button', { type: 'button', className: 'wb-btn', onClick: () => openGraph(t.id) }, '关系图')),

      // Multi-select labels (scoped to this thread's workspace) & boardStatus fields
      h('div', { className: 'bd-ins-field' },
        h('span', { className: 'bd-ins-label' }, `标签（可多选${t.workspaceName ? ` · ${t.workspaceName}` : ''}）`),
        h('div', { className: 'bd-ins-tags', 'data-ins-labels': '1' },
          wsCats.map(c => {
            const on = (t.categories || []).includes(c.id);
            return h('button', {
              key: c.id,
              type: 'button',
              className: `bd-cat-toggle ${on ? 'active' : ''}`,
              'data-ins-cat-toggle': c.id,
              'aria-pressed': on,
              style: on ? {
                borderColor: hexToRgba(c.color, 0.5),
                background: hexToRgba(c.color, 0.14),
                color: c.color,
              } : undefined,
              onClick: () => toggleThreadCategory(t, c.id),
            },
            h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
            on ? `✓ ${c.name}` : c.name);
          }),
          wsCats.length === 0 ? h('span', { style: { fontSize: '12px', color: 'var(--st-ink-3)' } }, '暂无标签，点击右上角「管理标签」添加') : null)),

      h('label', { className: 'bd-ins-field' },
        h('span', { className: 'bd-ins-label' }, '看板状态'),
        h('select', {
          className: 'wb-input',
          value: manualStatus,
          onChange: e => {
            const val = e.target.value;
            void updatePref(t.id, { boardStatus: val }, '已更新状态');
          },
        },
        h('option', { value: 'auto' }, '自动（跟随运行态）'),
        h('option', { value: 'inbox' }, '待办'),
        h('option', { value: 'review' }, '待验收'),
        h('option', { value: 'done' }, '已完成'))),

      // Summary / where I left off
      h('div', { className: 'bd-ins-field' },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('span', { className: 'bd-ins-label' }, '一句话备注（上次停在哪）'),
          summaryDraft.trim() !== t.summary ? h('button', { type: 'button', className: 'wb-link-btn', onClick: saveSummary }, '保存') : null),
        h('textarea', {
          className: 'wb-input bd-ins-textarea',
          rows: 3,
          placeholder: '例如：接口已联调完，下次补分页单测…',
          value: summaryDraft,
          onChange: e => setSummaryDraft(e.target.value),
          onBlur: saveSummary,
        })),

      // Multi-select repos
      h('div', { className: 'bd-ins-field' },
        h('span', { className: 'bd-ins-label' }, `关联仓库（可多选${t.workspaceName ? ` · ${t.workspaceName}` : ''}）`),
        h('div', { className: 'bd-ins-tags' },
          [...new Set([...selectedThreadRepos.map(r => r.name), ...(t.repos || [])])].sort((a, b) => a.localeCompare(b)).map(repoName => {
            const on = (t.repos || []).includes(repoName);
            return h('button', {
              key: repoName,
              type: 'button',
              className: `bd-repo-toggle ${on ? 'active' : ''}`,
              'data-ins-repo-toggle': repoName,
              onClick: () => toggleThreadRepo(t, repoName),
            }, on ? `✓ ${repoName}` : repoName);
          }),
          h('input', {
            className: 'wb-input bd-tag-input',
            placeholder: '+ 回车添加仓库',
            value: insRepoDraft,
            onChange: e => setInsRepoDraft(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter' && !e.nativeEvent?.isComposing) {
                e.preventDefault();
                const clean = insRepoDraft.trim().slice(0, 64);
                if (!clean) return;
                setInsRepoDraft('');
                if (!(t.repos || []).includes(clean)) {
                  void updatePref(t.id, { repos: cleanRepos([...(t.repos || []), clean]) });
                }
              }
            },
          }))),

      // Tags
      h('div', { className: 'bd-ins-field' },
        h('span', { className: 'bd-ins-label' }, '检索标签'),
        h('div', { className: 'bd-ins-tags' },
          t.tags.map(tag => h('span', { key: tag, className: 'bd-tag editable' },
            `#${tag}`,
            Array.isArray(t.pref?.tags) && t.pref.tags.includes(tag)
              ? h('button', { type: 'button', className: 'bd-tag-x', onClick: () => removeTag(tag) }, '×')
              : null)),
          h('input', {
            className: 'wb-input bd-tag-input',
            placeholder: '+ 回车添加标签',
            value: tagDraft,
            onChange: e => setTagDraft(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter' && !e.nativeEvent?.isComposing) {
                e.preventDefault();
                addTag();
              }
            },
          }))),

      // Stats
      h('div', { className: 'bd-ins-stats' },
        h('div', null, h('span', null, '模型'), h('strong', null, shortEngineLabel(t))),
        h('div', null, h('span', null, '子分叉'), h('strong', null, String(t.forkCount))),
        h('div', null, h('span', null, '委派'), h('strong', null, String(t.delegationCount))),
        t.linkedTasks.length ? h('div', { style: { gridColumn: '1 / -1' } },
          h('span', null, '历史关联任务'),
          h('strong', null, t.linkedTasks.map(tk => tk.title).join(' · '))) : null),

      h('div', { className: 'bd-ins-foot' },
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm',
          onClick: () => void updatePref(t.id, { pinned: !t.isPinned, archived: false }, t.isPinned ? '已取消置顶' : '已置顶'),
        }, t.isPinned ? '取消置顶' : '置顶'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm',
          onClick: () => void updatePref(t.id, { archived: !t.isArchived, pinned: false }, t.isArchived ? '已恢复' : '已归档'),
        }, t.isArchived ? '取消归档' : '归档'),
        onMoveProject ? h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm',
          'data-board-drawer-move': t.id,
          onClick: () => onMoveProject({
            id: t.id,
            title: t.title,
            cwd: t.cwd,
            engine: t.engine,
          }),
        }, '移动项目') : null,
        onNewChat ? h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm',
          style: { marginLeft: 'auto' },
          onClick: () => onNewChat({ cwd: t.cwd, categories: Array.isArray(t.categories) ? t.categories : [] }),
        }, '同标签新对话') : null));
  };

  return h('div', { className: 'st-view bd-view', 'data-dual-board': '1' },
    // Topbar row 1: Title + Dual switcher + Search + primary actions
    h('div', { className: 'st-topbar bd-topbar' },
      h('h2', { className: 'st-topbar-title' }, '会话看板'),
      h('div', { className: 'bd-mode-switch', role: 'tablist', 'aria-label': '看板视图切换' },
        h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': viewMode === 'status',
          className: `bd-mode-btn ${viewMode === 'status' ? 'active' : ''}`,
          'data-board-mode-btn': 'status',
          onClick: () => switchMode('status'),
        },
        '实时状态',
        counts.attention > 0 ? h('span', { className: 'bd-mode-badge warn' }, String(counts.attention)) : null,
        counts.running > 0 ? h('span', { className: 'bd-mode-badge run' }, String(counts.running)) : null),
        h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': viewMode === 'category',
          className: `bd-mode-btn ${viewMode === 'category' ? 'active' : ''}`,
          'data-board-mode-btn': 'category',
          onClick: () => switchMode('category'),
        }, '标签与检索')),

      h('input', {
        className: 'wb-input bd-search',
        type: 'search',
        'aria-label': '搜索会话标题、备注、标签或工作区',
        placeholder: '搜标题 / 父对话 / 备注 / 标签 / 工作区…',
        value: query,
        onChange: e => setQuery(e.target.value),
      }),

      h('span', { className: 'st-spacer' }),

      viewMode === 'category' ? h(React.Fragment, null,
        scopeRepoNames.length > 0 ? h('div', { className: 'bd-layout-toggle', title: '切换分列维度' },
          h('button', { type: 'button', className: catGroupBy === 'category' ? 'active' : '', 'data-board-groupby': 'category', onClick: () => switchCatGroupBy('category') }, '按标签'),
          h('button', { type: 'button', className: catGroupBy === 'repo' ? 'active' : '', 'data-board-groupby': 'repo', onClick: () => switchCatGroupBy('repo') }, '按仓库')) : null,
        h('div', { className: 'bd-layout-toggle' },
          h('button', { type: 'button', className: catLayout === 'columns' ? 'active' : '', onClick: () => switchCatLayout('columns') }, '分列'),
          h('button', { type: 'button', className: catLayout === 'list' ? 'active' : '', onClick: () => switchCatLayout('list') }, '列表'))) : null,

      addingCat ? h('span', { className: 'bd-add-cat-inline', 'data-board-add-cat-form': '1' },
        !workspace ? h('select', {
          className: 'wb-input',
          style: { width: '116px', padding: '4px 6px', fontSize: '12px' },
          'aria-label': '标签所属工作区',
          value: newCatScope,
          onChange: e => {
            const nextScope = e.target.value;
            setNewCatScope(nextScope);
            setNewCatColor(pickNextColor(getCategories(data?.store || {}, nextScope)));
          },
        },
        h('option', { value: '' }, '默认模板'),
        workspaces.map(w => h('option', { key: w.path, value: w.path }, w.name || w.path))) : h('span', { className: 'bd-scope-badge' }, currentWsLabel),
        h('span', { className: 'bd-inline-color-wrap' },
          h('button', {
            type: 'button',
            className: 'bd-inline-color-btn',
            'data-inline-color-btn': '1',
            title: `选择标签颜色（当前 ${normalizeHex(newCatColor)}）`,
            'aria-label': '选择新标签颜色',
            onClick: () => setInlineColorOpen(v => !v),
          },
          h('span', { className: 'bd-cat-dot', style: { background: normalizeHex(newCatColor), width: '11px', height: '11px' } })),
          inlineColorOpen ? h('div', { className: 'bd-color-popover wide', 'data-inline-color-pop': '1' },
            h(LabelColorSwatchRow, {
              value: newCatColor,
              usedMap: inlineUsedColorMap,
              existingCats: inlineScopeCats,
              onChange: hex => setNewCatColor(hex),
            })) : null),
        h('input', {
          className: 'wb-input',
          style: { width: '120px', padding: '4px 8px' },
          autoFocus: true,
          placeholder: '标签名称',
          'aria-label': '新标签名称',
          value: newCatName,
          onChange: e => setNewCatName(e.target.value),
          onKeyDown: e => {
            if (e.key === 'Escape') { setAddingCat(false); setInlineColorOpen(false); setNewCatName(''); }
            if (e.key === 'Enter' && !e.nativeEvent?.isComposing) addCategory();
          },
        }),
        h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', disabled: busy || !newCatName.trim(), onClick: addCategory }, '添加'),
        h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => { setAddingCat(false); setInlineColorOpen(false); setNewCatName(''); } }, '取消'))
        : h(React.Fragment, null,
            h('button', {
              type: 'button',
              className: 'wb-btn wb-btn-sm',
              'data-board-add-cat': '1',
              title: workspace ? `为「${currentWsLabel}」工作区新增标签` : '新增标签（可选择默认模板或指定工作区）',
              onClick: openAddCategory,
            }, workspace ? `＋ ${currentWsLabel} 标签` : '＋ 标签'),
            h('button', {
              type: 'button',
              className: 'wb-btn wb-btn-sm',
              'data-board-manage-cats': '1',
              title: '管理、编辑或删除标签（按工作区隔离）',
              onClick: () => openCatManager(workspace || ''),
            }, '管理标签')),

      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-sm',
        title: '导出当前筛选结果为 Markdown 汇总',
        onClick: () => setExportModal({
          title: viewMode === 'status' ? `${currentWsLabel || '全部'} · 实时状态汇总` : `${currentWsLabel || '全部'} · 标签与迭代汇总`,
          groupBy: viewMode === 'status' ? 'status' : 'category',
        }),
      }, '导出 MD'),
      h('button', {
        type: 'button',
        className: 'wb-icon-btn',
        title: '刷新',
        'aria-label': '刷新看板',
        onClick: () => void reload?.({ fresh: true }),
      }, '↻')),

    // Compact single-row filter bar (searchable dropdowns + toggles + view presets)
    h('div', { className: 'bd-filterbar bd-filterbar-compact' },
      h('div', { className: 'bd-filter-dropdowns', role: 'group', 'aria-label': '看板筛选条件' },
        h(StudioSelect, {
          ariaLabel: '按工作区筛选',
          searchable: true,
          searchPlaceholder: '搜索工作区名称…',
          value: workspace,
          placeholder: `全部工作区 (${workspaceTabStats.allCount})`,
          options: [
            {
              value: '',
              label: `全部工作区 (${workspaceTabStats.allCount})`,
              searchText: 'all 全部',
            },
            ...workspaceTabStats.list.map(ws => ({
              value: ws.path,
              label: `${ws.name} (${ws.count})`,
              sub: ws.path,
              dotColor: ws.attention > 0 ? '#f59e0b' : ws.running > 0 ? '#6366f1' : undefined,
              badge: ws.attention > 0 ? `${ws.attention}待处理` : ws.running > 0 ? `${ws.running}运行` : undefined,
              searchText: `${ws.name} ${ws.path}`,
            })),
          ],
          onChange: val => {
            setWorkspace(val);
            if (val) onWorkspaceChange?.(val);
          },
        }),
        h(StudioSelect, {
          ariaLabel: '按标签筛选',
          searchable: true,
          searchPlaceholder: '搜索标签名称…',
          value: categoryFilter,
          placeholder: `全部标签 (${categoryPillCounts.total})`,
          options: [
            {
              value: '',
              label: `全部标签 (${categoryPillCounts.total})`,
              searchText: 'all 全部',
            },
            ...categories.map(c => ({
              value: c.id,
              label: !workspace && c.scopeLabel ? `${c.name} (${c.scopeLabel})` : c.name,
              dotColor: c.color,
              badge: (categoryPillCounts.map.get(c.id) || 0) > 0 ? String(categoryPillCounts.map.get(c.id)) : undefined,
              searchText: `${c.name} ${c.scopeLabel || ''}`,
            })),
            {
              value: UNCATEGORIZED_ID,
              label: `未打标签 (${categoryPillCounts.uncat})`,
              dotColor: UNCATEGORIZED_META.color,
              searchText: '未打标签 未分类 uncategorized',
            },
          ],
          onChange: setCategoryFilter,
          footerAction: {
            label: '⚙ 管理 / 删除标签',
            onClick: () => openCatManager(workspace || ''),
          },
        }),
        scopeRepoNames.length > 0 ? h(StudioSelect, {
          ariaLabel: '按仓库筛选',
          searchable: true,
          searchPlaceholder: '搜索仓库名称…',
          value: repoFilter,
          placeholder: `全部仓库 (${repoPillCounts.total})`,
          options: [
            {
              value: '',
              label: `全部仓库 (${repoPillCounts.total})`,
              searchText: 'all 全部',
            },
            ...scopeRepoNames.map(repoName => ({
              value: repoName,
              label: repoName,
              dotColor: '#0ea5e9',
              badge: (repoPillCounts.map.get(repoName) || 0) > 0 ? String(repoPillCounts.map.get(repoName)) : undefined,
              searchText: repoName,
            })),
            {
              value: UNASSIGNED_REPO_ID,
              label: `${UNASSIGNED_REPO_LABEL} (${repoPillCounts.unassigned})`,
              dotColor: '#94a3b8',
              searchText: `${UNASSIGNED_REPO_LABEL} none`,
            },
          ],
          onChange: setRepoFilter,
        }) : null,
        h(StudioSelect, {
          ariaLabel: '按时间范围筛选',
          value: timeRange,
          placeholder: '全部时间',
          options: [
            { value: 'all', label: '全部时间' },
            { value: 'today', label: '今天 (24h)' },
            { value: '7d', label: '近 7 天' },
            { value: '30d', label: '近 30 天' },
          ],
          onChange: setTimeRange,
        }),
        h('button', {
          type: 'button',
          className: `bd-chip-toggle ${onlyActive ? 'active' : ''}`,
          onClick: () => setOnlyActive(v => !v),
        }, `运行/待处理 ${counts.running + counts.attention}`),
        h('button', {
          type: 'button',
          className: `bd-chip-toggle ${showArchived ? 'active' : ''}`,
          onClick: () => setShowArchived(v => !v),
        }, `含已归档 (${counts.archived})`),
        workspace && workspaceTabStats.otherActive > 0 ? h('button', {
          type: 'button',
          className: `bd-other-alert ${workspaceTabStats.otherAttention > 0 ? 'warn' : 'run'}`,
          'data-board-other-alert': '1',
          title: '其他工作区有活跃对话，点击查看全局',
          onClick: () => applyViewPreset({ mode: 'status', workspace: '', category: '', onlyActive: true, showArchived: false }),
        }, `其他项目 ${workspaceTabStats.otherActive} 项`) : null,
        hasFilters ? h('button', { type: 'button', className: 'wb-link-btn', onClick: clearFilters }, '重置') : null),

      h('span', { className: 'st-spacer' }),

      h('div', { className: 'bd-presets', 'aria-label': '常用视图预设' },
        h('button', {
          type: 'button',
          className: `bd-preset-pill ${activePresetMatch('global-watch') ? 'active' : ''}`,
          title: '全部工作区 + 仅运行/待处理',
          onClick: () => applyViewPreset({ mode: 'status', workspace: '', category: '', timeRange: 'all', onlyActive: true, showArchived: false }),
        }, '全局盯盘'),
        h('button', {
          type: 'button',
          className: `bd-preset-pill ${activePresetMatch('recent-7d') ? 'active' : ''}`,
          title: '按分类查看近 7 天活跃对话',
          onClick: () => applyViewPreset({ mode: 'category', workspace, category: '', timeRange: '7d', onlyActive: false, showArchived: false }),
        }, '近 7 天'),
        savedViews.map(sv => {
          const isMatch = viewMode === sv.mode
            && normWsKey(workspace) === normWsKey(sv.workspace)
            && categoryFilter === (sv.category || '')
            && repoFilter === (sv.repo || '')
            && timeRange === (sv.timeRange || 'all')
            && Boolean(showArchived) === Boolean(sv.showArchived)
            && Boolean(onlyActive) === Boolean(sv.onlyActive);
          return h('span', { key: sv.id, className: `bd-saved-pill ${isMatch ? 'active' : ''}` },
            h('button', {
              type: 'button',
              className: 'bd-saved-apply',
              'data-board-saved-view': sv.id,
              onClick: () => applyViewPreset(sv),
            }, sv.name),
            h('button', {
              type: 'button',
              className: 'bd-saved-del',
              title: `删除视图「${sv.name}」`,
              onClick: e => { e.stopPropagation(); removeSavedView(sv.id); },
            }, '×'));
        }),
        savingView ? h('span', { className: 'bd-save-view-inline' },
          h('input', {
            className: 'wb-input',
            autoFocus: true,
            placeholder: '视图名',
            'aria-label': '保存视图名称',
            value: saveViewName,
            onChange: e => setSaveViewName(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Escape') { setSavingView(false); setSaveViewName(''); }
              if (e.key === 'Enter' && !e.nativeEvent?.isComposing) commitSaveView();
            },
          }),
          h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', disabled: !saveViewName.trim(), onClick: commitSaveView }, '存'),
          h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => { setSavingView(false); setSaveViewName(''); } }, '×'))
          : h('button', {
              type: 'button',
              className: 'bd-preset-pill add',
              'data-board-save-view': '1',
              title: '保存当前筛选条件为常用视图',
              onClick: () => setSavingView(true),
            }, '+ 存视图'),
        h('span', { className: 'bd-result-count' }, `${filteredThreads.length}/${totalScopeCount}`))),

    error ? h('div', { className: 'bd-alert err', role: 'alert' }, error) : null,
    notice ? h('div', { className: 'bd-alert ok', role: 'status' }, notice) : null,

    h('div', { className: 'st-board-wrap bd-wrap' },
      viewMode === 'status' ? renderStatusColumns() : renderCategoryColumns(),
      renderInspector()),

    exportModal ? h('div', {
      className: 'wb-modal-overlay',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '导出 Markdown 汇总',
      onClick: () => setExportModal(null),
    },
    h('div', { className: 'wb-dialog bd-export-dialog', onClick: e => e.stopPropagation() },
      h('div', { className: 'wb-dialog-head' },
        h('strong', null, exportModal.title),
        h('span', null, '可直接复制发版记录、周报或会话交接清单')),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
        h('button', {
          type: 'button',
          className: `bd-chip-toggle ${exportModal.groupBy === 'category' ? 'active' : ''}`,
          onClick: () => setExportModal(m => ({ ...m, groupBy: 'category' })),
        }, '按标签分组'),
        h('button', {
          type: 'button',
          className: `bd-chip-toggle ${exportModal.groupBy === 'status' ? 'active' : ''}`,
          onClick: () => setExportModal(m => ({ ...m, groupBy: 'status' })),
        }, '按状态分组')),
      h('textarea', { className: 'wb-input bd-export-preview', readOnly: true, value: exportMarkdownText }),
      h('div', { className: 'wb-dialog-actions' },
        h('button', { type: 'button', className: 'wb-btn', onClick: () => setExportModal(null) }, '关闭'),
        h('button', { type: 'button', className: 'wb-btn', onClick: () => void saveExportFile() }, '保存 .md 文件'),
        h('button', { type: 'button', className: 'wb-btn wb-btn-primary', onClick: () => void copyExport() }, copied ? '已复制 ✓' : '复制 Markdown')))) : null,

    catManagerOpen ? h('div', {
      className: 'wb-modal-overlay',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '管理标签',
      'data-cat-manager-modal': '1',
      onClick: () => setCatManagerOpen(false),
    },
    h('div', { className: 'wb-dialog bd-cat-mgr-dialog', onClick: e => e.stopPropagation() },
      h('div', { className: 'wb-dialog-head' },
        h('strong', null, '管理标签'),
        h('span', null, '支持按工作区独立添加、改名、改色、排序与删除；一条对话可同时拥有多个标签。')),

      // Scope switcher
      h('div', { className: 'bd-cat-mgr-scopes', role: 'tablist', 'aria-label': '标签作用域' },
        h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': !catManagerScope,
          className: `bd-ws-tab ${!catManagerScope ? 'active' : ''}`,
          'data-cat-mgr-scope': 'default',
          onClick: () => {
            setCatManagerScope('');
            setMgrNewColor(pickNextColor(getCategories(data?.store || {}, '')));
            setMgrRowColorId('');
            setConfirmDeleteCatId('');
          },
        }, '默认模板'),
        workspaces.map(w => {
          const isActive = normWsKey(catManagerScope) === normWsKey(w.path);
          const custom = hasWorkspaceCategories(data?.store, w.path);
          return h('button', {
            key: w.path,
            type: 'button',
            role: 'tab',
            'aria-selected': isActive,
            className: `bd-ws-tab ${isActive ? 'active' : ''}`,
            'data-cat-mgr-scope': w.path,
            onClick: () => {
              setCatManagerScope(w.path);
              setMgrNewColor(pickNextColor(getCategories(data?.store || {}, w.path)));
              setMgrRowColorId('');
              setConfirmDeleteCatId('');
            },
          },
          w.name || w.path,
          custom ? h('span', { className: 'bd-tab-dot run', title: '已自定义独立标签' }) : null);
        })),

      h('div', { className: 'bd-cat-mgr-hint' },
        catManagerScope
          ? (managerIsCustomized
              ? `当前为「${shortWorkspaceName(catManagerScope, data?.store?.projects)}」独立标签（修改或删除不影响其他工作区）`
              : `当前「${shortWorkspaceName(catManagerScope, data?.store?.projects)}」正在继承默认模板（添加或删除后将自动独立保存）`)
          : '当前为默认模板（作用于尚未自定义的工作区；已自定义的工作区请切换上方工作区标签管理）'),

      // Add bar with live preview + preset color palette + custom color picker
      h('div', { className: 'bd-cat-mgr-add-panel' },
        h('div', { className: 'bd-cat-mgr-add' },
          h('span', {
            className: 'bd-cat-pill static',
            'data-cat-mgr-preview': '1',
            style: {
              background: hexToRgba(mgrNewColor, 0.14),
              color: normalizeHex(mgrNewColor),
              borderColor: hexToRgba(mgrNewColor, 0.34),
              flexShrink: 0,
            },
          },
          h('span', { className: 'bd-cat-dot', style: { background: normalizeHex(mgrNewColor) } }),
          mgrNewName.trim() || '预览'),
          h('input', {
            className: 'wb-input',
            style: { flex: 1, minWidth: 0 },
            placeholder: '输入新标签名称，下方选择颜色…',
            'aria-label': '管理弹窗新标签名称',
            value: mgrNewName,
            onChange: e => setMgrNewName(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter' && !e.nativeEvent?.isComposing && mgrNewName.trim()) {
                void runCategory('add', '', { name: mgrNewName.trim(), color: normalizeHex(mgrNewColor) }, catManagerScope);
              }
            },
          }),
          h('button', {
            type: 'button',
            className: 'wb-btn wb-btn-primary wb-btn-sm',
            'data-cat-mgr-add-btn': '1',
            disabled: busy || !mgrNewName.trim(),
            onClick: () => void runCategory('add', '', { name: mgrNewName.trim(), color: normalizeHex(mgrNewColor) }, catManagerScope),
          }, '添加标签')),
        h('div', { className: 'bd-mgr-palette-row' },
          h('span', { className: 'bd-mgr-palette-lbl' }, '颜色'),
          h(LabelColorSwatchRow, {
            value: mgrNewColor,
            usedMap: managerUsedColorMap,
            existingCats: managerCats,
            disabled: busy,
            onChange: hex => setMgrNewColor(hex),
          }))),

      // Category list
      h('div', { className: 'bd-cat-mgr-list' },
        managerCats.length === 0
          ? h('div', { className: 'bd-col-empty' }, '当前作用域暂无自定义标签，所有对话都会显示在「未打标签」中。')
          : managerCats.map((cat, idx) => {
              const draftKey = `${catManagerScope || '__global__'}::${cat.id}`;
              const useCnt = managerUsageCounts.get(cat.id) || 0;
              const confirming = confirmDeleteCatId === cat.id;
              return h('div', { key: cat.id, className: 'bd-cat-mgr-row', 'data-cat-mgr-row': cat.id },
                h('div', { className: 'bd-mgr-row-color-wrap' },
                  h('button', {
                    type: 'button',
                    className: 'bd-inline-color-btn row',
                    disabled: busy,
                    title: `点击修改颜色（当前 ${normalizeHex(cat.color)}）`,
                    'aria-label': `修改标签 ${cat.name} 颜色`,
                    onClick: e => {
                      if (mgrRowColorId === cat.id) {
                        setMgrRowColorId('');
                        setMgrRowColorPos(null);
                        return;
                      }
                      const rect = e.currentTarget.getBoundingClientRect();
                      const estHeight = 128;
                      const openUp = window.innerHeight - rect.bottom < estHeight + 16 && rect.top > estHeight;
                      setMgrRowColorPos({
                        top: openUp ? Math.max(8, rect.top - estHeight - 6) : Math.min(window.innerHeight - estHeight - 8, rect.bottom + 6),
                        left: Math.min(window.innerWidth - 340, Math.max(8, rect.left)),
                      });
                      setMgrRowColorId(cat.id);
                    },
                  },
                  h('span', { className: 'bd-cat-dot', style: { background: normalizeHex(cat.color), width: '12px', height: '12px' } }))),
                h('input', {
                  className: 'wb-input bd-mgr-name-input',
                  'aria-label': `编辑标签 ${cat.name}`,
                  value: catDrafts[draftKey] ?? cat.name,
                  disabled: busy,
                  onChange: e => setCatDrafts(prev => ({ ...prev, [draftKey]: e.target.value })),
                  onBlur: () => {
                    const clean = (catDrafts[draftKey] ?? cat.name).trim();
                    if (clean && clean !== cat.name) {
                      void runCategory('rename', cat.id, { name: clean }, catManagerScope).then(() => {
                        setCatDrafts(prev => { const next = { ...prev }; delete next[draftKey]; return next; });
                      });
                    }
                  },
                  onKeyDown: e => {
                    if (e.key === 'Enter' && !e.nativeEvent?.isComposing) e.currentTarget.blur();
                  },
                }),
                h('span', { className: 'bd-mgr-count', title: `当前作用域有 ${useCnt} 个对话使用该标签` }, `${useCnt} 对话`),
                h('button', {
                  type: 'button',
                  className: 'wb-icon-btn',
                  title: '上移',
                  disabled: busy || idx === 0,
                  onClick: () => void runCategory('move', cat.id, { direction: 'up' }, catManagerScope),
                }, '↑'),
                h('button', {
                  type: 'button',
                  className: 'wb-icon-btn',
                  title: '下移',
                  disabled: busy || idx === managerCats.length - 1,
                  onClick: () => void runCategory('move', cat.id, { direction: 'down' }, catManagerScope),
                }, '↓'),
                confirming
                  ? h('div', { className: 'bd-mgr-confirm' },
                      h('button', {
                        type: 'button',
                        className: 'wb-btn wb-btn-sm bd-btn-danger',
                        'data-cat-mgr-confirm-del': cat.id,
                        disabled: busy,
                        onClick: () => void runCategory('remove', cat.id, {}, catManagerScope),
                      }, '确认删除'),
                      h('button', {
                        type: 'button',
                        className: 'wb-btn wb-btn-sm',
                        onClick: () => setConfirmDeleteCatId(''),
                      }, '取消'))
                  : h('button', {
                      type: 'button',
                      className: 'wb-btn wb-btn-sm bd-btn-danger-ghost',
                      'data-cat-mgr-del': cat.id,
                      disabled: busy,
                      onClick: () => {
                        if (useCnt > 0) setConfirmDeleteCatId(cat.id);
                        else void runCategory('remove', cat.id, {}, catManagerScope);
                      },
                    }, '删除'));
            })),

      error ? h('div', { className: 'bd-alert err', style: { margin: 0 }, role: 'alert' }, error) : null,

      h('div', { className: 'wb-dialog-actions', style: { justifyContent: 'space-between', gap: '8px' } },
        h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          managerDupUpdates.length > 0
            ? h('button', {
                type: 'button',
                className: 'wb-btn wb-btn-sm',
                'data-cat-mgr-dedupe-btn': '1',
                disabled: busy,
                title: `检测到 ${managerDupUpdates.length} 个重复颜色的标签，点击自动重新分配高区分度颜色`,
                onClick: () => void dedupeManagerColors(),
              }, `一键去重配色 (${managerDupUpdates.length})`)
            : null,
          managerIsCustomized
            ? h('button', {
                type: 'button',
                className: 'wb-btn wb-btn-sm',
                disabled: busy,
                onClick: () => void runCategory('reset', '', {}, catManagerScope),
              }, '恢复默认模板')
            : null),
        h('button', { type: 'button', className: 'wb-btn wb-btn-primary', onClick: () => { setMgrRowColorId(''); setMgrRowColorPos(null); setCatManagerOpen(false); } }, '完成'))),
    mgrRowColorId && mgrRowColorPos ? (() => {
      const targetCat = managerCats.find(c => c.id === mgrRowColorId);
      if (!targetCat) return null;
      return h('div', {
        className: 'bd-color-popover wide fixed',
        'data-mgr-row-color-pop': targetCat.id,
        style: { top: `${mgrRowColorPos.top}px`, left: `${mgrRowColorPos.left}px` },
        onClick: e => e.stopPropagation(),
      },
      h(LabelColorSwatchRow, {
        value: targetCat.color,
        usedMap: buildUsedColorMap(managerCats, targetCat.id),
        existingCats: managerCats.filter(c => c.id !== targetCat.id),
        disabled: busy,
        onChange: hex => {
          setMgrRowColorId('');
          setMgrRowColorPos(null);
          void runCategory('recolor', targetCat.id, { color: hex }, catManagerScope);
        },
      }));
    })() : null) : null);
}
