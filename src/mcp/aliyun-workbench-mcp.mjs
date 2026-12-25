import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

const ENV_PROFILES = {
  prod: {
    env: 'prod',
    title: '阿里云 Workbench · 线上生产环境（严格只读）',
    profile: 'default',
    region: 'cn-shanghai',
    product: 'ecs',
    readonly: true,
    matchInstance: inst => !isTestOrDevInstance(inst),
  },
  test: {
    env: 'test',
    title: '阿里云 Workbench · 开发/测试/Demo 环境（可读写配置）',
    profile: 'default',
    region: 'cn-shanghai',
    product: 'ecs',
    readonly: false,
    matchInstance: inst => isTestOrDevInstance(inst),
  },
  personal: {
    env: 'personal',
    title: '阿里云 Workbench · 个人北京 VPS（可读写配置）',
    profile: 'personal',
    region: 'cn-beijing',
    product: 'swas',
    readonly: false,
    matchInstance: () => true,
  },
};

export function isTestOrDevInstance(inst) {
  if (!inst || typeof inst !== 'object') return false;
  const ip = String(inst.private_ip || '').trim();
  const name = String(inst.instance_name || '').trim();
  if (ip.startsWith('192.168.')) return true;
  if (/^(?:测试|开发|demo)/i.test(name)) return true;
  return false;
}

export function resolveWorkbenchBinary(override = '') {
  if (override && existsSync(override)) return override;
  if (process.env.ALIYUN_WORKBENCH_BIN && existsSync(process.env.ALIYUN_WORKBENCH_BIN)) {
    return process.env.ALIYUN_WORKBENCH_BIN;
  }
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const winCandidate = join(localAppData, 'Programs', 'workbench', 'workbench.exe');
  if (existsSync(winCandidate)) return winCandidate;
  return 'workbench';
}

const CATASTROPHIC_RE = [
  /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+){1,2}(?:\/|\/\*|~\/?|\.\.)(?:\s|$)/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bdd\b[^\n]*\bof=\/dev\//i,
  /\b(?:shutdown|reboot|poweroff|halt|init\s+[06])\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\bchmod\s+-R\s+777\s+\/(?:\s|$)/i,
  /\biptables\s+(?:-F|--flush)\b/i,
];

export function assertNoCatastrophicCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('执行命令不能为空');
  if (cmd.length > 4000) throw new Error('单次执行命令过长（上限 4000 字符）');
  for (const re of CATASTROPHIC_RE) {
    if (re.test(cmd)) {
      throw new Error(`安全拦截：检测到高危破坏性命令（匹配规则 ${re.source}），已禁止执行`);
    }
  }
}

const READONLY_BLOCKED_RE = /\b(?:rm|rmdir|mv|cp|mkdir|touch|tee|chmod|chown|chgrp|ln|dd|mkfs|mount|umount|kill|killall|pkill|reboot|shutdown|poweroff|halt|yum|dnf|apt|apt-get|pip|npm|crontab\s+-[er]|useradd|userdel|usermod|passwd|visudo|iptables\s+-(?:A|I|D|F|P|X)|firewall-cmd\s+--(?:add|remove|reload|permanent))\b/i;

const READONLY_ALLOWED_BIN_RE = /^(?:ls|ll|cat|head|tail|grep|egrep|fgrep|rg|zcat|zgrep|awk|cut|sort|uniq|wc|tr|find|stat|file|readlink|realpath|basename|dirname|pwd|cd|echo|printf|date|uptime|uname|hostname|whoami|id|df|du|free|vmstat|iostat|lscpu|lsblk|ps|top|ss|netstat|ip|ifconfig|lsof|which|whereis|md5sum|sha256sum|env|printenv|ulimit|dmesg|last|who|w|jps|jstat|jinfo|java|node|python3?|nginx|docker|systemctl|journalctl|crontab|sed|git|redis-cli|mysql|curl)\b/i;

export function assertReadonlyLinuxCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('执行命令不能为空');
  if (cmd.length > 2000) throw new Error('只读命令过长（上限 2000 字符）');
  const noSafeErrRedir = cmd.replace(/\b2>(?:&1|\/dev\/null)\b/g, '');
  if (/(?:>>?|`|<\(|\$\()/.test(noSafeErrRedir)) {
    throw new Error('线上只读安全拦截：禁止输出重定向（> / >>）或命令替换（` / $()）');
  }
  if (READONLY_BLOCKED_RE.test(cmd)) {
    throw new Error('线上只读安全拦截：检测到写盘/变更/进程控制类命令，线上环境仅允许只读巡检');
  }
  const segments = cmd.split(/\s*(?:&&|\|\||;|\||\r?\n)\s*/).map(s => s.trim()).filter(Boolean);
  if (!segments.length) throw new Error('执行命令不能为空');
  for (const seg of segments) {
    if (!READONLY_ALLOWED_BIN_RE.test(seg)) {
      throw new Error(`线上只读安全拦截：命令片段「${seg.slice(0, 60)}」不在只读巡检白名单内`);
    }
    if (/^sed\b/i.test(seg) && /\s-i\b/i.test(seg)) {
      throw new Error('线上只读安全拦截：禁止 sed -i 原地修改文件');
    }
    if (/^systemctl\b/i.test(seg) && !/^systemctl\s+(?:status|is-active|is-enabled|list-units|list-unit-files|show|cat)\b/i.test(seg)) {
      throw new Error('线上只读安全拦截：systemctl 仅允许 status / is-active / list-units / show / cat');
    }
    if (/^docker\b/i.test(seg) && !/^docker\s+(?:ps|images|logs|inspect|stats|info|version|network\s+ls|network\s+inspect|volume\s+ls|compose\s+ps|compose\s+logs)\b/i.test(seg)) {
      throw new Error('线上只读安全拦截：docker 仅允许 ps / images / logs / inspect / stats / info / version');
    }
    if (/^nginx\b/i.test(seg) && !/^nginx\s+(?:-[tvVT]|-s\s+status)\b/i.test(seg)) {
      throw new Error('线上只读安全拦截：nginx 仅允许 -t / -T / -v / -V 只读检查');
    }
    if (/^crontab\b/i.test(seg) && !/^crontab\s+-l\b/i.test(seg)) {
      throw new Error('线上只读安全拦截：crontab 仅允许 -l 查看');
    }
    if (/^curl\b/i.test(seg) && /\s(?:-X\s*(?:POST|PUT|DELETE|PATCH)|-d\b|--data|--upload-file|-F\b|-T\b|-o\b|-O\b)/i.test(seg)) {
      throw new Error('线上只读安全拦截：curl 仅允许只读 GET/HEAD 探活，禁止写请求或落盘');
    }
    if (/^git\b/i.test(seg) && !/^git\s+(?:-C\s+\S+\s+)?(?:status|log|diff|show|branch|rev-parse)\b/i.test(seg)) {
      throw new Error('线上只读安全拦截：git 仅允许 status / log / diff / show / rev-parse');
    }
  }
}

function shellQuote(val) {
  return `'${String(val || '').replace(/'/g, `'\\''`)}'`;
}

function capOutput(text, maxChars = 24000) {
  const s = String(text || '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}\n\n…（输出已截断，原始共 ${s.length} 字符）`;
}

export function createAliyunWorkbenchMcpServer({ envName = 'prod', workbenchBin = '' } = {}) {
  const cfg = ENV_PROFILES[envName];
  if (!cfg) {
    throw new Error(`未知的环境标识 --env ${envName}，仅支持 prod | test | personal`);
  }
  const bin = resolveWorkbenchBinary(workbenchBin);
  let cachedList = null;
  let cachedAt = 0;

  async function runWb(args, timeoutMs = 45_000) {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() };
  }

  async function listScopedInstances({ force = false, query = '' } = {}) {
    if (!force && cachedList && Date.now() - cachedAt < 60_000) {
      const q = String(query || '').trim().toLowerCase();
      return q
        ? cachedList.filter(i => `${i.instance_id} ${i.instance_name} ${i.private_ip} ${i.public_ip}`.toLowerCase().includes(q))
        : cachedList;
    }
    const { stdout } = await runWb(['list', cfg.product, '-P', cfg.profile, '-r', cfg.region, '-o', 'json'], 20_000);
    const parsed = JSON.parse(stdout || '{}');
    const raw = Array.isArray(parsed.instances) ? parsed.instances : [];
    const scoped = raw
      .filter(cfg.matchInstance)
      .map(i => ({
        instance_id: i.instance_id,
        instance_name: i.instance_name || '',
        status: i.status || '',
        region_id: i.region_id || cfg.region,
        private_ip: i.private_ip || '',
        public_ip: i.public_ip || '',
        instance_type: i.instance_type || i.plan_id || '',
        os_type: i.os_type || 'linux',
      }));
    cachedList = scoped;
    cachedAt = Date.now();
    const q = String(query || '').trim().toLowerCase();
    return q
      ? scoped.filter(i => `${i.instance_id} ${i.instance_name} ${i.private_ip} ${i.public_ip}`.toLowerCase().includes(q))
      : scoped;
  }

  async function resolveAllowedInstance(target) {
    const clean = String(target || '').trim();
    if (!clean) throw new Error('必须指定目标服务器（instanceId、实例名称或内网 IP）');
    const list = await listScopedInstances({ force: false });
    const match = list.find(i => (
      i.instance_id === clean
      || i.instance_name === clean
      || (i.private_ip && i.private_ip === clean)
      || (i.public_ip && i.public_ip === clean)
    ));
    if (match) return match;
    // Refresh once before rejecting in case a new instance was just created
    const fresh = await listScopedInstances({ force: true });
    const hit = fresh.find(i => (
      i.instance_id === clean
      || i.instance_name === clean
      || (i.private_ip && i.private_ip === clean)
      || (i.public_ip && i.public_ip === clean)
    ));
    if (!hit) {
      throw new Error(`安全隔离拦截：目标「${clean}」不属于当前环境（${cfg.env} / ${cfg.region}，共 ${fresh.length} 台授权服务器），拒绝访问`);
    }
    return hit;
  }

  const server = new McpServer(
    { name: `aliyun-workbench-${cfg.env}`, title: cfg.title, version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.registerTool(
    'wb_list_servers',
    {
      title: `列出${cfg.env === 'prod' ? '线上' : cfg.env === 'test' ? '测试/开发' : '个人'}环境服务器清单`,
      description: `列出当前授权环境（${cfg.title}）下的全部阿里云服务器（含实例 ID、名称、内网/公网 IP、状态与规格）。`,
      inputSchema: {
        query: z.string().optional().describe('可选关键词，按实例名、实例 ID 或 IP 过滤'),
        refresh: z.boolean().optional().describe('是否强制刷新缓存'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ query, refresh }) => {
      try {
        const instances = await listScopedInstances({ force: Boolean(refresh), query: query || '' });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ env: cfg.env, readonly: cfg.readonly, region: cfg.region, count: instances.length, instances }, null, 2),
          }],
        };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
      }
    }
  );

  server.registerTool(
    'wb_read_remote_file',
    {
      title: '读取远程服务器配置文件/日志片段（只读）',
      description: '通过只读方式读取目标服务器上指定路径的文本文件（支持起止行号，自动限制返回体积防上下文膨胀）。',
      inputSchema: {
        instance: z.string().describe('目标服务器实例 ID、实例名称或内网 IP（须在当前环境授权范围内）'),
        remotePath: z.string().describe('远程文件绝对路径，例如 /etc/nginx/nginx.conf'),
        startLine: z.number().optional().describe('可选：起始行号（从 1 开始，默认 1）'),
        endLine: z.number().optional().describe('可选：结束行号（默认 200）'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ instance, remotePath, startLine, endLine }) => {
      try {
        const inst = await resolveAllowedInstance(instance);
        const rp = String(remotePath || '').trim();
        if (!rp.startsWith('/')) throw new Error('远程文件路径必须是 Linux 绝对路径（以 / 开头）');
        const s = Math.max(1, Math.round(Number(startLine) || 1));
        const e = Math.max(s, Math.min(s + 399, Math.round(Number(endLine) || (s + 199))));
        const cmd = `sed -n '${s},${e}p' ${shellQuote(rp)}`;
        const { stdout, stderr } = await runWb([
          'exec',
          '-P', cfg.profile,
          '-r', inst.region_id || cfg.region,
          '--product', cfg.product,
          '--instance-id', inst.instance_id,
          '--timeout', '30',
          '-c', cmd,
          '-o', 'json',
        ], 40_000);
        return {
          content: [{
            type: 'text',
            text: capOutput(stdout || stderr || '（文件为空或无输出）', 24000),
          }],
        };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
      }
    }
  );

  if (cfg.readonly) {
    server.registerTool(
      'wb_exec_readonly',
      {
        title: '在线上服务器执行只读巡检命令',
        description: '仅允许在线上授权服务器执行只读检查命令（如 ls/cat/head/tail/grep/ps/ss/df/free/systemctl status/docker ps/docker logs/nginx -t）。严禁任何写盘、重启或变更操作。',
        inputSchema: {
          instance: z.string().describe('目标线上服务器实例 ID、实例名称或内网 IP'),
          command: z.string().describe('只读 Linux 巡检命令'),
          timeoutSec: z.number().optional().describe('命令超时秒数（默认 30，上限 120）'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async ({ instance, command, timeoutSec }) => {
        try {
          assertReadonlyLinuxCommand(command);
          const inst = await resolveAllowedInstance(instance);
          const tSec = Math.max(5, Math.min(120, Math.round(Number(timeoutSec) || 30)));
          const { stdout, stderr } = await runWb([
            'exec',
            '-P', cfg.profile,
            '-r', inst.region_id || cfg.region,
            '--product', cfg.product,
            '--instance-id', inst.instance_id,
            '--timeout', String(tSec),
            '-c', command,
            '-o', 'json',
          ], (tSec + 15) * 1000);
          return {
            content: [{ type: 'text', text: capOutput(stdout || stderr || '（命令已执行，无输出）') }],
          };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
        }
      }
    );
  } else {
    server.registerTool(
      'wb_exec',
      {
        title: `在${cfg.env === 'test' ? '测试/开发' : '个人'}服务器执行配置与运维命令`,
        description: `在当前授权环境（${cfg.title}）的服务器上执行非交互式 Linux 命令（每次调用独立 shell，需共享目录请用 && 串联；已内置防毁灭性命令护栏）。`,
        inputSchema: {
          instance: z.string().describe('目标服务器实例 ID、实例名称或内网 IP'),
          command: z.string().describe('要执行的 Linux 命令'),
          timeoutSec: z.number().optional().describe('命令超时秒数（默认 60，上限 300）'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async ({ instance, command, timeoutSec }) => {
        try {
          assertNoCatastrophicCommand(command);
          const inst = await resolveAllowedInstance(instance);
          const tSec = Math.max(5, Math.min(300, Math.round(Number(timeoutSec) || 60)));
          const { stdout, stderr } = await runWb([
            'exec',
            '-P', cfg.profile,
            '-r', inst.region_id || cfg.region,
            '--product', cfg.product,
            '--instance-id', inst.instance_id,
            '--timeout', String(tSec),
            '-c', command,
            '-o', 'json',
          ], (tSec + 20) * 1000);
          return {
            content: [{ type: 'text', text: capOutput(stdout || stderr || '（命令已执行，无输出）') }],
          };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
        }
      }
    );

    server.registerTool(
      'wb_upload_file',
      {
        title: '上传本地文件到远程服务器',
        description: '通过阿里云 Workbench OSS 通道将本机文件上传到授权服务器的指定路径。',
        inputSchema: {
          instance: z.string().describe('目标服务器实例 ID、实例名称或内网 IP'),
          localPath: z.string().describe('本机文件绝对路径'),
          remotePath: z.string().describe('远程目标路径（目录或完整文件路径）'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async ({ instance, localPath, remotePath }) => {
        try {
          const inst = await resolveAllowedInstance(instance);
          if (!localPath || !existsSync(localPath)) throw new Error(`本机文件不存在：${localPath}`);
          const { stdout, stderr } = await runWb([
            'upload',
            localPath,
            remotePath,
            '-P', cfg.profile,
            '-r', inst.region_id || cfg.region,
            '--product', cfg.product,
            '--instance-id', inst.instance_id,
            '-f',
            '-o', 'json',
          ], 120_000);
          return {
            content: [{ type: 'text', text: capOutput(stdout || stderr || '上传完成') }],
          };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
        }
      }
    );

    server.registerTool(
      'wb_download_file',
      {
        title: '从远程服务器下载文件到本地',
        description: '通过阿里云 Workbench OSS 通道将远程文件下载到本机指定目录或文件路径。',
        inputSchema: {
          instance: z.string().describe('目标服务器实例 ID、实例名称或内网 IP'),
          remotePath: z.string().describe('远程文件绝对路径'),
          localPath: z.string().describe('本机保存路径（目录或文件路径）'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async ({ instance, remotePath, localPath }) => {
        try {
          const inst = await resolveAllowedInstance(instance);
          const { stdout, stderr } = await runWb([
            'download',
            remotePath,
            localPath,
            '-P', cfg.profile,
            '-r', inst.region_id || cfg.region,
            '--product', cfg.product,
            '--instance-id', inst.instance_id,
            '-f',
            '-o', 'json',
          ], 120_000);
          return {
            content: [{ type: 'text', text: capOutput(stdout || stderr || '下载完成') }],
          };
        } catch (err) {
          return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
        }
      }
    );
  }

  return server;
}

function parseCliEnv(argv) {
  const idx = argv.indexOf('--env');
  if (idx >= 0 && argv[idx + 1]) return String(argv[idx + 1]).trim().toLowerCase();
  return String(process.env.ALIYUN_WORKBENCH_ENV || 'prod').trim().toLowerCase();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envName = parseCliEnv(process.argv.slice(2));
  const server = createAliyunWorkbenchMcpServer({ envName });
  const close = async () => { await server.close(); };
  process.on('SIGINT', () => void close());
  process.on('SIGTERM', () => void close());
  await server.connect(new StdioServerTransport());
}
