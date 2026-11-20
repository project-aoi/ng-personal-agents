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
  if (trimmed.startsWith('/api/attachments/')) {
    return !trimmed.includes('..') && !trimmed.includes('\\') && !trimmed.startsWith('//');
  }
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(trimmed)) return true;
  return false;
}

const RENDERABLE_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;

export interface MarkdownImageContext {
  sessionId?: string;
  attachments?: ReadonlyArray<{
    name: string;
    path: string;
    url: string;
    isImage: boolean;
  }>;
}

/**
 * Safely resolve Markdown `![alt](href)` targets to renderable URLs:
 * - Passes through safe http(s), data:image, and `/api/attachments/...` URLs.
 * - Rewrites known session attachment paths (absolute disk path, `file://` URL,
 *   `/attachments/<sessionId>/<YYYY-MM-DD>/<filename>`, or `<YYYY-MM-DD>/<filename>`)
 *   to `/api/attachments/...` so images referenced by the LLM render inline in WebUI.
 * - Rejects traversal (`..`), dangerous schemes, and arbitrary unserved local paths (fail-closed).
 */
export function resolveMarkdownImageUrl(
  rawHref: string,
  ctx?: MarkdownImageContext,
): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed || /[\x00-\x1f]/.test(trimmed)) return null;

  if (isSafeImageUrl(trimmed)) {
    return trimmed;
  }

  // Block dangerous schemes early
  if (/^(?:javascript|vbscript|data):/i.test(trimmed)) {
    return null;
  }

  const normalized = trimmed.replace(/^file:\/\//i, '').replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) {
    return null;
  }

  // 1. Exact match against known image attachments on this message
  if (ctx?.attachments && ctx.attachments.length > 0) {
    for (const att of ctx.attachments) {
      if (!att.isImage) continue;
      const attPathNorm = att.path.replace(/\\/g, '/');
      if (
        normalized === att.url ||
        normalized === attPathNorm ||
        normalized === att.name ||
        normalized.endsWith(`/${att.name}`) ||
        attPathNorm.endsWith(`/${normalized.replace(/^\.\//, '')}`)
      ) {
        return isSafeImageUrl(att.url) ? att.url : null;
      }
    }
  }

  // 2. Absolute or relative path pointing inside daemon `attachments/<sessionId>/<YYYY-MM-DD>/<filename>`
  const attMatch = /(?:^|\/)attachments\/([^/?#]+)\/(\d{4}-\d{2}-\d{2})\/([^/?#]+)$/.exec(
    normalized,
  );
  if (attMatch && attMatch[1] && attMatch[2] && attMatch[3]) {
    const [, sid, date, filename] = attMatch;
    if (RENDERABLE_IMAGE_EXT_RE.test(filename)) {
      return `/api/attachments/${encodeURIComponent(sid)}/${date}/${encodeURIComponent(filename)}`;
    }
  }

  // 3. Session-relative `<YYYY-MM-DD>/<filename>` when sessionId context is available
  if (ctx?.sessionId) {
    const relMatch = /^(?:\.\/)?(\d{4}-\d{2}-\d{2})\/([^/?#]+)$/.exec(normalized);
    if (relMatch && relMatch[1] && relMatch[2] && RENDERABLE_IMAGE_EXT_RE.test(relMatch[2])) {
      return `/api/attachments/${encodeURIComponent(ctx.sessionId)}/${relMatch[1]}/${encodeURIComponent(relMatch[2])}`;
    }
  }

  return null;
}

/**
 * Resolve safe link href URLs (blocks javascript:, vbscript:, data:, and protocol-relative //).
 */
export function isSafeLinkHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return /^(?:https?:\/\/|mailto:)/i.test(trimmed);
}
