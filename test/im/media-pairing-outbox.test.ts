import fs from 'node:fs';
import { AppStore } from '../../src/server/db/store.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelId, OutboxRecordDto } from '../../src/shared/protocol.js';
import type {
  IMChannelAdapter,
  OutboxPayload,
  OutboxStoreLike,
} from '../../src/server/im/types.js';
import {
  detectImageMimeTypeStrict,
  extractOutboundImages,
  fetchBounded,
  isBlockedSensitivePath,
  MediaSizeLimitError,
  readStreamBounded,
  resolveContainedFile,
  stripMarkdownCode,
} from '../../src/server/im/media.js';
import {
  PAIRING_TTL_MS,
  PairingStore,
  REJECT_COOLDOWN_MS,
} from '../../src/server/im/pairing.js';
import {
  buildOutboxTargetKey,
  isPermanentDeliveryError,
  OutboxWorker,
} from '../../src/server/im/outbox.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const GIF_MAGIC = Buffer.from('GIF89a000000', 'ascii');
const WEBP_MAGIC = Buffer.from('RIFF1234WEBP', 'ascii');
const BMP_MAGIC = Buffer.from([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const TIFF_LE = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
const TIFF_BE = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 0, 0, 0, 0, 0]);
const AVIF_MAGIC = Buffer.from([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-im-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('media.ts — magic bytes, bounded streaming, and outbound extraction security', () => {
  it('detects all 7 supported image formats strictly from magic bytes', () => {
    expect(detectImageMimeTypeStrict(PNG_MAGIC)).toBe('image/png');
    expect(detectImageMimeTypeStrict(JPEG_MAGIC)).toBe('image/jpeg');
    expect(detectImageMimeTypeStrict(GIF_MAGIC)).toBe('image/gif');
    expect(detectImageMimeTypeStrict(WEBP_MAGIC)).toBe('image/webp');
    expect(detectImageMimeTypeStrict(BMP_MAGIC)).toBe('image/bmp');
    expect(detectImageMimeTypeStrict(TIFF_LE)).toBe('image/tiff');
    expect(detectImageMimeTypeStrict(TIFF_BE)).toBe('image/tiff');
    expect(detectImageMimeTypeStrict(AVIF_MAGIC)).toBe('image/avif');
    expect(detectImageMimeTypeStrict(Buffer.from('plain text file'))).toBeNull();
    expect(detectImageMimeTypeStrict(Buffer.from([0x00]))).toBeNull();
  });

  it('enforces maxBytes during bounded streaming and fetchBounded', async () => {
    async function* chunks() {
      yield Buffer.alloc(60);
      yield Buffer.alloc(60);
    }
    await expect(readStreamBounded(chunks(), 100)).rejects.toBeInstanceOf(
      MediaSizeLimitError,
    );

    const mockFetch = vi.fn(async () =>
      new Response(Buffer.alloc(200), {
        status: 200,
        headers: { 'content-length': '200' },
      }),
    ) as unknown as typeof fetch;

    await expect(
      fetchBounded('https://example.com/big.bin', {
        maxBytes: 100,
        fetchImpl: mockFetch,
      }),
    ).rejects.toBeInstanceOf(MediaSizeLimitError);
  });

  it('strips fenced and inline code blocks before extracting outbound Markdown images', () => {
    const md = [
      'Here is an example:',
      '```markdown',
      '![ignored](inside-fence.png)',
      '```',
      'Inline `![also-ignored](inline.png)` and real ![ok](real.png)',
    ].join('\n');
    const stripped = stripMarkdownCode(md);
    expect(stripped).not.toContain('inside-fence.png');
    expect(stripped).not.toContain('inline.png');
    expect(stripped).toContain('real.png');
  });

  it('extracts only contained valid images and blocks traversal, symlinks, code examples, and secrets', () => {
    const root = makeTempDir();
    const cwd = path.join(root, 'workspace');
    const attachDir = path.join(root, 'data', 'attachments', 'sess-1');
    const otherAttachDir = path.join(root, 'data', 'attachments', 'sess-2');
    const outsideDir = path.join(root, 'outside');

    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(attachDir, { recursive: true });
    fs.mkdirSync(otherAttachDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const validCwdImg = path.join(cwd, 'chart.png');
    const validAttachImg = path.join(attachDir, 'snap.jpg');
    const fakeImg = path.join(cwd, 'fake.png');
    const otherSessionImg = path.join(otherAttachDir, 'other.png');
    const outsideImg = path.join(outsideDir, 'leak.png');
    const symlinkEscape = path.join(cwd, 'escape.png');
    const envDirImg = path.join(cwd, '.ssh', 'key.png');
    const secretFile = path.join(cwd, 'secrets.enc.json');
    const pemFile = path.join(cwd, 'cert.pem');

    fs.mkdirSync(path.dirname(envDirImg), { recursive: true });
    fs.writeFileSync(validCwdImg, PNG_MAGIC);
    fs.writeFileSync(validAttachImg, JPEG_MAGIC);
    fs.writeFileSync(fakeImg, Buffer.from('not actually a png'));
    fs.writeFileSync(otherSessionImg, PNG_MAGIC);
    fs.writeFileSync(outsideImg, PNG_MAGIC);
    fs.symlinkSync(outsideImg, symlinkEscape);
    fs.writeFileSync(envDirImg, PNG_MAGIC);
    fs.writeFileSync(secretFile, '{}');
    fs.writeFileSync(pemFile, 'PRIVATE KEY');

    const markdown = [
      '```md',
      '![code](chart.png)',
      '```',
      'Result: ![chart](chart.png) and ![dup](chart.png)',
      'Attachment: ![snap](snap.jpg)',
      'Remote: ![remote](https://example.com/a.png)',
      'Fake: ![fake](fake.png)',
      'Traversal: ![other](../data/attachments/sess-2/other.png)',
      'Symlink: ![escape](escape.png)',
      'Sensitive dir: ![ssh](.ssh/key.png)',
      'Generic link should not auto-upload: [chart](chart.png)',
    ].join('\n');

    const extracted = extractOutboundImages(markdown, {
      sessionCwd: cwd,
      sessionAttachmentsDir: attachDir,
    });

    expect(extracted.map((i) => i.fileName)).toEqual(['chart.png', 'snap.jpg']);
    expect(extracted[0]?.mimeType).toBe('image/png');
    expect(extracted[1]?.mimeType).toBe('image/jpeg');

    // Verify sensitive filename blocks
    expect(isBlockedSensitivePath('/a/b/.env')).toBe(true);
    expect(isBlockedSensitivePath('/a/b/.env.production')).toBe(true);
    expect(isBlockedSensitivePath('/a/.gnupg/trustdb.gpg')).toBe(true);
    expect(isBlockedSensitivePath('/a/private.key')).toBe(true);
    expect(isBlockedSensitivePath('/a/ngpa.db')).toBe(true);
    expect(resolveContainedFile(secretFile, { sessionCwd: cwd, sessionAttachmentsDir: attachDir })).toBeNull();
    expect(resolveContainedFile(pemFile, { sessionCwd: cwd, sessionAttachmentsDir: attachDir })).toBeNull();
  });
});

describe('pairing.ts — bot-issued codes, cooldown, owner codes & allowlist CRUD', () => {
  function makeKv() {
    const map = new Map<string, unknown>();
    return {
      getKv<T = unknown>(k: string): T | null {
        return (map.get(k) as T | undefined) ?? null;
      },
      setKv(k: string, v: unknown): void {
        map.set(k, v);
      },
    };
  }

  it('creates pending 6-char codes, enforces 5m reply cooldown & 10m TTL, and approves cleanly', () => {
    let now = 1_000_000;
    const store = new PairingStore(makeKv(), { now: () => now });

    expect(store.isAllowed('telegram', '1001')).toBe(false);

    const first = store.createOrReusePendingRequest({
      channel: 'telegram',
      chatId: '1001',
      chatType: 'dm',
      senderName: 'Alice',
    });
    expect(first.created).toBe(true);
    expect(first.shouldReply).toBe(true);
    expect(first.request.code).toMatch(/^[A-Z0-9]{6}$/);

    // Repeat within 5m cooldown reuses code and suppresses spam reply
    now += 60_000;
    const second = store.createOrReusePendingRequest({
      channel: 'telegram',
      chatId: '1001',
      chatType: 'dm',
    });
    expect(second.created).toBe(false);
    expect(second.shouldReply).toBe(false);
    expect(second.request.code).toBe(first.request.code);

    // After 5m cooldown, replies again with same unexpired code
    now += REJECT_COOLDOWN_MS;
    const third = store.createOrReusePendingRequest({
      channel: 'telegram',
      chatId: '1001',
      chatType: 'dm',
    });
    expect(third.shouldReply).toBe(true);
    expect(third.request.code).toBe(first.request.code);

    // Approve case-insensitively
    const approved = store.approvePendingCode(first.request.code.toLowerCase());
    expect(approved).not.toBeNull();
    expect(store.isAllowed('telegram', '1001')).toBe(true);
    expect(store.getState().pending).toHaveLength(0);

    // Revoke
    expect(store.revoke('telegram', '1001')).toBe(true);
    expect(store.isAllowed('telegram', '1001')).toBe(false);
  });

  it('expires pending & owner-generated codes after 10m and enforces channel scoping', () => {
    let now = 2_000_000;
    const store = new PairingStore(makeKv(), { now: () => now });

    const owner = store.generateOwnerCode('qq');
    // Wrong channel fails
    expect(
      store.redeemOwnerCode('telegram', owner.code, {
        chatId: '999',
        chatType: 'group',
      }),
    ).toBeNull();

    // Right channel succeeds (single-use)
    const ok = store.redeemOwnerCode('qq', owner.code, {
      chatId: 'group:g1',
      chatType: 'group',
      label: 'Dev Group',
    });
    expect(ok).not.toBeNull();
    expect(store.isAllowed('qq', 'group:g1')).toBe(true);

    // Second redemption fails
    expect(
      store.redeemOwnerCode('qq', owner.code, {
        chatId: 'group:g2',
        chatType: 'group',
      }),
    ).toBeNull();

    // Expiry check
    const owner2 = store.generateOwnerCode('telegram');
    now += PAIRING_TTL_MS + 1;
    expect(
      store.redeemOwnerCode('telegram', owner2.code, {
        chatId: '555',
        chatType: 'dm',
      }),
    ).toBeNull();
  });
});

describe('outbox.ts — per-target FIFO, crash recovery, backoff retry & permanent errors', () => {
  function createInMemoryOutboxStore(nowRef: { now: number }): OutboxStoreLike & {
    rows: Array<OutboxRecordDto & { payload: OutboxPayload }>;
  } {
    let seq = 0;
    const rows: Array<OutboxRecordDto & { payload: OutboxPayload }> = [];

    return {
      rows,
      enqueue(input) {
        seq += 1;
        const rec: OutboxRecordDto & { payload: OutboxPayload } = {
          seq,
          id: input.id ?? `out-${seq}`,
          channel: input.channel,
          targetKey: input.targetKey,
          sessionId: input.sessionId,
          status: 'pending',
          attempts: 0,
          nextAttemptAt: nowRef.now,
          createdAt: nowRef.now,
          updatedAt: nowRef.now,
          payload: input.payload,
        };
        rows.push(rec);
        return rec;
      },
      claimReady(limit = 10) {
        const claimed: Array<OutboxRecordDto & { payload: OutboxPayload }> = [];
        for (const candidate of rows) {
          if (claimed.length >= limit) break;
          if (candidate.status !== 'pending' || candidate.nextAttemptAt > nowRef.now) {
            continue;
          }
          const blocked = rows.some(
            (earlier) =>
              earlier.targetKey === candidate.targetKey &&
              earlier.seq < candidate.seq &&
              (earlier.status === 'pending' || earlier.status === 'sending'),
          );
          if (blocked) continue;
          candidate.status = 'sending';
          candidate.updatedAt = nowRef.now;
          claimed.push(candidate);
        }
        return claimed;
      },
      markSent(id) {
        const r = rows.find((x) => x.id === id);
        if (r) {
          r.status = 'sent';
          r.lastError = undefined;
          r.updatedAt = nowRef.now;
        }
      },
      markRetry(id, nextAttemptAt, error) {
        const r = rows.find((x) => x.id === id);
        if (r) {
          r.status = 'pending';
          r.attempts += 1;
          r.nextAttemptAt = nextAttemptAt;
          r.lastError = error;
          r.updatedAt = nowRef.now;
        }
      },
      markFailed(id, error) {
        const r = rows.find((x) => x.id === id);
        if (r) {
          r.status = 'failed';
          r.attempts += 1;
          r.lastError = error;
          r.updatedAt = nowRef.now;
        }
      },
      resetSendingToPending() {
        let count = 0;
        for (const r of rows) {
          if (r.status === 'sending') {
            r.status = 'pending';
            r.nextAttemptAt = nowRef.now;
            count += 1;
          }
        }
        return count;
      },
      list(status, limit = 100) {
        return rows
          .filter((r) => !status || r.status === status)
          .slice(0, limit);
      },
      retryOne(id) {
        const r = rows.find((x) => x.id === id && x.status === 'failed');
        if (!r) return false;
        r.status = 'pending';
        r.attempts = 0;
        r.nextAttemptAt = nowRef.now;
        return true;
      },
      deleteOne(id) {
        const idx = rows.findIndex((x) => x.id === id);
        if (idx === -1) return false;
        rows.splice(idx, 1);
        return true;
      },
      counts() {
        return {
          pending: rows.filter((r) => r.status === 'pending' || r.status === 'sending')
            .length,
          failed: rows.filter((r) => r.status === 'failed').length,
        };
      },
    };
  }

  it('preserves strict per-target FIFO, retries transient errors with backoff, and marks 4xx permanent', async () => {
    const clock = { now: 10_000 };
    const store = createInMemoryOutboxStore(clock);
    const deliveredTexts: string[] = [];
    let failOnce = true;

    const fakeAdapter: IMChannelAdapter = {
      id: 'feishu',
      label: 'Feishu',
      capabilities: {
        markdown: 'card2',
        maxTextLength: 28000,
        typing: true,
        threads: true,
        images: true,
        files: true,
        cards: true,
        liveStream: true,
        liveProgress: true,
        requiresPairing: false,
      },
      start: async () => {},
      stop: async () => {},
      isConnected: () => true,
      sendText: async (_target, text) => {
        if (text === 'bad-403') {
          const err = new Error('Forbidden') as Error & { status: number };
          err.status = 403;
          throw err;
        }
        if (text === 'first' && failOnce) {
          failOnce = false;
          const err = new Error('503 temporary') as Error & { status: number };
          err.status = 503;
          throw err;
        }
        deliveredTexts.push(text);
        return `ext-${deliveredTexts.length}`;
      },
    };

    const targetA = { channel: 'feishu' as ChannelId, chatId: 'oc_1', threadId: 't1' };
    const targetB = { channel: 'feishu' as ChannelId, chatId: 'oc_1', threadId: 't2' };
    expect(buildOutboxTargetKey(targetA)).toBe('feishu:oc_1:t1');
    expect(buildOutboxTargetKey(targetB)).toBe('feishu:oc_1:t2');

    // Enqueue 2 items on t1 and 1 permanent failure + 1 good item on t2
    store.enqueue({
      id: 'm1',
      channel: 'feishu',
      targetKey: buildOutboxTargetKey(targetA),
      payload: { target: targetA, kind: 'text', text: 'first' },
    });
    store.enqueue({
      id: 'm2',
      channel: 'feishu',
      targetKey: buildOutboxTargetKey(targetA),
      payload: { target: targetA, kind: 'text', text: 'second' },
    });
    store.enqueue({
      id: 'm3',
      channel: 'feishu',
      targetKey: buildOutboxTargetKey(targetB),
      payload: { target: targetB, kind: 'text', text: 'bad-403' },
    });
    store.enqueue({
      id: 'm4',
      channel: 'feishu',
      targetKey: buildOutboxTargetKey(targetB),
      payload: { target: targetB, kind: 'text', text: 'after-failed' },
    });

    const permanentErrors: string[] = [];
    const worker = new OutboxWorker({
      store,
      getAdapter: () => fakeAdapter,
      retryDelaysMs: [1_000, 5_000],
      now: () => clock.now,
      onPermanentFailure: (_rec, err) => permanentErrors.push(err),
    });

    // Cycle 1: claims m1 (transient fail -> retry at +1000) and m3 (permanent 403 -> failed).
    // m2 must NOT be claimed while m1 is pending!
    await worker.flushOnce();
    expect(deliveredTexts).toEqual([]);
    expect(permanentErrors).toEqual(['Forbidden']);
    expect(store.rows.find((r) => r.id === 'm1')?.status).toBe('pending');
    expect(store.rows.find((r) => r.id === 'm1')?.nextAttemptAt).toBe(11_000);
    expect(store.rows.find((r) => r.id === 'm3')?.status).toBe('failed');

    // Cycle 2 (still at t=10_000): m4 IS unblocked because m3 is 'failed' (not 'pending'/'sending')!
    await worker.flushOnce();
    expect(deliveredTexts).toEqual(['after-failed']);

    // Advance past m1 backoff -> delivers m1, then next flush delivers m2 in strict FIFO order
    clock.now = 11_000;
    await worker.flushOnce();
    await worker.flushOnce();
    expect(deliveredTexts).toEqual(['after-failed', 'first', 'second']);
    expect(store.counts()).toEqual({ pending: 0, failed: 1 });
  });

  it('recovers a queued voice from SQLite, delivers native or falls back to the original MP3, and retries only failed text', async () => {
    const dir = fs.realpathSync(makeTempDir());
    const db = path.join(dir, 'ngpa.db');
    const filePath = path.join(dir, 'voice.mp3');
    fs.writeFileSync(filePath, 'test mp3 bytes');
    const target = { channel: 'telegram' as const, chatId: '1', threadId: '7' };
    const enqueue = (store: AppStore, id: string) => store.outbox.enqueue({ id, channel: target.channel,
      targetKey: buildOutboxTargetKey(target), payload: { kind: 'voice', target, filePath, fileName: 'voice.mp3',
        mimeType: 'audio/mpeg', durationMs: 2000, caption: '标题', transcript: '口播正文' } });
    const before = new AppStore(db);
    enqueue(before, 'native');
    enqueue(before, 'file');
    enqueue(before, 'text');
    before.outbox.claimReady(); // simulate a stop between claiming and delivering
    before.checkpointAndClose();

    const store = new AppStore(db);
    try {
      expect(store.outbox.resetSendingToPending()).toBe(1);
      const sendVoice = vi.fn(async () => {});
      const sendFile = vi.fn(async () => {});
      const sendText = vi.fn(async () => 'external-1').mockRejectedValueOnce({ status: 503 });
      const adapter: IMChannelAdapter = {
        id: 'telegram', label: 'Telegram', capabilities: {
          markdown: 'plain', maxTextLength: 3000, typing: false, threads: true, images: false, files: true,
          voice: true, cards: false, liveStream: false, liveProgress: false, requiresPairing: false,
        },
        start: async () => {}, stop: async () => {}, isConnected: () => true, sendVoice, sendFile, sendText,
      };
      const media = [Buffer.from('OggS')];
      const prepareVoice = vi.fn(async () => media);
      const worker = new OutboxWorker({ store: store.outbox, getAdapter: () => adapter, prepareVoice, retryDelaysMs: [0, 0, 0] });

      sendVoice.mockRejectedValueOnce(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }))
        .mockRejectedValueOnce({ status: 429 }).mockRejectedValueOnce({ status: 503 });
      for (let attempt = 0; attempt < 3; attempt++) {
        await worker.flushOnce();
        expect(store.outbox.list('pending').find((row) => row.id === 'native')?.attempts).toBe(attempt + 1);
        expect(sendText).not.toHaveBeenCalled();
        expect(sendFile).not.toHaveBeenCalled();
      }
      await worker.flushOnce();
      expect(sendVoice).toHaveBeenLastCalledWith({ ...target, idempotencyKey: 'native' },
        expect.objectContaining({ kind: 'voice', filePath, transcript: '口播正文' }), media);
      expect(sendFile).not.toHaveBeenCalled();

      sendVoice.mockRejectedValue(new Error('VOICE_MESSAGES_FORBIDDEN'));
      sendFile.mockRejectedValueOnce({ status: 503 });
      await worker.flushOnce();
      expect(sendFile).toHaveBeenCalledExactlyOnceWith({ ...target, idempotencyKey: 'file' }, filePath, 'voice.mp3');
      expect(sendText).not.toHaveBeenCalled();
      await worker.flushOnce(); // retry the already-selected MP3, not native audio
      expect(sendFile).toHaveBeenCalledTimes(2);
      expect(sendVoice).toHaveBeenCalledTimes(5);

      sendFile.mockRejectedValue(new Error('does not support file'));
      await worker.flushOnce();
      await worker.flushOnce();
      expect(sendVoice).toHaveBeenCalledTimes(6);
      expect(sendFile).toHaveBeenCalledTimes(3);
      expect(sendText).toHaveBeenCalledTimes(2);
      expect(sendText).toHaveBeenLastCalledWith({ ...target, idempotencyKey: 'text' }, '🎙️ 标题\n口播正文', undefined);
      expect(store.outbox.list('sent')).toHaveLength(3);
    } finally { store.checkpointAndClose(); }
  });

  it('classifies HTTP 429 & 5xx as transient and 4xx / missing context_token as permanent', () => {
    expect(isPermanentDeliveryError({ status: 429 })).toBe(false);
    expect(isPermanentDeliveryError({ status: 502 })).toBe(false);
    expect(isPermanentDeliveryError({ status: 400 })).toBe(true);
    expect(isPermanentDeliveryError(new Error('Missing WeChat context_token'))).toBe(true);
    expect(isPermanentDeliveryError(new Error('QQ proactive quota exhausted'))).toBe(true);
    expect(isPermanentDeliveryError(new Error('VOICE_MESSAGES_FORBIDDEN'))).toBe(true);
    expect(isPermanentDeliveryError({ response: { data: { code: 234006 } } })).toBe(true);
    expect(isPermanentDeliveryError(new Error('Telegram does not support voice'))).toBe(true);
  });
});
