import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonlLines } from './jsonl.mjs';
import { readTranscriptConversation, scanLocalTranscriptSessions } from './transcript-reader.mjs';
import { readWorkspaceFileContext } from '../core/workspace-tools.mjs';
import { makeSessionKey, parseSessionKey } from '../shared/session-id.mjs';
import { normalizeUsage, inferContextWindowSize } from '../shared/token-usage.mjs';
import {
  cloneMetaValue,
  applyConfigOptionPatch,
  applyConfigPrefsOverlay,
  findConfigOption,
  orderConfigEntries,
  resolveReasoningConfigOption,
} from '../shared/session-config.mjs';

const execFileAsync = promisify(execFile);

export function resolveAgyBinary(override) {
  if (override) return override;
  if (process.env.DEV_EPOCH_AGY_BIN) return process.env.DEV_EPOCH_AGY_BIN;
  const home = homedir();
  const candidates = [
    join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
    join(home, '.local', 'bin', 'agy.exe'),
    join(home, '.local', 'bin', 'agy.cmd'),
    join(home, '.antigravity', 'bin', 'agy.exe'),
  ];
  for (const path of candidates) if (existsSync(path)) return path;
  return 'agy';
}

export function normalizeCwd(cwd) {
  if (typeof cwd !== 'string') return '';
  let out = cwd.trim();
  if (!out) return '';
  if (/^file:\/\//i.test(out)) {
    try {
      out = fileURLToPath(out);
    } catch {
      out = out.replace(/^file:\/\//i, '');
    }
  }
  if (/%[0-9A-Fa-f]{2}/.test(out)) {
    try {
      out = decodeURIComponent(out);
    } catch {
      // Keep literal percent sequences that aren't valid UTF-8 encodings (e.g. "100%done")
    }
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(out)) return out.slice(1).replaceAll('/', '\\');
  if (/^[a-zA-Z]:\//.test(out)) return out.replaceAll('/', '\\');
  return out;
}

function resolveNodeCommand() {
  // Never spawn electron.exe without ELECTRON_RUN_AS_NODE as an MCP stdio server.
  if (process.versions?.electron) return 'node';
  return process.execPath;
}

function defaultMergeMcpPath() {
  const here = fileURLToPath(new URL('../mcp/merge-mcp-server.mjs', import.meta.url));
  const built = fileURLToPath(new URL('./merge-mcp-server.mjs', import.meta.url));
  return existsSync(built) ? built : here;
}

function resolveRustMcpBinary() {
  if (process.env.DEV_EPOCH_DISABLE_RUST_MCP === '1') return '';
  if (process.env.DEV_EPOCH_RUST_MCP_BIN && existsSync(process.env.DEV_EPOCH_RUST_MCP_BIN)) {
    return process.env.DEV_EPOCH_RUST_MCP_BIN;
  }
  const baseDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(baseDir, '..', 'rust', 'target', 'release', 'epoch-mcp.exe'),
    join(baseDir, '..', '..', 'rust', 'target', 'release', 'epoch-mcp.exe'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return '';
}

function extractChunkText(update) {
  if (typeof update?.content === 'string') return update.content;
  if (update?.content?.type === 'text' && typeof update.content.text === 'string') return update.content.text;
  if (Array.isArray(update?.content)) {
    return update.content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('');
  }
  if (typeof update?.text === 'string') return update.text;
  if (typeof update?.delta === 'string') return update.delta;
  return '';
}

function extractToolText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(item => {
      if (typeof item === 'string') return item;
      if (item?.type === 'content' && item.content?.text) return item.content.text;
      if (typeof item?.text === 'string') return item.text;
      if (item?.type === 'diff') return `diff: ${item.path || ''}`;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof content?.text === 'string') return content.text;
  return '';
}

function normalizeQuestionSpec(rawQuestions = []) {
  if (!Array.isArray(rawQuestions)) return [];
  return rawQuestions.slice(0, 8).map((q, idx) => {
    const id = typeof q?.id === 'string' && q.id.trim() ? q.id.trim() : `q${idx + 1}`;
    const rawOpts = Array.isArray(q?.options) ? q.options : [];
    const options = rawOpts.map(opt => {
      if (typeof opt === 'string') return { value: opt, label: opt, description: '' };
      const label = String(opt?.label ?? opt?.name ?? opt?.title ?? opt?.value ?? '').trim();
      const value = opt?.value !== undefined ? opt.value : label;
      return { value, label: label || String(value), description: String(opt?.description || '') };
    }).filter(o => o.label);
    return {
      id,
      question: String(q?.question || q?.title || q?.label || `问题 ${idx + 1}`).trim(),
      description: String(q?.description || '').trim(),
      multiSelect: Boolean(q?.multiSelect ?? q?.is_multi_select ?? q?.isMultiSelect),
      allowCustom: q?.allowCustom !== false,
      freeTextOnly: Boolean(q?.freeTextOnly || options.length === 0),
      inputType: q?.inputType || 'string',
      required: q?.required !== false,
      options,
    };
  });
}

function elicitationSchemaToQuestions(params) {
  const schema = params?.requestedSchema || params?.schema || {};
  const props = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const requiredSet = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const entries = Object.entries(props);
  if (!entries.length) {
    return normalizeQuestionSpec([{
      id: 'response',
      question: String(params?.message || '请回复你的选择或补充信息'),
      freeTextOnly: true,
      allowCustom: true,
      required: true,
    }]);
  }
  const questions = entries.map(([key, prop]) => {
    const type = prop?.type || 'string';
    const isArray = type === 'array';
    const itemSchema = isArray ? (prop?.items || {}) : prop;
    const oneOf = Array.isArray(itemSchema?.oneOf) ? itemSchema.oneOf : Array.isArray(itemSchema?.anyOf) ? itemSchema.anyOf : null;
    const enumVals = Array.isArray(itemSchema?.enum) ? itemSchema.enum : null;
    const enumNames = Array.isArray(itemSchema?.enumNames) ? itemSchema.enumNames : [];
    let options = [];
    if (oneOf) {
      options = oneOf.map(o => ({
        value: o.const ?? o.enum?.[0] ?? o.title ?? '',
        label: String(o.title ?? o.const ?? o.enum?.[0] ?? ''),
        description: String(o.description || ''),
      }));
    } else if (enumVals) {
      options = enumVals.map((v, i) => ({
        value: v,
        label: String(enumNames[i] ?? v),
        description: '',
      }));
    } else if (type === 'boolean') {
      options = [
        { value: true, label: '是', description: '' },
        { value: false, label: '否', description: '' },
      ];
    }
    return {
      id: key,
      question: String(prop?.title || prop?.description || key),
      description: prop?.title && prop?.description ? String(prop.description) : '',
      multiSelect: isArray,
      allowCustom: type !== 'boolean',
      freeTextOnly: options.length === 0,
      inputType: isArray ? (itemSchema?.type || 'string') : type,
      required: requiredSet.size === 0 || requiredSet.has(key),
      options,
    };
  });
  return normalizeQuestionSpec(questions);
}

function mapAnswersToElicitationContent(questions, rawAnswers = {}) {
  const content = {};
  for (const q of questions) {
    const ans = rawAnswers?.[q.id];
    if (ans === undefined || ans === null) continue;
    if (q.multiSelect) {
      const list = Array.isArray(ans.selected) ? [...ans.selected] : [];
      if (typeof ans.custom === 'string' && ans.custom.trim()) list.push(ans.custom.trim());
      content[q.id] = list;
    } else if (q.freeTextOnly) {
      const val = typeof ans === 'string' ? ans : String(ans.custom ?? ans.value ?? '');
      content[q.id] = (q.inputType === 'number' || q.inputType === 'integer') && val.trim() !== '' && Number.isFinite(Number(val))
        ? Number(val)
        : val;
    } else if (typeof ans.custom === 'string' && ans.custom.trim()) {
      content[q.id] = ans.custom.trim();
    } else if (ans.value !== undefined) {
      content[q.id] = ans.value;
    } else if (Array.isArray(ans.selected) && ans.selected.length > 0) {
      content[q.id] = ans.selected[0];
    }
  }
  return content;
}

export class AgyAcpRuntime extends EventEmitter {
  constructor({
    command,
    args,
    appDataDir = process.env.DEV_EPOCH_AGY_APP_DATA_DIR || 'antigravity-cli',
    storageDir,
    mergeMcpScriptPath = defaultMergeMcpPath(),
    timeout = 30000,
    env = process.env,
    scanLocalBrain = !command,
    brainRoot = null,
    catalogTtlMs = 8000,
  } = {}) {
    super();
    this.command = resolveAgyBinary(command);
    this.appDataDir = appDataDir;
    this.args = args ?? ['acp', ...(appDataDir ? ['--app-data-dir', appDataDir] : [])];
    this.storageDir = storageDir || process.env.DEV_EPOCH_WORKBENCH_HOME || join(homedir(), '.dev-epoch-workbench');
    this.mergeMcpScriptPath = mergeMcpScriptPath;
    this.timeout = timeout;
    this.env = env;
    this.scanLocalBrain = Boolean(scanLocalBrain);
    this.brainRoot = brainRoot;
    this.catalogTtlMs = catalogTtlMs;
    this.catalogFile = join(this.storageDir, 'session-catalog.json');
    this.usageFile = join(this.storageDir, 'turn-usage.json');
    this.usageBySession = new Map();
    this.sessionMetaById = new Map(); // sessionId -> { model, contextWindow }
    this.quotaCache = null;

    this.nextId = 1;
    this.pending = new Map();
    this.ready = null;
    this.warmPromise = null;
    this.connected = false;
    this.closed = false;
    this.lastError = null;
    this.stderr = '';
    this.agentInfo = null;
    this.cachedVersion = null;
    this.agentCapabilities = null;

    // Live session registry: nativeId -> session runtime record
    this.sessions = new Map();
    // Pending permission approvals: requestId -> { requestId, rpcId, sessionKey, nativeId, toolCall, options, createdAt }
    this.pendingApprovals = new Map();
    // Pending interactive AI questions (ACP elicitation/create OR MCP ask_user_question)
    this.pendingQuestions = new Map();
    // Per-session queued follow-up prompts (mid-turn steering) & active prompt promises
    this.queuedPrompts = new Map(); // nativeId -> [{ queueId, prompt, attachments, resources, model, mode, reasoningEffort, createdAt }]
    this.activePromptPromises = new Map(); // nativeId -> Promise
    // Local HTTP bridge endpoint for interactive MCP callbacks
    this.bridgeUrl = null;
    this.bridgeToken = null;
    this.mcpTagToSession = new Map();
    // During session/load replay, collect historical turns cleanly or ignore duplicate replays when transcript is already loaded
    this.replayingSessions = new Set();
    this.ignoringReplaySessions = new Set();
    // Cached catalog metadata & in-flight deduplication
    this.catalogCache = null;
    this.catalogExpires = 0;
    this.catalogVersion = 0;
    this.diskCatalogSessions = [];
    this.listInFlight = null;
    this.listInFlightVersion = -1;
    this.loadingSessions = new Map();
    this.defaultMeta = { models: null, modes: null, configOptions: null };
    this._loadDiskCatalog();
    this._loadTurnUsageLedger();
  }

  _loadTurnUsageLedger() {
    try {
      if (!existsSync(this.usageFile)) return;
      const parsed = JSON.parse(readFileSync(this.usageFile, 'utf8'));
      const metaObj = parsed?.meta && typeof parsed.meta === 'object' ? parsed.meta : null;
      if (metaObj) {
        for (const [sid, m] of Object.entries(metaObj)) {
          if (!m || typeof m !== 'object') continue;
          const cw = m.contextWindow && Number(m.contextWindow.size) > 0
            ? { used: Math.max(0, Math.round(Number(m.contextWindow.used) || 0)), size: Math.round(Number(m.contextWindow.size)) }
            : null;
          this.sessionMetaById.set(sid, {
            model: typeof m.model === 'string' ? m.model : '',
            contextWindow: cw,
          });
        }
      }
      const sessionsObj = parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : null;
      if (!sessionsObj) return;
      for (const [sid, list] of Object.entries(sessionsObj)) {
        if (!Array.isArray(list)) continue;
        const clean = list
          .map(item => {
            const usage = normalizeUsage(item?.usage);
            if (!usage) return null;
            return {
              turnId: typeof item.turnId === 'string' ? item.turnId : '',
              turnIndex: Number.isInteger(item.turnIndex) ? item.turnIndex : -1,
              model: typeof item.model === 'string' ? item.model : '',
              usage,
              completedAt: typeof item.completedAt === 'string' ? item.completedAt : '',
            };
          })
          .filter(Boolean)
          .slice(-200);
        if (clean.length) {
          this.usageBySession.set(sid, clean);
          if (!this.sessionMetaById.has(sid)) {
            const last = clean.at(-1);
            this.sessionMetaById.set(sid, {
              model: last?.model || '',
              contextWindow: null,
            });
          }
        }
      }
    } catch {
      // Ignore corrupt or unreadable usage ledger
    }
  }

  _saveTurnUsageLedger() {
    if (this.closed) return;
    try {
      const entries = [...this.usageBySession.entries()].slice(-500);
      const sessions = Object.fromEntries(entries);
      const metaEntries = [...this.sessionMetaById.entries()].slice(-600);
      const meta = Object.fromEntries(metaEntries);
      mkdirSync(dirname(this.usageFile), { recursive: true });
      const tmp = `${this.usageFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 2, updatedAt: Date.now(), sessions, meta }, null, 2), 'utf8');
      renameSync(tmp, this.usageFile);
    } catch {
      // Non-fatal usage persistence failure
    }
  }

  _updateSessionTelemetry(rec, { model = '', contextWindow = null } = {}) {
    if (!rec?.id) return;
    const prev = this.sessionMetaById.get(rec.id) || { model: '', contextWindow: null };
    const nextModel = String(model || this._currentModelId(rec) || prev.model || '');
    const nextCw = contextWindow && contextWindow.size > 0
      ? { used: Math.max(0, Math.round(contextWindow.used || 0)), size: Math.round(contextWindow.size) }
      : prev.contextWindow;
    const changed = nextModel !== prev.model
      || nextCw?.used !== prev.contextWindow?.used
      || nextCw?.size !== prev.contextWindow?.size;
    if (!changed) return;
    this.sessionMetaById.set(rec.id, { model: nextModel, contextWindow: nextCw });
    this._saveTurnUsageLedger();
  }

  sessionTelemetry() {
    const out = {};
    for (const [sid, meta] of this.sessionMetaById.entries()) {
      out[sid] = {
        model: meta.model || '',
        contextWindow: meta.contextWindow || null,
      };
    }
    for (const rec of this.sessions.values()) {
      const prev = out[rec.id] || {};
      const model = this._currentModelId(rec) || prev.model || '';
      const cw = rec.contextWindow || prev.contextWindow || null;
      if (model || cw) out[rec.id] = { model, contextWindow: cw };
    }
    return out;
  }

  async queryQuota({ force = false } = {}) {
    if (!force && this.quotaCache && Date.now() - this.quotaCache.fetchedAt < 30_000) {
      return this.quotaCache;
    }
    const isMockNode = /^node(?:\.exe)?$/i.test(basename(this.command || ''));
    if (isMockNode) {
      const mockRes = {
        ok: true,
        engine: 'agy',
        fetchedAt: Date.now(),
        description: '模拟账户额度数据（演示/测试模式）',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
            buckets: [
              { id: 'gemini-5h', name: '5 小时剩余', window: '5h', remainingFraction: 0.72, remainingPct: 72, resetTime: new Date(Date.now() + 3 * 3600_000).toISOString(), description: '' },
              { id: 'gemini-weekly', name: '每周剩余', window: 'weekly', remainingFraction: 0.45, remainingPct: 45, resetTime: new Date(Date.now() + 72 * 3600_000).toISOString(), description: '' },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              { id: '3p-5h', name: '5 小时剩余', window: '5h', remainingFraction: 1, remainingPct: 100, resetTime: '', description: '' },
              { id: '3p-weekly', name: '每周剩余', window: 'weekly', remainingFraction: 1, remainingPct: 100, resetTime: '', description: '' },
            ],
          },
        ],
      };
      this.quotaCache = mockRes;
      return mockRes;
    }

    const { stdout } = await execFileAsync(this.command, ['usage', '--json'], {
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      shell: this.command.endsWith('.cmd') || this.command.endsWith('.bat'),
    });
    const parsed = JSON.parse(String(stdout || '{}').trim());
    const data = parsed?.command?.data || parsed?.data || {};
    const rawGroups = Array.isArray(data.groups) ? data.groups : [];
    const groups = rawGroups.map(g => ({
      name: String(g.name || 'Models'),
      description: String(g.description || ''),
      buckets: (Array.isArray(g.buckets) ? g.buckets : []).map(b => {
        const frac = Number(b.remaining_fraction ?? b.remainingFraction);
        const safeFrac = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : 0;
        return {
          id: String(b.id || b.window || ''),
          name: b.window === '5h' ? '5 小时剩余' : b.window === 'weekly' ? '每周剩余' : String(b.name || b.window || ''),
          window: String(b.window || ''),
          remainingFraction: safeFrac,
          remainingPct: Math.round(safeFrac * 100),
          resetTime: String(b.reset_time || b.resetTime || ''),
          description: String(b.description || ''),
        };
      }),
    }));
    const result = {
      ok: true,
      engine: 'agy',
      fetchedAt: Date.now(),
      description: String(data.description || ''),
      groups,
    };
    this.quotaCache = result;
    return result;
  }

  _currentModelId(rec) {
    const fromCfg = Array.isArray(rec?.configOptions)
      ? rec.configOptions.find(o => o?.id === 'model')?.currentValue
      : '';
    if (fromCfg) return String(fromCfg);
    if (rec?.models?.currentModelId) return String(rec.models.currentModelId);
    const defaultCfg = Array.isArray(this.defaultMeta?.configOptions)
      ? this.defaultMeta.configOptions.find(o => o?.id === 'model')?.currentValue
      : '';
    return String(defaultCfg || this.defaultMeta?.models?.currentModelId || '');
  }

  _recordTurnUsage(rec, turnId, usage, model = '') {
    const norm = normalizeUsage(usage);
    if (!rec?.id || !norm) return;
    const turnIndex = rec.turns.findIndex(t => t.id === turnId);
    const list = [...(this.usageBySession.get(rec.id) || [])];
    const entry = {
      turnId: String(turnId || ''),
      turnIndex: turnIndex >= 0 ? turnIndex : Math.max(0, rec.turns.length - 1),
      model: String(model || ''),
      usage: norm,
      completedAt: new Date().toISOString(),
    };
    const existingIdx = list.findIndex(e => (entry.turnId && e.turnId === entry.turnId) || (entry.turnIndex >= 0 && e.turnIndex === entry.turnIndex));
    if (existingIdx >= 0) list[existingIdx] = entry;
    else list.push(entry);
    this.usageBySession.set(rec.id, list.slice(-200));
    const prevMeta = this.sessionMetaById.get(rec.id) || { model: '', contextWindow: null };
    const effectiveModel = String(model || prevMeta.model || '');
    const effectiveCw = rec.contextWindow && rec.contextWindow.size > 0
      ? rec.contextWindow
      : prevMeta.contextWindow || {
          used: Math.min(norm.totalTokens, inferContextWindowSize('agy', effectiveModel)),
          size: inferContextWindowSize('agy', effectiveModel),
        };
    this.sessionMetaById.set(rec.id, { model: effectiveModel, contextWindow: effectiveCw });
    this._saveTurnUsageLedger();
  }

  _hydrateTurnUsages(rec) {
    if (!rec?.id) return;
    const savedMeta = this.sessionMetaById.get(rec.id);
    if (savedMeta?.contextWindow && !rec.contextWindow) {
      rec.contextWindow = savedMeta.contextWindow;
    }
    const saved = this.usageBySession.get(rec.id);
    if (!saved?.length) return;
    const usedSaved = new Set();
    const assistantByTurn = new Map();
    for (const m of rec.messages || []) {
      if (m.role === 'assistant' && m.turnId) {
        const list = assistantByTurn.get(m.turnId) || [];
        list.push(m);
        assistantByTurn.set(m.turnId, list);
      }
    }
    const orderedTurns = rec.turns || [];
    for (let idx = 0; idx < orderedTurns.length; idx += 1) {
      const turn = orderedTurns[idx];
      if (!turn) continue;
      const msgs = assistantByTurn.get(turn.id) || [];
      if (!msgs.length) continue;
      const already = normalizeUsage(turn.usage || msgs.at(-1)?.usage);
      if (already) continue;

      let matchIdx = saved.findIndex((e, i) => !usedSaved.has(i) && e.turnId && e.turnId === turn.id);
      if (matchIdx < 0) {
        matchIdx = saved.findIndex((e, i) => !usedSaved.has(i) && e.turnIndex === idx);
      }
      if (matchIdx < 0) {
        const msgTime = Date.parse(msgs.at(-1)?.time || turn.startedAt || 0) || 0;
        if (msgTime > 0) {
          matchIdx = saved.findIndex((e, i) => {
            if (usedSaved.has(i) || !e.completedAt) return false;
            const diff = Math.abs((Date.parse(e.completedAt) || 0) - msgTime);
            return diff <= 90_000;
          });
        }
      }
      if (matchIdx >= 0) {
        usedSaved.add(matchIdx);
        const found = saved[matchIdx];
        turn.usage = found.usage;
        if (found.model) turn.model = found.model;
        for (const m of msgs) {
          m.usage = found.usage;
          if (found.model && !m.model) m.model = found.model;
        }
      }
    }
  }

  _loadDiskCatalog() {
    try {
      if (!existsSync(this.catalogFile)) return;
      const parsed = JSON.parse(readFileSync(this.catalogFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      if (typeof parsed.agentVersion === 'string' && parsed.agentVersion) {
        this.cachedVersion = parsed.agentVersion;
      }
      if (parsed.defaultMeta && typeof parsed.defaultMeta === 'object') {
        if (!this.defaultMeta.models && parsed.defaultMeta.models) this.defaultMeta.models = parsed.defaultMeta.models;
        if (!this.defaultMeta.modes && parsed.defaultMeta.modes) this.defaultMeta.modes = parsed.defaultMeta.modes;
        if (!this.defaultMeta.configOptions && parsed.defaultMeta.configOptions) this.defaultMeta.configOptions = parsed.defaultMeta.configOptions;
      }
      if (Array.isArray(parsed.sessions)) {
        const now = Date.now();
        this.diskCatalogSessions = parsed.sessions
          .filter(s => s && typeof s.id === 'string' && s.ref?.nativeId)
          .map(s => ({
            id: s.id,
            ref: { provider: 'agy', hostId: s.ref.hostId || 'local', nativeId: String(s.ref.nativeId) },
            cwd: normalizeCwd(s.cwd || ''),
            title: typeof s.title === 'string' && s.title ? s.title : '未命名对话',
            createdAt: Number(s.createdAt) || 0,
            updatedAt: Number(s.updatedAt) || 0,
            persisted: true,
            state: 'idle',
            checkedAt: now,
            nativeForkFrom: typeof s.nativeForkFrom === 'string' ? s.nativeForkFrom : null,
            cached: true,
          }));
      }
    } catch {
      // Ignore corrupt or unreadable cache; live session/list will rebuild it.
    }
  }

  _saveDiskCatalog(sessions) {
    if (this.closed) return;
    const cleanSessions = (sessions || [])
      .filter(s => s && typeof s.id === 'string' && s.ref?.nativeId)
      .map(s => ({
        id: s.id,
        ref: { provider: 'agy', hostId: s.ref.hostId || 'local', nativeId: String(s.ref.nativeId) },
        cwd: normalizeCwd(s.cwd || ''),
        title: s.title || '未命名对话',
        createdAt: Number(s.createdAt) || 0,
        updatedAt: Number(s.updatedAt) || 0,
        nativeForkFrom: s.nativeForkFrom || null,
      }));
    this.diskCatalogSessions = cleanSessions.map(s => ({
      ...s,
      persisted: true,
      state: 'idle',
      checkedAt: Date.now(),
      cached: true,
    }));
    const payload = {
      version: 1,
      updatedAt: Date.now(),
      agentVersion: this.agentInfo?.version || this.cachedVersion || null,
      defaultMeta: this.defaultMeta,
      sessions: cleanSessions,
    };
    try {
      mkdirSync(dirname(this.catalogFile), { recursive: true });
      const tmp = `${this.catalogFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmp, this.catalogFile);
    } catch {
      // Non-fatal cache write failure
    }
  }

  _upsertDiskCatalogEntry(rec) {
    if (!rec || this.closed) return;
    const base = this.catalogCache?.sessions?.length ? this.catalogCache.sessions : this.diskCatalogSessions;
    const byId = new Map(base.map(s => [s.id, s]));
    const existing = byId.get(rec.id);
    byId.set(rec.id, {
      id: rec.id,
      ref: { provider: 'agy', hostId: 'local', nativeId: rec.nativeId },
      cwd: rec.cwd || existing?.cwd || '',
      title: rec.title || existing?.title || '未命名对话',
      createdAt: existing?.createdAt || rec.createdAt || Date.now(),
      updatedAt: Math.max(existing?.updatedAt || 0, rec.updatedAt || Date.now()),
      nativeForkFrom: existing?.nativeForkFrom || null,
    });
    const merged = [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    this._saveDiskCatalog(merged);
  }

  _findCachedSession(key) {
    return this.catalogCache?.sessions?.find(s => s.id === key)
      || this.diskCatalogSessions.find(s => s.id === key)
      || null;
  }

  _mergeWithLiveSessions(baseSessions) {
    const byId = new Map();
    const now = Date.now();
    for (const s of baseSessions || []) {
      byId.set(s.id, { ...s, checkedAt: now });
    }
    for (const rec of this.sessions.values()) {
      const existing = byId.get(rec.id);
      byId.set(rec.id, {
        id: rec.id,
        ref: { provider: 'agy', hostId: 'local', nativeId: rec.nativeId },
        cwd: rec.cwd || existing?.cwd || '',
        title: rec.titleExplicit ? rec.title : (rec.title || existing?.title || '未命名对话'),
        createdAt: existing?.createdAt || rec.createdAt,
        updatedAt: Math.max(existing?.updatedAt || 0, rec.updatedAt),
        persisted: true,
        state: rec.state,
        checkedAt: now,
        nativeForkFrom: existing?.nativeForkFrom || null,
      });
    }
    return [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async _fastLocalCatalog() {
    let base = this.diskCatalogSessions;
    if (!base.length && this.scanLocalBrain) {
      base = await scanLocalTranscriptSessions(this.appDataDir, this.brainRoot);
      if (base.length) this.diskCatalogSessions = base;
    }
    const sessions = this._mergeWithLiveSessions(base);
    return {
      sessions,
      warming: !this.connected && Boolean(this.ready || this.warmPromise),
      partial: false,
      warning: null,
    };
  }

  warmStart() {
    if (this.closed) return Promise.resolve();
    if (this.connected) {
      if (!this.catalogCache || Date.now() >= this.catalogExpires) {
        return this.list({ force: true, waitForConnect: true }).then(res => {
          if (!this.closed) this.emit('event', { type: 'catalog.updated', count: res.sessions.length, checkedAt: Date.now() });
        }).catch(() => {});
      }
      return Promise.resolve();
    }
    if (this.warmPromise) return this.warmPromise;
    this.warmPromise = (async () => {
      try {
        await this.connect();
        if (this.closed) return;
        const res = await this.list({ force: true, waitForConnect: true });
        if (!this.closed) {
          this.emit('event', { type: 'catalog.updated', count: res.sessions.length, checkedAt: Date.now() });
        }
      } catch (err) {
        if (!this.closed) {
          this.lastError = err?.message || String(err);
          this.emit('event', { type: 'engine.status', engine: 'agy', connected: false, connecting: false, error: this.lastError });
        }
      } finally {
        this.warmPromise = null;
      }
    })();
    return this.warmPromise;
  }

  get capabilities() {
    const sc = this.agentCapabilities?.sessionCapabilities || this.agentCapabilities?.session_capabilities || {};
    return {
      provider: 'agy',
      hostId: 'local',
      list: true,
      read: true,
      create: true,
      rename: true,
      // Native fork supports latest turn; historical turn-N fork falls back transparently to soft snapshot fork
      fork: sc.fork ? 'hybrid' : 'soft',
      open: 'native',
      liveStatus: true,
      initialMessageRequired: false,
      chat: true,
    };
  }

  setBridgeEndpoint({ url, token } = {}) {
    this.bridgeUrl = url || null;
    this.bridgeToken = token || null;
  }

  setSessionMetaLookup(fn) {
    this.sessionMetaLookup = typeof fn === 'function' ? fn : null;
  }

  setSessionConfigLookup(fn) {
    this.sessionConfigLookup = typeof fn === 'function' ? fn : null;
  }

  setSessionTitleLookup(fn) {
    this.sessionTitleLookup = typeof fn === 'function' ? fn : null;
  }

  _applyPreferredTitle(rec) {
    if (!rec?.id || !this.sessionTitleLookup) return false;
    let pref = '';
    try {
      pref = String(this.sessionTitleLookup(rec.id) || '').trim();
    } catch { /* ignore */ }
    if (!pref) return false;
    rec.title = pref;
    rec.titleExplicit = true;
    return true;
  }

  _effectiveConfigPrefs(rec) {
    let stored = null;
    try {
      stored = rec?.id ? this.sessionConfigLookup?.(rec.id) : null;
    } catch { /* ignore */ }
    const merged = {
      ...(stored && typeof stored === 'object' ? stored : {}),
      ...(rec?.desiredConfig && typeof rec.desiredConfig === 'object' ? rec.desiredConfig : {}),
    };
    return Object.keys(merged).length ? merged : null;
  }

  _setDesiredConfig(rec, configId, value) {
    if (!rec || !configId || value === undefined || value === null) return;
    rec.desiredConfig ||= {};
    rec.desiredConfig[String(configId)] = String(value);
  }

  _getPublicMeta(rec) {
    const prefs = this._effectiveConfigPrefs(rec);
    return prefs
      ? applyConfigPrefsOverlay({ models: rec?.models, modes: rec?.modes, configOptions: rec?.configOptions }, prefs)
      : {
          models: cloneMetaValue(rec?.models),
          modes: cloneMetaValue(rec?.modes),
          configOptions: cloneMetaValue(rec?.configOptions),
        };
  }

  getDesiredConfig(sessionId) {
    try {
      const parsed = parseSessionKey(sessionId);
      const rec = this.sessions.get(parsed.nativeId);
      return rec?.desiredConfig ? { ...rec.desiredConfig } : null;
    } catch {
      return null;
    }
  }

  _isOrchestratorEnabled(rec) {
    if (rec?.orchestratorEnabled || rec?.orchestratorId) return true;
    if (!rec?.id) return false;
    try {
      const meta = this.sessionMetaLookup?.(rec.id);
      if (meta?.orchestratorEnabled || meta?.orchestratorId) {
        rec.orchestratorEnabled = true;
        if (meta?.orchestratorId) rec.orchestratorId = meta.orchestratorId;
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  mcpServersPayload(attachMergeMcp = false, sessionTag = null, orchestratorEnabled = false) {
    const enableInteractiveMcp = Boolean(this.bridgeUrl && this.bridgeToken);
    if ((!attachMergeMcp && !enableInteractiveMcp) || !this.mergeMcpScriptPath || !existsSync(this.mergeMcpScriptPath)) return [];
    const env = [{ name: 'DEV_EPOCH_WORKBENCH_HOME', value: this.storageDir }];
    if (enableInteractiveMcp) {
      env.push({ name: 'DEV_EPOCH_BRIDGE_URL', value: this.bridgeUrl });
      env.push({ name: 'DEV_EPOCH_BRIDGE_TOKEN', value: this.bridgeToken });
      if (sessionTag) env.push({ name: 'DEV_EPOCH_SESSION_TAG', value: sessionTag });
      if (orchestratorEnabled) env.push({ name: 'DEV_EPOCH_ORCHESTRATOR', value: '1' });
    }
    const useRustMcp = this.mergeMcpScriptPath === defaultMergeMcpPath() && resolveRustMcpBinary();
    return [
      {
        name: 'dev_epoch',
        command: useRustMcp ? useRustMcp : resolveNodeCommand(),
        args: useRustMcp ? ['merge'] : [this.mergeMcpScriptPath],
        env,
      },
    ];
  }

  async connect() {
    if (this.connected && this.child && !this.child.killed) return;
    this.closed = false;
    if (this.ready) return this.ready;
    this.ready = this._start();
    try {
      await this.ready;
    } catch (error) {
      this.lastError = error.message;
      this.ready = null;
      throw error;
    }
  }

  async _start() {
    this.stderr = '';
    this.lastError = null;
    const child = spawn(this.command, this.args, {
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: this.command.endsWith('.cmd') || this.command.endsWith('.bat'),
    });
    this.child = child;
    child.on('error', err => {
      if (this.child !== child) return;
      this._onDisconnect(err);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this._onDisconnect(new Error(`Antigravity CLI 进程已退出 (${code ?? signal ?? 'signal'})`));
    });
    child.stderr.on('data', chunk => {
      if (this.child !== child) return;
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-6000);
    });
    this._readLoop(child.stdout, child).catch(err => {
      if (this.child !== child) return;
      this._onDisconnect(err);
    });

    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'dev-epoch-workbench', title: '开发迭代工作台', version: '0.1.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
    });
    if (this.closed || this.child !== child) return;
    this.agentInfo = init?.agentInfo || { name: 'Antigravity ACP Server', version: 'unknown' };
    if (this.agentInfo?.version) this.cachedVersion = this.agentInfo.version;
    this.agentCapabilities = init?.agentCapabilities || {};
    this.connected = true;
    this.emit('event', { type: 'engine.status', engine: 'agy', connected: true, connecting: false, agentInfo: this.agentInfo });
  }

  async _readLoop(stream, child) {
    for await (const line of jsonlLines(stream)) {
      if (this.child !== child) break;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!msg || typeof msg !== 'object') continue;

      if (msg.id !== undefined && !msg.method && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || 'ACP 请求失败');
          err.code = msg.error.code;
          err.data = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      } else if (msg.method && msg.id !== undefined) {
        this._handleAgentRequest(msg);
      } else if (msg.method) {
        this._handleNotification(msg);
      }
    }
  }

  _write(packet) {
    if (!this.child?.stdin?.writable) throw new Error('Antigravity CLI 连接不可用');
    this.child.stdin.write(JSON.stringify(packet) + '\n');
  }

  request(method, params = {}, { timeout = this.timeout } = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = timeout > 0 ? setTimeout(() => {
        this.pending.delete(id);
        const err = new Error(`Antigravity CLI 接口超时：${method}`);
        err.code = 'TIMEOUT';
        reject(err);
      }, timeout) : null;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    this._write({ jsonrpc: '2.0', method, params });
  }

  _ensureSession(nativeId, init = {}) {
    const cleanCwd = normalizeCwd(init.cwd || '');
    let rec = this.sessions.get(nativeId);
    if (!rec) {
      rec = {
        nativeId,
        id: makeSessionKey('agy', nativeId),
        cwd: cleanCwd,
        title: init.title || '',
        titleExplicit: Boolean(init.titleExplicit),
        attachMergeMcp: Boolean(init.attachMergeMcp),
        createdAt: init.createdAt || Date.now(),
        updatedAt: init.updatedAt || Date.now(),
        state: 'idle',
        loaded: Boolean(init.loaded),
        models: cloneMetaValue(init.models || this.defaultMeta.models || null),
        modes: cloneMetaValue(init.modes || this.defaultMeta.modes || null),
        configOptions: cloneMetaValue(init.configOptions || this.defaultMeta.configOptions || null),
        desiredConfig: init.desiredConfig ? { ...init.desiredConfig } : {},
        messages: [],
        turns: [],
        activeTurnId: null,
        toolCalls: new Map(),
      };
      this.sessions.set(nativeId, rec);
    } else {
      if (cleanCwd) rec.cwd = cleanCwd;
      if (init.title && (!rec.titleExplicit || init.titleExplicit)) rec.title = init.title;
      if (init.titleExplicit) rec.titleExplicit = true;
      if (init.attachMergeMcp) rec.attachMergeMcp = true;
      if (init.models) rec.models = cloneMetaValue(init.models);
      if (init.modes) rec.modes = cloneMetaValue(init.modes);
      if (init.configOptions) rec.configOptions = cloneMetaValue(init.configOptions);
      if (init.loaded) rec.loaded = true;
    }
    this._applyPreferredTitle(rec);
    if (init.models) this.defaultMeta.models = cloneMetaValue(init.models);
    if (init.modes) this.defaultMeta.modes = cloneMetaValue(init.modes);
    if (init.configOptions) this.defaultMeta.configOptions = cloneMetaValue(init.configOptions);
    return rec;
  }

  _setSessionState(rec, state, detail = null) {
    rec.state = state;
    rec.updatedAt = Date.now();
    this.emit('event', {
      type: 'session.status',
      sessionId: rec.id,
      state,
      detail,
      checkedAt: rec.updatedAt,
    });
  }

  _ensureTurn(rec, turnId) {
    const id = turnId || rec.activeTurnId || `turn-${rec.turns.length + 1}`;
    let turn = rec.turns.find(t => t.id === id);
    if (!turn) {
      turn = { id, status: this.replayingSessions.has(rec.nativeId) ? 'completed' : 'inProgress', startedAt: new Date().toISOString() };
      rec.turns.push(turn);
    }
    rec.activeTurnId = turn.id;
    return turn;
  }

  _appendMessageDelta(rec, role, channel, text) {
    if (!text) return;
    const replaying = this.replayingSessions.has(rec.nativeId);
    const turn = role === 'user' && replaying
      ? this._ensureTurn(rec, `turn-${rec.turns.length + 1}`)
      : this._ensureTurn(rec);
    const last = rec.messages.at(-1);
    let msg;
    if (last && last.role === role && last.turnId === turn.id) {
      msg = last;
    } else {
      msg = {
        seq: rec.messages.length + 1,
        itemId: `${turn.id}-${role}-${rec.messages.length + 1}`,
        turnId: turn.id,
        turnStatus: turn.status,
        role,
        text: '',
        thinking: '',
        toolCalls: [],
        activities: [],
        time: new Date().toISOString(),
        canFork: turn.status === 'completed',
      };
      rec.messages.push(msg);
    }
    const nowIso = new Date().toISOString();
    msg.activities = msg.activities || [];
    if (channel === 'thinking') {
      msg.thinking = (msg.thinking || '') + text;
      const lastAct = msg.activities[msg.activities.length - 1];
      if (lastAct && lastAct.kind === 'thought') {
        lastAct.text += text;
        lastAct.endedAt = nowIso;
      } else {
        msg.activities.push({ kind: 'thought', text, startedAt: nowIso, endedAt: nowIso });
      }
    } else {
      const lastAct = msg.activities[msg.activities.length - 1];
      if (role === 'assistant') {
        if (lastAct && lastAct.kind === 'text') {
          lastAct.text += text;
          lastAct.endedAt = nowIso;
          msg.text = (msg.text || '') + text;
        } else {
          const needsBreak = Boolean(msg.text && lastAct && !msg.text.endsWith('\n\n') && !text.startsWith('\n'));
          msg.text = (msg.text || '') + (needsBreak ? `\n\n${text}` : text);
          msg.activities.push({ kind: 'text', text, startedAt: nowIso, endedAt: nowIso });
        }
      } else {
        msg.text = (msg.text || '') + text;
      }
    }

    if (!rec.title && role === 'user' && msg.text.trim()) {
      rec.title = msg.text.trim().replace(/\s+/g, ' ').slice(0, 80);
    }
    rec.updatedAt = Date.now();
    if (!replaying) {
      this.emit('event', {
        type: 'chat.delta',
        sessionId: rec.id,
        turnId: turn.id,
        itemId: msg.itemId,
        role,
        channel,
        text,
        at: nowIso,
      });
    }
  }

  _upsertToolCall(rec, update) {
    const replaying = this.replayingSessions.has(rec.nativeId);
    const turn = this._ensureTurn(rec);
    const nowIso = new Date().toISOString();
    const callId = update.toolCallId || update.tool_call_id || `tool-${Date.now()}`;
    const prev = rec.toolCalls.get(callId) || {
      callId,
      turnId: turn.id,
      name: update.title || update.kind || '工具调用',
      title: update.title || update.kind || '工具调用',
      kind: update.kind || 'other',
      status: 'pending',
      input: null,
      output: '',
      startedAt: nowIso,
    };
    const nextStatus = update.status || prev.status;
    const isFinished = nextStatus === 'completed' || nextStatus === 'failed';
    const next = {
      ...prev,
      title: update.title || prev.title,
      name: update.title || prev.name,
      kind: update.kind || prev.kind,
      status: nextStatus,
      input: update.rawInput ?? update.raw_input ?? prev.input,
      output: extractToolText(update.content) || (update.rawOutput != null ? JSON.stringify(update.rawOutput).slice(0, 2000) : prev.output),
      startedAt: prev.startedAt || nowIso,
      ...(isFinished ? { endedAt: prev.endedAt || nowIso } : {}),
    };
    rec.toolCalls.set(callId, next);

    // Attach to latest assistant message in this turn so reload preserves tool cards
    let assistantMsg = rec.messages.findLast(m => m.role === 'assistant' && m.turnId === turn.id);
    if (!assistantMsg) {
      assistantMsg = {
        seq: rec.messages.length + 1,
        itemId: `${turn.id}-assistant-${rec.messages.length + 1}`,
        turnId: turn.id,
        turnStatus: turn.status,
        role: 'assistant',
        text: '',
        thinking: '',
        toolCalls: [],
        activities: [],
        time: nowIso,
        canFork: turn.status === 'completed',
      };
      rec.messages.push(assistantMsg);
    }
    assistantMsg.toolCalls = assistantMsg.toolCalls || [];
    assistantMsg.activities = assistantMsg.activities || [];
    const idx = assistantMsg.toolCalls.findIndex(tc => tc.callId === callId);
    if (idx >= 0) {
      assistantMsg.toolCalls[idx] = next;
      if (isFinished) {
        const act = assistantMsg.activities.find(a => a.kind === 'tool' && a.callId === callId);
        if (act && !act.endedAt) act.endedAt = nowIso;
      }
    } else {
      assistantMsg.toolCalls.push(next);
      assistantMsg.activities.push({ kind: 'tool', callId, startedAt: nowIso, ...(isFinished ? { endedAt: nowIso } : {}) });
    }

    if (!replaying) {
      this.emit('event', {
        type: 'chat.tool_call',
        sessionId: rec.id,
        turnId: turn.id,
        toolCall: next,
      });
    }
  }

  _handleNotification(msg) {
    if (msg.method !== 'session/update') return;
    const params = msg.params || {};
    const nativeId = params.sessionId || params.session_id;
    const update = params.update;
    if (!nativeId || !update) return;
    const rec = this._ensureSession(nativeId);
    const kind = update.sessionUpdate || update.session_update || update.type;

    if (this.ignoringReplaySessions.has(nativeId) && ['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(kind)) {
      return;
    }

    if (kind === 'user_message_chunk') {
      this._appendMessageDelta(rec, 'user', 'text', extractChunkText(update));
    } else if (kind === 'agent_message_chunk') {
      this._appendMessageDelta(rec, 'assistant', 'text', extractChunkText(update));
    } else if (kind === 'agent_thought_chunk') {
      this._appendMessageDelta(rec, 'assistant', 'thinking', extractChunkText(update));
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      this._upsertToolCall(rec, update);
    } else if (kind === 'session_info_update') {
      this._applyPreferredTitle(rec);
      if (update.title && !rec.titleExplicit) {
        rec.title = update.title;
        this.emit('event', { type: 'chat.meta', sessionId: rec.id, title: rec.title });
      }
      if (update.updatedAt) rec.updatedAt = Date.parse(update.updatedAt) || Date.now();
    } else if (kind === 'current_mode_update') {
      if (rec.modes && (update.currentModeId || update.modeId)) {
        rec.modes = { ...cloneMetaValue(rec.modes), currentModeId: update.currentModeId || update.modeId };
      }
      this.emit('event', { type: 'chat.meta', sessionId: rec.id, ...this._getPublicMeta(rec) });
    } else if (kind === 'config_option_update') {
      if (Array.isArray(update.configOptions)) rec.configOptions = cloneMetaValue(update.configOptions);
      this.emit('event', { type: 'chat.meta', sessionId: rec.id, ...this._getPublicMeta(rec) });
    } else if (kind === 'usage_update') {
      const used = Number(update.used);
      const size = Number(update.size);
      if (Number.isFinite(used) || Number.isFinite(size)) {
        rec.contextWindow = {
          used: Number.isFinite(used) && used >= 0 ? Math.round(used) : 0,
          size: Number.isFinite(size) && size > 0 ? Math.round(size) : 0,
        };
        if (rec.contextWindow.size > 0 && rec.contextWindow.used > 0) {
          this._updateSessionTelemetry(rec, { contextWindow: rec.contextWindow });
        }
        this.emit('event', { type: 'chat.meta', sessionId: rec.id, contextWindow: rec.contextWindow });
      }
    }
  }

  _handleAgentRequest(msg) {
    if (msg.method === 'session/request_permission') {
      const params = msg.params || {};
      const rawSessionId = params.sessionId || params.session_id || '';
      const rec = rawSessionId
        ? this._ensureSession(rawSessionId)
        : [...this.sessions.values()].find(s => s.state === 'running' || s.state === 'waiting_input') || this._ensureSession('unknown');
      const requestId = randomUUID();
      const toolCall = params.toolCall || params.tool_call || {};
      const options = Array.isArray(params.options) ? params.options : [];
      const approval = {
        requestId,
        rpcId: msg.id,
        sessionId: rec.id,
        nativeId: rec.nativeId,
        title: toolCall.title || toolCall.kind || '工具权限申请',
        kind: toolCall.kind || 'other',
        detail: toolCall.rawInput ? JSON.stringify(toolCall.rawInput, null, 2) : extractToolText(toolCall.content),
        toolCall,
        options: options.map(opt => ({
          optionId: opt.optionId || opt.option_id || opt.id,
          name: opt.name || opt.label || opt.optionId,
          kind: opt.kind || 'allow_once',
        })),
        createdAt: new Date().toISOString(),
      };
      this.pendingApprovals.set(requestId, approval);
      this._setSessionState(rec, 'waiting_approval', approval.title);
      const { rpcId: _rpcId, ...pub } = approval;
      this.emit('event', { type: 'chat.approval_request', sessionId: rec.id, approval: pub });
      return;
    }

    if (msg.method === 'elicitation/create' || msg.method === 'session/elicitation') {
      const params = msg.params || {};
      const rawSessionId = params.sessionId || params.session_id || '';
      const activeRec = rawSessionId
        ? this._ensureSession(rawSessionId)
        : [...this.sessions.values()].find(s => s.state === 'running') || null;
      const sessionId = activeRec?.id || (rawSessionId ? makeSessionKey('agy', rawSessionId) : '');
      const nativeId = activeRec?.nativeId || rawSessionId || 'unknown';
      const requestId = randomUUID();
      const questions = elicitationSchemaToQuestions(params);
      const entry = {
        requestId,
        source: 'acp_elicitation',
        rpcId: msg.id,
        sessionId,
        nativeId,
        title: String(params.message || 'AI 需要你的确认'),
        questions,
        createdAt: new Date().toISOString(),
      };
      this.pendingQuestions.set(requestId, entry);
      if (activeRec) this._setSessionState(activeRec, 'waiting_input', entry.title);
      const { rpcId: _rpcId, resolve: _resolve, ...pub } = entry;
      this.emit('event', { type: 'chat.question_request', sessionId, question: pub });
      return;
    }

    // Reject unsupported client capabilities cleanly
    this._write({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Client does not support method: ${msg.method}` },
    });
  }

  _clearPendingApprovals(predicate = () => true, { outcome = { outcome: 'cancelled' }, restoreState = null } = {}) {
    const removed = [];
    for (const [requestId, approval] of [...this.pendingApprovals.entries()]) {
      if (!predicate(approval)) continue;
      this.pendingApprovals.delete(requestId);
      removed.push(approval);
      this.emit('event', { type: 'chat.approval_resolved', sessionId: approval.sessionId, requestId, outcome });
    }
    if (restoreState && removed.length) {
      const touched = new Set(removed.map(a => a.nativeId));
      for (const nativeId of touched) {
        const rec = this.sessions.get(nativeId);
        if (!rec || rec.state !== 'waiting_approval') continue;
        const stillWaiting = [...this.pendingApprovals.values()].some(a => a.nativeId === nativeId);
        if (!stillWaiting) this._setSessionState(rec, restoreState);
      }
    }
    return removed.length;
  }

  async respondApproval({ requestId, optionId, cancelled = false }) {
    const approval = this.pendingApprovals.get(requestId);
    if (!approval) throw new Error('该权限请求不存在或已处理');
    this.pendingApprovals.delete(requestId);
    const outcome = cancelled || !optionId
      ? { outcome: 'cancelled' }
      : { outcome: 'selected', optionId };
    let writeError = null;
    try {
      this._write({ jsonrpc: '2.0', id: approval.rpcId, result: { outcome } });
    } catch (err) {
      writeError = err;
    }

    const rec = this.sessions.get(approval.nativeId);
    if (rec) {
      const stillWaiting = [...this.pendingApprovals.values()].some(a => a.nativeId === rec.nativeId);
      if (!stillWaiting && rec.state === 'waiting_approval') {
        this._setSessionState(rec, writeError ? 'error' : 'running', writeError?.message || null);
      }
    }
    this.emit('event', { type: 'chat.approval_resolved', sessionId: approval.sessionId, requestId, outcome: writeError ? { outcome: 'cancelled' } : outcome });
    if (writeError) throw new Error(`Antigravity CLI 连接已断开，该权限请求已失效并清理（${writeError.message}）`);
    return { ok: true, requestId, outcome };
  }

  pendingApprovalsFor(sessionKey) {
    return [...this.pendingApprovals.values()]
      .filter(a => !sessionKey || a.sessionId === sessionKey)
      .map(({ rpcId: _rpcId, ...pub }) => pub);
  }

  pendingQuestionsFor(sessionKey) {
    return [...this.pendingQuestions.values()]
      .filter(q => !sessionKey || q.sessionId === sessionKey)
      .map(({ rpcId: _rpcId, resolve: _resolve, ...pub }) => pub);
  }

  askInteractiveQuestion({ sessionTag = '', sessionId = '', title = 'AI 需要你的选择', questions = [] } = {}) {
    const normalized = normalizeQuestionSpec(questions);
    if (!normalized.length) throw new Error('至少需要提供 1 个问题');
    const resolvedKey = sessionId
      || (sessionTag ? this.mcpTagToSession.get(sessionTag) : '')
      || [...this.sessions.values()].find(s => s.state === 'running')?.id
      || '';
    let rec = null;
    if (resolvedKey) {
      try { rec = this.sessions.get(parseSessionKey(resolvedKey).nativeId) || null; } catch {}
    }
    const requestId = randomUUID();
    return new Promise(resolve => {
      const entry = {
        requestId,
        source: 'mcp',
        sessionId: resolvedKey,
        nativeId: rec?.nativeId || 'unknown',
        title: String(title || 'AI 需要你的选择').trim(),
        questions: normalized,
        createdAt: new Date().toISOString(),
        resolve,
      };
      this.pendingQuestions.set(requestId, entry);
      if (rec) this._setSessionState(rec, 'waiting_input', entry.title);
      const { resolve: _r, ...pub } = entry;
      this.emit('event', { type: 'chat.question_request', sessionId: resolvedKey, question: pub });
    });
  }

  async respondQuestion({ requestId, answers = {}, cancelled = false, declined = false }) {
    const entry = this.pendingQuestions.get(requestId);
    if (!entry) throw new Error('该提问已过期或已提交');
    this.pendingQuestions.delete(requestId);

    const status = cancelled ? 'cancelled' : declined ? 'declined' : 'answered';
    const mappedContent = status === 'answered'
      ? mapAnswersToElicitationContent(entry.questions, answers)
      : {};

    const readableSummary = status === 'answered'
      ? entry.questions.map((q, idx) => {
          const val = mappedContent[q.id];
          const text = Array.isArray(val) ? val.join('、') : (val === true ? '是' : val === false ? '否' : String(val ?? '（未填写）'));
          return `Q${idx + 1}（${q.question}）：${text}`;
        }).join('\n')
      : (declined ? '用户跳过此提问' : '用户取消此提问');

    if (entry.source === 'acp_elicitation') {
      const result = status === 'answered'
        ? { action: 'accept', content: mappedContent }
        : { action: declined ? 'decline' : 'cancel' };
      this._write({ jsonrpc: '2.0', id: entry.rpcId, result });
    } else if (typeof entry.resolve === 'function') {
      entry.resolve({ ok: true, status, answers: mappedContent, summary: readableSummary });
    }

    const rec = this.sessions.get(entry.nativeId);
    if (rec) {
      const stillAsking = [...this.pendingQuestions.values()].some(q => q.nativeId === rec.nativeId);
      const stillApproving = [...this.pendingApprovals.values()].some(a => a.nativeId === rec.nativeId);
      if (!stillAsking && rec.state === 'waiting_input') {
        this._setSessionState(rec, stillApproving ? 'waiting_approval' : 'running');
      }
    }
    this.emit('event', { type: 'chat.question_resolved', sessionId: entry.sessionId, requestId, status, summary: readableSummary });
    return { ok: true, requestId, status, answers: mappedContent, summary: readableSummary };
  }

  async engineStatus() {
    const sample = [...this.sessions.values()].find(s => s.models || s.configOptions);
    const models = sample?.models?.availableModels || this.defaultMeta.models?.availableModels || [];
    const modes = sample?.modes?.availableModes || this.defaultMeta.modes?.availableModes || [];
    const configOptions = sample?.configOptions || this.defaultMeta.configOptions || [];
    const connecting = Boolean(!this.connected && (this.ready || this.warmPromise));
    return [
      {
        id: 'agy',
        name: 'Antigravity CLI',
        connected: this.connected,
        connecting,
        version: this.agentInfo?.version || this.cachedVersion || null,
        error: connecting ? null : this.lastError,
        capabilities: this.capabilities,
        models,
        modes,
        configOptions,
        pendingApprovals: this.pendingApprovals.size,
      },
    ];
  }

  async reconnect() {
    this.close();
    this.closed = false;
    this.lastError = null;
    await this.connect();
    const res = await this.list({ force: true, waitForConnect: true });
    this.emit('event', { type: 'catalog.updated', count: res.sessions.length, checkedAt: Date.now() });
    return { ok: true, engines: await this.engineStatus() };
  }

  invalidate() {
    this.catalogExpires = 0;
    this.catalogVersion = (this.catalogVersion || 0) + 1;
  }

  async list({ force = false, waitForConnect = false } = {}) {
    if (!this.connected && !waitForConnect) {
      if (!this.closed && !this.ready && !this.warmPromise && !this.lastError) {
        void this.warmStart();
      }
      return this._fastLocalCatalog();
    }
    if (this.connected && !force && this.catalogCache && Date.now() < this.catalogExpires) {
      return {
        sessions: this._mergeWithLiveSessions(this.catalogCache.sessions),
        warming: false,
        partial: this.catalogCache.partial,
        warning: this.catalogCache.warning,
      };
    }
    const version = this.catalogVersion || 0;
    if (this.listInFlight && this.listInFlightVersion === version) return this.listInFlight;
    const task = this._listImpl(version).finally(() => {
      if (this.listInFlight === task) this.listInFlight = null;
    });
    this.listInFlight = task;
    this.listInFlightVersion = version;
    return task;
  }

  async _listImpl(version = this.catalogVersion || 0) {
    await this.connect();
    const byId = new Map();

    // 1. Query ACP session/list (paginated if cursor supported)
    let cursor = undefined;
    let page = 0;
    const seen = new Set();
    let warning = null;
    try {
      do {
        const res = await this.request('session/list', cursor ? { cursor } : {});
        for (const item of res?.sessions || []) {
          const nativeId = item.sessionId || item.session_id || item.id;
          if (!nativeId) continue;
          const key = makeSessionKey('agy', nativeId);
          const live = this.sessions.get(nativeId);
          if (live) this._applyPreferredTitle(live);
          if (live && item.title && !live.titleExplicit && live.title !== item.title) {
            live.title = item.title;
            this.emit('event', { type: 'chat.meta', sessionId: live.id, title: live.title });
          }
          const updatedAt = item.updatedAt ? Date.parse(item.updatedAt) || 0 : live?.updatedAt || 0;
          const createdAt = item.createdAt ? Date.parse(item.createdAt) || updatedAt : live?.createdAt || updatedAt;
          let prefTitle = '';
          try { prefTitle = String(this.sessionTitleLookup?.(key) || '').trim(); } catch { /* ignore */ }
          const resolvedTitle = prefTitle || (live?.titleExplicit ? live.title : (item.title || live?.title || '未命名对话'));
          byId.set(key, {
            id: key,
            ref: { provider: 'agy', hostId: 'local', nativeId },
            cwd: normalizeCwd(item.cwd || live?.cwd || ''),
            title: resolvedTitle,
            createdAt,
            updatedAt: Math.max(updatedAt, live?.updatedAt || 0),
            persisted: true,
            state: live?.state || 'idle',
            checkedAt: Date.now(),
            nativeForkFrom: item.parentSessionId ? makeSessionKey('agy', item.parentSessionId) : null,
          });
        }
        cursor = res?.nextCursor || res?.next_cursor;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor && ++page < 50);
    } catch (err) {
      warning = `读取 Antigravity 会话列表受限：${err.message}`;
    }

    // 2. Merge live in-memory sessions (including newly created 0-turn sessions not yet indexed by session/list)
    for (const rec of this.sessions.values()) {
      const existing = byId.get(rec.id);
      byId.set(rec.id, {
        id: rec.id,
        ref: { provider: 'agy', hostId: 'local', nativeId: rec.nativeId },
        cwd: rec.cwd || existing?.cwd || '',
        title: rec.titleExplicit ? rec.title : (rec.title || existing?.title || '未命名对话'),
        createdAt: existing?.createdAt || rec.createdAt,
        updatedAt: Math.max(existing?.updatedAt || 0, rec.updatedAt),
        persisted: true,
        state: rec.state,
        checkedAt: Date.now(),
        nativeForkFrom: existing?.nativeForkFrom || null,
      });
    }

    const sessions = [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const result = { sessions, warming: false, partial: Boolean(cursor), warning };
    if (version === (this.catalogVersion || 0)) {
      this.catalogCache = result;
      this.catalogExpires = Date.now() + this.catalogTtlMs;
      if (!warning || sessions.length > 0) {
        this._saveDiskCatalog(sessions);
      }
    }
    return result;
  }

  activeTurnIdFor(sessionId) {
    try {
      const parsed = parseSessionKey(sessionId);
      if (parsed.provider !== 'agy') return '';
      const rec = this.sessions.get(parsed.nativeId);
      return rec?.activeTurnId || rec?.turns?.at(-1)?.id || '';
    } catch {
      return '';
    }
  }

  async statuses(keys) {
    const now = Date.now();
    const out = {};
    for (const key of keys.slice(0, 50)) {
      let state = 'unknown';
      try {
        const parsed = parseSessionKey(key);
        if (parsed.provider === 'agy') {
          const rec = this.sessions.get(parsed.nativeId);
          state = rec ? rec.state : this.connected ? 'idle' : 'unknown';
        }
      } catch {
        state = 'unknown';
      }
      out[key] = { state, nativeStatus: state, activeFlags: [], checkedAt: now, source: 'acp' };
    }
    return { statuses: out, checkedAt: now, pollAfterMs: 3000 };
  }

  async _ensureAcpLoaded(rec, { replayIntoMessages = false } = {}) {
    if (rec.loaded) return;
    if (this.loadingSessions.has(rec.nativeId)) return this.loadingSessions.get(rec.nativeId);
    const task = (async () => {
      if (!this.agentCapabilities?.loadSession || !rec.cwd) return;
      const shouldReplay = replayIntoMessages && rec.messages.length === 0;
      if (shouldReplay) this.replayingSessions.add(rec.nativeId);
      else this.ignoringReplaySessions.add(rec.nativeId);
      try {
        const sessionTag = randomUUID();
        this.mcpTagToSession.set(sessionTag, rec.id);
        const isOrch = this._isOrchestratorEnabled(rec);
        const loaded = await this.request('session/load', {
          sessionId: rec.nativeId,
          cwd: normalizeCwd(rec.cwd),
          mcpServers: this.mcpServersPayload(rec.attachMergeMcp, sessionTag, isOrch),
        });
        rec.loaded = true;
        if (loaded?.models) {
          rec.models = cloneMetaValue(loaded.models);
          this.defaultMeta.models = cloneMetaValue(loaded.models);
        }
        if (loaded?.modes) {
          rec.modes = cloneMetaValue(loaded.modes);
          this.defaultMeta.modes = cloneMetaValue(loaded.modes);
        }
        if (loaded?.configOptions) {
          rec.configOptions = cloneMetaValue(loaded.configOptions);
          this.defaultMeta.configOptions = cloneMetaValue(loaded.configOptions);
        }
        // Re-apply persisted or pending per-session config (model first, then reasoning/mode)
        const desiredEntries = orderConfigEntries(this._effectiveConfigPrefs(rec));
        for (const [cfgId, val] of desiredEntries) {
          const strVal = String(val);
          if (!strVal) continue;
          const idx = findConfigOption(rec.configOptions, cfgId);
          const alreadySet = (idx >= 0 && String(rec.configOptions[idx]?.currentValue ?? '') === strVal)
            || (cfgId === 'model' && idx < 0 && String(rec.models?.currentModelId ?? '') === strVal)
            || (cfgId === 'mode' && idx < 0 && String(rec.modes?.currentModeId ?? '') === strVal);
          if (!alreadySet) {
            try {
              const applied = await this.request('session/set_config_option', {
                sessionId: rec.nativeId,
                configId: cfgId,
                value: strVal,
              });
              if (Array.isArray(applied?.configOptions)) {
                rec.configOptions = cloneMetaValue(applied.configOptions);
              }
              const patched = applyConfigOptionPatch(rec, cfgId, strVal);
              rec.models = patched.models;
              rec.modes = patched.modes;
              rec.configOptions = patched.configOptions;
            } catch {
              // Keep desired config cached so UI remains consistent and retries on demand.
            }
          }
        }
        if (shouldReplay) {
          for (const turn of rec.turns) turn.status = 'completed';
          for (const msg of rec.messages) { msg.turnStatus = 'completed'; msg.canFork = true; }
          this._hydrateTurnUsages(rec);
        }
        this._applyPreferredTitle(rec);
        this.emit('event', {
          type: 'chat.meta',
          sessionId: rec.id,
          title: rec.title,
          cwd: rec.cwd,
          ...this._getPublicMeta(rec),
        });
        if ((loaded?.models || loaded?.modes || loaded?.configOptions) && this.diskCatalogSessions.length) {
          this._saveDiskCatalog(this.catalogCache?.sessions || this.diskCatalogSessions);
        }
      } catch {
        // Keep transcript-backed messages usable even if background session/load fails.
      } finally {
        this.replayingSessions.delete(rec.nativeId);
        this.ignoringReplaySessions.delete(rec.nativeId);
      }
    })().finally(() => this.loadingSessions.delete(rec.nativeId));
    this.loadingSessions.set(rec.nativeId, task);
    return task;
  }

  _warmLoadSession(rec) {
    if (this.closed || rec.loaded) return;
    void (async () => {
      try {
        await this.connect();
        if (this.closed) return;
        if (!rec.cwd) {
          const catalog = await this.list({ waitForConnect: true });
          const found = catalog.sessions.find(s => s.id === rec.id);
          if (found) {
            if (found.cwd) rec.cwd = found.cwd;
            if (found.title && !rec.titleExplicit) rec.title = found.title;
          }
        }
        await this._ensureAcpLoaded(rec, { replayIntoMessages: false });
      } catch {
        // Non-fatal background warm load; transcript remains readable.
      }
    })();
  }

  async conversation(key, hints = {}) {
    const parsed = parseSessionKey(key);
    if (parsed.provider !== 'agy') throw new Error('该对话不属于 Antigravity CLI');
    const nativeId = parsed.nativeId;

    let rec = this.sessions.get(nativeId);
    if (!rec || (!rec.loaded && rec.messages.length === 0)) {
      const cached = this._findCachedSession(key);
      const knownCwd = rec?.cwd || hints.cwd || cached?.cwd || '';
      const knownTitle = rec?.title || hints.title || cached?.title || '';
      rec = this._ensureSession(nativeId, { cwd: knownCwd, title: knownTitle });

      // 1. Fast path (<5ms): read local transcript.jsonl WITHOUT waiting for ACP connect!
      const localTranscript = await readTranscriptConversation(key, nativeId, {
        appDataDir: this.appDataDir,
        brainRoot: this.brainRoot,
        title: rec.title || '未命名对话',
        cwd: rec.cwd,
      });
      if (localTranscript && localTranscript.messages.length > 0) {
        rec.messages = localTranscript.messages;
        rec.turns = localTranscript.turns;
        this._hydrateTurnUsages(rec);
        if (!rec.title || rec.title === '未命名对话') {
          const firstUser = localTranscript.messages.find(m => m.role === 'user' && m.text);
          if (firstUser) rec.title = firstUser.text.replace(/\s+/g, ' ').slice(0, 80);
        }
        // Warm up ACP connect + session/load asynchronously in background so UI opens instantaneously
        this._warmLoadSession(rec);
      } else {
        // 2. Fallback (e.g., mock ACP server or session without transcript file): connect & load via ACP
        await this.connect();
        if (!rec.cwd) {
          const catalog = await this.list({ waitForConnect: true });
          const found = catalog.sessions.find(s => s.id === key);
          if (found) {
            if (found.cwd) rec.cwd = found.cwd;
            if (found.title && !rec.titleExplicit) rec.title = found.title;
          }
        }
        await this._ensureAcpLoaded(rec, { replayIntoMessages: true });
      }
    } else if (!rec.loaded) {
      this._warmLoadSession(rec);
    }

    this._applyPreferredTitle(rec);
    return {
      id: key,
      provider: 'agy',
      title: rec.title || '未命名对话',
      cwd: rec.cwd || '',
      state: rec.state,
      ...this._getPublicMeta(rec),
      contextWindow: rec.contextWindow || null,
      pendingApprovals: this.pendingApprovalsFor(key),
      pendingQuestions: this.pendingQuestionsFor(key),
      queuedPrompts: this._publicQueueFor(nativeId),
      messages: rec.messages,
      turns: rec.turns,
      inheritedEventCount: 0,
      capturedThroughSeq: rec.messages.length,
      partial: false,
      warning: null,
    };
  }

  async creationProjects(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim()) {
      return { requestedPath: '', projects: [], matchedProjectId: null, canCreate: false, message: '请选择本地工作区目录' };
    }
    if (!isAbsolute(cwd)) {
      return { requestedPath: cwd, projects: [], matchedProjectId: null, canCreate: false, message: '工作区须使用绝对路径' };
    }
    const directoryExists = await stat(cwd).then(s => s.isDirectory(), () => false);
    const projects = [...new Set([...this.sessions.values()].map(s => s.cwd).filter(Boolean))].map(p => ({
      projectId: p, label: basename(p) || p, path: p, directoryExists: true,
    }));
    return {
      requestedPath: cwd,
      projects,
      matchedProjectId: directoryExists ? cwd : null,
      canCreate: directoryExists,
      message: directoryExists ? `工作区目录可用：${cwd}` : `目录不存在或无法访问：${cwd}`,
    };
  }

  async validateCreate({ cwd }) {
    const check = await this.creationProjects(cwd);
    if (!check.canCreate) throw new Error(check.message);
  }

  async create({ cwd, prompt = '', title = '', model, mode, reasoningEffort = '', attachMergeMcp = false, orchestratorEnabled = false, orchestratorId = '', resources = [], attachments = [] }) {
    const cleanCwd = normalizeCwd(cwd);
    await this.validateCreate({ cwd: cleanCwd });
    await this.connect();
    const sessionTag = randomUUID();
    const orchOn = Boolean(orchestratorEnabled || orchestratorId);
    const res = await this.request('session/new', {
      cwd: cleanCwd,
      mcpServers: this.mcpServersPayload(attachMergeMcp, sessionTag, orchOn),
    });
    const nativeId = res?.sessionId || res?.session_id;
    if (!nativeId) throw new Error('Antigravity CLI 未返回会话标识');
    this.mcpTagToSession.set(sessionTag, makeSessionKey('agy', nativeId));
    const explicit = Boolean(title.trim() && title.trim() !== '新对话');
    const safeAtts = Array.isArray(attachments) ? attachments : [];
    const fallbackAttTitle = safeAtts.map(a => a?.name || a?.path).filter(Boolean).join(', ').slice(0, 60);
    const rec = this._ensureSession(nativeId, {
      cwd: cleanCwd,
      title: title.trim() || (prompt.trim() ? prompt.trim().replace(/\s+/g, ' ').slice(0, 60) : fallbackAttTitle || '新对话'),
      titleExplicit: explicit,
      attachMergeMcp,
      orchestratorEnabled: orchOn,
      orchestratorId: String(orchestratorId || ''),
      loaded: true,
      models: res.models || null,
      modes: res.modes || null,
      configOptions: res.configOptions || null,
    });
    if (model) {
      this._setDesiredConfig(rec, 'model', model);
      await this.setConfigOption(rec, 'model', model).catch(() => {});
    }
    if (mode) {
      this._setDesiredConfig(rec, 'mode', mode);
      await this.setConfigOption(rec, 'mode', mode).catch(() => {});
    }
    if (reasoningEffort && Array.isArray(rec.configOptions)) {
      const resolved = resolveReasoningConfigOption(rec.configOptions, reasoningEffort);
      if (resolved) {
        this._setDesiredConfig(rec, resolved.configId, resolved.value);
        await this.setConfigOption(rec, resolved.configId, resolved.value).catch(() => {});
      }
    }
    this.invalidate();
    this._upsertDiskCatalogEntry(rec);

    if ((typeof prompt === 'string' && prompt.trim()) || safeAtts.length > 0 || (Array.isArray(resources) && resources.length > 0)) {
      void this.sendPrompt({ sessionId: rec.id, prompt: String(prompt || '').trim(), attachments: safeAtts, resources }).catch(err => {
        this._setSessionState(rec, 'error', err.message);
      });
    }
    return rec.id;
  }

  async setConfigOption(rec, configId, value) {
    if (value === undefined || value === null || value === '') return;
    const strVal = String(value);
    const key = String(configId);
    const hasPrevDesired = Boolean(rec.desiredConfig && Object.prototype.hasOwnProperty.call(rec.desiredConfig, key));
    const prevDesired = hasPrevDesired ? rec.desiredConfig[key] : undefined;
    const prevMeta = {
      models: cloneMetaValue(rec.models),
      modes: cloneMetaValue(rec.modes),
      configOptions: cloneMetaValue(rec.configOptions),
    };
    this._setDesiredConfig(rec, key, strVal);
    const optimistic = applyConfigOptionPatch(rec, key, strVal);
    rec.models = optimistic.models;
    rec.modes = optimistic.modes;
    rec.configOptions = optimistic.configOptions;

    let res;
    try {
      res = await this.request('session/set_config_option', {
        sessionId: rec.nativeId,
        configId: key,
        value: strVal,
      });
    } catch (err) {
      if (String(rec.desiredConfig?.[key] ?? '') === strVal) {
        if (hasPrevDesired) rec.desiredConfig[key] = prevDesired;
        else if (rec.desiredConfig) delete rec.desiredConfig[key];
        rec.models = prevMeta.models;
        rec.modes = prevMeta.modes;
        rec.configOptions = prevMeta.configOptions;
        this.emit('event', { type: 'chat.meta', sessionId: rec.id, ...this._getPublicMeta(rec) });
      }
      throw err;
    }
    if (Array.isArray(res?.configOptions)) {
      rec.configOptions = cloneMetaValue(res.configOptions);
    }
    // Only apply our value back if a newer selection hasn't superseded it while in flight.
    if (String(rec.desiredConfig?.[key] ?? '') === strVal) {
      const finalMeta = applyConfigOptionPatch(rec, key, strVal);
      rec.models = finalMeta.models;
      rec.modes = finalMeta.modes;
      rec.configOptions = finalMeta.configOptions;
    }
    this.emit('event', { type: 'chat.meta', sessionId: rec.id, ...this._getPublicMeta(rec) });
  }

  async setModel({ sessionId, configId = 'model', value }) {
    const parsed = parseSessionKey(sessionId);
    const strVal = value === undefined || value === null ? '' : String(value);
    let rec = this.sessions.get(parsed.nativeId);
    if (!rec) {
      await this.conversation(sessionId);
      rec = this.sessions.get(parsed.nativeId);
    }
    if (!rec) throw new Error('会话未加载');
    if (strVal) {
      this._setDesiredConfig(rec, configId, strVal);
      const optimistic = applyConfigOptionPatch(rec, configId, strVal);
      rec.models = optimistic.models;
      rec.modes = optimistic.modes;
      rec.configOptions = optimistic.configOptions;
    }
    await this.connect();
    const wasLoaded = Boolean(rec.loaded);
    if (!wasLoaded) await this._ensureAcpLoaded(rec, { replayIntoMessages: false });
    if (strVal && String(rec.desiredConfig?.[configId] ?? '') === strVal) {
      // _ensureAcpLoaded already re-applied desiredConfig when loading from scratch;
      // only issue an explicit RPC if session was already loaded or if the loaded value still differs.
      const idx = findConfigOption(rec.configOptions, configId);
      const currentVal = idx >= 0
        ? String(rec.configOptions[idx]?.currentValue ?? '')
        : (configId === 'model' ? String(rec.models?.currentModelId ?? '') : configId === 'mode' ? String(rec.modes?.currentModeId ?? '') : '');
      if (wasLoaded || currentVal !== strVal) {
        await this.setConfigOption(rec, configId, strVal);
      } else {
        this.emit('event', { type: 'chat.meta', sessionId: rec.id, ...this._getPublicMeta(rec) });
      }
    }
    return { ok: true, ...this._getPublicMeta(rec) };
  }

  _publicQueueFor(nativeId) {
    return (this.queuedPrompts.get(nativeId) || []).map(item => ({
      queueId: item.queueId,
      prompt: item.prompt,
      attachmentCount: (item.attachments || []).length,
      createdAt: item.createdAt,
    }));
  }

  _emitQueueUpdated(rec) {
    this.emit('event', {
      type: 'chat.queue_updated',
      sessionId: rec.id,
      queuedPrompts: this._publicQueueFor(rec.nativeId),
    });
  }

  cancelQueuedPrompt(sessionId, queueId) {
    const parsed = parseSessionKey(sessionId);
    const rec = this.sessions.get(parsed.nativeId);
    const list = this.queuedPrompts.get(parsed.nativeId) || [];
    const next = list.filter(x => x.queueId !== queueId);
    if (next.length) this.queuedPrompts.set(parsed.nativeId, next);
    else this.queuedPrompts.delete(parsed.nativeId);
    if (rec) this._emitQueueUpdated(rec);
    return { ok: true, queuedPrompts: this._publicQueueFor(parsed.nativeId) };
  }

  async promoteQueuedPrompt(sessionId, queueId) {
    const parsed = parseSessionKey(sessionId);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('会话未加载');
    const list = this.queuedPrompts.get(parsed.nativeId) || [];
    const target = list.find(x => x.queueId === queueId);
    if (!target) return { ok: false, queuedPrompts: this._publicQueueFor(parsed.nativeId) };
    const rest = list.filter(x => x.queueId !== queueId);
    if (rest.length) this.queuedPrompts.set(parsed.nativeId, rest);
    else this.queuedPrompts.delete(parsed.nativeId);
    this._emitQueueUpdated(rec);
    return this.sendPrompt({
      sessionId,
      prompt: target.prompt,
      attachments: target.attachments,
      resources: target.resources,
      model: target.model,
      mode: target.mode,
      reasoningEffort: target.reasoningEffort,
      steerMode: 'interrupt',
    });
  }

  async sendPrompt({ sessionId, prompt = '', attachments = [], resources = [], model, mode, reasoningEffort = '', steerMode = 'queue' }) {
    const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    const rawAttachments = Array.isArray(attachments) ? attachments.slice(0, 12) : [];
    const rawResources = Array.isArray(resources) ? resources.slice(0, 6) : [];
    if (!cleanPrompt && !rawAttachments.length && !rawResources.length) throw new Error('消息不能为空');
    const parsed = parseSessionKey(sessionId);
    if (parsed.provider !== 'agy') throw new Error('仅支持向 Antigravity 会话发送消息');
    await this.connect();

    let rec = this.sessions.get(parsed.nativeId);
    if (!rec) {
      await this.conversation(sessionId);
      rec = this.sessions.get(parsed.nativeId);
    }
    if (!rec) throw new Error('无法加载目标会话');
    if (!rec.loaded) await this._ensureAcpLoaded(rec, { replayIntoMessages: false });
    if (rec.state === 'running' || rec.state === 'waiting_approval' || rec.state === 'waiting_input') {
      if (steerMode === 'interrupt') {
        const pendingRun = this.activePromptPromises.get(rec.nativeId);
        await this.interrupt(sessionId);
        if (pendingRun) {
          await Promise.race([pendingRun.catch(() => {}), new Promise(r => setTimeout(r, 4000))]);
        }
      } else {
        const queueId = `q-${randomUUID().slice(0, 8)}`;
        const list = this.queuedPrompts.get(rec.nativeId) || [];
        list.push({
          queueId,
          prompt: cleanPrompt,
          attachments: rawAttachments,
          resources: rawResources,
          model,
          mode,
          reasoningEffort,
          createdAt: new Date().toISOString(),
        });
        this.queuedPrompts.set(rec.nativeId, list);
        this._emitQueueUpdated(rec);
        return { ok: true, queued: true, queueId, queuedPrompts: this._publicQueueFor(rec.nativeId) };
      }
    }

    if (model) {
      this._setDesiredConfig(rec, 'model', model);
      await this.setConfigOption(rec, 'model', model).catch(() => {});
    }
    if (mode) {
      this._setDesiredConfig(rec, 'mode', mode);
      await this.setConfigOption(rec, 'mode', mode).catch(() => {});
    }
    if (reasoningEffort && Array.isArray(rec.configOptions)) {
      const resolved = resolveReasoningConfigOption(rec.configOptions, reasoningEffort);
      if (resolved) {
        this._setDesiredConfig(rec, resolved.configId, resolved.value);
        await this.setConfigOption(rec, resolved.configId, resolved.value).catch(() => {});
      }
    }

    const promptCaps = this.agentCapabilities?.promptCapabilities || this.agentCapabilities?.prompt_capabilities || {};
    const promptBlocks = [];
    const uiAttachments = [];
    const fallbackFileTexts = [];
    const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    let imageCount = 0;

    for (const item of rawAttachments) {
      if (!item || typeof item !== 'object') continue;
      if (item.kind === 'file' && typeof item.path === 'string' && item.path.trim()) {
        const ctx = await readWorkspaceFileContext(rec.cwd, item.path.trim());
        uiAttachments.push({ kind: 'file', path: ctx.path, name: ctx.name, truncated: ctx.truncated });
        if (promptCaps.embeddedContext !== false) {
          promptBlocks.push({
            type: 'resource',
            resource: { uri: ctx.uri, mimeType: ctx.mimeType, text: ctx.text },
          });
        } else {
          fallbackFileTexts.push(`--- 文件：${ctx.path} ---\n${ctx.text}`);
        }
      } else if (item.kind === 'resource' && typeof item.text === 'string' && item.text.trim()) {
        const resName = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 140) : 'attachment.txt';
        const text = item.text.slice(0, 128 * 1024);
        const resPath = typeof item.path === 'string' && item.path.trim() ? item.path.trim() : resName;
        uiAttachments.push({ kind: 'file', path: resPath, name: resName, truncated: item.text.length > text.length });
        if (promptCaps.embeddedContext !== false) {
          promptBlocks.push({
            type: 'resource',
            resource: {
              uri: `file:///${resPath.replace(/\\/g, '/').replace(/^\/+/, '')}`,
              mimeType: typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'text/plain',
              text,
            },
          });
        } else {
          fallbackFileTexts.push(`--- 文件：${resName} ---\n${text}`);
        }
      } else if (item.kind === 'image' && typeof item.data === 'string' && item.data.trim()) {
        if (++imageCount > 4) throw new Error('单条消息最多附带 4 张图片');
        let mimeType = typeof item.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : 'image/png';
        let rawBase64 = item.data.trim();
        const dataUrlMatch = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawBase64);
        if (dataUrlMatch) {
          mimeType = dataUrlMatch[1].toLowerCase();
          rawBase64 = dataUrlMatch[2].replace(/\s+/g, '');
        } else {
          rawBase64 = rawBase64.replace(/\s+/g, '');
        }
        if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
        if (!ALLOWED_MIMES.has(mimeType)) throw new Error(`不支持的图片格式：${mimeType}`);
        if (rawBase64.length > 7 * 1024 * 1024) throw new Error('单张图片过大（上限约 5MB）');
        promptBlocks.push({ type: 'image', data: rawBase64, mimeType });
        uiAttachments.push({
          kind: 'image',
          name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 120) : `screenshot-${imageCount}.png`,
          mimeType,
          dataUrl: `data:${mimeType};base64,${rawBase64}`,
        });
      }
    }

    for (const res of rawResources) {
      if (!res || typeof res.text !== 'string' || !res.text.trim()) continue;
      const resName = typeof res.name === 'string' && res.name.trim() ? res.name.trim() : 'handoff.md';
      const resPath = typeof res.path === 'string' && res.path.trim() ? res.path.trim() : resName;
      uiAttachments.push({ kind: 'file', path: resPath, name: resName });
      if (promptCaps.embeddedContext !== false) {
        promptBlocks.push({
          type: 'resource',
          resource: {
            uri: res.uri || `file:///${resPath.replace(/\\/g, '/').replace(/^\/+/, '')}`,
            mimeType: res.mimeType || 'text/markdown',
            text: res.text,
          },
        });
      } else {
        fallbackFileTexts.push(`--- 上下文文档：${resName} ---\n${res.text}`);
      }
    }

    const combinedText = [
      ...fallbackFileTexts,
      cleanPrompt || (uiAttachments.length ? '请查看附带的图片或文件内容。' : ''),
    ].filter(Boolean).join('\n\n');
    promptBlocks.push({ type: 'text', text: combinedText });

    const turnId = `turn-${Date.now()}-${rec.turns.length + 1}`;
    const turn = { id: turnId, status: 'inProgress', startedAt: new Date().toISOString() };
    rec.turns.push(turn);
    rec.activeTurnId = turnId;

    const userMsg = {
      seq: rec.messages.length + 1,
      itemId: `${turnId}-user`,
      turnId,
      turnStatus: 'inProgress',
      role: 'user',
      text: cleanPrompt || (uiAttachments.length ? '（已发送附件）' : ''),
      attachments: uiAttachments.length ? uiAttachments : undefined,
      time: turn.startedAt,
      canFork: false,
    };
    rec.messages.push(userMsg);
    if (!rec.title || rec.title === '新对话' || rec.title === '未命名对话') {
      const seedTitle = cleanPrompt || uiAttachments.map(a => a.name).join(', ');
      rec.title = seedTitle.replace(/\s+/g, ' ').slice(0, 60);
    }
    this._setSessionState(rec, 'running');
    this.emit('event', { type: 'chat.turn_start', sessionId: rec.id, turnId, userMessage: userMsg });

    // Execute prompt turn asynchronously so HTTP returns quickly while WS streams live
    const runPromise = this.request('session/prompt', {
      sessionId: rec.nativeId,
      prompt: promptBlocks,
    }, { timeout: 0 }).then(result => {
      const stopReason = result?.stopReason || result?.stop_reason || 'end_turn';
      const usage = normalizeUsage(result?.usage);
      const usedModel = this._currentModelId(rec);
      turn.status = stopReason === 'cancelled' ? 'interrupted' : 'completed';
      if (usage) turn.usage = usage;
      if (usedModel) turn.model = usedModel;
      for (const m of rec.messages) {
        if (m.turnId === turnId) {
          m.turnStatus = turn.status;
          m.canFork = true;
          if (m.role === 'assistant') {
            if (usage) m.usage = usage;
            if (usedModel) m.model = usedModel;
          }
        }
      }
      if (usage) this._recordTurnUsage(rec, turnId, usage, usedModel);
      this._clearPendingApprovals(a => a.nativeId === rec.nativeId);
      rec.activeTurnId = null;
      this._setSessionState(rec, 'idle');
      this.emit('event', { type: 'chat.turn_end', sessionId: rec.id, turnId, status: turn.status, stopReason, usage, model: usedModel });
      this.invalidate();
      if (!this.closed && stopReason !== 'cancelled') {
        const queued = this.queuedPrompts.get(rec.nativeId);
        if (queued?.length) {
          const next = queued.shift();
          if (!queued.length) this.queuedPrompts.delete(rec.nativeId);
          this._emitQueueUpdated(rec);
          queueMicrotask(() => {
            void this.sendPrompt({
              sessionId: rec.id,
              prompt: next.prompt,
              attachments: next.attachments,
              resources: next.resources,
              model: next.model,
              mode: next.mode,
              reasoningEffort: next.reasoningEffort,
            }).catch(() => {});
          });
        }
      }
    }).catch(err => {
      turn.status = 'failed';
      for (const m of rec.messages) if (m.turnId === turnId) { m.turnStatus = 'failed'; m.canFork = true; }
      this._clearPendingApprovals(a => a.nativeId === rec.nativeId);
      rec.activeTurnId = null;
      this._setSessionState(rec, 'error', err.message);
      this.emit('event', { type: 'chat.turn_end', sessionId: rec.id, turnId, status: 'failed', error: err.message });
    }).finally(() => {
      if (this.activePromptPromises.get(rec.nativeId) === runPromise) {
        this.activePromptPromises.delete(rec.nativeId);
      }
    });

    this.activePromptPromises.set(rec.nativeId, runPromise);
    // Attach catch handler already; return immediately
    void runPromise;
    return { ok: true, sessionId: rec.id, turnId, userMessage: userMsg };
  }

  async interrupt(sessionId) {
    const parsed = parseSessionKey(sessionId);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('会话未在运行');
    // Cancel any pending approvals & interactive questions first so the turn can exit cleanly
    for (const approval of this.pendingApprovals.values()) {
      if (approval.nativeId === rec.nativeId) {
        await this.respondApproval({ requestId: approval.requestId, cancelled: true }).catch(() => {});
      }
    }
    for (const q of this.pendingQuestions.values()) {
      if (q.nativeId === rec.nativeId) {
        await this.respondQuestion({ requestId: q.requestId, cancelled: true }).catch(() => {});
      }
    }
    this.notify('session/cancel', { sessionId: rec.nativeId });
    return { ok: true, sessionId };
  }

  async fork({ sessionId, turnId, title = '', orchestratorEnabled }) {
    const parsed = parseSessionKey(sessionId);
    if (parsed.provider !== 'agy') throw new Error('仅支持分叉 Antigravity 会话');
    await this.connect();
    const conv = await this.conversation(sessionId);
    const latestTurnId = conv.turns.filter(t => t.status === 'completed').at(-1)?.id;
    const sc = this.agentCapabilities?.sessionCapabilities || this.agentCapabilities?.session_capabilities || {};

    const forkTag = randomUUID();
    // Native ACP session/fork clones up to latest turn. If targeting an earlier turn, caller uses soft-fork.
    if (sc.fork && (!turnId || turnId === latestTurnId)) {
      const isOrch = typeof orchestratorEnabled === 'boolean'
        ? orchestratorEnabled
        : this._isOrchestratorEnabled(conv);
      const res = await this.request('session/fork', {
        sessionId: parsed.nativeId,
        cwd: normalizeCwd(conv.cwd || process.cwd()),
        mcpServers: this.mcpServersPayload(false, forkTag, isOrch),
      });
      const childNativeId = res?.sessionId || res?.session_id;
      if (!childNativeId) throw new Error('Antigravity CLI 未返回分叉会话标识');
      this.mcpTagToSession.set(forkTag, makeSessionKey('agy', childNativeId));
      const child = this._ensureSession(childNativeId, {
        cwd: conv.cwd,
        title: title.trim() || `${conv.title} · 分支`,
        orchestratorEnabled: isOrch,
        orchestratorId: isOrch ? (conv.orchestratorId || '') : '',
        loaded: true,
        models: res.models || conv.models,
        modes: res.modes || conv.modes,
        configOptions: res.configOptions || conv.configOptions,
      });
      child.messages = structuredClone(conv.messages);
      child.turns = structuredClone(conv.turns);
      this.invalidate();
      this._upsertDiskCatalogEntry(child);
      return child.id;
    }

    throw new Error('HISTORICAL_TURN_FORK_REQUIRES_SOFT_SNAPSHOT');
  }

  async rename(key, title) {
    if (typeof title !== 'string' || !title.trim() || title.length > 300) throw new Error('标题须为 1–300 个字符');
    const parsed = parseSessionKey(key);
    const clean = title.trim();
    let rec = this.sessions.get(parsed.nativeId);
    if (!rec) {
      const cached = this._findCachedSession(key);
      if (cached) rec = this._ensureSession(parsed.nativeId, { cwd: cached.cwd, title: clean, titleExplicit: true });
    }
    if (rec) {
      rec.title = clean;
      rec.titleExplicit = true;
      rec.updatedAt = Date.now();
      this.emit('event', { type: 'chat.meta', sessionId: rec.id, title: rec.title, titleExplicit: true });
      this._upsertDiskCatalogEntry(rec);
    }
    return clean;
  }

  async deleteSession(key) {
    const parsed = parseSessionKey(key);
    try { await this.interrupt(key); } catch { /* ignore */ }
    this.sessions.delete(parsed.nativeId);
    if (this.catalogCache?.sessions) {
      this.catalogCache.sessions = this.catalogCache.sessions.filter(s => s.id !== key);
    }
    this.diskCatalogSessions = (this.diskCatalogSessions || []).filter(s => s.id !== key);
    this.invalidate();
    this._saveDiskCatalog(this.catalogCache?.sessions || this.diskCatalogSessions);
    return { ok: true, deletedId: key };
  }

  _onDisconnect(error) {
    this.connected = false;
    this.ready = null;
    this.lastError = error.message;
    this._clearPendingApprovals();
    for (const q of [...this.pendingQuestions.values()]) {
      if (typeof q.resolve === 'function') q.resolve({ ok: false, status: 'cancelled', summary: 'Antigravity CLI 连接已关闭' });
      this.emit('event', { type: 'chat.question_resolved', sessionId: q.sessionId, requestId: q.requestId });
    }
    this.pendingQuestions.clear();
    for (const item of this.pending.values()) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
    for (const rec of this.sessions.values()) {
      if (rec.state === 'running' || rec.state === 'waiting_approval' || rec.state === 'waiting_input') {
        this._setSessionState(rec, 'error', error.message);
      }
    }
    this.emit('event', { type: 'engine.status', engine: 'agy', connected: false, connecting: false, error: error.message });
  }

  close() {
    this.closed = true;
    const child = this.child;
    this.child = null;
    this.connected = false;
    this.ready = null;
    this.warmPromise = null;
    this._clearPendingApprovals();
    for (const q of [...this.pendingQuestions.values()]) {
      if (typeof q.resolve === 'function') q.resolve({ ok: false, status: 'cancelled', summary: 'Antigravity CLI 连接已关闭' });
      this.emit('event', { type: 'chat.question_resolved', sessionId: q.sessionId, requestId: q.requestId });
    }
    this.pendingQuestions.clear();
    for (const item of this.pending.values()) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(new Error('Antigravity CLI 连接已关闭'));
    }
    this.pending.clear();
    try { child?.stdin?.end(); } catch {}
    try { child?.kill(); } catch {}
  }
}
