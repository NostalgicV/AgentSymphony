import * as React from 'react';
import {
  buildSwimlaneGraph,
  specialistGroupInfo,
  SWIM_CARD_WIDTH as W,
  SWIM_CARD_HEIGHT as H,
  SWIM_SAT_WIDTH,
  SWIM_SAT_HEIGHT,
  SWIM_SAT_GROUP_HEIGHT,
  SWIM_SAT_CHILD_HEIGHT,
  SWIM_SAT_INDENT,
} from '../core/conversation-graph.mjs';
import { isLiveSessionKey } from '../shared/session-id.mjs';
import { ENGINE_META } from '../shared/orchestrator-shared.mjs';
import { formatExactTokens } from '../shared/token-usage.mjs';
import { hexToRgba, UNCATEGORIZED_ID } from '../shared/board-shared.mjs';
import { useGraphCamera } from './graph-camera.mjs';

const h = React.createElement;

const GRAPH_PREFS_KEY = 'dev-epoch-graph-prefs-v1';

function readGraphPrefs() {
  try {
    const raw = localStorage.getItem(GRAPH_PREFS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function saveGraphPrefs(patch) {
  try {
    const next = { ...readGraphPrefs(), ...patch };
    localStorage.setItem(GRAPH_PREFS_KEY, JSON.stringify(next));
  } catch { /* ignore */ }
}

const MINIMAP_ROLE_COLORS = {
  root: '#6366f1',
  hub: '#4f46e5',
  merge: '#4338ca',
  fork: '#10b981',
  specialist: '#8b5cf6',
  'specialist-group': '#a78bfa',
  standalone: '#94a3b8',
};

const WS_PALETTE = [
  '#4f46e5', '#0d9488', '#d97706', '#db2777', '#2563eb', '#7c3aed', '#059669', '#ea580c',
];

function wsAccentColor(key) {
  let hash = 0;
  const s = String(key || '');
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) | 0;
  return WS_PALETTE[Math.abs(hash) % WS_PALETTE.length];
}

function fmtRelativeTime(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}天前`;
  return `${Math.floor(diffDay / 30)}个月前`;
}

function roleInfo(node) {
  if (node.reference || node.outside) return { label: '跨区来源', cls: 'ref' };
  if (node.role === 'merge') return { label: '合并汇聚', cls: 'merge' };
  if (node.role === 'specialist') {
    const cap = node.delegationMeta?.capability === 'write' ? '编码' : '只读';
    return { label: `委派 · ${cap}`, cls: 'specialist' };
  }
  if (node.role === 'fork') return { label: '分支', cls: 'fork' };
  if (node.role === 'hub') return { label: '中枢', cls: 'hub' };
  if (node.role === 'root') return { label: '起点', cls: 'root' };
  return { label: '独立', cls: 'standalone' };
}

function shortSpecialistTitle(node) {
  const raw = String(node?.title || '').trim();
  const cleaned = raw
    .replace(/^\[专精\]\s*/i, '')
    .replace(/\s*[·•—-]\s*在\s+(?:[A-Za-z]:\\|\/).+$/, '')
    .replace(/\s+在\s+(?:[A-Za-z]:\\|\/).+$/, '')
    .trim();
  if (cleaned) return cleaned;
  return node?.delegationMeta?.agentName || raw || '专精委派';
}

function shortGroupChildTitle(node) {
  const rawTitle = String(node?.title || '').trim();
  const stripped = rawTitle.replace(/^\[专精\]\s*[^·|—]+?\s*[·|—]\s*/, '').trim();
  const cleanStripped = stripped
    .replace(/^在\s+(?:[A-Za-z]:\\|\/).+$/, '')
    .trim();
  if (cleanStripped && cleanStripped !== rawTitle) return cleanStripped;
  const briefLine = String(node?.delegationMeta?.brief || '').replace(/\s+/g, ' ').trim();
  if (briefLine) return briefLine;
  return shortSpecialistTitle(node);
}

function edgeKindKey(edge) {
  if (edge.cycle) return 'cycle';
  if (edge.kind === 'merge') return 'merge';
  if (edge.kind === 'delegation') return 'delegation';
  return edge.mode === 'soft' ? 'soft' : 'native';
}

function baseName(p) {
  if (!p) return '未指定工作区';
  return String(p).replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || p;
}

export function ConversationGraph({
  data,
  visibleIds,
  focusId,
  focusOnly = false,
  onToggleFocusOnly,
  selectedId,
  onSelect,
  navigate,
  canvasReturn,
  returnTo,
  S,
  SessionState,
  tagStyle,
  onBind,
  onRename,
  onFork,
  onOpenSession,
  onNewChat,
  onMerge,
  onToggleLabel,
}) {
  const scopeKey = JSON.stringify(visibleIds);
  const [checkedIds, setCheckedIds] = React.useState([]);
  const [collapsedHubIds, setCollapsedHubIds] = React.useState([]);
  const [collapsedForkIds, setCollapsedForkIds] = React.useState([]);
  const [expandedDelGroups, setExpandedDelGroups] = React.useState([]);
  const [standaloneOpen, setStandaloneOpen] = React.useState(false);
  const [layoutMode, setLayoutMode] = React.useState(() => readGraphPrefs().layoutMode === 'tree' ? 'tree' : 'dag');
  const [compactBranches, setCompactBranches] = React.useState(() => readGraphPrefs().compactBranches !== false);
  const [wheelMode, setWheelMode] = React.useState(() => readGraphPrefs().wheelMode === 'zoom' ? 'zoom' : 'pan');
  const [minimapOpen, setMinimapOpen] = React.useState(() => readGraphPrefs().minimapOpen !== false);
  const [hoveredEdgeKey, setHoveredEdgeKey] = React.useState('');
  const minimapDragRef = React.useRef(null);
  const markerPrefix = React.useId().replaceAll(':', '_');

  const updatePref = (setter, key, value) => {
    setter(value);
    saveGraphPrefs({ [key]: value });
  };

  const graph = React.useMemo(
    () => buildSwimlaneGraph(data, {
      visibleIds,
      focusId: selectedId || focusId,
      focusOnly,
      collapsedHubIds,
      collapsedForkIds,
      expandedDelGroups,
      layoutMode,
      compactBranches,
    }),
    [data, scopeKey, selectedId, focusId, focusOnly, collapsedHubIds, collapsedForkIds, expandedDelGroups, layoutMode, compactBranches],
  );

  // Compute unified world layout placing each workspace DAG lane vertically on one shared zoomable canvas
  const world = React.useMemo(() => {
    const dagLanes = graph.swimlanes.filter(l => l.dagNodes.length > 0);
    const standaloneAll = graph.swimlanes.flatMap(l => l.standaloneNodes.map(n => ({ ...n, laneName: l.name, laneKey: l.key })));
    const showLaneHeaders = dagLanes.length > 1;
    let curY = 24;
    let maxW = 600;
    const placedLanes = [];
    const nodePos = new Map();
    for (const lane of dagLanes) {
      const headerH = showLaneHeaders ? 34 : 0;
      const offsetX = 24;
      const offsetY = curY + headerH;
      placedLanes.push({ ...lane, offsetX, offsetY, headerY: curY, showHeader: showLaneHeaders });
      for (const n of lane.dagNodes) {
        nodePos.set(n.id, {
          x: offsetX + n.x,
          y: offsetY + n.y,
          w: n.cardW || W,
          h: n.cardH || H,
          node: n,
        });
      }
      maxW = Math.max(maxW, offsetX * 2 + lane.dagWidth);
      curY = offsetY + lane.dagHeight + (dagLanes.length > 1 ? 44 : 24);
    }
    const width = Math.max(400, maxW);
    const height = Math.max(260, curY);
    return {
      placedLanes,
      standaloneAll,
      nodePos,
      dagNodeCount: nodePos.size,
      bounds: { x: 0, y: 0, width, height },
      width,
      height,
    };
  }, [graph.swimlanes]);

  const wsStorageKey = React.useMemo(() => {
    const laneIds = world.placedLanes.map(l => l.key).sort().join('|');
    return laneIds ? `dev-epoch-graph-cam:${laneIds}:${layoutMode}` : '';
  }, [world.placedLanes, layoutMode]);

  const { wrap, camera, fit, zoom, resetZoom, centerOn, setCameraDirect, handlers } = useGraphCamera({
    width: world.width,
    height: world.height,
    bounds: world.bounds,
    layoutKey: `${layoutMode}:${compactBranches ? 1 : 0}:${focusOnly ? 1 : 0}:${world.placedLanes.map(l => l.key).join('|')}`,
    storageKey: wsStorageKey,
    wheelMode,
    minScale: 0.12,
    maxScale: 2,
    padding: 40,
    autoFitOnGeometry: false,
  });

  const lod = camera.scale >= 0.75 ? 'detail' : (camera.scale >= 0.42 ? 'compact' : 'overview');

  const toggleHubCollapse = hubId => {
    setCollapsedHubIds(prev => (prev.includes(hubId) ? prev.filter(id => id !== hubId) : [...prev, hubId]));
  };

  const toggleForkCollapse = nodeId => {
    setCollapsedForkIds(prev => (prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId]));
  };

  const toggleDelGroup = groupKey => {
    setExpandedDelGroups(prev => (prev.includes(groupKey) ? prev.filter(k => k !== groupKey) : [...prev, groupKey]));
  };

  const allHubIds = React.useMemo(() => {
    const ids = [];
    for (const lane of graph.swimlanes) {
      for (const n of lane.dagNodes) {
        if (n.totalSatelliteCount > 0) ids.push(n.id);
      }
    }
    return ids;
  }, [graph.swimlanes]);

  const allForkParentIds = React.useMemo(() => {
    const ids = [];
    for (const lane of graph.swimlanes) {
      for (const n of lane.dagNodes) {
        if ((n.totalForkChildCount || 0) > 0) ids.push(n.id);
      }
    }
    return ids;
  }, [graph.swimlanes]);

  const allHubsCollapsed = allHubIds.length > 0 && allHubIds.every(id => collapsedHubIds.includes(id));
  const allForksCollapsed = allForkParentIds.length > 0 && allForkParentIds.every(id => collapsedForkIds.includes(id));

  const toggleAllHubs = () => {
    if (allHubsCollapsed) setCollapsedHubIds([]);
    else setCollapsedHubIds(allHubIds);
  };

  const toggleAllForks = () => {
    if (allForksCollapsed) setCollapsedForkIds([]);
    else setCollapsedForkIds(allForkParentIds);
  };

  // Drop checked IDs that no longer exist in current data
  React.useEffect(() => {
    setCheckedIds(prev => prev.filter(id => graph.allNodes.has(id)));
  }, [graph.allNodes]);

  const checkedSet = React.useMemo(() => new Set(checkedIds), [checkedIds]);
  const selectedNode = selectedId ? graph.allNodes.get(selectedId) || null : null;
  const activeLineage = React.useMemo(
    () => (selectedId ? graph.lineageSetOf(selectedId) : null),
    [graph, selectedId],
  );

  const openChat = node => {
    if (!node) return;
    if (onOpenSession && isLiveSessionKey(node.id) && !node.unavailable) {
      onOpenSession(node.id);
    } else {
      navigate({ kind: 'conversation', id: node.id, backTo: canvasReturn });
    }
  };

  const toggleCheck = (id, checked) => {
    setCheckedIds(prev => {
      if (checked) return prev.includes(id) ? prev : prev.length >= 10 ? prev : [...prev, id];
      return prev.filter(item => item !== id);
    });
  };

  const focusCameraOnNode = React.useCallback((id, targetScale = null) => {
    const pos = world.nodePos.get(id);
    if (!pos) return false;
    centerOn(pos.x + pos.w / 2, pos.y + pos.h / 2, targetScale ?? Math.max(camera.scale, 0.78), true);
    return true;
  }, [world.nodePos, centerOn, camera.scale]);

  const jumpToNode = id => {
    const target = graph.allNodes.get(id);
    if (!target) return;
    // Auto-reveal collapsed hub, specialist group, or fork subtree containing target
    const parentHubId = target.delegationMeta?.parentSessionId;
    if (parentHubId && collapsedHubIds.includes(parentHubId)) {
      setCollapsedHubIds(prev => prev.filter(hid => hid !== parentHubId));
    }
    if (parentHubId) {
      const { groupKey } = specialistGroupInfo(parentHubId, target);
      if (groupKey && !expandedDelGroups.includes(groupKey)) {
        setExpandedDelGroups(prev => (prev.includes(groupKey) ? prev : [...prev, groupKey]));
      }
    }
    if (collapsedForkIds.length > 0) {
      // Clear any collapsed ancestor containing target
      const ancestors = new Set();
      const q = [id];
      while (q.length) {
        const cur = q.shift();
        for (const e of graph.upstreamById.get(cur) || []) {
          if (!ancestors.has(e.source)) {
            ancestors.add(e.source);
            q.push(e.source);
          }
        }
      }
      setCollapsedForkIds(prev => prev.filter(fid => !ancestors.has(fid)));
    }
    onSelect(id);
    setTimeout(() => {
      focusCameraOnNode(id, Math.max(camera.scale, 0.8));
    }, 60);
  };

  const launchBatchMerge = () => {
    const liveChecked = checkedIds.filter(id => {
      const n = graph.allNodes.get(id);
      return n && isLiveSessionKey(n.id) && !n.unavailable;
    });
    if (liveChecked.length < 2) return;
    const firstNode = graph.allNodes.get(liveChecked[0]);
    onMerge?.({ project: firstNode?.workspace || '', initialIds: liveChecked });
  };

  const renderDagCard = node => {
    const rl = roleInfo(node);
    const isSelected = node.id === selectedId;
    const isDimmed = Boolean(activeLineage && !activeLineage.has(node.id));
    const isChecked = checkedSet.has(node.id);
    const isLive = isLiveSessionKey(node.id) && !node.unavailable;
    const canCheck = isLive && !node.isSpecialist;
    const relTime = fmtRelativeTime(node.updatedAt || node.createdAt);
    const upstream = graph.upstreamById.get(node.id) || [];
    const downstream = graph.downstreamById.get(node.id) || [];
    const forkChildCount = node.forkChildCount ?? downstream.filter(e => e.kind !== 'delegation').length;
    const delChildCount = node.delegationChildCount ?? downstream.filter(e => e.kind === 'delegation').length;
    const forkParentCount = node.forkParentCount ?? upstream.filter(e => e.kind !== 'delegation').length;
    const hasSatToggle = (node.totalSatelliteCount || 0) > 0;
    const hasForkToggle = (node.totalForkChildCount || 0) > 0 && !node.isSpecialist;
    const showSecondaryHubBadge = node.isHub && node.role !== 'hub' && !node.reference && !node.outside;
    const displayLabels = node.isSpecialist
      ? node.labels.filter(l => l !== '专精委派')
      : node.labels;

    const footParts = [];
    if (node.merged) footParts.push(`汇入 ${forkParentCount || node.sourceCount} 条来源`);
    else if (forkChildCount > 0) footParts.push(`${forkChildCount} 条分支`);
    else if (node.isSpecialist) footParts.push(node.delegationMeta?.capability === 'write' ? '编码执行' : '只读调研');
    else if (forkParentCount > 0 && !node.isHub) footParts.push('末端分支');
    if (delChildCount > 0 && !hasSatToggle) footParts.push(`${delChildCount} 项委派`);
    const footText = footParts.join(' · ') || (node.isHub ? '' : '独立会话');

    // Body: title + attribution pills + model & context % telemetry
    const eMeta = ENGINE_META[node.engine || node.provider] || ENGINE_META.agy;
    const ctx = node.contextMetrics;
    const modelLabel = node.model || eMeta.short;
    const specCap = node.delegationMeta?.capability === 'write' ? 'write' : 'readonly';
    return h('article', {
      key: node.id,
      className: `st-swim-card ${node.isHub ? 'is-hub' : ''} ${node.isSpecialist ? `is-specialist is-${specCap}` : ''} ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''} ${node.reference ? 'reference' : ''}`,
      'data-graph-card': '1',
      'data-graph-node': node.id,
      'data-node-role': node.role,
      'data-selected': isSelected ? 'true' : undefined,
      'data-dimmed': isDimmed ? 'true' : undefined,
      style: { left: node.x, top: node.y, width: W, height: H },
      onClick: e => { e.stopPropagation(); onSelect(node.id); },
      onDoubleClick: e => { e.stopPropagation(); openChat(node); },
    },
    // Top Row: checkbox + live status + role + relative time
    h('div', { className: 'st-swim-card-top' },
      h('div', { className: 'st-swim-card-top-l' },
        canCheck ? h('input', {
          type: 'checkbox',
          className: 'st-swim-check',
          'aria-label': `勾选 ${node.title}`,
          checked: isChecked,
          onClick: e => e.stopPropagation(),
          onChange: e => toggleCheck(node.id, e.target.checked),
        }) : null,
        h(SessionState, { id: node.id, withText: true, fallbackState: node.session?.state })),
      h('div', { className: 'st-swim-card-top-r' },
        showSecondaryHubBadge ? h('span', { className: 'st-role-pill st-role-hub' }, '中枢') : null,
        h('span', { className: `st-role-pill st-role-${rl.cls}` }, rl.label),
        relTime ? h('span', { className: 'st-swim-time' }, relTime) : null)),
    // Body: title + attribution pills
    h('div', { className: 'st-swim-card-body' },
      h('div', { className: 'st-swim-card-title', title: node.title }, node.isSpecialist ? shortSpecialistTitle(node) : node.title),
      h('div', { className: 'st-swim-card-chips' },
        node.category && node.category !== UNCATEGORIZED_ID && node.categoryMeta
          ? h('span', {
              className: 'wb-chip st-cat-chip',
              style: {
                background: hexToRgba(node.categoryMeta.color, 0.12),
                color: node.categoryMeta.color,
                borderColor: hexToRgba(node.categoryMeta.color, 0.3),
              },
            }, node.categoryMeta.name)
          : null,
        ...displayLabels.slice(0, 2).map(label => h('span', { key: label, style: tagStyle(label) }, label)),
        (!node.category || node.category === UNCATEGORIZED_ID) && !displayLabels.length
          ? h('span', { className: 'st-swim-unbound' }, node.reference ? baseName(node.workspace) : '未分类')
          : null)),
    // Telemetry row: model name + context occupancy mini-bar & %
    h('div', { className: 'st-card-telemetry', 'data-card-telemetry': node.id },
      h('span', { className: 'st-card-model', title: `模型：${modelLabel}` },
        h('span', { className: `wb-tok-dot ${eMeta.badgeCls}` }),
        h('span', { className: 'st-card-model-txt' }, modelLabel)),
      ctx ? h('div', {
        className: `st-card-ctx level-${ctx.level}`,
        title: ctx.hasUsed
          ? `上下文占用：${formatExactTokens(ctx.used)} / ${formatExactTokens(ctx.size)} (${ctx.pctLabel})`
          : `上下文上限：${ctx.sizeLabel}（暂无占用记录）`,
      },
      h('div', { className: 'st-card-ctx-bar' },
        h('div', { className: 'st-card-ctx-fill', style: { width: `${Math.min(100, ctx.pct)}%` } })),
      h('span', { className: 'st-card-ctx-pct' }, ctx.hasUsed ? `${ctx.pctLabel} · ${ctx.usedLabel}` : `0%`)) : null),
    // Footer: lineage hint / satellite collapse toggle + hover quick actions
    h('div', { className: 'st-swim-card-foot' },
      h('div', { className: 'st-swim-foot-left' },
        hasForkToggle ? h('button', {
          type: 'button',
          className: `st-hub-sat-toggle st-fork-collapse-btn ${node.forkCollapsed ? 'collapsed' : ''}`,
          'data-fork-collapse-btn': node.id,
          title: node.forkCollapsed ? `展开该节点下收起的分叉分支` : `收起该节点下的分叉子树`,
          onClick: e => { e.stopPropagation(); toggleForkCollapse(node.id); },
        }, `${node.forkCollapsed ? '▸' : '▾'} ${node.totalForkChildCount} 分支`) : null,
        hasSatToggle ? h('button', {
          type: 'button',
          className: `st-hub-sat-toggle ${node.satelliteCollapsed ? 'collapsed' : ''}`,
          'data-hub-collapse-btn': node.id,
          title: node.satelliteCollapsed ? '展开该中枢的专精委派列表' : '收起该中枢的专精委派列表',
          onClick: e => { e.stopPropagation(); toggleHubCollapse(node.id); },
        }, `${node.satelliteCollapsed ? '▸' : '▾'} ${node.totalSatelliteCount} 委派`) : null,
        footText && !hasForkToggle ? h('span', { className: 'st-swim-foot-meta' }, footText) : null),
      h('div', { className: 'st-swim-card-actions', onClick: e => e.stopPropagation() },
        isLive && onFork ? h('button', {
          type: 'button',
          className: 'wb-link-btn',
          'data-graph-fork-btn': node.id,
          title: '从该会话最新轮次创建分叉',
          onClick: () => onFork(node),
        }, '分叉') : null,
        h('button', {
          type: 'button',
          className: 'wb-link-btn',
          onClick: () => onBind(node.session || { id: node.id, title: node.title, cwd: node.cwd }),
        }, '绑定'),
        h('button', {
          type: 'button',
          className: 'wb-link-btn st-swim-open-btn',
          onClick: () => openChat(node),
        }, '打开 →'))));
  };

  const renderSatelliteGroupCard = group => {
    const isDimmed = Boolean(activeLineage && !activeLineage.has(group.hubId) && !group.memberIds.some(mid => activeLineage.has(mid)));
    const cap = group.capability === 'write' ? 'write' : 'readonly';
    const capLabel = cap === 'write' ? '编码' : '只读';
    const relTime = fmtRelativeTime(group.updatedAt || group.createdAt);
    const eMeta = ENGINE_META[group.engine || group.provider] || ENGINE_META.agy;
    const modelLabel = group.model || eMeta.short;
    const satW = group.cardW || SWIM_SAT_WIDTH;
    const satH = group.cardH || SWIM_SAT_GROUP_HEIGHT;

    return h('article', {
      key: group.id,
      className: `st-sat-group-card is-${cap} ${group.expanded ? 'expanded' : ''} ${isDimmed ? 'dimmed' : ''}`,
      'data-graph-card': '1',
      'data-sat-group-card': group.groupKey,
      'data-sat-group-expanded': group.expanded ? 'true' : 'false',
      style: { left: group.x, top: group.y, width: satW, height: satH },
      title: `${group.label}（${group.count} 个会话${group.totalRuns > group.count ? ` · 共 ${group.totalRuns} 次委派` : ''}，点击${group.expanded ? '收起' : '展开'}）`,
      onClick: e => { e.stopPropagation(); toggleDelGroup(group.groupKey); },
    },
    h('div', { className: 'st-sat-top' },
      h('div', { className: 'st-sat-top-l' },
        h('span', { className: `st-sat-group-chevron ${group.expanded ? 'open' : ''}`, 'aria-hidden': true }, group.expanded ? '▾' : '▸'),
        group.anyWaiting
          ? h('span', { className: 'wb-session-dot warn' })
          : group.anyRunning
            ? h('span', { className: 'wb-session-dot running' })
            : group.anyError
              ? h('span', { className: 'wb-session-dot err' })
              : null,
        h('span', { className: 'st-sat-title' }, group.label)),
      h('div', { className: 'st-sat-top-r' },
        h('span', { className: 'st-sat-group-cnt' }, String(group.count)),
        h('span', { className: `st-sat-cap is-${cap}` }, capLabel))),
    h('div', { className: 'st-sat-foot' },
      h('div', { className: 'st-sat-telemetry' },
        h('span', { className: 'st-card-model', title: `模型：${modelLabel}` },
          h('span', { className: `wb-tok-dot ${eMeta.badgeCls}` }),
          h('span', { className: 'st-card-model-txt' }, modelLabel)),
        group.totalRuns > group.count
          ? h('span', { className: 'st-sat-group-runs' }, `共 ${group.totalRuns} 次`)
          : null),
      h('div', { className: 'st-sat-right' },
        relTime ? h('span', { className: 'st-swim-time' }, relTime) : null)));
  };

  const renderSatelliteCard = node => {
    const isSelected = node.id === selectedId;
    const isDimmed = Boolean(activeLineage && !activeLineage.has(node.id));
    const relTime = fmtRelativeTime(node.updatedAt || node.createdAt);
    const meta = node.delegationMeta || {};
    const cap = meta.capability === 'write' ? 'write' : 'readonly';
    const capLabel = cap === 'write' ? '编码' : '只读';
    const runCount = meta.runCount || 1;
    const isGroupChild = Boolean(node.isSatelliteGroupChild);
    const displayTitle = isGroupChild ? shortGroupChildTitle(node) : shortSpecialistTitle(node);
    const eMeta = ENGINE_META[node.engine || node.provider] || ENGINE_META.agy;
    const ctx = node.contextMetrics;
    const modelLabel = node.model || eMeta.short;
    const satW = node.cardW || SWIM_SAT_WIDTH;
    const satH = node.cardH || (isGroupChild ? SWIM_SAT_CHILD_HEIGHT : SWIM_SAT_HEIGHT);

    return h('article', {
      key: node.id,
      className: `st-sat-card is-${cap} ${isGroupChild ? 'is-group-child' : ''} ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''}`,
      'data-graph-card': '1',
      'data-graph-node': node.id,
      'data-satellite-card': '1',
      'data-node-role': 'specialist',
      'data-capability': cap,
      'data-selected': isSelected ? 'true' : undefined,
      'data-dimmed': isDimmed ? 'true' : undefined,
      style: { left: node.x, top: node.y, width: satW, height: satH },
      onClick: e => { e.stopPropagation(); onSelect(node.id); },
      onDoubleClick: e => { e.stopPropagation(); openChat(node); },
    },
    // Top Row: status dot + clean title + capability pill (+ runCount) + time
    h('div', { className: 'st-sat-top' },
      h('div', { className: 'st-sat-top-l' },
        h(SessionState, { id: node.id, withText: false, fallbackState: node.session?.state }),
        h('span', { className: 'st-sat-title', title: meta.brief ? `${node.title}\n${meta.brief}` : node.title }, displayTitle)),
      h('div', { className: 'st-sat-top-r' },
        runCount > 1 ? h('span', { className: 'st-sat-runs', title: `复用会话累计委派 ${runCount} 次` }, `×${runCount}`) : null,
        !isGroupChild ? h('span', { className: `st-sat-cap is-${cap}` }, capLabel) : null)),
    // Bottom Row: model + context mini-bar (or hover actions)
    h('div', { className: 'st-sat-foot' },
      h('div', { className: 'st-sat-telemetry', 'data-card-telemetry': node.id },
        h('span', { className: 'st-card-model', title: `模型：${modelLabel}` },
          h('span', { className: `wb-tok-dot ${eMeta.badgeCls}` }),
          h('span', { className: 'st-card-model-txt' }, modelLabel)),
        ctx ? h('div', {
          className: `st-card-ctx level-${ctx.level}`,
          title: ctx.hasUsed
            ? `上下文占用：${formatExactTokens(ctx.used)} / ${formatExactTokens(ctx.size)} (${ctx.pctLabel})`
            : `上下文上限：${ctx.sizeLabel}`,
        },
        h('div', { className: 'st-card-ctx-bar st-sat-ctx-bar' },
          h('div', { className: 'st-card-ctx-fill', style: { width: `${Math.min(100, ctx.pct)}%` } })),
        h('span', { className: 'st-card-ctx-pct' }, ctx.hasUsed ? ctx.pctLabel : '0%')) : null),
      h('div', { className: 'st-sat-right' },
        relTime ? h('span', { className: 'st-swim-time st-sat-time' }, relTime) : null,
        h('div', { className: 'st-sat-actions', onClick: e => e.stopPropagation() },
          h('button', {
            type: 'button',
            className: 'wb-link-btn st-swim-open-btn',
            onClick: () => openChat(node),
          }, '打开 →')))));
  };

  const renderStandaloneCard = node => {
    const isSelected = node.id === selectedId;
    const isDimmed = Boolean(activeLineage && !activeLineage.has(node.id));
    const isChecked = checkedSet.has(node.id);
    const canCheck = isLiveSessionKey(node.id) && !node.unavailable;
    const relTime = fmtRelativeTime(node.updatedAt || node.createdAt);
    const eMeta = ENGINE_META[node.engine || node.provider] || ENGINE_META.agy;
    const ctx = node.contextMetrics;
    const modelLabel = node.model || eMeta.short;

    return h('div', {
      key: node.id,
      className: `st-standalone-card ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''}`,
      'data-graph-card': '1',
      'data-graph-node': node.id,
      'data-selected': isSelected ? 'true' : undefined,
      onClick: e => { e.stopPropagation(); onSelect(node.id); },
      onDoubleClick: e => { e.stopPropagation(); openChat(node); },
    },
    h('div', { className: 'st-standalone-main' },
      canCheck ? h('input', {
        type: 'checkbox',
        className: 'st-swim-check',
        'aria-label': `勾选 ${node.title}`,
        checked: isChecked,
        onClick: e => e.stopPropagation(),
        onChange: e => toggleCheck(node.id, e.target.checked),
      }) : null,
      h(SessionState, { id: node.id, withText: false, fallbackState: node.session?.state }),
      h('div', { className: 'st-standalone-info' },
        h('div', { className: 'st-standalone-title', title: node.title }, node.title),
        h('div', { className: 'st-standalone-meta' },
          node.category && node.category !== UNCATEGORIZED_ID && node.categoryMeta
            ? h('span', {
                className: 'wb-chip st-cat-chip',
                style: {
                  background: hexToRgba(node.categoryMeta.color, 0.12),
                  color: node.categoryMeta.color,
                  borderColor: hexToRgba(node.categoryMeta.color, 0.3),
                },
              }, node.categoryMeta.name)
            : h('span', { className: 'st-swim-unbound' }, '未分类'),
          ...node.labels.slice(0, 2).map(label => h('span', { key: label, style: tagStyle(label) }, label))),
        h('div', { className: 'st-standalone-telemetry' },
          h('span', { className: 'st-card-model', title: `模型：${modelLabel}` },
            h('span', { className: `wb-tok-dot ${eMeta.badgeCls}` }),
            h('span', { className: 'st-card-model-txt' }, modelLabel)),
          ctx ? h('div', {
            className: `st-card-ctx level-${ctx.level}`,
            title: ctx.hasUsed
              ? `上下文占用：${formatExactTokens(ctx.used)} / ${formatExactTokens(ctx.size)} (${ctx.pctLabel})`
              : `上下文上限：${ctx.sizeLabel}`,
          },
          h('div', { className: 'st-card-ctx-bar' },
            h('div', { className: 'st-card-ctx-fill', style: { width: `${Math.min(100, ctx.pct)}%` } })),
          h('span', { className: 'st-card-ctx-pct' }, ctx.hasUsed ? `${ctx.pctLabel} · ${ctx.usedLabel}` : '0%')) : null))),
    h('div', { className: 'st-standalone-right', onClick: e => e.stopPropagation() },
      h('div', { className: 'st-swim-card-actions' },
        canCheck && onFork ? h('button', {
          type: 'button',
          className: 'wb-link-btn',
          'data-graph-fork-btn': node.id,
          title: '从该会话最新轮次创建分叉',
          onClick: () => onFork(node),
        }, '分叉') : null,
        h('button', {
          type: 'button',
          className: 'wb-link-btn',
          onClick: () => onBind(node.session || { id: node.id, title: node.title, cwd: node.cwd }),
        }, '绑定'),
        h('button', {
          type: 'button',
          className: 'wb-link-btn st-swim-open-btn',
          onClick: () => openChat(node),
        }, '打开 →')),
      relTime ? h('span', { className: 'st-swim-time' }, relTime) : null));
  };

  const renderWorldLane = lane => {
    const byId = new Map(lane.dagNodes.map(n => [n.id, n]));
    const isTree = layoutMode === 'tree';
    const edgeHighlight = edge => {
      if (hoveredEdgeKey === `${lane.key}|${edge.kind}|${edge.source}|${edge.target}`) return true;
      if (!activeLineage) return true;
      if (edge.isGroupEdge) {
        const grp = byId.get(edge.target);
        return activeLineage.has(edge.source) || Boolean(grp?.memberIds?.some(mid => activeLineage.has(mid)));
      }
      if (edge.isGroupChildEdge) {
        return activeLineage.has(edge.target);
      }
      return activeLineage.has(edge.source) && activeLineage.has(edge.target);
    };
    const laneMarker = `${markerPrefix}_${lane.key.replace(/[^a-zA-Z0-9]/g, '_')}`;

    return h(React.Fragment, { key: lane.key },
      lane.showHeader ? h('div', {
        className: 'st-ws-world-label',
        style: { left: lane.offsetX, top: lane.headerY },
      },
      h('span', { className: 'st-swim-ws-dot', style: { background: wsAccentColor(lane.key) } }),
      h('strong', null, lane.name),
      h('span', { className: 'st-swim-ws-stat' }, `${lane.dagNodes.length} 脉络节点`)) : null,
      h('div', {
        className: 'st-swim-dag-plane',
        'data-workspace-canvas': lane.path || lane.name,
        style: {
          position: 'absolute',
          left: lane.offsetX,
          top: lane.offsetY,
          width: lane.dagWidth,
          height: lane.dagHeight,
        },
      },
      h('svg', {
        width: lane.dagWidth,
        height: lane.dagHeight,
        className: 'st-swim-svg',
        role: 'img',
        'aria-label': `${lane.name} 分叉、合并与专精委派关系`,
      },
      h('defs', null,
        h('marker', { id: `${laneMarker}-merge`, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 6.5, markerHeight: 6.5, orient: 'auto' },
          h('path', { d: 'M0 1 L9 5 L0 9 Z', fill: 'var(--st-accent)' })),
        h('marker', { id: `${laneMarker}-native`, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 6.5, markerHeight: 6.5, orient: 'auto' },
          h('path', { d: 'M0 1 L9 5 L0 9 Z', fill: 'var(--st-ink-3)' })),
        h('marker', { id: `${laneMarker}-soft`, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 6.5, markerHeight: 6.5, orient: 'auto' },
          h('path', { d: 'M0 1 L9 5 L0 9 Z', fill: 'var(--st-warn)' })),
        h('marker', { id: `${laneMarker}-delegation`, viewBox: '0 0 10 10', refX: 6.5, refY: 5, markerWidth: 5.5, markerHeight: 5.5, orient: 'auto' },
          h('circle', { cx: 5, cy: 5, r: 3, fill: 'var(--st-del)' })),
        h('marker', { id: `${laneMarker}-cycle`, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 6.5, markerHeight: 6.5, orient: 'auto' },
          h('path', { d: 'M0 1 L9 5 L0 9 Z', fill: 'var(--st-bad)' }))),
      lane.dagEdges.map(edge => {
        const src = byId.get(edge.source);
        const dst = byId.get(edge.target);
        if (!src || !dst) return null;
        const ek = `${lane.key}|${edge.kind}|${edge.source}|${edge.target}`;
        const active = edgeHighlight(edge);
        const kindKey = edgeKindKey(edge);
        const stroke = edge.cycle
          ? 'var(--st-bad)'
          : edge.kind === 'merge'
            ? 'var(--st-accent)'
            : edge.kind === 'delegation'
              ? 'var(--st-del)'
              : edge.mode === 'soft'
                ? 'var(--st-warn)'
                : 'var(--st-ink-3)';

        if (edge.isGroupChildEdge) {
          const stemX = src.x + 10;
          const startY = src.y + (src.cardH || SWIM_SAT_GROUP_HEIGHT);
          const satH = dst.cardH || SWIM_SAT_CHILD_HEIGHT;
          const endX = dst.x - 2;
          const endY = dst.y + satH / 2;
          const r = 6;
          const d = `M ${stemX} ${startY} V ${endY - r} Q ${stemX} ${endY} ${stemX + r} ${endY} H ${endX}`;
          return h('path', {
            key: `${edge.kind}|${edge.source}|${edge.target}`,
            className: 'st-swim-edge-path st-sat-child-edge-path',
            'data-graph-edge': edge.kind,
            'data-sat-group-child-edge': '1',
            'data-source': edge.source,
            'data-target': edge.target,
            d,
            fill: 'none',
            stroke,
            strokeWidth: active ? 1.4 : 1.1,
            strokeOpacity: active ? 0.68 : 0.16,
            markerEnd: `url(#${laneMarker}-delegation)`,
          }, h('title', null, `${edge.label}：${dst.title}`));
        }

        if (edge.isSatelliteEdge) {
          const stemX = src.x + 14;
          const startY = src.y + H;
          const satH = dst.cardH || SWIM_SAT_HEIGHT;
          const endX = dst.x - 3;
          const endY = dst.y + satH / 2;
          const r = 8;
          const d = `M ${stemX} ${startY} V ${endY - r} Q ${stemX} ${endY} ${stemX + r} ${endY} H ${endX}`;
          return h('path', {
            key: `${edge.kind}|${edge.source}|${edge.target}`,
            className: 'st-swim-edge-path st-sat-edge-path',
            'data-graph-edge': edge.kind,
            'data-satellite-edge': '1',
            'data-source': edge.source,
            'data-target': edge.target,
            d,
            fill: 'none',
            stroke,
            strokeWidth: active ? 1.75 : 1.25,
            strokeOpacity: active ? 0.85 : 0.16,
            strokeDasharray: '3 3',
            markerEnd: `url(#${laneMarker}-delegation)`,
          }, h('title', null, `${edge.label}：${src.title} → ${dst.title}`));
        }

        let d = '';
        if (isTree) {
          const sx = src.x + W / 2;
          const sy = src.y + H;
          const tx = dst.x + (dst.cardW || W) / 2;
          const ty = dst.y - 4;
          if (edge.routeX !== undefined) {
            const rx = edge.routeX;
            const lsy = src.y + H * 0.5;
            const lty = dst.y + (dst.cardH || H) * 0.5;
            d = `M ${src.x} ${lsy} H ${rx + 10} Q ${rx} ${lsy} ${rx} ${lsy + (lty >= lsy ? 10 : -10)} V ${lty - (lty >= lsy ? 10 : -10)} Q ${rx} ${lty} ${rx + 10} ${lty} H ${dst.x - 4}`;
          } else if (edge.compactRoute?.kind === 'tree-row2') {
            const { gutterX, topGutterY, midRowY } = edge.compactRoute;
            const r = 10;
            const dirX = tx >= gutterX ? 1 : -1;
            const cy = (sy + topGutterY) / 2;
            d = `M ${sx} ${sy} C ${sx} ${cy}, ${gutterX} ${cy}, ${gutterX} ${topGutterY} V ${midRowY - r} Q ${gutterX} ${midRowY} ${gutterX + dirX * r} ${midRowY} H ${tx - dirX * r} Q ${tx} ${midRowY} ${tx} ${midRowY + r} V ${ty}`;
          } else {
            const my = (sy + ty) / 2;
            d = `M ${sx} ${sy} C ${sx} ${my}, ${tx} ${my}, ${tx} ${ty}`;
          }
        } else {
          const x1 = src.x + W;
          const y1 = src.y + H / 2;
          const x2 = dst.x - 4;
          const y2 = dst.y + (dst.cardH || H) / 2;
          const mx = (x1 + x2) / 2;
          const sx = src.x + W * 0.42;
          const tx = dst.x + (dst.cardW || W) * 0.58;
          const laneY = edge.routeY;
          if (laneY !== undefined) {
            d = `M ${sx} ${src.y} V ${laneY + 10} Q ${sx} ${laneY} ${sx + (tx >= sx ? 10 : -10)} ${laneY} H ${tx - (tx >= sx ? 10 : -10)} Q ${tx} ${laneY} ${tx} ${laneY + 10} V ${dst.y - 4}`;
          } else if (edge.compactRoute?.kind === 'dag-col2') {
            // Route through the empty horizontal gutter between rows & mid-column gap so lines never pass under left-col cards
            const { trunkX, gutterY, midColX } = edge.compactRoute;
            const r = 10;
            const cx = (x1 + trunkX) / 2;
            const dirY = y2 >= gutterY ? 1 : -1;
            d = `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${gutterY}, ${trunkX} ${gutterY} H ${midColX - r} Q ${midColX} ${gutterY} ${midColX} ${gutterY + dirY * r} V ${y2 - dirY * r} Q ${midColX} ${y2} ${midColX + r} ${y2} H ${x2}`;
          } else {
            d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
          }
        }
        return h('path', {
          key: `${edge.kind}|${edge.source}|${edge.target}`,
          className: 'st-swim-edge-path',
          'data-graph-edge': edge.kind,
          'data-source': edge.source,
          'data-target': edge.target,
          d,
          fill: 'none',
          stroke,
          strokeWidth: active ? (edge.kind === 'merge' ? 2.5 : 2) : 1.5,
          strokeOpacity: active ? 0.92 : 0.14,
          strokeDasharray: edge.cycle ? '6 4' : edge.kind === 'delegation' ? '3 3' : edge.kind === 'fork' ? '5 4' : undefined,
          markerEnd: `url(#${laneMarker}-${kindKey})`,
          style: { pointerEvents: 'stroke', cursor: 'pointer' },
          onMouseEnter: () => setHoveredEdgeKey(ek),
          onMouseLeave: () => setHoveredEdgeKey(''),
        }, h('title', null, `${edge.label}：${src.title} → ${dst.title}`));
      })),
      // Satellite Rail Group Headers
      lane.dagNodes
        .filter(n => !n.isSatelliteGroup && n.satelliteIds && n.satelliteIds.length > 0 && !n.satelliteCollapsed)
        .map(hub => {
          const active = !activeLineage || activeLineage.has(hub.id);
          const totalSes = hub.totalSatelliteCount || hub.satelliteIds.length;
          const totalGrp = hub.totalSatelliteGroupCount || totalSes;
          const labelText = totalGrp < totalSes ? `专精委派 · ${totalSes}（${totalGrp} 个专精）` : `专精委派 · ${totalSes}`;
          return h('div', {
            key: `sat-head|${hub.id}`,
            className: `st-sat-rail-label ${active ? '' : 'dimmed'}`,
            style: { left: hub.x + SWIM_SAT_INDENT, top: hub.y + H + 7 },
          }, labelText);
        }),
      // Anti-overlapping Semantic Edge Pills
      lane.dagEdges.filter(edge => !edge.isSatelliteEdge).map(edge => {
        const src = byId.get(edge.source);
        const dst = byId.get(edge.target);
        if (!src || !dst) return null;
        const ek = `${lane.key}|${edge.kind}|${edge.source}|${edge.target}`;
        const active = edgeHighlight(edge);
        const isHovered = hoveredEdgeKey === ek;
        const pillX = edge.pillX ?? (edge.routeY === undefined
          ? (src.x + W + dst.x - 4) / 2
          : (src.x + W * 0.42 + dst.x + (dst.cardW || W) * 0.58) / 2);
        const pillY = edge.pillY ?? (edge.routeY === undefined
          ? (src.y + H / 2 + dst.y + (dst.cardH || H) / 2) / 2
          : edge.routeY);
        const kindCls = edgeKindKey(edge);
        const showFull = lod === 'detail' || isHovered || (activeLineage && active);
        return h('div', {
          key: `pill|${edge.kind}|${edge.source}|${edge.target}`,
          className: `st-edge-pill st-edge-pill-${kindCls} ${active ? '' : 'dimmed'} ${isHovered ? 'hovered' : ''}`,
          style: { left: pillX, top: pillY },
          title: `${edge.label}：${edge.detail || ''}`,
          onMouseEnter: () => setHoveredEdgeKey(ek),
          onMouseLeave: () => setHoveredEdgeKey(''),
        }, showFull ? edge.label : (edge.shortLabel || edge.label));
      }),
      // Node Cards
      lane.dagNodes.map(n => (
        n.isSatelliteGroup
          ? renderSatelliteGroupCard(n)
          : n.isSatellite
            ? renderSatelliteCard(n)
            : renderDagCard(n)
      ))));
  };

  const renderMinimap = () => {
    if (!minimapOpen || world.dagNodeCount < 2) return null;
    const mapW = 188;
    const mapH = 116;
    const pad = 8;
    const b = world.bounds;
    const sx = (mapW - pad * 2) / Math.max(1, b.width);
    const sy = (mapH - pad * 2) / Math.max(1, b.height);
    const scale = Math.min(sx, sy);
    const ox = (mapW - b.width * scale) / 2 - b.x * scale;
    const oy = (mapH - b.height * scale) / 2 - b.y * scale;
    const vpRect = wrap.current?.getBoundingClientRect();
    const vx = vpRect ? (-camera.x / camera.scale) * scale + ox : ox;
    const vy = vpRect ? (-camera.y / camera.scale) * scale + oy : oy;
    const vw = vpRect ? (vpRect.width / camera.scale) * scale : mapW;
    const vh = vpRect ? (vpRect.height / camera.scale) * scale : mapH;

    const jumpFromClient = (clientX, clientY, targetEl) => {
      const r = targetEl.getBoundingClientRect();
      const mx = clientX - r.left;
      const my = clientY - r.top;
      const worldX = (mx - ox) / scale;
      const worldY = (my - oy) / scale;
      const vp = wrap.current?.getBoundingClientRect();
      if (!vp) return;
      setCameraDirect(old => ({
        ...old,
        x: vp.width / 2 - worldX * old.scale,
        y: vp.height / 2 - worldY * old.scale,
      }));
    };

    return h('div', {
      className: 'st-graph-minimap',
      'data-graph-ui': '1',
      'data-graph-minimap': '1',
      title: '点击或拖动以快速跳转视角',
      onPointerDown: e => {
        e.stopPropagation();
        minimapDragRef.current = e.pointerId;
        e.currentTarget.setPointerCapture(e.pointerId);
        jumpFromClient(e.clientX, e.clientY, e.currentTarget);
      },
      onPointerMove: e => {
        if (minimapDragRef.current !== e.pointerId) return;
        jumpFromClient(e.clientX, e.clientY, e.currentTarget);
      },
      onPointerUp: e => {
        if (minimapDragRef.current === e.pointerId) minimapDragRef.current = null;
      },
      onPointerCancel: () => { minimapDragRef.current = null; },
    },
    h('svg', { width: mapW, height: mapH, viewBox: `0 0 ${mapW} ${mapH}` },
      [...world.nodePos.values()].map(p => {
        const isSel = p.node.id === selectedId;
        const inLin = !activeLineage || activeLineage.has(p.node.id);
        const fill = isSel ? 'var(--st-accent)' : (MINIMAP_ROLE_COLORS[p.node.role] || '#94a3b8');
        return h('rect', {
          key: p.node.id,
          x: ox + p.x * scale,
          y: oy + p.y * scale,
          width: Math.max(4, p.w * scale),
          height: Math.max(3, p.h * scale),
          rx: 1.5,
          fill,
          opacity: isSel ? 1 : (inLin ? 0.8 : 0.25),
        });
      }),
      h('rect', {
        className: 'st-graph-minimap-vp',
        x: vx,
        y: vy,
        width: Math.max(8, vw),
        height: Math.max(6, vh),
        rx: 2,
      })));
  };

  const renderInspector = () => {
    if (!selectedNode) return null;
    const rl = roleInfo(selectedNode);
    const upstreamEdges = graph.upstreamById.get(selectedNode.id) || [];
    const downstreamEdges = graph.downstreamById.get(selectedNode.id) || [];
    const downstreamBranches = downstreamEdges.filter(e => e.kind !== 'delegation');
    const downstreamDelegations = downstreamEdges.filter(e => e.kind === 'delegation');
    const relTime = fmtRelativeTime(selectedNode.updatedAt || selectedNode.createdAt);
    const canOpenChat = isLiveSessionKey(selectedNode.id) && !selectedNode.unavailable;

    return h('aside', {
      className: 'st-lineage-drawer',
      'data-lineage-inspector': '1',
      'aria-label': '会话来龙去脉详情',
    },
    // Inspector Header
    h('div', { className: 'st-inspector-head' },
      h('div', { className: 'st-inspector-meta-row' },
        h('div', { className: 'st-inspector-badges' },
          h('span', { className: `st-role-pill st-role-${rl.cls}` }, `来龙去脉 · ${rl.label}`),
          h(SessionState, { id: selectedNode.id, withText: true, fallbackState: selectedNode.session?.state })),
        h('div', { className: 'st-inspector-head-r' },
          relTime ? h('span', { className: 'st-swim-time' }, relTime) : null,
          h('button', {
            type: 'button',
            className: 'wb-icon-btn',
            title: '关闭来龙去脉面板',
            'aria-label': '关闭来龙去脉面板',
            onClick: () => {
              if (focusOnly) onToggleFocusOnly?.(false);
              onSelect(null);
            },
          }, '×'))),
      h('h3', { className: 'st-inspector-title', title: selectedNode.title }, selectedNode.title),
      selectedNode.note ? h('p', { className: 'st-inspector-note' }, selectedNode.note) : null,
      h('div', { className: 'st-inspector-actions' },
        canOpenChat ? h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          onClick: () => openChat(selectedNode),
        }, '进入对话 →') : null,
        canOpenChat && onFork ? h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm',
          'data-inspector-fork-btn': selectedNode.id,
          onClick: () => onFork(selectedNode),
        }, '⑂ 分叉') : null,
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm',
          onClick: () => onBind(selectedNode.session || { id: selectedNode.id, title: selectedNode.title, cwd: selectedNode.cwd }),
        }, '编辑归属'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm',
          onClick: () => onRename({ id: selectedNode.id, title: selectedNode.title }),
        }, '重命名'),
        selectedNode.workspace ? h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm',
          onClick: () => navigate({
            kind: 'board',
            mode: 'category',
            workspace: selectedNode.workspace,
            category: selectedNode.category && selectedNode.category !== UNCATEGORIZED_ID ? selectedNode.category : '',
          }),
        }, '查看看板') : null,
        selectedNode.hasLineage ? h('button', {
          type: 'button',
          className: `wb-btn wb-btn-sm ${focusOnly ? 'wb-chip-accent' : ''}`,
          onClick: () => onToggleFocusOnly?.(!focusOnly),
        }, focusOnly ? '显示全部泳道' : '仅聚焦此脉络') : null)),
    // Inspector Scrollable Story Timeline
    h('div', { className: 'st-inspector-body' },
      // 1. Upstream Sources
      h('div', { className: 'st-inspector-sec' },
        h('div', { className: 'st-inspector-sec-head' },
          h('span', null, '上游来源（从哪来）'),
          h('span', { className: 'wb-mono' }, String(upstreamEdges.length))),
        upstreamEdges.length
          ? h('div', { className: 'st-story-list' },
              upstreamEdges.map(edge => {
                const src = graph.allNodes.get(edge.source);
                if (!src) return null;
                return h('button', {
                  key: `up|${edge.kind}|${edge.source}`,
                  type: 'button',
                  className: 'st-story-card',
                  'data-jump-node': src.id,
                  onClick: () => jumpToNode(src.id),
                },
                h('div', { className: 'st-story-card-top' },
                  h('span', { className: `st-story-rel ${edge.kind === 'merge' ? 'merge' : edge.kind === 'delegation' ? 'delegation' : edge.mode === 'soft' ? 'soft' : 'fork'}` },
                    `${edge.kind === 'merge' ? '⑂' : edge.kind === 'delegation' ? '⟐' : '↑'} ${edge.label}`),
                  h('span', { className: 'st-story-jump' }, '定位 →')),
                h('div', { className: 'st-story-card-title' }, src.title),
                h('div', { className: 'st-story-card-detail' }, edge.detail));
              }),
              selectedNode.merge?.goal ? h('div', { className: 'st-merge-goal-box' },
                h('strong', null, '合并目标：'),
                selectedNode.merge.goal) : null,
              selectedNode.merged ? h('button', {
                type: 'button',
                className: 'wb-link-btn',
                style: { alignSelf: 'flex-start', padding: '2px 0' },
                onClick: () => navigate({ kind: 'merge-lineage', id: selectedNode.id, returnTo: canvasReturn }),
              }, '查看独立合并脉络图 →') : null)
          : h('div', { className: 'st-story-empty' }, '这是脉络的起点会话，没有更早的上游来源。')),

      // 2. Current Attribution
      h('div', { className: 'st-inspector-sec' },
        h('div', { className: 'st-inspector-sec-head' },
          h('span', null, '归属与任务（当下）')),
        h('div', { className: 'st-attr-box' },
          h('div', { className: 'st-attr-row' },
            h('span', { className: 'st-attr-key' }, '模型'),
            h('span', { className: 'st-attr-val wb-mono' }, selectedNode.model || (ENGINE_META[selectedNode.engine || selectedNode.provider]?.short || 'Antigravity'))),
          selectedNode.contextMetrics ? h('div', { className: 'st-attr-row' },
            h('span', { className: 'st-attr-key' }, '上下文占用'),
            h('span', { className: 'st-attr-val wb-mono' },
              selectedNode.contextMetrics.hasUsed
                ? `${selectedNode.contextMetrics.pctLabel} · ${selectedNode.contextMetrics.usedLabel} / ${selectedNode.contextMetrics.sizeLabel}`
                : `0% · 上限 ${selectedNode.contextMetrics.sizeLabel}`)) : null,
          selectedNode.delegationMeta ? h('div', { className: 'st-attr-row' },
            h('span', { className: 'st-attr-key' }, '专精权限'),
            h('span', { className: 'st-attr-val' },
              `${selectedNode.delegationMeta.capability === 'write' ? '编码执行' : '只读调研'}${selectedNode.delegationMeta.runCount > 1 ? ` · 复用 ${selectedNode.delegationMeta.runCount} 次` : ''}`)) : null,
          h('div', { className: 'st-attr-row' },
            h('span', { className: 'st-attr-key' }, '工作区'),
            h('span', { className: 'st-attr-val', title: selectedNode.workspace }, baseName(selectedNode.workspace))),
          h('div', { className: 'st-attr-row' },
            h('span', { className: 'st-attr-key' }, '所属分类'),
            h('span', { className: 'st-attr-val' },
              selectedNode.category && selectedNode.category !== UNCATEGORIZED_ID && selectedNode.categoryMeta
                ? h('span', {
                    className: 'wb-chip st-cat-chip',
                    style: {
                      background: hexToRgba(selectedNode.categoryMeta.color, 0.12),
                      color: selectedNode.categoryMeta.color,
                      borderColor: hexToRgba(selectedNode.categoryMeta.color, 0.3),
                    },
                  }, selectedNode.categoryMeta.name)
                : '未分类')),
          selectedNode.tasks?.length ? h('div', { className: 'st-attr-tasks' },
            h('div', { className: 'st-attr-key' }, `关联需求任务 (${selectedNode.tasks.length})`),
            selectedNode.tasks.map(task => h('button', {
              key: task.id,
              type: 'button',
              className: 'st-attr-task-item',
              onClick: () => navigate({ kind: 'board', project: task.project, version: task.version }),
            },
            h('span', { className: 'st-attr-task-dot' }),
            h('span', { className: 'st-attr-task-name' }, task.title)))) : null,
          selectedNode.labels?.length ? h('div', { className: 'st-attr-labels' },
            selectedNode.labels.map(label => h('button', {
              key: label,
              type: 'button',
              style: { ...tagStyle(label), cursor: 'pointer', fontFamily: 'inherit' },
              onClick: () => onToggleLabel?.(label),
            }, label))) : null)),

      // 3. Downstream Derivatives (split cleanly into Branches vs Delegated Specialists)
      h('div', { className: 'st-inspector-sec' },
        h('div', { className: 'st-inspector-sec-head' },
          h('span', null, '下游分支（到哪去）'),
          h('span', { className: 'wb-mono' }, String(downstreamBranches.length))),
        downstreamBranches.length
          ? h('div', { className: 'st-story-list' },
              downstreamBranches.map(edge => {
                const dst = graph.allNodes.get(edge.target);
                if (!dst) return null;
                return h('button', {
                  key: `down|${edge.kind}|${edge.target}`,
                  type: 'button',
                  className: 'st-story-card',
                  'data-jump-node': dst.id,
                  onClick: () => jumpToNode(dst.id),
                },
                h('div', { className: 'st-story-card-top' },
                  h('span', { className: `st-story-rel ${edge.kind === 'merge' ? 'merge' : edge.mode === 'soft' ? 'soft' : 'fork'}` },
                    `${edge.kind === 'merge' ? '⑂ 汇入合并' : `↳ ${edge.label}`}`),
                  h('span', { className: 'st-story-jump' }, '定位 →')),
                h('div', { className: 'st-story-card-title' }, dst.title),
                h('div', { className: 'st-story-card-detail' }, edge.detail));
              }))
          : h('div', { className: 'st-story-empty' }, '暂无下游分叉或合并分支。')),

      // 4. Delegated Specialists
      downstreamDelegations.length > 0 ? h('div', { className: 'st-inspector-sec' },
        h('div', { className: 'st-inspector-sec-head' },
          h('span', null, '委派专精（执行单元）'),
          h('span', { className: 'wb-mono' }, String(downstreamDelegations.length))),
        h('div', { className: 'st-story-list' },
          downstreamDelegations.map(edge => {
            const dst = graph.allNodes.get(edge.target);
            if (!dst) return null;
            const cap = edge.capability === 'write' ? 'write' : 'readonly';
            return h('button', {
              key: `del|${edge.target}`,
              type: 'button',
              className: 'st-story-card st-story-card-del',
              'data-jump-node': dst.id,
              onClick: () => jumpToNode(dst.id),
            },
            h('div', { className: 'st-story-card-top' },
              h('span', { className: 'st-story-rel delegation' }, `⟐ ${edge.label}`),
              h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                h('span', { className: `st-sat-cap is-${cap}` }, cap === 'write' ? '编码' : '只读'),
                h('span', { className: 'st-story-jump' }, '定位 →'))),
            h('div', { className: 'st-story-card-title' }, shortSpecialistTitle(dst)),
            h('div', { className: 'st-story-card-detail' }, edge.detail));
          }))) : null));
  };

  const hasDag = world.placedLanes.length > 0;
  const hasStandalone = world.standaloneAll.length > 0;
  const showStandaloneFull = !hasDag && hasStandalone;
  const gridSize = Math.max(12, Math.min(44, 22 * camera.scale));

  return h('div', {
    className: 'st-swim-root',
    'data-canvas-graph': '1',
    'data-focus-id': selectedId || focusId || '',
    'data-graph-lod': lod,
    'data-graph-layout': layoutMode,
  },
  graph.warnings.length
    ? h('div', { role: 'status', style: { ...S.warn, maxHeight: 70, overflow: 'auto' } },
        graph.warnings.map(warning => h('div', { key: warning }, warning)))
    : null,
  h('div', { className: 'st-swim-split' },
    // Left Infinite Canvas Stage
    h('div', {
      className: 'st-swim-stage st-graph-stage-shell',
      role: 'region',
      'aria-label': '工作区脉络关系画布',
    },
    returnTo ? h('div', { className: 'st-swim-return-bar st-graph-float-top', 'data-graph-ui': '1' },
      h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => navigate(returnTo) }, '← 返回')) : null,
    focusOnly && selectedNode ? h('div', { className: 'st-swim-focus-banner st-graph-float-top', 'data-graph-ui': '1' },
      h('span', null, `正在聚焦「${selectedNode.title}」的完整上下游脉络`),
      h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => onToggleFocusOnly?.(false) }, '退出脉络聚焦')) : null,
    graph.swimlanes.length === 0
      ? h('div', { className: 'st-empty-state', style: { marginTop: 72 } }, '当前工作区暂无匹配的对话，可点击上方「+ 新建对话」或清空筛选条件。')
      : showStandaloneFull
        ? h('div', { className: 'st-standalone-only-scroll' },
            h('div', { className: 'st-swim-standalone-head', style: { marginBottom: 10 } }, `独立对话 (${world.standaloneAll.length}) · 暂无分叉或合并关联`),
            h('div', { className: 'st-standalone-grid' },
              world.standaloneAll.map(renderStandaloneCard)))
        : h('div', {
            ref: wrap,
            tabIndex: 0,
            className: `st-graph-viewport lod-${lod}`,
            style: {
              backgroundSize: `${gridSize}px ${gridSize}px`,
              backgroundPosition: `${Math.round(camera.x)}px ${Math.round(camera.y)}px`,
            },
            ...handlers,
            onClick: e => {
              if (e.target.closest?.('[data-graph-card],[data-graph-ui]')) return;
              if (!focusOnly) onSelect(null);
            },
          },
          h('div', {
            className: 'st-graph-world',
            style: {
              width: world.width,
              height: world.height,
              transform: `translate(${Math.round(camera.x)}px, ${Math.round(camera.y)}px) scale(${camera.scale})`,
            },
          }, world.placedLanes.map(renderWorldLane)),
          // Bottom-right Minimap + Floating Canvas Control Dock
          h('div', { className: 'st-graph-corner-hud', 'data-graph-ui': '1' },
            renderMinimap(),
            h('div', { className: 'st-graph-controls', 'data-graph-controls': '1' },
              h('button', {
                type: 'button',
                className: 'st-gc-btn',
                title: '缩小 (-)',
                'aria-label': '缩小',
                onClick: () => zoom(1 / 1.2, undefined, undefined, true),
              }, '−'),
              h('button', {
                type: 'button',
                className: 'st-gc-btn st-gc-pct',
                title: '点击重置为 100% (0)',
                'data-graph-zoom-pct': '1',
                onClick: () => resetZoom(true),
              }, `${Math.round(camera.scale * 100)}%`),
              h('button', {
                type: 'button',
                className: 'st-gc-btn',
                title: '放大 (+)',
                'aria-label': '放大',
                onClick: () => zoom(1.2, undefined, undefined, true),
              }, '+'),
              h('span', { className: 'st-gc-sep' }),
              h('button', {
                type: 'button',
                className: 'st-gc-btn',
                title: '适应全图 (Home)',
                'data-graph-fit-btn': '1',
                onClick: () => fit(true),
              }, '适应'),
              selectedNode && world.nodePos.has(selectedNode.id) ? h('button', {
                type: 'button',
                className: 'st-gc-btn',
                title: '居中定位到当前选中节点',
                onClick: () => focusCameraOnNode(selectedNode.id, Math.max(camera.scale, 0.85)),
              }, '定位') : null,
              h('span', { className: 'st-gc-sep' }),
              h('button', {
                type: 'button',
                className: `st-gc-btn ${layoutMode === 'dag' ? 'active' : ''}`,
                title: '从左到右 DAG 布局',
                'data-graph-layout-dag': '1',
                onClick: () => updatePref(setLayoutMode, 'layoutMode', 'dag'),
              }, '横向'),
              h('button', {
                type: 'button',
                className: `st-gc-btn ${layoutMode === 'tree' ? 'active' : ''}`,
                title: '自上而下树形布局',
                'data-graph-layout-tree': '1',
                onClick: () => updatePref(setLayoutMode, 'layoutMode', 'tree'),
              }, '树形'),
              h('button', {
                type: 'button',
                className: `st-gc-btn ${compactBranches ? 'active' : ''}`,
                title: '多末端分支紧凑双列/双行排布',
                onClick: () => updatePref(setCompactBranches, 'compactBranches', !compactBranches),
              }, '紧凑'),
              h('span', { className: 'st-gc-sep' }),
              h('button', {
                type: 'button',
                className: `st-gc-btn ${wheelMode === 'zoom' ? 'active' : ''}`,
                title: wheelMode === 'zoom'
                  ? '当前：滚轮直接缩放（Shift+滚轮平移）'
                  : '当前：滚轮平移（Ctrl/⌘+滚轮缩放）',
                onClick: () => updatePref(setWheelMode, 'wheelMode', wheelMode === 'zoom' ? 'pan' : 'zoom'),
              }, wheelMode === 'zoom' ? '滚轮缩' : '滚轮移'),
              world.dagNodeCount >= 2 ? h('button', {
                type: 'button',
                className: `st-gc-btn ${minimapOpen ? 'active' : ''}`,
                title: minimapOpen ? '隐藏小地图' : '显示小地图',
                'data-graph-minimap-toggle': '1',
                onClick: () => updatePref(setMinimapOpen, 'minimapOpen', !minimapOpen),
              }, '地图') : null))),
    // Collapsible Standalone Drawer (Decoupled from zoom transform!)
    hasDag && hasStandalone ? h('div', {
      className: `st-standalone-drawer ${standaloneOpen ? 'open' : ''}`,
      'data-graph-ui': '1',
      'data-standalone-drawer': '1',
    },
    h('button', {
      type: 'button',
      className: 'st-standalone-drawer-head',
      'aria-expanded': standaloneOpen,
      onClick: () => setStandaloneOpen(v => !v),
    },
    h('span', null, `独立对话 (${world.standaloneAll.length}) · 暂无分叉或合并关联`),
    h('span', { className: 'st-standalone-drawer-toggle' }, standaloneOpen ? '收起 ▾' : '展开 ▴')),
    standaloneOpen ? h('div', { className: 'st-standalone-drawer-body', 'data-graph-scroll-native': '1' },
      h('div', { className: 'st-standalone-grid' },
        world.standaloneAll.map(renderStandaloneCard))) : null) : null,
    // Bottom Legend Strip
    h('div', { className: 'st-swim-legend st-graph-legend-bar', 'data-graph-ui': '1' },
      h('div', { className: 'st-swim-legend-items' },
        h('span', { className: 'st-swim-legend-item' },
          h('svg', { width: 24, height: 10, viewBox: '0 0 24 10', 'aria-hidden': true },
            h('line', { x1: 1, y1: 5, x2: 22, y2: 5, stroke: 'var(--st-ink-3)', strokeWidth: 2, strokeDasharray: '4 3' })),
          '原生分叉'),
        h('span', { className: 'st-swim-legend-item' },
          h('svg', { width: 24, height: 10, viewBox: '0 0 24 10', 'aria-hidden': true },
            h('line', { x1: 1, y1: 5, x2: 22, y2: 5, stroke: 'var(--st-warn)', strokeWidth: 2, strokeDasharray: '4 3' })),
          '历史快照分叉'),
        h('span', { className: 'st-swim-legend-item' },
          h('svg', { width: 24, height: 10, viewBox: '0 0 24 10', 'aria-hidden': true },
            h('line', { x1: 1, y1: 5, x2: 22, y2: 5, stroke: 'var(--st-accent)', strokeWidth: 2.4 })),
          '合并汇聚'),
        h('span', { className: 'st-swim-legend-item' },
          h('svg', { width: 24, height: 10, viewBox: '0 0 24 10', 'aria-hidden': true },
            h('line', { x1: 1, y1: 5, x2: 19, y2: 5, stroke: 'var(--st-del)', strokeWidth: 1.8, strokeDasharray: '3 3' }),
            h('circle', { cx: 21, cy: 5, r: 2.2, fill: 'var(--st-del)' })),
          '专精委派'),
        allForkParentIds.length > 0 ? h('button', {
          type: 'button',
          className: 'wb-link-btn st-legend-collapse-btn',
          'data-toggle-all-forks': '1',
          onClick: toggleAllForks,
        }, allForksCollapsed ? `展开分支 (${allForkParentIds.length})` : `收起分支 (${allForkParentIds.length})`) : null,
        allHubIds.length > 0 ? h('button', {
          type: 'button',
          className: 'wb-link-btn st-legend-collapse-btn',
          'data-toggle-all-hubs': '1',
          onClick: toggleAllHubs,
        }, allHubsCollapsed ? `展开委派 (${allHubIds.length})` : `收起委派 (${allHubIds.length})`) : null),
      h('span', { className: 'st-swim-legend-hint' }, wheelMode === 'zoom'
        ? '滚轮缩放 · 拖空白平移 · 双击进对话'
        : 'Ctrl+滚轮缩放 · 拖空白平移 · 双击进对话'))),
    // Right Lineage Inspector Drawer
    renderInspector()),
  // Multi-select Batch Action Bar
  checkedIds.length > 0 ? h('div', { className: 'st-batch-bar', 'data-batch-bar': '1' },
    h('div', { className: 'st-batch-left' },
      h('span', { className: 'st-batch-count' }, String(checkedIds.length)),
      h('span', null, checkedIds.length >= 2
        ? '已勾选会话，可直接合并上下文到新分支'
        : '再勾选 1 条会话即可发起跨会话上下文合并')),
    h('div', { className: 'st-batch-actions' },
      h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => setCheckedIds([]) }, '取消选择'),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-primary wb-btn-sm',
        disabled: checkedIds.length < 2,
        onClick: launchBatchMerge,
      }, '合并所选上下文 →'))) : null);
}
