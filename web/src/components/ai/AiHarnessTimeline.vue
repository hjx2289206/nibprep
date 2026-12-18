<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  LoaderCircle,
  Lock,
  Wrench,
} from 'lucide-vue-next';
import type { AiRunStatus, AiToolStep } from '../../api/ai';
import {
  ackLabel,
  formatDurationMs,
  sanitizeHarnessText,
  sanitizeThinkingSummary,
  stepIsActive,
  stepIsFailed,
  stepKey,
  summarizeToolSteps,
  toolErrorLabel,
  toolLabel,
  totalDurationMs,
} from './harness';

const props = withDefaults(
  defineProps<{
    steps?: AiToolStep[];
    reasoningSummary?: string | null;
    reasoningContent?: string | null;
    thinkingSafeOnly?: boolean;
    running?: boolean;
    runStatus?: AiRunStatus;
  }>(),
  {
    steps: () => [],
    reasoningSummary: null,
    reasoningContent: null,
    thinkingSafeOnly: false,
    running: false,
    runStatus: 'completed',
  },
);

const expanded = ref(false);
const expandedStepKey = ref<string | null>(null);
const thoughtScrollRef = ref<HTMLElement | null>(null);

const cleanReasoningSummary = computed(() => sanitizeThinkingSummary(props.reasoningSummary));
const cleanReasoningBody = computed(() => (props.reasoningContent ?? '').trim());
const hasThought = computed(() => Boolean(cleanReasoningSummary.value || cleanReasoningBody.value));
const isThinkingNow = computed(
  () => props.running && /^正在/.test(cleanReasoningSummary.value),
);
const visible = computed(() => props.steps.length > 0 || hasThought.value || props.running);

watch(
  () => props.running,
  (isRunning, wasRunning) => {
    if (isRunning) {
      expanded.value = true;
      expandedStepKey.value = null;
    } else if (wasRunning) {
      expanded.value = false;
      expandedStepKey.value = null;
    }
  },
  { immediate: true },
);

watch(
  cleanReasoningBody,
  () => {
    if (!props.running || !expanded.value) return;
    void nextTick(() => {
      const el = thoughtScrollRef.value;
      if (el) el.scrollTop = el.scrollHeight;
    });
  },
);

const failedSteps = computed(() => props.steps.filter((step) => stepIsFailed(step)));
const activeStep = computed(() => props.steps.find((step) => stepIsActive(step)) ?? null);
const activeIndex = computed(() => {
  const current = activeStep.value;
  return current ? props.steps.findIndex((step) => stepKey(step) === stepKey(current)) : -1;
});

const headerText = computed(() => {
  if (props.running) {
    if (activeStep.value) {
      const position = activeIndex.value >= 0 ? ` · ${activeIndex.value + 1}/${props.steps.length}` : '';
      return `正在执行：${toolLabel(activeStep.value.toolName)}${position}`;
    }
    if (cleanReasoningSummary.value) return cleanReasoningSummary.value;
    return props.steps.length ? '正在整理思路…' : '正在连接 AI…';
  }
  const parts: string[] = [];
  if (cleanReasoningSummary.value) parts.push(cleanReasoningSummary.value);
  if (props.steps.length > 0) {
    const summary = summarizeToolSteps(props.steps);
    const failed = failedSteps.value.length ? `，${failedSteps.value.length} 步未完成` : '';
    parts.push(`执行 ${props.steps.length} 步${summary ? `（${summary}）` : ''}${failed}`);
  }
  const duration = formatDurationMs(totalDurationMs(props.steps));
  if (duration && !cleanReasoningSummary.value) parts.push(duration);
  return parts.join(' · ') || '已完成思考与操作';
});

const firstFailed = computed(() => failedSteps.value[0] ?? null);
const firstFailedText = computed(() => {
  const step = firstFailed.value;
  if (!step) return '';
  const reason = toolErrorLabel(step.error) || step.error || ackLabel(step.ack) || '工具未完成';
  return `${toolLabel(step.toolName)}：${reason}`;
});

const basisSummary = computed(() => {
  const parts: string[] = [];
  for (const step of props.steps) {
    if (stepIsActive(step)) continue;
    const raw = step.resultSummary || step.argsSummary;
    if (!raw) continue;
    const text = sanitizeHarnessText(raw, 120);
    if (text && !parts.includes(text)) parts.push(text);
    if (parts.length >= 2) break;
  }
  return parts.join(' · ');
});

function toggleExpanded(): void {
  expanded.value = !expanded.value;
  if (!expanded.value) expandedStepKey.value = null;
}

function toggleStep(step: AiToolStep): void {
  const key = stepKey(step);
  expandedStepKey.value = expandedStepKey.value === key ? null : key;
}

function stepDuration(step: AiToolStep): string {
  if (stepIsActive(step)) return '执行中…';
  return formatDurationMs(step.durationMs);
}

function stepReceipt(step: AiToolStep): string {
  const ack = ackLabel(step.ack);
  if (stepIsFailed(step)) {
    const parts = [ack, toolErrorLabel(step.error) || step.error || ''].filter(Boolean);
    return parts.join(' · ') || '未完成';
  }
  const parts = [step.resultSummary ?? '', ack].filter(Boolean);
  if (parts.length) return parts.join(' · ');
  if (step.ok || step.status === 'succeeded') return '已完成';
  if (stepIsActive(step)) return '执行中…';
  return '等待回执';
}
</script>

<template>
  <section
    v-if="visible"
    class="ai-harness"
    :class="{
      'is-running': running,
      'has-error': failedSteps.length > 0,
      'is-expanded': expanded,
      'has-thought': hasThought,
    }"
    data-ai-harness
    :data-ai-harness-state="running ? 'running' : 'done'"
    :data-ai-harness-expanded="expanded ? 'true' : 'false'"
    :data-ai-harness-error-count="String(failedSteps.length)"
  >
    <button
      type="button"
      class="ai-harness-head"
      data-ai-harness-toggle
      :aria-expanded="expanded ? 'true' : 'false'"
      @click="toggleExpanded"
    >
      <span class="ai-harness-head-main">
        <LoaderCircle v-if="running" class="ai-harness-icon is-spin" aria-hidden="true" />
        <AlertTriangle v-else-if="failedSteps.length" class="ai-harness-icon is-error" aria-hidden="true" />
        <Brain v-else-if="hasThought" class="ai-harness-icon is-thought" aria-hidden="true" />
        <Check v-else class="ai-harness-icon is-done" aria-hidden="true" />
        <span class="ai-harness-summary" data-ai-harness-summary>{{ headerText }}</span>
      </span>
      <span class="ai-harness-toggle-label">
        {{ expanded ? '收起' : '查看过程' }}
        <ChevronDown v-if="expanded" class="ai-harness-chevron" aria-hidden="true" />
        <ChevronRight v-else class="ai-harness-chevron" aria-hidden="true" />
      </span>
    </button>

    <p v-if="!expanded && firstFailed" class="ai-harness-error-line" role="alert" data-ai-harness-error>
      <AlertTriangle :size="14" aria-hidden="true" /> {{ firstFailedText }}
    </p>

    <div v-if="expanded" class="ai-harness-body" data-ai-harness-steps>
      <div v-if="hasThought" class="ai-thought-block" data-ai-thought-block>
        <div class="ai-thought-head">
          <Brain :size="13" aria-hidden="true" />
          <span data-ai-thinking-summary>{{ cleanReasoningSummary || '思考过程' }}</span>
          <span v-if="isThinkingNow" class="ai-thought-live">思考中</span>
        </div>
        <div
          v-if="cleanReasoningBody"
          ref="thoughtScrollRef"
          class="ai-thought-body"
          data-ai-thought-body
        >
          {{ cleanReasoningBody }}
        </div>
        <p v-else-if="thinkingSafeOnly" class="ai-thought-shield" data-ai-thought-shield>
          <Lock :size="12" aria-hidden="true" />
          当前题目尚未核对，为避免剧透已隐藏详细思考内容。
        </p>
      </div>

      <ol v-if="steps.length" class="ai-harness-list">
        <li v-for="step in steps" :key="stepKey(step)" class="ai-harness-item">
          <button
            type="button"
            class="ai-harness-step"
            :class="{
              'is-failed': stepIsFailed(step),
              'is-running': stepIsActive(step),
              'is-open': expandedStepKey === stepKey(step),
            }"
            data-ai-harness-step
            :data-ai-harness-tool="step.toolName"
            :data-ai-harness-step-status="step.status"
            :data-ai-harness-step-id="stepKey(step)"
            :aria-expanded="expandedStepKey === stepKey(step) ? 'true' : 'false'"
            @click="toggleStep(step)"
          >
            <span class="ai-harness-step-main">
              <LoaderCircle v-if="stepIsActive(step)" class="ai-harness-step-icon is-spin" aria-hidden="true" />
              <AlertTriangle v-else-if="stepIsFailed(step)" class="ai-harness-step-icon is-error" aria-hidden="true" />
              <Check v-else class="ai-harness-step-icon is-done" aria-hidden="true" />
              <span class="ai-harness-step-name">{{ toolLabel(step.toolName) }}</span>
              <span v-if="step.resultSummary" class="ai-harness-step-preview">
                {{ sanitizeHarnessText(step.resultSummary, 48) }}
              </span>
            </span>
            <span class="ai-harness-step-meta">
              <span v-if="stepDuration(step)" class="ai-harness-step-time">{{ stepDuration(step) }}</span>
              <ChevronDown v-if="expandedStepKey === stepKey(step)" class="ai-harness-step-chevron" aria-hidden="true" />
              <ChevronRight v-else class="ai-harness-step-chevron" aria-hidden="true" />
            </span>
          </button>

          <div v-if="expandedStepKey === stepKey(step)" class="ai-harness-detail" data-ai-harness-detail>
            <div class="ai-harness-kv">
              <span class="ai-harness-k">调用工具</span>
              <span class="ai-harness-v">
                <Wrench :size="12" aria-hidden="true" />
                {{ toolLabel(step.toolName) }}
              </span>
            </div>
            <div v-if="step.argsSummary" class="ai-harness-kv">
              <span class="ai-harness-k">目标范围</span>
              <span class="ai-harness-v">{{ sanitizeHarnessText(step.argsSummary, 160) }}</span>
            </div>
            <div class="ai-harness-kv">
              <span class="ai-harness-k">执行结果</span>
              <span class="ai-harness-v" :class="{ 'is-error': stepIsFailed(step) }">{{ stepReceipt(step) }}</span>
            </div>
          </div>
        </li>
      </ol>

      <p v-if="!running && basisSummary && !steps.length" class="ai-harness-basis">
        依据：{{ basisSummary }}
      </p>
    </div>
  </section>
</template>

<style scoped>
.ai-harness {
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.7rem;
  background: color-mix(in srgb, var(--paper-subtle) 65%, var(--paper-surface));
  overflow: hidden;
  transition: border-color 0.16s ease, background-color 0.16s ease;
}

.ai-harness.is-running {
  border-color: var(--ai-bd);
  background: color-mix(in srgb, var(--ai-soft) 55%, var(--paper-surface));
}

.ai-harness.has-error {
  border-color: var(--wrong-bd);
}

.ai-harness-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  width: 100%;
  min-height: 36px;
  padding: 0.42rem 0.72rem;
  border: 0;
  background: transparent;
  color: var(--paper-ink-soft);
  font-size: 0.76rem;
  text-align: left;
}

.ai-harness-head:hover {
  background: color-mix(in srgb, var(--paper-hover) 70%, transparent);
}

.ai-harness-head-main {
  display: inline-flex;
  align-items: center;
  gap: 0.42rem;
  min-width: 0;
  flex: 1 1 auto;
}

.ai-harness-summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--paper-ink);
}

.ai-harness-icon,
.ai-harness-step-icon {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
}

.ai-harness-icon.is-thought {
  color: var(--ai);
}

.ai-harness-icon.is-done,
.ai-harness-step-icon.is-done {
  color: var(--correct);
}

.ai-harness-icon.is-error,
.ai-harness-step-icon.is-error {
  color: var(--wrong);
}

.ai-harness-icon.is-spin,
.ai-harness-step-icon.is-spin {
  color: var(--ai);
  animation: ai-harness-spin 0.9s linear infinite;
}

@keyframes ai-harness-spin {
  to {
    transform: rotate(360deg);
  }
}

.ai-harness-toggle-label {
  display: inline-flex;
  align-items: center;
  gap: 0.18rem;
  flex: 0 0 auto;
  color: var(--paper-muted);
  font-size: 0.7rem;
  white-space: nowrap;
}

.ai-harness-chevron,
.ai-harness-step-chevron {
  width: 13px;
  height: 13px;
}

.ai-harness-error-line {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin: 0;
  padding: 0.3rem 0.72rem 0.42rem;
  border-top: 1px solid var(--wrong-bd);
  background: var(--wrong-bg);
  color: var(--wrong);
  font-size: 0.72rem;
}

.ai-harness-body {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.45rem 0.72rem 0.62rem;
  border-top: 1px solid var(--paper-rule-soft);
}

.ai-thought-block {
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
  padding-left: 0.65rem;
  border-left: 2px solid var(--ai-bd);
}

.ai-thought-head {
  display: inline-flex;
  align-items: center;
  gap: 0.32rem;
  color: var(--ai);
  font-size: 0.71rem;
  font-weight: 600;
}

.ai-thought-live {
  padding: 0.04rem 0.35rem;
  border-radius: 999px;
  background: var(--ai-soft);
  color: var(--ai);
  font-size: 0.64rem;
  font-weight: 600;
}

.ai-thought-body {
  max-height: 210px;
  overflow-y: auto;
  overscroll-behavior: contain;
  color: var(--paper-ink-soft);
  font-size: 0.75rem;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding-right: 0.2rem;
}

.ai-thought-shield {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.72rem;
}

.ai-harness-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.24rem;
}

.ai-harness-item {
  display: flex;
  flex-direction: column;
}

.ai-harness-step {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  width: 100%;
  min-height: 30px;
  padding: 0.24rem 0.45rem;
  border: 1px solid transparent;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--paper-ink-soft);
  font-size: 0.73rem;
  text-align: left;
}

.ai-harness-step:hover,
.ai-harness-step.is-open {
  background: var(--paper-surface);
  border-color: var(--paper-rule-soft);
}

.ai-harness-step.is-failed {
  color: var(--wrong);
}

.ai-harness-step-main {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
  flex: 1 1 auto;
}

.ai-harness-step-name {
  flex: 0 0 auto;
  font-weight: 500;
  color: var(--paper-ink);
}

.ai-harness-step.is-failed .ai-harness-step-name {
  color: var(--wrong);
}

.ai-harness-step-preview {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--paper-muted);
  font-size: 0.7rem;
}

.ai-harness-step-meta {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  flex: 0 0 auto;
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.ai-harness-detail {
  margin: 0.15rem 0 0.25rem 1.35rem;
  padding: 0.42rem 0.55rem;
  border-left: 2px solid var(--paper-rule);
  border-radius: 0 0.4rem 0.4rem 0;
  background: var(--paper-surface);
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
  font-size: 0.71rem;
}

.ai-harness-kv {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
}

.ai-harness-k {
  flex: 0 0 4.2rem;
  color: var(--paper-muted);
}

.ai-harness-v {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-width: 0;
  flex: 1 1 auto;
  color: var(--paper-ink);
  overflow-wrap: anywhere;
}

.ai-harness-v.is-error {
  color: var(--wrong);
}

.ai-harness-basis {
  margin: 0;
  padding-top: 0.2rem;
  color: var(--paper-muted);
  font-size: 0.7rem;
}
</style>
