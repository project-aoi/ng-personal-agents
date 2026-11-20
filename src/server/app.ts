import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  CHANNEL_IDS,
  RUNNER_IDS,
  type AttachmentMeta,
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
  LoginRateLimiter,
  validateHostAndCsrf,
  type AuthManager,
} from './security.js';
import type { TranscriptManager } from './transcripts/manager.js';

const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50MB
const SSE_PING_INTERVAL_MS = 20_000;

export interface AppDeps {
  config: DaemonConfig;
  store: AppStore;
  auth: AuthManager;
  bus: EventBus;
  transcripts: TranscriptManager;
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
  ) => Promise<AttachmentMeta>;
  resolveAttachmentsByIds: (sessionId: string, ids: string[]) => AttachmentMeta[];
  webDistDir?: string;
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

export function sniffMimeFromBuffer(buf: Buffer, fallbackName: string, hint?: string): string {
  if (buf.length >= 8) {
    // PNG
    if (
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
    // JPEG
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
    // GIF
    if (
      buf[0] === 0x47 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x38
    ) {
      return 'image/gif';
    }
    // WebP (RIFF....WEBP)
    if (
      buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return 'image/webp';
    }
    // BMP
    if (buf[0] === 0x42 && buf[1] === 0x4d) {
      return 'image/bmp';
    }
    // AVIF (....ftypavif / ....ftypavis)
    if (
      buf.length >= 12 &&
      buf.toString('ascii', 4, 8) === 'ftyp' &&
      (buf.toString('ascii', 8, 12) === 'avif' || buf.toString('ascii', 8, 12) === 'avis')
    ) {
      return 'image/avif';
    }
    // PDF
    if (buf.toString('ascii', 0, 5) === '%PDF-') {
      return 'application/pdf';
    }
  }

  const ext = path.extname(fallbackName).toLowerCase();
  const extMap: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.avif': 'image/avif',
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
  if (hint && hint.trim() && hint !== 'application/octet-stream') {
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
  const saveAttachmentBuffer = async (
    sessionId: string,
    fileName: string,
    data: Buffer,
    mimeTypeHint?: string,
  ): Promise<AttachmentMeta> => {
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

    const sessionRoot = path.join(config.attachmentsDir, sessionId);
    const targetPath = assertPathWithin(sessionRoot, path.join(sessionRoot, dateSeg, storedName));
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

  return { saveAttachmentBuffer, resolveAttachmentsByIds };
}

export function createHttpApp(deps: AppDeps): Hono {
  const app = new Hono();
  const loginLimiter = new LoginRateLimiter();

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
      let highestDeliveredSeq = 0;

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
    const cwd =
      typeof body.cwd === 'string' && body.cwd.trim()
        ? path.resolve(body.cwd.trim())
        : prefs.defaultCwd;

    if (!fs.existsSync(cwd)) {
      return c.json({ error: `Working directory does not exist: ${cwd}` }, 400);
    }
    if (!fs.statSync(cwd).isDirectory()) {
      return c.json({ error: `Path is not a directory: ${cwd}` }, 400);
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
    const id = decodeURIComponent(c.req.param('id'));
    const prev = deps.store.getSessionRow(id);
    if (!prev) return c.json({ error: 'Session not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const patch: Parameters<AppStore['updateSession']>[1] = {};

    if (typeof body.title === 'string') {
      const trimmed = body.title.trim().slice(0, 120);
      if (!trimmed) return c.json({ error: 'Title cannot be empty' }, 400);
      patch.title = trimmed;
    }
    if (typeof body.cwd === 'string') {
      const resolved = path.resolve(body.cwd.trim());
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        return c.json({ error: `Invalid working directory: ${resolved}` }, 400);
      }
      patch.cwd = resolved;
    }
    if (body.runner !== undefined) {
      if (!isRunnerId(body.runner)) {
        return c.json({ error: 'Invalid runner id' }, 400);
      }
      patch.runner = body.runner;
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
    const id = decodeURIComponent(c.req.param('id'));
    const existing = deps.store.getSessionRow(id);
    if (!existing) return c.json({ error: 'Session not found' }, 404);

    // Abort & await any active turn BEFORE deleting DB row to prevent FK/transcript races.
    // P-SAFE-1: NEVER touch `existing.cwd` on disk!
    await deps.coordinator.abortAndDisposeSession(id);
    deps.store.deleteSession(id);
    deps.transcripts.rebuildIndex();
    deps.bus.publish({ type: 'session_deleted', sessionId: id });
    return c.json({ ok: true });
  });

  app.post('/api/sessions/:id/clear', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const updated = await deps.coordinator.clearSessionContext(id);
    if (!updated) return c.json({ error: 'Session not found' }, 404);
    const dto = deps.store.toSessionDto(updated, {
      activeTurnId: deps.coordinator.getActiveTurnId(id),
    });
    return c.json({ ok: true, session: dto });
  });

  app.get('/api/sessions/:id/messages', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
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
      eventSeq,
    };
    return c.json(payload);
  });

  app.post('/api/sessions/:id/messages', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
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
      const cmdResult = await executeWebSlashCommand(deps, session.id, parsedCmd);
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

  app.post('/api/sessions/:id/interrupt', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const existing = deps.store.getSessionRow(id);
    if (!existing) return c.json({ error: 'Session not found' }, 404);
    const interrupted = await deps.coordinator.interruptSession(id);
    return c.json({ ok: true, interrupted });
  });

  app.post('/api/sessions/:id/attachments', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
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
      const meta = await deps.saveAttachmentBuffer(id, file.name, buf, file.type);
      saved.push(meta);
    }
    return c.json({ attachments: saved }, 201);
  });

  app.get('/api/attachments/:sessionId/:date/:filename', (c) => {
    const sessionId = decodeURIComponent(c.req.param('sessionId'));
    const date = decodeURIComponent(c.req.param('date'));
    const filename = decodeURIComponent(c.req.param('filename'));

    let resolvedPath: string;
    try {
      resolvedPath = assertSafeAttachmentServePath(
        deps.config.attachmentsDir,
        sessionId,
        date,
        filename,
      );
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid path' }, 400);
    }

    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
      return c.json({ error: 'Attachment not found' }, 404);
    }

    const buf = fs.readFileSync(resolvedPath);
    const mimeType = sniffMimeFromBuffer(buf, filename);
    const headers: Record<string, string> = {
      'Content-Type': mimeType,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    };
    if (!INLINE_SAFE_IMAGE_MIMES.has(mimeType)) {
      headers['Content-Disposition'] = `attachment; filename="${sanitizeAttachmentFilename(filename)}"`;
    }
    return new Response(buf, { status: 200, headers });
  });

  // ===================== 4. Filesystem Directory Helper =====================

  app.get('/api/fs/dirs', (c) => {
    const rawPath = c.req.query('path')?.trim();
    const target = rawPath
      ? path.resolve(rawPath.replace(/^~(?=\/|$)/, os.homedir()))
      : deps.getPreferences().defaultCwd || os.homedir();

    if (!fs.existsSync(target)) {
      return c.json({ error: `Directory not found: ${target}` }, 404);
    }
    const stat = fs.statSync(target);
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
    const sessionId = decodeURIComponent(c.req.param('sessionId'));
    const detail = deps.transcripts.readDetail(sessionId);
    if (!detail) return c.json({ error: 'Transcript not found' }, 404);
    return c.json({ transcript: detail });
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
    const chatId = decodeURIComponent(c.req.param('chatId'));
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
    const bindingKey = decodeURIComponent(c.req.param('bindingKey'));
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
    const bindingKey = decodeURIComponent(c.req.param('bindingKey'));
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
    const id = decodeURIComponent(c.req.param('id'));
    const ok = deps.store.outbox.retryOne(id);
    if (!ok) return c.json({ error: 'Outbox record not found or not retryable' }, 404);
    const counts = deps.store.outbox.counts();
    deps.bus.publish({ type: 'outbox_updated', ...counts });
    const im = requireIM();
    if (im) {
      void im.flushOutboxNow();
    }
    return c.json({ ok: true });
  });

  app.delete('/api/im/outbox/:id', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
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
      nextRunAt,
    });
    return c.json({ job }, 201);
  });

  app.patch('/api/cron/:id', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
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
      nextRunAt,
    });
    return c.json({ job });
  });

  app.delete('/api/cron/:id', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const ok = deps.store.deleteCronJob(id);
    if (!ok) return c.json({ error: 'Cron job not found' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/cron/:id/run', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const existing = deps.store.getCronJob(id);
    if (!existing) return c.json({ error: 'Cron job not found' }, 404);
    await deps.cron.runNow(id);
    return c.json({ ok: true });
  });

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
      authRequired: deps.auth.isAuthRequired(),
      authenticated: deps.auth.isRequestAuthenticated(c.req.raw.headers),
      activeTurns: deps.coordinator.getActiveTurnCount(),
      outboxPending: outboxCounts.pending,
      outboxFailed: outboxCounts.failed,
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
      const resolved = path.resolve(body.defaultCwd.trim());
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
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
    : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../dist/web');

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

async function executeWebSlashCommand(
  deps: AppDeps,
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
          '- `/stop` — Interrupt the active turn in this session',
          '- `/clear` — Reset native agent context (keeps Markdown transcript)',
          '- `/status` — Show session runner, model, cwd, and running state',
          '- `/model [runner] <model>` — Switch runner and/or model',
          '- `/effort <level|default>` — Switch reasoning effort level',
        ].join('\n'),
      };
    }
    case 'stop': {
      const interrupted = await deps.coordinator.interruptSession(sessionId);
      return {
        action: 'command',
        commandReply: interrupted
          ? 'Interrupted the active turn.'
          : 'No active turn is running in this session.',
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
        `Runner: ${session.runner}${session.model ? ` / ${session.model}` : ''}${session.effort ? ` (effort: ${session.effort})` : ''}`,
        `Workspace: ${session.cwd}`,
        `State: ${activeId ? `running (${activeId})` : 'idle'} | Turns: ${session.turn_count}`,
      ].join('\n');
      return { action: 'command', commandReply: reply };
    }
    case 'effort': {
      const level = cmd.args[0]?.toLowerCase();
      if (!level) {
        return {
          action: 'command',
          commandReply: `Current effort: ${session.effort ?? 'default'}. Usage: /effort <low|medium|high|xhigh|max|ultra|default>`,
        };
      }
      const nextEffort = level === 'default' || level === 'reset' ? null : level;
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
      if (cmd.args.length === 0) {
        return {
          action: 'command',
          commandReply: `Current runner/model: ${session.runner}${session.model ? ` / ${session.model}` : ''}`,
        };
      }
      const first = cmd.args[0]!.toLowerCase();
      if (first === 'reset') {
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
      let nextModel: string | null = session.model;
      if (isRunnerId(first)) {
        nextRunner = first;
        nextModel = cmd.args.slice(1).join(' ').trim() || null;
      } else {
        nextModel = cmd.rawArgs.trim() || null;
      }
      const updated = deps.store.updateSession(sessionId, {
        runner: nextRunner,
        model: nextModel,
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
      return {
        action: 'command',
        commandReply: `Updated to ${nextRunner}${nextModel ? ` / ${nextModel}` : ' (default model)'}.`,
      };
    }
    default:
      return null;
  }
}
