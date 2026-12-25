import { execFile } from 'node:child_process';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'coverage',
  '.cache', '.turbo', '.parcel-cache', '.preview-data', '.venv', 'venv', '__pycache__', 'target',
]);

const MIME_BY_EXT = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.css': 'text/css',
  '.html': 'text/html',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.sh': 'text/x-shellscript',
  '.ps1': 'text/plain',
};

function normalizeSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

function assertInsideWorkspace(cwd, relPath) {
  if (!cwd || !isAbsolute(cwd)) throw new Error('工作区路径必须是绝对路径');
  if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('文件路径不能为空');
  const root = resolve(cwd);
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('不允许访问工作区之外的路径');
  }
  return { root, abs, rel: normalizeSlashes(rel) };
}

async function runGit(cwd, args, { maxBuffer = 2 * 1024 * 1024 } = {}) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer,
    encoding: 'utf8',
  });
  return stdout;
}

async function isGitRepo(cwd) {
  try {
    const out = await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

async function walkWorkspaceFiles(root, maxFiles = 1500) {
  const results = [];
  const queue = [''];
  while (queue.length && results.length < maxFiles) {
    const relDir = queue.shift();
    const absDir = relDir ? resolve(root, relDir) : root;
    let entries;
    try { entries = await readdir(absDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith('.git')) {
          queue.push(relDir ? `${relDir}/${entry.name}` : entry.name);
        }
      } else if (entry.isFile()) {
        results.push(relDir ? `${relDir}/${entry.name}` : entry.name);
      }
    }
  }
  return results;
}

function scoreMatch(relPath, query) {
  if (!query) return 100 - Math.min(80, relPath.length * 0.2);
  const q = query.toLowerCase();
  const pathLow = relPath.toLowerCase();
  const nameLow = basename(pathLow);
  if (nameLow === q) return 1000;
  if (nameLow.startsWith(q)) return 800 - nameLow.length;
  if (nameLow.includes(q)) return 600 - nameLow.indexOf(q);
  if (pathLow.includes(q)) return 400 - pathLow.indexOf(q);
  // Subsequence fuzzy check
  let qi = 0;
  for (let i = 0; i < pathLow.length && qi < q.length; i++) {
    if (pathLow[i] === q[qi]) qi++;
  }
  if (qi === q.length) return 200 - pathLow.length * 0.3;
  return -1;
}

export async function listWorkspaceFiles(cwd, query = '', limit = 30) {
  if (!cwd || !isAbsolute(cwd)) return { cwd: cwd || '', files: [], isGit: false };
  const exists = await stat(cwd).then(s => s.isDirectory(), () => false);
  if (!exists) return { cwd, files: [], isGit: false };

  const git = await isGitRepo(cwd);
  let allPaths = [];
  if (git) {
    try {
      const out = await runGit(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
      allPaths = out.split('\0').filter(Boolean).map(normalizeSlashes).slice(0, 4000);
    } catch {
      allPaths = await walkWorkspaceFiles(cwd);
    }
  } else {
    allPaths = await walkWorkspaceFiles(cwd);
  }

  const q = String(query || '').trim();
  const ranked = [];
  for (const relPath of allPaths) {
    const score = scoreMatch(relPath, q);
    if (score >= 0) ranked.push({ relPath, score });
  }
  ranked.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));

  const files = ranked.slice(0, Math.max(1, Math.min(80, limit))).map(({ relPath }) => {
    const d = dirname(relPath);
    return {
      path: relPath,
      name: basename(relPath),
      dir: d === '.' ? '' : normalizeSlashes(d),
    };
  });
  return { cwd, files, isGit: git, total: allPaths.length };
}

export async function readWorkspaceFileContext(cwd, relPath, maxBytes = 120000, { startLine = 0, endLine = 0 } = {}) {
  const { abs, rel } = assertInsideWorkspace(cwd, relPath);
  const info = await stat(abs);
  if (!info.isFile()) throw new Error(`不是可读取的文件：${rel}`);
  const buf = await readFile(abs);
  // Reject obvious binary buffers containing NUL byte in header sample
  if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
    throw new Error(`暂不支持将二进制文件作为文本引用：${rel}`);
  }
  const fullText = buf.toString('utf8');
  const ext = extname(rel).toLowerCase();
  if (startLine > 0 || endLine > 0) {
    const allLines = fullText.split(/\r?\n/);
    const s = Math.max(1, Number(startLine) || 1);
    const e = Math.min(allLines.length, Number(endLine) || (s + 240));
    const sliced = allLines.slice(s - 1, Math.max(s - 1, e)).map((l, i) => `${s + i}: ${l}`).join('\n');
    const capped = sliced.length > maxBytes ? `${sliced.slice(0, maxBytes)}\n\n[... 已截断 ...]` : sliced;
    return {
      path: rel,
      name: basename(rel),
      uri: pathToFileURL(abs).href,
      mimeType: MIME_BY_EXT[ext] || 'text/plain',
      text: `${capped}\n\n[文件共 ${allLines.length} 行，当前展示 L${s}-L${e}]`,
      truncated: s > 1 || e < allLines.length || sliced.length > maxBytes,
      totalLines: allLines.length,
    };
  }
  const slice = buf.subarray(0, maxBytes);
  const text = slice.toString('utf8');
  const truncated = buf.length > maxBytes;
  const totalLines = fullText.split(/\r?\n/).length;
  return {
    path: rel,
    name: basename(rel),
    uri: pathToFileURL(abs).href,
    mimeType: MIME_BY_EXT[ext] || 'text/plain',
    text: truncated ? `${text}\n\n[... 已截断，仅附带前 ${maxBytes} 字节（文件共 ${totalLines} 行，可传 startLine/endLine 分段读取） ...]` : text,
    truncated,
    totalLines,
  };
}

const SKIP_BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.zip', '.jar', '.war',
  '.class', '.exe', '.dll', '.so', '.dylib', '.woff', '.woff2', '.ttf', '.eot', '.mp3', '.mp4',
  '.lock', '.min.js', '.map',
]);

export async function searchWorkspaceText(cwd, query, { fileFilter = '', maxHits = 60 } = {}) {
  const q = String(query || '').trim();
  if (!q || !cwd || !isAbsolute(cwd)) return '搜索关键词为空或工作区无效';
  const exists = await stat(cwd).then(s => s.isDirectory(), () => false);
  if (!exists) return `工作区目录不存在：${cwd}`;

  const cleanFilter = String(fileFilter || '').trim().toLowerCase();
  const limit = Math.max(10, Math.min(120, Number(maxHits) || 60));

  // 1. Fast path: ripgrep (rg) if installed on host — searches huge Java/TS repos in tens of ms
  try {
    const rgArgs = [
      '--no-heading',
      '--line-number',
      '--ignore-case',
      '--fixed-strings',
      '--max-count', '8',
      '--max-filesize', '512K',
      '--glob', '!.git/**',
      '--glob', '!node_modules/**',
      '--glob', '!target/**',
      '--glob', '!dist/**',
      '--glob', '!build/**',
      '--glob', '!.idea/**',
      q,
      '.',
    ];
    const { stdout } = await execFileAsync('rg', rgArgs, {
      cwd,
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
    });
    const rawLines = String(stdout || '').split(/\r?\n/).filter(Boolean);
    const hits = [];
    for (const line of rawLines) {
      const normalized = line.replace(/^\.[\\/]/, '').replace(/\\/g, '/');
      const colonIdx = normalized.indexOf(':');
      if (colonIdx <= 0) continue;
      const relPath = normalized.slice(0, colonIdx);
      if (cleanFilter && !relPath.toLowerCase().includes(cleanFilter)) continue;
      hits.push(normalized.slice(0, 240));
      if (hits.length >= limit) break;
    }
    return hits.length
      ? `${hits.join('\n')}${rawLines.length > hits.length ? `\n…（已展示前 ${hits.length} 条命中）` : ''}`
      : `未在工作区找到匹配「${query}」的内容`;
  } catch (err) {
    // rg exit code 1 simply means 0 matches; only fall back to Node walker when rg binary is unavailable
    if (err && (err.code === 1 || err.status === 1)) {
      return `未在工作区找到匹配「${query}」的内容`;
    }
  }

  // 2. Pure Node full-repo fallback (enumerates ALL files via git ls-files or walker, NO 80-file cap!)
  const git = await isGitRepo(cwd);
  let allPaths = [];
  if (git) {
    try {
      const out = await runGit(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
      allPaths = out.split('\0').filter(Boolean).map(normalizeSlashes).slice(0, 8000);
    } catch {
      allPaths = await walkWorkspaceFiles(cwd, 6000);
    }
  } else {
    allPaths = await walkWorkspaceFiles(cwd, 6000);
  }

  const qLower = q.toLowerCase();
  const hits = [];
  let scanned = 0;
  for (const relPath of allPaths) {
    if (hits.length >= limit) break;
    if (cleanFilter && !relPath.toLowerCase().includes(cleanFilter)) continue;
    const ext = extname(relPath).toLowerCase();
    if (SKIP_BINARY_EXTS.has(ext)) continue;
    const abs = resolve(cwd, relPath);
    let info;
    try { info = await stat(abs); } catch { continue; }
    if (!info.isFile() || info.size === 0 || info.size > 384 * 1024) continue;
    scanned += 1;
    let buf;
    try { buf = await readFile(abs); } catch { continue; }
    if (buf.subarray(0, Math.min(buf.length, 2048)).includes(0)) continue;
    const text = buf.toString('utf8');
    if (!text.toLowerCase().includes(qLower)) continue;
    const lines = text.split(/\r?\n/);
    let fileHits = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(qLower)) {
        hits.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
        fileHits += 1;
        if (hits.length >= limit || fileHits >= 8) break;
      }
    }
  }
  return hits.length
    ? hits.join('\n')
    : `未在工作区（已扫描 ${scanned} 个源码文件）找到匹配「${query}」的内容`;
}

function parsePorcelainZ(raw) {
  const entries = [];
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.length < 4) continue;
    const x = tok[0];
    const y = tok[1];
    const filePath = tok.slice(3);
    // Rename/copy entries have an extra NUL-separated original path
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = tokens[++i] || null;
    }
    const untracked = x === '?' && y === '?';
    let status = 'M';
    if (untracked) status = '?';
    else if (x === 'A' || y === 'A') status = 'A';
    else if (x === 'D' || y === 'D') status = 'D';
    else if (x === 'R' || y === 'R') status = 'R';
    entries.push({ path: normalizeSlashes(filePath), origPath: origPath ? normalizeSlashes(origPath) : null, status, staged: x !== ' ' && x !== '?', unstaged: y !== ' ' && y !== '?', untracked });
  }
  return entries;
}

function splitUnifiedDiffByFile(diffText) {
  const map = new Map();
  if (!diffText) return map;
  const chunks = diffText.split(/^diff --git /m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const full = `diff --git ${chunk}`;
    const firstLine = chunk.split(/\r?\n/, 1)[0] || '';
    const m = /^a\/(.+?)\s+b\/(.+)$/.exec(firstLine);
    const key = normalizeSlashes((m ? m[2] : firstLine).replace(/^"|"$/g, ''));
    map.set(key, full.trimEnd());
  }
  return map;
}

function countPatchStats(patch) {
  let added = 0;
  let removed = 0;
  for (const line of String(patch || '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') || line.startsWith('diff --git')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

async function synthesizeUntrackedPatch(cwd, relPath) {
  try {
    const { abs } = assertInsideWorkspace(cwd, relPath);
    const info = await stat(abs);
    if (!info.isFile()) return { patch: '', added: 0, removed: 0 };
    if (info.size > 100000) {
      return { patch: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[新文件过大 (${info.size} bytes)，暂不展开正文]`, added: 0, removed: 0 };
    }
    const buf = await readFile(abs);
    if (buf.includes(0)) {
      return { patch: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[二进制新文件 (${info.size} bytes)]`, added: 0, removed: 0 };
    }
    const lines = buf.toString('utf8').split(/\r?\n/);
    const body = lines.slice(0, 400).map(l => `+${l}`).join('\n');
    const suffix = lines.length > 400 ? `\n+... (其余 ${lines.length - 400} 行已省略)` : '';
    return {
      patch: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}${suffix}`,
      added: lines.length,
      removed: 0,
    };
  } catch {
    return { patch: '', added: 0, removed: 0 };
  }
}

export async function getWorkspaceDiff(cwd) {
  if (!cwd || !isAbsolute(cwd)) {
    return { cwd: cwd || '', isGit: false, branch: '', totalFiles: 0, totalAdded: 0, totalRemoved: 0, files: [] };
  }
  const exists = await stat(cwd).then(s => s.isDirectory(), () => false);
  if (!exists || !(await isGitRepo(cwd))) {
    return { cwd, isGit: false, branch: '', totalFiles: 0, totalAdded: 0, totalRemoved: 0, files: [] };
  }

  let branch = '';
  try {
    branch = (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  } catch {
    branch = 'unborn';
  }

  let hasHead = true;
  try { await runGit(cwd, ['rev-parse', '--verify', 'HEAD']); } catch { hasHead = false; }

  const porcelain = await runGit(cwd, ['status', '--porcelain=v1', '-uall', '-z']);
  const statusEntries = parsePorcelainZ(porcelain).slice(0, 50);

  let diffText = '';
  if (statusEntries.some(e => !e.untracked)) {
    try {
      diffText = hasHead
        ? await runGit(cwd, ['diff', 'HEAD', '--no-color', '--unified=3'], { maxBuffer: 4 * 1024 * 1024 })
        : await runGit(cwd, ['diff', '--cached', '--no-color', '--unified=3'], { maxBuffer: 4 * 1024 * 1024 });
    } catch {
      diffText = '';
    }
  }
  const patchMap = splitUnifiedDiffByFile(diffText);

  const files = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const entry of statusEntries) {
    let patch = patchMap.get(entry.path) || '';
    let stats;
    if (entry.untracked) {
      const synth = await synthesizeUntrackedPatch(cwd, entry.path);
      patch = synth.patch;
      stats = { added: synth.added, removed: 0 };
    } else {
      if (!patch) {
        try {
          patch = await runGit(cwd, ['diff', '--no-color', '--unified=3', '--', entry.path]);
        } catch { patch = ''; }
      }
      stats = countPatchStats(patch);
    }
    if (patch.length > 60000) {
      patch = `${patch.slice(0, 60000)}\n... [Diff 过长已截断]`;
    }
    totalAdded += stats.added;
    totalRemoved += stats.removed;
    files.push({
      path: entry.path,
      origPath: entry.origPath,
      status: entry.status,
      untracked: entry.untracked,
      added: stats.added,
      removed: stats.removed,
      patch,
    });
  }

  return {
    cwd,
    isGit: true,
    branch,
    totalFiles: files.length,
    totalAdded,
    totalRemoved,
    files,
  };
}

export async function revertWorkspaceFile(cwd, relPath) {
  const { abs, rel } = assertInsideWorkspace(cwd, relPath);
  if (!(await isGitRepo(cwd))) throw new Error('当前目录不是 Git 仓库');
  const porcelain = await runGit(cwd, ['status', '--porcelain=v1', '-uall', '-z', '--', rel]);
  const entries = parsePorcelainZ(porcelain);
  const target = entries.find(e => e.path === rel);
  if (!target) throw new Error(`文件没有未提交变更：${rel}`);

  if (target.untracked) {
    await unlink(abs);
  } else {
    let hasHead = true;
    try { await runGit(cwd, ['rev-parse', '--verify', 'HEAD']); } catch { hasHead = false; }
    if (hasHead) {
      await runGit(cwd, ['checkout', 'HEAD', '--', rel]);
    } else {
      await runGit(cwd, ['rm', '-f', '--cached', '--', rel]);
    }
  }
  return getWorkspaceDiff(cwd);
}

const IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

function decodeLocalPath(rawPath, cwd = '') {
  let clean = String(rawPath || '').trim();
  if (!clean) throw new Error('文件路径不能为空');
  if (/^file:\/\//i.test(clean)) {
    try {
      clean = fileURLToPath(clean.split('#')[0]);
    } catch {
      clean = decodeURIComponent(clean.replace(/^file:\/\/\/?/i, '').split('#')[0]);
      if (/^\/[a-zA-Z]:[\\/]/.test(clean)) clean = clean.slice(1);
    }
  } else {
    clean = clean.split('#')[0];
  }
  if (/^\/[a-zA-Z]:[\\/]/.test(clean)) clean = clean.slice(1);
  if (!isAbsolute(clean)) {
    if (cwd && isAbsolute(cwd)) clean = resolve(cwd, clean);
    else throw new Error('请提供绝对文件路径');
  }
  return resolve(clean);
}

export async function previewLocalPath(rawPath, cwd = '') {
  const abs = decodeLocalPath(rawPath, cwd);
  let info;
  try {
    info = await stat(abs);
  } catch {
    return { kind: 'missing', path: abs, name: basename(abs) || abs, message: '文件或目录不存在，可能已被移动或删除' };
  }

  const name = basename(abs) || abs;
  if (info.isDirectory()) {
    const rawEntries = await readdir(abs, { withFileTypes: true });
    const entries = [];
    for (const ent of rawEntries.slice(0, 200)) {
      const childPath = resolve(abs, ent.name);
      let size = 0;
      if (ent.isFile()) {
        size = await stat(childPath).then(s => s.size, () => 0);
      }
      entries.push({
        name: ent.name,
        path: childPath,
        isDir: ent.isDirectory(),
        size,
      });
    }
    entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    return { kind: 'directory', path: abs, name, entries, total: rawEntries.length };
  }

  const ext = extname(name).toLowerCase();
  const size = info.size;

  if (IMAGE_MIMES[ext]) {
    if (size > 8 * 1024 * 1024) {
      return { kind: 'binary', path: abs, name, ext, size, message: '图片体积超过 8MB，请点击下方在系统默认程序中打开' };
    }
    const buf = await readFile(abs);
    return {
      kind: 'image',
      path: abs,
      name,
      ext,
      size,
      mimeType: IMAGE_MIMES[ext],
      dataUrl: `data:${IMAGE_MIMES[ext]};base64,${buf.toString('base64')}`,
    };
  }

  const MAX_TEXT_BYTES = 262144;
  const buf = await readFile(abs);
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) {
    return { kind: 'binary', path: abs, name, ext, size, message: '该格式文件暂不支持预览' };
  }

  const slice = buf.subarray(0, MAX_TEXT_BYTES);
  const text = slice.toString('utf8');
  const truncated = buf.length > MAX_TEXT_BYTES;
  const lineCount = text.split(/\r?\n/).length;

  return {
    kind: ext === '.md' || ext === '.markdown' ? 'markdown' : 'text',
    path: abs,
    name,
    ext,
    size,
    text,
    lineCount,
    truncated,
  };
}
