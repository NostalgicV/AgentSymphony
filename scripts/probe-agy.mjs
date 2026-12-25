import { spawn, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { jsonlLines } from '../src/providers/jsonl.mjs';

function resolveAgyBin() {
  if (process.env.DEV_EPOCH_AGY_BIN) return process.env.DEV_EPOCH_AGY_BIN;
  const home = homedir();
  const candidates = [
    join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
    join(home, '.local', 'bin', 'agy.exe'),
    join(home, '.local', 'bin', 'agy.cmd'),
    join(home, '.antigravity', 'bin', 'agy.exe'),
    join(home, 'AppData', 'Local', 'Programs', 'antigravity', 'agy.exe'),
    join(home, 'AppData', 'Local', 'antigravity', 'agy.exe'),
    join(home, 'AppData', 'Local', 'Antigravity', 'bin', 'agy.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'agy';
}

function runSync(bin, args) {
  const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return {
    status: r.status,
    error: r.error ? String(r.error.message || r.error) : null,
    stdout: (r.stdout || '').trim().slice(0, 2000),
    stderr: (r.stderr || '').trim().slice(0, 2000),
  };
}

class AcpProbeClient {
  constructor(bin, args = ['acp'], timeout = 15000) {
    this.bin = bin;
    this.args = args;
    this.timeout = timeout;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.stderr = '';
  }

  start() {
    this.child = spawn(this.bin, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: this.bin.endsWith('.cmd') || this.bin.endsWith('.bat'),
    });
    this.child.stderr.on('data', chunk => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-4000);
    });
    this.child.on('error', err => this.failAll(err));
    this.child.on('exit', code => this.failAll(new Error(`agy acp exited with code ${code}`)));
    this.reader = (async () => {
      for await (const line of jsonlLines(this.child.stdout)) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const item = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(Object.assign(new Error(msg.error.message || 'ACP error'), { code: msg.error.code, data: msg.error.data }));
          else item.resolve(msg.result);
        } else {
          this.notifications.push(msg);
        }
      }
    })().catch(err => this.failAll(err));
  }

  request(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  failAll(err) {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(err);
    }
    this.pending.clear();
  }

  close() {
    try { this.child?.stdin.end(); } catch {}
    try { this.child?.kill(); } catch {}
    this.failAll(new Error('probe closed'));
  }
}

const bin = resolveAgyBin();
const report = {
  checkedAt: new Date().toISOString(),
  bin,
  version: runSync(bin, ['--version']),
  acpHelp: runSync(bin, ['acp', '--help']),
  acpInitialize: null,
  readOnlyChecks: {},
  cliConfigDirExists: existsSync(join(homedir(), '.gemini', 'antigravity-cli')),
  stderr: '',
  mutations: 'not performed',
};

if (report.version.status === 0) {
  const client = new AcpProbeClient(bin, ['acp']);
  try {
    client.start();
    const init = await client.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'dev-epoch-workbench-probe', title: 'Dev Epoch Probe', version: '0.1.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
    report.acpInitialize = { ok: true, result: init };

    for (const [label, method, params] of [
      ['session/list', 'session/list', {}],
      ['unstable_listSessions', 'session/list', { cwd: process.cwd() }],
    ]) {
      try {
        const res = await client.request(method, params);
        report.readOnlyChecks[label] = { ok: true, keys: Object.keys(res || {}), sampleCount: Array.isArray(res?.sessions) ? res.sessions.length : null, rawPreview: JSON.stringify(res).slice(0, 600) };
      } catch (err) {
        report.readOnlyChecks[label] = { ok: false, code: err.code ?? null, message: err.message };
      }
    }
    report.notifications = client.notifications.slice(0, 10);
  } catch (err) {
    report.acpInitialize = { ok: false, code: err.code ?? null, message: err.message };
  } finally {
    report.stderr = client.stderr;
    client.close();
  }
}

await mkdir(new URL('../artifacts/', import.meta.url), { recursive: true });
const outPath = new URL('../artifacts/capabilities-agy.json', import.meta.url);
await writeFile(outPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
