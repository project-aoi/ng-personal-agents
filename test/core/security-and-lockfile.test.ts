import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretStore } from '../../src/server/config.js';
import { acquireDaemonLock, DaemonAlreadyRunningError } from '../../src/server/lockfile.js';
import {
  assertPathWithin,
  assertSafeAttachmentServePath,
  assertStartupSecurity,
  AuthManager,
  isLoopbackHost,
  isSecureRequest,
  isSensitiveFilePath,
  LoginRateLimiter,
  validateHostAndCsrf,
} from '../../src/server/security.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ngpa-sec-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SecretStore (AES-256-GCM)', () => {
  it('encrypts secrets at rest with 0o600 permissions and detects tampering', () => {
    const dir = makeTempDir();
    const secretsFile = path.join(dir, 'config', 'secrets.enc.json');
    const keyFile = path.join(dir, 'config', 'master.key');

    const store1 = new SecretStore(secretsFile, keyFile);
    store1.set('im.feishu', { appId: 'cli_123', appSecret: 'super-secret-value' });

    const rawOnDisk = fs.readFileSync(secretsFile, 'utf-8');
    expect(rawOnDisk).not.toContain('super-secret-value');
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(secretsFile).mode & 0o777).toBe(0o600);

    // Reload from fresh SecretStore instance
    const store2 = new SecretStore(secretsFile, keyFile);
    expect(store2.get('im.feishu')).toEqual({
      appId: 'cli_123',
      appSecret: 'super-secret-value',
    });

    // Tamper with ciphertext -> GCM auth tag verification fails
    const parsed = JSON.parse(rawOnDisk) as { v: number; iv: string; tag: string; data: string };
    parsed.data = Buffer.from('corrupted-bytes').toString('base64');
    fs.writeFileSync(secretsFile, JSON.stringify(parsed));

    const store3 = new SecretStore(secretsFile, keyFile);
    expect(() => store3.get('im.feishu')).toThrow();
  });
});

describe('Security, Auth, CSRF, and Path Containment', () => {
  it('enforces fail-closed startup on any non-loopback host', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('::')).toBe(false);
    expect(isLoopbackHost('192.168.1.5')).toBe(false);
    expect(isLoopbackHost('100.64.0.10')).toBe(false);

    expect(() =>
      assertStartupSecurity({ host: '127.0.0.1', requireAuthEnv: false, hasAuthToken: false }),
    ).not.toThrow();

    for (const host of ['0.0.0.0', '::', '192.168.1.5', '100.64.0.10']) {
      expect(() =>
        assertStartupSecurity({ host, requireAuthEnv: false, hasAuthToken: false }),
      ).toThrow(/Refusing to start/);
      expect(() =>
        assertStartupSecurity({ host, requireAuthEnv: false, hasAuthToken: true }),
      ).not.toThrow();
    }

    expect(() =>
      assertStartupSecurity({ host: '127.0.0.1', requireAuthEnv: true, hasAuthToken: false }),
    ).toThrow(/Refusing to start/);
  });

  it('authenticates via scrypt token & epoch-bound HMAC cookie, invalidating old cookies on token rotation', () => {
    const dir = makeTempDir();
    const secrets = new SecretStore(
      path.join(dir, 'secrets.enc.json'),
      path.join(dir, 'master.key'),
    );
    const auth = new AuthManager(secrets, {
      host: '0.0.0.0',
      requireAuthEnv: false,
    });

    const { token: token1 } = auth.generateAndStoreToken();
    expect(auth.verifyToken(token1)).toBe(true);
    expect(auth.verifyToken('wrong-token')).toBe(false);

    const cookie1 = auth.issueSessionCookie();
    expect(auth.verifySessionCookie(cookie1)).toBe(true);

    const reqWithCookie = new Headers({ cookie: `ngpa_session=${cookie1}` });
    expect(auth.isRequestAuthenticated(reqWithCookie)).toBe(true);

    const reqWithBearer = new Headers({ authorization: `Bearer ${token1}` });
    expect(auth.isRequestAuthenticated(reqWithBearer)).toBe(true);

    // Rotate token -> old cookie immediately becomes invalid due to epoch mismatch
    const { token: token2 } = auth.generateAndStoreToken();
    expect(auth.verifyToken(token1)).toBe(false);
    expect(auth.verifyToken(token2)).toBe(true);
    expect(auth.verifySessionCookie(cookie1)).toBe(false);
    expect(auth.isRequestAuthenticated(reqWithCookie)).toBe(false);

    // Secure cookie flag respects HTTPS / trusted proxy
    expect(isSecureRequest('http://192.168.1.5:3090/api/auth/login', new Headers(), false)).toBe(false);
    expect(isSecureRequest('https://agent.example.com/api/auth/login', new Headers(), false)).toBe(true);
    expect(
      isSecureRequest(
        'http://127.0.0.1:3090/api/auth/login',
        new Headers({ 'x-forwarded-proto': 'https' }),
        true,
      ),
    ).toBe(true);
    expect(
      isSecureRequest(
        'http://127.0.0.1:3090/api/auth/login',
        new Headers({ 'x-forwarded-proto': 'https' }),
        false,
      ),
    ).toBe(false);
  });

  it('rate-limits repeated login failures and resets on success', () => {
    const limiter = new LoginRateLimiter(3, 60_000);
    expect(limiter.check('1.2.3.4', 1000).allowed).toBe(true);
    limiter.recordFailure('1.2.3.4', 1000);
    limiter.recordFailure('1.2.3.4', 2000);
    limiter.recordFailure('1.2.3.4', 3000);

    const blocked = limiter.check('1.2.3.4', 4000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);

    limiter.reset('1.2.3.4');
    expect(limiter.check('1.2.3.4', 4000).allowed).toBe(true);
  });

  it('blocks DNS rebinding Host headers and cross-site CSRF on mutating routes', () => {
    // Untrusted Host on loopback
    expect(
      validateHostAndCsrf({
        method: 'GET',
        headers: new Headers({ host: 'evil.attacker.com:3090' }),
        bindHost: '127.0.0.1',
        bindPort: 3090,
      }).ok,
    ).toBe(false);

    // Trusted localhost Host
    expect(
      validateHostAndCsrf({
        method: 'POST',
        headers: new Headers({
          host: '127.0.0.1:3090',
          origin: 'http://127.0.0.1:3090',
          'sec-fetch-site': 'same-origin',
        }),
        bindHost: '127.0.0.1',
        bindPort: 3090,
      }).ok,
    ).toBe(true);

    // Cross-site Sec-Fetch-Site blocked
    expect(
      validateHostAndCsrf({
        method: 'POST',
        headers: new Headers({
          host: '127.0.0.1:3090',
          'sec-fetch-site': 'cross-site',
        }),
        bindHost: '127.0.0.1',
        bindPort: 3090,
      }).ok,
    ).toBe(false);

    // Mismatched Origin blocked
    expect(
      validateHostAndCsrf({
        method: 'DELETE',
        headers: new Headers({
          host: '127.0.0.1:3090',
          origin: 'https://evil.example',
        }),
        bindHost: '127.0.0.1',
        bindPort: 3090,
      }).ok,
    ).toBe(false);

    // Null Origin blocked
    expect(
      validateHostAndCsrf({
        method: 'POST',
        headers: new Headers({
          host: '127.0.0.1:3090',
          origin: 'null',
        }),
        bindHost: '127.0.0.1',
        bindPort: 3090,
      }).ok,
    ).toBe(false);
  });

  it('prevents path traversal, symlink escapes (including nonexistent leaf), and sensitive file access', () => {
    const base = makeTempDir('ngpa-base-');
    const outside = makeTempDir('ngpa-outside-');
    const secretFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretFile, 'top-secret');

    // Valid nested file
    const okPath = assertPathWithin(base, path.join(base, 'sub', 'a.txt'));
    expect(okPath.startsWith(fs.realpathSync(base))).toBe(true);

    // Logical traversal
    expect(() => assertPathWithin(base, path.join(base, '..', 'escape.txt'))).toThrow();
    expect(() => assertPathWithin(base, 'bad\0file.txt')).toThrow();

    // Symlink escape even when final filename does not exist yet
    const symlinkDir = path.join(base, 'linked');
    fs.symlinkSync(outside, symlinkDir);
    expect(() => assertPathWithin(base, path.join(symlinkDir, 'secret.txt'))).toThrow(/Symlink/);
    expect(() => assertPathWithin(base, path.join(symlinkDir, 'new-file.txt'))).toThrow(/Symlink/);

    // Attachment route helper blocks traversal & bad date segments
    expect(() =>
      assertSafeAttachmentServePath(base, '../other', '2026-11-20', 'a.png'),
    ).toThrow();
    expect(() =>
      assertSafeAttachmentServePath(base, 'sess_1', '2026-99', 'a.png'),
    ).toThrow();
    expect(() =>
      assertSafeAttachmentServePath(base, 'sess_1', '2026-11-20', '../a.png'),
    ).toThrow();

    // Sensitive file denylist
    expect(isSensitiveFilePath('/home/user/.ssh/id_rsa')).toBe(true);
    expect(isSensitiveFilePath('/proj/.env.local')).toBe(true);
    expect(isSensitiveFilePath('/data/config/secrets.enc.json')).toBe(true);
    expect(isSensitiveFilePath('/data/ngpa.db')).toBe(true);
    expect(isSensitiveFilePath('/certs/server.pem')).toBe(true);
    expect(isSensitiveFilePath('/proj/chart.png')).toBe(false);
  });

  it('acquires exclusive PID lockfile, blocks live duplicate daemon, and recovers stale locks', () => {
    const dir = makeTempDir('ngpa-lock-');
    const lockPath = path.join(dir, 'ngpa.lock');

    const lock1 = acquireDaemonLock(lockPath, process.pid);
    expect(fs.existsSync(lockPath)).toBe(true);

    // Simulated second daemon PID sees live owner PID and throws
    expect(() => acquireDaemonLock(lockPath, process.pid + 1)).toThrow(DaemonAlreadyRunningError);

    lock1.release();
    expect(fs.existsSync(lockPath)).toBe(false);

    // Stale lock from non-existent PID is recovered automatically
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, startedAt: 1 }));
    const lock2 = acquireDaemonLock(lockPath, process.pid);
    expect(fs.existsSync(lockPath)).toBe(true);
    lock2.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});
