<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import { asRecord, asString, useUiRenderContext } from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

interface Pair {
  key: string;
  left: string;
  right: string;
}

function normalizePair(raw: unknown, index: number): Pair | null {
  if (Array.isArray(raw) && raw.length >= 2) {
    const left = asString(raw[0]).trim();
    const right = asString(raw[1]).trim();
    return left && right ? { key: `p${index}`, left, right } : null;
  }
  if (!isPlainObject(raw)) return null;
  const left = asString(raw.left ?? raw.term ?? raw.phrase ?? raw.source ?? raw.prompt ?? '').trim();
  const right = asString(raw.right ?? raw.meaning ?? raw.equivalent ?? raw.target ?? raw.match ?? '').trim();
  if (!left || !right) return null;
  return { key: asString(raw.id ?? `p${index}`, `p${index}`), left, right };
}

const pairs = computed<Pair[]>(() => {
  const p = asRecord(props.node.props);
  const raw = p.pairs ?? p.items ?? p.matches ?? p.entries;
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizePair).filter((pair): pair is Pair => Boolean(pair));
});

function hashString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return hash;
}

const shuffledRight = computed<Pair[]>(() => {
  const list = [...pairs.value];
  if (list.length < 3) return list.reverse();
  // Deterministic shuffle so revisiting a workspace keeps the same order.
  const seed = hashString(props.node.id);
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = (seed + i * 7 + list[i].right.length) % (i + 1);
    const temp = list[i];
    list[i] = list[j];
    list[j] = temp;
  }
  return list;
});

const rawState = computed(() => asRecord(ctx.state[props.node.id]));
const matchedKeys = computed<string[]>(() => {
  const raw = rawState.value.matched;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
});
const selectedLeftKey = computed(() => asString(rawState.value.selectedLeft ?? ''));
const selectedRightKey = computed(() => asString(rawState.value.selectedRight ?? ''));
const wrongKeys = computed<string[]>(() => {
  const raw = rawState.value.wrong;
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
});
const note = computed(() => asString(rawState.value.note ?? ''));
const complete = computed(() => pairs.value.length > 0 && matchedKeys.value.length >= pairs.value.length);

function writeState(patch: Record<string, unknown>): void {
  ctx.updateNodeState(props.node.id, { ...rawState.value, ...patch });
}

function isMatched(key: string): boolean {
  return matchedKeys.value.includes(key);
}

function selectLeft(pair: Pair): void {
  if (ctx.readonly || isMatched(pair.key)) return;
  const right = selectedRightKey.value;
  if (right) {
    evaluate(pair.key, right);
    return;
  }
  writeState({ selectedLeft: selectedLeftKey.value === pair.key ? '' : pair.key, note: '' });
}

function selectRight(pair: Pair): void {
  if (ctx.readonly || isMatched(pair.key)) return;
  const left = selectedLeftKey.value;
  if (left) {
    evaluate(left, pair.key);
    return;
  }
  writeState({ selectedRight: selectedRightKey.value === pair.key ? '' : pair.key, note: '' });
}

function evaluate(leftKey: string, rightKey: string): void {
  if (leftKey === rightKey && pairs.value.some((pair) => pair.key === leftKey)) {
    const nextMatched = [...new Set([...matchedKeys.value, leftKey])];
    writeState({
      matched: nextMatched,
      selectedLeft: '',
      selectedRight: '',
      wrong: [],
      note: nextMatched.length >= pairs.value.length ? '全部配对完成！' : '',
    });
    if (nextMatched.length >= pairs.value.length) {
      const action = props.node.events?.onComplete ?? props.node.events?.onMatchAll;
      if (action) {
        void ctx.callAction(props.node.id, action, { matched: nextMatched });
      }
    }
    return;
  }
  const wrong = leftKey && rightKey ? [leftKey, rightKey] : [];
  writeState({
    selectedLeft: '',
    selectedRight: '',
    wrong,
    note: '这两项不匹配，再想一想。',
  });
}

function reset(): void {
  if (ctx.readonly) return;
  writeState({ matched: [], selectedLeft: '', selectedRight: '', wrong: [], note: '' });
}
</script>

<template>
  <div class="ink-ui-block ink-pair-match" data-ui-block="PairMatchBlock" :data-ui-node-id="node.id">
    <p v-if="asString(asRecord(node.props).prompt ?? asRecord(node.props).instructions)" class="ink-block-prompt">
      {{ asString(asRecord(node.props).prompt ?? asRecord(node.props).instructions) }}
    </p>
    <div class="ink-pair-columns">
      <div class="ink-pair-col" aria-label="左侧项目">
        <button
          v-for="pair in pairs"
          :key="`left-${pair.key}`"
          type="button"
          class="ink-pair-item"
          :class="{
            'is-selected': selectedLeftKey === pair.key,
            'is-matched': isMatched(pair.key),
            'is-wrong': wrongKeys.includes(pair.key),
          }"
          data-pair-left
          :data-pair-key="pair.key"
          :disabled="ctx.readonly || isMatched(pair.key)"
          @click="selectLeft(pair)"
        >
          {{ pair.left }}
        </button>
      </div>
      <div class="ink-pair-col" aria-label="右侧项目">
        <button
          v-for="pair in shuffledRight"
          :key="`right-${pair.key}`"
          type="button"
          class="ink-pair-item"
          :class="{
            'is-selected': selectedRightKey === pair.key,
            'is-matched': isMatched(pair.key),
            'is-wrong': wrongKeys.includes(pair.key),
          }"
          data-pair-right
          :data-pair-key="pair.key"
          :disabled="ctx.readonly || isMatched(pair.key)"
          @click="selectRight(pair)"
        >
          {{ pair.right }}
        </button>
      </div>
    </div>
    <div v-if="complete || note" class="ink-pair-foot">
      <p class="ink-block-note" role="status" data-pair-note>{{ note }}</p>
      <button
        v-if="complete"
        type="button"
        class="ink-btn ink-btn-mini"
        data-pair-reset
        :disabled="ctx.readonly"
        @click="reset"
      >
        重新配对
      </button>
    </div>
  </div>
</template>
