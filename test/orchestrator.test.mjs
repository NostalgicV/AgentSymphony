import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/storage/store.mjs';
import { AgyAcpRuntime } from '../src/providers/agy-acp-runtime.mjs';
import { EpochService } from '../src/core/service.mjs';
import { buildSwimlaneGraph, SWIM_CARD_HEIGHT, SWIM_SAT_HEIGHT, SWIM_SAT_INDENT } from '../src/core/conversation-graph.mjs';
import { isSafeReadonlyAgyApproval } from '../src/core/orchestrator.mjs';
import { readCodexRolloutTelemetry } from '../src/providers/codex-worker-runner.mjs';

const mockAgyScript = fileURLToPath(new URL('./fixtures/mock-agy-acp.mjs', import.meta.url));
const mockCodexScript = fileURLToPath(new URL('./fixtures/mock-codex.mjs', import.meta.url));
const mockExtMcpScript = fileURLToPath(new URL('./fixtures/mock-ext-mcp.mjs', import.meta.url));

async function startMockOpenAiServer() {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }));
      return;
    }
    let raw = '';
    for await (const c of req) raw += c.toString('utf8');
    const body = JSON.parse(raw || '{}');
    requests.push(body);
    if (body.model === 'bad-model-xyz') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Model bad-model-xyz does not exist' } }));
      return;
    }
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
      return;
    }
    const sys = body.messages?.[0]?.content || '';
    const lastMsg = body.messages?.[body.messages.length - 1];
    const hasToolResults = body.messages?.some(m => m.role === 'tool');

    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    const sendDelta = delta => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    const sendUsage = (promptTokens, completionTokens, cachedTokens = 0, reasoningTokens = 0) => {
      if (body.stream_options?.include_usage) {
        res.write(`data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
            prompt_cache_hit_tokens: cachedTokens,
            completion_tokens_details: { reasoning_tokens: reasoningTokens },
          },
        })}\n\n`);
      }
    };

    // Case A: Specialist MCP Researcher
    if (!sys.includes('AI 编排器中枢') && (sys.includes('资料调研') || sys.includes('MCP_RESEARCHER_ROLE'))) {
      if (!hasToolResults) {
        const mcpTool = (body.tools || []).find(t => t.function?.name?.includes('lookup_doc'));
        sendDelta({ reasoning_content: '先调用白名单 MCP 查询文档。' });
        if (mcpTool) {
          sendDelta({
            tool_calls: [{
              index: 0,
              id: 'call_mcp_1',
              type: 'function',
              function: { name: mcpTool.function.name, arguments: JSON.stringify({ topic: 'worker-queue' }) },
            }],
          });
        } else {
          sendDelta({ content: '未挂载 MCP 工具' });
        }
        sendUsage(420, 80, 100, 30);
      } else {
        const toolText = lastMsg?.content || '';
        sendDelta({ content: JSON.stringify({ summary: `调研完成：${toolText}`, changedFiles: [], verification: '只读 MCP 检索', risks: [] }) });
        sendUsage(580, 120, 200, 0);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // Case B: Orchestrator Hub session
    if (sys.includes('AI 编排器中枢模式')) {
      const toolMsgs = body.messages.filter(m => m.role === 'tool');
      if (toolMsgs.length === 0) {
        sendDelta({ reasoning_content: '先查看可用专精角色清单。' });
        sendDelta({
          tool_calls: [{
            index: 0,
            id: 'call_list_1',
            type: 'function',
            function: { name: 'list_specialists', arguments: '{}' },
          }],
        });
        sendUsage(800, 60, 0, 25);
      } else if (toolMsgs.length === 1) {
        const specs = JSON.parse(toolMsgs[0].content || '[]');
        const researcher = specs.find(s => s.engine === 'openai');
        const coder = specs.find(s => s.engine === 'codex' && s.capability === 'write');
        sendDelta({ reasoning_content: '并行委派调研专精，同时派发 Codex 编码专精。' });
        const calls = [];
        if (researcher) {
          calls.push({
            index: calls.length,
            id: 'call_del_res',
            type: 'function',
            function: { name: 'delegate_task', arguments: JSON.stringify({ agentId: researcher.id, brief: '查询 worker-queue 架构文档' }) },
          });
        }
        if (coder) {
          calls.push({
            index: calls.length,
            id: 'call_del_codex',
            type: 'function',
            function: { name: 'delegate_task', arguments: JSON.stringify({ agentId: coder.id, brief: '实现 demo-feature.mjs' }) },
          });
        }
        sendDelta({ tool_calls: calls });
        sendUsage(1100, 140, 400, 45);
      } else {
        const summaries = toolMsgs.slice(1).map(m => m.content).join('\n');
        sendDelta({ content: `中枢验收汇总完成：\n${summaries}` });
        sendUsage(1600, 200, 700, 0);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    sendDelta({ content: '常规回复完成' });
    sendUsage(300, 50);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function makeOrchEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'dev-epoch-orch-test-'));
  const storage = new Store(dir);
  const agy = new AgyAcpRuntime({ command: process.execPath, args: [mockAgyScript], storageDir: dir });
  const service = new EpochService({
    storage,
    provider: agy,
    codexCommand: process.execPath,
    codexArgsPrefix: [mockCodexScript],
  });
  return {
    dir,
    storage,
    service,
    cleanup: () => {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Secrets isolation, OpenAI provider test, and External MCP whitelist enforcement', async () => {
  const env = makeOrchEnv();
  const mockApi = await startMockOpenAiServer();
  try {
    // 1. Save provider with API Key -> verify key NEVER lands in store.json
    const savedProv = await env.service.dispatch('POST', '/provider', {
      name: 'DeepSeek 测试',
      baseUrl: mockApi.baseUrl,
      apiKey: 'sk-super-secret-value-9876',
      defaultModel: 'deepseek-chat',
    });
    assert.equal(savedProv.provider.hasApiKey, true);
    assert.equal(savedProv.provider.apiKeyMasked, 'sk-****9876');

    const rawStoreText = readFileSync(env.storage.file, 'utf8');
    assert.ok(!rawStoreText.includes('sk-super-secret-value-9876'), 'API key must NOT be stored in store.json');

    const testRes = await env.service.dispatch('POST', '/provider/test', { id: savedProv.provider.id });
    assert.equal(testRes.ok, true);
    assert.ok(testRes.models.includes('deepseek-reasoner'));

    // 2. Import external Stdio MCP via standard mcpServers JSON & test tool discovery
    const imported = await env.service.dispatch('POST', '/mcp-servers/import', {
      json: JSON.stringify({
        mcpServers: {
          docs_mcp: {
            command: process.execPath,
            args: [mockExtMcpScript],
          },
        },
      }),
    });
    assert.equal(imported.added.length, 1);
    const mcpId = imported.added[0].id;
    const mcpTest = await env.service.dispatch('POST', '/mcp-server/test', { id: mcpId });
    assert.equal(mcpTest.ok, true);
    assert.equal(mcpTest.tools[0].name, 'lookup_doc');

    // 3. Enforce strict whitelist: calling a tool without server in allowedServerIds MUST be blocked
    const listed = await env.service.mcpPool.listToolsForAgent([mcpId], env.storage.read());
    const toolName = listed.toolDefs[0].function.name;
    const okOut = await env.service.mcpPool.callTool(toolName, { topic: 'auth' }, listed.routing, [mcpId]);
    assert.ok(okOut.includes('文档命中 [auth]'));
    await assert.rejects(
      () => env.service.mcpPool.callTool(toolName, { topic: 'auth' }, listed.routing, []),
      /安全拦截/
    );
  } finally {
    await mockApi.close();
    env.cleanup();
  }
});

test('End-to-end Hub (DeepSeek) -> MCP Research Specialist + Codex Write Specialist + Relationship Graph delegation edges', async () => {
  const env = makeOrchEnv();
  const mockApi = await startMockOpenAiServer();
  try {
    const cwd = join(env.dir, 'proj-orch-e2e');
    mkdirSync(cwd, { recursive: true });

    const prov = await env.service.dispatch('POST', '/provider', {
      name: 'DeepSeek 官方',
      baseUrl: mockApi.baseUrl,
      apiKey: 'sk-e2e-key-1234',
      defaultModel: 'deepseek-reasoner',
      models: ['deepseek-chat', 'deepseek-reasoner'],
    });
    const mcpRes = await env.service.dispatch('POST', '/mcp-server', {
      name: 'docs_mcp',
      transport: 'stdio',
      command: process.execPath,
      args: [mockExtMcpScript],
    });
    const mcpId = mcpRes.server.id;

    // Create 2 specialists: DeepSeek MCP Researcher (readonly) + Codex Coder (write)
    const researcher = await env.service.dispatch('POST', '/agent', {
      name: 'MCP 资料调研专精',
      engine: 'openai',
      providerId: prov.provider.id,
      model: 'deepseek-chat',
      capability: 'readonly',
      mcpServerIds: [mcpId],
      systemPrompt: 'MCP_RESEARCHER_ROLE',
    });
    const coder = await env.service.dispatch('POST', '/agent', {
      name: 'Codex 编码专精',
      engine: 'codex',
      capability: 'write',
      outputSchemaMode: 'structured',
      systemPrompt: '编写清晰代码并验证',
    });
    assert.ok(researcher.agent.id);
    assert.ok(coder.agent.id);

    // Create Hub session using DeepSeek with orchestrator enabled
    const hub = await env.service.dispatch('POST', '/session/create', {
      engine: 'openai',
      providerId: prov.provider.id,
      model: 'deepseek-reasoner',
      orchestratorEnabled: true,
      project: cwd,
      name: '编排中枢需求对话',
      prompt: '请调研 worker-queue 并实现 demo-feature',
    });
    assert.ok(hub.childId.startsWith('openai:local:'));

    // Poll until Hub session finishes both delegations & final summary
    let conv;
    for (let i = 0; i < 80; i += 1) {
      conv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(hub.childId)}`);
      if (conv.state === 'idle' && conv.messages.some(m => m.role === 'assistant' && m.text.includes('中枢验收汇总完成'))) {
        break;
      }
      await new Promise(r => setTimeout(r, 40));
    }

    assert.equal(conv.state, 'idle');
    const finalText = conv.messages.find(m => m.role === 'assistant')?.text || '';
    assert.ok(finalText.includes('文档命中 [worker-queue]'), `Expected MCP doc hit in hub summary, got: ${finalText}`);
    assert.ok(finalText.includes('src/demo-feature.mjs'), `Expected Codex changed file in hub summary, got: ${finalText}`);
    assert.equal(conv.delegations.length, 2);
    assert.ok(conv.delegations.every(d => d.status === 'completed'));
    assert.ok(conv.delegations.every(d => d.parentTurnId && d.childTurnId), 'Expected parentTurnId and childTurnId recorded on every delegation');

    // Verify exact multi-round token usage on Hub + OpenAI specialist + Codex specialist
    const hubAsst = conv.messages.find(m => m.role === 'assistant');
    assert.equal(hubAsst?.usage?.inputTokens, 800 + 1100 + 1600, 'Hub should sum input tokens across 3 tool rounds');
    assert.equal(hubAsst?.usage?.outputTokens, 60 + 140 + 200, 'Hub should sum output tokens across 3 tool rounds');
    assert.equal(hubAsst?.usage?.totalTokens, 3900);
    assert.equal(hubAsst?.usage?.cachedReadTokens, 1100);
    assert.equal(hubAsst?.usage?.thoughtTokens, 70);
    const resDel = conv.delegations.find(d => d.engine === 'openai');
    const cdxDel = conv.delegations.find(d => d.engine === 'codex');
    assert.equal(resDel?.usage?.totalTokens, 1200, 'OpenAI specialist should sum tokens across its 2 MCP rounds');
    assert.equal(cdxDel?.usage?.totalTokens, 8760, 'Codex specialist should record tokens from turn.completed');

    // Verify Relationship Graph automatically renders delegation edges from Hub -> Specialist children
    const fullState = await env.service.state();
    const swim = buildSwimlaneGraph(fullState);
    const delEdges = swim.swimlanes.flatMap(s => s.dagEdges).filter(e => e.kind === 'delegation');
    assert.equal(delEdges.length, 2, `Expected 2 delegation edges in swimlane graph, got ${delEdges.length}`);
    assert.ok(delEdges.some(e => e.label.includes('委派 ·')));
  } finally {
    await mockApi.close();
    env.cleanup();
  }
});

test('Orchestrator enforces P1 2-tier depth guard, cycle guard, and same-workspace write mutex serialization', async () => {
  const env = makeOrchEnv();
  try {
    const cwd = join(env.dir, 'proj-locks');
    mkdirSync(cwd, { recursive: true });
    const coder = await env.service.dispatch('POST', '/agent', {
      name: 'Codex 串行编码',
      engine: 'codex',
      capability: 'write',
      outputSchemaMode: 'structured',
    });

    // 1. Depth > 1 blocked in Phase 1 2-tier mode
    await assert.rejects(
      () => env.service.orchestrator.delegateTask({
        agentId: coder.agent.id,
        brief: '深度测试',
        depth: 2,
        cwdOverride: cwd,
      }),
      /2 层安全模式/
    );

    // 2. Cycle guard
    await assert.rejects(
      () => env.service.orchestrator.delegateTask({
        agentId: coder.agent.id,
        brief: '环路测试',
        depth: 1,
        ancestorAgentIds: [coder.agent.id],
        cwdOverride: cwd,
      }),
      /环路委派/
    );

    // 3. Same-workspace write mutex: fire 2 slow write tasks concurrently -> verify non-overlapping windows!
    const [r1, r2] = await Promise.all([
      env.service.orchestrator.delegateTask({ agentId: coder.agent.id, brief: 'SLOW_WRITE 任务 A', cwdOverride: cwd }),
      env.service.orchestrator.delegateTask({ agentId: coder.agent.id, brief: 'SLOW_WRITE 任务 B', cwdOverride: cwd }),
    ]);
    const parseWindow = summary => {
      const m = /\[(\d+)\.\.(\d+)\]/.exec(summary || '');
      return m ? [Number(m[1]), Number(m[2])] : null;
    };
    const w1 = parseWindow(r1.summary);
    const w2 = parseWindow(r2.summary);
    assert.ok(w1 && w2, `Expected execution timestamps in summaries: ${r1.summary} | ${r2.summary}`);
    assert.ok(w2[0] >= w1[1] - 5 || w1[0] >= w2[1] - 5, `Expected serialized non-overlapping write executions, got [${w1}] and [${w2}]`);
  } finally {
    env.cleanup();
  }
});

test('POST /mcp-servers/import-codex parses Codex config.toml with cwd, multiline args, Windows paths, and secrets isolation', async () => {
  const env = makeOrchEnv();
  try {
    const fakeToml = join(env.dir, 'codex-config.toml');
    writeFileSync(fakeToml, [
      '[plugins."dev-epoch-openai@local".mcp_servers.ignored_plugin_mcp]',
      'command = "node"',
      '',
      '[mcp_servers.openaiDeveloperDocs]',
      'url = "https://developers.openai.com/mcp"',
      '',
      '[mcp_servers.aliyun-dms-prod-readonly]',
      "command = 'C:\\Tools\\uvx.exe'",
      'cwd = \'D:\\Work\\dms\'',
      'args = [',
      '  "aliyun-dms-mcp",',
      '  "--readonly"',
      ']',
      '',
      '[mcp_servers.aliyun-dms-prod-readonly.env]',
      'ALIBABA_CLOUD_ACCESS_KEY_SECRET = "super-secret-dms-9988"',
    ].join('\n'), 'utf8');

    const res1 = await env.service.dispatch('POST', '/mcp-servers/import-codex', { sourcePath: fakeToml });
    assert.equal(res1.total, 2);
    assert.equal(res1.added.length, 2);
    const dms = res1.added.find(s => s.name === 'aliyun-dms-prod-readonly');
    const docs = res1.added.find(s => s.name === 'openaiDeveloperDocs');
    assert.ok(dms && docs);
    assert.equal(dms.command, 'C:\\Tools\\uvx.exe');
    assert.equal(dms.cwd, 'D:\\Work\\dms');
    assert.deepEqual(dms.args, ['aliyun-dms-mcp', '--readonly']);
    assert.equal(docs.transport, 'http');
    assert.equal(docs.url, 'https://developers.openai.com/mcp');
    assert.ok(dms.envKeys.includes('ALIBABA_CLOUD_ACCESS_KEY_SECRET'));
    assert.ok(!readFileSync(env.storage.file, 'utf8').includes('super-secret-dms-9988'));

    // Re-importing is idempotent (updates by name, zero duplicates)
    const res2 = await env.service.dispatch('POST', '/mcp-servers/import-codex', { sourcePath: fakeToml });
    assert.equal(res2.added.length, 0);
    assert.equal(res2.updated.length, 2);
  } finally {
    env.cleanup();
  }
});

test('POST /agent/test probes real model availability across OpenAI-compat, Codex CLI, and Antigravity', async () => {
  const env = makeOrchEnv();
  const mockApi = await startMockOpenAiServer();
  try {
    const prov = await env.service.dispatch('POST', '/provider', {
      name: 'DeepSeek 官方',
      baseUrl: mockApi.baseUrl,
      apiKey: 'sk-probe-1234',
      defaultModel: 'deepseek-chat',
      models: ['deepseek-chat', 'deepseek-reasoner'],
    });

    // 1. OpenAI-compat valid vs invalid model
    const oaiOk = await env.service.dispatch('POST', '/agent/test', {
      engine: 'openai',
      providerId: prov.provider.id,
      model: 'deepseek-chat',
    });
    assert.equal(oaiOk.ok, true);
    assert.equal(oaiOk.model, 'deepseek-chat');
    assert.ok(oaiOk.message.includes('可用'));

    const oaiBad = await env.service.dispatch('POST', '/agent/test', {
      engine: 'openai',
      providerId: prov.provider.id,
      model: 'bad-model-xyz',
    });
    assert.equal(oaiBad.ok, false);
    assert.ok(oaiBad.error.includes('404'));
    assert.ok(oaiBad.availableModels.includes('deepseek-reasoner'));

    // 2. Codex CLI valid vs invalid model
    const cdxOk = await env.service.dispatch('POST', '/agent/test', {
      engine: 'codex',
      model: '',
    });
    assert.equal(cdxOk.ok, true);
    assert.ok(cdxOk.message.includes('检测通过'));

    const cdxBad = await env.service.dispatch('POST', '/agent/test', {
      engine: 'codex',
      model: 'NONEXISTENT_MODEL',
    });
    assert.equal(cdxBad.ok, false);
    assert.ok(cdxBad.error.includes('model_not_found'));

    // 3. Antigravity valid default check
    const agyOk = await env.service.dispatch('POST', '/agent/test', {
      engine: 'agy',
      model: '',
    });
    assert.equal(agyOk.ok, true);
  } finally {
    await mockApi.close();
    env.cleanup();
  }
});

test('Session creation applies model & reasoningEffort for both Antigravity and OpenAI-compat runtimes', async () => {
  const env = makeOrchEnv();
  const mockApi = await startMockOpenAiServer();
  try {
    const cwd = join(env.dir, 'proj-model-effort');
    mkdirSync(cwd, { recursive: true });
    const prov = await env.service.dispatch('POST', '/provider', {
      name: 'DeepSeek 官方',
      baseUrl: mockApi.baseUrl,
      apiKey: 'sk-effort-test',
      defaultModel: 'deepseek-chat',
      models: ['deepseek-chat', 'deepseek-reasoner'],
    });

    // 1. Antigravity session with explicit model + reasoningEffort (thought_level)
    const agyCreated = await env.service.dispatch('POST', '/session/create', {
      engine: 'agy',
      project: cwd,
      name: 'AGY 模型与思考强度测试',
      model: 'gemini-4-carbon',
      reasoningEffort: 'xhigh',
    });
    const agyConv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(agyCreated.childId)}`);
    const agyModelOpt = (agyConv.configOptions || []).find(o => o.id === 'model');
    const agyThoughtOpt = (agyConv.configOptions || []).find(o => o.id === 'thought_level');
    assert.equal(agyModelOpt?.currentValue, 'gemini-4-carbon');
    assert.equal(agyThoughtOpt?.currentValue, 'xhigh');

    // 2. OpenAI-compat session with explicit model + reasoningEffort + live switch via /chat/model
    const oaiCreated = await env.service.dispatch('POST', '/session/create', {
      engine: 'openai',
      providerId: prov.provider.id,
      project: cwd,
      name: 'DeepSeek 模型与思考强度测试',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    });
    const oaiConv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(oaiCreated.childId)}`);
    assert.equal(oaiConv.reasoningEffort, 'high');
    assert.equal((oaiConv.configOptions || []).find(o => o.id === 'model')?.currentValue, 'deepseek-reasoner');
    assert.equal((oaiConv.configOptions || []).find(o => o.id === 'reasoning_effort')?.currentValue, 'high');

    const switched = await env.service.dispatch('POST', '/chat/model', {
      sessionId: oaiCreated.childId,
      configId: 'reasoning_effort',
      value: 'low',
    });
    assert.equal(switched.ok, true);
    assert.equal((switched.configOptions || []).find(o => o.id === 'reasoning_effort')?.currentValue, 'low');
  } finally {
    await mockApi.close();
    env.cleanup();
  }
});

test('Antigravity readonly specialist auto-approves safe reads/git-diff, rejects writes, declines questions, and normalizes legacy -xhigh model', async () => {
  const env = makeOrchEnv();
  try {
    const cwd = join(env.dir, 'proj-agy-review');
    mkdirSync(cwd, { recursive: true });
    const reviewer = await env.service.dispatch('POST', '/agent', {
      name: 'Gemini 代码审查',
      engine: 'agy',
      model: 'gemini-4-neon-xhigh',
      reasoningEffort: '',
      capability: 'readonly',
      timeoutSec: 30,
      systemPrompt: '严格只读审查',
    });

    const del = await env.service.orchestrator.delegateTask({
      agentId: reviewer.agent.id,
      brief: '请审阅跨目录变更 READONLY_APPROVAL_TEST',
      cwdOverride: cwd,
    });
    assert.equal(del.status, 'completed');
    assert.equal(del.usage?.totalTokens, 1420, 'Antigravity specialist should record token usage');
    assert.equal(del.usage?.thoughtTokens, 64);
    assert.ok(del.summary.includes('read=allow_once'), `Expected read auto-approved, got: ${del.summary}`);
    assert.ok(del.summary.includes('gitdiff=allow_once'), `Expected git diff auto-approved, got: ${del.summary}`);
    assert.ok(del.summary.includes('mutating=reject_once'), `Expected mutating command auto-rejected, got: ${del.summary}`);
    assert.ok(del.summary.includes('question=decline'), `Expected interactive question auto-declined, got: ${del.summary}`);

    const childConv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(del.childSessionId)}`);
    assert.equal((childConv.configOptions || []).find(o => o.id === 'model')?.currentValue, 'gemini-4-neon');
    assert.equal((childConv.configOptions || []).find(o => o.id === 'thought_level')?.currentValue, 'xhigh');
    const childBinding = env.storage.read().sessions[del.childSessionId];
    assert.equal(childBinding?.project, cwd);
    assert.equal(childBinding?.delegationId, del.runId);
  } finally {
    env.cleanup();
  }
});

test('Cross-repo delegate_task supports explicit cwd override, rejects invalid cwd, and stashes Hub guide on blank sessions', async () => {
  const env = makeOrchEnv();
  try {
    const hubDir = join(env.dir, 'hub-daily');
    const targetRepo = join(env.dir, 'service-repo');
    mkdirSync(hubDir, { recursive: true });
    mkdirSync(targetRepo, { recursive: true });

    const coder = await env.service.dispatch('POST', '/agent', {
      name: 'Codex 跨仓编码',
      engine: 'codex',
      capability: 'write',
      outputSchemaMode: 'structured',
    });

    // 1. Blank Hub session with orchestrator enabled stashes guide until first user message
    const hub = await env.service.dispatch('POST', '/session/create', {
      engine: 'agy',
      project: hubDir,
      name: '跨仓中枢会话',
      prompt: '',
      orchestratorEnabled: true,
    });
    const pendingGuide = env.storage.read().sessions[hub.childId]?.pendingOrchestratorResource;
    assert.ok(pendingGuide?.text?.includes('严禁自己直接调用编辑/写入文件工具'), 'Expected strict delegation guide stashed on blank Hub session');
    assert.ok(pendingGuide?.text?.includes('`cwd`'), 'Expected cross-repo cwd guidance in Hub guide');

    // 2. Non-existent cwd rejected with clear error
    await assert.rejects(
      () => env.service.dispatch('POST', '/internal/delegate-task', {
        callerSessionId: hub.childId,
        agentId: coder.agent.id,
        brief: '修改代码',
        cwd: join(env.dir, 'does-not-exist-repo'),
      }),
      /目标工作区目录不存在/
    );

    // 3. Valid cross-repo cwd executes Codex in targetRepo while keeping child bound under hubDir for sidebar/graph
    const del = await env.service.dispatch('POST', '/internal/delegate-task', {
      callerSessionId: hub.childId,
      agentId: coder.agent.id,
      brief: '在业务仓库新增备注字段',
      cwd: targetRepo,
    });
    assert.equal(del.status, 'completed');
    const delRec = env.storage.read().delegations[del.runId];
    assert.equal(delRec?.cwd, targetRepo);
    assert.equal(delRec?.usage?.inputTokens, 8420, 'Codex specialist should record input_tokens');
    assert.equal(delRec?.usage?.cachedReadTokens, 5120, 'Codex specialist should record cached_input_tokens');
    assert.equal(delRec?.usage?.outputTokens, 340, 'Codex specialist should record output_tokens');
    assert.equal(delRec?.usage?.totalTokens, 8760, 'Codex specialist should compute totalTokens');
    const childConv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(del.childSessionId)}`);
    assert.equal(childConv.cwd, targetRepo);
    const childBinding = env.storage.read().sessions[del.childSessionId];
    assert.equal(childBinding?.project, hubDir);
    assert.equal(childBinding?.executionCwd, targetRepo);
  } finally {
    env.cleanup();
  }
});

test('Readonly approval whitelist, segmented wait_delegation + anti-snowball, and Codex exec resume session reuse', async () => {
  // 1. Readonly approval whitelist covers toolCall.name, multiline PowerShell reads, and powershell -Command git diff
  assert.equal(isSafeReadonlyAgyApproval({ toolCall: { name: 'read_file', kind: 'other', title: '/D:/repo/Foo.java' } }), true);
  assert.equal(isSafeReadonlyAgyApproval({ toolCall: { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'powershell.exe -Command "git -C D:\\repo diff --stat"' } } }), true);
  assert.equal(isSafeReadonlyAgyApproval({ toolCall: { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'Get-Content src/a.java\nSelect-String -Path src/a.java -Pattern "storeId"' } } }), true);
  assert.equal(isSafeReadonlyAgyApproval({ toolCall: { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'Set-Content src/a.java "hack"' } } }), false);
  assert.equal(isSafeReadonlyAgyApproval({ toolCall: { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git commit -m "x"' } } }), false);

  const env = makeOrchEnv();
  try {
    const cwd = join(env.dir, 'proj-reuse-wait');
    mkdirSync(cwd, { recursive: true });
    const hub = await env.service.dispatch('POST', '/session/create', {
      engine: 'agy',
      project: cwd,
      name: '复用与长任务中枢',
      prompt: '',
      orchestratorEnabled: true,
    });
    const coder = await env.service.dispatch('POST', '/agent', {
      name: 'Codex 复用编码',
      engine: 'codex',
      capability: 'write',
      sessionMode: 'reuse',
      outputSchemaMode: 'structured',
    });

    // 2. Segmented wait: delegate_task with tiny waitTimeoutMs returns status="running", anti-snowball blocks duplicate, wait_delegation finishes cleanly
    const partial = await env.service.dispatch('POST', '/internal/delegate-task', {
      callerSessionId: hub.childId,
      agentId: coder.agent.id,
      brief: 'SLOW_WRITE 第一轮编码实现',
      cwd,
      waitTimeoutMs: 40,
    });
    assert.equal(partial.status, 'running');
    assert.ok(partial.runId);

    const dup = await env.service.dispatch('POST', '/internal/delegate-task', {
      callerSessionId: hub.childId,
      agentId: coder.agent.id,
      brief: '重复派发的套娃编码任务',
      cwd,
      waitTimeoutMs: 40,
    });
    assert.equal(dup.status, 'already_running');
    assert.equal(dup.runId, partial.runId);

    const final1 = await env.service.dispatch('POST', '/internal/wait-delegation', {
      runId: partial.runId,
      waitTimeoutMs: 10_000,
    });
    assert.equal(final1.status, 'completed');
    assert.equal(final1.reusedSession, false);
    assert.ok(final1.childSessionId);

    // 3. Second delegation to same Codex specialist in same Hub + cwd REUSES the exact childSessionId via `codex exec resume <thread_id>`!
    const final2 = await env.service.dispatch('POST', '/internal/delegate-task', {
      callerSessionId: hub.childId,
      agentId: coder.agent.id,
      brief: '第二轮按审查意见修改',
      cwd,
      waitTimeoutMs: 10_000,
    });
    assert.equal(final2.status, 'completed');
    assert.equal(final2.reusedSession, true);
    assert.equal(final2.childSessionId, final1.childSessionId, 'Second Codex delegation should reuse same childSessionId');
    assert.ok(final2.summary.includes('复用线程 [mock-thread-'), `Expected Codex exec resume thread ID in summary, got: ${final2.summary}`);

    const reusedConv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(final1.childSessionId)}`);
    assert.equal(reusedConv.turns.length, 2, 'Reused Codex session should accumulate 2 distinct turns');

    // 4. Explicit newSession: true forces a fresh child session
    const final3 = await env.service.dispatch('POST', '/internal/delegate-task', {
      callerSessionId: hub.childId,
      agentId: coder.agent.id,
      brief: '新开会话任务',
      cwd,
      newSession: true,
      waitTimeoutMs: 10_000,
    });
    assert.equal(final3.status, 'completed');
    assert.equal(final3.reusedSession, false);
    assert.notEqual(final3.childSessionId, final1.childSessionId);

    // 5. Codex rollout telemetry reads true single-request last_token_usage / model_context_window instead of cumulative total_token_usage
    const fakeCodexHome = join(env.dir, 'fake-codex-home');
    const rolloutDir = join(fakeCodexHome, 'sessions', '2026', '12', '16');
    mkdirSync(rolloutDir, { recursive: true });
    const fakeTid = '01a27cc0-3e80-7e30-b08b-4e543615f886';
    writeFileSync(join(rolloutDir, `rollout-2026-12-16T10-48-23-${fakeTid}.jsonl`), [
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
        model_context_window: 258400,
        last_token_usage: { input_tokens: 22350, cached_input_tokens: 22159, output_tokens: 141, total_tokens: 22491 },
        total_token_usage: { input_tokens: 920000, cached_input_tokens: 800000, output_tokens: 5749, total_tokens: 925749 },
      } } }),
    ].join('\n'), 'utf8');
    const tel = readCodexRolloutTelemetry(fakeTid, fakeCodexHome);
    assert.deepEqual(tel?.contextWindow, { used: 22491, size: 258400 });
    assert.equal(tel?.totalUsage?.totalTokens, 925749);

    // 6. Codex / ChatGPT quota endpoint returns normalized 5h & weekly remaining % + credits
    const cdxQuota = await env.service.dispatch('GET', '/quota?engine=codex');
    assert.equal(cdxQuota.ok, true);
    assert.equal(cdxQuota.engine, 'codex');
    assert.equal(cdxQuota.planType, 'plus');
    assert.equal(cdxQuota.groups?.[0]?.buckets?.find(b => b.window === '5h')?.remainingPct, 63);
    assert.equal(cdxQuota.groups?.[0]?.buckets?.find(b => b.window === 'weekly')?.remainingPct, 94);
    assert.equal(cdxQuota.credits?.balance, '1116.73');
  } finally {
    env.cleanup();
  }
});

test('Aliyun Workbench MCP enforces env classification, prod read-only command guard, and catastrophic denylist', async () => {
  const {
    isTestOrDevInstance,
    assertReadonlyLinuxCommand,
    assertNoCatastrophicCommand,
  } = await import('../src/mcp/aliyun-workbench-mcp.mjs');

  // 1. Instance classification (192.168.x.x / 测试|开发|demo => test; 10.0.x.x prod => prod)
  assert.equal(isTestOrDevInstance({ instance_name: '测试-后端OA', private_ip: '192.168.1.204' }), true);
  assert.equal(isTestOrDevInstance({ instance_name: 'demo-gateway', private_ip: '10.0.9.10' }), true);
  assert.equal(isTestOrDevInstance({ instance_name: '线上-游戏设备-01', private_ip: '10.0.2.114' }), false);

  // 2. Prod read-only command guard
  assert.doesNotThrow(() => assertReadonlyLinuxCommand('uptime && free -h && df -h'));
  assert.doesNotThrow(() => assertReadonlyLinuxCommand('systemctl status nginx | head -n 30'));
  assert.doesNotThrow(() => assertReadonlyLinuxCommand('docker ps --format "{{.Names}} {{.Status}}"'));
  assert.doesNotThrow(() => assertReadonlyLinuxCommand('nginx -t'));
  assert.doesNotThrow(() => assertReadonlyLinuxCommand('curl -sI http://127.0.0.1:8080/health'));

  assert.throws(() => assertReadonlyLinuxCommand('systemctl restart nginx'), /只读/);
  assert.throws(() => assertReadonlyLinuxCommand('docker restart app'), /只读/);
  assert.throws(() => assertReadonlyLinuxCommand('echo hi > /tmp/a'), /只读|重定向/);
  assert.throws(() => assertReadonlyLinuxCommand('rm -f /tmp/test.log'), /只读/);
  assert.throws(() => assertReadonlyLinuxCommand('curl -X POST http://127.0.0.1:8080/api'), /只读/);

  // 3. Catastrophic command denylist for test/personal
  assert.doesNotThrow(() => assertNoCatastrophicCommand('cp -a /etc/nginx/nginx.conf /etc/nginx/nginx.conf.bak && nginx -t && systemctl reload nginx'));
  assert.throws(() => assertNoCatastrophicCommand('rm -rf /'), /高危/);
  assert.throws(() => assertNoCatastrophicCommand('mkfs.ext4 /dev/vda1'), /高危/);
  assert.throws(() => assertNoCatastrophicCommand('shutdown -h now'), /高危/);

  // 4. Antigravity readonly approval allows PowerShell pure literal variable assignments + readonly pipelines
  const { isSafeReadonlyAgyApproval } = await import('../src/core/orchestrator.mjs');
  assert.equal(isSafeReadonlyAgyApproval({
    kind: 'execute',
    toolCall: {
      name: 'run_command',
      rawInput: {
        CommandLine: "$root = 'D:\\VibeProject\\StreamKit'\n$skip = @('.git', 'node_modules')\nGet-ChildItem -Path $root -Force | Select-Object Name | ConvertTo-Json",
      },
    },
  }), true);
  assert.equal(isSafeReadonlyAgyApproval({
    kind: 'execute',
    toolCall: {
      name: 'run_command',
      rawInput: {
        CommandLine: "$root = 'D:\\VibeProject\\StreamKit'\nRemove-Item $root\\tmp.txt",
      },
    },
  }), false);
});

test('Anthropic Messages relay (AnyRouter-style) supports bare Base URL, custom headers, probe, SSE thinking & tool_use round-trip', async () => {
  const { resolveApiBaseUrl } = await import('../src/providers/openai-compat-runtime.mjs');
  assert.equal(resolveApiBaseUrl('https://anyrouter.top', 'openai'), 'https://anyrouter.top/v1');
  assert.equal(resolveApiBaseUrl('https://anyrouter.top/v1', 'openai'), 'https://anyrouter.top/v1');
  assert.equal(resolveApiBaseUrl('https://anyrouter.top/v1', 'anthropic'), 'https://anyrouter.top');
  assert.equal(resolveApiBaseUrl('https://anyrouter.top/v1/messages', 'anthropic'), 'https://anyrouter.top');

  let receivedCustomHeader = '';
  let receivedAnthropicVersion = '';
  let streamCallCount = 0;

  const mockAnthropic = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/v1/models') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not implemented' } }));
        return;
      }
      if (req.url === '/v1/messages' && req.method === 'POST') {
        receivedCustomHeader = String(req.headers['x-relay-tag'] || '');
        receivedAnthropicVersion = String(req.headers['anthropic-version'] || '');
        const body = JSON.parse(raw || '{}');
        if (!body.stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'msg_probe',
            model: body.model,
            content: [{ type: 'text', text: 'OK' }],
            usage: { input_tokens: 8, output_tokens: 2 },
          }));
          return;
        }
        streamCallCount += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const hasToolResult = (body.messages || []).some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result'));
        if (!hasToolResult) {
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 1 } } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先列出工作区文件' } })}\n\n`);
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ws_list_files', input: {} } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"demo"}' } })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 25 } })}\n\n`);
          res.end();
        } else {
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 160, output_tokens: 1 } } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'AnyRouter Anthropic 协议工具调用完成' } })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 18 } })}\n\n`);
          res.end();
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(resolve => mockAnthropic.listen(0, '127.0.0.1', resolve));
  const addr = mockAnthropic.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const env = makeOrchEnv();
  try {
    const cwd = join(env.dir, 'relay-repo');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, 'demo.txt'), 'hello relay', 'utf8');

    const provRes = await env.service.dispatch('POST', '/provider', {
      name: 'AnyRouter 中转 (Claude)',
      apiFormat: 'anthropic',
      baseUrl: `${baseUrl}/v1`, // intentionally include /v1 to verify normalization
      apiKey: 'sk-anyrouter-test-key',
      defaultModel: 'claude-sonnet-4-20250514',
      models: 'claude-sonnet-4-20250514',
      customHeaders: 'X-Relay-Tag: anyrouter-ci',
    });
    assert.equal(provRes.provider.apiFormat, 'anthropic');
    assert.deepEqual(provRes.provider.customHeaders, { 'X-Relay-Tag': 'anyrouter-ci' });

    const testRes = await env.service.dispatch('POST', '/provider/test', { id: provRes.provider.id });
    assert.equal(testRes.ok, true);
    assert.equal(receivedCustomHeader, 'anyrouter-ci');
    assert.equal(receivedAnthropicVersion, '2023-06-01');

    const probeRes = await env.service.dispatch('POST', '/agent/test', {
      engine: 'openai',
      providerId: provRes.provider.id,
      model: 'claude-sonnet-4-20250514',
    });
    assert.equal(probeRes.ok, true);
    assert.match(probeRes.message, /Anthropic/);

    const agentRes = await env.service.dispatch('POST', '/agent', {
      name: 'AnyRouter Claude 调研专精',
      engine: 'openai',
      providerId: provRes.provider.id,
      model: 'claude-sonnet-4-20250514',
      reasoningEffort: 'low',
      capability: 'readonly',
      allowWorkspaceRead: true,
    });

    const del = await env.service.orchestrator.delegateTask({
      agentId: agentRes.agent.id,
      brief: '检查 demo.txt',
      cwdOverride: cwd,
    });
    assert.equal(del.status, 'completed');
    assert.equal(streamCallCount, 2);
    assert.match(del.summary, /AnyRouter Anthropic 协议工具调用完成/);
    assert.ok(del.usage && del.usage.inputTokens >= 310, `Expected combined cached+uncached input tokens, got ${JSON.stringify(del.usage)}`);
  } finally {
    env.cleanup();
    mockAnthropic.close();
  }
});

test('Multi-orchestrator visual routes: presets, clone, protocol preview, hard route/readonly guards, overrides, session switch, and delete cleanup', async () => {
  const env = makeOrchEnv();
  try {
    const cwd = join(env.dir, 'multi-orch-repo');
    mkdirSync(cwd, { recursive: true });

    // Import 4 built-in specialist presets first so orchestrator presets auto-link them
    const spRes = await env.service.dispatch('POST', '/agents/presets', {});
    assert.equal(spRes.added.length, 4);
    const byName = name => spRes.added.find(a => a.name.includes(name));
    const researcher = byName('调研');
    const coder = byName('重型编码');
    const reviewer = byName('审查');
    assert.ok(researcher && coder && reviewer);

    // Import 4 built-in orchestrator canvas presets
    const opRes = await env.service.dispatch('POST', '/orchestrator/presets', {});
    assert.equal(opRes.added.length, 4);
    const meta = await env.service.dispatch('GET', '/orchestrator/meta');
    assert.equal(meta.orchestrators.length, 4);
    const heavy = meta.orchestrators.find(o => o.name === '深度攻坚');
    const roOps = meta.orchestrators.find(o => o.name === '只读调研与巡检');
    assert.ok(heavy && roOps);
    assert.equal(heavy.intensity, 'heavy');
    assert.equal(roOps.policy.allowWrite, false);
    assert.ok(heavy.routes.some(r => r.targetAgentId === coder.id && r.override.reasoningEffort === 'xhigh'));
    assert.ok(!roOps.routes.some(r => r.targetAgentId === coder.id));

    // Clone an orchestrator
    const cloneRes = await env.service.dispatch('POST', '/orchestrator/clone', { id: heavy.id, name: '深度攻坚 · 定制版' });
    assert.equal(cloneRes.ok, true);
    assert.equal(cloneRes.orchestrator.name, '深度攻坚 · 定制版');
    assert.notEqual(cloneRes.orchestrator.id, heavy.id);

    // Protocol preview compiles canvas edge rules & intensity override
    const previewRes = await env.service.dispatch('POST', '/orchestrator/preview', { id: heavy.id });
    assert.equal(previewRes.ok, true);
    assert.match(previewRes.guide, /深度攻坚/);
    assert.match(previewRes.guide, /攻坚编码/);
    assert.match(previewRes.guide, /xhigh/);
    assert.match(previewRes.guide, /强制复审/);

    // Custom orchestrator with one disabled route, one write route, and one readonly route with override
    const customSave = await env.service.dispatch('POST', '/orchestrator', {
      name: '只读测试画布',
      taskType: 'ops',
      intensity: 'light',
      policy: { delegationMode: 'strict-delegate', allowWrite: false, summaryMaxChars: 600, maxConcurrentReadonly: 2 },
      routes: [
        {
          targetAgentId: researcher.id,
          label: '日志巡检',
          enabled: true,
          priority: 'primary',
          executionMode: 'parallel',
          whenToUse: '排查线上只读日志与告警',
          whenNotToUse: '禁止改代码',
          triggerKeywords: ['日志', '告警'],
          override: { reasoningEffort: 'low', timeoutSec: 90 },
        },
        {
          targetAgentId: coder.id,
          label: '越权写路线',
          enabled: true,
          priority: 'secondary',
          executionMode: 'sequential',
        },
        {
          targetAgentId: reviewer.id,
          label: '已停用审查',
          enabled: false,
          priority: 'fallback',
          executionMode: 'after-code',
        },
      ],
      layout: {
        hub: { x: 0, y: 0 },
        nodes: { [researcher.id]: { x: -300, y: 0 }, [coder.id]: { x: 300, y: 0 } },
        detachedAgentIds: [],
      },
    });
    const roCustom = customSave.orchestrator;

    // Create a mock agy session bound to roCustom
    const createRes = await env.service.dispatch('POST', '/session/create', {
      engine: 'agy',
      project: cwd,
      name: '多编排器测试会话',
      orchestratorId: roCustom.id,
    });
    const sid = createRes.childId;
    const conv1 = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(sid)}`);
    assert.equal(conv1.orchestratorEnabled, true);
    assert.equal(conv1.orchestratorId, roCustom.id);
    assert.equal(conv1.orchestrator.allowWrite, false);

    // listSpecialists exposes ONLY enabled readonly route with override applied
    const listRes = await env.service.dispatch('POST', '/internal/list-specialists', { callerSessionId: sid });
    assert.equal(listRes.specialists.length, 1);
    assert.equal(listRes.specialists[0].id, researcher.id);
    assert.equal(listRes.specialists[0].routeLabel, '日志巡检');
    assert.equal(listRes.specialists[0].reasoningEffort, 'low');

    // Hard block write specialist on readonly orchestrator
    await assert.rejects(
      () => env.service.orchestrator.delegateTask({ callerSessionId: sid, agentId: coder.id, brief: '尝试修改文件', cwdOverride: cwd }),
      /严格只读模式/,
    );
    // Hard block disabled route
    await assert.rejects(
      () => env.service.orchestrator.delegateTask({ callerSessionId: sid, agentId: reviewer.id, brief: '尝试调停用路线', cwdOverride: cwd }),
      /未连接或已停用/,
    );

    // Switch session mid-conversation to heavy orchestrator
    const swRes = await env.service.dispatch('POST', '/session/orchestrator', {
      sessionId: sid,
      orchestratorId: heavy.id,
    });
    assert.equal(swRes.ok, true);
    assert.equal(swRes.orchestratorId, heavy.id);
    const listAfter = await env.service.dispatch('POST', '/internal/list-specialists', { callerSessionId: sid });
    assert.ok(listAfter.specialists.some(s => s.id === coder.id && s.reasoningEffort === 'xhigh'));
    const updatedBinding = env.storage.read().sessions[sid];
    assert.ok(updatedBinding.pendingOrchestratorResource?.text?.includes('深度攻坚'));

    // Legacy session without orchestratorId falls back to exposing all specialists
    const legacySid = 'agy:local:legacy-orch-sess';
    await env.storage.update(st => {
      st.sessions[legacySid] = { project: cwd, orchestratorEnabled: true, versions: [], tasks: [], labels: [] };
    });
    const legacyList = env.service.orchestrator.listSpecialists(legacySid);
    assert.equal(legacyList.length, 4);

    // Deleting a specialist prunes dangling routes and layout references across orchestrators
    await env.service.dispatch('POST', '/agent/delete', { id: researcher.id });
    const afterDel = env.storage.read().orchestrators[roCustom.id];
    assert.ok(!afterDel.routes.some(r => r.targetAgentId === researcher.id));
    assert.equal(afterDel.layout.nodes[researcher.id], undefined);
  } finally {
    env.cleanup();
  }
});

test('Quote-aware readonly shell guard and OpenAI specialist error persistence/propagation', async () => {
  // 1. Quote-aware readonly shell checks: pipes, redirects, and mutating words inside quotes must NOT false-positive
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'Select-String -Path "D:\\Workspace\\demo_marketing\\**\\pom.xml" -Pattern "easyexcel|poi|export"' },
    },
  }), true);
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'Select-String -Path "src\\a.ts" -Pattern "->|<T>|copy|move|del" | Select-Object -First 20' },
    },
  }), true);
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: {
        CommandLine: 'Get-ChildItem -Path "D:\\Workspace\\demo_marketing" -Recurse -File -Include "*Controller.java","*Record*.java","*Lottery*.java" -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch "\\\\target\\\\" } | Select-Object -ExpandProperty FullName',
      },
    },
  }), true);
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: {
        CommandLine: 'git grep -n "class PhoneNumberValidator" ; git grep -n "class PrizeQuizRewardStatus"',
      },
    },
  }), true);
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: {
        CommandLine: 'git grep -O notepad "class Foo"',
      },
    },
  }), false);
  // Real unsafe constructs outside quotes or command substitution inside double quotes MUST still be blocked
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'Select-String -Path "src\\a.ts" -Pattern "easyexcel|poi" > out.txt' },
    },
  }), false);
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'Select-String -Path "src\\a.ts" -Pattern "easyexcel|poi" | Remove-Item' },
    },
  }), false);
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'Write-Output "$(Remove-Item tmp.txt)"' },
    },
  }), false);
  assert.equal(isSafeReadonlyAgyApproval({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'Select-String -Path "src\\a.ts" -Pattern "unclosed' },
    },
  }), false);

  // 2. OpenAI specialist failure must NOT be swallowed as completed / (无文本输出); error persists on turn & assistantMessage
  const env = makeOrchEnv();
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'upstream model unavailable' } }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });

    const cwd = join(env.dir, 'oai-fail-repo');
    mkdirSync(cwd, { recursive: true });
    const prov = await env.service.dispatch('POST', '/provider', {
      name: 'Mock Failing Provider',
      apiFormat: 'openai',
      baseUrl: 'http://mock.invalid/v1',
      apiKey: 'sk-test-fail',
      defaultModel: 'mock-fail-model',
    });
    const agent = await env.service.dispatch('POST', '/agent', {
      name: '失败透传测试专精',
      engine: 'openai',
      providerId: prov.provider.id,
      model: 'mock-fail-model',
      capability: 'readonly',
      allowWorkspaceRead: false,
    });

    await assert.rejects(
      () => env.service.orchestrator.delegateTask({
        agentId: agent.agent.id,
        brief: '触发 503 错误验证',
        cwdOverride: cwd,
      }),
      /HTTP 503/
    );
    const delRec = Object.values(env.storage.read().delegations || {}).find(d => d.agentId === agent.agent.id);
    assert.ok(delRec, 'Delegation record should be persisted');
    assert.equal(delRec.status, 'failed');
    assert.match(String(delRec.error || ''), /HTTP 503/);
    assert.doesNotMatch(String(delRec.summary || ''), /无文本输出/);

    const conv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(delRec.childSessionId)}`);
    assert.match(String(conv.turns?.[0]?.error || ''), /HTTP 503/);
    const asst = (conv.messages || []).find(m => m.role === 'assistant');
    assert.match(String(asst?.error || ''), /HTTP 503/);
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test('Swimlane graph separates forked branches from compact specialist satellite rail with hub collapse & reuse count', () => {
  const cwd = 'D:\\proj\\demo';
  const data = {
    sessions: [
      { id: 'agy:local:hub', title: '活动记录优化', cwd, updatedAt: 1000, model: 'gemini-4-neon' },
      { id: 'agy:local:fork1', title: '方案B分叉', cwd, updatedAt: 1100, model: 'gemini-4-neon', nativeForkFrom: 'agy:local:hub' },
      { id: 'codex:local:w1', title: '[专精] 编码 · 在 D:\\proj\\demo', cwd, updatedAt: 900, model: 'gpt-6.3-astra' },
      { id: 'agy:local:r1', title: '[专精] 代码审查', cwd, updatedAt: 950, model: 'gemini-4-neon' },
      { id: 'openai:local:r2', title: '[专精] MCP 资料调研专精 · 在 D:\\proj\\demo', cwd, updatedAt: 920, model: 'deepseek-v4.1' },
      { id: 'agy:local:fork-of-spec', title: '[专精] 可分叉专精', cwd, updatedAt: 800, model: 'gemini-4-neon' },
      { id: 'agy:local:subfork', title: '专精后再分叉', cwd, updatedAt: 850, model: 'gemini-4-neon', nativeForkFrom: 'agy:local:fork-of-spec' },
    ],
    store: {
      sessions: {
        'agy:local:hub': { project: cwd },
        'agy:local:fork1': { project: cwd, forkFrom: { sessionId: 'agy:local:hub', mode: 'native', point: { kind: 'latest' } } },
        'codex:local:w1': { project: cwd, labels: ['专精委派'] },
        'agy:local:r1': { project: cwd, labels: ['专精委派'] },
        'openai:local:r2': { project: cwd, labels: ['专精委派'] },
        'agy:local:fork-of-spec': { project: cwd, labels: ['专精委派'] },
        'agy:local:subfork': { project: cwd, forkFrom: { sessionId: 'agy:local:fork-of-spec', mode: 'soft', point: { kind: 'turn', turnId: 'turn-2' } } },
      },
      delegations: {
        d1: { id: 'd1', parentSessionId: 'agy:local:hub', childSessionId: 'codex:local:w1', agentName: '编码', engine: 'codex', capability: 'write', startedAt: '2026-12-20T01:00:00Z' },
        d2: { id: 'd2', parentSessionId: 'agy:local:hub', childSessionId: 'codex:local:w1', agentName: '编码', engine: 'codex', capability: 'write', reusedSession: true, startedAt: '2026-12-20T02:00:00Z' },
        d3: { id: 'd3', parentSessionId: 'agy:local:hub', childSessionId: 'agy:local:r1', agentName: '代码审查', engine: 'agy', capability: 'readonly', startedAt: '2026-12-20T01:30:00Z' },
        d4: { id: 'd4', parentSessionId: 'agy:local:hub', childSessionId: 'openai:local:r2', agentName: 'MCP 资料调研专精', engine: 'openai', capability: 'readonly', startedAt: '2026-12-20T01:20:00Z' },
        d5: { id: 'd5', parentSessionId: 'agy:local:hub', childSessionId: 'agy:local:fork-of-spec', agentName: '架构', engine: 'agy', capability: 'readonly', startedAt: '2026-12-20T01:10:00Z' },
      },
    },
  };

  const g = buildSwimlaneGraph(data);
  const lane = g.swimlanes[0];
  const byId = new Map(lane.dagNodes.map(n => [n.id, n]));
  const hub = byId.get('agy:local:hub');
  const fork1 = byId.get('agy:local:fork1');
  const w1 = byId.get('codex:local:w1');
  const r1 = byId.get('agy:local:r1');
  const r2 = byId.get('openai:local:r2');
  const forkOfSpec = byId.get('agy:local:fork-of-spec');
  const subfork = byId.get('agy:local:subfork');

  assert.equal(hub.role, 'hub');
  assert.equal(hub.forkChildCount, 1);
  assert.equal(hub.delegationChildCount, 4);
  assert.equal(g.delegationCount, 4);
  assert.equal(g.forkCount, 2);

  assert.equal(w1.isSatellite, true);
  assert.equal(w1.role, 'specialist');
  assert.equal(w1.cardH, SWIM_SAT_HEIGHT);
  assert.equal(w1.x, hub.x + SWIM_SAT_INDENT);
  assert.ok(w1.y > hub.y + SWIM_CARD_HEIGHT);
  assert.ok(w1.y < r1.y && r1.y < r2.y);
  assert.equal(w1.delegationMeta.runCount, 2);

  assert.equal(fork1.isSatellite, false);
  assert.equal(fork1.role, 'fork');
  assert.equal(fork1.y, hub.y);
  assert.ok(fork1.x > hub.x + 256);

  assert.equal(forkOfSpec.isSatellite, false);
  assert.equal(forkOfSpec.role, 'specialist');
  assert.equal(subfork.role, 'fork');
  assert.ok(subfork.x > forkOfSpec.x);

  const w1Edge = lane.dagEdges.find(e => e.target === 'codex:local:w1');
  assert.equal(w1Edge.kind, 'delegation');
  assert.equal(w1Edge.isSatelliteEdge, true);
  assert.equal(w1Edge.label, '委派 · 编码 ×2');

  const collapsed = buildSwimlaneGraph(data, { collapsedHubIds: ['agy:local:hub'] });
  const cLane = collapsed.swimlanes[0];
  const cHub = cLane.dagNodes.find(n => n.id === 'agy:local:hub');
  assert.equal(cHub.satelliteCollapsed, true);
  assert.equal(cHub.totalSatelliteCount, 3);
  assert.equal(cLane.dagNodes.some(n => n.id === 'codex:local:w1'), false);
  assert.ok(cLane.dagHeight < lane.dagHeight);

  const autoReveal = buildSwimlaneGraph(data, { collapsedHubIds: ['agy:local:hub'], focusId: 'codex:local:w1' });
  assert.equal(autoReveal.swimlanes[0].dagNodes.some(n => n.id === 'codex:local:w1'), true);
});

test('Swimlane graph groups multi-session specialists like the sidebar with collapsible expand & auto-reveal', () => {
  const cwd = 'D:\\Workspace\\demo_market';
  const data = {
    sessions: [
      { id: 'agy:local:hub', title: '活动记录优化', cwd, updatedAt: 2000, model: 'gemini-4-neon' },
      { id: 'codex:local:c1', title: '[专精] 编码 · 在 D:\\Workspace\\demo_market', cwd, updatedAt: 1900, model: 'gpt-6.3-astra' },
      { id: 'agy:local:cr1', title: 'Independent Code Review For DemoApp', cwd, updatedAt: 1850, model: 'gemini-4-neon' },
      { id: 'agy:local:cr2', title: 'Marketing Activity Code Review', cwd, updatedAt: 1800, model: 'gemini-4-neon' },
      { id: 'openai:local:m1', title: '[专精] MCP 资料调研专精 · 在 D:\\Workspace\\demo_market', cwd, updatedAt: 1750, model: 'deepseek-v4.1' },
      { id: 'openai:local:m2', title: '[专精] MCP 资料调研专精 · 在 D:\\Workspace\\demo_market', cwd, updatedAt: 1700, model: 'deepseek-v4.1' },
    ],
    store: {
      sessions: Object.fromEntries(['agy:local:hub', 'codex:local:c1', 'agy:local:cr1', 'agy:local:cr2', 'openai:local:m1', 'openai:local:m2'].map(id => [id, { project: cwd }])),
      delegations: {
        d1: { id: 'd1', parentSessionId: 'agy:local:hub', childSessionId: 'codex:local:c1', agentId: 'a-code', agentName: '编码', engine: 'codex', capability: 'write', startedAt: '2026-12-20T01:00:00Z' },
        d2: { id: 'd2', parentSessionId: 'agy:local:hub', childSessionId: 'codex:local:c1', agentId: 'a-code', agentName: '编码', engine: 'codex', capability: 'write', reusedSession: true, startedAt: '2026-12-20T02:00:00Z' },
        d3: { id: 'd3', parentSessionId: 'agy:local:hub', childSessionId: 'agy:local:cr1', agentId: 'a-rev', agentName: '代码审查', engine: 'agy', capability: 'readonly', startedAt: '2026-12-20T01:30:00Z' },
        d4: { id: 'd4', parentSessionId: 'agy:local:hub', childSessionId: 'agy:local:cr2', agentId: 'a-rev', agentName: '代码审查', engine: 'agy', capability: 'readonly', startedAt: '2026-12-20T01:25:00Z' },
        d5: { id: 'd5', parentSessionId: 'agy:local:hub', childSessionId: 'openai:local:m1', agentId: 'a-mcp', agentName: 'MCP 资料调研专精', engine: 'openai', capability: 'readonly', brief: '查文档 A', startedAt: '2026-12-20T01:20:00Z' },
        d6: { id: 'd6', parentSessionId: 'agy:local:hub', childSessionId: 'openai:local:m2', agentId: 'a-mcp', agentName: 'MCP 资料调研专精', engine: 'openai', capability: 'readonly', brief: '查文档 B', startedAt: '2026-12-20T01:15:00Z' },
      },
    },
  };

  // Default: single '编码' shown directly; 2x '代码审查' and 2x 'MCP 资料调研专精' collapsed into group header cards
  const gCollapsed = buildSwimlaneGraph(data);
  const lc = gCollapsed.swimlanes[0];
  const hub = lc.dagNodes.find(n => n.id === 'agy:local:hub');
  assert.equal(hub.totalSatelliteCount, 5);
  assert.equal(hub.totalSatelliteGroupCount, 3);
  assert.ok(lc.dagNodes.some(n => n.id === 'codex:local:c1' && !n.isSatelliteGroup));
  const groups = lc.dagNodes.filter(n => n.isSatelliteGroup);
  assert.equal(groups.length, 2);
  const revGroup = groups.find(g => g.label === '代码审查');
  const mcpGroup = groups.find(g => g.label === 'MCP 资料调研专精');
  assert.ok(revGroup && revGroup.count === 2 && !revGroup.expanded);
  assert.ok(mcpGroup && mcpGroup.count === 2 && !mcpGroup.expanded);
  assert.equal(lc.dagNodes.some(n => n.id === 'agy:local:cr1'), false);
  assert.equal(lc.dagNodes.some(n => n.id === 'openai:local:m1'), false);
  assert.ok(lc.dagHeight < 520, `Expected collapsed grouped height < 520px, got ${lc.dagHeight}`);

  // Expanding '代码审查' reveals its 2 indented children connected via isGroupChildEdge
  const gExpanded = buildSwimlaneGraph(data, { expandedDelGroups: [revGroup.groupKey] });
  const le = gExpanded.swimlanes[0];
  const revExp = le.dagNodes.find(n => n.id === revGroup.id);
  const cr1 = le.dagNodes.find(n => n.id === 'agy:local:cr1');
  const cr2 = le.dagNodes.find(n => n.id === 'agy:local:cr2');
  assert.equal(revExp.expanded, true);
  assert.ok(cr1 && cr1.isSatelliteGroupChild && cr1.x > revExp.x);
  assert.ok(cr2 && cr2.isSatelliteGroupChild && cr2.y > cr1.y);
  assert.equal(le.dagEdges.filter(e => e.isGroupChildEdge && e.source === revExp.id).length, 2);
  assert.equal(le.dagNodes.some(n => n.id === 'openai:local:m1'), false, 'MCP group stays collapsed');
  assert.ok(le.dagHeight > lc.dagHeight, 'expanding grows canvas height');

  // Focusing a child inside both collapsed hub and collapsed group auto-reveals both
  const gFocus = buildSwimlaneGraph(data, { collapsedHubIds: ['agy:local:hub'], focusId: 'openai:local:m2' });
  const lf = gFocus.swimlanes[0];
  assert.ok(lf.dagNodes.some(n => n.id === 'openai:local:m2'));
  assert.ok(lf.dagNodes.find(n => n.id === mcpGroup.id)?.expanded);
});

test('POST /session/fork honors inheritOrchestrator for both native fork and historical soft-fork', async () => {
  const env = makeOrchEnv();
  try {
    const cwd = join(env.dir, 'fork-orch-repo');
    mkdirSync(cwd, { recursive: true });
    const orchRes = await env.service.dispatch('POST', '/orchestrator', {
      name: '标准研发测试编排',
      hubEngine: 'agy',
      routes: [],
    });
    const orchId = orchRes.orchestrator.id;

    // Create parent hub session with 2 completed turns so we can test both native latest-turn fork and historical soft-fork
    const parent = await env.service.dispatch('POST', '/session/create', {
      engine: 'agy',
      project: cwd,
      name: '父中枢会话',
      prompt: '第一轮问题',
      orchestratorEnabled: true,
      orchestratorId: orchId,
    });
    const parentId = parent.childId;
    await env.service.dispatch('POST', '/chat/send', { sessionId: parentId, prompt: '第二轮问题' });
    // Wait briefly for mock ACP turns to complete
    await new Promise(r => setTimeout(r, 250));
    const conv = await env.service.dispatch('GET', `/conversation?id=${encodeURIComponent(parentId)}`);
    const completedTurns = (conv.turns || []).filter(t => t.status === 'completed');
    assert.ok(completedTurns.length >= 2, `Expected >=2 completed turns, got ${completedTurns.length}`);
    const firstTurnId = completedTurns[0].id;
    const latestTurnId = completedTurns[completedTurns.length - 1].id;

    // 1. Native latest-turn fork with inheritOrchestrator: true
    const nativeKeep = await env.service.dispatch('POST', '/session/fork', {
      parentId,
      turnId: latestTurnId,
      project: cwd,
      name: '原生分叉-继承编排',
      inheritOrchestrator: true,
    });
    const nkBind = env.storage.read().sessions[nativeKeep.childId];
    assert.equal(nkBind?.orchestratorEnabled, true);
    assert.equal(nkBind?.orchestratorId, orchId);

    // 2. Native latest-turn fork with inheritOrchestrator: false
    const nativeDrop = await env.service.dispatch('POST', '/session/fork', {
      parentId,
      turnId: latestTurnId,
      project: cwd,
      name: '原生分叉-不继承编排',
      inheritOrchestrator: false,
    });
    const ndBind = env.storage.read().sessions[nativeDrop.childId];
    assert.equal(Boolean(ndBind?.orchestratorEnabled), false);
    assert.equal(ndBind?.orchestratorId || '', '');

    // 3. Historical turn soft-fork with inheritOrchestrator: true
    const softKeep = await env.service.dispatch('POST', '/session/fork', {
      parentId,
      turnId: firstTurnId,
      project: cwd,
      name: '软分叉-继承编排',
      inheritOrchestrator: true,
    });
    const skBind = env.storage.read().sessions[softKeep.childId];
    assert.equal(skBind?.orchestratorEnabled, true);
    assert.equal(skBind?.orchestratorId, orchId);

    // 4. Historical turn soft-fork with inheritOrchestrator: false
    const softDrop = await env.service.dispatch('POST', '/session/fork', {
      parentId,
      turnId: firstTurnId,
      project: cwd,
      name: '软分叉-不继承编排',
      inheritOrchestrator: false,
    });
    const sdBind = env.storage.read().sessions[softDrop.childId];
    assert.equal(Boolean(sdBind?.orchestratorEnabled), false);
    assert.equal(sdBind?.orchestratorId || '', '');
  } finally {
    env.cleanup();
  }
});
