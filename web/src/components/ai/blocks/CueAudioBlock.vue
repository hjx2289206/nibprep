<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import { asNumber, asRecord, asString, useUiRenderContext } from '../workspaceContext';
import { isPlainObject } from '../guards';
import CueAudioPlayer from '../../shared/CueAudioPlayer.vue';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

const p = computed(() => asRecord(props.node.props));

const cueId = computed(() => asString(p.value.cueId ?? p.value.id ?? ''));
const paperId = computed(() => asString(p.value.paperId ?? ''));
const src = computed(() => {
  const explicit = asString(p.value.src ?? p.value.audioUrl ?? p.value.url ?? '');
  if (explicit) return explicit;
  if (paperId.value) return `/api/official/audio/${encodeURIComponent(paperId.value)}`;
  return '';
});
const segmentId = computed(() => asString(p.value.segmentId ?? ''));
const startMs = computed(() => (p.value.startMs !== undefined ? asNumber(p.value.startMs, 0) : 0));
const endMs = computed(() => (p.value.endMs !== undefined ? asNumber(p.value.endMs, 0) : undefined));
const loopable = computed(() => endMs.value !== undefined && endMs.value > startMs.value);
const label = computed(() => asString(p.value.label ?? p.value.title ?? p.value.quote ?? '原音句'));
const quote = computed(() => asString(p.value.quote ?? p.value.text ?? p.value.sentence ?? p.value.transcript ?? ''));
const expectedText = computed(() =>
  asString(
    p.value.answer ??
      p.value.dictationAnswer ??
      p.value.answerText ??
      p.value.transcript ??
      p.value.quote ??
      p.value.text ??
      p.value.sentence ??
      '',
  ),
);

interface Phenomenon {
  label: string;
  note: string;
}

const phenomena = computed<Phenomenon[]>(() => {
  const raw = p.value.phenomena ?? p.value.notes ?? p.value.marks ?? p.value.annotations;
  if (!Array.isArray(raw)) return [];
  const out: Phenomenon[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ label: '', note: item.trim() });
      continue;
    }
    if (!isPlainObject(item)) continue;
    const note = asString(item.note ?? item.text ?? item.description ?? item.label ?? '').trim();
    if (!note) continue;
    out.push({ label: asString(item.label ?? item.tag ?? item.type ?? ''), note });
  }
  return out;
});

const rawState = computed(() => asRecord(ctx.state[props.node.id]));
const rate = computed(() => {
  const value = rawState.value.rate;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const propRate = p.value.rate;
  return typeof propRate === 'number' && Number.isFinite(propRate) ? propRate : 1;
});
const dictation = computed(() => asString(rawState.value.dictation ?? ''));
const checked = computed(() => rawState.value.checked === true);
const correct = computed(() => (typeof rawState.value.correct === 'boolean' ? rawState.value.correct : null));
const pending = computed(() => rawState.value.pending === true);
const feedback = computed(() => asString(rawState.value.feedback ?? rawState.value.note ?? ''));
const transcriptShown = computed(() => rawState.value.transcriptShown === true || p.value.showTranscript === true);
const mode = computed(() => asString(p.value.mode ?? 'loop'));
const showDictation = computed(() => {
  if (p.value.dictation === false) return false;
  if (mode.value === 'listen') return false;
  return (
    mode.value === 'dictation' ||
    p.value.dictation === true ||
    Boolean(expectedText.value) ||
    Boolean(props.node.events?.onCheckDictation) ||
    Boolean(props.node.events?.onSubmit)
  );
});

function writeState(patch: Record<string, unknown>): void {
  ctx.updateNodeState(props.node.id, { ...rawState.value, ...patch });
}

function setRate(nextRate: number): void {
  writeState({ rate: nextRate });
  const rateAction = props.node.events?.onRate;
  if (rateAction && rateAction.kind === 'server_deterministic') {
    void ctx.callAction(props.node.id, rateAction, { rate: nextRate });
  }
}

function updateDictation(event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  writeState({ dictation: value });
}

function normalizeAnswer(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.,!?;:"'’“”]/g, '');
}

function localCheck(value: string): boolean | null {
  if (!expectedText.value.trim()) return null;
  const normalized = normalizeAnswer(value);
  const expected = normalizeAnswer(expectedText.value);
  if (normalized === expected) return true;
  // Allow punctuation-insensitive word comparison for dictation.
  const words = normalized.split(' ').filter(Boolean);
  const expectedWords = expected.split(' ').filter(Boolean);
  if (words.length === expectedWords.length && words.length > 0) {
    return words.every((word, index) => word === expectedWords[index]);
  }
  return false;
}

function extractCorrect(result: Awaited<ReturnType<typeof ctx.callAction>>): boolean | undefined {
  const graded = asRecord(result.response?.gradedResult);
  if (typeof graded.correct === 'boolean') return graded.correct;
  if (Array.isArray(graded.results)) {
    return graded.results.every((item) =>
      typeof item === 'boolean' ? item : isPlainObject(item) ? item.correct === true : false,
    );
  }
  return undefined;
}

async function checkDictation(): Promise<void> {
  if (ctx.readonly || checked.value) return;
  const value = dictation.value.trim();
  if (!value) {
    ctx.notify('请先写下你听到的内容。');
    return;
  }
  const payload = { cueId: cueId.value, segmentId: segmentId.value, text: value, answer: value };
  const action =
    props.node.events?.onSubmit ??
    props.node.events?.onCheckDictation ??
    props.node.events?.onCheck ??
    props.node.events?.submit;
  if (action) {
    const result = await ctx.callAction(props.node.id, action, payload);
    if (result.queued) {
      writeState({ checked: true, pending: true, correct: null, feedback: '离线已保存，联网后自动校验并同步。' });
      return;
    }
    if (!result.ok) {
      writeState({ feedback: result.error || '提交失败，请稍后重试。' });
      return;
    }
    const graded = extractCorrect(result);
    const local = localCheck(value);
    const isCorrect = graded !== undefined ? graded : local;
    writeState({
      checked: true,
      pending: false,
      correct: isCorrect,
      feedback: isCorrect === true ? '听写正确！' : isCorrect === false ? '还有词没听准，可以改一下再试。' : '已提交。',
    });
    return;
  }
  const local = localCheck(value);
  if (local !== null) {
    writeState({
      checked: true,
      pending: false,
      correct: local,
      feedback: local ? '听写正确！' : '还有词没听准，可以改一下再试。',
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
      writeState({ checked: true, pending: true, correct: null, feedback: '离线已保存，联网后自动校验并同步。' });
      return;
    }
    if (result.ok) {
      const graded = extractCorrect(result);
      writeState({
        checked: true,
        pending: false,
        correct: graded ?? null,
        feedback: graded === true ? '听写正确！' : graded === false ? '还有词没听准，可以改一下再试。' : '已提交。',
      });
    } else {
      writeState({ feedback: result.error || '提交失败，请稍后重试。' });
    }
    return;
  }
  writeState({ checked: true, pending: false, correct: null, feedback: '已记录你的听写。' });
}

function retryDictation(): void {
  if (ctx.readonly) return;
  writeState({ dictation: '', checked: false, correct: null, pending: false, feedback: '' });
}

function toggleTranscript(): void {
  writeState({ transcriptShown: !transcriptShown.value });
}

function onPlayerPlay(): void {
  const action = props.node.events?.onPlay;
  if (action) void ctx.callAction(props.node.id, action, { cueId: cueId.value, segmentId: segmentId.value });
}

function onLoopDone(): void {
  const action = props.node.events?.onLoopDone ?? props.node.events?.onReplay;
  if (action) void ctx.callAction(props.node.id, action, { cueId: cueId.value, segmentId: segmentId.value });
}
</script>

<template>
  <div class="ink-ui-block ink-cue-audio" data-ui-block="CueAudioBlock" :data-ui-node-id="node.id">
    <p v-if="asString(p.title)" class="ink-block-title">{{ asString(p.title) }}</p>
    <p v-if="asString(p.note)" class="ink-block-caption">{{ asString(p.note) }}</p>
    <div class="ink-cue-player" data-cue-player>
      <CueAudioPlayer
        :cue-id="cueId || undefined"
        :src="src || undefined"
        :label="label"
        :rate="rate"
        :start-ms="startMs"
        :end-ms="endMs"
        :loop="loopable"
        compact
        @update:rate="(value: number) => setRate(value)"
        @play="onPlayerPlay"
        @loop-done="onLoopDone"
      />
    </div>
    <div class="ink-cue-rate" role="group" aria-label="播放速度">
      <button
        v-for="value in [0.85, 1, 1.15]"
        :key="value"
        type="button"
        class="ink-btn ink-btn-mini"
        :class="{ 'is-active': Math.abs(rate - value) < 0.01 }"
        data-cue-rate
        :data-cue-rate-value="value"
        :disabled="ctx.readonly"
        @click="setRate(value)"
      >
        {{ value }}x
      </button>
    </div>
    <p v-if="quote && transcriptShown" class="ink-cue-transcript" data-cue-transcript>{{ quote }}</p>
    <ul v-if="phenomena.length" class="ink-cue-phenomena">
      <li v-for="(item, index) in phenomena" :key="index">
        <strong v-if="item.label">{{ item.label }}</strong>
        {{ item.note }}
      </li>
    </ul>
    <div v-if="showDictation" class="ink-dictation">
      <div class="ink-dictation-row">
        <input
          class="ink-dictation-input"
          type="text"
          :value="dictation"
          :disabled="ctx.readonly || checked"
          placeholder="写下你听到的句子…"
          aria-label="听写输入"
          autocomplete="off"
          spellcheck="false"
          data-dictation-input
          @input="updateDictation"
        />
        <button
          type="button"
          class="ink-btn ink-btn-primary"
          data-dictation-check
          :disabled="ctx.readonly || checked || !dictation.trim()"
          @click="checkDictation"
        >
          校验听写
        </button>
      </div>
      <div class="ink-drill-actions">
        <button
          v-if="quote"
          type="button"
          class="ink-btn ink-btn-mini"
          data-cue-transcript-toggle
          @click="toggleTranscript"
        >
          {{ transcriptShown ? '收起原文' : '对照原文' }}
        </button>
        <button
          v-if="checked"
          type="button"
          class="ink-btn ink-btn-mini"
          data-dictation-retry
          :disabled="ctx.readonly"
          @click="retryDictation"
        >
          再听写一次
        </button>
      </div>
      <div
        v-if="checked || feedback"
        class="ink-feedback"
        :class="{
          'is-correct': checked && correct === true,
          'is-wrong': checked && correct === false,
          'is-pending': pending,
        }"
        data-dictation-feedback
        role="status"
      >
        <p class="ink-feedback-main">{{ feedback || (correct ? '听写正确！' : '已提交。') }}</p>
        <p v-if="checked && correct === false && expectedText" class="ink-feedback-note">
          参考原文：{{ expectedText }}
        </p>
      </div>
    </div>
  </div>
</template>
