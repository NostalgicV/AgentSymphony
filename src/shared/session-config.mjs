export function cloneMetaValue(value) {
  if (value === null || value === undefined) return value ?? null;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

export function findConfigOption(configOptions, configId) {
  if (!Array.isArray(configOptions) || !configId) return -1;
  const target = String(configId).toLowerCase();
  return configOptions.findIndex(o => o && String(o.id || '').toLowerCase() === target);
}

export function optionHasValue(opt, value) {
  if (!opt || !Array.isArray(opt.options) || opt.options.length === 0) return true;
  const target = String(value);
  return opt.options.some(choice => choice && String(choice.value) === target);
}

export function orderConfigEntries(prefs) {
  if (!prefs || typeof prefs !== 'object') return [];
  const entries = Object.entries(prefs).filter(([k, v]) => Boolean(k) && v !== undefined && v !== null);
  entries.sort(([a], [b]) => {
    const rank = id => {
      const low = String(id).toLowerCase();
      if (low === 'model') return 0;
      if (low === 'mode') return 2;
      return 1;
    };
    return rank(a) - rank(b);
  });
  return entries;
}

export function applyConfigOptionPatch(meta = {}, configId, value, { allowUnknown = false } = {}) {
  const models = meta?.models ? cloneMetaValue(meta.models) : null;
  const modes = meta?.modes ? cloneMetaValue(meta.modes) : null;
  const configOptions = Array.isArray(meta?.configOptions) ? cloneMetaValue(meta.configOptions) : null;

  const key = String(configId || '').trim();
  if (!key || value === undefined || value === null) {
    return { models, modes, configOptions };
  }
  const strVal = String(value);
  const lowKey = key.toLowerCase();

  if (configOptions) {
    const idx = findConfigOption(configOptions, key);
    if (idx >= 0) {
      const opt = configOptions[idx];
      const allowed = allowUnknown || optionHasValue(opt, strVal);
      if (allowed && (strVal !== '' || (Array.isArray(opt.options) && opt.options.some(c => String(c?.value ?? '') === '')))) {
        configOptions[idx] = { ...opt, currentValue: strVal };
      }
    }
  }

  if (lowKey === 'model' && strVal && models) {
    const list = Array.isArray(models.availableModels) ? models.availableModels : [];
    const allowed = allowUnknown || list.length === 0 || list.some(m => String(m?.modelId ?? m?.id ?? '') === strVal);
    if (allowed) models.currentModelId = strVal;
  }

  if (lowKey === 'mode' && strVal && modes) {
    const list = Array.isArray(modes.availableModes) ? modes.availableModes : [];
    const allowed = allowUnknown || list.length === 0 || list.some(m => String(m?.id ?? '') === strVal);
    if (allowed) modes.currentModeId = strVal;
  }

  return { models, modes, configOptions };
}

export function applyConfigPrefsOverlay(meta = {}, prefs, options = {}) {
  const entries = orderConfigEntries(prefs);
  let next = {
    models: meta?.models ? cloneMetaValue(meta.models) : null,
    modes: meta?.modes ? cloneMetaValue(meta.modes) : null,
    configOptions: Array.isArray(meta?.configOptions) ? cloneMetaValue(meta.configOptions) : null,
  };
  for (const [configId, value] of entries) {
    next = applyConfigOptionPatch(next, configId, value, options);
  }
  return next;
}

export function sanitizeConfigPrefs(prefs) {
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return null;
  const clean = {};
  for (const [k, v] of Object.entries(prefs)) {
    const key = String(k || '').trim().slice(0, 64);
    if (!key || v === undefined || v === null) continue;
    clean[key] = String(v).slice(0, 200);
  }
  return Object.keys(clean).length ? clean : null;
}

export function resolveReasoningConfigOption(configOptions, targetEffort) {
  if (!Array.isArray(configOptions) || !targetEffort) return null;
  const target = String(targetEffort).trim().toLowerCase();
  if (!target) return null;
  const opt = configOptions.find(o => /thought|thinking|reason|effort/i.test(String(o?.id || o?.name || '')) && Array.isArray(o.options));
  if (!opt) return null;
  const choice = opt.options.find(c => String(c?.value ?? '').toLowerCase() === target || String(c?.name ?? '').toLowerCase() === target);
  return choice ? { configId: opt.id, value: String(choice.value) } : null;
}
