import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  CHANNEL_IDS,
  RUNNER_IDS,
  type AttachmentMeta,
  type AudioAttachmentMeta,
  type BackendVariant,
  type ChannelId,
  type ChannelStatusDto,
  type LiveEvent,
  type RunnerId,
  type SequencedLiveEvent,
  type SessionHistoryResponse,
  type SystemPreferencesDto,
  type SystemStatusDto,
} from '../shared/protocol.js';
import { parseSlashCommand } from '../shared/slash.js';
import {
  AgentsMdManager,
  appendAgentsMdRule,
  EMPTY_AGENTS_MD_HEADER,
} from './agents-md/manager.js';
import type { DaemonConfig } from './config.js';
import { AppStore, mapMessageRow } from './db/store.js';
import type { EventBus } from './events/bus.js';
import type { IMGatewayLike } from './im/types.js';
import type { RunnerRegistryLike } from './runners/types.js';
import type { TurnCoordinator } from './runtime/coordinator.js';
import { computeNextRunAt, type CronScheduler } from './runtime/cron.js';
import {
  assertPathWithin,
  assertSafeAttachmentServePath,
  isSecureRequest,
  isSensitiveFilePath,
  LoginRateLimiter,
  validateHostAndCsrf,
  type AuthManager,
} from './security.js';
import type { TranscriptManager } from './transcripts/manager.js';
import { TtsError, type TtsService } from './tts/index.js';
import { executeVoiceCommand, parseVoiceMode, parseVoiceOverride } from './tts/voice-settings.js';

const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50MB
const SSE_PING_INTERVAL_MS = 20_000;

export interface AppDeps {
  config: DaemonConfig;
  store: AppStore;
  auth: AuthManager;
  bus: EventBus;
  transcripts: TranscriptManager;
  agentsMd?: AgentsMdManager;
  coordinator: TurnCoordinator;
  cron: CronScheduler;
  runnerRegistry: RunnerRegistryLike;
  getIMGateway: () => IMGatewayLike | null;
  getPreferences: () => SystemPreferencesDto;
  updatePreferences: (patch: Partial<SystemPreferencesDto>) => SystemPreferencesDto;
  saveAttachmentBuffer: (
    sessionId: string,
    fileName: string,
    data: Buffer,
    mimeTypeHint?: string,
    audio?: AudioAttachmentMeta,
  ) => Promise<AttachmentMeta>;
  resolveAttachmentsByIds: (sessionId: string, ids: string[]) => AttachmentMeta[];
  deletingAttachments: Set<string>;
  webDistDir?: string;
  tts?: TtsService;
  onSessionDeleted?(sessionId: string): void;
}

const VALID_RUNNERS = new Set<string>(RUNNER_IDS);
const VALID_CHANNELS = new Set<string>(CHANNEL_IDS);

function isRunnerId(value: unknown): value is RunnerId {
  return typeof value === 'string' && VALID_RUNNERS.has(value);
}

function isChannelId(value: unknown): value is ChannelId {
  return typeof value === 'string' && VALID_CHANNELS.has(value);
}

const INLINE_SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
]);

export const INLINE_SAFE_AUDIO_MIMES = new Set([
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4', 'audio/flac',
]);
const AUDIO_EXTENSIONS: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.silk': 'audio/silk',
  '.amr': 'audio/amr', '.awb': 'audio/amr-wb',
};

export function sniffAudioMagic(buf: Buffer, ext: string): string | undefined {
  const ascii = (start: number, end: number) => buf.toString('latin1', start, end);
  if (ascii(0, 3) === 'ID3' ||
      (buf.length >= 4 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0 &&
        (buf[1]! & 0x18) !== 0x08 && (buf[1]! & 0x06) !== 0 &&
        (buf[2]! & 0xf0) !== 0xf0 && (buf[2]! & 0x0c) !== 0x0c)) return 'audio/mpeg';
  if (ascii(0, 4) === 'OggS' && buf[4] === 0) return 'audio/ogg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'M4A ' || brand === 'M4B ' || (ext === '.m4a' && ['isom', 'mp42', 'mp41'].includes(brand))) return 'audio/mp4';
  }
  if (ascii(0, 4) === 'fLaC') return 'audio/flac';
  if (ascii(0, 9) === '#!SILK_V3' || (buf[0] === 2 && ascii(1, 10) === '#!SILK_V3')) return 'audio/silk';
  if (ascii(0, 9) === '#!AMR-WB\n') return 'audio/amr-wb';
  if (ascii(0, 6) === '#!AMR\n') return 'audio/amr';
  return undefined;
}

/** Supports one byte range, including open and suffix forms. */
function parseAttachmentRange(value: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if (first === null) return last ? { start: Math.max(0, size - last), end: size - 1 } : null;
  const end = Math.min(last ?? size - 1, size - 1);
  return first < size && first <= end ? { start: first, end } : null;
}

function ttsHttpStatus(error: TtsError) {
  switch (error.code) {
    case 'invalid_request': return 400;
    case 'not_found': return 404;
    case 'rate_limited': return 429;
    case 'ffmpeg_unavailable': return 503;
    case 'synthesis_failed': return 502;
    default: return 409;
  }
}

const RASTER_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.avif',
]);

export function sniffMimeFromBuffer(buf: Buffer, fallbackName: string, hint?: string): string {
  // BMP (2 bytes)
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  // JPEG (3 bytes)
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF (4 bytes)
  if (
    buf.length >= 4 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return 'image/gif';
  }
  // PDF (5 bytes)
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '%PDF-') {
    return 'application/pdf';
  }
  // PNG (8 bytes)
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP (RIFF....WEBP)
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  // AVIF (....ftypavif / ....ftypavis)
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 4, 8) === 'ftyp' &&
    (buf.toString('ascii', 8, 12) === 'avif' || buf.toString('ascii', 8, 12) === 'avis')
  ) {
    return 'image/avif';
  }

  const ext = path.extname(fallbackName).toLowerCase();
  const audio = sniffAudioMagic(buf, ext);
  if (audio) return audio;
  // Extensions identify uploaded files for display; the serving route requires audio magic for inline.
  if (AUDIO_EXTENSIONS[ext]) return AUDIO_EXTENSIONS[ext]!;
  // Never trust a spoofed raster image extension when magic bytes failed to match.
  if (RASTER_IMAGE_EXTENSIONS.has(ext)) {
    return 'application/octet-stream';
  }
  const extMap: Record<string, string> = {
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json',
    '.csv': 'text/csv; charset=utf-8',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
  };
  if (extMap[ext]) return extMap[ext]!;
  if (
    hint &&
    hint.trim() &&
    hint !== 'application/octet-stream' &&
    !INLINE_SAFE_IMAGE_MIMES.has(hint.trim().toLowerCase())
  ) {
    return hint.trim();
  }
  return 'application/octet-stream';
}

function mimeForStaticFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.ico':
      return 'image/x-icon';
    case '.woff2':
      return 'font/woff2';
    case '.woff':
      return 'font/woff';
    default:
      return 'application/octet-stream';
  }
}

function getClientIp(headers: Headers, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (xff) return xff;
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  return 'local';
}

function formatDateSegment(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function sanitizeAttachmentFilename(raw: string): string {
  const base = path.basename(raw || 'file').replace(/[^\w.\-\u4e00-\u9fff]+/g, '_');
  const trimmed = base.replace(/^\.+/, '').slice(0, 100);
  return trimmed || 'file';
}

export function createAttachmentHelpers(config: DaemonConfig, store: AppStore) {
  const deletingAttachments = new Set<string>();
  const saveAttachmentBufferSync = (
    sessionId: string,
    fileName: string,
    data: Buffer,
    mimeTypeHint?: string,
    audio?: AudioAttachmentMeta,
  ): AttachmentMeta => {
    if (deletingAttachments.has(sessionId) || !store.getSessionRow(sessionId)) throw new Error('Session cannot accept attachments');
    if (data.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes`);
    }
    const now = Date.now();
    const dateSeg = formatDateSegment(now);
    const id = `att_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const safeName = sanitizeAttachmentFilename(fileName);
    const storedName = `${id}-${safeName}`;
    const mimeType = sniffMimeFromBuffer(data, safeName, mimeTypeHint);
    const isImage = INLINE_SAFE_IMAGE_MIMES.has(mimeType);

    const sessionRoot = assertPathWithin(
      config.attachmentsDir,
      path.join(config.attachmentsDir, sessionId),
    );
    const attachmentRoot = assertPathWithin(config.attachmentsDir, config.attachmentsDir);
    const targetPath = assertPathWithin(sessionRoot, path.join(sessionRoot, dateSeg, storedName));
    if (sessionRoot !== path.join(attachmentRoot, sessionId) ||
        targetPath !== path.join(sessionRoot, dateSeg, storedName)) {
      throw new Error('Invalid attachment storage path');
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, data);

    const meta: AttachmentMeta = {
      id,
      name: safeName,
      path: targetPath,
      url: `/api/attachments/${encodeURIComponent(sessionId)}/${dateSeg}/${encodeURIComponent(storedName)}`,
      mimeType,
      sizeBytes: data.length,
      isImage,
      kind: isImage ? 'image' : INLINE_SAFE_AUDIO_MIMES.has(mimeType) ? 'audio' : 'file',
      ...(audio ? { audio } : {}),
    };

    store.setKv(`att:${sessionId}:${id}`, meta);
    return meta;
  };

  const resolveAttachmentsByIds = (sessionId: string, ids: string[]): AttachmentMeta[] => {
    const out: AttachmentMeta[] = [];
    for (const id of ids) {
      const meta = store.getKv<AttachmentMeta>(`att:${sessionId}:${id}`);
      if (meta && fs.existsSync(meta.path)) {
        out.push(meta);
      }
    }
    return out;
  };

  const saveAttachmentBuffer = async (...args: Parameters<typeof saveAttachmentBufferSync>) => saveAttachmentBufferSync(...args);
  return { saveAttachmentBuffer, saveAttachmentBufferSync, resolveAttachmentsByIds, deletingAttachments };
}

export function createHttpApp(deps: AppDeps): Hono {
  const app = new Hono();
  const { deletingAttachments } = deps;
  const loginLimiter = new LoginRateLimiter();
  const agentsMd = deps.agentsMd ?? new AgentsMdManager(deps.config.agentsMdPath);

  const publicApiPaths = new Set([
    '/api/health',
    '/api/auth/status',
    '/api/auth/login',
    '/api/auth/logout',
  ]);

  // Global security middleware for `/api/*`: Host + CSRF + single-owner auth.
  app.use('/api/*', async (c, next) => {
    const originCheck = validateHostAndCsrf({
      method: c.req.method,
      headers: c.req.raw.headers,
      bindHost: deps.config.host,
      bindPort: deps.config.port,
      publicOrigin: deps.config.publicOrigin,
    });
    if (!originCheck.ok) {
      return c.json({ error: originCheck.error ?? 'Forbidden' }, 403);
    }

    if (!publicApiPaths.has(c.req.path)) {
      if (!deps.auth.isRequestAuthenticated(c.req.raw.headers)) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
    }

    await next();
  });

  // ===================== 1. Health & Auth =====================

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      version: deps.config.version,
      uptimeSec: Math.floor(process.uptime()),
      activeTurns: deps.coordinator.getActiveTurnCount(),
    });
  });

  app.get('/api/auth/status', (c) => {
    return c.json({
      authRequired: deps.auth.isAuthRequired(),
      authenticated: deps.auth.isRequestAuthenticated(c.req.raw.headers),
      host: deps.config.host,
    });
  });

  app.post('/api/auth/login', async (c) => {
    const clientIp = getClientIp(c.req.raw.headers, deps.config.trustProxy);
    const rate = loginLimiter.check(clientIp);
    if (!rate.allowed) {
      c.header('Retry-After', String(rate.retryAfterSec ?? 60));
      return c.json({ error: 'Too many login attempts, please try again later' }, 429);
    }

    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!token) {
      loginLimiter.recordFailure(clientIp);
      return c.json({ error: 'Token is required' }, 400);
    }

    if (!deps.auth.verifyToken(token)) {
      loginLimiter.recordFailure(clientIp);
      return c.json({ error: 'Invalid access token' }, 401);
    }

    loginLimiter.reset(clientIp);
    const cookieVal = deps.auth.issueSessionCookie();
    const secure = isSecureRequest(c.req.url, c.req.raw.headers, deps.config.trustProxy);
    c.header('Set-Cookie', deps.auth.buildSetCookieHeader(cookieVal, secure));
    return c.json({ ok: true, authenticated: true });
  });

  app.post('/api/auth/logout', (c) => {
    const secure = isSecureRequest(c.req.url, c.req.raw.headers, deps.config.trustProxy);
    c.header('Set-Cookie', deps.auth.buildClearCookieHeader(secure));
    return c.json({ ok: true });
  });

  // ===================== 2. Live SSE Stream =====================

  app.get('/api/events', (c) => {
    const lastEventIdHeader = c.req.header('last-event-id');
    const sinceQuery = c.req.query('since');
    const clientEpoch = c.req.query('epoch');
    const rawSince = lastEventIdHeader ?? sinceQuery;
    const parsedSince =
      rawSince !== undefined && rawSince !== '' ? Number.parseInt(rawSince, 10) : null;

    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('X-Accel-Buffering', 'no');

    return streamSSE(c, async (stream) => {
      let closed = false;
      let finishWait!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        finishWait = resolve;
      });

      const closeNow = () => {
        if (closed) return;
        closed = true;
        finishWait();
      };

      const sendFrame = async (payload: SequencedLiveEvent) => {
        if (closed) return;
        try {
          await stream.writeSSE({
            id: String(payload.seq),
            data: JSON.stringify(payload),
          });
        } catch {
          closeNow();
        }
      };

      // Subscribe BEFORE sending hello/replay so zero events are missed in the gap.
      const pendingLive: SequencedLiveEvent[] = [];
      let replayFinished = false;
      let highestDeliveredSeq =
        parsedSince !== null && Number.isFinite(parsedSince) ? Math.max(0, parsedSince) : 0;

      const unsubscribe = deps.bus.subscribe((ev) => {
        if (closed) return;
        if (!replayFinished) {
          pendingLive.push(ev);
          return;
        }
        if (ev.seq <= highestDeliveredSeq) return;
        highestDeliveredSeq = ev.seq;
        void sendFrame(ev);
      }, closeNow);

      const pingTimer = setInterval(() => {
        if (closed) return;
        stream.write(': ping\n\n').catch(() => closeNow());
      }, SSE_PING_INTERVAL_MS);
      pingTimer.unref?.();

      stream.onAbort(() => {
        closeNow();
      });

      try {
        const latestSeq = deps.bus.getLatestSeq();
        const channels: ChannelStatusDto[] =
          deps.getIMGateway()?.getChannelStatuses() ?? [];
        const helloEvent: LiveEvent = {
          type: 'hello',
          serverEpoch: deps.bus.serverEpoch,
          latestSeq,
          runningSessionIds: deps.coordinator.getRunningSessionIds(),
          channels,
          authRequired: deps.auth.isAuthRequired(),
        };
        await sendFrame({
          seq: latestSeq,
          timestamp: Date.now(),
          event: helloEvent,
        });

        if (parsedSince !== null && Number.isFinite(parsedSince)) {
          const epochMismatch =
            !!clientEpoch && clientEpoch !== deps.bus.serverEpoch;
          const replay = epochMismatch
            ? { events: [], resyncRequired: true }
            : deps.bus.getReplaySince(parsedSince);

          if (replay.resyncRequired) {
            const curSeq = deps.bus.getLatestSeq();
            await sendFrame({
              seq: curSeq,
              timestamp: Date.now(),
              event: {
                type: 'resync_required',
                serverEpoch: deps.bus.serverEpoch,
                latestSeq: curSeq,
              },
            });
            highestDeliveredSeq = curSeq;
          } else {
            for (const ev of replay.events) {
              if (ev.seq > highestDeliveredSeq) {
                highestDeliveredSeq = ev.seq;
                await sendFrame(ev);
              }
            }
          }
        } else {
          highestDeliveredSeq = latestSeq;
        }

        replayFinished = true;
        for (const ev of pendingLive) {
          if (ev.seq > highestDeliveredSeq) {
            highestDeliveredSeq = ev.seq;
            await sendFrame(ev);
          }
        }
        pendingLive.length = 0;

        await donePromise;
      } finally {
        clearInterval(pingTimer);
        unsubscribe();
      }
    });
  });

  // ===================== 3. Sessions, Messages & Attachments =====================

  app.get('/api/sessions', (c) => {
    const q = c.req.query('q');
    const channelParam = c.req.query('channel');
    const archivedParam = c.req.query('archived');

    let channelFilter: 'all' | 'web' | ChannelId = 'all';
    if (channelParam === 'web' || channelParam === 'all') {
      channelFilter = channelParam;
    } else if (isChannelId(channelParam)) {
      channelFilter = channelParam;
    }

    const archived =
      archivedParam === '1' || archivedParam === 'true'
        ? true
        : archivedParam === '0' || archivedParam === 'false'
          ? false
          : false;

    const rows = deps.store.listSessionRows({ q, channel: channelFilter, archived });
    const sessions = rows.map((row) =>
      deps.store.toSessionDto(row, {
        activeTurnId: deps.coordinator.getActiveTurnId(row.id),
      }),
    );
    return c.json({ sessions });
  });

  app.post('/api/sessions', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const prefs = deps.getPreferences();

    const runner: RunnerId = isRunnerId(body.runner) ? body.runner : prefs.defaultRunner;
    const rawCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : '';
    if (rawCwd.includes('\0')) {
      return c.json({ error: 'Invalid working directory' }, 400);
    }
    const cwd = rawCwd ? path.resolve(rawCwd) : prefs.defaultCwd;

    try {
      if (!fs.existsSync(cwd)) {
        return c.json({ error: `Working directory does not exist: ${cwd}` }, 400);
      }
      if (!fs.statSync(cwd).isDirectory()) {
        return c.json({ error: `Path is not a directory: ${cwd}` }, 400);
      }
    } catch {
      return c.json({ error: `Invalid working directory: ${cwd}` }, 400);
    }

    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 120)
        : path.basename(cwd) || 'New Session';
    const model =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : runner === prefs.defaultRunner
          ? prefs.defaultModel
          : undefined;
    const modelProvider =
      typeof body.modelProvider === 'string' && body.modelProvider.trim()
        ? body.modelProvider.trim()
        : undefined;
    const effort =
      typeof body.effort === 'string' && body.effort.trim()
        ? body.effort.trim()
        : runner === prefs.defaultRunner
          ? prefs.defaultEffort
          : undefined;
    const backendVariant: BackendVariant | undefined =
      body.backendVariant === 'standard' || body.backendVariant === 'max'
        ? body.backendVariant
        : undefined;

    const row = deps.store.createSession({
      title,
      cwd,
      runner,
      model,
      modelProvider,
      effort,
      backendVariant,
    });
    deps.transcripts.ensureSessionFile(row);
    deps.transcripts.rebuildIndex();

    const dto = deps.store.toSessionDto(row);
    deps.bus.publish({ type: 'session_upsert', session: dto });
    return c.json({ session: dto }, 201);
  });

  app.patch('/api/sessions/:id', async (c) => {
    const id = c.req.param('id');
    const prev = deps.store.getSessionRow(id);
    if (!prev) return c.json({ error: 'Session not found' }, 404);

    if (deletingAttachments.has(id)) return c.json({ error: 'Session deletion in progress' }, 409);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Invalid session settings' }, 400);
    if (deletingAttachments.has(id) || !deps.store.getSessionRow(id)) return c.json({ error: 'Session not found' }, 404);
    const patch: Parameters<AppStore['updateSession']>[1] = {};
    try {
      if (body.voiceMode !== undefined) patch.voiceMode = parseVoiceMode(body.voiceMode);
      if (body.voiceOverride !== undefined) patch.voiceOverride = parseVoiceOverride(body.voiceOverride);
    } catch (error) {
      if (error instanceof TtsError) return c.json({ error: error.message, code: error.code }, 400);
      throw error;
    }

    if (typeof body.title === 'string') {
      const trimmed = body.title.trim().slice(0, 120);
      if (!trimmed) return c.json({ error: 'Title cannot be empty' }, 400);
      patch.title = trimmed;
    }
    if (typeof body.cwd === 'string') {
      if (body.cwd.includes('\0')) {
        return c.json({ error: 'Invalid working directory' }, 400);
      }
      const resolved = path.resolve(body.cwd.trim());
      try {
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          return c.json({ error: `Invalid working directory: ${resolved}` }, 400);
        }
      } catch {
        return c.json({ error: `Invalid working directory: ${resolved}` }, 400);
      }
      patch.cwd = resolved;
    }
    if (body.runner !== undefined) {
      if (!isRunnerId(body.runner)) {
        return c.json({ error: 'Invalid runner id' }, 400);
      }
      patch.runner = body.runner;
      // Clear stale runner-specific overrides when switching runners unless explicitly set in the same PATCH.
      if (body.runner !== prev.runner) {
        if (body.model === undefined) patch.model = null;
        if (body.modelProvider === undefined) patch.modelProvider = null;
        if (body.backendVariant === undefined) patch.backendVariant = null;
      }
    }
    if (body.model === null || typeof body.model === 'string') {
      patch.model = body.model === null ? null : body.model.trim() || null;
    }
    if (body.modelProvider === null || typeof body.modelProvider === 'string') {
      patch.modelProvider =
        body.modelProvider === null ? null : body.modelProvider.trim() || null;
    }
    if (body.effort === null || typeof body.effort === 'string') {
      patch.effort = body.effort === null ? null : body.effort.trim() || null;
    }
    if (
      body.backendVariant === null ||
      body.backendVariant === 'standard' ||
      body.backendVariant === 'max'
    ) {
      patch.backendVariant = body.backendVariant;
    }
    if (typeof body.pinned === 'boolean') {
      patch.pinned = body.pinned;
    }
    if (typeof body.archived === 'boolean') {
      patch.archived = body.archived;
    }

    const updated = deps.store.updateSession(id, patch);
    if (!updated) return c.json({ error: 'Session not found' }, 404);

    await deps.coordinator.onSessionUpdated(prev, updated);

    if (patch.title !== undefined || patch.archived !== undefined) {
      deps.transcripts.rebuildIndex();
    }

    const fresh = deps.store.getSessionRow(id) ?? updated;
    const dto = deps.store.toSessionDto(fresh, {
      activeTurnId: deps.coordinator.getActiveTurnId(id),
    });
    deps.bus.publish({ type: 'session_upsert', session: dto });
    return c.json({ session: dto });
  });

  app.delete('/api/sessions/:id', async (c) => {
    const id = c.req.param('id');
    const existing = deps.store.getSessionRow(id);
    if (!existing) return c.json({ error: 'Session not found' }, 404);
    if (deletingAttachments.has(id)) return c.json({ error: 'Session deletion already in progress' }, 409);

    const logical = path.join(deps.config.attachmentsDir, id);
    const checkAttachmentRoot = () => {
      const root = assertPathWithin(deps.config.attachmentsDir, logical);
      const base = assertPathWithin(deps.config.attachmentsDir, deps.config.attachmentsDir);
      const inside = (dir: string, candidate: string) => candidate === dir || candidate.startsWith(dir + path.sep);
      // Don't follow attachment aliases or remove any session's workspace (including archived sessions).
      if (!/^[a-zA-Z0-9_-]+$/.test(id) || root !== path.join(base, id) ||
          deps.store.listSessionRows().some(({ cwd }) =>
            inside(logical, path.resolve(cwd)) || inside(root, assertPathWithin(cwd, cwd)))) {
        throw new Error('Protected attachment path');
      }
    };
    try { checkAttachmentRoot(); }
    catch { return c.json({ error: 'Unable to safely remove session attachments' }, 409); }

    deletingAttachments.add(id);
    try {
      await Promise.all([
        deps.coordinator.abortAndDisposeSession(id, { forDelete: true }),
        deps.tts?.beginSessionDelete(id),
      ]);
      try {
        checkAttachmentRoot();
        fs.rmSync(logical, { recursive: true, force: true });
      } catch {
        return c.json({ error: 'Unable to safely remove session attachments' }, 409);
      }
      deps.store.deleteSession(id);
      deps.onSessionDeleted?.(id);
      deps.transcripts.deleteSessionFile(existing);
      deps.transcripts.rebuildIndex();
      deps.bus.publish({ type: 'session_deleted', sessionId: id });
      return c.json({ ok: true });
    } finally {
      deps.coordinator.finishSessionDelete(id);
      deps.tts?.finishSessionDelete(id);
      deletingAttachments.delete(id);
    }
  });

  app.post('/api/sessions/:id/clear', async (c) => {
    const id = c.req.param('id');
    const updated = await deps.coordinator.clearSessionContext(id);
    if (!updated) return c.json({ error: 'Session not found' }, 404);
    const sysRow = deps.store.insertMessage({
      sessionId: id,
      role: 'system',
      status: 'done',
      sourceChannel: 'web',
      content: 'Context reset. Previous turns remain searchable in transcripts.',
    });
    const sysDto = mapMessageRow(sysRow);
    deps.bus.publish({ type: 'message_created', sessionId: id, message: sysDto });
    const dto = deps.store.toSessionDto(updated, {
      activeTurnId: deps.coordinator.getActiveTurnId(id),
    });
    return c.json({ ok: true, session: dto, message: sysDto });
  });

  app.get('/api/sessions/:id/messages', (c) => {
    const id = c.req.param('id');
    const row = deps.store.getSessionRow(id);
    if (!row) return c.json({ error: 'Session not found' }, 404);

    const beforeSeqRaw = c.req.query('beforeSeq');
    const limitRaw = c.req.query('limit');
    const beforeSeq =
      beforeSeqRaw !== undefined && beforeSeqRaw !== ''
        ? Number.parseInt(beforeSeqRaw, 10)
        : undefined;
    const limit =
      limitRaw !== undefined && limitRaw !== '' ? Number.parseInt(limitRaw, 10) : 50;

    // Capture activeTurn snapshot (which flushes pending delta chunks) before reading eventSeq.
    const activeTurn = deps.coordinator.getActiveTurnSnapshot(id);
    const eventSeq = activeTurn?.eventSeq ?? deps.bus.getLatestSeq();
    const { messages, hasMore } = deps.store.listMessages(id, {
      beforeSeq: Number.isFinite(beforeSeq) ? beforeSeq : undefined,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    const queuedMessages = deps.store.listQueuedMessages(id).map(mapMessageRow);
    const session = deps.store.toSessionDto(row, {
      activeTurnId: activeTurn?.turnId,
    });

    const payload: SessionHistoryResponse = {
      session,
      messages,
      hasMore,
      activeTurn,
      queuedMessages,
      synthesizingMessageIds: deps.tts?.getSynthesizingMessageIds(id),
      eventSeq,
    };
    return c.json(payload);
  });

  app.post('/api/sessions/:id/messages', async (c) => {
    const id = c.req.param('id');
    const session = deps.store.getSessionRow(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      content?: unknown;
      clientId?: unknown;
      attachmentIds?: unknown;
      mode?: unknown;
    } | null;

    const content = typeof body?.content === 'string' ? body.content : '';
    const attachmentIds = Array.isArray(body?.attachmentIds)
      ? body.attachmentIds.filter((x): x is string => typeof x === 'string')
      : [];
    const attachments = deps.resolveAttachmentsByIds(id, attachmentIds);

    if (!content.trim() && attachments.length === 0) {
      return c.json({ error: 'content or attachmentIds is required' }, 400);
    }

    // Handle lightweight Web slash commands cleanly.
    const parsedCmd = parseSlashCommand(content);
    if (parsedCmd && attachments.length === 0) {
      const cmdResult = await executeWebSlashCommand(deps, agentsMd, session.id, parsedCmd);
      if (cmdResult) {
        return c.json(cmdResult);
      }
    }

    const mode =
      body?.mode === 'steer' || body?.mode === 'queue' || body?.mode === 'auto'
        ? body.mode
        : 'auto';

    try {
      const result = await deps.coordinator.submitMessage({
        sessionId: id,
        content,
        sourceChannel: 'web',
        attachments,
        mode,
      });
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  app.post('/api/sessions/:id/messages/:messageId/tts', async (c) => {
    if (!deps.tts) return c.json({ error: '语音合成不可用' }, 503);
    try {
      return c.json(await deps.tts.synthesizeMessage(c.req.param('id'), c.req.param('messageId')));
    } catch (error) {
      if (error instanceof TtsError) return c.json({ error: error.message, code: error.code }, ttsHttpStatus(error));
      throw error;
    }
  });

  app.delete('/api/sessions/:id/messages/:messageId', (c) => {
    const id = c.req.param('id');
    const messageId = c.req.param('messageId');
    const existing = deps.store.getSessionRow(id);
    if (!existing) return c.json({ error: 'Session not found' }, 404);
    const res = deps.coordinator.cancelQueuedMessage(id, messageId);
    if (!res.ok) {
      if (res.reason === 'not_found') {
        return c.json({ error: 'Message not found' }, 404);
      }
      return c.json({ error: 'Only queued messages can be cancelled' }, 409);
    }
    return c.json({ ok: true, message: res.message });
  });

  app.post('/api/sessions/:id/interrupt', async (c) => {
    const id = c.req.param('id');
    const existing = deps.store.getSessionRow(id);
    if (!existing) return c.json({ error: 'Session not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { cancelQueued?: unknown } | null;
    const cancelQueued = typeof body?.cancelQueued === 'boolean' ? body.cancelQueued : true;
    const result = await deps.coordinator.interruptSession(id, {
      cancelQueued,
      waitForSettleMs: 1_200,
    });
    const freshRow = deps.store.getSessionRow(id) ?? existing;
    const activeTurn = deps.coordinator.getActiveTurnSnapshot(id);
    const session = deps.store.toSessionDto(freshRow, {
      activeTurnId: activeTurn?.turnId,
    });
    return c.json({
      ok: true,
      interrupted: result.interrupted,
      cancelledQueuedCount: result.cancelledQueuedCount,
      session,
      activeTurn,
    });
  });

  app.post('/api/sessions/:id/attachments', async (c) => {
    const id = c.req.param('id');
    const existing = deps.store.getSessionRow(id);
    if (!existing) return c.json({ error: 'Session not found' }, 404);

    const form = await c.req.formData().catch(() => null);
    if (!form) {
      return c.json({ error: 'Expected multipart/form-data body' }, 400);
    }

    const files: File[] = [];
    for (const entry of [...form.getAll('file'), ...form.getAll('files')]) {
      if (entry instanceof File) {
        files.push(entry);
      }
    }
    if (files.length === 0) {
      return c.json({ error: 'No files provided in "file" or "files" field' }, 400);
    }

    const saved: AttachmentMeta[] = [];
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        return c.json(
          { error: `File "${file.name}" exceeds 50MB limit` },
          400,
        );
      }
      const buf = Buffer.from(await file.arrayBuffer());
      if (deletingAttachments.has(id) || !deps.store.getSessionRow(id)) {
        return c.json({ error: 'Session not found' }, 404);
      }
      const meta = await deps.saveAttachmentBuffer(id, file.name, buf, file.type);
      saved.push(meta);
    }
    return c.json({ attachments: saved }, 201);
  });

  app.on(['GET', 'HEAD'], '/api/attachments/:sessionId/:date/:filename', (c) => {
    const { sessionId, date, filename } = c.req.param();
    let resolvedPath: string;
    try {
      resolvedPath = assertSafeAttachmentServePath(deps.config.attachmentsDir, sessionId, date, filename);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid path' }, 400);
    }

    let fd: number | undefined;
    try {
      if (!fs.statSync(resolvedPath).isFile()) return c.json({ error: 'Attachment not found' }, 404);
      fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return c.json({ error: 'Attachment not found' }, 404);

      const sample = Buffer.alloc(Math.min(64, stat.size));
      const prefix = sample.subarray(0, fs.readSync(fd, sample, 0, sample.length, 0));
      const mimeType = sniffMimeFromBuffer(prefix, filename);
      const inline = INLINE_SAFE_IMAGE_MIMES.has(mimeType) ||
        (INLINE_SAFE_AUDIO_MIMES.has(mimeType) && sniffAudioMagic(prefix, path.extname(filename).toLowerCase()) !== undefined);
      const headers: Record<string, string> = {
        'Content-Type': mimeType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Accept-Ranges': 'bytes',
      };
      if (!inline || c.req.query('download') === '1') {
        const name = sanitizeAttachmentFilename(filename);
        headers['Content-Disposition'] = `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
      }

      const requested = c.req.header('Range');
      const range = requested === undefined ? undefined : parseAttachmentRange(requested, stat.size);
      if (range === null) return new Response(null, {
        status: 416, headers: { ...headers, 'Content-Range': `bytes */${stat.size}`, 'Content-Length': '0' },
      });
      if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
      headers['Content-Length'] = String(range ? range.end - range.start + 1 : stat.size);
      const status = range ? 206 : 200;
      if (c.req.method === 'HEAD' || stat.size === 0) return new Response(null, { status, headers });

      const stream = fs.createReadStream(resolvedPath, { fd, ...range });
      fd = undefined; // The stream owns the descriptor, including on HTTP cancel.
      return new Response(Readable.toWeb(stream) as ReadableStream, { status, headers });
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        return c.json({ error: 'Attachment not found' }, 404);
      }
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  });

  // ===================== 4. Filesystem Directory Helper =====================

  app.get('/api/fs/dirs', (c) => {
    const rawPath = c.req.query('path')?.trim();
    if (rawPath && rawPath.includes('\0')) {
      return c.json({ error: 'Invalid directory path' }, 400);
    }
    const target = rawPath
      ? path.resolve(rawPath.replace(/^~(?=\/|$)/, os.homedir()))
      : deps.getPreferences().defaultCwd || os.homedir();

    if (isSensitiveFilePath(target)) {
      return c.json({ error: 'Access to sensitive directory is denied' }, 403);
    }

    let realTarget: string;
    let stat: fs.Stats;
    try {
      if (!fs.existsSync(target)) {
        return c.json({ error: `Directory not found: ${target}` }, 404);
      }
      realTarget = fs.realpathSync(target);
      if (isSensitiveFilePath(realTarget)) {
        return c.json({ error: 'Access to sensitive directory is denied' }, 403);
      }
      stat = fs.statSync(realTarget);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return c.json(
        { error: err instanceof Error ? err.message : 'Unable to inspect directory' },
        code === 'ENOENT' ? 404 : 403,
      );
    }
    if (!stat.isDirectory()) {
      return c.json({ error: `Not a directory: ${target}` }, 400);
    }

    const parent = path.dirname(target);
    const parentPath = parent !== target ? parent : null;
    const dirs: Array<{ name: string; path: string }> = [];

    try {
      const entries = fs.readdirSync(target, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(target, entry.name);
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try {
            isDir = fs.statSync(full).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (isDir) {
          dirs.push({ name: entry.name, path: full });
        }
      }
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Unable to read directory' },
        403,
      );
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    return c.json({ currentPath: target, parentPath, dirs });
  });

  // ===================== 5. Runners & Models =====================

  app.get('/api/runners', async (c) => {
    const runners = await deps.runnerRegistry.listAll();
    return c.json({ runners });
  });

  app.post('/api/runners/:id/refresh', async (c) => {
    const id = c.req.param('id');
    if (!isRunnerId(id)) {
      return c.json({ error: `Unknown runner: ${id}` }, 400);
    }
    const runner = await deps.runnerRegistry.refresh(id);
    return c.json({ runner });
  });

  // ===================== 6. Transcripts Explorer =====================

  app.get('/api/transcripts', (c) => {
    const q = c.req.query('q');
    const entries = deps.transcripts.listAndSearch(q);
    return c.json({
      entries,
      transcriptsDir: deps.config.transcriptsDir,
    });
  });

  app.get('/api/transcripts/:sessionId', (c) => {
    const sessionId = c.req.param('sessionId');
    try {
      const detail = deps.transcripts.readDetail(sessionId);
      if (!detail) return c.json({ error: 'Transcript not found' }, 404);
      return c.json({ transcript: detail });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid transcript path' }, 403);
    }
  });

  // ===================== 6b. Global AGENTS.md =====================

  app.get('/api/agents-md', (c) => {
    return c.json({ agentsMd: agentsMd.read() });
  });

  app.put('/api/agents-md', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { content?: unknown } | null;
    if (!body || typeof body.content !== 'string') {
      return c.json({ error: 'content string is required' }, 400);
    }
    try {
      const updated = agentsMd.write(body.content);
      deps.bus.publish({ type: 'agents_md_updated', agentsMd: updated });
      return c.json({ agentsMd: updated });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to save AGENTS.md' },
        400,
      );
    }
  });

  // ===================== 7. IM Channels, Pairing, Bindings & Outbox =====================

  const requireIM = () => deps.getIMGateway();

  app.get('/api/im/channels', (c) => {
    const im = requireIM();
    return c.json({ channels: im ? im.getChannelStatuses() : [] });
  });

  app.get('/api/im/channels/:channel', (c) => {
    const ch = c.req.param('channel');
    if (!isChannelId(ch)) return c.json({ error: `Unknown channel: ${ch}` }, 400);
    const im = requireIM();
    if (!im) return c.json({ error: 'IM gateway not initialized' }, 503);
    const status = im.getChannelStatuses().find((s) => s.channel === ch);
    if (!status) return c.json({ error: 'Channel not found' }, 404);
    return c.json({
      channel: status,
      config: im.getChannelConfig(ch),
    });
  });

  app.put('/api/im/channels/:channel', async (c) => {
    const ch = c.req.param('channel');
    if (!isChannelId(ch)) return c.json({ error: `Unknown channel: ${ch}` }, 400);
    const im = requireIM();
    if (!im) return c.json({ error: 'IM gateway not initialized' }, 503);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'Invalid config body' }, 400);
    }
    try {
      const channel = await im.updateChannelConfig(ch, body);
      return c.json({ channel });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/im/channels/:channel/test', async (c) => {
    const ch = c.req.param('channel');
    if (!isChannelId(ch)) return c.json({ error: `Unknown channel: ${ch}` }, 400);
    const im = requireIM();
    if (!im) return c.json({ error: 'IM gateway not initialized' }, 503);
    const result = await im.testChannel(ch);
    return c.json(result);
  });

  app.post('/api/im/channels/wechat/qr', async (c) => {
    const im = requireIM();
    if (!im) return c.json({ error: 'IM gateway not initialized' }, 503);
    try {
      const result = await im.startWechatQrLogin();
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/im/pairing', (c) => {
    const im = requireIM();
    if (!im) return c.json({ pending: [], allowlist: [] });
    return c.json(im.getPairingState());
  });

  app.post('/api/im/pairing/approve', async (c) => {
    const im = requireIM();
    if (!im) return c.json({ error: 'IM gateway not initialized' }, 503);
    const body = (await c.req.json().catch(() => null)) as { code?: unknown } | null;
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!code) return c.json({ error: 'Pairing code is required' }, 400);
    const approved = await im.approvePairing(code);
    if (!approved) return c.json({ error: 'Pairing code not found or expired' }, 404);
    return c.json({ approved });
  });

  app.post('/api/im/pairing/code', async (c) => {
    const im = requireIM();
    if (!im) return c.json({ error: 'IM gateway not initialized' }, 503);
    const body = (await c.req.json().catch(() => null)) as { channel?: unknown } | null;
    if (!isChannelId(body?.channel)) {
      return c.json({ error: 'Valid channel is required' }, 400);
    }
    const result = await im.generateOwnerPairingCode(body.channel);
    return c.json(result);
  });

  app.delete('/api/im/pairing/allowlist/:channel/:chatId', (c) => {
    const ch = c.req.param('channel');
    if (!isChannelId(ch)) return c.json({ error: `Unknown channel: ${ch}` }, 400);
    const chatId = c.req.param('chatId');
    const im = requireIM();
    if (!im) return c.json({ error: 'IM gateway not initialized' }, 503);
    const removed = im.revokeAllowlist(ch, chatId);
    if (!removed) return c.json({ error: 'Allowlist entry not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/im/bindings', (c) => {
    const bindings = deps.store.listAllBindings().map((b) => {
      const session = deps.store.getSessionRow(b.sessionId);
      return {
        ...b,
        sessionTitle: session?.title,
      };
    });
    return c.json({ bindings });
  });

  app.post('/api/im/bindings', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !isChannelId(body.channel) || typeof body.chatId !== 'string' || !body.chatId.trim()) {
      return c.json({ error: 'channel and chatId are required' }, 400);
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const session = sessionId ? deps.store.getSessionRow(sessionId) : null;
    if (!session) return c.json({ error: 'Target session not found' }, 404);

    const chatId = body.chatId.trim();
    const chatType = body.chatType === 'group' ? 'group' : 'dm';
    const bindingKey =
      typeof body.bindingKey === 'string' && body.bindingKey.trim()
        ? body.bindingKey.trim()
        : `${body.channel}:${chatId}`;

    const binding = deps.store.upsertBinding({
      bindingKey,
      channel: body.channel,
      chatId,
      chatType,
      chatName: typeof body.chatName === 'string' ? body.chatName.trim() : undefined,
      sessionId: session.id,
      requireMention:
        typeof body.requireMention === 'boolean' ? body.requireMention : undefined,
      conversationMode:
        body.conversationMode === 'thread' || body.conversationMode === 'chat'
          ? body.conversationMode
          : undefined,
      replyPolicy:
        body.replyPolicy === 'mirror' || body.replyPolicy === 'origin'
          ? body.replyPolicy
          : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
    });

    deps.transcripts.rebuildIndex();
    deps.bus.publish({
      type: 'session_upsert',
      session: deps.store.toSessionDto(session, {
        activeTurnId: deps.coordinator.getActiveTurnId(session.id),
      }),
    });
    return c.json({ binding }, 201);
  });

  app.patch('/api/im/bindings/:bindingKey', async (c) => {
    const bindingKey = c.req.param('bindingKey');
    const existing = deps.store.getBinding(bindingKey);
    if (!existing) return c.json({ error: 'Binding not found' }, 404);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: 'Invalid request body' }, 400);

    const nextSessionId =
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : existing.sessionId;
    const nextSession = deps.store.getSessionRow(nextSessionId);
    if (!nextSession) return c.json({ error: 'Target session not found' }, 404);

    const binding = deps.store.upsertBinding({
      bindingKey,
      channel: existing.channel,
      chatId: existing.chatId,
      chatType: existing.chatType,
      chatName: typeof body.chatName === 'string' ? body.chatName.trim() : existing.chatName,
      sessionId: nextSessionId,
      requireMention:
        typeof body.requireMention === 'boolean'
          ? body.requireMention
          : existing.requireMention,
      conversationMode:
        body.conversationMode === 'thread' || body.conversationMode === 'chat'
          ? body.conversationMode
          : existing.conversationMode,
      replyPolicy:
        body.replyPolicy === 'mirror' || body.replyPolicy === 'origin'
          ? body.replyPolicy
          : existing.replyPolicy,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
    });

    deps.transcripts.rebuildIndex();
    for (const sid of new Set([existing.sessionId, nextSessionId])) {
      const sRow = deps.store.getSessionRow(sid);
      if (sRow) {
        deps.bus.publish({
          type: 'session_upsert',
          session: deps.store.toSessionDto(sRow, {
            activeTurnId: deps.coordinator.getActiveTurnId(sid),
          }),
        });
      }
    }
    return c.json({ binding });
  });

  app.delete('/api/im/bindings/:bindingKey', (c) => {
    const bindingKey = c.req.param('bindingKey');
    const existing = deps.store.getBinding(bindingKey);
    if (!existing) return c.json({ error: 'Binding not found' }, 404);
    deps.store.deleteBinding(bindingKey);
    deps.transcripts.rebuildIndex();
    const sRow = deps.store.getSessionRow(existing.sessionId);
    if (sRow) {
      deps.bus.publish({
        type: 'session_upsert',
        session: deps.store.toSessionDto(sRow, {
          activeTurnId: deps.coordinator.getActiveTurnId(sRow.id),
        }),
      });
    }
    return c.json({ ok: true });
  });

  app.get('/api/im/outbox', (c) => {
    const statusParam = c.req.query('status');
    const status =
      statusParam === 'pending' ||
      statusParam === 'sending' ||
      statusParam === 'sent' ||
      statusParam === 'failed'
        ? statusParam
        : undefined;
    const limitRaw = Number.parseInt(c.req.query('limit') ?? '100', 10);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, limitRaw)) : 100;

    return c.json({
      records: deps.store.outbox.list(status, limit),
      counts: deps.store.outbox.counts(),
    });
  });

  app.post('/api/im/outbox/:id/retry', async (c) => {
    const id = c.req.param('id');
    const ok = deps.store.outbox.retryOne(id);
    if (!ok) return c.json({ error: 'Outbox record not found or not retryable' }, 404);
    const counts = deps.store.outbox.counts();
    deps.bus.publish({ type: 'outbox_updated', ...counts });
    const im = requireIM();
    if (im) {
      void im.flushOutboxNow().catch(() => {});
    }
    return c.json({ ok: true });
  });

  app.delete('/api/im/outbox/:id', (c) => {
    const id = c.req.param('id');
    const ok = deps.store.outbox.deleteOne(id);
    if (!ok) return c.json({ error: 'Outbox record not found' }, 404);
    const counts = deps.store.outbox.counts();
    deps.bus.publish({ type: 'outbox_updated', ...counts });
    return c.json({ ok: true });
  });

  // ===================== 8. Cron & System Preferences =====================

  app.get('/api/cron', (c) => {
    return c.json({ jobs: deps.store.listCronJobs() });
  });

  app.post('/api/cron', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: 'Invalid request body' }, 400);

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const scheduleType = body.scheduleType === 'once' ? 'once' : body.scheduleType === 'cron' ? 'cron' : null;
    const scheduleExpr = typeof body.scheduleExpr === 'string' ? body.scheduleExpr.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;

    if (!name || !sessionId || !scheduleType || !scheduleExpr || !prompt) {
      return c.json(
        { error: 'name, sessionId, scheduleType, scheduleExpr, and prompt are required' },
        400,
      );
    }
    if (!deps.store.getSessionRow(sessionId)) {
      return c.json({ error: 'Target session not found' }, 404);
    }

    let nextRunAt: number | null = null;
    try {
      nextRunAt = enabled ? computeNextRunAt(scheduleType, scheduleExpr) : null;
      if (enabled && scheduleType === 'once' && nextRunAt === null) {
        return c.json({ error: "'once' schedule timestamp must be in the future" }, 400);
      }
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid schedule' }, 400);
    }

    const job = deps.store.createCronJob({
      name,
      sessionId,
      scheduleType,
      scheduleExpr,
      prompt,
      notifyBindingKey:
        typeof body.notifyBindingKey === 'string' && body.notifyBindingKey.trim()
          ? body.notifyBindingKey.trim()
          : undefined,
      enabled,
      allowSilent: typeof body.allowSilent === 'boolean' ? body.allowSilent : undefined,
      nextRunAt,
    });
    deps.cron.nudge();
    return c.json({ job }, 201);
  });

  app.patch('/api/cron/:id', async (c) => {
    const id = c.req.param('id');
    const existing = deps.store.getCronJob(id);
    if (!existing) return c.json({ error: 'Cron job not found' }, 404);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: 'Invalid request body' }, 400);

    const nextSessionId =
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : existing.sessionId;
    if (!deps.store.getSessionRow(nextSessionId)) {
      return c.json({ error: 'Target session not found' }, 404);
    }

    const scheduleType =
      body.scheduleType === 'cron' || body.scheduleType === 'once'
        ? body.scheduleType
        : existing.scheduleType;
    const scheduleExpr =
      typeof body.scheduleExpr === 'string' && body.scheduleExpr.trim()
        ? body.scheduleExpr.trim()
        : existing.scheduleExpr;
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : existing.enabled;

    let nextRunAt: number | null | undefined = undefined;
    if (
      body.scheduleType !== undefined ||
      body.scheduleExpr !== undefined ||
      body.enabled !== undefined
    ) {
      if (!enabled) {
        nextRunAt = null;
      } else {
        try {
          nextRunAt = computeNextRunAt(scheduleType, scheduleExpr);
          if (scheduleType === 'once' && nextRunAt === null) {
            return c.json({ error: "'once' schedule timestamp must be in the future" }, 400);
          }
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : 'Invalid schedule' }, 400);
        }
      }
    }

    const job = deps.store.updateCronJob(id, {
      name: typeof body.name === 'string' ? body.name : undefined,
      sessionId: nextSessionId,
      scheduleType,
      scheduleExpr,
      prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
      notifyBindingKey:
        body.notifyBindingKey === null
          ? null
          : typeof body.notifyBindingKey === 'string'
            ? body.notifyBindingKey.trim() || null
            : undefined,
      enabled,
      allowSilent: typeof body.allowSilent === 'boolean' ? body.allowSilent : undefined,
      nextRunAt,
    });
    deps.cron.nudge();
    return c.json({ job });
  });

  app.delete('/api/cron/:id', (c) => {
    const id = c.req.param('id');
    const ok = deps.store.deleteCronJob(id);
    if (!ok) return c.json({ error: 'Cron job not found' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/cron/:id/run', async (c) => {
    const id = c.req.param('id');
    const existing = deps.store.getCronJob(id);
    if (!existing) return c.json({ error: 'Cron job not found' }, 404);
    await deps.cron.runNow(id);
    return c.json({ ok: true });
  });

  if (deps.tts) {
    const tts = deps.tts;
    const handleTts = async <T,>(run: () => Promise<T>) => {
      try { return Response.json(await run(), { headers: { 'Cache-Control': 'no-store' } }); }
      catch (error) {
        if (error instanceof TtsError) return Response.json({ error: error.message, code: error.code }, { status: ttsHttpStatus(error) });
        throw error;
      }
    };
    app.get('/api/tts/config', () => handleTts(() => tts.getConfig()));
    app.put('/api/tts/config', async (c) => {
      const body = await c.req.json().catch(() => null);
      return handleTts(() => tts.updateConfig(body));
    });
    app.post('/api/tts/test', async (c) => {
      const body = await c.req.json().catch(() => null);
      return handleTts(() => tts.testSynthesize(body?.text, body?.config));
    });
    app.get('/api/tts/voices', (c) => handleTts(async () => ({ voices: await tts.listVoices(c.req.query('languageCode')) })));
  }

  app.get('/api/system/status', async (c) => {
    const outboxCounts = deps.store.outbox.counts();
    const runners = await deps.runnerRegistry.listAll();
    const channels = deps.getIMGateway()?.getChannelStatuses() ?? [];
    const status: SystemStatusDto = {
      version: deps.config.version,
      serverEpoch: deps.bus.serverEpoch,
      uptimeSec: Math.floor(process.uptime()),
      pid: process.pid,
      rssBytes: process.memoryUsage().rss,
      host: deps.config.host,
      port: deps.config.port,
      dataDir: deps.config.dataDir,
      transcriptsDir: deps.config.transcriptsDir,
      agentsMdPath: deps.config.agentsMdPath,
      authRequired: deps.auth.isAuthRequired(),
      authenticated: deps.auth.isRequestAuthenticated(c.req.raw.headers),
      activeTurns: deps.coordinator.getActiveTurnCount(),
      outboxPending: outboxCounts.pending,
      outboxFailed: outboxCounts.failed,
      tts: await deps.tts?.getSummary(),
      preferences: deps.getPreferences(),
      channels,
      runners,
    };
    return c.json(status);
  });

  app.put('/api/system/preferences', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid preferences payload' }, 400);
    }
    const patch: Partial<SystemPreferencesDto> = {};
    if (typeof body.defaultCwd === 'string' && body.defaultCwd.trim()) {
      if (body.defaultCwd.includes('\0')) {
        return c.json({ error: 'Invalid defaultCwd' }, 400);
      }
      const resolved = path.resolve(body.defaultCwd.trim());
      try {
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          return c.json({ error: `Invalid defaultCwd: ${resolved}` }, 400);
        }
      } catch {
        return c.json({ error: `Invalid defaultCwd: ${resolved}` }, 400);
      }
      patch.defaultCwd = resolved;
    }
    if (body.defaultRunner !== undefined) {
      if (!isRunnerId(body.defaultRunner)) {
        return c.json({ error: 'Invalid defaultRunner' }, 400);
      }
      patch.defaultRunner = body.defaultRunner;
    }
    if (body.defaultModel === null || typeof body.defaultModel === 'string') {
      patch.defaultModel =
        body.defaultModel === null ? undefined : body.defaultModel.trim() || undefined;
    }
    if (body.defaultEffort === null || typeof body.defaultEffort === 'string') {
      patch.defaultEffort =
        body.defaultEffort === null ? undefined : body.defaultEffort.trim() || undefined;
    }
    if (typeof body.maxConcurrentTurns === 'number') {
      if (!Number.isInteger(body.maxConcurrentTurns) || body.maxConcurrentTurns < 1 || body.maxConcurrentTurns > 32) {
        return c.json({ error: 'maxConcurrentTurns must be an integer between 1 and 32' }, 400);
      }
      patch.maxConcurrentTurns = body.maxConcurrentTurns;
    }

    const preferences = deps.updatePreferences(patch);
    return c.json({ preferences });
  });

  // ===================== Static WebUI & SPA Fallback =====================

  const webDistDir = deps.webDistDir
    ? path.resolve(deps.webDistDir)
    : resolveDefaultWebDistDir();

  app.get('*', (c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: 'Not found' }, 404);
    }
    if (!fs.existsSync(webDistDir)) {
      return c.text('ng-personal-agents daemon is running. Build WebUI with `pnpm run build:web`.', 200);
    }

    const reqPath = c.req.path === '/' ? 'index.html' : c.req.path.replace(/^\/+/, '');
    try {
      const candidate = assertPathWithin(webDistDir, path.join(webDistDir, reqPath));
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const bytes = fs.readFileSync(candidate);
        return new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': mimeForStaticFile(candidate),
            ...(reqPath.startsWith('assets/')
              ? { 'Cache-Control': 'public, max-age=31536000, immutable' }
              : { 'Cache-Control': 'no-cache' }),
          },
        });
      }
    } catch {
      // fall through to SPA index.html
    }

    const indexPath = path.join(webDistDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      return new Response(fs.readFileSync(indexPath), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
      });
    }
    return c.json({ error: 'Not found' }, 404);
  });

  return app;
}

function resolveDefaultWebDistDir(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '../../dist/web'), // src/server/app.ts (tsx)
    path.resolve(moduleDir, '../../../dist/web'), // dist/server/server/app.js (built)
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

const WEB_VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const WEB_VALID_VARIANTS = new Set<BackendVariant>(['standard', 'max']);
const WEB_RESET_TOKENS = new Set([
  'default',
  'defaults',
  'inherit',
  'none',
  'null',
  'off',
  'clear',
  'reset',
  '-',
  '默认',
  '清除',
]);

async function executeWebSlashCommand(
  deps: AppDeps,
  agentsMd: AgentsMdManager,
  sessionId: string,
  cmd: ReturnType<typeof parseSlashCommand> & {},
): Promise<{ action: 'command'; commandReply: string; message?: ReturnType<typeof mapMessageRow> } | null> {
  const session = deps.store.getSessionRow(sessionId);
  if (!session) return null;

  switch (cmd.name) {
    case 'help':
    case 'h': {
      return {
        action: 'command',
        commandReply: [
          'Available commands:',
          '- `/help` — Show available commands',
          '- `/stop` — Interrupt the active turn and cancel queued messages',
          '- `/clear` — Reset native agent context (keeps Markdown transcript)',
          '- `/status` — Show session runner, model, cwd, and running state',
          '- `/where` — Show workspace & linked IM channel bindings',
          '- `/new [title]` — Create a new independent session',
          '- `/sessions` — List recent non-archived sessions',
          '- `/model [list|reset|<runner> [model]|<model>|effort:<lvl>|variant:<standard|max>]` — Inspect or switch runner/model',
          '- `/effort <low|medium|high|xhigh|max|ultra|default>` — Switch reasoning effort level',
          '- `/voice [status|off|auto|always|voice <name>|preset <id>]` — 查看或切换语音模式与音色',
          '- `/agents [show|add <rule>|clear]` — View or update cross-runner carry-on memory & global rules (AGENTS.md)',
        ].join('\n'),
      };
    }
    case 'voice': {
      const commandReply = executeVoiceCommand(cmd.args, deps.store.toSessionDto(session), (patch) => {
        const updated = deps.store.updateSession(sessionId, patch);
        if (!updated) return null;
        const dto = deps.store.toSessionDto(updated, { activeTurnId: deps.coordinator.getActiveTurnId(sessionId) });
        deps.bus.publish({ type: 'session_upsert', session: dto });
        return dto;
      }, deps.tts?.getVoiceSettings());
      return { action: 'command', commandReply };
    }
    case 'stop': {
      const res = await deps.coordinator.interruptSession(sessionId, {
        cancelQueued: true,
        waitForSettleMs: 1_200,
      });
      if (!res.interrupted) {
        return {
          action: 'command',
          commandReply: 'No active turn is running in this session.',
        };
      }
      const suffix =
        res.cancelledQueuedCount > 0
          ? ` Cancelled ${res.cancelledQueuedCount} queued message(s).`
          : '';
      return {
        action: 'command',
        commandReply: `Interrupted the active turn.${suffix}`,
      };
    }
    case 'clear': {
      await deps.coordinator.clearSessionContext(sessionId);
      const sysRow = deps.store.insertMessage({
        sessionId,
        role: 'system',
        status: 'done',
        sourceChannel: 'web',
        content: 'Context reset. Previous turns remain searchable in transcripts.',
      });
      const dto = mapMessageRow(sysRow);
      deps.bus.publish({ type: 'message_created', sessionId, message: dto });
      return {
        action: 'command',
        commandReply: 'Context reset. Previous turns remain searchable in transcripts.',
        message: dto,
      };
    }
    case 'status': {
      const activeId = deps.coordinator.getActiveTurnId(sessionId);
      const reply = [
        `Session: ${session.title} (${session.id})`,
        `Runner: ${session.runner}${session.model ? ` / ${session.model}` : ''}${session.model_provider ? ` [${session.model_provider}]` : ''}${session.effort ? ` (effort: ${session.effort})` : ''}${session.backend_variant ? ` (variant: ${session.backend_variant})` : ''}`,
        `Workspace: ${session.cwd}`,
        `State: ${activeId ? `running (${activeId})` : 'idle'} | Turns: ${session.turn_count}`,
      ].join('\n');
      return { action: 'command', commandReply: reply };
    }
    case 'where': {
      const bindings = deps.store.listBindingsForSession(sessionId);
      const linkedLine =
        bindings.length > 0
          ? bindings
              .map(
                (b) =>
                  `${b.bindingKey} (${b.replyPolicy}${b.enabled ? '' : ', disabled'})`,
              )
              .join(', ')
          : 'none (Web only)';
      return {
        action: 'command',
        commandReply: [
          `Session: ${session.title} (${session.id})`,
          `Workspace: ${session.cwd}`,
          `Linked IM channels: ${linkedLine}`,
        ].join('\n'),
      };
    }
    case 'new': {
      const title =
        cmd.rawArgs.trim().slice(0, 120) || path.basename(session.cwd) || 'New Session';
      const created = deps.store.createSession({
        title,
        cwd: session.cwd,
        runner: session.runner,
        model: session.model ?? undefined,
        modelProvider: session.model_provider ?? undefined,
        effort: session.effort ?? undefined,
        backendVariant: session.backend_variant ?? undefined,
      });
      deps.transcripts.ensureSessionFile(created);
      deps.transcripts.rebuildIndex();
      const dto = deps.store.toSessionDto(created);
      deps.bus.publish({ type: 'session_upsert', session: dto });
      return {
        action: 'command',
        commandReply: `Created new session "${created.title}" (${created.id}). Select it in the sidebar to switch.`,
      };
    }
    case 'sessions':
    case 'list':
    case 'ls': {
      const rows = deps.store.listSessionRows({ archived: false }).slice(0, 20);
      if (rows.length === 0) {
        return { action: 'command', commandReply: 'No active sessions.' };
      }
      const lines = ['Sessions:'];
      for (const s of rows) {
        const current = s.id === sessionId ? ' (current)' : '';
        const running = deps.coordinator.getActiveTurnId(s.id) ? ' [running]' : '';
        lines.push(
          `- [${s.id.slice(0, 12)}] ${s.title} — ${s.runner}${s.model ? `/${s.model}` : ''}${running}${current}`,
        );
      }
      return { action: 'command', commandReply: lines.join('\n') };
    }
    case 'effort': {
      const level = cmd.args[0]?.toLowerCase();
      if (!level) {
        return {
          action: 'command',
          commandReply: `Current effort: ${session.effort ?? 'default'}. Usage: /effort <low|medium|high|xhigh|max|ultra|default>`,
        };
      }
      let nextEffort: string | null;
      if (WEB_RESET_TOKENS.has(level)) {
        nextEffort = null;
      } else if (WEB_VALID_EFFORTS.has(level)) {
        nextEffort = level;
      } else {
        return {
          action: 'command',
          commandReply: `Invalid effort "${level}". Valid values: low | medium | high | xhigh | max | ultra | default`,
        };
      }
      const updated = deps.store.updateSession(sessionId, { effort: nextEffort });
      if (updated) {
        await deps.coordinator.onSessionUpdated(session, updated);
        deps.bus.publish({
          type: 'session_upsert',
          session: deps.store.toSessionDto(updated, {
            activeTurnId: deps.coordinator.getActiveTurnId(sessionId),
          }),
        });
      }
      return {
        action: 'command',
        commandReply: `Effort updated to: ${nextEffort ?? 'default'}`,
      };
    }
    case 'model': {
      const runners = await deps.runnerRegistry.listAll();
      if (cmd.args.length === 0) {
        return {
          action: 'command',
          commandReply: `Current runner/model: ${session.runner}${session.model ? ` / ${session.model}` : ' (default)'}${session.model_provider ? ` [${session.model_provider}]` : ''}${session.effort ? ` (effort: ${session.effort})` : ''}${session.backend_variant ? ` (variant: ${session.backend_variant})` : ''}`,
        };
      }
      const first = cmd.args[0]!.toLowerCase();
      if (first === 'list' || first === 'ls') {
        const filter = cmd.args[1]?.toLowerCase();
        if (filter) {
          const r = runners.find((x) => x.id === filter || x.label.toLowerCase() === filter);
          if (!r) {
            return {
              action: 'command',
              commandReply: `Unknown runner "${filter}". Available: ${runners.map((x) => x.id).join(' / ')}`,
            };
          }
          const lines = [
            `${r.label} (${r.id})${r.health.available ? '' : ' (unavailable)'}`,
            ...r.models.map((m) => `- ${m.id}${m.label !== m.id ? ` (${m.label})` : ''}`),
          ];
          return { action: 'command', commandReply: lines.join('\n') };
        }
        const lines = runners.map((r) => {
          const sample = r.models.slice(0, 6).map((m) => m.id).join(' / ') || '(default)';
          return `${r.id === session.runner ? '*' : '-'} ${r.id}: ${sample}`;
        });
        return { action: 'command', commandReply: lines.join('\n') };
      }
      if (cmd.args.length === 1 && WEB_RESET_TOKENS.has(first)) {
        const updated = deps.store.updateSession(sessionId, {
          model: null,
          modelProvider: null,
          effort: null,
          backendVariant: null,
        });
        if (updated) {
          await deps.coordinator.onSessionUpdated(session, updated);
          deps.bus.publish({
            type: 'session_upsert',
            session: deps.store.toSessionDto(updated, {
              activeTurnId: deps.coordinator.getActiveTurnId(sessionId),
            }),
          });
        }
        return { action: 'command', commandReply: 'Model overrides reset to runner defaults.' };
      }

      let nextRunner: RunnerId = session.runner;
      let runnerExplicit = false;
      let nextModel: string | null | undefined = undefined;
      let nextModelProvider: string | null | undefined = undefined;
      let nextEffort: string | null | undefined = undefined;
      let nextVariant: BackendVariant | null | undefined = undefined;
      const positional: string[] = [];

      for (const tok of cmd.args) {
        const kv = tok.match(/^([a-zA-Z_]+)[=:](.+)$/);
        if (kv) {
          const k = kv[1]!.toLowerCase();
          const v = kv[2]!.trim();
          if (k === 'runner' || k === 'engine') {
            const matched = runners.find((r) => r.id === v.toLowerCase());
            if (!matched) {
              return { action: 'command', commandReply: `Unknown runner "${v}".` };
            }
            nextRunner = matched.id;
            runnerExplicit = true;
            continue;
          }
          if (k === 'effort' || k === 'thinking') {
            if (WEB_RESET_TOKENS.has(v.toLowerCase())) nextEffort = null;
            else if (WEB_VALID_EFFORTS.has(v.toLowerCase())) nextEffort = v.toLowerCase();
            else {
              return {
                action: 'command',
                commandReply: `Invalid effort "${v}". Valid: low | medium | high | xhigh | max | ultra`,
              };
            }
            continue;
          }
          if (k === 'variant' || k === 'backend') {
            if (WEB_RESET_TOKENS.has(v.toLowerCase())) nextVariant = null;
            else if (WEB_VALID_VARIANTS.has(v.toLowerCase() as BackendVariant)) {
              nextVariant = v.toLowerCase() as BackendVariant;
            } else {
              return {
                action: 'command',
                commandReply: `Invalid variant "${v}". Valid: standard | max`,
              };
            }
            continue;
          }
          if (k === 'model' || k === 'm') {
            nextModel = WEB_RESET_TOKENS.has(v.toLowerCase()) ? null : v;
            continue;
          }
        }
        positional.push(tok);
      }

      if (positional.length > 0 && nextModel === undefined) {
        const head = positional[0]!.toLowerCase();
        if (isRunnerId(head) && !runnerExplicit) {
          nextRunner = head;
          runnerExplicit = true;
          const rest = positional.slice(1).join(' ').trim();
          if (rest) {
            nextModel = WEB_RESET_TOKENS.has(rest.toLowerCase()) ? null : rest;
          } else if (nextRunner !== session.runner) {
            nextModel = null;
            nextModelProvider = null;
          }
        } else {
          const spec = positional.join(' ').trim();
          nextModel = WEB_RESET_TOKENS.has(spec.toLowerCase()) ? null : spec;
        }
      }

      // Resolve catalog modelProvider / exact id when a concrete model is specified.
      if (typeof nextModel === 'string') {
        const targetRunner = runners.find((r) => r.id === nextRunner);
        const norm = nextModel.toLowerCase();
        const exact = targetRunner?.models.find(
          (m) => m.id.toLowerCase() === norm || m.label.trim().toLowerCase() === norm,
        );
        if (exact) {
          nextModel = exact.id;
          nextModelProvider = exact.modelProvider ?? null;
        } else {
          nextModelProvider = null;
        }
      }

      const patch: Parameters<AppStore['updateSession']>[1] = {};
      if (nextRunner !== session.runner) {
        patch.runner = nextRunner;
        if (nextModel === undefined) {
          patch.model = null;
          patch.modelProvider = null;
        }
        if (nextVariant === undefined) {
          patch.backendVariant = null;
        }
      }
      if (nextModel !== undefined) {
        patch.model = nextModel;
        patch.modelProvider = nextModel === null ? null : (nextModelProvider ?? null);
      }
      if (nextEffort !== undefined) patch.effort = nextEffort;
      if (nextVariant !== undefined) patch.backendVariant = nextVariant;

      const updated = deps.store.updateSession(sessionId, patch);
      if (updated) {
        await deps.coordinator.onSessionUpdated(session, updated);
        deps.bus.publish({
          type: 'session_upsert',
          session: deps.store.toSessionDto(updated, {
            activeTurnId: deps.coordinator.getActiveTurnId(sessionId),
          }),
        });
      }
      const shown = updated ?? session;
      return {
        action: 'command',
        commandReply: `Updated to ${shown.runner}${shown.model ? ` / ${shown.model}` : ' (default model)'}${shown.effort ? ` (effort: ${shown.effort})` : ''}${shown.backend_variant ? ` (variant: ${shown.backend_variant})` : ''}.`,
      };
    }
    case 'agents': {
      const sub = cmd.args[0]?.toLowerCase();
      if (!sub || sub === 'show') {
        const doc = agentsMd.read();
        const preview = doc.content.trim() || '(empty)';
        return {
          action: 'command',
          commandReply: `Global AGENTS.md (${doc.path}):\n\n${preview}`,
        };
      }
      if (sub === 'add') {
        const rule = cmd.rawArgs.replace(/^add\s+/i, '').trim();
        if (!rule) {
          return {
            action: 'command',
            commandReply: 'Usage: /agents add <memory note or persistent rule>',
          };
        }
        const current = agentsMd.read();
        const nextContent = appendAgentsMdRule(current.content, rule);
        const updated = agentsMd.write(nextContent);
        deps.bus.publish({ type: 'agents_md_updated', agentsMd: updated });
        return {
          action: 'command',
          commandReply: `Added rule to AGENTS.md (${updated.sizeBytes} bytes). All runners and future sessions will inherit it.`,
        };
      }
      if (sub === 'clear') {
        const updated = agentsMd.write(EMPTY_AGENTS_MD_HEADER);
        deps.bus.publish({ type: 'agents_md_updated', agentsMd: updated });
        return {
          action: 'command',
          commandReply: `Reset global AGENTS.md (${updated.path}).`,
        };
      }
      return {
        action: 'command',
        commandReply: [
          'Usage:',
          '- `/agents` — View global AGENTS.md (carry-on memory & rules)',
          '- `/agents add <rule>` — Append a dated entry (auto-prefixed with `[YYYY-MM-DD]`)',
          '- `/agents clear` — Reset global AGENTS.md',
        ].join('\n'),
      };
    }
    default:
      return null;
  }
}
