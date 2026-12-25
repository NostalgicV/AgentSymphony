import { highlightLines } from './highlight.mjs';
import * as React from 'react';
import { bridge } from './bridge.mjs';
import { MarkdownView, FileTypeGlyph } from './markdown.mjs';

const h = React.createElement;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function FolderOpenIcon() {
  return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5z' }));
}

function ExternalIcon() {
  return h('svg', { width: 13.5, height: 13.5, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M9.5 2.5h4v4M13.5 2.5l-6 6M12 9.5V12a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 2 12V5a1.5 1.5 0 0 1 1.5-1.5H6' }));
}

export function FilePreviewDrawer({
  cwd,
  tabs,
  activeKey,
  onSelectTab,
  onCloseTab,
  onOpenFile,
  onCloseAll,
}) {
  const [cache, setCache] = React.useState({});
  const [mdMode, setMdMode] = React.useState('preview'); // 'preview' | 'source'
  const [expanded, setExpanded] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [actionMsg, setActionMsg] = React.useState('');
  const codeWrapRef = React.useRef(null);

  const activeTab = tabs.find(t => t.key === activeKey) || tabs[0] || null;
  const entry = activeTab ? cache[activeTab.key] : null;

  const loadTab = React.useCallback(async tab => {
    if (!tab) return;
    setCache(old => ({ ...old, [tab.key]: { status: 'loading' } }));
    try {
      const qs = `path=${encodeURIComponent(tab.path)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''}`;
      const data = await bridge.get(`/workspace/file-preview?${qs}`);
      setCache(old => ({ ...old, [tab.key]: { status: 'ready', data } }));
    } catch (err) {
      setCache(old => ({ ...old, [tab.key]: { status: 'error', error: err.message || '无法读取文件' } }));
    }
  }, [cwd]);

  React.useEffect(() => {
    setActionMsg('');
    if (!activeTab) return;
    if (!cache[activeTab.key]) void loadTab(activeTab);
  }, [activeTab?.key, loadTab]);

  // Scroll highlighted line into view when opening #L45-L60 links
  React.useEffect(() => {
    if (!activeTab?.lineStart || entry?.status !== 'ready') return;
    const target = codeWrapRef.current?.querySelector(`[data-code-line="${activeTab.lineStart}"]`);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [activeTab?.key, activeTab?.lineStart, entry?.status, mdMode]);

  const lines = React.useMemo(() => highlightLines(entry?.data?.text || '', activeTab?.path || ''),
    [entry?.data?.text, activeTab?.path]);
  if (!activeTab) return null;

  const data = entry?.data || null;
  const displayPath = data?.path || activeTab.path;
  const lineRangeText = activeTab.lineStart
    ? activeTab.lineEnd && activeTab.lineEnd !== activeTab.lineStart
      ? `L${activeTab.lineStart}-${activeTab.lineEnd}`
      : `L${activeTab.lineStart}`
    : '';

  const handleCopyPath = () => {
    void navigator.clipboard?.writeText(displayPath);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const handleOpenExternal = async () => {
    setActionMsg('');
    try {
      if (window.workbenchDesktop?.openPath) {
        const res = await window.workbenchDesktop.openPath(displayPath);
        if (!res || res.ok !== false) return;
      }
    } catch {
      // Fallback to local gateway endpoint below
    }
    try {
      const res = await bridge.post('/workspace/open', { path: displayPath, cwd });
      if (res?.ok === false) setActionMsg(res.error || '无法调用默认程序打开');
    } catch (err) {
      setActionMsg(err?.message || '无法调用默认程序打开');
    }
  };

  const handleShowFolder = async () => {
    setActionMsg('');
    try {
      if (window.workbenchDesktop?.showInFolder) {
        const res = await window.workbenchDesktop.showInFolder(displayPath);
        if (res !== false && !(res && typeof res === 'object' && res.ok === false)) return;
      }
    } catch {
      // Fallback to local gateway endpoint below
    }
    try {
      const res = await bridge.post('/workspace/reveal', { path: displayPath, cwd });
      if (res?.ok === false) setActionMsg(res.error || '无法打开所在文件夹');
    } catch (err) {
      setActionMsg(err?.message || '无法打开所在文件夹');
    }
  };

  const renderCode = () => {
    return h('div', { ref: codeWrapRef, className: 'st-preview-code', role: 'region', 'aria-label': '文件内容' },
      lines.map((line, i) => {
        const ln = i + 1;
        const hl = activeTab.lineStart && ln >= activeTab.lineStart && ln <= (activeTab.lineEnd || activeTab.lineStart);
        return h('div', { key: ln, 'data-code-line': ln, className: `st-code-row ${hl ? 'hl' : ''}` },
          h('span', { className: 'st-code-ln' }, ln),
          h('span', { className: 'st-code-txt' }, line.length ? line : ' '));
      }));
  };

  return h('aside', {
    className: `st-preview-drawer ${expanded ? 'expanded' : ''}`,
    'data-file-preview-drawer': '1',
    'aria-label': '文件预览侧栏',
  },
  // Multi-tab header bar
  h('div', { className: 'st-preview-tabbar' },
    h('div', { className: 'st-preview-tabs', role: 'tablist' },
      tabs.map(tab => {
        const isActive = tab.key === activeTab.key;
        return h('div', {
          key: tab.key,
          role: 'tab',
          'aria-selected': isActive,
          className: `st-preview-tab ${isActive ? 'active' : ''}`,
          onClick: () => onSelectTab(tab.key),
        },
        h(FileTypeGlyph, { ext: tab.ext, isDir: tab.isDir }),
        h('span', { className: 'st-preview-tab-name', title: tab.path }, tab.name),
        h('button', {
          type: 'button',
          className: 'st-preview-tab-close',
          'aria-label': `关闭 ${tab.name}`,
          onClick: e => { e.stopPropagation(); onCloseTab(tab.key); },
        }, '×'));
      })),
    h('div', { className: 'st-preview-win-acts' },
      h('button', { type: 'button', className: 'wb-icon-btn', title: expanded ? '恢复标准宽度' : '加宽预览栏', onClick: () => setExpanded(v => !v) }, expanded ? '⇥' : '⇤'),
      h('button', { type: 'button', className: 'wb-icon-btn', title: '关闭文件预览', onClick: onCloseAll }, '×'))),

  // Path & tools sub-bar
  h('div', { className: 'st-preview-pathbar' },
    h('span', { className: 'st-preview-path', title: displayPath }, displayPath),
    lineRangeText ? h('span', { className: 'wb-chip wb-chip-accent wb-mono' }, lineRangeText) : null,
    data?.kind === 'markdown' ? h('div', { className: 'wb-segmented', style: { padding: 2 } },
      h('button', { type: 'button', className: `wb-seg-btn ${mdMode === 'preview' ? 'active' : ''}`, style: { padding: '2px 8px', fontSize: 11.5 }, onClick: () => setMdMode('preview') }, '预览'),
      h('button', { type: 'button', className: `wb-seg-btn ${mdMode === 'source' ? 'active' : ''}`, style: { padding: '2px 8px', fontSize: 11.5 }, onClick: () => setMdMode('source') }, '源码')) : null,
    h('div', { className: 'st-preview-tools' },
      h('button', { type: 'button', className: 'wb-icon-btn', title: '刷新文件', onClick: () => void loadTab(activeTab) }, '↻'),
      h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: handleCopyPath }, copied ? '已复制 ✓' : '复制路径'),
      h('button', { type: 'button', className: 'wb-icon-btn', title: '在文件夹中显示并定位文件', 'aria-label': '在文件夹中显示并定位文件', onClick: () => void handleShowFolder() }, h(FolderOpenIcon)),
      h('button', { type: 'button', className: 'wb-icon-btn', title: '使用系统默认程序打开', onClick: () => void handleOpenExternal() }, h(ExternalIcon)))),

  actionMsg ? h('div', { className: 'st-preview-notice' }, actionMsg) : null,

  // Body
  h('div', { className: 'st-preview-body' },
    !entry || entry.status === 'loading'
      ? h('div', { className: 'st-empty-state', style: { margin: 'auto' } }, '正在读取文件内容…')
      : entry.status === 'error'
        ? h('div', { className: 'st-preview-empty-card' },
            h('strong', null, '读取失败'),
            h('p', null, entry.error),
            h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => void loadTab(activeTab) }, '重试'))
        : data.kind === 'missing'
          ? h('div', { className: 'st-preview-empty-card' },
              h('div', { className: 'st-preview-big-icon' }, h(FileTypeGlyph, { ext: activeTab.ext, isDir: activeTab.isDir })),
              h('p', null, data.message))
          : data.kind === 'binary'
            ? h('div', { className: 'st-preview-empty-card', 'data-preview-binary': '1' },
                h('div', { className: 'st-preview-big-icon' },
                  h('svg', { width: 42, height: 42, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                    h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
                    h('path', { d: 'M14 2v6h6' }))),
                h('p', { className: 'st-preview-empty-title' }, data.message || '该格式文件暂不支持预览'),
                data.size ? h('span', { className: 'wb-mono' }, `${data.name} · ${formatBytes(data.size)}`) : null,
                h('div', { className: 'st-preview-empty-actions' },
                  h('button', { type: 'button', className: 'wb-btn', onClick: () => void handleOpenExternal() }, h(ExternalIcon), '打开'),
                  h('button', { type: 'button', className: 'wb-btn', onClick: () => void handleShowFolder() }, h(FolderOpenIcon), '在文件夹中显示')))
            : data.kind === 'image'
              ? h('div', { className: 'st-preview-image-stage' },
                  h('img', { src: data.dataUrl, alt: data.name }),
                  h('span', { className: 'wb-mono' }, `${data.name} · ${formatBytes(data.size)}`))
              : data.kind === 'directory'
                ? h('div', { className: 'st-preview-dir', 'data-preview-dir': '1' },
                    data.entries.length
                      ? data.entries.map(item => {
                          const extMatch = /\.([a-z0-9]+)$/i.exec(item.name);
                          return h('button', {
                            key: item.path,
                            type: 'button',
                            className: 'st-preview-dir-row',
                            onClick: () => onOpenFile?.({
                              path: item.path,
                              name: item.name,
                              displayName: item.name,
                              ext: item.isDir ? '' : (extMatch ? extMatch[1].toLowerCase() : ''),
                              isDir: item.isDir,
                            }),
                          },
                          h(FileTypeGlyph, { ext: item.isDir ? '' : (extMatch ? extMatch[1].toLowerCase() : ''), isDir: item.isDir }),
                          h('span', { className: 'st-preview-dir-name' }, item.name),
                          h('span', { className: 'wb-mono' }, item.isDir ? '目录' : formatBytes(item.size)));
                        })
                      : h('div', { className: 'st-empty-state' }, '该目录为空'))
                : data.kind === 'markdown' && mdMode === 'preview'
                  ? h('div', { className: 'st-preview-md-wrap', 'data-preview-markdown': '1' },
                      h(MarkdownView, { text: data.text, onOpenFile }))
                  : h(React.Fragment, null,
                      data.truncated ? h('div', { className: 'st-preview-notice' }, `文件较大（${formatBytes(data.size)}），当前仅展示前 256KB 内容。`) : null,
                      renderCode())));
}
