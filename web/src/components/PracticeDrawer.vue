<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ChevronDown, ChevronUp, X } from 'lucide-vue-next';
import PaperIconBtn from './PaperIconBtn.vue';

const open = defineModel<boolean>({ default: false });
defineProps<{ title: string }>();

const titleId = `paper-drawer-title-${Math.random().toString(36).slice(2, 9)}`;
const closeButtonRef = ref<InstanceType<typeof PaperIconBtn> | null>(null);
const sheetRef = ref<HTMLElement | null>(null);
const expanded = ref(false);
const dragging = ref(false);
const dragOffset = ref(0);
let lastFocused: HTMLElement | null = null;
let dragPointerId: number | null = null;
let dragStartY = 0;
let dragMoved = false;
let dragStartHeight = 420;

function close() {
  open.value = false;
}

function toggleExpanded() {
  expanded.value = !expanded.value;
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && open.value) {
    close();
  }
}

function handleGripDown(event: PointerEvent) {
  if (!open.value || (event.pointerType === 'mouse' && event.button !== 0)) return;
  dragPointerId = event.pointerId;
  dragStartY = event.clientY;
  dragStartHeight = sheetRef.value?.getBoundingClientRect().height ?? 420;
  dragMoved = false;
  dragOffset.value = 0;
  dragging.value = true;
  try {
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  } catch {
    // Pointer capture is best-effort; move events still bubble inside the handle.
  }
}

function handleGripMove(event: PointerEvent) {
  if (dragPointerId === null || event.pointerId !== dragPointerId) return;
  const dy = event.clientY - dragStartY;
  if (Math.abs(dy) > 3) dragMoved = true;
  const expandedHeight = Math.min(window.innerHeight * 0.78, 720);
  const minDy = expanded.value ? -20 : -Math.max(40, expandedHeight - dragStartHeight);
  const maxDy = dragStartHeight * 0.85;
  dragOffset.value = Math.max(minDy, Math.min(dy, maxDy));
}

function handleGripEnd(event: PointerEvent) {
  if (dragPointerId === null || event.pointerId !== dragPointerId) return;
  const dy = dragOffset.value;
  try {
    if ((event.currentTarget as HTMLElement).hasPointerCapture?.(event.pointerId)) {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    }
  } catch {
    // Pointer capture may already be released by the browser.
  }
  dragPointerId = null;
  dragging.value = false;
  dragOffset.value = 0;
  if (dragMoved && dy > Math.max(96, dragStartHeight * 0.3)) {
    close();
    return;
  }
  if (dy < -48) {
    expanded.value = true;
  } else if (dy > 48) {
    expanded.value = false;
  }
}

watch(open, async (isOpen) => {
  if (isOpen) {
    lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await nextTick();
    const closeEl = closeButtonRef.value?.$el;
    if (closeEl instanceof HTMLElement) closeEl.focus({ preventScroll: true });
  } else {
    expanded.value = false;
    dragging.value = false;
    dragOffset.value = 0;
    dragPointerId = null;
    const target = lastFocused;
    lastFocused = null;
    if (target && document.contains(target)) {
      target.focus({ preventScroll: true });
    }
  }
});

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="paper-drawer">
      <aside
        v-show="open"
        ref="sheetRef"
        class="paper-drawer"
        :class="{ 'is-expanded': expanded, 'is-dragging': dragging }"
        :style="dragging ? { transform: `translateY(${dragOffset}px)` } : undefined"
        role="dialog"
        aria-modal="false"
        :aria-labelledby="titleId"
        :aria-hidden="!open"
        :inert="!open"
      >
        <div
          class="paper-drawer-handle"
          aria-hidden="true"
          @pointerdown="handleGripDown"
          @pointermove="handleGripMove"
          @pointerup="handleGripEnd"
          @pointercancel="handleGripEnd"
        >
          <span class="paper-drawer-grip"></span>
        </div>
        <header class="paper-drawer-head">
          <h2 :id="titleId" class="paper-drawer-title">{{ title }}</h2>
          <div class="paper-drawer-actions">
            <PaperIconBtn
              class="paper-drawer-toggle"
              :label="expanded ? '收回半屏' : '展开讲解'"
              :active="expanded"
              :aria-expanded="expanded"
              @click="toggleExpanded"
            >
              <ChevronDown v-if="expanded" />
              <ChevronUp v-else />
            </PaperIconBtn>
            <PaperIconBtn
              ref="closeButtonRef"
              class="paper-drawer-close"
              label="关闭"
              @click="close"
            >
              <X />
            </PaperIconBtn>
          </div>
        </header>
        <div class="paper-drawer-body">
          <slot />
        </div>
      </aside>
    </Transition>
  </Teleport>
</template>

<style scoped>
.paper-drawer-actions {
  gap: 8px;
}
</style>
