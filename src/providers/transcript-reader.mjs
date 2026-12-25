import { readFile, readdir, open, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeSessionKey } from '../shared/session-id.mjs';
import { stripInjectedRulePrefixes } from '../shared/rules-shared.mjs';

function stripUserWrapper(content) {
  if (typeof content !== 'string') return '';
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(content);
  const raw = (match ? match[1] : content).trim();
  return stripInjectedRulePrefixes(raw).trim();
}

export function transcriptPaths(nativeId, appDataDir = process.env.DEV_EPOCH_AGY_APP_DATA_DIR || 'antigravity-cli', brainRoot = null) {
  const root = brainRoot || join(homedir(), '.gemini', appDataDir, 'brain');
  const base = join(root, nativeId, '.system_generated', 'logs');
  return {
    compact: join(base, 'transcript.jsonl'),
    full: join(base, 'transcript_full.jsonl'),
  };
}

function normalizeArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs ?? null;
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v === 'string') {
      const t = v.trim();
      if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try { out[k] = JSON.parse(t); continue; } catch {}
      }
    }
    out[k] = v;
  }
  return out;
}

export function parseTranscriptLines(raw) {
  const lines = String(raw || '').split(/\r?\n/).filter(Boolean);
  const messages = [];
  const turns = [];
  const toolById = new Map();
  let currentTurn = null;
  let currentAssistant = null;
  let seq = 0;

  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    const stepId = `step-${entry.step_index ?? turns.length}`;

    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      const text = stripUserWrapper(entry.content);
      if (!text) continue;
      currentTurn = { id: stepId, status: 'completed', startedAt: entry.created_at || null };
      currentAssistant = null;
      turns.push(currentTurn);
      messages.push({
        seq: ++seq,
        itemId: stepId,
        turnId: currentTurn.id,
        turnStatus: currentTurn.status,
        role: 'user',
        text,
        time: entry.created_at || null,
        canFork: true,
      });
    } else if (entry.type === 'PLANNER_RESPONSE') {
      if (!currentTurn) {
        currentTurn = { id: stepId, status: 'completed', startedAt: entry.created_at || null };
        turns.push(currentTurn);
      }
      if (entry.status && entry.status !== 'DONE') {
        currentTurn.status = entry.status === 'ERROR' ? 'failed' : 'inProgress';
      }
      const text = typeof entry.content === 'string' ? entry.content.trim() : '';
      const thinking = typeof entry.thinking === 'string' ? entry.thinking.trim() : '';
      const toolCalls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls.map((tc, i) => ({
            callId: tc.id || `${stepId}-tc-${i}`,
            name: tc.name || 'tool',
            title: tc.name || 'tool',
            status: 'completed',
            input: normalizeArgs(tc.args ?? tc.arguments ?? tc.input ?? tc.parameters ?? null),
            output: '',
          }))
        : [];
      if (!text && !thinking && !toolCalls.length) continue;

      if (!currentAssistant || currentAssistant.turnId !== currentTurn.id) {
        currentAssistant = {
          seq: ++seq,
          itemId: stepId,
          turnId: currentTurn.id,
          turnStatus: currentTurn.status,
          role: 'assistant',
          text: '',
          thinking: '',
          toolCalls: [],
          activities: [],
          time: entry.created_at || null,
          canFork: currentTurn.status === 'completed',
        };
        messages.push(currentAssistant);
      }

      const stepAt = entry.created_at || undefined;
      if (thinking) {
        currentAssistant.thinking = currentAssistant.thinking
          ? `${currentAssistant.thinking}\n\n${thinking}`
          : thinking;
        currentAssistant.activities.push({ kind: 'thought', text: thinking, ...(stepAt ? { startedAt: stepAt, endedAt: stepAt } : {}) });
      }
      if (text) {
        currentAssistant.text = currentAssistant.text
          ? `${currentAssistant.text}\n\n${text}`
          : text;
        currentAssistant.activities.push({ kind: 'text', text, ...(stepAt ? { startedAt: stepAt, endedAt: stepAt } : {}) });
      }
      for (const tc of toolCalls) {
        if (stepAt) tc.startedAt = stepAt;
        currentAssistant.toolCalls.push(tc);
        toolById.set(tc.callId, { tc, msg: currentAssistant });
        currentAssistant.activities.push({ kind: 'tool', callId: tc.callId, ...(stepAt ? { startedAt: stepAt } : {}) });
      }
      if (entry.created_at) currentAssistant.time = entry.created_at;
    } else if (entry.tool_call_id || entry.call_id) {
      const ref = toolById.get(entry.tool_call_id || entry.call_id);
      if (ref) {
        const target = ref.tc;
        const out = typeof entry.output === 'string'
          ? entry.output
          : typeof entry.content === 'string'
            ? entry.content
            : typeof entry.result === 'string'
              ? entry.result
              : '';
        if (out) target.output = out.slice(0, 2000);
        if (entry.status === 'ERROR' || entry.is_error) target.status = 'failed';
        if (entry.created_at) {
          target.endedAt = entry.created_at;
          const act = ref.msg.activities?.find(a => a.kind === 'tool' && a.callId === target.callId);
          if (act) act.endedAt = entry.created_at;
        }
      }
    }
  }

  for (const message of messages) {
    if (message.role === 'assistant') {
      if (!message.thinking) delete message.thinking;
      if (!message.toolCalls?.length) delete message.toolCalls;
      if (!message.activities?.length) delete message.activities;
    }
    const turn = turns.find(t => t.id === message.turnId);
    if (turn) {
      message.turnStatus = turn.status;
      message.canFork = ['completed', 'interrupted', 'failed'].includes(turn.status);
    }
  }

  return { messages, turns };
}

export async function readTranscriptConversation(sessionKey, nativeId, { appDataDir, brainRoot = null, title = '未命名对话', cwd = '' } = {}) {
  const paths = transcriptPaths(nativeId, appDataDir, brainRoot);
  const filePath = existsSync(paths.full) ? paths.full : existsSync(paths.compact) ? paths.compact : null;
  if (!filePath) return null;
  const raw = await readFile(filePath, 'utf8');
  const { messages, turns } = parseTranscriptLines(raw);

  return {
    id: sessionKey,
    title,
    cwd,
    messages,
    turns,
    inheritedEventCount: 0,
    capturedThroughSeq: messages.length,
    partial: false,
    warning: null,
  };
}

async function readHeadChunk(filePath, maxBytes = 32768) {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}

function extractQuickTitle(rawHead) {
  const lines = String(rawHead || '').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type === 'USER_INPUT' && entry?.source === 'USER_EXPLICIT') {
      const text = stripUserWrapper(entry.content).replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 80);
    }
  }
  return '';
}

export async function scanLocalTranscriptSessions(appDataDir = process.env.DEV_EPOCH_AGY_APP_DATA_DIR || 'antigravity-cli', brainRootOverride = null) {
  const brainRoot = brainRootOverride || join(homedir(), '.gemini', appDataDir, 'brain');
  if (!existsSync(brainRoot)) return [];
  let entries;
  try {
    entries = await readdir(brainRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const now = Date.now();
  const dirs = entries.filter(d => d.isDirectory() && !d.name.startsWith('.'));
  const rows = await Promise.all(dirs.map(async dir => {
    const nativeId = dir.name;
    const paths = transcriptPaths(nativeId, appDataDir, brainRoot);
    const filePath = existsSync(paths.compact) ? paths.compact : existsSync(paths.full) ? paths.full : null;
    if (!filePath) return null;
    try {
      const [info, head] = await Promise.all([stat(filePath), readHeadChunk(filePath, 32768)]);
      const updatedAt = Math.round(info.mtimeMs || now);
      const createdAt = Math.round(info.birthtimeMs || updatedAt);
      const title = extractQuickTitle(head) || '未命名对话';
      return {
        id: makeSessionKey('agy', nativeId),
        ref: { provider: 'agy', hostId: 'local', nativeId },
        cwd: '',
        title,
        createdAt,
        updatedAt,
        persisted: true,
        state: 'idle',
        checkedAt: now,
        nativeForkFrom: null,
        cached: true,
      };
    } catch {
      return null;
    }
  }));
  return rows.filter(Boolean).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
