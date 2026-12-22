<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import {
  ArrowLeft,
  Award,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Flame,
  Headphones,
  HelpCircle,
  Keyboard,
  Lightbulb,
  PenLine,
  Play,
  Plus,
  RotateCcw,
  Square,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-vue-next';
import { apiRequest, makeActionId } from '../api/client';
import ThemeToggle from '../components/ThemeToggle.vue';
import { WebAudioSnippetPlayer } from '../stylus/webAudioSnippet';

interface StudyContext {
  paperId: string;
  itemId: string;
  sentence: string;
  surfaceForm: string;
  audioTimeMs: number | null;
}

interface StudySense {
  pos: string;
  meaningZh: string;
}

interface StudyExample {
  en: string;
  zh: string;
  surfaceForm?: string;
  source: 'tatoeba';
}

interface StudyExamAppearance {
  paperId: string;
  paperLabel: string;
  section: 'listening' | 'word_bank' | 'paragraph_match' | 'careful_reading' | 'writing' | 'translation';
  sectionLabel: string;
  materialId?: string;
  itemId?: string;
  printedNo?: number;
  segmentId?: string;
  hasAudio: boolean;
  audioClipUrl?: string;
  clipStartMs?: number;
  clipEndMs?: number;
  audioTimeMs?: number;
  role: 'answer_key' | 'evidence' | 'word_bank_option' | 'stem_option' | 'passage' | 'transcript' | 'prompt';
  roleLabel: string;
  surfaceForm: string;
  sentence: string;
  isUserMistake: boolean;
  isUserTapped: boolean;
}

interface StudyWordFamilyMember {
  lemma: string;
  pos: string;
  meaningZh: string;
  masteryStatus: 'new' | 'learning' | 'reviewing' | 'mastered';
}

interface StudyCard {
  lemma: string;
  bookId: string;
  queueType: 'review' | 'new';
  phoneticUs: string;
  phoneticUk: string;
  pos: string;
  meaningZh: string;
  senses: StudySense[];
  inflections: string[];
  wordFamily: StudyWordFamilyMember[];
  phrases: Array<{ phrase: string; zh: string }>;
  examples: StudyExample[];
  examFreq2025: number;
  examAppearances: StudyExamAppearance[];
  personalNote: string;
  priorityReason: string | null;
  masteryStatus: 'new' | 'learning' | 'reviewing' | 'mastered';
  stage: number;
  easeFactor: number;
  intervalDays: number;
  reviewCount: number;
  lapseCount: number;
  lastRating: string | null;
  nextReviewAt: string | null;
  vocabId: string | null;
  paperContexts: StudyContext[];
  inPaperVocab: boolean;
}

interface SessionCardItem extends StudyCard {
  /** Number of blind passes still required in this session (1 for unfamiliar, 2 for again). */
  passesNeeded: number;
  requeuedLabel?: '不熟重现' | '忘记强化';
}

interface DailyProgress {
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

interface SessionPayload {
  plan: {
    activeBookId: string;
    dailyNewLimit: number;
    dailyReviewLimit: number;
    studyMode: 'mixed' | 'review_first' | 'new_first';
  };
  today: DailyProgress;
  activeBookId: string;
  sessionTitle?: string;
  focusPaperId?: string | null;
  weakSkillHint?: string | null;
  queue: StudyCard[];
  dueTotal: number;
  newRemaining: number;
}

interface RateResult {
  lemma: string;
  effectiveRating: 'again' | 'unfamiliar' | 'hard' | 'known' | 'easy';
  recordedLabel: '认识' | '不熟' | '忘记' | '已斩词';
  masteryStatus: StudyCard['masteryStatus'];
  intervalDays: number;
  reviewCount: number;
  lapseCount: number;
  nextReviewAt: string;
  requeueInSession: boolean;
  requiredPasses: number;
  today: DailyProgress;
}

type CardStage = 'blind' | 'hint' | 'verify_known' | 'detail';

const BOOK_TITLES: Record<string, string> = {
  paper_mistakes_book: '我的真题生词本',
  cet4_core_high_freq: '四级核心高频词',
  cet4_2025_exam_freq: '2025 真题高频考点词',
  cet4_complete_syllabus: '四级大纲完整词库',
  cet4_phrases_collocations: '高频搭配与选词词包',
};

const route = useRoute();
const router = useRouter();
const snippetPlayer = new WebAudioSnippetPlayer();

const queue = ref<SessionCardItem[]>([]);
const initialTotal = ref(0);
const completedCount = ref(0);
const today = ref<DailyProgress | null>(null);
const activeBookId = ref('cet4_core_high_freq');
const sessionTitle = ref('');
const weakSkillHint = ref<string | null>(null);
const loading = ref(true);
const error = ref('');
const busy = ref(false);

const cardStage = ref<CardStage>('blind');
const lastOutcome = ref<{
  label: '不熟' | '忘记';
  scheduleText: string;
  passesLeft: number;
} | null>(null);

// Session recap tracking
const sessionKnown = ref(0);
const sessionUnfamiliar = ref<Array<{ lemma: string; meaningZh: string; tag: '不熟' | '忘记' }>>([]);
const accent = ref<'us' | 'uk'>('us');
const autoSpeak = ref(false);
const spellDraft = ref('');
const spellState = ref<'idle' | 'ok' | 'err'>('idle');
const spellOpen = ref(false);

// Detail card interactive states
const showAllExamHits = ref(false);
const playingClipKey = ref<string | null>(null);
const clipError = ref('');
const noteEditing = ref(false);
const noteDraft = ref('');
const noteSaving = ref(false);
const noteSavedFlash = ref(false);
const familyEnqueued = ref<Record<string, boolean>>({});

const currentCard = computed<SessionCardItem | null>(() => queue.value[0] ?? null);
const bookTitle = computed(() => sessionTitle.value || BOOK_TITLES[activeBookId.value] || '四级词书');

const visibleExamAppearances = computed(() => {
  const list = currentCard.value?.examAppearances ?? [];
  return showAllExamHits.value ? list : list.slice(0, 2);
});

const extraPersonalContexts = computed(() => {
  const card = currentCard.value;
  if (!card) return [];
  const indexedSents = new Set(card.examAppearances.map((a) => a.sentence));
  return card.paperContexts.filter((c) => !indexedSents.has(c.sentence));
});

const primaryHintAppearance = computed<StudyExamAppearance | null>(() => {
  return currentCard.value?.examAppearances?.[0] ?? null;
});

const primaryHintExampleEn = computed<string>(() => {
  return currentCard.value?.examples?.[0]?.en ?? '';
});

const sessionProgressPct = computed(() => {
  const denom = Math.max(1, initialTotal.value);
  return Math.min(100, Math.round((completedCount.value / denom) * 100));
});

const sessionAccuracyPct = computed(() => {
  const total = sessionKnown.value + sessionUnfamiliar.value.length;
  if (total === 0) return 100;
  return Math.round((sessionKnown.value / total) * 100);
});

const aiRecapLink = computed(() => {
  const words = sessionUnfamiliar.value.slice(0, 8).map((w) => w.lemma);
  const text = words.length ? words.join('、') : '今日四级词书核心词';
  return {
    path: '/ai',
    query: {
      prompt: `我刚完成一轮四级背词，其中标记为「不熟/忘记」的词有：${text}。请为我生成一份易混词辨析与真题语境微训练工作区。`,
      autoSend: '1',
    },
  };
});

function formatIntervalLabel(days: number, rating: string): string {
  if (rating === 'again') return '10 分钟后 + 次日重点复习';
  if (days < 1) return '12 小时后安排复习';
  if (days === 1) return '明天安排复习';
  return `${Math.round(days)} 天后安排复习`;
}

function speakWord(word: string) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || !word) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(word);
    utter.lang = accent.value === 'uk' ? 'en-GB' : 'en-US';
    utter.rate = 0.92;
    window.speechSynthesis.speak(utter);
  } catch {
    // ignore unsupported speech synthesis
  }
}

function resetStageForNextCard() {
  snippetPlayer.stop();
  playingClipKey.value = null;
  clipError.value = '';
  cardStage.value = 'blind';
  lastOutcome.value = null;
  spellDraft.value = '';
  spellState.value = 'idle';
  spellOpen.value = false;
  showAllExamHits.value = false;
  noteEditing.value = false;
  noteSavedFlash.value = false;
  noteDraft.value = queue.value[0]?.personalNote ?? '';
  if (autoSpeak.value && queue.value[0]) {
    speakWord(queue.value[0].lemma);
  }
}

async function loadSession(extraNew = 0) {
  loading.value = true;
  error.value = '';
  try {
    const params = new URLSearchParams();
    if (typeof route.query.bookId === 'string' && route.query.bookId) {
      params.set('bookId', route.query.bookId);
    }
    if (typeof route.query.paperId === 'string' && route.query.paperId) {
      params.set('paperId', route.query.paperId);
    }
    if (extraNew > 0) params.set('extraNew', String(extraNew));
    const qs = params.toString() ? `?${params.toString()}` : '';
    const data = await apiRequest<SessionPayload>(`/api/vocab/study/session${qs}`);
    activeBookId.value = data.activeBookId;
    sessionTitle.value = data.sessionTitle ?? '';
    weakSkillHint.value = data.weakSkillHint ?? null;
    today.value = data.today;
    queue.value = data.queue.map((item) => ({
      ...item,
      passesNeeded: 1,
    }));
    initialTotal.value = queue.value.length;
    completedCount.value = 0;
    resetStageForNextCard();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载背词队列失败，请重试。';
  } finally {
    loading.value = false;
  }
}

function recordUnfamiliarUnique(card: StudyCard, tag: '不熟' | '忘记') {
  const existing = sessionUnfamiliar.value.find((item) => item.lemma === card.lemma);
  if (existing) {
    if (tag === '忘记') existing.tag = '忘记';
    return;
  }
  sessionUnfamiliar.value.push({ lemma: card.lemma, meaningZh: card.meaningZh, tag });
}

function reinsertOrComplete(card: SessionCardItem, result: RateResult) {
  const [, ...rest] = queue.value;
  if (result.requeueInSession) {
    const nextPasses = Math.max(1, result.requiredPasses || 1);
    const updated: SessionCardItem = {
      ...card,
      queueType: 'review',
      masteryStatus: result.masteryStatus,
      reviewCount: result.reviewCount,
      lapseCount: result.lapseCount,
      lastRating: result.effectiveRating,
      passesNeeded: nextPasses,
      requeuedLabel: result.effectiveRating === 'again' ? '忘记强化' : '不熟重现',
    };
    const gap = result.effectiveRating === 'again' ? 2 : 4;
    const insertAt = Math.min(gap, rest.length);
    rest.splice(insertAt, 0, updated);
    queue.value = rest;
    return;
  }

  // Clean pass: decrement passesNeeded; if still > 0 (e.g. second pass of a forgotten word), reinsert once more
  if (card.passesNeeded > 1) {
    const updated: SessionCardItem = {
      ...card,
      queueType: 'review',
      masteryStatus: result.masteryStatus,
      reviewCount: result.reviewCount,
      lapseCount: result.lapseCount,
      lastRating: result.effectiveRating,
      passesNeeded: card.passesNeeded - 1,
      requeuedLabel: '不熟重现',
    };
    const insertAt = Math.min(5, rest.length);
    rest.splice(insertAt, 0, updated);
    queue.value = rest;
    return;
  }

  completedCount.value += 1;
  queue.value = rest;
}

/** Step 0: Blind click "认识" -> enters verify_known stage (user confirms against Chinese meaning) */
function onBlindKnown() {
  if (!currentCard.value || busy.value) return;
  cardStage.value = 'verify_known';
}

/** Step 0: Blind click "不认识" -> enters Shanbay Hint stage (context/phrases WITHOUT full Chinese) */
function onBlindUnknown() {
  if (!currentCard.value || busy.value) return;
  cardStage.value = 'hint';
  speakWord(currentCard.value.lemma);
}

/** Step 0/any: "斩词" (already mastered cold) */
async function onMasterEasy() {
  const card = currentCard.value;
  if (!card || busy.value) return;
  busy.value = true;
  try {
    const res = await apiRequest<RateResult>('/api/vocab/study/rate', {
      method: 'POST',
      body: JSON.stringify({
        lemma: card.lemma,
        bookId: card.bookId,
        rating: 'easy',
        hintUsed: false,
        actionId: makeActionId('study-rate'),
      }),
    });
    today.value = res.today;
    sessionKnown.value += 1;
    completedCount.value += 1;
    queue.value = queue.value.slice(1);
    resetStageForNextCard();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存失败，请重试。';
  } finally {
    busy.value = false;
  }
}

/**
 * Step 1 (after Hint): User clicks "想起来了 · 认识" ->
 * MUST record as 不熟 (unfamiliar, hintUsed: true), schedule follow-up review, and show detail card!
 */
async function onHintKnownAsUnfamiliar() {
  const card = currentCard.value;
  if (!card || busy.value) return;
  busy.value = true;
  try {
    const res = await apiRequest<RateResult>('/api/vocab/study/rate', {
      method: 'POST',
      body: JSON.stringify({
        lemma: card.lemma,
        bookId: card.bookId,
        rating: 'unfamiliar',
        hintUsed: true,
        actionId: makeActionId('study-rate'),
      }),
    });
    today.value = res.today;
    recordUnfamiliarUnique(card, '不熟');
    lastOutcome.value = {
      label: '不熟',
      scheduleText: formatIntervalLabel(res.intervalDays, res.effectiveRating),
      passesLeft: res.requiredPasses || 1,
    };
    // Keep card at index 0 while reading detail; attach pending requeue info via card mutation
    queue.value[0] = {
      ...card,
      masteryStatus: res.masteryStatus,
      reviewCount: res.reviewCount,
      lapseCount: res.lapseCount,
      lastRating: res.effectiveRating,
      passesNeeded: res.requiredPasses || 1,
      requeuedLabel: '不熟重现',
    };
    cardStage.value = 'detail';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存失败，请重试。';
  } finally {
    busy.value = false;
  }
}

/** Step 1 (after Hint): User clicks "还是不认识" -> record as 忘记 (again), show detail & reinforcement */
async function onHintStillUnknown() {
  const card = currentCard.value;
  if (!card || busy.value) return;
  busy.value = true;
  try {
    const res = await apiRequest<RateResult>('/api/vocab/study/rate', {
      method: 'POST',
      body: JSON.stringify({
        lemma: card.lemma,
        bookId: card.bookId,
        rating: 'again',
        hintUsed: true,
        actionId: makeActionId('study-rate'),
      }),
    });
    today.value = res.today;
    recordUnfamiliarUnique(card, '忘记');
    lastOutcome.value = {
      label: '忘记',
      scheduleText: formatIntervalLabel(res.intervalDays, res.effectiveRating),
      passesLeft: res.requiredPasses || 2,
    };
    queue.value[0] = {
      ...card,
      masteryStatus: res.masteryStatus,
      reviewCount: res.reviewCount,
      lapseCount: res.lapseCount,
      lastRating: res.effectiveRating,
      passesNeeded: res.requiredPasses || 2,
      requeuedLabel: '忘记强化',
    };
    cardStage.value = 'detail';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存失败，请重试。';
  } finally {
    busy.value = false;
  }
}

/** Step 2 (verify_known): User confirms "记对了 · 下一个" -> clean known pass! */
async function onConfirmKnown() {
  const card = currentCard.value;
  if (!card || busy.value) return;
  busy.value = true;
  try {
    const res = await apiRequest<RateResult>('/api/vocab/study/rate', {
      method: 'POST',
      body: JSON.stringify({
        lemma: card.lemma,
        bookId: card.bookId,
        rating: 'known',
        hintUsed: false,
        actionId: makeActionId('study-rate'),
      }),
    });
    today.value = res.today;
    sessionKnown.value += 1;
    reinsertOrComplete(card, res);
    resetStageForNextCard();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存失败，请重试。';
  } finally {
    busy.value = false;
  }
}

/** Step 2 (verify_known): User realizes "记错了 · 标为不熟" -> downgrade to unfamiliar + schedule review */
async function onMistakeMarkUnfamiliar() {
  const card = currentCard.value;
  if (!card || busy.value) return;
  busy.value = true;
  try {
    const res = await apiRequest<RateResult>('/api/vocab/study/rate', {
      method: 'POST',
      body: JSON.stringify({
        lemma: card.lemma,
        bookId: card.bookId,
        rating: 'unfamiliar',
        hintUsed: false,
        actionId: makeActionId('study-rate'),
      }),
    });
    today.value = res.today;
    recordUnfamiliarUnique(card, '不熟');
    reinsertOrComplete(card, res);
    resetStageForNextCard();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存失败，请重试。';
  } finally {
    busy.value = false;
  }
}

/** Step 2 (detail after unfamiliar/again): Advance to next card while keeping current card requeued ahead */
function onAdvanceAfterDetail() {
  const card = currentCard.value;
  if (!card || !lastOutcome.value) return;
  const [, ...rest] = queue.value;
  const gap = lastOutcome.value.label === '忘记' ? 2 : 4;
  const insertAt = Math.min(gap, rest.length);
  rest.splice(insertAt, 0, card);
  queue.value = rest;
  resetStageForNextCard();
}

function checkQuickSpell() {
  const card = currentCard.value;
  if (!card) return;
  if (spellDraft.value.trim().toLowerCase() === card.lemma.toLowerCase()) {
    spellState.value = 'ok';
  } else {
    spellState.value = 'err';
  }
}

function contextJumpRoute(ctx: StudyContext) {
  if (ctx.audioTimeMs !== null) {
    return { path: '/listening', query: { item: ctx.itemId, ms: String(ctx.audioTimeMs) } };
  }
  return { path: '/practice', query: { item: ctx.itemId } };
}

function examAppearanceJumpRoute(app: StudyExamAppearance) {
  if (app.section === 'listening') {
    const query: Record<string, string> = {};
    if (app.segmentId) query.fixture = `${app.paperId}|${app.segmentId}`;
    if (app.itemId) query.item = app.itemId;
    if (app.audioTimeMs !== undefined) query.ms = String(app.audioTimeMs);
    return { path: '/listening', query };
  }
  if (app.section === 'word_bank') {
    return { path: '/slots', query: { paperId: app.paperId } };
  }
  if (app.section === 'paragraph_match') {
    const query: Record<string, string> = {};
    if (app.materialId) query.fixture = `${app.paperId}|${app.materialId}`;
    if (app.itemId) query.item = app.itemId;
    return { path: '/matching', query };
  }
  if (app.section === 'careful_reading') {
    const query: Record<string, string> = {};
    if (app.materialId) query.fixture = `${app.paperId}|${app.materialId}`;
    if (app.itemId) query.item = app.itemId;
    return { path: '/practice', query };
  }
  return { path: '/writing', query: { paperId: app.paperId } };
}

function splitHighlightedSentence(
  sentence: string,
  surfaceForm: string | undefined,
  lemma: string,
): Array<{ text: string; hit: boolean }> {
  const targets = [surfaceForm, lemma]
    .filter((t): t is string => Boolean(t && t.trim().length >= 2))
    .map((t) => t.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (targets.length === 0) return [{ text: sentence, hit: false }];
  const re = new RegExp(`\\b(?:${targets.join('|')})\\b`, 'gi');
  const out: Array<{ text: string; hit: boolean }> = [];
  let lastIdx = 0;
  for (const match of sentence.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) out.push({ text: sentence.slice(lastIdx, idx), hit: false });
    out.push({ text: match[0], hit: true });
    lastIdx = idx + match[0].length;
  }
  if (lastIdx < sentence.length) out.push({ text: sentence.slice(lastIdx), hit: false });
  return out.length > 0 ? out : [{ text: sentence, hit: false }];
}

function masteryStatusLabel(status: StudyCard['masteryStatus']): string {
  if (status === 'mastered') return '已掌握';
  if (status === 'reviewing') return '巩固中';
  if (status === 'learning') return '不熟学习中';
  return '新词';
}

async function toggleExamAudioClip(app: StudyExamAppearance, key: string) {
  clipError.value = '';
  if (playingClipKey.value === key) {
    snippetPlayer.stop();
    playingClipKey.value = null;
    return;
  }
  if (!app.audioClipUrl || app.clipStartMs === undefined || app.clipEndMs === undefined) {
    return;
  }
  playingClipKey.value = key;
  try {
    await snippetPlayer.playInterval({
      audioUrl: app.audioClipUrl,
      startMs: app.clipStartMs,
      endMs: app.clipEndMs,
      onEnded: () => {
        if (playingClipKey.value === key) playingClipKey.value = null;
      },
    });
  } catch (err) {
    playingClipKey.value = null;
    clipError.value = err instanceof Error ? err.message : '原音切片加载失败，请确认本地音频服务可用。';
  }
}

async function savePersonalNote() {
  const card = currentCard.value;
  if (!card || noteSaving.value) return;
  noteSaving.value = true;
  try {
    const res = await apiRequest<{ lemma: string; personalNote: string }>('/api/vocab/study/note', {
      method: 'PATCH',
      body: JSON.stringify({ lemma: card.lemma, note: noteDraft.value }),
    });
    card.personalNote = res.personalNote;
    noteEditing.value = false;
    noteSavedFlash.value = true;
    window.setTimeout(() => {
      noteSavedFlash.value = false;
    }, 1800);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '笔记保存失败';
  } finally {
    noteSaving.value = false;
  }
}

async function enqueueFamilyMember(member: StudyWordFamilyMember) {
  if (familyEnqueued.value[member.lemma]) return;
  try {
    await apiRequest('/api/vocab/study/enqueue', {
      method: 'POST',
      body: JSON.stringify({ lemma: member.lemma }),
    });
    familyEnqueued.value = { ...familyEnqueued.value, [member.lemma]: true };
    member.masteryStatus = 'learning';
  } catch {
    // ignore transient failure
  }
}

function exitStudy() {
  snippetPlayer.stop();
  const back = typeof route.query.from === 'string' && route.query.from.startsWith('/') ? route.query.from : '/review';
  void router.push(back);
}

function handleKeydown(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
    return;
  }
  if (!currentCard.value || busy.value) return;

  if (e.key === 'r' || e.key === 'R') {
    e.preventDefault();
    speakWord(currentCard.value.lemma);
    return;
  }
  if (cardStage.value === 'blind') {
    if (e.key === '1' || e.key === ' ') {
      e.preventDefault();
      onBlindKnown();
    } else if (e.key === '2') {
      e.preventDefault();
      onBlindUnknown();
    }
    return;
  }
  if (cardStage.value === 'hint') {
    if (e.key === '1' || e.key === ' ') {
      e.preventDefault();
      void onHintKnownAsUnfamiliar();
    } else if (e.key === '2') {
      e.preventDefault();
      void onHintStillUnknown();
    }
    return;
  }
  if (cardStage.value === 'verify_known') {
    if (e.key === '1' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      void onConfirmKnown();
    } else if (e.key === '2') {
      e.preventDefault();
      void onMistakeMarkUnfamiliar();
    }
    return;
  }
  if (cardStage.value === 'detail') {
    if (e.key === 'Enter' || e.key === ' ' || e.key === '1') {
      e.preventDefault();
      onAdvanceAfterDetail();
    }
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
  void loadSession();
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown);
  snippetPlayer.dispose();
});
</script>

<template>
  <div class="study-screen" data-page="vocab-study-session">
    <!-- Minimalist Top Progress Chrome -->
    <header class="study-topbar">
      <button type="button" class="study-back-btn" data-study-exit @click="exitStudy">
        <ArrowLeft class="study-icon" aria-hidden="true" />
        <span>退出背词</span>
      </button>

      <div class="study-progress-wrap">
        <div class="study-progress-meta">
          <span class="study-book-name">{{ bookTitle }}</span>
          <span v-if="today" class="study-counters">
            新学 {{ today.newDone }}/{{ today.newTarget }} · 复习 {{ today.reviewDone }}/{{ today.reviewTarget }} · 剩余 {{ queue.length }}
          </span>
        </div>
        <div class="study-progress-bar" role="progressbar" :aria-valuenow="sessionProgressPct" aria-valuemin="0" aria-valuemax="100">
          <div class="study-progress-fill" :style="{ width: `${sessionProgressPct}%` }"></div>
        </div>
      </div>

      <div class="study-top-tools">
        <ThemeToggle compact surface="paper" />
        <button
          type="button"
          class="study-chip-btn"
          :class="{ 'is-active': autoSpeak }"
          title="切换自动朗读"
          @click="autoSpeak = !autoSpeak"
        >
          <Volume2 v-if="autoSpeak" class="study-icon-sm" aria-hidden="true" />
          <VolumeX v-else class="study-icon-sm" aria-hidden="true" />
          <span>{{ autoSpeak ? '自动读' : '静音' }}</span>
        </button>
        <button
          v-if="currentCard && (cardStage === 'blind' || cardStage === 'verify_known')"
          type="button"
          class="study-chip-btn"
          title="太简单，直接斩词标记已掌握"
          data-study-easy
          :disabled="busy"
          @click="onMasterEasy"
        >
          <Zap class="study-icon-sm" aria-hidden="true" />
          <span>斩词</span>
        </button>
      </div>
    </header>

    <main class="study-stage">
      <div v-if="error" class="study-alert" role="alert">
        <span>{{ error }}</span>
        <button type="button" class="btn-muted" @click="loadSession()">重试</button>
      </div>

      <div v-if="loading" class="study-loading" role="status">
        正在编排你的专属四级记忆队列…
      </div>

      <!-- Active Single-Word Immersion View -->
      <article
        v-else-if="currentCard"
        class="study-card-canvas"
        :data-study-stage="cardStage"
        :data-study-lemma="currentCard.lemma"
      >
        <div class="study-status-row">
          <span class="study-pill" :class="currentCard.queueType === 'new' ? 'is-new' : 'is-review'">
            {{ currentCard.queueType === 'new' ? '今日新词' : '到期复习' }}
          </span>
          <span v-if="currentCard.requeuedLabel" class="study-pill is-requeue" data-study-requeued-badge>
            {{ currentCard.requeuedLabel }} · 还需盲测 {{ currentCard.passesNeeded }} 次
          </span>
          <span v-if="currentCard.examFreq2025 > 0" class="study-pill is-exam-freq" data-study-exam-freq>
            2025 真题考过 {{ currentCard.examFreq2025 }} 次
          </span>
          <span v-if="currentCard.priorityReason" class="study-pill is-paper">
            {{ currentCard.priorityReason }}
          </span>
          <span v-if="currentCard.lapseCount > 0" class="study-pill is-warn">
            易错 ×{{ currentCard.lapseCount }}
          </span>
        </div>
        <p v-if="weakSkillHint && cardStage === 'blind'" class="study-weak-hint">{{ weakSkillHint }}</p>

        <!-- Centered Big Word Hero -->
        <section class="study-hero">
          <h1 class="study-word paper-serif" data-study-word>{{ currentCard.lemma }}</h1>
          <div class="study-phonetics">
            <button
              type="button"
              class="study-phonetic-btn"
              :class="{ 'is-active': accent === 'us' }"
              @click="accent = 'us'; speakWord(currentCard.lemma)"
            >
              <Volume2 class="study-icon-sm" aria-hidden="true" />
              美 {{ currentCard.phoneticUs || '/…/' }}
            </button>
            <button
              v-if="currentCard.phoneticUk && currentCard.phoneticUk !== currentCard.phoneticUs"
              type="button"
              class="study-phonetic-btn"
              :class="{ 'is-active': accent === 'uk' }"
              @click="accent = 'uk'; speakWord(currentCard.lemma)"
            >
              <Volume2 class="study-icon-sm" aria-hidden="true" />
              英 {{ currentCard.phoneticUk }}
            </button>
          </div>
          <p v-if="cardStage === 'blind'" class="study-blind-tip">
            先回忆词义与常见搭配，再选择「认识」或「不认识」
          </p>
        </section>

        <!-- Stage 1: Shanbay Hint Panel (English Context / Real Exam Audio ONLY, NO Chinese answer yet!) -->
        <section v-if="cardStage === 'hint'" class="study-panel study-hint-panel" data-study-hint-panel>
          <div class="study-panel-head">
            <Lightbulb class="study-icon-sm" aria-hidden="true" />
            <strong>语境提示（仅展示英文真题/例句，试着结合语境回想词义）</strong>
            <span class="study-pos-tag">{{ currentCard.pos }}</span>
          </div>

          <div v-if="primaryHintAppearance" class="study-context-box" data-study-hint-exam>
            <div class="study-ctx-head-row">
              <span class="study-sublabel">
                {{ primaryHintAppearance.paperLabel }} · {{ primaryHintAppearance.sectionLabel }} · {{ primaryHintAppearance.roleLabel }}
              </span>
              <button
                v-if="primaryHintAppearance.hasAudio && primaryHintAppearance.audioClipUrl"
                type="button"
                class="study-audio-pill"
                :class="{ 'is-playing': playingClipKey === 'hint' }"
                @click="toggleExamAudioClip(primaryHintAppearance, 'hint')"
              >
                <Square v-if="playingClipKey === 'hint'" class="study-icon-xs" aria-hidden="true" />
                <Play v-else class="study-icon-xs" aria-hidden="true" />
                <span>{{ playingClipKey === 'hint' ? '停止原音' : '听真题原音提示' }}</span>
              </button>
            </div>
            <p class="study-sentence paper-serif">
              <template
                v-for="(seg, sIdx) in splitHighlightedSentence(primaryHintAppearance.sentence, primaryHintAppearance.surfaceForm, currentCard.lemma)"
                :key="sIdx"
              >
                <mark v-if="seg.hit" class="study-word-mark">{{ seg.text }}</mark>
                <template v-else>{{ seg.text }}</template>
              </template>
            </p>
          </div>

          <div v-else-if="primaryHintExampleEn" class="study-context-box">
            <div class="study-sublabel">英文例句线索：</div>
            <p class="study-sentence paper-serif">
              <template
                v-for="(seg, sIdx) in splitHighlightedSentence(primaryHintExampleEn, currentCard.examples[0]?.surfaceForm, currentCard.lemma)"
                :key="sIdx"
              >
                <mark v-if="seg.hit" class="study-word-mark">{{ seg.text }}</mark>
                <template v-else>{{ seg.text }}</template>
              </template>
            </p>
          </div>

          <div v-if="currentCard.phrases.length > 0" class="study-phrase-hints">
            <div class="study-sublabel">四级高频搭配线索：</div>
            <div class="study-phrase-tags">
              <span v-for="p in currentCard.phrases" :key="p.phrase" class="study-phrase-chip paper-serif">
                {{ p.phrase }}
              </span>
            </div>
          </div>

          <p class="study-hint-warning">
            提示后若想起来点击「认识」，系统将自动<strong>记为不熟</strong>并在本轮稍后与次日安排重点复习。
          </p>
        </section>

        <!-- Stage 2: Rich CET-4 Exam Word Study Card (verify_known & detail) -->
        <section
          v-if="cardStage === 'verify_known' || cardStage === 'detail'"
          class="study-panel study-detail-panel"
          data-study-detail-panel
        >
          <div
            v-if="cardStage === 'detail' && lastOutcome"
            class="study-outcome-banner"
            :class="lastOutcome.label === '忘记' ? 'is-again' : 'is-unfamiliar'"
            data-study-outcome-banner
          >
            <strong>已记为「{{ lastOutcome.label }}」</strong>
            <span>{{ lastOutcome.scheduleText }} · 稍后会再次复习（还需巩固 {{ lastOutcome.passesLeft }} 次）</span>
          </div>

          <!-- 1) Multi-POS Senses + Inflections -->
          <div class="study-senses-block" data-study-meaning>
            <ul class="study-senses-list">
              <li v-for="(s, idx) in currentCard.senses" :key="idx" class="study-sense-row">
                <span class="study-pos-tag">{{ s.pos }}</span>
                <span class="study-sense-meaning">{{ s.meaningZh }}</span>
              </li>
            </ul>
            <p v-if="currentCard.inflections.length > 0" class="study-inflections">
              <span>词形变化：</span>
              <code v-for="form in currentCard.inflections" :key="form" class="study-inflection-chip">{{ form }}</code>
            </p>
          </div>

          <!-- 2) 2025 CET-4 Real Exam Appearances (Deep System Integration!) -->
          <div v-if="currentCard.examAppearances.length > 0" class="study-section-block study-exam-section" data-study-exam-appearances>
            <div class="study-section-head">
              <div class="study-section-title">
                <BookOpen class="study-icon-sm" aria-hidden="true" />
                <strong>2025 四级真题实景</strong>
                <span class="study-count-pill">真题共出现 {{ currentCard.examFreq2025 }} 次</span>
              </div>
              <button
                v-if="currentCard.examAppearances.length > 2"
                type="button"
                class="study-text-toggle"
                @click="showAllExamHits = !showAllExamHits"
              >
                <span>{{ showAllExamHits ? '收起' : `展开全部 ${currentCard.examAppearances.length} 条` }}</span>
                <ChevronUp v-if="showAllExamHits" class="study-icon-xs" aria-hidden="true" />
                <ChevronDown v-else class="study-icon-xs" aria-hidden="true" />
              </button>
            </div>

            <p v-if="clipError" class="study-clip-err" role="alert">{{ clipError }}</p>

            <div class="study-exam-list">
              <div
                v-for="(app, idx) in visibleExamAppearances"
                :key="`${app.paperId}-${app.section}-${idx}`"
                class="study-exam-item"
                :class="{ 'is-mistake-hit': app.isUserMistake }"
              >
                <div class="study-exam-badges">
                  <span class="study-meta-chip">{{ app.paperLabel }}</span>
                  <span class="study-meta-chip">{{ app.sectionLabel }}</span>
                  <span
                    class="study-meta-chip"
                    :class="{ 'is-key': app.role === 'answer_key' || app.role === 'evidence' }"
                  >
                    {{ app.roleLabel }}
                  </span>
                  <span v-if="app.isUserMistake" class="study-meta-chip is-mistake">曾做错</span>
                  <span v-if="app.isUserTapped" class="study-meta-chip is-tapped">曾点查</span>
                </div>

                <p class="study-sentence paper-serif">
                  <template
                    v-for="(seg, sIdx) in splitHighlightedSentence(app.sentence, app.surfaceForm, currentCard.lemma)"
                    :key="sIdx"
                  >
                    <mark v-if="seg.hit" class="study-word-mark">{{ seg.text }}</mark>
                    <template v-else>{{ seg.text }}</template>
                  </template>
                </p>

                <div class="study-exam-actions">
                  <button
                    v-if="app.hasAudio && app.audioClipUrl"
                    type="button"
                    class="study-audio-pill"
                    :class="{ 'is-playing': playingClipKey === `exam-${idx}` }"
                    @click="toggleExamAudioClip(app, `exam-${idx}`)"
                  >
                    <Square v-if="playingClipKey === `exam-${idx}`" class="study-icon-xs" aria-hidden="true" />
                    <Play v-else class="study-icon-xs" aria-hidden="true" />
                    <span>{{ playingClipKey === `exam-${idx}` ? '停止原音' : '听真题原音' }}</span>
                  </button>
                  <RouterLink
                    v-if="app.section === 'listening' && app.segmentId"
                    :to="{ path: '/intensive', query: { segment: app.segmentId } }"
                    class="study-inline-link"
                  >
                    <Headphones class="study-icon-xs" aria-hidden="true" />
                    <span>精听这一段</span>
                  </RouterLink>
                  <RouterLink :to="examAppearanceJumpRoute(app)" class="study-inline-link">
                    <span>定位原题</span>
                    <ExternalLink class="study-icon-xs" aria-hidden="true" />
                  </RouterLink>
                </div>
              </div>
            </div>
          </div>

          <!-- Extra personal tapped contexts if not covered above -->
          <div v-if="extraPersonalContexts.length > 0" class="study-context-box">
            <div class="study-sublabel">你在刷题中收藏的原句</div>
            <div v-for="(ctx, idx) in extraPersonalContexts" :key="idx" class="study-ctx-row">
              <p class="study-sentence paper-serif">
                <template
                  v-for="(seg, sIdx) in splitHighlightedSentence(ctx.sentence, ctx.surfaceForm, currentCard.lemma)"
                  :key="sIdx"
                >
                  <mark v-if="seg.hit" class="study-word-mark">{{ seg.text }}</mark>
                  <template v-else>{{ seg.text }}</template>
                </template>
              </p>
              <div class="study-ctx-foot">
                <span>{{ ctx.paperId }} · {{ ctx.itemId }}</span>
                <RouterLink :to="contextJumpRoute(ctx)" class="study-inline-link">
                  {{ ctx.audioTimeMs !== null ? '去听原音句 →' : '跳回原题 →' }}
                </RouterLink>
              </div>
            </div>
          </div>

          <!-- 3) Bilingual Example Sentences (Tatoeba CC-BY) -->
          <div v-if="currentCard.examples.length > 0" class="study-section-block" data-study-examples>
            <div class="study-section-head">
              <div class="study-section-title">
                <strong>双语例句</strong>
                <span class="study-subhint">点击小喇叭可跟读整句</span>
              </div>
            </div>
            <ul class="study-example-list">
              <li v-for="(ex, idx) in currentCard.examples" :key="idx" class="study-example-item">
                <div class="study-example-en-row">
                  <p class="study-sentence paper-serif">
                    <template
                      v-for="(seg, sIdx) in splitHighlightedSentence(ex.en, ex.surfaceForm, currentCard.lemma)"
                      :key="sIdx"
                    >
                      <mark v-if="seg.hit" class="study-word-mark">{{ seg.text }}</mark>
                      <template v-else>{{ seg.text }}</template>
                    </template>
                  </p>
                  <button
                    type="button"
                    class="study-icon-btn"
                    title="朗读例句"
                    @click="speakWord(ex.en)"
                  >
                    <Volume2 class="study-icon-xs" aria-hidden="true" />
                  </button>
                </div>
                <p class="study-example-zh">{{ ex.zh }}</p>
              </li>
            </ul>
          </div>

          <!-- 4) Collocations + Word Family -->
          <div
            v-if="currentCard.phrases.length > 0 || currentCard.wordFamily.length > 0"
            class="study-lexicon-grid"
          >
            <div v-if="currentCard.phrases.length > 0" class="study-lexicon-card">
              <div class="study-sublabel">四级高频搭配</div>
              <ul class="study-phrase-list">
                <li v-for="p in currentCard.phrases" :key="p.phrase">
                  <strong class="paper-serif">{{ p.phrase }}</strong>
                  <span>{{ p.zh }}</span>
                </li>
              </ul>
            </div>

            <div v-if="currentCard.wordFamily.length > 0" class="study-lexicon-card" data-study-word-family>
              <div class="study-sublabel">同根词族与派生</div>
              <ul class="study-family-list">
                <li v-for="fam in currentCard.wordFamily" :key="fam.lemma" class="study-family-row">
                  <div class="study-family-main">
                    <span class="study-family-dot" :class="`is-${fam.masteryStatus}`" :title="masteryStatusLabel(fam.masteryStatus)"></span>
                    <strong class="paper-serif">{{ fam.lemma }}</strong>
                    <span class="study-family-pos">{{ fam.pos }}</span>
                    <span class="study-family-zh">{{ fam.meaningZh }}</span>
                  </div>
                  <button
                    v-if="fam.masteryStatus === 'new' && !familyEnqueued[fam.lemma]"
                    type="button"
                    class="study-family-add"
                    title="加入今日不熟词队列"
                    @click="enqueueFamilyMember(fam)"
                  >
                    <Plus class="study-icon-xs" aria-hidden="true" />
                    <span>加入复习</span>
                  </button>
                  <span v-else class="study-family-tag">{{ masteryStatusLabel(fam.masteryStatus) }}</span>
                </li>
              </ul>
            </div>
          </div>

          <!-- 5) Personal Mnemonic Note + Memory Footprint -->
          <div class="study-note-box" data-study-note-box>
            <div class="study-note-top">
              <div class="study-note-head">
                <PenLine class="study-icon-xs" aria-hidden="true" />
                <span>我的助记笔记</span>
                <span v-if="noteSavedFlash" class="study-note-saved">已同步至生词本</span>
              </div>
              <span class="study-memory-meta">
                {{ masteryStatusLabel(currentCard.masteryStatus) }} · 已复习 {{ currentCard.reviewCount }} 次<template v-if="currentCard.lapseCount > 0"> · 遗忘 {{ currentCard.lapseCount }} 次</template>
              </span>
            </div>

            <div v-if="!noteEditing" class="study-note-preview" @click="noteEditing = true; noteDraft = currentCard.personalNote">
              <span v-if="currentCard.personalNote">{{ currentCard.personalNote }}</span>
              <span v-else class="is-placeholder">点击记录一条自己的联想记法或易混提醒（同步到刷题查词弹窗）…</span>
            </div>
            <form v-else class="study-note-form" @submit.prevent="savePersonalNote">
              <input
                v-model="noteDraft"
                type="text"
                maxlength="300"
                class="study-spell-input"
                placeholder="例如：注意和 adapt / adopt 区分，或记下真题里的考法…"
              />
              <button type="submit" class="btn-primary" :disabled="noteSaving">保存</button>
              <button type="button" class="btn-muted" @click="noteEditing = false">取消</button>
            </form>
          </div>

          <!-- Optional Quick Spelling Reinforce -->
          <form v-if="spellOpen" class="study-spell-bar" @submit.prevent="checkQuickSpell">
            <input
              v-model="spellDraft"
              type="text"
              class="study-spell-input"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              placeholder="默写拼出该词，回车核对…"
            />
            <button type="submit" class="btn-primary">核对</button>
            <span v-if="spellState === 'ok'" class="study-spell-ok">拼写正确 ✓</span>
            <span v-else-if="spellState === 'err'" class="study-spell-err">再核对一下字母顺序</span>
          </form>

          <!-- 6) Subtle, Restrained Bottom Utility Links (AI link intentionally understated at bottom) -->
          <div class="study-subtle-links">
            <button
              type="button"
              class="study-subtle-link"
              @click="spellOpen = !spellOpen; spellState = 'idle'"
            >
              <Keyboard class="study-icon-xs" aria-hidden="true" />
              <span>{{ spellOpen ? '收起拼写练习' : '拼写练一遍' }}</span>
            </button>
            <span class="study-subtle-sep" aria-hidden="true">·</span>
            <RouterLink
              :to="{
                path: '/ai',
                query: {
                  prompt: `我在背诵四级词「${currentCard.lemma}」（${currentCard.meaningZh}），请给我讲它的四级高频考点、易混词辨析与一道真题风微训练题。`,
                  autoSend: '1',
                },
              }"
              class="study-subtle-link"
              data-study-ai-link
            >
              <span>仍有疑问？请教 AI 辨析 ↗</span>
            </RouterLink>
          </div>
        </section>
      </article>

      <!-- End of Session Check-in Settlement Screen -->
      <section v-else class="study-done-card" data-study-session-complete>
        <div class="study-done-medal">
          <Award class="study-medal-icon" aria-hidden="true" />
        </div>
        <h1>本轮四级记忆已完成！</h1>
        <p class="study-done-sub">
          复习进度已同步
        </p>

        <div class="study-done-stats">
          <div class="study-stat-box">
            <strong>{{ today?.newDone ?? 0 }}</strong>
            <span>今日新学</span>
          </div>
          <div class="study-stat-box">
            <strong>{{ today?.reviewDone ?? 0 }}</strong>
            <span>今日复习</span>
          </div>
          <div class="study-stat-box">
            <strong>{{ sessionAccuracyPct }}%</strong>
            <span>本轮直记率</span>
          </div>
          <div class="study-stat-box is-streak">
            <strong><Flame class="study-icon-sm" aria-hidden="true" /> {{ today?.streakDays ?? 1 }} 天</strong>
            <span>连续打卡</span>
          </div>
        </div>

        <div v-if="sessionUnfamiliar.length > 0" class="study-recap-box">
          <div class="study-recap-head">
            <span>本轮不熟与忘记词（已安排后续复习计划）</span>
            <RouterLink :to="aiRecapLink" class="study-inline-link">
              让 AI 生成易混词辨析工作区 →
            </RouterLink>
          </div>
          <ul class="study-recap-list">
            <li v-for="w in sessionUnfamiliar" :key="w.lemma">
              <div>
                <strong class="paper-serif">{{ w.lemma }}</strong>
                <span class="study-recap-zh">{{ w.meaningZh }}</span>
              </div>
              <span class="study-pill" :class="w.tag === '忘记' ? 'is-warn' : 'is-requeue'">{{ w.tag }}</span>
            </li>
          </ul>
        </div>

        <div class="study-done-actions">
          <button type="button" class="btn-primary" data-study-extra-batch @click="loadSession(10)">
            <RotateCcw class="study-icon-sm" aria-hidden="true" />
            再来一组加练 (+10 词)
          </button>
          <button type="button" class="btn-muted" @click="exitStudy">
            返回词书首页
          </button>
        </div>
      </section>
    </main>

    <!-- Fixed Bottom Classic Shanbay Decision Bar -->
    <footer v-if="!loading && currentCard" class="study-footer">
      <div class="study-footer-inner">
        <!-- Stage 0: Blind Recall -> 认识 / 不认识 -->
        <template v-if="cardStage === 'blind'">
          <button
            type="button"
            class="study-action-btn is-known"
            data-study-blind-known
            :disabled="busy"
            @click="onBlindKnown"
          >
            <Check class="study-icon" aria-hidden="true" />
            <div class="study-btn-copy">
              <strong>认识</strong>
              <span>核对释义（快捷键 1 / 空格）</span>
            </div>
          </button>
          <button
            type="button"
            class="study-action-btn is-unknown"
            data-study-blind-unknown
            :disabled="busy"
            @click="onBlindUnknown"
          >
            <HelpCircle class="study-icon" aria-hidden="true" />
            <div class="study-btn-copy">
              <strong>不认识</strong>
              <span>先看语境与搭配提示（快捷键 2）</span>
            </div>
          </button>
        </template>

        <!-- Stage 1: After Hint -> 想起来了·认识（记为不熟） / 还是不认识 -->
        <template v-else-if="cardStage === 'hint'">
          <button
            type="button"
            class="study-action-btn is-unfamiliar"
            data-study-hint-known
            :disabled="busy"
            @click="onHintKnownAsUnfamiliar"
          >
            <Lightbulb class="study-icon" aria-hidden="true" />
            <div class="study-btn-copy">
              <strong>认识（记为不熟）</strong>
              <span>稍后重现 + 安排次日复习（快捷键 1）</span>
            </div>
          </button>
          <button
            type="button"
            class="study-action-btn is-again"
            data-study-hint-unknown
            :disabled="busy"
            @click="onHintStillUnknown"
          >
            <HelpCircle class="study-icon" aria-hidden="true" />
            <div class="study-btn-copy">
              <strong>还是不认识</strong>
              <span>查看完整释义并强化复习（快捷键 2）</span>
            </div>
          </button>
        </template>

        <!-- Stage 2A: Verify Blind Known -> 记对了·下一个 / 记错了·标为不熟 -->
        <template v-else-if="cardStage === 'verify_known'">
          <button
            type="button"
            class="study-action-btn is-known"
            data-study-confirm-known
            :disabled="busy"
            @click="onConfirmKnown"
          >
            <CheckCircle2 class="study-icon" aria-hidden="true" />
            <div class="study-btn-copy">
              <strong>记对了 · 下一个</strong>
              <span>正常推进记忆曲线（快捷键 1 / 回车）</span>
            </div>
          </button>
          <button
            type="button"
            class="study-action-btn is-unfamiliar"
            data-study-mark-unfamiliar
            :disabled="busy"
            @click="onMistakeMarkUnfamiliar"
          >
            <RotateCcw class="study-icon" aria-hidden="true" />
            <div class="study-btn-copy">
              <strong>记错了 · 标为不熟</strong>
              <span>本轮稍后重现并安排复习（快捷键 2）</span>
            </div>
          </button>
        </template>

        <!-- Stage 2B: Detail after Unfamiliar/Again -> 记住了·下一个 -->
        <template v-else>
          <button
            type="button"
            class="study-action-btn is-next"
            data-study-next
            @click="onAdvanceAfterDetail"
          >
            <Check class="study-icon" aria-hidden="true" />
            <div class="study-btn-copy">
              <strong>记住了 · 下一个</strong>
              <span>稍后将再次盲测检验（回车 / 空格）</span>
            </div>
          </button>
        </template>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.study-screen {
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--paper-bg);
  color: var(--paper-ink);
}

.study-topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: max(0.65rem, env(safe-area-inset-top)) clamp(0.85rem, 3vw, 2rem) 0.65rem;
  background: color-mix(in srgb, var(--paper-surface) 92%, transparent);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--paper-rule-soft);
}

.study-back-btn,
.study-chip-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  min-height: 36px;
  padding: 0 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 8px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.study-chip-btn.is-active {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.study-progress-wrap {
  flex: 1 1 auto;
  max-width: 34rem;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.study-progress-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.74rem;
}

.study-book-name {
  font-weight: 700;
  color: var(--paper-ink);
}

.study-counters {
  color: var(--paper-muted);
}

.study-progress-bar {
  height: 6px;
  border-radius: 999px;
  background: var(--paper-subtle);
  overflow: hidden;
}

.study-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--ai), var(--correct));
  transition: width 0.3s ease;
}

.study-top-tools {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.study-stage {
  flex: 1 1 auto;
  width: 100%;
  max-width: 44rem;
  margin-inline: auto;
  padding: clamp(1rem, 3vw, 2.2rem) 1rem calc(7.5rem + env(safe-area-inset-bottom));
  display: flex;
  flex-direction: column;
  justify-content: center;
}

.study-card-canvas {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}

.study-status-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.4rem;
}

.study-pill {
  padding: 0.18rem 0.55rem;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
  background: var(--paper-subtle);
  color: var(--paper-muted);
}

.study-pill.is-new {
  background: var(--ai-soft);
  color: var(--ai);
}

.study-pill.is-review {
  background: var(--correct-bg);
  color: var(--correct);
}

.study-pill.is-requeue {
  background: var(--warn-bg);
  border: 1px solid var(--warn-bd);
  color: var(--warn);
}

.study-pill.is-paper {
  background: var(--evidence-bg);
  color: var(--evidence-ink);
}

.study-pill.is-warn {
  background: var(--wrong-bg);
  color: var(--wrong);
}

.study-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 0.6rem;
  padding: 1rem 0 0.5rem;
}

.study-word {
  margin: 0;
  font-size: clamp(2.4rem, 6vw, 3.6rem);
  font-weight: 700;
  letter-spacing: 0.01em;
  line-height: 1.15;
  color: var(--paper-ink);
}

.study-phonetics {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
}

.study-phonetic-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.28rem 0.7rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 0.84rem;
  cursor: pointer;
}

.study-phonetic-btn.is-active {
  border-color: var(--ai-bd);
  color: var(--ai);
}

.study-blind-tip {
  margin: 0.8rem 0 0;
  font-size: 0.82rem;
  color: var(--paper-muted);
}

.study-panel {
  padding: 1.1rem 1.2rem;
  border: 1px solid var(--paper-rule);
  border-radius: 14px;
  background: var(--paper-surface);
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  box-shadow: 0 12px 30px -24px rgba(24, 20, 12, 0.25);
}

.study-panel-head {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.84rem;
  color: var(--warn);
}

.study-pos-tag {
  display: inline-block;
  padding: 0.12rem 0.45rem;
  border-radius: 5px;
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  font-size: 0.76rem;
  font-weight: 700;
}

.study-sublabel {
  font-size: 0.74rem;
  font-weight: 700;
  color: var(--paper-muted);
  margin-bottom: 0.3rem;
}

.study-context-box {
  padding: 0.65rem 0.8rem;
  border-left: 3px solid var(--evidence-bd);
  border-radius: 6px;
  background: color-mix(in srgb, var(--evidence-bg) 42%, transparent);
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.study-sentence {
  margin: 0;
  font-size: 0.96rem;
  line-height: 1.65;
  color: var(--paper-ink);
}

.study-context-meta,
.study-ctx-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.74rem;
  color: var(--paper-muted);
}

.study-phrase-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.study-phrase-chip {
  padding: 0.28rem 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 8px;
  background: var(--paper-bg);
  font-size: 0.88rem;
  color: var(--paper-ink);
}

.study-hint-warning {
  margin: 0;
  padding: 0.45rem 0.65rem;
  border-radius: 8px;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.76rem;
}

.study-outcome-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  padding: 0.55rem 0.75rem;
  border-radius: 9px;
  font-size: 0.8rem;
}

.study-outcome-banner.is-unfamiliar {
  background: var(--warn-bg);
  border: 1px solid var(--warn-bd);
  color: var(--warn);
}

.study-outcome-banner.is-again {
  background: var(--wrong-bg);
  border: 1px solid var(--wrong-bd);
  color: var(--wrong);
}

.study-meaning-block {
  display: flex;
  align-items: baseline;
  gap: 0.55rem;
}

.study-meaning-text {
  margin: 0;
  font-size: 1.15rem;
  font-weight: 700;
  line-height: 1.5;
  color: var(--paper-ink);
}

.study-phrase-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.study-phrase-list li {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.86rem;
  padding-bottom: 0.25rem;
  border-bottom: 1px dashed var(--paper-rule-soft);
}

.study-phrase-list li span {
  color: var(--paper-ink-soft);
}

.study-detail-extras {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding-top: 0.25rem;
}

.study-icon-xs {
  width: 0.85rem;
  height: 0.85rem;
  flex-shrink: 0;
}

.study-pill.is-exam-freq {
  background: color-mix(in srgb, var(--evidence-bg) 82%, var(--paper-bg));
  color: var(--evidence-ink, #7a5a10);
  border: 1px solid color-mix(in srgb, var(--evidence-bd, #c49b2a) 55%, transparent);
}

.study-weak-hint {
  margin: -0.25rem 0 0;
  text-align: center;
  font-size: 0.74rem;
  color: var(--paper-muted);
}

.study-senses-block {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding-bottom: 0.75rem;
  border-bottom: 1px solid var(--paper-rule-soft);
}

.study-senses-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
}

.study-sense-row {
  display: flex;
  align-items: baseline;
  gap: 0.55rem;
  line-height: 1.5;
}

.study-sense-meaning {
  font-size: 1.06rem;
  font-weight: 600;
  color: var(--paper-ink);
}

.study-inflections {
  margin: 0.15rem 0 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.75rem;
  color: var(--paper-muted);
}

.study-inflection-chip {
  padding: 0.08rem 0.42rem;
  border-radius: 5px;
  background: var(--paper-bg);
  border: 1px solid var(--paper-rule-soft);
  color: var(--paper-ink-soft);
  font-size: 0.75rem;
}

.study-section-block {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.study-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.study-section-title {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.86rem;
  color: var(--paper-ink);
}

.study-count-pill {
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  background: var(--paper-bg);
  border: 1px solid var(--paper-rule);
  font-size: 0.72rem;
  font-weight: 600;
  color: var(--paper-muted);
}

.study-subhint {
  font-size: 0.72rem;
  color: var(--paper-muted);
}

.study-text-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  border: none;
  background: transparent;
  color: var(--paper-muted);
  font-size: 0.74rem;
  cursor: pointer;
}

.study-text-toggle:hover {
  color: var(--paper-ink);
}

.study-exam-list {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.study-exam-item {
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
  padding: 0.72rem 0.82rem;
  border-radius: 10px;
  background: var(--paper-bg);
  border: 1px solid var(--paper-rule-soft);
}

.study-exam-item.is-mistake-hit {
  border-color: color-mix(in srgb, var(--wrong-bd) 70%, var(--paper-rule));
  background: color-mix(in srgb, var(--wrong-bg) 35%, var(--paper-bg));
}

.study-exam-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.study-meta-chip {
  padding: 0.1rem 0.45rem;
  border-radius: 5px;
  font-size: 0.7rem;
  font-weight: 600;
  background: var(--paper-surface);
  border: 1px solid var(--paper-rule-soft);
  color: var(--paper-ink-soft);
}

.study-meta-chip.is-key {
  background: var(--evidence-bg);
  border-color: color-mix(in srgb, var(--evidence-bd, #c49b2a) 55%, transparent);
  color: var(--evidence-ink, #7a5a10);
}

.study-meta-chip.is-mistake {
  background: var(--wrong-bg);
  border-color: var(--wrong-bd);
  color: var(--wrong);
}

.study-meta-chip.is-tapped {
  background: var(--correct-bg);
  border-color: var(--correct-bd);
  color: var(--correct);
}

.study-word-mark {
  background: color-mix(in srgb, var(--evidence-bg) 88%, transparent);
  color: inherit;
  font-weight: 700;
  padding: 0 0.16rem;
  border-radius: 4px;
  border-bottom: 1.5px solid color-mix(in srgb, var(--evidence-bd, #c49b2a) 75%, transparent);
}

.study-exam-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem;
  margin-top: 0.1rem;
}

.study-ctx-head-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.study-audio-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.22rem 0.6rem;
  border-radius: 999px;
  border: 1px solid var(--paper-rule);
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.74rem;
  font-weight: 600;
  cursor: pointer;
}

.study-audio-pill.is-playing {
  border-color: var(--stylus-blue);
  color: var(--stylus-blue);
}

.study-clip-err {
  margin: 0;
  font-size: 0.74rem;
  color: var(--wrong);
}

.study-example-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.study-example-item {
  padding: 0.65rem 0.78rem;
  border-radius: 9px;
  background: var(--paper-bg);
  border: 1px solid var(--paper-rule-soft);
}

.study-example-en-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem;
}

.study-icon-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 999px;
  border: 1px solid var(--paper-rule-soft);
  background: var(--paper-surface);
  color: var(--paper-muted);
  cursor: pointer;
}

.study-icon-btn:hover {
  color: var(--paper-ink);
}

.study-example-zh {
  margin: 0.3rem 0 0;
  font-size: 0.84rem;
  line-height: 1.5;
  color: var(--paper-ink-soft);
}

.study-lexicon-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 0.75rem;
}

.study-lexicon-card {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.72rem 0.82rem;
  border-radius: 10px;
  background: var(--paper-bg);
  border: 1px solid var(--paper-rule-soft);
}

.study-family-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
}

.study-family-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
  font-size: 0.82rem;
  padding-bottom: 0.25rem;
  border-bottom: 1px dashed var(--paper-rule-soft);
}

.study-family-main {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.32rem;
  min-width: 0;
}

.study-family-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--paper-rule);
}

.study-family-dot.is-mastered {
  background: var(--correct);
}

.study-family-dot.is-reviewing {
  background: var(--stylus-blue);
}

.study-family-dot.is-learning {
  background: var(--warn);
}

.study-family-pos {
  font-size: 0.7rem;
  color: var(--paper-muted);
}

.study-family-zh {
  font-size: 0.78rem;
  color: var(--paper-ink-soft);
}

.study-family-add {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;
  padding: 0.15rem 0.45rem;
  border-radius: 6px;
  border: 1px solid var(--paper-rule);
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 0.7rem;
  cursor: pointer;
}

.study-family-add:hover {
  color: var(--paper-ink);
  border-color: var(--paper-ink-soft);
}

.study-family-tag {
  flex-shrink: 0;
  font-size: 0.7rem;
  color: var(--paper-muted);
}

.study-note-box {
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
  padding: 0.65rem 0.78rem;
  border-radius: 9px;
  background: var(--paper-bg);
  border: 1px dashed var(--paper-rule);
}

.study-note-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.study-note-head {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.76rem;
  font-weight: 600;
  color: var(--paper-ink-soft);
}

.study-note-saved {
  font-size: 0.7rem;
  color: var(--correct);
}

.study-memory-meta {
  font-size: 0.72rem;
  color: var(--paper-muted);
}

.study-note-preview {
  font-size: 0.83rem;
  line-height: 1.5;
  color: var(--paper-ink);
  cursor: pointer;
}

.study-note-preview .is-placeholder {
  color: var(--paper-muted);
  font-size: 0.78rem;
}

.study-note-form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}

.study-subtle-links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 0.55rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--paper-rule-soft);
}

.study-subtle-link {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  border: none;
  background: transparent;
  padding: 0.15rem 0.25rem;
  font-size: 0.76rem;
  color: var(--paper-muted);
  text-decoration: none;
  cursor: pointer;
}

.study-subtle-link:hover {
  color: var(--paper-ink);
  text-decoration: underline;
}

.study-subtle-sep {
  color: var(--paper-rule);
  font-size: 0.76rem;
}

.study-mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.3rem 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 7px;
  background: var(--paper-bg);
  color: var(--paper-ink);
  font-size: 0.76rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
}

.study-mini-btn.is-ai {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.study-spell-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.study-spell-input {
  flex: 1 1 12rem;
  min-height: 38px;
  padding: 0.35rem 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 7px;
  background: var(--paper-bg);
  color: var(--paper-ink);
  font-size: 0.92rem;
}

.study-spell-ok {
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--correct);
}

.study-spell-err {
  font-size: 0.78rem;
  color: var(--wrong);
}

.study-inline-link {
  display: inline-flex;
  align-items: center;
  gap: 0.22rem;
  color: var(--stylus-blue);
  font-weight: 600;
  text-decoration: none;
  font-size: 0.75rem;
}

.study-inline-link:hover {
  text-decoration: underline;
}

/* Fixed Bottom Action Bar */
.study-footer {
  position: sticky;
  bottom: 0;
  z-index: 20;
  padding: 0.85rem 1rem max(1rem, env(safe-area-inset-bottom));
  background: color-mix(in srgb, var(--paper-surface) 95%, transparent);
  backdrop-filter: blur(10px);
  border-top: 1px solid var(--paper-rule-soft);
}

.study-footer-inner {
  max-width: 44rem;
  margin-inline: auto;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr));
  gap: 0.75rem;
}

.study-action-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.6rem;
  min-height: 58px;
  padding: 0.65rem 1.1rem;
  border-radius: 12px;
  border: 1.5px solid var(--paper-rule);
  background: var(--paper-surface);
  color: var(--paper-ink);
  text-align: left;
  cursor: pointer;
  transition: transform 0.12s ease, background-color 0.15s ease;
}

.study-action-btn:active:not(:disabled) {
  transform: scale(0.985);
}

.study-action-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.study-btn-copy {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.study-btn-copy strong {
  font-size: 0.96rem;
  line-height: 1.2;
}

.study-btn-copy span {
  font-size: 0.7rem;
  opacity: 0.82;
}

.study-action-btn.is-known {
  border-color: var(--correct);
  background: var(--correct-bg);
  color: var(--correct);
}

.study-action-btn.is-unknown {
  border-color: var(--paper-rule);
  background: var(--paper-bg);
  color: var(--paper-ink);
}

.study-action-btn.is-unfamiliar {
  border-color: var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn);
}

.study-action-btn.is-again {
  border-color: var(--wrong-bd);
  background: var(--wrong-bg);
  color: var(--wrong);
}

.study-action-btn.is-next {
  border-color: var(--brand);
  background: var(--brand);
  color: var(--brand-fg);
}

/* Done Check-in Card */
.study-done-card {
  padding: 1.6rem 1.3rem;
  border: 1px solid var(--paper-rule);
  border-radius: 16px;
  background: var(--paper-surface);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 1rem;
}

.study-done-medal {
  width: 3.4rem;
  height: 3.4rem;
  border-radius: 999px;
  background: var(--correct-bg);
  color: var(--correct);
  display: grid;
  place-items: center;
}

.study-medal-icon {
  width: 1.9rem;
  height: 1.9rem;
}

.study-done-card h1 {
  margin: 0;
  font-size: 1.35rem;
}

.study-done-sub {
  margin: 0;
  font-size: 0.84rem;
  color: var(--paper-muted);
}

.study-done-stats {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.6rem;
}

@media (max-width: 639px) {
  .study-done-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .study-progress-meta {
    flex-direction: column;
    align-items: flex-start;
    gap: 0.1rem;
  }
}

.study-stat-box {
  padding: 0.7rem 0.5rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 10px;
  background: var(--paper-bg);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.2rem;
}

.study-stat-box strong {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  font-size: 1.15rem;
  color: var(--paper-ink);
}

.study-stat-box.is-streak strong {
  color: var(--warn);
}

.study-stat-box span {
  font-size: 0.72rem;
  color: var(--paper-muted);
}

.study-recap-box {
  width: 100%;
  text-align: left;
  padding: 0.85rem 0.95rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 11px;
  background: var(--paper-bg);
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.study-recap-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.4rem;
  font-size: 0.78rem;
  font-weight: 700;
}

.study-recap-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.study-recap-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.84rem;
}

.study-recap-zh {
  margin-left: 0.45rem;
  font-size: 0.78rem;
  color: var(--paper-muted);
}

.study-done-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.65rem;
}

.study-loading,
.study-alert {
  text-align: center;
  padding: 1.5rem;
  color: var(--paper-muted);
  font-size: 0.88rem;
}

.study-icon {
  width: 1.15rem;
  height: 1.15rem;
  flex: none;
}

.study-icon-sm {
  width: 0.9rem;
  height: 0.9rem;
  flex: none;
}
</style>
