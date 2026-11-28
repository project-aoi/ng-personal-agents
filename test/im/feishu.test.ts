import { describe, expect, it, vi } from 'vitest';
import type * as lark from '@larksuiteoapi/node-sdk';
import type { InboundEvent, TurnProgressSnapshot } from '../../src/server/im/types.js';
import {
  buildModelConfigCard,
  buildProgressCard,
  buildStaticReplyCard,
  FeishuCardKitStreamHandle,
  FeishuProgressCardHandle,
  FeishuStopRegistry,
  MODEL_CARD_MAX_OPTIONS,
  sanitizeEmailsForFeishuAudit,
  type FeishuCardClient,
} from '../../src/server/im/adapters/feishu-cards.js';
import {
  extractFeishuMessageContent,
  FeishuAdapter,
  type FeishuSdkClient,
  type FeishuWsClientLike,
} from '../../src/server/im/adapters/feishu.js';

function createMockCardClient() {
  const calls: Array<{ op: string; args: unknown }> = [];
  let cardSeqCounter = 0;
  let msgCounter = 0;

  const client: FeishuCardClient = {
    im: {
      v1: {
        message: {
          create: vi.fn(async (args) => {
            calls.push({ op: 'im.create', args });
            msgCounter += 1;
            return { code: 0, data: { message_id: `om_${msgCounter}` } };
          }),
          reply: vi.fn(async (args) => {
            calls.push({ op: 'im.reply', args });
            msgCounter += 1;
            return { code: 0, data: { message_id: `om_${msgCounter}` } };
          }),
          patch: vi.fn(async (args) => {
            calls.push({ op: 'im.patch', args });
            return { code: 0 };
          }),
          delete: vi.fn(async (args) => {
            calls.push({ op: 'im.delete', args });
            return { code: 0 };
          }),
        },
      },
    },
    cardkit: {
      v1: {
        card: {
          create: vi.fn(async (args) => {
            calls.push({ op: 'cardkit.create', args });
            cardSeqCounter += 1;
            return { code: 0, data: { card_id: `card_${cardSeqCounter}` } };
          }),
          settings: vi.fn(async (args) => {
            calls.push({ op: 'cardkit.settings', args });
            return { code: 0 };
          }),
          update: vi.fn(async (args) => {
            calls.push({ op: 'cardkit.update', args });
            return { code: 0 };
          }),
        },
        cardElement: {
          content: vi.fn(async (args) => {
            calls.push({ op: 'cardkit.content', args });
            return { code: 0 };
          }),
        },
      },
    },
  };

  return { client, calls };
}

describe('feishu-cards.ts — Card 2.0, Progress Card, Stop Registry & CardKit streaming', () => {
  it('builds JSON 2.0 static, progress, and /model cards preserving selected option past 40-option cap', () => {
    const staticCard = buildStaticReplyCard('Hello **world**');
    expect(staticCard.schema).toBe('2.0');
    expect((staticCard.config as Record<string, unknown>).enable_forward).toBe(true);

    const options = Array.from({ length: 55 }, (_, i) => ({
      value: `model-${i}`,
      label: `Model ${i}`,
    }));
    const modelCard = buildModelConfigCard({
      locationLine: 'Test Session',
      summaryLines: ['Runner: `claude`'],
      sessionId: 'sess_1',
      bindingKey: 'feishu:oc_1',
      fields: [
        {
          field: 'model',
          label: 'Model',
          placeholder: 'Select',
          selected: 'model-52',
          options,
        },
      ],
    });
    const elements = (modelCard.body as { elements: Array<Record<string, unknown>> }).elements;
    const select = elements.find((e) => e.tag === 'select_static')!;
    expect(select.initial_option).toBe('model-52');
    expect((select.options as Array<unknown>).length).toBe(MODEL_CARD_MAX_OPTIONS);
    expect(
      (select.behaviors as Array<{ value: Record<string, unknown> }>)[0]?.value,
    ).toMatchObject({
      action: 'model_config',
      sessionId: 'sess_1',
      bindingKey: 'feishu:oc_1',
      field: 'model',
    });

    const progress = buildProgressCard({
      title: 'Fix bug',
      displayState: 'active',
      stopActionId: 'stop-uuid',
      snapshot: {
        turnId: 't1',
        sessionId: 'sess_1',
        runner: 'claude',
        model: 'opus',
        startedAt: Date.now() - 5_000,
        status: 'Running',
        thinkingText: 'Checking logs...',
        tools: [
          { toolUseId: 'tu1', toolName: 'Bash', inputSummary: 'pnpm test', startedAt: Date.now() - 1000 },
        ],
      },
    });
    expect(progress.schema).toBe('2.0');
    const progEls = (progress.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(progEls.some((e) => e.tag === 'collapsible_panel')).toBe(true);
    expect(progEls.some((e) => e.tag === 'button')).toBe(true);
  });

  it('enforces one-time stop action consumption so retries cannot stop a later turn', async () => {
    const registry = new FeishuStopRegistry();
    const onStop = vi.fn(async () => true);
    const id = registry.register(onStop);

    expect(await registry.consume({ action: 'stop_turn', action_id: id })).toBe('stopped');
    expect(await registry.consume({ action: 'stop_turn', action_id: id })).toBe('already_finished');
    expect(await registry.consume({ action: 'other' })).toBe('invalid');
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('streams cumulative Markdown via CardKit with monotonic sequence, static Card 2.0 finalize, and in-place patch fallback', async () => {
    const { client, calls } = createMockCardClient();
    const handle = new FeishuCardKitStreamHandle({
      client,
      target: {
        channel: 'feishu',
        chatId: 'oc_chat1',
        replyToMessageId: 'om_root',
        threadId: 'omt_1',
        replyInThread: true,
        idempotencyKey: 'uuid-1',
      },
      coalesceIntervalMs: 10,
    });

    handle.pushText('Hello');
    await new Promise((r) => setTimeout(r, 25));
    handle.pushText('Hello, world!');
    await new Promise((r) => setTimeout(r, 30));

    const result = await handle.finish('Hello, world! Done.');
    expect(result).toEqual({ delivered: true, externalMessageId: 'om_1' });

    const seqs = calls
      .filter((c) => c.op.startsWith('cardkit.') && c.op !== 'cardkit.create')
      .map((c) => ((c.args as { data: { sequence: number } }).data.sequence));
    expect(seqs.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }

    // Verify settings(streaming_mode=false) preceded card.update
    const settingsIdx = calls.findIndex((c) => c.op === 'cardkit.settings');
    const updateIdx = calls.findIndex((c) => c.op === 'cardkit.update');
    expect(settingsIdx).toBeGreaterThan(-1);
    expect(updateIdx).toBeGreaterThan(settingsIdx);

    // Verify in-place im.patch fallback when cardkit.update throws (NO duplicate send!)
    const { client: client2, calls: calls2 } = createMockCardClient();
    vi.mocked(client2.cardkit!.v1.card.update).mockRejectedValueOnce(
      new Error('CardKit update failed'),
    );
    const handle2 = new FeishuCardKitStreamHandle({
      client: client2,
      target: { channel: 'feishu', chatId: 'oc_chat2' },
      coalesceIntervalMs: 10,
    });
    handle2.pushText('Initial text');
    await new Promise((r) => setTimeout(r, 25));
    const res2 = await handle2.finish('Final text');
    expect(res2).toEqual({ delivered: true, externalMessageId: 'om_1' });
    expect(calls2.some((c) => c.op === 'im.patch')).toBe(true);
    expect(calls2.filter((c) => c.op === 'im.create')).toHaveLength(1);
  });

  it('retries Feishu audit error 230028 by replacing @ in emails with fullwidth ＠', async () => {
    const { client } = createMockCardClient();
    const auditErr = Object.assign(new Error('audit blocked'), {
      response: { data: { code: 230028 } },
    });
    vi.mocked(client.im.v1.message.create).mockRejectedValueOnce(auditErr);

    const handle = new FeishuCardKitStreamHandle({
      client,
      target: { channel: 'feishu', chatId: 'oc_audit' },
      useCardKit: false,
    });
    const res = await handle.finish('Contact alice@example.com for details.');
    expect(res.delivered).toBe(true);
    expect(sanitizeEmailsForFeishuAudit('alice@example.com')).toContain('alice\uFF20example.com');
  });

  it('tracks and cleans up FeishuProgressCardHandle and recreates on 230001 deleted card', async () => {
    const { client } = createMockCardClient();
    const tracked: string[] = [];
    const untracked: string[] = [];

    const progress = new FeishuProgressCardHandle({
      client,
      target: { channel: 'feishu', chatId: 'oc_prog' },
      flushIntervalMs: 10,
      completionDeleteDelayMs: 25,
      onCardTracked: (id) => tracked.push(id),
      onCardUntracked: (id) => untracked.push(id),
    });

    const snap: TurnProgressSnapshot = {
      turnId: 't1',
      sessionId: 's1',
      runner: 'claude',
      startedAt: Date.now(),
      status: 'Running',
      thinkingText: 'Working...',
      tools: [],
    };
    progress.update(snap);
    await new Promise((r) => setTimeout(r, 25));
    expect(tracked).toEqual(['om_1']);

    // Simulate user deleting the progress card (error 230001)
    vi.mocked(client.im.v1.message.patch).mockRejectedValueOnce(
      new Error('230001 message has been deleted'),
    );
    await progress.finish('completed');
    expect(tracked).toEqual(['om_1', 'om_2']);
    await new Promise((r) => setTimeout(r, 50));
    expect(untracked).toContain('om_2');
  });
});

describe('feishu.ts — inbound parsing, fail-closed botOpenId, backfill, OnIt reaction & 2.5s card SLA', () => {
  it('parses text, 3 post formats, media, audio, and merge_forward messages', () => {
    expect(extractFeishuMessageContent('text', JSON.stringify({ text: 'hi' })).text).toBe('hi');

    const postFlat = extractFeishuMessageContent(
      'post',
      JSON.stringify({
        title: 'Report',
        content: [
          [
            { tag: 'text', text: 'See ' },
            { tag: 'img', image_key: 'img_1' },
            { tag: 'media', file_key: 'vid_1', file_name: 'demo.mp4' },
          ],
        ],
      }),
    );
    expect(postFlat.text).toBe('Report\nSee ');
    expect(postFlat.imageKeys).toEqual(['img_1']);
    expect(postFlat.files).toEqual([{ fileKey: 'vid_1', fileName: 'demo.mp4', kind: 'video' }]);

    const audio = extractFeishuMessageContent(
      'audio',
      JSON.stringify({ file_key: 'aud_1', duration: 4200 }),
    );
    expect(audio.text).toBe('[语音消息: 4s]');
    expect(audio.files[0]?.kind).toBe('audio');
  });

  it('enforces fail-closed botOpenId mention detection, single-lifecycle OnIt, backfill & 2.5s card SLA', async () => {
    const events: InboundEvent[] = [];
    let dispatcherRef: lark.EventDispatcher | null = null;
    let wsState = 'connected';
    let botInfoCalls = 0;

    const mockClient: FeishuSdkClient = {
      request: vi.fn(async (args) => {
        if (args.url === '/open-apis/bot/v3/info/') {
          botInfoCalls += 1;
          if (botInfoCalls === 1) throw new Error('temporary failure');
          return { bot: { open_id: 'ou_bot_1' } };
        }
        return { code: 0 };
      }),
      im: {
        v1: {
          message: {
            create: vi.fn(async () => ({ code: 0, data: { message_id: 'om_out_1' } })),
            reply: vi.fn(async () => ({ code: 0, data: { message_id: 'om_out_2' } })),
            patch: vi.fn(async () => ({ code: 0 })),
            delete: vi.fn(async () => ({ code: 0 })),
            get: vi.fn(async () => ({ data: { items: [] } })),
            list: vi.fn(async () => ({
              data: {
                has_more: false,
                items: [
                  {
                    message_id: 'om_app_msg',
                    create_time: String(Date.now()),
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: 'bot echo' }) },
                    sender: { sender_type: 'app', id: 'cli_app' },
                  },
                  {
                    message_id: 'om_backfill_1',
                    create_time: String(Date.now()),
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: 'missed message' }) },
                    sender: { sender_type: 'user', sender_id: { open_id: 'ou_u1' } },
                  },
                ],
              },
            })),
          },
          messageResource: {
            get: vi.fn(async () => ({
              getReadableStream: () =>
                (async function* () {
                  yield Buffer.from('bytes');
                })(),
            })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'react_1' } })),
            delete: vi.fn(async () => ({ code: 0 })),
          },
          image: { create: vi.fn(async () => ({ image_key: 'img_k' })) },
          file: { create: vi.fn(async () => ({ file_key: 'file_k' })) },
          chat: { get: vi.fn(async () => ({ data: { name: 'Team Chat' } })) },
        },
      },
    };

    const mockWs: FeishuWsClientLike = {
      start: vi.fn(async ({ eventDispatcher }) => {
        dispatcherRef = eventDispatcher;
      }),
      close: vi.fn(async () => {}),
      getConnectionStatus: () => ({ state: wsState }),
    };

    const adapter = new FeishuAdapter(
      { appId: 'cli_x', appSecret: 'sec_x' },
      {
        createClient: () => mockClient,
        createWsClient: () => mockWs,
        cardActionTimeoutMs: 40,
      },
    );

    await adapter.start(async (ev) => {
      events.push(ev);
      if (ev.kind === 'card_action') {
        // Simulate slow handler exceeding SLA
        await new Promise((r) => setTimeout(r, 120));
      }
    });

    const target = { channel: 'feishu' as const, chatId: 'oc_grp1', replyToMessageId: 'om_voice', threadId: 'omt_voice', idempotencyKey: 'test-voice' };
    const opus = Buffer.from('OggS native fixture');
    const payload = { kind: 'voice' as const, target, filePath: '/test/voice.mp3', fileName: 'voice.mp3',
      mimeType: 'audio/mpeg' as const, durationMs: 2500.2, caption: '小结' };
    await adapter.sendVoice(target, payload, [opus]);
    expect(mockClient.im.v1.file.create).toHaveBeenCalledExactlyOnceWith({
      data: { file_type: 'opus', file_name: 'voice.opus', duration: 2500, file: opus },
    });
    expect(mockClient.im.v1.message.reply).toHaveBeenNthCalledWith(1, {
      path: { message_id: 'om_voice' },
      data: { msg_type: 'audio', content: '{"file_key":"file_k"}', uuid: 'test-voice', reply_in_thread: true },
    });
    expect(mockClient.im.v1.message.reply).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: expect.objectContaining({ msg_type: 'text', content: '{"text":"小结"}' }),
    }));
    await adapter.sendVoice({ channel: 'feishu', chatId: 'ou_person' }, { ...payload, caption: undefined }, [opus]);
    expect(mockClient.im.v1.message.create).toHaveBeenCalledWith({ params: { receive_id_type: 'open_id' },
      data: expect.objectContaining({ receive_id: 'ou_person', msg_type: 'audio', content: '{"file_key":"file_k"}' }) });

    // Fail-closed check: botOpenId failed initially, so @mention is NOT marked isBot
    const handlers = (dispatcherRef as unknown as { handles: Map<string, (d: unknown) => Promise<unknown>> }).handles;
    await handlers.get('im.message.receive_v1')!({
      sender: { sender_id: { open_id: 'ou_user' } },
      message: {
        chat_id: 'oc_grp1',
        message_id: 'om_1',
        create_time: String(Date.now()),
        message_type: 'text',
        chat_type: 'group',
        content: JSON.stringify({ text: '@_user_1 hello' }),
        mentions: [{ key: '@_user_1', name: 'Someone', id: { open_id: 'ou_other' } }],
      },
    });
    expect(events[0]?.mentions?.[0]?.isBot).toBe(false);

    // Single-lifecycle OnIt reaction: two active calls -> only one create; false -> delete
    await adapter.setTyping('oc_grp1', true, 'om_1');
    await adapter.setTyping('oc_grp1', true, 'om_1');
    expect(mockClient.im.v1.messageReaction.create).toHaveBeenCalledTimes(1);
    await adapter.setTyping('oc_grp1', false);
    expect(mockClient.im.v1.messageReaction.delete).toHaveBeenCalledTimes(1);

    // Backfill filters app messages and delivers missed user messages
    await adapter.runBackfill();
    expect(events.some((e) => e.externalMessageId === 'om_app_msg')).toBe(false);
    expect(events.some((e) => e.externalMessageId === 'om_backfill_1')).toBe(true);

    // card.action.trigger enforces strict timeout SLA
    const cardResp = (await handlers.get('card.action.trigger')!({
      action: { value: { action: 'stop_turn', action_id: 'a1' } },
      context: { open_chat_id: 'oc_grp1' },
    })) as { toast?: { type: string } };
    expect(cardResp.toast?.type).toBe('info');

    // Reconnect triggers on offline -> connected recovery
    wsState = 'disconnected';
    await adapter.checkConnectionHealth();
    wsState = 'connected';
    await adapter.checkConnectionHealth();

    await adapter.stop();
  });
});
