import fs from 'node:fs';
import path from 'node:path';

export interface LockFilePayload {
  pid: number;
  startedAt: number;
}

export class DaemonAlreadyRunningError extends Error {
  constructor(
    public readonly pid: number,
    public readonly lockPath: string,
  ) {
    super(
      `Another ng-personal-agents daemon is already running (PID ${pid}, lock: ${lockPath})`,
    );
    this.name = 'DaemonAlreadyRunningError';
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but belongs to another user.
    return code === 'EPERM';
  }
}

function readLockPayload(lockPath: string): LockFilePayload | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf-8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
      return {
        pid: parsed.pid,
        startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
      };
    }
    const plainPid = Number.parseInt(raw, 10);
    if (Number.isInteger(plainPid) && plainPid > 0) {
      return { pid: plainPid, startedAt: 0 };
    }
    return null;
  } catch {
    return null;
  }
}

export class DaemonLock {
  private released = false;

  constructor(
    public readonly lockPath: string,
    public readonly pid: number,
  ) {}

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      const current = readLockPayload(this.lockPath);
      if (current && current.pid !== this.pid) {
        return;
      }
      fs.unlinkSync(this.lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }
}

/**
 * Acquire an exclusive single-instance PID lockfile at `<dataDir>/ngpa.lock`.
 * Automatically recovers stale locks left behind by dead processes (e.g. SIGKILL / power loss).
 */
export function acquireDaemonLock(lockPath: string, pid: number = process.pid): DaemonLock {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload: LockFilePayload = { pid, startedAt: Date.now() };
  const body = JSON.stringify(payload) + '\n';

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, body, 'utf-8');
      } finally {
        fs.closeSync(fd);
      }
      return new DaemonLock(lockPath, pid);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      const existing = readLockPayload(lockPath);
      if (existing && existing.pid !== pid && isProcessAlive(existing.pid)) {
        throw new DaemonAlreadyRunningError(existing.pid, lockPath);
      }
      // Stale or corrupt lockfile: remove and retry atomically.
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw unlinkErr;
        }
      }
    }
  }

  const existing = readLockPayload(lockPath);
  throw new DaemonAlreadyRunningError(existing?.pid ?? -1, lockPath);
}
