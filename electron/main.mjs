import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from 'electron';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWorkbenchServer } from '../dist/server.mjs';

const preloadPath = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const htmlPath = fileURLToPath(new URL('../dist/workbench.html', import.meta.url));
const iconPath = fileURLToPath(new URL('../assets/icon.ico', import.meta.url));
const dataRoot = process.env.DEV_EPOCH_WORKBENCH_HOME || join(homedir(), '.dev-epoch-workbench');
const boundsFile = join(dataRoot, 'window-bounds.json');
const isSmokeTest = process.argv.includes('--smoke-test');

app.setName('开发迭代 · Antigravity Studio');
if (process.platform === 'win32') {
  app.setAppUserModelId('com.devepoch.antigravity-studio');
}
app.commandLine.appendSwitch('proxy-bypass-list', '127.0.0.1;localhost');

if (!isSmokeTest) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }
}

let serverInstance = null;
let mainWindow = null;

function loadBounds() {
  try {
    if (existsSync(boundsFile)) {
      const parsed = JSON.parse(readFileSync(boundsFile, 'utf8'));
      if (Number.isFinite(parsed.width) && Number.isFinite(parsed.height)) return parsed;
    }
  } catch { /* Use defaults. */ }
  return { width: 1400, height: 900 };
}

function saveBounds(win) {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  try {
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(boundsFile, JSON.stringify(win.getBounds()), 'utf8');
  } catch { /* Ignore bounds save errors. */ }
}

async function boot() {
  if (!existsSync(htmlPath)) {
    dialog.showErrorBox('尚未构建前端资源', '未找到 dist/workbench.html，请先在项目目录执行 node scripts/build.mjs。');
    app.quit();
    return;
  }
  const html = readFileSync(htmlPath, 'utf8');
  const options = { html, port: 0 };
  if (process.argv.includes('--demo')) {
    const { createDemoService } = await import('../dist/demo.mjs');
    options.service = await createDemoService(join(dataRoot, 'demo-store'));
  }
  serverInstance = await startWorkbenchServer(options);

  const bounds = loadBounds();
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 960,
    minHeight: 620,
    title: '开发迭代 · Antigravity 工作台',
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', () => saveBounds(mainWindow));
  const smokeErrors = [];
  mainWindow.webContents.on('console-message', (_e, level, message) => {
    if (level >= 3) smokeErrors.push(message);
  });
  await mainWindow.loadURL(serverInstance.url);

  if (process.argv.includes('--smoke-test')) {
    await new Promise(r => setTimeout(r, 1200));
    const check = await mainWindow.webContents.executeJavaScript(`({
      title: document.title,
      hasDesktopBridge: Boolean(window.workbenchDesktop && window.workbenchDesktop.isElectron && typeof window.workbenchDesktop.pickDirectory === 'function'),
      hasHomeNav: document.body.innerText.includes('首页总览'),
      hasSidebar: Boolean(document.querySelector('.wb-sidebar')),
    })`);
    console.log('ELECTRON_SMOKE:', JSON.stringify({ ...check, errors: smokeErrors }));
    const ok = check.hasDesktopBridge && check.hasHomeNav && check.hasSidebar && smokeErrors.length === 0;
    mainWindow.close();
    if (!ok) process.exitCode = 1;
  }
}

ipcMain.handle('workbench:pickDirectory', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择工作区文件夹',
    properties: ['openDirectory'],
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

ipcMain.handle('workbench:openPath', async (_event, targetPath) => {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false, error: '路径无效' };
  const errMsg = await shell.openPath(targetPath.trim());
  return errMsg ? { ok: false, error: errMsg } : { ok: true };
});

ipcMain.handle('workbench:showInFolder', (_event, targetPath) => {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  shell.showItemInFolder(targetPath.trim());
  return true;
});

ipcMain.handle('workbench:saveMarkdownFile', async (_event, { defaultName = 'conversation.md', content = '' } = {}) => {
  if (!mainWindow) return { ok: false, canceled: true };
  const result = await dialog.showSaveDialog(mainWindow, {
    title: '导出对话为 Markdown',
    defaultPath: String(defaultName || 'conversation.md'),
    filters: [{ name: 'Markdown 文件', extensions: ['md'] }],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  writeFileSync(result.filePath, String(content || ''), 'utf8');
  return { ok: true, canceled: false, path: result.filePath };
});

ipcMain.handle('workbench:notify', (_event, { title, body }) => {
  if (Notification.isSupported()) {
    const n = new Notification({ title: String(title || '开发迭代'), body: String(body || '') });
    n.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
    n.show();
  }
  return true;
});

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  if (!isSmokeTest && !app.hasSingleInstanceLock()) return;
  void boot();
});

let quitting = false;
app.on('before-quit', event => {
  if (quitting || !serverInstance) return;
  event.preventDefault();
  quitting = true;
  const instance = serverInstance;
  serverInstance = null;
  void instance.close().finally(() => app.quit());
});

app.on('window-all-closed', () => {
  app.quit();
});
