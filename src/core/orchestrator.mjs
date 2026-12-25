import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute, win32 } from 'node:path';
import {
  BUILTIN_SPECIALIST_PRESETS,
  BUILTIN_ORCHESTRATOR_PRESETS,
  autoLayoutOrchestrator,
  buildOrchestratorHubGuide,
} from '../shared/orchestrator-shared.mjs';
import { normalizeUsage } from '../shared/token-usage.mjs';
import { safeKey } from '../storage/store.mjs';

export const P1_MAX_DELEGATION_DEPTH = 1; // 2 tiers: Hub (depth 0) -> Specialist (depth 1)

function normCwdKey(cwd) {
  const s = String(cwd || '').trim();
  if (!s) return '__global__';
  return process.platform === 'win32' ? win32.normalize(s).toLowerCase() : s.replace(/\/+$/, '');
}

export class WorkspaceWriteLock {
  constructor() {
    this.queues = new Map(); // cwdKey -> Promise tail
  }

  async runExclusive(cwd, fn, onQueued = null) {
    const key = normCwdKey(cwd);
    const prev = this.queues.get(key) || Promise.resolve();
    const isBusy = this.queues.has(key);
    if (isBusy) onQueued?.();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const nextTail = prev.then(() => gate);
    this.queues.set(key, nextTail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(key) === nextTail) {
        this.queues.delete(key);
      }
    }
  }
}

const ALLOWED_EFFORTS = new Set(['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const ALLOWED_TASK_TYPES = new Set(['general', 'quick-fix', 'feature', 'research', 'review', 'ops']);
const ALLOWED_INTENSITIES = new Set(['light', 'standard', 'heavy']);
const ALLOWED_PRIORITIES = new Set(['primary', 'secondary', 'fallback']);
const ALLOWED_EXEC_MODES = new Set(['parallel', 'sequential', 'after-code']);
const ALLOWED_REUSE_POLICIES = new Set(['inherit', 'reuse', 'ephemeral']);

export function normalizeRouteInput(input, existing = null, store = null) {
  const targetAgentId = String(input?.targetAgentId ?? existing?.targetAgentId ?? '').trim();
  if (!targetAgentId) throw new Error('连线路由必须指定目标专精 targetAgentId');
  safeKey(targetAgentId);
  const agent = store?.agents?.[targetAgentId] || null;
  const label = String(input?.label ?? existing?.label ?? agent?.name ?? '专精路由').trim().slice(0, 40) || '专精路由';
  const enabled = input?.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true);
  const rawPriority = String(input?.priority ?? existing?.priority ?? 'primary').trim();
  const priority = ALLOWED_PRIORITIES.has(rawPriority) ? rawPriority : 'primary';
  const rawExec = String(input?.executionMode ?? existing?.executionMode ?? (agent?.capability === 'write' ? 'sequential' : 'parallel')).trim();
  const executionMode = ALLOWED_EXEC_MODES.has(rawExec) ? rawExec : 'parallel';
  const rawReuse = String(input?.newSessionPolicy ?? existing?.newSessionPolicy ?? 'inherit').trim();
  const newSessionPolicy = ALLOWED_REUSE_POLICIES.has(rawReuse) ? rawReuse : 'inherit';
  const whenToUse = String(input?.whenToUse ?? existing?.whenToUse ?? '').replace(/\r\n/g, '\n').trim().slice(0, 1000);
  const whenNotToUse = String(input?.whenNotToUse ?? existing?.whenNotToUse ?? '').replace(/\r\n/g, '\n').trim().slice(0, 600);
  const notes = String(input?.notes ?? existing?.notes ?? '').replace(/\r\n/g, '\n').trim().slice(0, 800);

  const rawKeywords = input?.triggerKeywords ?? existing?.triggerKeywords ?? [];
  const triggerKeywords = (Array.isArray(rawKeywords)
    ? rawKeywords
    : String(rawKeywords || '').split(/[,，\r\n/]+/))
    .map(k => String(k || '').trim())
    .filter(Boolean)
    .slice(0, 16);

  const rawOv = (input?.override && typeof input.override === 'object') ? input.override : (existing?.override || {});
  const ovEffort = String(rawOv.reasoningEffort ?? '').trim().toLowerCase();
  const ovTimeout = rawOv.timeoutSec !== undefined && rawOv.timeoutSec !== null && rawOv.timeoutSec !== ''
    ? Math.max(20, Math.min(900, Number(rawOv.timeoutSec) || 240))
    : null;
  const override = {
    model: String(rawOv.model ?? '').trim().slice(0, 120),
    reasoningEffort: ALLOWED_EFFORTS.has(ovEffort) ? ovEffort : '',
    timeoutSec: ovTimeout,
  };

  const id = String(existing?.id || input?.id || `rt-${randomBytes(4).toString('hex')}`).trim();
  safeKey(id);

  return {
    id,
    targetAgentId,
    label,
    enabled,
    priority,
    whenToUse,
    whenNotToUse,
    triggerKeywords: [...new Set(triggerKeywords)],
    executionMode,
    newSessionPolicy,
    override,
    notes,
  };
}

export function normalizeOrchestratorInput(input, existing = null, store = null) {
  const name = String(input?.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 80) throw new Error('编排器名称须为 1–80 个字符');
  const description = String(input?.description ?? existing?.description ?? '').trim().slice(0, 400);
  const rawTaskType = String(input?.taskType ?? existing?.taskType ?? 'general').trim();
  const taskType = ALLOWED_TASK_TYPES.has(rawTaskType) ? rawTaskType : 'general';
  const rawIntensity = String(input?.intensity ?? existing?.intensity ?? 'standard').trim();
  const intensity = ALLOWED_INTENSITIES.has(rawIntensity) ? rawIntensity : 'standard';
  const hubEngine = input?.hubEngine === 'openai' ? 'openai' : (input?.hubEngine === 'agy' ? 'agy' : (existing?.hubEngine || 'agy'));
  const hubProviderId = hubEngine === 'openai'
    ? String(input?.hubProviderId ?? existing?.hubProviderId ?? Object.keys(store?.providers || {})[0] ?? '').trim()
    : '';
  const hubModel = String(input?.hubModel ?? existing?.hubModel ?? '').trim().slice(0, 120);
  const rawHubEffort = String(input?.hubReasoningEffort ?? existing?.hubReasoningEffort ?? '').trim().toLowerCase();
  const hubReasoningEffort = ALLOWED_EFFORTS.has(rawHubEffort) ? rawHubEffort : '';
  const hubSystemPrompt = String(input?.hubSystemPrompt ?? existing?.hubSystemPrompt ?? '').replace(/\r\n/g, '\n').slice(0, 16000);
  const isDefault = Boolean(input?.isDefault ?? existing?.isDefault ?? false);
  const pinned = Boolean(input?.pinned ?? existing?.pinned ?? false);

  const rawPolicy = (input?.policy && typeof input.policy === 'object') ? input.policy : (existing?.policy || {});
  const policy = {
    delegationMode: rawPolicy.delegationMode === 'hybrid' ? 'hybrid' : 'strict-delegate',
    allowWrite: rawPolicy.allowWrite !== undefined ? Boolean(rawPolicy.allowWrite) : (existing?.policy?.allowWrite ?? true),
    requireReviewStep: Boolean(rawPolicy.requireReviewStep ?? existing?.policy?.requireReviewStep ?? false),
    maxConcurrentReadonly: Math.max(1, Math.min(12, Number(rawPolicy.maxConcurrentReadonly ?? existing?.policy?.maxConcurrentReadonly ?? 4) || 4)),
    defaultTimeoutSec: Math.max(20, Math.min(900, Number(rawPolicy.defaultTimeoutSec ?? existing?.policy?.defaultTimeoutSec ?? 240) || 240)),
    summaryMaxChars: Math.max(500, Math.min(20000, Number(rawPolicy.summaryMaxChars ?? existing?.policy?.summaryMaxChars ?? 3500) || 3500)),
    sessionReuseDefault: ALLOWED_REUSE_POLICIES.has(String(rawPolicy.sessionReuseDefault || '').trim())
      ? String(rawPolicy.sessionReuseDefault).trim()
      : (existing?.policy?.sessionReuseDefault || 'reuse'),
  };

  // Routes: deduplicate by targetAgentId (2-tier hub-and-spoke keeps one rule contract per specialist)
  const incomingRoutes = Array.isArray(input?.routes) ? input.routes : (existing?.routes || []);
  const existingRouteById = new Map((existing?.routes || []).map(r => [r.id, r]));
  const existingRouteByTarget = new Map((existing?.routes || []).map(r => [r.targetAgentId, r]));
  const seenTargets = new Set();
  const routes = [];
  for (const r of incomingRoutes) {
    const tid = String(r?.targetAgentId || '').trim();
    if (!tid || seenTargets.has(tid)) continue;
    // Skip dangling deleted agents unless caller explicitly referenced one that exists
    if (store?.agents && !store.agents[tid]) continue;
    seenTargets.add(tid);
    const prev = (r.id && existingRouteById.get(r.id)) || existingRouteByTarget.get(tid) || null;
    routes.push(normalizeRouteInput(r, prev, store));
  }

  // Layout coordinates
  const rawLayout = (input?.layout && typeof input.layout === 'object') ? input.layout : (existing?.layout || {});
  const autoLay = autoLayoutOrchestrator({
    routes,
    detachedAgentIds: Array.isArray(rawLayout.detachedAgentIds) ? rawLayout.detachedAgentIds : [],
    agentsById: store?.agents || {},
  });
  const normPoint = (pt, fallback) => ({
    x: Number.isFinite(Number(pt?.x)) ? Math.round(Math.max(-2400, Math.min(2400, Number(pt.x)))) : fallback.x,
    y: Number.isFinite(Number(pt?.y)) ? Math.round(Math.max(-1800, Math.min(1800, Number(pt.y)))) : fallback.y,
  });
  const hubPos = normPoint(rawLayout.hub, autoLay.hub);
  const detachedAgentIds = [...new Set(
    (Array.isArray(rawLayout.detachedAgentIds) ? rawLayout.detachedAgentIds : [])
      .map(String)
      .filter(aid => aid && !seenTargets.has(aid) && (!store?.agents || Boolean(store.agents[aid]))),
  )].slice(0, 40);
  const nodeIds = new Set([...routes.map(r => r.targetAgentId), ...detachedAgentIds]);
  const nodes = {};
  for (const nid of nodeIds) {
    safeKey(nid);
    const rawPt = rawLayout.nodes?.[nid];
    nodes[nid] = normPoint(rawPt, autoLay.nodes[nid] || { x: 320, y: 0 });
  }

  const now = new Date().toISOString();
  const id = existing?.id || input?.id || `orch-${randomBytes(4).toString('hex')}`;
  safeKey(id);

  return {
    id,
    name,
    description,
    taskType,
    intensity,
    isDefault,
    pinned,
    hubEngine,
    hubProviderId,
    hubModel,
    hubReasoningEffort,
    hubSystemPrompt,
    policy,
    routes,
    layout: {
      hub: hubPos,
      nodes,
      detachedAgentIds,
    },
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

export function resolveEffectiveOrchestrator(store, bindingOrId = null) {
  if (!store) return null;
  const oid = typeof bindingOrId === 'string'
    ? bindingOrId.trim()
    : String(bindingOrId?.orchestratorId || '').trim();
  if (!oid) return null;
  return store.orchestrators?.[oid] || null;
}

export function matchPresetAgent(agents = [], matchSpec = {}, usedIds = new Set()) {
  const { roleHint = '', capability = 'readonly', enginePreference = [] } = matchSpec || {};
  const rolePatterns = {
    research: /(?:调研|检索|mcp|research|日志|只读|巡检|dba)/i,
    architect: /(?:架构|design|arch|分析|方案)/i,
    coder: /(?:编码|代码实现|coder|code|重型|开发)/i,
    review: /(?:审查|复审|review|把关)/i,
  };
  const pat = rolePatterns[roleHint] || null;
  const pool = agents.filter(a => a && !usedIds.has(a.id) && a.capability === capability);
  if (!pool.length) return null;
  const score = a => {
    let s = 0;
    const text = `${a.name || ''} ${a.description || ''}`;
    if (pat && pat.test(text)) s += 100;
    const engIdx = enginePreference.indexOf(a.engine);
    if (engIdx >= 0) s += 30 - engIdx * 5;
    if (a.pinned) s += 5;
    return s;
  };
  const ranked = [...pool].sort((a, b) => score(b) - score(a));
  const best = ranked[0];
  if (pat && !pat.test(`${best.name || ''} ${best.description || ''}`) && pool.length > 1) {
    // Allow fallback to best engine match of same capability
  }
  return best || null;
}

export function applyRouteOverride(agent, route = null, orchestrator = null, providers = {}) {
  const ov = route?.override || {};
  const model = (ov.model && String(ov.model).trim()) || agent.model || '';
  const reasoningEffort = (ov.reasoningEffort && String(ov.reasoningEffort).trim().toLowerCase()) || agent.reasoningEffort || '';
  const timeoutSec = (ov.timeoutSec && Number(ov.timeoutSec) >= 20)
    ? Math.min(900, Number(ov.timeoutSec))
    : (agent.timeoutSec || orchestrator?.policy?.defaultTimeoutSec || 240);
  const resolvedModel = model
    || (agent.engine === 'openai' && agent.providerId ? providers?.[agent.providerId]?.defaultModel : '')
    || 'default';
  return {
    ...agent,
    model,
    resolvedModel,
    reasoningEffort,
    timeoutSec,
  };
}

export function normalizeAgentInput(input, existing = null, store = null) {
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 80) throw new Error('专精角色名称须为 1–80 个字符');
  const engine = ['agy', 'codex', 'openai'].includes(input.engine)
    ? input.engine
    : (existing?.engine || 'openai');
  const providerId = engine === 'openai'
    ? String(input.providerId ?? existing?.providerId ?? Object.keys(store?.providers || {})[0] ?? '').trim()
    : '';
  const model = String(input.model ?? existing?.model ?? '').trim().slice(0, 120);
  const ALLOWED_EFFORTS = new Set(['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  const rawEffort = String(input.reasoningEffort ?? existing?.reasoningEffort ?? '').trim().toLowerCase();
  const reasoningEffort = ALLOWED_EFFORTS.has(rawEffort) ? rawEffort : '';
  const capability = input.capability === 'write'
    ? (engine === 'openai' ? 'readonly' : 'write')
    : (input.capability === 'readonly' ? 'readonly' : (existing?.capability || (engine === 'codex' ? 'write' : 'readonly')));
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 300);
  const systemPrompt = String(input.systemPrompt ?? existing?.systemPrompt ?? '').replace(/\r\n/g, '\n').slice(0, 16000);
  const ruleIds = Array.isArray(input.ruleIds)
    ? [...new Set(input.ruleIds.map(String).filter(Boolean))].slice(0, 20)
    : (existing?.ruleIds || []);
  const mcpServerIds = Array.isArray(input.mcpServerIds)
    ? [...new Set(input.mcpServerIds.map(String).filter(Boolean))].slice(0, 20)
    : (existing?.mcpServerIds || []);
  const allowWorkspaceRead = input.allowWorkspaceRead !== undefined
    ? Boolean(input.allowWorkspaceRead)
    : (existing?.allowWorkspaceRead ?? true);
  const outputSchemaMode = input.outputSchemaMode === 'freeform' ? 'freeform' : (input.outputSchemaMode === 'structured' ? 'structured' : (existing?.outputSchemaMode || 'structured'));
  const sessionMode = input.sessionMode === 'ephemeral' ? 'ephemeral' : (input.sessionMode === 'reuse' ? 'reuse' : (existing?.sessionMode || 'reuse'));
  const timeoutSec = Math.max(20, Math.min(900, Number(input.timeoutSec ?? existing?.timeoutSec ?? 240) || 240));
  const pinned = Boolean(input.pinned ?? existing?.pinned ?? false);
  const now = new Date().toISOString();
  const id = existing?.id || input.id || `agent-${randomBytes(4).toString('hex')}`;
  safeKey(id);

  return {
    id,
    name,
    description,
    engine,
    providerId,
    model,
    reasoningEffort,
    capability,
    ruleIds,
    systemPrompt,
    mcpServerIds,
    allowWorkspaceRead,
    outputSchemaMode,
    sessionMode,
    timeoutSec,
    // Reserved for Phase 2 nested delegation & Codex worktree isolation
    maxDepth: Number.isInteger(input.maxDepth) ? Math.max(0, Math.min(2, input.maxDepth)) : (existing?.maxDepth ?? 0),
    allowedChildAgentIds: Array.isArray(input.allowedChildAgentIds) ? input.allowedChildAgentIds.map(String) : (existing?.allowedChildAgentIds || []),
    useWorktree: Boolean(input.useWorktree ?? existing?.useWorktree ?? false),
    pinned,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

function tryParseStructuredJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = /```json\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  if (!candidate.startsWith('{')) return null;
  try {
    const obj = JSON.parse(candidate);
    if (obj && typeof obj === 'object' && typeof obj.summary === 'string') {
      return {
        summary: obj.summary,
        changedFiles: Array.isArray(obj.changedFiles) ? obj.changedFiles.map(String) : [],
        verification: typeof obj.verification === 'string' ? obj.verification : '',
        risks: Array.isArray(obj.risks) ? obj.risks.map(String) : [],
      };
    }
  } catch { /* ignore */ }
  return null;
}

function truncateForHubSummary(text, maxChars = 3500) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}\n\n…（正文已按中枢上下文预算截断，共 ${s.length} 字；完整内容保留在专精会话中）`;
}

function unwrapShellWrapper(commandStr) {
  let s = String(commandStr || '').trim();
  // Unwrap powershell / pwsh -Command "..." or -c '...'
  const psMatch = /^(?:["']?[^"'\s]*(?:powershell|pwsh)(?:\.exe)?["']?)\s+(?:-[a-zA-Z]+\s+)*(?:-(?:Command|c))\s+([\s\S]+)$/i.exec(s);
  if (psMatch) {
    s = psMatch[1].trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      s = s.slice(1, -1).trim();
    }
  }
  // Unwrap cmd /c "..."
  const cmdMatch = /^(?:["']?[^"'\s]*cmd(?:\.exe)?["']?)\s+\/[cC]\s+([\s\S]+)$/i.exec(s);
  if (cmdMatch) {
    s = cmdMatch[1].trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

const MUTATING_SHELL_RE = /\b(?:rm|del|erase|rmdir|rd|mv|move|cp|copy|mkdir|md|chmod|chown|touch|tee|remove-item|set-content|add-content|out-file|new-item|move-item|copy-item|rename-item|clear-content|invoke-webrequest|invoke-restmethod|curl|wget|start-process|stop-process|kill|npm\s+install|pnpm\s+add|pip\s+install)\b/i;

function splitShellSegmentsQuoteAware(line) {
  const s = String(line || '');
  const segments = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      buf += ch;
      if (quote === '"' && (ch === '\\' || ch === '`') && i + 1 < s.length && (s[i + 1] === ch || s[i + 1] === '"')) {
        buf += s[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ';' || ch === '|') {
      if (ch === '|' && s[i + 1] === '|') i += 1;
      const trimmed = buf.trim();
      if (trimmed) segments.push(trimmed);
      buf = '';
      continue;
    }
    if (ch === '&' && s[i + 1] === '&') {
      i += 1;
      const trimmed = buf.trim();
      if (trimmed) segments.push(trimmed);
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (quote) return null; // Fail closed on unbalanced quotes
  const tail = buf.trim();
  if (tail) segments.push(tail);
  return segments;
}

function stripQuotedStrings(seg) {
  const s = String(seg || '');
  let out = '';
  let quote = '';
  let inner = '';
  let hasUnsafeDoubleSubst = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && (ch === '\\' || ch === '`') && i + 1 < s.length && (s[i + 1] === ch || s[i + 1] === '"')) {
        inner += ch + s[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === '"' && /\$\(|`/.test(inner)) hasUnsafeDoubleSubst = true;
        out += `${quote}${quote}`;
        quote = '';
        inner = '';
      } else {
        inner += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inner = '';
      continue;
    }
    out += ch;
  }
  if (quote) return { unquoted: s, hasUnsafeDoubleSubst: true };
  return { unquoted: out, hasUnsafeDoubleSubst };
}

function isReadonlyShellSegment(seg) {
  let clean = String(seg || '').trim();
  while (clean.startsWith('(') && clean.endsWith(')')) {
    clean = clean.slice(1, -1).trim();
  }
  if (!clean || clean.startsWith('#')) return true;

  const { unquoted, hasUnsafeDoubleSubst } = stripQuotedStrings(clean);
  if (hasUnsafeDoubleSubst) return false;

  // Block file output redirection (> / >> / 1> / 2>file) and backtick command sub outside quotes; allow 2>&1 or 2>$null
  const noSafeErrRedir = unquoted.replace(/\b2>(?:&1|\$null|\/dev\/null)\b/gi, '');
  if (/(?:>>?|`)/.test(noSafeErrRedir)) return false;
  if (MUTATING_SHELL_RE.test(unquoted)) return false;
  if (/\bsed\b[^\n]*\s-i\b/i.test(unquoted)) return false;

  // Strip simple PowerShell variable assignment prefix like "$files = ..."
  const varAssignMatch = /^\$[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*([\s\S]*)$/.exec(clean);
  const rhs = varAssignMatch ? varAssignMatch[1].trim() : clean;
  if (!rhs) return true;
  // Allow pure literal variable assignments like $root = 'D:\path', $n = 100, $arr = @('a', 'b')
  if (varAssignMatch) {
    if (/^(?:'[^']*'|"[^"$`()]*"|-?\d+(?:\.\d+)?|\$true|\$false|\$null|@\(\s*(?:(?:'[^']*'|"[^"$`()]*"|-?\d+)\s*(?:,\s*(?:'[^']*'|"[^"$`()]*"|-?\d+)\s*)*)?\))$/i.test(rhs)) {
      return true;
    }
  }

  const gitMatch = /^git\b(.*)$/i.exec(rhs);
  if (gitMatch) {
    const tokens = gitMatch[1].trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === '-C' || tok === '-c' || tok === '--git-dir' || tok === '--work-tree') {
        idx += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        idx += 1;
        continue;
      }
      break;
    }
    const sub = (tokens[idx] || '').toLowerCase();
    const rest = tokens.slice(idx + 1).join(' ');
    const safeSubs = new Set(['status', 'diff', 'log', 'show', 'grep', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'cat-file', 'ls-tree', 'merge-base', 'check-ignore', 'branch', 'tag', 'for-each-ref', 'name-rev']);
    if (!safeSubs.has(sub)) return false;
    if ((sub === 'branch' || sub === 'tag') && /(?:^|\s)(?:-[dDmMf]|--delete|--move|--force)\b/.test(rest)) return false;
    if (sub === 'grep' && /(?:^|\s)(?:-O|--open-files-in-pager)\b/.test(rest)) return false;
    return true;
  }
  return /^(?:get-content|gc|get-childitem|gci|get-item|gi|get-location|gl|select-string|sls|select-object|select|measure-object|measure|where-object|where|\?|sort-object|sort|group-object|format-list|fl|format-table|ft|foreach-object|foreach|%|test-path|resolve-path|split-path|join-path|set-location|sl|push-location|pop-location|write-output|write-host|out-string|convertto-json|convertfrom-json|cd|pwd|ls|dir|cat|type|head|tail|wc|findstr|rg|grep|find|tree|where\.exe|which|echo|\$[a-zA-Z_][a-zA-Z0-9_.]*)\b/i.test(rhs);
}

const READONLY_TOOL_NAME_RE = /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|find_by_name|grep_search|glob|search_web|read_url_content|list_resources|read_resource|get_file|search_files|list_files)$/i;
const MUTATING_TOOL_NAME_RE = /(?:write_to_file|write_file|edit_file|replace_file|multi_replace|delete_file|remove_file|create_file|patch_file)/i;

export function isSafeReadonlyAgyApproval(approval) {
  if (!approval || typeof approval !== 'object') return false;
  const kind = String(approval.kind || approval.toolCall?.kind || '').toLowerCase();
  const toolName = String(approval.toolCall?.name || '').trim();
  const title = String(approval.title || approval.toolCall?.title || '').trim();
  const rawInput = approval.toolCall?.rawInput || approval.toolCall?.args || null;
  const cmd = String(rawInput?.CommandLine || rawInput?.command || rawInput?.cmd || '').trim();

  if (kind === 'edit' || kind === 'write' || kind === 'delete') return false;
  if (MUTATING_TOOL_NAME_RE.test(toolName) || MUTATING_TOOL_NAME_RE.test(title)) return false;

  if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think' || kind === 'list' || kind === 'view') {
    return true;
  }
  if (!cmd && (READONLY_TOOL_NAME_RE.test(toolName) || /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|find_by_name|grep_search|glob|search_web|read_url_content)\b/i.test(title))) {
    return true;
  }
  if (kind === 'execute' || cmd || /^(?:run_command|execute|terminal|bash|powershell)$/i.test(toolName)) {
    const commandStr = unwrapShellWrapper(cmd || title);
    if (!commandStr) return false;
    const lines = commandStr.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (!lines.length) return false;
    for (const line of lines) {
      const segments = splitShellSegmentsQuoteAware(line);
      if (!segments || !segments.length || !segments.every(isReadonlyShellSegment)) return false;
    }
    return true;
  }
  return false;
}

export function normalizeAgyModelAndEffort(model, reasoningEffort, agyRuntime = null) {
  const cleanModel = String(model || '').trim();
  const cleanEffort = String(reasoningEffort || '').trim();
  if (!cleanModel || cleanEffort) return { model: cleanModel || undefined, reasoningEffort: cleanEffort };
  const m = /^(.+?)-(low|medium|high|xhigh)$/i.exec(cleanModel);
  if (!m) return { model: cleanModel, reasoningEffort: '' };
  const baseModel = m[1];
  const inferredEffort = m[2].toLowerCase();
  const cfgModels = (agyRuntime?.defaultMeta?.configOptions || []).find(o => o?.id === 'model' && Array.isArray(o.options))?.options || [];
  const exactListed = cfgModels.some(o => String(o.value || '').toLowerCase() === cleanModel.toLowerCase());
  const baseListed = cfgModels.some(o => String(o.value || '').toLowerCase() === baseModel.toLowerCase());
  if (!exactListed && (baseListed || cfgModels.length === 0)) {
    return { model: baseModel, reasoningEffort: inferredEffort };
  }
  return { model: cleanModel, reasoningEffort: '' };
}

export class OrchestratorEngine extends EventEmitter {
  constructor({ storage, router, mcpPool } = {}) {
    super();
    this.storage = storage;
    this.router = router;
    this.mcpPool = mcpPool;
    this.writeLock = new WorkspaceWriteLock();
    this.activeRuns = new Map(); // runId -> { cancel: fn, promise: Promise, record }
    this.activeWriteByHubCwd = new Map(); // `${callerSessionId}::${normCwdKey}` -> runId
  }

  getActiveRunIds() {
    return [...this.activeRuns.keys()];
  }

  normalizeDelegationSnapshot(record) {
    if (!record || typeof record !== 'object') return record;
    const isNonTerminal = record.status === 'running'
      || record.status === 'queued'
      || record.status === 'waiting_approval'
      || record.status === 'waiting_input';
    if (!isNonTerminal) return record;
    const runKey = record.id || record.runId;
    if (runKey && this.activeRuns.has(runKey)) return record;
    return {
      ...record,
      status: 'failed',
      completedAt: record.completedAt || record.finishedAt || record.startedAt || new Date().toISOString(),
      progressText: '上次委派因重启或中断未完成',
      error: record.error || '应用重启或连接中断，上次委派任务已终止',
      staleReconciled: true,
    };
  }

  async reconcileStaleDelegations() {
    const staleIds = [];
    const nowIso = new Date().toISOString();
    await this.storage.update(store => {
      const map = store.delegations;
      if (!map || typeof map !== 'object') return;
      for (const [id, rec] of Object.entries(map)) {
        if (!rec || typeof rec !== 'object') continue;
        const isNonTerminal = rec.status === 'running'
          || rec.status === 'queued'
          || rec.status === 'waiting_approval'
          || rec.status === 'waiting_input';
        if (!isNonTerminal) continue;
        const runKey = rec.id || rec.runId || id;
        if (this.activeRuns.has(runKey) || this.activeRuns.has(id)) continue;
        map[id] = {
          ...rec,
          status: 'failed',
          completedAt: rec.completedAt || rec.finishedAt || nowIso,
          progressText: '上次委派因重启或中断未完成',
          error: rec.error || '应用重启或连接中断，上次委派任务已终止',
          staleReconciled: true,
        };
        staleIds.push(id);
      }
    });
    return { reconciled: staleIds.length, ids: staleIds };
  }

  async importPresets(presetKeys = null) {
    const wanted = Array.isArray(presetKeys) && presetKeys.length
      ? BUILTIN_SPECIALIST_PRESETS.filter(p => presetKeys.includes(p.presetKey))
      : BUILTIN_SPECIALIST_PRESETS;
    const added = [];
    const skipped = [];
    await this.storage.update(store => {
      store.agents ||= {};
      const existingNames = new Set(Object.values(store.agents).map(a => a.name));
      for (const preset of wanted) {
        if (existingNames.has(preset.name)) {
          skipped.push(preset.name);
          continue;
        }
        const agent = normalizeAgentInput(preset, null, store);
        store.agents[agent.id] = agent;
        existingNames.add(agent.name);
        added.push(agent);
      }
    });
    return { ok: true, added, skipped };
  }

  async importOrchestratorPresets(presetKeys = null) {
    const wanted = Array.isArray(presetKeys) && presetKeys.length
      ? BUILTIN_ORCHESTRATOR_PRESETS.filter(p => presetKeys.includes(p.presetKey))
      : BUILTIN_ORCHESTRATOR_PRESETS;
    const added = [];
    const skipped = [];
    await this.storage.update(store => {
      store.orchestrators ||= {};
      store.agents ||= {};
      const existingNames = new Set(Object.values(store.orchestrators).map(o => o.name));
      const allAgents = Object.values(store.agents);
      for (const preset of wanted) {
        if (existingNames.has(preset.name)) {
          skipped.push(preset.name);
          continue;
        }
        const usedIds = new Set();
        const routes = [];
        for (const pr of preset.presetRoutes || []) {
          const matched = matchPresetAgent(allAgents, pr.match, usedIds);
          if (!matched) continue;
          usedIds.add(matched.id);
          routes.push({
            targetAgentId: matched.id,
            label: pr.label,
            enabled: true,
            priority: pr.priority,
            executionMode: pr.executionMode,
            whenToUse: pr.whenToUse,
            whenNotToUse: pr.whenNotToUse,
            triggerKeywords: pr.triggerKeywords || [],
            newSessionPolicy: 'inherit',
            override: pr.override || { model: '', reasoningEffort: '', timeoutSec: null },
            notes: pr.notes || '',
          });
        }
        const layout = autoLayoutOrchestrator({ routes, detachedAgentIds: [], agentsById: store.agents });
        const hasDefault = Object.values(store.orchestrators).some(o => o.isDefault);
        const orch = normalizeOrchestratorInput({
          name: preset.name,
          description: preset.description,
          taskType: preset.taskType,
          intensity: preset.intensity,
          isDefault: hasDefault ? false : Boolean(preset.isDefault),
          hubEngine: preset.hubEngine || 'agy',
          hubModel: preset.hubModel || '',
          hubReasoningEffort: preset.hubReasoningEffort || '',
          hubSystemPrompt: preset.hubSystemPrompt || '',
          policy: preset.policy,
          routes,
          layout: { ...layout, detachedAgentIds: [] },
        }, null, store);
        store.orchestrators[orch.id] = orch;
        existingNames.add(orch.name);
        added.push(orch);
      }
    });
    return { ok: true, added, skipped };
  }

  buildHubGuideForSession(callerSessionId = '', explicitOrchestratorId = '', allowedIds = null) {
    const store = this.storage.read();
    const binding = callerSessionId ? store.sessions?.[callerSessionId] : null;
    const orch = resolveEffectiveOrchestrator(store, explicitOrchestratorId || binding);
    const providers = store.providers || {};
    const agentsById = store.agents || {};

    if (orch) {
      return buildOrchestratorHubGuide({
        orchestrator: orch,
        routes: orch.routes || [],
        agentsById,
        providersById: providers,
      });
    }

    // Legacy fallback (sessions without orchestratorId)
    const allowSet = Array.isArray(allowedIds) && allowedIds.length ? new Set(allowedIds) : null;
    const fallbackRoutes = Object.values(agentsById)
      .filter(a => !allowSet || allowSet.has(a.id))
      .map(a => ({
        id: `legacy-${a.id}`,
        targetAgentId: a.id,
        label: a.capability === 'write' ? '代码实现' : '专精协作',
        enabled: true,
        priority: 'primary',
        executionMode: a.capability === 'write' ? 'sequential' : 'parallel',
        whenToUse: a.description || '',
        whenNotToUse: '',
        triggerKeywords: [],
        override: {},
        notes: '',
      }));
    return buildOrchestratorHubGuide({
      orchestrator: null,
      routes: fallbackRoutes,
      agentsById,
      providersById: providers,
    });
  }

  listSpecialists(callerSessionId = '', allowedIds = null, explicitOrchestratorId = '') {
    const store = this.storage.read();
    const binding = callerSessionId ? store.sessions?.[callerSessionId] : null;
    const orch = resolveEffectiveOrchestrator(store, explicitOrchestratorId || binding);
    const allowSet = Array.isArray(allowedIds) && allowedIds.length ? new Set(allowedIds) : null;
    const providers = store.providers || {};
    const mcpServers = store.mcpServers || {};
    const rules = store.rules || {};

    if (orch) {
      const allowWrite = orch.policy?.allowWrite !== false;
      const priorityOrder = { primary: 0, secondary: 1, fallback: 2 };
      return [...(orch.routes || [])]
        .filter(r => r && r.enabled !== false && store.agents?.[r.targetAgentId])
        .sort((a, b) => (priorityOrder[a.priority] ?? 1) - (priorityOrder[b.priority] ?? 1))
        .map(r => {
          const base = store.agents[r.targetAgentId];
          if (!allowWrite && base.capability === 'write') return null;
          if (allowSet && !allowSet.has(base.id)) return null;
          const eff = applyRouteOverride(base, r, orch, providers);
          return {
            id: base.id,
            name: base.name,
            description: base.description,
            engine: base.engine,
            provider: base.providerId ? (providers[base.providerId]?.name || base.providerId) : base.engine,
            model: eff.resolvedModel,
            reasoningEffort: eff.reasoningEffort || undefined,
            capability: base.capability,
            mcpServers: (base.mcpServerIds || []).map(id => mcpServers[id]?.name).filter(Boolean),
            boundRules: (base.ruleIds || []).map(id => rules[id]?.title).filter(Boolean),
            orchestratorId: orch.id,
            orchestratorName: orch.name,
            routeId: r.id,
            routeLabel: r.label,
            priority: r.priority,
            executionMode: r.executionMode,
            whenToUse: r.whenToUse,
            whenNotToUse: r.whenNotToUse,
            triggerKeywords: r.triggerKeywords || [],
            notes: r.notes || '',
          };
        })
        .filter(Boolean);
    }

    return Object.values(store.agents || {})
      .filter(a => !allowSet || allowSet.has(a.id))
      .map(a => ({
        id: a.id,
        name: a.name,
        description: a.description,
        engine: a.engine,
        provider: a.providerId ? (providers[a.providerId]?.name || a.providerId) : a.engine,
        model: a.model || (a.providerId ? providers[a.providerId]?.defaultModel : '') || 'default',
        reasoningEffort: a.reasoningEffort || undefined,
        capability: a.capability,
        mcpServers: (a.mcpServerIds || []).map(id => mcpServers[id]?.name).filter(Boolean),
        boundRules: (a.ruleIds || []).map(id => rules[id]?.title).filter(Boolean),
      }));
  }

  _buildSpecialistInstructions(agent, store) {
    const parts = [];
    if (agent.systemPrompt) parts.push(agent.systemPrompt.trim());
    const boundRules = (agent.ruleIds || []).map(id => store.rules?.[id]).filter(Boolean);
    if (boundRules.length) {
      parts.push('# 角色绑定规则（必须严格遵守）');
      for (const r of boundRules) {
        parts.push(`## ${r.title}\n${r.content.trim()}`);
      }
    }
    if (agent.capability === 'readonly') {
      parts.push('# 权限边界\n当前角色处于严格只读模式，不得修改、创建或删除任何本地文件。');
    } else if (agent.capability === 'write') {
      parts.push([
        '# 专精编码执行协议（高优先级）',
        '- 你是由「中枢编排模型」直接派发的后台编码专精，收到委派即代表用户已审批授权执行。**严禁停在方案阶段或向用户索要“请回复开始编码”之类的二次确认**，除非任务简报明确要求仅做只读方案。',
        '- 若当前处于无外网沙箱（如 Codex workspace-write），执行 Maven / Gradle / npm 等构建或单测时优先使用离线/本地缓存参数（如 `mvn -o ...`），避免联网拉取元数据触发阻塞或超时。',
      ].join('\n'));
    }
    if (agent.outputSchemaMode === 'structured') {
      parts.push([
        '# 交付格式要求',
        '请以清晰、高信噪比的方式汇报结果；若方便，可在末尾附带 JSON 对象包含字段 `summary`、`changedFiles`、`verification`、`risks`。',
      ].join('\n'));
    }
    return parts.join('\n\n');
  }

  _buildTaskBrief(brief, files = [], expectedOutput = '') {
    const lines = ['# 委派任务简报', '', String(brief || '').trim()];
    if (Array.isArray(files) && files.length) {
      lines.push('', '## 相关文件范围', ...files.map(f => `- \`${f}\``));
    }
    if (expectedOutput && String(expectedOutput).trim()) {
      lines.push('', '## 期望输出重点', String(expectedOutput).trim());
    }
    return lines.join('\n');
  }

  async _upsertDelegation(record) {
    await this.storage.update(store => {
      store.delegations ||= {};
      store.delegations[record.id] = { ...(store.delegations[record.id] || {}), ...record };
    });
    this.emit('event', { type: 'delegation.updated', delegation: record });
  }

  async _bindSpecialistSession(childSessionId, { cwd = '', hubProject = '', callerSessionId = '', agent = null, runId = '' } = {}) {
    const bindingProject = hubProject || cwd;
    if (!childSessionId || !bindingProject) return;
    await this.storage.update(st => {
      st.sessions ||= {};
      const existing = st.sessions[childSessionId];
      if (!existing) {
        st.sessions[childSessionId] = {
          project: bindingProject,
          ...(cwd && cwd !== bindingProject ? { executionCwd: cwd } : {}),
          versions: st.sessions[callerSessionId]?.versions || [],
          tasks: [],
          labels: ['专精委派'],
          note: agent ? `由中枢委派给「${agent.name}」` : '由中枢委派',
          title: agent ? `[专精] ${agent.name}` : '专精委派会话',
          boundAt: new Date().toISOString(),
          delegationId: runId,
          delegatedFrom: callerSessionId || null,
        };
      } else {
        if (!existing.project && bindingProject) existing.project = bindingProject;
        if (cwd && cwd !== existing.project && !existing.executionCwd) existing.executionCwd = cwd;
        if (!existing.delegatedFrom && callerSessionId) existing.delegatedFrom = callerSessionId;
        if (!existing.delegationId && runId) existing.delegationId = runId;
      }
    });
  }

  _findReusableChildSession({ callerSessionId = '', agent = null, cwd = '' } = {}) {
    if (!callerSessionId || !agent || agent.sessionMode === 'ephemeral') return '';
    const store = this.storage.read();
    const targetCwdKey = normCwdKey(cwd);
    const candidates = Object.values(store.delegations || {})
      .filter(d => (
        d
        && d.parentSessionId === callerSessionId
        && d.agentId === agent.id
        && d.engine === agent.engine
        && d.childSessionId
        && normCwdKey(d.cwd) === targetCwdKey
        && (d.status === 'completed' || d.status === 'failed')
      ))
      .sort((a, b) => String(b.completedAt || b.startedAt || '').localeCompare(String(a.completedAt || a.startedAt || '')));

    for (const c of candidates) {
      const cid = c.childSessionId;
      if (agent.engine === 'openai' && this.router.openai) {
        const st = this.router.openai.statusFor(cid);
        if (st === 'idle' || st === 'error') return cid;
      } else if (agent.engine === 'codex' && this.router.codex) {
        if (this.router.codex.canResumeSession?.(cid)) return cid;
      } else if (agent.engine === 'agy' && this.router.agy) {
        // Only reuse Antigravity sessions that are currently idle (never collide with concurrent active runs)
        const liveBusy = [...this.activeRuns.values()].some(r => r.getChildSessionId?.() === cid);
        if (!liveBusy) {
          const st = this.router.agy.sessions?.get(cid.split(':').pop())?.state;
          if (!st || st === 'idle' || st === 'error') return cid;
        }
      }
    }
    return '';
  }

  _formatHubPayload(record, summaryMaxChars = 3500) {
    return {
      runId: record.id,
      agentId: record.agentId,
      agentName: record.agentName,
      engine: record.engine,
      model: record.model,
      capability: record.capability,
      ...(record.orchestratorId ? { orchestratorId: record.orchestratorId, orchestratorName: record.orchestratorName } : {}),
      ...(record.routeLabel ? { routeLabel: record.routeLabel } : {}),
      status: record.status,
      durationMs: record.durationMs,
      usage: record.usage || null,
      childSessionId: record.childSessionId,
      reusedSession: Boolean(record.reusedSession),
      summary: truncateForHubSummary(record.summary || '', summaryMaxChars),
      changedFiles: record.changedFiles || [],
      verification: record.verification || '',
      risks: record.risks || [],
      ...(record.error ? { error: record.error } : {}),
    };
  }

  async waitDelegation({ runId = '', waitTimeoutMs = 115_000 } = {}) {
    const cleanId = String(runId || '').trim();
    if (!cleanId) throw new Error('wait_delegation 必须提供 runId');
    const active = this.activeRuns.get(cleanId);
    if (!active) {
      const store = this.storage.read();
      const rec = store.delegations?.[cleanId];
      if (!rec) throw new Error(`未找到委派任务：${cleanId}`);
      const orch = rec.orchestratorId ? store.orchestrators?.[rec.orchestratorId] : null;
      return this._formatHubPayload(rec, orch?.policy?.summaryMaxChars || 3500);
    }
    if (waitTimeoutMs > 0) {
      let timer;
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ __stillRunning: true }), waitTimeoutMs);
      });
      try {
        const res = await Promise.race([active.promise, timeoutPromise]);
        if (res && res.__stillRunning) {
          const rec = active.record;
          return {
            runId: rec.id,
            agentId: rec.agentId,
            agentName: rec.agentName,
            engine: rec.engine,
            model: rec.model,
            capability: rec.capability,
            status: rec.status,
            elapsedMs: Date.now() - active.startedMs,
            progressText: rec.progressText || '仍在执行中…',
            childSessionId: rec.childSessionId || '',
            nextAction: `任务仍在正常执行中，请立即调用 wait_delegation({ "runId": "${rec.id}" }) 继续等待完成，切勿重复调用 delegate_task。`,
          };
        }
        return res;
      } finally {
        clearTimeout(timer);
      }
    }
    return active.promise;
  }

  async cancelDelegation(runId) {
    const active = this.activeRuns.get(runId);
    if (active?.cancel) {
      active.cancel();
      return { ok: true, cancelled: true };
    }
    return { ok: true, cancelled: false };
  }

  async delegateTask({
    callerSessionId = '',
    sessionTag = '',
    agentId,
    brief,
    files = [],
    expectedOutput = '',
    depth = 1,
    ancestorAgentIds = [],
    allowedSpecialistIds = null,
    orchestratorId = '',
    cwdOverride = '',
    newSession = false,
    waitTimeoutMs = 0,
  }) {
    if (!callerSessionId && sessionTag) {
      callerSessionId = this.router?.agy?.mcpTagToSession?.get(sessionTag) || '';
    }
    if (!agentId || typeof agentId !== 'string') throw new Error('必须指定专精角色 agentId');
    if (!brief || !String(brief).trim()) throw new Error('任务简报 brief 不能为空');

    // Phase 1 strict 2-tier guard (Hub depth 0 -> Specialist depth 1)
    if (depth > P1_MAX_DELEGATION_DEPTH) {
      throw new Error(`当前编排器处于 2 层安全模式（中枢 → 专精），已拦截第 ${depth + 1} 层嵌套委派请求`);
    }
    if (ancestorAgentIds.includes(agentId)) {
      throw new Error(`检测到环路委派（${agentId}），已安全拦截`);
    }
    if (Array.isArray(allowedSpecialistIds) && allowedSpecialistIds.length && !allowedSpecialistIds.includes(agentId)) {
      throw new Error(`当前中枢会话未授权调用专精角色「${agentId}」`);
    }

    const store = this.storage.read();
    const baseAgent = store.agents?.[agentId];
    if (!baseAgent) throw new Error(`专精角色不存在：${agentId}`);

    const callerBinding = callerSessionId ? store.sessions?.[callerSessionId] : null;
    const orch = resolveEffectiveOrchestrator(store, orchestratorId || callerBinding);
    let matchedRoute = null;
    if (orch) {
      matchedRoute = (orch.routes || []).find(r => r && r.targetAgentId === agentId) || null;
      if (!matchedRoute || matchedRoute.enabled === false) {
        throw new Error(`编排器「${orch.name}」画布未连接或已停用专精「${baseAgent.name}」（${agentId}），无法委派`);
      }
      if (orch.policy?.allowWrite === false && baseAgent.capability === 'write') {
        throw new Error(`编排器「${orch.name}」处于严格只读模式，已拦截对编码专精「${baseAgent.name}」的写入委派`);
      }
    }

    const agent = applyRouteOverride(baseAgent, matchedRoute, orch, store.providers || {});
    const summaryMaxChars = Number(orch?.policy?.summaryMaxChars) || 3500;
    const routeReuse = matchedRoute?.newSessionPolicy && matchedRoute.newSessionPolicy !== 'inherit'
      ? matchedRoute.newSessionPolicy
      : (orch?.policy?.sessionReuseDefault && orch.policy.sessionReuseDefault !== 'inherit'
          ? orch.policy.sessionReuseDefault
          : agent.sessionMode || 'reuse');
    const forceNewSession = Boolean(newSession) || routeReuse === 'ephemeral';

    let hubProject = '';
    if (callerSessionId) {
      hubProject = store.sessions?.[callerSessionId]?.project || '';
      if (!hubProject) {
        try {
          const conv = await this.router.conversation(callerSessionId);
          hubProject = conv?.cwd || '';
        } catch { /* ignore */ }
      }
    }
    const cleanOverride = typeof cwdOverride === 'string' ? cwdOverride.trim() : '';
    if (cleanOverride) {
      if (!isAbsolute(cleanOverride)) {
        throw new Error(`delegate_task 指定的目标工作区路径必须是绝对路径：${cleanOverride}`);
      }
      let isDir = false;
      try { isDir = statSync(cleanOverride).isDirectory(); } catch { isDir = false; }
      if (!isDir) {
        throw new Error(`delegate_task 指定的目标工作区目录不存在或无法访问：${cleanOverride}`);
      }
    }
    const cwd = cleanOverride || hubProject || '';

    // Anti-snowball guard: prevent the same Hub from stacking duplicate write delegations on the same repo
    const hubWriteKey = (agent.capability === 'write' && callerSessionId)
      ? `${callerSessionId}::${normCwdKey(cwd)}`
      : '';
    if (hubWriteKey && this.activeWriteByHubCwd.has(hubWriteKey)) {
      const existingRunId = this.activeWriteByHubCwd.get(hubWriteKey);
      const existingActive = this.activeRuns.get(existingRunId);
      if (existingActive) {
        return {
          runId: existingRunId,
          agentId: existingActive.record.agentId,
          agentName: existingActive.record.agentName,
          engine: existingActive.record.engine,
          model: existingActive.record.model,
          capability: existingActive.record.capability,
          status: 'already_running',
          elapsedMs: Date.now() - existingActive.startedMs,
          progressText: existingActive.record.progressText || '编码专精正在执行中…',
          childSessionId: existingActive.record.childSessionId || '',
          nextAction: `同一仓库已有编码任务（${existingRunId}）正在执行中，请调用 wait_delegation({ "runId": "${existingRunId}" }) 等待它完成，禁止重复派发新的编码任务。`,
        };
      }
      this.activeWriteByHubCwd.delete(hubWriteKey);
    }

    const runId = `del-${randomBytes(4).toString('hex')}`;
    const startedMs = Date.now();
    const resolvedModel = agent.resolvedModel || agent.model
      || (agent.engine === 'openai' && agent.providerId ? store.providers?.[agent.providerId]?.defaultModel : '')
      || 'default';

    const parentTurnId = callerSessionId ? (this.router.activeTurnIdFor?.(callerSessionId) || '') : '';
    const record = {
      id: runId,
      parentSessionId: callerSessionId || '',
      parentTurnId,
      childSessionId: '',
      childTurnId: '',
      reusedSession: false,
      cwd,
      ...(orch ? {
        orchestratorId: orch.id,
        orchestratorName: orch.name,
        orchestratorIntensity: orch.intensity,
      } : {}),
      ...(matchedRoute ? {
        routeId: matchedRoute.id,
        routeLabel: matchedRoute.label,
      } : {}),
      agentId: agent.id,
      agentName: agent.name,
      engine: agent.engine,
      model: resolvedModel,
      reasoningEffort: agent.reasoningEffort || '',
      capability: agent.capability,
      depth,
      brief: String(brief).trim().slice(0, 2000),
      files: Array.isArray(files) ? files.map(String).slice(0, 30) : [],
      status: 'running',
      progressText: '准备启动专精模型…',
      summary: '',
      changedFiles: [],
      verification: '',
      risks: [],
      usage: null,
      error: null,
      startedAt: new Date(startedMs).toISOString(),
      completedAt: null,
      durationMs: 0,
    };

    const sysInstructions = this._buildSpecialistInstructions(agent, store);
    const taskBrief = this._buildTaskBrief(brief, files, expectedOutput);

    let cancelled = false;
    let activeChildSessionId = '';

    const executeCore = async () => {
      if (cancelled) {
        throw new Error('任务已在排队阶段取消');
      }
      const reusableId = forceNewSession ? '' : this._findReusableChildSession({ callerSessionId, agent, cwd });
      record.reusedSession = Boolean(reusableId);
      record.status = 'running';
      record.progressText = reusableId
        ? `正在复用「${agent.name}」会话续跑…`
        : `正在由 ${agent.name}（${agent.engine}）执行…`;
      await this._upsertDelegation(record);

      if (agent.engine === 'openai') {
        if (!this.router.openai) throw new Error('OpenAI 兼容运行时未就绪');
        let childId = reusableId;
        if (!childId) {
          childId = await this.router.openai.create({
            cwd,
            title: `[专精] ${agent.name} · ${String(brief).replace(/\s+/g, ' ').slice(0, 32)}`,
            providerId: agent.providerId,
            model: agent.model,
            reasoningEffort: agent.reasoningEffort || '',
            systemPrompt: sysInstructions,
            mcpServerIds: agent.mcpServerIds || [],
            allowWorkspaceRead: agent.allowWorkspaceRead,
            orchestratorEnabled: false,
            isSpecialistChild: true,
          });
        }
        activeChildSessionId = childId;
        record.childSessionId = childId;
        await this._upsertDelegation(record);
        await this._bindSpecialistSession(childId, { cwd, hubProject, callerSessionId, agent, runId });

        const res = await this.router.openai.sendPrompt({
          sessionId: childId,
          prompt: taskBrief,
          wait: true,
        });
        record.childTurnId = res.turnId || '';
        if (res.status === 'failed' || res.ok === false) {
          throw new Error(res.error || `专精「${agent.name}」执行失败`);
        }
        if (res.status === 'cancelled') {
          throw new Error(`专精「${agent.name}」已取消`);
        }
        const trimmedText = String(res.text || '').trim();
        if (!trimmedText) {
          throw new Error(`专精「${agent.name}」未返回正文结论（可能因空回复提前结束）`);
        }
        const parsed = tryParseStructuredJson(trimmedText);
        return {
          childSessionId: childId,
          childTurnId: res.turnId || '',
          model: res.model || resolvedModel,
          usage: normalizeUsage(res.usage),
          summary: parsed?.summary || trimmedText,
          changedFiles: parsed?.changedFiles || [],
          verification: parsed?.verification || '',
          risks: parsed?.risks || [],
        };
      }

      if (agent.engine === 'codex') {
        if (!this.router.codex) throw new Error('Codex 运行时未就绪');
        if (!cwd) throw new Error('Codex 专精需要有效的工作区路径');
        const fullPrompt = reusableId ? taskBrief : `${sysInstructions}\n\n---\n\n${taskBrief}`;
        const res = await this.router.codex.runSpecialistTask({
          cwd,
          title: `[专精] ${agent.name} · ${String(brief).replace(/\s+/g, ' ').slice(0, 32)}`,
          prompt: fullPrompt,
          capability: agent.capability,
          model: agent.model,
          reasoningEffort: agent.reasoningEffort || '',
          mcpServerIds: agent.mcpServerIds || [],
          outputSchemaMode: agent.outputSchemaMode,
          timeoutSec: agent.timeoutSec,
          resumeSessionId: reusableId || '',
          onSessionCreated: (cid, cTurnId = '') => {
            activeChildSessionId = cid;
            record.childSessionId = cid;
            if (cTurnId) record.childTurnId = cTurnId;
            void this._upsertDelegation(record).catch(() => {});
            void this._bindSpecialistSession(cid, { cwd, hubProject, callerSessionId, agent, runId }).catch(() => {});
          },
          onProgress: p => {
            if (p?.detail) {
              record.progressText = p.detail;
              this.emit('event', { type: 'delegation.updated', delegation: { ...record } });
            }
          },
        });
        activeChildSessionId = res.childSessionId;
        return {
          childSessionId: res.childSessionId,
          childTurnId: res.childTurnId || record.childTurnId || '',
          usage: normalizeUsage(res.usage),
          summary: res.structured.summary,
          changedFiles: res.structured.changedFiles || [],
          verification: res.structured.verification || '',
          risks: res.structured.risks || [],
        };
      }

      if (agent.engine === 'agy') {
        if (!cwd) throw new Error('Antigravity 专精需要有效的工作区路径');
        const fullPrompt = reusableId ? taskBrief : `${sysInstructions}\n\n---\n\n${taskBrief}`;
        const normalizedAgy = normalizeAgyModelAndEffort(agent.model, agent.reasoningEffort, this.router.agy);
        let childId = reusableId;
        if (!childId) {
          childId = await this.router.agy.create({
            cwd,
            title: `[专精] ${agent.name} · ${String(brief).replace(/\s+/g, ' ').slice(0, 32)}`,
            model: normalizedAgy.model,
            mode: agent.capability === 'write' ? 'accept-edits' : undefined,
            reasoningEffort: normalizedAgy.reasoningEffort,
            prompt: '',
            attachMergeMcp: false,
            orchestratorEnabled: false,
          });
        }
        activeChildSessionId = childId;
        record.childSessionId = childId;
        await this._upsertDelegation(record);
        await this._bindSpecialistSession(childId, { cwd, hubProject, callerSessionId, agent, runId });

        const blockedApprovals = [];
        const donePromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.router.agy.off('event', onEv);
            record.pendingApproval = null;
            void this.router.agy.interrupt(childId);
            reject(new Error(`Antigravity 专精超时（>${agent.timeoutSec}s）`));
          }, agent.timeoutSec * 1000);
          const onEv = ev => {
            const evSessionId = ev.sessionId || ev.approval?.sessionId || ev.question?.sessionId;
            if (evSessionId !== childId) return;
            if (ev.type === 'chat.tool_call' && ev.toolCall?.title) {
              record.progressText = ev.toolCall.title;
              this.emit('event', { type: 'delegation.updated', delegation: { ...record } });
            }
            if (ev.type === 'chat.approval_request' && ev.approval) {
              const appr = ev.approval;
              const opts = Array.isArray(appr.options) ? appr.options : [];
              const allowOpt = opts.find(o => o.kind === 'allow_once') || opts.find(o => String(o.kind || '').startsWith('allow')) || opts[0];
              const denyOpt = opts.find(o => o.kind === 'reject_once') || opts.find(o => !String(o.kind || '').startsWith('allow'));
              if (isSafeReadonlyAgyApproval(appr)) {
                record.progressText = `自动放行只读权限：${String(appr.title || appr.kind || '').slice(0, 60)}`;
                this.emit('event', { type: 'delegation.updated', delegation: { ...record } });
                void this.router.agy.respondApproval({
                  requestId: appr.requestId,
                  optionId: allowOpt?.optionId || 'allow_once',
                  cancelled: false,
                }).catch(() => {});
              } else if (agent.capability === 'readonly') {
                const blockedTitle = String(appr.title || appr.toolCall?.name || appr.kind || '未知操作').slice(0, 80);
                blockedApprovals.push(blockedTitle);
                record.progressText = `已按只读边界拦截操作：${blockedTitle}`;
                this.emit('event', { type: 'delegation.updated', delegation: { ...record } });
                void this.router.agy.respondApproval({
                  requestId: appr.requestId,
                  optionId: denyOpt?.optionId || null,
                  cancelled: !denyOpt,
                }).catch(() => {});
              } else {
                record.pendingApproval = {
                  requestId: appr.requestId,
                  title: appr.title || appr.kind || '等待权限审批',
                  kind: appr.kind || 'other',
                  options: opts,
                };
                record.progressText = `等待授权：${String(appr.title || appr.kind || '').slice(0, 64)}`;
                this.emit('event', { type: 'delegation.updated', delegation: { ...record } });
              }
            }
            if (ev.type === 'chat.approval_resolved' && record.pendingApproval?.requestId === ev.requestId) {
              record.pendingApproval = null;
              record.progressText = `继续执行中（${agent.name}）…`;
              this.emit('event', { type: 'delegation.updated', delegation: { ...record } });
            }
            if (ev.type === 'chat.question_request' && ev.question?.requestId) {
              record.progressText = '专精角色尝试提问，已自动跳过以保持自主执行…';
              this.emit('event', { type: 'delegation.updated', delegation: { ...record } });
              void this.router.agy.respondQuestion({ requestId: ev.question.requestId, declined: true }).catch(() => {});
            }
            if (ev.type === 'chat.turn_end') {
              clearTimeout(timer);
              this.router.agy.off('event', onEv);
              record.pendingApproval = null;
              if (ev.status === 'failed') reject(new Error(ev.error || 'Antigravity 专精执行失败'));
              else resolve(ev);
            }
          };
          this.router.agy.on('event', onEv);
        });

        const sendRes = await this.router.agy.sendPrompt({ sessionId: childId, prompt: fullPrompt });
        if (sendRes?.turnId) {
          record.childTurnId = sendRes.turnId;
          await this._upsertDelegation(record);
        }
        const doneEv = await donePromise;
        const conv = await this.router.agy.conversation(childId);
        const turnAsst = [...(conv.messages || [])].reverse().find(m => m.role === 'assistant' && (!sendRes?.turnId || m.turnId === sendRes.turnId))
          || [...(conv.messages || [])].reverse().find(m => m.role === 'assistant');
        const lastReply = String(turnAsst?.text || '').trim();
        if (!lastReply) {
          const reason = blockedApprovals.length
            ? `Antigravity 只读专精因权限拦截提前终止（被拒操作：${blockedApprovals.slice(0, 3).join('；')}）`
            : 'Antigravity 专精未返回正文结论（可能因权限拦截或空回复提前结束）';
          throw new Error(reason);
        }
        const parsed = tryParseStructuredJson(lastReply);
        return {
          childSessionId: childId,
          childTurnId: sendRes?.turnId || record.childTurnId || '',
          model: doneEv?.model || turnAsst?.model || resolvedModel,
          usage: normalizeUsage(doneEv?.usage || turnAsst?.usage),
          summary: parsed?.summary || lastReply,
          changedFiles: parsed?.changedFiles || [],
          verification: parsed?.verification || '',
          risks: parsed?.risks || [],
        };
      }

      throw new Error(`不支持的专精引擎：${agent.engine}`);
    };

    const runTaskPromise = (async () => {
      try {
        let out;
        if (agent.capability === 'write') {
          out = await this.writeLock.runExclusive(cwd, executeCore, () => {
            if (!cancelled) {
              record.status = 'queued';
              record.progressText = '等待同工作区其他编码专精完成（写互斥锁排队中）…';
              void this._upsertDelegation(record);
            }
          });
        } else {
          out = await executeCore();
        }

        record.childSessionId = out.childSessionId;
        if (out.childTurnId) record.childTurnId = out.childTurnId;
        if (out.model) record.model = out.model;
        record.usage = normalizeUsage(out.usage);
        record.pendingApproval = null;
        record.status = cancelled ? 'cancelled' : 'completed';
        record.progressText = cancelled ? '已取消' : '已完成';
        record.summary = out.summary;
        record.changedFiles = out.changedFiles;
        record.verification = out.verification;
        record.risks = out.risks;
        record.completedAt = new Date().toISOString();
        record.durationMs = Date.now() - startedMs;
        await this._upsertDelegation(record);

        await this._bindSpecialistSession(out.childSessionId, { cwd, hubProject, callerSessionId, agent, runId });

        return this._formatHubPayload(record, summaryMaxChars);
      } catch (err) {
        if (activeChildSessionId && !record.usage) {
          try {
            const childConv = await this.router.conversation(activeChildSessionId);
            const lastAsst = [...(childConv?.messages || [])].reverse().find(m => m.role === 'assistant');
            const partialUsage = normalizeUsage(lastAsst?.usage);
            if (partialUsage) record.usage = partialUsage;
          } catch { /* ignore */ }
        }
        record.pendingApproval = null;
        record.status = cancelled ? 'cancelled' : 'failed';
        record.error = err instanceof Error ? err.message : String(err);
        record.progressText = record.error;
        record.completedAt = new Date().toISOString();
        record.durationMs = Date.now() - startedMs;
        await this._upsertDelegation(record);
        throw err;
      } finally {
        this.activeRuns.delete(runId);
        if (hubWriteKey && this.activeWriteByHubCwd.get(hubWriteKey) === runId) {
          this.activeWriteByHubCwd.delete(hubWriteKey);
        }
      }
    })();

    // Prevent unhandled rejection when caller returned early via waitTimeoutMs
    runTaskPromise.catch(() => {});

    this.activeRuns.set(runId, {
      record,
      startedMs,
      promise: runTaskPromise,
      getChildSessionId: () => activeChildSessionId,
      cancel: () => {
        cancelled = true;
        if (record.status === 'queued') {
          record.status = 'cancelled';
          record.progressText = '已取消';
          record.completedAt = new Date().toISOString();
          record.durationMs = Date.now() - startedMs;
          void this._upsertDelegation(record);
        }
        if (activeChildSessionId) {
          void this.router.interrupt(activeChildSessionId);
        }
      },
    });
    if (hubWriteKey) this.activeWriteByHubCwd.set(hubWriteKey, runId);

    if (waitTimeoutMs > 0) {
      return this.waitDelegation({ runId, waitTimeoutMs });
    }
    return runTaskPromise;
  }
}
