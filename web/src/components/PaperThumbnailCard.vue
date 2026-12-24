<script setup lang="ts">
import { computed } from 'vue';
import type { PaperProgressSummary } from '@shared/learning/paperProgress';

export interface PaperThumbnailPartStatus {
  key: string;
  label: string;
  ready: boolean;
}

const props = defineProps<{
  paperId: string;
  title: string;
  periodLabel: string;
  examReady: boolean;
  parts: PaperThumbnailPartStatus[];
  progress: PaperProgressSummary | null;
}>();

const emit = defineEmits<{
  (e: 'open', paperId: string): void;
}>();

const pct = computed(() => Math.max(0, Math.min(100, Math.round(props.progress?.completionPct ?? 0))));
const answered = computed(() => props.progress?.answeredItems ?? 0);
const total = computed(() => props.progress?.totalItems ?? 0);
const mistakes = computed(() => props.progress?.mistakeCount ?? 0);
const isCompleted = computed(() => total.value > 0 && pct.value >= 100);
const isStarted = computed(() => answered.value > 0);
</script>

<template>
  <button
    type="button"
    class="paper-thumb"
    :class="{ 'is-partial': !examReady, 'is-completed': isCompleted }"
    :data-paper-card="paperId"
    @click="emit('open', paperId)"
  >
    <div class="paper-thumb__sheet" aria-hidden="true">
      <div class="paper-thumb__fold"></div>

      <div class="paper-thumb__top">
        <span class="paper-thumb__code">CET-4</span>
        <span class="paper-thumb__mode" :class="{ 'is-exam': examReady }">
          {{ examReady ? '可模考' : '单项练' }}
        </span>
      </div>

      <div class="paper-thumb__rule"></div>

      <div class="paper-thumb__cover">
        <span class="paper-thumb__period">{{ periodLabel }}</span>
        <span class="paper-thumb__title">{{ title }}</span>
      </div>

      <div class="paper-thumb__preview">
        <div class="paper-thumb__col">
          <span class="paper-thumb__line is-head"></span>
          <span class="paper-thumb__line"></span>
          <span class="paper-thumb__line is-mid"></span>
          <span class="paper-thumb__line is-short"></span>
        </div>
        <div class="paper-thumb__col">
          <span class="paper-thumb__line is-mid"></span>
          <span class="paper-thumb__line"></span>
          <span class="paper-thumb__line is-short"></span>
          <span class="paper-thumb__line is-mid"></span>
        </div>
      </div>

      <div class="paper-thumb__parts">
        <span
          v-for="part in parts"
          :key="part.key"
          class="paper-thumb__part"
          :class="{ 'is-ready': part.ready }"
        >
          {{ part.label }}
        </span>
      </div>

      <span v-if="isCompleted" class="paper-thumb__stamp is-done">已完成</span>
      <span v-else-if="isStarted" class="paper-thumb__stamp">{{ pct }}%</span>
    </div>

    <div class="paper-thumb__foot">
      <div class="paper-thumb__meta-row">
        <span class="paper-thumb__name">{{ title }}</span>
        <span v-if="mistakes > 0" class="paper-thumb__mistakes">错 {{ mistakes }}</span>
      </div>

      <div class="paper-thumb__sub">
        <template v-if="isStarted">
          已做 {{ answered }}/{{ total }}
        </template>
        <template v-else-if="total > 0">
          未开始 · {{ total }} 题
        </template>
        <template v-else>
          {{ examReady ? '可模考' : '单项练' }}
        </template>
      </div>

      <div
        v-if="total > 0"
        class="paper-thumb__bar"
        role="progressbar"
        :aria-valuenow="pct"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <span
          class="paper-thumb__bar-fill"
          :class="{ 'is-done': isCompleted }"
          :style="{ width: `${pct}%` }"
        ></span>
      </div>
    </div>
  </button>
</template>

<style scoped>
.paper-thumb {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.55rem;
  min-width: 0;
  padding: 0.55rem;
  border: 1px solid var(--paper-rule);
  border-radius: 12px;
  background: var(--paper-subtle);
  color: var(--paper-ink);
  text-align: left;
  cursor: pointer;
  transition:
    transform 0.16s ease,
    border-color 0.16s ease,
    box-shadow 0.16s ease,
    background-color 0.16s ease;
}

.paper-thumb:hover {
  transform: translateY(-2px);
  border-color: var(--select-bd);
  background: var(--paper-surface);
  box-shadow: 0 10px 24px -18px rgba(30, 24, 16, 0.38);
}

.paper-thumb:active {
  transform: translateY(0);
}

.paper-thumb__sheet {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  aspect-ratio: 210 / 252;
  padding: 0.65rem 0.65rem 0.55rem;
  border: 1px solid var(--paper-edge);
  border-radius: 6px;
  background: var(--paper-sheet);
  box-shadow:
    0 1px 2px rgba(30, 24, 16, 0.06),
    0 4px 10px -8px rgba(30, 24, 16, 0.25);
  overflow: hidden;
}

/* 纸张右上角轻微折角装饰 */
.paper-thumb__fold {
  position: absolute;
  top: 0;
  right: 0;
  width: 14px;
  height: 14px;
  background: linear-gradient(
    225deg,
    var(--paper-subtle) 48%,
    var(--paper-edge) 50%,
    var(--paper-hover) 56%
  );
  pointer-events: none;
}

.paper-thumb__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.3rem;
  padding-right: 0.55rem;
}

.paper-thumb__code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.62rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--paper-muted);
}

.paper-thumb__mode {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 0.38rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-muted);
  font-size: 0.6rem;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}

.paper-thumb__mode.is-exam {
  border-color: var(--brand);
  background: var(--brand);
  color: var(--brand-fg);
}

.paper-thumb__rule {
  height: 2px;
  margin-top: 0.35rem;
  border-top: 1px solid var(--paper-ink-soft);
  border-bottom: 1px solid var(--paper-rule);
  opacity: 0.45;
}

.paper-thumb__cover {
  display: flex;
  flex-direction: column;
  gap: 0.14rem;
  margin-top: 0.5rem;
}

.paper-thumb__period {
  font-size: 0.66rem;
  font-weight: 500;
  letter-spacing: 0.03em;
  color: var(--paper-muted);
}

.paper-thumb__title {
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 1.06rem;
  font-weight: 700;
  line-height: 1.2;
  color: var(--paper-ink);
}

/* 模拟真题双栏排版缩略线 */
.paper-thumb__preview {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.45rem;
  margin-top: 0.55rem;
  padding: 0.42rem 0.38rem;
  border-top: 1px dashed var(--paper-rule);
  border-bottom: 1px dashed var(--paper-rule);
}

.paper-thumb__col {
  display: flex;
  flex-direction: column;
  gap: 0.24rem;
}

.paper-thumb__line {
  display: block;
  height: 3px;
  width: 100%;
  border-radius: 2px;
  background: var(--paper-rule);
  opacity: 0.85;
}

.paper-thumb__line.is-head {
  width: 62%;
  height: 4px;
  background: var(--paper-muted);
  opacity: 0.45;
}

.paper-thumb__line.is-mid {
  width: 82%;
}

.paper-thumb__line.is-short {
  width: 54%;
}

.paper-thumb__parts {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.2rem;
  margin-top: auto;
  padding-top: 0.45rem;
}

.paper-thumb__part {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 4px;
  background: transparent;
  color: var(--paper-muted);
  font-size: 0.62rem;
  font-weight: 600;
  opacity: 0.42;
}

.paper-thumb__part.is-ready {
  border-color: var(--paper-rule);
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  opacity: 1;
}

.paper-thumb__stamp {
  position: absolute;
  right: 0.48rem;
  bottom: 2.1rem;
  padding: 0.1rem 0.36rem;
  border: 1px solid var(--select-bd);
  border-radius: 4px;
  background: color-mix(in srgb, var(--paper-sheet) 92%, transparent);
  color: var(--select-fg);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.62rem;
  font-weight: 700;
  line-height: 1.2;
}

.paper-thumb__stamp.is-done {
  border-color: var(--correct-bd);
  background: var(--correct-bg);
  color: var(--correct);
}

.paper-thumb__foot {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0 0.15rem 0.1rem;
}

.paper-thumb__meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
}

.paper-thumb__name {
  font-size: 0.84rem;
  font-weight: 700;
  color: var(--paper-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.paper-thumb__mistakes {
  flex: none;
  padding: 0.04rem 0.34rem;
  border-radius: 999px;
  background: var(--wrong-bg);
  color: var(--wrong);
  font-size: 0.66rem;
  font-weight: 700;
  line-height: 1.3;
}

.paper-thumb__sub {
  font-size: 0.72rem;
  color: var(--paper-muted);
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
}

.paper-thumb__bar {
  width: 100%;
  height: 4px;
  margin-top: 0.1rem;
  border-radius: 999px;
  background: var(--paper-rule);
  overflow: hidden;
}

.paper-thumb__bar-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--brand);
  transition: width 0.2s ease;
}

.paper-thumb__bar-fill.is-done {
  background: var(--correct);
}

@media (max-width: 639px) {
  .paper-thumb {
    padding: 0.42rem;
    gap: 0.42rem;
  }

  .paper-thumb__sheet {
    aspect-ratio: 210 / 236;
    padding: 0.5rem 0.5rem 0.45rem;
  }

  .paper-thumb__title {
    font-size: 0.96rem;
  }

  .paper-thumb__preview {
    margin-top: 0.4rem;
    padding: 0.32rem 0.28rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  .paper-thumb {
    transition: none;
  }
}
</style>
