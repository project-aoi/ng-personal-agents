import fs from 'node:fs';
import path from 'node:path';

export const MAX_INBOUND_MEDIA_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_TELEGRAM_DOWNLOAD_BYTES = 20 * 1024 * 1024; // 20 MB (Telegram Bot API limit)
export const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024; // 30 MB

export class MediaSizeLimitError extends Error {
  readonly maxBytes: number;
  readonly actualBytes?: number;

  constructor(maxBytes: number, actualBytes?: number, label = 'Media') {
    super(
      actualBytes !== undefined
        ? `${label} exceeds size limit (${actualBytes} > ${maxBytes} bytes)`
        : `${label} exceeds size limit (${maxBytes} bytes)`,
    );
    this.name = 'MediaSizeLimitError';
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
  }
}

/**
 * Detect image MIME type strictly from buffer magic bytes.
 * Supports PNG, JPEG, GIF, WebP, TIFF, AVIF, BMP.
 */
export function detectImageMimeTypeStrict(buffer: Buffer): string | null {
  if (buffer.length < 2) return null;

  // BMP: 42 4D
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return 'image/bmp';
  }

  if (buffer.length < 4) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: 47 49 46 38
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38
  ) {
    return 'image/gif';
  }

  // TIFF: 49 49 2A 00 (LE) or 4D 4D 00 2A (BE)
  if (
    (buffer[0] === 0x49 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x2a &&
      buffer[3] === 0x00) ||
    (buffer[0] === 0x4d &&
      buffer[1] === 0x4d &&
      buffer[2] === 0x00 &&
      buffer[3] === 0x2a)
  ) {
    return 'image/tiff';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  if (buffer.length < 12) return null;

  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  // AVIF: ....ftypavif or ....ftypavis
  if (buffer.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buffer.toString('ascii', 8, 12);
    if (brand === 'avif' || brand === 'avis') {
      return 'image/avif';
    }
  }

  return null;
}

export function detectImageMimeType(buffer: Buffer): string {
  return detectImageMimeTypeStrict(buffer) ?? 'image/jpeg';
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/avif': '.avif',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mpeg': '.mp3',
  'video/mp4': '.mp4',
  'application/pdf': '.pdf',
};

export function extensionForMime(mimeType: string, fallback = ''): string {
  return MIME_TO_EXT[mimeType.trim().toLowerCase()] ?? fallback;
}

export function sanitizeFileName(raw: string, fallbackPrefix = 'file'): string {
  const base = path.basename(raw.replace(/\\/g, '/')).trim();
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/\\]+/g, '_')
    .replace(/^\.+$/, '');
  return cleaned || `${fallbackPrefix}_${Date.now()}`;
}

/**
 * Consume an async iterable stream into a Buffer while strictly enforcing maxBytes.
 */
export async function readStreamBounded(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  maxBytes: number,
  label = 'Media',
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : typeof rawChunk === 'string'
        ? Buffer.from(rawChunk)
        : Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
    total += chunk.length;
    if (total > maxBytes) {
      throw new MediaSizeLimitError(maxBytes, total, label);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Fetch a remote resource with both Content-Length pre-check and bounded streaming.
 */
export async function fetchBounded(
  url: string,
  opts?: {
    maxBytes?: number;
    headers?: Record<string, string>;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    label?: string;
  },
): Promise<Buffer> {
  const maxBytes = opts?.maxBytes ?? MAX_INBOUND_MEDIA_BYTES;
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const fetchFn = opts?.fetchImpl ?? fetch;
  const label = opts?.label ?? 'Media';

  const res = await fetchFn(url, {
    headers: opts?.headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`${label} download failed: HTTP ${res.status} ${res.statusText}`);
  }

  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new MediaSizeLimitError(maxBytes, declared, label);
    }
  }

  if (!res.body) {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new MediaSizeLimitError(maxBytes, arr.byteLength, label);
    }
    return Buffer.from(arr);
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MediaSizeLimitError(maxBytes, total, label);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

// ─── Outbound Media Extraction & Security Containment ──────────

const BLOCKED_DIR_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.gpg',
  '.aws',
  '.azure',
  '.gcloud',
  '.kube',
  '.docker',
]);

const BLOCKED_EXACT_NAMES = new Set([
  '.env',
  'secrets.enc.json',
  'master.key',
  'ngpa.db',
  'ngpa.db-wal',
  'ngpa.db-shm',
  'ngpa.lock',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.netrc',
  '.npmrc',
  '.pypirc',
]);

const BLOCKED_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks']);

const ALLOWED_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.avif',
]);

/**
 * Check whether any path segment or basename represents a blocked sensitive secret/db file.
 */
export function isBlockedSensitivePath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (BLOCKED_DIR_SEGMENTS.has(lower)) return true;
    if (lower === '.env' || lower.startsWith('.env.')) return true;
  }
  const base = path.basename(normalized).toLowerCase();
  if (BLOCKED_EXACT_NAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  const ext = path.extname(base);
  if (BLOCKED_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * Strip fenced code blocks (``` / ~~~) and inline code spans (`...`) from Markdown
 * before scanning for outbound media references.
 */
export function stripMarkdownCode(markdown: string): string {
  // 1. Remove fenced code blocks (CommonMark line scanner: ``` or ~~~, >=3 chars,
  //    optional up to 3 leading spaces, closing fence uses same char & >= opening length)
  const lines = markdown.split(/\r?\n/);
  const keptLines: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    if (!inFence) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
      if (openMatch && openMatch[1]) {
        const marker = openMatch[1];
        const rest = line.slice(openMatch[0].length);
        // Backtick info strings may not contain backticks (single-line multi-backtick code span)
        if (marker[0] === '`' && rest.includes('`')) {
          keptLines.push(line);
          continue;
        }
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        continue;
      }
      keptLines.push(line);
    } else {
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1] &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }

  // 2. Remove inline code spans (`...`, ``...``, etc.) in linear time
  const text = keptLines.join('\n');
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`') {
      let tickCount = 0;
      while (i + tickCount < text.length && text[i + tickCount] === '`') {
        tickCount++;
      }
      let j = i + tickCount;
      let foundClose = -1;
      while (j < text.length) {
        if (text[j] === '`') {
          let closeCount = 0;
          while (j + closeCount < text.length && text[j + closeCount] === '`') {
            closeCount++;
          }
          if (closeCount === tickCount) {
            foundClose = j + closeCount;
            break;
          }
          j += closeCount;
        } else {
          j++;
        }
      }
      if (foundClose !== -1) {
        i = foundClose;
        continue;
      }
      out += text.slice(i, i + tickCount);
      i += tickCount;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

function resolveExistingRealRoots(roots: string[]): string[] {
  const resolved: string[] = [];
  for (const root of roots) {
    if (!root) continue;
    try {
      resolved.push(fs.realpathSync(root));
    } catch {
      // Non-existent root cannot contain any existing file
    }
  }
  return resolved;
}

function isRealPathInsideRoot(realCandidate: string, realRoot: string): boolean {
  if (realCandidate === realRoot) return false; // Never return a root directory itself
  const rel = path.relative(realRoot, realCandidate);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/**
 * Resolve a candidate file path strictly inside `[realpath(sessionCwd), realpath(sessionAttachmentsDir)]`,
 * rejecting symlinks that escape the roots, non-regular files, and sensitive files.
 */
export function resolveContainedFile(
  candidate: string,
  opts: {
    sessionCwd: string;
    sessionAttachmentsDir: string;
    maxBytes?: number;
  },
): { filePath: string; fileName: string; sizeBytes: number } | null {
  const maxBytes = opts.maxBytes ?? MAX_OUTBOUND_FILE_BYTES;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  const realRoots = resolveExistingRealRoots([
    opts.sessionCwd,
    opts.sessionAttachmentsDir,
  ]);
  if (realRoots.length === 0) return null;

  const searchPaths = path.isAbsolute(trimmed)
    ? [trimmed]
    : [
        path.resolve(opts.sessionCwd, trimmed),
        path.resolve(opts.sessionAttachmentsDir, trimmed),
      ];

  for (const rawPath of searchPaths) {
    if (isBlockedSensitivePath(rawPath)) continue;

    let realPath: string;
    try {
      realPath = fs.realpathSync(rawPath);
    } catch {
      continue;
    }

    if (isBlockedSensitivePath(realPath)) continue;
    if (!realRoots.some((root) => isRealPathInsideRoot(realPath, root))) {
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(realPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size <= 0 || stat.size > maxBytes) continue;

    return {
      filePath: realPath,
      fileName: path.basename(realPath),
      sizeBytes: stat.size,
    };
  }

  return null;
}

export interface ExtractedOutboundImage {
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

function parseMarkdownLinkTarget(rawInsideParens: string): string | null {
  const trimmed = rawInsideParens.trim();
  if (!trimmed) return null;

  let target: string;
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>');
    if (closeIdx <= 1) return null;
    target = trimmed.slice(1, closeIdx).trim();
  } else {
    // Strip optional title after whitespace: `path/to/a.png "title"`
    const parts = trimmed.split(/\s+/);
    target = (parts[0] ?? '').replace(/^['"]|['"]$/g, '');
  }

  if (
    !target ||
    target.startsWith('#') ||
    target.startsWith('data:') ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ||
    /^mailto:/i.test(target)
  ) {
    return null;
  }
  return target;
}

function readMagicHeader(filePath: string): Buffer | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(32);
    const bytesRead = fs.readSync(fd, header, 0, 32, 0);
    return header.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Extract local outbound images referenced in assistant Markdown (`![alt](path)`),
 * stripping fenced/inline code blocks first and validating containment + magic bytes.
 */
export function extractOutboundImages(
  markdown: string,
  opts: {
    sessionCwd: string;
    sessionAttachmentsDir: string;
    maxBytes?: number;
  },
): ExtractedOutboundImage[] {
  if (!markdown) return [];

  const maxBytes = opts.maxBytes ?? MAX_OUTBOUND_IMAGE_BYTES;
  const cleaned = stripMarkdownCode(markdown);
  const candidates: string[] = [];

  // Match Markdown image syntax `![alt](target)` (never generic `[text](link)`)
  const mdImgRe = /!\[[^\]]*\]\(([^)\n]+)\)/g;
  for (const match of cleaned.matchAll(mdImgRe)) {
    const parsed = parseMarkdownLinkTarget(match[1] ?? '');
    if (parsed) candidates.push(parsed);
  }

  const seen = new Set<string>();
  const results: ExtractedOutboundImage[] = [];

  for (const candidate of candidates) {
    const ext = path.extname(candidate).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) continue;

    const contained = resolveContainedFile(candidate, {
      sessionCwd: opts.sessionCwd,
      sessionAttachmentsDir: opts.sessionAttachmentsDir,
      maxBytes,
    });
    if (!contained || seen.has(contained.filePath)) continue;

    const header = readMagicHeader(contained.filePath);
    if (!header) continue;
    const mimeType = detectImageMimeTypeStrict(header);
    if (!mimeType) continue;

    seen.add(contained.filePath);
    results.push({
      filePath: contained.filePath,
      fileName: contained.fileName,
      mimeType,
      sizeBytes: contained.sizeBytes,
    });
  }

  return results;
}
