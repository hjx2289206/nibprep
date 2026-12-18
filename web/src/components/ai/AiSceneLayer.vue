<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type {
  AiSemanticAnchor,
  AiTeachingOverlay,
  AiTeachingScene,
} from '../../api/ai';
import {
  computeAnnotationLayout,
  sampleInkOccupancyFromCanvas,
  type LayoutRect,
  type OverlayLayoutInput,
} from './annotationLayout';

const props = withDefaults(
  defineProps<{
    scene?: AiTeachingScene | null;
    stepNo?: number | null;
  }>(),
  { scene: null, stepNo: null },
);

const emit = defineEmits<{
  'docked-notes': [notes: string[]];
}>();

interface RectShape {
  x: number;
  y: number;
  w: number;
  h: number;
}

type SemanticOverlapKind = 'correct' | 'wrong' | 'evidence' | 'selected';

interface RenderedOverlay {
  key: string;
  op: AiTeachingOverlay['op'];
  rects: RectShape[];
  from?: RectShape;
  to?: RectShape;
  label?: string;
  quote?: string;
  tone?: 'warm_evidence' | 'ai_focus';
  evidenceOverlap?: boolean;
  semanticOverlap?: SemanticOverlapKind;
  dashed?: boolean;
  layoutKind: OverlayLayoutInput['kind'];
}

const rootRef = ref<HTMLElement | null>(null);
const overlayTick = ref(0);
const writingPaused = ref(false);
let resizeObserver: ResizeObserver | null = null;
let mutationObserver: MutationObserver | null = null;
let raf = 0;
let pendingScene = false;
let writingTimer: ReturnType<typeof setTimeout> | null = null;
let paperSurfaceBound: HTMLElement | null = null;
let lastDockedSignature = '';

const currentStep = computed(() => {
  const scene = props.scene;
  if (!scene || !scene.steps.length) return null;
  const ordered = [...scene.steps].sort((a, b) => a.stepNo - b.stepNo);
  if (props.stepNo !== null && props.stepNo !== undefined) {
    return ordered.find((step) => step.stepNo === props.stepNo) ?? ordered[0];
  }
  return ordered[0];
});

function cssEscape(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&');
}

function getMotionEl(): HTMLElement | null {
  return rootRef.value?.closest<HTMLElement>('.paper-page__motion') ?? null;
}

function getContentEl(motion: HTMLElement | null): HTMLElement | null {
  return motion?.querySelector<HTMLElement>('.paper-page__content') ?? null;
}

function readZoom(motion: HTMLElement): number {
  const sheet = motion.closest<HTMLElement>('[data-paper-surface]');
  const raw = Number(sheet?.dataset.paperZoom ?? 1);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

function toLocalRect(el: Element, motion: HTMLElement, zoom: number): RectShape | null {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const base = motion.getBoundingClientRect();
  return {
    x: (rect.left - base.left) / zoom,
    y: (rect.top - base.top) / zoom,
    w: rect.width / zoom,
    h: rect.height / zoom,
  };
}

function rectForSelector(
  content: HTMLElement,
  selector: string,
  motion: HTMLElement,
  zoom: number,
): RectShape | null {
  try {
    const el = content.querySelector<HTMLElement>(selector);
    return el ? toLocalRect(el, motion, zoom) : null;
  } catch {
    return null;
  }
}

function findAllTextNodes(root: HTMLElement): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    if (current.textContent && current.textContent.trim()) nodes.push(current as Text);
    current = walker.nextNode();
  }
  return nodes;
}

interface BoxLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

function clientRectsToLocal(
  rawRects: ArrayLike<BoxLike>,
  motion: HTMLElement,
  zoom: number,
): RectShape[] {
  if (!rawRects || rawRects.length === 0) return [];
  const base = motion.getBoundingClientRect();
  const lines: RectShape[] = [];
  for (let i = 0; i < rawRects.length; i++) {
    const rect = rawRects[i];
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    const local: RectShape = {
      x: (rect.left - base.left) / zoom,
      y: (rect.top - base.top) / zoom,
      w: rect.width / zoom,
      h: rect.height / zoom,
    };
    // Merge fragments on the same visual line (Range.getClientRects returns per line).
    const sameLine = lines.find(
      (line) => Math.abs(line.y - local.y) <= 2 && Math.abs(line.h - local.h) <= 3,
    );
    if (sameLine) {
      const right = Math.max(sameLine.x + sameLine.w, local.x + local.w);
      sameLine.x = Math.min(sameLine.x, local.x);
      sameLine.w = right - sameLine.x;
    } else {
      lines.push(local);
    }
    if (lines.length >= 24) break;
  }
  return lines;
}

function rangeRectsForQuote(
  scope: Element,
  quote: string,
  motion: HTMLElement,
  zoom: number,
): RectShape[] {
  const target = quote.trim().toLowerCase();
  if (!target) return [];
  const nodes = findAllTextNodes(scope as HTMLElement);
  for (const node of nodes) {
    const text = (node.textContent ?? '').toLowerCase();
    const index = text.indexOf(target);
    if (index < 0) continue;
    const range = document.createRange();
    range.setStart(node, index);
    range.setEnd(node, index + target.length);
    // Per-line precise rects (reject one giant block) via getClientRects().
    const rects = clientRectsToLocal(range.getClientRects(), motion, zoom);
    if (rects.length > 0) return rects;
    const fallback = range.getBoundingClientRect();
    if (fallback.width > 0 && fallback.height > 0) {
      return clientRectsToLocal([fallback], motion, zoom);
    }
  }
  return [];
}

function elementRects(el: Element, motion: HTMLElement, zoom: number): RectShape[] {
  const rects = clientRectsToLocal(el.getClientRects(), motion, zoom);
  if (rects.length > 0) return rects;
  const single = toLocalRect(el, motion, zoom);
  return single ? [single] : [];
}

function inkBoxRect(anchor: AiSemanticAnchor, content: HTMLElement): RectShape | null {
  if (anchor.kind !== 'ink_box') return null;
  // Local geometry approximation; the actual writing coordinates stay on-device.
  const base =
    anchor.unit === 'line_100'
      ? 0.36
      : Math.max(0.5, Math.min(1.5, content.offsetWidth / 1000 || 1));
  const x = Number(anchor.x ?? 0);
  const y = Number(anchor.y ?? 0);
  const w = Number(anchor.w ?? 0);
  const h = Number(anchor.h ?? 0);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(w > 0) || !(h > 0)) return null;
  return {
    x: x * base,
    y: y * base,
    w: Math.max(4, w * base),
    h: Math.max(4, h * base),
  };
}

function anchorRects(
  content: HTMLElement,
  anchor: AiSemanticAnchor,
  motion: HTMLElement,
  zoom: number,
): RectShape[] {
  if (anchor.kind === 'paragraph' && anchor.paragraphId) {
    const el = content.querySelector<HTMLElement>(
      `[data-paragraph-id="${cssEscape(anchor.paragraphId)}"]`,
    );
    return el ? elementRects(el, motion, zoom) : [];
  }
  if (anchor.kind === 'sentence' && anchor.sentenceId) {
    const el =
      content.querySelector<HTMLElement>(`[data-sent-id="${cssEscape(anchor.sentenceId)}"]`) ??
      content.querySelector<HTMLElement>(`[data-cue-id="${cssEscape(anchor.sentenceId)}"]`);
    if (!el) return [];
    if (anchor.quote) {
      const quoteRects = rangeRectsForQuote(el, anchor.quote, motion, zoom);
      if (quoteRects.length) return quoteRects;
    }
    return elementRects(el, motion, zoom);
  }
  if (anchor.kind === 'cue' && anchor.cueId) {
    const el = content.querySelector<HTMLElement>(`[data-cue-id="${cssEscape(anchor.cueId)}"]`);
    return el ? elementRects(el, motion, zoom) : [];
  }
  if (anchor.kind === 'option' && anchor.itemId && anchor.optionKey) {
    const el = content.querySelector<HTMLElement>(
      `[data-item="${cssEscape(anchor.itemId)}"] [data-option="${cssEscape(anchor.optionKey)}"]`,
    );
    return el ? elementRects(el, motion, zoom) : [];
  }
  if (anchor.kind === 'option_span' && anchor.itemId && anchor.optionKey) {
    const optionEl = content.querySelector<HTMLElement>(
      `[data-item="${cssEscape(anchor.itemId)}"] [data-option="${cssEscape(anchor.optionKey)}"]`,
    );
    if (!optionEl) return [];
    if (anchor.quote) {
      const quoteRects = rangeRectsForQuote(optionEl, anchor.quote, motion, zoom);
      if (quoteRects.length) return quoteRects;
    }
    return elementRects(optionEl, motion, zoom);
  }
  if (anchor.kind === 'text_span') {
    const sentenceEl = anchor.sentenceId
      ? content.querySelector<HTMLElement>(`[data-sent-id="${cssEscape(anchor.sentenceId)}"]`)
      : null;
    if (anchor.quote) {
      const quoteRects = rangeRectsForQuote(sentenceEl ?? content, anchor.quote, motion, zoom);
      if (quoteRects.length) return quoteRects;
    }
    if (sentenceEl) return elementRects(sentenceEl, motion, zoom);
  }
  if (anchor.kind === 'ink_box') {
    const rect = inkBoxRect(anchor, content);
    return rect ? [rect] : [];
  }
  return [];
}

function resolveAnchorElement(anchor: AiSemanticAnchor, content: HTMLElement): HTMLElement | null {
  try {
    if (anchor.kind === 'paragraph' && anchor.paragraphId) {
      return content.querySelector<HTMLElement>(`[data-para-id="${cssEscape(anchor.paragraphId)}"]`);
    }
    if (anchor.kind === 'sentence' && anchor.sentenceId) {
      return content.querySelector<HTMLElement>(`[data-sent-id="${cssEscape(anchor.sentenceId)}"]`);
    }
    if (anchor.kind === 'cue' && anchor.cueId) {
      return content.querySelector<HTMLElement>(`[data-cue-id="${cssEscape(anchor.cueId)}"]`);
    }
    if ((anchor.kind === 'option' || anchor.kind === 'option_span') && anchor.itemId && anchor.optionKey) {
      return content.querySelector<HTMLElement>(
        `[data-item="${cssEscape(anchor.itemId)}"] [data-option="${cssEscape(anchor.optionKey)}"]`,
      );
    }
    if (anchor.kind === 'text_span' && anchor.sentenceId) {
      return content.querySelector<HTMLElement>(`[data-sent-id="${cssEscape(anchor.sentenceId)}"]`);
    }
  } catch {
    return null;
  }
  return null;
}

function classifyElementSemanticState(el: HTMLElement | null): SemanticOverlapKind | null {
  if (!el) return null;
  if (el.matches('.is-correct') || el.closest('.paper-option.is-correct, .paper-blank.is-correct')) {
    return 'correct';
  }
  if (el.matches('.is-wrong') || el.closest('.paper-option.is-wrong, .paper-blank.is-wrong')) {
    return 'wrong';
  }
  if (
    el.matches('.evidence-sentence, .kw-highlight, .listen-cue.is-evidence, .listen-cue.is-active') ||
    el.closest('.evidence-sentence, .kw-highlight, .listen-cue.is-evidence, .listen-cue.is-active') ||
    el.querySelector('.evidence-sentence') !== null
  ) {
    return 'evidence';
  }
  if (el.matches('[aria-pressed="true"]') || el.closest('.paper-option[aria-pressed="true"]')) {
    return 'selected';
  }
  return null;
}

function detectSemanticOverlap(anchor: AiSemanticAnchor, content: HTMLElement): SemanticOverlapKind | null {
  return classifyElementSemanticState(resolveAnchorElement(anchor, content));
}

function connectArrowPath(from: RectShape, to: RectShape, maxWidth: number): string {
  const fromRight = from.x + from.w;
  const toRight = to.x + to.w;
  const fromMidY = from.y + from.h / 2;
  const toMidY = to.y + to.h / 2;
  const desiredChannel = Math.max(fromRight, toRight) + 16;
  const clampedChannel = Math.min(Math.max(8, desiredChannel), Math.max(12, maxWidth - 8));
  const endX = Math.min(toRight + 2, clampedChannel);
  return `M ${fromRight} ${fromMidY} L ${clampedChannel} ${fromMidY} L ${clampedChannel} ${toMidY} L ${endX} ${toMidY}`;
}

const overlayItems = computed<RenderedOverlay[]>(() => {
  void overlayTick.value;
  const step = currentStep.value;
  if (!step || writingPaused.value) return [];
  const motion = getMotionEl();
  const content = getContentEl(motion);
  if (!motion || !content) return [];
  const zoom = readZoom(motion);
  const out: RenderedOverlay[] = [];
  step.overlays.forEach((overlay, index) => {
    const key = `${step.stepNo}-${index}-${overlay.op}`;
    if (overlay.op === 'audio_cue_mark') {
      const el = content.querySelector<HTMLElement>(
        `[data-cue-id="${cssEscape(overlay.cueId)}"]`,
      );
      const rects = el ? elementRects(el, motion, zoom) : [];
      if (rects.length) {
        const semanticOverlap = classifyElementSemanticState(el) ?? undefined;
        out.push({
          key,
          op: overlay.op,
          rects,
          label: overlay.phenomenon ? `辨音：${overlay.phenomenon}` : undefined,
          ...(semanticOverlap ? { semanticOverlap } : {}),
          layoutKind: 'cue',
        });
      }
      return;
    }
    if (overlay.op === 'connect_arrow') {
      const fromRects = anchorRects(content, overlay.from, motion, zoom);
      const toRects = anchorRects(content, overlay.to, motion, zoom);
      if (fromRects[0] && toRects[0]) {
        out.push({
          key,
          op: overlay.op,
          rects: [...fromRects, ...toRects],
          from: fromRects[0],
          to: toRects[0],
          label: overlay.label,
          dashed: overlay.style === 'dashed',
          layoutKind: 'arrow',
        });
      }
      return;
    }
    const rects = anchorRects(content, overlay.anchor, motion, zoom);
    if (!rects.length) return;
    const semanticOverlap = detectSemanticOverlap(overlay.anchor, content) ?? undefined;
    if (overlay.op === 'highlight_sentence') {
      const evidenceOverlap =
        (overlay.tone !== 'ai_focus' && semanticOverlap === 'evidence') ||
        semanticOverlap === 'correct' ||
        semanticOverlap === 'wrong' ||
        semanticOverlap === 'selected';
      out.push({
        key,
        op: overlay.op,
        rects,
        tone: overlay.tone ?? 'warm_evidence',
        ...(evidenceOverlap ? { evidenceOverlap: true } : {}),
        ...(semanticOverlap ? { semanticOverlap } : {}),
        layoutKind: 'highlight',
      });
    } else if (overlay.op === 'underline_span') {
      out.push({
        key,
        op: overlay.op,
        rects,
        label: overlay.label,
        ...(semanticOverlap ? { semanticOverlap } : {}),
        layoutKind: 'underline',
      });
    } else if (overlay.op === 'circle_span') {
      out.push({
        key,
        op: overlay.op,
        rects,
        label: overlay.label,
        ...(semanticOverlap ? { semanticOverlap } : {}),
        layoutKind: 'circle',
      });
    } else if (overlay.op === 'ai_span') {
      out.push({
        key,
        op: overlay.op,
        rects,
        quote: overlay.quote,
        label: overlay.tag ?? overlay.quote,
        ...(semanticOverlap ? { semanticOverlap } : {}),
        layoutKind: 'circle',
      });
    }
  });
  return out;
});

const layoutResult = computed(() => {
  void overlayTick.value;
  if (writingPaused.value) return computeAnnotationLayout({ width: 1, height: 1, overlays: [], inkBoxes: [] });
  const motion = getMotionEl();
  const content = getContentEl(motion);
  if (!motion || !content) return computeAnnotationLayout({ width: 1, height: 1, overlays: [], inkBoxes: [] });
  const width = Math.max(1, content.offsetWidth);
  const height = Math.max(1, content.offsetHeight);
  const overlayInputs: OverlayLayoutInput[] = overlayItems.value.map((item) => ({
    key: item.key,
    kind: item.layoutKind,
    rects: item.rects,
    from: item.from,
    to: item.to,
    label: item.label,
    quote: item.quote,
    dashed: item.dashed,
  }));
  // Local-only ink occupancy boxes from the on-device ink canvas.
  const canvas = motion.querySelector<HTMLCanvasElement>('canvas[data-paper-canvas], canvas.paper-page__canvas');
  const inkBoxes: LayoutRect[] = canvas ? sampleInkOccupancyFromCanvas(canvas, 32) : [];
  return computeAnnotationLayout({ width, height, overlays: overlayInputs, inkBoxes });
});

const svgWidth = computed(() => {
  void overlayTick.value;
  const content = getContentEl(getMotionEl());
  return content ? Math.max(1, content.offsetWidth) : 800;
});

const svgHeight = computed(() => {
  void overlayTick.value;
  const content = getContentEl(getMotionEl());
  return content ? Math.max(1, content.offsetHeight) : 600;
});

watch(
  () => layoutResult.value.docked,
  (docked) => {
    const signature = docked.join('\n');
    if (signature === lastDockedSignature) return;
    lastDockedSignature = signature;
    emit('docked-notes', [...docked]);
  },
  { immediate: true },
);

function scheduleMeasure(): void {
  if (pendingScene) return;
  pendingScene = true;
  const run = () => {
    pendingScene = false;
    overlayTick.value += 1;
  };
  if (typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(run);
  else run();
}

function bindObservers(): void {
  unbindObservers();
  const motion = getMotionEl();
  const content = getContentEl(motion);
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(scheduleMeasure);
    if (motion) resizeObserver.observe(motion);
    if (content) resizeObserver.observe(content);
  }
  if (typeof MutationObserver !== 'undefined' && content) {
    mutationObserver = new MutationObserver(scheduleMeasure);
    mutationObserver.observe(content, { childList: true, subtree: true, characterData: true, attributes: true });
  }
  bindWritingGuard();
}

function unbindObservers(): void {
  resizeObserver?.disconnect();
  resizeObserver = null;
  mutationObserver?.disconnect();
  mutationObserver = null;
  unbindWritingGuard();
}

function handlePaperPointerDown(event: PointerEvent): void {
  if (event.pointerType && event.pointerType !== 'pen') return;
  const target = event.target as HTMLElement | null;
  if (!target) return;
  const pageEl = paperSurfaceBound;
  if (!pageEl?.classList.contains('paper-page--writing')) return;
  writingPaused.value = true;
  if (writingTimer !== null) clearTimeout(writingTimer);
  writingTimer = setTimeout(() => {
    writingTimer = null;
    writingPaused.value = false;
    scheduleMeasure();
  }, 2500);
}

function bindWritingGuard(): void {
  unbindWritingGuard();
  const motion = getMotionEl();
  const pageEl = motion?.closest<HTMLElement>('.paper-page') ?? null;
  if (!pageEl) return;
  paperSurfaceBound = pageEl;
  pageEl.addEventListener('pointerdown', handlePaperPointerDown, true);
}

function unbindWritingGuard(): void {
  if (paperSurfaceBound) {
    paperSurfaceBound.removeEventListener('pointerdown', handlePaperPointerDown, true);
    paperSurfaceBound = null;
  }
  if (writingTimer !== null) {
    clearTimeout(writingTimer);
    writingTimer = null;
  }
}

function handleViewportChange(): void {
  scheduleMeasure();
}

watch(
  () => [props.scene?.sceneId, currentStep.value?.stepNo, currentStep.value?.overlays.length, writingPaused.value],
  async () => {
    await nextTick();
    scheduleMeasure();
  },
  { deep: false },
);

watch(
  () => props.scene,
  async () => {
    await nextTick();
    bindObservers();
    scheduleMeasure();
  },
  { deep: true },
);

onMounted(async () => {
  await nextTick();
  bindObservers();
  scheduleMeasure();
  window.addEventListener('resize', handleViewportChange);
  window.addEventListener('scroll', handleViewportChange, true);
  document.fonts?.ready.then(scheduleMeasure).catch(() => undefined);
});

onBeforeUnmount(() => {
  unbindObservers();
  window.removeEventListener('resize', handleViewportChange);
  window.removeEventListener('scroll', handleViewportChange, true);
  if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
});
</script>

<template>
  <div
    v-if="scene && currentStep && !writingPaused"
    ref="rootRef"
    class="paper-page__ai-layer"
    data-paper-ai-layer
    aria-hidden="true"
  >
    <template v-if="overlayItems.length">
      <svg
        v-if="overlayItems.some((item) => item.op === 'connect_arrow')"
        class="ai-layer-svg"
        :width="svgWidth"
        :height="svgHeight"
        :viewBox="`0 0 ${svgWidth} ${svgHeight}`"
      >
        <defs>
          <marker
            :id="`ai-arrow-${scene.sceneId}`"
            markerWidth="8"
            markerHeight="8"
            refX="6"
            refY="4"
            orient="auto"
          >
            <path d="M0,0 L8,4 L0,8 Z" class="ai-arrow-head" />
          </marker>
        </defs>
        <template v-for="item in overlayItems" :key="`${item.key}-svg`">
          <path
            v-if="item.op === 'connect_arrow' && item.from && item.to"
            :d="connectArrowPath(item.from, item.to, svgWidth)"
            class="ai-arrow-path"
            :class="{ 'is-dashed': item.dashed }"
            :marker-end="`url(#ai-arrow-${scene.sceneId})`"
          />
        </template>
      </svg>

      <template v-for="item in overlayItems" :key="item.key">
        <template v-if="item.op !== 'connect_arrow'">
          <template v-for="(rect, rectIndex) in item.rects" :key="`${item.key}-${rectIndex}`">
            <div
              v-if="item.op === 'highlight_sentence'"
              class="ai-overlay-rect ai-overlay-highlight"
              :class="[
                item.tone === 'ai_focus' ? 'is-ai-focus' : 'is-warm',
                { 'is-evidence-overlap': item.evidenceOverlap, 'is-semantic-overlap': Boolean(item.semanticOverlap) },
              ]"
              :data-semantic-overlap="item.semanticOverlap || undefined"
              :style="{
                left: `${rect.x}px`,
                top: `${rect.y}px`,
                width: `${rect.w}px`,
                height: `${rect.h}px`,
              }"
            ></div>
            <div
              v-else-if="item.op === 'underline_span' || item.op === 'circle_span' || item.op === 'ai_span'"
              class="ai-overlay-rect"
              :class="{
                'ai-overlay-underline': item.op === 'underline_span',
                'ai-overlay-circle': item.op === 'circle_span' || item.op === 'ai_span',
                'is-semantic-overlap': Boolean(item.semanticOverlap),
              }"
              :data-semantic-overlap="item.semanticOverlap || undefined"
              :style="{
                left: `${rect.x}px`,
                top: `${rect.y}px`,
                width: `${rect.w}px`,
                height: `${rect.h}px`,
              }"
            ></div>
            <div
              v-else-if="item.op === 'audio_cue_mark'"
              class="ai-overlay-rect ai-overlay-cue"
              :class="{ 'is-semantic-overlap': Boolean(item.semanticOverlap) }"
              :data-semantic-overlap="item.semanticOverlap || undefined"
              :style="{
                left: `${rect.x}px`,
                top: `${rect.y}px`,
                width: `${rect.w}px`,
                height: `${rect.h}px`,
              }"
            ></div>
          </template>
        </template>
      </template>

      <span
        v-for="label in layoutResult.labels"
        :key="`${label.key}-label`"
        class="ai-overlay-label"
        :class="`is-${label.placement}`"
        data-ai-overlay-label
        :style="{
          left: `${label.x}px`,
          top: `${label.y}px`,
          width: `${label.w}px`,
        }"
      >
        {{ label.text }}
      </span>
    </template>
  </div>
</template>

<style scoped>
.paper-page__ai-layer {
  position: absolute;
  inset: 0;
  z-index: 3;
  pointer-events: none;
  overflow: visible;
}

.ai-layer-svg {
  position: absolute;
  top: 0;
  left: 0;
  overflow: visible;
  pointer-events: none;
}

.ai-arrow-path {
  fill: none;
  stroke: var(--ai);
  stroke-width: 1.5;
}

.ai-arrow-path.is-dashed {
  stroke-dasharray: 5 4;
}

.ai-arrow-head {
  fill: var(--ai);
}

.ai-overlay-rect {
  position: absolute;
  box-sizing: border-box;
  border-radius: 3px;
}

/* Translucent tint so z-index: 3 AI overlays NEVER occlude underlying text or handwriting ink. */
.ai-overlay-highlight.is-warm {
  background: color-mix(in srgb, var(--evidence-bd) 20%, transparent);
  border-bottom: 1.5px solid var(--evidence-bd);
}

.ai-overlay-highlight.is-ai-focus {
  background: color-mix(in srgb, var(--ai) 11%, transparent);
  border-bottom: 1.5px solid var(--ai);
}

/* When the underlying option/sentence/cue already carries a native highlight
   (correct green, wrong red, selected gray, or system evidence yellow), AI
   renders only a non-occluding dashed indigo frame/underline so both remain crisp. */
.ai-overlay-highlight.is-evidence-overlap,
.ai-overlay-highlight.is-semantic-overlap {
  background: transparent;
  border: 0;
  border-bottom: 2px dashed var(--ai);
  border-radius: 3px;
}

.ai-overlay-highlight.is-semantic-overlap[data-semantic-overlap="correct"],
.ai-overlay-highlight.is-semantic-overlap[data-semantic-overlap="wrong"],
.ai-overlay-highlight.is-semantic-overlap[data-semantic-overlap="selected"] {
  border-bottom: 0;
  outline: 1.5px dashed color-mix(in srgb, var(--ai) 82%, transparent);
  outline-offset: 2px;
}

.ai-overlay-underline {
  border-bottom: 2px solid var(--ai);
}

.ai-overlay-underline.is-semantic-overlap {
  border-bottom-style: dashed;
}

.ai-overlay-circle {
  border: 1.5px dashed var(--ai);
  border-radius: 6px;
}

.ai-overlay-circle.is-semantic-overlap {
  border: 0;
  outline: 1.5px dashed var(--ai);
  outline-offset: 2px;
  border-radius: 6px;
}

.ai-overlay-cue {
  border-left: 2.5px solid var(--ai);
  background: color-mix(in srgb, var(--ai) 9%, transparent);
}

.ai-overlay-cue.is-semantic-overlap {
  background: transparent;
  border-left: 3px dashed var(--ai);
  outline: 1px dashed color-mix(in srgb, var(--ai) 55%, transparent);
  outline-offset: 1px;
}

.ai-overlay-label {
  position: absolute;
  box-sizing: border-box;
  height: 18px;
  padding: 0 0.35rem;
  border-radius: 999px;
  background: var(--ai);
  color: #fffdf7;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
  font-size: 10px;
  line-height: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
