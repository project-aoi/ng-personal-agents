import { describe, expect, it } from 'vitest';
import {
  AsyncQueue,
  attachProcessExitGuard,
  createCachedCatalog,
  createNdjsonSplitter,
  formatAttachmentsForPrompt,
  spawnDetached,
  summarizeToolInput,
  terminateProcessTree,
} from '../../src/server/runners/process.js';

describe('runners/process helpers', () => {
  it('splits NDJSON across arbitrary byte boundaries including multi-byte CJK', () => {
    const lines: string[] = [];
    const splitter = createNdjsonSplitter((line) => lines.push(line));

    const payload = Buffer.from('{"text":"你好世界"}\r\n{"text":"第二行"}\n{"tail":true}', 'utf8');
    // Split directly in the middle of a 3-byte UTF-8 CJK character!
    splitter.push(payload.subarray(0, 11));
    splitter.push(payload.subarray(11, 25));
    splitter.push(payload.subarray(25));
    splitter.flush();

    expect(lines).toEqual([
      '{"text":"你好世界"}',
      '{"text":"第二行"}',
      '{"tail":true}',
    ]);
  });

  it('AsyncQueue delivers items FIFO, supports close and fail', async () => {
    const q = new AsyncQueue<number>();
    const pending = q.next();
    q.push(1);
    q.push(2);
    q.close();

    expect(await pending).toEqual({ done: false, value: 1 });
    expect(await q.next()).toEqual({ done: false, value: 2 });
    expect(await q.next()).toEqual({ done: true, value: undefined });

    const q2 = new AsyncQueue<string>();
    const pendingErr = q2.next();
    q2.fail(new Error('boom'));
    await expect(pendingErr).rejects.toThrow('boom');
  });

  it('createCachedCatalog deduplicates concurrent fetches, enforces TTL, first-call budget, and force', async () => {
    let calls = 0;
    const catalog = createCachedCatalog<string>({
      refreshIntervalMs: 60_000,
      firstCallBudgetMs: 60,
      fallback: () => ['fallback-model'],
      fetch: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 140));
        return [`live-model-${calls}`];
      },
    });

    // First call exceeds budget -> returns fallback fast while refresh continues in background
    const started = Date.now();
    const first = await catalog.get();
    expect(first).toEqual(['fallback-model']);
    expect(Date.now() - started).toBeLessThan(120);

    // Wait for background refresh to land
    await new Promise((r) => setTimeout(r, 150));
    const second = await catalog.get();
    expect(second).toEqual(['live-model-1']);
    expect(calls).toBe(1);

    // Force refresh waits for live fetch
    const forced = await catalog.get({ force: true });
    expect(forced).toEqual(['live-model-2']);
    expect(calls).toBe(2);
  });

  it('terminateProcessTree cleanly reaps detached child and grandchild processes', async () => {
    const child = spawnDetached(process.execPath, [
      '-e',
      `
      const { spawn } = require('node:child_process');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
      process.stdout.write(String(grand.pid) + '\\n');
      process.on('SIGINT', () => {}); // Ignore SIGINT to force escalation
      setInterval(() => {}, 10000);
      `,
    ]);

    const grandPid = await new Promise<number>((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) {
          resolve(Number(buf.trim()));
        }
      });
      child.once('error', reject);
    });

    expect(grandPid).toBeGreaterThan(0);

    await terminateProcessTree(child, {
      firstSignal: 'SIGINT',
      sigtermAfterMs: 50,
      sigkillAfterMs: 100,
    });

    // Wait a moment for OS to reap process group
    await new Promise((r) => setTimeout(r, 100));
    let grandAlive = true;
    try {
      process.kill(grandPid, 0);
    } catch {
      grandAlive = false;
    }
    expect(grandAlive).toBe(false);
  });

  it('formatAttachmentsForPrompt appends local paths cleanly', () => {
    const out = formatAttachmentsForPrompt('Check this screenshot', [
      {
        id: 'a1',
        name: 'shot.png',
        path: '/tmp/shot.png',
        url: '/api/attachments/shot.png',
        mimeType: 'image/png',
        sizeBytes: 1234,
        isImage: true,
      },
    ]);
    expect(out).toContain('Check this screenshot');
    expect(out).toContain('- [image] shot.png: /tmp/shot.png');
  });

  it('summarizeToolInput extracts both snake_case and AGY PascalCase tool parameters', () => {
    expect(summarizeToolInput({ command: 'rg foo src/' })).toBe('rg foo src/');
    expect(summarizeToolInput({ CommandLine: 'ls -la' })).toBe('ls -la');
    expect(summarizeToolInput({ Path: '/tmp/transcript.md' })).toBe('/tmp/transcript.md');
    expect(summarizeToolInput({ AbsolutePath: '/tmp/notes.md' })).toBe('/tmp/notes.md');
    expect(summarizeToolInput({ Query: 'NGPA-CANARY' })).toBe('NGPA-CANARY');
    expect(summarizeToolInput({})).toBeUndefined();
  });

  it('AsyncQueue.drain empties buffered items without closing the queue', async () => {
    const q = new AsyncQueue<string>();
    q.push('stale-1');
    q.push('stale-2');
    expect(q.drain()).toEqual(['stale-1', 'stale-2']);
    expect(q.drain()).toEqual([]);
    q.push('fresh');
    expect(await q.next()).toEqual({ done: false, value: 'fresh' });
  });

  it('attachProcessExitGuard finalizes promptly when an orphan grandchild keeps stdout open', async () => {
    const child = spawnDetached(process.execPath, [
      '-e',
      `
      const { spawn } = require('node:child_process');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
        detached: true,
        stdio: ['ignore', 1, 2],
      });
      process.stdout.write(String(grand.pid) + '\\n');
      grand.unref();
      process.exit(0);
      `,
    ]);

    let grandPid = 0;
    const splitter = createNdjsonSplitter((line) => {
      const n = Number(line.trim());
      if (Number.isFinite(n) && n > 0) grandPid = n;
    });
    child.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));

    const t0 = Date.now();
    const finalized = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        attachProcessExitGuard(child, {
          graceMs: 120,
          onFinalize: (code, signal) => {
            splitter.flush();
            resolve({ code, signal });
          },
        });
      },
    );
    const elapsed = Date.now() - t0;

    try {
      expect(finalized.code).toBe(0);
      expect(grandPid).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(1_500);
    } finally {
      if (grandPid > 0) {
        try {
          process.kill(-grandPid, 'SIGKILL');
        } catch {
          try {
            process.kill(grandPid, 'SIGKILL');
          } catch {
            // already exited
          }
        }
      }
    }
  });
});
