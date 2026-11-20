# ng-personal-agents — Exact HTTP & SSE API Contract

All JSON endpoints return HTTP `200`/`201` with JSON payload on success, or `{ error: string }` with HTTP `400`/`401`/`403`/`404`/`409`/`429`/`500` on error.
Default server port: `3090` (`NGPA_PORT`, `NGPA_HOST`, default `127.0.0.1`).

## 1. Health & Auth
- `GET /api/health` → `{ ok: true, version: string, uptimeSec: number, activeTurns: number }` (public liveness check)
- `GET /api/auth/status` → `{ authRequired: boolean, authenticated: boolean, host: string }`
- `POST /api/auth/login`
  - Body: `{ token: string }`
  - Sets `HttpOnly; SameSite=Lax` signed cookie `ngpa_session` (`Secure` when HTTPS)
  - Resp: `{ ok: true, authenticated: true }`
- `POST /api/auth/logout`
  - Clears `ngpa_session` cookie → `{ ok: true }`

## 2. Live SSE Stream
- `GET /api/events` (supports `Last-Event-ID` header or `?since=<seq>` query param; accepts `ngpa_session` cookie or `Authorization: Bearer <token>`)
  - Sends SSE frames: `id: <seq>\ndata: <JSON.stringify(SequencedLiveEvent)>\n\n` (where `SequencedLiveEvent = { seq: number, timestamp: number, event: LiveEvent }`)
  - Immediately emits a `hello` `LiveEvent` on connection; emits `resync_required` if client's `Last-Event-ID` is from a different `serverEpoch` or older than the 2,000-event ring buffer.
  - Sends `: ping\n\n` comment every 20s.

## 3. Sessions, Messages & Attachments
- `GET /api/sessions?q=<search>&channel=<all|web|feishu|telegram|qq|wechat>&archived=<0|1>`
  - Resp: `{ sessions: SessionDto[] }` (sorted: `pinned DESC, updatedAt DESC`)
- `POST /api/sessions`
  - Body: `{ title?: string, cwd?: string, runner?: RunnerId, model?: string, modelProvider?: string, effort?: string, backendVariant?: BackendVariant }`
  - Resp: `{ session: SessionDto }`
- `PATCH /api/sessions/:id`
  - Body: `{ title?: string, cwd?: string, runner?: RunnerId, model?: string | null, modelProvider?: string | null, effort?: string | null, backendVariant?: BackendVariant | null, pinned?: boolean, archived?: boolean }`
  - Resp: `{ session: SessionDto }`
- `DELETE /api/sessions/:id`
  - Aborts any running turn first, deletes DB session (NEVER deletes `cwd`!).
  - Resp: `{ ok: true }`
- `POST /api/sessions/:id/clear`
  - Resets native runner session context (`runner_sessions_json = '{}'`, updates `context_reset_seq`), appends `--- [context reset] ---` divider to transcript.
  - Resp: `{ ok: true, session: SessionDto }`
- `GET /api/sessions/:id/messages?beforeSeq=<seq>&limit=<number>` (default `limit=50`)
  - Resp: `SessionHistoryResponse` (`{ session, messages, hasMore, activeTurn, queuedMessages, eventSeq }`, `messages` ordered ascending by `seq`)
- `POST /api/sessions/:id/messages`
  - Body: `{ content: string, clientId?: string, attachmentIds?: string[], mode?: 'auto' | 'steer' | 'queue' }`
  - Note: If `content` is a slash command (`/clear`, `/stop`, `/model ...`, `/agents ...`, `/status`, `/help`), server may execute it directly or handle via command dispatcher and return `{ action: 'command', commandReply?: string, message?: MessageDto }`; normal prompts return `{ action: 'started' | 'steered' | 'queued', message: MessageDto }`.
- `DELETE /api/sessions/:id/messages/:messageId`
  - Cancels a single `status === 'queued'` user message (`status = 'interrupted'`, broadcasts `message_updated`); returns `409` if not `'queued'`, `404` if missing.
  - Resp: `{ ok: true, message: MessageDto }`
- `POST /api/sessions/:id/interrupt`
  - Body (optional): `{ cancelQueued?: boolean }` (default `true`; cancels all queued messages in addition to interrupting the active turn, awaiting fast settlement up to 1200ms)
  - Resp: `{ ok: true, interrupted: boolean, cancelledQueuedCount: number, session: SessionDto, activeTurn: ActiveTurnSnapshot | null }`
- `POST /api/sessions/:id/attachments`
  - `multipart/form-data` with field `file` (or multiple `files`, 50MB max per file)
  - Resp: `{ attachments: AttachmentMeta[] }`
- `GET /api/attachments/:sessionId/:date/:filename`
  - Serves binary file with strict `realpath` containment inside `<DATA_DIR>/attachments/<sessionId>` and safe `Content-Type` (`Content-Disposition: attachment` for non-image/SVG types to prevent XSS).

## 4. Filesystem Directory Helper (for `cwd` Picker)
- `GET /api/fs/dirs?path=<dirPath>`
  - Defaults to `defaultCwd` / `os.homedir()` when `path` omitted.
  - Resp: `{ currentPath: string, parentPath: string | null, dirs: Array<{ name: string, path: string }> }`

## 5. Runners & Models
- `GET /api/runners` → `{ runners: RunnerInfoDto[] }`
- `POST /api/runners/:id/refresh` → `{ runner: RunnerInfoDto }`

## 6. Transcripts Explorer
- `GET /api/transcripts?q=<query>`
  - Resp: `{ entries: TranscriptEntryDto[], transcriptsDir: string }`
- `GET /api/transcripts/:sessionId`
  - Resp: `{ transcript: TranscriptDetailDto }`

## 6b. Persistent Global Rules (`AGENTS.md`)
- `GET /api/agents-md`
  - Resp: `{ agentsMd: AgentsMdDto }` (`{ path, content, hash, sizeBytes, updatedAt }`)
- `PUT /api/agents-md`
  - Body: `{ content: string }` (max 256 KB UTF-8, atomic write, broadcasts SSE `agents_md_updated`)
  - Resp: `{ agentsMd: AgentsMdDto }`

## 7. IM Channels, Pairing, Bindings & Outbox
- `GET /api/im/channels` → `{ channels: ChannelStatusDto[] }`
- `GET /api/im/channels/:channel` → `{ channel: ChannelStatusDto, config: Record<string, unknown> }` (secrets masked as `""` / `hasSecret` booleans or masked preview; saving empty/unchanged secret keeps existing stored secret)
- `PUT /api/im/channels/:channel`
  - Body: `Record<string, unknown>` (e.g. Feishu `{ enabled, appId, appSecret, apiDomain, streamingCard, replyThreadingMode }`; Telegram `{ enabled, botToken, proxyUrl, liveStream }`; QQ `{ enabled, appId, appSecret }`; WeChat `{ enabled, botToken, ilinkBotId, baseUrl, cdnBaseUrl }`)
  - Resp: `{ channel: ChannelStatusDto }`
- `POST /api/im/channels/:channel/test` → `{ ok: boolean, detail: string }`
- `POST /api/im/channels/wechat/qr` → `{ qrDataUrl?: string, qrUrl?: string, message: string }` (subsequent scan/confirm states stream over SSE `wechat_qr` + `channel_status`)
- `GET /api/im/pairing` → `{ pending: PairingRequestDto[], allowlist: AllowlistEntryDto[] }`
- `POST /api/im/pairing/approve`
  - Body: `{ code: string }` → `{ approved: AllowlistEntryDto }`
- `POST /api/im/pairing/code`
  - Body: `{ channel: ChannelId }` → `{ code: string, expiresAt: number }`
- `DELETE /api/im/pairing/allowlist/:channel/:chatId` → `{ ok: true }` (`:chatId` URL-encoded)
- `GET /api/im/bindings` → `{ bindings: Array<LinkedChannelSummary & { sessionId: string, sessionTitle?: string }> }`
- `POST /api/im/bindings`
  - Body: `{ channel: ChannelId, chatId: string, chatType?: 'dm' | 'group', chatName?: string, sessionId: string, requireMention?: boolean, conversationMode?: 'chat' | 'thread', replyPolicy?: 'origin' | 'mirror', enabled?: boolean }`
  - Resp: `{ binding: LinkedChannelSummary & { sessionId: string } }`
- `PATCH /api/im/bindings/:bindingKey` (`:bindingKey` URL-encoded)
  - Body: `{ sessionId?: string, chatName?: string, requireMention?: boolean, conversationMode?: 'chat' | 'thread', replyPolicy?: 'origin' | 'mirror', enabled?: boolean }`
  - Resp: `{ binding: LinkedChannelSummary & { sessionId: string } }`
- `DELETE /api/im/bindings/:bindingKey` → `{ ok: true }`
- `GET /api/im/outbox?status=<pending|sending|sent|failed>&limit=<number>` → `{ records: OutboxRecordDto[], counts: { pending: number, failed: number } }`
- `POST /api/im/outbox/:id/retry` → `{ ok: true }`
- `DELETE /api/im/outbox/:id` → `{ ok: true }`

## 8. Cron & System Preferences
- `GET /api/cron` → `{ jobs: CronJobDto[] }`
- `POST /api/cron`
  - Body: `{ name: string, sessionId: string, scheduleType: 'cron' | 'once', scheduleExpr: string, prompt: string, notifyBindingKey?: string, enabled?: boolean }`
  - Resp: `{ job: CronJobDto }`
- `PATCH /api/cron/:id`
  - Body: `{ name?: string, sessionId?: string, scheduleType?: 'cron' | 'once', scheduleExpr?: string, prompt?: string, notifyBindingKey?: string | null, enabled?: boolean }`
  - Resp: `{ job: CronJobDto }`
- `DELETE /api/cron/:id` → `{ ok: true }`
- `POST /api/cron/:id/run` → `{ ok: true }`
- `GET /api/system/status` → `SystemStatusDto`
- `PUT /api/system/preferences`
  - Body: `Partial<SystemPreferencesDto>`
  - Resp: `{ preferences: SystemPreferencesDto }`
