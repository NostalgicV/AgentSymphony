import { applyConfigPrefsOverlay } from '../shared/session-config.mjs';

const STORAGE_KEY = 'dev-epoch-chat-drafts-v1';
const MAX_PERSISTED_SESSIONS = 100;
const MAX_PERSISTED_TEXT_LEN = 50_000;

const drafts = new Map(); // sessionId -> { text: string, attachments: Array, updatedAt: number }
const pendingConfigs = new Map(); // sessionId -> Map<configId, value>
const draftListeners = new Set();
let hydrated = false;
let notifyQueued = false;

function scheduleNotify() {
  if (notifyQueued || draftListeners.size === 0) return;
  notifyQueued = true;
  const run = () => {
    notifyQueued = false;
    for (const fn of draftListeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(run);
  else Promise.resolve().then(run);
}

function entrySignature(entry) {
  if (!entry) return '';
  const hasText = Boolean(entry.text && entry.text.trim());
  const attCount = Array.isArray(entry.attachments) ? entry.attachments.length : 0;
  if (!hasText && attCount === 0) return '';
  return `${hasText ? 1 : 0}:${attCount}`;
}

function safeLocalStorage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch { /* ignore */ }
  return null;
}

function hydrateOnce() {
  if (hydrated) return;
  hydrated = true;
  const ls = safeLocalStorage();
  if (!ls) return;
  try {
    const raw = ls.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    for (const [sessionId, entry] of Object.entries(parsed)) {
      if (!sessionId || !entry || typeof entry !== 'object') continue;
      const text = typeof entry.text === 'string' ? entry.text : '';
      const files = Array.isArray(entry.files)
        ? entry.files.filter(f => f && f.kind === 'file' && typeof f.path === 'string' && f.path).map(f => ({
            id: f.id || `file-${f.path}`,
            kind: 'file',
            path: f.path,
            name: f.name || f.path,
          }))
        : [];
      if (text || files.length) {
        drafts.set(sessionId, {
          text,
          attachments: files,
          updatedAt: Number(entry.updatedAt) || Date.now(),
        });
      }
    }
  } catch { /* ignore corrupt storage */ }
}

function persist() {
  const ls = safeLocalStorage();
  if (!ls) return;
  try {
    const rows = [...drafts.entries()]
      .map(([sessionId, entry]) => {
        const text = typeof entry.text === 'string' ? entry.text.slice(0, MAX_PERSISTED_TEXT_LEN) : '';
        const files = (entry.attachments || [])
          .filter(a => a && a.kind === 'file' && typeof a.path === 'string' && a.path)
          .map(a => ({ id: a.id || `file-${a.path}`, kind: 'file', path: a.path, name: a.name || a.path }));
        return { sessionId, text, files, updatedAt: entry.updatedAt || 0 };
      })
      .filter(r => r.text || r.files.length)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_PERSISTED_SESSIONS);

    if (!rows.length) {
      ls.removeItem(STORAGE_KEY);
      return;
    }
    const obj = {};
    for (const r of rows) {
      obj[r.sessionId] = {
        ...(r.text ? { text: r.text } : {}),
        ...(r.files.length ? { files: r.files } : {}),
        updatedAt: r.updatedAt,
      };
    }
    ls.setItem(STORAGE_KEY, JSON.stringify(obj));
  } catch { /* ignore quota / storage errors */ }
}

export function getComposerDraft(sessionId) {
  hydrateOnce();
  if (!sessionId) return { text: '', attachments: [] };
  const entry = drafts.get(sessionId);
  if (!entry) return { text: '', attachments: [] };
  return {
    text: entry.text || '',
    attachments: Array.isArray(entry.attachments) ? [...entry.attachments] : [],
  };
}

export function setComposerDraft(sessionId, { text, attachments }) {
  hydrateOnce();
  if (!sessionId) return;
  const prev = drafts.get(sessionId) || { text: '', attachments: [] };
  const prevSig = entrySignature(prev);
  const nextText = typeof text === 'string' ? text : prev.text;
  const nextAtts = Array.isArray(attachments) ? [...attachments] : prev.attachments;
  let nextEntry = null;
  if (!nextText && nextAtts.length === 0) {
    drafts.delete(sessionId);
  } else {
    nextEntry = { text: nextText, attachments: nextAtts, updatedAt: Date.now() };
    drafts.set(sessionId, nextEntry);
  }
  persist();
  if (entrySignature(nextEntry) !== prevSig) scheduleNotify();
}

export function clearComposerDraft(sessionId) {
  hydrateOnce();
  if (!sessionId) return;
  const prevSig = entrySignature(drafts.get(sessionId));
  if (drafts.delete(sessionId)) {
    persist();
    if (prevSig) scheduleNotify();
  }
}

export function hasComposerDraft(sessionId) {
  hydrateOnce();
  if (!sessionId) return false;
  const entry = drafts.get(sessionId);
  return Boolean(entry && (entry.text?.trim() || (entry.attachments?.length || 0) > 0));
}

export function getComposerDraftIds() {
  hydrateOnce();
  const ids = new Set();
  for (const [sessionId, entry] of drafts.entries()) {
    if (entrySignature(entry)) ids.add(sessionId);
  }
  return ids;
}

export function getComposerDraftTooltip(sessionId) {
  hydrateOnce();
  if (!sessionId) return '';
  const entry = drafts.get(sessionId);
  if (!entrySignature(entry)) return '';
  const parts = [];
  const trimmed = String(entry.text || '').replace(/\s+/g, ' ').trim();
  if (trimmed) {
    parts.push(trimmed.length > 60 ? `${trimmed.slice(0, 60)}…` : trimmed);
  }
  const attCount = Array.isArray(entry.attachments) ? entry.attachments.length : 0;
  if (attCount > 0) parts.push(`${attCount} 个附件`);
  return `未发出草稿：${parts.join(' · ')}`;
}

export function subscribeComposerDrafts(listener) {
  if (typeof listener !== 'function') return () => {};
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}

export function setPendingConfigOverride(sessionId, configId, value) {
  if (!sessionId || !configId || value === undefined || value === null) return;
  let map = pendingConfigs.get(sessionId);
  if (!map) {
    map = new Map();
    pendingConfigs.set(sessionId, map);
  }
  map.set(String(configId), String(value));
}

export function clearPendingConfigOverride(sessionId, configId, expectedValue) {
  const map = pendingConfigs.get(sessionId);
  if (!map) return;
  const key = String(configId);
  if (expectedValue === undefined || map.get(key) === String(expectedValue)) {
    map.delete(key);
    if (map.size === 0) pendingConfigs.delete(sessionId);
  }
}

export function getPendingConfigOverrides(sessionId) {
  const map = pendingConfigs.get(sessionId);
  if (!map || map.size === 0) return null;
  return Object.fromEntries(map.entries());
}

export function applyPendingConfigToConv(sessionId, conv) {
  if (!conv) return conv;
  const overrides = getPendingConfigOverrides(sessionId);
  if (!overrides) return conv;
  const patched = applyConfigPrefsOverlay(conv, overrides);
  return {
    ...conv,
    models: patched.models ?? conv.models,
    modes: patched.modes ?? conv.modes,
    configOptions: patched.configOptions ?? conv.configOptions,
  };
}

export const DEFAULT_COMPOSER_MAX_LINES = 8;
export const MIN_COMPOSER_MAX_LINES = 2;
export const MAX_COMPOSER_MAX_LINES = 20;

export function normalizeComposerMaxLines(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_COMPOSER_MAX_LINES;
  return Math.max(MIN_COMPOSER_MAX_LINES, Math.min(MAX_COMPOSER_MAX_LINES, Math.round(num)));
}
