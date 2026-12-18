<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { BookOpen, Compass, Headphones, PenLine } from 'lucide-vue-next';
import type { LearningStateResponse, RecentFocusItem } from '@shared/learning/events';
import { fetchLearningState } from '../composables/useLearningTracker';
import { useOfficialCatalog, studyTitle } from '../api/useOfficialCatalog';
import { formatLearningTime, learningEventRoute, resumeLabel } from '../learningEvents';

type ShelfMode = 'papers' | 'sections';

interface CatalogMaterial {
  paperId: string;
  materialId: string;
  type: string;
  title: string;
  publishable: boolean;
  disabledReason: string | null;
}

interface CatalogPaper {
  paperId: string;
  label: string;
  personalExamReady: boolean;
  wordBank: { paperId: string; title: string } | null;
  readingMaterials: CatalogMaterial[];
  listeningSegments: Array<{ segmentId: string; practiceReady: boolean; publishable: boolean }>;
  listeningSections: Array<{
    id: 'A' | 'B' | 'C';
    title: string;
    publishable: boolean;
    practiceReady: boolean;
    segments: Array<{ segmentId: string }>;
  }>;
}

interface BookletEntry {
  key: string;
  part: string;
  title: string;
  meta: string;
  to?: { path: string; query?: Record<string, string> };
}

const router = useRouter();
const { papers } = useOfficialCatalog();
const learningState = ref<LearningStateResponse | null>(null);
const shelfMode = ref<ShelfMode>('papers');
const selectedPaperId = ref('');
const search = new URLSearchParams(location.search);
const showDemo = import.meta.env.DEV && ['demo', 'debug', 'reserved'].some((key) => search.has(key));

const SECTION_ENTRIES = [
  { to: '/practice', title: '仔细阅读', meta: '连续滚动真卷 · 46–55 题', icon: BookOpen },
  { to: '/matching', title: '段落匹配', meta: '段落号划除 + 底部单题栏', icon: Compass },
  { to: '/slots', title: '选词填空', meta: 'A–O 词库 + 正文直接点填', icon: PenLine },
  { to: '/listening', title: '真题听力', meta: '真实原轨 · 逐篇播放与精听', icon: Headphones },
  { to: '/writing', title: '写作与翻译', meta: '固定行距横线稿纸', icon: PenLine },
];

const paperList = computed(() => papers.value as unknown as CatalogPaper[]);
const selectedPaper = computed(
  () => paperList.value.find((paper) => paper.paperId === selectedPaperId.value) ?? null,
);

function paperExamReady(paper: CatalogPaper) {
  return Boolean(paper.personalExamReady);
}

function paperHeading(label: string): string {
  const match = /^(\d{4})\s*年\s*(\d+)\s*月/.exec(label);
  return match ? `${match[1]} 年 ${match[2]} 月` : '2025 年四级真题';
}

function paperShortName(label: string): string {
  const match = /第\s*(\d+)\s*套/.exec(label);
  return match ? `第 ${match[1]} 套` : label;
}

const groupedPapers = computed(() => {
  const groups = new Map<string, CatalogPaper[]>();
  for (const paper of paperList.value) {
    const heading = paperHeading(paper.label);
    const list = groups.get(heading) ?? [];
    list.push(paper);
    groups.set(heading, list);
  }
  return [...groups.entries()].map(([heading, items]) => ({ heading, papers: items }));
});

const bookletEntries = computed<BookletEntry[]>(() => {
  const paper = selectedPaper.value;
  if (!paper) return [];
  const entries: BookletEntry[] = [
    {
      key: 'writing',
      part: 'Part I · IV',
      title: '写作与翻译',
      meta: '横线稿纸 · 作文 / 汉译英',
      to: { path: '/writing', query: { paperId: paper.paperId } },
    },
  ];

  if (paper.listeningSections?.length) {
    for (const section of paper.listeningSections) {
      const ready = section.practiceReady || section.publishable;
      entries.push({
        key: `listen-${section.id}`,
        part: 'Part II',
        title: `听力理解 · ${section.title}`,
        meta: ready ? '真实原轨 · 逐篇练习' : '暂未开放',
        to: ready
          ? { path: '/listening', query: { fixture: `${paper.paperId}|section:${section.id}` } }
          : undefined,
      });
    }
  } else if (paper.listeningSegments?.length) {
    const segment = paper.listeningSegments.find((item) => item.practiceReady || item.publishable);
    entries.push({
      key: 'listen',
      part: 'Part II',
      title: '听力理解',
      meta: segment ? '真实原轨 · 逐篇练习' : '暂未开放',
      to: segment
        ? { path: '/listening', query: { fixture: `${paper.paperId}|${segment.segmentId}` } }
        : undefined,
    });
  } else {
    entries.push({ key: 'listen', part: 'Part II', title: '听力理解', meta: '暂无可用原轨' });
  }

  if (paper.wordBank) {
    entries.push({
      key: 'slots',
      part: 'Part III · Section A',
      title: '选词填空',
      meta: 'A–O 词库 · 正文直接点填',
      to: { path: '/slots', query: { paperId: paper.paperId } },
    });
  }

  const matching = (paper.readingMaterials ?? []).filter((item) => item.type === 'paragraph_match');
  if (matching.length) {
    for (const material of matching) {
      entries.push({
        key: `match-${material.materialId}`,
        part: 'Part III · Section B',
        title: `段落匹配 · ${studyTitle(material.title)}`,
        meta: material.publishable ? '全段 + 题目 · 标号划除' : '暂未开放',
        to: material.publishable
          ? { path: '/matching', query: { fixture: `${paper.paperId}|${material.materialId}` } }
          : undefined,
      });
    }
  } else {
    entries.push({ key: 'match-empty', part: 'Part III · Section B', title: '段落匹配', meta: '暂未开放' });
  }

  const reading = (paper.readingMaterials ?? []).filter((item) => item.type !== 'paragraph_match');
  if (reading.length) {
    for (const material of reading) {
      entries.push({
        key: `read-${material.materialId}`,
        part: 'Part III · Section C',
        title: `仔细阅读 · ${studyTitle(material.title)}`,
        meta: material.publishable ? '连续滚动真卷 · 不强制分页' : '暂未开放',
        to: material.publishable
          ? { path: '/practice', query: { fixture: `${paper.paperId}|${material.materialId}` } }
          : undefined,
      });
    }
  } else {
    entries.push({ key: 'read-empty', part: 'Part III · Section C', title: '仔细阅读', meta: '暂未开放' });
  }

  return entries;
});

const recentFocusItem = computed<RecentFocusItem | null>(
  () => learningState.value?.recentFocus?.[0] ?? null,
);
const recentFocusRoute = computed(() =>
  recentFocusItem.value ? learningEventRoute(recentFocusItem.value) : { path: '/' },
);
const recentFocusSummary = computed(() =>
  recentFocusItem.value ? resumeLabel(recentFocusItem.value) : '',
);
const recentFocusTime = computed(() => {
  const item = recentFocusItem.value;
  if (!item) return '';
  return formatLearningTime(item.occurredAtMs || Date.parse(item.receivedAt || ''));
});

onMounted(async () => {
  learningState.value = await fetchLearningState().catch(() => null);
});

function openPaper(paperId: string) {
  selectedPaperId.value = paperId;
}

function openDemo(path: string) {
  void router.push(path);
}
</script>

<template>
  <div class="page-shell home-shelf" data-page="home-shelf">
    <!-- Single continuation strip: one place to resume, no duplicated cards/stats. -->
    <section
      v-if="learningState?.recordingPaused || recentFocusItem"
      class="panel home-continuation"
      data-home-continuation
    >
      <div class="home-continuation-main">
        <div class="home-continuation-title">
          <Compass :size="16" aria-hidden="true" />
          <span>继续上次</span>
        </div>
        <template v-if="recentFocusItem">
          <p class="home-continuation-label" data-home-continuation-label>
            {{ recentFocusSummary }}
          </p>
          <p class="home-continuation-meta">
            {{ recentFocusTime }}
            <template v-if="learningState?.recordingPaused"> · 学习记录已暂停</template>
          </p>
        </template>
        <p v-else class="home-continuation-meta" data-home-continuation-paused>
          学习记录已暂停；可在设置里随时恢复或清空。
        </p>
      </div>
      <div class="home-continuation-actions">
        <RouterLink
          v-if="recentFocusItem"
          class="btn-primary"
          :to="recentFocusRoute"
          data-home-continuation-resume
        >
          继续
        </RouterLink>
        <RouterLink v-if="learningState?.recordingPaused" to="/settings?tab=profile" class="btn-muted">
          记录与隐私
        </RouterLink>
      </div>
    </section>

    <template v-if="selectedPaper">
      <header class="home-booklet-head">
        <button type="button" class="btn-muted" data-booklet-back @click="selectedPaperId = ''">
          ← 返回书架
        </button>
        <div class="home-booklet-title">
          <h1 class="page-title">{{ selectedPaper.label }}</h1>
        </div>
        <RouterLink
          :to="{ path: '/words/study', query: { paperId: selectedPaper.paperId, from: '/' } }"
          class="btn-muted"
          data-booklet-vocab-sweep
          title="刷卷前先背本卷 15 个高频考点词"
        >
          考前扫词
        </RouterLink>
        <RouterLink
          v-if="paperExamReady(selectedPaper)"
          :to="{ path: '/exam', query: { paperId: selectedPaper.paperId } }"
          class="btn-primary"
          data-booklet-exam
        >
          整卷个人模考
        </RouterLink>
        <button
          v-else
          type="button"
          class="btn-muted"
          disabled
          title="本套暂无独立听力原轨，暂不支持整卷模考"
          data-booklet-exam
        >
          仅支持单项练
        </button>
      </header>

      <ul class="home-booklet-list">
        <li v-for="entry in bookletEntries" :key="entry.key">
          <RouterLink v-if="entry.to" :to="entry.to" class="home-booklet-row" :data-booklet-entry="entry.key">
            <span class="home-booklet-part">{{ entry.part }}</span>
            <span class="home-booklet-name">{{ entry.title }}</span>
            <span class="home-booklet-meta">{{ entry.meta }}</span>
          </RouterLink>
          <div v-else class="home-booklet-row is-disabled" :data-booklet-entry="entry.key">
            <span class="home-booklet-part">{{ entry.part }}</span>
            <span class="home-booklet-name">{{ entry.title }}</span>
            <span class="home-booklet-meta">{{ entry.meta }}</span>
          </div>
        </li>
      </ul>
    </template>

    <template v-else>
      <header class="home-shelf-head">
        <h1 class="page-title">2025 年英语四级真题</h1>
        <div class="home-shelf-seg" role="group" aria-label="书架视图">
          <button
            type="button"
            class="home-shelf-seg-btn"
            :class="{ 'is-active': shelfMode === 'papers' }"
            :aria-pressed="shelfMode === 'papers'"
            data-shelf-mode="papers"
            @click="shelfMode = 'papers'"
          >
            按套卷
          </button>
          <button
            type="button"
            class="home-shelf-seg-btn"
            :class="{ 'is-active': shelfMode === 'sections' }"
            :aria-pressed="shelfMode === 'sections'"
            data-shelf-mode="sections"
            @click="shelfMode = 'sections'"
          >
            按题型专练
          </button>
        </div>
      </header>

      <template v-if="shelfMode === 'papers'">
        <p v-if="!paperList.length" class="page-note" data-shelf-empty>正在加载 2025 四级试卷…</p>
        <section
          v-for="group in groupedPapers"
          :key="group.heading"
          class="home-shelf-group"
          :aria-label="group.heading"
        >
          <h2 class="home-shelf-month">{{ group.heading }}</h2>
          <div class="home-bookshelf">
            <button
              v-for="paper in group.papers"
              :key="paper.paperId"
              type="button"
              class="home-book-card"
              :class="{ 'is-partial': !paperExamReady(paper) }"
              :data-paper-card="paper.paperId"
              @click="openPaper(paper.paperId)"
            >
              <span class="home-book-name">{{ paperShortName(paper.label) }}</span>
              <span class="home-book-meta">{{ paperExamReady(paper) ? '可整卷模考' : '仅单项练' }}</span>
              <span class="home-book-arrow" aria-hidden="true">进入试卷册 →</span>
            </button>
          </div>
        </section>
      </template>

      <template v-else>
        <div class="home-bookshelf home-section-shelf">
          <RouterLink
            v-for="entry in SECTION_ENTRIES"
            :key="entry.to"
            :to="entry.to"
            class="home-book-card home-section-card"
            :data-section-entry="entry.to"
          >
            <component :is="entry.icon" :size="18" aria-hidden="true" />
            <span class="home-book-name">{{ entry.title }}</span>
            <span class="home-book-meta">{{ entry.meta }}</span>
          </RouterLink>
        </div>
        <div v-if="showDemo" class="home-demo-links">
          <button type="button" class="btn-muted" @click="openDemo('/matching?fixture=FIXTURE-CET4-MATCH-DEMO')">
            示例 · 段落匹配
          </button>
          <button type="button" class="btn-muted" @click="openDemo('/practice?fixture=FIXTURE-CET4-READING-DEMO')">
            示例 · 仔细阅读
          </button>
          <button type="button" class="btn-muted" @click="openDemo('/listening?fixture=FIXTURE-LISTENING-MEETING')">
            示例 · 听力
          </button>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.home-shelf {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
.home-continuation {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem 1rem;
}
.home-continuation-main {
  min-width: 0;
}
.home-continuation-title {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.86rem;
  font-weight: 700;
  color: var(--paper-ink);
}
.home-continuation-label {
  margin: 0.25rem 0 0;
  font-size: 0.88rem;
  color: var(--paper-ink-soft);
}
.home-continuation-meta {
  margin: 0.2rem 0 0;
  font-size: 0.76rem;
  color: var(--paper-muted);
}
.home-continuation-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}
.home-shelf-head,
.home-booklet-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem 1rem;
}
.home-booklet-head {
  align-items: flex-start;
}
.home-booklet-title {
  min-width: 0;
  flex: 1 1 16rem;
}
.home-shelf-seg {
  display: inline-flex;
  gap: 0.2rem;
  padding: 0.15rem;
  border: 1px solid var(--paper-rule);
  border-radius: 8px;
  background: var(--paper-subtle);
}
.home-shelf-seg-btn {
  display: inline-flex;
  align-items: center;
  min-height: 36px;
  padding: 0 0.8rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--paper-muted);
  font-size: 0.84rem;
  font-weight: 500;
  line-height: 1;
}
.home-shelf-seg-btn.is-active {
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-weight: 700;
  box-shadow: 0 1px 2px rgba(45, 35, 20, 0.12);
}
.home-shelf-group {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}
.home-shelf-month {
  margin: 0;
  font-size: 0.82rem;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--paper-muted);
}
.home-bookshelf {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 0.65rem;
}
.home-book-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.35rem;
  min-height: 108px;
  padding: 0.9rem 1rem;
  border: 1px solid var(--paper-rule);
  border-radius: 10px;
  background: var(--paper-subtle);
  color: var(--paper-ink);
  text-align: left;
  text-decoration: none;
  box-shadow: 0 1px 1px rgba(45, 35, 20, 0.03);
}
.home-book-card:hover {
  border-color: var(--select-bd);
  background: var(--paper-surface);
}
.home-book-card.is-partial {
  background: transparent;
}
.home-book-name {
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 1.02rem;
  font-weight: 700;
}
.home-book-meta {
  font-size: 0.76rem;
  line-height: 1.5;
  color: var(--paper-muted);
}
.home-book-arrow {
  margin-top: auto;
  font-size: 0.74rem;
  font-weight: 600;
  color: var(--paper-ink-soft);
}
.home-section-card :deep(svg),
.home-section-card > svg {
  color: var(--paper-muted);
}
.home-booklet-list {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  margin: 0;
  padding: 0;
  list-style: none;
}
.home-booklet-row {
  display: grid;
  grid-template-columns: 8.5rem minmax(0, 1fr);
  gap: 0.15rem 0.75rem;
  padding: 0.8rem 0.95rem;
  border: 1px solid var(--paper-rule);
  border-radius: 8px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  text-decoration: none;
}
.home-booklet-row:hover:not(.is-disabled) {
  border-color: var(--select-bd);
}
.home-booklet-row.is-disabled {
  opacity: 0.55;
}
.home-booklet-part {
  grid-row: span 2;
  font-size: 0.74rem;
  font-weight: 600;
  color: var(--paper-muted);
}
.home-booklet-name {
  font-size: 0.92rem;
  font-weight: 700;
}
.home-booklet-meta {
  font-size: 0.76rem;
  color: var(--paper-muted);
}
.home-demo-links {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  margin-top: 0.5rem;
}
@media (max-width: 639px) {
  .home-booklet-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .home-booklet-part {
    grid-row: auto;
  }
  .home-bookshelf {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
