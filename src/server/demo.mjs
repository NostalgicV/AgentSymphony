import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, basename } from 'node:path';
import { Store } from '../storage/store.mjs';
import { EpochService } from '../core/service.mjs';
import { makeSessionKey } from '../shared/session-id.mjs';

export class DemoAgyRuntime extends EventEmitter {
  constructor(workspacePath) {
    super();
    this.workspacePath = workspacePath;
    this.pendingApprovals = new Map();
    const s1 = makeSessionKey('agy', 'demo-arch-001');
    const s2 = makeSessionKey('agy', 'demo-impl-002');
    this.models = {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
      ],
    };
    this.modes = {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default', description: '编辑与命令前询问确认' },
        { id: 'accept-edits', name: 'Accept edits', description: '自动允许工作区文件编辑' },
        { id: 'plan', name: 'Plan', description: '先规划再执行' },
      ],
    };
    this.sessions = new Map([
      [s1, {
        id: s1, ref: { provider: 'agy', hostId: 'local', nativeId: 'demo-arch-001' },
        cwd: workspacePath, title: '架构设计：ACP 双通道与审批状态机',
        createdAt: Date.now() - 3600000, updatedAt: Date.now() - 600000, state: 'idle',
        turns: [
          { id: 'turn-1', status: 'completed', startedAt: new Date(Date.now() - 3600000).toISOString() },
          { id: 'turn-2', status: 'completed', startedAt: new Date(Date.now() - 1800000).toISOString() },
        ],
        messages: [
          { seq: 1, itemId: 'm1', turnId: 'turn-1', turnStatus: 'completed', role: 'user', text: '梳理 agy acp 的会话状态机和审批回调流程。', time: new Date(Date.now() - 3600000).toISOString(), canFork: true },
          { seq: 2, itemId: 'm2', turnId: 'turn-1', turnStatus: 'completed', role: 'assistant', thinking: '分析 ACP JSON-RPC 2.0 双向消息与 session/request_permission 结构。', text: '建议将状态收敛为 `running`、`waiting_approval`、`idle` 与 `error`，并通过 WebSocket 实时广播到画布与看板。', time: new Date(Date.now() - 3500000).toISOString(), canFork: true },
          { seq: 3, itemId: 'm3', turnId: 'turn-2', turnStatus: 'completed', role: 'user', text: '历史轮次分叉如何兼容？', time: new Date(Date.now() - 1800000).toISOString(), canFork: true },
          { seq: 4, itemId: 'm4', turnId: 'turn-2', turnStatus: 'completed', role: 'assistant', text: '最新轮直接调用原生 `session/fork`，历史较早轮次自动走单来源快照软分叉。', time: new Date(Date.now() - 1700000).toISOString(), canFork: true },
        ],
      }],
      [s2, {
        id: s2, ref: { provider: 'agy', hostId: 'local', nativeId: 'demo-impl-002' },
        cwd: workspacePath, title: '实现：WebSocket 实时流与看板联动',
        createdAt: Date.now() - 1200000, updatedAt: Date.now() - 300000, state: 'idle',
        turns: [{ id: 'turn-1', status: 'completed', startedAt: new Date(Date.now() - 1200000).toISOString() }],
        messages: [
          { seq: 1, itemId: 'm1', turnId: 'turn-1', turnStatus: 'completed', role: 'user', text: '帮我把审批状态接到看板卡片上。', time: new Date(Date.now() - 1200000).toISOString(), canFork: true },
          { seq: 2, itemId: 'm2', turnId: 'turn-1', turnStatus: 'completed', role: 'assistant', text: '已接入 `/ws` 状态广播，当任意会话进入 `waiting_approval` 时，看板与侧栏都会高亮提醒。', time: new Date(Date.now() - 1100000).toISOString(), canFork: true },
        ],
      }],
    ]);
  }

  get capabilities() {
    return { provider: 'agy', hostId: 'local', list: true, read: true, create: true, rename: true, fork: 'hybrid', open: 'native', liveStatus: true, initialMessageRequired: false, chat: true };
  }

  pendingApprovalsFor(sessionKey) {
    return [...this.pendingApprovals.values()].filter(a => !sessionKey || a.sessionId === sessionKey).map(({ resolve: _r, ...p }) => p);
  }

  pendingQuestionsFor() {
    return [];
  }

  async engineStatus() {
    return [{ id: 'agy', name: 'Antigravity CLI (Demo)', connected: true, version: 'demo-1.5.29', error: null, capabilities: this.capabilities, models: this.models.availableModels, modes: this.modes.availableModes, pendingApprovals: this.pendingApprovals.size }];
  }

  async list() {
    return { sessions: [...this.sessions.values()].map(({ messages: _m, turns: _t, ...s }) => ({ ...s, persisted: true, checkedAt: Date.now() })), partial: false, warning: null };
  }

  async statuses(keys) {
    const now = Date.now();
    return { statuses: Object.fromEntries(keys.map(k => [k, { state: this.sessions.get(k)?.state || 'unknown', checkedAt: now, source: 'demo' }])), checkedAt: now, pollAfterMs: 3000 };
  }

  async conversation(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error('会话不存在');
    const models = structuredClone(s.models || this.models);
    const modes = structuredClone(s.modes || this.modes);
    return { ...s, provider: 'agy', models, modes, pendingApprovals: this.pendingApprovalsFor(id), inheritedEventCount: 0, capturedThroughSeq: s.messages.length, partial: false, warning: null };
  }

  async creationProjects(cwd) {
    if (!cwd || !isAbsolute(cwd)) return { requestedPath: cwd || '', projects: [], matchedProjectId: null, canCreate: false, message: '请提供工作区绝对路径' };
    const exists = await stat(cwd).then(s => s.isDirectory(), () => false);
    return { requestedPath: cwd, projects: [{ projectId: this.workspacePath, label: basename(this.workspacePath), path: this.workspacePath, directoryExists: true }], matchedProjectId: exists ? cwd : null, canCreate: exists, message: exists ? `工作区可用：${cwd}` : `目录不存在：${cwd}` };
  }

  async create({ cwd, prompt = '', title = '', attachments = [] }) {
    const nativeId = `demo-${randomUUID().slice(0, 8)}`;
    const id = makeSessionKey('agy', nativeId);
    const rec = { id, ref: { provider: 'agy', hostId: 'local', nativeId }, cwd, title: title.trim() || '新演示会话', createdAt: Date.now(), updatedAt: Date.now(), state: 'idle', turns: [], messages: [] };
    this.sessions.set(id, rec);
    if (prompt.trim() || attachments.length) await this.sendPrompt({ sessionId: id, prompt: prompt.trim() || '（已发送附件）' });
    return id;
  }

  async fork({ sessionId, title = '' }) {
    const parent = this.sessions.get(sessionId);
    if (!parent) throw new Error('父会话不存在');
    const nativeId = `fork-${randomUUID().slice(0, 8)}`;
    const id = makeSessionKey('agy', nativeId);
    this.sessions.set(id, { ...structuredClone(parent), id, ref: { provider: 'agy', hostId: 'local', nativeId }, title: title.trim() || `${parent.title} · 分支`, createdAt: Date.now(), updatedAt: Date.now(), state: 'idle' });
    return id;
  }

  async rename(id, title) {
    const s = this.sessions.get(id);
    if (s) s.title = title.trim();
    return title.trim();
  }

  async deleteSession(id) {
    this.sessions.delete(id);
    return { ok: true, deletedId: id };
  }

  async setModel({ sessionId, configId = 'model', value }) {
    const s = sessionId ? this.sessions.get(sessionId) : null;
    if (s) {
      s.models = structuredClone(s.models || this.models);
      s.modes = structuredClone(s.modes || this.modes);
      if (configId === 'mode') s.modes.currentModeId = value;
      else if (configId === 'model') s.models.currentModelId = value;
      return { ok: true, models: structuredClone(s.models), modes: structuredClone(s.modes) };
    }
    if (configId === 'mode') this.modes.currentModeId = value;
    else this.models.currentModelId = value;
    return { ok: true, models: structuredClone(this.models), modes: structuredClone(this.modes) };
  }

  async sendPrompt({ sessionId, prompt }) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error('会话不存在');
    const turnId = `turn-${s.turns.length + 1}`;
    const turn = { id: turnId, status: 'inProgress', startedAt: new Date().toISOString() };
    s.turns.push(turn);
    const userMsg = { seq: s.messages.length + 1, itemId: `${turnId}-u`, turnId, turnStatus: 'inProgress', role: 'user', text: prompt.trim(), time: turn.startedAt, canFork: false };
    s.messages.push(userMsg);
    s.state = 'running';
    this.emit('event', { type: 'session.status', sessionId: idOr(s), state: 'running', checkedAt: Date.now() });
    this.emit('event', { type: 'chat.turn_start', sessionId: idOr(s), turnId, userMessage: userMsg });

    const assistantMsg = { seq: s.messages.length + 1, itemId: `${turnId}-a`, turnId, turnStatus: 'inProgress', role: 'assistant', text: '', thinking: '', toolCalls: [], time: new Date().toISOString(), canFork: false };
    s.messages.push(assistantMsg);

    const needsApproval = /审批|命令|approve|run/i.test(prompt);
    void (async () => {
      await delay(60);
      assistantMsg.thinking = '正在分析需求并准备回复…';
      this.emit('event', { type: 'chat.delta', sessionId: s.id, turnId, itemId: assistantMsg.itemId, role: 'assistant', channel: 'thinking', text: assistantMsg.thinking });
      if (needsApproval) {
        const requestId = randomUUID();
        const approval = {
          requestId, sessionId: s.id, title: '执行终端命令：npm test', kind: 'execute',
          detail: 'npm test',
          options: [
            { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
            { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
          ],
          createdAt: new Date().toISOString(),
        };
        s.state = 'waiting_approval';
        this.emit('event', { type: 'session.status', sessionId: s.id, state: 'waiting_approval', detail: approval.title, checkedAt: Date.now() });
        const decision = await new Promise(resolve => {
          this.pendingApprovals.set(requestId, { ...approval, resolve });
          this.emit('event', { type: 'chat.approval_request', approval });
        });
        const toolCall = { callId: `tc-${turnId}`, name: 'run_command', title: '执行终端命令：npm test', status: decision.outcome === 'selected' && decision.optionId === 'allow_once' ? 'completed' : 'failed', input: { command: 'npm test' }, output: decision.optionId === 'allow_once' ? 'All tests passed' : '用户拒绝执行' };
        assistantMsg.toolCalls.push(toolCall);
        this.emit('event', { type: 'chat.tool_call', sessionId: s.id, turnId, toolCall });
      }
      await delay(60);
      const reply = `已收到消息：「${prompt.trim()}」。演示流式回复完成。`;
      assistantMsg.text = reply;
      this.emit('event', { type: 'chat.delta', sessionId: s.id, turnId, itemId: assistantMsg.itemId, role: 'assistant', channel: 'text', text: reply });
      turn.status = 'completed';
      userMsg.turnStatus = 'completed'; userMsg.canFork = true;
      assistantMsg.turnStatus = 'completed'; assistantMsg.canFork = true;
      s.state = 'idle';
      this.emit('event', { type: 'session.status', sessionId: s.id, state: 'idle', checkedAt: Date.now() });
      this.emit('event', { type: 'chat.turn_end', sessionId: s.id, turnId, status: 'completed' });
    })();

    return { ok: true, sessionId: s.id, turnId, userMessage: userMsg };
  }

  async respondApproval({ requestId, optionId, cancelled }) {
    const item = this.pendingApprovals.get(requestId);
    if (!item) throw new Error('权限请求已过期');
    this.pendingApprovals.delete(requestId);
    const outcome = cancelled || !optionId ? { outcome: 'cancelled' } : { outcome: 'selected', optionId };
    const s = this.sessions.get(item.sessionId);
    if (s) { s.state = 'running'; this.emit('event', { type: 'session.status', sessionId: s.id, state: 'running', checkedAt: Date.now() }); }
    this.emit('event', { type: 'chat.approval_resolved', sessionId: item.sessionId, requestId, outcome });
    item.resolve(outcome);
    return { ok: true, requestId, outcome };
  }

  async interrupt(sessionId) {
    const s = this.sessions.get(sessionId);
    if (s) { s.state = 'idle'; this.emit('event', { type: 'session.status', sessionId: s.id, state: 'idle', checkedAt: Date.now() }); }
    return { ok: true, sessionId };
  }
}

const idOr = s => s.id;
const delay = ms => new Promise(r => setTimeout(r, ms));

export async function createDemoService(directory) {
  mkdirSync(directory, { recursive: true });
  const storage = new Store(directory);
  const provider = new DemoAgyRuntime(process.cwd());
  const service = new EpochService({ storage, provider });
  const current = storage.read();
  if (!Object.keys(current.projects).length) {
    const project = process.cwd();
    await service.dispatch('POST', '/version', { project, id: 'v0.1', name: '工作台首版', status: 'active' });
    const t1 = await service.dispatch('POST', '/task', { project, version: 'v0.1', title: '打通 agy acp 实时流与审批栏', status: 'coding', labels: ['ACP', '核心'] });
    await service.dispatch('POST', '/task', { project, version: 'v0.1', title: '迁移关系画布与跨会话合并', status: 'review', labels: ['UI'] });
    await service.dispatch('POST', '/bind', { sessionId: makeSessionKey('agy', 'demo-arch-001'), project, versions: ['v0.1'], tasks: [t1.task.id], labels: ['ACP', '设计'] });
    await service.dispatch('POST', '/bind', { sessionId: makeSessionKey('agy', 'demo-impl-002'), project, versions: ['v0.1'], tasks: [t1.task.id], labels: ['核心'] });
  }
  return service;
}
