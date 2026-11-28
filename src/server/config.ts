import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SystemPreferencesDto } from '../shared/protocol.js';

export interface DaemonConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  lockPath: string;
  transcriptsDir: string;
  agentsDir: string;
  agentsMdPath: string;
  attachmentsDir: string;
  runtimeDir: string;
  configDir: string;
  secretsFile: string;
  secretsKeyFile: string;
  requireAuthEnv: boolean;
  authTokenEnv?: string;
  trustProxy: boolean;
  publicOrigin?: string;
  defaultCwd: string;
  cliPath: string;
  version: string;
}

export interface ConfigOverrides {
  host?: string;
  port?: number;
  dataDir?: string;
  requireAuthEnv?: boolean;
  authTokenEnv?: string;
  trustProxy?: boolean;
  publicOrigin?: string;
  defaultCwd?: string;
}

function resolveDefaultCliPath(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '../../bin/ngpa.mjs'), // src/server/config.ts (tsx)
    path.resolve(moduleDir, '../../../bin/ngpa.mjs'), // dist/server/server/config.js (built)
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

function readPackageVersion(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '../../package.json'), // src/server/config.ts (tsx)
    path.resolve(moduleDir, '../../../package.json'), // dist/server/server/config.js (built)
  ];
  for (const pkgPath of candidates) {
    try {
      if (!fs.existsSync(pkgPath)) continue;
      const raw = fs.readFileSync(pkgPath, 'utf-8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return '0.1.0';
}

function parseBoolEnv(value: string | undefined): boolean {
  if (!value) return false;
  const norm = value.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

export function resolveDataDir(override?: string): string {
  return path.resolve(override ?? process.env.NGPA_DATA_DIR ?? path.join(os.homedir(), '.ng-personal-agents'));
}

export function resolveConfig(overrides: ConfigOverrides = {}): DaemonConfig {
  const host = (overrides.host ?? process.env.NGPA_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const rawPort =
    overrides.port !== undefined
      ? overrides.port
      : Number.parseInt(process.env.NGPA_PORT ?? '3090', 10);
  const port = Number.isFinite(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 3090;

  const dataDir = resolveDataDir(overrides.dataDir);
  const configDir = path.join(dataDir, 'config');
  const defaultCwd = path.resolve(
    overrides.defaultCwd ?? process.env.NGPA_DEFAULT_CWD ?? os.homedir(),
  );

  const authTokenEnv =
    overrides.authTokenEnv !== undefined
      ? overrides.authTokenEnv.trim() || undefined
      : process.env.NGPA_AUTH_TOKEN?.trim() || undefined;

  const publicOrigin =
    overrides.publicOrigin !== undefined
      ? overrides.publicOrigin.trim() || undefined
      : process.env.NGPA_PUBLIC_ORIGIN?.trim() || undefined;

  return {
    host,
    port,
    dataDir,
    dbPath: path.join(dataDir, 'ngpa.db'),
    lockPath: path.join(dataDir, 'ngpa.lock'),
    transcriptsDir: path.join(dataDir, 'transcripts'),
    agentsDir: path.join(dataDir, 'agents'),
    agentsMdPath: path.join(dataDir, 'agents', 'AGENTS.md'),
    attachmentsDir: path.join(dataDir, 'attachments'),
    runtimeDir: path.join(dataDir, 'runtime'),
    configDir,
    secretsFile: path.join(configDir, 'secrets.enc.json'),
    secretsKeyFile: path.join(configDir, 'master.key'),
    requireAuthEnv:
      overrides.requireAuthEnv !== undefined
        ? overrides.requireAuthEnv
        : parseBoolEnv(process.env.NGPA_REQUIRE_AUTH),
    authTokenEnv,
    trustProxy:
      overrides.trustProxy !== undefined
        ? overrides.trustProxy
        : parseBoolEnv(process.env.NGPA_TRUST_PROXY),
    publicOrigin,
    defaultCwd,
    cliPath: resolveDefaultCliPath(),
    version: readPackageVersion(),
  };
}

export function ensureDataDirs(config: DaemonConfig): void {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(path.join(config.transcriptsDir, 'sessions'), { recursive: true });
  fs.mkdirSync(config.agentsDir, { recursive: true });
  fs.mkdirSync(config.attachmentsDir, { recursive: true });
  fs.mkdirSync(config.runtimeDir, { recursive: true });
  fs.mkdirSync(config.configDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(config.configDir, 0o700);
  } catch {
    // ignore on platforms/filesystems without POSIX chmod
  }
}

export function defaultSystemPreferences(config: DaemonConfig): SystemPreferencesDto {
  return {
    defaultCwd: config.defaultCwd,
    defaultRunner: 'claude',
    maxConcurrentTurns: 4,
  };
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Single AES-256-GCM encrypted key-value store backed by `<dataDir>/config/secrets.enc.json`.
 */
export class SecretStore {
  private cache: Record<string, unknown> | null = null;
  private cachedKey: Buffer | null = null;

  constructor(
    private readonly secretsFile: string,
    private readonly keyFile: string,
  ) {}

  private getOrCreateKey(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    const dir = path.dirname(this.keyFile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    if (fs.existsSync(this.keyFile)) {
      const hex = fs.readFileSync(this.keyFile, 'utf-8').trim();
      const key = Buffer.from(hex, 'hex');
      if (key.length !== 32) {
        throw new Error(`Invalid master key length in ${this.keyFile}`);
      }
      this.cachedKey = key;
      return key;
    }

    const key = crypto.randomBytes(32);
    atomicWriteFile(this.keyFile, key.toString('hex') + '\n', 0o600);
    this.cachedKey = key;
    return key;
  }

  private loadAll(): Record<string, unknown> {
    if (this.cache) return this.cache;
    if (!fs.existsSync(this.secretsFile)) {
      this.cache = {};
      return this.cache;
    }

    const raw = JSON.parse(fs.readFileSync(this.secretsFile, 'utf-8')) as EncryptedEnvelope;
    if (raw.v !== 1 || !raw.iv || !raw.tag || typeof raw.data !== 'string') {
      throw new Error(`Invalid encrypted secrets envelope in ${this.secretsFile}`);
    }

    const key = this.getOrCreateKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(raw.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(raw.data, 'base64')),
      decipher.final(),
    ]).toString('utf-8');

    const parsed = JSON.parse(plaintext) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Corrupt secrets payload in ${this.secretsFile}`);
    }
    this.cache = parsed as Record<string, unknown>;
    return this.cache;
  }

  private persistAll(store: Record<string, unknown>): void {
    const key = this.getOrCreateKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(store), 'utf-8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelope: EncryptedEnvelope = {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    };
    atomicWriteFile(this.secretsFile, JSON.stringify(envelope, null, 2) + '\n', 0o600);
    this.cache = store;
  }

  get<T = Record<string, unknown>>(key: string): T | null {
    const all = this.loadAll();
    const val = all[key];
    if (val === undefined || val === null) return null;
    return structuredClone(val) as T;
  }

  set(key: string, value: Record<string, unknown>): void {
    const all = { ...this.loadAll(), [key]: structuredClone(value) };
    this.persistAll(all);
  }

  getString(key: string): string | null {
    const all = this.loadAll();
    const val = all[key];
    return typeof val === 'string' ? val : null;
  }

  setString(key: string, value: string): void {
    const all = { ...this.loadAll(), [key]: value };
    this.persistAll(all);
  }

  has(key: string): boolean {
    const all = this.loadAll();
    return Object.prototype.hasOwnProperty.call(all, key) && all[key] !== undefined;
  }

  delete(key: string): void {
    const all = { ...this.loadAll() };
    delete all[key];
    this.persistAll(all);
  }
}
