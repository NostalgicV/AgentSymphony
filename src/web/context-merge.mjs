import * as React from 'react';
import { bridge } from './bridge.mjs';
import { listWorkspaces, sameWorkspace, workspaceOf } from '../core/workspaces.mjs';
import { mergePrompt } from '../core/merge-prompt.mjs';
import { MergeLineageButton } from './merge-lineage.mjs';
import { inheritedMergeLabels } from '../core/merge-labels.mjs';
import { isLiveSessionKey } from '../shared/session-id.mjs';
import { StudioSelect } from './studio-select.mjs';
import { MarkdownView } from './markdown.mjs';

const h = React.createElement;

function useDialog(onClose, busy) {
  const ref = React.useRef(null), returnFocus = React.useRef(document.activeElement);
  React.useEffect(() => {
    ref.current.showModal();
    return () => { ref.current?.close(); if (returnFocus.current?.isConnected) returnFocus.current.focus(); };
  }, []);
  return { ref, onCancel: event => { event.preventDefault(); if (!busy) onClose(); } };
}

function fmtChars(n) {
  if (!n) return '0 字';
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万字`;
  return `${n} 字`;
}

export function MergeConversationModal({ data, target, onClose, onCreated, S, T, C }) {
  const existing = data.store?.merges?.[target.mergeId];
  const previous = data.store?.operations?.[target.mergeId];
  const versions = target.versions || previous?.input.versions || existing?.versions || [];
  const tasks = target.tasks || previous?.input.tasks || existing?.tasks || [];
  const workspaces = listWorkspaces(data);
  const [project, setProject] = React.useState(existing?.project || target.project || workspaces[0]?.path || '');
  const [selected, setSelected] = React.useState(existing?.sources.map(source => source.sessionId) || target.initialIds || []);
  const [filter, setFilter] = React.useState(target.project || '');
  const [query, setQuery] = React.useState('');
  const [includeGit, setIncludeGit] = React.useState(true);
  const [saveToWorkspace, setSaveToWorkspace] = React.useState(false);
  const [name, setName] = React.useState(previous?.input.name || (target.title ? `${target.title} · 合并上下文` : '合并上下文'));
  const [goal, setGoal] = React.useState(previous?.input.goal || '');
  const [merge, setMerge] = React.useState(existing || null);
  const [handoffText, setHandoffText] = React.useState('');
  const [handoffTab, setHandoffTab] = React.useState('edit'); // 'edit' | 'preview'
  const [cutoffs, setCutoffs] = React.useState({});
  const [dirty, setDirty] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [recovery, setRecovery] = React.useState(previous || null);
  const [projects, setProjects] = React.useState(null);
  const [checking, setChecking] = React.useState(false);
  const [projectError, setProjectError] = React.useState('');
  const inFlight = React.useRef(false), probe = React.useRef(0);
  const titleId = React.useId();
  const dialog = useDialog(onClose, busy);

  const refreshProjects = async () => {
    const current = ++probe.current;
    setProjects(null); setProjectError('');
    if (!project) { setChecking(false); return; }
    setChecking(true);
    try { const result = await bridge.get('/projects?id=' + encodeURIComponent(project)); if (probe.current === current) setProjects(result); }
    catch (err) { if (probe.current === current) setProjectError(err.message); }
    finally { if (probe.current === current) setChecking(false); }
  };
  React.useEffect(() => { void refreshProjects(); return () => { probe.current++; }; }, [project]);

  // Load persisted handoff.md when resuming an existing prepared merge from history
  React.useEffect(() => {
    if (!existing?.id) return;
    let cancelled = false;
    void bridge.get('/merge_context?id=' + encodeURIComponent(existing.id))
      .then(res => { if (!cancelled && typeof res.handoffMarkdown === 'string') setHandoffText(res.handoffMarkdown); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [existing?.id]);

  const candidates = (data.sessions || []).filter(session => isLiveSessionKey(session.id) && !session.unavailable);
  const visible = candidates.filter(session => (!filter || sameWorkspace(workspaceOf(session, data), filter)) && `${session.title} ${session.cwd}`.toLowerCase().includes(query.toLowerCase()));
  const locked = busy || !!recovery;
  const inheritedLabels = merge ? merge.inheritedLabels ?? inheritedMergeLabels(data.store, merge.sources) : [];

  const prepare = async (strategyOverride = 'auto') => {
    if (inFlight.current || selected.length < 2 || !project) return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const result = await bridge.post('/merge/prepare', {
        project,
        versions,
        tasks,
        includeGit,
        strategyOverride,
        sources: selected.map(sessionId => ({ sessionId, ...(cutoffs[sessionId] ? { turnId: cutoffs[sessionId] } : {}) })),
      });
      setMerge(result.merge);
      setHandoffText(result.handoffMarkdown || '');
      setDirty(false);
      setCutoffs({});
    } catch (err) { setError(err.message); }
    finally { inFlight.current = false; setBusy(false); }
  };

  const create = async () => {
    if (inFlight.current || !merge || dirty || !name.trim() || !projects?.canCreate || data.capabilities?.create === false) return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const result = await bridge.post('/session/merge', {
        mergeId: merge.id,
        name: name.trim(),
        goal,
        handoff: handoffText,
        saveToWorkspace,
      });
      await onCreated(result.childId);
    } catch (err) {
      setError(err.message);
      try {
        const result = await bridge.get('/operations');
        setRecovery(result.operations.find(operation => operation.id === merge.id) || null);
      } catch { setRecovery({ stage: 'uncertain', id: merge.id }); }
    } finally { inFlight.current = false; setBusy(false); }
  };

  const recover = async () => {
    if (inFlight.current || !recovery?.childId) return;
    inFlight.current = true; setBusy(true); setError('');
    try { const result = await bridge.post('/session/recover', { operationId: merge.id }); await onCreated(result.childId); }
    catch (err) { setError(err.message); }
    finally { inFlight.current = false; setBusy(false); }
  };

  const isDirect = (merge?.strategy || 'direct') === 'direct';
  const gitSummary = merge?.gitSummary;

  const sourceSummary = source => h('div', { key: source.sessionId, className: 'st-merge-src-card' },
    h('div', { className: 'st-merge-src-head' },
      h('strong', { title: source.title }, source.title),
      h('span', { className: 'wb-mono' }, `${source.turnCount || 1} 轮 · ${source.messageCount} 条`)),
    h('label', { className: 'st-merge-cutoff-row' },
      h('span', null, '截止轮次'),
      h('select', {
        'aria-label': `${source.title} 截止轮次`,
        className: 'wb-input',
        disabled: locked,
        value: cutoffs[source.sessionId] || source.throughTurnId,
        onChange: event => { setCutoffs(old => ({ ...old, [source.sessionId]: event.target.value })); setDirty(true); },
      },
      (source.cutoffOptions || []).map((turn, index) => h('option', { key: turn.id, value: turn.id }, `${index + 1}. ${turn.label}`)))),
    source.touchedFiles?.length
      ? h('div', { className: 'st-merge-src-files' }, `涉及文件：${source.touchedFiles.slice(0, 4).map(p => p.split(/[\\/]/).pop()).join('、')}${source.touchedFiles.length > 4 ? ` 等 ${source.touchedFiles.length} 个` : ''}`)
      : null);

  return h('dialog', {
    ...dialog,
    className: 'wb-dialog epoch-merge-dialog st-merge-dialog',
    'aria-labelledby': titleId,
    'aria-modal': true,
    'aria-busy': busy,
  },
  h('div', { className: 'wb-dialog-head' },
    h('strong', { id: titleId }, '智能合并上下文'),
    h('span', null, '短历史直注 ACP 上下文资源（0 工具调用秒开工），长历史自动蒸馏为可编辑交接卡并保留按需回查。')),

  // Target workspace selector
  h('div', { className: 'st-merge-ws-row' },
    h('div', { className: 'wb-field', style: { flex: 1, minWidth: 0 } },
      h('span', null, '新会话工作区'),
      h(StudioSelect, {
        ariaLabel: '新会话工作区',
        value: project,
        disabled: locked || !!merge,
        placeholder: '请选择工作区',
        options: workspaces.map(ws => ({ value: ws.path, label: ws.name, sub: ws.path, badge: String(ws.count) })),
        onChange: val => setProject(val),
      })),
    h('div', { role: 'status', className: 'st-merge-ws-status' },
      checking ? '正在检查工作区…' : projectError || projects?.message || (projects?.canCreate ? '' : '请选择工作区'))),

  !merge ? h(React.Fragment, null,
    // Step 1: pick sources + git option
    h('div', { className: 'st-merge-filter-row' },
      h('input', {
        'aria-label': '搜索来源会话',
        className: 'wb-input',
        placeholder: '搜索会话标题或目录…',
        style: { flex: 1 },
        value: query,
        disabled: busy,
        onChange: event => setQuery(event.target.value),
      }),
      h(StudioSelect, {
        ariaLabel: '来源工作区',
        value: filter,
        disabled: busy,
        placeholder: '全部工作区',
        options: [
          { value: '', label: '全部工作区', badge: String(candidates.length) },
          ...workspaces.map(ws => ({ value: ws.path, label: ws.name, sub: ws.path, badge: String(ws.count) })),
        ],
        onChange: val => setFilter(val),
      })),
    h('div', { className: 'st-merge-count-bar' },
      h('span', { 'aria-live': 'polite' }, `已选择 ${selected.length} / 10 个来源（至少 2 个）；默认截取至各会话最新已完成轮次`),
      h('label', { className: 'st-merge-inline-check' },
        h('input', {
          type: 'checkbox',
          checked: includeGit,
          disabled: busy,
          onChange: e => setIncludeGit(e.target.checked),
        }),
        h('span', null, '附带当前 Git 变更现状'))),
    h('div', { className: 'st-merge-candidate-list' },
      visible.length ? visible.map(session => {
        const isSel = selected.includes(session.id);
        return h('label', { key: session.id, className: `st-merge-cand ${isSel ? 'selected' : ''}` },
          h('input', {
            type: 'checkbox',
            'aria-label': `选择 ${session.title}`,
            checked: isSel,
            disabled: busy || (selected.length >= 10 && !isSel),
            onChange: event => setSelected(old => event.target.checked ? [...old, session.id] : old.filter(id => id !== session.id)),
          }),
          h('div', { className: 'st-merge-cand-body' },
            h('span', { className: 'st-merge-cand-title' }, session.title),
            h('span', { className: 'st-merge-cand-sub' }, session.cwd)));
      }) : h('div', { className: 'st-empty-state', style: { padding: 18 } }, '没有匹配的本机 Antigravity 会话')),
  ) : h(React.Fragment, null,
    // Step 2: Strategy banner + source cutoffs + editable handoff.md + direct goal
    h('div', { className: `st-merge-strategy-bar ${isDirect ? 'direct' : 'distilled'}`, 'data-merge-strategy': merge.strategy || 'direct' },
      h('div', { className: 'st-merge-strategy-main' },
        h('span', { className: `wb-chip ${isDirect ? 'wb-chip-accent' : ''}` },
          isDirect ? '直注模式 · 0 工具调用秒开工' : '蒸馏交接 · 附按需 MCP 回查'),
        h('span', { className: 'st-merge-strategy-desc' },
          isDirect
            ? `来源总计 ${fmtChars(merge.totalCleanChars || handoffText.length)}，已清洗打包为 handoff.md 直注首轮，无需额外工具调用。`
            : `来源较长（原始 ${fmtChars(merge.totalCleanChars)} → 提炼为 ${fmtChars(handoffText.length)}），已生成交接卡并保留 epoch_read 按需查原文。`)),
      !recovery ? h('button', {
        type: 'button',
        className: 'wb-link-btn',
        disabled: busy,
        onClick: () => void prepare(isDirect ? 'distilled' : 'direct'),
      }, isDirect ? '改用精简蒸馏' : '尝试完整直注') : null),

    gitSummary?.isGit ? h('div', { className: 'st-merge-git-pill' },
      gitSummary.totalFiles > 0
        ? `已采集当前代码现状：${gitSummary.totalFiles} 个文件变更（+${gitSummary.totalAdded} / -${gitSummary.totalRemoved}）`
        : '已检测当前 Git 工作区：工作区干净，无未提交变更') : null,

    h('div', { className: 'st-merge-src-grid' }, (merge.sources || []).map(sourceSummary)),

    // Editable handoff.md panel
    h('div', { className: 'st-handoff-box', 'data-handoff-editor': '1' },
      h('div', { className: 'st-handoff-head' },
        h('div', { className: 'st-handoff-head-l' },
          h('strong', null, '交接单内容（handoff.md）'),
          h('span', { className: 'wb-mono' }, fmtChars(handoffText.length)),
          h('span', { className: 'st-handoff-hint' }, '可直接删掉试错废话或补充约束')),
        h('div', { className: 'wb-segmented' },
          h('button', { type: 'button', className: `wb-seg-btn ${handoffTab === 'edit' ? 'active' : ''}`, onClick: () => setHandoffTab('edit') }, '编辑'),
          h('button', { type: 'button', className: `wb-seg-btn ${handoffTab === 'preview' ? 'active' : ''}`, onClick: () => setHandoffTab('preview') }, '预览'))),
      handoffTab === 'edit'
        ? h('textarea', {
            'aria-label': '交接单内容',
            className: 'st-handoff-textarea',
            value: handoffText,
            disabled: locked,
            rows: 9,
            onChange: e => setHandoffText(e.target.value),
          })
        : h('div', { className: 'st-handoff-preview wb-assistant-prose' },
            h(MarkdownView, { text: handoffText || '（空白）' }))),

    h('div', { className: 'st-merge-meta-strip' },
      h('div', { 'data-merge-inherited-labels': '1', className: 'st-merge-labels-row' },
        h('span', { className: 'st-merge-meta-lbl' }, `继承标签 (${inheritedLabels.length})`),
        inheritedLabels.length
          ? inheritedLabels.map(lbl => h('span', { key: lbl, className: 'wb-chip' }, lbl))
          : h('span', { className: 'st-handoff-hint' }, '暂无')),
      h('label', { className: 'st-merge-inline-check' },
        h('input', {
          type: 'checkbox',
          checked: saveToWorkspace,
          disabled: locked,
          onChange: e => setSaveToWorkspace(e.target.checked),
        }),
        h('span', null, '同时落盘到项目 .dev-epoch/handoffs/ 供跨会话复用'))),

    !recovery ? h('div', { className: 'st-merge-reprep-row' },
      h('button', { type: 'button', className: 'wb-btn wb-btn-sm', disabled: busy, onClick: () => { setMerge(null); setHandoffText(''); setCutoffs({}); setDirty(false); } }, '← 重新选择来源'),
      dirty ? h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', disabled: busy, onClick: () => void prepare('auto') }, busy ? '正在更新…' : '更新截止范围与交接单') : null) : null,

    h('div', { className: 'st-merge-inputs-grid' },
      h('label', { className: 'wb-field' }, '新会话名称',
        h('input', {
          'aria-label': '合并会话名称',
          value: name,
          maxLength: 300,
          disabled: locked,
          onChange: event => setName(event.target.value),
        })),
      h('label', { className: 'wb-field' }, '本轮直接执行的目标（选填）',
        h('textarea', {
          'aria-label': '后续讨论目标',
          rows: 2,
          value: goal,
          maxLength: 6000,
          disabled: locked,
          placeholder: '填写明确目标后，新会话首轮即带着 handoff.md 直接开干；留空则先输出统一交接摘要。',
          onChange: event => setGoal(event.target.value),
        }))),

    h('details', { className: 'st-merge-prompt-details' },
      h('summary', null, '查看首轮发送指令（交接单将作为独立附件注入）'),
      h('textarea', {
        'aria-label': '合并首条消息预览',
        readOnly: true,
        rows: 7,
        value: mergePrompt(merge, goal),
        className: 'st-handoff-textarea',
      })),

    dirty ? h('div', { role: 'status', className: 'wb-banner wb-banner-warn' }, '截止轮次已修改，请先点击「更新截止范围与交接单」。') : null,
    recovery && !recovery.childId ? h('div', { role: 'status', className: 'wb-banner wb-banner-warn' }, `创建结果待核实，已停止重复创建。操作号：${merge.id}。`) : null,
  ),

  error ? h('div', { role: 'alert', className: 'wb-banner wb-banner-error' }, error) : null,

  h('div', { className: 'wb-dialog-actions' },
    h('button', { type: 'button', className: 'wb-btn', disabled: busy, onClick: onClose }, '关闭'),
    !merge
      ? h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary',
          disabled: busy || selected.length < 2 || !project,
          onClick: () => void prepare('auto'),
        }, busy ? '正在生成交接单…' : '生成交接单并预览 →')
      : recovery?.childId
        ? h('button', { type: 'button', className: 'wb-btn wb-btn-primary', disabled: busy, onClick: () => void recover() },
            busy ? '正在恢复…' : recovery.stage === 'complete' ? '打开已创建会话' : '恢复命名与绑定')
        : h('button', {
            type: 'button',
            className: 'wb-btn wb-btn-primary',
            disabled: busy || dirty || checking || !name.trim() || !handoffText.trim() || !projects?.canCreate || data.capabilities?.create === false,
            onClick: () => void create(),
          }, busy ? '正在创建…' : goal.trim() ? '创建会话并直接开工 →' : '创建会话并整理交接 →')));
}

export function MergeHistoryModal({ data, onClose, onSelect }) {
  const dialog = useDialog(onClose, false), titleId = React.useId();
  const merges = Object.values(data.store?.merges || {}).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return h('dialog', { ...dialog, className: 'wb-dialog epoch-merge-dialog st-merge-history-dialog', 'aria-labelledby': titleId },
    h('div', { className: 'wb-dialog-head' },
      h('strong', { id: titleId }, '合并记录'),
      h('span', null, '可继续编辑已生成的交接单并创建会话，或恢复未完成的绑定。')),
    h('div', { className: 'st-merge-candidate-list' },
      merges.length ? merges.map(merge => {
        const operation = data.store.operations[merge.id];
        const status = operation?.childId ? (operation.stage === 'complete' ? '已创建' : '待恢复绑定') : operation ? '创建结果待核实' : '待创建';
        const strategyText = merge.strategy === 'direct' ? '直注' : merge.strategy === 'distilled' ? '蒸馏' : '快照';
        return h('button', { key: merge.id, type: 'button', className: 'st-merge-hist-item', onClick: () => onSelect(merge) },
          h('div', { className: 'st-merge-src-head' },
            h('strong', null, operation?.input.name || merge.sources.map(source => source.title).join(' + ')),
            h('span', { className: 'wb-chip' }, `${strategyText} · ${status}`)),
          h('div', { className: 'st-merge-cand-sub' }, `${merge.sources.length} 个来源 · ${new Date(merge.createdAt).toLocaleString()}`));
      }) : h('div', { className: 'st-empty-state', style: { padding: 18 } }, '暂无合并记录')),
    h('div', { className: 'wb-dialog-actions' },
      h('button', { type: 'button', className: 'wb-btn', onClick: onClose }, '关闭')));
}

export function MergeSources({ sessionId, mergeId, initial, navigate, S, T }) {
  const [merge, setMerge] = React.useState(initial), [error, setError] = React.useState('');
  React.useEffect(() => {
    if (!mergeId) return;
    let stopped = false, timer;
    const refresh = async () => {
      try {
        if (!document.hidden) {
          const result = await bridge.get('/merge_context?id=' + encodeURIComponent(mergeId));
          if (!stopped) { setMerge(result.merge); setError(''); }
        }
      } catch (err) { if (!stopped) setError(err.message); }
      if (!stopped) timer = setTimeout(refresh, 4000);
    };
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [mergeId]);
  const sources = merge?.sources || [];
  const isDirect = merge?.strategy === 'direct';
  const pages = sources.reduce((sum, source) => sum + (source.pageCount || 0), 0);
  const read = sources.reduce((sum, source) => sum + (source.readPages?.length || 0), 0);
  return h('div', { 'data-merge-sources': '1', style: { padding: '10px 16px', borderBottom: `1px solid ${T.borderStrong}` } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
      h(MergeLineageButton, { id: sessionId, count: sources.length, navigate, returnTo: { kind: 'conversation', id: sessionId }, S }),
      h('span', { className: 'wb-chip' }, isDirect ? '直注交接 · handoff.md' : '蒸馏交接 · 按需回查'),
      !isDirect && pages ? h('span', null, `已按需查阅 ${read} / ${pages} 页原文`) : null),
    error ? h('div', { role: 'status', style: S.modalLabel }, `读取进度暂不可用：${error}`) : null);
}
