import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AttachmentMeta,
  ChannelId,
  IMChannelCapabilities,
  LinkedChannelSummary,
  LiveEvent,
  OutboxRecordDto,
  RunnerInfoDto,
  SessionDto,
} from '../../src/shared/protocol.js';
import type {
  CardActionResponse,
  IMChannelAdapter,
  IMHostServices,
  InboundEvent,
  LiveProgressHandle,
  LiveStreamHandle,
  OutboundTarget,
  OutboxPayload,
  OutboxStoreLike,
} from '../../src/server/im/types.js';
import { mergeInboundEvents } from '../../src/server/im/album-buffer.js';
import {
  TelegramAdapter,
  type TelegramBotLike,
} from '../../src/server/im/adapters/telegram.js';
import { createIMGateway } from '../../src/server/im/gateway.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-gw-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface MockAdapterHandle {
  adapter: IMChannelAdapter;
  emit(event: InboundEvent): Promise<void>;
  sentTexts: Array<{ target: OutboundTarget; text: string; card?: Record<string, unknown> }>;
  sentImages: Array<{ target: OutboundTarget; fileName?: string; mimeType: string }>;
  typingCalls: Array<{ chatId: string; active: boolean; anchorMsgId?: string }>;
  streamPushCalls: string[];
  streamFinishCalls: string[];
  streamAborts: string[];
  lifecycleLog: string[];
  progressUpdates: number;
  progressFinishes: string[];
  setStreamDelivered(val: boolean): void;
  setConnected(val: boolean): void;
}

function createMockAdapter(
  id: ChannelId,
  caps: Partial<IMChannelCapabilities> = {},
): MockAdapterHandle {
  let onEvent: ((ev: InboundEvent) => Promise<void>) | null = null;
  let connected = false;
  let streamDelivered = true;

  const sentTexts: MockAdapterHandle['sentTexts'] = [];
  const sentImages: MockAdapterHandle['sentImages'] = [];
  const typingCalls: MockAdapterHandle['typingCalls'] = [];
  const streamPushCalls: string[] = [];
  const streamFinishCalls: string[] = [];
  const streamAborts: string[] = [];
  const lifecycleLog: string[] = [];
  const progressFinishes: string[] = [];
  let progressUpdates = 0;

  const capabilities: IMChannelCapabilities = {
    markdown: id === 'feishu' ? 'card2' : id === 'telegram' ? 'html' : 'plain',
    maxTextLength: 4000,
    typing: true,
    threads: id === 'feishu',
    images: id === 'feishu' || id === 'telegram',
    files: id === 'feishu' || id === 'telegram',
    cards: id === 'feishu',
    liveStream: id === 'feishu' || id === 'telegram',
    liveProgress: id === 'feishu',
    requiresPairing: id !== 'feishu',
    ...caps,
  };

  const adapter: IMChannelAdapter = {
    id,
    label: id.toUpperCase(),
    capabilities,
    async start(cb) {
      onEvent = cb;
      connected = true;
    },
    async stop() {
      lifecycleLog.push('adapter.stop');
      connected = false;
      onEvent = null;
    },
    isConnected: () => connected,
    async sendText(target, text, card) {
      sentTexts.push({ target, text, card });
      return `ext-${sentTexts.length}`;
    },
    async sendImage(target, _data, mimeType, _caption, fileName) {
      sentImages.push({ target, fileName, mimeType });
    },
    async setTyping(chatId, active, anchorMsgId) {
      typingCalls.push({ chatId, active, anchorMsgId });
    },
    startProgress(_target, _opts): LiveProgressHandle {
      return {
        update() {
          progressUpdates += 1;
        },
        async finish(status) {
          lifecycleLog.push(`progress.finish:${status}`);
          progressFinishes.push(status);
        },
      };
    },
    startStream(): LiveStreamHandle {
      return {
        pushText(text) {
          streamPushCalls.push(text);
        },
        async finish(finalText) {
          streamFinishCalls.push(finalText);
          return {
            delivered: streamDelivered,
            externalMessageId: streamDelivered ? 'live-1' : undefined,
          };
        },
        async abort(reason) {
          lifecycleLog.push('stream.abort');
          streamAborts.push(reason ?? '');
        },
      };
    },
  };

  return {
    adapter,
    async emit(ev) {
      if (!onEvent) throw new Error('Adapter not started');
      await onEvent(ev);
    },
    sentTexts,
    sentImages,
    typingCalls,
    streamPushCalls,
    streamFinishCalls,
    streamAborts,
    lifecycleLog,
    get progressUpdates() {
      return progressUpdates;
    },
    progressFinishes,
    setStreamDelivered(val) {
      streamDelivered = val;
    },
    setConnected(val) {
      connected = val;
    },
  };
}

function createMockHost(rootDir: string) {
  const defaultCwd = path.join(rootDir, 'workspace');
  const dataDir = path.join(rootDir, 'data');
  fs.mkdirSync(defaultCwd, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const secrets = new Map<string, Record<string, unknown>>();
  const kv = new Map<string, unknown>();
  const dedup = new Set<string>();
  const sessions = new Map<string, SessionDto>();
  const bindings = new Map<string, LinkedChannelSummary & { sessionId: string }>();
  const events: LiveEvent[] = [];
  const submitted: Array<Parameters<IMHostServices['submitInboundMessage']>[0]> = [];
  const interrupted: string[] = [];
  const cleared: string[] = [];
  let sessionCounter = 0;
  let outboxSeq = 0;
  const outboxRows: Array<OutboxRecordDto & { payload: OutboxPayload }> = [];

  const runners: RunnerInfoDto[] = [
    {
      id: 'claude',
      label: 'Claude Code',
      capabilities: {
        midTurnSteer: true,
        toolStreaming: 'fine',
        thinkingStreaming: true,
        usage: 'exact',
        supportedEfforts: ['low', 'medium', 'high'],
      },
      health: { available: true, authenticated: true, checkedAt: Date.now() },
      models: [
        { id: 'opus', label: 'Claude Opus' },
        { id: 'sonnet', label: 'Claude Sonnet' },
      ],
    },
    {
      id: 'codex',
      label: 'OpenAI Codex',
      capabilities: {
        midTurnSteer: true,
        toolStreaming: 'fine',
        thinkingStreaming: true,
        usage: 'exact',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
      health: { available: true, authenticated: true, checkedAt: Date.now() },
      models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }],
    },
  ];

  const outbox: OutboxStoreLike = {
    enqueue(input) {
      outboxSeq += 1;
      const rec: OutboxRecordDto & { payload: OutboxPayload } = {
        seq: outboxSeq,
        id: input.id ?? `ob-${outboxSeq}`,
        channel: input.channel,
        targetKey: input.targetKey,
        sessionId: input.sessionId,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        payload: input.payload,
      };
      outboxRows.push(rec);
      return rec;
    },
    claimReady(limit = 10) {
      const claimed: Array<OutboxRecordDto & { payload: OutboxPayload }> = [];
      for (const c of outboxRows) {
        if (claimed.length >= limit) break;
        if (c.status !== 'pending' || c.nextAttemptAt > Date.now()) continue;
        const blocked = outboxRows.some(
          (e) =>
            e.targetKey === c.targetKey &&
            e.seq < c.seq &&
            (e.status === 'pending' || e.status === 'sending'),
        );
        if (blocked) continue;
        c.status = 'sending';
        claimed.push(c);
      }
      return claimed;
    },
    markSent(id) {
      const r = outboxRows.find((x) => x.id === id);
      if (r) r.status = 'sent';
    },
    markRetry(id, nextAttemptAt, error) {
      const r = outboxRows.find((x) => x.id === id);
      if (r) {
        r.status = 'pending';
        r.attempts += 1;
        r.nextAttemptAt = nextAttemptAt;
        r.lastError = error;
      }
    },
    markFailed(id, error) {
      const r = outboxRows.find((x) => x.id === id);
      if (r) {
        r.status = 'failed';
        r.lastError = error;
      }
    },
    resetSendingToPending() {
      let n = 0;
      for (const r of outboxRows) {
        if (r.status === 'sending') {
          r.status = 'pending';
          n += 1;
        }
      }
      return n;
    },
    list(status) {
      return outboxRows.filter((r) => !status || r.status === status);
    },
    retryOne(id) {
      const r = outboxRows.find((x) => x.id === id && x.status === 'failed');
      if (!r) return false;
      r.status = 'pending';
      return true;
    },
    deleteOne(id) {
      const i = outboxRows.findIndex((x) => x.id === id);
      if (i === -1) return false;
      outboxRows.splice(i, 1);
      return true;
    },
    counts() {
      return {
        pending: outboxRows.filter((r) => r.status === 'pending' || r.status === 'sending').length,
        failed: outboxRows.filter((r) => r.status === 'failed').length,
      };
    },
  };

  const host: IMHostServices = {
    dataDir,
    getDefaultCwd: () => defaultCwd,
    getSecret: <T = Record<string, unknown>>(k: string) =>
      (secrets.get(k) as T | undefined) ?? null,
    setSecret: (k, v) => {
      secrets.set(k, v);
    },
    getKv: <T = unknown>(k: string) => (kv.get(k) as T | undefined) ?? null,
    setKv: (k, v) => {
      kv.set(k, v);
    },
    claimInboundDedup: (ch, extId) => {
      const key = `${ch}:${extId}`;
      if (dedup.has(key)) return false;
      dedup.add(key);
      return true;
    },
    listSessions: () => Array.from(sessions.values()),
    getSession: (id) => sessions.get(id) ?? null,
    createSession(input) {
      sessionCounter += 1;
      const id = `sess_${sessionCounter}`;
      const dto: SessionDto = {
        id,
        title: input.title ?? `Session ${sessionCounter}`,
        cwd: input.cwd ?? defaultCwd,
        runner: input.runner ?? 'claude',
        model: input.model,
        effort: input.effort,
        transcriptRelPath: `sessions/2026-11/${id}.md`,
        pinned: false,
        archived: false,
        turnCount: 0,
        isRunning: false,
        linkedChannels: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      sessions.set(id, dto);
      return dto;
    },
    updateSession(id, patch) {
      const s = sessions.get(id);
      if (!s) return null;
      if (patch.title !== undefined) s.title = patch.title;
      if (patch.cwd !== undefined) s.cwd = patch.cwd;
      if (patch.runner !== undefined) s.runner = patch.runner;
      if (patch.model !== undefined) s.model = patch.model ?? undefined;
      if (patch.modelProvider !== undefined) {
        s.modelProvider = patch.modelProvider ?? undefined;
      }
      if (patch.effort !== undefined) s.effort = patch.effort ?? undefined;
      if (patch.voiceMode !== undefined) s.voiceMode = patch.voiceMode ?? undefined;
      if (patch.voiceOverride !== undefined) s.voiceOverride = patch.voiceOverride ?? undefined;
      if (patch.backendVariant !== undefined) {
        s.backendVariant = patch.backendVariant ?? undefined;
      }
      return s;
    },
    async clearSessionContext(id) {
      cleared.push(id);
      return sessions.has(id);
    },
    getBinding: (k) => bindings.get(k) ?? null,
    listBindingsForSession: (sessionId) =>
      Array.from(bindings.values()).filter((b) => b.sessionId === sessionId),
    listAllBindings: () => Array.from(bindings.values()),
    upsertBinding(input) {
      const entry: LinkedChannelSummary & { sessionId: string } = {
        bindingKey: input.bindingKey,
        channel: input.channel,
        chatId: input.chatId,
        chatType: input.chatType,
        chatName: input.chatName,
        sessionId: input.sessionId,
        requireMention: input.requireMention ?? input.chatType === 'group',
        conversationMode: input.conversationMode ?? 'chat',
        replyPolicy: input.replyPolicy ?? 'origin',
        enabled: input.enabled ?? true,
      };
      bindings.set(input.bindingKey, entry);
      return entry;
    },
    deleteBinding: (k) => bindings.delete(k),
    async saveAttachmentBuffer(sessionId, fileName, data, mimeTypeHint) {
      const dir = path.join(dataDir, 'attachments', sessionId);
      fs.mkdirSync(dir, { recursive: true });
      const absPath = path.join(dir, fileName);
      fs.writeFileSync(absPath, data);
      const isImage = (mimeTypeHint ?? '').startsWith('image/');
      const meta: AttachmentMeta = {
        id: `att_${fileName}`,
        name: fileName,
        path: absPath,
        url: `/api/attachments/${sessionId}/${fileName}`,
        mimeType: mimeTypeHint ?? 'application/octet-stream',
        sizeBytes: data.length,
        isImage,
      };
      return meta;
    },
    getSessionAttachmentsDir: (sessionId) =>
      path.join(dataDir, 'attachments', sessionId),
    listRunners: async () => runners,
    async submitInboundMessage(input) {
      submitted.push(input);
      return { messageId: `msg_${submitted.length}`, action: 'started' };
    },
    async interruptSession(id) {
      interrupted.push(id);
      return true;
    },
    outbox,
    publishEvent: (ev) => {
      events.push(ev);
    },
  };

  return {
    host,
    defaultCwd,
    dataDir,
    events,
    submitted,
    interrupted,
    cleared,
    outboxRows,
    bindings,
    sessions,
  };
}

describe('gateway.ts — end-to-end inbound pipeline, security, slash commands, topics & turn observer', () => {
  it('enforces strict stage order: dedup -> pairing (groups never auto-approved) -> mention -> slash -> media -> submit', async () => {
    const root = makeTempDir();
    const { host, submitted } = createMockHost(root);
    const tg = createMockAdapter('telegram');
    const gw = createIMGateway(host, { adapters: { telegram: tg.adapter } });
    await gw.start();

    const downloadSpy = vi.fn(async () => PNG_BYTES);

    // 1. group_added NEVER auto-approves the group!
    await tg.emit({
      kind: 'group_added',
      channel: 'telegram',
      chatId: '-900',
      chatType: 'group',
      chatName: 'Stranger Group',
      timestampMs: Date.now(),
    });
    expect(gw.getPairingState().allowlist).toHaveLength(0);

    // 2. Unauthorized message in group -> issues pending code and NEVER downloads media!
    await tg.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '-900',
      chatType: 'group',
      chatName: 'Stranger Group',
      externalMessageId: 'tg-1',
      text: 'run rm -rf',
      media: [{ kind: 'image', fileName: 'a.png', download: downloadSpy }],
      timestampMs: Date.now(),
    });
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(submitted).toHaveLength(0);
    const pendingCode = gw.getPairingState().pending[0]!.code;
    expect(tg.sentTexts[0]?.text).toContain(pendingCode);

    // 3. Approve pairing code -> group is now allowed
    await gw.approvePairing(pendingCode);
    expect(gw.getPairingState().allowlist).toHaveLength(1);

    // 4. Group message WITHOUT @bot mention is dropped BEFORE media download!
    await tg.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '-900',
      chatType: 'group',
      externalMessageId: 'tg-2',
      text: 'casual chatter',
      media: [{ kind: 'image', fileName: 'b.png', download: downloadSpy }],
      timestampMs: Date.now(),
    });
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(submitted).toHaveLength(0);

    // 5. Group message WITH @bot mention downloads media and submits!
    await tg.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '-900',
      chatType: 'group',
      externalMessageId: 'tg-3',
      text: '@mybot inspect this',
      mentions: [{ name: 'mybot', isBot: true }],
      media: [{ kind: 'image', fileName: 'shot.png', download: downloadSpy }],
      timestampMs: Date.now(),
    });
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.content).toContain('[图片:');
    expect(submitted[0]?.content).toContain('inspect this');

    // 6. Duplicate externalMessageId is dropped at Stage 1
    await tg.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '-900',
      chatType: 'group',
      externalMessageId: 'tg-3',
      text: '@mybot duplicate',
      mentions: [{ name: 'mybot', isBot: true }],
      timestampMs: Date.now(),
    });
    expect(submitted).toHaveLength(1);

    // 7. Unix path `/tmp/app.log` is NOT misparsed as a slash command!
    await tg.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '-900',
      chatType: 'group',
      externalMessageId: 'tg-4',
      text: '@mybot /tmp/app.log please check',
      mentions: [{ name: 'mybot', isBot: true }],
      timestampMs: Date.now(),
    });
    expect(submitted).toHaveLength(2);
    expect(submitted[1]?.content).toBe('/tmp/app.log please check');

    await gw.stop();
  });

  it('acknowledges a bare Telegram group mention and runs a mention with text, without replying to the bot', async () => {
    const { host, submitted } = createMockHost(makeTempDir());
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void>>();
    const sendMessage = vi.fn(async () => ({ message_id: 100 }));
    const bot = {
      api: { getMe: async () => ({ id: 99, username: 'mybot' }), getFile: async () => ({ file_path: 'voice.oga' }), sendMessage },
      on: (filter: string, handler: (ctx: Record<string, unknown>) => Promise<void>) => {
        handlers.set(filter, handler);
      },
      start: async () => {},
      stop: async () => {},
    } as unknown as TelegramBotLike;
    const telegram = new TelegramAdapter({ botToken: '1:A' }, { createBot: () => bot, downloadFile: async () => Buffer.from('OggS fixture') });
    const gw = createIMGateway(host, { adapters: { telegram } });
    await gw.start();

    try {
      const chat = { id: -42, type: 'group', title: 'Test' };
      const emitText = async (messageId: number, text: string, mention?: string) => {
        await handlers.get('message:text')!({
          chat,
          message: {
            message_id: messageId,
            text,
            ...(mention
              ? { entities: [{ type: 'mention', offset: 0, length: mention.length }] }
              : {}),
          },
        });
      };

      // The same mention in an unpaired group gets a pairing prompt, not a session.
      await emitText(1, '@MYBOT', '@MYBOT');
      const pending = gw.getPairingState().pending[0]!;
      expect(sendMessage).toHaveBeenLastCalledWith(-42, expect.stringContaining(pending.code), expect.anything());
      expect(host.listSessions()).toHaveLength(0);
      await gw.approvePairing(pending.code);
      sendMessage.mockClear();

      await emitText(2, '@mybot2 hello', '@mybot2');
      expect(host.listSessions()).toHaveLength(0);
      expect(sendMessage).not.toHaveBeenCalled();

      await emitText(3, '@MYBOT', '@MYBOT');
      const binding = host.getBinding('telegram:-42');
      expect(binding?.sessionId).toBe(host.listSessions()[0]?.id);
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(-42, expect.stringContaining('我在'), expect.anything());
      expect(submitted).toHaveLength(0);

      await emitText(4, '@MyBot hello', '@MyBot');
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatchObject({ sessionId: binding?.sessionId, content: 'hello', preferVoiceReply: false });

      await handlers.get('message:voice')!({ chat, message: {
        message_id: 5, caption: '@mybot', caption_entities: [{ type: 'mention', offset: 0, length: 6 }],
        is_topic_message: true, message_thread_id: 8, voice: { file_id: 'voice-1' },
      } });
      expect(submitted).toHaveLength(2);
      expect(submitted[1]).toMatchObject({
        sessionId: binding?.sessionId, preferVoiceReply: true,
        attachments: [{ mimeType: 'audio/ogg' }], replyTarget: { threadId: '8', replyToMessageId: '5' },
      });
      await handlers.get('message:audio')!({ chat, message: {
        message_id: 6, caption: '@mybot', caption_entities: [{ type: 'mention', offset: 0, length: 6 }],
        audio: { file_id: 'music-1', file_name: 'song.mp3', mime_type: 'audio/mpeg' },
      } });
      expect(submitted).toHaveLength(3);
      expect(submitted[2]).toMatchObject({ preferVoiceReply: false, attachments: [{ name: 'song.mp3' }] });
      expect(sendMessage).toHaveBeenCalledTimes(1);
    } finally {
      await gw.stop();
    }
  });

  it('handles Feishu topic auto-splitting, space-in-mention slash commands, and stateless /model interactive card callbacks', async () => {
    const root = makeTempDir();
    const { host, submitted, interrupted, sessions } = createMockHost(root);
    const fsAdapter = createMockAdapter('feishu');
    const gw = createIMGateway(host, { adapters: { feishu: fsAdapter.adapter } });
    await gw.start();

    // Base group configured in thread mode
    const parentSess = host.createSession({
      title: 'Team Workspace',
      cwd: path.join(root, 'workspace'),
      runner: 'codex',
      model: 'gpt-5-codex',
    });
    host.upsertBinding({
      bindingKey: 'feishu:oc_team',
      channel: 'feishu',
      chatId: 'oc_team',
      chatType: 'group',
      chatName: 'Team',
      sessionId: parentSess.id,
      requireMention: true,
      conversationMode: 'thread',
      replyPolicy: 'origin',
      enabled: true,
    });

    // Inbound message in thread mode spawns dedicated topic session inheriting parent cwd & runner!
    await fsAdapter.emit({
      kind: 'message',
      channel: 'feishu',
      chatId: 'oc_team',
      chatType: 'group',
      chatName: 'Team',
      externalMessageId: 'om_root_1',
      text: '@Happy Claw Fix the memory leak in worker.ts.',
      mentions: [{ name: 'Happy Claw', isBot: true }],
      thread: { threadId: 'omt_topic_1', rootId: 'om_root_1' },
      timestampMs: Date.now(),
    });

    expect(submitted).toHaveLength(1);
    const topicSessId = submitted[0]!.sessionId;
    expect(topicSessId).not.toBe(parentSess.id);
    const topicSession = sessions.get(topicSessId)!;
    expect(topicSession.title).toContain('Fix the memory leak in worker.ts');
    expect(topicSession.cwd).toBe(parentSess.cwd);
    expect(topicSession.runner).toBe('codex');
    expect(submitted[0]?.replyTarget.replyInThread).toBe(true);

    // /voice is local to the bound topic and does not submit a prompt to the runner.
    for (const [i, command, reply] of [
      ['/voice always', 'always'],
      ['/voice preset 04-leda-sunny-smile', 'Leda'],
      ['/voice voice Zephyr', 'Zephyr'],
      ['/voice status', 'Zephyr'],
    ].map(([command, reply], i) => [i, command, reply] as const)) {
      await fsAdapter.emit({
        kind: 'message', channel: 'feishu', chatId: 'oc_team', chatType: 'group',
        externalMessageId: 'om_voice_' + i, text: '@Happy Claw ' + command,
        mentions: [{ name: 'Happy Claw', isBot: true }], thread: { threadId: 'omt_topic_1' }, timestampMs: Date.now(),
      });
      expect(fsAdapter.sentTexts.at(-1)?.text).toContain(reply);
    }
    expect(topicSession).toMatchObject({ voiceMode: 'always', voiceOverride: { voice: 'Zephyr', seed: 202 } });
    expect(parentSess.voiceMode).toBeUndefined();
    expect(submitted).toHaveLength(1);

    // Space-in-mention `/model` command inside topic returns interactive Feishu card!
    await fsAdapter.emit({
      kind: 'message',
      channel: 'feishu',
      chatId: 'oc_team',
      chatType: 'group',
      externalMessageId: 'om_cmd_1',
      text: '@Happy Claw /model',
      mentions: [{ name: 'Happy Claw', isBot: true }],
      thread: { threadId: 'omt_topic_1' },
      timestampMs: Date.now(),
    });
    const modelReply = fsAdapter.sentTexts.at(-1)!;
    expect(modelReply.card).toBeDefined();
    expect(modelReply.card?.schema).toBe('2.0');

    // Stateless card callback switches runner from codex -> claude
    let cardCallbackResp: CardActionResponse | null = null;
    await fsAdapter.emit({
      kind: 'card_action',
      channel: 'feishu',
      chatId: 'oc_team',
      chatType: 'group',
      action: {
        payload: {
          action: {
            option: 'claude',
            value: {
              action: 'model_config',
              field: 'runner',
              sessionId: topicSessId,
              bindingKey: 'feishu:oc_team:topic:omt_topic_1',
            },
          },
        },
        respond: (res) => {
          cardCallbackResp = res;
        },
      },
      timestampMs: Date.now(),
    });
    expect(cardCallbackResp!.toast?.type).toBe('success');
    expect(sessions.get(topicSessId)?.runner).toBe('claude');

    // `/stop` command interrupts the topic session
    await fsAdapter.emit({
      kind: 'message',
      channel: 'feishu',
      chatId: 'oc_team',
      chatType: 'group',
      externalMessageId: 'om_cmd_2',
      text: '@Happy Claw /stop',
      mentions: [{ name: 'Happy Claw', isBot: true }],
      thread: { threadId: 'omt_topic_1' },
      timestampMs: Date.now(),
    });
    expect(interrupted).toEqual([topicSessId]);

    await gw.stop();
  });

  it('keeps a buffered cron invisible until final text and attachments can be sent once', async () => {
    const root = makeTempDir();
    const { host, defaultCwd, outboxRows } = createMockHost(root);
    const feishu = createMockAdapter('feishu');
    const gw = createIMGateway(host, { adapters: { feishu: feishu.adapter } });
    await gw.start();
    try {
      const sess = host.createSession({ title: 'Quiet Cron' });
      const opts = {
        sessionId: sess.id, sourceChannel: 'cron' as const, buffered: true,
        replyTarget: { channel: 'feishu' as const, chatId: 'oc_1' },
      };
      const result = { aborted: false, sessionCwd: defaultCwd, sessionAttachmentsDir: host.getSessionAttachmentsDir(sess.id) };
      const snapshot = {
        turnId: 'silent-cron', sessionId: sess.id, runner: 'claude' as const, startedAt: Date.now(),
        status: 'Running', thinkingText: '', tools: [],
      };
      const quiet = gw.createTurnObserver(opts)!;
      quiet.onStart(snapshot);
      quiet.onProgress(snapshot);
      quiet.onText('this is only tentative');
      await quiet.onComplete({ ...result, finalText: '' });
      expect(feishu.typingCalls).toEqual([]);
      expect(feishu.progressUpdates).toBe(0);
      expect(feishu.streamPushCalls).toEqual([]);
      expect(outboxRows).toEqual([]);

      fs.writeFileSync(path.join(defaultCwd, 'plot.png'), PNG_BYTES);
      const reply = gw.createTurnObserver(opts)!;
      reply.onText('do not use this draft');
      const finalText = 'Final markdown: ![plot](plot.png)';
      await reply.onComplete({ ...result, finalText });
      expect(feishu.streamFinishCalls).toEqual([]);
      expect(outboxRows.map((row) => row.payload)).toMatchObject([
        { kind: 'text', text: finalText }, { kind: 'image', fileName: 'plot.png' },
      ]);
    } finally { await gw.stop(); }
  });

  it('bridges live progress, multi-segment spacing, non-duplicate stream delivery, fallback on stream error & outbound image extraction', async () => {
    const root = makeTempDir();
    const { host, defaultCwd, outboxRows } = createMockHost(root);
    const fsAdapter = createMockAdapter('feishu');
    const gw = createIMGateway(host, { adapters: { feishu: fsAdapter.adapter } });
    await gw.start();

    const sess = host.createSession({ title: 'Demo' });
    const imgPath = path.join(defaultCwd, 'plot.png');
    fs.writeFileSync(imgPath, PNG_BYTES);

    const observer = gw.createTurnObserver({
      sessionId: sess.id,
      sourceChannel: 'feishu',
      replyTarget: {
        channel: 'feishu',
        chatId: 'oc_1',
        replyToMessageId: 'om_in',
      },
    })!;

    observer.onStart({
      turnId: 't1',
      sessionId: sess.id,
      runner: 'claude',
      startedAt: Date.now(),
      status: 'Running',
      thinkingText: '',
      tools: [],
    });
    observer.onText('Let me inspect.');
    observer.onProgress({
      turnId: 't1',
      sessionId: sess.id,
      runner: 'claude',
      startedAt: Date.now(),
      status: 'Running',
      thinkingText: '',
      tools: [{ toolUseId: 'tu1', toolName: 'Bash', startedAt: Date.now() }],
    });
    // Multi-segment prose after tool call gets automatic `\n\n` separation!
    observer.onText('Let me inspect.Here is the chart: ![plot](plot.png)');

    await observer.onComplete({
      finalText: 'Let me inspect.Here is the chart: ![plot](plot.png)',
      aborted: false,
      sessionCwd: defaultCwd,
      sessionAttachmentsDir: host.getSessionAttachmentsDir(sess.id),
    });

    expect(fsAdapter.streamFinishCalls[0]).toBe(
      'Let me inspect.\n\nHere is the chart: ![plot](plot.png)',
    );
    expect(fsAdapter.progressFinishes).toEqual(['completed']);
    // Stream delivered text -> NO duplicate text in outbox! Only extracted image is enqueued!
    expect(outboxRows.filter((r) => r.payload.kind === 'text')).toHaveLength(0);
    expect(outboxRows.filter((r) => r.payload.kind === 'image')).toHaveLength(1);

    await gw.flushOutboxNow();
    expect(fsAdapter.sentImages).toHaveLength(1);
    expect(fsAdapter.sentImages[0]?.fileName).toBe('plot.png');

    // Now test stream failure (delivered: false) -> safely falls back to outbox text!
    fsAdapter.setStreamDelivered(false);
    const observer2 = gw.createTurnObserver({
      sessionId: sess.id,
      sourceChannel: 'feishu',
      replyTarget: { channel: 'feishu', chatId: 'oc_1' },
    })!;
    observer2.onStart({
      turnId: 't2',
      sessionId: sess.id,
      runner: 'claude',
      startedAt: Date.now(),
      status: 'Running',
      thinkingText: '',
      tools: [],
    });
    await observer2.onComplete({
      finalText: 'Fallback delivered via outbox',
      aborted: false,
      sessionCwd: defaultCwd,
      sessionAttachmentsDir: host.getSessionAttachmentsDir(sess.id),
    });
    expect(outboxRows.filter((r) => r.payload.kind === 'text')).toHaveLength(1);
    await gw.flushOutboxNow();
    expect(fsAdapter.sentTexts.at(-1)?.text).toBe('Fallback delivered via outbox');

    await gw.stop();
  });

  it('supports owner /pair code redemption and full unified slash command lifecycle', async () => {
    const root = makeTempDir();
    const { host, sessions, bindings, cleared, submitted } = createMockHost(root);
    const tgAdapter = createMockAdapter('telegram');
    const gw = createIMGateway(host, { adapters: { telegram: tgAdapter.adapter } });
    await gw.start();

    // Generate owner pairing code and redeem directly inside an unauthorized Telegram DM
    const { code } = await gw.generateOwnerPairingCode('telegram');
    await tgAdapter.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '999001',
      chatType: 'dm',
      senderName: 'Owner',
      externalMessageId: 'tg-pair-1',
      text: `/pair ${code}`,
      timestampMs: Date.now(),
    });
    expect(tgAdapter.sentTexts.at(-1)?.text).toContain('Pairing successful');
    expect(gw.getPairingState().allowlist.some((a) => a.chatId === '999001')).toBe(true);

    // `/new My Project` creates a new session and binds the chat
    await tgAdapter.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '999001',
      chatType: 'dm',
      externalMessageId: 'tg-cmd-1',
      text: '/new My Project',
      timestampMs: Date.now(),
    });
    const binding1 = bindings.get('telegram:999001')!;
    expect(sessions.get(binding1.sessionId)?.title).toBe('My Project');

    // `/effort high` updates effort on the bound session
    await tgAdapter.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '999001',
      chatType: 'dm',
      externalMessageId: 'tg-cmd-2',
      text: '/effort high',
      timestampMs: Date.now(),
    });
    expect(sessions.get(binding1.sessionId)?.effort).toBe('high');

    // `/status`, `/where`, `/sessions`, `/clear`, `/mention off`, `/unbind`
    for (const [idx, cmd] of [
      '/status',
      '/where',
      '/sessions',
      '/clear',
      '/mention off',
      '/unbind',
    ].entries()) {
      await tgAdapter.emit({
        kind: 'message',
        channel: 'telegram',
        chatId: '999001',
        chatType: 'dm',
        externalMessageId: `tg-cmd-x-${idx}`,
        text: cmd,
        timestampMs: Date.now(),
      });
    }
    expect(cleared).toContain(binding1.sessionId);
    expect(bindings.has('telegram:999001')).toBe(false);
    expect(submitted).toHaveLength(0);

    // Re-bind via `/bind <id>`
    await tgAdapter.emit({
      kind: 'message',
      channel: 'telegram',
      chatId: '999001',
      chatType: 'dm',
      externalMessageId: 'tg-cmd-rebind',
      text: `/bind ${binding1.sessionId}`,
      timestampMs: Date.now(),
    });
    expect(bindings.get('telegram:999001')?.sessionId).toBe(binding1.sessionId);

    await gw.stop();
  });

  it('auto-allowlists WeChat QR scanner ownerUserId, emits wechat_qr SSE, and gates non-owner WeChat users', async () => {
    const root = makeTempDir();
    const { host, events, submitted } = createMockHost(root);
    const wxAdapter = createMockAdapter('wechat');

    let statusCalls = 0;
    const mockFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('get_bot_qrcode')) {
        return new Response(
          JSON.stringify({
            qrcode: 'qr_gw_1',
            qrcode_img_content: 'https://ilink.test/qr/qr_gw_1',
          }),
          { status: 200 },
        );
      }
      if (url.includes('get_qrcode_status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return new Response(JSON.stringify({ status: 'scaned' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            status: 'confirmed',
            bot_token: 'wx_tok_live',
            ilink_bot_id: 'bot_live@im.bot',
            baseurl: 'https://ilink.confirmed.test',
            ilink_user_id: 'owner_wx@im.wechat',
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const gw = createIMGateway(host, {
      adapters: { wechat: wxAdapter.adapter },
      fetchImpl: mockFetch,
    });
    await gw.start();

    const qrStart = await gw.startWechatQrLogin();
    expect(qrStart.qrUrl).toBe('https://ilink.test/qr/qr_gw_1');
    expect(qrStart.qrDataUrl).toMatch(/^data:image\/png;base64,/);

    // Wait for background QR poll to complete confirmation & auto-allowlisting
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'wechat_qr' && e.state === 'confirmed'),
      ).toBe(true);
    });

    expect(
      gw.getPairingState().allowlist.some(
        (a) => a.channel === 'wechat' && a.chatId === 'owner_wx@im.wechat',
      ),
    ).toBe(true);

    // Owner DM goes straight through without pairing challenge!
    await wxAdapter.emit({
      kind: 'message',
      channel: 'wechat',
      chatId: 'owner_wx@im.wechat',
      chatType: 'dm',
      senderId: 'owner_wx@im.wechat',
      externalMessageId: 'wx-owner-1',
      text: 'Hello from owner',
      timestampMs: Date.now(),
    });
    expect(submitted).toHaveLength(1);

    // Stranger WeChat user is STILL gated behind pairing!
    await wxAdapter.emit({
      kind: 'message',
      channel: 'wechat',
      chatId: 'stranger_wx@im.wechat',
      chatType: 'dm',
      senderId: 'stranger_wx@im.wechat',
      externalMessageId: 'wx-stranger-1',
      text: 'Hello from stranger',
      timestampMs: Date.now(),
    });
    expect(submitted).toHaveLength(1);
    expect(gw.getPairingState().pending.some((p) => p.chatId === 'stranger_wx@im.wechat')).toBe(
      true,
    );

    await gw.stop();
  });

  it('fans out mirror replies and finalizes live progress/stream handles BEFORE stopping adapters on shutdown', async () => {
    const root = makeTempDir();
    const { host } = createMockHost(root);
    const fsAdapter = createMockAdapter('feishu');
    const tgAdapter = createMockAdapter('telegram');
    const gw = createIMGateway(host, {
      adapters: { feishu: fsAdapter.adapter, telegram: tgAdapter.adapter },
    });
    await gw.start();

    const sess = host.createSession({ title: 'Mirrored' });
    host.upsertBinding({
      bindingKey: 'feishu:oc_mirror',
      channel: 'feishu',
      chatId: 'oc_mirror',
      chatType: 'group',
      chatName: 'Mirror Group',
      sessionId: sess.id,
      requireMention: true,
      conversationMode: 'chat',
      replyPolicy: 'mirror',
      enabled: true,
    });
    host.upsertBinding({
      bindingKey: 'telegram:tg_mirror',
      channel: 'telegram',
      chatId: 'tg_mirror',
      chatType: 'dm',
      chatName: 'Mirror TG',
      sessionId: sess.id,
      requireMention: false,
      conversationMode: 'chat',
      replyPolicy: 'mirror',
      enabled: true,
    });

    // Turn initiated from WebUI mirrors to BOTH linked channels!
    const observer = gw.createTurnObserver({
      sessionId: sess.id,
      sourceChannel: 'web',
    })!;
    observer.onStart({
      turnId: 't-mirror',
      sessionId: sess.id,
      runner: 'claude',
      startedAt: Date.now(),
      status: 'Running',
      thinkingText: '',
      tools: [],
    });

    observer.onText('In progress');

    // Trigger graceful shutdown while turn is still active
    await gw.stop();

    // Progress & stream MUST be finalized BEFORE adapter.stop()!
    const fsStopIdx = fsAdapter.lifecycleLog.indexOf('adapter.stop');
    const fsProgIdx = fsAdapter.lifecycleLog.indexOf('progress.finish:aborted');
    const fsStreamIdx = fsAdapter.lifecycleLog.indexOf('stream.abort');
    expect(fsProgIdx).toBeGreaterThanOrEqual(0);
    expect(fsStreamIdx).toBeGreaterThanOrEqual(0);
    expect(fsStopIdx).toBeGreaterThan(fsProgIdx);
    expect(fsStopIdx).toBeGreaterThan(fsStreamIdx);

    const tgStopIdx = tgAdapter.lifecycleLog.indexOf('adapter.stop');
    const tgStreamIdx = tgAdapter.lifecycleLog.indexOf('stream.abort');
    expect(tgStreamIdx).toBeGreaterThanOrEqual(0);
    expect(tgStopIdx).toBeGreaterThan(tgStreamIdx);
  });

  it('submits a Telegram group album as one message with every image', async () => {
    const root = makeTempDir();
    const { host, submitted } = createMockHost(root);
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void>>();
    const bot = {
      api: {
        getMe: async () => ({ id: 99, username: 'mybot' }),
        getFile: async (id: string) => ({ file_path: `${id}.jpg` }),
      },
      on: (filter: string, handler: (ctx: Record<string, unknown>) => Promise<void>) => {
        handlers.set(filter, handler);
      },
      start: async () => {},
      stop: async () => {},
    } as unknown as TelegramBotLike;
    const adapter = new TelegramAdapter(
      { botToken: '1:A' },
      { createBot: () => bot, downloadFile: async () => PNG_BYTES, albumQuietMs: 20 },
    );
    const gw = createIMGateway(host, { adapters: { telegram: adapter } });
    await gw.start();
    const { code } = await gw.generateOwnerPairingCode('telegram');
    const chat = { id: -42, type: 'supergroup', title: 'Eng' };
    const from = { id: 7, first_name: 'Bob' };
    await handlers.get('message:text')!({
      chat,
      from,
      message: { message_id: 1, date: 1, text: `/pair ${code}` },
    });

    for (let i = 0; i < 3; i++) {
      await handlers.get('message:photo')!({
        chat,
        from,
        message: {
          message_id: 10 + i,
          date: 2,
          media_group_id: 'album',
          photo: [{ file_id: `f${i}-N5AAM9BA`, file_unique_id: `u${i}` }],
          ...(i === 0
            ? {
                caption: '@mybot compare these',
                caption_entities: [{ type: 'mention', offset: 0, length: 6 }],
              }
            : {}),
        },
      });
    }
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 60));
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.attachments).toHaveLength(3);
    expect(new Set(submitted[0]?.attachments?.map((a) => a.path)).size).toBe(3);
    expect(submitted[0]?.content.match(/\[图片:/g)).toHaveLength(3);
    expect(submitted[0]?.content).toContain('compare these');
    expect(submitted[0]?.sourceMessageId).toBe('10:-42');
    await gw.stop();
  });

  it('deduplicates merged albums per message: full redelivery is dropped, partial keeps only new items', async () => {
    const root = makeTempDir();
    const { host, submitted } = createMockHost(root);
    const tg = createMockAdapter('telegram', { requiresPairing: false });
    const gw = createIMGateway(host, { adapters: { telegram: tg.adapter } });
    await gw.start();

    const part = (n: number, text?: string): InboundEvent => ({
      kind: 'message',
      channel: 'telegram',
      chatId: '-9',
      chatType: 'group',
      externalMessageId: `${n}:-9`,
      text,
      mentions: text ? [{ name: 'mybot', isBot: true }] : undefined,
      media: [{ kind: 'image', fileName: `p${n}.png`, download: async () => PNG_BYTES }],
      timestampMs: Date.now(),
    });
    const one = part(1, '@mybot look');

    await tg.emit(mergeInboundEvents([one, part(2)]));
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.attachments).toHaveLength(2);

    await tg.emit(mergeInboundEvents([one, part(2)]));
    expect(submitted).toHaveLength(1);

    // The already handled caption must not run again; the new photo still passes the mention gate.
    await tg.emit(mergeInboundEvents([one, part(2), part(3)]));
    expect(submitted).toHaveLength(2);
    expect(submitted[1]?.attachments?.map((a) => a.name)).toEqual(['p3.png']);
    expect(submitted[1]?.content).not.toContain('look');
    await gw.stop();
  });
});
