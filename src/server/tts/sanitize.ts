import { Lexer, type Token } from 'marked';

function spokenToken(token: Token): string {
  const value = token as { type: string; raw: string; text?: string; tokens?: Token[]; items?: Token[]; header?: Array<{ tokens: Token[] }>; rows?: Array<Array<{ tokens: Token[] }>> };
  switch (value.type) {
    case 'code':
    case 'image':
    case 'hr':
    case 'def':
      return ' ';
    case 'html':
      return /^<short pause>$/i.test(value.raw) ? '<short pause>' : ' ';
    case 'link':
      if (/^(?:https?:\/\/|www\.)/i.test(value.text ?? '')) return ' ';
      break;
    case 'list':
      return (value.items ?? []).map(spokenToken).join('\n');
    case 'table':
      return [value.header ?? [], ...(value.rows ?? [])].map((row) =>
        row.map((cell) => cell.tokens.map(spokenToken).join('')).join('，')
      ).join('\n');
    case 'br': return '\n';
  }
  const text = value.tokens ? value.tokens.map(spokenToken).join('') : (value.text ?? value.raw);
  return ['heading', 'paragraph', 'blockquote'].includes(value.type) ? text + '\n' : text;
}

export function sanitizeTextForSpeech(text: string): string {
  return Lexer.lex(text).map(spokenToken).join('')
    .replace(/(?:https?:\/\/|www\.)[^\s<>"，。！？；、]+/gi, ' ')
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (entity, hex, dec) => {
      const code = hex ? parseInt(hex, 16) : Number(dec);
      return code <= 0x10ffff && code > 31 ? String.fromCodePoint(code) : entity;
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[name]!)
    .replace(/#(?=\d)/g, ' ')
    .replace(/<\/?[a-z][^<>]*>/gi, (tag) => /^<short pause>$/i.test(tag) ? '<short pause>' : ' ')
    .replace(/[\t \u00a0]+/g, ' ').replace(/ *\n+ */g, '\n').trim();
}

export function splitSpeechText(text: string, target = 450): string[] {
  const limit = Math.max(1, Math.min(450, Math.floor(target)));
  const result: string[] = [];
  let segment = '';
  let length = 0;
  const add = (part: string) => {
    const size = Array.from(part).length;
    if (segment && length + size > limit) {
      if (segment.trim()) result.push(segment.trim());
      segment = '';
      length = 0;
    }
    segment += part;
    length += size;
  };
  for (const { segment: sentence } of new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text)) {
    const points = Array.from(sentence);
    for (let offset = 0; offset < points.length;) {
      let end = Math.min(offset + limit, points.length);
      if (end < points.length) {
        for (let i = end - 1; i > offset + Math.floor(limit / 2); i--) {
          if (/[\s，、；;,:：]/u.test(points[i]!)) { end = i + 1; break; }
        }
      }
      add(points.slice(offset, end).join(''));
      offset = end;
    }
  }
  if (segment.trim()) result.push(segment.trim());
  return result;
}
