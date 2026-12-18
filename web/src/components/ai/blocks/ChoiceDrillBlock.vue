<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import {
  asRecord,
  asString,
  normalizeOptions,
  serverPatchFor,
  useUiRenderContext,
  type UiActionResult,
  type NormalizedOption,
} from '../workspaceContext';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

interface QuestionView {
  key: string;
  prompt: string;
  options: NormalizedOption[];
  answerKey: string;
  explanationZh: string;
}

interface ItemState {
  selected: string | null;
  submitted: boolean;
  correct: boolean | null;
  attempts: number;
  explanation?: string;
  answerKey?: string;
  pending?: boolean;
}

function normalizeQuestion(raw: unknown, index: number): QuestionView {
  const obj = asRecord(raw);
  const drillItemId = asString(obj.drillItemId ?? obj.id ?? obj.itemId, `q${index + 1}`);
  const prompt = asString(obj.prompt ?? obj.question ?? obj.stem ?? obj.text ?? '').trim();
  const options = normalizeOptions(obj.options ?? obj.choices);
  const answerKey = asString(
    obj.answerKey ?? obj.correctAnswer ?? obj.answer ?? obj.correctOption ?? '',
  ).trim().toUpperCase();
  const explanationZh = asString(obj.explanationZh ?? obj.explanation ?? obj.note ?? '').trim();
  return { key: drillItemId, prompt, options, answerKey, explanationZh };
}

const questions = computed<QuestionView[]>(() => {
  const p = asRecord(props.node.props);
  const rawItems = Array.isArray(p.items) ? p.items : Array.isArray(p.questions) ? p.questions : null;
  if (rawItems && rawItems.length) {
    return rawItems.map((item, index) => normalizeQuestion(item, index));
  }
  return [normalizeQuestion(p, 0)];
});

const rawState = computed(() => asRecord(ctx.state[props.node.id]));

function itemStateAt(index: number): ItemState {
  const raw = rawState.value;
  const answers = Array.isArray(raw.answers) ? raw.answers : null;
  const fromArray = answers && answers[index] ? asRecord(answers[index]) : null;
  const source = fromArray ?? (index === 0 ? raw : {});
  const selectedRaw = source.selected ?? source.choice ?? source.answer ?? null;
  return {
    selected: typeof selectedRaw === 'string' && selectedRaw ? selectedRaw : null,
    submitted: source.submitted === true,
    correct: typeof source.correct === 'boolean' ? source.correct : null,
    attempts: (() => {
      const rawAttempts = source.attempts ?? source.attemptCount;
      return typeof rawAttempts === 'number' && Number.isFinite(rawAttempts) ? rawAttempts : 0;
    })(),
    explanation: typeof source.explanation === 'string'
      ? source.explanation
      : typeof source.explanationZh === 'string'
        ? source.explanationZh
        : undefined,
    answerKey: typeof source.answerKey === 'string' ? source.answerKey : undefined,
    pending: source.pending === true,
  };
}

function itemStates(): ItemState[] {
  return questions.value.map((_, index) => itemStateAt(index));
}

function writeItemState(index: number, next: ItemState): void {
  const current = rawState.value;
  const existing = Array.isArray(current.answers) ? [...current.answers] : [];
  while (existing.length < questions.value.length) existing.push({});
  const serialized: Record<string, unknown> = {
    selected: next.selected,
    submitted: next.submitted,
    correct: next.correct,
    attempts: next.attempts,
    ...(next.explanation ? { explanation: next.explanation } : {}),
    ...(next.answerKey ? { answerKey: next.answerKey } : {}),
    ...(next.pending ? { pending: true } : {}),
  };
  existing[index] = serialized;
  const merged: Record<string, unknown> = {
    ...current,
    answers: existing,
  };
  if (index === 0) {
    merged.selected = next.selected;
    merged.submitted = next.submitted;
    merged.correct = next.correct;
    merged.attempts = next.attempts;
    if (next.explanation) merged.explanationZh = next.explanation;
    else delete merged.explanationZh;
  }
  ctx.updateNodeState(props.node.id, merged);
}

function optionClass(index: number, optionKey: string): Record<string, boolean> {
  const state = itemStateAt(index);
  const question = questions.value[index];
  const revealedKey = state.answerKey || question?.answerKey || '';
  return {
    'is-selected': state.selected === optionKey && !state.submitted,
    'is-correct': state.submitted && revealedKey === optionKey,
    'is-wrong':
      state.submitted &&
      state.selected === optionKey &&
      revealedKey !== '' &&
      optionKey !== revealedKey,
  };
}

function isOptionDisabled(index: number, optionKey: string): boolean {
  const state = itemStateAt(index);
  if (ctx.readonly || state.submitted || state.pending) return true;
  // Without a server action or an answer key an option can still be selected locally.
  return optionKey === '';
}

function selectOption(index: number, optionKey: string): void {
  const state = itemStateAt(index);
  if (ctx.readonly || state.submitted) return;
  writeItemState(index, { ...state, selected: optionKey });
  const selectAction = props.node.events?.onSelect ?? props.node.events?.select;
  if (selectAction) {
    void ctx.callAction(props.node.id, selectAction, { selected: optionKey, choice: optionKey });
  }
}

interface GradeOutcome {
  correct?: boolean;
  answerKey?: string;
  explanationZh?: string;
}

function extractGrade(result: UiActionResult): GradeOutcome {
  const response = result.response;
  if (!response) return {};
  const graded = asRecord(response.gradedResult);
  const correct = graded.correct;
  const answerKey = asString(graded.answerKey ?? graded.correctAnswer ?? graded.answer ?? '').trim().toUpperCase();
  const explanationZh = asString(graded.explanationZh ?? graded.explanation ?? graded.message ?? '').trim();
  return {
    correct: typeof correct === 'boolean' ? correct : undefined,
    answerKey: answerKey || undefined,
    explanationZh: explanationZh || undefined,
  };
}

async function submitAnswer(index: number): Promise<void> {
  const state = itemStateAt(index);
  const question = questions.value[index];
  if (!question || !state.selected || state.submitted || ctx.readonly) return;
  const payload = {
    selected: state.selected,
    choice: state.selected,
    answer: state.selected,
    drillItemId: question.key,
    itemId: question.key,
    questionIndex: index,
    attempts: state.attempts + 1,
  };
  const action =
    props.node.events?.onSubmit ??
    props.node.events?.onSubmitAnswer ??
    props.node.events?.submit ??
    null;
  if (action) {
    const result = await ctx.callAction(props.node.id, action, payload);
    const graded = extractGrade(result);
    if (!result.ok && result.queued) {
      writeItemState(index, {
        ...state,
        submitted: true,
        correct: null,
        attempts: state.attempts + 1,
        pending: true,
        explanation: '离线已保存，联网后自动判分并同步。',
      });
      return;
    }
    if (!result.ok) {
      writeItemState(index, {
        ...state,
        attempts: state.attempts,
        explanation: result.error || '提交失败，请稍后重试。',
      });
      return;
    }
    const answerKey = graded.answerKey || question.answerKey;
    const fallbackCorrect = answerKey ? state.selected === answerKey : undefined;
    const correct = graded.correct ?? fallbackCorrect ?? null;
    if (serverPatchFor(result, props.node.id)) return;
    writeItemState(index, {
      ...state,
      submitted: true,
      correct,
      attempts: state.attempts + 1,
      answerKey,
      explanation: graded.explanationZh || question.explanationZh || undefined,
    });
    return;
  }
  // Preview / no backend action: deterministic local grading when answer key exists.
  if (!question.answerKey) {
    writeItemState(index, {
      ...state,
      submitted: true,
      correct: null,
      attempts: state.attempts + 1,
      explanation: question.explanationZh || '已记录你的选择。',
    });
    return;
  }
  writeItemState(index, {
    ...state,
    submitted: true,
    correct: state.selected === question.answerKey,
    attempts: state.attempts + 1,
    answerKey: question.answerKey,
    explanation: question.explanationZh || undefined,
  });
}

function retryItem(index: number): void {
  if (ctx.readonly) return;
  const state = itemStateAt(index);
  writeItemState(index, {
    selected: null,
    submitted: false,
    correct: null,
    attempts: state.attempts,
    answerKey: undefined,
    explanation: undefined,
    pending: false,
  });
  const retryAction = props.node.events?.onRetry ?? props.node.events?.retry;
  if (retryAction) void ctx.callAction(props.node.id, retryAction, { questionIndex: index });
}

function feedbackText(index: number): string {
  const state = itemStateAt(index);
  const question = questions.value[index];
  if (state.pending) return state.explanation || '离线已保存，联网后自动判分。';
  if (state.correct === true) return '回答正确！';
  if (state.correct === false) {
    const key = state.answerKey || question?.answerKey || '';
    return key ? `回答错误，正确答案是 ${key}。` : '回答错误，请再看一下解析。';
  }
  return state.explanation || '已记录你的选择。';
}
</script>

<template>
  <div class="ink-ui-block ink-choice-drill" data-ui-block="ChoiceDrillBlock" :data-ui-node-id="node.id">
    <div
      v-for="(question, index) in questions"
      :key="question.key + index"
      class="ink-drill-item"
      data-drill-item
      :data-drill-index="index"
    >
      <p v-if="question.prompt" class="ink-drill-prompt">
        <span v-if="questions.length > 1" class="ink-drill-index">{{ index + 1 }}.</span>
        {{ question.prompt }}
      </p>
      <div class="ink-drill-options" role="group" :aria-label="`第 ${index + 1} 题选项`">
        <button
          v-for="option in question.options"
          :key="option.key"
          type="button"
          class="ink-drill-option"
          :class="optionClass(index, option.key)"
          :disabled="isOptionDisabled(index, option.key)"
          :aria-pressed="itemStateAt(index).selected === option.key"
          data-choice-option
          :data-choice-key="option.key"
          @click="selectOption(index, option.key)"
        >
          <span class="ink-option-key">{{ option.key }}</span>
          <span class="ink-option-text">{{ option.text }}</span>
        </button>
      </div>
      <div class="ink-drill-actions">
        <button
          type="button"
          class="ink-btn ink-btn-primary"
          data-drill-submit
          :disabled="ctx.readonly || itemStateAt(index).submitted || !itemStateAt(index).selected"
          @click="submitAnswer(index)"
        >
          提交判分
        </button>
        <button
          v-if="itemStateAt(index).submitted"
          type="button"
          class="ink-btn"
          data-drill-retry
          :disabled="ctx.readonly"
          @click="retryItem(index)"
        >
          再练一次
        </button>
      </div>
      <div
        v-if="itemStateAt(index).submitted"
        class="ink-feedback"
        :class="{
          'is-correct': itemStateAt(index).correct === true,
          'is-wrong': itemStateAt(index).correct === false,
          'is-pending': itemStateAt(index).pending,
        }"
        data-drill-feedback
        role="status"
      >
        <p class="ink-feedback-main">{{ feedbackText(index) }}</p>
        <p v-if="itemStateAt(index).explanation && !itemStateAt(index).pending" class="ink-feedback-note">
          {{ itemStateAt(index).explanation }}
        </p>
      </div>
    </div>
  </div>
</template>
