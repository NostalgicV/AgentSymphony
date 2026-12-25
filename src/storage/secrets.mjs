import { mkdirSync, readFileSync, writeFileSync, renameSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function maskSecret(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

export class SecretsStore {
  constructor(directory = process.env.DEV_EPOCH_WORKBENCH_HOME || join(homedir(), '.dev-epoch-workbench')) {
    this.directory = directory;
    this.file = join(directory, 'secrets.json');
  }

  _readAll() {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (err) {
      if (err?.code === 'ENOENT') return {};
      return {};
    }
  }

  _writeAll(obj) {
    mkdirSync(this.directory, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(obj, null, 2), 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }

  get(key) {
    if (!key) return '';
    const all = this._readAll();
    const val = all[key];
    return typeof val === 'string' ? val : '';
  }

  has(key) {
    return Boolean(this.get(key));
  }

  masked(key) {
    return maskSecret(this.get(key));
  }

  set(key, value) {
    if (!key) return;
    const all = this._readAll();
    const clean = String(value ?? '').trim();
    if (!clean) delete all[key];
    else all[key] = clean;
    this._writeAll(all);
  }

  delete(key) {
    if (!key) return;
    const all = this._readAll();
    if (Object.hasOwn(all, key)) {
      delete all[key];
      this._writeAll(all);
    }
  }

  deletePrefix(prefix) {
    if (!prefix) return;
    const all = this._readAll();
    let changed = false;
    for (const k of Object.keys(all)) {
      if (k.startsWith(prefix)) {
        delete all[k];
        changed = true;
      }
    }
    if (changed) this._writeAll(all);
  }
}
