import * as React from 'react';
import { bridge } from './bridge.mjs';
import {
  ENGINE_META,
  CAPABILITY_META,
  ORCHESTRATOR_INTENSITY_META,
  ORCHESTRATOR_TASK_META,
  ROUTE_PRIORITY_META,
  ROUTE_EXECUTION_META,
  ROUTE_WHEN_TEMPLATES,
  autoLayoutOrchestrator,
  buildOrchestratorHubGuide,
} from '../shared/orchestrator-shared.mjs';
import {
  normalizeEngineKey,
  parseEngineKey,
  buildEngineChoices,
  getModelOptionsForChoice,
  getReasoningOptionsForSelection,
  formatHubTargetLabel,
} from '../shared/model-catalog.mjs';

const h = React.createElement;

const HUB_W = 248;
const HUB_H = 128;
const NODE_W = 224;
const NODE_H = 112;

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function makeTempRouteId() {
  return `rt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function getBoxAnchor(center, halfW, halfH, target) {
  const dx = target.x - center.x;
  const dy = target.y - center.y;
  if (Math.abs(dx) * halfH >= Math.abs(dy) * halfW) {
    return {
      x: center.x + (dx >= 0 ? halfW : -halfW),
      y: center.y + (Math.abs(dx) > 1 ? clamp((dy / Math.abs(dx)) * halfW, -halfH * 0.65, halfH * 0.65) : 0),
      side: dx >= 0 ? 'right' : 'left',
    };
  }
  return {
    x: center.x + (Math.abs(dy) > 1 ? clamp((dx / Math.abs(dy)) * halfH, -halfW * 0.65, halfW * 0.65) : 0),
    y: center.y + (dy >= 0 ? halfH : -halfH),
    side: dy >= 0 ? 'bottom' : 'top',
  };
}

function buildEdgePath(fromPt, toPt) {
  const a = getBoxAnchor(fromPt, HUB_W / 2, HUB_H / 2, toPt);
  const b = getBoxAnchor(toPt, NODE_W / 2, NODE_H / 2, fromPt);
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const pull = clamp(dist * 0.36, 48, 150);
  const c1 = { x: a.x, y: a.y };
  const c2 = { x: b.x, y: b.y };
  if (a.side === 'right') c1.x += pull;
  else if (a.side === 'left') c1.x -= pull;
  else if (a.side === 'bottom') c1.y += pull;
  else c1.y -= pull;
  if (b.side === 'right') c2.x += pull;
  else if (b.side === 'left') c2.x -= pull;
  else if (b.side === 'bottom') c2.y += pull;
  else c2.y -= pull;

  // Cubic Bezier midpoint at t = 0.5
  const midX = 0.125 * a.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * b.x;
  const midY = 0.125 * a.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * b.y;
  const d = `M ${a.x} ${a.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${b.x} ${b.y}`;
  return { d, midX, midY, start: a, end: b };
}

function buildDraftPath(fromCenter, cursorWorld) {
  const a = getBoxAnchor(fromCenter, HUB_W / 2, HUB_H / 2, cursorWorld);
  const dx = cursorWorld.x - a.x;
  const dy = cursorWorld.y - a.y;
  const pull = clamp(Math.hypot(dx, dy) * 0.38, 36, 130);
  const c1 = { x: a.x, y: a.y };
  if (a.side === 'right') c1.x += pull;
  else if (a.side === 'left') c1.x -= pull;
  else if (a.side === 'bottom') c1.y += pull;
  else c1.y -= pull;
  return `M ${a.x} ${a.y} C ${c1.x} ${c1.y}, ${cursorWorld.x} ${cursorWorld.y}, ${cursorWorld.x} ${cursorWorld.y}`;
}

function defaultRouteForAgent(agent) {
  const isWrite = agent?.capability === 'write';
  const isReview = /(?:审查|复审|review)/i.test(agent?.name || '');
  const isArch = /(?:架构|design|arch)/i.test(agent?.name || '');
  if (isWrite) {
    return {
      id: makeTempRouteId(),
      targetAgentId: agent.id,
      label: '代码实现',
      enabled: true,
      priority: 'primary',
      executionMode: 'sequential',
      whenToUse: agent.description || '涉及业务源码编写、重构、单测与构建验证',
      whenNotToUse: '仅方案讨论、纯只读调研或线上生产变更',
      triggerKeywords: ['实现', '修复', '单测'],
      newSessionPolicy: 'inherit',
      override: { model: '', reasoningEffort: '', timeoutSec: null },
      notes: '跨仓库改动请显式传入目标仓库绝对路径 cwd',
    };
  }
  if (isReview) {
    return {
      id: makeTempRouteId(),
      targetAgentId: agent.id,
      label: '独立复审',
      enabled: true,
      priority: 'primary',
      executionMode: 'after-code',
      whenToUse: agent.description || '编码完成后审查 Diff、边界条件、并发安全与回归风险',
      whenNotToUse: '尚未产生代码改动',
      triggerKeywords: ['审查', 'Review', 'Diff'],
      newSessionPolicy: 'inherit',
      override: { model: '', reasoningEffort: '', timeoutSec: null },
      notes: '按 P0/P1/P2 分级汇报具体文件行号',
    };
  }
  return {
    id: makeTempRouteId(),
    targetAgentId: agent.id,
    label: isArch ? '架构分析' : '资料调研',
    enabled: true,
    priority: isArch ? 'secondary' : 'primary',
    executionMode: 'parallel',
    whenToUse: agent.description || '检索文档、日志、外部 MCP 或跨模块梳理现状',
    whenNotToUse: '涉及修改源码或执行写入命令',
    triggerKeywords: isArch ? ['架构', '方案', '依赖'] : ['调研', '查询', '日志'],
    newSessionPolicy: 'inherit',
    override: { model: '', reasoningEffort: '', timeoutSec: null },
    notes: '返回高信噪比证据与结论',
  };
}

function AddSpecialistModal({ existingIds, agents, providers, engines, onAddExisting, onCreatedAgent, onClose }) {
  const [mode, setMode] = React.useState(agents.some(a => !existingIds.has(a.id)) ? 'existing' : 'create');
  const [autoConnect, setAutoConnect] = React.useState(true);
  const [creating, setCreating] = React.useState(false);
  const [err, setErr] = React.useState('');
  const [newAgent, setNewAgent] = React.useState({
    name: '',
    engine: providers.length ? 'openai' : 'codex',
    providerId: providers[0]?.id || '',
    model: '',
    reasoningEffort: '',
    capability: 'readonly',
    description: '',
    systemPrompt: '',
  });
  const ref = React.useRef(null);
  React.useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);

  const available = agents.filter(a => !existingIds.has(a.id));
  const codexEngine = (engines || []).find(e => e.engine === 'codex');

  const handleCreate = async () => {
    if (!newAgent.name.trim() || creating) return;
    setCreating(true);
    setErr('');
    try {
      const res = await bridge.post('/agent', newAgent);
      await onCreatedAgent(res.agent, autoConnect);
      onClose();
    } catch (error) {
      setErr(error.message || '创建专精失败');
    } finally {
      setCreating(false);
    }
  };

  return h('dialog', {
    ref,
    className: 'wb-dialog orch-modal-dialog',
    'data-orch-add-modal': '1',
    onCancel: e => { e.preventDefault(); onClose(); },
  },
  h('div', { className: 'wb-dialog-head' },
    h('strong', null, '添加专精模型到编排画布'),
    h('span', null, '可直接从专精库挑选加入，或现场新建一个专精角色并自动放到画布中')),
  h('div', { className: 'wb-segmented', style: { alignSelf: 'flex-start' } },
    h('button', { type: 'button', className: `wb-seg-btn ${mode === 'existing' ? 'active' : ''}`, onClick: () => setMode('existing') }, `从专精库选择 (${available.length})`),
    h('button', { type: 'button', className: `wb-seg-btn ${mode === 'create' ? 'active' : ''}`, onClick: () => setMode('create') }, '+ 快速新建专精')),
  h('label', { className: 'rl-global-check', style: { padding: '2px 0' } },
    h('input', { type: 'checkbox', checked: autoConnect, onChange: e => setAutoConnect(e.target.checked) }),
    h('span', null, '加入画布后立即连线到中枢模型（自动带入推荐调度规则）')),
  err ? h('div', { className: 'wb-banner wb-banner-error' }, err) : null,
  mode === 'existing'
    ? h('div', { className: 'orch-picker-list' },
        !available.length
          ? h('div', { className: 'rl-empty' }, h('p', null, '所有已创建的专精角色都已放入当前画布，可切换到「+ 快速新建专精」继续添加。'))
          : available.map(a => {
              const eMeta = ENGINE_META[a.engine] || ENGINE_META.openai;
              const cMeta = CAPABILITY_META[a.capability] || CAPABILITY_META.readonly;
              return h('div', { key: a.id, className: 'orch-picker-row' },
                h('div', { className: 'orch-picker-info' },
                  h('div', { className: 'orch-picker-top' },
                    h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
                    h('span', { className: `orch-cap-pill ${a.capability}` }, cMeta.short),
                    h('strong', null, a.name),
                    a.model ? h('span', { className: 'wb-chip' }, a.model) : null),
                  a.description ? h('span', { className: 'orch-picker-desc' }, a.description) : null),
                h('button', {
                  type: 'button',
                  className: 'wb-btn wb-btn-primary wb-btn-sm',
                  'data-orch-pick-agent': a.id,
                  onClick: () => { onAddExisting(a, autoConnect); onClose(); },
                }, autoConnect ? '加入并连线' : '仅加入'));
            }))
    : h('div', { className: 'orch-quick-create' },
        h('label', { className: 'wb-field' }, '专精名称',
          h('input', { className: 'wb-input', placeholder: '如：前端 UI 编码专精 / 数据库巡检专精', value: newAgent.name, onChange: e => setNewAgent(o => ({ ...o, name: e.target.value })) })),
        h('div', { className: 'orch-form-grid-2' },
          h('label', { className: 'wb-field' }, '底层引擎',
            h('select', {
              className: 'wb-input',
              value: newAgent.engine,
              onChange: e => {
                const eng = e.target.value;
                setNewAgent(o => ({
                  ...o,
                  engine: eng,
                  providerId: eng === 'openai' ? (o.providerId || providers[0]?.id || '') : '',
                  capability: eng === 'openai' ? 'readonly' : o.capability,
                }));
              },
            },
            h('option', { value: 'openai' }, 'OpenAI / Anthropic / WorkBuddy API'),
            h('option', { value: 'codex' }, 'Codex CLI'),
            h('option', { value: 'agy' }, 'Antigravity (Gemini)'))),
          h('label', { className: 'wb-field' }, '权限级别',
            h('select', {
              className: 'wb-input',
              value: newAgent.capability,
              disabled: newAgent.engine === 'openai',
              onChange: e => setNewAgent(o => ({ ...o, capability: e.target.value })),
            },
            h('option', { value: 'readonly' }, '只读调研 / 审查'),
            h('option', { value: 'write' }, '编码执行（写盘受写锁保护）')))),
        newAgent.engine === 'openai' && providers.length
          ? h('label', { className: 'wb-field' }, '模型供应商',
              h('select', { className: 'wb-input', value: newAgent.providerId, onChange: e => setNewAgent(o => ({ ...o, providerId: e.target.value })) },
                providers.map(p => h('option', { key: p.id, value: p.id }, `${p.name} (${p.defaultModel || p.baseUrl})`))))
          : null,
        h('div', { className: 'orch-form-grid-2' },
          h('label', { className: 'wb-field' }, '模型名（留空用默认）',
            h('input', {
              className: 'wb-input',
              placeholder: newAgent.engine === 'codex' ? (codexEngine?.defaultModel || '默认') : '留空用默认',
              value: newAgent.model,
              onChange: e => setNewAgent(o => ({ ...o, model: e.target.value })),
            })),
          h('label', { className: 'wb-field' }, '思考强度',
            h('select', { className: 'wb-input', value: newAgent.reasoningEffort, onChange: e => setNewAgent(o => ({ ...o, reasoningEffort: e.target.value })) },
              h('option', { value: '' }, '默认'),
              ['low', 'medium', 'high', 'xhigh'].map(lv => h('option', { key: lv, value: lv }, lv))))),
        h('label', { className: 'wb-field' }, '职责简介',
          h('input', { className: 'wb-input', placeholder: '一句话说明最擅长的任务范围', value: newAgent.description, onChange: e => setNewAgent(o => ({ ...o, description: e.target.value })) }))),
  h('div', { className: 'wb-dialog-actions' },
    h('button', { type: 'button', className: 'wb-btn', onClick: onClose }, '关闭'),
    mode === 'create'
      ? h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary',
          disabled: creating || !newAgent.name.trim(),
          onClick: () => void handleCreate(),
        }, creating ? '创建中…' : (autoConnect ? '创建并连线' : '创建并加入'))
      : null));
}

function ProtocolPreviewModal({ guideText, orchestratorName, onClose }) {
  const ref = React.useRef(null);
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(guideText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { /* ignore */ }
  };
  return h('dialog', {
    ref,
    className: 'wb-dialog orch-modal-dialog orch-preview-dialog',
    'data-orch-preview-modal': '1',
    onCancel: e => { e.preventDefault(); onClose(); },
  },
  h('div', { className: 'wb-dialog-head' },
    h('strong', null, `中枢调度协议预览 · ${orchestratorName || '未命名编排器'}`),
    h('span', null, '以下 Markdown 由当前画布连线与策略实时编译而成，Antigravity 与 OpenAI/Claude/WorkBuddy 运行时共用')),
  h('pre', { className: 'orch-preview-pre', 'data-orch-preview-text': '1' }, guideText),
  h('div', { className: 'wb-dialog-actions' },
    h('button', { type: 'button', className: 'wb-btn wb-btn-subtle', onClick: () => void handleCopy() }, copied ? '已复制' : '复制协议'),
    h('button', { type: 'button', className: 'wb-btn wb-btn-primary', onClick: onClose }, '关闭')));
}

export function OrchestratorCanvas({
  draft,
  setDraft,
  agents = [],
  providers = [],
  mcpServers = [],
  engines = [],
  busy = false,
  dirty = false,
  onSave,
  onDelete,
  onClone,
  onJumpToAgent,
  onRefreshMeta,
}) {
  const agentsById = React.useMemo(() => Object.fromEntries(agents.map(a => [a.id, a])), [agents]);
  const providersById = React.useMemo(() => Object.fromEntries(providers.map(p => [p.id, p])), [providers]);
  const mcpById = React.useMemo(() => Object.fromEntries(mcpServers.map(m => [m.id, m])), [mcpServers]);

  const [selected, setSelected] = React.useState({ kind: 'hub' }); // { kind: 'hub' } | { kind: 'route', id } | { kind: 'agent', id }
  const [connectMode, setConnectMode] = React.useState(false);
  const [addModalOpen, setAddModalOpen] = React.useState(false);
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [keywordDraft, setKeywordDraft] = React.useState('');

  // Camera state: (x, y) is screen offset of world origin (0, 0)
  const viewportRef = React.useRef(null);
  const [camera, setCamera] = React.useState({ x: 420, y: 270, scale: 1 });
  const dragRef = React.useRef(null);
  const [connectingLine, setConnectingLine] = React.useState(null); // { cursorWorld: {x, y} } | null
  const [hoverTargetId, setHoverTargetId] = React.useState('');

  // Reset selection when switching orchestrators
  React.useEffect(() => {
    setSelected({ kind: 'hub' });
    setConnectMode(false);
    setConnectingLine(null);
    setKeywordDraft('');
  }, [draft?.id]);

  // Fit helper
  const routes = draft?.routes || [];
  const detachedIds = draft?.layout?.detachedAgentIds || [];
  const hubPos = draft?.layout?.hub || { x: 0, y: 0 };
  const nodePositions = draft?.layout?.nodes || {};

  const routeByAgentId = React.useMemo(() => {
    const m = new Map();
    for (const r of routes) {
      if (r?.targetAgentId) m.set(r.targetAgentId, r);
    }
    return m;
  }, [routes]);

  const canvasAgentIds = React.useMemo(() => {
    const ids = [];
    const seen = new Set();
    for (const r of routes) {
      if (r?.targetAgentId && agentsById[r.targetAgentId] && !seen.has(r.targetAgentId)) {
        seen.add(r.targetAgentId);
        ids.push(r.targetAgentId);
      }
    }
    for (const aid of detachedIds) {
      if (aid && agentsById[aid] && !seen.has(aid)) {
        seen.add(aid);
        ids.push(aid);
      }
    }
    return ids;
  }, [routes, detachedIds, agentsById]);

  const unaddedCount = React.useMemo(() => {
    const inCanvas = new Set(canvasAgentIds);
    return agents.filter(a => !inCanvas.has(a.id)).length;
  }, [agents, canvasAgentIds]);

  const fitView = React.useCallback((overrideLayout = null) => {
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const hp = overrideLayout?.hub || hubPos;
    const np = overrideLayout?.nodes || nodePositions;
    let minX = hp.x - HUB_W / 2;
    let maxX = hp.x + HUB_W / 2;
    let minY = hp.y - HUB_H / 2;
    let maxY = hp.y + HUB_H / 2;
    for (const aid of canvasAgentIds) {
      const p = np[aid] || { x: 320, y: 0 };
      minX = Math.min(minX, p.x - NODE_W / 2);
      maxX = Math.max(maxX, p.x + NODE_W / 2);
      minY = Math.min(minY, p.y - NODE_H / 2);
      maxY = Math.max(maxY, p.y + NODE_H / 2);
    }
    const pad = 34;
    const boxW = Math.max(400, maxX - minX + pad * 2);
    const boxH = Math.max(260, maxY - minY + pad * 2);
    const scale = clamp(Math.min(rect.width / boxW, rect.height / boxH), 0.48, 1.05);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    setCamera({
      scale,
      x: rect.width / 2 - cx * scale,
      y: rect.height / 2 - cy * scale,
    });
  }, [hubPos, nodePositions, canvasAgentIds]);

  React.useEffect(() => {
    const t = setTimeout(() => fitView(), 20);
    return () => clearTimeout(t);
  }, [draft?.id]);

  // Wheel zoom & pan
  React.useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const onWheel = e => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const factor = e.deltaY > 0 ? 1 / 1.12 : 1.12;
        setCamera(old => {
          const nextScale = clamp(old.scale * factor, 0.35, 1.8);
          const ratio = nextScale / old.scale;
          return { scale: nextScale, x: px - (px - old.x) * ratio, y: py - (py - old.y) * ratio };
        });
      } else {
        setCamera(old => ({ ...old, x: old.x - e.deltaX, y: old.y - e.deltaY }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [draft?.id]);

  const screenToWorld = (clientX, clientY) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left - camera.x) / camera.scale,
      y: (clientY - rect.top - camera.y) / camera.scale,
    };
  };

  const connectAgent = React.useCallback(agentId => {
    const agent = agentsById[agentId];
    if (!agent) return;
    const existingRoute = routeByAgentId.get(agentId);
    if (existingRoute) {
      setSelected({ kind: 'route', id: existingRoute.id });
      setConnectMode(false);
      return;
    }
    const newRoute = defaultRouteForAgent(agent);
    setDraft(old => {
      if (!old) return old;
      const detached = (old.layout?.detachedAgentIds || []).filter(x => x !== agentId);
      return {
        ...old,
        routes: [...(old.routes || []), newRoute],
        layout: {
          ...(old.layout || {}),
          hub: old.layout?.hub || { x: 0, y: 0 },
          nodes: { ...(old.layout?.nodes || {}) },
          detachedAgentIds: detached,
        },
      };
    });
    setSelected({ kind: 'route', id: newRoute.id });
    setConnectMode(false);
  }, [agentsById, routeByAgentId, setDraft]);

  const disconnectRoute = React.useCallback((routeId, removeNode = false) => {
    setDraft(old => {
      if (!old) return old;
      const target = (old.routes || []).find(r => r.id === routeId);
      if (!target) return old;
      const nextRoutes = (old.routes || []).filter(r => r.id !== routeId);
      const nextNodes = { ...(old.layout?.nodes || {}) };
      let nextDetached = [...(old.layout?.detachedAgentIds || [])];
      if (removeNode) {
        delete nextNodes[target.targetAgentId];
        nextDetached = nextDetached.filter(x => x !== target.targetAgentId);
      } else if (!nextDetached.includes(target.targetAgentId)) {
        nextDetached.push(target.targetAgentId);
      }
      return {
        ...old,
        routes: nextRoutes,
        layout: { ...(old.layout || {}), hub: old.layout?.hub || { x: 0, y: 0 }, nodes: nextNodes, detachedAgentIds: nextDetached },
      };
    });
    setSelected({ kind: 'hub' });
  }, [setDraft]);

  const removeDetachedAgent = React.useCallback(agentId => {
    setDraft(old => {
      if (!old) return old;
      const nextNodes = { ...(old.layout?.nodes || {}) };
      delete nextNodes[agentId];
      return {
        ...old,
        layout: {
          ...(old.layout || {}),
          hub: old.layout?.hub || { x: 0, y: 0 },
          nodes: nextNodes,
          detachedAgentIds: (old.layout?.detachedAgentIds || []).filter(x => x !== agentId),
        },
      };
    });
    setSelected({ kind: 'hub' });
  }, [setDraft]);

  const placeNewAgentOnCanvas = (agent, autoConnect = true) => {
    const existingSet = new Set(canvasAgentIds);
    const angle = (canvasAgentIds.length * 1.15) + (agent.capability === 'write' ? 0 : Math.PI);
    const radius = 330;
    const defaultPos = { x: Math.round(Math.cos(angle) * radius), y: Math.round(Math.sin(angle) * 200) };
    const newRoute = autoConnect ? defaultRouteForAgent(agent) : null;
    setDraft(old => {
      if (!old || existingSet.has(agent.id)) return old;
      const nextRoutes = newRoute ? [...(old.routes || []), newRoute] : (old.routes || []);
      const nextDetached = newRoute
        ? (old.layout?.detachedAgentIds || []).filter(x => x !== agent.id)
        : [...new Set([...(old.layout?.detachedAgentIds || []), agent.id])];
      return {
        ...old,
        routes: nextRoutes,
        layout: {
          ...(old.layout || {}),
          hub: old.layout?.hub || { x: 0, y: 0 },
          nodes: { ...(old.layout?.nodes || {}), [agent.id]: defaultPos },
          detachedAgentIds: nextDetached,
        },
      };
    });
    if (newRoute) setSelected({ kind: 'route', id: newRoute.id });
    else setSelected({ kind: 'agent', id: agent.id });
  };

  const handleAutoLayout = () => {
    const next = autoLayoutOrchestrator({ routes, detachedAgentIds: detachedIds, agentsById });
    setDraft(old => old ? {
      ...old,
      layout: { ...(old.layout || {}), hub: next.hub, nodes: next.nodes, detachedAgentIds: old.layout?.detachedAgentIds || [] },
    } : old);
    setTimeout(() => fitView(next), 15);
  };

  // Pointer handlers for pan, node drag, and drag-connect
  const handleViewportPointerDown = e => {
    if (e.button !== 0) return;
    if (e.target.closest('button,input,select,textarea,[data-orch-node],[data-orch-edge-pill],[data-orch-handle]')) return;
    setSelected({ kind: 'hub' });
    dragRef.current = {
      type: 'pan',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: camera.x,
      originY: camera.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const startNodeDrag = (e, nodeKey) => {
    if (e.button !== 0) return;
    if (e.target.closest('button,[data-orch-handle]')) return;
    e.stopPropagation();
    if (nodeKey !== '__hub__' && connectMode) {
      connectAgent(nodeKey);
      return;
    }
    const startPt = nodeKey === '__hub__' ? hubPos : (nodePositions[nodeKey] || { x: 320, y: 0 });
    dragRef.current = {
      type: 'node',
      nodeKey,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: startPt.x,
      originY: startPt.y,
      moved: false,
    };
    viewportRef.current?.setPointerCapture(e.pointerId);
  };

  const startHandleConnect = e => {
    e.stopPropagation();
    e.preventDefault();
    const worldPt = screenToWorld(e.clientX, e.clientY);
    dragRef.current = { type: 'connect', pointerId: e.pointerId };
    setConnectingLine({ cursorWorld: worldPt });
    viewportRef.current?.setPointerCapture(e.pointerId);
  };

  const handleViewportPointerMove = e => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    if (active.type === 'pan') {
      setCamera(old => ({ ...old, x: active.originX + e.clientX - active.startX, y: active.originY + e.clientY - active.startY }));
    } else if (active.type === 'node') {
      const dx = (e.clientX - active.startX) / camera.scale;
      const dy = (e.clientY - active.startY) / camera.scale;
      if (Math.hypot(dx, dy) > 4) active.moved = true;
      const nextPt = { x: Math.round(active.originX + dx), y: Math.round(active.originY + dy) };
      setDraft(old => {
        if (!old) return old;
        if (active.nodeKey === '__hub__') {
          return { ...old, layout: { ...(old.layout || {}), hub: nextPt, nodes: old.layout?.nodes || {}, detachedAgentIds: old.layout?.detachedAgentIds || [] } };
        }
        return {
          ...old,
          layout: {
            ...(old.layout || {}),
            hub: old.layout?.hub || { x: 0, y: 0 },
            nodes: { ...(old.layout?.nodes || {}), [active.nodeKey]: nextPt },
            detachedAgentIds: old.layout?.detachedAgentIds || [],
          },
        };
      });
    } else if (active.type === 'connect') {
      const worldPt = screenToWorld(e.clientX, e.clientY);
      setConnectingLine({ cursorWorld: worldPt });
      const hitEl = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('[data-orch-node]');
      const hitId = hitEl?.getAttribute?.('data-orch-node') || '';
      setHoverTargetId(hitId && hitId !== '__hub__' ? hitId : '');
    }
  };

  const handleViewportPointerUp = e => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    if (active.type === 'node' && !active.moved) {
      if (active.nodeKey === '__hub__') setSelected({ kind: 'hub' });
      else setSelected({ kind: 'agent', id: active.nodeKey });
    } else if (active.type === 'connect') {
      const hitEl = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('[data-orch-node]');
      const hitId = hitEl?.getAttribute?.('data-orch-node') || '';
      if (hitId && hitId !== '__hub__' && agentsById[hitId]) {
        connectAgent(hitId);
      }
      setConnectingLine(null);
      setHoverTargetId('');
    }
    dragRef.current = null;
  };

  // Helpers to update draft route / policy
  const updateRoute = (routeId, patch) => {
    setDraft(old => {
      if (!old) return old;
      return {
        ...old,
        routes: (old.routes || []).map(r => (r.id === routeId ? (typeof patch === 'function' ? patch(r) : { ...r, ...patch }) : r)),
      };
    });
  };

  const updatePolicy = patch => {
    setDraft(old => {
      if (!old) return old;
      return { ...old, policy: { ...(old.policy || {}), ...patch } };
    });
  };

  const compiledGuide = React.useMemo(() => (
    buildOrchestratorHubGuide({ orchestrator: draft, routes, agentsById, providersById })
  ), [draft, routes, agentsById, providersById]);

  const activeRoute = selected.kind === 'route' ? routes.find(r => r.id === selected.id) || null : null;
  const activeAgent = selected.kind === 'agent' ? agentsById[selected.id] || null : null;
  const activeAgentRoute = activeAgent ? routeByAgentId.get(activeAgent.id) || null : null;

  const intensityMeta = ORCHESTRATOR_INTENSITY_META[draft?.intensity || 'standard'] || ORCHESTRATOR_INTENSITY_META.standard;
  const taskMeta = ORCHESTRATOR_TASK_META[draft?.taskType || 'general'] || ORCHESTRATOR_TASK_META.general;
  const allowWrite = draft?.policy?.allowWrite !== false;

  const agyEngine = engines.find(e => e.id === 'agy' || e.engine === 'agy');
  const agyModelOptions = React.useMemo(() => {
    const cfgOpt = (agyEngine?.configOptions || []).find(o => o?.id === 'model' && Array.isArray(o.options));
    if (cfgOpt?.options?.length) return cfgOpt.options.map(c => ({ value: c.value, label: c.name || c.value }));
    return (agyEngine?.models || []).map(m => ({ value: m.modelId || m.id, label: m.name || m.modelId || m.id })).filter(m => m.value);
  }, [agyEngine]);

  const hubEngineChoices = React.useMemo(() => buildEngineChoices({ engines, providers }), [engines, providers]);
  const hubModelCatalog = React.useMemo(() => getModelOptionsForChoice({
    engine: draft?.hubEngine || 'agy',
    providerId: draft?.hubProviderId || '',
    engines,
    providers,
  }), [draft?.hubEngine, draft?.hubProviderId, engines, providers]);
  const hubReasoningCatalog = React.useMemo(() => getReasoningOptionsForSelection({
    engine: draft?.hubEngine || 'agy',
    providerId: draft?.hubProviderId || '',
    model: draft?.hubModel || '',
    engines,
    providers,
  }), [draft?.hubEngine, draft?.hubProviderId, draft?.hubModel, engines, providers]);

  const hubModelLabel = formatHubTargetLabel({
    engine: draft?.hubEngine || 'agy',
    providerId: draft?.hubProviderId || '',
    model: draft?.hubModel || '',
    providers,
  });

  const renderRouteInspector = route => {
    const targetAgent = agentsById[route.targetAgentId];
    if (!targetAgent) return null;
    const isBlockedByPolicy = !allowWrite && targetAgent.capability === 'write';
    const eMeta = ENGINE_META[targetAgent.engine] || ENGINE_META.openai;
    const cMeta = CAPABILITY_META[targetAgent.capability] || CAPABILITY_META.readonly;
    const ov = route.override || {};
    const provModels = targetAgent.engine === 'openai'
      ? (providersById[targetAgent.providerId]?.models || [])
      : [];
    const codexEng = engines.find(e => e.engine === 'codex');
    const suggModels = targetAgent.engine === 'codex'
      ? (codexEng?.models || []).map(m => (typeof m === 'string' ? m : (m.id || m.slug))).filter(Boolean)
      : targetAgent.engine === 'agy'
        ? agyModelOptions.map(m => m.value)
        : provModels;

    const addKeyword = raw => {
      const k = String(raw || '').trim();
      if (!k) return;
      updateRoute(route.id, r => ({
        ...r,
        triggerKeywords: [...new Set([...(r.triggerKeywords || []), k])].slice(0, 16),
      }));
      setKeywordDraft('');
    };

    return h('div', { className: 'orch-insp-body', 'data-orch-route-inspector': route.id },
      h('div', { className: 'orch-insp-route-crumb' },
        h('span', { className: 'orch-crumb-hub' }, '中枢'),
        h('span', { className: 'orch-crumb-arrow' }, '──→'),
        h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
        h('strong', null, targetAgent.name),
        h('span', { className: `orch-cap-pill ${targetAgent.capability}` }, cMeta.short)),
      isBlockedByPolicy ? h('div', { className: 'orch-insp-warn' },
        '当前编排器已开启「严格只读模式（禁止编码写入）」，此连线在运行时会被代码层硬拦截，不会暴露给中枢。如需启用请在「中枢设置」打开允许编码。') : null,
      h('div', { className: 'orch-tpl-strip' },
        h('span', { className: 'orch-insp-sub' }, '快填模板：'),
        ROUTE_WHEN_TEMPLATES.map(tpl => h('button', {
          key: tpl.key,
          type: 'button',
          className: 'rl-tag-chip',
          onClick: () => updateRoute(route.id, {
            label: tpl.routeLabel,
            priority: tpl.priority,
            executionMode: tpl.executionMode,
            whenToUse: tpl.whenToUse,
            whenNotToUse: tpl.whenNotToUse,
            triggerKeywords: tpl.triggerKeywords,
          }),
        }, tpl.label))),
      h('div', { className: 'orch-form-row-inline' },
        h('label', { className: 'wb-field', style: { flex: 1 } }, '连线名称（显示在画布中点）',
          h('input', {
            className: 'wb-input',
            'data-route-label-input': '1',
            value: route.label || '',
            placeholder: '如：代码实现 / 线上排查',
            onChange: e => updateRoute(route.id, { label: e.target.value }),
          })),
        h('label', { className: 'orch-switch-inline' },
          h('input', {
            type: 'checkbox',
            'data-route-enabled-toggle': '1',
            checked: route.enabled !== false,
            onChange: e => updateRoute(route.id, { enabled: e.target.checked }),
          }),
          h('span', null, route.enabled !== false ? '启用' : '停用'))),
      h('div', { className: 'wb-field' }, '路由优先级',
        h('div', { className: 'wb-segmented' },
          ['primary', 'secondary', 'fallback'].map(p => h('button', {
            key: p,
            type: 'button',
            className: `wb-seg-btn ${(route.priority || 'primary') === p ? 'active' : ''}`,
            title: ROUTE_PRIORITY_META[p].desc,
            onClick: () => updateRoute(route.id, { priority: p }),
          }, ROUTE_PRIORITY_META[p].label)))),
      h('div', { className: 'wb-field' }, '执行时机',
        h('div', { className: 'wb-segmented' },
          ['parallel', 'sequential', 'after-code'].map(m => h('button', {
            key: m,
            type: 'button',
            className: `wb-seg-btn ${(route.executionMode || 'parallel') === m ? 'active' : ''}`,
            title: ROUTE_EXECUTION_META[m].desc,
            onClick: () => updateRoute(route.id, { executionMode: m }),
          }, ROUTE_EXECUTION_META[m].label)))),
      h('label', { className: 'wb-field' }, '何时调用此专精（核心路由规则）',
        h('textarea', {
          className: 'wb-input orch-insp-ta',
          rows: 3,
          'data-route-when-input': '1',
          placeholder: '描述哪些任务必须分派给这个专精，例如：涉及后端 Java/SQL 实现、重构与单测…',
          value: route.whenToUse || '',
          onChange: e => updateRoute(route.id, { whenToUse: e.target.value }),
        })),
      h('label', { className: 'wb-field' }, '何时禁止调用（避免中枢误派）',
        h('textarea', {
          className: 'wb-input orch-insp-ta',
          rows: 2,
          'data-route-when-not-input': '1',
          placeholder: '例如：仅方案讨论、纯只读排查或线上生产操作…',
          value: route.whenNotToUse || '',
          onChange: e => updateRoute(route.id, { whenNotToUse: e.target.value }),
        })),
      h('div', { className: 'wb-field' }, '触发关键词（回车添加）',
        h('div', { className: 'orch-kw-box' },
          (route.triggerKeywords || []).map(kw => h('span', { key: kw, className: 'orch-kw-chip' },
            kw,
            h('button', {
              type: 'button',
              'aria-label': `移除 ${kw}`,
              onClick: () => updateRoute(route.id, r => ({ ...r, triggerKeywords: (r.triggerKeywords || []).filter(x => x !== kw) })),
            }, '×'))),
          h('input', {
            className: 'orch-kw-input',
            placeholder: '输入关键词回车…',
            value: keywordDraft,
            onChange: e => setKeywordDraft(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter' || e.key === ',') {
                e.preventDefault();
                addKeyword(keywordDraft);
              }
            },
          }))),
      h('div', { className: 'orch-insp-section' },
        h('div', { className: 'orch-insp-sec-title' },
          h('strong', null, '本路线强度覆写'),
          h('span', null, '留空继承专精默认，免复制角色')),
        h('label', { className: 'wb-field' }, '覆写模型（可选）',
          h('input', {
            className: 'wb-input',
            list: `orch-ov-models-${route.id}`,
            placeholder: targetAgent.model ? `继承默认：${targetAgent.model}` : '继承专精默认模型',
            value: ov.model || '',
            onChange: e => updateRoute(route.id, r => ({ ...r, override: { ...(r.override || {}), model: e.target.value } })),
          }),
          h('datalist', { id: `orch-ov-models-${route.id}` }, suggModels.map(m => h('option', { key: m, value: m })))),
        h('div', { className: 'orch-form-grid-2' },
          h('label', { className: 'wb-field' }, '覆写思考强度',
            h('select', {
              className: 'wb-input',
              'data-route-override-effort': '1',
              value: ov.reasoningEffort || '',
              onChange: e => updateRoute(route.id, r => ({ ...r, override: { ...(r.override || {}), reasoningEffort: e.target.value } })),
            },
            h('option', { value: '' }, targetAgent.reasoningEffort ? `继承 (${targetAgent.reasoningEffort})` : '继承默认'),
            ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(lv => h('option', { key: lv, value: lv }, lv)))),
          h('label', { className: 'wb-field' }, '覆写超时（秒）',
            h('input', {
              type: 'number',
              className: 'wb-input',
              'data-route-override-timeout': '1',
              min: 20,
              max: 900,
              placeholder: `继承 ${targetAgent.timeoutSec || 240}s`,
              value: ov.timeoutSec ?? '',
              onChange: e => {
                const raw = e.target.value;
                updateRoute(route.id, r => ({
                  ...r,
                  override: { ...(r.override || {}), timeoutSec: raw === '' ? null : Number(raw) },
                }));
              },
            }))),
        h('label', { className: 'wb-field' }, '会话复用策略',
          h('select', {
            className: 'wb-input',
            value: route.newSessionPolicy || 'inherit',
            onChange: e => updateRoute(route.id, { newSessionPolicy: e.target.value }),
          },
          h('option', { value: 'inherit' }, '继承编排器/专精默认'),
          h('option', { value: 'reuse' }, '同中枢复用（推荐省 Token）'),
          h('option', { value: 'ephemeral' }, '每次新建隔离会话')))),
      h('label', { className: 'wb-field' }, '派单注意事项（注入协议）',
        h('textarea', {
          className: 'wb-input orch-insp-ta',
          rows: 2,
          placeholder: '如：跨仓库必须显式传 cwd，汇报中附带验证命令与结果…',
          value: route.notes || '',
          onChange: e => updateRoute(route.id, { notes: e.target.value }),
        })),
      h('div', { className: 'orch-insp-actions' },
        h('button', { type: 'button', className: 'wb-btn wb-btn-subtle wb-btn-sm', onClick: () => disconnectRoute(route.id, false) }, '仅断开连线'),
        h('button', { type: 'button', className: 'wb-btn wb-btn-sm rl-danger-btn', onClick: () => disconnectRoute(route.id, true) }, '断开并移出画布')));
  };

  const renderHubInspector = () => h('div', { className: 'orch-insp-body', 'data-orch-hub-inspector': '1' },
    h('label', { className: 'wb-field' }, '编排器名称',
      h('input', {
        className: 'wb-input',
        'data-orch-name-input': '1',
        value: draft.name || '',
        placeholder: '如：深度攻坚 / 标准研发 / 只读巡检',
        onChange: e => setDraft(old => ({ ...old, name: e.target.value })),
      })),
    h('label', { className: 'wb-field' }, '适用任务简介',
      h('input', {
        className: 'wb-input',
        value: draft.description || '',
        placeholder: '说明这个编排器适合哪类任务场景…',
        onChange: e => setDraft(old => ({ ...old, description: e.target.value })),
      })),
    h('div', { className: 'wb-field' }, '强度等级',
      h('div', { className: 'wb-segmented' },
        ['light', 'standard', 'heavy'].map(lv => h('button', {
          key: lv,
          type: 'button',
          className: `wb-seg-btn ${draft.intensity === lv ? 'active' : ''}`,
          'data-orch-intensity': lv,
          title: ORCHESTRATOR_INTENSITY_META[lv].desc,
          onClick: () => setDraft(old => ({ ...old, intensity: lv })),
        }, ORCHESTRATOR_INTENSITY_META[lv].label)))),
    h('div', { className: 'orch-form-grid-2' },
      h('label', { className: 'wb-field' }, '任务类型',
        h('select', {
          className: 'wb-input',
          value: draft.taskType || 'general',
          onChange: e => setDraft(old => ({ ...old, taskType: e.target.value })),
        },
        Object.entries(ORCHESTRATOR_TASK_META).map(([k, v]) => h('option', { key: k, value: k }, v.label)))),
      h('div', { className: 'orch-flag-row' },
        h('label', { className: 'rl-global-check', style: { padding: 0 } },
          h('input', { type: 'checkbox', checked: Boolean(draft.isDefault), onChange: e => setDraft(old => ({ ...old, isDefault: e.target.checked })) }),
          h('span', null, '默认')),
        h('label', { className: 'rl-global-check', style: { padding: 0 } },
          h('input', { type: 'checkbox', checked: Boolean(draft.pinned), onChange: e => setDraft(old => ({ ...old, pinned: e.target.checked })) }),
          h('span', null, '置顶')))),
    h('div', { className: 'orch-insp-section' },
      h('div', { className: 'orch-insp-sec-title' },
        h('strong', null, '默认中枢模型'),
        h('span', null, '新建对话选中时自动填入')),
      h('label', { className: 'wb-field' }, '中枢引擎',
        h('select', {
          className: 'wb-input',
          value: normalizeEngineKey(draft.hubEngine, draft.hubProviderId || providers[0]?.id || ''),
          onChange: e => {
            const { engine, providerId } = parseEngineKey(e.target.value);
            if (engine === 'openai') {
              const p = providersById[providerId];
              setDraft(old => ({ ...old, hubEngine: 'openai', hubProviderId: providerId, hubModel: p?.defaultModel || '', hubReasoningEffort: '' }));
            } else {
              setDraft(old => ({ ...old, hubEngine: engine, hubProviderId: '', hubModel: '', hubReasoningEffort: '' }));
            }
          },
        },
        hubEngineChoices.map(ch => h('option', { key: ch.key, value: ch.key }, ch.label)))),
      h('div', { className: 'orch-form-grid-2' },
        h('label', { className: 'wb-field' }, '默认模型',
          (() => {
            const seen = new Set(hubModelCatalog.options.map(m => m.value));
            const curVal = String(draft.hubModel || '').trim();
            const hasCur = !curVal || seen.has(curVal);
            return h('select', {
              className: 'wb-input',
              'aria-label': '选择默认中枢模型',
              value: curVal,
              onChange: e => setDraft(old => ({ ...old, hubModel: e.target.value })),
            },
            h('option', { value: '' }, hubModelCatalog.defaultModel
              ? `默认（${hubModelCatalog.defaultModel}）`
              : '默认模型'),
            !hasCur ? h('option', { value: curVal }, `${curVal}（当前值）`) : null,
            hubModelCatalog.options.map(m => h('option', { key: m.value, value: m.value }, m.label && m.label !== m.value ? `${m.label} (${m.value})` : m.value)));
          })()),
        h('label', { className: 'wb-field' }, '默认思考强度',
          h('select', {
            className: 'wb-input',
            value: draft.hubReasoningEffort || '',
            onChange: e => setDraft(old => ({ ...old, hubReasoningEffort: e.target.value })),
          },
          h('option', { value: '' }, hubReasoningCatalog.defaultValue ? `默认 (${hubReasoningCatalog.defaultValue})` : '默认'),
          hubReasoningCatalog.options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label)))))),
    h('div', { className: 'orch-insp-section' },
      h('div', { className: 'orch-insp-sec-title' },
        h('strong', null, '全局执行与安全策略')),
      h('div', { className: 'wb-field' }, '委派模式',
        h('div', { className: 'wb-segmented' },
          h('button', {
            type: 'button',
            className: `wb-seg-btn ${(draft.policy?.delegationMode || 'strict-delegate') === 'strict-delegate' ? 'active' : ''}`,
            onClick: () => updatePolicy({ delegationMode: 'strict-delegate' }),
          }, '严格委派'),
          h('button', {
            type: 'button',
            className: `wb-seg-btn ${draft.policy?.delegationMode === 'hybrid' ? 'active' : ''}`,
            onClick: () => updatePolicy({ delegationMode: 'hybrid' }),
          }, '混合直做'))),
      h('label', { className: 'rl-global-check', style: { padding: '2px 0' } },
        h('input', {
          type: 'checkbox',
          'data-orch-allow-write': '1',
          checked: allowWrite,
          onChange: e => updatePolicy({ allowWrite: e.target.checked }),
        }),
        h('span', null, '允许编码写入类专精（关闭则硬拦截写任务）')),
      h('label', { className: 'rl-global-check', style: { padding: '2px 0' } },
        h('input', {
          type: 'checkbox',
          checked: Boolean(draft.policy?.requireReviewStep),
          onChange: e => updatePolicy({ requireReviewStep: e.target.checked }),
        }),
        h('span', null, '要求编码完成后触发独立代码审查')),
      h('div', { className: 'orch-form-grid-2' },
        h('label', { className: 'wb-field' }, '摘要预算（字）',
          h('input', {
            type: 'number',
            className: 'wb-input',
            min: 500,
            max: 20000,
            step: 500,
            value: draft.policy?.summaryMaxChars || 3500,
            onChange: e => updatePolicy({ summaryMaxChars: Number(e.target.value) || 3500 }),
          })),
        h('label', { className: 'wb-field' }, '只读并发上限',
          h('input', {
            type: 'number',
            className: 'wb-input',
            min: 1,
            max: 12,
            value: draft.policy?.maxConcurrentReadonly || 4,
            onChange: e => updatePolicy({ maxConcurrentReadonly: Number(e.target.value) || 4 }),
          }))),
      h('div', { className: 'orch-form-grid-2' },
        h('label', { className: 'wb-field' }, '默认超时（秒）',
          h('input', {
            type: 'number',
            className: 'wb-input',
            min: 20,
            max: 900,
            value: draft.policy?.defaultTimeoutSec || 240,
            onChange: e => updatePolicy({ defaultTimeoutSec: Number(e.target.value) || 240 }),
          })),
        h('label', { className: 'wb-field' }, '默认会话策略',
          h('select', {
            className: 'wb-input',
            value: draft.policy?.sessionReuseDefault || 'reuse',
            onChange: e => updatePolicy({ sessionReuseDefault: e.target.value }),
          },
          h('option', { value: 'reuse' }, '复用（省 Token）'),
          h('option', { value: 'ephemeral' }, '每次新建'),
          h('option', { value: 'inherit' }, '随专精')))),
      h('label', { className: 'wb-field' }, '额外中枢补充指令（可选）',
        h('textarea', {
          className: 'wb-input orch-insp-ta',
          rows: 3,
          placeholder: '追加给中枢模型的特殊分工原则、风险偏好或汇报要求…',
          value: draft.hubSystemPrompt || '',
          onChange: e => setDraft(old => ({ ...old, hubSystemPrompt: e.target.value })),
        }))));

  const renderAgentInspector = agent => {
    const r = activeAgentRoute;
    const eMeta = ENGINE_META[agent.engine] || ENGINE_META.openai;
    const cMeta = CAPABILITY_META[agent.capability] || CAPABILITY_META.readonly;
    const boundMcps = (agent.mcpServerIds || []).map(id => mcpById[id]?.name).filter(Boolean);
    return h('div', { className: 'orch-insp-body', 'data-orch-agent-inspector': agent.id },
      h('div', { className: 'orch-insp-agent-head' },
        h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.label),
        h('span', { className: `orch-cap-pill ${agent.capability}` }, cMeta.label)),
      h('h3', { style: { margin: '2px 0', fontSize: 15 } }, agent.name),
      h('p', { className: 'orch-insp-sub', style: { margin: 0, lineHeight: 1.5 } }, agent.description || '暂无职责简介'),
      h('div', { className: 'orch-insp-kv' },
        h('div', null, h('span', null, '默认模型'), h('code', null, agent.model || (agent.providerId ? providersById[agent.providerId]?.defaultModel : '') || '默认')),
        h('div', null, h('span', null, '默认思考'), h('code', null, agent.reasoningEffort || '默认')),
        h('div', null, h('span', null, '默认超时'), h('code', null, `${agent.timeoutSec || 240}s`)),
        h('div', null, h('span', null, '绑定 MCP'), h('code', null, boundMcps.length ? boundMcps.join(', ') : '无'))),
      h('div', { className: 'orch-insp-actions-col' },
        r
          ? h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', onClick: () => setSelected({ kind: 'route', id: r.id }) }, `编辑连线规则「${r.label}」→`)
          : h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', 'data-orch-connect-selected': agent.id, onClick: () => connectAgent(agent.id) }, '连接到中枢模型'),
        h('button', { type: 'button', className: 'wb-btn wb-btn-subtle wb-btn-sm', onClick: () => onJumpToAgent?.(agent.id) }, '在「专精角色」中完整编辑'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-sm rl-danger-btn',
          onClick: () => (r ? disconnectRoute(r.id, true) : removeDetachedAgent(agent.id)),
        }, '从画布移除')));
  };

  if (!draft) return null;

  const isFocusRoute = selected.kind === 'route' ? selected.id : '';
  const isFocusAgent = selected.kind === 'agent' ? selected.id : '';
  const edgeGeometries = routes
    .filter(r => r && agentsById[r.targetAgentId])
    .map(r => {
      const targetPos = nodePositions[r.targetAgentId] || { x: 320, y: 0 };
      const geo = buildEdgePath(hubPos, targetPos);
      const agent = agentsById[r.targetAgentId];
      const blocked = !allowWrite && agent.capability === 'write';
      const disabled = r.enabled === false;
      const tone = (blocked || disabled) ? 'disabled' : (agent.capability === 'write' ? 'write' : 'readonly');
      return { route: r, agent, geo, blocked, disabled, tone };
    });

  return h('div', { className: 'orch-canvas-shell', 'data-orch-canvas-shell': '1' },
    h('div', { className: 'orch-stage' },
      h('div', { className: 'orch-canvas-toolbar' },
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-subtle wb-btn-sm',
          'data-orch-add-node': '1',
          title: '从专精库添加或现场新建专精模型放入画布',
          onClick: () => setAddModalOpen(true),
        }, unaddedCount > 0 ? `+ 专精 (${unaddedCount})` : '+ 专精'),
        h('button', {
          type: 'button',
          className: `wb-btn wb-btn-sm ${connectMode ? 'wb-btn-primary' : 'wb-btn-subtle'}`,
          'data-orch-connect-mode': '1',
          title: '开启后点击画布上未连接的专精节点即可直接连线到中枢',
          onClick: () => setConnectMode(v => !v),
        }, connectMode ? '退出连线' : '连线'),
        h('button', { type: 'button', className: 'wb-btn wb-btn-subtle wb-btn-sm', 'data-orch-autolayout': '1', title: '自动按角色类型排布星型画布', onClick: handleAutoLayout }, '排布'),
        h('button', { type: 'button', className: 'wb-btn wb-btn-subtle wb-btn-sm', title: '居中并适应全部节点', onClick: () => fitView() }, '适应'),
        h('div', { className: 'orch-zoom-group' },
          h('button', { type: 'button', className: 'wb-icon-btn', 'aria-label': '缩小画布', onClick: () => setCamera(o => ({ ...o, scale: clamp(o.scale / 1.15, 0.35, 1.8) })) }, '−'),
          h('span', { className: 'orch-zoom-val' }, `${Math.round(camera.scale * 100)}%`),
          h('button', { type: 'button', className: 'wb-icon-btn', 'aria-label': '放大画布', onClick: () => setCamera(o => ({ ...o, scale: clamp(o.scale * 1.15, 0.35, 1.8) })) }, '+')),
        h('button', { type: 'button', className: 'wb-btn wb-btn-subtle wb-btn-sm', 'data-orch-preview-btn': '1', title: '预览由当前画布实时编译的中枢调度协议', onClick: () => setPreviewOpen(true) }, '协议预览'),
        h('div', { className: 'st-spacer' }),
        dirty ? h('span', { className: 'orch-dirty-pill' }, '未保存') : null,
        draft.id ? h('button', { type: 'button', className: 'wb-ghost-btn', disabled: busy, onClick: () => onClone?.(draft) }, '克隆') : null,
        draft.id ? h('button', { type: 'button', className: 'wb-ghost-btn rl-danger-btn', disabled: busy, onClick: () => onDelete?.(draft) }, '删除') : null,
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          'data-orch-save': '1',
          disabled: busy || !String(draft.name || '').trim(),
          onClick: () => onSave?.(draft),
        }, busy ? '保存中…' : '保存')),
      connectMode ? h('div', { className: 'orch-connect-banner' }, '连线模式已开启：请点击任意「未连线」的专精节点连接到中枢（再次点击「退出连线」结束）') : null,
      h('div', {
        ref: viewportRef,
        className: `orch-viewport ${connectMode ? 'connecting' : ''}`,
        'data-orch-viewport': '1',
        onPointerDown: handleViewportPointerDown,
        onPointerMove: handleViewportPointerMove,
        onPointerUp: handleViewportPointerUp,
        onPointerCancel: handleViewportPointerUp,
      },
      h('div', {
        className: 'orch-world',
        style: { transform: `translate(${Math.round(camera.x)}px, ${Math.round(camera.y)}px) scale(${camera.scale})`, transformOrigin: '0 0' },
      },
      // SVG edge layer
      h('svg', { className: 'orch-edge-svg', width: 1, height: 1 },
        h('defs', null,
          h('marker', { id: 'orch-arr-readonly', markerWidth: 9, markerHeight: 9, refX: 8, refY: 4.5, orient: 'auto' },
            h('path', { d: 'M0,1 L8,4.5 L0,8 Z', fill: 'var(--orch-ro-color, #0d9488)' })),
          h('marker', { id: 'orch-arr-write', markerWidth: 9, markerHeight: 9, refX: 8, refY: 4.5, orient: 'auto' },
            h('path', { d: 'M0,1 L8,4.5 L0,8 Z', fill: 'var(--orch-wr-color, #d97706)' })),
          h('marker', { id: 'orch-arr-disabled', markerWidth: 9, markerHeight: 9, refX: 8, refY: 4.5, orient: 'auto' },
            h('path', { d: 'M0,1 L8,4.5 L0,8 Z', fill: 'var(--ink-4, #94a3b8)' }))),
        edgeGeometries.map(({ route, geo, tone }) => {
          const isSel = isFocusRoute === route.id || isFocusAgent === route.targetAgentId;
          const isDim = Boolean((isFocusRoute || isFocusAgent) && !isSel);
          const strokeW = isSel ? 3.2 : (route.priority === 'primary' ? 2.4 : 1.7);
          const dash = tone === 'disabled' ? '6 5' : (route.priority === 'fallback' ? '7 4' : (route.priority === 'secondary' ? 'none' : 'none'));
          return h('g', {
            key: route.id,
            className: `orch-edge-g tone-${tone} ${isSel ? 'selected' : ''} ${isDim ? 'dimmed' : ''}`,
          },
          h('path', {
            d: geo.d,
            className: 'orch-edge-hit',
            fill: 'none',
            stroke: 'transparent',
            strokeWidth: 20,
            onClick: e => { e.stopPropagation(); setSelected({ kind: 'route', id: route.id }); },
          }),
          h('path', {
            d: geo.d,
            fill: 'none',
            className: `orch-edge-path tone-${tone}`,
            strokeWidth: strokeW,
            strokeDasharray: dash,
            markerEnd: `url(#orch-arr-${tone})`,
          }));
        }),
        connectingLine ? h('path', {
          d: buildDraftPath(hubPos, connectingLine.cursorWorld),
          fill: 'none',
          className: 'orch-edge-draft',
          strokeWidth: 2.2,
          strokeDasharray: '6 5',
        }) : null),
      // Edge midpoint pill overlays
      edgeGeometries.map(({ route, geo, tone, blocked, disabled }) => {
        const isSel = isFocusRoute === route.id || isFocusAgent === route.targetAgentId;
        const isDim = Boolean((isFocusRoute || isFocusAgent) && !isSel);
        const execMeta = ROUTE_EXECUTION_META[route.executionMode] || null;
        const ovEffort = route.override?.reasoningEffort || '';
        return h('button', {
          key: `pill-${route.id}`,
          type: 'button',
          'data-orch-edge-pill': route.id,
          className: `orch-edge-pill tone-${tone} ${isSel ? 'selected' : ''} ${isDim ? 'dimmed' : ''}`,
          style: { left: `${geo.midX}px`, top: `${geo.midY}px` },
          onClick: e => { e.stopPropagation(); setSelected({ kind: 'route', id: route.id }); },
        },
        h('span', { className: 'orch-edge-pill-lbl' }, route.label || '委派'),
        blocked ? h('span', { className: 'orch-edge-pill-tag lock' }, '只读拦截') : null,
        (!blocked && disabled) ? h('span', { className: 'orch-edge-pill-tag' }, '停用') : null,
        (!blocked && !disabled && route.priority === 'fallback') ? h('span', { className: 'orch-edge-pill-tag' }, '兜底') : null,
        (!blocked && !disabled && execMeta?.sym) ? h('span', { className: 'orch-edge-pill-tag', title: execMeta.label }, execMeta.sym) : null,
        (!blocked && !disabled && ovEffort) ? h('span', { className: 'orch-edge-pill-tag ov' }, ovEffort) : null);
      }),
      // Center Hub Node
      h('article', {
        className: `orch-node-hub ${intensityMeta.cls} ${selected.kind === 'hub' ? 'selected' : ''}`,
        'data-orch-node': '__hub__',
        style: { left: `${hubPos.x - HUB_W / 2}px`, top: `${hubPos.y - HUB_H / 2}px`, width: `${HUB_W}px`, height: `${HUB_H}px` },
        onPointerDown: e => startNodeDrag(e, '__hub__'),
      },
      h('div', { className: 'orch-node-top' },
        h('span', { className: `orch-int-pill ${intensityMeta.cls}` }, intensityMeta.label),
        h('span', { className: 'orch-node-meta' }, taskMeta.short),
        h('span', { className: `orch-node-meta ${allowWrite ? 'ok' : 'lock'}` }, allowWrite ? '允许写' : '仅只读')),
      h('div', { className: 'orch-node-title' }, draft.name || '未命名编排器'),
      h('div', { className: 'orch-node-model' }, hubModelLabel, draft.hubReasoningEffort ? ` · ${draft.hubReasoningEffort}` : ''),
      h('div', { className: 'orch-node-foot' },
        h('span', null, draft.policy?.delegationMode === 'hybrid' ? '混合直做' : '严格委派'),
        h('span', null, `${routes.filter(r => r.enabled !== false && (!allowWrite ? agentsById[r.targetAgentId]?.capability !== 'write' : true)).length} 条生效路由`)),
      // 4 Drag-to-connect handles
      ['left', 'right', 'top', 'bottom'].map(side => h('span', {
        key: side,
        className: `orch-handle orch-handle-${side}`,
        'data-orch-handle': side,
        title: '按住拖到任意专精节点创建连线规则',
        onPointerDown: startHandleConnect,
      }))),
      // Specialist Satellite Nodes
      canvasAgentIds.map(aid => {
        const agent = agentsById[aid];
        if (!agent) return null;
        const pos = nodePositions[aid] || { x: 320, y: 0 };
        const route = routeByAgentId.get(aid) || null;
        const eMeta = ENGINE_META[agent.engine] || ENGINE_META.openai;
        const cMeta = CAPABILITY_META[agent.capability] || CAPABILITY_META.readonly;
        const effModel = route?.override?.model || agent.model || (agent.providerId ? providersById[agent.providerId]?.defaultModel : '') || '默认';
        const effEffort = route?.override?.reasoningEffort || agent.reasoningEffort || '';
        const hasOverride = Boolean(route?.override?.model || route?.override?.reasoningEffort || route?.override?.timeoutSec);
        const isSel = isFocusAgent === aid || (route && isFocusRoute === route.id);
        const isDim = Boolean((isFocusRoute || isFocusAgent) && !isSel);
        const isDropTarget = hoverTargetId === aid && connectingLine;
        const isBlocked = route && !allowWrite && agent.capability === 'write';
        return h('article', {
          key: aid,
          className: `orch-node-agent cap-${agent.capability} ${route ? 'connected' : 'detached'} ${isBlocked ? 'blocked' : ''} ${isSel ? 'selected' : ''} ${isDim ? 'dimmed' : ''} ${isDropTarget ? 'drop-target' : ''}`,
          'data-orch-node': aid,
          style: { left: `${pos.x - NODE_W / 2}px`, top: `${pos.y - NODE_H / 2}px`, width: `${NODE_W}px`, height: `${NODE_H}px` },
          onPointerDown: e => startNodeDrag(e, aid),
        },
        h('div', { className: 'orch-node-top' },
          h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
          h('span', { className: `orch-cap-pill ${agent.capability}` }, cMeta.short),
          hasOverride ? h('span', { className: 'orch-ov-dot', title: '本路线已覆写模型/思考强度/超时' }, '⚡覆写') : null),
        h('div', { className: 'orch-node-title' }, agent.name),
        h('div', { className: 'orch-node-model', title: effModel }, `${effModel}${effEffort ? ` · ${effEffort}` : ''}`),
        h('div', { className: 'orch-node-foot' },
          route
            ? h(React.Fragment, null,
                h('span', null, `${(agent.mcpServerIds || []).length} MCP`),
                h('span', null, `${route.override?.timeoutSec || agent.timeoutSec || 240}s`))
            : h('button', {
                type: 'button',
                className: 'orch-mini-connect-btn',
                'data-orch-mini-connect': aid,
                onClick: e => { e.stopPropagation(); connectAgent(aid); },
              }, '+ 连接到中枢')));
      })),
      // Empty hint strip
      !canvasAgentIds.length ? h('div', { className: 'orch-canvas-hint' },
        '点击左上角「+ 添加专精」将专精模型放入画布，然后从中枢边缘圆点拖线或点击「连接到中枢」配置调度规则') : h('div', { className: 'orch-canvas-legend' },
        h('span', { className: 'lg-ro' }, '只读调研线'),
        h('span', { className: 'lg-wr' }, '编码执行线'),
        h('span', { className: 'lg-off' }, '停用/拦截'),
        h('span', null, 'Ctrl+滚轮缩放 · 拖节点排布 · 拖中枢圆点连线')))),
    // Right contextual inspector
    h('aside', { className: 'orch-inspector', 'data-orch-inspector': '1' },
      h('div', { className: 'orch-insp-tabs' },
        h('button', {
          type: 'button',
          className: `orch-insp-tab ${selected.kind === 'hub' ? 'active' : ''}`,
          onClick: () => setSelected({ kind: 'hub' }),
        }, '中枢设置'),
        activeRoute ? h('button', {
          type: 'button',
          className: 'orch-insp-tab active',
          onClick: () => setSelected({ kind: 'route', id: activeRoute.id }),
        }, '连线规则') : null,
        activeAgent ? h('button', {
          type: 'button',
          className: 'orch-insp-tab active',
          onClick: () => setSelected({ kind: 'agent', id: activeAgent.id }),
        }, '专精节点') : null),
      activeRoute
        ? renderRouteInspector(activeRoute)
        : activeAgent
          ? renderAgentInspector(activeAgent)
          : renderHubInspector()),
    addModalOpen ? h(AddSpecialistModal, {
      existingIds: new Set(canvasAgentIds),
      agents,
      providers,
      engines,
      onAddExisting: placeNewAgentOnCanvas,
      onCreatedAgent: async (createdAgent, autoConn) => {
        await onRefreshMeta?.();
        placeNewAgentOnCanvas(createdAgent, autoConn);
      },
      onClose: () => setAddModalOpen(false),
    }) : null,
    previewOpen ? h(ProtocolPreviewModal, {
      guideText: compiledGuide,
      orchestratorName: draft.name,
      onClose: () => setPreviewOpen(false),
    }) : null);
}
