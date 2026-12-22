<script setup lang="ts">
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from 'vue';
import {
  BookOpenText,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Flag,
  Lightbulb,
  List,
} from 'lucide-vue-next';
import type { KeywordMatch, PassageParagraph } from '@shared/textIndex';
import { getQuestionTypeSpec } from '@shared/questionTypes';
import PaperPage from '../PaperPage.vue';
import type { PaperLassoSelection } from '../paperTypes';
import PassageView from '../PassageView.vue';
import ReadingQuestionCard from '../ReadingQuestionCard.vue';
import PaperIconBtn from '../PaperIconBtn.vue';
import AiSceneLayer from '../ai/AiSceneLayer.vue';
import type { AiTeachingScene } from '../../api/ai';
import { useBlockPagination, type PaginationBlock } from '../../composables/useBlockPagination';
import type { ReadingQuestionView } from './readingTypes';

interface LookupPayload {
  word: string;
  sentence: string;
  sentenceId?: string;
  anchor: HTMLElement;
}

const props = defineProps<{
  attemptId: string;
  materialId: string;
  paragraphs: PassageParagraph[];
  questions: ReadingQuestionView[];
  activeIndex: number;
  activeQuestion: ReadingQuestionView | null;
  keywordMatches: KeywordMatch[];
  activeMatchIndex: number;
  evidenceSentenceIds: string[];
  userUnderlines: Record<string, Array<{ start: number; end: number }>>;
  isHintBusy: boolean;
  isCheckBusy: boolean;
  checkDisabled: boolean;
  checkLabel: string;
  unsureItemIds?: Record<string, boolean>;
  aiScene?: AiTeachingScene | null;
  aiStepNo?: number | null;
  lassoActive?: boolean;
}>();

const emit = defineEmits<{
  (e: 'choose', question: ReadingQuestionView, key: string): void;
  (e: 'focusQuestion', question: ReadingQuestionView): void;
  (e: 'stepQuestion', delta: number): void;
  (e: 'hint', question: ReadingQuestionView): void;
  (e: 'explain', question: ReadingQuestionView): void;
  (e: 'lookupWord', payload: LookupPayload): void;
  (e: 'toggleUnsure', question: ReadingQuestionView): void;
  (e: 'check'): void;
  (e: 'lassoSelect', payload: PaperLassoSelection): void;
  (e: 'docked-notes', notes: string[]): void;
}>();

interface MatchBlock extends PaginationBlock {
  kind: 'paragraph' | 'divider' | 'question';
  paragraph?: PassageParagraph;
  question?: ReadingQuestionView;
}

const MATCH_DOCK_RESERVED = 136;
const PAGE_BOTTOM_CHROME = 34;
const VIEWPORT_TOLERANCE = 80;
const BLOCK_GAP = 10;

const rootRef = ref<HTMLElement | null>(null);
const paperWrapRef = ref<HTMLElement | null>(null);
const paperRef = ref<HTMLElement | null>(null);
const paperPageRef = ref<InstanceType<typeof PaperPage> | null>(null);
const measureHostEl = ref<HTMLElement | null>(null);
const measureShadow = shallowRef<ShadowRoot | null>(null);
const measureHost = shallowRef<ParentNode | null>(null);
const measureTeleportTarget = computed<HTMLElement | null>(() =>
  measureShadow.value ? (measureShadow.value as unknown as HTMLElement) : null,
);

const pageIndex = ref(0);
const collapsed = ref(false);
const gridOpen = ref(false);
const struckLabels = ref<Record<string, boolean>>({});
const contentWidth = ref(0);
const contentTopAbs = ref(0);
const stableViewportHeight = ref(0);
const layoutReady = ref(false);

let viewportWidth = 0;
let pageTopBlockId: string | null = null;
let resizeObserver: ResizeObserver | null = null;
let shadowStyleObserver: MutationObserver | null = null;

const blocks = computed<MatchBlock[]>(() => {
  const out: MatchBlock[] = [];
  for (const para of props.paragraphs) {
    out.push({
      id: `para-${para.id}`,
      anchorId: para.id,
      kind: 'paragraph',
      paragraph: para,
    });
  }
  if (props.questions.length > 0) {
    out.push({
      id: 'match-questions-divider',
      kind: 'divider',
      keepWithNext: true,
    });
    for (const question of props.questions) {
      out.push({
        id: `q-${question.itemId}`,
        anchorId: question.itemId,
        kind: 'question',
        question,
      });
    }
  }
  return out;
});

const availableHeight = computed(() =>
  Math.max(
    240,
    stableViewportHeight.value - contentTopAbs.value - MATCH_DOCK_RESERVED - PAGE_BOTTOM_CHROME,
  ),
);

const pagination = useBlockPagination<MatchBlock>({
  blocks: () => blocks.value,
  measureHost,
  availableHeight: () => (layoutReady.value ? availableHeight.value : 0),
  gap: () => BLOCK_GAP,
  revision: () => [
    contentWidth.value,
    props.questions.map((q) => `${q.itemId}:${q.isChecked ? '1' : '0'}:${q.hintLevel ?? 0}`).join('|'),
    props.paragraphs.length,
  ],
  getHeight: () => 0,
  minFillRatio: 0.65,
  maxOverflowRatio: 0.12,
  debounceMs: 25,
});

const pages = pagination.pages;
const pageCount = pagination.pageCount;
const pagesReady = pagination.ready;
const currentPage = computed(() => pages.value[Math.min(pageIndex.value, pages.value.length - 1)] ?? pages.value[0]);

const assignments = computed<Record<string, number[]>>(() => {
  const map: Record<string, number[]> = {};
  for (const question of props.questions) {
    const answer = question.draftAnswer;
    if (!answer) continue;
    (map[answer] ??= []).push(question.printedNo);
  }
  return map;
});

const activeAnswer = computed(() => props.activeQuestion?.draftAnswer ?? null);
const activeUnsure = computed(
  () =>
    !!props.activeQuestion &&
    (props.unsureItemIds?.[props.activeQuestion.itemId] ??
      props.activeQuestion.confidence === 'unsure'),
);
const questionRange = computed(() => {
  if (!props.questions.length) return '';
  const first = props.questions[0].printedNo;
  const last = props.questions[props.questions.length - 1].printedNo;
  return first === last ? `${first}` : `${first}–${last}`;
});

const activeCorrectAnswer = computed(() => {
  const q = props.activeQuestion;
  return q?.correctAnswer ?? q?.hint?.revealed?.answer ?? null;
});

const activeMaxHintLevel = computed(() =>
  props.activeQuestion ? getQuestionTypeSpec(props.activeQuestion.type).maxHintLevel : 3,
);

const strikesStorageKey = computed(() => `inkprep_match_strikes_${props.materialId}`);

function loadStrikes() {
  try {
    const raw = localStorage.getItem(strikesStorageKey.value);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const next: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (value) next[key] = true;
      }
      struckLabels.value = next;
      return;
    }
  } catch {
    // ignore storage failures; strike state stays in memory.
  }
  struckLabels.value = {};
}

function toggleLabel(label: string) {
  if (props.isCheckBusy) return;
  const next = { ...struckLabels.value };
  if (next[label]) delete next[label];
  else next[label] = true;
  struckLabels.value = next;
  try {
    localStorage.setItem(strikesStorageKey.value, JSON.stringify(next));
  } catch {
    // ignore storage failures.
  }
}

function documentCssText(): string {
  let out = '';
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const rules = sheet.cssRules;
      if (!rules) continue;
      for (const rule of Array.from(rules)) out += `${rule.cssText}\n`;
    } catch {
      // ignore cross-origin stylesheets.
    }
  }
  return out;
}

function refreshMeasureShadowStyle() {
  const shadow = measureShadow.value;
  if (!shadow) return;
  let styleEl = shadow.querySelector<HTMLStyleElement>('style[data-match-measure-style]');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.dataset.matchMeasureStyle = 'true';
    shadow.insertBefore(styleEl, shadow.firstChild);
  }
  const css = `${documentCssText()}
.match-paper .paper-choice { gap: 0.28rem; padding: 0.2rem 0; }
.match-paper .paper-choice-stem { font-size: 14.5px; line-height: 1.35; }
`;
  if (styleEl.textContent !== css) styleEl.textContent = css;
}

function viewportHeight() {
  return window.visualViewport?.height ?? window.innerHeight;
}

function updateLayout(force = false) {
  const wrap = paperWrapRef.value;
  const paper = paperRef.value;
  if (!wrap || !paper || !wrap.isConnected || !paper.isConnected) return;
  const wrapRect = wrap.getBoundingClientRect();
  const paperRect = paper.getBoundingClientRect();
  if (wrapRect.width <= 0 || paper.clientWidth <= 0) return;
  const toolbarChrome = Math.max(0, paperRect.top - wrapRect.top);
  const topAbs = wrapRect.top + window.scrollY + toolbarChrome;
  if (Math.abs(topAbs - contentTopAbs.value) > 0.5) contentTopAbs.value = topAbs;
  const width = paper.clientWidth;
  if (width > 0 && Math.abs(width - contentWidth.value) > 0.5) contentWidth.value = width;

  const rawHeight = viewportHeight();
  const widthNow = window.innerWidth;
  const widthMoved = Math.abs(widthNow - viewportWidth);
  const first = !layoutReady.value;
  const orientationChanged = widthMoved > 120;
  if (first || force || orientationChanged) {
    stableViewportHeight.value = rawHeight;
    viewportWidth = widthNow;
    layoutReady.value = true;
  } else if (Math.abs(rawHeight - stableViewportHeight.value) >= VIEWPORT_TOLERANCE) {
    stableViewportHeight.value = rawHeight;
  }
}

function handleResize() {
  updateLayout();
}

function handleOrientationChange() {
  window.setTimeout(() => updateLayout(true), 60);
}

function revealElementInCurrentPage(selector: string) {
  const root = rootRef.value;
  if (!root) return;
  const target = root.querySelector<HTMLElement>(selector);
  target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function revealBlock(blockId: string, targetSelector: string) {
  const targetPage = pagination.pageOf(blockId);
  if (pageIndex.value !== targetPage && targetPage >= 0 && targetPage < pages.value.length) {
    pageIndex.value = targetPage;
    gridOpen.value = false;
    await nextTick();
    await nextTick();
  }
  revealElementInCurrentPage(targetSelector);
}

async function revealParagraph(id: string) {
  const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
  await revealBlock(`para-${id}`, `[data-paragraph-id="${escaped}"]`);
}

async function revealQuestion(itemId: string) {
  const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(itemId) : itemId;
  await revealBlock(`q-${itemId}`, `[data-question-id="${escaped}"]`);
}

async function goPage(next: number) {
  const clamped = Math.min(Math.max(0, next), pageCount.value - 1);
  if (clamped === pageIndex.value) return;
  pageIndex.value = clamped;
  gridOpen.value = false;
  await nextTick();
  const sheet = paperWrapRef.value?.querySelector('.paper-page__sheet');
  if (sheet instanceof HTMLElement && sheet.scrollTop > 0) {
    sheet.scrollTo({ top: 0, behavior: 'smooth' });
  }
  paperWrapRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function selectFromGrid(question: ReadingQuestionView) {
  gridOpen.value = false;
  emit('focusQuestion', question);
  void revealQuestion(question.itemId);
}

function stepQuestion(delta: number) {
  const nextIndex = Math.min(
    Math.max(0, props.activeIndex + delta),
    Math.max(0, props.questions.length - 1),
  );
  if (nextIndex === props.activeIndex) return;
  const target = props.questions[nextIndex];
  emit('stepQuestion', delta);
  if (target) void revealQuestion(target.itemId);
}

function optionState(question: ReadingQuestionView, key: string) {
  const correct = question.correctAnswer ?? question.hint?.revealed?.answer ?? null;
  const checked = question.isChecked && !!correct;
  return {
    isCorrect: checked && correct === key,
    isChosenWrong: checked && question.draftAnswer === key && correct !== key,
  };
}

function isUnsure(question: ReadingQuestionView) {
  return props.unsureItemIds?.[question.itemId] ?? question.confidence === 'unsure';
}

function isWritingNow(): boolean {
  return paperPageRef.value?.isWritingNow?.() ?? false;
}

defineExpose({
  revealParagraph,
  revealQuestion,
  isWritingNow,
});

watch(
  () => props.materialId,
  () => {
    pageIndex.value = 0;
    gridOpen.value = false;
    pageTopBlockId = null;
    loadStrikes();
    if (layoutReady.value) void nextTick(() => pagination.repaginate());
  },
  { immediate: true },
);

watch(
  () => props.attemptId,
  () => {
    pageIndex.value = 0;
    gridOpen.value = false;
    pageTopBlockId = null;
  },
);

watch(
  pages,
  async (nextPages) => {
    const count = nextPages.length;
    const previousTop = pageTopBlockId;
    const map = pagination.blockPageIndex.value;
    let nextIndex = Math.min(pageIndex.value, Math.max(0, count - 1));
    if (previousTop && map[previousTop] !== undefined) nextIndex = map[previousTop];
    if (nextIndex !== pageIndex.value) pageIndex.value = nextIndex;
    await nextTick();
    pageTopBlockId = pages.value[pageIndex.value]?.blocks[0]?.id ?? null;
  },
  { flush: 'post' },
);

watch(
  pageIndex,
  () => {
    pageTopBlockId = pages.value[pageIndex.value]?.blocks[0]?.id ?? null;
  },
);

onMounted(async () => {
  const host = measureHostEl.value;
  if (host && typeof host.attachShadow === 'function') {
    const shadow = host.attachShadow({ mode: 'closed' });
    measureShadow.value = shadow;
    measureHost.value = shadow;
    refreshMeasureShadowStyle();
    if (typeof MutationObserver !== 'undefined') {
      shadowStyleObserver = new MutationObserver(() => refreshMeasureShadowStyle());
      shadowStyleObserver.observe(document.head, { childList: true, subtree: true });
    }
  }
  await nextTick();
  updateLayout(true);
  if (typeof ResizeObserver !== 'undefined' && paperWrapRef.value) {
    resizeObserver = new ResizeObserver(() => handleResize());
    resizeObserver.observe(paperWrapRef.value);
  }
  window.addEventListener('resize', handleResize);
  window.addEventListener('orientationchange', handleOrientationChange);
  document.fonts?.ready.then(() => {
    refreshMeasureShadowStyle();
    void pagination.repaginate();
  }).catch(() => {});
  await pagination.repaginate();
});

onActivated(() => {
  if (!layoutReady.value) return;
  void nextTick(async () => {
    updateLayout(true);
    refreshMeasureShadowStyle();
    await pagination.repaginate();
  });
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  shadowStyleObserver?.disconnect();
  shadowStyleObserver = null;
  window.removeEventListener('resize', handleResize);
  window.removeEventListener('orientationchange', handleOrientationChange);
});
</script>

<template>
  <div
    ref="rootRef"
    class="match-shell"
    :class="{ 'is-dock-collapsed': collapsed }"
    data-reading-mode="matching"
    :data-match-page-index="pageIndex"
    :data-match-page-count="pageCount"
    :data-match-pages-ready="pagesReady ? 'true' : 'false'"
  >
    <div ref="paperWrapRef" class="reading-paper-wrap match-paper-wrap">
      <PaperPage
        ref="paperPageRef"
        :attempt-id="attemptId"
        :anchor-id="materialId"
        :page-no="pageIndex + 1"
        :page-count="pageCount"
        :lasso-active="lassoActive"
        @lasso-select="(payload) => emit('lassoSelect', payload)"
      >
        <template #ai-overlay>
          <AiSceneLayer
            :scene="aiScene"
            :step-no="aiStepNo ?? null"
            @docked-notes="(notes) => emit('docked-notes', notes)"
          />
        </template>
        <div
          ref="paperRef"
          class="match-paper paper-text"
          :data-match-page-index="pageIndex"
          :data-match-page-count="pageCount"
          :data-match-page-scrollable="currentPage.scrollable ? 'true' : undefined"
        >
          <div
            v-for="block in currentPage.blocks"
            :key="block.id"
            class="match-block"
            :data-match-block-id="block.id"
          >
            <PassageView
              v-if="block.kind === 'paragraph' && block.paragraph"
              :paragraphs="[block.paragraph!]"
              :keyword-matches="keywordMatches"
              :active-match-index="activeMatchIndex"
              :evidence-sentence-ids="evidenceSentenceIds"
              :user-underlines="userUnderlines"
              :match-mode="true"
              :active-answer="activeAnswer"
              :assignments="assignments"
              :struck-labels="struckLabels"
              :match-disabled="isCheckBusy"
              @lookup-word="(payload) => emit('lookupWord', payload)"
              @toggle-label="toggleLabel"
            />
            <div
              v-else-if="block.kind === 'divider'"
              class="match-question-divider"
              data-paginate-divider
            >
              <span class="match-question-divider__label">Questions {{ questionRange }}</span>
              <span class="match-question-divider__count">共 {{ questions.length }} 题</span>
            </div>
            <ReadingQuestionCard
              v-else-if="block.kind === 'question' && block.question"
              :question="block.question!"
              :active="activeQuestion?.itemId === block.question!.itemId"
              :disabled="isCheckBusy"
              :hint-busy="isHintBusy"
              :unsure="isUnsure(block.question!)"
              @choose="(key) => emit('choose', block.question!, key)"
              @focus-question="emit('focusQuestion', block.question!)"
              @hint="emit('hint', block.question!)"
              @explain="emit('explain', block.question!)"
              @toggle-unsure="emit('toggleUnsure', block.question!)"
              @lookup-word="(payload) => emit('lookupWord', payload)"
            />
          </div>
        </div>
      </PaperPage>

      <div
        ref="measureHostEl"
        class="match-measure-host"
        aria-hidden="true"
        inert
        :style="contentWidth ? { width: `${contentWidth}px` } : undefined"
      ></div>
      <Teleport v-if="measureTeleportTarget" :to="measureTeleportTarget">
        <div
          class="match-paper match-measure-inner"
          style="
            display: flex;
            flex-direction: column;
            gap: 10px;
            min-width: 0;
            padding-bottom: 2px;
            --rp-font: 14.5px;
            font-size: 14.5px;
            line-height: 1.45;
          "
        >
          <div
            v-for="block in blocks"
            :key="`measure-${block.id}`"
            class="match-block match-measure-block"
            :data-paginate-block="block.id"
          >
            <PassageView
              v-if="block.kind === 'paragraph' && block.paragraph"
              :paragraphs="[block.paragraph!]"
              :keyword-matches="keywordMatches"
              :active-match-index="activeMatchIndex"
              :evidence-sentence-ids="evidenceSentenceIds"
              :user-underlines="userUnderlines"
              :match-mode="true"
              :active-answer="null"
              :assignments="assignments"
              :struck-labels="struckLabels"
              :match-disabled="false"
            />
            <div v-else-if="block.kind === 'divider'" class="match-question-divider">
              <span class="match-question-divider__label">Questions {{ questionRange }}</span>
              <span class="match-question-divider__count">共 {{ questions.length }} 题</span>
            </div>
            <ReadingQuestionCard
              v-else-if="block.kind === 'question' && block.question"
              :question="block.question!"
              :active="false"
              :disabled="isCheckBusy"
              :hint-busy="isHintBusy"
              :unsure="isUnsure(block.question!)"
            />
          </div>
        </div>
      </Teleport>
    </div>

    <div
      v-if="activeQuestion"
      class="match-dock"
      :class="{ 'is-collapsed': collapsed }"
      data-match-dock
    >
      <div v-if="gridOpen" class="match-grid" role="group" aria-label="题号一览">
        <button
          v-for="(q, idx) in questions"
          :key="q.itemId"
          type="button"
          class="match-grid-btn"
          :class="{
            'is-active': idx === activeIndex,
            'is-checked-correct': q.isChecked && q.isCorrect,
            'is-checked-wrong': q.isChecked && q.isCorrect === false,
            'is-unsure': isUnsure(q),
          }"
          :aria-pressed="idx === activeIndex"
          :data-grid-item="q.printedNo"
          :title="`第 ${q.printedNo} 题 · ${q.draftAnswer ? `已选 ${q.draftAnswer}` : '未答'}`"
          @click="selectFromGrid(q)"
        >
          <span>{{ q.printedNo }}</span>
          <small>{{ q.draftAnswer ?? '—' }}</small>
        </button>
      </div>

      <div class="match-dock-main">
        <div class="match-dock-row">
          <div class="match-dock-step">
            <PaperIconBtn
              class="match-dock-arrow"
              label="上一题"
              :disabled="activeIndex <= 0"
              @click="stepQuestion(-1)"
            >
              <ChevronLeft />
            </PaperIconBtn>
            <span class="match-dock-no">第 {{ activeQuestion.printedNo }} 题</span>
            <span class="match-dock-state">
              {{ activeQuestion.draftAnswer ? `已选 ${activeQuestion.draftAnswer}` : '未答' }}
            </span>
            <PaperIconBtn
              class="match-dock-arrow"
              label="下一题"
              :disabled="activeIndex >= questions.length - 1"
              @click="stepQuestion(1)"
            >
              <ChevronRight />
            </PaperIconBtn>
          </div>

          <div
            v-if="!collapsed"
            class="match-dock-options"
            role="group"
            :aria-label="`第 ${activeQuestion.printedNo} 题选项`"
          >
            <button
              v-for="opt in activeQuestion.options"
              :key="opt.key"
              type="button"
              class="match-dock-option"
              :class="{
                'is-selected': activeQuestion.draftAnswer === opt.key,
                'is-correct': optionState(activeQuestion, opt.key).isCorrect,
                'is-wrong': optionState(activeQuestion, opt.key).isChosenWrong,
              }"
              :data-option="opt.key"
              :data-correct="optionState(activeQuestion, opt.key).isCorrect ? 'true' : undefined"
              :data-chosen-wrong="
                optionState(activeQuestion, opt.key).isChosenWrong ? 'true' : undefined
              "
              :aria-pressed="activeQuestion.draftAnswer === opt.key"
              :aria-label="`${opt.key} ${opt.text}`"
              :title="opt.text"
              :disabled="isCheckBusy"
              @click="emit('choose', activeQuestion, opt.key)"
            >
              {{ opt.key }}
            </button>
          </div>

          <div class="match-dock-tools">
            <PaperIconBtn
              v-if="!activeQuestion.isChecked"
              class="match-dock-tool match-dock-hint"
              :label="`第 ${activeQuestion.printedNo} 题提示（${activeQuestion.hintLevel}/${activeMaxHintLevel}）`"
              :disabled="isHintBusy || isCheckBusy"
              :data-hint-item="activeQuestion.itemId"
              :data-hint-level="activeQuestion.hintLevel"
              @click="emit('hint', activeQuestion)"
            >
              <Lightbulb />
            </PaperIconBtn>
            <PaperIconBtn
              v-else-if="activeCorrectAnswer"
              class="match-dock-tool"
              :label="`查看第 ${activeQuestion.printedNo} 题本地解析`"
              :data-explain-item="activeQuestion.itemId"
              @click="emit('explain', activeQuestion)"
            >
              <BookOpenText />
            </PaperIconBtn>
            <PaperIconBtn
              class="match-dock-tool match-dock-flag"
              :label="activeUnsure ? '取消存疑' : '标记存疑'"
              :active="activeUnsure"
              tone="amber"
              :aria-pressed="activeUnsure"
              :data-unsure-item="activeQuestion.itemId"
              :data-unsure="activeUnsure ? 'true' : 'false'"
              @click="emit('toggleUnsure', activeQuestion)"
            >
              <Flag :fill="activeUnsure ? 'currentColor' : 'none'" />
            </PaperIconBtn>
            <PaperIconBtn
              class="match-dock-tool"
              label="题号一览"
              :aria-expanded="gridOpen"
              @click="gridOpen = !gridOpen"
            >
              <List />
            </PaperIconBtn>
            <PaperIconBtn
              class="match-dock-tool match-dock-collapse"
              :label="collapsed ? '展开' : '收起'"
              :aria-expanded="!collapsed"
              @click="collapsed = !collapsed"
            >
              <ChevronUp v-if="!collapsed" />
              <ChevronDown v-else />
            </PaperIconBtn>
          </div>
        </div>

        <p v-if="!collapsed" class="match-dock-stem">{{ activeQuestion.stem }}</p>
        <div class="match-dock-nav">
          <PaperIconBtn
            class="match-dock-page-btn"
            label="上一页"
            data-testid="match-prev-page"
            :disabled="pageIndex <= 0"
            @click="goPage(pageIndex - 1)"
          >
            <ChevronLeft />
          </PaperIconBtn>
          <span class="match-dock-page" aria-live="polite">{{ pageIndex + 1 }}/{{ pageCount }}</span>
          <PaperIconBtn
            class="match-dock-page-btn"
            label="下一页"
            data-testid="match-next-page"
            :disabled="pageIndex >= pageCount - 1"
            @click="goPage(pageIndex + 1)"
          >
            <ChevronRight />
          </PaperIconBtn>
          <span class="match-dock-nav-spacer"></span>
          <button
            type="button"
            class="reading-check-btn match-check-btn"
            :disabled="checkDisabled"
            :aria-busy="isCheckBusy"
            aria-label="核对整篇"
            @click="emit('check')"
          >
            <CheckCircle2 class="h-4 w-4" aria-hidden="true" />
            <span>{{ checkLabel }}</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.match-shell {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  padding-bottom: calc(136px + 16px);
}

.match-paper-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  scroll-margin-top: 6.2rem;
}

.match-measure-host {
  position: absolute;
  top: 0;
  left: 0;
  z-index: -1;
  height: 0;
  overflow: hidden;
  visibility: hidden;
  pointer-events: none;
}

.match-paper {
  --rp-font: 14.5px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding-bottom: 2px;
  font-size: var(--rp-font);
  line-height: 1.45;
}

.match-block {
  min-width: 0;
}

.match-paper :deep(.paper-choice) {
  gap: 0.28rem;
  padding: 0.2rem 0;
}

.match-paper :deep(.paper-choice-stem) {
  font-size: var(--rp-font, 14.5px);
  line-height: 1.35;
}

.match-paper :deep(.passage-paragraph) {
  scroll-margin-top: 88px;
}

.match-paper :deep([data-question-id]) {
  scroll-margin-top: 88px;
}

.match-question-divider {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding-top: 3px;
  border-top: 1px solid var(--paper-rule-soft);
  color: var(--paper-ink-soft);
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 12px;
  line-height: 1.2;
}

.match-question-divider__label {
  font-weight: 700;
  letter-spacing: 0.01em;
}

.match-question-divider__count {
  color: var(--paper-muted);
  font-family: system-ui, sans-serif;
  font-size: 10.5px;
}

.match-dock {
  position: fixed;
  z-index: 55;
  right: 0;
  bottom: 0;
  left: 0;
  display: flex;
  align-items: stretch;
  gap: 8px;
  min-height: 124px;
  padding: 8px 10px calc(8px + env(safe-area-inset-bottom)) 10px;
  border: 1px solid var(--paper-rule);
  border-bottom: 0;
  border-radius: 12px 0 0 0;
  background: color-mix(in srgb, var(--paper-surface) 98%, transparent);
  box-shadow: 0 -8px 26px -18px rgba(0, 0, 0, 0.38);
  backdrop-filter: blur(8px);
}

.match-dock.is-collapsed {
  align-items: center;
  min-height: 0;
  padding-top: 5px;
  padding-bottom: calc(5px + env(safe-area-inset-bottom));
}

.match-grid {
  position: absolute;
  right: 10px;
  bottom: calc(100% + 8px);
  display: grid;
  grid-template-columns: repeat(5, minmax(44px, 1fr));
  gap: 4px;
  max-width: min(360px, calc(100vw - 24px));
  padding: 8px;
  border: 1px solid var(--paper-rule);
  border-radius: 10px;
  background: var(--paper-surface);
  box-shadow: 0 10px 28px -16px rgba(0, 0, 0, 0.38);
}

.match-grid-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  min-height: 34px;
  padding: 0 4px;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 6px;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 12px;
  font-weight: 700;
}

.match-grid-btn small {
  color: var(--paper-muted);
  font-size: 10px;
  font-weight: 600;
}

.match-grid-btn.is-active {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
}

.match-grid-btn.is-active small {
  color: var(--select-fg);
}

.match-grid-btn.is-checked-wrong {
  border-color: var(--wrong-bd);
  background: var(--wrong-bg);
}

.match-grid-btn.is-checked-correct {
  border-color: var(--correct-bd);
  background: var(--correct-bg);
}

.match-grid-btn.is-unsure {
  box-shadow: inset 0 0 0 1px var(--warn);
}

.match-dock-main {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  justify-content: space-between;
  gap: 4px;
  min-width: 0;
}

.match-dock.is-collapsed .match-dock-main {
  flex-direction: row;
  align-items: center;
  justify-content: flex-start;
  gap: 6px;
}

.match-dock.is-collapsed .match-dock-row {
  flex: 1 1 auto;
}

.match-dock-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.match-dock-step,
.match-dock-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.match-dock-step {
  gap: 5px;
}

.match-dock-no {
  font-size: 13px;
  font-weight: 700;
  color: var(--paper-ink);
  white-space: nowrap;
}

.match-dock-state {
  border-radius: 999px;
  background: var(--paper-subtle);
  padding: 1px 6px;
  color: var(--paper-ink-soft);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.match-dock-options {
  display: flex;
  flex: 1 1 auto;
  flex-wrap: nowrap;
  align-items: center;
  gap: 3px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.match-dock-options::-webkit-scrollbar {
  display: none;
}

.match-dock-option {
  min-height: 30px;
  min-width: 28px;
  padding: 0 4px;
  border: 1px solid var(--paper-rule);
  border-radius: 7px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
}

.match-dock-option.is-selected {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
}

.match-dock-option.is-correct {
  border-color: var(--correct);
  box-shadow: inset 0 0 0 1px var(--correct);
}

.match-dock-option.is-wrong {
  border-color: var(--wrong);
  background: var(--wrong-bg);
  color: var(--wrong);
  text-decoration: line-through;
}

.match-dock-tool {
  flex: none;
}

.match-dock-stem {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  color: var(--paper-ink);
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 12.5px;
  line-height: 1.3;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.match-dock-nav {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: flex-start;
  gap: 4px;
  min-height: 36px;
}

.match-dock-nav-spacer {
  flex: 1 1 auto;
}

.match-dock.is-collapsed .match-dock-nav {
  flex: none;
  min-height: 0;
}

.match-dock.is-collapsed .match-dock-nav-spacer {
  display: none;
}

.match-dock.is-collapsed .match-dock-page {
  min-width: 28px;
}

.match-dock-page-btn {
  flex: none;
}

.match-dock-page {
  min-width: 32px;
  color: var(--paper-ink-soft);
  font-size: 11px;
  font-weight: 700;
  text-align: center;
  white-space: nowrap;
}

.match-check-btn {
  align-self: center;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 36px;
  padding: 0 10px;
  border: 0;
  border-radius: 999px;
  background: var(--brand);
  color: var(--brand-fg);
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}

.match-check-btn:hover:not(:disabled) {
  background: var(--brand-hover);
}

.match-check-btn:disabled {
  background: var(--paper-subtle);
  color: var(--paper-muted);
  opacity: 1;
}

@media (max-width: 720px) {
  .match-dock-row {
    flex-wrap: wrap;
  }

  .match-dock-options {
    order: 3;
    flex-basis: 100%;
  }
}
</style>
