import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeSessionKey, parseSessionKey } from '../shared/session-id.mjs';
import { normalizeUsage, addUsage, inferContextWindowSize } from '../shared/token-usage.mjs';
import { listWorkspaceFiles, readWorkspaceFileContext, searchWorkspaceText } from '../core/workspace-tools.mjs';
import { resolveProjectActiveRules } from '../core/rules-sync.mjs';
import {
  testWorkBuddyProvider,
  probeWorkBuddyModel,
  chatStreamWorkBuddy,
  getWorkBuddyCredits,
  getWorkBuddyModelContextWindow,
} from './workbuddy-bridge.mjs';

export function providerSecretKey(providerId) {
  return `provider:${providerId}:apiKey`;
}

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function normalizeApiFormat(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'anthropic') return 'anthropic';
  if (v === 'workbuddy') return 'workbuddy';
  return 'openai';
}

export function normalizeCustomHeaders(input) {
  const out = {};
  if (!input) return out;
  if (typeof input === 'string') {
    for (const rawLine of input.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (!k || !v || /^host$|^content-length$/i.test(k)) continue;
      out[k] = v;
      if (Object.keys(out).length >= 16) break;
    }
    return out;
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    for (const [rawK, rawV] of Object.entries(input)) {
      const k = String(rawK || '').trim();
      const v = String(rawV ?? '').trim();
      if (!k || !v || /^host$|^content-length$/i.test(k)) continue;
      out[k] = v;
      if (Object.keys(out).length >= 16) break;
    }
  }
  return out;
}

export function resolveApiBaseUrl(baseUrl, apiFormat = 'openai') {
  let clean = normalizeBaseUrl(baseUrl);
  if (!clean) return '';
  const fmt = normalizeApiFormat(apiFormat);
  if (fmt === 'workbuddy') {
    return clean;
  }
  if (fmt === 'anthropic') {
    clean = clean.replace(/\/v1\/messages$/i, '').replace(/\/messages$/i, '').replace(/\/v1$/i, '');
    return clean;
  }
  clean = clean.replace(/\/chat\/completions$/i, '').replace(/\/models$/i, '');
  try {
    const u = new URL(clean);
    if (!u.pathname || u.pathname === '/') {
      return `${clean}/v1`;
    }
  } catch { /* keep as-is */ }
  return clean;
}

function buildProviderHeaders({ apiKey = '', apiFormat = 'openai', customHeaders = null } = {}) {
  const fmt = normalizeApiFormat(apiFormat);
  const headers = { 'content-type': 'application/json' };
  if (fmt === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) {
      headers['x-api-key'] = apiKey;
      headers.authorization = `Bearer ${apiKey}`;
    }
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const extra = normalizeCustomHeaders(customHeaders);
  for (const [k, v] of Object.entries(extra)) {
    headers[k] = v;
  }
  return headers;
}

function parseDataUrlImage(url) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(String(url || ''));
  if (!m) return null;
  return { media_type: m[1], data: m[2] };
}

function toAnthropicTools(toolDefs = []) {
  return (toolDefs || []).map(t => ({
    name: t.function?.name || t.name || 'tool',
    description: t.function?.description || '',
    input_schema: t.function?.parameters || { type: 'object', properties: {} },
  }));
}

function toAnthropicMessages(llmHistory = []) {
  const out = [];
  const pushOrMerge = (role, blocks) => {
    const valid = blocks.filter(Boolean);
    if (!valid.length) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...valid);
    } else {
      out.push({ role, content: valid });
    }
  };

  for (const msg of llmHistory || []) {
    if (!msg || !msg.role) continue;
    if (msg.role === 'user') {
      const blocks = [];
      if (typeof msg.content === 'string') {
        if (msg.content.trim()) blocks.push({ type: 'text', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part?.type === 'text' && part.text) {
            blocks.push({ type: 'text', text: part.text });
          } else if (part?.type === 'image_url' && part.image_url?.url) {
            const img = parseDataUrlImage(part.image_url.url);
            if (img) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } });
          }
        }
      }
      pushOrMerge('user', blocks.length ? blocks : [{ type: 'text', text: ' ' }]);
    } else if (msg.role === 'assistant') {
      const blocks = [];
      if (typeof msg.content === 'string' && msg.content) {
        blocks.push({ type: 'text', text: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          let parsedInput = {};
          try { parsedInput = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { parsedInput = {}; }
          blocks.push({
            type: 'tool_use',
            id: tc.id || `toolu_${Date.now()}`,
            name: tc.function?.name || 'tool',
            input: parsedInput && typeof parsedInput === 'object' ? parsedInput : {},
          });
        }
      }
      pushOrMerge('assistant', blocks.length ? blocks : [{ type: 'text', text: ' ' }]);
    } else if (msg.role === 'tool') {
      pushOrMerge('user', [{
        type: 'tool_result',
        tool_use_id: msg.tool_call_id || `toolu_${Date.now()}`,
        content: String(msg.content ?? ''),
      }]);
    }
  }
  return out;
}

function anthropicThinkingBudget(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (e === 'low') return 2048;
  if (e === 'medium') return 6144;
  if (e === 'high' || e === 'xhigh') return 12288;
  return 0;
}

function normalizeAnthropicUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uncachedIn = Number(raw.input_tokens || 0);
  const cacheRead = Number(raw.cache_read_input_tokens || 0);
  const cacheCreate = Number(raw.cache_creation_input_tokens || 0);
  const out = Number(raw.output_tokens || 0);
  const totalIn = uncachedIn + cacheRead + cacheCreate;
  if (!totalIn && !out) return null;
  return normalizeUsage({
    input_tokens: totalIn,
    output_tokens: out,
    cached_read_tokens: cacheRead,
    cached_write_tokens: cacheCreate,
    total_tokens: totalIn + out,
  });
}

const READONLY_WS_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'ws_list_files',
      description: '按关键词列出当前项目工作区内的文件相对路径（只读）',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '文件名或路径过滤词，留空列出前 40 个文件' },
          limit: { type: 'number', description: '最大返回条数，默认 30，上限 60' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ws_read_file',
      description: '读取当前项目工作区内某个文本/代码文件的内容（只读，限制在工作区目录内；大文件支持传 startLine/endLine 分段读取）',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对于工作区根目录的文件路径' },
          startLine: { type: 'number', description: '可选：起始行号（从 1 开始）' },
          endLine: { type: 'number', description: '可选：结束行号' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ws_search_text',
      description: '在整个项目工作区的所有源码文件中高速搜索包含指定关键词的行（只读，无 80 文件限制）',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要搜索的关键词（不区分大小写）' },
          fileFilter: { type: 'string', description: '可选文件名或目录路径过滤词' },
        },
        required: ['query'],
      },
    },
  },
];

const HUB_ORCHESTRATOR_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_specialists',
      description: '查看当前可用的专精模型清单（名称、底层引擎与模型、只读/编码权限、职责与挂载的外部 MCP）',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delegate_task',
      description: '将子任务委派给指定专精模型执行。默认同中枢按专精与仓库复用会话；长任务若返回 status="running"/"already_running"，请调用 wait_delegation(runId) 继续等待，切勿重复派单。',
      parameters: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: '专精角色 ID（先调用 list_specialists 获取）' },
          brief: { type: 'string', description: '清晰、自包含的任务目标、背景约束与验收标准' },
          cwd: { type: 'string', description: '可选：目标仓库或工作区的本地绝对路径（中枢目录与业务代码仓库不同或跨仓库协作时务必显式传入）' },
          files: { type: 'array', items: { type: 'string' }, description: '可选：与任务直接相关的文件路径列表' },
          expectedOutput: { type: 'string', description: '可选：期望返回的结构化重点' },
          newSession: { type: 'boolean', description: '可选：默认 false 复用已有专精会话；传 true 强制新开空白专精会话' },
        },
        required: ['agentId', 'brief'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'wait_delegation',
      description: '继续等待正在执行的专精委派任务（当 delegate_task 返回 running / already_running 时使用）',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: '委派任务 runId' },
        },
        required: ['runId'],
      },
    },
  },
];

const ASK_QUESTION_TOOL = {
  type: 'function',
  function: {
    name: 'ask_user_question',
    description: '当需求存在歧义或需要用户做方案选型时，在工作台界面弹出交互式选择题卡片并等待用户提交回答',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '提问卡片标题' },
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              question: { type: 'string' },
              description: { type: 'string' },
              multiSelect: { type: 'boolean' },
              options: { type: 'array', items: { type: 'string' } },
            },
            required: ['question'],
          },
        },
      },
      required: ['questions'],
    },
  },
};

export async function testOpenAiProvider({ baseUrl, apiKey = '', model = '', apiFormat = 'openai', customHeaders = null }) {
  const fmt = normalizeApiFormat(apiFormat);
  if (fmt === 'workbuddy') {
    return testWorkBuddyProvider({ baseUrl: baseUrl || 'workbuddy://cn', model });
  }
  const cleanUrl = resolveApiBaseUrl(baseUrl, fmt);
  if (!cleanUrl) throw new Error('请填写 Base URL');
  const headers = buildProviderHeaders({ apiKey, apiFormat: fmt, customHeaders });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14000);
  try {
    const modelsUrl = fmt === 'anthropic' ? `${cleanUrl}/v1/models` : `${cleanUrl}/models`;
    const res = await fetch(modelsUrl, { method: 'GET', headers, signal: controller.signal }).catch(() => null);
    if (res && res.ok) {
      const data = await res.json().catch(() => ({}));
      const models = Array.isArray(data?.data)
        ? data.data.map(m => m.id).filter(Boolean).slice(0, 60)
        : [];
      return { ok: true, models, message: models.length ? `连接成功（${fmt === 'anthropic' ? 'Anthropic' : 'OpenAI'}），发现 ${models.length} 个模型` : '连接成功' };
    }
    // Some relays (especially Claude/AnyRouter relays) don't implement GET /models — fallback to a tiny 1-token chat check
    if (model) {
      if (fmt === 'anthropic') {
        const probe = await fetch(`${cleanUrl}/v1/messages`, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model,
            max_tokens: 16,
            messages: [{ role: 'user', content: 'ping' }],
            stream: false,
          }),
        });
        if (probe.ok) {
          return { ok: true, models: [model], message: `Anthropic 协议模型「${model}」测试调用成功` };
        }
        const errText = await probe.text().catch(() => '');
        throw new Error(`HTTP ${probe.status}: ${errText.slice(0, 220)}`);
      }
      const probe = await fetch(`${cleanUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 4,
          stream: false,
        }),
      });
      if (probe.ok) {
        return { ok: true, models: [model], message: `模型「${model}」测试调用成功` };
      }
      const errText = await probe.text().catch(() => '');
      throw new Error(`HTTP ${probe.status}: ${errText.slice(0, 200)}`);
    }
    if (res) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    throw new Error('无法连接到目标中转站，请检查 Base URL 与网络');
  } finally {
    clearTimeout(timer);
  }
}

export async function probeOpenAiModel({ baseUrl, apiKey = '', model = '', reasoningEffort = '', providerName = '', apiFormat = 'openai', customHeaders = null }) {
  const fmt = normalizeApiFormat(apiFormat);
  if (fmt === 'workbuddy') {
    return probeWorkBuddyModel({ baseUrl: baseUrl || 'workbuddy://cn', model, reasoningEffort, providerName });
  }
  const cleanUrl = resolveApiBaseUrl(baseUrl, fmt);
  if (!cleanUrl) throw new Error('供应商未配置 Base URL');
  const targetModel = String(model || '').trim();
  if (!targetModel) throw new Error('请填写要检测的模型名称，或为供应商设置默认模型');

  const headers = buildProviderHeaders({ apiKey, apiFormat: fmt, customHeaders });

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const cleanEffort = String(reasoningEffort || '').trim();
    if (fmt === 'anthropic') {
      const payload = {
        model: targetModel,
        max_tokens: 32,
        messages: [{ role: 'user', content: 'Reply with OK' }],
        stream: false,
      };
      const res = await fetch(`${cleanUrl}/v1/messages`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(payload),
      });
      const durationMs = Date.now() - startedAt;
      if (!res.ok) {
        let detail = '';
        try {
          const errJson = await res.json();
          detail = errJson?.error?.message || errJson?.message || JSON.stringify(errJson);
        } catch {
          detail = await res.text().catch(() => '');
        }
        throw new Error(`HTTP ${res.status}：${String(detail || '模型请求被拒绝').slice(0, 260)}`);
      }
      const data = await res.json().catch(() => ({}));
      const reply = (Array.isArray(data?.content) ? data.content : [])
        .map(b => b?.text || b?.thinking || '')
        .join('')
        .trim()
        .slice(0, 80);
      return {
        ok: true,
        engine: 'openai',
        model: data?.model || targetModel,
        durationMs,
        message: `${providerName ? `${providerName} · ` : ''}模型「${data?.model || targetModel}」可用（Anthropic · ${durationMs}ms）`,
        reply: reply || 'OK',
      };
    }

    const payload = {
      model: targetModel,
      messages: [{ role: 'user', content: 'Reply with OK' }],
      max_tokens: 16,
      stream: false,
    };
    if (cleanEffort) payload.reasoning_effort = cleanEffort;
    const res = await fetch(`${cleanUrl}/chat/completions`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
    const durationMs = Date.now() - startedAt;
    if (!res.ok) {
      let detail = '';
      try {
        const errJson = await res.json();
        detail = errJson?.error?.message || errJson?.message || JSON.stringify(errJson);
      } catch {
        detail = await res.text().catch(() => '');
      }
      throw new Error(`HTTP ${res.status}：${String(detail || '模型请求被拒绝').slice(0, 260)}`);
    }
    const data = await res.json().catch(() => ({}));
    const msg = data?.choices?.[0]?.message || {};
    const reply = String(msg.content || msg.reasoning_content || '').trim().slice(0, 80);
    return {
      ok: true,
      engine: 'openai',
      model: data?.model || targetModel,
      durationMs,
      message: `${providerName ? `${providerName} · ` : ''}模型「${data?.model || targetModel}」可用（${durationMs}ms）`,
      reply: reply || 'OK',
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`模型「${targetModel}」探测超时（>18s），请检查网络或 Base URL`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export class OpenAiCompatRuntime extends EventEmitter {
  constructor({
    storage,
    secrets,
    mcpPool,
    storageDir = process.env.DEV_EPOCH_WORKBENCH_HOME || join(homedir(), '.dev-epoch-workbench'),
    orchestratorHooks = null,
    questionHandler = null,
  } = {}) {
    super();
    this.storage = storage;
    this.secrets = secrets;
    this.mcpPool = mcpPool;
    this.sessionsDir = join(storageDir, 'openai-sessions');
    this.orchestratorHooks = orchestratorHooks;
    this.questionHandler = questionHandler;
    this.sessions = new Map(); // nativeId -> record
    this.activeControllers = new Map(); // nativeId -> AbortController
    this.activeRunPromises = new Map(); // nativeId -> Promise
    this.queuedPrompts = new Map(); // nativeId -> [{ queueId, prompt, attachments, resources, createdAt }]
    this.closed = false;
    this._loadPersistedSessions();
  }

  setOrchestratorHooks(hooks) {
    this.orchestratorHooks = hooks;
  }

  setQuestionHandler(fn) {
    this.questionHandler = fn;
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
        } catch { /* skip corrupt */ }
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

  _resolveProvider(providerId) {
    const store = this.storage.read();
    const providers = store.providers || {};
    const prov = providerId ? providers[providerId] : Object.values(providers)[0];
    if (!prov) throw new Error('请先在「AI 编排器 → 模型供应商」中配置 DeepSeek / OpenAI 兼容 API 供应商');
    const apiKey = this.secrets?.get(providerSecretKey(prov.id)) || '';
    return { prov, apiKey, store };
  }

  listSessions() {
    return [...this.sessions.values()].map(rec => ({
      id: rec.id,
      cwd: rec.cwd,
      title: rec.title,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      state: rec.state || 'idle',
      engine: 'openai',
      providerId: rec.providerId,
      model: rec.model,
      contextWindow: rec.contextWindow || this._inferStoredContextWindow(rec),
      orchestratorEnabled: Boolean(rec.orchestratorEnabled),
      isSpecialistChild: Boolean(rec.isSpecialistChild),
      ref: { provider: 'openai', hostId: 'local', nativeId: rec.nativeId },
    }));
  }

  _inferStoredContextWindow(rec) {
    const size = getWorkBuddyModelContextWindow(rec?.model || '') || inferContextWindowSize('openai', rec?.model || '');
    const lastAsst = [...(rec?.messages || [])].reverse().find(m => m.role === 'assistant' && m.usage);
    const u = normalizeUsage(lastAsst?.usage);
    if (!u) return { used: 0, size };
    // Approximate per-call occupancy for older sessions persisted before lastStepUsage existed
    const approxUsed = u.calls && u.calls > 1 ? Math.round(u.totalTokens / u.calls) : u.totalTokens;
    return { used: Math.min(size, approxUsed), size };
  }

  async queryQuota({ providerId = '' } = {}) {
    const { prov, apiKey } = this._resolveProvider(providerId);
    const fmt = normalizeApiFormat(prov.apiFormat);
    if (fmt === 'workbuddy') {
      const credits = await getWorkBuddyCredits(prov.baseUrl || 'workbuddy://cn');
      if (!credits) {
        return {
          ok: false,
          engine: 'openai',
          providerId: prov.id,
          providerName: prov.name,
          message: '未能读取 WorkBuddy 剩余积分，请确认本机 WorkBuddy 已登录',
        };
      }
      return {
        ok: true,
        engine: 'openai',
        providerId: prov.id,
        providerName: `${prov.name}${credits.nickname ? ` (${credits.nickname})` : ''}`,
        fetchedAt: Date.now(),
        isAvailable: credits.total > 0,
        balances: [{
          currency: '积分',
          totalBalance: credits.total.toFixed(2),
          grantedBalance: '0',
          toppedUpBalance: credits.total.toFixed(2),
        }],
      };
    }
    const baseUrl = normalizeBaseUrl(prov.baseUrl);
    if (/api\.deepseek\.com/i.test(baseUrl)) {
      const origin = new URL(baseUrl).origin;
      const headers = {};
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const res = await fetch(`${origin}/user/balance`, { method: 'GET', headers, signal: controller.signal });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new Error(`DeepSeek 余额查询失败（HTTP ${res.status}）：${errText.slice(0, 160)}`);
        }
        const data = await res.json();
        const balances = Array.isArray(data?.balance_infos)
          ? data.balance_infos.map(b => ({
              currency: String(b.currency || 'CNY'),
              totalBalance: String(b.total_balance ?? '0'),
              grantedBalance: String(b.granted_balance ?? '0'),
              toppedUpBalance: String(b.topped_up_balance ?? '0'),
            }))
          : [];
        return {
          ok: true,
          engine: 'openai',
          providerId: prov.id,
          providerName: prov.name,
          fetchedAt: Date.now(),
          isAvailable: Boolean(data?.is_available),
          balances,
        };
      } finally {
        clearTimeout(timer);
      }
    }
    return {
      ok: true,
      engine: 'openai',
      providerId: prov.id,
      providerName: prov.name,
      fetchedAt: Date.now(),
      unsupported: true,
      message: `供应商「${prov.name}」暂未提供标准余额查询接口`,
      balances: [],
    };
  }

  statusFor(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    return rec ? (rec.state || 'idle') : 'unknown';
  }

  activeTurnIdFor(sessionKey) {
    try {
      const parsed = parseSessionKey(sessionKey);
      if (parsed.provider !== 'openai') return '';
      const rec = this.sessions.get(parsed.nativeId);
      return rec?.activeTurnId || rec?.turns?.at(-1)?.id || '';
    } catch {
      return '';
    }
  }

  _buildModelMeta(rec) {
    const store = this.storage?.read();
    const prov = store?.providers?.[rec.providerId];
    const models = [...new Set([rec.model, ...(prov?.models || []), prov?.defaultModel].filter(Boolean))];
    return {
      currentModelId: rec.model,
      availableModels: models.map(m => ({ modelId: m, name: m })),
    };
  }

  _buildConfigOptions(rec) {
    const modelsMeta = this._buildModelMeta(rec);
    return [
      {
        id: 'model',
        name: '模型',
        type: 'select',
        currentValue: rec.model,
        options: modelsMeta.availableModels.map(m => ({ value: m.modelId, name: m.name })),
      },
      {
        id: 'reasoning_effort',
        name: '思考强度',
        type: 'select',
        currentValue: rec.reasoningEffort || '',
        options: [
          { value: '', name: '思考: 默认' },
          { value: 'low', name: '思考: Low' },
          { value: 'medium', name: '思考: Medium' },
          { value: 'high', name: '思考: High' },
        ],
      },
    ];
  }

  conversation(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('未找到该 OpenAI 兼容对话记录');
    return {
      id: rec.id,
      title: rec.title,
      cwd: rec.cwd,
      state: rec.state || 'idle',
      engine: 'openai',
      providerId: rec.providerId,
      model: rec.model,
      reasoningEffort: rec.reasoningEffort || '',
      orchestratorEnabled: Boolean(rec.orchestratorEnabled),
      models: this._buildModelMeta(rec),
      modes: null,
      configOptions: this._buildConfigOptions(rec),
      contextWindow: rec.contextWindow || this._inferStoredContextWindow(rec),
      turns: rec.turns || [],
      messages: rec.messages || [],
      pendingApprovals: [],
      pendingQuestions: [],
      queuedPrompts: this._publicQueueFor(parsed.nativeId),
    };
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

  cancelQueuedPrompt(sessionKey, queueId) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    const list = this.queuedPrompts.get(parsed.nativeId) || [];
    const next = list.filter(x => x.queueId !== queueId);
    if (next.length) this.queuedPrompts.set(parsed.nativeId, next);
    else this.queuedPrompts.delete(parsed.nativeId);
    if (rec) this._emitQueueUpdated(rec);
    return { ok: true, queuedPrompts: this._publicQueueFor(parsed.nativeId) };
  }

  async promoteQueuedPrompt(sessionKey, queueId) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('会话不存在');
    const list = this.queuedPrompts.get(parsed.nativeId) || [];
    const target = list.find(x => x.queueId === queueId);
    if (!target) return { ok: false, queuedPrompts: this._publicQueueFor(parsed.nativeId) };
    const rest = list.filter(x => x.queueId !== queueId);
    if (rest.length) this.queuedPrompts.set(parsed.nativeId, rest);
    else this.queuedPrompts.delete(parsed.nativeId);
    this._emitQueueUpdated(rec);
    return this.sendPrompt({
      sessionId: sessionKey,
      prompt: target.prompt,
      attachments: target.attachments,
      resources: target.resources,
      steerMode: 'interrupt',
    });
  }

  async create({
    cwd = '',
    title = '新对话',
    prompt = '',
    attachments = [],
    resources = [],
    providerId = '',
    model = '',
    reasoningEffort = '',
    orchestratorEnabled = false,
    orchestratorId = '',
    allowedSpecialistIds = null,
    systemPrompt = '',
    mcpServerIds = [],
    allowWorkspaceRead = true,
    isSpecialistChild = false,
  } = {}) {
    const { prov } = this._resolveProvider(providerId);
    const chosenModel = String(model || prov.defaultModel || prov.models?.[0] || '').trim();
    if (!chosenModel) throw new Error(`供应商「${prov.name}」尚未指定默认模型`);
    const nativeId = `oai-${randomUUID().slice(0, 12)}`;
    const id = makeSessionKey('openai', nativeId);
    const now = Date.now();
    const rec = {
      id,
      nativeId,
      cwd,
      title: String(title || '新对话').trim() || '新对话',
      titleExplicit: Boolean(title && title !== '新对话'),
      providerId: prov.id,
      model: chosenModel,
      reasoningEffort: String(reasoningEffort || '').trim(),
      orchestratorEnabled: Boolean(orchestratorEnabled || orchestratorId),
      orchestratorId: String(orchestratorId || ''),
      allowedSpecialistIds: Array.isArray(allowedSpecialistIds) ? allowedSpecialistIds : null,
      systemPrompt: String(systemPrompt || ''),
      mcpServerIds: Array.isArray(mcpServerIds) ? mcpServerIds : [],
      allowWorkspaceRead: Boolean(allowWorkspaceRead),
      isSpecialistChild: Boolean(isSpecialistChild),
      createdAt: now,
      updatedAt: now,
      state: 'idle',
      turns: [],
      messages: [],
      llmHistory: [],
    };
    this.sessions.set(nativeId, rec);
    this._saveSession(rec);
    if ((prompt && prompt.trim()) || (attachments && attachments.length)) {
      if (isSpecialistChild) {
        await this.sendPrompt({ sessionId: id, prompt, attachments, resources, wait: true });
      } else {
        void this.sendPrompt({ sessionId: id, prompt, attachments, resources }).catch(() => {});
      }
    }
    return id;
  }

  setSessionOrchestrator(sessionKey, { enabled = false, orchestratorId = '' } = {}) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) return false;
    rec.orchestratorEnabled = Boolean(enabled || orchestratorId);
    rec.orchestratorId = String(orchestratorId || '');
    rec.updatedAt = Date.now();
    this._saveSession(rec);
    return true;
  }

  async rename(sessionKey, title) {
    const parsed = parseSessionKey(sessionKey);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('会话不存在');
    const clean = String(title || '').trim().slice(0, 180) || '未命名对话';
    rec.title = clean;
    rec.titleExplicit = true;
    rec.updatedAt = Date.now();
    this._saveSession(rec);
    this.emit('event', { type: 'chat.meta', sessionId: rec.id, title: clean, titleExplicit: true, cwd: rec.cwd, models: this._buildModelMeta(rec) });
    return clean;
  }

  async deleteSession(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    try { this.interrupt(sessionKey); } catch { /* ignore */ }
    this.sessions.delete(parsed.nativeId);
    this.queuedPrompts.delete(parsed.nativeId);
    const file = join(this.sessionsDir, `${parsed.nativeId}.json`);
    try { if (existsSync(file)) unlinkSync(file); } catch { /* ignore */ }
    return { ok: true, deletedId: sessionKey };
  }

  setModel({ sessionId, configId = 'model', value }) {
    const parsed = parseSessionKey(sessionId);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('会话不存在');
    if (configId === 'reasoning_effort') {
      rec.reasoningEffort = String(value ?? '').trim().toLowerCase();
    } else {
      rec.model = String(value || '').trim() || rec.model;
    }
    this._saveSession(rec);
    const models = this._buildModelMeta(rec);
    const configOptions = this._buildConfigOptions(rec);
    this.emit('event', { type: 'chat.meta', sessionId: rec.id, models, configOptions });
    return { ok: true, models, configOptions };
  }

  interrupt(sessionKey) {
    const parsed = parseSessionKey(sessionKey);
    const ctrl = this.activeControllers.get(parsed.nativeId);
    if (ctrl) ctrl.abort();
    return { ok: true };
  }

  _buildSystemMessage(rec, store) {
    const parts = [];
    if (rec.systemPrompt) parts.push(rec.systemPrompt.trim());
    if (rec.cwd && !rec.isSpecialistChild) {
      const active = resolveProjectActiveRules(store, rec.cwd);
      if (active.rules.length) {
        parts.push('# 项目生效规则（必须严格遵守）');
        for (const r of active.rules) {
          parts.push(`## ${r.title}\n${r.content.trim()}`);
        }
      }
    }
    if (rec.orchestratorEnabled) {
      if (this.orchestratorHooks?.buildHubGuide) {
        parts.push(this.orchestratorHooks.buildHubGuide(rec.id, rec.orchestratorId || '', rec.allowedSpecialistIds));
      } else {
        parts.push([
          '# AI 编排器中枢模式（必须严格遵守分工边界）',
          '你当前担任「中枢编排模型」，核心职责是与用户澄清需求、拆解方案、派单调度专精模型并对结果验收汇总：',
          '- **严禁越界自干**：凡涉及代码实现、修改源码、新增/修改 SQL 或配置文件、重构与编写单测，必须调用 `delegate_task` 委派给具备编码权限（`capability=write`）的编码专精完成，中枢不要自己直接替代编码专精写代码；',
          '- **先查专精再派单**：先调用 `list_specialists` 确认可用专精及其分工边界；查库/查日志/外部资料调研等只读任务可并行委派，编码任务按目标仓库自动串行保护；',
          '- **跨仓库显式传 `cwd`**：若中枢所在目录与目标业务代码仓库不同，或本次需求跨多个仓库，调用 `delegate_task` 时必须显式传入 `cwd`（目标仓库本地绝对路径），使编码专精的沙箱精准落在该仓库内执行；',
          '- **精炼派单与闭环验收**：专精模型已预置自身规则和工具白名单，派单时只需在 `brief` 中给出明确目标、验收标准与相关文件；编码完成后可再委派只读审查专精复核，最终由你整合结论清晰汇报给用户。',
        ].join('\n'));
      }
    }
    if (!parts.length) {
      parts.push('你是开发迭代工作台中的工程助手，请用简洁、准确的中文回答技术问题。');
    }
    return parts.join('\n\n');
  }

  async sendPrompt({ sessionId, prompt = '', attachments = [], resources = [], wait = false, steerMode = 'queue' } = {}) {
    const parsed = parseSessionKey(sessionId);
    const rec = this.sessions.get(parsed.nativeId);
    if (!rec) throw new Error('未找到目标会话');
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt && !(attachments && attachments.length) && !(resources && resources.length)) {
      throw new Error('消息不能为空');
    }

    if (rec.state === 'running') {
      if (steerMode === 'interrupt') {
        const pendingRun = this.activeRunPromises.get(parsed.nativeId);
        this.interrupt(sessionId);
        if (pendingRun) await pendingRun.catch(() => {});
      } else {
        const queueId = `q-${randomUUID().slice(0, 8)}`;
        const entry = {
          queueId,
          prompt: cleanPrompt,
          attachments: Array.isArray(attachments) ? attachments : [],
          resources: Array.isArray(resources) ? resources : [],
          createdAt: new Date().toISOString(),
        };
        const list = this.queuedPrompts.get(parsed.nativeId) || [];
        list.push(entry);
        this.queuedPrompts.set(parsed.nativeId, list);
        this._emitQueueUpdated(rec);
        return { ok: true, queued: true, queueId, queuedPrompts: this._publicQueueFor(parsed.nativeId) };
      }
    }

    const uiAttachments = [];
    const contextChunks = [];

    for (const att of attachments || []) {
      if (!att || typeof att !== 'object') continue;
      if (att.kind === 'file' && att.path && rec.cwd) {
        const ctx = await readWorkspaceFileContext(rec.cwd, att.path);
        uiAttachments.push({ kind: 'file', path: ctx.path, name: ctx.name, truncated: ctx.truncated });
        contextChunks.push(`--- 工作区文件：${ctx.path} ---\n${ctx.text}`);
      } else if (att.kind === 'resource' && att.text) {
        uiAttachments.push({ kind: 'file', path: att.path || att.name, name: att.name || 'attachment.txt' });
        contextChunks.push(`--- 附件：${att.name || 'attachment.txt'} ---\n${String(att.text).slice(0, 64 * 1024)}`);
      } else if (att.kind === 'image' && att.data) {
        uiAttachments.push({ kind: 'image', name: att.name || 'image.png', mimeType: att.mimeType || 'image/png', dataUrl: att.data });
      }
    }
    for (const r of resources || []) {
      if (r?.text) contextChunks.push(`--- 上下文：${r.name || 'resource'} ---\n${r.text}`);
    }

    if (!cleanPrompt && !uiAttachments.length && !contextChunks.length) {
      throw new Error('消息不能为空');
    }

    if (!rec.titleExplicit && cleanPrompt) {
      rec.title = cleanPrompt.replace(/\s+/g, ' ').slice(0, 48);
      rec.titleExplicit = true;
      this.emit('event', { type: 'chat.meta', sessionId: rec.id, title: rec.title, cwd: rec.cwd, models: this._buildModelMeta(rec) });
    }

    const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nowIso = new Date().toISOString();
    const userMessage = {
      seq: rec.messages.length + 1,
      itemId: `${turnId}-user`,
      turnId,
      turnStatus: 'inProgress',
      role: 'user',
      text: cleanPrompt,
      attachments: uiAttachments,
      time: nowIso,
      canFork: false,
    };
    const assistantMessage = {
      seq: rec.messages.length + 2,
      itemId: `${turnId}-assistant`,
      turnId,
      turnStatus: 'inProgress',
      role: 'assistant',
      text: '',
      thinking: '',
      toolCalls: [],
      activities: [],
      time: nowIso,
      canFork: false,
    };

    rec.turns.push({ id: turnId, status: 'inProgress' });
    rec.activeTurnId = turnId;
    rec.messages.push(userMessage, assistantMessage);
    rec.state = 'running';
    rec.updatedAt = Date.now();
    this._saveSession(rec);

    this.emit('event', { type: 'chat.turn_start', sessionId: rec.id, turnId, userMessage });
    this.emit('event', { type: 'session.status', sessionId: rec.id, state: 'running' });

    const combinedUserContent = contextChunks.length
      ? `${contextChunks.join('\n\n')}\n\n${cleanPrompt}`.trim()
      : cleanPrompt;
    const imageAtts = uiAttachments.filter(a => a.kind === 'image' && a.dataUrl);
    const llmUserContent = imageAtts.length
      ? [
          ...imageAtts.map(img => ({ type: 'image_url', image_url: { url: img.dataUrl } })),
          { type: 'text', text: combinedUserContent || '请分析这些图片。' },
        ]
      : combinedUserContent;
    rec.llmHistory.push({ role: 'user', content: llmUserContent });

    const run = this._runToolLoop(rec, turnId, assistantMessage);
    this.activeRunPromises.set(rec.nativeId, run);
    if (wait) {
      const outcome = await run;
      const status = outcome?.status || (rec.state === 'error' ? 'failed' : 'completed');
      const error = outcome?.error || null;
      return {
        ok: status !== 'failed',
        status,
        error,
        turnId,
        text: assistantMessage.text,
        usage: assistantMessage.usage || null,
        model: rec.model,
      };
    }
    void run.catch(() => {});
    return { ok: true, turnId };
  }

  async _runToolLoop(rec, turnId, assistantMessage) {
    const controller = new AbortController();
    this.activeControllers.set(rec.nativeId, controller);
    let finalStatus = 'completed';
    let finalError = null;
    let turnUsage = null;
    let lastStepUsage = null;
    let useStreamOptions = true;

    try {
      const { prov, apiKey, store } = this._resolveProvider(rec.providerId);
      const apiFormat = normalizeApiFormat(prov.apiFormat);
      const baseUrl = resolveApiBaseUrl(prov.baseUrl, apiFormat);
      const headers = buildProviderHeaders({ apiKey, apiFormat, customHeaders: prov.customHeaders });

      // Assemble strictly whitelisted tools for this session
      const toolDefs = [];
      if (rec.allowWorkspaceRead && rec.cwd) toolDefs.push(...READONLY_WS_TOOLS);
      if (rec.orchestratorEnabled && this.orchestratorHooks) {
        toolDefs.push(...HUB_ORCHESTRATOR_TOOLS);
      }
      if (!rec.isSpecialistChild && this.questionHandler) {
        toolDefs.push(ASK_QUESTION_TOOL);
      }
      let mcpRouting = new Map();
      if (rec.mcpServerIds?.length && this.mcpPool) {
        const mcpListed = await this.mcpPool.listToolsForAgent(rec.mcpServerIds, store);
        toolDefs.push(...mcpListed.toolDefs);
        mcpRouting = mcpListed.routing;
      }

      const systemText = this._buildSystemMessage(rec, store);
      const MAX_ROUNDS = 16;
      let allowAnthropicThinking = true;

      const invokeStep = async stepTools => {
        if (apiFormat === 'workbuddy') {
          const wbBody = {
            model: rec.model,
            messages: [
              { role: 'system', content: systemText },
              ...rec.llmHistory,
            ],
            stream: true,
            stream_options: { include_usage: true },
          };
          if (rec.reasoningEffort) wbBody.reasoning_effort = rec.reasoningEffort;
          if (stepTools.length) wbBody.tools = stepTools;
          const resp = await chatStreamWorkBuddy({
            baseUrl: prov.baseUrl || 'workbuddy://cn',
            body: wbBody,
            signal: controller.signal,
          });
          return this._consumeSseStream(resp, rec, turnId, assistantMessage);
        }
        if (apiFormat === 'anthropic') {
          const makeAnthropicBody = enableThinking => {
            const budget = enableThinking ? anthropicThinkingBudget(rec.reasoningEffort) : 0;
            const b = {
              model: rec.model,
              max_tokens: budget ? Math.max(8192, budget + 4096) : 8192,
              system: systemText,
              messages: toAnthropicMessages(rec.llmHistory),
              stream: true,
            };
            if (budget > 0) b.thinking = { type: 'enabled', budget_tokens: budget };
            if (stepTools.length) b.tools = toAnthropicTools(stepTools);
            return b;
          };

          let resp = await fetch(`${baseUrl}/v1/messages`, {
            method: 'POST',
            headers,
            body: JSON.stringify(makeAnthropicBody(allowAnthropicThinking)),
            signal: controller.signal,
          });
          if (!resp.ok && resp.status === 400 && allowAnthropicThinking && anthropicThinkingBudget(rec.reasoningEffort) > 0) {
            const errText = await resp.text().catch(() => '');
            if (/thinking|budget_tokens/i.test(errText)) {
              allowAnthropicThinking = false;
              resp = await fetch(`${baseUrl}/v1/messages`, {
                method: 'POST',
                headers,
                body: JSON.stringify(makeAnthropicBody(false)),
                signal: controller.signal,
              });
            } else {
              throw new Error(`供应商「${prov.name}」返回 HTTP ${resp.status}：${errText.slice(0, 260)}`);
            }
          }
          if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(`供应商「${prov.name}」返回 HTTP ${resp.status}：${errText.slice(0, 260)}`);
          }
          return this._consumeAnthropicSseStream(resp, rec, turnId, assistantMessage);
        }
        const makeBody = includeStreamOpts => {
          const b = {
            model: rec.model,
            messages: [
              { role: 'system', content: systemText },
              ...rec.llmHistory,
            ],
            stream: true,
          };
          if (includeStreamOpts) b.stream_options = { include_usage: true };
          if (rec.reasoningEffort) b.reasoning_effort = rec.reasoningEffort;
          if (stepTools.length) b.tools = stepTools;
          return b;
        };

        let resp = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(makeBody(useStreamOptions)),
          signal: controller.signal,
        });
        if (!resp.ok && resp.status === 400 && useStreamOptions) {
          const errText = await resp.text().catch(() => '');
          if (/stream_options|include_usage/i.test(errText)) {
            useStreamOptions = false;
            resp = await fetch(`${baseUrl}/chat/completions`, {
              method: 'POST',
              headers,
              body: JSON.stringify(makeBody(false)),
              signal: controller.signal,
            });
          } else {
            throw new Error(`供应商「${prov.name}」返回 HTTP ${resp.status}：${errText.slice(0, 260)}`);
          }
        }
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          throw new Error(`供应商「${prov.name}」返回 HTTP ${resp.status}：${errText.slice(0, 260)}`);
        }
        return this._consumeSseStream(resp, rec, turnId, assistantMessage);
      };

      let exhaustedWithToolCalls = false;
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const stepResult = await invokeStep(toolDefs);
        if (stepResult.usage) {
          lastStepUsage = stepResult.usage;
          turnUsage = addUsage(turnUsage, { ...stepResult.usage, calls: 1 });
          rec.contextWindow = {
            used: stepResult.usage.totalTokens,
            size: getWorkBuddyModelContextWindow(rec.model) || inferContextWindowSize('openai', rec.model),
          };
          this.emit('event', { type: 'chat.meta', sessionId: rec.id, contextWindow: rec.contextWindow });
        }

        // Save assistant message into llmHistory (preserving reasoning_content for DeepSeek reasoner!)
        const histEntry = { role: 'assistant', content: stepResult.content || '' };
        if (stepResult.reasoning) histEntry.reasoning_content = stepResult.reasoning;
        if (stepResult.toolCalls.length) {
          histEntry.tool_calls = stepResult.toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          }));
        }
        rec.llmHistory.push(histEntry);

        if (!stepResult.toolCalls.length) {
          exhaustedWithToolCalls = false;
          break;
        }
        exhaustedWithToolCalls = round === MAX_ROUNDS - 1;

        // Execute tool calls (parallel for readonly/MCP, sequential when needed by orchestrator WriteLock)
        const results = await Promise.all(stepResult.toolCalls.map(async tc => {
          let parsedArgs = {};
          try { parsedArgs = tc.arguments ? JSON.parse(tc.arguments) : {}; } catch { parsedArgs = {}; }
          const toolStartAt = new Date().toISOString();
          const uiTool = {
            callId: tc.id,
            name: tc.name,
            title: tc.name === 'delegate_task'
              ? `委派专精：${parsedArgs.agentId || ''}`
              : tc.name,
            status: 'in_progress',
            input: parsedArgs,
            output: '',
            startedAt: toolStartAt,
          };
          assistantMessage.toolCalls.push(uiTool);
          assistantMessage.activities.push({ kind: 'tool', callId: tc.id, startedAt: toolStartAt });
          this.emit('event', { type: 'chat.tool_call', sessionId: rec.id, turnId, toolCall: uiTool });

          let toolOutput = '';
          let failed = false;
          try {
            toolOutput = await this._executeTool(tc.name, parsedArgs, rec, mcpRouting);
          } catch (err) {
            failed = true;
            toolOutput = `错误：${err instanceof Error ? err.message : String(err)}`;
          }
          const toolEndAt = new Date().toISOString();
          const doneTool = { ...uiTool, status: failed ? 'failed' : 'completed', output: toolOutput.slice(0, 4000), endedAt: toolEndAt };
          const idx = assistantMessage.toolCalls.findIndex(x => x.callId === tc.id);
          if (idx >= 0) assistantMessage.toolCalls[idx] = doneTool;
          const act = assistantMessage.activities.find(a => a.kind === 'tool' && a.callId === tc.id);
          if (act) act.endedAt = toolEndAt;
          this.emit('event', { type: 'chat.tool_call', sessionId: rec.id, turnId, toolCall: doneTool });
          return { tool_call_id: tc.id, role: 'tool', content: toolOutput };
        }));

        for (const r of results) rec.llmHistory.push(r);

        // Hot tool-gap steering: inject any queued user follow-up messages right after tools finish!
        const queued = this.queuedPrompts.get(rec.nativeId);
        if (queued?.length && !controller.signal.aborted) {
          const drained = queued.splice(0, queued.length);
          this.queuedPrompts.delete(rec.nativeId);
          this._emitQueueUpdated(rec);
          for (const item of drained) {
            const steerText = item.prompt || '（附带补充说明）';
            rec.llmHistory.push({ role: 'user', content: `[用户在执行过程中补充/插话] ${steerText}` });
            const steerMsg = {
              seq: rec.messages.length + 1,
              itemId: `${turnId}-steer-${item.queueId}`,
              turnId,
              turnStatus: 'inProgress',
              role: 'user',
              text: steerText,
              steered: true,
              time: item.createdAt || new Date().toISOString(),
              canFork: false,
            };
            rec.messages.push(steerMsg);
            this.emit('event', { type: 'chat.steer_injected', sessionId: rec.id, turnId, userMessage: steerMsg });
          }
          this._saveSession(rec);
        }
      }

      // If the model hit MAX_ROUNDS while still calling tools, force one final synthesis step without tools
      if (exhaustedWithToolCalls && !controller.signal.aborted) {
        rec.llmHistory.push({
          role: 'user',
          content: '[系统提示] 工具调用轮次已达上限。请立即基于以上已收集到的全部事实输出完整的中文最终结论（含已确认的文件路径、行号及未覆盖的待核实项），不要再发起工具调用。',
        });
        const finalStep = await invokeStep([]);
        if (finalStep.usage) {
          lastStepUsage = finalStep.usage;
          turnUsage = addUsage(turnUsage, { ...finalStep.usage, calls: 1 });
          rec.contextWindow = {
            used: finalStep.usage.totalTokens,
            size: getWorkBuddyModelContextWindow(rec.model) || inferContextWindowSize('openai', rec.model),
          };
          this.emit('event', { type: 'chat.meta', sessionId: rec.id, contextWindow: rec.contextWindow });
        }
        const finalHist = { role: 'assistant', content: finalStep.content || '' };
        if (finalStep.reasoning) finalHist.reasoning_content = finalStep.reasoning;
        rec.llmHistory.push(finalHist);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        finalStatus = 'cancelled';
      } else {
        finalStatus = 'failed';
        finalError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      this.activeControllers.delete(rec.nativeId);
      if (this.activeRunPromises.get(rec.nativeId)) this.activeRunPromises.delete(rec.nativeId);
      if (rec.activeTurnId === turnId) rec.activeTurnId = null;
      rec.state = finalStatus === 'failed' ? 'error' : 'idle';
      rec.updatedAt = Date.now();
      for (const t of rec.turns) {
        if (t.id === turnId) {
          t.status = finalStatus;
          if (finalError) t.error = finalError;
          if (turnUsage) t.usage = turnUsage;
          if (rec.model) t.model = rec.model;
        }
      }
      for (const m of rec.messages) {
        if (m.turnId === turnId) {
          m.turnStatus = finalStatus;
          m.canFork = true;
          if (m.role === 'assistant') {
            if (finalError) m.error = finalError;
            if (turnUsage) m.usage = turnUsage;
            if (rec.model) m.model = rec.model;
          }
        }
      }
      this._saveSession(rec);
      this.emit('event', { type: 'chat.turn_end', sessionId: rec.id, turnId, status: finalStatus, error: finalError, usage: turnUsage, model: rec.model });
      this.emit('event', { type: 'session.status', sessionId: rec.id, state: rec.state });

      // If any queued prompts remain after turn completion (e.g. arrived after last LLM step), auto-dispatch next!
      if (!this.closed && finalStatus !== 'cancelled') {
        const remaining = this.queuedPrompts.get(rec.nativeId);
        if (remaining?.length) {
          const next = remaining.shift();
          if (!remaining.length) this.queuedPrompts.delete(rec.nativeId);
          this._emitQueueUpdated(rec);
          queueMicrotask(() => {
            void this.sendPrompt({
              sessionId: rec.id,
              prompt: next.prompt,
              attachments: next.attachments,
              resources: next.resources,
            }).catch(() => {});
          });
        }
      }
    }
    return { status: finalStatus, error: finalError };
  }

  async _consumeSseStream(resp, rec, turnId, assistantMessage) {
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    // Handle non-streaming JSON fallback gracefully if a proxy ignores stream:true
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const json = await resp.json();
      const msg = json?.choices?.[0]?.message || {};
      const reasoning = msg.reasoning_content || '';
      const content = msg.content || '';
      if (reasoning) {
        assistantMessage.thinking += reasoning;
        this.emit('event', { type: 'chat.delta', sessionId: rec.id, turnId, itemId: assistantMessage.itemId, role: 'assistant', channel: 'thinking', text: reasoning });
      }
      if (content) {
        assistantMessage.text += content;
        this.emit('event', { type: 'chat.delta', sessionId: rec.id, turnId, itemId: assistantMessage.itemId, role: 'assistant', channel: 'text', text: content });
      }
      const toolCalls = (msg.tool_calls || []).map((tc, i) => ({
        id: tc.id || `call_${i}_${Date.now()}`,
        name: tc.function?.name || '',
        arguments: tc.function?.arguments || '{}',
      }));
      return { content, reasoning, toolCalls, usage: normalizeUsage(json?.usage) };
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let reasoning = '';
    let streamUsage = null;
    const tcByIndex = new Map();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(payload); } catch { continue; }
        if (chunk?.usage) {
          const parsedUsage = normalizeUsage(chunk.usage);
          if (parsedUsage) streamUsage = parsedUsage;
        }
        const delta = chunk?.choices?.[0]?.delta;
        if (!delta) continue;

        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          const at = new Date().toISOString();
          reasoning += delta.reasoning_content;
          assistantMessage.thinking += delta.reasoning_content;
          const lastAct = assistantMessage.activities[assistantMessage.activities.length - 1];
          if (lastAct?.kind === 'thought') {
            lastAct.text += delta.reasoning_content;
            lastAct.endedAt = at;
          } else {
            assistantMessage.activities.push({ kind: 'thought', text: delta.reasoning_content, startedAt: at, endedAt: at });
          }
          this.emit('event', {
            type: 'chat.delta',
            sessionId: rec.id,
            turnId,
            itemId: assistantMessage.itemId,
            role: 'assistant',
            channel: 'thinking',
            text: delta.reasoning_content,
            at,
          });
        }
        if (typeof delta.content === 'string' && delta.content) {
          const at = new Date().toISOString();
          content += delta.content;
          const lastAct = assistantMessage.activities[assistantMessage.activities.length - 1];
          if (lastAct?.kind === 'text') {
            lastAct.text += delta.content;
            lastAct.endedAt = at;
            assistantMessage.text += delta.content;
          } else {
            const needsBreak = Boolean(assistantMessage.text && lastAct && !assistantMessage.text.endsWith('\n\n') && !delta.content.startsWith('\n'));
            assistantMessage.text += (needsBreak ? `\n\n${delta.content}` : delta.content);
            assistantMessage.activities.push({ kind: 'text', text: delta.content, startedAt: at, endedAt: at });
          }
          this.emit('event', {
            type: 'chat.delta',
            sessionId: rec.id,
            turnId,
            itemId: assistantMessage.itemId,
            role: 'assistant',
            channel: 'text',
            text: delta.content,
            at,
          });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tcDelta of delta.tool_calls) {
            const idx = tcDelta.index ?? 0;
            let entry = tcByIndex.get(idx);
            if (!entry) {
              entry = { id: tcDelta.id || `call_${idx}_${Date.now()}`, name: '', arguments: '' };
              tcByIndex.set(idx, entry);
            }
            if (tcDelta.id) entry.id = tcDelta.id;
            if (tcDelta.function?.name) entry.name += tcDelta.function.name;
            if (tcDelta.function?.arguments) entry.arguments += tcDelta.function.arguments;
          }
        }
      }
    }

    return { content, reasoning, toolCalls: [...tcByIndex.values()].filter(t => t.name), usage: streamUsage };
  }

  async _consumeAnthropicSseStream(resp, rec, turnId, assistantMessage) {
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    // Handle non-streaming JSON fallback if a relay ignores stream:true
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const json = await resp.json();
      let content = '';
      let reasoning = '';
      const toolCalls = [];
      for (const block of Array.isArray(json?.content) ? json.content : []) {
        if (block?.type === 'thinking' && block.thinking) {
          reasoning += block.thinking;
          assistantMessage.thinking += block.thinking;
          this.emit('event', { type: 'chat.delta', sessionId: rec.id, turnId, itemId: assistantMessage.itemId, role: 'assistant', channel: 'thinking', text: block.thinking });
        } else if (block?.type === 'text' && block.text) {
          content += block.text;
          assistantMessage.text += block.text;
          this.emit('event', { type: 'chat.delta', sessionId: rec.id, turnId, itemId: assistantMessage.itemId, role: 'assistant', channel: 'text', text: block.text });
        } else if (block?.type === 'tool_use') {
          toolCalls.push({
            id: block.id || `toolu_${toolCalls.length}_${Date.now()}`,
            name: block.name || '',
            arguments: JSON.stringify(block.input || {}),
          });
        }
      }
      return { content, reasoning, toolCalls: toolCalls.filter(t => t.name), usage: normalizeAnthropicUsage(json?.usage) };
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let reasoning = '';
    let rawUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const tcByIndex = new Map();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let ev;
        try { ev = JSON.parse(payload); } catch { continue; }

        if (ev?.type === 'message_start' && ev.message?.usage) {
          const u = ev.message.usage;
          rawUsage.input_tokens = Number(u.input_tokens || 0);
          rawUsage.cache_read_input_tokens = Number(u.cache_read_input_tokens || 0);
          rawUsage.cache_creation_input_tokens = Number(u.cache_creation_input_tokens || 0);
          if (u.output_tokens) rawUsage.output_tokens = Number(u.output_tokens || 0);
        } else if (ev?.type === 'message_delta' && ev.usage) {
          if (ev.usage.output_tokens != null) rawUsage.output_tokens = Number(ev.usage.output_tokens || 0);
          if (ev.usage.input_tokens != null) rawUsage.input_tokens = Number(ev.usage.input_tokens || 0);
        } else if (ev?.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          const idx = ev.index ?? tcByIndex.size;
          const b = ev.content_block;
          tcByIndex.set(idx, {
            id: b.id || `toolu_${idx}_${Date.now()}`,
            name: b.name || '',
            arguments: b.input && Object.keys(b.input).length ? JSON.stringify(b.input) : '',
          });
        } else if (ev?.type === 'content_block_delta' && ev.delta) {
          const d = ev.delta;
          if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
            const at = new Date().toISOString();
            reasoning += d.thinking;
            assistantMessage.thinking += d.thinking;
            const lastAct = assistantMessage.activities[assistantMessage.activities.length - 1];
            if (lastAct?.kind === 'thought') {
              lastAct.text += d.thinking;
              lastAct.endedAt = at;
            } else {
              assistantMessage.activities.push({ kind: 'thought', text: d.thinking, startedAt: at, endedAt: at });
            }
            this.emit('event', {
              type: 'chat.delta',
              sessionId: rec.id,
              turnId,
              itemId: assistantMessage.itemId,
              role: 'assistant',
              channel: 'thinking',
              text: d.thinking,
              at,
            });
          } else if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
            const at = new Date().toISOString();
            content += d.text;
            const lastAct = assistantMessage.activities[assistantMessage.activities.length - 1];
            if (lastAct?.kind === 'text') {
              lastAct.text += d.text;
              lastAct.endedAt = at;
              assistantMessage.text += d.text;
            } else {
              const needsBreak = Boolean(assistantMessage.text && lastAct && !assistantMessage.text.endsWith('\n\n') && !d.text.startsWith('\n'));
              assistantMessage.text += (needsBreak ? `\n\n${d.text}` : d.text);
              assistantMessage.activities.push({ kind: 'text', text: d.text, startedAt: at, endedAt: at });
            }
            this.emit('event', {
              type: 'chat.delta',
              sessionId: rec.id,
              turnId,
              itemId: assistantMessage.itemId,
              role: 'assistant',
              channel: 'text',
              text: d.text,
              at,
            });
          } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
            const idx = ev.index ?? 0;
            const entry = tcByIndex.get(idx);
            if (entry) entry.arguments += d.partial_json;
          }
        }
      }
    }

    return {
      content,
      reasoning,
      toolCalls: [...tcByIndex.values()].filter(t => t.name).map(t => ({ ...t, arguments: t.arguments || '{}' })),
      usage: normalizeAnthropicUsage(rawUsage),
    };
  }

  async _executeTool(name, args, rec, mcpRouting) {
    if (name === 'ws_list_files') {
      if (!rec.allowWorkspaceRead || !rec.cwd) throw new Error('当前角色无工作区读取权限');
      const res = await listWorkspaceFiles(rec.cwd, args.query || '', Math.min(60, Number(args.limit || 30)));
      return JSON.stringify(res.files || []);
    }
    if (name === 'ws_read_file') {
      if (!rec.allowWorkspaceRead || !rec.cwd) throw new Error('当前角色无工作区读取权限');
      const ctx = await readWorkspaceFileContext(rec.cwd, args.path || '', 24 * 1024, {
        startLine: Number(args.startLine || 0),
        endLine: Number(args.endLine || 0),
      });
      return ctx.text;
    }
    if (name === 'ws_search_text') {
      if (!rec.allowWorkspaceRead || !rec.cwd) throw new Error('当前角色无工作区读取权限');
      return searchWorkspaceText(rec.cwd, args.query || '', { fileFilter: args.fileFilter || '' });
    }
    if (name === 'list_specialists') {
      if (!rec.orchestratorEnabled || !this.orchestratorHooks) throw new Error('编排器未启用');
      const list = await this.orchestratorHooks.listSpecialists(rec.id, rec.allowedSpecialistIds, rec.orchestratorId || '');
      return JSON.stringify(list, null, 2);
    }
    if (name === 'delegate_task') {
      if (!rec.orchestratorEnabled || !this.orchestratorHooks) throw new Error('编排器未启用');
      const res = await this.orchestratorHooks.delegateTask({
        callerSessionId: rec.id,
        agentId: args.agentId,
        brief: args.brief,
        cwdOverride: typeof args.cwd === 'string' ? args.cwd.trim() : '',
        files: Array.isArray(args.files) ? args.files : [],
        expectedOutput: args.expectedOutput || '',
        newSession: Boolean(args.newSession),
        depth: 1,
        allowedSpecialistIds: rec.allowedSpecialistIds,
        orchestratorId: rec.orchestratorId || '',
      });
      return JSON.stringify(res);
    }
    if (name === 'wait_delegation') {
      if (!rec.orchestratorEnabled || !this.orchestratorHooks?.waitDelegation) throw new Error('编排器未启用');
      const res = await this.orchestratorHooks.waitDelegation({ runId: args.runId, waitTimeoutMs: 115_000 });
      return JSON.stringify(res);
    }
    if (name === 'ask_user_question') {
      if (!this.questionHandler) throw new Error('当前环境不支持交互式提问');
      const res = await this.questionHandler({ sessionId: rec.id, title: args.title, questions: args.questions });
      return res.summary || JSON.stringify(res);
    }
    if (name.startsWith('mcp__')) {
      return this.mcpPool.callTool(name, args, mcpRouting, rec.mcpServerIds);
    }
    throw new Error(`未授权或未知的工具：${name}`);
  }

  close() {
    this.closed = true;
    for (const ctrl of this.activeControllers.values()) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    this.activeControllers.clear();
  }
}
