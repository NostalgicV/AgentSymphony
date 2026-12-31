import { randomUUID, createHash } from 'node:crypto';
import { readFile, writeFile, copyFile, mkdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32, isAbsolute, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCore } from './ledger.mjs';
import { Store, parseStore, normalizeStore, safeKey } from '../storage/store.mjs';
import { SecretsStore } from '../storage/secrets.mjs';
import { parseSessionKey, isLiveSessionKey, DEFAULT_PROVIDER } from '../shared/session-id.mjs';
import { applyConfigPrefsOverlay, sanitizeConfigPrefs } from '../shared/session-config.mjs';
import { ContextMerge } from './context-merge.mjs';
import { mergePrompt } from './merge-prompt.mjs';
import { labelUnion, inheritedMergeLabels } from './merge-labels.mjs';
import { readdirSync } from 'node:fs';
import { DEFAULT_CATEGORIES, UNCATEGORIZED_ID, UNASSIGNED_REPO_ID, VALID_MANUAL_BOARD_STATUSES, cleanCategoryIds, cleanTags, cleanRepos, normalizeCategories, workspaceCategoryKey } from '../shared/board-shared.mjs';
import { listWorkspaceFiles, getWorkspaceDiff, revertWorkspaceFile, previewLocalPath } from './workspace-tools.mjs';
import {
  BUILTIN_PRESETS,
  RULE_FILE_MAX_BYTES,
  RULES_BUDGET_TOKENS,
  normalizeRuleInput,
  normalizeProjectPathKey,
  resolveProjectActiveRules,
  syncProjectRulesToWorkspace,
  buildSessionRulesResource,
} from './rules-sync.mjs';
import {
  McpClientPool,
  mcpEnvSecretKey,
  normalizeMcpServerInput,
  parseStandardMcpJson,
  parseCodexTomlMcpServers,
  defaultCodexConfigPath,
} from './mcp-client-pool.mjs';
import {
  OpenAiCompatRuntime,
  providerSecretKey,
  testOpenAiProvider,
  probeOpenAiModel,
  normalizeApiFormat,
  normalizeCustomHeaders,
} from '../providers/openai-compat-runtime.mjs';
import { CodexWorkerRunner } from '../providers/codex-worker-runner.mjs';
import { ProviderRouter } from '../providers/provider-router.mjs';
import {
  OrchestratorEngine,
  normalizeAgentInput,
  normalizeOrchestratorInput,
  resolveEffectiveOrchestrator,
} from './orchestrator.mjs';
import {
  BUILTIN_SPECIALIST_PRESETS,
  BUILTIN_ORCHESTRATOR_PRESETS,
  PROVIDER_TEMPLATES,
  ORCHESTRATOR_INTENSITY_META,
  ORCHESTRATOR_TASK_META,
  buildOrchestratorHubGuide,
} from '../shared/orchestrator-shared.mjs';

export class EpochService {
  constructor({ storage = new Store(), provider, codexCommand = '', codexArgsPrefix = [] } = {}) {
    if (!provider) throw new Error('EpochService requires a runtime provider');
    this.storage = storage;
    this.secrets = new SecretsStore(storage.directory);
    this.mcpPool = new McpClientPool({ secrets: this.secrets });

    if (provider instanceof ProviderRouter) {
      this.provider = provider;
    } else {
      const openai = new OpenAiCompatRuntime({
        storage,
        secrets: this.secrets,
        mcpPool: this.mcpPool,
        storageDir: storage.directory,
      });
      const codex = new CodexWorkerRunner({
        command: codexCommand,
        argsPrefix: codexArgsPrefix,
        storage,
        secrets: this.secrets,
        storageDir: storage.directory,
      });
      this.provider = new ProviderRouter({ agy: provider, openai, codex });
    }

    this.core = createCore(storage, this.provider);
    this.merges = new ContextMerge({ storage, provider: this.provider });
    this.orchestrator = new OrchestratorEngine({ storage, router: this.provider, mcpPool: this.mcpPool });
    this.orchestrator.on('event', ev => this.provider.emit('event', ev));
    void this.orchestrator.reconcileStaleDelegations().catch(() => {});
    this.provider.openai?.setOrchestratorHooks({
      listSpecialists: (sid, allowed, orchId) => this.orchestrator.listSpecialists(sid, allowed, orchId),
      delegateTask: opts => this.orchestrator.delegateTask(opts),
      waitDelegation: opts => this.orchestrator.waitDelegation(opts),
      buildHubGuide: (sid, orchId, allowed) => this.orchestrator.buildHubGuideForSession(sid, orchId, allowed),
    });
    this.provider.openai?.setQuestionHandler(body => {
      if (!this.provider.askInteractiveQuestion) throw new Error('当前运行时不支持交互式提问');
      return this.provider.askInteractiveQuestion(body);
    });
    this.provider.agy?.setSessionMetaLookup?.(sid => this.storage.read().sessions?.[sid] || null);
    this.provider.agy?.setSessionConfigLookup?.(sid => this.storage.read().sessionPrefs?.[sid]?.config || null);
    this.provider.agy?.setSessionTitleLookup?.(sid => this.storage.read().sessionPrefs?.[sid]?.title || '');
  }

  async state({ fresh = false } = {}) {
    const store = this.storage.read();
    let catalog;
    try { catalog = await this.provider.list({ force: fresh }); }
    catch (error) { catalog = { sessions: [], warning: `暂时无法连接 Antigravity CLI：${error.message}` }; }
    const deletedIds = new Set(
      Object.entries(store.sessionPrefs || {})
        .filter(([, pref]) => Boolean(pref?.deleted))
        .map(([sid]) => sid),
    );
    const byId = new Map(catalog.sessions.filter(s => !deletedIds.has(s.id)).map(s => [s.id, s]));
    for (const [id, binding] of Object.entries(store.sessions)) {
      if (deletedIds.has(id)) continue;
      if (!byId.has(id)) {
        const parsed = (() => { try { return parseSessionKey(id); } catch { return { provider: 'legacy', hostId: 'local', nativeId: id }; } })();
        byId.set(id, {
          id, cwd: binding.project, title: binding.title || binding.ref?.nativeId || parsed.nativeId || id,
          createdAt: 0, updatedAt: 0, state: 'unknown', unavailable: !catalog.warming,
          ref: binding.ref || { provider: parsed.provider, hostId: parsed.hostId, nativeId: parsed.nativeId },
        });
      }
      const row = byId.get(id);
      if (binding.project && !row.cwd) row.cwd = binding.project;
      if (binding.title && (!row.title || row.title === '未命名对话')) row.title = binding.title;
      if (row.nativeForkFrom && !binding.forkFrom) binding.forkFrom = { sessionId: row.nativeForkFrom, source: 'host' };
    }
    const agyTelemetry = this.provider.agy?.sessionTelemetry?.() || {};
    const rawDelegations = store.delegations || {};
    const sanitizedDelegations = {};
    for (const [did, drec] of Object.entries(rawDelegations)) {
      sanitizedDelegations[did] = this.orchestrator.normalizeDelegationSnapshot(drec);
    }
    store.delegations = sanitizedDelegations;
    const delByChild = new Map();
    for (const d of Object.values(sanitizedDelegations)) {
      if (d?.childSessionId) delByChild.set(d.childSessionId, d);
    }
    for (const row of byId.values()) {
      const prefTitle = store.sessionPrefs?.[row.id]?.title;
      if (prefTitle && typeof prefTitle === 'string' && prefTitle.trim()) {
        row.title = prefTitle.trim();
      }
      const tel = agyTelemetry[row.id];
      const del = delByChild.get(row.id);
      if (!row.model && (tel?.model || del?.model)) {
        row.model = tel?.model || del?.model || '';
      }
      if (!row.contextWindow && tel?.contextWindow) {
        row.contextWindow = tel.contextWindow;
      }
      if (!row.engine && row.ref?.provider) {
        row.engine = row.ref.provider;
      }
    }
    return {
      store,
      sessions: [...byId.values()],
      statuses: store.statuses,
      statusLabels: { open: '打开', review: '评审', coding: '编码', integration: '联调', testing: '测试', release: '上线' },
      warning: catalog.warning || null,
      partial: catalog.partial || false,
      warming: Boolean(catalog.warming),
      storePath: this.storage.file,
      capabilities: this.provider.capabilities,
      engines: this.provider.engineStatus ? await this.provider.engineStatus() : [],
      pendingApprovals: this.provider.pendingApprovalsFor?.() || [],
      pendingQuestions: this.provider.pendingQuestionsFor?.() || [],
      activeDelegationIds: this.orchestrator.getActiveRunIds(),
    };
  }

  _scanSubRepos(workspace) {
    const clean = String(workspace || '').trim();
    if (!clean) return [];
    const skip = new Set(['node_modules', 'dist', 'target', 'out', 'outputs', 'build']);
    const out = [];
    try {
      for (const entry of readdirSync(clean, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        if (name.startsWith('.') || skip.has(name)) continue;
        const full = join(clean, name);
        if (existsSync(join(full, '.git'))) {
          out.push({ name, path: full, source: 'git' });
        }
      }
    } catch { /* ignore unreadable dirs */ }
    return out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  _mergeRepoLists(saved, scanned) {
    const seen = new Set();
    const out = [];
    for (const item of [...(saved || []), ...(scanned || [])]) {
      const name = (typeof item === 'string' ? item : String(item?.name || '')).trim();
      if (!name || name === UNASSIGNED_REPO_ID || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        path: typeof item === 'object' && item?.path ? String(item.path) : '',
        source: typeof item === 'object' && item?.source === 'manual' ? 'manual' : 'git',
      });
    }
    return out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  validateBody(body, pathname = '') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('操作参数须为对象');
    const maxBytes = pathname === '/chat/send' || pathname === '/session/create'
      ? 16 * 1024 * 1024
      : pathname === '/session/merge'
        ? 512 * 1024
        : 131072;
    if (Buffer.byteLength(JSON.stringify(body)) > maxBytes) throw new Error('操作参数过大');
    for (const key of ['id', 'sessionId', 'childId', 'parentId', 'label']) if (typeof body[key] === 'string') safeKey(body[key]);
    if (body.project) {
      if (!isAbsolute(body.project)) throw new Error('项目须使用绝对路径');
      const known = Object.keys(this.storage.read().projects).find(p =>
        process.platform === 'win32' ? win32.normalize(p).toLowerCase() === win32.normalize(body.project).toLowerCase() : p === body.project
      );
      if (known) body.project = known;
    }
  }

  async dispatch(method, path, body = {}) {
    const url = new URL(path, 'http://local');
    if (method === 'GET' && url.pathname === '/state') return this.state({ fresh: url.searchParams.get('fresh') === '1' });
    if (method === 'GET' && url.pathname === '/engines') return { engines: await (this.provider.engineStatus?.() ?? []) };
    if (method === 'GET' && url.pathname === '/quota') {
      const engine = url.searchParams.get('engine') || 'agy';
      const providerId = url.searchParams.get('providerId') || '';
      const force = url.searchParams.get('force') === '1';
      if (engine === 'codex' && this.provider.codex?.queryQuota) {
        return this.provider.codex.queryQuota({ force });
      }
      if (engine === 'openai' && this.provider.openai?.queryQuota) {
        return this.provider.openai.queryQuota({ providerId });
      }
      if (this.provider.agy?.queryQuota) {
        return this.provider.agy.queryQuota({ force });
      }
      return { ok: false, engine, message: '当前引擎暂不支持额度查询' };
    }
    if (method === 'GET' && url.pathname === '/projects') return this.provider.creationProjects(url.searchParams.get('id') || '');
    if (method === 'GET' && url.pathname === '/workspace/repos') {
      const cwd = url.searchParams.get('cwd') || '';
      const wsKey = workspaceCategoryKey(cwd);
      if (!wsKey) return { workspace: cwd, repos: [], candidates: [], scannedCount: 0 };
      const saved = this.storage.read().workspaceRepos?.[wsKey];
      const repos = Array.isArray(saved) ? this._mergeRepoLists(saved, []) : [];
      const candidates = this._scanSubRepos(cwd);
      return { workspace: cwd, repos, candidates, scannedCount: candidates.length };
    }
    if (method === 'GET' && url.pathname === '/workspace/files') {
      return listWorkspaceFiles(
        url.searchParams.get('cwd') || '',
        url.searchParams.get('q') || '',
        Number(url.searchParams.get('limit') || 30),
      );
    }
    if (method === 'GET' && url.pathname === '/workspace/diff') {
      return getWorkspaceDiff(url.searchParams.get('cwd') || '');
    }
    if (method === 'GET' && url.pathname === '/workspace/file-preview') {
      return previewLocalPath(url.searchParams.get('path') || '', url.searchParams.get('cwd') || '');
    }
    if (method === 'GET' && url.pathname === '/statuses') return this.provider.statuses((url.searchParams.get('ids') || '').split(',').filter(Boolean));
    if (method === 'GET' && url.pathname === '/conversation') {
      const id = url.searchParams.get('id') || '';
      if (!isLiveSessionKey(id)) throw new Error('这是导入的历史引用记录，正文保留在原客户端中；当前工作台仅展示其台账归属与脉络。');
      const store = this.storage.read();
      const binding = store.sessions[id];
      const prefTitle = String(store.sessionPrefs?.[id]?.title || '').trim();
      const prefConfig = sanitizeConfigPrefs(store.sessionPrefs?.[id]?.config);
      const conv = await this.provider.conversation(id, { cwd: binding?.project || '', title: prefTitle || binding?.title || '' });
      const hydratedConv = await this._hydrateForkHistory(id, binding, conv, store);
      const configPatched = prefConfig ? applyConfigPrefsOverlay(hydratedConv, prefConfig) : null;
      const targetProject = binding?.project || hydratedConv.cwd || '';
      const resolved = targetProject ? resolveProjectActiveRules(store, targetProject) : null;
      const delegations = Object.values(store.delegations || {})
        .filter(d => d && d.parentSessionId === id)
        .map(d => this.orchestrator.normalizeDelegationSnapshot(d))
        .sort((a, b) => String(a.startedAt || '').localeCompare(String(b.startedAt || '')));
      return {
        ...hydratedConv,
        ...(configPatched ? {
          models: configPatched.models ?? hydratedConv.models,
          modes: configPatched.modes ?? hydratedConv.modes,
          configOptions: configPatched.configOptions ?? hydratedConv.configOptions,
        } : {}),
        ...(prefTitle ? { title: prefTitle } : {}),
        orchestratorEnabled: Boolean(hydratedConv.orchestratorEnabled || binding?.orchestratorEnabled || binding?.orchestratorId),
        orchestratorId: String(binding?.orchestratorId || hydratedConv.orchestratorId || ''),
        orchestrator: (() => {
          const orch = resolveEffectiveOrchestrator(store, binding || { orchestratorId: conv.orchestratorId });
          if (!orch) return null;
          return {
            id: orch.id,
            name: orch.name,
            intensity: orch.intensity,
            taskType: orch.taskType,
            description: orch.description,
            allowWrite: orch.policy?.allowWrite !== false,
            delegationMode: orch.policy?.delegationMode || 'strict-delegate',
            requireReviewStep: Boolean(orch.policy?.requireReviewStep),
            routeCount: (orch.routes || []).filter(r => r && r.enabled !== false && store.agents?.[r.targetAgentId]).length,
          };
        })(),
        delegations,
        activeRules: resolved ? {
          project: resolved.project,
          syncMode: resolved.syncMode,
          rules: resolved.rules.map(r => ({
            id: r.id,
            title: r.title,
            trigger: r.trigger,
            glob: r.glob,
            description: r.description,
            source: r.source,
          })),
          budget: resolved.budget,
          sessionOverrides: binding?.appliedRules || null,
        } : null,
      };
    }
    if (method === 'GET' && url.pathname === '/orchestrator/meta') {
      const store = this.storage.read();
      return {
        providers: this._decorateProviders(store),
        mcpServers: this._decorateMcpServers(store),
        agents: Object.values(store.agents || {}).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))),
        orchestrators: Object.values(store.orchestrators || {}).sort((a, b) => (
          Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
          || Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault))
          || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
        )),
        delegations: Object.values(store.delegations || {})
          .map(d => this.orchestrator.normalizeDelegationSnapshot(d))
          .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || ''))).slice(0, 60),
        providerTemplates: PROVIDER_TEMPLATES,
        agentPresets: BUILTIN_SPECIALIST_PRESETS,
        orchestratorPresets: BUILTIN_ORCHESTRATOR_PRESETS,
        intensityMeta: ORCHESTRATOR_INTENSITY_META,
        taskMeta: ORCHESTRATOR_TASK_META,
        engines: await this.provider.engineStatus(),
      };
    }
    if (method === 'GET' && url.pathname === '/delegations') {
      const parentId = url.searchParams.get('parentSessionId') || '';
      const all = Object.values(this.storage.read().delegations || {})
        .map(d => this.orchestrator.normalizeDelegationSnapshot(d));
      const list = parentId ? all.filter(d => d.parentSessionId === parentId) : all;
      return { delegations: list.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || ''))) };
    }
    if (method === 'GET' && url.pathname === '/rules') {
      const store = this.storage.read();
      return {
        rules: Object.values(store.rules || {}).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))),
        projectRules: store.projectRules || {},
        presets: BUILTIN_PRESETS,
        limits: { perFileMaxBytes: RULE_FILE_MAX_BYTES, maxTokens: RULES_BUDGET_TOKENS },
      };
    }
    if (method === 'GET' && url.pathname === '/rules/project') {
      const project = url.searchParams.get('project') || '';
      return resolveProjectActiveRules(this.storage.read(), project);
    }
    if (method === 'GET' && url.pathname === '/operations') return { operations: Object.values(this.storage.read().operations) };
    if (method === 'GET' && url.pathname === '/merge_context') {
      return this.merges.read({
        id: url.searchParams.get('id'), sourceId: url.searchParams.get('sourceId'), cursor: url.searchParams.get('cursor'),
      });
    }
    if (method !== 'POST') throw new Error('不支持的读取操作');
    body = structuredClone(body);
    this.validateBody(body, url.pathname);

    if (url.pathname === '/workspace/diff/revert') {
      return revertWorkspaceFile(body.cwd, body.path);
    }
    if (url.pathname === '/session/pref') {
      const id = safeKey(String(body.sessionId || ''));
      if (!id) throw new Error('缺少 sessionId');
      let nextPrefs = {};
      await this.storage.update(store => {
        store.sessionPrefs ||= {};
        const prev = store.sessionPrefs[id] || {};
        const next = { ...prev };
        if (typeof body.pinned === 'boolean') next.pinned = body.pinned;
        if (typeof body.archived === 'boolean') next.archived = body.archived;
        if (body.categories !== undefined) {
          const cats = cleanCategoryIds(body.categories);
          delete next.category;
          if (!cats.length) delete next.categories;
          else next.categories = cats;
        } else if (body.category !== undefined) {
          const cat = String(body.category || '').trim();
          delete next.category;
          if (!cat || cat === UNCATEGORIZED_ID) delete next.categories;
          else {
            safeKey(cat);
            next.categories = [cat];
          }
        }
        if (body.boardStatus !== undefined) {
          const st = String(body.boardStatus || '').trim();
          if (!st || st === 'auto') {
            delete next.boardStatus;
            delete next.boardStatusAt;
          } else if (VALID_MANUAL_BOARD_STATUSES.has(st)) {
            next.boardStatus = st;
            next.boardStatusAt = new Date().toISOString();
          } else {
            throw new Error(`无效的看板状态：${st}`);
          }
        }
        if (body.summary !== undefined) {
          const sum = String(body.summary || '').trim().slice(0, 400);
          if (!sum) delete next.summary;
          else next.summary = sum;
        }
        if (body.tags !== undefined) {
          const tags = cleanTags(body.tags);
          if (!tags.length) delete next.tags;
          else next.tags = tags;
        }
        if (body.repos !== undefined) {
          const repos = cleanRepos(body.repos);
          if (!repos.length) delete next.repos;
          else next.repos = repos;
        }
        const hasAny = Boolean(
          next.pinned
          || next.archived
          || next.title
          || next.deleted
          || next.config
          || next.category
          || (Array.isArray(next.categories) && next.categories.length)
          || next.boardStatus
          || next.summary
          || (Array.isArray(next.tags) && next.tags.length)
          || (Array.isArray(next.repos) && next.repos.length),
        );
        if (!hasAny) delete store.sessionPrefs[id];
        else store.sessionPrefs[id] = next;
        nextPrefs = store.sessionPrefs;
      });
      return { ok: true, sessionPrefs: nextPrefs };
    }
    if (url.pathname === '/workspace/repos') {
      const action = String(body.action || '').trim();
      const workspace = String(body.workspace || '').trim();
      const wsKey = workspaceCategoryKey(workspace);
      if (!wsKey) throw new Error('必须指定工作区路径 workspace');
      safeKey(wsKey);
      const scanned = (action === 'scan' || action === 'add') ? this._scanSubRepos(workspace) : [];
      const sessionWsMap = new Map();
      if (action === 'remove') {
        try {
          const catalog = await this.provider.list();
          for (const s of catalog?.sessions || []) {
            if (s?.id && s?.cwd) sessionWsMap.set(s.id, workspaceCategoryKey(s.cwd));
          }
        } catch { /* best-effort */ }
      }
      let reposOut = [];
      let workspaceReposOut = {};
      await this.storage.update(store => {
        store.workspaceRepos ||= {};
        const saved = Array.isArray(store.workspaceRepos[wsKey]) ? store.workspaceRepos[wsKey] : [];
        let nextList;
        if (action === 'scan') {
          nextList = this._mergeRepoLists(saved, scanned);
        } else if (action === 'add') {
          const name = String(body.name || '').trim().slice(0, 64);
          if (!name || name === UNASSIGNED_REPO_ID) throw new Error('仓库/模块名称不能为空');
          const source = body.source === 'git' ? 'git' : 'manual';
          nextList = this._mergeRepoLists(saved, [{ name, path: String(body.path || ''), source }]);
        } else if (action === 'remove') {
          const name = String(body.name || '').trim();
          if (!name) throw new Error('缺少要删除的仓库名 name');
          nextList = saved.filter(item => (typeof item === 'string' ? item : item?.name) !== name);
          for (const [sid, pref] of Object.entries(store.sessionPrefs || {})) {
            const sWs = sessionWsMap.get(sid) || workspaceCategoryKey(store.sessions?.[sid]?.project || '');
            if (sWs !== wsKey || !Array.isArray(pref?.repos)) continue;
            const kept = pref.repos.filter(r => r !== name);
            const next = { ...pref };
            if (kept.length) next.repos = kept;
            else delete next.repos;
            const hasAny = Boolean(
              next.pinned || next.archived || next.title || next.deleted || next.config
              || next.category
              || (Array.isArray(next.categories) && next.categories.length)
              || next.boardStatus || next.summary
              || (Array.isArray(next.tags) && next.tags.length)
              || (Array.isArray(next.repos) && next.repos.length),
            );
            if (!hasAny) delete store.sessionPrefs[sid];
            else store.sessionPrefs[sid] = next;
          }
        } else {
          throw new Error('action 只能是 scan / add / remove');
        }
        store.workspaceRepos[wsKey] = nextList;
        reposOut = nextList;
        workspaceReposOut = store.workspaceRepos;
      });
      return { ok: true, workspace, repos: reposOut, workspaceRepos: workspaceReposOut };
    }
    if (url.pathname === '/categories') {
      const action = String(body.action || '').trim();
      const wsKey = workspaceCategoryKey(body.workspace || '');
      let categoriesOut = [];
      let workspaceCategoriesOut = {};
      // Resolve session -> workspaceKey map (including unbound sessions from provider catalog)
      const sessionWsMap = new Map();
      if (action === 'remove') {
        try {
          const catalog = await this.provider.list();
          for (const s of catalog?.sessions || []) {
            if (s?.id && s?.cwd) sessionWsMap.set(s.id, workspaceCategoryKey(s.cwd));
          }
        } catch { /* best-effort */ }
      }
      await this.storage.update(store => {
        store.workspaceCategories ||= {};
        if (wsKey) safeKey(wsKey);
        const getTargetList = () => {
          if (wsKey) {
            if (Array.isArray(store.workspaceCategories[wsKey])) {
              return normalizeCategories(store.workspaceCategories[wsKey], { allowEmpty: true });
            }
            return Array.isArray(store.categories)
              ? normalizeCategories(store.categories, { allowEmpty: true })
              : DEFAULT_CATEGORIES.map(c => ({ ...c }));
          }
          return Array.isArray(store.categories)
            ? normalizeCategories(store.categories, { allowEmpty: true })
            : DEFAULT_CATEGORIES.map(c => ({ ...c }));
        };
        const setTargetList = nextList => {
          if (wsKey) store.workspaceCategories[wsKey] = nextList;
          else store.categories = nextList;
          categoriesOut = nextList;
          workspaceCategoriesOut = store.workspaceCategories;
        };

        const list = getTargetList();
        const id = String(body.id || '').trim();
        if (action === 'add') {
          const name = String(body.name || '').trim().slice(0, 24);
          if (!name) throw new Error('分类名称不能为空');
          let newId = id || `cat_${Date.now().toString(36)}`;
          safeKey(newId);
          while (newId === UNCATEGORIZED_ID || list.some(c => c.id === newId)) newId = `${newId}x`;
          const color = typeof body.color === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(body.color.trim())
            ? body.color.trim().toLowerCase()
            : '#6366f1';
          list.push({ id: newId, name, color });
          setTargetList(list);
          return;
        }
        if (action === 'reset') {
          if (wsKey) {
            delete store.workspaceCategories[wsKey];
            categoriesOut = Array.isArray(store.categories)
              ? normalizeCategories(store.categories, { allowEmpty: true })
              : DEFAULT_CATEGORIES.map(c => ({ ...c }));
          } else {
            store.categories = DEFAULT_CATEGORIES.map(c => ({ ...c }));
            categoriesOut = store.categories;
          }
          workspaceCategoriesOut = store.workspaceCategories;
          return;
        }
        if (!id) throw new Error('缺少分类 id');
        const idx = list.findIndex(c => c.id === id);
        if (idx < 0) throw new Error(`没有这个分类：${id}`);
        if (action === 'rename') {
          const name = String(body.name || '').trim().slice(0, 24);
          if (!name) throw new Error('分类名称不能为空');
          list[idx] = { ...list[idx], name };
        } else if (action === 'recolor') {
          const color = typeof body.color === 'string' ? body.color.trim().toLowerCase() : '';
          if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color)) throw new Error('颜色只接受 #rgb 或 #rrggbb');
          list[idx] = { ...list[idx], color };
        } else if (action === 'move') {
          const delta = body.direction === 'up' ? -1 : body.direction === 'down' ? 1 : 0;
          if (!delta) throw new Error('direction 只能是 up 或 down');
          const target = idx + delta;
          if (target < 0 || target >= list.length) throw new Error('已经到头了');
          const [item] = list.splice(idx, 1);
          list.splice(target, 0, item);
        } else if (action === 'remove') {
          list.splice(idx, 1);
          for (const [sid, pref] of Object.entries(store.sessionPrefs || {})) {
            const matchesLegacy = pref?.category === id;
            const matchesArr = Array.isArray(pref?.categories) && pref.categories.includes(id);
            if (!matchesLegacy && !matchesArr) continue;
            const sWs = sessionWsMap.get(sid) || workspaceCategoryKey(store.sessions?.[sid]?.project || '');
            const matchesScope = wsKey
              ? sWs === wsKey
              : !(sWs && Array.isArray(store.workspaceCategories[sWs]));
            if (!matchesScope) continue;
            const next = { ...pref };
            if (matchesLegacy) delete next.category;
            if (matchesArr) {
              const kept = next.categories.filter(x => x !== id);
              if (kept.length) next.categories = kept;
              else delete next.categories;
            }
            const hasAny = Boolean(
              next.pinned || next.archived || next.title || next.deleted || next.config
              || next.boardStatus || next.summary
              || (Array.isArray(next.categories) && next.categories.length)
              || (Array.isArray(next.tags) && next.tags.length)
              || (Array.isArray(next.repos) && next.repos.length),
            );
            if (!hasAny) delete store.sessionPrefs[sid];
            else store.sessionPrefs[sid] = next;
          }
        } else {
          throw new Error('action 只能是 add / rename / recolor / move / remove / reset');
        }
        setTargetList(list);
      });
      return { ok: true, workspace: body.workspace || '', categories: categoriesOut, workspaceCategories: workspaceCategoriesOut };
    }
    if (url.pathname === '/rule') return this.saveRule(body);
    if (url.pathname === '/rule/delete') return this.deleteRule(body);
    if (url.pathname === '/rules/presets') return this.importRulePresets(body);
    if (url.pathname === '/rules/project') return this.setProjectRules(body);
    if (url.pathname === '/rules/sync') return this.syncRulesNow(body);
    if (url.pathname === '/provider') return this.saveProvider(body);
    if (url.pathname === '/provider/delete') return this.deleteProvider(body);
    if (url.pathname === '/provider/test') return this.testProviderConfig(body);
    if (url.pathname === '/mcp-server') return this.saveMcpServer(body);
    if (url.pathname === '/mcp-server/delete') return this.deleteMcpServer(body);
    if (url.pathname === '/mcp-server/test') return this.testMcpServer(body);
    if (url.pathname === '/mcp-servers/import') return this.importMcpServersJson(body);
    if (url.pathname === '/mcp-servers/import-codex') return this.importCodexMcpServers(body);
    if (url.pathname === '/agent') return this.saveAgent(body);
    if (url.pathname === '/agent/delete') return this.deleteAgent(body);
    if (url.pathname === '/agent/test') return this.testAgentModel(body);
    if (url.pathname === '/agents/presets') return this.orchestrator.importPresets(body.presetKeys);
    if (url.pathname === '/orchestrator') return this.saveOrchestrator(body);
    if (url.pathname === '/orchestrator/delete') return this.deleteOrchestrator(body);
    if (url.pathname === '/orchestrator/clone') return this.cloneOrchestrator(body);
    if (url.pathname === '/orchestrator/presets') return this.orchestrator.importOrchestratorPresets(body.presetKeys);
    if (url.pathname === '/orchestrator/preview') {
      const store = this.storage.read();
      const orch = body.orchestrator
        ? normalizeOrchestratorInput(body.orchestrator, body.orchestrator.id ? store.orchestrators?.[body.orchestrator.id] || null : null, store)
        : resolveEffectiveOrchestrator(store, body.id);
      const guide = buildOrchestratorHubGuide({
        orchestrator: orch,
        routes: orch?.routes || [],
        agentsById: store.agents || {},
        providersById: store.providers || {},
      });
      return { ok: true, guide };
    }
    if (url.pathname === '/session/orchestrator') return this.setSessionOrchestrator(body);
    if (url.pathname === '/delegation/cancel') return this.orchestrator.cancelDelegation(body.runId);
    if (url.pathname === '/internal/list-specialists') {
      const callerId = body.callerSessionId || this.provider.agy?.mcpTagToSession?.get(body.sessionTag) || '';
      const binding = callerId ? this.storage.read().sessions?.[callerId] : null;
      return {
        specialists: this.orchestrator.listSpecialists(
          callerId,
          binding?.allowedSpecialistIds || null,
          binding?.orchestratorId || '',
        ),
      };
    }
    if (url.pathname === '/internal/delegate-task') {
      const callerId = body.callerSessionId || this.provider.agy?.mcpTagToSession?.get(body.sessionTag) || '';
      const binding = callerId ? this.storage.read().sessions?.[callerId] : null;
      return this.orchestrator.delegateTask({
        callerSessionId: callerId,
        sessionTag: body.sessionTag,
        agentId: body.agentId,
        brief: body.brief,
        cwdOverride: typeof body.cwd === 'string' ? body.cwd.trim() : (typeof body.cwdOverride === 'string' ? body.cwdOverride.trim() : ''),
        files: body.files,
        expectedOutput: body.expectedOutput,
        depth: Number(body.depth || 1),
        allowedSpecialistIds: binding?.allowedSpecialistIds || null,
        orchestratorId: binding?.orchestratorId || '',
        newSession: Boolean(body.newSession),
        waitTimeoutMs: Number(body.waitTimeoutMs || 0),
      });
    }
    if (url.pathname === '/internal/wait-delegation') {
      return this.orchestrator.waitDelegation({
        runId: body.runId,
        waitTimeoutMs: Number(body.waitTimeoutMs || 115_000),
      });
    }
    if (url.pathname === '/engines/reconnect') return this.provider.reconnect?.() ?? { ok: true };
    if (url.pathname === '/chat/send') {
      const sid = body.sessionId;
      let extraResources = Array.isArray(body.resources) ? [...body.resources] : [];
      if (sid) {
        const curStore = this.storage.read();
        const pendingRes = curStore.sessions[sid]?.pendingRuleResource;
        const pendingOrch = curStore.sessions[sid]?.pendingOrchestratorResource;
        if (pendingRes && typeof pendingRes === 'object') extraResources.push(pendingRes);
        if (pendingOrch && typeof pendingOrch === 'object') extraResources.push(pendingOrch);
        if (pendingRes || pendingOrch) {
          await this.storage.update(st => {
            if (st.sessions[sid]) {
              delete st.sessions[sid].pendingRuleResource;
              delete st.sessions[sid].pendingOrchestratorResource;
            }
          });
        }
      }
      return this.provider.sendPrompt({ ...body, resources: extraResources });
    }
    if (url.pathname === '/chat/interrupt') return this.provider.interrupt(body.sessionId);
    if (url.pathname === '/chat/queue/cancel') return this.provider.cancelQueuedPrompt(body.sessionId, body.queueId);
    if (url.pathname === '/chat/queue/interrupt') return this.provider.promoteQueuedPrompt(body.sessionId, body.queueId);
    if (url.pathname === '/chat/approve') return this.provider.respondApproval(body);
    if (url.pathname === '/chat/answer') return this.provider.respondQuestion(body);
    if (url.pathname === '/internal/ask-question') {
      if (!this.provider.askInteractiveQuestion) throw new Error('当前运行时不支持交互式提问');
      return this.provider.askInteractiveQuestion(body);
    }
    if (url.pathname === '/chat/model') {
      if (!this.provider.setModel) return { ok: false };
      const res = await this.provider.setModel(body);
      if (res?.ok !== false && body.sessionId && body.configId && body.value !== undefined && body.value !== null) {
        const cfgId = String(body.configId).trim().slice(0, 64);
        const cfgVal = String(body.value).slice(0, 200);
        if (cfgId) {
          await this.storage.update(store => {
            store.sessionPrefs ||= {};
            const prev = store.sessionPrefs[body.sessionId] || {};
            const prevCfg = sanitizeConfigPrefs(prev.config) || {};
            const nextCfg = { ...prevCfg, [cfgId]: cfgVal };
            store.sessionPrefs[body.sessionId] = { ...prev, config: nextCfg };
          });
        }
      }
      return res;
    }
    if (url.pathname === '/merge/prepare') return this.merges.prepare(body);
    if (url.pathname === '/session/merge') return this.mergeSession(body);
    if (url.pathname === '/session/create' || url.pathname === '/session/fork') {
      return this.createOrFork(url.pathname.endsWith('fork') ? 'fork' : 'create', body);
    }
    if (url.pathname === '/session/recover') return this.recover(body.operationId);
    if (url.pathname === '/session/rename') {
      const title = await this.provider.rename(body.sessionId, body.title);
      await this.storage.update(store => {
        store.sessionPrefs ||= {};
        store.sessionPrefs[body.sessionId] = {
          ...(store.sessionPrefs[body.sessionId] || {}),
          title,
        };
        if (store.sessions[body.sessionId]) store.sessions[body.sessionId].title = title;
      });
      this._emitCatalogUpdated('rename', body.sessionId);
      return { ok: true, title };
    }
    if (url.pathname === '/session/delete') {
      return this.deleteSession(body.sessionId);
    }
    if (url.pathname === '/session/open') return { ok: true, navigated: true, sessionId: body.sessionId };
    if (url.pathname === '/import-store' || url.pathname === '/import-dsh') return this.importLegacyStore(body);

    if (url.pathname === '/bind') {
      const store = this.storage.read();
      for (const id of body.tasks ?? []) {
        const task = store.tasks[id];
        if (!task || task.project !== body.project || !(body.versions ?? []).includes(task.version)) {
          throw new Error('任务必须属于所选项目与迭代');
        }
      }
    }
    if (url.pathname === '/task' && body.id) {
      const existing = this.storage.read().tasks[body.id];
      if (existing && existing.project !== body.project) throw new Error('不能修改其他项目的任务');
    }
    const result = await this.core.dispatch(method, url.pathname, body);
    if (url.pathname === '/bind') {
      await this.storage.update(store => {
        const binding = store.sessions[body.sessionId];
        if (binding && isLiveSessionKey(body.sessionId)) {
          const parsed = parseSessionKey(body.sessionId);
          binding.ref = { provider: parsed.provider, hostId: parsed.hostId, nativeId: parsed.nativeId };
        }
      });
      this._emitCatalogUpdated('bind', body.sessionId);
    }
    return result;
  }

  _emitCatalogUpdated(reason = '', sessionId = '') {
    this.provider?.emit?.('event', {
      type: 'catalog.updated',
      reason,
      sessionId,
      checkedAt: Date.now(),
    });
  }

  async mergeSession(input) {
    let merge = this.merges.get(input.mergeId);
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 300) throw new Error('会话名称须为 1–300 个字符');
    if (input.goal != null && (typeof input.goal !== 'string' || input.goal.length > 6000)) throw new Error('后续目标最多 6000 个字符');
    for (const field of ['versions', 'tasks', 'labels']) {
      if (input[field] != null && (!Array.isArray(input[field]) || input[field].length > 50 || input[field].some(v => typeof v !== 'string' || v.length > 300))) {
        throw new Error(`${field} 参数无效`);
      }
    }
    if (input.operationId && input.operationId !== merge.id) throw new Error('合并创建必须沿用合并记录的操作号');

    let handoff = await this.merges.readHandoff(merge.id);
    if ((typeof input.handoff === 'string' && input.handoff.trim()) || input.saveToWorkspace) {
      const nextText = typeof input.handoff === 'string' && input.handoff.trim() ? input.handoff : handoff.text;
      if (nextText) {
        handoff = await this.merges.updateHandoff(merge.id, nextText, { saveToWorkspace: Boolean(input.saveToWorkspace) });
        merge = this.merges.get(merge.id);
      }
    }
    const resourcePath = merge.workspaceHandoffPath || handoff.path;
    const resources = handoff.text ? [{
      uri: pathToFileURL(resourcePath).href,
      mimeType: 'text/markdown',
      text: handoff.text,
      name: merge.workspaceHandoffPath ? basename(merge.workspaceHandoffPath) : 'handoff.md',
      path: resourcePath,
    }] : [];

    const store = this.storage.read(), previous = store.operations[merge.id];
    const inheritedLabels = previous ? previous.input.inheritedLabels || [] : merge.inheritedLabels ?? inheritedMergeLabels(store, merge.sources);
    const labels = previous && !Object.hasOwn(previous.input, 'inheritedLabels') ? input.labels || [] : labelUnion(inheritedLabels, input.labels);
    return this.createOrFork('merge', {
      mergeId: merge.id, operationId: merge.id, project: merge.project, name: input.name.trim(),
      goal: input.goal || '', prompt: mergePrompt(merge, input.goal || ''),
      strategy: merge.strategy || 'direct',
      resources,
      model: input.model || undefined,
      versions: input.versions || merge.versions || [], tasks: input.tasks || merge.tasks || [], inheritedLabels, labels,
    });
  }

  async createOrFork(kind, input) {
    const store = this.storage.read();
    const parent = input.parentId ? store.sessions[input.parentId] : null;
    const project = input.project || parent?.project || '';
    const versions = input.versions ?? parent?.versions ?? [];
    const tasks = input.tasks ?? [];
    if (project && !store.projects[project] && kind === 'create' && versions.length > 0) throw new Error('请先建立项目与迭代');
    for (const version of versions) if (!store.projects[project]?.versions.some(v => v.id === version)) throw new Error('所选迭代不存在');
    for (const taskId of tasks) {
      const task = store.tasks[taskId];
      if (!task || task.project !== project || !versions.includes(task.version)) throw new Error('任务归属不匹配');
    }
    const operationId = input.operationId || randomUUID();
    safeKey(operationId);
    const effectiveAttachments = Array.isArray(input.attachments) ? input.attachments.slice(0, 12) : [];
    const signatureFields = [kind, input.parentId ?? null, input.turnId ?? null, input.project ?? null, input.versions ?? null, input.tasks ?? null, input.name ?? '', input.labels ?? null, input.prompt ?? null, input.goal ?? null, input.engine ?? 'agy', input.providerId ?? '', input.model ?? '', input.reasoningEffort ?? '', effectiveAttachments.length, Array.isArray(input.sessionRuleIds) ? input.sessionRuleIds : null];
    if (kind === 'merge') signatureFields.push(input.mergeId);
    const signature = createHash('sha256').update(JSON.stringify(signatureFields)).digest('hex');
    const previous = store.operations[operationId];
    if (previous) {
      if (previous.signature !== signature) throw new Error('操作号已用于另一组参数，请先核实原操作');
      if (previous.stage === 'complete') return { ok: true, childId: previous.childId, operationId };
      if (previous.childId) return this.recover(operationId);
      throw new Error(`操作结果待核实，请勿重复创建。操作号 ${operationId}`);
    }

    let softForkMerge = null;
    let effectivePrompt = input.prompt;
    let effectiveResources = Array.isArray(input.resources) ? input.resources : [];
    let needsSoftFork = false;
    if (kind === 'fork') {
      const forkCap = this.provider.capabilities?.fork;
      let parentProvider = '';
      try { parentProvider = parseSessionKey(input.parentId || '').provider; } catch { parentProvider = ''; }
      if (forkCap === 'soft' || (parentProvider && parentProvider !== 'agy')) {
        needsSoftFork = true;
      } else if (forkCap === 'hybrid' && input.turnId) {
        const parentConv = await this.provider.conversation(input.parentId);
        const latestCompleted = (parentConv.turns || []).filter(t => t.status === 'completed').at(-1)?.id;
        if (latestCompleted && input.turnId !== latestCompleted) needsSoftFork = true;
      }
    }
    if (needsSoftFork) {
      const parentConv = await this.provider.conversation(input.parentId);
      const prepared = await this.merges.prepare({
        mode: 'soft_fork',
        project: project || parentConv.cwd,
        versions,
        tasks,
        sources: [{ sessionId: input.parentId, ...(input.turnId ? { turnId: input.turnId } : {}) }],
      });
      softForkMerge = prepared.merge;
      effectivePrompt = mergePrompt(softForkMerge, input.goal || '');
      if (prepared.handoffMarkdown && softForkMerge.handoffPath) {
        effectiveResources = [{
          uri: pathToFileURL(softForkMerge.handoffPath).href,
          mimeType: 'text/markdown',
          text: prepared.handoffMarkdown,
          name: 'handoff.md',
          path: softForkMerge.handoffPath,
        }];
      }
    } else if (kind !== 'fork' && this.provider.validateCreate) {
      await this.provider.validateCreate({ cwd: project, prompt: effectivePrompt, engine: input.engine || 'agy' });
    }

    let appliedRulesMeta = null;
    let pendingRuleResource = null;
    if (kind === 'create' && project) {
      const syncRes = syncProjectRulesToWorkspace(project, store);
      const projectRuleList = syncRes.rules || [];
      const diskIds = projectRuleList.map(r => r.id);
      if (Array.isArray(input.sessionRuleIds)) {
        const chosenIds = [...new Set(input.sessionRuleIds.filter(id => typeof id === 'string'))];
        const chosenRules = chosenIds
          .map(id => store.rules?.[id])
          .filter(r => r && r.kind === 'rule');
        appliedRulesMeta = chosenRules.map(r => ({
          id: r.id,
          title: r.title,
          trigger: r.trigger,
          source: diskIds.includes(r.id) ? 'project' : 'session',
        }));
        const sameAsDisk = syncRes.synced && chosenIds.length === diskIds.length && chosenIds.every((id, idx) => id === diskIds[idx]);
        if (!sameAsDisk && chosenRules.length > 0) {
          const resBlock = buildSessionRulesResource(chosenRules, project);
          if (resBlock) {
            if (effectivePrompt && String(effectivePrompt).trim()) {
              effectiveResources = [...effectiveResources, resBlock];
            } else {
              pendingRuleResource = resBlock;
            }
          }
        }
      } else if (projectRuleList.length > 0) {
        appliedRulesMeta = projectRuleList.map(r => ({
          id: r.id,
          title: r.title,
          trigger: r.trigger,
          source: r.source,
        }));
        if (!syncRes.synced) {
          const resBlock = buildSessionRulesResource(projectRuleList, project);
          if (resBlock) {
            if (effectivePrompt && String(effectivePrompt).trim()) {
              effectiveResources = [...effectiveResources, resBlock];
            } else {
              pendingRuleResource = resBlock;
            }
          }
        }
      }
    }

    const parentHasOrch = Boolean(parent?.orchestratorEnabled || parent?.orchestratorId);
    const shouldInheritOrch = kind === 'fork' && parentHasOrch
      ? (typeof input.inheritOrchestrator === 'boolean' ? input.inheritOrchestrator : true)
      : false;
    const requestedOrchId = shouldInheritOrch
      ? String(parent?.orchestratorId || '').trim()
      : (typeof input.orchestratorId === 'string' ? input.orchestratorId.trim() : '');
    const resolvedOrchEnabled = Boolean(shouldInheritOrch || requestedOrchId || (typeof input.inheritOrchestrator === 'boolean' && kind === 'fork' ? false : input.orchestratorEnabled));
    const resolvedAllowedSpecialistIds = shouldInheritOrch && Array.isArray(parent?.allowedSpecialistIds)
      ? [...parent.allowedSpecialistIds]
      : (Array.isArray(input.allowedSpecialistIds) ? input.allowedSpecialistIds : null);

    const { prompt: _initialMessage, attachments: _attachments, resources: _resources, handoff: _handoff, sessionRuleIds: _sessionRuleIds, ...metadata } = input;
    const op = {
      id: operationId, kind, signature, stage: 'prepared',
      input: {
        ...metadata,
        project: softForkMerge?.project || project,
        versions, tasks,
        labels: input.labels ?? parent?.labels ?? [],
        ...(appliedRulesMeta ? { appliedRules: appliedRulesMeta } : {}),
        ...(pendingRuleResource ? { pendingRuleResource } : {}),
        ...(softForkMerge ? { softForkMergeId: softForkMerge.id } : {}),
        ...(resolvedOrchEnabled ? { orchestratorEnabled: true } : { orchestratorEnabled: false }),
        ...(requestedOrchId ? { orchestratorId: requestedOrchId } : {}),
        ...(resolvedAllowedSpecialistIds ? { allowedSpecialistIds: resolvedAllowedSpecialistIds } : {}),
      },
      createdAt: new Date().toISOString(), childId: null,
    };
    await this.storage.update(s => {
      if (s.operations[operationId]) throw new Error('操作已存在');
      s.operations[operationId] = op;
      if (kind === 'merge') {
        s.merges[input.mergeId].inheritedLabels ??= input.inheritedLabels;
        s.merges[input.mergeId].labelsCapturedAt ??= op.createdAt;
      }
    });
    try {
      await this.storage.update(s => { s.operations[operationId].stage = 'creating'; });
      let childId;
      let nativeParentSnapshot = null;
      if (kind === 'fork' && !softForkMerge) {
        try {
          const parentConv = await this.provider.conversation(input.parentId, {
            cwd: parent?.project || project || '',
            title: store.sessionPrefs?.[input.parentId]?.title || parent?.title || '',
          });
          if (parentConv?.messages?.length) {
            nativeParentSnapshot = {
              parentId: input.parentId,
              parentTitle: String(store.sessionPrefs?.[input.parentId]?.title || parent?.title || parentConv.title || '').trim(),
              cutoffTurnId: input.turnId || null,
              ...this._sliceConversationForFork(parentConv, input.turnId || null, null),
            };
          }
        } catch {
          // Best-effort snapshot; runtime fork still proceeds.
        }
        childId = await this.provider.fork({
          sessionId: input.parentId,
          turnId: input.turnId,
          title: input.name,
          orchestratorEnabled: resolvedOrchEnabled,
        });
      } else {
        const effectiveStrategy = softForkMerge?.strategy || input.strategy || 'distilled';
        const needsMcp = Boolean((kind === 'merge' || softForkMerge) && effectiveStrategy !== 'direct');
        const orchestratorEnabled = resolvedOrchEnabled;
        if (requestedOrchId) {
          const validOrch = this.storage.read().orchestrators?.[requestedOrchId];
          if (!validOrch) throw new Error(`编排器不存在：${requestedOrchId}`);
          op.input.orchestratorId = requestedOrchId;
          op.input.orchestratorEnabled = true;
          await this.storage.update(s => {
            if (s.operations[operationId]?.input) {
              s.operations[operationId].input.orchestratorId = requestedOrchId;
              s.operations[operationId].input.orchestratorEnabled = true;
            }
          });
        }
        let createResources = [...effectiveResources];
        let pendingOrchestratorResource = null;
        if (orchestratorEnabled && (input.engine || 'agy') === 'agy') {
          const guide = this.orchestrator.buildHubGuideForSession('', requestedOrchId, resolvedAllowedSpecialistIds);
          const orchRes = {
            uri: `file:///${(op.input.project || 'workspace').replace(/\\/g, '/').replace(/^\/+/, '')}/.agents/rules/dev-epoch-orchestrator-hub.md`,
            mimeType: 'text/markdown',
            name: 'orchestrator-hub-guide.md',
            text: guide,
          };
          const hasInitialTurn = Boolean((typeof effectivePrompt === 'string' && effectivePrompt.trim()) || effectiveAttachments.length > 0 || createResources.length > 0);
          if (hasInitialTurn) {
            createResources.push(orchRes);
          } else {
            pendingOrchestratorResource = orchRes;
          }
        }
        if (pendingOrchestratorResource) {
          await this.storage.update(s => {
            if (s.operations[operationId]?.input) {
              s.operations[operationId].input.pendingOrchestratorResource = pendingOrchestratorResource;
            }
          });
        }
        childId = await this.provider.create({
          engine: input.engine || 'agy',
          providerId: input.providerId || '',
          cwd: op.input.project,
          prompt: effectivePrompt || '',
          attachments: effectiveAttachments,
          title: input.name,
          model: input.model,
          reasoningEffort: input.reasoningEffort || '',
          attachMergeMcp: needsMcp,
          orchestratorEnabled,
          orchestratorId: requestedOrchId,
          allowedSpecialistIds: resolvedAllowedSpecialistIds,
          resources: createResources,
        });
      }
      await this.storage.update(s => { Object.assign(s.operations[operationId], { childId, stage: 'created' }); });
      if (nativeParentSnapshot && childId) {
        await this._saveForkSnapshot(childId, nativeParentSnapshot).catch(() => {});
      }
      if (this.provider.verifyVisible) await this.provider.verifyVisible(childId);
      const recovered = await this.recover(operationId);
      if (kind === 'fork' && !softForkMerge && typeof input.goal === 'string' && input.goal.trim()) {
        void this.provider.sendPrompt({ sessionId: childId, prompt: input.goal.trim() }).catch(() => {});
      }
      return recovered;
    } catch (error) {
      await this.storage.update(s => {
        const current = s.operations[operationId];
        current.error = error.message;
        if (!current.childId) current.stage = 'uncertain';
      }).catch(() => {});
      throw new Error(`${error.message}（操作号 ${operationId}，可在“恢复操作”中查看）`);
    }
  }

  async recover(operationId) {
    const op = this.storage.read().operations[operationId];
    if (!op) throw new Error('操作不存在');
    if (!op.childId) throw new Error('尚未确认子对话标识，请先在会话列表核实；不会再次创建。');
    if (op.stage === 'complete') return { ok: true, childId: op.childId, operationId };
    if (op.input.name) await this.provider.rename(op.childId, op.input.name).catch(() => {});
    const parsed = parseSessionKey(op.childId);
    await this.storage.update(store => {
      const { project, versions, tasks, labels } = op.input;
      const merge = op.kind === 'merge' ? store.merges[op.input.mergeId] : op.input.softForkMergeId ? store.merges[op.input.softForkMergeId] : null;
      if (op.kind === 'merge' && !merge) throw new Error('合并来源记录缺失，请核实原操作');
      if (project && !store.projects[project]) store.projects[project] = { path: project, name: basename(project) || project, versions: [] };
      const binding = {
        ref: { provider: parsed.provider, hostId: parsed.hostId, nativeId: parsed.nativeId },
        project, versions, tasks, tasksExplicit: tasks.length > 0,
        labels: op.kind === 'merge' ? labelUnion(labels, merge.inheritedLabels) : labels,
        note: '', title: op.input.name || '', boundAt: new Date().toISOString(),
        forkFrom: op.kind === 'fork' ? {
          sessionId: op.input.parentId,
          point: op.input.turnId ? { kind: op.input.softForkMergeId ? 'snapshot_turn' : 'turn', turnId: op.input.turnId } : { kind: 'latest' },
          mode: op.input.softForkMergeId ? 'soft' : 'native',
          at: new Date().toISOString(),
        } : null,
        ...(op.kind === 'merge' ? {
          mergeId: merge.id,
          mergeFrom: merge.sources.map(source => ({ sessionId: source.sessionId, title: source.title, throughTurnId: source.throughTurnId, digest: source.digest })),
        } : op.input.softForkMergeId ? { mergeId: merge.id } : {}),
        ...(op.input.appliedRules ? { appliedRules: op.input.appliedRules } : {}),
        ...(op.input.pendingRuleResource ? { pendingRuleResource: op.input.pendingRuleResource } : {}),
        ...(op.input.pendingOrchestratorResource ? { pendingOrchestratorResource: op.input.pendingOrchestratorResource } : {}),
        ...(op.input.orchestratorEnabled || op.input.orchestratorId ? { orchestratorEnabled: true } : {}),
        ...(op.input.orchestratorId ? { orchestratorId: op.input.orchestratorId } : {}),
        ...(Array.isArray(op.input.allowedSpecialistIds) ? { allowedSpecialistIds: op.input.allowedSpecialistIds } : {}),
      };
      store.sessions[op.childId] = { ...binding, ...(store.sessions[op.childId] ?? {}) };
      if (op.input.name && op.input.name.trim() && op.input.name.trim() !== '新对话') {
        store.sessionPrefs ||= {};
        store.sessionPrefs[op.childId] = { ...(store.sessionPrefs[op.childId] || {}), title: op.input.name.trim() };
      }
      const initCats = op.input.categories !== undefined
        ? cleanCategoryIds(op.input.categories)
        : (op.input.category && typeof op.input.category === 'string' && op.input.category.trim() && op.input.category.trim() !== UNCATEGORIZED_ID
            ? [op.input.category.trim()]
            : []);
      if (initCats.length) {
        store.sessionPrefs ||= {};
        store.sessionPrefs[op.childId] = { ...(store.sessionPrefs[op.childId] || {}), categories: initCats };
      }
      const initRepos = cleanRepos(op.input.repos);
      if (initRepos.length) {
        store.sessionPrefs ||= {};
        store.sessionPrefs[op.childId] = { ...(store.sessionPrefs[op.childId] || {}), repos: initRepos };
      }
      const initialCfg = sanitizeConfigPrefs(this.provider.agy?.getDesiredConfig?.(op.childId));
      if (initialCfg) {
        store.sessionPrefs ||= {};
        const prev = store.sessionPrefs[op.childId] || {};
        store.sessionPrefs[op.childId] = { ...prev, config: { ...(sanitizeConfigPrefs(prev.config) || {}), ...initialCfg } };
      }
      if (merge) merge.childId = op.childId;
      Object.assign(store.operations[operationId], { stage: 'complete', error: null, completedAt: new Date().toISOString() });
    });
    this._emitCatalogUpdated(op.kind || 'create', op.childId);
    return { ok: true, childId: op.childId, operationId };
  }

  _forkSnapshotPath(childId) {
    const hash = createHash('sha256').update(String(childId || '')).digest('hex').slice(0, 24);
    return join(this.storage.directory, 'fork-snapshots', `${hash}.json`);
  }

  _sliceConversationForFork(conv, cutoffTurnId = null, forkAtIso = null) {
    const turns = Array.isArray(conv?.turns) ? conv.turns : [];
    const messages = Array.isArray(conv?.messages) ? conv.messages : [];
    if (cutoffTurnId) {
      const idx = turns.findIndex(t => t?.id === cutoffTurnId);
      if (idx >= 0) {
        const keepTurns = turns.slice(0, idx + 1);
        const keepIds = new Set(keepTurns.map(t => t.id));
        const keepMessages = messages.filter(m => !m.turnId || keepIds.has(m.turnId));
        return { turns: structuredClone(keepTurns), messages: structuredClone(keepMessages) };
      }
      const lastMsgIdx = messages.reduce((acc, m, i) => (m?.turnId === cutoffTurnId ? i : acc), -1);
      if (lastMsgIdx >= 0) {
        return { turns: structuredClone(turns), messages: structuredClone(messages.slice(0, lastMsgIdx + 1)) };
      }
    }
    if (forkAtIso) {
      const forkMs = Date.parse(forkAtIso);
      if (Number.isFinite(forkMs) && turns.length) {
        const keepTurns = turns.filter(t => {
          const tMs = t?.startedAt ? Date.parse(t.startedAt) : NaN;
          return !Number.isFinite(tMs) || tMs <= forkMs + 5000;
        });
        if (keepTurns.length > 0 && keepTurns.length < turns.length) {
          const keepIds = new Set(keepTurns.map(t => t.id));
          const keepMessages = messages.filter(m => !m.turnId || keepIds.has(m.turnId));
          return { turns: structuredClone(keepTurns), messages: structuredClone(keepMessages) };
        }
      }
    }
    return { turns: structuredClone(turns), messages: structuredClone(messages) };
  }

  async _saveForkSnapshot(childId, snapshot) {
    if (!childId || !snapshot?.messages?.length) return;
    const file = this._forkSnapshotPath(childId);
    await mkdir(join(this.storage.directory, 'fork-snapshots'), { recursive: true });
    const payload = {
      version: 1,
      childId,
      parentId: snapshot.parentId,
      parentTitle: snapshot.parentTitle || '',
      cutoffTurnId: snapshot.cutoffTurnId || null,
      createdAt: new Date().toISOString(),
      turns: snapshot.turns || [],
      messages: snapshot.messages || [],
    };
    await writeFile(file, JSON.stringify(payload), 'utf8');
  }

  async _readForkSnapshot(childId) {
    try {
      const raw = await readFile(this._forkSnapshotPath(childId), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.messages) && parsed.messages.length > 0) return parsed;
    } catch { /* Missing or corrupt snapshot falls back to live parent read. */ }
    return null;
  }

  _hasInheritedPrefix(childMessages, inheritedMessages) {
    if (!Array.isArray(inheritedMessages) || inheritedMessages.length === 0) return true;
    if (!Array.isArray(childMessages) || childMessages.length === 0) return false;
    const norm = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const inhFirstUser = inheritedMessages.find(m => m?.role === 'user' && norm(m.text));
    const childFirstUser = childMessages.find(m => m?.role === 'user' && norm(m.text));
    if (inhFirstUser && childFirstUser) {
      return norm(inhFirstUser.text) === norm(childFirstUser.text);
    }
    return childMessages.length >= inheritedMessages.length;
  }

  async _hydrateForkHistory(id, binding, conv, store, visited = new Set([id]), depth = 0) {
    const forkFrom = binding?.forkFrom;
    if (!forkFrom?.sessionId || forkFrom.mode === 'soft' || depth >= 3) return conv;
    const parentId = forkFrom.sessionId;
    if (visited.has(parentId)) return conv;

    const parentBinding = store.sessions?.[parentId] || null;
    const parentPrefTitle = String(store.sessionPrefs?.[parentId]?.title || '').trim();
    let source = await this._readForkSnapshot(id);
    if (!source) {
      try {
        const rawParentConv = await this.provider.conversation(parentId, {
          cwd: parentBinding?.project || conv.cwd || '',
          title: parentPrefTitle || parentBinding?.title || '',
        });
        const nextVisited = new Set(visited);
        nextVisited.add(parentId);
        const parentConv = await this._hydrateForkHistory(parentId, parentBinding, rawParentConv, store, nextVisited, depth + 1);
        if (parentConv?.messages?.length) {
          const cutoff = forkFrom.point?.kind === 'turn' ? forkFrom.point.turnId : null;
          const sliced = this._sliceConversationForFork(parentConv, cutoff, forkFrom.at || null);
          source = {
            parentId,
            parentTitle: parentPrefTitle || parentBinding?.title || parentConv.title || '',
            cutoffTurnId: cutoff || null,
            ...sliced,
          };
        }
      } catch {
        // Parent may have been deleted or unavailable.
      }
    }

    const parentTitle = source?.parentTitle || parentPrefTitle || parentBinding?.title || '父对话';
    const forkMeta = {
      sessionId: parentId,
      parentTitle,
      point: forkFrom.point || null,
      mode: forkFrom.mode || 'native',
      at: forkFrom.at || null,
    };

    const childMessages = Array.isArray(conv?.messages) ? conv.messages : [];
    const childTurns = Array.isArray(conv?.turns) ? conv.turns : [];
    const inhMessagesRaw = Array.isArray(source?.messages) ? source.messages : [];
    const inhTurnsRaw = Array.isArray(source?.turns) ? source.turns : [];

    if (!inhMessagesRaw.length || this._hasInheritedPrefix(childMessages, inhMessagesRaw)) {
      return { ...conv, forkFrom: forkMeta };
    }

    const tagTurnId = tid => (tid ? `inh-${tid}` : tid);
    const taggedTurns = inhTurnsRaw.map(t => ({
      ...t,
      id: tagTurnId(t.id),
      inherited: true,
    }));
    const taggedMessages = inhMessagesRaw.map((m, idx) => ({
      ...m,
      seq: idx + 1,
      itemId: `inh-${m.itemId || idx}`,
      turnId: tagTurnId(m.turnId),
      inherited: true,
      canFork: false,
    }));
    const offsetSeq = taggedMessages.length;
    const shiftedChildMessages = childMessages.map((m, idx) => ({
      ...m,
      seq: offsetSeq + idx + 1,
    }));

    return {
      ...conv,
      forkFrom: forkMeta,
      inheritedEventCount: taggedMessages.length,
      turns: [...taggedTurns, ...childTurns],
      messages: [...taggedMessages, ...shiftedChildMessages],
    };
  }

  async deleteSession(sessionId) {
    const id = safeKey(String(sessionId || '').trim());
    if (!id) throw new Error('缺少 sessionId');
    try {
      await this.provider.deleteSession?.(id);
    } catch {
      // Best-effort runtime cleanup; still tombstone in store so UI removes it reliably.
    }
    try {
      await unlink(this._forkSnapshotPath(id));
    } catch { /* No snapshot file to delete. */ }
    await this.storage.update(store => {
      delete store.sessions[id];
      store.sessionPrefs ||= {};
      store.sessionPrefs[id] = {
        deleted: true,
        deletedAt: new Date().toISOString(),
      };
    });
    this._emitCatalogUpdated('delete', id);
    return { ok: true, deletedId: id };
  }

  defaultImportPath() {
    const openaiStore = join(homedir(), '.dev-epoch-openai', 'store.json');
    if (existsSync(openaiStore)) return openaiStore;
    return join(homedir(), '.dev-epoch', 'store.json');
  }

  async importLegacyStore({ sourcePath = this.defaultImportPath(), preview = true } = {}) {
    const bytes = await readFile(sourcePath);
    if (bytes.length > 20 * 1024 * 1024) throw new Error('台账超过 20MB，请先拆分导出');
    const raw = parseStore(bytes.toString('utf8'));
    if (!Number.isInteger(raw.version) || raw.version < 1 || raw.version > 5) throw new Error('仅接受 v1–v5 台账（dev-epoch-openai 或 DSH）');
    const isV5 = raw.version === 5;
    const incoming = normalizeStore(raw);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const summary = {
      format: isV5 ? 'dev-epoch-openai (v5)' : `DSH (v${raw.version})`,
      projects: Object.keys(incoming.projects).length,
      tasks: Object.keys(incoming.tasks).length,
      conversations: Object.keys(incoming.sessions).length,
      statuses: incoming.statuses.length,
      merges: Object.keys(incoming.merges || {}).length,
      digest,
    };
    if (preview) return { preview: true, sourcePath, ...summary };
    const backupDir = join(this.storage.directory, 'imports');
    await mkdir(backupDir, { recursive: true });
    await copyFile(sourcePath, join(backupDir, `${isV5 ? 'openai' : 'dsh'}-${digest}.json`));
    return this.storage.update(store => {
      if (store.imports.some(item => item.digest === digest)) return { ok: true, alreadyImported: true, ...summary };
      if (Object.keys(store.projects).length || Object.keys(store.tasks).length) {
        throw new Error('导入仅支持空台账，避免覆盖现有项目；请改用独立数据目录导入。');
      }
      store.projects = incoming.projects;
      store.tasks = incoming.tasks;
      store.labelColors = incoming.labelColors;
      store.statuses = incoming.statuses;
      if (isV5) {
        store.sessions = incoming.sessions;
        store.merges = incoming.merges || {};
      } else {
        for (const [id, binding] of Object.entries(incoming.sessions)) {
          store.sessions[`dsh:local:${id}`] = {
            ...binding,
            ref: { provider: 'dsh', hostId: 'local', nativeId: id },
            forkFrom: binding.forkFrom ? { ...binding.forkFrom, sessionId: `dsh:local:${binding.forkFrom.sessionId}`, point: { kind: 'event', seq: binding.forkFrom.atSeq } } : null,
          };
        }
      }
      store.imports.push({ digest, sourcePath, importedAt: new Date().toISOString(), summary });
      return { ok: true, ...summary };
    });
  }

  _collectProjectsToSync(store, ruleId, wasGlobal, isGlobal) {
    const set = new Set();
    const allProjects = new Set([
      ...Object.keys(store.projects || {}),
      ...Object.keys(store.projectRules || {}),
    ]);
    for (const proj of allProjects) {
      const cfg = store.projectRules?.[proj];
      if (wasGlobal || isGlobal || (cfg?.ruleIds || []).includes(ruleId)) {
        set.add(proj);
      }
    }
    return [...set];
  }

  async saveRule(input) {
    let saved = null;
    let projectsToSync = [];
    await this.storage.update(store => {
      store.rules ||= {};
      const existing = input.id ? store.rules[safeKey(String(input.id))] || null : null;
      const wasGlobal = Boolean(existing?.global);
      saved = normalizeRuleInput(input, existing);
      safeKey(saved.id);
      store.rules[saved.id] = saved;
      // If a rule was changed from kind='rule' to 'prompt', detach it from projectRules
      if (existing?.kind === 'rule' && saved.kind === 'prompt') {
        for (const cfg of Object.values(store.projectRules || {})) {
          if (Array.isArray(cfg.ruleIds)) cfg.ruleIds = cfg.ruleIds.filter(id => id !== saved.id);
          if (Array.isArray(cfg.disabledGlobalIds)) cfg.disabledGlobalIds = cfg.disabledGlobalIds.filter(id => id !== saved.id);
        }
      }
      projectsToSync = this._collectProjectsToSync(store, saved.id, wasGlobal, saved.global);
    });
    const latestStore = this.storage.read();
    const syncedProjects = projectsToSync.map(p => syncProjectRulesToWorkspace(p, latestStore));
    if (syncedProjects.some(s => s.synced)) {
      const now = new Date().toISOString();
      await this.storage.update(store => {
        store.projectRules ||= {};
        for (const s of syncedProjects) {
          if (!s.synced || !s.project) continue;
          store.projectRules[s.project] = {
            ruleIds: [],
            disabledGlobalIds: [],
            syncMode: 'local',
            ...(store.projectRules[s.project] || {}),
            lastSyncedAt: now,
          };
        }
      });
    }
    return { ok: true, rule: saved, syncedProjects };
  }

  async deleteRule(input) {
    const id = safeKey(String(input.id || ''));
    if (!id) throw new Error('缺少规则 ID');
    let projectsToSync = [];
    await this.storage.update(store => {
      store.rules ||= {};
      const existing = store.rules[id];
      if (!existing) throw new Error('规则不存在');
      projectsToSync = this._collectProjectsToSync(store, id, Boolean(existing.global), false);
      delete store.rules[id];
      for (const cfg of Object.values(store.projectRules || {})) {
        if (Array.isArray(cfg.ruleIds)) cfg.ruleIds = cfg.ruleIds.filter(rid => rid !== id);
        if (Array.isArray(cfg.disabledGlobalIds)) cfg.disabledGlobalIds = cfg.disabledGlobalIds.filter(rid => rid !== id);
      }
    });
    const latestStore = this.storage.read();
    const syncedProjects = projectsToSync.map(p => syncProjectRulesToWorkspace(p, latestStore));
    return { ok: true, id, syncedProjects };
  }

  async importRulePresets(input = {}) {
    const wanted = Array.isArray(input.presetKeys) && input.presetKeys.length
      ? BUILTIN_PRESETS.filter(p => input.presetKeys.includes(p.presetKey))
      : BUILTIN_PRESETS;
    const added = [];
    const skipped = [];
    await this.storage.update(store => {
      store.rules ||= {};
      const existingTitles = new Set(Object.values(store.rules).map(r => r.title));
      for (const preset of wanted) {
        if (existingTitles.has(preset.title)) {
          skipped.push(preset.title);
          continue;
        }
        const rule = normalizeRuleInput(preset, null);
        store.rules[rule.id] = rule;
        existingTitles.add(rule.title);
        added.push(rule);
      }
    });
    return { ok: true, added, skipped };
  }

  async setProjectRules(input) {
    const projectInput = String(input.project || '').trim();
    if (!projectInput) throw new Error('缺少项目路径');
    let projectKey = projectInput;
    await this.storage.update(store => {
      store.rules ||= {};
      store.projectRules ||= {};
      projectKey = normalizeProjectPathKey(store, projectInput);
      const prev = store.projectRules[projectKey] || { ruleIds: [], disabledGlobalIds: [], syncMode: 'local' };
      const nextRuleIds = Array.isArray(input.ruleIds)
        ? [...new Set(input.ruleIds.filter(id => typeof id === 'string' && store.rules[id]?.kind === 'rule'))]
        : (prev.ruleIds || []);
      const nextDisabled = Array.isArray(input.disabledGlobalIds)
        ? [...new Set(input.disabledGlobalIds.filter(id => typeof id === 'string' && store.rules[id]?.global))]
        : (prev.disabledGlobalIds || []);
      const syncMode = input.syncMode === 'shared' ? 'shared' : (input.syncMode === 'local' ? 'local' : (prev.syncMode || 'local'));
      store.projectRules[projectKey] = {
        ...prev,
        ruleIds: nextRuleIds,
        disabledGlobalIds: nextDisabled,
        syncMode,
      };
    });
    const sync = syncProjectRulesToWorkspace(projectKey, this.storage.read());
    if (sync.synced) {
      await this.storage.update(store => {
        if (store.projectRules?.[projectKey]) {
          store.projectRules[projectKey].lastSyncedAt = new Date().toISOString();
        }
      });
    }
    return { ok: true, sync };
  }

  async syncRulesNow(input = {}) {
    const store = this.storage.read();
    const targets = input.project
      ? [normalizeProjectPathKey(store, input.project)]
      : [...new Set([...Object.keys(store.projects || {}), ...Object.keys(store.projectRules || {})])];
    const results = targets.map(p => syncProjectRulesToWorkspace(p, store));
    return { ok: true, results };
  }

  _decorateProviders(store) {
    return Object.values(store.providers || {}).map(p => ({
      ...p,
      hasApiKey: this.secrets.has(providerSecretKey(p.id)),
      apiKeyMasked: this.secrets.masked(providerSecretKey(p.id)),
    }));
  }

  _decorateMcpServers(store) {
    return Object.values(store.mcpServers || {}).map(s => ({
      ...s,
      envStatus: Object.fromEntries((s.envKeys || []).map(k => [k, this.secrets.masked(mcpEnvSecretKey(s.id, k))])),
    }));
  }

  async saveProvider(input) {
    const name = String(input.name || '').trim();
    if (!name || name.length > 80) throw new Error('供应商名称须为 1–80 个字符');
    const baseUrl = String(input.baseUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) throw new Error('必须填写 Base URL');
    try { new URL(baseUrl); } catch { throw new Error('Base URL 格式无效'); }
    const models = Array.isArray(input.models)
      ? [...new Set(input.models.map(m => String(m || '').trim()).filter(Boolean))].slice(0, 60)
      : typeof input.models === 'string'
        ? [...new Set(input.models.split(/[\r\n,，]+/).map(m => m.trim()).filter(Boolean))].slice(0, 60)
        : [];
    const defaultModel = String(input.defaultModel || models[0] || '').trim();
    if (defaultModel && !models.includes(defaultModel)) models.unshift(defaultModel);

    let saved = null;
    await this.storage.update(store => {
      store.providers ||= {};
      const existing = input.id ? store.providers[safeKey(String(input.id))] || null : null;
      const id = existing?.id || input.id || `prov-${randomUUID().slice(0, 8)}`;
      safeKey(id);
      const now = new Date().toISOString();
      const apiFormat = normalizeApiFormat(input.apiFormat ?? existing?.apiFormat ?? 'openai');
      const customHeaders = input.customHeaders !== undefined
        ? normalizeCustomHeaders(input.customHeaders)
        : (existing?.customHeaders || {});
      saved = {
        id,
        name,
        kind: 'openai-compat',
        apiFormat,
        baseUrl,
        defaultModel,
        models,
        ...(Object.keys(customHeaders).length ? { customHeaders } : {}),
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      store.providers[id] = saved;
    });
    if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      this.secrets.set(providerSecretKey(saved.id), input.apiKey.trim());
    } else if (input.clearApiKey) {
      this.secrets.delete(providerSecretKey(saved.id));
    }
    return {
      ok: true,
      provider: {
        ...saved,
        hasApiKey: this.secrets.has(providerSecretKey(saved.id)),
        apiKeyMasked: this.secrets.masked(providerSecretKey(saved.id)),
      },
    };
  }

  async deleteProvider(input) {
    const id = safeKey(String(input.id || ''));
    if (!id) throw new Error('缺少供应商 ID');
    await this.storage.update(store => {
      if (!store.providers?.[id]) throw new Error('供应商不存在');
      delete store.providers[id];
    });
    this.secrets.delete(providerSecretKey(id));
    return { ok: true, id };
  }

  async testProviderConfig(input) {
    const store = this.storage.read();
    const existing = input.id ? store.providers?.[input.id] : null;
    const baseUrl = String(input.baseUrl || existing?.baseUrl || '').trim();
    const apiFormat = normalizeApiFormat(input.apiFormat ?? existing?.apiFormat ?? 'openai');
    const customHeaders = input.customHeaders !== undefined
      ? normalizeCustomHeaders(input.customHeaders)
      : (existing?.customHeaders || {});
    const apiKey = (typeof input.apiKey === 'string' && input.apiKey.trim())
      ? input.apiKey.trim()
      : (existing ? this.secrets.get(providerSecretKey(existing.id)) : '');
    const model = String(input.defaultModel || input.model || existing?.defaultModel || '').trim();
    const res = await testOpenAiProvider({ baseUrl, apiKey, model, apiFormat, customHeaders });
    if (existing && res.models?.length) {
      await this.storage.update(st => {
        if (st.providers?.[existing.id]) {
          st.providers[existing.id].models = [...new Set([...(st.providers[existing.id].models || []), ...res.models])].slice(0, 60);
        }
      });
    }
    return res;
  }

  async saveMcpServer(input) {
    let saved = null;
    let isUpdate = false;
    const rawEnv = input.env && typeof input.env === 'object' && !Array.isArray(input.env) ? input.env : null;
    await this.storage.update(store => {
      store.mcpServers ||= {};
      let existing = input.id ? store.mcpServers[safeKey(String(input.id))] || null : null;
      if (!existing && input.upsertByName && input.name) {
        const cleanName = String(input.name).trim();
        existing = Object.values(store.mcpServers).find(s => s && s.name === cleanName) || null;
      }
      isUpdate = Boolean(existing);
      const incomingEnvKeys = rawEnv ? [...new Set([...(existing?.envKeys || []), ...Object.keys(rawEnv).filter(Boolean)])] : (input.envKeys ?? existing?.envKeys ?? []);
      saved = normalizeMcpServerInput({ ...input, envKeys: incomingEnvKeys }, existing);
      safeKey(saved.id);
      store.mcpServers[saved.id] = saved;
    });
    if (rawEnv) {
      for (const [k, v] of Object.entries(rawEnv)) {
        if (typeof v === 'string' && v.trim()) this.secrets.set(mcpEnvSecretKey(saved.id, k), v.trim());
      }
    }
    await this.mcpPool.disconnect(saved.id);
    return {
      ok: true,
      updated: isUpdate,
      server: {
        ...saved,
        envStatus: Object.fromEntries((saved.envKeys || []).map(k => [k, this.secrets.masked(mcpEnvSecretKey(saved.id, k))])),
      },
    };
  }

  async deleteMcpServer(input) {
    const id = safeKey(String(input.id || ''));
    if (!id) throw new Error('缺少 MCP ID');
    await this.mcpPool.disconnect(id);
    await this.storage.update(store => {
      if (!store.mcpServers?.[id]) throw new Error('MCP 服务不存在');
      delete store.mcpServers[id];
      for (const agent of Object.values(store.agents || {})) {
        if (Array.isArray(agent.mcpServerIds)) agent.mcpServerIds = agent.mcpServerIds.filter(x => x !== id);
      }
    });
    this.secrets.deletePrefix(`mcp:${id}:`);
    return { ok: true, id };
  }

  async testMcpServer(input) {
    const id = safeKey(String(input.id || ''));
    const srv = this.storage.read().mcpServers?.[id];
    if (!srv) throw new Error('请先保存该 MCP 服务再测试连接');
    const res = await this.mcpPool.testServer(srv);
    const now = new Date().toISOString();
    await this.storage.update(store => {
      if (store.mcpServers?.[id]) {
        store.mcpServers[id].cachedTools = res.tools;
        store.mcpServers[id].lastTestedAt = now;
      }
    });
    return { ...res, lastTestedAt: now };
  }

  async importMcpServersJson(input) {
    const entries = parseStandardMcpJson(input.json ?? input.text ?? '');
    const added = [];
    for (const item of entries) {
      const res = await this.saveMcpServer({ ...item, upsertByName: true });
      added.push(res.server);
    }
    return { ok: true, added };
  }

  async importCodexMcpServers(input = {}) {
    const sourcePath = String(input.sourcePath || defaultCodexConfigPath()).trim();
    if (!existsSync(sourcePath)) {
      throw new Error(`未找到 Codex 配置文件：${sourcePath}`);
    }
    const text = await readFile(sourcePath, 'utf8');
    const entries = parseCodexTomlMcpServers(text);
    const excludeSet = new Set(Array.isArray(input.excludeNames) ? input.excludeNames : []);
    const includeSet = Array.isArray(input.includeNames) && input.includeNames.length ? new Set(input.includeNames) : null;
    const filtered = entries.filter(e => !excludeSet.has(e.name) && (!includeSet || includeSet.has(e.name)));
    if (!filtered.length) throw new Error('在 Codex 配置中未找到可导入的 MCP 服务');
    const added = [];
    const updated = [];
    for (const item of filtered) {
      const res = await this.saveMcpServer({ ...item, upsertByName: true });
      if (res.updated) updated.push(res.server);
      else added.push(res.server);
    }
    return { ok: true, sourcePath, added, updated, total: added.length + updated.length };
  }

  async saveAgent(input) {
    let saved = null;
    await this.storage.update(store => {
      store.agents ||= {};
      const existing = input.id ? store.agents[safeKey(String(input.id))] || null : null;
      saved = normalizeAgentInput(input, existing, store);
      store.agents[saved.id] = saved;
    });
    return { ok: true, agent: saved };
  }

  async saveOrchestrator(input) {
    let saved = null;
    await this.storage.update(store => {
      store.orchestrators ||= {};
      const existing = input.id ? store.orchestrators[safeKey(String(input.id))] || null : null;
      saved = normalizeOrchestratorInput(input, existing, store);
      if (saved.isDefault) {
        for (const o of Object.values(store.orchestrators)) {
          if (o && o.id !== saved.id && o.isDefault) o.isDefault = false;
        }
      }
      store.orchestrators[saved.id] = saved;
    });
    return { ok: true, orchestrator: saved };
  }

  async deleteOrchestrator(input) {
    const id = safeKey(String(input.id || ''));
    if (!id) throw new Error('缺少编排器 ID');
    await this.storage.update(store => {
      if (!store.orchestrators?.[id]) throw new Error('编排器不存在');
      delete store.orchestrators[id];
      for (const sess of Object.values(store.sessions || {})) {
        if (sess && sess.orchestratorId === id) {
          delete sess.orchestratorId;
        }
      }
    });
    return { ok: true, id };
  }

  async cloneOrchestrator(input) {
    const srcId = safeKey(String(input.id || ''));
    if (!srcId) throw new Error('缺少源编排器 ID');
    let saved = null;
    await this.storage.update(store => {
      const src = store.orchestrators?.[srcId];
      if (!src) throw new Error('源编排器不存在');
      const customName = String(input.name || `${src.name} 副本`).trim();
      const clonedRoutes = (src.routes || []).map(r => ({ ...r, id: undefined, override: { ...(r.override || {}) } }));
      saved = normalizeOrchestratorInput({
        ...src,
        id: undefined,
        name: customName,
        isDefault: false,
        pinned: false,
        routes: clonedRoutes,
        layout: structuredClone(src.layout || { hub: { x: 0, y: 0 }, nodes: {}, detachedAgentIds: [] }),
      }, null, store);
      store.orchestrators ||= {};
      store.orchestrators[saved.id] = saved;
    });
    return { ok: true, orchestrator: saved };
  }

  async setSessionOrchestrator(input = {}) {
    const sessionId = safeKey(String(input.sessionId || '').trim());
    if (!sessionId) throw new Error('缺少 sessionId');
    const orchId = typeof input.orchestratorId === 'string' ? input.orchestratorId.trim() : '';
    const storeSnapshot = this.storage.read();
    const orch = orchId ? storeSnapshot.orchestrators?.[orchId] : null;
    if (orchId && !orch) throw new Error(`编排器不存在：${orchId}`);
    const enabled = Boolean(orchId || input.orchestratorEnabled);

    const parsed = parseSessionKey(sessionId);
    let guideResource = null;
    if (enabled && parsed.provider === 'agy') {
      const projectPath = storeSnapshot.sessions?.[sessionId]?.project || 'workspace';
      const guide = this.orchestrator.buildHubGuideForSession(sessionId, orchId, storeSnapshot.sessions?.[sessionId]?.allowedSpecialistIds || null);
      guideResource = {
        uri: `file:///${projectPath.replace(/\\/g, '/').replace(/^\/+/, '')}/.agents/rules/dev-epoch-orchestrator-hub.md`,
        mimeType: 'text/markdown',
        name: 'orchestrator-hub-guide.md',
        text: `（系统通知：本对话的 AI 编排器已切换，请从本轮起严格遵循以下最新编排协议与画布路由规则）\n\n${guide}`,
      };
    }

    await this.storage.update(store => {
      store.sessions ||= {};
      const existing = store.sessions[sessionId] || {
        ref: { provider: parsed.provider, hostId: parsed.hostId, nativeId: parsed.nativeId },
        project: '',
        versions: [],
        tasks: [],
        labels: [],
        note: '',
        boundAt: new Date().toISOString(),
      };
      if (enabled) {
        existing.orchestratorEnabled = true;
        if (orchId) existing.orchestratorId = orchId;
        else delete existing.orchestratorId;
        if (guideResource) existing.pendingOrchestratorResource = guideResource;
      } else {
        existing.orchestratorEnabled = false;
        delete existing.orchestratorId;
        delete existing.pendingOrchestratorResource;
      }
      store.sessions[sessionId] = existing;
    });

    if (parsed.provider === 'openai' && this.provider.openai?.setSessionOrchestrator) {
      this.provider.openai.setSessionOrchestrator(sessionId, { enabled, orchestratorId: orchId });
    }
    if (parsed.provider === 'agy' && this.provider.agy?.sessions?.has(parsed.nativeId)) {
      const rec = this.provider.agy.sessions.get(parsed.nativeId);
      if (rec) {
        rec.orchestratorEnabled = enabled;
        rec.orchestratorId = orchId;
      }
    }
    this._emitCatalogUpdated('orchestrator', sessionId);
    return {
      ok: true,
      sessionId,
      orchestratorEnabled: enabled,
      orchestratorId: orchId,
      orchestrator: orch ? {
        id: orch.id,
        name: orch.name,
        intensity: orch.intensity,
        taskType: orch.taskType,
        allowWrite: orch.policy?.allowWrite !== false,
      } : null,
    };
  }

  async deleteAgent(input) {
    const id = safeKey(String(input.id || ''));
    if (!id) throw new Error('缺少专精角色 ID');
    await this.storage.update(store => {
      if (!store.agents?.[id]) throw new Error('专精角色不存在');
      delete store.agents[id];
      for (const orch of Object.values(store.orchestrators || {})) {
        if (!orch) continue;
        if (Array.isArray(orch.routes)) {
          orch.routes = orch.routes.filter(r => r && r.targetAgentId !== id);
        }
        if (orch.layout) {
          if (orch.layout.nodes && Object.hasOwn(orch.layout.nodes, id)) delete orch.layout.nodes[id];
          if (Array.isArray(orch.layout.detachedAgentIds)) {
            orch.layout.detachedAgentIds = orch.layout.detachedAgentIds.filter(x => x !== id);
          }
        }
      }
    });
    return { ok: true, id };
  }

  async testAgentModel(input = {}) {
    const store = this.storage.read();
    const existing = input.id ? store.agents?.[input.id] : null;
    const engine = ['agy', 'codex', 'openai'].includes(input.engine)
      ? input.engine
      : (existing?.engine || 'openai');
    const model = String(input.model ?? existing?.model ?? '').trim();
    const reasoningEffort = String(input.reasoningEffort ?? existing?.reasoningEffort ?? '').trim().toLowerCase();

    if (engine === 'openai') {
      const providerId = String(input.providerId ?? existing?.providerId ?? '').trim();
      const prov = providerId ? store.providers?.[providerId] : Object.values(store.providers || {})[0];
      if (!prov) {
        return {
          ok: false,
          engine: 'openai',
          model,
          availableModels: [],
          error: '尚未配置 OpenAI 兼容模型供应商，请先前往「模型供应商」添加 DeepSeek / Ollama 等配置',
        };
      }
      const apiKey = this.secrets.get(providerSecretKey(prov.id));
      const targetModel = model || prov.defaultModel || prov.models?.[0] || '';
      try {
        const result = await probeOpenAiModel({
          baseUrl: prov.baseUrl,
          apiKey,
          model: targetModel,
          reasoningEffort,
          providerName: prov.name,
          apiFormat: prov.apiFormat || 'openai',
          customHeaders: prov.customHeaders || null,
        });
        return { ...result, availableModels: prov.models || [] };
      } catch (err) {
        return {
          ok: false,
          engine: 'openai',
          model: targetModel,
          availableModels: prov.models || [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (engine === 'codex') {
      if (!this.provider.codex) {
        return { ok: false, engine: 'codex', model, availableModels: [], error: 'Codex 运行时未启用' };
      }
      try {
        return await this.provider.codex.probeModel({ model, reasoningEffort });
      } catch (err) {
        return {
          ok: false,
          engine: 'codex',
          model: model || '默认模型',
          availableModels: this.provider.codex.availableModelSlugs?.() || [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (engine === 'agy') {
      const agy = this.provider.agy;
      if (!agy) throw new Error('Antigravity 运行时未启用');
      const startedAt = Date.now();
      if (agy.connect) await agy.connect();

      const extractModels = () => {
        const list = [];
        const add = (id, name) => {
          if (!id) return;
          if (!list.some(x => x.id === id)) list.push({ id: String(id), name: String(name || id) });
        };
        const sources = [agy.defaultMeta, ...((agy.sessions && typeof agy.sessions.values === 'function') ? [...agy.sessions.values()] : [])];
        for (const src of sources) {
          if (!src) continue;
          for (const m of src.models?.availableModels || []) add(m.modelId || m.id, m.name);
          for (const opt of src.configOptions || []) {
            if (opt?.id === 'model' && Array.isArray(opt.options)) {
              for (const c of opt.options) add(c.value, c.name);
            }
          }
        }
        return list;
      };

      let discovered = extractModels();
      // If Antigravity hasn't exposed available models yet, fetch via engineStatus()
      if (!discovered.length && agy.engineStatus) {
        const statuses = await agy.engineStatus();
        const st = statuses?.[0];
        for (const m of st?.models || []) {
          const id = m.modelId || m.id || m.value;
          if (id && !discovered.some(x => x.id === id)) discovered.push({ id: String(id), name: String(m.name || id) });
        }
      }
      const availableIds = discovered.map(m => m.id);
      const durationMs = Date.now() - startedAt;

      if (!model) {
        return {
          ok: true,
          engine: 'agy',
          model: availableIds[0] || 'Antigravity 默认模型',
          durationMs,
          availableModels: availableIds,
          message: `Antigravity CLI 已连接，默认模型可用${availableIds.length ? `（已发现 ${availableIds.length} 个可选模型）` : ''}`,
        };
      }

      if (availableIds.length) {
        const matched = discovered.find(m => m.id.toLowerCase() === model.toLowerCase() || m.name.toLowerCase() === model.toLowerCase());
        if (!matched) {
          return {
            ok: false,
            engine: 'agy',
            model,
            durationMs,
            availableModels: availableIds,
            error: `Antigravity 当前未提供模型「${model}」，请从下方可选模型中选择`,
          };
        }
        return {
          ok: true,
          engine: 'agy',
          model: matched.id,
          durationMs,
          availableModels: availableIds,
          message: `Antigravity 模型「${matched.name}」(${matched.id}) 校验通过（${durationMs}ms）`,
        };
      }

      return {
        ok: true,
        engine: 'agy',
        model,
        durationMs,
        availableModels: [],
        message: `Antigravity CLI 已连接（未上报静态模型列表，模型「${model}」将在首次委派时动态切换）`,
      };
    }

    throw new Error(`不支持的引擎：${engine}`);
  }

  close() {
    this.provider.close?.();
    void this.mcpPool.closeAll?.();
  }
}
