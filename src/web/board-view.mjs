import * as React from 'react';
import { bridge } from './bridge.mjs';
import { StudioSelect } from './studio-select.mjs';
import { listWorkspaces } from '../core/workspaces.mjs';
import {
  BOARD_STATUSES,
  BOARD_STATUS_MAP,
  UNCATEGORIZED_ID,
  UNCATEGORIZED_META,
  VALID_MANUAL_BOARD_STATUSES,
  buildBoardThreads,
  filterBoardThreads,
  formatBoardMarkdown,
  hasWorkspaceCategories,
  hexToRgba,
  resolveCategory,
  shortWorkspaceName,
} from '../shared/board-shared.mjs';

const h = React.createElement;
const BOARD_MODE_KEY = 'wb-board-view-mode';
const BOARD_LAYOUT_KEY = 'wb-board-cat-layout';
const DONE_COLLAPSED_KEY = 'wb-board-done-collapsed';
const BOARD_FILTERS_KEY = 'wb-board-filters-v1';
const BOARD_SAVED_VIEWS_KEY = 'wb-board-saved-views-v1';
const MAX_INLINE_WORKSPACE_TABS = 6;

const DEFAULT_FILTER_STATE = {
  workspace: '',
  category: '',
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

const COLOR_PRESETS = ['#ef4444', '#f59e0b', '#10b981', '#0ea5e9', '#6366f1', '#8b5cf6', '#ec4899', '#64748b'];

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
  const [doneCollapsed, setDoneCollapsed] = React.useState(() => readStorage(DONE_COLLAPSED_KEY, '0') === '1');

  const [query, setQuery] = React.useState(selection.query || '');
  const [workspace, setWorkspace] = React.useState(initialFilters.workspace);
  const [categoryFilter, setCategoryFilter] = React.useState(initialFilters.category);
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
  const [catDrafts, setCatDrafts] = React.useState({});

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
    };
    document.addEventListener('pointerdown', closeMenus);
    return () => document.removeEventListener('pointerdown', closeMenus);
  }, []);

  // Persist per-mode filters whenever changed
  React.useEffect(() => {
    saveModeFilters(viewMode, { workspace, category: categoryFilter, timeRange, showArchived, onlyActive });
  }, [viewMode, workspace, categoryFilter, timeRange, showArchived, onlyActive]);

  const switchMode = next => {
    if (next === viewMode) return;
    const savedNext = readModeFilters(next);
    setViewMode(next);
    writeStorage(BOARD_MODE_KEY, next);
    // Keep current workspace if already narrowed; otherwise restore target mode's remembered workspace
    if (!workspace && savedNext.workspace) setWorkspace(savedNext.workspace);
    setCategoryFilter(savedNext.category);
    setTimeRange(savedNext.timeRange);
    setShowArchived(savedNext.showArchived);
    setOnlyActive(savedNext.onlyActive);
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

  // Per-category pill counts inside the active workspace scope
  const categoryPillCounts = React.useMemo(() => {
    const scopeList = filterBoardThreads(threads, { workspace, showArchived, timeRange });
    const map = new Map();
    let total = 0;
    let uncat = 0;
    for (const t of scopeList) {
      total += 1;
      if (t.category === UNCATEGORIZED_ID) uncat += 1;
      else map.set(t.category, (map.get(t.category) || 0) + 1);
    }
    return { total, uncat, map };
  }, [threads, workspace, showArchived, timeRange]);

  const activePresetMatch = id => {
    if (id === 'global-watch') return viewMode === 'status' && !workspace && !categoryFilter && onlyActive && !showArchived;
    if (id === 'recent-7d') return viewMode === 'category' && timeRange === '7d' && !onlyActive && !showArchived;
    return false;
  };

  const openAddCategory = () => {
    setNewCatScope(workspace || '');
    setNewCatName('');
    setAddingCat(true);
  };

  const filteredThreads = React.useMemo(() => filterBoardThreads(threads, {
    query,
    workspace,
    category: categoryFilter,
    timeRange,
    showArchived,
    onlyActive,
  }), [threads, query, workspace, categoryFilter, timeRange, showArchived, onlyActive]);

  const selectedThread = React.useMemo(
    () => (selectedId ? threads.find(t => t.id === selectedId) || null : null),
    [selectedId, threads],
  );

  React.useEffect(() => {
    setSummaryDraft(selectedThread?.summary || '');
    setTagDraft('');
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
        setNewCatName('');
        setAddingCat(false);
        setNotice(`已在 ${scopeHint} 新增分类「${extra.name}」`);
      } else if (action === 'remove') {
        if (categoryFilter === id) setCategoryFilter('');
        setNotice(`已从 ${scopeHint} 删除分类，相关对话已移至「未分类」`);
      } else if (action === 'reset') {
        setNotice(`已将 ${scopeHint} 恢复为默认分类`);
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

  const renameCategory = (cat) => {
    const clean = (catDrafts[cat.id] ?? cat.name).trim();
    if (!clean) {
      setError('分类名称不能为空');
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

  const startDrag = (e, thread) => {
    if (busy) {
      e.preventDefault();
      return;
    }
    draggedIdRef.current = thread.id;
    setDraggedId(thread.id);
    e.dataTransfer.setData('text/plain', thread.id);
    e.dataTransfer.effectAllowed = 'move';
  };

  const clearDrag = () => {
    draggedIdRef.current = null;
    setDraggedId(null);
    setDropCol(null);
  };

  const onColDragOver = (e, colId) => {
    if (!draggedIdRef.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropCol !== colId) setDropCol(colId);
  };

  const onColDrop = (e, colId) => {
    const id = draggedIdRef.current || e.dataTransfer.getData('text/plain');
    clearDrag();
    if (!id) return;
    e.preventDefault();
    const thread = threads.find(t => t.id === id);
    if (!thread) return;

    if (viewMode === 'category') {
      if (colId === UNCATEGORIZED_ID) {
        if (thread.category === UNCATEGORIZED_ID) return;
        void updatePref(id, { category: '' }, '已移入「未分类」');
        return;
      }
      const wsCats = thread.workspaceCategories || [];
      const targetMeta = wsCats.find(c => c.id === colId);
      if (!targetMeta) {
        const colObj = categories.find(c => c.id === colId);
        setNotice(`「${colObj?.name || colId}」不属于 ${thread.workspaceName || '该对话所在'} 工作区的分类，请先切换到该工作区添加`);
        return;
      }
      if (thread.category === colId) return;
      void updatePref(id, { category: colId }, `已移入「${targetMeta.name}」`);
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

  const hasFilters = Boolean(query.trim() || workspace || categoryFilter || timeRange !== 'all' || showArchived || onlyActive);

  const clearFilters = () => {
    setQuery('');
    setWorkspace('');
    setCategoryFilter('');
    setTimeRange('all');
    setShowArchived(false);
    setOnlyActive(false);
  };

  const renderCard = thread => {
    const isSel = selectedId === thread.id;
    const cat = thread.categoryMeta;
    const wsCats = thread.workspaceCategories || [];
    const statusInfo = BOARD_STATUS_MAP.get(thread.boardColumn);
    const dotCls = statusDotClass(thread);
    const hasSubs = thread.forkCount > 0 || thread.delegationCount > 0;
    const delRunning = thread.delegationStats.running;
    const delDone = thread.delegationStats.completed;
    const delFailed = thread.delegationStats.failed;

    return h('div', {
      key: thread.id,
      className: `bd-card ${isSel ? 'selected' : ''} ${draggedId === thread.id ? 'dragging' : ''} ${thread.boardColumn === 'attention' ? 'attention' : ''} ${thread.isArchived ? 'archived' : ''} ${thread.isFork ? 'is-fork' : ''}`,
      'data-board-card': thread.id,
      'data-board-fork': thread.isFork ? '1' : undefined,
      'data-board-col': viewMode === 'status' ? thread.boardColumn : thread.category,
      'data-epoch-session-id': thread.id,
      draggable: !busy,
      onDragStart: e => startDrag(e, thread),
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

    // Category pill (always uses THIS conversation's workspace categories) + workspace + age
    h('div', { className: 'bd-card-meta' },
      h('div', { className: 'bd-quick-cat-wrap', onClick: e => e.stopPropagation() },
        h('button', {
          type: 'button',
          className: 'bd-cat-pill',
          'data-quick-cat-btn': thread.id,
          title: `点击切换分类（${thread.workspaceName || '默认'}工作区）`,
          style: {
            background: hexToRgba(cat.color, 0.14),
            color: cat.color,
            borderColor: hexToRgba(cat.color, 0.3),
          },
          onClick: () => setQuickCatCardId(prev => prev === thread.id ? null : thread.id),
        },
        h('span', { className: 'bd-cat-dot', style: { background: cat.color } }),
        cat.name),
        quickCatCardId === thread.id ? h('div', { className: 'bd-quick-cat-pop', 'data-quick-cat-pop': '1' },
          [...wsCats, UNCATEGORIZED_META].map(c => h('button', {
            key: c.id,
            type: 'button',
            className: `bd-quick-cat-opt ${thread.category === c.id ? 'active' : ''}`,
            onClick: () => {
              setQuickCatCardId(null);
              void updatePref(thread.id, { category: c.id === UNCATEGORIZED_ID ? '' : c.id }, `已移入「${c.name}」`);
            },
          },
          h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
          h('span', null, c.name)))) : null),
      thread.workspaceName ? h('span', { className: 'bd-ws-label', title: thread.cwd }, thread.workspaceName) : null,
      h('span', { className: 'bd-age' }, fmtRelative(thread.lastActiveAtMs))),

    // Tags + archived badge
    (thread.tags.length > 0 || thread.isArchived) ? h('div', { className: 'bd-card-tags' },
      thread.isArchived ? h('span', { className: 'bd-tag archived' }, '已归档') : null,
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
                ? items.map(renderCard)
                : h('div', { className: 'bd-col-empty' }, col.desc)));
      }));
  };

  const renderCategoryColumns = () => {
    const allCols = [...categories, UNCATEGORIZED_META];
    const groups = new Map(allCols.map(c => [c.id, []]));
    for (const t of filteredThreads) {
      const target = groups.has(t.category) ? t.category : UNCATEGORIZED_ID;
      groups.get(target).push(t);
    }

    if (catLayout === 'list') {
      return h('div', { className: 'bd-list-wrap', 'data-board-view': 'category-list' },
        !filteredThreads.length
          ? h('div', { className: 'st-empty-state', style: { margin: '60px auto' } }, '没有匹配的对话，试试调整筛选条件。')
          : h('div', { className: 'bd-list-table' },
              h('div', { className: 'bd-list-head' },
                h('span', null, '会话 / 状态'),
                h('span', null, '分类'),
                h('span', null, '工作区'),
                h('span', null, '时间'),
                h('span', { style: { textAlign: 'right' } }, '操作')),
              filteredThreads.map(t => {
                const st = BOARD_STATUS_MAP.get(t.boardColumn);
                const rowCats = [...(t.workspaceCategories || []), UNCATEGORIZED_META];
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
                h('div', { onClick: e => e.stopPropagation() },
                  h('select', {
                    className: 'bd-inline-select',
                    'aria-label': `修改 ${t.title} 分类`,
                    value: t.category,
                    onChange: e => {
                      const val = e.target.value;
                      void updatePref(t.id, { category: val === UNCATEGORIZED_ID ? '' : val }, '已更新分类');
                    },
                  }, rowCats.map(c => h('option', { key: c.id, value: c.id }, c.name)))),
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
            title: '编辑或删除分类',
            'data-cat-menu-btn': cat.id,
            onClick: () => setCatMenuId(prev => prev === cat.id ? null : cat.id),
          }, '⋯') : null,
          catMenuId === cat.id ? h('div', { className: 'bd-cat-menu', 'data-cat-menu': cat.id },
            h('div', { className: 'bd-cat-menu-scope' }, editScopeLabel),
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
              h('input', {
                className: 'wb-input',
                style: { flex: 1, minWidth: 0, fontSize: '12px', padding: '4px 8px' },
                'aria-label': '分类名称',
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
              }, '删除'))) : null),
        h('div', { className: 'bd-col-body' },
          items.length
            ? items.map(renderCard)
            : h('div', { className: 'bd-col-empty' }, isUncat ? '所有对话都已归类' : '拖入对话或点击卡片分类')));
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

      // Category (scoped to this thread's workspace) & boardStatus fields
      h('label', { className: 'bd-ins-field' },
        h('span', { className: 'bd-ins-label' }, `分类${t.workspaceName ? `（${t.workspaceName}）` : ''}`),
        h('select', {
          className: 'wb-input',
          value: t.category,
          onChange: e => {
            const val = e.target.value;
            void updatePref(t.id, { category: val === UNCATEGORIZED_ID ? '' : val }, '已更新分类');
          },
        }, [...wsCats, UNCATEGORIZED_META].map(c => h('option', { key: c.id, value: c.id }, c.name)))),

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
          onClick: () => onNewChat({ cwd: t.cwd, category: t.category === UNCATEGORIZED_ID ? '' : t.category }),
        }, '同类新对话') : null));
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
        }, '分类与检索')),

      h('input', {
        className: 'wb-input bd-search',
        type: 'search',
        'aria-label': '搜索会话标题、备注、标签或工作区',
        placeholder: '搜标题 / 父对话 / 备注 / 标签 / 工作区…',
        value: query,
        onChange: e => setQuery(e.target.value),
      }),

      h('span', { className: 'st-spacer' }),

      viewMode === 'category' ? h('div', { className: 'bd-layout-toggle' },
        h('button', { type: 'button', className: catLayout === 'columns' ? 'active' : '', onClick: () => switchCatLayout('columns') }, '分列'),
        h('button', { type: 'button', className: catLayout === 'list' ? 'active' : '', onClick: () => switchCatLayout('list') }, '列表')) : null,

      addingCat ? h('span', { className: 'bd-add-cat-inline', 'data-board-add-cat-form': '1' },
        !workspace ? h('select', {
          className: 'wb-input',
          style: { width: '116px', padding: '4px 6px', fontSize: '12px' },
          'aria-label': '分类所属工作区',
          value: newCatScope,
          onChange: e => setNewCatScope(e.target.value),
        },
        h('option', { value: '' }, '默认模板'),
        workspaces.map(w => h('option', { key: w.path, value: w.path }, w.name || w.path))) : h('span', { className: 'bd-scope-badge' }, currentWsLabel),
        h('input', {
          className: 'wb-input',
          style: { width: '120px', padding: '4px 8px' },
          autoFocus: true,
          placeholder: '分类名称',
          'aria-label': '新分类名称',
          value: newCatName,
          onChange: e => setNewCatName(e.target.value),
          onKeyDown: e => {
            if (e.key === 'Escape') { setAddingCat(false); setNewCatName(''); }
            if (e.key === 'Enter' && !e.nativeEvent?.isComposing) addCategory();
          },
        }),
        h('input', {
          type: 'color',
          title: '分类颜色',
          value: newCatColor,
          style: { width: '24px', height: '24px', padding: 0, border: 'none', background: 'transparent', cursor: 'pointer' },
          onChange: e => setNewCatColor(e.target.value),
        }),
        h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', disabled: busy || !newCatName.trim(), onClick: addCategory }, '添加'),
        h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => { setAddingCat(false); setNewCatName(''); } }, '取消'))
        : h('button', {
            type: 'button',
            className: 'wb-btn wb-btn-sm',
            'data-board-add-cat': '1',
            title: workspace ? `为「${currentWsLabel}」工作区新增分类` : '新增分类（可选择默认模板或指定工作区）',
            onClick: openAddCategory,
          }, workspace ? `＋ ${currentWsLabel} 分类` : '＋ 分类'),

      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-sm',
        title: '导出当前筛选结果为 Markdown 汇总',
        onClick: () => setExportModal({
          title: viewMode === 'status' ? `${currentWsLabel || '全部'} · 实时状态汇总` : `${currentWsLabel || '全部'} · 分类与迭代汇总`,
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

    // Filter bar (2 compact rows: Workspace Tabs + Saved Presets | Category Pills + Filters)
    h('div', { className: 'bd-filterbar bd-filterbar-multi' },
      // Row 1: Project quick-switch tabs + cross-workspace alert + saved view presets
      h('div', { className: 'bd-filter-row' },
        h('div', { className: 'bd-ws-tabs', role: 'tablist', 'aria-label': '工作区快速切换' },
          h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': !workspace,
            className: `bd-ws-tab ${!workspace ? 'active' : ''}`,
            'data-board-ws-tab': 'all',
            onClick: () => { setWorkspace(''); },
          },
          '全部',
          h('span', { className: 'bd-tab-cnt' }, String(workspaceTabStats.allCount))),
          workspaceTabStats.list.slice(0, MAX_INLINE_WORKSPACE_TABS).map(ws => {
            const active = normWsKey(workspace) === normWsKey(ws.path);
            return h('button', {
              key: ws.path,
              type: 'button',
              role: 'tab',
              'aria-selected': active,
              className: `bd-ws-tab ${active ? 'active' : ''}`,
              'data-board-ws-tab': ws.path,
              title: ws.path,
              onClick: () => {
                setWorkspace(ws.path);
                onWorkspaceChange?.(ws.path);
              },
            },
            ws.attention > 0
              ? h('span', { className: 'bd-tab-dot warn', title: `${ws.attention} 个待处理` })
              : ws.running > 0
                ? h('span', { className: 'bd-tab-dot run', title: `${ws.running} 个运行中` })
                : null,
            h('span', { className: 'bd-tab-name' }, ws.name),
            h('span', { className: 'bd-tab-cnt' }, String(ws.count)));
          }),
          workspaceTabStats.list.length > MAX_INLINE_WORKSPACE_TABS ? h(StudioSelect, {
            ariaLabel: '更多工作区',
            value: workspaceTabStats.list.slice(0, MAX_INLINE_WORKSPACE_TABS).some(w => normWsKey(w.path) === normWsKey(workspace)) ? '' : workspace,
            placeholder: `更多 (${workspaceTabStats.list.length - MAX_INLINE_WORKSPACE_TABS})`,
            options: workspaceTabStats.list.slice(MAX_INLINE_WORKSPACE_TABS).map(w => ({ value: w.path, label: `${w.name} (${w.count})`, sub: w.path })),
            onChange: val => { setWorkspace(val); if (val) onWorkspaceChange?.(val); },
          }) : null),

        workspace && workspaceTabStats.otherActive > 0 ? h('button', {
          type: 'button',
          className: `bd-other-alert ${workspaceTabStats.otherAttention > 0 ? 'warn' : 'run'}`,
          'data-board-other-alert': '1',
          title: '其他工作区有活跃对话，点击查看全局',
          onClick: () => applyViewPreset({ mode: 'status', workspace: '', category: '', onlyActive: true, showArchived: false }),
        }, `其他项目 ${workspaceTabStats.otherActive} 项${workspaceTabStats.otherAttention > 0 ? '待处理' : '运行中'} · 查看`) : null,

        h('span', { className: 'st-spacer' }),

        // Presets & saved views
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
              }, '+ 存视图'))),

      // Row 2: Category quick pills + compact toggles + result count
      h('div', { className: 'bd-filter-row' },
        h('div', { className: 'bd-cat-pills', role: 'group', 'aria-label': '分类快速筛选' },
          h('button', {
            type: 'button',
            className: `bd-chip-toggle ${!categoryFilter ? 'active' : ''}`,
            onClick: () => setCategoryFilter(''),
          }, `全部分类 ${categoryPillCounts.total}`),
          categories.map(c => {
            const cnt = categoryPillCounts.map.get(c.id) || 0;
            const active = categoryFilter === c.id;
            return h('button', {
              key: c.id,
              type: 'button',
              className: `bd-chip-toggle ${active ? 'active' : ''}`,
              'data-board-cat-pill': c.id,
              style: active ? { borderColor: hexToRgba(c.color, 0.5), background: hexToRgba(c.color, 0.14), color: c.color } : undefined,
              onClick: () => {
                setCategoryFilter(prev => prev === c.id ? '' : c.id);
              },
            },
            h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
            !workspace && c.scopeLabel ? `${c.name} (${c.scopeLabel})` : c.name,
            cnt > 0 ? h('span', { className: 'bd-tab-cnt' }, String(cnt)) : null);
          }),
          h('button', {
            type: 'button',
            className: `bd-chip-toggle ${categoryFilter === UNCATEGORIZED_ID ? 'active' : ''}`,
            onClick: () => setCategoryFilter(prev => prev === UNCATEGORIZED_ID ? '' : UNCATEGORIZED_ID),
          },
          h('span', { className: 'bd-cat-dot', style: { background: UNCATEGORIZED_META.color } }),
          `未分类 ${categoryPillCounts.uncat}`)),

        h('span', { className: 'st-spacer' }),

        h('div', { className: 'bd-filter-controls' },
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
          isWsCustomized ? h('button', {
            type: 'button',
            className: 'wb-link-btn',
            title: '清除该工作区的专属分类配置，重新继承默认模板',
            onClick: () => void runCategory('reset', '', {}, workspace),
          }, '恢复默认') : null,
          hasFilters ? h('button', { type: 'button', className: 'wb-link-btn', onClick: clearFilters }, '重置') : null,
          h('span', { className: 'bd-result-count' }, `${filteredThreads.length}/${totalScopeCount}`)))),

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
        }, '按分类分组'),
        h('button', {
          type: 'button',
          className: `bd-chip-toggle ${exportModal.groupBy === 'status' ? 'active' : ''}`,
          onClick: () => setExportModal(m => ({ ...m, groupBy: 'status' })),
        }, '按状态分组')),
      h('textarea', { className: 'wb-input bd-export-preview', readOnly: true, value: exportMarkdownText }),
      h('div', { className: 'wb-dialog-actions' },
        h('button', { type: 'button', className: 'wb-btn', onClick: () => setExportModal(null) }, '关闭'),
        h('button', { type: 'button', className: 'wb-btn', onClick: () => void saveExportFile() }, '保存 .md 文件'),
        h('button', { type: 'button', className: 'wb-btn wb-btn-primary', onClick: () => void copyExport() }, copied ? '已复制 ✓' : '复制 Markdown')))) : null);
}
