# ng-personal-agents (`ngpa`)

> **Always-on 24/7 Personal Agent Daemon** — 集多端 IM 网关（飞书 / Telegram / QQ / 微信）、Paper & Ink 极简 WebUI、原生 CLI 代理引擎（Claude Code / Codex / Antigravity / TraeX）与零破坏性 Markdown Transcript 长期记忆于一体的单机个人 Agent 守护进程。

An always-on, single-owner personal agent daemon powered by **Node.js 24+ built-in SQLite (`node:sqlite`)**, **Hono**, **React 19**, and your locally authenticated native AI CLIs — zero C++ native addons, zero REST polling, and full prompt-cache preservation.

---

## 核心特性 / Highlights

- **四大原生 CLI Runner 统一调度**：直接复用本机已登录的 `claude`、`codex`、`agy`（Antigravity）与 `traex`（TraeX），零二次密钥托管；支持流式文本/思考/工具追踪、真实用量统计、会话级中断与热进程管理。
- **多端 IM 实时双向网关**：内置 **飞书 / Lark**（长连接 WebSocket + CardKit 2.0 流式卡片 + 进度卡停止按钮 + 交互式 `/model` 卡片 + 话题自动拆会话）、**Telegram**（长轮询 + 代理 + 流式编辑 + HTML 渲染）、**QQ 机器人**（官方 WebSocket 网关 + 5 分钟被动回复窗口）与 **微信 iLink**（WebUI 扫码登录 + AES-128-ECB 媒体解密 + 过期检测）。
- **Paper & Ink 极简三界面 WebUI**：仅有 **Chat / Transcripts / Settings** 三个核心视图；SSE 实时推送（50ms Delta 合并 + 断线重放 + Epoch 校准，零轮询）、块级记忆化流式 Markdown、对话内一键切换 Runner/Model/Effort、中文 IME 友好输入框、附件拖拽/粘贴上传、亮/暗/跟随系统主题。
- **零破坏 Prompt Cache 的 Transcript 长期记忆**：所有 Web 与 IM 对话按单调序号持久化为纯文本 Markdown（`<dataDir>/transcripts/sessions/YYYY-MM/<date>_<sessionId>.md`）并原子维护 `INDEX.md`。通过 **100% 静态系统提示 + `--add-dir` 只读授权**，让 Agent 按需用原生 `rg`/文件工具跨会话检索记忆，同时支持 **跨 Runner 无缝切换上下文桥接**。
- **24/7 定时任务（Cron & Once）**：支持标准 Cron 表达式与单次定时提醒，内置防休眠风暴保护与可选 IM 渠道结果推送。
- **纵深安全模型**：本机回环零阻力访问；监听非回环地址或开启 `NGPA_REQUIRE_AUTH=1` 时强制 fail-closed 访问令牌认证；AES-256-GCM 加密凭据库；防 DNS Rebinding、CSRF、路径/软链穿越、敏感文件泄露及 SVG XSS。

---

## 系统架构 / Architecture

```text
                    ┌──────────────────────────────────────────┐
                    │       WebUI (React 19 + Vite 6 SPA)      │
                    │  Chat · Transcripts · Settings  (SSE)    │
                    └────────────────────┬─────────────────────┘
                                         │ HTTP REST + GET /api/events (SSE)
┌─────────────────────────────┐          ▼
│      Multi-IM Gateway       │   ┌────────────────────────────────────────────┐
│  Feishu · Telegram · QQ     ├──►│       ngpa Daemon (Hono + Node 24)         │
│  WeChat (iLink QR + CDN)    │◄──┤  TurnCoordinator · EventBus · CronScheduler│
│  Pairing · Slash · Outbox   │   │  AuthManager · SecretStore (AES-256-GCM)   │
└─────────────────────────────┘   └──────────┬───────────────────────┬─────────┘
                                             │                       │
                    ┌────────────────────────▼──────┐     ┌──────────▼────────────────────┐
                    │   SQLite WAL + FTS5 (ngpa.db) │     │      Native CLI Runners       │
                    │  + Markdown Transcripts       │     │  claude  (stream-json / steer)│
                    │    transcripts/INDEX.md       │     │  codex   (warm app-server)    │
                    │    transcripts/sessions/...md │     │  agy     (stream-json / conv) │
                    └───────────────────────────────┘     │  traex   (warm app-server)    │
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
│   ├── app.ts               # Hono HTTP API、SSE 流、附件安全服务、静态 SPA 托管
│   ├── config.ts            # 环境变量解析、数据目录初始化、AES-256-GCM SecretStore
│   ├── security.ts          # AuthManager (scrypt + HMAC Cookie)、Host/CSRF、路径 containment
│   ├── lockfile.ts          # 单实例 PID 锁与过期锁清理
│   ├── db/                  # SQLite WAL Schema、FTS5 Trigram、Sessions/Messages/Outbox/Cron
│   ├── events/bus.ts        # 50ms Delta 合并 + 环形重放缓冲 + Server Epoch 事件总线
│   ├── transcripts/         # Markdown Transcript 增量刷盘、原子 INDEX.md 重建、跨 Runner 桥接
│   ├── runtime/             # TurnCoordinator（并发信号量/插话/排队/自动恢复）与 CronScheduler
│   ├── runners/             # claude / codex / agy / traex 原生适配器与进程树管理
│   └── im/                  # IMGateway、PairingStore、OutboxWorker、斜杠命令与 4 大渠道适配器
└── web/                     # Editorial Paper & Ink React 19 前端应用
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
```

| 命令 | 说明 |
| --- | --- |
| `ngpa start` | 启动 24/7 守护进程（默认命令）；自动执行启动恢复（重置 `sending` Outbox、标记孤儿 `running` 消息为 `interrupted`、消费排队消息） |
| `ngpa doctor` | 检查 Node/SQLite 版本、数据目录、锁文件状态，并探测全部 4 个 Runner 的安装与登录状态 |
| `ngpa token [custom]` | 生成随机高熵访问令牌（或写入自定义 >=8 位令牌）到加密凭据库，同时使所有旧登录 Cookie 立即失效 |
| `ngpa pair <code>` | 通过本地 API 批准一条待确认的 IM 配对码 |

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

## 原生 CLI Runner 支持 / Native Runners

| Runner | 传输协议与会话续聊 | 中途插话 (Steer) | 思考/工具流 | 用量统计 | 关键特性 |
| --- | --- | :---: | :---: | :---: | --- |
| **`claude`** | `-p --input-format stream-json --output-format stream-json --include-partial-messages`；`--resume <sessionId>` | 支持（保持 stdin 打开） | 细粒度思考 + 工具进度 + TodoWrite | 精确 Token + USD | 静态 `--append-system-prompt` + `--add-dir`；`opus`/`sonnet`/`haiku` + `low..max` |
| **`codex`** | 每会话独立热进程 `codex app-server`（JSON-RPC 2.0 stdio）；`thread/start` + `thread/resume` | 支持（`turn/steer`） | 思考摘要 + 粗粒度工具 | 单轮 `.last` 用量 | 5 分钟空闲自动回收；`models_cache.json` 自动发现；`codex-instructions.md` 静态指令；无人值守自动拒绝审批弹窗 |
| **`agy`** | `--print=<prompt> --output-format stream-json`（>64KB 自动切 `--input-format stream-json`）；`--conversation <id>` | 不支持（自动入队 FIFO） | 细粒度思考 + 工具输出 | 精确 Token + Thinking | 自动识别模型名自带 effort 后缀避免冲突；静默重置检测与提示重注入；启动卡死自动重试；`agy --output-format json models` 目录发现 |
| **`traex`** | 每会话独立热进程 `traex app-server`（JSON-RPC 2.0 stdio） | 支持（无 `clientUserMessageId`） | 思考摘要 + 粗粒度工具 | 单轮 `.last` 用量 | 完整遵循 6 项 TraeX 协议差异（`developerInstructions`、无 `web_search_mode`/`mcp_servers`、`modelProvider`、`standard`/`max` 后端变体）、多源 `$TRAE_HOME` 目录融合与遗留 `openai→trae` 自动修复 |

> **自动恢复与进程清理**：当任意 Runner 返回可恢复的 `session_resume_failed` 或 `context_overflow` 错误时，`TurnCoordinator` 会自动清理失效的原生会话 ID、重建热句柄并保留所有中途插话重试一次。所有子进程均以独立 POSIX 进程组（`detached: true`）拉起，支持 `SIGINT → SIGTERM → SIGKILL` 级联清理，停机零孤儿进程。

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
- **特色能力**：流式输出自动补全未闭合代码块并转为安全 Telegram HTML；支持图片与文件收发；默认启用配对白名单。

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
4. **统一斜杠命令解析** → `/help`、`/stop`、`/status`、`/where`、`/new [title]`、`/clear`、`/model [...]`、`/effort <level|default>`、`/sessions`、`/bind <id|title>`、`/unbind`、`/mention [on|off]`、`/pair <code>`
5. **有界媒体下载**（严格限制单文件字节上限并做魔数嗅探）→ **会话/话题路由** → **提交 `TurnCoordinator`**

当 IM 实时流式推送失败或网络瞬断时，回复会自动降级写入 **持久化 Outbox（`im_outbox`）**，按单目标严格 FIFO 顺序指数退避重试，并可在 WebUI 中查看/手动重试/删除。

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
