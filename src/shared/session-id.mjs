export const LIVE_PROVIDERS = new Set(['agy', 'openai', 'codex']);
export const DEFAULT_PROVIDER = 'agy';

export function makeSessionKey(provider, nativeId, hostId = 'local') {
  if (!/^[a-z0-9_-]{1,32}$/.test(provider)) throw new Error('引擎标识无效');
  if (!/^[a-z0-9_-]{1,32}$/.test(hostId)) throw new Error('宿主标识无效');
  if (typeof nativeId !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(nativeId)) throw new Error('对话标识无效');
  return `${provider}:${hostId}:${nativeId}`;
}

export function parseSessionKey(key) {
  if (typeof key !== 'string') throw new Error('对话标识无效');
  const match = /^([a-z0-9_-]{1,32}):([a-z0-9_-]{1,32}):([a-zA-Z0-9_.-]{1,128})$/.exec(key);
  if (!match) throw new Error(`不支持的对话标识格式：${key}`);
  const [, provider, hostId, nativeId] = match;
  return { provider, hostId, nativeId, live: LIVE_PROVIDERS.has(provider) };
}

export function isLiveSessionKey(key) {
  try { return parseSessionKey(key).live; } catch { return false; }
}

export function providerOf(key) {
  try { return parseSessionKey(key).provider; } catch { return 'unknown'; }
}

export function shortSessionId(key) {
  try { return parseSessionKey(key).nativeId; } catch { return String(key || ''); }
}
