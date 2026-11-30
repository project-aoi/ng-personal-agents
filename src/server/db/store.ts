import crypto from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  AttachmentMeta,
  BackendVariant,
  ChannelId,
  CronJobDto,
  LinkedChannelSummary,
  MessageDto,
  MessageRole,
  MessageSource,
  MessageStatus,
  OutboxRecordDto,
  RunnerId,
  RunnerSessionEntry,
  SessionDto,
  TurnTrace,
  TtsVoiceMode,
  TtsVoiceOverride,
} from '../../shared/protocol.js';
import type { OutboundTarget, OutboxPayload, OutboxStoreLike } from '../im/types.js';
import type { PendingRollback } from '../runners/types.js';
import { openDatabase } from './schema.js';

function toPlainObject<T extends object>(row: unknown): T {
  return Object.assign({}, row) as T;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface SessionRow {
  id: string;
  title: string;
  cwd: string;
  runner: RunnerId;
  model: string | null;
  model_provider: string | null;
  effort: string | null;
  backend_variant: BackendVariant | null;
  voice_mode: TtsVoiceMode | null;
  voice_override_json: string | null;
  runner_sessions_json: string;
  pending_rollback_json: string | null;
  transcript_rel_path: string;
  context_reset_seq: number;
  transcript_flushed_seq: number;
  pinned: number;
  archived: number;
  turn_count: number;
  last_message_preview: string | null;
  created_at: number;
  updated_at: number;
}

export interface MessageRow {
  seq: number;
  id: string;
  session_id: string;
  turn_id: string | null;
  role: MessageRole;
  status: MessageStatus;
  source_channel: MessageSource;
  source_chat_id: string | null;
  source_message_id: string | null;
  sender_name: string | null;
  reply_target_json: string | null;
  content: string;
  attachments_json: string;
  trace_json: string | null;
  transcript_flushed: number;
  created_at: number;
}

export interface ChannelBindingRow {
  binding_key: string;
  channel: ChannelId;
  chat_id: string;
  chat_type: 'dm' | 'group';
  chat_name: string | null;
  session_id: string;
  require_mention: number;
  conversation_mode: 'chat' | 'thread';
  reply_policy: 'origin' | 'mirror';
  enabled: number;
  updated_at: number;
}

interface OutboxRow {
  seq: number;
  id: string;
  channel: ChannelId;
  target_key: string;
  session_id: string | null;
  payload_json: string;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number;
  next_attempt_at: number;
  external_id: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface CronJobRow {
  allow_silent: number;
  id: string;
  name: string;
  session_id: string;
  schedule_type: 'cron' | 'once';
  schedule_expr: string;
  prompt: string;
  notify_binding_key: string | null;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string | null;
  last_error: string | null;
  created_at: number;
}

export type CronOutcome = 'replied' | 'noop' | 'error' | 'interrupted';

export interface CronRunRow {
  id: number;
  job_id: string;
  job_name: string;
  session_id: string;
  triggered_at: number;
  finished_at: number;
  outcome: CronOutcome;
  signal_source: 'cli' | 'empty_fallback' | null;
  summary: string | null;
  tool_count: number;
  duration_ms: number;
  injected_at: number | null;
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

function escapeFtsTrigramToken(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

export function buildTranscriptRelPath(sessionId: string, createdAtMs: number): string {
  const d = new Date(createdAtMs);
  const year = String(d.getFullYear());
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `sessions/${year}-${month}/${year}-${month}-${day}_${sessionId}.md`;
}

export function generateSessionId(): string {
  return `sess_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function mapBindingRow(
  row: ChannelBindingRow,
): LinkedChannelSummary & { sessionId: string } {
  return {
    bindingKey: row.binding_key,
    channel: row.channel,
    chatId: row.chat_id,
    chatType: row.chat_type,
    chatName: row.chat_name ?? undefined,
    sessionId: row.session_id,
    requireMention: row.require_mention === 1,
    conversationMode: row.conversation_mode,
    replyPolicy: row.reply_policy,
    enabled: row.enabled === 1,
  };
}

export function mapMessageRow(row: MessageRow): MessageDto {
  return {
    seq: row.seq,
    id: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id ?? undefined,
    role: row.role,
    status: row.status,
    sourceChannel: row.source_channel,
    sourceChatId: row.source_chat_id ?? undefined,
    senderName: row.sender_name ?? undefined,
    content: row.content,
    attachments: safeParseJson<AttachmentMeta[]>(row.attachments_json, []),
    trace: row.trace_json ? safeParseJson<TurnTrace | undefined>(row.trace_json, undefined) : undefined,
    createdAt: row.created_at,
  };
}

function mapOutboxRow(row: OutboxRow): OutboxRecordDto {
  const payload = safeParseJson<OutboxPayload | null>(row.payload_json, null);
  const preview =
    (payload?.kind === 'voice' ? payload.transcript : payload?.text)?.slice(0, 120) ??
    payload?.caption?.slice(0, 120) ??
    payload?.fileName ??
    payload?.kind;
  return {
    seq: row.seq,
    id: row.id,
    channel: row.channel,
    targetKey: row.target_key,
    sessionId: row.session_id ?? undefined,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error ?? undefined,
    preview,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCronRow(row: CronJobRow): CronJobDto {
  return {
    id: row.id,
    name: row.name,
    sessionId: row.session_id,
    scheduleType: row.schedule_type,
    allowSilent: row.allow_silent === 1,
    scheduleExpr: row.schedule_expr,
    prompt: row.prompt,
    notifyBindingKey: row.notify_binding_key ?? undefined,
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at ?? undefined,
    lastRunAt: row.last_run_at ?? undefined,
    lastStatus: row.last_status ?? undefined,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
  };
}

export class OutboxStore implements OutboxStoreLike {
  constructor(private readonly store: AppStore) {}

  enqueue(input: {
    id?: string;
    channel: ChannelId;
    targetKey: string;
    sessionId?: string;
    payload: OutboxPayload;
  }): OutboxRecordDto {
    const id = input.id ?? crypto.randomUUID();
    const now = Date.now();
    this.store.db
      .prepare(
        `INSERT INTO im_outbox (
          id, channel, target_key, session_id, payload_json,
          status, attempts, next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .run(
        id,
        input.channel,
        input.targetKey,
        input.sessionId ?? null,
        JSON.stringify(input.payload),
        now,
        now,
        now,
      );

    const row = this.store.db
      .prepare('SELECT * FROM im_outbox WHERE id = ?')
      .get(id);
    return mapOutboxRow(toPlainObject<OutboxRow>(row));
  }

  /**
   * Atomically claim up to `limit` ready rows while guaranteeing strict per-target FIFO:
   * - For each target_key, find the smallest seq with status IN ('pending', 'sending').
   * - Only claim that head row if status = 'pending' AND next_attempt_at <= now.
   * - Rows in status = 'failed' or 'sent' NEVER block subsequent rows for that target_key.
   */
  claimReady(limit = 20): Array<OutboxRecordDto & { payload: OutboxPayload }> {
    const now = Date.now();
    return this.store.withTransaction(() => {
      const candidates = this.store.db
        .prepare(
          `SELECT o.*
           FROM im_outbox o
           JOIN (
             SELECT target_key, MIN(seq) AS head_seq
             FROM im_outbox
             WHERE status IN ('pending', 'sending')
             GROUP BY target_key
           ) h ON o.target_key = h.target_key AND o.seq = h.head_seq
           WHERE o.status = 'pending' AND o.next_attempt_at <= ?
           ORDER BY o.seq ASC
           LIMIT ?`,
        )
        .all(now, limit)
        .map((r) => toPlainObject<OutboxRow>(r));

      if (candidates.length === 0) return [];

      const updateStmt = this.store.db.prepare(
        `UPDATE im_outbox
         SET status = 'sending', updated_at = ?
         WHERE seq = ? AND status = 'pending'`,
      );

      const claimed: Array<OutboxRecordDto & { payload: OutboxPayload }> = [];
      for (const row of candidates) {
        const res = updateStmt.run(now, row.seq);
        if (res.changes > 0) {
          const updated: OutboxRow = {
            ...row,
            status: 'sending',
            updated_at: now,
          };
          const payload = safeParseJson<OutboxPayload>(row.payload_json, {
            target: { channel: row.channel, chatId: '' },
            kind: 'text',
          });
          claimed.push({ ...mapOutboxRow(updated), payload });
        }
      }
      return claimed;
    });
  }

  markSent(id: string, externalId?: string): void {
    const now = Date.now();
    this.store.db
      .prepare(
        `UPDATE im_outbox
         SET status = 'sent', attempts = attempts + 1, external_id = COALESCE(?, external_id), last_error = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(externalId ?? null, now, id);
  }

  markRetry(id: string, nextAttemptAt: number, error: string, payload?: OutboxPayload): void {
    const now = Date.now();
    this.store.db
      .prepare(
        `UPDATE im_outbox
         SET status = 'pending', attempts = attempts + 1, next_attempt_at = ?, last_error = ?, updated_at = ?,
             payload_json = COALESCE(?, payload_json)
         WHERE id = ?`,
      )
      .run(nextAttemptAt, error.slice(0, 1000), now, payload ? JSON.stringify(payload) : null, id);
  }

  markFailed(id: string, error: string): void {
    const now = Date.now();
    this.store.db
      .prepare(
        `UPDATE im_outbox
         SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(error.slice(0, 1000), now, id);
  }

  resetSendingToPending(): number {
    const now = Date.now();
    const res = this.store.db
      .prepare(
        `UPDATE im_outbox
         SET status = 'pending', next_attempt_at = ?, updated_at = ?
         WHERE status = 'sending'`,
      )
      .run(now, now);
    return Number(res.changes);
  }

  list(status?: 'pending' | 'sending' | 'sent' | 'failed', limit = 100): OutboxRecordDto[] {
    const rows = status
      ? this.store.db
          .prepare('SELECT * FROM im_outbox WHERE status = ? ORDER BY seq DESC LIMIT ?')
          .all(status, limit)
      : this.store.db
          .prepare('SELECT * FROM im_outbox ORDER BY seq DESC LIMIT ?')
          .all(limit);
    return rows.map((r) => mapOutboxRow(toPlainObject<OutboxRow>(r)));
  }

  retryOne(id: string): boolean {
    const now = Date.now();
    const res = this.store.db
      .prepare(
        `UPDATE im_outbox
         SET status = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL, updated_at = ?
         WHERE id = ? AND status IN ('failed', 'pending')`,
      )
      .run(now, now, id);
    return Number(res.changes) > 0;
  }

  deleteOne(id: string): boolean {
    const res = this.store.db.prepare('DELETE FROM im_outbox WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  counts(): { pending: number; failed: number } {
    const row = toPlainObject<{ pending: number; failed: number }>(
      this.store.db
        .prepare(
          `SELECT
             SUM(CASE WHEN status IN ('pending', 'sending') THEN 1 ELSE 0 END) AS pending,
             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
           FROM im_outbox`,
        )
        .get(),
    );
    return {
      pending: Number(row.pending ?? 0),
      failed: Number(row.failed ?? 0),
    };
  }
}

export class AppStore {
  public readonly db: DatabaseSync;
  public readonly outbox: OutboxStore;
  private txDepth = 0;

  constructor(dbPath: string) {
    this.db = openDatabase(dbPath);
    this.outbox = new OutboxStore(this);
  }

  /**
   * Synchronous transaction wrapper using BEGIN IMMEDIATE (for top-level) and SAVEPOINT (for nested calls).
   */
  withTransaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const spName = `sp_${depth}`;
    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${spName}`);
    }
    this.txDepth = depth + 1;
    try {
      const result = fn();
      if (depth === 0) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      }
      return result;
    } catch (err) {
      try {
        if (depth === 0) {
          this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          this.db.exec(`RELEASE SAVEPOINT ${spName}`);
        }
      } catch {
        // ignore rollback cleanup errors
      }
      throw err;
    } finally {
      this.txDepth = depth;
    }
  }

  checkpointAndClose(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore if :memory: or already closing
    }
    this.db.close();
  }

  /** Close SQLite handle without forcing a WAL truncate (safe for short-lived CLI subcommands). */
  close(): void {
    this.db.close();
  }

  // ===================== Sessions =====================

  toSessionDto(
    row: SessionRow,
    opts?: {
      linkedChannels?: LinkedChannelSummary[];
      activeTurnId?: string;
    },
  ): SessionDto {
    const linked = opts?.linkedChannels ?? this.listBindingsForSession(row.id);
    return {
      id: row.id,
      title: row.title,
      cwd: row.cwd,
      runner: row.runner,
      model: row.model ?? undefined,
      modelProvider: row.model_provider ?? undefined,
      effort: row.effort ?? undefined,
      backendVariant: row.backend_variant ?? undefined,
      voiceMode: row.voice_mode ?? undefined,
      voiceOverride: safeParseJson<TtsVoiceOverride | undefined>(row.voice_override_json, undefined),
      transcriptRelPath: row.transcript_rel_path,
      pinned: row.pinned === 1,
      archived: row.archived === 1,
      turnCount: row.turn_count,
      lastMessagePreview: row.last_message_preview ?? undefined,
      isRunning: !!opts?.activeTurnId,
      activeTurnId: opts?.activeTurnId,
      linkedChannels: linked,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createSession(input: {
    id?: string;
    title: string;
    cwd: string;
    runner: RunnerId;
    model?: string;
    modelProvider?: string;
    effort?: string;
    backendVariant?: BackendVariant;
  }): SessionRow {
    const now = Date.now();
    const id = input.id ?? generateSessionId();
    const transcriptRelPath = buildTranscriptRelPath(id, now);
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, title, cwd, runner, model, model_provider, effort, backend_variant,
          runner_sessions_json, transcript_rel_path, context_reset_seq, transcript_flushed_seq,
          pinned, archived, turn_count, last_message_preview, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, 0, 0, 0, 0, 0, NULL, ?, ?)`,
      )
      .run(
        id,
        input.title.trim() || 'New Session',
        input.cwd,
        input.runner,
        input.model ?? null,
        input.modelProvider ?? null,
        input.effort ?? null,
        input.backendVariant ?? null,
        transcriptRelPath,
        now,
        now,
      );
    return this.getSessionRow(id)!;
  }

  getSessionRow(sessionId: string): SessionRow | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    return row ? toPlainObject<SessionRow>(row) : null;
  }

  listSessionRows(opts?: {
    q?: string;
    channel?: 'all' | 'web' | ChannelId;
    archived?: boolean;
  }): SessionRow[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (opts?.archived !== undefined) {
      conditions.push('s.archived = ?');
      params.push(opts.archived ? 1 : 0);
    }

    if (opts?.q && opts.q.trim()) {
      const pattern = `%${escapeLike(opts.q.trim())}%`;
      conditions.push(
        `(s.title LIKE ? ESCAPE '\\' OR s.cwd LIKE ? ESCAPE '\\' OR COALESCE(s.last_message_preview, '') LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern);
    }

    if (opts?.channel && opts.channel !== 'all') {
      if (opts.channel === 'web') {
        conditions.push(
          `NOT EXISTS (SELECT 1 FROM channel_bindings cb WHERE cb.session_id = s.id AND cb.enabled = 1)`,
        );
      } else {
        conditions.push(
          `EXISTS (SELECT 1 FROM channel_bindings cb WHERE cb.session_id = s.id AND cb.channel = ? AND cb.enabled = 1)`,
        );
        params.push(opts.channel);
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT s.* FROM sessions s ${whereClause} ORDER BY s.pinned DESC, s.updated_at DESC`,
      )
      .all(...params);
    return rows.map((r) => toPlainObject<SessionRow>(r));
  }

  updateSession(
    sessionId: string,
    patch: {
      title?: string;
      cwd?: string;
      runner?: RunnerId;
      model?: string | null;
      modelProvider?: string | null;
      effort?: string | null;
      backendVariant?: BackendVariant | null;
      voiceMode?: TtsVoiceMode | null;
      voiceOverride?: TtsVoiceOverride | null;
      pinned?: boolean;
      archived?: boolean;
    },
  ): SessionRow | null {
    const existing = this.getSessionRow(sessionId);
    if (!existing) return null;

    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.title !== undefined) {
      sets.push('title = ?');
      params.push(patch.title.trim() || existing.title);
    }
    if (patch.cwd !== undefined) {
      sets.push('cwd = ?');
      params.push(patch.cwd);
    }
    if (patch.runner !== undefined) {
      sets.push('runner = ?');
      params.push(patch.runner);
    }
    if (patch.model !== undefined) {
      sets.push('model = ?');
      params.push(patch.model);
    }
    if (patch.modelProvider !== undefined) {
      sets.push('model_provider = ?');
      params.push(patch.modelProvider);
    }
    if (patch.effort !== undefined) {
      sets.push('effort = ?');
      params.push(patch.effort);
    }
    if (patch.backendVariant !== undefined) {
      sets.push('backend_variant = ?');
      params.push(patch.backendVariant);
    }
    if (patch.voiceMode !== undefined) {
      sets.push('voice_mode = ?');
      params.push(patch.voiceMode);
    }
    if (patch.voiceOverride !== undefined) {
      sets.push('voice_override_json = ?');
      params.push(patch.voiceOverride === null ? null : JSON.stringify(patch.voiceOverride));
    }
    if (patch.pinned !== undefined) {
      sets.push('pinned = ?');
      params.push(patch.pinned ? 1 : 0);
    }
    if (patch.archived !== undefined) {
      sets.push('archived = ?');
      params.push(patch.archived ? 1 : 0);
    }

    if (sets.length === 0) return existing;

    sets.push('updated_at = ?');
    params.push(Date.now());
    params.push(sessionId);

    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getSessionRow(sessionId);
  }

  deleteSession(sessionId: string): boolean {
    return this.withTransaction(() => {
      const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      if (Number(res.changes) > 0) {
        this.db
          .prepare(`DELETE FROM kv_state WHERE key LIKE ? ESCAPE '\\'`)
          .run(`att:${escapeLike(sessionId)}:%`);
        return true;
      }
      return false;
    });
  }

  getRunnerSessions(sessionId: string): Partial<Record<RunnerId, RunnerSessionEntry>> {
    const row = this.getSessionRow(sessionId);
    if (!row) return {};
    return safeParseJson<Partial<Record<RunnerId, RunnerSessionEntry>>>(
      row.runner_sessions_json,
      {},
    );
  }

  setRunnerSession(
    sessionId: string,
    runner: RunnerId,
    entry: RunnerSessionEntry | null,
  ): void {
    this.withTransaction(() => {
      const current = this.getRunnerSessions(sessionId);
      if (entry === null) {
        delete current[runner];
      } else {
        current[runner] = entry;
      }
      this.db
        .prepare('UPDATE sessions SET runner_sessions_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(current), Date.now(), sessionId);
    });
  }

  clearAllRunnerSessions(sessionId: string, updateContextResetSeq = false): SessionRow | null {
    return this.withTransaction(() => {
      const row = this.getSessionRow(sessionId);
      if (!row) return null;
      const maxSeq = updateContextResetSeq ? this.getSessionMaxSeq(sessionId) : row.context_reset_seq;
      this.db
        .prepare(
          `UPDATE sessions
           SET runner_sessions_json = '{}', context_reset_seq = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(maxSeq, Date.now(), sessionId);
      return this.getSessionRow(sessionId);
    });
  }

  updateTranscriptFlushedSeq(sessionId: string, flushedSeq: number): void {
    this.db
      .prepare(
        `UPDATE sessions
         SET transcript_flushed_seq = MAX(transcript_flushed_seq, ?)
         WHERE id = ?`,
      )
      .run(flushedSeq, sessionId);
  }

  recordTurnCompletionMeta(
    sessionId: string,
    opts: {
      incrementTurn?: boolean;
      lastMessagePreview?: string;
    },
  ): void {
    const now = Date.now();
    const preview = opts.lastMessagePreview
      ? opts.lastMessagePreview.replace(/\s+/g, ' ').trim().slice(0, 140)
      : null;
    this.db
      .prepare(
        `UPDATE sessions
         SET turn_count = turn_count + ?,
             last_message_preview = COALESCE(?, last_message_preview),
             updated_at = ?
         WHERE id = ?`,
      )
      .run(opts.incrementTurn ? 1 : 0, preview, now, sessionId);
  }

  getSessionMaxSeq(sessionId: string): number {
    const row = toPlainObject<{ max_seq: number | null }>(
      this.db
        .prepare('SELECT MAX(seq) AS max_seq FROM messages WHERE session_id = ?')
        .get(sessionId),
    );
    return Number(row.max_seq ?? 0);
  }

  // ===================== Messages & FTS5 =====================

  insertMessage(input: {
    id?: string;
    sessionId: string;
    turnId?: string;
    role: MessageRole;
    status?: MessageStatus;
    sourceChannel: MessageSource;
    sourceChatId?: string;
    sourceMessageId?: string;
    senderName?: string;
    replyTarget?: OutboundTarget;
    content: string;
    attachments?: AttachmentMeta[];
    trace?: TurnTrace;
    createdAt?: number;
  }): MessageRow {
    const id = input.id ?? `msg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const createdAt = input.createdAt ?? Date.now();
    const status = input.status ?? 'done';
    this.db
      .prepare(
        `INSERT INTO messages (
          id, session_id, turn_id, role, status, source_channel,
          source_chat_id, source_message_id, sender_name, reply_target_json,
          content, attachments_json, trace_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.turnId ?? null,
        input.role,
        status,
        input.sourceChannel,
        input.sourceChatId ?? null,
        input.sourceMessageId ?? null,
        input.senderName ?? null,
        input.replyTarget ? JSON.stringify(input.replyTarget) : null,
        input.content,
        JSON.stringify(input.attachments ?? []),
        input.trace ? JSON.stringify(input.trace) : null,
        createdAt,
      );

    // Touch session preview & updated_at for user/assistant messages.
    if (input.role === 'user' || input.role === 'assistant') {
      const preview = input.content.replace(/\s+/g, ' ').trim().slice(0, 140) || null;
      this.db
        .prepare(
          `UPDATE sessions
           SET last_message_preview = COALESCE(?, last_message_preview),
               updated_at = MAX(updated_at, ?)
           WHERE id = ?`,
        )
        .run(preview, createdAt, input.sessionId);
    }

    return this.getMessageById(id)!;
  }

  getMessageById(id: string): MessageRow | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    return row ? toPlainObject<MessageRow>(row) : null;
  }

  getMessageBySeq(seq: number): MessageRow | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE seq = ?').get(seq);
    return row ? toPlainObject<MessageRow>(row) : null;
  }

  updateMessage(
    id: string,
    patch: {
      turnId?: string;
      status?: MessageStatus;
      content?: string;
      trace?: TurnTrace;
      attachments?: AttachmentMeta[];
    },
  ): MessageRow | null {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.turnId !== undefined) {
      sets.push('turn_id = ?');
      params.push(patch.turnId);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.content !== undefined) {
      sets.push('content = ?');
      params.push(patch.content);
    }
    if (patch.trace !== undefined) {
      sets.push('trace_json = ?');
      params.push(JSON.stringify(patch.trace));
    }
    if (patch.attachments !== undefined) {
      sets.push('attachments_json = ?');
      params.push(JSON.stringify(patch.attachments));
    }
    if (sets.length === 0) return this.getMessageById(id);
    params.push(id);
    this.db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getMessageById(id);
  }

  findTtsAttachment(sessionId: string, contentHash: string): AttachmentMeta | null {
    const row = this.db.prepare(`
      SELECT attachment.value AS meta FROM messages, json_each(messages.attachments_json) AS attachment
      WHERE messages.session_id = ? AND json_extract(attachment.value, '$.audio.tts.contentHash') = ?
      ORDER BY messages.seq DESC, attachment.key DESC LIMIT 1
    `).get(sessionId, contentHash);
    return typeof row?.meta === 'string' ? safeParseJson<AttachmentMeta | null>(row.meta, null) : null;
  }

  appendMessageAttachments(id: string, attachments: AttachmentMeta[]): MessageRow | null {
    return this.withTransaction(() => {
      const row = this.getMessageById(id);
      if (!row || !attachments.length) return row;
      const existing = safeParseJson<AttachmentMeta[]>(row.attachments_json, []);
      const byId = new Map(existing.map((attachment) => [attachment.id, attachment]));
      for (const attachment of attachments) {
        if (!byId.has(attachment.id)) byId.set(attachment.id, attachment);
      }
      return this.updateMessage(id, { attachments: [...byId.values()] });
    });
  }

  listMessages(
    sessionId: string,
    opts?: { beforeSeq?: number; limit?: number },
  ): { messages: MessageDto[]; hasMore: boolean } {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const fetchLimit = limit + 1;
    const rows =
      opts?.beforeSeq !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM messages
               WHERE session_id = ? AND seq < ? AND status != 'queued'
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(sessionId, opts.beforeSeq, fetchLimit)
        : this.db
            .prepare(
              `SELECT * FROM messages
               WHERE session_id = ? AND status != 'queued'
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(sessionId, fetchLimit);

    const hasMore = rows.length > limit;
    const sliced = rows
      .slice(0, limit)
      .map((r) => mapMessageRow(toPlainObject<MessageRow>(r)))
      .reverse();
    return { messages: sliced, hasMore };
  }

  listQueuedMessages(sessionId: string): MessageRow[] {
    return this.db
      .prepare(
        `SELECT * FROM messages
         WHERE session_id = ? AND role = 'user' AND status = 'queued'
         ORDER BY seq ASC`,
      )
      .all(sessionId)
      .map((r) => toPlainObject<MessageRow>(r));
  }

  listSessionsWithQueuedMessages(): string[] {
    return this.db
      .prepare(
        `SELECT DISTINCT session_id FROM messages
         WHERE role = 'user' AND status = 'queued'`,
      )
      .all()
      .map((r) => String(toPlainObject<{ session_id: string }>(r).session_id));
  }

  listUnflushedFinalizedMessages(sessionId: string): MessageRow[] {
    return this.db
      .prepare(
        `SELECT * FROM messages
         WHERE session_id = ?
           AND transcript_flushed = 0
           AND status IN ('done', 'steered', 'interrupted', 'error')
         ORDER BY seq ASC`,
      )
      .all(sessionId)
      .map((r) => toPlainObject<MessageRow>(r));
  }

  markMessagesTranscriptFlushed(seqs: number[]): void {
    if (seqs.length === 0) return;
    this.withTransaction(() => {
      const stmt = this.db.prepare(
        'UPDATE messages SET transcript_flushed = 1 WHERE seq = ?',
      );
      for (const seq of seqs) {
        stmt.run(seq);
      }
    });
  }

  hasFinalizedMessageAfter(
    sessionId: string,
    afterSeq: number,
    excludeSeqs: number[] = [],
  ): boolean {
    if (excludeSeqs.length === 0) {
      const row = this.db
        .prepare(
          `SELECT 1 AS ok FROM messages
           WHERE session_id = ?
             AND seq > ?
             AND role IN ('user', 'assistant')
             AND status IN ('done', 'steered', 'interrupted')
           LIMIT 1`,
        )
        .get(sessionId, afterSeq);
      return !!row;
    }

    const placeholders = excludeSeqs.map(() => '?').join(', ');
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM messages
         WHERE session_id = ?
           AND seq > ?
           AND seq NOT IN (${placeholders})
           AND role IN ('user', 'assistant')
           AND status IN ('done', 'steered', 'interrupted')
         LIMIT 1`,
      )
      .get(sessionId, afterSeq, ...excludeSeqs);
    return !!row;
  }

  markRunningMessagesInterrupted(): number {
    const res = this.db
      .prepare(`UPDATE messages SET status = 'interrupted' WHERE status = 'running'`)
      .run();
    return Number(res.changes);
  }

  cancelQueuedMessages(sessionId: string): MessageRow[] {
    return this.withTransaction(() => {
      const queued = this.listQueuedMessages(sessionId);
      if (queued.length === 0) return [];
      this.db
        .prepare(
          `UPDATE messages SET status = 'interrupted'
           WHERE session_id = ? AND role = 'user' AND status = 'queued'`,
        )
        .run(sessionId);
      return queued.map((row) => ({ ...row, status: 'interrupted' as const }));
    });
  }

  cancelQueuedMessage(
    sessionId: string,
    messageId: string,
  ):
    | { status: 'cancelled'; row: MessageRow }
    | { status: 'not_found' }
    | { status: 'not_queued'; row: MessageRow } {
    return this.withTransaction(() => {
      const raw = this.db
        .prepare('SELECT * FROM messages WHERE id = ? AND session_id = ?')
        .get(messageId, sessionId);
      if (!raw) return { status: 'not_found' as const };
      const existing = toPlainObject<MessageRow>(raw);
      if (existing.status !== 'queued') {
        return { status: 'not_queued' as const, row: existing };
      }
      this.db
        .prepare(`UPDATE messages SET status = 'interrupted' WHERE id = ? AND status = 'queued'`)
        .run(messageId);
      const updated = this.getMessageById(messageId) ?? {
        ...existing,
        status: 'interrupted' as const,
      };
      return { status: 'cancelled' as const, row: updated };
    });
  }

  /**
   * Full-text search across messages using FTS5 trigram for >=3-char tokens and escaped LIKE
   * fallback for <3-char tokens (e.g. 2-char CJK terms like "飞书").
   */
  searchMessages(
    query: string,
    opts?: { sessionId?: string; limit?: number },
  ): MessageRow[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];

    const ftsTokens = tokens.filter((t) => [...t].length >= 3);
    const shortTokens = tokens.filter((t) => [...t].length < 3);

    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    let fromClause = 'FROM messages m';

    if (ftsTokens.length > 0) {
      fromClause = 'FROM messages_fts f JOIN messages m ON m.seq = f.rowid';
      conditions.push('messages_fts MATCH ?');
      params.push(ftsTokens.map(escapeFtsTrigramToken).join(' AND '));
    }

    for (const shortToken of shortTokens) {
      conditions.push(`m.content LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(shortToken)}%`);
    }

    if (opts?.sessionId) {
      conditions.push('m.session_id = ?');
      params.push(opts.sessionId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT m.* ${fromClause} ${whereClause} ORDER BY m.seq DESC LIMIT ?`)
      .all(...params);
    return rows.map((r) => toPlainObject<MessageRow>(r));
  }

  // ===================== Channel Bindings =====================

  getBinding(bindingKey: string): (LinkedChannelSummary & { sessionId: string }) | null {
    const row = this.db
      .prepare('SELECT * FROM channel_bindings WHERE binding_key = ?')
      .get(bindingKey);
    return row ? mapBindingRow(toPlainObject<ChannelBindingRow>(row)) : null;
  }

  listBindingsForSession(sessionId: string): LinkedChannelSummary[] {
    return this.db
      .prepare(
        'SELECT * FROM channel_bindings WHERE session_id = ? ORDER BY updated_at DESC',
      )
      .all(sessionId)
      .map((r) => {
        const mapped = mapBindingRow(toPlainObject<ChannelBindingRow>(r));
        const { sessionId: _ignored, ...summary } = mapped;
        return summary;
      });
  }

  listAllBindings(): Array<LinkedChannelSummary & { sessionId: string }> {
    return this.db
      .prepare('SELECT * FROM channel_bindings ORDER BY updated_at DESC')
      .all()
      .map((r) => mapBindingRow(toPlainObject<ChannelBindingRow>(r)));
  }

  upsertBinding(input: {
    bindingKey: string;
    channel: ChannelId;
    chatId: string;
    chatType: 'dm' | 'group';
    chatName?: string;
    sessionId: string;
    requireMention?: boolean;
    conversationMode?: 'chat' | 'thread';
    replyPolicy?: 'origin' | 'mirror';
    enabled?: boolean;
  }): LinkedChannelSummary & { sessionId: string } {
    const existing = this.getBinding(input.bindingKey);
    const now = Date.now();
    const requireMention =
      input.requireMention !== undefined
        ? input.requireMention
        : existing?.requireMention ?? (input.chatType === 'group');
    const conversationMode =
      input.conversationMode ?? existing?.conversationMode ?? 'chat';
    const replyPolicy = input.replyPolicy ?? existing?.replyPolicy ?? 'origin';
    const enabled = input.enabled !== undefined ? input.enabled : existing?.enabled ?? true;
    const chatName = input.chatName !== undefined ? input.chatName : existing?.chatName;

    this.db
      .prepare(
        `INSERT INTO channel_bindings (
          binding_key, channel, chat_id, chat_type, chat_name, session_id,
          require_mention, conversation_mode, reply_policy, enabled, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(binding_key) DO UPDATE SET
          channel = excluded.channel,
          chat_id = excluded.chat_id,
          chat_type = excluded.chat_type,
          chat_name = COALESCE(excluded.chat_name, channel_bindings.chat_name),
          session_id = excluded.session_id,
          require_mention = excluded.require_mention,
          conversation_mode = excluded.conversation_mode,
          reply_policy = excluded.reply_policy,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.bindingKey,
        input.channel,
        input.chatId,
        input.chatType,
        chatName ?? null,
        input.sessionId,
        requireMention ? 1 : 0,
        conversationMode,
        replyPolicy,
        enabled ? 1 : 0,
        now,
      );

    return this.getBinding(input.bindingKey)!;
  }

  deleteBinding(bindingKey: string): boolean {
    const res = this.db
      .prepare('DELETE FROM channel_bindings WHERE binding_key = ?')
      .run(bindingKey);
    return Number(res.changes) > 0;
  }

  // ===================== Inbound Dedup =====================

  claimInboundDedup(channel: ChannelId, externalId: string, now = Date.now()): boolean {
    const res = this.db
      .prepare(
        'INSERT OR IGNORE INTO inbound_dedup (channel, external_id, received_at) VALUES (?, ?, ?)',
      )
      .run(channel, externalId, now);
    return Number(res.changes) > 0;
  }

  pruneInboundDedup(maxAgeMs = 7 * 24 * 60 * 60 * 1000, now = Date.now()): number {
    const cutoff = now - maxAgeMs;
    const res = this.db
      .prepare('DELETE FROM inbound_dedup WHERE received_at < ?')
      .run(cutoff);
    return Number(res.changes);
  }

  getPendingRollback(sessionId: string): PendingRollback | null {
    const row = this.getSessionRow(sessionId);
    return safeParseJson<PendingRollback | null>(row?.pending_rollback_json, null);
  }

  setPendingRollback(sessionId: string, rollback: PendingRollback | null): void {
    this.db.prepare('UPDATE sessions SET pending_rollback_json = ? WHERE id = ?')
      .run(rollback ? JSON.stringify(rollback) : null, sessionId);
  }

  insertCronRun(run: Omit<CronRunRow, 'id'>): void {
    this.db.prepare(`INSERT INTO cron_runs
      (job_id, job_name, session_id, triggered_at, finished_at, outcome, signal_source, summary, tool_count, duration_ms, injected_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.job_id, run.job_name, run.session_id, run.triggered_at, run.finished_at, run.outcome,
      run.signal_source, run.summary, run.tool_count, run.duration_ms, run.injected_at,
    );
  }

  listPendingCronRuns(sessionId: string): CronRunRow[] {
    return this.db.prepare(`SELECT * FROM cron_runs WHERE session_id = ? AND injected_at IS NULL
      ORDER BY triggered_at, id`).all(sessionId).map((row) => toPlainObject<CronRunRow>(row));
  }

  markCronRunsInjected(ids: number[], at: number): void {
    if (!ids.length) return;
    this.db.prepare(`UPDATE cron_runs SET injected_at = ? WHERE injected_at IS NULL
      AND id IN (SELECT value FROM json_each(?))`).run(at, JSON.stringify(ids));
  }

  countConsecutiveCronErrors(jobId: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM cron_runs
      WHERE job_id = ? AND outcome = 'error' AND id > COALESCE(
        (SELECT MAX(id) FROM cron_runs WHERE job_id = ? AND outcome != 'error'), 0
      )`).get(jobId, jobId);
    return Number(row?.count ?? 0);
  }

  updateCronJobRunResult(jobId: string, triggeredAt: number, outcome: CronOutcome, error?: string): void {
    this.db.prepare('UPDATE cron_jobs SET last_status = ?, last_error = ? WHERE id = ? AND last_run_at = ?')
      .run(outcome, error ?? null, jobId, triggeredAt);
  }

  // ===================== Cron Jobs =====================

  listCronJobs(): CronJobDto[] {
    return this.db
      .prepare('SELECT * FROM cron_jobs ORDER BY created_at DESC')
      .all()
      .map((r) => mapCronRow(toPlainObject<CronJobRow>(r)));
  }

  getCronJob(id: string): CronJobDto | null {
    const row = this.db.prepare('SELECT * FROM cron_jobs WHERE id = ?').get(id);
    return row ? mapCronRow(toPlainObject<CronJobRow>(row)) : null;
  }

  createCronJob(input: {
    id?: string;
    name: string;
    sessionId: string;
    scheduleType: 'cron' | 'once';
    scheduleExpr: string;
    prompt: string;
    notifyBindingKey?: string;
    enabled?: boolean;
    allowSilent?: boolean;
    nextRunAt?: number | null;
  }): CronJobDto {
    const id = input.id ?? `cron_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO cron_jobs (
          id, name, session_id, schedule_type, schedule_expr, prompt,
          notify_binding_key, enabled, allow_silent, next_run_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.sessionId,
        input.scheduleType,
        input.scheduleExpr.trim(),
        input.prompt,
        input.notifyBindingKey ?? null,
        input.enabled === false ? 0 : 1,
        (input.allowSilent ?? (input.scheduleType === 'cron')) ? 1 : 0,
        input.nextRunAt ?? null,
        now,
      );
    return this.getCronJob(id)!;
  }

  updateCronJob(
    id: string,
    patch: {
      name?: string;
      sessionId?: string;
      scheduleType?: 'cron' | 'once';
      scheduleExpr?: string;
      prompt?: string;
      notifyBindingKey?: string | null;
      enabled?: boolean;
      allowSilent?: boolean;
      nextRunAt?: number | null;
      lastRunAt?: number | null;
      lastStatus?: string | null;
      lastError?: string | null;
    },
  ): CronJobDto | null {
    const existing = this.getCronJob(id);
    if (!existing) return null;

    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.name !== undefined) {
      sets.push('name = ?');
      params.push(patch.name.trim());
    }
    if (patch.sessionId !== undefined) {
      sets.push('session_id = ?');
      params.push(patch.sessionId);
    }
    if (patch.scheduleType !== undefined) {
      sets.push('schedule_type = ?');
      params.push(patch.scheduleType);
    }
    if (patch.scheduleExpr !== undefined) {
      sets.push('schedule_expr = ?');
      params.push(patch.scheduleExpr.trim());
    }
    if (patch.prompt !== undefined) {
      sets.push('prompt = ?');
      params.push(patch.prompt);
    }
    if (patch.notifyBindingKey !== undefined) {
      sets.push('notify_binding_key = ?');
      params.push(patch.notifyBindingKey);
    }
    if (patch.enabled !== undefined) {
      sets.push('enabled = ?');
      params.push(patch.enabled ? 1 : 0);
    }
    if (patch.allowSilent !== undefined) {
      sets.push('allow_silent = ?');
      params.push(patch.allowSilent ? 1 : 0);
    }
    if (patch.nextRunAt !== undefined) {
      sets.push('next_run_at = ?');
      params.push(patch.nextRunAt);
    }
    if (patch.lastRunAt !== undefined) {
      sets.push('last_run_at = ?');
      params.push(patch.lastRunAt);
    }
    if (patch.lastStatus !== undefined) {
      sets.push('last_status = ?');
      params.push(patch.lastStatus);
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error = ?');
      params.push(patch.lastError);
    }

    if (sets.length === 0) return existing;
    params.push(id);
    this.db.prepare(`UPDATE cron_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getCronJob(id);
  }

  deleteCronJob(id: string): boolean {
    const res = this.db.prepare('DELETE FROM cron_jobs WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  listDueCronJobs(now = Date.now()): CronJobDto[] {
    return this.db
      .prepare(
        `SELECT * FROM cron_jobs
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC`,
      )
      .all(now)
      .map((r) => mapCronRow(toPlainObject<CronJobRow>(r)));
  }

  getNextCronRunAt(): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(next_run_at) AS next_run_at
         FROM cron_jobs
         WHERE enabled = 1 AND next_run_at IS NOT NULL`,
      )
      .get();
    if (!row) return null;
    const plain = toPlainObject<{ next_run_at: number | null }>(row);
    return typeof plain.next_run_at === 'number' && Number.isFinite(plain.next_run_at)
      ? plain.next_run_at
      : null;
  }

  // ===================== KV State =====================

  getKv<T = unknown>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM kv_state WHERE key = ?')
      .get(key);
    if (!row) return null;
    const plain = toPlainObject<{ value_json: string }>(row);
    return safeParseJson<T | null>(plain.value_json, null);
  }

  setKv(key: string, value: unknown): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO kv_state (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
  }

  deleteKv(key: string): void {
    this.db.prepare('DELETE FROM kv_state WHERE key = ?').run(key);
  }
}
