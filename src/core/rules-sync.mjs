import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, win32 } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  RULE_FILE_MAX_BYTES,
  RULES_BUDGET_TOKENS,
  estimateRuleTokens,
  extractTemplateVariables,
  expandTemplate,
} from '../shared/rules-shared.mjs';

export { RULE_FILE_MAX_BYTES, RULES_BUDGET_TOKENS, estimateRuleTokens, extractTemplateVariables, expandTemplate };
export const MANAGED_PREFIX = 'dev-epoch-';

const EXCLUDE_START = '# dev-epoch-workbench managed local rules';
const EXCLUDE_END = '# end dev-epoch-workbench';

export const BUILTIN_PRESETS = [
  {
    presetKey: 'zh-engineering-core',
    title: '简洁中文工程规范',
    kind: 'rule',
    trigger: 'always',
    glob: '',
    description: '默认以简洁中文沟通，先定位根因再修改，改动后必须跑通构建与测试',
    slashCommand: '',
    tags: ['通用', '规范'],
    global: false,
    content: [
      '# 工程协作核心规范',
      '',
      '- **沟通语言**：默认使用简洁、准确的简体中文回复；代码标识符与路径保留原样。',
      '- **先看后改**：修改代码前先阅读相关文件与调用链，不要凭猜测改动接口或删除逻辑。',
      '- **最小改动**：只改动与当前任务直接相关的代码，保持既有风格与架构一致性。',
      '- **必做验证**：完成代码修改后，运行项目对应的构建与测试命令并确认通过，再汇报结论。',
    ].join('\n'),
  },
  {
    presetKey: 'safety-boundaries',
    title: '安全与变更边界红线',
    kind: 'rule',
    trigger: 'always',
    glob: '',
    description: '防止误删数据、泄露凭据或引入未经确认的重型依赖',
    slashCommand: '',
    tags: ['安全', '规范'],
    global: false,
    content: [
      '# 安全与变更边界',
      '',
      '- 严禁将 API Key、Token、密码或私有证书硬编码到源码与日志中。',
      '- 禁止在未经确认的情况下执行破坏性 Git/数据库操作（如 `reset --hard`、`DROP TABLE`）或修改项目目录之外的用户数据。',
      '- 新增第三方运行时依赖包之前，先说明选型理由并征得用户确认。',
    ].join('\n'),
  },
  {
    presetKey: 'test-quality-glob',
    title: '自动化测试编写准则',
    kind: 'rule',
    trigger: 'glob',
    glob: 'test/**, **/*.test.*, **/*.spec.*',
    description: '编写或修改测试文件时自动加载：保证隔离、确定性与边界覆盖',
    slashCommand: '',
    tags: ['测试'],
    global: false,
    content: [
      '# 自动化测试准则',
      '',
      '- 每个用例使用独立临时目录或内存状态，结束后在 `finally` 中清理，避免污染本机状态或相互影响。',
      '- 同时覆盖正常路径与关键异常/边界条件（空输入、非法路径、重复提交、并发竞争）。',
      '- 避免使用无条件固定 `sleep` 等待异步结果，优先使用事件监听或带超时的条件轮询。',
    ].join('\n'),
  },
  {
    presetKey: 'prompt-code-review',
    title: '代码审查清单',
    kind: 'prompt',
    trigger: 'always',
    glob: '',
    description: '对当前改动或指定模块做结构化 Code Review，按严重度分级输出',
    slashCommand: 'review',
    tags: ['评审', '质量'],
    global: false,
    content: [
      '请对 {{目标范围：当前未提交改动 / 指定文件}} 进行一次严谨的代码审查，按以下维度排查并按「P0 阻断 / P1 隐患 / P2 建议」分级输出：',
      '1. **正确性与边界条件**：空值、异常分支、竞态或状态不一致。',
      '2. **安全与权限**：注入、路径穿越、越权或敏感信息泄露。',
      '3. **性能与资源释放**：冗余 I/O、内存/句柄泄漏、无效重渲染。',
      '4. **可维护性**：职责边界、命名清晰度与测试覆盖缺口。',
      '',
      '每条问题请给出具体文件路径与最小修改建议。',
    ].join('\n'),
  },
  {
    presetKey: 'prompt-root-cause',
    title: '根因排查 SOP',
    kind: 'prompt',
    trigger: 'always',
    glob: '',
    description: '遇到疑难 Bug 时按假设-验证-修复三步定位根因，避免盲改',
    slashCommand: 'rootcause',
    tags: ['排障', 'SOP'],
    global: false,
    content: [
      '请针对以下问题执行根因排查（先诊断，暂不直接大改代码）：',
      '- **现象 / 报错**：{{粘贴现象或错误日志}}',
      '- **预期行为**：{{期望结果}}',
      '',
      '请先：',
      '1. 阅读相关代码路径，列出最可能的 2–3 个根因假设及证据；',
      '2. 说明如何用最小成本验证每个假设；',
      '3. 确认根因后再给出最小、可回归验证的修复方案。',
    ].join('\n'),
  },
];

export function ruleByteSize(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

export function slugifyRule(title, fallbackId) {
  const ascii = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const shortId = String(fallbackId || '').replace(/[^a-z0-9]/gi, '').slice(-6).toLowerCase() || 'rule';
  return ascii ? `${ascii}-${shortId}` : shortId;
}

export function normalizeProjectPathKey(store, projectPath) {
  if (!projectPath) return '';
  const keys = [
    ...Object.keys(store?.projects || {}),
    ...Object.keys(store?.projectRules || {}),
  ];
  const norm = p => (process.platform === 'win32' ? win32.normalize(p).toLowerCase() : p);
  const target = norm(projectPath);
  return keys.find(k => norm(k) === target) || projectPath;
}

export function normalizeRuleInput(input, existing = null) {
  const title = String(input.title ?? existing?.title ?? '').trim();
  if (!title || title.length > 120) throw new Error('标题须为 1–120 个字符');
  const kind = input.kind === 'prompt' ? 'prompt' : (input.kind === 'rule' ? 'rule' : (existing?.kind || 'rule'));
  const trigger = ['always', 'glob', 'auto'].includes(input.trigger) ? input.trigger : (existing?.trigger || 'always');
  const glob = kind === 'rule' && trigger === 'glob' ? String(input.glob ?? existing?.glob ?? '').trim().slice(0, 300) : '';
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 300);
  const rawSlash = String(input.slashCommand ?? existing?.slashCommand ?? '')
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);
  const slashCommand = kind === 'prompt' ? rawSlash : '';
  const content = String(input.content ?? existing?.content ?? '').replace(/\r\n/g, '\n');
  if (!content.trim()) throw new Error('规则或提示词正文不能为空');
  if (kind === 'rule' && ruleByteSize(content) > RULE_FILE_MAX_BYTES) {
    throw new Error(`单条规则正文超出 Antigravity 上限（最大 ${RULE_FILE_MAX_BYTES} 字节，当前 ${ruleByteSize(content)} 字节）`);
  }
  if (ruleByteSize(content) > 64000) {
    throw new Error('正文不能超过 64KB');
  }
  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.map(t => String(t || '').trim()).filter(Boolean))].slice(0, 12)
    : (existing?.tags || []);
  const global = kind === 'rule' ? Boolean(input.global ?? existing?.global ?? false) : false;
  const pinned = Boolean(input.pinned ?? existing?.pinned ?? false);
  const now = new Date().toISOString();
  const id = existing?.id || input.id || `rule-${randomBytes(4).toString('hex')}`;
  return {
    id,
    title,
    kind,
    trigger,
    glob,
    description,
    slashCommand,
    content,
    tags,
    global,
    pinned,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

export function resolveProjectActiveRules(store, projectPath) {
  const rulesMap = store?.rules || {};
  const key = normalizeProjectPathKey(store, projectPath);
  const cfg = (key && store?.projectRules?.[key]) || { ruleIds: [], disabledGlobalIds: [], syncMode: 'local' };
  const disabledSet = new Set(cfg.disabledGlobalIds || []);
  const explicitIds = Array.isArray(cfg.ruleIds) ? cfg.ruleIds : [];
  const seen = new Set();
  const active = [];

  // 1. Global rules first (unless opted out for this project)
  for (const rule of Object.values(rulesMap)) {
    if (!rule || rule.kind !== 'rule' || !rule.global) continue;
    if (disabledSet.has(rule.id)) continue;
    seen.add(rule.id);
    active.push({ ...rule, source: 'global' });
  }

  // 2. Project-mounted rules in explicit order
  for (const id of explicitIds) {
    if (seen.has(id)) continue;
    const rule = rulesMap[id];
    if (!rule || rule.kind !== 'rule') continue;
    seen.add(id);
    active.push({ ...rule, source: 'project' });
  }

  const totalBytes = active.reduce((sum, r) => sum + ruleByteSize(r.content), 0);
  const totalTokens = active.reduce((sum, r) => sum + estimateRuleTokens(r.content), 0);
  const alwaysTokens = active
    .filter(r => r.trigger === 'always')
    .reduce((sum, r) => sum + estimateRuleTokens(r.content), 0);

  return {
    project: key || projectPath,
    syncMode: cfg.syncMode === 'shared' ? 'shared' : 'local',
    lastSyncedAt: cfg.lastSyncedAt || null,
    rules: active,
    budget: {
      totalBytes,
      totalTokens,
      alwaysTokens,
      maxTokens: RULES_BUDGET_TOKENS,
      perFileMaxBytes: RULE_FILE_MAX_BYTES,
      ratio: Math.min(1, alwaysTokens / RULES_BUDGET_TOKENS),
      overBudget: alwaysTokens > RULES_BUDGET_TOKENS,
    },
  };
}

function escapeYaml(val) {
  return String(val || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ').trim();
}

export function formatNativeRuleFile(rule, filenameSlug) {
  const triggerMap = {
    always: 'always_on',
    glob: 'glob',
    auto: 'model_decision',
  };
  const nativeTrigger = triggerMap[rule.trigger] || 'always_on';
  const desc = escapeYaml(rule.description || rule.title);
  const fm = [
    '---',
    `name: ${MANAGED_PREFIX}${filenameSlug}`,
    `description: "${desc}"`,
    `trigger: ${nativeTrigger}`,
  ];
  if (nativeTrigger === 'glob' && rule.glob) {
    fm.push(`globs: "${escapeYaml(rule.glob)}"`);
  }
  fm.push('---', '', `<!-- managed-by: dev-epoch-workbench rule-id:${rule.id} -->`, '', rule.content.trim(), '');
  return fm.join('\n');
}

function findGitDir(startDir) {
  let cur = startDir;
  for (let depth = 0; depth < 12; depth += 1) {
    const candidate = join(cur, '.git');
    if (existsSync(candidate)) {
      try {
        const st = statSync(candidate);
        if (st.isDirectory()) return { gitDir: candidate, repoRoot: cur };
        if (st.isFile()) {
          // Worktree or submodule: `.git` file contains `gitdir: <path>`
          const raw = readFileSync(candidate, 'utf8');
          const m = /^gitdir:\s*(.+)$/im.exec(raw);
          if (m) {
            const resolved = join(cur, m[1].trim());
            if (existsSync(resolved)) return { gitDir: resolved, repoRoot: cur };
          }
        }
      } catch { /* ignore */ }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function updateGitInfoExclude(projectPath, shouldExclude) {
  const git = findGitDir(projectPath);
  if (!git) return { gitExcluded: false, hasGit: false };
  const infoDir = join(git.gitDir, 'info');
  const excludeFile = join(infoDir, 'exclude');
  let existing = '';
  try { existing = readFileSync(excludeFile, 'utf8'); } catch { existing = ''; }

  const blockRe = new RegExp(`\\r?\\n?${EXCLUDE_START}[\\s\\S]*?${EXCLUDE_END}\\r?\\n?`, 'g');
  const cleaned = existing.replace(blockRe, '').trimEnd();

  if (!shouldExclude) {
    if (cleaned !== existing.trimEnd() && existsSync(excludeFile)) {
      writeFileSync(excludeFile, cleaned ? `${cleaned}\n` : '', 'utf8');
    }
    return { gitExcluded: false, hasGit: true };
  }

  const relFromRepo = relative(git.repoRoot, projectPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const pattern = relFromRepo ? `/${relFromRepo}/.agents/rules/${MANAGED_PREFIX}*.md` : `/.agents/rules/${MANAGED_PREFIX}*.md`;
  const block = [EXCLUDE_START, pattern, EXCLUDE_END].join('\n');
  const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  mkdirSync(infoDir, { recursive: true });
  writeFileSync(excludeFile, next, 'utf8');
  return { gitExcluded: true, hasGit: true, pattern };
}

/**
 * Materializes active managed rules for `projectPath` into `<project>/.agents/rules/dev-epoch-*.md`
 * so Antigravity CLI natively discovers and loads them at System/Rules precedence.
 * Never touches user-authored rule files without the `dev-epoch-` prefix.
 */
export function syncProjectRulesToWorkspace(projectPath, store) {
  const resolved = resolveProjectActiveRules(store, projectPath);
  if (!projectPath || !existsSync(projectPath)) {
    return {
      ok: false,
      synced: false,
      reason: '工作区目录不存在或暂不可访问，将在新建会话时通过上下文注入兜底',
      writtenFiles: [],
      removedFiles: [],
      ...resolved,
    };
  }

  const rulesDir = join(projectPath, '.agents', 'rules');
  const desired = new Map();
  resolved.rules.forEach((rule, idx) => {
    const slug = `${String(idx + 1).padStart(2, '0')}-${slugifyRule(rule.title, rule.id)}`;
    const filename = `${MANAGED_PREFIX}${slug}.md`;
    desired.set(filename, formatNativeRuleFile(rule, slug));
  });

  const writtenFiles = [];
  const removedFiles = [];

  try {
    if (desired.size > 0) {
      mkdirSync(rulesDir, { recursive: true });
    }
    if (existsSync(rulesDir)) {
      for (const entry of readdirSync(rulesDir)) {
        if (!entry.startsWith(MANAGED_PREFIX) || !entry.endsWith('.md')) continue;
        if (!desired.has(entry)) {
          unlinkSync(join(rulesDir, entry));
          removedFiles.push(entry);
        }
      }
    }
    for (const [filename, content] of desired.entries()) {
      const fullPath = join(rulesDir, filename);
      let same = false;
      try { same = readFileSync(fullPath, 'utf8') === content; } catch { same = false; }
      if (!same) writeFileSync(fullPath, content, 'utf8');
      writtenFiles.push(filename);
    }

    const gitRes = updateGitInfoExclude(projectPath, resolved.syncMode === 'local' && desired.size > 0);
    return {
      ok: true,
      synced: true,
      rulesDir,
      writtenFiles,
      removedFiles,
      ...gitRes,
      ...resolved,
    };
  } catch (err) {
    return {
      ok: false,
      synced: false,
      reason: err instanceof Error ? err.message : String(err),
      writtenFiles,
      removedFiles,
      ...resolved,
    };
  }
}

export function buildSessionRulesResource(rules, projectPath = '') {
  if (!Array.isArray(rules) || !rules.length) return null;
  const sections = [
    '# 当前会话生效规则（Dev Epoch 规则库）',
    '',
    '请在本次对话的所有分析、回答和编码过程中严格遵守以下规则：',
    '',
  ];
  for (const r of rules) {
    const scopeHint = r.trigger === 'glob' && r.glob
      ? `（适用文件：\`${r.glob}\`）`
      : r.trigger === 'auto'
        ? `（按场景生效：${r.description || r.title}）`
        : '（始终生效）';
    sections.push(`## ${r.title} ${scopeHint}`, '', r.content.trim(), '');
  }
  const text = sections.join('\n').trim() + '\n';
  return {
    uri: `file:///${(projectPath || 'workspace').replace(/\\/g, '/').replace(/^\/+/, '')}/.agents/rules/dev-epoch-session-override.md`,
    mimeType: 'text/markdown',
    name: 'dev-epoch-session-rules.md',
    text,
  };
}
