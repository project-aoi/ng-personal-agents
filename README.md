# ng-personal-agents (`ngpa`)

**把你本机已登录的 AI 编程 CLI，变成 24/7 常驻在线的私人 AI 助理。**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-3c873a?style=flat-square)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-2c5da9?style=flat-square)](./LICENSE)
[![Runners](https://img.shields.io/badge/CLI-Claude%20%C2%B7%20Codex%20%C2%B7%20AGY%20%C2%B7%20TraeX-1f1e1c?style=flat-square)](#核心特性)
[![IM Channels](https://img.shields.io/badge/IM-%E9%A3%9E%E4%B9%A6%20%C2%B7%20Telegram%20%C2%B7%20QQ%20%C2%B7%20%E5%BE%AE%E4%BF%A1-1f8452?style=flat-square)](#界面预览)

[核心特性](#核心特性) · [界面预览](#界面预览) · [3 分钟快速上手](#3-分钟快速上手) · [工作方式](#工作方式) · [文档导航](#文档导航)

---

平时在电脑上用 **Claude Code**、**Codex**、**Antigravity (`agy`)** 或 **TraeX** 写代码和处理日常任务很顺手，但一旦离开桌面就用不了，换个模型上下文就会断开，历史记录也散落在各个终端里。

**`ngpa`** 是一个轻量、单人自托管的本地守护进程（Node.js 24 内置 SQLite，零 C++ 原生编译依赖）：

- **出门在手机上**：通过 **飞书 / Telegram / QQ / 微信** 随时给家里的电脑派活、收结果；
- **回到电脑前**：在浏览器打开 **Paper & Ink 极简 WebUI**，与手机端实时同步同一会话继续深度协作；
- **换工具不丢记忆**：所有对话自动沉淀为**纯文本 Markdown**，并由一份跨引擎共享的 **`AGENTS.md`** 记住你的长期偏好与项目线索。

---

## 界面预览

### Paper & Ink 对话工作台

左侧统一汇集 Web 与四大 IM 会话，右侧呈现流式工具调用轨迹、顶部内联切换引擎/模型，支持在同一会话内从 Claude 无缝接力到 Codex。

![ngpa Paper & Ink 对话工作台](./docs/assets/webui-chat.png)

### 跨引擎随身记忆与全局规则（`AGENTS.md`）

一份纯文本 Markdown 记住你的技术栈、偏好、活跃项目与提醒事项；支持左右分栏实时编辑，并由 Agent 在对话中自主维护、跨 4 个 CLI 自动同步。

![ngpa 随身记忆与全局规则编辑器](./docs/assets/webui-agents-md.png)

### 多端 IM 网关与安全配对

在 WebUI 中一站式接入飞书（长连接 + 流式卡片）、Telegram、QQ 与微信（扫码登录），凭据全部本地 AES-256-GCM 加密，保存即热重载。

![ngpa 多端 IM 渠道配置与配对白名单](./docs/assets/webui-channels.png)

---

## 核心特性

- **直接复用本机 CLI，零中转配置**：原生驱动本机已登录的 `claude`、`codex`、`agy` 与 `traex`，完整保留你原有的 Skills、MCP、Git 与 SSH 环境，无需二次托管 API Key。
- **四端 IM 实时双向同步**：内置 **飞书 / Lark**（WebSocket 长连接 + CardKit 流式卡片 + 进度卡停止按钮 + `/model` 交互卡片）、**Telegram**（长轮询 + 代理 + 流式编辑）、**QQ 机器人**与 **微信 iLink**（WebUI 扫码登录），陌生会话默认需配对码放行。
- **Paper & Ink 极简四界面 WebUI**：提供**对话 / 归档 / 规则 / 设置**四个核心视图，支持亮/暗/跟随系统主题、中文 IME 防误触、拖拽上传附件；执行中可随时**插话引导**（`⌘/Ctrl+Enter`）、**排队接力**或**一键中断**（空框按 `Esc`）。
- **跨引擎随身记忆（`AGENTS.md`）**：无需额外向量库或记忆服务，单一文件统一承载个人偏好、工程规范与日程提醒；未变更时 100% 保留 Prompt Cache，更新后旧会话下一轮自动感知。
- **纯文本 Markdown 归档与无缝换模型**：每轮 Web 与 IM 对话自动追加到本地 `transcripts/` 目录并维护索引，支持全文检索与 `rg` 查阅；会话中途切换 Runner 时自动桥接上下文。
- **Gemini 语音合成与 IM 语音收发**：在 WebUI 朗读助手回复，按会话设置 IM 语音回复，也可用 `ngpa voice` 先生成口播、试听后再发送。
- **24/7 定时任务与本地优先安全**：支持标准 Cron 表达式、相对延时与单次提醒，结果可自动推送至绑定 IM；周期巡检无新情况时可静默结束。默认仅监听 `127.0.0.1:3090`，监听非回环地址时强制令牌认证，删除会话绝不删除工作区目录。

---

## 3 分钟快速上手

### 环境要求

- **Node.js >= 24**（使用内置 `node:sqlite`，无需编译原生模块）
- **pnpm**（推荐 `pnpm@12`）
- 本机已安装并登录至少一个受支持的 CLI：`claude`、`codex`、`agy` 或 `traex`

### 安装与启动

```bash
# 1. 克隆仓库并安装依赖
git clone https://github.com/project-aoi/ng-personal-agents.git
cd ng-personal-agents
pnpm install

# 2. 体检：检查 Node / SQLite 与本机 CLI 就绪状态
./bin/ngpa.mjs doctor

# 3. 编译后端与 WebUI
pnpm build

# 4. 启动 24/7 守护进程（默认监听 http://127.0.0.1:3090）
./bin/ngpa.mjs start
```

启动后在浏览器打开 `http://127.0.0.1:3090` 即可开始使用：

- **接入手机 IM**：进入 **设置 → IM 渠道与路由** 填写飞书 / Telegram / QQ 凭据，或点击 **微信扫码登录**，保存即生效，无需重启守护进程。
- **配置长期偏好**：进入左侧 **规则** 视图（`/agents`）或在任意聊天窗口发送 `/agents add <规则>`。
- **安排定时提醒**：在 **设置 → 系统与定时任务** 中新建，或在终端执行 `./bin/ngpa.mjs cron add --cron "0 9 * * *" --prompt "汇总今日待办"`。

---

## 工作方式

```text
  WebUI (Paper & Ink · SSE)          飞书 · Telegram · QQ · 微信
              │                                  │
              └────────────────┬─────────────────┘
                               ▼
            ngpa 守护进程 (Node 24 · Hono · Cron · Auth)
                     ┌─────────┴─────────┐
                     ▼                   ▼
        本地持久层（单机透明）       本机原生 CLI 引擎
        · SQLite WAL + FTS5         · claude  (stream-json)
        · transcripts/*.md          · codex   (app-server)
        · agents/AGENTS.md          · agy     (stream-json)
        · AES-256-GCM 凭据库        · traex   (app-server)
```

---

## 文档导航

更多配置参数、命令速查与底层设计细节已整理至独立文档：

| 文档 | 内容说明 |
| --- | --- |
| [使用指南](./docs/usage-guide.md) | WebUI 快捷键、Web / IM 斜杠命令、Runner 能力对照、随身记忆与归档、[定时任务与静默巡检](./docs/usage-guide.md#6-247-定时任务cron--once)、[朗读与语音收发](./docs/usage-guide.md#7-朗读与语音收发) |
| [配置、IM 接入与部署指南](./docs/configuration.md) | CLI 子命令、环境变量、四端 IM 接入与配对安全、[Gemini TTS 配置](./docs/configuration.md#7-配置-gemini-tts)、公网反向代理与本地开发 |
| [系统架构设计](./docs/architecture.md) | 守护进程模块架构、SQLite WAL / FTS5 存储 Schema、事件总线与核心实现不变量 |
| [HTTP & SSE API 契约](./docs/api-contract.md) | 全部 REST API 端点、鉴权机制与实时 SSE 事件协议 |

---

## 本地开发与测试

```bash
pnpm dev        # 终端 1：后端热重载守护进程
pnpm dev:web    # 终端 2：前端 Vite 开发服务器（代理 /api 至 127.0.0.1:3090）
pnpm typecheck  # 前后端 TypeScript 类型检查
pnpm test       # 全量单元与集成测试（无需外网或 LLM API 消耗）
```

---

## License

[MIT](./LICENSE)
