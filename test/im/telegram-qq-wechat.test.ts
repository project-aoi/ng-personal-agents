import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { InboundEvent } from '../../src/server/im/types.js';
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
      throttleMs: 10,
    });

    handle.pushText('Step 1');
    await new Promise((r) => setTimeout(r, 25));
    expect(sent).toHaveLength(1);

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
      { reply_parameters: { message_id: 22 }, message_thread_id: 8, duration: 3, caption: '小结' });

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
          ],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toHaveLength(1);
    expect(events[0]?.text).toBe('check these');
    expect(events[0]?.media).toHaveLength(2);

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
    expect(events[0]?.text).toBe('hello\ntranscribed voice');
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
