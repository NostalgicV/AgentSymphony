export const ENGINE_META = {
  agy: { label: 'Antigravity (Gemini)', short: 'Gemini', badgeCls: 'eng-agy' },
  codex: { label: 'Codex CLI', short: 'Codex', badgeCls: 'eng-codex' },
  openai: { label: 'OpenAI 兼容 API', short: 'API', badgeCls: 'eng-openai' },
};

export const CAPABILITY_META = {
  readonly: { label: '只读调研 / 审查', short: '只读', desc: '仅允许检索、调只读 MCP 与分析，禁止写盘（可并发）' },
  write: { label: '编码执行', short: '编码', desc: '允许修改工作区文件与运行验证命令（同工作区自动串行互斥）' },
};

export const PROVIDER_TEMPLATES = [
  {
    key: 'workbuddy-cn',
    name: 'WorkBuddy (国内版)',
    apiFormat: 'workbuddy',
    baseUrl: 'workbuddy://cn',
    defaultModel: 'deepseek-v4.1-flash',
    models: ['deepseek-v4.1-flash', 'default-model', 'fast-model', 'balanced-model', 'deep-model', 'hy4', 'glm-5.3', 'kimi-k3'],
    note: '直连腾讯官方 @tencent-ai/codebuddy-code --acp（国内版 · 微信登录，零 DSH 插件依赖）',
  },
  {
    key: 'workbuddy-global',
    name: 'WorkBuddy (国际版)',
    apiFormat: 'workbuddy',
    baseUrl: 'workbuddy://global',
    defaultModel: 'balanced-model',
    models: ['balanced-model', 'fast-model', 'deep-model', 'primary-model', 'gpt-6-astra', 'gpt-5.6-sol', 'gemini-3.5-flash'],
    note: '直连腾讯官方 @tencent-ai/codebuddy-code --acp（国际版 · Google/GitHub 登录，独立配置目录互不覆盖）',
  },
  {
    key: 'deepseek-official',
    name: 'DeepSeek 官方',
    apiFormat: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    note: '官方 OpenAI 兼容端点，支持 deepseek-chat 与 deepseek-reasoner（思考链 + 工具调用）',
  },
  {
    key: 'anyrouter-claude',
    name: 'AnyRouter 中转 (Claude)',
    apiFormat: 'anthropic',
    baseUrl: 'https://anyrouter.top',
    defaultModel: 'claude-sonnet-4-20250514',
    models: ['claude-sonnet-4-20250514', 'claude-opus-4-20250514', 'claude-3-7-sonnet-20250219'],
    note: 'AnyRouter / Claude Code 中转站（Anthropic Messages 协议，填根域名即可自动拼接 /v1/messages）',
  },
  {
    key: 'openai-responses',
    name: 'OpenAI Responses (GPT-5 / o3)',
    apiFormat: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini', 'o3', 'o4-mini'],
    note: 'OpenAI Responses API (/v1/responses)，完整支持 gpt-5 / o3 / o4-mini 推理摘要与工具调用',
  },
  {
    key: 'custom-openai',
    name: '通用中转站 (OpenAI)',
    apiFormat: 'openai',
    baseUrl: 'https://anyrouter.top/v1',
    defaultModel: 'gpt-4.1',
    models: ['gpt-4.1', 'gpt-4o-mini', 'claude-sonnet-4-20250514'],
    note: '适配 AnyRouter / OneAPI / NewAPI / OpenRouter 等任意 OpenAI Chat Completions 中转站',
  },
  {
    key: 'ollama-local',
    name: '本地 Ollama (DeepSeek)',
    apiFormat: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'deepseek-r1:latest',
    models: ['deepseek-r1:latest', 'deepseek-coder-v2:latest', 'qwen2.5-coder:latest'],
    note: '无需 API Key，直连本机 Ollama OpenAI 兼容端口',
  },
  {
    key: 'lmstudio-local',
    name: '本地 LM Studio',
    apiFormat: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    models: ['local-model'],
    note: '直连本机 LM Studio Local Server',
  },
];

export const BUILTIN_SPECIALIST_PRESETS = [
  {
    presetKey: 'spec-mcp-researcher',
    name: 'MCP 资料调研专精',
    description: '只读调用外部 MCP 工具与检索工作区代码，将零散资料压缩为高信噪比结构化结论汇报给中枢',
    engine: 'openai',
    model: 'deepseek-chat',
    capability: 'readonly',
    allowWorkspaceRead: true,
    outputSchemaMode: 'structured',
    timeoutSec: 180,
    systemPrompt: [
      '你是「资料调研与信息整理专精模型」，向中枢编排器汇报。',
      '1. 你处于严格只读边界：只负责检索外部 MCP、文档与代码，严禁建议或尝试修改本地文件。',
      '2. 输出必须高信噪比：直接给出关键事实、文件路径/行号证据、核心接口签名与结论，剔除无关原始日志。',
      '3. 若某项信息缺失或 MCP 不可用，如实标注缺口，绝不编造。',
    ].join('\n'),
  },
  {
    presetKey: 'spec-codex-coder',
    name: '重型编码专精 (Codex)',
    description: '基于 Codex workspace-write 沙箱完成具体代码实现、重构与单测验证，返回清晰改动清单',
    engine: 'codex',
    model: '',
    capability: 'write',
    allowWorkspaceRead: true,
    outputSchemaMode: 'structured',
    timeoutSec: 360,
    systemPrompt: [
      '你是「重型编码执行专精模型」，接收中枢委派的明确开发任务。',
      '1. 严格围绕任务简报与指定文件范围实施最小、干净的改动，不擅自重构无关模块。',
      '2. 改动后务必在工作区运行构建或相关测试验证，并在汇报中写明实际执行过的验证命令与结果。',
      '3. 若发现前提假设与代码现状冲突，停止盲改并在汇报的 risks 中明确指出，交由中枢决策。',
    ].join('\n'),
  },
  {
    presetKey: 'spec-codex-reviewer',
    name: '独立代码审查专精',
    description: '以独立只读视角审阅变更 Diff、边界条件、并发安全与潜在回归风险，按 P0/P1/P2 分级汇报',
    engine: 'codex',
    model: '',
    capability: 'readonly',
    allowWorkspaceRead: true,
    outputSchemaMode: 'structured',
    timeoutSec: 240,
    systemPrompt: [
      '你是「独立代码审查专精模型」，处于只读沙箱，不修改文件。',
      '1. 重点排查正确性、空值/异常边界、并发与资源泄漏、安全漏洞以及测试覆盖缺口。',
      '2. 按 P0（阻断）/ P1（隐患）/ P2（建议）分级列出具体文件路径、行号与最小修复建议。',
      '3. 若改动干净无问题，简洁说明已核查的关键路径即可，不吹毛求疵。',
    ].join('\n'),
  },
  {
    presetKey: 'spec-gemini-architect',
    name: '长上下文架构专精 (Gemini)',
    description: '依托 Antigravity 长上下文优势梳理跨模块调用链、设计方案对比与迁移风险评估',
    engine: 'agy',
    model: '',
    capability: 'readonly',
    allowWorkspaceRead: true,
    outputSchemaMode: 'structured',
    timeoutSec: 240,
    systemPrompt: [
      '你是「长上下文架构分析专精模型」，专注全局视角分析，不直接改动生产代码。',
      '1. 梳理跨目录依赖、状态流与接口契约，给出 2 套以内可落地权衡方案并标明推荐项。',
      '2. 结论面向中枢编排器：结构清晰、要点精炼、直接可执行。',
    ].join('\n'),
  },
];

export function shortProviderBadge(session, providersMap = {}) {
  const id = String(session?.id || '');
  const prefix = id.split(':')[0] || 'agy';
  if (prefix === 'openai') {
    const prov = session?.providerId ? providersMap?.[session.providerId] : null;
    if (prov?.name) {
      if (/workbuddy/i.test(prov.name) || prov.apiFormat === 'workbuddy') return 'WorkBuddy';
      if (/deepseek/i.test(prov.name)) return 'DeepSeek';
      if (/anyrouter/i.test(prov.name)) return 'AnyRouter';
      if (/anthropic|claude/i.test(prov.name)) return 'Claude';
      if (/ollama/i.test(prov.name)) return 'Ollama';
      return prov.name.slice(0, 10);
    }
    if (session?.model && /claude/i.test(session.model)) return 'Claude';
    if (session?.model && /deepseek/i.test(session.model)) return 'DeepSeek';
    return 'API';
  }
  if (prefix === 'codex') return 'Codex';
  return 'Gemini';
}

export const ORCHESTRATOR_INTENSITY_META = {
  light: { label: '轻量速修', short: '轻量', cls: 'int-light', desc: '快响应、低开销，适合小改动、快速定位与简单问答' },
  standard: { label: '标准研发', short: '标准', cls: 'int-standard', desc: '均衡质量与速度，适合日常功能开发与迭代任务' },
  heavy: { label: '深度攻坚', short: '深度', cls: 'int-heavy', desc: '高推理强度与严格复审闭环，适合复杂架构与跨仓重构' },
};

export const ORCHESTRATOR_TASK_META = {
  general: { label: '通用协作', short: '通用' },
  'quick-fix': { label: '速修 / Bug', short: '速修' },
  feature: { label: '功能开发', short: '研发' },
  research: { label: '只读调研', short: '调研' },
  review: { label: '架构与审查', short: '审查' },
  ops: { label: '运维 / 巡检', short: '运维' },
};

export const ROUTE_PRIORITY_META = {
  primary: { label: '主路由', short: '主', desc: '同类任务优先派发给此专精' },
  secondary: { label: '辅助路由', short: '辅', desc: '主路由外按需配合或专项补充' },
  fallback: { label: '备选兜底', short: '备', desc: '仅当主/辅助专精不适用或失败时启用' },
};

export const ROUTE_EXECUTION_META = {
  parallel: { label: '可并发执行', short: '并发', sym: '∥', desc: '只读类任务可与其他并行路由同时派发' },
  sequential: { label: '串行执行', short: '串行', sym: '→', desc: '按依赖顺序依次派发，写入任务受仓库写锁保护' },
  'after-code': { label: '编码后触发', short: '复审', sym: '↺', desc: '编码专精完成后，自动委派该路由进行审查把关' },
};

export const ROUTE_WHEN_TEMPLATES = [
  {
    key: 'research',
    label: '资料与代码调研',
    routeLabel: '资料调研',
    priority: 'primary',
    executionMode: 'parallel',
    whenToUse: '检索外部 MCP、数据库只读查询、日志分析或跨文件梳理现状与接口契约',
    whenNotToUse: '涉及修改源码、配置或执行写盘命令的任务',
    triggerKeywords: ['调研', '查询', '日志', '文档'],
  },
  {
    key: 'architect',
    label: '架构设计分析',
    routeLabel: '架构分析',
    priority: 'secondary',
    executionMode: 'parallel',
    whenToUse: '梳理跨模块调用链、评估技术方案权衡、拆解迁移与兼容性风险',
    whenNotToUse: '琐碎单行改动或可直接落地的明确编码任务',
    triggerKeywords: ['架构', '方案', '依赖', '重构评估'],
  },
  {
    key: 'coding',
    label: '编码实现与单测',
    routeLabel: '代码实现',
    priority: 'primary',
    executionMode: 'sequential',
    whenToUse: '涉及业务源码编写、接口修改、SQL/配置改动、重构、补写单元测试与构建验证',
    whenNotToUse: '仅方案讨论、纯只读排查或线上生产环境操作',
    triggerKeywords: ['实现', '修复', '重构', '单测'],
  },
  {
    key: 'review',
    label: '编码后独立审查',
    routeLabel: '代码复审',
    priority: 'primary',
    executionMode: 'after-code',
    whenToUse: '编码专精完成后，独立审查变更 Diff、空值/异常边界、并发安全与测试缺口',
    whenNotToUse: '尚未产生代码改动，或用户明确无需复审的极小文本调整',
    triggerKeywords: ['审查', 'Review', 'Diff', '回归风险'],
  },
];

export const BUILTIN_ORCHESTRATOR_PRESETS = [
  {
    presetKey: 'orch-light-quickfix',
    name: '轻量速修',
    description: '适用于小改动、Bug 快速定位与日常问答；允许中枢直接处理极小调整，降低派单开销',
    taskType: 'quick-fix',
    intensity: 'light',
    isDefault: false,
    hubEngine: 'agy',
    hubModel: '',
    hubReasoningEffort: 'low',
    hubSystemPrompt: '',
    policy: {
      delegationMode: 'hybrid',
      allowWrite: true,
      requireReviewStep: false,
      maxConcurrentReadonly: 2,
      defaultTimeoutSec: 180,
      summaryMaxChars: 2000,
      sessionReuseDefault: 'reuse',
    },
    presetRoutes: [
      {
        match: { roleHint: 'research', capability: 'readonly', enginePreference: ['openai', 'agy', 'codex'] },
        label: '快速检索',
        priority: 'primary',
        executionMode: 'parallel',
        whenToUse: '需要查文档、外部 MCP 或快速定位代码位置与接口签名',
        whenNotToUse: '单文件简单修改或直接回答的概念问题',
        triggerKeywords: ['定位', '查询', '检索'],
        override: { model: '', reasoningEffort: 'low', timeoutSec: 120 },
        notes: '精简返回关键行号与结论，避免大段原文',
      },
      {
        match: { roleHint: 'coder', capability: 'write', enginePreference: ['codex', 'agy'] },
        label: '轻量修改',
        priority: 'secondary',
        executionMode: 'sequential',
        whenToUse: '涉及多文件修改、需要沙箱跑构建/单测或复杂重构时委派',
        whenNotToUse: '1–2 行的明确微小修改（混合模式下中枢可直接完成）',
        triggerKeywords: ['修复', '单测', '构建'],
        override: { model: '', reasoningEffort: 'medium', timeoutSec: 240 },
        notes: '跨仓修改务必显式传入 cwd',
      },
    ],
  },
  {
    presetKey: 'orch-standard-dev',
    name: '标准研发',
    description: '适用于常规功能开发、接口迭代与缺陷修复；严格分工、编码串行互斥、兼顾质量与效率',
    taskType: 'feature',
    intensity: 'standard',
    isDefault: true,
    hubEngine: 'agy',
    hubModel: '',
    hubReasoningEffort: 'medium',
    hubSystemPrompt: '',
    policy: {
      delegationMode: 'strict-delegate',
      allowWrite: true,
      requireReviewStep: false,
      maxConcurrentReadonly: 4,
      defaultTimeoutSec: 240,
      summaryMaxChars: 3500,
      sessionReuseDefault: 'reuse',
    },
    presetRoutes: [
      {
        match: { roleHint: 'research', capability: 'readonly', enginePreference: ['openai', 'agy', 'codex'] },
        label: '资料调研',
        priority: 'primary',
        executionMode: 'parallel',
        whenToUse: '外部 MCP 查询、日志/库表只读排查、代码现状检索与接口事实确认',
        whenNotToUse: '需要修改代码或执行写入命令',
        triggerKeywords: ['调研', '查询', '日志', '现状'],
        override: { model: '', reasoningEffort: '', timeoutSec: 180 },
        notes: '高信噪比汇报文件路径/行号证据',
      },
      {
        match: { roleHint: 'architect', capability: 'readonly', enginePreference: ['agy', 'openai', 'codex'] },
        label: '架构分析',
        priority: 'secondary',
        executionMode: 'parallel',
        whenToUse: '需求涉及跨模块调用链、方案对比与兼容风险评估',
        whenNotToUse: '明确的小修小改或纯编码执行',
        triggerKeywords: ['架构', '方案', '依赖', '设计'],
        override: { model: '', reasoningEffort: 'medium', timeoutSec: 240 },
        notes: '给出不超过 2 套可落地权衡方案并标明推荐项',
      },
      {
        match: { roleHint: 'coder', capability: 'write', enginePreference: ['codex', 'agy'] },
        label: '代码实现',
        priority: 'primary',
        executionMode: 'sequential',
        whenToUse: '业务源码编写、接口/字段变更、配置与 SQL 改动、重构及单测运行验证',
        whenNotToUse: '仅方案讨论或线上生产操作',
        triggerKeywords: ['实现', '开发', '重构', '单测'],
        override: { model: '', reasoningEffort: 'high', timeoutSec: 360 },
        notes: '跨仓库改动必须显式传 cwd，交付时写明实际验证命令与结果',
      },
      {
        match: { roleHint: 'review', capability: 'readonly', enginePreference: ['codex', 'agy', 'openai'] },
        label: '独立审查',
        priority: 'secondary',
        executionMode: 'after-code',
        whenToUse: '中大型改动完成后复核 Diff、边界条件、并发安全与测试覆盖',
        whenNotToUse: '尚未产生代码改动',
        triggerKeywords: ['审查', 'Review', 'Diff'],
        override: { model: '', reasoningEffort: 'medium', timeoutSec: 240 },
        notes: '按 P0/P1/P2 分级汇报具体文件行号',
      },
    ],
  },
  {
    presetKey: 'orch-heavy-deep',
    name: '深度攻坚',
    description: '适用于复杂架构演进、跨仓重构与疑难排障；高推理强度覆写 + 编码后强制独立审查闭环',
    taskType: 'feature',
    intensity: 'heavy',
    isDefault: false,
    hubEngine: 'agy',
    hubModel: '',
    hubReasoningEffort: 'high',
    hubSystemPrompt: '涉及关键路径或跨仓库改动时，先并行完成架构与资料调研，再分阶段派单编码，并在编码完成后必须经过独立审查路由验收。',
    policy: {
      delegationMode: 'strict-delegate',
      allowWrite: true,
      requireReviewStep: true,
      maxConcurrentReadonly: 4,
      defaultTimeoutSec: 420,
      summaryMaxChars: 6000,
      sessionReuseDefault: 'reuse',
    },
    presetRoutes: [
      {
        match: { roleHint: 'research', capability: 'readonly', enginePreference: ['openai', 'agy', 'codex'] },
        label: '深度调研',
        priority: 'primary',
        executionMode: 'parallel',
        whenToUse: '全方位梳理依赖现状、历史约束、外部 MCP 与日志证据',
        whenNotToUse: '涉及代码修改',
        triggerKeywords: ['调研', '排查', '根因', '日志'],
        override: { model: '', reasoningEffort: 'high', timeoutSec: 240 },
        notes: '标注信息缺口与不确定假设',
      },
      {
        match: { roleHint: 'architect', capability: 'readonly', enginePreference: ['agy', 'codex', 'openai'] },
        label: '方案架构',
        priority: 'primary',
        executionMode: 'parallel',
        whenToUse: '跨模块/跨仓改造前进行契约梳理、状态机设计与迁移风险评估',
        whenNotToUse: '纯执行编码',
        triggerKeywords: ['架构', '迁移', '契约', '并发'],
        override: { model: '', reasoningEffort: 'high', timeoutSec: 360 },
        notes: '明确拆分可并行/串行的实施步骤',
      },
      {
        match: { roleHint: 'coder', capability: 'write', enginePreference: ['codex', 'agy'] },
        label: '攻坚编码',
        priority: 'primary',
        executionMode: 'sequential',
        whenToUse: '核心源码实现、复杂重构、疑难 Bug 修复与完整构建测试',
        whenNotToUse: '未定方案的探索性讨论或线上写操作',
        triggerKeywords: ['实现', '重构', '核心', '单测'],
        override: { model: '', reasoningEffort: 'xhigh', timeoutSec: 600 },
        notes: '务必显式传 cwd，严格按范围改动并执行完整测试验证',
      },
      {
        match: { roleHint: 'review', capability: 'readonly', enginePreference: ['codex', 'agy', 'openai'] },
        label: '强制复审',
        priority: 'primary',
        executionMode: 'after-code',
        whenToUse: '每次攻坚编码完成后必走此路由，严查并发、安全、边界与回归风险',
        whenNotToUse: '尚未产生任何改动',
        triggerKeywords: ['复审', '审查', 'P0', '回归'],
        override: { model: '', reasoningEffort: 'high', timeoutSec: 360 },
        notes: '发现 P0/P1 问题立即反馈给中枢安排返工',
      },
    ],
  },
  {
    presetKey: 'orch-readonly-ops',
    name: '只读调研与巡检',
    description: '适用于代码梳理、数据库/日志/线上只读巡检；代码层硬禁止任何写入类委派',
    taskType: 'research',
    intensity: 'standard',
    isDefault: false,
    hubEngine: 'agy',
    hubModel: '',
    hubReasoningEffort: 'medium',
    hubSystemPrompt: '当前为严格只读编排模式：所有结论必须给出文件路径、行号或工具原始证据，绝不提出直接改动生产环境的操作。',
    policy: {
      delegationMode: 'strict-delegate',
      allowWrite: false,
      requireReviewStep: false,
      maxConcurrentReadonly: 6,
      defaultTimeoutSec: 240,
      summaryMaxChars: 4500,
      sessionReuseDefault: 'reuse',
    },
    presetRoutes: [
      {
        match: { roleHint: 'research', capability: 'readonly', enginePreference: ['openai', 'agy', 'codex'] },
        label: '只读巡检',
        priority: 'primary',
        executionMode: 'parallel',
        whenToUse: '调用只读 MCP、查阅日志、库表与文档资料',
        whenNotToUse: '任何写盘/变更/重启类任务',
        triggerKeywords: ['巡检', '只读', '日志', '监控'],
        override: { model: '', reasoningEffort: '', timeoutSec: 180 },
        notes: '高并发汇总，剔除无关原始堆栈',
      },
      {
        match: { roleHint: 'architect', capability: 'readonly', enginePreference: ['agy', 'openai', 'codex'] },
        label: '链路分析',
        priority: 'secondary',
        executionMode: 'parallel',
        whenToUse: '跨仓库梳理调用链、配置分布与影响面分析',
        whenNotToUse: '直接修改源码',
        triggerKeywords: ['调用链', '影响面', '分析'],
        override: { model: '', reasoningEffort: 'medium', timeoutSec: 240 },
        notes: '形成结构化排查报告',
      },
      {
        match: { roleHint: 'review', capability: 'readonly', enginePreference: ['codex', 'agy', 'openai'] },
        label: '风险评估',
        priority: 'secondary',
        executionMode: 'parallel',
        whenToUse: '只读审阅现存代码、SQL 或 Diff 的潜在安全与稳定性隐患',
        whenNotToUse: '写代码或提交改动',
        triggerKeywords: ['风险', '安全', '审查'],
        override: { model: '', reasoningEffort: 'medium', timeoutSec: 240 },
        notes: '按风险等级输出建议，不直接修改文件',
      },
    ],
  },
];

export function autoLayoutOrchestrator({ routes = [], detachedAgentIds = [], agentsById = {} } = {}) {
  const seen = new Set();
  const routeNodes = [];
  for (const r of routes) {
    if (!r?.targetAgentId || seen.has(r.targetAgentId)) continue;
    seen.add(r.targetAgentId);
    routeNodes.push({ agentId: r.targetAgentId, route: r, agent: agentsById[r.targetAgentId] || null });
  }
  const detachedNodes = [];
  for (const aid of detachedAgentIds) {
    if (!aid || seen.has(aid)) continue;
    seen.add(aid);
    detachedNodes.push({ agentId: aid, route: null, agent: agentsById[aid] || null });
  }

  const left = [];
  const right = [];
  const bottom = [];
  const placeItem = item => {
    const cap = item.agent?.capability || 'readonly';
    const mode = item.route?.executionMode || '';
    if (mode === 'after-code') bottom.push(item);
    else if (cap === 'write') right.push(item);
    else left.push(item);
  };
  routeNodes.forEach(placeItem);

  const nodes = {};
  const spreadVertical = (list, x, startGap = 156) => {
    if (!list.length) return;
    const total = (list.length - 1) * startGap;
    list.forEach((item, idx) => {
      nodes[item.agentId] = { x, y: Math.round(-total / 2 + idx * startGap) };
    });
  };
  const spreadHorizontal = (list, y, gap = 280) => {
    if (!list.length) return;
    const total = (list.length - 1) * gap;
    list.forEach((item, idx) => {
      nodes[item.agentId] = { x: Math.round(-total / 2 + idx * gap), y };
    });
  };

  spreadVertical(left, -355, 148);
  spreadVertical(right, 355, 148);
  spreadHorizontal(bottom, 195, 250);
  if (detachedNodes.length) {
    const topY = -205;
    spreadHorizontal(detachedNodes, topY, 240);
  }
  return { hub: { x: 0, y: 0 }, nodes };
}

export function buildOrchestratorHubGuide({ orchestrator = null, routes = [], agentsById = {}, providersById = {} } = {}) {
  const orch = orchestrator || null;
  const intensity = orch?.intensity || 'standard';
  const iMeta = ORCHESTRATOR_INTENSITY_META[intensity] || ORCHESTRATOR_INTENSITY_META.standard;
  const tMeta = ORCHESTRATOR_TASK_META[orch?.taskType || 'general'] || ORCHESTRATOR_TASK_META.general;
  const policy = {
    delegationMode: orch?.policy?.delegationMode === 'hybrid' ? 'hybrid' : 'strict-delegate',
    allowWrite: orch?.policy?.allowWrite !== false,
    requireReviewStep: Boolean(orch?.policy?.requireReviewStep),
    maxConcurrentReadonly: Number(orch?.policy?.maxConcurrentReadonly) || 4,
    summaryMaxChars: Number(orch?.policy?.summaryMaxChars) || 3500,
    sessionReuseDefault: orch?.policy?.sessionReuseDefault || 'inherit',
  };

  const activeEntries = [];
  for (const r of routes || []) {
    if (!r || r.enabled === false) continue;
    const agent = agentsById?.[r.targetAgentId];
    if (!agent) continue;
    if (!policy.allowWrite && agent.capability === 'write') continue;
    const ov = r.override || {};
    const effectiveModel = (ov.model && String(ov.model).trim())
      || agent.model
      || (agent.engine === 'openai' && agent.providerId ? providersById?.[agent.providerId]?.defaultModel : '')
      || 'default';
    const effectiveEffort = (ov.reasoningEffort && String(ov.reasoningEffort).trim()) || agent.reasoningEffort || '';
    activeEntries.push({ route: r, agent, effectiveModel, effectiveEffort });
  }

  const writeEntries = activeEntries.filter(e => e.agent.capability === 'write');
  const afterCodeEntries = activeEntries.filter(e => e.route?.executionMode === 'after-code');
  const headerTitle = orch
    ? `# AI 编排器中枢模式 · ${orch.name}（${iMeta.short}强度 · ${tMeta.label}）`
    : '# AI 编排器中枢模式（协作协议 · 必须严格遵守分工边界）';

  const lines = [
    headerTitle,
    orch?.description ? `适用场景：${orch.description}` : '',
    '你当前担任「中枢编排模型」，已挂载 `list_specialists`、`delegate_task` 与 `wait_delegation` MCP 工具。',
  ].filter(Boolean);

  if (!policy.allowWrite) {
    lines.push('1. **严格只读边界（禁止任何写入）**：当前编排器已硬禁止编码写入类委派，且你自身不得修改源码、配置或执行写盘命令；请仅调度下方只读专精并发收集证据并输出结构化结论。');
  } else if (policy.delegationMode === 'hybrid') {
    lines.push('1. **混合轻量协作模式**：你的职责是需求分析、任务拆解与派单协调。1–2 行非常明确的微小修改或纯文字说明可直接处理；涉及多文件改造、重构、复杂排障、外部 MCP 查询或需要沙箱跑测试的任务，请调用 `delegate_task` 委派给对应专精路线。');
  } else {
    lines.push('1. **严格分工（禁止中枢自己改业务代码）**：你的职责仅限需求澄清、方案拆解、调用 `delegate_task` 派单以及最终验收汇总。**严禁自己直接调用编辑/写入文件工具修改业务源码、SQL 脚本、配置文件或单元测试**（除非用户明确要求你直接改，或当前未连接任何编码专精）。');
  }

  if (policy.allowWrite && writeEntries.length) {
    const names = writeEntries.map(e => `\`${e.agent.id}\` **${e.agent.name}**（${e.route?.label || '代码实现'}）`).join(' / ');
    lines.push(`2. **按连线路由委派编码**：凡符合编码路由规则的任务，必须调用 \`delegate_task\` 委派给 ${names} 执行；同仓库写任务会自动串行互斥。`);
  } else {
    lines.push('2. **按连线路由精准派单**：请先对照下方画布路由规则匹配任务归属，优先选用 `primary`（主路由），严禁将符合「禁止场景」的任务误派给对应专精。');
  }

  lines.push(`3. **并发与跨仓库**：标为 \`parallel\`（可并发）的只读路由最多可同时并行委派约 ${policy.maxConcurrentReadonly} 路；如果当前中枢工作区与实际业务代码仓库不同，或一次需求跨多个仓库，调用 \`delegate_task\` 时**必须显式传入目标仓库绝对路径 \`cwd\`**。`);
  lines.push('4. **长任务分段等待（严禁重复套娃派单）**：若 `delegate_task` 返回 `status="running"` / `"queued"` / `"already_running"`，**必须调用 `wait_delegation({ "runId": "..." })` 继续等待完成，绝对不要重复调用 `delegate_task` 派发重复编码任务**。');

  if (policy.requireReviewStep || afterCodeEntries.length) {
    const revNames = afterCodeEntries.map(e => `\`${e.agent.id}\` **${e.agent.name}**`).join(' / ');
    lines.push(`5. **编码后审查闭环**：${policy.requireReviewStep ? '本编排器要求每次编码完成后**必须**触发审查路由' : '编码完成后建议触发审查路由'}${revNames ? `（${revNames}）` : ''}，若发现 P0/P1 风险需再派返工并复核。`);
  } else {
    const reuseNote = policy.sessionReuseDefault === 'ephemeral'
      ? '本编排器默认每次新建隔离专精会话'
      : '同中枢内按专精与仓库自动复用会话（返工可延续上下文省 Token；如需清空传 `newSession: true`）';
    lines.push(`5. **会话与上下文预算**：${reuseNote}；专精返回摘要预算上限约 ${policy.summaryMaxChars} 字。`);
  }

  if (orch?.hubSystemPrompt && String(orch.hubSystemPrompt).trim()) {
    lines.push('', '## 本编排器额外中枢指令', String(orch.hubSystemPrompt).trim());
  }

  if (activeEntries.length) {
    const priorityOrder = { primary: 0, secondary: 1, fallback: 2 };
    const sorted = [...activeEntries].sort((a, b) => (priorityOrder[a.route?.priority] ?? 1) - (priorityOrder[b.route?.priority] ?? 1));
    lines.push('', `## 当前画布已连接调度路由（共 ${sorted.length} 条 · 仅可调用以下专精）`);
    for (const { route, agent, effectiveModel, effectiveEffort } of sorted) {
      const pMeta = ROUTE_PRIORITY_META[route?.priority || 'primary'] || ROUTE_PRIORITY_META.primary;
      const eMeta = ROUTE_EXECUTION_META[route?.executionMode || (agent.capability === 'write' ? 'sequential' : 'parallel')] || ROUTE_EXECUTION_META.parallel;
      const modelDesc = effectiveEffort ? `${agent.engine}/${effectiveModel} · 思考:${effectiveEffort}` : `${agent.engine}/${effectiveModel}`;
      const capDesc = agent.capability === 'write' ? '编码可写' : '只读';
      const head = `- **${route?.label || agent.name}** → \`${agent.id}\` **${agent.name}**（${pMeta.label} · ${eMeta.label} · ${capDesc} · ${modelDesc}）`;
      const details = [];
      if (route?.whenToUse) details.push(`  - 适用/触发：${route.whenToUse}`);
      else if (agent.description) details.push(`  - 职责：${agent.description}`);
      if (route?.whenNotToUse) details.push(`  - 不适用/禁止：${route.whenNotToUse}`);
      if (Array.isArray(route?.triggerKeywords) && route.triggerKeywords.length) {
        details.push(`  - 关键词：${route.triggerKeywords.join(' / ')}`);
      }
      if (route?.notes) details.push(`  - 派单注意：${route.notes}`);
      lines.push(head, ...details);
    }
  } else {
    lines.push('', '（提示：当前编排器画布尚未连接任何可用专精路由。请先提醒用户前往「AI 编排器」画布连线专精模型。）');
  }

  return lines.join('\n');
}
