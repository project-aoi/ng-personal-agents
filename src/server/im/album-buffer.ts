import type { InboundEvent } from './types.js';

/**
 * Merge several inbound messages that the sender posted as one unit (e.g. a Telegram album)
 * into a single event. `parts` must already be in display order. The originals are kept in
 * `mergedFrom` so the gateway can deduplicate each underlying platform message.
 */
export function mergeInboundEvents(parts: InboundEvent[]): InboundEvent {
  const first = parts[0];
  if (!first) throw new Error('mergeInboundEvents requires at least one event');
  if (parts.length === 1) return first;

  const media = parts.flatMap((p) => p.media ?? []);
  const mentions = mergeMentions(parts.map((p) => p.mentions));
  return {
    ...first,
    text: parts
      .map((p) => p.text?.trim() ?? '')
      .filter(Boolean)
      .join('\n'),
    mentions,
    thread: parts.find((p) => p.thread)?.thread,
    media: media.length > 0 ? media : undefined,
    hasInboundVoice: parts.some((part) => part.hasInboundVoice) || undefined,
    mergedFrom: parts,
  };
}

function mergeMentions(
  lists: Array<InboundEvent['mentions']>,
): InboundEvent['mentions'] {
  const seen = new Set<string>();
  const out: NonNullable<InboundEvent['mentions']> = [];
  for (const mention of lists.flatMap((l) => l ?? [])) {
    const key = `${mention.id ?? ''}|${mention.name ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mention);
  }
  return out.length > 0 ? out : undefined;
}

export interface AlbumBufferOptions {
  emit: (event: InboundEvent) => Promise<void>;
  onError: (err: unknown) => void;
  /** Flush once no new item has arrived for this long. */
  quietMs: number;
  /** Flush at the latest this long after the first item. */
  maxWaitMs: number;
  /** Flush immediately at this many items. */
  maxItems: number;
  /** How long a flushed album keeps lending its @mention to late items. */
  lateItemTtlMs?: number;
}

interface PendingAlbum {
  scope: string;
  items: Array<{ order: number; event: InboundEvent }>;
  deadline: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Collects album items that a platform delivers as separate messages and emits them as one event.
 *
 * `add()` never waits: sequential pollers (grammY) must be free to deliver the next album item,
 * so flushes run detached and report failures through `onError`. Emissions are serialized per
 * `scope` (chat + sender), and `settle(scope)` lets a follow-up message keep its place in line.
 */
export class AlbumBuffer {
  private readonly pending = new Map<string, PendingAlbum>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly recentMentions = new Map<
    string,
    { mentions: InboundEvent['mentions']; expiresAt: number }
  >();

  constructor(private readonly opts: AlbumBufferOptions) {}

  add(scope: string, albumId: string, order: number, event: InboundEvent): void {
    const key = `${scope}|${albumId}`;
    const now = Date.now();
    let album = this.pending.get(key);
    if (!album) {
      album = { scope, items: [], deadline: now + this.opts.maxWaitMs, timer: null };
      this.pending.set(key, album);
    }
    if (album.items.some((i) => i.event.externalMessageId === event.externalMessageId)) return;
    album.items.push({ order, event });

    if (album.items.length >= this.opts.maxItems) {
      // Flush the whole scope so an older, still-pending album is not overtaken.
      this.flushScope(scope);
      return;
    }
    if (album.timer) clearTimeout(album.timer);
    const delay = Math.max(0, Math.min(this.opts.quietMs, album.deadline - now));
    album.timer = setTimeout(() => this.flush(key), delay);
    album.timer.unref?.();
  }

  /** Flush this scope's pending albums and wait until they have been handed over. */
  async settle(scope: string): Promise<void> {
    this.flushScope(scope);
    await this.inFlight.get(scope);
  }

  async settleAll(): Promise<void> {
    for (const key of [...this.pending.keys()]) this.flush(key);
    await Promise.all(this.inFlight.values());
  }

  private flushScope(scope: string): void {
    for (const [key, album] of [...this.pending]) {
      if (album.scope === scope) this.flush(key);
    }
  }

  private flush(key: string): void {
    const album = this.pending.get(key);
    if (!album) return;
    this.pending.delete(key);
    if (album.timer) clearTimeout(album.timer);

    const parts = album.items.sort((a, b) => a.order - b.order).map((i) => i.event);
    const merged = this.inheritMentions(key, mergeInboundEvents(parts));

    const { scope } = album;
    const run = (this.inFlight.get(scope) ?? Promise.resolve())
      .then(() => this.opts.emit(merged))
      .catch((err: unknown) => this.opts.onError(err))
      .finally(() => {
        if (this.inFlight.get(scope) === run) this.inFlight.delete(scope);
      });
    this.inFlight.set(scope, run);
  }

  /**
   * Only the captioned item of an album carries the @mention. If an item arrives after its album
   * was flushed, let it inherit that mention instead of being dropped by the group mention gate.
   */
  private inheritMentions(key: string, event: InboundEvent): InboundEvent {
    const now = Date.now();
    for (const [k, entry] of this.recentMentions) {
      if (entry.expiresAt <= now) this.recentMentions.delete(k);
    }
    const mentions = mergeMentions([event.mentions, this.recentMentions.get(key)?.mentions]);
    if (!mentions) return event;
    this.recentMentions.set(key, {
      mentions,
      expiresAt: now + (this.opts.lateItemTtlMs ?? 60_000),
    });
    return { ...event, mentions };
  }
}
