// Strict CJK IME guard for chat composer (pure TypeScript — Node-testable).
// Handles macOS Chrome/Safari quirk where `compositionend` fires immediately before `Enter` keydown.

export const IME_POST_COMPOSITION_GUARD_MS = 80;

export interface ImeTracker {
  isComposing: boolean;
  lastCompositionEndAt: number;
}

export function createImeTracker(): ImeTracker {
  return { isComposing: false, lastCompositionEndAt: 0 };
}

export function markCompositionStart(tracker: ImeTracker): void {
  tracker.isComposing = true;
}

export function markCompositionEnd(tracker: ImeTracker, nowMs = Date.now()): void {
  tracker.isComposing = false;
  tracker.lastCompositionEndAt = nowMs;
}

export interface KeyEventLike {
  key: string;
  keyCode?: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
}

export function isImeComposingKey(
  event: KeyEventLike,
  tracker: ImeTracker,
  nowMs = Date.now(),
): boolean {
  if (tracker.isComposing) return true;
  if (event.isComposing) return true;
  if (event.keyCode === 229 || event.key === 'Process') return true;
  if (
    event.key === 'Enter' &&
    tracker.lastCompositionEndAt > 0 &&
    nowMs - tracker.lastCompositionEndAt < IME_POST_COMPOSITION_GUARD_MS
  ) {
    return true;
  }
  return false;
}

export type ComposerKeyAction = 'none' | 'submit' | 'steer';

/**
 * Determine whether a keydown inside the chat composer should submit, steer, or do nothing.
 * - Enter (no Shift/Alt) submits
 * - Cmd/Ctrl+Enter triggers immediate steer when running & supported (otherwise submits)
 * - Shift+Enter inserts a newline ('none')
 */
export function resolveComposerKeyAction(
  event: KeyEventLike,
  tracker: ImeTracker,
  opts: { isRunning: boolean; canSteer: boolean },
  nowMs = Date.now(),
): ComposerKeyAction {
  if (event.key !== 'Enter') return 'none';
  if (isImeComposingKey(event, tracker, nowMs)) return 'none';
  if (event.shiftKey || event.altKey) return 'none';

  if (event.metaKey || event.ctrlKey) {
    return opts.isRunning && opts.canSteer ? 'steer' : 'submit';
  }
  return 'submit';
}

/**
 * Determine whether pressing Escape inside a focused chat composer should immediately
 * interrupt the active turn (only when running, composer is empty, no slash popover is open,
 * no modifiers are held, and CJK IME is not composing).
 */
export function shouldEscapeInterruptComposer(
  event: KeyEventLike,
  tracker: ImeTracker,
  opts: {
    isRunning: boolean;
    hasDraft: boolean;
    hasAttachments: boolean;
    slashMenuOpen: boolean;
  },
  nowMs = Date.now(),
): boolean {
  if (event.key !== 'Escape') return false;
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (!opts.isRunning || opts.hasDraft || opts.hasAttachments || opts.slashMenuOpen) return false;
  if (isImeComposingKey(event, tracker, nowMs)) return false;
  return true;
}
