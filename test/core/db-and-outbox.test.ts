import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mapMessageRow, AppStore } from '../../src/server/db/store.js';

const tempDirs: string[] = [];

function createTempStore(): { store: AppStore; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-db-test-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'ngpa.db');
  return { store: new AppStore(dbPath), dbPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AppStore & SQLite/FTS5 invariants', () => {
  it('enables WAL, foreign_keys, user_version and maps null-prototype rows to plain objects', () => {
    const { store } = createTempStore();
    try {
      const mode = (store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
      const fk = (store.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys;
      const ver = (store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

      expect(mode.toLowerCase()).toBe('wal');
      expect(fk).toBe(1);
      expect(ver).toBe(3);

      const session = store.createSession({
        title: 'Test Session',
        cwd: os.tmpdir(),
        runner: 'claude',
      });
      expect(Object.getPrototypeOf(session)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(session, 'id')).toBe(true);
    } finally {
      store.checkpointAndClose();
    }
  });

  it('migrates v1 to v3 without changing previous sessions and reopens idempotently', () => {
    const { store, dbPath } = createTempStore();
    const old = store.createSession({ title: 'old data', cwd: os.tmpdir(), runner: 'codex' });
    const job = store.createCronJob({
      name: 'legacy cron', sessionId: old.id, scheduleType: 'cron', scheduleExpr: '* * * * *', prompt: 'check',
    });
    store.db.exec(`
      ALTER TABLE sessions DROP COLUMN voice_mode;
      ALTER TABLE sessions DROP COLUMN voice_override_json;
      ALTER TABLE sessions DROP COLUMN pending_rollback_json;
      ALTER TABLE cron_jobs DROP COLUMN allow_silent;
      DROP TABLE cron_runs;
      PRAGMA user_version = 1;
    `);
    store.checkpointAndClose();

    const upgraded = new AppStore(dbPath);
    try {
      expect(upgraded.getCronJob(job.id)?.allowSilent).toBe(true);
      expect(upgraded.getPendingRollback(old.id)).toBeNull();
      upgraded.db.prepare('UPDATE sessions SET pending_rollback_json = ? WHERE id = ?').run('{damaged', old.id);
      expect(upgraded.getPendingRollback(old.id)).toBeNull();
      expect(upgraded.listPendingCronRuns(old.id)).toEqual([]);
      const session = upgraded.getSessionRow(old.id)!;
      expect(upgraded.toSessionDto(session)).toMatchObject({ id: old.id, title: 'old data', voiceMode: undefined, voiceOverride: undefined });
      const saved = upgraded.updateSession(old.id, { voiceMode: 'off', voiceOverride: { voice: 'Leda', seed: 202 } })!;
      expect(upgraded.toSessionDto(saved)).toMatchObject({ voiceMode: 'off', voiceOverride: { voice: 'Leda', seed: 202 } });
    } finally { upgraded.checkpointAndClose(); }
    const reopened = new AppStore(dbPath);
    try {
      expect(reopened.db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
      expect(reopened.getSessionRow(old.id)?.voice_mode).toBe('off');
      const cleared = reopened.updateSession(old.id, { voiceMode: null, voiceOverride: null })!;
      expect(reopened.toSessionDto(cleared).voiceOverride).toBeUndefined();
    } finally { reopened.checkpointAndClose(); }
  });

  it('atomically appends attachments without duplicating or replacing previous items', () => {
    const { store } = createTempStore();
    try {
      const s = store.createSession({ title: 'Voice test', cwd: os.tmpdir(), runner: 'claude' });
      const a = { id: 'file', name: 'file', path: '/tmp/file', url: '/file', isImage: false, sizeBytes: 100, mimeType: 'text/plain' };
      const b = { ...a, id: 'voice', mimeType: 'audio/mpeg' };
      const m = store.insertMessage({ sessionId: s.id, role: 'assistant', sourceChannel: 'web', content: 'untouched', attachments: [a] });
      expect(mapMessageRow(store.appendMessageAttachments(m.id, [b, b])!)).toMatchObject({ content: 'untouched', attachments: [a, b] });
      expect(() => store.withTransaction(() => {
        store.appendMessageAttachments(m.id, [{ ...b, id: 'rolledback' }]);
        throw new Error('rollback');
      })).toThrow('rollback');
      expect(mapMessageRow(store.getMessageById(m.id)!).attachments).toEqual([a, b]);
      expect(store.appendMessageAttachments('missing', [a])).toBeNull();
    } finally { store.checkpointAndClose(); }
  });

  it('supports withTransaction commit, rollback, and nested savepoints', () => {
    const { store } = createTempStore();
    try {
      const s = store.createSession({ title: 'Tx', cwd: os.tmpdir(), runner: 'claude' });

      expect(() => {
        store.withTransaction(() => {
          store.insertMessage({
            sessionId: s.id,
            role: 'user',
            sourceChannel: 'web',
            content: 'rolled back message',
          });
          throw new Error('boom');
        });
      }).toThrow('boom');

      expect(store.listMessages(s.id).messages).toHaveLength(0);

      store.withTransaction(() => {
        store.insertMessage({
          sessionId: s.id,
          role: 'user',
          sourceChannel: 'web',
          content: 'outer kept',
        });
        expect(() => {
          store.withTransaction(() => {
            store.insertMessage({
              sessionId: s.id,
              role: 'user',
              sourceChannel: 'web',
              content: 'inner rolled back',
            });
            throw new Error('inner fail');
          });
        }).toThrow('inner fail');
      });

      const msgs = store.listMessages(s.id).messages;
      expect(msgs).toHaveLength(1);
      expect(msgs[0]?.content).toBe('outer kept');
    } finally {
      store.checkpointAndClose();
    }
  });

  it('handles FTS5 trigram, 2-char CJK fallback, special chars, UPDATE OF content, and ON DELETE CASCADE integrity', () => {
    const { store } = createTempStore();
    try {
      const s = store.createSession({ title: 'Search', cwd: os.tmpdir(), runner: 'claude' });
      const m1 = store.insertMessage({
        sessionId: s.id,
        role: 'user',
        sourceChannel: 'feishu',
        content: '飞书端口配置是 3090，包含 foo-bar:baz "quoted" * 100%_test',
      });
      store.insertMessage({
        sessionId: s.id,
        role: 'assistant',
        sourceChannel: 'feishu',
        content: '已确认端口为 3090，飞书网关正常。',
      });

      // >=3 char CJK via FTS5 trigram
      expect(store.searchMessages('飞书端口')).toHaveLength(1);
      // 2-char CJK via LIKE fallback
      expect(store.searchMessages('飞书')).toHaveLength(2);
      // Mixed 2-char CJK + >=3-char token
      expect(store.searchMessages('飞书 3090')).toHaveLength(2);
      // Special FTS5 & LIKE metacharacters must not throw
      expect(store.searchMessages('foo-bar:baz')).toHaveLength(1);
      expect(store.searchMessages('"quoted"')).toHaveLength(1);
      expect(store.searchMessages('OR *')).toHaveLength(0);
      expect(store.searchMessages('100%_test')).toHaveLength(1);

      // Update content and confirm FTS5 AFTER UPDATE trigger stays synchronized
      store.updateMessage(m1.id, { content: '更新后的内容：alpha-omega-777' });
      expect(store.searchMessages('飞书端口')).toHaveLength(0);
      expect(store.searchMessages('alpha-omega-777')).toHaveLength(1);

      // Delete session -> CASCADE deletes messages -> FTS5 integrity-check passes cleanly
      expect(store.deleteSession(s.id)).toBe(true);
      expect(store.searchMessages('alpha-omega-777')).toHaveLength(0);
      expect(() => {
        store.db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')");
      }).not.toThrow();
    } finally {
      store.checkpointAndClose();
    }
  });

  it('enforces OutboxStore strict per-target FIFO, cross-target parallelism, and non-blocking failed rows', () => {
    const { store } = createTempStore();
    try {
      const r1 = store.outbox.enqueue({
        channel: 'feishu',
        targetKey: 'feishu:chatA:thread1',
        payload: {
          target: { channel: 'feishu', chatId: 'chatA', threadId: 'thread1' },
          kind: 'text',
          text: 'first text',
        },
      });
      const r2 = store.outbox.enqueue({
        channel: 'feishu',
        targetKey: 'feishu:chatA:thread1',
        payload: {
          target: { channel: 'feishu', chatId: 'chatA', threadId: 'thread1' },
          kind: 'image',
          filePath: '/tmp/a.png',
        },
      });
      const r3 = store.outbox.enqueue({
        channel: 'telegram',
        targetKey: 'telegram:chatB',
        payload: {
          target: { channel: 'telegram', chatId: 'chatB' },
          kind: 'text',
          text: 'other target',
        },
      });

      // Strict monotonic seq order even within the same millisecond
      expect(r2.seq).toBeGreaterThan(r1.seq);
      expect(r3.seq).toBeGreaterThan(r2.seq);

      // Claim ready: gets head of chatA (r1) AND head of chatB (r3), NOT r2!
      const batch1 = store.outbox.claimReady(10);
      expect(batch1.map((x) => x.id)).toEqual([r1.id, r3.id]);

      // While r1 is sending, r2 cannot be claimed
      expect(store.outbox.claimReady(10)).toEqual([]);

      // Retry r1 in the future -> STILL blocks r2 (strict FIFO!)
      store.outbox.markRetry(r1.id, Date.now() + 60_000, 'rate limited');
      expect(store.outbox.claimReady(10)).toEqual([]);

      // Permanent failure of r1 MUST NOT block r2!
      store.outbox.markFailed(r1.id, '400 bad request');
      const batch2 = store.outbox.claimReady(10);
      expect(batch2.map((x) => x.id)).toEqual([r2.id]);

      // Startup recovery resets sending -> pending
      const resetCount = store.outbox.resetSendingToPending();
      expect(resetCount).toBe(2); // r3 and r2 were sending

      expect(store.outbox.counts()).toEqual({ pending: 2, failed: 1 });

      // retryOne revives r1
      expect(store.outbox.retryOne(r1.id)).toBe(true);
      expect(store.outbox.counts()).toEqual({ pending: 3, failed: 0 });
    } finally {
      store.checkpointAndClose();
    }
  });

  it('deduplicates inbound events atomically and prunes old entries', () => {
    const { store } = createTempStore();
    try {
      const now = Date.now();
      expect(store.claimInboundDedup('feishu', 'om_1', now - 10_000_000_000)).toBe(true);
      expect(store.claimInboundDedup('feishu', 'om_1', now)).toBe(false);
      expect(store.claimInboundDedup('feishu', 'om_2', now)).toBe(true);

      const pruned = store.pruneInboundDedup(7 * 24 * 60 * 60 * 1000, now);
      expect(pruned).toBe(1);
      // Pruned old ID can be claimed again; fresh ID still deduped
      expect(store.claimInboundDedup('feishu', 'om_1', now)).toBe(true);
      expect(store.claimInboundDedup('feishu', 'om_2', now)).toBe(false);
    } finally {
      store.checkpointAndClose();
    }
  });
});
