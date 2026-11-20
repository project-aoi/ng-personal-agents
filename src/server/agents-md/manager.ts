import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentsMdDto, RunnerId } from '../../shared/protocol.js';
import { assertPathWithin } from '../security.js';

export const MAX_AGENTS_MD_WRITE_BYTES = 256 * 1024; // 256 KB
export const MAX_AGENTS_MD_INJECT_BYTES = 32 * 1024; // 32 KB per section

export const DEFAULT_AGENTS_MD_TEMPLATE = [
  '# Global Agent Rules (AGENTS.md)',
  '',
  '<!-- Persistent cross-agent, cross-session rules shared by Claude, Codex, AGY, and TraeX. -->',
  '',
  '## User Preferences / 用户偏好',
  '- Respond clearly and concisely in the same language as the user.',
  '',
  '## Engineering Conventions / 开发规范',
  '- Inspect existing code before editing and verify changes with tests.',
  '',
  '## Environment Notes / 本机环境说明',
  '- Add persistent machine paths, tool preferences, or workflow conventions here.',
  '',
].join('\n');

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
   * Builds the persistent cross-agent rules block injected into `TurnInput.systemPrompt`
   * across all 4 runners, plus the `<cwd>/AGENTS.md` bridge for `claude`, `agy`, and `traex`
   * (Codex natively auto-reads `<cwd>/AGENTS.md`).
   */
  buildSystemPromptSection(opts: { runner: RunnerId; cwd: string }): AgentsMdPromptSection {
    const globalDoc = this.read();
    const globalBounded = truncateUtf8Bytes(globalDoc.content.trim(), MAX_AGENTS_MD_INJECT_BYTES);

    // Codex natively reads `<cwd>/AGENTS.md`; bridge project rules for claude, agy, and traex.
    const projectLocal =
      opts.runner !== 'codex' ? this.readProjectLocal(opts.cwd) : null;

    const lines: string[] = [
      '## Persistent Cross-Agent Rules (AGENTS.md)',
      `Global persistent rules file: \`${globalDoc.path}\``,
      'This file stores the owner\'s persistent rules, preferences, engineering conventions, and environment notes shared across ALL agents (Claude, Codex, AGY, TraeX) and ALL sessions.',
      '- Always follow the rules below in every conversation.',
      '- Whenever the user asks you to remember a persistent rule, preference, convention, or environment note across sessions or agents (e.g. "记住这个规则", "以后都...", "写进 AGENTS.md", "remember this rule"), update `' +
        globalDoc.path +
        '` directly (keeping it concise, organized, and deduplicated) and briefly confirm what was saved.',
      '',
      '### Global Rules',
      globalBounded.text || '(empty)',
    ];

    if (projectLocal && projectLocal.content.trim()) {
      lines.push(
        '',
        `### Project-Local Rules (\`${projectLocal.path}\`)`,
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
      `[System notice: Persistent AGENTS.md rules (${globalDoc.path}) were updated — apply the latest rules below:`,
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
