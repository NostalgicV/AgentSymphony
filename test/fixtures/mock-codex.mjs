#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.162.1-mock\n');
  process.exit(0);
}

const isResume = args[0] === 'exec' && args[1] === 'resume';
const sandboxIdx = args.indexOf('-s');
const sandbox = isResume ? 'workspace-write' : (sandboxIdx >= 0 ? args[sandboxIdx + 1] : 'unknown');
const modelIdx = args.indexOf('-m');
const modelArg = modelIdx >= 0 ? args[modelIdx + 1] : '';
const resumedThreadId = isResume ? args[args.length - 2] : '';
if (modelArg === 'NONEXISTENT_MODEL') {
  process.stderr.write('model_not_found: NONEXISTENT_MODEL is not supported\n');
  process.exit(1);
}

let stdinText = '';
for await (const chunk of process.stdin) {
  stdinText += chunk.toString('utf8');
}

const delayMs = stdinText.includes('SLOW_WRITE') ? 220 : 30;
const startedAt = Date.now();
await new Promise(r => setTimeout(r, delayMs));
const finishedAt = Date.now();

const emit = obj => process.stdout.write(`${JSON.stringify(obj)}\n`);
const threadId = resumedThreadId || `mock-thread-${startedAt}`;

emit({ type: 'thread.started', thread_id: threadId });
emit({
  type: 'item.completed',
  item: { id: 'r1', type: 'reasoning', text: `在 ${sandbox} 沙箱中分析委派任务` },
});
emit({
  type: 'item.completed',
  item: {
    id: 'c1',
    type: 'command_execution',
    command: sandbox === 'read-only' ? 'git diff --stat' : 'node --test',
    status: 'completed',
    exit_code: 0,
    aggregated_output: 'ok',
  },
});

const structured = {
  summary: isResume
    ? `Codex (${sandbox}) 复用线程 [${resumedThreadId}] 已完成续跑 [${startedAt}..${finishedAt}]`
    : `Codex (${sandbox}) 已完成任务 [${startedAt}..${finishedAt}]`,
  changedFiles: sandbox === 'workspace-write' ? ['src/demo-feature.mjs'] : [],
  verification: sandbox === 'workspace-write' ? 'node --test 通过' : '只读审查完成',
  risks: [],
};

emit({
  type: 'item.completed',
  item: { id: 'm1', type: 'agent_message', text: JSON.stringify(structured) },
});
emit({
  type: 'turn.completed',
  usage: {
    input_tokens: 8420,
    cached_input_tokens: 5120,
    cache_write_input_tokens: 0,
    output_tokens: 340,
    reasoning_output_tokens: 90,
  },
});
