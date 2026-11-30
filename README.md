# ng-personal-agents (`ngpa`)

> **Always-on 24/7 Personal Agent Daemon** — 集多端 IM 网关（飞书 / Telegram / QQ / 微信）、Paper & Ink 极简 WebUI、原生 CLI 代理引擎（Claude Code / Codex / Antigravity / TraeX）与零破坏性 Markdown Transcript 长期记忆于一体的单机个人 Agent 守护进程。

An always-on, single-owner personal agent daemon powered by **Node.js 24+ built-in SQLite (`node:sqlite`)**, **Hono**, **React 19**, and your locally authenticated native AI CLIs — zero C++ native addons, zero REST polling, and full prompt-cache preservation.

---

## 核心特性 / Highlights

- **四大原生 CLI Runner 统一调度**：直接复用本机已登录的 `claude`、`codex`、`agy`（Antigravity）与 `traex`（TraeX），零二次密钥托管；支持流式文本/思考/工具追踪、真实用量统计、全引擎中途插话（Steering）、可靠中断与零孤儿进程树清理。
- **跨 Runner / 跨会话 `AGENTS.md` 随身记忆与全局规则**：单一权威文件 `<dataDir>/agents/AGENTS.md` 统一承接「随身记忆 + 全局规则」（~200 条分区结构 + `[YYYY-MM-DD|∞/⚑]` 标记），搭配软链安全的项目级 `<cwd>/AGENTS.md` 桥接，自动注入全部 4 个 Runner 的新旧会话；每次会话开始向 Agent 注入完整的自主维护纪律（触发时机、时间绝对化、限定词保真、原地去重、回忆自愈与容量 Compact），无需额外记忆 daemon；支持 WebUI 专属 `/agents` 分栏编辑、Web/IM `/agents` 命令与 Agent 自编辑后经 SSE 实时同步，且未变更时保持 100% Prompt Cache 命中。
- **多端 IM 实时双向网关**：内置 **飞书 / Lark**（长连接 WebSocket + CardKit 2.0 流式卡片 + 进度卡停止按钮 + 交互式 `/model` 卡片 + 话题自动拆会话）、**Telegram**（长轮询 + 代理 + 流式编辑 + HTML 渲染）、**QQ 机器人**（官方 WebSocket 网关 + 5 分钟被动回复窗口）与 **微信 iLink**（WebUI 扫码登录 + AES-128-ECB 媒体解密 + 过期检测）。
- **Paper & Ink 极简四界面 WebUI**：提供 **对话 Chat / 归档 Transcripts / 规则 AGENTS.md / 设置 Settings** 四个核心视图；SSE 实时推送（50ms Delta 合并 + 断线重放 + Epoch 校准，零轮询）、块级记忆化流式 Markdown、对话内一键切换 Runner/Model/Effort、空框 `Esc` 一键中断与单条排队消息取消、中文 IME 友好输入框、附件拖拽/粘贴上传、亮/暗/跟随系统主题。
- **零破坏 Prompt Cache 的 Transcript 长期记忆**：所有 Web 与 IM 对话按单调序号持久化为纯文本 Markdown（`<dataDir>/transcripts/sessions/YYYY-MM/<date>_<sessionId>.md`）并原子维护 `INDEX.md`。通过静态系统提示 + `--add-dir` 授权，让 Agent 按需用原生 `rg`/文件工具跨会话检索记忆，同时支持 **跨 Runner 无缝切换上下文桥接**。
- **24/7 定时任务（Cron & Once）**：支持标准 Cron 表达式与单次定时提醒，内置防休眠风暴保护与可选 IM 渠道结果推送。
- **纵深安全模型**：本机回环零阻力访问；监听非回环地址或开启 `NGPA_REQUIRE_AUTH=1` 时强制 fail-closed 访问令牌认证；AES-256-GCM 加密凭据库；防 DNS Rebinding、CSRF、路径/软链穿越、敏感文件泄露及 SVG XSS。

---

## 系统架构 / Architecture

```text
                    ┌──────────────────────────────────────────────┐
                    │        WebUI (React 19 + Vite 6 SPA)         │
                    │  Chat · Transcripts · Rules(AGENTS) · Settings│
                    └──────────────────────┬───────────────────────┘
                                           │ HTTP REST + GET /api/events (SSE)
┌─────────────────────────────┐            ▼
│      Multi-IM Gateway       │   ┌────────────────────────────────────────────┐
│  Feishu · Telegram · QQ     ├──►│       ngpa Daemon (Hono + Node 24)         │
│  WeChat (iLink QR + CDN)    │◄──┤  TurnCoordinator · EventBus · CronScheduler│
│  Pairing · Slash · Outbox   │   │  AgentsMdManager · Auth · SecretStore      │
└─────────────────────────────┘   └──────────┬───────────────────────┬─────────┘
                                             │                       │
                    ┌────────────────────────▼──────┐     ┌──────────▼────────────────────┐
                    │   SQLite WAL + FTS5 (ngpa.db) │     │      Native CLI Runners       │
                    │  + Markdown Transcripts       │     │  claude  (stream-json / steer)│
                    │    transcripts/INDEX.md       │     │  codex   (warm app-server)    │
                    │    transcripts/sessions/...md │     │  agy     (stream-json / steer)│
                    │  + Global Cross-Agent Rules   │     │  traex   (warm app-server)    │
                    │    agents/AGENTS.md           │     └───────────────────────────────┘
                    └───────────────────────────────┘
```

### 目录结构 / Project Layout

```text
bin/ngpa.mjs                 # CLI 入口（优先运行 dist/server，未构建时自动回退 tsx）
src/
├── shared/
│   ├── protocol.ts          # 前后端共享 DTO 与 LiveEvent 协议契约
│   └── slash.ts             # Web/IM 统一斜杠命令解析器（含 Unix 路径防误判保护）
├── server/
│   ├── main.ts              # createDaemon() 装配、PID 锁、优雅停机、CLI 子命令
│   ├── app.ts               # Hono HTTP API、SSE 流、AGENTS.md CRUD、附件安全服务、静态 SPA 托管
│   ├── config.ts            # 环境变量解析、数据目录初始化、AES-256-GCM SecretStore
│   ├── security.ts          # AuthManager (scrypt + HMAC Cookie)、Host/CSRF、路径 containment
│   ├── lockfile.ts          # 单实例 PID 锁与过期锁清理
│   ├── agents-md/           # AgentsMdManager（全局 AGENTS.md 原子读写、项目级安全桥接、哈希变更感知）
│   ├── db/                  # SQLite WAL Schema、FTS5 Trigram、Sessions/Messages/Outbox/Cron
│   ├── events/bus.ts        # 50ms Delta 合并 + 环形重放缓冲 + Server Epoch 事件总线
│   ├── transcripts/         # Markdown Transcript 增量刷盘、原子 INDEX.md 重建、跨 Runner 桥接
│   ├── runtime/             # TurnCoordinator（并发信号量/插话/排队/中断/自动恢复）与 CronScheduler
│   ├── runners/             # claude / codex / agy / traex 原生适配器与全树进程清理
│   └── im/                  # IMGateway、PairingStore、OutboxWorker、斜杠命令与 4 大渠道适配器
└── web/                     # Editorial Paper & Ink React 19 前端应用（含 /agents 规则编辑器）
test/                        # 单元测试 + 集成测试（core / runners / im / web / integration）
```

---

## 快速开始 / Quickstart

### 环境要求 / Prerequisites

- **Node.js >= 24**（使用内置 `node:sqlite`，无需编译原生插件）
- **pnpm**（推荐 `pnpm@12`）
- 至少安装并登录以下任意一个本机 Agent CLI：`claude`、`codex`、`agy` 或 `traex`

### 安装、检查与启动

```bash
# 1. 安装依赖
pnpm install

# 2. 检查 Node / SQLite 与本机 Runner 就绪状态
./bin/ngpa.mjs doctor

# 3. 生产构建（编译后端 dist/server 与前端 dist/web）
pnpm build

# 4. 启动守护进程（默认监听 http://127.0.0.1:3090）
./bin/ngpa.mjs start
```

开发模式（后端热重载 + 前端 Vite 开发服务器）：

```bash
# 终端 1：启动后端守护进程
pnpm dev

# 终端 2：启动前端 Vite 开发服务器（代理 /api 至 127.0.0.1:3090）
pnpm dev:web
```

---

## CLI 命令与环境变量 / CLI & Configuration

### CLI 子命令

```bash
ngpa [start] [--host 127.0.0.1] [--port 3090] [--data-dir <dir>]
ngpa doctor  [--data-dir <dir>]
ngpa token   [custom-token] [--data-dir <dir>]
ngpa pair    <code> [--host 127.0.0.1] [--port 3090] [--data-dir <dir>]
ngpa cron    <add|list|delete|enable|disable> [options] [--data-dir <dir>]   # alias: ngpa schedule
ngpa voice   <generate|send|status|voices> [options] [--data-dir <dir>]
ngpa silent  [--note "检查了什么"] [--session <id>] [--json]                     # alias: ngpa noop
```

| 命令 | 说明 |
| --- | --- |
| `ngpa start` | 启动 24/7 守护进程（默认命令）；自动执行启动恢复（重置 `sending` Outbox、标记孤儿 `running` 消息为 `interrupted`、消费排队消息） |
| `ngpa doctor` | 检查 Node/SQLite 版本、数据目录、锁文件状态，并探测全部 4 个 Runner 的安装与登录状态 |
| `ngpa token [custom]` | 生成随机高熵访问令牌（或写入自定义 >=8 位令牌）到加密凭据库，同时使所有旧登录 Cookie 立即失效 |
| `ngpa pair <code>` | 通过本地 API 批准一条待确认的 IM 配对码 |
| `ngpa cron ...` | 管理常驻守护进程的持久化定时提醒（支持 `--in 30m`、`--at <ISO>`、`--cron <5-field>`），自动继承当前会话 `$NGPA_SESSION_ID` 与绑定 IM 渠道推送 |

定时巡检无须打扰用户时，Runner 可执行 `ngpa silent --note "没有重要变更"`。本轮不进入聊天记录；下一轮会看到这条简记，直到它被一次正式回复接收。一次性提醒默认不静默，保留即时进度与送达；周期任务默认允许静默，可加 `--no-silent` 强制回复。要让一次性任务也允许静默，可显式加 `--allow-silent`。

### 先生成音频，再决定是否发送

在 WebUI **设置 → 语音**启用合成并配置 Gemini API Key；宿主机需要 FFmpeg 和 FFprobe。会话内执行命令时会自动继承 `NGPA_SESSION_ID` 和 `NGPA_DATA_DIR`；在会话外执行时可用 `--session`、`--data-dir` 指定。

```bash
ngpa voice generate <<'EOF'
这是一段只生成、不发送的口播。满意后再发给用户。
EOF

ngpa voice send "<上一步返回的 filePath>" --caption "语音小结"
```

`generate` 也接受 `--text` 或 `--text-file`。默认草稿 24 小时后清理；需要保留时，用 `--out` 指定工作目录里的新 MP3 文件。

`send` 也接受自行剪辑的 WAV、MP3 等音频。WebUI 始终保留 MP3；默认同时投递到当前 IM 来源及开启镜像的绑定。Telegram、飞书发送原生 Opus 语音，QQ 发送 SILK 语音（长音频分成每段最多 58 秒），微信发送原始 MP3 文件卡片。原生语音遇到临时错误会重试；确定无法发送时才尝试 MP3 文件或口播摘要。QQ 只在还有被动回复额度时发送摘要。`deliveredTo` 中的 IM 渠道表示已入队，可在 **设置 → 系统** 的 Outbox 查看投递状态；用 `--channel webui` 只发 WebUI。

默认 `auto` 模式下，开启「收到 IM 语音时优先用语音回复」后，IM 语音来信会在文字回复之外收到朗读；`/voice always` 则为所有有正文的回复朗读。本轮已主动 `send` 时不再朗读；`/voice off` 关闭自动朗读。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NGPA_HOST` | `127.0.0.1` | 绑定主机；若设为非回环地址（如 `0.0.0.0`），必须先配置令牌否则拒绝启动 |
| `NGPA_PORT` | `3090` | HTTP 与 WebUI 监听端口（设为 `0` 可使用临时随机端口） |
| `NGPA_DATA_DIR` | `~/.ng-personal-agents` | SQLite、加密密钥、Transcript 与附件根目录 |
| `NGPA_DEFAULT_CWD` | `$HOME` | 新建会话默认工作目录 |
| `NGPA_REQUIRE_AUTH` | `false` | 设为 `1`/`true` 可在 `127.0.0.1` 回环下也强制要求令牌登录 |
| `NGPA_AUTH_TOKEN` | _(空)_ | 通过环境变量直接提供访问令牌（优先级高于持久化令牌） |
| `NGPA_TRUST_PROXY` | `false` | 反向代理部署时设为 `1`/`true`，用于识别 `X-Forwarded-Proto` 与客户端 IP |
| `NGPA_PUBLIC_ORIGIN` | _(空)_ | 反向代理公网 Origin 白名单（如 `https://agent.example.com`），用于 Host/CSRF 校验 |
| `CLAUDE_COMMAND` / `CODEX_COMMAND` / `AGY_COMMAND` / `TRAEX_COMMAND` | 各自二进制名 | 覆盖 Runner CLI 可执行文件路径 |
| `AGY_STALL_TIMEOUT_MS` | `180000` | Antigravity CLI 无输出卡死看门狗超时（毫秒） |

---

## 原生 CLI Runner 支持、Steering 与可靠中断 / Native Runners, Steering & Interrupt

| Runner | 传输协议与会话续聊 | 中途插话 (Steer) | 中断机制与孤儿清理 | 思考/工具流 | 用量统计 | 关键特性 |
| --- | --- | :---: | --- | :---: | :---: | --- |
| **`claude`** | `-p --input-format stream-json --output-format stream-json --include-partial-messages --replay-user-messages`；`--resume <sessionId>` | 支持（保持 stdin 打开，按 `isReplay` 精确同步多子轮） | `SIGINT → SIGTERM → SIGKILL` 全进程树清理 + 退出后管道防卡死守卫 | 细粒度思考 + 工具进度 + TodoWrite | 精确 Token + USD | `--append-system-prompt` + `--add-dir`；`opus`/`sonnet`/`haiku` + `low..max` |
| **`codex`** | 每会话独立热进程 `codex app-server`（JSON-RPC 2.0 stdio）；`thread/start` + `thread/resume` | 支持（`turn/steer`，含 `turn/started` 竞态防抖） | 单飞 `turn/interrupt`（等待 `turn/started` 防 `-32600`）+ 自动回收被中断的 `setsid` PTY 工具子进程，保持热进程存活 | 思考摘要 + 粗粒度工具 | 单轮 `.last` 用量 | 5 分钟空闲自动回收；`models_cache.json` 自动发现；`codex-instructions.md` 动态热刷新；无人值守自动拒绝审批弹窗 |
| **`agy`** | `--print=<prompt> --output-format stream-json`（>64KB 自动切 `--input-format stream-json`）；`--conversation <id>` | 支持（**Native Soft-Steer**：单轮内优雅中断当前子进程并无缝续聊同一 `--conversation`） | `SIGINT → SIGTERM → SIGKILL` 全进程树清理 + 中断后保留 `conversation_id` 即刻续聊 | 细粒度思考 + 工具输出 | 精确 Token + Thinking | 自动识别模型名自带 effort 后缀避免冲突；静默重置检测与提示重注入；启动卡死自动重试；`agy --output-format json models` 目录发现 |
| **`traex`** | 每会话独立热进程 `traex app-server`（JSON-RPC 2.0 stdio） | 支持（无 `clientUserMessageId`，含 `turn/started` 竞态防抖） | 同 Codex 单飞 `turn/interrupt` + 孤儿工具清理 + 超时升级强杀 | 思考摘要 + 粗粒度工具 | 单轮 `.last` 用量 | 完整遵循 6 项 TraeX 协议差异（`developerInstructions`、无 `web_search_mode`/`mcp_servers`、`modelProvider`、`standard`/`max` 后端变体）、多源 `$TRAE_HOME` 目录融合与遗留 `openai→trae` 自动修复 |

> **WebUI 中断与排队体验**：运行中可点击顶部状态条/实时回复卡/输入框中的 **停止** 按钮、空框按 **`Esc`** 或发送 **`/stop`** 立即中断当前执行，并默认取消尚未执行的排队消息（`POST /api/sessions/:id/interrupt` 同步等待结算并返回最新 `session`/`activeTurn` 状态，前端自动自愈校准）；按 **`⌘/Ctrl + Enter`** 或点击 **插话引导** 可向全部 4 个 Runner 发送中途插话；按 **`Enter`** 排队等待接力，并可随时通过 **`DELETE /api/sessions/:id/messages/:messageId`** 单独取消任意一条排队消息。
>
> **自动恢复与进程清理**：当任意 Runner 返回可恢复的 `session_resume_failed` 或 `context_overflow` 错误时，`TurnCoordinator` 会自动清理失效的原生会话 ID、重建热句柄并保留所有中途插话重试一次。所有子进程均以独立 POSIX 进程组（`detached: true`）拉起，支持 `SIGINT → SIGTERM → SIGKILL` 级联清理以及脱离进程组的 `setsid()` 孙进程回收，停机与中断零孤儿进程。

---

## 多端 IM 渠道配置 / Multi-IM Setup

所有渠道凭据均可在 WebUI **Settings → Channels** 中配置，自动加密保存至 `<dataDir>/config/secrets.enc.json` 并热重载，无需重启守护进程。

### 1. 飞书 / Lark (`feishu`)
- **接入方式**：使用官方 `@larksuiteoapi/node-sdk` **WebSocket 长连接**，无需公网域名或 Webhook。
- **配置字段**：`appId`、`appSecret`、`apiDomain`（国内默认 `open.feishu.cn`，海外可改为 `open.larksuite.com`）、`streamingCard`（CardKit 2.0 流式卡片）、`progressCard`（实时执行状态与停止按钮）、`replyThreadingMode`（`auto` / `agent`）。
- **特色能力**：群聊支持 `thread` 话题自动拆分子会话（继承父会话 `cwd`/`runner`）；输入 `/model` 发送交互式下拉卡片直接切换 Runner / Model / Effort / Variant（无状态回调，重启不失效）；自动提取 Markdown 中的本地图片并上传发送。

### 2. Telegram (`telegram`)
- **接入方式**：基于 `grammy` 长轮询，支持配置 `proxyUrl`（HTTP/HTTPS 代理）。
- **配置字段**：`botToken`、`proxyUrl`（可选）、`liveStream`（节流消息编辑流式输出）。
- **特色能力**：流式输出自动补全未闭合代码块并转为安全 Telegram HTML；支持图片与文件收发；相册（多图）自动合并为一条消息；默认启用配对白名单。
- **群里直接 @**：群配对后，单发 `@Bot用户名` 会收到「我在」提示；发 `@Bot用户名 你的问题` 会直接交给会话处理。Telegram 开启[群隐私模式](https://core.telegram.org/bots/features#privacy-mode)时，可在该群把 Bot 设为管理员，让它收到普通 @ 消息。

### 3. QQ 机器人 (`qq`)
- **接入方式**：官方 QQ Bot WebSocket 网关，自动鉴权并维护心跳重连。
- **配置字段**：`appId`、`appSecret`。
- **特色能力**：支持私聊 (`c2c`) 与群聊 (`group`) 路由，追踪入站消息时间以适配 5 分钟被动回复窗口；默认启用配对白名单。

### 4. 微信 (`wechat` · iLink)
- **接入方式**：在 WebUI **Settings → Channels → WeChat** 点击扫码登录（或调用 `POST /api/im/channels/wechat/qr`），手机微信确认后自动保存凭据并启动 `getupdates` 长轮询。
- **配置字段**：扫码自动填充 `ilinkBotId`、`botToken`、`baseUrl`、`cdnBaseUrl`。
- **特色能力**：支持 AES-128-ECB CDN 媒体解密、`context_token` 持久化与会话过期状态实时推送（`expired`）；默认启用配对白名单。

### IM 入站安全管线与配对机制

每条 IM 入站消息严格按以下顺序处理：
1. **原子去重**（SQLite `inbound_dedup`）→ 防止平台重投导致重复执行
2. **配对白名单门禁**（Telegram / QQ / WeChat 默认开启，群聊被拉入**绝不**自动放行）→ 陌生会话返回 6 位配对码，在 WebUI 或执行 `ngpa pair <code>` 批准；亦可在 WebUI 生成主人配对码，在 IM 中发送 `/pair <code>` 反向核销
3. **群聊 `@Mention` 门禁**（默认 fail-closed，可用 `/mention off` 按绑定单独关闭）
4. **统一斜杠命令解析** → `/help`、`/stop`、`/status`、`/where`、`/new [title]`、`/clear`、`/model [...]`、`/effort <level|default>`、`/agents [show|add <rule>|clear]`、`/sessions`、`/bind <id|title>`、`/unbind`、`/mention [on|off]`、`/pair <code>`
5. **有界媒体下载**（严格限制单文件字节上限并做魔数嗅探）→ **会话/话题路由** → **提交 `TurnCoordinator`**

当 IM 实时流式推送失败或网络瞬断时，回复会自动降级写入 **持久化 Outbox（`im_outbox`）**，按单目标严格 FIFO 顺序指数退避重试，并可在 WebUI 中查看/手动重试/删除。

---

## 跨 Runner 随身记忆与全局规则 (`AGENTS.md`) / Carry-On Memory & Global Rules

无需部署额外的记忆守护进程、向量库或独立 `MEMORY.md` 文件——`ngpa` 直接通过统一的 **`AGENTS.md`** + 只读 **`transcripts/`** 双层分工，让 `claude`、`codex`、`agy`、`traex` 在所有会话间共享并自主维护随身记忆与长期规则：

1. **单一权威文件 + 分区结构 + 项目级安全桥接**：
   - 全局持久化文件存放于 **`<dataDir>/agents/AGENTS.md`**（首次启动自动初始化 5 大推荐分区：`关于用户与长期规则 (~30)`、`活跃项目与话题 (~50)`、`重要提醒 (~20)`、`近期上下文 (~50)`、`备用 (~50)`；原子写入，写上限 256 KB，单区注入上限 32 KB）。
   - 若当前会话工作目录存在 **`<cwd>/AGENTS.md`**，守护进程在通过软链安全的 `assertPathWithin` 校验后，会自动为 `claude`、`agy`、`traex` 注入项目级规则（`codex` 原生自动读取 `<cwd>/AGENTS.md`，避免重复注入）。
2. **会话启动内置 Agent 自主维护纪律（Self-Maintenance Discipline）**：
   - 每个会话开始时注入给全部 4 个 Runner 的系统提示内置精炼的维护规则，配合 `--add-dir <dataDir>/agents` 权限让 Agent 在合适时机直接落盘更新：
     - **触发时机**：用户要求“记住/顺便记一下/以后都…”，或透露个人技术栈/偏好/项目决策/未来日程提醒，或在查阅 `transcripts/` 后发现 `AGENTS.md` 缺失线索或存在过期/过时条目（回忆自愈）。
     - **格式与分级**：统一采用 `- [YYYY-MM-DD]`（普通）、`- [YYYY-MM-DD|⚑]`（高重要，至少保留 30 天）、`- [YYYY-MM-DD|∞]`（永久），并将“明天/下周三/月底”等相对时间结合当日日期换算为绝对日期。
     - **信息保真与原地更新**：严格保留不确定性（“疑似/初步计划/未最终定”）、否定语义与条件限定词；冲突时以用户最新自述为准原地替换，不留矛盾副本。
     - **容量控制（~200 条上限）**：`<150` 仅合并重复，`150~200` 温和精简旧事件，`>200` 在保护 `[∞]`、`[⚑]`（30 天内）与未到期提醒的前提下将旧上下文降级到“备用”或移除。
3. **四种自然编辑入口（实时双向同步）**：
   - **WebUI「规则」视图（`/agents`）**：Paper & Ink 分栏/编辑/预览 Markdown 编辑器，内置对齐 `[YYYY-MM-DD|∞/⚑]` 规范的分区模板一键插入、文件路径一键复制、`⌘/Ctrl+S` 保存，以及无损 SSE 冲突保护（未修改时实时热同步，有未保存草稿时弹出顶部横幅供选择合并）。
   - **Web / IM 斜杠命令**：在任意 Web 对话或飞书 / Telegram / QQ / 微信聊天中发送 `/agents`（查看）、`/agents add <条目>`（自动补齐 `[YYYY-MM-DD]` 前缀并插入规则区）或 `/agents clear`（重置）。
   - **对话中 Agent 自主维护**：Agent 按系统提示直接编辑 `<dataDir>/agents/AGENTS.md` 后，轮次结束时守护进程自动检测 SHA-256 变更并推送 SSE `agents_md_updated` 实时刷新 WebUI。
   - **REST API**：`GET /api/agents-md` 与 `PUT /api/agents-md`（自动广播 SSE）。
4. **热更新与 Prompt Cache 兼顾**：
   - 每个 Runner 原生会话都会记录最近一次同步时的 `agentsMdHash`：内容未变化时**零额外注入**，100% 保护 Prompt Cache；一旦 `AGENTS.md` 在会话中途发生更新，已打开的旧会话（`claude --resume`、`codex`/`traex` 热进程 `thread/resume`、`agy --conversation`）会在下一轮自动获知最新内容，无需重启或 `/clear`。

---

## Transcript 长期记忆与跨 Runner 接力 / Transcript Memory

`ngpa` 不使用黑盒向量数据库或破坏前缀缓存的动态 RAG 拼接，而是采用透明、可检索、零缓存开销的 **Markdown Transcript 架构**：

1. **只追加纯文本归档**：每轮完成后，用户消息、插话消息、助手回复、附件路径与工具摘要按单调 `seq` 追加至：
   - `<dataDir>/transcripts/sessions/YYYY-MM/<YYYY-MM-DD>_<sessionId>.md`
   - 同时以临时文件原子重命名方式更新 `<dataDir>/transcripts/INDEX.md`（按创建时间正序排列，最新会话在底部，便于 `tail` 快速查阅）。
2. **100% 静态系统提示 + 原生目录权限**：
   - 守护进程向每个 Runner 注入一段**永不随轮次变化的静态说明**，告知其 `INDEX.md` 与 `sessions/` 的磁盘路径及检索方法；并通过 `--add-dir`（`claude`/`agy`）授予跨目录只读访问权限。
   - 因为系统提示完全静态，Prompt Cache 命中率得以完整保留；当用户在新会话询问“之前聊过什么 / 历史口令 / 历史决策”时，Agent 自主调用 `rg`/文件读取工具精准定位原文。
3. **跨 Runner 无缝接力（Cross-Runner Bridge）**：
   - 在同一会话中随时将 Runner 从 `claude` 切换到 `codex` / `agy` / `traex`（WebUI 顶部选择器、`/model` 或 `PATCH /api/sessions/:id`）。
   - 若新 Runner 尚未见过当前会话在 `context_reset_seq`（`/clear` 边界）之后的历史消息，`TurnCoordinator` 会先刷新 Transcript 并自动前置一条极简 `[Context bridge: ...]` 指引，让新 Runner 直接读取本会话 Transcript 末尾继续对话。

---

## 安全模型 / Security Model

- **最小暴露与 Fail-Closed**：默认仅监听 `127.0.0.1:3090`。绑定非回环地址或开启 `NGPA_REQUIRE_AUTH=1` 时，若未设置令牌则直接拒绝启动。
- **单主人强认证**：令牌采用随机盐 `scrypt` 哈希存储；登录后下发绑定 `token.epoch` 的 HMAC-SHA256 `HttpOnly; SameSite=Lax` Cookie（`ngpa token` 轮换令牌会立刻吊销全部旧会话）；登录接口自带滑动窗口限流（每 5 分钟最多 10 次失败）。
- **Web 防护**：校验 `Host` 头防 DNS Rebinding；对所有写操作校验 `Origin` 与 `Sec-Fetch-Site` 防跨站 CSRF。
- **加密凭据存储**：IM AppSecret / BotToken / 认证哈希与 Cookie 签名密钥统一使用 AES-256-GCM 加密落盘于 `<dataDir>/config/secrets.enc.json`（`0600` 权限，位于 `0700` 目录）；API 返回一律脱敏掩码。
- **文件系统隔离与工作区安全**：所有附件与 Transcript 路径均通过软链感知的 `assertPathWithin` 校验，拦截目录穿越与 `.ssh`/`.env`/`*.pem`/`secrets.enc.json`/`ngpa.db` 等敏感文件；非安全图片（如 `.svg`）强制附带 `Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff`；**删除会话绝不会删除用户的工作区 `cwd` 目录**。

---

## 开发与测试 / Development & Testing

```bash
# 类型检查（服务端 + 共享协议 + 前端）
pnpm typecheck

# 完整构建（dist/server + dist/web）
pnpm build

# 运行全量确定性单元与集成测试（无需外部网络或 LLM API 消耗）
pnpm test

# 可选：运行真实本机 CLI（claude / codex / agy）端到端实测
NGPA_LIVE_CLI_TEST=1 pnpm test test/integration/full-stack-e2e.test.ts
```

---

## License

MIT
