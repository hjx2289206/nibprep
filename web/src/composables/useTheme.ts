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
const isDark = ref(false);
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
  const storedDark = readStoredFlag(UI_DARK_KEY) || readStoredFlag(PAPER_DARK_KEY);
  uiDark.value = storedDark;
  paperDark.value = storedDark;
  isDark.value = storedDark;
  applyThemeAttributes();
}

export function setDark(value: boolean): void {
  initTheme();
  if (isDark.value === value && uiDark.value === value && paperDark.value === value) return;
  isDark.value = value;
  uiDark.value = value;
  paperDark.value = value;
  writeStoredFlag(UI_DARK_KEY, value);
  writeStoredFlag(PAPER_DARK_KEY, value);
  applyThemeAttributes();
}

export function setUiDark(value: boolean): void {
  setDark(value);
}

export function setPaperDark(value: boolean): void {
  setDark(value);
}

export function toggleDark(): void {
  initTheme();
  setDark(!isDark.value);
}

export function toggleUiDark(): void {
  toggleDark();
}

export function togglePaperDark(): void {
  toggleDark();
}

export function useTheme() {
  initTheme();
  return {
    isDark: readonly(isDark),
    uiDark: readonly(uiDark),
    paperDark: readonly(paperDark),
    setDark,
    setUiDark,
    setPaperDark,
    toggleDark,
    toggleUiDark,
    togglePaperDark,
  };
}
