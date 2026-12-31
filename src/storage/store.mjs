import { mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CATEGORIES, normalizeCategories } from '../shared/board-shared.mjs';

export const DEFAULT_STATUSES = ['open', 'review', 'coding', 'integration', 'testing', 'release'];

export function emptyStore() {
  return {
    version: 5,
    revision: 0,
    projects: {},
    tasks: {},
    sessions: {},
    sessionPrefs: {},
    rules: {},
    projectRules: {},
    providers: {},
    mcpServers: {},
    agents: {},
    orchestrators: {},
    delegations: {},
    labelColors: {},
    categories: DEFAULT_CATEGORIES.map(c => ({ ...c })),
    workspaceCategories: {},
    workspaceRepos: {},
    statuses: DEFAULT_STATUSES.map(id => ({ id, name: '', color: '' })),
    operations: {},
    merges: {},
    imports: [],
  };
}

export function safeKey(value) {
  if (['__proto__', 'constructor', 'prototype'].includes(value)) throw new Error('不允许的标识符');
  return value;
}

export function parseStore(text) {
  return JSON.parse(text, (key, value) => { safeKey(key); return value; });
}

export function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('台账格式错误');
  if (!Number.isInteger(raw.version) || raw.version < 1 || raw.version > 5) throw new Error('不支持的台账版本');
  const seed = emptyStore();
  for (const field of ['projects', 'tasks', 'sessions', 'sessionPrefs', 'rules', 'projectRules', 'providers', 'mcpServers', 'agents', 'orchestrators', 'delegations', 'labelColors', 'workspaceCategories', 'workspaceRepos', 'operations', 'merges']) {
    if (raw[field] !== undefined && (!raw[field] || typeof raw[field] !== 'object' || Array.isArray(raw[field]))) {
      throw new Error(`台账字段 ${field} 格式错误`);
    }
  }
  const statuses = Array.isArray(raw.statuses) && raw.statuses.length ? raw.statuses : seed.statuses;
  const ids = new Set();
  for (const status of statuses) {
    if (!status || typeof status.id !== 'string' || !status.id.trim() || ids.has(status.id)) {
      throw new Error('台账状态列格式错误');
    }
    safeKey(status.id);
    ids.add(status.id);
  }
  const categories = Array.isArray(raw.categories)
    ? normalizeCategories(raw.categories, { allowEmpty: true })
    : DEFAULT_CATEGORIES.map(c => ({ ...c }));
  const workspaceCategories = {};
  if (raw.workspaceCategories && typeof raw.workspaceCategories === 'object' && !Array.isArray(raw.workspaceCategories)) {
    for (const [wsKey, list] of Object.entries(raw.workspaceCategories)) {
      if (!Array.isArray(list)) continue;
      safeKey(wsKey);
      workspaceCategories[wsKey] = normalizeCategories(list, { allowEmpty: true });
    }
  }
  return { ...seed, ...raw, version: 5, revision: Number.isInteger(raw.revision) ? raw.revision : 0, statuses, categories, workspaceCategories };
}

export class Store {
  constructor(directory = process.env.DEV_EPOCH_WORKBENCH_HOME || join(homedir(), '.dev-epoch-workbench')) {
    this.directory = directory;
    this.file = join(directory, 'store.json');
    this.tail = Promise.resolve();
  }
  read() {
    let text;
    try { text = readFileSync(this.file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return emptyStore(); throw error; }
    try { return normalizeStore(parseStore(text)); }
    catch (error) { throw new Error(`台账无法读取，已停止写入；请从 ${this.file}.bak 恢复。${error.message}`); }
  }
  write(value) {
    mkdirSync(this.directory, { recursive: true });
    const previous = this.read();
    if (value.revision !== previous.revision) throw new Error('台账已更新，请刷新后重试');
    const next = normalizeStore({ ...value, version: 5, revision: previous.revision + 1 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try { writeFileSync(fd, JSON.stringify(next, null, 2), 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
    try { copyFileSync(this.file, `${this.file}.bak`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    renameSync(tmp, this.file);
    value.revision = next.revision;
    return next;
  }
  async exclusive(action) {
    const task = this.tail.then(async () => {
      mkdirSync(this.directory, { recursive: true });
      const lockPath = join(this.directory, 'write.lock');
      const deadline = Date.now() + 15000;
      let lock;
      while (!lock) {
        try { lock = await open(lockPath, 'wx', 0o600); await lock.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() })); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          try {
            const owner = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (Date.now() - owner.at > 30000) {
              try { process.kill(owner.pid, 0); }
              catch (aliveError) { if (aliveError.code === 'ESRCH') { await unlink(lockPath); continue; } }
            }
          } catch { /* Another writer may still be initializing its lock. */ }
          if (Date.now() > deadline) throw new Error('另一个开发迭代进程正在写入台账，请稍后重试');
          await new Promise(resolve => setTimeout(resolve, 40));
        }
      }
      try { return await action(); }
      finally { await lock.close(); await unlink(lockPath); }
    });
    this.tail = task.catch(() => {});
    return task;
  }
  async update(action) {
    return this.exclusive(async () => { const store = this.read(); const result = await action(store); this.write(store); return result; });
  }
}
