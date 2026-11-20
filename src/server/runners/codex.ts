import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  BackendVariant,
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
import {
  detectCliVersion,
  execCommand,
  expandHomePath,
} from './process.js';

const CODEX_CAPABILITIES: RunnerCapabilities = {
  midTurnSteer: true,
  toolStreaming: 'coarse',
  thinkingStreaming: true,
  usage: 'approx',
  supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  supportsBackendVariant: false,
};

const CODEX_FALLBACK_MODELS: RunnerModelDto[] = [
  {
    id: 'gpt-5.4',
    label: 'GPT-5.4',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
];

interface CachedModelEntry {
  slug?: unknown;
  display_name?: unknown;
  description?: unknown;
  visibility?: unknown;
  priority?: unknown;
  context_window?: unknown;
  model_provider_id?: unknown;
  business_metadata?: unknown;
  supported_reasoning_levels?: unknown;
}

interface ModelWithMeta extends RunnerModelDto {
  priority: number;
  providerStrength: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function extractEfforts(model: CachedModelEntry): string[] | undefined {
  if (!Array.isArray(model.supported_reasoning_levels)) return undefined;
  const efforts = Array.from(
    new Set(
      model.supported_reasoning_levels
        .filter(isObject)
        .map((level) => asString(level.effort)?.toLowerCase() ?? '')
        .filter(Boolean),
    ),
  );
  return efforts.length > 0 ? efforts : undefined;
}

function extractBackendVariants(
  model: CachedModelEntry,
): RunnerModelDto['backendVariants'] | undefined {
  if (!isObject(model.business_metadata) || !isObject(model.business_metadata.variants)) {
    return undefined;
  }
  const variants = model.business_metadata.variants;
  const hasStandard = typeof variants.standard_key === 'string';
  const hasMax = typeof variants.max_key === 'string';
  if (!hasStandard && !hasMax) return undefined;

  const standardWindow =
    typeof variants.standard_context_window === 'number'
      ? variants.standard_context_window
      : typeof model.context_window === 'number'
        ? model.context_window
        : undefined;
  const maxWindow =
    typeof variants.max_context_window === 'number'
      ? variants.max_context_window
      : undefined;

  const list: Array<{ id: BackendVariant; label: string; contextWindow?: number }> = [];
  if (hasStandard) {
    list.push({
      id: 'standard',
      label: 'Standard',
      ...(standardWindow !== undefined ? { contextWindow: standardWindow } : {}),
    });
  }
  if (hasMax) {
    list.push({
      id: 'max',
      label: 'Max',
      ...(maxWindow !== undefined ? { contextWindow: maxWindow } : {}),
    });
  }
  return list;
}

function providerFromCachePath(cachePath: string): string | undefined {
  const segments = path.normalize(cachePath).split(path.sep).filter(Boolean);
  for (const marker of ['model-provider', 'model-catalog']) {
    const idx = segments.lastIndexOf(marker);
    if (idx >= 0 && idx + 1 < segments.length) {
      return segments[idx + 1] || undefined;
    }
  }
  return undefined;
}

/**
 * Shared parser for Codex & TraeX `models_cache.json` files (supports multi-file
 * provider deduplication & TraeX `business_metadata.variants`).
 */
export function parseCodexModelsCacheFiles(
  cachePaths: string[],
  defaultModelProvider?: string,
): RunnerModelDto[] {
  const existing = cachePaths.filter((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  if (existing.length === 0) return [];

  const byId = new Map<string, ModelWithMeta>();

  for (const cachePath of existing) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } catch {
      continue;
    }
    if (!isObject(parsed) || !Array.isArray(parsed.models)) continue;
    const pathProvider = providerFromCachePath(cachePath);

    for (const raw of parsed.models) {
      if (!isObject(raw)) continue;
      const model = raw as CachedModelEntry;
      if (model.visibility !== 'list') continue;
      const slug = asString(model.slug);
      if (!slug) continue;

      const explicitProvider = asString(model.model_provider_id);
      const modelProvider = explicitProvider || pathProvider || defaultModelProvider;
      const providerStrength = explicitProvider
        ? 3
        : pathProvider
          ? 2
          : defaultModelProvider
            ? 1
            : 0;
      const supportedEfforts = extractEfforts(model);
      const backendVariants = extractBackendVariants(model);
      const priority =
        typeof model.priority === 'number' && Number.isFinite(model.priority)
          ? model.priority
          : 999;

      const candidate: ModelWithMeta = {
        id: slug,
        label: asString(model.display_name) ?? slug,
        ...(asString(model.description) ? { description: asString(model.description) } : {}),
        ...(modelProvider ? { modelProvider } : {}),
        ...(supportedEfforts ? { supportedEfforts } : {}),
        ...(backendVariants ? { backendVariants } : {}),
        priority,
        providerStrength,
      };

      const prev = byId.get(slug);
      if (!prev) {
        byId.set(slug, candidate);
        continue;
      }

      if (candidate.providerStrength > prev.providerStrength) {
        prev.modelProvider = candidate.modelProvider;
        prev.providerStrength = candidate.providerStrength;
        prev.supportedEfforts = candidate.supportedEfforts
          ? [...candidate.supportedEfforts]
          : undefined;
        prev.backendVariants = candidate.backendVariants
          ? [...candidate.backendVariants]
          : undefined;
      } else if (
        candidate.providerStrength === prev.providerStrength &&
        prev.modelProvider === candidate.modelProvider
      ) {
        if (!prev.supportedEfforts && candidate.supportedEfforts) {
          prev.supportedEfforts = [...candidate.supportedEfforts];
        }
        if (!prev.backendVariants && candidate.backendVariants) {
          prev.backendVariants = [...candidate.backendVariants];
        }
      }
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => a.priority - b.priority)
    .map(({ priority: _p, providerStrength: _s, ...dto }) => dto);
}

export function resolveCodexHome(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string {
  const home = env.HOME || os.homedir();
  const explicit = env.CODEX_HOME?.trim();
  return explicit ? expandHomePath(explicit, home) : path.join(home, '.codex');
}

function checkCodexAuthFile(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): { authenticated: boolean; authSummary?: string } {
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY']) {
    if (env[key]?.trim()) {
      return { authenticated: true, authSummary: `env:${key}` };
    }
  }

  const authPath = path.join(resolveCodexHome(env), 'auth.json');
  try {
    if (!fs.existsSync(authPath)) return { authenticated: false };
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8')) as unknown;
    if (!isObject(parsed)) return { authenticated: false };
    const hasTokens = isObject(parsed.tokens) && Object.keys(parsed.tokens).length > 0;
    const hasApiKey = !!asString(parsed.OPENAI_API_KEY);
    if (!hasTokens && !hasApiKey) return { authenticated: false };
    const mode = asString(parsed.auth_mode) ?? (hasTokens ? 'oauth' : 'api_key');
    return { authenticated: true, authSummary: `auth.json (${mode})` };
  } catch {
    return { authenticated: false };
  }
}

export class CodexRunner implements AgentRunner {
  readonly id = 'codex' as const;
  readonly label = 'Codex';
  readonly capabilities: RunnerCapabilities = CODEX_CAPABILITIES;

  private readonly command: string;
  private readonly runtimeDir: string;
  private readonly idleTimeoutMs?: number;
  private readonly activeHandles = new Set<RunnerHandle>();
  private cachedHealth: RunnerHealthDto | null = null;
  private cachedVersion: { binaryPath?: string; version?: string; error?: string } | null = null;

  constructor(options: RunnerRuntimeOptions & { idleTimeoutMs?: number }) {
    this.command =
      options.commandOverrides?.codex?.trim() ||
      process.env.CODEX_COMMAND?.trim() ||
      'codex';
    this.runtimeDir = options.runtimeDir;
    this.idleTimeoutMs = options.idleTimeoutMs;
  }

  async checkHealth(opts?: { force?: boolean }): Promise<RunnerHealthDto> {
    if (!opts?.force && this.cachedHealth) {
      return this.cachedHealth;
    }

    const versionInfo =
      !opts?.force && this.cachedVersion
        ? this.cachedVersion
        : await detectCliVersion(this.command, ['--version']);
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

    let authenticated = false;
    let authSummary: string | undefined;

    if (process.env.OPENAI_API_KEY?.trim() || process.env.CODEX_API_KEY?.trim()) {
      authenticated = true;
      authSummary = process.env.OPENAI_API_KEY?.trim() ? 'env:OPENAI_API_KEY' : 'env:CODEX_API_KEY';
    } else {
      const loginRes = await execCommand(this.command, ['login', 'status'], {
        timeoutMs: 4_000,
      });
      const combined = `${loginRes.stdout}\n${loginRes.stderr}`.trim();
      if (loginRes.ok && combined && !/not logged in/i.test(combined)) {
        authenticated = true;
        authSummary = combined.split(/\r?\n/)[0]?.trim();
      } else {
        const fileCheck = checkCodexAuthFile(process.env);
        authenticated = fileCheck.authenticated;
        authSummary = fileCheck.authSummary;
      }
    }

    const health: RunnerHealthDto = {
      available: authenticated,
      binaryPath: versionInfo.binaryPath,
      version: versionInfo.version,
      authenticated,
      ...(authSummary ? { authSummary } : {}),
      ...(!authenticated
        ? { error: 'Codex CLI is not logged in (run `codex login` or set OPENAI_API_KEY)' }
        : {}),
      checkedAt: Date.now(),
    };
    this.cachedHealth = health;
    return health;
  }

  async listModels(): Promise<RunnerModelDto[]> {
    const cachePath = path.join(resolveCodexHome(process.env), 'models_cache.json');
    const cached = parseCodexModelsCacheFiles([cachePath]);
    return cached.length > 0 ? cached : CODEX_FALLBACK_MODELS.map((m) => ({ ...m }));
  }

  createHandle(_sessionId: string): RunnerHandle {
    const handle = new AppServerHandle(
      {
        runnerId: 'codex',
        label: 'Codex',
        command: this.command,
        serviceName: 'ng-personal-agents',
        instructionsMode: 'model_instructions_file',
        instructionsFilePath: path.join(this.runtimeDir, 'codex-instructions.md'),
        includeWebSearchMode: true,
        mcpServersMode: 'default',
        includeSteerClientUserMessageId: true,
        idleTimeoutMs: this.idleTimeoutMs,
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
