<script setup lang="ts">
import { previewReserved, useOfficialCatalog } from '../api/useOfficialCatalog';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, RouterLink, useRoute, useRouter } from 'vue-router';
import { AlertTriangle, CheckCircle2, Clock, Lock, ShieldAlert, Sparkles, Volume2, X } from 'lucide-vue-next';
import { apiRequest } from '../api/client';
import type { AiClientContext } from '../api/ai';
import { localDb } from '../db/localDb';
import { useExamNavStore } from '../stores/navigation';
import type { AiClientActionOutcome } from '../composables/useAiRuntime';
import { flushLearningEvents } from '../composables/useLearningTracker';
import {
  examInkConsentRequest,
  hasOutOfDeviceConsent,
  requestOutOfDeviceConsent,
} from '../composables/useOutOfDeviceConsent';

import { QUESTION_TYPE_REGISTRY, type QuestionType } from '@shared/questionTypes';
import ExamBooklet from '../components/ExamBooklet.vue';
import AiTutorPanel from '../components/ai/AiTutorPanel.vue';
import AnswerGrid from '../components/AnswerGrid.vue';
import type { ExamSection } from '@shared/examPaper';
import type { ExamClockState } from '@shared/examClock';
import type { PaperStroke } from '@shared/paperInk';
import { DEMO_CET4_EXAM_PAPER_ID, DEMO_CET4_EXAM_SECTIONS } from '@shared/demo/examDemoPaper';
import { formatClockMs as formatRemaining } from '../stylus/audioTime';

const route = useRoute();
const router = useRouter();
const examNav = useExamNavStore();
const exitDialogOpen = ref(false);
const exitSaving = ref(false);
const exitError = ref('');
let exitDialogResolve: ((confirmed: boolean) => void) | null = null;
let exitDialogPromise: Promise<boolean> | null = null;

const phaseLabels: Record<string, string> = {
  PRE_CHECK: '发卷核对',
  WRITING: '写作',
  LISTENING: '听力',
  LISTENING_BUFFER: '听力缓冲',
  COLLECT_CARD_1: '收卷',
  READING_TRANSLATION: '阅读与翻译',
  FREE_EXAM: '自由作答',
  FINISHED: '考试结束',
};

interface ExamAnswerRecord {
  itemId: string;
  answer: string | null;
  text: string | null;
}

type ExamReviewRow = { no: number; correct: string; chosen: string | null };

interface ReviewAiEntry {
  itemId: string;
  label: string;
  sectionTitle: string;
  type: string;
  kindLabel: string;
  no: number;
  correct: string | null;
  chosen: string | null;
  draft: string;
}

interface ExamStateRes {
  attemptId: string;
  exam: 'CET4' | 'CET6' | 'NETEM1' | 'NETEM2';
  paperId: string;
  status: string;
  isFlowDemo: boolean;
  examMode?: 'formal' | 'personal' | 'fixture';
  audioUrl: string | null;
  startedAtMs?: number;
  serverNowMs?: number;
  examEndRealMs?: number;
  timeScale?: number;
  isReadOnlyTab: boolean;
  clock: ExamClockState & { canViewWriting?: boolean; canAnnotate?: boolean };
  sections?: ExamSection[];
  inkByItem?: Record<string, PaperStroke[]>;
  anomalies: Array<{ type: string; detail: string; at: string }>;
  strictCompletionValid: boolean;
  answers?: ExamAnswerRecord[];
  frozenSnapshot?: {
    snapshotId: string;
    review?: ExamReviewRow[];
    submittedAt: string;
    answeredCount: number;
    answers?: ExamAnswerRecord[];
    sections?: ExamSection[];
    inkByItem?: Record<string, PaperStroke[]>;
    strictCompletionValid: boolean;
    practiceScoreNotice: string;
  } | null;
}

interface PendingSavePayload {
  answerValue?: string;
  textDraft?: string;
  ink?: PaperStroke[];
}

interface PendingSaveTask {
  card: 'card1' | 'card2';
  itemId: string;
  payload: PendingSavePayload;
  clientEditedAtMs: number;
  clientActionId: string;
}

function newClientActionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(36).slice(2, 10);
  return `act-${Date.now().toString(36)}-${random}`;
}

// Keep all real flow-demo task ids (task-w1/task-t1/task-l1/task-l2/task-r1/task-r2) intact.
// Paper content lives in the answer-free shared demo module.
const demoCet4Sections: ExamSection[] = DEMO_CET4_EXAM_SECTIONS;

const SESSION_EXAM_KEY = 'inkprep_active_exam_session_v1';
const GLOBAL_EXAM_KEY = 'inkprep_active_exam_global_v1';

const search = new URLSearchParams(location.search);
const previewDemo = import.meta.env.DEV && ['demo', 'debug', 'reserved'].some((key) => search.has(key));
const selectedExam = ref<string>('');
const selectedTimeScale = ref(1);
const debugClock = import.meta.env.DEV && search.has('debug');
const { papers } = useOfficialCatalog();
const availablePapers = computed(() =>
  papers.value.filter((p) =>
    previewReserved ? p.personalExamReady || p.examReady : p.personalExamReady,
  ),
);
const selectedPaper = computed(() => papers.value.find((p) => p.paperId === selectedExam.value));
const isDemoExam = (code: string) =>
  previewDemo && (code === 'CET4' || (previewReserved && ['CET6', 'NETEM1', 'NETEM2'].includes(code)));
const selectedPaperStartable = computed(
  () =>
    Boolean(selectedPaper.value?.personalExamReady) ||
    (previewReserved && Boolean(selectedPaper.value?.examReady)),
);
const canStartExam = computed(() => isDemoExam(selectedExam.value) || selectedPaperStartable.value);

watch(
  [papers, () => route.query.paperId],
  ([list, rawPaperId]) => {
    const requested = typeof rawPaperId === 'string' ? rawPaperId.trim() : '';
    if (
      requested &&
      list.some(
        (p) =>
          p.paperId === requested &&
          (p.personalExamReady || (previewReserved && p.examReady)),
      )
    ) {
      selectedExam.value = requested;
      return;
    }
    if (
      selectedExam.value &&
      (isDemoExam(selectedExam.value) ||
        list.some(
          (p) =>
            p.paperId === selectedExam.value &&
            (p.personalExamReady || (previewReserved && p.examReady)),
        ))
    ) {
      return;
    }
    if (previewDemo) {
      selectedExam.value = 'CET4';
      return;
    }
    selectedExam.value =
      list.find((p) => p.personalExamReady || (previewReserved && p.examReady))?.paperId ?? '';
  },
  { immediate: true },
);
const examState = ref<ExamStateRes | null>(null);
const tabLeaseToken = ref('');
const texts = ref<Record<string, string>>({});
const choicesByItem = ref<Record<string, string>>({});
const inkByItem = ref<Record<string, PaperStroke[]>>({});
const autoplayBlocked = ref(false);
const fullTrackStarted = ref(false);
const listeningFinishedOnClient = ref(false);
const isReadOnlyLocalTab = ref(false);
const isDeadlineLocked = ref(false);
const isSubmitting = ref(false);
const startingExam = ref(false);
const pendingSaveCount = ref(0);
const failedSaveCount = ref(0);
const saveErrorNotice = ref('');
const statusNotice = ref('');

const fullTrackAudioRef = ref<HTMLAudioElement | null>(null);
let pollTimer: number | null = null;
let deadlineTimer: number | null = null;
let broadcastChannel: BroadcastChannel | null = null;
const debounceTimers = new Map<string, number>();
const dirtySaves = new Map<string, PendingSaveTask>();
const failedSaves = new Map<string, PendingSaveTask>();
const inFlightSaves = new Map<string, Promise<void>>();
const inFlightTasks = new Map<string, PendingSaveTask>();
const lastSavedText = new Map<string, string>();
let serverClockOffsetMs = 0;
let autoSubmitTriggered = false;

const isCard1Disabled = computed(
  () =>
    !examState.value ||
    examState.value.status === 'submitted' ||
    isDeadlineLocked.value ||
    isSubmitting.value ||
    isReadOnlyLocalTab.value ||
    examState.value.isReadOnlyTab ||
    !examState.value.clock.canEditCard1,
);

const isCard2Disabled = computed(
  () =>
    !examState.value ||
    examState.value.status === 'submitted' ||
    isDeadlineLocked.value ||
    isSubmitting.value ||
    isReadOnlyLocalTab.value ||
    examState.value.isReadOnlyTab ||
    !examState.value.clock.canEditCard2,
);

function getApproxServerNowMs(): number {
  return Date.now() + serverClockOffsetMs;
}

function syncPendingCounters() {
  pendingSaveCount.value = dirtySaves.size + inFlightSaves.size;
  failedSaveCount.value = failedSaves.size;
}

const isOfficialPaper = computed(() => examState.value?.isFlowDemo === false);
const useBooklet = computed(() => examState.value?.exam === 'CET4');
const compactExamStage = computed(() => Boolean(examState.value) && useBooklet.value);
const sections = computed(() => examState.value?.sections ?? []);
const writingItemId = computed(() => (isOfficialPaper.value ? examState.value!.paperId + '-0W' : 'task-w1'));
const translationItemId = computed(() => (isOfficialPaper.value ? examState.value!.paperId + '-0T' : 'task-t1'));

const writingText = computed({
  get: () => texts.value[writingItemId.value] ?? '',
  set: (value: string) => {
    texts.value[writingItemId.value] = value;
  },
});

const translationText = computed({
  get: () => texts.value[translationItemId.value] ?? '',
  set: (value: string) => {
    texts.value[translationItemId.value] = value;
  },
});

const freeExam = computed(() => isOfficialPaper.value && String(examState.value?.clock.phase) === 'FREE_EXAM');
const freeFields = computed(() =>
  freeExam.value
    ? sections.value.flatMap((section) => {
        const spec = QUESTION_TYPE_REGISTRY[section.type as QuestionType];
        if (!spec.isSubjective) return [];
        const card = spec.engineArchetype === 'subjective_writing' ? ('card1' as const) : ('card2' as const);
        return section.questions.map((q) => ({
          id: q.id,
          card,
          label: [section.title, q.no || '', q.stem].filter(Boolean).join(' · '),
        }));
      })
    : [],
);

const submitted = computed(
  () => examState.value?.status === 'submitted' || Boolean(examState.value?.frozenSnapshot),
);

const allKnownSections = computed<ExamSection[]>(() => {
  if (useBooklet.value && !isOfficialPaper.value) return demoCet4Sections;
  if (examState.value?.sections?.length) return examState.value.sections;
  if (!isOfficialPaper.value) return demoCet4Sections;
  return [];
});

const bookletSections = computed<ExamSection[]>(() => {
  const st = examState.value;
  if (!st || !useBooklet.value) return [];
  if (submitted.value) {
    if (!isOfficialPaper.value) return demoCet4Sections;
    return st.sections ?? st.frozenSnapshot?.sections ?? [];
  }
  if (!isOfficialPaper.value) {
    const phase = String(st.clock.phase);
    if (phase === 'FINISHED') return [];
    if (phase === 'PRE_CHECK' || phase === 'WRITING') {
      return demoCet4Sections.filter((section) => section.type === 'cet_essay');
    }
    if (phase === 'LISTENING' || phase === 'LISTENING_BUFFER') {
      return demoCet4Sections.filter((section) => section.type.startsWith('listen_'));
    }
    if (phase === 'COLLECT_CARD_1' || phase === 'READING_TRANSLATION') {
      return demoCet4Sections.filter(
        (section) => section.type !== 'cet_essay' && !section.type.startsWith('listen_'),
      );
    }
    if (phase === 'FREE_EXAM') return demoCet4Sections;
    return [];
  }
  if (String(st.clock.phase) === 'FINISHED') return [];
  return st.sections ?? [];
});

const bookletReadonly = computed(() => {
  const st = examState.value;
  if (!st) return true;
  if (st.status === 'submitted' || st.frozenSnapshot) return true;
  if (isDeadlineLocked.value || isSubmitting.value || isReadOnlyLocalTab.value || st.isReadOnlyTab) return true;
  if (typeof st.clock.canAnnotate === 'boolean') return !st.clock.canAnnotate;
  const phase = String(st.clock.phase);
  if (phase === 'PRE_CHECK' || phase === 'LISTENING_BUFFER' || phase === 'COLLECT_CARD_1' || phase === 'FINISHED') {
    return true;
  }
  if (phase === 'WRITING' || phase === 'LISTENING') return !st.clock.canEditCard1;
  if (phase === 'READING_TRANSLATION') return !st.clock.canEditCard2;
  if (phase === 'FREE_EXAM') return !st.clock.canEditCard1 && !st.clock.canEditCard2;
  return !(st.clock.canEditCard1 || st.clock.canEditCard2);
});

// Review keys come only from the frozen snapshot (server-authoritative); the demo
// paper has no frontend answer key and no official score.
const bookletReview = computed<ExamReviewRow[] | undefined>(
  () => examState.value?.frozenSnapshot?.review,
);

const bookletKey = computed(
  () => `${examState.value?.attemptId ?? ''}:${String(examState.value?.clock.phase ?? '')}:${examState.value?.status ?? ''}`,
);

const selectedReviewAiItemId = ref<string | null>(null);
const reviewAiPanelRef = ref<InstanceType<typeof AiTutorPanel> | null>(null);
const reviewAiPanelWrapRef = ref<HTMLElement | null>(null);

const reviewRowByNo = computed(() => new Map((bookletReview.value ?? []).map((row) => [row.no, row])));

const reviewAiEntries = computed<ReviewAiEntry[]>(() => {
  const answerRows = new Map(
    (examState.value?.frozenSnapshot?.answers ?? []).map((answer) => [answer.itemId, answer]),
  );
  const entries: ReviewAiEntry[] = [];
  for (const section of bookletSections.value) {
    for (const question of section.questions) {
      const row = question.no > 0 ? reviewRowByNo.value.get(question.no) : undefined;
      const answer = answerRows.get(question.id);
      const draft = String(answer?.text ?? texts.value[question.id] ?? '').trim();
      const chosen = row?.chosen ?? answer?.answer ?? choicesByItem.value[question.id] ?? null;
      const kindLabel =
        section.type === 'cet_essay'
          ? '写作'
          : section.type === 'zh_en'
            ? '翻译'
            : section.type.startsWith('listen_')
              ? '听力'
              : '阅读';
      entries.push({
        itemId: question.id,
        label: question.no > 0 ? `第 ${question.no} 题` : section.title || kindLabel,
        sectionTitle: section.title,
        type: section.type,
        kindLabel,
        no: question.no,
        correct: row?.correct ?? null,
        chosen,
        draft,
      });
    }
  }
  return entries;
});

const reviewAiItemById = computed(
  () => new Map(reviewAiEntries.value.map((entry) => [entry.itemId, entry])),
);
const selectedReviewAiItem = computed<ReviewAiEntry | null>(() =>
  selectedReviewAiItemId.value ? reviewAiItemById.value.get(selectedReviewAiItemId.value) ?? null : null,
);

function reviewPromptFor(entry: ReviewAiEntry): string {
  const dismissive = entry.type === 'cet_essay' || entry.type === 'zh_en';
  const mine = dismissive
    ? entry.draft
      ? `我的作答：${entry.draft.slice(0, 1200)}`
      : '我以纸面手写稿作答（当前没有可读的文本稿）。'
    : `我的选择：${entry.chosen ?? '未作答'}${entry.correct ? `；正确答案：${entry.correct}` : ''}`;
  const focus =
    entry.type === 'cet_essay'
      ? '请重点讲解审题立意、段落结构、语言表达，并给出可执行的最小修改建议。'
      : entry.type === 'zh_en'
        ? '请重点讲解原文信息点、句式选择与翻译难点，并对照我的译文指出优先修改。'
        : entry.type.startsWith('listen_')
          ? '请调用工具读取本题听力原文与正确答案依据（本场已交卷），说明正确项为何对、其他选项为何错。'
          : '请结合原卷原文依据讲解正确项与其他选项的排除理由。';
  return [
    `现在是本场模考交卷后的成绩页复盘，答案已开放。请逐题讲解${entry.label}（${entry.sectionTitle} · ${entry.kindLabel}）。`,
    `${mine}。${focus}`,
    '用简洁中文分步骤说明，只输出文字讲解，不要调用卷面标注或音频控制工具。',
  ].join('');
}

const selectedReviewAiPrompt = computed(() =>
  selectedReviewAiItem.value ? reviewPromptFor(selectedReviewAiItem.value) : '',
);

const reviewAiChatQuery = computed<Record<string, string>>(() => {
  const state = examState.value;
  const entry = selectedReviewAiItem.value;
  if (!state || !entry) return {};
  const query: Record<string, string> = {
    attemptId: state.attemptId,
    paperId: state.paperId,
    itemId: entry.itemId,
    prompt: reviewPromptFor(entry),
    autoSend: '1',
  };
  return query;
});

function getReviewAiContext(): Partial<AiClientContext> {
  const state = examState.value;
  const entry = selectedReviewAiItem.value;
  if (!state || !entry) return {};
  const selectionText = entry.draft || (entry.chosen ? `我的选择：${entry.chosen}` : '');
  return {
    route: '/exam',
    paperId: state.paperId,
    attemptId: state.attemptId,
    itemId: entry.itemId,
    visibleAnchors: {
      itemIds: reviewAiEntries.value.map((item) => item.itemId).slice(0, 60),
    },
    ...(selectionText
      ? { selection: { text: selectionText.slice(0, 2000), itemId: entry.itemId } }
      : {}),
  };
}

function handleReviewClientAction(): AiClientActionOutcome {
  return {
    status: 'rejected',
    reason: 'REVIEW_PAGE_READ_ONLY',
    renderMode: 'text_only',
    notice: '成绩页仅提供文字讲解。',
  };
}

async function openReviewExplanation(itemId: string) {
  if (!examState.value || examState.value.status !== 'submitted' || !isOfficialPaper.value) return;
  const entry = reviewAiItemById.value.get(itemId);
  if (!entry) return;
  if (selectedReviewAiItemId.value === itemId) {
    reviewAiPanelWrapRef.value?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  selectedReviewAiItemId.value = itemId;
  await nextTick();
  reviewAiPanelWrapRef.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  await reviewAiPanelRef.value?.ask(reviewPromptFor(entry), {
    paperId: examState.value.paperId,
    attemptId: examState.value.attemptId,
    itemId: entry.itemId,
  });
}

function closeReviewExplanation() {
  selectedReviewAiItemId.value = null;
}

const lockBannerMessage = computed(() => {
  const st = examState.value;
  if (!st) return '';
  const phase = String(st.clock.phase);
  if (phase === 'PRE_CHECK') return '发卷核对阶段：仅可查看写作部分，禁止提前作答。';
  if (phase === 'LISTENING_BUFFER') return '听力结束，禁止作答或重播。';
  if (phase === 'COLLECT_CARD_1') {
    return '全场停止作答，可翻阅阅读和翻译。';
  }
  if (phase === 'FINISHED' && st.status === 'in_progress') {
    return '考试已结束，正在交卷。';
  }
  return '';
});

function sectionForItem(itemId: string): ExamSection | undefined {
  return (
    allKnownSections.value.find((section) => section.questions.some((q) => q.id === itemId)) ??
    allKnownSections.value.find((section) => section.id === itemId)
  );
}

function isSubjectiveSection(section: ExamSection): boolean {
  if (section.type === 'cet_essay' || section.type === 'zh_en') return true;
  return Boolean(QUESTION_TYPE_REGISTRY[section.type as QuestionType]?.isSubjective);
}

function anchorForInk(id: string): string {
  const section = sectionForItem(id);
  if (!section) return id;
  const own = section.questions.find((q) => q.id === id);
  if (isSubjectiveSection(section)) return own?.id ?? section.questions[0]?.id ?? id;
  return section.questions[0]?.id ?? id;
}

function cardForItem(itemId: string): 'card1' | 'card2' {
  const section = sectionForItem(itemId);
  if (section) {
    if (section.type === 'cet_essay') return 'card1';
    const spec = QUESTION_TYPE_REGISTRY[section.type as QuestionType];
    if (spec?.isListening || spec?.engineArchetype === 'subjective_writing') return 'card1';
    return 'card2';
  }
  if (itemId === writingItemId.value || itemId.endsWith('-0W') || itemId === 'task-w1') return 'card1';
  if (itemId === translationItemId.value || itemId.endsWith('-0T') || itemId === 'task-t1') return 'card2';
  if (itemId === 'task-l1' || itemId === 'task-l2') return 'card1';
  return 'card2';
}

function gridRows(card: 'card1' | 'card2') {
  if (isOfficialPaper.value) return objectiveItems.value;
  return (card === 'card1' ? ['task-l1', 'task-l2'] : ['task-r1', 'task-r2'])
    .map((id, i) => ({ id, no: i + (card === 'card1' ? 1 : 3), choices: ['A', 'B', 'C', 'D'] }));
}

const objectiveItems = computed(() =>
  sections.value.flatMap((s) => s.questions.filter((q) => q.choices.length)),
);

function answerLabel(id: string) {
  if (id === writingItemId.value || id === 'task-w1' || id.endsWith('-0W')) return '写作';
  if (id === translationItemId.value || id === 'task-t1' || id.endsWith('-0T')) return '翻译';
  const demo: Record<string, string> = {
    'task-l1': '听力 1',
    'task-l2': '听力 2',
    'task-r1': '阅读 1',
    'task-r2': '阅读 2',
  };
  if (demo[id]) return demo[id];
  const code = id.split('-').at(-1);
  return Number(code) ? '第 ' + Number(code) + ' 题' : '主观题';
}

function fillChoice(card: 'card1' | 'card2', id: string, value: string) {
  choicesByItem.value[id] = value;
  scheduleCardSave(card, id, { answerValue: value }, true);
}

function pendingPayloadFor(itemId: string): PendingSavePayload {
  let payload: PendingSavePayload | undefined;
  for (const map of [inFlightTasks, failedSaves, dirtySaves]) {
    const task = map.get(itemId);
    if (task) payload = mergePayload(payload, task.payload);
  }
  return payload ?? {};
}

function hydrateAnswersFromServer(answers?: ExamAnswerRecord[], replace = false) {
  if (!answers) return;
  if (replace) {
    texts.value = {};
    choicesByItem.value = {};
  }
  for (const a of answers) {
    const pending = replace ? undefined : pendingPayloadFor(a.itemId);
    if (a.text !== null && a.text !== undefined && (replace || pending?.textDraft === undefined)) {
      texts.value[a.itemId] = a.text;
      lastSavedText.set(a.itemId, a.text);
    }
    if (a.answer && (replace || pending?.answerValue === undefined)) {
      choicesByItem.value[a.itemId] = a.answer;
    }
  }
}

function sameStrokeIds(a: PaperStroke[], b: PaperStroke[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].strokeId !== b[i].strokeId) return false;
  }
  return true;
}

function hydrateInkFromServer(ink?: Record<string, PaperStroke[]>, replace = false) {
  if (!ink) return;
  const prev = inkByItem.value;
  const pendingInk = new Set<string>();
  if (!replace) {
    for (const map of [inFlightTasks, failedSaves, dirtySaves]) {
      for (const [itemId, task] of map.entries()) {
        if (task.payload.ink !== undefined) pendingInk.add(itemId);
      }
    }
  }
  const next: Record<string, PaperStroke[]> = {};
  for (const [itemId, strokes] of Object.entries(ink)) {
    if (!replace && pendingInk.has(itemId) && prev[itemId]) {
      next[itemId] = prev[itemId];
    } else if (prev[itemId] && sameStrokeIds(prev[itemId], strokes)) {
      next[itemId] = prev[itemId];
    } else {
      next[itemId] = strokes;
    }
  }
  if (!replace) {
    for (const itemId of pendingInk) {
      if (prev[itemId] && !next[itemId]) next[itemId] = prev[itemId];
    }
  }
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  let changed = replace || prevKeys.length !== nextKeys.length;
  if (!changed) {
    for (const key of nextKeys) {
      if (next[key] !== prev[key]) {
        changed = true;
        break;
      }
    }
  }
  if (changed) inkByItem.value = next;
}

function handleBookletChoose(id: string, key: string) {
  if (bookletReadonly.value) return;
  fillChoice(cardForItem(id), id, key);
}

function handleBookletText(id: string, value: string) {
  if (bookletReadonly.value) return;
  texts.value[id] = value;
  scheduleCardSave(cardForItem(id), id, { textDraft: value }, false);
}

function handleBookletBlur(id: string, value: string) {
  if (bookletReadonly.value) return;
  texts.value[id] = value;
  scheduleCardSave(cardForItem(id), id, { textDraft: value }, true);
}

function handleBookletInkChange(id: string, strokes: PaperStroke[]) {
  if (bookletReadonly.value) return;
  if (examState.value?.clock.canAnnotate === false) return;
  const anchorId = anchorForInk(id);
  inkByItem.value[anchorId] = strokes;
  if (!hasOutOfDeviceConsent('exam_ink')) {
    statusNotice.value = '未授权模考笔迹同步：当前笔迹只保留在此设备页面，不会上传。';
    return;
  }
  scheduleCardSave(cardForItem(anchorId), anchorId, { ink: strokes }, false);
}

function clearPendingTimers() {
  for (const t of debounceTimers.values()) clearTimeout(t);
  debounceTimers.clear();
}

function setupTabLock(attemptId: string) {
  broadcastChannel?.close();
  if (typeof BroadcastChannel === 'undefined') return;
  broadcastChannel = new BroadcastChannel(`inkprep-exam-${attemptId}`);
  broadcastChannel.onmessage = (ev) => {
    if (ev.data?.type === 'WHO_OWNS' && tabLeaseToken.value && !isReadOnlyLocalTab.value) {
      broadcastChannel?.postMessage({ type: 'OWNER_ALIVE', token: tabLeaseToken.value });
    } else if (ev.data?.type === 'OWNER_ALIVE' && ev.data?.token !== tabLeaseToken.value) {
      isReadOnlyLocalTab.value = true;
      statusNotice.value = '其他标签页正在进行本场模考，当前页只读。';
    } else if (ev.data?.type === 'EXAM_ABORTED' && ev.data?.attemptId === attemptId) {
      void cleanupAbortedExamState(attemptId, '本场模考已在主标签页放弃，AI 与查词已解除锁定。');
    }
  };
  broadcastChannel.postMessage({ type: 'WHO_OWNS' });
}

function normalizeIncomingSections(res: ExamStateRes, previous: ExamStateRes | null, attemptId: string) {
  const phase = String(res.clock.phase);
  if (res.status === 'in_progress') {
    if (phase === 'FINISHED') {
      res.sections = [];
      res.answers = undefined;
      res.inkByItem = undefined;
      return;
    }
    if (!res.sections) {
      res.sections =
        previous?.attemptId === attemptId && String(previous.clock.phase) === phase
          ? previous.sections
          : [];
    }
  } else if (res.status === 'submitted') {
    if (!res.sections) {
      res.sections =
        res.frozenSnapshot?.sections ??
        (previous?.attemptId === attemptId && previous.status === 'submitted' ? previous.sections : []) ??
        [];
    }
  }
}

async function startExamSimulation() {
  if (startingExam.value) return;
  const selected = selectedPaper.value;
  if (selected && !selectedPaperStartable.value) {
    statusNotice.value = '该试卷尚未满足开考条件。';
    return;
  }
  if (!selected && !isDemoExam(selectedExam.value)) {
    statusNotice.value = selectedExam.value ? '该试卷尚未满足个人模考条件。' : '暂无可用试卷。';
    return;
  }
  startingExam.value = true;
  try {
    // Flush pending pre-exam learning events; exam-period events are written server-side only.
    await flushLearningEvents();
    const consent = await requestOutOfDeviceConsent(examInkConsentRequest(), { forcePrompt: true });
    if (consent !== 'accepted') {
      statusNotice.value =
        '未同意模考手写笔迹同步，未开始模考。你仍可使用普通练习：笔迹仅保存在当前设备本机，不上传。';
      return;
    }
    clearPendingTimers();
    dirtySaves.clear();
    failedSaves.clear();
    inFlightTasks.clear();
    lastSavedText.clear();
    syncPendingCounters();
    autoSubmitTriggered = false;
    autoplayBlocked.value = false;
    fullTrackStarted.value = false;
    listeningFinishedOnClient.value = false;
    isReadOnlyLocalTab.value = false;
    isDeadlineLocked.value = false;
    isSubmitting.value = false;
    saveErrorNotice.value = '';
    statusNotice.value = '';
    texts.value = {};
    choicesByItem.value = {};
    inkByItem.value = {};
    selectedReviewAiItemId.value = null;

    const examCode = selected ? selected.exam : selectedExam.value;
    const paperId = selected
      ? selected.paperId
      : examCode === 'CET4'
        ? DEMO_CET4_EXAM_PAPER_ID
        : `FIXTURE-EXAM-${examCode}-FLOW`;
    const created = await apiRequest<{
      attemptId: string;
      tabLeaseToken: string;
      serverNowMs?: number;
    }>('/api/exam/attempts', {
      method: 'POST',
      body: JSON.stringify({
        exam: examCode,
        paperId,
        timeScale: selectedTimeScale.value,
        ...(selected ? { examMode: selected.personalExamReady ? 'personal' : 'formal' } : {}),
      }),
    });
    if (typeof created.serverNowMs === 'number') {
      serverClockOffsetMs = created.serverNowMs - Date.now();
    }
    tabLeaseToken.value = created.tabLeaseToken;
    sessionStorage.setItem(
      SESSION_EXAM_KEY,
      JSON.stringify({
        attemptId: created.attemptId,
        tabLeaseToken: created.tabLeaseToken,
        exam: selectedExam.value,
        timeScale: selectedTimeScale.value,
      }),
    );
    localStorage.setItem(
      GLOBAL_EXAM_KEY,
      JSON.stringify({
        attemptId: created.attemptId,
        exam: selectedExam.value,
        timeScale: selectedTimeScale.value,
      }),
    );
    setupTabLock(created.attemptId);
    await pollExamState(created.attemptId);
    startPolling(created.attemptId);
  } catch (err) {
    statusNotice.value = err instanceof Error ? err.message : '无法开始考试，请稍后重试。';
  } finally {
    startingExam.value = false;
  }
}

const isAborting = ref(false);

async function cleanupAbortedExamState(attemptId: string, noticeText?: string) {
  await clearAllFailedSavesIdb(attemptId).catch(() => {});
  try {
    const rawSession = sessionStorage.getItem(SESSION_EXAM_KEY);
    if (!rawSession || JSON.parse(rawSession)?.attemptId === attemptId) {
      sessionStorage.removeItem(SESSION_EXAM_KEY);
    }
  } catch {
    sessionStorage.removeItem(SESSION_EXAM_KEY);
  }
  try {
    const rawGlobal = localStorage.getItem(GLOBAL_EXAM_KEY);
    if (!rawGlobal || JSON.parse(rawGlobal)?.attemptId === attemptId) {
      localStorage.removeItem(GLOBAL_EXAM_KEY);
    }
  } catch {
    localStorage.removeItem(GLOBAL_EXAM_KEY);
  }
  fullTrackAudioRef.value?.pause();
  autoplayBlocked.value = false;
  clearPendingTimers();
  stopTimers();
  broadcastChannel?.close();
  broadcastChannel = null;
  examNav.clearGuard(handleNavExit);
  isReadOnlyLocalTab.value = false;
  isDeadlineLocked.value = false;
  autoSubmitTriggered = false;
  examState.value = null;
  exitDialogOpen.value = false;
  const resolve = exitDialogResolve;
  exitDialogResolve = null;
  exitDialogPromise = null;
  if (resolve) {
    resolve(true);
  } else {
    statusNotice.value = noticeText ?? '已放弃本场模考，AI 与查词已解除锁定。';
  }
}

function stopTimers() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (deadlineTimer !== null) {
    clearInterval(deadlineTimer);
    deadlineTimer = null;
  }
}

function startPolling(attemptId: string) {
  stopTimers();
  pollTimer = window.setInterval(() => {
    void pollExamState(attemptId);
  }, 1000);
  // 150ms local deadline watcher guarantees immediate lock + in-flight flush + timely auto-submit (Day 4 #3)
  deadlineTimer = window.setInterval(() => {
    const st = examState.value;
    if (!st || st.status !== 'in_progress' || isAborting.value || isReadOnlyLocalTab.value || st.isReadOnlyTab) return;
    if (typeof st.examEndRealMs === 'number' && getApproxServerNowMs() >= st.examEndRealMs) {
      isDeadlineLocked.value = true;
      if (!autoSubmitTriggered && !isSubmitting.value && !isAborting.value) {
        autoSubmitTriggered = true;
        void executeSubmit(true);
      }
    }
  }, 150);
}

async function pollExamState(attemptId: string) {
  if (isSubmitting.value || isAborting.value) return;
  // Do not race a poll against active in-flight deadline saves
  if (isDeadlineLocked.value && (dirtySaves.size > 0 || inFlightSaves.size > 0)) return;

  const previous = examState.value;
  const query = new URLSearchParams({ tabLeaseToken: tabLeaseToken.value });
  if (
    previous?.attemptId === attemptId &&
    previous.status === 'in_progress' &&
    String(previous.clock.phase) !== 'FINISHED'
  ) {
    query.set('knownPhase', previous.clock.phase);
  }
  const res = await apiRequest<ExamStateRes>(`/api/exam/attempts/${attemptId}/state?${query}`);
  if (isAborting.value) return;
  if (res.status === 'aborted') {
    await cleanupAbortedExamState(attemptId, '本场模考已放弃，AI 与查词已解除锁定。');
    return;
  }
  if (previous?.attemptId === attemptId) {
    normalizeIncomingSections(res, previous, attemptId);
  } else {
    normalizeIncomingSections(res, null, attemptId);
  }
  if (typeof res.serverNowMs === 'number') {
    serverClockOffsetMs = res.serverNowMs - Date.now();
  }
  examState.value = res;
  if (res.isReadOnlyTab) {
    isReadOnlyLocalTab.value = true;
  }
  if (res.status === 'submitted' && res.frozenSnapshot) {
    hydrateAnswersFromServer(res.frozenSnapshot.answers ?? res.answers, true);
    hydrateInkFromServer(res.frozenSnapshot.inkByItem ?? res.inkByItem ?? {}, true);
  } else {
    hydrateAnswersFromServer(res.answers);
    hydrateInkFromServer(res.inkByItem);
  }

  // Trigger full-track audio ONCE when entering LISTENING phase (E02 & E04)
  const shouldPlay = res.status === 'in_progress' && !isReadOnlyLocalTab.value && res.clock.shouldPlayFullTrack;
  if (!shouldPlay) {
    fullTrackAudioRef.value?.pause();
    autoplayBlocked.value = false;
  }
  if (shouldPlay && res.audioUrl && !fullTrackStarted.value && !listeningFinishedOnClient.value) {
    fullTrackStarted.value = true;
    await nextTick();
    await tryAutoStartFullTrack(res.clock.expectedAudioOffsetMs);
  }

  // Handle deadline reached detected by server state poll
  if (String(res.clock.phase) === 'FINISHED' && res.status === 'in_progress' && !isReadOnlyLocalTab.value) {
    isDeadlineLocked.value = true;
    if (!autoSubmitTriggered) {
      autoSubmitTriggered = true;
      await executeSubmit(true);
      return;
    }
  }

  if (res.status === 'submitted') {
    localStorage.removeItem(GLOBAL_EXAM_KEY);
    stopTimers();
  }
}

async function tryAutoStartFullTrack(offsetMs: number) {
  const audio = fullTrackAudioRef.value;
  if (!audio || !examState.value) return;
  audio.playbackRate = 1.0; // Strictly 1.0x in exam mode (§5.2)

  // Never restart listening from 0 if offset has already passed track duration (E04)
  const targetSec = Math.max(0, offsetMs / 1000);
  if (Number.isFinite(audio.duration) && audio.duration > 0 && targetSec >= audio.duration - 0.2) {
    listeningFinishedOnClient.value = true;
    return;
  }

  const seekAndPlay = async () => {
    if (
      audio !== fullTrackAudioRef.value ||
      examState.value?.status !== 'in_progress' ||
      !examState.value.clock.shouldPlayFullTrack
    ) {
      return;
    }
    if (Number.isFinite(audio.duration) && audio.duration > 0 && targetSec >= audio.duration - 0.2) {
      listeningFinishedOnClient.value = true;
      return;
    }
    audio.currentTime = targetSec;
    try {
      await audio.play();
      autoplayBlocked.value = false;
    } catch {
      autoplayBlocked.value = true;
    }
  };

  if (audio.readyState >= 1) {
    await seekAndPlay();
  } else {
    audio.addEventListener('loadedmetadata', () => void seekAndPlay(), { once: true });
    audio.load();
  }
}

async function recoverBlockedAudio() {
  if (!examState.value || !fullTrackAudioRef.value) return;
  if (String(examState.value.clock.phase) !== 'LISTENING' || !examState.value.clock.shouldPlayFullTrack) return;
  const offsetMs = examState.value.clock.expectedAudioOffsetMs;
  const audio = fullTrackAudioRef.value;
  audio.playbackRate = 1.0;
  const targetSec = Math.max(0, offsetMs / 1000);
  if (Number.isFinite(audio.duration) && audio.duration > 0 && targetSec >= audio.duration - 0.2) {
    listeningFinishedOnClient.value = true;
    autoplayBlocked.value = false;
    statusNotice.value = '听力已播完，禁止重播。';
    return;
  }
  audio.currentTime = targetSec;
  await audio.play();
  autoplayBlocked.value = false;
  await apiRequest(`/api/exam/attempts/${examState.value.attemptId}/anomaly`, {
    method: 'POST',
    body: JSON.stringify({
      type: 'AUDIO_AUTOPLAY_BLOCKED_RECOVERED',
      detail: '浏览器拦截自动起播后，考生点击恢复按钮并按考场时钟精准接通。',
      expectedOffsetMs: offsetMs,
    }),
  });
  statusNotice.value = '已按考场时钟接通广播。';
}

function isHardLockError(msg: string): boolean {
  return /(403|409|LOCKED|READ_ONLY|SUBMITTED|NOT_OPEN|MISMATCH|DISABLED)/i.test(msg);
}

function mergePayload(base: PendingSavePayload | undefined, patch?: PendingSavePayload): PendingSavePayload {
  const next: PendingSavePayload = { ...(base ?? {}) };
  if (!patch) return next;
  if (patch.answerValue !== undefined) next.answerValue = patch.answerValue;
  if (patch.textDraft !== undefined) next.textDraft = patch.textDraft;
  if (patch.ink !== undefined) next.ink = patch.ink;
  return next;
}

function payloadFromRecord(rec: {
  answerValue?: string;
  textDraft?: string;
  ink?: PaperStroke[];
}): PendingSavePayload {
  return {
    ...(rec.answerValue !== undefined ? { answerValue: rec.answerValue } : {}),
    ...(rec.textDraft !== undefined ? { textDraft: rec.textDraft } : {}),
    ...(rec.ink !== undefined ? { ink: rec.ink } : {}),
  };
}

async function persistFailedSaveIdb(attemptId: string, task: PendingSaveTask) {
  const id = `${attemptId}:${task.itemId}`;
  const existing = await localDb.examPendingSaves.get(id);
  const payload = mergePayload(existing ? payloadFromRecord(existing) : undefined, task.payload);
  await localDb.examPendingSaves.put({
    id,
    attemptId,
    card: task.card,
    itemId: task.itemId,
    answerValue: payload.answerValue,
    textDraft: payload.textDraft,
    ink: payload.ink,
    clientEditedAtMs: task.clientEditedAtMs,
    clientActionId: task.clientActionId,
    updatedAt: Date.now(),
  });
}

async function clearFailedSaveIdb(attemptId: string, itemId: string) {
  await localDb.examPendingSaves.delete(`${attemptId}:${itemId}`);
}

async function clearAllFailedSavesIdb(attemptId: string) {
  await localDb.examPendingSaves.where('attemptId').equals(attemptId).delete();
}

function dispatchCardSave(itemId: string): Promise<void> {
  const existing = inFlightSaves.get(itemId);
  if (existing) return existing;

  const run = (async () => {
    while (dirtySaves.has(itemId)) {
      const task = dirtySaves.get(itemId)!;
      dirtySaves.delete(itemId);
      failedSaves.delete(itemId);
      inFlightTasks.set(itemId, task);
      if (!examState.value || !tabLeaseToken.value || isReadOnlyLocalTab.value) break;
      const attemptId = examState.value.attemptId;

      let saved = false;
      let lastErrMsg = '';
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const body: Record<string, unknown> = {
            card: task.card,
            itemId: task.itemId,
            clientActionId: task.clientActionId,
            clientEditedAtMs: task.clientEditedAtMs,
            tabLeaseToken: tabLeaseToken.value,
          };
          if (task.payload.answerValue !== undefined) body.answerValue = task.payload.answerValue;
          if (task.payload.textDraft !== undefined) body.textDraft = task.payload.textDraft;
          if (task.payload.ink !== undefined) body.ink = task.payload.ink;
          await apiRequest(`/api/exam/attempts/${attemptId}/card`, {
            method: 'PATCH',
            body: JSON.stringify(body),
          });
          saved = true;
          await clearFailedSaveIdb(attemptId, task.itemId);
          if (task.payload.textDraft !== undefined) {
            lastSavedText.set(task.itemId, task.payload.textDraft);
          }
          break;
        } catch (err) {
          const error = err as Error & { status?: number; code?: string };
          lastErrMsg = error instanceof Error ? error.message : '保存失败';
          // The server already accepted a newer edit: drop this stale operation and adopt the latest.
          if (error.status === 409 && error.code === 'STALE_EDIT') {
            statusNotice.value = '已舍弃过期作答操作，采用最新版本。';
            await clearFailedSaveIdb(attemptId, task.itemId);
            saved = true;
            const targetAttempt = attemptId;
            window.setTimeout(() => {
              if (
                examState.value?.attemptId === targetAttempt &&
                !dirtySaves.has(task.itemId) &&
                !failedSaves.has(task.itemId)
              ) {
                void pollExamState(targetAttempt).catch(() => {});
              }
            }, 0);
            break;
          }
          // Do not retry hard phase/permission rejections
          if (
            error.status === 403 ||
            error.status === 409 ||
            isHardLockError(lastErrMsg) ||
            (error.code !== undefined && isHardLockError(error.code))
          ) {
            statusNotice.value = lastErrMsg;
            await clearFailedSaveIdb(attemptId, task.itemId);
            saved = true;
            break;
          }
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 200));
          }
        }
      }

      if (!saved) {
        if (dirtySaves.has(itemId)) {
          // Preserve older fields from the failed attempt when a newer edit arrived mid-flight.
          const newer = dirtySaves.get(itemId)!;
          dirtySaves.set(itemId, {
            ...newer,
            payload: mergePayload(task.payload, newer.payload),
          });
        } else {
          // Retain failed save in BOTH memory AND IndexedDB so page reload NEVER drops 503 answers (Day 5 #2-2)!
          failedSaves.set(itemId, task);
          await persistFailedSaveIdb(attemptId, task);
        }
        saveErrorNotice.value = `同步失败（${lastErrMsg}）。已保存在本机，请重试同步后再交卷。`;
      } else if (failedSaves.size === 0) {
        saveErrorNotice.value = '';
      }
      syncPendingCounters();
    }
  })().finally(() => {
    inFlightTasks.delete(itemId);
    inFlightSaves.delete(itemId);
    syncPendingCounters();
  });

  inFlightSaves.set(itemId, run);
  syncPendingCounters();
  return run;
}

function scheduleCardSave(
  card: 'card1' | 'card2',
  itemId: string,
  payload: PendingSavePayload,
  immediate = false,
) {
  if (!examState.value || examState.value.status !== 'in_progress' || isReadOnlyLocalTab.value || isDeadlineLocked.value) {
    return;
  }
  let merged = mergePayload(inFlightTasks.get(itemId)?.payload);
  merged = mergePayload(merged, failedSaves.get(itemId)?.payload);
  merged = mergePayload(merged, dirtySaves.get(itemId)?.payload);
  const task: PendingSaveTask = {
    card,
    itemId,
    payload: mergePayload(merged, payload),
    clientEditedAtMs: getApproxServerNowMs(),
    clientActionId: newClientActionId(),
  };
  dirtySaves.set(itemId, task);
  failedSaves.delete(itemId);
  syncPendingCounters();

  const existingTimer = debounceTimers.get(itemId);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    debounceTimers.delete(itemId);
  }

  if (immediate) {
    void dispatchCardSave(itemId);
  } else {
    const timer = window.setTimeout(() => {
      debounceTimers.delete(itemId);
      void dispatchCardSave(itemId);
    }, 250);
    debounceTimers.set(itemId, timer);
  }
}

async function retryFailedSaves() {
  for (const [itemId, task] of failedSaves.entries()) {
    const dirty = dirtySaves.get(itemId);
    dirtySaves.set(
      itemId,
      dirty
        ? { ...dirty, payload: mergePayload(task.payload, dirty.payload) }
        : { ...task },
    );
  }
  failedSaves.clear();
  syncPendingCounters();
  await flushPendingSaves();
}

async function flushPendingSaves() {
  clearPendingTimers();

  // Re-enqueue any previously failed saves for consistency retry
  for (const [itemId, task] of failedSaves.entries()) {
    const dirty = dirtySaves.get(itemId);
    dirtySaves.set(
      itemId,
      dirty
        ? { ...dirty, payload: mergePayload(task.payload, dirty.payload) }
        : task,
    );
  }
  failedSaves.clear();

  if (examState.value && examState.value.status === 'in_progress' && !isReadOnlyLocalTab.value && !isDeadlineLocked.value) {
    const nowServer = getApproxServerNowMs();
    for (const { id, card } of freeFields.value) {
      const textDraft = texts.value[id] ?? '';
      if (textDraft !== (lastSavedText.get(id) ?? '') && !dirtySaves.has(id)) {
        dirtySaves.set(id, {
          card,
          itemId: id,
          payload: { textDraft },
          clientEditedAtMs: nowServer,
          clientActionId: newClientActionId(),
        });
      }
    }
    const wId = writingItemId.value;
    const tId = translationItemId.value;
    const phaseNow = String(examState.value.clock.phase);
    const writingOpen = useBooklet.value ? phaseNow === 'WRITING' : examState.value.clock.canEditCard1;
    const translationOpen = useBooklet.value ? phaseNow === 'READING_TRANSLATION' : examState.value.clock.canEditCard2;
    if (
      writingOpen &&
      (texts.value[wId] ?? '') !== (lastSavedText.get(wId) ?? '') &&
      !dirtySaves.has(wId)
    ) {
      dirtySaves.set(wId, {
        card: 'card1',
        itemId: wId,
        payload: { textDraft: texts.value[wId] ?? '' },
        clientEditedAtMs: nowServer,
        clientActionId: newClientActionId(),
      });
    }
    if (
      translationOpen &&
      (texts.value[tId] ?? '') !== (lastSavedText.get(tId) ?? '') &&
      !dirtySaves.has(tId)
    ) {
      dirtySaves.set(tId, {
        card: 'card2',
        itemId: tId,
        payload: { textDraft: texts.value[tId] ?? '' },
        clientEditedAtMs: nowServer,
        clientActionId: newClientActionId(),
      });
    }
  }

  while (dirtySaves.size > 0 || inFlightSaves.size > 0) {
    const promises: Promise<void>[] = [];
    for (const itemId of [...dirtySaves.keys()]) {
      promises.push(dispatchCardSave(itemId));
    }
    for (const p of inFlightSaves.values()) {
      promises.push(p);
    }
    await Promise.allSettled(promises);
  }
  syncPendingCounters();
}

async function executeSubmit(isAutoDeadlineSubmit = false) {
  if (!examState.value || isSubmitting.value || isAborting.value || isReadOnlyLocalTab.value || examState.value.isReadOnlyTab) return;
  isSubmitting.value = true;
  const attemptId = examState.value.attemptId;
  let abortedDuringSubmit = false;
  try {
    // 1. Wait for ALL pending, failed-retry, and in-flight card saves to settle BEFORE /submit
    await flushPendingSaves();
    if (isAborting.value) return;

    // 2. Pre-submit consistency guard (Day 4 #2): NEVER silently freeze an empty snapshot if saves failed!
    if (failedSaves.size > 0) {
      if (!isAutoDeadlineSubmit) {
        statusNotice.value = `存在 ${failedSaves.size} 项未同步作答，已阻止空卷交卷；请重试同步后再交卷。`;
        return;
      }
      // On forced deadline auto-submit with unrecoverable network failure, record SAVE_SYNC_FAILED anomaly
      await apiRequest(`/api/exam/attempts/${attemptId}/anomaly`, {
        method: 'POST',
        body: JSON.stringify({
          type: 'SAVE_SYNC_FAILED',
          detail: `到时自动交卷时仍有 ${failedSaves.size} 项作答未能同步落盘。`,
        }),
      }).catch(() => {});
    }

    try {
      await apiRequest(`/api/exam/attempts/${attemptId}/submit`, {
        method: 'POST',
        body: JSON.stringify({
          tabLeaseToken: tabLeaseToken.value,
        }),
      });
    } catch (err) {
      const code = (err as Error & { code?: string })?.code;
      if (code === 'EXAM_ALREADY_ABORTED') {
        abortedDuringSubmit = true;
        await cleanupAbortedExamState(attemptId, '本场模考已放弃，AI 与查词已解除锁定。');
        return;
      }
      if (code !== 'EXAM_ALREADY_SUBMITTED') {
        statusNotice.value = err instanceof Error ? err.message : '交卷失败，请稍后重试。';
        return;
      }
    }
    await clearAllFailedSavesIdb(attemptId);
    localStorage.removeItem(GLOBAL_EXAM_KEY);
    stopTimers();
  } finally {
    isSubmitting.value = false;
  }
  if (!abortedDuringSubmit && !isAborting.value) {
    await pollExamState(attemptId);
  }
}

async function manualSubmit() {
  await executeSubmit(false);
}

async function restoreActiveExamOnMount() {
  // 1. Same-tab reload recovery via sessionStorage (preserves owner tabLeaseToken!)
  const rawSession = sessionStorage.getItem(SESSION_EXAM_KEY);
  if (rawSession) {
    try {
      const saved = JSON.parse(rawSession) as {
        attemptId: string;
        tabLeaseToken: string;
        exam: string;
        timeScale: number;
      };
      selectedExam.value = saved.exam;
      selectedTimeScale.value = saved.timeScale;
      tabLeaseToken.value = saved.tabLeaseToken;

      const state = await apiRequest<ExamStateRes>(
        `/api/exam/attempts/${saved.attemptId}/state?tabLeaseToken=${encodeURIComponent(saved.tabLeaseToken)}`,
      );
      normalizeIncomingSections(state, null, saved.attemptId);
      examState.value = state;

      // Day 5 #2-2: Restore any 503-failed pending saves from IndexedDB BEFORE server hydration!
      if (state.status === 'in_progress') {
        const localPending = await localDb.examPendingSaves.where('attemptId').equals(saved.attemptId).toArray();
        for (const rec of localPending) {
          const clientActionId = rec.clientActionId ?? newClientActionId();
          if (!rec.clientActionId) {
            await localDb.examPendingSaves.put({ ...rec, clientActionId });
          }
          failedSaves.set(rec.itemId, {
            card: rec.card,
            itemId: rec.itemId,
            payload: payloadFromRecord(rec),
            clientEditedAtMs: rec.clientEditedAtMs,
            clientActionId,
          });
          if (rec.textDraft !== undefined) texts.value[rec.itemId] = rec.textDraft;
          if (rec.answerValue !== undefined) choicesByItem.value[rec.itemId] = rec.answerValue;
          if (rec.ink !== undefined) inkByItem.value[rec.itemId] = rec.ink;
        }
        if (localPending.length > 0) {
          saveErrorNotice.value = `已恢复 ${localPending.length} 项待同步作答，请重试同步后再交卷。`;
        }
        syncPendingCounters();
      }

      if (state.status === 'submitted' && state.frozenSnapshot) {
        hydrateAnswersFromServer(state.frozenSnapshot.answers ?? state.answers, true);
        hydrateInkFromServer(state.frozenSnapshot.inkByItem ?? state.inkByItem ?? {}, true);
      } else {
        hydrateAnswersFromServer(state.answers);
        hydrateInkFromServer(state.inkByItem);
      }

      if (state.status === 'in_progress') {
        // Record reload anomaly (E04) & resume unified clock without restarting listening!
        await apiRequest(`/api/exam/attempts/${saved.attemptId}/anomaly`, {
          method: 'POST',
          body: JSON.stringify({
            type: 'PAGE_RELOAD',
            detail: '模考期间刷新页面，已按统一时钟恢复进度且未重头播放听力。',
            expectedOffsetMs: state.clock.expectedAudioOffsetMs,
          }),
        });
        statusNotice.value = '已恢复进行中的模考并记录刷新中断；听力从原进度续播。';
        setupTabLock(saved.attemptId);
        await pollExamState(saved.attemptId);
        startPolling(saved.attemptId);
      } else if (state.status === 'submitted') {
        localStorage.removeItem(GLOBAL_EXAM_KEY);
      }
      return;
    } catch {
      sessionStorage.removeItem(SESSION_EXAM_KEY);
    }
  }

  // 2. Second-tab detection via localStorage (NO owner tabLeaseToken -> enters strict read-only mode!)
  const rawGlobal = localStorage.getItem(GLOBAL_EXAM_KEY);
  if (rawGlobal) {
    try {
      const saved = JSON.parse(rawGlobal) as {
        attemptId: string;
        exam: string;
        timeScale: number;
      };
      const state = await apiRequest<ExamStateRes>(`/api/exam/attempts/${saved.attemptId}/state`);
      normalizeIncomingSections(state, null, saved.attemptId);
      if (state.status === 'in_progress') {
        selectedExam.value = saved.exam;
        selectedTimeScale.value = saved.timeScale;
        tabLeaseToken.value = '';
        isReadOnlyLocalTab.value = true;
        examState.value = state;
        hydrateAnswersFromServer(state.answers);
        hydrateInkFromServer(state.inkByItem);
        statusNotice.value = '其他标签页正在进行本场模考，当前页只读，禁止修改或交卷。';
        setupTabLock(saved.attemptId);
        startPolling(saved.attemptId);
      } else {
        localStorage.removeItem(GLOBAL_EXAM_KEY);
      }
    } catch {
      localStorage.removeItem(GLOBAL_EXAM_KEY);
    }
  }
}

function askExitConfirmation(): Promise<boolean> {
  if (exitDialogPromise) return exitDialogPromise;
  exitError.value = '';
  exitDialogOpen.value = true;
  exitDialogPromise = new Promise<boolean>((resolve) => {
    exitDialogResolve = resolve;
  });
  return exitDialogPromise;
}

async function confirmExitDialog() {
  if (exitSaving.value) return;
  exitSaving.value = true;
  exitError.value = '';
  try {
    // Wait for every queued/in-flight card save (and local failed-save persistence) before leaving.
    await flushPendingSaves();
  } catch (err) {
    exitError.value = err instanceof Error ? err.message : '离场前保存出现异常。';
  } finally {
    exitSaving.value = false;
  }
  exitDialogOpen.value = false;
  const resolve = exitDialogResolve;
  exitDialogResolve = null;
  exitDialogPromise = null;
  resolve?.(true);
}

async function abortExamDialog() {
  if (exitSaving.value || isAborting.value) return;
  if (isReadOnlyLocalTab.value || examState.value?.isReadOnlyTab) {
    exitError.value = '当前为只读标签页，请在原考试标签页放弃或交卷。';
    return;
  }
  const attemptId = examState.value?.attemptId;
  if (!attemptId) {
    cancelExitDialog();
    return;
  }
  exitSaving.value = true;
  isAborting.value = true;
  exitError.value = '';
  stopTimers();
  try {
    await apiRequest(`/api/exam/attempts/${encodeURIComponent(attemptId)}/abort`, {
      method: 'POST',
      body: JSON.stringify({ tabLeaseToken: tabLeaseToken.value }),
    });
    broadcastChannel?.postMessage({ type: 'EXAM_ABORTED', attemptId });
    await cleanupAbortedExamState(attemptId);
  } catch (err) {
    const code = (err as Error & { code?: string })?.code;
    if (code === 'EXAM_ALREADY_SUBMITTED') {
      exitDialogOpen.value = false;
      isAborting.value = false;
      await pollExamState(attemptId);
      return;
    }
    exitError.value = err instanceof Error ? err.message : '放弃模考失败，请稍后重试。';
    if (examState.value?.status === 'in_progress') {
      startPolling(attemptId);
    }
  } finally {
    isAborting.value = false;
    exitSaving.value = false;
  }
}

function cancelExitDialog() {
  if (exitSaving.value) return;
  exitDialogOpen.value = false;
  const resolve = exitDialogResolve;
  exitDialogResolve = null;
  exitDialogPromise = null;
  resolve?.(false);
}

function handleNavExit() {
  void router.push('/');
}

onBeforeRouteLeave(async () => {
  if (examState.value?.status !== 'in_progress') return true;
  const confirmed = await askExitConfirmation();
  return confirmed;
});

function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (examState.value?.status !== 'in_progress') return;
  event.preventDefault();
  event.returnValue = '';
}

watch(
  () => examState.value?.status,
  (status) => {
    if (status === 'in_progress') examNav.setGuard(true, handleNavExit);
    else examNav.clearGuard(handleNavExit);
  },
  { immediate: true },
);

onMounted(() => {
  void restoreActiveExamOnMount();
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('beforeunload', handleBeforeUnload);
});

function onVisibilityChange() {
  if (document.hidden && examState.value && examState.value.status === 'in_progress' && !isReadOnlyLocalTab.value) {
    void apiRequest(`/api/exam/attempts/${examState.value.attemptId}/anomaly`, {
      method: 'POST',
      body: JSON.stringify({ type: 'TAB_BACKGROUNDED', detail: '模考期间页面切入后台' }),
    });
  }
}

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange);
  window.removeEventListener('beforeunload', handleBeforeUnload);
  if (exitDialogResolve) {
    exitDialogResolve(false);
    exitDialogResolve = null;
    exitDialogPromise = null;
  }
  examNav.clearGuard(handleNavExit);
  clearPendingTimers();
  stopTimers();
  broadcastChannel?.close();
});
</script>

<template>
  <div :class="compactExamStage ? 'paper-shell exam-stage' : 'page-shell'">
    <!-- Setup Bar -->
    <div v-if="examState?.status !== 'in_progress'" class="panel">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 class="page-title">仿真考场</h1>
          <p class="exam-entry-rules">听力只播一次。考中禁用 AI 与查词，交卷后可看讲解。</p>
        </div>

        <div class="flex flex-wrap items-center gap-2 text-xs">
          <select v-model="selectedExam" class="rounded-lg border border-stone-300 bg-paper px-2.5 py-1.5 font-medium" aria-label="选择试卷">
            <template v-if="previewDemo">
              <option value="CET4">示例 · 四级（140 分钟）</option>
              <option v-if="previewReserved" value="CET6">示例 · 六级（145 分钟）</option>
              <option v-if="previewReserved" value="NETEM1">示例 · 考研英语一（180 分钟）</option>
              <option v-if="previewReserved" value="NETEM2">示例 · 考研英语二（180 分钟）</option>
            </template>
            <option v-for="p in availablePapers" :key="p.paperId" :value="p.paperId">
              {{ p.label }}
            </option>
            <option v-if="!availablePapers.length && !previewDemo" value="" disabled>暂无可开考真题</option>
          </select>
          <select v-if="debugClock" v-model.number="selectedTimeScale" class="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 font-medium text-amber-950" aria-label="时钟倍速">
            <option :value="1">1x 正常时钟</option>
            <option :value="60">60x 测试时钟</option>
            <option :value="300">300x 快速时钟</option>
          </select>
          <button
            type="button"
            class="btn-primary"
            :disabled="!canStartExam || startingExam"
            @click="startExamSimulation"
          >
            {{ startingExam ? '正在准备…' : '开始仿真' }}
          </button>
        </div>
      </div>

      <div class="exam-entry-timeline" aria-label="四级仿真流程">
        <span class="exam-entry-step"><b>1 · 写作</b> 30 分钟</span>
        <span class="exam-entry-step"><b>2 · 听力</b> 25 分钟</span>
        <span class="exam-entry-step"><b>3 · 阅读</b> 40 分钟</span>
        <span class="exam-entry-step"><b>4 · 翻译</b> 30 分钟</span>
      </div>
    </div>

    <div v-if="statusNotice" class="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-950">
      {{ statusNotice }}
    </div>

    <div
      v-if="failedSaveCount > 0 || saveErrorNotice"
      class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-1.5 text-xs text-red-900"
    >
      <span>{{ saveErrorNotice || `有 ${failedSaveCount} 项作答未同步，交卷前请重试。` }}</span>
      <button
        type="button"
        class="rounded-md bg-wrong px-2.5 py-1 font-semibold text-wrong-fg hover:opacity-90"
        @click="retryFailedSaves"
      >
        重试同步未保存作答（{{ failedSaveCount }}）
      </button>
    </div>

    <!-- Active Exam Stage -->
    <template v-if="examState">
      <template v-if="!examState.frozenSnapshot">
      <!-- Hidden Full-Track Audio (NO progress bar, NO subtitles, NO speed control per §5.2) -->
      <audio
        v-if="examState.audioUrl && examState.status === 'in_progress' && examState.clock.canViewListening"
        ref="fullTrackAudioRef"
        :src="examState.audioUrl"
        preload="auto"
        @ended="listeningFinishedOnClient = true"
      />

      <!-- Authoritative Exam Clock Header -->
      <div class="exam-clock-bar">
        <div class="flex min-w-0 items-center gap-2">
          <Clock class="h-4 w-4 shrink-0 text-stone-600" />
          <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <div class="exam-clock-time">{{ examState.clock.displayClock }}</div>
            <div class="exam-clock-meta">
              当前阶段：<strong class="font-semibold text-stone-800">{{ phaseLabels[examState.clock.phase] ?? examState.clock.phase }}</strong> · 剩余 {{ formatRemaining(examState.clock.phaseRemainingMs) }}
            </div>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span class="exam-clock-lock">
            辅助功能已锁定
          </span>
          <span v-if="pendingSaveCount > 0" class="exam-clock-pending">
            同步中（{{ pendingSaveCount }}）
          </span>
          <button
            v-if="examState.status === 'in_progress'"
            type="button"
            :disabled="isSubmitting || isReadOnlyLocalTab || examState.isReadOnlyTab"
            class="exam-submit-btn"
            @click="manualSubmit"
          >
            {{ isSubmitting ? '交卷中...' : '确认交卷' }}
          </button>
        </div>
      </div>

      <!-- Autoplay-Blocked Single Recovery Button (E04) -->
      <div
        v-if="autoplayBlocked && examState.clock.shouldPlayFullTrack && examState.clock.phase === 'LISTENING'"
        class="exam-notice-compact justify-between font-semibold"
      >
        <div class="flex min-w-0 items-center gap-1.5">
          <Volume2 class="h-4 w-4 shrink-0 text-wrong" />
          <span>自动播音被拦截，请点击接通（按考场时钟续播）。</span>
        </div>
        <button
          type="button"
          class="shrink-0 rounded-md bg-wrong px-2.5 py-1 text-xs font-semibold text-wrong-fg hover:opacity-90"
          @click="recoverBlockedAudio"
        >
          接通广播
        </button>
      </div>

      <!-- Stop-Writing / Buffer / Sealed Lock Banner (E03) -->
      <div
        v-if="lockBannerMessage"
        class="exam-notice-compact font-semibold"
      >
        <Lock class="h-3.5 w-3.5 shrink-0" />
        <span>
          {{ lockBannerMessage }}
        </span>
      </div>

      <template v-if="useBooklet">
        <ExamBooklet
          v-if="bookletSections.length"
          :key="bookletKey"
          :attempt-id="examState.attemptId"
          :sections="bookletSections"
          :answers="choicesByItem"
          :texts="texts"
          :ink-by-item="inkByItem"
          :readonly="bookletReadonly"
          @choose="handleBookletChoose"
          @text="handleBookletText"
          @blur-text="handleBookletBlur"
          @ink-change="handleBookletInkChange"
        />
      </template>

      <div v-else class="grid items-start gap-4" :class="isOfficialPaper && sections.length ? 'lg:grid-cols-[minmax(0,1.35fr)_minmax(340px,1fr)]' : 'md:grid-cols-2'">
        <div v-if="freeExam" class="panel space-y-4">
          <h2 class="font-bold">答题区</h2>
          <AnswerGrid :rows="objectiveItems" :answers="choicesByItem" :disabled="isCard2Disabled"
            @choose="(id, choice) => fillChoice('card2', id, choice)" />
          <label v-for="field in freeFields" :key="field.id" class="block text-sm">
            {{ field.label }}
            <textarea v-model="texts[field.id]" :disabled="isCard2Disabled" rows="5"
              class="mt-2 block w-full rounded-xl border bg-paper p-3"
              @input="scheduleCardSave(field.card, field.id, {textDraft: texts[field.id]}, false)"
              @blur="scheduleCardSave(field.card, field.id, {textDraft: texts[field.id]}, true)" />
          </label>
        </div>
        <!-- Answer Card 1: Writing + Listening -->
        <div v-if="!freeExam && (!isOfficialPaper || examState.clock.canEditCard1)" class="space-y-3 panel">
          <div class="flex flex-wrap items-center justify-between gap-1">
            <h2 class="text-sm font-bold text-stone-900">答题卡 1 · 写作与听力</h2>
            <span
              class="shrink-0 whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-semibold"
              :class="isCard1Disabled ? 'bg-stone-100 text-stone-500' : 'bg-stone-100 text-stone-900'"
            >
              {{ isCard1Disabled ? '已锁定' : '可填答' }}
            </span>
          </div>

          <textarea
            v-model="writingText"
            rows="4"
            :disabled="isCard1Disabled"
            placeholder="作文区（收卡 1 后锁定）"
            class="w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm disabled:opacity-50"
            @input="scheduleCardSave('card1', writingItemId, { textDraft: writingText }, false)"
            @blur="scheduleCardSave('card1', writingItemId, { textDraft: writingText }, true)"
          />

          <div v-if="examState.clock.canViewListening" class="space-y-2 border-t border-stone-100 pt-3">
            <div class="text-xs font-semibold text-stone-600">听力填涂区（仅填涂计分）</div>
            <AnswerGrid :rows="gridRows('card1')" :answers="choicesByItem" :disabled="isCard1Disabled"
              @choose="(id, choice) => fillChoice('card1', id, choice)" />
          </div>
          <div v-else class="rounded-lg bg-stone-100 p-3 text-xs text-stone-500">
            当前阶段不可查看听力试题。
          </div>
        </div>

        <!-- Answer Card 2: Reading + Translation -->
        <div v-if="!freeExam && (!isOfficialPaper || examState.clock.canEditCard2)" class="space-y-3 panel">
          <div class="flex flex-wrap items-center justify-between gap-1">
            <h2 class="text-sm font-bold text-stone-900">答题卡 2 · 阅读与翻译</h2>
            <span
              class="shrink-0 whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-semibold"
              :class="isCard2Disabled ? 'bg-stone-100 text-stone-500' : 'bg-stone-100 text-stone-900'"
            >
              {{ isCard2Disabled ? '未开放 / 已锁定' : '可填答' }}
            </span>
          </div>

          <template v-if="examState.clock.canViewReadingTranslation">
            <AnswerGrid :rows="gridRows('card2')" :answers="choicesByItem" :disabled="isCard2Disabled"
              @choose="(id, choice) => fillChoice('card2', id, choice)" />
            <label class="block text-sm font-semibold">汉译英</label>
            <textarea
              v-model="translationText"
              rows="4"
              :disabled="isCard2Disabled"
              placeholder="答题卡 2 翻译区"
              class="w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm disabled:opacity-50"
              @input="scheduleCardSave('card2', translationItemId, { textDraft: translationText }, false)"
              @blur="scheduleCardSave('card2', translationItemId, { textDraft: translationText }, true)"
            />
          </template>
          <div v-else class="rounded-lg bg-stone-100 p-4 text-xs text-stone-500">
            收卡 1 后开放答题卡 2。
          </div>
        </div>
      </div>

      </template>
      <!-- Frozen Submission Snapshot & Anomaly Report (E04 / E05) -->
      <div
        v-if="examState.frozenSnapshot"
        class="rounded-2xl border border-emerald-200 bg-paper p-5 text-sm shadow-xs"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2 font-bold text-emerald-900">
            <CheckCircle2 class="h-5 w-5 text-emerald-600" />
            <span :data-snapshot="examState.frozenSnapshot.snapshotId">{{ examState.strictCompletionValid ? '完成' : '已交卷' }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <RouterLink
              v-if="isOfficialPaper"
              :to="{
                path: '/ai',
                query: {
                  paperId: examState.paperId,
                  attemptId: examState.attemptId,
                  prompt: '我刚刚完成了整卷模考，请读取我的本次作答与四维学情画像，按题型诊断主要失分点，并生成一个可交互的「模考复盘与提分专项训练」工作区。',
                  autoSend: '1',
                },
              }"
              class="btn-ai-outline"
              data-exam-ai-diagnosis
            >
              <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
              AI 整卷复盘诊断
            </RouterLink>
            <span
              v-if="!examState.strictCompletionValid"
              class="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900"
            >
              <ShieldAlert class="h-3.5 w-3.5" />
              含 {{ examState.anomalies.length }} 条异常中断记录
            </span>
          </div>
        </div>
        <p class="mt-2 text-xs text-stone-600">
          已提交 {{ examState.frozenSnapshot.answeredCount }} 项。{{ examState.frozenSnapshot.practiceScoreNotice }}
        </p>
        <p v-if="useBooklet && !isOfficialPaper" class="mt-1 text-xs text-stone-500">
          示例卷，不计官方分数。
        </p>

        <ExamBooklet
          v-if="useBooklet && bookletSections.length"
          :key="`review:${examState.attemptId}`"
          class="mt-4"
          :attempt-id="examState.attemptId"
          :sections="bookletSections"
          :answers="choicesByItem"
          :texts="texts"
          :ink-by-item="inkByItem"
          :readonly="true"
          :review="bookletReview"
          :ai-explain="isOfficialPaper"
          @explain="openReviewExplanation"
        />

        <div
          v-if="isOfficialPaper && selectedReviewAiItem"
          ref="reviewAiPanelWrapRef"
          class="exam-review-ai mt-4"
          data-review-ai-panel
        >
          <div class="exam-review-ai__head">
            <div class="exam-review-ai__title">
              <Sparkles class="h-4 w-4" aria-hidden="true" />
              <span>{{ selectedReviewAiItem.label }} · {{ selectedReviewAiItem.sectionTitle }} · AI 讲解</span>
            </div>
            <button type="button" class="exam-review-ai__close" @click="closeReviewExplanation">
              <X class="h-3.5 w-3.5" aria-hidden="true" /> 收起
            </button>
          </div>
          <AiTutorPanel
            :key="selectedReviewAiItem.itemId"
            ref="reviewAiPanelRef"
            :title="`${selectedReviewAiItem.label} · ${selectedReviewAiItem.kindLabel}讲解`"
            action-label="再次讲解"
            placeholder="追问本题依据、选项或修改建议…"
            :explain-prompt="selectedReviewAiPrompt"
            :get-context="getReviewAiContext"
            :on-client-action="handleReviewClientAction"
            :chat-query="reviewAiChatQuery"
            :cancel-on-unmount="true"
          />
        </div>

        <details v-if="!useBooklet && examState.frozenSnapshot.review?.length" class="mt-4">
          <summary class="cursor-pointer font-semibold">客观题复盘 · 答对 {{ examState.frozenSnapshot.review.filter(r => r.correct === r.chosen).length }} / {{ examState.frozenSnapshot.review.length }} 题</summary>
          <div class="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div v-for="r in examState.frozenSnapshot.review" :key="r.no" class="rounded-lg bg-paper p-2 text-xs"
              :class="r.correct !== r.chosen && 'text-red-800'">{{ r.no }} · {{ r.chosen || '未答' }} / 正解 {{ r.correct }}</div>
          </div>
        </details>
        <div
          v-if="examState.frozenSnapshot.answers && examState.frozenSnapshot.answers.length > 0"
          class="mt-4 space-y-1 rounded-lg bg-paper p-3 text-xs text-stone-700"
        >
          <div class="font-semibold text-stone-800">交卷作答明细</div>
          <div v-for="ans in examState.frozenSnapshot.answers" :key="ans.itemId">
            <span class="font-mono font-semibold">{{ answerLabel(ans.itemId) }}</span>：{{ ans.text || ans.answer }}
          </div>
        </div>
        <div v-if="examState.anomalies.length > 0" class="mt-2 space-y-1 text-xs text-amber-900">
          <div v-for="(a, idx) in examState.anomalies" :key="idx" class="flex items-center gap-1.5">
            <AlertTriangle class="h-3.5 w-3.5" />
            <span :data-anomaly="a.type">{{ a.detail }}</span>
          </div>
        </div>
      </div>
    </template>

    <div
      v-if="exitDialogOpen"
      class="exam-exit-backdrop"
      role="presentation"
      @click.self="cancelExitDialog"
    >
      <div
        class="exam-exit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="exam-exit-title"
      >
        <h2 id="exam-exit-title" class="exam-exit-title">退出考场？</h2>
        <p class="exam-exit-text">考场计时由服务端推进，离开不会暂停，确认退出？若不再继续，可直接放弃本场并解除 AI 与查词锁定。</p>
        <p v-if="exitError" class="exam-exit-error" role="alert">{{ exitError }}</p>
        <div class="exam-exit-actions">
          <button
            type="button"
            class="exam-exit-btn exam-exit-btn--stay"
            :disabled="exitSaving"
            @click="cancelExitDialog"
          >
            继续作答
          </button>
          <button
            type="button"
            class="exam-exit-btn exam-exit-btn--leave"
            :disabled="exitSaving"
            @click="confirmExitDialog"
          >
            {{ exitSaving ? '正在保存…' : '确认退出' }}
          </button>
          <button
            v-if="!isReadOnlyLocalTab && !examState?.isReadOnlyTab"
            type="button"
            class="exam-exit-btn exam-exit-btn--confirm"
            :disabled="exitSaving"
            data-exam-abort
            @click="abortExamDialog"
          >
            {{ exitSaving ? '处理中…' : '放弃本场' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.exam-stage {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
  max-width: 1220px;
  padding: 0.45rem clamp(0.55rem, 1.2vw, 0.95rem) calc(4rem + env(safe-area-inset-bottom));
  border: 1px solid var(--paper-edge);
  box-shadow: 0 12px 28px -24px rgba(0, 0, 0, 0.4);
}

.exam-stage > audio {
  display: none;
}

.exam-stage :deep(.paper-shell[data-exam-booklet]) {
  max-width: none;
  margin: 0;
  padding: 0;
  border: 0;
  box-shadow: none;
  background-color: transparent;
  background-image: none;
}

.exam-entry-rules {
  margin-top: 0.25rem;
  font-size: 0.72rem;
  line-height: 1.4;
  color: var(--paper-muted);
}

.exam-review-ai {
  border: 1px solid var(--ai-bd, #d8ccf5);
  border-radius: 0.75rem;
  background: var(--paper-surface);
  padding: 0.6rem;
}

.exam-review-ai__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.4rem;
}

.exam-review-ai__title {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.82rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.exam-review-ai__title svg {
  color: var(--ai, #5b3fd6);
}

.exam-review-ai__close {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  min-height: 30px;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: transparent;
  padding: 0.1rem 0.55rem;
  font-size: 0.72rem;
  color: var(--paper-ink-soft);
}

.exam-clock-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem 0.75rem;
  min-width: 0;
  padding: 0.2rem 0.15rem 0.4rem;
  border-bottom: 1px solid var(--paper-rule);
  color: var(--paper-ink);
}

.exam-clock-time {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 1rem;
  font-weight: 700;
  line-height: 1;
}

.exam-clock-meta {
  font-size: 0.7rem;
  line-height: 1.35;
  color: var(--paper-muted);
}

.exam-clock-lock,
.exam-clock-pending {
  border-radius: 999px;
  padding: 0.1rem 0.5rem;
  line-height: 1.35;
  white-space: nowrap;
}

.exam-clock-lock {
  border: 1px solid var(--paper-rule);
  background: var(--paper-surface);
  color: var(--paper-muted);
}

.exam-clock-pending {
  border: 1px solid var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn);
}

.exam-submit-btn {
  flex-shrink: 0;
  white-space: nowrap;
  border-radius: 0.375rem;
  background: var(--brand);
  padding: 0.3rem 0.65rem;
  color: var(--brand-fg);
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.25;
}

.exam-submit-btn:hover {
  background: var(--brand-hover);
}

.exam-submit-btn:disabled {
  opacity: 0.4;
}

.exam-notice-compact {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  border-radius: 0.5rem;
  border: 1px solid var(--wrong-bd);
  background: var(--wrong-bg);
  padding: 0.35rem 0.6rem;
  font-size: 0.75rem;
  line-height: 1.4;
  color: var(--wrong);
}

.exam-exit-backdrop {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(28, 24, 18, 0.42);
}

.exam-exit-dialog {
  width: min(26rem, 100%);
  padding: 1.1rem 1.15rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.5rem;
  background-color: var(--paper-surface);
  color: var(--paper-ink);
  box-shadow: 0 22px 48px -28px rgba(0, 0, 0, 0.55);
}

.exam-exit-title {
  margin: 0;
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 1.05rem;
  font-weight: 700;
}

.exam-exit-text {
  margin: 0.45rem 0 0;
  font-size: 0.86rem;
  line-height: 1.6;
  color: var(--paper-ink-soft);
}

.exam-exit-error {
  margin: 0.5rem 0 0;
  font-size: 0.78rem;
  color: var(--wrong);
}

.exam-entry-timeline {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
  gap: 0.5rem;
  margin-top: 0.9rem;
  padding-top: 0.8rem;
  border-top: 1px solid var(--paper-rule-soft);
}

.exam-entry-step {
  display: inline-flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.4rem;
  padding: 0.45rem 0.65rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 6px;
  background: var(--paper-subtle);
  font-size: 0.78rem;
  color: var(--paper-muted);
}

.exam-entry-step b {
  color: var(--paper-ink);
  font-weight: 600;
}

.exam-exit-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1rem;
}

.exam-exit-btn {
  min-height: 44px;
  padding: 0 0.85rem;
  border: 1px solid var(--paper-rule);
  border-radius: 2px;
  font-size: 0.84rem;
  font-weight: 600;
}

.exam-exit-btn--stay {
  background: transparent;
  color: var(--paper-ink);
}

.exam-exit-btn--leave {
  background: var(--paper-subtle);
  color: var(--paper-ink);
}

.exam-exit-btn--confirm {
  border-color: var(--wrong);
  background: var(--wrong);
  color: var(--wrong-fg);
}

.exam-exit-btn:disabled {
  opacity: 0.55;
}
</style>
