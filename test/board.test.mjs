import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_CATEGORIES,
  UNCATEGORIZED_ID,
  UNASSIGNED_REPO_ID,
  buildBoardThreads,
  filterBoardThreads,
  formatBoardMarkdown,
  getAllCategoriesForScope,
  getCategories,
  normalizeCategories,
} from '../src/shared/board-shared.mjs';
import { Store } from '../src/storage/store.mjs';
import { EpochService } from '../src/core/service.mjs';

test('board-shared shows forked conversations as independent cards with own category/status, while folding delegations', () => {
  const now = Date.now();
  const store = {
    categories: DEFAULT_CATEGORIES,
    workspaceCategories: {
      'd:/repo/demoapp': [
        { id: 'feature', name: '需求开发', color: '#6366f1' },
        { id: 'billing', name: '开票专项', color: '#ec4899' },
      ],
      'd:/repo/vibe': [
        { id: 'experiment', name: '实验探索', color: '#14b8a6' },
      ],
    },
    projects: {
      'D:\\Repo\\DemoApp': { path: 'D:\\Repo\\DemoApp', name: 'DemoApp', versions: [] },
      'D:\\Repo\\Vibe': { path: 'D:\\Repo\\Vibe', name: 'Vibe', versions: [] },
    },
    tasks: {
      t1: { id: 't1', title: '会员多门店改造' },
    },
    sessions: {
      'agy:local:hub': { project: 'D:\\Repo\\DemoApp', tasks: ['t1'], labels: ['会员'] },
      'agy:local:fork1': { project: 'D:\\Repo\\DemoApp', forkFrom: { sessionId: 'agy:local:hub' } },
      'agy:local:done1': { project: 'D:\\Repo\\Vibe' },
    },
    sessionPrefs: {
      'agy:local:hub': { categories: ['feature', 'incident'], summary: '接口改造完成', tags: ['多门店'] },
      'agy:local:fork1': { category: 'billing', boardStatus: 'inbox', summary: '新需求：开票导出' },
      'agy:local:done1': { category: 'experiment', boardStatus: 'done', summary: '实验完成' },
      'agy:local:archived1': { category: 'feature', archived: true },
      'agy:local:deleted1': { deleted: true },
    },
    delegations: {
      d1: {
        runId: 'd1',
        parentSessionId: 'agy:local:hub',
        childSessionId: 'codex:local:spec1',
        agentName: 'Codex 编码',
        status: 'completed',
        startedAt: new Date(now - 60_000).toISOString(),
        finishedAt: new Date(now - 30_000).toISOString(),
      },
      d2: {
        runId: 'd2',
        parentSessionId: 'agy:local:fork1',
        childSessionId: 'agy:local:spec2',
        agentName: '代码审查',
        status: 'waiting_approval',
        startedAt: new Date(now - 20_000).toISOString(),
      },
    },
  };
  const sessions = [
    { id: 'agy:local:hub', title: '会员分组优化', cwd: 'D:\\Repo\\DemoApp', state: 'idle', createdAt: now - 3600_000, updatedAt: now - 10_000 },
    { id: 'agy:local:fork1', title: '开票记录新需求', cwd: 'D:\\Repo\\DemoApp', state: 'idle', createdAt: now - 1800_000, updatedAt: now - 5_000 },
    { id: 'codex:local:spec1', title: 'Codex 子任务', cwd: 'D:\\Repo\\DemoApp', state: 'idle', createdAt: now - 60_000, updatedAt: now - 30_000 },
    { id: 'agy:local:spec2', title: '审查子任务', cwd: 'D:\\Repo\\DemoApp', state: 'waiting_approval', createdAt: now - 20_000, updatedAt: now - 5_000 },
    { id: 'agy:local:done1', title: '插件实验', cwd: 'D:\\Repo\\Vibe', state: 'idle', createdAt: now - 7200_000, updatedAt: now - 300_000 },
    { id: 'agy:local:archived1', title: '历史告警', cwd: 'D:\\Repo\\DemoApp', state: 'idle', createdAt: now - 90 * 86400_000, updatedAt: now - 90 * 86400_000 },
    { id: 'agy:local:deleted1', title: '已删除对话', cwd: 'D:\\Repo\\DemoApp', state: 'idle', createdAt: now - 1000, updatedAt: now - 1000 },
  ];

  const { threads } = buildBoardThreads({ store, sessions });
  // 4 visible cards: hub, fork1 (independent!), done1, archived1 (specialist delegations stay folded)
  assert.equal(threads.length, 4);

  const hub = threads.find(t => t.id === 'agy:local:hub');
  assert.ok(hub);
  assert.equal(hub.isFork, false);
  assert.equal(hub.forkCount, 1);
  assert.equal(hub.delegationCount, 1, 'Only hub own delegations count on hub');
  assert.equal(hub.boardColumn, 'review', 'Fork delegation must NOT falsely bubble into parent hub');
  assert.equal(hub.category, 'feature');
  assert.deepEqual(hub.categories, ['feature']); // incident filtered out because DemoApp workspaceCategories only has feature & billing

  const fork = threads.find(t => t.id === 'agy:local:fork1');
  assert.ok(fork);
  assert.equal(fork.isFork, true);
  assert.equal(fork.parentSessionId, 'agy:local:hub');
  assert.equal(fork.parentTitle, '会员分组优化');
  assert.equal(fork.category, 'billing');
  assert.equal(fork.categoryMeta.name, '开票专项');
  assert.equal(fork.delegationCount, 1);
  assert.equal(fork.effectiveState, 'waiting_approval');
  assert.equal(fork.boardColumn, 'attention', 'Fork own waiting delegation bubbles onto fork card');
  assert.equal(fork.bubbledFrom, '代码审查');

  const done = threads.find(t => t.id === 'agy:local:done1');
  assert.equal(done.category, 'experiment');
  assert.equal(done.categoryMeta.name, '实验探索');
  assert.equal(done.boardColumn, 'done');
  assert.equal(done.isAutoColumn, false);

  // Scoped categories
  const ftCats = getCategories(store, 'D:\\Repo\\DemoApp');
  assert.deepEqual(ftCats.map(c => c.id), ['feature', 'billing']);
  const vibeCats = getCategories(store, 'D:\\Repo\\Vibe');
  assert.deepEqual(vibeCats.map(c => c.id), ['experiment']);

  // Merged scope tags unique workspace categories
  const allCats = getAllCategoriesForScope(store, sessions, '');
  const billingEntry = allCats.find(c => c.id === 'billing');
  assert.equal(billingEntry.scopeLabel, 'DemoApp');

  // Filtering
  assert.equal(filterBoardThreads(threads, { query: '会员分组优化' }).length, 2, 'Should match hub and its fork via parentTitle');
  assert.equal(filterBoardThreads(threads, { category: 'billing' }).length, 1);
  assert.equal(filterBoardThreads(threads, { workspace: 'D:\\Repo\\DemoApp', showArchived: false }).length, 2);
  assert.equal(filterBoardThreads(threads, { showArchived: true }).length, 4);
  assert.equal(filterBoardThreads(threads, { onlyActive: true }).length, 1);

  const md = formatBoardMarkdown({ title: '发版汇总', threads, categories: allCats, groupBy: 'category' });
  assert.match(md, /## 开票专项 \(1\)/);
  assert.match(md, /分叉自 会员分组优化/);
});

test('normalizeCategories falls back cleanly and rejects invalid entries', () => {
  assert.equal(normalizeCategories([]).length, DEFAULT_CATEGORIES.length);
  assert.deepEqual(normalizeCategories([], { allowEmpty: true }), []);
  const res = normalizeCategories([
    { id: 'uncategorized', name: 'Bad', color: '#000' },
    { id: 'ops', name: '运维巡检', color: '#123456' },
    { id: 'ops', name: '重复', color: '#654321' },
    { id: 'x', name: '坏颜色', color: 'red' },
  ]);
  assert.deepEqual(res, [
    { id: 'ops', name: '运维巡检', color: '#123456' },
    { id: 'x', name: '坏颜色', color: '#6366f1' },
  ]);
});

test('EpochService persists per-workspace /categories CRUD independently and cleans up scoped sessionPrefs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'epoch-board-test-'));
  try {
    const store = new Store(dir);
    const provider = Object.assign(new EventEmitter(), {
      capabilities: { create: true, fork: 'native' },
      list: async () => ({
        sessions: [
          { id: 'agy:local:wsA1', cwd: 'D:\\Work\\Alpha' },
          { id: 'agy:local:wsB1', cwd: 'D:\\Work\\Beta' },
        ],
      }),
      conversation: async id => ({ id, title: 'T', turns: [], messages: [] }),
      statuses: async () => ({}),
      creationProjects: async () => ({ projects: [] }),
      engineStatus: async () => [],
    });
    const service = new EpochService({ storage: store, provider });

    // Add category only to Alpha workspace
    const addA = await service.dispatch('POST', '/categories', {
      action: 'add',
      workspace: 'D:\\Work\\Alpha',
      name: 'Alpha 专属',
      color: '#22c55e',
    });
    const catA = addA.categories.find(c => c.name === 'Alpha 专属');
    assert.ok(catA);

    // Beta still inherits global defaults and doesn't see catA
    const betaCats = getCategories(store.read(), 'D:\\Work\\Beta');
    assert.equal(betaCats.some(c => c.id === catA.id), false);

    // Save same category id on Beta explicitly
    await service.dispatch('POST', '/categories', {
      action: 'add',
      workspace: 'D:\\Work\\Beta',
      id: catA.id,
      name: 'Beta 同名分类',
      color: '#0ea5e9',
    });

    // Multi-label support: add another label and verify a conversation holds both and appears under both filters
    await service.dispatch('POST', '/session/pref', { sessionId: 'agy:local:wsA1', categories: [catA.id, 'feature'], summary: 'A' });
    await service.dispatch('POST', '/session/pref', { sessionId: 'agy:local:wsB1', categories: [catA.id], summary: 'B' });
    assert.deepEqual(store.read().sessionPrefs['agy:local:wsA1'].categories, [catA.id, 'feature']);

    // Remove catA ONLY from Alpha -> removed from wsA1's array (feature preserved!), wsB1 untouched!
    await service.dispatch('POST', '/categories', { action: 'remove', workspace: 'D:\\Work\\Alpha', id: catA.id });
    assert.deepEqual(store.read().sessionPrefs['agy:local:wsA1'].categories, ['feature']);
    assert.deepEqual(store.read().sessionPrefs['agy:local:wsB1'].categories, [catA.id]);

    // Can delete ALL custom categories in a workspace cleanly (0 left, stays empty array)
    for (const c of [...getCategories(store.read(), 'D:\\Work\\Alpha')]) {
      await service.dispatch('POST', '/categories', { action: 'remove', workspace: 'D:\\Work\\Alpha', id: c.id });
    }
    assert.deepEqual(getCategories(store.read(), 'D:\\Work\\Alpha'), []);

    // Reset Alpha restores inheritance from global defaults
    await service.dispatch('POST', '/categories', { action: 'reset', workspace: 'D:\\Work\\Alpha' });
    assert.equal(getCategories(store.read(), 'D:\\Work\\Alpha').length, DEFAULT_CATEGORIES.length);

    // Clearing remaining fields prunes empty sessionPrefs entry
    await service.dispatch('POST', '/session/pref', {
      sessionId: 'agy:local:wsA1',
      categories: [],
      boardStatus: 'auto',
      summary: '',
      tags: [],
    });
    assert.equal(store.read().sessionPrefs['agy:local:wsA1'], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stale running/queued delegations are reconciled on startup and never stick cards in running column', async () => {
  const now = Date.now();
  const sixteenHoursAgo = now - 16 * 3600_000;
  const dir = mkdtempSync(join(tmpdir(), 'epoch-stale-del-'));
  try {
    const store = new Store(dir);
    await store.update(s => {
      s.delegations = {
        d_stale_1: {
          id: 'd_stale_1',
          parentSessionId: 'agy:local:hub1',
          childSessionId: 'codex:local:c1',
          agentName: 'Codex 编码',
          status: 'running',
          startedAt: new Date(sixteenHoursAgo).toISOString(),
        },
        d_stale_2: {
          id: 'd_stale_2',
          parentSessionId: 'agy:local:hub1',
          childSessionId: 'codex:local:c2',
          agentName: '代码审查',
          status: 'queued',
          startedAt: new Date(sixteenHoursAgo).toISOString(),
        },
      };
    });

    // Pure board-shared defense-in-depth when activeDelegationIds is passed
    const { threads } = buildBoardThreads({
      store: store.read(),
      sessions: [
        { id: 'agy:local:hub1', title: '限时活动参与记录优化', state: 'idle', createdAt: sixteenHoursAgo - 3600_000, updatedAt: sixteenHoursAgo },
        { id: 'codex:local:c1', title: '编码', state: 'idle', createdAt: sixteenHoursAgo, updatedAt: now },
      ],
      activeDelegationIds: [],
    });
    assert.equal(threads.length, 1);
    assert.equal(threads[0].boardColumn, 'review', 'Orphaned running/queued delegations must not stick hub in running');
    assert.equal(threads[0].delegationStats.running, 0);
    assert.equal(threads[0].delegationStats.failed, 2);
    assert.equal(threads[0].lastActiveAtMs, sixteenHoursAgo, 'Stale child updatedAt must not bump parent to just now');

    // Service startup reconciliation cleans store.json & state() returns activeDelegationIds: []
    const provider = Object.assign(new EventEmitter(), {
      capabilities: { create: true, fork: 'native' },
      list: async () => ({ sessions: [] }),
      conversation: async id => ({ id, title: 'T', turns: [], messages: [] }),
      statuses: async () => ({}),
      creationProjects: async () => ({ projects: [] }),
      engineStatus: async () => [],
    });
    const service = new EpochService({ storage: store, provider });
    await service.orchestrator.reconcileStaleDelegations();
    const state = await service.state();
    assert.deepEqual(state.activeDelegationIds, []);
    assert.equal(state.store.delegations.d_stale_1.status, 'failed');
    assert.equal(state.store.delegations.d_stale_2.status, 'failed');
    assert.equal(state.store.delegations.d_stale_1.staleReconciled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace sub-repos support auto git scan, manual add/remove, multi-select filtering, and groupBy repo markdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'epoch-repo-test-'));
  const ws = join(dir, 'FreeTee');
  mkdirSync(join(ws, 'freetee_service', '.git'), { recursive: true });
  mkdirSync(join(ws, 'freetee_app', '.git'), { recursive: true });
  mkdirSync(join(ws, 'outputs'), { recursive: true }); // ignored non-git dir
  try {
    const store = new Store(join(dir, 'data'));
    const provider = Object.assign(new EventEmitter(), {
      capabilities: { create: true, fork: 'native' },
      list: async () => ({
        sessions: [
          { id: 'agy:local:r1', title: '跨仓接口联调', cwd: ws, state: 'idle' },
          { id: 'agy:local:r2', title: '纯后端排障', cwd: ws, state: 'idle' },
          { id: 'agy:local:r3', title: '未分配对话', cwd: ws, state: 'idle' },
        ],
      }),
      conversation: async id => ({ id, title: 'T', turns: [], messages: [] }),
      statuses: async () => ({}),
      creationProjects: async () => ({ projects: [] }),
      engineStatus: async () => [],
    });
    const service = new EpochService({ storage: store, provider });

    // Auto-scan detects only .git subdirectories
    const scanRes = await service.dispatch('POST', '/workspace/repos', { action: 'scan', workspace: ws });
    assert.deepEqual(scanRes.repos.map(r => r.name), ['freetee_app', 'freetee_service']);

    // Manual module add
    const addRes = await service.dispatch('POST', '/workspace/repos', { action: 'add', workspace: ws, name: '公共配置' });
    assert.ok(addRes.repos.some(r => r.name === '公共配置' && r.source === 'manual'));

    // Multi-select repos persisted on sessionPrefs
    await service.dispatch('POST', '/session/pref', {
      sessionId: 'agy:local:r1',
      repos: ['freetee_service', 'freetee_app', 'freetee_service'],
    });
    await service.dispatch('POST', '/session/pref', {
      sessionId: 'agy:local:r2',
      repos: ['freetee_service'],
    });

    const { threads } = buildBoardThreads({
      store: store.read(),
      sessions: (await provider.list()).sessions,
      workspace: ws,
    });
    assert.equal(filterBoardThreads(threads, { repo: 'freetee_service' }).length, 2);
    assert.equal(filterBoardThreads(threads, { repo: 'freetee_app' }).length, 1);
    assert.equal(filterBoardThreads(threads, { repo: UNASSIGNED_REPO_ID }).length, 1);
    assert.equal(filterBoardThreads(threads, { query: 'freetee_app' }).length, 1);

    const md = formatBoardMarkdown({ title: 'FreeTee', threads, groupBy: 'repo' });
    assert.match(md, /## freetee_app \(1\)/);
    assert.match(md, /## freetee_service \(2\)/);
    assert.match(md, /## 未指定仓库 \(1\)/);

    // Removing a repo clears it only from sessions in that workspace
    await service.dispatch('POST', '/workspace/repos', { action: 'remove', workspace: ws, name: 'freetee_app' });
    assert.deepEqual(store.read().sessionPrefs['agy:local:r1'].repos, ['freetee_service']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('board workspace filtering prefers explicit binding.project over stale host session.cwd', () => {
  const { threads } = buildBoardThreads({
    store: {
      projects: {
        'D:\\Workspace\\DemoApp': { path: 'D:\\Workspace\\DemoApp', name: 'DemoApp' },
      },
      sessions: {
        'agy:local:migrated1': { project: 'D:\\Workspace\\DemoApp' },
        'agy:local:other1': { project: 'D:\\Workspace\\Sandbox' },
      },
    },
    sessions: [
      { id: 'agy:local:migrated1', title: '旧目录迁移会话', cwd: 'D:\\Workspace\\Legacy\\DemoApp', state: 'idle', createdAt: 1000, updatedAt: 2000 },
      { id: 'agy:local:other1', title: '其他项目会话', cwd: 'D:\\Workspace\\Sandbox', state: 'idle', createdAt: 1000, updatedAt: 2000 },
    ],
    workspace: 'D:\\Workspace\\DemoApp',
  });
  const filtered = filterBoardThreads(threads, { workspace: 'D:\\Workspace\\DemoApp' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'agy:local:migrated1');
  assert.equal(filtered[0].cwd, 'D:\\Workspace\\DemoApp');
  assert.equal(filtered[0].workspaceName, 'DemoApp');
});
