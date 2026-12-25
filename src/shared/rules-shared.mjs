export const RULE_FILE_MAX_BYTES = 24000;
export const RULES_BUDGET_TOKENS = 20000;

export const TRIGGER_META = {
  always: { label: '始终生效', short: '始终', desc: '项目内每条对话自动强制加载（System Rules 层级）' },
  glob: { label: '按文件匹配', short: '按文件', desc: '仅在操作匹配 Glob 路径的文件时加载' },
  auto: { label: '按场景按需', short: '按场景', desc: '仅暴露简短描述，模型判断相关时再读取全文' },
};

export function utf8ByteLength(text) {
  const str = String(text || '');
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length;
  return Buffer.byteLength(str, 'utf8');
}

export function estimateRuleTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 0.9 + other / 3.6);
}

export function extractTemplateVariables(content) {
  const vars = [];
  const seen = new Set();
  const re = /\{\{\s*([^{}]+?)\s*\}\}/g;
  let m;
  while ((m = re.exec(String(content || ''))) !== null) {
    const name = m[1].trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      vars.push(name);
    }
  }
  return vars;
}

export function expandTemplate(content, values = {}) {
  return String(content || '').replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (full, rawName) => {
    const key = rawName.trim();
    const val = values[key];
    return typeof val === 'string' && val.trim() ? val.trim() : full;
  });
}

export function normalizePathCmp(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

const INJECTED_RULE_PREFIX_RE = /^(?:@\[[^\]\r\n]*[\\/]\.agents[\\/]rules[\\/]dev-epoch-[^\]\r\n]*\.md(?:\s*\(editor contents\))?\]\s*)+/i;
const INJECTED_DEV_EPOCH_MARKER_RE = /^Content of dev-epoch:\/\/[^\r\n]+:\s*[\s\S]*?<!--\s*\/dev-epoch-context\s*-->\s*/i;
const INJECTED_LEGACY_ACTIVE_RULES_BEFORE_ORCH_RE = /^Content of dev-epoch:\/\/active-rules\.md:[\s\S]*?(?=Content of dev-epoch:\/\/orchestrator-hub-guide\.md:)/i;
const INJECTED_LEGACY_ORCH_GUIDE_RE = /^Content of dev-epoch:\/\/orchestrator-hub-guide\.md:\s*# AI 编排器中枢模式[\s\S]*?(?:## 已连接调度路由\r?\n(?:[ \t]*-\s+\*\*[^\r\n]+\r?\n(?:[ \t]{2,}-\s+[^\r\n]+\r?\n)*)+|（提示：当前编排器画布尚未连接[^\r\n]+\r?\n|\d+\.\s+\*\*自动验证与自愈闭环\*\*[^\r\n]+\r?\n|\d+\.\s+\*\*长任务分段等待与并行隔离\*\*[^\r\n]+\r?\n)\s*/i;
const INJECTED_DEV_EPOCH_BRACKET_RE = /^(?:\[DEV_EPOCH_RULES\][\s\S]*?\[\/DEV_EPOCH_RULES\]\s*)+/i;

export function stripInjectedRulePrefixes(text) {
  let s = String(text || '');
  if (!s) return s;
  for (let i = 0; i < 6; i += 1) {
    const prev = s;
    s = s
      .replace(INJECTED_RULE_PREFIX_RE, '')
      .replace(INJECTED_DEV_EPOCH_BRACKET_RE, '')
      .replace(INJECTED_DEV_EPOCH_MARKER_RE, '')
      .replace(INJECTED_LEGACY_ACTIVE_RULES_BEFORE_ORCH_RE, '')
      .replace(INJECTED_LEGACY_ORCH_GUIDE_RE, '');
    if (s === prev) break;
  }
  return s;
}

export function resolveClientProjectRules(store, projectPath) {
  const rulesMap = store?.rules || {};
  const projectRulesMap = store?.projectRules || {};
  const target = normalizePathCmp(projectPath);
  const matchedKey = target
    ? Object.keys(projectRulesMap).find(k => normalizePathCmp(k) === target) || projectPath
    : '';
  const cfg = (matchedKey && projectRulesMap[matchedKey]) || { ruleIds: [], disabledGlobalIds: [], syncMode: 'local' };
  const disabledSet = new Set(cfg.disabledGlobalIds || []);
  const explicitIds = Array.isArray(cfg.ruleIds) ? cfg.ruleIds : [];
  const seen = new Set();
  const active = [];

  for (const rule of Object.values(rulesMap)) {
    if (!rule || rule.kind !== 'rule' || !rule.global) continue;
    if (disabledSet.has(rule.id)) continue;
    seen.add(rule.id);
    active.push({ ...rule, source: 'global' });
  }
  for (const id of explicitIds) {
    if (seen.has(id)) continue;
    const rule = rulesMap[id];
    if (!rule || rule.kind !== 'rule') continue;
    seen.add(id);
    active.push({ ...rule, source: 'project' });
  }

  const alwaysTokens = active.filter(r => r.trigger === 'always').reduce((s, r) => s + estimateRuleTokens(r.content), 0);
  const totalTokens = active.reduce((s, r) => s + estimateRuleTokens(r.content), 0);
  return {
    project: matchedKey || projectPath,
    syncMode: cfg.syncMode === 'shared' ? 'shared' : 'local',
    lastSyncedAt: cfg.lastSyncedAt || null,
    rules: active,
    budget: {
      alwaysTokens,
      totalTokens,
      maxTokens: RULES_BUDGET_TOKENS,
      ratio: Math.min(1, alwaysTokens / RULES_BUDGET_TOKENS),
      overBudget: alwaysTokens > RULES_BUDGET_TOKENS,
    },
  };
}
