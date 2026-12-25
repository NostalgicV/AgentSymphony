import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tauriExe = join(rootDir, 'rust', 'target', 'release', 'dev-epoch-workbench-tauri.exe');
const electronExe = join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe');
const entryScript = join(rootDir, 'electron', 'main.mjs');
const iconFile = join(rootDir, 'assets', 'icon.ico');

const useTauri = existsSync(tauriExe);
if (!useTauri) {
  if (!existsSync(electronExe)) {
    throw new Error(`未找到 Tauri 或 Electron 可执行文件：${tauriExe}`);
  }
  if (!existsSync(entryScript)) {
    throw new Error(`未找到入口文件：${entryScript}`);
  }
}

const targetExe = useTauri ? tauriExe : electronExe;
const targetArgs = useTauri ? '' : `"${entryScript}"`;
const shortcutName = 'AgentSymphony.lnk';
const legacyNames = ['开发迭代 · Antigravity Studio.lnk', 'AgentWeave.lnk'];
const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

const psScript = `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop) { $desktop = Join-Path $env:USERPROFILE 'Desktop' }
$programs = [Environment]::GetFolderPath('Programs')
if (-not $programs) { $programs = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs' }
$startMenu = Join-Path $programs 'AgentSymphony'
if (-not (Test-Path $startMenu)) { New-Item -ItemType Directory -Path $startMenu -Force | Out-Null }

# Clean up legacy shortcut names if present so Desktop / Start Menu stay tidy
$legacyDirs = @($desktop, (Join-Path $programs 'Dev Epoch'), (Join-Path $programs 'AgentWeave'), $startMenu)
$legacyNames = @(${legacyNames.map(psQuote).join(', ')})
foreach ($ld in $legacyDirs) {
  foreach ($ln in $legacyNames) {
    $oldLnk = Join-Path $ld $ln
    if (Test-Path $oldLnk) { Remove-Item -LiteralPath $oldLnk -Force -ErrorAction SilentlyContinue }
  }
}

$targets = @(
  (Join-Path $desktop ${psQuote(shortcutName)}),
  (Join-Path $startMenu ${psQuote(shortcutName)})
)
foreach ($lnkPath in $targets) {
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = ${psQuote(targetExe)}
  $sc.Arguments = ${psQuote(targetArgs)}
  $sc.WorkingDirectory = ${psQuote(rootDir)}
  $sc.Description = 'AgentSymphony · 多模型交响编排桌面工作台'
  if (Test-Path ${psQuote(iconFile)}) { $sc.IconLocation = ${psQuote(`${iconFile},0`)} }
  $sc.Save()
  Write-Output "CREATED (${useTauri ? 'Tauri-Rust' : 'Electron'}): $lnkPath"
}

# Notify Windows Explorer to flush Desktop / Taskbar icon cache immediately
try {
  Add-Type -Namespace Win32 -Name ShellNotify -MemberDefinition '
    [System.Runtime.InteropServices.DllImport("shell32.dll")]
    public static extern void SHChangeNotify(int wEventId, int uFlags, IntPtr dwItem1, IntPtr dwItem2);
  '
  [Win32.ShellNotify]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
} catch {}
`;

const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
  encoding: 'utf8',
  windowsHide: true,
});
console.log(out.trim());
