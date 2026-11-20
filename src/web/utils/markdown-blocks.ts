// Pure O(tail) Markdown block splitter for streaming memoization (zero DOM imports — Node-testable).
// Splits Markdown at top-level blank lines OUTSIDE fenced code blocks (``` or ~~~) so completed
// leading blocks stay string-identical while streaming tokens append only to the final block.

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;

export function splitMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return [];
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  const flush = () => {
    if (current.length === 0) return;
    const text = current.join('\n').trimEnd();
    if (text.trim().length > 0) {
      blocks.push(text);
    }
    current = [];
  };

  for (const line of lines) {
    if (fenceChar !== null) {
      current.push(line);
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = FENCE_OPEN.exec(line);
    if (openMatch && openMatch[1]) {
      const marker = openMatch[1];
      const ch = marker[0] as '`' | '~';
      // Backtick info strings cannot contain backticks per CommonMark
      const rest = line.slice(openMatch[0].length);
      if (ch === '~' || !rest.includes('`')) {
        // Start fenced block as its own memoized block if preceding paragraph already exists
        if (current.length > 0 && current.some((l) => l.trim().length > 0)) {
          flush();
        }
        fenceChar = ch;
        fenceLen = marker.length;
        current.push(line);
        continue;
      }
    }

    if (line.trim() === '') {
      flush();
      continue;
    }

    current.push(line);
  }

  flush();
  return blocks;
}

/**
 * Resolve safe image src URLs (only http/https, relative /api/attachments/..., or data:image/...).
 */
export function isSafeImageUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/api/attachments/')) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(trimmed)) return true;
  return false;
}

/**
 * Resolve safe link href URLs (blocks javascript:, vbscript:, data:).
 */
export function isSafeLinkHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return true;
  return /^(?:https?:\/\/|mailto:)/i.test(trimmed);
}
