# 日常使用指南

本指南介绍如何在日常工作流中用好 `ng-personal-agents` (`ngpa`) 的 WebUI、统一斜杠命令、多 Runner 切换、跨会话随身记忆（`AGENTS.md`）、纯文本对话归档（Transcript）、24/7 定时任务与语音收发。

- 如需安装部署、环境变量、IM 渠道配置与安全机制说明，请参阅 [配置、IM 接入与部署指南](./configuration.md)。

---

## 1. Paper & Ink 四界面 WebUI

启动守护进程后访问 `http://127.0.0.1:3090`，顶部与侧边栏提供四个核心视图：

- **对话（`/`）**：左侧为可折叠会话列表（支持置顶、搜索、按 `全部 / Web / 飞书 / TG / QQ / 微信` 筛选及归档开关）；右侧为 Paper & Ink 阅读排版对话流，支持块级记忆化流式 Markdown、可折叠思考过程与工具调用轨迹、顶部内联一键切换 Runner / Model / Effort 与工作目录（`cwd`）、图片/文件拖拽与粘贴上传。
- **归档（`/transcripts`）**：全文检索所有本地 Markdown 对话归档（`sessions/YYYY-MM/*.md`），支持「渲染 / 原文」切换、一键复制磁盘路径与直达原会话。
- **规则（`/agents`）**：左右分栏 Markdown 编辑器（支持「分栏 / 编辑 / 预览」切换），内置分区模板一键插入、`⌘/Ctrl+S` 保存与 SSE 无损冲突保护（Agent 在后台更新文件时自动热同步，有未保存草稿时弹出顶部横幅供选择合并）。
- **设置（`/settings`）**：分为「Runners & 模型」「IM 渠道与路由」「系统与定时任务」「语音合成」四个标签页，集中管理 CLI 健康检查、IM 接入与配对、Cron、Outbox、守护进程诊断与 Gemini TTS。

### 高频快捷键与运行中控制

| 操作 | 快捷方式 / 交互 | 说明 |
| --- | --- | --- |
| 快速切换会话 | `⌘K` / `Ctrl+K` | 弹出全局会话检索面板，按标题、目录或最近消息跳转 |
| 发送 / 排队消息 | `Enter`（`Shift+Enter` 换行） | 空闲时立即发送；运行中发送则自动排队等待本轮结束接力 |
| 中途插话引导（Steer） | `⌘/Ctrl + Enter` 或点击「插话引导」 | 向正在执行的 Agent（全部 4 个 Runner 均支持）实时补充指令 |
| 一键中断执行 | 空框按 `Esc`、点击「停止」或发送 `/stop` | 立即终止当前执行，并默认取消尚未执行的排队消息 |
| 取消单条排队消息 | 点击排队消息旁的「取消」按钮 | 精准取消某一条排队消息，不影响当前执行轮次 |
| 切换明暗主题 | 侧边栏右上角图标或设置页 | 支持暖纸亮色 / 炭墨暗色 / 跟随系统 |

> 输入框原生做好中文 IME 组合输入防误触保护，确认候选词按 `Enter` 不会意外提交消息。

---

## 2. 统一斜杠命令

在 WebUI 输入框与飞书 / Telegram / QQ / 微信聊天窗口中，可使用同一套斜杠命令控制会话（内置 Unix 路径防误判保护，输入 `/tmp/foo` 或 `/workspace/...` 不会被误识别为命令）：

| 命令 | 说明 |
| --- | --- |
| `/help`（`/h`） | 查看可用斜杠命令列表 |
| `/stop` | 立即中断当前正在运行的轮次 |
| `/status` | 查看当前会话状态、Runner、模型、工作目录与轮次数 |
| `/where` | （IM）查看当前聊天绑定的会话、`cwd`、话题模式与 `@` 策略 |
| `/new [标题]` | 新建并切换到一个独立会话（继承当前工作目录与引擎配置） |
| `/clear` | 清空底层 CLI 上下文重新开始（保留历史 Markdown Transcript，不删除目录文件） |
| `/model [参数]` | 查看或切换引擎 / 模型 / 推理强度 / Variant（飞书会弹出交互式配置卡片） |
| `/effort <level\|default>` | 切换推理强度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra` / `default`） |
| `/agents [show\|add <条目>\|clear]` | 查看、追加（自动补齐 `[YYYY-MM-DD]`）或重置全局随身记忆 `AGENTS.md` |
| `/voice [status\|off\|auto\|always\|voice <音色>\|preset <ID>]` | 查看或设置当前会话的自动朗读模式、音色与预设 |
| `/sessions`（`/list`、`/ls`） | （IM）列出活跃会话及编号 |
| `/bind <id或标题>` | （IM）将当前聊天绑定到指定已有会话 |
| `/unbind` | （IM）解除当前聊天绑定，下一条消息将开启新会话 |
| `/mention [on\|off]` | （IM 群聊）开关群内必须 `@` 机器人触发的限制 |
| `/pair <配对码>` | （IM）使用在 WebUI 生成的主人配对码核销当前聊天授权 |

### `/model` 常用写法示例

```text
/model                          # 查看当前配置（飞书下发送交互式下拉卡片）
/model list                     # 列出所有 Runner 及模型概览
/model list claude              # 列出指定 Runner 的全部模型
/model codex gpt-5.3-codex      # 切换 Runner 与模型
/model claude-sonnet-4-6        # 按模型名自动匹配对应 Runner
/model effort:high              # 单独调整推理强度
/model reset                    # 恢复 Runner 默认模型与参数
```

---

## 3. 原生 CLI Runner 能力、插话与自动恢复

`ngpa` 直接复用你本机已登录的 4 个原生 CLI，零二次密钥托管，完整保留本机安装的 Skills、MCP、Git 与 SSH 配置：

| Runner | 传输协议与会话续聊 | 中途插话 (Steer) | 中断机制与进程清理 | 思考 / 工具流 | 用量统计 | 关键特性 |
| --- | --- | :---: | --- | :---: | :---: | --- |
| **`claude`** | `-p --input-format stream-json --output-format stream-json --include-partial-messages --replay-user-messages`；`--resume <sessionId>` | 支持（保持 stdin 打开，按 `isReplay` 同步多子轮） | `SIGINT → SIGTERM → SIGKILL` 全进程树清理 + 管道防卡死守卫 | 细粒度思考 + 工具进度 + TodoWrite | 精确 Token + USD | `--append-system-prompt` + `--add-dir`；支持 `opus`/`sonnet`/`haiku` 与 `low..max` |
| **`codex`** | 每会话独立热进程 `codex app-server`（JSON-RPC 2.0 stdio）；`thread/start` + `thread/resume` | 支持（`turn/steer`，含 `turn/started` 竞态防抖） | 单飞 `turn/interrupt` + 自动回收脱离进程组的 `setsid` 工具子进程，保持热进程存活 | 思考摘要 + 粗粒度工具 | 单轮 `.last` 用量 | 5 分钟空闲自动回收；`models_cache.json` 自动发现；`codex-instructions.md` 动态热刷新；无人值守自动拒绝审批弹窗 |
| **`agy`** | `--print=<prompt> --output-format stream-json`（>64KB 自动切 `--input-format stream-json`）；`--conversation <id>` | 支持（**Native Soft-Steer**：单轮内优雅中断当前子进程并无缝续聊同一 `--conversation`） | `SIGINT → SIGTERM → SIGKILL` 全进程树清理 + 中断后保留 `conversation_id` 即刻续聊 | 细粒度思考 + 工具输出 | 精确 Token + Thinking | 自动识别模型自带 effort 后缀；静默重置检测与提示重注入；启动卡死自动重试；`agy --output-format json models` 目录发现 |
| **`traex`** | 每会话独立热进程 `traex app-server`（JSON-RPC 2.0 stdio） | 支持（无 `clientUserMessageId`，含 `turn/started` 竞态防抖） | 同 Codex 单飞 `turn/interrupt` + 孤儿工具清理 + 超时升级强杀 | 思考摘要 + 粗粒度工具 | 单轮 `.last` 用量 | 适配 6 项 TraeX 协议差异（`developerInstructions`、`modelProvider`、`standard`/`max` 后端变体）、多源 `$TRAE_HOME` 目录融合与遗留 `openai→trae` 自动修复 |

- **自动恢复**：当任意 Runner 返回可恢复的 `session_resume_failed` 或 `context_overflow` 错误时，`TurnCoordinator` 会自动清理失效的原生会话 ID、重建热句柄并保留所有中途插话重试一次。
- **零孤儿进程**：所有 CLI 子进程均以独立 POSIX 进程组（`detached: true`）拉起，停机与中断执行 `SIGINT → SIGTERM → SIGKILL` 级联清理及 `setsid()` 孙进程回收。

---

## 4. 随身记忆与全局规则 (`AGENTS.md`)

无需额外搭建向量库或独立记忆守护进程，`ngpa` 通过单一纯文本文件 **`<dataDir>/agents/AGENTS.md`** + 只读 **`transcripts/`** 双层分工，让 4 个 Runner 在所有会话间共享并自主维护记忆：

1. **推荐 5 分区与时间/权重标记**：
   - 首次启动自动初始化 `关于用户与长期规则 (~30)`、`活跃项目与话题 (~50)`、`重要提醒 (~20)`、`近期上下文 (~50)`、`备用 (~50)`（原子写入，写上限 256 KB，单区注入上限 32 KB）。
   - 统一采用 `- [YYYY-MM-DD]`（普通）、`- [YYYY-MM-DD|⚑]`（高重要，至少保留 30 天）、`- [YYYY-MM-DD|∞]`（永久）格式，相对时间自动换算为绝对日期。
2. **项目级规则桥接**：
   - 若当前会话工作目录存在 `<cwd>/AGENTS.md`，守护进程经软链安全校验后会自动注入给 `claude`、`agy`、`traex`（`codex` 原生读取，避免重复）。
3. **Agent 自主维护纪律**：
   - 每个会话启动时注入精炼的维护规范并授予 `--add-dir <dataDir>/agents` 权限：当你在对话中说「记住 / 顺便记一下 / 以后都…」、透露长期偏好或项目决策、安排未来提醒，或 Agent 检索历史 `transcripts/` 发现缺失线索时，会直接落盘更新 `AGENTS.md`，遵循限定词保真、原地去重与 ~200 条温和 Compact 原则。
4. **四种双向同步入口**：
   - WebUI「规则」视图（`/agents`）分栏编辑
   - Web / IM 发送 `/agents`、`/agents add <条目>`、`/agents clear`
   - 对话中由 Agent 自主编辑（轮次结束自动检测 SHA-256 变更并经 SSE 推送刷新 WebUI）
   - REST API：`GET /api/agents-md` 与 `PUT /api/agents-md`
5. **100% 保护 Prompt Cache**：
   - 每个 Runner 原生会话记录上次同步的 `agentsMdHash`：内容未变更时**零额外注入**；一旦中途有更新，已打开的旧会话在下一轮自动获知最新内容，无需重启或 `/clear`。

---

## 5. Markdown Transcript 长期记忆与跨 Runner 接力

`ngpa` 将所有 Web 与 IM 的对话沉淀为透明、人类可读的纯文本归档，不依赖黑盒向量检索：

1. **只追加纯文本归档**：
   - 每轮结束后，用户消息、插话、助手回复、附件路径与工具摘要按单调 `seq` 追加到：
     `<dataDir>/transcripts/sessions/YYYY-MM/<YYYY-MM-DD>_<sessionId>.md`
   - 同时以原子重命名更新目录索引 `<dataDir>/transcripts/INDEX.md`（按创建时间正序排列，最新会话在底部，便于 `tail` 查阅）。
2. **零缓存开销的按需检索**：
   - 守护进程向每个 Runner 注入一段**永不随轮次变化的静态提示**（保持 Prompt Cache 命中率）并开放只读目录权限。当你询问「之前聊过什么 / 上次怎么决定的」时，Agent 会直接用 `rg` / 文件读取工具定位原文。
3. **跨 Runner 无缝接力（Cross-Runner Bridge）**：
   - 在同一会话中随时将 Runner 从 `claude` 切换到 `codex`、`agy` 或 `traex`（通过 WebUI 顶部选择器或 `/model`）。
   - 若新 Runner 尚未见过当前会话在 `/clear` 边界之后的最新记录，`TurnCoordinator` 会先刷盘 Transcript，并前置一条极简 `[Context bridge: ...]` 指引，让新 Runner 读取本会话归档末尾直接续聊。

---

## 6. 24/7 定时任务（Cron & Once）

内置持久化调度器，支持标准 5 段 Cron 表达式、相对延时与绝对单次提醒，内置防休眠风暴保护，并可将执行结果自动推送到绑定的飞书 / Telegram / QQ / 微信会话。

- **WebUI 管理**：进入 **设置 → 系统与定时任务**（`/settings/system`），可视化创建、启停、立即触发或删除任务。
- **CLI 管理**（别名 `ngpa schedule`，在 Agent 会话内执行时自动继承 `$NGPA_SESSION_ID`、`$NGPA_DATA_DIR` 与 `$NGPA_NOTIFY_BINDING_KEY`）：

```bash
# 相对时间单次提醒
./bin/ngpa.mjs cron add --in 30m --name "下班提醒" --prompt "提醒我整理今天的改动并提交分支"

# 绝对时间单次提醒（ISO 8601）
./bin/ngpa.mjs cron add --at "2026-12-01T09:30:00+08:00" --name "发布检查" --prompt "检查仓库 CI 与更新日志"

# 周期性 Cron 任务（每天上午 9:00，无变化也要回复）
./bin/ngpa.mjs cron add --cron "0 9 * * *" --no-silent --name "每日简报" --prompt "总结昨日提交记录并列出今日待办"

# 查看、启停或删除任务
./bin/ngpa.mjs cron list --all
./bin/ngpa.mjs cron disable <jobId>
./bin/ngpa.mjs cron enable <jobId>
./bin/ngpa.mjs cron delete <jobId>
```

> 若从外部终端调用 `cron add`，请通过 `--session <sessionId>` 指定目标会话，并可选用 `--notify <bindingKey>`（如 `telegram:<chatId>`）或 `--no-notify` 控制是否推送到 IM。

### 静默巡检：只有值得通知时才回复

周期任务默认允许静默；需要每次都回复时，在创建任务时加 `--no-silent`。一次性提醒默认不静默，保留即时进度和送达；如需一次性巡检也能静默，加 `--allow-silent`。

在允许静默的唤醒轮次中，Runner 没有值得报告的结果时可执行 `ngpa silent --note "检查了 CI，没有新失败"`（别名 `ngpa noop`）。成功后，本轮不会进入聊天、Transcript 或 IM；ngpa 隔离轮次并回滚 Runner 的会话上下文，已执行的外部操作不随之撤销。简记保存在本地 SQLite 的 `cron_runs` 审计记录中，后续轮次仍可看到，直到被一轮正式回复接收。

---

## 7. 朗读与语音收发

先在 WebUI **设置 → 语音合成**完成 [Gemini TTS 配置](./configuration.md#7-配置-gemini-tts)。要听一条已有的助手回复，点该消息的「朗读」；音频会附在原消息上，不会发送到 IM。

收到的 IM 语音也会作为附件保留：浏览器支持的格式可在聊天里播放，SILK 和 AMR 可下载。

要自动朗读，在会话顶部选择模式，或在 Web / IM 中发送斜杠命令：

- `/voice auto`：按需朗读。开启「收到 IM 语音时优先用语音回复」后，收到 IM 语音时会在文字之外附上朗读。
- `/voice always`：自动朗读有正文的回复；如果本轮已用 `ngpa voice send` 主动发送语音，就不会重复朗读。
- `/voice off`：关闭本会话的自动朗读，不影响手动朗读。

### 先生成音频，再决定是否发送

会话内执行 `ngpa voice` 会继承 `NGPA_SESSION_ID` 与 `NGPA_DATA_DIR`；从会话外执行时，可用 `--session` 与 `--data-dir` 指定。未将 `ngpa` 加入 PATH 时，用 `./bin/ngpa.mjs` 代替。

```bash
ngpa voice generate --text "这是一段只生成、不发送的语音小结。"
ngpa voice send "<上一步返回的 filePath>" --caption "语音小结"
```

`generate` 也接受 stdin 或 `--text-file`。默认草稿保留 24 小时；要长期保留，用 `--out` 写到工作目录里的新 MP3 文件。`send` 也接受自行剪辑的 WAV、MP3 等音频。

语音保存在 WebUI（MP3），默认同时投递到当前 IM 来源及开启镜像的绑定。飞书和 Telegram 发送原生 Opus 语音；QQ 发送 SILK v3（每段最多 58 秒）；微信发送原始 MP3 文件卡片。临时发送失败会重试，确认无法发送原生语音时尝试该渠道支持的文件或文字摘要；QQ 仅在仍有被动回复额度时发送摘要。

只发 WebUI 时，给 `send` 加 `--channel webui`。返回的 `deliveredTo` 中列出的 IM 渠道表示已入队，不代表对端已收到；可到 **设置 → 系统与定时任务** 查看 Outbox。
