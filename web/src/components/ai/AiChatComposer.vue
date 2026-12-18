<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { ArrowUp, Brain, Compass, Sparkles, Square, Zap } from 'lucide-vue-next';
import type { AiTeachingStyle, AiThinkingMode } from '../../api/ai';

const props = withDefaults(
  defineProps<{
    modelValue: string;
    busy?: boolean;
    canStop?: boolean;
    placeholder?: string;
    sendLabel?: string;
    compact?: boolean;
    thinkingMode?: AiThinkingMode;
    teachingStyle?: AiTeachingStyle;
    showControls?: boolean;
  }>(),
  {
    busy: false,
    canStop: false,
    placeholder: '直接问当前题目、句子，或让 AI 帮你梳理…',
    sendLabel: '发送',
    compact: false,
    thinkingMode: 'auto',
    teachingStyle: 'socratic',
    showControls: true,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: string];
  'update:thinkingMode': [value: AiThinkingMode];
  'update:teachingStyle': [value: AiTeachingStyle];
  send: [];
  stop: [];
}>();

const THINKING_OPTIONS: Array<{ value: AiThinkingMode; label: string; title: string }> = [
  { value: 'off', label: '极速', title: '关闭深度思考，快速直接回复' },
  { value: 'auto', label: '智能', title: '按题目难度自动决定是否深度思考' },
  { value: 'deep', label: '深度', title: '开启深度思考，充分剖析依据与干扰项' },
];

const textareaRef = ref<HTMLTextAreaElement | null>(null);
const composing = ref(false);

function autoResize(): void {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  const maxHeight = props.compact ? 116 : 168;
  el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
}

watch(
  () => props.modelValue,
  () => {
    void nextTick(autoResize);
  },
);

function submit() {
  if (props.busy || !props.modelValue.trim()) return;
  emit('send');
}

function handleInput(event: Event) {
  const target = event.target;
  if (target instanceof HTMLTextAreaElement) {
    emit('update:modelValue', target.value);
    autoResize();
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || composing.value) return;
  event.preventDefault();
  submit();
}

function toggleTeachingStyle() {
  emit('update:teachingStyle', props.teachingStyle === 'socratic' ? 'direct' : 'socratic');
}

function focus() {
  void nextTick(() => textareaRef.value?.focus({ preventScroll: true }));
}

defineExpose({ focus });
</script>

<template>
  <form
    class="ai-dock"
    :class="{ 'is-compact': compact, 'is-deep': thinkingMode === 'deep' }"
    @submit.prevent="submit"
  >
    <div v-if="$slots.context" class="ai-dock-context">
      <slot name="context" />
    </div>

    <textarea
      ref="textareaRef"
      :value="modelValue"
      class="ai-dock-input"
      rows="1"
      :placeholder="placeholder"
      aria-label="AI 输入"
      data-ai-input
      @input="handleInput"
      @compositionstart="composing = true"
      @compositionend="composing = false"
      @keydown="handleKeydown"
    ></textarea>

    <div class="ai-dock-bar">
      <div class="ai-dock-left">
        <slot name="tools" />

        <div
          v-if="showControls"
          class="ai-mode-seg"
          role="group"
          aria-label="思考强度"
          data-ai-thinking-selector
        >
          <button
            v-for="opt in THINKING_OPTIONS"
            :key="opt.value"
            type="button"
            class="ai-mode-btn"
            :class="{ 'is-active': thinkingMode === opt.value, 'is-deep': opt.value === 'deep' }"
            :aria-pressed="thinkingMode === opt.value ? 'true' : 'false'"
            :title="opt.title"
            :data-thinking-mode="opt.value"
            :disabled="busy"
            @click="emit('update:thinkingMode', opt.value)"
          >
            <Zap v-if="opt.value === 'off'" :size="12" aria-hidden="true" />
            <Sparkles v-else-if="opt.value === 'auto'" :size="12" aria-hidden="true" />
            <Brain v-else :size="12" aria-hidden="true" />
            <span>{{ opt.label }}</span>
          </button>
        </div>

        <button
          v-if="showControls"
          type="button"
          class="ai-style-pill"
          :class="{ 'is-direct': teachingStyle === 'direct' }"
          :title="teachingStyle === 'socratic' ? '当前：先启发带练，再揭晓思路（点击切换直接精讲）' : '当前：直接给结论与证据对比（点击切换引导带练）'"
          data-ai-teaching-style
          :disabled="busy"
          @click="toggleTeachingStyle"
        >
          <Compass :size="12" aria-hidden="true" />
          <span>{{ teachingStyle === 'socratic' ? '引导带练' : '直接精讲' }}</span>
        </button>
      </div>

      <div class="ai-dock-right">
        <slot name="row-actions" />
        <button
          v-if="canStop"
          type="button"
          class="ai-dock-stop"
          data-ai-stop
          title="停止本次回答"
          aria-label="停止本次回答"
          @click="emit('stop')"
        >
          <Square :size="13" aria-hidden="true" />
          <span>停止</span>
        </button>
        <button
          v-else
          type="submit"
          class="ai-dock-send"
          data-ai-send
          :title="sendLabel"
          :aria-label="sendLabel"
          :disabled="busy || !modelValue.trim()"
          :aria-busy="busy"
        >
          <ArrowUp :size="16" :stroke-width="2.2" aria-hidden="true" />
        </button>
      </div>
    </div>
  </form>
</template>

<style scoped>
.ai-dock {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding: 0.6rem 0.72rem 0.5rem;
  border: 1px solid var(--paper-rule);
  border-radius: 1rem;
  background: var(--paper-surface);
  box-shadow:
    0 2px 10px -6px rgba(30, 26, 18, 0.14),
    0 1px 2px rgba(30, 26, 18, 0.05);
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}

.ai-dock:focus-within {
  border-color: var(--ai-bd);
  box-shadow:
    0 6px 22px -12px rgba(79, 70, 165, 0.28),
    0 0 0 2px color-mix(in srgb, var(--ai) 12%, transparent);
}

.ai-dock.is-deep {
  border-color: color-mix(in srgb, var(--ai) 38%, var(--paper-rule));
}

.ai-dock.is-compact {
  padding: 0.48rem 0.6rem 0.42rem;
  border-radius: 0.85rem;
}

.ai-dock-context {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
}

.ai-dock-input {
  width: 100%;
  min-height: 26px;
  max-height: 168px;
  padding: 0.12rem 0.15rem;
  border: 0;
  background: transparent;
  color: var(--paper-ink);
  font: inherit;
  font-size: 0.9rem;
  line-height: 1.55;
  resize: none;
  outline: none;
}

.ai-dock-input::placeholder {
  color: var(--paper-muted);
}

.ai-dock.is-compact .ai-dock-input {
  font-size: 0.84rem;
}

.ai-dock-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding-top: 0.25rem;
  border-top: 1px solid var(--paper-rule-soft);
}

.ai-dock-left,
.ai-dock-right {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.ai-mode-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 999px;
  background: var(--paper-subtle);
}

.ai-mode-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  min-height: 26px;
  min-width: 0;
  padding: 0 0.52rem;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--paper-muted);
  font-size: 0.72rem;
  font-weight: 500;
  line-height: 1;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.ai-mode-btn:hover:not(:disabled) {
  color: var(--paper-ink);
}

.ai-mode-btn.is-active {
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(24, 20, 14, 0.1);
}

.ai-mode-btn.is-active.is-deep {
  background: var(--ai-soft);
  color: var(--ai);
}

.ai-style-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.22rem;
  min-height: 28px;
  min-width: 0;
  padding: 0 0.55rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
  font-weight: 500;
  white-space: nowrap;
}

.ai-style-pill:hover:not(:disabled) {
  border-color: var(--ai-bd);
  color: var(--ai);
}

.ai-style-pill.is-direct {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
}

:slotted(.ai-composer-new) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 32px;
  width: 32px;
  min-height: 32px;
  height: 32px;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 999px;
  background: transparent;
  color: var(--paper-muted);
}

:slotted(.ai-composer-new:hover) {
  color: var(--ai);
  border-color: var(--ai-bd);
  background: var(--ai-soft);
}

.ai-dock-send {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 34px;
  width: 34px;
  min-height: 34px;
  height: 34px;
  border: 0;
  border-radius: 999px;
  background: var(--brand);
  color: var(--brand-fg);
  transition: transform 0.12s ease, background-color 0.14s ease, opacity 0.14s ease;
}

.ai-dock-send:hover:not(:disabled) {
  background: var(--brand-hover);
  transform: translateY(-1px);
}

.ai-dock-send:disabled {
  opacity: 0.35;
}

.ai-dock-stop {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  flex: none;
  min-height: 34px;
  min-width: 0;
  padding: 0 0.7rem;
  border: 1px solid var(--wrong-bd);
  border-radius: 999px;
  background: var(--wrong-bg);
  color: var(--wrong);
  font-size: 0.74rem;
  font-weight: 600;
}
</style>
