<script setup lang="ts">
import { computed } from 'vue';
import type { WritingDiffItem, WritingDiffModel } from '@shared/ai/uiDocument';

const props = withDefaults(
  defineProps<{
    model?: WritingDiffModel | null;
    items?: WritingDiffItem[];
    accepted?: number[];
    pendingIndex?: number;
    readonly?: boolean;
  }>(),
  {
    model: null,
    items: () => [],
    accepted: () => [],
    pendingIndex: -1,
    readonly: true,
  },
);

defineSlots<{
  actions?(props: { item: WritingDiffItem; index: number; accepted: boolean }): unknown;
}>();

const resolved = computed<WritingDiffModel>(() =>
  props.model ?? { kind: 'writing_diff', items: props.items },
);

function isAccepted(index: number): boolean {
  return props.accepted.includes(index);
}
</script>

<template>
  <div class="writing-diff-content ink-writing-diff" data-writing-diff-content>
    <h4 v-if="resolved.title" class="ink-block-title">{{ resolved.title }}</h4>
    <p v-if="resolved.task" class="ink-block-prompt">{{ resolved.task }}</p>
    <p v-if="resolved.note" class="ink-block-caption">{{ resolved.note }}</p>
    <ol class="ink-diff-list">
      <li
        v-for="(item, index) in resolved.items"
        :key="index"
        class="ink-diff-item"
        :class="{ 'is-accepted': isAccepted(index) }"
        data-writing-diff-item
        :data-diff-index="index"
      >
        <div class="ink-diff-pair">
          <div class="ink-diff-col">
            <span class="ink-diff-label">初稿</span>
            <p class="ink-diff-original">{{ item.original }}</p>
          </div>
          <div class="ink-diff-col">
            <span class="ink-diff-label">改后</span>
            <p class="ink-diff-improved">{{ item.improved }}</p>
          </div>
        </div>
        <p v-if="item.minimalEdit" class="ink-diff-edit">最小改动：{{ item.minimalEdit }}</p>
        <p v-if="item.reasonZh" class="ink-diff-reason">{{ item.reasonZh }}</p>
        <div v-if="$slots.actions" class="writing-diff-actions">
          <slot name="actions" :item="item" :index="index" :accepted="isAccepted(index)" />
        </div>
      </li>
    </ol>
  </div>
</template>

<style scoped>
.writing-diff-content {
  display: grid;
  gap: 0.4rem;
  min-width: 0;
  color: var(--paper-ink);
}
.ink-block-title {
  margin: 0;
  font-size: 0.82rem;
  color: var(--paper-ink);
}
.ink-block-prompt,
.ink-block-caption {
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.72rem;
  white-space: pre-wrap;
}
.ink-diff-list {
  display: grid;
  gap: 0.5rem;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ink-diff-item {
  display: grid;
  gap: 0.35rem;
  padding: 0.5rem 0.55rem;
  border: 1px solid var(--paper-rule-soft, #e7e1d7);
  border-radius: 0.5rem;
  background: var(--paper-surface, #fffdf8);
  min-width: 0;
}
.ink-diff-item.is-accepted {
  border-color: var(--ai-bd, #c7bcf5);
  background: var(--ai-soft, #f4f1ff);
}
.ink-diff-pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 0.5rem;
}
.ink-diff-col {
  min-width: 0;
  display: grid;
  gap: 0.2rem;
}
.ink-diff-label {
  color: var(--paper-muted);
  font-size: 0.68rem;
  font-weight: 600;
}
.ink-diff-original,
.ink-diff-improved {
  margin: 0;
  font-size: 0.8rem;
  overflow-wrap: anywhere;
}
.ink-diff-improved {
  color: var(--ai, #5b4bc4);
  font-weight: 600;
}
.ink-diff-edit,
.ink-diff-reason {
  margin: 0;
  font-size: 0.76rem;
  color: var(--paper-muted);
  overflow-wrap: anywhere;
}
.writing-diff-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}
@media (max-width: 640px) {
  .ink-diff-pair {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
