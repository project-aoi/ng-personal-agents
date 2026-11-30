import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { AppStore } from '../../src/server/db/store.js';
import { buildOutboxTargetKey, OutboxWorker } from '../../src/server/im/outbox.js';
import type { InboundEvent, VoiceOutboxPayload } from '../../src/server/im/types.js';
import {
  closeUnclosedCodeFences,
  markdownToTelegramHtml,
  splitTelegramChunks,
  TelegramAdapter,
  TelegramStreamHandle,
  type TelegramApiLike,
  type TelegramBotLike,
} from '../../src/server/im/adapters/telegram.js';
import {
  QQAdapter,
  type QQWebSocketLike,
} from '../../src/server/im/adapters/qq.js';
import {
  decryptAesEcb,
  downloadAndDecryptMedia,
  encryptAesEcb,
  parseAesKey,
} from '../../src/server/im/adapters/wechat-crypto.js';
import {
  startWeChatQrLoginFlow,
  WeChatAdapter,
  WECHAT_ERRCODE_SESSION_EXPIRED,
  type WeChatPersistedState,
} from '../../src/server/im/adapters/wechat.js';

describe('telegram.ts — HTML conversion, chunking, throttled edit streaming & adapter', () => {
  it('closes unclosed code fences mid-stream and converts Markdown to safe Telegram HTML', () => {
    const partial = 'Checking:\n```ts\nconst x = 1 < 2;';
    expect(closeUnclosedCodeFences(partial)).toBe('Checking:\n```ts\nconst x = 1 < 2;\n```');
    const html = markdownToTelegramHtml(partial, { streaming: true });
    expect(html).toContain('<pre><code>const x = 1 &lt; 2;</code></pre>');

    const full = markdownToTelegramHtml('# Title\n**bold** *ital* ~~strike~~ `a<b` [site](https://a.com)');
    expect(full).toContain('<b>Title</b>');
    expect(full).toContain('<b>bold</b>');
    expect(full).toContain('<i>ital</i>');
    expect(full).toContain('<s>strike</s>');
    expect(full).toContain('<code>a&lt;b</code>');
    expect(full).toContain('<a href="https://a.com">site</a>');
  });

  it('splits >3800-char Markdown while balancing code fences across chunks', () => {
    const body = '```ts\n' + 'const line = 1;\n'.repeat(300) + '```';
    const chunks = splitTelegramChunks(body, 3800);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(3800);
      const fences = chunk.match(/^```/gm) ?? [];
      expect(fences.length % 2).toBe(0);
    }
  });

  it('handles editMessageText throttling, 400 not modified, entity fallback, 429 retry_after, and >3500-char multi-message split', async () => {
    const sent: Array<{ text: string; opts?: Record<string, unknown> }> = [];
    const edits: Array<{ messageId: number; text: string; opts?: Record<string, unknown> }> = [];
    let msgId = 100;

    const api: TelegramApiLike = {
      getMe: vi.fn(async () => ({ id: 1, username: 'testbot' })),
      getFile: vi.fn(async () => ({ file_path: 'a.jpg' })),
      sendMessage: vi.fn(async (_chatId, text, other) => {
        msgId += 1;
        sent.push({ text, opts: other });
        return { message_id: msgId };
      }),
      editMessageText: vi.fn(async (_chatId, messageId, text, other) => {
        edits.push({ messageId, text, opts: other });
        return {};
      }),
      sendPhoto: vi.fn(async () => ({})),
      sendAnimation: vi.fn(async () => ({})),
      sendDocument: vi.fn(async () => ({})),
      sendVoice: vi.fn(async () => ({})),
      sendChatAction: vi.fn(async () => ({})),
    };

    const handle = new TelegramStreamHandle({
      api,
      chatIdNum: 42,
      replyToMsgId: 6,
      threadId: 4,
      throttleMs: 10,
    });

    handle.pushText('Step 1');
    await new Promise((r) => setTimeout(r, 25));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toMatchObject({
      reply_parameters: { message_id: 6, allow_sending_without_reply: true }, message_thread_id: 4,
    });

    // Simulate 429 retry_after followed by entity parse error on finish
    vi.mocked(api.editMessageText)
      .mockRejectedValueOnce(
        Object.assign(new Error('Too Many Requests'), {
          error_code: 429,
          parameters: { retry_after: 0.01 },
        }),
      )
      .mockRejectedValueOnce(new Error("400 Bad Request: can't parse entities"));

    handle.pushText('Step 1 + Step 2');
    await new Promise((r) => setTimeout(r, 25));

    const longFinal = 'A'.repeat(2500) + '\n\n' + 'B'.repeat(2500);
    const finishRes = await handle.finish(longFinal);
    expect(finishRes).toEqual({ delivered: true, externalMessageId: '101' });
    // Chunk 0 edited msg 101 (with plain fallback), Chunk 1 sent as msg 102!
    expect(sent.length).toBe(2);
    expect(edits.some((e) => e.messageId === 101)).toBe(true);
  });

  it('tracks independent per-chat typing timers, enforces 20MB getFile check, and emits group_added without auto-auth', async () => {
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void>>();
    const chatActions: Array<number | string> = [];
    const events: InboundEvent[] = [];

    const mockBot: TelegramBotLike = {
      api: {
        getMe: vi.fn(async () => ({ id: 99, username: 'mybot' })),
        getFile: vi.fn(async () => ({ file_path: 'photos/p1.jpg' })),
        sendMessage: vi.fn(async () => ({ message_id: 1 })),
        editMessageText: vi.fn(async () => ({})),
        sendPhoto: vi.fn(async () => ({})),
        sendAnimation: vi.fn(async () => ({})),
        sendDocument: vi.fn(async () => ({})),
        sendVoice: vi.fn(async () => ({})),
        sendChatAction: vi.fn(async (chatId) => {
          chatActions.push(chatId);
          return {};
        }),
      },
      on(filter, handler) {
        handlers.set(filter, handler as (ctx: Record<string, unknown>) => Promise<void>);
      },
      start: vi.fn(async (opts?: Record<string, unknown>) => {
        const onStart = opts?.onStart as (() => void) | undefined;
        onStart?.();
      }),
      stop: vi.fn(async () => {}),
    };

    const adapter = new TelegramAdapter(
      { botToken: '123:ABC' },
      {
        createBot: () => mockBot,
        downloadFile: async () => Buffer.from('img-bytes'),
      },
    );

    await adapter.start(async (ev) => {
      events.push(ev);
    });

    await adapter.sendVoice({ channel: 'telegram', chatId: '-42', replyToMessageId: '22', threadId: '8' },
      { kind: 'voice', target: { channel: 'telegram', chatId: '-42' }, filePath: '/test/voice.mp3',
        fileName: 'voice.mp3', mimeType: 'audio/mpeg', durationMs: 2800, caption: '小结' },
      [Buffer.from('OggS test fixture')]);
    expect(mockBot.api.sendVoice).toHaveBeenCalledExactlyOnceWith(-42, expect.objectContaining({ filename: 'voice.ogg' }),
      { reply_parameters: { message_id: 22, allow_sending_without_reply: true }, message_thread_id: 8, duration: 3, caption: '小结' });

    // Oversized >20MB document should NOT enqueue a downloader, just include a note
    await handlers.get('message:document')!({
      chat: { id: 777, type: 'private', first_name: 'Bob' },
      from: { id: 777, first_name: 'Bob' },
      message: {
        message_id: 10,
        date: 1_700_000_000,
        document: { file_id: 'f1', file_name: 'huge.zip', file_size: 25 * 1024 * 1024 },
      },
    });
    expect(events[0]?.text).toContain('20MB');
    expect(events[0]?.media).toBeUndefined();

    // Group @mybot mention detected
    await handlers.get('message:text')!({
      chat: { id: -500, type: 'supergroup', title: 'Eng' },
      from: { id: 777, first_name: 'Bob' },
      message: {
        message_id: 11,
        date: 1_700_000_001,
        text: '@mybot hi there',
        entities: [{ type: 'mention', offset: 0, length: 6 }],
      },
    });
    expect(events[1]?.mentions?.[0]?.isBot).toBe(true);

    // my_chat_member emits group_added
    await handlers.get('my_chat_member')!({
      myChatMember: {
        chat: { id: -501, type: 'group', title: 'NewGroup' },
        old_chat_member: { status: 'left' },
        new_chat_member: { status: 'member' },
      },
    });
    expect(events[2]?.kind).toBe('group_added');

    // Per-chat typing timers stay isolated
    await adapter.setTyping('100', true);
    await adapter.setTyping('200', true);
    expect(chatActions).toEqual([100, 200]);
    await adapter.setTyping('100', false);
    await adapter.stop();
  });
});

describe('qq.ts — OAuth singleflight, WS Gateway v2 opcodes & passive/proactive fallback', () => {
  class FakeQQWs extends EventEmitter implements QQWebSocketLike {
    readyState: number = WebSocket.OPEN;
    sent: Array<Record<string, unknown>> = [];
    send(data: string): void {
      this.sent.push(JSON.parse(data) as Record<string, unknown>);
    }
    close(code = 1000, reason = ''): void {
      this.readyState = WebSocket.CLOSED;
      this.emit('close', code, Buffer.from(reason));
    }
  }

  it('singleflights OAuth refresh, handles Gateway opcodes + multi-attachment inbound, and falls back from expired passive msg_id to proactive', async () => {
    let now = 5_000_000;
    let tokenFetches = 0;
    const apiBodies: Array<Record<string, unknown>> = [];
    let failPassiveOnce = true;

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('getAppAccessToken')) {
        tokenFetches += 1;
        return new Response(
          JSON.stringify({ access_token: 'tok-1', expires_in: 7200 }),
          { status: 200 },
        );
      }
      if (url.includes('/gateway/bot')) {
        return new Response(JSON.stringify({ url: 'wss://qq.test/ws' }), { status: 200 });
      }
      if (url.includes('/v2/users/') || url.includes('/v2/groups/')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        apiBodies.push(body);
        if (body.msg_id === 'expired-on-server' && failPassiveOnce) {
          failPassiveOnce = false;
          return new Response(
            JSON.stringify({ code: 40034005, message: 'msg_id expired' }),
            { status: 400 },
          );
        }
        return new Response(JSON.stringify({ id: 'qq-out-1' }), { status: 200 });
      }
      if (url.includes('cdn.qq.test')) {
        return new Response(Buffer.from('att-bytes'), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    let wsInstance: FakeQQWs | null = null;
    const events: InboundEvent[] = [];

    const adapter = new QQAdapter(
      { appId: 'qq_app', appSecret: 'qq_sec' },
      {
        fetchImpl: mockFetch,
        now: () => now,
        wsFactory: () => {
          wsInstance = new FakeQQWs();
          queueMicrotask(() => {
            wsInstance!.emit(
              'message',
              JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
            );
            queueMicrotask(() => {
              wsInstance!.emit(
                'message',
                JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sid-1' } }),
              );
            });
          });
          return wsInstance;
        },
      },
    );

    // Concurrent token calls must singleflight into 1 request
    const [t1, t2] = await Promise.all([
      adapter.getAccessToken(),
      adapter.getAccessToken(),
    ]);
    expect(t1).toBe('tok-1');
    expect(t2).toBe('tok-1');
    expect(tokenFetches).toBe(1);

    await adapter.start(async (ev) => {
      events.push(ev);
    });
    expect(adapter.isConnected()).toBe(true);
    expect(wsInstance!.sent[0]).toMatchObject({ op: 2 });

    // Multi-attachment inbound group message
    wsInstance!.emit(
      'message',
      JSON.stringify({
        op: 0,
        s: 2,
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: {
          id: 'qq-in-1',
          group_openid: 'grp_1',
          content: '<@!12345> check these',
          timestamp: new Date(now).toISOString(),
          author: { member_openid: 'mem_1', username: 'Dev' },
          attachments: [
            { url: 'https://cdn.qq.test/1.png', content_type: 'image/png', filename: '1.png' },
            { url: 'https://cdn.qq.test/2.pdf', content_type: 'application/pdf', filename: '2.pdf' },
            { url: 'https://cdn.qq.test/audio.silk', content_type: 'audio/silk', filename: 'audio.silk' },
            { url: 'https://cdn.qq.test/voice', content_type: 'voice', filename: 'voice.amr' },
            { url: 'https://cdn.qq.test/song.mp3', content_type: 'audio/mpeg', filename: 'song.mp3' },
          ],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ text: 'check these', hasInboundVoice: true });
    expect(events[0]?.media?.map((item) => item.kind)).toEqual(['image', 'file', 'audio', 'audio', 'audio']);
    expect(await events[0]?.media?.[2]?.download(1024)).toEqual(Buffer.from('att-bytes'));

    // 1. Fresh passive reply (<4.5m) includes msg_id
    await adapter.sendText(
      {
        channel: 'qq',
        chatId: 'c2c:u1',
        replyToMessageId: 'fresh-msg',
        replyAnchorReceivedAtMs: now - 60_000,
      },
      'Passive reply',
    );
    expect(apiBodies[0]?.msg_id).toBe('fresh-msg');

    // 2. Expired (>4.5m) skips msg_id and sends proactively
    await adapter.sendText(
      {
        channel: 'qq',
        chatId: 'c2c:u1',
        replyToMessageId: 'old-msg',
        replyAnchorReceivedAtMs: now - 5 * 60_000,
      },
      'Proactive after timeout',
    );
    expect(apiBodies[1]?.msg_id).toBeUndefined();

    // 3. Server rejects msg_id with 40034005 -> auto-retries without msg_id!
    await adapter.sendText(
      {
        channel: 'qq',
        chatId: 'c2c:u1',
        replyToMessageId: 'expired-on-server',
        replyAnchorReceivedAtMs: now - 10_000,
      },
      'Fallback reply',
    );
    expect(apiBodies[2]?.msg_id).toBe('expired-on-server');
    expect(apiBodies[3]?.msg_id).toBeUndefined();

    await adapter.stop();
  });
});

describe('QQ voice Outbox', () => {
  it('sends SILK in order without pushing proactive text or replaying a partially sent clip', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ngpa-qq-voice-'));
    const store = new AppStore(path.join(dir, 'ngpa.db'));
    const calls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
    let uploads = 0;
    const now = Date.now();
    const adapter = new QQAdapter({ appId: 'qq_app', appSecret: 'qq_sec' }, {
      now: () => now,
      fetchImpl: async (input, init) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/app/getAppAccessToken') return Response.json({ access_token: 'test-token' });
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        calls.push({ endpoint: pathname, body });
        if (body.msg_type === 7 && body.msg_id === 'voice-expired-on-server') {
          return Response.json({ code: 40034005, message: 'msg_id expired' }, { status: 400 });
        }
        if (body.msg_type === 7 && body.msg_id === 'partial' && (body.media as { file_info: string }).file_info === 'part-4') {
          return Response.json({ message: 'temporary failure on second part' }, { status: 503 });
        }
        return Response.json(pathname.endsWith('/files') ? { file_info: 'part-' + ++uploads } : { id: 'message' });
      },
    });
    vi.spyOn(adapter, 'isConnected').mockReturnValue(true);
    const files = [Buffer.from('\x02#!SILK_V3one'), Buffer.from('\x02#!SILK_V3two')];
    const mp3 = path.join(await fs.realpath(dir), 'archive.mp3');
    await fs.writeFile(mp3, 'fixture mp3');
    const target = { channel: 'qq' as const, chatId: 'group:g1', replyToMessageId: 'anchor', replyAnchorReceivedAtMs: now - 1000 };
    const enqueue = (destination: VoiceOutboxPayload['target']) => store.outbox.enqueue({
      channel: 'qq', targetKey: buildOutboxTargetKey(destination), payload: {
        kind: 'voice', target: destination, filePath: mp3, fileName: 'archive.mp3', mimeType: 'audio/mpeg',
        durationMs: 60_000, caption: '小结', transcript: '语音正文',
      },
    });
    try {
      const worker = new OutboxWorker({ store: store.outbox, getAdapter: () => adapter, prepareVoice: async () => files });
      for (let i = 0; i < 3; i++) await adapter.sendText(target, 'ordinary text');
      enqueue(target);
      await worker.flushOnce();
      expect(calls.slice(3)).toEqual([
        { endpoint: '/v2/groups/g1/files', body: { file_type: 3, file_data: files[0]!.toString('base64'), srv_send_msg: false } },
        { endpoint: '/v2/groups/g1/messages', body: { msg_type: 7, media: { file_info: 'part-1' }, msg_id: 'anchor', msg_seq: expect.any(Number) } },
        { endpoint: '/v2/groups/g1/files', body: { file_type: 3, file_data: files[1]!.toString('base64'), srv_send_msg: false } },
        { endpoint: '/v2/groups/g1/messages', body: { msg_type: 7, media: { file_info: 'part-2' }, msg_id: 'anchor', msg_seq: expect.any(Number) } },
      ]);
      const sequences = calls.filter(({ body }) => body.msg_id === 'anchor').map(({ body }) => Number(body.msg_seq));
      expect(sequences).toEqual(Array.from({ length: 5 }, (_, i) => sequences[0]! + i));

      enqueue(target); // quota used up by 3 text + 2 voice segments
      enqueue({ ...target, chatId: 'c2c:u1', replyToMessageId: 'old-anchor', replyAnchorReceivedAtMs: now - 270_000 });
      await worker.flushOnce();
      expect(uploads).toBe(2);
      expect(calls).toHaveLength(7);
      expect(store.outbox.list('failed')).toHaveLength(2);

      // With exactly one remaining passive reply, the summary fits while the clip does not.
      const oneLeft = { ...target, replyToMessageId: 'one-left' };
      for (let i = 0; i < 4; i++) await adapter.sendText(oneLeft, 'ordinary text');
      enqueue(oneLeft);
      await worker.flushOnce();
      expect(calls.at(-1)).toEqual({ endpoint: '/v2/groups/g1/messages',
        body: { content: '🎙️ 小结\n语音正文', msg_type: 0, msg_id: 'one-left', msg_seq: expect.any(Number) } });
      expect(uploads).toBe(2);

      const partial = enqueue({ ...target, replyToMessageId: 'partial' });
      const beforePartial = calls.length;
      await worker.flushOnce();
      expect(calls.slice(beforePartial).map(({ body }) => body.file_type ?? body.msg_type)).toEqual([3, 7, 3, 7]);
      expect(store.outbox.list('failed').find((row) => row.id === partial.id)?.lastError).toContain('1/2 segments');
      expect(await worker.flushOnce()).toBe(0);
      // An explicit push can still send voice; only the implicit fallback text is passive-only.
      enqueue({ channel: 'qq', chatId: 'c2c:u1' });
      await worker.flushOnce();
      expect(calls.at(-4)?.endpoint).toBe('/v2/users/u1/files');
      expect(calls.at(-1)).toEqual({ endpoint: '/v2/users/u1/messages',
        body: { msg_type: 7, media: { file_info: 'part-6' }, msg_seq: expect.any(Number) } });
      const beforeServerRejection = calls.length;
      enqueue({ ...target, replyToMessageId: 'voice-expired-on-server' });
      await worker.flushOnce();
      expect(calls.slice(beforeServerRejection).map(({ body }) => body.file_type ?? body.msg_type)).toEqual([3, 7]);
      expect(uploads).toBe(7);
      const beforeUnanchored = calls.length;
      const withoutAnchor = enqueue({ channel: 'qq', chatId: 'c2c:u1' });
      await new OutboxWorker({ store: store.outbox, getAdapter: () => adapter,
        prepareVoice: async () => [Buffer.from('not SILK')] }).flushOnce();
      expect(calls).toHaveLength(beforeUnanchored);
      expect(store.outbox.list('failed').find((row) => row.id === withoutAnchor.id)?.lastError).toContain('no usable passive reply anchor');
      expect(store.outbox.list('sent')).toHaveLength(3);
    } finally {
      store.checkpointAndClose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('wechat-crypto.ts & wechat.ts — AES-128-ECB, QR login, cursor durability & errcode -14', () => {
  it('roundtrips AES-128-ECB and parses both raw-16B and hex-32B base64 keys', async () => {
    const rawKey = crypto.randomBytes(16);
    const plaintext = Buffer.from('hello encrypted wechat media');
    const cipher = encryptAesEcb(plaintext, rawKey);
    expect(decryptAesEcb(cipher, rawKey).equals(plaintext)).toBe(true);

    // Image key format: base64(raw 16 bytes)
    const imgKeyB64 = rawKey.toString('base64');
    expect(parseAesKey(imgKeyB64).equals(rawKey)).toBe(true);

    // File key format: base64(32-char hex string)
    const fileKeyB64 = Buffer.from(rawKey.toString('hex'), 'utf-8').toString('base64');
    expect(parseAesKey(fileKeyB64).equals(rawKey)).toBe(true);

    const mockFetch = vi.fn(async () => new Response(new Uint8Array(cipher), { status: 200 })) as unknown as typeof fetch;
    const decrypted = await downloadAndDecryptMedia('enc_param', fileKeyB64, {
      fetchImpl: mockFetch,
    });
    expect(decrypted.equals(plaintext)).toBe(true);
  });

  it('persists getUpdatesBuf ONLY after batch ingest, persists context_token across restarts, and transitions to expired on errcode -14', async () => {
    let persisted: WeChatPersistedState | null = null;
    const events: InboundEvent[] = [];
    const statuses: string[] = [];

    let pollStep = 0;
    const sentPayloads: Array<Record<string, unknown>> = [];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('getupdates')) {
        pollStep += 1;
        if (pollStep === 1) {
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: 'cursor-2',
              msgs: [
                {
                  message_id: 501,
                  from_user_id: 'wx_user@im.wechat',
                  message_type: 1,
                  context_token: 'ct_live_1',
                  create_time_ms: 1_700_000_000_000,
                  item_list: [
                    { type: 1, text_item: { text: 'hello' } },
                    { type: 3, voice_item: { text: 'transcribed voice' } },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ ret: WECHAT_ERRCODE_SESSION_EXPIRED }),
          { status: 200 },
        );
      }
      if (url.includes('sendmessage')) {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const adapter = new WeChatAdapter(
      { botToken: 'bt_1', ilinkBotId: 'bot@im.bot' },
      {
        fetchImpl: mockFetch,
        loadState: () => persisted,
        saveState: (s) => {
          persisted = s;
        },
        onStatusChange: (s) => statuses.push(s),
      },
    );

    const outcome1 = await adapter.pollOnce(async (ev) => {
      events.push(ev);
    });
    expect(outcome1).toBe('ok');
    expect(events[0]).toMatchObject({ text: 'hello\ntranscribed voice', hasInboundVoice: true });
    expect(persisted).toMatchObject({
      getUpdatesBuf: 'cursor-2',
      contextTokens: {
        'wx_user@im.wechat': { token: 'ct_live_1' },
      },
    });

    // New instance hydrates persisted cursor + context_token after restart!
    const restarted = new WeChatAdapter(
      { botToken: 'bt_1', ilinkBotId: 'bot@im.bot' },
      {
        fetchImpl: mockFetch,
        loadState: () => persisted,
        saveState: (s) => {
          persisted = s;
        },
        onStatusChange: (s) => statuses.push(s),
      },
    );
    expect(restarted.getCursor()).toBe('cursor-2');
    expect(restarted.getContextToken('wx_user@im.wechat')).toBe('ct_live_1');

    await restarted.sendText(
      { channel: 'wechat', chatId: 'wx_user@im.wechat' },
      '**Hi** from restarted daemon',
    );
    expect(sentPayloads).toHaveLength(1);

    // errcode -14 marks expired
    const outcome2 = await restarted.pollOnce(async () => {});
    expect(outcome2).toBe('expired');
    expect(restarted.isExpired()).toBe(true);
    expect(statuses).toContain('expired');
  });

  it('delivers the untouched source MP3 as an encrypted file card and handles -14 at both upload and send', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ngpa-wx-voice-'));
    const store = new AppStore(path.join(dir, 'ngpa.db'));
    const filePath = path.join(await fs.realpath(dir), 'voice.mp3');
    const audio = Buffer.from('ID3 fixture mp3');
    const target = { channel: 'wechat' as const, chatId: 'wx_user@im.wechat' };
    const statuses: string[] = [];
    let stage: 'success' | 'expired-upload' | 'expired-send' = 'success';
    let cdnBody: Buffer | undefined;
    const sent: unknown[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('getuploadurl')) {
        expect(Buffer.from(new Headers(init?.headers).get('X-WECHAT-UIN')!, 'base64').toString()).toMatch(/^\d{1,10}$/);
        expect(JSON.parse(String(init?.body))).toMatchObject({ media_type: 3, to_user_id: target.chatId,
          rawsize: audio.length, filesize: 16, no_need_thumb: true, filekey: expect.stringMatching(/^[0-9a-f]{32}$/) });
        if (stage === 'expired-upload') return Response.json({ ret: -14 });
        return Response.json(stage === 'expired-send'
          ? { upload_param: 'from-getuploadurl' }
          : { upload_full_url: 'https://cdn.test/upload/voice' });
      }
      if (url.hostname === 'cdn.test') {
        expect(url.pathname).toBe(stage === 'expired-send' ? '/upload' : '/upload/voice');
        if (stage === 'expired-send') expect(url.searchParams.get('encrypted_query_param')).toBe('from-getuploadurl');
        cdnBody = Buffer.from(init?.body as Uint8Array);
        return new Response(null, { status: 200, headers: { 'x-encrypted-param': 'cdn-voice' } });
      }
      expect(url.pathname).toBe('/ilink/bot/sendmessage');
      sent.push(JSON.parse(String(init?.body)));
      return Response.json(stage === 'expired-send' ? { errcode: -14 } : { ret: 0 });
    });
    const getAdapter = () => new WeChatAdapter({ botToken: 'fixture-token', ilinkBotId: 'bot@im.bot', cdnBaseUrl: 'https://cdn.test' }, {
      fetchImpl, loadState: () => ({ contextTokens: { [target.chatId]: { token: 'ct_fixture', updatedAt: Date.now() } } }),
      onStatusChange: (state) => statuses.push(state),
    });
    try {
      await fs.writeFile(filePath, audio);
      const adapter = getAdapter();
      vi.spyOn(adapter, 'isConnected').mockReturnValue(true);
      const prepareVoice = vi.fn();
      store.outbox.enqueue({ channel: 'wechat', targetKey: buildOutboxTargetKey(target), payload: {
        kind: 'voice', target, filePath, fileName: 'voice.mp3', mimeType: 'audio/mpeg', durationMs: 1000, transcript: '语音',
      } });
      await new OutboxWorker({ store: store.outbox, getAdapter: () => adapter, prepareVoice }).flushOnce();
      expect(prepareVoice).not.toHaveBeenCalled();
      expect(store.outbox.list('sent')).toHaveLength(1);
      expect(sent).toEqual([expect.objectContaining({ msg: expect.objectContaining({
        to_user_id: target.chatId, context_token: 'ct_fixture', item_list: [{
          type: 4, file_item: { file_name: 'voice.mp3', len: String(audio.length),
            media: { encrypt_query_param: 'cdn-voice', aes_key: expect.any(String), encrypt_type: 1 } },
        }],
      }) })]);
      const key = (sent[0] as { msg: { item_list: [{ file_item: { media: { aes_key: string } } }] } }).msg.item_list[0].file_item.media.aes_key;
      expect(decryptAesEcb(cdnBody!, parseAesKey(key))).toEqual(audio);

      stage = 'expired-upload';
      const expiredBeforeUpload = getAdapter();
      await expect(expiredBeforeUpload.sendFile(target, filePath, 'voice.mp3')).rejects.toMatchObject({ permanent: true });
      expect(expiredBeforeUpload.isExpired()).toBe(true);
      expect(sent).toHaveLength(1);

      stage = 'expired-send';
      await expect(adapter.sendFile(target, filePath, 'voice.mp3')).rejects.toMatchObject({ permanent: true });
      expect(adapter.isExpired()).toBe(true);
      expect(statuses).toEqual(['expired', 'expired']);
      expect(sent).toHaveLength(2);
      await expect(adapter.sendText(target, 'fallback')).rejects.toThrow('session expired');
      expect(sent).toHaveLength(2);
    } finally {
      store.checkpointAndClose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('runs QR login flow and yields ownerUserId + credentials on confirmation', async () => {
    let statusCalls = 0;
    const updates: string[] = [];
    let confirmedOwner: string | undefined;

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('get_bot_qrcode')) {
        return new Response(
          JSON.stringify({
            qrcode: 'qr_tok_1',
            qrcode_img_content: 'https://weixin.qq.com/x/qr_tok_1',
          }),
          { status: 200 },
        );
      }
      statusCalls += 1;
      if (statusCalls === 1) {
        return new Response(JSON.stringify({ status: 'scaned' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          status: 'confirmed',
          bot_token: 'new_bt',
          ilink_bot_id: 'mybot@im.bot',
          baseurl: 'https://custom.weixin.qq.com',
          ilink_user_id: 'owner_wx@im.wechat',
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const result = await startWeChatQrLoginFlow({
      fetchImpl: mockFetch,
      onUpdate: (u) => {
        updates.push(u.state);
        if (u.credentials) confirmedOwner = u.credentials.ownerUserId;
      },
    });
    expect(result.qrDataUrl).toMatch(/^data:image\/png;base64,/);

    await new Promise((r) => setTimeout(r, 30));
    expect(updates).toEqual(['qrcode', 'scanned', 'confirmed']);
    expect(confirmedOwner).toBe('owner_wx@im.wechat');
  });
});
