<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import WordsView from './mobile/WordsView.vue';
import MistakesView from './mobile/MistakesView.vue';
import IntensiveView from './mobile/IntensiveView.vue';
import VocabStudyHub from '../components/review/VocabStudyHub.vue';
import VocabBookPanel from '../components/review/VocabBookPanel.vue';

type ReviewTab = 'words' | 'mistakes' | 'intensive';

const TABS: Array<{ key: ReviewTab; label: string }> = [
  { key: 'words', label: '背词' },
  { key: 'mistakes', label: '错题' },
  { key: 'intensive', label: '精听' },
];

const route = useRoute();
const router = useRouter();

function tabFromQuery(): ReviewTab {
  const raw = route.query.tab;
  return raw === 'mistakes' || raw === 'intensive' ? raw : 'words';
}

const activeTab = ref<ReviewTab>(tabFromQuery());
const activeComponent = computed(() => {
  if (activeTab.value === 'mistakes') return MistakesView;
  if (activeTab.value === 'intensive') return IntensiveView;
  return WordsView;
});

watch(
  () => route.query.tab,
  () => {
    activeTab.value = tabFromQuery();
  },
);

function selectTab(tab: ReviewTab) {
  if (activeTab.value === tab) return;
  activeTab.value = tab;
  void router.replace({ path: '/review', query: tab === 'words' ? {} : { tab } });
}
</script>

<template>
  <div class="page-shell review-center" data-page="review-center">
    <header class="review-center-head">
      <h1 class="page-title">复习</h1>
      <div class="review-tabs" role="tablist" aria-label="复习分类">
        <button
          v-for="tab in TABS"
          :key="tab.key"
          type="button"
          role="tab"
          class="review-tab"
          :class="{ 'is-active': activeTab === tab.key }"
          :aria-selected="activeTab === tab.key"
          @click="selectTab(tab.key)"
        >
          {{ tab.label }}
        </button>
      </div>
    </header>

    <template v-if="activeTab === 'words'">
      <VocabStudyHub />
      <VocabBookPanel />
    </template>
    <KeepAlive v-else>
      <component :is="activeComponent" :embedded="true" />
    </KeepAlive>
  </div>
</template>

<style scoped>
.review-center {
  display: flex;
  flex-direction: column;
  gap: 0;
}
.review-center-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 1rem;
  margin-bottom: 0.6rem;
}
.review-tabs {
  display: inline-flex;
  gap: 0.2rem;
  padding: 0.15rem;
  border: 1px solid var(--paper-rule);
  border-radius: 8px;
  background: var(--paper-subtle);
}
.review-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  min-width: 64px;
  padding: 0 0.75rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--paper-muted);
  font-size: 0.84rem;
  font-weight: 500;
  line-height: 1;
}
.review-tab.is-active {
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-weight: 700;
  box-shadow: 0 1px 2px rgba(45, 35, 20, 0.12);
}
.review-center :deep(.review-vocab-panel) {
  display: flex;
  flex-direction: column;
  gap: 1rem;
  margin-top: 1rem;
}
</style>
