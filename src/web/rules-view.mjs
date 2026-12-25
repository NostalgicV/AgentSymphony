import * as React from 'react';
import { bridge } from './bridge.mjs';
import {
  RULE_FILE_MAX_BYTES,
  RULES_BUDGET_TOKENS,
  TRIGGER_META,
  utf8ByteLength,
  estimateRuleTokens,
  extractTemplateVariables,
  normalizePathCmp,
  resolveClientProjectRules,
} from '../shared/rules-shared.mjs';
import { sanitizeExportFilename } from '../core/export-markdown.mjs';

const h = React.createElement;

function emptyDraft(seed = null) {
  return {
    id: '',
    title: seed?.title || '',
    kind: seed?.kind || 'rule',
    trigger: seed?.trigger || 'always',
    glob: seed?.glob || '',
    description: seed?.description || '',
    slashCommand: seed?.slashCommand || '',
    content: seed?.content || '',
    tagsText: Array.isArray(seed?.tags) ? seed.tags.join(', ') : '',
    global: Boolean(seed?.global),
    pinned: Boolean(seed?.pinned),
    pendingProjects: Array.isArray(seed?.pendingProjects) ? seed.pendingProjects : [],
  };
}

function ruleToDraft(rule) {
  return {
    id: rule.id || '',
    title: rule.title || '',
    kind: rule.kind === 'prompt' ? 'prompt' : 'rule',
    trigger: rule.trigger || 'always',
    glob: rule.glob || '',
    description: rule.description || '',
    slashCommand: rule.slashCommand || '',
    content: rule.content || '',
    tagsText: (rule.tags || []).join(', '),
    global: Boolean(rule.global),
    pinned: Boolean(rule.pinned),
    pendingProjects: [],
  };
}

function projectDisplayName(path, projectsMap) {
  const rec = projectsMap?.[path];
  if (rec?.name) return rec.name;
  const parts = String(path || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || path;
}

export function RulesView({ stateData, initialDraft = null, onConsumeDraft, onReloadAll }) {
  const store = stateData?.store || {};
  const rulesList = React.useMemo(() => (
    Object.values(store.rules || {}).sort((a, b) =>
      Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    )
  ), [store.rules]);

  const knownProjects = React.useMemo(() => {
    const map = new Map();
    for (const [p, rec] of Object.entries(store.projects || {})) {
      if (p) map.set(normalizePathCmp(p), { path: p, name: rec?.name || projectDisplayName(p, store.projects) });
    }
    for (const p of Object.keys(store.projectRules || {})) {
      const k = normalizePathCmp(p);
      if (p && !map.has(k)) map.set(k, { path: p, name: projectDisplayName(p, store.projects) });
    }
    for (const s of stateData?.sessions || []) {
      const p = store.sessions?.[s.id]?.project || s.cwd || '';
      const k = normalizePathCmp(p);
      if (p && !map.has(k)) map.set(k, { path: p, name: projectDisplayName(p, store.projects) });
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }, [store.projects, store.projectRules, store.sessions, stateData?.sessions]);

  const [kindFilter, setKindFilter] = React.useState('all'); // all | rule | prompt
  const [tagFilter, setTagFilter] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [selectedId, setSelectedId] = React.useState('');
  const [draft, setDraft] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const mdInputRef = React.useRef(null);

  // Consume external draft (e.g. "存为提示词" from ChatPane)
  React.useEffect(() => {
    if (!initialDraft) return;
    setSelectedId('__new__');
    setDraft(emptyDraft(initialDraft));
    setError('');
    setNotice('');
    onConsumeDraft?.();
  }, [initialDraft, onConsumeDraft]);

  // Keep draft synced with selected rule when list reloads
  React.useEffect(() => {
    if (selectedId === '__new__') return;
    if (selectedId && store.rules?.[selectedId]) {
      setDraft(old => (old?.id === selectedId ? old : ruleToDraft(store.rules[selectedId])));
      return;
    }
    if (rulesList.length && !draft) {
      setSelectedId(rulesList[0].id);
      setDraft(ruleToDraft(rulesList[0]));
    } else if (!rulesList.length && selectedId) {
      setSelectedId('');
      setDraft(null);
    }
  }, [selectedId, store.rules, rulesList]);

  React.useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(''), 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  const allTags = React.useMemo(() => {
    const set = new Set();
    for (const r of rulesList) {
      for (const t of r.tags || []) set.add(t);
    }
    return [...set];
  }, [rulesList]);

  const filteredRules = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return rulesList.filter(r => {
      if (kindFilter !== 'all' && r.kind !== kindFilter) return false;
      if (tagFilter && !(r.tags || []).includes(tagFilter)) return false;
      if (!q) return true;
      const hay = `${r.title} ${r.description || ''} ${r.slashCommand || ''} ${(r.tags || []).join(' ')} ${r.content || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [rulesList, kindFilter, tagFilter, query]);

  const countAppliedProjects = rule => {
    if (rule.kind !== 'rule') return 0;
    let cnt = 0;
    for (const proj of knownProjects) {
      const resolved = resolveClientProjectRules(store, proj.path);
      if (resolved.rules.some(x => x.id === rule.id)) cnt += 1;
    }
    return cnt;
  };

  const startNew = (kind = 'rule') => {
    setSelectedId('__new__');
    setDraft(emptyDraft({ kind }));
    setError('');
    setNotice('');
  };

  const selectRule = rule => {
    setSelectedId(rule.id);
    setDraft(ruleToDraft(rule));
    setError('');
    setNotice('');
  };

  const handleImportPresets = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/rules/presets', {});
      await onReloadAll?.();
      const addedCount = res.added?.length || 0;
      setNotice(addedCount ? `已导入 ${addedCount} 条推荐规则与提示词预设` : '推荐预设已全部存在于库中');
      if (res.added?.[0]) {
        setSelectedId(res.added[0].id);
        setDraft(ruleToDraft(res.added[0]));
      }
    } catch (err) {
      setError(err.message || '导入预设失败');
    } finally {
      setBusy(false);
    }
  };

  const handleImportMdFile = async file => {
    if (!file) return;
    try {
      const text = await file.text();
      const baseTitle = file.name.replace(/\.md$/i, '').replace(/[-_]+/g, ' ').trim();
      setSelectedId('__new__');
      setDraft(emptyDraft({
        title: baseTitle || '导入的规则',
        kind: 'rule',
        content: text.slice(0, 24000),
      }));
      setNotice(`已读取 ${file.name}，请确认后点击「保存并同步」`);
    } catch (err) {
      setError(err.message || '读取 Markdown 文件失败');
    }
  };

  const handleExportRule = async () => {
    if (!draft) return;
    const filename = sanitizeExportFilename(draft.title || 'rule');
    const content = draft.content || '';
    try {
      if (window.workbenchDesktop?.saveMarkdownFile) {
        const res = await window.workbenchDesktop.saveMarkdownFile(filename, content);
        if (res && !res.canceled && res.ok) setNotice(`已导出至 ${res.path}`);
        return;
      }
      const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`已下载 ${filename}`);
    } catch (err) {
      setError(err.message || '导出失败');
    }
  };

  const handleSave = async () => {
    if (!draft || busy) return;
    setBusy(true);
    setError('');
    try {
      const tags = draft.tagsText
        .split(/[,，、\s]+/)
        .map(t => t.trim())
        .filter(Boolean);
      const res = await bridge.post('/rule', {
        ...(draft.id ? { id: draft.id } : {}),
        title: draft.title,
        kind: draft.kind,
        trigger: draft.trigger,
        glob: draft.glob,
        description: draft.description,
        slashCommand: draft.slashCommand,
        content: draft.content,
        tags,
        global: draft.global,
        pinned: draft.pinned,
      });
      const saved = res.rule;
      // If newly created with pre-checked target projects, bind & sync immediately
      let boundCount = 0;
      if (!draft.id && saved?.kind === 'rule' && draft.pendingProjects?.length) {
        for (const projPath of draft.pendingProjects) {
          const cur = resolveClientProjectRules(store, projPath);
          const nextIds = [...new Set([...cur.rules.filter(r => r.source === 'project').map(r => r.id), saved.id])];
          await bridge.post('/rules/project', { project: projPath, ruleIds: nextIds, syncMode: cur.syncMode });
          boundCount += 1;
        }
      }
      await onReloadAll?.();
      setSelectedId(saved.id);
      setDraft(ruleToDraft(saved));
      const syncedTotal = boundCount || (res.syncedProjects || []).filter(s => s.synced).length;
      setNotice(syncedTotal > 0
        ? `已保存「${saved.title}」，并原生同步到 ${syncedTotal} 个项目的 .agents/rules/`
        : `已保存「${saved.title}」`);
    } catch (err) {
      setError(err.message || '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!draft?.id || busy) return;
    setBusy(true);
    setError('');
    try {
      await bridge.post('/rule/delete', { id: draft.id });
      await onReloadAll?.();
      setSelectedId('');
      setDraft(null);
      setNotice('已删除并清理对应工作区托管规则文件');
    } catch (err) {
      setError(err.message || '删除失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDuplicate = () => {
    if (!draft) return;
    setSelectedId('__new__');
    setDraft({
      ...draft,
      id: '',
      title: `${draft.title || '未命名'} · 副本`,
      slashCommand: draft.slashCommand ? `${draft.slashCommand}_2` : '',
      pendingProjects: [],
    });
  };

  const toggleProjectBinding = async projPath => {
    if (!draft || draft.kind !== 'rule' || busy) return;
    if (!draft.id) {
      // New unsaved rule: toggle in pendingProjects
      setDraft(old => {
        const list = old.pendingProjects || [];
        const has = list.includes(projPath);
        return { ...old, pendingProjects: has ? list.filter(p => p !== projPath) : [...list, projPath] };
      });
      return;
    }
    setBusy(true);
    setError('');
    try {
      const ruleObj = store.rules?.[draft.id];
      const key = Object.keys(store.projectRules || {}).find(k => normalizePathCmp(k) === normalizePathCmp(projPath)) || projPath;
      const prevCfg = store.projectRules?.[key] || { ruleIds: [], disabledGlobalIds: [], syncMode: 'local' };
      let nextRuleIds = [...(prevCfg.ruleIds || [])];
      let nextDisabled = [...(prevCfg.disabledGlobalIds || [])];

      if (ruleObj?.global) {
        if (nextDisabled.includes(draft.id)) {
          nextDisabled = nextDisabled.filter(id => id !== draft.id);
        } else {
          nextDisabled.push(draft.id);
        }
      } else {
        if (nextRuleIds.includes(draft.id)) {
          nextRuleIds = nextRuleIds.filter(id => id !== draft.id);
        } else {
          nextRuleIds.push(draft.id);
        }
      }
      const res = await bridge.post('/rules/project', {
        project: projPath,
        ruleIds: nextRuleIds,
        disabledGlobalIds: nextDisabled,
        syncMode: prevCfg.syncMode || 'local',
      });
      await onReloadAll?.();
      const sync = res.sync;
      setNotice(sync?.synced
        ? `已同步「${projectDisplayName(projPath, store.projects)}」（${sync.writtenFiles.length} 条托管规则${sync.gitExcluded ? ' · 已自动排除 Git 追踪' : ''}）`
        : (sync?.reason || '项目规则配置已更新'));
    } catch (err) {
      setError(err.message || '更新项目绑定失败');
    } finally {
      setBusy(false);
    }
  };

  const toggleProjectSyncMode = async projPath => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const key = Object.keys(store.projectRules || {}).find(k => normalizePathCmp(k) === normalizePathCmp(projPath)) || projPath;
      const prevCfg = store.projectRules?.[key] || { ruleIds: [], disabledGlobalIds: [], syncMode: 'local' };
      const nextMode = prevCfg.syncMode === 'shared' ? 'local' : 'shared';
      const res = await bridge.post('/rules/project', {
        project: projPath,
        ruleIds: prevCfg.ruleIds || [],
        disabledGlobalIds: prevCfg.disabledGlobalIds || [],
        syncMode: nextMode,
      });
      await onReloadAll?.();
      setNotice(nextMode === 'local'
        ? `「${projectDisplayName(projPath, store.projects)}」已切换为仅本机生效（.git/info/exclude 零污染）`
        : `「${projectDisplayName(projPath, store.projects)}」已切换为团队共享（.agents/rules 可提交 Git）`);
    } catch (err) {
      setError(err.message || '切换同步模式失败');
    } finally {
      setBusy(false);
    }
  };

  const draftBytes = draft ? utf8ByteLength(draft.content) : 0;
  const draftTokens = draft ? estimateRuleTokens(draft.content) : 0;
  const draftVars = draft?.kind === 'prompt' ? extractTemplateVariables(draft.content) : [];
  const overFileLimit = draft?.kind === 'rule' && draftBytes > RULE_FILE_MAX_BYTES;
  const nearFileLimit = draft?.kind === 'rule' && !overFileLimit && draftBytes > RULE_FILE_MAX_BYTES * 0.75;

  return h('div', { className: 'st-view rl-view', 'data-rules-view': '1' },
    h('header', { className: 'st-topbar rl-topbar' },
      h('h1', { className: 'st-topbar-title' }, '规则与提示词库'),
      h('div', { className: 'wb-segmented' },
        [
          { id: 'all', label: `全部 ${rulesList.length}` },
          { id: 'rule', label: `项目规则 ${rulesList.filter(r => r.kind === 'rule').length}` },
          { id: 'prompt', label: `快捷提示词 ${rulesList.filter(r => r.kind === 'prompt').length}` },
        ].map(tab => h('button', {
          key: tab.id,
          type: 'button',
          className: `wb-seg-btn ${kindFilter === tab.id ? 'active' : ''}`,
          onClick: () => setKindFilter(tab.id),
        }, tab.label))),
      h('input', {
        type: 'search',
        className: 'wb-input rl-search',
        'aria-label': '搜索规则或提示词',
        placeholder: '搜索标题、标签或 /命令…',
        value: query,
        onChange: e => setQuery(e.target.value),
      }),
      h('div', { className: 'st-spacer' }),
      h('input', {
        ref: mdInputRef,
        type: 'file',
        accept: '.md,.txt,text/markdown,text/plain',
        style: { display: 'none' },
        onChange: e => {
          const f = e.target.files?.[0];
          if (f) void handleImportMdFile(f);
          e.target.value = '';
        },
      }),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-subtle wb-btn-sm',
        'data-rules-import-presets': '1',
        disabled: busy,
        onClick: () => void handleImportPresets(),
      }, '导入推荐预设'),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-subtle wb-btn-sm',
        disabled: busy,
        onClick: () => mdInputRef.current?.click(),
      }, '导入 .md'),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-primary wb-btn-sm',
        'data-rules-new': '1',
        onClick: () => startNew(kindFilter === 'prompt' ? 'prompt' : 'rule'),
      }, '+ 新建规则 / 提示词')),
    error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error, h('button', { className: 'wb-btn wb-btn-sm', onClick: () => setError('') }, '关闭')) : null,
    notice ? h('div', { className: 'wb-banner rl-banner-ok', role: 'status', 'data-rules-notice': '1' }, notice, h('button', { className: 'wb-btn wb-btn-sm', onClick: () => setNotice('') }, '关闭')) : null,
    h('div', { className: 'rl-split' },
      h('aside', { className: 'rl-list-col' },
        allTags.length ? h('div', { className: 'rl-tag-bar' },
          h('button', {
            type: 'button',
            className: `rl-tag-chip ${!tagFilter ? 'active' : ''}`,
            onClick: () => setTagFilter(''),
          }, '全部标签'),
          allTags.map(tag => h('button', {
            key: tag,
            type: 'button',
            className: `rl-tag-chip ${tagFilter === tag ? 'active' : ''}`,
            onClick: () => setTagFilter(t => t === tag ? '' : tag),
          }, tag))) : null,
        h('div', { className: 'rl-card-list' },
          !filteredRules.length
            ? h('div', { className: 'rl-empty' },
                h('p', null, rulesList.length ? '没有匹配筛选条件的条目。' : '还没有任何规则或提示词模板。'),
                !rulesList.length ? h('div', { className: 'rl-empty-actions' },
                  h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', onClick: () => void handleImportPresets() }, '一键导入 5 条推荐预设'),
                  h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => startNew('rule') }, '手动新建规则')) : null)
            : filteredRules.map(rule => {
                const isSelected = selectedId === rule.id;
                const appliedCnt = countAppliedProjects(rule);
                const tMeta = TRIGGER_META[rule.trigger] || TRIGGER_META.always;
                return h('button', {
                  key: rule.id,
                  type: 'button',
                  className: `rl-card ${isSelected ? 'active' : ''}`,
                  'data-rule-card': rule.id,
                  onClick: () => selectRule(rule),
                },
                h('div', { className: 'rl-card-top' },
                  h('span', { className: `rl-kind-pill ${rule.kind}` },
                    rule.kind === 'prompt'
                      ? (rule.slashCommand ? `/${rule.slashCommand}` : '快捷提示词')
                      : `规则 · ${tMeta.short}`),
                  rule.global ? h('span', { className: 'rl-global-pill' }, '全局') : null,
                  appliedCnt > 0 ? h('span', { className: 'rl-applied-cnt' }, `${appliedCnt} 项目`) : null),
                h('div', { className: 'rl-card-title' }, rule.pinned ? `★ ${rule.title}` : rule.title),
                h('div', { className: 'rl-card-desc' }, rule.description || rule.content.replace(/\s+/g, ' ').slice(0, 72)),
                rule.tags?.length ? h('div', { className: 'rl-card-tags' },
                  rule.tags.slice(0, 4).map(t => h('span', { key: t, className: 'wb-chip' }, t))) : null);
              }))),
      h('section', { className: 'rl-editor-col' },
        !draft
          ? h('div', { className: 'rl-editor-empty' },
              h('h2', null, '集中管理你的编码规则与常用提示词'),
              h('p', null, '挂载到项目的规则会自动同步到工作区的 .agents/rules/dev-epoch-*.md，Antigravity CLI 在该项目的每条新对话中都会以 System Rules 层级原生强制遵守。'),
              h('div', { className: 'rl-empty-actions' },
                h('button', { type: 'button', className: 'wb-btn wb-btn-primary', onClick: () => startNew('rule') }, '+ 新建项目规则'),
                h('button', { type: 'button', className: 'wb-btn', onClick: () => startNew('prompt') }, '+ 新建快捷提示词'),
                !rulesList.length ? h('button', { type: 'button', className: 'wb-btn wb-btn-subtle', onClick: () => void handleImportPresets() }, '导入 5 条推荐预设') : null))
          : h('div', { className: 'rl-editor-inner', 'data-rule-editor': '1' },
              h('div', { className: 'rl-editor-head' },
                h('input', {
                  type: 'text',
                  className: 'rl-title-input',
                  'data-rule-title': '1',
                  'aria-label': '规则或提示词标题',
                  placeholder: draft.kind === 'rule' ? '输入规则标题（如：中文简洁工程规范）' : '输入提示词标题（如：代码审查清单）',
                  value: draft.title,
                  onChange: e => setDraft(old => ({ ...old, title: e.target.value })),
                }),
                h('div', { className: 'rl-editor-head-actions' },
                  h('button', {
                    type: 'button',
                    className: `wb-ghost-btn ${draft.pinned ? 'active' : ''}`,
                    title: draft.pinned ? '取消置顶' : '置顶',
                    onClick: () => setDraft(old => ({ ...old, pinned: !old.pinned })),
                  }, draft.pinned ? '★ 已置顶' : '☆ 置顶'),
                  draft.id ? h('button', { type: 'button', className: 'wb-ghost-btn', onClick: handleDuplicate }, '复制') : null,
                  h('button', { type: 'button', className: 'wb-ghost-btn', onClick: () => void handleExportRule() }, '导出 .md'),
                  draft.id ? h('button', { type: 'button', className: 'wb-ghost-btn rl-danger-btn', disabled: busy, onClick: () => void handleDelete() }, '删除') : null,
                  h('button', {
                    type: 'button',
                    className: 'wb-btn wb-btn-primary wb-btn-sm',
                    'data-rule-save': '1',
                    disabled: busy || overFileLimit || !draft.title.trim() || !draft.content.trim(),
                    onClick: () => void handleSave(),
                  }, busy ? '保存中…' : (draft.kind === 'rule' ? '保存并同步' : '保存提示词')))),
              h('div', { className: 'rl-config-bar' },
                h('div', { className: 'wb-segmented' },
                  h('button', {
                    type: 'button',
                    className: `wb-seg-btn ${draft.kind === 'rule' ? 'active' : ''}`,
                    'data-rule-kind': 'rule',
                    onClick: () => setDraft(old => ({ ...old, kind: 'rule' })),
                  }, '项目规则 (Rule)'),
                  h('button', {
                    type: 'button',
                    className: `wb-seg-btn ${draft.kind === 'prompt' ? 'active' : ''}`,
                    'data-rule-kind': 'prompt',
                    onClick: () => setDraft(old => ({ ...old, kind: 'prompt', global: false })),
                  }, '快捷提示词 (Prompt)')),
                draft.kind === 'rule'
                  ? h(React.Fragment, null,
                      h('div', { className: 'wb-segmented' },
                        Object.entries(TRIGGER_META).map(([key, meta]) => h('button', {
                          key,
                          type: 'button',
                          className: `wb-seg-btn ${draft.trigger === key ? 'active' : ''}`,
                          'data-rule-trigger': key,
                          title: meta.desc,
                          onClick: () => setDraft(old => ({ ...old, trigger: key })),
                        }, meta.label))),
                      h('label', { className: 'rl-global-check', title: '开启后自动对所有工作区生效（可在单个项目里单独取消）' },
                        h('input', {
                          type: 'checkbox',
                          checked: Boolean(draft.global),
                          onChange: e => setDraft(old => ({ ...old, global: e.target.checked })),
                        }),
                        h('span', null, '全局默认生效')))
                  : h('div', { className: 'rl-slash-field' },
                      h('span', { className: 'rl-slash-prefix' }, '/'),
                      h('input', {
                        type: 'text',
                        className: 'wb-input rl-slash-input',
                        'data-rule-slash': '1',
                        'aria-label': '斜杠命令名',
                        placeholder: 'review（输入框打 / 呼出）',
                        value: draft.slashCommand,
                        onChange: e => setDraft(old => ({ ...old, slashCommand: e.target.value.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase() })),
                      }))),
              draft.kind === 'rule' && draft.trigger === 'glob'
                ? h('div', { className: 'rl-meta-row' },
                    h('label', { className: 'rl-inline-field' },
                      h('span', null, '适用路径 Glob'),
                      h('input', {
                        type: 'text',
                        className: 'wb-input',
                        'data-rule-glob': '1',
                        placeholder: '例如：src/web/**/*.mjs, test/**, *.css',
                        value: draft.glob,
                        onChange: e => setDraft(old => ({ ...old, glob: e.target.value })),
                      }))) : null,
              h('div', { className: 'rl-meta-row' },
                h('label', { className: 'rl-inline-field rl-field-grow' },
                  h('span', null, draft.kind === 'rule' && draft.trigger === 'auto' ? '触发场景描述（模型据此判断是否加载）' : '简短说明'),
                  h('input', {
                    type: 'text',
                    className: 'wb-input',
                    placeholder: '一句话说明这条规则或提示词的用途…',
                    value: draft.description,
                    onChange: e => setDraft(old => ({ ...old, description: e.target.value })),
                  })),
                h('label', { className: 'rl-inline-field rl-field-tags' },
                  h('span', null, '标签'),
                  h('input', {
                    type: 'text',
                    className: 'wb-input',
                    placeholder: '逗号分隔，如：前端, 安全',
                    value: draft.tagsText,
                    onChange: e => setDraft(old => ({ ...old, tagsText: e.target.value })),
                  }))),
              h('div', { className: 'rl-body-wrap' },
                h('div', { className: 'rl-body-head' },
                  h('span', null, draft.kind === 'rule' ? '规则正文（Markdown · 将以 System Rules 注入 Antigravity）' : '提示词模板正文（支持 {{变量名}} 占位符）'),
                  h('span', { className: `rl-size-meter ${overFileLimit ? 'bad' : nearFileLimit ? 'warn' : ''}` },
                    draft.kind === 'rule'
                      ? `${draftBytes.toLocaleString()} / ${RULE_FILE_MAX_BYTES.toLocaleString()} B · 约 ${draftTokens.toLocaleString()} tokens`
                      : `${draftBytes.toLocaleString()} B · 约 ${draftTokens.toLocaleString()} tokens`)),
                h('textarea', {
                  className: 'rl-body-textarea',
                  'data-rule-content': '1',
                  'aria-label': '规则或提示词正文',
                  rows: 12,
                  placeholder: draft.kind === 'rule'
                    ? '写下你在项目中要求 AI 严格遵守的编码规范、架构约定或回答风格…'
                    : '写下常用任务模板，可用 {{变量名}} 标记每次需要替换的内容…',
                  value: draft.content,
                  onChange: e => setDraft(old => ({ ...old, content: e.target.value })),
                  onKeyDown: e => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      void handleSave();
                    }
                  },
                }),
                draftVars.length ? h('div', { className: 'rl-vars-bar' },
                  h('span', { className: 'rl-vars-label' }, '检测到模板变量：'),
                  draftVars.map(v => h('span', { key: v, className: 'rl-var-pill' }, `{{${v}}}`))) : null),
              draft.kind === 'rule' ? h('section', { className: 'rl-projects-card', 'data-rule-projects': '1' },
                h('div', { className: 'rl-projects-head' },
                  h('div', null,
                    h('strong', null, '应用到项目工作区'),
                    h('span', { className: 'rl-projects-sub' }, '勾选后自动同步至项目下的 .agents/rules/dev-epoch-*.md，新对话立即原生生效')),
                  h('span', { className: 'rl-projects-budget-note' }, `Antigravity 常驻规则总预算：${RULES_BUDGET_TOKENS.toLocaleString()} tokens`)),
                !knownProjects.length
                  ? h('div', { className: 'rl-projects-empty' }, '暂无已登记的工作区。先在左侧「工作区与对话 +」新建项目后即可在此一键挂载规则。')
                  : h('div', { className: 'rl-projects-list' },
                      knownProjects.map(proj => {
                        const resolved = resolveClientProjectRules(store, proj.path);
                        const isApplied = draft.id
                          ? resolved.rules.some(r => r.id === draft.id)
                          : (draft.pendingProjects || []).includes(proj.path);
                        const pct = Math.round(resolved.budget.ratio * 100);
                        return h('div', { key: proj.path, className: `rl-proj-row ${isApplied ? 'applied' : ''}` },
                          h('label', { className: 'rl-proj-check' },
                            h('input', {
                              type: 'checkbox',
                              'data-project-rule-toggle': proj.path,
                              checked: isApplied,
                              disabled: busy,
                              onChange: () => void toggleProjectBinding(proj.path),
                            }),
                            h('div', { className: 'rl-proj-info' },
                              h('div', { className: 'rl-proj-name-row' },
                                h('span', { className: 'rl-proj-name' }, proj.name),
                                h('span', { className: 'rl-proj-cnt' }, `${resolved.rules.length} 条规则`)),
                              h('span', { className: 'rl-proj-path', title: proj.path }, proj.path))),
                          h('div', { className: 'rl-proj-right' },
                            h('div', { className: 'rl-budget-wrap', title: `常驻规则约 ${resolved.budget.alwaysTokens} / ${RULES_BUDGET_TOKENS} tokens` },
                              h('div', { className: 'rl-budget-track' },
                                h('div', {
                                  className: `rl-budget-fill ${resolved.budget.overBudget ? 'bad' : pct > 70 ? 'warn' : ''}`,
                                  style: { width: `${Math.min(100, Math.max(pct, resolved.rules.length ? 4 : 0))}%` },
                                })),
                              h('span', { className: 'rl-budget-text' }, `${resolved.budget.alwaysTokens.toLocaleString()} tok`)),
                            h('button', {
                              type: 'button',
                              className: `rl-sync-mode-btn ${resolved.syncMode}`,
                              'data-project-sync-mode': proj.path,
                              disabled: busy,
                              title: resolved.syncMode === 'local'
                                ? '当前：仅本机生效（已通过 .git/info/exclude 隐藏，不污染 git status）。点击切换为团队共享'
                                : '当前：团队共享（.agents/rules/dev-epoch-*.md 可直接提交 Git）。点击切换为仅本机',
                              onClick: () => void toggleProjectSyncMode(proj.path),
                            }, resolved.syncMode === 'local' ? '仅本机 · 不染Git' : '团队共享')));
                      }))) : null))));
}
