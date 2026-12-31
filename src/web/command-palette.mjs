import * as React from 'react';
import { listWorkspaces } from '../core/workspaces.mjs';
import { isLiveSessionKey } from '../shared/session-id.mjs';
import { UNCATEGORIZED_ID, UNCATEGORIZED_META, getAllCategoriesForScope, getCategories, getSessionCategoryIds, resolveCategory, hexToRgba } from '../shared/board-shared.mjs';
import { readSavedBoardViews } from './board-view.mjs';

const h = React.createElement;

function SearchIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('circle', { cx: 8.5, cy: 8.5, r: 5.5 }),
    h('path', { d: 'M13 13l4.5 4.5' }));
}

export function CommandPalette({
  open,
  onClose,
  stateData,
  isDark,
  onNewChat,
  onNewProject,
  onToggleTheme,
  onOpenEpochView,
  onOpenRules,
  onOpenOrchestrator,
  onOpenSession,
  onOpenPanel,
}) {
  const [query, setQuery] = React.useState('');
  const [categoryFilter, setCategoryFilter] = React.useState('');
  const [activeIndex, setActiveIndex] = React.useState(0);
  const inputRef = React.useRef(null);

  React.useEffect(() => {
    if (open) {
      setQuery('');
      setCategoryFilter('');
      setActiveIndex(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const categories = React.useMemo(
    () => getAllCategoriesForScope(stateData?.store, stateData?.sessions || []),
    [stateData?.store, stateData?.sessions],
  );

  const items = React.useMemo(() => {
    if (!open) return [];
    const q = query.trim().toLowerCase();
    const matches = (...fields) => !q || fields.some(f => String(f || '').toLowerCase().includes(q));
    const list = [];

    // 1. Quick Actions (hidden when filtering by category to keep results focused)
    if (!categoryFilter) {
      const actions = [
        { id: 'act-new-chat', group: '快捷操作', title: '新建 Antigravity 对话', subtitle: '在本地工作区开启新会话', hint: '对话', run: () => onNewChat() },
        { id: 'act-new-project', group: '快捷操作', title: '新建项目 / 工作区', subtitle: '登记本地项目目录', hint: '项目', run: () => onNewProject?.() },
        { id: 'act-home', group: '快捷操作', title: '前往首页总览', subtitle: '工作区与近期会话总览', hint: '视图', run: () => onOpenEpochView({ kind: 'home' }) },
        { id: 'act-board-status', group: '快捷操作', title: '前往会话看板（实时状态）', subtitle: '关注运行中、待授权/回复、待验收对话', hint: '看板', run: () => onOpenEpochView({ kind: 'board', mode: 'status' }) },
        { id: 'act-board-cat', group: '快捷操作', title: '前往会话看板（分类与检索）', subtitle: '按分类整理并快速找回历史对话继续迭代', hint: '看板', run: () => onOpenEpochView({ kind: 'board', mode: 'category' }) },
        { id: 'act-canvas', group: '快捷操作', title: '前往分支关系画布', subtitle: '查看会话树与分叉/合并关系图', hint: '视图', run: () => onOpenEpochView({ kind: 'canvas' }) },
        { id: 'act-rules', group: '快捷操作', title: '打开规则与提示词库', subtitle: '管理项目编码规则与 / 快捷提示词模板', hint: '规则', run: () => onOpenRules?.() },
        { id: 'act-orchestrator', group: '快捷操作', title: '打开 AI 编排器', subtitle: '配置专精角色、DeepSeek/Codex 引擎与外部 MCP 白名单', hint: '编排', run: () => onOpenOrchestrator?.() },
        { id: 'act-theme', group: '快捷操作', title: isDark ? '切换为浅色主题' : '切换为深色主题', subtitle: '瞬时切换 Studio 外观', hint: '外观', run: () => onToggleTheme() },
        { id: 'act-import', group: '快捷操作', title: '导入旧台账', subtitle: '从 dev-epoch-openai / DSH 迁移历史记录', hint: '工具', run: () => onOpenPanel('import') },
        { id: 'act-recovery', group: '快捷操作', title: '查看待恢复操作', subtitle: '核实未完成的创建、分叉或合并操作', hint: '工具', run: () => onOpenPanel('recovery') },
      ];
      for (const act of actions) {
        if (matches(act.title, act.subtitle, act.hint)) list.push(act);
      }
      for (const sv of readSavedBoardViews()) {
        if (matches(sv.name, '看板', '视图', sv.category, sv.workspace)) {
          list.push({
            id: `bview-${sv.id}`,
            group: '常用看板视图',
            title: sv.name,
            subtitle: sv.workspace ? `${sv.workspace}` : '全部工作区',
            hint: sv.mode === 'category' ? '分类视图' : '状态视图',
            run: () => onOpenEpochView({
              kind: 'board',
              mode: sv.mode,
              workspace: sv.workspace || '',
              category: sv.category || '',
              timeRange: sv.timeRange || 'all',
              showArchived: Boolean(sv.showArchived),
              onlyActive: Boolean(sv.onlyActive),
              explicitScope: true,
            }),
          });
        }
      }
    }

    // 2. Live Sessions (with category / tags / summary matching)
    const prefs = stateData?.store?.sessionPrefs || {};
    const bindings = stateData?.store?.sessions || {};
    const sessions = (stateData?.sessions || []).filter(s => isLiveSessionKey(s.id) && !prefs[s.id]?.deleted);
    for (const session of sessions) {
      const p = prefs[session.id] || {};
      const b = bindings[session.id] || {};
      const wsPath = (typeof b.project === 'string' && b.project.trim()) ? b.project : (session.cwd || '');
      const wsCats = getCategories(stateData?.store, wsPath);
      const wsCatIds = new Set(wsCats.map(c => c.id));
      const catIds = getSessionCategoryIds(p, wsCatIds);
      if (categoryFilter) {
        if (categoryFilter === UNCATEGORIZED_ID) {
          if (catIds.length > 0) continue;
        } else if (!catIds.includes(categoryFilter)) {
          continue;
        }
      }
      const catMetas = catIds.map(id => resolveCategory(wsCats, id)).filter(c => c && c.id !== UNCATEGORIZED_ID);
      const tags = [...(p.tags || []), ...(b.labels || [])];
      const repos = Array.isArray(p.repos) ? p.repos : [];
      if (matches(session.title, wsPath, session.cwd, session.id, p.summary, b.note, ...catMetas.map(c => c.name), ...tags, ...repos)) {
        list.push({
          id: `sess-${session.id}`,
          group: '对话会话',
          title: session.title || '未命名对话',
          subtitle: p.summary || (repos.length ? `${repos.join(' / ')} · ${wsPath || ''}` : wsPath || ''),
          categoryMetas: catMetas,
          repoHint: repos.length ? (repos.length > 1 ? `${repos[0]} +${repos.length - 1}` : repos[0]) : '',
          hint: p.pinned ? '已置顶' : p.archived ? '已归档' : '',
          run: () => onOpenSession(session.id),
        });
      }
    }

    // 3. Workspaces (when not filtering by category)
    if (!categoryFilter) {
      const workspaces = listWorkspaces(stateData || {});
      for (const ws of workspaces) {
        if (matches(ws.name, ws.path)) {
          list.push({
            id: `ws-${ws.path}`,
            group: '工作区',
            title: ws.name,
            subtitle: ws.path,
            hint: `${ws.count} 对话`,
            run: () => onOpenEpochView({ kind: 'board', workspace: ws.path, mode: 'category' }),
          });
        }
      }
    }

    return list.slice(0, 36);
  }, [open, query, categoryFilter, stateData, categories, isDark, onNewChat, onNewProject, onToggleTheme, onOpenEpochView, onOpenRules, onOpenOrchestrator, onOpenSession, onOpenPanel]);

  React.useEffect(() => {
    setActiveIndex(0);
  }, [query, categoryFilter]);

  if (!open) return null;

  const execute = item => {
    if (!item) return;
    onClose();
    item.run();
  };

  const onKeyDown = e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (items.length) setActiveIndex(i => (i + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length) setActiveIndex(i => (i - 1 + items.length) % items.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      execute(items[activeIndex]);
    }
  };

  let lastGroup = '';

  return h('div', {
    className: 'st-cmdk-backdrop',
    'data-command-palette': '1',
    role: 'dialog',
    'aria-modal': true,
    'aria-label': '全局命令面板',
    onClick: onClose,
  },
  h('div', { className: 'st-cmdk-box', onClick: e => e.stopPropagation(), onKeyDown },
    h('div', { className: 'st-cmdk-input-row' },
      h(SearchIcon),
      h('input', {
        ref: inputRef,
        className: 'st-cmdk-input',
        'aria-label': '搜索命令、对话、备注、标签或工作区',
        placeholder: '搜索对话、备注、标签、工作区或输入快捷指令…',
        value: query,
        onChange: e => setQuery(e.target.value),
      }),
      h('kbd', { className: 'st-kbd' }, 'ESC')),
    h('div', { className: 'st-cmdk-cats', role: 'group', 'aria-label': '按标签筛选' },
      h('button', {
        type: 'button',
        className: `bd-chip-toggle ${!categoryFilter ? 'active' : ''}`,
        onClick: () => setCategoryFilter(''),
      }, '全部'),
      [...categories, UNCATEGORIZED_META].map(c => h('button', {
        key: c.id,
        type: 'button',
        className: `bd-chip-toggle ${categoryFilter === c.id ? 'active' : ''}`,
        onClick: () => setCategoryFilter(prev => prev === c.id ? '' : c.id),
      },
      h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
      c.name))),
    h('div', { className: 'st-cmdk-list', role: 'listbox' },
      items.length
        ? items.map((item, idx) => {
            const showGroup = item.group !== lastGroup;
            lastGroup = item.group;
            return h(React.Fragment, { key: item.id },
              showGroup ? h('div', { className: 'st-cmdk-group' }, item.group) : null,
              h('button', {
                type: 'button',
                role: 'option',
                'aria-selected': idx === activeIndex,
                className: `st-cmdk-item ${idx === activeIndex ? 'active' : ''}`,
                onMouseEnter: () => setActiveIndex(idx),
                onClick: () => execute(item),
              },
              h('div', { className: 'st-cmdk-item-main' },
                h('span', { className: 'st-cmdk-item-title' }, item.title),
                item.subtitle ? h('span', { className: 'st-cmdk-item-sub' }, item.subtitle) : null),
              h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                item.repoHint ? h('span', { className: 'bd-repo-chip' }, item.repoHint) : null,
                item.categoryMetas?.length ? item.categoryMetas.slice(0, 2).map(cm => h('span', {
                  key: cm.id,
                  className: 'bd-cat-pill static',
                  style: {
                    background: hexToRgba(cm.color, 0.14),
                    color: cm.color,
                    borderColor: hexToRgba(cm.color, 0.3),
                  },
                }, cm.name)) : null,
                item.categoryMetas?.length > 2 ? h('span', { className: 'bd-cat-pill static muted' }, `+${item.categoryMetas.length - 2}`) : null,
                item.hint ? h('span', { className: 'wb-chip' }, item.hint) : null)));
          })
        : h('div', { className: 'st-empty-state', style: { padding: '28px 16px' } }, '没有匹配的对话、工作区或命令')),
    h('div', { className: 'st-cmdk-foot' },
      h('span', null, '↑↓ 移动'),
      h('span', null, 'Enter 执行'),
      h('span', null, 'Esc 关闭'))));
}
