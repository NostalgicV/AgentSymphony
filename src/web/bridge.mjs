import { isLiveSessionKey } from '../shared/session-id.mjs';

let previewToken = '';
let snapshot = { byId: {} };
let openSessionHandler = null;
const observers = new Set();
const eventListeners = new Set();
let ws = null;
let wsReconnectTimer = null;

export function configureBridge({ token, onOpenSession } = {}) {
  if (token !== undefined) previewToken = token;
  if (onOpenSession !== undefined) openSessionHandler = onOpenSession;
  connectWebSocket();
}

export function setOpenSessionHandler(fn) {
  openSessionHandler = fn;
}

export function subscribeEvents(fn) {
  eventListeners.add(fn);
  return () => eventListeners.delete(fn);
}

function emitEvent(event) {
  if (event?.type === 'session.status' && event.sessionId) {
    receive({ statuses: { [event.sessionId]: { state: event.state, checkedAt: event.checkedAt || Date.now(), detail: event.detail } } });
  }
  for (const fn of eventListeners) {
    try { fn(event); } catch { /* Isolate subscriber errors. */ }
  }
}

function connectWebSocket() {
  if (!previewToken || typeof WebSocket === 'undefined') return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/ws?token=${encodeURIComponent(previewToken)}`;
  try {
    ws = new WebSocket(url);
    ws.onmessage = msg => {
      try {
        const parsed = JSON.parse(msg.data);
        emitEvent(parsed);
      } catch { /* Ignore malformed frames. */ }
    };
    ws.onclose = () => {
      ws = null;
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = setTimeout(connectWebSocket, 1500);
    };
    ws.onerror = () => { try { ws?.close(); } catch {} };
  } catch { /* Ignore during non-browser environments. */ }
}

function receive(state) {
  if (state?.sessions) {
    snapshot = {
      byId: Object.fromEntries(state.sessions.map(s => {
        const previous = snapshot.byId[s.id];
        const next = { state: s.state || 'unknown', checkedAt: s.checkedAt, nativeStatus: s.nativeStatus, activeFlags: s.activeFlags };
        return [s.id, previous?.checkedAt > (next.checkedAt || 0) ? previous : next];
      })),
    };
  }
  if (state?.statuses && !Array.isArray(state.statuses)) {
    snapshot = { byId: { ...snapshot.byId, ...state.statuses } };
  }
  if (state?.sessions || (state?.statuses && !Array.isArray(state.statuses))) {
    for (const observer of observers) observer();
  }
  return state;
}

async function call(method, path, payload) {
  const response = await fetch('/api' + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-epoch-token': previewToken || '' },
    body: method === 'POST' ? JSON.stringify(payload || {}) : undefined,
    ...(path.startsWith('/statuses') ? { signal: AbortSignal.timeout(8000) } : {}),
  });
  const text = await response.text();
  let result = null;
  if (text) {
    try {
      result = JSON.parse(text);
    } catch {
      if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）：${text.slice(0, 120)}`);
      throw new Error(`服务端返回了无效 JSON（HTTP ${response.status}）`);
    }
  }
  if (!response.ok) {
    const hint = (response.status === 404 || response.status === 405)
      ? '（若刚更新过代码，请完全关闭并重启桌面端）'
      : '';
    throw new Error((result && result.error) || `操作失败（HTTP ${response.status}）${hint}`);
  }
  if (!result) throw new Error(`服务端返回空响应（HTTP ${response.status}）`);
  return receive(result);
}

async function openSession(key) {
  try {
    if (!isLiveSessionKey(key)) throw new Error('这是导入的历史引用记录，无法在当前引擎直接续聊，请在只读视图查看。');
    if (typeof openSessionHandler === 'function') {
      openSessionHandler(key);
      return true;
    }
    await call('POST', '/session/open', { sessionId: key });
    return true;
  } catch (error) {
    window.dispatchEvent(new CustomEvent('epoch:error', { detail: error.message }));
    return false;
  }
}

export const bridge = {
  get: path => call('GET', path),
  post: (path, body) => call('POST', path, body),
  close: () => {},
  subscribeEvents,
  watchStatuses(getIds) {
    let stopped = false, busy = false, timer;
    const poll = async () => {
      if (stopped || busy) return;
      clearTimeout(timer);
      if (!document.hidden) {
        const ids = [...new Set(getIds())].slice(0, 50);
        if (ids.length) {
          busy = true;
          try { await call('GET', '/statuses?ids=' + encodeURIComponent(ids.join(','))); }
          catch { receive({ statuses: Object.fromEntries(ids.map(id => [id, { state: 'unknown', checkedAt: Date.now() }])) }); }
          finally { busy = false; }
        }
      }
      if (!stopped) timer = setTimeout(poll, 5000);
    };
    const resume = () => { if (!document.hidden) void poll(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
    };
  },
  host: {
    openSession,
    sessions: {
      list: {
        getSnapshot: () => snapshot,
        subscribe(fn) { observers.add(fn); return () => observers.delete(fn); },
      },
      manager: {
        rename: (id, title) => call('POST', '/session/rename', { sessionId: id, title }).then(r => ({ ok: true, value: { title: r.title } })),
      },
    },
  },
};
