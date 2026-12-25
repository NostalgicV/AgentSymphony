/** Shared workspace catalog for Home, Canvas, Board, and Chat; discovery never writes the ledger. */
export function workspaceIdentity(path) {
  if (typeof path !== 'string') return '';
  const value = path.trim();
  if (!value) return '';
  if (/^[a-z]:[\\/]/i.test(value) || /^\\\\/.test(value)) {
    const windows = value.replaceAll('/', '\\');
    return (/^[a-z]:\\*$/i.test(windows) ? windows.slice(0, 2) + '\\' : windows.replace(/\\+$/, '')).toLowerCase();
  }
  return value === '/' ? value : value.replace(/\/+$/, '');
}

export const sameWorkspace = (a, b) => workspaceIdentity(a) === workspaceIdentity(b);

export function workspaceOf(session, data) {
  const bound = data.store?.sessions?.[session.id]?.project;
  return typeof bound === 'string' && bound.trim() ? bound : session.cwd || '';
}

export function listWorkspaces(data) {
  const entries = new Map();
  const basename = path => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
  for (const project of Object.values(data.store?.projects || {})) {
    const key = workspaceIdentity(project?.path);
    if (!key) continue;
    entries.set(key, {
      ...project,
      path: project.path,
      name: (typeof project.name === 'string' && project.name.trim()) || basename(project.path),
      versions: Array.isArray(project.versions) ? project.versions : [],
      count: 0,
    });
  }
  for (const session of data.sessions || []) {
    const path = workspaceOf(session, data);
    const key = workspaceIdentity(path);
    if (!key) continue;
    if (!entries.has(key)) entries.set(key, { path, name: basename(path), versions: [], count: 0 });
    entries.get(key).count++;
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}
