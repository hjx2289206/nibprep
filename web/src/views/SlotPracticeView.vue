<script setup lang="ts">
import { previewReserved, useOfficialCatalog } from '../api/useOfficialCatalog';
import { useRoute } from 'vue-router';
import { computed, nextTick, onActivated, onMounted, ref, watch } from 'vue';
import { BookOpenText, CheckCircle2, Lightbulb, Lock, RotateCcw, Sparkles } from 'lucide-vue-next';
import { apiRequest, makeActionId } from '../api/client';
import PaperPage from '../components/PaperPage.vue';
import PaperBank from '../components/PaperBank.vue';
import PaperIconBtn from '../components/PaperIconBtn.vue';
import PracticeDrawer from '../components/PracticeDrawer.vue';
import PracticeTimer from '../components/PracticeTimer.vue';
import ThemeToggle from '../components/ThemeToggle.vue';
import VocabPopover from '../components/VocabPopover.vue';
import { usePracticeVocab } from '../api/usePracticeVocab';
import AiTutorPanel from '../components/ai/AiTutorPanel.vue';
import AiSceneDock from '../components/ai/AiSceneDock.vue';
import AiSceneLayer from '../components/ai/AiSceneLayer.vue';
import { PAGE_ACTIONS } from '@shared/ai/pageActionConstants';
import { usePracticeFocusMode } from '../composables/usePracticeFocusMode';
import { usePracticeShortcuts } from '../composables/usePracticeShortcuts';
import { usePageCapability, validateSceneTarget } from '../composables/usePageCapability';
import { useTeachingSceneController } from '../composables/useTeachingSceneController';
import { consumeQueuedPaperScene, peekQueuedPaperScene, useAiStore } from '../stores/ai';
import { trackLearning } from '../composables/useLearningTracker';
import type { AiClientActionOutcome, AiClientActionPayload } from '../composables/useAiRuntime';
import type { AiClientContext } from '../api/ai';

interface Day3Res {
  wordBank: {
    paperId: string;
    blanks: Array<{ id: string; targetWord: string; posAmbiguity?: boolean }>;
    wordBank: string[];
  };
  paragraphOrder: {
    paperId: string;
    fixedAnchors: Array<{ slotId: string; position: number; text: string }>;
    movableSlots: Array<{
      slotId: string;
      expectedOrder: number;
      paragraphKey: string;
      text: string;
      seamCue: string;
    }>;
    paragraphs: Record<string, string>;
  };
}

interface OfficialWordBankRes {
  paperId: string;
  materialId: string;
  title: string;
  publishable: boolean;
  paragraphs: string[];
  wordBank: string[];
  blanks: Array<{ id: string; printedNo: number }>;
}

interface CheckResult {
  correctCount: number;
  totalSlots: number;
  chainConflicts: string[];
  results: Array<{
    slotId: string;
    chosen: string | null;
    expected: string;
    isCorrect: boolean;
    errorCategory?: string;
    position?: number;
    seamCue?: string;
  }>;
  frozen?: boolean;
  alreadyChecked?: boolean;
}

interface SlotHint {
  level: number;
  detail: Record<string, unknown>;
}

const search = new URLSearchParams(location.search);
const previewDemo = import.meta.env.DEV && ['demo', 'debug', 'reserved'].some((key) => search.has(key));
const data = ref<Day3Res | null>(null);
const officialWordBank = ref<OfficialWordBankRes | null>(null);
const { papers } = useOfficialCatalog();
const selectedPaper = computed(() => papers.value.find((p) => p.paperId === mode.value));
const isOfficial = computed(() => !!selectedPaper.value);
const hasOptions = computed(() => papers.value.some((p) => p.wordBank) || previewDemo);
const mode = ref<string>('');
const modeTouched = ref(false);
const attemptId = ref('');
const drawerOpen = ref(false);
const hintLabels = {
  grammarSignal: '语法线索', posAndCandidates: '词性与候选词', chainConflictWarning: '检查重复用词',
  revealedAnswer: '正确答案', explanationZh: '解析', seamClue: '衔接线索',
  relationHint: '上下文关系', revealedParagraphKey: '对应段落',
};
const activeSlotId = ref('');
const slotValues = ref<Record<string, string>>({});
const slotHints = ref<Record<string, SlotHint>>({});
const nonListeningDiag = ref<{
  kind?: string;
  hintLevel?: number;
  answerUnlocked?: boolean;
  diagnosisZh?: string;
  crossSentenceContrast?: string;
  localPlausibilityNote?: string;
} | null>(null);
const checkResult = ref<CheckResult | null>(null);
const toast = ref('');
const aiStore = useAiStore();
const aiDrawerOpen = ref(false);
let aiDrivingSceneFlag = false;

const slotAnchor = computed(() => 'slot-' + mode.value);

const slotPaperId = computed(() => {
  if (isOfficial.value) return selectedPaper.value?.paperId ?? '';
  if (mode.value === 'word_bank') return data.value?.wordBank.paperId ?? '';
  if (mode.value === 'order') return data.value?.paragraphOrder.paperId ?? '';
  return '';
});

const currentWords = computed(() => {
  if (isOfficial.value) return officialWordBank.value?.wordBank ?? [];
  if (mode.value === 'word_bank') return data.value?.wordBank.wordBank ?? [];
  return [];
});

function extractWordKey(label: string, index: number, seen: Set<string>) {
  const m = /^\s*([A-Za-z])(?:[).、:：\-]|\s)/.exec(label);
  let key = (m ? m[1] : label.trim().charAt(0) || String.fromCharCode(65 + index)).toUpperCase();
  if (seen.has(key)) key = String.fromCharCode(65 + index);
  seen.add(key);
  return key;
}

const wordEntries = computed(() => {
  const seen = new Set<string>();
  return currentWords.value.map((label, index) => ({
    key: extractWordKey(label, index, seen),
    label,
    text: label.replace(/^\s*[A-Za-z](?:\s*[).、:：\-]\s*|\s+)/, '').trim() || label.trim(),
  }));
});

const keyToWord = computed(() => new Map(wordEntries.value.map((entry) => [entry.key, entry])));

const currentParagraphs = computed(() => (isOfficial.value ? officialWordBank.value?.paragraphs ?? [] : []));

const currentBlanks = computed<Array<{ id: string; no: number }>>(() => {
  if (isOfficial.value && officialWordBank.value) {
    return officialWordBank.value.blanks.map((b) => ({ id: b.id, no: b.printedNo }));
  }
  if (mode.value === 'word_bank' && data.value) {
    return data.value.wordBank.blanks.map((b) => ({
      id: b.id,
      no: Number(b.id.split('-').at(-1)) || 0,
    }));
  }
  return [];
});

const serverSlotValues = computed<Record<string, string>>(() => {
  if (mode.value === 'order') return { ...slotValues.value };
  const out: Record<string, string> = {};
  for (const [id, key] of Object.entries(slotValues.value)) {
    const entry = keyToWord.value.get(key);
    if (entry) out[id] = entry.label;
  }
  return out;
});

function resolveWordKey(raw: string | null | undefined) {
  const expected = (raw ?? '').trim();
  if (!expected) return '';
  const lower = expected.toLowerCase();
  const matched = wordEntries.value.find(
    (entry) => entry.text.toLowerCase() === lower || entry.label.trim().toLowerCase() === lower,
  );
  if (matched) return matched.key;
  const upper = expected.toUpperCase();
  return upper.length === 1 && /^[A-Z]$/.test(upper) ? upper : '';
}

const correctByBlank = computed<Record<string, string> | undefined>(() => {
  if (!checkResult.value || mode.value === 'order') return undefined;
  const map: Record<string, string> = {};
  for (const result of checkResult.value.results) {
    const key = resolveWordKey(result.expected);
    if (key) map[result.slotId] = key;
  }
  return map;
});

const vocabContext = () => {
  if (!attemptId.value || !slotPaperId.value) return null;
  const itemId = activeSlotId.value || currentBlanks.value[0]?.id || '';
  if (!itemId) return null;
  return {
    attemptId: attemptId.value,
    paperId: slotPaperId.value,
    exam: mode.value === 'order' ? 'NETEM1' : 'CET4',
    itemId,
    skillId: mode.value === 'order' ? 'paragraph_order' : 'cloze',
    materialFingerprint: officialWordBank.value?.materialId || slotPaperId.value,
  };
};
const { vocabPopover, saving, lookup, saveWord, closeVocab } = usePracticeVocab(vocabContext, toast);

function handleSlotWordLookup(payload: {
  word: string;
  sentence: string;
  sentenceId?: string;
  anchor: HTMLElement;
}) {
  if (!payload.word || !payload.anchor) return;
  aiStore.noteAction('lookup_word', payload.word, {
    ...(payload.sentenceId ? { sentenceId: payload.sentenceId } : {}),
  });
  return lookup(payload.word, payload.sentence, undefined, payload.anchor);
}

const paperTitle = computed(() => {
  if (mode.value === 'order') return '示例 · 段落排序';
  if (isOfficial.value) {
    return (
      officialWordBank.value?.title ||
      (selectedPaper.value ? `${selectedPaper.value.label} · 选词填空` : '选词填空')
    );
  }
  return '示例 · 选词填空';
});

function slotLabel(id: string) {
  if (!id) return mode.value === 'order' ? '位置' : '空位';
  if (mode.value === 'order') return '位置 ' + (id.split('-').at(-1) ?? '');
  const blank = currentBlanks.value.find((b) => b.id === id);
  if (blank) return `第 ${blank.no} 题`;
  const number = id.split('-').at(-1);
  return '第 ' + Number(number) + ' 题';
}

function displayChoice(raw: string | null | undefined) {
  if (!raw) return '空';
  if (mode.value === 'order') return raw;
  return resolveWordKey(raw) || raw;
}

function displayChosenDetail(raw: string | null | undefined) {
  if (!raw) return '未作答';
  if (mode.value === 'order') return raw;
  const key = resolveWordKey(raw);
  const entry = key ? keyToWord.value.get(key) : undefined;
  return entry ? `${entry.key}（${entry.text}）` : raw;
}

function displayExpected(raw: string | null | undefined) {
  if (!raw) return '';
  if (mode.value === 'order') return raw;
  const key = resolveWordKey(raw);
  const entry = key ? keyToWord.value.get(key) : undefined;
  return entry ? `${entry.key}（${entry.text}）` : raw;
}

async function runOfficialAttemptSlotDiagnosis() {
  if (!attemptId.value || !activeSlotId.value) return;
  const item = activeSlotId.value;
  const session = attemptId.value;
  const selected = serverSlotValues.value[item] ?? '';
  const result = await apiRequest<typeof nonListeningDiag.value>('/api/tutor/non-listening-diagnosis', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'attempt_slot',
      attemptId: attemptId.value,
      itemId: activeSlotId.value,
      selectedWord: selected,
    }),
  });
  if (item === activeSlotId.value && session === attemptId.value && selected === (serverSlotValues.value[item] ?? '')) {
    nonListeningDiag.value = result;
  }
}

watch([activeSlotId, slotValues], () => {
  nonListeningDiag.value = null;
});

async function runNonListeningPedagogyDemo(kind: 'cloze' | 'headings') {
  if (kind === 'cloze') {
    nonListeningDiag.value = await apiRequest('/api/tutor/non-listening-diagnosis', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'cloze',
        blankId: 'cloze-demo-1',
        prevSentence: 'The proposal appeared promising in early trials.',
        targetSentence: 'However, independent researchers found the data ___ convincing.',
        nextSentence: 'Several labs failed to reproduce the core outcome.',
        discourseMarker: 'However',
        selectedWord: 'highly',
        correctWord: 'barely',
      }),
    });
  } else {
    nonListeningDiag.value = await apiRequest('/api/tutor/non-listening-diagnosis', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'headings',
        paragraphId: 'P2',
        selectedHeading: 'A) A teenager who quit social media',
        correctHeading: 'D) Shifting habits in youth digital consumption',
        exampleSnippet: '16-year-old Leo deleted two apps',
        mainThemeSummary: 'broad generational shift across teenagers',
      }),
    });
  }
}

let generation = 0;
async function startAttempt() {
  const fixtureMode = mode.value === 'word_bank' || mode.value === 'order';
  if (!mode.value || (fixtureMode && !data.value) || (!isOfficial.value && !fixtureMode)) {
    attemptId.value = '';
    return;
  }
  const current = ++generation;
  drawerOpen.value = false;
  sceneCtl.clearWithoutRestore();
  attemptId.value = '';
  officialWordBank.value = null;
  toast.value = '';
  try {
    const bank = isOfficial.value
      ? await apiRequest<OfficialWordBankRes>('/api/official/word-bank/' + encodeURIComponent(mode.value))
      : null;
    if (current !== generation) return;
    officialWordBank.value = bank;
    const paperId = bank?.paperId ?? (mode.value === 'word_bank'
      ? data.value?.wordBank.paperId
      : data.value?.paragraphOrder.paperId);
    if (!paperId) return;
    const storageKey = `inkprep_slots_${paperId}_${bank?.materialId ?? mode.value}`;
    const routeAttemptId =
      typeof route.query.attemptId === 'string' && route.query.attemptId.trim()
        ? route.query.attemptId.trim()
        : null;
    const routeItemId =
      typeof route.query.item === 'string' && route.query.item.trim()
        ? route.query.item.trim()
        : '';

    let resolvedAttemptId: string | null = routeAttemptId ?? localStorage.getItem(storageKey);
    const restoredValues: Record<string, string> = {};
    if (resolvedAttemptId) {
      try {
        const res = await apiRequest<{
          attempt?: { attemptId: string; paperId?: string };
          questions?: Array<{ itemId: string; draftAnswer?: string | null }>;
        }>(`/api/attempts/${encodeURIComponent(resolvedAttemptId)}`);
        if (current !== generation) return;
        if (res.attempt?.paperId && res.attempt.paperId !== paperId) {
          resolvedAttemptId = null;
        } else {
          for (const q of res.questions ?? []) {
            if (typeof q.draftAnswer === 'string' && q.draftAnswer.trim()) {
              restoredValues[q.itemId] = q.draftAnswer.trim();
            }
          }
          localStorage.setItem(storageKey, resolvedAttemptId);
        }
      } catch {
        resolvedAttemptId = null;
      }
    }

    if (!resolvedAttemptId) {
      const created = await apiRequest<{ attemptId: string }>('/api/attempts', {
        method: 'POST',
        body: JSON.stringify({
          paperId,
          mode: 'practice',
          exam: mode.value === 'order' ? 'NETEM1' : 'CET4',
          ...(bank?.materialId ? { scope: { materialId: bank.materialId } } : {}),
        }),
      });
      if (current !== generation) return;
      resolvedAttemptId = created.attemptId;
      localStorage.setItem(storageKey, resolvedAttemptId);
    }

    attemptId.value = resolvedAttemptId;
    slotValues.value = restoredValues;
    slotHints.value = {};
    checkResult.value = null;
    nonListeningDiag.value = null;
    const matchedBlank =
      isOfficial.value && bank && routeItemId
        ? bank.blanks.find((b) => b.id === routeItemId)?.id
        : undefined;
    activeSlotId.value =
      matchedBlank ??
      (isOfficial.value && bank
        ? bank.blanks[0]?.id ?? ''
        : mode.value === 'word_bank'
          ? currentBlanks.value[0]?.id ?? ''
          : data.value?.paragraphOrder.movableSlots[0]?.slotId ?? '');
    void nextTick().then(() => tryConsumeQueuedSlotScene());
  } catch (err) {
    if (current !== generation) return;
    toast.value = err instanceof Error ? err.message : '未能加载练习，请稍后重试。';
  }
}

const route = useRoute();

function routePaperId(): string {
  const raw = route.query.paperId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function applyDefaultMode(fromRoute = false) {
  if (!fromRoute && modeTouched.value) return;
  const queued = peekQueuedPaperScene();
  if (queued?.target.paperId) {
    const queuedPaper = papers.value.find(
      (p) => p.paperId === queued.target.paperId && p.wordBank,
    );
    if (queuedPaper) {
      if (mode.value !== queuedPaper.paperId) mode.value = queuedPaper.paperId;
      return;
    }
  }
  const pid = routePaperId();
  if (pid) {
    const requestedPaper = papers.value.find((p) => p.paperId === pid && p.wordBank);
    if (requestedPaper) {
      if (mode.value !== requestedPaper.paperId) mode.value = requestedPaper.paperId;
      return;
    }
  }
  if (fromRoute) return;
  const officialPaper = papers.value.find((p) => p.wordBank);
  if (officialPaper) {
    if (mode.value !== officialPaper.paperId) mode.value = officialPaper.paperId;
    return;
  }
  if (previewDemo && !mode.value) mode.value = 'word_bank';
}

watch(
  () => route.query.paperId,
  () => {
    applyDefaultMode(true);
  },
);

onMounted(() => {
  if (previewDemo) {
    void apiRequest<Day3Res>('/api/fixtures/day3')
      .then((res) => {
        data.value = res;
        if (mode.value === 'word_bank' || mode.value === 'order') void startAttempt();
      })
      .catch((err) => {
        toast.value = err instanceof Error ? err.message : '示例加载失败。';
      });
  }
  applyDefaultMode();
});

watch(papers, () => {
  applyDefaultMode();
});
watch(mode, () => {
  void startAttempt();
});

onActivated(() => {
  applyDefaultMode(true);
  if (attemptId.value) {
    void nextTick().then(() => tryConsumeQueuedSlotScene());
  }
});

function handleFocusBlank(id: string) {
  if (!id) return;
  activeSlotId.value = id;
  if (checkResult.value) drawerOpen.value = true;
}

const { isFocused: slotFocused, toggleFocus: toggleSlotFocus, exitFocus: exitSlotFocus } = usePracticeFocusMode();

function stepSlotBlank(delta: -1 | 1): void {
  const blanks = currentBlanks.value;
  if (!blanks.length) return;
  const idx = Math.max(0, blanks.findIndex((b) => b.id === activeSlotId.value));
  const next = blanks[Math.min(Math.max(0, idx + delta), blanks.length - 1)];
  if (next) activeSlotId.value = next.id;
}

usePracticeShortcuts({
  enabled: () => Boolean(currentBlanks.value.length > 0),
  optionKeys: () => Array.from(keyToWord.value.keys()).map((k) => k.toUpperCase()),
  onChoose: (key) => {
    const targetId = activeSlotId.value || currentBlanks.value[0]?.id;
    if (!targetId || checkResult.value) return;
    handleChoose(targetId, key);
  },
  onPrev: () => stepSlotBlank(-1),
  onNext: () => stepSlotBlank(1),
  onToggleFocus: toggleSlotFocus,
  onEscape: () => {
    if (drawerOpen.value) {
      drawerOpen.value = false;
      return;
    }
    if (slotFocused.value) exitSlotFocus();
  },
});

function nextEmptyBlankAfter(id: string) {
  const blanks = currentBlanks.value;
  const index = blanks.findIndex((blank) => blank.id === id);
  if (index < 0) return '';
  for (let step = 1; step < blanks.length; step += 1) {
    const candidate = blanks[(index + step) % blanks.length];
    if (!slotValues.value[candidate.id]) return candidate.id;
  }
  return id;
}

function handleChoose(id: string, key: string) {
  if (!id || !key || checkResult.value) return;
  const label = keyToWord.value.get(key)?.label ?? key;
  if (slotValues.value[id] === key) {
    // Tap the already-filled word again to withdraw it from this blank.
    const next = { ...slotValues.value };
    delete next[id];
    slotValues.value = next;
    activeSlotId.value = id;
    return;
  }
  const prevSlot = Object.entries(slotValues.value).find(([sid, value]) => sid !== id && value === key);
  const next = { ...slotValues.value };
  if (prevSlot) {
    delete next[prevSlot[0]];
    toast.value = `已将 ${label} 从 ${slotLabel(prevSlot[0])} 移至 ${slotLabel(id)}。`;
  }
  next[id] = key;
  slotValues.value = next;
  activeSlotId.value = nextEmptyBlankAfter(id) || id;
}

function chooseOrderKey(slotId: string, key: string) {
  if (checkResult.value) return;
  activeSlotId.value = slotId;
  slotValues.value = { ...slotValues.value, [slotId]: key };
  nonListeningDiag.value = null;
}

async function requestSlotHint(slotId = activeSlotId.value) {
  if (!attemptId.value || !slotId || checkResult.value) return;
  if (slotId !== activeSlotId.value) activeSlotId.value = slotId;
  const current = generation;
  const curLevel = slotHints.value[slotId]?.level ?? 0;
  if (curLevel >= 3) return;
  const res = await apiRequest<{ slotId: string; currentLevel: number; hint: Record<string, unknown> }>(
    `/api/attempts/${attemptId.value}/slots/hint`,
    {
      method: 'POST',
      body: JSON.stringify({
        slotId,
        expectedLevel: curLevel,
        actionId: makeActionId(`slot-${slotId}-${curLevel}`),
        currentSlotValues: serverSlotValues.value,
      }),
    },
  );
  if (current !== generation) return;
  slotHints.value = {
    ...slotHints.value,
    [res.slotId]: { level: res.currentLevel, detail: res.hint },
  };
  trackLearning('reading.hint_used', slotRefs(res.slotId), {
    level: res.currentLevel,
    source: 'slot_hint',
  });
}

function openBlankHelp(id: string) {
  activeSlotId.value = id;
  drawerOpen.value = true;
}

const activeBlankResult = computed(() =>
  checkResult.value?.results.find((result) => result.slotId === activeSlotId.value) ?? null,
);

const blankResultBySlot = computed(() => {
  const map = new Map<string, CheckResult['results'][number]>();
  for (const result of checkResult.value?.results ?? []) map.set(result.slotId, result);
  return map;
});

function slotRefs(slotId?: string): Record<string, string | undefined> {
  const targetSlot = slotId ?? activeSlotId.value;
  return {
    ...(attemptId.value ? { attemptId: attemptId.value } : {}),
    ...(slotPaperId.value ? { paperId: slotPaperId.value, materialFingerprint: slotPaperId.value } : {}),
    ...(targetSlot ? { itemId: targetSlot } : {}),
  };
}

function loadedSlotIds(): string[] {
  const ids: string[] = currentBlanks.value.map((blank) => blank.id);
  if (mode.value === 'order') {
    ids.push(...(data.value?.paragraphOrder.movableSlots.map((slot) => slot.slotId) ?? []));
    ids.push(...(data.value?.paragraphOrder.fixedAnchors.map((anchor) => anchor.slotId) ?? []));
  }
  return ids;
}

const sceneCtl = useTeachingSceneController({
  autoAdvance: true,
  enterScene: async () => {
    aiDrivingSceneFlag = true;
    try {
      await nextTick();
      return {
        renderMode: 'text_fallback',
        statusHint: '选词页以底部讲解卡片对照，不改动你的选词与笔迹。',
      };
    } finally {
      aiDrivingSceneFlag = false;
    }
  },
  captureRestorePoint: () => ({
    scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
    activeSlotId: activeSlotId.value,
    drawerOpen: drawerOpen.value,
    aiDrawerOpen: aiDrawerOpen.value,
  }),
  restorePoint: async (point) => {
    if (typeof window !== 'undefined' && Number.isFinite(Number(point.scrollY))) {
      window.scrollTo({ top: Number(point.scrollY) });
    }
    if (typeof point.activeSlotId === 'string' && loadedSlotIds().includes(point.activeSlotId)) {
      activeSlotId.value = point.activeSlotId;
    }
    drawerOpen.value = point.drawerOpen === true;
    aiDrawerOpen.value = point.aiDrawerOpen === true;
  },
  executePageAction: (payload) => slotCapability.execute(payload),
  isWritingNow: () => false,
  onCompleteEvent: (meta, scene, step) => {
    trackLearning(meta.eventType, slotRefs(), {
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

const slotCapability = usePageCapability(
  'slot',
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
      if (!attemptId.value || !slotPaperId.value) {
        return { ok: false, reason: 'ATTEMPT_NOT_LOADED', notice: '选词页尚未载入试卷，暂时无法展示讲解。' };
      }
      return validateSceneTarget(scene, {
        paperId: slotPaperId.value,
        loadedItemIds: loadedSlotIds(),
      });
    },
  },
);

function handleSlotClientAction(
  payload: AiClientActionPayload,
): AiClientActionOutcome | Promise<AiClientActionOutcome> {
  return slotCapability.execute(payload);
}

function handleSlotSceneDockedNotes(notes: string[]): void {
  sceneCtl.dockedNotes.value = notes;
}

async function showDeferredSlotScene() {
  const result = await sceneCtl.showDeferred();
  if (result?.notice) toast.value = result.notice;
}

async function exitSlotScene() {
  await sceneCtl.exitScene({ restore: true });
}

async function tryConsumeQueuedSlotScene() {
  if (!attemptId.value) return;
  const peek = peekQueuedPaperScene();
  if (!peek) return;
  if (slotPaperId.value && peek.target.paperId !== slotPaperId.value) return;
  if (peek.target.itemId && loadedSlotIds().includes(peek.target.itemId)) {
    activeSlotId.value = peek.target.itemId;
  }
  const scene = consumeQueuedPaperScene({ paperId: slotPaperId.value });
  if (!scene) return;
  await nextTick();
  const outcome = await slotCapability.execute({
    runId: '',
    actionId: `queued_scene_${scene.sceneId}`,
    action: PAGE_ACTIONS.APPLY_SCENE,
    scene,
    targetRouteEpoch: aiStore.routeEpoch,
  });
  if (outcome.notice) toast.value = outcome.notice;
}

function slotContext(): Partial<AiClientContext> {
  return {
    ...(attemptId.value ? { attemptId: attemptId.value } : {}),
    ...(slotPaperId.value ? { paperId: slotPaperId.value } : {}),
    ...(activeSlotId.value ? { itemId: activeSlotId.value } : {}),
  };
}

const slotChatQuery = computed<Record<string, string>>(() => {
  const query: Record<string, string> = {};
  if (attemptId.value) query.attemptId = attemptId.value;
  if (slotPaperId.value) query.paperId = slotPaperId.value;
  if (activeSlotId.value) query.itemId = activeSlotId.value;
  return query;
});

async function submitSlots() {
  if (!attemptId.value || checkResult.value) return;
  const current = generation;
  const result = await apiRequest<CheckResult>(`/api/attempts/${attemptId.value}/slots/check`, {
    method: 'POST',
    body: JSON.stringify({ slotValues: serverSlotValues.value, actionId: makeActionId('slot-check') }),
  });
  if (current === generation) {
    checkResult.value = result;
    trackLearning('reading.choice_submitted', slotRefs(), {
      mode: mode.value,
      result: result.correctCount === result.totalSlots ? 'correct' : 'partial',
      correctCount: result.correctCount,
      totalSlots: result.totalSlots,
      source: 'slot_check',
    });
    await sceneCtl.notifyUserInteraction();
  }
}

function focusCheckedBlank(id: string) {
  activeSlotId.value = id;
}

const activeBlankAnswered = computed(
  () => !!activeSlotId.value && !!slotValues.value[activeSlotId.value],
);

function clearActiveBlank() {
  if (checkResult.value || !activeBlankAnswered.value) return;
  const next = { ...slotValues.value };
  delete next[activeSlotId.value];
  slotValues.value = next;
}
</script>

<template>
  <div class="paper-shell">
    <div class="paper-bar">
      <select v-model="mode" class="field" aria-label="选词填空练习" @change="modeTouched = true">
        <option v-if="previewDemo" value="word_bank">示例 · 四级选词填空</option>
        <option v-if="previewReserved" value="order">示例 · 段落排序</option>
        <option v-for="p in papers.filter((p) => p.wordBank)" :key="p.paperId" :value="p.paperId">
          {{ p.label }} · 选词填空
        </option>
        <option v-if="!hasOptions" value="" disabled>暂无可练真题</option>
      </select>
      <div class="paper-bar-actions">
        <button
          v-if="deferredScene"
          type="button"
          class="btn-muted"
          data-ai-scene-ready
          @click="showDeferredSlotScene"
        >
          <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
          AI 讲解已暂缓 · 展示
        </button>
        <button
          v-if="attemptId"
          type="button"
          class="btn-muted"
          :aria-pressed="slotFocused"
          data-practice-focus-toggle
          @click="toggleSlotFocus"
        >
          专注
        </button>
        <PracticeTimer v-if="attemptId" :attempt-id="attemptId" />
        <PaperIconBtn
          label="AI 讲解"
          :active="aiDrawerOpen"
          :aria-expanded="aiDrawerOpen"
          @click="aiDrawerOpen = !aiDrawerOpen"
        >
          <Sparkles />
        </PaperIconBtn>
        <PaperIconBtn
          v-if="mode === 'order'"
          label="提示与讲解"
          tone="amber"
          :active="drawerOpen"
          aria-controls="slot-helper"
          :aria-expanded="drawerOpen"
          @click="drawerOpen = !drawerOpen"
        >
          <Lightbulb />
        </PaperIconBtn>
        <PaperIconBtn label="重新练习" @click="startAttempt">
          <RotateCcw />
        </PaperIconBtn>
        <ThemeToggle compact surface="paper" />
      </div>
    </div>

    <div v-if="toast" class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950" role="status">
      {{ toast }}
    </div>

    <PaperPage v-if="attemptId" :attempt-id="attemptId" :anchor-id="slotAnchor" :page-no="1">
      <template #ai-overlay>
        <AiSceneLayer
          :scene="activeScene"
          :step-no="sceneStepNo"
          @docked-notes="handleSlotSceneDockedNotes"
        />
      </template>
      <template v-if="mode === 'order' && data">
        <h1 class="paper-title">{{ paperTitle }}</h1>
        <p class="paper-text text-xs text-stone-500">带锁段落固定，其余段落可调序</p>
        <div class="paper-columns slot-order">
          <div class="space-y-2">
            <div
              v-for="anc in data.paragraphOrder.fixedAnchors"
              :key="anc.slotId"
              class="flex items-start gap-2 rounded-lg border border-stone-300 bg-stone-100/80 p-3 text-sm text-stone-700"
            >
              <Lock class="mt-0.5 h-3.5 w-3.5 shrink-0 text-stone-500" />
              <div>
                <strong>固定位 {{ anc.position }}</strong
                >：{{ anc.text }}
              </div>
            </div>
          </div>
          <div class="space-y-2">
            <div
              v-for="s in data.paragraphOrder.movableSlots"
              :key="s.slotId"
              class="rounded-lg border p-3 transition-colors"
              :class="
                activeSlotId === s.slotId
                  ? 'border-stone-900 bg-stone-100'
                  : 'border-stone-200 bg-paper/60'
              "
              @click="activeSlotId = s.slotId"
            >
              <div class="flex items-center justify-between gap-2 text-xs">
                <strong class="text-sm font-bold">待填位置 {{ s.expectedOrder }}</strong>
                <div class="flex gap-1">
                  <button
                    v-for="k in Object.keys(data.paragraphOrder.paragraphs)"
                    :key="k"
                    type="button"
                    class="rounded border px-2.5 py-1 text-xs font-bold"
                    :class="
                      slotValues[s.slotId] === k
                        ? 'border-stone-900 bg-stone-100 text-stone-900'
                        : 'border-stone-300 bg-paper'
                    "
                    :disabled="!!checkResult"
                    @click.stop="chooseOrderKey(s.slotId, k)"
                  >
                    {{ k }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>

      <template v-else>
        <h1 class="paper-title">{{ paperTitle }}</h1>
        <PaperBank
          variant="stacked"
          allow-lookup
          :paragraphs="currentParagraphs"
          :words="currentWords"
          :blanks="currentBlanks"
          :answers="slotValues"
          :active-id="activeSlotId"
          :locked="!!checkResult"
          :correct="correctByBlank"
          @choose="handleChoose"
          @focus-blank="handleFocusBlank"
          @lookup-word="handleSlotWordLookup"
        >
          <template #blank-action="{ id, no }">
            <PaperIconBtn
              class="slot-blank-chip"
              data-paper-interactive
              :class="{
                'is-correct': blankResultBySlot.get(id)?.isCorrect === true,
                'is-wrong': blankResultBySlot.get(id)?.isCorrect === false,
              }"
              :label="checkResult ? `第 ${no} 题解析` : `第 ${no} 题提示`"
              :active="activeSlotId === id"
              :tone="checkResult ? 'ink' : 'amber'"
              :aria-current="activeSlotId === id ? 'true' : undefined"
              @click.stop="openBlankHelp(id)"
            >
              <BookOpenText v-if="checkResult" />
              <Lightbulb v-else />
            </PaperIconBtn>
          </template>
        </PaperBank>
      </template>
    </PaperPage>

    <div v-if="attemptId" class="slot-bottom-bar" data-slot-bottom-bar>
      <span class="slot-current" data-slot-current>
        当前空位：<strong>{{ slotLabel(activeSlotId) }}</strong>
        <button
          v-if="!checkResult && activeBlankAnswered"
          type="button"
          class="slot-current-clear"
          @click="clearActiveBlank"
        >
          撤回
        </button>
      </span>
      <button
        v-if="!checkResult"
        type="button"
        class="slot-check-fab"
        title="整篇核对"
        @click="submitSlots"
      >
        <CheckCircle2 class="h-4 w-4" />
        核对本组
      </button>
      <button
        v-else
        type="button"
        class="slot-check-fab is-done"
        @click="drawerOpen = true"
      >
        对 {{ checkResult.correctCount }}/{{ checkResult.totalSlots }} · 解析
      </button>
    </div>

    <PracticeDrawer v-model="drawerOpen" title="提示与讲解">
      <div id="slot-helper" class="space-y-4 text-sm">
        <div class="space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div class="text-sm font-bold">当前焦点：{{ slotLabel(activeSlotId) }}</div>
            <span class="text-xs text-stone-500">提示层 {{ slotHints[activeSlotId]?.level ?? 0 }}/3</span>
          </div>

          <div class="flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              class="inline-flex flex-1 items-center justify-center gap-1 rounded-xl border border-amber-400 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-950 disabled:opacity-55"
              :disabled="!!checkResult"
              @click="requestSlotHint()"
            >
              <Lightbulb class="h-4 w-4 text-amber-600" />
              下一步提示
            </button>
          </div>

          <div
            v-if="slotHints[activeSlotId]"
            class="space-y-1.5 rounded-xl bg-paper p-3 text-xs text-stone-700"
          >
            <template v-for="(label, key) in hintLabels" :key="key">
              <p v-if="slotHints[activeSlotId].detail[key]">
                <strong class="mr-2 text-stone-900">{{ label }}</strong>{{ slotHints[activeSlotId].detail[key] }}
              </p>
            </template>
          </div>
        </div>

        <!-- Day 6 #5: Official mode binds diagnosis to real attemptId/itemId/hintLevel; fixed demos restricted to fixture modes -->
        <div class="border-t border-stone-100 pt-3">
          <template v-if="isOfficial">
            <div class="mb-2 text-[11px] font-semibold text-stone-600">当前作答分析</div>
            <button
              type="button"
              class="rounded-lg border border-stone-300 bg-paper px-3 py-1.5 text-xs font-medium text-stone-800 hover:bg-stone-50"
              @click="runOfficialAttemptSlotDiagnosis"
            >
              诊断当前空位作答（{{ slotLabel(activeSlotId) }}）
            </button>
          </template>
          <template v-else-if="previewReserved">
            <div class="mb-2 text-[11px] font-semibold text-stone-500">示例诊断</div>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                class="rounded-lg border border-stone-300 px-2.5 py-1 text-xs text-stone-700 hover:bg-stone-50"
                @click="runNonListeningPedagogyDemo('cloze')"
              >
                完形上下句逻辑诊断
              </button>
              <button
                type="button"
                class="rounded-lg border border-stone-300 px-2.5 py-1 text-xs text-stone-700 hover:bg-stone-50"
                @click="runNonListeningPedagogyDemo('headings')"
              >
                小标题局部拦截诊断
              </button>
            </div>
          </template>
          <div v-if="nonListeningDiag" class="mt-2 space-y-1 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-950">
            <div v-if="nonListeningDiag.localPlausibilityNote">{{ nonListeningDiag.localPlausibilityNote }}</div>
            <div v-if="nonListeningDiag.crossSentenceContrast">{{ nonListeningDiag.crossSentenceContrast }}</div>
            <div v-if="nonListeningDiag.diagnosisZh">{{ nonListeningDiag.diagnosisZh }}</div>
          </div>
        </div>

        <div
          v-if="checkResult"
          class="space-y-2 rounded-2xl border border-emerald-200 bg-paper p-4 text-xs shadow-xs"
        >
          <div class="font-bold text-emerald-900">
            答对 {{ checkResult.correctCount }} / {{ checkResult.totalSlots }}
          </div>
          <div
            v-for="c in checkResult.chainConflicts"
            :key="c"
            class="rounded bg-amber-50 p-2 font-medium text-amber-900"
          >
            {{ c }}
          </div>
          <button
            v-for="r in checkResult.results"
            :key="r.slotId"
            type="button"
            class="slot-result-row flex justify-between gap-2 rounded bg-paper px-2.5 py-1.5 text-left"
            :class="{ 'is-active': r.slotId === activeSlotId }"
            :aria-current="r.slotId === activeSlotId ? 'true' : undefined"
            @click="focusCheckedBlank(r.slotId)"
          >
            <span>{{ slotLabel(r.slotId) }}：选 {{ displayChoice(r.chosen) }} / 应 {{ displayExpected(r.expected) }}</span>
            <span :class="r.isCorrect ? 'text-emerald-700 font-semibold' : 'text-red-700 font-semibold'">
              {{ r.isCorrect ? '正确' : '错误' }}
            </span>
          </button>
          <div v-if="activeBlankResult" class="space-y-1.5 rounded-xl bg-paper p-3 text-xs text-stone-700">
            <div class="font-bold text-stone-900">{{ slotLabel(activeSlotId) }} · 解析</div>
            <p>
              你的选择：{{ displayChosenDetail(activeBlankResult.chosen) }}；正确答案：{{ displayExpected(activeBlankResult.expected) }}
            </p>
            <p v-if="activeBlankResult.errorCategory">错因：{{ activeBlankResult.errorCategory }}</p>
            <p v-if="activeBlankResult.seamCue">衔接线索：{{ activeBlankResult.seamCue }}</p>
            <template v-if="slotHints[activeSlotId]">
              <template v-for="(label, key) in hintLabels" :key="key">
                <p v-if="slotHints[activeSlotId].detail[key]">
                  <strong class="mr-2 text-stone-900">{{ label }}</strong>{{ slotHints[activeSlotId].detail[key] }}
                </p>
              </template>
            </template>
          </div>
        </div>
      </div>
    </PracticeDrawer>

    <PracticeDrawer v-model="aiDrawerOpen" title="AI 讲解">
      <AiTutorPanel
        title="选词 AI 讲解"
        placeholder="追问空格逻辑、词性或搭配…"
        action-label="生成选词讲解"
        :quick-actions="[
          { label: '按词性分组词库', prompt: '请帮我把 A–O 词库按名词、动词、形容词、副词快速分组，并说明当前空位缺什么词性（未核对前不要直接透露答案）。' },
          { label: '讲当前空搭配逻辑', prompt: '请分析我当前选中空位前后的语法信号和固定搭配，只给我 2–3 个最接近的候选词帮我判断。' },
        ]"
        :get-context="slotContext"
        :on-client-action="handleSlotClientAction"
        :chat-query="slotChatQuery"
        :cancel-on-unmount="false"
      />
    </PracticeDrawer>

    <VocabPopover
      v-if="vocabPopover"
      :entry="vocabPopover"
      :saving="saving"
      @save="saveWord"
      @close="closeVocab"
    />

    <AiSceneDock
      v-if="activeScene"
      :scene="activeScene"
      :step-no="sceneStepNo"
      :chat-query="slotChatQuery"
      :status-hint="sceneStatusHint"
      :playing="scenePlaying"
      :wait-for-user="sceneWaitingForUser"
      :docked-notes="sceneDockedNotes"
      @update:step-no="sceneCtl.goToStep($event)"
      @toggle-play="scenePlaying ? sceneCtl.pause() : sceneCtl.resume()"
      @replay="sceneCtl.replay()"
      @confirm-wait="sceneCtl.confirmWaitForUser()"
      @exit="exitSlotScene"
    />
  </div>
</template>

<style scoped>
.paper-shell {
  padding-top: 0.5rem;
  padding-bottom: 0.9rem;
}
.paper-bar {
  margin-bottom: 0.45rem;
  padding-bottom: 0.35rem;
}
.paper-bar > select {
  flex: 1 1 11rem;
  min-width: 0;
}
h1.paper-title {
  margin: 0 0 0.3rem;
  font-size: clamp(1rem, 0.94rem + 0.32vw, 1.15rem);
  line-height: 1.25;
}
:deep(.paper-page__content) {
  padding: 0.75rem 0.9rem calc(6.2rem + env(safe-area-inset-bottom));
}
.slot-blank-chip {
  margin: -4px 0.08rem;
  vertical-align: middle;
}
.slot-blank-chip.is-correct {
  color: var(--correct);
}
.slot-blank-chip.is-wrong {
  color: var(--wrong);
}
.slot-bottom-bar {
  position: fixed;
  z-index: 55;
  right: max(0.9rem, env(safe-area-inset-right));
  bottom: max(0.9rem, env(safe-area-inset-bottom));
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  max-width: calc(100vw - 1.4rem);
}
.slot-current {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 0 0.75rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 0.76rem;
  white-space: nowrap;
  box-shadow: 0 8px 22px -16px rgba(0, 0, 0, 0.35);
}
.slot-current strong {
  color: var(--paper-ink);
  font-weight: 700;
}
.slot-current-clear {
  min-height: 28px;
  margin-left: 0.35rem;
  padding: 0 0.5rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-bg);
  color: var(--paper-ink-soft);
  font-size: 0.7rem;
  font-weight: 600;
}
.slot-current-clear:hover {
  color: var(--wrong);
  border-color: var(--wrong);
}
.slot-check-fab {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-height: 44px;
  padding: 0 0.95rem;
  border: 1px solid var(--brand);
  border-radius: 999px;
  background: var(--brand);
  color: var(--brand-fg);
  font-size: 0.82rem;
  font-weight: 600;
  box-shadow: 0 8px 22px -12px rgba(0, 0, 0, 0.45);
}
.slot-check-fab:hover {
  border-color: var(--brand-hover);
  background: var(--brand-hover);
}
.slot-check-fab.is-done {
  border-color: var(--paper-rule);
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
}
.slot-result-row {
  border: 1px solid transparent;
  background: transparent;
  color: var(--paper-ink);
}
.slot-result-row.is-active {
  border-color: var(--paper-rule);
  background: var(--paper-surface);
}
@media (max-width: 767px) {
  .paper-shell {
    margin-block: 0;
    padding-top: 0.5rem;
  }
}
</style>
