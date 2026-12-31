import { highlightCode } from './highlight.mjs';
import * as React from 'react';
const h = React.createElement;

export function parseFileHref(href, label = '') {
  const raw = String(href || '').trim();
  const [withoutHash, hash = ''] = raw.split('#');
  let cleanPath = withoutHash.replace(/^file:\/\//i, '');
  try { cleanPath = decodeURIComponent(cleanPath); } catch {}
  if (/^\/[a-zA-Z]:[\\/]/.test(cleanPath)) cleanPath = cleanPath.slice(1);
  else if (/^\/\/+[a-zA-Z]:[\\/]/.test(cleanPath)) cleanPath = cleanPath.replace(/^\/+/, '');
  const isDir = cleanPath.endsWith('/') || cleanPath.endsWith('\\') || String(label).trim().endsWith('/');

  let lineStart = null;
  let lineEnd = null;
  const lineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(hash.trim());
  if (lineMatch) {
    lineStart = Number(lineMatch[1]);
    lineEnd = lineMatch[2] ? Number(lineMatch[2]) : lineStart;
  }

  const cleanLabel = String(label || '').trim().replace(/^`|`$/g, '');
  const parts = cleanPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const fallbackName = parts[parts.length - 1] || cleanPath;
  const displayName = cleanLabel || (isDir ? `${fallbackName}/` : fallbackName);
  const extMatch = /\.([a-z0-9]+)$/i.exec(cleanPath.replace(/[\\/]+$/, ''));
  const ext = isDir ? '' : (extMatch ? extMatch[1].toLowerCase() : '');

  return {
    path: cleanPath,
    name: fallbackName,
    displayName,
    ext,
    isDir,
    lineStart,
    lineEnd,
    href: raw,
  };
}

export function FileTypeGlyph({ ext = '', isDir = false }) {
  if (isDir) {
    return h('svg', { className: 'wb-ft-svg wb-ft-dir', width: 13.5, height: 13.5, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: 'M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5z' }));
  }
  if (['js', 'mjs', 'cjs', 'jsx'].includes(ext)) {
    return h('span', { className: 'wb-ft-tag wb-ft-js', 'aria-hidden': true }, 'JS');
  }
  if (['ts', 'tsx'].includes(ext)) {
    return h('span', { className: 'wb-ft-tag wb-ft-ts', 'aria-hidden': true }, 'TS');
  }
  if (['css', 'scss', 'less'].includes(ext)) {
    return h('span', { className: 'wb-ft-tag wb-ft-css', 'aria-hidden': true }, '{}');
  }
  if (['cs'].includes(ext)) {
    return h('span', { className: 'wb-ft-tag wb-ft-cs', 'aria-hidden': true }, 'C#');
  }
  if (['py'].includes(ext)) {
    return h('span', { className: 'wb-ft-tag wb-ft-py', 'aria-hidden': true }, 'PY');
  }
  if (['xlsx', 'xls', 'csv'].includes(ext)) {
    return h('span', { className: 'wb-ft-tag wb-ft-xls', 'aria-hidden': true }, 'XLS');
  }
  if (['json', 'yml', 'yaml', 'toml', 'xml'].includes(ext)) {
    return h('span', { className: 'wb-ft-tag wb-ft-json', 'aria-hidden': true }, '{}');
  }
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico'].includes(ext)) {
    return h('svg', { className: 'wb-ft-svg wb-ft-img', width: 13.5, height: 13.5, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 1.8 }),
      h('circle', { cx: 5.5, cy: 6, r: 1 }),
      h('path', { d: 'M2.5 11.5l3-3 2.3 2.3 2-2 3.2 2.7' }));
  }
  return h('svg', { className: 'wb-ft-svg wb-ft-doc', width: 13.5, height: 13.5, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z' }),
    h('path', { d: 'M9 2v3.5h3.5' }));
}

function FileRefChip({ info, onOpenFile }) {
  const lineBadge = info.lineStart
    ? info.lineEnd && info.lineEnd !== info.lineStart
      ? `L${info.lineStart}-${info.lineEnd}`
      : `L${info.lineStart}`
    : '';
  const labelAlreadyHasLine = lineBadge && (info.displayName.includes(`:${info.lineStart}`) || info.displayName.includes(`#L${info.lineStart}`));

  return h('button', {
    type: 'button',
    className: 'wb-file-chip',
    'data-file-chip': info.path,
    title: `${info.path}${lineBadge ? ` (${lineBadge})` : ''}`,
    onClick: () => onOpenFile?.(info),
  },
  h(FileTypeGlyph, { ext: info.ext, isDir: info.isDir }),
  h('span', { className: 'wb-file-chip-name' }, info.displayName),
  lineBadge && !labelAlreadyHasLine ? h('span', { className: 'wb-file-chip-line' }, lineBadge) : null);
}

function CodeBlock({ lang, code }) {
  const highlighted = React.useMemo(() => highlightCode(code, lang), [code, lang]);
  const icon = d => h('svg', { viewBox: '0 0 20 20', 'aria-hidden': true }, h('path', { d }));
  const [copied, setCopied] = React.useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return h('div', { className: 'wb-code-block' },
    h('div', { className: 'wb-code-head' },
      h('span', { className: 'wb-code-lang' }, icon('M5 6l-4 4 4 4m10-8 4 4-4 4M12 3L8 17'), lang || 'text'),
      h('button', { type: 'button', className: 'wb-code-copy', onClick: copy },
        icon(copied ? 'M3 10l5 5L17 5' : 'M7 7h10v11H7zM4 13H2V2h10v2'), copied ? '已复制' : '复制代码')),
    h('pre', null, h('code', null, highlighted)));
}

function isLocalFileLink(href) {
  if (/^file:\/\//i.test(href)) return true;
  const path = href.split('#', 1)[0];
  if (!path || path.includes('?') || /^[\\/]{2}/.test(path)) return false;
  if (/^[a-z]:[\\/]/i.test(path)) return true;
  if (path.includes(':')) return false;
  return /[\\/]/.test(path) || /\.[\w-]+$/.test(path);
}

function parseCodexFileCitation(token) {
  const bodyMatch = /\{([\s\S]*)\}$/.exec(token);
  if (!bodyMatch) return null;
  const attrs = {};
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g;
  let am;
  while ((am = attrRe.exec(bodyMatch[1])) !== null) {
    attrs[am[1].toLowerCase()] = am[2] ?? am[3] ?? am[4] ?? '';
  }
  const rawPath = String(attrs.path || attrs.file || '').trim();
  if (!rawPath) return null;
  const lineStart = Number(attrs.start_line || attrs.line || attrs.line_number || 0) || null;
  const lineEnd = Number(attrs.end_line || 0) || lineStart;
  const hash = lineStart
    ? (lineEnd && lineEnd !== lineStart ? `#L${lineStart}-L${lineEnd}` : `#L${lineStart}`)
    : '';
  const label = attrs.label || attrs.title || '';
  const info = parseFileHref(`${rawPath}${hash}`, label);
  return {
    ...info,
    artifactKind: attrs.artifact_kind || '',
    purpose: attrs.purpose || '',
  };
}

function renderInline(text, keyPrefix, onOpenFile) {
  const nodes = [];
  const pattern = /(`[^`]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*(?!\s)[^*\n]+?(?<!\s)\*|:{1,2}codex-file-citation\{[^}]*\}|\[([^\]]+)\]\(([^\s)]+)\)|(?<![\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d))/gi;
  let last = 0, idx = 0, m;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const token = m[0];
    if (token.startsWith('`')) {
      nodes.push(h('code', { key: `${keyPrefix}-c-${idx++}`, className: 'wb-inline-code' }, token.slice(1, -1)));
    } else if (token.startsWith('**')) {
      nodes.push(h('strong', { key: `${keyPrefix}-b-${idx++}` }, ...renderInline(token.slice(2, -2), `${keyPrefix}-bi-${idx}`, onOpenFile)));
    } else if (token.startsWith('~~')) {
      nodes.push(h('del', { key: `${keyPrefix}-s-${idx++}` }, token.slice(2, -2)));
    } else if (token.startsWith('*')) {
      nodes.push(h('em', { key: `${keyPrefix}-i-${idx++}` }, token.slice(1, -1)));
    } else if (/^:{1,2}codex-file-citation\{/i.test(token)) {
      const info = parseCodexFileCitation(token);
      if (info) {
        nodes.push(h(FileRefChip, { key: `${keyPrefix}-cf-${idx++}`, info, onOpenFile }));
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith('[')) {
      const linkLabel = m[2];
      const href = m[3];
      if (isLocalFileLink(href)) {
        const info = parseFileHref(href, linkLabel);
        nodes.push(h(FileRefChip, { key: `${keyPrefix}-f-${idx++}`, info, onOpenFile }));
      } else if (/^https?:\/\//i.test(href)) {
        nodes.push(h('a', {
          key: `${keyPrefix}-a-${idx++}`,
          className: 'wb-md-link',
          href,
          target: '_blank',
          rel: 'noreferrer noopener',
          onClick: (e) => {
            const openExternal = typeof window !== 'undefined' ? window.workbenchDesktop?.openExternal : null;
            if (typeof openExternal === 'function') {
              e.preventDefault();
              void openExternal(href);
            }
          },
        }, linkLabel));
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith('$')) {
      nodes.push(h('span', { key: `${keyPrefix}-m-${idx++}`, className: 'wb-inline-math' }, m[4]));
    }
    last = m.index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let current = '', escaped = false, inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) { current += ch; escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '`') { inCode = !inCode; current += ch; continue; }
    if (ch === '|' && !inCode) { cells.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line) {
  if (!line || !line.includes('|') || !line.includes('-')) return false;
  const cells = splitTableRow(line);
  return cells.length >= 2 && cells.every(c => /^:?-{1,}:?$/.test(c.trim()));
}

function tableAlignments(sepLine) {
  return splitTableRow(sepLine).map(c => {
    const t = c.trim();
    if (t.startsWith(':') && t.endsWith(':')) return 'center';
    if (t.endsWith(':')) return 'right';
    return 'left';
  });
}

function isHr(line) {
  return /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

function measureIndent(line) {
  let col = 0;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    if (ch === ' ') col++;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
  }
  return col;
}

function stripIndent(line, count) {
  let col = 0;
  let k = 0;
  while (k < line.length && col < count) {
    const ch = line[k];
    if (ch === ' ') {
      col++;
      k++;
    } else if (ch === '\t') {
      const next = col + (4 - (col % 4));
      if (next > count) return ' '.repeat(next - count) + line.slice(k + 1);
      col = next;
      k++;
    } else {
      break;
    }
  }
  return line.slice(k);
}

function matchListItem(line) {
  const ul = /^([ \t]*)([-*+])[ \t]+(.*)$/.exec(line);
  if (ul) {
    return { ordered: false, start: null, indent: measureIndent(ul[1]), text: ul[3] };
  }
  const ol = /^([ \t]*)(\d+)\.[ \t]+(.*)$/.exec(line);
  if (ol) {
    return { ordered: true, start: Number(ol[2]), indent: measureIndent(ol[1]), text: ol[3] };
  }
  return null;
}

function dedentChildLines(rawLines, minRequired) {
  let minIndent = Infinity;
  for (const line of rawLines) {
    if (!line.trim()) continue;
    const ind = measureIndent(line);
    if (ind < minIndent) minIndent = ind;
  }
  if (!Number.isFinite(minIndent)) return rawLines.map(() => '');
  const stripCols = Math.max(minRequired, minIndent);
  return rawLines.map(line => (line.trim() ? stripIndent(line, stripCols) : ''));
}

function isBlockStarter(lines, idx) {
  const line = lines[idx];
  if (!line || !line.trim()) return true;
  if (line.trim().startsWith('```')) return true;
  if (/^(#{1,6})\s+/.test(line)) return true;
  if (isHr(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (matchListItem(line)) return true;
  if (line.includes('|') && idx + 1 < lines.length && isTableSeparator(lines[idx + 1])) return true;
  return false;
}

function parseList(lines, startIdx, keyPrefix, onOpenFile, depth) {
  const first = matchListItem(lines[startIdx]);
  const baseIndent = first.indent;
  const isOrdered = first.ordered;
  const startNum = first.start;
  const items = [];
  let i = startIdx;

  while (i < lines.length) {
    const cur = matchListItem(lines[i]);
    if (!cur || cur.indent !== baseIndent || cur.ordered !== isOrdered) break;

    const childRaw = [];
    i++;
    let inFence = false;
    let fenceIndent = 0;

    while (i < lines.length) {
      const nextLine = lines[i];

      if (inFence) {
        childRaw.push(nextLine);
        if (nextLine.trim().startsWith('```') && measureIndent(nextLine) <= fenceIndent + 3) {
          inFence = false;
        }
        i++;
        continue;
      }

      if (!nextLine.trim()) {
        // Look past consecutive blank lines to see if this item or list continues
        let j = i;
        while (j < lines.length && !lines[j].trim()) j++;
        if (j >= lines.length) break;
        const afterBlank = lines[j];
        const afterItem = matchListItem(afterBlank);
        if (afterItem && afterItem.indent === baseIndent && afterItem.ordered === isOrdered) {
          // Loose sibling item: consume blank lines and end current item
          i = j;
          break;
        }
        if (measureIndent(afterBlank) > baseIndent) {
          // Loose child block belonging to current item
          for (let k = i; k < j; k++) childRaw.push('');
          i = j;
          continue;
        }
        // End of item and list without consuming trailing blank lines
        break;
      }

      const nextIndent = measureIndent(nextLine);
      const nextItem = matchListItem(nextLine);

      if (nextItem) {
        if (nextItem.indent <= baseIndent) break;
        childRaw.push(nextLine);
        i++;
        continue;
      }

      if (nextIndent > baseIndent) {
        if (nextLine.trim().startsWith('```')) {
          inFence = true;
          fenceIndent = nextIndent;
        }
        childRaw.push(nextLine);
        i++;
        continue;
      }

      // Line at <= baseIndent that is not a sibling list item ends the list
      break;
    }

    const dedented = childRaw.length ? dedentChildLines(childRaw, baseIndent + 1) : [];
    // Keep immediate plain continuation lines inline with the item head text
    const headParts = [cur.text];
    let bodyStart = 0;
    while (bodyStart < dedented.length && dedented[bodyStart].trim() && !isBlockStarter(dedented, bodyStart)) {
      headParts.push(dedented[bodyStart].trim());
      bodyStart++;
    }
    const bodyLines = dedented.slice(bodyStart);
    items.push({
      headText: headParts.join(' '),
      bodyLines,
    });
  }

  const listClass = isOrdered ? 'wb-md-list wb-md-ol' : 'wb-md-list';
  const listProps = { key: keyPrefix, className: listClass };
  if (isOrdered && Number.isFinite(startNum) && startNum !== 1) listProps.start = startNum;

  const element = h(isOrdered ? 'ol' : 'ul', listProps,
    items.map((item, j) => {
      const itemKey = `${keyPrefix}-${j}`;
      const bodyNodes = item.bodyLines.some(l => l.trim())
        ? parseBlocks(item.bodyLines, `${itemKey}-b`, onOpenFile, depth + 1)
        : null;

      if (!isOrdered) {
        const task = /^\[([ xX])\]\s+(.*)$/.exec(item.headText);
        if (task) {
          const done = task[1].toLowerCase() === 'x';
          return h('li', { key: j, className: 'wb-md-task-item' },
            h('input', { type: 'checkbox', checked: done, readOnly: true }),
            h('div', { className: 'wb-md-task-body' },
              h('span', null, ...renderInline(task[2], itemKey, onOpenFile)),
              bodyNodes));
        }
      }

      return h('li', { key: j },
        ...renderInline(item.headText, itemKey, onOpenFile),
        bodyNodes);
    }));

  return { element, nextIndex: i };
}

function parseBlocks(lines, keyPrefix, onOpenFile, depth = 0) {
  if (depth > 12) {
    return [h('p', { key: `${keyPrefix}-max`, className: 'wb-md-p' }, lines.join('\n'))];
  }
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. Fenced code block
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim();
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(h(CodeBlock, { key: `${keyPrefix}-code-${blocks.length}`, lang, code: codeLines.join('\n') }));
      continue;
    }

    // 2. Blank line
    if (!line.trim()) { i++; continue; }

    // 3. Horizontal rule
    if (isHr(line)) {
      blocks.push(h('hr', { key: `${keyPrefix}-hr-${blocks.length}`, className: 'wb-md-hr' }));
      i++;
      continue;
    }

    // 4. Headings (#..######)
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const clsLevel = Math.min(4, level);
      const tag = `h${Math.min(6, level + 1)}`;
      blocks.push(h(tag, { key: `${keyPrefix}-h-${blocks.length}`, className: `wb-md-h wb-md-h${clsLevel}` }, ...renderInline(heading[2].trim(), `${keyPrefix}-h${blocks.length}`, onOpenFile)));
      i++;
      continue;
    }

    // 5. GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const aligns = tableAlignments(lines[i + 1]);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push(
        h('div', { key: `${keyPrefix}-tbl-${blocks.length}`, className: 'wb-table-wrap' },
          h('table', { className: 'wb-md-table' },
            h('thead', null, h('tr', null, headers.map((cell, ci) =>
              h('th', { key: ci, style: { textAlign: aligns[ci] || 'left' } }, ...renderInline(cell, `${keyPrefix}-th-${blocks.length}-${ci}`, onOpenFile))))),
            h('tbody', null, rows.map((row, ri) =>
              h('tr', { key: ri }, headers.map((_, ci) =>
                h('td', { key: ci, style: { textAlign: aligns[ci] || 'left' } }, ...renderInline(row[ci] ?? '', `${keyPrefix}-td-${blocks.length}-${ri}-${ci}`, onOpenFile))))))))
      );
      continue;
    }

    // 6. Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(h('blockquote', { key: `${keyPrefix}-bq-${blocks.length}`, className: 'wb-md-quote' },
        h(MarkdownView, { text: quoteLines.join('\n'), onOpenFile })));
      continue;
    }

    // 7. Unordered / ordered lists (recursive nested lists)
    if (matchListItem(line)) {
      const parsed = parseList(lines, i, `${keyPrefix}-list-${blocks.length}`, onOpenFile, depth);
      blocks.push(parsed.element);
      i = parsed.nextIndex > i ? parsed.nextIndex : i + 1;
      continue;
    }

    // 8. Paragraph
    const para = [];
    while (i < lines.length && !isBlockStarter(lines, i)) {
      para.push(lines[i]);
      i++;
    }
    if (!para.length) { para.push(lines[i]); i++; }
    blocks.push(h('p', { key: `${keyPrefix}-p-${blocks.length}`, className: 'wb-md-p' }, ...renderInline(para.join('\n'), `${keyPrefix}-p${blocks.length}`, onOpenFile)));
  }

  return blocks;
}

export const MarkdownView = React.memo(function MarkdownView({ text, onOpenFile }) {
  const source = typeof text === 'string' ? text : '';
  const rendered = React.useMemo(() => {
    const lines = source.split(/\r?\n/);
    return parseBlocks(lines, 'md', onOpenFile, 0);
  }, [source, onOpenFile]);
  return h('div', { className: 'wb-md' }, rendered);
}, (prev, next) => prev.text === next.text && prev.onOpenFile === next.onOpenFile);
