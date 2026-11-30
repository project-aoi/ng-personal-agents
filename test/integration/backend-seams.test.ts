import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ChannelId,
  IMChannelCapabilities,
  RunnerId,
  RunnerInfoDto,
  StreamEvent,
} from '../../src/shared/protocol.js';
import { createIMGateway } from '../../src/server/im/gateway.js';
import { resolveFeishuDomain } from '../../src/server/im/adapters/feishu.js';
import { extractOutboundImages, isBlockedSensitivePath } from '../../src/server/im/media.js';
import { OutboxWorker } from '../../src/server/im/outbox.js';
import type {
  IMChannelAdapter,
  IMHostServices,
  InboundEvent,
  LiveStreamHandle,
  OutboundTarget,
} from '../../src/server/im/types.js';
import { createDaemon, type DaemonInstance } from '../../src/server/main.js';
import type {
  AgentRunner,
  RunnerHandle,
  RunnerRegistryLike,
  TurnInput,
  TurnResult,
} from '../../src/server/runners/types.js';
import { assertPathWithin } from '../../src/server/security.js';
import { AppStore } from '../../src/server/db/store.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const tempDirs: string[] = [];
const daemons: DaemonInstance[] = [];

function makeTempDir(prefix = 'ngpa-seam-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

interface MockChannelSpy {
  adapter: IMChannelAdapter;
  sentTexts: Array<{ target: OutboundTarget; text: string; card?: Record<string, unknown> }>;
  streamFinishes: Array<{ target: OutboundTarget; text: string }>;
  emit: (event: InboundEvent) => Promise<void>;
  setConnected: (v: boolean) => void;
}

function createSpyAdapter(
  id: ChannelId,
  opts?: { liveStream?: boolean; requiresPairing?: boolean },
): MockChannelSpy {
  let connected = false;
  let onEvent: ((ev: InboundEvent) => Promise<void>) | null = null;
  const sentTexts: MockChannelSpy['sentTexts'] = [];
  const streamFinishes: MockChannelSpy['streamFinishes'] = [];

  const capabilities: IMChannelCapabilities = {
    markdown: id === 'feishu' ? 'card2' : id === 'telegram' ? 'html' : 'plain',
    maxTextLength: 4000,
    typing: false,
    threads: id === 'feishu',
    images: id === 'feishu' || id === 'telegram',
    files: id === 'feishu' || id === 'telegram',
    cards: id === 'feishu',
    liveStream: opts?.liveStream ?? id === 'feishu',
    liveProgress: false,
    requiresPairing: opts?.requiresPairing ?? id !== 'feishu',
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
      connected = false;
      onEvent = null;
    },
    isConnected: () => connected,
    async sendText(target, text, card) {
      sentTexts.push({ target, text, card });
      return `msg_${sentTexts.length}`;
    },
    startStream: capabilities.liveStream
      ? (target): LiveStreamHandle => ({
          pushText() {},
          async finish(finalText) {
            streamFinishes.push({ target, text: finalText });
            return { delivered: true, externalMessageId: `stream_${streamFinishes.length}` };
          },
          async abort() {},
        })
      : undefined,
  };

  return {
    adapter,
    sentTexts,
    streamFinishes,
    async emit(ev) {
      if (!onEvent) throw new Error(`Adapter ${id} not started`);
      await onEvent(ev);
    },
    setConnected(v) {
      connected = v;
    },
  };
}

/**
 * Helper to create a real daemon wired to a real `createIMGateway` with injectable mock adapters
 * and controllable mock runner registry.
 */
async function createRealSeamDaemon(opts: {
  dataDir: string;
  cwd: string;
  runnerRegistry: RunnerRegistryLike;
  adapters?: Partial<Record<ChannelId, IMChannelAdapter>>;
}): Promise<{ daemon: DaemonInstance; url: string }> {
  // Build daemon first with disableAutoIM, then attach real IMGateway using its real services
  // via createDaemon's `imGateway` DI or by constructing the IMHostServices backed by daemon's real store/secrets/coordinator.
  let gwRef: ReturnType<typeof createIMGateway> | null = null;
  const proxyGateway: ReturnType<typeof createIMGateway> = {
    start: () => gwRef!.start(),
    stop: () => gwRef!.stop(),
    getChannelStatuses: () => gwRef!.getChannelStatuses(),
    getChannelConfig: (ch) => gwRef!.getChannelConfig(ch),
    updateChannelConfig: (ch, cfg) => gwRef!.updateChannelConfig(ch, cfg),
    testChannel: (ch) => gwRef!.testChannel(ch),
    startWechatQrLogin: () => gwRef!.startWechatQrLogin(),
    getPairingState: () => gwRef!.getPairingState(),
    approvePairing: (code) => gwRef!.approvePairing(code),
    generateOwnerPairingCode: (ch) => gwRef!.generateOwnerPairingCode(ch),
    revokeAllowlist: (ch, chatId) => gwRef!.revokeAllowlist(ch, chatId),
    createTurnObserver: (o) => gwRef!.createTurnObserver(o),
    enqueueText: (t, text, sid) => gwRef!.enqueueText(t, text, sid),
    flushOutboxNow: () => gwRef!.flushOutboxNow(),
  };

  const daemon = await createDaemon({
    host: '127.0.0.1',
    port: 0,
    dataDir: opts.dataDir,
    defaultCwd: opts.cwd,
    runnerRegistry: opts.runnerRegistry,
    imGateway: proxyGateway,
    skipSignals: true,
    skipLockfile: true,
  });

  const host: IMHostServices = {
    dataDir: daemon.config.dataDir,
    getDefaultCwd: () => daemon.config.defaultCwd,
    getSecret: (k) => daemon.secrets.get(k),
    setSecret: (k, v) => daemon.secrets.set(k, v),
    getKv: (k) => daemon.store.getKv(k),
    setKv: (k, v) => daemon.store.setKv(k, v),
    claimInboundDedup: (ch, extId) => daemon.store.claimInboundDedup(ch, extId),
    listSessions: () =>
      daemon.store.listSessionRows({ archived: false }).map((row) =>
        daemon.store.toSessionDto(row, {
          activeTurnId: daemon.coordinator.getActiveTurnId(row.id),
        }),
      ),
    getSession: (id) => {
      const row = daemon.store.getSessionRow(id);
      return row
        ? daemon.store.toSessionDto(row, {
            activeTurnId: daemon.coordinator.getActiveTurnId(row.id),
          })
        : null;
    },
    createSession: (input) => {
      const row = daemon.store.createSession({
        title: input.title ?? 'IM Session',
        cwd: input.cwd ?? daemon.config.defaultCwd,
        runner: input.runner ?? 'claude',
        model: input.model,
        effort: input.effort,
      });
      daemon.transcripts.ensureSessionFile(row);
      daemon.transcripts.rebuildIndex();
      return daemon.store.toSessionDto(row);
    },
    updateSession: (id, patch) => {
      const prev = daemon.store.getSessionRow(id);
      if (!prev) return null;
      const updated = daemon.store.updateSession(id, patch);
      if (!updated) return null;
      void daemon.coordinator.onSessionUpdated(prev, updated);
      return daemon.store.toSessionDto(updated);
    },
    clearSessionContext: async (id) => (await daemon.coordinator.clearSessionContext(id)) !== null,
    getBinding: (k) => daemon.store.getBinding(k),
    listBindingsForSession: (sid) => daemon.store.listBindingsForSession(sid),
    listAllBindings: () => daemon.store.listAllBindings(),
    upsertBinding: (input) => daemon.store.upsertBinding(input),
    deleteBinding: (k) => daemon.store.deleteBinding(k),
    saveAttachmentBuffer: async () => {
      throw new Error('unused');
    },
    getSessionAttachmentsDir: (sid) => daemon.coordinator.getSessionAttachmentsDir(sid),
    listRunners: (o) => daemon.runnerRegistry.listAll(o),
    submitInboundMessage: async (input) => {
      const res = await daemon.coordinator.submitMessage({
        sessionId: input.sessionId,
        content: input.content,
        sourceChannel: input.sourceChannel,
        sourceChatId: input.sourceChatId,
        sourceMessageId: input.sourceMessageId,
        senderName: input.senderName,
        attachments: input.attachments,
        replyTarget: input.replyTarget,
      });
      return { messageId: res.message.id, action: res.action };
    },
    interruptSession: async (sid) => (await daemon.coordinator.interruptSession(sid)).interrupted,
    getAgentsMd: () => daemon.agentsMd.read(),
    updateAgentsMd: (content) => {
      const updated = daemon.agentsMd.write(content);
      daemon.bus.publish({ type: 'agents_md_updated', agentsMd: updated });
      return updated;
    },
    outbox: daemon.store.outbox,
    publishEvent: (ev) => {
      daemon.bus.publish(ev);
    },
  };

  gwRef = createIMGateway(host, {
    adapters: opts.adapters,
    outboxPollIntervalMs: 60_000, // Long poll interval so tests prove immediate flush/wake!
  });

  daemons.push(daemon);
  const { url } = await daemon.start();
  return { daemon, url };
}

function makeControllableRegistry(
  runImpl: (
    runner: RunnerId,
    input: TurnInput,
    ctx: { signal: AbortSignal; callIndex: number },
  ) => AsyncGenerator<StreamEvent, TurnResult, void>,
  opts?: {
    traexResolve?: AgentRunner['resolveModelSelection'];
    onHandleDisposed?: (runner: RunnerId) => void;
  },
) {
  const calls: Array<{ runner: RunnerId; input: TurnInput }> = [];

  const makeRunner = (id: RunnerId): AgentRunner => ({
    id,
    label: id.toUpperCase(),
    capabilities: {
      midTurnSteer: id !== 'agy',
      toolStreaming: 'fine',
      thinkingStreaming: true,
      usage: 'exact',
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      supportsBackendVariant: id === 'traex',
    },
    async checkHealth() {
      return { available: true, authenticated: true, version: '1.0', checkedAt: Date.now() };
    },
    async listModels() {
      if (id === 'traex') {
        return [
          { id: 'GPT-5.6-Sol', label: 'GPT-5.6-Sol', modelProvider: 'trae' },
          { id: 'gpt-5.6-sol', label: 'gpt-5.6-sol', modelProvider: 'openai' },
        ];
      }
      return [{ id: `${id}-default`, label: `${id} Default` }];
    },
    resolveModelSelection: id === 'traex' ? opts?.traexResolve : undefined,
    createHandle(): RunnerHandle {
      const fp: { runner: RunnerId; cwd: string; modelProvider?: string; backendVariant?: 'standard' | 'max' } = {
        runner: id,
        cwd: '',
      };
      return {
        get fingerprint() {
          return { ...fp };
        },
        async *runTurn(input, signal) {
          fp.cwd = input.cwd;
          fp.modelProvider = input.modelProvider;
          fp.backendVariant = input.backendVariant;
          const callIndex = calls.length;
          calls.push({ runner: id, input });
          return yield* runImpl(id, input, { signal, callIndex });
        },
        async abort() {},
        async dispose() {
          opts?.onHandleDisposed?.(id);
        },
      };
    },
  });

  const map = new Map<RunnerId, AgentRunner>([
    ['claude', makeRunner('claude')],
    ['codex', makeRunner('codex')],
    ['agy', makeRunner('agy')],
    ['traex', makeRunner('traex')],
  ]);

  const registry: RunnerRegistryLike = {
    get: (id) => map.get(id)!,
    async listAll(): Promise<RunnerInfoDto[]> {
      return Promise.all(
        [...map.values()].map(async (r) => ({
          id: r.id,
          label: r.label,
          capabilities: r.capabilities,
          health: await r.checkHealth(),
          models: await r.listModels(),
        })),
      );
    },
    async refresh(id) {
      const r = map.get(id)!;
      return {
        id: r.id,
        label: r.label,
        capabilities: r.capabilities,
        health: await r.checkHealth(),
        models: await r.listModels(),
      };
    },
    async disposeAll() {},
  };

  return { registry, calls };
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Backend Seam & Security Regression Suite', () => {
  it('preserves SecretStore credentials on PUT /api/im/channels/:channel with empty or masked secrets, and resolves Feishu apiDomain aliases', async () => {
    const dataDir = makeTempDir('ngpa-ch-data-');
    const cwd = makeTempDir('ngpa-ch-cwd-');
    const feishuSpy = createSpyAdapter('feishu');
    const tgSpy = createSpyAdapter('telegram');
    const qqSpy = createSpyAdapter('qq');
    const wxSpy = createSpyAdapter('wechat');

    const mock = makeControllableRegistry(async function* () {
      return { finalText: 'ok', aborted: false };
    });

    const { daemon, url } = await createRealSeamDaemon({
      dataDir,
      cwd,
      runnerRegistry: mock.registry,
      adapters: {
        feishu: feishuSpy.adapter,
        telegram: tgSpy.adapter,
        qq: qqSpy.adapter,
        wechat: wxSpy.adapter,
      },
    });

    // 1. Verify resolveFeishuDomain accepts both WebUI aliases ('feishu'/'lark') and OpenAPI hostnames
    expect(resolveFeishuDomain('feishu')).toBe(lark.Domain.Feishu);
    expect(resolveFeishuDomain('open.feishu.cn')).toBe(lark.Domain.Feishu);
    expect(resolveFeishuDomain('https://open.feishu.cn/')).toBe(lark.Domain.Feishu);
    expect(resolveFeishuDomain('lark')).toBe(lark.Domain.Lark);
    expect(resolveFeishuDomain('open.larksuite.com')).toBe(lark.Domain.Lark);
    expect(resolveFeishuDomain('open.larkoffice.com')).toBe(lark.Domain.Lark);
    expect(resolveFeishuDomain('custom.corp.internal')).toBe('https://custom.corp.internal');

    // 2. Save initial secrets for Feishu and Telegram
    const saveFeishu = await fetch(`${url}/api/im/channels/feishu`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        appId: 'cli_real_app',
        appSecret: 'sec_super_secret_987654',
        apiDomain: 'lark',
        streamingCard: false,
        replyThreadingMode: 'agent',
      }),
    });
    expect(saveFeishu.status).toBe(200);

    const getFeishu = (await (
      await fetch(`${url}/api/im/channels/feishu`)
    ).json()) as { config: Record<string, unknown> };
    expect(getFeishu.config.appId).toBe('cli_real_app');
    expect(getFeishu.config.appSecret).toBe(''); // Plaintext NEVER leaked!
    expect(getFeishu.config.hasAppSecret).toBe(true);
    expect(getFeishu.config.appSecretMasked).toBe('sec_***7654');
    expect(getFeishu.config.apiDomain).toBe('lark');
    expect(getFeishu.config.streamingCard).toBe(false);
    expect(getFeishu.config.replyThreadingMode).toBe('agent');

    // 3. Re-save with empty secret -> SecretStore MUST preserve original secret!
    await fetch(`${url}/api/im/channels/feishu`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        appId: 'cli_real_app',
        appSecret: '',
        apiDomain: 'feishu',
        streamingCard: true,
      }),
    });
    expect(daemon.secrets.get<{ appSecret: string }>('im:feishu')?.appSecret).toBe(
      'sec_super_secret_987654',
    );

    // 4. Re-save echoing back the masked preview ('sec_***7654') or generic '***' -> MUST NOT overwrite secret!
    for (const maskedSecret of ['sec_***7654', '***', '••••••••']) {
      await fetch(`${url}/api/im/channels/feishu`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          appId: 'cli_real_app',
          appSecret: maskedSecret,
        }),
      });
      expect(daemon.secrets.get<{ appSecret: string }>('im:feishu')?.appSecret).toBe(
        'sec_super_secret_987654',
      );
    }

    // 5. Same check for Telegram botToken & proxyUrl/liveStream
    await fetch(`${url}/api/im/channels/telegram`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        botToken: '123456:AABBCCDDEEFF_TOKEN',
        proxyUrl: 'http://127.0.0.1:7890',
        liveStream: false,
      }),
    });
    const getTg = (await (
      await fetch(`${url}/api/im/channels/telegram`)
    ).json()) as { config: Record<string, unknown> };
    expect(getTg.config.botToken).toBe('');
    expect(getTg.config.hasBotToken).toBe(true);
    expect(getTg.config.proxyUrl).toBe('http://127.0.0.1:7890');
    expect(getTg.config.liveStream).toBe(false);

    await fetch(`${url}/api/im/channels/telegram`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        botToken: getTg.config.botTokenMasked,
        liveStream: true,
      }),
    });
    expect(daemon.secrets.get<{ botToken: string }>('im:telegram')?.botToken).toBe(
      '123456:AABBCCDDEEFF_TOKEN',
    );
  });

  it('handles URL-encoded colons and percent characters in bindings & allowlist routes without double-decoding 500s', async () => {
    const dataDir = makeTempDir('ngpa-enc-data-');
    const cwd = makeTempDir('ngpa-enc-cwd-');
    const qqSpy = createSpyAdapter('qq');
    const wxSpy = createSpyAdapter('wechat');

    const mock = makeControllableRegistry(async function* () {
      return { finalText: 'ok', aborted: false };
    });

    const { daemon, url } = await createRealSeamDaemon({
      dataDir,
      cwd,
      runnerRegistry: mock.registry,
      adapters: { qq: qqSpy.adapter, wechat: wxSpy.adapter },
    });

    const sess = daemon.store.createSession({ title: 'QQ Route', cwd, runner: 'claude' });

    // 1. Create QQ group binding (`bindingKey = "qq:group:grp_abc123"`)
    const createRes = await fetch(`${url}/api/im/bindings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'qq',
        chatId: 'group:grp_abc123',
        chatType: 'group',
        chatName: 'Ops Group',
        sessionId: sess.id,
      }),
    });
    expect(createRes.status).toBe(201);
    const { binding } = (await createRes.json()) as { binding: { bindingKey: string } };
    expect(binding.bindingKey).toBe('qq:group:grp_abc123');

    // 2. PATCH with URL-encoded colons (%3A)
    const patchRes = await fetch(
      `${url}/api/im/bindings/${encodeURIComponent('qq:group:grp_abc123')}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ replyPolicy: 'mirror', requireMention: false }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      binding: { replyPolicy: string; requireMention: boolean };
    };
    expect(patched.binding.replyPolicy).toBe('mirror');
    expect(patched.binding.requireMention).toBe(false);

    // 3. DELETE with URL-encoded colons (%3A)
    const delBindRes = await fetch(
      `${url}/api/im/bindings/${encodeURIComponent('qq:group:grp_abc123')}`,
      { method: 'DELETE' },
    );
    expect(delBindRes.status).toBe(200);
    expect(daemon.store.getBinding('qq:group:grp_abc123')).toBeNull();

    // 4. Malformed percent sequence in route param returns 404 (NEVER crashes with URIError 500)
    const badPctRes = await fetch(`${url}/api/im/bindings/qq%ZZbad`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(badPctRes.status).toBe(404);

    // 5. Pair & revoke QQ `c2c:openid_1`, QQ `group:openid_2`, and a chatId containing literal `%`!
    const qqCode1 = await daemon.imGateway!.generateOwnerPairingCode('qq');
    await qqSpy.emit({
      kind: 'message',
      channel: 'qq',
      chatId: 'c2c:openid_1',
      chatType: 'dm',
      externalMessageId: 'qq_m1',
      text: `/pair ${qqCode1.code}`,
      timestampMs: Date.now(),
    });
    const qqCode2 = await daemon.imGateway!.generateOwnerPairingCode('qq');
    await qqSpy.emit({
      kind: 'message',
      channel: 'qq',
      chatId: 'group:openid_2',
      chatType: 'group',
      externalMessageId: 'qq_m2',
      text: `/pair ${qqCode2.code}`,
      mentions: [{ isBot: true }],
      timestampMs: Date.now(),
    });
    const wxCode = await daemon.imGateway!.generateOwnerPairingCode('wechat');
    await wxSpy.emit({
      kind: 'message',
      channel: 'wechat',
      chatId: 'wx%100@im.wechat',
      chatType: 'dm',
      externalMessageId: 'wx_m1',
      text: `/pair ${wxCode.code}`,
      timestampMs: Date.now(),
    });

    for (const [ch, chatId] of [
      ['qq', 'c2c:openid_1'],
      ['qq', 'group:openid_2'],
      ['wechat', 'wx%100@im.wechat'],
    ] as const) {
      const revokeRes = await fetch(
        `${url}/api/im/pairing/allowlist/${ch}/${encodeURIComponent(chatId)}`,
        { method: 'DELETE' },
      );
      expect(revokeRes.status).toBe(200);
    }
    expect(daemon.imGateway!.getPairingState().allowlist).toHaveLength(0);
  });

  it('mirrors WebUI replies to IM bindings with replyPolicy="mirror", delivers Cron notifyBindingKey even when queued, and avoids duplicate Feishu topic mirrors', async () => {
    const dataDir = makeTempDir('ngpa-mirror-data-');
    const cwd = makeTempDir('ngpa-mirror-cwd-');
    const feishuSpy = createSpyAdapter('feishu', { liveStream: true, requiresPairing: false });
    const qqSpy = createSpyAdapter('qq', { liveStream: false, requiresPairing: false });

    let releaseSlowTurn: (() => void) | null = null;
    const mock = makeControllableRegistry(async function* (_runner, input) {
      if (input.prompt.includes('HOLD_TURN')) {
        await new Promise<void>((resolve) => {
          releaseSlowTurn = resolve;
        });
      }
      const reply = `Reply for: ${input.prompt}`;
      yield { type: 'text_delta', text: reply };
      return { finalText: reply, aborted: false };
    });

    const { daemon, url } = await createRealSeamDaemon({
      dataDir,
      cwd,
      runnerRegistry: mock.registry,
      adapters: { feishu: feishuSpy.adapter, qq: qqSpy.adapter },
    });

    // 1. Web -> IM mirror fan-out
    const sess = daemon.store.createSession({ title: 'Mirrored Session', cwd, runner: 'claude' });
    daemon.store.upsertBinding({
      bindingKey: 'feishu:oc_mirror_1',
      channel: 'feishu',
      chatId: 'oc_mirror_1',
      chatType: 'group',
      sessionId: sess.id,
      replyPolicy: 'mirror',
      enabled: true,
    });
    daemon.store.upsertBinding({
      bindingKey: 'qq:group:mirror_grp',
      channel: 'qq',
      chatId: 'group:mirror_grp',
      chatType: 'group',
      sessionId: sess.id,
      replyPolicy: 'mirror',
      enabled: true,
    });

    const webSend = await fetch(`${url}/api/sessions/${sess.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hello from web' }),
    });
    expect(webSend.status).toBe(200);

    await waitUntil(
      () =>
        feishuSpy.streamFinishes.length === 1 &&
        qqSpy.sentTexts.length === 1,
    );
    expect(feishuSpy.streamFinishes[0]?.text).toContain('hello from web');
    expect(qqSpy.sentTexts[0]?.target.chatId).toBe('group:mirror_grp');
    expect(qqSpy.sentTexts[0]?.text).toContain('hello from web');

    // 2. Feishu topic origin turn with replyPolicy='mirror' MUST NOT duplicate to top-level chat!
    const topicSess = daemon.store.createSession({ title: 'Topic Session', cwd, runner: 'claude' });
    daemon.store.upsertBinding({
      bindingKey: 'feishu:oc_team:topic:omt_42',
      channel: 'feishu',
      chatId: 'oc_team',
      chatType: 'group',
      sessionId: topicSess.id,
      conversationMode: 'thread',
      replyPolicy: 'mirror',
      requireMention: false,
      enabled: true,
    });
    feishuSpy.streamFinishes.length = 0;
    await feishuSpy.emit({
      kind: 'message',
      channel: 'feishu',
      chatId: 'oc_team',
      chatType: 'group',
      externalMessageId: 'om_topic_in_1',
      text: 'topic message',
      thread: { threadId: 'omt_42' },
      timestampMs: Date.now(),
    });
    await waitUntil(() => daemon.coordinator.getActiveTurnCount() === 0 && feishuSpy.streamFinishes.length >= 1);
    await new Promise((r) => setTimeout(r, 40));
    expect(feishuSpy.streamFinishes).toHaveLength(1);
    expect(feishuSpy.streamFinishes[0]?.target.threadId).toBe('omt_42');

    // 3. Cron notifyBindingKey -> IM delivery (both when idle AND when queued behind an active turn!)
    const cronSess = daemon.store.createSession({ title: 'Cron Session', cwd, runner: 'claude' });
    daemon.store.upsertBinding({
      bindingKey: 'qq:group:ops_alerts',
      channel: 'qq',
      chatId: 'group:ops_alerts',
      chatType: 'group',
      sessionId: cronSess.id,
      replyPolicy: 'origin', // NOT mirror — delivery MUST happen via notifyBindingKey!
      enabled: true,
    });
    const cronCreate = await fetch(`${url}/api/cron`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'HealthCheck',
        sessionId: cronSess.id,
        scheduleType: 'cron',
        scheduleExpr: '0 9 * * *',
        prompt: 'check disk space',
        notifyBindingKey: 'qq:group:ops_alerts',
      }),
    });
    expect(cronCreate.status).toBe(201);
    const { job } = (await cronCreate.json()) as { job: { id: string } };

    // 3a. Busy session: hold a Web turn active, then trigger a silent-capable Cron (queued in memory)
    qqSpy.sentTexts.length = 0;
    await fetch(`${url}/api/sessions/${cronSess.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'HOLD_TURN web work' }),
    });
    await waitUntil(() => releaseSlowTurn !== null);

    const runWhileBusy = await fetch(`${url}/api/cron/${job.id}/run`, { method: 'POST' });
    expect(runWhileBusy.status).toBe(200);
    // No candidate row is visible while the Web turn holds the session. Draining below proves it was queued.
    expect(daemon.store.listQueuedMessages(cronSess.id)).toHaveLength(0);
    expect(qqSpy.sentTexts).toHaveLength(0);

    // Release Web turn -> queued Cron turn drains and MUST deliver reply to `qq:group:ops_alerts`!
    releaseSlowTurn!();
    await waitUntil(() => qqSpy.sentTexts.length === 1);
    expect(qqSpy.sentTexts[0]?.target.chatId).toBe('group:ops_alerts');
    expect(qqSpy.sentTexts[0]?.text).toContain('check disk space');

    // 3b. PATCH /api/cron/:id rejects enabling a past 'once' timestamp
    const onceRes = await fetch(`${url}/api/cron`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'DisabledOnce',
        sessionId: cronSess.id,
        scheduleType: 'once',
        scheduleExpr: '2020-01-01T00:00:00Z',
        prompt: 'past',
        enabled: false,
      }),
    });
    expect(onceRes.status).toBe(201);
    const { job: onceJob } = (await onceRes.json()) as { job: { id: string; allowSilent: boolean } };
    expect(onceJob.allowSilent).toBe(false);
    const enablePast = await fetch(`${url}/api/cron/${onceJob.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enablePast.status).toBe(400);
  });

  it('handles TraeX resolveModelSelection (dropProviderSession + warm handle dispose + persistent repair), AGY sessionReset, and Claude tool_progress inputSummary cleanly', async () => {
    const dataDir = makeTempDir('ngpa-runner-seam-data-');
    const cwd = makeTempDir('ngpa-runner-seam-cwd-');
    const disposedRunners: RunnerId[] = [];
    let agyTurnNum = 0;

    const mock = makeControllableRegistry(
      async function* (runner, input, ctx) {
        if (runner === 'claude') {
          yield { type: 'init', providerSessionId: 'claude-psid-1', model: 'sonnet' };
          yield { type: 'tool_start', toolUseId: 'tu_1', toolName: 'Bash' };
          yield {
            type: 'tool_progress',
            toolUseId: 'tu_1',
            toolName: 'Bash',
            summary: 'git status',
          };
          yield {
            type: 'tool_end',
            toolUseId: 'tu_1',
            toolName: 'Bash',
            outputSummary: 'clean tree',
            isError: false,
          };
          yield { type: 'text_delta', text: 'done' };
          return { finalText: 'done', providerSessionId: 'claude-psid-1', aborted: false };
        }
        if (runner === 'traex') {
          const thrId = input.providerSessionId ?? `trae-thr-${ctx.callIndex}`;
          yield { type: 'init', providerSessionId: thrId, model: input.model };
          yield { type: 'text_delta', text: `traex:${input.model}:${input.modelProvider}` };
          return {
            finalText: `traex:${input.model}:${input.modelProvider}`,
            providerSessionId: thrId,
            aborted: false,
          };
        }
        if (runner === 'agy') {
          agyTurnNum += 1;
          if (agyTurnNum === 1) {
            // Simulate AGY silently resetting stale conversation to a brand-new conversation ID
            return {
              finalText: 'agy-after-reset',
              providerSessionId: 'agy-conv-fresh-2',
              sessionReset: true,
              aborted: false,
            };
          }
          if (agyTurnNum === 2) {
            return {
              finalText: 'agy-normal-resumed',
              providerSessionId: input.providerSessionId,
              aborted: false,
            };
          }
          // Turn 3: simulate sessionReset with NO new providerSessionId -> must clear stale entry!
          return {
            finalText: 'agy-reset-no-id',
            providerSessionId: undefined,
            sessionReset: true,
            aborted: false,
          };
        }
        return { finalText: 'ok', aborted: false };
      },
      {
        traexResolve: async (sel) => {
          if (sel.model === 'gpt-5.6-sol' && sel.modelProvider === 'openai') {
            return {
              model: 'GPT-5.6-Sol',
              modelProvider: 'trae',
              dropProviderSession: true,
            };
          }
          return {
            model: sel.model,
            modelProvider: sel.modelProvider,
            dropProviderSession: false,
          };
        },
        onHandleDisposed: (r) => disposedRunners.push(r),
      },
    );

    const { daemon } = await createRealSeamDaemon({
      dataDir,
      cwd,
      runnerRegistry: mock.registry,
    });

    // 1. TraeX legacy selection repair
    const traexSess = daemon.store.createSession({
      title: 'TraeX Legacy',
      cwd,
      runner: 'traex',
      model: 'gpt-5.6-sol',
      modelProvider: 'openai',
    });
    daemon.store.setRunnerSession(traexSess.id, 'traex', {
      sessionId: 'stale-openai-thread',
      lastMsgSeq: 1,
    });

    await daemon.coordinator.submitMessage({
      sessionId: traexSess.id,
      content: 'turn 1 on traex',
      sourceChannel: 'web',
    });
    await waitUntil(() => daemon.coordinator.getActiveTurnCount() === 0 && mock.calls.length === 1);

    // Turn 1 dropped stale thread and switched to repaired model/provider
    expect(mock.calls[0]?.input.providerSessionId).toBeUndefined();
    expect(mock.calls[0]?.input.model).toBe('GPT-5.6-Sol');
    expect(mock.calls[0]?.input.modelProvider).toBe('trae');

    // Repaired model/provider MUST be persisted in SQLite so Turn 2 keeps its new thread!
    const refreshedTraex = daemon.store.getSessionRow(traexSess.id)!;
    expect(refreshedTraex.model).toBe('GPT-5.6-Sol');
    expect(refreshedTraex.model_provider).toBe('trae');
    const savedTraexThread = daemon.store.getRunnerSessions(traexSess.id).traex?.sessionId;
    expect(savedTraexThread).toBe('trae-thr-0');

    // Turn 2 resumes the new thread without dropping it!
    await daemon.coordinator.submitMessage({
      sessionId: traexSess.id,
      content: 'turn 2 on traex',
      sourceChannel: 'web',
    });
    await waitUntil(() => daemon.coordinator.getActiveTurnCount() === 0 && mock.calls.length === 2);
    expect(mock.calls[1]?.input.providerSessionId).toBe('trae-thr-0');

    // Now simulate a warm handle already alive when selection switches back to a legacy provider that triggers dropProviderSession:
    daemon.store.updateSession(traexSess.id, {
      model: 'gpt-5.6-sol',
      modelProvider: 'openai',
    });
    await daemon.coordinator.submitMessage({
      sessionId: traexSess.id,
      content: 'turn 3 triggers warm dispose',
      sourceChannel: 'web',
    });
    await waitUntil(() => daemon.coordinator.getActiveTurnCount() === 0 && mock.calls.length === 3);
    expect(disposedRunners).toContain('traex');
    expect(mock.calls[2]?.input.providerSessionId).toBeUndefined();

    // 1b. Claude tool_progress summary populates TurnTrace.tools[].inputSummary and survives tool_end
    const claudeSess = daemon.store.createSession({
      title: 'Claude Tool Trace',
      cwd,
      runner: 'claude',
    });
    await daemon.coordinator.submitMessage({
      sessionId: claudeSess.id,
      content: 'check git status',
      sourceChannel: 'web',
    });
    await waitUntil(() => daemon.coordinator.getActiveTurnCount() === 0 && mock.calls.length === 4);
    const claudeHistory = daemon.store.listMessages(claudeSess.id, { limit: 10 });
    const asstMsg = claudeHistory.messages.find((m) => m.role === 'assistant');
    expect(asstMsg?.trace?.tools[0]?.inputSummary).toBe('git status');
    expect(asstMsg?.trace?.tools[0]?.outputSummary).toBe('clean tree');

    // 2. AGY sessionReset handling
    const agySess = daemon.store.createSession({
      title: 'AGY Reset',
      cwd,
      runner: 'agy',
    });
    // Seed an earlier finalized turn + stale AGY conversation ID
    const oldUser = daemon.store.insertMessage({
      sessionId: agySess.id,
      role: 'user',
      status: 'done',
      sourceChannel: 'web',
      content: 'earlier memory before reset',
    });
    const oldAsst = daemon.store.insertMessage({
      sessionId: agySess.id,
      role: 'assistant',
      status: 'done',
      sourceChannel: 'web',
      content: 'earlier reply',
    });
    daemon.store.setRunnerSession(agySess.id, 'agy', {
      sessionId: 'agy-stale-1',
      lastMsgSeq: oldAsst.seq,
    });
    expect(oldUser.seq).toBeGreaterThan(0);

    // AGY Turn 1 resets stale-1 -> fresh-2
    await daemon.coordinator.submitMessage({
      sessionId: agySess.id,
      content: 'agy turn 1',
      sourceChannel: 'web',
    });
    await waitUntil(() => daemon.coordinator.getActiveTurnCount() === 0 && agyTurnNum === 1);

    const afterResetEntry = daemon.store.getRunnerSessions(agySess.id).agy;
    expect(afterResetEntry?.sessionId).toBe('agy-conv-fresh-2');
    // lastMsgSeq reset to context_reset_seq (0) so Turn 2 bridges prior transcript history!
    expect(afterResetEntry?.lastMsgSeq).toBe(0);

    // AGY Turn 2 uses fresh-2 AND gets context bridge!
    await daemon.coordinator.submitMessage({
      sessionId: agySess.id,
      content: 'agy turn 2',
      sourceChannel: 'web',
    });
    await waitUntil(() => daemon.coordinator.getActiveTurnCount() === 0 && agyTurnNum === 2);
    const agyTurn2Call = mock.calls[mock.calls.length - 1]!;
    expect(agyTurn2Call.input.providerSessionId).toBe('agy-conv-fresh-2');
    expect(agyTurn2Call.input.prompt).toContain('[Context bridge:');

    // AGY Turn 3 returns sessionReset: true without a new ID -> clears runner session entry cleanly!
    await daemon.coordinator.submitMessage({
      sessionId: agySess.id,
      content: 'agy turn 3',
      sourceChannel: 'web',
    });
    await waitUntil(() => daemon.coordinator.getActiveTurnCount() === 0 && agyTurnNum === 3);
    expect(daemon.store.getRunnerSessions(agySess.id).agy).toBeUndefined();
  });

  it('aligns real SQLite OutboxStore attempts with OutboxWorker backoff and immediately flushes on POST /api/im/outbox/:id/retry', async () => {
    // 1. Direct seam test: real SQLite OutboxStore + OutboxWorker backoff indexing
    const dbDir = makeTempDir('ngpa-ob-db-');
    const store = new AppStore(path.join(dbDir, 'ngpa.db'));
    let clock = 100_000;
    let sendAttempt = 0;

    try {
      const flakyAdapter: IMChannelAdapter = {
        id: 'qq',
        label: 'QQ',
        capabilities: {
          markdown: 'plain',
          maxTextLength: 5000,
          typing: false,
          threads: false,
          images: false,
          files: false,
          cards: false,
          liveStream: false,
          liveProgress: false,
          requiresPairing: true,
        },
        async start() {},
        async stop() {},
        isConnected: () => true,
        async sendText() {
          sendAttempt += 1;
          const err = new Error('503 temporary') as Error & { status: number };
          err.status = 503;
          throw err;
        },
      };

      const rec = store.outbox.enqueue({
        channel: 'qq',
        targetKey: 'qq:group:retry_test',
        payload: { target: { channel: 'qq', chatId: 'group:retry_test' }, kind: 'text', text: 'ping' },
      });

      const worker = new OutboxWorker({
        store: store.outbox,
        getAdapter: () => flakyAdapter,
        retryDelaysMs: [1_000, 5_000],
        now: () => clock,
      });

      // Attempt 1 fails -> MUST use retryDelaysMs[0] (1000ms), NOT skip to 5000ms!
      await worker.flushOnce();
      let row = store.outbox.list(undefined, 10).find((r) => r.id === rec.id)!;
      expect(row.status).toBe('pending');
      expect(row.attempts).toBe(1);
      expect(row.nextAttemptAt).toBe(101_000);

      // Force next_attempt_at <= Date.now() (since SQLite claimReady checks Date.now())
      store.db.prepare('UPDATE im_outbox SET next_attempt_at = 0 WHERE id = ?').run(rec.id);

      // Attempt 2 fails -> MUST use retryDelaysMs[1] (5000ms)
      await worker.flushOnce();
      row = store.outbox.list(undefined, 10).find((r) => r.id === rec.id)!;
      expect(row.status).toBe('pending');
      expect(row.attempts).toBe(2);
      expect(row.nextAttemptAt).toBe(105_000);

      // Attempt 3 fails -> exhausts both retry delays -> marked 'failed'!
      store.db.prepare('UPDATE im_outbox SET next_attempt_at = 0 WHERE id = ?').run(rec.id);
      await worker.flushOnce();
      row = store.outbox.list(undefined, 10).find((r) => r.id === rec.id)!;
      expect(row.status).toBe('failed');
      expect(row.attempts).toBe(3);
      expect(sendAttempt).toBe(3);
    } finally {
      store.checkpointAndClose();
    }

    // 2. HTTP seam test: POST /api/im/outbox/:id/retry triggers immediate flushOutboxNow()!
    const dataDir = makeTempDir('ngpa-ob-http-data-');
    const cwd = makeTempDir('ngpa-ob-http-cwd-');
    const qqSpy = createSpyAdapter('qq', { liveStream: false, requiresPairing: false });
    const mock = makeControllableRegistry(async function* () {
      return { finalText: 'ok', aborted: false };
    });

    const { daemon, url } = await createRealSeamDaemon({
      dataDir,
      cwd,
      runnerRegistry: mock.registry,
      adapters: { qq: qqSpy.adapter },
    });

    const failedRec = daemon.store.outbox.enqueue({
      channel: 'qq',
      targetKey: 'qq:group:ops',
      payload: {
        target: { channel: 'qq', chatId: 'group:ops' },
        kind: 'text',
        text: 'retry me promptly',
      },
    });
    daemon.store.outbox.markFailed(failedRec.id, 'transient network blip');

    const t0 = Date.now();
    const retryRes = await fetch(`${url}/api/im/outbox/${encodeURIComponent(failedRec.id)}/retry`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(200);

    // Poll interval is 60s, so delivery in <1s proves flushOutboxNow() fired immediately!
    await waitUntil(() => qqSpy.sentTexts.some((m) => m.text === 'retry me promptly'), 2000);
    expect(Date.now() - t0).toBeLessThan(2000);
    const updated = daemon.store.outbox.list('sent', 10).find((r) => r.id === failedRec.id);
    expect(updated?.status).toBe('sent');
  });

  it('executes Web slash commands cleanly, clears stale runner overrides on switch, and deletes running sessions with queued turns safely without touching cwd', async () => {
    const dataDir = makeTempDir('ngpa-del-data-');
    const cwd = makeTempDir('ngpa-del-cwd-');
    const sentinelFile = path.join(cwd, 'user-project-file.txt');
    fs.writeFileSync(sentinelFile, 'NEVER DELETE THIS');

    let turnStarted = false;
    let turnAborted = false;
    const mock = makeControllableRegistry(async function* (_runner, _input, ctx) {
      turnStarted = true;
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) {
          turnAborted = true;
          resolve();
          return;
        }
        ctx.signal.addEventListener(
          'abort',
          () => {
            turnAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      return { finalText: 'partial', aborted: true };
    });

    const { daemon, url } = await createRealSeamDaemon({
      dataDir,
      cwd,
      runnerRegistry: mock.registry,
    });

    const sess = daemon.store.createSession({
      title: 'Slash & Delete',
      cwd,
      runner: 'traex',
      model: 'GPT-5.6-Sol',
      modelProvider: 'trae',
      backendVariant: 'max',
    });
    const transcriptAbs = daemon.transcripts.ensureSessionFile(sess);
    daemon.transcripts.rebuildIndex();
    expect(fs.existsSync(transcriptAbs)).toBe(true);

    // 1. Web slash commands: /effort validation, /model runner switch clears stale provider/variant, /new creates session
    const badEffort = (await (
      await fetch(`${url}/api/sessions/${sess.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '/effort banana' }),
      })
    ).json()) as { action: string; commandReply: string };
    expect(badEffort.action).toBe('command');
    expect(badEffort.commandReply).toContain('Invalid effort');
    expect(daemon.store.getSessionRow(sess.id)?.effort).toBeNull();

    const switchModel = (await (
      await fetch(`${url}/api/sessions/${sess.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '/model codex' }),
      })
    ).json()) as { action: string; commandReply: string };
    expect(switchModel.action).toBe('command');
    const afterSwitch = daemon.store.getSessionRow(sess.id)!;
    expect(afterSwitch.runner).toBe('codex');
    expect(afterSwitch.model).toBeNull();
    expect(afterSwitch.model_provider).toBeNull();
    expect(afterSwitch.backend_variant).toBeNull();

    const newCmd = (await (
      await fetch(`${url}/api/sessions/${sess.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '/new Side Exploration' }),
      })
    ).json()) as { action: string; commandReply: string };
    expect(newCmd.action).toBe('command');
    expect(newCmd.commandReply).toContain('Side Exploration');
    expect(mock.calls).toHaveLength(0); // Slash commands NEVER invoked the runner!

    // 2. Start active turn AND enqueue a follow-up message, then DELETE the session while running!
    const startRes = await fetch(`${url}/api/sessions/${sess.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'long running task' }),
    });
    expect(startRes.status).toBe(200);
    await waitUntil(() => turnStarted);

    const queuedRes = await fetch(`${url}/api/sessions/${sess.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'queued msg that must NOT run on delete', mode: 'queue' }),
    });
    expect(((await queuedRes.json()) as { action: string }).action).toBe('queued');

    const delRes = await fetch(`${url}/api/sessions/${sess.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);

    // Active turn aborted cleanly, queued msg NEVER started a 2nd turn!
    expect(turnAborted).toBe(true);
    expect(mock.calls).toHaveLength(1);
    expect(daemon.coordinator.getActiveTurnCount()).toBe(0);
    expect(daemon.store.getSessionRow(sess.id)).toBeNull();

    // User's workspace cwd is 100% untouched (P-SAFE-1)!
    expect(fs.existsSync(sentinelFile)).toBe(true);
    expect(fs.readFileSync(sentinelFile, 'utf-8')).toBe('NEVER DELETE THIS');

    // Associated transcript file removed cleanly and INDEX.md rebuilt without ENOENT!
    expect(fs.existsSync(transcriptAbs)).toBe(false);
    const indexContent = fs.readFileSync(
      path.join(daemon.config.transcriptsDir, 'INDEX.md'),
      'utf-8',
    );
    expect(indexContent).not.toContain(sess.id);
  });

  it('enforces path traversal, symlink, dangling-symlink, sensitive-file, and spoofed-image protections across HTTP & IM media', async () => {
    const dataDir = makeTempDir('ngpa-sec-seam-data-');
    const cwd = makeTempDir('ngpa-sec-seam-cwd-');
    const outside = makeTempDir('ngpa-sec-seam-outside-');
    fs.writeFileSync(path.join(outside, 'secret.png'), PNG_MAGIC);

    // 1. assertPathWithin supports nonexistent baseDir under a symlinked parent (macOS /var -> /private/var case)
    const realParent = makeTempDir('ngpa-real-parent-');
    const symLinkParentRoot = makeTempDir('ngpa-sym-parent-');
    const symParent = path.join(symLinkParentRoot, 'linked-data');
    fs.symlinkSync(realParent, symParent);
    const nonexistentSessionRoot = path.join(symParent, 'attachments', 'sess_new');
    const allowedWritePath = assertPathWithin(
      nonexistentSessionRoot,
      path.join(nonexistentSessionRoot, '2026-11-20', 'att_1-pic.png'),
    );
    expect(allowedWritePath.startsWith(fs.realpathSync(realParent))).toBe(true);

    // 2. assertPathWithin blocks dangling symlinks pointing outside baseDir!
    const existingBase = makeTempDir('ngpa-dangling-base-');
    const danglingLink = path.join(existingBase, 'evil-link');
    fs.symlinkSync(path.join(outside, 'does-not-exist-yet.txt'), danglingLink);
    expect(() => assertPathWithin(existingBase, danglingLink)).toThrow(/Symlink/);

    // 3. HTTP security checks
    const mock = makeControllableRegistry(async function* () {
      return { finalText: 'ok', aborted: false };
    });
    const { daemon, url } = await createRealSeamDaemon({
      dataDir,
      cwd,
      runnerRegistry: mock.registry,
    });
    const sess = daemon.store.createSession({ title: 'Sec', cwd, runner: 'claude' });

    // 3a. /api/fs/dirs blocks sensitive dirs (.ssh, .aws) and null bytes
    const fakeSsh = path.join(cwd, '.ssh');
    fs.mkdirSync(fakeSsh, { recursive: true });
    const sshRes = await fetch(`${url}/api/fs/dirs?path=${encodeURIComponent(fakeSsh)}`);
    expect(sshRes.status).toBe(403);

    const nullRes = await fetch(`${url}/api/fs/dirs?path=${encodeURIComponent('/tmp/a\0b')}`);
    expect(nullRes.status).toBe(400);

    // 3b. Spoofed `.png` containing HTML/JS is NOT trusted as image/png and is forced as download!
    const spoofForm = new FormData();
    spoofForm.append(
      'files',
      new Blob([Buffer.from('<html><script>alert(1)</script></html>')], { type: 'image/png' }),
      'spoof.png',
    );
    const upRes = await fetch(`${url}/api/sessions/${sess.id}/attachments`, {
      method: 'POST',
      body: spoofForm,
    });
    expect(upRes.status).toBe(201);
    const { attachments } = (await upRes.json()) as {
      attachments: Array<{ url: string; mimeType: string; isImage: boolean }>;
    };
    expect(attachments[0]?.isImage).toBe(false);
    expect(attachments[0]?.mimeType).toBe('application/octet-stream');

    const serveSpoof = await fetch(`${url}${attachments[0]!.url}`);
    expect(serveSpoof.status).toBe(200);
    expect(serveSpoof.headers.get('content-disposition')).toContain('attachment');
    expect(serveSpoof.headers.get('x-content-type-options')).toBe('nosniff');

    // 3c. Symlink escape placed inside attachments dir is blocked with 400
    const attDateDir = path.join(daemon.config.attachmentsDir, sess.id, '2026-11-20');
    fs.mkdirSync(attDateDir, { recursive: true });
    fs.symlinkSync(path.join(outside, 'secret.png'), path.join(attDateDir, 'escape.png'));
    const escapeServe = await fetch(
      `${url}/api/attachments/${sess.id}/2026-11-20/escape.png`,
    );
    expect(escapeServe.status).toBe(400);

    // 3d. IM media sensitive file denylist consistency + outbound extraction blocks symlink/secrets
    expect(isBlockedSensitivePath('/a/.docker/config.json')).toBe(true);
    expect(isBlockedSensitivePath('/a/master.key')).toBe(true);
    expect(isBlockedSensitivePath('/a/.netrc')).toBe(true);
    fs.symlinkSync(path.join(outside, 'secret.png'), path.join(cwd, 'sym.png'));
    const extracted = extractOutboundImages('![x](sym.png)', {
      sessionCwd: cwd,
      sessionAttachmentsDir: path.join(daemon.config.attachmentsDir, sess.id),
    });
    expect(extracted).toHaveLength(0);
  });
});
