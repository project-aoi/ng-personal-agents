import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  RunnerCapabilities,
  RunnerHealthDto,
  RunnerModelDto,
} from '../../shared/protocol.js';
import type {
  AgentRunner,
  RunnerHandle,
  RunnerRuntimeOptions,
} from './types.js';
import { AppServerHandle } from './app-server.js';
import { parseCodexModelsCacheFiles } from './codex.js';
import {
  createCachedCatalog,
  detectCliVersion,
  execCommand,
  expandHomePath,
  type CachedCatalog,
} from './process.js';

const TRAEX_CAPABILITIES: RunnerCapabilities = {
  midTurnSteer: true,
  toolStreaming: 'coarse',
  thinkingStreaming: true,
  usage: 'approx',
  supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  supportsBackendVariant: true,
};

interface TraexCliModelRaw {
  name?: unknown;
  real_name?: unknown;
  provider?: unknown;
  description?: unknown;
}

export interface TraexAuthContext {
  authMode?: string;
  hasOpenAiApiKey: boolean;
  userId?: string;
}

export interface TraexModelSelectionResult {
  model: string;
  modelProvider?: string;
  correctedLegacySelection: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function maskUserId(value: string): string {
  if (value.length <= 8) return '****';
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

export function resolveTraeHome(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string {
  const home = env.HOME || os.homedir();
  const explicit = env.TRAE_HOME?.trim();
  return explicit ? expandHomePath(explicit, home) : path.join(home, '.trae');
}

function expandSingleWildcardPaths(baseDir: string, relativePattern: string): string[] {
  const segments = relativePattern.split('/').filter(Boolean);
  let bases = [baseDir];
  for (const segment of segments) {
    if (segment !== '*') {
      bases = bases.map((base) => path.join(base, segment));
      continue;
    }
    const next: string[] = [];
    for (const base of bases) {
      try {
        for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            next.push(path.join(base, entry.name));
          }
        }
      } catch {
        // Directory does not exist or is unreadable.
      }
    }
    bases = next;
  }
  return bases;
}

export function resolveTraexModelCachePaths(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string[] {
  const traeHome = resolveTraeHome(env);
  const paths = new Set<string>([
    path.join(traeHome, 'cli', 'models_cache.json'),
    ...expandSingleWildcardPaths(traeHome, 'model-provider/*/models_cache.json'),
    ...expandSingleWildcardPaths(traeHome, 'cli/model-catalog/*/models_cache.json'),
  ]);
  return Array.from(paths);
}

export function readTraexCachedModels(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): RunnerModelDto[] {
  return parseCodexModelsCacheFiles(resolveTraexModelCachePaths(env), 'trae');
}

/**
 * Normalizes `traex models --json` output and enriches each model with
 * `supportedEfforts` and `backendVariants` from local `models_cache.json` files.
 */
export function normalizeTraexCliModels(
  stdout: string,
  cachedModels: RunnerModelDto[] = [],
): RunnerModelDto[] {
  const parsed = JSON.parse(stdout) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('TraeX models output is not a JSON array');
  }

  const cachedByName = new Map<string, RunnerModelDto>();
  for (const model of cachedModels) {
    cachedByName.set(model.id.toLowerCase(), model);
    if (model.label) cachedByName.set(model.label.toLowerCase(), model);
  }

  const models: RunnerModelDto[] = [];
  const seen = new Set<string>();

  for (const raw of parsed) {
    if (!isObject(raw)) continue;
    const item = raw as TraexCliModelRaw;
    const id = asString(item.name);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const realName = asString(item.real_name);
    const cached = cachedByName.get((realName || id).toLowerCase()) ?? cachedByName.get(id.toLowerCase());
    const modelProvider = asString(item.provider) || cached?.modelProvider;
    const description = asString(item.description) || cached?.description;

    models.push({
      id,
      label: realName || cached?.label || id,
      ...(description ? { description } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(cached?.supportedEfforts ? { supportedEfforts: [...cached.supportedEfforts] } : {}),
      ...(cached?.backendVariants ? { backendVariants: [...cached.backendVariants] } : {}),
    });
  }

  if (models.length === 0) {
    throw new Error('TraeX models output did not contain any models');
  }
  return models;
}

export function readTraexAuthContext(
  authFile: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): TraexAuthContext {
  let parsed: Record<string, unknown> = {};
  try {
    if (fs.existsSync(authFile)) {
      const raw = JSON.parse(fs.readFileSync(authFile, 'utf8')) as unknown;
      if (isObject(raw)) parsed = raw;
    }
  } catch {
    // Malformed auth.json is handled cleanly as unauthenticated.
  }

  const traeSection = isObject(parsed.trae) ? parsed.trae : undefined;
  return {
    authMode: asString(parsed.auth_mode),
    hasOpenAiApiKey: !!asString(env.OPENAI_API_KEY) || !!asString(parsed.OPENAI_API_KEY),
    userId: asString(traeSection?.user_id),
  };
}

/**
 * Faithful port of `happyclaw/src/traex-model-selection.ts`:
 * Repairs legacy lower-case model selections (e.g. `gpt-5.6-sol` under provider
 * `openai`) when the user is authenticated with `auth_mode === 'trae'` without
 * an `OPENAI_API_KEY` and the `trae` catalog has a unique case-insensitive match
 * (e.g. `GPT-5.6-Sol`).
 */
export function resolveTraexModelSelection(
  model: string,
  models: RunnerModelDto[],
  auth: TraexAuthContext,
): TraexModelSelectionResult {
  const exact = models.find((candidate) => candidate.id === model);
  const exactSelection: TraexModelSelectionResult = {
    model,
    modelProvider: exact?.modelProvider,
    correctedLegacySelection: false,
  };

  const normalized = model.toLocaleLowerCase('en-US');
  if (
    model !== normalized ||
    exact?.modelProvider !== 'openai' ||
    auth.authMode !== 'trae' ||
    auth.hasOpenAiApiKey
  ) {
    return exactSelection;
  }

  const traeMatches = models.filter(
    (candidate) =>
      candidate.modelProvider === 'trae' &&
      candidate.id.toLocaleLowerCase('en-US') === normalized,
  );
  if (traeMatches.length !== 1) return exactSelection;

  return {
    model: traeMatches[0]!.id,
    modelProvider: 'trae',
    correctedLegacySelection: true,
  };
}

export class TraexRunner implements AgentRunner {
  readonly id = 'traex' as const;
  readonly label = 'TraeX';
  readonly capabilities: RunnerCapabilities = TRAEX_CAPABILITIES;

  private readonly command: string;
  private readonly idleTimeoutMs?: number;
  private readonly envOverride?: Record<string, string | undefined>;
  private readonly activeHandles = new Set<RunnerHandle>();
  private readonly modelCatalog: CachedCatalog<RunnerModelDto>;
  private cachedHealth: RunnerHealthDto | null = null;
  private cachedVersion: { binaryPath?: string; version?: string; error?: string } | null = null;

  constructor(
    options: RunnerRuntimeOptions & {
      idleTimeoutMs?: number;
      env?: Record<string, string | undefined>;
    },
  ) {
    this.command =
      options.commandOverrides?.traex?.trim() ||
      process.env.TRAEX_COMMAND?.trim() ||
      process.env.HAPPYCLAW_TRAEX_COMMAND?.trim() ||
      'traex';
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.envOverride = options.env;

    this.modelCatalog = createCachedCatalog<RunnerModelDto>({
      refreshIntervalMs: 5 * 60 * 1000,
      firstCallBudgetMs: 2_500,
      fallback: () => readTraexCachedModels(this.effectiveEnv()),
      fetch: async () => {
        const cached = readTraexCachedModels(this.effectiveEnv());
        const res = await execCommand(this.command, ['models', '--json'], {
          timeoutMs: 5_000,
          env: this.envOverride,
        });
        if (!res.stdout.trim()) {
          return cached;
        }
        return normalizeTraexCliModels(res.stdout, cached);
      },
    });
  }

  private effectiveEnv(): NodeJS.ProcessEnv | Record<string, string | undefined> {
    return this.envOverride ? { ...process.env, ...this.envOverride } : process.env;
  }

  async checkHealth(opts?: { force?: boolean }): Promise<RunnerHealthDto> {
    if (!opts?.force && this.cachedHealth) {
      return this.cachedHealth;
    }

    const env = this.effectiveEnv();
    const versionInfo =
      !opts?.force && this.cachedVersion
        ? this.cachedVersion
        : await detectCliVersion(this.command, ['--version'], this.envOverride);
    if (versionInfo.version) {
      this.cachedVersion = versionInfo;
    }

    if (!versionInfo.version) {
      const health: RunnerHealthDto = {
        available: false,
        binaryPath: versionInfo.binaryPath,
        authenticated: false,
        error: versionInfo.error ?? `Command not found: ${this.command}`,
        checkedAt: Date.now(),
      };
      this.cachedHealth = health;
      return health;
    }

    const authFile = path.join(resolveTraeHome(env), 'cli', 'auth.json');
    const auth = readTraexAuthContext(authFile, env);
    const authenticated = Boolean(auth.authMode || auth.hasOpenAiApiKey);

    const summaryParts: string[] = [];
    if (auth.authMode) summaryParts.push(`mode:${auth.authMode}`);
    if (auth.userId) summaryParts.push(`user:${maskUserId(auth.userId)}`);
    if (!auth.authMode && auth.hasOpenAiApiKey) summaryParts.push('env:OPENAI_API_KEY');

    const health: RunnerHealthDto = {
      available: authenticated,
      binaryPath: versionInfo.binaryPath,
      version: versionInfo.version,
      authenticated,
      ...(summaryParts.length > 0 ? { authSummary: summaryParts.join(' · ') } : {}),
      ...(!authenticated
        ? { error: `TraeX authentication not found in ${authFile} or OPENAI_API_KEY` }
        : {}),
      checkedAt: Date.now(),
    };
    this.cachedHealth = health;
    return health;
  }

  async listModels(opts?: { force?: boolean }): Promise<RunnerModelDto[]> {
    return this.modelCatalog.get(opts);
  }

  async resolveModelSelection(selection: {
    model?: string;
    modelProvider?: string;
    providerSessionId?: string;
  }): Promise<{
    model?: string;
    modelProvider?: string;
    dropProviderSession?: boolean;
  }> {
    if (!selection.model) {
      return {
        model: selection.model,
        modelProvider: selection.modelProvider,
      };
    }

    const env = this.effectiveEnv();
    const models = await this.listModels();
    const authFile = path.join(resolveTraeHome(env), 'cli', 'auth.json');
    const auth = readTraexAuthContext(authFile, env);
    const resolved = resolveTraexModelSelection(selection.model, models, auth);

    if (resolved.correctedLegacySelection) {
      return {
        model: resolved.model,
        modelProvider: resolved.modelProvider,
        // A resumed TraeX thread locks its initial ModelClient/AuthManager,
        // so repairing a legacy OpenAI selection must drop the stale thread.
        dropProviderSession: true,
      };
    }

    return {
      model: resolved.model,
      modelProvider: selection.modelProvider ?? resolved.modelProvider,
      dropProviderSession: false,
    };
  }

  createHandle(_sessionId: string): RunnerHandle {
    // All 6 TraeX app-server deltas vs Codex:
    // 1. Top-level `developerInstructions` (not `config.model_instructions_file`)
    // 2. No `config.web_search_mode`
    // 3. No `config.mcp_servers` (`mcpServersMode: 'none'`)
    // 4. `turn/steer` WITHOUT Codex-only `clientUserMessageId`
    // 5. `modelProvider` passed on `thread/*` & `turn/start`
    // 6. `config.model_backend_variant` ('standard'|'max') + TraeX context-overflow regex
    const handle = new AppServerHandle(
      {
        runnerId: 'traex',
        label: 'TraeX',
        command: this.command,
        serviceName: 'ng-personal-agents',
        instructionsMode: 'developer_instructions',
        includeWebSearchMode: false,
        mcpServersMode: 'none',
        includeSteerClientUserMessageId: false,
        idleTimeoutMs: this.idleTimeoutMs,
        env: this.envOverride,
      },
      (h) => {
        this.activeHandles.delete(h);
      },
    );
    this.activeHandles.add(handle);
    return handle;
  }

  async disposeAll(): Promise<void> {
    await Promise.allSettled([...this.activeHandles].map((h) => h.dispose()));
    this.activeHandles.clear();
  }
}
