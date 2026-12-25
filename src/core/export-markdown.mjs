export function sanitizeExportFilename(title) {
  const base = String(title || 'conversation')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64) || 'conversation';
  return base.toLowerCase().endsWith('.md') ? base : `${base}.md`;
}

function fmtTimestamp(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function formatConversationMarkdown(conv, { binding = null, includeThinking = false } = {}) {
  const title = String(conv?.title || '未命名对话').trim();
  const messages = Array.isArray(conv?.messages) ? conv.messages : [];

  // Group messages by turnId (preserving order)
  const turns = [];
  const byTurn = new Map();
  for (const msg of messages) {
    if (msg?.placeholder) continue;
    const tid = msg.turnId || `seq-${msg.seq || turns.length + 1}`;
    let group = byTurn.get(tid);
    if (!group) {
      group = { turnId: tid, time: msg.time || null, users: [], assistants: [] };
      byTurn.set(tid, group);
      turns.push(group);
    }
    if (!group.time && msg.time) group.time = msg.time;
    if (msg.role === 'user') group.users.push(msg);
    else if (msg.role === 'assistant') group.assistants.push(msg);
  }

  const lines = [`# ${title}`, ''];
  if (conv?.cwd || binding?.project) lines.push(`- **工作区**：\`${binding?.project || conv.cwd}\``);
  if (binding?.versions?.length) lines.push(`- **关联迭代**：${binding.versions.join('、')}`);
  if (binding?.labels?.length) lines.push(`- **标签**：${binding.labels.join('、')}`);
  lines.push(`- **对话轮次**：${turns.length} 轮`);
  lines.push(`- **导出时间**：${fmtTimestamp(Date.now())}`);
  lines.push('');
  lines.push('---');
  lines.push('');

  turns.forEach((turn, idx) => {
    const timeSuffix = turn.time ? ` · ${fmtTimestamp(turn.time)}` : '';
    lines.push(`## 第 ${idx + 1} 轮${timeSuffix}`);
    lines.push('');

    if (turn.users.length) {
      lines.push('### 提问');
      lines.push('');
      for (const u of turn.users) {
        const atts = Array.isArray(u.attachments) ? u.attachments : [];
        if (atts.length) {
          lines.push(`> 附件：${atts.map(a => `\`${a.name || a.path || '附件'}\``).join('、')}`);
          lines.push('');
        }
        if (u.text) {
          lines.push(u.text.trim());
          lines.push('');
        }
      }
    }

    if (turn.assistants.length) {
      const mergedThinking = turn.assistants.map(a => a.thinking).filter(Boolean).join('\n\n').trim();
      const mergedTools = turn.assistants.flatMap(a => a.toolCalls || []);
      const mergedText = turn.assistants.map(a => a.text).filter(Boolean).join('\n\n').trim();

      if (includeThinking && (mergedThinking || mergedTools.length)) {
        lines.push('<details>');
        lines.push(`<summary>思考与工具过程（${mergedTools.length} 次工具调用）</summary>`);
        lines.push('');
        if (mergedThinking) {
          lines.push('#### 思考过程');
          lines.push('');
          lines.push(mergedThinking);
          lines.push('');
        }
        if (mergedTools.length) {
          lines.push('#### 工具调用');
          lines.push('');
          for (const tc of mergedTools) {
            const label = tc.title || tc.name || 'tool';
            lines.push(`- \`${label}\`（${tc.status || 'completed'}）`);
          }
          lines.push('');
        }
        lines.push('</details>');
        lines.push('');
      }

      lines.push('### 回复');
      lines.push('');
      lines.push(mergedText || '（无正文输出）');
      lines.push('');
    }
  });

  return lines.join('\n').trimEnd() + '\n';
}
