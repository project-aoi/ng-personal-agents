import { execFileSync } from 'node:child_process';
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
  PendingRollback,
  RunnerHandle,
  RunnerRegistryLike,
  TurnInput,
  TurnResult,
} from '../../src/server/runners/types.js';
import { TurnCoordinator } from '../../src/server/runtime/coordinator.js';
import {
  computeNextRunAt,
  CronScheduler,
  executeCronCli,
  parseDurationMs,
  formatCronActivity,
} from '../../src/server/runtime/cron.js';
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

  it('interruptSession cancels both active and queued turns, cancelQueuedMessage cancels single queued item, and attachments are never double-formatted', async () => {
    const dir = makeTempDir('ngpa-int-queue-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const bus = new EventBus({ coalesceMs: 0 });
    const transcripts = new TranscriptManager(store, config.transcriptsDir);

    const receivedEvents: string[] = [];
    bus.subscribe((ev) => {
      if (ev.event.type === 'message_updated') {
        receivedEvents.push(`${ev.event.message.id}:${ev.event.message.status}`);
      }
    });

    const mock = createControllableMockRegistry(async function* (_runner, _input, ctx) {
      yield { type: 'text_delta', text: 'working...' };
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) return resolve();
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { finalText: 'working...', aborted: true };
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
      const s = store.createSession({ title: 'Stop Queue', cwd: dir, runner: 'claude' });
      const att = {
        id: 'att1',
        name: 'spec.md',
        path: path.join(dir, 'spec.md'),
        url: '/api/attachments/spec.md',
        mimeType: 'text/markdown',
        sizeBytes: 12,
        isImage: false,
      };

      await coord.submitMessage({
        sessionId: s.id,
        content: 'turn 1 with file',
        sourceChannel: 'web',
        attachments: [att],
      });
      await waitUntil(() => mock.calls.length === 1);

      // Coordinator must NOT pre-format `[Attached files]` into TurnInput.prompt (runners format attachments once!)
      expect(mock.calls[0]?.input.prompt).toBe('turn 1 with file');
      expect(mock.calls[0]?.input.attachments).toEqual([att]);

      // Queue 3 messages explicitly
      const q1 = await coord.submitMessage({
        sessionId: s.id,
        content: 'queued 1',
        sourceChannel: 'web',
        mode: 'queue',
      });
      const q2 = await coord.submitMessage({
        sessionId: s.id,
        content: 'queued 2',
        sourceChannel: 'web',
        mode: 'queue',
      });
      const q3 = await coord.submitMessage({
        sessionId: s.id,
        content: 'queued 3',
        sourceChannel: 'web',
        mode: 'queue',
      });
      expect(q1.action).toBe('queued');
      expect(q2.action).toBe('queued');
      expect(q3.action).toBe('queued');

      // Cancel single queued message q1
      const singleCancel = coord.cancelQueuedMessage(s.id, q1.message.id);
      expect(singleCancel.ok).toBe(true);
      if (singleCancel.ok) {
        expect(singleCancel.message.status).toBe('interrupted');
      }
      expect(coord.cancelQueuedMessage(s.id, q1.message.id)).toEqual({
        ok: false,
        reason: 'not_queued',
      });
      expect(coord.cancelQueuedMessage(s.id, 'missing-id')).toEqual({
        ok: false,
        reason: 'not_found',
      });

      // Stop session -> interrupts active turn AND cancels remaining 2 queued messages!
      const stopRes = await coord.interruptSession(s.id, {
        cancelQueued: true,
        waitForSettleMs: 1_200,
      });
      expect(stopRes).toEqual({ interrupted: true, cancelledQueuedCount: 2 });
      expect(coord.getActiveTurnCount()).toBe(0);
      expect(store.listQueuedMessages(s.id)).toHaveLength(0);
      expect(store.getMessageById(q2.message.id)?.status).toBe('interrupted');
      expect(store.getMessageById(q3.message.id)?.status).toBe('interrupted');
      // Queued messages NEVER started a second turn!
      expect(mock.calls).toHaveLength(1);
      expect(receivedEvents).toContain(`${q2.message.id}:interrupted`);
      expect(receivedEvents).toContain(`${q3.message.id}:interrupted`);

      // Queued-only interrupt when no active turn exists
      const orphanQueued = store.insertMessage({
        sessionId: s.id,
        role: 'user',
        status: 'queued',
        sourceChannel: 'web',
        content: 'orphan queued',
      });
      const queuedOnlyRes = await coord.interruptSession(s.id);
      expect(queuedOnlyRes).toEqual({ interrupted: true, cancelledQueuedCount: 1 });
      expect(store.getMessageById(orphanQueued.id)?.status).toBe('interrupted');
    } finally {
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });

  it('guards against steer-vs-turn-completion race so a steered message after turn finishes is queued and drained instead of dropped', async () => {
    const dir = makeTempDir('ngpa-steer-race-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const bus = new EventBus({ coalesceMs: 0 });
    const transcripts = new TranscriptManager(store, config.transcriptsDir);

    let releaseTurn0!: () => void;
    let releaseSteer!: () => void;
    let turn0Started = false;
    let steerEntered = false;
    const promptsRun: string[] = [];

    const racingRunner: AgentRunner = {
      id: 'claude',
      label: 'Claude',
      capabilities: {
        midTurnSteer: true,
        toolStreaming: 'fine',
        thinkingStreaming: true,
        usage: 'exact',
        supportedEfforts: ['low'],
      },
      async checkHealth() {
        return { available: true, authenticated: true, checkedAt: Date.now() };
      },
      async listModels() {
        return [];
      },
      createHandle(): RunnerHandle {
        const fp = { runner: 'claude' as const, cwd: dir };
        return {
          fingerprint: fp,
          async *runTurn(input) {
            promptsRun.push(input.prompt);
            if (promptsRun.length === 1) {
              turn0Started = true;
              await new Promise<void>((r) => {
                releaseTurn0 = r;
              });
            }
            return {
              finalText: `done:${input.prompt}`,
              providerSessionId: 'claude-race-1',
              aborted: false,
            };
          },
          async steer() {
            steerEntered = true;
            await new Promise<void>((r) => {
              releaseSteer = r;
            });
            // Simulates a runner whose steer() resolves accepted: true right after runTurn finished!
            return { accepted: true };
          },
          async abort() {},
          async dispose() {},
        };
      },
    };

    const registry: RunnerRegistryLike = {
      get: () => racingRunner,
      listAll: async () => [],
      refresh: async () => {
        throw new Error('unused');
      },
      disposeAll: async () => {},
    };

    const coord = new TurnCoordinator({
      config,
      store,
      bus,
      transcripts,
      runnerRegistry: registry,
      getIMGateway: () => null,
      getPreferences: () => ({
        defaultCwd: dir,
        defaultRunner: 'claude',
        maxConcurrentTurns: 4,
      }),
    });

    try {
      const s = store.createSession({ title: 'Race', cwd: dir, runner: 'claude' });
      await coord.submitMessage({ sessionId: s.id, content: 'first turn', sourceChannel: 'web' });
      await waitUntil(() => turn0Started);

      // Start a steer request that pauses mid-await while turn 0 finishes
      const steerPromise = coord.submitMessage({
        sessionId: s.id,
        content: 'must not be dropped',
        sourceChannel: 'web',
      });
      await waitUntil(() => steerEntered);

      // Turn 0 finishes BEFORE steer() resolves!
      releaseTurn0();
      await waitUntil(() => coord.getActiveTurnCount() === 0);

      // Now steer() resolves with { accepted: true } — coordinator MUST reject steering a finished turn
      // and drain the message as Turn 2!
      releaseSteer();
      const steerOutcome = await steerPromise;
      expect(steerOutcome.action).toBe('queued');

      await waitUntil(() => promptsRun.length === 2 && coord.getActiveTurnCount() === 0);
      expect(promptsRun[1]).toBe('must not be dropped');
    } finally {
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });
});

describe('CronScheduler', () => {
  it.each(['clear', 'cwd', 'delete'] as const)('%s can escape a blocked rollback and cleans the abandoned snapshot', async (action) => {
    const dir = makeTempDir('ngpa-rollback-escape-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const mock = createControllableMockRegistry(async function* () {
      return { finalText: 'hello from a fresh session', aborted: false };
    });
    const agy = mock.registry.get('agy');
    const create = agy.createHandle.bind(agy);
    const cleaned: string[] = [];
    agy.createHandle = (id) => Object.assign(create(id), {
      async rollbackIsolatedTurn() { throw new Error('old snapshot cannot be restored'); },
      cleanupRollback(pending: PendingRollback) {
        if (pending.runner === 'agy') {
          cleaned.push(pending.snapshotDir);
          if (action === 'delete') throw new Error('fixture cleanup failure');
        }
      },
    });
    const coord = new TurnCoordinator({
      config, store, bus: new EventBus(), transcripts: new TranscriptManager(store, config.transcriptsDir),
      runnerRegistry: mock.registry, getIMGateway: () => null,
      getPreferences: () => ({ defaultCwd: dir, defaultRunner: 'agy', maxConcurrentTurns: 4 }),
    });
    try {
      const session = store.createSession({ title: 'Recovery escape', cwd: dir, runner: 'agy' });
      const snapshotDir = path.join(dir, 'abandoned');
      store.setPendingRollback(session.id, { runner: 'agy', conversationId: 'old-session', snapshotDir });
      await coord.submitMessage({ sessionId: session.id, sourceChannel: 'web', content: 'blocked' });
      await waitUntil(() => coord.getActiveTurnCount() === 0);
      expect(mock.calls).toHaveLength(0);
      expect(store.getPendingRollback(session.id)).not.toBeNull();

      if (action === 'clear') await coord.clearSessionContext(session.id);
      else if (action === 'cwd') {
        const cwd = makeTempDir('ngpa-moved-cwd-');
        const updated = store.updateSession(session.id, { cwd })!;
        await coord.onSessionUpdated(session, updated);
      } else {
        await coord.abortAndDisposeSession(session.id, { forDelete: true });
      }
      expect(store.getPendingRollback(session.id)).toBeNull();
      expect(cleaned).toEqual([snapshotDir]);
      if (action === 'delete') {
        expect(store.deleteSession(session.id)).toBe(true);
        coord.finishSessionDelete(session.id);
      } else {
        await coord.submitMessage({ sessionId: session.id, sourceChannel: 'web', content: 'fresh' });
        await waitUntil(() => coord.getActiveTurnCount() === 0);
        expect(mock.calls).toHaveLength(1);
      }
    } finally {
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });

  it('does not recreate a discarded rollback or promote the old native session after a cwd change in flight', async () => {
    const dir = makeTempDir('ngpa-rollback-live-move-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const pending = { runner: 'agy', conversationId: 'old-session', snapshotDir: path.join(dir, 'abandoned') } as const;
    let finish!: () => void;
    const settled = new Promise<void>((resolve) => { finish = resolve; });
    const mock = createControllableMockRegistry(async function* (_runner, input) {
      input.setPendingRollback!(pending);
      await settled;
      input.setPendingRollback!(pending);
      return { finalText: 'reply committed in the old workspace', providerSessionId: 'old-session', aborted: false };
    });
    const cleaned: PendingRollback[] = [];
    const agy = mock.registry.get('agy');
    const createHandle = agy.createHandle.bind(agy);
    agy.createHandle = (id) => Object.assign(createHandle(id), {
      cleanupRollback(record: PendingRollback) { cleaned.push(record); },
    });
    const coord = new TurnCoordinator({
      config, store, bus: new EventBus(), transcripts: new TranscriptManager(store, config.transcriptsDir),
      runnerRegistry: mock.registry, getIMGateway: () => null,
      getPreferences: () => ({ defaultCwd: dir, defaultRunner: 'agy', maxConcurrentTurns: 4 }),
    });
    try {
      const session = store.createSession({ title: 'Workspace changes', cwd: dir, runner: 'agy' });
      store.setRunnerSession(session.id, 'agy', { sessionId: 'old-session', lastMsgSeq: 0 });
      const job = store.createCronJob({
        name: 'Candidate in old workspace', sessionId: session.id, scheduleType: 'cron', scheduleExpr: '* * * * *', prompt: 'check',
      });
      await new CronScheduler(store, coord).runNow(job.id);
      await waitUntil(() => store.getPendingRollback(session.id) !== null);
      const moved = store.updateSession(session.id, { cwd: makeTempDir('ngpa-new-workspace-') })!;
      await coord.onSessionUpdated(session, moved);
      expect(store.getPendingRollback(session.id)).toBeNull();
      finish();
      await waitUntil(() => coord.getActiveTurnCount() === 0);
      expect(store.getPendingRollback(session.id)).toBeNull();
      expect(store.getRunnerSessions(session.id)).toEqual({});
      expect(store.getCronJob(job.id)?.lastStatus).toBe('replied');
      expect(cleaned).toEqual([pending, pending]);
    } finally {
      finish();
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });

  it.each(['interrupt', 'dispose', 'shutdown'] as const)('records otherwise-invisible queued cron runs interrupted by %s', async (action) => {
    const dir = makeTempDir('ngpa-deferred-interrupt-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const mock = createControllableMockRegistry(async function* (_runner, _input, { signal }) {
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { finalText: '', aborted: true };
    });
    const coord = new TurnCoordinator({
      config, store, bus: new EventBus(), transcripts: new TranscriptManager(store, config.transcriptsDir),
      runnerRegistry: mock.registry, getIMGateway: () => null,
      getPreferences: () => ({ defaultCwd: dir, defaultRunner: 'claude', maxConcurrentTurns: 4 }),
    });
    try {
      const session = store.createSession({ title: 'Holds open', cwd: dir, runner: 'claude' });
      await coord.submitMessage({ sessionId: session.id, sourceChannel: 'web', content: 'hold' });
      await waitUntil(() => mock.calls.length === 1);
      const cron = new CronScheduler(store, coord);
      const job = store.createCronJob({
        name: 'Pending quiet candidate', sessionId: session.id, scheduleType: 'cron', scheduleExpr: '* * * * *', prompt: 'check',
      });
      expect(await cron.runNow(job.id)).toBe(true);
      expect(store.getCronJob(job.id)?.lastStatus).toBe('triggered');
      expect(store.listQueuedMessages(session.id)).toEqual([]);
      const oneShot = action === 'shutdown' ? store.createCronJob({
        name: 'Durable alarm', sessionId: session.id, scheduleType: 'once',
        scheduleExpr: new Date(Date.now() + 60_000).toISOString(), prompt: 'remind',
      }) : null;
      if (oneShot) {
        expect(await cron.runNow(oneShot.id)).toBe(true);
        expect(store.listQueuedMessages(session.id)).toMatchObject([{ source_message_id: oneShot.id, status: 'queued' }]);
      }
      if (action === 'interrupt') expect((await coord.interruptSession(session.id)).cancelledQueuedCount).toBe(1);
      else if (action === 'dispose') await coord.abortAndDisposeSession(session.id);
      else await coord.shutdown();
      await waitUntil(() => coord.getActiveTurnCount() === 0);
      expect(mock.calls).toHaveLength(1);
      expect(store.getCronJob(job.id)?.lastStatus).toBe('interrupted');
      if (oneShot) expect(store.listQueuedMessages(session.id)).toMatchObject([{ source_message_id: oneShot.id, status: 'queued' }]);
      expect(store.listPendingCronRuns(session.id)).toMatchObject([
        { job_id: job.id, outcome: 'interrupted', tool_count: 0, duration_ms: 0, injected_at: null },
      ]);
    } finally {
      if (action !== 'shutdown') await coord.shutdown();
      store.checkpointAndClose();
    }
  });

  it('audits and folds silent candidates, consumes only on commit, and alerts on consecutive recurring failures', async () => {
    const dir = makeTempDir('ngpa-cron-outcomes-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const bus = new EventBus({ coalesceMs: 0 });
    const transcripts = new TranscriptManager(store, config.transcriptsDir);
    const errors: Array<string | undefined> = [];
    const steps: string[] = [];
    const events: string[] = [];
    bus.subscribe(({ event }) => { events.push(event.type); });
    const mock = createControllableMockRegistry(async function* (_runner, input) {
      steps.push(input.prompt.split('\n')[0]!);
      yield { type: 'init', providerSessionId: input.isolated ? 'fork' : 'main' };
      if (input.isolated) {
        yield { type: 'text_delta', text: 'never leak a tentative delta' };
        yield { type: 'tool_start', toolName: 'Check', toolUseId: 'check' };
      }
      if (input.prompt.startsWith('[Scheduled: Canary error]')) {
        return { aborted: false, finalText: '', error: { code: 'timeout', message: 'test timeout', recoverable: false } };
      }
      if (input.prompt.startsWith('[Scheduled: Quiet]')) return { aborted: false, finalText: '　\n' };
      return { aborted: false, finalText: 'reply', providerSessionId: input.isolated ? 'fork' : 'main' };
    });
    const runner = mock.registry.get('claude');
    const makeHandle = runner.createHandle.bind(runner);
    runner.createHandle = (id) => Object.assign(makeHandle(id), {
      async rollbackIsolatedTurn() { steps.push('recovered'); },
      discardIsolatedTurn() { steps.push('discarded'); },
    });
    const coord = new TurnCoordinator({
      config, store, bus, transcripts, runnerRegistry: mock.registry,
      getIMGateway: () => ({
        createTurnObserver(opts: Parameters<IMGatewayLike['createTurnObserver']>[0]): TurnObserver {
          return {
            onStart() { expect(opts.buffered).not.toBe(true); },
            onProgress() { expect(opts.buffered).not.toBe(true); },
            onText() { expect(opts.buffered).not.toBe(true); },
            async onComplete(result) { errors.push(result.error); },
          };
        },
      }) as unknown as IMGatewayLike,
      getPreferences: () => ({ defaultCwd: dir, defaultRunner: 'claude', maxConcurrentTurns: 4 }),
    });
    const cron = new CronScheduler(store, coord);
    try {
      const session = store.createSession({ title: 'Quiet checks', cwd: dir, runner: 'claude' });
      const add = (name: string, allowSilent = true) => store.createCronJob({
        name, sessionId: session.id, scheduleType: 'cron', scheduleExpr: '* * * * *', prompt: name, allowSilent,
      });
      const quiet = add('Quiet');
      const error = add('Canary error');
      const reply = add('Reply');
      const run = async (id: string, status: string) => {
        expect(await cron.runNow(id)).toBe(true);
        await waitUntil(() => coord.getActiveTurnCount() === 0);
        expect(store.getCronJob(id)?.lastStatus).toBe(status);
      };
      await coord.submitMessage({ sessionId: session.id, sourceChannel: 'web', content: 'baseline' });
      await waitUntil(() => coord.getActiveTurnCount() === 0);
      const baseline = fs.readFileSync(transcripts.getSessionTranscriptAbsPath(session), 'utf8');
      const systemPrompt = mock.calls[0]?.input.systemPrompt;
      events.length = 0;
      errors.length = 0;

      for (let n = 0; n < 9; n++) await run(quiet.id, 'noop');
      expect(store.getRunnerSessions(session.id).claude?.sessionId).toBe('main');
      expect(store.listMessages(session.id).messages.map((msg) => msg.content)).toEqual(['baseline', 'reply']);
      expect(fs.readFileSync(transcripts.getSessionTranscriptAbsPath(session), 'utf8')).toBe(baseline);
      expect(events.filter((event) => event !== 'session_upsert')).toEqual([]);
      expect(errors).toEqual([]);
      const runs = store.listPendingCronRuns(session.id);
      expect(runs).toHaveLength(9);
      expect(runs[0]).toMatchObject({ outcome: 'noop', signal_source: 'empty_fallback', tool_count: 1, summary: null });
      expect(formatCronActivity(runs)).toContain('更早还有 1 次');
      expect(formatCronActivity(runs).match(/\[Quiet\]/g)).toHaveLength(8);

      await run(error.id, 'error');
      expect(errors).toEqual([]);
      await run(error.id, 'error');
      expect(errors).toEqual(['test timeout']);
      expect(store.countConsecutiveCronErrors(error.id)).toBe(2);
      expect(store.getCronJob(error.id)?.lastError).toBe('test timeout');
      expect(store.listPendingCronRuns(session.id)).toHaveLength(11);
      expect(mock.calls.at(-1)?.input.prompt).toContain('test timeout');
      expect(mock.calls.at(-1)?.input.systemPrompt).toBe(systemPrompt);

      // Ordinary chat consumes the pending history only after completing the recovery gate.
      store.setPendingRollback(session.id, { runner: 'agy', conversationId: 'some-id', snapshotDir: '/tmp/fixture' });
      const agy = mock.registry.get('agy');
      const makeAgy = agy.createHandle.bind(agy);
      agy.createHandle = (id) => Object.assign(makeAgy(id), {
        async rollbackIsolatedTurn() { steps.push('recovered'); },
      });
      await coord.submitMessage({ sessionId: session.id, sourceChannel: 'web', content: 'original user text' });
      await waitUntil(() => coord.getActiveTurnCount() === 0);
      expect(steps.slice(-2)).toEqual(['recovered', 'original user text']);
      expect(store.getPendingRollback(session.id)).toBeNull();
      expect(mock.calls.at(-1)?.input.prompt).toMatch(/^original user text[\s\S]*<\/cron-activity-since-last-turn>$/);
      expect(store.listMessages(session.id).messages.at(-2)?.content).toBe('original user text');
      expect(store.listPendingCronRuns(session.id)).toEqual([]);

      await run(quiet.id, 'noop');
      await run(reply.id, 'replied');
      expect(store.getRunnerSessions(session.id).claude?.sessionId).toBe('fork');
      expect(store.listPendingCronRuns(session.id)).toEqual([]);
      expect(store.listMessages(session.id).messages.at(-2)?.content).toBe('[Scheduled: Reply]\nReply');
      expect(mock.calls.at(-1)?.input.prompt).toContain('<cron-activity-since-last-turn>');

      const required = executeCronCli(store, ['add', '--in', '30m', '--prompt', 'required', '--json'], {
        env: { NGPA_SESSION_ID: session.id },
      });
      const requiredJob = JSON.parse(required.stdout).job;
      expect(requiredJob.allowSilent).toBe(false);
      await run(requiredJob.id, 'replied');
      expect(mock.calls.at(-1)?.input.isolated).toBeUndefined();
      const explicit = executeCronCli(store, ['add', '--in', '30m', '--prompt', 'can be quiet', '--allow-silent', '--json'], {
        env: { NGPA_SESSION_ID: session.id },
      });
      expect(JSON.parse(explicit.stdout).job.allowSilent).toBe(true);
    } finally {
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });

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
      expect(updatedRecurring.allowSilent).toBe(true);

      const updatedOnce = store.getCronJob(onceJob.id)!;
      expect(updatedOnce.enabled).toBe(false);
      expect(updatedOnce.allowSilent).toBe(false);
      expect(updatedOnce.nextRunAt).toBeUndefined();

      await waitUntil(() => coord.getActiveTurnCount() === 0 && mock.calls.length >= 1);
    } finally {
      cron.stop();
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });

  it('parses durations, runs `ngpa cron` CLI CRUD inheriting env/bindings, bridges runner schedules into persistent SQLite timers, and wakes IM across turns', async () => {
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('1h30m')).toBe(5_400_000);
    expect(parseDurationMs('1965')).toBe(1_965_000);
    expect(parseDurationMs('2d')).toBe(172_800_000);
    expect(() => parseDurationMs('0s')).toThrow();
    expect(() => parseDurationMs('not-a-duration')).toThrow();
    expect(computeNextRunAt('once', '2099-11-23 21:30:00', Date.now())).not.toBeNull();

    const dir = makeTempDir('ngpa-cron-bridge-');
    const config = resolveConfig({ dataDir: dir, defaultCwd: dir });
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const bus = new EventBus({ coalesceMs: 0 });
    const transcripts = new TranscriptManager(store, config.transcriptsDir);

    const mock = createControllableMockRegistry(async function* (_runner, input, ctx) {
      if (ctx.callIndex === 0) {
        yield { type: 'text_delta', text: '搞定！倒计时已经定好啦！' };
        return {
          finalText: '搞定！倒计时已经定好啦！',
          providerSessionId: 'agy-conv-live',
          aborted: false,
          bridgedSchedules: [
            {
              durationSeconds: 0.15,
              prompt: '到点啦！强制下班！',
              calledAtMs: Date.now(),
            },
          ],
        };
      }
      const reply = `Turn#${ctx.callIndex}: ${input.prompt}`;
      yield { type: 'text_delta', text: reply };
      return {
        finalText: reply,
        providerSessionId: 'agy-conv-live',
        aborted: false,
      };
    });

    const deliveredToTelegram: Array<{ notifyBindingKey?: string; text: string }> = [];
    const mockIm = {
      createTurnObserver: (opts: { notifyBindingKey?: string; replyTarget?: { channel: string; chatId: string } }) =>
        ({
          onStart() {},
          onProgress() {},
          onText() {},
          async onComplete(res) {
            deliveredToTelegram.push({
              notifyBindingKey:
                opts.notifyBindingKey ??
                (opts.replyTarget ? `${opts.replyTarget.channel}:${opts.replyTarget.chatId}` : undefined),
              text: res.finalText,
            });
          },
        }) satisfies TurnObserver,
    } as unknown as IMGatewayLike;

    let cronRef: CronScheduler | null = null;
    const coord = new TurnCoordinator({
      config,
      store,
      bus,
      transcripts,
      runnerRegistry: mock.registry,
      getIMGateway: () => mockIm,
      getPreferences: () => ({
        defaultCwd: dir,
        defaultRunner: 'agy',
        maxConcurrentTurns: 4,
      }),
      onCronJobsMutated: () => cronRef?.nudge(),
    });
    const cron = new CronScheduler(store, coord, 10_000);
    cronRef = cron;
    cron.start();

    try {
      const s = store.createSession({ title: 'Tom Zero', cwd: dir, runner: 'agy' });
      store.upsertBinding({
        bindingKey: 'telegram:5305215993',
        channel: 'telegram',
        chatId: '5305215993',
        chatType: 'dm',
        sessionId: s.id,
        replyPolicy: 'origin',
        enabled: true,
      });

      // 1. Turn 0 from Telegram triggers a bridged schedule -> reply flushes immediately AND cron_jobs persists it!
      await coord.submitMessage({
        sessionId: s.id,
        content: '好呀',
        sourceChannel: 'telegram',
        sourceChatId: '5305215993',
        replyTarget: { channel: 'telegram', chatId: '5305215993' },
      });
      await waitUntil(() => deliveredToTelegram.length >= 1);
      expect(deliveredToTelegram[0]).toEqual({
        notifyBindingKey: 'telegram:5305215993',
        text: '搞定！倒计时已经定好啦！',
      });
      expect(mock.calls[0]?.input.env).toMatchObject({
        NGPA_DATA_DIR: dir,
        NGPA_SESSION_ID: s.id,
        NGPA_NOTIFY_BINDING_KEY: 'telegram:5305215993',
      });
      expect(mock.calls[0]?.input.systemPrompt).toContain('Persistent Scheduled Reminders');

      // 2. Wait for `CronScheduler.nudge()` to fire the bridged 150ms timer (much faster than 10s poll!)
      await waitUntil(() => deliveredToTelegram.length >= 2, 3_000);
      expect(deliveredToTelegram[1]?.notifyBindingKey).toBe('telegram:5305215993');
      expect(deliveredToTelegram[1]?.text).toContain('到点啦！强制下班！');

      // 3. `executeCronCli` add/list/disable/enable/delete inheriting NGPA_SESSION_ID & auto-resolving Telegram binding
      const addRes = executeCronCli(
        store,
        ['add', '--in', '30m', '--name', 'Curfew', '--prompt', 'Leave office now', '--json'],
        { env: { NGPA_SESSION_ID: s.id } as NodeJS.ProcessEnv },
      );
      expect(addRes.exitCode).toBe(0);
      const added = JSON.parse(addRes.stdout) as { ok: boolean; job: { id: string; notifyBindingKey?: string } };
      expect(added.ok).toBe(true);
      expect(added.job.notifyBindingKey).toBe('telegram:5305215993');

      const listRes = executeCronCli(store, ['list', '--json'], {
        env: { NGPA_SESSION_ID: s.id } as NodeJS.ProcessEnv,
      });
      expect(listRes.exitCode).toBe(0);
      expect(JSON.parse(listRes.stdout).jobs.some((j: { id: string }) => j.id === added.job.id)).toBe(true);

      expect(executeCronCli(store, ['disable', added.job.id]).exitCode).toBe(0);
      expect(store.getCronJob(added.job.id)?.enabled).toBe(false);
      expect(executeCronCli(store, ['enable', added.job.id]).exitCode).toBe(0);
      expect(store.getCronJob(added.job.id)?.enabled).toBe(true);
      expect(executeCronCli(store, ['delete', added.job.id]).exitCode).toBe(0);
      expect(store.getCronJob(added.job.id)).toBeNull();

      // 4. Real CLI entrypoint `bin/ngpa.mjs --data-dir <dir> cron add ...` works end-to-end!
      const cliOut = execFileSync(
        process.execPath,
        [
          path.resolve('bin/ngpa.mjs'),
          '--data-dir',
          dir,
          'cron',
          'add',
          '--in',
          '45m',
          '--prompt',
          'Drink water',
          '--json',
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, NGPA_SESSION_ID: s.id },
        },
      );
      const cliParsed = JSON.parse(cliOut) as { ok: boolean; job: { id: string; notifyBindingKey?: string } };
      expect(cliParsed.ok).toBe(true);
      expect(cliParsed.job.notifyBindingKey).toBe('telegram:5305215993');
      expect(store.getCronJob(cliParsed.job.id)).not.toBeNull();

      // 5. Pre-existing resumed session (with agentsMdHash set but no systemHintHash) gets ONE-TIME scheduling notice
      const legacySess = store.createSession({ title: 'Legacy Resumed', cwd: dir, runner: 'agy' });
      const currentAgentsHash = coord['agentsMd'].buildSystemPromptSection({
        runner: 'agy',
        cwd: dir,
      }).effectiveHash;
      store.setRunnerSession(legacySess.id, 'agy', {
        sessionId: 'agy-legacy-conv',
        lastMsgSeq: 1,
        agentsMdHash: currentAgentsHash,
      });

      const callsBefore = mock.calls.length;
      await coord.submitMessage({ sessionId: legacySess.id, content: 'hi again', sourceChannel: 'web' });
      await waitUntil(() => mock.calls.length === callsBefore + 1 && coord.getActiveTurnCount() === 0);
      expect(mock.calls[callsBefore]?.input.prompt).toContain(
        'Persistent host-daemon scheduling is available',
      );

      // Next turn on the same resumed session must NOT repeat the notice (prompt cache intact)
      await coord.submitMessage({ sessionId: legacySess.id, content: 'second hi', sourceChannel: 'web' });
      await waitUntil(() => mock.calls.length === callsBefore + 2 && coord.getActiveTurnCount() === 0);
      expect(mock.calls[callsBefore + 1]?.input.prompt).toBe('second hi');
    } finally {
      cron.stop();
      await coord.shutdown();
      store.checkpointAndClose();
    }
  });
});
