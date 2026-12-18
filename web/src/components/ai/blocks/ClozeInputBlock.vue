<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import {
  asRecord,
  asString,
  serverPatchFor,
  useUiRenderContext,
  type UiActionResult,
} from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

interface BlankSpec {
  accepted: string[];
  hint?: string;
}

interface ClozeState {
  values: string[];
  submitted: boolean;
  correct: boolean | null;
  results: Array<boolean | null>;
  attempts: number;
  pending?: boolean;
  feedback?: string;
}

const BLANK_PATTERN = /(_{2,}|\[\[?\d*\]?\]|\{\{\d*\}\}|\{\d+\})/g;

const splitParts = computed<string[]>(() => {
  const p = asRecord(props.node.props);
  if (Array.isArray(p.segments) && p.segments.length) {
    return p.segments.map((item) => {
      if (typeof item === 'string') return item;
      const obj = asRecord(item);
      if (obj.blank === true || obj.type === 'blank') return '___';
      return asString(obj.text ?? obj.value ?? '');
    });
  }
  const text = asString(p.text ?? p.template ?? p.sentence ?? p.content ?? '');
  if (!text) return [];
  const parts = text.split(BLANK_PATTERN);
  // Merge adjacent blanks/data if text contains none.
  return parts.filter((part) => part !== '');
});

function isBlankPart(part: string): boolean {
  return /^(_{2,}|\[\[?\d*\]?\]|\{\{\d*\}\}|\{\d+\})$/.test(part.trim());
}

function blankSlot(partIndex: number): number {
  return splitParts.value.slice(0, partIndex).filter(isBlankPart).length;
}

const rawBlanksList = computed<unknown[]>(() => {
  const p = asRecord(props.node.props);
  if (Array.isArray(p.blanks)) return p.blanks;
  if (Array.isArray(p.items)) return p.items;
  return [];
});

const inlineTemplate = computed(() => splitParts.value.some(isBlankPart));
const templateBlankCount = computed(() => splitParts.value.filter(isBlankPart).length);
const blankCount = computed(() => Math.max(templateBlankCount.value, rawBlanksList.value.length));
const fieldCount = computed(() => Math.max(blankCount.value, 1));
const fieldIndexes = computed(() => Array.from({ length: fieldCount.value }, (_, index) => index));

function parseAccepted(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item.trim() : typeof item === 'number' ? String(item) : ''))
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split('|')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

const blankSpecs = computed<BlankSpec[]>(() => {
  const p = asRecord(props.node.props);
  const count = fieldCount.value;
  const rawBlanks = rawBlanksList.value;
  const rawAnswers = p.answers ?? p.answer ?? p.correctAnswers ?? p.answerKey;
  const specs: BlankSpec[] = [];
  for (let index = 0; index < count; index += 1) {
    const blankRaw = rawBlanks[index];
    let accepted: string[] = [];
    let hint = '';
    if (isPlainObject(blankRaw)) {
      accepted = parseAccepted(blankRaw.answers ?? blankRaw.answer ?? blankRaw.correct ?? blankRaw.accepted);
      hint = asString(blankRaw.hint ?? blankRaw.label ?? blankRaw.placeholder ?? '');
    } else if (typeof blankRaw === 'string') {
      accepted = parseAccepted(blankRaw);
    }
    if (accepted.length === 0) {
      if (Array.isArray(rawAnswers)) {
        const entry = rawAnswers[index];
        accepted = parseAccepted(entry);
      } else if (typeof rawAnswers === 'string') {
        accepted = count === 1 ? parseAccepted(rawAnswers) : parseAccepted(rawAnswers.split(/\s+/)[index] ?? '');
      }
    }
    specs.push({ accepted, hint });
  }
  return specs;
});

const wordBank = computed<string[]>(() => {
  const p = asRecord(props.node.props);
  const raw = p.wordBank ?? p.bank ?? p.options ?? p.choices;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' ? item : asString(asRecord(item).text ?? asRecord(item).label ?? '')))
    .filter(Boolean);
});

const rawState = computed(() => asRecord(ctx.state[props.node.id]));

function currentState(): ClozeState {
  const raw = rawState.value;
  const count = Math.max(blankCount.value, 1);
  const values = Array.isArray(raw.values)
    ? raw.values.map((item) => asString(item))
    : Array.isArray(raw.answers)
      ? raw.answers.map((item) => asString(item))
      : [];
  while (values.length < count) values.push('');
  const resultsRaw = Array.isArray(raw.results)
    ? raw.results
    : Array.isArray(raw.itemResults)
      ? (raw.itemResults as unknown[]).map((item) =>
          isPlainObject(item) ? item.correct : item,
        )
      : [];
  const results = Array.from({ length: count }, (_, index) =>
    typeof resultsRaw[index] === 'boolean' ? (resultsRaw[index] as boolean) : null,
  );
  return {
    values: values.slice(0, count),
    submitted: raw.submitted === true,
    correct: typeof raw.correct === 'boolean' ? raw.correct : null,
    results,
    attempts: typeof raw.attempts === 'number' ? raw.attempts : 0,
    pending: raw.pending === true,
    feedback: asString(raw.feedback ?? raw.explanation ?? ''),
  };
}

function writeState(patch: Partial<ClozeState>): void {
  const next = { ...currentState(), ...patch };
  ctx.updateNodeState(props.node.id, { ...rawState.value, ...next });
}

function setBlank(index: number, value: string): void {
  if (ctx.readonly || currentState().submitted) return;
  const next = [...currentState().values];
  next[index] = value;
  writeState({ values: next });
}

function fillFromBank(word: string): void {
  if (ctx.readonly || currentState().submitted) return;
  const values = [...currentState().values];
  const target = values.findIndex((value) => !value.trim());
  if (target < 0) return;
  values[target] = word;
  writeState({ values });
}

function normalizeAnswer(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.,!?;:"'’“”]/g, '');
}

function localResult(index: number, value: string): boolean | null {
  const spec = blankSpecs.value[index];
  if (!spec || spec.accepted.length === 0) return null;
  const normalized = normalizeAnswer(value);
  return spec.accepted.some((accepted) => normalizeAnswer(accepted) === normalized);
}

function hasAnyAnswerKey(): boolean {
  return blankSpecs.value.some((spec) => spec.accepted.length > 0);
}

function extractGrade(result: UiActionResult): {
  correct?: boolean;
  explanationZh?: string;
  results?: boolean[];
} {
  const graded = asRecord(result.response?.gradedResult);
  const results = Array.isArray(graded.results)
    ? graded.results.map((item) =>
        typeof item === 'boolean' ? item : typeof asRecord(item).correct === 'boolean' ? (asRecord(item).correct as boolean) : false,
      )
    : undefined;
  return {
    correct: typeof graded.correct === 'boolean' ? graded.correct : undefined,
    explanationZh: asString(graded.explanationZh ?? graded.explanation ?? graded.message ?? '').trim() || undefined,
    results,
  };
}

async function submit(): Promise<void> {
  const state = currentState();
  if (ctx.readonly || state.submitted) return;
  if (state.values.some((value) => !value.trim())) {
    ctx.notify('请先填写所有空格。');
    return;
  }
  const payload = {
    answers: state.values,
    values: state.values,
    blanks: state.values,
    nodeId: props.node.id,
    attempts: state.attempts + 1,
  };
  const action = props.node.events?.onSubmit ?? props.node.events?.onCheck ?? props.node.events?.submit;
  if (action) {
    const result = await ctx.callAction(props.node.id, action, payload);
    if (result.queued) {
      writeState({
        submitted: true,
        correct: null,
        pending: true,
        attempts: state.attempts + 1,
        feedback: '离线已保存，联网后自动判分并同步。',
      });
      return;
    }
    if (!result.ok) {
      writeState({ feedback: result.error || '提交失败，请稍后重试。' });
      return;
    }
    const graded = extractGrade(result);
    const localResults = state.values.map((value, index) => localResult(index, value));
    const results = state.values.map((_, index) =>
      graded.results && typeof graded.results[index] === 'boolean'
        ? graded.results[index]
        : localResults[index],
    );
    const correct =
      graded.correct !== undefined
        ? graded.correct
        : results.every((item) => item === true)
          ? true
          : results.some((item) => item === false)
            ? false
            : null;
    if (serverPatchFor(result, props.node.id)) return;
    writeState({
      submitted: true,
      correct,
      results,
      pending: false,
      attempts: state.attempts + 1,
      feedback:
        graded.explanationZh ||
        (correct === true ? '听写/填空全部正确！' : correct === false ? '还有空格不正确，看看反馈后再试。' : '已提交。'),
    });
    return;
  }
  if (hasAnyAnswerKey()) {
    const results = state.values.map((value, index) => localResult(index, value));
    const correct = results.every((item) => item === true);
    writeState({
      submitted: true,
      correct,
      results,
      pending: false,
      attempts: state.attempts + 1,
      feedback: correct ? '全部正确！' : '有空格不正确，修正后再试一次。',
    });
    return;
  }
  if (ctx.bus?.performAction) {
    const result = await ctx.callAction(
      props.node.id,
      { kind: 'server_deterministic', endpoint: 'check_dictation', payload },
      payload,
    );
    if (result.queued) {
      writeState({
        submitted: true,
        correct: null,
        pending: true,
        attempts: state.attempts + 1,
        feedback: '离线已保存，联网后自动判分并同步。',
      });
      return;
    }
    const graded = extractGrade(result);
    if (result.ok) {
      writeState({
        submitted: true,
        correct: graded.correct ?? null,
        results: state.values.map((_, index) => graded.results?.[index] ?? null),
        pending: false,
        attempts: state.attempts + 1,
        feedback:
          graded.explanationZh || (graded.correct === true ? '全部正确！' : graded.correct === false ? '有空格不正确。' : '已提交。'),
      });
    } else {
      writeState({ feedback: result.error || '提交失败，请稍后重试。' });
    }
    return;
  }
  writeState({
    submitted: true,
    correct: null,
    pending: false,
    attempts: state.attempts + 1,
    feedback: '已记录你的填写。',
  });
}

function retry(): void {
  if (ctx.readonly) return;
  const state = currentState();
  writeState({
    values: state.values.map(() => ''),
    submitted: false,
    correct: null,
    results: state.values.map(() => null),
    pending: false,
    feedback: '',
  });
}

function displayAnswer(index: number): string {
  const spec = blankSpecs.value[index];
  return spec?.accepted[0] ?? '';
}
</script>

<template>
  <div class="ink-ui-block ink-cloze" data-ui-block="ClozeInputBlock" :data-ui-node-id="node.id">
    <p v-if="asString(asRecord(node.props).prompt ?? asRecord(node.props).instructions)" class="ink-block-prompt">
      {{ asString(asRecord(node.props).prompt ?? asRecord(node.props).instructions) }}
    </p>
    <p v-if="inlineTemplate" class="ink-cloze-sentence">
      <template v-for="(part, partIndex) in splitParts" :key="partIndex">
        <template v-if="!isBlankPart(part)">{{ part }}</template>
        <input
          v-else
          class="ink-cloze-input"
          :class="{
            'is-correct': currentState().submitted && currentState().results[blankSlot(partIndex)] === true,
            'is-wrong': currentState().submitted && currentState().results[blankSlot(partIndex)] === false,
          }"
          type="text"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          :disabled="ctx.readonly || currentState().submitted"
          :placeholder="blankSpecs[blankSlot(partIndex)]?.hint || `第 ${blankSlot(partIndex) + 1} 空`"
          :aria-label="`第 ${blankSlot(partIndex) + 1} 空`"
          :value="currentState().values[blankSlot(partIndex)] ?? ''"
          data-cloze-input
          :data-blank-index="blankSlot(partIndex)"
          @input="setBlank(blankSlot(partIndex), ($event.target as HTMLInputElement).value)"
        />
      </template>
    </p>
    <div v-else class="ink-cloze-fields">
      <label
        v-for="fieldIndex in fieldIndexes"
        :key="fieldIndex"
        class="ink-cloze-field"
      >
        <span class="ink-cloze-field-label">
          第 {{ fieldIndex + 1 }} 空
          <span v-if="blankSpecs[fieldIndex]?.hint" class="ink-cloze-field-hint">（{{ blankSpecs[fieldIndex]?.hint }}）</span>
        </span>
        <input
          class="ink-cloze-input"
          :class="{
            'is-correct': currentState().submitted && currentState().results[fieldIndex] === true,
            'is-wrong': currentState().submitted && currentState().results[fieldIndex] === false,
          }"
          type="text"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          :disabled="ctx.readonly || currentState().submitted"
          :placeholder="blankSpecs[fieldIndex]?.hint || `第 ${fieldIndex + 1} 空`"
          :aria-label="`第 ${fieldIndex + 1} 空`"
          :value="currentState().values[fieldIndex] ?? ''"
          data-cloze-input
          :data-blank-index="fieldIndex"
          @input="setBlank(fieldIndex, ($event.target as HTMLInputElement).value)"
        />
      </label>
    </div>
    <div v-if="wordBank.length" class="ink-word-bank" aria-label="选词填空词库">
      <button
        v-for="(word, index) in wordBank"
        :key="word + index"
        type="button"
        class="ink-token"
        data-cloze-bank-word
        :disabled="ctx.readonly || currentState().submitted"
        @click="fillFromBank(word)"
      >
        {{ word }}
      </button>
    </div>
    <div class="ink-drill-actions">
      <button
        type="button"
        class="ink-btn ink-btn-primary"
        data-cloze-submit
        :disabled="ctx.readonly || currentState().submitted"
        @click="submit"
      >
        检查答案
      </button>
      <button
        v-if="currentState().submitted"
        type="button"
        class="ink-btn"
        data-cloze-retry
        :disabled="ctx.readonly"
        @click="retry"
      >
        再填一次
      </button>
    </div>
    <div
      v-if="currentState().submitted || currentState().feedback"
      class="ink-feedback"
      :class="{
        'is-correct': currentState().submitted && currentState().correct === true,
        'is-wrong': currentState().submitted && currentState().correct === false,
        'is-pending': currentState().pending,
      }"
      data-cloze-feedback
      role="status"
    >
      <p class="ink-feedback-main">
        {{ currentState().feedback || (currentState().correct === true ? '全部正确！' : currentState().correct === false ? '还有空格不正确，请再试一次。' : '已提交。') }}
      </p>
      <p
        v-if="currentState().submitted && currentState().correct === false"
        class="ink-feedback-note"
      >
        参考答案：
        <template v-for="(_, index) in blankSpecs" :key="index">
          <span v-if="displayAnswer(index)">第 {{ index + 1 }} 空 {{ displayAnswer(index) }}<span v-if="index < blankSpecs.length - 1">；</span></span>
        </template>
      </p>
    </div>
  </div>
</template>

