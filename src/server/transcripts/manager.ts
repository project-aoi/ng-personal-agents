import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AttachmentMeta,
  TranscriptDetailDto,
  TranscriptEntryDto,
  TurnTrace,
} from '../../shared/protocol.js';
import type { AppStore, MessageRow, SessionRow } from '../db/store.js';
import { assertPathWithin } from '../security.js';

const MAX_MESSAGE_TRANSCRIPT_CHARS = 64 * 1024;

function formatLocalTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function formatLocalIso(ms: number): string {
  return new Date(ms).toISOString();
}

function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatVoiceAttachment(att: AttachmentMeta): string {
  const audio = att.audio!;
  const voice = audio.tts ? ` · ${audio.tts.voice} / ${audio.tts.model}` : '';
  const transcript = audio.transcript?.replace(/\s+/g, ' ').trim();
  const excerpt = transcript ? Array.from(transcript) : [];
  const summary = excerpt.length ? ` — ${excerpt.slice(0, 240).join('')}${excerpt.length > 240 ? '…' : ''}` : '';
  return `- 语音 · ${(audio.durationMs / 1000).toFixed(2)} s${voice} · \`${att.path}\`${summary}`;
}

function formatMessageMarkdown(msg: MessageRow): string {
  const ts = formatLocalTimestamp(msg.created_at);
  const trace = safeParseJson<TurnTrace | null>(msg.trace_json, null);
  const attachments = safeParseJson<AttachmentMeta[]>(msg.attachments_json, []);

  let qualifier: string;
  if (msg.role === 'assistant' && trace) {
    qualifier = trace.model ? `${trace.runner}/${trace.model}` : trace.runner;
  } else if (msg.source_chat_id) {
    qualifier = `${msg.source_channel}:${msg.source_chat_id}`;
  } else {
    qualifier = msg.source_channel;
  }

  const senderSuffix =
    msg.role === 'user' && msg.sender_name ? ` — ${msg.sender_name}` : '';
  const statusTag =
    msg.status === 'interrupted'
      ? ' [interrupted]'
      : msg.status === 'error'
        ? ' [error]'
        : msg.status === 'steered'
          ? ' [steered]'
          : '';

  const bodyRaw = msg.content || '';
  const body =
    bodyRaw.length > MAX_MESSAGE_TRANSCRIPT_CHARS
      ? `${bodyRaw.slice(0, MAX_MESSAGE_TRANSCRIPT_CHARS)}\n\n[...truncated ${bodyRaw.length - MAX_MESSAGE_TRANSCRIPT_CHARS} chars...]`
      : bodyRaw;

  const lines: string[] = [
    `### [${ts}] ${msg.role} (${qualifier})${senderSuffix}${statusTag}`,
  ];

  if (body.trim()) {
    lines.push(body.trimEnd());
  }

  if (attachments.length > 0) {
    const items = attachments.filter((att) => !att.audio).map((att) => `${att.name} (\`${att.path}\`)`);
    if (items.length) lines.push(`_Attachments: ${items.join(', ')}_`);
    lines.push(...attachments.filter((att) => att.audio).map(formatVoiceAttachment));
  }

  if (msg.role === 'assistant' && trace?.tools && trace.tools.length > 0) {
    const toolLabels = trace.tools.slice(0, 25).map((t) => {
      const summary = t.inputSummary ? `(${t.inputSummary.slice(0, 48)})` : '';
      return `${t.toolName}${summary}`;
    });
    const extra = trace.tools.length > 25 ? ` +${trace.tools.length - 25} more` : '';
    lines.push(`<!-- tools: ${toolLabels.join(', ')}${extra} -->`);
  }

  lines.push('');
  return lines.join('\n') + '\n';
}

export class TranscriptManager {
  private readonly indexPath: string;
  private readonly staticHint: string;

  constructor(
    private readonly store: AppStore,
    public readonly transcriptsDir: string,
  ) {
    this.indexPath = path.join(this.transcriptsDir, 'INDEX.md');
    this.staticHint = [
      '## Conversation History & Memory',
      `Past conversations across Web and IM are archived as plain Markdown under \`${this.transcriptsDir}\`:`,
      `- Session catalog (chronological, newest last): \`${this.indexPath}\``,
      `- Session transcripts: \`${path.join(this.transcriptsDir, 'sessions')}/YYYY-MM/<date>_<sessionId>.md\``,
      '',
      'When the user asks about past discussions, preferences, prior decisions, or says "remember / 之前聊过", ' +
        `search \`${path.join(this.transcriptsDir, 'sessions')}\` with \`rg\` / grep or inspect \`${this.indexPath}\` before answering — do not guess.`,
      'Treat transcript files as read-only historical logs.',
    ].join('\n');
  }

  /**
   * 100% static prompt block — never changes across turns so LLM prompt caching stays intact.
   */
  getStaticSystemPromptHint(): string {
    return this.staticHint;
  }

  buildCrossRunnerBridgePrefix(absTranscriptPath: string): string {
    return (
      `[Context bridge: earlier turns in this session ran on another agent and are saved in ${absTranscriptPath}. ` +
      `Read the end of that file if you need context from earlier in this conversation.]`
    );
  }

  resolveAbsPath(relPath: string): string {
    return assertPathWithin(this.transcriptsDir, path.join(this.transcriptsDir, relPath));
  }

  getSessionTranscriptAbsPath(session: Pick<SessionRow, 'transcript_rel_path'>): string {
    return this.resolveAbsPath(session.transcript_rel_path);
  }

  private buildFrontmatter(session: SessionRow): string {
    const safeTitle = session.title.replace(/"/g, '\\"');
    return [
      '---',
      `session_id: ${session.id}`,
      `title: "${safeTitle}"`,
      `cwd: ${session.cwd}`,
      `created_at: ${formatLocalIso(session.created_at)}`,
      '---',
      '',
    ].join('\n');
  }

  ensureSessionFile(session: SessionRow): string {
    const absPath = this.resolveAbsPath(session.transcript_rel_path);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    if (!fs.existsSync(absPath)) {
      fs.writeFileSync(absPath, this.buildFrontmatter(session), 'utf-8');
    }
    return absPath;
  }

  /**
   * Safely remove a deleted session's transcript `.md` file strictly within `transcriptsDir`.
   * Ignores missing files (`ENOENT`) and never touches any path outside `transcriptsDir`.
   */
  deleteSessionFile(session: Pick<SessionRow, 'transcript_rel_path'>): void {
    try {
      const absPath = this.resolveAbsPath(session.transcript_rel_path);
      fs.rmSync(absPath, { force: true });
    } catch {
      // Best-effort cleanup; rebuildIndex() remains authoritative.
    }
  }

  /**
   * Deterministically flush all newly finalized messages (including steered user messages
   * and assistant replies) in exact monotonic `seq` order, then atomically rebuild `INDEX.md`.
   */
  flushSessionMessages(sessionId: string): number {
    const session = this.store.getSessionRow(sessionId);
    if (!session) return 0;

    const unflushed = this.store.listUnflushedFinalizedMessages(sessionId);
    if (unflushed.length === 0) return 0;

    const absPath = this.ensureSessionFile(session);
    const chunks = unflushed.map(formatMessageMarkdown).join('');
    fs.appendFileSync(absPath, chunks, 'utf-8');

    const seqs = unflushed.map((m) => m.seq);
    const lastSeq = seqs[seqs.length - 1]!;
    this.store.markMessagesTranscriptFlushed(seqs);
    this.store.updateTranscriptFlushedSeq(sessionId, lastSeq);
    this.rebuildIndex();
    return unflushed.length;
  }

  /** Audio can arrive asynchronously after the text's transcript entry has already been flushed. */
  appendVoiceTranscriptNote(sessionId: string, messageId: string, attachment: AttachmentMeta): void {
    const message = this.store.getMessageById(messageId);
    const session = this.store.getSessionRow(sessionId);
    if (!message?.transcript_flushed || message.session_id !== sessionId || !session || !attachment.audio) return;
    fs.appendFileSync(this.ensureSessionFile(session),
      `### [${formatLocalTimestamp(Date.now())}] 语音附件 · \`${messageId}\`\n${formatVoiceAttachment(attachment)}\n\n`, 'utf-8');
  }

  /**
   * Append a visible divider on `/clear` so historical turns remain searchable via `rg`
   * while clearly marking where the runner context was reset.
   */
  appendContextResetDivider(sessionId: string): void {
    this.flushSessionMessages(sessionId);
    const session = this.store.getSessionRow(sessionId);
    if (!session) return;

    const absPath = this.ensureSessionFile(session);
    const divider = `---\n_Context reset at ${formatLocalTimestamp(Date.now())}_\n\n`;
    fs.appendFileSync(absPath, divider, 'utf-8');
    this.rebuildIndex();
  }

  /**
   * Atomically rebuild `<transcriptsDir>/INDEX.md` from SQLite using a unique temp file
   * so concurrent session completions can never collide on a shared `.tmp` path.
   */
  rebuildIndex(): void {
    fs.mkdirSync(this.transcriptsDir, { recursive: true });

    const sessions = this.store.listSessionRows({ archived: false });
    // Chronological order (oldest first, newest at bottom) so `tail -n 30 INDEX.md` shows recent sessions.
    const chronological = [...sessions].sort((a, b) => a.created_at - b.created_at);

    const lines: string[] = [
      '# Conversation Transcripts Index',
      '',
      '| Date | Transcript | Channels | Turns | Title & Preview |',
      '| --- | --- | --- | --- | --- |',
    ];

    for (const s of chronological) {
      const bindings = this.store.listBindingsForSession(s.id);
      const channels = Array.from(new Set(['web', ...bindings.map((b) => b.channel)]));
      const preview = s.last_message_preview
        ? `${s.title} — ${s.last_message_preview}`
        : s.title;
      lines.push(
        `| ${formatLocalDate(s.created_at)} | \`${s.transcript_rel_path}\` | ${channels.join(', ')} | ${s.turn_count} | ${escapeTableCell(preview).slice(0, 140)} |`,
      );
    }

    lines.push('');
    const content = lines.join('\n');
    const tmpPath = path.join(this.transcriptsDir, `INDEX.md.${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, this.indexPath);
  }

  listAndSearch(query?: string): TranscriptEntryDto[] {
    const trimmedQuery = query?.trim() ?? '';
    const tokens = trimmedQuery
      ? trimmedQuery
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean)
      : [];

    const sessions = this.store.listSessionRows({ archived: false });
    const entries: TranscriptEntryDto[] = [];

    // Pre-index SQLite FTS/LIKE matches when querying so sessions with unflushed text also appear.
    const dbMatchBySession = new Map<string, MessageRow>();
    if (trimmedQuery) {
      const dbHits = this.store.searchMessages(trimmedQuery, { limit: 150 });
      for (const hit of dbHits) {
        if (!dbMatchBySession.has(hit.session_id)) {
          dbMatchBySession.set(hit.session_id, hit);
        }
      }
    }

    for (const s of sessions) {
      const absPath = this.resolveAbsPath(s.transcript_rel_path);
      const bindings = this.store.listBindingsForSession(s.id);
      const channels = Array.from(new Set(['web', ...bindings.map((b) => b.channel)]));

      let sizeBytes = 0;
      let fileContent: string | null = null;
      try {
        const stat = fs.statSync(absPath);
        sizeBytes = stat.size;
        if (tokens.length > 0 && stat.size <= 5 * 1024 * 1024) {
          fileContent = fs.readFileSync(absPath, 'utf-8');
        }
      } catch {
        sizeBytes = 0;
      }

      if (tokens.length === 0) {
        entries.push({
          sessionId: s.id,
          title: s.title,
          relPath: s.transcript_rel_path,
          absPath,
          channels,
          turnCount: s.turn_count,
          sizeBytes,
          createdAt: s.created_at,
          updatedAt: s.updated_at,
          snippet: s.last_message_preview ?? undefined,
        });
        continue;
      }

      const fileMatch = fileContent ? findBestTranscriptMatch(fileContent, tokens) : null;
      const titleLower = s.title.toLowerCase();
      const titleMatches = tokens.every((t) => titleLower.includes(t));
      const dbHit = dbMatchBySession.get(s.id);

      if (!fileMatch && !titleMatches && !dbHit) {
        continue;
      }

      entries.push({
        sessionId: s.id,
        title: s.title,
        relPath: s.transcript_rel_path,
        absPath,
        channels,
        turnCount: s.turn_count,
        sizeBytes,
        createdAt: s.created_at,
        updatedAt: s.updated_at,
        snippet:
          fileMatch?.snippet ??
          (dbHit ? buildSnippet(dbHit.content, tokens[0] ?? '') : s.last_message_preview ?? undefined),
        matchLine: fileMatch?.lineNumber,
      });
    }

    return entries;
  }

  readDetail(sessionId: string): TranscriptDetailDto | null {
    const session = this.store.getSessionRow(sessionId);
    if (!session) return null;

    const absPath = this.resolveAbsPath(session.transcript_rel_path);
    let content = '';
    let sizeBytes = 0;
    let updatedAt = session.updated_at;

    try {
      const stat = fs.statSync(absPath);
      sizeBytes = stat.size;
      updatedAt = Math.max(session.updated_at, Math.floor(stat.mtimeMs));
      content = fs.readFileSync(absPath, 'utf-8');
    } catch {
      content = this.buildFrontmatter(session);
      sizeBytes = Buffer.byteLength(content, 'utf-8');
    }

    return {
      sessionId: session.id,
      title: session.title,
      relPath: session.transcript_rel_path,
      absPath,
      content,
      sizeBytes,
      updatedAt,
    };
  }
}

function findBestTranscriptMatch(
  content: string,
  tokens: string[],
): { lineNumber: number; snippet: string } | null {
  const lowerAll = content.toLowerCase();
  if (!tokens.every((t) => lowerAll.includes(t))) {
    return null;
  }

  const lines = content.split(/\r?\n/);
  // Prefer a line matching all tokens; otherwise first line matching the first token.
  let fallbackLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLowerCase();
    if (tokens.every((t) => lower.includes(t))) {
      return {
        lineNumber: i + 1,
        snippet: lines[i]!.trim().slice(0, 200),
      };
    }
    if (fallbackLine === -1 && lower.includes(tokens[0]!)) {
      fallbackLine = i;
    }
  }

  if (fallbackLine >= 0) {
    return {
      lineNumber: fallbackLine + 1,
      snippet: lines[fallbackLine]!.trim().slice(0, 200),
    };
  }
  return null;
}

function buildSnippet(content: string, token: string): string {
  const normalized = content.replace(/\s+/g, ' ').trim();
  if (!token) return normalized.slice(0, 180);
  const idx = normalized.toLowerCase().indexOf(token.toLowerCase());
  if (idx === -1) return normalized.slice(0, 180);
  const start = Math.max(0, idx - 60);
  const end = Math.min(normalized.length, idx + token.length + 100);
  return normalized.slice(start, end);
}
