<script setup lang="ts">
import { inStudyScope, paperOption, useOfficialCatalog } from '../api/useOfficialCatalog';
import { useRoute } from 'vue-router';
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
  type CSSProperties,
} from 'vue';
import {
  AlertTriangle,
  BookOpenText,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Keyboard,
  Lightbulb,
  PenTool,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-vue-next';
import { apiRequest, makeActionId } from '../api/client';
import { usePracticeFocusMode } from '../composables/usePracticeFocusMode';
import { usePracticeShortcuts } from '../composables/usePracticeShortcuts';
import AnswerSheet, { type WritingStrokeDelta } from '../components/AnswerSheet.vue';
import PaperIconBtn from '../components/PaperIconBtn.vue';
import PracticeDrawer from '../components/PracticeDrawer.vue';
import PracticeTimer from '../components/PracticeTimer.vue';
import ThemeToggle from '../components/ThemeToggle.vue';
import AiTutorPanel from '../components/ai/AiTutorPanel.vue';
import AiSceneDock from '../components/ai/AiSceneDock.vue';
import AiSceneLayer from '../components/ai/AiSceneLayer.vue';
import WritingDiffContent from '../components/ai/WritingDiffContent.vue';
import WritingAnnotationView from '../components/ai/WritingAnnotationView.vue';
import VisionDraftAssist from '../components/ai/VisionDraftAssist.vue';
import { PAGE_ACTIONS } from '@shared/ai/pageActionConstants';
import type { WritingDiffModel } from '@shared/ai/uiDocument';
import { usePageCapability, validateSceneTarget } from '../composables/usePageCapability';
import { useTeachingSceneController } from '../composables/useTeachingSceneController';
import { consumeQueuedPaperScene, peekQueuedPaperScene, useAiStore } from '../stores/ai';
import { trackLearning } from '../composables/useLearningTracker';
import type { AiClientActionOutcome, AiClientActionPayload } from '../composables/useAiRuntime';
import type { AiClientContext, AiTeachingScene } from '../api/ai';
import { registerNavLeaveFlush } from '../stores/navigation';
import {
  outOfDeviceConsentDecision,
  practiceInkConsentRequest,
  useOutOfDeviceConsent,
} from '../composables/useOutOfDeviceConsent';

const { papers } = useOfficialCatalog();
const paperLabel = (id: string) => papers.value.find((p) => p.paperId === id)?.label ?? '正式真题';
const { requestConsent } = useOutOfDeviceConsent();
const aiStore = useAiStore();
const answerSheetRef = ref<{ isWritingNow?: () => boolean } | null>(null);
let aiDrivingSceneFlag = false;

interface Day3FixturesRes {
  writingBridge: { paperId: string; itemId: string; chinese: string; requiredInfoUnits: string[]; simpleReference: string };
  cetEssay: { paperId: string; itemId: string; prompt: string; requiredPoints: string[]; wordCountMin: number; wordCountMax: number };
}

interface EvalRes {
  evalId: string;
  draftStage?: 'first' | 'second';
  confirmedText?: string;
  aiStatus: 'verified_llm' | 'fallback_unverified';
  fallbackReason?: string;
  requirementsAlignment: Array<{ requirementId: string; label: string; status: string; note: string }>;
  topIssues: Array<{ originalSentence: string; minimalEdit: string; reasonZh: string }>;
  secondDraftGoal: string;
}

interface SubjectiveHydrateEntry {
  draftText: string | null;
  firstDraftFrozen: boolean;
  firstDraftText: string | null;
  firstEval: EvalRes | null;
  secondDraftText: string | null;
  secondEval: EvalRes | null;
}

interface OfficialSubjectiveItem {
  paperId: string;
  itemId: string;
  type: string;
  exam: string;
  title: string;
  promptText: string;
  requiredPoints: string[];
  wordCountMin?: number;
  wordCountMax?: number;
  isFixture: false;
}

const search = new URLSearchParams(location.search);
const previewDemo = import.meta.env.DEV && ['demo', 'debug', 'reserved'].some((key) => search.has(key));
const fixtures = ref<Day3FixturesRes | null>(null);
const officialSubjectiveItems = ref<OfficialSubjectiveItem[]>([]);
const selectedMode = ref('');
const loaded = ref(false);
const WRITING_INPUT_MODE_STORAGE_KEY = 'inkprep_writing_input_mode_v1';

function loadSavedWritingInputMode(): 'handwriting' | 'keyboard' {
  if (typeof window !== 'undefined') {
    try {
      const saved = window.localStorage.getItem(WRITING_INPUT_MODE_STORAGE_KEY);
      if (saved === 'handwriting' || saved === 'keyboard') return saved;
    } catch {
      // Ignore storage errors.
    }
    if (window.innerWidth <= 640) return 'keyboard';
  }
  return 'handwriting';
}

const inputMode = ref<'handwriting' | 'keyboard'>(loadSavedWritingInputMode());

watch(inputMode, (next) => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WRITING_INPUT_MODE_STORAGE_KEY, next);
  } catch {
    // Ignore storage errors.
  }
});
const { isFocused: writingFocused, toggleFocus: toggleWritingFocus, exitFocus: exitWritingFocus } =
  usePracticeFocusMode();
usePracticeShortcuts({
  enabled: () => loaded.value,
  onToggleFocus: toggleWritingFocus,
  onEscape: () => {
    if (confirmOpen.value) {
      closeSubmitConfirm();
      return;
    }
    if (drawerOpen.value) {
      drawerOpen.value = false;
      return;
    }
    if (writingFocused.value) exitWritingFocus();
  },
});
const attemptId = ref('');
const hintStep = ref(0);
const drawerOpen = ref(false);
const drawerMode = ref<'hint' | 'review' | 'ai'>('hint');
const drawerTitle = computed(() =>
  drawerMode.value === 'review' ? '初稿评阅' : drawerMode.value === 'ai' ? 'AI 写作讲解' : '提示与讲解',
);
const firstDraftText = ref('The bridge built last year.');
const secondDraftText = ref('');
function countEnglishWords(text: string): number {
  const matches = text.trim().match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
  return matches ? matches.length : 0;
}
const firstDraftWordCount = computed(() => countEnglishWords(firstDraftText.value));
const secondDraftWordCount = computed(() => countEnglishWords(secondDraftText.value));
const firstDraftSubmitted = ref(false);
const firstEval = ref<EvalRes | null>(null);
const secondEval = ref<EvalRes | null>(null);
const showWritingDiff = ref(false);
const confirmedSource = computed(() =>
  inputMode.value === 'handwriting' ? 'handwriting_confirmed' : 'typed',
);
const toast = ref('');
const submitError = ref('');
function applyVisionDraft(text: string) {
  if (!text.trim() || firstDraftSubmitted.value) return;
  firstDraftText.value = text;
  submitError.value = '';
  toast.value = '已将家庭 Vision 结果填入待核对文本，请核对修改后再确认提交；原手写稿与笔迹不会被改写。';
}
const firstDraftSubmitting = ref(false);
const secondDraftSubmitting = ref(false);
const secondDraftRequestKey = ref('');
const secondDraftRequestId = ref('');
const promptCollapsed = ref(false);
const confirmOpen = ref(false);
const confirmTextareaRef = ref<HTMLTextAreaElement | null>(null);
const paperWrapRef = ref<HTMLElement | null>(null);
const paperHeight = ref<number | null>(null);
const paperStyle = computed<CSSProperties | undefined>(() =>
  paperHeight.value === null
    ? undefined
    : ({ '--paper-writing-avail-height': `${paperHeight.value}px` } as CSSProperties),
);
let measureRaf: number | null = null;
const PAPER_SINGLE_PAGE_MAX = 2400;
const PAPER_BOTTOM_RESERVE = 76;
/** Reserved for PaperPage's toolbar/status and AnswerSheet's page/add-page row. */
const PAPER_SHEET_CHROME = 126;
let draftDebounceTimer: number | null = null;
let strokeSyncChain: Promise<void> = Promise.resolve();
const pendingInkChanges: WritingStrokeDelta[] = [];
const inkConsentPending = ref(false);
let inkConsentPromise: Promise<boolean> | null = null;
const storedInkConsent = computed(() => outOfDeviceConsentDecision('practice_ink'));
const inkConsentState = computed(() =>
  inkConsentPending.value ? 'pending' : storedInkConsent.value,
);

async function ensurePracticeInkConsent(): Promise<boolean> {
  const decision = outOfDeviceConsentDecision('practice_ink');
  if (decision === 'granted') return true;
  if (decision === 'declined') return false;
  if (inkConsentPromise) return inkConsentPromise;
  inkConsentPending.value = true;
  inkConsentPromise = requestConsent(practiceInkConsentRequest())
    .then((result) => result === 'accepted')
    .finally(() => {
      inkConsentPending.value = false;
      inkConsentPromise = null;
    });
  return inkConsentPromise;
}

async function requestInkConsentExplicit() {
  inkConsentPending.value = true;
  try {
    await requestConsent(practiceInkConsentRequest(), { forcePrompt: true });
  } finally {
    inkConsentPending.value = false;
  }
}

const official = computed(() => officialSubjectiveItems.value.find((i) => i.itemId === selectedMode.value));
function defaultSampleText() {
  if (official.value) return '';
  return selectedMode.value === 'zh_en'
    ? 'The bridge built last year.'
    : 'I suggest holding a campus music night for students.';
}
const sample = computed(() => {
  if (official.value) return undefined;
  if (selectedMode.value === 'zh_en') return fixtures.value?.writingBridge;
  if (selectedMode.value === 'cet_essay') return fixtures.value?.cetEssay;
  return undefined;
});
const activePaperId = computed(() => official.value?.paperId ?? sample.value?.paperId ?? '');
const activeItemId = computed(() => official.value?.itemId ?? sample.value?.itemId ?? '');
const activeQuestionType = computed(() => official.value?.type ?? selectedMode.value);
const lineSpacing = computed(() => (activeQuestionType.value === 'zh_en' ? 38 : 36));
const minPaperHeight = computed(() => 14 * lineSpacing.value + 52);

const requiredPoints = computed(() =>
  official.value
    ? official.value.requiredPoints ?? []
    : selectedMode.value === 'zh_en'
      ? fixtures.value?.writingBridge.requiredInfoUnits ?? []
      : fixtures.value?.cetEssay.requiredPoints ?? [],
);
const wordRangeText = computed(() => {
  if (official.value?.wordCountMin && official.value?.wordCountMax) {
    return `词数要求：${official.value.wordCountMin}–${official.value.wordCountMax} 词`;
  }
  if (!official.value && selectedMode.value === 'cet_essay' && fixtures.value) {
    return `词数要求：${fixtures.value.cetEssay.wordCountMin}–${fixtures.value.cetEssay.wordCountMax} 词`;
  }
  return '';
});
const promptText = computed(() => {
  if (official.value) return official.value.promptText;
  if (!fixtures.value) return '';
  if (selectedMode.value === 'zh_en') return fixtures.value.writingBridge.chinese;
  if (selectedMode.value === 'cet_essay') return fixtures.value.cetEssay.prompt;
  return '';
});
const hintStepTwo = computed(() =>
  activeQuestionType.value === 'zh_en' || selectedMode.value === 'zh_en'
    ? '先定主谓宾与时态，再补状语和修饰成分，逐条核对信息点是否齐全。'
    : '先列三段提纲：现状/活动内容、具体安排或理由、总结建议，确保覆盖全部要点。',
);

function writingRefs(): Record<string, string | undefined> {
  return {
    ...(attemptId.value ? { attemptId: attemptId.value } : {}),
    ...(activePaperId.value ? { paperId: activePaperId.value } : {}),
    ...(activeItemId.value
      ? {
          itemId: activeItemId.value,
          materialId: activeItemId.value,
          materialFingerprint: `${activePaperId.value}:${activeItemId.value}`,
        }
      : {}),
  };
}

function wordCountOf(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

const writingDiffModel = computed<WritingDiffModel>(() => ({
  kind: 'writing_diff',
  title: '初稿 / 改后对照',
  note: '对照仅作用于手动确认文本与 AI 批注；原手写稿保持不变。',
  items: (firstEval.value?.topIssues ?? []).map((issue) => ({
    original: issue.originalSentence,
    improved: issue.minimalEdit,
    minimalEdit: issue.minimalEdit,
    reasonZh: issue.reasonZh,
  })),
}));

const sceneCtl = useTeachingSceneController({
  autoAdvance: true,
  enterScene: async () => {
    aiDrivingSceneFlag = true;
    try {
      await nextTick();
      if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
      return {
        renderMode: 'text_fallback',
        statusHint: '写作页面以底部讲解卡片对照，不改动你的手写与草稿。',
      };
    } finally {
      aiDrivingSceneFlag = false;
    }
  },
  captureRestorePoint: () => ({
    scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
    drawerOpen: drawerOpen.value,
    drawerMode: drawerMode.value,
  }),
  restorePoint: async (point) => {
    if (typeof window !== 'undefined' && Number.isFinite(Number(point.scrollY))) {
      window.scrollTo({ top: Number(point.scrollY) });
    }
    if (point.drawerOpen === true) {
      drawerMode.value = point.drawerMode === 'review' ? 'review' : 'hint';
      drawerOpen.value = true;
    }
  },
  executePageAction: (payload) => writingCapability.execute(payload),
  isWritingNow: () => answerSheetRef.value?.isWritingNow?.() ?? false,
  onCompleteEvent: (meta, scene, step) => {
    trackLearning(meta.eventType, writingRefs(), {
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

const writingCapability = usePageCapability(
  'writing',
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
      if (!activePaperId.value || !activeItemId.value) {
        return { ok: false, reason: 'ATTEMPT_NOT_LOADED', notice: '写作页尚未载入题目，暂时无法展示讲解。' };
      }
      return validateSceneTarget(scene, {
        paperId: activePaperId.value,
        loadedItemIds: [activeItemId.value],
      });
    },
  },
);

function handleWritingClientAction(
  payload: AiClientActionPayload,
): AiClientActionOutcome | Promise<AiClientActionOutcome> {
  return writingCapability.execute(payload);
}

function handleWritingSceneDockedNotes(notes: string[]): void {
  sceneCtl.dockedNotes.value = notes;
}

async function showDeferredWritingScene() {
  const result = await sceneCtl.showDeferred();
  if (result?.notice) toast.value = result.notice;
}

async function exitWritingScene() {
  await sceneCtl.exitScene({ restore: true });
}

async function tryConsumeQueuedWritingScene() {
  if (!attemptId.value || !activeItemId.value) return;
  const peek = peekQueuedPaperScene();
  if (!peek) return;
  if (peek.target.paperId !== activePaperId.value) return;
  if (peek.target.itemId && peek.target.itemId !== activeItemId.value) return;
  const scene = consumeQueuedPaperScene({ paperId: activePaperId.value });
  if (!scene) return;
  await nextTick();
  const outcome = await writingCapability.execute({
    runId: '',
    actionId: `queued_scene_${scene.sceneId}`,
    action: PAGE_ACTIONS.APPLY_SCENE,
    scene,
    targetRouteEpoch: aiStore.routeEpoch,
  });
  if (outcome.notice) toast.value = outcome.notice;
}

function writingContext(): Partial<AiClientContext> {
  return {
    ...(activePaperId.value ? { paperId: activePaperId.value } : {}),
    ...(activeItemId.value ? { itemId: activeItemId.value } : {}),
    ...(attemptId.value ? { attemptId: attemptId.value } : {}),
    ...(activeItemId.value ? { materialId: activeItemId.value } : {}),
  };
}

const writingChatQuery = computed<Record<string, string>>(() => {
  const query: Record<string, string> = {};
  if (activePaperId.value) query.paperId = activePaperId.value;
  if (activeItemId.value) query.itemId = activeItemId.value;
  if (attemptId.value) query.attemptId = attemptId.value;
  return query;
});

function openAiDrawer() {
  drawerMode.value = 'ai';
  drawerOpen.value = true;
}

async function persistUnsavedFirstDraft() {
  if (!attemptId.value || firstDraftSubmitted.value) return;
  try {
    await apiRequest(`/api/attempts/${attemptId.value}/draft`, {
      method: 'PATCH',
      body: JSON.stringify({
        itemId: activeItemId.value,
        textDraft: firstDraftText.value,
      }),
    });
    trackLearning('writing.draft_saved', writingRefs(), {
      wordCount: wordCountOf(firstDraftText.value),
      source: 'self_edit',
      draftStage: 'first',
    });
  } catch {
    // Ignore if already frozen on server
  }
}

function handleFirstDraftInput() {
  if (firstDraftSubmitted.value) return;
  if (draftDebounceTimer !== null) clearTimeout(draftDebounceTimer);
  draftDebounceTimer = window.setTimeout(() => {
    draftDebounceTimer = null;
    void persistUnsavedFirstDraft();
  }, 300);
}

let loadId = 0;
async function initAttempt(forceNew = false) {
  const version = ++loadId;
  attemptId.value = '';
  sceneCtl.clearWithoutRestore();
  toast.value = '';
  submitError.value = '';
  firstDraftSubmitting.value = false;
  secondDraftSubmitting.value = false;
  secondDraftRequestKey.value = '';
  secondDraftRequestId.value = '';
  if (draftDebounceTimer !== null) {
    clearTimeout(draftDebounceTimer);
    draftDebounceTimer = null;
  }
  hintStep.value = 0;
  drawerOpen.value = false;
  drawerMode.value = 'hint';
  promptCollapsed.value = false;
  confirmOpen.value = false;
  paperHeight.value = null;
  firstDraftSubmitted.value = false;
  firstEval.value = null;
  secondEval.value = null;
  secondDraftText.value = '';
  firstDraftText.value = inputMode.value === 'handwriting' ? '' : defaultSampleText();
  pendingInkChanges.length = 0;
  if (!activePaperId.value || !activeItemId.value) return;

  const key = `inkprep_write_${activePaperId.value}_${activeItemId.value}`;
  const routeAttemptId =
    !forceNew && typeof route.query.attemptId === 'string' && route.query.attemptId.trim()
      ? route.query.attemptId.trim()
      : null;
  let id = forceNew ? null : routeAttemptId ?? localStorage.getItem(key);

  if (id) {
    try {
      const state = await apiRequest<{
        attempt: { attemptId: string };
        subjective?: Record<string, SubjectiveHydrateEntry>;
      }>(`/api/attempts/${id}`);
      if (version !== loadId) return;
      localStorage.setItem(key, state.attempt.attemptId);
      attemptId.value = state.attempt.attemptId;
      const sub = state.subjective?.[activeItemId.value];
      if (sub) {
        if (sub.firstDraftFrozen) {
          firstDraftSubmitted.value = true;
          firstDraftText.value =
            sub.firstDraftText ?? sub.draftText ?? (inputMode.value === 'handwriting' ? '' : defaultSampleText());
          firstEval.value = sub.firstEval;
          secondEval.value = sub.secondEval;
          secondDraftText.value = sub.secondDraftText ?? firstDraftText.value;
          toast.value = '已恢复初稿、评阅与二稿。';
        } else if (sub.draftText !== null) {
          firstDraftText.value = sub.draftText;
        }
      }
      void nextTick().then(() => tryConsumeQueuedWritingScene());
      return;
    } catch {
      // Stale attemptId (e.g. fresh DB): create new attempt below
      id = null;
    }
  }

  if (version !== loadId) return;
  const created = await apiRequest<{ attemptId: string }>('/api/attempts', {
    method: 'POST',
    body: JSON.stringify({
      paperId: activePaperId.value,
      mode: 'practice',
      exam: official.value?.exam ?? 'CET4',
      ...(activeItemId.value ? { scope: { itemId: activeItemId.value } } : {}),
    }),
  });
  if (version !== loadId) return;
  localStorage.setItem(key, created.attemptId);
  attemptId.value = created.attemptId;
  void nextTick().then(() => tryConsumeQueuedWritingScene());
}

function measurePaperHeight() {
  if (inputMode.value !== 'handwriting' || !activeItemId.value || !attemptId.value) {
    paperHeight.value = null;
    return;
  }
  const el = paperWrapRef.value;
  if (!el) {
    paperHeight.value = null;
    return;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) {
    paperHeight.value = null;
    return;
  }
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  const viewportBottom = window.scrollY + viewportHeight;
  const documentTop = rect.top + window.scrollY;
  const totalAvailable = Math.floor(viewportBottom - documentTop - PAPER_BOTTOM_RESERVE);
  const sheetAvailable = totalAvailable - PAPER_SHEET_CHROME;
  paperHeight.value = Math.max(
    minPaperHeight.value,
    Math.min(sheetAvailable, PAPER_SINGLE_PAGE_MAX),
  );
}

function scheduleMeasure() {
  if (typeof requestAnimationFrame !== 'function') {
    measurePaperHeight();
    return;
  }
  if (measureRaf !== null) cancelAnimationFrame(measureRaf);
  measureRaf = requestAnimationFrame(() => {
    measureRaf = null;
    measurePaperHeight();
  });
}

function refreshPaperLayout() {
  void nextTick(measurePaperHeight);
}

function onWindowResize() {
  scheduleMeasure();
}

let unregisterNavFlush: (() => void) | null = null;

async function flushPendingOnLeave() {
  if (draftDebounceTimer !== null) {
    clearTimeout(draftDebounceTimer);
    draftDebounceTimer = null;
  }
  await Promise.all([persistUnsavedFirstDraft(), flushStrokeSync()]);
}

function registerFlush() {
  if (unregisterNavFlush) return;
  unregisterNavFlush = registerNavLeaveFlush('writing', flushPendingOnLeave);
}

function unregisterFlush() {
  if (!unregisterNavFlush) return;
  unregisterNavFlush();
  unregisterNavFlush = null;
}

const route = useRoute();

function queryPaperId(): string {
  const raw = route.query.paperId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function queryItemId(): string {
  const raw = route.query.item;
  return typeof raw === 'string' ? raw.trim() : '';
}

function selectByRoutePaperId(): boolean {
  const pid = queryPaperId();
  const requestedItemId = queryItemId();
  if ((!pid && !requestedItemId) || !officialSubjectiveItems.value.length) return false;
  const match =
    (requestedItemId
      ? officialSubjectiveItems.value.find((item) => item.itemId === requestedItemId)
      : undefined) ??
    (pid
      ? officialSubjectiveItems.value.find((item) => item.paperId === pid && item.type === 'cet_essay') ??
        officialSubjectiveItems.value.find((item) => item.paperId === pid)
      : undefined);
  if (!match) return false;
  if (selectedMode.value !== match.itemId) selectedMode.value = match.itemId;
  return true;
}

onMounted(async () => {
  registerFlush();
  window.addEventListener('resize', onWindowResize);
  window.visualViewport?.addEventListener('resize', onWindowResize);
  const [fx, officialRes] = await Promise.all([
    previewDemo
      ? apiRequest<Day3FixturesRes>('/api/fixtures/day3').catch(() => null)
      : Promise.resolve(null),
    apiRequest<{ items: OfficialSubjectiveItem[] }>('/api/official/subjective-items').catch(() => ({ items: [] })),
  ]);
  fixtures.value = fx;
  officialSubjectiveItems.value = officialRes.items.filter(inStudyScope);
  const queuedScene = peekQueuedPaperScene();
  const queuedItemTarget =
    queuedScene?.target.itemId
      ? officialSubjectiveItems.value.find(
          (item) => item.itemId === queuedScene.target.itemId && item.paperId === queuedScene.target.paperId,
        ) ?? null
      : null;
  if (!queuedItemTarget && selectByRoutePaperId()) {
    loaded.value = true;
    refreshPaperLayout();
    return;
  }
  const firstOfficial =
    queuedItemTarget ??
    officialSubjectiveItems.value.find((item) => item.type === 'cet_essay') ??
    officialSubjectiveItems.value[0];
  selectedMode.value = firstOfficial?.itemId ?? (previewDemo ? 'zh_en' : '');
  loaded.value = true;
  refreshPaperLayout();
});

onActivated(() => {
  registerFlush();
  window.addEventListener('resize', onWindowResize);
  window.visualViewport?.addEventListener('resize', onWindowResize);
  selectByRoutePaperId();
  refreshPaperLayout();
  void nextTick().then(() => tryConsumeQueuedWritingScene());
});

onDeactivated(() => {
  unregisterFlush();
  confirmOpen.value = false;
  drawerOpen.value = false;
  window.removeEventListener('resize', onWindowResize);
  window.visualViewport?.removeEventListener('resize', onWindowResize);
});

onBeforeUnmount(() => {
  unregisterFlush();
  window.removeEventListener('resize', onWindowResize);
  window.visualViewport?.removeEventListener('resize', onWindowResize);
  if (measureRaf !== null) {
    cancelAnimationFrame(measureRaf);
    measureRaf = null;
  }
  if (draftDebounceTimer !== null) {
    clearTimeout(draftDebounceTimer);
    draftDebounceTimer = null;
  }
});

watch(selectedMode, () => {
  void initAttempt(false);
});

watch(
  [inputMode, activeItemId, attemptId, firstDraftSubmitted, promptCollapsed, toast, loaded],
  () => {
    refreshPaperLayout();
  },
);

async function flushStrokeSync() {
  for (;;) {
    const pending = strokeSyncChain;
    await pending.catch(() => {});
    if (pending === strokeSyncChain) return;
  }
}

function queueStrokeSync(changes: WritingStrokeDelta[]) {
  if (!attemptId.value || firstDraftSubmitted.value || changes.length === 0) return;
  const version = loadId;
  const targetAttempt = attemptId.value;
  const targetItem = activeItemId.value;
  const payload = {
    strokes: changes.map((s) => ({
      strokeId: s.strokeId,
      anchorType: 'writing_page',
      anchorId: `${targetItem}:page-${s.pageNo}`,
      tool: s.tool === 'highlighter' ? 'highlighter' : 'pen',
      color: s.color,
      width: s.width,
      points: s.points,
      ...(s.unit ? { unit: s.unit } : {}),
      ...(s.deleted ? { deleted: true } : {}),
    })),
  };
  strokeSyncChain = strokeSyncChain
    .catch(() => {})
    .then(async () => {
      if (version !== loadId || targetAttempt !== attemptId.value || firstDraftSubmitted.value) return;
      try {
        await apiRequest(`/api/attempts/${targetAttempt}/draft`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      } catch {
        // Server rejects stroke edits once frozen or after attempt switch
      }
    });
}

function handleSyncStrokes(changes: WritingStrokeDelta[]) {
  if (!attemptId.value || firstDraftSubmitted.value || changes.length === 0) return;
  const decision = outOfDeviceConsentDecision('practice_ink');
  if (decision === 'granted') {
    queueStrokeSync(changes);
    return;
  }
  if (decision === 'declined') return;
  pendingInkChanges.push(...changes);
  if (!inkConsentPromise) {
    void ensurePracticeInkConsent().then((allowed) => {
      if (!allowed) {
        pendingInkChanges.length = 0;
        return;
      }
      const queued = pendingInkChanges.splice(0);
      if (queued.length) queueStrokeSync(queued);
    });
  }
}

async function submitFirstDraft(fromConfirm = false): Promise<boolean> {
  if (!attemptId.value || !firstDraftText.value.trim() || firstDraftSubmitted.value || firstDraftSubmitting.value) {
    return false;
  }
  submitError.value = '';
  if (draftDebounceTimer !== null) {
    clearTimeout(draftDebounceTimer);
    draftDebounceTimer = null;
  }
  const version = loadId;
  const targetAttempt = attemptId.value;
  const targetItem = activeItemId.value;
  const targetType = activeQuestionType.value;
  const targetInputMode = inputMode.value;
  const confirmedText = firstDraftText.value.trim();
  firstDraftSubmitting.value = true;
  try {
    await flushStrokeSync();
    if (version !== loadId) return false;
    const res = await apiRequest<EvalRes>('/api/tutor/review-draft', {
      method: 'POST',
      body: JSON.stringify({
        attemptId: targetAttempt,
        itemId: targetItem,
        questionType: targetType,
        requestId: makeActionId('first-draft'),
        draftStage: 'first',
        confirmedText,
        inputMode: targetInputMode === 'handwriting' ? 'handwriting_confirmed' : 'typed',
      }),
    });
    if (version !== loadId) return false;
    firstEval.value = res;
    firstDraftSubmitted.value = true;
    if (fromConfirm) confirmOpen.value = false;
    secondDraftText.value = firstDraftText.value;
    trackLearning('writing.draft_saved', writingRefs(), {
      wordCount: wordCountOf(confirmedText),
      source: 'self_edit',
      draftStage: 'first',
      submitted: true,
    });
    await nextTick();
    toast.value = '已评阅，二稿区可订正。';
    return true;
  } catch {
    submitError.value = '提交失败，请检查网络后重试。';
    toast.value = submitError.value;
    return false;
  } finally {
    firstDraftSubmitting.value = false;
  }
}

function openSubmitConfirm() {
  if (inputMode.value !== 'handwriting' || firstDraftSubmitted.value || firstDraftSubmitting.value) return;
  submitError.value = '';
  confirmOpen.value = true;
  void nextTick(() => {
    confirmTextareaRef.value?.focus({ preventScroll: true });
  });
}

function closeSubmitConfirm() {
  if (firstDraftSubmitting.value) return;
  confirmOpen.value = false;
}

async function confirmHandwritingSubmit() {
  if (!firstDraftText.value.trim() || firstDraftSubmitting.value) return;
  const submitted = await submitFirstDraft(true);
  if (submitted) confirmOpen.value = false;
}

function openHintDrawer() {
  drawerMode.value = 'hint';
  drawerOpen.value = true;
}

function openReviewDrawer() {
  if (!firstEval.value) return;
  drawerMode.value = 'review';
  drawerOpen.value = true;
}

async function submitSecondDraft() {
  const trimmed = secondDraftText.value.trim();
  if (!attemptId.value || !trimmed || !firstDraftSubmitted.value || secondDraftSubmitting.value) return;
  const version = loadId;
  const reqKey = `${attemptId.value}|${activeItemId.value}|${trimmed}`;
  if (secondDraftRequestKey.value !== reqKey || !secondDraftRequestId.value) {
    secondDraftRequestKey.value = reqKey;
    secondDraftRequestId.value = makeActionId('second-draft');
  }
  secondDraftSubmitting.value = true;
  try {
    const res = await apiRequest<EvalRes>('/api/tutor/review-draft', {
      method: 'POST',
      body: JSON.stringify({
        attemptId: attemptId.value,
        itemId: activeItemId.value,
        questionType: activeQuestionType.value,
        requestId: secondDraftRequestId.value,
        draftStage: 'second',
        confirmedText: trimmed,
        inputMode: 'typed',
      }),
    });
    if (version !== loadId) return;
    secondEval.value = res;
    secondDraftRequestKey.value = '';
    secondDraftRequestId.value = '';
    trackLearning('writing.draft_saved', writingRefs(), {
      wordCount: wordCountOf(secondDraftText.value),
      source: 'self_edit',
      draftStage: 'second',
    });
    trackLearning('writing.review_feedback_applied', writingRefs(), {
      issueCount: firstEval.value?.topIssues.length ?? 0,
      source: 'self_edit',
      draftStage: 'second',
    });
    await sceneCtl.notifyUserInteraction();
    toast.value = '二稿复核完成。';
  } catch {
    toast.value = '二稿提交失败，请重试。';
  } finally {
    secondDraftSubmitting.value = false;
  }
}
</script>

<template>
  <div
    class="paper-shell writing-shell"
    :class="{ 'is-paper-mode': inputMode === 'handwriting' && !!activeItemId && !!attemptId }"
  >
    <div class="paper-bar">
      <div class="paper-bar-main writing-selection">
        <h1 class="paper-title">写作与翻译</h1>
        <select v-model="selectedMode" class="field" aria-label="选择题型">
          <option v-if="previewDemo" value="zh_en">示例 · 汉译英</option>
          <option v-if="previewDemo" value="cet_essay">示例 · 作文</option>
          <option v-for="item in officialSubjectiveItems" :key="item.itemId" :value="item.itemId">
            {{ paperOption(paperLabel(item.paperId), item.title) }}
          </option>
          <option v-if="!previewDemo && !officialSubjectiveItems.length" value="" disabled>
            暂无可练真题
          </option>
        </select>
        <div class="writing-mode-toggle" role="group" aria-label="作答方式">
          <button
            type="button"
            class="writing-mode-btn"
            :aria-pressed="inputMode === 'handwriting'"
            aria-label="平板手写纸"
            @click="inputMode = 'handwriting'"
          >
            <PenTool class="h-3.5 w-3.5" /> 手写
          </button>
          <button
            type="button"
            class="writing-mode-btn"
            :aria-pressed="inputMode === 'keyboard'"
            aria-label="键盘输入"
            @click="inputMode = 'keyboard'"
          >
            <Keyboard class="h-3.5 w-3.5" /> 键盘
          </button>
        </div>
      </div>

      <div class="paper-bar-actions">
        <button
          v-if="deferredScene"
          type="button"
          class="btn-muted"
          data-ai-scene-ready
          @click="showDeferredWritingScene"
        >
          <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
          AI 讲解已暂缓 · 停笔后展示
        </button>
        <button
          v-if="attemptId"
          type="button"
          class="btn-muted"
          :aria-pressed="writingFocused"
          data-practice-focus-toggle
          @click="toggleWritingFocus"
        >
          专注
        </button>
        <PracticeTimer v-if="attemptId" :attempt-id="attemptId" />
        <PaperIconBtn
          label="AI 讲解"
          :aria-expanded="drawerOpen && drawerMode === 'ai'"
          @click="openAiDrawer"
        >
          <Sparkles />
        </PaperIconBtn>
        <PaperIconBtn
          v-if="inputMode === 'handwriting' && activeItemId && attemptId && !firstDraftSubmitted"
          label="拍照辅助"
          :aria-expanded="confirmOpen"
          @click="openSubmitConfirm"
        >
          <Camera />
        </PaperIconBtn>
        <PaperIconBtn
          label="提示与讲解"
          :aria-expanded="drawerOpen && drawerMode === 'hint'"
          @click="openHintDrawer"
        >
          <Lightbulb />
        </PaperIconBtn>
        <PaperIconBtn
          v-if="firstEval"
          label="查看评阅"
          :aria-expanded="drawerOpen && drawerMode === 'review'"
          @click="openReviewDrawer"
        >
          <BookOpenText />
        </PaperIconBtn>
        <PaperIconBtn label="新建练习" @click="initAttempt(true)">
          <RotateCcw />
        </PaperIconBtn>
        <ThemeToggle compact surface="paper" />
      </div>
    </div>

    <PracticeDrawer v-model="drawerOpen" :title="drawerTitle">
      <div v-if="drawerMode === 'review' && firstEval" class="space-y-3 text-sm">
        <div class="space-y-3 panel">
          <div class="flex items-center justify-between gap-2">
            <span class="inline-flex items-center gap-1.5 text-sm font-bold text-stone-900">
              <Sparkles class="h-4 w-4 text-amber-600" /> 初稿评阅反馈
            </span>
            <span class="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
              <AlertTriangle class="h-3 w-3" />
              {{ firstEval.aiStatus === 'verified_llm' ? 'AI 批改' : '规则初检' }}
            </span>
          </div>

          <div class="space-y-1.5 text-xs">
            <div
              v-for="req in firstEval.requirementsAlignment"
              :key="req.requirementId"
              class="rounded-lg border border-stone-200 bg-paper p-2.5"
            >
              <div class="flex items-center justify-between font-semibold">
                <span>{{ req.label }}</span>
                <span
                  class="rounded px-1.5 py-0.5 text-[10px]"
                  :class="req.status === 'covered' ? 'bg-emerald-100 text-emerald-900' : 'bg-red-100 text-red-900'"
                >
                  {{ req.status === 'covered' ? '已覆盖' : req.status === 'missing' ? '有遗漏' : '待核对' }}
                </span>
              </div>
              <p class="mt-1 text-stone-600">{{ req.note }}</p>
            </div>
          </div>

          <WritingAnnotationView
            :text="firstEval.confirmedText ?? firstDraftText"
            :issues="firstEval.topIssues"
            :ai-status="firstEval.aiStatus"
            :confirmed-source="confirmedSource"
          />

          <div v-if="firstEval.topIssues.length > 0" class="writing-diff" data-writing-diff>
            <WritingDiffContent :model="writingDiffModel" />
          </div>
        </div>
      </div>
      <div v-else-if="drawerMode === 'ai'" class="space-y-3 text-sm">
        <AiTutorPanel
          title="写作 AI 讲解"
          placeholder="追问审题、结构或表达修改…"
          action-label="生成写作讲解"
          :quick-actions="[
            { label: '逐句润色升格', prompt: '请按四级评分标准，对我当前的写作/翻译草稿做逐句诊断，用对照卡给出原句问题与升格建议。' },
            { label: '排查语法硬伤', prompt: '请帮我重点检查主谓一致、时态、介词搭配和中式英语直译问题，并留 1 个二稿修改任务给我。' },
            { label: '拆解审题框架', prompt: '请帮我梳理本题的审题要点与三段高分逻辑框架（不要直接代写全文）。' },
          ]"
          :get-context="writingContext"
          :on-client-action="handleWritingClientAction"
          :chat-query="writingChatQuery"
          :cancel-on-unmount="false"
        />
      </div>
      <div v-else class="space-y-3 text-sm">
        <div>
          <div class="text-xs font-semibold text-stone-700">题目要点</div>
          <ul class="mt-1 list-disc space-y-1 pl-5 text-stone-700">
            <li v-for="(point, idx) in requiredPoints" :key="idx">{{ point }}</li>
          </ul>
          <p v-if="wordRangeText" class="mt-1 text-xs text-stone-600">{{ wordRangeText }}</p>
        </div>
        <div class="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
          <button
            type="button"
            class="rounded-lg border border-amber-400 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-950 hover:bg-amber-100 disabled:opacity-50"
            :disabled="hintStep >= 3"
            @click="hintStep++"
          >
            看一步提示（{{ hintStep }}/3）
          </button>
          <p v-if="hintStep >= 1" class="mt-2 text-xs text-stone-700">
            要点：{{ requiredPoints.join('；') }}
          </p>
          <p v-if="hintStep >= 2" class="mt-1 text-xs text-stone-700">
            表达建议：{{ hintStepTwo }}
          </p>
          <div v-if="hintStep >= 3 && selectedMode === 'zh_en' && fixtures" class="mt-2 rounded-lg bg-paper p-2.5 text-xs text-stone-700">
            短句参考：{{ fixtures.writingBridge.simpleReference }}
          </div>
        </div>
      </div>
    </PracticeDrawer>

    <div v-if="toast" class="rounded-lg border border-stone-200 bg-paper px-3 py-2 text-xs text-stone-700" role="status">
      {{ toast }}
    </div>

    <div
      v-if="inkConsentState === 'declined' && inputMode === 'handwriting'"
      class="writing-ink-consent-note"
      role="status"
      data-ink-consent-note
    >
      <span>手写笔迹仅保存在当前设备本机，未上传到家庭服务器。</span>
      <button type="button" class="btn-muted" data-ink-consent-allow @click="requestInkConsentExplicit">
        允许上传练习笔迹
      </button>
    </div>

    <p v-if="loaded && !activeItemId" class="panel p-3 text-sm text-stone-500">暂无可练习真题。</p>

    <div
      v-if="activeItemId && attemptId"
      class="paper-columns writing-grid"
      :class="{
        'has-paper': inputMode === 'handwriting',
        'has-confirm': inputMode === 'keyboard' || firstDraftSubmitted,
        'has-second': firstDraftSubmitted,
      }"
    >
      <section class="writing-prompt panel" :class="{ 'is-collapsed': promptCollapsed }">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="flex min-w-0 items-center gap-2">
            <template v-if="!promptCollapsed">
              <span class="text-xs font-semibold text-stone-500">
                {{ official ? paperLabel(official.paperId) : '示例' }}
              </span>
              <span v-if="wordRangeText" class="text-[11px] text-stone-500">{{ wordRangeText }}</span>
            </template>
            <span v-else class="writing-prompt-peek">写作题目</span>
          </span>
          <span class="flex items-center gap-2">
            <PaperIconBtn label="提示" @click="openHintDrawer">
              <Lightbulb />
            </PaperIconBtn>
            <PaperIconBtn
              :label="promptCollapsed ? '展开题干' : '收起题干'"
              :aria-expanded="!promptCollapsed"
              @click="promptCollapsed = !promptCollapsed"
            >
              <ChevronDown v-if="promptCollapsed" />
              <ChevronUp v-else />
            </PaperIconBtn>
          </span>
        </div>
        <div v-show="!promptCollapsed" class="writing-prompt-body">
          <p class="paper-text paper-serif mt-1 text-base leading-7 text-stone-900">
            {{ promptText }}
          </p>
        </div>
      </section>

      <!-- Full-page handwriting sheet (W01), powered by PaperPage -->
      <section
        v-if="inputMode === 'handwriting' && attemptId"
        ref="paperWrapRef"
        class="writing-paper min-w-0"
        :style="paperStyle"
      >
        <AnswerSheet
          v-if="paperHeight !== null"
          ref="answerSheetRef"
          :attempt-id="attemptId"
          :item-id="activeItemId"
          :readonly="firstDraftSubmitted"
          :line-spacing="lineSpacing"
          @sync-strokes="handleSyncStrokes"
        >
          <template #ai-overlay>
            <AiSceneLayer
              :scene="activeScene"
              :step-no="sceneStepNo"
              @docked-notes="handleWritingSceneDockedNotes"
            />
          </template>
          <template #footer-actions>
            <button
              v-if="!firstDraftSubmitted"
              type="button"
              class="btn-primary writing-submit-btn"
              :disabled="firstDraftSubmitting"
              @click="openSubmitConfirm"
            >
              <CheckCircle2 class="h-4 w-4" />
              提交批改
            </button>
          </template>
        </AnswerSheet>
      </section>

      <!-- Keyboard draft; after handwriting freeze, shows the confirmed text read-only -->
      <section
        v-if="inputMode === 'keyboard' || firstDraftSubmitted"
        class="writing-confirm panel p-4"
        aria-labelledby="draft-confirm-label"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <label id="draft-confirm-label" for="first-draft-text" class="block text-xs font-semibold text-stone-700">
            {{ inputMode === 'handwriting' ? '已确认文本（提交后不可改）' : '初稿文本' }}
          </label>
          <span class="text-xs text-stone-500" data-testid="first-draft-word-count">
            已写 {{ firstDraftWordCount }} 词<template v-if="activeQuestionType !== 'zh_en'"> · 建议 120–180 词</template>
          </span>
        </div>
        <textarea
          id="first-draft-text"
          v-model="firstDraftText"
          rows="7"
          :disabled="firstDraftSubmitted || inputMode === 'handwriting'"
          class="paper-lines paper-serif mt-2 w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm disabled:opacity-60"
          @input="handleFirstDraftInput"
          @blur="persistUnsavedFirstDraft"
        />
        <button
          v-if="inputMode === 'keyboard' && !firstDraftSubmitted"
          type="button"
          class="btn-primary mt-2"
          :disabled="firstDraftSubmitting"
          @click="submitFirstDraft()"
        >
          <CheckCircle2 class="h-4 w-4" />
          提交初稿评阅
        </button>
      </section>

      <!-- Independent Second Draft Revision (W01 & A07) -->
      <section v-if="firstDraftSubmitted" class="writing-revision panel min-w-0 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-baseline gap-2">
            <div class="text-sm font-bold text-stone-900">二稿订正（不改原稿）</div>
            <span class="text-xs text-stone-500">已写 {{ secondDraftWordCount }} 词</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button
              v-if="firstEval && firstEval.topIssues.length > 0"
              type="button"
              class="btn-muted writing-diff-toggle"
              data-writing-diff-toggle
              :aria-expanded="showWritingDiff"
              @click="showWritingDiff = !showWritingDiff"
            >
              {{ showWritingDiff ? '收起初稿 / 改后对照' : '初稿 / 改后对照' }}
            </button>
            <PaperIconBtn label="查看初稿评阅" @click="openReviewDrawer">
              <BookOpenText />
            </PaperIconBtn>
          </div>
        </div>
        <div v-if="showWritingDiff && firstEval" class="writing-diff" data-writing-diff>
          <WritingDiffContent :model="writingDiffModel" />
        </div>
        <textarea
          v-model="secondDraftText"
          rows="4"
          class="paper-lines paper-serif w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm"
          aria-label="二稿订正文本"
          placeholder="在此订正二稿..."
        />
        <button
          type="button"
          class="btn-primary"
          :disabled="!secondDraftText.trim() || secondDraftSubmitting"
          @click="submitSecondDraft"
        >
          {{ secondDraftSubmitting ? '复核中…' : '提交二稿复核' }}
        </button>

        <div v-if="secondEval" class="space-y-1.5 border-t border-stone-100 pt-3 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="font-semibold text-stone-900">二稿复核结果</span>
            <span
              class="rounded px-1.5 py-0.5 text-[10px] font-semibold"
              :class="secondEval.aiStatus === 'verified_llm' ? 'bg-emerald-100 text-emerald-900' : 'bg-stone-100 text-stone-700'"
            >
              {{ secondEval.aiStatus === 'verified_llm' ? 'AI 批改' : '规则初检' }}
            </span>
          </div>
          <div
            v-for="req in secondEval.requirementsAlignment"
            :key="req.requirementId"
            class="rounded bg-paper px-2.5 py-1.5"
          >
            <div class="flex items-center justify-between gap-2">
              <span>{{ req.label }}</span>
              <span
                class="rounded px-1.5 py-0.5 text-[10px] font-semibold"
                :class="req.status === 'covered' ? 'bg-emerald-100 text-emerald-900' : 'bg-amber-100 text-amber-900'"
              >
                {{ req.status === 'covered' ? '已覆盖' : req.status === 'missing' ? '有遗漏' : '待核对' }}
              </span>
            </div>
            <p v-if="req.note" class="mt-0.5 text-stone-600">{{ req.note }}</p>
          </div>
          <p v-if="secondEval.secondDraftGoal" class="text-stone-600">
            下一步建议：{{ secondEval.secondDraftGoal }}
          </p>
        </div>
      </section>
    </div>

    <AiSceneDock
      v-if="activeScene"
      :scene="activeScene"
      :step-no="sceneStepNo"
      :chat-query="writingChatQuery"
      :status-hint="sceneStatusHint"
      :playing="scenePlaying"
      :wait-for-user="sceneWaitingForUser"
      :docked-notes="sceneDockedNotes"
      @update:step-no="sceneCtl.goToStep($event)"
      @toggle-play="scenePlaying ? sceneCtl.pause() : sceneCtl.resume()"
      @replay="sceneCtl.replay()"
      @confirm-wait="sceneCtl.confirmWaitForUser()"
      @exit="exitWritingScene"
    />

    <Teleport to="body">
      <div
        v-if="confirmOpen"
        class="writing-confirm-layer"
        @click.self="closeSubmitConfirm"
        @keydown.esc="closeSubmitConfirm"
      >
        <section
          class="writing-confirm-sheet"
          role="dialog"
          aria-modal="true"
          aria-labelledby="writing-confirm-title"
        >
          <header class="writing-confirm-head">
            <h2 id="writing-confirm-title" class="writing-confirm-title">确认提交文本</h2>
            <PaperIconBtn label="关闭" :disabled="firstDraftSubmitting" @click="closeSubmitConfirm">
              <X />
            </PaperIconBtn>
          </header>
          <p class="writing-confirm-tip">
            请核对最终提交文本，提交后初稿不可修改。
          </p>
          <p v-if="submitError" class="writing-confirm-error" role="alert">{{ submitError }}</p>
          <label id="draft-confirm-label" for="first-draft-text" class="block text-xs font-semibold text-stone-700">
            作文 / 译文内容
          </label>
          <textarea
            id="first-draft-text"
            ref="confirmTextareaRef"
            v-model="firstDraftText"
            rows="5"
            class="paper-lines paper-serif mt-2 w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm"
            placeholder="请对照手写稿在此录入确认文本"
            :disabled="firstDraftSubmitting"
            @input="handleFirstDraftInput"
          />
          <div class="writing-confirm-actions">
            <button
              type="button"
              class="btn-muted"
              :disabled="firstDraftSubmitting"
              @click="closeSubmitConfirm"
            >
              取消
            </button>
            <button
              type="button"
              class="btn-primary"
              :disabled="!firstDraftText.trim() || firstDraftSubmitting"
              @click="confirmHandwritingSubmit"
            >
              <CheckCircle2 class="h-4 w-4" />
              {{ firstDraftSubmitting ? '提交中…' : '确认并提交' }}
            </button>
          </div>
          <VisionDraftAssist
            class="writing-photo-upload"
            kind="essay_photo"
            :paper-id="activePaperId || undefined"
            :attempt-id="attemptId || undefined"
            :purpose="activeQuestionType === 'zh_en' ? 'translation_review' : 'essay_annotation'"
            :content-scopes="['essay_photo']"
            title="拍照转文字（可选，仅作待核对草稿）"
            @apply-draft="applyVisionDraft"
          />
        </section>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.writing-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.9rem;
  align-items: start;
  align-content: start;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.writing-grid.has-paper:not(.has-confirm):not(.has-second) {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  overflow: hidden;
}

.writing-grid.has-paper:not(.has-confirm):not(.has-second) > .writing-prompt {
  flex: 0 0 auto;
}

.writing-grid.has-paper:not(.has-confirm):not(.has-second) > .writing-paper {
  flex: 1 1 auto;
  min-height: 0;
}

.writing-grid > * {
  min-width: 0;
}

.writing-selection .paper-title {
  flex: none;
  font-size: 1.05rem;
  line-height: 1.15;
  white-space: nowrap;
}

.writing-selection select {
  flex: 1 1 11rem;
  min-width: 9rem;
  max-width: 24rem;
}

.writing-mode-toggle {
  display: inline-flex;
  flex: none;
  align-items: center;
  height: var(--bar-ctl-h, 36px);
  box-sizing: border-box;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--paper-rule);
  border-radius: var(--ctl-radius, 8px);
  background: var(--paper-subtle);
  font-size: 0.78rem;
}

.writing-mode-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  height: 100%;
  min-height: 0;
  min-width: 0;
  padding: 0 0.55rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--paper-ink-soft);
  font-size: 0.78rem;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}

.writing-mode-btn[aria-pressed="true"] {
  background: var(--select-bg);
  color: var(--select-fg);
  box-shadow: inset 0 0 0 1px var(--select-bd);
}

.writing-prompt-body {
  max-height: 22dvh;
  overflow: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
}

.writing-prompt .paper-text {
  margin-top: 0.35rem;
  font-size: 0.96rem;
  line-height: 1.65;
}

.writing-prompt-peek {
  font-size: 12px;
  color: var(--paper-muted);
}

.writing-grid.has-paper .writing-prompt {
  padding-block: 0.45rem;
}

.writing-paper {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.writing-paper :deep(.answer-sheet) {
  flex: 1 1 auto;
  min-height: 0;
}

.writing-diff-toggle {
  min-height: 32px;
  font-size: 0.72rem;
}

.writing-diff {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.5rem 0.6rem;
  border: 1px solid var(--ai-bd);
  border-radius: 0.5rem;
  background: var(--paper-bg);
  font-size: 0.78rem;
}

.writing-photo-upload {
  margin-top: 0.75rem;
}

.writing-ink-consent-note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.65rem;
  padding: 0.5rem 0.65rem;
  border: 1px solid var(--warn-bd);
  border-radius: 6px;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.78rem;
  line-height: 1.5;
}

/* Bottom confirmation sheet for handwriting: never fabricates recognized text. */
.writing-confirm-layer {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background: rgba(28, 25, 23, 0.28);
}

.writing-confirm-sheet {
  width: min(100%, 46rem);
  max-height: calc(100dvh - 3rem);
  overflow: auto;
  padding: 0.75rem max(1rem, env(safe-area-inset-right)) calc(1rem + env(safe-area-inset-bottom))
    max(1rem, env(safe-area-inset-left));
  border-top: 1px solid var(--paper-rule, #d6d3d1);
  border-radius: 1rem 1rem 0 0;
  background: var(--paper-surface);
  color: var(--paper-ink);
  box-shadow: 0 -14px 36px -26px rgba(0, 0, 0, 0.45);
  overscroll-behavior: contain;
}

.writing-confirm-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.25rem;
}

.writing-confirm-title {
  margin: 0;
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 1rem;
  font-weight: 700;
  line-height: 1.35;
  color: var(--paper-ink);
}

.writing-confirm-tip {
  margin: 0 0 0.55rem;
  font-size: 0.75rem;
  line-height: 1.55;
  color: var(--paper-muted);
}

.writing-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.writing-confirm-error {
  margin: 0 0 0.5rem;
  font-size: 0.75rem;
  color: var(--wrong);
}

@media (min-width: 900px) and (orientation: landscape), (min-width: 1180px) {
  .writing-shell {
    padding-top: 0.65rem;
    padding-bottom: 0.9rem;
  }

  .writing-grid.has-paper,
  .writing-grid.has-paper:not(.has-confirm):not(.has-second) {
    display: grid;
    grid-template-columns: minmax(0, 0.72fr) minmax(0, 1.28fr);
    grid-template-rows: minmax(0, 1fr);
    align-items: stretch;
    column-gap: 1.1rem;
  }

  .writing-grid.has-paper.has-confirm,
  .writing-grid.has-paper.has-second {
    grid-template-rows: auto;
    align-items: start;
  }

  .writing-grid.has-paper.has-second {
    grid-template-areas:
      'prompt paper'
      'confirm paper'
      'revision paper';
  }

  .writing-grid.has-paper.has-confirm:not(.has-second) {
    grid-template-areas:
      'prompt paper'
      'confirm paper';
  }

  .writing-grid.has-paper:not(.has-confirm):not(.has-second) {
    grid-template-areas: 'prompt paper';
  }

  .writing-grid:not(.has-paper) {
    max-width: 50rem;
    margin-inline: auto;
  }

  .writing-grid:not(.has-paper).has-second {
    grid-template-areas:
      'prompt'
      'confirm'
      'revision';
  }

  .writing-grid:not(.has-paper):not(.has-second) {
    grid-template-areas:
      'prompt'
      'confirm';
  }

  .writing-prompt {
    grid-area: prompt;
  }

  .writing-paper {
    grid-area: paper;
  }

  .writing-paper :deep(.paper-page__toolbar) {
    --tb-h: 28px;
    --tb-r: 6px;
    gap: 0.2rem;
    padding: 0.18rem 0.25rem;
    font-size: 11px;
  }

  .writing-paper :deep(.paper-page__btn),
  .writing-paper :deep(.paper-page__seg) {
    padding: 0 0.34rem;
  }

  .writing-paper :deep(.paper-page__select) {
    max-width: 6.4rem;
    padding: 0 0.3rem;
    font-size: 11px;
  }

  .writing-paper :deep(.paper-page__select--width) {
    max-width: 3.1rem;
  }

  .writing-confirm {
    grid-area: confirm;
  }

  .writing-revision {
    grid-area: revision;
  }

  .writing-grid.has-paper .writing-prompt-body {
    max-height: 42dvh;
  }

  .writing-prompt .paper-text {
    margin-top: 0.4rem;
    font-size: 1rem;
    line-height: 1.65;
  }

  .writing-confirm textarea {
    min-height: 7.5rem;
  }
}
</style>
