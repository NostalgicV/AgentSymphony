import * as React from 'react';
import { bridge } from './bridge.mjs';
import { scanWorkspaceRepoCandidates, useWorkspaceRepos } from './workspace-repos.mjs';
import { cleanRepos, workspaceCategoryKey } from '../shared/board-shared.mjs';

const h = React.createElement;

export function RepoManagerModal({ workspace, workspaceName, store, sessions = [], onClose, onChanged }) {
  const [name, setName] = React.useState('');
  const [candidates, setCandidates] = React.useState([]);
  const [scanning, setScanning] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');

  const repos = useWorkspaceRepos(workspace, store);

  const usageCounts = React.useMemo(() => {
    const map = new Map();
    const wsKey = workspaceCategoryKey(workspace);
    const prefs = store?.sessionPrefs || {};
    const bindings = store?.sessions || {};
    for (const s of sessions || []) {
      const p = prefs[s.id] || {};
      if (p.deleted) continue;
      const sPath = (typeof bindings[s.id]?.project === 'string' && bindings[s.id].project.trim())
        ? bindings[s.id].project
        : (s.cwd || '');
      if (workspaceCategoryKey(sPath) !== wsKey) continue;
      for (const r of cleanRepos(p.repos)) {
        map.set(r, (map.get(r) || 0) + 1);
      }
    }
    return map;
  }, [workspace, store, sessions]);

  const runAction = async (action, extra = {}) => {
    if (!workspace || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await bridge.post('/workspace/repos', { action, workspace, ...extra });
      await onChanged?.();
      if (action === 'add') {
        setName('');
        setNotice(`已添加「${extra.name}」`);
      } else if (action === 'remove') {
        setNotice(`已移除「${extra.name}」`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const scan = async () => {
    if (!workspace || scanning) return;
    setScanning(true);
    setError('');
    setNotice('');
    try {
      const list = await scanWorkspaceRepoCandidates(workspace);
      setCandidates(list);
      if (!list.length) setNotice('未在该工作区下发现 .git 子目录');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const addedNames = new Set(repos.map(r => r.name));
  const unadded = candidates.filter(c => !addedNames.has(c.name));

  return h('div', {
    className: 'wb-modal-overlay',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '管理代码仓库 / 模块',
    'data-repo-manager-modal': '1',
    onClick: onClose,
  },
  h('div', { className: 'wb-dialog bd-cat-mgr-dialog', onClick: e => e.stopPropagation() },
    h('div', { className: 'wb-dialog-head' },
      h('strong', null, `管理仓库 / 模块 · ${workspaceName || workspace}`),
      h('span', null, '仅显示你手动添加的仓库分组，不会自动创建。一条对话支持多选关联多个仓库。')),
    h('div', { className: 'bd-cat-mgr-add' },
      h('input', {
        className: 'wb-input',
        autoFocus: true,
        style: { flex: 1, minWidth: 0 },
        placeholder: '输入仓库或模块名（如 marketing / freetee_service）…',
        'aria-label': '新仓库或模块名称',
        value: name,
        onChange: e => setName(e.target.value),
        onKeyDown: e => {
          if (e.key === 'Enter' && !e.nativeEvent?.isComposing && name.trim()) {
            void runAction('add', { name: name.trim() });
          }
        },
      }),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-primary wb-btn-sm',
        disabled: busy || !name.trim(),
        onClick: () => void runAction('add', { name: name.trim() }),
      }, '添加'),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-sm',
        'data-repo-scan-btn': '1',
        disabled: busy || scanning,
        onClick: () => void scan(),
      }, scanning ? '扫描中…' : '扫描候选')),
    candidates.length > 0 ? h('div', { className: 'bd-repo-candidates' },
      h('div', { className: 'bd-repo-cand-head' }, unadded.length ? '点击添加本地发现的 Git 子仓库：' : '本地发现的子仓库已全部添加'),
      unadded.length ? h('div', { className: 'bd-ins-tags' },
        unadded.map(c => h('button', {
          key: c.name,
          type: 'button',
          className: 'bd-repo-toggle',
          disabled: busy,
          onClick: () => void runAction('add', { name: c.name, path: c.path || '', source: 'git' }),
        }, `+ ${c.name}`))) : null) : null,
    h('div', { className: 'bd-cat-mgr-list' },
      repos.length === 0
        ? h('div', { className: 'bd-col-empty' }, '尚未创建任何仓库分组，上方输入名称添加，或点击「扫描候选」按需选取。')
        : repos.map(repo => {
            const useCnt = usageCounts.get(repo.name) || 0;
            return h('div', { key: repo.name, className: 'bd-cat-mgr-row', 'data-repo-mgr-row': repo.name },
              h('span', { className: 'bd-cat-dot', style: { background: repo.source === 'manual' ? '#8b5cf6' : '#0ea5e9' } }),
              h('span', { style: { flex: 1, minWidth: 0, fontSize: '13px', fontWeight: 550 } }, repo.name),
              h('span', { className: 'bd-tag' }, repo.source === 'manual' ? '自定义' : 'Git'),
              h('span', { className: 'bd-mgr-count' }, `${useCnt} 对话`),
              h('button', {
                type: 'button',
                className: 'wb-btn wb-btn-sm bd-btn-danger-ghost',
                disabled: busy,
                onClick: () => void runAction('remove', { name: repo.name }),
              }, '移除'));
          })),
    error ? h('div', { className: 'bd-alert err', style: { margin: 0 }, role: 'alert' }, error) : null,
    notice ? h('div', { className: 'bd-alert ok', style: { margin: 0 }, role: 'status' }, notice) : null,
    h('div', { className: 'wb-dialog-actions' },
      h('button', { type: 'button', className: 'wb-btn wb-btn-primary', onClick: onClose }, '完成'))));
}
