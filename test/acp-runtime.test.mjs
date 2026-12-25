import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { jsonlLines } from '../src/providers/jsonl.mjs';
import { Store } from '../src/storage/store.mjs';
import { AgyAcpRuntime, normalizeCwd } from '../src/providers/agy-acp-runtime.mjs';
import { EpochService } from '../src/core/service.mjs';
import { createMergeMcpServer } from '../src/mcp/merge-mcp-server.mjs';
import { buildConversationGraph, buildSwimlaneGraph } from '../src/core/conversation-graph.mjs';
import { parseTranscriptLines } from '../src/providers/transcript-reader.mjs';
import { listWorkspaceFiles, getWorkspaceDiff, revertWorkspaceFile, readWorkspaceFileContext, previewLocalPath, searchWorkspaceText } from '../src/core/workspace-tools.mjs';
import { formatConversationMarkdown, sanitizeExportFilename } from '../src/core/export-markdown.mjs';
import { normalizeUsage, addUsage, aggregateTurnTokens, aggregateConversationTokens } from '../src/shared/token-usage.mjs';

const mockScript = fileURLToPath(new URL('./fixtures/mock-agy-acp.mjs', import.meta.url));

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-test-'));
  const storage = new Store(dir);
  const provider = new AgyAcpRuntime({
    command: process.execPath,
    args: [mockScript],
    storageDir: dir,
  });
  const service = new EpochService({ storage, provider });
  return { dir, storage, provider, service, cleanup: () => { service.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function waitForEvent(emitter, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { emitter.off('event', onEvent); reject(new Error('Timed out waiting for event')); }, timeoutMs);
    const onEvent = ev => {
      if (predicate(ev)) { clearTimeout(timer); emitter.off('event', onEvent); resolve(ev); }
    };
    emitter.on('event', onEvent);
  });
}

test('jsonlLines preserves U+2028/U+2029 and split multibyte UTF-8', async () => {
  const payload = JSON.stringify({ text: 'hello\u2028world\u2029中文🚀' }) + '\r\n{"ok":true}\n';
  const buf = Buffer.from(payload, 'utf8');
  // Split right inside multibyte UTF-8 characters
  const chunks = [buf.subarray(0, 12), buf.subarray(12, 23), buf.subarray(23)];
  const lines = [];
  for await (const line of jsonlLines(Readable.from(chunks))) lines.push(line);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).text, 'hello\u2028world\u2029中文🚀');
  assert.equal(JSON.parse(lines[1]).ok, true);
});

test('AgyAcpRuntime streaming, approval lifecycle, and U+2028 preservation', async () => {
  const env = makeEnv();
  try {
    const cwd = process.cwd();
    const sessionId = await env.provider.create({ cwd, title: '审批流验证' });
    assert.ok(sessionId.startsWith('agy:local:'));

    const approvalPromise = waitForEvent(env.provider, e => e.type === 'chat.approval_request');
    const donePromise = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === sessionId);

    await env.provider.sendPrompt({ sessionId, prompt: '请执行命令 APPROVE_TEST' });
    const approvalEv = await approvalPromise;
    assert.equal(approvalEv.approval.sessionId, sessionId);
    assert.equal((await env.provider.statuses([sessionId])).statuses[sessionId].state, 'waiting_approval');

    await env.provider.respondApproval({ requestId: approvalEv.approval.requestId, optionId: 'allow_once' });
    const doneEv = await donePromise;
    assert.equal(doneEv.status, 'completed');
    assert.equal((await env.provider.statuses([sessionId])).statuses[sessionId].state, 'idle');

    const conv = await env.provider.conversation(sessionId);
    assert.equal(conv.messages.length, 2);
    assert.ok(conv.messages[1].thinking.includes('规划'));
    assert.ok(conv.messages[1].text.includes('用户已批准'));
    assert.ok(conv.messages[1].text.includes('\u2028'));
    assert.equal(conv.messages[1].toolCalls.length, 1);
    assert.equal(conv.messages[1].toolCalls[0].status, 'completed');
  } finally {
    env.cleanup();
  }
});

test('Hybrid fork (native latest turn vs soft snapshot earlier turn) and multi-session merge', async () => {
  const env = makeEnv();
  try {
    const cwd = process.cwd();
    await env.service.dispatch('POST', '/version', { project: cwd, id: 'v1', name: '迭代一' });

    const s1 = await env.provider.create({ cwd, title: '来源一' });
    const d1a = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === s1);
    await env.provider.sendPrompt({ sessionId: s1, prompt: '第一轮需求讨论' });
    await d1a;
    const d1b = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === s1);
    await env.provider.sendPrompt({ sessionId: s1, prompt: '第二轮方案细化' });
    await d1b;

    const conv1 = await env.provider.conversation(s1);
    assert.equal(conv1.turns.length, 2);
    await env.service.dispatch('POST', '/bind', { sessionId: s1, project: cwd, versions: ['v1'], tasks: [], labels: ['架构', '后端'] });

    // 1. Fork from latest turn -> native ACP session/fork
    const nativeFork = await env.service.dispatch('POST', '/session/fork', {
      parentId: s1, turnId: conv1.turns[1].id, project: cwd, versions: ['v1'], name: '原生最新轮分支',
    });
    assert.equal(nativeFork.ok, true);
    assert.equal(env.storage.read().sessions[nativeFork.childId].forkFrom.mode, 'native');

    // 2. Fork from earlier turn 1 -> automatic soft snapshot fork!
    const softFork = await env.service.dispatch('POST', '/session/fork', {
      parentId: s1, turnId: conv1.turns[0].id, project: cwd, versions: ['v1'], name: '历史第一轮软分叉',
    });
    assert.equal(softFork.ok, true);
    const softBinding = env.storage.read().sessions[softFork.childId];
    assert.equal(softBinding.forkFrom.mode, 'soft');
    assert.ok(softBinding.mergeId);

    // 3. Multi-session context merge + inherited labels + MCP pagination read
    const s2 = await env.provider.create({ cwd, title: '来源二' });
    const d2 = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === s2);
    await env.provider.sendPrompt({ sessionId: s2, prompt: '联调测试结论' });
    await d2;
    await env.service.dispatch('POST', '/bind', { sessionId: s2, project: cwd, versions: ['v1'], tasks: [], labels: ['测试', '后端'] });

    const prep = await env.service.dispatch('POST', '/merge/prepare', {
      project: cwd, versions: ['v1'], sources: [{ sessionId: s1 }, { sessionId: s2 }],
    });
    assert.deepEqual(prep.merge.inheritedLabels.sort(), ['后端', '架构', '测试']);

    const merged = await env.service.dispatch('POST', '/session/merge', {
      mergeId: prep.merge.id, name: '合并交接会话', goal: '输出统一方案',
    });
    assert.equal(merged.ok, true);
    assert.deepEqual(env.storage.read().sessions[merged.childId].labels.sort(), ['后端', '架构', '测试']);

    // Verify merge context pagination increments readPages
    const page0 = await env.service.dispatch('GET', `/merge_context?id=${prep.merge.id}&sourceId=${encodeURIComponent(s1)}&cursor=0`);
    assert.equal(page0.page, 1);
    assert.ok(page0.text.includes('第一轮需求讨论'));
    const afterRead = await env.service.dispatch('GET', `/merge_context?id=${prep.merge.id}`);
    assert.deepEqual(afterRead.merge.sources[0].readPages, [0]);

    // Verify unified conversation graph includes fork + merge edges
    const state = await env.service.state();
    const graph = buildConversationGraph(state);
    assert.ok(graph.edges.some(e => e.kind === 'fork' && e.target === nativeFork.childId));
    assert.ok(graph.edges.some(e => e.kind === 'fork' && e.target === softFork.childId));
    assert.ok(graph.edges.some(e => e.kind === 'merge' && e.target === merged.childId));

    // Verify unified swimlane graph groups by workspace, annotates semantic edge pills, and tracks upstream/downstream provenance
    const swim = buildSwimlaneGraph(state);
    assert.equal(swim.swimlanes.length, 1);
    assert.ok(swim.swimlanes[0].dagNodes.length >= 4);
    const nativeEdge = swim.swimlanes[0].dagEdges.find(e => e.kind === 'fork' && e.target === nativeFork.childId);
    const softEdge = swim.swimlanes[0].dagEdges.find(e => e.kind === 'fork' && e.target === softFork.childId);
    const mergeEdges = swim.swimlanes[0].dagEdges.filter(e => e.kind === 'merge' && e.target === merged.childId);
    assert.ok(nativeEdge?.label.includes('原生分叉'));
    assert.ok(softEdge?.label.includes('快照分叉'));
    assert.equal(mergeEdges.length, 2);
    assert.equal(swim.allNodes.get(merged.childId)?.role, 'merge');
    assert.equal((swim.upstreamById.get(merged.childId) || []).length, 2);
    assert.ok((swim.downstreamById.get(s1) || []).length >= 3);

    // Verify merge MCP server instantiates cleanly
    const mcp = createMergeMcpServer(env.storage);
    assert.ok(mcp);
  } finally {
    env.cleanup();
  }
});

test('Import legacy dev-epoch-openai v5 ledger safely into empty workbench store', async () => {
  const env = makeEnv();
  try {
    const legacyPath = join(env.dir, 'legacy-openai-store.json');
    writeFileSync(legacyPath, JSON.stringify({
      version: 5,
      revision: 12,
      projects: { 'D:\\Demo': { path: 'D:\\Demo', name: 'Demo', versions: [{ id: 'v1', name: 'V1', status: 'active' }] } },
      tasks: { t1: { id: 't1', project: 'D:\\Demo', version: 'v1', title: '历史需求', status: 'open', labels: ['旧标签'] } },
      sessions: { 'codex:local:old-1': { project: 'D:\\Demo', versions: ['v1'], tasks: ['t1'], tasksExplicit: true, labels: ['旧标签'], title: '旧 Codex 会话' } },
      statuses: [{ id: 'open', name: '待办', color: '#208461' }],
      labelColors: { '旧标签': '#208461' },
      merges: {},
      operations: {},
      imports: [],
    }), 'utf8');

    const preview = await env.service.dispatch('POST', '/import-store', { sourcePath: legacyPath, preview: true });
    assert.equal(preview.projects, 1);
    assert.equal(preview.tasks, 1);
    assert.equal(preview.conversations, 1);

    const applied = await env.service.dispatch('POST', '/import-store', { sourcePath: legacyPath, preview: false });
    assert.equal(applied.ok, true);
    const store = env.storage.read();
    assert.equal(store.tasks.t1.title, '历史需求');
    assert.equal(store.sessions['codex:local:old-1'].title, '旧 Codex 会话');
  } finally {
    env.cleanup();
  }
});

test('reconnect ignores stale exit signal from killed old child process', async () => {
  const env = makeEnv();
  try {
    await env.provider.connect();
    const disconnects = [];
    env.provider.on('event', ev => { if (ev.type === 'engine.status' && !ev.connected) disconnects.push(ev); });
    const res = await env.provider.reconnect();
    assert.equal(res.ok, true);
    await new Promise(r => setTimeout(r, 150));
    assert.equal(env.provider.connected, true);
    assert.equal(disconnects.length, 0);
  } finally {
    env.cleanup();
  }
});

test('parseTranscriptLines aggregates multi-step tool batches into one assistant turn', () => {
  const lines = [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: '<USER_REQUEST>\n帮我搜索\n</USER_REQUEST>', created_at: '2026-12-12T08:00:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', thinking: '先检索第一批资料', tool_calls: [{ id: 'c1', name: 'search_web', args: { query: '"q1"' } }, { id: 'c2', name: 'search_web', args: { query: 'q2' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', tool_calls: [{ id: 'c3', name: 'search_web', args: { query: 'q3' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, status: 'DONE', thinking: '汇总结论', content: '这是最终结论。', created_at: '2026-12-12T08:00:10Z' }),
  ].join('\n');
  const parsed = parseTranscriptLines(lines);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[1].role, 'assistant');
  assert.equal(parsed.messages[1].toolCalls.length, 3);
  assert.equal(parsed.messages[1].toolCalls[0].input.query, 'q1');
  assert.ok(parsed.messages[1].thinking.includes('先检索第一批资料'));
  assert.ok(parsed.messages[1].thinking.includes('汇总结论'));
  assert.equal(parsed.messages[1].text, '这是最终结论。');
  assert.equal(parsed.messages[1].activities.length, 6);
  assert.deepEqual(parsed.messages[1].activities.map(a => a.kind), ['thought', 'tool', 'tool', 'tool', 'thought', 'text']);

  const prefixed = parseTranscriptLines(JSON.stringify({
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    step_index: 4,
    content: '<USER_REQUEST>\n@[D:\\Workspace\\DemoApp\\.agents\\rules\\dev-epoch-session-override.md]@[D:\\Workspace\\DemoApp\\.agents\\rules\\dev-epoch-session-override.md (editor contents)]@[D:\\Workspace\\DemoApp\\.agents\\rules\\dev-epoch-orchestrator-hub.md]@[D:\\Workspace\\DemoApp\\.agents\\rules\\dev-epoch-orchestrator-hub.md (editor contents)]增加导出接口\n</USER_REQUEST>',
    created_at: '2026-12-19T08:00:00Z',
  }));
  assert.equal(prefixed.messages[0].text, '增加导出接口');

  const normalRef = parseTranscriptLines(JSON.stringify({
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    step_index: 5,
    content: '<USER_REQUEST>\n@[D:\\repo\\src\\main.ts]请检查这个文件\n</USER_REQUEST>',
    created_at: '2026-12-19T08:00:00Z',
  }));
  assert.equal(normalRef.messages[0].text, '@[D:\\repo\\src\\main.ts]请检查这个文件');
});

test('sendPrompt attaches image + @file ACP blocks and rejects path traversal', async () => {
  const env = makeEnv();
  const wsDir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-ws-'));
  try {
    writeFileSync(join(wsDir, 'hello.mjs'), 'export const greeting = "hello";\n', 'utf8');
    const sessionId = await env.provider.create({ cwd: wsDir, title: '多模态验证' });
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    // Path traversal must fail
    await assert.rejects(() => readWorkspaceFileContext(wsDir, '../outside.txt'), /不允许访问工作区之外/);

    const done = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === sessionId);
    await env.provider.sendPrompt({
      sessionId,
      prompt: '请检查这个文件和截图',
      attachments: [
        { kind: 'file', path: 'hello.mjs' },
        { kind: 'image', name: 'shot.png', mimeType: 'image/png', data: tinyPng },
      ],
    });
    await done;

    const conv = await env.provider.conversation(sessionId);
    assert.equal(conv.messages[0].attachments.length, 2);
    assert.ok(conv.messages[1].text.includes('已接收 1 张图片、1 份文件上下文'));
  } finally {
    env.cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('workspace-tools lists files, computes Git diff, reverts file, and service persists sessionPrefs', async () => {
  const env = makeEnv();
  const repoDir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-git-'));
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'app.js'), 'const a = 1;\nconst b = 2;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    // Modify tracked file + add untracked file
    writeFileSync(join(repoDir, 'app.js'), 'const a = 1;\nconst b = 42;\nconst c = 3;\n', 'utf8');
    writeFileSync(join(repoDir, 'notes.md'), '# Notes\nHello\n', 'utf8');

    const listed = await listWorkspaceFiles(repoDir, 'app');
    assert.equal(listed.isGit, true);
    assert.equal(listed.files[0].path, 'app.js');

    const diff1 = await getWorkspaceDiff(repoDir);
    assert.equal(diff1.isGit, true);
    assert.equal(diff1.totalFiles, 2);
    assert.ok(diff1.totalAdded >= 4);
    assert.equal(diff1.totalRemoved, 1);
    const appEntry = diff1.files.find(f => f.path === 'app.js');
    assert.ok(appEntry.patch.includes('+const b = 42;'));

    const diff2 = await revertWorkspaceFile(repoDir, 'app.js');
    assert.equal(diff2.totalFiles, 1);
    assert.equal(diff2.files[0].path, 'notes.md');

    const prefRes = await env.service.dispatch('POST', '/session/pref', { sessionId: 'agy:local:demo-1', pinned: true });
    assert.equal(prefRes.sessionPrefs['agy:local:demo-1'].pinned, true);
    assert.equal(env.storage.read().sessionPrefs['agy:local:demo-1'].pinned, true);

    const projRes = await env.service.dispatch('POST', '/project', { project: repoDir, name: '自定义项目名', initialVersion: 'v1.0' });
    assert.equal(projRes.ok, true);
    assert.equal(projRes.project.name, '自定义项目名');
    assert.equal(projRes.project.versions[0].id, 'v1.0');

    // Preview text, markdown, binary, and directory
    writeFileSync(join(repoDir, 'setup.exe'), Buffer.from([0x4d, 0x5a, 0x00, 0x90]));
    const prevMd = await previewLocalPath('notes.md', repoDir);
    assert.equal(prevMd.kind, 'markdown');
    assert.ok(prevMd.text.includes('# Notes'));
    const prevBin = await previewLocalPath('setup.exe', repoDir);
    assert.equal(prevBin.kind, 'binary');
    const prevDir = await previewLocalPath(repoDir);
    assert.equal(prevDir.kind, 'directory');
    assert.ok(prevDir.entries.some(e => e.name === 'notes.md'));
  } finally {
    env.cleanup();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Cold-start returns disk catalog & local transcript instantly without blocking on slow ACP connect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-cold-'));
  const brainDir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-brain-'));
  const nativeId = '11111111-2222-3333-4444-555555555555';
  const sessionKey = `agy:local:${nativeId}`;
  const logsDir = join(brainDir, nativeId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: '<USER_REQUEST>\n历史排查记录\n</USER_REQUEST>', created_at: '2026-12-12T08:00:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', thinking: '检查冷启动路径', content: '已完成历史诊断。', created_at: '2026-12-12T08:00:05Z' }),
  ].join('\n'), 'utf8');

  // Seed disk session-catalog.json to verify instant warm-cache cold boot
  writeFileSync(join(dir, 'session-catalog.json'), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    agentVersion: '1.5.29-cached',
    sessions: [{
      id: sessionKey,
      ref: { provider: 'agy', hostId: 'local', nativeId },
      cwd: 'D:\\CachedProject',
      title: '缓存中的历史会话',
      createdAt: Date.now() - 60000,
      updatedAt: Date.now() - 1000,
      nativeForkFrom: null,
    }],
  }), 'utf8');

  const storage = new Store(dir);
  const provider = new AgyAcpRuntime({
    command: process.execPath,
    args: [mockScript],
    storageDir: dir,
    brainRoot: brainDir,
    scanLocalBrain: true,
    env: { ...process.env, MOCK_ACP_INIT_DELAY_MS: '600' },
  });
  const service = new EpochService({ storage, provider });

  try {
    const catalogReady = waitForEvent(provider, e => e.type === 'catalog.updated', 5000);

    // 1. Cold GET /state must return cached sessions immediately (<250ms) even though ACP takes 600ms
    const t0 = Date.now();
    const coldState = await service.state();
    const stateElapsed = Date.now() - t0;
    assert.ok(stateElapsed < 250, `Cold state() blocked too long: ${stateElapsed}ms`);
    assert.equal(coldState.warming, true);
    assert.equal(coldState.engines[0].connected, false);
    assert.equal(coldState.engines[0].connecting, true);
    assert.equal(coldState.engines[0].version, '1.5.29-cached');
    assert.ok(coldState.sessions.some(s => s.id === sessionKey && s.title === '缓存中的历史会话' && s.cwd === 'D:\\CachedProject'));

    // 2. Clicking into historical conversation before ACP connects must also open instantaneously (<250ms)
    const t1 = Date.now();
    const conv = await service.dispatch('GET', `/conversation?id=${encodeURIComponent(sessionKey)}`);
    const convElapsed = Date.now() - t1;
    assert.ok(convElapsed < 250, `Cold conversation() blocked too long: ${convElapsed}ms`);
    assert.equal(conv.messages.length, 2);
    assert.equal(conv.messages[1].thinking, '检查冷启动路径');
    assert.equal(conv.messages[1].text, '已完成历史诊断。');

    // 3. Background warmup finishes and emits catalog.updated -> engine becomes connected
    await catalogReady;
    const warmState = await service.state();
    assert.equal(warmState.warming, false);
    assert.equal(warmState.engines[0].connected, true);
    assert.equal(warmState.engines[0].connecting, false);
    assert.equal(warmState.engines[0].version, '1.5.29-mock');
    assert.ok(existsSync(join(dir, 'session-catalog.json')));
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('First-ever boot without session-catalog.json falls back to local brain transcript scan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-first-'));
  const brainDir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-firstbrain-'));
  const nativeId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const logsDir = join(brainDir, nativeId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, 'transcript.jsonl'), JSON.stringify({
    type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0,
    content: '<USER_REQUEST>\n首次启动免等待扫描验证\n</USER_REQUEST>',
  }) + '\n', 'utf8');

  const provider = new AgyAcpRuntime({
    command: process.execPath,
    args: [mockScript],
    storageDir: dir,
    brainRoot: brainDir,
    scanLocalBrain: true,
    env: { ...process.env, MOCK_ACP_INIT_DELAY_MS: '600' },
  });
  try {
    const t0 = Date.now();
    const res = await provider.list();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 250, `First-boot list() took too long: ${elapsed}ms`);
    assert.equal(res.warming, true);
    assert.equal(res.sessions.length, 1);
    assert.equal(res.sessions[0].title, '首次启动免等待扫描验证');
  } finally {
    provider.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Adaptive smart merge injects handoff.md via ACP resource, captures Git diff, persists edits, and switches to distilled for long threads', async () => {
  const env = makeEnv();
  const repoDir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-mergegit-'));
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'm@local'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'MergeTest'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'index.js'), 'export const mode = "old";\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'index.js'), 'export const mode = "new";\nexport const fast = true;\n', 'utf8');

    await env.service.dispatch('POST', '/version', { project: repoDir, id: 'v1', name: 'V1' });
    const a = await env.provider.create({ cwd: repoDir, title: '方案A' });
    const da = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === a);
    await env.provider.sendPrompt({ sessionId: a, prompt: '确定采用 Redis 缓存方案' });
    await da;

    const b = await env.provider.create({ cwd: repoDir, title: '方案B' });
    const db = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === b);
    await env.provider.sendPrompt({ sessionId: b, prompt: '补充熔断降级约束' });
    await db;

    // 1. Short sources -> automatic direct strategy + Git diff included
    const prepDirect = await env.service.dispatch('POST', '/merge/prepare', {
      project: repoDir, versions: ['v1'], sources: [{ sessionId: a }, { sessionId: b }], includeGit: true,
    });
    assert.equal(prepDirect.merge.strategy, 'direct');
    assert.equal(prepDirect.merge.gitSummary.isGit, true);
    assert.equal(prepDirect.merge.gitSummary.totalFiles, 1);
    assert.ok(prepDirect.handoffMarkdown.includes('index.js'));
    assert.ok(prepDirect.handoffMarkdown.includes('Redis 缓存方案'));

    // 2. User edits handoff & opts to persist to workspace .dev-epoch/handoffs/
    const customHandoff = `${prepDirect.handoffMarkdown}\n## 额外人工约束\n- 严格保持零停机切换\n`;
    const mergedDone = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId !== a && e.sessionId !== b);
    const mergedRes = await env.service.dispatch('POST', '/session/merge', {
      mergeId: prepDirect.merge.id,
      name: '直接开工合并会话',
      goal: '立刻落地最终整合代码',
      handoff: customHandoff,
      saveToWorkspace: true,
    });
    await mergedDone;

    // Verify ACP received the handoff.md as a native resource block & zero unnecessary MCP attached
    const childConv = await env.provider.conversation(mergedRes.childId);
    assert.ok(childConv.messages[1].text.includes('1 份文件上下文'), `Expected resource block delivery, got: ${childConv.messages[1].text}`);
    const savedMerge = env.storage.read().merges[prepDirect.merge.id];
    assert.ok(savedMerge.workspaceHandoffPath && existsSync(savedMerge.workspaceHandoffPath));
    assert.ok(readFileSync(savedMerge.workspaceHandoffPath, 'utf8').includes('严格保持零停机切换'));
    const childRec = env.provider.sessions.get(mergedRes.childId.split(':').at(-1));
    assert.equal(childRec.attachMergeMcp, false);

    // 3. Strategy override to 'distilled' (or long content) -> produces distilled card + attaches on-demand MCP
    const prepDistilled = await env.service.dispatch('POST', '/merge/prepare', {
      project: repoDir, versions: ['v1'], sources: [{ sessionId: a }, { sessionId: b }], strategyOverride: 'distilled',
    });
    assert.equal(prepDistilled.merge.strategy, 'distilled');
    assert.ok(prepDistilled.handoffMarkdown.includes('epoch_read'));
    const distilledDone = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId !== a && e.sessionId !== b && e.sessionId !== mergedRes.childId);
    const distilledRes = await env.service.dispatch('POST', '/session/merge', {
      mergeId: prepDistilled.merge.id,
      name: '蒸馏合并会话',
      goal: '执行整合校验',
    });
    await distilledDone;
    const distilledRec = env.provider.sessions.get(distilledRes.childId.split(':').at(-1));
    assert.equal(distilledRec.attachMergeMcp, true);
  } finally {
    env.cleanup();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('POST /session/create supports initial image, workspace file, and inline local text file without bloating store.json', async () => {
  const env = makeEnv();
  const wsDir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-create-att-'));
  try {
    writeFileSync(join(wsDir, 'main.mjs'), 'export const ok = true;\n', 'utf8');
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const done = waitForEvent(env.provider, e => e.type === 'chat.turn_end');
    const created = await env.service.dispatch('POST', '/session/create', {
      project: wsDir,
      name: '带附件首条消息',
      prompt: '请结合图片和两份文件检查',
      attachments: [
        { kind: 'image', name: 'ui.png', mimeType: 'image/png', data: tinyPng },
        { kind: 'file', path: 'main.mjs', name: 'main.mjs' },
        { kind: 'resource', name: 'notes.txt', mimeType: 'text/plain', text: '本地上传的说明文档' },
      ],
    });
    assert.equal(created.ok, true);
    await done;

    const conv = await env.provider.conversation(created.childId);
    assert.equal(conv.messages[0].attachments.length, 3);
    assert.ok(conv.messages[1].text.includes('已接收 1 张图片、2 份文件上下文'));
    // Ensure raw base64 data was NOT persisted to store.json operations
    const rawStore = readFileSync(env.storage.file, 'utf8');
    assert.ok(!rawStore.includes('iVBORw0KGgo'), 'Base64 image data should never be written into store.json');
  } finally {
    env.cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('AI Question Dialog works via both ACP elicitation/create and MCP ask_user_question bridge', async () => {
  const env = makeEnv();
  try {
    const cwd = process.cwd();
    const sessionId = await env.provider.create({ cwd, title: 'AI 提问验证' });

    // 1. Standard ACP elicitation/create roundtrip
    const qEvPromise = waitForEvent(env.provider, e => e.type === 'chat.question_request');
    const donePromise = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === sessionId);
    await env.provider.sendPrompt({ sessionId, prompt: '帮我确认方案 QUESTION_TEST' });

    const qEv = await qEvPromise;
    assert.equal(qEv.question.source, 'acp_elicitation');
    assert.equal(qEv.question.questions.length, 2);
    assert.equal((await env.provider.statuses([sessionId])).statuses[sessionId].state, 'waiting_input');

    await env.service.dispatch('POST', '/chat/answer', {
      requestId: qEv.question.requestId,
      answers: {
        arch: { value: 'swimlane' },
        extras: { selected: ['Git 代码快照'], custom: '支持导出 MD' },
      },
    });
    await donePromise;
    const conv = await env.provider.conversation(sessionId);
    assert.ok(conv.messages[1].text.includes('arch=swimlane'));
    assert.ok(conv.messages[1].text.includes('Git 代码快照'));
    assert.ok(conv.messages[1].text.includes('支持导出 MD'));

    // 2. Interactive MCP ask_user_question bridge long-poll roundtrip
    const mcpQEvPromise = waitForEvent(env.provider, e => e.type === 'chat.question_request');
    const longPollPromise = env.service.dispatch('POST', '/internal/ask-question', {
      sessionId,
      title: '请选择数据库驱动',
      questions: [{
        id: 'db',
        question: '生产环境优先使用哪种数据库？',
        options: ['(Recommended) PostgreSQL', 'SQLite WAL'],
      }],
    });
    const mcpEv = await mcpQEvPromise;
    assert.equal(mcpEv.question.source, 'mcp');
    await env.service.dispatch('POST', '/chat/answer', {
      requestId: mcpEv.question.requestId,
      answers: { db: { value: '(Recommended) PostgreSQL' } },
    });
    const bridgeResult = await longPollPromise;
    assert.equal(bridgeResult.status, 'answered');
    assert.equal(bridgeResult.answers.db, '(Recommended) PostgreSQL');
    assert.ok(bridgeResult.summary.includes('PostgreSQL'));
  } finally {
    env.cleanup();
  }
});

test('Markdown exporter formats clean vs full transcripts and sanitizes filenames', () => {
  assert.equal(sanitizeExportFilename('API / 重构: v2?'), 'API 重构 v2.md');
  assert.equal(sanitizeExportFilename('   '), 'conversation.md');

  const conv = {
    id: 'sess-exp-1',
    title: '架构评审记录',
    cwd: 'D:\\VibeProject\\GUI',
    messages: [
      {
        turnId: 't1',
        role: 'user',
        text: '分析连接池超时原因',
        time: '2026-12-15T10:00:00.000Z',
        attachments: [
          { kind: 'file', path: 'src/db.mjs', name: 'db.mjs' },
          { kind: 'image', name: 'trace.png' },
        ],
      },
      {
        turnId: 't1',
        role: 'assistant',
        thinking: '先检查 maxConnections 配置和空闲回收。',
        toolCalls: [{ name: 'read_file', title: 'Read src/db.mjs', status: 'completed' }],
        text: '核心原因是连接未归还，建议开启 `idleTimeoutMillis`。',
        time: '2026-12-15T10:00:05.000Z',
      },
    ],
  };

  const cleanMd = formatConversationMarkdown(conv, { binding: { versions: ['v0.2'], labels: ['核心'] }, includeThinking: false });
  assert.ok(cleanMd.includes('# 架构评审记录'));
  assert.ok(cleanMd.includes('**关联迭代**：v0.2'));
  assert.ok(cleanMd.includes('## 第 1 轮'));
  assert.ok(cleanMd.includes('分析连接池超时原因'));
  assert.ok(cleanMd.includes('`db.mjs`'));
  assert.ok(cleanMd.includes('`trace.png`'));
  assert.ok(cleanMd.includes('idleTimeoutMillis'));
  assert.ok(!cleanMd.includes('先检查 maxConnections'));
  assert.ok(!cleanMd.includes('Read src/db.mjs'));

  const fullMd = formatConversationMarkdown(conv, { binding: { versions: ['v0.2'] }, includeThinking: true });
  assert.ok(fullMd.includes('<summary>思考与工具过程（1 次工具调用）</summary>'));
  assert.ok(fullMd.includes('先检查 maxConnections 配置和空闲回收。'));
  assert.ok(fullMd.includes('Read src/db.mjs'));
});

test('POST /session/fork with goal auto-runs edited prompt on both native fork and soft-snapshot fork', async () => {
  const env = makeEnv();
  try {
    const cwd = join(env.dir, 'proj-edit-rerun');
    mkdirSync(cwd, { recursive: true });
    await env.service.dispatch('POST', '/version', { project: cwd, id: 'v0.1' });
    const created = await env.service.dispatch('POST', '/session/create', {
      project: cwd,
      versions: ['v0.1'],
      name: '编辑重问源会话',
      prompt: '第一轮原始问题',
    });
    const waitIdle = async (sid, pred = () => true) => {
      for (let i = 0; i < 60; i += 1) {
        const snap = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(sid)}`);
        if (snap.state === 'idle' && pred(snap)) return snap;
        await new Promise(r => setTimeout(r, 35));
      }
      return env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(sid)}`);
    };

    const after1 = await waitIdle(created.childId, s => s.messages.some(m => m.role === 'assistant'));
    assert.ok(after1.messages.some(m => m.role === 'assistant'));

    // Send Turn 2 so Turn 1 becomes an earlier turn and Turn 2 is the latest turn
    await env.service.dispatch('POST', '/chat/send', { sessionId: created.childId, prompt: '第二轮原始问题' });
    const full = await waitIdle(created.childId, s => new Set(s.messages.map(m => m.turnId)).size >= 2);
    const turnIds = [...new Set(full.messages.map(m => m.turnId))];
    assert.ok(turnIds.length >= 2, `Expected >=2 turns, got ${turnIds.length}`);

    // 1. Soft-snapshot fork from Turn 1 (editing Turn 2) with goal
    const softFork = await env.service.dispatch('POST', '/session/fork', {
      parentId: created.childId,
      turnId: turnIds[0],
      project: cwd,
      versions: ['v0.1'],
      name: '编辑第2轮分支',
      goal: '修改后的第二轮问题',
    });
    assert.ok(softFork.childId);
    const softConv = await waitIdle(softFork.childId, s => s.messages.some(m => m.role === 'assistant'));
    assert.ok(softConv.messages.some(m => m.role === 'user' && m.text.includes('修改后的第二轮问题')));

    // 2. Native fork from latest turn (Turn 2) with goal
    const nativeFork = await env.service.dispatch('POST', '/session/fork', {
      parentId: created.childId,
      turnId: turnIds[turnIds.length - 1],
      project: cwd,
      versions: ['v0.1'],
      name: '最新轮分叉重问',
      goal: '基于第2轮继续的新追问',
    });
    assert.ok(nativeFork.childId);
    const nativeConv = await waitIdle(nativeFork.childId, s => s.messages.some(m => m.role === 'user' && m.text.includes('基于第2轮继续的新追问')));
    assert.ok(nativeConv.messages.some(m => m.role === 'user' && m.text.includes('基于第2轮继续的新追问')));
    assert.ok(nativeConv.messages.some(m => m.role === 'assistant'));
  } finally {
    env.cleanup();
  }
});

test('Rules & Prompts Library syncs native .agents/rules/dev-epoch-*.md with .git/info/exclude zero-git-pollution and session overrides', async () => {
  const env = makeEnv();
  try {
    const cwd = join(env.dir, 'proj-rules-sync');
    mkdirSync(cwd, { recursive: true });
    execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd, stdio: 'ignore' });
    writeFileSync(join(cwd, 'README.md'), '# Demo\n', 'utf8');
    // Pre-create a user-authored rule file that MUST never be touched
    const rulesDir = join(cwd, '.agents', 'rules');
    mkdirSync(rulesDir, { recursive: true });
    const userRuleFile = join(rulesDir, 'custom-user-rule.md');
    writeFileSync(userRuleFile, '# Keep Me\n', 'utf8');
    execFileSync('git', ['add', 'README.md', '.agents/rules/custom-user-rule.md'], { cwd, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd, stdio: 'ignore' });

    // 1. Import built-in presets (and verify idempotent duplicate skip)
    const presetRes = await env.service.dispatch('POST', '/rules/presets', {});
    assert.equal(presetRes.added.length, 5);
    const presetRes2 = await env.service.dispatch('POST', '/rules/presets', {});
    assert.equal(presetRes2.added.length, 0);
    assert.equal(presetRes2.skipped.length, 5);

    // 2. Create a custom always-on rule & attach it + glob preset rule to project in default local mode
    const customRule = await env.service.dispatch('POST', '/rule', {
      title: '禁止使用 var',
      kind: 'rule',
      trigger: 'always',
      description: '强制使用 const / let',
      content: '在所有 JS/TS 代码中禁止使用 `var`，必须使用 `const` 或 `let`。',
      tags: ['JS', '规范'],
    });
    assert.equal(customRule.ok, true);
    const globPreset = presetRes.added.find(r => r.trigger === 'glob');
    assert.ok(globPreset);

    const bindRes = await env.service.dispatch('POST', '/rules/project', {
      project: cwd,
      ruleIds: [customRule.rule.id, globPreset.id],
      syncMode: 'local',
    });
    assert.equal(bindRes.sync.synced, true);
    assert.equal(bindRes.sync.writtenFiles.length, 2);
    assert.equal(bindRes.sync.gitExcluded, true);

    // Verify native frontmatter content & user rule file preservation
    const f1 = readFileSync(join(rulesDir, bindRes.sync.writtenFiles[0]), 'utf8');
    const f2 = readFileSync(join(rulesDir, bindRes.sync.writtenFiles[1]), 'utf8');
    assert.ok(f1.includes('trigger: always_on'));
    assert.ok(f1.includes('禁止使用 `var`'));
    assert.ok(f2.includes('trigger: glob'));
    assert.ok(f2.includes('globs:'));
    assert.equal(readFileSync(userRuleFile, 'utf8'), '# Keep Me\n');

    // Verify ZERO git status pollution in local mode!
    const statusLocal = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim();
    assert.equal(statusLocal, '', `Expected clean git status in local mode, got: ${statusLocal}`);

    // 3. Switch to shared mode -> .git/info/exclude block removed, git now sees managed rule files
    const sharedRes = await env.service.dispatch('POST', '/rules/project', {
      project: cwd,
      ruleIds: [customRule.rule.id, globPreset.id],
      syncMode: 'shared',
    });
    assert.equal(sharedRes.sync.gitExcluded, false);
    const statusShared = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' });
    assert.ok(statusShared.includes('dev-epoch-'), `Expected managed rules visible in shared mode, got: ${statusShared}`);

    // 4. Create new session in project -> records appliedRules and exposes activeRules on /conversation
    const created = await env.service.dispatch('POST', '/session/create', {
      project: cwd,
      name: '带规则新对话',
      prompt: '帮我写个工具函数',
    });
    const conv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(created.childId)}`);
    assert.equal(conv.activeRules.rules.length, 2);
    assert.equal(env.storage.read().sessions[created.childId].appliedRules.length, 2);

    // 5. Delete custom rule -> automatically removes stale dev-epoch-*.md file without touching user rule
    await env.service.dispatch('POST', '/rule/delete', { id: customRule.rule.id });
    assert.equal(existsSync(join(rulesDir, bindRes.sync.writtenFiles[0])), false);
    assert.equal(existsSync(userRuleFile), true);
  } finally {
    env.cleanup();
  }
});

test('normalizeCwd decodes percent-encoded Chinese Windows paths and file URIs safely', () => {
  assert.equal(normalizeCwd('D:\\VibeProject\\GUI\\%E6%97%A5%E5%B8%B8'), 'D:\\VibeProject\\GUI\\日常');
  assert.equal(normalizeCwd('/D:/VibeProject/GUI/%E8%BF%9C%E7%A8%8B%E6%A1%8C%E9%9D%A2'), 'D:\\VibeProject\\GUI\\远程桌面');
  assert.equal(normalizeCwd('file:///D:/VibeProject/GUI/%E6%97%A5%E5%B8%B8'), 'D:\\VibeProject\\GUI\\日常');
  assert.equal(normalizeCwd('D:\\Projects\\100%done'), 'D:\\Projects\\100%done');
});

test('Token usage normalization, multi-model aggregation, and Antigravity turn-usage persistence across transcript reload', async () => {
  // 1. Cross-engine usage normalization (including Antigravity uncached input + cachedRead -> unified total input)
  const agyU = normalizeUsage({ inputTokens: 146966, outputTokens: 20600, cachedReadTokens: 993581, thoughtTokens: 11695, totalTokens: 1161147 });
  const cdxU = normalizeUsage({ input_tokens: 15484, cached_input_tokens: 11136, output_tokens: 5, reasoning_output_tokens: 2 });
  const oaiU = normalizeUsage({ prompt_tokens: 600, completion_tokens: 120, total_tokens: 720, prompt_cache_hit_tokens: 200, completion_tokens_details: { reasoning_tokens: 40 } });
  assert.deepEqual(agyU, { inputTokens: 1140547, outputTokens: 20600, cachedReadTokens: 993581, thoughtTokens: 11695, totalTokens: 1161147 });
  assert.deepEqual(cdxU, { inputTokens: 15484, outputTokens: 5, cachedReadTokens: 11136, thoughtTokens: 2, totalTokens: 15489 });
  assert.deepEqual(oaiU, { inputTokens: 600, outputTokens: 120, cachedReadTokens: 200, thoughtTokens: 40, totalTokens: 720 });
  assert.equal(addUsage(agyU, cdxU).totalTokens, 1161147 + 15489);

  // 2. Per-turn and conversation aggregation across Hub + multiple specialists
  const turnAgg = aggregateTurnTokens({
    hubUsage: agyU,
    hubEngine: 'agy',
    hubModel: 'gemini-4-neon',
    delegations: [
      { agentName: 'DBA', engine: 'openai', model: 'deepseek-v4-pro', status: 'completed', usage: oaiU },
      { agentName: '编码', engine: 'codex', model: 'gpt-6.3-astra', status: 'completed', usage: cdxU },
    ],
  });
  assert.equal(turnAgg.hasAny, true);
  assert.equal(turnAgg.entries.length, 3);
  assert.equal(turnAgg.total.totalTokens, 1161147 + 720 + 15489);

  const convAgg = aggregateConversationTokens({
    conv: { id: 'agy:local:s1', provider: 'agy', models: { currentModelId: 'gemini-4-neon' } },
    messages: [{ role: 'assistant', usage: agyU, model: 'gemini-4-neon' }],
    delegations: [{ agentName: '编码', engine: 'codex', model: 'gpt-6.3-astra', usage: cdxU }],
  });
  assert.equal(convAgg.total.totalTokens, 1161147 + 15489);
  assert.equal(convAgg.hubTurnCount, 1);
  assert.equal(convAgg.delegationCount, 1);

  // 3. Antigravity runtime persists turn-usage.json and rehydrates usage when loading from transcript.jsonl after restart
  const dir = mkdtempSync(join(tmpdir(), 'dev-epoch-usage-persist-'));
  const brainRoot = join(dir, 'brain');
  let rt1;
  let rt2;
  try {
    rt1 = new AgyAcpRuntime({ command: process.execPath, args: [mockScript], storageDir: dir, brainRoot });
    const sessionId = await rt1.create({ cwd: process.cwd(), title: 'Token 持久化验证' });
    const done = waitForEvent(rt1, e => e.type === 'chat.turn_end' && e.sessionId === sessionId);
    await rt1.sendPrompt({ sessionId, prompt: '验证 token 落盘' });
    const doneEv = await done;
    assert.equal(doneEv.usage?.totalTokens, 1420);
    assert.equal(doneEv.model, 'gemini-4-neon');
    assert.equal(existsSync(join(dir, 'turn-usage.json')), true);

    // Write matching transcript.jsonl and spin up a fresh runtime instance (simulating app restart)
    const nativeId = sessionId.split(':').pop();
    const logsDir = join(brainRoot, nativeId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'transcript.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: '验证 token 落盘', created_at: new Date().toISOString() }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: '已完成', created_at: new Date().toISOString() }),
    ].join('\n'), 'utf8');
    rt1.close();

    rt2 = new AgyAcpRuntime({ command: process.execPath, args: [mockScript], storageDir: dir, brainRoot });
    const reloaded = await rt2.conversation(sessionId);
    const asst = reloaded.messages.find(m => m.role === 'assistant');
    assert.equal(asst?.usage?.totalTokens, 1420);
    assert.equal(asst?.usage?.thoughtTokens, 64);
    assert.equal(asst?.model, 'gemini-4-neon');
  } finally {
    rt1?.close();
    rt2?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Full-repo searchWorkspaceText searches beyond 80 files and AgyAcpRuntime supports mid-turn queue & interrupt steering', async () => {
  // 1. Full-repo search beyond 80 files
  const repoDir = mkdtempSync(join(tmpdir(), 'dev-epoch-search-repo-'));
  try {
    for (let i = 0; i < 105; i += 1) {
      const fname = join(repoDir, `Service_${String(i).padStart(3, '0')}.java`);
      writeFileSync(fname, i === 98 ? 'public class UserStatisticsTarget { String needle = "MULTI_STORE_NEEDLE_98"; }\n' : `public class Dummy${i} {}\n`, 'utf8');
    }
    const found = await searchWorkspaceText(repoDir, 'MULTI_STORE_NEEDLE_98');
    assert.ok(found.includes('Service_098.java'), `Expected full-repo search to find file #98, got: ${found}`);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }

  // 2. Mid-turn steering: queue while SLOW_TURN is running -> auto-dispatches on completion; plus interrupt mode
  const env = makeEnv();
  try {
    const sid = await env.provider.create({ cwd: process.cwd(), title: '插话验证' });
    const firstEnd = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === sid);
    await env.provider.sendPrompt({ sessionId: sid, prompt: 'SLOW_TURN 第一轮长任务' });
    const qRes = await env.provider.sendPrompt({ sessionId: sid, prompt: '排队插话：请补充单测', steerMode: 'queue' });
    assert.equal(qRes.queued, true);
    assert.equal(qRes.queuedPrompts.length, 1);

    await firstEnd;
    // Wait for queued prompt to auto-dispatch and finish
    const secondEnd = waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === sid);
    await secondEnd;
    const conv = await env.provider.conversation(sid);
    assert.ok(conv.messages.some(m => m.role === 'user' && m.text.includes('排队插话：请补充单测')));
    assert.ok(conv.messages.some(m => m.role === 'assistant' && m.text.includes('排队插话：请补充单测')));

    // Interrupt steering cancels SLOW_TURN and immediately sends the new prompt
    await env.provider.sendPrompt({ sessionId: sid, prompt: 'SLOW_TURN 跑偏方向' });
    const intRes = await env.provider.sendPrompt({ sessionId: sid, prompt: '立即打断改发的新需求', steerMode: 'interrupt' });
    assert.equal(intRes.ok, true);
    assert.ok(intRes.turnId);
    await waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === sid && e.turnId === intRes.turnId);
    const conv2 = await env.provider.conversation(sid);
    assert.ok(conv2.messages.some(m => m.role === 'assistant' && m.text.includes('立即打断改发的新需求')));

    // 3. Quota API & graph telemetry (model + contextWindow -> contextMetrics)
    const quota = await env.service.dispatch('GET', '/quota?engine=agy');
    assert.equal(quota.ok, true);
    assert.ok(Array.isArray(quota.groups) && quota.groups.length >= 2);
    assert.ok(quota.groups[0].buckets.some(b => b.window === '5h' && b.remainingPct >= 0));

    const st = await env.service.state();
    const row = st.sessions.find(s => s.id === sid);
    assert.equal(row?.model, 'gemini-4-neon');
    assert.ok(row?.contextWindow?.used > 0 && row?.contextWindow?.size > 0);
    const swim = buildSwimlaneGraph(st);
    const node = swim.allNodes.get(sid);
    assert.equal(node?.model, 'gemini-4-neon');
    assert.equal(node?.contextMetrics?.hasUsed, true);
    assert.ok(node?.contextMetrics?.pct > 0);
  } finally {
    env.cleanup();
  }
});

test('POST /session/fork persists custom fork name (canvas & chat) and POST /session/delete removes session with tombstone', async () => {
  const env = makeEnv();
  const cwd = process.cwd();
  try {
    await env.provider.connect();
    const created = await env.service.dispatch('POST', '/session/create', {
      project: cwd,
      name: '主线架构讨论',
      prompt: '第一轮架构分析',
    });
    const parentId = created.childId;
    await waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === parentId);

    // 1. Canvas-style fork (no turnId) with user-specified custom name
    const forkEventPromise = waitForEvent(env.service.provider, e => e.type === 'catalog.updated' && e.reason === 'fork');
    const forked = await env.service.dispatch('POST', '/session/fork', {
      parentId,
      project: cwd,
      versions: [],
      name: '画布自定义分叉名称',
    });
    assert.equal(forked.ok, true);
    assert.ok(forked.childId && forked.childId !== parentId);
    const forkEvent = await forkEventPromise;
    assert.equal(forkEvent.sessionId, forked.childId);

    const stAfterFork = await env.service.state({ fresh: false });
    const childRow = stAfterFork.sessions.find(s => s.id === forked.childId);
    assert.equal(childRow?.title, '画布自定义分叉名称');
    assert.equal(stAfterFork.store.sessionPrefs?.[forked.childId]?.title, '画布自定义分叉名称');
    assert.equal(stAfterFork.store.sessions?.[forked.childId]?.forkFrom?.sessionId, parentId);

    // Unpinning must preserve persisted custom title
    await env.service.dispatch('POST', '/session/pref', { sessionId: forked.childId, pinned: true });
    await env.service.dispatch('POST', '/session/pref', { sessionId: forked.childId, pinned: false });
    const stAfterUnpin = await env.service.state();
    assert.equal(stAfterUnpin.store.sessionPrefs?.[forked.childId]?.title, '画布自定义分叉名称');

    // 2. Delete the forked session and verify tombstone prevents it from reappearing on fresh state reload
    const delEventPromise = waitForEvent(env.service.provider, e => e.type === 'catalog.updated' && e.reason === 'delete');
    const delRes = await env.service.dispatch('POST', '/session/delete', { sessionId: forked.childId });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deletedId, forked.childId);
    const delEvent = await delEventPromise;
    assert.equal(delEvent.sessionId, forked.childId);

    const stAfterDelete = await env.service.state({ fresh: true });
    assert.equal(stAfterDelete.sessions.some(s => s.id === forked.childId), false);
    assert.equal(stAfterDelete.store.sessions?.[forked.childId], undefined);
    assert.equal(stAfterDelete.store.sessionPrefs?.[forked.childId]?.deleted, true);
    // Parent session stays intact
    assert.equal(stAfterDelete.sessions.some(s => s.id === parentId), true);
  } finally {
    env.cleanup();
  }
});

test('Per-session model, reasoning effort, and mode persist across switches, pref updates, and restarts without cross-session pollution', async () => {
  const { applyConfigOptionPatch, applyConfigPrefsOverlay } = await import('../src/shared/session-config.mjs');
  const {
    getComposerDraft,
    setComposerDraft,
    clearComposerDraft,
    setPendingConfigOverride,
    clearPendingConfigOverride,
    applyPendingConfigToConv,
  } = await import('../src/web/composer-drafts.mjs');

  // 1. Pure config overlay immutability & empty-string reset (OpenAI reasoning_effort)
  const baseMeta = {
    models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1' }, { modelId: 'm2' }] },
    modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
    configOptions: [
      { id: 'model', name: '模型', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
      { id: 'reasoning_effort', name: '思考强度', type: 'select', currentValue: 'high', options: [{ value: '', name: '默认' }, { value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      { id: 'mode', name: '模式', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
    ],
  };
  const patched = applyConfigPrefsOverlay(baseMeta, { model: 'm2', reasoning_effort: '', mode: 'plan' });
  assert.equal(baseMeta.models.currentModelId, 'm1');
  assert.equal(baseMeta.configOptions[1].currentValue, 'high');
  assert.equal(patched.models.currentModelId, 'm2');
  assert.equal(patched.modes.currentModeId, 'plan');
  assert.equal(patched.configOptions.find(o => o.id === 'model').currentValue, 'm2');
  assert.equal(patched.configOptions.find(o => o.id === 'reasoning_effort').currentValue, '');
  assert.equal(patched.configOptions.find(o => o.id === 'mode').currentValue, 'plan');
  // Unknown stale option value should be ignored instead of breaking select state
  const ignored = applyConfigOptionPatch(baseMeta, 'model', 'nonexistent-model');
  assert.equal(ignored.models.currentModelId, 'm1');

  // 2. Composer drafts & pending optimistic config overrides
  const draftA = 'agy:local:draft-a';
  const draftB = 'agy:local:draft-b';
  setComposerDraft(draftA, {
    text: '中途切走前输入的草稿',
    attachments: [
      { id: 'file-a', kind: 'file', path: 'src/a.mjs', name: 'a.mjs' },
      { id: 'img-a', kind: 'image', name: 'shot.png', mimeType: 'image/png', data: 'abc', previewUrl: 'data:image/png;base64,abc' },
    ],
  });
  setComposerDraft(draftB, { text: '另一段草稿' });
  assert.equal(getComposerDraft(draftA).text, '中途切走前输入的草稿');
  assert.equal(getComposerDraft(draftA).attachments.length, 2);
  assert.equal(getComposerDraft(draftB).text, '另一段草稿');
  clearComposerDraft(draftA);
  assert.equal(getComposerDraft(draftA).text, '');
  assert.equal(getComposerDraft(draftA).attachments.length, 0);
  assert.equal(getComposerDraft(draftB).text, '另一段草稿');
  clearComposerDraft(draftB);

  setPendingConfigOverride(draftA, 'model', 'm2');
  // Older completion must not clear a newer selection
  clearPendingConfigOverride(draftA, 'model', 'm1');
  assert.equal(applyPendingConfigToConv(draftA, baseMeta).configOptions.find(o => o.id === 'model').currentValue, 'm2');
  clearPendingConfigOverride(draftA, 'model', 'm2');
  assert.equal(applyPendingConfigToConv(draftA, baseMeta).configOptions.find(o => o.id === 'model').currentValue, 'm1');

  // 3. End-to-end persistence across conversation switches, session/pref updates, and runtime restart
  const env = makeEnv();
  try {
    const aRes = await env.service.dispatch('POST', '/session/create', { project: env.dir, name: '会话 A' });
    const bRes = await env.service.dispatch('POST', '/session/create', { project: env.dir, name: '会话 B' });
    const sidA = aRes.childId;
    const sidB = bRes.childId;

    await env.service.dispatch('POST', '/chat/model', { sessionId: sidA, configId: 'model', value: 'claude-sonnet-5-5' });
    await env.service.dispatch('POST', '/chat/model', { sessionId: sidA, configId: 'thought_level', value: 'low' });
    await env.service.dispatch('POST', '/chat/model', { sessionId: sidA, configId: 'mode', value: 'plan' });

    // Switching to session B must NOT inherit session A's selections
    const convB = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(sidB)}`);
    assert.equal(convB.configOptions.find(o => o.id === 'model').currentValue, 'gemini-4-neon');
    assert.equal(convB.configOptions.find(o => o.id === 'thought_level').currentValue, 'high');
    assert.equal(convB.configOptions.find(o => o.id === 'mode').currentValue, 'default');

    // Pin/unpin must NOT wipe saved session config prefs
    await env.service.dispatch('POST', '/session/pref', { sessionId: sidA, pinned: true });
    await env.service.dispatch('POST', '/session/pref', { sessionId: sidA, pinned: false });

    const convA1 = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(sidA)}`);
    assert.equal(convA1.configOptions.find(o => o.id === 'model').currentValue, 'claude-sonnet-5-5');
    assert.equal(convA1.configOptions.find(o => o.id === 'thought_level').currentValue, 'low');
    assert.equal(convA1.configOptions.find(o => o.id === 'mode').currentValue, 'plan');

    // Simulate full app restart with a fresh runtime & service reading the same store.json
    env.provider.close();
    const restartedProvider = new AgyAcpRuntime({
      command: process.execPath,
      args: [mockScript],
      storageDir: env.dir,
      scanLocalBrain: false,
    });
    const restartedService = new EpochService({ storage: new Store(env.dir), provider: restartedProvider });
    try {
      const convA2 = await restartedService.dispatch('GET', `/conversation?id=${encodeURIComponent(sidA)}`);
      assert.equal(convA2.configOptions.find(o => o.id === 'model').currentValue, 'claude-sonnet-5-5');
      assert.equal(convA2.configOptions.find(o => o.id === 'thought_level').currentValue, 'low');
      assert.equal(convA2.configOptions.find(o => o.id === 'mode').currentValue, 'plan');
    } finally {
      restartedProvider.close();
    }
  } finally {
    env.cleanup();
  }
});

test('Renamed session title survives restart, conversation load, session/list, and session_info_update', async () => {
  const env = makeEnv();
  try {
    const created = await env.service.dispatch('POST', '/session/create', { project: env.dir, name: '默认英文标题' });
    const sid = created.childId;
    const renameEvents = [];
    const onRenameEvt = evt => { if (evt.type === 'chat.meta' && evt.sessionId === sid) renameEvents.push(evt); };
    env.provider.on('event', onRenameEvt);
    await env.service.dispatch('POST', '/session/rename', { sessionId: sid, title: '用户自定义中文标题' });
    env.provider.off('event', onRenameEvt);
    assert.equal(renameEvents.some(e => e.title === '用户自定义中文标题' && e.titleExplicit === true), true);

    env.provider.close();
    const restartedProvider = new AgyAcpRuntime({
      command: process.execPath,
      args: [mockScript],
      storageDir: env.dir,
      scanLocalBrain: false,
    });
    const restartedService = new EpochService({ storage: new Store(env.dir), provider: restartedProvider });
    const metaEvents = [];
    restartedProvider.on('event', evt => { if (evt.type === 'chat.meta' && evt.sessionId === sid) metaEvents.push(evt); });
    try {
      const state1 = await restartedService.dispatch('GET', '/state');
      assert.equal(state1.sessions.find(s => s.id === sid)?.title, '用户自定义中文标题');

      const conv = await restartedService.dispatch('GET', `/conversation?id=${encodeURIComponent(sid)}`);
      assert.equal(conv.title, '用户自定义中文标题');

      // Simulate agy acp emitting old default title via session_info_update after click/load
      const nativeId = sid.split(':').pop();
      restartedProvider._handleNotification({
        method: 'session/update',
        params: {
          sessionId: nativeId,
          update: { sessionUpdate: 'session_info_update', title: 'Old Default Engine Title' },
        },
      });

      const listRes = await restartedProvider.list({ force: true, waitForConnect: true });
      assert.equal(listRes.sessions.find(s => s.id === sid)?.title, '用户自定义中文标题');
      assert.equal(restartedProvider.sessions.get(nativeId)?.title, '用户自定义中文标题');
      assert.equal(metaEvents.some(e => e.title === 'Old Default Engine Title'), false);
    } finally {
      restartedProvider.close();
    }
  } finally {
    env.cleanup();
  }
});

test('Pending approvals strip rpcId, attach to active session when sessionId is omitted, expose in GET /state, and clear on disconnect', async () => {
  const env = makeEnv();
  const events = [];
  env.provider.on('event', evt => events.push(evt));
  try {
    const created = await env.service.dispatch('POST', '/session/create', { project: env.dir, name: '审批测试会话' });
    const sid = created.childId;
    const nativeId = sid.split(':').pop();
    const rec = env.provider.sessions.get(nativeId);
    env.provider._setSessionState(rec, 'running');

    // Simulate request_permission without sessionId while rec is running
    env.provider._handleAgentRequest({
      id: 901,
      method: 'session/request_permission',
      params: {
        toolCall: { title: 'echo test', kind: 'execute', rawInput: { CommandLine: 'echo test' } },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });

    const reqEvt = events.find(e => e.type === 'chat.approval_request');
    assert.ok(reqEvt, 'chat.approval_request should be emitted');
    assert.equal(reqEvt.sessionId, sid);
    assert.equal(reqEvt.approval.sessionId, sid);
    assert.equal('rpcId' in reqEvt.approval, false, 'rpcId must be stripped from WS event');

    // GET /state must include pendingApprovals for UI reconciliation
    const st = await env.service.dispatch('GET', '/state');
    assert.equal(st.pendingApprovals.length, 1);
    assert.equal(st.pendingApprovals[0].sessionId, sid);

    // Simulate disconnect: stale approvals must be cleared and resolved events emitted
    env.provider._onDisconnect(new Error('模拟进程退出'));
    assert.equal(env.provider.pendingApprovalsFor().length, 0);
    const resolvedEvt = events.find(e => e.type === 'chat.approval_resolved' && e.requestId === reqEvt.approval.requestId);
    assert.ok(resolvedEvt, 'chat.approval_resolved should be emitted on disconnect');
    assert.equal(rec.state, 'error');

    const stAfter = await env.service.dispatch('GET', '/state');
    assert.equal(stAfter.pendingApprovals.length, 0);

    // Simulate respondApproval failing when disconnected: request must still be cleaned up
    env.provider._handleAgentRequest({
      id: 902,
      method: 'session/request_permission',
      params: {
        sessionId: nativeId,
        toolCall: { title: 'echo fail', kind: 'execute' },
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      },
    });
    const staleReq = env.provider.pendingApprovalsFor(sid)[0];
    assert.ok(staleReq);
    const savedChild = env.provider.child;
    env.provider.child = null;
    try {
      await assert.rejects(
        () => env.provider.respondApproval({ requestId: staleReq.requestId, optionId: 'allow_once' }),
        /连接已断开/,
      );
      assert.equal(env.provider.pendingApprovalsFor(sid).length, 0);
      assert.equal(rec.state, 'error');
    } finally {
      env.provider.child = savedChild;
    }
  } finally {
    env.cleanup();
  }
});

test('Native fork persists parent history snapshot, recovers after restart, prepends without duplication, and falls back for legacy forks', async () => {
  const env = makeEnv();
  const cwd = process.cwd();
  try {
    await env.provider.connect();
    const created = await env.service.dispatch('POST', '/session/create', {
      project: cwd,
      name: '限时优惠父对话',
      prompt: '先排查限时优惠活动的参与记录接口',
    });
    const parentId = created.childId;
    await waitForEvent(env.provider, e => e.type === 'chat.turn_end' && e.sessionId === parentId);

    const forked = await env.service.dispatch('POST', '/session/fork', {
      parentId,
      project: cwd,
      versions: [],
      name: '限时优惠活动记录优化',
    });
    const childId = forked.childId;
    assert.ok(childId);

    // 1. In-memory right after fork: parent message present, no duplication
    const convLive = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(childId)}`);
    assert.equal(convLive.forkFrom?.sessionId, parentId);
    assert.equal(convLive.forkFrom?.parentTitle, '限时优惠父对话');
    const liveUsers = convLive.messages.filter(m => m.role === 'user');
    assert.equal(liveUsers.length, 1);

    // 2. Simulate restart where child has NO local messages/transcript and session/load does not replay parent history
    env.provider.sessions.clear();
    const origEnsureAcpLoaded = env.provider._ensureAcpLoaded.bind(env.provider);
    env.provider._ensureAcpLoaded = async rec => { rec.loaded = true; };
    let convAfterRestart;
    try {
      convAfterRestart = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(childId)}`);
      assert.ok(convAfterRestart.messages.length >= 2, 'Expected inherited parent messages after restart');
      assert.equal(convAfterRestart.inheritedEventCount, convAfterRestart.messages.length);
      assert.ok(convAfterRestart.messages.every(m => m.inherited === true));
      assert.ok(convAfterRestart.messages.some(m => m.role === 'user' && m.text.includes('先排查限时优惠活动的参与记录接口')));
    } finally {
      env.provider._ensureAcpLoaded = origEnsureAcpLoaded;
    }

    // 3. Child has only a new post-fork turn -> prepend inherited prefix without losing the new turn
    const childNativeId = childId.split(':').pop();
    const childRec = env.provider._ensureSession(childNativeId, { cwd, title: '限时优惠活动记录优化', loaded: true });
    childRec.turns = [{ id: 'child-t1', status: 'completed', startedAt: new Date().toISOString() }];
    childRec.messages = [
      { seq: 1, itemId: 'child-u1', turnId: 'child-t1', turnStatus: 'completed', role: 'user', text: '增加查询记录功能', canFork: true },
      { seq: 2, itemId: 'child-a1', turnId: 'child-t1', turnStatus: 'completed', role: 'assistant', text: '已补充查询接口', canFork: true },
    ];
    const convMerged = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(childId)}`);
    assert.equal(convMerged.messages.filter(m => m.inherited).length, convAfterRestart.messages.length);
    assert.equal(convMerged.messages.filter(m => !m.inherited).length, 2);
    assert.equal(convMerged.messages.at(-1)?.text, '已补充查询接口');

    // 4. Delete snapshot file to simulate a legacy fork created before this fix -> falls back to parent conversation
    rmSync(env.service._forkSnapshotPath(childId), { force: true });
    env.provider.sessions.delete(childNativeId);
    // Seed parent back into memory since mock runtime doesn't persist brain transcripts on disk
    const parentNativeId = parentId.split(':').pop();
    const parentRec = env.provider._ensureSession(parentNativeId, { cwd, title: '限时优惠父对话', loaded: true });
    parentRec.turns = [{ id: 'p-t1', status: 'completed', startedAt: new Date(Date.now() - 60000).toISOString() }];
    parentRec.messages = [
      { seq: 1, itemId: 'p-u1', turnId: 'p-t1', turnStatus: 'completed', role: 'user', text: '历史父对话内容验证', canFork: true },
      { seq: 2, itemId: 'p-a1', turnId: 'p-t1', turnStatus: 'completed', role: 'assistant', text: '历史父回复验证', canFork: true },
    ];
    const origLoad2 = env.provider._ensureAcpLoaded.bind(env.provider);
    env.provider._ensureAcpLoaded = async rec => { rec.loaded = true; };
    try {
      const convLegacy = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(childId)}`);
      assert.ok(convLegacy.messages.some(m => m.inherited && m.text.includes('历史父对话内容验证')));
      assert.ok(convLegacy.messages.some(m => m.inherited && m.text.includes('历史父回复验证')));
    } finally {
      env.provider._ensureAcpLoaded = origLoad2;
    }
  } finally {
    env.cleanup();
  }
});
