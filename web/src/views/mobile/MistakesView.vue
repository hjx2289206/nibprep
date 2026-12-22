<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { RefreshCw, Settings } from 'lucide-vue-next';
import type { MistakeCheckResult, ReviewItem } from '@shared/mobileReview';
import { apiRequest } from '../../api/client';
import MistakeCard from './MistakeCard.vue';
import { trackChoice, trackLearning } from '../../composables/useLearningTracker';
import { useDeviceLayout } from '../../composables/useDeviceLayout';
import { LEARNING_EVENT_TYPE } from '@shared/learning/events';
import ThemeToggle from '../../components/ThemeToggle.vue';

const { isCompact } = useDeviceLayout();

type FilterKey = 'all' | 'listening' | 'reading' | 'matching' | 'slots' | 'unsure';

const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });

const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'listening', label: '听力' },
  { key: 'reading', label: '阅读' },
  { key: 'matching', label: '匹配' },
  { key: 'slots', label: '选词' },
  { key: 'unsure', label: '存疑' },
];

const items = ref<ReviewItem[]>([]);
const loading = ref(true);
const loadError = ref('');
const filter = ref<FilterKey>('all');
const selected = reactive<Record<string, string>>({});
const results = reactive<Record<string, MistakeCheckResult | undefined>>({});
const checking = reactive<Record<string, boolean>>({});
const mastering = reactive<Record<string, boolean>>({});
const toast = ref('');
let firstActivation = true;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function showToast(message: string) {
  toast.value = message;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = '';
  }, 2600);
}

function matchesFilter(item: ReviewItem, key: FilterKey) {
  if (key === 'all') return true;
  if (key === 'unsure') return item.unsure;
  const type = item.type.toLowerCase();
  if (key === 'listening') return type.startsWith('listen') || type.includes('listening');
  if (key === 'reading') {
    return (
      ['cet_reading', 'netem_reading', 'headings', 'cloze'].includes(type) ||
      (type.startsWith('read') && !type.includes('match'))
    );
  }
  if (key === 'matching') return type === 'paragraph_match' || type.includes('match');
  if (key === 'slots') return type === 'word_bank' || type.includes('slot');
  return true;
}

const filteredItems = computed(() => items.value.filter((item) => matchesFilter(item, filter.value)));

async function load(silent = false) {
  if (!silent) {
    loading.value = true;
    loadError.value = '';
  }
  try {
    const res = await apiRequest<{ items: ReviewItem[] }>('/api/mobile/mistakes');
    items.value = Array.isArray(res.items) ? res.items : [];
    loadError.value = '';
  } catch (error) {
    if (!silent) {
      loadError.value = error instanceof Error && error.message ? error.message : '错题加载失败';
    }
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void load();
});

onActivated(() => {
  if (firstActivation) {
    firstActivation = false;
    return;
  }
  void load(true);
});

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer);
});

function itemDomain(item: ReviewItem | undefined): 'reading' | 'listening' {
  const type = (item?.type ?? '').toLowerCase();
  return type.startsWith('listen') || type.includes('listening') ? 'listening' : 'reading';
}

function itemRefs(item: ReviewItem | undefined) {
  if (!item) return {};
  return {
    paperId: item.paperId,
    itemId: item.itemId,
    materialFingerprint: `${item.paperId}:${item.itemId}`,
  };
}

function chooseAnswer(itemId: string, key: string) {
  selected[itemId] = key;
  const item = items.value.find((entry) => entry.itemId === itemId);
  trackChoice(itemDomain(item), itemRefs(item), key);
}

async function checkAnswer(itemId: string) {
  const answer = selected[itemId];
  if (!answer || checking[itemId]) return;
  checking[itemId] = true;
  const item = items.value.find((entry) => entry.itemId === itemId);
  const domain = itemDomain(item);
  try {
    const res = await apiRequest<MistakeCheckResult>(
      `/api/mobile/mistakes/${encodeURIComponent(itemId)}/check`,
      {
        method: 'POST',
        body: JSON.stringify({ answer }),
      },
    );
    results[itemId] = {
      correctAnswer: String(res.correctAnswer ?? ''),
      explanation: String(res.explanation ?? ''),
      isCorrect: Boolean(res.isCorrect),
    };
    trackLearning(
      domain === 'listening' ? 'listening.choice_submitted' : LEARNING_EVENT_TYPE.reading.choiceSubmitted,
      itemRefs(item),
      {
        result: res.isCorrect ? 'correct' : 'wrong',
        source: 'mobile_mistakes',
        printedNo: item?.printedNo ?? null,
        questionType: item?.type ?? null,
      },
    );
  } catch (error) {
    showToast(error instanceof Error && error.message ? error.message : '核对失败，请重试。');
  } finally {
    checking[itemId] = false;
  }
}

function resetAnswer(itemId: string) {
  delete selected[itemId];
  delete results[itemId];
}

async function toggleMaster(item: ReviewItem) {
  if (mastering[item.itemId]) return;
  const next = !item.mastered;
  mastering[item.itemId] = true;
  try {
    const res = await apiRequest<{ mastered?: boolean }>(
      `/api/mobile/mistakes/${encodeURIComponent(item.itemId)}/master`,
      {
        method: 'POST',
        body: JSON.stringify({ mastered: next }),
      },
    );
    item.mastered = typeof res?.mastered === 'boolean' ? res.mastered : next;
    showToast(item.mastered ? '已标为掌握，不会再计入待刷错题。' : '已恢复为仍需复习。');
  } catch (error) {
    showToast(error instanceof Error && error.message ? error.message : '标记未保存，请重试。');
  } finally {
    mastering[item.itemId] = false;
  }
}
</script>

<template>
  <div class="mobile-review mobile-mistakes" :class="{ 'is-embedded': props.embedded }" data-page="mobile-mistakes">
    <header class="mobile-mistakes__head">
      <div class="mobile-mistakes__title-row">
        <h1>错题与存疑</h1>
        <RouterLink
          v-if="!props.embedded"
          to="/intensive"
          class="mobile-text-btn"
          data-mobile-intensive-link
        >
          精听
        </RouterLink>
        <button
          type="button"
          class="mobile-mistakes__refresh"
          aria-label="刷新错题"
          title="刷新"
          :disabled="loading"
          @click="load()"
        >
          <RefreshCw class="mobile-mistakes__refresh-icon" :class="{ 'is-spinning': loading }" aria-hidden="true" />
        </button>
        <ThemeToggle v-if="!props.embedded && isCompact" compact />
        <RouterLink
          v-if="!props.embedded"
          to="/settings"
          class="mobile-icon-btn"
          aria-label="我的与设置"
          title="我的与设置"
        >
          <Settings aria-hidden="true" />
        </RouterLink>
      </div>
    </header>

    <nav class="mobile-mistakes__filters" aria-label="错题筛选">
      <button
        v-for="option in FILTERS"
        :key="option.key"
        type="button"
        class="mobile-filter"
        :class="{ 'is-active': filter === option.key }"
        :aria-pressed="filter === option.key"
        :data-filter="option.key"
        @click="filter = option.key"
      >
        {{ option.label }}
      </button>
    </nav>

    <p v-if="toast" class="mobile-mistakes__toast" role="status">{{ toast }}</p>

    <div v-if="loading" class="mobile-mistakes__state" data-state="loading">正在加载错题…</div>

    <div v-else-if="loadError" class="mobile-mistakes__state mobile-mistakes__state--error" role="alert">
      <p>错题加载失败：{{ loadError }}</p>
      <button type="button" class="mobile-mistakes__retry" @click="load()">重试</button>
    </div>

    <div v-else-if="!items.length" class="mobile-mistakes__state mobile-mistakes__state--empty" data-empty="all">
      <p class="mobile-mistakes__empty-title">暂无错题与存疑</p>
      <div class="mobile-mistakes__empty-actions">
        <RouterLink to="/practice" class="mobile-mistakes__link">去做阅读</RouterLink>
        <RouterLink to="/listening" class="mobile-mistakes__link">去做听力</RouterLink>
      </div>
    </div>

    <div v-else-if="!filteredItems.length" class="mobile-mistakes__state mobile-mistakes__state--empty" data-empty="filter">
      <p class="mobile-mistakes__empty-title">当前筛选下暂无题目</p>
      <button type="button" class="mobile-mistakes__retry" @click="filter = 'all'">查看全部</button>
    </div>

    <div v-else class="mobile-mistakes__list">
      <MistakeCard
        v-for="item in filteredItems"
        :key="item.itemId"
        :item="item"
        :selected="selected[item.itemId] ?? ''"
        :result="results[item.itemId] ?? null"
        :checking="Boolean(checking[item.itemId])"
        :mastering="Boolean(mastering[item.itemId])"
        @select="(key) => chooseAnswer(item.itemId, key)"
        @check="checkAnswer(item.itemId)"
        @reset="resetAnswer(item.itemId)"
        @master="toggleMaster(item)"
      />
    </div>
  </div>
</template>

<style scoped>
.mobile-mistakes {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
  padding-top: 0.85rem;
  color: var(--paper-ink, #1c1917);
}

.mobile-mistakes__head {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  min-width: 0;
}

.mobile-mistakes__title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.mobile-mistakes__title-row h1 {
  margin: 0 auto 0 0;
  font-size: 1.15rem;
  font-weight: 700;
  line-height: 1.3;
}

.mobile-mistakes__refresh {
  width: var(--mobile-ctl-h, 38px);
  height: var(--mobile-ctl-h, 38px);
  min-width: var(--mobile-ctl-h, 38px);
  min-height: var(--mobile-ctl-h, 38px);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--ui-border-soft);
  border-radius: var(--mobile-ctl-radius, 10px);
  background: transparent;
  color: var(--paper-ink);
  cursor: pointer;
  box-sizing: border-box;
}

.mobile-mistakes__refresh:disabled {
  opacity: 0.6;
}

.mobile-mistakes__refresh-icon {
  width: 18px;
  height: 18px;
}

.mobile-mistakes__refresh-icon.is-spinning {
  animation: mobile-spin 0.9s linear infinite;
}

.mobile-mistakes__filters {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  min-width: 0;
  overflow-x: auto;
  padding-bottom: 0.15rem;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}

.mobile-mistakes__filters::-webkit-scrollbar {
  display: none;
}

.mobile-filter {
  flex: 0 0 auto;
  min-height: 42px;
  padding: 0.35rem 0.8rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mobile-filter.is-active {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
  box-shadow: inset 0 0 0 1px var(--select-bd);
}

.mobile-mistakes__toast {
  margin: 0;
  padding: 0.5rem 0.65rem;
  border-radius: 10px;
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  font-size: 0.8rem;
  line-height: 1.4;
}

.mobile-mistakes__list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  min-width: 0;
}

.mobile-mistakes__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.55rem;
  padding: 1.75rem 1rem;
  border: 1px dashed var(--paper-rule);
  border-radius: 14px;
  background: var(--paper-surface);
  color: var(--paper-muted);
  font-size: 0.88rem;
  line-height: 1.55;
  text-align: center;
}

.mobile-mistakes__state p {
  margin: 0;
}

.mobile-mistakes__empty-title {
  color: var(--paper-ink);
  font-size: 1rem;
  font-weight: 700;
}

.mobile-mistakes__state--error {
  border-style: solid;
  border-color: var(--wrong-bd);
  background: var(--wrong-bg);
  color: var(--wrong);
}

.mobile-mistakes__empty-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
}

.mobile-mistakes__link,
.mobile-mistakes__retry {
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.45rem 0.95rem;
  border-radius: 10px;
  border: 1px solid var(--brand);
  background: var(--brand);
  color: var(--brand-fg);
  font-size: 0.84rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
}

@keyframes mobile-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .mobile-mistakes__refresh-icon.is-spinning {
    animation: none;
  }
}
</style>
