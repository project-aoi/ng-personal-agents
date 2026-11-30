import fs from 'node:fs/promises';
import { MAX_OUTBOUND_FILE_BYTES } from './media.js';
import { StopVoiceDelivery } from './types.js';
import { TtsError } from '../tts/types.js';
import type { ChannelId, OutboxRecordDto } from '../../shared/protocol.js';
import type {
  IMChannelAdapter,
  OutboundTarget,
  OutboxPayload,
  OutboxStoreLike,
} from './types.js';

export const DEFAULT_OUTBOX_RETRY_DELAYS_MS = [
  1_000,
  5_000,
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
] as const;

export function buildOutboxTargetKey(target: OutboundTarget): string {
  return target.threadId
    ? `${target.channel}:${target.chatId}:${target.threadId}`
    : `${target.channel}:${target.chatId}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Classify whether an outbound delivery error is permanent (do not retry) vs transient.
 * HTTP 429 and 5xx are always transient; HTTP 4xx (except 408/429) and known fatal
 * channel/auth/file errors are permanent.
 */
export function isPermanentDeliveryError(err: unknown): boolean {
  const candidate = err as {
    permanent?: boolean;
    status?: number;
    error_code?: number;
    code?: number;
    response?: { status?: number; data?: { code?: number } };
  } | null;

  if (candidate?.permanent === true || candidate?.code === 234006 ||
      candidate?.response?.data?.code === 234006) return true;

  const msg = errorMessage(err);
  if (/VOICE_MESSAGES_FORBIDDEN|\b234006\b|does not support (file|image|voice)/i.test(msg)) return true;
  const status =
    candidate?.response?.status ?? candidate?.status ?? candidate?.error_code;
  if (typeof status === 'number') {
    if (status === 408 || status === 429 || status >= 500) return false;
    if (status >= 400 && status < 500) return true;
  }

  return /invalid (chat|user|channel|token|context_token)|missing.*context_token|not authorized|permission denied|forbidden|chat not found|bot was blocked|kicked|unsupported channel|file not found|enoent|proactive quota|session expired/i.test(
    msg,
  );
}

export interface OutboxWorkerOptions {
  store: OutboxStoreLike;
  getAdapter: (channel: ChannelId) => IMChannelAdapter | undefined;
  prepareVoice?: (channel: ChannelId, filePath: string) => Promise<readonly Buffer[]>;
  onCountsChanged?: (counts: { pending: number; failed: number }) => void;
  onDelivered?: (
    record: OutboxRecordDto & { payload: OutboxPayload },
    externalId?: string,
  ) => void;
  onPermanentFailure?: (
    record: OutboxRecordDto & { payload: OutboxPayload },
    error: string,
  ) => void;
  retryDelaysMs?: readonly number[];
  pollIntervalMs?: number;
  batchSize?: number;
  now?: () => number;
}

/**
 * Durable per-target FIFO outbox worker.
 *
 * - Resets crashed `'sending'` rows back to `'pending'` on start.
 * - Claims ready rows atomically via `store.claimReady()` (strict per-target FIFO,
 *   parallel across distinct `target_key`s, `'failed'` rows never block subsequent rows).
 * - Zero blocking sleep inside delivery handlers (streaming happens live outside outbox).
 */
export class OutboxWorker {
  private readonly store: OutboxStoreLike;
  private readonly getAdapter: (channel: ChannelId) => IMChannelAdapter | undefined;
  private readonly onCountsChanged?: (counts: {
    pending: number;
    failed: number;
  }) => void;
  private readonly prepareVoice?: OutboxWorkerOptions['prepareVoice'];
  private readonly onDelivered?: OutboxWorkerOptions['onDelivered'];
  private readonly onPermanentFailure?: OutboxWorkerOptions['onPermanentFailure'];
  private readonly retryDelaysMs: readonly number[];
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly nowFn: () => number;

  private running = false;
  private stopRequested = false;
  private wakePending = false;
  private wakeResolver: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;
  private inFlightFlush: Promise<number> | null = null;

  constructor(opts: OutboxWorkerOptions) {
    this.store = opts.store;
    this.getAdapter = opts.getAdapter;
    this.prepareVoice = opts.prepareVoice;
    this.onCountsChanged = opts.onCountsChanged;
    this.onDelivered = opts.onDelivered;
    this.onPermanentFailure = opts.onPermanentFailure;
    this.retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_OUTBOX_RETRY_DELAYS_MS;
    this.pollIntervalMs = opts.pollIntervalMs ?? 500;
    this.batchSize = opts.batchSize ?? 10;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;

    this.store.resetSendingToPending();
    this.emitCounts();

    this.loopPromise = this.runLoop().finally(() => {
      this.running = false;
      this.loopPromise = null;
    });
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.wake();
    if (this.loopPromise) {
      await this.loopPromise;
    }
  }

  wake(): void {
    this.wakePending = true;
    this.wakeResolver?.();
  }

  /**
   * Execute one immediate claim-and-deliver cycle (useful for tests & explicit flush).
   * Serializes against any already-running flush cycle so callers reliably wait for
   * in-flight deliveries before inspecting or claiming newly queued rows.
   */
  async flushOnce(): Promise<number> {
    while (this.inFlightFlush) {
      await this.inFlightFlush;
    }
    const run = (async () => {
      const records = this.store.claimReady(this.batchSize);
      if (records.length === 0) return 0;

      await Promise.all(records.map((record) => this.processRecord(record)));
      this.emitCounts();
      return records.length;
    })();
    this.inFlightFlush = run;
    try {
      return await run;
    } finally {
      if (this.inFlightFlush === run) {
        this.inFlightFlush = null;
      }
    }
  }

  private async runLoop(): Promise<void> {
    while (!this.stopRequested) {
      const processed = await this.flushOnce();
      if (processed === 0) {
        await this.waitForWake(this.pollIntervalMs);
      }
    }
  }

  private waitForWake(ms: number): Promise<void> {
    if (this.wakePending || this.stopRequested) {
      this.wakePending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakeResolver = null;
        resolve();
      }, ms);
      timer.unref?.();
      this.wakeResolver = () => {
        clearTimeout(timer);
        this.wakeResolver = null;
        this.wakePending = false;
        resolve();
      };
    });
  }

  private emitCounts(): void {
    this.onCountsChanged?.(this.store.counts());
  }

  private async deliver(
    record: OutboxRecordDto & { payload: OutboxPayload },
  ): Promise<string | undefined> {
    const adapter = this.getAdapter(record.channel);
    if (!adapter || !adapter.isConnected()) {
      throw new Error(`Channel ${record.channel} is not connected`);
    }

    const { payload } = record;
    const target: OutboundTarget = {
      ...payload.target,
      idempotencyKey: payload.target.idempotencyKey ?? record.id,
    };

    if (payload.kind === 'voice') {
      const { filePath, fileName } = payload;
      const useNative = !payload.skipNative && adapter.capabilities.voice && adapter.sendVoice && this.prepareVoice;
      const useFile = adapter.capabilities.files && adapter.sendFile;
      if ((useNative || useFile) && await this.canReadVoiceSource(filePath)) {
        if (useNative) {
          // Preparation is local; a failed encoder can still send the original master.
          let media: readonly Buffer[] | undefined;
          try {
            media = await this.prepareVoice!(adapter.id, filePath);
          } catch (error) {
            if (error instanceof TtsError && error.code === 'cancelled') throw error;
          }
          if (media) {
            try {
              await adapter.sendVoice!(target, payload, media);
              return undefined;
            } catch (error) {
              if (error instanceof StopVoiceDelivery || !isPermanentDeliveryError(error)) throw error;
            }
          }
          record.payload = { ...payload, skipNative: true };
        }
        if (useFile) {
          try {
            await adapter.sendFile!(target, filePath, fileName);
            return undefined;
          } catch (error) {
            if (!isPermanentDeliveryError(error)) throw error;
          }
        }
      }
      const summary = [payload.caption?.trim(), payload.transcript?.trim()]
        .filter((part, index, parts) => part && parts.indexOf(part) === index).join('\n');
      const text = `🎙️ ${summary || '语音消息（音频无法发送）'}`.slice(0, adapter.capabilities.maxTextLength);
      // If text has a transient error, resume here instead of retrying failed uploads.
      const textTarget = adapter.id === 'qq' ? { ...target, passiveOnly: true } : target;
      record.payload = { target: textTarget, kind: 'text', text };
      return adapter.sendText(textTarget, text);
    }

    if (payload.kind === 'text') {
      return adapter.sendText(target, payload.text ?? '', payload.card);
    }

    if (payload.kind === 'image') {
      if (!payload.filePath) {
        const err = new Error('File not found: missing image filePath') as Error & {
          permanent: boolean;
        };
        err.permanent = true;
        throw err;
      }
      if (!adapter.sendImage) {
        if (payload.caption) {
          return adapter.sendText(target, `📷 ${payload.caption}`);
        }
        const err = new Error(
          `Channel ${record.channel} does not support image sending`,
        ) as Error & { permanent: boolean };
        err.permanent = true;
        throw err;
      }
      const data = await fs.readFile(payload.filePath);
      await adapter.sendImage(
        target,
        data,
        payload.mimeType ?? 'image/png',
        payload.caption,
        payload.fileName,
      );
      return undefined;
    }

    if (payload.kind === 'file') {
      if (!payload.filePath || !payload.fileName) {
        const err = new Error('File not found: missing filePath or fileName') as Error & {
          permanent: boolean;
        };
        err.permanent = true;
        throw err;
      }
      if (!adapter.sendFile) {
        const err = new Error(
          `Channel ${record.channel} does not support file sending`,
        ) as Error & { permanent: boolean };
        err.permanent = true;
        throw err;
      }
      await fs.access(payload.filePath);
      await adapter.sendFile(target, payload.filePath, payload.fileName);
      return undefined;
    }

    const err = new Error(
      `Unsupported channel outbox payload kind: ${String((payload as { kind?: unknown }).kind)}`,
    ) as Error & { permanent: boolean };
    err.permanent = true;
    throw err;
  }

  private async canReadVoiceSource(filePath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(filePath);
      return stat.isFile() && stat.size <= MAX_OUTBOUND_FILE_BYTES && (await fs.realpath(filePath)) === filePath;
    } catch (error) {
      if (!isPermanentDeliveryError(error)) throw error;
      return false;
    }
  }

  private async processRecord(
    record: OutboxRecordDto & { payload: OutboxPayload },
  ): Promise<void> {
    const originalPayload = record.payload;
    try {
      const externalId = await this.deliver(record);
      this.store.markSent(record.id, externalId);
      this.onDelivered?.(record, externalId);
    } catch (err) {
      const msg = errorMessage(err);
      const nextAttempts = record.attempts + 1;
      const permanent =
        isPermanentDeliveryError(err) || nextAttempts > this.retryDelaysMs.length;

      if (permanent) {
        this.store.markFailed(record.id, msg);
        this.onPermanentFailure?.(record, msg);
        return;
      }

      const delayIdx = Math.min(nextAttempts - 1, this.retryDelaysMs.length - 1);
      const delayMs = this.retryDelaysMs[delayIdx] ?? 1_000;
      this.store.markRetry(record.id, this.nowFn() + delayMs, msg,
        record.payload !== originalPayload ? record.payload : undefined);
    }
  }
}
