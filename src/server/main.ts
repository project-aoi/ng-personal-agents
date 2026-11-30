import fs from 'node:fs';
import type { ServerType } from '@hono/node-server';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type SystemPreferencesDto } from '../shared/protocol.js';
import { AgentsMdManager } from './agents-md/manager.js';
import { createAttachmentHelpers, createHttpApp } from './app.js';
import {
  defaultSystemPreferences,
  ensureDataDirs,
  resolveConfig,
  resolveDataDir,
  SecretStore,
  type ConfigOverrides,
  type DaemonConfig,
} from './config.js';
import { AppStore } from './db/store.js';
import { EventBus } from './events/bus.js';
import { createIMGateway, type CreateIMGatewayOptions } from './im/index.js';
import type { IMGatewayLike, IMHostServices } from './im/types.js';
import { acquireDaemonLock, type DaemonLock } from './lockfile.js';
import { createRunnerRegistry } from './runners/index.js';
import type { RunnerRegistryLike } from './runners/types.js';
import { TurnCoordinator } from './runtime/coordinator.js';
import { CronScheduler, executeCronCli } from './runtime/cron.js';
import { assertStartupSecurity, AuthManager } from './security.js';
import { TranscriptManager } from './transcripts/manager.js';
import { VoiceIpcServer } from './tts/ipc.js';
import { TtsService, canEncodeMp3, probeAudioTools, readTtsConfig, type TtsProvider } from './tts/index.js';

const PREFERENCES_KV_KEY = 'system.preferences';
const DEDUP_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface CreateDaemonOptions extends ConfigOverrides {
  runnerRegistry?: RunnerRegistryLike;
  imGateway?: IMGatewayLike | null;
  /** Optional overrides forwarded to the default `createIMGateway(host, imGatewayOptions)` (e.g. test adapters). */
  imGatewayOptions?: CreateIMGatewayOptions;
  /** Skip creating the default IM gateway when `imGateway` is omitted (useful in isolated core tests). */
  disableAutoIM?: boolean;
  skipLockfile?: boolean;
  skipSignals?: boolean;
  webDistDir?: string;
  ttsProvider?: TtsProvider;
}

export interface DaemonInstance {
  config: DaemonConfig;
  store: AppStore;
  secrets: SecretStore;
  auth: AuthManager;
  bus: EventBus;
  transcripts: TranscriptManager;
  agentsMd: AgentsMdManager;
  coordinator: TurnCoordinator;
  cron: CronScheduler;
  runnerRegistry: RunnerRegistryLike;
  imGateway: IMGatewayLike | null;
  tts: TtsService;
  app: ReturnType<typeof createHttpApp>;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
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
  const agentsMd = new AgentsMdManager(config.agentsMdPath);
  agentsMd.ensureFile();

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
    opts.runnerRegistry ?? createRunnerRegistry({ runtimeDir: config.runtimeDir });

  const { saveAttachmentBuffer, saveAttachmentBufferSync, resolveAttachmentsByIds, deletingAttachments } = createAttachmentHelpers(
    config,
    store,
  );

  const tts = new TtsService({
    dataDir: config.dataDir, secrets, store, bus, saveAttachmentBuffer, provider: opts.ttsProvider,
    onMessageAttachment: (sessionId, messageId, attachment) => transcripts.appendVoiceTranscriptNote(sessionId, messageId, attachment),
  });

  let imGateway: IMGatewayLike | null = opts.imGateway ?? null;
  let cronRef: CronScheduler | null = null;

  const coordinator = new TurnCoordinator({
    config,
    store,
    bus,
    transcripts,
    agentsMd,
    tts,
    runnerRegistry,
    getIMGateway: () => imGateway,
    getPreferences,
    onCronJobsMutated: () => cronRef?.nudge(),
  });

  const cron = new CronScheduler(store, coordinator);
  cronRef = cron;

  const imHost: IMHostServices = {
    dataDir: config.dataDir,
    getDefaultCwd: () => getPreferences().defaultCwd,
    getVoiceSettings: () => tts.getVoiceSettings(),
    prepareVoice: (channel, filePath) => tts.prepareChannelVoice(channel, filePath),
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
        preferVoiceReply: input.preferVoiceReply,
      });
      return { messageId: res.message.id, action: res.action };
    },
    interruptSession: async (sessionId) => (await coordinator.interruptSession(sessionId)).interrupted,
    getAgentsMd: () => agentsMd.read(),
    updateAgentsMd: (content) => {
      const updated = agentsMd.write(content);
      bus.publish({ type: 'agents_md_updated', agentsMd: updated });
      return updated;
    },
    outbox: store.outbox,
    publishEvent: (event) => {
      bus.publish(event);
    },
  };

  if (imGateway === null && !opts.disableAutoIM && opts.imGateway === undefined) {
    imGateway = createIMGateway(imHost, opts.imGatewayOptions);
  }

  const voiceIpc = new VoiceIpcServer({ config, store, tts, coordinator, saveAttachmentBuffer: saveAttachmentBufferSync });
  const app = createHttpApp({
    tts,
    onSessionDeleted: (id) => voiceIpc.forgetSession(id),
    config,
    store,
    auth,
    bus,
    transcripts,
    agentsMd,
    coordinator,
    cron,
    runnerRegistry,
    getIMGateway: () => imGateway,
    getPreferences,
    updatePreferences,
    saveAttachmentBuffer,
    resolveAttachmentsByIds,
    deletingAttachments,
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
    const stoppingTts = tts.abortAll();
    const stoppingVoiceIpc = voiceIpc.stop().catch((error) => console.warn('[ngpa] Could not remove the voice IPC endpoint:', error));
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
    await Promise.all([coordinator.shutdown(), stoppingTts, stoppingVoiceIpc]);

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

    await voiceIpc.start();
    const pruneVoice = () => {
      void tts.pruneTemp().catch(() => undefined);
      try { voiceIpc.prune(); } catch { /* A stale draft must not prevent daemon startup. */ }
    };

    // 2. Ordered startup recovery BEFORE exposing HTTP, IM, or Cron.
    store.outbox.resetSendingToPending();
    store.pruneInboundDedup();
    pruneVoice();
    transcripts.rebuildIndex();
    coordinator.recoverOnStartup();

    dedupPruneTimer = setInterval(() => {
      pruneVoice();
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
    agentsMd,
    coordinator,
    cron,
    runnerRegistry,
    imGateway,
    tts,
    app,
    start: () => start().catch(async (error) => { await stop(); throw error; }),
    stop,
  };
}

// ===================== CLI Entrypoint =====================

interface ParsedCliArgs {
  command: 'start' | 'doctor' | 'token' | 'pair' | 'cron' | 'voice' | 'silent' | 'help';
  positional: string[];
  subArgs: string[];
  overrides: ConfigOverrides;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const overrides: ConfigOverrides = {};
  const positional: string[] = [];
  const subArgs: string[] = [];

  let commandTokenIdx = -1;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if ((a === '--port' || a === '--host' || a === '--data-dir') && argv[i + 1] !== undefined) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    commandTokenIdx = i;
    break;
  }
  const commandToken = commandTokenIdx >= 0 ? argv[commandTokenIdx] : undefined;
  const isCronCmd = commandToken === 'cron' || commandToken === 'schedule';
  const isSilentCmd = commandToken === 'silent' || commandToken === 'noop';
  if (commandToken === 'voice' || commandToken === 'tts' || isSilentCmd) {
    // Strip only the voice-wide data directory option. A text/caption value may start with "--".
    const takesValue = new Set(['--text', '-t', '--text-file', '--voice', '--style', '--lang', '--model',
      '--seed', '--out', '--session', '-s', '--file', '--caption', '--transcript', '--channel', '--note', '-n']);
    for (let i = 0; i < argv.length; i++) {
      if (i === commandTokenIdx) continue;
      const arg = argv[i]!;
      if (arg === '--') { subArgs.push(...argv.slice(i)); break; }
      if (arg === '--data-dir' && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--')) overrides.dataDir = argv[++i]!;
      else if (arg.startsWith('--data-dir=') && arg.length > '--data-dir='.length) overrides.dataDir = arg.slice('--data-dir='.length);
      else {
        subArgs.push(arg);
        if (takesValue.has(arg) && argv[i + 1] !== undefined) subArgs.push(argv[++i]!);
      }
    }
    return { command: isSilentCmd ? 'silent' : 'voice', positional: [], subArgs, overrides };
  }

  const cronValueFlags = new Set([
    '--name',
    '-n',
    '--in',
    '--delay',
    '--duration',
    '--at',
    '--cron',
    '--prompt',
    '-p',
    '--session',
    '-s',
    '--notify',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (isCronCmd && i === commandTokenIdx) {
      continue;
    }
    if (isCronCmd && cronValueFlags.has(arg) && argv[i + 1] !== undefined) {
      subArgs.push(arg, argv[++i]!);
      continue;
    }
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
    } else if (!isCronCmd && (arg === '--help' || arg === '-h')) {
      return { command: 'help', positional: [], subArgs: [], overrides };
    } else if (isCronCmd) {
      subArgs.push(arg);
      if (!arg.startsWith('-')) positional.push(arg);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }

  if (isCronCmd) {
    return { command: 'cron', positional, subArgs, overrides };
  }

  const first = positional[0];
  if (first === 'start' || first === 'doctor' || first === 'token' || first === 'pair') {
    return { command: first, positional: positional.slice(1), subArgs: [], overrides };
  }
  return { command: 'start', positional, subArgs: [], overrides };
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
        '  ngpa cron <add|list|delete|enable|disable> [options] [--data-dir <dir>]',
        '  ngpa voice <generate|send|status|voices> [options] [--data-dir <dir>]',
        '  ngpa silent [--note <text>] [--session <id>] [--json] [--data-dir <dir>]',
      ].join('\n'),
    );
    return;
  }

  if (parsed.command === 'voice' || parsed.command === 'silent') {
    const { executeVoiceCli, executeSilentCli } = await import('./tts/cli.js');
    const execute = parsed.command === 'silent' ? executeSilentCli : executeVoiceCli;
    const { result, exitCode } = await execute(resolveDataDir(parsed.overrides.dataDir), parsed.subArgs);
    console.log(JSON.stringify(result));
    process.exitCode = exitCode;
    return;
  }

  const config = resolveConfig(parsed.overrides);

  if (parsed.command === 'cron') {
    ensureDataDirs(config);
    const store = new AppStore(config.dbPath);
    try {
      const res = executeCronCli(store, parsed.subArgs);
      if (res.stdout) console.log(res.stdout);
      if (res.stderr) console.error(res.stderr);
      if (res.exitCode !== 0) process.exit(res.exitCode);
    } finally {
      store.close();
    }
    return;
  }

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

    const registry = createRunnerRegistry({ runtimeDir: config.runtimeDir });
    const runners = await registry.listAll({ force: true });
    await registry.disposeAll();

    console.log(`ng-personal-agents doctor`);
    console.log(`  Node:        ${process.version}`);
    console.log(`  SQLite:      ${sqliteVer}`);
    console.log(`  Data dir:    ${config.dataDir}`);
    console.log(`  Lockfile:    ${fs.existsSync(config.lockPath) ? 'present' : 'not locked'}`);
    const tts = readTtsConfig(new SecretStore(config.secretsFile, config.secretsKeyFile));
    const audioTools = await probeAudioTools(tts.ffmpegPath);
    console.log(`  FFmpeg:      ${audioTools.ffmpeg ? `ready (libmp3lame: ${audioTools.libmp3lame ? 'yes' : 'no'}, libopus: ${audioTools.libopus ? 'yes' : 'no'})` : 'not found'}`);
    console.log(`  FFprobe:     ${audioTools.ffprobe ? 'ready' : 'not found'}`);
    console.log(`  TTS:         ${!tts.enabled ? 'disabled' : !tts.google.apiKey ? 'missing API Key' : !canEncodeMp3(audioTools) ? 'FFmpeg/libmp3lame required' : `ready (${tts.google.model}, ${tts.google.voice})`}`);
    console.log(`  Runners:`);
    for (const r of runners) {
      const state =
        r.health.available && r.health.authenticated
          ? `ready (${r.health.version ?? 'ok'})`
          : r.health.version
            ? `installed, unauthenticated (${r.health.version} — ${r.health.error ?? 'login required'})`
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
