<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  onUpdated,
  provide,
  ref,
  shallowRef,
  toRaw,
  watch,
  type CSSProperties,
} from 'vue';
import { ChevronDown, ChevronUp, Eraser, Eye, Highlighter, PenTool, Redo2, Trash2, Undo2 } from 'lucide-vue-next';
import {
  PAPER_ANCHOR_BLOCK_ID_MAX_LENGTH,
  PAPER_BLOCK_MAX_COORDINATE,
  PAPER_BLOCK_MIN_COORDINATE,
  PAPER_LINE_MAX_COORDINATE,
  PAPER_LINE_PAD_BOTTOM,
  PAPER_LINE_PAD_LEFT,
  PAPER_LINE_PAD_RIGHT,
  PAPER_LINE_PAD_TOP,
  clampPaperBlockPoints,
  clientPointToBlockUnit,
  clientPointToLineUnit,
  clientPointToWordAnchorUnit,
  computeLineInkFitScale,
  computeWritingLines,
  convertWordAnchorPointsToBlock,
  encodeWordAnchorBlockId,
  encodeWordRangeAnchorBlockId,
  paperAnchorBaseBlockId,
  paperPointToPageCss,
  parseWordAnchorBlockId,
  parseWordRangeAnchorBlockId,
  pickInkBlockAt,
  projectWordRangeRuns,
  roundPaperCoordinate,
  strokeInkSpace,
  syntheticWordAnchorRect,
  wordAnchorPointsInRange,
  writingPageHeight,
  type PaperInkGeometry,
  type PaperInkRect,
  type PaperInkSpace,
  type PaperInkUnit,
  type PaperStroke,
} from '@shared/paperInk';
import {
  PAPER_LOGICAL_HEIGHT,
  PAPER_LOGICAL_WIDTH,
  clampPressure,
  clonePoints,
  newStrokeId,
  normalizeStrokeWidth,
  roundLogical,
  usePaperInkStore,
} from '../composables/usePaperInkStore';
import {
  INK_INPUT_LABELS,
  isInkPointerAllowed,
  usePaperInkInput,
  type InkInputMode,
  type InkPointerKind,
} from '../composables/usePaperInkInput';
import { usePaperInkRenderer } from '../composables/usePaperInkRenderer';
import { PAPER_INPUT_ARBITER_KEY, type PaperTapPoint } from '../composables/usePaperInputArbiter';
import { usePaperGestures } from '../composables/usePaperGestures';
import { useTheme } from '../composables/useTheme';
import { displayInkColor } from '../composables/inkDisplayColor';
import type { PaperLassoSelection } from './paperTypes';

export interface PaperPageProps {
  attemptId: string;
  anchorId: string;
  pageNo?: number;
  readonly?: boolean;
  ink?: PaperStroke[];
  writing?: boolean;
  pageCount?: number;
  /** Fixed line spacing in CSS px for writing/translation sheets (essay 36, translation 38). */
  lineSpacing?: number;
  /** Explicit AI lasso mode: intercepts pointers to select a word/sentence/option instead of drawing ink. */
  lassoActive?: boolean;
}

const props = withDefaults(defineProps<PaperPageProps>(), {
  pageNo: 1,
  readonly: false,
  writing: false,
  lassoActive: false,
});

const emit = defineEmits<{
  (e: 'inkChange', strokes: PaperStroke[]): void;
  (e: 'inkRestored', strokes: PaperStroke[]): void;
  (e: 'lassoSelect', payload: PaperLassoSelection): void;
}>();

const ERASER_THRESHOLD = 24;
const PEN_CLICK_SHIELD_MS = 450;
const PEN_PALM_REJECT_MS = 250;
const TAP_MOVE_LIMIT_PX = 8;
const PEN_CLICK_WHITELIST = '[data-paper-toolbar],[data-paper-chrome],[data-option-trigger]';
const PEN_COLOR = '#1f2937';
const RED_PEN_COLOR = '#b3261e';
const HIGHLIGHTER_COLOR = '#facc15';
const CONTROL_SELECTOR = [
  'input',
  'textarea',
  'select',
  'option',
  'a[href]',
  'area[href]',
  'audio',
  'video',
  'label',
  'summary',
  '[contenteditable="true"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="slider"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[data-paper-interactive]',
  '[data-no-ink]',
].join(',');

type DrawingTool = 'pen' | 'red_pen' | 'highlighter' | 'eraser';
type StrokeTool = 'pen' | 'highlighter' | 'eraser';
type WidthPreset = 'thin' | 'medium' | 'thick';

const WIDTH_PRESETS: Record<'pen' | 'highlighter', Record<WidthPreset, number>> = {
  pen: { thin: 3, medium: 6, thick: 10 },
  highlighter: { thin: 12, medium: 24, thick: 36 },
};

const rootRef = ref<HTMLElement | null>(null);
const surfaceRef = ref<HTMLElement | null>(null);
const sizerRef = ref<HTMLElement | null>(null);
const stageRef = ref<HTMLElement | null>(null);
const contentRef = ref<HTMLElement | null>(null);
const motionLayerRef = ref<HTMLElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);
const motion = ref<'none' | 'forward' | 'backward' | 'article'>('none');

const mode = ref<'browse' | 'write'>('write');
const effectiveMode = computed(() => (props.readonly ? 'browse' : mode.value));
const inputMode = ref<InkInputMode>('auto');
const tool = ref<DrawingTool>('pen');
const collapsed = ref(false);
const drawing = ref(false);
const penWidthPreset = ref<WidthPreset>('medium');
const highlighterWidthPreset = ref<WidthPreset>('medium');
const widthPreset = computed<WidthPreset>({
  get: () => (tool.value === 'highlighter' ? highlighterWidthPreset.value : penWidthPreset.value),
  set: (value) => {
    if (value !== 'thin' && value !== 'medium' && value !== 'thick') return;
    if (tool.value === 'highlighter') highlighterWidthPreset.value = value;
    else penWidthPreset.value = value;
  },
});
const paperInput = usePaperInkInput();
const lastInputKind = paperInput.lastKind;
const inputKindLabel = computed(() => INK_INPUT_LABELS[lastInputKind.value]);

const currentPage = computed(() => {
  const raw = Number(props.pageNo);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
});
const lineSpacingPx = computed(() => {
  if (!props.writing) return undefined;
  const raw = Number(props.lineSpacing);
  return Number.isFinite(raw) && raw > 0 ? raw : undefined;
});
const usingLineUnit = computed(() => lineSpacingPx.value !== undefined);
const isControlled = computed(() => props.ink !== undefined);
const readonlyLabel = computed(() =>
  props.writing && !isControlled.value ? '原稿已冻结（只读）' : '只读阅卷',
);

const store = usePaperInkStore({
  attemptId: () => props.attemptId,
  anchorId: () => props.anchorId,
  writing: () => props.writing,
  isControlled: () => isControlled.value,
});

const controlledStrokes = shallowRef<PaperStroke[]>([]);
const overrideStrokes = shallowRef<PaperStroke[] | null>(null);
let lastIncomingElements: PaperStroke[] = [];

/** Semantic DOM blocks discovered from the current slot content (`data-*` anchors). */
const blockEls = new Map<string, HTMLElement>();
const blockIds = shallowRef<Set<string>>(new Set());
const observedBlockEls = new Set<HTMLElement>();
let blockResizeObserver: ResizeObserver | null = null;
let contentMutationObserver: MutationObserver | null = null;
let blockRefreshRaf = 0;
/** Cached `[data-word]` elements per paragraph block; cleared only on content DOM mutations. */
let blockWordsCache = new WeakMap<HTMLElement, HTMLElement[]>();

function isBlockStroke(stroke: PaperStroke): stroke is PaperStroke & { anchorBlockId: string } {
  return stroke.unit === 'block_1000' && typeof stroke.anchorBlockId === 'string' && stroke.anchorBlockId.length > 0;
}

function isDisplayedOnCurrentPage(stroke: PaperStroke): boolean {
  if (isBlockStroke(stroke)) {
    if (props.writing) return false;
    return blockIds.value.has(paperAnchorBaseBlockId(stroke.anchorBlockId));
  }
  return stroke.pageNo === currentPage.value;
}

const sourceStrokes = computed<PaperStroke[]>(() =>
  isControlled.value ? overrideStrokes.value ?? controlledStrokes.value : store.allStrokes.value,
);
const displayedStrokes = computed<PaperStroke[]>(() =>
  sourceStrokes.value.filter(isDisplayedOnCurrentPage),
);
const storedCount = computed(() => displayedStrokes.value.length);
const displayPageCount = computed(() => {
  let maxPage = Math.max(1, props.pageCount ?? 1, currentPage.value);
  const pool = isControlled.value ? props.ink ?? [] : store.allStrokes.value;
  for (const stroke of pool) {
    if (isBlockStroke(stroke)) continue;
    if (stroke.pageNo > maxPage) maxPage = stroke.pageNo;
  }
  return maxPage;
});

const writingAvailHeight = ref(
  typeof window !== 'undefined' ? Math.round(window.visualViewport?.height ?? window.innerHeight) : 0,
);
const writingLines = computed(() =>
  computeWritingLines(writingAvailHeight.value, lineSpacingPx.value ?? 36),
);
const writingHeightPx = computed(() =>
  usingLineUnit.value ? writingPageHeight(writingLines.value, lineSpacingPx.value as number) : undefined,
);
const rootStyle = computed<CSSProperties | undefined>(() => {
  const spacing = lineSpacingPx.value;
  if (spacing === undefined) return undefined;
  return {
    '--paper-line-spacing': `${spacing}px`,
    '--paper-line-pad-top': `${PAPER_LINE_PAD_TOP}px`,
    '--paper-line-pad-left': `${PAPER_LINE_PAD_LEFT}px`,
    '--paper-line-pad-right': `${PAPER_LINE_PAD_RIGHT}px`,
    '--paper-line-pad-bottom': `${PAPER_LINE_PAD_BOTTOM}px`,
    '--paper-lines': String(writingLines.value),
    '--paper-writing-height': `${writingHeightPx.value}px`,
  } as CSSProperties;
});
const lineSpacingAttr = computed(() =>
  usingLineUnit.value ? String(lineSpacingPx.value) : undefined,
);
const inkSpaceAttr = computed(() => {
  if (usingLineUnit.value) return 'line_100';
  if (!props.writing && blockIds.value.size > 0) return 'block_1000';
  return 'page_1200x1700';
});

function viewportFallbackHeight(): number {
  if (typeof window === 'undefined') return 0;
  return Math.round(window.visualViewport?.height ?? window.innerHeight);
}

function readCssPxVar(el: Element | null, name: string): number | null {
  if (!el || typeof window === 'undefined') return null;
  const raw = window.getComputedStyle(el).getPropertyValue(name).trim();
  if (!raw) return null;
  const match = /^(-?\d+(?:\.\d+)?)(px)?$/.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function measureWritingViewport(): void {
  if (!props.writing) return;
  const root = rootRef.value ?? surfaceRef.value;
  let avail = readCssPxVar(root, '--paper-writing-avail-height');
  if (avail === null || avail <= 0) avail = viewportFallbackHeight();
  writingAvailHeight.value = Math.max(0, Math.round(avail));
}

function blockKeyForElement(el: HTMLElement): string {
  return (
    el.dataset.paragraphId ||
    el.dataset.questionId ||
    el.dataset.itemId ||
    el.dataset.inkBlock ||
    ''
  );
}

function collectBlocks(): boolean {
  const root = contentRef.value;
  const next = new Map<string, HTMLElement>();
  if (root) {
    const nodes = root.querySelectorAll<HTMLElement>(
      '[data-paragraph-id],[data-question-id],[data-item],[data-ink-block]',
    );
    for (const el of Array.from(nodes)) {
      const id = blockKeyForElement(el);
      if (!id || next.has(id)) continue;
      next.set(id, el);
    }
  }
  const previous = blockIds.value;
  let changed = next.size !== previous.size;
  if (!changed) {
    for (const id of next.keys()) {
      if (!previous.has(id)) {
        changed = true;
        break;
      }
    }
  }
  blockEls.clear();
  for (const [id, el] of next) blockEls.set(id, el);
  if (changed) {
    blockIds.value = new Set(next.keys());
    blockWordsCache = new WeakMap();
  }
  syncBlockObservation();
  return changed;
}

function syncBlockObservation(): void {
  if (!blockResizeObserver) return;
  if (contentRef.value) blockResizeObserver.observe(contentRef.value);
  const active = new Set<HTMLElement>(blockEls.values());
  for (const el of active) {
    if (observedBlockEls.has(el)) continue;
    observedBlockEls.add(el);
    blockResizeObserver.observe(el);
  }
  for (const el of Array.from(observedBlockEls)) {
    if (active.has(el)) continue;
    observedBlockEls.delete(el);
    blockResizeObserver.unobserve(el);
  }
}

function refreshBlocks(forceInvalidate = false): void {
  const changed = collectBlocks();
  if (changed || forceInvalidate) renderer.invalidate();
}

function scheduleBlockRefresh(): void {
  if (props.writing) return;
  if (blockRefreshRaf) return;
  if (typeof requestAnimationFrame !== 'function') {
    refreshBlocks(true);
    return;
  }
  blockRefreshRaf = requestAnimationFrame(() => {
    blockRefreshRaf = 0;
    refreshBlocks(true);
  });
}

function baseRectForElement(el: HTMLElement | null): PaperInkRect | null {
  const canvas = canvasRef.value;
  if (!canvas || !el) return null;
  const canvasRect = canvas.getBoundingClientRect();
  const elementRect = el.getBoundingClientRect();
  if (!(elementRect.width > 0) || !(elementRect.height > 0)) return null;
  if (!(canvasRect.width > 0) || !(canvasRect.height > 0)) return null;
  const layoutWidth = canvas.offsetWidth || canvasRect.width || 1;
  const layoutHeight = canvas.offsetHeight || canvasRect.height || 1;
  const scaleX = canvasRect.width / layoutWidth || 1;
  const scaleY = canvasRect.height / layoutHeight || 1;
  return {
    x: (elementRect.left - canvasRect.left) / scaleX,
    y: (elementRect.top - canvasRect.top) / scaleY,
    width: elementRect.width / scaleX,
    height: elementRect.height / scaleY,
  };
}

function getBlockWords(blockId: string): HTMLElement[] {
  const block = blockEls.get(blockId);
  if (!block) return [];
  const cached = blockWordsCache.get(block);
  if (cached) return cached;
  const words = Array.from(block.querySelectorAll<HTMLElement>('[data-word]'));
  blockWordsCache.set(block, words);
  return words;
}

function getWordElement(blockId: string, wordIndex: number): HTMLElement | null {
  if (!Number.isInteger(wordIndex) || wordIndex < 0) return null;
  return getBlockWords(blockId)[wordIndex] ?? null;
}

function resolveWordAnchorAt(
  blockId: string,
  clientX: number,
  clientY: number,
): { anchorId: string; blockId: string; wordIndex: number; wordEl: HTMLElement } | null {
  const block = blockEls.get(blockId);
  if (!block || !block.dataset.paragraphId) return null;
  const words = getBlockWords(blockId);
  if (words.length === 0) return null;
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < words.length; index += 1) {
    const rect = words[index].getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) continue;
    const dx =
      clientX < rect.left
        ? rect.left - clientX
        : clientX > rect.right
          ? clientX - rect.right
          : 0;
    const dy =
      clientY < rect.top
        ? rect.top - clientY
        : clientY > rect.bottom
          ? clientY - rect.bottom
          : 0;
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  if (bestIndex < 0) return null;
  const anchorId = encodeWordAnchorBlockId(blockId, bestIndex);
  if (anchorId.length > PAPER_ANCHOR_BLOCK_ID_MAX_LENGTH) return null;
  return {
    anchorId,
    blockId,
    wordIndex: bestIndex,
    wordEl: words[bestIndex],
  };
}

function getBlockRectForRender(anchorBlockId: string): PaperInkRect | null {
  const wordAnchor = parseWordAnchorBlockId(anchorBlockId);
  if (wordAnchor) {
    const wordEl = getWordElement(wordAnchor.blockId, wordAnchor.wordIndex);
    const wordRect = baseRectForElement(wordEl);
    if (!wordRect) return null;
    return syntheticWordAnchorRect(wordRect);
  }
  return baseRectForElement(blockEls.get(anchorBlockId) ?? null);
}

function getWordRangeRectsForRender(anchorBlockId: string): PaperInkRect[] | null {
  const range = parseWordRangeAnchorBlockId(anchorBlockId);
  if (!range || range.endWordIndex <= range.startWordIndex) return null;
  const words = getBlockWords(range.blockId);
  if (words.length === 0) return null;
  const rects: PaperInkRect[] = [];
  const hi = Math.min(range.endWordIndex, words.length - 1);
  for (let i = range.startWordIndex; i <= hi; i += 1) {
    const rect = baseRectForElement(words[i]);
    if (rect) rects.push(rect);
  }
  return rects.length > 0 ? rects : null;
}

function resolveWordRangeForStroke(
  blockId: string,
  wordEl: HTMLElement,
  points: PaperStroke['points'],
  tool: 'pen' | 'highlighter',
): string | null {
  const originRect = baseRectForElement(wordEl);
  if (!originRect) return null;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [ox, oy] of points) {
    const px = originRect.x + ox;
    const py = originRect.y + oy;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  // Convert horizontal phrase highlights & underlines into reflow-safe word ranges;
  // leave freehand vertical/diagonal scribbles in raw pixel offsets.
  const isPhraseMark =
    tool === 'highlighter'
      ? spanX >= 20
      : spanX >= 28 && spanX >= spanY * 1.8 && spanY <= Math.max(40, originRect.height * 1.8);
  if (!isPhraseMark) return null;
  const words = getBlockWords(blockId);
  if (words.length < 2) return null;
  let firstHit = -1;
  let lastHit = -1;
  const padY = tool === 'highlighter' ? 6 : 10;
  for (let i = 0; i < words.length; i += 1) {
    const rect = baseRectForElement(words[i]);
    if (!rect) continue;
    const overlapsX = rect.x + rect.width >= minX - 2 && rect.x <= maxX + 2;
    const overlapsY = rect.y + rect.height >= minY - padY && rect.y <= maxY + padY;
    if (overlapsX && overlapsY) {
      if (firstHit < 0) firstHit = i;
      lastHit = i;
    }
  }
  if (firstHit < 0 || lastHit <= firstHit) return null;
  const encoded = encodeWordRangeAnchorBlockId(blockId, firstHit, lastHit);
  return encoded.length <= PAPER_ANCHOR_BLOCK_ID_MAX_LENGTH ? encoded : null;
}

function resolveBlockAnchorAt(clientX: number, clientY: number): string | null {
  if (props.writing) return null;
  if (blockEls.size === 0) collectBlocks();
  if (blockEls.size === 0) return null;
  const candidates: Array<PaperInkRect & { id: string }> = [];
  for (const [id, el] of blockEls) {
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) continue;
    candidates.push({ id, x: rect.left, y: rect.top, width: rect.width, height: rect.height });
  }
  return pickInkBlockAt(candidates, clientX, clientY)?.id ?? null;
}

function currentGeometry(): PaperInkGeometry {
  const canvas = canvasRef.value;
  const cssWidth = canvas?.offsetWidth || 1;
  const cssHeight = canvas?.offsetHeight || 1;
  const blocks: Record<string, PaperInkRect> = {};
  const anchorIds = new Set<string>(blockEls.keys());
  if (activeAnchorBlockId) anchorIds.add(activeAnchorBlockId);
  for (const stroke of displayedStrokes.value) {
    if (isBlockStroke(stroke)) anchorIds.add(stroke.anchorBlockId);
  }
  for (const id of anchorIds) {
    const rect = getBlockRectForRender(id);
    if (rect) blocks[id] = rect;
  }
  const baseGeom: PaperInkGeometry = {
    width: cssWidth,
    height: cssHeight,
    lineSpacing: lineSpacingPx.value,
    padTop: PAPER_LINE_PAD_TOP,
    padLeft: PAPER_LINE_PAD_LEFT,
    padBottom: PAPER_LINE_PAD_BOTTOM,
    blocks,
  };
  return {
    ...baseGeom,
    lineFitScaleX: computeLineInkFitScale(displayedStrokes.value, baseGeom),
  };
}

const statusText = computed(() => {
  const base = `第 ${currentPage.value}/${displayPageCount.value} 页 · 已存 ${storedCount.value} 笔`;
  if (isControlled.value) return base;
  if (store.loading.value) return '正在恢复笔迹…';
  if (store.failed.value) return '本机笔迹读写失败，请勿刷新页面';
  if (store.pending.value) return '正在保存笔迹…';
  return `${base}（已保存到本机）`;
});

const redoByPage = shallowRef<Record<number, PaperStroke[]>>({});
const redoForCurrent = computed(() => redoByPage.value[currentPage.value] ?? []);
function updateRedoForPage(page: number, stack: PaperStroke[]): void {
  const next = { ...redoByPage.value };
  if (stack.length === 0) delete next[page];
  else next[page] = stack;
  redoByPage.value = next;
}
function pushRedo(page: number, strokes: PaperStroke[]): void {
  if (strokes.length === 0) return;
  const stack = redoByPage.value[page] ?? [];
  updateRedoForPage(page, [...stack, ...strokes]);
}
function popRedo(page: number): PaperStroke | null {
  const stack = redoByPage.value[page] ?? [];
  if (stack.length === 0) return null;
  const restored = stack[stack.length - 1];
  updateRedoForPage(page, stack.slice(0, -1));
  return restored;
}
function clearRedo(page: number): void {
  if ((redoByPage.value[page]?.length ?? 0) > 0) updateRedoForPage(page, []);
}

const { paperDark } = useTheme();
const renderer = usePaperInkRenderer(canvasRef, surfaceRef, {
  resolveColor: (color) => displayInkColor(color, paperDark.value),
  getLineGeometry: () => {
    const spacing = lineSpacingPx.value;
    if (spacing === undefined) return null;
    return {
      lineSpacing: spacing,
      padTop: PAPER_LINE_PAD_TOP,
      padLeft: PAPER_LINE_PAD_LEFT,
      padBottom: PAPER_LINE_PAD_BOTTOM,
    };
  },
  getAnchorRect: (id) => getBlockRectForRender(id),
  getWordRangeRects: (id) => getWordRangeRectsForRender(id),
});
const gestures = usePaperGestures({
  sheetRef: surfaceRef,
  sizerRef,
  stageRef,
  contentRef,
  writing: () => props.writing,
  canWrite: () => !props.readonly && effectiveMode.value === 'write',
  isPenClickAllowed,
  onPinchStart: () => {
    cancelInteraction();
  },
  onZoomSettled: (zoom, immediate) => {
    renderer.setZoom(zoom, immediate);
  },
  onViewInvalidated: () => {
    activeRect = null;
  },
});
const { pinching, penActive, zoomed } = gestures;
let motionTimer: number | null = null;
let writingMeasureRaf = 0;
let viewportResizeObserver: ResizeObserver | null = null;
let ancestorMutationObserver: MutationObserver | null = null;
let observedAncestors: Element[] = [];

let activePointerId: number | null = null;
let activePointerKind: InkPointerKind = 'mouse';
let penScrollLock: { top: number; left: number } | null = null;

function lockSurfaceScrollForPen(surface: HTMLElement | null): void {
  if (!surface) return;
  if (!penScrollLock) penScrollLock = { top: surface.scrollTop, left: surface.scrollLeft };
  // Lock touch-action and overscroll without toggling overflow:hidden (which causes
  // layout reflow and does not block outer window/sub-container scrolling; touchstart/
  // touchmove preventDefault in usePaperGestures blocks all scroll containers cleanly).
  surface.style.setProperty('touch-action', 'none', 'important');
  surface.style.setProperty('overscroll-behavior', 'contain', 'important');
}

function unlockSurfaceScrollForPen(surface: HTMLElement | null): void {
  if (!surface) return;
  surface.style.removeProperty('touch-action');
  surface.style.removeProperty('overscroll-behavior');
  if (penScrollLock) {
    if (surface.scrollTop !== penScrollLock.top) surface.scrollTop = penScrollLock.top;
    if (surface.scrollLeft !== penScrollLock.left) surface.scrollLeft = penScrollLock.left;
    penScrollLock = null;
  }
}
let pointerStart: { x: number; y: number } | null = null;
let activeRect: { left: number; top: number; width: number; height: number } | null = null;
let activeSpace: PaperInkSpace = 'page';
let activeAnchorBlockId: string | null = null;
let activeWordBlockId: string | null = null;
let activeWordEl: HTMLElement | null = null;
let startLogicalPoint: [number, number, number] | null = null;
let pendingPoints: PaperStroke['points'] = [];
let strokeTool: StrokeTool = 'pen';
let strokeColor = PEN_COLOR;
let strokeWidth: number | undefined;
let eraserChanged = false;
let suppressClickUntil = 0;
let palmBlockClickUntil = 0;
let lastPenAt = -Infinity;
let pendingTouchCandidate: {
  pointerId: number;
  clientX: number;
  clientY: number;
  at: number;
} | null = null;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function closestElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : null;
}

/** Pen may still click toolbar/control surfaces, but never text/word/option body. */
function isPenClickAllowed(target: EventTarget | null): boolean {
  const el = closestElement(target);
  if (!el) return false;
  return el.closest(`${PEN_CLICK_WHITELIST},${CONTROL_SELECTOR}`) !== null;
}

function inPenPalmRejection(now: number): boolean {
  return gestures.penActive.value || now - lastPenAt < PEN_PALM_REJECT_MS;
}

function canTapAt(
  e: PointerEvent | MouseEvent,
  start: PaperTapPoint | null,
  options: { allowPenWhitelist?: boolean } = {},
): boolean {
  if (props.lassoActive || gestures.isPinchActive() || gestures.pinching.value) return false;
  const now = nowMs();
  const kind = paperInput.resolvePointerKind(e);
  if (kind === 'pen') {
    if (options.allowPenWhitelist) {
      const el = closestElement(e.target);
      return el !== null && el.closest('[data-option-trigger]') !== null;
    }
    return false;
  }
  if (kind === 'touch' && inPenPalmRejection(now)) return false;
  if (e.type === 'click' && now <= suppressClickUntil) return false;
  if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) >= TAP_MOVE_LIMIT_PX) return false;
  return true;
}

provide(PAPER_INPUT_ARBITER_KEY, {
  lassoActive: computed(() => props.lassoActive),
  resolvePointerKind: paperInput.resolvePointerKind,
  trackTouchEvent: paperInput.trackTouchEvent,
  canTapWord: (e, start) => canTapAt(e, start),
  canTapOption: (e, start) => canTapAt(e, start, { allowPenWhitelist: true }),
});

function sameShallowStrokes(a: readonly PaperStroke[], b: readonly PaperStroke[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Converts incoming parent strokes to plain immutable objects without copying point arrays. */
function toPlainStroke(raw: PaperStroke): PaperStroke {
  const source = toRaw(raw) as PaperStroke;
  const rawPoints = toRaw(source.points) as PaperStroke['points'];
  const stroke: PaperStroke = {
    strokeId: source.strokeId,
    pageNo: Number(source.pageNo) || currentPage.value,
    tool: source.tool === 'highlighter' ? 'highlighter' : 'pen',
    color: typeof source.color === 'string' && source.color ? source.color : PEN_COLOR,
    points: rawPoints,
  };
  const width = normalizeStrokeWidth(source.width);
  if (width !== undefined) stroke.width = width;
  const rawUnit = source.unit;
  if (rawUnit === 'line_100' || rawUnit === 'block_1000') stroke.unit = rawUnit as PaperInkUnit;
  if (typeof source.anchorBlockId === 'string' && source.anchorBlockId.length > 0) {
    stroke.anchorBlockId = source.anchorBlockId;
  }
  return stroke;
}

function syncControlledPage(force = false): boolean {
  if (!isControlled.value) {
    if (controlledStrokes.value.length > 0) controlledStrokes.value = [];
    lastIncomingElements = [];
    return false;
  }
  const incoming = props.ink ?? [];
  if (!force && sameShallowStrokes(incoming, lastIncomingElements)) return false;
  lastIncomingElements = incoming.slice();
  const all: PaperStroke[] = [];
  for (const stroke of incoming) all.push(toPlainStroke(stroke));
  controlledStrokes.value = all;
  overrideStrokes.value = null;
  return true;
}

/** Stores the immutable current-page/block list as-is; points are never mutated or deep copied here. */
function applyPageStrokes(next: PaperStroke[], emitChange = true): void {
  const base = sourceStrokes.value;
  const unchanged = base.filter((stroke) => !isDisplayedOnCurrentPage(stroke));
  const merged = [...unchanged, ...next];
  if (isControlled.value) {
    overrideStrokes.value = merged;
  } else {
    store.allStrokes.value = merged;
  }
  if (emitChange) emit('inkChange', isControlled.value ? merged.slice() : next.slice());
  renderer.setCommitted(displayedStrokes.value);
}

function cancelInteraction(options: { keepClickShield?: boolean } = {}): void {
  const surface = surfaceRef.value;
  const pointerId = activePointerId;
  gestures.setPointerPen(false);
  unlockSurfaceScrollForPen(surface);
  activePointerId = null;
  pointerStart = null;
  activeRect = null;
  activeSpace = 'page';
  activeAnchorBlockId = null;
  activeWordBlockId = null;
  activeWordEl = null;
  startLogicalPoint = null;
  strokeWidth = undefined;
  drawing.value = false;
  pendingPoints = [];
  eraserChanged = false;
  if (!options.keepClickShield) suppressClickUntil = 0;
  pendingTouchCandidate = null;
  if (pointerId !== null && surface?.hasPointerCapture?.(pointerId)) {
    try {
      surface.releasePointerCapture(pointerId);
    } catch {
      // Pointer may already be released by the browser.
    }
  }
  renderer.clearPending();
}

function logicalPointAt(
  clientX: number,
  clientY: number,
  pressure: number,
): [number, number, number] {
  const safePressure = clampPressure(pressure);
  if (activeSpace === 'line_100') {
    const rect = activeRect ?? canvasRef.value?.getBoundingClientRect();
    if (!rect) return [0, 0, safePressure];
    const spacing = lineSpacingPx.value ?? 36;
    const [x, y] = clientPointToLineUnit(
      clientX,
      clientY,
      { left: rect.left, top: rect.top },
      gestures.getZoom(),
      spacing,
    );
    return [
      roundPaperCoordinate(Math.min(PAPER_LINE_MAX_COORDINATE, Math.max(0, x))),
      roundPaperCoordinate(Math.min(PAPER_LINE_MAX_COORDINATE, Math.max(0, y))),
      safePressure,
    ];
  }
  if (activeSpace === 'block_1000' && activeAnchorBlockId) {
    if (activeWordEl) {
      const wordRect = activeWordEl.getBoundingClientRect();
      const [offsetX, offsetY] = clientPointToWordAnchorUnit(
        clientX,
        clientY,
        { left: wordRect.left, top: wordRect.top },
        gestures.getZoom(),
      );
      return [
        roundPaperCoordinate(offsetX),
        roundPaperCoordinate(offsetY),
        safePressure,
      ];
    }
    const el = blockEls.get(activeAnchorBlockId);
    if (!el) {
      const last = pendingPoints[pendingPoints.length - 1];
      return last ?? [0, 0, safePressure];
    }
    const anchorRect = el.getBoundingClientRect();
    const [x, y] = clientPointToBlockUnit(clientX, clientY, {
      left: anchorRect.left,
      top: anchorRect.top,
      width: anchorRect.width,
      height: anchorRect.height,
    });
    return [
      roundPaperCoordinate(
        Math.min(PAPER_BLOCK_MAX_COORDINATE, Math.max(PAPER_BLOCK_MIN_COORDINATE, x)),
      ),
      roundPaperCoordinate(
        Math.min(PAPER_BLOCK_MAX_COORDINATE, Math.max(PAPER_BLOCK_MIN_COORDINATE, y)),
      ),
      safePressure,
    ];
  }
  const rect = activeRect ?? (canvasRef.value ?? surfaceRef.value)?.getBoundingClientRect();
  if (!rect) return [0, 0, safePressure];
  const x = ((clientX - rect.left) / Math.max(1, rect.width)) * PAPER_LOGICAL_WIDTH;
  const y = ((clientY - rect.top) / Math.max(1, rect.height)) * PAPER_LOGICAL_HEIGHT;
  return [
    roundLogical(Math.min(PAPER_LOGICAL_WIDTH, Math.max(0, x))),
    roundLogical(Math.min(PAPER_LOGICAL_HEIGHT, Math.max(0, y))),
    safePressure,
  ];
}

function toLogicalPoint(e: PointerEvent): [number, number, number] {
  return logicalPointAt(e.clientX, e.clientY, e.pressure);
}

function canDrawWithKind(kind: InkPointerKind, at: number): boolean {
  if (!isInkPointerAllowed(kind, inputMode.value)) return false;
  return kind === 'pen' || at - lastPenAt >= 450;
}

function capturePointer(pointerId: number): void {
  try {
    surfaceRef.value?.setPointerCapture(pointerId);
  } catch {
    // Capture is best-effort; move events still bubble inside the surface.
  }
}

function appendPoint(point: [number, number, number]): void {
  const last = pendingPoints[pendingPoints.length - 1];
  if (last && Math.abs(last[0] - point[0]) < 0.05 && Math.abs(last[1] - point[1]) < 0.05) return;
  pendingPoints.push(point);
}

function collectPointerEvents(e: PointerEvent): PointerEvent[] {
  const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
  return coalesced.length > 0 ? [...coalesced, e] : [e];
}

function pendingStrokeMeta(): { unit?: PaperInkUnit; anchorBlockId?: string } {
  if (activeSpace === 'line_100') return { unit: 'line_100' };
  if (activeSpace === 'block_1000' && activeAnchorBlockId) {
    return { unit: 'block_1000', anchorBlockId: activeAnchorBlockId };
  }
  return {};
}

function emitEraserChange(): void {
  emit(
    'inkChange',
    isControlled.value ? sourceStrokes.value.slice() : displayedStrokes.value.slice(),
  );
}

function eraseNear(point: [number, number, number]): boolean {
  const strokes = displayedStrokes.value;
  if (strokes.length === 0) return false;
  const geometry = currentGeometry();
  const target = paperPointToPageCss(
    activeSpace,
    point,
    geometry,
    activeAnchorBlockId ?? undefined,
  );
  if (!target) return false;
  const radius = Math.max(10, (ERASER_THRESHOLD * geometry.width) / PAPER_LOGICAL_WIDTH);
  const removed: PaperStroke[] = [];
  const kept: PaperStroke[] = [];
  for (const stroke of strokes) {
    const space = strokeInkSpace(stroke);
    const blockId = space === 'block_1000' ? stroke.anchorBlockId : undefined;
    const rangeRects = blockId ? getWordRangeRectsForRender(blockId) : null;
    const hit = rangeRects
      ? projectWordRangeRuns(
          rangeRects,
          stroke.tool === 'highlighter' ? 'highlight' : 'underline',
        ).some((run) => {
          const [p0, , p2] = run;
          if (!p0 || !p2) return false;
          const clampedX = Math.max(p0[0], Math.min(p2[0], target[0]));
          return Math.hypot(clampedX - target[0], p0[1] - target[1]) <= Math.max(radius, 14);
        })
      : stroke.points.some((strokePoint) => {
          const mapped = paperPointToPageCss(space, strokePoint, geometry, blockId);
          if (!mapped) return false;
          return Math.hypot(mapped[0] - target[0], mapped[1] - target[1]) <= radius;
        });
    if (hit) removed.push(stroke);
    else kept.push(stroke);
  }
  if (removed.length === 0) return false;
  pushRedo(currentPage.value, removed);
  applyPageStrokes(kept, false);
  if (!isControlled.value) void store.deleteStrokes(removed.map((stroke) => stroke.strokeId));
  return true;
}

function beginInteraction(
  pointerId: number,
  kind: InkPointerKind,
  clientX: number,
  clientY: number,
  at: number,
): void {
  const box = (canvasRef.value ?? surfaceRef.value)?.getBoundingClientRect();
  activeRect = box
    ? { left: box.left, top: box.top, width: box.width, height: box.height }
    : null;
  if (kind === 'pen') {
    gestures.setPointerPen(true);
    lockSurfaceScrollForPen(surfaceRef.value);
    if (canDrawWithKind(kind, at)) capturePointer(pointerId);
  }
  activeSpace = usingLineUnit.value ? 'line_100' : 'page';
  activeAnchorBlockId = null;
  activeWordBlockId = null;
  activeWordEl = null;
  if (!props.writing && !usingLineUnit.value) {
    const anchor = resolveBlockAnchorAt(clientX, clientY);
    if (anchor) {
      activeSpace = 'block_1000';
      activeAnchorBlockId = anchor;
      const wordAnchor = resolveWordAnchorAt(anchor, clientX, clientY);
      if (wordAnchor) {
        activeAnchorBlockId = wordAnchor.anchorId;
        activeWordBlockId = wordAnchor.blockId;
        activeWordEl = wordAnchor.wordEl;
      }
    }
  }
  activePointerId = pointerId;
  activePointerKind = kind;
  pointerStart = { x: clientX, y: clientY };
  startLogicalPoint = logicalPointAt(clientX, clientY, 0.5);
  pendingPoints = [];
  drawing.value = false;
  eraserChanged = false;
  const currentTool = tool.value;
  strokeTool =
    currentTool === 'highlighter' ? 'highlighter' : currentTool === 'eraser' ? 'eraser' : 'pen';
  strokeColor =
    currentTool === 'highlighter'
      ? HIGHLIGHTER_COLOR
      : currentTool === 'red_pen'
        ? RED_PEN_COLOR
        : PEN_COLOR;
  strokeWidth =
    currentTool === 'highlighter'
      ? WIDTH_PRESETS.highlighter[highlighterWidthPreset.value]
      : currentTool === 'eraser'
        ? undefined
        : WIDTH_PRESETS.pen[penWidthPreset.value];
  if (kind === 'pen') {
    lastPenAt = at;
    gestures.setPointerPen(true);
  }
  paperInput.lastKind.value = kind;

  if (currentTool === 'eraser' && canDrawWithKind(kind, at)) {
    drawing.value = true;
    capturePointer(pointerId);
    if (eraseNear(startLogicalPoint)) eraserChanged = true;
  }
}

function handlePointerDown(e: PointerEvent): void {
  if (props.lassoActive) return;
  const now = nowMs();
  const kind = paperInput.resolvePointerKind(e);
  const target = e.target instanceof Element ? e.target : null;
  if (kind === 'mouse' && e.button === 0) {
    // A primary mouse button is an intentional click; never swallow it with pen/palm guards.
    suppressClickUntil = 0;
    palmBlockClickUntil = 0;
  }
  if (kind === 'pen') {
    lastPenAt = now;
    paperInput.lastKind.value = 'pen';
    if (isPenClickAllowed(target)) {
      palmBlockClickUntil = 0;
      if (target?.closest('[data-option-trigger]')) suppressClickUntil = 0;
      return;
    }
    // Any pen landing on paper content (even <3px / eraser no-hit / browse mode)
    // owns the following compatibility click for 450ms.
    suppressClickUntil = Math.max(suppressClickUntil, now + PEN_CLICK_SHIELD_MS);
  } else if (kind === 'touch' && inPenPalmRejection(now)) {
    // Report the detected device even when the post-pen guard rejects its stroke.
    if (!gestures.penActive.value) paperInput.lastKind.value = kind;
    // Palm/finger touches concurrent with or right after a pen stroke are ignored and
    // their delayed compatibility click is shielded, including whitelisted option labels.
    suppressClickUntil = Math.max(suppressClickUntil, now + PEN_CLICK_SHIELD_MS);
    palmBlockClickUntil = Math.max(palmBlockClickUntil, now + PEN_CLICK_SHIELD_MS);
    // Only call preventDefault while the pen is actively touching; once lifted, let
    // finger scrolling respond immediately without waiting for the palm-click cooldown.
    if (gestures.penActive.value && e.cancelable) e.preventDefault();
    return;
  } else if (target?.closest('[data-option-trigger]')) {
    // Tap on option label selects via the normal click handler; never starts ink.
    paperInput.lastKind.value = kind;
    return;
  }
  if (gestures.isPinchActive()) {
    if (kind === 'pen') {
      // A stylus landing mid-pinch locks zoom immediately and starts writing.
      gestures.setPointerPen(true);
    } else {
      if (
        e.pointerType === 'touch' &&
        !props.readonly &&
        effectiveMode.value === 'write' &&
        !(e.target instanceof Element && e.target.closest(CONTROL_SELECTOR) !== null)
      ) {
        pendingTouchCandidate = {
          pointerId: e.pointerId,
          clientX: e.clientX,
          clientY: e.clientY,
          at: now,
        };
      }
      if (e.cancelable) e.preventDefault();
      return;
    }
  }

  if (activePointerId !== null) {
    if (kind === 'pen' && activePointerKind !== 'pen') {
      const eraserDidChange = strokeTool === 'eraser' && eraserChanged;
      cancelInteraction();
      suppressClickUntil = Math.max(suppressClickUntil, now + PEN_CLICK_SHIELD_MS);
      if (eraserDidChange) emitEraserChange();
    } else {
      if (activePointerKind === 'pen') {
        if (kind !== 'pen' && e.cancelable) e.preventDefault();
      } else if (
        e.pointerType === 'touch' &&
        activePointerKind === 'touch' &&
        !props.readonly &&
        effectiveMode.value === 'write' &&
        !(e.target instanceof Element && e.target.closest(CONTROL_SELECTOR) !== null)
      ) {
        // Keep the latest rival touch briefly: a following Touch.touchType stylus signal
        // can promote it after the pointerdown event already fired.
        pendingTouchCandidate = {
          pointerId: e.pointerId,
          clientX: e.clientX,
          clientY: e.clientY,
          at: now,
        };
      }
      return;
    }
  }

  if (pendingTouchCandidate && now - pendingTouchCandidate.at > 500) {
    pendingTouchCandidate = null;
  }
  paperInput.lastKind.value = kind;
  if (props.readonly || effectiveMode.value !== 'write') return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (kind === 'mouse' && !isInkPointerAllowed(kind, inputMode.value)) return;
  if (kind === 'mouse' && now - lastPenAt < PEN_PALM_REJECT_MS) return;
  if (e.target instanceof Element && e.target.closest(CONTROL_SELECTOR) !== null) return;

  if (kind === 'touch' && !isInkPointerAllowed(kind, inputMode.value)) {
    // Finger touch in auto/pen_only mode belongs to native scroll and pinch.
    // Keep only a short candidate so an OPPO stylus that arrives through
    // Touch.touchType can still be promoted without capturing the scroll.
    pendingTouchCandidate = {
      pointerId: e.pointerId,
      clientX: e.clientX,
      clientY: e.clientY,
      at: now,
    };
    return;
  }

  // Plain touch is tracked tentatively so auto/pen_only can promote an OPPO stylus that
  // only exposes Touch.touchType; it never starts drawing until resolved as stylus.
  beginInteraction(e.pointerId, kind, e.clientX, e.clientY, now);
  if ((kind === 'pen' || (strokeTool === 'eraser' && drawing.value)) && e.cancelable) {
    e.preventDefault();
  }
}

function handlePointerMove(e: PointerEvent): void {
  if (props.lassoActive) return;
  if (gestures.isPinchActive()) return;
  const now = nowMs();
  const kind = paperInput.resolvePointerKind(e);
  if (kind === 'pen') lastPenAt = now;
  if (activePointerId === null) {
    paperInput.lastKind.value = kind;
    return;
  }
  if (e.pointerId !== activePointerId) {
    if (kind === 'pen') paperInput.lastKind.value = 'pen';
    return;
  }
  if (kind === 'pen' && activePointerKind !== 'pen') {
    activePointerKind = 'pen';
    paperInput.lastKind.value = 'pen';
    gestures.setPointerPen(true);
    lockSurfaceScrollForPen(surfaceRef.value);
    capturePointer(e.pointerId);
  }
  if (props.readonly || effectiveMode.value !== 'write') {
    cancelInteraction();
    return;
  }
  const canDraw = canDrawWithKind(activePointerKind, now);
  if (strokeTool === 'eraser') {
    if (!canDraw) return;
    if (!drawing.value) {
      drawing.value = true;
      capturePointer(e.pointerId);
      if (e.cancelable) e.preventDefault();
      if (eraseNear(toLogicalPoint(e))) eraserChanged = true;
      return;
    }
    if (e.cancelable) e.preventDefault();
    for (const ev of collectPointerEvents(e)) {
      if (eraseNear(toLogicalPoint(ev))) eraserChanged = true;
    }
    return;
  }
  if (!canDraw) return;
  if (!drawing.value) {
    const dx = e.clientX - (pointerStart?.x ?? e.clientX);
    const dy = e.clientY - (pointerStart?.y ?? e.clientY);
    const threshold = activePointerKind === 'touch' ? 8 : activePointerKind === 'pen' ? 3 : 4;
    if (Math.hypot(dx, dy) < threshold) {
      if (activePointerKind === 'pen' && e.cancelable) e.preventDefault();
      return;
    }
    drawing.value = true;
    capturePointer(e.pointerId);
    if (startLogicalPoint) appendPoint(startLogicalPoint);
    for (const ev of collectPointerEvents(e)) appendPoint(toLogicalPoint(ev));
    renderer.setPending(
      pendingPoints,
      strokeTool === 'highlighter' ? 'highlighter' : 'pen',
      strokeColor,
      strokeWidth,
      pendingStrokeMeta(),
    );
    if (e.cancelable) e.preventDefault();
    return;
  }
  for (const ev of collectPointerEvents(e)) appendPoint(toLogicalPoint(ev));
  renderer.setPending(
    pendingPoints,
    strokeTool === 'highlighter' ? 'highlighter' : 'pen',
    strokeColor,
    strokeWidth,
    pendingStrokeMeta(),
  );
  if (e.cancelable) e.preventDefault();
}

function handlePointerUp(e: PointerEvent): void {
  if (props.lassoActive) return;
  if (gestures.isPinchActive()) return;
  if (pendingTouchCandidate?.pointerId === e.pointerId) pendingTouchCandidate = null;
  if (activePointerId === null || e.pointerId !== activePointerId) return;
  const resolvedKind = paperInput.resolvePointerKind(e);
  if (resolvedKind === 'pen' && activePointerKind !== 'pen') {
    activePointerKind = 'pen';
    paperInput.lastKind.value = 'pen';
  }
  const upAt = nowMs();
  const isPenStroke = activePointerKind === 'pen';
  if (isPenStroke) {
    lastPenAt = upAt;
    suppressClickUntil = Math.max(suppressClickUntil, upAt + PEN_CLICK_SHIELD_MS);
  }
  if (activePointerKind === 'pen') gestures.setPointerPen(false);
  const surface = surfaceRef.value;
  unlockSurfaceScrollForPen(surface);
  const pointerId = activePointerId;
  activePointerId = null;
  if (surface?.hasPointerCapture?.(pointerId)) {
    try {
      surface.releasePointerCapture(pointerId);
    } catch {
      // Pointer may already be released.
    }
  }
  const wasDrawing = drawing.value;
  const currentTool = strokeTool;
  const width = strokeWidth;
  const allowedAtEnd = canDrawWithKind(activePointerKind, upAt);
  const penDot =
    !wasDrawing &&
    isPenStroke &&
    currentTool !== 'eraser' &&
    !props.readonly &&
    effectiveMode.value === 'write' &&
    startLogicalPoint !== null;
  if (wasDrawing || isPenStroke) e.stopPropagation();
  if (currentTool !== 'eraser' && wasDrawing && pendingPoints.length > 0 && !props.readonly) {
    appendPoint(toLogicalPoint(e));
  }
  const points = wasDrawing
    ? pendingPoints
    : penDot && startLogicalPoint
      ? [startLogicalPoint]
      : pendingPoints;
  const committed = wasDrawing && points.length > 0;
  const eraserDidChange = currentTool === 'eraser' && eraserChanged;
  const strokeSpace = activeSpace;
  const strokeAnchorBlockId = activeAnchorBlockId;
  const strokeWordBlockId = activeWordBlockId;
  const strokeWordEl = activeWordEl;
  pointerStart = null;
  activeRect = null;
  activeSpace = 'page';
  activeAnchorBlockId = null;
  activeWordBlockId = null;
  activeWordEl = null;
  startLogicalPoint = null;
  strokeWidth = undefined;
  drawing.value = false;
  pendingPoints = [];
  eraserChanged = false;

  if (currentTool === 'eraser') {
    renderer.clearPending();
    if (eraserDidChange) {
      suppressClickUntil = Math.max(suppressClickUntil, nowMs() + PEN_CLICK_SHIELD_MS);
      emitEraserChange();
    }
    return;
  }

  renderer.clearPending();
  if (
    (!committed && !penDot) ||
    points.length === 0 ||
    props.readonly ||
    (!allowedAtEnd && !isPenStroke)
  ) {
    return;
  }

  suppressClickUntil = Math.max(suppressClickUntil, nowMs() + PEN_CLICK_SHIELD_MS);
  let finalPoints = points;
  let finalAnchorBlockId = strokeAnchorBlockId;
  if (
    strokeSpace === 'block_1000' &&
    strokeWordBlockId &&
    strokeWordEl &&
    strokeAnchorBlockId &&
    parseWordAnchorBlockId(strokeAnchorBlockId)
  ) {
    if (wordAnchorPointsInRange(points)) {
      finalPoints = clampPaperBlockPoints(points);
      const rangeAnchor = resolveWordRangeForStroke(
        strokeWordBlockId,
        strokeWordEl,
        finalPoints,
        currentTool === 'highlighter' ? 'highlighter' : 'pen',
      );
      if (rangeAnchor) {
        finalAnchorBlockId = rangeAnchor;
      }
    } else {
      const wordRect = baseRectForElement(strokeWordEl);
      const blockRect = baseRectForElement(blockEls.get(strokeWordBlockId) ?? null);
      const converted =
        wordRect && blockRect
          ? convertWordAnchorPointsToBlock(points, wordRect, blockRect)
          : null;
      if (converted) {
        finalPoints = converted;
        finalAnchorBlockId = strokeWordBlockId;
      } else {
        finalPoints = clampPaperBlockPoints(points);
      }
    }
  }
  const newStroke: PaperStroke = {
    strokeId: newStrokeId(),
    pageNo: currentPage.value,
    tool: currentTool === 'highlighter' ? 'highlighter' : 'pen',
    color: strokeColor,
    points: clonePoints(finalPoints),
  };
  if (width !== undefined) newStroke.width = width;
  if (strokeSpace === 'line_100') {
    newStroke.unit = 'line_100';
  } else if (strokeSpace === 'block_1000' && finalAnchorBlockId) {
    newStroke.unit = 'block_1000';
    newStroke.anchorBlockId = finalAnchorBlockId;
  }
  clearRedo(currentPage.value);
  applyPageStrokes([...displayedStrokes.value, newStroke], true);
  if (!isControlled.value) void store.saveStroke(newStroke);
}

function handlePointerCancel(e: PointerEvent): void {
  if (props.lassoActive) return;
  if (gestures.isPinchActive()) return;
  if (pendingTouchCandidate?.pointerId === e.pointerId) pendingTouchCandidate = null;
  if (activePointerId === null || e.pointerId !== activePointerId) return;
  const wasPen = activePointerKind === 'pen';
  const eraserDidChange = strokeTool === 'eraser' && eraserChanged;
  cancelInteraction({ keepClickShield: wasPen });
  if (wasPen) suppressClickUntil = Math.max(suppressClickUntil, nowMs() + PEN_CLICK_SHIELD_MS);
  if (eraserDidChange) emitEraserChange();
}

function handleTouchSignal(e: TouchEvent): void {
  if (props.lassoActive) return;
  const stylusIds = paperInput.trackTouchEvent(e);
  if (stylusIds.length === 0) return;
  const now = nowMs();
  lastPenAt = now;
  paperInput.lastKind.value = 'pen';
  if (!isPenClickAllowed(e.target)) {
    suppressClickUntil = Math.max(suppressClickUntil, now + PEN_CLICK_SHIELD_MS);
  }
  const candidate = pendingTouchCandidate;
  const candidateFresh = candidate !== null && now - candidate.at <= 500;
  const candidateMatches =
    candidate !== null &&
    candidateFresh &&
    (stylusIds.includes(candidate.pointerId) || stylusIds.includes(-1));
  if (activePointerId === null) {
    if (candidate && candidateMatches && !props.readonly && effectiveMode.value === 'write') {
      pendingTouchCandidate = null;
      beginInteraction(candidate.pointerId, 'pen', candidate.clientX, candidate.clientY, now);
    }
    return;
  }
  if (activePointerKind !== 'touch') return;
  const activeId = activePointerId;
  const touchCount = typeof e.touches?.length === 'number' ? e.touches.length : 0;
  const matchesActive = stylusIds.includes(activeId) || (touchCount <= 1 && !candidateMatches);
  if (matchesActive) {
    activePointerKind = 'pen';
    gestures.setPointerPen(true);
    lockSurfaceScrollForPen(surfaceRef.value);
    capturePointer(activeId);
    if (
      strokeTool === 'eraser' &&
      !drawing.value &&
      !props.readonly &&
      effectiveMode.value === 'write' &&
      canDrawWithKind('pen', now) &&
      startLogicalPoint
    ) {
      drawing.value = true;
      capturePointer(activeId);
      if (eraseNear(startLogicalPoint)) eraserChanged = true;
    }
    return;
  }

  const eraserDidChange = strokeTool === 'eraser' && eraserChanged;
  cancelInteraction();
  if (eraserDidChange) emitEraserChange();
  if (candidate && candidateMatches && !props.readonly && effectiveMode.value === 'write') {
    beginInteraction(candidate.pointerId, 'pen', candidate.clientX, candidate.clientY, now);
  }
}

function handleClickCapture(e: MouseEvent): void {
  if (props.lassoActive) return;
  if (gestures.isPinchActive()) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (activePointerId !== null && activePointerKind === 'pen') {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  const now = nowMs();
  if (now <= palmBlockClickUntil) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  const target = closestElement(e.target);
  if (target?.closest(PEN_CLICK_WHITELIST) || target?.closest(CONTROL_SELECTOR)) return;
  if (now > suppressClickUntil) return;
  suppressClickUntil = 0;
  e.preventDefault();
  e.stopPropagation();
}

const lassoPoints = ref<Array<[number, number]>>([]);
const lassoPolyline = computed(() =>
  lassoPoints.value.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '),
);
let lassoPointerId: number | null = null;
let lassoClientPoints: Array<[number, number]> = [];

function readPaperZoom(): number {
  const raw = Number(surfaceRef.value?.dataset.paperZoom ?? 1);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

function toLassoLocal(clientX: number, clientY: number): [number, number] {
  const motion = motionLayerRef.value;
  if (!motion) return [0, 0];
  const rect = motion.getBoundingClientRect();
  const zoom = readPaperZoom();
  return [(clientX - rect.left) / zoom, (clientY - rect.top) / zoom];
}

function lassoClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
  if (lassoClientPoints.length === 0) {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const [x, y] of lassoClientPoints) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  if (right - left < 4) {
    left -= 4;
    right += 4;
  }
  if (bottom - top < 4) {
    top -= 4;
    bottom += 4;
  }
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function overlapArea(a: DOMRect, b: { left: number; top: number; right: number; bottom: number }): number {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return w * h;
}

function bestLassoElement(root: HTMLElement, selector: string, box: { left: number; top: number; right: number; bottom: number }) {
  let best: { el: HTMLElement; area: number } | null = null;
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(selector))) {
    const area = overlapArea(el.getBoundingClientRect(), box);
    if (area <= 0) continue;
    if (!best || area > best.area) best = { el, area };
  }
  return best?.el ?? null;
}

function resolveLassoSelection(): PaperLassoSelection | null {
  const content = contentRef.value;
  if (!content) return null;
  const box = lassoClientRect();
  const optionEl = bestLassoElement(content, '[data-option]', box);
  if (optionEl) {
    const itemContainer = optionEl.closest<HTMLElement>('[data-item]') ?? optionEl.closest<HTMLElement>('[data-question-id]');
    const itemId = itemContainer?.dataset.item ?? itemContainer?.dataset.questionId;
    const optionKey = optionEl.dataset.option ?? '';
    const text = (optionEl.textContent ?? '').trim();
    return {
      kind: 'option',
      anchorBlockId: `${itemId ?? 'item'}:${optionKey}`.slice(0, 120),
      ...(itemId ? { itemId } : {}),
      ...(optionKey ? { optionKey } : {}),
      text,
    };
  }
  const cueEl = bestLassoElement(content, '[data-cue-id]', box);
  if (cueEl) {
    const cueId = cueEl.dataset.cueId ?? '';
    return {
      kind: 'sentence',
      anchorBlockId: cueId.slice(0, 120),
      sentenceId: cueId,
      cueId,
      text: (cueEl.textContent ?? '').trim(),
    };
  }
  const wordEls = Array.from(content.querySelectorAll<HTMLElement>('[data-word]')).filter(
    (el) => overlapArea(el.getBoundingClientRect(), box) > 0,
  );
  const sentenceEl = bestLassoElement(content, '[data-sent-id]', box);
  if (sentenceEl) {
    const sentenceId = sentenceEl.dataset.sentId ?? '';
    const paragraphId = sentenceEl.closest<HTMLElement>('[data-paragraph-id]')?.dataset.paragraphId;
    const singleWord =
      wordEls.length === 1 && wordEls[0].closest('[data-sent-id]') === sentenceEl
        ? (wordEls[0].textContent ?? '').trim()
        : '';
    return {
      kind: singleWord ? 'word' : 'sentence',
      anchorBlockId: (singleWord ? `${sentenceId}#w` : sentenceId).slice(0, 120),
      sentenceId,
      ...(paragraphId ? { paragraphId } : {}),
      text: singleWord || (sentenceEl.textContent ?? '').trim(),
    };
  }
  const paragraphEl = bestLassoElement(content, '[data-paragraph-id]', box);
  if (paragraphEl) {
    const paragraphId = paragraphEl.dataset.paragraphId ?? '';
    return {
      kind: 'sentence',
      anchorBlockId: paragraphId.slice(0, 120),
      paragraphId,
      text: (paragraphEl.textContent ?? '').trim(),
    };
  }
  const questionEl = bestLassoElement(content, '[data-question-id]', box);
  if (questionEl) {
    const itemId = questionEl.dataset.questionId ?? '';
    return {
      kind: 'sentence',
      anchorBlockId: `q:${itemId}`.slice(0, 120),
      itemId,
      text: (questionEl.textContent ?? '').trim(),
    };
  }
  const selected = typeof window !== 'undefined' ? window.getSelection()?.toString().trim() : '';
  if (selected) {
    return {
      kind: 'sentence',
      anchorBlockId: 'selection',
      text: selected.slice(0, 400),
    };
  }
  return null;
}

function resetLassoState(): void {
  lassoPointerId = null;
  lassoClientPoints = [];
  lassoPoints.value = [];
}

function handleLassoPointerDown(event: PointerEvent): void {
  if (!props.lassoActive) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  lassoPointerId = event.pointerId;
  lassoClientPoints = [[event.clientX, event.clientY]];
  lassoPoints.value = [toLassoLocal(event.clientX, event.clientY)];
  try {
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  } catch {
    // Pointer capture is best-effort on older WebViews.
  }
}

function handleLassoPointerMove(event: PointerEvent): void {
  if (lassoPointerId === null || event.pointerId !== lassoPointerId) return;
  const last = lassoClientPoints[lassoClientPoints.length - 1];
  if (last && Math.hypot(event.clientX - last[0], event.clientY - last[1]) < 2) return;
  lassoClientPoints.push([event.clientX, event.clientY]);
  lassoPoints.value = [...lassoPoints.value, toLassoLocal(event.clientX, event.clientY)];
}

function handleLassoPointerUp(event: PointerEvent): void {
  if (lassoPointerId === null || event.pointerId !== lassoPointerId) return;
  lassoClientPoints.push([event.clientX, event.clientY]);
  lassoPoints.value = [...lassoPoints.value, toLassoLocal(event.clientX, event.clientY)];
  try {
    if ((event.currentTarget as HTMLElement).hasPointerCapture?.(event.pointerId)) {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    }
  } catch {
    // ignore
  }
  const payload = resolveLassoSelection();
  resetLassoState();
  if (payload) emit('lassoSelect', payload);
}

function handleLassoPointerCancel(): void {
  resetLassoState();
}

function isWritingNow(): boolean {
  if (props.readonly) return false;
  return penActive.value || nowMs() - lastPenAt < 2500;
}

defineExpose({
  isWritingNow,
  refreshInk: () => renderer.invalidate(),
  getMotionEl: () => motionLayerRef.value,
  getRootEl: () => rootRef.value,
  getSurfaceEl: () => surfaceRef.value,
});

function setMode(next: 'browse' | 'write'): void {
  if (next === 'write' && props.readonly) return;
  if (mode.value === next) return;
  cancelInteraction();
  mode.value = next;
}

function setTool(next: DrawingTool): void {
  if (props.readonly) return;
  if (tool.value === next && mode.value === 'write') return;
  cancelInteraction();
  tool.value = next;
  mode.value = 'write';
}

function undo(): void {
  if (props.readonly) return;
  cancelInteraction();
  const strokes = displayedStrokes.value;
  if (strokes.length === 0) return;
  const removed = strokes[strokes.length - 1];
  pushRedo(currentPage.value, [removed]);
  applyPageStrokes(strokes.slice(0, -1), true);
  if (!isControlled.value) void store.deleteStrokes([removed.strokeId]);
}

function redo(): void {
  if (props.readonly) return;
  cancelInteraction();
  const restored = popRedo(currentPage.value);
  if (!restored) return;
  applyPageStrokes([...displayedStrokes.value, restored], true);
  if (!isControlled.value) void store.saveStroke(restored);
}

function clearCurrentPage(): void {
  if (props.readonly) return;
  cancelInteraction();
  const removed = displayedStrokes.value.slice();
  if (removed.length === 0) return;
  clearRedo(currentPage.value);
  applyPageStrokes([], true);
  if (!isControlled.value) void store.deleteStrokes(removed.map((stroke) => stroke.strokeId));
}

async function restoreFromStore(): Promise<void> {
  cancelInteraction();
  overrideStrokes.value = null;
  if (isControlled.value) {
    store.allStrokes.value = [];
    syncControlledPage(true);
    renderer.setCommitted(displayedStrokes.value);
    return;
  }
  controlledStrokes.value = [];
  lastIncomingElements = [];
  if (await store.load()) emit('inkRestored', store.allStrokes.value);
}

watch(
  displayedStrokes,
  (strokes) => {
    renderer.setCommitted(strokes);
  },
  { immediate: true },
);

function playPaperMotion(kind: 'forward' | 'backward' | 'article'): void {
  motion.value = kind;
  const reduceMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) return;
  void nextTick(() => {
    const layer = motionLayerRef.value;
    if (!layer) return;
    layer.classList.remove('is-turning');
    void layer.offsetWidth;
    layer.classList.add('is-turning');
    if (motionTimer !== null) window.clearTimeout(motionTimer);
    motionTimer = window.setTimeout(() => {
      layer.classList.remove('is-turning');
      motionTimer = null;
    }, 260);
  });
}

watch(
  () => [props.pageNo, props.anchorId] as const,
  (next, previous) => {
    if (!previous) return;
    const pageChanged = next[0] !== previous[0];
    const anchorChanged = next[1] !== previous[1];
    if (!pageChanged && !anchorChanged) return;
    gestures.resetView();
    if (anchorChanged) {
      playPaperMotion('article');
    } else {
      const nextPage = Number(next[0]) || 1;
      const previousPage = Number(previous[0]) || 1;
      playPaperMotion(nextPage >= previousPage ? 'forward' : 'backward');
    }
  },
);

watch(currentPage, () => {
  cancelInteraction();
  overrideStrokes.value = null;
  if (isControlled.value) syncControlledPage(true);
  renderer.setCommitted(displayedStrokes.value);
  if (!props.writing) {
    void nextTick(() => refreshBlocks(true));
  }
});

watch(
  () => props.ink,
  (ink) => {
    if (!isControlled.value) return;
    if (ink === undefined) {
      controlledStrokes.value = [];
      lastIncomingElements = [];
      overrideStrokes.value = null;
      renderer.setCommitted(displayedStrokes.value);
      return;
    }
    if (syncControlledPage(false)) renderer.setCommitted(displayedStrokes.value);
  },
);

watch(isControlled, () => {
  redoByPage.value = {};
  void restoreFromStore();
});

watch(
  () => [props.attemptId, props.anchorId, props.writing] as const,
  () => {
    redoByPage.value = {};
    void restoreFromStore();
  },
);

watch(paperDark, () => {
  renderer.invalidate();
});

watch(
  () => props.readonly,
  (readonly) => {
    if (readonly) cancelInteraction();
  },
);

watch(inputMode, () => {
  cancelInteraction();
});

watch(writingLines, async () => {
  await nextTick();
  gestures.refreshLayout();
  renderer.invalidate();
});

watch(
  () => [lineSpacingPx.value, props.writing] as const,
  async () => {
    cancelInteraction();
    measureWritingViewport();
    bindWritingObservers();
    await nextTick();
    gestures.resetView();
    gestures.refreshLayout();
    renderer.invalidate();
  },
);

function invalidateActiveRect(): void {
  activeRect = null;
}

function scheduleWritingMeasure(): void {
  if (!props.writing || writingMeasureRaf) return;
  if (typeof requestAnimationFrame !== 'function') {
    measureWritingViewport();
    return;
  }
  writingMeasureRaf = requestAnimationFrame(() => {
    writingMeasureRaf = 0;
    measureWritingViewport();
  });
}

function handleWritingViewportResize(): void {
  scheduleWritingMeasure();
}

function bindWritingObservers(): void {
  if (!props.writing) return;
  const root = rootRef.value;
  if (!root) return;
  if (typeof ResizeObserver !== 'undefined') {
    if (!viewportResizeObserver) {
      viewportResizeObserver = new ResizeObserver(() => scheduleWritingMeasure());
    }
    viewportResizeObserver.disconnect();
    observedAncestors = [];
    let node: Element | null = root;
    for (let depth = 0; node && depth < 6; depth += 1) {
      observedAncestors.push(node);
      viewportResizeObserver.observe(node);
      node = node.parentElement;
    }
  }
  if (typeof MutationObserver !== 'undefined') {
    ancestorMutationObserver?.disconnect();
    ancestorMutationObserver = new MutationObserver(() => scheduleWritingMeasure());
    for (const node of observedAncestors) {
      ancestorMutationObserver.observe(node, {
        attributes: true,
        attributeFilter: ['style', 'class'],
      });
    }
  }
}

onMounted(() => {
  window.addEventListener('pointerup', handlePointerUp, true);
  window.addEventListener('pointercancel', handlePointerCancel, true);
  window.addEventListener('scroll', invalidateActiveRect, true);
  window.addEventListener('resize', handleWritingViewportResize);
  window.addEventListener('orientationchange', handleWritingViewportResize);
  window.visualViewport?.addEventListener('resize', handleWritingViewportResize);
  surfaceRef.value?.addEventListener('scroll', invalidateActiveRect, { passive: true });
  if (typeof ResizeObserver !== 'undefined') {
    blockResizeObserver = new ResizeObserver(() => scheduleBlockRefresh());
    syncBlockObservation();
  }
  if (typeof MutationObserver !== 'undefined' && contentRef.value) {
    contentMutationObserver = new MutationObserver(() => {
      blockWordsCache = new WeakMap();
      scheduleBlockRefresh();
    });
    contentMutationObserver.observe(contentRef.value, { childList: true, subtree: true });
  }
  collectBlocks();
  measureWritingViewport();
  bindWritingObservers();
  renderer.start();
  gestures.refreshLayout();
  void restoreFromStore();
});

onUpdated(() => {
  if (!props.writing) scheduleBlockRefresh();
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerup', handlePointerUp, true);
  window.removeEventListener('pointercancel', handlePointerCancel, true);
  window.removeEventListener('scroll', invalidateActiveRect, true);
  window.removeEventListener('resize', handleWritingViewportResize);
  window.removeEventListener('orientationchange', handleWritingViewportResize);
  window.visualViewport?.removeEventListener('resize', handleWritingViewportResize);
  surfaceRef.value?.removeEventListener('scroll', invalidateActiveRect);
  viewportResizeObserver?.disconnect();
  viewportResizeObserver = null;
  ancestorMutationObserver?.disconnect();
  ancestorMutationObserver = null;
  observedAncestors = [];
  blockResizeObserver?.disconnect();
  blockResizeObserver = null;
  contentMutationObserver?.disconnect();
  contentMutationObserver = null;
  observedBlockEls.clear();
  blockWordsCache = new WeakMap();
  if (blockRefreshRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(blockRefreshRaf);
  }
  blockRefreshRaf = 0;
  if (writingMeasureRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(writingMeasureRaf);
  }
  writingMeasureRaf = 0;
  if (motionTimer !== null) window.clearTimeout(motionTimer);
  cancelInteraction();
  renderer.dispose();
});
</script>

<template>
  <section
    ref="rootRef"
    class="paper-page"
    :class="{ 'paper-page--writing': writing, 'paper-page--readonly': readonly }"
    :style="rootStyle"
    :data-paper-page="writing ? 'writing' : 'paper'"
    :data-paper-line-spacing="lineSpacingAttr"
    :data-paper-ink-space="inkSpaceAttr"
  >
    <div class="paper-page__toolbar-wrap">
      <div
        class="paper-page__toolbar"
        role="toolbar"
        aria-label="纸面书写工具"
        data-paper-toolbar
        :class="{ 'is-collapsed': collapsed }"
      >
        <button
          type="button"
          class="paper-page__btn paper-page__toggle"
          :title="collapsed ? '展开书写工具栏' : '收起书写工具栏'"
          :aria-label="collapsed ? '展开书写工具栏' : '收起书写工具栏'"
          :aria-expanded="!collapsed"
          @click="collapsed = !collapsed"
        >
          <ChevronDown v-if="collapsed" class="h-4 w-4" aria-hidden="true" />
          <ChevronUp v-else class="h-4 w-4" aria-hidden="true" />
          <span v-if="collapsed">工具</span>
        </button>

        <template v-if="!collapsed">
          <div class="paper-page__group" role="group" aria-label="书写模式">
            <button
              type="button"
              class="paper-page__seg"
              :aria-pressed="effectiveMode === 'browse'"
              @click="setMode('browse')"
            >
              <Eye class="h-3.5 w-3.5" aria-hidden="true" />
              浏览
            </button>
            <button
              type="button"
              class="paper-page__seg"
              :aria-pressed="effectiveMode === 'write'"
              :disabled="readonly"
              @click="setMode('write')"
            >
              <PenTool class="h-3.5 w-3.5" aria-hidden="true" />
              落笔
            </button>
          </div>

          <div class="paper-page__group" role="group" aria-label="笔工具">
            <button
              type="button"
              class="paper-page__seg paper-page__seg--black"
              :aria-pressed="tool === 'pen'"
              aria-label="钢笔"
              :title="paperDark ? '浅墨笔' : '黑笔'"
              data-pen="black"
              :disabled="readonly"
              @click="setTool('pen')"
            >
              <PenTool class="h-3.5 w-3.5" aria-hidden="true" />
              {{ paperDark ? '墨笔' : '黑笔' }}
            </button>
            <button
              type="button"
              class="paper-page__seg paper-page__seg--red"
              :aria-pressed="tool === 'red_pen'"
              aria-label="红笔"
              title="红笔"
              data-pen="red"
              :disabled="readonly"
              @click="setTool('red_pen')"
            >
              <PenTool class="h-3.5 w-3.5" aria-hidden="true" />
              红笔
            </button>
            <button
              type="button"
              class="paper-page__seg"
              :aria-pressed="tool === 'highlighter'"
              aria-label="荧光笔"
              title="荧光笔"
              :disabled="readonly"
              @click="setTool('highlighter')"
            >
              <Highlighter class="h-3.5 w-3.5" aria-hidden="true" />
              荧光
            </button>
            <button
              type="button"
              class="paper-page__seg"
              :aria-pressed="tool === 'eraser'"
              aria-label="整笔橡皮"
              title="整笔橡皮"
              :disabled="readonly"
              @click="setTool('eraser')"
            >
              <Eraser class="h-3.5 w-3.5" aria-hidden="true" />
              橡皮
            </button>
          </div>

          <label class="paper-page__width" title="笔粗">
            <span>笔粗</span>
            <select
              v-model="widthPreset"
              class="paper-page__select paper-page__select--width"
              aria-label="笔粗"
              :disabled="readonly"
            >
              <option value="thin">细</option>
              <option value="medium">中</option>
              <option value="thick">粗</option>
            </select>
          </label>

          <button
            type="button"
            class="paper-page__icon-btn"
            title="撤销"
            aria-label="撤销"
            :disabled="readonly || displayedStrokes.length === 0"
            @click="undo"
          >
            <Undo2 class="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="paper-page__icon-btn"
            title="重做"
            aria-label="重做"
            :disabled="readonly || redoForCurrent.length === 0"
            @click="redo"
          >
            <Redo2 class="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="paper-page__icon-btn"
            title="清空本页"
            aria-label="清空本页"
            :disabled="readonly || displayedStrokes.length === 0"
            @click="clearCurrentPage"
          >
            <Trash2 class="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <select v-model="inputMode" class="paper-page__select" aria-label="书写方式" :disabled="readonly">
            <option value="auto">自动（笔写指滑）</option>
            <option value="pen_only">仅笔防误触</option>
            <option value="touch_and_mouse">笔+手指/鼠标</option>
          </select>
        </template>
        <span
          class="paper-page__input-kind"
          :data-paper-input-kind="lastInputKind"
          :title="`当前输入：${inputKindLabel}`"
        >{{ inputKindLabel }}</span>
      </div>
    </div>

    <div
      ref="surfaceRef"
      class="paper-page__sheet"
      :class="{
        'paper-page__sheet--writing': writing,
        'is-write-mode': effectiveMode === 'write',
        'is-touch-draw': effectiveMode === 'write' && inputMode === 'touch_and_mouse',
        'is-pen-only': inputMode === 'pen_only',
        'is-eraser': tool === 'eraser',
        'is-pen-active': penActive,
        'is-pinching': pinching,
        'is-zoomed': zoomed,
      }"
      :data-paper-motion="motion"
      :data-paper-line-spacing="lineSpacingAttr"
      :data-paper-ink-space="inkSpaceAttr"
      data-paper-surface
      @pointerdown.capture="handlePointerDown"
      @pointermove="handlePointerMove"
      @pointerup="handlePointerUp"
      @pointercancel="handlePointerCancel"
      @touchstart.capture="handleTouchSignal"
      @touchmove.capture="handleTouchSignal"
      @touchend.capture="handleTouchSignal"
      @touchcancel.capture="handleTouchSignal"
    :inert="!isControlled && store.loading.value"
    @lostpointercapture.self="handlePointerCancel"
      @click.capture="handleClickCapture"
    >
      <div v-if="readonly" class="paper-page__badge" data-paper-readonly>{{ readonlyLabel }}</div>
      <div ref="sizerRef" class="paper-page__sizer">
        <div ref="stageRef" class="paper-page__zoom-stage">
          <div
            v-if="usingLineUnit"
            class="paper-page__lines"
            data-paper-lines
            aria-hidden="true"
          ></div>
          <div ref="motionLayerRef" class="paper-page__motion">
            <div ref="contentRef" class="paper-page__content">
              <slot />
            </div>
            <canvas
              ref="canvasRef"
              class="paper-page__canvas"
              data-paper-canvas
              aria-hidden="true"
            ></canvas>
            <div class="paper-page__ai-layer" data-paper-ai-layer>
              <slot name="ai-overlay" />
            </div>
            <div
              v-if="lassoActive"
              class="paper-page__lasso-layer"
              data-paper-lasso-layer
              @pointerdown.stop.prevent="handleLassoPointerDown"
              @pointermove.stop.prevent="handleLassoPointerMove"
              @pointerup.stop.prevent="handleLassoPointerUp"
              @pointercancel.stop.prevent="handleLassoPointerCancel"
            >
              <svg class="paper-page__lasso-svg" aria-hidden="true">
                <polyline :points="lassoPolyline" />
              </svg>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="paper-page__status">
      <span>{{ statusText }}</span>
    </div>
  </section>
</template>

<style scoped src="./paper-page.css"></style>
