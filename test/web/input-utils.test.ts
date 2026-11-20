import { describe, expect, it } from 'vitest';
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
});

describe('slash-command autocomplete hints & path collision guard', () => {
  it('returns primary commands on bare `/` and filters by prefix', () => {
    const bare = matchSlashHints('/');
    expect(bare.length).toBeGreaterThanOrEqual(5);
    expect(bare.some((h) => h.name === 'clear')).toBe(true);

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
    expect(matchSlashHints('check /tmp/log')).toEqual([]);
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
