import { onBeforeUnmount, onDeactivated, readonly, ref } from 'vue';

const focused = ref(false);

function syncDocumentClass(next: boolean): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('is-practice-focused', next);
}

export function setPracticeFocused(next: boolean): void {
  focused.value = next;
  syncDocumentClass(next);
}

export function togglePracticeFocusMode(): void {
  setPracticeFocused(!focused.value);
}

export function exitPracticeFocusMode(): void {
  if (focused.value) setPracticeFocused(false);
}

/**
 * Shared practice focus mode controller. Automatically exits when the practice
 * route deactivates or unmounts so chrome is never left hidden on other pages.
 */
export function usePracticeFocusMode() {
  onDeactivated(() => {
    exitPracticeFocusMode();
  });
  onBeforeUnmount(() => {
    exitPracticeFocusMode();
  });
  return {
    isFocused: readonly(focused),
    toggleFocus: togglePracticeFocusMode,
    exitFocus: exitPracticeFocusMode,
  };
}
