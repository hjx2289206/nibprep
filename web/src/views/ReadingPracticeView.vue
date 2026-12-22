<script setup lang="ts">
import VocabPopover from '../components/VocabPopover.vue';
import PracticeDrawer from '../components/PracticeDrawer.vue';
import PracticeTimer from '../components/PracticeTimer.vue';
import ThemeToggle from '../components/ThemeToggle.vue';
import ParagraphMatchPractice from '../components/reading/ParagraphMatchPractice.vue';
import CarefulReadingPractice from '../components/reading/CarefulReadingPractice.vue';
import AiTutorPanel from '../components/ai/AiTutorPanel.vue';
import AiSceneDock, { type SceneRealItem } from '../components/ai/AiSceneDock.vue';
import LassoDemoOverlay from '../components/LassoDemoOverlay.vue';
import { useLassoOnboarding } from '../composables/useLassoOnboarding';
import { usePracticeVocab } from '../api/usePracticeVocab';
import { paperOption, studyTitle, useOfficialCatalog } from '../api/useOfficialCatalog';
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
} from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { Lightbulb, RotateCcw, Sparkles } from 'lucide-vue-next';
import { PAGE_ACTIONS } from '@shared/ai/pageActionConstants';
import { usePracticeFocusMode } from '../composables/usePracticeFocusMode';
import { usePracticeShortcuts } from '../composables/usePracticeShortcuts';
import { apiRequest, makeActionId } from '../api/client';
import { usePageCapability, validateSceneTarget } from '../composables/usePageCapability';
import { useTeachingSceneController } from '../composables/useTeachingSceneController';
import { consumeQueuedPaperScene, useAiStore } from '../stores/ai';
import { trackChoice, trackLearning } from '../composables/useLearningTracker';
import { localDb } from '../db/localDb';
import { getQuestionTypeSpec } from '@shared/questionTypes';
import type { AiClientActionOutcome, AiClientActionPayload } from '../composables/useAiRuntime';
import type { AiClientContext, AiTeachingScene } from '../api/ai';
import {
  getGuidanceEffect,
  getItemGuidance,
  rollbackItemGuidance,
  savePersonalGuidance,
  submitGuidanceFeedback,
  type GuidanceEffectResponse,
  type GuidanceParaphrase,
  type GuidanceSourceKind,
  type GuidanceView,
  type ItemGuidanceResponse,
} from '../api/coaching';
import type { PaperLassoSelection } from '../components/paperTypes';
import type {
  ReadingAttemptResponse,
  ReadingCheckResult,
  ReadingHintResponse,
  ReadingQuestionView,
} from '../components/reading/readingTypes';

type QuestionView = ReadingQuestionView;
type AttemptResponse = ReadingAttemptResponse;
type CarefulScrollState = { scrollY: number; passageScrollTop: number; questionScrollTop: number };

const FIXTURE_MATCH_DEMO = 'FIXTURE-CET4-MATCH-DEMO';
const FIXTURE_READING_DEMO = 'FIXTURE-CET4-READING-DEMO';

const route = useRoute();
const aiStore = useAiStore();

function queryFixture() {
  return typeof route.query.fixture === 'string' && route.query.fixture.trim()
    ? route.query.fixture.trim()
    : '';
}

const explicitFixtureQuery = ref(queryFixture());
const initialPreferredItemId = typeof route.query.item === 'string' ? route.query.item : undefined;
const selectedFixture = ref<string>(explicitFixtureQuery.value);
const routeMode = computed<'match' | 'careful'>(() =>
  route.path === '/matching' || route.path.startsWith('/matching/') ? 'match' : 'careful',
);

const { readingMaterials: officialReadingCatalog } = useOfficialCatalog();

const isCarefulType = (type?: string) => type === 'cet_reading' || type === 'netem_reading';

function readingTypeRank(type: string) {
  if (type === 'paragraph_match') return 0;
  if (type === 'cet_reading' || type === 'netem_reading') return 1;
  return 2;
}

function readingOptionValue(m: { paperId: string; materialId: string }) {
  return `${m.paperId}|${m.materialId}`;
}

const orderedOfficialCatalog = computed(() => {
  const items = officialReadingCatalog.value;
  const paperOrder = new Map<string, number>();
  for (const item of items) {
    if (!paperOrder.has(item.paperId)) paperOrder.set(item.paperId, paperOrder.size);
  }
  return [...items].sort((a, b) => {
    const paperDelta = (paperOrder.get(a.paperId) ?? 0) - (paperOrder.get(b.paperId) ?? 0);
    if (paperDelta !== 0) return paperDelta;
    const rankDelta = readingTypeRank(a.type) - readingTypeRank(b.type);
    if (rankDelta !== 0) return rankDelta;
    return a.materialId.localeCompare(b.materialId, 'en', { numeric: true });
  });
});

const routeCatalog = computed(() =>
  orderedOfficialCatalog.value.filter((m) =>
    routeMode.value === 'match' ? m.type === 'paragraph_match' : isCarefulType(m.type),
  ),
);

const routeCatalogValues = computed(() => new Set(routeCatalog.value.map(readingOptionValue)));

const fixtureOptions = computed<Array<{ value: string; label: string }>>(() => {
  const list: Array<{ value: string; label: string }> = [
    routeMode.value === 'match'
      ? { value: FIXTURE_MATCH_DEMO, label: '段落匹配示例' }
      : { value: FIXTURE_READING_DEMO, label: '仔细阅读示例' },
  ];
  for (const value of [explicitFixtureQuery.value, selectedFixture.value]) {
    if (!value || routeCatalogValues.value.has(value) || list.some((item) => item.value === value)) {
      continue;
    }
    if (value === FIXTURE_MATCH_DEMO) list.push({ value, label: '段落匹配示例' });
    else if (value === FIXTURE_READING_DEMO) list.push({ value, label: '仔细阅读示例' });
    else list.push({ value, label: '当前指定材料' });
  }
  return list;
});

const openRouteReadings = computed(() => routeCatalog.value.filter((m) => m.publishable));

const currentOpenReadingIndex = computed(() =>
  openRouteReadings.value.findIndex((m) => readingOptionValue(m) === selectedFixture.value),
);

const prevReading = computed(() => {
  const idx = currentOpenReadingIndex.value;
  return idx > 0 ? openRouteReadings.value[idx - 1] : null;
});

const nextReading = computed(() => {
  const idx = currentOpenReadingIndex.value;
  return idx >= 0 && idx < openRouteReadings.value.length - 1
    ? openRouteReadings.value[idx + 1]
    : null;
});

const canPrevReading = computed(() => !!prevReading.value);
const canNextReading = computed(() => !!nextReading.value);

const attemptData = ref<AttemptResponse | null>(null);
const activeQuestionIndex = ref(0);
const activeMatchIndex = ref(-1);
const isHintBusy = ref(false);
const isCheckBusy = ref(false);
const showExclusionReasons = ref(false);
const userUnderlines = ref<Record<string, Array<{ start: number; end: number }>>>({});
const unsureByItem = ref<Record<string, boolean>>({});
const drawerOpen = ref(false);

const aiPanelRef = ref<InstanceType<typeof AiTutorPanel> | null>(null);
const carefulPracticeRef = ref<InstanceType<typeof CarefulReadingPractice> | null>(null);
const lassoMode = ref(false);
const lassoOnboarding = useLassoOnboarding();
const activeLasso = ref<PaperLassoSelection | null>(null);
let aiDrivingSceneFlag = false;

const guidanceData = ref<ItemGuidanceResponse | null>(null);
const guidanceLoading = ref(false);
const guidanceError = ref('');
const guidanceNotice = ref('');
const guidanceBusy = ref('');
const guidanceEditorOpen = ref(false);
const personalExplanation = ref('');
const personalParaphrases = ref<GuidanceParaphrase[]>([]);
const feedbackReason = ref('');
const effectData = ref<GuidanceEffectResponse | null>(null);
let guidanceSeq = 0;

const statusToast = ref('');

const isLandscape = ref(
  typeof window !== 'undefined' &&
    window.matchMedia('(min-width: 960px) and (orientation: landscape)').matches,
);
const loadedFixture = ref('');

const matchPracticeRef = ref<{
  revealParagraph: (paragraphId: string) => Promise<void>;
  revealQuestion: (itemId: string) => Promise<void>;
  isWritingNow?: () => boolean;
} | null>(null);

let loadSeq = 0;
let questionSession = 0;
let checkRun = 0;
let unmounted = false;
let mediaQuery: MediaQueryList | null = null;
let mountedReady = false;
let userSelectedMaterial = false;
let routeActive = true;
let activeRoutePath = route.path;
let unsureSeq = 0;
let fallbackTimer: number | null = null;
const draftQueues = new Map<string, Promise<void>>();

function readingRefs(q?: QuestionView | null): Record<string, string | undefined> {
  const data = attemptData.value;
  const question = q ?? currentQuestion.value;
  return {
    ...(data ? { attemptId: data.attempt.attemptId, paperId: data.attempt.paperId } : {}),
    ...(data ? { materialId: data.material.materialId, materialFingerprint: data.material.materialId } : {}),
    ...(question ? { itemId: question.itemId, skillId: question.skillId } : {}),
  };
}

const sceneCtl = useTeachingSceneController({
  autoAdvance: true,
  enterScene: async (scene) => {
    aiDrivingSceneFlag = true;
    try {
      const result = await ensureSceneAnchor(scene);
      return {
        renderMode: result.mode,
        statusHint: result.found ? '' : '未在当前页定位到精确锚点，已降级为底部文字对照',
      };
    } finally {
      aiDrivingSceneFlag = false;
    }
  },
  captureRestorePoint: () => ({
    activeQuestionIndex: activeQuestionIndex.value,
    activeMatchIndex: activeMatchIndex.value,
    scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
    ...(carefulPracticeRef.value?.getScrollState?.()
      ? { carefulScroll: carefulPracticeRef.value.getScrollState() }
      : {}),
  }),
  restorePoint: async (point) => {
    aiDrivingSceneFlag = true;
    try {
      const question = Number(point.activeQuestionIndex);
      if (Number.isFinite(question)) {
        activeQuestionIndex.value = Math.min(
          Math.max(0, question),
          Math.max(0, allQuestions.value.length - 1),
        );
      }
      if (Number.isFinite(Number(point.activeMatchIndex))) {
        activeMatchIndex.value = Number(point.activeMatchIndex);
      }
      await nextTick();
      if (point.carefulScroll && typeof point.carefulScroll === 'object') {
        await carefulPracticeRef.value?.restoreScrollState?.(
          point.carefulScroll as Partial<CarefulScrollState>,
        );
      }
      if (typeof window !== 'undefined' && Number.isFinite(Number(point.scrollY))) {
        window.scrollTo({ top: Number(point.scrollY) });
      }
    } finally {
      aiDrivingSceneFlag = false;
    }
  },
  executePageAction: (payload) => readingCapability.execute(payload),
  isWritingNow: () =>
    materialMode.value === 'match'
      ? (matchPracticeRef.value?.isWritingNow?.() ?? false)
      : (carefulPracticeRef.value?.isWritingNow?.() ?? false),
  onCompleteEvent: (meta, scene, step) => {
    trackLearning(meta.eventType, readingRefs(), {
      source: 'teaching_scene',
      sceneId: scene.sceneId,
      stepNo: step.stepNo,
    });
  },
  getRouteEpoch: () => aiStore.routeEpoch,
});

const {
  scene: activeScene,
  stepNo: sceneStepNo,
  deferredScene,
  statusHint: sceneStatusHint,
  playing: scenePlaying,
  waitingForUser: sceneWaitingForUser,
  dockedNotes: sceneDockedNotes,
} = sceneCtl;

const readingCapability = usePageCapability(
  'reading',
  {
    [PAGE_ACTIONS.APPLY_SCENE]: async (payload) => {
      if (!payload.scene) {
        return { status: 'rejected', reason: 'MISSING_SCENE', renderMode: 'missing_scene' };
      }
      const result = await sceneCtl.applyScene(payload.scene);
      if (result.status === 'applied') await nextTick();
      return {
        status: result.status,
        ...(result.reason ? { reason: result.reason } : {}),
        renderMode: result.renderMode,
        ...(result.deferredByStylus ? { deferredByStylus: true } : {}),
        ...(result.notice ? { notice: result.notice } : {}),
      };
    },
    [PAGE_ACTIONS.CLEAR_SCENE]: async () => {
      await sceneCtl.exitScene({ restore: true });
      return { status: 'applied', renderMode: 'same_page' };
    },
  },
  {
    canApplyScene: (scene) => {
      const data = attemptData.value;
      if (!data) {
        return { ok: false, reason: 'ATTEMPT_NOT_LOADED', notice: '当前阅读页尚未载入试卷，暂时无法展示讲解。' };
      }
      return validateSceneTarget(scene, {
        paperId: data.attempt.paperId,
        materialId: data.material.materialId,
        loadedItemIds: data.questions.map((q) => q.itemId),
      });
    },
  },
);

const allParagraphs = computed(() => attemptData.value?.material.paragraphs ?? []);
const allQuestions = computed<QuestionView[]>(() => attemptData.value?.questions ?? []);
const allQuestionsChecked = computed(
  () => allQuestions.value.length > 0 && allQuestions.value.every((q) => q.isChecked),
);

const materialMode = computed<'match' | 'careful'>(() => {
  const type = attemptData.value?.material.type;
  if (type === 'paragraph_match') return 'match';
  if (isCarefulType(type)) return 'careful';
  return routeMode.value;
});

const displayMode = computed(() => (attemptData.value ? materialMode.value : routeMode.value));

const currentQuestion = computed<QuestionView | null>(() => {
  if (!attemptData.value) return null;
  return attemptData.value.questions[activeQuestionIndex.value] ?? null;
});

const currentTypeSpec = computed(() =>
  currentQuestion.value ? getQuestionTypeSpec(currentQuestion.value.type) : null,
);

const sceneChatQuery = computed<Record<string, string>>(() => {
  const data = attemptData.value;
  const q = currentQuestion.value;
  const query: Record<string, string> = {};
  if (data) {
    query.paperId = data.attempt.paperId;
    query.materialId = data.material.materialId;
    query.attemptId = data.attempt.attemptId;
  }
  const itemId = activeScene.value?.target.itemId ?? q?.itemId;
  if (itemId) query.itemId = itemId;
  return query;
});

function effectiveMaxHintLevel(q: QuestionView | null): number {
  if (!q) return 3;
  const registryMax = getQuestionTypeSpec(q.type).maxHintLevel;
  const hintMax = q.hint?.maxHintLevel;
  return typeof hintMax === 'number' ? Math.min(registryMax, hintMax) : registryMax;
}

const currentMaxHintLevel = computed(() => effectiveMaxHintLevel(currentQuestion.value));

const checkDisabled = computed(
  () => !allQuestions.value.length || isCheckBusy.value || allQuestionsChecked.value,
);

const checkLabel = computed(() => {
  if (!attemptData.value || !allQuestions.value.length) return '核对整篇';
  if (isCheckBusy.value) return '核对中…';
  if (!allQuestionsChecked.value) return '核对整篇';
  const correct = allQuestions.value.filter((q) => q.isChecked && q.isCorrect).length;
  return `对 ${correct}/${allQuestions.value.length}`;
});

const nextHintButtonLabel = computed(() => {
  const q = currentQuestion.value;
  const spec = currentTypeSpec.value;
  if (!q || !spec) return '';
  const maxLevel = effectiveMaxHintLevel(q);
  if (q.isChecked) return '已核对，可查看本地解析';
  if (q.hintLevel >= maxLevel) return '已解锁本题完整依据与答案';
  return spec.hintStepLabels[q.hintLevel] ?? '下一步提示';
});

const highlightedStemParts = computed(() => {
  const q = currentQuestion.value;
  if (!q) return [];
  const kws = q.hint?.stemKeywords;
  if (!kws || kws.length === 0 || q.hintLevel < 1) {
    return [{ text: q.stem, highlight: false }];
  }
  const sorted = [...kws].sort((a, b) => a.start - b.start);
  const parts: Array<{ text: string; highlight: boolean }> = [];
  let cursor = 0;
  for (const kw of sorted) {
    if (kw.start > cursor) {
      parts.push({ text: q.stem.slice(cursor, kw.start), highlight: false });
    }
    parts.push({ text: q.stem.slice(kw.start, kw.end), highlight: true });
    cursor = kw.end;
  }
  if (cursor < q.stem.length) {
    parts.push({ text: q.stem.slice(cursor), highlight: false });
  }
  return parts;
});

const currentMatches = computed(
  () => currentQuestion.value?.hint?.passageMatches?.matches ?? [],
);

const currentEvidenceSentenceIds = computed(
  () => currentQuestion.value?.hint?.revealed?.evidenceSentenceIds ?? [],
);

function parseTarget(sel: string): { paperId: string; materialId?: string } {
  const [paperId, materialId] = sel.split('|');
  return { paperId, materialId };
}

function storageKey(sel: string) {
  return `inkprep_attempt_${sel}`;
}

function resetQuestionTransient() {
  questionSession++;
  activeMatchIndex.value = -1;
  showExclusionReasons.value = false;
  closeVocab();
}

function normalizeAttemptQuestions(questions: QuestionView[]) {
  for (const item of questions) {
    if (typeof item.correctionAnswer !== 'string' || !item.correctionAnswer) {
      item.correctionAnswer = null;
    }
    if (!item.correctAnswer && item.hint?.revealed?.answer) {
      item.correctAnswer = item.hint.revealed.answer;
    }
  }
}

function applyCheckResult(targetQ: QuestionView, result: ReadingCheckResult) {
  const selected = result.selectedAnswer ?? targetQ.draftAnswer ?? '';
  const correct = result.correctAnswer ?? result.hint?.revealed?.answer ?? targetQ.correctAnswer ?? null;
  targetQ.isChecked = true;
  targetQ.isCorrect = result.isCorrect ?? Boolean(correct && selected && selected === correct);
  if (selected) targetQ.draftAnswer = selected;
  if (correct) targetQ.correctAnswer = correct;
  targetQ.firstAidType = result.firstAidType ?? targetQ.firstAidType;
  if (result.hint) {
    targetQ.hint = result.hint;
    targetQ.hintLevel = result.hint.hintLevel ?? targetQ.hintLevel;
  }
  if (result.correctionAnswer !== undefined) {
    targetQ.correctionAnswer = result.correctionAnswer ?? null;
  }
}

function commitAttempt(
  sel: string,
  data: AttemptResponse,
  underlines: Record<string, Array<{ start: number; end: number }>>,
  preferredItemId?: string,
) {
  normalizeAttemptQuestions(data.questions);
  const nextIndex = preferredItemId
    ? Math.max(0, data.questions.findIndex((q) => q.itemId === preferredItemId))
    : 0;
  resetQuestionTransient();
  drawerOpen.value = false;
  userUnderlines.value = underlines;
  unsureByItem.value = {};
  // Keep the previous PaperPage mounted while fetching so anchorId changes animate in place.
  attemptData.value = data;
  activeQuestionIndex.value = nextIndex;
  loadedFixture.value = sel;
  statusToast.value = '';
  void loadUnsureMarks(data.attempt.attemptId);
  trackReadingFocus();
  void nextTick().then(() => {
    tryConsumeQueuedReadingScene();
    if (preferredItemId) {
      if (materialMode.value === 'match') {
        void matchPracticeRef.value?.revealQuestion(preferredItemId);
      } else {
        const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(preferredItemId) : preferredItemId;
        const el = document.querySelector<HTMLElement>(`[data-question-id="${escaped}"]`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  });
}

async function loadUnsureMarks(attemptId: string) {
  const seq = ++unsureSeq;
  try {
    const res = await apiRequest<{ items: Array<{ itemId: string; unsure: boolean }> }>(
      `/api/attempts/${attemptId}/unsure`,
    );
    if (seq !== unsureSeq || attemptData.value?.attempt.attemptId !== attemptId) return;
    const map: Record<string, boolean> = {};
    for (const item of res.items ?? []) {
      if (item.unsure) map[item.itemId] = true;
    }
    unsureByItem.value = map;
    for (const q of attemptData.value.questions) {
      if (map[q.itemId]) q.confidence = 'unsure';
      else if (q.confidence === 'unsure') q.confidence = null;
    }
  } catch {
    if (seq !== unsureSeq || attemptData.value?.attempt.attemptId !== attemptId) return;
    unsureByItem.value = {};
  }
}

async function toggleUnsure(q: QuestionView) {
  const attemptId = attemptData.value?.attempt.attemptId;
  if (!attemptId) return;
  const wasUnsure = unsureByItem.value[q.itemId] ?? q.confidence === 'unsure';
  const next = !wasUnsure;
  unsureByItem.value = { ...unsureByItem.value, [q.itemId]: next };
  q.confidence = next ? 'unsure' : q.confidence === 'unsure' ? null : q.confidence;
  try {
    const res = await apiRequest<{ itemId: string; unsure: boolean }>(
      `/api/attempts/${attemptId}/questions/${encodeURIComponent(q.itemId)}/unsure`,
      {
        method: 'POST',
        body: JSON.stringify({ unsure: next }),
      },
    );
    if (attemptData.value?.attempt.attemptId !== attemptId) return;
    const value = typeof res.unsure === 'boolean' ? res.unsure : next;
    const map = { ...unsureByItem.value };
    if (value) map[q.itemId] = true;
    else delete map[q.itemId];
    unsureByItem.value = map;
    const target = attemptData.value.questions.find((item) => item.itemId === q.itemId);
    if (target) target.confidence = value ? 'unsure' : target.confidence === 'unsure' ? null : target.confidence;
  } catch (err) {
    if (attemptData.value?.attempt.attemptId !== attemptId) return;
    const map = { ...unsureByItem.value };
    if (wasUnsure) map[q.itemId] = true;
    else delete map[q.itemId];
    unsureByItem.value = map;
    const target = attemptData.value.questions.find((item) => item.itemId === q.itemId);
    if (target) target.confidence = wasUnsure ? 'unsure' : null;
    statusToast.value = err instanceof Error ? err.message : '存疑标记保存失败';
  }
}

async function loadOrStartAttempt(sel: string, forceNew = false, preferredItemId?: string) {
  const seq = ++loadSeq;
  const pendingSaves = [...Array.from(draftQueues.values())];
  if (pendingSaves.length) await Promise.allSettled(pendingSaves);
  if (seq !== loadSeq) return;
  isCheckBusy.value = false;
  checkRun++;
  draftQueues.clear();
  sceneCtl.clearWithoutRestore();
  statusToast.value = '';

  const { paperId, materialId } = parseTarget(sel);
  const matQuery = materialId ? `?materialId=${encodeURIComponent(materialId)}` : '';

  const routeAttemptId =
    !forceNew && typeof route.query.attemptId === 'string' && route.query.attemptId.trim()
      ? route.query.attemptId.trim()
      : null;
  let attemptId: string | null = forceNew
    ? null
    : routeAttemptId ?? localStorage.getItem(storageKey(sel));
  if (attemptId) {
    try {
      const restored = await apiRequest<AttemptResponse>(`/api/attempts/${attemptId}${matQuery}`);
      if (seq !== loadSeq) return;
      localStorage.setItem(storageKey(sel), attemptId);
      const underlines = await readLocalUnderlines(attemptId, seq);
      if (!underlines || seq !== loadSeq) return;
      commitAttempt(sel, restored, underlines, preferredItemId);
      return;
    } catch {
      if (seq !== loadSeq) return;
      attemptId = null;
    }
  }

  try {
    const created = await apiRequest<{ attemptId: string }>('/api/attempts', {
      method: 'POST',
      body: JSON.stringify({
        paperId,
        mode: 'practice',
        exam: 'CET4',
        ...(materialId ? { scope: { materialId } } : {}),
      }),
    });
    if (seq !== loadSeq) return;
    localStorage.setItem(storageKey(sel), created.attemptId);
    const fresh = await apiRequest<AttemptResponse>(`/api/attempts/${created.attemptId}${matQuery}`);
    if (seq !== loadSeq) return;
    const underlines = await readLocalUnderlines(created.attemptId, seq);
    if (!underlines || seq !== loadSeq) return;
    commitAttempt(sel, fresh, underlines, preferredItemId);
  } catch (err) {
    if (seq === loadSeq) statusToast.value = err instanceof Error ? err.message : '加载阅读材料失败';
  }
}

async function readLocalUnderlines(attemptId: string, seq?: number) {
  const localRecords = await localDb.inkStrokes.where('attemptId').equals(attemptId).toArray();
  if (seq !== undefined && seq !== loadSeq) return null;
  const map: Record<string, Array<{ start: number; end: number }>> = {};
  for (const r of localRecords) {
    if (r.anchorType === 'reading_range') {
      map[r.anchorId] = (r.points as Array<{ start: number; end: number }>) ?? [];
    }
  }
  return map;
}

function focusQuestion(q: QuestionView) {
  const idx = attemptData.value?.questions.findIndex((item) => item.itemId === q.itemId) ?? -1;
  if (idx >= 0) activeQuestionIndex.value = idx;
}

function stepQuestion(delta: number) {
  const total = allQuestions.value.length;
  if (!total) return;
  const next = Math.min(Math.max(0, activeQuestionIndex.value + delta), total - 1);
  if (next !== activeQuestionIndex.value) activeQuestionIndex.value = next;
}

const { isFocused: readingFocused, toggleFocus: toggleReadingFocus, exitFocus: exitReadingFocus } = usePracticeFocusMode();

usePracticeShortcuts({
  enabled: () => Boolean(attemptData.value && attemptData.value.attempt.mode === 'practice'),
  optionKeys: () => (currentQuestion.value?.options ?? []).map((o) => o.key.toUpperCase()),
  onChoose: (key) => {
    const q = currentQuestion.value;
    if (!q || q.isChecked) return;
    void chooseFor(q, key);
  },
  onPrev: () => stepQuestion(-1),
  onNext: () => stepQuestion(1),
  onToggleFocus: toggleReadingFocus,
  onEscape: () => {
    if (drawerOpen.value) {
      drawerOpen.value = false;
      return;
    }
    if (readingFocused.value) exitReadingFocus();
  },
});

function goAdjacentReading(delta: -1 | 1) {
  const target = delta < 0 ? prevReading.value : nextReading.value;
  if (!target) return;
  userSelectedMaterial = true;
  selectedFixture.value = readingOptionValue(target);
}

function onManualFixtureSelect() {
  userSelectedMaterial = true;
}

function clearAiSceneState() {
  sceneCtl.userTakeover();
  sceneCtl.clearWithoutRestore();
}

function trackReadingFocus(q?: QuestionView | null) {
  const target = q ?? currentQuestion.value;
  if (!target || !attemptData.value) return;
  trackLearning('reading.item_focused', readingRefs(target), { printedNo: target.printedNo });
}

async function tryConsumeQueuedReadingScene() {
  const data = attemptData.value;
  if (!data) return;
  const scene = consumeQueuedPaperScene({
    paperId: data.attempt.paperId,
    materialId: data.material.materialId,
  });
  if (!scene) return;
  await nextTick();
  const outcome = await readingCapability.execute({
    runId: '',
    actionId: `queued_scene_${scene.sceneId}`,
    action: PAGE_ACTIONS.APPLY_SCENE,
    scene,
    targetRouteEpoch: aiStore.routeEpoch,
  });
  if (outcome.notice) statusToast.value = outcome.notice;
}

function handleReaderContextChanged() {
  aiStore.bumpRouteEpoch();
  activeLasso.value = null;
  lassoMode.value = false;
  clearAiSceneState();
  void aiPanelRef.value?.resetForContextChange();
}

watch(
  activeQuestionIndex,
  () => {
    resetQuestionTransient();
    if (!aiDrivingSceneFlag) {
      if (sceneCtl.waitingForUser.value?.kind !== 'select_option') {
        handleReaderContextChanged();
      }
      trackReadingFocus();
    }
  },
  { flush: 'sync' },
);

watch(
  () => attemptData.value?.material.materialId,
  (next, prev) => {
    if (next && prev && next !== prev) handleReaderContextChanged();
  },
);

watch(selectedFixture, (sel, prev) => {
  if (sel && mountedReady) void loadOrStartAttempt(sel, false);
});

watch(orderedOfficialCatalog, () => {
  if (explicitFixtureQuery.value || userSelectedMaterial || selectedFixture.value) return;
  const first = openRouteReadings.value[0];
  if (!first) return;
  selectedFixture.value = readingOptionValue(first);
});

function startFallbackTimer() {
  if (fallbackTimer != null) window.clearTimeout(fallbackTimer);
  fallbackTimer = window.setTimeout(() => {
    fallbackTimer = null;
    if (unmounted || selectedFixture.value || userSelectedMaterial) return;
    selectedFixture.value =
      routeMode.value === 'match' ? FIXTURE_MATCH_DEMO : FIXTURE_READING_DEMO;
  }, 800);
}

function selectDefaultForRoute() {
  if (explicitFixtureQuery.value) {
    selectedFixture.value = explicitFixtureQuery.value;
    return true;
  }
  const first = openRouteReadings.value[0];
  if (first) {
    selectedFixture.value = readingOptionValue(first);
    return true;
  }
  return false;
}

function resetForRouteChange() {
  unsureSeq += 1;
  unsureByItem.value = {};
  if (fallbackTimer != null) {
    window.clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  loadSeq++;
  checkRun++;
  isCheckBusy.value = false;
  isHintBusy.value = false;
  resetQuestionTransient();
  drawerOpen.value = false;
  loadedFixture.value = '';
  userSelectedMaterial = false;
  explicitFixtureQuery.value = queryFixture();
  selectedFixture.value = '';
  if (!selectDefaultForRoute()) startFallbackTimer();
}

function isReadingRoute(path: string) {
  return (
    path === '/practice' ||
    path.startsWith('/practice/') ||
    path === '/matching' ||
    path.startsWith('/matching/')
  );
}

watch(
  () => route.path,
  (path) => {
    if (!mountedReady || !isReadingRoute(path)) return;
    if (!routeActive) return;
    activeRoutePath = path;
    resetForRouteChange();
  },
);

onActivated(() => {
  routeActive = true;
  if (!mountedReady) return;
  if (mediaQuery) isLandscape.value = mediaQuery.matches;
  if (route.path !== activeRoutePath && isReadingRoute(route.path)) {
    activeRoutePath = route.path;
    resetForRouteChange();
  }
  void nextTick().then(() => tryConsumeQueuedReadingScene());
});

onDeactivated(() => {
  routeActive = false;
  closeVocab();
});

function handleMediaChange(event: MediaQueryListEvent) {
  isLandscape.value = event.matches;
}

onMounted(() => {
  mediaQuery = window.matchMedia('(min-width: 960px) and (orientation: landscape)');
  isLandscape.value = mediaQuery.matches;
  mediaQuery.addEventListener?.('change', handleMediaChange);
  mountedReady = true;
  if (selectedFixture.value) {
    void loadOrStartAttempt(selectedFixture.value, false, initialPreferredItemId);
    return;
  }
  if (selectDefaultForRoute()) return;
  startFallbackTimer();
});

onBeforeUnmount(() => {
  unmounted = true;
  routeActive = false;
  loadSeq++;
  unsureSeq += 1;
  checkRun++;
  if (fallbackTimer != null) window.clearTimeout(fallbackTimer);
  mediaQuery?.removeEventListener?.('change', handleMediaChange);
});

async function selectDraftOption(q: QuestionView, optionKey: string) {
  const data = attemptData.value;
  if (!data) return;
  const attemptId = data.attempt.attemptId;
  if (q.isChecked) {
    try {
      const rev = await apiRequest<{ revisionNo: number; answerValue?: string | null }>(
        `/api/attempts/${attemptId}/questions/${q.itemId}/revisions`,
        {
          method: 'POST',
          body: JSON.stringify({ answerValue: optionKey, phase: 'post_reveal' }),
        },
      );
      if (attemptData.value?.attempt.attemptId !== attemptId) return;
      const correction = rev.answerValue ?? optionKey;
      const targetQ = attemptData.value.questions.find((item) => item.itemId === q.itemId);
      if (targetQ) targetQ.correctionAnswer = correction;
      statusToast.value = `已记录订正 ${correction}（原答与成绩不变）。`;
    } catch (err) {
      if (attemptData.value?.attempt.attemptId === attemptId) {
        statusToast.value = err instanceof Error ? err.message : '订正记录失败';
      }
    }
    return;
  }
  q.draftAnswer = optionKey;
  const previous = draftQueues.get(q.itemId) ?? Promise.resolve();
  const task = previous
    .catch(() => {})
    .then(async () => {
      await apiRequest(`/api/attempts/${attemptId}/draft`, {
        method: 'PATCH',
        body: JSON.stringify({ itemId: q.itemId, selectedAnswer: optionKey }),
      });
    });
  draftQueues.set(q.itemId, task);
  try {
    await task;
  } catch (err) {
    if (attemptData.value?.attempt.attemptId === attemptId && draftQueues.get(q.itemId) === task) {
      statusToast.value = err instanceof Error ? err.message : '作答保存失败';
    }
  }
}

async function chooseFor(q: QuestionView, optionKey: string) {
  aiStore.noteAction('tap_option', q.itemId, { optionKey });
  focusQuestion(q);
  if (!q.isChecked) trackChoice('reading', readingRefs(q), optionKey);
  await selectDraftOption(q, optionKey);
  await sceneCtl.notifyUserInteraction('select_option');
}

async function requestNextHint(target?: QuestionView) {
  const data = attemptData.value;
  const q = target ?? currentQuestion.value;
  if (!data || !q || isHintBusy.value) return;
  const maxLevel = effectiveMaxHintLevel(q);
  if (q.isChecked || q.hintLevel >= maxLevel) return;

  const targetItemId = q.itemId;
  const targetAttemptId = data.attempt.attemptId;
  const expectedLevel = q.hintLevel;
  const finalStep = expectedLevel + 1 >= maxLevel;
  const actionId = makeActionId(`hint-${targetItemId}-${expectedLevel}`);
  isHintBusy.value = true;

  try {
    // The final CET careful-reading step may freeze the current draft on the server;
    // make sure any queued draft save has landed before sending the single hint request.
    if (finalStep && maxLevel >= 4) {
      await draftQueues.get(targetItemId);
      if (attemptData.value?.attempt.attemptId !== targetAttemptId) return;
    }
    const res = await apiRequest<ReadingHintResponse>(
      `/api/attempts/${targetAttemptId}/questions/${targetItemId}/hint`,
      {
        method: 'POST',
        body: JSON.stringify({ expectedLevel, actionId }),
      },
    );
    if (attemptData.value?.attempt.attemptId !== targetAttemptId) return;

    const targetQ = attemptData.value.questions.find((item) => item.itemId === targetItemId);
    aiStore.noteAction('hint_open', targetItemId, { level: String(res.currentLevel) });
    if (targetQ) {
      const wasChecked = targetQ.isChecked;
      targetQ.hintLevel = res.currentLevel;
      targetQ.firstAidType = res.firstAidType;
      if (res.hint) {
        targetQ.hint = res.hint;
        if (!targetQ.correctAnswer && res.hint.revealed?.answer) {
          targetQ.correctAnswer = res.hint.revealed.answer;
        }
      }
      trackLearning('reading.hint_used', readingRefs(targetQ), { level: res.currentLevel });
      if (res.checkResult) {
        applyCheckResult(targetQ, res.checkResult);
        if (!wasChecked && targetQ.isChecked) {
          trackLearning('reading.choice_submitted', readingRefs(targetQ), {
            result: targetQ.isCorrect ? 'correct' : 'wrong',
            via: 'hint',
          });
        }
      }
    }

    if (currentQuestion.value?.itemId !== targetItemId) return;
    if (res.hint?.revealed) {
      const fourLevelCareful = Boolean(
        targetQ?.type === 'cet_reading' && effectiveMaxHintLevel(targetQ) >= 4,
      );
      drawerOpen.value = true;
      showExclusionReasons.value = fourLevelCareful;
      // Keep the four-step careful-reading view on the question page so the red-pen
      // answer, original choice, and correction options remain directly visible.
      if (!fourLevelCareful) {
        await scrollToSentence(res.hint.revealed.evidenceSentenceIds?.[0], targetItemId);
      }
    } else if ((res.hint?.paraphrases?.length ?? 0) > 0) {
      drawerOpen.value = true;
      showExclusionReasons.value = false;
    }
  } catch (err) {
    if (attemptData.value?.attempt.attemptId === targetAttemptId) {
      statusToast.value = err instanceof Error ? err.message : '提示请求失败';
    }
  } finally {
    isHintBusy.value = false;
  }
}

async function openHint(q: QuestionView) {
  focusQuestion(q);
  closeVocab();
  showExclusionReasons.value = false;
  drawerOpen.value = true;
  await requestNextHint(q);
}

function openQuestionAnalysis(q: QuestionView) {
  if (!attemptData.value) return;
  focusQuestion(q);
  closeVocab();
  showExclusionReasons.value = true;
  drawerOpen.value = true;
}

async function jumpMatch(delta: number) {
  const total = currentMatches.value.length;
  if (total === 0) return;
  if (activeMatchIndex.value === -1) {
    activeMatchIndex.value = delta > 0 ? 0 : total - 1;
  } else {
    activeMatchIndex.value = (activeMatchIndex.value + delta + total) % total;
  }
  const hit = currentMatches.value[activeMatchIndex.value];
  if (hit) await scrollToSentence(hit.sentenceId);
}

async function scrollToSentence(sentenceId?: string, guardItemId?: string) {
  if (!sentenceId) return;
  if (guardItemId && currentQuestion.value?.itemId !== guardItemId) return;
  if (materialMode.value === 'match') {
    const paragraph = allParagraphs.value.find((para) =>
      para.sentences.some((sent) => sent.id === sentenceId),
    );
    if (paragraph) await matchPracticeRef.value?.revealParagraph(paragraph.id);
    await nextTick();
    if (guardItemId && currentQuestion.value?.itemId !== guardItemId) return;
  }
  const el = Array.from(document.querySelectorAll<HTMLElement>('[data-sent-id]')).find(
    (node) => node.dataset.sentId === sentenceId,
  );
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function handleLookupWord(payload: {
  word: string;
  sentence: string;
  sentenceId?: string;
  anchor: HTMLElement;
}) {
  aiStore.noteAction('lookup_word', payload.word, {
    ...(payload.sentenceId ? { sentenceId: payload.sentenceId } : {}),
  });
  const q = currentQuestion.value;
  trackLearning('reading.vocab_looked_up', readingRefs(q), {
    word: payload.word,
    timing: q?.isChecked ? 'after_answer' : 'before_answer',
  });
  return lookup(payload.word, payload.sentence, undefined, payload.anchor);
}

async function waitForPendingDrafts() {
  const pending = Array.from(draftQueues.values());
  if (pending.length) await Promise.allSettled(pending);
}

const { vocabPopover, saving, lookup, saveWord, closeVocab, reportCorrection } = usePracticeVocab(
  () => {
    const data = attemptData.value;
    if (!data) return null;
    const q = currentQuestion.value ?? data.questions[0] ?? null;
    return {
      ...data.attempt,
      ...(q ? { itemId: q.itemId, skillId: q.skillId } : {}),
      materialFingerprint: data.material.materialId,
    };
  },
  statusToast,
);

async function checkWholeMaterial() {
  const data = attemptData.value;
  if (!data || !data.questions.length || isCheckBusy.value) return;
  if (data.questions.every((q) => q.isChecked)) return;
  const targetAttemptId = data.attempt.attemptId;
  const run = ++checkRun;
  isCheckBusy.value = true;
  try {
    await waitForPendingDrafts();
    if (attemptData.value?.attempt.attemptId !== targetAttemptId) return;
    const missing = data.questions.filter((q) => !q.draftAnswer);
    if (missing.length > 0) {
      const nums = missing.map((q) => q.printedNo).join('、');
      statusToast.value = `第 ${nums} 题未答`;
      return;
    }
    const answers: Record<string, string> = {};
    for (const q of data.questions) {
      if (q.draftAnswer) answers[q.itemId] = q.draftAnswer;
    }
    const res = await apiRequest<{ results: ReadingCheckResult[] }>(
      `/api/attempts/${targetAttemptId}/reading/check`,
      {
        method: 'POST',
        body: JSON.stringify({
          materialId: data.material.materialId,
          answers,
          actionId: makeActionId('reading-check'),
        }),
      },
    );
    if (attemptData.value?.attempt.attemptId !== targetAttemptId) return;
    const results = res.results ?? [];
    let correctCount = 0;
    for (const result of results) {
      const targetQ = data.questions.find((item) => item.itemId === result.itemId);
      if (!targetQ) continue;
      const wasChecked = targetQ.isChecked;
      applyCheckResult(targetQ, result);
      if (targetQ.isCorrect) correctCount++;
      if (!wasChecked) {
        trackLearning('reading.choice_submitted', readingRefs(targetQ), {
          result: targetQ.isCorrect ? 'correct' : 'wrong',
        });
      }
    }
    aiStore.noteAction('check_material', data.material.materialId, {
      checked: String(results.length), correct: String(correctCount),
    });
    statusToast.value = `已核对整篇：答对 ${correctCount}/${data.questions.length} 题。点题号旁解析图标看依据，点选项可订正。`;
    await sceneCtl.notifyUserInteraction();
  } catch (err) {
    if (attemptData.value?.attempt.attemptId === targetAttemptId) {
      statusToast.value = err instanceof Error ? err.message : '核对请求失败';
    }
  } finally {
    if (run === checkRun) isCheckBusy.value = false;
  }
}

const hasWrongChecked = computed(() =>
  allQuestions.value.some((q) => q.isChecked && q.isCorrect === false),
);
const allChecked = computed(
  () => allQuestions.value.length > 0 && allQuestions.value.every((q) => q.isChecked),
);

function confirmRestartAttempt() {
  if (!selectedFixture.value) return;
  const hasUncheckedDraft = allQuestions.value.some((q) => Boolean(q.draftAnswer) && !q.isChecked);
  if (hasUncheckedDraft && typeof window !== 'undefined') {
    const ok = window.confirm('当前有尚未核对的作答，确定清空并再做一遍吗？');
    if (!ok) return;
  }
  void loadOrStartAttempt(selectedFixture.value, true);
}

function jumpToCarefulTarget(target: 'questions' | 'passage') {
  const selector = target === 'questions' ? '[data-question-id]' : '[data-paragraph-id]';
  const el = document.querySelector<HTMLElement>(selector);
  el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const GUIDANCE_SOURCE_LABELS: Record<GuidanceSourceKind, string> = {
  official_human_reviewed: '人工复核解析',
  system_authored_unreviewed: '系统编写解析 · 未经人工复核',
  ai_candidate: 'AI 候选解析 · 未审核',
  user_personal: '我的个人版本 · 未审核',
};

function guidanceSourceLabel(source: GuidanceSourceKind): string {
  return GUIDANCE_SOURCE_LABELS[source] ?? source;
}

function guidanceVersionTime(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function activeGuidance(): GuidanceView | null {
  return guidanceData.value?.active ?? null;
}

function guidanceEffectLine(): string {
  const effect = effectData.value;
  if (!effect) return '';
  const pre = `${effect.pre.independentCorrect}/${effect.pre.independentTotal}`;
  const post = `${effect.post.independentCorrect}/${effect.post.independentTotal}`;
  if (effect.status === 'insufficient_sample') {
    return `效果验证：待后续新材料验证（干预前 ${pre}，干预后 ${post}）。${effect.note}`;
  }
  const delta =
    effect.rateDelta === null
      ? ''
      : `，独立首答正确率变化 ${effect.rateDelta >= 0 ? '+' : ''}${Math.round(effect.rateDelta * 100)}%`;
  return `效果验证：干预前 ${pre} → 干预后新材料 ${post}${delta}。${effect.note}`;
}

async function loadGuidance() {
  const q = currentQuestion.value;
  const attemptId = attemptData.value?.attempt.attemptId;
  if (!q || !attemptId || q.itemId.startsWith('FIXTURE-')) {
    guidanceData.value = null;
    effectData.value = null;
    return;
  }
  const seq = ++guidanceSeq;
  guidanceLoading.value = true;
  guidanceError.value = '';
  try {
    const res = await getItemGuidance(q.itemId, attemptId);
    if (seq !== guidanceSeq) return;
    guidanceData.value = res;
    if (res.unlocked) {
      try {
        const effect = await getGuidanceEffect(q.itemId, attemptId);
        if (seq === guidanceSeq) effectData.value = effect;
      } catch {
        if (seq === guidanceSeq) effectData.value = null;
      }
    } else {
      effectData.value = null;
    }
  } catch (err) {
    if (seq !== guidanceSeq) return;
    guidanceData.value = null;
    effectData.value = null;
    guidanceError.value = err instanceof Error ? err.message : '个性化讲解版本加载失败';
  } finally {
    if (seq === guidanceSeq) guidanceLoading.value = false;
  }
}

function openGuidanceEditor() {
  const active = activeGuidance();
  const q = currentQuestion.value;
  personalExplanation.value =
    active?.explanation ??
    q?.hint?.revealed?.reviewedExplanationZh ??
    '';
  personalParaphrases.value = (active?.paraphrases ?? []).map((p) => ({
    phrase: p.phrase,
    equivalent: p.equivalent,
    note: p.note ?? '',
  }));
  guidanceEditorOpen.value = true;
  guidanceError.value = '';
}

function addParaphraseRow() {
  if (personalParaphrases.value.length >= 6) return;
  personalParaphrases.value = [...personalParaphrases.value, { phrase: '', equivalent: '', note: '' }];
}

function removeParaphraseRow(index: number) {
  personalParaphrases.value = personalParaphrases.value.filter((_, idx) => idx !== index);
}

async function saveGuidance() {
  const q = currentQuestion.value;
  const attemptId = attemptData.value?.attempt.attemptId;
  if (!q || !attemptId || guidanceBusy.value) return;
  const explanationMd = personalExplanation.value.trim();
  if (!explanationMd) {
    guidanceError.value = '请填写个人讲解内容。';
    return;
  }
  guidanceBusy.value = 'save';
  guidanceError.value = '';
  guidanceNotice.value = '';
  try {
    await savePersonalGuidance(q.itemId, {
      attemptId,
      actionId: makeActionId('guidance-save'),
      explanationMd,
      paraphrases: personalParaphrases.value
        .filter((p) => p.phrase.trim() && p.equivalent.trim())
        .map((p) => ({
          phrase: p.phrase.trim(),
          equivalent: p.equivalent.trim(),
          note: p.note.trim(),
        })),
    });
    guidanceEditorOpen.value = false;
    guidanceNotice.value = '已保存我的个人讲解版本（仅本人可见、未审核，可随时回退）。';
    await loadGuidance();
  } catch (err) {
    guidanceError.value = err instanceof Error ? err.message : '保存个人讲解版本失败';
  } finally {
    guidanceBusy.value = '';
  }
}

async function rollbackGuidance(targetGuidanceId?: string) {
  const q = currentQuestion.value;
  const attemptId = attemptData.value?.attempt.attemptId;
  if (!q || !attemptId || guidanceBusy.value) return;
  guidanceBusy.value = targetGuidanceId ? `restore-${targetGuidanceId}` : 'rollback';
  guidanceError.value = '';
  guidanceNotice.value = '';
  try {
    await rollbackItemGuidance(q.itemId, {
      attemptId,
      actionId: makeActionId('guidance-rollback'),
      ...(targetGuidanceId ? { targetGuidanceId } : {}),
    });
    guidanceNotice.value = targetGuidanceId
      ? '已恢复所选个人讲解版本。'
      : '已回退到公共讲解版本（停用本人个人版本）。';
    await loadGuidance();
  } catch (err) {
    guidanceError.value = err instanceof Error ? err.message : '回退讲解版本失败';
  } finally {
    guidanceBusy.value = '';
  }
}

async function sendGuidanceFeedback(helpful: boolean) {
  const active = activeGuidance();
  const attemptId = attemptData.value?.attempt.attemptId;
  if (!active || !attemptId || guidanceBusy.value) return;
  guidanceBusy.value = helpful ? 'feedback-up' : 'feedback-down';
  guidanceError.value = '';
  guidanceNotice.value = '';
  try {
    await submitGuidanceFeedback(active.guidanceId, {
      attemptId,
      actionId: makeActionId('guidance-feedback'),
      helpful,
      ...(feedbackReason.value.trim() ? { reason: feedbackReason.value.trim().slice(0, 200) } : {}),
    });
    feedbackReason.value = '';
    guidanceNotice.value = '反馈已记录，将只用于后续新材料独立首答效果验证。';
    try {
      effectData.value = await getGuidanceEffect(currentQuestion.value?.itemId ?? '', attemptId);
    } catch {
      // Effect refresh is best-effort.
    }
  } catch (err) {
    guidanceError.value = err instanceof Error ? err.message : '提交反馈失败';
  } finally {
    guidanceBusy.value = '';
  }
}

function getReadingContext(): Partial<AiClientContext> {
  const data = attemptData.value;
  const q = currentQuestion.value;
  const paragraphIds = allParagraphs.value.map((p) => p.id).slice(0, 60);
  const sentenceIds = allParagraphs.value
    .flatMap((p) => p.sentences.map((s) => s.id))
    .slice(0, 120);
  const itemIds = allQuestions.value.map((item) => item.itemId).slice(0, 60);
  const context: Partial<AiClientContext> = {
    ...(data ? { paperId: data.attempt.paperId, materialId: data.material.materialId, attemptId: data.attempt.attemptId } : {}),
    ...(q ? { itemId: q.itemId } : {}),
    visibleAnchors: { paragraphIds, sentenceIds, itemIds },
  };
  const lasso = activeLasso.value;
  if (lasso) {
    context.lasso = {
      kind: lasso.kind,
      anchorBlockId: lasso.anchorBlockId,
      ...(lasso.itemId ? { itemId: lasso.itemId } : {}),
      ...(lasso.optionKey ? { optionKey: lasso.optionKey } : {}),
    };
    context.selection = {
      text: lasso.text.slice(0, 2000),
      ...(lasso.itemId ? { itemId: lasso.itemId } : {}),
      ...(lasso.sentenceId ? { sentenceId: lasso.sentenceId } : {}),
    };
  }
  return context;
}

function resolveSceneItem(itemId: string): SceneRealItem | null {
  const q = allQuestions.value.find((item) => item.itemId === itemId);
  if (!q) return null;
  return {
    itemId: q.itemId,
    printedNo: q.printedNo ?? null,
    stem: q.stem ?? '',
    options: (q.options ?? []).map((opt) => ({ key: opt.key, text: opt.text })),
    correctAnswer: q.correctAnswer ?? q.hint?.revealed?.answer ?? null,
  };
}

function findSentenceIdForAnchor(scene: AiTeachingScene): string | undefined {
  const anchors = scene.steps.flatMap((step) => {
    const list: Array<NonNullable<typeof step.focusAnchor>> = [];
    if (step.focusAnchor) list.push(step.focusAnchor);
    for (const overlay of step.overlays) {
      if (overlay.op === 'connect_arrow') {
        list.push(overlay.from, overlay.to);
      } else if (overlay.op !== 'audio_cue_mark') {
        list.push(overlay.anchor);
      }
    }
    return list;
  });
  for (const anchor of anchors) {
    if ((anchor.kind === 'sentence' || anchor.kind === 'text_span') && anchor.sentenceId) {
      return anchor.sentenceId;
    }
  }
  for (const anchor of anchors) {
    if (anchor.kind === 'text_span' && anchor.quote) {
      const quote = anchor.quote.toLowerCase();
      const match = Array.from(document.querySelectorAll<HTMLElement>('[data-sent-id]')).find((el) =>
        (el.textContent ?? '').toLowerCase().includes(quote),
      );
      if (match?.dataset.sentId) return match.dataset.sentId;
    }
  }
  for (const anchor of anchors) {
    if (anchor.kind === 'paragraph' && anchor.paragraphId) {
      const para = allParagraphs.value.find((p) => p.id === anchor.paragraphId);
      if (para?.sentences[0]?.id) return para.sentences[0].id;
    }
  }
  return undefined;
}

function findItemIdForAnchor(scene: AiTeachingScene): string | undefined {
  if (scene.target.itemId) return scene.target.itemId;
  for (const step of scene.steps) {
    for (const overlay of step.overlays) {
      if (overlay.op === 'connect_arrow') {
        if (overlay.from.itemId) return overlay.from.itemId;
        if (overlay.to.itemId) return overlay.to.itemId;
      } else if (overlay.op !== 'audio_cue_mark' && overlay.anchor.itemId) {
        return overlay.anchor.itemId;
      }
    }
    if (step.crossPageFallback?.pinItemId) return step.crossPageFallback.pinItemId;
  }
  return undefined;
}

async function ensureSceneAnchor(scene: AiTeachingScene): Promise<{ mode: string; found: boolean }> {
  const crossPage = scene.steps.some((step) => Boolean(step.crossPageFallback));
  let mode = crossPage ? 'cross_page_pinned_bar' : 'same_page';
  const sentenceId = findSentenceIdForAnchor(scene);
  if (sentenceId) {
    await scrollToSentence(sentenceId);
    await nextTick();
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
      else resolve();
    });
    const el = Array.from(document.querySelectorAll<HTMLElement>('[data-sent-id]')).find(
      (node) => node.dataset.sentId === sentenceId,
    );
    if (el) return { mode, found: true };
  }
  const itemId = findItemIdForAnchor(scene);
  if (itemId) {
    if (materialMode.value === 'match') {
      await matchPracticeRef.value?.revealQuestion(itemId);
      await nextTick();
      const el = Array.from(document.querySelectorAll<HTMLElement>('[data-question-id]')).find(
        (node) => node.dataset.questionId === itemId,
      );
      if (el) return { mode, found: true };
    } else {
      await nextTick();
      const el = Array.from(document.querySelectorAll<HTMLElement>('[data-question-id]')).find(
        (node) => node.dataset.questionId === itemId,
      );
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return { mode, found: true };
      }
    }
  }
  mode = 'text_fallback';
  return { mode, found: false };
}

function handleReadingClientAction(
  payload: AiClientActionPayload,
): AiClientActionOutcome | Promise<AiClientActionOutcome> {
  return readingCapability.execute(payload);
}

function handleSceneDockedNotes(notes: string[]): void {
  sceneCtl.dockedNotes.value = notes;
}

async function showDeferredScene() {
  const result = await sceneCtl.showDeferred();
  if (result?.notice) sceneStatusHint.value = result.notice;
}

async function exitScene() {
  await sceneCtl.exitScene({ restore: true });
}

function toggleLasso() {
  lassoMode.value = !lassoMode.value;
  if (lassoMode.value) {
    activeLasso.value = null;
    lassoOnboarding.startIfFirst();
  }
}

async function handleLassoSelect(payload: PaperLassoSelection) {
  lassoMode.value = false;
  lassoOnboarding.dismiss();
  activeLasso.value = payload;
  aiStore.noteAction('lasso_select', payload.anchorBlockId, { kind: payload.kind });
  drawerOpen.value = true;
  await nextTick();
  await aiPanelRef.value?.askLasso(payload.text, {
    lasso: {
      kind: payload.kind,
      anchorBlockId: payload.anchorBlockId,
      ...(payload.itemId ? { itemId: payload.itemId } : {}),
      ...(payload.optionKey ? { optionKey: payload.optionKey } : {}),
    },
    selection: {
      text: payload.text.slice(0, 2000),
      ...(payload.itemId ? { itemId: payload.itemId } : {}),
      ...(payload.sentenceId ? { sentenceId: payload.sentenceId } : {}),
    },
  });
}

watch(
  () => [
    drawerOpen.value,
    currentQuestion.value?.itemId,
    attemptData.value?.attempt.attemptId,
    currentQuestion.value?.isChecked,
    currentQuestion.value?.hint?.revealed ? '1' : '0',
    currentQuestion.value?.hintLevel,
  ],
  () => {
    guidanceError.value = '';
    guidanceNotice.value = '';
    guidanceEditorOpen.value = false;
    feedbackReason.value = '';
    effectData.value = null;
    if (drawerOpen.value && currentQuestion.value && !currentQuestion.value.itemId.startsWith('FIXTURE-')) {
      void loadGuidance();
    } else {
      guidanceData.value = null;
    }
  },
);
</script>

<template>
  <div class="paper-shell reading-shell" :class="`is-${displayMode}`">
    <header class="paper-bar reading-topbar">
      <div class="paper-bar-main reading-topbar-left">
        <h1 class="paper-title">{{ displayMode === 'match' ? '段落匹配' : '仔细阅读' }}</h1>
        <select
          v-model="selectedFixture"
          class="field reading-select"
          aria-label="选择阅读材料"
          @change="onManualFixtureSelect"
        >
          <option v-if="!selectedFixture" disabled value="">加载中…</option>
          <optgroup
            v-if="openRouteReadings.length"
            :label="routeMode === 'match' ? '2025 年真题 · 段落匹配' : '2025 年真题 · 仔细阅读'"
          >
            <option
              v-for="m in openRouteReadings"
              :key="readingOptionValue(m)"
              :value="readingOptionValue(m)"
            >
              {{ paperOption(m.label, m.title) }}
            </option>
          </optgroup>
          <optgroup label="练习示例">
            <option v-for="f in fixtureOptions" :key="f.value" :value="f.value">
              {{ f.label }}
            </option>
          </optgroup>
        </select>
      </div>
      <div class="paper-bar-actions reading-topbar-right">
        <button
          v-if="attemptData"
          type="button"
          class="btn-muted reading-lasso-btn"
          :class="{ 'is-active': lassoMode }"
          :aria-pressed="lassoMode"
          data-ai-lasso-toggle
          @click="toggleLasso"
        >
          <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
          圈问
        </button>
        <button
          v-if="deferredScene"
          type="button"
          class="btn-muted reading-ai-ready-pill"
          data-ai-scene-ready
          @click="showDeferredScene"
        >
          <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
          AI 讲解已暂缓 · 停笔后展示
        </button>
        <button
          v-if="attemptData && materialMode === 'careful' && !isLandscape"
          type="button"
          class="btn-muted reading-jump-btn"
          @click="jumpToCarefulTarget('questions')"
        >
          去答题
        </button>
        <button
          v-if="attemptData"
          type="button"
          class="btn-muted"
          :aria-pressed="readingFocused"
          data-practice-focus-toggle
          @click="toggleReadingFocus"
        >
          专注
        </button>
        <PracticeTimer v-if="attemptData" :attempt-id="attemptData.attempt.attemptId" />
        <button
          type="button"
          class="btn-muted reading-reload"
          aria-label="再做一遍"
          title="再做一遍"
          :disabled="!selectedFixture"
          @click="confirmRestartAttempt"
        >
          <RotateCcw class="h-3.5 w-3.5" aria-hidden="true" />
          <span>再做一遍</span>
        </button>
        <ThemeToggle compact surface="paper" />
      </div>
    </header>

    <div v-if="statusToast" class="reading-toast" role="status">
      <span>{{ statusToast }}</span>
      <div class="flex shrink-0 items-center gap-2">
        <RouterLink
          v-if="allChecked && hasWrongChecked"
          to="/mistakes"
          class="font-semibold text-indigo-700 underline"
          data-reading-review-mistakes
        >
          看错题
        </RouterLink>
        <button
          v-if="allChecked && canNextReading"
          type="button"
          class="font-semibold underline"
          @click="goAdjacentReading(1)"
        >
          下一篇
        </button>
        <button type="button" class="underline" @click="statusToast = ''">关闭</button>
      </div>
    </div>

    <template v-if="attemptData && currentQuestion">
      <Transition name="reading-material-fade" mode="out-in">
      <ParagraphMatchPractice
        v-if="materialMode === 'match'"
        ref="matchPracticeRef"
        :attempt-id="attemptData.attempt.attemptId"
        :material-id="attemptData.material.materialId"
        :paragraphs="allParagraphs"
        :questions="allQuestions"
        :active-index="activeQuestionIndex"
        :active-question="currentQuestion"
        :keyword-matches="currentMatches"
        :active-match-index="activeMatchIndex"
        :evidence-sentence-ids="currentEvidenceSentenceIds"
        :user-underlines="userUnderlines"
        :unsure-item-ids="unsureByItem"
        :is-hint-busy="isHintBusy"
        :is-check-busy="isCheckBusy"
        :check-disabled="checkDisabled"
        :check-label="checkLabel"
        :ai-scene="activeScene"
        :ai-step-no="sceneStepNo"
        @docked-notes="handleSceneDockedNotes"
        :lasso-active="lassoMode"
        @lasso-select="handleLassoSelect"
        @choose="chooseFor"
        @focus-question="focusQuestion"
        @step-question="stepQuestion"
        @hint="openHint"
        @explain="openQuestionAnalysis"
        @lookup-word="handleLookupWord"
        @toggle-unsure="toggleUnsure"
        @check="checkWholeMaterial"
      />
      <CarefulReadingPractice
        v-else
        ref="carefulPracticeRef"
        :attempt-id="attemptData.attempt.attemptId"
        :material-id="attemptData.material.materialId"
        :material-title="attemptData.material.title"
        :paragraphs="allParagraphs"
        :questions="allQuestions"
        :active-question-id="currentQuestion.itemId"
        :two-column="isLandscape"
        :keyword-matches="currentMatches"
        :active-match-index="activeMatchIndex"
        :evidence-sentence-ids="currentEvidenceSentenceIds"
        :user-underlines="userUnderlines"
        :unsure-item-ids="unsureByItem"
        :is-hint-busy="isHintBusy"
        :is-check-busy="isCheckBusy"
        :check-disabled="checkDisabled"
        :check-label="checkLabel"
        :can-prev-reading="canPrevReading"
        :can-next-reading="canNextReading"
        :ai-scene="activeScene"
        :ai-step-no="sceneStepNo"
        @docked-notes="handleSceneDockedNotes"
        :lasso-active="lassoMode"
        @lasso-select="handleLassoSelect"
        @prev-reading="goAdjacentReading(-1)"
        @next-reading="goAdjacentReading(1)"
        @choose="chooseFor"
        @focus-question="focusQuestion"
        @hint="openHint"
        @explain="openQuestionAnalysis"
        @lookup-word="handleLookupWord"
        @toggle-unsure="toggleUnsure"
        @check="checkWholeMaterial"
      />
      </Transition>

      <AiSceneDock
        v-if="activeScene"
        :scene="activeScene"
        :step-no="sceneStepNo"
        :resolve-item="resolveSceneItem"
        :chat-query="sceneChatQuery"
        :status-hint="sceneStatusHint"
        :playing="scenePlaying"
        :wait-for-user="sceneWaitingForUser"
        :docked-notes="sceneDockedNotes"
        @update:step-no="sceneCtl.goToStep($event)"
        @toggle-play="scenePlaying ? sceneCtl.pause() : sceneCtl.resume()"
        @replay="sceneCtl.replay()"
        @confirm-wait="sceneCtl.confirmWaitForUser()"
        @exit="exitScene"
      />

      <PracticeDrawer v-model="drawerOpen" title="提示与讲解">
        <div v-if="currentQuestion" class="space-y-3 text-sm">
          <div class="rounded-lg border border-stone-200 bg-paper p-3">
            <div class="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs text-stone-500">
              <span>
                第 {{ currentQuestion.printedNo }} 题 ·
                {{ studyTitle(currentTypeSpec?.displayName ?? '') }}
              </span>
              <span v-if="!currentQuestion.allowTranslation" class="font-medium text-amber-700">
                免翻译定位训练
              </span>
            </div>
            <p class="paper-serif text-base font-medium leading-7 text-stone-900">
              <span
                v-for="(p, idx) in highlightedStemParts"
                :key="idx"
                :class="p.highlight ? 'kw-hit font-bold' : ''"
                >{{ p.text }}</span
              >
            </p>
          </div>

          <div class="space-y-2 rounded-lg border border-amber-200 bg-amber-50/60 p-3">
            <button
              type="button"
              class="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-amber-400 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-950 hover:bg-amber-100 disabled:opacity-50"
              :disabled="
                isHintBusy || currentQuestion.hintLevel >= currentMaxHintLevel || currentQuestion.isChecked
              "
              @click="requestNextHint()"
            >
              <Lightbulb class="h-4 w-4 text-amber-600" />
              <span>
                {{ nextHintButtonLabel }}
                <template v-if="!currentQuestion.isChecked">
                  （{{ currentQuestion.hintLevel }}/{{ currentMaxHintLevel }}）
                </template>
              </span>
            </button>

            <div
              v-if="currentQuestion.hint?.zeroHitNotice"
              class="rounded-lg border border-amber-200 bg-paper p-2.5 text-xs text-amber-900"
            >
              <div class="font-semibold">{{ currentQuestion.hint.zeroHitNotice }}</div>
              <p v-if="currentQuestion.hint.zeroHitExclusionTip" class="mt-1">
                排除方向：{{ currentQuestion.hint.zeroHitExclusionTip }}
              </p>
            </div>

            <div
              v-if="currentQuestion.hintLevel >= 2"
              class="flex flex-wrap items-center gap-1.5 text-xs"
            >
              <span class="rounded bg-amber-100 px-2 py-0.5 font-medium text-amber-900">
                全文原词命中：{{ currentMatches.length }} 处
              </span>
              <template v-if="currentMatches.length > 0">
                <button
                  type="button"
                  class="rounded border border-stone-300 bg-paper px-2 py-0.5 text-stone-700 hover:bg-stone-50"
                  @click="jumpMatch(-1)"
                >
                  上一个命中
                </button>
                <button
                  type="button"
                  class="rounded border border-stone-300 bg-paper px-2 py-0.5 text-stone-700 hover:bg-stone-50"
                  @click="jumpMatch(1)"
                >
                  下一个命中
                </button>
              </template>
            </div>
          </div>

          <div
            v-if="
              !currentQuestion.hint?.revealed &&
              (currentQuestion.hint?.paraphrases?.length ?? 0) > 0
            "
            class="space-y-2 rounded-xl border border-amber-200 bg-amber-50/60 p-3"
            data-testid="reading-paraphrases"
          >
            <div class="text-sm font-bold text-amber-900">同义替换</div>
            <div
              v-for="(item, idx) in currentQuestion.hint?.paraphrases ?? []"
              :key="idx"
              class="rounded-lg border border-amber-200 bg-paper p-2"
              data-paraphrase-item
            >
              <div class="flex flex-wrap items-center gap-1 text-xs font-semibold text-stone-900">
                <span>{{ item.phrase }}</span>
                <span class="text-amber-600" aria-hidden="true">≈</span>
                <span>{{ item.equivalent }}</span>
              </div>
              <p v-if="item.note" class="mt-1 text-xs leading-5 text-stone-600">
                {{ item.note }}
              </p>
            </div>
          </div>

          <div
            v-if="currentQuestion.hint?.revealed"
            class="space-y-2.5 rounded-xl border border-stone-200 bg-paper p-3.5"
            :data-local-analysis-item="currentQuestion.itemId"
            :data-revealed-answer="currentQuestion.hint.revealed.answer"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="text-sm font-bold text-stone-900">
                第 {{ currentQuestion.printedNo }} 题 · 本地解析
              </div>
              <span class="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-bold text-emerald-900">
                正确项：{{ currentQuestion.hint.revealed.answer }}
              </span>
            </div>
            <div class="text-xs text-stone-600">
              依据位置：{{ currentQuestion.hint.revealed.evidenceLocationLabel }}
            </div>

            <button
              type="button"
              class="paper-serif w-full rounded-lg border border-amber-200 bg-amber-50/70 p-2.5 text-left text-sm text-amber-950 hover:bg-amber-50"
              @click="
                scrollToSentence(
                  currentQuestion.hint.revealed.evidenceSentenceIds[0],
                  currentQuestion.itemId,
                )
              "
            >
              “{{ currentQuestion.hint.revealed.evidenceExcerpt }}”
              <span class="mt-1 block font-sans text-[11px] text-amber-700">点击跳到原文依据句</span>
            </button>

            <p
              v-if="currentQuestion.hint.revealed.reviewedExplanationZh"
              class="rounded-lg bg-paper p-2.5 text-xs leading-6 text-stone-800"
              data-testid="reading-reviewed-explanation"
            >
              {{ currentQuestion.hint.revealed.reviewedExplanationZh }}
            </p>

            <button
              type="button"
              class="text-xs font-medium text-stone-600 underline hover:text-stone-900"
              @click="showExclusionReasons = !showExclusionReasons"
            >
              {{ showExclusionReasons ? '收起选项分析' : '查看选项分析' }}
            </button>

            <div
              v-if="showExclusionReasons"
              class="space-y-1.5 pt-0.5 text-xs"
              data-testid="reading-options-analysis"
            >
              <div
                v-for="opt in currentQuestion.hint.revealed.optionsAnalysis"
                :key="opt.key"
                class="rounded-lg border border-stone-200 bg-paper p-2"
                :data-option-analysis="opt.key"
              >
                <div class="font-semibold text-stone-900">{{ opt.key }}. {{ opt.text }}</div>
                <p class="mt-0.5 text-stone-600">{{ opt.analysisZh }}</p>
              </div>
            </div>
          </div>

          <div
            v-if="currentQuestion && !currentQuestion.itemId.startsWith('FIXTURE-')"
            class="reading-guidance"
            data-reading-guidance
          >
            <header class="reading-guidance-head">
              <span class="reading-guidance-title">个性化教学版本</span>
              <button
                type="button"
                class="btn-muted reading-guidance-refresh"
                :disabled="guidanceLoading"
                data-guidance-refresh
                @click="loadGuidance"
              >
                刷新
              </button>
            </header>
            <p v-if="guidanceLoading" class="reading-guidance-hint">正在读取讲解版本…</p>
            <p v-else-if="guidanceError" class="reading-guidance-error" role="alert">{{ guidanceError }}</p>
            <template v-else-if="guidanceData">
              <p v-if="!guidanceData.unlocked" class="reading-guidance-hint">
                核对或揭晓本题后可查看讲解版本内容与历史版本；当前只展示版本元数据。
              </p>
              <template v-else>
                <div
                  v-if="guidanceData.active"
                  class="reading-guidance-active"
                  :data-guidance-active="guidanceData.active.guidanceId"
                  :data-guidance-source="guidanceData.active.sourceKind"
                >
                  <div class="reading-guidance-meta">
                    <span class="reading-guidance-source" :class="`is-${guidanceData.active.sourceKind}`">
                      {{ guidanceSourceLabel(guidanceData.active.sourceKind) }}
                    </span>
                    <span class="reading-guidance-time">
                      {{ guidanceVersionTime(guidanceData.active.createdAt) }}
                    </span>
                  </div>
                  <p v-if="guidanceData.active.sourceKind === 'user_personal'" class="reading-guidance-personal-note">
                    个人版本仅本人可见、未审核；不会修改官方真题、标准答案或人工审核状态。
                  </p>
                  <p class="reading-guidance-explanation">{{ guidanceData.active.explanation }}</p>
                  <ul v-if="guidanceData.active.paraphrases?.length" class="reading-guidance-paraphrases">
                    <li v-for="(item, idx) in guidanceData.active.paraphrases" :key="idx">
                      <span>{{ item.phrase }} ≈ {{ item.equivalent }}</span>
                      <span v-if="item.note" class="reading-guidance-note">{{ item.note }}</span>
                    </li>
                  </ul>
                  <div class="reading-guidance-actions">
                    <button type="button" class="btn-muted" data-guidance-edit @click="openGuidanceEditor">
                      编辑/保存个人版本
                    </button>
                    <button
                      v-if="guidanceData.active.sourceKind === 'user_personal'"
                      type="button"
                      class="btn-muted"
                      data-guidance-rollback
                      :disabled="Boolean(guidanceBusy)"
                      @click="rollbackGuidance()"
                    >
                      回退公共版
                    </button>
                    <button
                      type="button"
                      class="btn-muted"
                      data-guidance-feedback-up
                      :disabled="Boolean(guidanceBusy)"
                      @click="sendGuidanceFeedback(true)"
                    >
                      有帮助
                    </button>
                    <button
                      type="button"
                      class="btn-muted"
                      data-guidance-feedback-down
                      :disabled="Boolean(guidanceBusy)"
                      @click="sendGuidanceFeedback(false)"
                    >
                      需改进
                    </button>
                  </div>
                  <input
                    v-model="feedbackReason"
                    class="field reading-guidance-feedback"
                    maxlength="200"
                    placeholder="可选：说明哪里需要改进"
                    aria-label="讲解反馈原因"
                    data-guidance-feedback-reason
                  />
                </div>
                <p v-else class="reading-guidance-hint">当前暂无公共讲解版本。</p>

                <form v-if="guidanceEditorOpen" class="reading-guidance-editor" @submit.prevent="saveGuidance">
                  <label class="reading-guidance-label">
                    个人讲解内容（仅本人可见，未审核）
                    <textarea
                      v-model="personalExplanation"
                      class="field reading-guidance-textarea"
                      rows="4"
                      maxlength="2000"
                      data-guidance-explanation-input
                    ></textarea>
                  </label>
                  <div
                    v-for="(p, idx) in personalParaphrases"
                    :key="idx"
                    class="reading-guidance-paraphrase-row"
                  >
                    <input v-model="p.phrase" class="field" placeholder="原词/短语" aria-label="同义替换原词" />
                    <input v-model="p.equivalent" class="field" placeholder="同义表达" aria-label="同义替换表达" />
                    <input v-model="p.note" class="field" placeholder="说明（可选）" aria-label="同义替换说明" />
                    <button type="button" class="btn-muted" @click="removeParaphraseRow(idx)">移除</button>
                  </div>
                  <div class="reading-guidance-actions">
                    <button
                      type="button"
                      class="btn-muted"
                      :disabled="personalParaphrases.length >= 6"
                      @click="addParaphraseRow"
                    >
                      添加同义替换
                    </button>
                    <button
                      type="submit"
                      class="btn-primary"
                      data-guidance-save
                      :disabled="Boolean(guidanceBusy) || !personalExplanation.trim()"
                    >
                      {{ guidanceBusy === 'save' ? '保存中…' : '保存个人版本' }}
                    </button>
                    <button type="button" class="btn-muted" @click="guidanceEditorOpen = false">取消</button>
                  </div>
                </form>
                <p v-if="guidanceNotice" class="reading-guidance-notice" role="status" data-guidance-notice>
                  {{ guidanceNotice }}
                </p>

                <details v-if="guidanceData.versions.length" class="reading-guidance-versions">
                  <summary>版本历史（{{ guidanceData.versions.length }}）</summary>
                  <ul>
                    <li
                      v-for="version in guidanceData.versions"
                      :key="version.guidanceId"
                      :data-guidance-version="version.guidanceId"
                    >
                      <span class="reading-guidance-source" :class="`is-${version.sourceKind}`">
                        {{ guidanceSourceLabel(version.sourceKind) }}
                      </span>
                      <span v-if="version.isActive" class="reading-guidance-active-tag">当前</span>
                      <span class="reading-guidance-time">{{ guidanceVersionTime(version.createdAt) }}</span>
                      <button
                        v-if="version.sourceKind === 'user_personal' && !version.isActive"
                        type="button"
                        class="btn-muted reading-guidance-restore"
                        :disabled="Boolean(guidanceBusy)"
                        @click="rollbackGuidance(version.guidanceId)"
                      >
                        恢复此版本
                      </button>
                    </li>
                  </ul>
                </details>
                <p v-if="effectData" class="reading-guidance-effect" data-guidance-effect>
                  {{ guidanceEffectLine() }}
                </p>
              </template>
            </template>
          </div>

          <AiTutorPanel
            ref="aiPanelRef"
            title="阅读讲解与追问"
            action-label="生成本题讲解"
            placeholder="追问本题的答案依据"
            persist-key="inkprep.ai.reading.panel"
            :quick-actions="[
              { label: '帮我二选一排除', prompt: '我在这道题的两个选项间很纠结，请不要直接告诉我答案，而是指出最具区分度的 1 条对比线索帮我二选一。' },
              { label: '拆解原文长难句', prompt: '请找出与当前题目最相关的长难句，按「主干—修饰—指代」在卷面或卡片里拆解结构。' },
              { label: '同义替换对照', prompt: '请梳理当前题目题干/选项与原文之间的同义替换词组（若尚未解锁答案请只提示题干定位词）。' },
            ]"
            :get-context="getReadingContext"
            :on-client-action="handleReadingClientAction"
            :chat-query="sceneChatQuery"
          >
            <template #correction>
              <div class="mt-2 flex flex-wrap gap-2">
                <button class="btn-muted" @click="reportCorrection('location_error')">定位有误</button>
                <button class="btn-muted" @click="reportCorrection('paraphrase_missed')">没识别同义替换</button>
                <button class="btn-muted" @click="reportCorrection('misclick')">误选</button>
              </div>
            </template>
          </AiTutorPanel>

          <p class="rounded-lg border border-stone-200 bg-paper px-3 py-2 text-xs text-stone-600">
            点英文词或选项词查词（不耗提示）；手写笔只在纸面留墨迹，不会误选答案。
          </p>
        </div>
      </PracticeDrawer>

      <VocabPopover
        v-if="vocabPopover"
        :entry="vocabPopover"
        :saving="saving"
        @save="saveWord"
        @close="closeVocab"
      />
    </template>
    <LassoDemoOverlay v-if="lassoOnboarding.show.value" />
  </div>
</template>

<style scoped>
.reading-shell {
  min-width: 0;
  max-width: 1220px;
  padding-top: 0.35rem;
  padding-bottom: 0.5rem;
}

.reading-topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin: 0 0 0.4rem;
  padding: 0.22rem 0 0.3rem;
  background: color-mix(in srgb, var(--paper-surface) 96%, transparent);
  backdrop-filter: blur(8px);
}

.reading-lasso-btn,
.reading-ai-ready-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  padding: 0 0.45rem;
  font-size: 0.72rem;
  white-space: nowrap;
}

.reading-lasso-btn {
  color: var(--ai);
  border-color: var(--ai-bd);
}

.reading-lasso-btn.is-active {
  border-color: var(--ai);
  background: var(--ai-soft);
  color: var(--ai);
  box-shadow: inset 0 0 0 1px var(--ai);
}

.reading-ai-ready-pill {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.reading-guidance {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.65rem;
  background: var(--paper-surface);
  font-size: 0.78rem;
  line-height: 1.6;
}

.reading-guidance-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.reading-guidance-title {
  font-weight: 700;
  color: var(--paper-ink);
}

.reading-guidance-refresh {
  min-height: 30px;
  padding: 0 0.45rem;
  font-size: 0.7rem;
}

.reading-guidance-hint {
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.74rem;
}

.reading-guidance-error {
  margin: 0;
  color: var(--wrong);
  font-size: 0.74rem;
}

.reading-guidance-active {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.reading-guidance-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.reading-guidance-source {
  display: inline-flex;
  align-items: center;
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  font-size: 0.68rem;
  font-weight: 600;
}

.reading-guidance-source.is-official_human_reviewed {
  background: var(--correct-bg);
  color: var(--correct);
}

.reading-guidance-source.is-system_authored_unreviewed {
  background: var(--warn-bg);
  color: var(--warn);
}

.reading-guidance-source.is-ai_candidate,
.reading-guidance-source.is-user_personal {
  background: var(--ai-soft);
  color: var(--ai);
}

.reading-guidance-time {
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.reading-guidance-personal-note {
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.7rem;
}

.reading-guidance-explanation {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--paper-ink);
}

.reading-guidance-paraphrases {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.74rem;
}

.reading-guidance-paraphrases li {
  padding: 0.25rem 0.4rem;
  border-radius: 0.35rem;
  background: var(--paper-bg);
}

.reading-guidance-note {
  display: block;
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.reading-guidance-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
}

.reading-guidance-actions button {
  min-height: 32px;
  padding: 0 0.45rem;
  font-size: 0.7rem;
}

.reading-guidance-feedback {
  min-height: 34px;
  width: 100%;
  font-size: 0.74rem;
}

.reading-guidance-editor {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0.5rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.5rem;
  background: var(--paper-bg);
}

.reading-guidance-label {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  color: var(--paper-muted);
  font-size: 0.72rem;
}

.reading-guidance-textarea {
  width: 100%;
  resize: vertical;
  font-size: 0.78rem;
}

.reading-guidance-paraphrase-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr)) auto;
  gap: 0.3rem;
}

.reading-guidance-paraphrase-row input {
  min-height: 32px;
  font-size: 0.72rem;
}

.reading-guidance-notice {
  margin: 0;
  padding: 0.3rem 0.45rem;
  border-left: 2px solid var(--ai);
  background: var(--ai-soft);
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
}

.reading-guidance-versions {
  font-size: 0.72rem;
}

.reading-guidance-versions summary {
  cursor: pointer;
  color: var(--paper-muted);
}

.reading-guidance-versions ul {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin: 0.3rem 0 0;
  padding: 0;
  list-style: none;
}

.reading-guidance-versions li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
  padding: 0.25rem 0.35rem;
  border-radius: 0.35rem;
  background: var(--paper-bg);
}

.reading-guidance-active-tag {
  padding: 0.02rem 0.35rem;
  border-radius: 999px;
  background: var(--select-bg);
  color: var(--select-fg);
  font-size: 0.64rem;
  font-weight: 600;
}

.reading-guidance-restore {
  min-height: 28px;
  margin-left: auto;
  padding: 0 0.4rem;
  font-size: 0.66rem;
}

.reading-guidance-effect {
  margin: 0;
  padding: 0.35rem 0.45rem;
  border-left: 2px solid var(--evidence-bd);
  background: var(--evidence-bg);
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
}

.reading-topbar-left {
  display: flex;
  flex: 1 1 14rem;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
}

.reading-topbar .paper-title {
  flex: none;
  margin: 0;
  font-size: 1.05rem;
  line-height: 1.15;
  white-space: nowrap;
}

.reading-topbar select,
.reading-topbar .field {
  flex: 1 1 11rem;
  min-width: 9rem;
  max-width: min(100%, 24rem);
}

.reading-topbar-right {
  display: flex;
  flex: 0 1 auto;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 0.35rem;
  margin-left: auto;
  min-width: 0;
  max-width: 100%;
}

.reading-reload {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  white-space: nowrap;
}

.reading-toast {
  position: fixed;
  z-index: 82;
  top: auto;
  bottom: calc(140px + env(safe-area-inset-bottom));
  left: 50%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: min(36rem, calc(100vw - 1.5rem));
  margin: 0;
  padding: 0.4rem 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.6rem;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 12px;
  box-shadow: 0 10px 28px -18px rgba(0, 0, 0, 0.38);
  transform: translateX(-50%);
}

.reading-paper-wrap {
  min-width: 0;
  width: 100%;
}

.reading-material-fade-enter-active {
  transition: opacity 180ms ease-out;
}

.reading-material-fade-leave-active {
  transition: opacity 120ms ease-in;
}

.reading-material-fade-enter-from,
.reading-material-fade-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .reading-material-fade-enter-active,
  .reading-material-fade-leave-active {
    transition: none;
  }
}

.reading-paper-wrap :deep(.paper-page) {
  gap: 0.3rem;
}

.reading-paper-wrap :deep(.paper-page__toolbar-wrap) {
  top: 2.75rem;
}

.reading-paper-wrap :deep(.paper-page__toolbar) {
  gap: 0.2rem;
  padding: 0.18rem 0.28rem;
  border-radius: 0.65rem;
  font-size: 11px;
}

.reading-paper-wrap :deep(.paper-page__toolbar button) {
  min-width: 30px;
  min-height: 30px;
}

.reading-paper-wrap :deep(.paper-page__group) {
  padding: 0.08rem;
  border-radius: 0.5rem;
}

.reading-paper-wrap :deep(.paper-page__btn),
.reading-paper-wrap :deep(.paper-page__seg),
.reading-paper-wrap :deep(.paper-page__icon-btn) {
  padding: 0 0.35rem;
}

.reading-paper-wrap :deep(.paper-page__select) {
  min-height: 30px;
  padding: 0 0.35rem;
  font-size: 11px;
}

.reading-paper-wrap :deep(.paper-page__content) {
  padding: 0.6rem 0.75rem;
}

.reading-paper-wrap :deep(.paper-page__status) {
  font-size: 10.5px;
  line-height: 1.25;
}

.reading-paper-wrap :deep(.paper-choice-no) {
  min-width: 30px;
  min-height: 26px;
  padding: 0 0.2rem;
  font-size: calc(var(--rp-font, 14px) * 0.95);
  line-height: 1.1;
}

@media (max-width: 640px) {
  .reading-topbar {
    flex-wrap: wrap;
  }

  .reading-topbar select,
  .reading-topbar .field {
    max-width: 100%;
  }

  .reading-guidance-paraphrase-row {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
