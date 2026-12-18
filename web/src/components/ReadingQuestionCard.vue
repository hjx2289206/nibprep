<script setup lang="ts">
import { computed } from 'vue';
import { BookOpenText, Flag, Lightbulb } from 'lucide-vue-next';
import { getQuestionTypeSpec, type QuestionType } from '@shared/questionTypes';
import PaperChoices from './PaperChoices.vue';
import PaperIconBtn from './PaperIconBtn.vue';

interface ReadingQuestionCardQuestion {
  itemId: string;
  printedNo: number;
  type?: QuestionType;
  stem: string;
  options: Array<{ key: string; text: string }>;
  draftAnswer: string | null;
  isChecked: boolean;
  isCorrect: boolean | null;
  correctionAnswer: string | null;
  correctAnswer?: string | null;
  hint?: { maxHintLevel?: number; revealed?: { answer: string } } | null;
  hintLevel?: number;
}

const props = withDefaults(
  defineProps<{
    question: ReadingQuestionCardQuestion;
    active?: boolean;
    disabled?: boolean;
    hintBusy?: boolean;
    unsure?: boolean;
  }>(),
  {
    active: false,
    disabled: false,
    hintBusy: false,
    unsure: false,
  },
);

const emit = defineEmits<{
  (e: 'choose', key: string): void;
  (e: 'focusQuestion'): void;
  (e: 'hint'): void;
  (e: 'explain'): void;
  (e: 'toggleUnsure'): void;
  (e: 'lookupWord', payload: { word: string; sentence: string; sentenceId?: string; anchor: HTMLElement }): void;
}>();

const maxHintLevel = computed(() => {
  const registryMax = props.question.type
    ? getQuestionTypeSpec(props.question.type).maxHintLevel
    : 4;
  const hintMax = props.question.hint?.maxHintLevel;
  return typeof hintMax === 'number' ? Math.min(registryMax, hintMax) : registryMax;
});

const correctAnswer = computed(() => {
  const q = props.question;
  return q.correctAnswer ?? q.hint?.revealed?.answer ?? null;
});

const hasRevealed = computed(() => Boolean(props.question.hint?.revealed?.answer));

const revealedWithoutCheck = computed(
  () =>
    !props.question.isChecked &&
    hasRevealed.value &&
    maxHintLevel.value >= 4,
);

const showResult = computed(
  () => Boolean(correctAnswer.value) && (props.question.isChecked || revealedWithoutCheck.value),
);

const showHintButton = computed(
  () => !props.question.isChecked && !revealedWithoutCheck.value,
);

const isCorrect = computed(() => {
  const q = props.question;
  if (q.isCorrect !== null && q.isCorrect !== undefined) return q.isCorrect;
  return Boolean(correctAnswer.value && q.draftAnswer === correctAnswer.value);
});

const originalAnswer = computed(() => props.question.draftAnswer ?? '未答');

const originalAnswered = computed(
  () => typeof props.question.draftAnswer === 'string' && props.question.draftAnswer.length > 0,
);

const redpenLine = computed(() => {
  const correct = correctAnswer.value;
  if (!correct) return '';
  if (!originalAnswered.value) return `原选 未答 · 正确答案 ${correct}`;
  return `原选 ${originalAnswer.value} · ${isCorrect.value ? '✓ 正确' : '✕ 错误'} · 正确答案 ${correct}`;
});
</script>

<template>
  <div
    class="reading-question-entry"
    :class="{ 'is-active': active }"
    :data-question-id="question.itemId"
    :data-ink-block="`item-${question.itemId}`"
    :data-checked="question.isChecked ? 'true' : 'false'"
    :data-revealed="hasRevealed ? 'true' : 'false'"
    :data-hint-level="question.hintLevel ?? 0"
    :data-max-hint-level="maxHintLevel"
    :data-original-answer="question.draftAnswer ?? ''"
    :data-correct-answer="correctAnswer ?? ''"
    :data-is-correct="question.isChecked ? (isCorrect ? 'true' : 'false') : ''"
    :data-correction-answer="question.correctionAnswer ?? ''"
  >
    <div class="reading-question-tools">
      <PaperIconBtn
        class="reading-unsure-btn"
        :label="unsure ? '取消存疑' : '标记存疑'"
        tone="amber"
        :active="unsure"
        :aria-pressed="unsure"
        :data-toggle-unsure="question.itemId"
        :data-unsure="unsure ? 'true' : 'false'"
        data-paper-interactive
        @click="emit('toggleUnsure')"
      >
        <Flag :fill="unsure ? 'currentColor' : 'none'" />
      </PaperIconBtn>
      <PaperIconBtn
        v-if="showHintButton"
        class="reading-hint-btn"
        label="提示"
        tone="amber"
        :active="(question.hintLevel ?? 0) > 0"
        data-paper-interactive
        :data-hint-item="question.itemId"
        :data-hint-level="question.hintLevel ?? 0"
        :disabled="disabled || hintBusy"
        @click="emit('hint')"
      >
        <Lightbulb />
      </PaperIconBtn>
      <PaperIconBtn
        v-if="showResult"
        class="reading-explain-btn"
        label="解析"
        data-paper-interactive
        :data-explain-item="question.itemId"
        @click="emit('explain')"
      >
        <BookOpenText />
      </PaperIconBtn>
    </div>
    <PaperChoices
      :id="question.itemId"
      :no="question.printedNo"
      :options="question.options"
      :stem="question.stem"
      :value="question.draftAnswer"
      :correct="correctAnswer"
      :disabled="disabled"
      :active="active"
      lookup-enabled
      @choose="(key) => emit('choose', key)"
      @focus-question="emit('focusQuestion')"
      @lookup-word="(payload) => emit('lookupWord', payload)"
    />
    <div v-if="showResult" class="reading-question-meta">
      <span class="reading-redpen-line">{{ redpenLine }}</span>
      <span v-if="question.correctionAnswer" class="reading-correction-tag">
        已订正 {{ question.correctionAnswer }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.reading-question-entry {
  position: relative;
  min-width: 0;
}

.reading-question-tools {
  position: absolute;
  top: 2px;
  right: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 8px;
}

.reading-question-entry :deep(.paper-choice-content) {
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: stretch;
  gap: 2px;
}

.reading-question-entry :deep(.paper-choice-stem) {
  flex: 0 0 auto;
  width: 100%;
  min-height: 30px;
  padding-right: 76px;
}

.reading-question-entry :deep(.paper-choice-options) {
  flex: 0 0 auto;
  width: 100%;
}

.reading-question-entry:not(:last-child) {
  border-bottom: 1px solid var(--paper-rule-soft, rgba(214, 209, 198, 0.55));
}

.reading-question-entry :deep(.paper-choice) {
  border-bottom: 0;
}

.reading-question-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 6px;
  margin: -5px 0 0 34px;
  padding: 0;
  color: var(--wrong);
  font-size: 11px;
  line-height: 1.15;
}

.reading-redpen-line {
  font-weight: 700;
  white-space: nowrap;
}

.reading-correction-tag {
  color: var(--paper-ink-soft);
  font-weight: 600;
  white-space: nowrap;
}

.reading-question-meta {
  margin-top: -1px;
}
</style>
