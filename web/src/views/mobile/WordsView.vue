<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import {
  ArrowLeft,
  BookOpenText,
  CheckCircle2,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
} from 'lucide-vue-next';
import type { WordLookupResult } from '@shared/dictionary';
import type {
  MobileWordsResponse,
  RateWordResult,
  ReviewWord,
  WordRating,
} from '@shared/mobileReview';
import { apiRequest, makeActionId } from '../../api/client';
import CueAudioPlayer from '../../components/shared/CueAudioPlayer.vue';
import VocabStudyHub from '../../components/review/VocabStudyHub.vue';
import { trackLearning } from '../../composables/useLearningTracker';
import { LEARNING_EVENT_TYPE } from '@shared/learning/events';

const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });

const STAGE_LABELS = ['新词 / 重学', '初识', '巩固', '熟悉', '牢记', '已掌握'] as const;
// Stage 0 is re-learning (reappears in this session, then next day); stages 1..5 use fixed days.
const STAGE_INTERVAL_DAYS = [0, 1, 3, 7, 15, 30] as const;

type Mode = 'due' | 'error' | 'list' | 'single';

const words = ref<ReviewWord[]>([]);
const loaded = ref(false);
const loading = ref(true);
const refreshing = ref(false);
const error = ref('');
const mode = ref<Mode>('due');
const queue = ref<ReviewWord[]>([]);
const total = ref(0);
const completedIds = ref<string[]>([]);
const query = ref('');
const notice = ref('');

const flipped = ref(false);
const ratingPending = ref(false);
const rateError = ref('');

const lookupOpen = ref(false);
const lookupLoading = ref(false);
const lookupError = ref('');
const lookupResult = ref<WordLookupResult | null>(null);
const lookupCache = new Map<string, WordLookupResult>();
let lookupToken = 0;

const cueAudioRef = ref<{ pause: () => void } | null>(null);

let loadToken = 0;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let firstActivation = true;

const current = computed<ReviewWord | null>(() => queue.value[0] ?? null);

const progressText = computed(() => {
  if (mode.value === 'list') return `${words.value.length} 词`;
  if (mode.value === 'single') return '词表复习';
  return `${completedIds.value.length} / ${total.value}`;
});

const headingText = computed(() => {
  if (mode.value === 'list') return '词表';
  if (mode.value === 'error') return '易错复习';
  if (mode.value === 'single') return '词卡';
  return '今日复习';
});

const stageLabel = (stage: number) => STAGE_LABELS[stage] ?? `阶段 ${stage}`;

function displayPhonetic(raw: string) {
  const value = raw.trim();
  if (!value) return '';
  return /^[/\[].*[/\]]$/.test(value) ? value : `/${value}/`;
}

const knownPreview = computed(() => {
  const stage = current.value?.stage ?? 0;
  return `${STAGE_INTERVAL_DAYS[Math.min(5, stage + 1)]} 天后`;
});

const hardPreview = computed(() => {
  const stage = current.value?.stage ?? 0;
  if (stage >= 2) return `${STAGE_INTERVAL_DAYS[stage - 1]} 天后`;
  return '1 天后';
});

const frontPhonetic = computed(
  () => current.value?.phonetic || lookupResult.value?.phonetic || '',
);
const frontPos = computed(() => current.value?.pos || lookupResult.value?.pos || '');

const sourceLabel = computed(() => {
  const card = current.value;
  if (!card) return '';
  if (card.sourceLabel) return card.sourceLabel;
  const match = card.sources?.find((source) => source.sentence === card.sentence);
  return match?.sourceLabel || card.sources?.[0]?.sourceLabel || '';
});

const sourceList = computed(() => current.value?.sources ?? []);

const sentenceParts = computed(() => {
  const card = current.value;
  if (!card) return [];
  const source = card.sources?.find((item) => item.sentence === card.sentence);
  return highlightSentence(card.sentence, source?.surfaceForm || card.word);
});

const currentDueLabel = computed(() => {
  const card = current.value;
  if (!card) return '';
  const due = relativeDue(card.dueAtMs);
  return card.dueAtMs <= Date.now() ? due : `下次复习：${due}`;
});

const filteredWords = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  if (!keyword) return words.value;
  return words.value.filter(
    (word) =>
      word.word.toLowerCase().includes(keyword) ||
      word.meaning.toLowerCase().includes(keyword) ||
      word.sentence.toLowerCase().includes(keyword),
  );
});

function errorText(err: unknown, fallback: string) {
  return err instanceof Error && err.message ? err.message : fallback;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightSentence(sentence: string, word: string) {
  const term = escapeRegExp(word.trim());
  if (!term) return [{ text: sentence, hit: false }];
  const pattern = new RegExp(`(${term}[a-zA-Z]*)`, 'ig');
  const parts: Array<{ text: string; hit: boolean }> = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sentence)) !== null) {
    if (match.index > last) parts.push({ text: sentence.slice(last, match.index), hit: false });
    parts.push({ text: match[0], hit: true });
    last = match.index + match[0].length;
  }
  if (last < sentence.length) parts.push({ text: sentence.slice(last), hit: false });
  return parts.length ? parts : [{ text: sentence, hit: false }];
}

function relativeDue(dueAtMs: number) {
  const diff = dueAtMs - Date.now();
  if (diff <= 0) return '现在到期';
  const hours = diff / 3_600_000;
  if (hours < 24) return `${Math.max(1, Math.ceil(hours))} 小时后`;
  return `${Math.max(1, Math.round(diff / 86_400_000))} 天后`;
}

function shortDue(word: ReviewWord) {
  if (word.dueAtMs <= Date.now()) return '今日到期';
  const diff = word.dueAtMs - Date.now();
  const hours = diff / 3_600_000;
  if (hours < 24) return `${Math.max(1, Math.ceil(hours))} 小时后`;
  return `${Math.max(1, Math.round(diff / 86_400_000))} 天后`;
}

function sortedDueQueue() {
  const now = Date.now();
  const priority = (word: ReviewWord) =>
    word.lapseCount >= 2 ? 0 : word.stage > 0 || word.lapseCount > 0 ? 1 : 2;
  return words.value
    .filter((word) => word.dueAtMs <= now)
    .map((word, index) => ({ word, index }))
    .sort(
      (a, b) =>
        priority(a.word) - priority(b.word) ||
        a.word.dueAtMs - b.word.dueAtMs ||
        a.index - b.index,
    )
    .map((item) => item.word);
}

function sortedErrorQueue() {
  return words.value
    .filter((word) => word.lapseCount > 0)
    .map((word, index) => ({ word, index }))
    .sort(
      (a, b) =>
        b.word.lapseCount - a.word.lapseCount ||
        a.word.dueAtMs - b.word.dueAtMs ||
        a.index - b.index,
    )
    .map((item) => item.word);
}

function lookupKey(word: string, sentence: string) {
  return `${word.toLowerCase()}\u0000${sentence}`;
}

function stopSentence() {
  cueAudioRef.value?.pause();
}

function syncCard() {
  stopSentence();
  flipped.value = false;
  lookupOpen.value = false;
  lookupLoading.value = false;
  lookupError.value = '';
  lookupResult.value = null;
  lookupToken++;
  const card = current.value;
  if (!card) return;
  const cached = lookupCache.get(lookupKey(card.word, card.sentence));
  if (cached) {
    lookupResult.value = cached;
    return;
  }
  if (!card.phonetic || !card.pos) void fetchLookup(card);
}

async function fetchLookup(card: ReviewWord) {
  const key = lookupKey(card.word, card.sentence);
  const cached = lookupCache.get(key);
  if (cached) {
    lookupResult.value = cached;
    return;
  }
  const token = ++lookupToken;
  lookupLoading.value = true;
  lookupError.value = '';
  try {
    const params = new URLSearchParams({ word: card.word, sentence: card.sentence });
    const data = await apiRequest<{ result: WordLookupResult }>(`/api/vocab/lookup?${params}`);
    lookupCache.set(key, data.result);
    if (token !== lookupToken || current.value?.vocabId !== card.vocabId) return;
    lookupResult.value = data.result;
    const source = card.sources?.[0];
    trackLearning(
      LEARNING_EVENT_TYPE.vocab.lookup,
      {
        paperId: source?.paperId,
        itemId: source?.itemId,
        materialFingerprint: source ? `${source.paperId}:${source.itemId}` : undefined,
      },
      {
        lemma: data.result.lemma,
        surfaceForm: data.result.surfaceForm || card.word,
        senseKey: data.result.senseKey,
        foundInLocalDict: Boolean(data.result.foundInLocalDict),
        occurrence: 'mobile_words',
      },
    );
  } catch (err) {
    if (token !== lookupToken || current.value?.vocabId !== card.vocabId) return;
    lookupError.value = errorText(err, '查义失败，请稍后重试');
  } finally {
    if (token === lookupToken) lookupLoading.value = false;
  }
}

function showNotice(message: string) {
  notice.value = message;
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    notice.value = '';
    noticeTimer = null;
  }, 2600);
}

function clearNotice() {
  notice.value = '';
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
}

function startDueSession() {
  const next = sortedDueQueue();
  mode.value = 'due';
  queue.value = next;
  total.value = next.length;
  completedIds.value = [];
  error.value = '';
  rateError.value = '';
  syncCard();
}

function startErrorSession() {
  const next = sortedErrorQueue();
  mode.value = 'error';
  queue.value = next;
  total.value = next.length;
  completedIds.value = [];
  rateError.value = '';
  clearNotice();
  syncCard();
}

function openListMode() {
  mode.value = 'list';
  queue.value = [];
  total.value = 0;
  completedIds.value = [];
  rateError.value = '';
  syncCard();
}

function toggleListChip() {
  if (mode.value === 'list' || mode.value === 'single') {
    if (mode.value === 'list') startDueSession();
    else openListMode();
    return;
  }
  openListMode();
}

function toggleErrorChip() {
  if (mode.value === 'error') startDueSession();
  else startErrorSession();
}

function returnToList() {
  openListMode();
}

function openSingle(word: ReviewWord) {
  mode.value = 'single';
  queue.value = [word];
  total.value = 1;
  completedIds.value = [];
  rateError.value = '';
  clearNotice();
  syncCard();
}

function flipCard() {
  if (!current.value) return;
  flipped.value = !flipped.value;
}

function openLookup() {
  if (!current.value) return;
  lookupOpen.value = !lookupOpen.value;
  if (lookupOpen.value && !lookupResult.value && !lookupLoading.value) {
    void fetchLookup(current.value);
  }
}

function retryLookup() {
  if (current.value) void fetchLookup(current.value);
}

async function rate(rating: WordRating) {
  const card = current.value;
  if (!card || ratingPending.value) return;
  ratingPending.value = true;
  rateError.value = '';
  const modeAtRequest = mode.value;
  const previousStage = card.stage;
  try {
    const res = await apiRequest<RateWordResult>(
      `/api/mobile/words/${encodeURIComponent(card.vocabId)}/rate`,
      {
        method: 'POST',
        body: JSON.stringify({ rating, actionId: makeActionId('mobile-rate') }),
      },
    );
    const source = card.sources?.[0];
    trackLearning(
      LEARNING_EVENT_TYPE.vocab.reviewed,
      {
        paperId: source?.paperId,
        itemId: source?.itemId,
        materialFingerprint: source ? `${source.paperId}:${source.itemId}` : undefined,
      },
      {
        vocabId: card.vocabId,
        lemma: card.word,
        rating,
        stageBefore: previousStage,
        stageAfter: res.stage,
        lapseCount: res.lapseCount,
        intervalDays: Math.max(0, Math.round((res.dueAtMs - Date.now()) / 86_400_000)),
        mode: modeAtRequest,
        source: 'mobile_words',
      },
    );
    const stored = words.value.find((word) => word.vocabId === card.vocabId) ?? card;
    const updated = {
      stage: res.stage,
      dueAtMs: res.dueAtMs,
      lapseCount: res.lapseCount,
    };
    Object.assign(stored, updated);
    if (stored !== card) Object.assign(card, updated);

    if (mode.value !== modeAtRequest) {
      syncCard();
      return;
    }
    if (modeAtRequest === 'single') {
      if (rating === 'again') {
        queue.value = [stored];
        total.value = 1;
        showNotice('已降回重学，稍后可再次复习。');
        syncCard();
      } else {
        mode.value = 'list';
        queue.value = [];
        total.value = 0;
        completedIds.value = [];
        showNotice(`已更新「${stored.word}」：${relativeDue(res.dueAtMs)}复习`);
        syncCard();
      }
    } else {
      const rest = queue.value.slice(1);
      if (rating === 'again') {
        const insertAt = Math.min(3, rest.length);
        rest.splice(insertAt, 0, stored);
        queue.value = rest;
        showNotice('已加入稍后重现（3 张卡后）。');
      } else {
        if (!completedIds.value.includes(stored.vocabId)) {
          completedIds.value = [...completedIds.value, stored.vocabId];
        }
        queue.value = rest;
        showNotice(`已安排：${relativeDue(res.dueAtMs)}复习`);
      }
      syncCard();
    }
  } catch (err) {
    rateError.value = errorText(err, '保存复习进度失败，请重试');
  } finally {
    ratingPending.value = false;
  }
}

async function load(manual = false, keepList = false) {
  if (manual) refreshing.value = true;
  if (!loaded.value) loading.value = true;
  error.value = '';
  const token = ++loadToken;
  try {
    const data = await apiRequest<MobileWordsResponse>('/api/mobile/words');
    if (token !== loadToken) return;
    words.value = data.words ?? [];
    loaded.value = true;
    if (keepList && mode.value === 'list') {
      syncCard();
    } else {
      startDueSession();
    }
  } catch (err) {
    if (token !== loadToken) return;
    error.value = errorText(err, '加载单词失败');
  } finally {
    if (token === loadToken) {
      loading.value = false;
      refreshing.value = false;
    }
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
  void load();
});

onDeactivated(() => {
  stopSentence();
});

onBeforeUnmount(() => {
  loadToken++;
  lookupToken++;
  if (noticeTimer) clearTimeout(noticeTimer);
  stopSentence();
});
</script>

<template>
  <div class="mobile-review mobile-words" :class="{ 'is-embedded': props.embedded }">
    <header class="mobile-topbar mobile-words-bar">
      <RouterLink
        v-if="!props.embedded"
        to="/today"
        class="mobile-icon-btn"
        aria-label="返回今日"
        title="返回今日"
      >
        <ArrowLeft aria-hidden="true" />
      </RouterLink>
      <div class="mobile-words-heading">
        <h1>{{ headingText }}</h1>
        <span class="mobile-words-progress" data-testid="words-progress">{{ progressText }}</span>
      </div>
      <RouterLink
        v-if="!props.embedded"
        to="/settings"
        class="mobile-icon-btn"
        aria-label="我的与设置"
        title="我的与设置"
      >
        <Settings aria-hidden="true" />
      </RouterLink>
      <div class="mobile-segmented" role="group" aria-label="词卡分类">
        <button
          type="button"
          :aria-pressed="mode === 'list' || mode === 'single'"
          @click="toggleListChip"
        >
          词表
        </button>
        <button
          type="button"
          :aria-pressed="mode === 'error'"
          @click="toggleErrorChip"
        >
          易错
        </button>
      </div>
      <button
        type="button"
        class="mobile-icon-btn"
        :class="{ 'is-spinning': refreshing }"
        aria-label="刷新单词队列"
        title="刷新单词队列"
        :disabled="refreshing"
        @click="load(true, true)"
      >
        <RefreshCw aria-hidden="true" />
      </button>
    </header>

    <main class="mobile-words-body">
      <VocabStudyHub v-if="!props.embedded" compact />
      <div v-if="error" class="mobile-alert" role="alert">
        <span>单词加载失败：{{ error }}</span>
        <button type="button" @click="load()">重试</button>
      </div>

      <div v-if="loading && !loaded" class="mobile-loading" role="status">正在加载词卡…</div>

      <template v-else-if="loaded">
        <!-- 词表检索模式 -->
        <template v-if="mode === 'list'">
          <div class="mobile-list-tools">
            <label class="mobile-search">
              <Search aria-hidden="true" />
              <input
                v-model="query"
                type="search"
                inputmode="search"
                placeholder="搜索单词、释义或原句"
                aria-label="搜索词表"
              />
            </label>
          </div>

          <p v-if="notice" class="mobile-notice" role="status">{{ notice }}</p>

          <ul v-if="filteredWords.length" class="mobile-word-list">
            <li v-for="word in filteredWords" :key="word.vocabId">
              <button
                type="button"
                class="mobile-word-row"
                :class="{ 'is-error': word.lapseCount > 0 }"
                :aria-label="`复习单词 ${word.word}`"
                @click="openSingle(word)"
              >
                <span class="mobile-word-row-main">
                  <span class="mobile-word-row-word">{{ word.word }}</span>
                  <span class="mobile-word-row-meaning">{{ word.meaning }}</span>
                </span>
                <span class="mobile-word-row-side">
                  <strong>{{ stageLabel(word.stage) }}</strong>
                  <span>{{ word.lapseCount > 0 ? `已忘 ${word.lapseCount} 次` : shortDue(word) }}</span>
                </span>
              </button>
            </li>
          </ul>

          <div v-else-if="words.length === 0" class="mobile-empty-state" data-testid="words-empty">
            <BookOpenText aria-hidden="true" />
            <h2>词本还是空的</h2>
            <p>在阅读或听力练习里点击英文单词收藏，手机端会同步你的生词本。</p>
            <div class="mobile-empty-actions">
              <RouterLink to="/practice" class="mobile-btn-primary">去阅读收藏</RouterLink>
              <RouterLink to="/listening" class="mobile-btn-secondary">去听力收藏</RouterLink>
              <RouterLink to="/today" class="mobile-btn-secondary">返回今日</RouterLink>
            </div>
          </div>

          <div v-else class="mobile-empty-state">
            <Search aria-hidden="true" />
            <h2>没有匹配的单词</h2>
            <p>换个关键词试试，或清空搜索查看全部 {{ words.length }} 个词。</p>
            <div class="mobile-empty-actions">
              <button type="button" class="mobile-btn-secondary" @click="query = ''">清空搜索</button>
            </div>
          </div>
        </template>

        <!-- 今日队列 / 易错队列 / 单卡模式 -->
        <template v-else>
          <div class="mobile-words-toolbar">
            <button
              v-if="mode === 'single'"
              type="button"
              class="mobile-text-btn"
              @click="returnToList"
            >
              返回词表
            </button>
            <button
              v-else-if="mode === 'error'"
              type="button"
              class="mobile-text-btn"
              @click="startDueSession"
            >
              回到今日队列
            </button>
            <span v-else class="mobile-toolbar-label">易错到期词优先</span>
            <span v-if="current" class="mobile-stage-chip" :data-stage="current.stage">
              阶段 {{ current.stage }}/5 · {{ stageLabel(current.stage) }}
            </span>
          </div>

          <p v-if="notice" class="mobile-notice" role="status">{{ notice }}</p>

          <template v-if="current">
            <article
              class="mobile-flashcard"
              :class="{ 'is-flipped': flipped }"
              data-testid="flashcard"
              :data-word="current.word"
              :data-stage="current.stage"
              :aria-label="`${current.word} 词卡${flipped ? '背面' : '正面'}`"
              @click="flipCard"
            >
              <div v-if="!flipped" class="mobile-card-face mobile-card-front">
                <div class="mobile-card-word-row">
                  <h2 class="mobile-word">{{ current.word }}</h2>
                  <button
                    type="button"
                    class="mobile-lookup-btn"
                    :aria-expanded="lookupOpen"
                    aria-controls="mobile-lookup-panel"
                    @click.stop="openLookup"
                  >
                    <Search aria-hidden="true" />
                    查义
                  </button>
                </div>

                <p class="mobile-phonetic-line">
                  <span v-if="frontPhonetic" class="mobile-phonetic">{{ displayPhonetic(frontPhonetic) }}</span>
                  <span v-if="frontPos" class="mobile-pos">{{ frontPos }}</span>
                  <span v-if="lookupLoading && !frontPhonetic" class="mobile-empty-inline">音标查询中…</span>
                </p>

                <blockquote class="mobile-context">
                  <p>
                    <template v-for="(part, index) in sentenceParts" :key="index">
                      <strong v-if="part.hit">{{ part.text }}</strong>
                      <template v-else>{{ part.text }}</template>
                    </template>
                  </p>
                  <p v-if="sourceLabel" class="mobile-context-source">— {{ sourceLabel }}</p>
                </blockquote>

                <CueAudioPlayer
                  v-if="current.audio"
                  :key="`${current.vocabId}-${current.audio.startMs}-${current.audio.endMs}`"
                  ref="cueAudioRef"
                  :src="current.audio.url"
                  :start-ms="current.audio.startMs"
                  :end-ms="current.audio.endMs"
                  :cue-id="current.sources?.[0]?.contextId"
                  compact
                  label="原句片段"
                  @click.stop
                />

                <button type="button" class="mobile-flip-trigger" @click.stop="flipCard">
                  <RotateCw aria-hidden="true" />
                  点击翻面看释义
                </button>
              </div>

              <div v-else class="mobile-card-face mobile-card-back">
                <div class="mobile-card-word-row">
                  <h2 class="mobile-word">{{ current.word }}</h2>
                  <button
                    type="button"
                    class="mobile-lookup-btn"
                    :aria-expanded="lookupOpen"
                    aria-controls="mobile-lookup-panel"
                    @click.stop="openLookup"
                  >
                    <Search aria-hidden="true" />
                    查义
                  </button>
                </div>

                <p class="mobile-meaning" data-testid="word-meaning">{{ current.meaning }}</p>
                <p class="mobile-card-meta" data-testid="word-meta">
                  已忘 {{ current.lapseCount }} 次 · {{ currentDueLabel }}
                </p>
                <p v-if="sourceLabel" class="mobile-context-source">出处：{{ sourceLabel }}</p>

                <details
                  v-if="sourceList.length > 1"
                  class="mobile-sources"
                  @click.stop
                >
                  <summary>查看全部出处（{{ sourceList.length }}）</summary>
                  <ul>
                    <li v-for="source in sourceList" :key="source.contextId">
                      {{ source.sentence }}
                      <span>{{ source.sourceLabel }}</span>
                    </li>
                  </ul>
                </details>

                <button type="button" class="mobile-flip-trigger" @click.stop="flipCard">
                  <RotateCw aria-hidden="true" />
                  点击返回正面
                </button>
              </div>
            </article>

            <section
              v-if="lookupOpen"
              id="mobile-lookup-panel"
              class="mobile-lookup-panel"
              role="region"
              aria-label="词典查义"
            >
              <div class="mobile-lookup-head">
                <h2>查义 · {{ current.word }}</h2>
                <button type="button" @click="lookupOpen = false">收起</button>
              </div>
              <p v-if="lookupLoading" class="mobile-lookup-line">正在查询本地四级词典…</p>
              <p v-else-if="lookupError" class="mobile-alert" role="alert">
                {{ lookupError }}
                <button type="button" @click="retryLookup">重试</button>
              </p>
              <template v-else-if="lookupResult">
                <p class="mobile-lookup-line">
                  <template v-if="lookupResult.phonetic">{{ displayPhonetic(lookupResult.phonetic) }}</template>
                  <template v-if="lookupResult.pos"> · {{ lookupResult.pos }}</template>
                </p>
                <p class="mobile-lookup-primary">
                  {{ lookupResult.primaryMeaningZh || lookupResult.meaningZh }}
                </p>
                <ul v-if="lookupResult.extraSenses.length" class="mobile-lookup-senses">
                  <li v-for="sense in lookupResult.extraSenses" :key="sense.senseKey">
                    {{ sense.pos }}. {{ sense.meaningZh }}
                  </li>
                </ul>
                <p v-if="!lookupResult.foundInLocalDict" class="mobile-lookup-line">
                  本地词典暂未收录该词，可先参考词卡上的释义。
                </p>
              </template>
            </section>

            <p v-if="rateError" class="mobile-alert" role="alert">
              {{ rateError }}
            </p>

            <div class="mobile-rating-grid" role="group" aria-label="记忆程度评分">
              <button
                type="button"
                class="mobile-rating-btn"
                data-rating="again"
                :disabled="ratingPending"
                aria-label="不认识，稍后重现"
                @click="rate('again')"
              >
                <span class="mobile-rating-label">不认识</span>
                <span class="mobile-rating-hint">稍后重现</span>
              </button>
              <button
                type="button"
                class="mobile-rating-btn"
                data-rating="hard"
                :disabled="ratingPending"
                :aria-label="`模糊，${hardPreview}`"
                @click="rate('hard')"
              >
                <span class="mobile-rating-label">模糊</span>
                <span class="mobile-rating-hint">{{ hardPreview }}</span>
              </button>
              <button
                type="button"
                class="mobile-rating-btn"
                data-rating="known"
                :disabled="ratingPending"
                :aria-label="`认识，${knownPreview}`"
                @click="rate('known')"
              >
                <span class="mobile-rating-label">认识</span>
                <span class="mobile-rating-hint">{{ knownPreview }}</span>
              </button>
            </div>
          </template>

          <div v-else class="mobile-empty-state" data-testid="words-empty">
            <template v-if="mode === 'error'">
              <CheckCircle2 aria-hidden="true" />
              <h2>暂无易错词</h2>
              <p>点过「不认识」的词会出现在这里；当前没有需要集中复习的易错词。</p>
              <div class="mobile-empty-actions">
                <button type="button" class="mobile-btn-primary" @click="startDueSession">回到今日队列</button>
                <button type="button" class="mobile-btn-secondary" @click="openListMode">浏览词表</button>
              </div>
            </template>
            <template v-else-if="words.length === 0">
              <BookOpenText aria-hidden="true" />
              <h2>词本还是空的</h2>
              <p>在阅读或听力练习里点击英文单词收藏，手机端会同步你的生词本。</p>
              <div class="mobile-empty-actions">
                <RouterLink to="/practice" class="mobile-btn-primary">去阅读收藏</RouterLink>
                <RouterLink to="/listening" class="mobile-btn-secondary">去听力收藏</RouterLink>
                <RouterLink to="/today" class="mobile-btn-secondary">返回今日</RouterLink>
              </div>
            </template>
            <template v-else-if="total > 0 && completedIds.length >= total">
              <CheckCircle2 aria-hidden="true" />
              <h2>今日待复习已完成</h2>
              <p>本轮到期单词已全部安排下次复习，保持节奏就好。</p>
              <div class="mobile-empty-actions">
                <button type="button" class="mobile-btn-primary" @click="openListMode">浏览词表</button>
                <button
                  v-if="sortedErrorQueue().length > 0"
                  type="button"
                  class="mobile-btn-secondary"
                  @click="startErrorSession"
                >
                  复习易错词
                </button>
                <RouterLink to="/today" class="mobile-btn-secondary">返回今日</RouterLink>
              </div>
            </template>
            <template v-else>
              <CheckCircle2 aria-hidden="true" />
              <h2>今日暂无到期单词</h2>
              <p>所有词卡都还没到复习时间，也可以主动浏览词表提前复习。</p>
              <div class="mobile-empty-actions">
                <button type="button" class="mobile-btn-primary" @click="openListMode">浏览词表</button>
                <button
                  v-if="sortedErrorQueue().length > 0"
                  type="button"
                  class="mobile-btn-secondary"
                  @click="startErrorSession"
                >
                  复习易错词
                </button>
                <RouterLink to="/today" class="mobile-btn-secondary">返回今日</RouterLink>
              </div>
            </template>
          </div>
        </template>
      </template>
    </main>
  </div>
</template>
