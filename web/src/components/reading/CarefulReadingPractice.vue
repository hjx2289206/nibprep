<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { CheckCircle2, ChevronLeft, ChevronRight } from 'lucide-vue-next';
import type { KeywordMatch, PassageParagraph } from '@shared/textIndex';
import PaperPage from '../PaperPage.vue';
import type { PaperLassoSelection } from '../paperTypes';
import PassageView from '../PassageView.vue';
import ReadingQuestionCard from '../ReadingQuestionCard.vue';
import WordTokens from '../WordTokens.vue';
import AiSceneLayer from '../ai/AiSceneLayer.vue';
import type { AiTeachingScene } from '../../api/ai';
import type { ReadingQuestionView } from './readingTypes';

interface LookupPayload {
  word: string;
  sentence: string;
  sentenceId?: string;
  anchor: HTMLElement;
}

export interface CarefulScrollState {
  scrollY: number;
  passageScrollTop: number;
  questionScrollTop: number;
}

const props = withDefaults(
  defineProps<{
    attemptId: string;
    materialId: string;
    materialTitle?: string;
    paragraphs: PassageParagraph[];
    questions: ReadingQuestionView[];
    activeQuestionId: string | null;
    twoColumn?: boolean;
    keywordMatches: KeywordMatch[];
    activeMatchIndex: number;
    evidenceSentenceIds: string[];
    userUnderlines: Record<string, Array<{ start: number; end: number }>>;
    unsureItemIds?: Record<string, boolean>;
    isHintBusy: boolean;
    isCheckBusy: boolean;
    checkDisabled: boolean;
    checkLabel: string;
    canPrevReading: boolean;
    canNextReading: boolean;
    aiScene?: AiTeachingScene | null;
    aiStepNo?: number | null;
    lassoActive?: boolean;
  }>(),
  {
    materialTitle: '',
    twoColumn: false,
    lassoActive: false,
  },
);

const emit = defineEmits<{
  (e: 'prevReading'): void;
  (e: 'nextReading'): void;
  (e: 'choose', question: ReadingQuestionView, key: string): void;
  (e: 'focusQuestion', question: ReadingQuestionView): void;
  (e: 'hint', question: ReadingQuestionView): void;
  (e: 'explain', question: ReadingQuestionView): void;
  (e: 'lookupWord', payload: LookupPayload): void;
  (e: 'toggleUnsure', question: ReadingQuestionView): void;
  (e: 'check'): void;
  (e: 'lassoSelect', payload: PaperLassoSelection): void;
  (e: 'docked-notes', notes: string[]): void;
}>();

const paperPageRef = ref<InstanceType<typeof PaperPage> | null>(null);
const passageColRef = ref<HTMLElement | null>(null);
const questionColRef = ref<HTMLElement | null>(null);

function isUnsure(question: ReadingQuestionView) {
  return props.unsureItemIds?.[question.itemId] ?? question.confidence === 'unsure';
}

function isWritingNow(): boolean {
  return paperPageRef.value?.isWritingNow?.() ?? false;
}

function refreshInkOnColumnScroll(): void {
  paperPageRef.value?.refreshInk?.();
}

function getScrollState(): CarefulScrollState {
  const surface = paperPageRef.value?.getSurfaceEl?.();
  return {
    scrollY: surface ? surface.scrollTop : typeof window !== 'undefined' ? window.scrollY : 0,
    passageScrollTop: passageColRef.value?.scrollTop ?? 0,
    questionScrollTop: questionColRef.value?.scrollTop ?? 0,
  };
}

async function restoreScrollState(state: Partial<CarefulScrollState>): Promise<void> {
  await nextTick();
  if (passageColRef.value && Number.isFinite(Number(state.passageScrollTop))) {
    passageColRef.value.scrollTop = Number(state.passageScrollTop);
  }
  if (questionColRef.value && Number.isFinite(Number(state.questionScrollTop))) {
    questionColRef.value.scrollTop = Number(state.questionScrollTop);
  }
  if (Number.isFinite(Number(state.scrollY))) {
    const surface = paperPageRef.value?.getSurfaceEl?.();
    if (surface) surface.scrollTop = Number(state.scrollY);
    else if (typeof window !== 'undefined') window.scrollTo({ top: Number(state.scrollY) });
  }
}

defineExpose({ isWritingNow, getScrollState, restoreScrollState });
</script>

<template>
  <div class="careful-shell" data-reading-mode="careful" data-reading-layout="continuous">
    <div class="reading-paper-wrap">
      <PaperPage
        ref="paperPageRef"
        :attempt-id="attemptId"
        :anchor-id="materialId"
        :page-no="1"
        :page-count="1"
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
        <div class="careful-page paper-text" :class="{ 'is-two-col': twoColumn }">
          <div
            ref="passageColRef"
            class="careful-col careful-passage-col"
            data-careful-column="passage"
            @scroll.passive="refreshInkOnColumnScroll"
          >
            <h1 v-if="materialTitle" class="careful-passage-title paper-serif" data-ink-block="passage-title">
              <WordTokens
                :text="materialTitle"
                :sentence="materialTitle"
                @word-click="(payload) => emit('lookupWord', payload)"
              />
            </h1>
            <PassageView
              v-if="paragraphs.length > 0"
              :paragraphs="paragraphs"
              :keyword-matches="keywordMatches"
              :active-match-index="activeMatchIndex"
              :evidence-sentence-ids="evidenceSentenceIds"
              :user-underlines="userUnderlines"
              @lookup-word="(payload) => emit('lookupWord', payload)"
            />
          </div>
          <div class="careful-divider" aria-hidden="true" data-careful-divider></div>
          <div
            ref="questionColRef"
            class="careful-col careful-question-col"
            data-careful-column="questions"
            @scroll.passive="refreshInkOnColumnScroll"
          >
            <ReadingQuestionCard
              v-for="q in questions"
              :key="q.itemId"
              :question="q"
              :active="activeQuestionId === q.itemId"
              :disabled="isCheckBusy"
              :hint-busy="isHintBusy"
              :unsure="isUnsure(q)"
              @choose="(key) => emit('choose', q, key)"
              @focus-question="emit('focusQuestion', q)"
              @hint="emit('hint', q)"
              @explain="emit('explain', q)"
              @toggle-unsure="emit('toggleUnsure', q)"
              @lookup-word="(payload) => emit('lookupWord', payload)"
            />
          </div>
        </div>
      </PaperPage>
    </div>

    <button
      type="button"
      class="reading-check-btn careful-check-btn"
      :disabled="checkDisabled"
      :aria-busy="isCheckBusy"
      aria-label="核对整篇"
      @click="emit('check')"
    >
      <CheckCircle2 class="h-4 w-4" aria-hidden="true" />
      <span>{{ checkLabel }}</span>
    </button>

    <nav class="reading-bottom-nav" role="group" aria-label="翻页与切篇">
      <button
        type="button"
        class="reading-bottom-btn"
        data-testid="reading-prev"
        :disabled="!canPrevReading"
        @click="emit('prevReading')"
      >
        <ChevronLeft class="h-4 w-4" aria-hidden="true" />
        上一篇
      </button>
      <button
        type="button"
        class="reading-bottom-btn"
        data-testid="reading-next"
        :disabled="!canNextReading"
        @click="emit('nextReading')"
      >
        下一篇
        <ChevronRight class="h-4 w-4" aria-hidden="true" />
      </button>
    </nav>
  </div>
</template>

<style scoped>
.careful-shell {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  padding-bottom: calc(56px + env(safe-area-inset-bottom));
}

.careful-shell > .reading-paper-wrap {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}

.careful-page {
  display: flex;
  flex-direction: column;
  gap: 0;
  min-width: 0;
  min-height: 100%;
  padding: 2px 2px 124px;
  font-size: 15.5px;
  line-height: 1.65;
  --rp-font: 15.5px;
  --rp-line: 1.65;
  --rp-para-gap: 12px;
}

.careful-page.is-two-col {
  display: grid;
  grid-template-columns: minmax(0, 0.95fr) minmax(0, 1.05fr);
  gap: 20px;
  min-height: 0;
  height: calc(100dvh - 190px);
  padding: 0 0 8px;
  overflow: hidden;
}

.careful-col {
  min-width: 0;
}

.careful-page.is-two-col .careful-col {
  height: 100%;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 2px 4px 48px 2px;
}

.careful-divider {
  height: 1px;
  margin: 14px 2px 12px;
  background: var(--paper-rule-soft, rgba(214, 209, 198, 0.7));
}

.careful-page.is-two-col .careful-divider {
  display: none;
}

.careful-passage-title {
  margin: 0 0 10px;
  font-size: 1.08em;
  font-weight: 700;
  line-height: 1.4;
  color: var(--paper-ink);
}

.careful-passage-col {
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
}

.careful-question-col {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.careful-question-col :deep(.paper-choice) {
  gap: 0.34rem;
  padding: 0.28rem 0;
}

.careful-question-col :deep(.paper-choice-stem) {
  font-size: 15.5px;
  line-height: 1.55;
}

.careful-question-col :deep(.paper-choice-options) {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 0.55rem;
  align-items: start;
}

.careful-question-col :deep(.paper-choice-options > .paper-option) {
  align-items: flex-start;
  min-height: 30px;
  padding: 2px 4px;
  font-size: 15px;
  line-height: 1.45;
  text-align: left;
}

.careful-question-col :deep(.paper-choice-long) {
  gap: 0.2rem 0.5rem;
}

.careful-question-col :deep(.paper-choice-popover .paper-option) {
  min-height: 34px;
  font-size: 15px;
}

.reading-check-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 40px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: var(--brand);
  color: var(--brand-fg);
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}

.reading-check-btn:hover:not(:disabled) {
  background: var(--brand-hover);
}

.reading-check-btn:disabled {
  background: var(--paper-subtle);
  color: var(--paper-muted);
  opacity: 1;
}

.careful-check-btn {
  position: fixed;
  z-index: 57;
  right: max(0.75rem, env(safe-area-inset-right));
  bottom: calc(64px + env(safe-area-inset-bottom));
  box-shadow: 0 8px 22px -14px rgba(0, 0, 0, 0.45);
}

.reading-bottom-nav {
  position: fixed;
  z-index: 56;
  right: 0;
  bottom: 0;
  left: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 52px;
  padding: 5px 8px calc(5px + env(safe-area-inset-bottom));
  border: 1px solid var(--paper-rule);
  border-bottom: 0;
  border-radius: 12px 0 0 0;
  background: color-mix(in srgb, var(--paper-surface) 98%, transparent);
  box-shadow: 0 -8px 26px -18px rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(8px);
}

.reading-bottom-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-height: 40px;
  min-width: 44px;
  padding: 0 7px;
  border: 1px solid var(--paper-rule);
  border-radius: 8px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.1;
  white-space: nowrap;
}

.reading-bottom-btn:hover:not(:disabled) {
  background: var(--select-bg);
  border-color: var(--select-bd);
}

.reading-bottom-btn:disabled {
  opacity: 0.4;
}

@media (min-width: 960px) and (orientation: landscape) {
  .careful-shell {
    padding-bottom: 0;
  }

  .careful-check-btn {
    right: 10px;
    bottom: calc(6px + env(safe-area-inset-bottom));
  }
}

@media (max-width: 640px) {
  .careful-page.is-two-col {
    grid-template-columns: minmax(0, 1fr);
    height: auto;
    overflow: visible;
  }

  .careful-page.is-two-col .careful-col {
    height: auto;
    overflow: visible;
  }

  .careful-page.is-two-col .careful-divider {
    display: block;
  }

  .careful-question-col :deep(.paper-choice-options) {
    grid-template-columns: minmax(0, 1fr);
  }

  .reading-bottom-nav {
    gap: 3px;
    padding-inline: 4px;
  }

  .reading-bottom-btn {
    padding: 0 5px;
    font-size: 11px;
  }
}
</style>
