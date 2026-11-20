import { describe, expect, it } from 'vitest';
import {
  AGENTS_MD_SNIPPETS,
  appendAgentsMdSnippet,
  materializeAgentsMdSnippet,
  reconcileAgentsMdUpdate,
  type AgentsMdEditorSyncState,
} from '../../src/web/utils/agents-md';
import {
  formatBytes,
  formatDurationMs,
  formatRelativeTime,
  formatTokenCount,
  formatUptime,
  shortenPath,
} from '../../src/web/utils/format';
import {
  createImeTracker,
  IME_POST_COMPOSITION_GUARD_MS,
  isImeComposingKey,
  markCompositionEnd,
  markCompositionStart,
  resolveComposerKeyAction,
  shouldEscapeInterruptComposer,
} from '../../src/web/utils/ime';
import { isExactSlashCommandInput, matchSlashHints } from '../../src/web/utils/slash-hints';

describe('CJK IME composition guard', () => {
  it('blocks Enter during active composition, keyCode 229, and within 80ms post-compositionend', () => {
    const tracker = createImeTracker();
    markCompositionStart(tracker);
    expect(
      isImeComposingKey({ key: 'Enter', isComposing: false }, tracker, 1000),
    ).toBe(true);

    markCompositionEnd(tracker, 1000);
    // 20ms later (macOS Chrome fires keydown Enter right after compositionend)
    expect(
      resolveComposerKeyAction(
        { key: 'Enter' },
        tracker,
        { isRunning: false, canSteer: false },
        1020,
      ),
    ).toBe('none');

    // keyCode 229 always blocked
    expect(
      isImeComposingKey({ key: 'Enter', keyCode: 229 }, tracker, 2000),
    ).toBe(true);

    // After 80ms guard window, normal Enter submits
    expect(
      resolveComposerKeyAction(
        { key: 'Enter' },
        tracker,
        { isRunning: false, canSteer: false },
        1000 + IME_POST_COMPOSITION_GUARD_MS + 1,
      ),
    ).toBe('submit');
  });

  it('distinguishes Shift+Enter (newline), Enter (submit), and Cmd/Ctrl+Enter (steer when running)', () => {
    const tracker = createImeTracker();
    expect(
      resolveComposerKeyAction(
        { key: 'Enter', shiftKey: true },
        tracker,
        { isRunning: false, canSteer: true },
        5000,
      ),
    ).toBe('none');

    expect(
      resolveComposerKeyAction(
        { key: 'Enter', metaKey: true },
        tracker,
        { isRunning: true, canSteer: true },
        5000,
      ),
    ).toBe('steer');

    expect(
      resolveComposerKeyAction(
        { key: 'Enter', ctrlKey: true },
        tracker,
        { isRunning: true, canSteer: false },
        5000,
      ),
    ).toBe('submit');
  });

  it('allows Escape to interrupt only inside an empty running composer with no slash menu or IME', () => {
    const tracker = createImeTracker();
    expect(
      shouldEscapeInterruptComposer(
        { key: 'Escape' },
        tracker,
        { isRunning: true, hasDraft: false, hasAttachments: false, slashMenuOpen: false },
        5000,
      ),
    ).toBe(true);

    // Must NOT interrupt when draft has text, slash menu is open, attachments exist, or not running
    expect(
      shouldEscapeInterruptComposer(
        { key: 'Escape' },
        tracker,
        { isRunning: true, hasDraft: true, hasAttachments: false, slashMenuOpen: false },
        5000,
      ),
    ).toBe(false);
    expect(
      shouldEscapeInterruptComposer(
        { key: 'Escape' },
        tracker,
        { isRunning: true, hasDraft: false, hasAttachments: false, slashMenuOpen: true },
        5000,
      ),
    ).toBe(false);
    expect(
      shouldEscapeInterruptComposer(
        { key: 'Escape' },
        tracker,
        { isRunning: false, hasDraft: false, hasAttachments: false, slashMenuOpen: false },
        5000,
      ),
    ).toBe(false);

    markCompositionStart(tracker);
    expect(
      shouldEscapeInterruptComposer(
        { key: 'Escape' },
        tracker,
        { isRunning: true, hasDraft: false, hasAttachments: false, slashMenuOpen: false },
        5000,
      ),
    ).toBe(false);
  });
});

describe('slash-command autocomplete hints & path collision guard', () => {
  it('returns primary commands on bare `/` and filters by prefix including /agents', () => {
    const bare = matchSlashHints('/');
    expect(bare.length).toBeGreaterThanOrEqual(6);
    expect(bare.some((h) => h.name === 'clear')).toBe(true);
    expect(bare.some((h) => h.name === 'agents')).toBe(true);

    const agentsMatch = matchSlashHints('/a');
    expect(agentsMatch.map((h) => h.name)).toEqual(['agents']);
    expect(agentsMatch[0]?.usage).toBe('/agents [show|add <规则>|clear]');
    expect(isExactSlashCommandInput('/a', agentsMatch)).toBe(false);
    expect(isExactSlashCommandInput('/agents', agentsMatch)).toBe(true);

    const filtered = matchSlashHints('/mo');
    expect(filtered.map((h) => h.name)).toEqual(['model']);
    expect(isExactSlashCommandInput('/mo', filtered)).toBe(false);
    expect(isExactSlashCommandInput('/model', filtered)).toBe(true);
    expect(isExactSlashCommandInput('/help', bare)).toBe(true);

    // IM-only commands must not be suggested in WebUI composer autocomplete
    expect(matchSlashHints('/bind')).toEqual([]);
    expect(matchSlashHints('/mention')).toEqual([]);
  });

  it('never pops up for Unix file paths or after space/arguments', () => {
    expect(matchSlashHints('/tmp')).toEqual([]);
    expect(matchSlashHints('/home')).toEqual([]);
    expect(matchSlashHints('/tmp/app.log')).toEqual([]);
    expect(matchSlashHints('/home/desktop/dev')).toEqual([]);
    expect(matchSlashHints('/model sonnet')).toEqual([]);
    expect(matchSlashHints('/agents add rule')).toEqual([]);
    expect(matchSlashHints('check /tmp/log')).toEqual([]);
  });
});

describe('AGENTS.md editor snippet insertion & non-destructive live sync', () => {
  it('offers carry-on memory snippets aligned with [YYYY-MM-DD|∞/⚑] sections and appends cleanly without clobbering existing content', () => {
    expect(AGENTS_MD_SNIPPETS.length).toBeGreaterThanOrEqual(4);
    expect(AGENTS_MD_SNIPPETS.some((s) => s.markdown.includes('[YYYY-MM-DD|∞]'))).toBe(true);
    expect(AGENTS_MD_SNIPPETS.some((s) => s.markdown.includes('[YYYY-MM-DD|⚑]'))).toBe(true);
    expect(AGENTS_MD_SNIPPETS.some((s) => s.markdown.includes('## 重要提醒 (~20)'))).toBe(true);

    const fixedDate = new Date(2026, 10, 20, 12, 0, 0);
    const materializedUserRules = materializeAgentsMdSnippet(
      AGENTS_MD_SNIPPETS[0]!.markdown,
      fixedDate,
    );
    expect(materializedUserRules).toContain('## 关于用户与长期规则 (~30)');
    expect(materializedUserRules).toContain('- [2026-11-20|∞]');
    expect(materializedUserRules).not.toContain('[YYYY-MM-DD');

    const first = appendAgentsMdSnippet('', materializedUserRules);
    expect(first).toContain('## 关于用户与长期规则 (~30)');
    expect(first.endsWith('\n')).toBe(true);

    const combined = appendAgentsMdSnippet(
      '# Personal Rules\n- Keep diffs small',
      AGENTS_MD_SNIPPETS[1]!.markdown,
    );
    expect(combined).toContain('# Personal Rules\n- Keep diffs small');
    expect(combined).toContain('\n\n## 活跃项目与话题 (~50)');
  });

  it('auto-syncs when clean, preserves user draft on conflict when dirty, and dedups own save echo', () => {
    let sync: AgentsMdEditorSyncState = {
      initialized: false,
      draft: '',
      baseContent: '',
      baseHash: '',
      externalUpdate: null,
    };

    const docV1 = {
      path: '/home/desktop/.ng-personal-agents/AGENTS.md',
      content: '# v1',
      hash: 'h1',
      sizeBytes: 4,
      updatedAt: 1000,
    };
    const r1 = reconcileAgentsMdUpdate(sync, docV1);
    expect(r1.kind).toBe('initialized');
    sync = r1.state;

    // Clean editor -> SSE external update auto-syncs immediately
    const docV2 = { ...docV1, content: '# v2 from agent', hash: 'h2', sizeBytes: 15, updatedAt: 2000 };
    const r2 = reconcileAgentsMdUpdate(sync, docV2);
    expect(r2.kind).toBe('auto_synced');
    expect(r2.state.draft).toBe('# v2 from agent');
    sync = r2.state;

    // User types local unsaved changes -> dirty editor
    sync = { ...sync, draft: '# v2 + my local typing' };

    // SSE echo matching user's exact draft (e.g. own save arriving via SSE before PUT resolves) -> noop, no conflict
    const docEcho = { ...docV1, content: '# v2 + my local typing', hash: 'h3_self', updatedAt: 2500 };
    const rSelf = reconcileAgentsMdUpdate(sync, docEcho);
    expect(rSelf.kind).toBe('noop');
    expect(rSelf.state.externalUpdate).toBeNull();
    expect(rSelf.state.baseHash).toBe('h3_self');

    // Now user edits again and an Agent updates disk concurrently -> conflict banner without wiping draft!
    sync = { ...rSelf.state, draft: '# unsaved local edit' };
    const docAgent = { ...docV1, content: '# updated by Feishu agent', hash: 'h4_agent', updatedAt: 3000 };
    const rConflict = reconcileAgentsMdUpdate(sync, docAgent);
    expect(rConflict.kind).toBe('conflict');
    expect(rConflict.state.draft).toBe('# unsaved local edit');
    expect(rConflict.state.externalUpdate).toEqual(docAgent);
  });
});

describe('display formatters', () => {
  it('formats durations, bytes, tokens, uptime, relative time, and paths cleanly', () => {
    expect(formatDurationMs(420)).toBe('420ms');
    expect(formatDurationMs(3250)).toBe('3.3s');
    expect(formatDurationMs(125_000)).toBe('2m5s');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatTokenCount(14_500)).toBe('14.5K');
    expect(formatTokenCount(1_250_000)).toBe('1.3M');
    expect(formatUptime(90_060)).toBe('1d 1h');
    expect(formatRelativeTime(10_000, 20_000)).toBe('刚刚');
    expect(formatRelativeTime(0, 5 * 60_000)).toBe('5 分钟前');
    expect(shortenPath('/home/desktop/dev/ng-personal-assistant')).toBe(
      '~/dev/ng-personal-assistant',
    );
    expect(shortenPath('/home/desktop/very/deep/nested/folder/project-alpha')).toBe(
      '~/…/folder/project-alpha',
    );
  });
});
