import * as React from 'react';

const h = React.createElement;

export function countChildForks(sessionsMap, parentId) {
  if (!sessionsMap || !parentId) return 0;
  let count = 0;
  for (const item of Object.values(sessionsMap)) {
    if (item?.forkFrom?.sessionId === parentId) count += 1;
  }
  return count;
}

export function suggestForkTitle(parentTitle, siblingCount = 0) {
  const base = String(parentTitle || '').trim() || '会话';
  const index = Number.isFinite(siblingCount) && siblingCount > 0 ? siblingCount + 1 : 1;
  return `${base} · 分支 ${index}`;
}

export function ForkSessionModal({
  title = '创建对话分叉',
  parentTitle = '',
  contextHint = '',
  snippet = '',
  suggestedName = '',
  showOpenToggle = false,
  defaultOpenAfter = false,
  parentHasOrchestrator = false,
  parentOrchestratorName = '',
  defaultInheritOrchestrator = true,
  onCancel,
  onConfirm,
}) {
  const initialName = suggestedName || suggestForkTitle(parentTitle, 0);
  const [name, setName] = React.useState(initialName);
  const [openAfter, setOpenAfter] = React.useState(Boolean(defaultOpenAfter));
  const [inheritOrchestrator, setInheritOrchestrator] = React.useState(Boolean(parentHasOrchestrator && defaultInheritOrchestrator));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const inputRef = React.useRef(null);
  const mounted = React.useRef(true);

  React.useEffect(() => () => {
    mounted.current = false;
  }, []);

  React.useEffect(() => {
    const el = inputRef.current;
    if (el) {
      el.focus();
      if (typeof el.select === 'function') el.select();
    }
  }, []);

  const submit = async () => {
    if (busy) return;
    const trimmed = String(name || '').trim();
    if (!trimmed) {
      setError('请输入分叉名称');
      inputRef.current?.focus();
      return;
    }
    if (trimmed.length > 300) {
      setError('分叉名称不能超过 300 个字符');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onConfirm({
        name: trimmed,
        openAfter,
        ...(parentHasOrchestrator ? { inheritOrchestrator } : {}),
      });
      if (mounted.current) setBusy(false);
    } catch (err) {
      if (mounted.current) {
        setError(`分叉失败：${err instanceof Error ? err.message : String(err)}`);
        setBusy(false);
      }
    }
  };

  return h('div', {
    className: 'wb-modal-overlay',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': title,
    'data-fork-modal': '1',
    onClick: () => { if (!busy) onCancel?.(); },
  },
  h('div', {
    className: 'wb-dialog wb-fork-dialog',
    onClick: e => e.stopPropagation(),
  },
  h('div', { className: 'wb-dialog-head' },
    h('strong', null, title),
    h('span', null, contextHint || `基于「${parentTitle || '当前会话'}」创建独立分支，原对话不受影响。`)),
  snippet
    ? h('div', { className: 'wb-fork-snippet', title: snippet }, snippet)
    : null,
  h('label', { className: 'wb-field' },
    h('span', null, '分叉名称'),
    h('input', {
      ref: inputRef,
      type: 'text',
      value: name,
      disabled: busy,
      placeholder: '输入新分支的标题，例如：方案 B · 尝试重构',
      'data-fork-name-input': '1',
      onChange: e => {
        setName(e.target.value);
        if (error) setError('');
      },
      onKeyDown: e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void submit();
        } else if (e.key === 'Escape' && !busy) {
          e.preventDefault();
          onCancel?.();
        }
      },
    })),
  parentHasOrchestrator
    ? h('label', { className: 'wb-fork-check', 'data-fork-inherit-orch': '1' },
        h('input', {
          type: 'checkbox',
          checked: inheritOrchestrator,
          disabled: busy,
          onChange: e => setInheritOrchestrator(e.target.checked),
        }),
        h('span', null, parentOrchestratorName
          ? `继承父对话的编排器（${parentOrchestratorName}）`
          : '继承父对话的编排器'))
    : null,
  showOpenToggle
    ? h('label', { className: 'wb-fork-check' },
        h('input', {
          type: 'checkbox',
          checked: openAfter,
          disabled: busy,
          onChange: e => setOpenAfter(e.target.checked),
        }),
        h('span', null, '创建后立即进入新分支对话'))
    : null,
  error ? h('div', { className: 'wb-fork-error', role: 'alert' }, error) : null,
  h('div', { className: 'wb-dialog-actions' },
    h('button', {
      type: 'button',
      className: 'wb-btn',
      disabled: busy,
      onClick: () => onCancel?.(),
    }, '取消'),
    h('button', {
      type: 'button',
      className: 'wb-btn wb-btn-primary',
      disabled: busy || !String(name || '').trim(),
      'data-fork-confirm': '1',
      onClick: () => void submit(),
    }, busy ? '分叉中…' : '确认分叉'))));
}
