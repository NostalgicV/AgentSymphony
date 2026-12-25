import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTranscriptLines } from '../src/providers/transcript-reader.mjs';
import { AgyAcpRuntime } from '../src/providers/agy-acp-runtime.mjs';
import { CodexWorkerRunner } from '../src/providers/codex-worker-runner.mjs';

test('parseTranscriptLines preserves interleaved thought, text, and tool activities with timestamps', () => {
  const lines = [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, content: '<USER_REQUEST>排查缓存问题</USER_REQUEST>', created_at: '2026-12-23T08:00:00Z' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      thinking: '先核对代码与数据库',
      content: '我会先检查校验逻辑与线上枚举配置。',
      tool_calls: [{ id: 'tc-1', name: 'read_file', args: { Path: 'a.js' } }],
      created_at: '2026-12-23T08:00:02Z',
    }),
    JSON.stringify({ type: 'TOOL_RESULT', tool_call_id: 'tc-1', output: 'ok', created_at: '2026-12-23T08:00:12Z' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 3,
      content: '数据库已启用，正在核对日志。',
      tool_calls: [{ id: 'tc-2', name: 'run_command', args: { CommandLine: 'echo log' } }],
      created_at: '2026-12-23T08:00:15Z',
    }),
    JSON.stringify({ type: 'TOOL_RESULT', tool_call_id: 'tc-2', output: 'done', created_at: '2026-12-23T08:00:25Z' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 4,
      content: '结论：Redis 枚举缓存未刷新。',
      created_at: '2026-12-23T08:00:30Z',
    }),
  ].join('\n');

  const { messages } = parseTranscriptLines(lines);
  const assistant = messages.find(m => m.role === 'assistant');
  assert.ok(assistant);
  assert.deepEqual(
    assistant.activities.map(a => a.kind),
    ['thought', 'text', 'tool', 'text', 'tool', 'text'],
  );
  assert.equal(assistant.activities[1].text, '我会先检查校验逻辑与线上枚举配置。');
  assert.equal(assistant.activities[2].startedAt, '2026-12-23T08:00:02Z');
  assert.equal(assistant.activities[2].endedAt, '2026-12-23T08:00:12Z');
  assert.equal(assistant.activities[5].text, '结论：Redis 枚举缓存未刷新。');
  assert.equal(
    assistant.text,
    '我会先检查校验逻辑与线上枚举配置。\n\n数据库已启用，正在核对日志。\n\n结论：Redis 枚举缓存未刷新。',
  );
});

test('AgyAcpRuntime records interleaved text segments across tool calls while merging consecutive chunks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'epoch-progress-'));
  const rt = new AgyAcpRuntime({ command: process.execPath, args: [], storageDir: dir, scanLocalBrain: false });
  const events = [];
  rt.on('event', e => events.push(e));
  try {
    const rec = rt._ensureSession('sess-1', { cwd: dir, title: 'test' });
    rt._appendMessageDelta(rec, 'assistant', 'thinking', '分析中');
    rt._appendMessageDelta(rec, 'assistant', 'text', '正在');
    rt._appendMessageDelta(rec, 'assistant', 'text', '编译测试…');
    rt._upsertToolCall(rec, { toolCallId: 't1', title: 'npm test', kind: 'execute', status: 'in_progress' });
    rt._upsertToolCall(rec, { toolCallId: 't1', status: 'completed', content: [{ type: 'text', text: 'pass' }] });
    rt._appendMessageDelta(rec, 'assistant', 'text', '全部通过！');

    const msg = rec.messages[0];
    assert.deepEqual(msg.activities.map(a => a.kind), ['thought', 'text', 'tool', 'text']);
    assert.equal(msg.activities[1].text, '正在编译测试…');
    assert.equal(msg.activities[3].text, '全部通过！');
    assert.ok(msg.activities[2].startedAt);
    assert.ok(msg.activities[2].endedAt);
    assert.equal(msg.text, '正在编译测试…\n\n全部通过！');
    assert.ok(events.filter(e => e.type === 'chat.delta').every(e => typeof e.at === 'string' && e.at.length > 0));
  } finally {
    rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CodexWorkerRunner preserves mid-turn progress agent_messages instead of overwriting them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'epoch-codex-prog-'));
  const runner = new CodexWorkerRunner({ storageDir: dir });
  try {
    const rec = { id: 'codex:local:1', model: 'gpt-5', turns: [{ id: 'turn-1', status: 'inProgress' }] };
    const msg = { role: 'assistant', text: '', thinking: '', toolCalls: [], activities: [] };
    let lastText = '';
    const setLast = t => { lastText = t; };

    runner._handleCodexEvent({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: '先检查代码' } }, rec, 'turn-1', msg, setLast);
    runner._handleCodexEvent({ type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: '我会核对' } }, rec, 'turn-1', msg, setLast);
    runner._handleCodexEvent({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '我会核对校验代码。' } }, rec, 'turn-1', msg, setLast);
    runner._handleCodexEvent({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'rg daily_order' } }, rec, 'turn-1', msg, setLast);
    runner._handleCodexEvent({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'rg daily_order', exit_code: 0, aggregated_output: 'hit' } }, rec, 'turn-1', msg, setLast);
    runner._handleCodexEvent({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: '已确认是缓存未刷新。' } }, rec, 'turn-1', msg, setLast);

    assert.deepEqual(msg.activities.map(a => a.kind), ['thought', 'text', 'tool', 'text']);
    assert.equal(msg.activities[1].text, '我会核对校验代码。');
    assert.equal(msg.activities[3].text, '已确认是缓存未刷新。');
    assert.ok(msg.activities[2].endedAt);
    assert.equal(msg.text, '我会核对校验代码。\n\n已确认是缓存未刷新。');
    assert.equal(lastText, '已确认是缓存未刷新。');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
