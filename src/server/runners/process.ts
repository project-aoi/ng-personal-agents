import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

import type { AttachmentMeta } from '../../shared/protocol.js';

const execFileAsync = promisify(execFile);

export class AsyncQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<{
    resolve: (value: IteratorResult<T>) => void;
    reject: (reason?: unknown) => void;
  }> = [];
  private closed = false;
  private failure: unknown = null;

  push(item: T): void {
    if (this.closed || this.failure !== null) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: item });
      return;
    }
    this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.resolve({ done: true, value: undefined });
    }
  }

  fail(err: unknown): void {
    if (this.failure !== null || this.closed) return;
    this.failure = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(err);
    }
  }

  drain(): T[] {
    if (this.items.length === 0) return [];
    return this.items.splice(0, this.items.length);
  }

  next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      return Promise.resolve({ done: false, value: this.items.shift()! });
    }
    if (this.failure !== null) {
      return Promise.reject(this.failure);
    }
    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

export interface NdjsonSplitter {
  push(chunk: Buffer | string): void;
  flush(): void;
}

/**
 * Splits arbitrary UTF-8 byte/string chunks into newline-delimited lines.
 * Uses StringDecoder so multi-byte characters (e.g. CJK) split across chunk
 * boundaries never corrupt.
 */
export function createNdjsonSplitter(onLine: (line: string) => void): NdjsonSplitter {
  const decoder = new StringDecoder('utf8');
  let buffer = '';

  const drainLines = (): void => {
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = buffer.slice(0, newlineIndex);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      buffer = buffer.slice(newlineIndex + 1);
      onLine(line);
      newlineIndex = buffer.indexOf('\n');
    }
  };

  return {
    push(chunk: Buffer | string): void {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      drainLines();
    },
    flush(): void {
      buffer += decoder.end();
      drainLines();
      if (buffer.length > 0) {
        const trailing = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
        buffer = '';
        onLine(trailing);
      }
    },
  };
}

export function buildChildEnv(
  overrides?: Record<string, string | undefined>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') env[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
  return env;
}

export interface SpawnDetachedOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Spawns a CLI subprocess in its own POSIX process group (`detached: true`)
 * so SIGINT/SIGTERM/SIGKILL can cleanly reap the entire process tree.
 * Always inherits the owner's real `$HOME` and environment.
 */
export function spawnDetached(
  command: string,
  args: string[],
  options: SpawnDetachedOptions = {},
): ChildProcessWithoutNullStreams {
  return spawn(command, args, {
    cwd: options.cwd,
    env: buildChildEnv(options.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}

export function isProcessExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export function killProcessGroup(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): boolean {
  if (isProcessExited(child)) return false;
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      // Fall through to direct child kill (e.g., ESRCH or non-group-leader).
    }
  }
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  sid?: number;
  args: string;
}

function readProcessTable(): { rows: ProcessInfo[]; ownPgid: number | null } {
  if (process.platform === 'win32') {
    return { rows: [], ownPgid: null };
  }
  const hasSid = process.platform === 'linux';
  const args = hasSid
    ? ['-eo', 'pid=,ppid=,pgid=,sid=,args=']
    : ['-axo', 'pid=,ppid=,pgid=,args='];

  let stdout = '';
  try {
    stdout = execFileSync('ps', args, {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return { rows: [], ownPgid: null };
  }

  const rows: ProcessInfo[] = [];
  let ownPgid: number | null = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = hasSid
      ? /^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      : /^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;

    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const pgid = Number.parseInt(match[3]!, 10);
    const sid = hasSid ? Number.parseInt(match[4]!, 10) : undefined;
    const cmdArgs = (hasSid ? match[5] : match[4]) ?? '';
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid)) continue;

    if (pid === process.pid) {
      ownPgid = pgid;
    }
    rows.push({ pid, ppid, pgid, sid, args: cmdArgs });
  }
  return { rows, ownPgid };
}

/**
 * Lists all descendant processes of `rootPid` (including grandchildren that called `setsid()`
 * and moved into a separate process group/session). Returns `[]` on Windows or if `ps` fails.
 */
export function listDescendantProcesses(rootPid: number): ProcessInfo[] {
  if (process.platform === 'win32' || !Number.isInteger(rootPid) || rootPid <= 1) {
    return [];
  }
  const { rows } = readProcessTable();
  if (rows.length === 0) return [];

  const childrenByParent = new Map<number, ProcessInfo[]>();
  for (const row of rows) {
    let list = childrenByParent.get(row.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(row.ppid, list);
    }
    list.push(row);
  }

  const descendants: ProcessInfo[] = [];
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const kids = childrenByParent.get(current);
    if (!kids) continue;
    for (const kid of kids) {
      if (visited.has(kid.pid) || kid.pid <= 1 || kid.pid === process.pid) continue;
      visited.add(kid.pid);
      descendants.push(kid);
      queue.push(kid.pid);
    }
  }
  return descendants;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function signalProcessList(
  targets: Iterable<ProcessInfo>,
  signal: NodeJS.Signals,
  opts: { rootPgid?: number; ownPgid?: number | null } = {},
): void {
  if (process.platform === 'win32') return;
  const signaledPgids = new Set<number>();
  const targetList = [...targets];

  // Signal distinct descendant process groups first (covers setsid() PTY/shell trees).
  for (const proc of targetList) {
    if (
      proc.pgid > 1 &&
      proc.pgid !== process.pid &&
      proc.pgid !== opts.ownPgid &&
      proc.pgid !== opts.rootPgid &&
      !signaledPgids.has(proc.pgid)
    ) {
      signaledPgids.add(proc.pgid);
      try {
        process.kill(-proc.pgid, signal);
      } catch {
        // Group may already have exited.
      }
    }
  }

  // Fallback direct PID signal for any process still alive (e.g. non-group-leader).
  for (const proc of targetList) {
    if (proc.pid > 1 && proc.pid !== process.pid && proc.pid !== opts.rootPgid) {
      try {
        process.kill(proc.pid, signal);
      } catch {
        // Process already exited.
      }
    }
  }
}

const APP_SERVER_INTERNAL_HELPER_RE =
  /(?:codex-code-mode-host|__codex_snapshot_command|codex-mcp|traex-mcp)/i;

/**
 * Reaps orphaned tool child process trees (e.g. `bash -c "sleep 20"` launched inside a new PTY
 * session via `setsid()`) left running under a warm `codex`/`traex app-server` after `turn/interrupt`,
 * without touching the warm app-server itself or its internal helpers (e.g. `codex-code-mode-host`).
 */
export async function reapAppServerToolChildren(
  parentPid: number,
  options: { excludePids?: ReadonlySet<number>; sigkillAfterMs?: number } = {},
): Promise<number> {
  if (process.platform === 'win32' || !Number.isInteger(parentPid) || parentPid <= 1) {
    return 0;
  }

  const { rows, ownPgid } = readProcessTable();
  if (rows.length === 0) return 0;

  const childrenByParent = new Map<number, ProcessInfo[]>();
  for (const row of rows) {
    let list = childrenByParent.get(row.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(row.ppid, list);
    }
    list.push(row);
  }

  const directChildren = childrenByParent.get(parentPid) ?? [];
  const toolRoots = directChildren.filter((child) => {
    if (child.pid <= 1 || child.pid === process.pid) return false;
    if (options.excludePids?.has(child.pid)) return false;
    if (APP_SERVER_INTERNAL_HELPER_RE.test(child.args)) return false;
    // On Linux, PTY/shell tool executions call `setsid()`, so their SID differs from `parentPid`,
    // whereas persistent app-server helpers (`codex-code-mode-host`, MCP servers) share `parentPid`'s SID.
    if (child.sid !== undefined) {
      return child.sid !== parentPid;
    }
    // On macOS (no `sid` column), exclude codex/traex runtime binaries and require a separate PGID.
    if (/(?:^|\/)(?:codex|traex)(?:-[\w-]+)?(?:\s|$)/i.test(child.args)) {
      return false;
    }
    return child.pgid !== parentPid;
  });

  if (toolRoots.length === 0) return 0;

  // Collect every tool root and all of its descendants before signaling.
  const targets = new Map<number, ProcessInfo>();
  const bfsQueue: ProcessInfo[] = [...toolRoots];
  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    if (targets.has(cur.pid) || cur.pid <= 1 || cur.pid === process.pid) continue;
    targets.set(cur.pid, cur);
    const kids = childrenByParent.get(cur.pid);
    if (kids) bfsQueue.push(...kids);
  }

  const targetList = [...targets.values()];
  signalProcessList(targetList, 'SIGTERM', { rootPgid: parentPid, ownPgid });

  const sigkillAfterMs = options.sigkillAfterMs ?? 500;
  const deadline = Date.now() + Math.max(0, sigkillAfterMs);
  while (Date.now() < deadline) {
    if (!targetList.some((p) => isPidAlive(p.pid))) {
      return toolRoots.length;
    }
    await new Promise((r) => setTimeout(r, 30));
  }

  const survivors = targetList.filter((p) => isPidAlive(p.pid));
  if (survivors.length > 0) {
    signalProcessList(survivors, 'SIGKILL', { rootPgid: parentPid, ownPgid });
    await new Promise((r) => setTimeout(r, 50));
  }
  return toolRoots.length;
}

export interface TerminateOptions {
  firstSignal?: 'SIGINT' | 'SIGTERM';
  sigtermAfterMs?: number;
  sigkillAfterMs?: number;
}

/**
 * Gracefully terminates a detached child process tree using signal escalation:
 * `firstSignal` (default SIGINT) -> optional SIGTERM -> SIGKILL.
 * Also tracks and reaps descendants that called `setsid()` and escaped `child`'s process group.
 * Resolves as soon as the process exits or after final escalation.
 */
export function terminateProcessTree(
  child: ChildProcessWithoutNullStreams,
  options: TerminateOptions = {},
): Promise<void> {
  if (isProcessExited(child)) return Promise.resolve();

  const firstSignal = options.firstSignal ?? 'SIGINT';
  const sigtermAfterMs = options.sigtermAfterMs;
  const sigkillAfterMs = options.sigkillAfterMs ?? 1_500;

  const childPid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;
  const trackedEscaped = new Map<number, ProcessInfo>();
  let ownPgid: number | null = null;

  const refreshEscapedDescendants = (): void => {
    if (!childPid || process.platform === 'win32') return;
    const { rows, ownPgid: detectedOwn } = readProcessTable();
    if (detectedOwn !== null) ownPgid = detectedOwn;
    if (rows.length === 0) return;

    const byParent = new Map<number, ProcessInfo[]>();
    for (const row of rows) {
      let list = byParent.get(row.ppid);
      if (!list) {
        list = [];
        byParent.set(row.ppid, list);
      }
      list.push(row);
    }

    const visited = new Set<number>([childPid]);
    const q: number[] = [childPid];
    while (q.length > 0) {
      const cur = q.shift()!;
      const kids = byParent.get(cur);
      if (!kids) continue;
      for (const kid of kids) {
        if (visited.has(kid.pid) || kid.pid <= 1 || kid.pid === process.pid) continue;
        visited.add(kid.pid);
        q.push(kid.pid);
        if (kid.pgid !== childPid) {
          trackedEscaped.set(kid.pid, kid);
        }
      }
    }
  };

  return new Promise<void>((resolve) => {
    let settled = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const sweepEscapedAfterExit = (): void => {
      if (trackedEscaped.size === 0) return;
      const alive = [...trackedEscaped.values()].filter((p) => isPidAlive(p.pid));
      if (alive.length === 0) return;
      signalProcessList(alive, 'SIGTERM', { rootPgid: childPid ?? undefined, ownPgid });
      const finalSweep = setTimeout(() => {
        const stillAlive = alive.filter((p) => isPidAlive(p.pid));
        if (stillAlive.length > 0) {
          signalProcessList(stillAlive, 'SIGKILL', { rootPgid: childPid ?? undefined, ownPgid });
        }
      }, 400);
      finalSweep.unref();
    };

    const done = (): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      sweepEscapedAfterExit();
      resolve();
    };

    child.once('close', done);
    child.once('exit', done);

    // Snapshot setsid() descendants BEFORE signaling child so reparenting to PID 1 cannot hide them.
    refreshEscapedDescendants();
    killProcessGroup(child, firstSignal);
    if (trackedEscaped.size > 0) {
      // Escaped setsid() processes often ignore SIGINT; send SIGTERM directly to escaped groups.
      signalProcessList(trackedEscaped.values(), firstSignal === 'SIGINT' ? 'SIGTERM' : firstSignal, {
        rootPgid: childPid ?? undefined,
        ownPgid,
      });
    }

    if (firstSignal === 'SIGINT' && typeof sigtermAfterMs === 'number' && sigtermAfterMs > 0) {
      const termTimer = setTimeout(() => {
        if (!settled && !isProcessExited(child)) {
          refreshEscapedDescendants();
          killProcessGroup(child, 'SIGTERM');
          if (trackedEscaped.size > 0) {
            signalProcessList(trackedEscaped.values(), 'SIGTERM', {
              rootPgid: childPid ?? undefined,
              ownPgid,
            });
          }
        }
      }, sigtermAfterMs);
      termTimer.unref();
      timers.push(termTimer);
    }

    const totalKillDelay =
      firstSignal === 'SIGINT' && typeof sigtermAfterMs === 'number' && sigtermAfterMs > 0
        ? sigtermAfterMs + sigkillAfterMs
        : sigkillAfterMs;

    const killTimer = setTimeout(() => {
      if (!settled && !isProcessExited(child)) {
        refreshEscapedDescendants();
        killProcessGroup(child, 'SIGKILL');
        if (trackedEscaped.size > 0) {
          signalProcessList(trackedEscaped.values(), 'SIGKILL', {
            rootPgid: childPid ?? undefined,
            ownPgid,
          });
        }
      }
      // Give kernel a brief moment to emit close/exit, then release caller regardless.
      const finishTimer = setTimeout(done, 250);
      finishTimer.unref();
      timers.push(finishTimer);
    }, totalKillDelay);
    killTimer.unref();
    timers.push(killTimer);
  });
}

export interface ExitPipeDrainGuardOptions {
  /** Grace window after `exit` before forcibly destroying stdio pipes & finalizing. Default: 400ms. */
  graceMs?: number;
  onFinalize: (code: number | null, signal: NodeJS.Signals | null) => void;
}

/**
 * Guards child-process stream consumers against orphaned grandchildren inheriting
 * stdout/stderr file descriptors (which prevent Node's `close` event from firing
 * even after the direct child has already emitted `exit`).
 */
export function attachProcessExitGuard(
  child: ChildProcessWithoutNullStreams,
  options: ExitPipeDrainGuardOptions,
): () => void {
  const graceMs = options.graceMs ?? 400;
  let finalized = false;
  let exitTimer: ReturnType<typeof setTimeout> | null = null;

  const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (finalized) return;
    finalized = true;
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    options.onFinalize(code, signal);
  };

  const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    finalize(code, signal);
  };

  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (finalized || exitTimer) return;
    exitTimer = setTimeout(() => {
      exitTimer = null;
      if (finalized) return;
      try {
        child.stdout.destroy();
      } catch {
        // ignore stream destroy errors
      }
      try {
        child.stderr.destroy();
      } catch {
        // ignore stream destroy errors
      }
      finalize(code, signal);
    }, graceMs);
    exitTimer.unref();
  };

  child.once('close', onClose);
  child.once('exit', onExit);

  return () => {
    finalized = true;
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    child.off('close', onClose);
    child.off('exit', onExit);
  };
}

export interface ExecCommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export async function execCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
): Promise<ExecCommandResult> {
  try {
    const result = await execFileAsync(command, args, {
      cwd: options.cwd,
      env: buildChildEnv(options.env),
      timeout: options.timeoutMs ?? 5_000,
      maxBuffer: options.maxBuffer ?? 5 * 1024 * 1024,
      windowsHide: true,
    });
    return {
      ok: true,
      code: 0,
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? ''),
    };
  } catch (err) {
    const failure = err as NodeJS.ErrnoException & {
      code?: string | number;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    return {
      ok: false,
      code: typeof failure.code === 'number' ? failure.code : null,
      stdout: String(failure.stdout ?? ''),
      stderr: String(failure.stderr ?? ''),
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

export function expandHomePath(value: string, homeDir: string = os.homedir()): string {
  if (value === '~') return homeDir;
  if (value.startsWith('~/')) return path.join(homeDir, value.slice(2));
  return value;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure-Node PATH lookup (avoids spawning `which` on every health check).
 */
export function resolveBinaryPath(
  command: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    const expanded = expandHomePath(trimmed, env.HOME || os.homedir());
    return isExecutableFile(expanded) ? path.resolve(expanded) : undefined;
  }

  const pathEnv = env.PATH || '';
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];

  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${trimmed}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export async function detectCliVersion(
  command: string,
  versionArgs: string[] = ['--version'],
  env?: Record<string, string | undefined>,
): Promise<{ binaryPath?: string; version?: string; error?: string }> {
  const binaryPath = resolveBinaryPath(command, env ? buildChildEnv(env) : process.env);
  const res = await execCommand(command, versionArgs, { timeoutMs: 4_000, env });
  const raw = `${res.stdout}\n${res.stderr}`.trim();
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (res.ok && firstLine) {
    return { binaryPath: binaryPath ?? command, version: firstLine };
  }
  if (binaryPath && firstLine) {
    return { binaryPath, version: firstLine };
  }
  const errno = (res.error as NodeJS.ErrnoException | undefined)?.code;
  if (errno === 'ENOENT') {
    return { error: `Command not found: ${command}` };
  }
  return {
    binaryPath,
    error: res.error?.message || firstLine || `Failed to run ${command} ${versionArgs.join(' ')}`,
  };
}

const keychainCache = new Map<string, { at: number; found: boolean }>();
const KEYCHAIN_CACHE_TTL_MS = 60_000;

/**
 * macOS login-keychain metadata probe (no `-w`, never triggers unlock prompt).
 */
export function probeKeychainEntry(service: string, account?: string): boolean {
  if (process.platform !== 'darwin') return false;
  const key = `${service}\u0000${account ?? ''}`;
  const now = Date.now();
  const cached = keychainCache.get(key);
  if (cached && now - cached.at < KEYCHAIN_CACHE_TTL_MS) {
    return cached.found;
  }

  const args = ['find-generic-password', '-s', service];
  if (account) args.push('-a', account);

  let found = false;
  try {
    execFileSync('security', args, { timeout: 3_000, stdio: 'ignore' });
    found = true;
  } catch {
    found = false;
  }
  keychainCache.set(key, { at: now, found });
  return found;
}

export function isRootUser(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

export function dedupeDirectories(dirs: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const normalized = path.resolve(trimmed);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function truncateText(text: string, maxLen = 500): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function summarizeToolInput(input: unknown, maxLen = 500): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    return trimmed ? truncateText(trimmed, maxLen) : undefined;
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    for (const key of [
      'command',
      'CommandLine',
      'file_path',
      'path',
      'Path',
      'AbsolutePath',
      'TargetFile',
      'pattern',
      'Pattern',
      'query',
      'Query',
      'SearchPath',
      'DirectoryPath',
      'url',
      'Url',
      'prompt',
    ]) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        return truncateText(candidate.trim(), maxLen);
      }
    }
  }
  try {
    const json = JSON.stringify(input);
    return json && json !== '{}' ? truncateText(json, maxLen) : undefined;
  } catch {
    return truncateText(String(input), maxLen);
  }
}

export function formatAttachmentsForPrompt(
  prompt: string,
  attachments?: AttachmentMeta[],
): string {
  if (!attachments || attachments.length === 0) return prompt;
  const lines = attachments.map((att) => {
    const kind = att.isImage ? 'image' : 'file';
    return `- [${kind}] ${att.name}: ${att.path}`;
  });
  const header = `Attached files (local paths on disk; inspect with your file-reading tool if relevant):\n${lines.join('\n')}`;
  return prompt.trim() ? `${prompt}\n\n${header}` : header;
}

export interface CachedCatalogOptions<T> {
  refreshIntervalMs?: number;
  firstCallBudgetMs?: number;
  fetch: () => Promise<T[]>;
  fallback: () => T[];
}

export interface CachedCatalog<T> {
  get(opts?: { force?: boolean }): Promise<T[]>;
  clear(): void;
}

/**
 * TTL-cached, singleflight model catalog with a non-blocking first-call budget
 * so slow CLI model queries (e.g. `agy models`) never stall interactive APIs.
 */
export function createCachedCatalog<T>(options: CachedCatalogOptions<T>): CachedCatalog<T> {
  const refreshIntervalMs = options.refreshIntervalMs ?? 5 * 60 * 1000;
  const firstCallBudgetMs = options.firstCallBudgetMs ?? 2_500;

  let cachedItems: T[] | undefined;
  let lastAttemptAt = 0;
  let inFlight: Promise<T[]> | undefined;

  return {
    async get(opts = {}): Promise<T[]> {
      const now = Date.now();
      if (!opts.force && cachedItems && now - lastAttemptAt < refreshIntervalMs) {
        return cachedItems;
      }

      if (!inFlight) {
        lastAttemptAt = now;
        inFlight = (async () => {
          try {
            const fetched = await options.fetch();
            if (fetched.length > 0) {
              cachedItems = fetched;
              return fetched;
            }
          } catch {
            // Fall through to cached or fallback list.
          }
          const fallback = cachedItems ?? options.fallback();
          cachedItems = fallback;
          return fallback;
        })().finally(() => {
          inFlight = undefined;
        });
      }

      if (opts.force) return inFlight;
      if (cachedItems) return cachedItems;

      let timer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise<T[]>((resolve) => {
        timer = setTimeout(() => resolve(options.fallback()), firstCallBudgetMs);
        timer.unref();
      });

      try {
        return await Promise.race([inFlight, budget]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    clear(): void {
      cachedItems = undefined;
      lastAttemptAt = 0;
    },
  };
}
