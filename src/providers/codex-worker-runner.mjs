import { EventEmitter } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonlLines } from './jsonl.mjs';
import { makeSessionKey, parseSessionKey } from '../shared/session-id.mjs';
import { normalizeUsage, addUsage, inferContextWindowSize } from '../shared/token-usage.mjs';
import { buildCodexMcpCliArgs } from '../core/mcp-client-pool.mjs';

const STRUCTURED_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'changedFiles', 'verification', 'risks'],
  properties: {
    summary: { type: 'string', description: '面向中枢编排器的精炼结论与交付摘要' },
    changedFiles: {
      type: 'array',
      items: { type: 'string' },
      description: '修改或新增的文件相对路径列表（只读任务返回空数组）',
    },
    verification: { type: 'string', description: '实际执行过的构建/测试/检查结果，未执行则写“未执行”' },
    risks: {
      type: 'array',
      items: { type: 'string' },
      description: '发现的边界问题、风险或待中枢决策事项',
    },
  },
};

export function findCodexExecutable(explicitPath = '') {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  if (process.env.CODEX_BIN && existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const candidates = [
      join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      join(localAppData, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
  }
  return 'codex';
}

export function findCodexRolloutFile(threadId, codexHomeOverride = '') {
  const tid = String(threadId || '').trim();
  if (!tid) return '';
  const codexHome = codexHomeOverride || process.env.CODEX_HOME || join(homedir(), '.codex');
  const sessionsRoot = join(codexHome, 'sessions');
  if (!existsSync(sessionsRoot)) return '';
  const suffix = `-${tid}.jsonl`;
  try {
    // Walk newest year/month/day folders first for <1ms lookup
    const years = readdirSync(sessionsRoot).sort().reverse();
    for (const y of years) {
      const yDir = join(sessionsRoot, y);
      let months;
      try { months = readdirSync(yDir).sort().reverse(); } catch { continue; }
      for (const m of months) {
        const mDir = join(yDir, m);
        let days;
        try { days = readdirSync(mDir).sort().reverse(); } catch { continue; }
        for (const d of days) {
          const dDir = join(mDir, d);
          let files;
          try { files = readdirSync(dDir); } catch { continue; }
          const hit = files.find(f => f.endsWith(suffix));
          if (hit) return join(dDir, hit);
        }
      }
    }
  } catch { /* ignore */ }
  return '';
}

export function readCodexRolloutTelemetry(threadId, codexHomeOverride = '') {
  const file = findCodexRolloutFile(threadId, codexHomeOverride);
  if (!file) return null;
  try {
    const raw = readFileSync(file, 'utf8');
    const lines = raw.split(/\r?\n/);
    let lastInfo = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line || !line.includes('token_count')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const info = obj?.payload?.type === 'token_count' ? obj.payload.info : null;
      if (info && (info.last_token_usage || info.total_token_usage)) {
        lastInfo = info;
        break;
      }
    }
    if (!lastInfo) return null;
    const lastUsage = normalizeUsage(lastInfo.last_token_usage);
    const totalUsage = normalizeUsage(lastInfo.total_token_usage);
    const modelContextWindow = Number(lastInfo.model_context_window) > 0
      ? Math.round(Number(lastInfo.model_context_window))
      : 0;
    const contextWindow = lastUsage && modelContextWindow > 0
      ? { used: lastUsage.totalTokens, size: modelContextWindow }
      : null;
    return { file, contextWindow, lastUsage, totalUsage, modelContextWindow };
  } catch {
    return null;
  }
}

export function readCodexLocalModels() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  let defaultModel = '';
  let defaultReasoningEffort = '';
  const list = [];
  const byId = new Map();
  const add = (id, name, reasoningLevels = [], contextWindow = 0) => {
    const clean = String(id || '').trim();
    if (!clean) return;
    const existing = byId.get(clean);
    if (existing) {
      if (reasoningLevels.length && !existing.reasoningLevels.length) existing.reasoningLevels = reasoningLevels;
      if (contextWindow > 0 && !existing.contextWindow) existing.contextWindow = contextWindow;
      if (name && existing.name === clean) existing.name = String(name).trim();
      return;
    }
    const entry = {
      id: clean,
      name: String(name || clean).trim() || clean,
      reasoningLevels: [...new Set(reasoningLevels.map(String).filter(Boolean))],
      contextWindow: Number(contextWindow) > 0 ? Math.round(Number(contextWindow)) : 0,
    };
    byId.set(clean, entry);
    list.push(entry);
  };
  try {
    const cfgPath = join(codexHome, 'config.toml');
    if (existsSync(cfgPath)) {
      const cfgText = readFileSync(cfgPath, 'utf8');
      const m = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(cfgText);
      if (m?.[1]) {
        defaultModel = m[1].trim();
        add(defaultModel, `${defaultModel} (默认)`);
      }
      const r = /^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m.exec(cfgText);
      if (r?.[1]) defaultReasoningEffort = r[1].trim();
    }
  } catch { /* ignore */ }
  try {
    const cachePath = join(codexHome, 'models_cache.json');
    if (existsSync(cachePath)) {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
      const rawModels = Array.isArray(parsed?.models) ? parsed.models : Array.isArray(parsed?.data) ? parsed.data : [];
      const visible = rawModels.filter(m => m && (m.visibility === 'list' || !m.visibility));
      const hidden = rawModels.filter(m => m && m.visibility && m.visibility !== 'list');
      for (const m of [...visible, ...hidden]) {
        const slug = m.slug || m.id;
        if (!slug || slug === 'gpt-reserve') continue;
        const levels = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map(x => (typeof x === 'string' ? x : x?.effort)).filter(Boolean)
          : [];
        const ctxWin = Number(m.context_window || m.max_context_tokens || m.context_length || 0) || 0;
        add(slug, m.display_name || slug, levels, ctxWin);
      }
    }
  } catch { /* ignore */ }
  return { defaultModel, defaultReasoningEffort, models: list };
}

export class CodexWorkerRunner extends EventEmitter {
  constructor({
    command = '',
    argsPrefix = [],
    storage,
    secrets,
    storageDir = process.env.DEV_EPOCH_WORKBENCH_HOME || join(homedir(), '.dev-epoch-workbench'),
  } = {}) {
    super();
    this.command = command || findCodexExecutable();
    this.argsPrefix = Array.isArray(argsPrefix) ? argsPrefix : [];
    this.storage = storage;
    this.secrets = secrets;
    this.sessionsDir = join(storageDir, 'codex-sessions');
    this.sessions = new Map();
    this.activeChildren = new Map(); // nativeId -> childProcess
    this.cachedHealth = null;
    this.quotaCache = null;
    this._loadPersistedSessions();
  }

  _loadPersistedSessions() {
    if (!existsSync(this.sessionsDir)) return;
    try {
      for (const file of readdirSync(this.sessionsDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const rec = JSON.parse(readFileSync(join(this.sessionsDir, file), 'utf8'));
          if (rec?.nativeId && rec?.id) {
            rec.state = 'idle';
            this.sessions.set(rec.nativeId, rec);
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  _saveSession(rec) {
    try {
      mkdirSync(this.sessionsDir, { recursive: true });
      const file = join(this.sessionsDir, `${rec.nativeId}.json`);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8');
      renameSync(tmp, file);
    } catch { /* ignore */ }
  }

  detectStatus() {
    const catalog = readCodexLocalModels();
    if (this.cachedHealth && Date.now() - this.cachedHealth.checkedAt < 60_000) {
      return {
        ...this.cachedHealth,
        defaultModel: catalog.defaultModel,
        defaultReasoningEffort: catalog.defaultReasoningEffort,
        models: catalog.models,
      };
    }
    try {
      const out = execFileSync(this.command, [...this.argsPrefix, '--version'], {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
      }).trim();
      this.cachedHealth = {
        engine: 'codex',
        name: 'Codex CLI',
        available: true,
        connected: true,
        version: out.replace(/^codex(?:-cli)?\s*/i, '') || out,
        executable: this.command,
        defaultModel: catalog.defaultModel,
        defaultReasoningEffort: catalog.defaultReasoningEffort,
        models: catalog.models,
        checkedAt: Date.now(),
      };
    } catch (err) {
      this.cachedHealth = {
        engine: 'codex',
        name: 'Codex CLI',
        available: false,
        connected: false,
        version: null,
        executable: this.command,
        defaultModel: catalog.defaultModel,
        defaultReasoningEffort: catalog.defaultReasoningEffort,
        models: catalog.models,
        error: err instanceof Error ? err.message : String(err),
        checkedAt: Date.now(),
      };
    }
    return this.cachedHealth;
  }

  availableModelSlugs() {
    return readCodexLocalModels().models.map(m => m.id);
  }

  _normalizeCodexRateLimits(rawRl, { source = 'live', fetchedAt = Date.now() } = {}) {
    if (!rawRl || typeof rawRl !== 'object') return null;
    const list = [];
    const byId = rawRl.rateLimitsByLimitId && typeof rawRl.rateLimitsByLimitId === 'object'
      ? Object.values(rawRl.rateLimitsByLimitId)
      : (rawRl.rateLimits ? [rawRl.rateLimits] : [rawRl]);

    const seen = new Set();
    const groups = [];
    for (const rl of byId) {
      if (!rl || typeof rl !== 'object') continue;
      const key = String(rl.limitId || rl.limit_id || 'codex');
      if (seen.has(key)) continue;
      seen.add(key);

      const mkBucket = (b, fallbackWindow) => {
        if (!b || typeof b !== 'object') return null;
        const usedPct = Number(b.usedPercent ?? b.used_percent);
        if (!Number.isFinite(usedPct)) return null;
        const remPct = Math.max(0, Math.min(100, Math.round(100 - usedPct)));
        const mins = Number(b.windowDurationMins ?? b.window_minutes ?? 0);
        const win = mins >= 5000 ? 'weekly' : mins > 0 && mins <= 600 ? '5h' : fallbackWindow;
        const resetsAtSec = Number(b.resetsAt ?? b.resets_at ?? 0);
        const resetTime = resetsAtSec > 0 ? new Date(resetsAtSec * 1000).toISOString() : '';
        const name = win === '5h'
          ? '5 小时剩余'
          : win === 'weekly'
            ? '每周剩余'
            : mins > 0
              ? `${Math.round(mins / 60)} 小时剩余`
              : '周期剩余';
        return {
          id: `${key}-${win}`,
          name,
          window: win,
          usedPct: Math.round(usedPct),
          remainingPct: remPct,
          remainingFraction: remPct / 100,
          resetTime,
        };
      };

      const buckets = [
        mkBucket(rl.primary, '5h'),
        mkBucket(rl.secondary, 'weekly'),
      ].filter(Boolean);

      const plan = String(rl.planType || rl.plan_type || '').trim();
      const creditsObj = rl.credits && typeof rl.credits === 'object' ? rl.credits : null;
      const creditsBalance = creditsObj?.balance != null && creditsObj.balance !== ''
        ? Number(creditsObj.balance)
        : null;

      groups.push({
        name: rl.limitName || rl.limit_name || (key === 'codex' ? 'ChatGPT · Codex' : key),
        description: plan ? `订阅方案：${plan.toUpperCase()}` : '',
        planType: plan,
        credits: creditsObj ? {
          hasCredits: Boolean(creditsObj.hasCredits ?? creditsObj.has_credits),
          unlimited: Boolean(creditsObj.unlimited),
          balance: Number.isFinite(creditsBalance) ? creditsBalance.toFixed(2) : '',
        } : null,
        buckets,
      });
      list.push(key);
    }
    if (!groups.length) return null;
    return {
      ok: true,
      engine: 'codex',
      source,
      fetchedAt,
      planType: groups[0]?.planType || '',
      credits: groups[0]?.credits || null,
      groups,
    };
  }

  _readLatestRolloutRateLimits(codexHomeOverride = '') {
    const codexHome = codexHomeOverride || process.env.CODEX_HOME || join(homedir(), '.codex');
    const sessionsRoot = join(codexHome, 'sessions');
    if (!existsSync(sessionsRoot)) return null;
    try {
      const years = readdirSync(sessionsRoot).sort().reverse();
      for (const y of years) {
        const yDir = join(sessionsRoot, y);
        let months;
        try { months = readdirSync(yDir).sort().reverse(); } catch { continue; }
        for (const m of months) {
          const mDir = join(yDir, m);
          let days;
          try { days = readdirSync(mDir).sort().reverse(); } catch { continue; }
          for (const d of days) {
            const dDir = join(mDir, d);
            let files;
            try { files = readdirSync(dDir).filter(f => f.endsWith('.jsonl')).sort().reverse(); } catch { continue; }
            for (const f of files.slice(0, 8)) {
              try {
                const raw = readFileSync(join(dDir, f), 'utf8');
                const lines = raw.split(/\r?\n/);
                for (let i = lines.length - 1; i >= 0; i -= 1) {
                  if (!lines[i] || !lines[i].includes('rate_limits')) continue;
                  const o = JSON.parse(lines[i]);
                  if (o?.payload?.rate_limits) {
                    const norm = this._normalizeCodexRateLimits(o.payload.rate_limits, { source: 'rollout' });
                    if (norm) return norm;
                  }
                }
              } catch { /* skip unreadable file */ }
            }
          }
        }
      }
    } catch { /* ignore */ }
    return null;
  }

  async queryQuota({ force = false } = {}) {
    if (!force && this.quotaCache && Date.now() - this.quotaCache.fetchedAt < 30_000) {
      return this.quotaCache;
    }
    const isMockNode = this.argsPrefix.length > 0 || /node(?:\.exe)?$/i.test(String(this.command || ''));
    if (isMockNode) {
      const mockRes = this._normalizeCodexRateLimits({
        limitId: 'codex',
        planType: 'plus',
        primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: Math.floor((Date.now() + 3 * 3600_000) / 1000) },
        secondary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: Math.floor((Date.now() + 5 * 86400_000) / 1000) },
        credits: { hasCredits: true, unlimited: false, balance: '1116.73' },
      }, { source: 'mock' });
      this.quotaCache = mockRes;
      return mockRes;
    }

    const health = this.detectStatus();
    if (!health.available) {
      throw new Error(`本机未检测到可用 Codex CLI：${health.error || '请确认已安装并登录 Codex'}`);
    }

    // 1. Fast live query via official `codex app-server` JSON-RPC `account/rateLimits/read`
    try {
      const raw = await new Promise((resolve, reject) => {
        const child = spawn(this.command, [...this.argsPrefix, 'app-server'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let buf = '';
        let nextId = 1;
        const pending = new Map();
        const overallTimer = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          reject(new Error('Codex 额度查询超时'));
        }, 8000);

        const cleanup = () => {
          clearTimeout(overallTimer);
          try { child.kill(); } catch { /* ignore */ }
        };

        child.on('error', err => { cleanup(); reject(err); });
        child.stdout.on('data', chunk => {
          buf += chunk.toString('utf8');
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg.id && pending.has(msg.id)) {
              const entry = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.error) entry.reject(new Error(msg.error.message || 'Codex RPC error'));
              else entry.resolve(msg.result);
            }
          }
        });

        const rpc = (method, params = {}) => new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
          } catch (e) {
            pending.delete(id);
            rej(e);
          }
        });

        void (async () => {
          try {
            await rpc('initialize', { clientInfo: { name: 'dev-epoch-workbench', version: '0.1.0' } });
            const rl = await rpc('account/rateLimits/read', {});
            cleanup();
            resolve(rl);
          } catch (e) {
            cleanup();
            reject(e);
          }
        })();
      });

      const norm = this._normalizeCodexRateLimits(raw, { source: 'live' });
      if (norm) {
        this.quotaCache = norm;
        return norm;
      }
    } catch {
      // Fallback to latest rollout snapshot below
    }

    // 2. Fallback: latest local rollout rate_limits snapshot
    const fallback = this._readLatestRolloutRateLimits();
    if (fallback) {
      this.quotaCache = fallback;
      return fallback;
    }
    throw new Error('暂未获取到 ChatGPT (Codex) 额度信息，请确认已执行 codex login');
  }

  _inferStoredContextWindow(rec) {
    const catalog = readCodexLocalModels();
    const fallbackSize = inferContextWindowSize('codex', rec?.model || catalog.defaultModel || '', catalog.models);
    if (rec?.contextWindow?.size > 0 && rec.contextWindow.used > 0 && rec.contextWindow.used < rec.contextWindow.size) {
      return rec.contextWindow;
    }
    if (rec?.codexThreadId) {
      const rollout = readCodexRolloutTelemetry(rec.codexThreadId);
      if (rollout?.contextWindow) {
        rec.contextWindow = rollout.contextWindow;
        return rollout.contextWindow;
      }
    }
    if (rec?.contextWindow?.size > 0 && rec.contextWindow.used < rec.contextWindow.size) {
      return rec.contextWindow;
    }
    const lastAsst = [...(rec?.messages || [])].reverse().find(m => m.role === 'assistant' && m.usage);
    const u = normalizeUsage(lastAsst?.usage);
    if (!u) return { used: 0, size: fallbackSize };
    // `turn.completed.usage` is cumulative across all tool steps in a turn — never treat multi-step sum as single-request context!
    const toolSteps = Math.max(1, (lastAsst?.toolCalls?.length || 0) + 1);
    const estimated = toolSteps > 1
      ? Math.min(Math.round(fallbackSize * 0.95), Math.round(u.totalTokens / toolSteps))
      : Math.min(fallbackSize, u.totalTokens);
    return { used: estimated, size: fallbackSize };
  }

  listSessions() {
    return [...this.sessions.values()].map(rec => ({
      id: rec.id,
      cwd: rec.cwd,
      title: rec.title,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      state: rec.state || 'idle',
      engine: 'codex',
      model: rec.model || '',
      contextWindow: this._inferStoredContextWindow(rec),
      isSpecialistChild: true,
      ref: { provider: 'codex', hostId: 'local', nativeId: rec.nativeId },
    }));
  }

  statusFor(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    return rec ? (rec.state || 'idle') : 'unknown';
  }

  canResumeSession(sessionKey) {
    try {
      const parsed = parseSessionKey(sessionKey);
      if (parsed.provider !== 'codex') return false;
      const rec = this.sessions.get(parsed.nativeId);
      return Boolean(rec && rec.codexThreadId && rec.state !== 'running');
    } catch {
      return false;
    }
  }

  conversation(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('未找到该 Codex 专精会话记录');
    return {
      id: rec.id,
      title: rec.title,
      cwd: rec.cwd,
      state: rec.state || 'idle',
      engine: 'codex',
      model: rec.model || '',
      models: null,
      modes: null,
      configOptions: null,
      contextWindow: this._inferStoredContextWindow(rec),
      turns: rec.turns || [],
      messages: rec.messages || [],
      pendingApprovals: [],
      pendingQuestions: [],
    };
  }

  async rename(sessionKey, title) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('会话不存在');
    rec.title = String(title || '').trim().slice(0, 180) || 'Codex 专精任务';
    this._saveSession(rec);
    return rec.title;
  }

  async deleteSession(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    try { this.interrupt(sessionKey); } catch { /* ignore */ }
    this.sessions.delete(parsed.nativeId);
    const file = join(this.sessionsDir, `${parsed.nativeId}.json`);
    try { if (existsSync(file)) unlinkSync(file); } catch { /* ignore */ }
    return { ok: true, deletedId: sessionKey };
  }

  interrupt(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    const child = this.activeChildren.get(parsed.nativeId);
    if (child && !child.killed) {
      try { child.kill(); } catch { /* ignore */ }
    }
    return { ok: true };
  }

  async probeModel({ model = '', reasoningEffort = '', timeoutSec = 35 } = {}) {
    const health = this.detectStatus();
    if (!health.available) {
      throw new Error(`本机未检测到可用 Codex CLI（${health.executable}）：${health.error || '请确认已安装 codex'}`);
    }
    const startedAt = Date.now();
    const cleanModel = String(model || '').trim();
    const cleanEffort = String(reasoningEffort || '').trim();
    const args = [
      ...this.argsPrefix,
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--ephemeral',
      '-s', 'read-only',
      '-C', tmpdir(),
    ];
    if (cleanModel) args.push('-m', cleanModel);
    if (cleanEffort) args.push('-c', `model_reasoning_effort=${JSON.stringify(cleanEffort)}`);
    args.push('-');

    let stderrBuf = '';
    let replyText = '';
    let errorFromEvents = '';
    let timedOut = false;

    await new Promise((resolve, reject) => {
      const child = spawn(this.command, args, {
        cwd: tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch { /* ignore */ }
      }, timeoutSec * 1000);

      child.stderr.on('data', chunk => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
      });

      const readDone = (async () => {
        for await (const line of jsonlLines(child.stdout)) {
          if (!line.trim()) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev?.type === 'error' || ev?.type === 'turn.failed') {
            errorFromEvents = ev.message || ev.error?.message || JSON.stringify(ev);
          }
          const item = ev?.item || ev?.data?.item;
          if (item && (item.type === 'agent_message' || item.type === 'message')) {
            const txt = typeof item.text === 'string'
              ? item.text
              : Array.isArray(item.content) ? item.content.map(c => c.text || '').join('') : '';
            if (txt) replyText = txt;
          }
        }
      })();

      child.on('error', err => {
        clearTimeout(timer);
        reject(new Error(`启动 Codex CLI 失败：${err.message}`));
      });

      child.on('close', async code => {
        clearTimeout(timer);
        await readDone.catch(() => {});
        if (timedOut) {
          reject(new Error(`Codex 模型探测超时（>${timeoutSec}s）`));
          return;
        }
        if (code !== 0 || errorFromEvents) {
          const reason = errorFromEvents || stderrBuf.trim() || `退出码 ${code}`;
          reject(new Error(`Codex 模型「${cleanModel || '默认模型'}」检测失败：${reason.slice(0, 280)}`));
          return;
        }
        resolve();
      });

      try {
        child.stdin.write('Reply with OK only. Do not run any tools.', 'utf8');
        child.stdin.end();
      } catch { /* ignore */ }
    });

    const durationMs = Date.now() - startedAt;
    const availableModels = this.availableModelSlugs();
    return {
      ok: true,
      engine: 'codex',
      model: cleanModel || `默认模型 (Codex v${health.version})`,
      durationMs,
      availableModels,
      message: `Codex ${cleanModel ? `模型「${cleanModel}」` : '默认模型'}${cleanEffort ? `（思考强度 ${cleanEffort}）` : ''}检测通过（${durationMs}ms）`,
      reply: replyText.trim().slice(0, 80) || 'OK',
    };
  }

  async runSpecialistTask({
    cwd,
    title = 'Codex 专精任务',
    prompt,
    capability = 'readonly',
    model = '',
    reasoningEffort = '',
    mcpServerIds = [],
    outputSchemaMode = 'structured',
    timeoutSec = 300,
    resumeSessionId = '',
    onProgress = null,
    onSessionCreated = null,
  }) {
    let existingRec = null;
    if (resumeSessionId) {
      try {
        const parsed = parseSessionKey(resumeSessionId);
        const cand = this.sessions.get(parsed.nativeId);
        if (cand && cand.codexThreadId && cand.state !== 'running') {
          existingRec = cand;
        }
      } catch { /* fallback to fresh session */ }
    }

    const isResume = Boolean(existingRec);
    const nativeId = isResume ? existingRec.nativeId : `cdx-${randomUUID().slice(0, 12)}`;
    const id = isResume ? existingRec.id : makeSessionKey('codex', nativeId);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const turnNum = isResume ? ((existingRec.turns?.length || 0) + 1) : 1;
    const turnId = `turn-${now}-${turnNum}`;
    const baseSeq = isResume ? (existingRec.messages?.length || 0) : 0;

    const userMessage = {
      seq: baseSeq + 1,
      itemId: `${turnId}-user`,
      turnId,
      turnStatus: 'inProgress',
      role: 'user',
      text: prompt,
      time: nowIso,
      canFork: false,
    };
    const assistantMessage = {
      seq: baseSeq + 2,
      itemId: `${turnId}-assistant`,
      turnId,
      turnStatus: 'inProgress',
      role: 'assistant',
      text: '',
      thinking: '',
      toolCalls: [],
      activities: [],
      model: model || existingRec?.model || '',
      time: nowIso,
      canFork: false,
    };
    const turnRec = { id: turnId, status: 'inProgress', startedAt: nowIso };

    let rec;
    if (isResume) {
      rec = existingRec;
      rec.updatedAt = now;
      rec.state = 'running';
      if (model) rec.model = model;
      rec.turns = [...(rec.turns || []), turnRec];
      rec.messages = [...(rec.messages || []), userMessage, assistantMessage];
    } else {
      rec = {
        id,
        nativeId,
        codexThreadId: '',
        cwd,
        title,
        model: model || '',
        capability,
        createdAt: now,
        updatedAt: now,
        state: 'running',
        turns: [turnRec],
        messages: [userMessage, assistantMessage],
      };
      this.sessions.set(nativeId, rec);
    }
    this._saveSession(rec);
    if (typeof onSessionCreated === 'function') {
      try { onSessionCreated(id, turnId); } catch { /* ignore */ }
    }

    const sandboxMode = capability === 'write' ? 'workspace-write' : 'read-only';
    const args = isResume
      ? [
          ...this.argsPrefix,
          'exec',
          'resume',
          '--json',
          '--skip-git-repo-check',
        ]
      : [
          ...this.argsPrefix,
          'exec',
          '--json',
          '--skip-git-repo-check',
          '-s', sandboxMode,
          '-C', cwd,
        ];
    if (model) args.push('-m', model);
    if (reasoningEffort) args.push('-c', `model_reasoning_effort=${JSON.stringify(String(reasoningEffort).trim())}`);

    let schemaFile = '';
    if (outputSchemaMode === 'structured') {
      schemaFile = join(tmpdir(), `dev-epoch-codex-schema-${nativeId}-${turnNum}.json`);
      writeFileSync(schemaFile, JSON.stringify(STRUCTURED_OUTPUT_SCHEMA, null, 2), 'utf8');
      args.push('--output-schema', schemaFile);
    }

    const store = this.storage?.read();
    if (mcpServerIds?.length && store) {
      args.push(...buildCodexMcpCliArgs(mcpServerIds, store, this.secrets));
    }

    if (isResume) {
      args.push(rec.codexThreadId);
    }
    // Read prompt cleanly from stdin
    args.push('-');

    let stderrBuf = '';
    let lastAgentText = '';
    let timedOut = false;

    try {
      await new Promise((resolve, reject) => {
        const child = spawn(this.command, args, {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        this.activeChildren.set(nativeId, child);

        const timer = timeoutSec > 0 ? setTimeout(() => {
          timedOut = true;
          try { child.kill(); } catch { /* ignore */ }
        }, timeoutSec * 1000) : null;

        child.stderr.on('data', chunk => {
          stderrBuf += chunk.toString('utf8');
          if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);
        });

        const readDone = (async () => {
          for await (const line of jsonlLines(child.stdout)) {
            if (!line.trim()) continue;
            let ev;
            try { ev = JSON.parse(line); } catch { continue; }
            this._handleCodexEvent(ev, rec, turnId, assistantMessage, msg => {
              lastAgentText = msg;
            }, onProgress);
          }
        })();

        child.on('error', err => {
          if (timer) clearTimeout(timer);
          reject(new Error(`启动 Codex CLI 失败：${err.message}`));
        });

        child.on('close', async code => {
          if (timer) clearTimeout(timer);
          await readDone.catch(() => {});
          this.activeChildren.delete(nativeId);
          if (timedOut) {
            reject(new Error(`Codex 执行超时（>${timeoutSec}s）`));
            return;
          }
          if (code !== 0 && !lastAgentText && !assistantMessage.text) {
            reject(new Error(`Codex 退出码 ${code}：${stderrBuf.trim().slice(0, 320) || '未知错误'}`));
            return;
          }
          resolve();
        });

        try {
          child.stdin.write(prompt, 'utf8');
          child.stdin.end();
        } catch { /* ignore */ }
      });

      const rawOutput = (lastAgentText || assistantMessage.text || '').trim();
      let structured = null;
      if (rawOutput.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawOutput);
          if (parsed && typeof parsed === 'object' && typeof parsed.summary === 'string') {
            structured = parsed;
          }
        } catch { /* keep freeform */ }
      }

      if (structured && !assistantMessage.text.includes('## 摘要')) {
        const pretty = [
          structured.summary,
          structured.changedFiles?.length ? `\n\n**变更文件**：\n${structured.changedFiles.map(f => `- \`${f}\``).join('\n')}` : '',
          structured.verification ? `\n\n**验证结果**：${structured.verification}` : '',
          structured.risks?.length ? `\n\n**注意事项**：\n${structured.risks.map(r => `- ${r}`).join('\n')}` : '',
        ].join('').trim();
        assistantMessage.text = pretty;
      }

      // Read true single-request context occupancy (last_token_usage / model_context_window) from Codex rollout JSONL
      if (rec.codexThreadId) {
        const rollout = readCodexRolloutTelemetry(rec.codexThreadId);
        if (rollout?.contextWindow) {
          rec.contextWindow = rollout.contextWindow;
        }
        if (!assistantMessage.usage && rollout?.totalUsage) {
          assistantMessage.usage = rollout.totalUsage;
          turnRec.usage = rollout.totalUsage;
        }
      }

      rec.state = 'idle';
      rec.updatedAt = Date.now();
      turnRec.status = 'completed';
      if (assistantMessage.usage) turnRec.usage = assistantMessage.usage;
      userMessage.turnStatus = 'completed';
      assistantMessage.turnStatus = 'completed';
      this._saveSession(rec);

      return {
        childSessionId: id,
        childTurnId: turnId,
        resumed: isResume,
        usage: assistantMessage.usage || null,
        rawText: rawOutput,
        structured: structured || {
          summary: rawOutput || 'Codex 已完成执行（无文字输出）',
          changedFiles: [],
          verification: '详见子会话记录',
          risks: [],
        },
      };
    } catch (err) {
      // Even on timeout/cancel, recover partial total_token_usage & contextWindow from rollout JSONL
      if (rec.codexThreadId) {
        const rollout = readCodexRolloutTelemetry(rec.codexThreadId);
        if (rollout?.contextWindow) rec.contextWindow = rollout.contextWindow;
        if (!assistantMessage.usage && rollout?.totalUsage) {
          assistantMessage.usage = rollout.totalUsage;
          turnRec.usage = rollout.totalUsage;
        }
      }
      rec.state = 'error';
      rec.updatedAt = Date.now();
      turnRec.status = 'failed';
      userMessage.turnStatus = 'failed';
      assistantMessage.turnStatus = 'failed';
      assistantMessage.text = assistantMessage.text || `执行失败：${err instanceof Error ? err.message : String(err)}`;
      this._saveSession(rec);
      throw err;
    } finally {
      if (schemaFile) {
        try { unlinkSync(schemaFile); } catch { /* ignore */ }
      }
    }
  }

  _handleCodexEvent(ev, rec, turnId, assistantMessage, setLastText, onProgress) {
    if (!ev || typeof ev !== 'object') return;
    const item = ev.item || ev.data?.item || null;
    const type = ev.type || '';

    if (type === 'thread.started' && typeof ev.thread_id === 'string' && ev.thread_id.trim()) {
      rec.codexThreadId = ev.thread_id.trim();
      this._saveSession(rec);
    }

    const rawUsage = ev.usage || ev.data?.usage || (type === 'turn.completed' ? ev.turn?.usage : null);
    if (rawUsage) {
      const parsed = normalizeUsage(rawUsage);
      if (parsed) {
        assistantMessage.usage = addUsage(assistantMessage.usage, { ...parsed, calls: 1 });
        const curTurn = (rec.turns || []).find(t => t.id === turnId) || rec.turns?.[0];
        if (curTurn) curTurn.usage = assistantMessage.usage;
        // Only use turn.completed usage as fallback contextWindow when no rollout telemetry exists and it fits within window
        const catalog = readCodexLocalModels();
        const size = inferContextWindowSize('codex', rec.model || catalog.defaultModel || '', catalog.models);
        if (parsed.totalTokens <= size) {
          rec.contextWindow = { used: parsed.totalTokens, size };
        }
      }
    }

    if (item && (type === 'item.started' || type === 'item.updated' || type === 'item.completed')) {
      const itemType = item.type || '';
      const nowIso = new Date().toISOString();
      if (itemType === 'reasoning' || itemType === 'thought') {
        const txt = item.text || item.summary || '';
        if (txt) {
          const itemId = item.id || '';
          const existingAct = itemId
            ? assistantMessage.activities.find(a => a.kind === 'thought' && a.itemId === itemId)
            : null;
          if (existingAct) {
            existingAct.text = txt;
            existingAct.endedAt = nowIso;
          } else {
            assistantMessage.thinking = assistantMessage.thinking ? `${assistantMessage.thinking}\n${txt}` : txt;
            assistantMessage.activities.push({ kind: 'thought', ...(itemId ? { itemId } : {}), text: txt, startedAt: nowIso, endedAt: nowIso });
          }
          onProgress?.({ phase: 'thinking', detail: txt.slice(0, 120) });
        }
      } else if (itemType === 'agent_message' || itemType === 'message') {
        const txt = typeof item.text === 'string'
          ? item.text
          : Array.isArray(item.content)
            ? item.content.map(c => c.text || '').join('')
            : '';
        if (txt) {
          const itemId = item.id || '';
          const existingAct = itemId
            ? assistantMessage.activities.find(a => a.kind === 'text' && a.itemId === itemId)
            : null;
          if (existingAct) {
            existingAct.text = txt;
            existingAct.endedAt = nowIso;
          } else {
            const lastAct = assistantMessage.activities[assistantMessage.activities.length - 1];
            if (!itemId && lastAct?.kind === 'text' && !lastAct.itemId) {
              lastAct.text = txt;
              lastAct.endedAt = nowIso;
            } else {
              assistantMessage.activities.push({ kind: 'text', ...(itemId ? { itemId } : {}), text: txt, startedAt: nowIso, endedAt: nowIso });
            }
          }
          setLastText(txt);
          assistantMessage.text = assistantMessage.activities
            .filter(a => a.kind === 'text' && a.text)
            .map(a => a.text)
            .join('\n\n') || txt;
          onProgress?.({ phase: 'writing', detail: txt.slice(0, 120) });
        }
      } else if (itemType === 'command_execution' || itemType === 'tool_call' || itemType === 'mcp_tool_call' || itemType === 'file_change') {
        const callId = item.id || `cdx-tc-${assistantMessage.toolCalls.length + 1}`;
        const title = item.command
          ? `执行命令：${item.command}`
          : item.tool
            ? `调用工具：${item.tool}`
            : itemType === 'file_change'
              ? `修改文件：${(item.changes || []).map(c => c.path).join(', ')}`
              : itemType;
        const status = type === 'item.completed'
          ? (item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0) ? 'failed' : 'completed')
          : 'in_progress';
        const prevTc = assistantMessage.toolCalls.find(x => x.callId === callId);
        const tc = {
          callId,
          name: itemType,
          title,
          status,
          input: item.command || item.arguments || item.changes || null,
          output: String(item.aggregated_output || item.output || '').slice(0, 3000),
          startedAt: prevTc?.startedAt || nowIso,
          ...(type === 'item.completed' ? { endedAt: nowIso } : {}),
        };
        const idx = assistantMessage.toolCalls.findIndex(x => x.callId === callId);
        if (idx >= 0) {
          assistantMessage.toolCalls[idx] = tc;
          if (type === 'item.completed') {
            const act = assistantMessage.activities.find(a => a.kind === 'tool' && a.callId === callId);
            if (act && !act.endedAt) act.endedAt = nowIso;
          }
        } else {
          assistantMessage.toolCalls.push(tc);
          assistantMessage.activities.push({ kind: 'tool', callId, startedAt: nowIso, ...(type === 'item.completed' ? { endedAt: nowIso } : {}) });
        }
        onProgress?.({ phase: 'tool', detail: title.slice(0, 120) });
      }
      return;
    }

    // Fallback for simpler JSONL shapes (e.g. { type: 'message', text: '...' })
    if (typeof ev.text === 'string' && (type === 'agent_message' || type === 'message' || type === 'final')) {
      setLastText(ev.text);
      assistantMessage.text = ev.text;
    }
  }

  close() {
    for (const child of this.activeChildren.values()) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this.activeChildren.clear();
  }
}
