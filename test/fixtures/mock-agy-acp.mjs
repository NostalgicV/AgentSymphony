import { randomUUID } from 'node:crypto';
import { jsonlLines } from '../../src/providers/jsonl.mjs';

const sessions = new Map();
const pendingClientRequests = new Map();
const activePrompts = new Map();
let nextServerRpcId = 1000;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function askClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextServerRpcId++;
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function defaultModels() {
  return {
    currentModelId: 'gemini-4-neon-high',
    availableModels: [
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
    ],
  };
}

function defaultConfigOptions() {
  return [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
    {
      id: 'mode',
      name: 'Mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];
}

for await (const line of jsonlLines(process.stdin)) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }

  // Response to server-initiated request (e.g., session/request_permission)
  if (msg.id !== undefined && !msg.method && pendingClientRequests.has(msg.id)) {
    const item = pendingClientRequests.get(msg.id);
    pendingClientRequests.delete(msg.id);
    if (msg.error) item.reject(msg.error);
    else item.resolve(msg.result);
    continue;
  }

  if (msg.method === 'initialize') {
    const delayMs = Number(process.env.MOCK_ACP_INIT_DELAY_MS || 0);
    if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Mock Antigravity ACP Server', version: '1.5.29-mock' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { list: {}, load: {}, resume: {}, close: {}, fork: {} },
          mcpCapabilities: { http: true },
        },
      },
    });
  } else if (msg.method === 'session/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessions: [...sessions.values()].map(s => ({
          sessionId: s.id,
          cwd: s.cwd,
          title: s.title,
          updatedAt: s.updatedAt,
          ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
        })),
      },
    });
  } else if (msg.method === 'session/new') {
    const id = `mock-${randomUUID().slice(0, 8)}`;
    const session = {
      id,
      cwd: msg.params?.cwd || process.cwd(),
      title: '新对话',
      updatedAt: new Date().toISOString(),
      mcpServers: msg.params?.mcpServers || [],
      models: defaultModels(),
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'accept-edits', name: 'Accept edits' },
          { id: 'plan', name: 'Plan' },
        ],
      },
      configOptions: defaultConfigOptions(),
      history: [],
    };
    sessions.set(id, session);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: id, models: session.models, modes: session.modes, configOptions: session.configOptions },
    });
  } else if (msg.method === 'session/load') {
    const session = sessions.get(msg.params?.sessionId);
    if (!session) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: 'Session not found' } });
      continue;
    }
    for (const h of session.history) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session.id, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: h.user } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: h.assistant } } } });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { models: session.models, modes: session.modes, configOptions: session.configOptions } });
  } else if (msg.method === 'session/fork') {
    const parent = sessions.get(msg.params?.sessionId);
    if (!parent) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: 'Parent session not found' } });
      continue;
    }
    const id = `fork-${randomUUID().slice(0, 8)}`;
    const child = {
      ...structuredClone(parent),
      id,
      parentSessionId: parent.id,
      updatedAt: new Date().toISOString(),
    };
    sessions.set(id, child);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: id, models: child.models, modes: child.modes, configOptions: child.configOptions },
    });
  } else if (msg.method === 'session/set_config_option') {
    const session = sessions.get(msg.params?.sessionId);
    if (session && msg.params?.configId === 'model') session.models.currentModelId = msg.params.value;
    if (session && msg.params?.configId === 'mode') session.modes.currentModeId = msg.params.value;
    if (session && Array.isArray(session.configOptions)) {
      const opt = session.configOptions.find(o => o.id === msg.params?.configId);
      if (opt) opt.currentValue = msg.params.value;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: session?.configOptions || [] } });
  } else if (msg.method === 'session/cancel') {
    const active = activePrompts.get(msg.params?.sessionId);
    if (active) active.cancelled = true;
  } else if (msg.method === 'session/prompt') {
    const session = sessions.get(msg.params?.sessionId);
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const text = blocks.filter(p => p.type === 'text').map(p => p.text || '').join('\n');
    const imageCount = blocks.filter(p => p.type === 'image' && p.data).length;
    const resourceCount = blocks.filter(p => p.type === 'resource' && p.resource?.text).length;
    const attachmentSummary = (imageCount || resourceCount)
      ? `（已接收 ${imageCount} 张图片、${resourceCount} 份文件上下文）`
      : '';
    if (!session) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: 'Session not found' } });
      continue;
    }
    const runState = { cancelled: false };
    activePrompts.set(session.id, runState);

    void (async () => {
      try {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: session.id, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在规划执行步骤…' } } },
        });
        await new Promise(r => setTimeout(r, /SLOW_TURN/i.test(text) ? 260 : 25));

        if (runState.cancelled) {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
          return;
        }

        let decisionLabel = '无工具调用';
        if (/READONLY_APPROVAL_TEST/i.test(text)) {
          const pRead = await askClient('session/request_permission', {
            sessionId: session.id,
            toolCall: { toolCallId: `tc-read-${Date.now()}`, title: 'read_file', kind: 'read', rawInput: { Path: 'D:\\IDEAProjects\\freetee_service\\UserInvoiceRecord.java' } },
            options: [
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
            ],
          });
          const pGitDiff = await askClient('session/request_permission', {
            sessionId: session.id,
            toolCall: { toolCallId: `tc-git-${Date.now()}`, title: 'git diff', kind: 'execute', rawInput: { CommandLine: 'git -C D:\\IDEAProjects\\freetee_service diff' } },
            options: [
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
            ],
          });
          const pWriteCmd = await askClient('session/request_permission', {
            sessionId: session.id,
            toolCall: { toolCallId: `tc-rm-${Date.now()}`, title: 'rm -rf src/', kind: 'execute', rawInput: { CommandLine: 'rm -rf src/' } },
            options: [
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
            ],
          });
          const qRes = await askClient('elicitation/create', {
            sessionId: session.id,
            message: '要不要顺手改代码？',
            requestedSchema: {
              type: 'object',
              properties: { choice: { type: 'string', oneOf: [{ const: 'yes', title: '要' }] } },
            },
          });
          decisionLabel = [
            `read=${pRead?.outcome?.optionId || pRead?.outcome?.outcome}`,
            `gitdiff=${pGitDiff?.outcome?.optionId || pGitDiff?.outcome?.outcome}`,
            `mutating=${pWriteCmd?.outcome?.optionId || pWriteCmd?.outcome?.outcome}`,
            `question=${qRes?.action || 'none'}`,
          ].join(',');
        } else if (/APPROVE_TEST|审批|执行命令/i.test(text)) {
          const callId = `tc-${Date.now()}`;
          const longCmd = "Get-ChildItem -Path 'D:\\VibeProject\\Demo' -Force | Select-Object Mode, Length, Name; npm test -- --reporter=spec";
          const rawInput = { CommandLine: longCmd, WaitMsBeforeAsync: 5000, toolSummary: '运行测试命令 npm test' };
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: session.id, update: { sessionUpdate: 'tool_call', toolCallId: callId, title: longCmd, kind: 'execute', status: 'pending', rawInput } },
          });
          const perm = await askClient('session/request_permission', {
            sessionId: session.id,
            toolCall: { toolCallId: callId, title: longCmd, kind: 'execute', rawInput },
            options: [
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
            ],
          });
          const approved = perm?.outcome?.outcome === 'selected' && perm.outcome.optionId === 'allow_once';
          decisionLabel = approved ? '用户已批准' : '用户已拒绝或取消';
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: session.id, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, status: approved ? 'completed' : 'failed', content: [{ type: 'text', text: approved ? 'PASS 100%' : 'Permission denied' }] } },
          });
          if (runState.cancelled) {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
            return;
          }
        }

        if (/QUESTION_TEST/i.test(text)) {
          const elicited = await askClient('elicitation/create', {
            sessionId: session.id,
            message: '请选择本次实现方案偏好',
            requestedSchema: {
              type: 'object',
              properties: {
                arch: {
                  type: 'string',
                  title: '你更倾向哪种架构方案？',
                  oneOf: [
                    { const: 'swimlane', title: '(Recommended) 泳道脉络画布', description: '空间拓扑直观，支持多来源汇聚' },
                    { const: 'gitgraph', title: 'Git Graph 轨道列表', description: '纯垂直高密度滚动' },
                  ],
                },
                extras: {
                  type: 'array',
                  title: '需要附带哪些增强项？',
                  items: { type: 'string', enum: ['Git 代码快照', '快捷键盘操作', '交接单落盘'] },
                },
              },
              required: ['arch'],
            },
          });
          if (elicited?.action === 'accept' && elicited.content) {
            const c = elicited.content;
            decisionLabel = `已收到选择：arch=${c.arch}; extras=${Array.isArray(c.extras) ? c.extras.join(',') : ''}`;
          } else {
            decisionLabel = `提问已结束：${elicited?.action || 'cancelled'}`;
          }
          if (runState.cancelled) {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
            return;
          }
        }

        // Deliberately include Unicode U+2028 line separator to assert strict LF framing
        const cwdUri = 'file:///' + String(session.cwd || process.cwd()).replace(/\\/g, '/').replace(/^\/+/, '');
        const reply = /FILE_CHIPS_TEST/i.test(text)
          ? [
              '## 模块与代码结构',
              '',
              '| 模块 | 路径 | 职责与技术栈 |',
              '| :--- | :--- | :--- |',
              `| 桌面客户端 | [server.mjs](${cwdUri}/server.mjs#L1-L3) | 监听端口与主服务入口（[server.mjs](${cwdUri}/server.mjs#L1-L3)、[feature.mjs](${cwdUri}/feature.mjs)），支持 \`HTTP/WS\` 通信与热重载 |`,
              `| 项目文档 | [README.md](${cwdUri}/README.md) | 项目架构、环境变量与启动说明，包含 \`npm test\` 验证流程 |`,
              `| 安装与打包 | [StreamKitSetup.exe](${cwdUri}/StreamKitSetup.exe) | Windows 离线安装包，封装 \`Sunshine\` → \`Moonlight\` → \`EasyTier\` |`,
            ].join('\n')
          : /TABLE_TEST/i.test(text)
          ? [
              '## 主流方案横向对比',
              '',
              '| 方案 | 一致性 | 脑裂风险 | 推荐度 |',
              '| :--- | :--- | :--- | :---: |',
              '| **etcd Lease** | Raft 强一致 | 极低 | ★★★★★ |',
              '| **ZooKeeper** | Zab 强一致 | 极低 | ★★★★☆ |',
              '| **Redis Redlock** | 异步启发式 | 时钟漂移风险 | ★★☆☆☆ |',
              '',
              '---',
              '',
              '> **结论**：涉及核心资金或状态机排他，优先选择 `etcd` 或 `ZooKeeper` 提供的单调递增 `fencing token`。',
              '',
              '```js',
              'const lease = await client.lease(10);',
              'await lease.put("lock/order-42").value("worker-1");',
              '```',
            ].join('\n')
          : `回复（${decisionLabel}）${attachmentSummary}：已处理「${text.slice(0, 60)}」\u2028第二行内容保留完整。`;
        if (/TABLE_TEST/i.test(text)) {
          const queries = [
            'etcd lease distributed lock fencing token',
            'ZooKeeper ephemeral sequential lock recipe',
            'Redis Redlock Martin Kleppmann analysis',
            'Raft vs Zab consensus failure modes',
            'distributed lock clock drift mitigation',
            'etcd revision monotonicity guarantee',
            'production distributed lock benchmarks 2026',
          ];
          for (let q = 0; q < queries.length; q++) {
            const callId = `search-${Date.now()}-${q}`;
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: session.id, update: { sessionUpdate: 'tool_call', toolCallId: callId, title: 'search_web', kind: 'search', status: 'completed', rawInput: { query: queries[q] }, content: [{ type: 'text', text: `3 results for "${queries[q]}"` }] } },
            });
          }
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: session.id, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '**归纳对比维度**\n\n需要从共识协议、脑裂与锁续期三个维度构建对比表格。\n\n- `etcd` 基于 Raft 且原生提供 `Revision` 作为 Fencing Token\n- `Redlock` 依赖系统时钟，发生 GC 停顿或时钟跳变时存在脑裂风险' } } },
          });
        }
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } },
        });
        session.history.push({ user: text, assistant: reply });
        session.updatedAt = new Date().toISOString();
        const turnUsage = {
          inputTokens: 1240,
          outputTokens: 180,
          cachedReadTokens: 320,
          cachedWriteTokens: 0,
          thoughtTokens: 64,
          totalTokens: 1420,
        };
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: session.id, update: { sessionUpdate: 'usage_update', used: turnUsage.totalTokens, size: 1048576 } },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: turnUsage } });
      } finally {
        activePrompts.delete(session.id);
      }
    })();
  } else if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
  }
}
