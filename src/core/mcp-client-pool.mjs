import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

export function slugifyMcpId(name, fallback = 'mcp') {
  const clean = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  return clean || fallback;
}

export function mcpEnvSecretKey(serverId, envName) {
  return `mcp:${serverId}:env:${envName}`;
}

export function normalizeMcpServerInput(input, existing = null) {
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 80) throw new Error('MCP 名称须为 1–80 个字符');
  const transport = input.transport === 'http' || input.transport === 'sse'
    ? input.transport
    : (input.url && !input.command ? 'http' : (existing?.transport || 'stdio'));
  const command = transport === 'stdio' ? String(input.command ?? existing?.command ?? '').trim() : '';
  const cwd = transport === 'stdio' ? String(input.cwd ?? existing?.cwd ?? '').trim() : '';
  const args = transport === 'stdio'
    ? (Array.isArray(input.args)
        ? input.args.map(a => String(a))
        : typeof input.args === 'string'
          ? input.args.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
          : (existing?.args || []))
    : [];
  const url = transport !== 'stdio' ? String(input.url ?? existing?.url ?? '').trim() : '';
  if (transport === 'stdio' && !command) throw new Error('Stdio 类型 MCP 必须填写启动命令（command）');
  if (transport !== 'stdio') {
    if (!url) throw new Error('HTTP/SSE 类型 MCP 必须填写服务端地址（url）');
    try { new URL(url); } catch { throw new Error('MCP 服务端地址格式无效'); }
  }
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 300);
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true);
  const id = existing?.id || input.id || `mcp-${slugifyMcpId(name, randomBytes(3).toString('hex'))}-${randomBytes(2).toString('hex')}`;
  const envKeys = Array.isArray(input.envKeys)
    ? [...new Set(input.envKeys.map(k => String(k || '').trim()).filter(Boolean))]
    : (existing?.envKeys || []);
  const enabledTools = Array.isArray(input.enabledTools)
    ? [...new Set(input.enabledTools.map(t => String(t || '').trim()).filter(Boolean))]
    : (existing?.enabledTools || []);
  const now = new Date().toISOString();

  return {
    id,
    name,
    transport,
    command,
    args,
    cwd,
    url,
    envKeys,
    enabledTools,
    description,
    enabled,
    cachedTools: Array.isArray(input.cachedTools) ? input.cachedTools : (existing?.cachedTools || []),
    lastTestedAt: input.lastTestedAt ?? existing?.lastTestedAt ?? null,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

export function defaultCodexConfigPath() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  return join(codexHome, 'config.toml');
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) { escaped = false; continue; }
    if (inDouble && ch === '\\') { escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inDouble && ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlKeySegments(header) {
  const segs = [];
  let i = 0;
  const s = header.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '.')) i += 1;
    if (i >= s.length) break;
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i++];
      let buf = '';
      while (i < s.length && s[i] !== q) {
        if (q === '"' && s[i] === '\\' && i + 1 < s.length) {
          i += 1;
          buf += s[i++];
        } else {
          buf += s[i++];
        }
      }
      if (s[i] === q) i += 1;
      segs.push(buf);
    } else {
      let start = i;
      while (i < s.length && s[i] !== '.' && s[i] !== ' ' && s[i] !== '\t') i += 1;
      segs.push(s.slice(start, i));
    }
  }
  return segs;
}

function splitTopLevelCommas(inner) {
  const parts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) { cur += ch; escaped = false; continue; }
    if (inDouble && ch === '\\') { cur += ch; escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; cur += ch; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; cur += ch; continue; }
    if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') depth += 1;
      else if (ch === ']' || ch === '}') depth -= 1;
      else if (ch === ',' && depth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseTomlValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    return splitTopLevelCommas(s.slice(1, -1)).map(parseTomlValue);
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    for (const pair of splitTopLevelCommas(s.slice(1, -1))) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const kSegs = parseTomlKeySegments(pair.slice(0, eq));
      const k = kSegs[0] || pair.slice(0, eq).trim();
      obj[k] = parseTomlValue(pair.slice(eq + 1));
    }
    return obj;
  }
  return s;
}

function bracketsBalanced(text) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let sq = 0;
  let curly = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) { escaped = false; continue; }
    if (inDouble && ch === '\\') { escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inDouble) {
      if (ch === '[') sq += 1;
      else if (ch === ']') sq -= 1;
      else if (ch === '{') curly += 1;
      else if (ch === '}') curly -= 1;
    }
  }
  return !inSingle && !inDouble && sq <= 0 && curly <= 0;
}

export function parseCodexTomlMcpServers(tomlText) {
  const servers = new Map();
  const lines = String(tomlText || '').split(/\r?\n/);
  let current = null;
  let pendingKey = null;
  let pendingVal = '';

  const commitKeyVal = (keyRaw, valRaw) => {
    if (!current) return;
    const key = parseTomlKeySegments(keyRaw)[0] || keyRaw.trim();
    const val = parseTomlValue(valRaw);
    if (!servers.has(current.name)) {
      servers.set(current.name, { name: current.name, command: '', args: [], cwd: '', url: '', env: {}, enabledTools: [], enabled: true });
    }
    const rec = servers.get(current.name);
    if (current.sub === 'env') {
      if (val !== undefined && val !== null) rec.env[key] = String(val);
      return;
    }
    if (key === 'command') rec.command = String(val || '').trim();
    else if (key === 'args') rec.args = Array.isArray(val) ? val.map(String) : [];
    else if (key === 'cwd') rec.cwd = String(val || '').trim();
    else if (key === 'url') rec.url = String(val || '').trim();
    else if (key === 'enabled') rec.enabled = Boolean(val);
    else if (key === 'disabled') rec.enabled = !Boolean(val);
    else if (key === 'enabled_tools') rec.enabledTools = Array.isArray(val) ? val.map(String) : [];
    else if (key === 'env' && val && typeof val === 'object' && !Array.isArray(val)) {
      for (const [ek, ev] of Object.entries(val)) rec.env[ek] = String(ev ?? '');
    }
  };

  for (const rawLine of lines) {
    const cleaned = stripTomlComment(rawLine).trim();
    if (!cleaned) continue;

    if (pendingKey !== null) {
      pendingVal += ' ' + cleaned;
      if (bracketsBalanced(pendingVal)) {
        commitKeyVal(pendingKey, pendingVal);
        pendingKey = null;
        pendingVal = '';
      }
      continue;
    }

    if (cleaned.startsWith('[') && cleaned.endsWith(']') && !cleaned.startsWith('[[')) {
      const segs = parseTomlKeySegments(cleaned.slice(1, -1));
      if (segs[0] === 'mcp_servers' && segs[1]) {
        if (segs.length === 2) current = { name: segs[1], sub: '' };
        else if (segs.length === 3 && segs[2] === 'env') current = { name: segs[1], sub: 'env' };
        else current = null;
      } else {
        current = null;
      }
      continue;
    }

    if (!current) continue;
    const eq = cleaned.indexOf('=');
    if (eq < 0) continue;
    const k = cleaned.slice(0, eq).trim();
    const v = cleaned.slice(eq + 1).trim();
    if (bracketsBalanced(v)) {
      commitKeyVal(k, v);
    } else {
      pendingKey = k;
      pendingVal = v;
    }
  }

  const out = [];
  for (const rec of servers.values()) {
    if (!rec.command && !rec.url) continue;
    out.push({
      name: rec.name,
      transport: rec.url && !rec.command ? 'http' : 'stdio',
      command: rec.command,
      args: rec.args,
      cwd: rec.cwd,
      url: rec.url,
      env: rec.env,
      enabledTools: rec.enabledTools,
      description: '从本机 Codex config.toml 导入',
      enabled: rec.enabled,
    });
  }
  return out;
}

export function parseStandardMcpJson(rawText) {
  let parsed;
  try {
    parsed = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
  } catch {
    throw new Error('MCP JSON 格式无效，请检查语法');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('MCP 配置须为 JSON 对象（例如 {"mcpServers": {...}}）');
  }
  const container = parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
    ? parsed.mcpServers
    : parsed;
  const entries = [];
  for (const [name, cfg] of Object.entries(container)) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    const hasUrl = typeof cfg.url === 'string' && cfg.url.trim();
    const hasCmd = typeof cfg.command === 'string' && cfg.command.trim();
    if (!hasUrl && !hasCmd) continue;
    const transport = hasUrl && !hasCmd
      ? (cfg.transport === 'sse' || cfg.type === 'sse' ? 'sse' : 'http')
      : 'stdio';
    entries.push({
      name: String(name).trim().slice(0, 80),
      transport,
      command: hasCmd ? cfg.command.trim() : '',
      args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
      cwd: typeof cfg.cwd === 'string' ? cfg.cwd.trim() : '',
      url: hasUrl ? cfg.url.trim() : '',
      env: cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env) ? cfg.env : {},
      description: typeof cfg.description === 'string' ? cfg.description.slice(0, 300) : '',
      enabled: cfg.disabled === true ? false : true,
    });
  }
  if (!entries.length) throw new Error('未在 JSON 中识别到有效的 MCP Server 条目（需包含 command 或 url）');
  return entries;
}

function buildServerEnv(server, secrets) {
  const env = { ...process.env };
  for (const key of server.envKeys || []) {
    const val = secrets?.get(mcpEnvSecretKey(server.id, key));
    if (val) env[key] = val;
  }
  return env;
}

export function buildCodexMcpCliArgs(mcpServerIds, store, secrets) {
  const args = [];
  const servers = store?.mcpServers || {};
  for (const id of mcpServerIds || []) {
    const srv = servers[id];
    if (!srv || !srv.enabled) continue;
    const key = slugifyMcpId(srv.name, srv.id);
    if (srv.transport === 'stdio' && srv.command) {
      args.push('-c', `mcp_servers.${key}.command=${JSON.stringify(srv.command)}`);
      args.push('-c', `mcp_servers.${key}.args=${JSON.stringify(srv.args || [])}`);
      if (srv.cwd) args.push('-c', `mcp_servers.${key}.cwd=${JSON.stringify(srv.cwd)}`);
      if (srv.enabledTools?.length) args.push('-c', `mcp_servers.${key}.enabled_tools=${JSON.stringify(srv.enabledTools)}`);
      const envObj = {};
      for (const ek of srv.envKeys || []) {
        const val = secrets?.get(mcpEnvSecretKey(srv.id, ek));
        if (val) envObj[ek] = val;
      }
      if (Object.keys(envObj).length) {
        args.push('-c', `mcp_servers.${key}.env=${JSON.stringify(envObj)}`);
      }
    } else if (srv.url) {
      args.push('-c', `mcp_servers.${key}.url=${JSON.stringify(srv.url)}`);
    }
  }
  return args;
}

export class McpClientPool {
  constructor({ secrets } = {}) {
    this.secrets = secrets;
    this.pool = new Map(); // serverId -> { client, transport, fingerprint, tools }
  }

  _fingerprint(srv) {
    const envDigest = (srv.envKeys || []).map(k => `${k}=${this.secrets?.has(mcpEnvSecretKey(srv.id, k)) ? '1' : '0'}`).join(',');
    return `${srv.transport}|${srv.command}|${JSON.stringify(srv.args || [])}|${srv.url}|${envDigest}`;
  }

  async _connect(srv) {
    const fp = this._fingerprint(srv);
    const existing = this.pool.get(srv.id);
    if (existing && existing.fingerprint === fp) return existing;
    if (existing) await this.disconnect(srv.id);

    const client = new Client(
      { name: 'dev-epoch-workbench-orchestrator', version: '0.1.0' },
      { capabilities: {} }
    );

    let transport;
    if (srv.transport === 'stdio') {
      transport = new StdioClientTransport({
        command: srv.command,
        args: srv.args || [],
        ...(srv.cwd ? { cwd: srv.cwd } : {}),
        env: buildServerEnv(srv, this.secrets),
        stderr: 'pipe',
      });
      await client.connect(transport);
    } else if (srv.transport === 'sse') {
      transport = new SSEClientTransport(new URL(srv.url));
      await client.connect(transport);
    } else {
      try {
        transport = new StreamableHTTPClientTransport(new URL(srv.url));
        await client.connect(transport);
      } catch {
        transport = new SSEClientTransport(new URL(srv.url));
        await client.connect(transport);
      }
    }

    const listed = await client.listTools();
    const allowTools = Array.isArray(srv.enabledTools) && srv.enabledTools.length ? new Set(srv.enabledTools) : null;
    const tools = (listed?.tools || [])
      .filter(t => !allowTools || allowTools.has(t.name))
      .map(t => ({
        name: t.name,
        description: t.description || '',
        inputSchema: t.inputSchema || { type: 'object', properties: {} },
      }));

    const entry = { client, transport, fingerprint: fp, tools, server: srv };
    this.pool.set(srv.id, entry);
    return entry;
  }

  async testServer(srv) {
    await this.disconnect(srv.id);
    const entry = await this._connect(srv);
    return {
      ok: true,
      serverId: srv.id,
      tools: entry.tools.map(t => ({ name: t.name, description: t.description })),
    };
  }

  async listToolsForAgent(mcpServerIds, store) {
    const serversMap = store?.mcpServers || {};
    const toolDefs = [];
    const routing = new Map(); // namespacedToolName -> { serverId, toolName }
    const warnings = [];

    for (const id of mcpServerIds || []) {
      const srv = serversMap[id];
      if (!srv || !srv.enabled) continue;
      try {
        const entry = await this._connect(srv);
        const srvSlug = slugifyMcpId(srv.name, srv.id);
        for (const t of entry.tools) {
          const cleanTool = String(t.name || '').replace(/[^a-zA-Z0-9_-]/g, '_');
          const namespaced = `mcp__${srvSlug}__${cleanTool}`.slice(0, 64);
          routing.set(namespaced, { serverId: srv.id, toolName: t.name });
          toolDefs.push({
            type: 'function',
            function: {
              name: namespaced,
              description: `[MCP:${srv.name}] ${t.description || t.name}`,
              parameters: t.inputSchema || { type: 'object', properties: {} },
            },
          });
        }
      } catch (err) {
        warnings.push(`MCP「${srv.name}」连接失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { toolDefs, routing, warnings };
  }

  async callTool(namespacedName, args, routing, allowedServerIds) {
    const allowedSet = new Set(allowedServerIds || []);
    const target = routing?.get(namespacedName);
    if (!target || !allowedSet.has(target.serverId)) {
      throw new Error(`安全拦截：当前专精角色无权调用 MCP 工具「${namespacedName}」`);
    }
    const entry = this.pool.get(target.serverId);
    if (!entry) throw new Error(`MCP 服务未连接：${target.serverId}`);
    const result = await entry.client.callTool({
      name: target.toolName,
      arguments: args && typeof args === 'object' ? args : {},
    });
    const textParts = (result?.content || []).map(c => {
      if (c.type === 'text') return c.text;
      return JSON.stringify(c);
    });
    const output = textParts.join('\n').trim() || JSON.stringify(result || {});
    if (result?.isError) {
      throw new Error(output || 'MCP 工具执行返回错误');
    }
    return output;
  }

  async disconnect(serverId) {
    const entry = this.pool.get(serverId);
    if (!entry) return;
    this.pool.delete(serverId);
    try { await entry.client.close(); } catch { /* ignore */ }
    try { await entry.transport.close?.(); } catch { /* ignore */ }
  }

  async closeAll() {
    for (const id of [...this.pool.keys()]) {
      await this.disconnect(id);
    }
  }
}
