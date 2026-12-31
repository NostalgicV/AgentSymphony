import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { Store } from '../src/storage/store.mjs';
import { AgyAcpRuntime } from '../src/providers/agy-acp-runtime.mjs';
import { EpochService } from '../src/core/service.mjs';
import { startWorkbenchServer } from '../src/server/http-server.mjs';

const mockScript = fileURLToPath(new URL('./fixtures/mock-agy-acp.mjs', import.meta.url));
const mockCodexScript = fileURLToPath(new URL('./fixtures/mock-codex.mjs', import.meta.url));
const mockExtMcpScript = fileURLToPath(new URL('./fixtures/mock-ext-mcp.mjs', import.meta.url));
const html = readFileSync(new URL('../dist/workbench.html', import.meta.url), 'utf8');

const dataDir = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-ui-'));
const storage = new Store(dataDir);
const provider = new AgyAcpRuntime({ command: process.execPath, args: [mockScript], storageDir: dataDir });
const service = new EpochService({
  storage,
  provider,
  codexCommand: process.execPath,
  codexArgsPrefix: [mockCodexScript],
});

// Seed an isolated temporary git workspace + iteration + tasks across statuses
const cwd = mkdtempSync(join(tmpdir(), 'dev-epoch-wb-uigit-'));
execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
execFileSync('git', ['config', 'user.email', 'ui@local'], { cwd, stdio: 'ignore' });
execFileSync('git', ['config', 'user.name', 'UI'], { cwd, stdio: 'ignore' });
writeFileSync(join(cwd, 'README.md'), '# Demo App\nInitial line\n', 'utf8');
writeFileSync(join(cwd, 'server.mjs'), 'export function start() {\n  return 3000;\n}\n', 'utf8');
execFileSync('git', ['add', '.'], { cwd, stdio: 'ignore' });
execFileSync('git', ['commit', '-m', 'init'], { cwd, stdio: 'ignore' });
// Create realistic unstaged diff + new file + binary installer to exercise Diff & File Preview Drawers
writeFileSync(join(cwd, 'server.mjs'), 'export function start(port = 4190) {\n  console.log("listening", port);\n  return port;\n}\n', 'utf8');
writeFileSync(join(cwd, 'feature.mjs'), 'export const enabled = true;\nexport const version = "0.2.0";\n', 'utf8');
writeFileSync(join(cwd, 'StreamKitSetup.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]));

await service.dispatch('POST', '/version', { project: cwd, id: 'v0.1', name: '首版迭代', status: 'active' });
await service.dispatch('POST', '/task', { project: cwd, version: 'v0.1', title: '联调 ACP 审批栏', status: 'coding', labels: ['ACP', '核心'] });
await service.dispatch('POST', '/task', { project: cwd, version: 'v0.1', title: '评审多会话上下文合并协议', status: 'review', labels: ['架构'] });
await service.dispatch('POST', '/task', { project: cwd, version: 'v0.1', title: '验证桌面端深浅色主题切换', status: 'testing', labels: ['UI'] });

const server = await startWorkbenchServer({ service, port: 0, html });
const errors = [];
let browser;

try {
  console.log('[ui] launching msedge...');
  browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--no-proxy-server'] });
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  page.on('pageerror', err => errors.push(String(err)));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

  console.log('[ui] navigating to', server.url);
  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.getByText('首页总览').waitFor({ timeout: 10000 });
  console.log('[ui] loaded workbench home');
  mkdirSync(new URL('../artifacts/', import.meta.url), { recursive: true });
  await page.getByText('工作台总览').waitFor({ timeout: 6000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-home.png', import.meta.url)) });

  // 1. Switch to Dual-View Board and verify both status & category views + add category
  console.log('[ui] clicking dual-view board tab...');
  await page.locator('.wb-nav-item', { hasText: '会话看板' }).click();
  await page.locator('[data-dual-board]').waitFor({ timeout: 6000 });
  await page.locator('[data-board-view="status"]').waitFor({ timeout: 6000 });
  await page.locator('[data-studio-select="按工作区筛选"]').waitFor({ timeout: 4000 });
  await page.locator('[data-studio-select="按标签筛选"] .st-select-trigger').click();
  await page.locator('[data-studio-select="按标签筛选"] .st-select-search').fill('需求');
  await page.locator('[data-studio-select="按标签筛选"] .st-select-opt', { hasText: '需求开发' }).waitFor({ timeout: 4000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-board-dropdown.png', import.meta.url)) });
  await page.keyboard.press('Escape');
  await page.locator('[data-board-save-view]').click();
  await page.getByLabel('保存视图名称').fill('日常盯盘');
  await page.getByRole('button', { name: '存', exact: true }).click();
  await page.locator('[data-board-saved-view]', { hasText: '日常盯盘' }).waitFor({ timeout: 4000 });
  // Verify Label Manager modal can pick from 24 colors, auto-rotate colors, dedupe duplicate colors, add AND delete labels
  await page.locator('[data-board-manage-cats]').click();
  await page.locator('[data-cat-manager-modal]').waitFor({ timeout: 4000 });
  assert.equal(await page.locator('[data-cat-manager-modal] [data-color-swatch]').count(), 24);
  const initialPreviewColor = await page.locator('[data-cat-mgr-preview]').evaluate(el => getComputedStyle(el).color);
  // Create a duplicate-colored tag (#ef4444 already used by 线上告警) and verify 一键去重配色 resolves it
  await page.locator('[data-cat-manager-modal] [data-color-swatch="#ef4444"]').click();
  await page.getByLabel('管理弹窗新标签名称').fill('临时测试标签');
  await page.locator('[data-cat-mgr-add-btn]').click();
  const tempCatRow = page.locator('[data-cat-mgr-row]', { hasText: '' }).filter({ has: page.locator('input[aria-label="编辑标签 临时测试标签"]') });
  await tempCatRow.waitFor({ timeout: 4000 });
  const nextPreviewColor = await page.locator('[data-cat-mgr-preview]').evaluate(el => getComputedStyle(el).color);
  assert.notEqual(nextPreviewColor, 'rgb(239, 68, 68)', `Expected auto-rotated color different from #ef4444, got ${nextPreviewColor}`);
  assert.ok(initialPreviewColor, 'Expected initial preview color');
  await page.locator('[data-cat-mgr-dedupe-btn]').waitFor({ timeout: 4000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-label-colors.png', import.meta.url)) });
  await page.locator('[data-cat-mgr-dedupe-btn]').click();
  await page.locator('[data-cat-mgr-dedupe-btn]').waitFor({ state: 'hidden', timeout: 4000 });
  await tempCatRow.locator('[data-cat-mgr-del]').click();
  await tempCatRow.waitFor({ state: 'hidden', timeout: 4000 });
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await page.waitForTimeout(180);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-board.png', import.meta.url)) });

  // 1b. Switch to Label & Search view and verify preset columns
  await page.locator('[data-board-mode-btn="category"]').click();
  await page.locator('[data-board-view="category"]').waitFor({ timeout: 6000 });
  await page.locator('[data-board-category="feature"]').waitFor({ timeout: 4000 });

  // Create a new project from sidebar button to keep later assertions covering project creation
  await page.getByRole('button', { name: '新建项目' }).click();
  await page.locator('[data-new-project-modal]').waitFor({ timeout: 4000 });
  const extraProjectPath = join(cwd, 'sub-app');
  await page.getByLabel('项目目录绝对路径').fill(extraProjectPath);
  await page.getByLabel('项目显示名称').fill('全新示例项目');
  await page.getByLabel('首个迭代号').fill('v1.0');
  await page.getByRole('button', { name: '创建项目' }).click();
  await page.locator('[data-new-project-modal]').waitFor({ state: 'hidden', timeout: 6000 });
  console.log('[ui] dual-view board + create project verified');

  // 2. Click workspace + button -> immediately creates a default-named session ("新对话") in ChatPane, preserves draft across navigation, and sends multimodal message
  console.log('[ui] creating instant default-named chat and verifying draft persistence...');
  await page.locator(`.wb-ws-quick-add[aria-label*="${basename(cwd)}"]`).first().click();
  await page.locator('[data-chat-session]').waitFor({ timeout: 6000 });
  const instantTitle = await page.locator('.wb-chat-title-btn').textContent();
  assert.equal(instantTitle?.trim(), '新对话', `Expected default session title 新对话, got: ${instantTitle}`);
  const createdSessionId = await page.locator('[data-chat-session]').getAttribute('data-chat-session');
  // Type draft, switch away to Board, then come back -> draft must remain intact!
  await page.getByLabel('输入对话消息').fill('切走前输入的草稿内容');
  await page.locator('.wb-nav-item', { hasText: '会话看板' }).click();
  await page.locator('[data-dual-board]').waitFor({ timeout: 6000 });
  await page.locator(`[data-sidebar-session="${createdSessionId}"]`).first().click();
  await page.locator(`[data-chat-session="${createdSessionId}"]`).waitFor({ timeout: 6000 });
  assert.equal(await page.getByLabel('输入对话消息').inputValue(), '切走前输入的草稿内容', 'Draft text must persist when switching away and back');
  // Rename inline right in ChatPane header
  await page.locator('.wb-chat-title-btn').click();
  await page.getByLabel('重命名会话标题').fill('UI 回归验证会话');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('.wb-chat-title-btn', { hasText: 'UI 回归验证会话' }).waitFor({ timeout: 4000 });
  // Attach image + local file + @workspace file directly inside ChatPane and send first message
  const initPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('input[type="file"]').setInputFiles({ name: 'mockup.png', mimeType: 'image/png', buffer: initPng });
  await page.getByLabel('引用工作区文件').click();
  await page.locator('[data-mention-popover] .wb-mention-item').first().waitFor({ timeout: 5000 });
  await page.getByLabel('输入对话消息').press('Enter');
  await page.getByLabel('输入对话消息').fill('请结合截图和文件开始分析');
  await page.waitForTimeout(140);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-newchat-multimodal.png', import.meta.url)) });
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText('已接收 1 张图片、1 份文件上下文').waitFor({ timeout: 6000 });
  await page.locator('[data-chat-state="idle"]').waitFor({ timeout: 6000 });
  console.log('[ui] entered live chat pane with instant default-named session + draft persistence + multimodal initial turn completed');

  // 3. Send a message that triggers Thinking + Permission Approval Bar
  await page.getByLabel('输入对话消息').fill('请执行命令 APPROVE_TEST');
  await page.getByRole('button', { name: '发送' }).click();

  // Wait for Approval Bar & waiting_approval badge
  await page.locator('[data-approval-bar]').waitFor({ timeout: 6000 });
  const waitingText = await page.locator('[data-chat-state="waiting_approval"]').textContent();
  assert.equal(waitingText, '待授权');
  console.log('[ui] approval bar visible, testing mid-turn steering & approving...');
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-chat-approval.png', import.meta.url)) });

  // Verify composer stays unlocked while busy & supports mid-turn queued steering
  assert.equal(await page.getByLabel('输入对话消息').isDisabled(), false, 'Composer should remain unlocked during busy state for mid-turn steering');
  await page.getByLabel('输入对话消息').fill('运行中排队插话：请补充边界单测');
  await page.locator('[data-steer-queue-btn]').waitFor({ timeout: 3000 });
  await page.locator('[data-steer-interrupt-btn]').waitFor({ timeout: 3000 });
  await page.locator('[data-steer-queue-btn]').click();
  await page.locator('[data-steer-queue]').waitFor({ timeout: 3000 });
  await page.waitForTimeout(120);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-steer-queue.png', import.meta.url)) });
  await page.locator('[data-steer-cancel]').first().click();
  await page.locator('[data-steer-queue]').waitFor({ state: 'detached', timeout: 3000 });
  console.log('[ui] mid-turn steering queue + cancel verified');

  // Click Allow Once and verify streaming reply completes
  await page.locator('[data-approval-option="allow_once"]').click();
  await page.getByText('用户已批准').waitFor({ timeout: 6000 });
  await page.locator('[data-chat-state="idle"]').waitFor({ timeout: 6000 });
  console.log('[ui] streaming reply completed');

  // 3a-2. Trigger AI interactive Question Card (single-select + multi-select + custom input)
  await page.getByLabel('输入对话消息').fill('帮我确认方案 QUESTION_TEST');
  await page.getByRole('button', { name: '发送' }).click();
  await page.locator('[data-question-card]').waitFor({ timeout: 6000 });
  assert.equal(await page.locator('[data-chat-state="waiting_input"]').textContent(), '待回复');
  await page.locator('[data-question-opt="arch:0"]').click();
  await page.locator('[data-question-opt="extras:0"]').click();
  await page.locator('[data-question-custom="extras"]').fill('附带导出 MD');
  await page.waitForTimeout(140);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-question-card.png', import.meta.url)) });
  await page.locator('[data-question-submit]').click();
  await page.getByText('arch=swimlane').waitFor({ timeout: 6000 });
  await page.locator('[data-chat-state="idle"]').waitFor({ timeout: 6000 });
  console.log('[ui] AI interactive question card verified');

  // 3b. Send a rich multi-search + Markdown + GFM table + Thinking prompt
  await page.getByLabel('输入对话消息').fill('请对比分布式锁 TABLE_TEST');
  await page.getByRole('button', { name: '发送' }).click();
  await page.locator('.wb-md-table').waitFor({ timeout: 6000 });
  await page.locator('[data-chat-state="idle"]').waitFor({ timeout: 6000 });
  assert.ok(await page.locator('.wb-md-hr').count() >= 1, 'Expected horizontal rule');
  assert.ok(await page.locator('.wb-md-quote').count() >= 1, 'Expected blockquote');
  assert.ok(await page.locator('.wb-code-block').count() >= 1, 'Expected code block');
  // By default, all 7 search_web calls + thinking are collapsed into ONE single quiet summary line!
  const summaryText = await page.locator('.wb-thought-toggle').last().textContent();
  assert.ok(summaryText.includes('已搜索网页 7 次'), `Expected aggregated search summary, got: ${summaryText}`);
  assert.equal(await page.locator('.wb-tool-group').count(), 0, 'Tool group should be collapsed by default');
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-chat-collapsed.png', import.meta.url)) });
  // Expand the unified process timeline to verify grouped searches + markdown thinking rail
  await page.locator('.wb-thought-toggle').last().click();
  await page.locator('.wb-tool-group').waitFor({ timeout: 4000 });
  assert.equal(await page.locator('.wb-step-more-btn').count(), 1, 'Expected "+2 more" button for 7 searches');
  await page.mouse.move(10, 10);
  await page.waitForTimeout(220);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-chat-redesign-light.png', import.meta.url)) });
  await page.getByTitle('切换浅色/深色').click();
  await page.mouse.move(10, 10);
  const darkCheck = await page.evaluate(() => {
    const luma = sel => {
      const el = document.querySelector(sel);
      if (!el) return -1;
      const m = getComputedStyle(el).backgroundColor.match(/\d+/g);
      if (!m || m.length < 3) return -1;
      return Math.round(0.299 * +m[0] + 0.587 * +m[1] + 0.114 * +m[2]);
    };
    return {
      isDark: document.documentElement.classList.contains('dark'),
      btnLuma: luma('.wb-side-foot .wb-btn'),
      activeSessionLuma: luma('.wb-session-item.active'),
      chatBgLuma: luma('.wb-chat-pane'),
    };
  });
  assert.equal(darkCheck.isDark, true);
  assert.ok(darkCheck.btnLuma >= 0 && darkCheck.btnLuma < 80, `Expected dark button bg, got luma ${darkCheck.btnLuma}`);
  assert.ok(darkCheck.activeSessionLuma >= 0 && darkCheck.activeSessionLuma < 80, `Expected dark active session bg, got luma ${darkCheck.activeSessionLuma}`);
  assert.ok(darkCheck.chatBgLuma >= 0 && darkCheck.chatBgLuma < 60, `Expected dark chat bg, got luma ${darkCheck.chatBgLuma}`);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-chat-redesign-dark.png', import.meta.url)) });
  await page.getByTitle('切换浅色/深色').click();
  console.log('[ui] rich markdown + unified process timeline + dark mode verified');

  // 3c. Verify @file autocomplete + image attachment + Code Changes Bar & Diff Drawer
  await page.getByLabel('引用工作区文件').click();
  await page.locator('[data-mention-popover]').waitFor({ timeout: 5000 });
  await page.locator('.wb-mention-item').first().waitFor({ timeout: 5000 });
  await page.getByLabel('输入对话消息').press('Enter');
  await page.locator('[data-attachment-tray] .wb-att-file-chip').waitFor({ timeout: 4000 });
  // Attach a valid 1x1 PNG via hidden file input
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('input[type="file"]').setInputFiles({ name: 'ui-shot.png', mimeType: 'image/png', buffer: pngBuf });
  await page.locator('[data-attachment-tray] .wb-att-img-chip').waitFor({ timeout: 4000 });
  await page.getByLabel('输入对话消息').fill('请结合附件代码和截图检查');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByText('已接收 1 张图片、1 份文件上下文').waitFor({ timeout: 6000 });
  await page.locator('[data-chat-state="idle"]').waitFor({ timeout: 6000 });
  // Open Code Changes Diff Drawer and verify real git diff lines
  await page.locator('[data-changes-bar]').waitFor({ timeout: 6000 });
  await page.locator('[data-changes-bar]').click();
  await page.locator('[data-diff-drawer]').waitFor({ timeout: 5000 });
  await page.locator('.st-diff-line-add').first().waitFor({ timeout: 5000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-tier1-diff.png', import.meta.url)) });
  await page.getByTitle('关闭审阅面板').click();
  console.log('[ui] @file mention + image attachment + git diff drawer verified');

  // 3c-2. Verify clickable file:// chips + Multi-Tab FilePreviewDrawer (code highlight, markdown, binary)
  await page.getByLabel('输入对话消息').fill('输出文件链接 FILE_CHIPS_TEST');
  await page.getByRole('button', { name: '发送' }).click();
  await page.locator('[data-file-chip]').first().waitFor({ timeout: 6000 });
  await page.locator('[data-chat-state="idle"]').waitFor({ timeout: 6000 });
  // Ensure raw file:/// URLs do NOT leak into prose
  const proseText = await page.locator('.wb-assistant-prose').last().textContent();
  assert.ok(!proseText.includes('file:///'), `Raw file:// URL leaked: ${proseText}`);
  // Click server.mjs chip -> code preview with highlighted lines L1-L3
  await page.locator('.wb-file-chip', { hasText: 'server.mjs' }).first().click();
  await page.locator('[data-file-preview-drawer]').waitFor({ timeout: 5000 });
  await page.locator('.st-code-row.hl').first().waitFor({ timeout: 5000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-file-preview-code.png', import.meta.url)) });
  // Click README.md chip -> adds second tab with rendered markdown
  await page.locator('.wb-file-chip', { hasText: 'README.md' }).click();
  await page.locator('[data-preview-markdown]').waitFor({ timeout: 5000 });
  // Click StreamKitSetup.exe chip -> adds third tab with binary empty-state card
  await page.locator('.wb-file-chip', { hasText: 'StreamKitSetup.exe' }).click();
  await page.locator('[data-preview-binary]').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.st-preview-tab').count(), 3);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-file-preview-binary.png', import.meta.url)) });
  await page.getByTitle('关闭文件预览').click();
  console.log('[ui] file:// chips + multi-tab file preview drawer verified');

  // 3d. Verify composer bottom-bar horizontal alignment + Sidebar SVG Pin/Archive + Ctrl+K
  const composerCenters = await page.evaluate(() => {
    const els = [
      document.querySelector('[aria-label="添加图片附件"]'),
      document.querySelector('[aria-label="引用工作区文件"]'),
      ...document.querySelectorAll('.wb-composer-pickers .st-select-trigger'),
    ].filter(Boolean);
    return els.map(el => {
      const r = el.getBoundingClientRect();
      return Math.round((r.top + r.bottom) / 2);
    });
  });
  assert.ok(composerCenters.length >= 3, 'Expected composer icon & picker triggers');
  const maxSpread = Math.max(...composerCenters) - Math.min(...composerCenters);
  assert.ok(maxSpread <= 2, `Expected aligned composer bottom controls (<=2px), got spread ${maxSpread}px: ${composerCenters.join(',')}`);

  await page.locator('.wb-session-row').first().hover();
  await page.waitForTimeout(160);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-tier1-polish.png', import.meta.url)) });
  await page.getByLabel('置顶对话').first().click();
  await page.locator('[data-pinned-group]').waitFor({ timeout: 4000 });
  await page.keyboard.press('Control+k');
  await page.locator('[data-command-palette]').waitFor({ timeout: 4000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-tier1-cmdk.png', import.meta.url)) });
  await page.keyboard.press('Escape');
  console.log('[ui] composer alignment + sidebar SVG pin/archive + Ctrl+K verified');

  // 3e. Verify Long-Conversation Navigation: Ctrl+F Search + Outline Drawer + Export Menu + Edit & Branch-Rerun
  const origSessionId = await page.locator('[data-chat-session]').getAttribute('data-chat-session');
  // Ctrl+F in-chat search
  await page.keyboard.press('Control+f');
  await page.locator('[data-chat-search-bar]').waitFor({ timeout: 4000 });
  await page.locator('[data-chat-search-input]').fill('FILE_CHIPS_TEST');
  await page.locator('[data-search-count]', { hasText: '1 /' }).waitFor({ timeout: 4000 });
  // Open Outline Drawer while search bar is visible -> capture screenshot
  await page.locator('[data-outline-toggle]').click();
  await page.locator('[data-chat-outline]').waitFor({ timeout: 4000 });
  const outlineCount = await page.locator('[data-outline-turn]').count();
  assert.ok(outlineCount >= 3, `Expected >=3 turns in outline drawer, got ${outlineCount}`);
  await page.locator('[data-outline-turn]').first().click();
  await page.waitForTimeout(180);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-chat-outline.png', import.meta.url)) });
  // Close search via Escape
  await page.locator('[data-chat-search-input]').press('Escape');
  assert.equal(await page.locator('[data-chat-search-bar]').count(), 0);
  // Open Export menu and verify all 3 export actions render
  await page.locator('[data-export-toggle]').click();
  await page.locator('[data-export-menu]').waitFor({ timeout: 4000 });
  assert.equal(await page.locator('[data-export-action]').count(), 3);
  await page.locator('[data-export-action="clean"]').click();
  await page.locator('[data-export-toast]').waitFor({ timeout: 4000 });
  // Close outline drawer before testing Edit & Branch-Rerun
  await page.locator('[data-outline-toggle]').click();
  // Hover second user message and click Edit & Rerun
  const secondUserTurn = page.locator('[data-msg-role="user"]').nth(1);
  await secondUserTurn.scrollIntoViewIfNeeded();
  await secondUserTurn.hover();
  await secondUserTurn.locator('[data-edit-rerun-btn]').click();
  await page.locator('[data-edit-rerun-box]').waitFor({ timeout: 4000 });
  await page.locator('[data-edit-rerun-input]').fill('修改第二轮问题：请改为输出精简清单');
  await page.waitForTimeout(160);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-edit-rerun.png', import.meta.url)) });
  await page.locator('[data-edit-rerun-submit]').click();
  // Wait for switch to new branched session and idle completion
  await page.waitForFunction(oldId => {
    const el = document.querySelector('[data-chat-session]');
    return el && el.getAttribute('data-chat-session') !== oldId;
  }, origSessionId, { timeout: 8000 });
  await page.locator('[data-chat-state="idle"]').waitFor({ timeout: 8000 });
  const branchedTitle = await page.locator('.wb-chat-title-btn').textContent();
  assert.ok(branchedTitle.includes('重问'), `Expected branched rerun title to include 重问, got: ${branchedTitle}`);
  // Switch back to original session for Step 4 graph assertions
  await page.locator(`[data-sidebar-session="${origSessionId}"]`).first().click();
  await page.locator(`[data-chat-session="${origSessionId}"]`).waitFor({ timeout: 6000 });
  console.log('[ui] Ctrl+F search + outline drawer + markdown export + edit & branch-rerun verified');

  // 3f. Verify Rules & Prompts Library + Native Project Sync + Active Rules Pill + Slash Command Templates
  await page.locator('[data-nav-rules]').click();
  await page.locator('[data-rules-view]').waitFor({ timeout: 5000 });
  await page.locator('[data-rules-import-presets]').click();
  await page.locator('[data-rule-card]').nth(4).waitFor({ timeout: 5000 });
  // Create a custom project rule and mount it to the live workspace `cwd`
  await page.locator('[data-rules-new]').click();
  await page.locator('[data-rule-title]').fill('严格 TypeScript 与中文注释规范');
  await page.locator('[data-rule-content]').fill('# 规范\n- 所有导出函数必须包含清晰边界检查。\n- 使用简洁中文解释关键设计取舍。');
  await page.locator(`[data-project-rule-toggle="${cwd.replace(/\\/g, '\\\\')}"]`).check();
  await page.locator('[data-rule-save]').click();
  await page.locator('[data-rules-notice]', { hasText: '原生同步' }).waitFor({ timeout: 5000 });
  // Verify native .agents/rules/dev-epoch-*.md file actually exists on disk!
  const syncedFiles = readdirSync(join(cwd, '.agents', 'rules')).filter(f => f.startsWith('dev-epoch-') && f.endsWith('.md'));
  assert.ok(syncedFiles.length >= 1, 'Expected native .agents/rules/dev-epoch-*.md file on disk');
  await page.waitForTimeout(160);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-rules-library.png', import.meta.url)) });

  // Switch back to original chat -> verify Active Rules Pill + Popover + `/` Slash Command with {{variable}} fill
  await page.locator(`[data-sidebar-session="${origSessionId}"]`).first().click();
  await page.locator(`[data-chat-session="${origSessionId}"]`).waitFor({ timeout: 6000 });
  await page.locator('[data-active-rules-pill]').waitFor({ timeout: 5000 });
  await page.locator('[data-active-rules-pill]').click();
  await page.locator('[data-active-rules-popover]').waitFor({ timeout: 4000 });
  // Switch to 快捷提示词 tab and create/edit a prompt inline without leaving ChatPane
  await page.locator('[data-rules-pop-tab="prompts"]').click();
  await page.locator('[data-rules-pop-new]').click();
  await page.locator('[data-rules-inline-editor]').waitFor({ timeout: 4000 });
  await page.getByLabel('提示词标题').fill('对话内新建提示词');
  await page.getByLabel('提示词内容').fill('请先给出简要方案再动手改动。');
  await page.locator('[data-rules-inline-save]').click();
  await page.locator('[data-active-rules-popover]', { hasText: '对话内新建提示词' }).waitFor({ timeout: 4000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-chat-rules-editor.png', import.meta.url)) });
  // Trigger `/` slash prompt picker while active rules popover is visible
  await page.locator('[data-slash-trigger]').click();
  await page.locator('[data-slash-popover]').waitFor({ timeout: 4000 });
  await page.locator('[data-slash-item="review"]').click();
  await page.locator('[data-slash-vars-box]').waitFor({ timeout: 4000 });
  await page.locator('[data-slash-var-input]').first().fill('src/web/rules-view.mjs');
  await page.waitForTimeout(160);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-chat-rules-slash.png', import.meta.url)) });
  await page.locator('[data-slash-vars-apply]').click();
  const expandedDraft = await page.getByLabel('输入对话消息').inputValue();
  assert.ok(expandedDraft.includes('src/web/rules-view.mjs'), `Expected expanded template var in composer, got: ${expandedDraft}`);
  await page.getByLabel('输入对话消息').fill('');
  console.log('[ui] rules library + native workspace sync + active rules pill + /slash variable template verified');

  // 3g. Verify AI Orchestrator View (Visual Orchestrator Canvas + Agents + Providers + External MCP JSON Import & Tool Discovery + Live Delegation Card)
  await page.locator('[data-nav-orchestrator]').click();
  await page.locator('[data-orchestrator-view]').waitFor({ timeout: 5000 });
  await page.locator('[data-orch-tab="agents"]').click();
  await page.locator('[data-orch-import-agents]').click();
  await page.locator('[data-agent-card]').nth(3).waitFor({ timeout: 5000 });
  // Configure DeepSeek provider in Settings → 模型与供应商
  await page.locator('[data-open-settings]').click();
  await page.locator('[data-settings-modal]').waitFor({ timeout: 4000 });
  await page.locator('[data-settings-tab="models"]').click();
  await page.locator('[data-settings-models]').waitFor({ timeout: 4000 });
  await page.locator('[data-prov-tpl="deepseek-official"]').click();
  await page.locator('[data-provider-key]').fill('sk-ui-demo-key-4321');
  await page.locator('[data-provider-save]').click();
  await page.locator('[data-orch-notice]').waitFor({ timeout: 4000 });
  await page.keyboard.press('Escape');
  await page.locator('[data-nav-orchestrator]').click();
  await page.locator('[data-orchestrator-view]').waitFor({ timeout: 5000 });
  // Import & test external Stdio MCP
  await page.locator('[data-orch-tab="mcp"]').click();
  await page.locator('[data-orch-mcp]').waitFor({ timeout: 4000 });
  await page.locator('[data-orch-import-mcp]').click();
  await page.locator('[data-mcp-import-textarea]').fill(JSON.stringify({
    mcpServers: {
      docs_mcp: { command: process.execPath, args: [mockExtMcpScript] },
    },
  }, null, 2));
  await page.locator('[data-mcp-import-submit]').click();
  await page.locator('[data-mcp-test]').waitFor({ timeout: 5000 });
  await page.locator('[data-mcp-test]').click();
  await page.getByText('lookup_doc').waitFor({ timeout: 6000 });
  // Bind external MCP whitelist to the Researcher specialist, test Codex model probe, & capture screenshot
  await page.locator('[data-orch-tab="agents"]').click();
  await page.locator('[data-agent-card]', { hasText: 'MCP 资料调研专精' }).click();
  await page.locator('[data-agent-mcp-toggle]').first().check();
  await page.locator('[data-agent-save]').click();
  await page.locator('[data-orch-notice]', { hasText: '已保存专精角色' }).waitFor({ timeout: 5000 });
  await page.locator('[data-agent-card]', { hasText: '重型编码专精' }).click();
  await page.locator('[data-agent-test]').click();
  await page.locator('[data-agent-test-result="ok"]').waitFor({ timeout: 8000 });
  await page.waitForTimeout(160);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-orchestrator.png', import.meta.url)) });
  // Import 4 visual orchestrator presets, click an edge pill, preview compiled protocol, and capture canvas screenshot
  await page.locator('[data-orch-tab="orchestrators"]').click();
  await page.locator('[data-orch-import-presets]').click();
  await page.locator('[data-orchestrator-card]').nth(3).waitFor({ timeout: 5000 });
  await page.locator('[data-orchestrator-card]', { hasText: '深度攻坚' }).click();
  await page.locator('[data-orch-canvas-shell]').waitFor({ timeout: 4000 });
  await page.locator('[data-orch-edge-pill]', { hasText: '攻坚编码' }).click();
  await page.locator('[data-orch-route-inspector]').waitFor({ timeout: 4000 });
  await page.waitForTimeout(220);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-orchestrator-canvas.png', import.meta.url)) });
  await page.locator('[data-orch-preview-btn]').click();
  await page.locator('[data-orch-preview-text]').waitFor({ timeout: 4000 });
  const previewTxt = await page.locator('[data-orch-preview-text]').textContent();
  assert.ok(previewTxt.includes('深度攻坚') && previewTxt.includes('xhigh'), 'Expected compiled protocol preview to include orchestrator name & override');
  await page.locator('[data-orch-preview-modal]').getByRole('button', { name: '关闭', exact: true }).click();

  // Verify clicking + 新建对话 immediately creates a default-named session ("新对话") inside ChatPane
  await page.getByRole('button', { name: '+ 新建对话' }).click();
  await page.locator('[data-chat-session]').waitFor({ timeout: 6000 });
  const quickCreatedId = await page.locator('[data-chat-session]').getAttribute('data-chat-session');
  assert.notEqual(quickCreatedId, origSessionId, 'Expected a brand-new session id');
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-newchat-modal.png', import.meta.url)) });

  // Verify chat header multi-select label popover updates sessionPrefs.categories and context-jumps to Board
  await page.locator(`[data-sidebar-session="${origSessionId}"]`).first().click();
  await page.locator(`[data-chat-session="${origSessionId}"]`).waitFor({ timeout: 6000 });
  await page.locator('[data-chat-cat-btn]').waitFor({ timeout: 5000 });
  await page.locator('[data-chat-cat-btn]').click();
  await page.locator('[data-chat-cat-pop] button', { hasText: '需求开发' }).click();
  await page.locator('[data-chat-cat-btn]', { hasText: '需求开发' }).waitFor({ timeout: 4000 });
  await page.locator('[data-chat-cat-pop] button', { hasText: '优化重构' }).click();
  await page.locator('[data-chat-cat-btn]', { hasText: '+1' }).waitFor({ timeout: 4000 });
  await page.locator('[data-chat-cat-open-board]').click();
  await page.locator('[data-board-view="category"]').waitFor({ timeout: 6000 });
  await page.locator('[data-studio-select="按标签筛选"] .st-select-label', { hasText: '需求开发' }).waitFor({ timeout: 4000 });
  await page.locator('[data-board-category="feature"] [data-board-card]').first().waitFor({ timeout: 6000 });
  await page.locator('[data-board-category="refactor"] [data-board-card]').first().waitFor({ timeout: 6000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-board-newchat.png', import.meta.url)) });
  await page.locator('[data-board-mode-btn="status"]').click();
  await page.locator('[data-board-view="status"] [data-board-card]').first().waitFor({ timeout: 6000 });
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-board.png', import.meta.url)) });
  console.log('[ui] chat header multi-label pill + dual-column board + context-aware board jump + saved view verified');

  // Trigger a live Codex specialist delegation from origSessionId and verify DelegationRunCard in ChatPane
  const codexAgent = Object.values(storage.read().agents).find(a => a.engine === 'codex' && a.capability === 'write');
  assert.ok(codexAgent, 'Expected Codex write specialist preset');
  await page.locator(`[data-sidebar-session="${origSessionId}"]`).first().click();
  await page.locator(`[data-chat-session="${origSessionId}"]`).waitFor({ timeout: 6000 });
  await service.orchestrator.delegateTask({
    callerSessionId: origSessionId,
    agentId: codexAgent.id,
    brief: '实现 demo-feature.mjs 并运行测试：mvn -Pdev -Dtest=UserStatisticsControllerTest,UserStatisticsServiceImplTest,UserStatisticsCoreTest,UserStatisticsDetailCoreTest,UserStatisticsMapperXmlTest,UserCustomGroupControllerTest,UserCustomGroupServiceImplTest,UserCustomGroupExportTest test',
    cwdOverride: cwd,
  });
  await page.locator('[data-delegation-dock]').waitFor({ timeout: 6000 });
  // Verify delegation card is interleaved INSIDE the assistant turn ABOVE its prose reply (never burying the final reply!)
  const inlineOrderOk = await page.evaluate(() => {
    const turn = document.querySelector('article[data-msg-role="assistant"]:has([data-turn-delegations])');
    if (!turn) return false;
    const del = turn.querySelector('[data-turn-delegations]');
    const prose = turn.querySelector('.wb-assistant-prose');
    if (!del || !prose) return false;
    return Boolean(del.compareDocumentPosition(prose) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  assert.equal(inlineOrderOk, true, 'Expected delegation card interleaved inside assistant turn ABOVE final prose reply');
  const delCard = page.locator('[data-delegation-card]').first();
  await delCard.scrollIntoViewIfNeeded();
  if (await delCard.locator('.wb-del-body').count() === 0) {
    await delCard.locator('.wb-del-head').click();
  }
  await page.getByText('src/demo-feature.mjs').waitFor({ timeout: 4000 });
  // Ensure unbreakable long strings (-Dtest=Class1,Class2,...) wrap cleanly inside card bounds without overflowing
  const delNoOverflow = await page.evaluate(() => {
    const card = document.querySelector('[data-delegation-card]');
    const brief = card?.querySelector('.wb-del-brief');
    if (!card || !brief) return false;
    return card.scrollWidth <= card.clientWidth + 1 && brief.scrollWidth <= brief.clientWidth + 1;
  });
  assert.equal(delNoOverflow, true, 'Expected DelegationRunCard long unbroken text to wrap inside card bounds without horizontal overflow');
  // Verify delegated specialist child session folds neatly under its parent Hub session in the sidebar
  await page.locator(`[data-sidebar-del-toggle="${origSessionId}"]`).waitFor({ timeout: 5000 });
  await page.locator(`[data-sidebar-del-toggle="${origSessionId}"]`).click();
  // Verify per-turn multi-model token strip (Hub + Codex specialist) & expanded breakdown table + header total popover
  await delCard.locator('[data-delegation-tokens="8760"]').waitFor({ timeout: 4000 });
  const turnTokStrip = page.locator('article[data-msg-role="assistant"]:has([data-turn-delegations]) [data-turn-tokens]').first();
  await turnTokStrip.waitFor({ timeout: 4000 });
  assert.equal(await turnTokStrip.getAttribute('data-total-tokens'), String(1420 + 8760), 'Expected turn total tokens = Hub (1420) + Codex (8760)');
  await turnTokStrip.locator('.wb-tok-strip-head').click();
  await turnTokStrip.locator('.wb-tok-table').waitFor({ timeout: 3000 });
  await turnTokStrip.scrollIntoViewIfNeeded();
  await page.waitForTimeout(160);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-delegation-card.png', import.meta.url)) });
  // Verify header conversation cumulative token pill & popover + composer context meter & quota popover
  await page.locator('[data-context-meter]').waitFor({ timeout: 3000 });
  await page.locator('[data-quota-btn]').click();
  await page.locator('[data-quota-popover]').waitFor({ timeout: 4000 });
  await page.locator('[data-quota-popover]').getByText('Gemini Models').waitFor({ timeout: 3000 });
  await page.waitForTimeout(140);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-quota-popover.png', import.meta.url)) });
  // Switch to ChatGPT (Codex) tab inside quota popover and verify 5h/weekly bars + credits
  await page.locator('[data-quota-tab="codex"]').click();
  await page.locator('[data-quota-popover]').getByText('ChatGPT · Codex').waitFor({ timeout: 3000 });
  await page.locator('[data-quota-popover]').getByText('63%').waitFor({ timeout: 3000 });
  await page.waitForTimeout(140);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-quota-chatgpt.png', import.meta.url)) });
  await page.keyboard.press('Escape');

  await page.locator('[data-session-tokens-pill]').click();
  await page.locator('[data-session-tokens-popover]').waitFor({ timeout: 3000 });
  await page.waitForTimeout(140);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-tokens-popover.png', import.meta.url)) });
  await page.keyboard.press('Escape');
  // Click "查看专精轮次 →" -> jump into specialist turn -> click "← 返回中枢" -> return cleanly to Hub session
  await delCard.locator('[data-delegation-open]').click();
  await page.locator(`[data-back-to-hub="${origSessionId}"]`).waitFor({ timeout: 5000 });
  await page.locator(`[data-back-to-hub="${origSessionId}"]`).click();
  await page.locator(`[data-chat-session="${origSessionId}"]`).waitFor({ timeout: 5000 });
  console.log('[ui] AI orchestrator view + inline turn delegations + bidirectional turn jump + sidebar fold verified');

  // 4. Seed a bound task + forked branch + standalone session, then locate in Unified Open Workspace Graph
  const liveSessionId = await page.locator('[data-chat-session]').getAttribute('data-chat-session');
  const firstTaskId = Object.keys(storage.read().tasks)[0];
  await service.dispatch('POST', '/bind', { sessionId: liveSessionId, project: cwd, versions: ['v0.1'], tasks: firstTaskId ? [firstTaskId] : [], labels: ['核心', '架构'] });
  await service.dispatch('POST', '/session/pref', { sessionId: liveSessionId, category: 'feature' });
  const forked = await service.dispatch('POST', '/session/fork', { parentId: liveSessionId, project: cwd, versions: ['v0.1'], name: '优化方案分支' });
  await service.dispatch('POST', '/session/create', { project: cwd, name: '独立调研会话' });

  await page.getByRole('button', { name: '关系图定位' }).click();
  await page.locator('[data-canvas-graph]').waitFor({ timeout: 6000 });
  await page.locator('[data-workspace-canvas]').first().waitFor({ timeout: 6000 });
  await page.locator('[data-lineage-inspector]').waitFor({ timeout: 6000 });
  // Ensure old dual List/Graph toggle, collapsible swimlane frame, and "全部工作区" option are gone
  assert.equal(await page.locator('[data-canvas-list]').count(), 0, 'Legacy list view should be merged into unified graph');
  assert.equal(await page.locator('.st-swim-head').count(), 0, 'Collapsible workspace box header should be removed');
  const wsTriggerText = await page.locator('[data-studio-select="画布工作区"] .st-select-label').textContent();
  assert.ok(!wsTriggerText.includes('全部工作区'), `Expected concrete workspace selected, got: ${wsTriggerText}`);

  // Verify Project -> Category filter in topbar (iteration/task filters removed)
  assert.equal(await page.locator('[data-studio-select="画布迭代"]').count(), 0, 'Legacy iteration select should be replaced by category');
  assert.equal(await page.locator('[data-studio-select="画布任务"]').count(), 0, 'Legacy task select should be removed');
  await page.locator('[data-studio-select="画布标签"] .st-select-trigger').click();
  await page.locator('.st-select-opt', { hasText: '需求开发' }).click();
  // Unlabeled standalone session is filtered out by label 'feature'
  assert.equal(await page.locator('.st-standalone-card', { hasText: '独立调研会话' }).count(), 0);
  assert.equal(await page.locator(`[data-graph-node="${liveSessionId}"]`).count(), 1);
  await page.waitForTimeout(150);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-graph-cascade.png', import.meta.url)) });
  // Reset back to All Labels so full DAG + standalone card show in screenshots
  await page.locator('[data-studio-select="画布标签"] .st-select-trigger').click();
  await page.locator('.st-select-opt', { hasText: '全部标签' }).click();
  await page.locator('.st-standalone-card', { hasText: '独立调研会话' }).waitFor({ timeout: 4000 });

  // Click forked node -> verify upstream jump card in right-hand "来龙去脉" inspector + semantic edge pill + card model/context telemetry
  await page.locator(`[data-graph-node="${forked.childId}"]`).click();
  await page.locator('[data-card-telemetry]').first().waitFor({ timeout: 4000 });
  await page.locator('.st-edge-pill').first().waitFor({ timeout: 4000 });
  await page.locator(`[data-jump-node="${liveSessionId}"]`).waitFor({ timeout: 4000 });
  await page.waitForTimeout(180);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-graph.png', import.meta.url)) });
  console.log('[ui] unified open workspace graph + project/category filter + lineage inspector verified');

  // Verify checkbox multi-select batch bar -> open Smart Adaptive Merge Modal with editable handoff.md
  await page.locator('.st-swim-check').nth(0).click();
  await page.locator('.st-swim-check').nth(1).click();
  await page.locator('[data-batch-bar]').waitFor({ timeout: 4000 });
  await page.getByRole('button', { name: '合并所选上下文 →' }).click();
  await page.locator('.st-merge-dialog').waitFor({ timeout: 4000 });
  await page.getByRole('button', { name: '生成交接单并预览 →' }).click();
  await page.locator('[data-merge-strategy="direct"]').waitFor({ timeout: 6000 });
  await page.locator('[data-handoff-editor]').waitFor({ timeout: 4000 });
  await page.waitForTimeout(150);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-smart-merge.png', import.meta.url)) });
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '取消选择' }).click();
  console.log('[ui] smart adaptive merge modal + editable handoff.md verified');

  await page.getByLabel('搜索画布会话').fill('独立调研');
  await page.locator('.st-standalone-card', { hasText: '独立调研会话' }).waitFor({ timeout: 4000 });
  await page.getByLabel('清空搜索').click();
  await page.locator(`[data-graph-node="${forked.childId}"]`).click();

  // 5. Toggle dark theme on unified swimlane graph
  await page.getByTitle('切换浅色/深色').click();
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
  assert.equal(isDark, true);
  await page.waitForTimeout(160);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/workbench-dark.png', import.meta.url)) });

  assert.deepEqual(errors, [], `Browser errors encountered: ${errors.join('; ')}`);
  console.log('UI regression passed: Board, New Chat, Streaming + Approval Bar, Relationship Graph, Dark Theme (0 browser errors).');
} catch (err) {
  console.error('[ui] browser errors:', errors);
  if (browser) {
    const pages = browser.contexts().flatMap(c => c.pages());
    if (pages[0]) {
      const txt = await pages[0].locator('[data-chat-session]').textContent().catch(() => '');
      console.error('[ui] chat-session text:', txt.slice(0, 500));
    }
  }
  throw err;
} finally {
  if (browser) await browser.close();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
}
