<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ChevronDown, ChevronUp } from 'lucide-vue-next';

/**
 * Pure presentation-layer collapse for long completed AI responses.
 * Strictly independent from server-side permission redaction (`message.redacted`).
 */
const COLLAPSE_THRESHOLD_PX = 280;

const props = defineProps<{
  html: string;
  expanded: boolean;
  streaming: boolean;
}>();

const emit = defineEmits<{
  toggle: [];
}>();

const bodyRef = ref<HTMLElement | null>(null);
const overflows = ref(false);
let observer: ResizeObserver | null = null;

function measureOverflow(): void {
  const el = bodyRef.value;
  if (!el) return;
  overflows.value = el.scrollHeight > COLLAPSE_THRESHOLD_PX + 24;
}

const isCollapsed = computed(() => !props.streaming && !props.expanded && overflows.value);

onMounted(() => {
  void nextTick(measureOverflow);
  if (typeof ResizeObserver !== 'undefined' && bodyRef.value) {
    observer = new ResizeObserver(() => measureOverflow());
    observer.observe(bodyRef.value);
  }
});

watch(
  () => [props.html, props.streaming] as const,
  () => {
    void nextTick(measureOverflow);
  },
);

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
});
</script>

<template>
  <div class="ai-collapsible" :class="{ 'is-collapsed': isCollapsed }">
    <div
      ref="bodyRef"
      class="ai-assistant-content ai-markdown ai-collapsible-body"
      data-ai-message-content
      v-html="html"
    ></div>
    <button
      v-if="!streaming && overflows"
      type="button"
      class="ai-collapse-toggle"
      :aria-expanded="expanded"
      data-ai-expand-toggle
      @click="emit('toggle')"
    >
      <ChevronUp v-if="expanded" class="ai-collapse-icon" aria-hidden="true" />
      <ChevronDown v-else class="ai-collapse-icon" aria-hidden="true" />
      <span>{{ expanded ? '收起' : '展开完整讲解' }}</span>
    </button>
  </div>
</template>

<style scoped>
.ai-collapsible {
  position: relative;
}

.ai-collapsible.is-collapsed .ai-collapsible-body {
  max-height: 15.5rem;
  overflow: hidden;
  -webkit-mask-image: linear-gradient(180deg, #000 72%, transparent 100%);
  mask-image: linear-gradient(180deg, #000 72%, transparent 100%);
}

.ai-collapse-toggle {
  margin-top: 0.35rem;
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  border: 1px solid var(--paper-rule, rgba(0, 0, 0, 0.12));
  background: var(--paper-subtle, transparent);
  color: var(--paper-muted, inherit);
  font-size: 0.78rem;
  font-weight: 500;
  cursor: pointer;
}

.ai-collapse-toggle:hover {
  color: var(--paper-ink, inherit);
}

.ai-collapse-icon {
  width: 0.85rem;
  height: 0.85rem;
}
</style>
