# ng-personal-agents — Master Architecture Specification

## 1. Positioning & Core Principles

`ng-personal-agents` is an always-on (24/7), single-owner personal agent daemon with a refined WebUI and multi-IM gateway (**Feishu / Lark, Telegram, QQ, WeChat**), backed directly by native host CLI coding/general agents (**Claude Code, OpenAI Codex, Google Antigravity `agy`, and TraeX**).

### Guiding Principles
1. **Direct Native CLI Execution (Zero Wrapper Bloat)**:
   - Spawn `claude`, `codex`, `agy`, and `traex` directly from the daemon process using their native non-interactive / JSON-RPC protocols, running under the owner's real `$HOME` and target `cwd`.
   - Preserve 100% compatibility with user-installed CLI skills, plugins, MCP servers, SSH keys, and git configs.
   - **Strict 0% Coupling to `ng-agents`**: No `ng-agents` imports, clients, or task/workflow orchestration engines. Interop happens naturally through shared host workspaces and native CLI tools/MCPs.
   - **Workspace Safety (`P-SAFE-1`)**: Deleting or resetting a session NEVER deletes user working directories (`cwd`).
2. **Transcript-First Memory (Zero LLM Memory Overhead, Prompt-Cache Safe)**:
   - Every completed turn appends clean, human-readable Markdown to `<DATA_DIR>/transcripts/sessions/YYYY-MM/YYYY-MM-DD_<sessionId>.md` and updates `<DATA_DIR>/transcripts/INDEX.md`.
   - Each runner receives a **completely static** ~10-line transcript-search instruction block + read access to `<DATA_DIR>/transcripts` (`--add-dir`), preserving 100% LLM prompt-cache hit rates while enabling fast `rg`/`grep` recall across all past Web + IM conversations.
3. **Direct Reply & Unified Event Stream**:
   - Eliminate `happyclaw`'s MCP `send_message` split, file-IPC polling, and 1-second DB polling.
   - Assistant output streams directly as normalized `StreamEvent`s to WebUI (SSE) and IM live handles (Feishu Progress Card + CardKit streaming, Telegram throttled message edit), with durable SQLite `im_outbox` fallback/delivery and automatic local media attachment extraction.
4. **Honest Single-Owner Security**:
   - Default bind `127.0.0.1:3090`: zero-friction localhost WebUI with `Host` and cross-origin write (`Origin`/`Sec-Fetch-Site`) protection.
   - Non-loopback bind (`0.0.0.0` or `NGPA_REQUIRE_AUTH=1`): **fail-closed at startup** unless an access token/password is set (`scryptSync` + `timingSafeEqual`, signed `HttpOnly; SameSite=Lax` cookie + `Bearer` header).
   - IM channels enforce pairing/allowlist security + group `@mention` gating so strangers can never trigger local CLI execution.

---

## 2. Repository & Module Layout

Single ESM TypeScript package (`Node >= 24`, `pnpm`, `node:sqlite`, `hono`, `React 19 + Vite`, `vitest`), zero native C++ addons, zero copy-sync scripts:

```text
ng-personal-agents/
├── bin/
│   └── ngpa.mjs                        # CLI launcher (`start`, `doctor`, `token`, `--port`, `--host`, `--data-dir`)
├── docs/
│   └── architecture.md
├── src/
│   ├── shared/                         # Pure TypeScript contracts & helpers shared by server & web
│   │   ├── protocol.ts                 # RunnerId, ChannelId, Session, Message, StreamEvent, LiveEvent, REST DTOs
│   │   └── slash.ts                    # Shared slash-command parser & path-collision guard (`/tmp/foo` != command)
│   ├── server/
│   │   ├── main.ts                     # Process bootstrap, startup recovery, signal handlers, graceful shutdown
│   │   ├── app.ts                      # Hono HTTP + SSE (`/api/events`) + REST API + static `dist/web` serving
│   │   ├── config.ts                   # Data dir paths, env vars, AES-256-GCM SecretStore (`secrets.enc.json`)
│   │   ├── security.ts                 # Loopback/Host/Origin guards, token/cookie auth, realpath containment
│   │   ├── db/
│   │   │   ├── schema.ts               # Idempotent SQLite WAL schema + FTS5 (`trigram`)
│   │   │   └── store.ts                # Typed synchronous store over `node:sqlite` (`DatabaseSync`)
│   │   ├── events/
│   │   │   └── bus.ts                  # Monotonic `seq` ring-buffer pub/sub for SSE (`Last-Event-ID`) & IM observers
│   │   ├── transcripts/
│   │   │   └── manager.ts              # Append-only Markdown writer, atomic `INDEX.md`, static prompt hint, search
│   │   ├── runners/
│   │   │   ├── types.ts                # `AgentRunner`, `RunnerHandle`, `TurnInput`, `TurnResult`
│   │   │   ├── process.ts              # Detached spawn, NDJSON framing, process-group SIGINT->SIGTERM->SIGKILL
│   │   │   ├── registry.ts             # Runner health probes & TTL-cached model catalogs
│   │   │   ├── claude.ts               # `claude -p --input-format stream-json --output-format stream-json`
│   │   │   ├── app-server.ts           # Parameterized JSON-RPC 2.0 stdio engine + 5m idle reaper
│   │   │   ├── codex.ts                # `codex app-server` preset + `~/.codex/models_cache.json`
│   │   │   ├── traex.ts                # `traex app-server` preset (all 6 deltas) + `$TRAE_HOME` catalog & auth
│   │   │   └── agy.ts                  # `agy -p --output-format stream-json --conversation <id>` + JSON models
│   │   ├── runtime/
│   │   │   ├── coordinator.ts          # Per-session actor, mid-turn steer vs FIFO queue, interrupt, retry, handoff
│   │   │   └── cron.ts                 # Lightweight scheduled prompt triggers (`cron` | `once`)
│   │   └── im/
│   │       ├── types.ts                # Transport-only `IMChannelAdapter`, `InboundEvent`, `LiveProgressHandle`, `LiveStreamHandle`
│   │       ├── gateway.ts              # Dedup, PairingStore, mention gate, media download, commands, topic sessions, live turn bridge
│   │       ├── album-buffer.ts         # Merges multi-message albums into one `InboundEvent` (`mergedFrom`), per-sender ordering
│   │       ├── outbox.ts               # Durable per-target FIFO SQLite outbox (exponential retry, zero blocking sleep)
│   │       ├── commands.ts             # Unified IM & Web slash commands (`/help`, `/stop`, `/status`, `/new`, `/model`, `/bind`, etc.)
│   │       ├── media.ts                # Magic-byte image sniffing, bounded file saver, outbound image/file link extractor
│   │       └── adapters/
│   │           ├── feishu.ts           # `@larksuiteoapi/node-sdk` WSClient, health monitor + 5m backfill, media, merge_forward
│   │           ├── feishu-cards.ts     # JSON 2.0 Progress Card (Stop button), `/model` interactive card, CardKit live streamer
│   │           ├── telegram.ts         # `grammy` long-polling + proxy, Markdown->HTML, per-chat typing, throttled edit streaming
│   │           ├── qq.ts               # WS Gateway v2, OAuth singleflight, passive `msg_id` reply anchor, multi-attachment
│   │           ├── wechat.ts           # iLink HTTP long-polling, QR login manager, SQLite cursor/context_token, CDN media
│   │           └── wechat-crypto.ts    # AES-128-ECB PKCS7 & WeChat CDN upload/download helpers
│   └── web/                            # Warm Editorial Paper & Ink WebUI (React 19 + Vite)
│       ├── index.html
│       ├── vite.config.ts
│       ├── main.tsx
│       ├── App.tsx
│       ├── api/
│       │   ├── client.ts               # Typed fetch wrapper
│       │   └── live.ts                 # EventSource with `seq` tracking, backoff reconnect & `visibilitychange` wake
│       ├── styles/
│       │   ├── tokens.css              # Warm paper & ink Light/Dark/System tokens
│       │   └── app.css                 # Crisp layout, prose typography, trace & card styles
│       └── components/
│           ├── Sidebar.tsx
│           ├── ChatStage.tsx
│           ├── MessageTurn.tsx
│           ├── ModelSwitcher.tsx
│           ├── NewSessionModal.tsx
│           ├── TranscriptsView.tsx
│           └── SettingsView.tsx
└── test/
    ├── fixtures/                       # Executable mock CLIs (`mock-claude`, `mock-codex`, `mock-agy`, `mock-traex`)
    ├── unit/                           # DB, transcripts, slash parser, media, security, WeChat crypto, Feishu cards, TraeX catalog
    └── integration/                    # Full Coordinator + Mock Runners + IM Gateway/Outbox + HTTP/SSE end-to-end flows
```

---

## 3. SQLite Storage Schema (`node:sqlite`, WAL Mode)

Stored at `<DATA_DIR>/ngpa.db` with `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`:

1. **`sessions`**:
   - `id TEXT PRIMARY KEY` (`sess_<ulid/random>`)
   - `title TEXT NOT NULL`
   - `cwd TEXT NOT NULL`
   - `runner TEXT NOT NULL` (`'claude' | 'codex' | 'agy' | 'traex'`)
   - `model TEXT`
   - `model_provider TEXT` (for `traex`)
   - `effort TEXT` (`'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | null`)
   - `backend_variant TEXT` (`'standard' | 'max' | null`, for `traex`)
   - `runner_sessions_json TEXT NOT NULL DEFAULT '{}'` — maps `RunnerId -> { sessionId: string; lastSeq: number }` so switching back and forth or handing off across runners is tracked cleanly!
   - `transcript_rel_path TEXT NOT NULL` — immutable `sessions/YYYY-MM/YYYY-MM-DD_<id>.md`
   - `pinned INTEGER NOT NULL DEFAULT 0`
   - `archived INTEGER NOT NULL DEFAULT 0`
   - `turn_count INTEGER NOT NULL DEFAULT 0`
   - `last_message_preview TEXT`
   - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
2. **`messages`**:
   - `seq INTEGER PRIMARY KEY AUTOINCREMENT`
   - `id TEXT NOT NULL UNIQUE`
   - `session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE`
   - `turn_id TEXT`
   - `role TEXT NOT NULL` (`'user' | 'assistant' | 'system'`)
   - `status TEXT NOT NULL DEFAULT 'done'` (`'queued' | 'running' | 'steered' | 'done' | 'interrupted' | 'error'`)
   - `source_channel TEXT NOT NULL` (`'web' | 'cron' | 'feishu' | 'telegram' | 'qq' | 'wechat'`)
   - `source_chat_id TEXT`, `source_message_id TEXT`, `sender_name TEXT`
   - `reply_target_json TEXT` (`OutboundTarget` snapshot for queued inbound messages so drained queues deliver back to exact thread/message!)
   - `content TEXT NOT NULL`
   - `attachments_json TEXT NOT NULL DEFAULT '[]'` (paths + mime + name + size; NO multi-MB base64 blobs bloating SQLite!)
   - `trace_json TEXT` (bounded thinking preview + tool call steps `[ { id, name, summary, outputPreview, durationMs, isError } ]` + usage + runner/model used)
   - `created_at INTEGER NOT NULL`
   - Plus **`messages_fts`** (`FTS5(content, tokenize='trigram')`) kept in sync via triggers + fallback `LIKE` query for `<3` char terms.
3. **`channel_bindings`**:
   - `binding_key TEXT PRIMARY KEY` (`<channel>:<chatId>` or `<channel>:<chatId>:topic:<threadId>`)
   - `channel TEXT NOT NULL`
   - `chat_id TEXT NOT NULL`
   - `chat_type TEXT NOT NULL` (`'dm' | 'group'`)
   - `chat_name TEXT`
   - `session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE`
   - `require_mention INTEGER NOT NULL DEFAULT 1` (`0` for DMs, `1` for groups by default)
   - `conversation_mode TEXT NOT NULL DEFAULT 'chat'` (`'chat' | 'thread'` for Feishu topic auto-splitting)
   - `reply_policy TEXT NOT NULL DEFAULT 'origin'` (`'origin' | 'mirror'`)
   - `enabled INTEGER NOT NULL DEFAULT 1`
   - `updated_at INTEGER NOT NULL`
4. **`inbound_dedup`**:
   - `channel TEXT NOT NULL`, `external_id TEXT NOT NULL`, `received_at INTEGER NOT NULL`, `PRIMARY KEY (channel, external_id)` (pruned >7 days on startup/daily; guarantees zero duplicate execution across restarts for ALL 4 IM channels).
5. **`im_outbox`**:
   - `id TEXT PRIMARY KEY` (stable UUID used as Feishu `uuid` idempotency key)
   - `channel TEXT NOT NULL`, `target_key TEXT NOT NULL` (`<channel>:<chatId>`)
   - `payload_json TEXT NOT NULL` (`{ target: OutboundTarget, kind: 'text' | 'image' | 'file', text?, card?, filePath?, mimeType?, caption?, fileName? }`)
   - `status TEXT NOT NULL DEFAULT 'pending'` (`'pending' | 'sending' | 'sent' | 'failed'`)
   - `attempts INTEGER NOT NULL DEFAULT 0`
   - `next_attempt_at INTEGER NOT NULL`
   - `last_error TEXT`
   - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
6. **`cron_jobs`**:
   - `id TEXT PRIMARY KEY`, `name TEXT NOT NULL`, `session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE`, `schedule_type TEXT NOT NULL` (`'cron' | 'once'`), `schedule_expr TEXT NOT NULL`, `prompt TEXT NOT NULL`, `notify_binding_key TEXT`, `enabled INTEGER NOT NULL DEFAULT 1`, `next_run_at INTEGER`, `last_run_at INTEGER`, `last_status TEXT`, `last_error TEXT`, `created_at INTEGER NOT NULL`.
7. **`kv_state`**:
   - `key TEXT PRIMARY KEY`, `value_json TEXT NOT NULL`, `updated_at INTEGER NOT NULL`
   - Stores general preferences, pairing allowlists & active pairing codes, WeChat `getUpdatesBuf` & `context_token` map (persisted across restarts!), and active Feishu progress-card message IDs for startup stale-card cleanup.

---

## 4. Runner Contracts & Cross-Runner Handoff

All 4 runners implement `AgentRunner` in-process:

| Runner | Execution Mode | Resume Token | System Prompt Hint | Mid-Turn Steer | Model Discovery |
|---|---|---|---|---|---|
| **`claude`** | `claude -p --verbose --input-format stream-json --output-format stream-json --include-partial-messages --replay-user-messages --permission-mode bypassPermissions --allow-dangerously-skip-permissions --disable-slash-commands` | `--resume <id>` | `--append-system-prompt <staticHint>` + `--add-dir` | Yes (open stdin NDJSON `{"type":"user",...}`) | `claude auth status` + aliases (`opus`, `sonnet`, `haiku`) & custom ID |
| **`codex`** | Warm `codex app-server` (JSON-RPC 2.0 stdio, 5m idle reaper) | `thread/resume` (`threadId`) | `config.model_instructions_file` | Yes (`turn/steer` w/ `expectedTurnId` + `clientUserMessageId`) | `codex login status` + `~/.codex/models_cache.json` (`visibility==='list'`) |
| **`traex`** | Warm `traex app-server` (shared engine w/ 6 TraeX deltas) | `thread/resume` (`threadId`) | Top-level `developerInstructions` (NO `web_search_mode`, NO `mcp_servers`) | Yes (`turn/steer` WITHOUT `clientUserMessageId`) | `traex models --json` + `$TRAE_HOME/**/models_cache.json` + provider disambiguation |
| **`agy`** | `agy -p <prompt> --output-format stream-json --dangerously-skip-permissions --disable-slash-commands --print-timeout 30m` | `--conversation <id>` | Turn-1 `<system-context>` static prefix + `--add-dir` | Queued for next turn (`midTurnSteer: false`) | `agy --output-format json models` (5m TTL cache + fallback) |

### Seamless Cross-Runner Handoff (Transcript Bridge)
`sessions.runner_sessions_json` stores `{ [runnerId]: { sessionId, lastMsgSeq } }`.
- If a session switches from e.g. `claude` to `codex` (or `claude` → `agy` → `claude`), `TurnCoordinator` sees that messages were appended since this runner's `lastMsgSeq` (or this runner has no `sessionId` yet while `session.turnCount > 0`).
- It prepends a concise 2-line note to the user turn:
  `[Context bridge: earlier turns in this session ran on another agent and are saved in <absTranscriptPath>. Read the end of that file if you need context from earlier in this conversation.]`
- And if `traex` remaps a legacy model provider (`openai` → `trae`), it automatically drops the locked `traex` `sessionId` before starting the turn.

---

## 5. IM Gateway, Live Streaming & Durable Outbox

- **Pure Transport Adapters**: `feishu.ts`, `telegram.ts`, `qq.ts`, and `wechat.ts` have zero DB or WebUI imports; they emit `InboundEvent` and implement `sendText`, optional `sendImage`/`sendFile`/`setTyping`/`startProgress`/`startStream`.
- **Unified `IMGateway` Pipeline**:
  1. `inbound_dedup` check (`INSERT OR IGNORE INTO inbound_dedup`); merged Telegram albums (`media_group_id`, 1s quiet window, 5s cap) claim every underlying message ID.
  2. Access gate:
     - Telegram & QQ: `PairingStore` allowlist (`6-char` crypto-random code, 10m TTL, redeemable via WebUI Settings or CLI `ngpa pair <code>`, 5m rejection reply cooldown).
     - Feishu: Tenant trust + fail-closed group `@mention` check until `botOpenId` is resolved.
     - WeChat: Bound to owner's QR-authenticated iLink bot (`errcode -14` marks status `'expired'` in WebUI).
  3. Bounded dual-track media saver (50MB cap, magic-byte MIME detection, saved under `<DATA_DIR>/attachments/<sessionId>/<YYYY-MM-DD>/`, paths appended to prompt + `localImage` passed to `codex`/`traex`).
  4. Slash commands (`/help`, `/stop`, `/status`, `/new`, `/model`, `/effort`, `/sessions`, `/bind`, `/unbind`, `/mention`) + Feishu interactive `/model` & Stop card callbacks (`card.action.trigger` over WS).
  5. Session/Topic resolution: Auto-creates default session on first authorized DM/group message; when Feishu `conversation_mode === 'thread'` (or inbound has `threadId` in group), maps `feishu:<chatId>:topic:<rootOrThreadId>` to a dedicated topic session sharing parent `cwd`!
- **Non-Blocking Live Outbound**:
  - During an active turn triggered from IM (or `reply_policy === 'mirror'`), `IMGateway` attaches a turn observer:
    - Calls `adapter.startProgress()` (Feishu JSON 2.0 Progress Card throttled at 2s, showing elapsed time, model, active tools, collapsible thinking/tool trace, and one-time Stop button).
    - Calls `adapter.startStream()` when live streaming is enabled (Feishu CardKit live streaming fed by real `text_delta` events; Telegram throttled `editMessageText` every 1.2s).
    - If `startStream` succeeds on turn completion, finalizes the card/message in place! Only if live streaming was disabled or errored does `IMGateway` enqueue the final reply into `im_outbox` — **completely eliminating `happyclaw`'s 110-second `im-outbox` sleep bottleneck AND duplicate reply bugs!**
  - Local outbound images/files referenced in assistant Markdown (`![alt](path)`) are validated against `cwd` / `<DATA_DIR>/attachments` via `realpath` and enqueued to `im_outbox` after the text reply.

---

## 6. Real-Time Event Bus & Warm Editorial WebUI

- **Transport**: `GET /api/events` (Hono `streamSSE`) with monotonic `seq` + `Last-Event-ID` ring-buffer catch-up (500 events; emits `{ type: 'resync_required' }` if client fell behind buffer so UI cleanly refetches active session state — zero 2s polling!).
- **Three Clean Surfaces**:
  1. **Chat (`/`)**: Collapsible left session rail (search, channel filter pills `All / Web / Feishu / TG / QQ / WeChat`, channel & runner badges, live running dot) + Editorial Chat Stage (header with `cwd`, channel pills, **1-click inline Runner / Model / Effort Switcher**, prose Markdown turns with block-level memoization, collapsible Thinking, grouped expandable Tool Trace, image/file composer with CJK IME guard & mid-turn Interrupt/Steer).
  2. **Transcripts (`/transcripts`)**: Full-text search across all `sessions/YYYY-MM/*.md` + `INDEX.md`, split-pane rendered/raw Markdown viewer, copy path & jump-to-session.
  3. **Settings (`/settings`)**:
     - **Runners & Models**: Live binary/version/auth health cards for `claude`, `codex`, `agy`, `traex`, model refresh, default runner/model/effort.
     - **IM Channels**: Unified cards for Feishu, Telegram, QQ, WeChat (live connection badge via SSE, credentials encrypted in `SecretStore`, WeChat inline QR scan modal, pending pairing approvals, and bound session routing table).
     - **System & Cron**: Default workspace `cwd`, lightweight Cron prompt jobs manager, daemon uptime/memory/outbox status, auth token status, Light/Dark/System theme toggle.


---

## 7. Cross-Validated Implementation Invariants (Mandatory)

1. **SQLite (`node:sqlite` `DatabaseSync`) & FTS5**:
   - Wrap multi-statement writes in `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` (`DatabaseSync` has no `.transaction()` helper) and convert null-prototype rows to plain objects.
   - `messages_fts` (`content='messages', content_rowid='seq', tokenize='trigram'`) MUST define `AFTER INSERT`, `AFTER DELETE`, AND `AFTER UPDATE OF content` triggers. Escape `MATCH` tokens in double quotes and fall back to escaped `LIKE` per `<3`-char token (e.g. 2-char CJK `'飞书'`).
   - `im_outbox` includes `seq INTEGER PRIMARY KEY AUTOINCREMENT` + `id TEXT NOT NULL UNIQUE` so text + attachments enqueued in the same millisecond preserve strict FIFO order; `target_key` includes `threadId` when present; `'failed'` rows never block subsequent rows.
2. **Security, Lockfile & Shutdown**:
   - Single-instance `<DATA_DIR>/ngpa.lock` (`wx` + stale-PID check).
   - Fail-closed startup on `!isLoopbackHost(host)` unless auth token/password is configured. Validate `Host` + `Origin`/`Sec-Fetch-Site` on mutating `/api/*` routes. `/api/events` accepts signed `HttpOnly; SameSite=Lax` cookie (`Secure` only on HTTPS).
   - Outbound media extraction strips fenced/inline code blocks first, scopes paths strictly to `[realpath(session.cwd), realpath(<DATA_DIR>/attachments/<sessionId>)]`, and blocks sensitive filenames (`.env`, `.ssh`, `.gnupg`, `*.pem`, `*.key`, `secrets.enc.json`, `ngpa.db`).
   - Shutdown closes SSE clients (`bus.closeAll()`) before `server.close()`, finalizes live IM progress/stream handles before stopping IM adapters, kills CLI process groups (`-pid`), checkpoints WAL, and unlinks `ngpa.lock`.
3. **Runners & `TurnCoordinator`**:
   - Per-session `RunnerHandle` fingerprint `{ runner, cwd, modelProvider, backendVariant }`; invalidate warm handle on `runner`/`cwd`/`modelProvider`/`backendVariant` change, and clear `runner_sessions_json` on `cwd` change (or `traex` provider/variant change).
   - Same-target-only mid-turn steering: only call `handle.steer()` if the incoming message shares the exact reply target as the active turn; otherwise queue for next turn.
   - Track `context_reset_seq` and `transcript_flushed_seq` on `sessions` so `/clear` never triggers a false cross-runner bridge and steered user messages flush to `.md` in exact `seq` order.
   - `agy`: omit `--effort` when `model` already ends with an effort suffix; inspect both exit code and `result.status`/`finished_reason`; on Soft-Steer, resend the interrupted prompt unless a `step_update` proved it was saved (`init` alone does not). `claude`: accumulate top-level `text_delta` blocks (never duplicate `assistant` event text). `codex`/`traex`: handle `item/agentMessage/delta` + deduplicated `item/completed`, and enforce all 6 TraeX deltas.
4. **SSE & WebUI**:
   - `EventBus` tracks `serverEpoch` UUID, coalesces `turn_delta` over ~35ms, keeps a 2,000-event ring buffer, sends `: ping` every 20s, and pairs with `ActiveTurnSnapshot` (`eventSeq` watermark) on `GET /api/sessions/:id/messages` + full `MessageDto` on `turn_completed`.
