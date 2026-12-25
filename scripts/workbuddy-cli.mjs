#!/usr/bin/env node
/**
 * On-demand single-shot CLI adapter for the local `dsh-connect-workbuddy` plugin.
 * Invoked by the Pure-Rust backend ONLY when a WorkBuddy provider is used,
 * exiting immediately after completing the request (zero resident Node daemon).
 */
import {
  testWorkBuddyProvider,
  probeWorkBuddyModel,
  getWorkBuddyCredits,
  chatStreamWorkBuddy,
} from '../src/providers/workbuddy-bridge.mjs';

async function readStdinJson() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const cmd = String(process.argv[2] || '').trim().toLowerCase();

async function main() {
  const input = await readStdinJson();
  if (cmd === 'test') {
    const res = await testWorkBuddyProvider({
      baseUrl: input.baseUrl || 'workbuddy://cn',
      model: input.model || '',
    });
    process.stdout.write(JSON.stringify(res) + '\n');
    return;
  }
  if (cmd === 'probe') {
    const res = await probeWorkBuddyModel({
      baseUrl: input.baseUrl || 'workbuddy://cn',
      model: input.model || '',
      reasoningEffort: input.reasoningEffort || '',
      providerName: input.providerName || '',
    });
    process.stdout.write(JSON.stringify(res) + '\n');
    return;
  }
  if (cmd === 'credits') {
    const res = await getWorkBuddyCredits(input.baseUrl || 'workbuddy://cn');
    process.stdout.write(JSON.stringify({ ok: Boolean(res), credits: res }) + '\n');
    return;
  }
  if (cmd === 'chat') {
    const resp = await chatStreamWorkBuddy({
      baseUrl: input.baseUrl || 'workbuddy://cn',
      body: input.body || {},
    });
    const ct = String(resp.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json') && !ct.includes('text/event-stream')) {
      const data = await resp.json().catch(() => ({}));
      const msg = data?.choices?.[0]?.message || {};
      const chunk = {
        choices: [{
          delta: {
            content: msg.content || '',
            ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
          },
        }],
      };
      process.stdout.write(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (resp.body) {
      const reader = resp.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) {
          process.stdout.write(Buffer.from(value));
        }
      }
    }
    return;
  }
  throw new Error(`Unsupported workbuddy-cli command: ${cmd}`);
}

main()
  .then(() => {
    process.stdout.write('', () => {
      setTimeout(() => process.exit(0), 25).unref();
    });
  })
  .catch(err => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(msg + '\n');
    process.exitCode = 1;
  });
