function toNonNegInt(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * Normalize token usage across Antigravity ACP, Codex CLI, and OpenAI-compatible APIs.
 * Returns null if no positive token counts exist.
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const inputTokens = toNonNegInt(
    raw.inputTokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.prompt_tokens ?? 0
  );
  const outputTokens = toNonNegInt(
    raw.outputTokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.completion_tokens ?? 0
  );
  const cachedReadTokens = toNonNegInt(
    raw.cachedReadTokens
      ?? raw.cached_read_tokens
      ?? raw.cached_input_tokens
      ?? raw.prompt_cache_hit_tokens
      ?? raw.prompt_tokens_details?.cached_tokens
      ?? raw.input_tokens_details?.cached_tokens
      ?? 0
  );
  const cachedWriteTokens = toNonNegInt(
    raw.cachedWriteTokens
      ?? raw.cached_write_tokens
      ?? raw.cache_write_input_tokens
      ?? raw.cache_creation_input_tokens
      ?? 0
  );
  const thoughtTokens = toNonNegInt(
    raw.thoughtTokens
      ?? raw.thought_tokens
      ?? raw.reasoningTokens
      ?? raw.reasoning_tokens
      ?? raw.reasoning_output_tokens
      ?? raw.completion_tokens_details?.reasoning_tokens
      ?? raw.output_tokens_details?.reasoning_tokens
      ?? 0
  );

  const explicitTotal = toNonNegInt(raw.totalTokens ?? raw.total_tokens ?? 0);
  // Antigravity ACP reports uncached inputTokens separately from cachedReadTokens
  // (inputTokens + cachedReadTokens + outputTokens === totalTokens), while Codex & OpenAI/DeepSeek
  // report inclusive inputTokens (inputTokens + outputTokens === totalTokens).
  // Unify inputTokens to ALWAYS represent total input (including cached reads) so all 3 engines align!
  let unifiedInput = inputTokens;
  if (
    explicitTotal > 0
    && cachedReadTokens > 0
    && (inputTokens + cachedReadTokens + outputTokens) === explicitTotal
    && (inputTokens + outputTokens) !== explicitTotal
  ) {
    unifiedInput = inputTokens + cachedReadTokens;
  }
  const totalTokens = explicitTotal || (unifiedInput + outputTokens);
  if (totalTokens <= 0 && unifiedInput <= 0 && outputTokens <= 0 && thoughtTokens <= 0) {
    return null;
  }

  const out = {
    inputTokens: unifiedInput,
    outputTokens,
    totalTokens: totalTokens || (unifiedInput + outputTokens),
  };
  if (cachedReadTokens > 0) out.cachedReadTokens = cachedReadTokens;
  if (cachedWriteTokens > 0) out.cachedWriteTokens = cachedWriteTokens;
  if (thoughtTokens > 0) out.thoughtTokens = thoughtTokens;
  const calls = toNonNegInt(raw.calls ?? 0);
  if (calls > 0) out.calls = calls;
  return out;
}

export function addUsage(a, b) {
  const na = normalizeUsage(a);
  const nb = normalizeUsage(b);
  if (!na) return nb;
  if (!nb) return na;
  const out = {
    inputTokens: na.inputTokens + nb.inputTokens,
    outputTokens: na.outputTokens + nb.outputTokens,
    totalTokens: na.totalTokens + nb.totalTokens,
  };
  const cachedRead = (na.cachedReadTokens || 0) + (nb.cachedReadTokens || 0);
  const cachedWrite = (na.cachedWriteTokens || 0) + (nb.cachedWriteTokens || 0);
  const thought = (na.thoughtTokens || 0) + (nb.thoughtTokens || 0);
  const calls = (na.calls || 0) + (nb.calls || 0);
  if (cachedRead > 0) out.cachedReadTokens = cachedRead;
  if (cachedWrite > 0) out.cachedWriteTokens = cachedWrite;
  if (thought > 0) out.thoughtTokens = thought;
  if (calls > 0) out.calls = calls;
  return out;
}

export function formatTokenCount(n) {
  const v = toNonNegInt(n);
  if (v < 1000) return String(v);
  if (v < 10_000) return `${(v / 1000).toFixed(1)}k`;
  if (v < 1_000_000) return `${(v / 1000).toFixed(v >= 100_000 ? 0 : 1)}k`;
  return `${(v / 1_000_000).toFixed(2)}M`;
}

export function inferContextWindowSize(engine = 'agy', model = '', modelCatalog = []) {
  const m = String(model || '').trim().toLowerCase();
  if (Array.isArray(modelCatalog) && m) {
    const found = modelCatalog.find(item => item && String(item.id || item.slug || '').toLowerCase() === m);
    const catalogCtx = toNonNegInt(found?.contextWindow ?? found?.context_window ?? 0);
    if (catalogCtx > 0) return catalogCtx;
  }
  if (engine === 'agy') {
    if (m.includes('claude')) return 200_000;
    return 1_048_576;
  }
  if (engine === 'codex') {
    if (/(?:sol|terra)/.test(m)) return 500_000;
    return 272_000;
  }
  if (engine === 'openai') {
    if (m.includes('gpt-4.1')) return 1_047_576;
    if (m.includes('gemini')) return 1_048_576;
    if (m.includes('claude')) return 200_000;
    return 128_000;
  }
  return 128_000;
}

export function computeContextMetrics(contextWindow, { engine = 'agy', model = '', fallbackUsed = 0, modelCatalog = [] } = {}) {
  const rawUsed = toNonNegInt(contextWindow?.used ?? fallbackUsed ?? 0);
  const rawSize = toNonNegInt(contextWindow?.size ?? 0);
  const size = rawSize > 0 ? rawSize : inferContextWindowSize(engine, model, modelCatalog);
  const used = rawUsed;
  const rawPct = size > 0 ? Math.min(100, (used / size) * 100) : 0;
  const pct = Number.isFinite(rawPct) ? rawPct : 0;
  const pctLabel = pct === 0
    ? '0%'
    : pct < 1
      ? `${pct.toFixed(1)}%`
      : pct < 10
        ? `${pct.toFixed(1)}%`
        : `${Math.round(pct)}%`;
  const level = pct >= 88 ? 'high' : pct >= 70 ? 'warn' : 'ok';
  return {
    used,
    size,
    pct,
    pctLabel,
    level,
    hasUsed: used > 0,
    usedLabel: formatTokenCount(used),
    sizeLabel: formatTokenCount(size),
  };
}

export function formatExactTokens(n) {
  return toNonNegInt(n).toLocaleString('en-US');
}

export function formatUsageTooltip(usage) {
  const u = normalizeUsage(usage);
  if (!u) return '暂无 Token 统计';
  const parts = [
    `输入 ${formatExactTokens(u.inputTokens)}`,
    u.cachedReadTokens ? `缓存命中 ${formatExactTokens(u.cachedReadTokens)}` : '',
    u.cachedWriteTokens ? `缓存写入 ${formatExactTokens(u.cachedWriteTokens)}` : '',
    `输出 ${formatExactTokens(u.outputTokens)}`,
    u.thoughtTokens ? `思考 ${formatExactTokens(u.thoughtTokens)}` : '',
    `合计 ${formatExactTokens(u.totalTokens)}`,
  ].filter(Boolean);
  return parts.join(' · ');
}

function inferHubEngine(conv) {
  if (conv?.engine) return conv.engine;
  if (conv?.provider) return conv.provider;
  if (typeof conv?.id === 'string') {
    if (conv.id.startsWith('openai:')) return 'openai';
    if (conv.id.startsWith('codex:')) return 'codex';
  }
  return 'agy';
}

export function resolveHubModelLabel(conv, msg = null) {
  if (msg?.model) return String(msg.model);
  if (conv?.model) return String(conv.model);
  if (conv?.models?.currentModelId) return String(conv.models.currentModelId);
  const cfgModel = Array.isArray(conv?.configOptions)
    ? conv.configOptions.find(o => o?.id === 'model')?.currentValue
    : '';
  if (cfgModel) return String(cfgModel);
  return inferHubEngine(conv) === 'agy' ? 'Antigravity' : '中枢模型';
}

/**
 * Aggregate per-turn token usage across the Hub model and all specialist delegations in that turn.
 */
export function aggregateTurnTokens({ hubUsage = null, hubEngine = 'agy', hubModel = '', delegations = [] } = {}) {
  const entries = [];
  let total = null;
  let missingCount = 0;

  const normHub = normalizeUsage(hubUsage);
  if (normHub) {
    entries.push({
      key: `hub:${hubEngine}:${hubModel || 'default'}`,
      role: 'hub',
      label: '中枢',
      engine: hubEngine || 'agy',
      model: hubModel || (hubEngine === 'agy' ? 'Antigravity' : '中枢模型'),
      usage: normHub,
      count: 1,
    });
    total = addUsage(total, normHub);
  }

  const bySpecKey = new Map();
  for (const d of delegations || []) {
    if (!d) continue;
    const norm = normalizeUsage(d.usage);
    const engine = d.engine || 'openai';
    const model = d.model || 'default';
    const name = d.agentName || '专精模型';
    const key = `spec:${name}:${engine}:${model}`;
    if (!norm) {
      if (d.status === 'completed' || d.status === 'failed' || d.status === 'cancelled') {
        missingCount += 1;
      }
      continue;
    }
    const existing = bySpecKey.get(key);
    if (existing) {
      existing.usage = addUsage(existing.usage, norm);
      existing.count += 1;
    } else {
      const entry = {
        key,
        role: 'specialist',
        label: name,
        engine,
        model,
        usage: norm,
        count: 1,
      };
      bySpecKey.set(key, entry);
      entries.push(entry);
    }
    total = addUsage(total, norm);
  }

  return {
    entries,
    total,
    hasAny: Boolean(total && total.totalTokens > 0),
    hasSpecialists: entries.some(e => e.role === 'specialist'),
    missingCount,
  };
}

/**
 * Aggregate conversation-wide cumulative token usage across all Hub turns and all delegations.
 */
export function aggregateConversationTokens({ messages = [], delegations = [], conv = null } = {}) {
  const hubEngine = inferHubEngine(conv);
  const byKey = new Map();
  const entries = [];
  let total = null;
  let hubTurnCount = 0;
  let delegationCount = 0;

  const addEntry = ({ key, role, label, engine, model, usage }) => {
    const norm = normalizeUsage(usage);
    if (!norm) return;
    const existing = byKey.get(key);
    if (existing) {
      existing.usage = addUsage(existing.usage, norm);
      existing.count += 1;
    } else {
      const entry = { key, role, label, engine, model, usage: norm, count: 1 };
      byKey.set(key, entry);
      entries.push(entry);
    }
    total = addUsage(total, norm);
  };

  for (const msg of messages || []) {
    if (msg?.role !== 'assistant') continue;
    const norm = normalizeUsage(msg.usage);
    if (!norm) continue;
    hubTurnCount += 1;
    const model = resolveHubModelLabel(conv, msg);
    addEntry({
      key: `hub:${hubEngine}:${model}`,
      role: 'hub',
      label: '中枢',
      engine: hubEngine,
      model,
      usage: norm,
    });
  }

  for (const d of delegations || []) {
    if (!d) continue;
    const norm = normalizeUsage(d.usage);
    if (!norm) continue;
    delegationCount += 1;
    const engine = d.engine || 'openai';
    const model = d.model || 'default';
    const label = d.agentName || '专精模型';
    addEntry({
      key: `spec:${label}:${engine}:${model}`,
      role: 'specialist',
      label,
      engine,
      model,
      usage: norm,
    });
  }

  return {
    entries,
    total,
    hasAny: Boolean(total && total.totalTokens > 0),
    hubTurnCount,
    delegationCount,
  };
}
