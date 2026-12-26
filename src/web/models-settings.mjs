import * as React from 'react';
import { bridge } from './bridge.mjs';
import { PROVIDER_TEMPLATES } from '../shared/orchestrator-shared.mjs';

const h = React.createElement;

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

export function ModelsSettingsPanel({ engines: propEngines = [], onChanged, onReconnectEngines }) {
  const [meta, setMeta] = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [selectedProvId, setSelectedProvId] = React.useState('');
  const [provDraft, setProvDraft] = React.useState(null);

  const loadMeta = React.useCallback(async () => {
    try {
      const res = await bridge.get('/orchestrator/meta');
      setMeta(res);
      return res;
    } catch (err) {
      setError(err.message || '加载模型与供应商配置失败');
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

  const refreshAll = React.useCallback(async () => {
    await loadMeta();
    await onChanged?.();
  }, [loadMeta, onChanged]);

  const providers = meta?.providers || [];
  const engines = meta?.engines || propEngines || [];
  const agyEngine = engines.find(e => e.id === 'agy' || e.engine === 'agy');
  const codexEngine = engines.find(e => e.engine === 'codex');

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
      setError(err.message || '保存供应商失败');
    } finally {
      setBusy(false);
    }
  };

  const handleWorkBuddyLogin = async () => {
    if (!provDraft || busy) return;
    setBusy(true);
    setError('');
    setNotice('正在打开官方 CodeBuddy / WorkBuddy 浏览器授权页面（最多等待 3 分钟）…');
    try {
      const res = await bridge.post('/provider/workbuddy/login', {
        baseUrl: provDraft.baseUrl || 'workbuddy://cn',
      });
      await refreshAll();
      setNotice(res.message || 'WorkBuddy 官方 ACP 登录成功');
    } catch (err) {
      setError(`官方账号登录失败：${err.message}`);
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
      setError(err.message || '删除供应商失败');
    } finally {
      setBusy(false);
    }
  };

  const handleReconnect = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (onReconnectEngines) {
        await onReconnectEngines();
      } else {
        await bridge.post('/engines/reconnect', {});
      }
      await refreshAll();
      setNotice('已刷新本机 CLI 引擎连接状态');
    } catch (err) {
      setError(err.message || '重连失败');
    } finally {
      setBusy(false);
    }
  };

  return h('div', { className: 'wb-models-settings', 'data-orch-providers': '1', 'data-settings-models': '1' },
    error ? h('div', { className: 'wb-banner wb-banner-error', role: 'alert' }, error, h('button', { type: 'button', className: 'wb-btn wb-btn-sm', onClick: () => setError('') }, '关闭')) : null,
    notice ? h('div', { className: 'wb-banner rl-notice', 'data-orch-notice': '1' }, notice) : null,
    h('div', { className: 'orch-cli-strip wb-models-cli-strip' },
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
          : '未在 PATH 找到 codex.exe；安装后可作为重型编码与审查专精')),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-subtle wb-btn-sm wb-models-reconnect-btn',
        disabled: busy,
        title: '重新连接并同步本机 CLI 状态',
        onClick: () => void handleReconnect(),
      }, '重新检测')),
    h('div', { className: 'wb-models-toolbar' },
      h('span', { className: 'wb-models-section-title' }, `模型供应商（${providers.length}）`),
      h('button', {
        type: 'button',
        className: 'wb-btn wb-btn-primary wb-btn-sm',
        'data-orch-new-provider': '1',
        onClick: () => { setSelectedProvId('__new__'); setProvDraft(emptyProvider(PROVIDER_TEMPLATES[0])); setError(''); },
      }, '+ 添加供应商')),
    loading
      ? h('div', { className: 'rl-loading' }, '正在加载模型与供应商配置…')
      : h('div', { className: 'rl-split wb-models-split' },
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
                ? h('div', { className: 'rl-empty' }, h('p', null, '点击上方快捷模板（如「+ WorkBuddy (国内版)」或「+ DeepSeek 官方」）添加模型供应商。'))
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
                    h('span', { className: 'rl-applied-cnt' }, p.apiFormat === 'workbuddy' ? (p.hasApiKey ? 'API Key' : '官方 ACP') : (p.hasApiKey ? p.apiKeyMasked : '无 Key'))),
                  h('div', { className: 'rl-card-title' }, p.name),
                  h('div', { className: 'rl-card-desc' }, `${p.defaultModel || '未设默认'} · ${p.baseUrl}`))))),
          h('section', { className: 'rl-editor-col' },
            !provDraft
              ? h('div', { className: 'rl-editor-empty' },
                  h('h2', null, '集中管理本机 CLI 与模型供应商'),
                  h('p', null, 'API Key 独立保存在本机 ~/.dev-epoch-workbench/secrets.json（0600 权限），绝不进入普通台账文件。配置后可在新建对话、对话装配台与 AI 编排器中直接选用。'))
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
                      provDraft.apiFormat === 'workbuddy' ? h('button', {
                        type: 'button',
                        className: 'wb-btn wb-btn-subtle wb-btn-sm',
                        'data-provider-wb-login': '1',
                        disabled: busy,
                        onClick: () => void handleWorkBuddyLogin(),
                      }, /global|intl|overseas|external/i.test(provDraft.baseUrl || '') ? '登录国际版' : '登录国内版') : null,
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
                      h('option', { value: 'workbuddy' }, 'WorkBuddy 官方 ACP (@tencent-ai/codebuddy-code)'))),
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
                        h('label', { className: 'rl-inline-field rl-field-grow' },
                          h('span', null, provDraft.hasApiKey
                            ? `CODEBUDDY_API_KEY（已保存 ${provDraft.apiKeyMasked}，留空保持不变；不填则走官方 ACP 登录态）`
                            : '鉴权方式：直连官方 @tencent-ai/codebuddy-code --acp（国内/国际版配置自动隔离）。点右上角「登录国内版/国际版」完成授权，或可选填 CODEBUDDY_API_KEY：'),
                          h('input', {
                            type: 'password',
                            className: 'wb-input',
                            'data-provider-key': '1',
                            autoComplete: 'off',
                            placeholder: '可选：填入 CODEBUDDY_API_KEY（留空使用 OAuth 登录态）',
                            value: provDraft.apiKey,
                            onChange: e => setProvDraft(old => ({ ...old, apiKey: e.target.value })),
                          })))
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
                      })))))));
}
