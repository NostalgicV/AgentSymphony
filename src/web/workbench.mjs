import * as React from 'react';
import { bridge, setOpenSessionHandler, subscribeEvents } from './bridge.mjs';
import { EpochApp, NewProjectModal } from './app.mjs';
import { ChatPane } from './chat-pane.mjs';
import { CommandPalette } from './command-palette.mjs';
import { RulesView } from './rules-view.mjs';
import { OrchestratorView } from './orchestrator-view.mjs';
import { ModelsSettingsPanel } from './models-settings.mjs';
import { MoveProjectModal } from './move-project-modal.mjs';
import { listWorkspaces, workspaceOf, workspaceIdentity } from '../core/workspaces.mjs';
import { useWorkspaceRepos, useMultiWorkspaceRepos } from './workspace-repos.mjs';
import { RepoManagerModal } from './repo-manager-modal.mjs';
import {
  DEFAULT_COMPOSER_MAX_LINES,
  MIN_COMPOSER_MAX_LINES,
  MAX_COMPOSER_MAX_LINES,
  normalizeComposerMaxLines,
} from './composer-drafts.mjs';
import { isLiveSessionKey } from '../shared/session-id.mjs';
import { resolveClientProjectRules, TRIGGER_META } from '../shared/rules-shared.mjs';
import { shortProviderBadge, ORCHESTRATOR_INTENSITY_META } from '../shared/orchestrator-shared.mjs';
import {
  normalizeEngineKey,
  parseEngineKey,
  buildEngineChoices,
  getModelOptionsForChoice,
  getReasoningOptionsForSelection,
} from '../shared/model-catalog.mjs';
import {
  buildBoardThreads,
  cleanCategoryIds,
  getCategories,
  getSessionCategoryIds,
  cleanRepos,
  workspaceCategoryKey,
  UNCATEGORIZED_ID,
  UNCATEGORIZED_META,
  UNASSIGNED_REPO_ID,
  UNASSIGNED_REPO_LABEL,
  hexToRgba,
} from '../shared/board-shared.mjs';
import { subscribeComposerDrafts, getComposerDraftIds, getComposerDraftTooltip, clearComposerDraft } from './composer-drafts.mjs';
import { BRAND_ICON_DATA_URL } from './brand-icon.mjs';

const h = React.createElement;

function baseLabel(p) {
  if (!p) return '未指定工作区';
  const parts = String(p).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || p;
}

function fmtRelativeTime(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}天`;
  const diffMon = Math.floor(diffDay / 30);
  return `${diffMon}个月`;
}

function RepoIcon() {
  return h('svg', {
    width: 12,
    height: 12,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.45,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    className: 'wb-repo-svg',
    'aria-hidden': true,
  },
  h('path', { d: 'M3 2.5h10v11H3z' }),
  h('path', { d: 'M3 10.5h10' }),
  h('path', { d: 'M6 5.5h4' }));
}

function RepoToggleIcon() {
  return h('svg', {
    width: 13,
    height: 13,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.45,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('path', { d: 'M2.5 4h11' }),
  h('path', { d: 'M5.5 8h8' }),
  h('path', { d: 'M5.5 12h8' }),
  h('circle', { cx: 3, cy: 8, r: 0.9, fill: 'currentColor' }),
  h('circle', { cx: 3, cy: 12, r: 0.9, fill: 'currentColor' }));
}

function FolderIcon({ open }) {
  const props = {
    className: `wb-ws-folder-icon ${open ? 'open' : ''}`,
    width: 14.5, height: 14.5, viewBox: '0 0 20 20',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  };
  if (open) {
    return h('svg', props,
      h('path', { d: 'M2.5 6A1.8 1.8 0 0 1 4.3 4.2h3.4l1.7 1.8h6.3A1.8 1.8 0 0 1 17.5 7.8v.7H4.4L2.5 15V6z' }),
      h('path', { d: 'M2.5 15l1.9-6.5h13.1L15.8 15a1.5 1.5 0 0 1-1.4 1H3.9a1.4 1.4 0 0 1-1.4-1z' }));
  }
  return h('svg', props,
    h('path', { d: 'M2.5 5.8A1.8 1.8 0 0 1 4.3 4h3.5l1.7 1.8h6.2a1.8 1.8 0 0 1 1.8 1.8v6.6A1.8 1.8 0 0 1 15.7 16H4.3a1.8 1.8 0 0 1-1.8-1.8V5.8z' }));
}

function BranchMiniIcon() {
  return h('svg', {
    className: 'wb-session-branch-icon',
    width: 12, height: 12, viewBox: '0 0 16 16',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('circle', { cx: 4.5, cy: 3.5, r: 1.5 }),
  h('circle', { cx: 4.5, cy: 12.5, r: 1.5 }),
  h('circle', { cx: 11.5, cy: 6.5, r: 1.5 }),
  h('path', { d: 'M4.5 5v6M4.5 11c0-2.5 7-1.5 7-3' }));
}

function DelegateMiniIcon() {
  return h('svg', {
    className: 'wb-session-del-icon',
    width: 11, height: 11, viewBox: '0 0 16 16',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('circle', { cx: 8, cy: 3.4, r: 1.5 }),
  h('circle', { cx: 3.6, cy: 12.4, r: 1.5 }),
  h('circle', { cx: 12.4, cy: 12.4, r: 1.5 }),
  h('path', { d: 'M8 4.9v2.4M8 7.3l-3.4 3.8M8 7.3l3.4 3.8' }));
}

function DraftMiniIcon() {
  return h('svg', {
    className: 'wb-session-draft-icon',
    width: 10, height: 10, viewBox: '0 0 16 16',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('path', { d: 'M11.6 2.3a1.5 1.5 0 0 1 2.1 2.1L5.8 12.3l-3 .8.8-3 8-7.8z' }));
}

function ChevronMiniIcon({ collapsed }) {
  return h('svg', {
    className: `wb-fork-caret ${collapsed ? 'collapsed' : ''}`,
    width: 11, height: 11, viewBox: '0 0 16 16',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('path', { d: 'M4.5 6.2 8 9.8l3.5-3.6' }));
}

function PlusMiniIcon() {
  return h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true },
    h('path', { d: 'M8 3.2v9.6M3.2 8h9.6' }));
}

function TrashIcon() {
  return h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M2.5 4.2h11M6 4.2V2.8a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.4' }),
    h('path', { d: 'M4.2 4.2l.6 8.8a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9l.6-8.8' }));
}

function MoveFolderIcon() {
  return h('svg', { width: 12.5, height: 12.5, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M2.5 5.5A1.5 1.5 0 0 1 4 4h3.5l1.5 1.7H16A1.5 1.5 0 0 1 17.5 7.2v7.3A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5V5.5z' }),
    h('path', { d: 'M8 10.7h4.5M10.7 8.8l2 1.9-2 1.9' }));
}

function SidebarToggleIcon({ collapsed }) {
  return h('svg', { width: 14.5, height: 14.5, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('rect', { x: 2.5, y: 3.5, width: 15, height: 13, rx: 2 }),
    h('path', { d: 'M7.2 3.5v13' }),
    collapsed
      ? h('path', { d: 'M10.5 7.8 12.8 10l-2.3 2.2' })
      : h('path', { d: 'M12.5 7.8 10.2 10l2.3 2.2' }));
}

function NavArrowIcon({ dir = 'back' }) {
  return h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    dir === 'back'
      ? h('path', { d: 'M12.2 5 7.2 10l5 5' })
      : h('path', { d: 'M7.8 5l5 5-5 5' }));
}

function BrandGlyph() {
  return h('img', {
    src: BRAND_ICON_DATA_URL,
    alt: 'AgentSymphony',
    className: 'wb-brand-icon-img',
    draggable: false,
  });
}

function NavIcon({ kind }) {
  const props = { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
  if (kind === 'home') {
    return h('svg', props,
      h('rect', { x: 2.5, y: 2.5, width: 6, height: 6, rx: 1.5 }),
      h('rect', { x: 11.5, y: 2.5, width: 6, height: 6, rx: 1.5 }),
      h('rect', { x: 2.5, y: 11.5, width: 6, height: 6, rx: 1.5 }),
      h('rect', { x: 11.5, y: 11.5, width: 6, height: 6, rx: 1.5 }));
  }
  if (kind === 'canvas') {
    return h('svg', props,
      h('circle', { cx: 5, cy: 5, r: 2 }),
      h('circle', { cx: 5, cy: 15, r: 2 }),
      h('circle', { cx: 15, cy: 10, r: 2 }),
      h('path', { d: 'M7 5.8c3 0 3.2 4.2 6 4.2M7 14.2c3 0 3.2-4.2 6-4.2' }));
  }
  if (kind === 'rules') {
    return h('svg', props,
      h('path', { d: 'M4.5 3.5h11a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15V5a1.5 1.5 0 0 1 1.5-1.5z' }),
      h('path', { d: 'M6.5 7.5h7M6.5 10.5h7M6.5 13.5h4.5' }));
  }
  if (kind === 'orchestrator') {
    return h('svg', props,
      h('circle', { cx: 10, cy: 4.5, r: 2 }),
      h('circle', { cx: 4.5, cy: 15, r: 2 }),
      h('circle', { cx: 10, cy: 15.5, r: 2 }),
      h('circle', { cx: 15.5, cy: 15, r: 2 }),
      h('path', { d: 'M10 6.5v7M8.4 6l-3 7.2M11.6 6l3 7.2' }));
  }
  return h('svg', props,
    h('rect', { x: 2.5, y: 3, width: 4, height: 14, rx: 1.2 }),
    h('rect', { x: 8, y: 3, width: 4, height: 10, rx: 1.2 }),
    h('rect', { x: 13.5, y: 3, width: 4, height: 12, rx: 1.2 }));
}

function SettingsIcon() {
  return h('svg', {
    width: 14.5, height: 14.5, viewBox: '0 0 20 20', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('circle', { cx: 10, cy: 10, r: 2.6 }),
  h('path', { d: 'M16.2 10c0-.4-.04-.78-.11-1.15l1.55-1.2-1.5-2.6-1.82.73a6.2 6.2 0 0 0-2-1.15l-.27-1.93H8.95l-.27 1.93a6.2 6.2 0 0 0-2 1.15l-1.82-.73-1.5 2.6 1.55 1.2a6.4 6.4 0 0 0 0 2.3l-1.55 1.2 1.5 2.6 1.82-.73c.59.49 1.26.88 2 1.15l.27 1.93h3.1l.27-1.93c.74-.27 1.41-.66 2-1.15l1.82.73 1.5-2.6-1.55-1.2c.07-.37.11-.75.11-1.15z' }));
}

function getAgyModeOptions(engines = []) {
  const agyEng = (engines || []).find(e => e && (e.id === 'agy' || e.engine === 'agy')) || null;
  const modeOpt = (agyEng?.configOptions || []).find(o => o?.id === 'mode' && Array.isArray(o.options));
  if (modeOpt?.options?.length) {
    return {
      defaultValue: String(modeOpt.currentValue || ''),
      options: modeOpt.options.map(c => ({ value: String(c.value || ''), label: String(c.name || c.value || '') })).filter(o => o.value),
    };
  }
  return {
    defaultValue: 'default',
    options: [
      { value: 'default', label: 'Default' },
      { value: 'acceptEdits', label: 'Accept edits' },
      { value: 'auto', label: 'Auto' },
      { value: 'plan', label: 'Plan' },
    ],
  };
}

function getAgyModeLabel(value, catalog) {
  if (!value) return '';
  const hit = (catalog?.options || []).find(o => o.value === value);
  return hit ? hit.label : value;
}

function AiOperationsPanel({ onUndone }) {
  const [ops, setOps] = React.useState([]);
  const [loading, setLoading] = React.useState(true);
  const [busyId, setBusyId] = React.useState('');
  const [err, setErr] = React.useState('');

  const load = React.useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const res = await bridge.get('/wb/operations?limit=80');
      setOps(Array.isArray(res?.operations) ? res.operations : []);
    } catch (e) {
      setErr(e?.message || '读取 AI 操作日志失败');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const handleUndo = async opId => {
    if (busyId) return;
    setBusyId(opId);
    setErr('');
    try {
      await bridge.post('/wb/undo', { opId });
      await load();
      await onUndone?.();
    } catch (e) {
      setErr(e?.message || '撤销失败');
    } finally {
      setBusyId('');
    }
  };

  const scopeLabel = s => ({
    sessions: '对话整理',
    categories: '分类',
    rules: '规则/提示词',
    orchestration: '编排器',
  }[s] || s || '工作台');

  return h('div', { className: 'wb-ai-ops-panel', style: { display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 420, overflowY: 'auto' } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
      h('span', { className: 'wb-settings-hint', style: { margin: 0 } }, '记录 AI 通过 dev_epoch_workbench MCP 执行的所有整理与配置改动，可随时一键撤销。'),
      h('button', { type: 'button', className: 'wb-btn wb-btn-sm', disabled: loading, onClick: () => void load() }, loading ? '刷新中…' : '刷新')),
    err ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, err) : null,
    !loading && !ops.length
      ? h('div', { style: { padding: '24px 12px', textAlign: 'center', opacity: 0.65, fontSize: 13 } }, '暂无 AI 工作台操作记录。')
      : ops.map(op => {
          const timeText = op.createdAt ? new Date(op.createdAt).toLocaleString() : '';
          return h('div', {
            key: op.id,
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '10px 12px',
              borderRadius: 10,
              border: '1px solid var(--border-subtle, rgba(128,128,128,0.22))',
              background: op.undone ? 'transparent' : 'var(--bg-elevated, rgba(128,128,128,0.06))',
              opacity: op.undone ? 0.62 : 1,
            },
          },
          h('div', { style: { minWidth: 0, flex: 1 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 11, padding: '1px 6px', borderRadius: 999, background: 'rgba(99,102,241,0.14)', color: '#6366f1', fontWeight: 600 } }, scopeLabel(op.scope)),
              h('strong', { style: { fontSize: 13 } }, op.summary || op.action),
              op.undone ? h('span', { style: { fontSize: 11, opacity: 0.75 } }, '（已撤销）') : null),
            h('div', { style: { fontSize: 11.5, opacity: 0.65, marginTop: 3 } },
              `${timeText}${op.affectedIds?.length ? ` · 涉及 ${op.affectedIds.length} 项` : ''}`)),
          !op.undone && op.undoable
            ? h('button', {
                type: 'button',
                className: 'wb-btn wb-btn-sm',
                disabled: Boolean(busyId),
                onClick: () => void handleUndo(op.id),
              }, busyId === op.id ? '撤销中…' : '一键撤销')
            : null);
        }));
}

function SettingsModal({ store = null, engines = [], initialTab = 'general', onClose, onSaved, onModelsChanged, onReconnectEngines, onAiOpsChanged }) {
  const modeCatalog = React.useMemo(() => getAgyModeOptions(engines), [engines]);
  const [tab, setTab] = React.useState(initialTab === 'models' || initialTab === 'ai-ops' ? initialTab : 'general');
  const [defaultPermissionMode, setDefaultPermissionMode] = React.useState(
    () => String(store?.settings?.defaultPermissionMode || '')
  );
  const [composerMaxLines, setComposerMaxLines] = React.useState(
    () => normalizeComposerMaxLines(store?.settings?.composerMaxLines)
  );
  const [workbenchMcpMode, setWorkbenchMcpMode] = React.useState(
    () => String(store?.settings?.workbenchMcpMode || 'auto')
  );
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const ref = React.useRef(null);

  React.useEffect(() => {
    setTab(initialTab === 'models' || initialTab === 'ai-ops' ? initialTab : 'general');
  }, [initialTab]);

  React.useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);

  const hasSavedVal = !defaultPermissionMode || modeCatalog.options.some(o => o.value === defaultPermissionMode);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const normalizedMaxLines = normalizeComposerMaxLines(composerMaxLines);
      const res = await bridge.post('/settings', {
        defaultPermissionMode,
        composerMaxLines: normalizedMaxLines,
        workbenchMcpMode,
      });
      await onSaved?.(res?.settings || { defaultPermissionMode, composerMaxLines: normalizedMaxLines, workbenchMcpMode });
    } catch (err) {
      setError(err.message || '保存设置失败');
    } finally {
      setBusy(false);
    }
  };

  return h('dialog', {
    ref,
    className: `wb-dialog wb-settings-dialog ${tab === 'models' || tab === 'ai-ops' ? 'wb-settings-dialog-wide' : ''}`,
    'data-settings-modal': '1',
    onCancel: e => { e.preventDefault(); if (!busy) onClose(); },
  },
  h('div', { className: 'wb-settings-header' },
    h('div', { className: 'wb-dialog-head' },
      h('strong', null, '工作台设置'),
      h('span', null, tab === 'models'
        ? '集中管理本机 CLI 引擎状态与模型供应商（API Key / 官方登录态）'
        : tab === 'ai-ops'
          ? '查看 AI 工作台 MCP 的操作审计记录并一键撤销改动'
          : '配置新建对话时的默认行为，立即对后续新对话生效')),
    h('button', {
      type: 'button',
      className: 'wb-icon-btn',
      title: '关闭设置',
      'aria-label': '关闭设置',
      onClick: onClose,
    }, '×')),
  h('div', { className: 'wb-segmented wb-settings-tabs', role: 'tablist', 'aria-label': '设置分类' },
    [
      { id: 'general', label: '通用设置' },
      { id: 'models', label: `模型与供应商${Object.keys(store?.providers || {}).length ? ` ${Object.keys(store.providers).length}` : ''}` },
      { id: 'ai-ops', label: 'AI 操作日志' },
    ].map(t => h('button', {
      key: t.id,
      type: 'button',
      role: 'tab',
      'aria-selected': tab === t.id,
      'data-settings-tab': t.id,
      className: `wb-seg-btn ${tab === t.id ? 'active' : ''}`,
      onClick: () => { setTab(t.id); setError(''); },
    }, t.label))),
  tab === 'models'
    ? h('div', { className: 'wb-settings-models-body' },
        h(ModelsSettingsPanel, {
          engines,
          onChanged: onModelsChanged,
          onReconnectEngines,
        }))
    : tab === 'ai-ops'
      ? h('div', { className: 'wb-settings-models-body' },
          h(AiOperationsPanel, { onUndone: onAiOpsChanged }))
      : h(React.Fragment, null,
        h('label', { className: 'wb-field' }, '新建对话默认权限模式（Antigravity）',
          h('select', {
            className: 'wb-input',
            'aria-label': '新建对话默认权限模式',
            'data-setting-default-mode': '1',
            value: defaultPermissionMode,
            onChange: e => setDefaultPermissionMode(e.target.value),
          },
          h('option', { value: '' }, '跟随 CLI 默认'),
          !hasSavedVal ? h('option', { value: defaultPermissionMode }, `${defaultPermissionMode}（当前值）`) : null,
          modeCatalog.options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label)))),
        h('p', { className: 'wb-settings-hint' }, defaultPermissionMode
          ? `当前已指定默认权限模式：${getAgyModeLabel(defaultPermissionMode, modeCatalog)}（保存后新建 Antigravity 对话自动应用）；仍可在新建弹窗或对话底部随时单独调整。`
          : '当前未指定（将沿用 Antigravity CLI 默认模式，通常为 Default）。如需新建对话默认 Auto，请在上方下拉中明确选择「Auto」并保存。'),
        h('label', { className: 'wb-field wb-settings-field-group' }, 'AI 工作台管理 MCP（dev_epoch_workbench）',
          h('select', {
            className: 'wb-input',
            'aria-label': 'AI 工作台管理 MCP 权限档位',
            'data-setting-wb-mcp-mode': '1',
            value: workbenchMcpMode,
            onChange: e => setWorkbenchMcpMode(e.target.value),
          },
          h('option', { value: 'auto' }, '自动整理（可写入对话/标签/提示词/编排器，日志一键撤销）'),
          h('option', { value: 'readonly' }, '仅只读（仅允许 AI 查询对话、规则与编排器）'),
          h('option', { value: 'off' }, '关闭（不向对话挂载工作台管理 MCP）'))),
        h('p', { className: 'wb-settings-hint' }, '仅对主会话生效（专精/子会话强制关闭），且不暴露任何 API Key 或凭据。删除类高危操作始终弹出审批卡片；单条对话可在「装配台」中单独覆写。'),
        h('div', { className: 'wb-field wb-settings-field-group' },
          h('label', { className: 'wb-field-label', htmlFor: 'wb-setting-composer-max-lines' }, '对话输入框最大展示行数'),
          h('div', { className: 'wb-settings-maxlines-row' },
            h('input', {
              id: 'wb-setting-composer-max-lines',
              type: 'number',
              className: 'wb-input wb-settings-maxlines-input',
              'aria-label': '对话输入框最大展示行数',
              'data-setting-composer-max-lines': '1',
              min: MIN_COMPOSER_MAX_LINES,
              max: MAX_COMPOSER_MAX_LINES,
              step: 1,
              value: composerMaxLines,
              onChange: e => {
                const raw = e.target.value;
                setComposerMaxLines(raw === '' ? '' : Number(raw));
              },
              onBlur: () => setComposerMaxLines(v => normalizeComposerMaxLines(v || DEFAULT_COMPOSER_MAX_LINES)),
            }),
            h('span', { className: 'wb-settings-maxlines-unit' }, '行'),
            h('div', { className: 'wb-settings-maxlines-chips', role: 'group', 'aria-label': '常用行数快捷选择' },
              [4, 6, 8, 12, 16].map(n => h('button', {
                key: n,
                type: 'button',
                className: `wb-chip-btn ${normalizeComposerMaxLines(composerMaxLines) === n ? 'active' : ''}`,
                onClick: () => setComposerMaxLines(n),
              }, `${n}行`))))),
        h('p', { className: 'wb-settings-hint' }, `范围 ${MIN_COMPOSER_MAX_LINES}～${MAX_COMPOSER_MAX_LINES} 行（默认 ${DEFAULT_COMPOSER_MAX_LINES} 行）。未超过 ${normalizeComposerMaxLines(composerMaxLines)} 行时输入框自动增高且无滚动条；超过后固定高度并允许内部滚动查看。`),
        error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error) : null,
        h('div', { className: 'wb-dialog-actions' },
          h('button', { type: 'button', className: 'wb-btn', disabled: busy, onClick: onClose }, '取消'),
          h('button', { type: 'button', className: 'wb-btn wb-btn-primary', 'data-settings-save': '1', disabled: busy, onClick: () => void save() }, busy ? '保存中…' : '保存设置'))));
}

function ThemeIcon({ dark }) {
  const props = { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
  if (dark) {
    return h('svg', props,
      h('circle', { cx: 10, cy: 10, r: 3.5 }),
      h('path', { d: 'M10 2.5v1.8M10 15.7v1.8M2.5 10h1.8M15.7 10h1.8M4.7 4.7l1.3 1.3M14 14l1.3 1.3M15.3 4.7 14 6M6 14l-1.3 1.3' }));
  }
  return h('svg', props, h('path', { d: 'M15.8 11.9A6.2 6.2 0 0 1 8.1 4.2a6.4 6.4 0 1 0 7.7 7.7z' }));
}

function PinIcon({ active }) {
  return h('svg', {
    width: 13.5, height: 13.5, viewBox: '0 0 20 20',
    fill: active ? 'currentColor' : 'none',
    stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('path', { d: 'M12.2 3.2l4.6 4.6-1.4 1.4-1-.4-2.8 2.8.5 2.4-1.3 1.3-3.1-3.1-3.8 3.8-.7-.7 3.8-3.8-3.1-3.1 1.3-1.3 2.4.5 2.8-2.8-.4-1z' }));
}

function ArchiveIcon({ restore = false }) {
  const props = {
    width: 13.5, height: 13.5, viewBox: '0 0 20 20',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  };
  if (restore) {
    return h('svg', props,
      h('rect', { x: 2.5, y: 3.5, width: 15, height: 3.5, rx: 1 }),
      h('path', { d: 'M4 7v8a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 16 15V7' }),
      h('path', { d: 'M10 14V9.5M7.8 11.5L10 9.3l2.2 2.2' }));
  }
  return h('svg', props,
    h('rect', { x: 2.5, y: 3.5, width: 15, height: 3.5, rx: 1 }),
    h('path', { d: 'M4 7v8a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 16 15V7' }),
    h('path', { d: 'M8 10.8h4' }));
}

function ImageUploadIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('rect', { x: 2.5, y: 3.5, width: 15, height: 13, rx: 2 }),
    h('circle', { cx: 7.2, cy: 7.8, r: 1.3 }),
    h('path', { d: 'M3.5 14l4.1-4.1 2.9 2.9 2.2-2.2 3.8 3.4' }));
}

function PaperclipIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M14.8 9.2l-5.7 5.7a3.2 3.2 0 0 1-4.5-4.5l6.4-6.4a2.1 2.1 0 1 1 3 3l-6.1 6.1a1 1 0 0 1-1.4-1.4l5.4-5.4' }));
}

function AtMentionIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('circle', { cx: 10, cy: 10, r: 3.1 }),
    h('path', { d: 'M13.1 10v1.1a2 2 0 0 0 4 0V10a7.1 7.1 0 1 0-2.6 5.5' }));
}

function detectAtQuery(text, cursorPos) {
  const before = String(text || '').slice(0, cursorPos);
  const match = /(?:^|[\s(（【\[])@([^\s@]{0,60})$/.exec(before);
  if (!match) return null;
  const query = match[1];
  return { query, start: cursorPos - query.length - 1, end: cursorPos };
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsText(file, 'utf-8');
  });
}

function NewChatPane({ workspaces, defaultCwd = '', seed = null, store = null, engines = [], onManageRules, onManageOrchestrator, onClose, onCreated }) {
  const initialCwd = (seed && typeof seed.cwd === 'string' && seed.cwd) || defaultCwd || workspaces[0]?.path || '';
  const [cwd, setCwd] = React.useState(initialCwd);
  const [title, setTitle] = React.useState((seed && typeof seed.defaultTitle === 'string') ? seed.defaultTitle : '');
  const [categories, setCategories] = React.useState(() => {
    if (Array.isArray(seed?.categories)) return cleanCategoryIds(seed.categories);
    if (typeof seed?.category === 'string' && seed.category.trim()) return cleanCategoryIds([seed.category]);
    return [];
  });
  const [repos, setRepos] = React.useState(() => cleanRepos(seed?.repos));
  const categoryList = React.useMemo(() => getCategories(store, cwd), [store, cwd]);
  const repoList = useWorkspaceRepos(cwd, store);
  React.useEffect(() => {
    const valid = new Set(categoryList.map(c => c.id));
    setCategories(prev => {
      const next = prev.filter(id => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [categoryList]);
  const prevCwdKeyRef = React.useRef(workspaceCategoryKey(cwd));
  React.useEffect(() => {
    const nextKey = workspaceCategoryKey(cwd);
    if (prevCwdKeyRef.current && nextKey !== prevCwdKeyRef.current) setRepos([]);
    prevCwdKeyRef.current = nextKey;
  }, [cwd]);
  const [prompt, setPrompt] = React.useState('');
  const [attachments, setAttachments] = React.useState([]);
  const [dragOver, setDragOver] = React.useState(false);
  const [mention, setMention] = React.useState(null);
  const [mentionFiles, setMentionFiles] = React.useState([]);
  const [mentionIdx, setMentionIdx] = React.useState(0);
  const [mentionLoading, setMentionLoading] = React.useState(false);
  const [rulesExpanded, setRulesExpanded] = React.useState(false);
  const [sessionRuleOverride, setSessionRuleOverride] = React.useState(null);
  const [hubEngine, setHubEngine] = React.useState('agy'); // 'agy' | 'codex' | 'openai:<providerId>'
  const [hubModel, setHubModel] = React.useState('');
  const [hubReasoning, setHubReasoning] = React.useState('');
  const [hubMode, setHubMode] = React.useState(() => String(store?.settings?.defaultPermissionMode || ''));
  const agyModeCatalog = React.useMemo(() => getAgyModeOptions(engines), [engines]);
  const [selectedOrchId, setSelectedOrchId] = React.useState('');
  const [orchestratorEnabled, setOrchestratorEnabled] = React.useState(false);
  const [labelPopOpen, setLabelPopOpen] = React.useState(false);
  const [repoPopOpen, setRepoPopOpen] = React.useState(false);
  const [orchPopOpen, setOrchPopOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const labelPopRef = React.useRef(null);
  const repoPopRef = React.useRef(null);
  const rulesPopRef = React.useRef(null);
  const orchPopRef = React.useRef(null);
  const textareaRef = React.useRef(null);
  const imageInputRef = React.useRef(null);
  const fileInputRef = React.useRef(null);

  React.useEffect(() => {
    const onDown = e => {
      if (labelPopRef.current && !labelPopRef.current.contains(e.target)) setLabelPopOpen(false);
      if (repoPopRef.current && !repoPopRef.current.contains(e.target)) setRepoPopOpen(false);
      if (rulesPopRef.current && !rulesPopRef.current.contains(e.target)) setRulesExpanded(false);
      if (orchPopRef.current && !orchPopRef.current.contains(e.target)) setOrchPopOpen(false);
    };
    const onKey = e => {
      if (e.key === 'Escape' && !mention && !busy) {
        if (labelPopOpen || repoPopOpen || rulesExpanded || orchPopOpen) {
          setLabelPopOpen(false);
          setRepoPopOpen(false);
          setRulesExpanded(false);
          setOrchPopOpen(false);
        }
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [labelPopOpen, repoPopOpen, rulesExpanded, orchPopOpen, mention, busy]);

  const openAiProviders = React.useMemo(() => Object.values(store?.providers || {}), [store?.providers]);
  const specialistAgents = React.useMemo(() => Object.values(store?.agents || {}), [store?.agents]);
  const orchestratorList = React.useMemo(() => (
    Object.values(store?.orchestrators || {}).sort((a, b) => (
      Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
      || Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault))
      || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    ))
  ), [store?.orchestrators]);
  const activeOrchestrator = React.useMemo(() => (
    selectedOrchId ? (store?.orchestrators?.[selectedOrchId] || null) : null
  ), [selectedOrchId, store?.orchestrators]);

  const applyOrchestratorSelection = value => {
    if (!value) {
      setSelectedOrchId('');
      setOrchestratorEnabled(false);
      return;
    }
    if (value === '__legacy__') {
      setSelectedOrchId('');
      setOrchestratorEnabled(true);
      return;
    }
    const orch = store?.orchestrators?.[value];
    setSelectedOrchId(value);
    setOrchestratorEnabled(true);
    if (orch) {
      const nextKey = normalizeEngineKey(orch.hubEngine, orch.hubProviderId);
      setHubEngine(nextKey);
      if (nextKey.startsWith('openai:')) {
        const prov = store?.providers?.[orch.hubProviderId];
        setHubModel(orch.hubModel || prov?.defaultModel || prov?.models?.[0] || '');
      } else {
        setHubModel(orch.hubModel || '');
      }
      setHubReasoning(orch.hubReasoningEffort || '');
    }
  };
  const parsedHubChoice = React.useMemo(() => parseEngineKey(hubEngine), [hubEngine]);
  const selectedProvider = React.useMemo(() => (
    parsedHubChoice.engine === 'openai'
      ? openAiProviders.find(p => p.id === parsedHubChoice.providerId) || null
      : null
  ), [parsedHubChoice, openAiProviders]);
  const engineChoices = React.useMemo(() => (
    buildEngineChoices({ engines, providers: openAiProviders })
  ), [engines, openAiProviders]);
  const modelCatalog = React.useMemo(() => (
    getModelOptionsForChoice({
      engine: parsedHubChoice.engine,
      providerId: parsedHubChoice.providerId,
      engines,
      providers: openAiProviders,
    })
  ), [parsedHubChoice, engines, openAiProviders]);
  const reasoningCatalog = React.useMemo(() => (
    getReasoningOptionsForSelection({
      engine: parsedHubChoice.engine,
      providerId: parsedHubChoice.providerId,
      model: hubModel,
      engines,
      providers: openAiProviders,
    })
  ), [parsedHubChoice, hubModel, engines, openAiProviders]);

  const allLibraryRules = React.useMemo(() => (
    Object.values(store?.rules || {}).filter(r => r && r.kind === 'rule')
  ), [store?.rules]);

  const projectRulesInfo = React.useMemo(() => (
    cwd.trim() ? resolveClientProjectRules(store, cwd.trim()) : { rules: [], syncMode: 'local' }
  ), [store, cwd]);

  const defaultRuleIds = React.useMemo(() => projectRulesInfo.rules.map(r => r.id), [projectRulesInfo.rules]);
  const effectiveRuleIds = sessionRuleOverride !== null ? sessionRuleOverride : defaultRuleIds;
  const effectiveRules = React.useMemo(() => (
    effectiveRuleIds.map(id => store?.rules?.[id]).filter(Boolean)
  ), [effectiveRuleIds, store?.rules]);

  React.useEffect(() => {
    setSessionRuleOverride(null);
  }, [cwd]);

  React.useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  React.useEffect(() => {
    if (!mention || !cwd.trim()) {
      setMentionFiles([]);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await bridge.get(`/workspace/files?cwd=${encodeURIComponent(cwd.trim())}&q=${encodeURIComponent(mention.query)}&limit=14`);
        if (!cancelled) {
          setMentionFiles(res.files || []);
          setMentionIdx(0);
        }
      } catch {
        if (!cancelled) setMentionFiles([]);
      } finally {
        if (!cancelled) setMentionLoading(false);
      }
    }, 80);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [mention?.query, cwd, Boolean(mention)]);

  const pickDir = async () => {
    if (!window.workbenchDesktop?.pickDirectory) return;
    const picked = await window.workbenchDesktop.pickDirectory();
    if (picked) setCwd(picked);
  };

  const addLocalFiles = async fileList => {
    const incoming = [...(fileList || [])].filter(Boolean);
    if (!incoming.length) return;
    setError('');
    const added = [];
    for (const file of incoming) {
      const isImage = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type || '') || /\.(png|jpe?g|webp|gif)$/i.test(file.name || '');
      if (isImage) {
        if (file.size > 5 * 1024 * 1024) {
          setError(`图片「${file.name}」超过 5MB 限制`);
          continue;
        }
        try {
          const dataUrl = await readFileAsDataUrl(file);
          const mime = file.type === 'image/jpg' ? 'image/jpeg' : (file.type || 'image/png');
          added.push({
            id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            kind: 'image',
            name: file.name || '粘贴截图.png',
            mimeType: mime,
            data: dataUrl,
            previewUrl: dataUrl,
          });
        } catch (err) {
          setError(err.message);
        }
      } else {
        if (file.size > 256 * 1024) {
          setError(`文件「${file.name}」超过 256KB 文本上下文上限，建议使用 @ 引用工作区文件`);
          continue;
        }
        try {
          const text = await readFileAsText(file);
          if (text.includes('\u0000')) {
            setError(`暂不支持直接附带二进制文件「${file.name}」，请上传图片或文本/代码文件`);
            continue;
          }
          added.push({
            id: `res-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            kind: 'resource',
            name: file.name || 'attachment.txt',
            mimeType: file.type || 'text/plain',
            text: text.slice(0, 128 * 1024),
          });
        } catch (err) {
          setError(err.message);
        }
      }
    }
    if (added.length) {
      setAttachments(old => {
        let imgCount = old.filter(a => a.kind === 'image').length;
        const next = [...old];
        for (const item of added) {
          if (next.length >= 12) { setError('单条消息最多附带 12 个附件'); break; }
          if (item.kind === 'image') {
            if (imgCount >= 4) { setError('单条消息最多附带 4 张图片'); continue; }
            imgCount++;
          }
          next.push(item);
        }
        return next;
      });
    }
  };

  const attachWorkspaceFile = file => {
    setAttachments(old => {
      if (old.some(a => a.kind === 'file' && a.path === file.path)) return old;
      if (old.length >= 12) return old;
      return [...old, { id: `file-${file.path}`, kind: 'file', path: file.path, name: file.name }];
    });
    if (mention) {
      const next = prompt.slice(0, mention.start) + prompt.slice(mention.end);
      setPrompt(next);
      setMention(null);
      setTimeout(() => {
        const el = textareaRef.current;
        if (el) { el.focus(); el.setSelectionRange(mention.start, mention.start); }
      }, 0);
    }
  };

  const triggerMentionButton = () => {
    const el = textareaRef.current;
    if (!el || !cwd.trim()) return;
    const pos = el.selectionStart ?? prompt.length;
    const needsSpace = pos > 0 && !/\s/.test(prompt[pos - 1]);
    const insert = needsSpace ? ' @' : '@';
    const next = prompt.slice(0, pos) + insert + prompt.slice(pos);
    const newPos = pos + insert.length;
    setPrompt(next);
    setMention({ query: '', start: newPos - 1, end: newPos });
    setTimeout(() => { el.focus(); el.setSelectionRange(newPos, newPos); }, 0);
  };

  const handlePromptChange = e => {
    const next = e.target.value;
    setPrompt(next);
    const pos = e.target.selectionStart ?? next.length;
    setMention(detectAtQuery(next, pos));
  };

  const handlePromptKeyDown = e => {
    if (mention) {
      if (e.key === 'ArrowDown' && mentionFiles.length) {
        e.preventDefault();
        setMentionIdx(i => (i + 1) % mentionFiles.length);
        return;
      }
      if (e.key === 'ArrowUp' && mentionFiles.length) {
        e.preventDefault();
        setMentionIdx(i => (i - 1 + mentionFiles.length) % mentionFiles.length);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && mentionFiles[mentionIdx]) {
        e.preventDefault();
        attachWorkspaceFile(mentionFiles[mentionIdx]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMention(null);
        return;
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void submit();
    }
  };

  const handlePaste = e => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      e.preventDefault();
      void addLocalFiles(files);
    }
  };

  const submit = async () => {
    if (busy || !cwd.trim()) return;
    setBusy(true);
    setError('');
    setMention(null);
    try {
      const payloadAttachments = attachments.map(a => {
        if (a.kind === 'image') return { kind: 'image', name: a.name, mimeType: a.mimeType, data: a.data };
        if (a.kind === 'resource') return { kind: 'resource', name: a.name, mimeType: a.mimeType, text: a.text };
        return { kind: 'file', path: a.path, name: a.name };
      });
      const chosenModel = parsedHubChoice.engine === 'openai'
        ? (hubModel.trim() || selectedProvider?.defaultModel || '')
        : hubModel.trim();
      const res = await bridge.post('/session/create', {
        engine: parsedHubChoice.engine,
        ...(parsedHubChoice.engine === 'openai' ? { providerId: parsedHubChoice.providerId } : {}),
        ...(chosenModel ? { model: chosenModel } : {}),
        ...(hubReasoning ? { reasoningEffort: hubReasoning } : {}),
        ...(parsedHubChoice.engine === 'agy' && hubMode ? { mode: hubMode } : {}),
        orchestratorEnabled,
        ...(selectedOrchId ? { orchestratorId: selectedOrchId } : {}),
        project: cwd.trim(),
        ...(Array.isArray(seed?.versions) && seed.versions.length ? { versions: seed.versions } : {}),
        ...(Array.isArray(seed?.tasks) && seed.tasks.length ? { tasks: seed.tasks } : {}),
        name: title.trim() || '新对话',
        ...(categories.length ? { categories } : {}),
        ...(repos.length ? { repos } : {}),
        prompt: prompt.trim(),
        attachments: payloadAttachments,
        ...(sessionRuleOverride !== null ? { sessionRuleIds: sessionRuleOverride } : {}),
      });
      await onCreated(res.childId);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const currentWsObj = workspaces.find(w => workspaceCategoryKey(w.path) === workspaceCategoryKey(cwd));
  const currentWsName = currentWsObj?.name
    || String(cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1)
    || '未指定工作区';
  const selectedCatMetas = categories.map(id => categoryList.find(c => c.id === id)).filter(Boolean);
  const firstCatMeta = selectedCatMetas[0] || null;

  return h('div', {
    className: 'wb-nc-pane',
    'data-new-chat-pane': '1',
    'data-new-chat-modal': '1',
  },
  // Top sleek inline configuration header (matching ChatPane header density)
  h('header', { className: 'wb-nc-header' },
    h('div', { className: 'wb-nc-header-l' },
      h('div', { className: 'wb-nc-ws-box' },
        h(FolderIcon, { open: true }),
        h('input', {
          className: 'wb-nc-ws-input',
          'aria-label': '工作区绝对路径',
          list: 'wb-known-workspaces',
          value: cwd,
          placeholder: '选择或输入工作区目录…',
          title: cwd || '选择或输入工作区目录',
          onChange: e => setCwd(e.target.value),
        }),
        window.workbenchDesktop?.pickDirectory ? h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-subtle wb-btn-sm',
          onClick: () => void pickDir(),
        }, '浏览…') : null,
        h('datalist', { id: 'wb-known-workspaces' }, workspaces.map(w => h('option', { key: w.path, value: w.path }, w.name)))),
      h('input', {
        className: 'wb-nc-title-input',
        'aria-label': '新会话标题',
        value: title,
        placeholder: '可选标题（留空自动命名）',
        onChange: e => setTitle(e.target.value),
      })),
    h('div', { className: 'wb-nc-header-r' },
      // Multi-select labels popover
      h('div', { className: 'wb-export-wrap', ref: labelPopRef, 'data-newchat-categories': '1' },
        h('button', {
          type: 'button',
          className: 'wb-status-pill wb-cat-header-pill',
          title: selectedCatMetas.length ? `标签：${selectedCatMetas.map(c => c.name).join('、')}` : '设置对话标签（可多选）',
          style: firstCatMeta ? {
            background: hexToRgba(firstCatMeta.color, 0.12),
            color: firstCatMeta.color,
            borderColor: hexToRgba(firstCatMeta.color, 0.28),
          } : undefined,
          onClick: () => setLabelPopOpen(v => !v),
        },
        h('span', { className: 'bd-cat-dot', style: { background: firstCatMeta?.color || '#94a3b8' } }),
        selectedCatMetas.length > 1
          ? `${firstCatMeta.name} +${selectedCatMetas.length - 1}`
          : (firstCatMeta ? firstCatMeta.name : '标签')),
        labelPopOpen ? h('div', { className: 'wb-cat-header-pop wb-nc-pop' },
          h('div', { className: 'wb-orch-sw-head' },
            h('strong', null, '标签（多选）'),
            categories.length > 0 ? h('button', {
              type: 'button',
              className: 'wb-link-btn',
              style: { fontSize: '11px' },
              onClick: () => setCategories([]),
            }, '清空') : null),
          h('div', { className: 'wb-cat-pop-grid' },
            categoryList.map(c => {
              const on = categories.includes(c.id);
              return h('button', {
                key: c.id,
                type: 'button',
                className: `bd-quick-cat-opt ${on ? 'active' : ''}`,
                'aria-pressed': on,
                style: on ? { borderColor: hexToRgba(c.color, 0.45), background: hexToRgba(c.color, 0.12), color: c.color } : undefined,
                onClick: () => setCategories(prev => prev.includes(c.id) ? prev.filter(id => id !== c.id) : cleanCategoryIds([...prev, c.id])),
              },
              h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
              h('span', { style: { flex: 1, textAlign: 'left' } }, c.name),
              on ? h('span', { className: 'bd-opt-check' }, '✓') : null);
            }))) : null),
      // Multi-select repos popover
      repoList.length > 0 ? h('div', { className: 'wb-export-wrap', ref: repoPopRef, 'data-newchat-repos': '1' },
        h('button', {
          type: 'button',
          className: `wb-btn wb-btn-subtle wb-btn-sm ${repos.length ? 'active' : ''}`,
          onClick: () => setRepoPopOpen(v => !v),
        }, repos.length > 1 ? `仓库 ${repos[0]} +${repos.length - 1}` : (repos[0] ? `仓库 ${repos[0]}` : '仓库')),
        repoPopOpen ? h('div', { className: 'wb-cat-header-pop wb-nc-pop' },
          h('div', { className: 'wb-orch-sw-head' }, h('strong', null, '关联仓库（多选）')),
          h('div', { className: 'wb-side-repo-chips' },
            repoList.map(r => {
              const on = repos.includes(r.name);
              return h('button', {
                key: r.name,
                type: 'button',
                className: `bd-repo-toggle ${on ? 'active' : ''}`,
                onClick: () => setRepos(prev => prev.includes(r.name) ? prev.filter(x => x !== r.name) : cleanRepos([...prev, r.name])),
              }, on ? `✓ ${r.name}` : r.name);
            }))) : null) : null,
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-subtle wb-btn-sm',
        disabled: busy,
        onClick: onClose,
      }, '取消'))),

  // Centered empty-conversation canvas
  h('div', { className: 'wb-nc-canvas' },
    h('div', { className: 'wb-nc-hero' },
      h('div', { className: 'wb-nc-mark' }, h(BrandGlyph)),
      h('h1', { className: 'wb-nc-heading' }, cwd.trim() ? `在「${currentWsName}」开始新对话` : '开始新对话'),
      h('p', { className: 'wb-nc-sub' },
        selectedProvider
          ? `使用 ${selectedProvider.name} · 支持图片、文件、@ 工作区文件与规则配置`
          : parsedHubChoice.engine === 'codex'
            ? '使用本机 Codex CLI · 支持推理摘要、沙箱隔离与图片/文件附件'
            : '直接在下方输入指令或配置引擎、模型、规则与 AI 编排器，发送后自动创建会话'),
      seed?.tasks?.length ? h('div', { className: 'wb-newchat-task-badge', 'data-newchat-task-badge': '1' },
        h('span', { className: 'wb-newchat-task-dot' }),
        h('span', null, `创建后自动绑定任务：${seed.taskTitle || seed.tasks[0]}`),
        seed.versionLabel ? h('span', { className: 'rl-mini-chip muted' }, `迭代 ${seed.versionLabel}`) : null) : null,

      // Quick inline pill controls for Orchestrator & Rules
      h('div', { className: 'wb-nc-pills' },
        // Rules pill + inline popover
        h('div', { className: 'wb-export-wrap', ref: rulesPopRef, 'data-new-chat-rules': '1' },
          h('button', {
            type: 'button',
            className: `wb-nc-pill ${effectiveRules.length ? 'on' : ''}`,
            'data-newchat-rules-toggle': '1',
            onClick: () => setRulesExpanded(v => !v),
          },
          h('span', null, effectiveRules.length ? `编码规则 · ${effectiveRules.length} 条生效` : '编码规则 · 未挂载'),
          h('span', { className: 'wb-nc-pill-caret' }, '▾')),
          rulesExpanded ? h('div', { className: 'wb-cat-header-pop wb-nc-pop-wide' },
            h('div', { className: 'wb-orch-sw-head' },
              h('strong', null, '本对话规则（勾选调整）'),
              onManageRules ? h('button', {
                type: 'button',
                className: 'wb-link-btn',
                style: { fontSize: '11px' },
                onClick: () => { setRulesExpanded(false); onManageRules(); },
              }, '规则库') : null),
            allLibraryRules.length
              ? h('div', { className: 'wb-newchat-rules-list wb-nc-rules-list' },
                  allLibraryRules.map(rule => {
                    const checked = effectiveRuleIds.includes(rule.id);
                    const tMeta = TRIGGER_META[rule.trigger] || TRIGGER_META.always;
                    return h('label', { key: rule.id, className: `wb-newchat-rule-opt ${checked ? 'on' : ''}` },
                      h('input', {
                        type: 'checkbox',
                        checked,
                        onChange: () => {
                          const cur = sessionRuleOverride !== null ? sessionRuleOverride : defaultRuleIds;
                          const next = cur.includes(rule.id) ? cur.filter(x => x !== rule.id) : [...cur, rule.id];
                          setSessionRuleOverride(next);
                        },
                      }),
                      h('span', { className: 'wb-newchat-rule-name' }, rule.title),
                      h('span', { className: 'wb-newchat-rule-tag' }, tMeta.short));
                  }))
              : h('div', { style: { fontSize: '12px', color: 'var(--st-ink-3)', padding: '6px 2px' } }, '规则库暂无规则，可前往规则库创建')) : null),

        // Orchestrator selector pill
        h('div', { className: 'wb-nc-orch-pill' },
          h('span', { className: 'wb-nc-orch-lbl' }, 'AI 编排器'),
          orchestratorList.length
            ? h('select', {
                className: 'wb-nc-inline-select',
                'aria-label': '选择 AI 编排器方案',
                'data-newchat-orch-select': '1',
                value: selectedOrchId || (orchestratorEnabled ? '__legacy__' : ''),
                onChange: e => applyOrchestratorSelection(e.target.value),
              },
              h('option', { value: '' }, '不启用（单模型）'),
              orchestratorList.map(o => {
                const iMeta = ORCHESTRATOR_INTENSITY_META[o.intensity || 'standard'] || ORCHESTRATOR_INTENSITY_META.standard;
                const rCnt = (o.routes || []).filter(r => r && r.enabled !== false && store?.agents?.[r.targetAgentId]).length;
                return h('option', { key: o.id, value: o.id }, `[${iMeta.short}] ${o.name}${o.isDefault ? '（默认）' : ''} · ${rCnt} 路由`);
              }),
              h('option', { value: '__legacy__' }, `通用编排（${specialistAgents.length} 专精）`))
            : h('label', { className: 'wb-newchat-orch-check' },
                h('input', {
                  type: 'checkbox',
                  'data-newchat-orch-toggle': '1',
                  checked: orchestratorEnabled,
                  onChange: e => setOrchestratorEnabled(e.target.checked),
                }),
                h('span', null, '启用')),
          onManageOrchestrator ? h('button', {
            type: 'button',
            className: 'wb-link-btn',
            style: { fontSize: '11.5px', padding: 0 },
            onClick: () => onManageOrchestrator(),
          }, '画布') : null))),

    // Bottom spacious chat-like composer card
    h('div', { className: 'wb-nc-composer-wrap' },
      error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert', style: { marginBottom: 8 } }, error) : null,
      h('div', {
        className: `wb-newchat-composer wb-nc-composer ${dragOver ? 'drag-over' : ''}`,
        onDragOver: e => { e.preventDefault(); setDragOver(true); },
        onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false); },
        onDrop: e => { e.preventDefault(); setDragOver(false); void addLocalFiles(e.dataTransfer?.files); },
      },
      mention ? h('div', { className: 'wb-mention-popover wb-newchat-mention', 'data-newchat-mention': '1' },
        h('div', { className: 'wb-mention-head' },
          h('span', null, mention.query ? `匹配文件：${mention.query}` : '引用工作区文件'),
          mentionLoading ? h('span', { className: 'wb-mono' }, '搜索中…') : null),
        mentionFiles.length
          ? h('div', { className: 'wb-mention-list' },
              mentionFiles.map((file, idx) => h('button', {
                key: file.path,
                type: 'button',
                className: `wb-mention-item ${idx === mentionIdx ? 'active' : ''}`,
                onMouseEnter: () => setMentionIdx(idx),
                onMouseDown: e => { e.preventDefault(); attachWorkspaceFile(file); },
              },
              h('span', { className: 'wb-mention-name' }, file.name),
              h('span', { className: 'wb-mention-path' }, file.path))))
          : h('div', { className: 'wb-mention-empty' }, mentionLoading ? '正在扫描工作区…' : '没有匹配的工作区文件')) : null,
      attachments.length ? h('div', { className: 'wb-att-tray wb-newchat-att-tray', 'data-newchat-attachments': '1' },
        attachments.map(att => att.kind === 'image'
          ? h('div', { key: att.id, className: 'wb-att-img-chip' },
              h('img', { src: att.previewUrl, alt: att.name }),
              h('span', { className: 'wb-att-img-name', title: att.name }, att.name),
              h('button', {
                type: 'button',
                className: 'wb-att-rm',
                'aria-label': `移除 ${att.name}`,
                onClick: () => setAttachments(old => old.filter(x => x.id !== att.id)),
              }, '×'))
          : h('div', { key: att.id, className: 'wb-att-file-chip', title: att.path || att.name },
              h('span', null, att.kind === 'file' ? `@${att.path}` : att.name),
              h('button', {
                type: 'button',
                className: 'wb-att-rm',
                'aria-label': `移除 ${att.name}`,
                onClick: () => setAttachments(old => old.filter(x => x.id !== att.id)),
              }, '×')))) : null,
      h('textarea', {
        ref: textareaRef,
        'aria-label': '新会话首条消息',
        className: 'wb-newchat-textarea wb-nc-textarea',
        rows: 4,
        value: prompt,
        placeholder: '输入首条消息开始执行；留空也可直接创建空白会话（支持 Ctrl+V 贴图、拖拽文件、@ 引用工作区文件）',
        onChange: handlePromptChange,
        onKeyDown: handlePromptKeyDown,
        onPaste: handlePaste,
      }),
      // Bottom toolbar: left attachments, right compact engine/model/effort/mode + Send
      h('div', { className: 'wb-nc-toolbar' },
        h('div', { className: 'wb-newchat-tools-l' },
          h('input', {
            ref: imageInputRef,
            type: 'file',
            accept: 'image/png,image/jpeg,image/webp,image/gif',
            multiple: true,
            style: { display: 'none' },
            'data-newchat-image-input': '1',
            onChange: e => { void addLocalFiles(e.target.files); e.target.value = ''; },
          }),
          h('input', {
            ref: fileInputRef,
            type: 'file',
            multiple: true,
            style: { display: 'none' },
            'data-newchat-file-input': '1',
            onChange: e => { void addLocalFiles(e.target.files); e.target.value = ''; },
          }),
          h('button', {
            type: 'button',
            className: 'wb-newchat-tool-btn',
            title: '添加图片（支持 Ctrl+V 贴图）',
            'aria-label': '首条消息添加图片',
            disabled: busy,
            onClick: () => imageInputRef.current?.click(),
          }, h(ImageUploadIcon), h('span', null, '图片')),
          h('button', {
            type: 'button',
            className: 'wb-newchat-tool-btn',
            title: '上传本地文件（代码/文档/日志/图片）',
            'aria-label': '首条消息添加本地文件',
            disabled: busy,
            onClick: () => fileInputRef.current?.click(),
          }, h(PaperclipIcon), h('span', null, '文件')),
          h('button', {
            type: 'button',
            className: 'wb-newchat-tool-btn',
            title: cwd.trim() ? '引用当前工作区文件 (@)' : '请先填写工作区路径',
            'aria-label': '首条消息引用工作区文件',
            disabled: busy || !cwd.trim(),
            onClick: triggerMentionButton,
          }, h(AtMentionIcon), h('span', null, '工作区文件'))),
        h('div', { className: 'wb-nc-send-row' },
          h('div', { className: 'wb-nc-model-bar', 'data-newchat-hub': '1' },
            h('select', {
              className: 'wb-nc-mini-select',
              'aria-label': '选择中枢对话引擎',
              'data-newchat-engine': '1',
              title: '中枢对话引擎',
              value: hubEngine,
              onChange: e => {
                const val = e.target.value;
                setHubEngine(val);
                setHubReasoning('');
                if (val.startsWith('openai:')) {
                  const p = openAiProviders.find(x => x.id === val.slice(7));
                  setHubModel(p?.defaultModel || p?.models?.[0] || '');
                } else {
                  setHubModel('');
                }
              },
            },
            engineChoices.map(ch => h('option', { key: ch.key, value: ch.key }, ch.label))),
            modelCatalog.allowCustomInput
              ? h(React.Fragment, null,
                  h('input', {
                    className: 'wb-nc-mini-select wb-nc-mini-input',
                    'aria-label': '选择新建对话模型',
                    'data-newchat-model': '1',
                    list: 'wb-hub-models',
                    value: hubModel,
                    placeholder: modelCatalog.defaultModel || (parsedHubChoice.engine === 'codex' ? 'Codex 默认模型' : '模型 ID'),
                    onChange: e => setHubModel(e.target.value),
                  }),
                  h('datalist', { id: 'wb-hub-models' }, modelCatalog.options.map(m => h('option', { key: m.value, value: m.value }, m.label))))
              : h('select', {
                  className: 'wb-nc-mini-select',
                  'aria-label': '选择新建对话模型',
                  'data-newchat-model': '1',
                  title: '模型',
                  value: hubModel,
                  onChange: e => setHubModel(e.target.value),
                },
                h('option', { value: '' }, modelCatalog.defaultModel ? `默认 (${modelCatalog.defaultModel})` : '默认模型'),
                modelCatalog.options.map(m => h('option', { key: m.value, value: m.value }, m.label))),
            h('select', {
              className: 'wb-nc-mini-select',
              'aria-label': '选择新建对话思考强度',
              'data-newchat-reasoning': '1',
              title: '思考强度',
              value: hubReasoning,
              onChange: e => setHubReasoning(e.target.value),
            },
            h('option', { value: '' }, reasoningCatalog.defaultValue ? `默认 (${reasoningCatalog.defaultValue})` : '默认'),
            reasoningCatalog.options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label))),
            parsedHubChoice.engine === 'agy' ? h('select', {
              className: 'wb-nc-mini-select',
              'aria-label': '选择新建对话权限模式',
              'data-newchat-mode': '1',
              title: '权限模式',
              value: hubMode,
              onChange: e => setHubMode(e.target.value),
            },
            h('option', { value: '' }, store?.settings?.defaultPermissionMode
              ? `全局默认（${getAgyModeLabel(store.settings.defaultPermissionMode, agyModeCatalog)}）`
              : '跟随 CLI 默认'),
            agyModeCatalog.options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label))) : null),
          h('button', {
            type: 'button',
            className: 'wb-btn wb-btn-primary wb-nc-submit-btn',
            disabled: busy || !cwd.trim(),
            onClick: () => void submit(),
          }, busy ? '创建中…' : '创建并进入')))))));
}

const SIDEBAR_WIDTH_DEFAULT = 264;
const SIDEBAR_WIDTH_MIN = 220;
const SIDEBAR_WIDTH_MAX = 520;
const SIDEBAR_WIDTH_KEY = 'wb-sidebar-width';
const SIDEBAR_COLLAPSED_KEY = 'wb-sidebar-collapsed';
const MAX_NAV_HISTORY = 60;
const UNREAD_SESSIONS_KEY = 'wb-unread-sessions';
const MAX_UNREAD_SESSIONS = 200;

function loadUnreadSessions() {
  try {
    const raw = localStorage.getItem(UNREAD_SESSIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [sid, val] of Object.entries(parsed)) {
      if (!sid || !val || typeof val !== 'object') continue;
      clean[sid] = {
        status: val.status === 'error' ? 'error' : 'completed',
        at: Number(val.at) || Date.now(),
      };
    }
    return clean;
  } catch {
    return {};
  }
}

function saveUnreadSessions(map) {
  try {
    const entries = Object.entries(map || {})
      .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
      .slice(0, MAX_UNREAD_SESSIONS);
    if (!entries.length) {
      localStorage.removeItem(UNREAD_SESSIONS_KEY);
      return;
    }
    localStorage.setItem(UNREAD_SESSIONS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* ignore */ }
}

function isDelegatedSessionInStore(sid, data) {
  if (!sid || !data) return false;
  if (data.store?.sessions?.[sid]?.delegatedFrom) return true;
  const dels = data.store?.delegations;
  if (!dels) return false;
  for (const d of Object.values(dels)) {
    if (d?.childSessionId === sid) return true;
  }
  return false;
}

function clampSidebarWidth(raw) {
  const num = Number(raw);
  const maxByViewport = typeof window !== 'undefined' && window.innerWidth > 0
    ? Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, Math.floor(window.innerWidth * 0.45)))
    : SIDEBAR_WIDTH_MAX;
  if (!Number.isFinite(num)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.max(SIDEBAR_WIDTH_MIN, Math.min(maxByViewport, Math.round(num)));
}

export function WorkbenchShell() {
  const [mode, setMode] = React.useState('epoch'); // 'epoch' | 'chat' | 'rules'
  const [activeSessionId, setActiveSessionId] = React.useState(null);
  const [chatNavTarget, setChatNavTarget] = React.useState(null); // { sessionId, focusTurnId, focusDelegationId, returnTo }
  const [ruleDraftSeed, setRuleDraftSeed] = React.useState(null);
  const [epochInitialView, setEpochInitialView] = React.useState({ kind: 'home' });
  const [epochActiveKind, setEpochActiveKind] = React.useState('home');
  const [epochGeneration, setEpochGeneration] = React.useState(0);
  const [stateData, setStateData] = React.useState(null);
  const [engines, setEngines] = React.useState([]);
  const [globalApprovals, setGlobalApprovals] = React.useState([]);
  const [globalQuestions, setGlobalQuestions] = React.useState([]);
  const [panel, setPanel] = React.useState(null); // 'import' | 'recovery' | 'new-chat' | 'new-project' | 'settings' | null
  const [settingsTab, setSettingsTab] = React.useState('general');
  const [newChatSeed, setNewChatSeed] = React.useState(null);
  const [newChatKey, setNewChatKey] = React.useState(0);
  const [creatingChat, setCreatingChat] = React.useState(false);
  const prevViewBeforeNewChatRef = React.useRef({ mode: 'epoch', sessionId: null });
  const [cmdkOpen, setCmdkOpen] = React.useState(false);
  const [sideQuery, setSideQuery] = React.useState('');
  const [collapsedGroups, setCollapsedGroups] = React.useState({});
  const [collapsedForks, setCollapsedForks] = React.useState(() => {
    try {
      const raw = localStorage.getItem('wb-collapsed-forks');
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  });
  const [expandedDelegations, setExpandedDelegations] = React.useState({});
  const [expandedDelAgents, setExpandedDelAgents] = React.useState({});
  const [draftSessionIds, setDraftSessionIds] = React.useState(() => getComposerDraftIds());
  React.useEffect(() => subscribeComposerDrafts(() => {
    setDraftSessionIds(getComposerDraftIds());
  }), []);
  const [unreadSessions, setUnreadSessions] = React.useState(() => loadUnreadSessions());
  const modeRef = React.useRef(mode);
  const activeSessionIdRef = React.useRef(activeSessionId);
  modeRef.current = mode;
  activeSessionIdRef.current = activeSessionId;

  const markSessionUnread = React.useCallback((sessionId, status = 'completed') => {
    if (!sessionId) return;
    setUnreadSessions(old => {
      const nextStatus = status === 'error' ? 'error' : 'completed';
      const next = { ...old, [sessionId]: { status: nextStatus, at: Date.now() } };
      saveUnreadSessions(next);
      return next;
    });
  }, []);

  const clearSessionUnread = React.useCallback(sessionId => {
    if (!sessionId) return;
    setUnreadSessions(old => {
      if (!old[sessionId]) return old;
      const next = { ...old };
      delete next[sessionId];
      saveUnreadSessions(next);
      return next;
    });
  }, []);

  // Automatically clear unread mark when viewing the session in a visible window
  React.useEffect(() => {
    if (mode === 'chat' && activeSessionId && (typeof document === 'undefined' || !document.hidden)) {
      clearSessionUnread(activeSessionId);
    }
  }, [mode, activeSessionId, clearSessionUnread]);

  React.useEffect(() => {
    const onVisible = () => {
      if (!document.hidden && modeRef.current === 'chat' && activeSessionIdRef.current) {
        clearSessionUnread(activeSessionIdRef.current);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [clearSessionUnread]);
  const [sidebarCatSessionId, setSidebarCatSessionId] = React.useState(null);
  const [sidebarCatPos, setSidebarCatPos] = React.useState(null);
  React.useEffect(() => {
    if (!sidebarCatSessionId) return undefined;
    const onDown = e => {
      if (!e.target?.closest?.('.wb-side-cat-wrap') && !e.target?.closest?.('.wb-side-cat-pop')) {
        setSidebarCatSessionId(null);
      }
    };
    const onClose = () => setSidebarCatSessionId(null);
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('resize', onClose);
    document.addEventListener('scroll', onClose, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('resize', onClose);
      document.removeEventListener('scroll', onClose, true);
    };
  }, [sidebarCatSessionId]);
  const [sidebarWidth, setSidebarWidth] = React.useState(() => {
    try {
      const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
      return raw ? clampSidebarWidth(raw) : SIDEBAR_WIDTH_DEFAULT;
    } catch {
      return SIDEBAR_WIDTH_DEFAULT;
    }
  });
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggleSidebarCollapsed = React.useCallback(() => {
    setSidebarCollapsed(old => {
      const next = !old;
      try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  }, []);

  // Global Back/Forward navigation history stack across views and sessions
  const navHistoryRef = React.useRef({
    stack: [{ mode: 'epoch', epochView: { kind: 'home' }, sessionId: null }],
    index: 0,
  });
  const navRestoringRef = React.useRef(false);
  const [navHistoryState, setNavHistoryState] = React.useState({ canBack: false, canForward: false });
  const syncNavHistoryState = React.useCallback(() => {
    const hState = navHistoryRef.current;
    setNavHistoryState({
      canBack: hState.index > 0,
      canForward: hState.index < hState.stack.length - 1,
    });
  }, []);
  const navEntryKey = entry => {
    if (!entry) return '';
    if (entry.mode === 'chat') return `chat:${entry.sessionId || ''}`;
    if (entry.mode === 'epoch') return `epoch:${entry.epochView?.kind || 'home'}`;
    return String(entry.mode || 'epoch');
  };
  React.useEffect(() => {
    if (navRestoringRef.current) {
      navRestoringRef.current = false;
      return;
    }
    if (mode === 'chat' && !activeSessionId) return;
    const entry = {
      mode,
      epochView: mode === 'epoch' ? { ...(epochInitialView || { kind: 'home' }), kind: epochActiveKind || epochInitialView?.kind || 'home' } : { kind: epochActiveKind || 'home' },
      sessionId: mode === 'chat' ? activeSessionId : null,
    };
    const key = navEntryKey(entry);
    const hist = navHistoryRef.current;
    const current = hist.stack[hist.index];
    if (navEntryKey(current) === key) {
      hist.stack[hist.index] = entry;
      return;
    }
    const nextStack = hist.stack.slice(0, hist.index + 1);
    nextStack.push(entry);
    if (nextStack.length > MAX_NAV_HISTORY) {
      nextStack.splice(0, nextStack.length - MAX_NAV_HISTORY);
    }
    hist.stack = nextStack;
    hist.index = nextStack.length - 1;
    syncNavHistoryState();
  }, [mode, activeSessionId, epochActiveKind, epochInitialView, syncNavHistoryState]);

  const navigateHistory = React.useCallback(delta => {
    const hist = navHistoryRef.current;
    const targetIdx = hist.index + delta;
    if (targetIdx < 0 || targetIdx >= hist.stack.length) return;
    const target = hist.stack[targetIdx];
    if (!target) return;
    hist.index = targetIdx;
    navRestoringRef.current = true;
    syncNavHistoryState();
    setChatNavTarget(null);
    if (target.mode === 'chat' && target.sessionId) {
      setActiveSessionId(target.sessionId);
      setMode('chat');
    } else if (target.mode === 'epoch') {
      const view = target.epochView || { kind: 'home' };
      setEpochInitialView(view);
      setEpochActiveKind(view.kind || 'home');
      setEpochGeneration(v => v + 1);
      setMode('epoch');
    } else {
      setMode(target.mode);
    }
  }, [syncNavHistoryState]);

  React.useEffect(() => {
    const onNavKeyDown = e => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        toggleSidebarCollapsed();
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          navigateHistory(-1);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          navigateHistory(1);
        }
      }
    };
    const onMouseUp = e => {
      if (e.button === 3) {
        e.preventDefault();
        navigateHistory(-1);
      } else if (e.button === 4) {
        e.preventDefault();
        navigateHistory(1);
      }
    };
    window.addEventListener('keydown', onNavKeyDown);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('keydown', onNavKeyDown);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [toggleSidebarCollapsed, navigateHistory]);

  const [sidebarResizing, setSidebarResizing] = React.useState(false);
  const sidebarRef = React.useRef(null);
  const sidebarWidthRef = React.useRef(sidebarWidth);
  React.useEffect(() => {
    sidebarWidthRef.current = sidebarWidth;
  }, [sidebarWidth]);

  const commitSidebarWidth = React.useCallback(nextRaw => {
    const next = clampSidebarWidth(nextRaw);
    sidebarWidthRef.current = next;
    setSidebarWidth(next);
    if (sidebarRef.current) {
      sidebarRef.current.style.setProperty('--wb-sidebar-width', `${next}px`);
    }
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next)); } catch { /* ignore */ }
  }, []);

  const handleSidebarResizeStart = React.useCallback(e => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sidebarRef.current?.getBoundingClientRect().width || sidebarWidthRef.current;
    let latest = clampSidebarWidth(startWidth);
    setSidebarResizing(true);
    document.body.classList.add('wb-resizing-sidebar');

    const onMove = moveEv => {
      latest = clampSidebarWidth(startWidth + (moveEv.clientX - startX));
      if (sidebarRef.current) {
        sidebarRef.current.style.setProperty('--wb-sidebar-width', `${latest}px`);
      }
    };
    const onEnd = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      document.body.classList.remove('wb-resizing-sidebar');
      setSidebarResizing(false);
      commitSidebarWidth(latest);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }, [commitSidebarWidth]);

  const handleSidebarResizeKey = React.useCallback(e => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      commitSidebarWidth(sidebarWidthRef.current - 16);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      commitSidebarWidth(sidebarWidthRef.current + 16);
    } else if (e.key === 'Home') {
      e.preventDefault();
      commitSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    }
  }, [commitSidebarWidth]);
  const [showArchived, setShowArchived] = React.useState(false);
  const [collapsedRepos, setCollapsedRepos] = React.useState(() => {
    try {
      const raw = localStorage.getItem('wb-collapsed-repos');
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  });
  const [flatRepoWorkspaces, setFlatRepoWorkspaces] = React.useState(() => {
    try {
      const raw = localStorage.getItem('wb-ws-repo-flat');
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  });
  const toggleRepoCollapse = (wsKey, repoKey) => {
    const key = `${wsKey}::${repoKey}`;
    setCollapsedRepos(old => {
      const next = { ...old, [key]: !old[key] };
      try { localStorage.setItem('wb-collapsed-repos', JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };
  const toggleWsRepoFlat = wsKey => {
    setFlatRepoWorkspaces(old => {
      const next = { ...old, [wsKey]: !old[wsKey] };
      try { localStorage.setItem('wb-ws-repo-flat', JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };
  const [importPreview, setImportPreview] = React.useState(null);
  const [operations, setOperations] = React.useState([]);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [moveTarget, setMoveTarget] = React.useState(null);
  const [repoManagerTarget, setRepoManagerTarget] = React.useState(null); // { path, name } | null
  const [sidebarDropRepoKey, setSidebarDropRepoKey] = React.useState('');
  const [dragGhost, setDragGhost] = React.useState(null); // { title, x, y, addMode }
  const suppressClickRef = React.useRef(false);
  const pointerDragRef = React.useRef(null); // { sessionId, title, wsKey, fromRepo, startX, startY, active }
  const updateSessionPrefRef = React.useRef(null);
  const sessionPrefsRef = React.useRef({});

  React.useEffect(() => {
    const onPointerMove = e => {
      const drag = pointerDragRef.current;
      if (!drag) return;
      if (!drag.active) {
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        if (Math.hypot(dx, dy) < 6) return;
        drag.active = true;
        suppressClickRef.current = true;
        document.body.classList.add('wb-dragging-session');
      }
      setDragGhost({ title: drag.title, x: e.clientX, y: e.clientY, addMode: Boolean(e.ctrlKey || e.shiftKey) });
      const targetEl = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('[data-sidebar-repo-group]');
      if (targetEl && targetEl.getAttribute('data-sidebar-repo-ws') === drag.wsKey) {
        const repoKey = targetEl.getAttribute('data-sidebar-repo-group') || '';
        const rKey = `${drag.wsKey}::${repoKey}`;
        setSidebarDropRepoKey(prev => prev === rKey ? prev : rKey);
      } else {
        setSidebarDropRepoKey(prev => prev ? '' : prev);
      }
    };
    const onPointerUp = e => {
      const drag = pointerDragRef.current;
      if (!drag) return;
      pointerDragRef.current = null;
      document.body.classList.remove('wb-dragging-session');
      setDragGhost(null);
      setSidebarDropRepoKey('');
      if (!drag.active) return;
      const targetEl = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('[data-sidebar-repo-group]');
      if (targetEl && targetEl.getAttribute('data-sidebar-repo-ws') === drag.wsKey) {
        const targetRepo = targetEl.getAttribute('data-sidebar-repo-group') || '';
        const rKey = `${drag.wsKey}::${targetRepo}`;
        const curRepos = cleanRepos(sessionPrefsRef.current?.[drag.sessionId]?.repos);
        let nextRepos = null;
        if (targetRepo === UNASSIGNED_REPO_ID) {
          if (curRepos.length > 0) nextRepos = [];
        } else if (e.ctrlKey || e.shiftKey) {
          if (!curRepos.includes(targetRepo)) nextRepos = cleanRepos([...curRepos, targetRepo]);
        } else if (drag.fromRepo && drag.fromRepo !== UNASSIGNED_REPO_ID && drag.fromRepo !== targetRepo) {
          nextRepos = cleanRepos([...curRepos.filter(r => r !== drag.fromRepo), targetRepo]);
        } else if (!curRepos.includes(targetRepo)) {
          nextRepos = cleanRepos([...curRepos, targetRepo]);
        }
        if (nextRepos !== null) {
          setCollapsedRepos(old => {
            if (old[rKey] === false) return old;
            const next = { ...old, [rKey]: false };
            try { localStorage.setItem('wb-collapsed-repos', JSON.stringify(next)); } catch { /* ignore */ }
            return next;
          });
          void updateSessionPrefRef.current?.(drag.sessionId, { repos: nextRepos });
        }
      }
      setTimeout(() => { suppressClickRef.current = false; }, 0);
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      document.body.classList.remove('wb-dragging-session');
    };
  }, []);
  const [isDark, setIsDark] = React.useState(() => typeof document !== 'undefined' && document.documentElement.classList.contains('dark'));

  const stateDataRef = React.useRef(null);
  const refreshSeqRef = React.useRef(0);
  const refreshShell = React.useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const data = await bridge.get('/state');
      if (seq !== refreshSeqRef.current) return data;
      stateDataRef.current = data;
      setStateData(data);
      if (Array.isArray(data.engines)) {
        setEngines(data.engines);
        if (data.engines.some(e => e.connected)) {
          setError(old => old && old.includes('Antigravity CLI 进程已退出') ? '' : old);
        }
      }
      if (Array.isArray(data.pendingApprovals)) {
        setGlobalApprovals(data.pendingApprovals);
      }
      if (Array.isArray(data.pendingQuestions)) {
        setGlobalQuestions(data.pendingQuestions);
      }
      return data;
    } catch (err) {
      if (seq === refreshSeqRef.current) setError(err.message);
      return null;
    }
  }, []);

  const toggleForkCollapse = React.useCallback(sessionId => {
    setCollapsedForks(old => {
      const next = { ...old };
      if (next[sessionId]) delete next[sessionId];
      else next[sessionId] = true;
      try { localStorage.setItem('wb-collapsed-forks', JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const revealForkAncestors = React.useCallback(sessionId => {
    const data = stateDataRef.current;
    if (!sessionId || !data) return;
    const bMap = data?.store?.sessions || {};
    const nativeParentById = new Map((data?.sessions || []).map(s => [s.id, s.nativeForkFrom || '']));
    const toExpand = [];
    const seen = new Set([sessionId]);
    let cur = sessionId;
    while (cur) {
      const parentId = bMap[cur]?.forkFrom?.sessionId || nativeParentById.get(cur) || '';
      if (!parentId || seen.has(parentId)) break;
      seen.add(parentId);
      toExpand.push(parentId);
      cur = parentId;
    }
    if (!toExpand.length) return;
    setCollapsedForks(old => {
      let changed = false;
      const next = { ...old };
      for (const pid of toExpand) {
        if (next[pid]) {
          delete next[pid];
          changed = true;
        }
      }
      if (!changed) return old;
      try { localStorage.setItem('wb-collapsed-forks', JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  React.useEffect(() => {
    void refreshShell();
    const onError = e => setError(e.detail);
    window.addEventListener('epoch:error', onError);
    return () => window.removeEventListener('epoch:error', onError);
  }, [refreshShell]);

  // Global Ctrl+K / Cmd+K command palette shortcut
  React.useEffect(() => {
    const onKeyDown = e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdkOpen(v => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  React.useEffect(() => {
    setOpenSessionHandler(sessionId => {
      revealForkAncestors(sessionId);
      setActiveSessionId(sessionId);
      setMode('chat');
    });
    return () => setOpenSessionHandler(null);
  }, [revealForkAncestors]);

  const updateSessionState = React.useCallback((targetId, nextState) => {
    if (!targetId || !nextState) return;
    setStateData(old => {
      if (!old) return old;
      const list = old.sessions || [];
      let changed = false;
      const nextSessions = list.map(s => {
        if (s.id !== targetId) return s;
        if (s.state === nextState) return s;
        changed = true;
        return { ...s, state: nextState };
      });
      if (!changed) return old;
      const nextData = { ...old, sessions: nextSessions };
      stateDataRef.current = nextData;
      return nextData;
    });
  }, []);

  const resolveEventHostId = React.useCallback(rawSid => {
    if (!rawSid) return '';
    const sessionsMap = stateDataRef.current?.store?.sessions || {};
    const direct = sessionsMap[rawSid]?.relayHostId;
    if (direct) return direct;
    for (const [outerId, binding] of Object.entries(sessionsMap)) {
      if (binding?.activeBackend?.sessionId === rawSid) return outerId;
    }
    return rawSid;
  }, []);

  const handleSessionStateChange = React.useCallback((sid, st) => {
    const hostId = resolveEventHostId(sid);
    updateSessionState(hostId, st);
    if (st === 'running' || st === 'waiting_approval' || st === 'waiting_input') {
      clearSessionUnread(hostId);
    }
  }, [resolveEventHostId, updateSessionState, clearSessionUnread]);

  React.useEffect(() => {
    return subscribeEvents(event => {
      if (event.type === 'hello') {
        if (Array.isArray(event.pendingApprovals)) setGlobalApprovals(event.pendingApprovals);
        if (Array.isArray(event.pendingQuestions)) setGlobalQuestions(event.pendingQuestions);
      } else if (event.type === 'chat.approval_request' && event.approval) {
        setGlobalApprovals(old => [...old.filter(a => a.requestId !== event.approval.requestId), event.approval]);
        window.workbenchDesktop?.notify?.('Antigravity 等待授权', event.approval.title);
      } else if (event.type === 'chat.approval_resolved') {
        setGlobalApprovals(old => old.filter(a => a.requestId !== event.requestId));
      } else if (event.type === 'chat.question_request' && event.question) {
        setGlobalQuestions(old => [...old.filter(q => q.requestId !== event.question.requestId), event.question]);
        window.workbenchDesktop?.notify?.('Antigravity 向你提问', event.question.title || '需要你的选择');
      } else if (event.type === 'chat.question_resolved') {
        setGlobalQuestions(old => old.filter(q => q.requestId !== event.requestId));
      } else if (event.type === 'session.status' && event.sessionId) {
        const hostId = resolveEventHostId(event.sessionId);
        updateSessionState(hostId, event.state);
        if (event.state === 'running' || event.state === 'waiting_approval' || event.state === 'waiting_input') {
          clearSessionUnread(hostId);
        }
      } else if (event.type === 'chat.turn_start' && event.sessionId) {
        const hostId = resolveEventHostId(event.sessionId);
        updateSessionState(hostId, 'running');
        clearSessionUnread(hostId);
      } else if ((event.type === 'chat.delta' || event.type === 'chat.tool_call') && event.sessionId) {
        const hostId = resolveEventHostId(event.sessionId);
        const curState = (stateDataRef.current?.sessions || []).find(s => s.id === hostId)?.state;
        if (curState !== 'running' && curState !== 'waiting_approval' && curState !== 'waiting_input') {
          updateSessionState(hostId, 'running');
          clearSessionUnread(hostId);
        }
      } else if (event.type === 'chat.turn_end' && event.sessionId) {
        const hostId = resolveEventHostId(event.sessionId);
        const status = String(event.status || 'completed').toLowerCase();
        const isFailed = status === 'failed' || status === 'error';
        updateSessionState(hostId, isFailed ? 'error' : 'idle');
        if (status === 'cancelled' || status === 'interrupted') {
          clearSessionUnread(hostId);
        } else if (!isDelegatedSessionInStore(hostId, stateDataRef.current)) {
          const isViewing = modeRef.current === 'chat'
            && activeSessionIdRef.current === hostId
            && (typeof document === 'undefined' || !document.hidden);
          if (!isViewing) {
            markSessionUnread(hostId, isFailed ? 'error' : 'completed');
          } else {
            clearSessionUnread(hostId);
          }
        }
      } else if (event.type === 'chat.relay') {
        void refreshShell();
      } else if (event.type === 'chat.meta' && event.title && event.sessionId) {
        setStateData(old => {
          if (!old) return old;
          const prefTitle = String(old.store?.sessionPrefs?.[event.sessionId]?.title || '').trim();
          if (prefTitle && !event.titleExplicit) return old;
          return {
            ...old,
            sessions: (old.sessions || []).map(s => s.id === event.sessionId ? { ...s, title: event.title } : s),
            ...(event.titleExplicit ? {
              store: {
                ...old.store,
                sessionPrefs: {
                  ...(old.store?.sessionPrefs || {}),
                  [event.sessionId]: { ...(old.store?.sessionPrefs?.[event.sessionId] || {}), title: event.title },
                },
              },
            } : {}),
          };
        });
      } else if (event.type === 'engine.status') {
        if (event.connected) setError(old => old && old.includes('Antigravity CLI 进程已退出') ? '' : old);
        void refreshShell();
      } else if (event.type === 'catalog.updated') {
        void refreshShell();
        if (String(event.reason || '').startsWith('ai-wb-')) {
          setEpochGeneration(v => v + 1);
        }
      } else if (event.type === 'delegation.updated' && (event.delegation?.childSessionId || event.delegation?.status !== 'running')) {
        void refreshShell();
      }
    });
  }, [refreshShell, markSessionUnread, clearSessionUnread, resolveEventHostId, updateSessionState]);

  const runAction = async fn => {
    setBusy(true);
    setError('');
    try { await fn(); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };

  const toggleTheme = () => {
    const root = document.documentElement;
    root.classList.add('wb-theme-switching');
    const nextDark = !root.classList.contains('dark');
    root.classList.toggle('dark', nextDark);
    setIsDark(nextDark);
    try { localStorage.setItem('wb-theme', nextDark ? 'dark' : 'light'); } catch {}
    void root.offsetHeight;
    root.classList.remove('wb-theme-switching');
  };

  const updateSessionPref = async (sessionId, patch) => {
    try {
      const res = await bridge.post('/session/pref', { sessionId, ...patch });
      setStateData(old => old ? {
        ...old,
        store: { ...old.store, sessionPrefs: res.sessionPrefs || {} },
      } : old);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleConfirmDeleteSession = async () => {
    if (!deleteTarget || deleteBusy) return;
    const target = deleteTarget;
    setDeleteBusy(true);
    setError('');
    try {
      await bridge.post('/session/delete', { sessionId: target.id });
      clearComposerDraft(target.id);
      clearSessionUnread(target.id);
      setDeleteTarget(null);
      if (activeSessionId === target.id) {
        setActiveSessionId(null);
        setChatNavTarget(null);
        if (mode === 'chat') setMode('epoch');
      }
      await refreshShell();
      setEpochGeneration(v => v + 1);
    } catch (err) {
      setError(`删除对话失败：${err.message}`);
    } finally {
      setDeleteBusy(false);
    }
  };

  const openSettings = (initialTab = 'general') => {
    setSettingsTab(initialTab === 'models' ? 'models' : 'general');
    setPanel('settings');
  };

  const openPanel = kind => {
    if (kind === 'settings') {
      openSettings('general');
      return;
    }
    if (kind === 'import') {
      void runAction(async () => {
        setPanel('import');
        setImportPreview(await bridge.post('/import-store', { preview: true }));
      });
    } else if (kind === 'recovery') {
      void runAction(async () => {
        setPanel('recovery');
        const r = await bridge.get('/operations');
        setOperations(r.operations.filter(op => op.stage !== 'complete' && op.kind !== 'ai-workbench'));
      });
    } else {
      setPanel(kind);
    }
  };

  const agy = engines.find(e => e.id === 'agy');
  const allLiveSessions = (stateData?.sessions || []).filter(s => (
    isLiveSessionKey(s.id) && !stateData?.store?.sessions?.[s.id]?.hiddenByRelay
  ));
  const sessionPrefs = stateData?.store?.sessionPrefs || {};
  sessionPrefsRef.current = sessionPrefs;
  updateSessionPrefRef.current = updateSessionPref;
  const bindings = stateData?.store?.sessions || {};
  const workspaces = listWorkspaces(stateData || {});
  const wsNameByKey = new Map(workspaces.map(w => [workspaceIdentity(w.path), w.name]));
  const q = sideQuery.trim().toLowerCase();
  const filteredSessions = allLiveSessions.filter(s => {
    if (!q) return true;
    const ws = workspaceOf(s, stateData || {});
    const wsName = wsNameByKey.get(workspaceIdentity(ws)) || baseLabel(ws);
    return `${s.title || ''} ${wsName} ${ws || ''} ${s.id}`.toLowerCase().includes(q);
  });

  const pinnedSessions = [];
  const archivedSessions = [];
  const groupedByWorkspace = new Map();
  // Seed registered projects so newly created projects also appear cleanly in the tree
  if (!q) {
    for (const ws of workspaces) {
      const key = workspaceIdentity(ws.path);
      if (!groupedByWorkspace.has(key)) {
        groupedByWorkspace.set(key, { key, path: ws.path, name: ws.name, sessions: [] });
      }
    }
  }
  for (const s of filteredSessions) {
    const pref = sessionPrefs[s.id] || {};
    if (pref.archived) {
      archivedSessions.push(s);
    } else if (pref.pinned) {
      pinnedSessions.push(s);
    } else {
      const ws = workspaceOf(s, stateData || {}) || '';
      const key = workspaceIdentity(ws);
      if (!groupedByWorkspace.has(key)) {
        groupedByWorkspace.set(key, { key, path: ws, name: wsNameByKey.get(key) || baseLabel(ws), sessions: [] });
      }
      groupedByWorkspace.get(key).sessions.push(s);
    }
  }
  const workspaceGroups = [...groupedByWorkspace.values()].filter(g => g.sessions.length > 0 || !q);
  const sidebarWsPaths = React.useMemo(() => workspaceGroups.map(g => g.path).filter(Boolean), [workspaceGroups]);
  const sidebarReposByWs = useMultiWorkspaceRepos(sidebarWsPaths, stateData?.store);

  // Map specialist delegated child session -> parent Hub session ID & latest delegation metadata
  const { delegatedParentMap, delegationByChildId } = React.useMemo(() => {
    const map = new Map();
    const meta = new Map();
    for (const [sid, b] of Object.entries(bindings)) {
      if (b?.delegatedFrom && b.delegatedFrom !== sid) map.set(sid, b.delegatedFrom);
    }
    const dels = Object.values(stateData?.store?.delegations || {})
      .filter(d => d?.childSessionId)
      .sort((a, b) => String(b.completedAt || b.startedAt || '').localeCompare(String(a.completedAt || a.startedAt || '')));
    for (const d of dels) {
      if (!meta.has(d.childSessionId)) meta.set(d.childSessionId, d);
      if (d.parentSessionId && d.childSessionId !== d.parentSessionId && !map.has(d.childSessionId)) {
        map.set(d.childSessionId, d.parentSessionId);
      }
    }
    return { delegatedParentMap: map, delegationByChildId: meta };
  }, [bindings, stateData?.store?.delegations]);

  const pinnedIdSet = new Set(pinnedSessions.map(s => s.id));
  const pinnedDelegatedKids = new Map();
  for (const g of workspaceGroups) {
    g.sessions = g.sessions.filter(s => {
      const delParent = delegatedParentMap.get(s.id);
      if (delParent && pinnedIdSet.has(delParent)) {
        if (!pinnedDelegatedKids.has(delParent)) pinnedDelegatedKids.set(delParent, []);
        pinnedDelegatedKids.get(delParent).push(s);
        return false;
      }
      return true;
    });
  }

  // Fold delegated specialist children cleanly under their parent Hub session.
  // Forked child conversations are intentionally listed flat as standalone rows in the sidebar;
  // parent-child fork relationships are shown only in the Branch Graph Canvas and Session Board.
  const buildTreeRows = list => {
    const byId = new Map(list.map(s => [s.id, s]));
    const delegatedKids = new Map();
    const roots = [];
    for (const s of list) {
      const delParent = delegatedParentMap.get(s.id);
      if (delParent && byId.has(delParent) && delParent !== s.id) {
        if (!delegatedKids.has(delParent)) delegatedKids.set(delParent, []);
        delegatedKids.get(delParent).push(s);
        continue;
      }
      roots.push(s);
    }
    return roots.map(node => ({
      session: node,
      depth: 0,
      delegatedChildren: delegatedKids.get(node.id) || [],
      forkMeta: null,
    }));
  };

  const boardSummary = React.useMemo(() => {
    const { threads } = buildBoardThreads({
      store: stateData?.store || {},
      sessions: stateData?.sessions || [],
      globalApprovals,
      globalQuestions,
      activeDelegationIds: stateData?.activeDelegationIds ?? null,
    });
    let active = 0;
    let attention = 0;
    let total = 0;
    for (const t of threads) {
      if (t.isArchived) continue;
      total += 1;
      if (t.boardColumn === 'attention') attention += 1;
      else if (t.boardColumn === 'running') active += 1;
    }
    return { active, attention, total };
  }, [stateData?.store, stateData?.sessions, globalApprovals, globalQuestions]);
  const jumpToSession = React.useCallback((sessionId, navOpts = null) => {
    if (!sessionId) return;
    revealForkAncestors(sessionId);
    const data = stateDataRef.current;
    const targetSess = (data?.sessions || []).find(s => s.id === sessionId);
    const targetCwd = targetSess?.cwd || data?.store?.sessions?.[sessionId]?.project || '';
    if (targetCwd) {
      setCollapsedGroups(old => old[targetCwd] ? { ...old, [targetCwd]: false } : old);
    }
    setChatNavTarget(navOpts ? { sessionId, ...navOpts } : null);
    setActiveSessionId(sessionId);
    setMode('chat');
  }, [revealForkAncestors]);

  const backgroundApprovals = globalApprovals.filter(a => mode !== 'chat' || a.sessionId !== activeSessionId);
  const backgroundQuestions = globalQuestions.filter(q => q.sessionId && (mode !== 'chat' || q.sessionId !== activeSessionId));
  const approvalSessionMap = React.useMemo(() => new Map((stateData?.sessions || []).map(s => [s.id, s])), [stateData?.sessions]);
  const primaryBgApproval = React.useMemo(() => (
    backgroundApprovals.find(a => approvalSessionMap.has(a.sessionId)) || backgroundApprovals[0] || null
  ), [backgroundApprovals, approvalSessionMap]);
  const bgApprovalSessionCount = React.useMemo(() => new Set(backgroundApprovals.map(a => a.sessionId).filter(Boolean)).size, [backgroundApprovals]);
  const primaryBgQuestion = React.useMemo(() => (
    backgroundQuestions.find(q => approvalSessionMap.has(q.sessionId)) || backgroundQuestions[0] || null
  ), [backgroundQuestions, approvalSessionMap]);
  const bgQuestionSessionCount = React.useMemo(() => new Set(backgroundQuestions.map(q => q.sessionId).filter(Boolean)).size, [backgroundQuestions]);

  const openEpochView = nextView => {
    setEpochInitialView(nextView);
    setEpochActiveKind(nextView.kind || 'home');
    setEpochGeneration(v => v + 1);
    setMode('epoch');
  };

  const openBoardWithContext = (overrides = {}) => {
    const hasExplicitWs = overrides.workspace !== undefined || overrides.project !== undefined;
    let contextWorkspace = '';
    if (!hasExplicitWs && mode === 'chat' && activeSessionId) {
      const curSession = (stateData?.sessions || []).find(s => s.id === activeSessionId);
      contextWorkspace = curSession?.cwd || bindings[activeSessionId]?.project || '';
    }
    openEpochView({
      kind: 'board',
      ...(contextWorkspace ? { contextWorkspace } : {}),
      ...overrides,
    });
  };

  const openRulesView = (draftSeed = null) => {
    if (draftSeed) setRuleDraftSeed(draftSeed);
    setMode('rules');
  };

  const openOrchestratorView = () => {
    setMode('orchestrator');
  };

  const openNewChatFor = async (target = '') => {
    if (creatingChat) return;
    const seed = (target && typeof target === 'object')
      ? target
      : (target ? { cwd: String(target) } : {});
    let targetCwd = typeof seed.cwd === 'string' ? seed.cwd.trim() : '';
    if (!targetCwd && mode === 'chat' && activeSessionId) {
      const curSession = (stateData?.sessions || []).find(s => s.id === activeSessionId);
      const boundProj = bindings[activeSessionId]?.project;
      targetCwd = (typeof boundProj === 'string' && boundProj.trim()) ? boundProj.trim() : (curSession?.cwd || '');
    }
    if (!targetCwd) {
      // Prefer a workspace that already has conversations (most recently active), falling back to board context or first workspace
      targetCwd = workspaceGroups.find(g => g.path && g.sessions.length > 0)?.path
        || epochInitialView?.workspace
        || epochInitialView?.contextWorkspace
        || workspaces.find(w => w?.path)?.path
        || '';
    }
    // No workspace configured yet -> fall back to inline NewChatPane so user can pick a directory
    if (!targetCwd) {
      if (mode !== 'new-chat') {
        prevViewBeforeNewChatRef.current = { mode, sessionId: activeSessionId };
      }
      setNewChatSeed(Object.keys(seed).length ? seed : null);
      setNewChatKey(v => v + 1);
      setMode('new-chat');
      return;
    }

    const initCats = Array.isArray(seed.categories)
      ? cleanCategoryIds(seed.categories)
      : (typeof seed.category === 'string' && seed.category.trim() ? cleanCategoryIds([seed.category]) : []);
    const initRepos = cleanRepos(seed.repos);
    const defaultTitle = (typeof seed.defaultTitle === 'string' && seed.defaultTitle.trim()) || '新对话';

    setCreatingChat(true);
    setError('');
    try {
      const res = await bridge.post('/session/create', {
        engine: seed.engine || 'agy',
        project: targetCwd,
        ...(Array.isArray(seed.versions) && seed.versions.length ? { versions: seed.versions } : {}),
        ...(Array.isArray(seed.tasks) && seed.tasks.length ? { tasks: seed.tasks } : {}),
        name: defaultTitle,
        ...(initCats.length ? { categories: initCats } : {}),
        ...(initRepos.length ? { repos: initRepos } : {}),
        prompt: '',
      });
      await refreshShell();
      setEpochGeneration(v => v + 1);
      setChatNavTarget(null);
      setActiveSessionId(res.childId);
      setMode('chat');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (mode !== 'new-chat') {
        prevViewBeforeNewChatRef.current = { mode, sessionId: activeSessionId };
      }
      setNewChatSeed({ ...seed, cwd: targetCwd });
      setNewChatKey(v => v + 1);
      setMode('new-chat');
    } finally {
      setCreatingChat(false);
    }
  };

  const renderSessionRow = (session, depth = 0, forkMeta = null, opts = null, delMeta = null) => {
    const pref = sessionPrefs[session.id] || {};
    const waiting = globalApprovals.some(a => a.sessionId === session.id) || session.state === 'waiting_approval';
    const waitingQuestion = globalQuestions.some(q => q.sessionId === session.id) || session.state === 'waiting_input';
    const running = session.state === 'running';
    const errored = !waiting && !waitingQuestion && !running && opts?.showErrorDot && session.state === 'error';
    const isActive = mode === 'chat' && activeSessionId === session.id;
    const isFork = false;
    const relTime = fmtRelativeTime(session.updatedAt || session.createdAt);
    const provPrefix = String(session.id || '').split(':')[0];
    const rawProvBadge = !opts?.hideProvBadge && provPrefix && provPrefix !== 'agy' ? shortProviderBadge(session, stateData?.store?.providers) : '';
    const provBadge = opts?.compactProvBadge && rawProvBadge === 'WorkBuddy' ? 'WB' : rawProvBadge;
    const displayTitle = opts?.labelOverride || session.title || '未命名对话';
    const fullTitle = opts?.titleTooltip || session.title || '未命名对话';
    const boundProject = bindings[session.id]?.project;
    const rowCats = getCategories(stateData?.store, (typeof boundProject === 'string' && boundProject.trim()) ? boundProject : (session.cwd || ''));
    const rowCatIds = getSessionCategoryIds(pref, new Set(rowCats.map(c => c.id)));
    const rowCatMetas = rowCatIds.map(id => rowCats.find(c => c.id === id)).filter(Boolean);
    const rowCat = rowCatMetas[0] || null;
    const hasDraft = draftSessionIds.has(session.id);
    const draftTooltip = hasDraft ? getComposerDraftTooltip(session.id) : '';
    const unreadInfo = !isActive && !waiting && !waitingQuestion && !running && !isDelegatedSessionInStore(session.id, stateData)
      ? unreadSessions[session.id] || null
      : null;
    const isUnread = Boolean(unreadInfo);
    const unreadIsError = unreadInfo?.status === 'error';
    const rowRepos = cleanRepos(pref.repos);
    const rowWsPath = (typeof boundProject === 'string' && boundProject.trim()) ? boundProject : (session.cwd || '');
    const rowAvailableRepos = sidebarReposByWs.get(workspaceCategoryKey(rowWsPath)) || [];
    const renderKey = opts?.keyOverride || session.id;
    const multiRepoCount = opts?.showMultiRepoBadge && rowRepos.length > 1 ? rowRepos.length : 0;
    const dragWsKey = opts?.wsKeyOverride || workspaceCategoryKey(rowWsPath);
    const isDelChild = delegatedParentMap.has(session.id);
    const canDragToRepo = Boolean(rowAvailableRepos.length > 0 && dragWsKey && !isDelChild);

    return h('div', {
      key: renderKey,
      className: `wb-session-row ${isActive ? 'active' : ''} ${depth > 0 ? 'nested' : ''} ${forkMeta ? 'has-forks' : ''} ${delMeta?.open ? 'del-open' : ''} ${hasDraft ? 'has-draft' : ''} ${isUnread ? `unread ${unreadIsError ? 'unread-err' : ''}` : ''} ${sidebarCatSessionId === session.id ? 'cat-open' : ''}`,
      style: depth > 0 ? { marginLeft: `${depth * 14}px` } : undefined,
      onPointerDown: canDragToRepo ? e => {
        if (e.button !== 0) return;
        if (e.target?.closest?.('.wb-session-quick, .wb-fork-toggle, .wb-del-count-pill, .wb-fork-count-pill')) return;
        pointerDragRef.current = {
          sessionId: session.id,
          title: displayTitle,
          wsKey: dragWsKey,
          fromRepo: opts?.repoGroupKey || '',
          startX: e.clientX,
          startY: e.clientY,
          active: false,
        };
      } : undefined,
    },
    forkMeta ? h('button', {
      type: 'button',
      className: `wb-fork-toggle ${forkMeta.collapsed ? 'collapsed' : ''}`,
      'data-sidebar-fork-toggle': session.id,
      'aria-expanded': forkMeta.collapsed ? 'false' : 'true',
      'aria-label': `${forkMeta.collapsed ? '展开' : '折叠'} ${forkMeta.count} 个分叉对话`,
      title: `${forkMeta.collapsed ? '展开' : '折叠'} ${forkMeta.count} 个分叉对话`,
      onClick: e => { e.stopPropagation(); toggleForkCollapse(session.id); },
    }, h(ChevronMiniIcon, { collapsed: forkMeta.collapsed })) : null,
    h('button', {
      type: 'button',
      className: `wb-session-item ${isActive ? 'active' : ''}`,
      'data-sidebar-session': session.id,
      onClick: () => {
        if (suppressClickRef.current) return;
        clearSessionUnread(session.id);
        setChatNavTarget(null);
        setActiveSessionId(session.id);
        setMode('chat');
      },
    },
    waiting || waitingQuestion
      ? h('span', { className: 'wb-session-dot warn', title: waiting ? '等待授权' : '等待回复提问' })
      : running
        ? h('span', { className: 'wb-session-dot running', title: '运行中' })
        : isUnread
          ? h('span', {
              className: `wb-session-dot ${unreadIsError ? 'err' : 'unread'}`,
              title: unreadIsError ? '执行出错，尚未查看' : '已完成，尚未查看',
            })
          : errored
            ? h('span', { className: 'wb-session-dot err', title: '执行出错' })
            : isFork
              ? h(BranchMiniIcon)
              : null,
    h('span', { className: 'wb-session-title', title: fullTitle }, displayTitle),
    multiRepoCount > 1 ? h('span', { className: 'wb-multi-repo-badge', title: `跨 ${multiRepoCount} 个仓库：${rowRepos.join(' / ')}` }, `${multiRepoCount}仓`) : null,
    provBadge ? h('span', { className: `wb-session-eng ${provPrefix}` }, provBadge) : null),
    isUnread ? h('span', {
      className: `wb-unread-pill ${unreadIsError ? 'err' : ''}`,
      'data-sidebar-unread': session.id,
      title: unreadIsError ? '执行出错，点击查看' : '已完成，点击查看',
    }, unreadIsError ? '出错' : '未读') : null,
    hasDraft ? h('button', {
      type: 'button',
      className: 'wb-draft-pill',
      'data-sidebar-draft': session.id,
      title: draftTooltip,
      'aria-label': draftTooltip || '有未发出草稿',
      onClick: e => { e.stopPropagation(); setChatNavTarget(null); setActiveSessionId(session.id); setMode('chat'); },
    }, h(DraftMiniIcon), h('span', { className: 'wb-draft-pill-label' }, '草稿')) : null,
    forkMeta?.collapsed ? h('button', {
      type: 'button',
      className: `wb-fork-count-pill ${forkMeta.hasUrgent ? 'urgent' : ''}`,
      'data-sidebar-fork-count': session.id,
      title: `已折叠 ${forkMeta.count} 个分叉对话，点击展开`,
      'aria-label': `展开 ${forkMeta.count} 个分叉对话`,
      onClick: e => { e.stopPropagation(); toggleForkCollapse(session.id); },
    }, h(BranchMiniIcon), h('span', null, String(forkMeta.count))) : null,
    delMeta ? h('button', {
      type: 'button',
      className: `wb-del-count-pill ${delMeta.open ? 'open' : ''} ${delMeta.anyWaiting ? 'urgent' : delMeta.anyRunning ? 'running' : ''}`,
      'data-sidebar-del-toggle': delMeta.parentId,
      'aria-expanded': delMeta.open ? 'true' : 'false',
      'aria-label': delMeta.ariaLabel,
      title: delMeta.tooltip,
      onClick: e => { e.stopPropagation(); delMeta.toggle(); },
    },
    delMeta.anyWaiting
      ? h('span', { className: 'wb-del-pill-dot warn' })
      : delMeta.anyRunning
        ? h('span', { className: 'wb-del-pill-dot running' })
        : h(DelegateMiniIcon),
    h('span', null, String(delMeta.count))) : null,
    waiting
      ? h('span', { className: 'wb-approval-tag wb-session-meta' }, '待授权')
      : waitingQuestion
        ? h('span', { className: 'wb-approval-tag wb-session-meta' }, '待回复')
        : relTime
          ? h('span', { className: 'wb-session-age' }, relTime)
          : null,
    h('div', { className: 'wb-session-quick' },
      h('div', { className: 'wb-side-cat-wrap', style: { position: 'relative', display: 'inline-flex' } },
        h('button', {
          type: 'button',
          className: `wb-session-act ${rowCat ? 'on' : ''}`,
          title: rowCatMetas.length ? `标签：${rowCatMetas.map(c => c.name).join('、')}（点击多选修改）` : '快捷修改标签',
          'aria-label': '快捷修改标签',
          onClick: e => {
            e.stopPropagation();
            if (sidebarCatSessionId === session.id) {
              setSidebarCatSessionId(null);
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const estHeight = Math.min(280, (rowCats.length + 1) * 30 + 16);
            const spaceBelow = window.innerHeight - rect.bottom - 12;
            const openUp = spaceBelow < estHeight && rect.top > spaceBelow;
            const top = openUp ? Math.max(8, rect.top - estHeight - 4) : Math.min(window.innerHeight - estHeight - 8, rect.bottom + 4);
            const right = Math.max(8, window.innerWidth - rect.right);
            setSidebarCatPos({ top, right, maxHeight: Math.max(120, Math.min(320, openUp ? rect.top - 12 : window.innerHeight - rect.bottom - 12)) });
            setSidebarCatSessionId(session.id);
          },
        }, h('span', {
          className: 'bd-cat-dot',
          style: {
            background: rowCat?.color || 'currentColor',
            opacity: rowCat ? 1 : 0.65,
          },
        })),
        sidebarCatSessionId === session.id ? h('div', {
          className: 'bd-quick-cat-pop wb-side-cat-pop',
          style: sidebarCatPos ? {
            position: 'fixed',
            top: `${sidebarCatPos.top}px`,
            right: `${sidebarCatPos.right}px`,
            left: 'auto',
            maxHeight: `${sidebarCatPos.maxHeight}px`,
            overflowY: 'auto',
            zIndex: 9999,
          } : undefined,
          onClick: e => e.stopPropagation(),
        },
        h('div', { className: 'bd-quick-cat-head' },
          h('span', null, '标签（多选）'),
          rowCatIds.length > 0 ? h('button', {
            type: 'button',
            className: 'wb-link-btn',
            style: { fontSize: '11px' },
            onClick: () => void updateSessionPref(session.id, { categories: [] }),
          }, '清空') : null),
        rowCats.map(c => {
          const on = rowCatIds.includes(c.id);
          return h('button', {
            key: c.id,
            type: 'button',
            className: `bd-quick-cat-opt ${on ? 'active' : ''}`,
            'aria-pressed': on,
            onClick: () => {
              const next = on ? rowCatIds.filter(x => x !== c.id) : cleanCategoryIds([...rowCatIds, c.id]);
              void updateSessionPref(session.id, { categories: next });
            },
          },
          h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
          h('span', { style: { flex: 1, textAlign: 'left' } }, c.name),
          on ? h('span', { className: 'bd-opt-check', style: { color: c.color } }, '✓') : null);
        }),
        rowAvailableRepos.length > 0 ? h(React.Fragment, null,
          h('div', { className: 'wb-cat-pop-divider', style: { margin: '5px 0' } }),
          h('div', { className: 'wb-side-repo-head' }, '关联仓库（多选）'),
          h('div', { className: 'wb-side-repo-chips' },
            rowAvailableRepos.map(r => {
              const on = rowRepos.includes(r.name);
              return h('button', {
                key: r.name,
                type: 'button',
                className: `bd-repo-toggle ${on ? 'active' : ''}`,
                onClick: () => {
                  const next = on ? rowRepos.filter(x => x !== r.name) : cleanRepos([...rowRepos, r.name]);
                  void updateSessionPref(session.id, { repos: next });
                },
              }, on ? `✓ ${r.name}` : r.name);
            }))) : null) : null),
      h('button', {
        type: 'button',
        className: `wb-session-act ${pref.pinned ? 'on' : ''}`,
        title: pref.pinned ? '取消置顶' : '置顶对话',
        'aria-label': pref.pinned ? '取消置顶' : '置顶对话',
        onClick: e => { e.stopPropagation(); void updateSessionPref(session.id, { pinned: !pref.pinned, archived: false }); },
      }, h(PinIcon, { active: Boolean(pref.pinned) })),
      h('button', {
        type: 'button',
        className: 'wb-session-act',
        title: pref.archived ? '从归档恢复' : '归档隐藏',
        'aria-label': pref.archived ? '从归档恢复' : '归档隐藏',
        onClick: e => { e.stopPropagation(); void updateSessionPref(session.id, { archived: !pref.archived, pinned: false }); },
      }, h(ArchiveIcon, { restore: Boolean(pref.archived) })),
      h('button', {
        type: 'button',
        className: 'wb-session-act',
        title: '移动到其他项目',
        'aria-label': `移动对话 ${session.title || '未命名对话'} 到其他项目`,
        'data-sidebar-move': session.id,
        onClick: e => { e.stopPropagation(); setMoveTarget(session); },
      }, h(MoveFolderIcon)),
      h('button', {
        type: 'button',
        className: 'wb-session-act danger',
        title: '删除对话',
        'aria-label': `删除对话 ${session.title || '未命名对话'}`,
        'data-sidebar-delete': session.id,
        onClick: e => { e.stopPropagation(); setDeleteTarget(session); },
      }, h(TrashIcon))));
  };

  const buildDelegationMeta = (parentId, delKids) => {
    if (!delKids?.length) return null;
    const childActive = delKids.some(c => mode === 'chat' && activeSessionId === c.id);
    const delOpen = Boolean(expandedDelegations[parentId] || childActive || q);
    const anyRunning = delKids.some(c => c.state === 'running');
    const anyWaiting = delKids.some(c => (
      globalApprovals.some(a => a.sessionId === c.id)
      || globalQuestions.some(qItem => qItem.sessionId === c.id)
      || c.state === 'waiting_approval'
      || c.state === 'waiting_input'
    ));

    // Group multiple delegations targeting the same specialist into one compact collapsible row
    const byAgent = new Map();
    for (const child of delKids) {
      const del = delegationByChildId.get(child.id);
      const titleStr = String(child.title || '').trim();
      const titleMatch = /^\[专精\]\s*([^·|—]+?)(?:\s*[·|—]|$)/.exec(titleStr);
      const parsedName = titleMatch ? titleMatch[1].trim() : '';
      const label = del?.agentName || parsedName || titleStr || '专精';
      const agentKey = `${parentId}::${del?.agentId || parsedName || label}`;
      if (!byAgent.has(agentKey)) {
        byAgent.set(agentKey, { key: agentKey, label, items: [] });
      }
      byAgent.get(agentKey).items.push(child);
    }
    const groups = [...byAgent.values()].map(g => {
      const items = [...g.items].sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
      const latest = items[0];
      const gRunning = items.some(c => c.state === 'running');
      const gWaiting = items.some(c => (
        globalApprovals.some(a => a.sessionId === c.id)
        || globalQuestions.some(qItem => qItem.sessionId === c.id)
        || c.state === 'waiting_approval'
        || c.state === 'waiting_input'
      ));
      const gError = !gRunning && !gWaiting && items.every(c => c.state === 'error');
      const gActive = items.some(c => mode === 'chat' && activeSessionId === c.id);
      const provPrefix = String(latest?.id || '').split(':')[0];
      const rawProvBadge = provPrefix && provPrefix !== 'agy' ? shortProviderBadge(latest, stateData?.store?.providers) : '';
      const provBadge = rawProvBadge === 'WorkBuddy' ? 'WB' : rawProvBadge;
      return {
        ...g,
        items,
        latest,
        anyRunning: gRunning,
        anyWaiting: gWaiting,
        anyError: gError,
        anyActive: gActive,
        provPrefix,
        provBadge,
        relTime: fmtRelativeTime(latest?.updatedAt || latest?.createdAt),
      };
    }).sort((a, b) => {
      if (a.anyRunning !== b.anyRunning) return a.anyRunning ? -1 : 1;
      if (a.anyWaiting !== b.anyWaiting) return a.anyWaiting ? -1 : 1;
      return Number(b.latest?.updatedAt || b.latest?.createdAt || 0) - Number(a.latest?.updatedAt || a.latest?.createdAt || 0);
    });

    const summaryText = groups.length < delKids.length
      ? `${delKids.length} 条专精委派 · ${groups.length} 个专精`
      : `${delKids.length} 条专精委派`;
    const statusHint = anyWaiting ? '（有待处理）' : anyRunning ? '（执行中）' : '';

    return {
      parentId,
      count: delKids.length,
      agentCount: groups.length,
      open: delOpen,
      anyRunning,
      anyWaiting,
      groups,
      summaryText,
      ariaLabel: `${delOpen ? '收起' : '展开'} ${summaryText}`,
      tooltip: `${summaryText}${statusHint}，点击${delOpen ? '收起' : '展开'}`,
      toggle: () => setExpandedDelegations(old => ({ ...old, [parentId]: !delOpen })),
    };
  };

  const renderDelegatedSubtree = (delMeta, baseDepth = 0) => {
    if (!delMeta?.open) return null;
    return h('div', {
      className: 'wb-del-subtree',
      'data-sidebar-del-panel': delMeta.parentId,
      style: { marginLeft: `${(baseDepth + 1) * 14}px` },
    },
    delMeta.groups.map(g => {
      // Single delegation for a specialist renders directly as a compact row (no redundant nesting click)
      if (g.items.length === 1) {
        const child = g.items[0];
        const del = delegationByChildId.get(child.id);
        const rawTitle = String(child.title || '').trim();
        const briefLine = String(del?.brief || '').replace(/\s+/g, ' ').trim();
        return renderSessionRow(child, 0, null, {
          compactProvBadge: true,
          showErrorDot: true,
          labelOverride: g.label,
          titleTooltip: briefLine ? `${g.label} · ${briefLine}` : (rawTitle || g.label),
        });
      }
      const agentOpen = Boolean(expandedDelAgents[g.key] || g.anyActive || q);
      return h('div', { key: g.key, className: 'wb-del-agent-group', 'data-sidebar-del-agent-group': g.key },
        h('button', {
          type: 'button',
          className: `wb-del-agent-row ${agentOpen ? 'open' : ''} ${g.anyActive ? 'active' : ''}`,
          'data-sidebar-del-agent-toggle': g.key,
          title: `${g.label}（${g.items.length} 个会话，点击${agentOpen ? '收起' : '展开'}）`,
          onClick: () => setExpandedDelAgents(old => ({ ...old, [g.key]: !agentOpen })),
        },
        h(ChevronMiniIcon, { collapsed: !agentOpen }),
        g.anyWaiting
          ? h('span', { className: 'wb-session-dot warn' })
          : g.anyRunning
            ? h('span', { className: 'wb-session-dot running' })
            : g.anyError
              ? h('span', { className: 'wb-session-dot err' })
              : null,
        h('span', { className: 'wb-del-agent-name' }, g.label),
        h('span', { className: 'wb-del-agent-cnt' }, `${g.items.length}`),
        g.provBadge ? h('span', { className: `wb-session-eng ${g.provPrefix}` }, g.provBadge) : null,
        g.relTime ? h('span', { className: 'wb-session-age' }, g.relTime) : null),
        agentOpen ? h('div', { className: 'wb-del-agent-children' },
          g.items.map((child, idx) => {
            const del = delegationByChildId.get(child.id);
            const rawTitle = String(child.title || '').trim();
            const stripped = rawTitle.replace(/^\[专精\]\s*[^·|—]+?\s*[·|—]\s*/, '').trim();
            const briefLine = String(del?.brief || '').replace(/\s+/g, ' ').trim();
            const shortLabel = (stripped && stripped !== rawTitle ? stripped : (briefLine || stripped)) || `第 ${g.items.length - idx} 次委派`;
            return renderSessionRow(child, 0, null, {
              hideProvBadge: true,
              showErrorDot: true,
              labelOverride: shortLabel,
              titleTooltip: briefLine ? `${g.label} · ${briefLine}` : (rawTitle || shortLabel),
            });
          })) : null);
    }));
  };

  const totalUnreadCount = Object.keys(unreadSessions).filter(sid => !delegatedParentMap.has(sid)).length;
  const totalDraftCount = draftSessionIds.size;

  return h('div', { className: `wb-root ${sidebarCollapsed ? 'sidebar-collapsed' : ''}` },
    h('aside', {
      ref: sidebarRef,
      className: `wb-sidebar ${sidebarCollapsed ? 'collapsed' : ''} ${sidebarResizing ? 'resizing' : ''}`,
      style: sidebarCollapsed ? undefined : { '--wb-sidebar-width': `${sidebarWidth}px` },
      'aria-label': '工作台导航',
    },
      sidebarCollapsed ? h('div', { className: 'wb-rail-mini', 'data-sidebar-collapsed': '1' },
        h('button', {
          type: 'button',
          className: 'wb-rail-btn',
          'data-sidebar-toggle': '1',
          title: '展开侧边栏 (Ctrl+B)',
          'aria-label': '展开侧边栏',
          onClick: toggleSidebarCollapsed,
        }, h(SidebarToggleIcon, { collapsed: true })),
        h('div', { className: 'wb-rail-nav-pair' },
          h('button', {
            type: 'button',
            className: 'wb-rail-btn',
            'data-nav-back': '1',
            disabled: !navHistoryState.canBack,
            title: '后退 (Alt+←)',
            'aria-label': '后退',
            onClick: () => navigateHistory(-1),
          }, h(NavArrowIcon, { dir: 'back' })),
          h('button', {
            type: 'button',
            className: 'wb-rail-btn',
            'data-nav-forward': '1',
            disabled: !navHistoryState.canForward,
            title: '前进 (Alt+→)',
            'aria-label': '前进',
            onClick: () => navigateHistory(1),
          }, h(NavArrowIcon, { dir: 'forward' }))),
        h('div', { className: 'wb-rail-sep' }),
        h('button', {
          type: 'button',
          className: 'wb-rail-btn wb-rail-new',
          title: '新建对话',
          'aria-label': '新建对话',
          onClick: () => openNewChatFor(''),
        }, h(PlusMiniIcon)),
        h('button', {
          type: 'button',
          className: `wb-rail-btn ${mode === 'epoch' && epochActiveKind === 'home' ? 'active' : ''}`,
          title: '首页总览',
          'aria-label': '首页总览',
          onClick: () => openEpochView({ kind: 'home' }),
        }, h(NavIcon, { kind: 'home' })),
        h('button', {
          type: 'button',
          className: `wb-rail-btn ${mode === 'epoch' && (epochActiveKind === 'canvas' || epochActiveKind === 'merge-lineage') ? 'active' : ''}`,
          title: '分支关系画布',
          'aria-label': '分支关系画布',
          onClick: () => openEpochView({ kind: 'canvas' }),
        }, h(NavIcon, { kind: 'canvas' })),
        h('button', {
          type: 'button',
          className: `wb-rail-btn ${mode === 'epoch' && epochActiveKind === 'board' ? 'active' : ''}`,
          title: '会话看板',
          'aria-label': '会话看板',
          onClick: () => openBoardWithContext(),
        }, h(NavIcon, { kind: 'board' }),
          (totalUnreadCount > 0 || boardSummary.attention > 0)
            ? h('span', { className: `wb-rail-dot ${boardSummary.attention > 0 ? 'warn' : 'unread'}` })
            : null),
        h('button', {
          type: 'button',
          className: `wb-rail-btn ${mode === 'rules' ? 'active' : ''}`,
          'data-nav-rules': '1',
          title: '规则与提示词',
          'aria-label': '规则与提示词',
          onClick: () => openRulesView(),
        }, h(NavIcon, { kind: 'rules' })),
        h('button', {
          type: 'button',
          className: `wb-rail-btn ${mode === 'orchestrator' ? 'active' : ''}`,
          'data-nav-orchestrator': '1',
          title: 'AI 编排器',
          'aria-label': 'AI 编排器',
          onClick: () => openOrchestratorView(),
        }, h(NavIcon, { kind: 'orchestrator' })),
        totalDraftCount > 0 ? h('span', {
          className: 'wb-rail-draft-indicator',
          title: `${totalDraftCount} 个对话有未发出草稿（点击展开查看）`,
          onClick: toggleSidebarCollapsed,
        }) : null,
        h('div', { className: 'wb-rail-spacer' }),
        h('button', {
          type: 'button',
          className: 'wb-rail-btn wb-theme-btn',
          title: '切换浅色/深色',
          'aria-label': '切换浅色/深色',
          onClick: toggleTheme,
        }, h(ThemeIcon, { dark: isDark }))) : h(React.Fragment, null,
      h('div', { className: 'wb-side-top-bar' },
        h('div', { className: 'wb-history-nav' },
          h('button', {
            type: 'button',
            className: 'wb-icon-ctrl',
            'data-nav-back': '1',
            disabled: !navHistoryState.canBack,
            title: '后退 (Alt+←)',
            'aria-label': '后退',
            onClick: () => navigateHistory(-1),
          }, h(NavArrowIcon, { dir: 'back' })),
          h('button', {
            type: 'button',
            className: 'wb-icon-ctrl',
            'data-nav-forward': '1',
            disabled: !navHistoryState.canForward,
            title: '前进 (Alt+→)',
            'aria-label': '前进',
            onClick: () => navigateHistory(1),
          }, h(NavArrowIcon, { dir: 'forward' }))),
        h('div', {
          className: 'wb-engine-pill wb-engine-pill-compact',
          title: agy?.connected
            ? `Antigravity CLI ${agy.version || ''}`
            : agy?.connecting
              ? '正在后台连接 Antigravity CLI，历史会话可直接浏览'
              : (agy?.error || 'Antigravity CLI 未连接'),
        },
          h('span', { className: `wb-engine-dot ${agy?.connected ? 'ok' : (!stateData || agy?.connecting) ? 'boot' : 'down'}` }),
          (!stateData || agy?.connecting)
            ? h('span', null, '连接中')
            : agy?.connected
              ? h('span', null, agy.version ? `v${agy.version.replace(/^v/, '')}` : '已连接')
              : h('button', { className: 'wb-link-btn', style: { padding: 0, fontSize: 11 }, disabled: busy, onClick: () => runAction(async () => { await bridge.post('/engines/reconnect', {}); await refreshShell(); }) }, '重连')),
        h('button', {
          type: 'button',
          className: 'wb-icon-ctrl',
          'data-sidebar-toggle': '1',
          title: '收起侧边栏 (Ctrl+B)',
          'aria-label': '收起侧边栏',
          onClick: toggleSidebarCollapsed,
        }, h(SidebarToggleIcon, { collapsed: false }))),
      h('div', { className: 'wb-brand-row' },
        h('div', { className: 'wb-brand' },
          h('span', { className: 'epoch-mark' }, h(BrandGlyph)),
          h('div', { className: 'wb-brand-text' },
            h('strong', null, 'AgentSymphony'),
            h('span', { className: 'wb-brand-sub' }, 'Conduct Models. Ship in Harmony.')))),
      h('button', {
        className: 'wb-btn wb-btn-primary wb-new-chat-btn',
        disabled: creatingChat,
        onClick: () => void openNewChatFor(''),
      }, creatingChat ? '创建中…' : '+ 新建对话'),
      h('div', { className: 'wb-side-search-wrap' },
        h('input', {
          className: 'wb-side-search',
          'aria-label': '筛选对话',
          placeholder: '搜索对话…',
          value: sideQuery,
          onChange: e => setSideQuery(e.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'wb-cmdk-trigger',
          title: '打开全局命令面板 (Ctrl+K)',
          'aria-label': '打开全局命令面板',
          onClick: () => setCmdkOpen(true),
        }, 'Ctrl K')),
      h('nav', { className: 'wb-nav-group', 'aria-label': '主视图' },
        h('button', { className: `wb-nav-item ${mode === 'epoch' && epochActiveKind === 'home' ? 'active' : ''}`, onClick: () => openEpochView({ kind: 'home' }) },
          h(NavIcon, { kind: 'home' }),
          h('span', null, '首页总览')),
        h('button', { className: `wb-nav-item ${mode === 'epoch' && (epochActiveKind === 'canvas' || epochActiveKind === 'merge-lineage') ? 'active' : ''}`, onClick: () => openEpochView({ kind: 'canvas' }) },
          h(NavIcon, { kind: 'canvas' }),
          h('span', null, '分支关系画布'),
          allLiveSessions.length ? h('span', { className: 'wb-nav-badge' }, String(allLiveSessions.length)) : null),
        h('button', { className: `wb-nav-item ${mode === 'epoch' && epochActiveKind === 'board' ? 'active' : ''}`, onClick: () => openBoardWithContext() },
          h(NavIcon, { kind: 'board' }),
          h('span', null, '会话看板'),
          boardSummary.attention > 0
            ? h('span', { className: 'wb-nav-badge wb-nav-badge-warn', title: `${boardSummary.attention} 个待处理` }, String(boardSummary.attention))
            : boardSummary.active > 0
              ? h('span', { className: 'wb-nav-badge wb-nav-badge-run', title: `${boardSummary.active} 个运行中` }, String(boardSummary.active))
              : boardSummary.total
                ? h('span', { className: 'wb-nav-badge' }, String(boardSummary.total))
                : null),
        h('button', { className: `wb-nav-item ${mode === 'rules' ? 'active' : ''}`, 'data-nav-rules': '1', onClick: () => openRulesView() },
          h(NavIcon, { kind: 'rules' }),
          h('span', null, '规则与提示词'),
          Object.keys(stateData?.store?.rules || {}).length ? h('span', { className: 'wb-nav-badge' }, String(Object.keys(stateData.store.rules).length)) : null),
        h('button', { className: `wb-nav-item ${mode === 'orchestrator' ? 'active' : ''}`, 'data-nav-orchestrator': '1', onClick: () => openOrchestratorView() },
          h(NavIcon, { kind: 'orchestrator' }),
          h('span', null, 'AI 编排器'),
          Object.keys(stateData?.store?.agents || {}).length ? h('span', { className: 'wb-nav-badge' }, String(Object.keys(stateData.store.agents).length)) : null),
      ),
      h('div', { className: 'wb-side-divider' }),
      h('div', { className: 'wb-side-heading' },
        h('span', null, '工作区与对话'),
        h('button', {
          type: 'button',
          className: 'wb-side-add-ws',
          title: '新建项目 / 工作区',
          'aria-label': '新建项目',
          onClick: () => setPanel('new-project'),
        }, h(PlusMiniIcon))),
      h('div', { className: 'wb-session-list' },
        !workspaceGroups.length && !pinnedSessions.length && !archivedSessions.length
          ? h('div', { className: 'wb-side-empty' }, q ? '没有匹配的对话。' : '暂无会话，点击上方「+ 新建对话」开始。')
          : h(React.Fragment, null,
              pinnedSessions.length ? h('div', { className: 'wb-ws-group wb-pinned-section', 'data-pinned-group': '1' },
                h('div', { className: 'wb-ws-group-label' },
                  h(PinIcon, { active: true }),
                  h('span', null, '已置顶'),
                  h('span', { className: 'wb-ws-group-cnt' }, String(pinnedSessions.length))),
                h('div', { className: 'wb-ws-children wb-ws-children-flat' },
                  pinnedSessions.map(s => {
                    const delKids = pinnedDelegatedKids.get(s.id) || [];
                    if (!delKids.length) return renderSessionRow(s, 0);
                    const delMeta = buildDelegationMeta(s.id, delKids);
                    return h(React.Fragment, { key: s.id },
                      renderSessionRow(s, 0, null, null, delMeta),
                      renderDelegatedSubtree(delMeta, 0));
                  }))) : null,
              workspaceGroups.map(group => {
                const collapsed = Boolean(collapsedGroups[group.path]);
                const groupHasDraft = collapsed && group.sessions.some(s => draftSessionIds.has(s.id));
                const groupHasUnread = collapsed && group.sessions.some(s => (
                  Boolean(unreadSessions[s.id])
                  && !delegatedParentMap.has(s.id)
                  && s.state !== 'running'
                ));
                const wsKey = workspaceCategoryKey(group.path);
                const wsKnownRepos = (wsKey ? sidebarReposByWs.get(wsKey) : null) || [];
                const repoNameSet = new Set(wsKnownRepos.map(r => r.name));
                for (const s of group.sessions) {
                  for (const r of cleanRepos(sessionPrefs[s.id]?.repos)) repoNameSet.add(r);
                }
                const groupRepos = [...repoNameSet].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
                const useRepoGroups = groupRepos.length > 0 && !flatRepoWorkspaces[wsKey];
                const renderTreeRowsList = (rows, keyPrefix = '', showMulti = false, repoGroupKey = '', wsKeyForDrag = '') => rows.map(({ session, depth, delegatedChildren, forkMeta }) => {
                  const rowOpts = (showMulti || keyPrefix || repoGroupKey || wsKeyForDrag)
                    ? { keyOverride: `${keyPrefix}::${session.id}`, showMultiRepoBadge: showMulti, repoGroupKey, wsKeyOverride: wsKeyForDrag }
                    : null;
                  if (!delegatedChildren?.length) return renderSessionRow(session, depth, forkMeta, rowOpts);
                  const delMeta = buildDelegationMeta(session.id, delegatedChildren);
                  return h(React.Fragment, { key: `${keyPrefix}::${session.id}` },
                    renderSessionRow(session, depth, forkMeta, rowOpts, delMeta),
                    renderDelegatedSubtree(delMeta, depth));
                });
                const treeRows = useRepoGroups ? [] : buildTreeRows(group.sessions);
                return h('div', { key: group.path || '__none__', className: 'wb-ws-group' },
                  h('div', { className: 'wb-ws-header-row' },
                    h('button', {
                      type: 'button',
                      className: 'wb-ws-group-toggle',
                      title: group.path || '未指定工作区',
                      onClick: () => setCollapsedGroups(old => ({ ...old, [group.path]: !old[group.path] })),
                    },
                    h(FolderIcon, { open: !collapsed }),
                    h('span', { className: 'wb-ws-group-name' }, group.name),
                    groupHasUnread ? h('span', { className: 'wb-ws-unread-dot', 'data-sidebar-ws-unread': group.path || '__none__', title: '该工作区有已完成未读对话' }) : null,
                    groupHasDraft ? h('span', { className: 'wb-ws-draft-dot', 'data-sidebar-ws-draft': group.path || '__none__', title: '该工作区有未发出草稿' }) : null,
                    h('span', { className: 'wb-ws-group-cnt' }, String(group.sessions.length))),
                    groupRepos.length > 0 ? h('button', {
                      type: 'button',
                      className: `wb-ws-quick-board wb-ws-repo-mode-btn ${useRepoGroups ? 'on' : ''}`,
                      title: useRepoGroups ? '切换为平铺列表' : '按代码仓库二级折叠分组',
                      'aria-label': useRepoGroups ? '切换为平铺列表' : '按代码仓库二级折叠分组',
                      onClick: e => { e.stopPropagation(); toggleWsRepoFlat(wsKey); },
                    }, h(RepoToggleIcon)) : null,
                    group.path ? h('button', {
                      type: 'button',
                      className: 'wb-ws-quick-board',
                      'data-ws-manage-repos': group.path,
                      title: `管理「${group.name}」的仓库 / 模块分组`,
                      'aria-label': `管理 ${group.name} 仓库`,
                      onClick: e => {
                        e.stopPropagation();
                        setRepoManagerTarget({ path: group.path, name: group.name });
                      },
                    }, h(RepoIcon)) : null,
                    group.path ? h('button', {
                      type: 'button',
                      className: 'wb-ws-quick-board',
                      'data-ws-open-board': group.path,
                      title: `打开「${group.name}」会话看板`,
                      'aria-label': `打开 ${group.name} 会话看板`,
                      onClick: e => {
                        e.stopPropagation();
                        openBoardWithContext({ workspace: group.path, explicitScope: true });
                      },
                    }, h(NavIcon, { kind: 'board' })) : null,
                    group.path ? h('button', {
                      type: 'button',
                      className: 'wb-ws-quick-add',
                      title: `在「${group.name}」新建对话`,
                      'aria-label': `在 ${group.name} 新建对话`,
                      onClick: e => { e.stopPropagation(); openNewChatFor(group.path); },
                    }, h(PlusMiniIcon)) : null),
                  !collapsed ? h('div', { className: 'wb-ws-children' },
                    useRepoGroups
                      ? (() => {
                          const groupSessionIds = new Set(group.sessions.map(s => s.id));
                          const isDelInGroup = sid => {
                            const dp = delegatedParentMap.get(sid);
                            return Boolean(dp && dp !== sid && groupSessionIds.has(dp));
                          };
                          const delKidsByOwner = new Map();
                          for (const s of group.sessions) {
                            const dp = delegatedParentMap.get(s.id);
                            if (dp && dp !== s.id && groupSessionIds.has(dp)) {
                              if (!delKidsByOwner.has(dp)) delKidsByOwner.set(dp, []);
                              delKidsByOwner.get(dp).push(s);
                            }
                          }
                          const pushWithDelegated = (targetArr, rootSession) => {
                            const visited = new Set();
                            const queue = [rootSession];
                            while (queue.length) {
                              const cur = queue.shift();
                              if (!cur || visited.has(cur.id)) continue;
                              visited.add(cur.id);
                              targetArr.push(cur);
                              for (const kid of delKidsByOwner.get(cur.id) || []) queue.push(kid);
                            }
                          };
                          const byRepo = new Map(groupRepos.map(r => [r, []]));
                          const unassigned = [];
                          for (const s of group.sessions) {
                            if (isDelInGroup(s.id)) continue;
                            const sRepos = cleanRepos(sessionPrefs[s.id]?.repos);
                            if (!sRepos.length) pushWithDelegated(unassigned, s);
                            else {
                              for (const r of sRepos) {
                                if (!byRepo.has(r)) byRepo.set(r, []);
                                pushWithDelegated(byRepo.get(r), s);
                              }
                            }
                          }
                          const sections = [
                            ...groupRepos.map(r => {
                              const items = byRepo.get(r) || [];
                              return { key: r, label: r, items, count: items.filter(x => !isDelInGroup(x.id)).length, isUnassigned: false };
                            }),
                            ...(unassigned.length ? [{ key: UNASSIGNED_REPO_ID, label: UNASSIGNED_REPO_LABEL, items: unassigned, count: unassigned.filter(x => !isDelInGroup(x.id)).length, isUnassigned: true }] : []),
                          ].filter(sec => sec.count > 0 || !sec.isUnassigned);
                          return sections.map(sec => {
                            const rKey = `${wsKey}::${sec.key}`;
                            const explicitState = collapsedRepos[rKey];
                            const rCollapsed = q ? false : (explicitState !== undefined ? Boolean(explicitState) : sec.count === 0);
                            const rHasUnread = rCollapsed && sec.items.some(s => Boolean(unreadSessions[s.id]) && !delegatedParentMap.has(s.id) && s.state !== 'running');
                            const rRows = rCollapsed ? [] : buildTreeRows(sec.items);
                            const isDropOver = sidebarDropRepoKey === rKey;
                            return h('div', {
                              key: rKey,
                              className: `wb-repo-group ${sec.isUnassigned ? 'unassigned' : ''} ${sec.count === 0 ? 'empty' : ''} ${isDropOver ? 'drop-over' : ''}`,
                              'data-sidebar-repo-group': sec.key,
                              'data-sidebar-repo-ws': wsKey,
                            },
                              h('button', {
                                type: 'button',
                                className: 'wb-repo-group-toggle',
                                title: sec.isUnassigned ? '拖入对话可移出仓库分组' : `拖入对话移入「${sec.label}」（按住 Ctrl/Shift 可多选追加）`,
                                onClick: () => setCollapsedRepos(old => {
                                  const next = { ...old, [rKey]: !rCollapsed };
                                  try { localStorage.setItem('wb-collapsed-repos', JSON.stringify(next)); } catch { /* ignore */ }
                                  return next;
                                }),
                              },
                              h(ChevronMiniIcon, { collapsed: rCollapsed }),
                              h(RepoIcon),
                              h('span', { className: 'wb-repo-group-name', title: sec.label }, sec.label),
                              rHasUnread ? h('span', { className: 'wb-ws-unread-dot' }) : null,
                              h('span', { className: 'wb-ws-group-cnt' }, String(sec.count))),
                              !rCollapsed ? h('div', { className: 'wb-repo-children' },
                                rRows.length
                                  ? renderTreeRowsList(rRows, `${wsKey}::${sec.key}`, !sec.isUnassigned, sec.key, wsKey)
                                  : h('div', { className: 'wb-repo-empty-hint' }, '拖入对话到此仓库')) : null);
                          });
                        })()
                      : treeRows.length
                        ? renderTreeRowsList(treeRows)
                        : h('div', { className: 'wb-ws-empty-hint' }, '暂无对话')) : null);
              }),
              archivedSessions.length ? h('div', { className: 'wb-ws-group wb-archived-group' },
                h('div', { className: 'wb-ws-header-row' },
                  h('button', {
                    type: 'button',
                    className: 'wb-ws-group-toggle',
                    onClick: () => setShowArchived(v => !v),
                  },
                  h(ArchiveIcon, { restore: false }),
                  h('span', { className: 'wb-ws-group-name' }, '已归档'),
                  h('span', { className: 'wb-ws-group-cnt' }, String(archivedSessions.length)))),
                showArchived ? h('div', { className: 'wb-ws-children' }, archivedSessions.map(s => renderSessionRow(s, 0))) : null) : null),
      ),
      h('div', { className: 'wb-side-foot' },
        h('button', { className: 'wb-btn', onClick: () => openPanel('import') }, '导入旧台账'),
        h('button', { className: 'wb-btn', onClick: () => openPanel('recovery') }, '恢复操作'),
        h('button', { className: 'wb-btn wb-settings-btn', title: '工作台设置（通用设置 · 模型与供应商）', 'aria-label': '工作台设置', 'data-open-settings': '1', onClick: () => openSettings('general') }, h(SettingsIcon)),
        h('button', { className: 'wb-btn wb-theme-btn', title: '切换浅色/深色', 'aria-label': '切换浅色/深色', onClick: toggleTheme }, h(ThemeIcon, { dark: isDark })),
      ),
      h('div', {
        className: `wb-sidebar-resizer ${sidebarResizing ? 'dragging' : ''}`,
        role: 'separator',
        'aria-orientation': 'vertical',
        'aria-label': '拖动调整侧边栏宽度',
        'aria-valuemin': SIDEBAR_WIDTH_MIN,
        'aria-valuemax': SIDEBAR_WIDTH_MAX,
        'aria-valuenow': sidebarWidth,
        'data-sidebar-resizer': '1',
        tabIndex: 0,
        title: '拖动调整宽度，双击恢复默认',
        onPointerDown: handleSidebarResizeStart,
        onDoubleClick: () => commitSidebarWidth(SIDEBAR_WIDTH_DEFAULT),
        onKeyDown: handleSidebarResizeKey,
      }))),
    h('main', { className: 'wb-main' },
      backgroundApprovals.length && primaryBgApproval ? h('div', { className: 'wb-banner wb-banner-warn', role: 'alert', 'data-bg-approval-banner': '1' },
        (() => {
          const targetSess = approvalSessionMap.get(primaryBgApproval.sessionId);
          const targetTitle = targetSess?.title || (primaryBgApproval.sessionId === 'agy:local:unknown' ? '未关联会话' : '');
          const countText = bgApprovalSessionCount > 1
            ? `有 ${bgApprovalSessionCount} 个后台对话（共 ${backgroundApprovals.length} 条）正在等待权限审批`
            : backgroundApprovals.length > 1
              ? `后台对话有 ${backgroundApprovals.length} 条权限审批待处理`
              : '后台对话正在等待权限审批';
          const shortTitle = String(primaryBgApproval.title || '工具权限申请');
          const summary = shortTitle.length > 110 ? `${shortTitle.slice(0, 110)}…` : shortTitle;
          const agyDown = stateData && agy && !agy.connected && !agy.connecting;
          return h(React.Fragment, null,
            h('span', { className: 'wb-banner-msg', title: shortTitle },
              `${countText}${targetTitle ? `：「${targetTitle}」` : ''} · ${summary}`),
            h('div', { className: 'wb-banner-actions' },
              agyDown
                ? h('button', {
                    type: 'button',
                    className: 'wb-btn wb-btn-primary wb-btn-sm',
                    disabled: busy,
                    onClick: () => runAction(async () => { await bridge.post('/engines/reconnect', {}); await refreshShell(); }),
                  }, '重连并清理')
                : targetSess
                  ? h('button', {
                      type: 'button',
                      className: 'wb-btn wb-btn-primary wb-btn-sm',
                      'data-approval-banner-jump': primaryBgApproval.sessionId,
                      onClick: () => jumpToSession(primaryBgApproval.sessionId),
                    }, '立即处理')
                  : h('button', {
                      type: 'button',
                      className: 'wb-btn wb-btn-primary wb-btn-sm',
                      onClick: () => runAction(async () => {
                        await bridge.post('/chat/approve', { requestId: primaryBgApproval.requestId, cancelled: true });
                        await refreshShell();
                      }),
                    }, '取消失效请求')));
        })()) : null,
      backgroundQuestions.length && primaryBgQuestion ? h('div', { className: 'wb-banner wb-banner-warn', role: 'alert', 'data-bg-question-banner': '1' },
        (() => {
          const targetSess = approvalSessionMap.get(primaryBgQuestion.sessionId);
          const targetTitle = targetSess?.title || '';
          const countText = bgQuestionSessionCount > 1
            ? `有 ${bgQuestionSessionCount} 个后台对话正在等待你回答提问`
            : '后台对话正在等待你回答提问';
          return h(React.Fragment, null,
            h('span', { className: 'wb-banner-msg' }, `${countText}${targetTitle ? `：「${targetTitle}」` : ''} · ${primaryBgQuestion.title || ''}`),
            h('button', {
              type: 'button',
              className: 'wb-btn wb-btn-primary wb-btn-sm',
              onClick: () => jumpToSession(primaryBgQuestion.sessionId),
            }, '立即回复'));
        })()) : null,
      error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error, h('button', { className: 'wb-btn wb-btn-sm', onClick: () => setError('') }, '关闭')) : null,
      panel === 'import' ? h('section', { className: 'epoch-panel' },
        h('div', { className: 'epoch-panel-title' }, h('strong', null, '导入旧台账（dev-epoch-openai / DSH）'), h('button', { className: 'wb-btn wb-btn-sm', onClick: () => { setPanel(null); setError(''); } }, '关闭')),
        importPreview ? h(React.Fragment, null,
          h('p', null, `来源：${importPreview.sourcePath}（${importPreview.format}）`),
          h('p', null, `${importPreview.projects} 个项目 · ${importPreview.tasks} 个任务 · ${importPreview.conversations} 条对话引用 · ${importPreview.statuses} 个状态列`),
          h('p', null, '原台账保持不动并在新数据目录留存副本。仅允许导入到空台账。'),
          h('button', { className: 'wb-btn wb-btn-primary wb-btn-sm', disabled: busy, onClick: () => runAction(async () => { await bridge.post('/import-store', { preview: false }); setPanel(null); await refreshShell(); setEpochGeneration(v => v + 1); }) }, '确认导入'),
        ) : h('p', null, '正在读取旧台账…')) : null,
      panel === 'recovery' ? h('section', { className: 'epoch-panel' },
        h('div', { className: 'epoch-panel-title' }, h('strong', null, '待恢复操作'), h('button', { className: 'wb-btn wb-btn-sm', onClick: () => { setPanel(null); setError(''); } }, '关闭')),
        operations.length ? operations.map(op => h('div', { key: op.id, className: 'epoch-operation' },
          h('strong', null, op.input.name || op.kind), h('code', null, op.id), h('span', null, op.error || op.stage),
          op.childId ? h('button', { className: 'wb-btn wb-btn-primary wb-btn-sm', disabled: busy, onClick: () => runAction(async () => { await bridge.post('/session/recover', { operationId: op.id }); const r = await bridge.get('/operations'); setOperations(r.operations.filter(x => x.stage !== 'complete')); await refreshShell(); setEpochGeneration(v => v + 1); }) }, '完成命名与绑定') : h('span', null, '结果待核实，不会再次创建'),
        )) : h('p', null, '没有待恢复的操作。')) : null,
      repoManagerTarget ? h(RepoManagerModal, {
        workspace: repoManagerTarget.path,
        workspaceName: repoManagerTarget.name,
        store: stateData?.store || null,
        sessions: stateData?.sessions || [],
        onClose: () => setRepoManagerTarget(null),
        onChanged: async () => { await refreshShell(); setEpochGeneration(v => v + 1); },
      }) : null,
      dragGhost ? h('div', {
        className: 'wb-drag-ghost',
        style: { left: `${dragGhost.x + 12}px`, top: `${dragGhost.y + 10}px` },
      },
      dragGhost.addMode ? h('span', { className: 'wb-drag-ghost-tag' }, '+追加') : null,
      h('span', null, dragGhost.title)) : null,
      panel === 'new-project' ? h(NewProjectModal, {
        onCancel: () => setPanel(null),
        onConfirm: async ({ project, name, initialVersion }) => {
          await bridge.post('/project', { project, name, initialVersion });
          setPanel(null);
          await refreshShell();
          openEpochView({ kind: 'board', project, ...(initialVersion ? { version: initialVersion } : {}) });
        },
      }) : null,
      panel === 'settings' ? h(SettingsModal, {
        store: stateData?.store || null,
        engines,
        initialTab: settingsTab,
        onClose: () => setPanel(null),
        onSaved: async () => {
          setPanel(null);
          await refreshShell();
        },
        onModelsChanged: async () => {
          await refreshShell();
          setEpochGeneration(v => v + 1);
        },
        onReconnectEngines: async () => {
          await bridge.post('/engines/reconnect', {});
          await refreshShell();
        },
        onAiOpsChanged: async () => {
          await refreshShell();
          setEpochGeneration(v => v + 1);
        },
      }) : null,
      mode === 'new-chat'
        ? h(NewChatPane, {
            key: `nc-${newChatKey}`,
            workspaces,
            defaultCwd: newChatSeed?.cwd || '',
            seed: newChatSeed,
            store: stateData?.store || null,
            engines,
            onManageRules: () => openRulesView(),
            onManageOrchestrator: () => openOrchestratorView(),
            onClose: () => {
              const prev = prevViewBeforeNewChatRef.current || { mode: 'epoch', sessionId: null };
              setNewChatSeed(null);
              if (prev.mode === 'chat' && prev.sessionId) {
                setActiveSessionId(prev.sessionId);
                setMode('chat');
              } else {
                setMode(prev.mode === 'new-chat' ? 'epoch' : prev.mode);
              }
            },
            onCreated: async childId => {
              setNewChatSeed(null);
              await refreshShell();
              setEpochGeneration(v => v + 1);
              setActiveSessionId(childId);
              setMode('chat');
            },
          })
        : mode === 'orchestrator'
        ? h(OrchestratorView, {
            stateData,
            onOpenModelSettings: () => openSettings('models'),
            onReloadAll: async () => { await refreshShell(); setEpochGeneration(v => v + 1); },
          })
        : mode === 'rules'
          ? h(RulesView, {
              stateData,
              initialDraft: ruleDraftSeed,
              onConsumeDraft: () => setRuleDraftSeed(null),
              onReloadAll: async () => { await refreshShell(); setEpochGeneration(v => v + 1); },
            })
          : mode === 'chat' && activeSessionId
            ? h(ChatPane, {
                key: activeSessionId,
                sessionId: activeSessionId,
                storeData: stateData,
                globalApprovals,
                globalQuestions,
                navTarget: chatNavTarget?.sessionId === activeSessionId ? chatNavTarget : null,
                onConsumeNavTarget: () => setChatNavTarget(old => (old?.returnTo ? { sessionId: old.sessionId, returnTo: old.returnTo } : null)),
                onReloadAll: async () => { await refreshShell(); setEpochGeneration(v => v + 1); },
                onSwitchSession: (id, navOpts = null) => jumpToSession(id, navOpts),
                onOpenInGraph: id => openEpochView({ kind: 'canvas', focusId: id, canvas: { mode: 'graph' } }),
                onOpenBoard: opts => openBoardWithContext({ ...(opts || {}), explicitScope: true }),
                onOpenMerge: (id, project) => openEpochView({ kind: 'canvas', workspace: project }),
                onOpenRules: draftSeed => openRulesView(draftSeed),
                onOpenOrchestrator: () => openOrchestratorView(),
                onMoveProject: sess => setMoveTarget(sess),
                onSessionStateChange: handleSessionStateChange,
              })
            : h('div', { className: 'wb-epoch-host' },
                h(EpochApp, {
                  key: epochGeneration,
                  standalone: true,
                  initialView: epochInitialView,
                  onViewChange: kind => setEpochActiveKind(kind),
                  onNewChat: target => openNewChatFor(target),
                  onMoveProject: sess => setMoveTarget(sess),
                  onOpenSession: id => {
                    revealForkAncestors(id);
                    setChatNavTarget(null);
                    setActiveSessionId(id);
                    setMode('chat');
                  },
                  globalApprovals,
                  globalQuestions,
                  onDataChange: refreshShell,
                })),
    ),
    moveTarget ? h(MoveProjectModal, {
      session: moveTarget,
      workspaces,
      store: stateData?.store || null,
      onClose: () => setMoveTarget(null),
      onMoved: async () => {
        setMoveTarget(null);
        await refreshShell();
        setEpochGeneration(v => v + 1);
      },
    }) : null,
    deleteTarget ? h('div', {
      className: 'wb-modal-overlay',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '确认删除对话',
      'data-delete-session-modal': '1',
      onClick: () => { if (!deleteBusy) setDeleteTarget(null); },
      onKeyDown: e => {
        if (e.key === 'Escape' && !deleteBusy) setDeleteTarget(null);
      },
    },
    h('div', {
      className: 'wb-dialog',
      onClick: e => e.stopPropagation(),
    },
    h('div', { className: 'wb-dialog-head' },
      h('strong', null, '确认删除对话'),
      h('span', null, '删除后将从侧边栏、分支画布和任务关联中移除此对话，且不可撤销。')),
    h('div', { className: 'wb-fork-snippet' }, deleteTarget.title || '未命名对话'),
    h('div', { className: 'wb-dialog-actions' },
      h('button', {
        type: 'button',
        className: 'wb-btn',
        disabled: deleteBusy,
        onClick: () => setDeleteTarget(null),
      }, '取消'),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-danger',
        disabled: deleteBusy,
        autoFocus: true,
        'data-delete-session-confirm': '1',
        onClick: () => void handleConfirmDeleteSession(),
      }, deleteBusy ? '删除中…' : '确认删除')))) : null,
    h(CommandPalette, {
      open: cmdkOpen,
      onClose: () => setCmdkOpen(false),
      stateData,
      isDark,
      onNewChat: () => openNewChatFor(''),
      onNewProject: () => setPanel('new-project'),
      onToggleTheme: toggleTheme,
      onOpenEpochView: openEpochView,
      onOpenRules: () => openRulesView(),
      onOpenOrchestrator: () => openOrchestratorView(),
      onOpenSession: id => { revealForkAncestors(id); setActiveSessionId(id); setMode('chat'); },
      onOpenPanel: openPanel,
    }),
  );
}
