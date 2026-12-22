<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import {
  ArrowRight,
  BookOpenText,
  CheckCircle2,
  Headphones,
  ListChecks,
  Play,
  RefreshCw,
  Settings,
} from 'lucide-vue-next';
import { formatClockMs } from '@shared/audioClock';
import type { TodaySummary } from '@shared/mobileReview';
import { apiRequest } from '../../api/client';
import type { LearningStateResponse } from '@shared/learning/events';
import { fetchLearningState } from '../../composables/useLearningTracker';
import { formatLearningTime, learningEventRoute, resumeLabel } from '../../learningEvents';
import { useDeviceLayout } from '../../composables/useDeviceLayout';
import ThemeToggle from '../../components/ThemeToggle.vue';

const { isCompact } = useDeviceLayout();

const summary = ref<TodaySummary | null>(null);
const learningState = ref<LearningStateResponse | null>(null);
const loading = ref(true);
const refreshing = ref(false);
const error = ref('');
let requestToken = 0;
let firstActivation = true;
let mounted = false;

const resumeLink = computed(() => {
  const resume = summary.value?.resume;
  if (!resume) return '/intensive';
  return { path: '/intensive', query: { segment: resume.segmentId } };
});

const recentFocus = computed(() => learningState.value?.recentFocus?.[0] ?? null);
const recentFocusRoute = computed(() =>
  recentFocus.value ? learningEventRoute(recentFocus.value) : '/intensive',
);
const recentFocusLabel = computed(() =>
  recentFocus.value ? resumeLabel(recentFocus.value) : '',
);
const recentFocusTime = computed(() => {
  const item = recentFocus.value;
  if (!item) return '';
  return formatLearningTime(item.occurredAtMs || Date.parse(item.receivedAt || ''));
});

function errorText(err: unknown, fallback: string) {
  return err instanceof Error && err.message ? err.message : fallback;
}

async function load(manual = false) {
  if (manual) refreshing.value = true;
  if (!summary.value) loading.value = true;
  error.value = '';
  const token = ++requestToken;
  try {
    const [today, learning] = await Promise.all([
      apiRequest<TodaySummary>('/api/mobile/today'),
      fetchLearningState().catch(() => null),
    ]);
    if (token !== requestToken) return;
    summary.value = today;
    learningState.value = learning;
  } catch (err) {
    if (token !== requestToken) return;
    error.value = errorText(err, '加载今日复习失败');
  } finally {
    if (token === requestToken) {
      loading.value = false;
      refreshing.value = false;
    }
  }
}

function handleVisibility() {
  if (document.visibilityState !== 'visible' || !mounted) return;
  void load();
}

onMounted(() => {
  mounted = true;
  document.addEventListener('visibilitychange', handleVisibility);
  void load();
});

onActivated(() => {
  if (firstActivation) {
    firstActivation = false;
    return;
  }
  void load();
});

onBeforeUnmount(() => {
  mounted = false;
  requestToken++;
  document.removeEventListener('visibilitychange', handleVisibility);
});
</script>

<template>
  <div class="mobile-review mobile-today">
    <header class="mobile-topbar">
      <div class="mobile-brand">
        <span class="mobile-brand-mark">InkPrep</span>
        <span class="mobile-brand-sub">四级</span>
      </div>
      <span class="mobile-topbar-spacer"></span>
      <ThemeToggle v-if="isCompact" compact />
      <RouterLink
        to="/settings"
        class="mobile-icon-btn"
        aria-label="我的与设置"
        title="我的与设置"
        data-today-settings-link
      >
        <Settings aria-hidden="true" />
      </RouterLink>
      <button
        type="button"
        class="mobile-icon-btn"
        :class="{ 'is-spinning': refreshing }"
        aria-label="刷新今日数据"
        title="刷新今日数据"
        :disabled="refreshing"
        @click="load(true)"
      >
        <RefreshCw aria-hidden="true" />
      </button>
    </header>

    <main class="mobile-today-body">
      <section class="mobile-hero" aria-labelledby="mobile-today-title">
        <h1 id="mobile-today-title">今日复习</h1>
      </section>

      <section class="mobile-panel" aria-labelledby="mobile-quick-practice-title" data-today-quick-practice>
        <div class="mobile-panel-head">
          <h2 id="mobile-quick-practice-title">开始练题</h2>
          <RouterLink :to="{ path: '/', query: { full: '1' } }" class="mobile-text-btn">全部套卷</RouterLink>
        </div>
        <div class="mobile-quick-practice-grid">
          <RouterLink to="/practice" class="mobile-quick-chip">仔细阅读</RouterLink>
          <RouterLink to="/listening" class="mobile-quick-chip">听力做题</RouterLink>
          <RouterLink to="/matching" class="mobile-quick-chip">段落匹配</RouterLink>
          <RouterLink to="/slots" class="mobile-quick-chip">选词填空</RouterLink>
          <RouterLink to="/writing" class="mobile-quick-chip">写作翻译</RouterLink>
          <RouterLink to="/exam" class="mobile-quick-chip">仿真模考</RouterLink>
        </div>
      </section>

      <section
        v-if="recentFocus || summary?.resume || learningState?.recordingPaused"
        class="mobile-panel"
        aria-labelledby="mobile-continuation-title"
        data-mobile-continuation
      >
        <div class="mobile-panel-head">
          <h2 id="mobile-continuation-title">继续上次</h2>
          <BookOpenText
            v-if="recentFocus && (recentFocus.domain === 'reading' || recentFocus.domain === 'vocab' || recentFocus.domain === 'writing')"
            aria-hidden="true"
          />
          <ListChecks v-else-if="recentFocus && recentFocus.domain === 'exam'" aria-hidden="true" />
          <Headphones v-else aria-hidden="true" />
        </div>
        <div v-if="recentFocus" class="mobile-resume-row">
          <div class="mobile-resume-main">
            <p class="mobile-resume-title" data-mobile-continuation-label>{{ recentFocusLabel }}</p>
            <p class="mobile-resume-meta">
              <span>{{ recentFocusTime }}</span>
              <template v-if="learningState?.recordingPaused"> · 学习记录已暂停</template>
            </p>
          </div>
          <RouterLink :to="recentFocusRoute" class="mobile-btn-primary" data-mobile-continuation-resume>
            继续
            <ArrowRight aria-hidden="true" />
          </RouterLink>
        </div>
        <div v-else-if="summary?.resume" class="mobile-resume-row">
          <div class="mobile-resume-main">
            <p class="mobile-resume-title">{{ summary.resume.title }}</p>
            <p class="mobile-resume-meta" data-testid="today-resume-position">
              <Play aria-hidden="true" />
              已听到 {{ formatClockMs(summary.resume.positionMs) }}
            </p>
          </div>
          <RouterLink :to="resumeLink" class="mobile-btn-primary">
            继续精听
            <Play aria-hidden="true" />
          </RouterLink>
        </div>
        <div v-else class="mobile-resume-row">
          <p class="mobile-empty-inline">记录已暂停</p>
          <RouterLink to="/settings?tab=profile" class="mobile-btn-secondary">记录与隐私</RouterLink>
        </div>
      </section>

      <div v-if="error" class="mobile-alert" role="alert">
        <span>今日数据加载失败：{{ error }}</span>
        <button type="button" @click="load()">重试</button>
      </div>

      <div v-if="loading && !summary" class="mobile-loading" role="status">正在加载今日复习…</div>

      <template v-else-if="summary">
        <section class="mobile-action-grid" aria-label="今日任务">
          <RouterLink to="/words" class="mobile-action-card mobile-action-words">
            <span class="mobile-action-icon" aria-hidden="true">
              <BookOpenText />
            </span>
            <span class="mobile-action-label">
              {{ summary.vocabPlan ? `${summary.vocabPlan.activeBookTitle}` : '待背单词' }}
            </span>
            <span class="mobile-action-count" data-testid="today-due-count">{{ summary.dueCount }}</span>
            <span v-if="summary.vocabPlan" class="mobile-action-meta" data-testid="today-vocab-plan">
              <template v-if="summary.dueCount === 0 && summary.vocabPlan.newTarget > summary.vocabPlan.newDone">
                今天新学 {{ summary.vocabPlan.newTarget - summary.vocabPlan.newDone }} 词
              </template>
              <template v-else>
                新学 {{ summary.vocabPlan.newDone }}/{{ summary.vocabPlan.newTarget }} · 复习
                {{ summary.vocabPlan.reviewDone }}/{{ summary.vocabPlan.reviewTarget }}
              </template>
              <template v-if="summary.vocabPlan.streakDays > 0"> · 打卡 {{ summary.vocabPlan.streakDays }} 天</template>
            </span>
            <span class="mobile-action-cta">
              开始背词
              <ArrowRight aria-hidden="true" />
            </span>
          </RouterLink>

          <RouterLink to="/mistakes" class="mobile-action-card mobile-action-mistakes">
            <span class="mobile-action-icon" aria-hidden="true">
              <ListChecks />
            </span>
            <span class="mobile-action-label">待刷错题</span>
            <span class="mobile-action-count" data-testid="today-mistake-count">{{ summary.mistakeCount }}</span>
            <span class="mobile-action-cta">
              重刷错题
              <ArrowRight aria-hidden="true" />
            </span>
          </RouterLink>

          <RouterLink
            to="/intensive"
            class="mobile-action-card mobile-action-intensive"
            data-today-intensive-link
          >
            <span class="mobile-action-icon" aria-hidden="true">
              <Headphones />
            </span>
            <span class="mobile-action-label">精听跟读</span>
            <span class="mobile-action-cta">
              去精听
              <ArrowRight aria-hidden="true" />
            </span>
          </RouterLink>
        </section>

        <div class="mobile-today-footer">
          <RouterLink :to="{ path: '/', query: { full: '1' } }" class="mobile-text-btn" data-today-full-link>
            完整练习与模考
          </RouterLink>
        </div>
      </template>

      <div v-else-if="!error" class="mobile-empty-state">
        <CheckCircle2 aria-hidden="true" />
        <h2>今日暂无复习任务</h2>
        <div class="mobile-empty-actions">
          <RouterLink :to="{ path: '/', query: { full: '1' } }" class="mobile-btn-primary">打开完整练习</RouterLink>
        </div>
      </div>
    </main>
  </div>
</template>
