<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Flame,
  Library,
  Play,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-vue-next';
import { apiRequest } from '../../api/client';

interface VocabStudyPlan {
  activeBookId: string;
  dailyNewLimit: number;
  dailyReviewLimit: number;
  studyMode: 'mixed' | 'review_first' | 'new_first';
}

interface VocabDailyProgress {
  studyDate: string;
  newDone: number;
  newTarget: number;
  reviewDone: number;
  reviewTarget: number;
  knownCount: number;
  hardCount: number;
  againCount: number;
  completed: boolean;
  streakDays: number;
  estimatedDaysLeft: number | null;
}

interface WordbookSummary {
  bookId: string;
  title: string;
  subtitle: string;
  category: 'core' | 'exam' | 'syllabus' | 'collocation' | 'paper';
  sourceLabel: string;
  totalWords: number;
  learnedWords: number;
  masteredWords: number;
  dueCount: number;
  isDynamic: boolean;
}

interface IndexedPaperShortcut {
  paperId: string;
  label: string;
  hasAudio: boolean;
  topWordCount: number;
}

interface WeakWord {
  lemma: string;
  meaningZh: string;
  lapseCount: number;
  reviewCount: number;
  inPaperVocab: boolean;
}

interface OverviewPayload {
  plan: VocabStudyPlan;
  today: VocabDailyProgress;
  books: WordbookSummary[];
  indexedPapers?: IndexedPaperShortcut[];
  weakWords: WeakWord[];
}

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false });
const route = useRoute();

const overview = ref<OverviewPayload | null>(null);
const loading = ref(true);
const error = ref('');
const notice = ref('');

const planDrawerOpen = ref(false);
const draftBookId = ref('cet4_core_high_freq');
const draftNewLimit = ref(20);
const draftReviewLimit = ref(80);
const draftStudyMode = ref<'mixed' | 'review_first' | 'new_first'>('mixed');
const savingPlan = ref(false);

const activeBook = computed<WordbookSummary | null>(() => {
  const id = overview.value?.plan.activeBookId;
  return overview.value?.books.find((b) => b.bookId === id) ?? overview.value?.books[0] ?? null;
});

const bookProgressPct = computed(() => {
  const b = activeBook.value;
  if (!b || b.totalWords <= 0) return 0;
  return Math.min(100, Math.round((b.learnedWords / b.totalWords) * 100));
});

const remainingNewToday = computed(() => {
  const t = overview.value?.today;
  if (!t) return 0;
  return Math.max(0, t.newTarget - t.newDone);
});

const remainingReviewToday = computed(() => {
  const t = overview.value?.today;
  if (!t) return 0;
  return Math.max(0, t.reviewTarget - t.reviewDone);
});

const remainingTotalToday = computed(() => remainingNewToday.value + remainingReviewToday.value);

const startStudyLink = computed(() => ({
  path: '/words/study',
  query: {
    bookId: overview.value?.plan.activeBookId || 'cet4_core_high_freq',
    from: route.fullPath || '/review',
  },
}));

const aiWeakDrillLink = computed(() => {
  const weak = overview.value?.weakWords.slice(0, 6).map((w) => w.lemma) ?? [];
  const wordsText = weak.length ? weak.join('、') : '四级核心高频词';
  return {
    path: '/ai',
    query: {
      prompt: `请基于我的四级词书进度与不熟/易错词（${wordsText}），使用易混词辨析策略生成一份包含辨析矩阵与微训练的词汇学习工作区。`,
      autoSend: '1',
    },
  };
});

async function loadOverview() {
  loading.value = true;
  error.value = '';
  try {
    const ov = await apiRequest<OverviewPayload>('/api/vocab/study/overview');
    overview.value = ov;
    draftBookId.value = ov.plan.activeBookId;
    draftNewLimit.value = ov.plan.dailyNewLimit;
    draftReviewLimit.value = ov.plan.dailyReviewLimit;
    draftStudyMode.value = ov.plan.studyMode;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载词书计划失败，请稍后重试。';
  } finally {
    loading.value = false;
  }
}

async function saveStudyPlan() {
  if (savingPlan.value) return;
  savingPlan.value = true;
  error.value = '';
  try {
    await apiRequest('/api/vocab/study/plan', {
      method: 'PATCH',
      body: JSON.stringify({
        activeBookId: draftBookId.value,
        dailyNewLimit: draftNewLimit.value,
        dailyReviewLimit: draftReviewLimit.value,
        studyMode: draftStudyMode.value,
      }),
    });
    planDrawerOpen.value = false;
    notice.value = '学习计划与当前词书已保存。';
    await loadOverview();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存计划失败。';
  } finally {
    savingPlan.value = false;
  }
}

onMounted(() => {
  void loadOverview();
});
</script>

<template>
  <section class="vsh-home" :class="{ 'is-compact': compact }" data-vocab-study-hub>
    <p v-if="error" class="vsh-banner is-error" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="vsh-banner is-notice" role="status">{{ notice }}</p>

    <!-- Shanbay-style Clean Wordbook Launchpad -->
    <div v-if="loading && !overview" class="vsh-hero panel vsh-loading" role="status">
      正在加载词书与今日学习计划…
    </div>

    <section v-else-if="overview" class="vsh-hero panel">
      <div class="vsh-hero-top">
        <div class="vsh-book-info">
          <div class="vsh-book-title-row">
            <BookOpen class="vsh-icon-md" aria-hidden="true" />
            <h2 class="vsh-book-title">{{ activeBook?.title || '四级真题核心高频词' }}</h2>
            <span class="vsh-source-pill">
              {{ activeBook?.isDynamic ? '真题深度联动' : 'MIT 公开词库' }}
            </span>
          </div>
          <p class="vsh-book-desc">{{ activeBook?.subtitle }}</p>
        </div>

        <div class="vsh-hero-tools">
          <span class="vsh-streak-pill" data-vocab-streak>
            <Flame class="vsh-icon-sm" aria-hidden="true" />
            打卡 {{ overview.today.streakDays }} 天
          </span>
          <button
            type="button"
            class="vsh-ghost-btn"
            :class="{ 'is-active': planDrawerOpen }"
            data-vocab-open-plan
            @click="planDrawerOpen = !planDrawerOpen"
          >
            <SlidersHorizontal class="vsh-icon-sm" aria-hidden="true" />
            换词书 / 改计划
          </button>
          <button v-if="!compact" type="button" class="vsh-icon-btn" title="刷新" aria-label="刷新" @click="loadOverview">
            <RefreshCw class="vsh-icon-sm" aria-hidden="true" />
          </button>
        </div>
      </div>

      <!-- Book Mastery Progress -->
      <div v-if="activeBook" class="vsh-book-progress">
        <div class="vsh-prog-labels">
          <span>词书进度：已学 <strong>{{ activeBook.learnedWords }}</strong> / {{ activeBook.totalWords }} 词（已掌握 {{ activeBook.masteredWords }} 词）</span>
          <span v-if="overview.today.estimatedDaysLeft && overview.today.estimatedDaysLeft > 0">
            按每天 {{ overview.plan.dailyNewLimit }} 词预计剩余 {{ overview.today.estimatedDaysLeft }} 天
          </span>
        </div>
        <div class="vsh-bar"><div class="vsh-bar-fill" :style="{ width: `${bookProgressPct}%` }"></div></div>
      </div>

      <!-- Today's Daily Goal Numbers + Single Prominent Start Button -->
      <div class="vsh-today-row">
        <div class="vsh-kpi-pair">
          <div class="vsh-kpi-card">
            <span class="vsh-kpi-label">今日新学</span>
            <strong class="vsh-kpi-val" data-vocab-new-progress>
              {{ overview.today.newDone }}<em> / {{ overview.today.newTarget }}</em>
            </strong>
            <span class="vsh-kpi-sub">还剩 {{ remainingNewToday }} 词</span>
          </div>
          <div class="vsh-kpi-card">
            <span class="vsh-kpi-label">今日复习（含不熟重排）</span>
            <strong class="vsh-kpi-val" data-vocab-review-progress>
              {{ overview.today.reviewDone }}<em> / {{ overview.today.reviewTarget }}</em>
            </strong>
            <span class="vsh-kpi-sub">待复习 {{ remainingReviewToday }} 词</span>
          </div>
        </div>

        <div class="vsh-start-col">
          <RouterLink :to="startStudyLink" class="vsh-start-btn" data-vocab-start-study>
            <Play v-if="remainingTotalToday > 0" class="vsh-icon-md" aria-hidden="true" />
            <CheckCircle2 v-else class="vsh-icon-md" aria-hidden="true" />
            <span>
              {{ remainingTotalToday > 0 ? `开始今日背词（${remainingTotalToday} 词）` : '今日已完成 · 进入加练' }}
            </span>
            <ArrowRight class="vsh-icon-sm" aria-hidden="true" />
          </RouterLink>
          <RouterLink :to="aiWeakDrillLink" class="vsh-subtle-ai-link" data-vocab-ai-drill>
            <span>针对不熟词生成 AI 辨析微训练 ↗</span>
          </RouterLink>
        </div>
      </div>

      <!-- Quick Per-Paper Pre-Exam Word Sweep -->
      <div v-if="overview.indexedPapers?.length" class="vsh-paper-sweep">
        <span class="vsh-sweep-label">2025 真题考前扫词（按卷次先背高频考点词）：</span>
        <div class="vsh-sweep-pills">
          <RouterLink
            v-for="p in overview.indexedPapers"
            :key="p.paperId"
            :to="{ path: '/words/study', query: { paperId: p.paperId, from: route.fullPath || '/review' } }"
            class="vsh-sweep-chip"
            :data-vocab-paper-sweep="p.paperId"
          >
            <span>{{ p.label }}</span>
            <small>{{ p.hasAudio ? '含原音' : '阅读词' }}</small>
          </RouterLink>
        </div>
      </div>
    </section>

    <!-- Collapsible Wordbook Shelf & Daily Plan Drawer -->
    <section v-if="planDrawerOpen && overview" class="vsh-plan-drawer panel" data-vocab-plan-drawer>
      <div>
        <h3 class="vsh-section-title">
          <Library class="vsh-icon-sm" aria-hidden="true" />
          选择学习词书（4 本四级词书 + 动态真题生词本）
        </h3>
        <div class="vsh-books-grid">
          <button
            v-for="book in overview.books"
            :key="book.bookId"
            type="button"
            class="vsh-book-card"
            :class="{ 'is-selected': draftBookId === book.bookId }"
            :data-wordbook-id="book.bookId"
            @click="draftBookId = book.bookId"
          >
            <div class="vsh-book-card-top">
              <strong>{{ book.title }}</strong>
              <span class="vsh-badge" :class="{ 'is-paper': book.isDynamic || book.category === 'exam' }">
                {{ book.isDynamic ? '真题联动' : book.category === 'exam' ? '2025 真题' : '开源词库' }}
              </span>
            </div>
            <p class="vsh-book-card-sub">{{ book.subtitle }}</p>
            <div class="vsh-book-card-stats">
              <span>共 {{ book.totalWords }} 词</span>
              <span>已学 {{ book.learnedWords }}</span>
              <span>已掌握 {{ book.masteredWords }}</span>
              <span v-if="book.dueCount > 0" class="is-due">待复习 {{ book.dueCount }}</span>
            </div>
          </button>
        </div>
      </div>

      <div class="vsh-plan-controls">
        <div class="vsh-control-group">
          <span class="vsh-control-label">每日新学</span>
          <div class="vsh-pill-row">
            <button
              v-for="n in [10, 20, 30, 50]"
              :key="n"
              type="button"
              class="vsh-pill"
              :class="{ 'is-active': draftNewLimit === n }"
              :data-daily-new="n"
              @click="draftNewLimit = n"
            >
              {{ n }} 词/天
            </button>
          </div>
        </div>

        <div class="vsh-control-group">
          <span class="vsh-control-label">每日复习上限</span>
          <div class="vsh-pill-row">
            <button
              v-for="n in [50, 80, 120, 200]"
              :key="n"
              type="button"
              class="vsh-pill"
              :class="{ 'is-active': draftReviewLimit === n }"
              :data-daily-review="n"
              @click="draftReviewLimit = n"
            >
              {{ n }} 词
            </button>
          </div>
        </div>

        <div class="vsh-control-group">
          <span class="vsh-control-label">出词顺序</span>
          <div class="vsh-pill-row">
            <button
              type="button"
              class="vsh-pill"
              :class="{ 'is-active': draftStudyMode === 'mixed' }"
              @click="draftStudyMode = 'mixed'"
            >
              新旧穿插（推荐）
            </button>
            <button
              type="button"
              class="vsh-pill"
              :class="{ 'is-active': draftStudyMode === 'review_first' }"
              @click="draftStudyMode = 'review_first'"
            >
              先复习后新学
            </button>
            <button
              type="button"
              class="vsh-pill"
              :class="{ 'is-active': draftStudyMode === 'new_first' }"
              @click="draftStudyMode = 'new_first'"
            >
              先新学后复习
            </button>
          </div>
        </div>

        <div class="vsh-plan-footer">
          <button type="button" class="btn-muted" @click="planDrawerOpen = false">取消</button>
          <button
            type="button"
            class="btn-primary"
            :disabled="savingPlan"
            data-vocab-save-plan
            @click="saveStudyPlan"
          >
            {{ savingPlan ? '保存中…' : '保存计划' }}
          </button>
        </div>
      </div>
    </section>

    <!-- Unfamiliar / Weak Words Strip (Synced with AI & 4D Profile) -->
    <section v-if="overview?.weakWords.length" class="vsh-weak-strip panel">
      <div class="vsh-weak-head">
        <span>不熟与高频遗忘词（系统已自动排入短周期复习，并同步给 AI 老师）</span>
        <RouterLink :to="aiWeakDrillLink" class="vsh-link">AI 专项辨析 →</RouterLink>
      </div>
      <div class="vsh-weak-chips">
        <span v-for="w in overview.weakWords.slice(0, 10)" :key="w.lemma" class="vsh-weak-chip">
          <strong class="paper-serif">{{ w.lemma }}</strong>
          <small>{{ w.lapseCount > 0 ? `错/不熟 ${w.lapseCount} 次` : '不熟' }}</small>
        </span>
      </div>
    </section>
  </section>
</template>

<style scoped>
.vsh-home {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
}

.vsh-subtle-ai-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 0.76rem;
  color: var(--paper-muted);
  text-decoration: none;
  padding: 0.2rem 0.25rem;
}

.vsh-subtle-ai-link:hover {
  color: var(--paper-ink);
  text-decoration: underline;
}

.vsh-paper-sweep {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding-top: 0.7rem;
  border-top: 1px dashed var(--paper-rule-soft);
}

.vsh-sweep-label {
  font-size: 0.76rem;
  color: var(--paper-muted);
}

.vsh-sweep-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.42rem;
}

.vsh-sweep-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.28rem 0.65rem;
  border-radius: 999px;
  border: 1px solid var(--paper-rule);
  background: var(--paper-bg);
  color: var(--paper-ink);
  font-size: 0.76rem;
  font-weight: 600;
  text-decoration: none;
  transition: border-color 140ms ease;
}

.vsh-sweep-chip small {
  font-size: 0.68rem;
  font-weight: 500;
  color: var(--paper-muted);
}

.vsh-sweep-chip:hover {
  border-color: var(--paper-ink-soft);
}

.vsh-hero {
  padding: 1.15rem 1.25rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.vsh-hero-top {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.vsh-book-info {
  flex: 1 1 18rem;
  min-width: 0;
}

.vsh-book-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}

.vsh-book-title {
  margin: 0;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 1.18rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.vsh-source-pill {
  padding: 0.12rem 0.48rem;
  border-radius: 999px;
  background: var(--ai-soft);
  color: var(--ai);
  font-size: 0.7rem;
  font-weight: 600;
}

.vsh-book-desc {
  margin: 0.3rem 0 0;
  font-size: 0.8rem;
  color: var(--paper-muted);
  line-height: 1.5;
}

.vsh-hero-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.vsh-streak-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  padding: 0.25rem 0.6rem;
  border-radius: 999px;
  background: var(--warn-bg);
  border: 1px solid var(--warn-bd);
  color: var(--warn);
  font-size: 0.76rem;
  font-weight: 700;
}

.vsh-ghost-btn,
.vsh-icon-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  min-height: 34px;
  padding: 0 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 8px;
  background: var(--paper-bg);
  color: var(--paper-ink);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}

.vsh-icon-btn {
  padding: 0 0.5rem;
}

.vsh-ghost-btn.is-active {
  border-color: var(--brand);
  background: var(--select-bg);
}

.vsh-book-progress {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.vsh-prog-labels {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.4rem;
  font-size: 0.78rem;
  color: var(--paper-muted);
}

.vsh-prog-labels strong {
  color: var(--paper-ink);
}

.vsh-bar {
  height: 7px;
  border-radius: 999px;
  background: var(--paper-subtle);
  overflow: hidden;
}

.vsh-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--ai), var(--correct));
  transition: width 0.25s ease;
}

.vsh-today-row {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 0.85rem;
  align-items: stretch;
}

@media (max-width: 720px) {
  .vsh-today-row {
    grid-template-columns: 1fr;
  }
}

.vsh-kpi-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.6rem;
}

.vsh-kpi-card {
  padding: 0.75rem 0.85rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 10px;
  background: var(--paper-bg);
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
}

.vsh-kpi-label {
  font-size: 0.74rem;
  color: var(--paper-muted);
}

.vsh-kpi-val {
  font-size: 1.45rem;
  line-height: 1.2;
  color: var(--paper-ink);
}

.vsh-kpi-val em {
  font-style: normal;
  font-size: 0.85rem;
  font-weight: 500;
  color: var(--paper-muted);
}

.vsh-kpi-sub {
  font-size: 0.72rem;
  color: var(--paper-ink-soft);
}

.vsh-start-col {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 0.5rem;
}

.vsh-start-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  min-height: 52px;
  padding: 0 1.2rem;
  border-radius: 11px;
  background: var(--brand);
  color: var(--brand-fg);
  font-size: 0.94rem;
  font-weight: 700;
  text-decoration: none;
  box-shadow: 0 10px 24px -16px rgba(20, 20, 20, 0.7);
}

.vsh-start-btn:hover {
  background: var(--brand-hover);
}

.vsh-ai-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  min-height: 36px;
  padding: 0 0.8rem;
  border: 1px solid var(--ai-bd);
  border-radius: 8px;
  background: var(--ai-soft);
  color: var(--ai);
  font-size: 0.78rem;
  font-weight: 600;
  text-decoration: none;
}

.vsh-plan-drawer {
  padding: 1rem 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.vsh-section-title {
  margin: 0 0 0.6rem;
  display: flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.84rem;
  font-weight: 700;
}

.vsh-books-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.6rem;
}

@media (max-width: 720px) {
  .vsh-books-grid {
    grid-template-columns: 1fr;
  }
}

.vsh-book-card {
  text-align: left;
  padding: 0.72rem 0.82rem;
  border: 1px solid var(--paper-rule);
  border-radius: 9px;
  background: var(--paper-bg);
  color: var(--paper-ink);
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  cursor: pointer;
}

.vsh-book-card.is-selected {
  border-color: var(--ai);
  box-shadow: 0 0 0 2px var(--ai-soft);
}

.vsh-book-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  font-size: 0.86rem;
}

.vsh-badge {
  padding: 0.1rem 0.4rem;
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-muted);
  font-size: 0.68rem;
  font-weight: 600;
}

.vsh-badge.is-paper {
  background: var(--ai-soft);
  color: var(--ai);
}

.vsh-book-card-sub {
  margin: 0;
  font-size: 0.74rem;
  color: var(--paper-muted);
  line-height: 1.45;
}

.vsh-book-card-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 0.55rem;
  font-size: 0.72rem;
  color: var(--paper-ink-soft);
}

.vsh-book-card-stats .is-due {
  color: var(--warn);
  font-weight: 600;
}

.vsh-plan-controls {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding-top: 0.65rem;
  border-top: 1px solid var(--paper-rule-soft);
}

.vsh-control-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.vsh-control-label {
  min-width: 5.5rem;
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--paper-ink-soft);
}

.vsh-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.vsh-pill {
  min-height: 32px;
  padding: 0 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-bg);
  color: var(--paper-ink);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}

.vsh-pill.is-active {
  border-color: var(--brand);
  background: var(--brand);
  color: var(--brand-fg);
}

.vsh-plan-footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}

.vsh-weak-strip {
  padding: 0.75rem 0.95rem;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.vsh-weak-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.76rem;
  font-weight: 600;
  color: var(--paper-ink-soft);
}

.vsh-link {
  color: var(--ai);
  font-weight: 600;
  text-decoration: none;
  font-size: 0.74rem;
}

.vsh-weak-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.vsh-weak-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 0.3rem;
  padding: 0.2rem 0.52rem;
  border-radius: 999px;
  border: 1px solid var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.75rem;
}

.vsh-weak-chip small {
  font-size: 0.66rem;
  opacity: 0.85;
}

.vsh-banner {
  margin: 0;
  padding: 0.5rem 0.75rem;
  border-radius: 8px;
  font-size: 0.78rem;
}

.vsh-banner.is-notice {
  background: var(--correct-bg);
  border: 1px solid var(--correct-bd);
  color: var(--correct);
}

.vsh-banner.is-error {
  background: var(--wrong-bg);
  border: 1px solid var(--wrong-bd);
  color: var(--wrong);
}

.vsh-loading {
  text-align: center;
  color: var(--paper-muted);
  font-size: 0.86rem;
}

.vsh-icon-md {
  width: 1.15rem;
  height: 1.15rem;
  flex: none;
}

.vsh-icon-sm {
  width: 0.9rem;
  height: 0.9rem;
  flex: none;
}
</style>
