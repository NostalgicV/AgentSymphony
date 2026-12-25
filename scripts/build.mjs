import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';

await mkdir(new URL('../dist/', import.meta.url), { recursive: true });

const browser = await build({
  entryPoints: ['src/web/main.mjs'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  minify: true,
  outdir: 'dist',
  define: { 'process.env.NODE_ENV': '"production"' },
});

const js = browser.outputFiles.find(f => f.path.endsWith('.js')).text.replaceAll('</script', '<\\/script');
const css = browser.outputFiles.find(f => f.path.endsWith('.css'))?.text || '';
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="epoch-token" content="__EPOCH_WORKBENCH_TOKEN__"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><title>AgentSymphony · 多模型交响编排工作台</title><style>${css}</style></head><body><div id="root"></div><script type="module">${js}</script></body></html>`;
await writeFile(new URL('../dist/workbench.html', import.meta.url), html);

await build({
  entryPoints: {
    server: 'src/server/http-server.mjs',
    demo: 'src/server/demo.mjs',
    'merge-mcp-server': 'src/mcp/merge-mcp-server.mjs',
    'aliyun-workbench-mcp': 'src/mcp/aliyun-workbench-mcp.mjs',
  },
  bundle: true,
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  platform: 'node',
  format: 'esm',
  minify: false,
  banner: { js: 'import { createRequire as __epochCreateRequire } from "node:module"; const require = __epochCreateRequire(import.meta.url);' },
});

console.log('Built dev-epoch-workbench server, merge MCP server, and React UI.');
