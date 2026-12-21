import { onActivated, onBeforeUnmount, onDeactivated, onMounted } from 'vue';

export interface PracticeShortcutOptions {
  /** Return false to temporarily disable all shortcuts (e.g. exam lock, drawer/modal open). */
  enabled?: () => boolean;
  /** Valid single-letter option keys for the current question (e.g. ['A','B','C','D'] or A–O). */
  optionKeys?: () => readonly string[];
  onChoose?: (key: string) => void;
  onPrev?: () => void;
  onNext?: () => void;
  onTogglePlay?: () => void;
  onToggleFocus?: () => void;
  onEscape?: () => void;
}

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [data-shortcuts-ignore]';
const INTERACTIVE_SPACE_SELECTOR = 'button, a, audio, video, summary, [role="button"]';

export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (typeof el.closest === 'function' && el.closest(EDITABLE_SELECTOR)) return true;
  return false;
}

export function isInteractiveSpaceTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; closest?: (selector: string) => unknown };
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'BUTTON' || tag === 'A' || tag === 'AUDIO' || tag === 'VIDEO' || tag === 'SUMMARY') {
    return true;
  }
  if (typeof el.closest === 'function' && el.closest(INTERACTIVE_SPACE_SELECTOR)) return true;
  return false;
}

export interface ShortcutKeyEventLike {
  key: string;
  keyCode: number;
  defaultPrevented: boolean;
  isComposing: boolean;
  repeat: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target: unknown;
  preventDefault: () => void;
}

/**
 * Pure dispatcher exported for deterministic unit testing without DOM globals.
 * Returns true if the event was handled.
 */
export function dispatchPracticeShortcut(
  event: ShortcutKeyEventLike,
  options: PracticeShortcutOptions,
): boolean {
  if (options.enabled && !options.enabled()) return false;
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) {
    return false;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return false;

  if (event.key === 'Escape') {
    if (!options.onEscape) return false;
    event.preventDefault();
    options.onEscape();
    return true;
  }

  if (isEditableTarget(event.target)) return false;

  // Shift + F toggles focus mode (never bare F, since F is a valid A–O option in CET-4 matching/word-bank).
  if (event.shiftKey && event.key.toUpperCase() === 'F') {
    if (!options.onToggleFocus) return false;
    event.preventDefault();
    options.onToggleFocus();
    return true;
  }

  if (event.shiftKey) return false;

  if (event.key === 'ArrowLeft') {
    if (!options.onPrev) return false;
    event.preventDefault();
    options.onPrev();
    return true;
  }

  if (event.key === 'ArrowRight') {
    if (!options.onNext) return false;
    event.preventDefault();
    options.onNext();
    return true;
  }

  if (event.key === ' ' || event.key === 'Spacebar') {
    if (!options.onTogglePlay || isInteractiveSpaceTarget(event.target)) return false;
    event.preventDefault();
    options.onTogglePlay();
    return true;
  }

  if (options.onChoose && options.optionKeys && /^[a-zA-Z]$/.test(event.key)) {
    const upper = event.key.toUpperCase();
    const allowed = options.optionKeys();
    if (allowed.includes(upper)) {
      event.preventDefault();
      options.onChoose(upper);
      return true;
    }
  }

  return false;
}

/**
 * KeepAlive-safe keyboard shortcut registration for CET-4 practice views.
 * Never attaches inside ExamSimulatorView; automatically detaches on deactivation.
 */
export function usePracticeShortcuts(options: PracticeShortcutOptions): void {
  let attached = false;
  const handler = (event: KeyboardEvent) => {
    dispatchPracticeShortcut(event, options);
  };

  const attach = () => {
    if (attached || typeof window === 'undefined') return;
    window.addEventListener('keydown', handler);
    attached = true;
  };

  const detach = () => {
    if (!attached || typeof window === 'undefined') return;
    window.removeEventListener('keydown', handler);
    attached = false;
  };

  onMounted(attach);
  onActivated(attach);
  onDeactivated(detach);
  onBeforeUnmount(detach);
}
