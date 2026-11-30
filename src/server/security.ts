import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SecretStore } from './config.js';

export const SESSION_COOKIE_NAME = 'ngpa_session';
const COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days
const AUTH_TOKEN_SECRET_KEY = 'auth.token';
const COOKIE_SIGNING_SECRET_KEY = 'auth.cookie_secret';

interface StoredAuthToken {
  salt: string;
  hash: string;
  epoch: string;
  updatedAt: number;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === 'localhost'
  );
}

export function assertStartupSecurity(opts: {
  host: string;
  requireAuthEnv: boolean;
  hasAuthToken: boolean;
}): void {
  const needsAuth = !isLoopbackHost(opts.host) || opts.requireAuthEnv;
  if (needsAuth && !opts.hasAuthToken) {
    throw new Error(
      `Refusing to start on non-loopback/auth-required bind (${opts.host}) without an access token. ` +
        `Set NGPA_AUTH_TOKEN or run "ngpa token" first.`,
    );
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function hashAccessToken(token: string, salt?: string): { salt: string; hash: string } {
  const effectiveSalt = salt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(token, effectiveSalt, 64).toString('hex');
  return { salt: effectiveSalt, hash: derived };
}

export function verifyAccessTokenHash(token: string, salt: string, expectedHash: string): boolean {
  const derived = crypto.scryptSync(token, salt, 64).toString('hex');
  return timingSafeStringEqual(derived, expectedHash);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

export function isSecureRequest(
  requestUrl: string,
  headers: Headers,
  trustProxy: boolean,
): boolean {
  if (trustProxy) {
    const forwardedProto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (forwardedProto === 'https') return true;
    if (forwardedProto === 'http') return false;
  }
  try {
    return new URL(requestUrl).protocol === 'https:';
  } catch {
    return false;
  }
}

export class AuthManager {
  private readonly envTokenHash: { salt: string; hash: string; epoch: string } | null;

  constructor(
    private readonly secrets: SecretStore,
    private readonly opts: {
      host: string;
      requireAuthEnv: boolean;
      authTokenEnv?: string;
    },
  ) {
    if (opts.authTokenEnv) {
      const salt = crypto.createHash('sha256').update('ngpa-env-token-salt').digest('hex').slice(0, 32);
      const hashed = hashAccessToken(opts.authTokenEnv, salt);
      const epoch = crypto
        .createHash('sha256')
        .update(`env:${hashed.hash}`)
        .digest('hex')
        .slice(0, 16);
      this.envTokenHash = { salt: hashed.salt, hash: hashed.hash, epoch };
    } else {
      this.envTokenHash = null;
    }
  }

  hasConfiguredToken(): boolean {
    if (this.envTokenHash) return true;
    const stored = this.secrets.get<StoredAuthToken>(AUTH_TOKEN_SECRET_KEY);
    return !!(stored && stored.salt && stored.hash && stored.epoch);
  }

  isAuthRequired(): boolean {
    if (!isLoopbackHost(this.opts.host) || this.opts.requireAuthEnv) {
      return true;
    }
    // On loopback, auth is zero-friction unless explicitly required via NGPA_REQUIRE_AUTH=1.
    return false;
  }

  setStoredToken(token: string): { epoch: string } {
    const trimmed = token.trim();
    if (trimmed.length < 8) {
      throw new Error('Access token must be at least 8 characters long');
    }
    const { salt, hash } = hashAccessToken(trimmed);
    const epoch = crypto.randomBytes(8).toString('hex');
    const payload: StoredAuthToken = {
      salt,
      hash,
      epoch,
      updatedAt: Date.now(),
    };
    this.secrets.set(AUTH_TOKEN_SECRET_KEY, payload as unknown as Record<string, unknown>);
    return { epoch };
  }

  generateAndStoreToken(): { token: string; epoch: string } {
    const token = `ngpa_${crypto.randomBytes(24).toString('base64url')}`;
    const { epoch } = this.setStoredToken(token);
    return { token, epoch };
  }

  private getCurrentTokenRecord(): { salt: string; hash: string; epoch: string } | null {
    if (this.envTokenHash) return this.envTokenHash;
    const stored = this.secrets.get<StoredAuthToken>(AUTH_TOKEN_SECRET_KEY);
    if (!stored?.salt || !stored?.hash || !stored?.epoch) return null;
    return stored;
  }

  private getOrCreateCookieSecret(): string {
    const existing = this.secrets.getString(COOKIE_SIGNING_SECRET_KEY);
    if (existing) return existing;
    const generated = crypto.randomBytes(32).toString('hex');
    this.secrets.setString(COOKIE_SIGNING_SECRET_KEY, generated);
    return generated;
  }

  verifyToken(candidate: string): boolean {
    const record = this.getCurrentTokenRecord();
    if (!record) return false;
    return verifyAccessTokenHash(candidate.trim(), record.salt, record.hash);
  }

  issueSessionCookie(): string {
    const record = this.getCurrentTokenRecord();
    const epoch = record?.epoch ?? 'none';
    const issuedAt = String(Date.now());
    const payload = `v1.${epoch}.${issuedAt}`;
    const sig = crypto
      .createHmac('sha256', this.getOrCreateCookieSecret())
      .update(payload)
      .digest('hex');
    return `${payload}.${sig}`;
  }

  verifySessionCookie(cookieValue: string | undefined): boolean {
    if (!cookieValue) return false;
    const record = this.getCurrentTokenRecord();
    if (!record) return false;

    const parts = cookieValue.split('.');
    if (parts.length !== 4) return false;
    const [version, epoch, issuedAt, providedSig] = parts;
    if (version !== 'v1' || !epoch || !issuedAt || !providedSig) return false;
    if (epoch !== record.epoch) return false;

    const issuedMs = Number.parseInt(issuedAt, 10);
    if (!Number.isFinite(issuedMs)) return false;
    if (Date.now() - issuedMs > COOKIE_MAX_AGE_SEC * 1000) return false;

    const payload = `${version}.${epoch}.${issuedAt}`;
    const expectedSig = crypto
      .createHmac('sha256', this.getOrCreateCookieSecret())
      .update(payload)
      .digest('hex');
    return timingSafeStringEqual(providedSig, expectedSig);
  }

  isRequestAuthenticated(headers: Headers): boolean {
    if (!this.isAuthRequired()) return true;

    const authHeader = headers.get('authorization');
    if (authHeader) {
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (match?.[1] && this.verifyToken(match[1])) {
        return true;
      }
    }

    const cookies = parseCookies(headers.get('cookie') ?? undefined);
    const cookieVal = cookies[SESSION_COOKIE_NAME];
    if (cookieVal && this.verifySessionCookie(cookieVal)) {
      return true;
    }

    return false;
  }

  buildSetCookieHeader(cookieValue: string, secure: boolean): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=${cookieValue}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${COOKIE_MAX_AGE_SEC}`,
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  buildClearCookieHeader(secure: boolean): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }
}

export class LoginRateLimiter {
  private readonly attempts = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts = 10,
    private readonly windowMs = 5 * 60 * 1000,
    private readonly maxEntries = 1000,
  ) {}

  check(key: string, now = Date.now()): { allowed: boolean; retryAfterSec?: number } {
    const list = this.pruneKey(key, now);
    if (list.length >= this.maxAttempts) {
      const oldest = list[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true };
  }

  recordFailure(key: string, now = Date.now()): void {
    const list = this.pruneKey(key, now);
    list.push(now);
    this.attempts.set(key, list);
    if (this.attempts.size > this.maxEntries) {
      const firstKey = this.attempts.keys().next().value;
      if (firstKey !== undefined) this.attempts.delete(firstKey);
    }
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }

  private pruneKey(key: string, now: number): number[] {
    const existing = this.attempts.get(key);
    if (!existing) return [];
    const cutoff = now - this.windowMs;
    const kept = existing.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      this.attempts.delete(key);
    } else {
      this.attempts.set(key, kept);
    }
    return kept;
  }
}

function normalizeHostHeader(raw: string): string {
  return raw.trim().toLowerCase();
}

function stripPort(hostHeader: string): string {
  const h = normalizeHostHeader(hostHeader);
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end >= 0 ? h.slice(0, end + 1) : h;
  }
  const colonIdx = h.lastIndexOf(':');
  return colonIdx > 0 ? h.slice(0, colonIdx) : h;
}

export interface RequestOriginValidationResult {
  ok: boolean;
  status?: 403;
  error?: string;
}

/**
 * Defends against DNS rebinding (Host header validation on loopback) and cross-origin CSRF
 * (Origin + Sec-Fetch-Site checks on all mutating `/api/*` requests).
 */
export function validateHostAndCsrf(opts: {
  method: string;
  headers: Headers;
  bindHost: string;
  bindPort: number;
  publicOrigin?: string;
}): RequestOriginValidationResult {
  const hostHeader = opts.headers.get('host');
  let allowedPublicHost: string | null = null;
  if (opts.publicOrigin) {
    try {
      allowedPublicHost = normalizeHostHeader(new URL(opts.publicOrigin).host);
    } catch {
      allowedPublicHost = null;
    }
  }

  // 1. DNS-rebinding defense on loopback binds: reject unknown Host headers.
  if (isLoopbackHost(opts.bindHost) && hostHeader) {
    const normHost = normalizeHostHeader(hostHeader);
    const hostnameOnly = stripPort(normHost);
    const isAllowedLoopbackHostname =
      hostnameOnly === 'localhost' ||
      hostnameOnly === '127.0.0.1' ||
      hostnameOnly === '[::1]';
    const isAllowedPublic = allowedPublicHost !== null && normHost === allowedPublicHost;

    if (!isAllowedLoopbackHostname && !isAllowedPublic) {
      return { ok: false, status: 403, error: 'Forbidden: untrusted Host header' };
    }
  }

  // 2. Cross-origin CSRF guard on mutating requests.
  const upperMethod = opts.method.toUpperCase();
  const isMutating =
    upperMethod === 'POST' ||
    upperMethod === 'PUT' ||
    upperMethod === 'PATCH' ||
    upperMethod === 'DELETE';

  if (isMutating) {
    const secFetchSite = opts.headers.get('sec-fetch-site')?.trim().toLowerCase();
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return { ok: false, status: 403, error: 'Forbidden: cross-site request blocked' };
    }

    const originHeader = opts.headers.get('origin')?.trim();
    if (originHeader) {
      if (originHeader === 'null') {
        return { ok: false, status: 403, error: 'Forbidden: null Origin blocked' };
      }
      let originHost: string;
      try {
        originHost = normalizeHostHeader(new URL(originHeader).host);
      } catch {
        return { ok: false, status: 403, error: 'Forbidden: malformed Origin header' };
      }
      const normReqHost = hostHeader ? normalizeHostHeader(hostHeader) : null;
      const matchesRequestHost = normReqHost !== null && originHost === normReqHost;
      const matchesPublicOrigin = allowedPublicHost !== null && originHost === allowedPublicHost;
      if (!matchesRequestHost && !matchesPublicOrigin) {
        return { ok: false, status: 403, error: 'Forbidden: Origin mismatch' };
      }
    }
  }

  return { ok: true };
}

const SENSITIVE_PATH_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.gpg',
  '.aws',
  '.azure',
  '.gcloud',
  '.kube',
  '.docker',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'secrets.enc.json',
  'master.key',
  'ngpa.db',
  'ngpa.db-wal',
  'ngpa.db-shm',
  'ngpa.lock',
  '.netrc',
  '.npmrc',
  '.pypirc',
]);

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks']);

export function isSensitiveFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_PATH_SEGMENTS.has(lower)) return true;
    if (lower === '.env' || lower.startsWith('.env.')) return true;
  }
  const base = segments[segments.length - 1]?.toLowerCase() ?? '';
  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

function lstatSafe(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * Resolves `targetPath` through the nearest existing ancestor's realpath,
 * also following dangling symlinks so symlinked ancestors (e.g. macOS `/var` -> `/private/var`)
 * and dangling symlink writes are resolved accurately.
 */
function resolveEffectiveRealPath(targetPath: string, depth = 0): string {
  if (depth > 16) {
    throw new Error('Symlink traversal detected');
  }

  let probe = path.resolve(targetPath);
  const missingTail: string[] = [];
  while (true) {
    const lstat = lstatSafe(probe);
    if (lstat) {
      if (fs.existsSync(probe)) {
        const realExisting = fs.realpathSync(probe);
        return missingTail.length > 0 ? path.join(realExisting, ...missingTail) : realExisting;
      }
      // Existing lstat entry whose target does not exist -> dangling symlink!
      if (lstat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(probe);
        const resolvedTarget = path.resolve(path.dirname(probe), linkTarget);
        const combined =
          missingTail.length > 0 ? path.join(resolvedTarget, ...missingTail) : resolvedTarget;
        return resolveEffectiveRealPath(combined, depth + 1);
      }
      return missingTail.length > 0 ? path.join(probe, ...missingTail) : probe;
    }

    const parent = path.dirname(probe);
    if (parent === probe) {
      return missingTail.length > 0 ? path.join(probe, ...missingTail) : probe;
    }
    missingTail.unshift(path.basename(probe));
    probe = parent;
  }
}

/**
 * Resolves `candidatePath` and enforces strict containment within `baseDir`,
 * following symlinks up from the nearest existing ancestor (including dangling symlinks)
 * to defeat symlink escapes while supporting symlinked parent roots.
 */
export function assertPathWithin(baseDir: string, candidatePath: string): string {
  if (!candidatePath || candidatePath.includes('\0')) {
    throw new Error('Invalid path');
  }

  const absBase = path.resolve(baseDir);
  const realBase = resolveEffectiveRealPath(absBase);
  const resolved = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(absBase, candidatePath);

  const relLogical = path.relative(absBase, resolved);
  if (relLogical === '..' || relLogical.startsWith('..' + path.sep) || path.isAbsolute(relLogical)) {
    throw new Error('Path traversal detected');
  }

  const effectiveReal = resolveEffectiveRealPath(resolved);

  if (effectiveReal !== realBase && !effectiveReal.startsWith(realBase + path.sep)) {
    throw new Error('Symlink traversal detected');
  }

  return effectiveReal;
}

export function assertSafeAttachmentServePath(
  attachmentsRoot: string,
  sessionId: string,
  date: string,
  filename: string,
): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    throw new Error('Invalid sessionId');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('Invalid date segment');
  }
  if (
    !filename ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('\0') ||
    filename === '.' ||
    filename === '..'
  ) {
    throw new Error('Invalid filename');
  }

  const sessionRoot = assertPathWithin(attachmentsRoot, path.join(attachmentsRoot, sessionId));
  const target = path.join(sessionRoot, date, filename);
  const resolved = assertPathWithin(sessionRoot, target);
  if (isSensitiveFilePath(resolved)) {
    throw new Error('Access to sensitive file denied');
  }
  return resolved;
}

export function maskSecret(secret: string | undefined): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return '***';
  return `${secret.slice(0, 4)}***${secret.slice(-4)}`;
}

/**
 * Treat empty strings, placeholder masks (`***`, `••••`), or an echoed-back `maskSecret(existing)`
 * preview as "unchanged" so saving non-secret fields never clobbers stored credentials.
 */
export function isMaskedOrEmptySecret(
  incoming: unknown,
  existing: string | undefined,
): boolean {
  if (typeof incoming !== 'string') return true;
  const trimmed = incoming.trim();
  if (!trimmed) return true;
  if (/^[*•·]+$/.test(trimmed)) return true;
  const currentMasked = maskSecret(existing);
  if (currentMasked && trimmed === currentMasked) return true;
  return false;
}
