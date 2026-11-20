// Pure helpers & starter snippets for the cross-agent carry-on memory & global rules editor (zero DOM imports — Node-testable).

import type { AgentsMdDto } from '../../shared/protocol';

export interface AgentsMdSnippet {
  id: string;
  label: string;
  markdown: string;
}

export const AGENTS_MD_SNIPPETS: readonly AgentsMdSnippet[] = [
  {
    id: 'user-rules',
    label: '+ 关于用户与长期规则 [∞]',
    markdown: [
      '## 关于用户与长期规则 (~30)',
      '',
      '- [YYYY-MM-DD|∞] 默认使用简体中文简短回复，代码标识符、命令与报错原文保留英文。',
      '- [YYYY-MM-DD|∞] 修改代码前先阅读相关文件与现有测试，完成后运行类型检查与单元测试再汇报。',
    ].join('\n'),
  },
  {
    id: 'active-projects',
    label: '+ 活跃项目与话题 [⚑]',
    markdown: [
      '## 活跃项目与话题 (~50)',
      '',
      '- [YYYY-MM-DD|⚑] 项目名：填写仓库路径、主力技术栈与关键架构决策线索。',
    ].join('\n'),
  },
  {
    id: 'reminders',
    label: '+ 重要提醒',
    markdown: [
      '## 重要提醒 (~20)',
      '',
      '- [YYYY-MM-DD] 2026-XX-XX 填写带明确绝对日期的待办或日程提醒（保留是否已最终确认等限定词）。',
    ].join('\n'),
  },
  {
    id: 'env-git',
    label: '+ 本机环境与 Git 约定 [∞]',
    markdown: [
      '## 关于用户与长期规则 (~30)',
      '',
      '- [YYYY-MM-DD|∞] 优先使用项目既有的包管理器（如 `pnpm`）与本机 CLI 工具链；删除文件或覆盖分支前先确认。',
      '- [YYYY-MM-DD|∞] Git 提交遵循 Conventional Commits，仅在明确要求时执行 `git push`。',
    ].join('\n'),
  },
  {
    id: 'recent-context',
    label: '+ 近期上下文',
    markdown: [
      '## 近期上下文 (~50)',
      '',
      '- [YYYY-MM-DD] 记录近期重要排障结论、阶段进展或 transcripts 检索线索（保留条件与不确定性限定词）。',
    ].join('\n'),
  },
];

/**
 * Replaces `[YYYY-MM-DD` record-date placeholders in a starter snippet with the local date (`YYYY-MM-DD`).
 */
export function materializeAgentsMdSnippet(markdown: string, now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return markdown.replace(/\[YYYY-MM-DD(?=\]|\|)/g, `[${today}`);
}

/**
 * Append a Markdown snippet cleanly to the end of existing AGENTS.md content without clobbering user text.
 */
export function appendAgentsMdSnippet(currentContent: string, snippetMarkdown: string): string {
  const cleanSnippet = snippetMarkdown.trim();
  if (!cleanSnippet) return currentContent;
  const trimmed = currentContent.trimEnd();
  if (!trimmed) {
    return `${cleanSnippet}\n`;
  }
  return `${trimmed}\n\n${cleanSnippet}\n`;
}

/**
 * Compute UTF-8 byte length of a string in both browser and Node environments.
 */
export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

export interface AgentsMdEditorSyncState {
  initialized: boolean;
  draft: string;
  baseContent: string;
  baseHash: string;
  externalUpdate: AgentsMdDto | null;
}

export type AgentsMdSyncEffect =
  | { kind: 'noop'; state: AgentsMdEditorSyncState }
  | { kind: 'initialized'; state: AgentsMdEditorSyncState }
  | { kind: 'auto_synced'; state: AgentsMdEditorSyncState }
  | { kind: 'conflict'; state: AgentsMdEditorSyncState };

/**
 * Pure non-destructive reconciliation when a fresh `AgentsMdDto` arrives from REST or SSE `agents_md_updated`.
 * - First load: initializes draft & baseline cleanly.
 * - Identical hash/content to baseline OR identical to current draft (e.g. SSE echo of user's own save):
 *   silently aligns baseline without flashing a conflict banner.
 * - Clean editor (`!isDirty`): seamlessly applies external update in real time.
 * - Dirty editor (`isDirty`): preserves user's unsaved draft and exposes `externalUpdate` for inline banner.
 */
export function reconcileAgentsMdUpdate(
  prev: AgentsMdEditorSyncState,
  incoming: AgentsMdDto | null,
): AgentsMdSyncEffect {
  if (!incoming) {
    return { kind: 'noop', state: prev };
  }

  if (!prev.initialized) {
    return {
      kind: 'initialized',
      state: {
        initialized: true,
        draft: incoming.content,
        baseContent: incoming.content,
        baseHash: incoming.hash,
        externalUpdate: null,
      },
    };
  }

  // Already aligned with this exact disk version
  if (incoming.hash === prev.baseHash && incoming.content === prev.baseContent) {
    return {
      kind: 'noop',
      state: prev.externalUpdate ? { ...prev, externalUpdate: null } : prev,
    };
  }

  // Incoming content matches current draft (e.g. SSE echo arriving before PUT response resolves)
  if (incoming.content === prev.draft) {
    return {
      kind: 'noop',
      state: {
        initialized: true,
        draft: incoming.content,
        baseContent: incoming.content,
        baseHash: incoming.hash,
        externalUpdate: null,
      },
    };
  }

  const isDirty = prev.draft !== prev.baseContent;
  if (!isDirty) {
    return {
      kind: 'auto_synced',
      state: {
        initialized: true,
        draft: incoming.content,
        baseContent: incoming.content,
        baseHash: incoming.hash,
        externalUpdate: null,
      },
    };
  }

  // User has unsaved edits — NEVER wipe draft; surface non-destructive conflict banner
  return {
    kind: 'conflict',
    state: {
      ...prev,
      externalUpdate: incoming,
    },
  };
}
