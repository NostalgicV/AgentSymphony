import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { EpochService } from '../core/service.mjs';
import { Store } from '../storage/store.mjs';
import { AgyAcpRuntime } from '../providers/agy-acp-runtime.mjs';

export async function startWorkbenchServer({
  service,
  port = Number(process.env.DEV_EPOCH_PORT ?? 4190),
  html,
  token = randomBytes(32).toString('hex'),
} = {}) {
  const activeService = service || new EpochService({
    storage: new Store(),
    provider: new AgyAcpRuntime(),
  });

  const server = createServer(async (req, res) => {
    const send = (status, data, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
    };

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const host = req.headers.host || '';
    const localOrigin = `http://${host}`;
    if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host) || (req.headers.origin && req.headers.origin !== localOrigin)) {
      return send(403, { error: '仅接受本机同源访问' });
    }
    if (url.pathname === '/' && req.method === 'GET') {
      return send(200, html.replace('__EPOCH_WORKBENCH_TOKEN__', token), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/health' && req.method === 'GET') {
      return send(200, { ok: true, version: '0.1.0' });
    }
    if ((url.pathname === '/favicon.ico' || url.pathname === '/favicon.svg') && req.method === 'GET') {
      return send(200, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#4f46e5"/><circle cx="10" cy="10" r="3" fill="#fff"/><circle cx="10" cy="22" r="3" fill="#fff"/><circle cx="22" cy="16" r="3" fill="#fff"/><path d="M10 13v6M12.5 11.5c3.5 0 4 4.5 6.5 4.5M12.5 20.5c3.5 0 4-4.5 6.5-4.5" stroke="#fff" stroke-width="2" fill="none"/></svg>', 'image/svg+xml; charset=utf-8');
    }
    if (!url.pathname.startsWith('/api/') || req.headers['x-epoch-token'] !== token) {
      return send(403, { error: '访问令牌无效' });
    }
    try {
      if (url.pathname === '/api/internal/ask-question' || url.pathname === '/api/internal/delegate-task') {
        req.setTimeout(0);
        res.setTimeout(0);
      }
      const maxBodyBytes = url.pathname === '/api/chat/send' || url.pathname === '/api/session/create'
        ? 16 * 1024 * 1024
        : url.pathname === '/api/session/merge'
          ? 512 * 1024
          : 131072;
      let text = '';
      for await (const chunk of req) {
        text += chunk.toString('utf8');
        if (Buffer.byteLength(text) > maxBodyBytes) throw new Error('请求体过大');
      }
      const body = text ? JSON.parse(text) : {};
      const result = await activeService.dispatch(req.method, url.pathname.slice(4) + url.search, body);
      send(200, result);
    } catch (error) {
      send(400, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set();

  const broadcast = event => {
    const payload = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === 1) ws.send(payload);
    }
  };

  const onProviderEvent = event => broadcast(event);
  activeService.provider?.on?.('event', onProviderEvent);

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const host = req.headers.host || '';
    const localOrigin = `http://${host}`;
    if (
      url.pathname !== '/ws' ||
      !/^(?:127\.0\.0\.1|localhost):\d+$/.test(host) ||
      (req.headers.origin && req.headers.origin !== localOrigin) ||
      url.searchParams.get('token') !== token
    ) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      clients.add(ws);
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => clients.delete(ws));
      ws.send(JSON.stringify({
        type: 'hello',
        pendingApprovals: activeService.provider?.pendingApprovalsFor?.() || [],
        pendingQuestions: activeService.provider?.pendingQuestionsFor?.() || [],
      }));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const boundPort = server.address().port;

  // Register local authenticated bridge endpoint for interactive MCP tools (e.g. ask_user_question)
  activeService.provider?.setBridgeEndpoint?.({ url: `http://127.0.0.1:${boundPort}`, token });

  // Kick off non-blocking background ACP warmup in parallel with window load
  void activeService.provider?.warmStart?.();

  return {
    server,
    wss,
    token,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    service: activeService,
    close: () => new Promise(resolve => {
      activeService.provider?.off?.('event', onProviderEvent);
      for (const ws of clients) try { ws.close(); } catch {}
      clients.clear();
      wss.close(() => {
        server.closeAllConnections?.();
        server.close(() => {
          activeService.close();
          resolve();
        });
      });
    }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const html = readFileSync(new URL('./workbench.html', import.meta.url), 'utf8');
  const options = {
    html,
    port: Number(process.env.DEV_EPOCH_PORT ?? 4190),
    ...(process.env.DEV_EPOCH_SERVER_TOKEN ? { token: process.env.DEV_EPOCH_SERVER_TOKEN } : {}),
  };
  if (process.argv.includes('--demo')) {
    const { createDemoService } = await import('./demo.mjs');
    const demoDir = process.env.DEV_EPOCH_WORKBENCH_HOME || new URL('../.preview-data', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
    options.service = await createDemoService(demoDir);
  }
  const instance = await startWorkbenchServer(options);
  console.log(`开发迭代工作台已启动：${instance.url}`);
  const shutdown = () => void instance.close().then(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
