// Labels are inherited once when preparing a merge; later source edits must not undo manual edits.
export function labelUnion(...groups) {
  return [...new Set(groups.flatMap(group => Array.isArray(group) ? group : []).filter(label => typeof label === 'string' && label.trim()).map(label => label.trim()))];
}

export function sourceLabels(store, source) {
  const current = store.sessions?.[source.sessionId]?.labels;
  if (Array.isArray(current)) return labelUnion(current);
  if (Array.isArray(source.labels)) return labelUnion(source.labels);
  const operation = Object.values(store.operations || {}).find(op => op.kind === 'merge' && op.childId === source.sessionId);
  const merge = Object.values(store.merges || {}).find(m => m.childId === source.sessionId) || store.merges?.[operation?.input?.mergeId || operation?.id];
  return labelUnion(merge?.inheritedLabels);
}

export const inheritedMergeLabels = (store, sources) => labelUnion(...sources.map(source => sourceLabels(store, source)));
