# 配置、IM 接入与部署指南

本文档汇集 `ng-personal-agents` (`ngpa`) 的 CLI 子命令、环境变量、四大 IM 渠道配置、入站安全配对、公网反向代理部署、本地开发测试与 Gemini TTS 配置。

- 想快速了解日常操作、斜杠命令、随身记忆与定时任务，请参阅 [使用指南](./usage-guide.md)。
- 想了解内部模块设计与持久化 Schema，请参阅 [系统架构设计](./architecture.md) 与 [HTTP & SSE API 契约](./api-contract.md)。

---

## 1. CLI 子命令

通过仓库入口 `./bin/ngpa.mjs`（构建后也可全局链接为 `ngpa`）执行以下子命令：

```bash
ngpa [start] [--host 127.0.0.1] [--port 3090] [--data-dir <dir>]
ngpa doctor  [--data-dir <dir>]
ngpa token   [custom-token] [--data-dir <dir>]
ngpa pair    <code> [--host 127.0.0.1] [--port 3090] [--data-dir <dir>]
ngpa cron    <add|list|delete|enable|disable> [options] [--data-dir <dir>]   # 别名：ngpa schedule
ngpa voice   <generate|send|status|voices> [options] [--data-dir <dir>]
ngpa silent  [--note <text>] [--session <id>] [--json] [--data-dir <dir>]    # 别名：ngpa noop
```

| 命令 | 说明 |
| --- | --- |
| `ngpa start` | 启动 24/7 守护进程（默认命令）；自动执行启动恢复（重置 `sending` Outbox、标记孤儿 `running` 消息为 `interrupted`、消费排队消息） |
| `ngpa doctor` | 检查 Node / SQLite 版本、数据目录、锁文件状态，并探测 `claude`、`codex`、`agy`、`traex` 四个 Runner 的安装与登录状态 |
| `ngpa token [custom]` | 生成随机高熵访问令牌（或写入自定义 ≥ 8 位令牌）到加密凭据库，同时使所有旧登录 Cookie 立即失效 |
| `ngpa pair <code>` | 通过本地 API 批准一条待确认的 IM 配对码 |
| `ngpa cron ...` | 管理守护进程的持久化定时提醒（支持 `--in 30m`、`--at <ISO>`、`--cron <5-field>`），自动继承当前会话 `$NGPA_SESSION_ID` 与绑定 IM 渠道推送 |
| `ngpa voice ...` | 生成音频草稿、发送音频、查看语音设置状态或查询音色；用法见 [朗读与语音收发](./usage-guide.md#7-朗读与语音收发) |
| `ngpa silent` | 在允许静默的 Cron 轮次中结束执行但不回复，可用 `--note` 留下最多 200 字的简记；创建任务时用 `--allow-silent` 或 `--no-silent` 覆盖默认行为 |

---

## 2. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NGPA_HOST` | `127.0.0.1` | 绑定主机；若设为非回环地址（如 `0.0.0.0`），必须先配置令牌否则拒绝启动 |
| `NGPA_PORT` | `3090` | HTTP 与 WebUI 监听端口（设为 `0` 可使用系统分配的临时随机端口） |
| `NGPA_DATA_DIR` | `~/.ng-personal-agents` | SQLite 数据库、加密凭据、Markdown Transcript、随身记忆与附件的根目录 |
| `NGPA_DEFAULT_CWD` | `$HOME` | 新建会话与首次 IM 自动建会话时的默认工作目录 |
| `NGPA_REQUIRE_AUTH` | `false` | 设为 `1` / `true` 可在 `127.0.0.1` 本机回环下也强制要求令牌登录 |
| `NGPA_AUTH_TOKEN` | _(空)_ | 通过环境变量直接提供访问令牌（优先级高于持久化令牌） |
| `NGPA_TRUST_PROXY` | `false` | 反向代理部署时设为 `1` / `true`，用于识别 `X-Forwarded-Proto` 与真实客户端 IP |
| `NGPA_PUBLIC_ORIGIN` | _(空)_ | 反向代理公网 Origin 白名单（如 `https://agent.example.com`），用于 Host / CSRF 校验 |
| `CLAUDE_COMMAND` / `CODEX_COMMAND` / `AGY_COMMAND` / `TRAEX_COMMAND` | 各自二进制名 | 覆盖本机 Runner CLI 可执行文件路径 |
| `AGY_STALL_TIMEOUT_MS` | `180000` | Antigravity CLI (`agy`) 无输出卡死看门狗超时（毫秒） |

---

## 3. 多端 IM 渠道配置

所有 IM 渠道凭据均可直接在 WebUI **设置 → IM 渠道与路由**（`/settings/channels`）中填写并测试连接。保存后自动以 AES-256-GCM 加密写入 `<dataDir>/config/secrets.enc.json` 并热重载，**无需重启守护进程**。

### 3.1 飞书 / Lark (`feishu`)

- **接入方式**：使用官方 `@larksuiteoapi/node-sdk` **WebSocket 长连接**，无需公网域名、HTTPS 证书或 Webhook。
- **配置字段**：
  - `appId`、`appSecret`：飞书开放平台自建应用凭据
  - `apiDomain`：国内版默认 `open.feishu.cn`，海外 Lark 可切换为 `open.larksuite.com`
  - `streamingCard`：开启 CardKit 2.0 实时流式卡片输出
  - `progressCard`：显示实时执行状态、工具轨迹与一键「停止」按钮
  - `replyThreadingMode`：`auto`（自动群聊话题）或 `agent`（按话题拆分子会话）
- **特色能力**：
  - 群聊支持 `thread` 话题自动拆分子会话（继承父会话的 `cwd` 与 `runner`）。
  - 发送 `/model` 弹出交互式下拉卡片直接切换 Runner / Model / Effort / Variant（无状态回调，守护进程重启后历史卡片仍可操作）。
  - 自动提取回复 Markdown 中引用的本地图片并上传发送。

### 3.2 Telegram (`telegram`)

- **接入方式**：基于 `grammy` 长轮询，可选配置 `proxyUrl`（HTTP / HTTPS 代理）。
- **配置字段**：
  - `botToken`：从 `@BotFather` 获取的 Bot Token
  - `proxyUrl`（可选）：例如 `http://127.0.0.1:7890`
  - `liveStream`：通过节流编辑消息实现实时流式输出
- **特色能力**：
  - 流式输出自动补全未闭合代码块并转换为安全 Telegram HTML。
  - 支持图片与文件双向收发；连续发送的多图相册（`media_group_id`）自动合并为一条消息。
  - 默认启用配对白名单。
- **群聊直接 `@` 提示**：群配对后，单发 `@Bot用户名` 会收到「我在」回应；发 `@Bot用户名 你的问题` 会直接交给会话处理。若 Bot 开启了 [群隐私模式](https://core.telegram.org/bots/features#privacy-mode)，可将该 Bot 设为群管理员以正常接收普通 `@` 消息。

### 3.3 QQ 机器人 (`qq`)

- **接入方式**：官方 QQ Bot WebSocket 网关，自动维护 OAuth 鉴权与心跳重连。
- **配置字段**：`appId`、`appSecret`。
- **特色能力**：支持私聊（`c2c`）与群聊（`group`）路由，追踪入站消息时间锚点以适配 5 分钟被动回复窗口；默认启用配对白名单。

### 3.4 微信 (`wechat` · iLink)

- **接入方式**：在 WebUI **设置 → IM 渠道与路由 → 微信** 点击「微信扫码登录」（或调用 `POST /api/im/channels/wechat/qr`），手机微信扫码确认后自动保存凭据并启动 `getupdates` 长轮询。
- **配置字段**：扫码后自动填充 `ilinkBotId`、`botToken`、`baseUrl`、`cdnBaseUrl`（亦可展开高级选项手动填写）。
- **特色能力**：支持 AES-128-ECB CDN 媒体解密、`context_token` 持久化与登录态过期实时推送（`expired`）；默认启用配对白名单。

---

## 4. IM 入站安全管线、配对与持久化 Outbox

每条 IM 入站消息严格按以下 5 步顺序处理：

1. **原子去重**（SQLite `inbound_dedup`）：防止平台重复推送导致重复触发本机 CLI 执行。
2. **配对白名单门禁**：Telegram / QQ / 微信默认开启，被拉入陌生群聊**绝不**自动放行。陌生会话首次发消息会收到 6 位配对码，你可在 WebUI 批准或执行 `ngpa pair <code>`；也可在 WebUI 预先生成主人配对码，在 IM 中发送 `/pair <code>` 反向核销。
3. **群聊 `@Mention` 门禁**：群聊默认 fail-closed 要求 `@` 机器人，可用 `/mention off` 按单个绑定关闭。
4. **统一斜杠命令解析**：优先拦截 `/help`、`/stop`、`/model`、`/agents` 等控制命令（详见 [使用指南](./usage-guide.md#2-统一斜杠命令)）。
5. **有界媒体下载与路由**：按单文件字节上限下载并做魔数嗅探，路由到对应会话或话题后提交给 `TurnCoordinator`。

当 IM 实时流式推送失败或遭遇网络瞬断时，回复会自动降级写入持久化队列 **Outbox（`im_outbox`）**，按单目标严格 FIFO 顺序指数退避重试，并可在 WebUI **设置 → 系统与定时任务** 中查看、手动重试或清理。

---

## 5. 安全模型与远程部署

`ngpa` 直接调度你本机的 CLI 与工作目录，内置多层纵深防护：

- **最小暴露与 Fail-Closed**：默认仅监听 `127.0.0.1:3090`，本机访问零阻力。一旦绑定非回环地址（如 `0.0.0.0`）或开启 `NGPA_REQUIRE_AUTH=1`，若未设置访问令牌会直接拒绝启动。
- **单主人强认证**：访问令牌经随机盐 `scrypt` 哈希后存储；登录成功下发绑定 `token.epoch` 的 HMAC-SHA256 `HttpOnly; SameSite=Lax` Cookie（执行 `ngpa token` 轮换令牌会立刻吊销全部旧会话）；登录接口自带滑动窗口限流（每 5 分钟最多 10 次失败）。
- **Web 防护**：校验 `Host` 头防御 DNS Rebinding；所有写操作校验 `Origin` 与 `Sec-Fetch-Site` 防跨站 CSRF。
- **加密凭据存储**：IM `AppSecret` / `BotToken`、认证哈希与 Cookie 签名密钥统一使用 AES-256-GCM 加密落盘于 `<dataDir>/config/secrets.enc.json`（文件 `0600`，目录 `0700`）；所有 HTTP API 返回均脱敏掩码。
- **文件系统与工作区隔离**：附件与 Transcript 读取均经软链感知的 `assertPathWithin` 校验，拦截目录穿越及 `.ssh` / `.env` / `*.pem` / `secrets.enc.json` / `ngpa.db` 等敏感路径；非安全图片（如 `.svg`）强制附带 `Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff`。**删除或重置会话绝不会删除你的工作区 `cwd` 目录。**

### 反向代理（HTTPS）远程访问示例

如需通过 Nginx / Caddy 等反向代理在公网访问 WebUI：

```bash
# 1. 生成高熵访问令牌（请妥善保存输出）
./bin/ngpa.mjs token

# 2. 启用代理信任与公网 Origin 白名单启动
NGPA_REQUIRE_AUTH=1 \
NGPA_TRUST_PROXY=1 \
NGPA_PUBLIC_ORIGIN=https://agent.example.com \
./bin/ngpa.mjs start --host 127.0.0.1 --port 3090
```

> 反向代理转发 `/api/events`（SSE）时，请关闭代理缓冲（如 Nginx 中设置 `proxy_buffering off;` 并调大 `proxy_read_timeout`），以确保实时流式输出顺畅。

---

## 6. 目录结构与本地开发

### 仓库结构总览

```text
bin/ngpa.mjs                 # CLI 启动入口（优先运行 dist/server，未构建时自动回退 tsx）
src/
├── shared/
│   ├── protocol.ts          # 前后端共享 DTO 与 LiveEvent 协议契约
│   └── slash.ts             # Web / IM 统一斜杠命令解析器（含 Unix 路径防误判保护）
├── server/
│   ├── main.ts              # createDaemon() 装配、PID 锁、优雅停机、CLI 子命令
│   ├── app.ts               # Hono HTTP API、SSE 流、AGENTS.md CRUD、附件安全服务、静态 SPA 托管
│   ├── config.ts            # 环境变量解析、数据目录初始化、AES-256-GCM SecretStore
│   ├── security.ts          # AuthManager (scrypt + HMAC Cookie)、Host/CSRF、路径 containment
│   ├── lockfile.ts          # 单实例 PID 锁与过期锁清理
│   ├── agents-md/           # AgentsMdManager（全局 AGENTS.md 原子读写、项目级桥接、哈希感知）
│   ├── db/                  # SQLite WAL Schema、FTS5 Trigram、Sessions/Messages/Outbox/Cron
│   ├── events/bus.ts        # 50ms Delta 合并 + 环形重放缓冲 + Server Epoch 事件总线
│   ├── transcripts/         # Markdown Transcript 增量刷盘、原子 INDEX.md 重建、跨 Runner 桥接
│   ├── runtime/             # TurnCoordinator（并发控制/插话/排队/中断/自动恢复）与 CronScheduler
│   ├── runners/             # claude / codex / agy / traex 原生适配器与全树进程清理
│   └── im/                  # IMGateway、PairingStore、OutboxWorker、斜杠命令与 4 大渠道适配器
└── web/                     # Paper & Ink 风格 React 19 + Vite 6 前端应用
test/                        # 单元测试与全栈集成测试
```

### 开发与测试命令

```bash
# 开发模式（后端热重载 + 前端 Vite 开发服务器）
pnpm dev        # 终端 1：后端守护进程（127.0.0.1:3090）
pnpm dev:web    # 终端 2：前端 Vite（自动代理 /api 至 127.0.0.1:3090）

# 类型检查（服务端 + 共享协议 + 前端）
pnpm typecheck

# 完整生产构建（dist/server + dist/web）
pnpm build

# 全量确定性单元与集成测试（无需外部网络或 LLM API 消耗）
pnpm test

# 可选：运行真实本机 CLI（claude / codex / agy）端到端实测
NGPA_LIVE_CLI_TEST=1 pnpm test test/integration/full-stack-e2e.test.ts
```

---

## 7. 配置 Gemini TTS

1. 在守护进程所在主机安装 **FFmpeg**（含 MP3 编码器 `libmp3lame`）与 **FFprobe**。如 FFmpeg 不在 PATH，在语音设置的「端点、代理与限额」指定路径。
2. 打开 WebUI **设置 → 语音合成**（`/settings/voice`），填写 Gemini API Key，选一个音色预设，点击「测试合成并试听」。试听使用当前表单，不会保存配置或创建聊天消息。
3. 勾选「启用消息朗读」并保存。需要自动回复 IM 来信时，再调整默认会话模式与「收到 IM 语音时优先用语音回复」选项。

API Key 加密保存在本地凭据库，编辑设置时留空会保留原 Key。日常操作见 [朗读与语音收发](./usage-guide.md#7-朗读与语音收发)。
