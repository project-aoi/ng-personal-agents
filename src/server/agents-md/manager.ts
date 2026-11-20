import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentsMdDto, RunnerId } from '../../shared/protocol.js';
import { assertPathWithin } from '../security.js';

export const MAX_AGENTS_MD_WRITE_BYTES = 256 * 1024; // 256 KB
export const MAX_AGENTS_MD_INJECT_BYTES = 32 * 1024; // 32 KB per section

export const EMPTY_AGENTS_MD_HEADER = '# 随身记忆与全局规则 (AGENTS.md)\n\n';

export const DEFAULT_AGENTS_MD_TEMPLATE = [
  '# 随身记忆与全局规则 (AGENTS.md)',
  '',
  '<!-- 跨所有会话与所有 Runner（Claude / Codex / AGY / TraeX）共享的随身记忆与全局规则；完整对话原话存于只读 transcripts/。 -->',
  '',
  '## 关于用户与长期规则 (~30)',
  '<!-- 用户身份、技术栈、沟通风格、开发规范、本机环境约定（长期稳定条目常标 [YYYY-MM-DD|∞]） -->',
  '<!-- 示例：- [2026-11-20|∞] 默认用简短中文沟通；主力技术栈 TypeScript / Rust -->',
  '- 默认使用与用户一致的语言清晰简短回复，修改代码前先阅读相关文件并运行测试验证。',
  '',
  '## 活跃项目与话题 (~50)',
  '<!-- 正在推进的项目、关键架构/技术决策、仓库路径或 transcripts 检索线索 -->',
  '<!-- 示例：- [2026-11-20|⚑] 项目 A：位于 ~/dev/project-a，采用单文件 AGENTS.md 承接跨会话记忆与规则 -->',
  '',
  '## 重要提醒 (~20)',
  '<!-- 带明确绝对日期的待办/日程提醒（必须换算绝对日期，保留限定词，过期后清理） -->',
  '',
  '## 近期上下文 (~50)',
  '<!-- 近期关键进展、排障结论、阶段性背景 -->',
  '',
  '## 备用 (~50)',
  '<!-- 超过容量上限时压缩降级的低频条目 -->',
  '',
].join('\n');

export function formatLocalDate(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Formats a `/agents add <rule>` entry into `- [YYYY-MM-DD] <rule>`, preserving an
 * existing `[YYYY-MM-DD` (including `[YYYY-MM-DD|⚑]` / `[YYYY-MM-DD|∞]`) prefix if supplied.
 */
export function formatAgentsMdRuleEntry(rawRule: string, now: Date = new Date()): string {
  const stripped = rawRule.trim().replace(/^-\s+/, '').trim();
  if (!stripped) return '';
  if (/^\[\d{4}-\d{2}-\d{2}/.test(stripped)) {
    return `- ${stripped}`;
  }
  return `- [${formatLocalDate(now)}] ${stripped}`;
}

/**
 * Appends a formatted rule entry into `AGENTS.md`.
 * When the standard `## 关于用户与长期规则` section exists, inserts cleanly at the end of
 * that section so new rules do not fall under `## 备用`; otherwise appends to EOF.
 */
export function appendAgentsMdRule(
  currentContent: string,
  rawRule: string,
  now: Date = new Date(),
): string {
  const bullet = formatAgentsMdRuleEntry(rawRule, now);
  if (!bullet) return currentContent;
  const trimmed = currentContent.trimEnd();
  if (!trimmed) {
    return `${EMPTY_AGENTS_MD_HEADER}${bullet}\n`;
  }

  const lines = trimmed.split(/\r?\n/);
  const sectionIdx = lines.findIndex((line) =>
    /^##\s+关于用户与长期规则(?:\s|$|\()/.test(line.trim()),
  );
  if (sectionIdx >= 0) {
    let nextHeadingIdx = lines.length;
    for (let i = sectionIdx + 1; i < lines.length; i++) {
      if (/^##\s+/.test(lines[i]!.trim())) {
        nextHeadingIdx = i;
        break;
      }
    }
    let insertAfter = sectionIdx;
    for (let i = nextHeadingIdx - 1; i > sectionIdx; i--) {
      if (lines[i]!.trim() !== '') {
        insertAfter = i;
        break;
      }
    }
    lines.splice(insertAfter + 1, 0, bullet);
    return `${lines.join('\n')}\n`;
  }

  return `${trimmed}\n${bullet}\n`;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf-8').digest('hex');
}

function truncateUtf8Bytes(
  content: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const totalBytes = Buffer.byteLength(content, 'utf-8');
  if (totalBytes <= maxBytes) {
    return { text: content, truncated: false };
  }

  // Binary search on UTF-16 code unit length to avoid cutting mid-character/surrogate.
  let lo = 0;
  let hi = content.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(content.slice(0, mid), 'utf-8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = lo;
  // Avoid splitting a UTF-16 surrogate pair.
  if (cut > 0) {
    const lastCode = content.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return {
    text: `${content.slice(0, cut).trimEnd()}\n\n[...truncated ${totalBytes - maxBytes} bytes...]`,
    truncated: true,
  };
}

export interface AgentsMdPromptSection {
  text: string;
  effectiveHash: string;
  globalHash: string;
  projectPath?: string;
}

/**
 * Manages the owner's persistent cross-agent/cross-session `<dataDir>/agents/AGENTS.md`
 * and bridges project-local `<cwd>/AGENTS.md` for runners that do not load it natively.
 */
export class AgentsMdManager {
  private lastHash: string | null = null;

  constructor(public readonly agentsMdPath: string) {}

  ensureFile(): void {
    fs.mkdirSync(path.dirname(this.agentsMdPath), { recursive: true });
    if (!fs.existsSync(this.agentsMdPath)) {
      this.writeAtomic(DEFAULT_AGENTS_MD_TEMPLATE);
    }
  }

  private writeAtomic(content: string): void {
    fs.mkdirSync(path.dirname(this.agentsMdPath), { recursive: true });
    const tmpPath = `${this.agentsMdPath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, this.agentsMdPath);
  }

  read(): AgentsMdDto {
    this.ensureFile();
    const content = fs.readFileSync(this.agentsMdPath, 'utf-8');
    let updatedAt = Date.now();
    try {
      updatedAt = Math.floor(fs.statSync(this.agentsMdPath).mtimeMs);
    } catch {
      // fallback to now
    }
    const sizeBytes = Buffer.byteLength(content, 'utf-8');
    const hash = sha256Hex(content);
    this.lastHash = hash;
    return {
      path: this.agentsMdPath,
      content,
      hash,
      sizeBytes,
      updatedAt,
    };
  }

  getCachedHash(): string | null {
    return this.lastHash;
  }

  write(content: string): AgentsMdDto {
    if (typeof content !== 'string') {
      throw new Error('AGENTS.md content must be a string');
    }
    if (content.includes('\0')) {
      throw new Error('AGENTS.md content must not contain NUL bytes');
    }
    const sizeBytes = Buffer.byteLength(content, 'utf-8');
    if (sizeBytes > MAX_AGENTS_MD_WRITE_BYTES) {
      throw new Error(
        `AGENTS.md exceeds maximum size of ${MAX_AGENTS_MD_WRITE_BYTES} bytes (${sizeBytes} bytes)`,
      );
    }
    this.writeAtomic(content);
    return this.read();
  }

  /**
   * Safely reads `<cwd>/AGENTS.md` if it is a regular file strictly contained within `cwd`
   * (realpath verified) and distinct from the global `<dataDir>/agents/AGENTS.md`.
   */
  readProjectLocal(cwd: string): { path: string; content: string; hash: string } | null {
    if (!cwd || !cwd.trim()) return null;
    const candidate = path.join(cwd, 'AGENTS.md');
    let resolved: string;
    try {
      if (!fs.existsSync(candidate)) return null;
      resolved = assertPathWithin(cwd, candidate);
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }

    // Avoid duplicating global AGENTS.md if cwd happens to be `<dataDir>/agents`.
    try {
      this.ensureFile();
      const globalReal = fs.realpathSync(this.agentsMdPath);
      if (resolved === globalReal) return null;
    } catch {
      if (path.resolve(resolved) === path.resolve(this.agentsMdPath)) return null;
    }

    try {
      const raw = fs.readFileSync(resolved, 'utf-8');
      const bounded = truncateUtf8Bytes(raw, MAX_AGENTS_MD_INJECT_BYTES).text;
      return {
        path: resolved,
        content: bounded,
        hash: sha256Hex(bounded),
      };
    } catch {
      return null;
    }
  }

  /**
   * Builds the persistent cross-agent carry-on memory & global rules block injected into
   * `TurnInput.systemPrompt` across all 4 runners, plus the `<cwd>/AGENTS.md` bridge for
   * `claude`, `agy`, and `traex` (Codex natively auto-reads `<cwd>/AGENTS.md`).
   */
  buildSystemPromptSection(opts: {
    runner: RunnerId;
    cwd: string;
    now?: Date;
  }): AgentsMdPromptSection {
    const globalDoc = this.read();
    const globalBounded = truncateUtf8Bytes(globalDoc.content.trim(), MAX_AGENTS_MD_INJECT_BYTES);
    const today = formatLocalDate(opts.now);

    // Codex natively reads `<cwd>/AGENTS.md`; bridge project rules for claude, agy, and traex.
    const projectLocal =
      opts.runner !== 'codex' ? this.readProjectLocal(opts.cwd) : null;

    const lines: string[] = [
      '## 随身记忆与全局规则 (AGENTS.md)',
      `全局持久化文件：\`${globalDoc.path}\` ｜ 当前本地日期：\`${today}\``,
      '',
      '### 1. 定位与分工',
      `- \`${globalDoc.path}\` 是跨所有会话、跨所有 Runner（Claude / Codex / AGY / TraeX）共享且每次会话自动加载的「随身记忆与全局规则」。`,
      '- 始终遵循下方当前内容中的长期规则、用户偏好与背景结论。',
      '- 此文件只存高信噪比的结论、规则与索引线索（约 200 条上限），不堆放长篇原始对话；完整历史原话保存在只读 `transcripts/` 中，需要细节时用 `rg` / `grep` 查阅 transcript。',
      '',
      '### 2. 何时主动维护（你已拥有该文件的直接读写权限，无需先征求确认）',
      `- 普通闲聊或一次性琐碎问答无需修改；遇到以下信号时，必须在本轮回复前直接编辑更新 \`${globalDoc.path}\`（切勿只口头答应“记住了”而不落盘），并在回复中简短确认已更新的要点：`,
      '  - **显式指令**：用户要求“记住 / 顺便记一下 / 别忘了 / 以后都… / 写进规则或记忆”；',
      '  - **持久信息与结论**：用户透露或纠正了个人身份、主力技术栈、长期偏好、沟通风格、本机环境路径/工具约定、重要项目决策或关键排障结论；',
      '  - **日程与提醒**：用户提到了未来日程、截止日期或需要留意的提醒事项；',
      '  - **回忆自愈（检索强化）**：当你通过检索 `transcripts/` 查到了重要历史结论而 `AGENTS.md` 缺失对应线索，或发现 `AGENTS.md` 中存在已过期提醒、过时结论或误导词时，顺手微调修正 `AGENTS.md`，让后续会话直接命中。',
      '',
      '### 3. 条目格式与标记规范',
      '- 每条记录以绝对日期前缀 `- [YYYY-MM-DD]` 开头，支持重要性标记：',
      '  - `- [YYYY-MM-DD]`：普通条目（记录/发生日期）',
      '  - `- [YYYY-MM-DD|⚑]`：高重要性（近期重点决策/关键事项，至少保留 30 天）',
      '  - `- [YYYY-MM-DD|∞]`：永久条目（用户身份、核心偏好/技术栈、长期工程规范，除非用户明确推翻或过时否则永久保留）',
      `- **时间绝对化**：所有相对时间（如“明天”“下周三”“月底”）写入时必须结合当前日期 \`${today}\` 换算为绝对日期（同时保留记录日期前缀与事件绝对日期）。`,
      '',
      '### 4. 信息保真与冲突处理',
      `- **严禁丢失限定词**：压缩或提炼时必须保留不确定性（“疑似”“初步计划”“未最终定”）、否定语义（“不支持”“已废弃”）与条件限定（“仅限 Linux”“用户实测”）。例如：\`❌ 用户迁移到了 PostgreSQL\` → \`✅ - [${today}] 用户正评估从 MySQL 迁移到 PostgreSQL（未最终决定）\`。`,
      '- **自述优先与原地更新**：用户最新自述/纠正优先级最高；与旧条目冲突时直接原地修改替换旧条目，不留矛盾副本；外部材料结论需注明来源。',
      '',
      '### 5. 容量控制与日常整理（Compact 而不盲目丢弃）',
      '- 推荐按分区组织：`## 关于用户与长期规则 (~30)` / `## 活跃项目与话题 (~50)` / `## 重要提醒 (~20)` / `## 近期上下文 (~50)` / `## 备用 (~50)`（如用户自定义了其他章节标题，尊重并保留用户结构）。',
      '- 编辑前先读取最新文件，同话题优先原地合并更新而非机械追加；顺手移除已过期的“重要提醒”。',
      '- 总条目 `< 150` 时仅合并重复；`150~200` 时温和精简旧事件；`> 200` 时在严格保护 `[∞]`、`[⚑]`（30 天内）与未到期提醒的前提下，将旧的“近期上下文”精简降级到“备用”或移除（事实/规范保留久于一次性事件）。',
      '',
      '### 当前全局 AGENTS.md 内容',
      globalBounded.text || '(empty)',
    ];

    if (projectLocal && projectLocal.content.trim()) {
      lines.push(
        '',
        `### 项目级规则 (Project-Local AGENTS.md: \`${projectLocal.path}\`)`,
        projectLocal.content.trim(),
      );
    }

    const effectiveHash = sha256Hex(
      JSON.stringify({
        globalHash: globalDoc.hash,
        projectHash: projectLocal?.hash ?? null,
      }),
    );

    return {
      text: lines.join('\n'),
      effectiveHash,
      globalHash: globalDoc.hash,
      projectPath: projectLocal?.path,
    };
  }

  /**
   * Concise mid-session update notice prepended to the user prompt ONLY when an already-resumed
   * runner session has an older `agentsMdHash` than the current effective hash.
   */
  buildMidSessionUpdateNotice(opts: { runner: RunnerId; cwd: string }): string {
    const globalDoc = this.read();
    const globalBounded = truncateUtf8Bytes(globalDoc.content.trim(), MAX_AGENTS_MD_INJECT_BYTES);
    const projectLocal =
      opts.runner !== 'codex' ? this.readProjectLocal(opts.cwd) : null;

    const parts: string[] = [
      `[System notice: Persistent AGENTS.md rules & carry-on memory (${globalDoc.path}) were updated — apply the latest content below:`,
      '',
      globalBounded.text || '(empty)',
    ];

    if (projectLocal && projectLocal.content.trim()) {
      parts.push(
        '',
        `Project-local AGENTS.md (${projectLocal.path}):`,
        projectLocal.content.trim(),
      );
    }

    parts.push(']');
    return parts.join('\n');
  }
}
