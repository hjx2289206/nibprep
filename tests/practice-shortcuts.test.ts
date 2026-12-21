import { describe, expect, it, vi } from 'vitest';
import { dispatchPracticeShortcut } from '../web/src/composables/usePracticeShortcuts.js';

function makeEvent(overrides: Partial<Parameters<typeof dispatchPracticeShortcut>[0]> = {}) {
  return {
    key: 'a',
    keyCode: 65,
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target: { tagName: 'DIV', isContentEditable: false },
    preventDefault: vi.fn(),
    ...overrides,
  };
}

describe('practice keyboard shortcuts safety (B4)', () => {
  it('blocks shortcuts during IME composition or inside editable inputs', () => {
    const onChoose = vi.fn();
    const opts = { optionKeys: () => ['A', 'B', 'C', 'D'], onChoose };

    expect(dispatchPracticeShortcut(makeEvent({ isComposing: true }), opts)).toBe(false);
    expect(dispatchPracticeShortcut(makeEvent({ keyCode: 229 }), opts)).toBe(false);
    expect(
      dispatchPracticeShortcut(makeEvent({ target: { tagName: 'TEXTAREA', isContentEditable: false } }), opts),
    ).toBe(false);
    expect(
      dispatchPracticeShortcut(makeEvent({ target: { tagName: 'INPUT', isContentEditable: false } }), opts),
    ).toBe(false);
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('distinguishes bare F (option in A-O) from Shift+F (focus toggle)', () => {
    const onChoose = vi.fn();
    const onToggleFocus = vi.fn();
    const opts = {
      optionKeys: () => ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
      onChoose,
      onToggleFocus,
    };

    const bareF = makeEvent({ key: 'f', shiftKey: false });
    expect(dispatchPracticeShortcut(bareF, opts)).toBe(true);
    expect(onChoose).toHaveBeenCalledWith('F');
    expect(onToggleFocus).not.toHaveBeenCalled();

    const shiftF = makeEvent({ key: 'F', shiftKey: true });
    expect(dispatchPracticeShortcut(shiftF, opts)).toBe(true);
    expect(onToggleFocus).toHaveBeenCalledTimes(1);
  });

  it('does not hijack Space on buttons and still allows Esc even from focused inputs', () => {
    const onTogglePlay = vi.fn();
    const onEscape = vi.fn();
    const opts = { onTogglePlay, onEscape };

    const spaceOnBtn = makeEvent({ key: ' ', target: { tagName: 'BUTTON', isContentEditable: false } });
    expect(dispatchPracticeShortcut(spaceOnBtn, opts)).toBe(false);
    expect(onTogglePlay).not.toHaveBeenCalled();

    const spaceOnBody = makeEvent({ key: ' ', target: { tagName: 'DIV', isContentEditable: false } });
    expect(dispatchPracticeShortcut(spaceOnBody, opts)).toBe(true);
    expect(onTogglePlay).toHaveBeenCalledTimes(1);

    const escInInput = makeEvent({ key: 'Escape', target: { tagName: 'INPUT', isContentEditable: false } });
    expect(dispatchPracticeShortcut(escInInput, opts)).toBe(true);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});
