import { StringDecoder } from 'node:string_decoder';

/** Split JSONL strictly on LF/CRLF so U+2028/U+2029 inside JSON text never break framing. */
export async function* jsonlLines(stream) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  for await (const chunk of stream) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let start = 0;
    for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n', start)) {
      const line = buffer.slice(start, nl).replace(/\r$/, '');
      if (line) yield line;
      start = nl + 1;
    }
    if (start) buffer = buffer.slice(start);
  }
  const tail = (buffer + decoder.end()).replace(/\r$/, '');
  if (tail) yield tail;
}
