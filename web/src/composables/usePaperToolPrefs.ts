import { ref, watch } from 'vue';
import type { InkInputMode } from './usePaperInkInput';

export type PaperMode = 'browse' | 'write';
export type PaperDrawingTool = 'pen' | 'red_pen' | 'highlighter' | 'eraser';
export type PaperWidthPreset = 'thin' | 'medium' | 'thick';

interface StoredPaperToolPrefs {
  mode: PaperMode;
  tool: PaperDrawingTool;
  penWidthPreset: PaperWidthPreset;
  highlighterWidthPreset: PaperWidthPreset;
  inputMode: InkInputMode;
}

const STORAGE_KEY = 'inkprep_paper_tool_prefs_v1';

const VALID_MODES = new Set<PaperMode>(['browse', 'write']);
const VALID_TOOLS = new Set<PaperDrawingTool>(['pen', 'red_pen', 'highlighter', 'eraser']);
const VALID_WIDTHS = new Set<PaperWidthPreset>(['thin', 'medium', 'thick']);
const VALID_INPUT_MODES = new Set<InkInputMode>(['auto', 'pen_only', 'touch_and_mouse']);

function loadPrefs(): StoredPaperToolPrefs {
  const defaults: StoredPaperToolPrefs = {
    mode: 'write',
    tool: 'pen',
    penWidthPreset: 'medium',
    highlighterWidthPreset: 'medium',
    inputMode: 'auto',
  };
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<StoredPaperToolPrefs>;
    return {
      mode: parsed.mode && VALID_MODES.has(parsed.mode) ? parsed.mode : defaults.mode,
      tool: parsed.tool && VALID_TOOLS.has(parsed.tool) ? parsed.tool : defaults.tool,
      penWidthPreset:
        parsed.penWidthPreset && VALID_WIDTHS.has(parsed.penWidthPreset)
          ? parsed.penWidthPreset
          : defaults.penWidthPreset,
      highlighterWidthPreset:
        parsed.highlighterWidthPreset && VALID_WIDTHS.has(parsed.highlighterWidthPreset)
          ? parsed.highlighterWidthPreset
          : defaults.highlighterWidthPreset,
      inputMode:
        parsed.inputMode && VALID_INPUT_MODES.has(parsed.inputMode)
          ? parsed.inputMode
          : defaults.inputMode,
    };
  } catch {
    return defaults;
  }
}

function savePrefs(prefs: StoredPaperToolPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Private browsing or quota limits should never break drawing.
  }
}

const initial = loadPrefs();
const mode = ref<PaperMode>(initial.mode);
const tool = ref<PaperDrawingTool>(initial.tool);
const penWidthPreset = ref<PaperWidthPreset>(initial.penWidthPreset);
const highlighterWidthPreset = ref<PaperWidthPreset>(initial.highlighterWidthPreset);
const inputMode = ref<InkInputMode>(initial.inputMode);

watch([mode, tool, penWidthPreset, highlighterWidthPreset, inputMode], () => {
  savePrefs({
    mode: mode.value,
    tool: tool.value,
    penWidthPreset: penWidthPreset.value,
    highlighterWidthPreset: highlighterWidthPreset.value,
    inputMode: inputMode.value,
  });
});

export function usePaperToolPrefs() {
  return {
    mode,
    tool,
    penWidthPreset,
    highlighterWidthPreset,
    inputMode,
  };
}
