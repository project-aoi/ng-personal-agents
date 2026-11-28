import crypto from 'node:crypto';
import type { LiveEvent, SequencedLiveEvent } from '../../shared/protocol.js';

export type EventListener = (event: SequencedLiveEvent) => void;

interface PendingDelta {
  sessionId: string;
  turnId: string;
  textDelta: string;
  thinkingDelta: string;
  timer: ReturnType<typeof setTimeout>;
}

export interface EventBusOptions {
  maxBufferSize?: number;
  coalesceMs?: number;
}

export class EventBus {
  public readonly serverEpoch: string = crypto.randomUUID();
  private seq = 0;
  private readonly maxBufferSize: number;
  private readonly coalesceMs: number;
  private readonly buffer: SequencedLiveEvent[] = [];
  private readonly listeners = new Set<EventListener>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly pendingDeltas = new Map<string, PendingDelta>();

  constructor(opts: EventBusOptions = {}) {
    this.maxBufferSize = Math.max(1, opts.maxBufferSize ?? 2000);
    this.coalesceMs = Math.max(0, opts.coalesceMs ?? 35);
  }

  getLatestSeq(): number {
    return this.seq;
  }

  /**
   * Publish a live event immediately. If the event belongs to a session with buffered
   * `turn_delta` chunks, those deltas are flushed first to guarantee strict causal order.
   */
  publish(event: LiveEvent): SequencedLiveEvent {
    const sessionId = extractSessionId(event);
    if (sessionId && event.type !== 'turn_delta') {
      this.flushSessionDeltas(sessionId);
    }
    return this.emitNow(event);
  }

  /**
   * Coalesce high-frequency text/thinking deltas per session over ~35ms before publishing
   * a combined `turn_delta` event.
   */
  publishDelta(
    sessionId: string,
    turnId: string,
    delta: { textDelta?: string; thinkingDelta?: string },
  ): void {
    const textPart = delta.textDelta ?? '';
    const thinkingPart = delta.thinkingDelta ?? '';
    if (!textPart && !thinkingPart) return;

    if (this.coalesceMs === 0) {
      this.emitNow({
        type: 'turn_delta',
        sessionId,
        turnId,
        ...(textPart ? { textDelta: textPart } : {}),
        ...(thinkingPart ? { thinkingDelta: thinkingPart } : {}),
      });
      return;
    }

    const existing = this.pendingDeltas.get(sessionId);
    if (existing && existing.turnId !== turnId) {
      this.flushSessionDeltas(sessionId);
    }

    const current = this.pendingDeltas.get(sessionId);
    if (current) {
      current.textDelta += textPart;
      current.thinkingDelta += thinkingPart;
      return;
    }

    const timer = setTimeout(() => {
      this.flushSessionDeltas(sessionId);
    }, this.coalesceMs);
    timer.unref?.();

    this.pendingDeltas.set(sessionId, {
      sessionId,
      turnId,
      textDelta: textPart,
      thinkingDelta: thinkingPart,
      timer,
    });
  }

  flushSessionDeltas(sessionId: string): void {
    const pending = this.pendingDeltas.get(sessionId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingDeltas.delete(sessionId);
    if (!pending.textDelta && !pending.thinkingDelta) return;

    this.emitNow({
      type: 'turn_delta',
      sessionId: pending.sessionId,
      turnId: pending.turnId,
      ...(pending.textDelta ? { textDelta: pending.textDelta } : {}),
      ...(pending.thinkingDelta ? { thinkingDelta: pending.thinkingDelta } : {}),
    });
  }

  flushAllDeltas(): void {
    for (const sessionId of [...this.pendingDeltas.keys()]) {
      this.flushSessionDeltas(sessionId);
    }
  }

  private emitNow(event: LiveEvent): SequencedLiveEvent {
    this.seq += 1;
    const sequenced: SequencedLiveEvent = {
      seq: this.seq,
      timestamp: Date.now(),
      event,
    };

    this.buffer.push(sequenced);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }

    for (const listener of [...this.listeners]) {
      try {
        listener(sequenced);
      } catch {
        // Isolate subscriber errors so one broken stream never breaks others.
      }
    }

    return sequenced;
  }

  /**
   * Compute buffered events after `lastSeq` for SSE `Last-Event-ID` / `?since=` catch-up.
   * Returns `resyncRequired: true` if the client fell behind the ring buffer or came from
   * a future sequence number (e.g. previous daemon epoch).
   */
  getReplaySince(lastSeq: number): {
    events: SequencedLiveEvent[];
    resyncRequired: boolean;
  } {
    if (!Number.isFinite(lastSeq) || lastSeq < 0) {
      return { events: [], resyncRequired: true };
    }
    if (lastSeq === this.seq) {
      return { events: [], resyncRequired: false };
    }
    if (lastSeq > this.seq) {
      return { events: [], resyncRequired: true };
    }
    if (this.buffer.length === 0) {
      return { events: [], resyncRequired: lastSeq < this.seq };
    }
    const oldest = this.buffer[0]!;
    if (lastSeq < oldest.seq - 1) {
      return { events: [], resyncRequired: true };
    }
    return {
      events: this.buffer.filter((item) => item.seq > lastSeq),
      resyncRequired: false,
    };
  }

  subscribe(listener: EventListener, onClose?: () => void): () => void {
    this.listeners.add(listener);
    if (onClose) this.closeHandlers.add(onClose);
    return () => {
      this.listeners.delete(listener);
      if (onClose) this.closeHandlers.delete(onClose);
    };
  }

  /**
   * Immediately terminate all active SSE streams and cancel pending coalescer timers.
   * Crucial so `http.Server.close()` does not hang on open EventSource connections.
   */
  closeAll(): void {
    for (const pending of this.pendingDeltas.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingDeltas.clear();

    const handlers = [...this.closeHandlers];
    this.closeHandlers.clear();
    this.listeners.clear();
    for (const close of handlers) {
      try {
        close();
      } catch {
        // ignore close failures during shutdown
      }
    }
  }
}

function extractSessionId(event: LiveEvent): string | null {
  switch (event.type) {
    case 'session_upsert':
      return event.session.id;
    case 'session_deleted':
    case 'message_created':
    case 'message_updated':
    case 'message_voice_state':
    case 'turn_started':
    case 'turn_delta':
    case 'turn_tool':
    case 'turn_status':
    case 'turn_completed':
      return event.sessionId;
    default:
      return null;
  }
}
