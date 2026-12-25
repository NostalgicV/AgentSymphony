import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { safeKey } from '../storage/store.mjs';
import { compareTaskOrder } from './task-order.mjs';

export const TASK_STATUSES = ['open', 'review', 'coding', 'integration', 'testing', 'release'];
const DEFAULT_STATUS_NAMES = { open: '打开', review: '评审', coding: '编码', integration: '联调', testing: '测试', release: '上线' };
const API_PREFIX = '/api/dev-epoch';

function nonEmptyString(x) { return typeof x === 'string' ? x.trim() : ''; }
function stringList(x) { return Array.isArray(x) ? [...new Set(x.filter(v => typeof v === 'string' && v.trim()).map(v => safeKey(v.trim())))] : []; }
function sendJson(res, status, body) { res.status = status; res.body = body; }
function sendFailure(res, e) { sendJson(res, 500, { error: e.message }); }
function readBody(req) { return Promise.resolve(req.body); }

export function createCore(storage, provider) {
  const readStore = () => storage.read();
  const writeStore = value => storage.write(value);
  const storeFile = () => storage.file;
  const sessionCatalog = async () => provider.list();
  const conversationOf = async (_get, id) => provider.conversation(id);

  function ensureProject(store, path, displayName) {
    const existing = store.projects[path];
    if (existing !== undefined) {
      if (displayName !== '' && nonEmptyString(existing.name) === '') existing.name = displayName;
      return existing;
    }
    const project = { path, name: displayName !== '' ? displayName : basename(path) || path, versions: [] };
    store.projects[path] = project;
    return project;
  }

  function taskIdOf(store, project, version, title) {
    const slug = title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    const base = `${basename(project) || 'p'}-${createHash('sha256').update(project).digest('hex').slice(0, 8)}-${version}-${slug || 'task'}`;
    let id = base;
    let n = 2;
    while (store.tasks[id] !== undefined && store.tasks[id].title !== title) id = `${base}-${n++}`;
    return id;
  }

  function registerRoutes(webServer, getSessionQuery) {
    const read = (path, handler) => {
      webServer.register({
        kind: 'exact',
        path: `${API_PREFIX}${path}`,
        handler: async (req, res) => {
          try { await handler(req, res); }
          catch (error) { sendFailure(res, error); }
        },
      });
    };
    const write = (path, handler) => {
      webServer.register({
        kind: 'exact',
        path: `${API_PREFIX}${path}`,
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: '该端点是写操作，只接受 POST' }); return; }
          try { const body = await readBody(req); await handler(body, res); }
          catch (error) { sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
        },
      });
    };

    read('/state', async (_req, res) => {
      const catalog = await sessionCatalog(getSessionQuery);
      const store = readStore();
      sendJson(res, 200, {
        store, sessions: catalog.sessions, warning: catalog.warning,
        statuses: store.statuses, statusLabels: DEFAULT_STATUS_NAMES, storePath: storeFile(),
      });
    });

    read('/conversation', async (req, res) => {
      const id = new URL(req.url ?? '/', 'http://localhost').searchParams.get('id') ?? '';
      if (id.trim() === '') { sendJson(res, 400, { error: '必须给会话 id' }); return; }
      sendJson(res, 200, await conversationOf(getSessionQuery, id.trim()));
    });

    write('/project', async (body, res) => {
      const project = nonEmptyString(body.project);
      if (project === '') throw new Error('必须给项目路径 project');
      const displayName = nonEmptyString(body.name);
      const initialVersion = nonEmptyString(body.initialVersion);
      const store = readStore();
      const entry = ensureProject(store, project, displayName);
      if (displayName !== '') entry.name = displayName;
      if (initialVersion !== '' && !entry.versions.some(item => item.id === initialVersion)) {
        entry.versions.push({
          id: initialVersion,
          name: nonEmptyString(body.initialVersionName) || initialVersion,
          note: '',
          status: 'active',
          createdAt: new Date().toISOString(),
          endedAt: null,
        });
      }
      writeStore(store);
      sendJson(res, 200, { ok: true, project: store.projects[project] });
    });

    write('/version', async (body, res) => {
      const project = nonEmptyString(body.project);
      const id = nonEmptyString(body.id);
      if (project === '') throw new Error('必须给项目路径 project');
      if (id === '') throw new Error('必须给迭代号 id');
      const store = readStore();
      const entry = ensureProject(store, project, nonEmptyString(body.projectName));
      const version = entry.versions.find(item => item.id === id);
      if (body.status !== undefined && !['done', 'active'].includes(body.status)) throw new Error('迭代状态无效');
      const status = body.status ?? version?.status ?? 'active';
      if (version === undefined) {
        entry.versions.push({
          id, name: nonEmptyString(body.name) !== '' ? nonEmptyString(body.name) : id,
          note: nonEmptyString(body.note), status,
          createdAt: new Date().toISOString(), endedAt: status === 'done' ? new Date().toISOString() : null,
        });
      } else {
        if (nonEmptyString(body.name) !== '') version.name = nonEmptyString(body.name);
        if (body.note !== undefined) version.note = nonEmptyString(body.note);
        version.status = status;
        if (status === 'done' && version.endedAt === null) version.endedAt = new Date().toISOString();
        if (status === 'active') version.endedAt = null;
      }
      writeStore(store);
      sendJson(res, 200, { ok: true, project: store.projects[project] });
    });

    write('/task', async (body, res) => {
      const project = nonEmptyString(body.project);
      const version = nonEmptyString(body.version);
      const title = nonEmptyString(body.title);
      const id = nonEmptyString(body.id);
      if (project === '') throw new Error('必须给项目路径 project');
      if (version === '') throw new Error('必须给迭代号 version');
      if (id === '' && title === '') throw new Error('新建任务必须给标题 title');
      const store = readStore();
      const entry = ensureProject(store, project, nonEmptyString(body.projectName));
      if (!entry.versions.some(item => item.id === version)) throw new Error(`项目里没有迭代 ${version}（先在面板上新建）`);
      const existing = id !== '' ? store.tasks[id] : Object.values(store.tasks).find(task => task.project === project && task.version === version && task.title === title);
      const statusIds = store.statuses.map(item => item.id);
      const requested = body.status === undefined ? undefined : String(body.status);
      if (requested !== undefined && !statusIds.includes(requested)) throw new Error(`没有这个任务状态：${requested}`);
      const status = requested ?? (existing?.status !== undefined && statusIds.includes(existing.status) ? existing.status : statusIds[0]);
      const placing = Object.hasOwn(body, 'beforeId');
      let column, insertionIndex;
      if (placing) {
        if (!id || !existing || existing.project !== project || existing.version !== version) throw new Error('任务已不存在或不属于当前迭代，请刷新看板');
        if (requested === undefined || (body.beforeId !== null && typeof body.beforeId !== 'string')) throw new Error('请指定目标状态和有效的排序位置');
        column = Object.values(store.tasks).filter(task => task.project === project && task.version === version && task.status === status).sort(compareTaskOrder);
        const previousIndex = column.indexOf(existing);
        if (previousIndex >= 0) column.splice(previousIndex, 1);
        insertionIndex = body.beforeId === null ? column.length : column.findIndex(task => task.id === body.beforeId);
        if (insertionIndex < 0) throw new Error('目标位置已变更，请刷新看板');
      }
      const labels = body.labels === undefined ? undefined : stringList(body.labels);
      if (existing === undefined) {
        if (title === '') throw new Error('新建任务必须给标题 title');
        const taskId = id !== '' ? id : taskIdOf(store, project, version, title);
        store.tasks[taskId] = {
          id: taskId, project, version, title, status, labels: labels ?? [],
          note: nonEmptyString(body.note), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        };
        writeStore(store);
        sendJson(res, 200, { ok: true, task: store.tasks[taskId], created: true });
        return;
      }
      if (title !== '' && existing.title !== title) existing.title = title;
      if (body.note !== undefined) existing.note = nonEmptyString(body.note);
      if (body.version !== undefined && nonEmptyString(body.version) !== '' && existing.version !== version) throw new Error('任务不能换迭代（换迭代请新建一条）');
      if (existing.status !== status) delete existing.boardOrder;
      existing.status = status;
      if (placing) {
        column.splice(insertionIndex, 0, existing);
        column.forEach((task, index) => { task.boardOrder = index; });
      }
      if (labels !== undefined) existing.labels = labels;
      if (!Array.isArray(existing.labels)) existing.labels = [];
      existing.updatedAt = new Date().toISOString();
      writeStore(store);
      sendJson(res, 200, { ok: true, task: existing, created: false });
    });

    write('/status', async (body, res) => {
      const store = readStore();
      const action = nonEmptyString(body.action);
      const id = nonEmptyString(body.id);
      const list = store.statuses;
      if (action === 'add') {
        const name = nonEmptyString(body.name);
        if (name === '') throw new Error('新状态必须给名字 name');
        let newId = nonEmptyString(body.id) || `s${Date.now().toString(36)}`;
        while (list.some(item => item.id === newId)) newId = `${newId}x`;
        const color = typeof body.color === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(body.color.trim()) ? body.color.trim().toLowerCase() : '';
        list.push({ id: newId, name, color });
        writeStore(store);
        sendJson(res, 200, { ok: true, statuses: store.statuses, id: newId });
        return;
      }
      if (id === '') throw new Error('必须给状态 id');
      const index = list.findIndex(item => item.id === id);
      if (index < 0) throw new Error(`没有这个状态：${id}`);
      if (action === 'rename') {
        const name = nonEmptyString(body.name);
        if (name === '') throw new Error('名字不能为空');
        list[index].name = name;
      } else if (action === 'recolor') {
        const color = typeof body.color === 'string' ? body.color.trim().toLowerCase() : '';
        if (color !== '' && !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(color)) throw new Error('color 只接受 #rgb 或 #rrggbb');
        list[index].color = color;
      } else if (action === 'move') {
        const direction = body.direction === 'up' ? -1 : body.direction === 'down' ? 1 : 0;
        if (direction === 0) throw new Error('direction 只能是 up 或 down');
        const target = index + direction;
        if (target < 0 || target >= list.length) throw new Error('已经到头了');
        const [item] = list.splice(index, 1);
        list.splice(target, 0, item);
      } else if (action === 'remove') {
        if (list.length <= 1) throw new Error('至少要保留一个状态');
        const fallback = list.find(item => item.id !== id)?.id;
        for (const task of Object.values(store.tasks)) {
          if (task.status === id) { task.status = fallback; delete task.boardOrder; }
        }
        list.splice(index, 1);
      } else {
        throw new Error('action 只能是 add / rename / recolor / move / remove');
      }
      writeStore(store);
      sendJson(res, 200, { ok: true, statuses: store.statuses });
    });

    write('/task/delete', async (body, res) => {
      const id = nonEmptyString(body.id);
      if (id === '') throw new Error('必须给任务 id');
      const store = readStore();
      const existed = store.tasks[id] !== undefined;
      delete store.tasks[id];
      for (const binding of Object.values(store.sessions)) {
        if (!Array.isArray(binding.tasks)) continue;
        binding.tasks = binding.tasks.filter(taskId => taskId !== id);
      }
      writeStore(store);
      sendJson(res, 200, { ok: true, removed: existed });
    });

    write('/bind', async (body, res) => {
      const sessionId = nonEmptyString(body.sessionId);
      const project = nonEmptyString(body.project);
      if (sessionId === '') throw new Error('必须给 sessionId');
      if (project === '') throw new Error('必须给项目路径 project');
      const versions = stringList(body.versions);
      const tasks = stringList(body.tasks);
      const labels = stringList(body.labels);
      const store = readStore();
      const entry = ensureProject(store, project, nonEmptyString(body.projectName));
      for (const id of versions) if (!entry.versions.some(item => item.id === id)) throw new Error(`项目里没有迭代 ${id}（先在面板上新建）`);
      for (const id of tasks) if (store.tasks[id] === undefined) throw new Error(`没有这个需求任务：${id}`);
      const previous = store.sessions[sessionId];
      const forkFrom = previous?.forkFrom ?? null;
      store.sessions[sessionId] = {
        ...(previous?.ref ? { ref: previous.ref } : {}),
        ...(previous?.title ? { title: previous.title } : {}),
        project, versions, tasks, tasksExplicit: true, labels,
        note: nonEmptyString(body.note), forkFrom,
        ...(previous?.mergeId ? { mergeId: previous.mergeId, mergeFrom: previous.mergeFrom } : {}),
        boundAt: new Date().toISOString(),
      };
      writeStore(store);
      sendJson(res, 200, { ok: true, binding: store.sessions[sessionId] });
    });

    write('/fork-record', async (body, res) => {
      const childId = nonEmptyString(body.childId);
      const parentId = nonEmptyString(body.parentId);
      if (childId === '') throw new Error('必须给 childId');
      if (parentId === '') throw new Error('必须给 parentId');
      const atSeq = Number.isInteger(body.atSeq) && body.atSeq >= 0 ? body.atSeq : null;
      const store = readStore();
      const parent = store.sessions[parentId];
      const project = nonEmptyString(body.project) !== '' ? nonEmptyString(body.project) : parent?.project ?? '';
      const versions = stringList(body.versions).length > 0 ? stringList(body.versions) : parent?.versions ?? [];
      const tasks = stringList(body.tasks);
      const existing = store.sessions[childId] ?? {
        project, versions, tasks, labels: parent?.labels ?? [], note: '', forkFrom: null, boundAt: new Date().toISOString(),
      };
      existing.forkFrom = { sessionId: parentId, atSeq, at: new Date().toISOString() };
      if (project !== '') existing.project = project;
      if (versions.length > 0) existing.versions = versions;
      existing.tasks = tasks;
      if (tasks.length > 0) existing.tasksExplicit = true;
      store.sessions[childId] = existing;
      writeStore(store);
      sendJson(res, 200, { ok: true, binding: existing });
    });

    write('/unbind', async (body, res) => {
      const sessionId = nonEmptyString(body.sessionId);
      if (sessionId === '') throw new Error('必须给 sessionId');
      const store = readStore();
      const existed = store.sessions[sessionId] !== undefined;
      delete store.sessions[sessionId];
      writeStore(store);
      sendJson(res, 200, { ok: true, removed: existed });
    });

    write('/label-color', async (body, res) => {
      const label = nonEmptyString(body.label);
      if (label === '') throw new Error('必须给标签名 label');
      const raw = typeof body.color === 'string' ? body.color.trim() : body.color === null ? '' : undefined;
      if (raw === undefined) throw new Error('color 必须是字符串或 null');
      const store = readStore();
      if (store.labelColors === undefined || store.labelColors === null) store.labelColors = {};
      if (raw === '') {
        delete store.labelColors[label];
        writeStore(store);
        sendJson(res, 200, { ok: true, label, color: null });
        return;
      }
      const color = raw.toLowerCase();
      if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(color)) throw new Error('color 只接受 #rgb 或 #rrggbb');
      store.labelColors[label] = color;
      writeStore(store);
      sendJson(res, 200, { ok: true, label, color });
    });
  }

  const routes = new Map();
  registerRoutes({ register({ path, handler }) { routes.set(path, handler); } }, () => provider);
  return {
    async dispatch(method, path, body = {}) {
      const url = new URL(path, 'http://local');
      const handler = routes.get(API_PREFIX + url.pathname);
      if (!handler) throw new Error('未知操作：' + url.pathname);
      if (method !== 'GET' && method !== 'POST') throw new Error('不支持的方法');
      for (const key of ['id', 'sessionId', 'childId', 'parentId', 'project']) if (typeof body[key] === 'string') safeKey(body[key]);
      const run = async () => {
        const res = {};
        await handler({ method, url: url.pathname + url.search, body }, res);
        if (res.status >= 400) throw new Error(res.body?.error || '操作失败');
        return res.body;
      };
      return method === 'POST' ? storage.exclusive(run) : run();
    },
  };
}
