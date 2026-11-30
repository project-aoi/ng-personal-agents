import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelId,
  IMChannelCapabilities,
  SequencedLiveEvent,
  SessionDto,
  TurnTrace,
} from '../../src/shared/protocol.js';
import type {
  IMChannelAdapter,
  InboundEvent,
  LiveProgressHandle,
  LiveStreamHandle,
  OutboundTarget,
} from '../../src/server/im/types.js';
import { createDaemon, type DaemonInstance } from '../../src/server/main.js';
import { createRunnerRegistry } from '../../src/server/runners/index.js';
import type { RunnerRegistryLike } from '../../src/server/runners/types.js';
import { executeVoiceCli } from '../../src/server/tts/cli.js';
import type { TtsProvider } from '../../src/server/tts/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '..', 'runners', 'fixtures');
const MOCK_CLAUDE = path.join(FIXTURES_DIR, 'mock-claude.mjs');
const MOCK_APP_SERVER = path.join(FIXTURES_DIR, 'mock-app-server.mjs');
const MOCK_AGY = path.join(FIXTURES_DIR, 'mock-agy.mjs');

const tempDirs: string[] = [];
const daemons: DaemonInstance[] = [];
const envRestores: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setTempEnv(key: string, value: string | undefined): void {
  const prev = process.env[key];
  envRestores.push(() => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function readJsonl(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface MockIMAdapterRig {
  adapter: IMChannelAdapter;
  emit(event: InboundEvent): Promise<void>;
  sentTexts: Array<{ target: OutboundTarget; text: string; card?: Record<string, unknown> }>;
  streamPushCalls: string[];
  streamFinishCalls: string[];
  progressUpdates: number;
  progressFinishes: string[];
  lifecycleLog: string[];
}

function createMockIMAdapter(
  id: ChannelId,
  capsOverride: Partial<IMChannelCapabilities> = {},
): MockIMAdapterRig {
  let onEvent: ((ev: InboundEvent) => Promise<void>) | null = null;
  let connected = false;

  const sentTexts: MockIMAdapterRig['sentTexts'] = [];
  const streamPushCalls: string[] = [];
  const streamFinishCalls: string[] = [];
  const progressFinishes: string[] = [];
  const lifecycleLog: string[] = [];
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
    ...capsOverride,
  };

  const adapter: IMChannelAdapter = {
    id,
    label: id.toUpperCase(),
    capabilities,
    async start(cb) {
      onEvent = cb;
      connected = true;
      lifecycleLog.push('adapter.start');
    },
    async stop() {
      connected = false;
      onEvent = null;
      lifecycleLog.push('adapter.stop');
    },
    isConnected: () => connected,
    async sendText(target, text, card) {
      sentTexts.push({ target, text, card });
      return `${id}-msg-${sentTexts.length}`;
    },
    startProgress(): LiveProgressHandle {
      return {
        update() {
          progressUpdates += 1;
        },
        async finish(status) {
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
          return { delivered: true, externalMessageId: `${id}-stream-${streamFinishCalls.length}` };
        },
        async abort() {
          lifecycleLog.push('stream.abort');
        },
      };
    },
  };

  return {
    adapter,
    async emit(event) {
      if (!onEvent) throw new Error(`${id} adapter not started`);
      await onEvent(event);
    },
    sentTexts,
    streamPushCalls,
    streamFinishCalls,
    get progressUpdates() {
      return progressUpdates;
    },
    progressFinishes,
    lifecycleLog,
  };
}

interface SseRig {
  events: SequencedLiveEvent[];
  waitForTurnComplete(
    sessionId: string,
    afterIdx: number,
    timeoutMs?: number,
  ): Promise<{
    completed: Extract<SequencedLiveEvent['event'], { type: 'turn_completed' }>;
    sessionEvents: SequencedLiveEvent[];
  }>;
  close(): void;
}

async function openSseStream(url: string): Promise<SseRig> {
  const ac = new AbortController();
  const res = await fetch(`${url}/api/events`, { signal: ac.signal });
  if (!res.ok || !res.body) {
    throw new Error(`SSE connection failed with HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events: SequencedLiveEvent[] = [];
  const listeners: Array<() => void> = [];

  const notify = () => {
    for (const fn of [...listeners]) fn();
  };

  let buffer = '';
  void (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              events.push(JSON.parse(raw) as SequencedLiveEvent);
              notify();
            } catch {
              // ignore non-JSON frames
            }
          }
          sep = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // closed
    }
  })();

  const helloStart = Date.now();
  while (!events.some((e) => e.event.type === 'hello')) {
    if (Date.now() - helloStart > 5_000) {
      ac.abort();
      throw new Error('Timed out waiting for SSE hello frame');
    }
    await new Promise((r) => setTimeout(r, 15));
  }

  return {
    events,
    waitForTurnComplete(sessionId, afterIdx, timeoutMs = 15_000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          for (let i = afterIdx; i < events.length; i++) {
            const ev = events[i]!.event;
            if (ev.type === 'turn_completed' && ev.sessionId === sessionId) {
              clearTimeout(timer);
              const pos = listeners.indexOf(check);
              if (pos >= 0) listeners.splice(pos, 1);
              const sessionEvents = events
                .slice(afterIdx, i + 1)
                .filter((x) => 'sessionId' in x.event && x.event.sessionId === sessionId);
              resolve({ completed: ev, sessionEvents });
              return true;
            }
          }
          return false;
        };
        const timer = setTimeout(() => {
          const pos = listeners.indexOf(check);
          if (pos >= 0) listeners.splice(pos, 1);
          const seen = events.slice(afterIdx).map((e) => e.event.type);
          reject(
            new Error(
              `Timed out waiting for turn_completed on ${sessionId}; observed: ${seen.join(', ')}`,
            ),
          );
        }, timeoutMs);
        listeners.push(check);
        check();
      });
    },
    close() {
      ac.abort();
    },
  };
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop();
  }
  while (envRestores.length > 0) {
    envRestores.pop()!();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Full-Stack Integration E2E (real Daemon + AppStore + IMGateway + TurnCoordinator + mock CLIs)', () => {
  it('sends a CLI draft through SSE, Range and durable native IM delivery, without a blank card or duplicate auto-read', async () => {
    const dataDir = makeTempDir('ngpa-e2e-voice-');
    const feishu = createMockIMAdapter('feishu', { voice: true });
    const telegram = createMockIMAdapter('telegram', { voice: true });
    const sendFeishu = vi.fn<NonNullable<IMChannelAdapter['sendVoice']>>(async () => {});
    const sendTelegram = vi.fn<NonNullable<IMChannelAdapter['sendVoice']>>(async () => {});
    feishu.adapter.sendVoice = sendFeishu;
    telegram.adapter.sendVoice = sendTelegram;
    const startStream = vi.spyOn(feishu.adapter, 'startStream');
    const pcm = Buffer.alloc(24_000 * 2);
    for (let i = 0; i < 24_000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 10) * 5000), i * 2);
    const synthesize = vi.fn<TtsProvider['synthesize']>(async (_text, config) => ({ pcm, model: config.model }));

    let sid = '';
    const run = (args: string[]) => executeVoiceCli(dataDir, args, process.stdin, sid);
    let resume!: () => void;
    const allowFirst = new Promise<void>((resolve) => { resume = resolve; });
    let generation: Awaited<ReturnType<typeof run>> | undefined;
    let delivery: Awaited<ReturnType<typeof run>> | undefined;
    let turnNumber = 0;
    const runnerRegistry: RunnerRegistryLike = {
      get(runner) {
        return {
          id: runner, label: runner,
          capabilities: { midTurnSteer: false, toolStreaming: 'coarse', thinkingStreaming: true, usage: 'approx', supportedEfforts: [] },
          async checkHealth() { return { available: true, authenticated: true, checkedAt: Date.now() }; },
          async listModels() { return []; },
          createHandle() { return {
            fingerprint: { runner, cwd: dataDir },
            async *runTurn(_input, signal) {
              yield { type: 'init', providerSessionId: 'voice-e2e' };
              if (++turnNumber === 1) {
                generation = await run(['generate', '-t', '这段只发语音。']);
                if (generation.result.ok) delivery = await run(['send', String(generation.result.filePath), '--caption', '口播']);
                yield { type: 'thinking_delta', text: '语音已准备。' };
                await Promise.race([allowFirst, new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))]);
                return { finalText: '', aborted: signal.aborted, providerSessionId: 'voice-e2e' };
              }
              yield { type: 'text_delta', text: '这段由系统自动朗读。' };
              return { finalText: '这段由系统自动朗读。', aborted: false, providerSessionId: 'voice-e2e' };
            },
            async abort() {}, async dispose() {},
          }; },
        };
      },
      async listAll() { return []; },
      async refresh() { throw new Error('not used by fixture'); },
      async disposeAll() {},
    };
    const daemon = await createDaemon({ host: '127.0.0.1', port: 0, dataDir, defaultCwd: dataDir, skipSignals: true,
      runnerRegistry, ttsProvider: { synthesize, async listVoices() { return []; } },
      imGatewayOptions: { adapters: { feishu: feishu.adapter, telegram: telegram.adapter } },
    });
    daemons.push(daemon);
    await daemon.tts.updateConfig({ enabled: true, google: { apiKey: 'voice-e2e-fake' }, autoReplyInboundVoice: true, defaultMode: 'auto' });
    const session = daemon.store.createSession({ title: 'Voice E2E', cwd: dataDir, runner: 'claude' });
    sid = session.id;
    for (const [channel, chatId] of [['feishu', 'oc_voice'], ['telegram', '99']] as const) {
      daemon.store.upsertBinding({ bindingKey: `${channel}:${chatId}`, channel, chatId, chatType: 'dm', sessionId: sid,
        requireMention: false, conversationMode: 'chat', replyPolicy: 'mirror', enabled: true });
    }
    const { url } = await daemon.start();
    const sse = await openSseStream(url);
    const emitVoice = (id: string) => feishu.emit({ kind: 'message', channel: 'feishu', chatId: 'oc_voice',
      chatType: 'dm', externalMessageId: id, hasInboundVoice: true, timestampMs: Date.now() });
    try {
      await emitVoice('om_first');
      await vi.waitFor(() => expect(delivery?.result).toMatchObject({ ok: true, deliveredTo: ['webui', 'feishu', 'telegram'] }), { timeout: 5000 });
      expect(generation?.result.ok).toBe(true);
      const id = delivery?.result.messageId;
      await vi.waitFor(() => expect(sse.events.some(({ event }) => event.type === 'message_created' && event.message.id === id)).toBe(true));
      const message = daemon.store.listMessages(sid).messages.find((item) => item.id === id)!;
      const response = await fetch(new URL(message.attachments[0]!.url, url), { headers: { Range: 'bytes=0-15' } });
      expect(response.status).toBe(206);
      expect(response.headers.get('content-range')).toBe(`bytes 0-15/${message.attachments[0]!.sizeBytes}`);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(fs.readFileSync(message.attachments[0]!.path).subarray(0, 16));
      await vi.waitFor(() => expect(daemon.store.outbox.list('sent')).toHaveLength(2));
      expect(sendFeishu).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: 'oc_voice' }),
        expect.objectContaining({ caption: '口播', transcript: '这段只发语音。' }), expect.any(Array));
      expect(sendTelegram).toHaveBeenCalledTimes(1);
      for (const [send, rate] of [[sendFeishu, 16_000], [sendTelegram, 48_000]] as const) {
        const opus = send.mock.calls[0]![2][0]!;
        expect(opus.subarray(0, 4).toString()).toBe('OggS');
        const header = opus.indexOf('OpusHead');
        expect(opus[header + 9]).toBe(1);
        expect(opus.readUInt32LE(header + 12)).toBe(rate);
      }
      const opusEncoder = vi.spyOn(daemon.tts.transcoder, 'transcodeMp3ToOpus');
      await daemon.tts.prepareChannelVoice('feishu', message.attachments[0]!.path);
      expect(opusEncoder).not.toHaveBeenCalled();

      // Queue behind the first turn so the speech preference must survive SQLite roundtrip.
      await emitVoice('om_queued');
      expect(daemon.store.listQueuedMessages(sid)).toHaveLength(1);
      expect(startStream).not.toHaveBeenCalled();
      expect(feishu.sentTexts).toHaveLength(0);
      expect(synthesize).toHaveBeenCalledTimes(1);
      resume();
      await vi.waitFor(() => expect(sendFeishu).toHaveBeenCalledTimes(2), { timeout: 5000 });
      expect(synthesize).toHaveBeenCalledTimes(2); // explicit send did not also auto-read
      expect(startStream).toHaveBeenCalledTimes(1); // only the queued turn has text
      const assistants = daemon.store.listMessages(sid).messages.filter((item) => item.role === 'assistant');
      expect(assistants).toHaveLength(2);
      expect(assistants[0]).toMatchObject({ id, content: '口播', trace: { thinkingText: '语音已准备。' } });
      expect(assistants[1]).toMatchObject({ content: '这段由系统自动朗读。', attachments: [{ kind: 'audio' }] });
      expect(feishu.streamFinishCalls).toEqual(['这段由系统自动朗读。']);

      await daemon.tts.updateConfig({ autoReplyInboundVoice: false });
      await emitVoice('om_no_auto');
      await vi.waitFor(() => expect(feishu.streamFinishCalls).toHaveLength(2));
      expect(synthesize).toHaveBeenCalledTimes(2);
    } finally { resume(); sse.close(); }
  });

  it('wires Web + IM inbound, live SSE/IM streaming, Markdown transcripts, cross-session search, cross-runner bridge, Cron trigger, and graceful shutdown', async () => {
    const rootDir = makeTempDir('ngpa-full-e2e-');
    const dataDir = path.join(rootDir, 'data');
    const cwd = path.join(rootDir, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'keep.txt'), 'must never be deleted');

    const claudeRecord = path.join(rootDir, 'claude.jsonl');
    const appServerRecord = path.join(rootDir, 'app-server.jsonl');
    const agyRecord = path.join(rootDir, 'agy.jsonl');

    setTempEnv('MOCK_CLAUDE_RECORD_FILE', claudeRecord);
    setTempEnv('MOCK_APP_SERVER_MODE', 'codex');
    setTempEnv('MOCK_APP_SERVER_RECORD_FILE', appServerRecord);
    setTempEnv('MOCK_AGY_RECORD_FILE', agyRecord);
    setTempEnv('GEMINI_API_KEY', 'mock-gemini-key');

    const feishuRig = createMockIMAdapter('feishu');
    const telegramRig = createMockIMAdapter('telegram');

    const runnerRegistry = createRunnerRegistry({
      runtimeDir: path.join(dataDir, 'runtime'),
      commandOverrides: {
        claude: MOCK_CLAUDE,
        codex: MOCK_APP_SERVER,
        agy: MOCK_AGY,
        traex: path.join(rootDir, 'missing-traex-bin'),
      },
    });

    const daemon = await createDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      defaultCwd: cwd,
      runnerRegistry,
      imGatewayOptions: {
        adapters: {
          feishu: feishuRig.adapter,
          telegram: telegramRig.adapter,
        },
        outboxPollIntervalMs: 40,
      },
      skipSignals: true,
    });
    daemons.push(daemon);

    const { url } = await daemon.start();
    expect(feishuRig.lifecycleLog).toContain('adapter.start');
    expect(telegramRig.lifecycleLog).toContain('adapter.start');

    const sse = await openSseStream(url);

    try {
      // 1. Web inbound -> mock Claude CLI -> live SSE stream -> Markdown transcript + INDEX.md
      const createARes = await fetch(`${url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Primary Web Session',
          cwd,
          runner: 'claude',
          model: 'sonnet',
          effort: 'low',
        }),
      });
      expect(createARes.status).toBe(201);
      const { session: sessA } = (await createARes.json()) as { session: SessionDto };

      const canary = 'NGPA-CANARY-DET-42A9';
      const idxBeforeA = sse.events.length;
      const sendARes = await fetch(`${url}/api/sessions/${sessA.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `Remember canary token ${canary}` }),
      });
      expect(sendARes.status).toBe(200);

      const turnA = await sse.waitForTurnComplete(sessA.id, idxBeforeA);
      expect(turnA.completed.status).toBe('done');
      expect(turnA.sessionEvents.some((e) => e.event.type === 'turn_started')).toBe(true);
      expect(turnA.sessionEvents.some((e) => e.event.type === 'turn_delta')).toBe(true);
      expect(turnA.sessionEvents.some((e) => e.event.type === 'turn_tool')).toBe(true);
      expect(turnA.completed.message?.content).toBe('第一段：开始分析。\n\n第二段：分析完成。');
      expect((turnA.completed.message?.trace as TurnTrace | undefined)?.usage?.costUsd).toBe(0.012);

      // Verify on-disk Markdown transcript + INDEX.md + /api/transcripts search
      const sessATranscriptPath = path.join(daemon.config.transcriptsDir, sessA.transcriptRelPath);
      const sessATranscript = fs.readFileSync(sessATranscriptPath, 'utf8');
      expect(sessATranscript).toContain(canary);
      expect(sessATranscript).toContain('第二段：分析完成。');

      const indexMd = fs.readFileSync(path.join(daemon.config.transcriptsDir, 'INDEX.md'), 'utf8');
      expect(indexMd).toContain(sessA.transcriptRelPath);

      const searchRes = (await (
        await fetch(`${url}/api/transcripts?q=${encodeURIComponent(canary)}`)
      ).json()) as { entries: Array<{ sessionId: string; snippet?: string }> };
      expect(searchRes.entries.some((e) => e.sessionId === sessA.id)).toBe(true);

      // Verify Claude spawned with static transcript system prompt + --add-dir transcriptsDir
      const claudeSpawns = readJsonl(claudeRecord).filter((r) => r.kind === 'spawn');
      expect(claudeSpawns).toHaveLength(1);
      const claudeArgs = claudeSpawns[0]!.args as string[];
      expect(claudeArgs).toContain('--append-system-prompt');
      expect(claudeArgs).toContain('--add-dir');
      expect(claudeArgs).toContain(daemon.config.transcriptsDir);

      // 2. Cross-session search setup: brand-new Session B on AGY receives static transcript hint + --add-dir
      const createBRes = await fetch(`${url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Transcript Recall Session',
          cwd,
          runner: 'agy',
          model: 'gemini-4-neon-high',
        }),
      });
      expect(createBRes.status).toBe(201);
      const { session: sessB } = (await createBRes.json()) as { session: SessionDto };

      const idxBeforeB = sse.events.length;
      await fetch(`${url}/api/sessions/${sessB.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Find the NGPA-CANARY token from earlier transcripts' }),
      });
      const turnB = await sse.waitForTurnComplete(sessB.id, idxBeforeB);
      expect(turnB.completed.status).toBe('done');

      const agyRuns = readJsonl(agyRecord);
      expect(agyRuns).toHaveLength(1);
      const agyArgs = agyRuns[0]!.args as string[];
      expect(agyArgs).toContain('--add-dir');
      expect(agyArgs).toContain(daemon.config.transcriptsDir);
      expect(String(agyRuns[0]!.promptPreview)).toContain('<system-context>');
      expect(String(agyRuns[0]!.promptPreview)).toContain('Conversation History & Memory');

      // 3. Cross-runner switch on Session A: claude -> codex (warm handle) -> agy
      const patchToCodex = await fetch(`${url}/api/sessions/${sessA.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runner: 'codex', model: null, effort: 'low' }),
      });
      expect(patchToCodex.status).toBe(200);

      const idxBeforeCodex1 = sse.events.length;
      await fetch(`${url}/api/sessions/${sessA.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Continue after switching from Claude to Codex' }),
      });
      const turnCodex1 = await sse.waitForTurnComplete(sessA.id, idxBeforeCodex1);
      expect(turnCodex1.completed.status).toBe('done');
      expect(turnCodex1.completed.message?.content).toContain('Reply (codex)');

      // Verify Codex received the cross-runner [Context bridge: ...] pointing at Session A's transcript
      const codexRpc = readJsonl(appServerRecord)
        .filter((r) => r.kind === 'rpc_in')
        .map((r) => r.msg as { method?: string; params?: Record<string, unknown> });
      const firstTurnStart = codexRpc.find((m) => m.method === 'turn/start');
      const codexInputText = String(
        ((firstTurnStart?.params?.input as Array<{ text?: string }> | undefined)?.[0]?.text) ?? '',
      );
      expect(codexInputText).toContain('[Context bridge:');
      expect(codexInputText).toContain(sessATranscriptPath);

      // Verify static codex-instructions.md was written inside runtimeDir
      const codexInstrPath = path.join(daemon.config.runtimeDir, 'codex-instructions.md');
      expect(fs.readFileSync(codexInstrPath, 'utf8')).toContain(daemon.config.transcriptsDir);

      // Second Codex turn reuses the SAME warm codex app-server process (spawns === 1)
      const idxBeforeCodex2 = sse.events.length;
      await fetch(`${url}/api/sessions/${sessA.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Second turn on warm codex handle' }),
      });
      const turnCodex2 = await sse.waitForTurnComplete(sessA.id, idxBeforeCodex2);
      expect(turnCodex2.completed.status).toBe('done');
      expect(readJsonl(appServerRecord).filter((r) => r.kind === 'spawn')).toHaveLength(1);

      // Switch Session A from codex -> agy -> disposes warm codex handle and bridges again!
      const patchToAgy = await fetch(`${url}/api/sessions/${sessA.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runner: 'agy', model: 'gemini-4-neon-high', effort: null }),
      });
      expect(patchToAgy.status).toBe(200);

      const idxBeforeAgyBridge = sse.events.length;
      await fetch(`${url}/api/sessions/${sessA.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Summarize after switching to AGY' }),
      });
      const turnAgyBridge = await sse.waitForTurnComplete(sessA.id, idxBeforeAgyBridge);
      expect(turnAgyBridge.completed.status).toBe('done');
      const latestAgyRun = readJsonl(agyRecord).at(-1)!;
      const agyPrintArg = (latestAgyRun.args as string[]).find((a) => a.startsWith('--print=')) ?? '';
      expect(agyPrintArg).toContain('[Context bridge:');
      expect(agyPrintArg).toContain(sessATranscriptPath);

      // 4. IM Inbound (Telegram owner pairing + live stream -> Web SSE + transcript)
      const pairCodeRes = await fetch(`${url}/api/im/pairing/code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'telegram' }),
      });
      expect(pairCodeRes.status).toBe(200);
      const { code: ownerCode } = (await pairCodeRes.json()) as { code: string };

      await telegramRig.emit({
        kind: 'message',
        channel: 'telegram',
        chatId: 'tg_owner_42',
        chatType: 'dm',
        senderName: 'Owner',
        externalMessageId: 'tg-pair-01',
        text: `/pair ${ownerCode}`,
        timestampMs: Date.now(),
      });
      expect(telegramRig.sentTexts.at(-1)?.text).toContain('Pairing successful');

      const idxBeforeTg = sse.events.length;
      await telegramRig.emit({
        kind: 'message',
        channel: 'telegram',
        chatId: 'tg_owner_42',
        chatType: 'dm',
        senderName: 'Owner',
        externalMessageId: 'tg-msg-01',
        text: 'Hello from Telegram DM!',
        timestampMs: Date.now(),
      });

      const tgBinding = daemon.store.getBinding('telegram:tg_owner_42');
      expect(tgBinding).not.toBeNull();
      const tgTurn = await sse.waitForTurnComplete(tgBinding!.sessionId, idxBeforeTg);
      expect(tgTurn.completed.status).toBe('done');
      expect(telegramRig.streamFinishCalls.length).toBeGreaterThanOrEqual(1);
      expect(telegramRig.streamFinishCalls.at(-1)).toContain('第二段：分析完成。');

      // 5. Feishu group inbound (with @mention) -> Progress Card + Live Stream + Cron notifyBindingKey
      const idxBeforeFs = sse.events.length;
      await feishuRig.emit({
        kind: 'message',
        channel: 'feishu',
        chatId: 'oc_e2e_group',
        chatType: 'group',
        chatName: 'Ops Group',
        senderName: 'Alice',
        externalMessageId: 'om_fs_01',
        text: '@Agent Check deployment health',
        mentions: [{ name: 'Agent', isBot: true }],
        timestampMs: Date.now(),
      });

      const fsBinding = daemon.store.getBinding('feishu:oc_e2e_group');
      expect(fsBinding).not.toBeNull();
      const fsTurn = await sse.waitForTurnComplete(fsBinding!.sessionId, idxBeforeFs);
      expect(fsTurn.completed.status).toBe('done');
      expect(feishuRig.progressUpdates).toBeGreaterThan(0);
      expect(feishuRig.progressFinishes).toContain('completed');
      expect(feishuRig.streamFinishCalls.at(-1)).toContain('第二段：分析完成。');

      // 6. Cron Job creation + manual runNow with notifyBindingKey -> TurnCoordinator -> Feishu IM delivery
      const cronCreate = await fetch(`${url}/api/cron`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Morning Digest',
          sessionId: fsBinding!.sessionId,
          scheduleType: 'cron',
          scheduleExpr: '0 9 * * *',
          prompt: 'Generate morning digest',
          notifyBindingKey: fsBinding!.bindingKey,
        }),
      });
      expect(cronCreate.status).toBe(201);
      const { job } = (await cronCreate.json()) as { job: { id: string } };

      const fsStreamsBeforeCron = feishuRig.streamFinishCalls.length;
      const fsProgressBeforeCron = feishuRig.progressUpdates;
      const fsTextsBeforeCron = feishuRig.sentTexts.length;
      const idxBeforeCron = sse.events.length;
      const cronRun = await fetch(`${url}/api/cron/${job.id}/run`, { method: 'POST' });
      expect(cronRun.status).toBe(200);

      const cronTurn = await sse.waitForTurnComplete(fsBinding!.sessionId, idxBeforeCron);
      expect(cronTurn.completed.status).toBe('done');
      expect(cronTurn.completed.message?.sourceChannel).toBe('cron');
      expect(cronTurn.sessionEvents.some((e) => e.event.type === 'turn_started' || e.event.type === 'turn_delta')).toBe(false);
      expect(feishuRig.streamFinishCalls.length).toBe(fsStreamsBeforeCron);
      expect(feishuRig.progressUpdates).toBe(fsProgressBeforeCron);
      await daemon.imGateway?.flushOutboxNow();
      expect(feishuRig.sentTexts.length).toBe(fsTextsBeforeCron + 1);
      expect(feishuRig.sentTexts.at(-1)?.text).toContain('第二段：分析完成。');

      // Verify INDEX.md includes Feishu and Telegram channels cleanly
      const finalIndex = fs.readFileSync(
        path.join(daemon.config.transcriptsDir, 'INDEX.md'),
        'utf8',
      );
      expect(finalIndex).toContain('feishu');
      expect(finalIndex).toContain('telegram');

      // 7. Graceful shutdown with open SSE stream + active IM adapters + lockfile cleanup
      const stopT0 = Date.now();
      await daemon.stop();
      daemons.pop();
      expect(Date.now() - stopT0).toBeLessThan(2_500);
      expect(feishuRig.lifecycleLog).toContain('adapter.stop');
      expect(telegramRig.lifecycleLog).toContain('adapter.stop');
      expect(fs.existsSync(daemon.config.lockPath)).toBe(false);
      expect(fs.existsSync(path.join(cwd, 'keep.txt'))).toBe(true);
    } finally {
      sse.close();
    }
  });

  it('wires default static createRunnerRegistry and createIMGateway automatically with zero DI overrides', async () => {
    const rootDir = makeTempDir('ngpa-static-wiring-');
    const dataDir = path.join(rootDir, 'data');
    const cwd = path.join(rootDir, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });

    const daemon = await createDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      defaultCwd: cwd,
      skipSignals: true,
    });
    daemons.push(daemon);

    const { url } = await daemon.start();
    expect(daemon.imGateway).not.toBeNull();

    const statusRes = await fetch(`${url}/api/system/status`);
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as {
      runners: Array<{ id: string; health: { error?: string } }>;
      channels: Array<{ channel: string; state: string }>;
    };
    expect(status.runners.map((r) => r.id)).toEqual(['claude', 'codex', 'agy', 'traex']);
    // Must NEVER fall back to legacy stub "Runner module not installed"
    for (const r of status.runners) {
      expect(r.health.error ?? '').not.toContain('Runner module not installed');
    }
    expect(status.channels.map((c) => c.channel)).toEqual(['feishu', 'telegram', 'qq', 'wechat']);

    await daemon.stop();
    daemons.pop();
  });
});

// Optional live CLI E2E suite — gated behind `NGPA_LIVE_CLI_TEST=1` so default `pnpm test` stays 100% deterministic & fast.
describe.runIf(process.env.NGPA_LIVE_CLI_TEST === '1')(
  'Live Local CLI E2E (claude, codex, agy + transcript memory + cross-runner handoff)',
  () => {
    it(
      'verifies live claude, codex, agy turns, resume, cross-session transcript memory, and cross-runner handoff',
      async () => {
        const rootDir = makeTempDir('ngpa-live-vitest-');
        const dataDir = path.join(rootDir, 'data');
        const cwd = path.join(rootDir, 'workspace');
        fs.mkdirSync(cwd, { recursive: true });

        const daemon = await createDaemon({
          host: '127.0.0.1',
          port: 0,
          dataDir,
          defaultCwd: cwd,
          skipSignals: true,
        });
        daemons.push(daemon);

        const { url } = await daemon.start();
        const sse = await openSseStream(url);

        const createSession = async (body: Record<string, unknown>) => {
          const res = await fetch(`${url}/api/sessions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cwd, ...body }),
          });
          expect(res.status).toBe(201);
          return ((await res.json()) as { session: SessionDto }).session;
        };

        const sendTurn = async (sessionId: string, content: string) => {
          const idx = sse.events.length;
          const res = await fetch(`${url}/api/sessions/${sessionId}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content }),
          });
          expect(res.ok).toBe(true);
          return sse.waitForTurnComplete(sessionId, idx, 120_000);
        };

        try {
          // 1. Claude Turn 1 + Turn 2 (--resume)
          const claudeSess = await createSession({
            title: 'Live Claude',
            runner: 'claude',
            model: 'haiku',
            effort: 'low',
          });
          const c1 = await sendTurn(
            claudeSess.id,
            'Reply with the exact token CLAUDE_OK_1 and remember secret fruit=kumquat',
          );
          expect(c1.completed.status).toBe('done');
          expect(c1.completed.message?.content).toContain('CLAUDE_OK_1');
          const c2 = await sendTurn(
            claudeSess.id,
            'What secret fruit did I just tell you? Reply in <=5 words',
          );
          expect(c2.completed.status).toBe('done');
          expect(c2.completed.message?.content).toMatch(/kumquat/i);

          // 2. Codex Turn 1 + Turn 2 (warm) + Turn 3 (thread/resume)
          const codexSess = await createSession({
            title: 'Live Codex',
            runner: 'codex',
            effort: 'low',
          });
          const x1 = await sendTurn(
            codexSess.id,
            'Reply with the exact token CODEX_OK_1 and remember secret planet=mercury',
          );
          expect(x1.completed.status).toBe('done');
          expect(x1.completed.message?.content).toContain('CODEX_OK_1');
          await daemon.runnerRegistry.disposeAll();
          const x2 = await sendTurn(
            codexSess.id,
            'What secret planet did I just tell you? Reply in <=5 words',
          );
          expect(x2.completed.status).toBe('done');
          expect(x2.completed.message?.content).toMatch(/mercury/i);

          // 3. AGY Turn 1 + Turn 2 (--conversation)
          const agySess = await createSession({
            title: 'Live AGY',
            runner: 'agy',
            model: 'gemini-3.8-flash-low',
          });
          const a1 = await sendTurn(
            agySess.id,
            'Reply with the exact token AGY_OK_1 and remember secret gemstone=topaz',
          );
          expect(a1.completed.status).toBe('done');
          expect(a1.completed.message?.content).toContain('AGY_OK_1');
          const a2 = await sendTurn(
            agySess.id,
            'What secret gemstone did I just tell you? Reply in <=5 words',
          );
          expect(a2.completed.status).toBe('done');
          expect(a2.completed.message?.content).toMatch(/topaz/i);

          // 4. Cross-session transcript memory retrieval
          const canary = `NGPA-CANARY-${crypto.randomBytes(4).toString('hex')}`;
          const memA = await createSession({
            title: 'Canary Origin',
            runner: 'claude',
            model: 'haiku',
            effort: 'low',
          });
          const mA = await sendTurn(memA.id, `请记住这个口令：${canary}，只需原样回复确认即可。`);
          expect(mA.completed.status).toBe('done');

          const memB = await createSession({
            title: 'Canary Recall',
            runner: 'claude',
            model: 'sonnet',
            effort: 'low',
          });
          const mB = await sendTurn(
            memB.id,
            '我们在之前的历史会话里记录了一个 NGPA-CANARY 开头的口令，请检索历史 transcript 找出并原样回复该口令。',
          );
          expect(mB.completed.status).toBe('done');
          expect(mB.completed.message?.content).toContain(canary);

          // 5. Cross-runner handoff (claude -> agy)
          const handoff = await createSession({
            title: 'Cross-Runner Handoff',
            runner: 'claude',
            model: 'haiku',
            effort: 'low',
          });
          const h1 = await sendTurn(
            handoff.id,
            'Our project codename is ORION-742. Reply ACK.',
          );
          expect(h1.completed.status).toBe('done');

          const patch = await fetch(`${url}/api/sessions/${handoff.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runner: 'agy', model: 'gemini-3.8-flash-low', effort: null }),
          });
          expect(patch.ok).toBe(true);

          const h2 = await sendTurn(
            handoff.id,
            'What is our project codename from earlier in this conversation? Reply in <=6 words.',
          );
          expect(h2.completed.status).toBe('done');
          expect(h2.completed.message?.content).toContain('ORION-742');
        } finally {
          sse.close();
          await daemon.stop();
          daemons.pop();
        }
      },
      240_000,
    );
  },
);
