import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CURRENT_SCHEMA_VERSION = 3;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  applySchema(db);
  return db;
}

export function applySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      runner TEXT NOT NULL,
      model TEXT,
      model_provider TEXT,
      effort TEXT,
      backend_variant TEXT,
      runner_sessions_json TEXT NOT NULL DEFAULT '{}',
      transcript_rel_path TEXT NOT NULL,
      context_reset_seq INTEGER NOT NULL DEFAULT 0,
      transcript_flushed_seq INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      turn_count INTEGER NOT NULL DEFAULT 0,
      last_message_preview TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_sort
      ON sessions(archived, pinned DESC, updated_at DESC);

    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT,
      role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'done',
      source_channel TEXT NOT NULL,
      source_chat_id TEXT,
      source_message_id TEXT,
      sender_name TEXT,
      reply_target_json TEXT,
      content TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      trace_json TEXT,
      transcript_flushed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session_seq
      ON messages(session_id, seq);

    CREATE INDEX IF NOT EXISTS idx_messages_session_status
      ON messages(session_id, status, seq);

    CREATE INDEX IF NOT EXISTS idx_messages_transcript_flushed
      ON messages(session_id, transcript_flushed, seq);

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content,
      content='messages',
      content_rowid='seq',
      tokenize='trigram'
    );

    CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, content) VALUES (new.seq, new.content);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content)
      VALUES ('delete', old.seq, old.content);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content)
      VALUES ('delete', old.seq, old.content);
      INSERT INTO messages_fts(rowid, content) VALUES (new.seq, new.content);
    END;

    CREATE TABLE IF NOT EXISTS channel_bindings (
      binding_key TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      chat_type TEXT NOT NULL,
      chat_name TEXT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      require_mention INTEGER NOT NULL DEFAULT 1,
      conversation_mode TEXT NOT NULL DEFAULT 'chat',
      reply_policy TEXT NOT NULL DEFAULT 'origin',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_channel_bindings_session
      ON channel_bindings(session_id);

    CREATE TABLE IF NOT EXISTS inbound_dedup (
      channel TEXT NOT NULL,
      external_id TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      PRIMARY KEY (channel, external_id)
    );

    CREATE INDEX IF NOT EXISTS idx_inbound_dedup_received
      ON inbound_dedup(received_at);

    CREATE TABLE IF NOT EXISTS im_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL,
      target_key TEXT NOT NULL,
      session_id TEXT,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      external_id TEXT,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_im_outbox_ready
      ON im_outbox(status, next_attempt_at, seq);

    CREATE INDEX IF NOT EXISTS idx_im_outbox_target
      ON im_outbox(target_key, seq);

    CREATE TABLE IF NOT EXISTS cron_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      schedule_type TEXT NOT NULL,
      schedule_expr TEXT NOT NULL,
      prompt TEXT NOT NULL,
      notify_binding_key TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_status TEXT,
      last_error TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cron_jobs_due
      ON cron_jobs(enabled, next_run_at);

    CREATE INDEX IF NOT EXISTS idx_cron_jobs_session
      ON cron_jobs(session_id);

    CREATE TABLE IF NOT EXISTS cron_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      job_name TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      triggered_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      signal_source TEXT,
      summary TEXT,
      tool_count INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      injected_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_cron_runs_pending ON cron_runs(session_id, injected_at, triggered_at);
    CREATE INDEX IF NOT EXISTS idx_cron_runs_job ON cron_runs(job_id, id);

    CREATE TABLE IF NOT EXISTS kv_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((row) => row.name));
    if (!columns.has('voice_mode')) db.exec('ALTER TABLE sessions ADD COLUMN voice_mode TEXT');
    if (!columns.has('voice_override_json')) db.exec('ALTER TABLE sessions ADD COLUMN voice_override_json TEXT');
    if (!columns.has('pending_rollback_json')) db.exec('ALTER TABLE sessions ADD COLUMN pending_rollback_json TEXT');
    const cronColumns = db.prepare('PRAGMA table_info(cron_jobs)').all();
    if (!cronColumns.some((row) => row.name === 'allow_silent')) {
      db.exec('ALTER TABLE cron_jobs ADD COLUMN allow_silent INTEGER NOT NULL DEFAULT 1');
    }
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}; COMMIT;`);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
