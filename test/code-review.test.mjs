import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { highlightLines } from '../src/web/highlight.mjs';
import { prepareDiff } from '../src/web/diff-drawer.mjs';

test('Java preview preserves lines, escapes source and colors fields', () => {
  const lines = highlightLines('/**\r\n * 中文 */\r\n@Schema(description = "<x>")\r\nprivate Integer refundCount;\r\n', 'A.JAVA');
  assert.equal(lines.length, 5);
  assert.match(renderToStaticMarkup(lines[1]), /wb-syn-comment/);
  assert.match(renderToStaticMarkup(lines[2]), /wb-syn-annotation.*wb-syn-string.*&lt;x&gt;/);
  assert.match(renderToStaticMarkup(lines[3]), /wb-syn-keyword.*wb-syn-type.*wb-syn-field/);
  assert.deepEqual(highlightLines('a\n\nb', 'notes.txt'), ['a', '', 'b']);
});

test('diff aligns replacements and keeps multiline comments local to a side and hunk', () => {
  const { pairs } = prepareDiff({
    path: 'A.java',
    patch: ['--- a/A.java', '+++ b/A.java', '@@ -1,2 +1,3 @@', '-/*', '+// note', '+', ' private int a;', '@@ -10 +11 @@', ' public void run() {}'].join('\n'),
  });
  assert.equal(pairs.length, 6);
  assert.equal(pairs[2][0], undefined);
  assert.equal(pairs[2][1].newNo, 2);
  assert.equal(pairs[3][0].oldNo, 2);
  assert.match(renderToStaticMarkup(pairs[3][0].oldCode), /wb-syn-comment/);
  assert.match(renderToStaticMarkup(pairs[3][1].newCode), /wb-syn-keyword/);
  assert.match(renderToStaticMarkup(pairs[5][0].oldCode), /wb-syn-keyword/);
});

test('header-like changes remain visible inside a hunk', () => {
  const { pairs } = prepareDiff({ path: 'a.sql', patch: '@@ -4 +4 @@\n--- before\n+++ after\n' });
  assert.deepEqual(pairs[1].map(row => row.text), ['-- before', '++ after']);
});
