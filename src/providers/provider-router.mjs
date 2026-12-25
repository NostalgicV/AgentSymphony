import { EventEmitter } from 'node:events';
import { providerOf } from '../shared/session-id.mjs';

export class ProviderRouter extends EventEmitter {
  constructor({ agy, openai = null, codex = null } = {}) {
    super();
    if (!agy) throw new Error('ProviderRouter requires agy runtime');
    this.agy = agy;
    this.openai = openai;
    this.codex = codex;

    const forward = ev => this.emit('event', ev);
    this._forward = forward;
    this.agy.on('event', forward);
    this.openai?.on('event', forward);
    this.codex?.on('event', forward);
  }

  get capabilities() {
    return this.agy.capabilities;
  }

  setBridgeEndpoint(endpoint) {
    this.agy.setBridgeEndpoint?.(endpoint);
  }

  warmStart() {
    return this.agy.warmStart?.();
  }

  async engineStatus() {
    const base = await (this.agy.engineStatus?.() ?? []);
    const out = [...base];
    if (this.codex) {
      out.push(this.codex.detectStatus());
    }
    if (this.openai) {
      const store = this.openai.storage?.read();
      const providers = Object.values(store?.providers || {});
      out.push({
        engine: 'openai',
        name: 'OpenAI 兼容 API',
        connected: providers.length > 0,
        available: providers.length > 0,
        count: providers.length,
        version: providers.length ? `${providers.length} 个供应商` : '未配置',
      });
    }
    return out;
  }

  reconnect() {
    return this.agy.reconnect?.() ?? { ok: true };
  }

  async list(opts = {}) {
    const agyRes = await this.agy.list(opts);
    const oaiSessions = this.openai ? this.openai.listSessions() : [];
    const cdxSessions = this.codex ? this.codex.listSessions() : [];
    const merged = [...agyRes.sessions, ...oaiSessions, ...cdxSessions]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { ...agyRes, sessions: merged };
  }

  activeTurnIdFor(sessionId) {
    const p = providerOf(sessionId || '');
    if (p === 'openai' && this.openai) return this.openai.activeTurnIdFor?.(sessionId) || '';
    if (p === 'agy') return this.agy.activeTurnIdFor?.(sessionId) || '';
    return '';
  }

  async statuses(ids = []) {
    const agyIds = [];
    const out = {};
    const now = Date.now();
    for (const id of ids) {
      const p = providerOf(id);
      if (p === 'openai' && this.openai) {
        const st = this.openai.statusFor(id);
        out[id] = { state: st, nativeStatus: st, activeFlags: [], checkedAt: now, source: 'openai' };
      } else if (p === 'codex' && this.codex) {
        const st = this.codex.statusFor(id);
        out[id] = { state: st, nativeStatus: st, activeFlags: [], checkedAt: now, source: 'codex' };
      } else {
        agyIds.push(id);
      }
    }
    if (agyIds.length) {
      const res = await this.agy.statuses(agyIds);
      Object.assign(out, res.statuses || {});
    }
    return { statuses: out, checkedAt: now, pollAfterMs: 3000 };
  }

  creationProjects(id) {
    return this.agy.creationProjects(id);
  }

  validateCreate(opts) {
    if (opts?.engine === 'openai') return;
    return this.agy.validateCreate?.(opts);
  }

  create(opts = {}) {
    if (opts.engine === 'openai') {
      if (!this.openai) throw new Error('OpenAI 兼容运行时未启用');
      return this.openai.create(opts);
    }
    return this.agy.create(opts);
  }

  fork(opts = {}) {
    const p = providerOf(opts.sessionId || '');
    if (p !== 'agy') throw new Error('仅 Antigravity 会话支持原生分叉，请使用历史分叉或合并上下文');
    return this.agy.fork(opts);
  }

  conversation(id, hint) {
    const p = providerOf(id);
    if (p === 'openai' && this.openai) return this.openai.conversation(id);
    if (p === 'codex' && this.codex) return this.codex.conversation(id);
    return this.agy.conversation(id, hint);
  }

  sendPrompt(body) {
    const p = providerOf(body.sessionId || '');
    if (p === 'openai' && this.openai) return this.openai.sendPrompt(body);
    if (p === 'codex') throw new Error('Phase 1 中 Codex 专精会话为只读历史记录；如需继续任务请回到中枢对话再次委派');
    return this.agy.sendPrompt(body);
  }

  interrupt(sessionId) {
    const p = providerOf(sessionId || '');
    if (p === 'openai' && this.openai) return this.openai.interrupt(sessionId);
    if (p === 'codex' && this.codex) return this.codex.interrupt(sessionId);
    return this.agy.interrupt(sessionId);
  }

  cancelQueuedPrompt(sessionId, queueId) {
    const p = providerOf(sessionId || '');
    if (p === 'openai' && this.openai) return this.openai.cancelQueuedPrompt(sessionId, queueId);
    return this.agy.cancelQueuedPrompt ? this.agy.cancelQueuedPrompt(sessionId, queueId) : { ok: false };
  }

  promoteQueuedPrompt(sessionId, queueId) {
    const p = providerOf(sessionId || '');
    if (p === 'openai' && this.openai) return this.openai.promoteQueuedPrompt(sessionId, queueId);
    return this.agy.promoteQueuedPrompt ? this.agy.promoteQueuedPrompt(sessionId, queueId) : { ok: false };
  }

  async rename(sessionId, title) {
    const p = providerOf(sessionId || '');
    if (p === 'openai' && this.openai) return this.openai.rename(sessionId, title);
    if (p === 'codex' && this.codex) return this.codex.rename(sessionId, title);
    return this.agy.rename(sessionId, title);
  }

  async deleteSession(sessionId) {
    const p = providerOf(sessionId || '');
    if (p === 'openai' && this.openai) return this.openai.deleteSession(sessionId);
    if (p === 'codex' && this.codex) return this.codex.deleteSession(sessionId);
    return this.agy.deleteSession ? this.agy.deleteSession(sessionId) : { ok: true, deletedId: sessionId };
  }

  setModel(body) {
    const p = providerOf(body.sessionId || '');
    if (p === 'openai' && this.openai) return this.openai.setModel(body);
    return this.agy.setModel ? this.agy.setModel(body) : { ok: false };
  }

  respondApproval(body) {
    return this.agy.respondApproval(body);
  }

  respondQuestion(body) {
    return this.agy.respondQuestion(body);
  }

  askInteractiveQuestion(body) {
    return this.agy.askInteractiveQuestion?.(body);
  }

  pendingApprovalsFor() {
    return this.agy.pendingApprovalsFor?.() || [];
  }

  pendingQuestionsFor() {
    return this.agy.pendingQuestionsFor?.() || [];
  }

  verifyVisible(id) {
    const p = providerOf(id || '');
    if (p !== 'agy') return;
    return this.agy.verifyVisible?.(id);
  }

  close() {
    this.agy.off('event', this._forward);
    this.openai?.off('event', this._forward);
    this.codex?.off('event', this._forward);
    this.agy.close?.();
    this.openai?.close?.();
    this.codex?.close?.();
  }
}
