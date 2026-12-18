import { readonly, ref } from 'vue';

const UI_DARK_KEY = 'inkprep.theme.uiDark';
const PAPER_DARK_KEY = 'inkprep.theme.paperDark';

function readStoredFlag(key: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeStoredFlag(key: string, value: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Private mode / blocked storage: the toggle still applies for this page.
  }
}

const uiDark = ref(false);
const paperDark = ref(false);
let initialized = false;

function applyThemeAttributes(): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.uiDark = String(uiDark.value);
  root.dataset.paperDark = String(paperDark.value);
}

export function initTheme(): void {
  if (initialized) return;
  initialized = true;
  uiDark.value = readStoredFlag(UI_DARK_KEY);
  paperDark.value = readStoredFlag(PAPER_DARK_KEY);
  applyThemeAttributes();
}

export function setUiDark(value: boolean): void {
  initTheme();
  if (uiDark.value === value) return;
  uiDark.value = value;
  writeStoredFlag(UI_DARK_KEY, value);
  applyThemeAttributes();
}

export function setPaperDark(value: boolean): void {
  initTheme();
  if (paperDark.value === value) return;
  paperDark.value = value;
  writeStoredFlag(PAPER_DARK_KEY, value);
  applyThemeAttributes();
}

export function toggleUiDark(): void {
  initTheme();
  setUiDark(!uiDark.value);
}

export function togglePaperDark(): void {
  initTheme();
  setPaperDark(!paperDark.value);
}

export function useTheme() {
  initTheme();
  return {
    uiDark: readonly(uiDark),
    paperDark: readonly(paperDark),
    setUiDark,
    setPaperDark,
    toggleUiDark,
    togglePaperDark,
  };
}
