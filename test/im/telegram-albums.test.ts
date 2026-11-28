import { describe, expect, it, vi } from 'vitest';
import { AlbumBuffer, mergeInboundEvents } from '../../src/server/im/album-buffer.js';
import {
  TelegramAdapter,
  type TelegramBotLike,
} from '../../src/server/im/adapters/telegram.js';
import type { InboundEvent } from '../../src/server/im/types.js';

const QUIET_MS = 40;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Handler = (ctx: Record<string, unknown>) => Promise<void>;

async function startAdapter(
  onEvent: (ev: InboundEvent) => Promise<void>,
  opts: { maxWaitMs?: number } = {},
) {
  const handlers = new Map<string, Handler>();
  const bot: TelegramBotLike = {
    api: {
      getMe: vi.fn(async () => ({ id: 99, username: 'mybot' })),
      getFile: vi.fn(async (id: string) => ({ file_path: `photos/${id}.jpg` })),
      sendMessage: vi.fn(async () => ({ message_id: 1 })),
      editMessageText: vi.fn(async () => ({})),
      sendPhoto: vi.fn(async () => ({})),
      sendAnimation: vi.fn(async () => ({})),
      sendDocument: vi.fn(async () => ({})),
      sendVoice: vi.fn(async () => ({})),
      sendChatAction: vi.fn(async () => ({})),
    },
    on(filter, handler) {
      handlers.set(filter, handler as Handler);
    },
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  const adapter = new TelegramAdapter(
    { botToken: '123:ABC' },
    {
      createBot: () => bot,
      downloadFile: async (url) => Buffer.from(url),
      albumQuietMs: QUIET_MS,
      albumMaxWaitMs: opts.maxWaitMs,
    },
  );
  await adapter.start(onEvent);

  const DM = { id: 777, type: 'private', first_name: 'Bob' };
  const photo = (
    messageId: number,
    albumId: string | undefined,
    extra: { caption?: string; chat?: Record<string, unknown>; from?: number } = {},
  ) =>
    handlers.get('message:photo')!({
      chat: extra.chat ?? DM,
      from: { id: extra.from ?? 777, first_name: 'Bob' },
      message: {
        message_id: messageId,
        date: 1_700_000_000,
        ...(albumId ? { media_group_id: albumId } : {}),
        // Real `file_id`s of one bot share their tail; only `file_unique_id` differs.
        photo: [{ file_id: `file${messageId}-N5AAM9BA`, file_unique_id: `uniq${messageId}` }],
        ...(extra.caption
          ? {
              caption: extra.caption,
              caption_entities: extra.caption.startsWith('@mybot')
                ? [{ type: 'mention', offset: 0, length: 6 }]
                : [],
            }
          : {}),
      },
    });
  const text = (messageId: number, body: string, from = 777) =>
    handlers.get('message:text')!({
      chat: DM,
      from: { id: from, first_name: 'Bob' },
      message: { message_id: messageId, date: 1_700_000_001, text: body },
    });
  return { adapter, photo, text };
}

const ids = (ev: InboundEvent) =>
  (ev.mergedFrom ?? [ev]).map((p) => Number(p.externalMessageId?.split(':')[0]));

describe('Telegram albums (media_group_id)', () => {
  it('delivers a DM album as one event with every photo, its caption, and distinct file names', async () => {
    const events: InboundEvent[] = [];
    const { adapter, photo } = await startAdapter(async (ev) => {
      events.push(ev);
    });
    // Handlers must return without waiting for the flush; delivery order is not guaranteed.
    await photo(12, 'A');
    await photo(10, 'A', { caption: 'compare these' });
    await photo(11, 'A');
    await photo(11, 'A'); // redelivered inside the window
    expect(events).toHaveLength(0);
    await sleep(QUIET_MS * 3);

    expect(events).toHaveLength(1);
    const ev = events[0]!;
    expect(ids(ev)).toEqual([10, 11, 12]);
    expect(ev.externalMessageId).toBe('10:777');
    expect(ev.text).toBe('compare these');
    expect(ev.media?.map((m) => m.fileName)).toEqual([
      'telegram_photo_uniq10.jpg',
      'telegram_photo_uniq11.jpg',
      'telegram_photo_uniq12.jpg',
    ]);
    await adapter.stop();
  });

  it('keeps single photos immediate and unmerged', async () => {
    const events: InboundEvent[] = [];
    const { adapter, photo } = await startAdapter(async (ev) => {
      events.push(ev);
    });
    await photo(10, undefined, { caption: 'just one' });
    expect(events).toHaveLength(1);
    expect(events[0]!.mergedFrom).toBeUndefined();
    await adapter.stop();
  });

  it('carries the @mention for the whole group album, including an item arriving after the flush', async () => {
    const events: InboundEvent[] = [];
    const { adapter, photo } = await startAdapter(async (ev) => {
      events.push(ev);
    });
    const chat = { id: -500, type: 'supergroup', title: 'Eng' };
    await photo(20, 'G', { chat, caption: '@mybot look' });
    await photo(21, 'G', { chat });
    await sleep(QUIET_MS * 3);
    await photo(22, 'G', { chat }); // late
    await photo(30, 'OTHER', { chat }); // unrelated album without a mention
    await sleep(QUIET_MS * 3);

    expect(events.map(ids)).toEqual([[20, 21], [22], [30]]);
    expect(events.map((e) => Boolean(e.mentions?.some((m) => m.isBot)))).toEqual([
      true,
      true,
      false,
    ]);
    await adapter.stop();
  });

  it('does not mix interleaved albums from different chats, senders, or album IDs', async () => {
    const events: InboundEvent[] = [];
    const { adapter, photo } = await startAdapter(async (ev) => {
      events.push(ev);
    });
    const group = { id: -500, type: 'supergroup', title: 'Eng' };
    await photo(1, 'A');
    await photo(50, 'A', { chat: group });
    await photo(51, 'A', { chat: group, from: 888 });
    await photo(2, 'A');
    await photo(3, 'B');
    await photo(4, 'B');
    await sleep(QUIET_MS * 3);
    expect(events.map(ids).sort((a, b) => a[0]! - b[0]!)).toEqual([[1, 2], [3, 4], [50], [51]]);
    await adapter.stop();
  });

  it('keeps a following text behind the album, even while the album is still being handled', async () => {
    const log: string[] = [];
    const { adapter, photo, text } = await startAdapter(async (ev) => {
      if (ev.mergedFrom) await sleep(30);
      log.push(ev.mergedFrom ? `album:${ids(ev).join(',')}` : ev.text ?? '');
    });
    await photo(1, 'A');
    await photo(2, 'A');
    await text(3, 'what do you think?');
    expect(log).toEqual(['album:1,2', 'what do you think?']);
    await adapter.stop();
  });

  it('flushes at 10 items without waiting, and after the cap when items keep trickling in', async () => {
    const events: InboundEvent[] = [];
    const { adapter, photo } = await startAdapter(
      async (ev) => {
        events.push(ev);
      },
      { maxWaitMs: QUIET_MS * 2 },
    );
    for (let i = 1; i <= 10; i++) await photo(i, 'FULL');
    await sleep(1);
    expect(events.map((e) => e.media?.length)).toEqual([10]);

    for (let i = 20; i < 25; i++) {
      await photo(i, 'SLOW');
      await sleep(QUIET_MS * 0.6);
    }
    expect(events.length).toBeGreaterThanOrEqual(2);
    await sleep(QUIET_MS * 3);
    expect(events.slice(1).flatMap(ids)).toEqual([20, 21, 22, 23, 24]);
    await adapter.stop();
  });

  it('flushes a buffered album on stop() while downloads still work', async () => {
    const sizes: number[] = [];
    const { adapter, photo } = await startAdapter(async (ev) => {
      for (const m of ev.media ?? []) sizes.push((await m.download(1_000_000))?.length ?? 0);
    });
    await photo(1, 'A');
    await photo(2, 'A');
    await adapter.stop();
    expect(sizes).toHaveLength(2);
    expect(sizes.every((n) => n > 0)).toBe(true);
  });

  it('reports a failed dispatch instead of leaving an unhandled rejection, and keeps working', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: InboundEvent[] = [];
    let fail = true;
    const { adapter, photo } = await startAdapter(async (ev) => {
      if (fail) throw new Error('boom');
      events.push(ev);
    });
    await photo(1, 'A');
    await sleep(QUIET_MS * 3);
    expect(errorLog).toHaveBeenCalledWith('[telegram] Failed to dispatch album:', 'boom');
    fail = false;
    await photo(2, 'B');
    await photo(3, 'B');
    await sleep(QUIET_MS * 3);
    expect(events.map(ids)).toEqual([[2, 3]]);
    errorLog.mockRestore();
    await adapter.stop();
  });
});

describe('album-buffer.ts', () => {
  const ev = (id: string, extra: Partial<InboundEvent> = {}): InboundEvent => ({
    kind: 'message',
    channel: 'telegram',
    chatId: '1',
    chatType: 'dm',
    externalMessageId: id,
    timestampMs: 1,
    ...extra,
  });

  it('joins several captions and leaves a lone event untouched', () => {
    const only = ev('1', { text: 'x' });
    expect(mergeInboundEvents([only])).toBe(only);
    expect(mergeInboundEvents([ev('1', { text: 'a' }), ev('2'), ev('3', { text: 'b' })]).text).toBe(
      'a\nb',
    );
  });

  it('does not let a full album overtake an older one from the same sender', async () => {
    const order: Array<string | undefined> = [];
    const buffer = new AlbumBuffer({
      emit: async (e) => {
        order.push(e.externalMessageId);
      },
      onError: () => {},
      quietMs: 10_000,
      maxWaitMs: 10_000,
      maxItems: 2,
    });
    buffer.add('s', 'OLD', 1, ev('old'));
    buffer.add('s', 'NEW', 2, ev('new-1'));
    buffer.add('s', 'NEW', 3, ev('new-2'));
    await buffer.settleAll();
    expect(order).toEqual(['old', 'new-1']);
  });
});
