import { providerOf } from '../shared/session-id.mjs';

// Browser-safe projection of recorded merge relationships. Never reads chat bodies.
export function mergeLineageIndex(data) {
  const store = data.store || {}, bindings = store.sessions || {};
  const merges = new Map();
  for (const merge of Object.values(store.merges || {})) if (merge.childId) merges.set(merge.childId, merge);
  for (const operation of Object.values(store.operations || {})) {
    if (operation.kind === 'merge' && operation.childId && !merges.has(operation.childId)) {
      const merge = store.merges?.[operation.input?.mergeId || operation.id];
      if (merge) merges.set(operation.childId, merge);
    }
  }
  const sessions = new Map((data.sessions || []).map(session => [session.id, session]));
  return id => {
    const binding = bindings[id], merge = store.merges?.[binding?.mergeId] || merges.get(id);
    const recorded = merge?.sources || binding?.mergeFrom;
    const sources = Array.isArray(recorded) ? recorded.filter(source => typeof source?.sessionId === 'string' && source.sessionId) : [];
    return {
      session: sessions.get(id), binding, merge, sources,
      merged: !!(merge || binding?.mergeId || binding?.mergeFrom?.length),
      incomplete: !!(binding?.mergeId && !merge && !sources.length) || !!(recorded?.length && sources.length !== recorded.length) || !!(merge && !sources.length),
    };
  };
}

export const LINEAGE_NODE_WIDTH = 280, LINEAGE_NODE_HEIGHT = 154;

export function buildMergeLineage(data, rootId) {
  const lookup = mergeLineageIndex(data), nodes = new Map(), edges = [], warnings = [];
  const colors = new Map();
  const ensure = (id, fallback) => {
    if (nodes.has(id)) return nodes.get(id);
    const record = lookup(id), session = record.session;
    const node = {
      id,
      provider: session?.ref?.provider || record.binding?.ref?.provider || providerOf(id),
      title: (session && !session.unavailable ? session.title : null) || record.binding?.title || fallback?.title || session?.title || id,
      cwd: session?.cwd || record.binding?.project || fallback?.cwd || '',
      current: id === rootId, merged: record.merged, incomplete: record.incomplete,
      unavailable: !session || !!session.unavailable, sources: record.sources, depth: 0,
    };
    nodes.set(id, node);
    if (node.incomplete) warnings.push(`${node.title}：合并来源记录不完整，无法继续追溯。`);
    return node;
  };
  ensure(rootId);
  const stack = [{ id: rootId, index: 0 }];
  colors.set(rootId, 1);
  while (stack.length) {
    const frame = stack.at(-1), node = nodes.get(frame.id);
    if (frame.index >= node.sources.length) { colors.set(frame.id, 2); stack.pop(); continue; }
    const source = node.sources[frame.index++];
    if (node.sources.slice(0, frame.index - 1).some(previous => previous.sessionId === source.sessionId)) continue;
    ensure(source.sessionId, source);
    const cycle = colors.get(source.sessionId) === 1;
    edges.push({ source: source.sessionId, target: node.id, throughTurnId: source.throughTurnId || null, cycle });
    if (cycle) warnings.push('检测到循环合并关系，已用虚线标记；该处停止递归。');
    else if (!colors.has(source.sessionId)) { colors.set(source.sessionId, 1); stack.push({ id: source.sessionId, index: 0 }); }
  }
  const incoming = new Map([...nodes.keys()].map(id => [id, 0])), upstream = new Map();
  for (const edge of edges) if (!edge.cycle) {
    incoming.set(edge.source, incoming.get(edge.source) + 1);
    if (!upstream.has(edge.target)) upstream.set(edge.target, []);
    upstream.get(edge.target).push(edge.source);
  }
  const queue = [...nodes.keys()].filter(id => incoming.get(id) === 0);
  for (let index = 0; index < queue.length; index++) {
    const node = nodes.get(queue[index]);
    for (const sourceId of upstream.get(node.id) || []) {
      const source = nodes.get(sourceId);
      source.depth = Math.max(source.depth, node.depth + 1);
      incoming.set(sourceId, incoming.get(sourceId) - 1);
      if (incoming.get(sourceId) === 0) queue.push(sourceId);
    }
  }
  const levels = Math.max(...[...nodes.values()].map(node => node.depth)) + 1;
  const columns = Array.from({ length: levels }, () => []);
  for (const node of nodes.values()) columns[levels - 1 - node.depth].push(node);
  let lanes = 0;
  for (const edge of edges) if (edge.cycle || nodes.get(edge.source).depth - nodes.get(edge.target).depth > 1) edge.routeY = 24 + lanes++ * 14;
  const top = 64 + lanes * 14;
  const height = top + 32 + Math.max(...columns.map(column => column.length)) * (LINEAGE_NODE_HEIGHT + 36);
  for (let column = 0; column < columns.length; column++) {
    const rows = columns[column];
    rows.forEach((node, index) => {
      node.x = 32 + column * (LINEAGE_NODE_WIDTH + 100);
      node.y = top + (height - top - 32 - rows.length * (LINEAGE_NODE_HEIGHT + 36)) / 2 + index * (LINEAGE_NODE_HEIGHT + 36);
    });
  }
  const unavailable = [...nodes.values()].filter(node => node.unavailable).length;
  if (unavailable) warnings.push(`${unavailable} 个会话未在当前目录加载，已保留其节点和已记录的来源关系。`);
  if (data.partial) warnings.push('当前会话目录尚未完整加载；脉络按本机已记录的合并关系展示。');
  return {
    rootId, nodes: [...nodes.values()], edges, levels,
    width: 64 + levels * LINEAGE_NODE_WIDTH + (levels - 1) * 100, height,
    warnings: [...new Set(warnings)],
  };
}
