import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const version = process.env.RELEASE_VERSION || `v${pkg.version || '1.0.0'}`;
const releaseDir = join(rootDir, 'rust', 'target', 'release');
const appExe = join(releaseDir, 'dev-epoch-workbench-tauri.exe');
const mcpExe = join(releaseDir, 'epoch-mcp.exe');

if (!existsSync(appExe)) {
  throw new Error(`Missing release binary: ${appExe}. Run npm run build && node scripts/cargo-run.mjs build --release first.`);
}
if (!existsSync(mcpExe)) {
  throw new Error(`Missing MCP binary: ${mcpExe}. Run node scripts/cargo-run.mjs build --release -p epoch-mcp first.`);
}

const outRoot = join(rootDir, 'release-dist');
const stageDir = join(outRoot, `AgentSymphony_${version}_windows_x64_portable`);
const zipPath = join(outRoot, `AgentSymphony_${version}_windows_x64_portable.zip`);

rmSync(stageDir, { recursive: true, force: true });
rmSync(zipPath, { force: true });
mkdirSync(stageDir, { recursive: true });

copyFileSync(appExe, join(stageDir, 'AgentSymphony.exe'));
copyFileSync(mcpExe, join(stageDir, 'epoch-mcp.exe'));
writeFileSync(
  join(stageDir, 'README-PORTABLE.txt'),
  [
    `AgentSymphony ${version} (Windows x64 Portable)`,
    '=================================================',
    '',
    '1. Double-click AgentSymphony.exe to launch (no Node.js or Rust required).',
    '2. Keep epoch-mcp.exe in the same folder as AgentSymphony.exe for built-in',
    '   specialist orchestration & multi-session context merge MCP tools.',
    '3. Your local SQLite database and settings are stored safely in:',
    '   %USERPROFILE%\\.dev-epoch-workbench',
    '',
    'Project homepage: https://github.com/NostalgicV/AgentSymphony',
    '',
  ].join('\r\n'),
  'utf8',
);

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;
const psScript = `$ProgressPreference = 'SilentlyContinue'; Compress-Archive -Path ${psQuote(join(stageDir, '*'))} -DestinationPath ${psQuote(zipPath)} -Force`;
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
  windowsHide: true,
  stdio: 'inherit',
});

console.log(`Created portable release archive: ${zipPath}`);
