import { isLiveSessionKey } from './session-id.mjs';

export const UNCATEGORIZED_ID = 'uncategorized';
export const UNASSIGNED_REPO_ID = '__no_repo__';
export const UNASSIGNED_REPO_LABEL = '未指定仓库';

export const DEFAULT_CATEGORIES = [
  { id: 'incident', name: '线上告警', color: '#ef4444' },
  { id: 'feature', name: '需求开发', color: '#6366f1' },
  { id: 'refactor', name: '优化重构', color: '#0ea5e9' },
  { id: 'investigate', name: '排障调研', color: '#f59e0b' },
  { id: 'release', name: '发版整理', color: '#10b981' },
];

export const UNCATEGORIZED_META = {
  id: UNCATEGORIZED_ID,
  name: '未打标签',
  color: '#94a3b8',
};

export const BOARD_STATUSES = [
  { id: 'inbox', name: '待办', color: '#94a3b8', desc: '新建待启动或暂缓' },
  { id: 'running', name: '进行中', color: '#6366f1', desc: '对话或专精任务运行中' },
  { id: 'attention', name: '待我处理', color: '#f59e0b', desc: '待授权 · 待回答 · 异常' },
  { id: 'review', name: '待验收', color: '#8b5cf6', desc: '已跑完待检查确认' },
  { id: 'done', name: '已完成', color: '#10b981', desc: '已收口或已归档' },
];

export const BOARD_STATUS_MAP = new Map(BOARD_STATUSES.map(s => [s.id, s]));
export const VALID_MANUAL_BOARD_STATUSES = new Set(['inbox', 'review', 'done']);
export const VALID_BOARD_STATUSES = new Set(BOARD_STATUSES.map(s => s.id));

export const STATE_PRIORITY = {
  waiting_approval: 5,
  waiting_input: 4,
  error: 3,
  running: 2,
  idle: 1,
  unloaded: 0,
  unknown: 0,
};

export function workspaceCategoryKey(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) return '';
  let norm = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:$/.test(norm)) norm += '/';
  return norm.toLowerCase();
}

export function normalizeCategories(raw, { allowEmpty = false } = {}) {
  if (!Array.isArray(raw)) {
    return allowEmpty ? [] : DEFAULT_CATEGORIES.map(c => ({ ...c }));
  }
  if (raw.length === 0) {
    return allowEmpty ? [] : DEFAULT_CATEGORIES.map(c => ({ ...c }));
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!id || !name || id === UNCATEGORIZED_ID || seen.has(id)) continue;
    if (['__proto__', 'constructor', 'prototype'].includes(id)) continue;
    seen.add(id);
    const color = typeof item.color === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(item.color.trim())
      ? item.color.trim().toLowerCase()
      : '#6366f1';
    out.push({ id, name, color });
  }
  if (!out.length && !allowEmpty) return DEFAULT_CATEGORIES.map(c => ({ ...c }));
  return out;
}

export function hasWorkspaceCategories(store, workspace) {
  const key = workspaceCategoryKey(workspace);
  if (!key) return false;
  return Array.isArray(store?.workspaceCategories?.[key]);
}

export function getCategories(store, workspace = '') {
  const key = workspaceCategoryKey(workspace);
  if (key && Array.isArray(store?.workspaceCategories?.[key])) {
    return normalizeCategories(store.workspaceCategories[key], { allowEmpty: true });
  }
  if (Array.isArray(store?.categories)) {
    return normalizeCategories(store.categories, { allowEmpty: true });
  }
  return DEFAULT_CATEGORIES.map(c => ({ ...c }));
}

export function shortWorkspaceName(cwd, projects = {}) {
  if (!cwd) return '';
  const proj = projects[cwd];
  if (proj?.name) return proj.name;
  const key = workspaceCategoryKey(cwd);
  if (key) {
    for (const [path, info] of Object.entries(projects)) {
      if (workspaceCategoryKey(path) === key && info?.name) return info.name;
    }
  }
  const clean = String(cwd).replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || clean;
}

/**
 * Return categories visible for a given board scope.
 * - Specific workspace: returns that workspace's exact category list.
 * - All workspaces (''): merges global default + all custom workspace lists (deduped by id),
 *   tagging each entry with `scopeWorkspace` when it uniquely belongs to one workspace.
 */
export function getAllCategoriesForScope(store, sessions = [], workspace = '') {
  const wsKey = workspaceCategoryKey(workspace);
  if (wsKey) {
    return getCategories(store, workspace).map(c => ({
      ...c,
      scopeWorkspace: workspace,
      scopeLabel: hasWorkspaceCategories(store, workspace) ? shortWorkspaceName(workspace, store?.projects) : '',
    }));
  }

  // Map workspace keys to a representative display path
  const wsDisplayByKey = new Map();
  for (const p of Object.keys(store?.projects || {})) {
    const k = workspaceCategoryKey(p);
    if (k && !wsDisplayByKey.has(k)) wsDisplayByKey.set(k, p);
  }
  for (const s of sessions || []) {
    const boundProject = store?.sessions?.[s?.id]?.project;
    const p = (typeof boundProject === 'string' && boundProject.trim()) ? boundProject : (s?.cwd || '');
    const k = workspaceCategoryKey(p);
    if (k && !wsDisplayByKey.has(k)) wsDisplayByKey.set(k, p);
  }

  const globalCats = Array.isArray(store?.categories)
    ? normalizeCategories(store.categories, { allowEmpty: true })
    : DEFAULT_CATEGORIES.map(c => ({ ...c }));
  const globalIds = new Set(globalCats.map(c => c.id));

  const merged = new Map();
  for (const c of globalCats) {
    merged.set(c.id, { ...c, owners: new Set(['__global__']) });
  }
  for (const [k, rawList] of Object.entries(store?.workspaceCategories || {})) {
    if (!Array.isArray(rawList)) continue;
    const list = normalizeCategories(rawList, { allowEmpty: true });
    for (const c of list) {
      if (merged.has(c.id)) {
        merged.get(c.id).owners.add(k);
      } else {
        merged.set(c.id, { ...c, owners: new Set([k]) });
      }
    }
  }

  return [...merged.values()].map(entry => {
    const customOwners = [...entry.owners].filter(o => o !== '__global__');
    const isGlobal = globalIds.has(entry.id);
    const singleWsKey = !isGlobal && customOwners.length === 1 ? customOwners[0] : '';
    const singleWsPath = singleWsKey ? (wsDisplayByKey.get(singleWsKey) || singleWsKey) : '';
    return {
      id: entry.id,
      name: entry.name,
      color: entry.color,
      scopeWorkspace: singleWsPath,
      scopeLabel: singleWsPath ? shortWorkspaceName(singleWsPath, store?.projects) : '',
      isGlobal,
    };
  });
}

export function resolveCategory(categories, categoryId) {
  if (!categoryId || categoryId === UNCATEGORIZED_ID) return UNCATEGORIZED_META;
  return (categories || DEFAULT_CATEGORIES).find(c => c.id === categoryId) || UNCATEGORIZED_META;
}

export function cleanCategoryIds(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (!clean || clean === UNCATEGORIZED_ID || seen.has(clean)) continue;
    if (['__proto__', 'constructor', 'prototype'].includes(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

export function getSessionCategoryIds(pref, allowedIds = null) {
  if (!pref || typeof pref !== 'object') return [];
  const raw = Array.isArray(pref.categories)
    ? pref.categories
    : (typeof pref.category === 'string' && pref.category.trim() ? [pref.category] : []);
  const cleaned = cleanCategoryIds(raw);
  if (!allowedIds) return cleaned;
  return cleaned.filter(id => allowedIds.has(id));
}

export function cleanTags(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const value of raw) {
    const clean = String(value || '').trim().slice(0, 24);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

export function cleanRepos(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const value of raw) {
    const str = typeof value === 'string' ? value : value?.name;
    const clean = String(str || '').trim().slice(0, 64);
    if (!clean || clean === UNASSIGNED_REPO_ID || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

export function getWorkspaceRepos(store, workspace = '') {
  const key = workspaceCategoryKey(workspace);
  if (!key) return [];
  const raw = store?.workspaceRepos?.[key];
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const name = typeof item === 'string' ? item.trim() : String(item?.name || '').trim();
    if (!name || name === UNASSIGNED_REPO_ID || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      path: typeof item === 'object' && item?.path ? String(item.path) : '',
      source: typeof item === 'object' && item?.source === 'manual' ? 'manual' : 'git',
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function hexToRgba(hex, alpha = 0.14) {
  const clean = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(hex || '')) ? String(hex).slice(1) : '6366f1';
  const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function sessionStateWithPending(session, approvalSet, questionSet) {
  if (approvalSet.has(session.id) || session.state === 'waiting_approval') return 'waiting_approval';
  if (questionSet.has(session.id) || session.state === 'waiting_input') return 'waiting_input';
  if (session.state === 'error') return 'error';
  if (session.state === 'running') return 'running';
  return session.state || 'idle';
}

export function resolveBoardColumn({ effectiveState, pref, createdAtMs, lastActiveAtMs, hasDelegations }) {
  if (effectiveState === 'waiting_approval' || effectiveState === 'waiting_input' || effectiveState === 'error') {
    return { column: 'attention', isAuto: true };
  }
  if (effectiveState === 'running') {
    return { column: 'running', isAuto: true };
  }
  if (pref?.archived) {
    return { column: 'done', isAuto: false };
  }
  if (pref?.boardStatus && VALID_MANUAL_BOARD_STATUSES.has(pref.boardStatus)) {
    return { column: pref.boardStatus, isAuto: false };
  }
  if (hasDelegations || (createdAtMs > 0 && lastActiveAtMs - createdAtMs > 15_000)) {
    return { column: 'review', isAuto: true };
  }
  return { column: 'inbox', isAuto: true };
}

export function buildBoardThreads({
  store = {},
  sessions = [],
  globalApprovals = [],
  globalQuestions = [],
  workspace = '',
  activeDelegationIds = null,
}) {
  const categories = getAllCategoriesForScope(store, sessions, workspace);
  const prefs = store.sessionPrefs || {};
  const bindings = store.sessions || {};
  const projects = store.projects || {};
  const tasks = store.tasks || {};
  const allDelegations = Object.values(store.delegations || {});
  const hasActiveRunList = activeDelegationIds instanceof Set || Array.isArray(activeDelegationIds);
  const activeRunSet = activeDelegationIds instanceof Set
    ? activeDelegationIds
    : new Set(Array.isArray(activeDelegationIds) ? activeDelegationIds : []);

  const approvalSet = new Set((globalApprovals || []).map(a => a?.sessionId).filter(Boolean));
  const questionSet = new Set((globalQuestions || []).map(q => q?.sessionId).filter(Boolean));

  const liveSessions = (sessions || []).filter(s => s && isLiveSessionKey(s.id) && !prefs[s.id]?.deleted);
  const byId = new Map(liveSessions.map(s => [s.id, s]));

  // Only specialist delegation child sessions fold under their owning conversation.
  // Forked conversations are FIRST-CLASS independent board cards with their own status & category!
  const delParentByChild = new Map();
  const delsByParent = new Map();
  for (const d of allDelegations) {
    if (!d) continue;
    if (d.parentSessionId) {
      if (!delsByParent.has(d.parentSessionId)) delsByParent.set(d.parentSessionId, []);
      delsByParent.get(d.parentSessionId).push(d);
    }
    if (d.childSessionId && d.parentSessionId && d.childSessionId !== d.parentSessionId) {
      delParentByChild.set(d.childSessionId, d.parentSessionId);
    }
  }

  // Track fork lineage purely for display badges (NOT folding forks away)
  const forkChildCountByParent = new Map();
  const forkParentByChild = new Map();
  for (const s of liveSessions) {
    if (delParentByChild.has(s.id)) continue;
    const parentId = bindings[s.id]?.forkFrom?.sessionId || s.nativeForkFrom || '';
    if (parentId && parentId !== s.id) {
      forkParentByChild.set(s.id, parentId);
      if (byId.has(parentId)) {
        forkChildCountByParent.set(parentId, (forkChildCountByParent.get(parentId) || 0) + 1);
      }
    }
  }

  const threads = [];
  for (const session of liveSessions) {
    // Only hide specialist delegation children whose owner session is present
    const delParent = delParentByChild.get(session.id);
    if (delParent && byId.has(delParent)) continue;

    const pref = prefs[session.id] || {};
    const binding = bindings[session.id] || {};
    // Match workspaceOf(): explicit ledger binding takes precedence over raw host session.cwd
    const cwd = (typeof binding.project === 'string' && binding.project.trim())
      ? binding.project
      : (session.cwd || '');
    const workspaceName = shortWorkspaceName(cwd, projects);

    // Resolve labels strictly against THIS conversation's own workspace labels (multi-select)
    const wsCats = getCategories(store, cwd);
    const wsCatIds = new Set(wsCats.map(c => c.id));
    const categoryIds = getSessionCategoryIds(pref, wsCatIds);
    const categoryMetas = categoryIds.map(id => resolveCategory(wsCats, id)).filter(c => c && c.id !== UNCATEGORIZED_ID);
    const rawCategory = categoryIds[0] || UNCATEGORIZED_ID;
    const categoryMeta = categoryMetas[0] || UNCATEGORIZED_META;

    // Own delegations only (so a fork's delegations stay scoped to the fork card!)
    const seenDel = new Set();
    const delegations = [];
    for (const d of delsByParent.get(session.id) || []) {
      const key = d.runId || d.id || `${d.parentSessionId}:${d.childSessionId}:${d.startedAt}`;
      if (seenDel.has(key)) continue;
      seenDel.add(key);
      delegations.push(d);
    }

    const parentSessionId = forkParentByChild.get(session.id) || '';
    const parentSession = parentSessionId ? byId.get(parentSessionId) : null;
    const parentTitle = parentSession
      ? (prefs[parentSessionId]?.title || parentSession.title || '父对话')
      : (parentSessionId ? (prefs[parentSessionId]?.title || bindings[parentSessionId]?.title || '') : '');
    const forkCount = forkChildCountByParent.get(session.id) || 0;

    // Combine tags from sessionPrefs.tags & legacy binding.labels
    const tags = cleanTags([...(pref.tags || []), ...(binding.labels || [])]);
    const repos = cleanRepos(pref.repos);

    // Related task titles for search/display
    const linkedTasks = (Array.isArray(binding.tasks) ? binding.tasks : [])
      .map(tid => tasks[tid])
      .filter(Boolean);

    // Bubble live state ONLY from this conversation's own specialist delegations
    let effectiveState = sessionStateWithPending(session, approvalSet, questionSet);
    let bubbledFrom = null;
    const considerState = (candidateState, label) => {
      if ((STATE_PRIORITY[candidateState] || 0) > (STATE_PRIORITY[effectiveState] || 0)) {
        effectiveState = candidateState;
        bubbledFrom = label || null;
      }
    };

    let lastActiveAtMs = Math.max(toEpochMs(session.updatedAt), toEpochMs(session.createdAt));
    const createdAtMs = toEpochMs(session.createdAt);

    let delRunning = 0;
    let delWaiting = 0;
    let delDone = 0;
    let delFailed = 0;
    for (const d of delegations) {
      const childSession = d.childSessionId ? byId.get(d.childSessionId) : null;
      const dLabel = d.agentName || d.specialistName || childSession?.title || '专精任务';
      const runKey = d.id || d.runId || '';
      const isLiveRun = hasActiveRunList
        ? Boolean((runKey && activeRunSet.has(runKey)) || childSession?.state === 'running')
        : true;
      const effectiveDelStatus = (!isLiveRun && (d.status === 'running' || d.status === 'queued' || d.status === 'waiting_approval' || d.status === 'waiting_input'))
        ? 'failed'
        : d.status;
      if (childSession && isLiveRun) {
        considerState(sessionStateWithPending(childSession, approvalSet, questionSet), dLabel);
        lastActiveAtMs = Math.max(lastActiveAtMs, toEpochMs(childSession.updatedAt), toEpochMs(childSession.createdAt));
      } else if (childSession && (childSession.state === 'waiting_approval' || childSession.state === 'waiting_input' || childSession.state === 'running')) {
        considerState(sessionStateWithPending(childSession, approvalSet, questionSet), dLabel);
      }
      if (effectiveDelStatus === 'running' || effectiveDelStatus === 'queued') {
        delRunning += 1;
        considerState('running', dLabel);
      } else if (effectiveDelStatus === 'waiting_approval') {
        delWaiting += 1;
        considerState('waiting_approval', dLabel);
      } else if (effectiveDelStatus === 'waiting_input') {
        delWaiting += 1;
        considerState('waiting_input', dLabel);
      } else if (effectiveDelStatus === 'completed') {
        delDone += 1;
      } else if (effectiveDelStatus === 'failed' || effectiveDelStatus === 'error') {
        delFailed += 1;
      }
      lastActiveAtMs = Math.max(lastActiveAtMs, toEpochMs(d.completedAt || d.finishedAt), toEpochMs(d.startedAt));
    }

    const { column: boardColumn, isAuto: isAutoColumn } = resolveBoardColumn({
      effectiveState,
      pref,
      createdAtMs,
      lastActiveAtMs,
      hasDelegations: delegations.length > 0,
    });

    const summary = String(pref.summary || binding.note || '').trim();
    const attentionReason = effectiveState === 'waiting_approval'
      ? 'approval'
      : effectiveState === 'waiting_input'
        ? 'question'
        : effectiveState === 'error'
          ? 'error'
          : null;

    const searchParts = [
      session.title,
      parentTitle,
      summary,
      workspaceName,
      cwd,
      ...categoryMetas.map(c => c.name),
      session.model,
      session.engine,
      ...tags,
      ...repos,
      ...linkedTasks.map(t => t.title),
      ...delegations.map(d => `${d.agentName || d.specialistName || ''} ${d.goal || d.title || ''}`),
    ];

    threads.push({
      id: session.id,
      title: session.title || '未命名对话',
      cwd,
      workspaceKey: workspaceCategoryKey(cwd),
      workspaceName,
      engine: session.engine || String(session.id || '').split(':')[0] || 'agy',
      model: session.model || '',
      createdAtMs,
      lastActiveAtMs,
      category: rawCategory,
      categoryMeta,
      categories: categoryIds,
      categoryMetas,
      workspaceCategories: wsCats,
      tags,
      repos,
      summary,
      linkedTasks,
      parentSessionId,
      parentTitle,
      isFork: Boolean(parentSessionId),
      isArchived: Boolean(pref.archived),
      isPinned: Boolean(pref.pinned),
      isMerged: Boolean(binding.mergeId),
      hasOrchestrator: Boolean(binding.orchestratorEnabled || binding.orchestratorId),
      forkCount,
      delegationCount: delegations.length,
      delegationStats: {
        total: delegations.length,
        running: delRunning,
        waiting: delWaiting,
        completed: delDone,
        failed: delFailed,
      },
      effectiveState,
      attentionReason,
      bubbledFrom,
      boardColumn,
      isAutoColumn,
      pref,
      session,
      searchText: searchParts.filter(Boolean).join(' ').toLowerCase(),
    });
  }

  // Sort: urgent attention -> running -> pinned -> most recently active
  threads.sort((a, b) => {
    const prio = t => {
      if (t.boardColumn === 'attention') return 4;
      if (t.boardColumn === 'running') return 3;
      if (t.isPinned) return 2;
      if (t.isArchived) return 0;
      return 1;
    };
    const pd = prio(b) - prio(a);
    if (pd !== 0) return pd;
    return (b.lastActiveAtMs || 0) - (a.lastActiveAtMs || 0);
  });

  return { categories, threads };
}

export function filterBoardThreads(threads, {
  query = '',
  workspace = '',
  category = '',
  repo = '',
  timeRange = 'all',
  showArchived = false,
  onlyActive = false,
  now = Date.now(),
} = {}) {
  const q = String(query || '').trim().toLowerCase();
  const minMs = timeRange === 'today'
    ? now - 24 * 3600 * 1000
    : timeRange === '7d'
      ? now - 7 * 24 * 3600 * 1000
      : timeRange === '30d'
        ? now - 30 * 24 * 3600 * 1000
        : 0;
  const normWs = workspaceCategoryKey(workspace);

  return (threads || []).filter(t => {
    if (!showArchived && t.isArchived) return false;
    if (onlyActive && t.boardColumn !== 'running' && t.boardColumn !== 'attention') return false;
    if (category) {
      const catList = Array.isArray(t.categories) ? t.categories : (t.category && t.category !== UNCATEGORIZED_ID ? [t.category] : []);
      if (category === UNCATEGORIZED_ID) {
        if (catList.length > 0) return false;
      } else if (!catList.includes(category)) {
        return false;
      }
    }
    if (repo) {
      const list = Array.isArray(t.repos) ? t.repos : [];
      if (repo === UNASSIGNED_REPO_ID) {
        if (list.length > 0) return false;
      } else if (!list.includes(repo)) {
        return false;
      }
    }
    if (normWs) {
      const tWs = t.workspaceKey ?? workspaceCategoryKey(t.cwd);
      if (tWs !== normWs) return false;
    }
    if (minMs > 0 && t.lastActiveAtMs > 0 && t.lastActiveAtMs < minMs && t.boardColumn !== 'running' && t.boardColumn !== 'attention') {
      return false;
    }
    if (q && !t.searchText.includes(q)) return false;
    return true;
  });
}

export function formatBoardMarkdown({ title = '对话与迭代汇总', threads = [], categories = DEFAULT_CATEGORIES, groupBy = 'category' } = {}) {
  const lines = [
    `# ${title}`,
    '',
    `> 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })} · 共 ${threads.length} 个对话`,
    '',
  ];
  const groups = groupBy === 'status'
    ? BOARD_STATUSES.map(s => ({ id: s.id, name: s.name, items: threads.filter(t => t.boardColumn === s.id) }))
    : groupBy === 'repo'
      ? (() => {
          const names = [...new Set(threads.flatMap(t => Array.isArray(t.repos) ? t.repos : []))].sort((a, b) => a.localeCompare(b));
          return [
            ...names.map(r => ({ id: r, name: r, items: threads.filter(t => (t.repos || []).includes(r)) })),
            { id: UNASSIGNED_REPO_ID, name: UNASSIGNED_REPO_LABEL, items: threads.filter(t => !(t.repos || []).length) },
          ];
        })()
      : [...categories, UNCATEGORIZED_META].map(c => ({
          id: c.id,
          name: c.name,
          items: threads.filter(t => {
            const catList = Array.isArray(t.categories) ? t.categories : (t.category && t.category !== UNCATEGORIZED_ID ? [t.category] : []);
            return c.id === UNCATEGORIZED_ID ? catList.length === 0 : catList.includes(c.id);
          }),
        }));

  for (const g of groups) {
    if (!g.items.length) continue;
    lines.push(`## ${g.name} (${g.items.length})`, '');
    for (const t of g.items) {
      const meta = [];
      if (t.workspaceName) meta.push(t.workspaceName);
      if (Array.isArray(t.repos) && t.repos.length) meta.push(`仓库:${t.repos.join('/')}`);
      if (t.parentTitle) meta.push(`分叉自 ${t.parentTitle}`);
      if (t.model) meta.push(t.model);
      if (t.forkCount > 0) meta.push(`${t.forkCount} 个子分叉`);
      if (t.delegationCount > 0) meta.push(`${t.delegationCount} 委派`);
      if (t.isArchived) meta.push('已归档');
      const statusName = BOARD_STATUS_MAP.get(t.boardColumn)?.name || t.boardColumn;
      const tagsText = t.tags.length ? ` ${t.tags.map(tag => `\`#${tag}\``).join(' ')}` : '';
      lines.push(`- **[${statusName}] ${t.title}**${meta.length ? ` — ${meta.join(' · ')}` : ''}${tagsText}`);
      if (t.summary) lines.push(`  - 备注：${t.summary}`);
    }
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}
