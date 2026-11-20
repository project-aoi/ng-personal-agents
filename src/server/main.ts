import fs from 'node:fs';
import type { ServerType } from '@hono/node-server';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RUNNER_IDS,
  type RunnerId,
  type RunnerInfoDto,
  type SystemPreferencesDto,
} from '../shared/protocol.js';
import { createAttachmentHelpers, createHttpApp } from './app.js';
import {
  defaultSystemPreferences,
  ensureDataDirs,
  resolveConfig,
  SecretStore,
  type ConfigOverrides,
  type DaemonConfig,
} from './config.js';
import { AppStore } from './db/store.js';
import { EventBus } from './events/bus.js';
import type { IMGatewayLike, IMHostServices } from './im/types.js';
import { acquireDaemonLock, type DaemonLock } from './lockfile.js';
import type {
  AgentRunner,
  RunnerHandle,
  RunnerRegistryLike,
  RunnerRuntimeOptions,
} from './runners/types.js';
import { TurnCoordinator } from './runtime/coordinator.js';
import { CronScheduler } from './runtime/cron.js';
import { assertStartupSecurity, AuthManager } from './security.js';
import { TranscriptManager } from './transcripts/manager.js';

const PREFERENCES_KV_KEY = 'system.preferences';
const DEDUP_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface CreateDaemonOptions extends ConfigOverrides {
  runnerRegistry?: RunnerRegistryLike;
  imGateway?: IMGatewayLike | null;
  /** Skip loading dynamic `./im/index.js` module when `imGateway` is omitted (useful in isolated core tests). */
  disableAutoIM?: boolean;
  skipLockfile?: boolean;
  skipSignals?: boolean;
  webDistDir?: string;
}

export interface DaemonInstance {
  config: DaemonConfig;
  store: AppStore;
  secrets: SecretStore;
  auth: AuthManager;
  bus: EventBus;
  transcripts: TranscriptManager;
  coordinator: TurnCoordinator;
  cron: CronScheduler;
  runnerRegistry: RunnerRegistryLike;
  imGateway: IMGatewayLike | null;
  app: ReturnType<typeof createHttpApp>;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
}

function createFallbackRunnerRegistry(): RunnerRegistryLike {
  const makeStubRunner = (id: RunnerId): AgentRunner => ({
    id,
    label: id.toUpperCase(),
    capabilities: {
      midTurnSteer: false,
      toolStreaming: 'coarse',
      thinkingStreaming: false,
      usage: 'approx',
      supportedEfforts: [],
    },
    async checkHealth() {
      return {
        available: false,
        authenticated: false,
        error: 'Runner module not installed',
        checkedAt: Date.now(),
      };
    },
    async listModels() {
      return [];
    },
    createHandle(): RunnerHandle {
      return {
        fingerprint: { runner: id, cwd: process.cwd() },
        async *runTurn() {
          return {
            finalText: '',
            aborted: false,
            error: {
              message: `Runner "${id}" module is not available`,
              code: 'process_error',
              recoverable: false,
            },
          };
        },
        async abort() {},
        async dispose() {},
      };
    },
  });

  const runners = new Map<RunnerId, AgentRunner>(
    RUNNER_IDS.map((id) => [id, makeStubRunner(id)]),
  );

  const infoFor = async (id: RunnerId): Promise<RunnerInfoDto> => {
    const r = runners.get(id)!;
    return {
      id: r.id,
      label: r.label,
      capabilities: r.capabilities,
      health: await r.checkHealth(),
      models: await r.listModels(),
    };
  };

  return {
    get(id) {
      return runners.get(id)!;
    },
    async listAll() {
      return Promise.all(RUNNER_IDS.map(infoFor));
    },
    async refresh(id) {
      return infoFor(id);
    },
    async disposeAll() {},
  };
}

async function loadDefaultRunnerRegistry(
  options: RunnerRuntimeOptions,
): Promise<RunnerRegistryLike> {
  try {
    const spec: string = new URL('./runners/index.js', import.meta.url).href;
    const mod = (await import(spec)) as {
      createRunnerRegistry?: (opts: RunnerRuntimeOptions) => RunnerRegistryLike;
    };
    if (typeof mod.createRunnerRegistry === 'function') {
      return mod.createRunnerRegistry(options);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'ENOENT') {
      throw err;
    }
  }
  return createFallbackRunnerRegistry();
}

async function loadDefaultIMGateway(host: IMHostServices): Promise<IMGatewayLike | null> {
  try {
    const spec: string = new URL('./im/index.js', import.meta.url).href;
    const mod = (await import(spec)) as {
      createIMGateway?: (h: IMHostServices) => IMGatewayLike;
    };
    if (typeof mod.createIMGateway === 'function') {
      return mod.createIMGateway(host);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'ENOENT') {
      throw err;
    }
  }
  return null;
}

export async function createDaemon(opts: CreateDaemonOptions = {}): Promise<DaemonInstance> {
  const config = resolveConfig(opts);
  ensureDataDirs(config);

  const secrets = new SecretStore(config.secretsFile, config.secretsKeyFile);
  const auth = new AuthManager(secrets, {
    host: config.host,
    requireAuthEnv: config.requireAuthEnv,
    authTokenEnv: config.authTokenEnv,
  });

  // Fail-closed security validation before acquiring locks or binding network sockets.
  assertStartupSecurity({
    host: config.host,
    requireAuthEnv: config.requireAuthEnv,
    hasAuthToken: auth.hasConfiguredToken(),
  });

  const store = new AppStore(config.dbPath);
  const bus = new EventBus();
  const transcripts = new TranscriptManager(store, config.transcriptsDir);

  const getPreferences = (): SystemPreferencesDto => {
    const defaults = defaultSystemPreferences(config);
    const saved = store.getKv<Partial<SystemPreferencesDto>>(PREFERENCES_KV_KEY);
    return {
      ...defaults,
      ...(saved ?? {}),
      maxConcurrentTurns: Math.max(
        1,
        Math.min(32, saved?.maxConcurrentTurns ?? defaults.maxConcurrentTurns),
      ),
    };
  };

  const updatePreferences = (
    patch: Partial<SystemPreferencesDto>,
  ): SystemPreferencesDto => {
    const next: SystemPreferencesDto = {
      ...getPreferences(),
      ...patch,
    };
    store.setKv(PREFERENCES_KV_KEY, next);
    return next;
  };

  const runnerRegistry =
    opts.runnerRegistry ??
    (await loadDefaultRunnerRegistry({ runtimeDir: config.runtimeDir }));

  const { saveAttachmentBuffer, resolveAttachmentsByIds } = createAttachmentHelpers(
    config,
    store,
  );

  let imGateway: IMGatewayLike | null = opts.imGateway ?? null;

  const coordinator = new TurnCoordinator({
    config,
    store,
    bus,
    transcripts,
    runnerRegistry,
    getIMGateway: () => imGateway,
    getPreferences,
  });

  const cron = new CronScheduler(store, coordinator);

  const imHost: IMHostServices = {
    dataDir: config.dataDir,
    getDefaultCwd: () => getPreferences().defaultCwd,
    getSecret: (key) => secrets.get(key),
    setSecret: (key, value) => secrets.set(key, value),
    getKv: (key) => store.getKv(key),
    setKv: (key, value) => store.setKv(key, value),
    claimInboundDedup: (channel, externalId) =>
      store.claimInboundDedup(channel, externalId),
    listSessions: () =>
      store.listSessionRows({ archived: false }).map((row) =>
        store.toSessionDto(row, {
          activeTurnId: coordinator.getActiveTurnId(row.id),
        }),
      ),
    getSession: (sessionId) => {
      const row = store.getSessionRow(sessionId);
      return row
        ? store.toSessionDto(row, {
            activeTurnId: coordinator.getActiveTurnId(row.id),
          })
        : null;
    },
    createSession: (input) => {
      const prefs = getPreferences();
      const cwd = input.cwd ? path.resolve(input.cwd) : prefs.defaultCwd;
      const runner = input.runner ?? prefs.defaultRunner;
      const row = store.createSession({
        title: input.title?.trim() || path.basename(cwd) || 'New Session',
        cwd,
        runner,
        model: input.model ?? (runner === prefs.defaultRunner ? prefs.defaultModel : undefined),
        effort: input.effort ?? (runner === prefs.defaultRunner ? prefs.defaultEffort : undefined),
      });
      transcripts.ensureSessionFile(row);
      transcripts.rebuildIndex();
      const dto = store.toSessionDto(row);
      bus.publish({ type: 'session_upsert', session: dto });
      return dto;
    },
    updateSession: (sessionId, patch) => {
      const prev = store.getSessionRow(sessionId);
      if (!prev) return null;
      const updated = store.updateSession(sessionId, patch);
      if (!updated) return null;
      void coordinator.onSessionUpdated(prev, updated);
      if (patch.title !== undefined) transcripts.rebuildIndex();
      const dto = store.toSessionDto(updated, {
        activeTurnId: coordinator.getActiveTurnId(sessionId),
      });
      bus.publish({ type: 'session_upsert', session: dto });
      return dto;
    },
    clearSessionContext: async (sessionId) => {
      const updated = await coordinator.clearSessionContext(sessionId);
      return updated !== null;
    },
    getBinding: (bindingKey) => store.getBinding(bindingKey),
    listBindingsForSession: (sessionId) => store.listBindingsForSession(sessionId),
    listAllBindings: () => store.listAllBindings(),
    upsertBinding: (input) => {
      const binding = store.upsertBinding(input);
      transcripts.rebuildIndex();
      const sRow = store.getSessionRow(binding.sessionId);
      if (sRow) {
        bus.publish({
          type: 'session_upsert',
          session: store.toSessionDto(sRow, {
            activeTurnId: coordinator.getActiveTurnId(sRow.id),
          }),
        });
      }
      return binding;
    },
    deleteBinding: (bindingKey) => {
      const existing = store.getBinding(bindingKey);
      const ok = store.deleteBinding(bindingKey);
      if (ok && existing) {
        transcripts.rebuildIndex();
        const sRow = store.getSessionRow(existing.sessionId);
        if (sRow) {
          bus.publish({
            type: 'session_upsert',
            session: store.toSessionDto(sRow, {
              activeTurnId: coordinator.getActiveTurnId(sRow.id),
            }),
          });
        }
      }
      return ok;
    },
    saveAttachmentBuffer,
    getSessionAttachmentsDir: (sessionId) =>
      coordinator.getSessionAttachmentsDir(sessionId),
    listRunners: (listOpts) => runnerRegistry.listAll(listOpts),
    submitInboundMessage: async (input) => {
      const res = await coordinator.submitMessage({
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
    interruptSession: (sessionId) => coordinator.interruptSession(sessionId),
    outbox: store.outbox,
    publishEvent: (event) => {
      bus.publish(event);
    },
  };

  if (imGateway === null && !opts.disableAutoIM && opts.imGateway === undefined) {
    imGateway = await loadDefaultIMGateway(imHost);
  }

  const app = createHttpApp({
    config,
    store,
    auth,
    bus,
    transcripts,
    coordinator,
    cron,
    runnerRegistry,
    getIMGateway: () => imGateway,
    getPreferences,
    updatePreferences,
    saveAttachmentBuffer,
    resolveAttachmentsByIds,
    webDistDir: opts.webDistDir,
  });

  let lock: DaemonLock | null = null;
  let server: ServerType | null = null;
  let dedupPruneTimer: ReturnType<typeof setInterval> | null = null;
  let stopping = false;
  let sigintHandler: (() => void) | null = null;
  let sigtermHandler: (() => void) | null = null;

  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;

    if (sigintHandler) {
      process.off('SIGINT', sigintHandler);
      sigintHandler = null;
    }
    if (sigtermHandler) {
      process.off('SIGTERM', sigtermHandler);
      sigtermHandler = null;
    }

    if (dedupPruneTimer) {
      clearInterval(dedupPruneTimer);
      dedupPruneTimer = null;
    }

    // 1. Stop Cron scheduler & close all SSE clients before closing HTTP server.
    cron.stop();
    bus.closeAll();

    if (server) {
      const srv = server;
      server = null;
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(resolve, 3000);
        forceTimer.unref?.();
        srv.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        const withCloseAll = srv as { closeAllConnections?: () => void };
        withCloseAll.closeAllConnections?.();
      });
    }

    // 2. Abort active turns (triggers observer.onComplete to finalize live IM cards) & dispose warm handles.
    await coordinator.shutdown();

    // 3. Stop IM adapters & outbox worker after active turns finalized their live IM cards.
    if (imGateway) {
      try {
        await imGateway.stop();
      } catch {
        // best-effort shutdown
      }
    }

    // 4. Checkpoint WAL, close SQLite, and release PID lockfile.
    try {
      store.checkpointAndClose();
    } catch {
      // ignore if already closed
    }
    lock?.release();
    lock = null;
  };

  const start = async (): Promise<{ host: string; port: number; url: string }> => {
    // 1. Acquire single-instance PID lockfile.
    if (!opts.skipLockfile) {
      lock = acquireDaemonLock(config.lockPath);
    }

    // 2. Ordered startup recovery BEFORE exposing HTTP, IM, or Cron.
    store.outbox.resetSendingToPending();
    store.pruneInboundDedup();
    transcripts.rebuildIndex();
    coordinator.recoverOnStartup();

    dedupPruneTimer = setInterval(() => {
      try {
        store.pruneInboundDedup();
      } catch {
        // non-fatal
      }
    }, DEDUP_PRUNE_INTERVAL_MS);
    dedupPruneTimer.unref?.();

    // 3. Start HTTP server.
    const bound = await new Promise<{ host: string; port: number }>((resolve, reject) => {
      const srv = serve(
        {
          fetch: app.fetch,
          hostname: config.host,
          port: config.port,
        },
        (info: AddressInfo) => {
          resolve({ host: config.host, port: info.port });
        },
      );
      srv.on('error', reject);
      server = srv;
    });

    config.port = bound.port;
    const displayHost = bound.host.includes(':') ? `[${bound.host}]` : bound.host;
    const url = `http://${displayHost}:${bound.port}`;

    // 4. Start IM gateway & Cron scheduler.
    if (imGateway) {
      await imGateway.start();
    }
    cron.start();

    // 5. Register signal handlers.
    if (!opts.skipSignals) {
      let forceArmed = false;
      const onSignal = (signal: string) => {
        if (forceArmed) {
          process.exit(1);
        }
        forceArmed = true;
        console.error(`[ngpa] Received ${signal}, shutting down gracefully...`);
        void stop().then(() => process.exit(0));
      };
      sigintHandler = () => onSignal('SIGINT');
      sigtermHandler = () => onSignal('SIGTERM');
      process.on('SIGINT', sigintHandler);
      process.on('SIGTERM', sigtermHandler);
    }

    return { host: bound.host, port: bound.port, url };
  };

  return {
    config,
    store,
    secrets,
    auth,
    bus,
    transcripts,
    coordinator,
    cron,
    runnerRegistry,
    imGateway,
    app,
    start,
    stop,
  };
}

// ===================== CLI Entrypoint =====================

interface ParsedCliArgs {
  command: 'start' | 'doctor' | 'token' | 'pair' | 'help';
  positional: string[];
  overrides: ConfigOverrides;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const overrides: ConfigOverrides = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port' && argv[i + 1]) {
      overrides.port = Number.parseInt(argv[++i]!, 10);
    } else if (arg.startsWith('--port=')) {
      overrides.port = Number.parseInt(arg.slice('--port='.length), 10);
    } else if (arg === '--host' && argv[i + 1]) {
      overrides.host = argv[++i]!;
    } else if (arg.startsWith('--host=')) {
      overrides.host = arg.slice('--host='.length);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      overrides.dataDir = argv[++i]!;
    } else if (arg.startsWith('--data-dir=')) {
      overrides.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--help' || arg === '-h') {
      return { command: 'help', positional: [], overrides };
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }

  const first = positional[0];
  if (first === 'start' || first === 'doctor' || first === 'token' || first === 'pair') {
    return { command: first, positional: positional.slice(1), overrides };
  }
  return { command: 'start', positional, overrides };
}

async function runCli(argv: string[]): Promise<void> {
  const parsed = parseCliArgs(argv);

  if (parsed.command === 'help') {
    console.log(
      [
        'ng-personal-agents (ngpa)',
        '',
        'Usage:',
        '  ngpa [start] [--host 127.0.0.1] [--port 3090] [--data-dir <dir>]',
        '  ngpa doctor [--data-dir <dir>]',
        '  ngpa token [custom-token] [--data-dir <dir>]',
        '  ngpa pair <code> [--host 127.0.0.1] [--port 3090] [--data-dir <dir>]',
      ].join('\n'),
    );
    return;
  }

  const config = resolveConfig(parsed.overrides);

  if (parsed.command === 'token') {
    ensureDataDirs(config);
    const secrets = new SecretStore(config.secretsFile, config.secretsKeyFile);
    const auth = new AuthManager(secrets, {
      host: config.host,
      requireAuthEnv: config.requireAuthEnv,
    });
    const custom = parsed.positional[0];
    if (custom) {
      auth.setStoredToken(custom);
      console.log(`Updated access token in ${config.secretsFile} (existing cookies invalidated).`);
    } else {
      const { token } = auth.generateAndStoreToken();
      console.log(`Generated new access token (save it now — shown once):`);
      console.log(token);
    }
    return;
  }

  if (parsed.command === 'doctor') {
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    const sqliteVer = (
      store.db.prepare('SELECT sqlite_version() AS v').get() as { v: string }
    ).v;
    store.checkpointAndClose();

    const registry = await loadDefaultRunnerRegistry({ runtimeDir: config.runtimeDir });
    const runners = await registry.listAll({ force: true });
    await registry.disposeAll();

    console.log(`ng-personal-agents doctor`);
    console.log(`  Node:        ${process.version}`);
    console.log(`  SQLite:      ${sqliteVer}`);
    console.log(`  Data dir:    ${config.dataDir}`);
    console.log(`  Lockfile:    ${fs.existsSync(config.lockPath) ? 'present' : 'not locked'}`);
    console.log(`  Runners:`);
    for (const r of runners) {
      const state = r.health.available
        ? r.health.authenticated
          ? `ready (${r.health.version ?? 'ok'})`
          : `installed, unauthenticated (${r.health.error ?? 'login required'})`
        : `unavailable (${r.health.error ?? 'not found'})`;
      console.log(`    - ${r.id}: ${state}`);
    }
    return;
  }

  if (parsed.command === 'pair') {
    const code = parsed.positional[0]?.trim();
    if (!code) {
      console.error('Usage: ngpa pair <code>');
      process.exit(1);
    }
    const baseUrl = `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.authTokenEnv) {
      headers.Authorization = `Bearer ${config.authTokenEnv}`;
    }
    const res = await fetch(`${baseUrl}/api/im/pairing/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      approved?: { channel?: string; chatId?: string };
      error?: string;
    };
    if (!res.ok) {
      console.error(`Pairing failed (${res.status}): ${json.error ?? 'unknown error'}`);
      process.exit(1);
    }
    console.log(
      `Approved ${json.approved?.channel ?? 'im'}:${json.approved?.chatId ?? 'unknown'}`,
    );
    return;
  }

  // Default: start daemon
  const daemon = await createDaemon(parsed.overrides);
  const { url } = await daemon.start();
  console.log(`[ngpa] Daemon v${daemon.config.version} listening on ${url}`);
  console.log(`[ngpa] Data directory: ${daemon.config.dataDir}`);
}

const isDirectEntry = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`[ngpa] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
