<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    label: string;
    struck?: boolean;
    selected?: boolean;
    assignedNos?: number[];
    interactive?: boolean;
    disabled?: boolean;
    ariaLabel?: string;
    title?: string;
  }>(),
  {
    struck: false,
    selected: false,
    assignedNos: () => [],
    interactive: true,
    disabled: false,
  },
);

const emit = defineEmits<{
  (e: 'toggle'): void;
}>();

const resolvedAriaLabel = computed(
  () => props.ariaLabel ?? `段落 ${props.label}，${props.struck ? '已划除' : '未划除'}`,
);

const resolvedTitle = computed(() => {
  if (props.title) return props.title;
  if (!props.interactive) return `段落 ${props.label}`;
  return props.struck ? `段落 ${props.label}：已划除，点击取消` : `段落 ${props.label}：点击划除`;
});

function handleClick(event: MouseEvent) {
  if (!props.interactive || props.disabled) return;
  event.stopPropagation();
  emit('toggle');
}
</script>

<template>
  <button
    v-if="interactive"
    type="button"
    class="paragraph-label is-interactive"
    :class="{
      'is-struck': struck,
      'is-selected': selected,
      'is-disabled': disabled,
    }"
    :disabled="disabled"
    :aria-pressed="struck"
    :aria-label="resolvedAriaLabel"
    :title="resolvedTitle"
    :data-paragraph-label="label"
    :data-struck="struck ? 'true' : 'false'"
    data-paper-interactive
    @click="handleClick"
  >
    <span class="paragraph-label__letter">{{ label }}</span>
    <span v-if="assignedNos.length > 0" class="paragraph-label__nos" aria-hidden="true">
      {{ assignedNos.join(' ') }}
    </span>
    <svg
      v-if="struck"
      class="paragraph-label__slash"
      viewBox="0 0 28 24"
      focusable="false"
      aria-hidden="true"
      data-paragraph-strike
    >
      <path d="M4 18.5 C9 17.2 14.5 11.8 22.5 4.5" />
    </svg>
  </button>
  <span
    v-else
    class="paragraph-label"
    :class="{ 'is-struck': struck, 'is-selected': selected }"
    :aria-label="resolvedAriaLabel"
    :title="resolvedTitle"
    :data-paragraph-label="label"
    :data-struck="struck ? 'true' : 'false'"
  >
    <span class="paragraph-label__letter">{{ label }}</span>
    <span v-if="assignedNos.length > 0" class="paragraph-label__nos" aria-hidden="true">
      {{ assignedNos.join(' ') }}
    </span>
    <svg
      v-if="struck"
      class="paragraph-label__slash"
      viewBox="0 0 28 24"
      focusable="false"
      aria-hidden="true"
      data-paragraph-strike
    >
      <path d="M4 18.5 C9 17.2 14.5 11.8 22.5 4.5" />
    </svg>
  </span>
</template>

<style scoped>
.paragraph-label {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.45rem;
  min-height: 1.25rem;
  padding: 0 0.3rem;
  border: 0;
  border-radius: 4px;
  background: var(--brand);
  color: var(--brand-fg);
  font-family: inherit;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.02em;
  vertical-align: baseline;
}

.paragraph-label.is-interactive {
  cursor: pointer;
  touch-action: manipulation;
}

.paragraph-label.is-interactive:active {
  transform: translateY(0.5px);
}

.paragraph-label.is-interactive:focus-visible {
  outline: 2px solid var(--select-bd);
  outline-offset: 2px;
}

.paragraph-label.is-selected {
  box-shadow: 0 0 0 2px var(--evidence-bd);
}

.paragraph-label.is-disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.paragraph-label__letter {
  position: relative;
  z-index: 1;
}

.paragraph-label__nos {
  position: absolute;
  right: -0.38rem;
  bottom: -0.4rem;
  z-index: 1;
  padding: 0 1px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--paper-surface) 92%, transparent);
  color: var(--paper-ink);
  font-size: 7.5px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
}

.paragraph-label__slash {
  position: absolute;
  top: -0.22rem;
  left: -0.2rem;
  z-index: 2;
  width: calc(100% + 0.4rem);
  height: calc(100% + 0.44rem);
  overflow: visible;
  pointer-events: none;
}

.paragraph-label__slash path {
  fill: none;
  stroke: var(--paper-muted);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
</style>
