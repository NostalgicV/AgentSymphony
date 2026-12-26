import * as React from 'react';
import { bridge } from './bridge.mjs';
import { getCategories, UNCATEGORIZED_ID, UNCATEGORIZED_META, hexToRgba } from '../shared/board-shared.mjs';
import { workspaceIdentity } from '../core/workspaces.mjs';

const h = React.createElement;

function shortName(p) {
  if (!p) return '未指定项目';
  const parts = String(p).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || p;
}

export function MoveProjectModal({ session, workspaces = [], store = null, onClose, onMoved }) {
  const sessionId = session?.id || '';
  const binding = store?.sessions?.[sessionId] || {};
  const pref = store?.sessionPrefs?.[sessionId] || {};
  const currentProject = (typeof binding.project === 'string' && binding.project.trim())
    ? binding.project.trim()
    : (session?.cwd || '');
  const currentEngine = String(binding.activeBackend?.engine || session?.engine || sessionId.split(':')[0] || 'agy').toLowerCase();
  const hasAgySlot = sessionId.startsWith('agy:') || Object.values(binding.backendSlots || {}).some(v => String(v).startsWith('agy:'));
  const hasLocalJsonSlot = /^(?:codex|openai):/.test(sessionId)
    || Object.values(binding.backendSlots || {}).some(v => /^(?:codex|openai):/.test(String(v)));

  const currentCats = React.useMemo(() => getCategories(store, currentProject), [store, currentProject]);
  const currentCatId = pref.category || UNCATEGORIZED_ID;
  const currentCatName = React.useMemo(
    () => currentCats.find(c => c.id === currentCatId)?.name || '',
    [currentCats, currentCatId],
  );

  const otherWorkspaces = React.useMemo(() => (
    workspaces.filter(w => w?.path && workspaceIdentity(w.path) !== workspaceIdentity(currentProject))
  ), [workspaces, currentProject]);

  const [targetProject, setTargetProject] = React.useState(() => otherWorkspaces[0]?.path || '');
  const [targetCategory, setTargetCategory] = React.useState('');
  const [syncCwd, setSyncCwd] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const ref = React.useRef(null);

  const targetCats = React.useMemo(
    () => (targetProject.trim() ? getCategories(store, targetProject.trim()) : []),
    [store, targetProject],
  );

  // Auto-match same ID or same name category whenever the target project changes
  React.useEffect(() => {
    if (!targetProject.trim()) {
      setTargetCategory(UNCATEGORIZED_ID);
      return;
    }
    if (currentCatId && currentCatId !== UNCATEGORIZED_ID) {
      const byId = targetCats.find(c => c.id === currentCatId);
      if (byId) {
        setTargetCategory(byId.id);
        return;
      }
      if (currentCatName) {
        const byName = targetCats.find(c => c.name === currentCatName);
        if (byName) {
          setTargetCategory(byName.id);
          return;
        }
      }
    }
    setTargetCategory(UNCATEGORIZED_ID);
  }, [targetProject, targetCats, currentCatId, currentCatName]);

  React.useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);

  const pickDir = async () => {
    if (!window.workbenchDesktop?.pickDirectory) return;
    const picked = await window.workbenchDesktop.pickDirectory();
    if (picked) setTargetProject(picked);
  };

  const isSameProject = targetProject.trim() && workspaceIdentity(targetProject.trim()) === workspaceIdentity(currentProject);

  const submit = async () => {
    const cleanTarget = targetProject.trim();
    if (busy || !cleanTarget || isSameProject) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/session/move-project', {
        sessionId,
        targetProject: cleanTarget,
        category: targetCategory === UNCATEGORIZED_ID ? '' : targetCategory,
        syncCwd,
      });
      await onMoved?.(res);
    } catch (err) {
      setError(err.message || '移动对话失败');
    } finally {
      setBusy(false);
    }
  };

  return h('dialog', {
    ref,
    className: 'wb-dialog wb-move-project-dialog',
    'data-move-project-modal': '1',
    onCancel: e => { e.preventDefault(); if (!busy) onClose(); },
  },
  h('div', { className: 'wb-dialog-head' },
    h('strong', null, '移动对话到其他项目'),
    h('span', null, `「${pref.title || session?.title || '未命名对话'}」 · 当前位于 ${shortName(currentProject)}`)),
  h('label', { className: 'wb-field' }, '目标项目路径',
    h('div', { style: { display: 'flex', gap: 8 } },
      h('input', {
        className: 'wb-input',
        'aria-label': '目标项目路径',
        'data-move-project-input': '1',
        list: 'wb-move-project-list',
        value: targetProject,
        placeholder: '选择已有项目或输入目录绝对路径',
        onChange: e => setTargetProject(e.target.value),
        style: { flex: 1 },
      }),
      window.workbenchDesktop?.pickDirectory ? h('button', {
        type: 'button',
        className: 'wb-btn',
        onClick: () => void pickDir(),
      }, '浏览…') : null),
    h('datalist', { id: 'wb-move-project-list' },
      otherWorkspaces.map(w => h('option', { key: w.path, value: w.path }, w.name)))),
  otherWorkspaces.length ? h('div', { className: 'wb-move-project-chips' },
    otherWorkspaces.map(w => h('button', {
      key: w.path,
      type: 'button',
      className: `bd-chip-toggle ${workspaceIdentity(targetProject) === workspaceIdentity(w.path) ? 'active' : ''}`,
      title: w.path,
      onClick: () => setTargetProject(w.path),
    }, w.name))) : null,
  targetProject.trim() ? h('div', { className: 'wb-move-cat-section' },
    h('span', { className: 'wb-newchat-cat-lbl' }, `目标项目分类（${shortName(targetProject.trim())}）`),
    h('div', { className: 'wb-move-project-chips' },
      [...targetCats, UNCATEGORIZED_META].map(c => h('button', {
        key: c.id,
        type: 'button',
        className: `bd-chip-toggle ${targetCategory === c.id ? 'active' : ''}`,
        style: targetCategory === c.id ? { borderColor: hexToRgba(c.color, 0.5), background: hexToRgba(c.color, 0.14), color: c.color } : undefined,
        onClick: () => setTargetCategory(c.id),
      },
      h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
      c.name)))) : null,
  hasLocalJsonSlot ? h('label', { className: 'wb-move-cwd-check' },
    h('input', {
      type: 'checkbox',
      checked: syncCwd,
      onChange: e => setSyncCwd(e.target.checked),
    }),
    h('span', null, '同步修改底层工作目录 cwd（Codex / API 会话生效）')) : null,
  hasAgySlot ? h('p', { className: 'wb-settings-hint' },
    currentEngine === 'agy'
      ? '提示：Antigravity 原生 CLI 内部已固定原会话目录，本次移动会更新工作台归属、看板/画布分组、代码 Diff 与规则关联。'
      : '提示：本会话包含 Antigravity 历史槽位，其 CLI 内部目录保持不变；Codex/API 槽位 cwd 会同步更新。') : null,
  h('p', { className: 'wb-settings-hint' }, '将完整保留全部消息、验收清单、编排装配与中继记录；旧项目的迭代/任务绑定会自动清空。'),
  isSameProject ? h('div', { className: 'wb-banner wb-banner-warn' }, '目标项目与当前项目相同，请选择其他项目。') : null,
  error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error) : null,
  h('div', { className: 'wb-dialog-actions' },
    h('button', { type: 'button', className: 'wb-btn', disabled: busy, onClick: onClose }, '取消'),
    h('button', {
      type: 'button',
      className: 'wb-btn wb-btn-primary',
      'data-move-project-confirm': '1',
      disabled: busy || !targetProject.trim() || Boolean(isSameProject),
      onClick: () => void submit(),
    }, busy ? '移动中…' : '确认移动')));
}
