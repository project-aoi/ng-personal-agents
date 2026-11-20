// Pure helpers & starter snippets for the cross-agent AGENTS.md editor (zero DOM imports — Node-testable).

import type { AgentsMdDto } from '../../shared/protocol';

export interface AgentsMdSnippet {
  id: string;
  label: string;
  markdown: string;
}

export const AGENTS_MD_SNIPPETS: readonly AgentsMdSnippet[] = [
  {
    id: 'style',
    label: '+ 回复语言与风格',
    markdown: [
      '## 回复语言与风格',
      '',
      '- 默认使用简体中文交流，代码标识符、命令与报错原文保留英文。',
      '- 先给结论与可执行步骤，避免冗长寒暄；代码改动优先最小化且清晰可读。',
    ].join('\n'),
  },
  {
    id: 'dev',
    label: '+ 常用开发规范',
    markdown: [
      '## 常用开发规范',
      '',
      '- 修改代码前先阅读相关文件与现有测试，保持既有架构风格与类型约束。',
      '- 完成改动后主动运行类型检查与单元测试，确认通过后再汇报结果。',
      '- 不引入不必要的外部依赖，不改动与当前任务无关的代码。',
    ].join('\n'),
  },
  {
    id: 'env',
    label: '+ 本机环境与工具约定',
    markdown: [
      '## 本机环境与工具约定',
      '',
      '- 优先使用项目既有的包管理器（如 `pnpm`）和本机 CLI 工具链。',
      '- 执行删除文件、覆盖分支或修改系统配置等高风险操作前先向我确认。',
    ].join('\n'),
  },
  {
    id: 'git',
    label: '+ Git 提交约定',
    markdown: [
      '## Git 提交约定',
      '',
      '- 提交信息遵循 Conventional Commits（如 `feat:`、`fix:`、`refactor:`、`test:`、`docs:`）。',
      '- 仅在明确要求时执行 `git push`，提交前检查 `git diff` 避免误带密钥或临时文件。',
    ].join('\n'),
  },
];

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
