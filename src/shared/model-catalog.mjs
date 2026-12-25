const REASONING_LABELS = {
  none: 'None（关闭）',
  minimal: 'Minimal（极轻）',
  low: 'Low（轻量）',
  medium: 'Medium（均衡）',
  high: 'High（深度）',
  xhigh: 'Extra（超深）',
};

export function formatReasoningLabel(level) {
  const key = String(level || '').trim().toLowerCase();
  return REASONING_LABELS[key] || level || '默认';
}

export function normalizeEngineKey(engine = 'agy', providerId = '') {
  const eng = String(engine || 'agy').trim().toLowerCase();
  if (eng === 'codex') return 'codex';
  if (eng === 'openai' && providerId) return `openai:${providerId}`;
  return 'agy';
}

export function parseEngineKey(key = 'agy') {
  const raw = String(key || 'agy').trim();
  if (raw === 'codex') return { engine: 'codex', providerId: '' };
  if (raw.startsWith('openai:')) return { engine: 'openai', providerId: raw.slice(7) };
  return { engine: 'agy', providerId: '' };
}

export function apiFormatBadge(apiFormat = 'openai') {
  switch (String(apiFormat || 'openai').trim().toLowerCase()) {
    case 'openai-responses':
    case 'responses':
      return 'Responses';
    case 'anthropic':
      return 'Anthropic';
    case 'workbuddy':
      return 'WorkBuddy';
    default:
      return 'OpenAI API';
  }
}

export function buildEngineChoices({ engines = [], providers = [] } = {}) {
  const list = Array.isArray(engines) ? engines : [];
  const agyEng = list.find(e => e && (e.id === 'agy' || e.engine === 'agy')) || null;
  const codexEng = list.find(e => e && (e.id === 'codex' || e.engine === 'codex')) || null;

  const choices = [
    {
      key: 'agy',
      engine: 'agy',
      providerId: '',
      label: `Antigravity (Gemini · 原生 ACP)${agyEng && !agyEng.connected ? ' · 未连接' : ''}`,
      shortLabel: 'Gemini',
      available: Boolean(agyEng?.connected ?? true),
    },
    {
      key: 'codex',
      engine: 'codex',
      providerId: '',
      label: codexEng?.available
        ? `Codex CLI (ChatGPT 订阅${codexEng.defaultModel ? ` · ${codexEng.defaultModel}` : ''})`
        : 'Codex CLI (ChatGPT 订阅 · 未检测到)',
      shortLabel: 'Codex',
      available: Boolean(codexEng?.available),
    },
  ];

  for (const p of providers || []) {
    if (!p?.id) continue;
    const fmt = apiFormatBadge(p.apiFormat);
    choices.push({
      key: `openai:${p.id}`,
      engine: 'openai',
      providerId: p.id,
      label: `${p.name || p.id} (${p.defaultModel || fmt})`,
      shortLabel: p.name || 'API',
      apiFormat: p.apiFormat || 'openai',
      available: true,
    });
  }
  return choices;
}

export function getModelOptionsForChoice({ engine = 'agy', providerId = '', engines = [], providers = [] } = {}) {
  const list = Array.isArray(engines) ? engines : [];
  const seen = new Set();
  const pushUnique = (arr, item) => {
    const val = String(item?.value || '').trim();
    if (!val || seen.has(val)) return;
    seen.add(val);
    arr.push({
      value: val,
      label: String(item?.label || val).trim() || val,
      reasoningLevels: Array.isArray(item?.reasoningLevels) ? item.reasoningLevels.map(String).filter(Boolean) : [],
      contextWindow: Number(item?.contextWindow) || 0,
    });
  };

  const options = [];
  if (engine === 'codex') {
    const codexEng = list.find(e => e && (e.id === 'codex' || e.engine === 'codex')) || null;
    for (const m of codexEng?.models || []) {
      if (typeof m === 'string') {
        pushUnique(options, { value: m, label: m });
      } else if (m) {
        const id = m.id || m.slug || m.value || '';
        pushUnique(options, {
          value: id,
          label: m.name || id,
          reasoningLevels: m.reasoningLevels || m.supported_reasoning_levels || [],
          contextWindow: m.contextWindow || m.context_window || 0,
        });
      }
    }
    return {
      defaultModel: String(codexEng?.defaultModel || ''),
      defaultReasoningEffort: String(codexEng?.defaultReasoningEffort || ''),
      allowCustomInput: true,
      options,
    };
  }

  if (engine === 'openai') {
    const prov = (providers || []).find(p => p && p.id === providerId) || null;
    if (prov?.defaultModel) {
      pushUnique(options, { value: prov.defaultModel, label: `${prov.defaultModel} (默认)` });
    }
    for (const m of prov?.models || []) {
      if (typeof m === 'string') pushUnique(options, { value: m, label: m });
      else if (m?.id || m?.value) pushUnique(options, { value: m.id || m.value, label: m.name || m.id || m.value });
    }
    return {
      defaultModel: String(prov?.defaultModel || ''),
      defaultReasoningEffort: '',
      allowCustomInput: true,
      options,
    };
  }

  const agyEng = list.find(e => e && (e.id === 'agy' || e.engine === 'agy')) || null;
  const cfgOpt = (agyEng?.configOptions || []).find(o => o?.id === 'model' && Array.isArray(o.options));
  if (cfgOpt?.options?.length) {
    for (const c of cfgOpt.options) {
      pushUnique(options, { value: c.value, label: c.name || c.value });
    }
  } else {
    for (const m of agyEng?.models || []) {
      const id = m.modelId || m.id || '';
      pushUnique(options, { value: id, label: m.name || id });
    }
  }
  const thoughtOpt = (agyEng?.configOptions || []).find(o => /thought|thinking|reason|effort/i.test(String(o?.id || '')));
  return {
    defaultModel: String(cfgOpt?.currentValue || ''),
    defaultReasoningEffort: String(thoughtOpt?.currentValue || ''),
    allowCustomInput: false,
    options,
  };
}

export function getReasoningOptionsForSelection({ engine = 'agy', providerId = '', model = '', engines = [], providers = [] } = {}) {
  const list = Array.isArray(engines) ? engines : [];
  if (engine === 'codex') {
    const codexEng = list.find(e => e && (e.id === 'codex' || e.engine === 'codex')) || null;
    const targetSlug = String(model || codexEng?.defaultModel || '').trim();
    const matched = (codexEng?.models || []).find(m => m && typeof m === 'object' && (m.id === targetSlug || m.slug === targetSlug));
    const levels = Array.isArray(matched?.reasoningLevels) && matched.reasoningLevels.length
      ? matched.reasoningLevels
      : ['low', 'medium', 'high', 'xhigh'];
    return {
      defaultValue: String(codexEng?.defaultReasoningEffort || ''),
      options: levels.map(lv => ({ value: String(lv), label: formatReasoningLabel(lv) })),
    };
  }

  if (engine === 'openai') {
    const prov = (providers || []).find(p => p && p.id === providerId) || null;
    const isResp = prov?.apiFormat === 'openai-responses';
    const levels = isResp ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high'];
    return {
      defaultValue: '',
      options: levels.map(lv => ({ value: lv, label: formatReasoningLabel(lv) })),
    };
  }

  const agyEng = list.find(e => e && (e.id === 'agy' || e.engine === 'agy')) || null;
  const thoughtOpt = (agyEng?.configOptions || []).find(o => /thought|thinking|reason|effort/i.test(String(o?.id || '')) && Array.isArray(o.options));
  if (thoughtOpt?.options?.length) {
    return {
      defaultValue: String(thoughtOpt.currentValue || ''),
      options: thoughtOpt.options.map(c => ({ value: c.value, label: c.name || c.value })),
    };
  }
  return {
    defaultValue: '',
    options: ['low', 'medium', 'high', 'xhigh'].map(lv => ({ value: lv, label: formatReasoningLabel(lv) })),
  };
}

export function formatHubTargetLabel({ engine = 'agy', providerId = '', model = '', providers = [] } = {}) {
  if (engine === 'codex') {
    return `Codex · ${model || '默认模型'}`;
  }
  if (engine === 'openai') {
    const prov = (providers || []).find(p => p && p.id === providerId) || null;
    return `${prov?.name || 'API'} · ${model || prov?.defaultModel || 'default'}`;
  }
  return `Gemini · ${model || '默认模型'}`;
}
