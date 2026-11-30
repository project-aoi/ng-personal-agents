# ng-personal-agents — Exact HTTP & SSE API Contract

All JSON endpoints return HTTP `200`/`201` with JSON payload on success, or `{ error: string }` on error (TTS errors may also carry `code`).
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
  - Body: `{ title?: string, cwd?: string, runner?: RunnerId, model?: string | null, modelProvider?: string | null, effort?: string | null, backendVariant?: BackendVariant | null, pinned?: boolean, archived?: boolean, voiceMode?: TtsVoiceMode | null, voiceOverride?: TtsVoiceOverride | null }`
  - Voice modes are `off`, `auto`, and `always`. An override replaces the previous voice override; only model, voice, languageCode, style and seed are accepted. Send `null` for either field to inherit from global settings. Changes publish `session_upsert`.
  - Resp: `{ session: SessionDto }`
- `DELETE /api/sessions/:id`
  - Aborts running turns and synthesis first, then deletes the session attachment directory and DB session. The workspace (`cwd`) is never removed.
  - Resp: `{ ok: true }`
- `POST /api/sessions/:id/clear`
  - Resets native runner session context (`runner_sessions_json = '{}'`, updates `context_reset_seq`), appends `--- [context reset] ---` divider to transcript.
  - Resp: `{ ok: true, session: SessionDto }`
- `GET /api/sessions/:id/messages?beforeSeq=<seq>&limit=<number>` (default `limit=50`)
  - Resp: `SessionHistoryResponse` (`{ session, messages, hasMore, activeTurn, queuedMessages, synthesizingMessageIds?, eventSeq }`, `messages` ordered ascending by `seq`)
- `POST /api/sessions/:id/messages`
  - Body: `{ content: string, clientId?: string, attachmentIds?: string[], mode?: 'auto' | 'steer' | 'queue' }`
  - Note: If `content` is a slash command (`/clear`, `/stop`, `/model ...`, `/agents ...`, `/voice ...`, `/status`, `/help`), server may execute it directly or handle via command dispatcher and return `{ action: 'command', commandReply?: string, message?: MessageDto }`; normal prompts return `{ action: 'started' | 'steered' | 'queued', message: MessageDto }`.
- `DELETE /api/sessions/:id/messages/:messageId`
  - Cancels a single `status === 'queued'` user message (`status = 'interrupted'`, broadcasts `message_updated`); returns `409` if not `'queued'`, `404` if missing.
  - Resp: `{ ok: true, message: MessageDto }`
- `POST /api/sessions/:id/interrupt`
  - Body (optional): `{ cancelQueued?: boolean }` (default `true`; cancels all queued messages in addition to interrupting the active turn, awaiting fast settlement up to 1200ms)
  - Resp: `{ ok: true, interrupted: boolean, cancelledQueuedCount: number, session: SessionDto, activeTurn: ActiveTurnSnapshot | null }`
- `POST /api/sessions/:id/attachments`
  - `multipart/form-data` with field `file` (or multiple `files`, 50MB max per file)
  - Resp: `{ attachments: AttachmentMeta[] }`
- `GET|HEAD /api/attachments/:sessionId/:date/:filename`
  - Streams an authenticated file with path containment, `Content-Length` and `Accept-Ranges: bytes`. A single byte range (closed, open-ended, or suffix) returns `206` with `Content-Range`; an invalid or unsatisfiable range returns `416` with `Content-Range: bytes */<size>`. HEAD returns the corresponding headers without a body.
  - Recognized images and browser-playable audio formats play inline. SILK and AMR download as files. Use `?download=1` to force download; all other formats download by default.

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
- `GET /api/system/status` → `SystemStatusDto` (includes the redacted `tts` summary)
- `PUT /api/system/preferences`
  - Body: `Partial<SystemPreferencesDto>`
  - Resp: `{ preferences: SystemPreferencesDto }`


## 9. Voice synthesis

- `GET /api/tts/config` → `TtsConfigDto`, including presets, FFmpeg readiness and a masked API Key.
- `PUT /api/tts/config` accepts a partial `TtsConfigUpdateDto` and returns the updated config. Blank or masked `google.apiKey` preserves the stored credential; set `google.clearApiKey: true` to remove it.
- `POST /api/tts/test` accepts `{ text, config? }` and returns `TtsTestResultDto` (base64 MP3 and audio metadata). The optional patch is used only for the audition; nothing is added to the session or saved to settings.
- `GET /api/tts/voices?languageCode=zh-CN` → `{ voices: TtsVoiceDto[] }`; omit the filter to query all languages.
- `POST /api/sessions/:id/messages/:messageId/tts` reads a finished assistant message and returns `{ message, attachment, cached }`. It appends an audio attachment to the existing message, without creating a turn or sending to IM. Matching audio is reused only within the same session.
- `message_voice_state` reports `synthesizing`, `ready`, or `error`; new attachments arrive via `message_updated`. `tts_config_updated` carries the new public summary. The Web and IM command `/voice [status|off|auto|always|voice <name>|preset <id>]` updates the bound session. The completed text reply is read asynchronously in `always`, or in `auto` for an inbound IM voice message when `autoReplyInboundVoice` is enabled. A turn that explicitly sent audio is not auto-read. Voice synthesis failure leaves the text reply intact.

### Daemon-local voice commands

The CLI uses a private `runtime/voice.sock` (mode `0600`). If Unix sockets are unavailable, it uses a random loopback port with a private `runtime/voice.token` locator and bearer token. Neither transport exposes the encrypted configuration or main HTTP routes.

- `GET /v1/status` and `GET /v1/voices` return public settings/presets and voices. Both accept `sessionId`; voices may also use `languageCode`.
- `POST /v1/generate` accepts `{ sessionId, text, override?, out? }`. It returns the MP3 path and metadata without creating a message or sending it. Managed drafts are kept for 24 hours; workspace output is not pruned.
- `POST /v1/send` accepts `{ sessionId, file, caption?, transcript?, channel? }`. It creates an assistant message immediately and returns its IDs, duration, and `deliveredTo`. `deliveredTo` confirms the WebUI message and lists IM channels queued in the durable Outbox, not remote receipts. By default, IM routing uses the current turn’s origin and enabled mirror bindings; `channel: "webui"` skips IM. Use the session draft directory, workspace or system temp directory; sends require a recognized audio file up to 25 MiB.
- CLI results are JSON; failures use `{ ok: false, code, error }` and exit status 1. The daemon enforces per-turn generation/send limits and at most 15 CLI write operations per session in five minutes.

### IM delivery

- Telegram and Feishu use native Opus bubbles. QQ uses Tencent SILK v3 with segments of at most 58 seconds and a 5 MB limit on each Base64 upload. When a QQ passive reply budget (five replies per inbound message, 4.5-minute local cutoff) cannot accommodate the clip, a summary may use a remaining passive reply; it never uses proactive text quota. A partially sent clip is recorded as failed without replay or a whole-clip summary.
- WeChat sends the original MP3 as an iLink file card. Permanent native delivery failures fall back to the original MP3 on channels that accept files, then to a text summary. Transient send failures retry the same format. The WebUI archive remains MP3 regardless of the delivery format.
