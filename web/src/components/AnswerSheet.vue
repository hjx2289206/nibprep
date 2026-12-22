<script setup lang="ts">
import { ref } from 'vue';
import { Plus } from 'lucide-vue-next';
import type { PaperStroke } from '@shared/paperInk';
import PaperPage from './PaperPage.vue';

export interface WritingStrokeDelta extends PaperStroke {
  deleted?: boolean;
}

const props = withDefaults(
  defineProps<{
    attemptId: string;
    itemId: string;
    readonly?: boolean;
    allowAddPage?: boolean;
    lineSpacing?: number;
  }>(),
  { readonly: false, allowAddPage: true, lineSpacing: 36 },
);

const emit = defineEmits<{
  (e: 'syncStrokes', changes: WritingStrokeDelta[]): void;
}>();

const currentPage = ref(1);
const pageCount = ref(1);
const knownByPage = new Map<number, Map<string, PaperStroke>>();
const paperPageRef = ref<InstanceType<typeof PaperPage> | null>(null);

function isWritingNow(): boolean {
  return paperPageRef.value?.isWritingNow?.() ?? false;
}

defineExpose({ isWritingNow });

function pageStorageKey(): string {
  return `inkprep_write_pages_${props.attemptId}_${props.itemId}`;
}

function readStoredPageCount(): number {
  try {
    const raw = Number(localStorage.getItem(pageStorageKey()));
    return Number.isInteger(raw) && raw >= 1 ? raw : 1;
  } catch {
    return 1;
  }
}

function persistPageCount() {
  try {
    localStorage.setItem(pageStorageKey(), String(pageCount.value));
  } catch {
    // Storage may be unavailable in private contexts; page count still works in-session.
  }
}

function restorePageState(strokes: PaperStroke[]) {
  currentPage.value = 1;
  pageCount.value = readStoredPageCount();
  knownByPage.clear();
  for (const stroke of strokes) {
    pageCount.value = Math.max(pageCount.value, stroke.pageNo);
    let page = knownByPage.get(stroke.pageNo);
    if (!page) {
      page = new Map();
      knownByPage.set(stroke.pageNo, page);
    }
    page.set(stroke.strokeId, stroke);
  }
}

function addPage() {
  if (props.readonly) return;
  pageCount.value += 1;
  currentPage.value = pageCount.value;
  persistPageCount();
}

function handleInkChange(strokes: PaperStroke[]) {
  if (!props.attemptId || !props.itemId) return;
  const pageNo = currentPage.value;
  const previous = knownByPage.get(pageNo);
  const incoming = new Map<string, PaperStroke>();
  const changes: WritingStrokeDelta[] = [];
  for (const stroke of strokes) {
    incoming.set(stroke.strokeId, stroke);
    if (!previous?.has(stroke.strokeId)) changes.push(stroke);
  }
  if (previous) {
    for (const [id, stroke] of previous) {
      if (!incoming.has(id)) changes.push({ ...stroke, deleted: true });
    }
  }
  knownByPage.set(pageNo, incoming);
  if (changes.length) emit('syncStrokes', changes);
}
</script>

<template>
  <div class="answer-sheet">
    <PaperPage
      ref="paperPageRef"
      :attempt-id="attemptId"
      :anchor-id="itemId"
      :page-no="currentPage"
      :page-count="pageCount"
      :readonly="readonly"
      :line-spacing="lineSpacing"
      writing
      @ink-restored="restorePageState"
      @ink-change="handleInkChange"
    >
      <template v-if="$slots['ai-overlay']" #ai-overlay>
        <slot name="ai-overlay" />
      </template>
    </PaperPage>

    <div class="answer-sheet__footer">
      <div class="answer-sheet__pages">
        <button
          v-for="p in pageCount"
          :key="p"
          type="button"
          class="btn-muted"
          :aria-pressed="currentPage === p"
          @click="currentPage = p"
        >
          第 {{ p }} 页
        </button>
        <button
          v-if="allowAddPage && !readonly"
          type="button"
          class="btn-muted answer-sheet__add-btn"
          aria-label="加页"
          title="加页"
          @click="addPage"
        >
          <Plus class="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div v-if="$slots['footer-actions']" class="answer-sheet__actions">
        <slot name="footer-actions" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.answer-sheet {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-width: 0;
  min-height: 0;
}

.answer-sheet :deep(.paper-page) {
  flex: 1 1 auto;
  min-height: 0;
}

.answer-sheet__footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--paper-muted);
}

.answer-sheet__pages {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem;
}

.answer-sheet__add-btn {
  width: var(--ctl-h, 40px);
  min-width: var(--ctl-h, 40px);
  padding: 0;
}

.answer-sheet__actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-left: auto;
}
</style>
