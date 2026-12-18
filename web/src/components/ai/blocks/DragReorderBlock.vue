<script setup lang="ts">
import { computed, ref } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import {
  asRecord,
  asString,
  serverPatchFor,
  useUiRenderContext,
  type UiActionResult,
} from '../workspaceContext';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

interface Token {
  id: string;
  text: string;
}

const dragTokenId = ref<string | null>(null);
const dragOrigin = ref<'pool' | 'slot'>('pool');

function normalizeToken(raw: unknown, index: number): Token | null {
  if (typeof raw === 'string') {
    const text = raw.trim();
    return text ? { id: `t${index}`, text } : null;
  }
  const obj = asRecord(raw);
  const text = asString(obj.text ?? obj.word ?? obj.value ?? obj.label ?? obj.content ?? '').trim();
  if (!text) return null;
  return { id: asString(obj.id ?? obj.tokenId ?? `t${index}`, `t${index}`), text };
}

const tokens = computed<Token[]>(() => {
  const p = asRecord(props.node.props);
  const raw = p.tokens ?? p.items ?? p.words ?? p.chunks ?? p.segments ?? p.options;
  if (!Array.isArray(raw)) return [];
  return raw.map((item, index) => normalizeToken(item, index)).filter((item): item is Token => Boolean(item));
});

function normalizeAnswerTexts(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    const out = raw.map((item) => {
      if (typeof item === 'string') {
        const byId = tokens.value.find((token) => token.id === item);
        return byId ? byId.text : item;
      }
      const obj = asRecord(item);
      return asString(obj.text ?? obj.word ?? obj.value ?? '');
    });
    return out.map((text) => text.trim()).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  return null;
}

const expected = computed<{ texts: string[] | null; raw: string } | null>(() => {
  const p = asRecord(props.node.props);
  const raw = p.answer ?? p.correctOrder ?? p.correctAnswer ?? p.answerKey ?? p.solution;
  const texts = normalizeAnswerTexts(raw);
  if (!texts) return null;
  return { texts, raw: typeof raw === 'string' ? raw : texts.join(' ') };
});

const rawState = computed(() => asRecord(ctx.state[props.node.id]));
const order = computed<string[]>(() => {
  const raw = rawState.value.order ?? rawState.value.selectedOrder;
  if (!Array.isArray(raw)) return [];
  const valid = new Set(tokens.value.map((token) => token.id));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item) continue;
    let tokenId = valid.has(item) ? item : tokens.value.find((token) => token.text === item)?.id ?? '';
    if (!tokenId && raw === rawState.value.selectedOrder) continue;
    if (!tokenId || !valid.has(tokenId) || seen.has(tokenId)) continue;
    seen.add(tokenId);
    out.push(tokenId);
  }
  return out;
});
const submitted = computed(() => rawState.value.submitted === true);
const correct = computed(() => (typeof rawState.value.correct === 'boolean' ? rawState.value.correct : null));
const pending = computed(() => rawState.value.pending === true);
const feedback = computed(() => asString(rawState.value.feedback ?? rawState.value.explanation ?? ''));
const attempts = computed(() => (typeof rawState.value.attempts === 'number' ? rawState.value.attempts : 0));

const poolTokens = computed(() => tokens.value.filter((token) => !order.value.includes(token.id)));
const orderedTokens = computed(() =>
  order.value
    .map((id) => tokens.value.find((token) => token.id === id))
    .filter((token): token is Token => Boolean(token)),
);

function norm(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\s+([,.!?;:])/g, '$1');
}

function localCheck(orderTexts: string[]): boolean | null {
  const target = expected.value;
  if (!target) return null;
  const joined = norm(orderTexts.join(' '));
  const compactJoined = norm(orderTexts.join('')).replace(/\s+/g, '');
  if (target.texts && target.texts.length > 1 && orderTexts.length === target.texts.length) {
    const targetArray = target.texts.map(norm);
    if (targetArray.every((text, index) => text === norm(orderTexts[index]))) return true;
  }
  if (joined === norm(target.raw)) return true;
  const compactTarget = norm(target.raw).replace(/\s+/g, '');
  if (compactJoined === compactTarget) return true;
  if (target.texts && target.texts.length === 1) {
    const single = norm(target.texts[0]);
    if (joined === single || compactJoined === single.replace(/\s+/g, '')) return true;
    const targetWords = single.split(' ').filter(Boolean);
    if (targetWords.length === orderTexts.length && targetWords.every((word, index) => word === norm(orderTexts[index]))) {
      return true;
    }
  }
  return false;
}

function writeState(patch: Record<string, unknown>): void {
  ctx.updateNodeState(props.node.id, { ...rawState.value, ...patch });
}

function appendToken(id: string, beforeId?: string): void {
  if (ctx.readonly || submitted.value) return;
  if (order.value.includes(id)) return;
  if (beforeId && order.value.includes(beforeId)) {
    const next = [...order.value];
    const at = next.indexOf(beforeId);
    next.splice(at, 0, id);
    writeState({ order: next });
  } else {
    writeState({ order: [...order.value, id] });
  }
}

function removeToken(id: string): void {
  if (ctx.readonly || submitted.value) return;
  writeState({ order: order.value.filter((item) => item !== id) });
}

function clickPoolToken(id: string): void {
  appendToken(id);
}

function clickSlotToken(id: string): void {
  removeToken(id);
}

function onPoolDragStart(event: DragEvent, id: string): void {
  dragTokenId.value = id;
  dragOrigin.value = 'pool';
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
  }
}

function onSlotDragStart(event: DragEvent, id: string): void {
  dragTokenId.value = id;
  dragOrigin.value = 'slot';
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
  }
}

function onDropOnSlot(event: DragEvent, beforeId?: string): void {
  event.preventDefault();
  const id = dragTokenId.value || event.dataTransfer?.getData('text/plain') || '';
  if (!id) return;
  const tokenExists = tokens.value.some((token) => token.id === id);
  if (!tokenExists) return;
  if (dragOrigin.value === 'slot' && order.value.includes(id)) {
    if (ctx.readonly || submitted.value) return;
    const next = order.value.filter((item) => item !== id);
    if (beforeId && next.includes(beforeId)) {
      const at = next.indexOf(beforeId);
      next.splice(at, 0, id);
    } else {
      next.push(id);
    }
    writeState({ order: next });
  } else {
    appendToken(id, beforeId);
  }
  dragTokenId.value = null;
}

function onDropOnPool(event: DragEvent): void {
  event.preventDefault();
  const id = dragTokenId.value;
  if (id && order.value.includes(id)) removeToken(id);
  dragTokenId.value = null;
}

function normalizeGraded(result: UiActionResult): { correct?: boolean; explanationZh?: string } {
  const graded = asRecord(result.response?.gradedResult);
  return {
    correct: typeof graded.correct === 'boolean' ? graded.correct : undefined,
    explanationZh: asString(graded.explanationZh ?? graded.explanation ?? graded.message ?? '').trim() || undefined,
  };
}

async function submit(): Promise<void> {
  if (ctx.readonly || submitted.value) return;
  const orderTexts = orderedTokens.value.map((token) => token.text);
  if (orderTexts.length === 0) {
    ctx.notify('请先排出词组顺序。');
    return;
  }
  const payload = {
    order: orderTexts,
    tokens: orderTexts,
    selectedOrder: order.value,
    sentence: orderTexts.join(' '),
    nodeId: props.node.id,
    attempts: attempts.value + 1,
  };
  const action = props.node.events?.onSubmit ?? props.node.events?.onCheck ?? props.node.events?.submit;
  if (action) {
    const result = await ctx.callAction(props.node.id, action, payload);
    if (result.queued) {
      writeState({
        submitted: true,
        correct: null,
        pending: true,
        attempts: attempts.value + 1,
        feedback: '离线已保存，联网后自动判分并同步。',
      });
      return;
    }
    if (!result.ok) {
      writeState({ feedback: result.error || '提交失败，请稍后重试。' });
      return;
    }
    const graded = normalizeGraded(result);
    const correct =
      graded.correct !== undefined ? graded.correct : localCheck(orderTexts);
    if (serverPatchFor(result, props.node.id)) return;
    writeState({
      submitted: true,
      correct,
      pending: false,
      attempts: attempts.value + 1,
      feedback:
        graded.explanationZh ||
        (correct === true
          ? '语序正确！'
          : correct === false
            ? '语序还不正确，可以调整后重试。'
            : '已提交，等待核对。'),
    });
    return;
  }
  if (expected.value) {
    const isCorrect = localCheck(orderTexts);
    writeState({
      submitted: true,
      correct: isCorrect,
      pending: false,
      attempts: attempts.value + 1,
      feedback: isCorrect ? '语序正确！' : '语序还不正确，可以再试一次。',
    });
    return;
  }
  if (ctx.bus?.performAction) {
    const result = await ctx.callAction(
      props.node.id,
      { kind: 'server_deterministic', endpoint: 'check_reorder', payload: payload },
      payload,
    );
    if (result.queued) {
      writeState({
        submitted: true,
        correct: null,
        pending: true,
        attempts: attempts.value + 1,
        feedback: '离线已保存，联网后自动判分并同步。',
      });
      return;
    }
    const graded = normalizeGraded(result);
    if (result.ok) {
      writeState({
        submitted: true,
        correct: graded.correct ?? null,
        pending: false,
        attempts: attempts.value + 1,
        feedback:
          graded.explanationZh ||
          (graded.correct === true ? '语序正确！' : graded.correct === false ? '语序还不正确，可以再试一次。' : '已提交。'),
      });
    } else {
      writeState({ feedback: result.error || '提交失败，请稍后重试。' });
    }
    return;
  }
  writeState({
    submitted: true,
    correct: null,
    attempts: attempts.value + 1,
    feedback: '已记录你的排序。',
  });
}

function reset(): void {
  if (ctx.readonly) return;
  writeState({ order: [], submitted: false, correct: null, pending: false, feedback: '' });
}
</script>

<template>
  <div class="ink-ui-block ink-reorder" data-ui-block="DragReorderBlock" :data-ui-node-id="node.id">
    <p v-if="asString(asRecord(node.props).prompt ?? asRecord(node.props).instructions)" class="ink-block-prompt">
      {{ asString(asRecord(node.props).prompt ?? asRecord(node.props).instructions) }}
    </p>
    <div
      class="ink-reorder-slot"
      :class="{ 'is-over': dragTokenId !== null }"
      data-reorder-slot
      aria-label="已选顺序"
      @dragover.prevent
      @drop="onDropOnSlot($event)"
    >
      <span v-if="orderedTokens.length === 0" class="ink-reorder-hint">点击下方词组或拖到这里排序</span>
      <button
        v-for="token in orderedTokens"
        :key="token.id"
        type="button"
        class="ink-token is-ordered"
        draggable="true"
        data-reorder-token
        data-reorder-token-in-slot
        :data-token-id="token.id"
        :disabled="ctx.readonly || submitted"
        @click="clickSlotToken(token.id)"
        @dragstart="onSlotDragStart($event, token.id)"
        @dragover.prevent
        @drop.stop="onDropOnSlot($event, token.id)"
      >
        {{ token.text }}
      </button>
    </div>
    <div
      class="ink-reorder-pool"
      data-reorder-pool
      aria-label="可选词组"
      @dragover.prevent
      @drop="onDropOnPool($event)"
    >
      <button
        v-for="token in poolTokens"
        :key="token.id"
        type="button"
        class="ink-token"
        draggable="true"
        data-reorder-token
        :data-token-id="token.id"
        :disabled="ctx.readonly || submitted"
        @click="clickPoolToken(token.id)"
        @dragstart="onPoolDragStart($event, token.id)"
      >
        {{ token.text }}
      </button>
    </div>
    <div class="ink-drill-actions">
      <button
        type="button"
        class="ink-btn ink-btn-primary"
        data-reorder-submit
        :disabled="ctx.readonly || submitted || order.length === 0"
        @click="submit"
      >
        检查语序
      </button>
      <button
        v-if="order.length > 0 && !submitted"
        type="button"
        class="ink-btn"
        data-reorder-clear
        :disabled="ctx.readonly"
        @click="writeState({ order: [] })"
      >
        清空
      </button>
      <button
        v-if="submitted"
        type="button"
        class="ink-btn"
        data-reorder-reset
        :disabled="ctx.readonly"
        @click="reset"
      >
        再试一次
      </button>
    </div>
    <div
      v-if="submitted || feedback"
      class="ink-feedback"
      :class="{
        'is-correct': submitted && correct === true,
        'is-wrong': submitted && correct === false,
        'is-pending': submitted && pending,
      }"
      data-reorder-feedback
      role="status"
    >
      {{ feedback || (correct === true ? '语序正确！' : '语序还不正确。') }}
    </div>
  </div>
</template>
