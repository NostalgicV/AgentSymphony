import { highlightLines } from './highlight.mjs';
import * as React from 'react';
import { bridge } from './bridge.mjs';

const h = React.createElement;

const STATUS_BADGE = {
  M: { label: 'M', title: '已修改', cls: 'mod' },
  A: { label: 'A', title: '已暂存新增', cls: 'add' },
  D: { label: 'D', title: '已删除', cls: 'del' },
  R: { label: 'R', title: '已重命名', cls: 'ren' },
  '?': { label: '?', title: '未跟踪新文件', cls: 'new' },
};

function parseUnifiedDiffLines(patch) {
  const raw = String(patch || '').split(/\r?\n/);
  const rows = [];
  let oldLine = 0;
  let newLine = 0;

  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (line.startsWith('diff --git ')) oldLine = newLine = 0;
    if (!oldLine && !newLine && (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('new file mode') || line.startsWith('deleted file mode'))) {
      continue;
    }
    const hunk = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: 'hunk', oldNo: '', newNo: '', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', oldNo: '', newNo: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', oldNo: oldLine++, newNo: '', text: line.slice(1) });
    } else if (line.startsWith('\\')) {
      rows.push({ kind: 'meta', oldNo: '', newNo: '', text: line });
    } else {
      const content = line.startsWith(' ') ? line.slice(1) : line;
      if (i === raw.length - 1 && !content) continue;
      rows.push({ kind: 'ctx', oldNo: oldLine ? oldLine++ : '', newNo: newLine ? newLine++ : '', text: content });
    }
  }
  return rows;
}

export function prepareDiff(file) {
  const rows = parseUnifiedDiffLines(file.patch);
  const pairs = [];
  let removed = [];
  let added = [];
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      pairs.push([removed[i], added[i]]);
    }
    removed = [];
    added = [];
  };
  // Each side has its own lexical state, reset at gaps in the patch.
  let start = 0;
  for (let i = 0; i <= rows.length; i++) {
    const row = rows[i];
    if (!row || row.kind === 'hunk') {
      const block = rows.slice(start, i);
      for (const side of ['old', 'new']) {
        const visible = block.filter(item => item[side + 'No'] !== '');
        const lines = highlightLines(visible.map(item => item.text).join('\n'), file.path);
        visible.forEach((item, index) => { item[side + 'Code'] = lines[index]; });
      }
      start = i + 1;
    }
    if (row?.kind === 'del') removed.push(row);
    else if (row?.kind === 'add') added.push(row);
    else {
      flush();
      if (row) pairs.push([row, row]);
    }
  }
  return { rows, pairs };
}

function SplitDiff({ pairs }) {
  const left = React.useRef(null);
  const right = React.useRef(null);
  return h('div', { className: 'st-diff-columns', role: 'region', 'aria-label': '差异内容' },
    ['old', 'new'].map((side, index) => h('div', { key: side, className: 'st-diff-column' },
      h('div', { className: 'st-diff-caption' }, index ? '修改后' : '修改前'),
      h('div', {
        className: 'st-diff-code',
        ref: index ? right : left,
        onScroll: event => {
          const other = (index ? left : right).current;
          if (other && other.scrollTop !== event.currentTarget.scrollTop) other.scrollTop = event.currentTarget.scrollTop;
        },
      }, pairs.map((pair, i) => {
        const row = pair[index];
        return h('div', { key: i, className: 'st-diff-line st-diff-line-' + (row?.kind || 'gap') },
          h('span', { className: 'st-diff-ln' }, row?.[side + 'No']),
          h('span', { className: 'st-diff-txt' }, row?.[side + 'Code'] ?? row?.text));
      })))));
}

export function DiffDrawer({ cwd, diff, loading, onRefresh, onClose, onDiffUpdated }) {
  const files = diff?.files || [];
  const [activePath, setActivePath] = React.useState(files[0]?.path || '');
  const [confirmRevert, setConfirmRevert] = React.useState('');
  const [reverting, setReverting] = React.useState(false);
  const [copiedPath, setCopiedPath] = React.useState('');
  const [error, setError] = React.useState('');

  React.useEffect(() => {
    if (!files.length) {
      setActivePath('');
      return;
    }
    if (!files.some(f => f.path === activePath)) {
      setActivePath(files[0].path);
    }
  }, [files, activePath]);

  const activeFile = files.find(f => f.path === activePath) || files[0] || null;
  const [split, setSplit] = React.useState(false);
  const { rows: diffRows, pairs } = React.useMemo(
    () => (activeFile ? prepareDiff(activeFile) : { rows: [], pairs: [] }),
    [activeFile],
  );

  const handleCopyPath = () => {
    if (!activeFile) return;
    void navigator.clipboard?.writeText(activeFile.path);
    setCopiedPath(activeFile.path);
    setTimeout(() => setCopiedPath(''), 1400);
  };

  const handleRevert = async targetPath => {
    if (!cwd || !targetPath || reverting) return;
    setReverting(true);
    setError('');
    try {
      const nextDiff = await bridge.post('/workspace/diff/revert', { cwd, path: targetPath });
      setConfirmRevert('');
      onDiffUpdated?.(nextDiff);
    } catch (err) {
      setError(err.message || '撤销失败');
    } finally {
      setReverting(false);
    }
  };

  return h('aside', { className: split ? 'st-diff-drawer is-split' : 'st-diff-drawer', 'data-diff-drawer': '1', 'aria-label': '代码变更审阅' },
    h('div', { className: 'st-diff-head' },
      h('div', { className: 'st-diff-head-title' },
        h('strong', null, '代码变更审阅'),
        diff?.branch ? h('span', { className: 'wb-chip wb-mono' }, diff.branch) : null,
        diff?.totalFiles ? h('span', { className: 'st-diff-totals' },
          h('span', { className: 'st-diff-plus' }, `+${diff.totalAdded || 0}`),
          h('span', { className: 'st-diff-minus' }, `-${diff.totalRemoved || 0}`)) : null),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
        h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => setSplit(!split) }, split ? '收起为单栏' : '左右对比'),
        h('button', { type: 'button', className: 'wb-icon-btn', title: '刷新变更', disabled: loading, onClick: onRefresh }, '↻'),
        h('button', { type: 'button', className: 'wb-icon-btn', title: '关闭审阅面板', onClick: onClose }, '×'))),
    error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error, h('button', { className: 'wb-btn wb-btn-sm', onClick: () => setError('') }, '关闭')) : null,
    !diff?.isGit
      ? h('div', { className: 'st-empty-state' }, '当前工作区未初始化 Git 仓库，无法计算代码变更 Diff。')
      : !files.length
        ? h('div', { className: 'st-empty-state' }, '工作区很干净，当前没有未提交的代码变更。')
        : h(React.Fragment, null,
            h('div', { className: 'st-diff-files', role: 'list', 'aria-label': '变更文件列表' },
              files.map(file => {
                const badge = STATUS_BADGE[file.status] || STATUS_BADGE.M;
                const selected = activeFile?.path === file.path;
                return h('button', {
                  key: file.path,
                  type: 'button',
                  role: 'listitem',
                  className: `st-diff-file-item ${selected ? 'active' : ''}`,
                  'data-diff-file': file.path,
                  onClick: () => { setActivePath(file.path); setConfirmRevert(''); setError(''); },
                },
                h('span', { className: `st-diff-badge st-diff-badge-${badge.cls}`, title: badge.title }, badge.label),
                h('span', { className: 'st-diff-file-path', title: file.path }, file.path),
                h('span', { className: 'st-diff-file-stat' },
                  file.added ? h('span', { className: 'st-diff-plus' }, `+${file.added}`) : null,
                  file.removed ? h('span', { className: 'st-diff-minus' }, `-${file.removed}`) : null));
              })),
            activeFile ? h('div', { className: 'st-diff-patch-pane' },
              h('div', { className: 'st-diff-patch-bar' },
                h('span', { className: 'wb-mono', style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: activeFile.path }, activeFile.path),
                h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: handleCopyPath }, copiedPath === activeFile.path ? '已复制 ✓' : '复制路径'),
                confirmRevert === activeFile.path
                  ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                      h('button', { type: 'button', className: 'wb-btn wb-btn-danger wb-btn-sm', disabled: reverting, onClick: () => void handleRevert(activeFile.path) }, reverting ? '撤销中…' : activeFile.untracked ? '确认删除' : '确认撤销'),
                      h('button', { type: 'button', className: 'wb-btn wb-btn-sm', disabled: reverting, onClick: () => setConfirmRevert('') }, '取消'))
                  : h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => setConfirmRevert(activeFile.path) }, activeFile.untracked ? '删除文件' : '撤销修改')),
              split && diffRows.length ? h(SplitDiff, { key: activeFile.path, pairs }) :
              h('div', { key: activeFile.path, className: 'st-diff-code', role: 'region', 'aria-label': '差异内容' },
                diffRows.length
                  ? diffRows.map((row, idx) => h('div', { key: idx, className: `st-diff-line st-diff-line-${row.kind}` },
                      h('span', { className: 'st-diff-ln' }, row.oldNo),
                      h('span', { className: 'st-diff-ln' }, row.newNo),
                      h('span', { className: 'st-diff-sign' }, row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '),
                      h('span', { className: 'st-diff-txt' }, row.newCode ?? row.oldCode ?? row.text)))
                  : h('div', { className: 'st-empty-state', style: { padding: '20px 12px' } }, '该文件暂无可展示的文本差异（可能为重命名、权限变更或二进制文件）。'))) : null));
}
