import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let cachedCorePromise = null;
const regionHandles = new Map(); // 'cn' | 'global' -> { client, store, modelsById }

export function parseWorkBuddyRegion(baseUrl = '') {
  const s = String(baseUrl || '').trim().toLowerCase();
  if (s.includes('global') || s.includes('intl') || s.includes('overseas')) return 'global';
  return 'cn';
}

export function resolveWorkBuddyPluginLibDir() {
  const candidates = [
    process.env.DEV_EPOCH_WORKBUDDY_PLUGIN_DIR
      ? join(process.env.DEV_EPOCH_WORKBUDDY_PLUGIN_DIR, 'lib')
      : '',
    process.env.DEV_EPOCH_WORKBUDDY_PLUGIN_DIR || '',
    join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-connect-workbuddy', 'lib'),
    join(homedir(), '.dsh', 'node_modules', 'dsh-connect-workbuddy', 'lib'),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.js'))) return dir;
  }
  return '';
}

export async function loadWorkBuddyCore() {
  if (cachedCorePromise) return cachedCorePromise;
  cachedCorePromise = (async () => {
    const libDir = resolveWorkBuddyPluginLibDir();
    if (!libDir) {
      throw new Error('未检测到本机 dsh-connect-workbuddy 插件，请先确认 DeepSeek Harness 已安装该插件');
    }
    const idxSrc = readFileSync(join(libDir, 'index.js'), 'utf8');
    const firstLine = idxSrc.split('\n')[0] || '';
    const chunkMatch = /from\s+["'](\.\/[^"']+\.js)["']/.exec(firstLine);
    const bodyMatch = /import\s*\{([^}]+)\}\s*from/.exec(firstLine);
    if (!chunkMatch || !bodyMatch) {
      throw new Error('无法解析 dsh-connect-workbuddy 核心导出入口');
    }
    const exportMap = {};
    for (const part of bodyMatch[1].split(',')) {
      const m = /^\s*([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)\s*$/.exec(part);
      if (m) exportMap[m[2]] = m[1];
    }
    const chunkPath = join(libDir, chunkMatch[1]);
    const rawCore = await import(pathToFileURL(chunkPath).href);
    const core = {};
    for (const [readable, minified] of Object.entries(exportMap)) {
      core[readable] = rawCore[minified];
    }
    if (!core.WorkBuddyUpstreamClient || !core.WorkBuddyCredentialStore) {
      throw new Error('dsh-connect-workbuddy 核心模块缺少 WorkBuddyUpstreamClient / WorkBuddyCredentialStore');
    }
    return core;
  })().catch(err => {
    cachedCorePromise = null;
    throw err;
  });
  return cachedCorePromise;
}

async function getRegionHandle(region = 'cn') {
  const key = region === 'global' ? 'global' : 'cn';
  if (regionHandles.has(key)) return regionHandles.get(key);
  const core = await loadWorkBuddyCore();

  // Wire device SDK settings if available (reusing user's existing DSH device configuration)
  let clientOpts = {};
  try {
    if (typeof core.readDeviceSettings === 'function' && typeof core.createDeviceSdkPort === 'function' && typeof core.createTuringSdk === 'function') {
      const deviceSettings = await core.readDeviceSettings().catch(() => null);
      if (deviceSettings?.mode === 'real' || deviceSettings?.sdkDir) {
        const sdk = core.createTuringSdk({
          sdkDir: deviceSettings.sdkDir || undefined,
          productVersion: core.APP_VERSION || '5.8.3',
        });
        const devicePort = core.createDeviceSdkPort({ sdk });
        clientOpts = { deviceSdkPort: devicePort };
      }
    }
  } catch { /* fallback to default client options */ }

  const client = new core.WorkBuddyUpstreamClient(clientOpts);
  const store = new core.WorkBuddyCredentialStore({
    region: key,
    refresh: cred => client.refresh(cred),
  });
  const handle = {
    region: key,
    core,
    client,
    store,
    modelsById: new Map(),
    catalogFetchedAt: 0,
  };
  regionHandles.set(key, handle);
  return handle;
}

export function getWorkBuddyModelContextWindow(modelId = '') {
  const id = String(modelId || '').trim();
  if (!id) return 0;
  for (const handle of regionHandles.values()) {
    const info = handle.modelsById.get(id);
    if (info?.contextWindow) return Number(info.contextWindow);
  }
  return 0;
}

export async function listWorkBuddyModels(baseUrl = 'workbuddy://cn', { force = false } = {}) {
  const region = parseWorkBuddyRegion(baseUrl);
  const handle = await getRegionHandle(region);
  const cred = await handle.store.resolve();
  if (!cred) {
    throw new Error(`本机 WorkBuddy（${region === 'global' ? '国际版' : '国内版'}）尚未登录，请先在 WorkBuddy 客户端或 DSH 插件中登录`);
  }
  if (!force && handle.modelsById.size > 0 && Date.now() - handle.catalogFetchedAt < 5 * 60_000) {
    return {
      region,
      nickname: cred.displayName || cred.nickname || '',
      models: [...handle.modelsById.values()],
    };
  }
  const res = await handle.client.fetchModels(cred);
  const rawList = Array.isArray(res) ? res : (Array.isArray(res?.models) ? res.models : []);
  handle.modelsById.clear();
  const normalized = [];
  for (const m of rawList) {
    if (!m?.id) continue;
    const item = {
      id: String(m.id),
      name: String(m.name || m.displayName || m.id),
      creditMultiplier: m.creditMultiplier ?? m.multiplier ?? null,
      contextWindow: Number(m.contextWindow || m.maxContextTokens || 0) || 0,
      reasoning: m.reasoning || null,
    };
    handle.modelsById.set(item.id, item);
    normalized.push(item);
  }
  handle.catalogFetchedAt = Date.now();
  return {
    region,
    nickname: cred.displayName || cred.nickname || '',
    models: normalized,
  };
}

export async function testWorkBuddyProvider({ baseUrl = 'workbuddy://cn', model = '' } = {}) {
  const { region, nickname, models } = await listWorkBuddyModels(baseUrl, { force: true });
  const ids = models.map(m => m.id);
  const targetModel = String(model || '').trim();
  if (targetModel && ids.length && !ids.includes(targetModel)) {
    return {
      ok: true,
      models: ids,
      message: `WorkBuddy（${region === 'global' ? '国际版' : '国内版'}${nickname ? ` · ${nickname}` : ''}）已连接，发现 ${ids.length} 个模型（提示：当前默认模型「${targetModel}」不在目录中，可从下拉替换）`,
    };
  }
  return {
    ok: true,
    models: ids,
    message: `WorkBuddy（${region === 'global' ? '国际版' : '国内版'}${nickname ? ` · ${nickname}` : ''}）连接成功，发现 ${ids.length} 个可用模型`,
  };
}

function formatWorkBuddyError(res, regionLabel) {
  const rawStatus = Number(res?.status || 0);
  const rawMsg = String(res?.message || '').trim();
  const isHtml = /<(?:!doctype|html|head|body)\b/i.test(rawMsg);
  const textMsg = isHtml
    ? rawMsg.replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : rawMsg;
  const isAuthErr = rawStatus === 401 || rawStatus === 403 || /\b(?:401|403)\b|authorization required|unauthorized|token.*expired|invalid.*token/i.test(textMsg);
  if (isAuthErr) {
    const code = rawStatus === 403 ? 403 : 401;
    return `WorkBuddy（${regionLabel}）登录凭证已失效或未授权（HTTP ${code}），请先在 WorkBuddy 客户端或 DSH 插件中重新登录后再试`;
  }
  const detail = textMsg || `HTTP ${rawStatus || 500}`;
  return `WorkBuddy（${regionLabel}）请求失败：${detail.slice(0, 260)}`;
}

export async function chatStreamWorkBuddy({ baseUrl = 'workbuddy://cn', body, signal } = {}) {
  const region = parseWorkBuddyRegion(baseUrl);
  const regionLabel = region === 'global' ? '国际版' : '国内版';
  const handle = await getRegionHandle(region);
  const cred = await handle.store.resolve();
  if (!cred) {
    throw new Error(`本机 WorkBuddy（${regionLabel}）未登录，请先登录 WorkBuddy`);
  }
  const rawJson = typeof body === 'string' ? body : JSON.stringify(body);
  const preparedJson = typeof handle.core.prepareChatBody === 'function'
    ? handle.core.prepareChatBody(rawJson)
    : rawJson;

  let res = await handle.client.chatStream(cred, preparedJson, signal);
  const authRejected = !res?.ok && (
    res?.status === 401
    || res?.status === 403
    || /\b(?:401|403)\b|authorization required|unauthorized/i.test(String(res?.message || ''))
  );
  if (authRejected && typeof handle.client.refresh === 'function') {
    // Attempt one automatic token refresh on auth rejection
    const refreshOut = await handle.client.refresh(cred).catch(() => null);
    const refreshed = refreshOut?.credential || (refreshOut?.accessToken || refreshOut?.token ? refreshOut : null);
    if (refreshed) {
      if (typeof handle.store.save === 'function') {
        await handle.store.save(refreshed).catch(() => {});
      }
      res = await handle.client.chatStream(refreshed, preparedJson, signal);
    }
  }
  if (!res?.ok) {
    throw new Error(formatWorkBuddyError(res, regionLabel));
  }
  return res.response;
}

export async function probeWorkBuddyModel({ baseUrl = 'workbuddy://cn', model = '', reasoningEffort = '', providerName = '' } = {}) {
  const targetModel = String(model || '').trim();
  if (!targetModel) throw new Error('请填写要检测的 WorkBuddy 模型名称');
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const payload = {
      model: targetModel,
      messages: [{ role: 'user', content: 'Reply with OK' }],
      max_tokens: 16,
      stream: true,
    };
    if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
    const resp = await chatStreamWorkBuddy({ baseUrl, body: payload, signal: controller.signal });
    let reply = '';
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const json = await resp.json().catch(() => ({}));
      const msg = json?.choices?.[0]?.message || {};
      reply = String(msg.content || msg.reasoning_content || '').trim();
    } else if (resp.body) {
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const p = line.slice(5).trim();
          if (!p || p === '[DONE]') continue;
          try {
            const chunk = JSON.parse(p);
            const delta = chunk?.choices?.[0]?.delta;
            if (typeof delta?.content === 'string') reply += delta.content;
            else if (typeof delta?.reasoning_content === 'string') reply += delta.reasoning_content;
          } catch { /* ignore */ }
        }
        if (reply.length >= 24) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
    const durationMs = Date.now() - startedAt;
    return {
      ok: true,
      engine: 'openai',
      model: targetModel,
      durationMs,
      message: `${providerName ? `${providerName} · ` : ''}WorkBuddy 模型「${targetModel}」可用（${durationMs}ms）`,
      reply: reply.trim().slice(0, 80) || 'OK',
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`WorkBuddy 模型「${targetModel}」探测超时（>20s）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function getWorkBuddyCredits(baseUrl = 'workbuddy://cn') {
  const region = parseWorkBuddyRegion(baseUrl);
  const handle = await getRegionHandle(region);
  const cred = await handle.store.resolve();
  if (!cred) return null;
  const credits = await handle.client.fetchCredits(cred).catch(() => null);
  const total = credits?.total ?? credits?.remaining ?? null;
  if (total == null) return null;
  return {
    region,
    nickname: cred.displayName || cred.nickname || '',
    total: Number(total),
    formatted: `${Number(total).toFixed(2)} 积分`,
  };
}
