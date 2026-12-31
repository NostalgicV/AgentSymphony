import * as React from 'react';
import { bridge } from './bridge.mjs';
import { getWorkspaceRepos, workspaceCategoryKey } from '../shared/board-shared.mjs';

const listeners = new Set();

function notify() {
  for (const fn of listeners) fn();
}

export function clearWorkspaceReposCache() {
  notify();
}

export function setWorkspaceReposCache() {
  notify();
}

/**
 * Scan local immediate `.git` subdirectories on-demand ONLY when user clicks
 * "扫描本地子仓库" inside the Manage Repos modal. Never auto-creates groups!
 */
export async function scanWorkspaceRepoCandidates(workspace) {
  const key = workspaceCategoryKey(workspace);
  if (!key) return [];
  try {
    const res = await bridge.get(`/workspace/repos?cwd=${encodeURIComponent(workspace)}`);
    return Array.isArray(res?.candidates) ? res.candidates : [];
  } catch {
    return [];
  }
}

/**
 * Return ONLY explicitly user-created repositories/modules stored in `store.workspaceRepos`.
 */
export function useWorkspaceRepos(workspace, store) {
  return React.useMemo(() => getWorkspaceRepos(store, workspace), [store, workspace]);
}

/**
 * Return map of wsKey -> explicitly user-created repos for multiple workspaces.
 */
export function useMultiWorkspaceRepos(paths, store) {
  const sig = (paths || []).filter(Boolean).map(workspaceCategoryKey).sort().join('|');
  return React.useMemo(() => {
    const map = new Map();
    for (const p of paths || []) {
      const k = workspaceCategoryKey(p);
      if (!k) continue;
      map.set(k, getWorkspaceRepos(store, p));
    }
    return map;
  }, [sig, store?.workspaceRepos]);
}
