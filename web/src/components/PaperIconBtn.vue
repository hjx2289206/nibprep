<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useAttrs } from 'vue';

defineOptions({ inheritAttrs: false });

const props = withDefaults(
  defineProps<{
    label: string;
    disabled?: boolean;
    active?: boolean;
    tone?: 'ink' | 'amber';
    type?: 'button' | 'submit' | 'reset';
  }>(),
  {
    disabled: false,
    active: false,
    tone: 'ink',
    type: 'button',
  },
);

const attrs = useAttrs();
const buttonRef = ref<HTMLButtonElement | null>(null);

const passAttrs = computed(() => {
  const out: Record<string, unknown> = {};
  const source = attrs as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (key === 'onClick') continue;
    out[key] = source[key];
  }
  return out;
});

let penStart: { pointerId: number; x: number; y: number; at: number } | null = null;
let lastPenAt = 0;
let suppressClick = false;
let suppressTimer: ReturnType<typeof setTimeout> | undefined;

function clearSuppressTimer() {
  if (suppressTimer !== undefined) {
    clearTimeout(suppressTimer);
    suppressTimer = undefined;
  }
}

function onPointerDown(event: PointerEvent) {
  const now = Date.now();
  if (event.pointerType === 'pen') lastPenAt = now;
  const fromPen = event.pointerType === 'pen' || (lastPenAt > 0 && now - lastPenAt <= 400);
  if (!fromPen) {
    penStart = null;
    suppressClick = false;
    clearSuppressTimer();
    return;
  }
  penStart = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, at: now };
  suppressClick = false;
  clearSuppressTimer();
}

function suppressNextClick() {
  suppressClick = true;
  clearSuppressTimer();
  suppressTimer = setTimeout(() => {
    suppressClick = false;
    suppressTimer = undefined;
  }, 400);
}

function onPointerMove(event: PointerEvent) {
  if (!penStart || event.pointerId !== penStart.pointerId) return;
  if (Math.hypot(event.clientX - penStart.x, event.clientY - penStart.y) > 4) {
    suppressNextClick();
  }
}

function onPointerUp(event: PointerEvent) {
  if (event.pointerType === 'pen') lastPenAt = Date.now();
  if (!penStart || event.pointerId !== penStart.pointerId) return;
  const distance = Math.hypot(event.clientX - penStart.x, event.clientY - penStart.y);
  const elapsed = Date.now() - penStart.at;
  if (distance > 4 || elapsed >= 260) suppressNextClick();
  penStart = null;
}

function onPointerCancel() {
  penStart = null;
  suppressClick = false;
  clearSuppressTimer();
}

function invokeClick(event: MouseEvent) {
  const handler = (attrs as Record<string, unknown>).onClick;
  if (Array.isArray(handler)) {
    for (const fn of handler) {
      if (typeof fn === 'function') fn(event);
    }
  } else if (typeof handler === 'function') {
    handler(event);
  }
}

function onClick(event: MouseEvent) {
  if (suppressClick) {
    suppressClick = false;
    clearSuppressTimer();
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  invokeClick(event);
}

onBeforeUnmount(clearSuppressTimer);

defineExpose({
  focus: (options?: FocusOptions) => buttonRef.value?.focus(options),
  blur: () => buttonRef.value?.blur(),
  el: buttonRef,
});
</script>

<template>
  <button
    ref="buttonRef"
    v-bind="passAttrs"
    :type="props.type"
    class="paper-icon-btn"
    :class="{ 'is-active': props.active, 'is-amber': props.tone === 'amber' }"
    :aria-label="props.label"
    :title="props.label"
    :disabled="props.disabled"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @click="onClick"
  >
    <slot />
  </button>
</template>

<style scoped>
.paper-icon-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
  min-width: 0;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--paper-muted, #756f65);
  line-height: 1;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition:
    background-color 0.14s ease,
    color 0.14s ease;
}

/* 视觉占位保持紧凑，真实触控热区扩展至 42×42px。 */
.paper-icon-btn::after {
  content: '';
  position: absolute;
  inset: -6px;
  border-radius: 12px;
}

.paper-icon-btn :deep(svg) {
  width: 18px;
  height: 18px;
  stroke-width: 1.75;
  flex: 0 0 auto;
  pointer-events: none;
}

.paper-icon-btn:hover:not(:disabled),
.paper-icon-btn:active:not(:disabled) {
  background: color-mix(in srgb, var(--paper-ink) 7%, transparent);
  color: var(--paper-ink);
}

.paper-icon-btn.is-active {
  background: var(--select-bg);
  color: var(--select-fg);
  box-shadow: inset 0 0 0 1px var(--select-bd);
}

.paper-icon-btn.is-active.is-amber {
  background: var(--warn-bg);
  color: var(--warn);
  box-shadow: inset 0 0 0 1px var(--warn-bd);
}

.paper-icon-btn.is-active:hover:not(:disabled),
.paper-icon-btn.is-active:active:not(:disabled) {
  background: var(--select-bg);
  color: var(--select-fg);
}

.paper-icon-btn.is-active.is-amber:hover:not(:disabled),
.paper-icon-btn.is-active.is-amber:active:not(:disabled) {
  background: var(--warn-bg);
  color: var(--warn);
}

.paper-icon-btn:disabled {
  opacity: 0.32;
  pointer-events: none;
  cursor: not-allowed;
}
</style>
