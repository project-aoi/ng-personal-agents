import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  RunnerId,
  RunnerInfoDto,
  StreamEvent,
  SystemPreferencesDto,
} from '../../src/shared/protocol.js';
import { ensureDataDirs, resolveConfig } from '../../src/server/config.js';
import { AppStore } from '../../src/server/db/store.js';
import { EventBus } from '../../src/server/events/bus.js';
import type { IMGatewayLike, TurnObserver } from '../../src/server/im/types.js';
import type {
  AgentRunner,
  RunnerHandle,
  RunnerRegistryLike,
  TurnInput,
  TurnResult,
} from '../../src/server/runners/types.js';
import { TurnCoordinator } from '../../src/server/runtime/coordinator.js';
import { computeNextRunAt, CronScheduler } from '../../src/server/runtime/cron.js';
import { TranscriptManager } from '../../src/server/transcripts/manager.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface RecordedTurnCall {
  runner: RunnerId;
  input: TurnInput;
  steered: string[];
}

function createControllableMockRegistry(
  behavior: (
    runner: RunnerId,
    input: TurnInput,
    ctx: {
      signal: AbortSignal;
      steered: string[];
      callIndex: number;
    },
  ) => AsyncGenerator<StreamEvent, TurnResult, void>,
) {
  const calls: RecordedTurnCall[] = [];
  let disposeCount = 0;
  let handleCreateCount = 0;
  let traexRemapTriggered = false;

  const makeRunner = (id: RunnerId, midTurnSteer: boolean): AgentRunner => ({
    id,
    label: id.toUpperCase(),
    capabilities: {
      midTurnSteer,
      toolStreaming: 'fine',
      thinkingStreaming: true,
      usage: 'exact',
      supportedEfforts: ['low', 'medium', 'high'],
      supportsBackendVariant: id === 'traex',
    },
    async checkHealth() {
      return { available: true, authenticated: true, version: '1.0.0', checkedAt: Date.now() };
    },
    async listModels() {
      return [{ id: `${id}-default`, label: `${id} Default` }];
    },
    resolveModelSelection:
      id === 'traex'
        ? async (sel) => {
            if (sel.modelProvider === 'openai') {
              traexRemapTriggered = true;
              return {
                model: sel.model,
                modelProvider: 'trae',
                dropProviderSession: true,
              };
            }
            return { model: sel.model, modelProvider: sel.modelProvider };
          }
        : undefined,
    createHandle(): RunnerHandle {
      handleCreateCount += 1;
      let activeSteerHook: ((p: string) => void) | null = null;
      const fp = { runner: id, cwd: '' };

      const handle: RunnerHandle = {
        get fingerprint() {
          return fp;
        },
        async *runTurn(input, signal) {
          fp.cwd = input.cwd;
          const steered: string[] = [];
          const callIndex = calls.length;
          calls.push({ runner: id, input, steered });
          activeSteerHook = (p) => steered.push(p);
          try {
            return yield* behavior(id, input, { signal, steered, callIndex });
          } finally {
            activeSteerHook = null;
          }
        },
        steer: midTurnSteer
          ? async (prompt) => {
              if (!activeSteerHook) return { accepted: false, reason: 'not running' };
              activeSteerHook(prompt);
              return { accepted: true };
            }
          : undefined,
        async abort() {},
        async dispose() {
          disposeCount += 1;
        },
      };
      return handle;
    },
  });

  const map = new Map<RunnerId, AgentRunner>([
    ['claude', makeRunner('claude', true)],
    ['codex', makeRunner('codex', true)],
    ['agy', makeRunner('agy', false)],
    ['traex', makeRunner('traex', true)],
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
    async disposeAll() {
      disposeCount += 1;
    },
  };

  return {
    registry,
    calls,
    getDisposeCount: () => disposeCount,
    getHandleCreateCount: () => handleCreateCount,
    wasTraexRemapped: () => traexRemapTriggered,
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

describe('TurnCoordinator', () => {
  it('enforces same-target mid-turn steering vs cross-target queuing and drains FIFO', async () => {
    const dir = makeTempDir('ngpa-coord-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const bus = new EventBus({ coalesceMs: 0 });
    const transcripts = new TranscriptManager(store, config.transcriptsDir);

    let releaseTurn0!: () => void;
    const turn0Gate = new Promise<void>((r) => {
      releaseTurn0 = r;
    });

    const mock = createControllableMockRegistry(async function* (runner, input, ctx) {
      yield { type: 'init', providerSessionId: `${runner}-sid-${ctx.callIndex}` };
      yield { type: 'text_delta', text: `reply:${ctx.callIndex}` };
      if (ctx.callIndex === 0) {
        await turn0Gate;
      }
      const steeredNote = ctx.steered.length > 0 ? `+steered(${ctx.steered.join(',')})` : '';
      return {
        finalText: `reply:${ctx.callIndex}${steeredNote}`,
        providerSessionId: `${runner}-sid-${ctx.callIndex}`,
        aborted: false,
      };
    });

    const observerCompleted: string[] = [];
    const mockIm = {
      createTurnObserver: () =>
        ({
          onStart() {},
          onProgress() {},
          onText() {},
          async onComplete(res) {
            observerCompleted.push(res.finalText);
          },
        }) satisfies TurnObserver,
    } as unknown as IMGatewayLike;

    const prefs: SystemPreferencesDto = {
      defaultCwd: dir,
      defaultRunner: 'claude',
      maxConcurrentTurns: 2,
    };

    const coord = new TurnCoordinator({
      config,
      store,
      bus,
      transcripts,
      runnerRegistry: mock.registry,
      getIMGateway: () => mockIm,
      getPreferences: () => prefs,
    });

    try {
      const session = store.createSession({ title: 'Steer Test', cwd: dir, runner: 'claude' });

      const r1 = await coord.submitMessage({
        sessionId: session.id,
        content: 'msg1 from feishu',
        sourceChannel: 'feishu',
        replyTarget: { channel: 'feishu', chatId: 'chat1' },
      });
      expect(r1.action).toBe('started');

      await waitUntil(() => mock.calls.length === 1);

      // Same target -> steered!
      const r2 = await coord.submitMessage({
        sessionId: session.id,
        content: 'steer from same feishu chat1',
        sourceChannel: 'feishu',
        replyTarget: { channel: 'feishu', chatId: 'chat1' },
      });
      expect(r2.action).toBe('steered');

      // Different target (web) -> MUST be queued, NOT steered!
      const r3 = await coord.submitMessage({
        sessionId: session.id,
        content: 'queued from web',
        sourceChannel: 'web',
      });
      expect(r3.action).toBe('queued');

      releaseTurn0();

      // Wait until both turn 0 and drained turn 1 complete
      await waitUntil(() => coord.getActiveTurnCount() === 0 && mock.calls.length === 2);
      await waitUntil(() => observerCompleted.length === 2);

      expect(mock.calls[0]?.steered).toEqual(['steer from same feishu chat1']);
      expect(mock.calls[1]?.input.prompt).toContain('queued from web');
      expect(observerCompleted[0]).toContain('steered(steer from same feishu chat1)');

      // Transcript contains all user, steered, and assistant messages in seq order
      const tr = transcripts.readDetail(session.id)!.content;
      expect(tr).toContain('msg1 from feishu');
      expect(tr).toContain('steer from same feishu chat1');
      expect(tr).toContain('queued from web');
    } finally {
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });

  it('auto-retries once on session_resume_failed preserving steered prompts, and handles cross-runner bridge + /clear without false bridge', async () => {
    const dir = makeTempDir('ngpa-retry-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const bus = new EventBus({ coalesceMs: 0 });
    const transcripts = new TranscriptManager(store, config.transcriptsDir);

    let failOnce = true;
    let releaseAttempt0!: () => void;
    const attempt0Gate = new Promise<void>((r) => {
      releaseAttempt0 = r;
    });

    const mock = createControllableMockRegistry(async function* (runner, input, ctx) {
      if (failOnce && input.providerSessionId === 'stale-claude-id') {
        failOnce = false;
        await attempt0Gate;
        return {
          finalText: '',
          aborted: false,
          error: {
            message: 'stale session',
            code: 'session_resume_failed',
            recoverable: true,
          },
        };
      }
      yield { type: 'text_delta', text: `ok-from-${runner}` };
      return {
        finalText: `ok-from-${runner}`,
        providerSessionId: `${runner}-fresh-${ctx.callIndex}`,
        aborted: false,
      };
    });

    const coord = new TurnCoordinator({
      config,
      store,
      bus,
      transcripts,
      runnerRegistry: mock.registry,
      getIMGateway: () => null,
      getPreferences: () => ({
        defaultCwd: dir,
        defaultRunner: 'claude',
        maxConcurrentTurns: 4,
      }),
    });

    try {
      const s = store.createSession({ title: 'Bridge & Retry', cwd: dir, runner: 'claude' });
      // Seed stale providerSessionId to trigger recoverable auto-retry
      store.setRunnerSession(s.id, 'claude', { sessionId: 'stale-claude-id', lastMsgSeq: 0 });

      await coord.submitMessage({ sessionId: s.id, content: 'initial prompt', sourceChannel: 'web' });
      await waitUntil(() => mock.calls.length === 1);

      // Steer mid-attempt 0 before it fails with session_resume_failed
      const steerRes = await coord.submitMessage({
        sessionId: s.id,
        content: 'important steer note',
        sourceChannel: 'web',
      });
      expect(steerRes.action).toBe('steered');
      releaseAttempt0();

      await waitUntil(() => coord.getActiveTurnCount() === 0 && mock.calls.length === 2);
      // Attempt 1 dropped providerSessionId AND preserved steered prompt!
      expect(mock.calls[1]?.input.providerSessionId).toBeUndefined();
      expect(mock.calls[1]?.input.prompt).toContain('initial prompt');
      expect(mock.calls[1]?.input.prompt).toContain('important steer note');

      // Switch runner claude -> codex: MUST inject cross-runner transcript bridge
      const prevRow = store.getSessionRow(s.id)!;
      const codexRow = store.updateSession(s.id, { runner: 'codex' })!;
      await coord.onSessionUpdated(prevRow, codexRow);

      await coord.submitMessage({ sessionId: s.id, content: 'continue on codex', sourceChannel: 'web' });
      await waitUntil(() => coord.getActiveTurnCount() === 0 && mock.calls.length === 3);
      expect(mock.calls[2]?.input.prompt).toContain('[Context bridge:');

      // Explicit /clear resets context_reset_seq -> next turn MUST NOT inject false bridge!
      await coord.clearSessionContext(s.id);
      await coord.submitMessage({ sessionId: s.id, content: 'fresh after clear', sourceChannel: 'web' });
      await waitUntil(() => coord.getActiveTurnCount() === 0 && mock.calls.length === 4);
      expect(mock.calls[3]?.input.prompt).not.toContain('[Context bridge:');
      expect(mock.calls[3]?.input.providerSessionId).toBeUndefined();
    } finally {
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });

  it('recovers orphaned running messages as interrupted and drains queued messages on startup', async () => {
    const dir = makeTempDir('ngpa-rec-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const bus = new EventBus({ coalesceMs: 0 });
    const transcripts = new TranscriptManager(store, config.transcriptsDir);

    const mock = createControllableMockRegistry(async function* (_runner, _input) {
      yield { type: 'text_delta', text: 'drained!' };
      return { finalText: 'drained!', aborted: false };
    });

    const coord = new TurnCoordinator({
      config,
      store,
      bus,
      transcripts,
      runnerRegistry: mock.registry,
      getIMGateway: () => null,
      getPreferences: () => ({
        defaultCwd: dir,
        defaultRunner: 'claude',
        maxConcurrentTurns: 4,
      }),
    });

    try {
      const s = store.createSession({ title: 'Crash', cwd: dir, runner: 'claude' });
      const orphaned = store.insertMessage({
        sessionId: s.id,
        role: 'user',
        status: 'running',
        sourceChannel: 'web',
        content: 'was mid-flight during SIGKILL',
      });
      store.insertMessage({
        sessionId: s.id,
        role: 'user',
        status: 'queued',
        sourceChannel: 'web',
        content: 'untouched queued msg',
      });

      const rec = coord.recoverOnStartup();
      expect(rec.interruptedCount).toBe(1);
      expect(rec.drainedSessions).toBe(1);
      expect(store.getMessageById(orphaned.id)?.status).toBe('interrupted');

      await waitUntil(() => coord.getActiveTurnCount() === 0 && mock.calls.length === 1);
      expect(mock.calls[0]?.input.prompt).toContain('untouched queued msg');
      expect(mock.calls[0]?.input.prompt).not.toContain('SIGKILL');
    } finally {
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });
});

describe('CronScheduler', () => {
  it('advances next_run_at strictly > now before firing (sleep-storm guard) and disables once jobs', async () => {
    const dir = makeTempDir('ngpa-cron-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const bus = new EventBus({ coalesceMs: 0 });
    const transcripts = new TranscriptManager(store, config.transcriptsDir);

    const mock = createControllableMockRegistry(async function* () {
      return { finalText: 'cron done', aborted: false };
    });

    const coord = new TurnCoordinator({
      config,
      store,
      bus,
      transcripts,
      runnerRegistry: mock.registry,
      getIMGateway: () => null,
      getPreferences: () => ({
        defaultCwd: dir,
        defaultRunner: 'claude',
        maxConcurrentTurns: 4,
      }),
    });

    const cron = new CronScheduler(store, coord, 60_000);

    try {
      const s = store.createSession({ title: 'Cron Target', cwd: dir, runner: 'claude' });
      const now = Date.now();

      // Simulate a recurring job that fell 2 hours behind due to laptop sleep
      const recurring = store.createCronJob({
        name: 'Every 5m',
        sessionId: s.id,
        scheduleType: 'cron',
        scheduleExpr: '*/5 * * * *',
        prompt: 'check status',
        enabled: true,
        nextRunAt: now - 2 * 60 * 60 * 1000,
      });

      const onceJob = store.createCronJob({
        name: 'One-shot',
        sessionId: s.id,
        scheduleType: 'once',
        scheduleExpr: new Date(now + 60_000).toISOString(),
        prompt: 'remind me',
        enabled: true,
        nextRunAt: now - 1000,
      });

      expect(computeNextRunAt('cron', '*/5 * * * *', now)!).toBeGreaterThan(now);

      const fired = await cron.tick(now);
      expect(fired).toBe(2);

      // Immediately ticking again at same timestamp fires ZERO times (no sleep storm!)
      expect(await cron.tick(now)).toBe(0);

      const updatedRecurring = store.getCronJob(recurring.id)!;
      expect(updatedRecurring.nextRunAt!).toBeGreaterThan(now);
      expect(updatedRecurring.enabled).toBe(true);

      const updatedOnce = store.getCronJob(onceJob.id)!;
      expect(updatedOnce.enabled).toBe(false);
      expect(updatedOnce.nextRunAt).toBeUndefined();

      await waitUntil(() => coord.getActiveTurnCount() === 0 && mock.calls.length >= 1);
    } finally {
      cron.stop();
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });
});
