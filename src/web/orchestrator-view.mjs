import * as React from 'react';
import { bridge } from './bridge.mjs';
import {
  ENGINE_META,
  CAPABILITY_META,
  PROVIDER_TEMPLATES,
  ORCHESTRATOR_INTENSITY_META,
  ORCHESTRATOR_TASK_META,
} from '../shared/orchestrator-shared.mjs';
import { OrchestratorCanvas } from './orchestrator-canvas.mjs';

const h = React.createElement;

function emptyOrchestrator(defaultProviderId = '') {
  return {
    id: '',
    name: '',
    description: '',
    taskType: 'feature',
    intensity: 'standard',
    isDefault: false,
    pinned: false,
    hubEngine: 'agy',
    hubProviderId: defaultProviderId ? '' : '',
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
    routes: [],
    layout: {
      hub: { x: 0, y: 0 },
      nodes: {},
      detachedAgentIds: [],
    },
  };
}

function emptyAgent(defaultProviderId = '') {
  return {
    id: '',
    name: '',
    description: '',
    engine: 'openai',
    providerId: defaultProviderId,
    model: '',
    reasoningEffort: '',
    capability: 'readonly',
    ruleIds: [],
    mcpServerIds: [],
    allowWorkspaceRead: true,
    useWorktree: false,
    outputSchemaMode: 'structured',
    timeoutSec: 240,
    systemPrompt: '',
    pinned: false,
  };
}

function formatHeadersText(headersObj) {
  if (!headersObj || typeof headersObj !== 'object') return '';
  return Object.entries(headersObj).map(([k, v]) => `${k}: ${v}`).join('\n');
}

function emptyProvider(tpl = null) {
  return {
    id: '',
    name: tpl?.name || '',
    apiFormat: tpl?.apiFormat || 'openai',
    baseUrl: tpl?.baseUrl || 'https://api.deepseek.com/v1',
    apiKey: '',
    apiKeyMasked: '',
    hasApiKey: false,
    defaultModel: tpl?.defaultModel || 'deepseek-chat',
    modelsText: (tpl?.models || ['deepseek-chat', 'deepseek-reasoner']).join(', '),
    customHeadersText: formatHeadersText(tpl?.customHeaders),
  };
}

function emptyMcp() {
  return {
    id: '',
    name: '',
    transport: 'stdio',
    command: '',
    argsText: '',
    cwd: '',
    url: '',
    envText: '',
    envKeys: [],
    envStatus: {},
    description: '',
    enabled: true,
    cachedTools: [],
  };
}

export function OrchestratorView({ stateData, onReloadAll }) {
  const [tab, setTab] = React.useState('orchestrators'); // orchestrators | agents | providers | mcp
  const [meta, setMeta] = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');

  // Orchestrators state
  const [selectedOrchId, setSelectedOrchId] = React.useState('');
  const [orchDraft, setOrchDraft] = React.useState(null);
  const [orchSavedSig, setOrchSavedSig] = React.useState('');

  // Agents state
  const [selectedAgentId, setSelectedAgentId] = React.useState('');
  const [agentDraft, setAgentDraft] = React.useState(null);
  const [agentTesting, setAgentTesting] = React.useState(false);
  const [agentTestResult, setAgentTestResult] = React.useState(null);

  // Providers state
  const [selectedProvId, setSelectedProvId] = React.useState('');
  const [provDraft, setProvDraft] = React.useState(null);

  // MCP state
  const [selectedMcpId, setSelectedMcpId] = React.useState('');
  const [mcpDraft, setMcpDraft] = React.useState(null);
  const [mcpImportOpen, setMcpImportOpen] = React.useState(false);
  const [mcpImportJson, setMcpImportJson] = React.useState('');

  const store = stateData?.store || {};
  const libraryRules = React.useMemo(() => (
    Object.values(store.rules || {}).filter(r => r && r.kind === 'rule')
  ), [store.rules]);

  const loadMeta = React.useCallback(async () => {
    try {
      const res = await bridge.get('/orchestrator/meta');
      setMeta(res);
      return res;
    } catch (err) {
      setError(err.message || '加载编排器配置失败');
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  React.useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => setNotice(''), 4500);
    return () => clearTimeout(t);
  }, [notice]);

  const orchestrators = meta?.orchestrators || [];
  const agents = meta?.agents || [];
  const providers = meta?.providers || [];
  const mcpServers = meta?.mcpServers || [];
  const engines = meta?.engines || stateData?.engines || [];

  const selectOrchRecord = React.useCallback(rec => {
    const cloned = structuredClone(rec);
    setSelectedOrchId(cloned.id || '__new__');
    setOrchDraft(cloned);
    setOrchSavedSig(JSON.stringify(cloned));
    setError('');
  }, []);

  const orchDirty = Boolean(orchDraft && JSON.stringify(orchDraft) !== orchSavedSig);

  React.useEffect(() => {
    if (tab === 'orchestrators' && !orchDraft && orchestrators.length && selectedOrchId !== '__new__') {
      selectOrchRecord(orchestrators[0]);
    }
  }, [tab, orchestrators, orchDraft, selectedOrchId, selectOrchRecord]);

  React.useEffect(() => {
    if (tab === 'agents' && !agentDraft && agents.length && selectedAgentId !== '__new__') {
      setSelectedAgentId(agents[0].id);
      setAgentDraft({ ...agents[0] });
    }
  }, [tab, agents, agentDraft, selectedAgentId]);

  React.useEffect(() => {
    if (tab === 'providers' && !provDraft && providers.length && selectedProvId !== '__new__') {
      const p = providers[0];
      setSelectedProvId(p.id);
      setProvDraft({ ...p, apiKey: '', modelsText: (p.models || []).join(', ') });
    }
  }, [tab, providers, provDraft, selectedProvId]);

  React.useEffect(() => {
    if (tab === 'mcp' && !mcpDraft && !mcpImportOpen && mcpServers.length && selectedMcpId !== '__new__') {
      const s = mcpServers[0];
      setSelectedMcpId(s.id);
      setMcpDraft({ ...s, argsText: (s.args || []).join('\n'), envText: '' });
    }
  }, [tab, mcpServers, mcpDraft, mcpImportOpen, selectedMcpId]);

  const refreshAll = async () => {
    const next = await loadMeta();
    onReloadAll?.();
    return next;
  };

  // --- Orchestrator actions ---
  const handleImportOrchPresets = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/orchestrator/presets', {});
      const next = await refreshAll();
      const cnt = res.added?.length || 0;
      const agentCnt = next?.agents?.length || 0;
      setNotice(cnt
        ? `已导入 ${cnt} 套编排器画布${agentCnt ? '并自动匹配连线现有专精' : '（提示：尚未导入专精角色，可先去「专精角色」一键导入）'}`
        : '推荐编排器方案均已存在');
      if (res.added?.[0]) selectOrchRecord(res.added[0]);
      else if (next?.orchestrators?.[0] && !orchDraft) selectOrchRecord(next.orchestrators[0]);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveOrch = async draftToSave => {
    const target = draftToSave || orchDraft;
    if (!target || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/orchestrator', target);
      await refreshAll();
      selectOrchRecord(res.orchestrator);
      setNotice(`已保存编排器「${res.orchestrator.name}」`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleCloneOrch = async target => {
    if (!target?.id || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/orchestrator/clone', { id: target.id });
      await refreshAll();
      selectOrchRecord(res.orchestrator);
      setNotice(`已克隆生成「${res.orchestrator.name}」`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteOrch = async target => {
    if (!target?.id || busy) return;
    setBusy(true);
    setError('');
    try {
      await bridge.post('/orchestrator/delete', { id: target.id });
      const next = await refreshAll();
      const remaining = next?.orchestrators || [];
      if (remaining[0]) selectOrchRecord(remaining[0]);
      else {
        setSelectedOrchId('');
        setOrchDraft(null);
        setOrchSavedSig('');
      }
      setNotice('已删除编排器');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // --- Agent actions ---
  const handleImportAgentPresets = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/agents/presets', {});
      const next = await refreshAll();
      const cnt = res.added?.length || 0;
      setNotice(cnt ? `已导入 ${cnt} 个推荐专精角色` : '推荐专精角色均已存在');
      if (res.added?.[0]) {
        setSelectedAgentId(res.added[0].id);
        setAgentDraft({ ...res.added[0] });
      } else if (next?.agents?.[0] && !agentDraft) {
        setSelectedAgentId(next.agents[0].id);
        setAgentDraft({ ...next.agents[0] });
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAgent = async () => {
    if (!agentDraft || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/agent', agentDraft);
      await refreshAll();
      setSelectedAgentId(res.agent.id);
      setAgentDraft({ ...res.agent });
      setNotice(`已保存专精角色「${res.agent.name}」`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAgent = async () => {
    if (!agentDraft?.id || busy) return;
    setBusy(true);
    setError('');
    try {
      await bridge.post('/agent/delete', { id: agentDraft.id });
      await refreshAll();
      setSelectedAgentId('');
      setAgentDraft(null);
      setAgentTestResult(null);
      setNotice('已删除专精角色');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleTestAgentModel = async () => {
    if (!agentDraft || agentTesting) return;
    setAgentTesting(true);
    setAgentTestResult(null);
    setError('');
    try {
      const res = await bridge.post('/agent/test', {
        id: agentDraft.id || undefined,
        engine: agentDraft.engine,
        providerId: agentDraft.providerId || '',
        model: agentDraft.model || '',
        reasoningEffort: agentDraft.reasoningEffort || '',
      });
      setAgentTestResult(res);
    } catch (err) {
      setAgentTestResult({ ok: false, error: err.message || '模型检测失败' });
    } finally {
      setAgentTesting(false);
    }
  };

  // --- Provider actions ---
  const handleSaveProvider = async () => {
    if (!provDraft || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/provider', {
        ...(provDraft.id ? { id: provDraft.id } : {}),
        name: provDraft.name,
        apiFormat: provDraft.apiFormat || 'openai',
        baseUrl: provDraft.baseUrl,
        apiKey: provDraft.apiKey,
        defaultModel: provDraft.defaultModel,
        models: provDraft.modelsText,
        customHeaders: provDraft.customHeadersText || '',
      });
      await refreshAll();
      const p = res.provider;
      setSelectedProvId(p.id);
      setProvDraft({
        ...p,
        apiFormat: p.apiFormat || 'openai',
        apiKey: '',
        modelsText: (p.models || []).join(', '),
        customHeadersText: formatHeadersText(p.customHeaders),
      });
      setNotice(`已保存模型供应商「${p.name}」（密钥已安全独立存储）`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleTestProvider = async () => {
    if (!provDraft || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/provider/test', {
        id: provDraft.id || undefined,
        apiFormat: provDraft.apiFormat || 'openai',
        baseUrl: provDraft.baseUrl,
        apiKey: provDraft.apiKey || undefined,
        defaultModel: provDraft.defaultModel,
        customHeaders: provDraft.customHeadersText || '',
      });
      if (res.models?.length) {
        const merged = [...new Set([...provDraft.modelsText.split(/[\r\n,，]+/).map(s => s.trim()).filter(Boolean), ...res.models])];
        setProvDraft(old => old ? { ...old, modelsText: merged.join(', '), defaultModel: old.defaultModel || res.models[0] } : old);
      }
      await refreshAll();
      setNotice(res.message || '连接测试成功');
    } catch (err) {
      setError(`连接测试失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProvider = async () => {
    if (!provDraft?.id || busy) return;
    setBusy(true);
    setError('');
    try {
      await bridge.post('/provider/delete', { id: provDraft.id });
      await refreshAll();
      setSelectedProvId('');
      setProvDraft(null);
      setNotice('已删除模型供应商及对应密钥');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // --- MCP actions ---
  const handleSaveMcp = async () => {
    if (!mcpDraft || busy) return;
    setBusy(true);
    setError('');
    try {
      const env = {};
      for (const line of String(mcpDraft.envText || '').split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx > 0) {
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k && v) env[k] = v;
        }
      }
      const res = await bridge.post('/mcp-server', {
        ...(mcpDraft.id ? { id: mcpDraft.id } : {}),
        name: mcpDraft.name,
        transport: mcpDraft.transport,
        command: mcpDraft.command,
        args: mcpDraft.argsText,
        cwd: mcpDraft.cwd || '',
        url: mcpDraft.url,
        env,
        description: mcpDraft.description,
        enabled: mcpDraft.enabled,
      });
      await refreshAll();
      const s = res.server;
      setSelectedMcpId(s.id);
      setMcpDraft({ ...s, argsText: (s.args || []).join('\n'), envText: '' });
      setNotice(`已保存外部 MCP「${s.name}」`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleTestMcp = async () => {
    if (!mcpDraft?.id || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/mcp-server/test', { id: mcpDraft.id });
      await refreshAll();
      setMcpDraft(old => old ? { ...old, cachedTools: res.tools || [] } : old);
      setNotice(`MCP 连接成功，发现 ${(res.tools || []).length} 个工具`);
    } catch (err) {
      setError(`MCP 测试失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleImportMcpJson = async () => {
    if (!mcpImportJson.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/mcp-servers/import', { json: mcpImportJson });
      await refreshAll();
      setMcpImportOpen(false);
      setMcpImportJson('');
      if (res.added?.[0]) {
        const s = res.added[0];
        setSelectedMcpId(s.id);
        setMcpDraft({ ...s, argsText: (s.args || []).join('\n'), envText: '' });
      }
      setNotice(`已从 JSON 导入 ${res.added?.length || 0} 个外部 MCP 服务`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleImportCodexMcp = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.post('/mcp-servers/import-codex', {});
      await refreshAll();
      setMcpImportOpen(false);
      const first = res.added?.[0] || res.updated?.[0];
      if (first) {
        setSelectedMcpId(first.id);
        setMcpDraft({ ...first, argsText: (first.args || []).join('\n'), envText: '' });
      }
      setNotice(`已从 Codex 配置导入 ${res.added?.length || 0} 个新增、${res.updated?.length || 0} 个更新（环境变量已安全存入 secrets.json）`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteMcp = async () => {
    if (!mcpDraft?.id || busy) return;
    setBusy(true);
    setError('');
    try {
      await bridge.post('/mcp-server/delete', { id: mcpDraft.id });
      await refreshAll();
      setSelectedMcpId('');
      setMcpDraft(null);
      setNotice('已删除外部 MCP 服务');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const agyEngine = engines.find(e => e.id === 'agy' || e.engine === 'agy');
  const codexEngine = engines.find(e => e.engine === 'codex');

  return h('div', { className: 'st-view orch-view', 'data-orchestrator-view': '1' },
    h('header', { className: 'st-topbar' },
      h('h1', { className: 'st-topbar-title' }, 'AI 编排器'),
      h('div', { className: 'wb-segmented' },
        [
          { id: 'orchestrators', label: `编排器 ${orchestrators.length}` },
          { id: 'agents', label: `专精角色 ${agents.length}` },
          { id: 'providers', label: `模型供应商 ${providers.length}` },
          { id: 'mcp', label: `外部 MCP ${mcpServers.length}` },
        ].map(t => h('button', {
          key: t.id,
          type: 'button',
          className: `wb-seg-btn ${tab === t.id ? 'active' : ''}`,
          'data-orch-tab': t.id,
          onClick: () => { setTab(t.id); setError(''); },
        }, t.label))),
      h('span', { className: 'orch-tier-badge', title: '2 层星型画布编排（中枢 → 专精），支持多套强度方案、连线规则编译与全局写锁保护' }, '图形化编排 · 2层写锁'),
      h('div', { className: 'st-spacer' }),
      tab === 'orchestrators' ? h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-subtle wb-btn-sm',
          'data-orch-import-presets': '1',
          disabled: busy,
          onClick: () => void handleImportOrchPresets(),
        }, '导入 4 套预设画布'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          'data-orch-new-orchestrator': '1',
          onClick: () => {
            const fresh = emptyOrchestrator(providers[0]?.id || '');
            fresh.name = `新编排器 ${orchestrators.length + 1}`;
            setSelectedOrchId('__new__');
            setOrchDraft(fresh);
            setOrchSavedSig('');
            setError('');
          },
        }, '+ 新建编排器')) : null,
      tab === 'agents' ? h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-subtle wb-btn-sm',
          'data-orch-import-agents': '1',
          disabled: busy,
          onClick: () => void handleImportAgentPresets(),
        }, '导入推荐专精'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          'data-orch-new-agent': '1',
          onClick: () => { setSelectedAgentId('__new__'); setAgentDraft(emptyAgent(providers[0]?.id || '')); setAgentTestResult(null); setError(''); },
        }, '+ 新建专精角色')) : null,
      tab === 'providers' ? h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-primary wb-btn-sm',
        'data-orch-new-provider': '1',
        onClick: () => { setSelectedProvId('__new__'); setProvDraft(emptyProvider(PROVIDER_TEMPLATES[0])); setError(''); },
      }, '+ 添加供应商') : null,
      tab === 'mcp' ? h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-subtle wb-btn-sm',
          'data-orch-import-codex-mcp': '1',
          disabled: busy,
          onClick: () => void handleImportCodexMcp(),
        }, '从 Codex 导入'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-subtle wb-btn-sm',
          'data-orch-import-mcp': '1',
          onClick: () => { setMcpImportOpen(v => !v); setError(''); },
        }, mcpImportOpen ? '返回编辑' : '导入 MCP JSON'),
        h('button', {
          type: 'button',
          className: 'wb-btn wb-btn-primary wb-btn-sm',
          'data-orch-new-mcp': '1',
          onClick: () => { setMcpImportOpen(false); setSelectedMcpId('__new__'); setMcpDraft(emptyMcp()); setError(''); },
        }, '+ 添加外部 MCP')) : null),
    error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error, h('button', { className: 'wb-btn wb-btn-sm', onClick: () => setError('') }, '关闭')) : null,
    notice ? h('div', { className: 'wb-banner rl-banner-ok', role: 'status', 'data-orch-notice': '1' }, notice, h('button', { className: 'wb-btn wb-btn-sm', onClick: () => setNotice('') }, '关闭')) : null,
    loading && !meta
      ? h('div', { className: 'wb-chat-empty' }, '正在加载编排器配置…')
      : tab === 'orchestrators'
        ? h('div', { className: 'orch-split', 'data-orch-orchestrators': '1' },
            h('aside', { className: 'orch-list-col' },
              h('div', { className: 'rl-card-list' },
                !orchestrators.length && !orchDraft
                  ? h('div', { className: 'rl-empty' },
                      h('p', null, '可创建多个适用于不同任务与强度的图形化编排器：把中枢模型放在画布中间，连接专精并在连线上设置调用规则。'),
                      h('div', { className: 'rl-empty-actions' },
                        h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', onClick: () => void handleImportOrchPresets() }, '一键导入 4 套预设'),
                        h('button', {
                          type: 'button',
                          className: 'wb-btn wb-btn-sm',
                          onClick: () => {
                            const fresh = emptyOrchestrator(providers[0]?.id || '');
                            fresh.name = '我的第一个编排器';
                            setSelectedOrchId('__new__');
                            setOrchDraft(fresh);
                            setOrchSavedSig('');
                          },
                        }, '手动新建画布')))
                  : orchestrators.map(o => {
                      const iMeta = ORCHESTRATOR_INTENSITY_META[o.intensity || 'standard'] || ORCHESTRATOR_INTENSITY_META.standard;
                      const tMeta = ORCHESTRATOR_TASK_META[o.taskType || 'general'] || ORCHESTRATOR_TASK_META.general;
                      const activeRoutes = (o.routes || []).filter(r => r && r.enabled !== false).length;
                      const allowWrite = o.policy?.allowWrite !== false;
                      return h('button', {
                        key: o.id,
                        type: 'button',
                        className: `rl-card ${selectedOrchId === o.id ? 'active' : ''}`,
                        'data-orchestrator-card': o.id,
                        onClick: () => selectOrchRecord(o),
                      },
                      h('div', { className: 'rl-card-top' },
                        h('span', { className: `orch-int-pill ${iMeta.cls}` }, iMeta.short),
                        h('span', { className: `orch-cap-pill ${allowWrite ? 'write' : 'readonly'}` }, allowWrite ? '可写' : '只读'),
                        h('span', { className: 'rl-applied-cnt' }, `${activeRoutes} 路由`)),
                      h('div', { className: 'rl-card-title' }, `${o.pinned ? '★ ' : ''}${o.name}${o.isDefault ? ' · 默认' : ''}`),
                      h('div', { className: 'rl-card-desc' }, o.description || `${tMeta.label} · ${o.hubEngine === 'codex' ? 'Codex' : (o.hubEngine === 'openai' ? 'API' : 'Gemini')} 中枢`),
                      h('div', { className: 'rl-card-tags' },
                        h('span', { className: 'wb-chip' }, tMeta.short),
                        o.hubModel ? h('span', { className: 'wb-chip' }, o.hubModel) : null));
                    }))),
            h('section', { className: 'orch-canvas-host' },
              !orchDraft
                ? h('div', { className: 'rl-editor-empty' },
                    h('h2', null, '用画布编排多个适用不同任务与强度的 AI 团队'),
                    h('p', null, '例如：建立「轻量速修」「标准研发」「深度攻坚」「只读巡检」四套画布，为每条连线设定何时调用、何时禁止、优先级与思考强度覆写。'),
                    h('div', { className: 'rl-empty-actions' },
                      h('button', { type: 'button', className: 'wb-btn wb-btn-primary', onClick: () => void handleImportOrchPresets() }, '导入 4 套预设画布'),
                      h('button', {
                        type: 'button',
                        className: 'wb-btn',
                        onClick: () => {
                          const fresh = emptyOrchestrator(providers[0]?.id || '');
                          fresh.name = '我的第一个编排器';
                          setSelectedOrchId('__new__');
                          setOrchDraft(fresh);
                          setOrchSavedSig('');
                        },
                      }, '+ 新建空白编排器')))
                : h(OrchestratorCanvas, {
                    draft: orchDraft,
                    setDraft: setOrchDraft,
                    agents,
                    providers,
                    mcpServers,
                    engines,
                    busy,
                    dirty: orchDirty,
                    onSave: handleSaveOrch,
                    onClone: handleCloneOrch,
                    onDelete: handleDeleteOrch,
                    onRefreshMeta: refreshAll,
                    onJumpToAgent: aid => {
                      const found = agents.find(a => a.id === aid);
                      if (found) {
                        setSelectedAgentId(found.id);
                        setAgentDraft({ ...found });
                        setAgentTestResult(null);
                      }
                      setTab('agents');
                    },
                  })))
      : tab === 'agents'
        ? h('div', { className: 'rl-split', 'data-orch-agents': '1' },
            h('aside', { className: 'rl-list-col' },
              h('div', { className: 'rl-card-list' },
                !agents.length
                  ? h('div', { className: 'rl-empty' },
                      h('p', null, '还没有配置任何专精角色。导入预设或新建角色后，中枢模型即可通过 delegate_task 按边界调度它们。'),
                      h('div', { className: 'rl-empty-actions' },
                        h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', onClick: () => void handleImportAgentPresets() }, '一键导入 4 个推荐专精'),
                        h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => { setSelectedAgentId('__new__'); setAgentDraft(emptyAgent(providers[0]?.id || '')); } }, '手动新建')))
                  : agents.map(a => {
                      const eMeta = ENGINE_META[a.engine] || ENGINE_META.openai;
                      const cMeta = CAPABILITY_META[a.capability] || CAPABILITY_META.readonly;
                      return h('button', {
                        key: a.id,
                        type: 'button',
                        className: `rl-card ${selectedAgentId === a.id ? 'active' : ''}`,
                        'data-agent-card': a.id,
                        onClick: () => { setSelectedAgentId(a.id); setAgentDraft({ ...a }); setAgentTestResult(null); setError(''); },
                      },
                      h('div', { className: 'rl-card-top' },
                        h('span', { className: `orch-eng-pill ${eMeta.badgeCls}` }, eMeta.short),
                        h('span', { className: `orch-cap-pill ${a.capability}` }, cMeta.short),
                        (a.mcpServerIds?.length || 0) > 0 ? h('span', { className: 'rl-applied-cnt' }, `${a.mcpServerIds.length} MCP`) : null),
                      h('div', { className: 'rl-card-title' }, a.pinned ? `★ ${a.name}` : a.name),
                      h('div', { className: 'rl-card-desc' }, a.description || a.systemPrompt.replace(/\s+/g, ' ').slice(0, 72)),
                      h('div', { className: 'rl-card-tags' },
                        a.model ? h('span', { className: 'wb-chip' }, a.model) : null,
                        a.reasoningEffort ? h('span', { className: 'wb-chip' }, `思考: ${a.reasoningEffort}`) : null,
                        (a.ruleIds?.length || 0) > 0 ? h('span', { className: 'wb-chip' }, `${a.ruleIds.length} 条绑定规则`) : null));
                    }))),
            h('section', { className: 'rl-editor-col' },
              !agentDraft
                ? h('div', { className: 'rl-editor-empty' },
                    h('h2', null, '为每个专精模型设定规则与边界'),
                    h('p', null, '配置好专精角色的底层模型、权限级别（只读 / 编码）、专属规则与外部 MCP 白名单后，中枢模型在派单时只需给出任务目标，无需重复编写角色提示词。'),
                    h('div', { className: 'rl-empty-actions' },
                      h('button', { type: 'button', className: 'wb-btn wb-btn-primary', onClick: () => void handleImportAgentPresets() }, '导入 4 个推荐专精'),
                      h('button', { type: 'button', className: 'wb-btn', onClick: () => { setSelectedAgentId('__new__'); setAgentDraft(emptyAgent(providers[0]?.id || '')); } }, '+ 手动新建专精')))
                : h('div', { className: 'rl-editor-inner', 'data-agent-editor': '1' },
                    h('div', { className: 'rl-editor-head' },
                      h('input', {
                        type: 'text',
                        className: 'rl-title-input',
                        'data-agent-name': '1',
                        'aria-label': '专精角色名称',
                        placeholder: '专精角色名称（如：MCP 资料调研专精）',
                        value: agentDraft.name,
                        onChange: e => setAgentDraft(old => ({ ...old, name: e.target.value })),
                      }),
                      h('div', { className: 'rl-editor-head-actions' },
                        h('button', {
                          type: 'button',
                          className: `wb-ghost-btn ${agentDraft.pinned ? 'active' : ''}`,
                          onClick: () => setAgentDraft(old => ({ ...old, pinned: !old.pinned })),
                        }, agentDraft.pinned ? '★ 已置顶' : '☆ 置顶'),
                        agentDraft.id ? h('button', { type: 'button', className: 'wb-ghost-btn rl-danger-btn', disabled: busy, onClick: () => void handleDeleteAgent() }, '删除') : null,
                        h('button', {
                          type: 'button',
                          className: 'wb-btn wb-btn-subtle wb-btn-sm',
                          'data-agent-test': '1',
                          disabled: busy || agentTesting,
                          title: '发起一次轻量真实探测，验证当前选择的引擎与模型名称是否可用',
                          onClick: () => void handleTestAgentModel(),
                        }, agentTesting ? '检测中…' : '检测模型'),
                        h('button', {
                          type: 'button',
                          className: 'wb-btn wb-btn-primary wb-btn-sm',
                          'data-agent-save': '1',
                          disabled: busy || !agentDraft.name.trim(),
                          onClick: () => void handleSaveAgent(),
                        }, busy ? '保存中…' : '保存专精角色'))),
                    h('div', { className: 'rl-config-bar' },
                      h('div', { className: 'wb-segmented' },
                        ['openai', 'codex', 'agy'].map(eng => h('button', {
                          key: eng,
                          type: 'button',
                          className: `wb-seg-btn ${agentDraft.engine === eng ? 'active' : ''}`,
                          'data-agent-engine': eng,
                          onClick: () => {
                            setAgentDraft(old => ({
                              ...old,
                              engine: eng,
                              providerId: eng === 'openai' ? (old.providerId || providers[0]?.id || '') : '',
                              capability: eng === 'openai' ? 'readonly' : old.capability,
                            }));
                            setAgentTestResult(null);
                          },
                        }, ENGINE_META[eng].label))),
                      h('div', { className: 'wb-segmented' },
                        ['readonly', 'write'].map(cap => h('button', {
                          key: cap,
                          type: 'button',
                          className: `wb-seg-btn ${agentDraft.capability === cap ? 'active' : ''}`,
                          disabled: cap === 'write' && agentDraft.engine === 'openai',
                          title: cap === 'write' && agentDraft.engine === 'openai'
                            ? 'OpenAI 兼容 API 专精出于安全设计仅运行在只读 + MCP 白名单边界；编码执行请选用 Codex 或 Antigravity'
                            : CAPABILITY_META[cap].desc,
                          onClick: () => setAgentDraft(old => ({ ...old, capability: cap })),
                        }, CAPABILITY_META[cap].label)))),
                    h('div', { className: 'rl-meta-row' },
                      agentDraft.engine === 'openai'
                        ? h('label', { className: 'rl-inline-field' },
                            h('span', null, '模型供应商（DeepSeek / Ollama / API）'),
                            providers.length
                              ? h('select', {
                                  className: 'wb-input',
                                  'aria-label': '选择模型供应商',
                                  value: agentDraft.providerId || '',
                                  onChange: e => {
                                    const pid = e.target.value;
                                    const prov = providers.find(p => p.id === pid) || providers[0];
                                    const provModels = prov?.models || [];
                                    setAgentDraft(old => ({
                                      ...old,
                                      providerId: pid,
                                      model: provModels.includes(old.model) ? old.model : (prov?.defaultModel || provModels[0] || ''),
                                    }));
                                    setAgentTestResult(null);
                                  },
                                },
                                h('option', { value: '' }, '默认首个供应商'),
                                providers.map(p => h('option', { key: p.id, value: p.id }, `${p.name} (${p.defaultModel || p.baseUrl})`)))
                              : h('button', { type: 'button', className: 'wb-btn wb-btn-subtle wb-btn-sm', onClick: () => setTab('providers') }, '尚未配置供应商，前往添加 →'))
                        : null,
                      h('label', { className: 'rl-inline-field' },
                        h('span', null, '模型名称（可选，留空用默认）'),
                        (() => {
                          const rawList = agentDraft.engine === 'openai'
                            ? (() => {
                                const prov = providers.find(p => p.id === (agentDraft.providerId || providers[0]?.id));
                                const arr = [...(prov?.models || [])];
                                if (prov?.defaultModel && !arr.includes(prov.defaultModel)) arr.unshift(prov.defaultModel);
                                return arr.map(m => ({ id: m, name: m }));
                              })()
                            : agentDraft.engine === 'codex'
                              ? (codexEngine?.models || []).map(m => (typeof m === 'string' ? { id: m, name: m } : { id: m.id || m.slug, name: m.name || m.id }))
                              : (() => {
                                  const cfgOpt = (agyEngine?.configOptions || []).find(o => o?.id === 'model' && Array.isArray(o.options));
                                  if (cfgOpt?.options?.length) return cfgOpt.options.map(c => ({ id: c.value, name: c.name || c.value }));
                                  return (agyEngine?.models || []).map(m => ({ id: m.modelId || m.id || m.value, name: m.name || m.modelId || m.id }));
                                })();
                          const seen = new Set();
                          const modelOpts = rawList.filter(m => m.id && !seen.has(m.id) && (seen.add(m.id), true));
                          const curVal = String(agentDraft.model || '').trim();
                          const hasCur = !curVal || seen.has(curVal);
                          const defaultLabel = agentDraft.engine === 'openai'
                            ? (() => {
                                const prov = providers.find(p => p.id === (agentDraft.providerId || providers[0]?.id));
                                return prov?.defaultModel ? `默认（${prov.defaultModel}）` : '默认（使用供应商默认模型）';
                              })()
                            : agentDraft.engine === 'codex'
                              ? (codexEngine?.defaultModel ? `默认（${codexEngine.defaultModel}）` : '默认（使用 Codex 默认模型）')
                              : '默认（使用 Antigravity 默认模型）';
                          return h('select', {
                            className: 'wb-input',
                            'aria-label': '选择模型名称',
                            'data-agent-model-input': '1',
                            value: curVal,
                            onChange: e => { setAgentDraft(old => ({ ...old, model: e.target.value })); setAgentTestResult(null); },
                          },
                          h('option', { value: '' }, defaultLabel),
                          !hasCur ? h('option', { value: curVal }, `${curVal}（当前值 · 不在当前供应商列表）`) : null,
                          modelOpts.map(m => h('option', { key: m.id, value: m.id }, m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id)));
                        })()),
                      h('label', { className: 'rl-inline-field', style: { maxWidth: 160 } },
                        h('span', null, '思考强度'),
                        (() => {
                          const EFFORT_LABELS = {
                            minimal: 'Minimal（极简）',
                            low: 'Low（轻量）',
                            medium: 'Medium（均衡）',
                            high: 'High（深度）',
                            xhigh: 'XHigh（超深）',
                            max: 'Max（极限）',
                            ultra: 'Ultra（极致）',
                            persistent: 'Persistent（持久）',
                          };
                          let levels = ['low', 'medium', 'high'];
                          if (agentDraft.engine === 'codex') {
                            const selectedSlug = (agentDraft.model || codexEngine?.defaultModel || '').trim();
                            const matched = (codexEngine?.models || []).find(m => m && (m.id === selectedSlug || m.slug === selectedSlug));
                            levels = matched?.reasoningLevels?.length
                              ? matched.reasoningLevels
                              : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
                          } else if (agentDraft.engine === 'agy') {
                            const thoughtOpt = (agyEngine?.configOptions || []).find(o => /thought|thinking|reason|effort/i.test(String(o?.id || '')) && Array.isArray(o.options));
                            levels = thoughtOpt?.options?.length
                              ? thoughtOpt.options.map(c => c.value).filter(Boolean)
                              : ['low', 'medium', 'high', 'xhigh'];
                          }
                          return h('select', {
                            className: 'wb-input',
                            'aria-label': '选择思考强度',
                            'data-agent-reasoning': '1',
                            value: agentDraft.reasoningEffort || '',
                            onChange: e => { setAgentDraft(old => ({ ...old, reasoningEffort: e.target.value })); setAgentTestResult(null); },
                          },
                          h('option', { value: '' },
                            agentDraft.engine === 'codex' && codexEngine?.defaultReasoningEffort
                              ? `默认 (${codexEngine.defaultReasoningEffort})`
                              : '默认（不覆盖）'),
                          levels.map(lv => h('option', { key: lv, value: lv }, EFFORT_LABELS[lv] || lv)));
                        })()),
                      h('label', { className: 'rl-inline-field', style: { maxWidth: 165 } },
                        h('span', null, '会话复用策略'),
                        h('select', {
                          className: 'wb-input',
                          'aria-label': '选择专精会话复用策略',
                          'data-agent-session-mode': '1',
                          value: agentDraft.sessionMode || 'reuse',
                          onChange: e => setAgentDraft(old => ({ ...old, sessionMode: e.target.value })),
                        },
                        h('option', { value: 'reuse' }, '同中枢复用（推荐）'),
                        h('option', { value: 'ephemeral' }, '每次新建隔离'))),
                      h('label', { className: 'rl-inline-field', style: { maxWidth: 110 } },
                        h('span', null, '超时（秒）'),
                        h('input', {
                          type: 'number',
                          className: 'wb-input',
                          min: 20,
                          max: 900,
                          value: agentDraft.timeoutSec || 240,
                          onChange: e => setAgentDraft(old => ({ ...old, timeoutSec: Number(e.target.value) || 240 })),
                        }))),
                    (() => {
                      const quickModels = agentDraft.engine === 'codex'
                        ? (codexEngine?.models || []).map(m => (typeof m === 'string' ? { id: m, name: m } : { id: m.id || m.slug, name: m.name || m.id }))
                        : agentDraft.engine === 'openai'
                          ? (providers.find(p => p.id === (agentDraft.providerId || providers[0]?.id))?.models || []).map(m => ({ id: m, name: m }))
                          : (agyEngine?.models || []).map(m => ({ id: m.modelId || m.id || m.value, name: m.name || m.modelId || m.id }));
                      const validQuick = quickModels.filter(m => m.id).slice(0, 10);
                      if (!validQuick.length) return null;
                      return h('div', { className: 'orch-quick-models', 'data-agent-quick-models': '1' },
                        h('span', { className: 'orch-test-models-lbl' }, '可用模型快选：'),
                        validQuick.map(m => h('button', {
                          key: m.id,
                          type: 'button',
                          className: `rl-tag-chip ${agentDraft.model === m.id ? 'active' : ''}`,
                          title: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
                          onClick: () => { setAgentDraft(old => ({ ...old, model: m.id })); setAgentTestResult(null); },
                        }, m.id)));
                    })(),
                    agentTestResult ? h('div', {
                      className: `orch-test-card ${agentTestResult.ok ? 'ok' : 'bad'}`,
                      'data-agent-test-result': agentTestResult.ok ? 'ok' : 'error',
                      role: 'status',
                    },
                    h('div', { className: 'orch-test-head' },
                      h('span', { className: 'orch-test-msg' },
                        agentTestResult.ok
                          ? `✓ ${agentTestResult.message || '模型可用'}`
                          : `✕ ${agentTestResult.error || '检测失败'}`),
                      h('button', {
                        type: 'button',
                        className: 'wb-icon-btn',
                        'aria-label': '关闭检测结果',
                        onClick: () => setAgentTestResult(null),
                      }, '×')),
                    agentTestResult.availableModels?.length ? h('div', { className: 'orch-test-models' },
                      h('span', { className: 'orch-test-models-lbl' }, '可选模型（点击填入）：'),
                      agentTestResult.availableModels.slice(0, 12).map(m => h('button', {
                        key: m,
                        type: 'button',
                        className: `rl-tag-chip ${agentDraft.model === m ? 'active' : ''}`,
                        onClick: () => setAgentDraft(old => ({ ...old, model: m })),
                      }, m))) : null) : null,
                    h('div', { className: 'rl-meta-row' },
                      h('label', { className: 'rl-inline-field rl-field-grow' },
                        h('span', null, '职责简介（中枢据此决定何时委派给它）'),
                        h('input', {
                          type: 'text',
                          className: 'wb-input',
                          placeholder: '一句话说明这个专精角色最擅长什么、边界在哪里…',
                          value: agentDraft.description || '',
                          onChange: e => setAgentDraft(old => ({ ...old, description: e.target.value })),
                        }))),
                    h('div', { className: 'rl-body-wrap' },
                      h('div', { className: 'rl-body-head' },
                        h('span', null, '专精边界与输出契约（中枢委派时自动注入，无需中枢重复提示）'),
                        h('label', { className: 'rl-global-check', style: { padding: 0 } },
                          h('input', {
                            type: 'checkbox',
                            checked: agentDraft.allowWorkspaceRead !== false,
                            onChange: e => setAgentDraft(old => ({ ...old, allowWorkspaceRead: e.target.checked })),
                          }),
                          h('span', null, '允许只读检索工作区代码'))),
                      agentDraft.capability === 'write' ? h('label', { className: 'rl-global-check', style: { padding: '0 0 6px 0' } },
                        h('input', {
                          type: 'checkbox',
                          'data-agent-worktree-toggle': '1',
                          checked: Boolean(agentDraft.useWorktree),
                          onChange: e => setAgentDraft(old => ({ ...old, useWorktree: e.target.checked })),
                        }),
                        h('span', null, 'Git Worktree 并行隔离写（独立分支目录，支持同仓真并行，完成后一键合入）')) : null,
                      h('textarea', {
                        className: 'rl-body-textarea',
                        rows: 7,
                        'aria-label': '专精角色边界提示词',
                        placeholder: '写下该专精模型的严格职责、禁止事项与汇报结构…',
                        value: agentDraft.systemPrompt || '',
                        onChange: e => setAgentDraft(old => ({ ...old, systemPrompt: e.target.value })),
                      })),
                    h('div', { className: 'orch-bind-grid' },
                      h('section', { className: 'rl-projects-card' },
                        h('div', { className: 'rl-projects-head' },
                          h('div', null,
                            h('strong', null, '外部 MCP 工具白名单'),
                            h('span', { className: 'rl-projects-sub' }, '物理硬隔离：仅勾选的 MCP 工具会暴露给该专精模型'))),
                        !mcpServers.length
                          ? h('div', { className: 'rl-projects-empty' }, '尚未登记外部 MCP。', h('button', { type: 'button', className: 'wb-link-btn', style: { marginLeft: 6 }, onClick: () => setTab('mcp') }, '去配置 MCP →'))
                          : h('div', { className: 'orch-check-list' },
                              mcpServers.map(srv => {
                                const checked = (agentDraft.mcpServerIds || []).includes(srv.id);
                                return h('label', { key: srv.id, className: `orch-check-row ${checked ? 'on' : ''}` },
                                  h('input', {
                                    type: 'checkbox',
                                    'data-agent-mcp-toggle': srv.id,
                                    checked,
                                    onChange: () => setAgentDraft(old => {
                                      const cur = old.mcpServerIds || [];
                                      return { ...old, mcpServerIds: cur.includes(srv.id) ? cur.filter(x => x !== srv.id) : [...cur, srv.id] };
                                    }),
                                  }),
                                  h('span', { className: 'orch-check-name' }, srv.name),
                                  h('span', { className: 'rl-proj-cnt' }, `${srv.cachedTools?.length || 0} 工具`));
                              }))),
                      h('section', { className: 'rl-projects-card' },
                        h('div', { className: 'rl-projects-head' },
                          h('div', null,
                            h('strong', null, '绑定规则库规则'),
                            h('span', { className: 'rl-projects-sub' }, '直接复用「规则与提示词库」中的编码与安全规范'))),
                        !libraryRules.length
                          ? h('div', { className: 'rl-projects-empty' }, '规则库暂无规则条目，可在左侧「规则与提示词」中创建。')
                          : h('div', { className: 'orch-check-list' },
                              libraryRules.map(r => {
                                const checked = (agentDraft.ruleIds || []).includes(r.id);
                                return h('label', { key: r.id, className: `orch-check-row ${checked ? 'on' : ''}` },
                                  h('input', {
                                    type: 'checkbox',
                                    checked,
                                    onChange: () => setAgentDraft(old => {
                                      const cur = old.ruleIds || [];
                                      return { ...old, ruleIds: cur.includes(r.id) ? cur.filter(x => x !== r.id) : [...cur, r.id] };
                                    }),
                                  }),
                                  h('span', { className: 'orch-check-name' }, r.title));
                              })))))))
        : tab === 'providers'
          ? h('div', { className: 'orch-prov-wrap', 'data-orch-providers': '1' },
              h('div', { className: 'orch-cli-strip' },
                h('div', { className: 'orch-cli-card' },
                  h('div', { className: 'orch-cli-top' },
                    h('span', { className: `wb-engine-dot ${agyEngine?.connected ? 'ok' : 'down'}` }),
                    h('strong', null, 'Antigravity CLI (Gemini)'),
                    h('span', { className: 'rl-proj-cnt' }, agyEngine?.version || (agyEngine?.connected ? '已连接' : '未连接'))),
                  h('span', { className: 'orch-cli-desc' }, '原生 ACP 引擎：可担任中枢大脑或长上下文架构专精')),
                h('div', { className: 'orch-cli-card' },
                  h('div', { className: 'orch-cli-top' },
                    h('span', { className: `wb-engine-dot ${codexEngine?.available ? 'ok' : 'down'}` }),
                    h('strong', null, 'Codex CLI (OpenAI)'),
                    h('span', { className: 'rl-proj-cnt' }, codexEngine?.version ? `v${codexEngine.version}` : '未检测到')),
                  h('span', { className: 'orch-cli-desc' }, codexEngine?.available
                    ? `已就绪（${codexEngine.executable}）：支持只读/写盘硬沙箱与结构化交付`
                    : '未在 PATH 找到 codex.exe；安装后可作为重型编码与审查专精'))),
              h('div', { className: 'rl-split' },
                h('aside', { className: 'rl-list-col' },
                  h('div', { className: 'rl-tag-bar' },
                    PROVIDER_TEMPLATES.map(tpl => h('button', {
                      key: tpl.key,
                      type: 'button',
                      className: 'rl-tag-chip',
                      'data-prov-tpl': tpl.key,
                      onClick: () => { setSelectedProvId('__new__'); setProvDraft(emptyProvider(tpl)); setError(''); },
                    }, `+ ${tpl.name}`))),
                  h('div', { className: 'rl-card-list' },
                    !providers.length
                      ? h('div', { className: 'rl-empty' }, h('p', null, '点击上方快捷模板（如「+ DeepSeek 官方」或「+ 本地 Ollama」）添加 OpenAI 兼容模型供应商。'))
                      : providers.map(p => h('button', {
                          key: p.id,
                          type: 'button',
                          className: `rl-card ${selectedProvId === p.id ? 'active' : ''}`,
                          'data-provider-card': p.id,
                          onClick: () => {
                            setSelectedProvId(p.id);
                            setProvDraft({
                              ...p,
                              apiFormat: p.apiFormat || 'openai',
                              apiKey: '',
                              modelsText: (p.models || []).join(', '),
                              customHeadersText: formatHeadersText(p.customHeaders),
                            });
                            setError('');
                          },
                        },
                        h('div', { className: 'rl-card-top' },
                          h('span', { className: 'orch-eng-pill eng-openai' }, p.apiFormat === 'workbuddy' ? 'WorkBuddy' : (p.apiFormat === 'anthropic' ? 'Anthropic' : (p.apiFormat === 'openai-responses' ? 'Responses' : 'OpenAI API'))),
                          h('span', { className: 'rl-applied-cnt' }, p.apiFormat === 'workbuddy' ? '本机登录态' : (p.hasApiKey ? p.apiKeyMasked : '无 Key'))),
                        h('div', { className: 'rl-card-title' }, p.name),
                        h('div', { className: 'rl-card-desc' }, `${p.defaultModel || '未设默认'} · ${p.baseUrl}`))))),
                h('section', { className: 'rl-editor-col' },
                  !provDraft
                    ? h('div', { className: 'rl-editor-empty' },
                        h('h2', null, '接入 DeepSeek、本地 Ollama 或任意 OpenAI 兼容 API'),
                        h('p', null, 'API Key 独立保存在本机 ~/.dev-epoch-workbench/secrets.json（0600 权限），绝不进入普通台账文件。配置后即可让 DeepSeek 担任中枢或低成本 MCP 调研专精。'))
                    : h('div', { className: 'rl-editor-inner', 'data-provider-editor': '1' },
                        h('div', { className: 'rl-editor-head' },
                          h('input', {
                            type: 'text',
                            className: 'rl-title-input',
                            'data-provider-name': '1',
                            placeholder: '供应商名称（如：DeepSeek 官方）',
                            value: provDraft.name,
                            onChange: e => setProvDraft(old => ({ ...old, name: e.target.value })),
                          }),
                          h('div', { className: 'rl-editor-head-actions' },
                            h('button', {
                              type: 'button',
                              className: 'wb-btn wb-btn-subtle wb-btn-sm',
                              'data-provider-test': '1',
                              disabled: busy || !provDraft.baseUrl.trim(),
                              onClick: () => void handleTestProvider(),
                            }, '测试连接'),
                            provDraft.id ? h('button', { type: 'button', className: 'wb-ghost-btn rl-danger-btn', disabled: busy, onClick: () => void handleDeleteProvider() }, '删除') : null,
                            h('button', {
                              type: 'button',
                              className: 'wb-btn wb-btn-primary wb-btn-sm',
                              'data-provider-save': '1',
                              disabled: busy || !provDraft.name.trim() || !provDraft.baseUrl.trim(),
                              onClick: () => void handleSaveProvider(),
                            }, busy ? '保存中…' : '保存供应商'))),
                        h('div', { className: 'rl-meta-row' },
                          h('label', { className: 'rl-inline-field' },
                            h('span', null, '接口协议'),
                            h('select', {
                              className: 'wb-input',
                              'data-provider-format': '1',
                              value: provDraft.apiFormat || 'openai',
                              onChange: e => {
                                const fmt = e.target.value;
                                setProvDraft(old => ({
                                  ...old,
                                  apiFormat: fmt,
                                  baseUrl: fmt === 'workbuddy' && !/^workbuddy:\/\//i.test(old.baseUrl || '') ? 'workbuddy://cn' : old.baseUrl,
                                }));
                              },
                            },
                            h('option', { value: 'openai' }, 'OpenAI 兼容 (/v1/chat/completions)'),
                            h('option', { value: 'openai-responses' }, 'OpenAI Responses API (/v1/responses · GPT-5 / o3)'),
                            h('option', { value: 'anthropic' }, 'Anthropic Messages (/v1/messages · AnyRouter / Claude)'),
                            h('option', { value: 'workbuddy' }, 'WorkBuddy 本机插件 (dsh-connect-workbuddy)'))),
                          h('label', { className: 'rl-inline-field rl-field-grow' },
                            h('span', null, provDraft.apiFormat === 'workbuddy'
                              ? '区域标识（workbuddy://cn 国内版 · workbuddy://global 国际版）'
                              : (provDraft.apiFormat === 'anthropic' ? 'Base URL（填根域名即可，自动拼接 /v1/messages）' : 'Base URL（填根域名将自动补全 /v1）')),
                            h('input', {
                              type: 'text',
                              className: 'wb-input',
                              'data-provider-url': '1',
                              placeholder: provDraft.apiFormat === 'workbuddy'
                                ? 'workbuddy://cn'
                                : (provDraft.apiFormat === 'anthropic' ? 'https://anyrouter.top' : (provDraft.apiFormat === 'openai-responses' ? 'https://api.openai.com/v1' : 'https://api.deepseek.com/v1')),
                              value: provDraft.baseUrl,
                              onChange: e => setProvDraft(old => ({ ...old, baseUrl: e.target.value })),
                            })),
                          h('label', { className: 'rl-inline-field' },
                            h('span', null, '默认模型'),
                            h('input', {
                              type: 'text',
                              className: 'wb-input',
                              'data-provider-model': '1',
                              placeholder: provDraft.apiFormat === 'workbuddy'
                                ? 'deepseek-v4.1-flash'
                                : (provDraft.apiFormat === 'anthropic' ? 'claude-sonnet-4-20250514' : 'deepseek-chat'),
                              value: provDraft.defaultModel,
                              onChange: e => setProvDraft(old => ({ ...old, defaultModel: e.target.value })),
                            }))),
                        provDraft.apiFormat === 'workbuddy'
                          ? h('div', { className: 'rl-meta-row' },
                              h('div', { className: 'rl-inline-field rl-field-grow' },
                                h('span', null, '鉴权方式：自动复用本机 WorkBuddy / dsh-connect-workbuddy 登录态，无需填写 API Key。点击右上角「测试连接」可实时拉取全部可用模型。')))
                          : h('div', { className: 'rl-meta-row' },
                              h('label', { className: 'rl-inline-field rl-field-grow' },
                                h('span', null, provDraft.hasApiKey ? `API Key（已安全保存 ${provDraft.apiKeyMasked}，留空保持不变）` : 'API Key（本地 Ollama 可留空）'),
                                h('input', {
                                  type: 'password',
                                  className: 'wb-input',
                                  'data-provider-key': '1',
                                  autoComplete: 'off',
                                  placeholder: provDraft.hasApiKey ? '输入新 Key 以覆盖，留空保持原值' : 'sk-...',
                                  value: provDraft.apiKey,
                                  onChange: e => setProvDraft(old => ({ ...old, apiKey: e.target.value })),
                                }))),
                        h('div', { className: 'rl-meta-row' },
                          h('label', { className: 'rl-inline-field rl-field-grow' },
                            h('span', null, '可选模型列表（逗号分隔，点击「测试连接」可自动拉取）'),
                            h('input', {
                              type: 'text',
                              className: 'wb-input',
                              placeholder: provDraft.apiFormat === 'anthropic' ? 'claude-sonnet-4-20250514, claude-opus-4-20250514' : 'deepseek-chat, deepseek-reasoner',
                              value: provDraft.modelsText,
                              onChange: e => setProvDraft(old => ({ ...old, modelsText: e.target.value })),
                            }))),
                        h('div', { className: 'rl-meta-row' },
                          h('label', { className: 'rl-inline-field rl-field-grow' },
                            h('span', null, '自定义请求头（选填，每行一条 Key: Value，适用于特殊中转站鉴权或 User-Agent）'),
                            h('textarea', {
                              className: 'wb-input',
                              rows: 2,
                              placeholder: 'User-Agent: claude-cli/1.0.0\nHTTP-Referer: https://your-app.local',
                              value: provDraft.customHeadersText || '',
                              onChange: e => setProvDraft(old => ({ ...old, customHeadersText: e.target.value })),
                            })))))))
          : h('div', { className: 'rl-split', 'data-orch-mcp': '1' },
              h('aside', { className: 'rl-list-col' },
                h('div', { className: 'rl-card-list' },
                  !mcpServers.length
                    ? h('div', { className: 'rl-empty' },
                        h('p', null, '暂无外部 MCP 服务。可手动登记 Stdio/HTTP MCP，或直接粘贴导入本机已有的 mcpServers JSON。'),
                        h('button', { type: 'button', className: 'wb-btn wb-btn-primary wb-btn-sm', onClick: () => setMcpImportOpen(true) }, '导入 MCP JSON'))
                    : mcpServers.map(s => h('button', {
                        key: s.id,
                        type: 'button',
                        className: `rl-card ${selectedMcpId === s.id && !mcpImportOpen ? 'active' : ''}`,
                        'data-mcp-card': s.id,
                        onClick: () => { setMcpImportOpen(false); setSelectedMcpId(s.id); setMcpDraft({ ...s, argsText: (s.args || []).join('\n'), envText: '' }); setError(''); },
                      },
                      h('div', { className: 'rl-card-top' },
                        h('span', { className: `rl-kind-pill ${s.enabled ? 'prompt' : 'rule'}` }, s.transport.toUpperCase()),
                        h('span', { className: 'rl-applied-cnt' }, `${s.cachedTools?.length || 0} 工具`)),
                      h('div', { className: 'rl-card-title' }, s.name),
                      h('div', { className: 'rl-card-desc' }, s.transport === 'stdio' ? `${s.command} ${(s.args || []).join(' ')}` : s.url))))),
              h('section', { className: 'rl-editor-col' },
                mcpImportOpen
                  ? h('div', { className: 'rl-editor-inner', 'data-mcp-import-box': '1' },
                      h('div', { className: 'rl-editor-head' },
                        h('strong', { style: { fontSize: 16 } }, '粘贴标准 MCP JSON 批量导入'),
                        h('button', {
                          type: 'button',
                          className: 'wb-btn wb-btn-primary wb-btn-sm',
                          'data-mcp-import-submit': '1',
                          disabled: busy || !mcpImportJson.trim(),
                          onClick: () => void handleImportMcpJson(),
                        }, busy ? '导入中…' : '解析并导入')),
                      h('div', { className: 'rl-body-wrap' },
                        h('div', { className: 'rl-body-head' }, h('span', null, '兼容 Antigravity / Claude / Cursor / Codex 的 {"mcpServers": {...}} 格式，env 密钥自动转存 secrets.json')),
                        h('textarea', {
                          className: 'rl-body-textarea',
                          'data-mcp-import-textarea': '1',
                          rows: 12,
                          placeholder: '{\n  "mcpServers": {\n    "docs": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-everything"]\n    }\n  }\n}',
                          value: mcpImportJson,
                          onChange: e => setMcpImportJson(e.target.value),
                        })))
                  : !mcpDraft
                    ? h('div', { className: 'rl-editor-empty' },
                        h('h2', null, '统一登记外部 MCP 工具服务'),
                        h('p', null, '在这里统一配置文档检索、数据库查询、Issue 追踪等 MCP Server，然后在「专精角色」中按白名单分配，做到权限物理隔离。'))
                    : h('div', { className: 'rl-editor-inner', 'data-mcp-editor': '1' },
                        h('div', { className: 'rl-editor-head' },
                          h('input', {
                            type: 'text',
                            className: 'rl-title-input',
                            'data-mcp-name': '1',
                            placeholder: 'MCP 名称（如：文档检索 / Postgres 只读库）',
                            value: mcpDraft.name,
                            onChange: e => setMcpDraft(old => ({ ...old, name: e.target.value })),
                          }),
                          h('div', { className: 'rl-editor-head-actions' },
                            mcpDraft.id ? h('button', {
                              type: 'button',
                              className: 'wb-btn wb-btn-subtle wb-btn-sm',
                              'data-mcp-test': '1',
                              disabled: busy,
                              onClick: () => void handleTestMcp(),
                            }, '测试并发现工具') : null,
                            mcpDraft.id ? h('button', { type: 'button', className: 'wb-ghost-btn rl-danger-btn', disabled: busy, onClick: () => void handleDeleteMcp() }, '删除') : null,
                            h('button', {
                              type: 'button',
                              className: 'wb-btn wb-btn-primary wb-btn-sm',
                              'data-mcp-save': '1',
                              disabled: busy || !mcpDraft.name.trim(),
                              onClick: () => void handleSaveMcp(),
                            }, busy ? '保存中…' : '保存 MCP'))),
                        h('div', { className: 'rl-config-bar' },
                          h('div', { className: 'wb-segmented' },
                            [
                              { id: 'stdio', label: 'Stdio 本地命令' },
                              { id: 'http', label: 'Streamable HTTP' },
                              { id: 'sse', label: 'SSE 远程' },
                            ].map(t => h('button', {
                              key: t.id,
                              type: 'button',
                              className: `wb-seg-btn ${mcpDraft.transport === t.id ? 'active' : ''}`,
                              onClick: () => setMcpDraft(old => ({ ...old, transport: t.id })),
                            }, t.label))),
                          h('label', { className: 'rl-global-check' },
                            h('input', {
                              type: 'checkbox',
                              checked: mcpDraft.enabled !== false,
                              onChange: e => setMcpDraft(old => ({ ...old, enabled: e.target.checked })),
                            }),
                            h('span', null, '启用此 MCP'))),
                        mcpDraft.transport === 'stdio'
                          ? h(React.Fragment, null,
                              h('div', { className: 'rl-meta-row' },
                                h('label', { className: 'rl-inline-field' },
                                  h('span', null, '启动命令 (command)'),
                                  h('input', {
                                    type: 'text',
                                    className: 'wb-input',
                                    placeholder: 'node / npx / uvx',
                                    value: mcpDraft.command,
                                    onChange: e => setMcpDraft(old => ({ ...old, command: e.target.value })),
                                  })),
                                h('label', { className: 'rl-inline-field rl-field-grow' },
                                  h('span', null, '工作目录 cwd（可选）'),
                                  h('input', {
                                    type: 'text',
                                    className: 'wb-input',
                                    placeholder: '留空使用默认工作目录',
                                    value: mcpDraft.cwd || '',
                                    onChange: e => setMcpDraft(old => ({ ...old, cwd: e.target.value })),
                                  }))),
                              h('div', { className: 'rl-meta-row' },
                                h('label', { className: 'rl-inline-field rl-field-grow' },
                                  h('span', null, '参数列表（每行一个参数）'),
                                  h('textarea', {
                                    className: 'wb-input',
                                    rows: 3,
                                    placeholder: '-y\n@modelcontextprotocol/server-filesystem',
                                    value: mcpDraft.argsText,
                                    onChange: e => setMcpDraft(old => ({ ...old, argsText: e.target.value })),
                                  }))))
                          : h('div', { className: 'rl-meta-row' },
                              h('label', { className: 'rl-inline-field rl-field-grow' },
                                h('span', null, '服务端 URL'),
                                h('input', {
                                  type: 'text',
                                  className: 'wb-input',
                                  placeholder: 'http://127.0.0.1:8080/mcp',
                                  value: mcpDraft.url,
                                  onChange: e => setMcpDraft(old => ({ ...old, url: e.target.value })),
                                }))),
                        h('div', { className: 'rl-meta-row' },
                          h('label', { className: 'rl-inline-field rl-field-grow' },
                            h('span', null, '环境变量密钥（可选，每行 KEY=VALUE，存入 secrets.json）'),
                            h('textarea', {
                              className: 'wb-input',
                              rows: 2,
                              placeholder: Object.keys(mcpDraft.envStatus || {}).length
                                ? `已保存：${Object.entries(mcpDraft.envStatus).map(([k, v]) => `${k}=${v}`).join(', ')}`
                                : 'DB_TOKEN=xxx',
                              value: mcpDraft.envText,
                              onChange: e => setMcpDraft(old => ({ ...old, envText: e.target.value })),
                            }))),
                        mcpDraft.cachedTools?.length ? h('section', { className: 'rl-projects-card' },
                          h('div', { className: 'rl-projects-head' },
                            h('div', null,
                              h('strong', null, `已发现工具 (${mcpDraft.cachedTools.length})`),
                              h('span', { className: 'rl-projects-sub' }, '可前往「专精角色」中勾选该 MCP 分配给指定子模型'))),
                          h('div', { className: 'orch-tools-grid' },
                            mcpDraft.cachedTools.map(t => h('div', { key: t.name, className: 'orch-tool-item' },
                              h('code', null, t.name),
                              t.description ? h('span', null, t.description) : null)))) : null))));
}
