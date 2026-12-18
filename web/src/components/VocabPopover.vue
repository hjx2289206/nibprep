<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Bookmark, ChevronDown, Plus, X } from 'lucide-vue-next';
import type { VocabEntry } from '../api/practiceTypes';
import { apiRequest } from '../api/client';
import PaperIconBtn from './PaperIconBtn.vue';
import PracticeDrawer from './PracticeDrawer.vue';

const props = defineProps<{ entry: VocabEntry; saving: boolean }>();
const emit = defineEmits<{ save: []; close: [] }>();

const cardRef = ref<HTMLElement | null>(null);
const detailOpen = ref(false);
const placement = ref<'top' | 'bottom'>('bottom');
let scrollBaseline: { key: EventTarget | 'window'; x: number; y: number } | null = null;
const MICRO_SCROLL_IGNORE_PX = 12;
const positionStyle = ref<Record<string, string>>({
  position: 'fixed',
  left: '12px',
  top: '72px',
  width: 'min(300px, calc(100vw - 24px))',
});

const extraSenses = computed(() =>
  (props.entry.extraSenses ?? []).filter(
    (sense) => sense.meaningZh && sense.meaningZh !== props.entry.meaningZh,
  ),
);
const hasDetails = computed(
  () =>
    extraSenses.value.length > 0 ||
    Boolean(props.entry.sentence) ||
    Boolean(props.entry.studyStatus?.phrases?.length) ||
    Boolean(props.entry.studyStatus?.examAppearances?.length) ||
    Boolean(props.entry.studyStatus?.examples?.length) ||
    Boolean(props.entry.studyStatus?.personalNote),
);

const enqueuingUnfamiliar = ref(false);
const enqueuedNow = ref(false);

async function markUnfamiliarForStudy() {
  const lemma = (props.entry.lemma || props.entry.word).trim().toLowerCase();
  if (!lemma || enqueuingUnfamiliar.value) return;
  enqueuingUnfamiliar.value = true;
  try {
    await apiRequest('/api/vocab/study/enqueue', {
      method: 'POST',
      body: JSON.stringify({ lemma }),
    });
    enqueuedNow.value = true;
  } catch {
    // ignore transient error
  } finally {
    enqueuingUnfamiliar.value = false;
  }
}

const studyBadgeText = computed(() => {
  const s = props.entry.studyStatus;
  if (!s) return '';
  if (s.lapseCount > 0) return `易错词 · 错 ${s.lapseCount} 次`;
  if (s.masteryStatus === 'mastered') return '词书已掌握';
  if (s.masteryStatus === 'reviewing') return `复习中 · 已练 ${s.reviewCount} 次`;
  if (s.masteryStatus === 'learning') return '在今日背词队列';
  if (s.inWordbooks.length > 0) return s.inWordbooks[0].title;
  return '';
});

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function updatePosition() {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const margin = 12;
  const gap = 8;
  const width = clamp(300, 180, viewportWidth - margin * 2);
  const anchor = props.entry.anchorElement;
  const rawAnchorRect = anchor && anchor.isConnected ? anchor.getBoundingClientRect() : null;
  const anchorRect =
    rawAnchorRect && (rawAnchorRect.width > 0 || rawAnchorRect.height > 0) ? rawAnchorRect : null;
  const cardHeight = cardRef.value?.offsetHeight || 112;

  let left: number;
  let top: number;
  let nextPlacement: 'top' | 'bottom' = 'bottom';

  if (anchorRect) {
    left = clamp(anchorRect.left + anchorRect.width / 2 - width / 2, margin, viewportWidth - width - margin);
    const belowTop = anchorRect.bottom + gap;
    const aboveTop = anchorRect.top - gap - cardHeight;
    if (belowTop + cardHeight <= viewportHeight - margin) {
      top = belowTop;
      nextPlacement = 'bottom';
    } else if (aboveTop >= margin) {
      top = aboveTop;
      nextPlacement = 'top';
    } else if (belowTop <= viewportHeight - margin) {
      top = belowTop;
      nextPlacement = 'bottom';
    } else {
      top = clamp(viewportHeight - cardHeight - margin, margin, viewportHeight - margin);
      nextPlacement = 'top';
    }
  } else {
    left = Math.max(margin, (viewportWidth - width) / 2);
    top = 72;
  }

  const availableBelow = viewportHeight - top - margin;
  const availableAbove = anchorRect ? anchorRect.top - gap - margin : availableBelow;
  const maxHeight = Math.min(
    viewportHeight - margin * 2,
    nextPlacement === 'top' ? Math.max(96, availableAbove) : Math.max(96, availableBelow),
  );
  placement.value = nextPlacement;
  positionStyle.value = {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    width: `${Math.round(width)}px`,
    maxHeight: `${Math.round(maxHeight)}px`,
  };
}

async function reposition() {
  await nextTick();
  updatePosition();
}

function handlePointerDown(event: PointerEvent) {
  if (detailOpen.value) return;
  const target = event.target as Node | null;
  if (target && cardRef.value?.contains(target)) return;
  emit('close');
}

function scrollOffset(target: EventTarget): { key: EventTarget | 'window'; x: number; y: number } | null {
  if (target === document || target === window || target === document.documentElement || target === document.body) {
    return { key: 'window', x: window.scrollX, y: window.scrollY };
  }
  if (target instanceof Element) return { key: target, x: target.scrollLeft, y: target.scrollTop };
  return null;
}

function resetScrollBaseline() {
  scrollBaseline =
    typeof window !== 'undefined'
      ? { key: 'window', x: window.scrollX, y: window.scrollY }
      : null;
}

function handleScroll(event: Event) {
  if (detailOpen.value) return;
  const target = event.target;
  if (!target || (target instanceof Node && cardRef.value?.contains(target))) return;
  const pos = scrollOffset(target);
  if (!pos) return;
  if (!scrollBaseline || scrollBaseline.key !== pos.key) {
    scrollBaseline = pos;
    return;
  }
  // Touch taps often produce 1–3px inertial micro-scrolls; ignore those so the
  // freshly opened popover is never closed by the same tap that opened it.
  if (Math.hypot(pos.x - scrollBaseline.x, pos.y - scrollBaseline.y) < MICRO_SCROLL_IGNORE_PX) return;
  emit('close');
}

function handleResize() {
  resetScrollBaseline();
  if (!detailOpen.value) void reposition();
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && !detailOpen.value) emit('close');
}

watch(
  () => props.entry,
  () => {
    detailOpen.value = false;
    enqueuedNow.value = false;
    resetScrollBaseline();
    void reposition();
  },
  { flush: 'post' },
);

watch(detailOpen, (open) => {
  if (!open) void reposition();
});

onMounted(() => {
  resetScrollBaseline();
  window.addEventListener('pointerdown', handlePointerDown, true);
  window.addEventListener('scroll', handleScroll, true);
  window.addEventListener('resize', handleResize);
  window.addEventListener('keydown', handleKeydown);
  void reposition();
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', handlePointerDown, true);
  window.removeEventListener('scroll', handleScroll, true);
  window.removeEventListener('resize', handleResize);
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="vocab-pop">
      <div
        v-if="!detailOpen"
        ref="cardRef"
        class="vocab-popover fixed z-[80] max-h-[calc(100dvh_-_24px)] overflow-y-auto rounded-xl border border-stone-200 bg-paper/95 p-3 text-sm shadow-lg backdrop-blur"
        :class="placement === 'top' ? 'vocab-popover--top' : 'vocab-popover--bottom'"
        :style="positionStyle"
        role="dialog"
        aria-label="单词释义"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <strong class="text-[15px] font-semibold leading-6 text-stone-900">{{ entry.word }}</strong>
              <span v-if="entry.phonetic" class="text-xs text-stone-500">{{ entry.phonetic }}</span>
              <span class="rounded bg-stone-100 px-1.5 py-0.5 text-[11px] font-medium text-stone-600">
                {{ entry.pos }}
              </span>
            </div>
            <p class="mt-1.5 line-clamp-2 text-[13px] leading-5 text-stone-800">{{ entry.meaningZh }}</p>
            <div
              v-if="studyBadgeText || (entry.studyStatus?.examFreq2025 ?? 0) > 0"
              class="mt-1.5 flex flex-wrap items-center gap-1.5"
              data-vocab-study-badge
            >
              <span
                v-if="studyBadgeText"
                class="rounded-full px-2 py-0.5 text-[11px] font-medium"
                :class="
                  entry.studyStatus?.lapseCount
                    ? 'bg-red-50 text-red-700'
                    : entry.studyStatus?.masteryStatus === 'mastered'
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'bg-indigo-50 text-indigo-700'
                "
              >
                {{ studyBadgeText }}
              </span>
              <span
                v-if="(entry.studyStatus?.examFreq2025 ?? 0) > 0"
                class="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800"
              >
                2025 真题 ×{{ entry.studyStatus?.examFreq2025 }}
              </span>
            </div>
            <p
              v-if="entry.studyStatus?.personalNote"
              class="mt-1 line-clamp-1 text-[11px] text-stone-500"
            >
              笔记：{{ entry.studyStatus.personalNote }}
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <PaperIconBtn
              :label="entry.saved ? '已收藏' : '加入单词本'"
              :active="entry.saved"
              :disabled="entry.saved || saving"
              @click.stop="$emit('save')"
            >
              <Bookmark :fill="entry.saved ? 'currentColor' : 'none'" />
            </PaperIconBtn>
            <PaperIconBtn label="收起" @click.stop="$emit('close')">
              <X />
            </PaperIconBtn>
          </div>
        </div>
        <button
          v-if="hasDetails"
          type="button"
          class="mt-1.5 inline-flex min-h-0 items-center gap-0.5 rounded px-0.5 py-0.5 text-xs font-medium text-stone-700 underline hover:text-stone-900"
          @click.stop="detailOpen = true"
        >
          详细讲解
          <ChevronDown class="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </Transition>
  </Teleport>

  <PracticeDrawer v-model="detailOpen" title="详细讲解">
    <div v-if="entry" class="space-y-4 text-sm">
      <div class="flex flex-wrap items-baseline gap-2">
        <strong class="text-base text-stone-900">{{ entry.lemma }}</strong>
        <span v-if="entry.word.toLowerCase() !== entry.lemma.toLowerCase()" class="text-xs text-stone-500">
          原词 {{ entry.word }}
        </span>
        <span v-if="entry.phonetic" class="text-stone-600">{{ entry.phonetic }}</span>
      </div>

      <section>
        <h3 class="mb-2 text-xs font-semibold text-stone-500">释义</h3>
        <ul class="space-y-2">
          <li class="flex items-start gap-2">
            <span class="mt-0.5 shrink-0 rounded bg-stone-100 px-1.5 py-0.5 text-[11px] font-medium text-stone-600">
              {{ entry.pos }}
            </span>
            <span class="text-stone-900">{{ entry.meaningZh }}</span>
          </li>
          <li v-for="(sense, idx) in extraSenses" :key="sense.senseKey || idx" class="flex items-start gap-2">
            <span class="mt-0.5 shrink-0 rounded bg-stone-100 px-1.5 py-0.5 text-[11px] font-medium text-stone-600">
              {{ sense.pos }}
            </span>
            <span class="text-stone-700">{{ sense.meaningZh }}</span>
          </li>
        </ul>
      </section>

      <section v-if="entry.studyStatus?.examAppearances?.length">
        <h3 class="mb-2 text-xs font-semibold text-stone-500">
          2025 四级真题出现（共 {{ entry.studyStatus.examFreq2025 }} 次）
        </h3>
        <ul class="space-y-2">
          <li
            v-for="(ap, idx) in entry.studyStatus.examAppearances"
            :key="idx"
            class="rounded-lg border border-stone-200 bg-paper p-3 text-xs"
          >
            <div class="mb-1 flex flex-wrap gap-1.5 text-[11px] text-stone-500">
              <span>{{ ap.paperLabel }}</span>
              <span>·</span>
              <span>{{ ap.sectionLabel }}</span>
              <span>·</span>
              <span class="font-medium text-amber-800">{{ ap.roleLabel }}</span>
            </div>
            <p class="paper-serif text-[13px] leading-6 text-stone-800">{{ ap.sentence }}</p>
          </li>
        </ul>
      </section>

      <section v-if="entry.studyStatus?.examples?.length">
        <h3 class="mb-2 text-xs font-semibold text-stone-500">双语例句</h3>
        <div
          v-for="(ex, idx) in entry.studyStatus.examples"
          :key="idx"
          class="rounded-lg border border-stone-200 bg-paper p-3"
        >
          <p class="paper-serif text-[14px] leading-6 text-stone-800">{{ ex.en }}</p>
          <p class="mt-1 text-xs text-stone-600">{{ ex.zh }}</p>
        </div>
      </section>

      <section v-if="entry.studyStatus?.phrases?.length">
        <h3 class="mb-2 text-xs font-semibold text-stone-500">四级高频搭配</h3>
        <ul class="space-y-1.5 rounded-lg border border-stone-200 bg-paper p-3 text-xs">
          <li
            v-for="p in entry.studyStatus.phrases"
            :key="p.phrase"
            class="flex items-baseline justify-between gap-2"
          >
            <strong class="paper-serif text-stone-900">{{ p.phrase }}</strong>
            <span class="text-stone-600">{{ p.zh }}</span>
          </li>
        </ul>
      </section>

      <section v-if="entry.studyStatus?.personalNote">
        <h3 class="mb-2 text-xs font-semibold text-stone-500">我的助记笔记</h3>
        <p class="rounded-lg border border-dashed border-stone-300 bg-paper p-3 text-xs text-stone-700">
          {{ entry.studyStatus.personalNote }}
        </p>
      </section>

      <section v-if="entry.sentence">
        <h3 class="mb-2 text-xs font-semibold text-stone-500">当前语境原句</h3>
        <p class="paper-serif rounded-lg border border-stone-200 bg-paper p-3 text-[15px] leading-7 text-stone-800">
          {{ entry.sentence }}
        </p>
      </section>

      <div class="flex items-center justify-between border-t border-stone-200 pt-3">
        <button
          type="button"
          class="inline-flex items-center gap-1 rounded-lg border border-stone-300 bg-paper px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-60"
          :disabled="enqueuingUnfamiliar || enqueuedNow"
          @click="markUnfamiliarForStudy"
        >
          <Plus class="size-3.5" aria-hidden="true" />
          <span>{{ enqueuedNow ? '已标为不熟 · 加入今日背词' : '标为不熟并加入今日背词' }}</span>
        </button>
      </div>
    </div>
  </PracticeDrawer>
</template>

<style scoped>
.vocab-popover {
  transform-origin: top center;
}
.vocab-popover--top {
  transform-origin: bottom center;
}
.vocab-pop-enter-active,
.vocab-pop-leave-active {
  transition:
    opacity 140ms ease,
    transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.vocab-pop-enter-from,
.vocab-pop-leave-to {
  opacity: 0;
  transform: translateY(4px) scale(0.98);
}
@media (prefers-reduced-motion: reduce) {
  .vocab-pop-enter-active,
  .vocab-pop-leave-active {
    transition: none;
  }
}
</style>
