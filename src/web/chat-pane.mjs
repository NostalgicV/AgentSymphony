import * as React from 'react';
import { bridge, subscribeEvents } from './bridge.mjs';
import { MarkdownView } from './markdown.mjs';
import { DiffDrawer } from './diff-drawer.mjs';
import { FilePreviewDrawer } from './file-preview-drawer.mjs';
import { StudioSelect } from './studio-select.mjs';
import { ForkSessionModal, countChildForks, suggestForkTitle } from './fork-modal.mjs';
import { SessionAssemblyControl } from './session-assembly.mjs';
import { BRAND_ICON_DATA_URL } from './brand-icon.mjs';
import {
  getComposerDraft,
  setComposerDraft,
  clearComposerDraft,
  setPendingConfigOverride,
  clearPendingConfigOverride,
  applyPendingConfigToConv,
  normalizeComposerMaxLines,
} from './composer-drafts.mjs';
import { applyConfigOptionPatch } from '../shared/session-config.mjs';
import { shortSessionId } from '../shared/session-id.mjs';
import { UNCATEGORIZED_ID, UNCATEGORIZED_META, cleanCategoryIds, cleanRepos, getCategories, getSessionCategoryIds, resolveCategory, hexToRgba } from '../shared/board-shared.mjs';
import { useWorkspaceRepos } from './workspace-repos.mjs';
import { formatConversationMarkdown, sanitizeExportFilename } from '../core/export-markdown.mjs';
import {
  TRIGGER_META,
  extractTemplateVariables,
  expandTemplate,
  resolveClientProjectRules,
  stripInjectedRulePrefixes,
} from '../shared/rules-shared.mjs';
import { ENGINE_META, CAPABILITY_META, ORCHESTRATOR_INTENSITY_META } from '../shared/orchestrator-shared.mjs';
import {
  normalizeUsage,
  formatTokenCount,
  formatExactTokens,
  formatUsageTooltip,
  resolveHubModelLabel,
  computeContextMetrics,
  aggregateTurnTokens,
  aggregateConversationTokens,
} from '../shared/token-usage.mjs';

const DELEGATION_STATUS_META = {
  queued: { label: '排队中（写锁）', cls: 'wb-pill-warn' },
  running: { label: '执行中', cls: 'wb-pill-running' },
  completed: { label: '已完成', cls: 'wb-pill-idle' },
  failed: { label: '失败', cls: 'wb-pill-bad' },
  cancelled: { label: '已取消', cls: 'wb-pill-idle' },
};

function DelegationRunCard({ item, hubCwd = '', flashed = false, onOpenChild, onCancel, onApprove, onWorktreeApply, onWorktreeDiscard }) {
  const isActiveRun = item.status === 'running' || item.status === 'queued';
  const [expanded, setExpanded] = React.useState(isActiveRun);
  const prevStatusRef = React.useRef(item.status);
  React.useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = item.status;
    if ((prev === 'running' || prev === 'queued') && item.status === 'completed') {
      setExpanded(false);
    }
  }, [item.status]);
  const eMeta = ENGINE_META[item.engine] || ENGINE_META.openai;
  const cMeta = CAPABILITY_META[item.capability] || CAPABILITY_META.readonly;
  const sMeta = DELEGATION_STATUS_META[item.status] || DELEGATION_STATUS_META.running;
  const secs = item.durationMs ? `${(item.durationMs / 1000).toFixed(1)}s` : '';
  const delUsage = normalizeUsage(item.usage);
  const showRepoBadge = Boolean(item.cwd && (!hubCwd || item.cwd.replace(/[\\/]+$/, '').toLowerCase() !== hubCwd.replace(/[\\/]+$/, '').toLowerCase()));
  const repoBadgeLabel = showRepoBadge ? (item.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || item.cwd) : '';
  const pendingAppr = item.status === 'running' ? item.pendingApproval : null;
  const allowOpt = pendingAppr?.options?.find(o => o.kind === 'allow_once') || pendingAppr?.options?.find(o => String(o.kind || '').startsWith('allow'));
  const denyOpt = pendingAppr?.options?.find(o => o.kind === 'reject_once') || pendingAppr?.options?.find(o => !String(o.kind || '').startsWith('allow'));

  return h('div', { className: `wb-del-card status-${item.status} ${expanded ? 'expanded' : 'compact'} ${flashed ? 'wb-turn-flash' : ''}`, 'data-delegation-card': item.id },
    h('div', { className: 'wb-del-head', onClick: () => setExpanded(v => !v) },
      h('div', { className: 'wb-del-head-l' },
        h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
        h('strong', { className: 'wb-del-name' }, item.agentName || '专精模型'),
        h('span', { className: `orch-cap-pill ${item.capability}` }, cMeta.short),
        h('span', { className: `wb-status-pill ${pendingAppr ? 'wb-pill-warn' : sMeta.cls}` }, pendingAppr ? '待授权' : sMeta.label),
        repoBadgeLabel ? h('span', { className: 'wb-chip', title: `执行仓库：${item.cwd}` }, repoBadgeLabel) : null,
        item.reusedSession ? h('span', { className: 'wb-chip', title: '复用了同中枢该专精的既有会话上下文' }, '复用会话') : null,
        item.sharedContextCount > 0 ? h('span', {
          className: 'wb-chip wb-chip-shared',
          'data-delegation-shared': item.sharedContextCount,
          title: `派发时已自动注入 ${item.sharedContextCount} 条前置专精结论与需求背景`,
        }, `共享 ${item.sharedContextCount}`) : null,
        item.worktree ? h('span', {
          className: `wb-chip wb-chip-wt ${item.worktree.status || 'active'}`,
          'data-delegation-worktree': item.worktree.status || 'active',
          title: `Git Worktree 隔离分支：${item.worktree.branch || ''}\n目录：${item.worktree.path || ''}`,
        },
          item.worktree.status === 'applied'
            ? 'WT · 已合入'
            : item.worktree.status === 'discarded'
              ? 'WT · 已丢弃'
              : `WT${item.worktree.totalFiles > 0 ? ` · ${item.worktree.totalFiles} 文件` : ''}`) : null,
        secs ? h('span', { className: 'wb-del-time' }, secs) : null,
        delUsage
          ? h('span', { className: 'wb-del-tok', 'data-delegation-tokens': delUsage.totalTokens, title: formatUsageTooltip(delUsage) }, `${formatTokenCount(delUsage.totalTokens)} tok`)
          : (!isActiveRun && (item.status === 'failed' || item.status === 'cancelled') && item.engine === 'codex'
              ? h('span', { className: 'wb-del-tok muted', title: 'Codex 中途超时或被取消，底层 CLI 未输出最终 usage 汇总' }, '未统计（中途终止）')
              : null)),
      h('div', { className: 'wb-del-head-r', onClick: e => e.stopPropagation() },
        isActiveRun ? h('button', {
          type: 'button',
          className: 'wb-action-btn',
          onClick: () => onCancel?.(item.id),
        }, '取消') : null,
        item.childSessionId ? h('button', {
          type: 'button',
          className: 'wb-action-btn wb-del-jump-btn',
          'data-delegation-open': item.childSessionId,
          title: '跳转到该专精模型的对应对话轮次',
          onClick: () => onOpenChild?.(item),
        }, '查看专精轮次 →') : null,
        h(ChevronIcon, { open: expanded }))),
    h('div', {
      className: `wb-del-brief ${expanded ? '' : 'clamped'}`,
      onClick: !expanded ? () => setExpanded(true) : undefined,
      title: !expanded ? '点击展开完整委派任务与结论' : undefined,
    }, item.brief),
    !expanded && item.status === 'failed' && item.error
      ? h('div', { className: 'wb-del-error-inline' }, item.error) : null,
    isActiveRun && item.progressText
      ? h('div', { className: 'wb-del-progress' }, item.progressText) : null,
    pendingAppr ? h('div', { className: 'wb-del-approval', 'data-delegation-approval': pendingAppr.requestId },
      h('span', { className: 'wb-del-approval-text' }, `需要确认：${pendingAppr.title}`),
      h('div', { className: 'wb-del-approval-acts' },
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-subtle wb-btn-sm',
          onClick: () => onApprove?.(pendingAppr.requestId, denyOpt?.optionId || null, !denyOpt),
        }, '拒绝'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          onClick: () => onApprove?.(pendingAppr.requestId, allowOpt?.optionId || 'allow_once', false),
        }, '允许本次'))) : null,
    item.worktree && item.status === 'completed' && item.worktree.status === 'active'
      ? h('div', { className: 'wb-del-wt-bar', 'data-delegation-wt-bar': item.id },
          h('span', { className: 'wb-del-wt-info' },
            `独立分支 ${item.worktree.branch || ''}`,
            item.worktree.totalFiles > 0
              ? ` · ${item.worktree.totalFiles} 文件 (+${item.worktree.totalAdded || 0} / -${item.worktree.totalRemoved || 0})`
              : ' · 无文件改动'),
          h('div', { className: 'wb-del-wt-acts' },
            h('button', {
              type: 'button',
              className: 'wb-btn wb-btn-subtle wb-btn-sm',
              'data-wt-discard': item.id,
              onClick: () => onWorktreeDiscard?.(item.id),
            }, '丢弃'),
            item.worktree.totalFiles > 0 ? h('button', {
              type: 'button',
              className: 'wb-btn wb-btn-primary wb-btn-sm',
              'data-wt-apply': item.id,
              onClick: () => onWorktreeApply?.(item.id),
            }, '合入主仓') : null)) : null,
    expanded && (item.summary || item.error || item.changedFiles?.length)
      ? h('div', { className: 'wb-del-body' },
          item.error ? h('div', { className: 'wb-del-error' }, item.error) : null,
          item.summary ? h('div', { className: 'wb-del-summary' }, item.summary) : null,
          item.changedFiles?.length ? h('div', { className: 'wb-del-files' },
            h('span', { className: 'wb-del-label' }, '变更文件：'),
            item.changedFiles.map(f => h('code', { key: f, className: 'wb-inline-code' }, f))) : null,
          item.verification ? h('div', { className: 'wb-del-meta-line' }, h('strong', null, '验证：'), item.verification) : null,
          item.risks?.length ? h('div', { className: 'wb-del-meta-line' }, h('strong', null, '注意事项：'), item.risks.join('；')) : null,
          delUsage ? h('div', { className: 'wb-del-meta-line' }, h('strong', null, 'Token：'), formatUsageTooltip(delUsage)) : null) : null);
}

function TokenIcon() {
  return h('svg', {
    className: 'wb-tok-icon',
    width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('ellipse', { cx: 8, cy: 4.5, rx: 5, ry: 2 }),
  h('path', { d: 'M3 4.5v3.5c0 1.1 2.24 2 5 2s5-.9 5-2V4.5' }),
  h('path', { d: 'M3 8v3.5c0 1.1 2.24 2 5 2s5-.9 5-2V8' }));
}

function QuotaIcon() {
  return h('svg', {
    className: 'wb-quota-icon',
    width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('path', { d: 'M2.5 11.5a6 6 0 1 1 11 0' }),
  h('path', { d: 'M8 9.5l2.6-3.2' }),
  h('circle', { cx: 8, cy: 10.5, r: 1 }));
}

function ContextRing({ pct = 0, level = 'ok' }) {
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const offset = c * (1 - clamped / 100);
  return h('svg', {
    className: `wb-ctx-ring level-${level}`,
    width: 14, height: 14, viewBox: '0 0 14 14',
    'aria-hidden': true,
  },
  h('circle', { className: 'wb-ctx-ring-bg', cx: 7, cy: 7, r, fill: 'none', strokeWidth: 1.8 }),
  h('circle', {
    className: 'wb-ctx-ring-fg',
    cx: 7, cy: 7, r, fill: 'none', strokeWidth: 1.8,
    strokeDasharray: c.toFixed(2),
    strokeDashoffset: offset.toFixed(2),
    strokeLinecap: 'round',
    transform: 'rotate(-90 7 7)',
  }));
}

function formatResetTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMs = ts - Date.now();
  const d = new Date(ts);
  const clock = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diffMs <= 0) return `即将重置 (${clock})`;
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${mins} 分钟后重置 (${clock})`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时 ${mins % 60} 分后重置 (${clock})`;
  const days = Math.floor(hrs / 24);
  return `${days} 天 ${hrs % 24} 小时后重置 (${clock})`;
}

function TokenBreakdownTable({ entries, total, missingCount = 0 }) {
  const showCached = entries.some(e => e.usage?.cachedReadTokens > 0);
  const showThought = entries.some(e => e.usage?.thoughtTokens > 0);
  return h('div', { className: 'wb-tok-table-wrap' },
    h('table', { className: 'wb-tok-table' },
      h('thead', null,
        h('tr', null,
          h('th', null, '角色 / 模型'),
          h('th', { className: 'num' }, '总输入'),
          showCached ? h('th', { className: 'num' }, '其中缓存') : null,
          h('th', { className: 'num' }, '输出'),
          showThought ? h('th', { className: 'num' }, '思考') : null,
          h('th', { className: 'num' }, '合计'))),
      h('tbody', null,
        entries.map(e => {
          const eMeta = ENGINE_META[e.engine] || ENGINE_META.openai;
          return h('tr', { key: e.key, className: e.role === 'hub' ? 'is-hub' : 'is-spec' },
            h('td', null,
              h('div', { className: 'wb-tok-model-cell' },
                h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
                h('span', { className: 'wb-tok-role-name' }, e.label),
                h('code', { className: 'wb-tok-model-id', title: e.model }, e.model),
                e.count > 1 ? h('span', { className: 'wb-tok-multi' }, `×${e.count}`) : null)),
            h('td', { className: 'num' }, formatExactTokens(e.usage.inputTokens)),
            showCached ? h('td', { className: 'num muted' }, e.usage.cachedReadTokens ? formatExactTokens(e.usage.cachedReadTokens) : '—') : null,
            h('td', { className: 'num' }, formatExactTokens(e.usage.outputTokens)),
            showThought ? h('td', { className: 'num muted' }, e.usage.thoughtTokens ? formatExactTokens(e.usage.thoughtTokens) : '—') : null,
            h('td', { className: 'num total' }, formatExactTokens(e.usage.totalTokens)));
        })),
      total && entries.length > 1 ? h('tfoot', null,
        h('tr', { className: 'wb-tok-total-row' },
          h('td', null, `合计（${entries.length} 个模型）`),
          h('td', { className: 'num' }, formatExactTokens(total.inputTokens)),
          showCached ? h('td', { className: 'num muted' }, total.cachedReadTokens ? formatExactTokens(total.cachedReadTokens) : '—') : null,
          h('td', { className: 'num' }, formatExactTokens(total.outputTokens)),
          showThought ? h('td', { className: 'num muted' }, total.thoughtTokens ? formatExactTokens(total.thoughtTokens) : '—') : null,
          h('td', { className: 'num total' }, formatExactTokens(total.totalTokens)))) : null),
    missingCount > 0
      ? h('div', { className: 'wb-tok-footnote' }, `另有 ${missingCount} 次历史委派未上报 Token 数据`)
      : null);
}

function TurnTokenSummary({ summary, turnKey }) {
  const [open, setOpen] = React.useState(false);
  if (!summary?.hasAny) return null;

  return h('div', {
    className: `wb-tok-strip ${open ? 'open' : ''}`,
    'data-turn-tokens': turnKey,
    'data-total-tokens': summary.total.totalTokens,
  },
  h('button', {
    type: 'button',
    className: 'wb-tok-strip-head',
    'aria-expanded': open,
    title: '点击展开本轮各模型 Token 消耗明细',
    onClick: () => setOpen(v => !v),
  },
  h('div', { className: 'wb-tok-strip-main' },
    h('span', { className: 'wb-tok-strip-total', title: formatUsageTooltip(summary.total) },
      h(TokenIcon),
      h('span', { className: 'wb-tok-strip-lbl' }, '本轮 Token'),
      h('strong', { className: 'wb-tok-strip-num' }, formatTokenCount(summary.total.totalTokens))),
    h('div', { className: 'wb-tok-chip-list' },
      summary.entries.map(e => {
        const eMeta = ENGINE_META[e.engine] || ENGINE_META.openai;
        return h('span', {
          key: e.key,
          className: `wb-tok-chip ${e.role === 'hub' ? 'hub' : 'spec'}`,
          'data-token-model-chip': e.model,
          title: `${e.label} (${e.model}) · ${formatUsageTooltip(e.usage)}`,
        },
        h('span', { className: `wb-tok-dot ${eMeta.badgeCls}` }),
        h('span', { className: 'wb-tok-chip-name' }, e.role === 'hub' ? `中枢 · ${e.model}` : `${e.label} · ${e.model}`),
        e.count > 1 ? h('span', { className: 'wb-tok-chip-x' }, `×${e.count}`) : null,
        h('span', { className: 'wb-tok-chip-val' }, formatTokenCount(e.usage.totalTokens)));
      }))),
  h('span', { className: 'wb-tok-strip-toggle' },
    h('span', null, open ? '收起' : '明细'),
    h(ChevronIcon, { open }))),
  open ? h(TokenBreakdownTable, {
    entries: summary.entries,
    total: summary.total,
    missingCount: summary.missingCount,
  }) : null);
}

function detectSlashQuery(text, cursorPos) {
  const before = String(text || '').slice(0, cursorPos);
  const m = /(?:^|\s)\/([a-zA-Z0-9_\-\u4e00-\u9fa5]*)$/.exec(before);
  if (!m) return null;
  const start = cursorPos - m[1].length - 1;
  return { query: m[1], start, end: cursorPos };
}

const h = React.createElement;

const STATUS_META = {
  running: { label: '运行中', cls: 'wb-pill-running' },
  waiting_approval: { label: '待授权', cls: 'wb-pill-warn' },
  waiting_input: { label: '待回复', cls: 'wb-pill-warn' },
  idle: { label: '空闲', cls: 'wb-pill-idle' },
  error: { label: '异常', cls: 'wb-pill-bad' },
  unknown: { label: '未知', cls: 'wb-pill-idle' },
};

function ChevronIcon({ open }) {
  return h('svg', {
    className: `wb-chevron ${open ? 'open' : ''}`,
    width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  }, h('path', { d: 'M6 4l4 4-4 4' }));
}

function SparkleIcon() {
  return h('svg', {
    width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  }, h('path', { d: 'M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4L8 2z' }));
}

function StepIcon({ category }) {
  const props = {
    className: 'wb-step-icon',
    width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  };
  if (category === 'search') {
    return h('svg', props, h('circle', { cx: 7, cy: 7, r: 4.5 }), h('path', { d: 'M10.5 10.5L14 14' }));
  }
  if (category === 'web') {
    return h('svg', props, h('circle', { cx: 8, cy: 8, r: 5.5 }), h('path', { d: 'M2.5 8h11M8 2.5a8 8 0 0 1 0 11M8 2.5a8 8 0 0 0 0 11' }));
  }
  if (category === 'read' || category === 'inspect') {
    return h('svg', props, h('path', { d: 'M4 2.5h5.5L12.5 5.5v8h-8.5z' }), h('path', { d: 'M9.5 2.5v3h3' }));
  }
  if (category === 'edit') {
    return h('svg', props, h('path', { d: 'M11.5 2.5l2 2-7.5 7.5-2.5.5.5-2.5z' }));
  }
  if (category === 'run') {
    return h('svg', props, h('path', { d: 'M3 5l3 3-3 3M8 11h5' }));
  }
  return h('svg', props, h('circle', { cx: 8, cy: 8, r: 2.5 }));
}

function parseInputObj(input) {
  if (!input) return null;
  if (typeof input === 'object') return input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{')) {
      try { return JSON.parse(trimmed); } catch { return null; }
    }
  }
  return null;
}

function unwrapArgStr(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {}
  }
  return trimmed;
}

function shortBaseName(p) {
  const clean = unwrapArgStr(p);
  if (!clean) return '';
  const parts = clean.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : (parts[0] || clean);
}

function shortUrl(u) {
  const clean = unwrapArgStr(u);
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.slice(0, 32) : '';
    return `${parsed.hostname}${path}`;
  } catch {
    return clean.slice(0, 48);
  }
}

function pickFirstString(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const val of Object.values(obj)) {
    const clean = unwrapArgStr(val);
    if (clean) return clean;
  }
  return '';
}

function describeTool(tc) {
  const rawName = String(tc?.name || tc?.title || 'tool');
  const lower = rawName.toLowerCase();
  const obj = parseInputObj(tc?.input);

  if (lower === 'ws_list_files') {
    const q = unwrapArgStr(obj?.query || '');
    return { category: 'inspect', groupLabel: '检索文件', shortVerb: '检索', detail: q || '工作区文件列表' };
  }
  if (lower === 'ws_read_file') {
    const p = unwrapArgStr(obj?.path || '');
    return { category: 'read', groupLabel: '读取文件', shortVerb: '读取', detail: p ? shortBaseName(p) : rawName };
  }
  if (lower === 'ws_search_text') {
    const q = unwrapArgStr(obj?.query || '');
    return { category: 'inspect', groupLabel: '检索代码', shortVerb: '检索', detail: q || rawName };
  }
  if (lower === 'list_specialists') {
    return { category: 'inspect', groupLabel: '查询专精', shortVerb: '查询', detail: '可用专精模型清单' };
  }
  if (lower === 'delegate_task') {
    const aid = unwrapArgStr(obj?.agentId || '');
    const brief = unwrapArgStr(obj?.brief || '').slice(0, 42);
    return { category: 'other', groupLabel: '委派专精', shortVerb: '委派', detail: [aid, brief].filter(Boolean).join(' · ') || '委派子任务' };
  }
  if (lower === 'wait_delegation') {
    const rid = unwrapArgStr(obj?.runId || '');
    return { category: 'other', groupLabel: '等待委派', shortVerb: '等待', detail: rid || '专精任务' };
  }
  if (lower === 'wait_delegations') {
    const ids = Array.isArray(obj?.runIds) ? obj.runIds.filter(Boolean) : [];
    return { category: 'other', groupLabel: '等待并行委派', shortVerb: '等待', detail: ids.length ? `${ids.length} 个并行任务` : '多个专精任务' };
  }
  if (lower === 'update_acceptance_checklist') {
    const count = Array.isArray(obj?.items) ? obj.items.length : 0;
    return { category: 'other', groupLabel: '更新验收', shortVerb: '更新', detail: count ? `验收清单（${count} 项）` : '验收清单' };
  }
  if (lower === 'ask_user_question') {
    const title = unwrapArgStr(obj?.title || '');
    return { category: 'other', groupLabel: '发起提问', shortVerb: '提问', detail: title || '等待用户选择' };
  }
  if (lower === 'file_change') {
    const changes = Array.isArray(tc?.input) ? tc.input : (Array.isArray(obj?.changes) ? obj.changes : []);
    const firstPath = changes[0]?.path ? shortBaseName(changes[0].path) : '';
    const detail = changes.length > 1 ? `${firstPath} 等 ${changes.length} 个文件` : (firstPath || tc?.title || '文件变更');
    return { category: 'edit', groupLabel: '修改文件', shortVerb: '修改', detail };
  }
  if (lower === 'command_execution') {
    const cmd = unwrapArgStr(obj?.command || tc?.title || '');
    const exit = typeof obj?.exitCode === 'number' ? ` (exit ${obj.exitCode})` : '';
    return { category: 'run', groupLabel: '执行命令', shortVerb: '执行', detail: `${cmd || 'shell'}${exit}` };
  }
  if (lower.includes('search_web') || lower.includes('web_search') || lower.includes('google_search') || lower === 'search') {
    const q = unwrapArgStr(obj?.query || obj?.q || obj?.search_query || obj?.Query || '');
    return { category: 'search', groupLabel: '搜索网页', shortVerb: '搜索', detail: q || rawName };
  }
  if (lower.includes('read_url') || lower.includes('fetch') || lower.includes('browser')) {
    const u = unwrapArgStr(obj?.Url || obj?.url || obj?.uri || '');
    return { category: 'web', groupLabel: '浏览网页', shortVerb: '浏览', detail: u ? shortUrl(u) : (tc?.title || rawName) };
  }
  if (lower.includes('read_file') || lower.includes('view_file') || lower.includes('view_code')) {
    const p = unwrapArgStr(obj?.Path || obj?.path || obj?.AbsolutePath || obj?.file_path || '');
    return { category: 'read', groupLabel: '读取文件', shortVerb: '读取', detail: p ? shortBaseName(p) : rawName };
  }
  if (lower.includes('edit_file') || lower.includes('write_file') || lower.includes('write_to_file') || lower.includes('replace_file')) {
    const p = unwrapArgStr(obj?.Path || obj?.path || obj?.TargetFile || obj?.file_path || '');
    return { category: 'edit', groupLabel: '编辑文件', shortVerb: '编辑', detail: p ? shortBaseName(p) : rawName };
  }
  if (lower.includes('run_command') || lower.includes('terminal') || lower.includes('bash') || tc?.kind === 'execute') {
    const cmd = unwrapArgStr(obj?.toolSummary || obj?.CommandLine || obj?.command || '');
    const titleLooksHuman = tc?.title && tc.title !== tc.name && /[\s\u4e00-\u9fa5]/.test(tc.title);
    return { category: 'run', groupLabel: '执行命令', shortVerb: '执行', detail: titleLooksHuman ? tc.title : (cmd || tc?.title || rawName) };
  }
  if (lower.includes('grep') || lower.includes('find_by_name') || lower.includes('list_dir') || lower.includes('glob')) {
    const q = unwrapArgStr(obj?.Query || obj?.Pattern || '') || shortBaseName(obj?.SearchPath || obj?.DirectoryPath || '');
    return { category: 'inspect', groupLabel: '检索代码', shortVerb: '检索', detail: q || rawName };
  }
  const titleLooksHuman = tc?.title && /[\s\u4e00-\u9fa5]/.test(tc.title);
  const firstStr = pickFirstString(obj);
  return {
    category: 'other',
    groupLabel: '调用工具',
    shortVerb: '',
    detail: titleLooksHuman ? tc.title : (firstStr ? `${rawName}: ${firstStr}` : rawName),
  };
}

function buildProcessSummary({ toolCalls, thinking, thoughtTokens, reasoningKind = '', streaming }) {
  const tools = toolCalls || [];
  const activeTool = [...tools].reverse().find(tc => tc.status !== 'completed' && tc.status !== 'failed');
  const isSummary = reasoningKind === 'summary';

  if (streaming) {
    if (activeTool) {
      const desc = describeTool(activeTool);
      const countSame = tools.filter(t => describeTool(t).category === desc.category).length;
      if (desc.category === 'search') return `正在搜索网页${countSame > 1 ? ` (${countSame})` : ''}…`;
      return `正在${desc.shortVerb || '执行'}：${desc.detail.slice(0, 36)}…`;
    }
    return isSummary ? '推理中…' : '思考中…';
  }

  const parts = [];
  if (tools.length) {
    const counts = new Map();
    for (const tc of tools) {
      const { groupLabel } = describeTool(tc);
      counts.set(groupLabel, (counts.get(groupLabel) || 0) + 1);
    }
    if (counts.size === 1) {
      const [[label, n]] = [...counts.entries()];
      parts.push(`已${label} ${n} 次`);
    } else if (counts.size === 2) {
      parts.push([...counts.entries()].map(([label, n]) => `${label} ${n} 次`).join('、'));
    } else {
      parts.push(`已完成 ${tools.length} 项操作`);
    }
  }
  const thoughtTitle = isSummary ? '推理摘要' : '思考过程';
  if (thinking) {
    parts.push(thoughtTokens ? `${thoughtTitle} · ${thoughtTokens} tokens` : thoughtTitle);
  } else if (thoughtTokens) {
    parts.push(`已深度思考 · ${thoughtTokens} tokens（模型未公开原文）`);
  }
  return parts.join(' · ') || '执行过程';
}

function formatDurationLabel(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 1000) return '';
  const totalSec = Math.round(n / 1000);
  if (totalSec < 60) return `用时 ${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs ? `用时 ${mins} 分 ${secs} 秒` : `用时 ${mins} 分钟`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins ? `用时 ${hrs} 小时 ${remMins} 分` : `用时 ${hrs} 小时`;
}

function parseActivityTs(val) {
  if (!val) return 0;
  const t = typeof val === 'number' ? val : Date.parse(val);
  return Number.isFinite(t) ? t : 0;
}

function buildTimelineItems(msg, override = null) {
  const tools = override?.toolCalls || msg.toolCalls || [];
  const activities = override?.activities ?? msg.activities;
  const thinking = override ? override.thinking : msg.thinking;
  const byId = new Map(tools.map(tc => [tc.callId, tc]));
  const rawItems = [];

  if (Array.isArray(activities) && activities.length) {
    const usedIds = new Set();
    for (const act of activities) {
      if (act.kind === 'thought' && act.text) {
        rawItems.push({ kind: 'thought', text: act.text });
      } else if (act.kind === 'tool' && byId.has(act.callId)) {
        usedIds.add(act.callId);
        rawItems.push({ kind: 'tool', tc: byId.get(act.callId) });
      }
    }
    for (const tc of tools) {
      if (!usedIds.has(tc.callId)) rawItems.push({ kind: 'tool', tc });
    }
  } else {
    if (thinking) rawItems.push({ kind: 'thought', text: thinking });
    for (const tc of tools) rawItems.push({ kind: 'tool', tc });
  }

  // Group consecutive tools of the same category when >= 2 (e.g., 13x search_web)
  const grouped = [];
  for (const item of rawItems) {
    if (item.kind !== 'tool') {
      grouped.push(item);
      continue;
    }
    const desc = describeTool(item.tc);
    const prev = grouped[grouped.length - 1];
    if (prev && prev.kind === 'tool_group' && prev.category === desc.category) {
      prev.items.push({ tc: item.tc, desc });
    } else if (prev && prev.kind === 'tool' && prev.desc.category === desc.category) {
      grouped[grouped.length - 1] = {
        kind: 'tool_group',
        category: desc.category,
        groupLabel: desc.groupLabel,
        items: [{ tc: prev.tc, desc: prev.desc }, { tc: item.tc, desc }],
      };
    } else {
      grouped.push({ kind: 'tool', tc: item.tc, desc });
    }
  }
  return grouped;
}

function ToolStepItem({ tc, desc, compact = false }) {
  const [open, setOpen] = React.useState(false);
  const hasDetail = Boolean(tc.input || tc.output);
  const statusCls = tc.status === 'failed' ? 'failed' : tc.status === 'completed' ? 'done' : 'pending';
  const statusText = tc.status === 'failed' ? '失败' : tc.status === 'completed' ? '' : '执行中';

  return h('div', { className: `wb-step-item ${compact ? 'compact' : ''}` },
    h('button', {
      type: 'button',
      className: `wb-tool-step-row wb-step-${statusCls}`,
      disabled: !hasDetail,
      'aria-expanded': open,
      onClick: () => hasDetail && setOpen(v => !v),
    },
    compact ? h('span', { className: 'wb-step-bullet' }) : h(StepIcon, { category: desc.category }),
    !compact && desc.shortVerb ? h('span', { className: 'wb-step-verb' }, desc.shortVerb) : null,
    h('span', { className: 'wb-step-detail', title: desc.detail }, desc.detail),
    statusText ? h('span', { className: 'wb-step-status' }, statusText) : null,
    hasDetail ? h(ChevronIcon, { open }) : null),
    open && hasDetail ? h('div', { className: 'wb-step-io-wrap' },
      tc.input ? h('pre', { className: 'wb-tool-io' }, typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input, null, 2)) : null,
      tc.output ? h('pre', { className: 'wb-tool-io' }, tc.output) : null) : null);
}

function ToolGroupBlock({ group }) {
  const [expandedAll, setExpandedAll] = React.useState(group.items.length <= 5);
  const visible = expandedAll ? group.items : group.items.slice(0, 5);
  const hiddenCount = group.items.length - visible.length;

  return h('div', { className: 'wb-tool-group' },
    h('div', { className: 'wb-tool-group-head' },
      h(StepIcon, { category: group.category }),
      h('span', { className: 'wb-tool-group-title' }, `${group.groupLabel}`),
      h('span', { className: 'wb-tool-group-count' }, `${group.items.length} 次`)),
    h('div', { className: 'wb-tool-group-list' },
      visible.map(({ tc, desc }) => h(ToolStepItem, { key: tc.callId, tc, desc, compact: true })),
      hiddenCount > 0 ? h('button', {
        type: 'button',
        className: 'wb-step-more-btn',
        onClick: () => setExpandedAll(true),
      }, `展开其余 ${hiddenCount} 条`) : null));
}

function buildAssistantSegments(msg) {
  const tools = msg.toolCalls || [];
  const byId = new Map(tools.map(tc => [tc.callId, tc]));
  const activities = Array.isArray(msg.activities) ? msg.activities : [];
  const hasInterleavedText = activities.some(a => a?.kind === 'text' && String(a.text || '').trim());

  if (!hasInterleavedText) {
    let minTs = 0;
    let maxTs = 0;
    for (const act of activities) {
      const s = parseActivityTs(act.startedAt);
      const e = parseActivityTs(act.endedAt) || s;
      if (s && (!minTs || s < minTs)) minTs = s;
      if (e && e > maxTs) maxTs = e;
    }
    for (const tc of tools) {
      const s = parseActivityTs(tc.startedAt);
      const e = parseActivityTs(tc.endedAt) || s;
      if (s && (!minTs || s < minTs)) minTs = s;
      if (e && e > maxTs) maxTs = e;
    }
    return {
      interleaved: false,
      segments: [],
      totalDurationMs: minTs && maxTs > minTs ? maxTs - minTs : 0,
    };
  }

  const segments = [];
  const usedToolIds = new Set();
  let curProc = null;

  const flushProc = () => {
    if (!curProc) return;
    curProc.durationMs = curProc.minTs && curProc.maxTs > curProc.minTs ? curProc.maxTs - curProc.minTs : 0;
    segments.push(curProc);
    curProc = null;
  };

  const pushProcRange = (s, e) => {
    if (!curProc) return;
    if (s && (!curProc.minTs || s < curProc.minTs)) curProc.minTs = s;
    if (e && e > curProc.maxTs) curProc.maxTs = e;
  };

  let allMin = 0;
  let allMax = 0;
  const trackAll = (s, e) => {
    if (s && (!allMin || s < allMin)) allMin = s;
    if (e && e > allMax) allMax = e;
  };

  for (const act of activities) {
    if (!act) continue;
    const s = parseActivityTs(act.startedAt);
    const e = parseActivityTs(act.endedAt) || s;
    trackAll(s, e);

    if (act.kind === 'text') {
      const txt = String(act.text || '');
      if (!txt.trim()) continue;
      flushProc();
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === 'text') {
        prev.text += txt;
        if (e && e > prev.maxTs) prev.maxTs = e;
      } else {
        segments.push({ kind: 'text', text: txt, minTs: s, maxTs: e });
      }
      continue;
    }

    if (act.kind === 'thought' && act.text) {
      if (!curProc) curProc = { kind: 'process', activities: [], toolCalls: [], thinking: '', minTs: 0, maxTs: 0, durationMs: 0 };
      curProc.activities.push(act);
      curProc.thinking = curProc.thinking ? `${curProc.thinking}\n\n${act.text}` : act.text;
      pushProcRange(s, e);
      continue;
    }

    if (act.kind === 'tool' && byId.has(act.callId)) {
      const tc = byId.get(act.callId);
      usedToolIds.add(tc.callId);
      if (!curProc) curProc = { kind: 'process', activities: [], toolCalls: [], thinking: '', minTs: 0, maxTs: 0, durationMs: 0 };
      curProc.activities.push(act);
      curProc.toolCalls.push(tc);
      pushProcRange(s || parseActivityTs(tc.startedAt), e || parseActivityTs(tc.endedAt) || s);
    }
  }

  for (const tc of tools) {
    if (usedToolIds.has(tc.callId)) continue;
    if (!curProc) curProc = { kind: 'process', activities: [], toolCalls: [], thinking: '', minTs: 0, maxTs: 0, durationMs: 0 };
    curProc.toolCalls.push(tc);
    curProc.activities.push({ kind: 'tool', callId: tc.callId });
    pushProcRange(parseActivityTs(tc.startedAt), parseActivityTs(tc.endedAt) || parseActivityTs(tc.startedAt));
  }
  flushProc();

  return {
    interleaved: true,
    segments,
    totalDurationMs: allMin && allMax > allMin ? allMax - allMin : 0,
  };
}

function ProcessDisclosure({ msg, segment = null, inProgress, isLatest = true, showThoughtTokens = true, durationMs = 0, onOpenFile }) {
  const toolCalls = segment ? segment.toolCalls : msg.toolCalls;
  const thinking = segment ? segment.thinking : msg.thinking;
  const hasAnswer = segment ? !isLatest : Boolean(msg.text);
  const hasTools = Boolean(toolCalls?.length);
  const hasThinking = Boolean(thinking);
  const thoughtTokens = showThoughtTokens ? (msg.usage?.thoughtTokens || 0) : 0;
  const streaming = Boolean(inProgress && isLatest && (segment ? true : !hasAnswer));

  const [open, setOpen] = React.useState(streaming);
  const userToggled = React.useRef(false);

  React.useEffect(() => {
    if (userToggled.current) return;
    if (streaming) setOpen(true);
    else setOpen(false);
  }, [streaming]);

  const toggle = () => {
    userToggled.current = true;
    setOpen(v => !v);
  };

  const label = buildProcessSummary({
    toolCalls,
    thinking,
    thoughtTokens,
    reasoningKind: msg.reasoningKind || '',
    streaming,
  });
  const durLabel = !streaming ? formatDurationLabel(durationMs) : '';

  if (!hasThinking && !hasTools && !streaming && thoughtTokens) {
    return h('div', { className: 'wb-thought-inline-note' }, h(SparkleIcon), h('span', null, label));
  }

  const timeline = open ? buildTimelineItems(msg, segment) : [];

  return h('div', { className: `wb-thought-wrap ${open ? 'open' : ''} ${streaming ? 'streaming' : ''}` },
    h('button', { type: 'button', className: 'wb-thought-toggle', 'aria-expanded': open, onClick: toggle },
      h(SparkleIcon),
      h('span', { className: streaming ? 'wb-shimmer' : '' }, label),
      durLabel ? h('span', { className: 'wb-thought-duration' }, `· ${durLabel}`) : null,
      h(ChevronIcon, { open })),
    open && timeline.length ? h('div', { className: `wb-thought-rail ${streaming ? 'live' : ''}` },
      timeline.map((item, idx) => {
        if (item.kind === 'thought') {
          return h('div', { key: `th-${idx}`, className: 'wb-thought-block' }, h(MarkdownView, { text: item.text, onOpenFile }));
        }
        if (item.kind === 'tool_group') {
          return h(ToolGroupBlock, { key: `tg-${idx}`, group: item });
        }
        return h(ToolStepItem, { key: item.tc.callId || `tc-${idx}`, tc: item.tc, desc: item.desc });
      })) : null);
}

function mergeTurnMessages(rawMessages) {
  const result = [];
  for (const msg of rawMessages || []) {
    const prev = result[result.length - 1];
    if (
      msg.role === 'assistant' &&
      prev &&
      prev.role === 'assistant' &&
      prev.turnId &&
      prev.turnId === msg.turnId
    ) {
      const mergedTools = [...(prev.toolCalls || []), ...(msg.toolCalls || [])];
      const mergedThinking = [prev.thinking, msg.thinking].filter(Boolean).join('\n\n');
      const mergedText = [prev.text, msg.text].filter(Boolean).join('\n\n');
      const prevActs = Array.isArray(prev.activities) && prev.activities.length
        ? prev.activities
        : [
            ...(prev.thinking ? [{ kind: 'thought', text: prev.thinking }] : []),
            ...(prev.toolCalls || []).map(tc => ({ kind: 'tool', callId: tc.callId })),
          ];
      const nextActs = Array.isArray(msg.activities) && msg.activities.length
        ? msg.activities
        : [
            ...(msg.thinking ? [{ kind: 'thought', text: msg.thinking }] : []),
            ...(msg.toolCalls || []).map(tc => ({ kind: 'tool', callId: tc.callId })),
          ];
      result[result.length - 1] = {
        ...prev,
        ...msg,
        itemId: prev.itemId,
        text: mergedText,
        thinking: mergedThinking,
        toolCalls: mergedTools,
        activities: [...prevActs, ...nextActs],
        usage: msg.usage || prev.usage,
        model: msg.model || prev.model,
        canFork: Boolean(prev.canFork || msg.canFork),
      };
    } else {
      result.push(msg);
    }
  }
  return result;
}

function splitSharedContextTask(rawText) {
  const text = String(rawText || '');
  const m = /^\s*<shared_context_board>([\s\S]*?)<\/shared_context_board>\s*(?:<current_task>([\s\S]*?)<\/current_task>)?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const board = String(m[1] || '').trim();
  const taskBody = String(m[2] ?? '').trim();
  const trailing = String(m[3] || '').trim();
  const task = [taskBody, trailing].filter(Boolean).join('\n\n') || text;
  const count = (board.match(/^\s*\d+\.\s+\[/gm) || []).length;
  return { board, task, count };
}

function SharedContextDisclosure({ board, count }) {
  const [open, setOpen] = React.useState(false);
  return h('div', { className: `wb-shared-ctx-wrap ${open ? 'open' : ''}`, 'data-shared-context-pill': '1' },
    h('button', {
      type: 'button',
      className: 'wb-shared-ctx-toggle',
      'aria-expanded': open,
      onClick: () => setOpen(v => !v),
    },
    h('span', { className: 'wb-shared-ctx-dot', 'aria-hidden': true }),
    h('span', null, count > 0 ? `已同步 ${count} 条前置专精结论` : '已同步前置专精上下文'),
    h('span', { className: 'wb-shared-ctx-act' }, open ? '收起' : '查看'),
    h(ChevronIcon, { open })),
    open ? h('pre', { className: 'wb-shared-ctx-body' }, board) : null);
}

function CopyMsgButton({ text }) {
  const [copied, setCopied] = React.useState(false);
  return h('button', {
    type: 'button',
    className: 'wb-action-btn',
    onClick: () => {
      void navigator.clipboard?.writeText(text || '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    },
  }, copied ? '已复制 ✓' : '复制');
}

function readImageFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('无法读取图片文件'));
    reader.readAsDataURL(file);
  });
}

function detectAtQuery(text, cursorPos) {
  const before = text.slice(0, cursorPos);
  const m = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { query: m[1], start: before.length - m[1].length - 1, end: cursorPos };
}

function detectHashQuery(text, cursorPos) {
  const before = text.slice(0, cursorPos);
  const m = /(?:^|\s)#([^\s#]*)$/.exec(before);
  if (!m) return null;
  return { query: m[1], start: before.length - m[1].length - 1, end: cursorPos };
}

const APPROVAL_KIND_LABELS = {
  execute: '终端命令',
  edit: '文件修改',
  write: '文件写入',
  read: '读取文件',
  delete: '删除操作',
  tool: '工具调用',
  other: '工具调用',
};

function ApprovalCard({ item, onApprove }) {
  const [showRaw, setShowRaw] = React.useState(false);
  const obj = parseInputObj(item.detail);
  const kindKey = String(item.kind || 'tool').toLowerCase();
  const isMcpCall = Boolean((obj?.ServerName || obj?.serverName) && (obj?.ToolName || obj?.toolName));
  const kindLabel = isMcpCall ? 'MCP 工具' : (APPROVAL_KIND_LABELS[kindKey] || item.kind || '工具调用');
  const summaryFromObj = unwrapArgStr(obj?.toolSummary || obj?.summary || '');
  const commandText = unwrapArgStr(obj?.CommandLine || obj?.command || '');
  const targetPath = unwrapArgStr(obj?.Path || obj?.path || obj?.TargetFile || '');
  const rawTitle = String(item.title || '').trim();
  const conciseTitle = summaryFromObj
    || (rawTitle && rawTitle.length <= 68 && !rawTitle.includes('\n') ? rawTitle : '')
    || (commandText ? '请求执行终端命令' : targetPath ? `请求访问 ${shortBaseName(targetPath)}` : rawTitle.slice(0, 68) + (rawTitle.length > 68 ? '…' : ''));

  const options = item.options || [];
  const allowOpts = options.filter(o => o.kind?.startsWith('allow'));
  const denyOpts = options.filter(o => !o.kind?.startsWith('allow'));

  const translateOpt = opt => {
    const raw = String(opt.name || opt.optionId || '').trim();
    const low = raw.toLowerCase();
    if (low === 'allow' || low === 'allow once') return '允许本次';
    if (low === 'allow always') return '始终允许';
    if (low === 'deny' || low === 'reject' || low === 'reject once') return '拒绝';
    return raw;
  };

  return h('div', { className: 'wb-approval-card' },
    h('div', { className: 'wb-approval-head' },
      h('div', { className: 'wb-approval-title-wrap' },
        h('span', { className: 'wb-approval-dot', 'aria-hidden': true }),
        h('span', { className: 'wb-approval-kind-pill' }, kindLabel),
        h('strong', { className: 'wb-approval-title', title: conciseTitle }, conciseTitle)),
      item.detail && (commandText || targetPath) ? h('button', {
        type: 'button',
        className: 'wb-link-btn',
        onClick: () => setShowRaw(v => !v),
      }, showRaw ? '收起参数' : '完整参数') : null),
    commandText
      ? h('div', { className: 'wb-approval-cmd' },
          h('span', { className: 'wb-approval-prompt', 'aria-hidden': true }, '$'),
          h('code', null, commandText))
      : targetPath
        ? h('div', { className: 'wb-approval-path' }, targetPath)
        : item.detail
          ? h('pre', { className: 'wb-approval-detail' }, item.detail)
          : null,
    showRaw && item.detail ? h('pre', { className: 'wb-approval-detail' }, item.detail) : null,
    h('div', { className: 'wb-approval-foot' },
      h('span', { className: 'wb-approval-hint' }, '确认操作安全后继续执行'),
      h('div', { className: 'wb-approval-actions' },
        h('button', { type: 'button', className: 'wb-btn wb-btn-subtle wb-btn-sm', onClick: () => onApprove(item.requestId, null, true) }, '取消'),
        ...denyOpts.map(opt => h('button', {
          key: opt.optionId,
          type: 'button',
          className: 'wb-btn wb-btn-sm wb-approval-deny-btn',
          'data-approval-option': opt.optionId,
          onClick: () => onApprove(item.requestId, opt.optionId, false),
        }, translateOpt(opt))),
        ...allowOpts.map(opt => h('button', {
          key: opt.optionId,
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          'data-approval-option': opt.optionId,
          onClick: () => onApprove(item.requestId, opt.optionId, false),
        }, translateOpt(opt))))));
}

function parseRecommendedLabel(label) {
  const raw = String(label || '').trim();
  const m = /^(?:\(Recommended\)|\(推荐\)|（推荐）)\s*/i.exec(raw);
  if (m) return { text: raw.slice(m[0].length) || raw, recommended: true };
  return { text: raw, recommended: false };
}

function QuestionCard({ item, onAnswer }) {
  const questions = item.questions || [];
  const [answers, setAnswers] = React.useState(() => {
    const init = {};
    for (const q of questions) {
      init[q.id] = q.multiSelect ? { selected: [], custom: '', customActive: false } : { value: undefined, custom: '', customActive: false };
    }
    return init;
  });
  const [submitting, setSubmitting] = React.useState(false);

  const toggleOption = (q, optValue) => {
    setAnswers(prev => {
      const cur = prev[q.id] || {};
      if (q.multiSelect) {
        const list = Array.isArray(cur.selected) ? cur.selected : [];
        const exists = list.includes(optValue);
        return { ...prev, [q.id]: { ...cur, selected: exists ? list.filter(v => v !== optValue) : [...list, optValue] } };
      }
      return { ...prev, [q.id]: { ...cur, value: optValue, customActive: false } };
    });
  };

  const setCustomText = (q, text) => {
    setAnswers(prev => {
      const cur = prev[q.id] || {};
      if (q.multiSelect) {
        return { ...prev, [q.id]: { ...cur, custom: text, customActive: Boolean(text.trim()) || cur.customActive } };
      }
      return { ...prev, [q.id]: { ...cur, value: undefined, custom: text, customActive: true } };
    });
  };

  const activateCustom = q => {
    setAnswers(prev => {
      const cur = prev[q.id] || {};
      if (q.multiSelect) {
        return { ...prev, [q.id]: { ...cur, customActive: !cur.customActive, ...(cur.customActive ? { custom: '' } : {}) } };
      }
      return { ...prev, [q.id]: { ...cur, value: undefined, customActive: true } };
    });
  };

  const isAnswered = q => {
    const cur = answers[q.id] || {};
    if (q.freeTextOnly) return Boolean(String(cur.custom || '').trim());
    if (q.multiSelect) return (cur.selected?.length || 0) > 0 || Boolean(String(cur.custom || '').trim());
    return cur.value !== undefined || Boolean(String(cur.custom || '').trim());
  };

  const canSubmit = !submitting && questions.every(q => !q.required || isAnswered(q));

  const submit = async (cancelled = false, declined = false) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onAnswer(item.requestId, answers, cancelled, declined);
    } finally {
      setSubmitting(false);
    }
  };

  return h('div', { className: 'wb-question-card', 'data-question-card': item.requestId },
    h('div', { className: 'wb-question-head' },
      h('div', { className: 'wb-question-title-wrap' },
        h('span', { className: 'wb-question-icon', 'aria-hidden': true }, h(SparkleIcon)),
        h('span', { className: 'wb-question-badge' }, 'AI 提问'),
        h('strong', { className: 'wb-question-title' }, item.title || '需要你的选择')),
      questions.length > 1
        ? h('span', { className: 'wb-mono wb-question-count' }, `共 ${questions.length} 题`)
        : null),
    h('div', { className: 'wb-question-body' },
      questions.map((q, qi) => {
        const cur = answers[q.id] || {};
        return h('div', { key: q.id, className: 'wb-q-block', 'data-question-id': q.id },
          h('div', { className: 'wb-q-prompt-row' },
            h('span', { className: 'wb-q-prompt' }, questions.length > 1 ? `${qi + 1}. ${q.question}` : q.question),
            q.multiSelect ? h('span', { className: 'wb-chip' }, '可多选') : null,
            !q.required ? h('span', { className: 'wb-chip' }, '选填') : null),
          q.description ? h('div', { className: 'wb-q-desc' }, q.description) : null,
          q.freeTextOnly
            ? h('input', {
                type: q.inputType === 'number' || q.inputType === 'integer' ? 'number' : 'text',
                className: 'wb-input wb-q-free-input',
                'aria-label': q.question,
                placeholder: '请输入你的回答…',
                value: cur.custom || '',
                onChange: e => setCustomText(q, e.target.value),
                onKeyDown: e => { if (e.key === 'Enter' && canSubmit) void submit(false, false); },
              })
            : h('div', { className: 'wb-q-options' },
                q.options.map((opt, oi) => {
                  const selected = q.multiSelect
                    ? Array.isArray(cur.selected) && cur.selected.includes(opt.value)
                    : !cur.customActive && cur.value === opt.value;
                  const parsed = parseRecommendedLabel(opt.label);
                  return h('button', {
                    key: `${q.id}-${oi}`,
                    type: 'button',
                    className: `wb-q-opt ${selected ? 'selected' : ''}`,
                    'aria-pressed': selected,
                    'data-question-opt': `${q.id}:${oi}`,
                    onClick: () => toggleOption(q, opt.value),
                  },
                  h('span', { className: `wb-q-indicator ${q.multiSelect ? 'multi' : 'single'} ${selected ? 'on' : ''}` },
                    selected ? '✓' : String(oi + 1)),
                  h('div', { className: 'wb-q-opt-body' },
                    h('div', { className: 'wb-q-opt-head' },
                      h('span', { className: 'wb-q-opt-label' }, parsed.text),
                      parsed.recommended ? h('span', { className: 'wb-q-rec-pill' }, '推荐') : null),
                    opt.description ? h('span', { className: 'wb-q-opt-desc' }, opt.description) : null));
                }),
                q.allowCustom ? h('div', {
                  className: `wb-q-opt wb-q-opt-other ${cur.customActive ? 'selected' : ''}`,
                  onClick: () => { if (!cur.customActive) activateCustom(q); },
                },
                h('span', { className: `wb-q-indicator ${q.multiSelect ? 'multi' : 'single'} ${cur.customActive ? 'on' : ''}` },
                  cur.customActive ? '✓' : '+'),
                h('div', { className: 'wb-q-opt-body', style: { flex: 1 } },
                  h('input', {
                    type: 'text',
                    className: 'wb-q-custom-input',
                    'aria-label': `${q.question} 自定义回复`,
                    'data-question-custom': q.id,
                    placeholder: '其他（输入自定义想法或补充说明…）',
                    value: cur.custom || '',
                    onClick: e => e.stopPropagation(),
                    onFocus: () => { if (!cur.customActive) activateCustom(q); },
                    onChange: e => setCustomText(q, e.target.value),
                    onKeyDown: e => { if (e.key === 'Enter' && canSubmit) void submit(false, false); },
                  }))) : null));
      })),
    h('div', { className: 'wb-question-foot' },
      h('span', { className: 'wb-question-hint' }, '提交后答案将立即回传给 Antigravity 继续执行'),
      h('div', { className: 'wb-question-actions' },
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-subtle wb-btn-sm',
          disabled: submitting,
          onClick: () => void submit(false, true),
        }, '跳过'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          'data-question-submit': '1',
          disabled: !canSubmit,
          onClick: () => void submit(false, false),
        }, submitting ? '提交中…' : '提交回答 →'))));
}

function OutlineDrawer({ turns, activeTurnId, onJumpTurn, onExport, onClose }) {
  return h('aside', { className: 'wb-outline-drawer', 'data-chat-outline': '1', 'aria-label': '对话轮次目录' },
    h('div', { className: 'wb-outline-head' },
      h('div', { className: 'wb-outline-head-title' },
        h('strong', null, '轮次目录'),
        h('span', { className: 'wb-outline-count' }, `${turns.length} 轮`)),
      h('button', {
        type: 'button',
        className: 'wb-icon-btn',
        title: '收起目录',
        'aria-label': '收起轮次目录',
        onClick: onClose,
      }, '×')),
    h('div', { className: 'wb-outline-list' },
      !turns.length
        ? h('div', { className: 'wb-outline-empty' }, '发送消息后，这里会自动生成按轮次编号的导航目录。')
        : turns.map(t => {
            const snippet = (t.promptText || '').replace(/\s+/g, ' ').trim() || (t.attachmentCount ? `（${t.attachmentCount} 个附件）` : '（空消息）');
            const isActive = activeTurnId === t.turnId;
            return h('button', {
              key: t.turnId,
              type: 'button',
              className: `wb-outline-item ${isActive ? 'active' : ''}`,
              'data-outline-turn': t.turnId,
              onClick: () => onJumpTurn(t.turnId),
            },
            h('span', { className: 'wb-outline-num' }, String(t.index).padStart(2, '0')),
            h('span', { className: 'wb-outline-body' },
              h('span', { className: 'wb-outline-snippet' }, snippet),
              h('span', { className: 'wb-outline-meta' },
                t.time ? h('span', null, new Date(t.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) : null,
                t.toolCount > 0 ? h('span', { className: 'wb-outline-tag' }, `${t.toolCount} 工具`) : null,
                t.delegationCount > 0 ? h('span', { className: 'wb-outline-tag del' }, `${t.delegationCount} 专精`) : null,
                t.attachmentCount > 0 ? h('span', { className: 'wb-outline-tag' }, `${t.attachmentCount} 附件`) : null,
                t.status === 'inProgress' ? h('span', { className: 'wb-outline-tag running' }, '生成中') : null,
                t.status === 'failed' ? h('span', { className: 'wb-outline-tag failed' }, '异常') : null)));
          })),
    h('div', { className: 'wb-outline-foot' },
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-subtle wb-btn-sm wb-outline-export-btn',
        disabled: !turns.length,
        onClick: onExport,
      }, '导出 Markdown 笔记')));
}

export function ChatPane({ sessionId, storeData, globalApprovals = null, globalQuestions = null, navTarget = null, onConsumeNavTarget, onOpenInGraph, onOpenBoard, onOpenMerge, onOpenRules, onOpenOrchestrator, onMoveProject, onReloadAll, onSwitchSession, onSessionStateChange }) {
  const [conv, setConv] = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [draft, setDraftState] = React.useState(() => getComposerDraft(sessionId).text);
  const [attachments, setAttachmentsState] = React.useState(() => getComposerDraft(sessionId).attachments);
  const activeSessionRef = React.useRef(sessionId);
  activeSessionRef.current = sessionId;

  const setDraft = React.useCallback(updater => {
    setDraftState(prev => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      setComposerDraft(sessionId, { text: next });
      return next;
    });
  }, [sessionId]);

  const setAttachments = React.useCallback(updater => {
    setAttachmentsState(prev => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      setComposerDraft(sessionId, { attachments: next });
      return next;
    });
  }, [sessionId]);

  React.useEffect(() => {
    const saved = getComposerDraft(sessionId);
    setDraftState(saved.text);
    setAttachmentsState(saved.attachments);
  }, [sessionId]);
  const [dragActive, setDragActive] = React.useState(false);
  const [lightbox, setLightbox] = React.useState(null);
  const [mention, setMention] = React.useState(null); // { query, start, end }
  const [mentionFiles, setMentionFiles] = React.useState([]);
  const [mentionIdx, setMentionIdx] = React.useState(0);
  const [mentionLoading, setMentionLoading] = React.useState(false);
  const [slash, setSlash] = React.useState(null); // { query, start, end }
  const [slashIdx, setSlashIdx] = React.useState(0);
  const [hashMenu, setHashMenu] = React.useState(null); // { query, start, end }
  const [hashIdx, setHashIdx] = React.useState(0);
  const [directAgentId, setDirectAgentId] = React.useState('');
  const [pendingTpl, setPendingTpl] = React.useState(null); // { rule, vars, values, replaceRange }
  const [rulesPopoverOpen, setRulesPopoverOpen] = React.useState(false);
  const [rulesPopTab, setRulesPopTab] = React.useState('rules'); // 'rules' | 'prompts'
  const [ruleEditDraft, setRuleEditDraft] = React.useState(null); // { id?, kind, title, trigger, slashCommand, content }
  const [ruleSaving, setRuleSaving] = React.useState(false);
  const [sharedPopoverOpen, setSharedPopoverOpen] = React.useState(false);
  const [tokensPopoverOpen, setTokensPopoverOpen] = React.useState(false);
  const [catPopoverOpen, setCatPopoverOpen] = React.useState(false);
  const [catSwitching, setCatSwitching] = React.useState(false);
  const headerConvCwd = conv?.cwd || storeData?.store?.sessions?.[sessionId]?.project || '';
  const headerWsRepos = useWorkspaceRepos(headerConvCwd, storeData?.store);
  const [quotaPopoverOpen, setQuotaPopoverOpen] = React.useState(false);
  const [quotaTab, setQuotaTab] = React.useState('agy');
  const [quotaByEngine, setQuotaByEngine] = React.useState({});
  const [quotaLoading, setQuotaLoading] = React.useState(false);
  const [quotaError, setQuotaError] = React.useState('');
  const [diff, setDiff] = React.useState(null);
  const [diffLoading, setDiffLoading] = React.useState(false);
  const [diffOpen, setDiffOpen] = React.useState(false);
  const [outlineOpen, setOutlineOpen] = React.useState(false);
  const [activeTurnId, setActiveTurnId] = React.useState('');
  const [flashTurnId, setFlashTurnId] = React.useState('');
  const [flashDelegationId, setFlashDelegationId] = React.useState('');
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [searchIdx, setSearchIdx] = React.useState(0);
  const [editingTurn, setEditingTurn] = React.useState(null); // { turnId, prevTurnId, index, text }
  const [editRerunBusy, setEditRerunBusy] = React.useState(false);
  const [exportMenuOpen, setExportMenuOpen] = React.useState(false);
  const [exportNotice, setExportNotice] = React.useState(null); // { text, path }
  const [previewTabs, setPreviewTabs] = React.useState([]);
  const [activePreviewKey, setActivePreviewKey] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [renaming, setRenaming] = React.useState(false);
  const [titleInput, setTitleInput] = React.useState('');
  const [approvals, setApprovals] = React.useState([]);
  const [questions, setQuestions] = React.useState([]);
  const [delegations, setDelegations] = React.useState([]);
  const [acceptance, setAcceptance] = React.useState(null);
  const [acceptanceOpen, setAcceptanceOpen] = React.useState(false);
  const [queuedPrompts, setQueuedPrompts] = React.useState([]);
  const [forkingTurn, setForkingTurn] = React.useState(null);
  const [forkTarget, setForkTarget] = React.useState(null); // { turnId, snippet, turnIndex }
  const bottomRef = React.useRef(null);
  const messagesScrollRef = React.useRef(null);
  const initialScrollDoneRef = React.useRef(false);
  const stickToBottomRef = React.useRef(true);
  const userScrolledUpRef = React.useRef(false);
  const lastMsgCountRef = React.useRef(0);
  const lastApprovalCountRef = React.useRef(0);
  const lastQuestionCountRef = React.useRef(0);
  const approvalResyncKeyRef = React.useRef('');
  const searchInputRef = React.useRef(null);
  const exportMenuRef = React.useRef(null);
  const rulesMenuRef = React.useRef(null);
  const sharedMenuRef = React.useRef(null);
  const tokensMenuRef = React.useRef(null);
  const catMenuRef = React.useRef(null);
  const activeBackendSidRef = React.useRef(sessionId);
  activeBackendSidRef.current = conv?.activeBackend?.sessionId || sessionId;
  const quotaMenuRef = React.useRef(null);
  const textareaRef = React.useRef(null);
  const composerMaxLines = normalizeComposerMaxLines(storeData?.store?.settings?.composerMaxLines);

  const syncComposerHeight = React.useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const cs = window.getComputedStyle(el);
    const fontSize = parseFloat(cs.fontSize) || 14.5;
    let lineHeight = parseFloat(cs.lineHeight);
    if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
      lineHeight = fontSize * 1.6;
    }
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const borderY = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    const chrome = padY + borderY;
    const minHeight = Math.ceil(2 * lineHeight + chrome);
    const maxHeight = Math.ceil(composerMaxLines * lineHeight + chrome);

    el.style.minHeight = `${minHeight}px`;
    el.style.maxHeight = `${maxHeight}px`;
    el.style.height = 'auto';
    const rawHeight = el.scrollHeight;
    const nextHeight = Math.min(Math.max(rawHeight, minHeight), maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = rawHeight > maxHeight + 1 ? 'auto' : 'hidden';
  }, [composerMaxLines]);

  React.useLayoutEffect(() => {
    syncComposerHeight();
  }, [draft, composerMaxLines, sessionId, loading, syncComposerHeight]);

  React.useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let lastWidth = Math.round(el.getBoundingClientRect().width);
    const ro = new ResizeObserver(entries => {
      const nextWidth = Math.round(entries[0]?.contentRect?.width ?? 0);
      if (nextWidth > 0 && nextWidth !== lastWidth) {
        lastWidth = nextWidth;
        syncComposerHeight();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, sessionId, syncComposerHeight]);
  const fileInputRef = React.useRef(null);
  const prefTitleRef = React.useRef('');
  prefTitleRef.current = String(storeData?.store?.sessionPrefs?.[sessionId]?.title || '').trim();

  const loadDiff = React.useCallback(async targetCwd => {
    if (!targetCwd) return;
    setDiffLoading(true);
    try {
      const res = await bridge.get('/workspace/diff?cwd=' + encodeURIComponent(targetCwd));
      setDiff(res);
    } catch {
      // Ignore transient diff errors on unavailable cwd
    } finally {
      setDiffLoading(false);
    }
  }, []);

  const loadConversation = React.useCallback(async ({ silent = false } = {}) => {
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const data = await bridge.get('/conversation?id=' + encodeURIComponent(sessionId));
      if (activeSessionRef.current !== sessionId) return;
      setConv(applyPendingConfigToConv(sessionId, data));
      setTitleInput(data.title || '');
      setApprovals(data.pendingApprovals || []);
      setQuestions(data.pendingQuestions || []);
      setDelegations(data.delegations || []);
      setAcceptance(data.acceptance && Array.isArray(data.acceptance.items) && data.acceptance.items.length ? data.acceptance : null);
      setQueuedPrompts(data.queuedPrompts || []);
      if (data.cwd) void loadDiff(data.cwd);
    } catch (err) {
      if (activeSessionRef.current === sessionId) setError(err.message || '无法加载对话');
    } finally {
      if (activeSessionRef.current === sessionId) setLoading(false);
    }
  }, [sessionId, loadDiff]);

  React.useEffect(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setSearchIdx(0);
    setEditingTurn(null);
    setSlash(null);
    setHashMenu(null);
    setDirectAgentId('');
    setPendingTpl(null);
    setRulesPopoverOpen(false);
    setRuleEditDraft(null);
    setSharedPopoverOpen(false);
    setTokensPopoverOpen(false);
    setQuotaPopoverOpen(false);
    setExportMenuOpen(false);
    setExportNotice(null);
    setForkTarget(null);
    setActiveTurnId('');
    setFlashTurnId('');
    void loadConversation();
  }, [loadConversation]);

  // Keep sidebar session state strictly synchronized with live conversation state
  React.useEffect(() => {
    if (!conv?.state || !onSessionStateChange) return;
    onSessionStateChange(sessionId, conv.state);
  }, [sessionId, conv?.state, onSessionStateChange]);

  // Ctrl+F / Cmd+F opens in-chat search bar
  React.useEffect(() => {
    const onKeyDown = e => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }, 0);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Close export / active-rules / token-summary / quota popovers on outside click or Escape
  React.useEffect(() => {
    if (!exportMenuOpen && !rulesPopoverOpen && !sharedPopoverOpen && !tokensPopoverOpen && !quotaPopoverOpen && !catPopoverOpen) return undefined;
    const onPointerDown = e => {
      if (exportMenuOpen && exportMenuRef.current && !exportMenuRef.current.contains(e.target)) {
        setExportMenuOpen(false);
      }
      if (rulesPopoverOpen && rulesMenuRef.current && !rulesMenuRef.current.contains(e.target)) {
        setRulesPopoverOpen(false);
    setRuleEditDraft(null);
      }
      if (sharedPopoverOpen && sharedMenuRef.current && !sharedMenuRef.current.contains(e.target)) {
        setSharedPopoverOpen(false);
      }
      if (tokensPopoverOpen && tokensMenuRef.current && !tokensMenuRef.current.contains(e.target)) {
        setTokensPopoverOpen(false);
      }
      if (catPopoverOpen && catMenuRef.current && !catMenuRef.current.contains(e.target)) {
        setCatPopoverOpen(false);
      }
      if (quotaPopoverOpen && quotaMenuRef.current && !quotaMenuRef.current.contains(e.target)) {
        setQuotaPopoverOpen(false);
      }
    };
    const onKeyDown = e => {
      if (e.key === 'Escape') {
        setExportMenuOpen(false);
        setRulesPopoverOpen(false);
    setRuleEditDraft(null);
        setSharedPopoverOpen(false);
        setTokensPopoverOpen(false);
        setCatPopoverOpen(false);
        setQuotaPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [exportMenuOpen, rulesPopoverOpen, sharedPopoverOpen, tokensPopoverOpen, quotaPopoverOpen, catPopoverOpen]);

  // Auto-dismiss export toast after 5s
  React.useEffect(() => {
    if (!exportNotice) return undefined;
    const timer = setTimeout(() => setExportNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [exportNotice]);

  // Clear highlight flash after jumping from outline or delegation link
  React.useEffect(() => {
    if (!flashTurnId && !flashDelegationId) return undefined;
    const timer = setTimeout(() => { setFlashTurnId(''); setFlashDelegationId(''); }, 1600);
    return () => clearTimeout(timer);
  }, [flashTurnId, flashDelegationId]);

  // Debounced workspace file search for @file autocomplete
  React.useEffect(() => {
    if (!mention || !conv?.cwd) {
      setMentionFiles([]);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await bridge.get(`/workspace/files?cwd=${encodeURIComponent(conv.cwd)}&q=${encodeURIComponent(mention.query)}&limit=18`);
        if (!cancelled) {
          setMentionFiles(res.files || []);
          setMentionIdx(0);
        }
      } catch {
        if (!cancelled) setMentionFiles([]);
      } finally {
        if (!cancelled) setMentionLoading(false);
      }
    }, 90);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [mention?.query, conv?.cwd, Boolean(mention)]);

  const convCwdRef = React.useRef('');
  const loadConversationRef = React.useRef(loadConversation);
  const loadDiffRef = React.useRef(loadDiff);
  const onReloadAllRef = React.useRef(onReloadAll);
  convCwdRef.current = conv?.cwd || '';
  loadConversationRef.current = loadConversation;
  loadDiffRef.current = loadDiff;
  onReloadAllRef.current = onReloadAll;

  React.useEffect(() => {
    let pendingDeltas = [];
    let rafId = null;

    const flushDeltas = () => {
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        else clearTimeout(rafId);
        rafId = null;
      }
      if (!pendingDeltas.length) return;
      const batch = pendingDeltas;
      pendingDeltas = [];
      setConv(old => {
        if (!old) return old;
        const messages = [...(old.messages || [])];
        for (const ev of batch) {
          let idx = messages.findIndex(m => m.itemId === ev.itemId);
          if (idx < 0 && (ev.role || 'assistant') === 'assistant') {
            idx = messages.findIndex(m => m.turnId === ev.turnId && m.role === 'assistant');
          }
          if (idx < 0) {
            messages.push({
              seq: messages.length + 1,
              itemId: ev.itemId || `${ev.turnId}-${ev.role}`,
              turnId: ev.turnId,
              turnStatus: 'inProgress',
              role: ev.role || 'assistant',
              text: '',
              thinking: '',
              toolCalls: [],
              activities: [],
              time: new Date().toISOString(),
              canFork: false,
            });
            idx = messages.length - 1;
          }
          const prev = messages[idx];
          const target = { ...prev, itemId: ev.itemId || prev.itemId, placeholder: false, activities: [...(prev.activities || [])] };
          const at = ev.at || new Date().toISOString();
          if (ev.channel === 'thinking') {
            target.thinking = (target.thinking || '') + ev.text;
            if (ev.reasoningKind) target.reasoningKind = ev.reasoningKind;
            const lastAct = target.activities[target.activities.length - 1];
            if (lastAct && lastAct.kind === 'thought') {
              target.activities[target.activities.length - 1] = { ...lastAct, text: lastAct.text + ev.text, endedAt: at };
            } else {
              target.activities.push({ kind: 'thought', text: ev.text, startedAt: at, endedAt: at });
            }
          } else {
            const lastAct = target.activities[target.activities.length - 1];
            if ((ev.role || 'assistant') === 'assistant') {
              if (lastAct && lastAct.kind === 'text') {
                target.activities[target.activities.length - 1] = { ...lastAct, text: lastAct.text + ev.text, endedAt: at };
                target.text = (target.text || '') + ev.text;
              } else {
                const needsBreak = Boolean(target.text && lastAct && !target.text.endsWith('\n\n') && !ev.text.startsWith('\n'));
                target.text = (target.text || '') + (needsBreak ? `\n\n${ev.text}` : ev.text);
                target.activities.push({ kind: 'text', text: ev.text, startedAt: at, endedAt: at });
              }
            } else {
              target.text = (target.text || '') + ev.text;
            }
          }
          messages[idx] = target;
        }
        return { ...old, messages };
      });
    };

    const scheduleDeltaFlush = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(flushDeltas);
      } else {
        rafId = setTimeout(flushDeltas, 16);
      }
    };

    const unsub = subscribeEvents(event => {
      if (event.type === 'hello') {
        const curSid = activeBackendSidRef.current || sessionId;
        if (Array.isArray(event.pendingApprovals)) {
          setApprovals(event.pendingApprovals.filter(a => a.sessionId === sessionId || a.sessionId === curSid));
        }
        if (Array.isArray(event.pendingQuestions)) {
          setQuestions(event.pendingQuestions.filter(q => !q.sessionId || q.sessionId === sessionId || q.sessionId === curSid));
        }
        return;
      }
      if (event.type === 'ws.lagged') {
        flushDeltas();
        void loadConversationRef.current?.({ silent: true });
        return;
      }
      if (event.type === 'chat.relay' && event.sessionId === sessionId) {
        void loadConversationRef.current?.({ silent: true });
        void onReloadAllRef.current?.();
        return;
      }
      if (event.type === 'acceptance.updated' && event.sessionId === sessionId) {
        const nextAcc = event.acceptance;
        setAcceptance(nextAcc && Array.isArray(nextAcc.items) && nextAcc.items.length ? nextAcc : null);
        return;
      }
      if (event.type === 'delegation.updated' && event.delegation) {
        if (event.delegation.parentSessionId === sessionId) {
          setDelegations(old => {
            const idx = old.findIndex(d => d.id === event.delegation.id);
            if (idx >= 0) {
              const copy = [...old];
              copy[idx] = event.delegation;
              return copy;
            }
            return [...old, event.delegation];
          });
        }
        return;
      }
      const curActiveBackendSid = activeBackendSidRef.current || sessionId;
      if (event.sessionId && event.sessionId !== sessionId && event.sessionId !== curActiveBackendSid) return;

      if (event.type === 'session.status') {
        setConv(old => old ? { ...old, state: event.state } : old);
      } else if (event.type === 'chat.turn_start') {
        flushDeltas();
        setConv(old => {
          if (!old) return old;
          const exists = old.messages.some(m => m.itemId === event.userMessage?.itemId);
          const pendingPlaceholder = {
            seq: (old.messages?.length || 0) + 2,
            itemId: `${event.turnId}-pending`,
            turnId: event.turnId,
            turnStatus: 'inProgress',
            role: 'assistant',
            text: '',
            thinking: '',
            toolCalls: [],
            activities: [],
            time: new Date().toISOString(),
            canFork: false,
            placeholder: true,
          };
          return {
            ...old,
            state: 'running',
            turns: [...(old.turns || []), { id: event.turnId, status: 'inProgress' }],
            messages: exists ? old.messages : [...(old.messages || []), event.userMessage, pendingPlaceholder],
          };
        });
      } else if (event.type === 'chat.delta') {
        pendingDeltas.push(event);
        scheduleDeltaFlush();
      } else if (event.type === 'chat.tool_call') {
        flushDeltas();
        setConv(old => {
          if (!old) return old;
          const messages = [...(old.messages || [])];
          let idx = messages.findLastIndex(m => m.role === 'assistant' && m.turnId === event.turnId);
          if (idx < 0) {
            messages.push({
              seq: messages.length + 1,
              itemId: `${event.turnId}-assistant-tools`,
              turnId: event.turnId,
              turnStatus: 'inProgress',
              role: 'assistant',
              text: '',
              thinking: '',
              toolCalls: [],
              activities: [],
              time: new Date().toISOString(),
              canFork: false,
            });
            idx = messages.length - 1;
          }
          const prev = messages[idx];
          const target = {
            ...prev,
            placeholder: false,
            toolCalls: [...(prev.toolCalls || [])],
            activities: [...(prev.activities || [])],
          };
          const tcIdx = target.toolCalls.findIndex(tc => tc.callId === event.toolCall.callId);
          if (tcIdx >= 0) {
            target.toolCalls[tcIdx] = event.toolCall;
            if (event.toolCall.endedAt) {
              const actIdx = target.activities.findIndex(a => a.kind === 'tool' && a.callId === event.toolCall.callId);
              if (actIdx >= 0) target.activities[actIdx] = { ...target.activities[actIdx], endedAt: event.toolCall.endedAt };
            }
          } else {
            target.toolCalls.push(event.toolCall);
            target.activities.push({
              kind: 'tool',
              callId: event.toolCall.callId,
              startedAt: event.toolCall.startedAt || new Date().toISOString(),
              ...(event.toolCall.endedAt ? { endedAt: event.toolCall.endedAt } : {}),
            });
          }
          messages[idx] = target;
          return { ...old, messages };
        });
      } else if (event.type === 'chat.approval_request' && event.approval?.sessionId === sessionId) {
        setApprovals(old => [...old.filter(a => a.requestId !== event.approval.requestId), event.approval]);
        setConv(old => old ? { ...old, state: 'waiting_approval' } : old);
      } else if (event.type === 'chat.approval_resolved') {
        setApprovals(old => {
          const next = old.filter(a => a.requestId !== event.requestId);
          if (next.length === 0) {
            setConv(c => (c && c.state === 'waiting_approval' ? { ...c, state: 'running' } : c));
          }
          return next;
        });
      } else if (event.type === 'chat.question_request' && event.question && (!event.question.sessionId || event.question.sessionId === sessionId)) {
        setQuestions(old => [...old.filter(q => q.requestId !== event.question.requestId), event.question]);
        setConv(old => old ? { ...old, state: 'waiting_input' } : old);
      } else if (event.type === 'chat.question_resolved') {
        setQuestions(old => {
          const next = old.filter(q => q.requestId !== event.requestId);
          if (next.length === 0) {
            setConv(c => (c && c.state === 'waiting_input' ? { ...c, state: 'running' } : c));
          }
          return next;
        });
      } else if (event.type === 'chat.turn_end') {
        flushDeltas();
        setConv(old => {
          if (!old) return old;
          const turns = (old.turns || []).map(t => t.id === event.turnId ? {
            ...t,
            status: event.status,
            usage: event.usage || t.usage,
            model: event.model || t.model,
          } : t);
          const messages = (old.messages || [])
            .filter(m => !(m.turnId === event.turnId && m.placeholder))
            .map(m => m.turnId === event.turnId ? {
              ...m,
              turnStatus: event.status,
              canFork: true,
              ...(m.role === 'assistant' && event.usage ? { usage: event.usage } : {}),
              ...(m.role === 'assistant' && event.model ? { model: event.model } : {}),
            } : m);
          return { ...old, state: event.status === 'failed' ? 'error' : 'idle', turns, messages };
        });
        if (event.error) setError(event.error);
        void loadConversationRef.current?.({ silent: true });
        if (convCwdRef.current) void loadDiffRef.current?.(convCwdRef.current);
        onReloadAllRef.current?.();
      } else if (event.type === 'chat.queue_updated') {
        setQueuedPrompts(event.queuedPrompts || []);
      } else if (event.type === 'chat.steer_injected' && event.userMessage) {
        setConv(old => {
          if (!old) return old;
          const exists = (old.messages || []).some(m => m.itemId === event.userMessage.itemId);
          if (exists) return old;
          return { ...old, messages: [...(old.messages || []), event.userMessage] };
        });
      } else if (event.type === 'chat.meta') {
        flushDeltas();
        const curActiveSid = activeBackendSidRef.current || sessionId;
        const isActiveSlotMeta = !event.sessionId || event.sessionId === curActiveSid;
        setConv(old => {
          if (!old) return old;
          const prefTitle = prefTitleRef.current;
          const nextTitle = event.title && (!prefTitle || event.titleExplicit) ? event.title : old.title;
          if (!isActiveSlotMeta) {
            return { ...old, title: nextTitle };
          }
          const next = {
            ...old,
            title: nextTitle,
            cwd: event.cwd || old.cwd,
            models: event.models || old.models,
            modes: event.modes || old.modes,
            configOptions: event.configOptions || old.configOptions,
            contextWindow: event.contextWindow || old.contextWindow,
          };
          return applyPendingConfigToConv(sessionId, next);
        });
      }
    });
    return () => {
      flushDeltas();
      unsub();
    };
  }, [sessionId]);

  React.useEffect(() => {
    const listed = (storeData?.sessions || []).find(s => s.id === sessionId);
    const prefTitle = String(storeData?.store?.sessionPrefs?.[sessionId]?.title || '').trim();
    const desiredTitle = prefTitle || (listed?.title && listed.title !== '未命名对话' ? listed.title : '');
    if (desiredTitle && !renaming) {
      setConv(old => old && old.title !== desiredTitle ? { ...old, title: desiredTitle } : old);
    }
  }, [storeData, sessionId, renaming]);

  // Keep ChatPane approvals/questions reconciled with shell-level global state
  React.useEffect(() => {
    if (!Array.isArray(globalApprovals)) return;
    const mine = globalApprovals.filter(a => a.sessionId === sessionId);
    if (!mine.length) return;
    setApprovals(old => {
      const seen = new Set(old.map(a => a.requestId));
      const missing = mine.filter(a => !seen.has(a.requestId));
      return missing.length ? [...old, ...missing] : old;
    });
  }, [globalApprovals, sessionId]);

  React.useEffect(() => {
    if (!Array.isArray(globalQuestions)) return;
    const mine = globalQuestions.filter(q => q.sessionId === sessionId);
    if (!mine.length) return;
    setQuestions(old => {
      const seen = new Set(old.map(q => q.requestId));
      const missing = mine.filter(q => !seen.has(q.requestId));
      return missing.length ? [...old, ...missing] : old;
    });
  }, [globalQuestions, sessionId]);

  // If backend marks this session waiting_approval but local approvals are empty, resync once
  React.useEffect(() => {
    if (conv?.state !== 'waiting_approval' || approvals.length > 0 || loading) {
      approvalResyncKeyRef.current = '';
      return;
    }
    const key = `${sessionId}:waiting_approval`;
    if (approvalResyncKeyRef.current === key) return;
    approvalResyncKeyRef.current = key;
    void loadConversation({ silent: true });
    void onReloadAll?.();
  }, [conv?.state, approvals.length, loading, sessionId, loadConversation, onReloadAll]);

  const scrollMessagesToBottom = React.useCallback((behavior = 'auto') => {
    const el = messagesScrollRef.current;
    if (!el) return;
    if (behavior === 'smooth' && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  React.useEffect(() => {
    initialScrollDoneRef.current = false;
    stickToBottomRef.current = true;
    userScrolledUpRef.current = false;
    lastMsgCountRef.current = 0;
    lastApprovalCountRef.current = 0;
    lastQuestionCountRef.current = 0;
  }, [sessionId]);

  React.useEffect(() => {
    if (loading || !conv) return undefined;
    const msgCount = conv.messages?.length || 0;
    const apprCount = approvals.length;
    const qCount = questions.length;
    const hasSpecificNav = Boolean(navTarget?.focusTurnId || navTarget?.focusDelegationId);

    // 1. First load of a session: jump straight to the latest content unless targeting a specific turn/delegation
    if (!initialScrollDoneRef.current) {
      initialScrollDoneRef.current = true;
      lastMsgCountRef.current = msgCount;
      lastApprovalCountRef.current = apprCount;
      lastQuestionCountRef.current = qCount;
      if (hasSpecificNav) return undefined;
      scrollMessagesToBottom('auto');
      const raf = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => { if (!userScrolledUpRef.current) scrollMessagesToBottom('auto'); })
        : null;
      const t1 = setTimeout(() => { if (!userScrolledUpRef.current) scrollMessagesToBottom('auto'); }, 80);
      const t2 = setTimeout(() => { if (!userScrolledUpRef.current) scrollMessagesToBottom('auto'); }, 220);
      return () => {
        if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
        clearTimeout(t1);
        clearTimeout(t2);
      };
    }

    // 2. Subsequent updates: only follow to bottom when already near bottom
    const grew = msgCount > lastMsgCountRef.current || apprCount > lastApprovalCountRef.current || qCount > lastQuestionCountRef.current;
    lastMsgCountRef.current = msgCount;
    lastApprovalCountRef.current = apprCount;
    lastQuestionCountRef.current = qCount;
    if (grew && stickToBottomRef.current && !hasSpecificNav) {
      scrollMessagesToBottom('smooth');
    }
    return undefined;
  }, [loading, conv, conv?.messages?.length, approvals.length, questions.length, navTarget?.focusTurnId, navTarget?.focusDelegationId, scrollMessagesToBottom]);

  const busy = conv?.state === 'running' || conv?.state === 'waiting_approval' || conv?.state === 'waiting_input';
  const binding = storeData?.store?.sessions?.[sessionId];

  const addImageFiles = async fileList => {
    const incoming = [...(fileList || [])].filter(f => f && /^image\/(png|jpeg|jpg|webp|gif)$/i.test(f.type || ''));
    if (!incoming.length) return;
    setError('');
    const added = [];
    for (const file of incoming) {
      if (file.size > 5 * 1024 * 1024) {
        setError(`图片「${file.name}」超过 5MB 限制`);
        continue;
      }
      try {
        const dataUrl = await readImageFileAsDataUrl(file);
        added.push({
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'image',
          name: file.name || '粘贴截图.png',
          mimeType: file.type === 'image/jpg' ? 'image/jpeg' : (file.type || 'image/png'),
          data: dataUrl,
          previewUrl: dataUrl,
        });
      } catch (err) {
        setError(err.message);
      }
    }
    if (added.length) {
      setAttachments(old => {
        const existingImages = old.filter(a => a.kind === 'image').length;
        const room = Math.max(0, 4 - existingImages);
        if (room < added.length) setError('单条消息最多附带 4 张图片');
        return [...old, ...added.slice(0, room)];
      });
    }
  };

  const attachWorkspaceFile = file => {
    setAttachments(old => {
      if (old.some(a => a.kind === 'file' && a.path === file.path)) return old;
      return [...old, { id: `file-${file.path}`, kind: 'file', path: file.path, name: file.name }];
    });
    if (mention) {
      const next = draft.slice(0, mention.start) + draft.slice(mention.end);
      setDraft(next);
      setMention(null);
      setTimeout(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(mention.start, mention.start);
        }
      }, 0);
    }
  };

  const promptTemplates = React.useMemo(() => (
    Object.values(storeData?.store?.rules || {})
      .filter(r => r && r.kind === 'prompt')
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || String(a.slashCommand || a.title).localeCompare(String(b.slashCommand || b.title), 'zh-CN'))
  ), [storeData?.store?.rules]);

  const matchedSlashPrompts = React.useMemo(() => {
    if (!slash) return [];
    const q = slash.query.trim().toLowerCase();
    if (!q) return promptTemplates.slice(0, 12);
    return promptTemplates.filter(p => (
      `${p.slashCommand || ''} ${p.title || ''} ${p.description || ''} ${(p.tags || []).join(' ')}`.toLowerCase().includes(q)
    )).slice(0, 12);
  }, [slash, promptTemplates]);

  const availableHashAgents = React.useMemo(() => (
    Object.values(storeData?.store?.agents || {})
      .filter(a => a && a.id)
      .sort((a, b) => (
        (a.capability === 'write' ? 0 : 1) - (b.capability === 'write' ? 0 : 1)
        || String(a.name || a.id).localeCompare(String(b.name || b.id), 'zh-CN')
      ))
  ), [storeData?.store?.agents]);

  const matchedHashAgents = React.useMemo(() => {
    if (!hashMenu) return [];
    const q = hashMenu.query.trim().toLowerCase();
    if (!q) return availableHashAgents.slice(0, 12);
    return availableHashAgents.filter(a => (
      `${a.name || ''} ${a.id || ''} ${a.role || ''} ${a.engine || ''} ${a.model || ''}`.toLowerCase().includes(q)
    )).slice(0, 12);
  }, [hashMenu, availableHashAgents]);

  const selectedDirectAgent = directAgentId ? (storeData?.store?.agents?.[directAgentId] || null) : null;

  const selectHashAgent = agent => {
    if (!agent?.id) return;
    setDirectAgentId(agent.id);
    if (hashMenu) {
      const next = draft.slice(0, hashMenu.start) + draft.slice(hashMenu.end);
      setDraft(next);
      setHashMenu(null);
      setTimeout(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(hashMenu.start, hashMenu.start);
        }
      }, 0);
    } else {
      setHashMenu(null);
      textareaRef.current?.focus();
    }
  };

  // Auto-focus composer when opening a freshly created empty conversation
  const autoFocusedEmptyRef = React.useRef(false);
  React.useEffect(() => {
    autoFocusedEmptyRef.current = false;
  }, [sessionId]);
  React.useEffect(() => {
    if (loading || autoFocusedEmptyRef.current || !conv) return;
    const isEmpty = !(conv.turns?.length) && !(conv.messages?.length);
    if (isEmpty) {
      autoFocusedEmptyRef.current = true;
      setTimeout(() => textareaRef.current?.focus(), 0);
    }
  }, [loading, conv]);

  const activeRulesInfo = React.useMemo(() => {
    const projectPath = binding?.project || conv?.cwd || '';
    const live = projectPath ? resolveClientProjectRules(storeData?.store, projectPath) : null;
    const sessionOverrides = binding?.appliedRules || conv?.activeRules?.sessionOverrides || null;
    const list = sessionOverrides?.length
      ? sessionOverrides.map(o => ({ ...(storeData?.store?.rules?.[o.id] || {}), ...o }))
      : (live?.rules || conv?.activeRules?.rules || []);
    return {
      rules: list,
      syncMode: live?.syncMode || conv?.activeRules?.syncMode || 'local',
      project: projectPath,
    };
  }, [binding?.project, binding?.appliedRules, conv?.cwd, conv?.activeRules, storeData?.store]);

  const insertExpandedPrompt = (textToInsert, range) => {
    const start = range?.start ?? draft.length;
    const end = range?.end ?? draft.length;
    const next = draft.slice(0, start) + textToInsert + draft.slice(end);
    const caret = start + textToInsert.length;
    setDraft(next);
    setSlash(null);
    setPendingTpl(null);
    setTimeout(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(caret, caret);
      }
    }, 0);
  };

  const applySlashPrompt = rule => {
    if (!rule) return;
    const range = slash ? { start: slash.start, end: slash.end } : { start: draft.length, end: draft.length };
    const vars = extractTemplateVariables(rule.content);
    setSlash(null);
    if (vars.length) {
      const initVals = {};
      for (const v of vars) initVals[v] = '';
      setPendingTpl({ rule, vars, values: initVals, range });
      return;
    }
    insertExpandedPrompt(rule.content, range);
  };

  const handleDraftChange = e => {
    const next = e.target.value;
    setDraft(next);
    const pos = e.target.selectionStart ?? next.length;
    const atHit = detectAtQuery(next, pos);
    setMention(atHit);
    if (atHit) {
      setSlash(null);
      setHashMenu(null);
      return;
    }
    const slashHit = detectSlashQuery(next, pos);
    setSlash(slashHit);
    if (slashHit) {
      setSlashIdx(0);
      setHashMenu(null);
      return;
    }
    const hashHit = availableHashAgents.length ? detectHashQuery(next, pos) : null;
    setHashMenu(hashHit);
    if (hashHit) setHashIdx(0);
  };

  const triggerMentionButton = () => {
    const el = textareaRef.current;
    if (!el) return;
    const pos = el.selectionStart ?? draft.length;
    const needsSpace = pos > 0 && !/\s/.test(draft[pos - 1]);
    const insert = needsSpace ? ' @' : '@';
    const next = draft.slice(0, pos) + insert + draft.slice(pos);
    const newPos = pos + insert.length;
    setDraft(next);
    setSlash(null);
    setHashMenu(null);
    setMention({ query: '', start: newPos - 1, end: newPos });
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(newPos, newPos);
    }, 0);
  };

  const triggerSlashButton = () => {
    const el = textareaRef.current;
    if (!el) return;
    const pos = el.selectionStart ?? draft.length;
    const needsSpace = pos > 0 && !/\s/.test(draft[pos - 1]);
    const insert = needsSpace ? ' /' : '/';
    const next = draft.slice(0, pos) + insert + draft.slice(pos);
    const newPos = pos + insert.length;
    setDraft(next);
    setMention(null);
    setHashMenu(null);
    setSlash({ query: '', start: newPos - 1, end: newPos });
    setSlashIdx(0);
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(newPos, newPos);
    }, 0);
  };

  const triggerHashButton = () => {
    const el = textareaRef.current;
    if (!el || !availableHashAgents.length) return;
    const pos = el.selectionStart ?? draft.length;
    const needsSpace = pos > 0 && !/\s/.test(draft[pos - 1]);
    const insert = needsSpace ? ' #' : '#';
    const next = draft.slice(0, pos) + insert + draft.slice(pos);
    const newPos = pos + insert.length;
    setDraft(next);
    setMention(null);
    setSlash(null);
    setHashMenu({ query: '', start: newPos - 1, end: newPos });
    setHashIdx(0);
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(newPos, newPos);
    }, 0);
  };

  const handleSend = async (steerMode = 'queue') => {
    const text = draft.trim();
    if ((!text && !attachments.length) || sending) return;
    const sendSessionId = sessionId;
    const prevDraft = draft;
    const prevAtts = attachments;
    const prevDirectAgentId = directAgentId;
    const borrowedName = selectedDirectAgent?.name || '';
    setSending(true);
    setError('');
    setMention(null);
    setSlash(null);
    setHashMenu(null);
    userScrolledUpRef.current = false;
    stickToBottomRef.current = true;
    setTimeout(() => scrollMessagesToBottom('auto'), 0);
    try {
      clearComposerDraft(sendSessionId);
      setDraftState('');
      setAttachmentsState([]);
      setDirectAgentId('');
      const res = await bridge.post('/chat/send', {
        sessionId: sendSessionId,
        prompt: text,
        steerMode: busy ? steerMode : 'queue',
        ...(prevDirectAgentId ? { directAgentId: prevDirectAgentId } : {}),
        attachments: prevAtts.map(a => a.kind === 'image'
          ? { kind: 'image', name: a.name, mimeType: a.mimeType, data: a.data }
          : { kind: 'file', path: a.path, name: a.name }),
      });
      if (activeSessionRef.current === sendSessionId) {
        if (Array.isArray(res?.queuedPrompts)) {
          setQueuedPrompts(res.queuedPrompts);
        }
        if (res?.directBorrow) {
          setExportNotice({
            text: `已临时借用「${borrowedName || '专精'}」执行本轮，完成后自动汇总回主脑`,
            path: '',
          });
          void loadConversation({ silent: true });
        }
      }
    } catch (err) {
      setComposerDraft(sendSessionId, { text: prevDraft, attachments: prevAtts });
      if (activeSessionRef.current === sendSessionId) {
        setDraftState(prevDraft);
        setAttachmentsState(prevAtts);
        setDirectAgentId(prevDirectAgentId);
        setError(err.message || '发送失败');
      }
    } finally {
      if (activeSessionRef.current === sendSessionId) setSending(false);
    }
  };

  const handleCancelQueued = async queueId => {
    try {
      const res = await bridge.post('/chat/queue/cancel', { sessionId, queueId });
      if (Array.isArray(res?.queuedPrompts)) setQueuedPrompts(res.queuedPrompts);
    } catch (err) {
      setError(err.message || '撤回插话失败');
    }
  };

  const handlePromoteQueued = async queueId => {
    try {
      const res = await bridge.post('/chat/queue/interrupt', { sessionId, queueId });
      if (Array.isArray(res?.queuedPrompts)) {
        setQueuedPrompts(res.queuedPrompts);
      } else {
        setQueuedPrompts(old => old.filter(q => q.queueId !== queueId));
      }
    } catch (err) {
      setError(err.message || '打断改发失败');
    }
  };

  const handleInterrupt = async () => {
    try { await bridge.post('/chat/interrupt', { sessionId }); }
    catch (err) { setError(err.message); }
  };

  const handleOpenFile = React.useCallback(info => {
    if (!info?.path) return;
    const key = String(info.path).replace(/\\/g, '/').toLowerCase();
    const parts = String(info.path).replace(/\\/g, '/').split('/').filter(Boolean);
    const name = info.name || parts[parts.length - 1] || info.path;
    const extMatch = /\.([a-z0-9]+)$/i.exec(name);
    const tab = {
      key,
      path: info.path,
      name,
      ext: info.ext ?? (info.isDir ? '' : (extMatch ? extMatch[1].toLowerCase() : '')),
      isDir: Boolean(info.isDir),
      lineStart: info.lineStart || null,
      lineEnd: info.lineEnd || null,
    };
    setDiffOpen(false);
    setOutlineOpen(false);
    setPreviewTabs(old => {
      const idx = old.findIndex(t => t.key === key);
      if (idx >= 0) {
        const copy = [...old];
        copy[idx] = { ...copy[idx], lineStart: tab.lineStart, lineEnd: tab.lineEnd };
        return copy;
      }
      return [...old, tab];
    });
    setActivePreviewKey(key);
  }, []);

  const handleClosePreviewTab = key => {
    setPreviewTabs(old => {
      const next = old.filter(t => t.key !== key);
      if (activePreviewKey === key) setActivePreviewKey(next[next.length - 1]?.key || '');
      return next;
    });
  };

  const handleApprove = async (requestId, optionId, cancelled = false) => {
    setError('');
    try { await bridge.post('/chat/approve', { requestId, optionId, cancelled }); }
    catch (err) { setError(err.message); }
  };

  const handleAnswerQuestion = async (requestId, answers, cancelled = false, declined = false) => {
    setError('');
    try { await bridge.post('/chat/answer', { requestId, answers, cancelled, declined }); }
    catch (err) { setError(err.message); }
  };

  const handleRename = async () => {
    const clean = titleInput.trim();
    if (!clean) return;
    try {
      const res = await bridge.post('/session/rename', { sessionId, title: clean });
      setConv(old => old ? { ...old, title: res.title } : old);
      setRenaming(false);
      onReloadAll?.();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleConfigChange = async (configId, value) => {
    const targetSessionId = sessionId;
    setPendingConfigOverride(targetSessionId, configId, value);
    setConv(old => {
      if (!old) return old;
      const patched = applyConfigOptionPatch(old, configId, value);
      return {
        ...old,
        models: patched.models ?? old.models,
        modes: patched.modes ?? old.modes,
        configOptions: patched.configOptions ?? old.configOptions,
      };
    });
    try {
      const res = await bridge.post('/chat/model', { sessionId: targetSessionId, configId, value });
      clearPendingConfigOverride(targetSessionId, configId, value);
      if (activeSessionRef.current === targetSessionId) {
        setConv(old => {
          if (!old) return old;
          const next = {
            ...old,
            models: res.models || old.models,
            modes: res.modes || old.modes,
            configOptions: res.configOptions || old.configOptions,
          };
          return applyPendingConfigToConv(targetSessionId, next);
        });
      }
    } catch (err) {
      clearPendingConfigOverride(targetSessionId, configId, value);
      if (activeSessionRef.current === targetSessionId) {
        setError(err.message);
        void loadConversation({ silent: true });
      }
    }
  };

  const handleOpenForkModal = (turnId, snippet = '', turnIndex = 0) => {
    if (forkingTurn) return;
    setForkTarget({
      turnId,
      snippet: String(snippet || '').replace(/\s+/g, ' ').trim().slice(0, 140),
      turnIndex,
    });
  };

  const handleConfirmFork = async ({ name, inheritOrchestrator }) => {
    if (!forkTarget || forkingTurn) return;
    const { turnId } = forkTarget;
    setForkingTurn(turnId);
    setError('');
    try {
      const res = await bridge.post('/session/fork', {
        parentId: sessionId,
        turnId,
        project: binding?.project || conv?.cwd || '',
        versions: binding?.versions || [],
        name,
        ...(typeof inheritOrchestrator === 'boolean' ? { inheritOrchestrator } : {}),
      });
      setForkTarget(null);
      await onReloadAll?.();
      if (res.childId) onSwitchSession?.(res.childId);
    } finally {
      setForkingTurn(null);
    }
  };

  const handleEditRerunSubmit = async () => {
    if (!editingTurn || editRerunBusy) return;
    const edited = editingTurn.text.trim();
    if (!edited) return;
    setEditRerunBusy(true);
    setError('');
    try {
      let res;
      if (!editingTurn.prevTurnId) {
        res = await bridge.post('/session/create', {
          project: binding?.project || conv?.cwd || '',
          versions: binding?.versions || [],
          name: edited.slice(0, 48),
          prompt: edited,
        });
      } else {
        res = await bridge.post('/session/fork', {
          parentId: sessionId,
          turnId: editingTurn.prevTurnId,
          project: binding?.project || conv?.cwd || '',
          versions: binding?.versions || [],
          name: `${conv?.title || '会话'} · 重问`,
          goal: edited,
        });
      }
      setEditingTurn(null);
      await onReloadAll?.();
      const targetId = res?.childId || res?.sessionId;
      if (targetId) onSwitchSession?.(targetId);
    } catch (err) {
      setError(err.message || '编辑重问失败');
    } finally {
      setEditRerunBusy(false);
    }
  };

  const handleExportMarkdown = async mode => {
    setExportMenuOpen(false);
    if (!conv) return;
    const includeThinking = mode === 'full';
    const md = formatConversationMarkdown(conv, { binding, includeThinking });
    if (mode === 'copy') {
      try {
        await navigator.clipboard.writeText(md);
        setExportNotice({ text: '已复制全文 Markdown 到剪贴板', path: '' });
      } catch {
        setError('剪贴板写入失败，请尝试导出 .md 文件');
      }
      return;
    }
    const filename = sanitizeExportFilename(conv.title || '对话记录');
    try {
      if (window.workbenchDesktop?.saveMarkdownFile) {
        const res = await window.workbenchDesktop.saveMarkdownFile(filename, md);
        if (res && !res.canceled && res.ok) {
          setExportNotice({ text: `已导出至 ${res.path}`, path: res.path });
        }
        return;
      }
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportNotice({ text: `已下载 ${filename}`, path: '' });
    } catch (err) {
      setError(err.message || '导出 Markdown 失败');
    }
  };

  const displayMessages = React.useMemo(() => mergeTurnMessages(conv?.messages), [conv?.messages]);
  const DEFAULT_MSG_WINDOW = 200;
  const [msgWindow, setMsgWindow] = React.useState(DEFAULT_MSG_WINDOW);
  React.useEffect(() => { setMsgWindow(DEFAULT_MSG_WINDOW); }, [sessionId]);

  const turnEntries = React.useMemo(() => {
    const list = [];
    const byTurn = new Map();
    for (let i = 0; i < displayMessages.length; i += 1) {
      const msg = displayMessages[i];
      const tid = msg.turnId || `turn-${i}`;
      let entry = byTurn.get(tid);
      if (!entry) {
        entry = {
          index: list.length + 1,
          turnId: tid,
          prevTurnId: list.length ? list[list.length - 1].turnId : null,
          userMsg: null,
          assistantMsg: null,
          promptText: '',
          time: msg.time || null,
          toolCount: 0,
          attachmentCount: 0,
          status: msg.turnStatus || 'completed',
          canFork: false,
        };
        byTurn.set(tid, entry);
        list.push(entry);
      }
      if (msg.role === 'user') {
        entry.userMsg = msg;
        entry.promptText = msg.text || '';
        entry.attachmentCount = (msg.attachments || []).length;
        if (msg.time) entry.time = msg.time;
      } else {
        entry.assistantMsg = msg;
        entry.toolCount += (msg.toolCalls || []).length;
        entry.status = msg.turnStatus || entry.status;
        if (msg.canFork) entry.canFork = true;
      }
    }
    return list;
  }, [displayMessages]);

  // Map each delegation inline to the exact assistant turn where it was invoked
  const delegationsPlacement = React.useMemo(() => {
    const byMsgKey = new Map();
    const countByTurn = new Map();
    const unmatched = [];
    if (!delegations.length) return { byMsgKey, countByTurn, unmatched };

    // Build ordered turn slots (each turn points to its primary/last assistant message)
    const slots = [];
    const slotByTurnId = new Map();
    displayMessages.forEach((msg, index) => {
      const msgKey = String(msg.itemId || `${msg.turnId || 'm'}-${msg.role}-${index}`);
      const tId = msg.turnId || `idx-${index}`;
      let slot = slotByTurnId.get(tId);
      if (!slot) {
        slot = {
          turnId: tId,
          startMs: msg.time ? Date.parse(msg.time) || 0 : 0,
          endMs: msg.time ? Date.parse(msg.time) || 0 : 0,
          assistantKey: null,
          inProgress: false,
          toolBlob: '',
        };
        slotByTurnId.set(tId, slot);
        slots.push(slot);
      }
      const ts = msg.time ? Date.parse(msg.time) || 0 : 0;
      if (ts && (!slot.startMs || ts < slot.startMs)) slot.startMs = ts;
      if (ts && ts > slot.endMs) slot.endMs = ts;
      if (msg.role === 'assistant') {
        slot.assistantKey = msgKey;
        if (msg.turnStatus === 'inProgress') slot.inProgress = true;
        if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
          const snippet = msg.toolCalls
            .map(tc => `${tc.name || ''} ${tc.title || ''} ${typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input || '')} ${tc.output || ''}`)
            .join('\n');
          slot.toolBlob += `\n${snippet}`;
        }
      }
    });

    const assistantSlots = slots.filter(s => s.assistantKey);
    const assignToSlot = (slot, d) => {
      const list = byMsgKey.get(slot.assistantKey) || [];
      list.push(d);
      byMsgKey.set(slot.assistantKey, list);
      countByTurn.set(slot.turnId, (countByTurn.get(slot.turnId) || 0) + 1);
    };

    const sortedDels = [...delegations].sort((a, b) => Date.parse(a.startedAt || 0) - Date.parse(b.startedAt || 0));
    for (const d of sortedDels) {
      let target = null;
      // 1. Exact parentTurnId match
      if (d.parentTurnId) {
        const direct = slotByTurnId.get(d.parentTurnId);
        if (direct?.assistantKey) target = direct;
      }
      // 2. Tool call match (works across app restarts when transcript turnIds regenerate)
      if (!target && assistantSlots.length) {
        const briefProbe = String(d.brief || '').trim().slice(0, 28);
        target = assistantSlots.find(s => (
          s.toolBlob && (
            (d.id && s.toolBlob.includes(d.id))
            || (briefProbe.length >= 8 && s.toolBlob.includes(briefProbe))
            || (d.agentId && s.toolBlob.includes(d.agentId) && s.toolBlob.includes('delegate_task'))
          )
        )) || null;
      }
      // 3. Timestamp window match
      if (!target && assistantSlots.length && d.startedAt) {
        const startedMs = Date.parse(d.startedAt) || 0;
        if (startedMs > 0) {
          for (let i = 0; i < assistantSlots.length; i++) {
            const cur = assistantSlots[i];
            const next = assistantSlots[i + 1];
            const curStart = cur.startMs || 0;
            const nextStart = next?.startMs || Infinity;
            if (curStart > 0 && startedMs >= curStart - 8000 && startedMs < nextStart - 2000) {
              target = cur;
              break;
            }
          }
        }
      }
      // 4. Fallback: active in-progress turn or latest assistant turn
      if (!target && assistantSlots.length) {
        target = assistantSlots.find(s => s.inProgress) || assistantSlots[assistantSlots.length - 1];
      }
      if (target) assignToSlot(target, d);
      else unmatched.push(d);
    }
    return { byMsgKey, countByTurn, unmatched };
  }, [delegations, displayMessages]);

  const turnEntriesWithDel = React.useMemo(() => (
    turnEntries.map(t => ({ ...t, delegationCount: delegationsPlacement.countByTurn.get(t.turnId) || 0 }))
  ), [turnEntries, delegationsPlacement.countByTurn]);

  const turnById = React.useMemo(() => new Map(turnEntriesWithDel.map(t => [t.turnId, t])), [turnEntriesWithDel]);

  const convTokenSummary = React.useMemo(
    () => aggregateConversationTokens({ messages: displayMessages, delegations, conv }),
    [displayMessages, delegations, conv]
  );

  const hubEngine = conv?.engine || conv?.provider || (sessionId.startsWith('openai:') ? 'openai' : sessionId.startsWith('codex:') ? 'codex' : 'agy');
  const activeHubModel = resolveHubModelLabel(conv);
  const hasOpenAiProviders = React.useMemo(
    () => Object.keys(storeData?.store?.providers || {}).length > 0,
    [storeData?.store?.providers]
  );

  React.useEffect(() => {
    setQuotaTab(hubEngine === 'codex' ? 'codex' : hubEngine === 'openai' ? 'openai' : 'agy');
    setQuotaError('');
  }, [sessionId, hubEngine]);

  const lastAssistantUsage = React.useMemo(() => {
    const last = [...displayMessages].reverse().find(m => m.role === 'assistant' && m.usage);
    return normalizeUsage(last?.usage);
  }, [displayMessages]);
  const ctxMetrics = React.useMemo(() => computeContextMetrics(conv?.contextWindow, {
    engine: hubEngine,
    model: activeHubModel,
    // Codex turn.completed.usage is cumulative across all tool steps, never single-request window occupancy.
    fallbackUsed: (conv?.contextWindow?.used || hubEngine === 'codex') ? 0 : (lastAssistantUsage?.totalTokens || 0),
  }), [conv?.contextWindow, hubEngine, activeHubModel, lastAssistantUsage]);

  const fetchQuota = React.useCallback(async (targetEngine = quotaTab, force = false) => {
    const eng = targetEngine === 'codex' ? 'codex' : targetEngine === 'openai' ? 'openai' : 'agy';
    setQuotaLoading(true);
    setQuotaError('');
    try {
      const qs = new URLSearchParams({
        engine: eng,
        ...(eng === 'openai' && conv?.providerId ? { providerId: conv.providerId } : {}),
        ...(force ? { force: '1' } : {}),
      });
      const res = await bridge.get(`/quota?${qs.toString()}`);
      setQuotaByEngine(old => ({ ...old, [eng]: res }));
    } catch (err) {
      setQuotaError(err.message || '查询额度失败');
    } finally {
      setQuotaLoading(false);
    }
  }, [quotaTab, conv?.providerId]);

  const activeQuotaData = quotaByEngine[quotaTab] || null;
  const ownQuotaData = quotaByEngine[hubEngine] || null;

  const quotaBtnSummary = React.useMemo(() => {
    if (!ownQuotaData) {
      if (hubEngine === 'codex') return 'ChatGPT 额度';
      if (hubEngine === 'openai') return 'API 余额';
      return '剩余额度';
    }
    if (ownQuotaData.engine === 'openai' && ownQuotaData.balances?.length) {
      const b = ownQuotaData.balances[0];
      const sym = b.currency === 'CNY' ? '¥' : b.currency === 'USD' ? '$' : `${b.currency} `;
      return `余额 ${sym}${b.totalBalance}`;
    }
    if (Array.isArray(ownQuotaData.groups) && ownQuotaData.groups.length) {
      const isClaude = /claude/i.test(activeHubModel || '');
      const grp = ownQuotaData.engine === 'agy'
        ? (ownQuotaData.groups.find(g => (isClaude ? /claude/i.test(g.name) : /gemini/i.test(g.name))) || ownQuotaData.groups[0])
        : ownQuotaData.groups[0];
      const b5h = grp?.buckets?.find(b => b.window === '5h') || grp?.buckets?.[0];
      if (b5h) return ownQuotaData.engine === 'codex' ? `ChatGPT ${b5h.remainingPct}%` : `额度 ${b5h.remainingPct}%`;
    }
    return hubEngine === 'codex' ? 'ChatGPT 额度' : '剩余额度';
  }, [ownQuotaData, hubEngine, activeHubModel]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const searchMatches = React.useMemo(() => {
    if (!normalizedQuery) return [];
    const matched = [];
    displayMessages.forEach((msg, index) => {
      const key = String(msg.itemId || `${msg.turnId || 'm'}-${msg.role}-${index}`);
      const toolText = (msg.toolCalls || []).map(tc => `${tc.title || ''} ${tc.name || ''}`).join(' ');
      const haystack = `${msg.text || ''}\n${msg.thinking || ''}\n${toolText}`.toLowerCase();
      if (haystack.includes(normalizedQuery)) matched.push(key);
    });
    return matched;
  }, [displayMessages, normalizedQuery]);

  const searchMatchSet = React.useMemo(() => new Set(searchMatches), [searchMatches]);
  const safeSearchIdx = searchMatches.length ? Math.min(searchIdx, searchMatches.length - 1) : 0;
  const activeSearchKey = searchMatches.length ? searchMatches[safeSearchIdx] : '';

  React.useEffect(() => {
    if (searchIdx >= searchMatches.length && searchMatches.length > 0) {
      setSearchIdx(0);
    }
  }, [searchIdx, searchMatches.length]);

  React.useEffect(() => {
    if (!searchOpen || !activeSearchKey) return;
    const container = messagesScrollRef.current;
    if (!container) return;
    const nodes = container.querySelectorAll('[data-msg-key]');
    for (const node of nodes) {
      if (node.getAttribute('data-msg-key') === activeSearchKey) {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        break;
      }
    }
  }, [searchOpen, activeSearchKey, safeSearchIdx]);

  const jumpToTurn = React.useCallback(turnId => {
    const container = messagesScrollRef.current;
    if (!container) return;
    const anchors = container.querySelectorAll('[data-turn-anchor]');
    for (const el of anchors) {
      if (el.getAttribute('data-turn-anchor') === turnId) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setActiveTurnId(turnId);
        setFlashTurnId(turnId);
        break;
      }
    }
  }, []);

  const handleMessagesScroll = React.useCallback(() => {
    const container = messagesScrollRef.current;
    if (!container) return;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    const nearBottom = distanceFromBottom <= 120;
    stickToBottomRef.current = nearBottom;
    if (!nearBottom) userScrolledUpRef.current = true;
    if (!outlineOpen || !turnEntries.length) return;
    const topEdge = container.getBoundingClientRect().top + 80;
    const anchors = container.querySelectorAll('[data-turn-anchor]');
    let current = turnEntries[0]?.turnId || '';
    for (const el of anchors) {
      if (el.getBoundingClientRect().top <= topEdge) {
        current = el.getAttribute('data-turn-anchor') || current;
      } else {
        break;
      }
    }
    setActiveTurnId(prev => (prev === current ? prev : current));
  }, [outlineOpen, turnEntries]);

  React.useEffect(() => {
    if (outlineOpen && !activeTurnId && turnEntries.length) {
      setActiveTurnId(turnEntries[turnEntries.length - 1].turnId);
    }
  }, [outlineOpen, activeTurnId, turnEntries]);

  // Auto-jump to a target turn or delegation card when navigated from a delegation link
  React.useEffect(() => {
    if (!navTarget || !conv || loading) return;
    const container = messagesScrollRef.current;
    if (!container) return;
    const { focusTurnId, focusDelegationId } = navTarget;
    let jumped = false;
    if (focusDelegationId) {
      const delEl = container.querySelector(`[data-delegation-card="${CSS.escape(focusDelegationId)}"]`);
      if (delEl) {
        delEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setFlashDelegationId(focusDelegationId);
        jumped = true;
      }
    }
    if (!jumped && focusTurnId) {
      const anchors = container.querySelectorAll('[data-turn-anchor]');
      for (const el of anchors) {
        if (el.getAttribute('data-turn-anchor') === focusTurnId) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          setActiveTurnId(focusTurnId);
          setFlashTurnId(focusTurnId);
          jumped = true;
          break;
        }
      }
      // If transcript turnId differs (e.g. turn-1 vs turn-<ts>), fall back to first turn when jumping into a 1-turn specialist
      if (!jumped && anchors.length === 1) {
        const onlyAnchor = anchors[0];
        const tid = onlyAnchor.getAttribute('data-turn-anchor') || '';
        onlyAnchor.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setActiveTurnId(tid);
        setFlashTurnId(tid);
        jumped = true;
      }
    }
    if (jumped || (!focusTurnId && !focusDelegationId)) {
      onConsumeNavTarget?.();
    }
  }, [navTarget, conv, loading, displayMessages.length, delegations.length, onConsumeNavTarget]);

  const parentHubNav = React.useMemo(() => {
    if (navTarget?.returnTo?.sessionId && navTarget.returnTo.sessionId !== sessionId) {
      return navTarget.returnTo;
    }
    const delFrom = binding?.delegatedFrom;
    const matchingDel = Object.values(storeData?.store?.delegations || {}).find(d => d?.childSessionId === sessionId);
    const parentId = delFrom || matchingDel?.parentSessionId || '';
    if (!parentId || parentId === sessionId) return null;
    const parentSess = (storeData?.sessions || []).find(s => s.id === parentId);
    return {
      sessionId: parentId,
      turnId: matchingDel?.parentTurnId || '',
      delegationId: matchingDel?.id || binding?.delegationId || '',
      title: parentSess?.title || '中枢对话',
    };
  }, [navTarget?.returnTo, binding?.delegatedFrom, binding?.delegationId, sessionId, storeData?.store?.delegations, storeData?.sessions]);

  if (loading && !conv) {
    return h('div', { className: 'wb-chat-empty' }, '正在打开对话…');
  }

  const meta = STATUS_META[conv?.state || 'idle'] || STATUS_META.unknown;
  const configOptions = Array.isArray(conv?.configOptions) && conv.configOptions.length ? conv.configOptions : null;
  const availableModels = conv?.models?.availableModels || [];
  const currentModel = conv?.models?.currentModelId || '';
  const availableModes = conv?.modes?.availableModes || [];
  const currentMode = conv?.modes?.currentModeId || '';

  return h('div', { className: 'wb-chat-pane', 'data-chat-session': sessionId },
    h('header', { className: 'wb-chat-header' },
      h('div', { className: 'wb-chat-title-stack' },
        h('div', { className: 'wb-chat-title-group' },
          parentHubNav ? h('button', {
            type: 'button',
            className: 'wb-ghost-btn wb-back-hub-btn',
            'data-back-to-hub': parentHubNav.sessionId,
            title: `返回中枢对话：${parentHubNav.title}`,
            onClick: () => onSwitchSession?.(parentHubNav.sessionId, {
              focusTurnId: parentHubNav.turnId || '',
              focusDelegationId: parentHubNav.delegationId || '',
            }),
          }, '← 返回中枢') : null,
          renaming
            ? h('div', { className: 'wb-rename-inline' },
                h('input', {
                  className: 'wb-input',
                  'aria-label': '重命名会话标题',
                  value: titleInput,
                  autoFocus: true,
                  onChange: e => setTitleInput(e.target.value),
                  onKeyDown: e => { if (e.key === 'Enter') void handleRename(); if (e.key === 'Escape') setRenaming(false); },
                }),
                h('button', { className: 'wb-btn wb-btn-primary wb-btn-sm', onClick: () => void handleRename() }, '保存'),
                h('button', { className: 'wb-btn wb-btn-sm', onClick: () => setRenaming(false) }, '取消'))
            : h('button', { className: 'wb-chat-title-btn', title: '点击重命名', onClick: () => { setTitleInput(conv?.title || ''); setRenaming(true); } }, conv?.title || '未命名对话'),
          (() => {
            const convCwd = conv?.cwd || storeData?.store?.sessions?.[sessionId]?.project || '';
            const allCats = getCategories(storeData?.store, convCwd);
            const allCatIds = new Set(allCats.map(c => c.id));
            const pref = storeData?.store?.sessionPrefs?.[sessionId] || {};
            const curCatIds = getSessionCategoryIds(pref, allCatIds);
            const curCatMetas = curCatIds.map(id => resolveCategory(allCats, id)).filter(c => c && c.id !== UNCATEGORIZED_ID);
            const curCat = curCatMetas[0] || UNCATEGORIZED_META;
            const curBoardStatus = pref.boardStatus || 'auto';
            const applyPref = async patch => {
              if (catSwitching) return;
              setCatSwitching(true);
              try {
                await bridge.post('/session/pref', { sessionId, ...patch });
                await onReloadAll?.();
              } catch (err) {
                setError(err.message || '更新标签失败');
              } finally {
                setCatSwitching(false);
              }
            };
            const headerLabelText = curCatMetas.length > 1
              ? `${curCat.name} +${curCatMetas.length - 1}`
              : curCat.name;
            return h('div', { className: 'wb-export-wrap', ref: catMenuRef },
              h('button', {
                type: 'button',
                className: 'wb-status-pill wb-cat-header-pill',
                'data-chat-cat-btn': '1',
                title: curCatMetas.length ? `标签：${curCatMetas.map(c => c.name).join('、')}（点击多选修改）` : '设置对话标签与看板状态',
                style: {
                  background: hexToRgba(curCat.color, 0.12),
                  color: curCat.color,
                  borderColor: hexToRgba(curCat.color, 0.28),
                },
                onClick: () => setCatPopoverOpen(v => !v),
              },
              h('span', { className: 'bd-cat-dot', style: { background: curCat.color } }),
              headerLabelText),
              catPopoverOpen ? h('div', { className: 'wb-cat-header-pop', 'data-chat-cat-pop': '1' },
                h('div', { className: 'wb-orch-sw-head' },
                  h('strong', null, '标签（多选）'),
                  curCatIds.length > 0 ? h('button', {
                    type: 'button',
                    className: 'wb-link-btn',
                    style: { fontSize: '11px' },
                    disabled: catSwitching,
                    onClick: () => void applyPref({ categories: [] }),
                  }, '清空') : (pref.archived ? h('span', { className: 'bd-tag archived' }, '已归档') : null)),
                h('div', { className: 'wb-cat-pop-grid' },
                  allCats.map(c => {
                    const on = curCatIds.includes(c.id);
                    return h('button', {
                      key: c.id,
                      type: 'button',
                      className: `bd-quick-cat-opt ${on ? 'active' : ''}`,
                      'aria-pressed': on,
                      disabled: catSwitching,
                      style: on ? { borderColor: hexToRgba(c.color, 0.45), background: hexToRgba(c.color, 0.12), color: c.color } : undefined,
                      onClick: () => {
                        const next = on ? curCatIds.filter(x => x !== c.id) : cleanCategoryIds([...curCatIds, c.id]);
                        void applyPref({ categories: next });
                      },
                    },
                    h('span', { className: 'bd-cat-dot', style: { background: c.color } }),
                    h('span', { style: { flex: 1, textAlign: 'left' } }, c.name),
                    on ? h('span', { className: 'bd-opt-check' }, '✓') : null);
                  })),
                h('div', { className: 'wb-cat-pop-divider' }),
                headerWsRepos.length > 0 ? h(React.Fragment, null,
                  h('div', { className: 'wb-orch-sw-head' }, h('strong', null, '关联仓库（多选）')),
                  h('div', { className: 'wb-side-repo-chips' },
                    headerWsRepos.map(r => {
                      const curRepos = cleanRepos(pref.repos);
                      const on = curRepos.includes(r.name);
                      return h('button', {
                        key: r.name,
                        type: 'button',
                        className: `bd-repo-toggle ${on ? 'active' : ''}`,
                        disabled: catSwitching,
                        onClick: () => {
                          const next = on ? curRepos.filter(x => x !== r.name) : cleanRepos([...curRepos, r.name]);
                          void applyPref({ repos: next });
                        },
                      }, on ? `✓ ${r.name}` : r.name);
                    })),
                  h('div', { className: 'wb-cat-pop-divider' })) : null,
                h('div', { className: 'wb-orch-sw-head' }, h('strong', null, '看板状态')),
                h('div', { className: 'wb-cat-status-row' },
                  [
                    { id: 'auto', label: '自动' },
                    { id: 'inbox', label: '待办' },
                    { id: 'review', label: '待验收' },
                    { id: 'done', label: '已完成' },
                  ].map(opt => h('button', {
                    key: opt.id,
                    type: 'button',
                    className: `bd-chip-toggle ${curBoardStatus === opt.id ? 'active' : ''}`,
                    disabled: catSwitching,
                    onClick: () => {
                      void applyPref({ boardStatus: opt.id }).then(() => setCatPopoverOpen(false));
                    },
                  }, opt.label))),
                h('div', { className: 'wb-cat-pop-divider' }),
                onOpenBoard ? h('button', {
                  type: 'button',
                  className: 'wb-btn wb-btn-sm',
                  style: { width: '100%' },
                  'data-chat-cat-open-board': '1',
                  onClick: () => {
                    setCatPopoverOpen(false);
                    onOpenBoard({
                      workspace: convCwd,
                      category: curCat.id,
                      mode: 'category',
                    });
                  },
                }, `在看板查看「${curCat.name}」`) : null,
                onMoveProject ? h('button', {
                  type: 'button',
                  className: 'wb-btn wb-btn-sm',
                  style: { width: '100%', marginTop: 6 },
                  'data-chat-move-project': '1',
                  onClick: () => {
                    setCatPopoverOpen(false);
                    onMoveProject({
                      id: sessionId,
                      title: conv?.title || pref.title || '未命名对话',
                      cwd: conv?.cwd || convCwd,
                      engine: conv?.engine || sessionId.split(':')[0],
                    });
                  },
                }, '移动到其他项目…') : null,
                h('button', {
                  type: 'button',
                  className: 'wb-btn wb-btn-sm',
                  style: { width: '100%' },
                  disabled: catSwitching,
                  onClick: () => {
                    void applyPref({ archived: !pref.archived, pinned: false }).then(() => setCatPopoverOpen(false));
                  },
                }, pref.archived ? '从归档恢复' : '归档此对话')) : null);
          })(),
          h(SessionAssemblyControl, {
            sessionId,
            conv,
            storeData,
            onApplied: async ({ noticeText }) => {
              for (const cid of ['model', 'reasoning_effort', 'mode']) {
                clearPendingConfigOverride(sessionId, cid);
              }
              if (noticeText) setExportNotice({ text: noticeText, path: '' });
              await loadConversation({ silent: true });
              await onReloadAll?.();
            },
            onError: msg => setError(msg),
            onOpenOrchestrator,
            onRefreshCatalog: onReloadAll,
          })),
        h('div', { className: 'wb-chat-meta-row' },
          h('span', { className: `wb-status-pill wb-status-pill-micro ${meta.cls}`, 'data-chat-state': conv?.state || 'idle' }, meta.label),
          conv?.cwd ? h('span', { className: 'wb-chat-cwd', title: `${conv.cwd}\n${shortSessionId(sessionId)}` }, conv.cwd) : null,
          ...(binding?.versions?.length ? [h('span', { key: 'ver', className: 'wb-chip wb-chip-micro' }, binding.versions.join(', '))] : []),
          ...(binding?.labels || []).slice(0, 2).map(lbl => h('span', { key: lbl, className: 'wb-chip wb-chip-micro' }, lbl)),
          h('div', { className: 'wb-export-wrap', ref: rulesMenuRef },
            h('button', {
              type: 'button',
              className: `wb-meta-link-btn ${rulesPopoverOpen ? 'active' : ''}`,
              'data-active-rules-pill': '1',
              title: '查看、开关或直接编辑编码规则与快捷提示词',
              onClick: () => {
                setRuleEditDraft(null);
                setRulesPopoverOpen(v => !v);
              },
            }, activeRulesInfo.rules.length ? `规则 ${activeRulesInfo.rules.length}` : '规则 / 提示词'),
            rulesPopoverOpen ? (() => {
              const allRuleItems = Object.values(storeData?.store?.rules || {}).filter(r => r && r.kind === 'rule');
              const allPromptItems = Object.values(storeData?.store?.rules || {}).filter(r => r && r.kind === 'prompt');
              const activeRuleIdSet = new Set(activeRulesInfo.rules.map(r => r.id));
              const projPath = activeRulesInfo.project || '';
              const projRuleCfg = projPath
                ? Object.entries(storeData?.store?.projectRules || {}).find(([k]) => (
                    String(k).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
                    === String(projPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
                  ))?.[1] || null
                : null;
              const toggleProjectRule = async rule => {
                if (!projPath || ruleSaving || !rule?.id) return;
                setRuleSaving(true);
                try {
                  const curIds = new Set(projRuleCfg?.ruleIds || []);
                  const curDisabled = new Set(projRuleCfg?.disabledGlobalIds || []);
                  if (rule.global) {
                    if (activeRuleIdSet.has(rule.id)) curDisabled.add(rule.id);
                    else curDisabled.delete(rule.id);
                  } else if (curIds.has(rule.id)) {
                    curIds.delete(rule.id);
                  } else {
                    curIds.add(rule.id);
                  }
                  await bridge.post('/rules/project', {
                    project: projPath,
                    ruleIds: [...curIds],
                    disabledGlobalIds: [...curDisabled],
                    syncMode: projRuleCfg?.syncMode || 'local',
                  });
                  await onReloadAll?.();
                } catch (err) {
                  setError(err.message || '更新项目规则失败');
                } finally {
                  setRuleSaving(false);
                }
              };
              const saveInlineRule = async () => {
                if (!ruleEditDraft || ruleSaving || !ruleEditDraft.title.trim() || !ruleEditDraft.content.trim()) return;
                setRuleSaving(true);
                try {
                  const res = await bridge.post('/rule', {
                    ...(ruleEditDraft.id ? { id: ruleEditDraft.id } : {}),
                    kind: ruleEditDraft.kind,
                    title: ruleEditDraft.title.trim(),
                    trigger: ruleEditDraft.kind === 'rule' ? (ruleEditDraft.trigger || 'always') : 'manual',
                    slashCommand: ruleEditDraft.kind === 'prompt' ? String(ruleEditDraft.slashCommand || '').trim() : '',
                    content: ruleEditDraft.content,
                    description: ruleEditDraft.description || '',
                    glob: ruleEditDraft.glob || '',
                    tags: Array.isArray(ruleEditDraft.tags) ? ruleEditDraft.tags : [],
                    global: Boolean(ruleEditDraft.global),
                    pinned: Boolean(ruleEditDraft.pinned),
                  });
                  // Auto-attach newly created rule to current project for instant feedback
                  if (!ruleEditDraft.id && ruleEditDraft.kind === 'rule' && projPath && res?.rule?.id) {
                    const curIds = new Set(projRuleCfg?.ruleIds || []);
                    curIds.add(res.rule.id);
                    await bridge.post('/rules/project', {
                      project: projPath,
                      ruleIds: [...curIds],
                      disabledGlobalIds: projRuleCfg?.disabledGlobalIds || [],
                      syncMode: projRuleCfg?.syncMode || 'local',
                    });
                  }
                  setRuleEditDraft(null);
                  await onReloadAll?.();
                } catch (err) {
                  setError(err.message || '保存规则/提示词失败');
                } finally {
                  setRuleSaving(false);
                }
              };
              return h('div', { className: 'wb-rules-popover wb-rules-popover-left wb-rules-popover-edit', 'data-active-rules-popover': '1' },
                h('div', { className: 'wb-rules-pop-head' },
                  h('div', { className: 'wb-rules-pop-tabs', role: 'tablist' },
                    h('button', {
                      type: 'button',
                      role: 'tab',
                      'aria-selected': rulesPopTab === 'rules',
                      className: `wb-rules-tab-btn ${rulesPopTab === 'rules' ? 'active' : ''}`,
                      'data-rules-pop-tab': 'rules',
                      onClick: () => { setRuleEditDraft(null); setRulesPopTab('rules'); },
                    }, `编码规则 (${activeRulesInfo.rules.length}/${allRuleItems.length})`),
                    h('button', {
                      type: 'button',
                      role: 'tab',
                      'aria-selected': rulesPopTab === 'prompts',
                      className: `wb-rules-tab-btn ${rulesPopTab === 'prompts' ? 'active' : ''}`,
                      'data-rules-pop-tab': 'prompts',
                      onClick: () => { setRuleEditDraft(null); setRulesPopTab('prompts'); },
                    }, `快捷提示词 (${allPromptItems.length})`)),
                  !ruleEditDraft ? h('button', {
                    type: 'button',
                    className: 'wb-link-btn',
                    style: { fontSize: '11px' },
                    'data-rules-pop-new': '1',
                    onClick: () => setRuleEditDraft({
                      kind: rulesPopTab === 'prompts' ? 'prompt' : 'rule',
                      title: '',
                      trigger: 'always',
                      slashCommand: '',
                      content: '',
                      description: '',
                      tags: [],
                      global: false,
                      pinned: false,
                    }),
                  }, rulesPopTab === 'prompts' ? '+ 新建' : '+ 新规则') : null),

                ruleEditDraft
                  ? h('div', { className: 'wb-rules-inline-editor', 'data-rules-inline-editor': '1' },
                      h('input', {
                        className: 'wb-input',
                        autoFocus: true,
                        'aria-label': ruleEditDraft.kind === 'prompt' ? '提示词标题' : '规则标题',
                        placeholder: ruleEditDraft.kind === 'prompt' ? '提示词标题…' : '规则标题…',
                        value: ruleEditDraft.title,
                        onChange: e => setRuleEditDraft(d => ({ ...d, title: e.target.value })),
                      }),
                      ruleEditDraft.kind === 'prompt'
                        ? h('input', {
                            className: 'wb-input',
                            placeholder: '快捷命令（可选，如 review）',
                            value: ruleEditDraft.slashCommand || '',
                            onChange: e => setRuleEditDraft(d => ({ ...d, slashCommand: e.target.value })),
                          })
                        : h('select', {
                            className: 'wb-input',
                            value: ruleEditDraft.trigger || 'always',
                            onChange: e => setRuleEditDraft(d => ({ ...d, trigger: e.target.value })),
                          },
                          Object.entries(TRIGGER_META).map(([k, v]) => h('option', { key: k, value: k }, `${v.short} · ${v.label || v.short}`))),
                      h('textarea', {
                        className: 'wb-input wb-rules-edit-textarea',
                        rows: 5,
                        'aria-label': ruleEditDraft.kind === 'prompt' ? '提示词内容' : '规则内容',
                        placeholder: ruleEditDraft.kind === 'prompt' ? '输入提示词模板内容（支持 {{变量}}）…' : '输入编码规则约束内容…',
                        value: ruleEditDraft.content,
                        onChange: e => setRuleEditDraft(d => ({ ...d, content: e.target.value })),
                      }),
                      h('div', { className: 'wb-rules-edit-actions' },
                        h('button', {
                          type: 'button',
                          className: 'wb-btn wb-btn-sm',
                          disabled: ruleSaving,
                          onClick: () => setRuleEditDraft(null),
                        }, '取消'),
                        h('button', {
                          type: 'button',
                          className: 'wb-btn wb-btn-primary wb-btn-sm',
                          'data-rules-inline-save': '1',
                          disabled: ruleSaving || !ruleEditDraft.title.trim() || !ruleEditDraft.content.trim(),
                          onClick: () => void saveInlineRule(),
                        }, ruleSaving ? '保存中…' : '保存')))
                  : rulesPopTab === 'rules'
                    ? h('div', { className: 'wb-rules-pop-list' },
                        allRuleItems.length
                          ? allRuleItems.map(r => {
                              const tMeta = TRIGGER_META[r.trigger] || TRIGGER_META.always;
                              const checked = activeRuleIdSet.has(r.id);
                              return h('div', { key: r.id, className: `wb-rules-pop-item ${checked ? 'on' : ''}` },
                                h('div', { className: 'wb-rules-pop-row' },
                                  h('label', { className: 'wb-rules-pop-check' },
                                    h('input', {
                                      type: 'checkbox',
                                      disabled: ruleSaving || !projPath,
                                      checked,
                                      onChange: () => void toggleProjectRule(r),
                                    }),
                                    h('span', { className: 'wb-rules-pop-title' }, r.title)),
                                  h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 } },
                                    h('span', { className: 'wb-rules-pop-badge' }, tMeta.short),
                                    h('button', {
                                      type: 'button',
                                      className: 'wb-link-btn',
                                      style: { fontSize: '11px', padding: 0 },
                                      'data-rules-pop-edit': r.id,
                                      onClick: () => setRuleEditDraft({
                                        id: r.id,
                                        kind: 'rule',
                                        title: r.title || '',
                                        trigger: r.trigger || 'always',
                                        glob: r.glob || '',
                                        description: r.description || '',
                                        content: r.content || '',
                                        tags: r.tags || [],
                                        global: Boolean(r.global),
                                        pinned: Boolean(r.pinned),
                                      }),
                                    }, '编辑'))),
                                r.description ? h('span', { className: 'wb-rules-pop-desc' }, r.description) : null);
                            })
                          : h('div', { className: 'wb-rules-pop-empty' }, '暂无规则，点击右上角「+ 新规则」直接添加'))
                    : h('div', { className: 'wb-rules-pop-list' },
                        allPromptItems.length
                          ? allPromptItems.map(p => h('div', { key: p.id, className: 'wb-rules-pop-item' },
                              h('div', { className: 'wb-rules-pop-row' },
                                h('span', { className: 'wb-rules-pop-title' }, p.slashCommand ? `/${p.slashCommand} · ${p.title}` : p.title),
                                h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 } },
                                  h('button', {
                                    type: 'button',
                                    className: 'wb-link-btn',
                                    style: { fontSize: '11px', padding: 0 },
                                    onClick: () => {
                                      insertExpandedPrompt(p.content || '', { start: draft.length, end: draft.length });
                                      setRulesPopoverOpen(false);
                                    },
                                  }, '插入'),
                                  h('button', {
                                    type: 'button',
                                    className: 'wb-link-btn',
                                    style: { fontSize: '11px', padding: 0 },
                                    'data-rules-pop-edit': p.id,
                                    onClick: () => setRuleEditDraft({
                                      id: p.id,
                                      kind: 'prompt',
                                      title: p.title || '',
                                      slashCommand: p.slashCommand || '',
                                      description: p.description || '',
                                      content: p.content || '',
                                      tags: p.tags || [],
                                      global: Boolean(p.global),
                                      pinned: Boolean(p.pinned),
                                    }),
                                  }, '编辑'))),
                              p.content ? h('span', { className: 'wb-rules-pop-desc' }, p.content.slice(0, 72)) : null))
                          : h('div', { className: 'wb-rules-pop-empty' }, '暂无快捷提示词，点击右上角「+ 新建」直接创建')),

                onOpenRules ? h('div', { className: 'wb-rules-pop-foot' },
                  h('button', {
                    type: 'button',
                    className: 'wb-btn wb-btn-subtle wb-btn-sm wb-outline-export-btn',
                    onClick: () => { setRulesPopoverOpen(false); setRuleEditDraft(null); onOpenRules(); },
                  }, '打开规则与提示词库 →')) : null);
            })() : null),
          (() => {
            const sharedRows = delegations
              .filter(d => (d.status === 'completed' || d.status === 'failed') && (d.summary || d.error))
              .slice(-8);
            if (!sharedRows.length) return null;
            return h('div', { className: 'wb-export-wrap', ref: sharedMenuRef },
              h('button', {
                type: 'button',
                className: `wb-meta-link-btn accent ${sharedPopoverOpen ? 'active' : ''}`,
                'data-shared-context-pill': '1',
                title: '查看自动注入给后续专精模型的共享上下文结论',
                onClick: () => setSharedPopoverOpen(v => !v),
              }, `共享板 ${sharedRows.length}`),
              sharedPopoverOpen ? h('div', { className: 'wb-rules-popover wb-rules-popover-left wb-shared-popover', 'data-shared-context-popover': '1' },
                h('div', { className: 'wb-rules-pop-head' },
                  h('strong', null, `自动共享上下文 (${sharedRows.length})`),
                  h('span', { className: 'wb-rules-pop-mode' }, '自动注入新专精 · 预算 3.6k 字')),
                h('div', { className: 'wb-rules-pop-list' },
                  sharedRows.map((d, idx) => h('div', { key: d.id || idx, className: 'wb-rules-pop-item' },
                    h('div', { className: 'wb-rules-pop-row' },
                      h('span', { className: 'wb-rules-pop-title' }, `${idx + 1}. ${d.agentName || '专精'}`),
                      h('span', { className: 'wb-rules-pop-badge' }, d.capability === 'write' ? '编码' : '只读')),
                    d.brief ? h('span', { className: 'wb-shared-brief' }, d.brief) : null,
                    h('span', { className: 'wb-rules-pop-desc wb-shared-summary' }, String(d.summary || d.error || '').replace(/\s+/g, ' ').slice(0, 160)),
                    Array.isArray(d.files) && d.files.length
                      ? h('span', { className: 'wb-shared-files' }, `涉及文件：${d.files.slice(0, 4).join(', ')}${d.files.length > 4 ? ` 等 ${d.files.length} 个` : ''}`)
                      : null)))) : null);
          })())),
      h('div', { className: 'wb-chat-controls' },
        convTokenSummary.hasAny ? h('div', { className: 'wb-export-wrap', ref: tokensMenuRef },
          h('button', {
            type: 'button',
            className: `wb-ghost-btn wb-tok-header-btn ${tokensPopoverOpen ? 'active' : ''}`,
            'data-session-tokens-pill': '1',
            'data-session-total-tokens': convTokenSummary.total.totalTokens,
            title: `本对话所有模型累计消耗 · ${formatUsageTooltip(convTokenSummary.total)}${conv?.contextWindow?.size ? ` · 上下文窗口 ${formatTokenCount(conv.contextWindow.used)} / ${formatTokenCount(conv.contextWindow.size)}` : ''}`,
            onClick: () => setTokensPopoverOpen(v => !v),
          },
          h(TokenIcon),
          h('span', null, `Token ${formatTokenCount(convTokenSummary.total.totalTokens)}`)),
          tokensPopoverOpen ? h('div', { className: 'wb-tok-popover', 'data-session-tokens-popover': '1' },
            h('div', { className: 'wb-tok-pop-head' },
              h('div', { className: 'wb-tok-pop-title' },
                h('strong', null, '本对话 Token 累计'),
                h('span', { className: 'wb-tok-pop-sub' },
                  [
                    convTokenSummary.delegationCount > 0
                      ? `中枢 ${convTokenSummary.hubTurnCount} 轮 · 专精 ${convTokenSummary.delegationCount} 次`
                      : `共 ${convTokenSummary.hubTurnCount} 轮`,
                    conv?.contextWindow?.size > 0
                      ? `上下文 ${formatTokenCount(conv.contextWindow.used)} / ${formatTokenCount(conv.contextWindow.size)}`
                      : '',
                  ].filter(Boolean).join(' · '))),
              h('span', { className: 'wb-tok-pop-badge' }, `${formatExactTokens(convTokenSummary.total.totalTokens)} tok`)),
            h(TokenBreakdownTable, {
              entries: convTokenSummary.entries,
              total: convTokenSummary.total,
            })) : null) : null,
        diff?.isGit ? h('button', {
          type: 'button',
          className: `wb-ghost-btn ${diffOpen ? 'active' : ''}`,
          'data-diff-toggle': '1',
          onClick: () => {
            if (!diffOpen) {
              setOutlineOpen(false);
              setPreviewTabs([]);
              setActivePreviewKey('');
              if (conv?.cwd) void loadDiff(conv.cwd);
            }
            setDiffOpen(v => !v);
          },
        }, diff.totalFiles > 0 ? `变更 ${diff.totalFiles}` : '代码 Diff') : null,
        h('button', { className: 'wb-ghost-btn', onClick: () => onOpenMerge?.(sessionId, binding?.project || conv?.cwd || '') }, '合并上下文'),
        h('span', { className: 'wb-head-sep', 'aria-hidden': true }),
        h('button', {
          type: 'button',
          className: `wb-icon-btn wb-chat-head-icon ${searchOpen ? 'active' : ''}`,
          'data-search-toggle': '1',
          title: '在对话内搜索 (Ctrl+F)',
          'aria-label': '对话内搜索',
          onClick: () => {
            setSearchOpen(v => {
              const next = !v;
              if (next) {
                setTimeout(() => {
                  searchInputRef.current?.focus();
                  searchInputRef.current?.select();
                }, 0);
              }
              return next;
            });
          },
        }, h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('circle', { cx: 7, cy: 7, r: 4.5 }),
          h('path', { d: 'M10.6 10.6 14 14' }))),
        h('button', {
          type: 'button',
          className: `wb-ghost-btn wb-head-sub-btn ${outlineOpen ? 'active' : ''}`,
          'data-outline-toggle': '1',
          title: '展开/收起轮次目录大纲',
          onClick: () => {
            if (!outlineOpen) {
              setDiffOpen(false);
              setPreviewTabs([]);
              setActivePreviewKey('');
            }
            setOutlineOpen(v => !v);
          },
        }, turnEntries.length ? `目录 ${turnEntries.length}` : '目录'),
        h('div', { className: 'wb-export-wrap', ref: exportMenuRef },
          h('button', {
            type: 'button',
            className: `wb-ghost-btn wb-head-sub-btn ${exportMenuOpen ? 'active' : ''}`,
            'data-export-toggle': '1',
            'aria-haspopup': 'menu',
            'aria-expanded': exportMenuOpen,
            onClick: () => setExportMenuOpen(v => !v),
          }, '导出'),
          exportMenuOpen ? h('div', { className: 'wb-export-menu', role: 'menu', 'data-export-menu': '1' },
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'wb-export-item',
              'data-export-action': 'clean',
              onClick: () => void handleExportMarkdown('clean'),
            },
            h('span', { className: 'wb-export-item-title' }, '导出 Markdown（精简正文）'),
            h('span', { className: 'wb-export-item-desc' }, '仅保留每轮提问与最终回复，适合归档笔记')),
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'wb-export-item',
              'data-export-action': 'full',
              onClick: () => void handleExportMarkdown('full'),
            },
            h('span', { className: 'wb-export-item-title' }, '导出 Markdown（含思考与工具过程）'),
            h('span', { className: 'wb-export-item-desc' }, '包含折叠思考轨迹与工具执行清单')),
            h('div', { className: 'wb-export-sep' }),
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'wb-export-item',
              'data-export-action': 'copy',
              onClick: () => void handleExportMarkdown('copy'),
            },
            h('span', { className: 'wb-export-item-title' }, '复制全文 Markdown'),
            h('span', { className: 'wb-export-item-desc' }, '直接复制到剪贴板，粘贴进文档或 Issue'))) : null),
        h('button', {
          type: 'button',
          className: 'wb-icon-btn wb-chat-head-icon',
          title: '在分支关系画布中定位此对话',
          'aria-label': '关系图定位',
          onClick: () => onOpenInGraph?.(sessionId),
        }, h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('circle', { cx: 3.5, cy: 4, r: 1.7 }),
          h('circle', { cx: 3.5, cy: 12, r: 1.7 }),
          h('circle', { cx: 12.5, cy: 8, r: 1.7 }),
          h('path', { d: 'M5.2 4.5c2.6 0 2.8 3.5 5.6 3.5M5.2 11.5c2.6 0 2.8-3.5 5.6-3.5' }))),
      )),
    error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error, h('button', { className: 'wb-btn wb-btn-sm', onClick: () => setError('') }, '关闭')) : null,
    acceptance && Array.isArray(acceptance.items) && acceptance.items.length ? (() => {
      const items = acceptance.items;
      const passedCount = items.filter(it => it.status === 'passed').length;
      const failedCount = items.filter(it => it.status === 'failed').length;
      const activeCount = items.filter(it => it.status === 'in_progress').length;
      const allPassed = passedCount === items.length;
      const pct = Math.round((passedCount / items.length) * 100);
      const toggleItemStatus = async item => {
        const nextStatus = item.status === 'passed' ? 'pending' : 'passed';
        const nextItems = items.map(it => it.id === item.id ? { ...it, status: nextStatus } : it);
        setAcceptance(old => old ? { ...old, items: nextItems } : old);
        try {
          await bridge.post('/acceptance-checklist', {
            sessionId,
            summary: acceptance.summary || '',
            items: nextItems,
          });
        } catch (err) {
          setError(err.message);
        }
      };
      return h('section', {
        className: `wb-ac-bar ${allPassed ? 'all-passed' : failedCount > 0 ? 'has-failed' : ''}`,
        'data-acceptance-bar': '1',
      },
      h('button', {
        type: 'button',
        className: 'wb-ac-head',
        'data-acceptance-toggle': '1',
        'aria-expanded': acceptanceOpen ? 'true' : 'false',
        onClick: () => setAcceptanceOpen(v => !v),
      },
        h('div', { className: 'wb-ac-head-l' },
          h('span', { className: `wb-ac-badge ${allPassed ? 'ok' : failedCount > 0 ? 'err' : activeCount > 0 ? 'run' : ''}` },
            allPassed ? '✓ 全部通过' : failedCount > 0 ? `${failedCount} 项未通过` : `验收清单`),
          h('span', { className: 'wb-ac-progress-text' }, `${passedCount}/${items.length}`),
          h('span', { className: 'wb-ac-track' },
            h('span', { className: 'wb-ac-fill', style: { width: `${pct}%` } })),
          acceptance.summary ? h('span', { className: 'wb-ac-summary', title: acceptance.summary }, acceptance.summary) : null),
        h(ChevronIcon, { open: acceptanceOpen })),
      acceptanceOpen ? h('div', { className: 'wb-ac-list', 'data-acceptance-list': '1' },
        items.map(it => {
          const st = it.status || 'pending';
          const mark = st === 'passed' ? '✓' : st === 'failed' ? '✕' : st === 'in_progress' ? '●' : st === 'skipped' ? '—' : '○';
          return h('div', { key: it.id, className: `wb-ac-item status-${st}` },
            h('button', {
              type: 'button',
              className: `wb-ac-check status-${st}`,
              title: st === 'passed' ? '点击取消通过' : '点击标记通过',
              onClick: () => void toggleItemStatus(it),
            }, mark),
            h('div', { className: 'wb-ac-item-body' },
              h('div', { className: 'wb-ac-item-row' },
                h('span', { className: 'wb-ac-label' }, it.label),
                it.verifyCmd ? h('code', { className: 'wb-inline-code wb-ac-cmd' }, it.verifyCmd) : null),
              it.note ? h('span', { className: 'wb-ac-note' }, it.note) : null));
        })) : null);
    })() : null,
    h('div', { className: 'wb-chat-body-split' },
      h('div', { className: 'wb-chat-main-col' },
        searchOpen ? h('div', { className: 'wb-chat-search-bar', 'data-chat-search-bar': '1', role: 'search' },
          h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', className: 'wb-search-ico', 'aria-hidden': true },
            h('circle', { cx: 7, cy: 7, r: 4.5 }),
            h('path', { d: 'M10.6 10.6 14 14' })),
          h('input', {
            ref: searchInputRef,
            type: 'text',
            className: 'wb-chat-search-input',
            'data-chat-search-input': '1',
            'aria-label': '搜索当前对话内容',
            placeholder: '搜索对话内容、思考或工具…',
            value: searchQuery,
            onChange: e => { setSearchQuery(e.target.value); setSearchIdx(0); },
            onKeyDown: e => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setSearchOpen(false);
                setSearchQuery('');
                return;
              }
              if (e.key === 'Enter' && searchMatches.length) {
                e.preventDefault();
                setSearchIdx(i => e.shiftKey
                  ? (i - 1 + searchMatches.length) % searchMatches.length
                  : (i + 1) % searchMatches.length);
              }
            },
          }),
          h('span', { className: 'wb-search-count', 'data-search-count': '1' },
            normalizedQuery
              ? (searchMatches.length ? `${safeSearchIdx + 1} / ${searchMatches.length}` : '0 / 0')
              : ''),
          h('button', {
            type: 'button',
            className: 'wb-icon-btn wb-search-nav',
            title: '上一处 (Shift+Enter)',
            'aria-label': '上一处匹配',
            disabled: !searchMatches.length,
            onClick: () => setSearchIdx(i => (i - 1 + searchMatches.length) % searchMatches.length),
          }, '↑'),
          h('button', {
            type: 'button',
            className: 'wb-icon-btn wb-search-nav',
            title: '下一处 (Enter)',
            'aria-label': '下一处匹配',
            disabled: !searchMatches.length,
            onClick: () => setSearchIdx(i => (i + 1) % searchMatches.length),
          }, '↓'),
          h('button', {
            type: 'button',
            className: 'wb-icon-btn wb-search-nav',
            title: '关闭搜索 (Esc)',
            'aria-label': '关闭搜索',
            onClick: () => { setSearchOpen(false); setSearchQuery(''); },
          }, '×')) : null,
        exportNotice ? h('div', { className: 'wb-export-toast', 'data-export-toast': '1', role: 'status' },
          h('span', { className: 'wb-export-toast-text', title: exportNotice.text }, exportNotice.text),
          exportNotice.path && window.workbenchDesktop?.showInFolder
            ? h('button', {
                type: 'button',
                className: 'wb-btn wb-btn-subtle wb-btn-sm',
                onClick: () => void window.workbenchDesktop.showInFolder(exportNotice.path),
              }, '打开目录') : null,
          h('button', {
            type: 'button',
            className: 'wb-icon-btn',
            'aria-label': '关闭提示',
            onClick: () => setExportNotice(null),
          }, '×')) : null,
        h('div', {
          ref: messagesScrollRef,
          className: 'wb-chat-messages',
          'data-chat-messages': '1',
          onScroll: handleMessagesScroll,
          onWheel: e => { if (e.deltaY < 0) userScrolledUpRef.current = true; },
          onTouchMove: () => { userScrolledUpRef.current = true; },
        },
          !displayMessages.length && !delegationsPlacement.unmatched.length
            ? h('div', { className: 'wb-chat-empty-hero' },
                h('div', { className: 'wb-empty-mark' },
                  h('img', { src: BRAND_ICON_DATA_URL, alt: 'AgentSymphony', className: 'wb-brand-icon-img', draggable: false })),
                h('h2', null, conv?.title && conv.title !== '新对话' ? conv.title : 'AgentSymphony · 开始新的交响协作'),
                h('p', null, conv?.cwd || '输入问题、使用 @ 引用文件、/ 插入模板、# 借用专精，或在顶栏随时热插拔模型'))
            : h('div', { className: 'wb-thread-column' },
                (() => {
                  const forceAll = Boolean(normalizedQuery || flashTurnId || navTarget);
                  const hiddenCount = forceAll ? 0 : Math.max(0, displayMessages.length - msgWindow);
                  const visibleSlice = hiddenCount > 0 ? displayMessages.slice(hiddenCount) : displayMessages;
                  return [
                    hiddenCount > 0 ? h('div', { key: '__window_banner__', className: 'wb-window-banner' },
                      h('span', null, `已收起更早的 ${hiddenCount} 条历史消息（对话完整保留）`),
                      h('div', { className: 'wb-window-banner-actions' },
                        h('button', {
                          type: 'button',
                          className: 'wb-btn wb-btn-subtle wb-btn-sm',
                          onClick: () => setMsgWindow(n => n + DEFAULT_MSG_WINDOW),
                        }, `加载更早 ${Math.min(DEFAULT_MSG_WINDOW, hiddenCount)} 条`),
                        h('button', {
                          type: 'button',
                          className: 'wb-btn wb-btn-subtle wb-btn-sm',
                          onClick: () => setMsgWindow(displayMessages.length + 1000),
                        }, '展开全部'))) : null,
                    ...visibleSlice.map((msg, sliceIdx) => {
                  const index = hiddenCount + sliceIdx;
                  const nextMsg = displayMessages[index + 1];
                  const isTurnEnd = msg.role === 'assistant' && msg.canFork && (!nextMsg || nextMsg.turnId !== msg.turnId);
                  const msgKey = String(msg.itemId || `${msg.turnId || 'm'}-${msg.role}-${index}`);
                  const turnKey = msg.turnId || `turn-${index}`;
                  const turnEntry = turnById.get(turnKey);
                  const isSearchMatch = searchMatchSet.has(msgKey);
                  const isSearchActive = activeSearchKey === msgKey;
                  const isFlashing = flashTurnId === turnKey;
                  if (msg.kind === 'relay_divider') {
                    return h('div', {
                      key: msgKey,
                      className: 'wb-relay-divider',
                      'data-relay-divider': msgKey,
                      role: 'separator',
                    },
                    h('span', { className: 'wb-relay-divider-line' }),
                    h('span', { className: 'wb-relay-divider-pill' }, msg.text || `已从 ${msg.fromLabel || '原引擎'} 切换至 ${msg.toLabel || '新引擎'}`),
                    h('span', { className: 'wb-relay-divider-line' }));
                  }
                  if (msg.kind === 'assembly_divider') {
                    const isOff = msg.toMode === 'off';
                    const timeStr = msg.time ? new Date(msg.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
                    const addedList = Array.isArray(msg.addedSpecialists) ? msg.addedSpecialists : [];
                    const removedList = Array.isArray(msg.removedSpecialists) ? msg.removedSpecialists : [];
                    const activeList = Array.isArray(msg.activeSpecialists) ? msg.activeSpecialists : [];
                    const addedMcps = Array.isArray(msg.addedMcps) ? msg.addedMcps : [];
                    const removedMcps = Array.isArray(msg.removedMcps) ? msg.removedMcps : [];
                    const activeMcps = Array.isArray(msg.activeMcps) ? msg.activeMcps : [];
                    const hasActiveMcp = activeMcps.length > 0;
                    const pillTone = (isOff && !hasActiveMcp) ? 'is-off' : 'is-on';
                    const tipLines = [
                      msg.fromLabel && msg.toLabel ? `装配变更：${msg.fromLabel} → ${msg.toLabel}` : '',
                      addedList.length ? `新增专精：${addedList.join('、')}` : '',
                      removedList.length ? `移除专精：${removedList.join('、')}` : '',
                      !isOff && activeList.length ? `当前生效专精：${activeList.join('、')}` : '',
                      addedMcps.length ? `挂载 MCP：${addedMcps.join('、')}` : '',
                      removedMcps.length ? `卸载 MCP：${removedMcps.join('、')}` : '',
                      activeMcps.length ? `当前外部 MCP：${activeMcps.join('、')}` : '',
                      !isOff && msg.delegationMode ? `协作策略：${msg.delegationMode === 'hybrid' ? '混合直做' : '严格委派'}` : '',
                      msg.hubLabel ? `主脑切换：${msg.hubLabel}` : '',
                    ].filter(Boolean).join('\n');
                    return h('div', {
                      key: msgKey,
                      className: `wb-relay-divider wb-asm-divider ${pillTone}`,
                      'data-assembly-divider': msgKey,
                      role: 'separator',
                    },
                    h('span', { className: 'wb-relay-divider-line wb-asm-divider-line' }),
                    h('span', {
                      className: `wb-relay-divider-pill wb-asm-divider-pill ${pillTone}`,
                      title: tipLines || msg.text,
                    },
                    h('span', { className: `wb-asm-divider-dot ${pillTone}`, 'aria-hidden': true }),
                    h('span', { className: 'wb-asm-divider-text' }, msg.text || '已更新对话模型装配'),
                    timeStr ? h('span', { className: 'wb-asm-divider-time' }, timeStr) : null),
                    h('span', { className: 'wb-relay-divider-line wb-asm-divider-line' }));
                  }
                  if (msg.role === 'user') {
                    const msgImages = (msg.attachments || []).filter(a => a.kind === 'image' && a.dataUrl);
                    const msgFiles = (msg.attachments || []).filter(a => a.kind === 'file'
                      && a.name !== 'orchestrator-hub-guide.md'
                      && !/dev-epoch-(?:orchestrator-hub|session-override)\.md$/i.test(a.path || ''));
                    const rawUserText = stripInjectedRulePrefixes(msg.text || '');
                    const sharedCtx = splitSharedContextTask(rawUserText);
                    const displayUserText = sharedCtx ? sharedCtx.task : rawUserText;
                    const isEditing = editingTurn?.turnId === turnKey;
                    const isLastInherited = Boolean(msg.inherited) && (!nextMsg || !nextMsg.inherited);
                    const userNode = h('div', {
                      key: msgKey,
                      className: `wb-turn wb-turn-user ${msg.inherited ? 'wb-turn-inherited' : ''} ${isSearchMatch ? 'wb-turn-search-match' : ''} ${isSearchActive ? 'wb-turn-search-active' : ''} ${isFlashing ? 'wb-turn-flash' : ''}`,
                      'data-msg-role': 'user',
                      'data-msg-key': msgKey,
                      'data-turn-anchor': turnKey,
                    },
                    isEditing
                      ? h('div', { className: 'wb-edit-rerun-card', 'data-edit-rerun-box': '1' },
                          h('div', { className: 'wb-edit-rerun-head' },
                            h('strong', null, `编辑第 ${editingTurn.index} 轮并重问`),
                            h('span', { className: 'wb-edit-rerun-badge' }, editingTurn.prevTurnId ? `自动从第 ${editingTurn.index - 1} 轮分叉` : '新建同工作区对话')),
                          h('textarea', {
                            className: 'wb-edit-rerun-textarea',
                            'data-edit-rerun-input': '1',
                            'aria-label': '编辑要重问的内容',
                            rows: 3,
                            autoFocus: true,
                            value: editingTurn.text,
                            disabled: editRerunBusy,
                            onChange: e => setEditingTurn(old => old ? { ...old, text: e.target.value } : old),
                            onKeyDown: e => {
                              if (e.key === 'Escape') { e.preventDefault(); setEditingTurn(null); }
                              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void handleEditRerunSubmit(); }
                            },
                          }),
                          h('div', { className: 'wb-edit-rerun-foot' },
                            h('span', { className: 'wb-edit-rerun-hint' }, '原对话历史保持完整，将在新分支中继续生成 · Ctrl+Enter 提交'),
                            h('div', { className: 'wb-edit-rerun-actions' },
                              h('button', {
                                type: 'button',
                                className: 'wb-btn wb-btn-subtle wb-btn-sm',
                                disabled: editRerunBusy,
                                onClick: () => setEditingTurn(null),
                              }, '取消'),
                              h('button', {
                                type: 'button',
                                className: 'wb-btn wb-btn-primary wb-btn-sm',
                                'data-edit-rerun-submit': '1',
                                disabled: editRerunBusy || !editingTurn.text.trim(),
                                onClick: () => void handleEditRerunSubmit(),
                              }, editRerunBusy ? '正在分叉重问…' : (editingTurn.prevTurnId ? '分叉并重问 →' : '新建并发送 →')))))
                      : h(React.Fragment, null,
                          h('div', { className: 'wb-user-bubble' },
                            msgImages.length ? h('div', { className: 'wb-msg-img-grid' },
                              msgImages.map((img, i) => h('button', {
                                key: i,
                                type: 'button',
                                className: 'wb-msg-img-btn',
                                title: img.name,
                                onClick: () => setLightbox(img),
                              }, h('img', { src: img.dataUrl, alt: img.name })))) : null,
                            msgFiles.length ? h('div', { className: 'wb-msg-file-chips' },
                              msgFiles.map((f, i) => h('button', {
                                key: i,
                                type: 'button',
                                className: 'wb-att-file-badge',
                                title: f.path,
                                onClick: () => handleOpenFile({ path: f.path, name: f.name }),
                              }, `@${f.name || f.path}`))) : null,
                            sharedCtx ? h(SharedContextDisclosure, { board: sharedCtx.board, count: sharedCtx.count }) : null,
                            h('div', { className: 'wb-user-text' },
                              msg.steered ? h('span', { className: 'wb-steer-msg-tag' }, '执行中插话') : null,
                              displayUserText)),
                          h('div', { className: 'wb-user-actions' },
                            displayUserText ? h(CopyMsgButton, { text: displayUserText }) : null,
                            displayUserText && onOpenRules ? h('button', {
                              type: 'button',
                              className: 'wb-action-btn',
                              'data-save-as-prompt': '1',
                              title: '将这条提问收录到规则与提示词库',
                              onClick: () => onOpenRules({
                                kind: 'prompt',
                                title: displayUserText.replace(/\s+/g, ' ').trim().slice(0, 28),
                                content: displayUserText,
                                tags: ['收藏'],
                              }),
                            }, '存为提示词') : null,
                            !msg.inherited ? h('button', {
                              type: 'button',
                              className: 'wb-action-btn',
                              'data-edit-rerun-btn': turnKey,
                              disabled: busy || editRerunBusy,
                              title: turnEntry?.prevTurnId ? `从第 ${turnEntry.index - 1} 轮分叉并修改本条提问` : '以此修改新建同工作区对话',
                              onClick: () => setEditingTurn({
                                turnId: turnKey,
                                prevTurnId: turnEntry?.prevTurnId || null,
                                index: turnEntry?.index || 1,
                                text: displayUserText,
                              }),
                            }, '✎ 编辑重问') : null)));
                    return isLastInherited ? h(React.Fragment, { key: `${msgKey}-wrap` },
                      userNode,
                      h('div', { className: 'wb-fork-divider', 'data-fork-divider': '1' },
                        h('span', null, `⑂ 以上继承自「${conv?.forkFrom?.parentTitle || '父对话'}」 · ${nextMsg ? '以下为本分支对话' : '可在下方继续提问'}`),
                        conv?.forkFrom?.sessionId && onSwitchSession ? h('button', {
                          type: 'button',
                          className: 'wb-link-btn',
                          onClick: () => onSwitchSession(conv.forkFrom.sessionId),
                        }, '查看父对话 →') : null)) : userNode;
                  }
                  const inProgress = msg.turnStatus === 'inProgress';
                  const msgDelegations = delegationsPlacement.byMsgKey.get(msgKey) || [];
                  const turnTokenSummary = !inProgress ? aggregateTurnTokens({
                    hubUsage: msg.usage,
                    hubEngine,
                    hubModel: resolveHubModelLabel(conv, msg),
                    delegations: msgDelegations,
                  }) : null;
                  const segInfo = buildAssistantSegments(msg);
                  const showProcess = Boolean(
                    msg.thinking ||
                    msg.toolCalls?.length ||
                    msg.usage?.thoughtTokens ||
                    (inProgress && !msg.text && !msgDelegations.length)
                  );
                  const renderDelegationList = () => (msgDelegations.length ? h('div', { className: 'wb-del-inline-list', 'data-delegation-dock': '1', 'data-turn-delegations': turnKey },
                    msgDelegations.map(item => h(DelegationRunCard, {
                      key: item.id,
                      item,
                      hubCwd: binding?.project || conv?.cwd || '',
                      flashed: flashDelegationId === item.id,
                      onOpenChild: del => onSwitchSession?.(del.childSessionId, {
                        focusTurnId: del.childTurnId || '',
                        returnTo: {
                          sessionId,
                          turnId: turnKey,
                          delegationId: del.id,
                          title: conv?.title || '中枢对话',
                        },
                      }),
                      onCancel: runId => void bridge.post('/delegation/cancel', { runId }),
                      onApprove: (reqId, optId, cancelled) => void handleApprove(reqId, optId, cancelled),
                      onWorktreeApply: runId => void (async () => {
                        try {
                          const res = await bridge.post('/delegation/worktree/apply', { runId, cleanup: true });
                          if (res?.message) setExportNotice({ text: res.message, path: '' });
                          if (conv?.cwd) void loadDiff(conv.cwd);
                        } catch (err) { setError(err.message); }
                      })(),
                      onWorktreeDiscard: runId => void (async () => {
                        try {
                          await bridge.post('/delegation/worktree/discard', { runId });
                          setExportNotice({ text: '已丢弃并清理独立 Worktree', path: '' });
                        } catch (err) { setError(err.message); }
                      })(),
                    }))) : null);
                  const lastProcIdx = segInfo.interleaved
                    ? segInfo.segments.reduce((acc, s, i) => (s.kind === 'process' ? i : acc), -1)
                    : -1;
                  const lastTextIdx = segInfo.interleaved
                    ? segInfo.segments.reduce((acc, s, i) => (s.kind === 'text' ? i : acc), -1)
                    : -1;
                  const isLastInherited = Boolean(msg.inherited) && (!nextMsg || !nextMsg.inherited);
                  const assistantNode = h('article', {
                    key: msgKey,
                    className: `wb-turn wb-turn-assistant ${msg.inherited ? 'wb-turn-inherited' : ''} ${isSearchMatch ? 'wb-turn-search-match' : ''} ${isSearchActive ? 'wb-turn-search-active' : ''}`,
                    'data-msg-role': 'assistant',
                    'data-msg-key': msgKey,
                  },
                    segInfo.interleaved
                      ? h('div', { className: 'wb-assistant-timeline', 'data-interleaved-timeline': '1' },
                          segInfo.segments.map((seg, sIdx) => {
                            if (seg.kind === 'process') {
                              return h(ProcessDisclosure, {
                                key: `proc-${sIdx}`,
                                msg,
                                segment: seg,
                                inProgress,
                                isLatest: sIdx === segInfo.segments.length - 1,
                                showThoughtTokens: sIdx === lastProcIdx,
                                durationMs: seg.durationMs,
                                onOpenFile: handleOpenFile,
                              });
                            }
                            const isFinalText = sIdx === lastTextIdx && sIdx === segInfo.segments.length - 1;
                            const beforeFinal = msgDelegations.length && sIdx === lastTextIdx ? renderDelegationList() : null;
                            return h(React.Fragment, { key: `txt-${sIdx}` },
                              beforeFinal,
                              h('div', {
                                className: isFinalText ? 'wb-assistant-prose' : 'wb-assistant-progress',
                                ...(isFinalText ? {} : { 'data-progress-update': '1' }),
                              }, h(MarkdownView, { text: seg.text, onOpenFile: handleOpenFile })));
                          }),
                          lastTextIdx < 0 ? renderDelegationList() : null)
                      : h(React.Fragment, null,
                          showProcess ? h(ProcessDisclosure, { msg, inProgress, durationMs: segInfo.totalDurationMs, onOpenFile: handleOpenFile }) : null,
                          renderDelegationList(),
                          msg.text ? h('div', { className: 'wb-assistant-prose' }, h(MarkdownView, { text: msg.text, onOpenFile: handleOpenFile })) : null),
                    (msg.text || isTurnEnd) && !inProgress ? h('div', { className: 'wb-turn-actions' },
                      msg.text ? h(CopyMsgButton, { text: msg.text }) : null,
                      msg.text && onOpenRules ? h('button', {
                        type: 'button',
                        className: 'wb-action-btn',
                        title: '将此内容沉淀为项目规则',
                        onClick: () => onOpenRules({
                          kind: 'rule',
                          title: `${conv?.title || '沉淀规则'} · 规则`,
                          content: msg.text.slice(0, 20000),
                          pendingProjects: (binding?.project || conv?.cwd) ? [binding?.project || conv?.cwd] : [],
                        }),
                      }, '存为规则') : null,
                      isTurnEnd ? h('button', {
                        type: 'button',
                        className: 'wb-action-btn',
                        'data-chat-fork-btn': msg.turnId,
                        disabled: Boolean(forkingTurn),
                        onClick: () => handleOpenForkModal(msg.turnId, msg.text || '', turnEntry?.index || 0),
                      }, forkingTurn === msg.turnId ? '分叉中…' : '⑂ 从本轮分叉') : null,
                      msg.time ? h('span', { className: 'wb-turn-time' }, new Date(msg.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) : null) : null,
                    turnTokenSummary?.hasAny ? h(TurnTokenSummary, { summary: turnTokenSummary, turnKey }) : null);
                  return isLastInherited ? h(React.Fragment, { key: `${msgKey}-wrap` },
                    assistantNode,
                    h('div', { className: 'wb-fork-divider', 'data-fork-divider': '1' },
                      h('span', null, `⑂ 以上继承自「${conv?.forkFrom?.parentTitle || '父对话'}」 · ${nextMsg ? '以下为本分支对话' : '可在下方继续提问'}`),
                      conv?.forkFrom?.sessionId && onSwitchSession ? h('button', {
                        type: 'button',
                        className: 'wb-link-btn',
                        onClick: () => onSwitchSession(conv.forkFrom.sessionId),
                      }, '查看父对话 →') : null)) : assistantNode;
                })];
                })()),
          delegationsPlacement.unmatched.length ? h('div', { className: 'wb-thread-column wb-del-dock', 'data-delegation-dock': '1' },
            h('div', { className: 'wb-del-dock-title' }, `专精委派任务（${delegationsPlacement.unmatched.length}）`),
            delegationsPlacement.unmatched.map(item => h(DelegationRunCard, {
              key: item.id,
              item,
              hubCwd: binding?.project || conv?.cwd || '',
              flashed: flashDelegationId === item.id,
              onOpenChild: del => onSwitchSession?.(del.childSessionId, {
                focusTurnId: del.childTurnId || '',
                returnTo: {
                  sessionId,
                  turnId: del.parentTurnId || '',
                  delegationId: del.id,
                  title: conv?.title || '中枢对话',
                },
              }),
              onCancel: runId => void bridge.post('/delegation/cancel', { runId }),
              onApprove: (reqId, optId, cancelled) => void handleApprove(reqId, optId, cancelled),
              onWorktreeApply: runId => void (async () => {
                try {
                  const res = await bridge.post('/delegation/worktree/apply', { runId, cleanup: true });
                  if (res?.message) setExportNotice({ text: res.message, path: '' });
                  if (conv?.cwd) void loadDiff(conv.cwd);
                } catch (err) { setError(err.message); }
              })(),
              onWorktreeDiscard: runId => void (async () => {
                try {
                  await bridge.post('/delegation/worktree/discard', { runId });
                  setExportNotice({ text: '已丢弃并清理独立 Worktree', path: '' });
                } catch (err) { setError(err.message); }
              })(),
            }))) : null,
          h('div', { ref: bottomRef }),
        ),
        h('div', { className: 'wb-composer-dock' },
          approvals.length ? h('section', { className: 'wb-approval-dock', role: 'region', 'aria-label': '权限审批请求', 'data-approval-bar': '1' },
            approvals.map(item => h(ApprovalCard, {
              key: item.requestId,
              item,
              onApprove: (reqId, optId, cancelled) => void handleApprove(reqId, optId, cancelled),
            }))) : (conv?.state === 'waiting_approval' ? h('section', { className: 'wb-approval-dock', role: 'region', 'aria-label': '权限审批同步', 'data-approval-missing': '1' },
              h('div', { className: 'wb-approval-card wb-approval-fallback' },
                h('div', { className: 'wb-approval-head' },
                  h('div', { className: 'wb-approval-title-wrap' },
                    h('span', { className: 'wb-approval-dot', 'aria-hidden': true }),
                    h('strong', { className: 'wb-approval-title' }, '当前会话处于待授权状态，但暂未拉取到审批卡片')),
                  h('div', { className: 'wb-approval-actions' },
                    h('button', {
                      type: 'button',
                      className: 'wb-btn wb-btn-sm',
                      onClick: () => { void loadConversation({ silent: true }); void onReloadAll?.(); },
                    }, '重新同步'),
                    h('button', {
                      type: 'button',
                      className: 'wb-btn wb-btn-primary wb-btn-sm',
                      onClick: () => void handleInterrupt(),
                    }, '取消等待'))))) : null),
          questions.length ? h('section', { className: 'wb-question-dock', role: 'region', 'aria-label': 'AI 提问卡片', 'data-question-bar': '1' },
            questions.map(item => h(QuestionCard, {
              key: item.requestId,
              item,
              onAnswer: (reqId, ans, cancelled, declined) => handleAnswerQuestion(reqId, ans, cancelled, declined),
            }))) : null,
          diff?.isGit && diff.totalFiles > 0 ? h('button', {
            type: 'button',
            className: 'wb-changes-bar',
            'data-changes-bar': '1',
            onClick: () => {
              if (!diffOpen) {
                setOutlineOpen(false);
                setPreviewTabs([]);
                setActivePreviewKey('');
                if (conv?.cwd) void loadDiff(conv.cwd);
              }
              setDiffOpen(v => !v);
            },
          },
          h('span', { className: 'wb-changes-left' },
            h('span', { className: 'wb-changes-dot' }),
            h('span', null, `${diff.totalFiles} 个文件已变更`),
            h('span', { className: 'st-diff-plus' }, `+${diff.totalAdded}`),
            h('span', { className: 'st-diff-minus' }, `-${diff.totalRemoved}`)),
          h('span', { className: 'wb-changes-action' }, diffOpen ? '收起 Diff' : '查看 Diff ›')) : null,
          queuedPrompts.length ? h('section', { className: 'wb-steer-queue-bar', 'data-steer-queue': '1', 'aria-label': '待发送插话队列' },
            queuedPrompts.map(q => h('div', { key: q.queueId, className: 'wb-steer-queue-item', 'data-steer-item': q.queueId },
              h('span', { className: 'wb-steer-badge' }, '待插话'),
              h('span', { className: 'wb-steer-text', title: q.prompt }, q.prompt || `（${q.attachmentCount} 个附件）`),
              h('div', { className: 'wb-steer-acts' },
                h('button', {
                  type: 'button',
                  className: 'wb-action-btn wb-steer-promote',
                  'data-steer-promote': q.queueId,
                  title: '立刻停止当前轮次并优先发送这条插话',
                  onClick: () => void handlePromoteQueued(q.queueId),
                }, '立即打断改发'),
                h('button', {
                  type: 'button',
                  className: 'wb-action-btn',
                  'data-steer-cancel': q.queueId,
                  onClick: () => void handleCancelQueued(q.queueId),
                }, '撤回'))))) : null,
          h('div', {
            className: `wb-composer-box ${dragActive ? 'drag-active' : ''}`,
            onDragOver: e => { e.preventDefault(); setDragActive(true); },
            onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setDragActive(false); },
            onDrop: e => {
              e.preventDefault();
              setDragActive(false);
              if (e.dataTransfer?.files?.length) void addImageFiles(e.dataTransfer.files);
            },
          },
          mention ? h('div', { className: 'wb-mention-popover', 'data-mention-popover': '1', role: 'listbox', 'aria-label': '引用工作区文件' },
            h('div', { className: 'wb-mention-head' },
              h('span', null, mention.query ? `搜索文件：${mention.query}` : '引用工作区文件'),
              h('span', { className: 'wb-mono' }, '↑↓ 选择 · Enter 插入')),
            mentionLoading && !mentionFiles.length
              ? h('div', { className: 'wb-mention-empty' }, '正在检索工作区文件…')
              : mentionFiles.length
                ? mentionFiles.map((file, idx) => h('button', {
                    key: file.path,
                    type: 'button',
                    role: 'option',
                    'aria-selected': idx === mentionIdx,
                    className: `wb-mention-item ${idx === mentionIdx ? 'active' : ''}`,
                    onMouseDown: e => { e.preventDefault(); attachWorkspaceFile(file); },
                  },
                  h('span', { className: 'wb-mention-name' }, file.name),
                  file.dir ? h('span', { className: 'wb-mention-dir' }, file.dir) : null))
                : h('div', { className: 'wb-mention-empty' }, '没有匹配的工作区文件')) : null,
          slash && !mention ? h('div', { className: 'wb-mention-popover wb-slash-popover', 'data-slash-popover': '1', role: 'listbox', 'aria-label': '快捷提示词模板' },
            h('div', { className: 'wb-mention-head' },
              h('span', null, slash.query ? `快捷提示词：/${slash.query}` : '快捷提示词模板 (/)'),
              h('span', { className: 'wb-mono' }, '↑↓ 选择 · Enter 插入')),
            matchedSlashPrompts.length
              ? matchedSlashPrompts.map((tpl, idx) => h('button', {
                  key: tpl.id,
                  type: 'button',
                  role: 'option',
                  'aria-selected': idx === slashIdx,
                  className: `wb-mention-item ${idx === slashIdx ? 'active' : ''}`,
                  'data-slash-item': tpl.slashCommand || tpl.id,
                  onMouseDown: e => { e.preventDefault(); applySlashPrompt(tpl); },
                },
                h('span', { className: 'wb-slash-item-left' },
                  tpl.slashCommand ? h('span', { className: 'wb-slash-cmd' }, `/${tpl.slashCommand}`) : null,
                  h('span', { className: 'wb-mention-name' }, tpl.title)),
                h('span', { className: 'wb-mention-dir' }, tpl.description || tpl.content.replace(/\s+/g, ' ').slice(0, 44))))
              : h('div', { className: 'wb-mention-empty' },
                  h('span', null, promptTemplates.length ? '没有匹配的快捷提示词' : '规则库中还没有快捷提示词模板'),
                  onOpenRules ? h('button', {
                    type: 'button',
                    className: 'wb-link-btn',
                    style: { marginLeft: 8 },
                    onMouseDown: e => { e.preventDefault(); setSlash(null); onOpenRules({ kind: 'prompt' }); },
                  }, '去创建 →') : null)) : null,
          hashMenu && !mention && !slash ? h('div', { className: 'wb-mention-popover wb-hash-popover', 'data-hash-popover': '1', role: 'listbox', 'aria-label': '临时借用专精单轮执行' },
            h('div', { className: 'wb-mention-head' },
              h('span', null, hashMenu.query ? `借用专精：#${hashMenu.query}` : '临时借用专精单轮执行 (#)'),
              h('span', { className: 'wb-mono' }, '↑↓ 选择 · Enter 选用')),
            matchedHashAgents.length
              ? matchedHashAgents.map((ag, idx) => {
                  const eMeta = ENGINE_META[ag.engine] || ENGINE_META.openai;
                  const cMeta = CAPABILITY_META[ag.capability] || CAPABILITY_META.readonly;
                  return h('button', {
                    key: ag.id,
                    type: 'button',
                    role: 'option',
                    'aria-selected': idx === hashIdx,
                    className: `wb-mention-item ${idx === hashIdx ? 'active' : ''}`,
                    'data-hash-item': ag.id,
                    onMouseDown: e => { e.preventDefault(); selectHashAgent(ag); },
                  },
                  h('span', { className: 'wb-hash-item-left' },
                    h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
                    h('span', { className: 'wb-mention-name' }, ag.name),
                    h('span', { className: `orch-cap-pill ${ag.capability}` }, cMeta.short)),
                  h('span', { className: 'wb-mention-dir' }, ag.model || ag.role || ag.id));
                })
              : h('div', { className: 'wb-mention-empty' }, '没有匹配的专精角色')) : null,
          pendingTpl ? h('div', { className: 'wb-slash-vars-box', 'data-slash-vars-box': '1' },
            h('div', { className: 'wb-slash-vars-head' },
              h('strong', null, `填写模板变量 · ${pendingTpl.rule.title}`),
              h('button', { type: 'button', className: 'wb-icon-btn', 'aria-label': '取消填写变量', onClick: () => setPendingTpl(null) }, '×')),
            h('div', { className: 'wb-slash-vars-grid' },
              pendingTpl.vars.map((vName, idx) => h('label', { key: vName, className: 'wb-slash-var-field' },
                h('span', null, vName),
                h('input', {
                  type: 'text',
                  className: 'wb-input',
                  'data-slash-var-input': vName,
                  autoFocus: idx === 0,
                  placeholder: `输入 ${vName}（留空则保留占位符）`,
                  value: pendingTpl.values[vName] || '',
                  onChange: e => setPendingTpl(old => old ? { ...old, values: { ...old.values, [vName]: e.target.value } } : old),
                  onKeyDown: e => {
                    if (e.key === 'Escape') { e.preventDefault(); setPendingTpl(null); }
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      insertExpandedPrompt(expandTemplate(pendingTpl.rule.content, pendingTpl.values), pendingTpl.range);
                    }
                  },
                })))),
            h('div', { className: 'wb-slash-vars-foot' },
              h('button', { type: 'button', className: 'wb-btn wb-btn-subtle wb-btn-sm', onClick: () => setPendingTpl(null) }, '取消'),
              h('button', {
                type: 'button',
                className: 'wb-btn wb-btn-primary wb-btn-sm',
                'data-slash-vars-apply': '1',
                onClick: () => insertExpandedPrompt(expandTemplate(pendingTpl.rule.content, pendingTpl.values), pendingTpl.range),
              }, '插入到输入框'))) : null,
          (attachments.length || selectedDirectAgent) ? h('div', { className: 'wb-att-tray', 'data-attachment-tray': '1' },
            selectedDirectAgent ? h('div', {
              className: 'wb-att-hash-chip',
              'data-direct-agent-chip': selectedDirectAgent.id,
              title: '仅本轮临时借用该专精执行并将结果回传主脑，不修改对话装配',
            },
            h('span', { className: 'wb-att-hash-tag' }, '本轮借用'),
            h('span', { className: 'wb-att-hash-name' }, `#${selectedDirectAgent.name}`),
            h('span', { className: `orch-cap-pill ${selectedDirectAgent.capability}` }, (CAPABILITY_META[selectedDirectAgent.capability] || CAPABILITY_META.readonly).short),
            h('button', {
              type: 'button',
              className: 'wb-att-file-rm',
              title: '取消本轮借用',
              'aria-label': `取消借用 ${selectedDirectAgent.name}`,
              onClick: () => setDirectAgentId(''),
            }, '×')) : null,
            attachments.map(att => att.kind === 'image'
              ? h('div', { key: att.id, className: 'wb-att-img-chip' },
                  h('img', { src: att.previewUrl, alt: att.name, onClick: () => setLightbox({ dataUrl: att.previewUrl, name: att.name }) }),
                  h('button', {
                    type: 'button',
                    className: 'wb-att-remove',
                    title: '移除图片',
                    'aria-label': `移除 ${att.name}`,
                    onClick: () => setAttachments(old => old.filter(x => x.id !== att.id)),
                  }, '×'))
              : h('div', { key: att.id, className: 'wb-att-file-chip' },
                  h('span', { title: att.path }, `@${att.path}`),
                  h('button', {
                    type: 'button',
                    className: 'wb-att-file-rm',
                    title: '移除引用',
                    'aria-label': `移除 ${att.path}`,
                    onClick: () => setAttachments(old => old.filter(x => x.id !== att.id)),
                  }, '×')))) : null,
          h('input', {
            ref: fileInputRef,
            type: 'file',
            accept: 'image/png,image/jpeg,image/webp,image/gif',
            multiple: true,
            style: { display: 'none' },
            onChange: e => {
              if (e.target.files?.length) void addImageFiles(e.target.files);
              e.target.value = '';
            },
          }),
          h('textarea', {
            ref: textareaRef,
            className: 'wb-composer-textarea',
            'aria-label': '输入对话消息',
            'data-composer-max-lines': String(composerMaxLines),
            rows: 2,
            placeholder: busy
              ? '运行中也可随时插话…（Enter 排队补充 / 工具间隙热注入，Ctrl+Enter 立即打断改发）'
              : selectedDirectAgent
                ? `给「${selectedDirectAgent.name}」下达本轮临时任务（完成后自动回传主脑，不改当前装配）…`
                : (() => {
                    const eng = conv?.activeBackend?.engine || hubEngine;
                    const target = eng === 'codex'
                      ? 'Codex'
                      : eng === 'openai'
                        ? (storeData?.store?.providers?.[conv?.activeBackend?.providerId || conv?.providerId]?.name || 'API 模型')
                        : 'Antigravity';
                    return `给 ${target} 发消息…（支持 @ 文件、/ 模板、# 借用专精、Ctrl+V 贴图）`;
                  })(),
            value: draft,
            disabled: sending,
            onChange: handleDraftChange,
            onPaste: e => {
              const files = [...(e.clipboardData?.items || [])]
                .filter(it => it.kind === 'file' && it.type.startsWith('image/'))
                .map(it => it.getAsFile())
                .filter(Boolean);
              if (files.length) {
                e.preventDefault();
                void addImageFiles(files);
              }
            },
            onKeyDown: e => {
              if (mention && mentionFiles.length) {
                if (e.key === 'ArrowDown') { e.preventDefault(); setMentionIdx(i => (i + 1) % mentionFiles.length); return; }
                if (e.key === 'ArrowUp') { e.preventDefault(); setMentionIdx(i => (i - 1 + mentionFiles.length) % mentionFiles.length); return; }
                if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); attachWorkspaceFile(mentionFiles[mentionIdx]); return; }
                if (e.key === 'Escape') { e.preventDefault(); setMention(null); return; }
              }
              if (slash && matchedSlashPrompts.length) {
                if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIdx(i => (i + 1) % matchedSlashPrompts.length); return; }
                if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIdx(i => (i - 1 + matchedSlashPrompts.length) % matchedSlashPrompts.length); return; }
                if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); applySlashPrompt(matchedSlashPrompts[slashIdx]); return; }
                if (e.key === 'Escape') { e.preventDefault(); setSlash(null); return; }
              }
              if (hashMenu && matchedHashAgents.length) {
                if (e.key === 'ArrowDown') { e.preventDefault(); setHashIdx(i => (i + 1) % matchedHashAgents.length); return; }
                if (e.key === 'ArrowUp') { e.preventDefault(); setHashIdx(i => (i - 1 + matchedHashAgents.length) % matchedHashAgents.length); return; }
                if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); selectHashAgent(matchedHashAgents[hashIdx]); return; }
                if (e.key === 'Escape') { e.preventDefault(); setHashMenu(null); return; }
              }
              if (e.key === 'Escape' && (mention || slash || hashMenu)) { setMention(null); setSlash(null); setHashMenu(null); return; }
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && busy) {
                e.preventDefault();
                void handleSend('interrupt');
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend('queue');
              }
            },
          }),
          h('div', { className: 'wb-composer-bar' },
            h('div', { className: 'wb-composer-pickers' },
              h('button', {
                type: 'button',
                className: 'wb-icon-btn wb-composer-tool-btn',
                title: '上传图片（或直接 Ctrl+V 粘贴截图）',
                'aria-label': '添加图片附件',
                disabled: sending,
                onClick: () => fileInputRef.current?.click(),
              }, h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                h('rect', { x: 2.5, y: 3.5, width: 15, height: 13, rx: 2.2 }),
                h('circle', { cx: 7, cy: 8, r: 1.4 }),
                h('path', { d: 'M3.5 14.5l4-4 3 3 2.5-2.5 3.5 3.5' }))),
              h('button', {
                type: 'button',
                className: 'wb-icon-btn wb-composer-tool-btn',
                title: '引用工作区文件 (@)',
                'aria-label': '引用工作区文件',
                disabled: sending || !conv?.cwd,
                onClick: triggerMentionButton,
              }, h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                h('circle', { cx: 10, cy: 10, r: 3 }),
                h('path', { d: 'M13 10v1.2a2.1 2.1 0 0 0 4.2 0V10a7.2 7.2 0 1 0-3.2 6' }))),
              h('button', {
                type: 'button',
                className: 'wb-icon-btn wb-composer-tool-btn',
                title: '插入快捷提示词模板 (/)',
                'aria-label': '插入快捷提示词模板',
                'data-slash-trigger': '1',
                disabled: sending,
                onClick: triggerSlashButton,
              }, h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                h('path', { d: 'M12.8 4.2 7.2 15.8' }))),
              availableHashAgents.length ? h('button', {
                type: 'button',
                className: `wb-icon-btn wb-composer-tool-btn ${selectedDirectAgent ? 'active' : ''}`,
                title: '临时借用专精单轮执行 (#)',
                'aria-label': '临时借用专精单轮执行',
                'data-hash-trigger': '1',
                disabled: sending,
                onClick: triggerHashButton,
              }, h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                h('path', { d: 'M7.5 3.8 5.8 16.2M14.2 3.8l-1.7 12.4M3.8 7.6h13M3.2 12.4h13' }))) : null,
              h('span', { className: 'wb-composer-sep', 'aria-hidden': true }),
              configOptions
                ? configOptions.filter(opt => opt.type === 'select' && Array.isArray(opt.options)).map(opt =>
                    h(StudioSelect, {
                      key: opt.id,
                      variant: 'ghost',
                      placement: 'top',
                      ariaLabel: opt.name || opt.id,
                      title: opt.name || opt.id,
                      value: opt.currentValue || '',
                      options: opt.options.map(choice => ({ value: choice.value, label: choice.name || choice.value })),
                      onChange: val => void handleConfigChange(opt.id, val),
                    }))
                : h(React.Fragment, null,
                    availableModels.length ? h(StudioSelect, {
                      variant: 'ghost',
                      placement: 'top',
                      ariaLabel: '选择模型',
                      value: currentModel,
                      options: availableModels.map(m => ({ value: m.modelId, label: m.name || m.modelId })),
                      onChange: val => void handleConfigChange('model', val),
                    }) : null,
                    availableModes.length ? h(StudioSelect, {
                      variant: 'ghost',
                      placement: 'top',
                      ariaLabel: '选择权限模式',
                      value: currentMode,
                      options: availableModes.map(m => ({ value: m.id, label: m.name || m.id })),
                      onChange: val => void handleConfigChange('mode', val),
                    }) : null)),
            h('div', { className: 'wb-composer-send' },
              h('div', {
                className: `wb-ctx-meter level-${ctxMetrics.level}`,
                'data-context-meter': '1',
                'data-context-pct': ctxMetrics.pctLabel,
                title: `当前上下文窗口：${formatExactTokens(ctxMetrics.used)} / ${formatExactTokens(ctxMetrics.size)} (${ctxMetrics.pctLabel}) · 模型：${activeHubModel}`,
              },
              h(ContextRing, { pct: ctxMetrics.pct, level: ctxMetrics.level }),
              h('span', { className: 'wb-ctx-pct' }, ctxMetrics.pctLabel),
              h('span', { className: 'wb-ctx-size' }, `${ctxMetrics.usedLabel}/${ctxMetrics.sizeLabel}`)),
              h('div', { className: 'wb-quota-wrap', ref: quotaMenuRef },
                h('button', {
                  type: 'button',
                  className: `wb-quota-btn ${quotaPopoverOpen ? 'active' : ''}`,
                  'data-quota-btn': '1',
                  title: '查询当前模型与各引擎账户的剩余额度（支持 Antigravity / ChatGPT / API）',
                  onClick: () => {
                    const next = !quotaPopoverOpen;
                    setQuotaPopoverOpen(next);
                    if (next) {
                      const initTab = hubEngine === 'codex' ? 'codex' : hubEngine === 'openai' ? 'openai' : 'agy';
                      setQuotaTab(initTab);
                      void fetchQuota(initTab, !quotaByEngine[initTab]);
                    }
                  },
                },
                h(QuotaIcon),
                h('span', null, quotaLoading && !ownQuotaData ? '查询中…' : quotaBtnSummary)),
                quotaPopoverOpen ? h('div', { className: 'wb-quota-popover', 'data-quota-popover': '1', role: 'dialog', 'aria-label': '模型剩余额度' },
                  h('div', { className: 'wb-quota-pop-head' },
                    h('strong', null, quotaTab === 'codex' ? 'ChatGPT (Codex) 额度' : quotaTab === 'openai' ? 'API 账户余额' : 'Antigravity 剩余额度'),
                    h('button', {
                      type: 'button',
                      className: 'wb-btn wb-btn-subtle wb-btn-sm',
                      'data-quota-refresh': '1',
                      disabled: quotaLoading,
                      onClick: () => void fetchQuota(quotaTab, true),
                    }, quotaLoading ? '刷新中…' : '刷新')),
                  h('div', { className: 'wb-quota-tabs', role: 'tablist', 'aria-label': '切换额度引擎' },
                    [
                      { id: 'agy', label: 'Antigravity' },
                      { id: 'codex', label: 'ChatGPT' },
                      ...(hasOpenAiProviders || hubEngine === 'openai' ? [{ id: 'openai', label: 'API 余额' }] : []),
                    ].map(tab => h('button', {
                      key: tab.id,
                      type: 'button',
                      role: 'tab',
                      'aria-selected': quotaTab === tab.id,
                      'data-quota-tab': tab.id,
                      className: `wb-quota-tab ${quotaTab === tab.id ? 'active' : ''}`,
                      onClick: () => {
                        setQuotaTab(tab.id);
                        setQuotaError('');
                        if (!quotaByEngine[tab.id]) void fetchQuota(tab.id, false);
                      },
                    },
                    tab.label,
                    hubEngine === tab.id ? h('span', { className: 'wb-quota-tab-cur' }, '当前') : null))),
                  h('div', { className: 'wb-quota-pop-body' },
                    quotaError
                      ? h('div', { className: 'wb-quota-err' }, quotaError)
                      : quotaLoading && !activeQuotaData
                        ? h('div', { className: 'wb-quota-empty' }, '正在查询实时额度…')
                        : activeQuotaData?.engine === 'openai'
                          ? (activeQuotaData.unsupported
                              ? h('div', { className: 'wb-quota-empty' }, activeQuotaData.message)
                              : h('div', { className: 'wb-quota-groups' },
                                  (activeQuotaData.balances || []).map((b, i) => h('div', { key: i, className: 'wb-quota-bal-row' },
                                    h('span', { className: 'wb-quota-bal-cur' }, `${activeQuotaData.providerName || 'API'} (${b.currency})`),
                                    h('strong', { className: 'wb-quota-bal-val' }, `${b.currency === 'CNY' ? '¥' : b.currency === 'USD' ? '$' : ''}${b.totalBalance}`),
                                    h('span', { className: 'wb-quota-bal-sub' }, `赠金 ${b.grantedBalance} · 充值 ${b.toppedUpBalance}`)))))
                          : Array.isArray(activeQuotaData?.groups) && activeQuotaData.groups.length
                            ? h('div', { className: 'wb-quota-groups' },
                                activeQuotaData.groups.map(grp => h('div', { key: grp.name, className: 'wb-quota-group' },
                                  h('div', { className: 'wb-quota-group-head' },
                                    h('span', { className: 'wb-quota-group-name' }, grp.name),
                                    grp.planType ? h('span', { className: 'wb-chip' }, grp.planType.toUpperCase()) : null),
                                  grp.description && !grp.planType ? h('div', { className: 'wb-quota-group-desc' }, grp.description) : null,
                                  (grp.buckets || []).map(b => {
                                    const pct = Math.max(0, Math.min(100, Number(b.remainingPct) || 0));
                                    const lvl = pct <= 15 ? 'low' : pct <= 40 ? 'mid' : 'ok';
                                    const resetLabel = formatResetTime(b.resetTime);
                                    return h('div', { key: b.id || b.name, className: 'wb-quota-bucket' },
                                      h('div', { className: 'wb-quota-bucket-row' },
                                        h('span', null, b.name),
                                        h('strong', { className: `wb-quota-pct lvl-${lvl}` }, `${pct}%`)),
                                      h('div', { className: 'wb-quota-bar-track' },
                                        h('div', { className: `wb-quota-bar-fill lvl-${lvl}`, style: { width: `${pct}%` } })),
                                      resetLabel ? h('div', { className: 'wb-quota-reset' }, resetLabel) : null);
                                  }),
                                  grp.credits?.balance ? h('div', { className: 'wb-quota-credits' },
                                    h('span', null, '账户 Credits 余额'),
                                    h('strong', null, `$${grp.credits.balance}`)) : null)),
                                activeQuotaData.source === 'rollout'
                                  ? h('div', { className: 'wb-quota-reset' }, '注：实时服务暂不可达，当前展示最近一次本地 Codex 会话快照')
                                  : null)
                            : h('div', { className: 'wb-quota-empty' }, '暂无可用额度信息'))) : null),
              busy
                ? h(React.Fragment, null,
                    (draft.trim() || attachments.length > 0) ? h(React.Fragment, null,
                      h('button', {
                        type: 'button',
                        className: 'wb-btn wb-btn-subtle wb-btn-sm',
                        'data-steer-interrupt-btn': '1',
                        title: '立即停止当前生成并改发此消息 (Ctrl+Enter)',
                        disabled: sending,
                        onClick: () => void handleSend('interrupt'),
                      }, '打断改发'),
                      h('button', {
                        type: 'button',
                        className: 'wb-send-btn',
                        'data-steer-queue-btn': '1',
                        title: '排队补充或工具间隙热注入 (Enter)',
                        disabled: sending,
                        onClick: () => void handleSend('queue'),
                      }, sending ? '插话中…' : '插话')) : null,
                    h('button', { type: 'button', className: 'wb-stop-btn', onClick: () => void handleInterrupt() }, '停止生成'))
                : h('button', { type: 'button', className: 'wb-send-btn', disabled: sending || (!draft.trim() && !attachments.length), onClick: () => void handleSend('queue') },
                    h('span', null, sending ? '发送中…' : '发送'),
                    !sending ? h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M8 13V3M3.5 7.5 8 3l4.5 4.5' })) : null)))))),
      diffOpen ? h(DiffDrawer, {
        cwd: conv?.cwd,
        diff,
        loading: diffLoading,
        onRefresh: () => conv?.cwd && void loadDiff(conv.cwd),
        onClose: () => setDiffOpen(false),
        onDiffUpdated: next => setDiff(next),
      }) : previewTabs.length ? h(FilePreviewDrawer, {
        cwd: conv?.cwd,
        tabs: previewTabs,
        activeKey: activePreviewKey,
        onSelectTab: setActivePreviewKey,
        onCloseTab: handleClosePreviewTab,
        onOpenFile: handleOpenFile,
        onCloseAll: () => { setPreviewTabs([]); setActivePreviewKey(''); },
      }) : outlineOpen ? h(OutlineDrawer, {
        turns: turnEntriesWithDel,
        activeTurnId,
        onJumpTurn: jumpToTurn,
        onExport: () => void handleExportMarkdown('clean'),
        onClose: () => setOutlineOpen(false),
      }) : null),
    forkTarget ? h(ForkSessionModal, {
      title: '从本轮创建分叉',
      parentTitle: conv?.title || '会话',
      contextHint: forkTarget.turnIndex
        ? `从第 ${forkTarget.turnIndex} 轮结束处创建独立分支，原对话不受影响。`
        : '从本轮结束处创建独立分支，原对话不受影响。',
      snippet: forkTarget.snippet,
      suggestedName: suggestForkTitle(conv?.title || '会话', countChildForks(storeData?.store?.sessions, sessionId)),
      parentHasOrchestrator: Boolean(conv?.orchestratorEnabled || binding?.orchestratorEnabled || binding?.orchestratorId),
      parentOrchestratorName: binding?.orchestratorId
        ? (storeData?.store?.orchestrators?.[binding.orchestratorId]?.name || conv?.orchestrator?.name || '')
        : (conv?.orchestrator?.name || ''),
      onCancel: () => setForkTarget(null),
      onConfirm: handleConfirmFork,
    }) : null,
    lightbox ? h('div', { className: 'wb-lightbox', role: 'dialog', 'aria-modal': true, onClick: () => setLightbox(null) },
      h('img', { src: lightbox.dataUrl, alt: lightbox.name, onClick: e => e.stopPropagation() }),
      h('button', { type: 'button', className: 'wb-btn', onClick: () => setLightbox(null) }, '关闭预览')) : null,
  );
}
