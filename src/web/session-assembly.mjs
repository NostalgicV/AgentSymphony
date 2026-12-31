import * as React from 'react';
import { bridge } from './bridge.mjs';
import { ENGINE_META, CAPABILITY_META, ORCHESTRATOR_INTENSITY_META } from '../shared/orchestrator-shared.mjs';
import {
  normalizeEngineKey,
  parseEngineKey,
  buildEngineChoices,
  getModelOptionsForChoice,
  getReasoningOptionsForSelection,
  formatHubTargetLabel,
} from '../shared/model-catalog.mjs';

const h = React.createElement;

function deepCloneOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [aid, ov] of Object.entries(raw)) {
    if (!ov || typeof ov !== 'object') continue;
    const item = {};
    if (ov.model) item.model = String(ov.model);
    if (ov.reasoningEffort) item.reasoningEffort = String(ov.reasoningEffort);
    if (ov.timeoutSec != null && Number(ov.timeoutSec) > 0) item.timeoutSec = Number(ov.timeoutSec);
    if (Object.keys(item).length) out[aid] = item;
  }
  return out;
}

function readCurrentAssembly(conv, binding) {
  const raw = conv?.assembly || binding?.assembly || null;
  const fallbackMcps = Array.isArray(conv?.effectiveMcpServerIds)
    ? conv.effectiveMcpServerIds.map(String)
    : [];
  if (raw && typeof raw === 'object' && raw.mode) {
    return {
      mode: raw.mode === 'preset' || raw.mode === 'custom' ? raw.mode : 'off',
      presetId: String(raw.presetId || ''),
      specialistIds: Array.isArray(raw.specialistIds) ? raw.specialistIds.map(String) : [],
      disabledSpecialistIds: Array.isArray(raw.disabledSpecialistIds) ? raw.disabledSpecialistIds.map(String) : [],
      overrides: deepCloneOverrides(raw.overrides),
      policyOverride: {
        delegationMode: raw.policyOverride?.delegationMode || '',
        allowWrite: typeof raw.policyOverride?.allowWrite === 'boolean' ? raw.policyOverride.allowWrite : null,
      },
      mcpServerIds: Array.isArray(raw.mcpServerIds) ? raw.mcpServerIds.map(String) : fallbackMcps,
      workbenchMcpMode: raw.workbenchMcpMode === 'off' || raw.workbenchMcpMode === 'readonly' || raw.workbenchMcpMode === 'auto'
        ? raw.workbenchMcpMode
        : '',
    };
  }
  const orchId = String(conv?.orchestratorId || binding?.orchestratorId || '').trim();
  const enabled = Boolean(conv?.orchestratorEnabled || binding?.orchestratorEnabled || orchId);
  const allowed = Array.isArray(binding?.allowedSpecialistIds) ? binding.allowedSpecialistIds.map(String) : [];
  if (!enabled) {
    return {
      mode: 'off',
      presetId: '',
      specialistIds: [],
      disabledSpecialistIds: [],
      overrides: {},
      policyOverride: { delegationMode: '', allowWrite: null },
      mcpServerIds: fallbackMcps,
      workbenchMcpMode: '',
    };
  }
  if (orchId) {
    return {
      mode: 'preset',
      presetId: orchId,
      specialistIds: [],
      disabledSpecialistIds: [],
      overrides: {},
      policyOverride: { delegationMode: '', allowWrite: null },
      mcpServerIds: fallbackMcps,
      workbenchMcpMode: '',
    };
  }
  return {
    mode: 'custom',
    presetId: '',
    specialistIds: allowed,
    disabledSpecialistIds: [],
    overrides: {},
    policyOverride: { delegationMode: 'hybrid', allowWrite: true },
    mcpServerIds: fallbackMcps,
    workbenchMcpMode: '',
  };
}

function sameIdSet(a, b) {
  const sa = new Set((a || []).map(String));
  const sb = new Set((b || []).map(String));
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

function readCurrentBrain(conv, sessionId) {
  const engine = String(conv?.activeBackend?.engine || conv?.engine || String(sessionId || '').split(':')[0] || 'agy').trim() || 'agy';
  const providerId = String(conv?.activeBackend?.providerId || conv?.providerId || '').trim();
  const cfgModel = (conv?.configOptions || []).find(o => o?.id === 'model')?.currentValue || '';
  const cfgReason = (conv?.configOptions || []).find(o => /thought|thinking|reason|effort/i.test(String(o?.id || '')))?.currentValue || '';
  const model = String(conv?.activeBackend?.model || cfgModel || conv?.models?.currentModelId || '').trim();
  const reasoningEffort = String(conv?.activeBackend?.reasoningEffort || cfgReason || '').trim();
  return { engine, providerId, model, reasoningEffort };
}

function cleanOverridesForPayload(overrides) {
  const out = {};
  for (const [aid, ov] of Object.entries(overrides || {})) {
    if (!ov) continue;
    const item = {};
    if (String(ov.model || '').trim()) item.model = String(ov.model).trim();
    if (String(ov.reasoningEffort || '').trim()) item.reasoningEffort = String(ov.reasoningEffort).trim();
    const t = Number(ov.timeoutSec);
    if (Number.isFinite(t) && t >= 30) item.timeoutSec = Math.min(3600, Math.round(t));
    if (Object.keys(item).length) out[aid] = item;
  }
  return out;
}

function hasOverride(ov) {
  return Boolean(ov && (String(ov.model || '').trim() || String(ov.reasoningEffort || '').trim() || (Number(ov.timeoutSec) >= 30)));
}

function SpecialistOverrideEditor({ agent, override, engines, providers, onChange, onClear }) {
  const eng = agent?.engine || 'openai';
  const provId = agent?.providerId || '';
  const modelInfo = React.useMemo(
    () => getModelOptionsForChoice({ engine: eng, providerId: provId, engines, providers }),
    [eng, provId, engines, providers],
  );
  const effectiveModel = override?.model || agent?.model || modelInfo.defaultModel || '';
  const reasonInfo = React.useMemo(
    () => getReasoningOptionsForSelection({ engine: eng, providerId: provId, model: effectiveModel, engines, providers }),
    [eng, provId, effectiveModel, engines, providers],
  );
  const curModel = override?.model || '';
  const curReason = override?.reasoningEffort || '';
  const curTimeout = override?.timeoutSec ? String(override.timeoutSec) : '';

  return h('div', { className: 'wb-asm-ov-box', onClick: e => e.stopPropagation() },
    h('div', { className: 'wb-asm-ov-grid' },
      h('label', { className: 'wb-asm-ov-field' },
        h('span', null, '模型覆写'),
        modelInfo.options.length
          ? h('select', {
              className: 'wb-select wb-asm-select',
              value: curModel,
              onChange: e => onChange({ ...override, model: e.target.value }),
            },
            h('option', { value: '' }, `默认 (${agent?.model || modelInfo.defaultModel || '自动'})`),
            modelInfo.options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label)))
          : h('input', {
              type: 'text',
              className: 'wb-input wb-asm-input',
              placeholder: agent?.model || '留空继承默认',
              value: curModel,
              onChange: e => onChange({ ...override, model: e.target.value }),
            })),
      h('label', { className: 'wb-asm-ov-field' },
        h('span', null, '思考强度'),
        h('select', {
          className: 'wb-select wb-asm-select',
          value: curReason,
          onChange: e => onChange({ ...override, reasoningEffort: e.target.value }),
        },
        h('option', { value: '' }, `默认 (${agent?.reasoningEffort || '自动'})`),
        reasonInfo.options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label)))),
      h('label', { className: 'wb-asm-ov-field wb-asm-ov-field-sm' },
        h('span', null, '超时(秒)'),
        h('input', {
          type: 'number',
          min: 30,
          max: 3600,
          step: 30,
          className: 'wb-input wb-asm-input',
          placeholder: '自适应',
          value: curTimeout,
          onChange: e => {
            const raw = e.target.value.trim();
            onChange({ ...override, timeoutSec: raw ? Number(raw) : undefined });
          },
        }))),
    hasOverride(override) ? h('div', { className: 'wb-asm-ov-foot' },
      h('button', {
        type: 'button',
        className: 'wb-link-btn',
        onClick: onClear,
      }, '恢复该专精默认参数')) : null);
}

export function SessionAssemblyControl({
  sessionId,
  conv,
  storeData,
  onApplied,
  onError,
  onOpenOrchestrator,
  onRefreshCatalog,
}) {
  const [open, setOpen] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [autoContinue, setAutoContinue] = React.useState(false);
  const [expandedOvId, setExpandedOvId] = React.useState('');
  const [savePresetOpen, setSavePresetOpen] = React.useState(false);
  const [presetName, setPresetName] = React.useState('');
  const [presetDesc, setPresetDesc] = React.useState('');
  const [savingPreset, setSavingPreset] = React.useState(false);
  const wrapRef = React.useRef(null);

  const binding = storeData?.store?.sessions?.[sessionId] || null;
  const engines = storeData?.engines || [];
  const providers = React.useMemo(
    () => Object.values(storeData?.store?.providers || {}),
    [storeData?.store?.providers],
  );
  const agentsMap = storeData?.store?.agents || {};
  const allAgents = React.useMemo(() => (
    Object.values(agentsMap)
      .filter(a => a && a.id)
      .sort((a, b) => (
        (a.capability === 'write' ? 0 : 1) - (b.capability === 'write' ? 0 : 1)
        || String(a.name || a.id).localeCompare(String(b.name || b.id), 'zh-CN')
      ))
  ), [agentsMap]);
  const orchestratorsMap = storeData?.store?.orchestrators || {};
  const allOrchs = React.useMemo(() => (
    Object.values(orchestratorsMap)
      .filter(o => o && o.id)
      .sort((a, b) => (
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
        || Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault))
        || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      ))
  ), [orchestratorsMap]);
  const mcpServersMap = storeData?.store?.mcpServers || {};
  const allMcps = React.useMemo(() => (
    Object.values(mcpServersMap)
      .filter(s => s && s.id && s.enabled !== false)
      .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), 'zh-CN'))
  ), [mcpServersMap]);

  const savedAssembly = React.useMemo(() => readCurrentAssembly(conv, binding), [conv, binding]);
  const savedBrain = React.useMemo(() => readCurrentBrain(conv, sessionId), [conv, sessionId]);

  const [draftBrain, setDraftBrain] = React.useState(savedBrain);
  const [draftAsm, setDraftAsm] = React.useState(savedAssembly);

  // Re-sync draft state whenever popover opens or session changes
  React.useEffect(() => {
    if (open) {
      setDraftBrain(savedBrain);
      setDraftAsm(savedAssembly);
      setExpandedOvId('');
      setSavePresetOpen(false);
      setPresetName('');
      setPresetDesc('');
      if (!engines.length) void onRefreshCatalog?.();
    }
  }, [open, sessionId]);

  // Outside click / Escape dismissal
  React.useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = e => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    const onKeyDown = e => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const engineChoices = React.useMemo(
    () => buildEngineChoices({ engines, providers }),
    [engines, providers],
  );
  const selectedEngineKey = normalizeEngineKey(draftBrain.engine, draftBrain.providerId);
  const modelInfo = React.useMemo(
    () => getModelOptionsForChoice({
      engine: draftBrain.engine,
      providerId: draftBrain.providerId,
      engines,
      providers,
    }),
    [draftBrain.engine, draftBrain.providerId, engines, providers],
  );
  const reasonInfo = React.useMemo(
    () => getReasoningOptionsForSelection({
      engine: draftBrain.engine,
      providerId: draftBrain.providerId,
      model: draftBrain.model || modelInfo.defaultModel,
      engines,
      providers,
    }),
    [draftBrain.engine, draftBrain.providerId, draftBrain.model, modelInfo.defaultModel, engines, providers],
  );

  // Compute effective preview specialist IDs for current draft
  const selectedPreset = draftAsm.presetId ? (orchestratorsMap[draftAsm.presetId] || null) : null;
  const presetRoutes = React.useMemo(() => {
    if (!selectedPreset) return [];
    const seen = new Set();
    return (selectedPreset.routes || []).filter(r => {
      if (!r || r.enabled === false || !r.targetAgentId || !agentsMap[r.targetAgentId]) return false;
      if (seen.has(r.targetAgentId)) return false;
      seen.add(r.targetAgentId);
      return true;
    });
  }, [selectedPreset, agentsMap]);

  const previewActiveSpecialistIds = React.useMemo(() => {
    if (draftAsm.mode === 'off') return [];
    if (draftAsm.mode === 'preset') {
      const disabled = new Set(draftAsm.disabledSpecialistIds || []);
      const ids = [];
      for (const r of presetRoutes) {
        if (!disabled.has(r.targetAgentId)) ids.push(r.targetAgentId);
      }
      for (const extra of draftAsm.specialistIds || []) {
        if (agentsMap[extra] && !disabled.has(extra) && !ids.includes(extra)) ids.push(extra);
      }
      return ids;
    }
    return (draftAsm.specialistIds || []).filter(id => Boolean(agentsMap[id]));
  }, [draftAsm, presetRoutes, agentsMap]);

  const effectiveAllowWrite = React.useMemo(() => {
    if (typeof draftAsm.policyOverride?.allowWrite === 'boolean') return draftAsm.policyOverride.allowWrite;
    if (draftAsm.mode === 'preset' && selectedPreset) return selectedPreset.policy?.allowWrite !== false;
    return true;
  }, [draftAsm, selectedPreset]);

  const hasActiveWriteSpecialist = React.useMemo(
    () => effectiveAllowWrite && previewActiveSpecialistIds.some(id => agentsMap[id]?.capability === 'write'),
    [effectiveAllowWrite, previewActiveSpecialistIds, agentsMap],
  );

  const brainIsReadonlyApi = draftBrain.engine === 'openai';
  const showReadonlyHint = brainIsReadonlyApi && !hasActiveWriteSpecialist;
  const draftMcpIds = React.useMemo(
    () => (draftAsm.mcpServerIds || []).filter(id => Boolean(mcpServersMap[id] && mcpServersMap[id].enabled !== false)),
    [draftAsm.mcpServerIds, mcpServersMap],
  );
  const mcpChanged = !sameIdSet(draftMcpIds, savedAssembly.mcpServerIds);

  const brainChanged = (
    draftBrain.engine !== savedBrain.engine
    || (draftBrain.engine === 'openai' && draftBrain.providerId !== savedBrain.providerId)
    || (draftBrain.model && draftBrain.model !== savedBrain.model)
    || (draftBrain.reasoningEffort && draftBrain.reasoningEffort !== savedBrain.reasoningEffort)
  );

  const handleEngineChange = nextKey => {
    const parsed = parseEngineKey(nextKey);
    const nextModels = getModelOptionsForChoice({
      engine: parsed.engine,
      providerId: parsed.providerId,
      engines,
      providers,
    });
    const nextModel = nextModels.defaultModel || nextModels.options[0]?.value || '';
    const nextReason = getReasoningOptionsForSelection({
      engine: parsed.engine,
      providerId: parsed.providerId,
      model: nextModel,
      engines,
      providers,
    });
    setDraftBrain({
      engine: parsed.engine,
      providerId: parsed.providerId,
      model: nextModel,
      reasoningEffort: nextReason.defaultValue || '',
    });
  };

  const handleModeSwitch = nextMode => {
    setDraftAsm(old => {
      if (nextMode === old.mode) return old;
      if (nextMode === 'off') {
        return { ...old, mode: 'off' };
      }
      if (nextMode === 'preset') {
        const defaultPreset = old.presetId && orchestratorsMap[old.presetId]
          ? old.presetId
          : (allOrchs[0]?.id || '');
        return {
          ...old,
          mode: 'preset',
          presetId: defaultPreset,
        };
      }
      // Switching to custom: if coming from preset and specialistIds is empty, carry over currently enabled preset specialists
      let seedIds = [...(old.specialistIds || [])];
      if (old.mode === 'preset' && !seedIds.length) {
        const curPreset = orchestratorsMap[old.presetId];
        const disabled = new Set(old.disabledSpecialistIds || []);
        for (const r of curPreset?.routes || []) {
          if (r && r.enabled !== false && r.targetAgentId && agentsMap[r.targetAgentId] && !disabled.has(r.targetAgentId)) {
            if (!seedIds.includes(r.targetAgentId)) seedIds.push(r.targetAgentId);
          }
        }
      }
      return {
        ...old,
        mode: 'custom',
        specialistIds: seedIds,
        policyOverride: {
          delegationMode: old.policyOverride?.delegationMode || 'hybrid',
          allowWrite: typeof old.policyOverride?.allowWrite === 'boolean' ? old.policyOverride.allowWrite : true,
        },
      };
    });
  };

  const togglePresetRoute = agentId => {
    setDraftAsm(old => {
      const disabled = new Set(old.disabledSpecialistIds || []);
      if (disabled.has(agentId)) disabled.delete(agentId);
      else disabled.add(agentId);
      return { ...old, disabledSpecialistIds: [...disabled] };
    });
  };

  const toggleExtraSpecialist = agentId => {
    setDraftAsm(old => {
      const list = new Set(old.specialistIds || []);
      if (list.has(agentId)) list.delete(agentId);
      else list.add(agentId);
      return { ...old, specialistIds: [...list] };
    });
  };

  const toggleMcpServer = mcpId => {
    setDraftAsm(old => {
      const list = new Set(old.mcpServerIds || []);
      if (list.has(mcpId)) list.delete(mcpId);
      else list.add(mcpId);
      return { ...old, mcpServerIds: [...list] };
    });
  };

  const updateSpecialistOverride = (agentId, patch) => {
    setDraftAsm(old => {
      const nextOv = { ...(old.overrides || {}) };
      if (!patch || !hasOverride(patch)) delete nextOv[agentId];
      else nextOv[agentId] = patch;
      return { ...old, overrides: nextOv };
    });
  };

  const buildAssemblyPayload = asm => {
    const policyOverride = {};
    if (asm.policyOverride?.delegationMode) policyOverride.delegationMode = asm.policyOverride.delegationMode;
    if (typeof asm.policyOverride?.allowWrite === 'boolean') policyOverride.allowWrite = asm.policyOverride.allowWrite;
    return {
      mode: asm.mode,
      presetId: asm.mode === 'preset' ? asm.presetId : '',
      specialistIds: asm.mode === 'off' ? [] : (asm.specialistIds || []),
      disabledSpecialistIds: asm.mode === 'preset' ? (asm.disabledSpecialistIds || []) : [],
      overrides: asm.mode === 'off' ? {} : cleanOverridesForPayload(asm.overrides),
      policyOverride: asm.mode === 'off' ? {} : policyOverride,
      mcpServerIds: (asm.mcpServerIds || []).filter(id => Boolean(mcpServersMap[id] && mcpServersMap[id].enabled !== false)),
      workbenchMcpMode: asm.workbenchMcpMode || '',
    };
  };

  const applyAssembly = async ({ forceOff = false, keepOpen = false } = {}) => {
    if (saving) return false;
    setSaving(true);
    try {
      const targetAsm = forceOff ? { ...draftAsm, mode: 'off' } : draftAsm;
      const payload = {
        sessionId,
        assembly: buildAssemblyPayload(targetAsm),
        autoContinue: keepOpen ? false : autoContinue,
      };
      if (brainChanged) {
        payload.hub = {
          engine: draftBrain.engine,
          providerId: draftBrain.engine === 'openai' ? draftBrain.providerId : '',
          model: draftBrain.model || '',
          reasoningEffort: draftBrain.reasoningEffort || '',
        };
      }
      const res = await bridge.post('/session/assembly', payload);
      const specCnt = Array.isArray(res?.effectiveSpecialists) ? res.effectiveSpecialists.length : 0;
      const mcpCnt = Array.isArray(res?.effectiveMcpServerIds) ? res.effectiveMcpServerIds.length : 0;
      const mcpSuffix = mcpCnt > 0 ? ` · ${mcpCnt} 个外部 MCP` : '';
      const brainLabel = formatHubTargetLabel({
        engine: draftBrain.engine,
        providerId: draftBrain.providerId,
        model: draftBrain.model || modelInfo.defaultModel,
        providers,
      });
      let noticeText = '';
      if (targetAsm.mode === 'off') {
        if (savedAssembly.mode === 'off' && !brainChanged && mcpChanged) {
          noticeText = mcpCnt > 0
            ? `已更新外部 MCP（当前挂载 ${mcpCnt} 个，下条消息生效）`
            : '已卸载全部外部 MCP';
        } else {
          noticeText = brainChanged
            ? `已卸载专精并切换为 ${brainLabel}（单模型直做${mcpSuffix}）`
            : `已切换为单模型直做模式（已卸载全部专精${mcpSuffix}）`;
        }
      } else if (brainChanged) {
        noticeText = `已更新主脑为 ${brainLabel}，并装配 ${specCnt} 个专精${mcpSuffix}`;
      } else {
        noticeText = `已更新对话装配（当前 ${specCnt} 个生效专精${mcpSuffix}）`;
      }
      if (!keepOpen) setOpen(false);
      await onApplied?.({ noticeText, response: res });
      return true;
    } catch (err) {
      onError?.(err.message || '更新对话装配失败');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAsPreset = async () => {
    const cleanName = presetName.trim();
    if (!cleanName || savingPreset) return;
    setSavingPreset(true);
    try {
      const ok = await applyAssembly({ keepOpen: true });
      if (!ok) return;
      const res = await bridge.post('/session/assembly/save-preset', {
        sessionId,
        name: cleanName,
        description: presetDesc.trim(),
        switchToPreset: true,
      });
      setSavePresetOpen(false);
      setOpen(false);
      await onApplied?.({
        noticeText: `已将当前装配另存为编排器「${res?.orchestrator?.name || cleanName}」并绑定到本对话`,
        response: res,
      });
    } catch (err) {
      onError?.(err.message || '另存为编排器失败');
    } finally {
      setSavingPreset(false);
    }
  };

  // Trigger button summary
  const activeSpecCount = Array.isArray(conv?.effectiveSpecialists)
    ? conv.effectiveSpecialists.length
    : (savedAssembly.mode === 'off' ? 0 : previewActiveSpecialistIds.length);
  const activeMcpCount = Array.isArray(conv?.effectiveMcpServerIds)
    ? conv.effectiveMcpServerIds.length
    : savedAssembly.mcpServerIds.filter(id => Boolean(mcpServersMap[id] && mcpServersMap[id].enabled !== false)).length;
  const activePreset = savedAssembly.mode === 'preset' && savedAssembly.presetId
    ? (orchestratorsMap[savedAssembly.presetId] || conv?.orchestrator || null)
    : null;
  const isPresetTuned = savedAssembly.mode === 'preset' && (
    savedAssembly.disabledSpecialistIds.length > 0
    || savedAssembly.specialistIds.length > 0
    || Object.keys(savedAssembly.overrides || {}).length > 0
  );
  const intensityMeta = activePreset
    ? (ORCHESTRATOR_INTENSITY_META[activePreset.intensity || 'standard'] || ORCHESTRATOR_INTENSITY_META.standard)
    : null;
  const savedBrainShort = savedBrain.engine === 'codex'
    ? 'Codex'
    : savedBrain.engine === 'openai'
      ? (providers.find(p => p.id === savedBrain.providerId)?.name || 'API')
      : 'Gemini';

  const mcpPillSuffix = activeMcpCount > 0 ? ` · ${activeMcpCount} MCP` : '';
  const triggerLabel = savedAssembly.mode === 'preset'
    ? `${activePreset?.name || '编排器'} · ${activeSpecCount} 专精${isPresetTuned ? '*' : ''}${mcpPillSuffix}`
    : savedAssembly.mode === 'custom'
      ? `自装 · ${activeSpecCount} 专精${mcpPillSuffix}`
      : `${savedBrainShort} · 单模型${mcpPillSuffix}`;

  const triggerTitle = [
    `主脑：${formatHubTargetLabel({ engine: savedBrain.engine, providerId: savedBrain.providerId, model: savedBrain.model, providers })}`,
    `本地权限：${savedBrain.engine === 'openai' ? '只读工作区 + MCP' : '可读写工作区'}`,
    savedAssembly.mode === 'off'
      ? '装配模式：单模型直做（点击随时装配专精或外部 MCP）'
      : `装配模式：${savedAssembly.mode === 'preset' ? `预设「${activePreset?.name || ''}」` : '自由装配'}（${activeSpecCount} 个专精生效，点击随时调整）`,
    activeMcpCount > 0 ? `外部 MCP：已直挂 ${activeMcpCount} 个服务` : '外部 MCP：未挂载',
  ].join('\n');

  const extraAgentsForPreset = React.useMemo(() => {
    const inPreset = new Set(presetRoutes.map(r => r.targetAgentId));
    return allAgents.filter(a => !inPreset.has(a.id));
  }, [allAgents, presetRoutes]);

  const primaryActionLabel = saving
    ? '应用中…'
    : (savedAssembly.mode !== 'off' && draftAsm.mode === 'off')
      ? (brainChanged ? '卸载专精并换主脑' : '卸载专精恢复单模型')
      : brainChanged
        ? '切换主脑并应用装配'
        : '应用装配';

  return h('div', { className: 'wb-export-wrap wb-asm-wrap', ref: wrapRef },
    h('button', {
      type: 'button',
      className: `wb-status-pill wb-asm-trigger ${(savedAssembly.mode !== 'off' || activeMcpCount > 0) ? 'is-assembled' : 'is-solo'} ${activeMcpCount > 0 ? 'has-mcp' : ''} ${intensityMeta ? intensityMeta.cls : ''} ${open ? 'active' : ''}`,
      'data-hub-badge': '1',
      'data-switch-hub-btn': '1',
      'data-assembly-trigger': '1',
      'data-assembly-mode': savedAssembly.mode,
      'data-hub-orch-id': savedAssembly.presetId || '',
      title: triggerTitle,
      onClick: () => setOpen(v => !v),
    },
    h('span', { className: `wb-asm-dot ${savedBrain.engine === 'openai' ? 'readonly' : 'writable'}`, 'aria-hidden': true }),
    h('span', { className: 'wb-asm-trigger-text' }, triggerLabel),
    h('span', { className: 'wb-asm-caret', 'aria-hidden': true }, '▾')),
    open ? h('div', {
      className: 'wb-orch-switcher-pop wb-asm-popover',
      'data-hub-switcher': '1',
      'data-switch-hub-popover': '1',
      'data-assembly-popover': '1',
    },
    h('div', { className: 'wb-asm-head' },
      h('div', { className: 'wb-asm-head-l' },
        h('strong', null, '对话模型装配台'),
        h('span', { className: 'wb-asm-sub' }, '主脑、专精与外部 MCP 随时热插拔 · 不新建会话')),
      onOpenOrchestrator ? h('button', {
        type: 'button',
        className: 'wb-link-btn',
        onClick: () => { setOpen(false); onOpenOrchestrator(); },
      }, '编辑画布 →') : null),

    h('div', { className: 'wb-asm-body' },
      // Section 1: Primary Brain Slot
      h('section', { className: 'wb-asm-sec' },
        h('div', { className: 'wb-asm-sec-head' },
          h('span', { className: 'wb-asm-sec-title' }, '主脑模型'),
          h('span', {
            className: `wb-asm-cap-badge ${brainIsReadonlyApi ? 'readonly' : 'writable'}`,
            title: brainIsReadonlyApi
              ? 'API 模型默认只读工作区 + MCP 工具，暂不直接修改本地文件或执行命令'
              : '原生 CLI 引擎，支持本地文件读写与终端命令',
          }, brainIsReadonlyApi ? '只读工作区 + MCP' : '可读写工作区')),
        h('div', { className: 'wb-asm-brain-grid' },
          h('label', { className: 'wb-asm-field wb-asm-field-full' },
            h('span', null, '引擎 / 供应商'),
            h('select', {
              className: 'wb-select wb-asm-select',
              'data-assembly-engine': '1',
              value: selectedEngineKey,
              onChange: e => handleEngineChange(e.target.value),
            },
            engineChoices.map(c => h('option', { key: c.key, value: c.key }, c.label)))),
          h('label', { className: 'wb-asm-field' },
            h('span', null, '模型'),
            modelInfo.options.length
              ? h('select', {
                  className: 'wb-select wb-asm-select',
                  'data-assembly-model': '1',
                  value: draftBrain.model || modelInfo.defaultModel || '',
                  onChange: e => setDraftBrain(b => ({ ...b, model: e.target.value })),
                },
                !modelInfo.options.some(o => o.value === (draftBrain.model || modelInfo.defaultModel)) && (draftBrain.model || modelInfo.defaultModel)
                  ? h('option', { value: draftBrain.model || modelInfo.defaultModel }, draftBrain.model || modelInfo.defaultModel)
                  : null,
                modelInfo.options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label)))
              : h('input', {
                  type: 'text',
                  className: 'wb-input wb-asm-input',
                  'data-assembly-model': '1',
                  placeholder: modelInfo.defaultModel || '默认模型',
                  value: draftBrain.model,
                  onChange: e => setDraftBrain(b => ({ ...b, model: e.target.value })),
                })),
          h('label', { className: 'wb-asm-field' },
            h('span', null, '思考强度'),
            h('select', {
              className: 'wb-select wb-asm-select',
              'data-assembly-effort': '1',
              value: draftBrain.reasoningEffort || '',
              onChange: e => setDraftBrain(b => ({ ...b, reasoningEffort: e.target.value })),
            },
            h('option', { value: '' }, reasonInfo.defaultValue ? `默认 (${reasonInfo.defaultValue})` : '引擎默认'),
            reasonInfo.options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label))))),
        showReadonlyHint ? h('div', { className: 'wb-asm-warn' },
          '当前主脑为只读 API 模型且未挂载编码写盘专精，仅能分析代码与调用 MCP；如需修改本地文件，可切换 Gemini/Codex 主脑或挂载编码专精。') : null),

      // Section 2: Specialist Rack (3 modes)
      h('section', { className: 'wb-asm-sec' },
        h('div', { className: 'wb-asm-sec-head' },
          h('span', { className: 'wb-asm-sec-title' }, '专精装配'),
          h('span', { className: 'wb-asm-sec-meta' },
            draftAsm.mode === 'off'
              ? '未挂载专精'
              : `已选 ${previewActiveSpecialistIds.length} 个专精`)),
        h('div', { className: 'wb-asm-seg', role: 'tablist', 'aria-label': '专精装配模式' },
          [
            { id: 'off', label: '单模型' },
            { id: 'preset', label: '编排器预设' },
            { id: 'custom', label: '自由装配' },
          ].map(tab => h('button', {
            key: tab.id,
            type: 'button',
            role: 'tab',
            'aria-selected': draftAsm.mode === tab.id,
            'data-assembly-tab': tab.id,
            className: `wb-asm-seg-btn ${draftAsm.mode === tab.id ? 'active' : ''}`,
            onClick: () => handleModeSwitch(tab.id),
          }, tab.label))),

        draftAsm.mode === 'off'
          ? h('div', { className: 'wb-asm-solo-box' },
              h('div', { className: 'wb-asm-solo-title' }, '纯单模型直做模式'),
              h('p', { className: 'wb-asm-solo-desc' },
                '当前会话不会加载编排专精；历史已完成的专精结论仍保留在对话记录中。需要临时借用某个专精时，可直接在中枢输入框键入 ',
                h('code', { className: 'wb-inline-code' }, '#专精名'),
                ' 单轮调用。'))
          : null,

        draftAsm.mode === 'preset'
          ? h('div', { className: 'wb-asm-preset-pane' },
              allOrchs.length
                ? h('div', { className: 'wb-asm-preset-list' },
                    allOrchs.map(o => {
                      const om = ORCHESTRATOR_INTENSITY_META[o.intensity || 'standard'] || ORCHESTRATOR_INTENSITY_META.standard;
                      const rCnt = (o.routes || []).filter(r => r && r.enabled !== false && agentsMap[r.targetAgentId]).length;
                      const sel = draftAsm.presetId === o.id;
                      return h('button', {
                        key: o.id,
                        type: 'button',
                        className: `wb-orch-sw-item ${sel ? 'active' : ''}`,
                        'data-hub-switch-option': o.id,
                        onClick: () => setDraftAsm(old => ({
                          ...old,
                          presetId: o.id,
                          disabledSpecialistIds: [],
                        })),
                      },
                      h('span', { className: `orch-int-pill ${om.cls}` }, om.short),
                      h('span', { className: 'wb-orch-sw-name' }, o.name),
                      h('span', { className: 'wb-orch-sw-meta' }, `${o.policy?.allowWrite === false ? '只读' : '可写'} · ${rCnt}线`));
                    }))
                : h('div', { className: 'wb-asm-empty' }, '暂无全局编排器预设，可切至「自由装配」直接勾选专精。'),

              presetRoutes.length ? h('div', { className: 'wb-asm-subblock' },
                h('div', { className: 'wb-asm-subhead' },
                  h('span', null, '本会话路由开关与参数覆写'),
                  h('span', { className: 'wb-asm-subhint' }, '仅作用于本对话，不影响全局画布')),
                h('div', { className: 'wb-asm-spec-list' },
                  presetRoutes.map(r => {
                    const ag = agentsMap[r.targetAgentId];
                    if (!ag) return null;
                    const enabled = !(draftAsm.disabledSpecialistIds || []).includes(ag.id);
                    const eMeta = ENGINE_META[ag.engine] || ENGINE_META.openai;
                    const cMeta = CAPABILITY_META[ag.capability] || CAPABILITY_META.readonly;
                    const ov = draftAsm.overrides?.[ag.id] || null;
                    const ovOpen = expandedOvId === ag.id;
                    return h('div', { key: ag.id, className: `wb-asm-spec-item ${enabled ? '' : 'is-muted'}` },
                      h('div', { className: 'wb-asm-spec-row' },
                        h('label', { className: 'wb-asm-spec-check' },
                          h('input', {
                            type: 'checkbox',
                            checked: enabled,
                            onChange: () => togglePresetRoute(ag.id),
                          }),
                          h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
                          h('span', { className: 'wb-asm-spec-name', title: r.label || ag.name }, ag.name),
                          h('span', { className: `orch-cap-pill ${ag.capability}` }, cMeta.short)),
                        enabled ? h('button', {
                          type: 'button',
                          className: `wb-asm-ov-btn ${hasOverride(ov) ? 'has-ov' : ''} ${ovOpen ? 'active' : ''}`,
                          onClick: () => setExpandedOvId(ovOpen ? '' : ag.id),
                        }, hasOverride(ov) ? '已覆写' : '参数') : null),
                      enabled && ovOpen ? h(SpecialistOverrideEditor, {
                        agent: ag,
                        override: ov || {},
                        engines,
                        providers,
                        onChange: next => updateSpecialistOverride(ag.id, next),
                        onClear: () => updateSpecialistOverride(ag.id, null),
                      }) : null);
                  }))) : null,

              extraAgentsForPreset.length ? h('div', { className: 'wb-asm-subblock' },
                h('div', { className: 'wb-asm-subhead' },
                  h('span', null, '临时额外挂载专精')),
                h('div', { className: 'wb-asm-extra-chips' },
                  extraAgentsForPreset.map(ag => {
                    const added = (draftAsm.specialistIds || []).includes(ag.id);
                    return h('button', {
                      key: ag.id,
                      type: 'button',
                      className: `bd-chip-toggle ${added ? 'active' : ''}`,
                      onClick: () => toggleExtraSpecialist(ag.id),
                    }, `${added ? '✓ ' : '+ '}${ag.name}`);
                  }))) : null)
          : null,

        draftAsm.mode === 'custom'
          ? h('div', { className: 'wb-asm-custom-pane' },
              allAgents.length
                ? h('div', { className: 'wb-asm-spec-list' },
                    allAgents.map(ag => {
                      const checked = (draftAsm.specialistIds || []).includes(ag.id);
                      const eMeta = ENGINE_META[ag.engine] || ENGINE_META.openai;
                      const cMeta = CAPABILITY_META[ag.capability] || CAPABILITY_META.readonly;
                      const ov = draftAsm.overrides?.[ag.id] || null;
                      const ovOpen = expandedOvId === ag.id;
                      return h('div', { key: ag.id, className: `wb-asm-spec-item ${checked ? 'is-selected' : ''}` },
                        h('div', { className: 'wb-asm-spec-row' },
                          h('label', { className: 'wb-asm-spec-check' },
                            h('input', {
                              type: 'checkbox',
                              checked,
                              onChange: () => toggleExtraSpecialist(ag.id),
                            }),
                            h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
                            h('span', { className: 'wb-asm-spec-name', title: ag.role || ag.name }, ag.name),
                            h('span', { className: `orch-cap-pill ${ag.capability}` }, cMeta.short)),
                          checked ? h('button', {
                            type: 'button',
                            className: `wb-asm-ov-btn ${hasOverride(ov) ? 'has-ov' : ''} ${ovOpen ? 'active' : ''}`,
                            onClick: () => setExpandedOvId(ovOpen ? '' : ag.id),
                          }, hasOverride(ov) ? '已覆写' : '参数') : null),
                        checked && ovOpen ? h(SpecialistOverrideEditor, {
                          agent: ag,
                          override: ov || {},
                          engines,
                          providers,
                          onChange: next => updateSpecialistOverride(ag.id, next),
                          onClear: () => updateSpecialistOverride(ag.id, null),
                        }) : null);
                    }))
                : h('div', { className: 'wb-asm-empty' }, '暂无专精角色，请先前往「AI 编排器」创建专精。'),
              h('div', { className: 'wb-asm-policy-row' },
                h('div', { className: 'wb-asm-policy-group' },
                  h('span', { className: 'wb-asm-policy-lbl' }, '协作策略'),
                  ['hybrid', 'strict-delegate'].map(dm => h('button', {
                    key: dm,
                    type: 'button',
                    className: `bd-chip-toggle ${(draftAsm.policyOverride?.delegationMode || 'hybrid') === dm ? 'active' : ''}`,
                    onClick: () => setDraftAsm(old => ({
                      ...old,
                      policyOverride: { ...old.policyOverride, delegationMode: dm },
                    })),
                  }, dm === 'hybrid' ? '混合直做' : '严格委派'))),
                h('label', { className: 'wb-asm-policy-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: draftAsm.policyOverride?.allowWrite !== false,
                    onChange: e => setDraftAsm(old => ({
                      ...old,
                      policyOverride: { ...old.policyOverride, allowWrite: e.target.checked },
                    })),
                  }),
                  h('span', null, '允许编码专精写盘'))))
          : null,

        // Save current combination as reusable Orchestrator preset
        draftAsm.mode !== 'off' && previewActiveSpecialistIds.length > 0
          ? h('div', { className: 'wb-asm-save-preset' },
              !savePresetOpen
                ? h('button', {
                    type: 'button',
                    className: 'wb-link-btn',
                    'data-assembly-save-preset-toggle': '1',
                    onClick: () => {
                      setPresetName(activePreset ? `${activePreset.name} · 定制版` : `${savedBrainShort} 协作编排`);
                      setSavePresetOpen(true);
                    },
                  }, '+ 将当前装配另存为全局编排器画布')
                : h('div', { className: 'wb-asm-save-preset-form' },
                    h('input', {
                      type: 'text',
                      className: 'wb-input wb-asm-input',
                      'data-assembly-preset-name': '1',
                      placeholder: '新编排器名称（如：Codex 架构+审核）',
                      value: presetName,
                      onChange: e => setPresetName(e.target.value),
                      onKeyDown: e => { if (e.key === 'Enter') void handleSaveAsPreset(); },
                    }),
                    h('div', { className: 'wb-asm-save-preset-acts' },
                      h('button', {
                        type: 'button',
                        className: 'wb-btn wb-btn-subtle wb-btn-sm',
                        onClick: () => setSavePresetOpen(false),
                      }, '取消'),
                      h('button', {
                        type: 'button',
                        className: 'wb-btn wb-btn-primary wb-btn-sm',
                        'data-assembly-save-preset-submit': '1',
                        disabled: !presetName.trim() || savingPreset,
                        onClick: () => void handleSaveAsPreset(),
                      }, savingPreset ? '保存中…' : '保存为编排器'))))
          : null),

      // Section 3: Pluggable External MCP Rack (works in solo, preset, and custom modes)
      h('section', { className: 'wb-asm-sec', 'data-assembly-mcp-section': '1' },
        h('div', { className: 'wb-asm-sec-head' },
          h('span', { className: 'wb-asm-sec-title' }, '外部 MCP 工具'),
          h('div', { className: 'wb-asm-sec-head-r' },
            draftMcpIds.length > 0 ? h('button', {
              type: 'button',
              className: 'wb-link-btn',
              onClick: () => setDraftAsm(old => ({ ...old, mcpServerIds: [] })),
            }, '清空') : null,
            h('span', { className: 'wb-asm-sec-meta' },
              allMcps.length ? `已挂载 ${draftMcpIds.length} / ${allMcps.length}` : '暂无配置'))),
        allMcps.length
          ? h('div', { className: 'wb-asm-mcp-list' },
              allMcps.map(srv => {
                const checked = (draftAsm.mcpServerIds || []).includes(srv.id);
                const tp = String(srv.transport || 'stdio').toUpperCase();
                const tip = [
                  srv.name || srv.id,
                  srv.description || '',
                  srv.transport === 'stdio' ? `${srv.command || ''} ${(srv.args || []).join(' ')}`.trim() : (srv.url || ''),
                ].filter(Boolean).join('\n');
                return h('label', {
                  key: srv.id,
                  className: `wb-asm-mcp-chip ${checked ? 'active' : ''}`,
                  'data-assembly-mcp-item': srv.id,
                  title: tip,
                },
                h('input', {
                  type: 'checkbox',
                  checked,
                  onChange: () => toggleMcpServer(srv.id),
                }),
                h('span', { className: 'wb-asm-mcp-name' }, srv.name || srv.id),
                h('span', { className: `wb-asm-mcp-tp tp-${String(srv.transport || 'stdio').toLowerCase()}` }, tp));
              }))
          : h('div', { className: 'wb-asm-empty' },
              h('span', null, '尚未配置启用的外部 MCP 服务。'),
              onOpenOrchestrator ? h('button', {
                type: 'button',
                className: 'wb-link-btn',
                style: { marginLeft: 6 },
                onClick: () => { setOpen(false); onOpenOrchestrator(); },
              }, '去配置 →') : null),
        h('div', { className: 'wb-asm-mcp-hint' }, '单模型与编排器均可按需直挂；应用后 Gemini 自动热重载，Codex / API 下一轮直接携带。'),
        h('div', { className: 'wb-asm-subblock', style: { marginTop: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 } },
          h('span', { className: 'wb-asm-sec-meta', style: { fontWeight: 500 } }, '工作台管理 MCP（本会话覆写）'),
          h('select', {
            className: 'wb-input',
            style: { width: 'auto', minWidth: 148, padding: '4px 8px', fontSize: 12 },
            'data-assembly-wb-mcp-mode': '1',
            value: draftAsm.workbenchMcpMode || '',
            onChange: e => setDraftAsm(old => ({ ...old, workbenchMcpMode: e.target.value })),
          },
          h('option', { value: '' }, '跟随全局设置'),
          h('option', { value: 'auto' }, '自动整理（可撤销）'),
          h('option', { value: 'readonly' }, '仅只读查询'),
          h('option', { value: 'off' }, '本会话关闭'))))),

    // Sticky Footer
    h('div', { className: 'wb-asm-foot' },
      h('label', { className: 'wb-asm-foot-chk' },
        h('input', {
          type: 'checkbox',
          checked: autoContinue,
          onChange: e => setAutoContinue(e.target.checked),
        }),
        h('span', null, '应用后立即继续')),
      h('div', { className: 'wb-asm-foot-acts' },
        savedAssembly.mode !== 'off' && draftAsm.mode !== 'off'
          ? h('button', {
              type: 'button',
              className: 'wb-btn wb-btn-subtle wb-btn-sm',
              'data-assembly-quick-off': '1',
              disabled: saving,
              title: '立即卸载所有专精并恢复单模型直做',
              onClick: () => void applyAssembly({ forceOff: true }),
            }, '卸载专精')
          : null,
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          'data-assembly-apply': '1',
          disabled: saving || (draftAsm.mode === 'custom' && previewActiveSpecialistIds.length === 0 && !brainChanged && !mcpChanged),
          onClick: () => void applyAssembly(),
        }, primaryActionLabel)))) : null);
}
