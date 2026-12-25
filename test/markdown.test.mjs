import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownView } from '../src/web/markdown.mjs';

function renderMd(text) {
  return renderToStaticMarkup(React.createElement(MarkdownView, { text }));
}

test('MarkdownView renders multi-level nested lists inside ordered lists without flattening', () => {
  const md = [
    '1. **左侧窄栏（编排器方案列表）**',
    '   - 展示所有已创建的编排器卡片',
    '   - 支持 **新建空白编排器**',
    '2. **中间主区（图形化编排画布）**',
    '   - 顶部轻量工具栏：`保存编排器`',
    '   - **双向友好的连线操作**：',
    '     - **拖拽连线**：从手柄拖到节点',
    '     - **点击连线**：点开连线模式',
    '   - 胶囊标签：`资料调研 · //`',
    '3. **右侧上下文检查器**',
    '   - 基本信息',
  ].join('\n');

  const html = renderMd(md);

  // Single top-level <ol> containing nested <ul> and 3rd-level <ul>
  assert.equal((html.match(/<ol class="wb-md-list wb-md-ol">/g) || []).length, 1);
  assert.ok(html.includes('<li><strong>左侧窄栏（编排器方案列表）</strong><ul class="wb-md-list"><li>展示所有已创建的编排器卡片</li>'));
  assert.ok(html.includes('<li><strong>双向友好的连线操作</strong>：<ul class="wb-md-list"><li><strong>拖拽连线</strong>：从手柄拖到节点</li><li><strong>点击连线</strong>：点开连线模式</li></ul></li>'));
  assert.ok(html.includes('<code class="wb-inline-code">保存编排器</code>'));
  assert.ok(html.includes('<code class="wb-inline-code">资料调研 · //</code>'));
  assert.ok(!html.includes('</strong> - '), 'nested bullet must not be flattened with " - "');
});

test('MarkdownView keeps 2-space indented nested bullets inside parent ordered list', () => {
  const md = [
    '1. 父项一',
    '  - 子项 A',
    '  - 子项 B',
    '2. 父项二',
    '  - 子项 C',
  ].join('\n');

  const html = renderMd(md);
  assert.equal((html.match(/<ol class="wb-md-list wb-md-ol">/g) || []).length, 1);
  assert.equal((html.match(/<ul class="wb-md-list">/g) || []).length, 2);
  assert.ok(html.includes('<li>父项一<ul class="wb-md-list"><li>子项 A</li><li>子项 B</li></ul></li>'));
  assert.ok(html.includes('<li>父项二<ul class="wb-md-list"><li>子项 C</li></ul></li>'));
});

test('MarkdownView supports unordered list containing nested ordered list and start attribute', () => {
  const md = [
    '- 外层 A',
    '  3. 子步骤三',
    '  4. 子步骤四',
    '- 外层 B',
  ].join('\n');

  const html = renderMd(md);
  assert.ok(html.includes('<ol class="wb-md-list wb-md-ol" start="3"><li>子步骤三</li><li>子步骤四</li></ol>'));
  assert.ok(html.includes('<li>外层 B</li>'));
});

test('MarkdownView keeps loose lists unified and separates trailing unindented paragraph', () => {
  const md = [
    '1. 第一步',
    '',
    '   - 细节一',
    '',
    '2. 第二步',
    '',
    '总结段落',
  ].join('\n');

  const html = renderMd(md);
  assert.equal((html.match(/<ol class="wb-md-list wb-md-ol">/g) || []).length, 1);
  assert.ok(html.includes('<li>第一步<ul class="wb-md-list"><li>细节一</li></ul></li><li>第二步</li></ol>'));
  assert.ok(html.includes('<p class="wb-md-p">总结段落</p>'));

  const tightTrail = ['1. A', '2. B', '紧跟段落'].join('\n');
  const tightHtml = renderMd(tightTrail);
  assert.ok(tightHtml.includes('<ol class="wb-md-list wb-md-ol"><li>A</li><li>B</li></ol><p class="wb-md-p">紧跟段落</p>'));
});

test('MarkdownView handles task list items and fenced code blocks inside list items', () => {
  const md = [
    '- [x] 完成重构',
    '  - 补充单测',
    '- [ ] 验证构建',
    '',
    '1. 运行命令：',
    '   ```bash',
    '   echo ok',
    '',
    '   - not a list item',
    '   ```',
    '2. 结束',
  ].join('\n');

  const html = renderMd(md);
  assert.ok(html.includes('class="wb-md-task-item"'));
  assert.ok(html.includes('class="wb-md-task-body"'));
  assert.ok(html.includes('<ul class="wb-md-list"><li>补充单测</li></ul>'));
  assert.ok(html.replace(/<\/?span\b[^>]*>/g, '').includes('<pre><code>echo ok\n\n- not a list item</code></pre>'));
  assert.ok(html.includes('<li>结束</li>'));
});

test('Java annotations and partial strings stay visible during streaming', () => {
  const text = '@Pattern(regexp = "approved|rejected")\nprivate String auditResult;';
  for (let i = 1; i <= text.length; i++) {
    const html = renderMd('```Java\n' + text.slice(0, i));
    const body = html.match(/<pre><code>(.*?)<\/code>/s)[1];
    assert.equal(body.replace(/<\/?span\b[^>]*>/g, '').replaceAll('&quot;', '"'), text.slice(0, i));
  }
  const html = renderMd('```java\n' + text + '\n```');
  for (const kind of ['annotation', 'string', 'keyword', 'type']) assert.ok(html.includes('wb-syn-' + kind));
});

test('Code blocks escape markup and leave unsupported languages plain', () => {
  for (const lang of ['js', 'unknown']) {
    const html = renderMd('```' + lang + '\nconst x = "<script>";\n```');
    assert.ok(html.includes('&lt;script&gt;'));
    assert.equal(html.includes('wb-syn-keyword'), lang === 'js');
  }
});

test('MarkdownView recognizes workspace file links and avoids duplicate line badges', () => {
  const html = renderMd('[rules-view.mjs:605](GUI/src/web/rules-view.mjs#L605)');
  assert.match(html, /data-file-chip="GUI\/src\/web\/rules-view\.mjs"/);
  assert.match(html, /title="GUI\/src\/web\/rules-view\.mjs \(L605\)"/);
  assert.match(html, />rules-view\.mjs:605</);
  assert.doesNotMatch(html, /wb-file-chip-line/);
  for (const path of ['./src/app.js', '../a.js', 'D:/project/app.js', 'D:\\src\\a.js', '/src/a.js', 'file:///D:/app.js', 'README.md']) {
    const link = renderMd('[file](' + path + '#L2-L5)');
    assert.match(link, /data-file-chip=/);
    assert.match(link, />L2-5</);
  }
});

test('MarkdownView keeps web links, inline code and unsupported targets separate', () => {
  const html = renderMd('[web](https://example.org/a.js) [x](javascript:bad.js) [y](#section) ' + '`[code](src/a.js)`');
  assert.match(html, /href="https:\/\/example.org\/a.js"/);
  assert.doesNotMatch(html, /data-file-chip|href="javascript:/);
  assert.match(html, /\[code\]\(src\/a.js\)/);
});

test('MarkdownView renders Codex file citation directives as clickable file chips', () => {
  const md = ':codex-file-citation{path="D:/Workspace/outputs/demo20261224/销售统计日报_20260101-20261224.xlsx" artifact_kind="workbook" purpose="output"}';
  const html = renderMd(md);
  assert.doesNotMatch(html, /:codex-file-citation/);
  assert.match(html, /data-file-chip="D:\/Workspace\/outputs\/demo20261224\/销售统计日报_20260101-20261224\.xlsx"/);
  assert.match(html, />销售统计日报_20260101-20261224\.xlsx</);
  assert.match(html, />XLS</);

  const inlineCode = renderMd('`:codex-file-citation{path="a.xlsx"}`');
  assert.doesNotMatch(inlineCode, /data-file-chip/);
  assert.match(inlineCode, /:codex-file-citation/);

  const withLines = renderMd('见 ::codex-file-citation{path="src/web/app.mjs" start_line="12" end_line="20"}');
  assert.match(withLines, /data-file-chip="src\/web\/app\.mjs"/);
  assert.match(withLines, />L12-20</);
});
