import * as React from 'react';

const common = 'if else for while do break continue return try catch finally throw class extends implements new this super import export default from as in of const let var function async await yield switch case public private protected static final abstract interface enum package throws instanceof synchronized override void sealed record native transient volatile struct fn use mod impl pub mut match trait type where move ref unsafe loop self crate fun val object when is go func defer range map chan select package namespace using virtual readonly out get set';
const keywords = new Map();
function register(languages, words) {
  const set = new Set(words.split(' '));
  for (const name of languages.split(' ')) keywords.set(name, set);
}
register('java kt kotlin js javascript jsx ts typescript tsx c cpp c++ cs csharp c# go golang rs rust swift', common);
register('java', 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public record return sealed short static strictfp super switch synchronized this throw throws transient try var void volatile while yield permits');
register('py python', 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case');
register('sql mysql postgresql', 'select distinct from where as join left right inner outer on and or not group by order asc desc having limit offset union all insert into values update set delete create drop alter table index primary key default case when then else end is in like between exists count sum max min');
register('bash sh shell zsh powershell ps1', 'if then elif else fi for do done while in case esac function export local echo return exit');
register('json jsonc yaml yml', '');

const values = /"(?:\\[^\n]|[^"\\\n])*"?|'(?:\\[^\n]|[^'\\\n])*'?|`(?:\\[\s\S]|[^`\\])*`?|@[\w.]+|\b(?:0x[\da-f]+|\d+(?:\.\d+)?)\b|[a-z_$][\w$]*/.source;
const blockComment = /\/\*[\s\S]*?(?:\*\/|$)/.source;
const tokens = new RegExp([blockComment, /\/\/[^\n]*/.source, values].join('|'), 'gi');
const hashTokens = new RegExp([/#[^\n]*/.source, values].join('|'), 'gi');
const sqlTokens = new RegExp([blockComment, /--[^\n]*/.source, values].join('|'), 'gi');
const primitives = new Set('int long short double float char byte boolean bool string number any unknown str usize i32 i64 u32 u64'.split(' '));

// Keep snippets as React text nodes, including incomplete strings during streaming.
export function highlightCode(code, lang, limit = 64000) {
  const language = lang.toLowerCase().split(/\s+/, 1)[0];
  const words = keywords.get(language);
  if (!words || code.length > limit) return code;
  const sql = /sql$/.test(language);
  const hash = /^(py|python|bash|sh|shell|zsh|powershell|ps1|yaml|yml)$/.test(language);
  const pattern = sql ? sqlTokens : hash ? hashTokens : tokens;
  const parts = [];
  let cursor = 0;
  for (const match of code.matchAll(pattern)) {
    const value = match[0];
    const word = sql ? value.toLowerCase() : value;
    const end = match.index + value.length;
    let kind;
    if (/^[#/-]/.test(value)) kind = 'comment';
    else if (/^["'`]/.test(value)) kind = code[end] === ':' ? 'key' : 'string';
    else if (value.startsWith('@')) kind = 'annotation';
    else if (/^(?:\d|true$|false$|null$|undefined$|True$|False$|None$|nil$)/.test(word)) kind = 'literal';
    else if (words.has(word)) kind = 'keyword';
    else if (code[end] === '(') kind = 'call';
    else if (/^[A-Z]/.test(value) || primitives.has(word)) kind = 'type';
    else if (language === 'java' && /^[ \t]*(?:;|=)/.test(code.slice(end, end + 32)) &&
      /\b(?:private|protected|public)\s+[^;{}()=\n]+[ \t]$/.test(code.slice(Math.max(0, match.index - 160), match.index))) kind = 'field';
    else continue;
    if (match.index > cursor) parts.push(code.slice(cursor, match.index));
    parts.push(React.createElement('span', { className: 'wb-syn-' + kind, key: match.index }, value));
    cursor = end;
  }
  parts.push(code.slice(cursor));
  return parts;
}

const aliases = { mjs: 'js', cjs: 'js', mts: 'ts', cts: 'ts', h: 'c', hpp: 'cpp', cc: 'cpp', kts: 'kt' };

// Split after tokenization to preserve multiline comments and templates.
export function highlightLines(code, path) {
  const ext = path.split('.').pop().toLowerCase();
  const source = code.replace(/\r\n/g, '\n');
  const parts = highlightCode(source, Object.hasOwn(aliases, ext) ? aliases[ext] : ext, 512 * 1024);
  if (typeof parts === 'string') return source.split('\n');
  const lines = [[]];
  for (const part of parts) {
    const plain = typeof part === 'string';
    const fragments = (plain ? part : part.props.children).split('\n');
    fragments.forEach((fragment, i) => {
      if (i) lines.push([]);
      if (fragment) lines.at(-1).push(plain ? fragment : React.cloneElement(part, null, fragment));
    });
  }
  return lines;
}
