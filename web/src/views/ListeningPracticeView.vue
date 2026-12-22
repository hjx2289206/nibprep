<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import VocabPopover from '../components/VocabPopover.vue';
import PaperPage from '../components/PaperPage.vue';
import PaperChoices from '../components/PaperChoices.vue';
import PaperIconBtn from '../components/PaperIconBtn.vue';
import PracticeDrawer from '../components/PracticeDrawer.vue';
import PracticeTimer from '../components/PracticeTimer.vue';
import ThemeToggle from '../components/ThemeToggle.vue';
import ListeningTranscript from '../components/ListeningTranscript.vue';
import AiTutorPanel from '../components/ai/AiTutorPanel.vue';
import AiSceneDock, { type SceneRealItem } from '../components/ai/AiSceneDock.vue';
import AiSceneLayer from '../components/ai/AiSceneLayer.vue';
import LassoDemoOverlay from '../components/LassoDemoOverlay.vue';
import { useLassoOnboarding } from '../composables/useLassoOnboarding';
import { usePracticeVocab } from '../api/usePracticeVocab';
import { RouterLink, useRoute } from 'vue-router';
import { inStudyScope } from '../api/useOfficialCatalog';
import { formatClockMs } from '../stylus/audioTime';
import {
  BookOpenText,
  CheckCircle2,
  Eye,
  EyeOff,
  Flag,
  Headphones,
  Lightbulb,
  Pause,
  Play,
  Sparkles,
  Volume2,
} from 'lucide-vue-next';
import { apiRequest, makeActionId } from '../api/client';
import { PAGE_ACTIONS } from '@shared/ai/pageActionConstants';
import { usePracticeFocusMode } from '../composables/usePracticeFocusMode';
import { usePracticeShortcuts } from '../composables/usePracticeShortcuts';
import { WebAudioSnippetPlayer } from '../stylus/webAudioSnippet';
import { useListeningPlayer, type ListeningWindow } from '../composables/useListeningPlayer';
import type { AiClientContext, AiTeachingScene } from '../api/ai';
import type { AiClientActionOutcome, AiClientActionPayload } from '../composables/useAiRuntime';
import { usePageCapability, validateSceneTarget } from '../composables/usePageCapability';
import { useTeachingSceneController } from '../composables/useTeachingSceneController';
import { trackChoice, trackLearning } from '../composables/useLearningTracker';
import type { PaperLassoSelection } from '../components/paperTypes';
import { consumeQueuedPaperScene, useAiStore } from '../stores/ai';

interface CueItem {
  id: string;
  sentenceId: string | null;
  kind: 'direction' | 'utterance' | 'question' | 'silence';
  speaker?: string;
  rangeMs: [number, number];
  text: string;
}

interface SnippetClip {
  clipId: string;
  startMs: number;
  endMs: number;
  cueIds: string[];
  evidenceCueIds: string[];
  singleCueOnly: boolean;
  replayButtonLabel: string;
}

interface ListeningQuestionView {
  itemId: string;
  skillId: string;
  printedNo: number;
  type: string;
  options: Array<{ key: string; text: string; analysisZh?: string }>;
  draftAnswer: string | null;
  firstIndependentAnswer: string | null;
  firstAidType: string;
  seenRelatedEvidence: boolean;
  hintLevel: number;
  isChecked: boolean;
  isCorrect: boolean | null;
  confidence?: 'sure' | 'unsure' | 'guess' | null;
  revisions?: Array<{ revisionId: string; revisionNo: number; phase: string; answerValue: string | null }>;
  hint: {
    hintLevel: number;
    maxHintLevel: 4;
    subtitlesEnabled: boolean;
    evidenceCueIds?: string[];
    evidenceStartMs?: number;
    snippetPlan?: { ready: boolean; notice?: string; clips: SnippetClip[] };
    revealed?: {
      answer: string;
      spokenQuestion: string;
      evidenceCueIds: string[];
      evidenceTimeRangesMs: Array<[number, number]>;
      optionsAnalysis: Array<{ key: string; text: string; analysisZh: string }>;
      reviewedExplanationZh: string;
    };
  } | null;
}

interface ListeningAttemptResponse {
  attempt: { attemptId: string; paperId: string; exam: string; mode: 'practice' | 'exam'; status: string };
  segment: {
    segmentId: string;
    title: string;
    type: string;
    audioUrl: string;
    isFixture: boolean;
    rangeMs: [number, number];
    subtitlesEnabled: boolean;
    segmentChecked: boolean;
    frozenCheckResult?: SegmentCheckSummary | null;
    playPositionMs: number;
    playRound: number;
    cues: CueItem[];
    validation: { canBlindPlay: boolean; canSyncSubtitles: boolean; canFullHints: boolean; issues: string[] };
  };
  questions: ListeningQuestionView[];
}

interface SegmentCheckSummary {
  totalQuestions: number;
  correctCount: number;
  blindCorrectCount: number;
  aidHelpedCorrectCount?: number;
  unansweredCount: number;
  results: Array<{
    itemId: string;
    printedNo: number;
    independentFirstAnswer?: string | null;
    independentCorrect?: boolean | null;
    highestAidUsed?: string;
    aidEffect?: string;
    blindAnswer: string | null;
    finalAnswer: string | null;
    correctAnswer: string;
    isCorrect: boolean;
    attribution: string;
    seenRelatedEvidence: boolean;
    eligibleForIndependentTrend: boolean;
  }>;
}

interface OfficialListeningSegmentMeta {
  type: string | null;
  segmentId: string;
  startMs: number;
  endMs: number;
  cueCount: number;
  timingSource: string;
  reviewState: string;
  totalItems: number;
  publishableItems: number;
  publishable: boolean;
  practiceReady?: boolean;
  practiceTier?: string;
  disabledReason: string | null;
}

interface ListeningSectionSegmentMeta {
  segmentId: string;
  startMs: number;
  endMs: number;
  numbers: number[];
  publishable: boolean;
  practiceReady?: boolean;
}

interface ListeningSectionMeta {
  id: 'A' | 'B' | 'C';
  title: string;
  publishable: boolean;
  practiceReady?: boolean;
  segments: ListeningSectionSegmentMeta[];
}

interface OfficialPaperCatalogResponse {
  paperId: string;
  label: string;
  exam: string;
  audioAvailable?: boolean;
  canReviewAudio?: boolean;
  listeningSegments: OfficialListeningSegmentMeta[];
  listeningSections?: ListeningSectionMeta[];
  validation?: { audioUrl?: string | null } | null;
}

interface CatalogSegment {
  segmentId: string;
  startMs: number;
  endMs: number;
  numbers: number[];
  publishable: boolean;
  practiceReady: boolean;
  practiceTier?: string;
  cueCount?: number;
  timingSource?: string;
  disabledReason?: string | null;
}

interface CatalogSection {
  key: string;
  id: 'A' | 'B' | 'C';
  title: string;
  publishable: boolean;
  practiceReady: boolean;
  ready: boolean;
  segments: CatalogSegment[];
  paperId: string;
  paperLabel: string;
  fixture: boolean;
}

interface CatalogPaper {
  paperId: string;
  label: string;
  fixture: boolean;
  audioAvailable: boolean;
  sections: CatalogSection[];
}

interface ResolvedSelection {
  raw: string;
  paperId: string;
  fixture: boolean;
  preview: boolean;
  paper: CatalogPaper;
  section: CatalogSection;
  mode: 'single' | 'section' | 'preview-section' | 'preview-segment';
  segmentIds: string[];
  focusSegmentId?: string;
}

const PREVIEW_LABEL = '试听 · 待听校';

interface SegmentState {
  segmentId: string;
  data: ListeningAttemptResponse;
  checkSummary: SegmentCheckSummary | null;
  checking: boolean;
  confirmIncomplete: boolean;
  subtitleOpen: boolean;
  subtitlesBusy: boolean;
}

const fixturePaperCatalogs: CatalogPaper[] = [
  {
    paperId: 'FIXTURE-LISTENING-MEETING',
    label: '练习示例 · 两道短题（20 秒）',
    fixture: true,
    audioAvailable: false,
    sections: [
      {
        key: 'FIXTURE-LISTENING-MEETING',
        id: 'A',
        title: '两道短题',
        publishable: true,
        practiceReady: true,
        ready: true,
        paperId: 'FIXTURE-LISTENING-MEETING',
        paperLabel: '练习示例 · 两道短题（20 秒）',
        fixture: true,
        segments: [
          {
            segmentId: 'meeting',
            startMs: 0,
            endMs: 20000,
            numbers: [1, 2],
            publishable: true,
            practiceReady: true,
          },
        ],
      },
    ],
  },
  {
    paperId: 'FIXTURE-LISTENING-CONV',
    label: '练习样例 · 长对话 1（第 8–11 题 · 含共享证据）',
    fixture: true,
    audioAvailable: false,
    sections: [
      {
        key: 'FIXTURE-LISTENING-CONV',
        id: 'A',
        title: '长对话 1',
        publishable: true,
        practiceReady: true,
        ready: true,
        paperId: 'FIXTURE-LISTENING-CONV',
        paperLabel: '练习样例 · 长对话 1（第 8–11 题 · 含共享证据）',
        fixture: true,
        segments: [
          {
            segmentId: 'conv-8-11',
            startMs: 0,
            endMs: 32000,
            numbers: [8, 9, 10, 11],
            publishable: true,
            practiceReady: true,
          },
        ],
      },
    ],
  },
];

const route = useRoute();
const rawFixtureQuery = typeof route.query.fixture === 'string' ? route.query.fixture : '';

function normalizeSelection(raw: string) {
  if (raw.startsWith('FIXTURE-') && raw.includes('|')) return raw.split('|')[0];
  return raw;
}

// 普通入口不展示合成示例；只有显式 ?fixture=FIXTURE-* 才开放回归示例。
// 其他 ?fixture=paperId|segmentId 查询仍用于单词本返回真题定位。
const explicitFixtureQuery = rawFixtureQuery.startsWith('FIXTURE-') ? normalizeSelection(rawFixtureQuery) : '';
const fixturesEnabled = Boolean(explicitFixtureQuery);
const initialQuerySelection =
  explicitFixtureQuery ||
  (rawFixtureQuery && !rawFixtureQuery.startsWith('FIXTURE-') ? normalizeSelection(rawFixtureQuery) : '');

const selectedSelection = ref(initialQuerySelection);
let routeBackJump: { selection: string; itemId: string; ms: number } | null =
  route.query.item || route.query.ms !== undefined
    ? {
        selection: normalizeSelection(rawFixtureQuery || ''),
        itemId: route.query.item ? String(route.query.item) : '',
        ms: Number(route.query.ms),
      }
    : null;

const catalogPapers = ref<OfficialPaperCatalogResponse[]>([]);
let catalogPromise: Promise<void> | null = null;

function loadCatalog() {
  if (!catalogPromise) {
    catalogPromise = apiRequest<{ papers: OfficialPaperCatalogResponse[] }>('/api/official/papers')
      .then((res) => {
        catalogPapers.value = (res.papers ?? []).filter((p) => inStudyScope(p));
      })
      .catch(() => {
        catalogPapers.value = [];
      });
  }
  return catalogPromise;
}

const fixturePaperCatalogsComputed = computed(() => (fixturesEnabled ? fixturePaperCatalogs : []));

function pickPracticeReady(primary: unknown, secondary: unknown, fallback: boolean) {
  if (typeof primary === 'boolean') return primary;
  if (typeof secondary === 'boolean') return secondary;
  return fallback;
}

const officialPaperCatalogs = computed<CatalogPaper[]>(() =>
  catalogPapers.value.map((paper) => {
    const listeningSegments = Array.isArray(paper.listeningSegments) ? paper.listeningSegments : [];
    const metaById = new Map(listeningSegments.map((seg) => [seg.segmentId, seg]));
    const rawSections: ListeningSectionMeta[] =
      Array.isArray(paper.listeningSections) && paper.listeningSections.length > 0
        ? paper.listeningSections
        : listeningSegments.length > 0
          ? [
              {
                id: 'A',
                title: '听力',
                publishable: listeningSegments.length > 0 && listeningSegments.every((seg) => seg.publishable),
                practiceReady:
                  listeningSegments.length > 0 &&
                  listeningSegments.every((seg) => pickPracticeReady(seg.practiceReady, undefined, seg.publishable)),
                segments: listeningSegments.map((seg) => ({
                  segmentId: seg.segmentId,
                  startMs: seg.startMs,
                  endMs: seg.endMs,
                  numbers: [],
                  publishable: seg.publishable,
                  practiceReady: seg.practiceReady,
                })),
              },
            ]
          : [];
    const sections: CatalogSection[] = rawSections.map((section) => {
      const segments: CatalogSegment[] = section.segments.map((seg) => {
        const meta = metaById.get(seg.segmentId);
        const open = pickPracticeReady(
          seg.practiceReady,
          meta?.practiceReady,
          Boolean(seg.publishable && meta?.publishable !== false),
        );
        return {
          segmentId: seg.segmentId,
          startMs: seg.startMs ?? meta?.startMs ?? 0,
          endMs: seg.endMs ?? meta?.endMs ?? 0,
          numbers: Array.isArray(seg.numbers) ? seg.numbers : [],
          publishable: open,
          practiceReady: open,
          practiceTier: meta?.practiceTier,
          cueCount: meta?.cueCount,
          timingSource: meta?.timingSource,
          disabledReason: meta?.disabledReason,
        };
      });
      const sectionOpen = pickPracticeReady(section.practiceReady, undefined, section.publishable);
      const ready = Boolean(sectionOpen && segments.length > 0 && segments.every((seg) => seg.publishable));
      return {
        key: `${paper.paperId}|section:${section.id}`,
        id: section.id,
        title: section.title,
        publishable: sectionOpen,
        practiceReady: sectionOpen,
        ready,
        segments,
        paperId: paper.paperId,
        paperLabel: paper.label,
        fixture: false,
      };
    });
    return {
      paperId: paper.paperId,
      label: paper.label,
      fixture: false,
      audioAvailable: paper.audioAvailable ?? Boolean(paper.canReviewAudio),
      sections,
    };
  }),
);

const paperCatalogs = computed<CatalogPaper[]>(() => [
  ...fixturePaperCatalogsComputed.value,
  ...officialPaperCatalogs.value,
]);

function paperPreviewAllowed(paper: CatalogPaper) {
  if (paper.fixture || !paper.audioAvailable) return false;
  return !paper.sections.some(
    (section) => section.ready || section.segments.some((seg) => seg.publishable),
  );
}

function sectionPreviewAllowed(section: CatalogSection, paper: CatalogPaper | null | undefined) {
  return Boolean(
    paper &&
      paper.paperId === section.paperId &&
      paperPreviewAllowed(paper) &&
      section.segments.length > 0,
  );
}

function segmentPreviewAllowed(seg: CatalogSegment, paper: CatalogPaper | null | undefined) {
  return Boolean(paper && paperPreviewAllowed(paper) && !seg.publishable);
}

function resolveSelection(raw: string): ResolvedSelection | null {
  if (!raw) return null;
  if (raw.startsWith('FIXTURE-')) {
    if (!fixturesEnabled) return null;
    const paperId = raw.split('|')[0];
    const paper = paperCatalogs.value.find((p) => p.paperId === paperId);
    const section = paper?.sections[0];
    const segment = section?.segments[0];
    if (!paper || !section || !segment || !segment.publishable) return null;
    return {
      raw,
      paperId,
      fixture: true,
      preview: false,
      paper,
      section,
      mode: 'single',
      segmentIds: [segment.segmentId],
    };
  }
  const [paperId, part] = raw.split('|');
  if (!paperId || !part) return null;
  const paper = paperCatalogs.value.find((p) => p.paperId === paperId);
  if (!paper) return null;
  if (part.startsWith('section:')) {
    const id = part.slice('section:'.length);
    const section = paper.sections.find((s) => s.id === id);
    if (!section) return null;
    if (section.ready) {
      return {
        raw,
        paperId,
        fixture: false,
        preview: false,
        paper,
        section,
        mode: 'section',
        segmentIds: section.segments.map((s) => s.segmentId),
      };
    }
    if (sectionPreviewAllowed(section, paper)) {
      return {
        raw,
        paperId,
        fixture: false,
        preview: true,
        paper,
        section,
        mode: 'preview-section',
        segmentIds: section.segments.map((s) => s.segmentId),
      };
    }
    return null;
  }
  const section = paper.sections.find((s) => s.segments.some((seg) => seg.segmentId === part));
  const segment = section?.segments.find((seg) => seg.segmentId === part);
  if (!section || !segment) return null;
  if (segment.publishable) {
    if (section.ready) {
      return {
        raw,
        paperId,
        fixture: false,
        preview: false,
        paper,
        section,
        mode: 'section',
        segmentIds: section.segments.map((s) => s.segmentId),
        focusSegmentId: part,
      };
    }
    return { raw, paperId, fixture: false, preview: false, paper, section, mode: 'single', segmentIds: [part] };
  }
  if (segmentPreviewAllowed(segment, paper)) {
    return {
      raw,
      paperId,
      fixture: false,
      preview: true,
      paper,
      section,
      mode: 'preview-segment',
      segmentIds: [part],
    };
  }
  return null;
}

const targetInfo = computed(() => resolveSelection(selectedSelection.value));
const isWholeSection = computed(() => targetInfo.value?.mode === 'section');
const isPreview = computed(() => Boolean(targetInfo.value?.preview));

function selectionPaperId(raw: string) {
  return raw.split('|')[0];
}

const currentPaperCatalog = computed<CatalogPaper | null>(
  () => paperCatalogs.value.find((p) => p.paperId === selectionPaperId(selectedSelection.value)) ?? null,
);

function paperForSection(section: CatalogSection) {
  const current = currentPaperCatalog.value;
  if (current?.paperId === section.paperId) return current;
  return paperCatalogs.value.find((p) => p.paperId === section.paperId) ?? null;
}

const selectedSegmentId = computed(() => {
  const parts = selectedSelection.value.split('|');
  if (parts.length < 2 || parts[1].startsWith('section:')) return null;
  return parts[1];
});

const activeSection = computed<CatalogSection | null>(() => {
  const resolved = targetInfo.value?.section;
  if (resolved) return resolved;
  const paper = currentPaperCatalog.value;
  if (!paper) return null;
  return (
    (selectedSegmentId.value
      ? paper.sections.find((s) => s.segments.some((seg) => seg.segmentId === selectedSegmentId.value))
      : null) ??
    paper.sections[0] ??
    null
  );
});

const activeSectionSegments = computed(() => {
  const section = activeSection.value;
  if (!section) return [];
  const paper = paperForSection(section);
  return section.segments.filter((seg) => seg.publishable || segmentPreviewAllowed(seg, paper));
});

const canPlayWholeSection = computed(
  () => Boolean(targetInfo.value && !targetInfo.value.fixture && targetInfo.value.section.ready),
);

const wholeSectionSelection = computed(() =>
  targetInfo.value ? `${targetInfo.value.paperId}|section:${targetInfo.value.section.id}` : '',
);

function sectionNumbers(section: CatalogSection) {
  const numbers = [...new Set(section.segments.flatMap((seg) => seg.numbers ?? []))].sort((a, b) => a - b);
  if (numbers.length === 0) return `共 ${section.segments.length} 篇`;
  if (numbers.length === 1) return `第 ${numbers[0]} 题`;
  return `第 ${numbers[0]}–${numbers[numbers.length - 1]} 题`;
}

function sectionHasPublishable(section: CatalogSection) {
  return section.segments.some((seg) => seg.publishable);
}

function sectionStatusLabel(section: CatalogSection, paper = paperForSection(section)) {
  if (section.ready) return `整节 · ${sectionNumbers(section)}`;
  if (sectionPreviewAllowed(section, paper)) return PREVIEW_LABEL;
  return sectionHasPublishable(section) ? '部分可练' : '暂未开放';
}

function sectionEntryEnabled(section: CatalogSection, paper = paperForSection(section)) {
  return section.ready || sectionPreviewAllowed(section, paper) || sectionHasPublishable(section);
}

function numbersText(numbers: number[]) {
  if (numbers.length === 0) return '';
  const sorted = [...numbers].sort((a, b) => a - b);
  if (sorted.length === 1) return `第 ${sorted[0]} 题`;
  return `第 ${sorted[0]}–${sorted[sorted.length - 1]} 题`;
}

function segmentOptionText(seg: CatalogSegment) {
  return numbersText(seg.numbers) || (seg.segmentId.split('-').at(-1) ?? seg.segmentId);
}

function segmentTier(seg: CatalogSegment | undefined | null) {
  if (!seg || !seg.publishable) return '';
  if (seg.practiceTier === 'auto_aligned_practice') return 'auto_aligned_practice';
  if (!seg.practiceTier && seg.timingSource === 'auto_aligned') return 'auto_aligned_practice';
  return seg.practiceTier ?? '';
}

function segmentNeedsReview(seg: CatalogSegment | undefined | null) {
  return segmentTier(seg) === 'auto_aligned_practice';
}

function segmentStatusLabel(seg: CatalogSegment, paper = currentPaperCatalog.value) {
  if (seg.publishable) return '可练习';
  if (segmentPreviewAllowed(seg, paper)) return PREVIEW_LABEL;
  return '暂未开放';
}

function scrollQuestionIntoView(itemId: string) {
  if (typeof document === 'undefined') return;
  const el = document.querySelector(`[data-item="${CSS.escape(itemId)}"]`);
  el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

let pendingAutoplaySelection: string | null = null;

type PlaybackTarget = { kind: 'section' } | { kind: 'segment'; segmentId: string };

// Data and audio state for the currently loaded passage or entire section.
const segmentStates = ref<SegmentState[]>([]);
const playbackTarget = ref<PlaybackTarget | null>(null);
const snippetOwnerSegmentId = ref<string | null>(null);
const activeItemId = ref<string | null>(null);
const isPlayingSnippet = ref(false);
const isLoadingSnippet = ref(false);
const savedMainTimeMs = ref<number | null>(null);
const showReplayFromStartRed = ref(false);
const statusToast = ref('');
const hintBusy = ref<Record<string, boolean>>({});
const snippetReplayCount = ref(0);
const previewTrackUrls = ref<Record<string, string>>({});
const unsureByItem = ref<Record<string, boolean>>({});
let unsureLoadSeq = 0;
const unsureOpSeq = new Map<string, number>();
const unsureChains = new Map<string, Promise<void>>();
const draftQueues = new Map<string, Promise<void>>();
const activeSeedProfile = ref<'none' | 'perception_weak' | 'revision_logic_weak'>('none');
const drawerOpen = ref(false);
const aiStore = useAiStore();
const aiPanelRef = ref<InstanceType<typeof AiTutorPanel> | null>(null);
const paperPageRef = ref<InstanceType<typeof PaperPage> | null>(null);
const lassoMode = ref(false);
const lassoOnboarding = useLassoOnboarding();
const activeLasso = ref<PaperLassoSelection | null>(null);
let aiDrivingSceneFlag = false;
let aiAudioBackup: { rate: number; timeMs: number; playing: boolean } | null = null;
const aiAudioControlActive = ref(false);

function listeningRefs(q?: ListeningQuestionView | null): Record<string, string | undefined> {
  const data = attemptData.value;
  const state = activeSegmentState.value;
  const question = q ?? currentQuestion.value;
  return {
    ...(data ? { attemptId: data.attempt.attemptId, paperId: data.attempt.paperId } : {}),
    ...(state ? { segmentId: state.segmentId, materialFingerprint: `${data?.attempt.paperId ?? ''}:${state.segmentId}` } : {}),
    ...(question ? { itemId: question.itemId, skillId: question.skillId } : {}),
  };
}

function buildPendingAudioBackup() {
  if (aiAudioBackup) return aiAudioBackup;
  aiAudioBackup = {
    rate: playbackRate.value,
    timeMs: currentTimeMs.value,
    playing: isPlayingMain.value,
  };
  aiAudioControlActive.value = true;
  return aiAudioBackup;
}

function rejectAutoplayIfNeeded(): AiClientActionOutcome | null {
  if (isPlayingMain.value) return null;
  setLoop(null);
  return {
    status: 'rejected',
    reason: 'AUTOPLAY_BLOCKED',
    renderMode: 'autoplay_blocked',
    notice: '浏览器阻止了自动播放，请点击播放键后再试。',
  };
}

async function restoreListeningRestorePoint(point: Record<string, unknown>): Promise<void> {
  const rate = Number(point.rate);
  const timeMs = Number(point.timeMs);
  const targetItem = typeof point.activeItemId === 'string' ? point.activeItemId : null;
  const target = point.playbackTarget as PlaybackTarget | null | undefined;
  setLoop(null);
  aiAudioBackup = null;
  aiAudioControlActive.value = false;
  aiDrivingSceneFlag = true;
  try {
    if (targetItem && segmentStates.value.some((state) => state.data.questions.some((q) => q.itemId === targetItem))) {
      activeItemId.value = targetItem;
    }
    if (target && (target.kind === 'section' || segmentStates.value.some((state) => state.segmentId === target.segmentId))) {
      playbackTarget.value = target;
    }
    if (point.playing !== true) pausePlayer();
    if (Number.isFinite(rate) && rate >= 0.5 && rate <= 1.25) playbackRate.value = rate;
    if (Number.isFinite(timeMs)) restorePosition(Math.max(0, Math.round(timeMs)));
    await nextTick();
    if (point.playing === true && playbackTarget.value) {
      await playWindow(windowForTarget(playbackTarget.value));
    }
  } finally {
    aiDrivingSceneFlag = false;
  }
}

const sceneCtl = useTeachingSceneController({
  autoAdvance: true,
  enterScene: async (scene) => enterListeningScene(scene),
  captureRestorePoint: () => ({
    rate: playbackRate.value,
    timeMs: currentTimeMs.value,
    playing: isPlayingMain.value,
    activeItemId: activeItemId.value,
    playbackTarget: playbackTarget.value ? { ...playbackTarget.value } : null,
  }),
  restorePoint: async (point) => restoreListeningRestorePoint(point),
  executePageAction: (payload) => listeningCapability.execute(payload),
  isWritingNow: () => paperPageRef.value?.isWritingNow?.() ?? false,
  onCompleteEvent: (meta, scene, step) => {
    trackLearning(meta.eventType, listeningRefs(), {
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

const listeningCapability = usePageCapability(
  'listening',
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
      releaseAiAudioControl({ restoreRate: true, userTakeover: false });
      await sceneCtl.exitScene({ restore: true });
      return { status: 'applied', renderMode: 'same_page' };
    },
    [PAGE_ACTIONS.AUDIO_SET_RATE]: (payload) => {
      const rate = Number(payload.args?.rate);
      if (!Number.isFinite(rate) || rate < 0.5 || rate > 1.25) {
        return { status: 'rejected', reason: 'INVALID_RATE', renderMode: 'invalid_rate', notice: 'AI 请求的播放速度无效。' };
      }
      buildPendingAudioBackup();
      playbackRate.value = rate;
      return {
        status: 'applied',
        renderMode: 'audio_rate',
        notice: `AI 已将真实原轨播放速度设为 ${rate}x；你一旦手动暂停、拖动进度或改速，会立即收回播放器控制。`,
      };
    },
    [PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP]: async (payload) => {
      const args = payload.args ?? {};
      const cueId = typeof args.cueId === 'string' ? args.cueId : '';
      if (!cueId) {
        return { status: 'rejected', reason: 'MISSING_CUE', renderMode: 'missing_cue', notice: '缺少要循环的听力句标识。' };
      }
      const segmentArg = typeof args.segmentId === 'string' ? args.segmentId : '';
      const state =
        (segmentArg ? segmentStates.value.find((item) => item.segmentId === segmentArg) : null) ??
        segmentStates.value.find((item) => item.data.segment.cues.some((cue) => cue.id === cueId)) ??
        activeSegmentState.value;
      if (!state) {
        return { status: 'rejected', reason: 'SEGMENT_NOT_FOUND', renderMode: 'segment_not_found', notice: '当前听力篇目未载入，无法定位该句。' };
      }
      const cue = state.data.segment.cues.find((item) => item.id === cueId);
      const [segmentStart, segmentEnd] = state.data.segment.rangeMs;
      const rawStart = typeof args.startMs === 'number' ? args.startMs : cue?.rangeMs[0];
      const rawEnd = typeof args.endMs === 'number' ? args.endMs : cue?.rangeMs[1];
      if (rawStart === undefined || rawEnd === undefined) {
        return { status: 'rejected', reason: 'CUE_NOT_FOUND', renderMode: 'cue_not_found', notice: '未找到该字幕句的时间范围。' };
      }
      const startMs = Math.max(segmentStart, Math.min(segmentEnd - 1, Math.round(rawStart) - 500));
      const endMs = Math.max(startMs + 1, Math.min(segmentEnd, Math.round(rawEnd)));
      const requestedRate = typeof args.rate === 'number' ? args.rate : undefined;
      buildPendingAudioBackup();
      if (requestedRate !== undefined && Number.isFinite(requestedRate) && requestedRate >= 0.5 && requestedRate <= 1.25) {
        playbackRate.value = requestedRate;
      }
      if (isLoadingSnippet.value || isPlayingSnippet.value) stopSnippetPlaybackAndRestore();
      showReplayFromStartRed.value = false;
      playbackTarget.value = { kind: 'segment', segmentId: state.segmentId };
      setLoop({ startMs, endMs });
      await playWindow({ startMs, endMs }, { restart: true });
      const rejected = rejectAutoplayIfNeeded();
      if (rejected) {
        if (aiAudioBackup && playbackRate.value !== aiAudioBackup.rate) {
          playbackRate.value = aiAudioBackup.rate;
        }
        return rejected;
      }
      aiStore.noteAction('play_cue', cueId, { segmentId: state.segmentId });
      trackLearning('listening.cue_replayed', { ...listeningRefs(), segmentId: state.segmentId, cueId }, {
        minRate: playbackRate.value,
        usedMinusHalf: true,
      });
      trackLearning('listening.window_played', { ...listeningRefs(), segmentId: state.segmentId, cueId }, {
        startMs,
        endMs,
        source: 'cue_loop',
      });
      return {
        status: 'applied',
        renderMode: 'audio_cue_loop',
        notice: 'AI 正在循环播放该句（含 0.5 秒前置缓冲，不越段）；你一旦手动暂停或拖动进度条，会立即收回播放器控制。',
      };
    },
  },
  {
    canApplyScene: (scene) => {
      const data = attemptData.value;
      if (!data) {
        return { ok: false, reason: 'ATTEMPT_NOT_LOADED', notice: '当前听力页尚未载入试卷，暂时无法展示讲解。' };
      }
      if (
        scene.target.segmentId &&
        segmentStates.value.length > 0 &&
        !segmentStates.value.some((state) => state.segmentId === scene.target.segmentId)
      ) {
        return { ok: false, reason: 'SCENE_TARGET_NOT_FOUND', notice: '当前未载入该讲解听力段，已保留文字讲解。' };
      }
      return validateSceneTarget(scene, {
        paperId: data.attempt.paperId,
        loadedItemIds: segmentStates.value.flatMap((state) => state.data.questions.map((q) => q.itemId)),
      });
    },
  },
);

function resetTutorHistory() {
  releaseAiAudioControl({ restoreRate: true });
  lassoMode.value = false;
  activeLasso.value = null;
  sceneCtl.clearWithoutRestore();
  void aiPanelRef.value?.resetForContextChange();
}

const mainAudioRef = ref<HTMLAudioElement | null>(null);
const aidLabels: Record<string, string> = {
  helped_correct: '提示后自行改对',
  post_reveal_revision: '查看答案后订正',
  none: '未改变答案',
  still_wrong_after_aid: '提示后仍答错',
  changed_correct_to_wrong: '由对改错',
  unanswered: '未作答',
  post_reveal_only: '查看答案后作答',
  answered_only_after_aid: '提示后首次作答',
};
const showDiagnostics = import.meta.env.DEV && new URLSearchParams(location.search).has('debug');
const snippetPlayer = new WebAudioSnippetPlayer();
let snippetRafId: number | null = null;
let snippetStartPerf = 0;
let snippetBaseMs = 0;
let snippetRunId = 0;

const activeSegmentState = computed<SegmentState | null>(() => {
  const states = segmentStates.value;
  if (states.length === 0) return null;
  return states.find((state) => state.data.questions.some((q) => q.itemId === activeItemId.value)) ?? states[0] ?? null;
});

const attemptData = computed<ListeningAttemptResponse | null>(() => activeSegmentState.value?.data ?? null);

const currentQuestion = computed<ListeningQuestionView | null>(() => {
  const data = attemptData.value;
  if (!data) return null;
  return data.questions.find((q) => q.itemId === activeItemId.value) ?? data.questions[0] ?? null;
});

const { isFocused: listeningFocused, toggleFocus: toggleListeningFocus, exitFocus: exitListeningFocus } = usePracticeFocusMode();

function stepListeningQuestion(delta: -1 | 1): void {
  const all = segmentStates.value.flatMap((state) => state.data.questions);
  if (!all.length) return;
  const idx = Math.max(0, all.findIndex((q) => q.itemId === currentQuestion.value?.itemId));
  const next = all[Math.min(Math.max(0, idx + delta), all.length - 1)];
  if (next) activeItemId.value = next.itemId;
}

usePracticeShortcuts({
  enabled: () => Boolean(attemptData.value && attemptData.value.attempt.mode === 'practice'),
  optionKeys: () => (currentQuestion.value?.options ?? []).map((o) => o.key.toUpperCase()),
  onChoose: (key) => {
    const state = activeSegmentState.value;
    const q = currentQuestion.value;
    if (!state || !q || q.isChecked) return;
    void chooseOption(state, q, key);
  },
  onPrev: () => stepListeningQuestion(-1),
  onNext: () => stepListeningQuestion(1),
  onTogglePlay: () => {
    const state = activeSegmentState.value;
    if (state) void toggleSegmentPlayback(state);
  },
  onToggleFocus: toggleListeningFocus,
  onEscape: () => {
    if (drawerOpen.value) {
      drawerOpen.value = false;
      return;
    }
    if (listeningFocused.value) exitListeningFocus();
  },
});

const activeCheckSummary = computed<SegmentCheckSummary | null>(
  () => activeSegmentState.value?.checkSummary ?? null,
);

const attemptIdForPaper = computed(() => segmentStates.value[0]?.data.attempt.attemptId ?? '');
const paperAnchorId = computed(() => `listening:${isWholeSection.value
  ? wholeSectionSelection.value
  : activeSegmentState.value?.segmentId}`);

const playbackStateForTarget = computed<SegmentState | null>(() => {
  const target = playbackTarget.value;
  if (target?.kind === 'segment') {
    return segmentStates.value.find((state) => state.segmentId === target.segmentId) ?? null;
  }
  return null;
});


const sectionStartMs = computed(() => {
  const states = segmentStates.value;
  if (states.length === 0) return 0;
  return Math.min(...states.map((state) => state.data.segment.rangeMs[0]));
});

const sectionEndMs = computed(() => {
  const states = segmentStates.value;
  if (states.length === 0) return 20000;
  return Math.max(...states.map((state) => state.data.segment.rangeMs[1]));
});

const playbackStartMs = computed(() => {
  const target = playbackTarget.value;
  if (target?.kind === 'segment') {
    return playbackStateForTarget.value?.data.segment.rangeMs[0] ?? 0;
  }
  if (target?.kind === 'section') return sectionStartMs.value;
  return 0;
});

const playbackEndMs = computed(() => {
  const target = playbackTarget.value;
  if (target?.kind === 'segment') {
    return playbackStateForTarget.value?.data.segment.rangeMs[1] ?? 20000;
  }
  if (target?.kind === 'section') return sectionEndMs.value;
  return 20000;
});

function formatSegmentMs(state: SegmentState, absoluteMs: number) {
  return formatClockMs(Math.max(0, absoluteMs - state.data.segment.rangeMs[0]));
}

function previewWindowFor(target: ResolvedSelection | null): ListeningWindow | null {
  if (!target?.preview) return null;
  if (target.mode === 'preview-section') {
    const segments = target.section.segments;
    if (segments.length === 0) return null;
    return {
      startMs: Math.min(...segments.map((seg) => seg.startMs)),
      endMs: Math.max(...segments.map((seg) => seg.endMs)),
    };
  }
  const seg = target.section.segments.find((item) => item.segmentId === target.segmentIds[0]);
  return seg ? { startMs: seg.startMs, endMs: seg.endMs } : null;
}

const previewWindow = computed<ListeningWindow | null>(() => previewWindowFor(targetInfo.value));

const previewAudioUrl = computed(() => {
  const target = targetInfo.value;
  if (!target?.preview) return '';
  return previewTrackUrls.value[target.paperId] ?? '';
});

const previewSelectionLabel = computed(() => {
  const target = targetInfo.value;
  if (!target?.preview) return '';
  if (target.mode === 'preview-section') {
    return sectionNumbers(target.section);
  }
  const seg = target.section.segments.find((s) => s.segmentId === target.segmentIds[0]);
  return seg ? segmentOptionText(seg) : target.section.title;
});

// 唯一音源：整轨原始录音（带 ?v=<hash> 缓存版本），切篇/整节/点句都只在同一音频上移动窗口。
const trackSrc = computed(() => {
  if (targetInfo.value?.preview) return previewAudioUrl.value;
  const states = segmentStates.value;
  if (states.length === 0 || !playbackTarget.value) return '';
  return states[0].data.segment.audioUrl;
});

async function ensurePreviewTrack(paperId: string) {
  const cached = previewTrackUrls.value[paperId];
  if (cached) return cached;
  try {
    const catalog = await apiRequest<{ validation?: { audioUrl?: string | null } | null }>(
      `/api/official/papers/${encodeURIComponent(paperId)}/catalog`,
    );
    const url = catalog.validation?.audioUrl ?? '';
    if (url) previewTrackUrls.value = { ...previewTrackUrls.value, [paperId]: url };
    return url;
  } catch {
    return '';
  }
}

  const {
  currentTimeMs,
  isPlaying: isPlayingMain,
  hasEnded: hasEndedMain,
  audioError,
  playbackRate,
  playWindow,
  seekToMs,
  restorePosition,
  pause: pausePlayer,
  reset: resetPlayer,
  setLoop,
  clearError: clearAudioError,
  handleLoadedMetadata,
  handleTimeUpdate,
  handlePauseEvent,
  handleEndedEvent,
  syncFromAudio,
} = useListeningPlayer({
  audioRef: mainAudioRef,
  getTrackSrc: () => trackSrc.value,
  onPause: () => {
    void saveCurrentProgress();
    if (!aiDrivingSceneFlag && aiAudioControlActive.value) {
      releaseAiAudioControl({ restoreRate: true });
    }
  },
  onEnded: () => {
    void saveCurrentProgress();
  },
});

const initialListenRate = loadSavedListenRate();
if (initialListenRate !== playbackRate.value) {
  playbackRate.value = initialListenRate;
}
const previewPlaying = computed(() => isPlayingMain.value && isPreview.value);
const previewDurationMs = computed(() => {
  const win = previewWindow.value;
  return win ? Math.max(0, win.endMs - win.startMs) : 0;
});
const previewCurrentMs = computed(() => {
  const win = previewWindow.value;
  if (!win) return 0;
  return Math.max(0, Math.min(previewDurationMs.value, currentTimeMs.value - win.startMs));
});

const cueState = computed<SegmentState | null>(() => {
  const target = playbackTarget.value;
  if (target?.kind === 'segment') {
    return segmentStates.value.find((state) => state.segmentId === target.segmentId) ?? activeSegmentState.value;
  }
  if (target?.kind === 'section') {
    const t = currentTimeMs.value;
    return (
      segmentStates.value.find((state) => t >= state.data.segment.rangeMs[0] && t < state.data.segment.rangeMs[1]) ??
      segmentStates.value[0] ??
      null
    );
  }
  return activeSegmentState.value;
});

const playbackSegmentId = computed<string | null>(() => {
  if ((isPlayingSnippet.value || isLoadingSnippet.value) && snippetOwnerSegmentId.value) {
    return snippetOwnerSegmentId.value;
  }
  const target = playbackTarget.value;
  if (target?.kind === 'segment') return target.segmentId;
  if (target?.kind === 'section') {
    const t = currentTimeMs.value;
    const hit = segmentStates.value.find(
      (state) => t >= state.data.segment.rangeMs[0] && t < state.data.segment.rangeMs[1],
    );
    return hit?.segmentId ?? null;
  }
  return null;
});

function isSegmentPlaying(state: SegmentState) {
  if (!isPlayingMain.value) return false;
  const target = playbackTarget.value;
  if (target?.kind === 'segment') return target.segmentId === state.segmentId;
  if (target?.kind === 'section') return cueState.value?.segmentId === state.segmentId;
  return false;
}

function segmentIsActivePlayback(state: SegmentState) {
  if (isPlayingSnippet.value && snippetOwnerSegmentId.value === state.segmentId) return true;
  const target = playbackTarget.value;
  if (target?.kind === 'segment') return target.segmentId === state.segmentId;
  if (target?.kind === 'section') return cueState.value?.segmentId === state.segmentId;
  return false;
}

function segmentCurrentMs(state: SegmentState) {
  const [start, end] = state.data.segment.rangeMs;
  if (!segmentIsActivePlayback(state)) return start;
  return Math.max(start, Math.min(end, currentTimeMs.value));
}

function segmentClockText(state: SegmentState) {
  const [start, end] = state.data.segment.rangeMs;
  return `${formatClockMs(segmentCurrentMs(state) - start)} / ${formatClockMs(Math.max(0, end - start))}`;
}

function segmentProgressPercent(state: SegmentState) {
  const [start, end] = state.data.segment.rangeMs;
  const duration = Math.max(1, end - start);
  return `${Math.min(100, Math.max(0, ((segmentCurrentMs(state) - start) / duration) * 100))}%`;
}

function stateCatalogSegment(state: SegmentState) {
  return activeSection.value?.segments.find((seg) => seg.segmentId === state.segmentId) ?? null;
}

function stateNeedsReview(state: SegmentState) {
  return segmentNeedsReview(stateCatalogSegment(state));
}

function groupEvidenceCueIds(state: SegmentState) {
  const ids = new Set<string>();
  for (const q of state.data.questions) {
    const evidence = q.hint?.evidenceCueIds ?? (q.isChecked || q.hintLevel >= 4 ? q.hint?.revealed?.evidenceCueIds : []);
    if ((q.hintLevel >= 2 || q.isChecked || q.hintLevel >= 4) && evidence) {
      for (const id of evidence) ids.add(id);
    }
  }
  return [...ids];
}

function hintActionLabel(q: ListeningQuestionView) {
  if (q.hintLevel === 0) return '开启本段字幕';
  if (q.hintLevel === 1) return `标红第 ${q.printedNo} 题答案句`;
  if (q.hintLevel === 2) return `听第 ${q.printedNo} 题答案句`;
  if (q.hintLevel === 3) return `查看第 ${q.printedNo} 题答案`;
  return `已揭晓第 ${q.printedNo} 题`;
}

function hintBusyKey(state: SegmentState, q: ListeningQuestionView) {
  return `${state.segmentId}:${q.itemId}`;
}

function isQuestionHintBusy(state: SegmentState, q: ListeningQuestionView) {
  return Boolean(hintBusy.value[hintBusyKey(state, q)]);
}

const wholeSectionPlayLabel = computed(() => {
  const whole = playbackTarget.value?.kind === 'section';
  if (whole && isPlayingMain.value) return '暂停整节';
  if (whole && hasEndedMain.value) return '整节重听';
  return '播放整节';
});

function groupTitle(state: SegmentState, index: number) {
  const ordinal =
    activeSection.value?.segments.findIndex((seg) => seg.segmentId === state.segmentId) ?? index;
  return `第 ${Math.max(0, ordinal) + 1} 篇 · ${segmentRangeLabel(state)}`;
}

function segmentIntro(state: SegmentState) {
  const numbers = [...new Set(state.data.questions.map((q) => q.printedNo))].sort((a, b) => a - b);
  const type = state.data.segment.type || state.data.questions[0]?.type || '';
  const material =
    type.includes('news') ? 'news report' : type.includes('conversation') ? 'conversation' : 'passage';
  if (numbers.length === 0) return `You will hear a ${material}.`;
  if (numbers.length === 1) return `Question ${numbers[0]} is based on the ${material} you have just heard.`;
  if (numbers.length === 2) {
    return `Questions ${numbers[0]} and ${numbers[1]} are based on the ${material} you have just heard.`;
  }
  return `Questions ${numbers[0]} to ${numbers[numbers.length - 1]} are based on the ${material} you have just heard.`;
}

function optionsLayout(q: ListeningQuestionView) {
  const maxLen = q.options.reduce((longest, option) => Math.max(longest, option.text.trim().length), 0);
  return maxLen <= 34 ? 'grid' : 'list';
}

function formatClipRange(state: SegmentState, clip: SnippetClip) {
  return `${formatSegmentMs(state, clip.startMs)}–${formatSegmentMs(state, clip.endMs)}`;
}

const displayedQuestionGroups = computed<SegmentState[]>(() => {
  if (isWholeSection.value) return segmentStates.value;
  return activeSegmentState.value ? [activeSegmentState.value] : [];
});

const subtitlePendingReview = computed(() =>
  displayedQuestionGroups.value.some((group) => stateNeedsReview(group)),
);

function focusItem(itemId: string) {
  if (activeItemId.value !== itemId) activeItemId.value = itemId;
}


function stopSnippetEngine() {
  snippetRunId++;
  snippetPlayer.stop();
  if (snippetRafId !== null) {
    cancelAnimationFrame(snippetRafId);
    snippetRafId = null;
  }
  isPlayingSnippet.value = false;
  isLoadingSnippet.value = false;
  snippetOwnerSegmentId.value = null;
}

function stopSnippetPlaybackAndRestore() {
  const wasActive = isLoadingSnippet.value || isPlayingSnippet.value;
  stopSnippetEngine();
  if (wasActive && savedMainTimeMs.value !== null) {
    currentTimeMs.value = savedMainTimeMs.value;
    if (mainAudioRef.value) {
      try {
        mainAudioRef.value.currentTime = savedMainTimeMs.value / 1000;
      } catch {
        // Audio metadata may not be ready yet.
      }
    }
  }
}

let loadVersion = 0;

function resetMediaState() {
  stopSnippetPlaybackAndRestore();
  resetPlayer({ keepRate: true });
  playbackTarget.value = null;
  snippetOwnerSegmentId.value = null;
  savedMainTimeMs.value = null;
  showReplayFromStartRed.value = false;
  unsureLoadSeq += 1;
  unsureByItem.value = {};
  unsureOpSeq.clear();
  unsureChains.clear();
  resetTutorHistory();
  closeVocab();
  statusToast.value = '';
  snippetReplayCount.value = 0;
  drawerOpen.value = false;
}

function isUnsure(q: ListeningQuestionView) {
  return unsureByItem.value[q.itemId] ?? q.confidence === 'unsure';
}

function applyUnsureLocal(attemptId: string, itemId: string, value: boolean) {
  const map = { ...unsureByItem.value };
  if (value) map[itemId] = true;
  else delete map[itemId];
  unsureByItem.value = map;
  for (const state of segmentStates.value) {
    if (state.data.attempt.attemptId !== attemptId) continue;
    for (const item of state.data.questions) {
      if (item.itemId !== itemId) continue;
      item.confidence = value ? 'unsure' : item.confidence === 'unsure' ? null : item.confidence;
    }
  }
}

async function loadUnsureMarks(attemptId: string) {
  if (!attemptId) return;
  const seq = ++unsureLoadSeq;
  try {
    const res = await apiRequest<{ items: Array<{ itemId: string; unsure: boolean }> }>(
      `/api/attempts/${encodeURIComponent(attemptId)}/unsure`,
    );
    if (seq !== unsureLoadSeq) return;
    if (!segmentStates.value.some((state) => state.data.attempt.attemptId === attemptId)) return;
    const map: Record<string, boolean> = {};
    for (const item of res.items ?? []) {
      if (item.unsure) map[item.itemId] = true;
    }
    unsureByItem.value = map;
    for (const state of segmentStates.value) {
      if (state.data.attempt.attemptId !== attemptId) continue;
      for (const q of state.data.questions) {
        if (map[q.itemId]) q.confidence = 'unsure';
        else if (q.confidence === 'unsure') q.confidence = null;
      }
    }
  } catch {
    if (seq !== unsureLoadSeq) return;
    if (!segmentStates.value.some((state) => state.data.attempt.attemptId === attemptId)) return;
    unsureByItem.value = {};
  }
}

function toggleUnsure(state: SegmentState, q: ListeningQuestionView) {
  const attemptId = state.data.attempt.attemptId;
  if (!attemptId) return;
  unsureLoadSeq += 1;
  const itemId = q.itemId;
  const wasUnsure = isUnsure(q);
  const next = !wasUnsure;
  const opSeq = (unsureOpSeq.get(itemId) ?? 0) + 1;
  unsureOpSeq.set(itemId, opSeq);
  applyUnsureLocal(attemptId, itemId, next);
  const previous = unsureChains.get(itemId) ?? Promise.resolve();
  const task = previous
    .catch(() => {})
    .then(async () => {
      try {
        const res = await apiRequest<{ itemId: string; unsure: boolean }>(
          `/api/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(itemId)}/unsure`,
          {
            method: 'POST',
            body: JSON.stringify({ unsure: next }),
          },
        );
        if (unsureOpSeq.get(itemId) !== opSeq) return;
        if (!segmentStates.value.some((item) => item.data.attempt.attemptId === attemptId)) return;
        const value = typeof res.unsure === 'boolean' ? res.unsure : next;
        applyUnsureLocal(attemptId, itemId, value);
      } catch (err) {
        if (unsureOpSeq.get(itemId) !== opSeq) return;
        if (!segmentStates.value.some((item) => item.data.attempt.attemptId === attemptId)) return;
        applyUnsureLocal(attemptId, itemId, wasUnsure);
        statusToast.value = err instanceof Error ? err.message : '存疑标记保存失败';
      }
    });
  unsureChains.set(itemId, task);
  void task.then(() => {
    if (unsureChains.get(itemId) === task) unsureChains.delete(itemId);
  });
}

function pickDefaultSelection() {
  const papers = officialPaperCatalogs.value;
  for (const paper of papers) {
    const readySection = paper.sections.find((section) => section.ready);
    if (readySection) return readySection.key;
    for (const section of paper.sections) {
      const openSegment = section.segments.find((seg) => seg.publishable);
      if (openSegment) return `${paper.paperId}|${openSegment.segmentId}`;
    }
  }
  for (const paper of papers) {
    if (!paperPreviewAllowed(paper)) continue;
    const section = paper.sections.find((item) => item.segments.length > 0);
    if (section) return section.key;
  }
  return '';
}

async function loadSelection(raw: string, forceNew = false) {
  const version = ++loadVersion;
  const target = resolveSelection(raw);
  if (segmentStates.value.length > 0) {
    await saveCurrentProgress();
    if (version !== loadVersion) return;
  }
  if (unsureChains.size > 0) {
    await Promise.allSettled([...unsureChains.values()]);
    if (version !== loadVersion) return;
  }
  segmentStates.value = [];
  activeItemId.value = null;
  draftQueues.clear();
  resetMediaState();
  if (!target) {
    statusToast.value = '所选内容暂未开放。';
    pendingAutoplaySelection = null;
    return;
  }
  if (target.preview) {
    if (routeBackJump && (routeBackJump.selection === raw || !routeBackJump.selection)) routeBackJump = null;
    const shouldAutoplay = pendingAutoplaySelection === raw;
    pendingAutoplaySelection = null;
    statusToast.value = '';
    const url = await ensurePreviewTrack(target.paperId);
    if (version !== loadVersion) return;
    if (!url) {
      statusToast.value = '试听音频暂不可用。';
      return;
    }
    const win = previewWindowFor(target);
    await nextTick();
    if (version !== loadVersion) return;
    if (win) restorePosition(win.startMs);
    if (shouldAutoplay && win) {
      await nextTick();
      if (version !== loadVersion) return;
      await playPreviewFromStart();
    }
    return;
  }

  const paperKey = `inkprep_listen_attempt_paper_${target.paperId}`;
  const scopesKey = `inkprep_listen_attempt_scopes_${target.paperId}`;
  const legacyKey = `inkprep_listen_attempt_${raw}`;
  const selectedSegmentIds = [...new Set(target.segmentIds)];
  const readScopedAttempts = (): Array<{ segmentIds: string[]; attemptId: string }> => {
    try {
      const rawScopes = localStorage.getItem(scopesKey);
      const parsed = rawScopes ? (JSON.parse(rawScopes) as unknown) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const record = item as { segmentIds?: unknown; attemptId?: unknown };
          if (!Array.isArray(record.segmentIds) || typeof record.attemptId !== 'string') return null;
          const segmentIds = record.segmentIds.filter((id): id is string => typeof id === 'string');
          if (segmentIds.length === 0 || !record.attemptId) return null;
          return { segmentIds, attemptId: record.attemptId };
        })
        .filter((item): item is { segmentIds: string[]; attemptId: string } => item !== null);
    } catch {
      return [];
    }
  };
  const writeScopedAttempt = (segmentIds: string[], attemptId: string) => {
    try {
      const existing = readScopedAttempts();
      const signature = [...new Set(segmentIds)].sort().join('|');
      const next = existing.filter(
        (entry) => [...new Set(entry.segmentIds)].sort().join('|') !== signature,
      );
      next.push({ segmentIds: [...new Set(segmentIds)], attemptId });
      localStorage.setItem(scopesKey, JSON.stringify(next));
    } catch {
      // localStorage may be unavailable; the base key still keeps the latest attempt.
    }
  };
  const segQueryFor = (segmentId: string) =>
    target.fixture ? '' : `?segmentId=${encodeURIComponent(segmentId)}`;
  const fetchSegments = async (sessionId: string) =>
    Promise.all(
      target.segmentIds.map((segmentId) =>
        apiRequest<ListeningAttemptResponse>(`/api/attempts/${sessionId}${segQueryFor(segmentId)}`),
      ),
    );

  let sessionId: string | null = null;
  let fetched: ListeningAttemptResponse[] | null = null;
  if (!forceNew) {
    const routeAttemptId =
      typeof route.query.attemptId === 'string' && route.query.attemptId.trim()
        ? route.query.attemptId.trim()
        : null;
    const scoped = readScopedAttempts();
    const covering = [...scoped]
      .reverse()
      .find((entry) => selectedSegmentIds.every((id) => entry.segmentIds.includes(id)));
    sessionId = routeAttemptId ?? covering?.attemptId ?? null;
    // Legacy single-key storage only applies when no scope map exists yet.
    if (!sessionId && scoped.length === 0) {
      sessionId = localStorage.getItem(paperKey) ?? localStorage.getItem(legacyKey);
    }
    if (sessionId) {
      try {
        fetched = await fetchSegments(sessionId);
        if (routeAttemptId) writeScopedAttempt(selectedSegmentIds, sessionId);
      } catch {
        sessionId = null;
      }
    }
  }
  if (version !== loadVersion) return;

  try {
    if (!sessionId || !fetched) {
      const created = await apiRequest<{ attemptId: string }>('/api/attempts', {
        method: 'POST',
        body: JSON.stringify({
          paperId: target.paperId,
          mode: 'practice',
          exam: 'CET4',
          ...(target.fixture ? {} : { scope: { segmentIds: selectedSegmentIds } }),
        }),
      });
      if (version !== loadVersion) return;
      sessionId = created.attemptId;
      writeScopedAttempt(selectedSegmentIds, sessionId);
      fetched = await fetchSegments(sessionId);
      if (version !== loadVersion) return;
    }

    localStorage.setItem(paperKey, sessionId!);
    localStorage.removeItem(legacyKey);
    segmentStates.value = target.segmentIds.map((segmentId, index) => ({
      segmentId,
      data: fetched![index],
      checkSummary: fetched![index].segment.frozenCheckResult ?? null,
      checking: false,
      confirmIncomplete: false,
      subtitleOpen: Boolean(fetched![index].segment.subtitlesEnabled),
      subtitlesBusy: false,
    }));
    void loadUnsureMarks(segmentStates.value[0]?.data.attempt.attemptId ?? '');
    playbackTarget.value =
      target.mode === 'section'
        ? target.focusSegmentId
          ? { kind: 'segment', segmentId: target.focusSegmentId }
          : { kind: 'section' }
        : { kind: 'segment', segmentId: target.segmentIds[0] };

    const jump =
      routeBackJump && (routeBackJump.selection === raw || !routeBackJump.selection) ? routeBackJump : null;
    const allQuestions = segmentStates.value.flatMap((state) => state.data.questions);
    const focusQuestions = target.focusSegmentId
      ? segmentStates.value.find((state) => state.segmentId === target.focusSegmentId)?.data.questions ?? []
      : [];
    const initialQuestion =
      (jump ? allQuestions.find((q) => q.itemId === jump.itemId) : null) ??
      focusQuestions[0] ??
      allQuestions[0] ??
      null;
    activeItemId.value = initialQuestion?.itemId ?? null;
    const initialMs = resolveInitialTimeMs(playbackTarget.value, jump);
    if (jump) routeBackJump = null;

    const shouldAutoplay = pendingAutoplaySelection === raw;
    if (shouldAutoplay) pendingAutoplaySelection = null;
    await nextTick();
    if (version !== loadVersion) return;
    restorePosition(initialMs);
    if (initialQuestion && target.focusSegmentId) {
      void nextTick(() => scrollQuestionIntoView(initialQuestion.itemId));
    }
    if (shouldAutoplay) {
      await restartPlaybackFromStart();
    }
    await tryConsumeQueuedListeningScene();
  } catch (err) {
    if (version !== loadVersion) return;
    segmentStates.value = [];
    activeItemId.value = null;
    pendingAutoplaySelection = null;
    statusToast.value = err instanceof Error ? err.message : '听力练习加载失败';
  }
}

function trackListeningFocus(q?: ListeningQuestionView | null) {
  const target = q ?? currentQuestion.value;
  if (!target || !attemptData.value) return;
  trackLearning('listening.item_focused', listeningRefs(target), { printedNo: target.printedNo });
}

watch(activeItemId, () => {
  stopSnippetPlaybackAndRestore();
  showReplayFromStartRed.value = false;
  if (!aiDrivingSceneFlag) {
    if (sceneCtl.waitingForUser.value?.kind !== 'select_option') {
      aiStore.bumpRouteEpoch();
      resetTutorHistory();
    }
    trackListeningFocus();
  }
  closeVocab();
  drawerOpen.value = false;
});

watch(selectedSelection, (value) => {
  if (pendingAutoplaySelection && pendingAutoplaySelection !== value) pendingAutoplaySelection = null;
  void loadSelection(value, false);
});

onMounted(async () => {
  window.addEventListener('inkprep:flush-listening-progress', handleFlushListeningProgress);
  window.addEventListener('pagehide', handlePageHide);
  if (explicitFixtureQuery) {
    if (routeBackJump && !routeBackJump.selection) routeBackJump.selection = explicitFixtureQuery;
    void loadCatalog();
    await loadSelection(explicitFixtureQuery, false);
    return;
  }
  await loadCatalog();
  if (selectedSelection.value) {
    if (resolveSelection(selectedSelection.value)) {
      await loadSelection(selectedSelection.value, false);
      return;
    }
    selectedSelection.value = '';
    if (routeBackJump && routeBackJump.selection === initialQuerySelection) routeBackJump.selection = '';
  }
  const initial = pickDefaultSelection();
  if (!initial) return;
  if (routeBackJump && !routeBackJump.selection) routeBackJump.selection = initial;
  selectedSelection.value = initial;
});

onDeactivated(() => {
  if (isLoadingSnippet.value || isPlayingSnippet.value) stopSnippetPlaybackAndRestore();
  if (isPlayingMain.value) pauseMainPlayback();
  void flushListeningProgress();
  // Release decoded full-track PCM AudioBuffer while cached in KeepAlive to avoid iPad/Safari OOM.
  snippetPlayer.dispose();
});

onActivated(() => {
  syncFromAudio();
  if (attemptData.value) {
    void nextTick().then(() => tryConsumeQueuedListeningScene());
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('inkprep:flush-listening-progress', handleFlushListeningProgress);
  window.removeEventListener('pagehide', handlePageHide);
  unsureLoadSeq += 1;
  if (isLoadingSnippet.value || isPlayingSnippet.value) stopSnippetPlaybackAndRestore();
  if (isPlayingMain.value) pauseMainPlayback();
  void flushListeningProgress();
  snippetPlayer.dispose();
});

function windowForTarget(target: PlaybackTarget | null): ListeningWindow {
  if (target?.kind === 'section') {
    return { startMs: sectionStartMs.value, endMs: sectionEndMs.value };
  }
  const state = target?.kind === 'segment'
    ? segmentStates.value.find((item) => item.segmentId === target.segmentId)
    : null;
  const range = state?.data.segment.rangeMs ?? [0, 20000];
  return { startMs: range[0], endMs: range[1] };
}

function resolveInitialTimeMs(target: PlaybackTarget | null, jump: { ms: number } | null): number {
  if (!target) return 0;
  const win = windowForTarget(target);
  if (jump && Number.isFinite(jump.ms) && jump.ms >= win.startMs && jump.ms < win.endMs) {
    return Math.round(jump.ms);
  }
  if (target.kind === 'segment') {
    const state = segmentStates.value.find((item) => item.segmentId === target.segmentId);
    const [start, end] = state?.data.segment.rangeMs ?? [win.startMs, win.endMs];
    const saved = state?.data.segment.playPositionMs ?? 0;
    if (saved > start && saved < end) return Math.round(saved);
    return start;
  }
  const candidates = segmentStates.value
    .map((state) => ({ saved: state.data.segment.playPositionMs ?? 0, range: state.data.segment.rangeMs }))
    .filter((item) => item.saved >= item.range[0] && item.saved < item.range[1]);
  if (candidates.length > 0) {
    return Math.round(candidates.reduce((latest, item) => (item.saved > latest.saved ? item : latest)).saved);
  }
  return win.startMs;
}

const progressChains = new Map<string, Promise<void>>();
const lastProgressSent = new Map<string, number>();

function persistSegmentProgress(segmentId: string, attemptId: string, absoluteMs: number) {
  const rounded = Math.round(absoluteMs);
  if (lastProgressSent.get(segmentId) === rounded) {
    return progressChains.get(segmentId) ?? Promise.resolve();
  }
  lastProgressSent.set(segmentId, rounded);
  const previous = progressChains.get(segmentId) ?? Promise.resolve();
  const task = previous
    .catch(() => {})
    .then(async () => {
      try {
        await apiRequest(`/api/attempts/${attemptId}/segments/${encodeURIComponent(segmentId)}/progress`, {
          method: 'POST',
          body: JSON.stringify({ playPositionMs: rounded }),
        });
      } catch {
        if (lastProgressSent.get(segmentId) === rounded) lastProgressSent.delete(segmentId);
      }
    });
  progressChains.set(segmentId, task);
  void task.then(() => {
    if (progressChains.get(segmentId) === task) progressChains.delete(segmentId);
  });
  return task;
}

function currentProgressSnapshot() {
  const states = segmentStates.value;
  if (states.length === 0) return null;
  const target = playbackTarget.value;
  const timeMs = Math.round(currentTimeMs.value);
  let state: SegmentState | undefined;
  if (target?.kind === 'segment') {
    state = states.find((item) => item.segmentId === target.segmentId);
  } else {
    state =
      states.find((item) => timeMs >= item.data.segment.rangeMs[0] && timeMs <= item.data.segment.rangeMs[1]) ??
      (timeMs < states[0].data.segment.rangeMs[0] ? states[0] : states[states.length - 1]);
  }
  if (!state) return null;
  const [start, end] = state.data.segment.rangeMs;
  return {
    segmentId: state.segmentId,
    attemptId: state.data.attempt.attemptId,
    playPositionMs: Math.max(start, Math.min(end, timeMs)),
  };
}

function saveCurrentProgress() {
  const snapshot = currentProgressSnapshot();
  if (!snapshot) return Promise.resolve();
  return persistSegmentProgress(snapshot.segmentId, snapshot.attemptId, snapshot.playPositionMs);
}

async function flushListeningProgress() {
  const active = saveCurrentProgress();
  await Promise.allSettled([active, ...progressChains.values()]);
}

function handleFlushListeningProgress() {
  void flushListeningProgress();
}

function handlePageHide() {
  void flushListeningProgress();
}

defineExpose({ flushListeningProgress });

function pauseMainPlayback() {
  releaseAiAudioControl();
  pausePlayer();
}

async function restartPlaybackFromStart() {
  releaseAiAudioControl();
  stopSnippetPlaybackAndRestore();
  showReplayFromStartRed.value = false;
  const target = playbackTarget.value;
  if (!target) return;
  await playWindow(windowForTarget(target), { restart: true });
}

function playWholeSection() {
  if (!canPlayWholeSection.value) return;
  releaseAiAudioControl();
  if (isLoadingSnippet.value || isPlayingSnippet.value) stopSnippetPlaybackAndRestore();
  if (!isWholeSection.value) {
    pendingAutoplaySelection = wholeSectionSelection.value;
    selectedSelection.value = wholeSectionSelection.value;
    return;
  }
  if (playbackTarget.value?.kind === 'section' && isPlayingMain.value) {
    pauseMainPlayback();
    return;
  }
  playbackTarget.value = { kind: 'section' };
  clearAudioError();
  const window = windowForTarget({ kind: 'section' });
  void playWindow(window).then(() => {
    if (!isPlayingMain.value) return;
    trackLearning('listening.window_played', listeningRefs(), {
      startMs: window.startMs,
      endMs: window.endMs,
      source: 'natural_play',
    });
  });
}

async function toggleSegmentPlayback(state: SegmentState) {
  if (isSegmentPlaying(state)) {
    pauseMainPlayback();
    return;
  }
  releaseAiAudioControl();
  if (isLoadingSnippet.value || isPlayingSnippet.value) stopSnippetPlaybackAndRestore();
  const target: PlaybackTarget = { kind: 'segment', segmentId: state.segmentId };
  playbackTarget.value = target;
  clearAudioError();
  const window = windowForTarget(target);
  await playWindow(window);
  if (isPlayingMain.value) {
    trackLearning('listening.window_played', { ...listeningRefs(), segmentId: state.segmentId }, {
      startMs: window.startMs,
      endMs: window.endMs,
      source: 'natural_play',
    });
  }
}

async function seekCuePlayback(state: SegmentState, _cue: CueItem, startMs: number) {
  releaseAiAudioControl();
  showReplayFromStartRed.value = false;
  if (isLoadingSnippet.value || isPlayingSnippet.value) stopSnippetPlaybackAndRestore();
  const target: PlaybackTarget =
    playbackTarget.value?.kind === 'section'
      ? { kind: 'section' }
      : { kind: 'segment', segmentId: state.segmentId };
  playbackTarget.value = target;
  const window = windowForTarget(target);
  await seekToMs(startMs, { play: true, window });
  if (isPlayingMain.value) {
    trackLearning('listening.window_played', { ...listeningRefs(), segmentId: state.segmentId }, {
      startMs,
      endMs: window.endMs,
      source: 'manual_seek',
    });
  }
}

async function playPreviewFromStart() {
  const win = previewWindow.value;
  if (!win) return;
  releaseAiAudioControl();
  clearAudioError();
  await playWindow(win, { restart: true });
}

async function togglePreviewPlay() {
  const win = previewWindow.value;
  if (!win) return;
  if (isPlayingMain.value) {
    pauseMainPlayback();
    return;
  }
  releaseAiAudioControl();
  clearAudioError();
  await playWindow(win);
}

async function restartPreviewFromZero() {
  await playPreviewFromStart();
}

function draftKey(attemptId: string, itemId: string) {
  return `${attemptId}:${itemId}`;
}

function latestQuestion(state: SegmentState, itemId: string) {
  return state.data.questions.find((item) => item.itemId === itemId) ?? null;
}

async function waitForSegmentDrafts(state: SegmentState) {
  const attemptId = state.data.attempt.attemptId;
  const pending = state.data.questions
    .map((q) => draftQueues.get(draftKey(attemptId, q.itemId)))
    .filter((task): task is Promise<void> => Boolean(task));
  if (pending.length > 0) await Promise.allSettled(pending);
}

async function chooseOption(state: SegmentState, q: ListeningQuestionView, optionKey: string) {
  if (!state || state.checking) return;
  if (activeItemId.value !== q.itemId) activeItemId.value = q.itemId;
  const data = state.data;

  if (data.segment.segmentChecked || q.isChecked) {
    try {
      const rev = await apiRequest<{
        revisionId: string;
        revisionNo: number;
        phase: string;
        answerValue: string | null;
      }>(`/api/attempts/${data.attempt.attemptId}/questions/${q.itemId}/revisions`, {
        method: 'POST',
        body: JSON.stringify({ answerValue: optionKey, phase: 'post_reveal' }),
      });
      if (!segmentStates.value.includes(state)) return;
      const targetQ = latestQuestion(state, q.itemId);
      if (targetQ) targetQ.revisions = [...(targetQ.revisions ?? []), rev];
      statusToast.value = `本篇已冻结：已记录独立订正 #${rev.revisionNo}（${optionKey}）`;
    } catch (err) {
      if (segmentStates.value.includes(state)) {
        statusToast.value = err instanceof Error ? err.message : '订正保存失败';
      }
    }
    return;
  }

  if (state.confirmIncomplete) state.confirmIncomplete = false;
  const version = loadVersion;
  const attemptId = data.attempt.attemptId;
  const itemId = q.itemId;
  const previousAnswer = q.draftAnswer;
  const prevChoice = q.draftAnswer;
  q.draftAnswer = optionKey;
  if (prevChoice !== optionKey) {
    trackChoice('listening', listeningRefs(q), optionKey);
  }

  // 同一题草稿按点击顺序串行写入，避免乱序响应覆盖最新选择。
  const key = draftKey(attemptId, itemId);
  const previousTask = draftQueues.get(key) ?? Promise.resolve();
  const task = previousTask
    .catch(() => {})
    .then(async () => {
      if (version !== loadVersion || !segmentStates.value.includes(state)) return;
      try {
        await apiRequest(`/api/attempts/${attemptId}/draft`, {
          method: 'PATCH',
          body: JSON.stringify({ itemId, selectedAnswer: optionKey }),
        });
      } catch (err) {
        if (version !== loadVersion || !segmentStates.value.includes(state)) return;
        const current = latestQuestion(state, itemId);
        if (!state.data.segment.segmentChecked && current && current.draftAnswer === optionKey) {
          current.draftAnswer = previousAnswer;
        }
        statusToast.value = err instanceof Error ? err.message : '答案保存失败';
      }
    });
  draftQueues.set(key, task);
  await task;
  await sceneCtl.notifyUserInteraction('select_option');
}

function applySubtitlesUnlocked(state: SegmentState, cues?: CueItem[]) {
  state.data.segment.subtitlesEnabled = true;
  if (cues) state.data.segment.cues = cues;
  state.subtitleOpen = true;
  for (const item of state.data.questions) {
    if (item.hintLevel < 1) {
      item.hintLevel = 1;
      if (item.hint) item.hint = { ...item.hint, hintLevel: 1, subtitlesEnabled: true };
    }
  }
}

 async function toggleSegmentSubtitles(state: SegmentState) {
  const beforeReveal =
    !state.data.segment.segmentChecked &&
    !state.data.questions.some((q) => q.isChecked || (q.hintLevel ?? 0) >= 4);
  const currentQuestion = state.data.questions.find((q) => q.itemId === activeItemId.value) ?? state.data.questions[0];
  const trackSubtitle = (visible: boolean) => {
    trackLearning('listening.subtitle_toggled', listeningRefs(currentQuestion), {
      visible,
      beforeReveal,
      segmentId: state.segmentId,
    });
  };
  if (state.data.segment.subtitlesEnabled) {
    state.subtitleOpen = !state.subtitleOpen;
    trackSubtitle(state.subtitleOpen);
    return;
  }
  if (state.subtitlesBusy) return;
  state.subtitlesBusy = true;
  const version = loadVersion;
  const ownerData = state.data;
  const segmentId = state.segmentId;
  const playPositionMs = Math.round(
    segmentIsActivePlayback(state) ? currentTimeMs.value : ownerData.segment.rangeMs[0],
  );
  try {
    const res = await apiRequest<{ subtitlesEnabled: boolean; cues: CueItem[] }>(
      `/api/attempts/${ownerData.attempt.attemptId}/segments/${encodeURIComponent(segmentId)}/subtitles`,
      {
        method: 'POST',
        body: JSON.stringify({ playPositionMs }),
      },
    );
    if (version !== loadVersion || !segmentStates.value.includes(state)) return;
    applySubtitlesUnlocked(state, Array.isArray(res.cues) ? res.cues : undefined);
    trackSubtitle(true);
  } catch (err) {
    if (version === loadVersion && segmentStates.value.includes(state)) {
      statusToast.value = err instanceof Error ? err.message : '字幕开启失败';
    }
  } finally {
    state.subtitlesBusy = false;
  }
}

async function focusQuestion(_state: SegmentState, q: ListeningQuestionView) {
  if (activeItemId.value !== q.itemId) {
    activeItemId.value = q.itemId;
    await nextTick();
  }
}

async function replaySnippetClip(state: SegmentState, q: ListeningQuestionView, clip: SnippetClip) {
  await focusQuestion(state, q);
  trackLearning('listening.cue_replayed', { ...listeningRefs(q), segmentId: state.segmentId, cueId: clip.cueIds?.[0] }, {
    clipId: clip.clipId,
    minRate: playbackRate.value,
    usedMinusHalf: false,
  });
  await playSnippetClip(state, q, clip, true);
  trackLearning('listening.window_played', { ...listeningRefs(q), segmentId: state.segmentId, cueId: clip.cueIds?.[0] }, {
    startMs: clip.startMs,
    endMs: clip.endMs,
    source: 'cue_loop',
  });
}

async function playSnippetClip(
  ownerState: SegmentState,
  targetQuestion: ListeningQuestionView,
  clip: SnippetClip,
  isManualReplay = false,
) {
  if (!ownerState || !targetQuestion) return;
  releaseAiAudioControl();
  const version = loadVersion;
  const owner = ownerState.data;
  const targetItemId = targetQuestion.itemId;
  const audio = mainAudioRef.value;

  if (!isLoadingSnippet.value && !isPlayingSnippet.value) {
    const mainMs =
      audio && audio.readyState >= 1
        ? Math.round(audio.currentTime * 1000)
        : Math.round(currentTimeMs.value);
    savedMainTimeMs.value = Math.max(playbackStartMs.value, Math.min(playbackEndMs.value, mainMs));
    if (isPlayingMain.value) pauseMainPlayback();
  }

  stopSnippetEngine();
  const runId = snippetRunId;
  snippetOwnerSegmentId.value = owner.segment.segmentId;
  isLoadingSnippet.value = true;
  isPlayingSnippet.value = false;
  if (savedMainTimeMs.value !== null) currentTimeMs.value = savedMainTimeMs.value;

  const stillFocused = () =>
    version === loadVersion &&
    segmentStates.value.some((state) => state.data === owner) &&
    activeSegmentState.value?.data === owner &&
    currentQuestion.value?.itemId === targetItemId;

  const tickSnippet = () => {
    if (runId !== snippetRunId || !isPlayingSnippet.value) return;
    const elapsed = (performance.now() - snippetStartPerf) * playbackRate.value;
    currentTimeMs.value = Math.min(clip.endMs - 1, Math.round(snippetBaseMs + elapsed));
    snippetRafId = requestAnimationFrame(tickSnippet);
  };

  try {
    if (isManualReplay) {
      const rep = await apiRequest<{ replayCount: number }>(
        `/api/attempts/${owner.attempt.attemptId}/segments/${owner.segment.segmentId}/snippet-replay`,
        {
          method: 'POST',
          body: JSON.stringify({
            itemId: targetItemId,
            clipId: clip.clipId,
            startMs: clip.startMs,
            endMs: clip.endMs,
          }),
        },
      );
      if (runId !== snippetRunId) return;
      if (!stillFocused()) {
        stopSnippetPlaybackAndRestore();
        return;
      }
      snippetReplayCount.value = rep.replayCount;
    }

    if (runId !== snippetRunId) return;
    if (!stillFocused()) {
      stopSnippetPlaybackAndRestore();
      return;
    }

    await snippetPlayer.playInterval({
      audioUrl: owner.segment.audioUrl,
      startMs: clip.startMs,
      endMs: clip.endMs,
      playbackRate: playbackRate.value,
      onStarted: () => {
        if (runId !== snippetRunId) return;
        if (!stillFocused()) {
          stopSnippetPlaybackAndRestore();
          return;
        }
        isLoadingSnippet.value = false;
        isPlayingSnippet.value = true;
        snippetBaseMs = clip.startMs;
        currentTimeMs.value = clip.startMs;
        snippetStartPerf = performance.now();
        if (snippetRafId !== null) cancelAnimationFrame(snippetRafId);
        snippetRafId = requestAnimationFrame(tickSnippet);
      },
      onEnded: () => {
        if (runId !== snippetRunId) return;
        stopSnippetPlaybackAndRestore();
      },
    });

    if (runId === snippetRunId && isLoadingSnippet.value) {
      stopSnippetPlaybackAndRestore();
    }
  } catch {
    if (runId !== snippetRunId) return;
    stopSnippetPlaybackAndRestore();
    audioError.value = '回放失败，请重试';
  }
}

async function requestQuestionHint(state: SegmentState, q: ListeningQuestionView) {
  if (!state || !q || q.isChecked || q.hintLevel >= 4) return;
  const key = hintBusyKey(state, q);
  if (hintBusy.value[key]) return;
  const version = loadVersion;
  const ownerData = state.data;
  const targetItemId = q.itemId;
  const expectedLevel = q.hintLevel;
  const focusAtStart = activeItemId.value;
  const actionId = makeActionId(`lhint-${targetItemId}-${expectedLevel}`);
  hintBusy.value = { ...hintBusy.value, [key]: true };

  try {
    const res = await apiRequest<{
      itemId: string;
      currentLevel: number;
      firstAidType: string;
      cues?: CueItem[];
      hint: ListeningQuestionView['hint'];
    }>(
      `/api/attempts/${ownerData.attempt.attemptId}/segments/${ownerData.segment.segmentId}/questions/${targetItemId}/hint`,
      {
        method: 'POST',
        body: JSON.stringify({ expectedLevel, actionId }),
      },
    );

    if (version !== loadVersion || !segmentStates.value.some((item) => item.data === ownerData)) return;
    const stillAtRequestFocus = () =>
      version === loadVersion && activeItemId.value === focusAtStart && segmentStates.value.some((item) => item.data === ownerData);

    if (res.currentLevel >= 1 && !ownerData.segment.subtitlesEnabled) {
      applySubtitlesUnlocked(state, res.cues);
    }

    const targetQ = ownerData.questions.find((item) => item.itemId === res.itemId);
    if (targetQ) {
      targetQ.hintLevel = res.currentLevel;
      targetQ.firstAidType = res.firstAidType;
      targetQ.hint = res.hint;
      trackLearning('listening.hint_used', listeningRefs(targetQ), {
        level: res.currentLevel,
        segmentId: ownerData.segment.segmentId,
      });
    }

    if (stillAtRequestFocus() && targetQ && res.currentLevel === 2 && res.hint?.evidenceStartMs !== undefined) {
      if (segmentIsActivePlayback(state) && !hasEndedMain.value && currentTimeMs.value > res.hint.evidenceStartMs + 500) {
        showReplayFromStartRed.value = true;
      }
    }

    if (
      stillAtRequestFocus() &&
      targetQ &&
      res.currentLevel === 3 &&
      res.hint?.snippetPlan?.ready &&
      res.hint.snippetPlan.clips.length > 0
    ) {
      await focusQuestion(state, targetQ);
      if (version === loadVersion && segmentStates.value.some((item) => item.data === ownerData)) {
        await playSnippetClip(state, targetQ, res.hint.snippetPlan.clips[0], false);
      }
    }

    if (stillAtRequestFocus() && targetQ && res.currentLevel === 4) {
      await focusQuestion(state, targetQ);
      if (version !== loadVersion || !segmentStates.value.some((item) => item.data === ownerData)) return;
      stopSnippetPlaybackAndRestore();
      if (isPlayingMain.value) pauseMainPlayback();
      drawerOpen.value = true;
      await requestAiExplanation('explain');
    }
  } catch (err) {
    if (version === loadVersion) statusToast.value = err instanceof Error ? err.message : '提示请求失败';
  } finally {
    const next = { ...hintBusy.value };
    delete next[key];
    hintBusy.value = next;
  }
}

async function openQuestionAnalysis(state: SegmentState, q: ListeningQuestionView) {
  await focusQuestion(state, q);
  if (!segmentStates.value.includes(state)) return;
  drawerOpen.value = true;
}

async function openGroupSummary(state: SegmentState) {
  const first = state.data.questions[0];
  if (!first) return;
  await focusQuestion(state, first);
  if (!segmentStates.value.includes(state)) return;
  drawerOpen.value = true;
}

async function playEvidenceForQuestion(q: ListeningQuestionView) {
  const state = activeSegmentState.value;
  if (!state || !q) return;
  const start = q.hint?.evidenceStartMs ?? q.hint?.revealed?.evidenceTimeRangesMs?.[0]?.[0];
  if (start === undefined) return;
  const cue =
    state.data.segment.cues.find((item) => start >= item.rangeMs[0] && start < item.rangeMs[1]) ??
    ({ id: '', sentenceId: null, kind: 'utterance', rangeMs: [start, start + 1000], text: '' } as CueItem);
  drawerOpen.value = false;
  await seekCuePlayback(state, cue, Math.max(state.data.segment.rangeMs[0], start - 500));
}

function segmentRangeLabel(state: SegmentState) {
  const numbers = [...new Set(state.data.questions.map((q) => q.printedNo))].sort((a, b) => a - b);
  if (numbers.length === 0) return `共 ${state.data.questions.length} 题`;
  if (numbers.length === 1) return `第 ${numbers[0]} 题`;
  return `第 ${numbers[0]}–${numbers[numbers.length - 1]} 题`;
}

function segmentUnansweredCount(state: SegmentState) {
  return state.data.questions.filter((q) => !q.draftAnswer).length;
}

function correctAnswerFor(state: SegmentState, q: ListeningQuestionView) {
  if (!q.isChecked) return null;
  return (
    state.checkSummary?.results.find((result) => result.itemId === q.itemId)?.correctAnswer ??
    q.hint?.revealed?.answer ??
    null
  );
}

function applySegmentCheckResult(state: SegmentState, res: SegmentCheckSummary) {
  state.checkSummary = res;
  state.data.segment.segmentChecked = true;
  state.data.segment.frozenCheckResult = res;
  const resultById = new Map(res.results.map((result) => [result.itemId, result]));
  for (const question of state.data.questions) {
    question.isChecked = true;
    const result = resultById.get(question.itemId);
    if (result) question.isCorrect = result.isCorrect;
  }
}

function applyRefreshedSegment(state: SegmentState, refreshed: ListeningAttemptResponse) {
  // 保持 state/data 对象引用不变，避免打断本段回听或影响其他段。
  const data = state.data;
  data.segment = refreshed.segment;
  data.questions = refreshed.questions;
  data.attempt = refreshed.attempt;
  for (const q of data.questions) {
    if (unsureByItem.value[q.itemId]) q.confidence = 'unsure';
    else if (q.confidence === 'unsure') q.confidence = null;
  }
  state.checkSummary = refreshed.segment.frozenCheckResult ?? state.checkSummary;
}

async function checkSegment(state: SegmentState) {
  if (!state || state.checking) return;
  if (state.data.segment.segmentChecked || state.checkSummary) return;
  const missing = segmentUnansweredCount(state);
  if (missing > 0 && !state.confirmIncomplete) {
    state.confirmIncomplete = true;
    statusToast.value = `本篇还有 ${missing} 题未作答，再点一次「核对本篇」确认。`;
    return;
  }
  state.confirmIncomplete = false;
  state.checking = true;
  const version = loadVersion;
  const attemptId = state.data.attempt.attemptId;
  const segmentId = state.segmentId;
  try {
    // 防草稿竞态：先等本段草稿全部保存，再冻结本段。
    await waitForSegmentDrafts(state);
    if (version !== loadVersion || !segmentStates.value.includes(state)) return;
    const res = await apiRequest<SegmentCheckSummary>(
      `/api/attempts/${attemptId}/segments/${encodeURIComponent(segmentId)}/check`,
      {
        method: 'POST',
        body: JSON.stringify({ actionId: makeActionId(`seg-check-${segmentId}`) }),
      },
    );
    if (version !== loadVersion || !segmentStates.value.includes(state)) return;
    const wasCheckedByItem = new Map(state.data.questions.map((q) => [q.itemId, q.isChecked]));
    applySegmentCheckResult(state, res);
    for (const result of res.results ?? []) {
      if (wasCheckedByItem.get(result.itemId)) continue;
      const question = state.data.questions.find((q) => q.itemId === result.itemId);
      trackLearning(
        'listening.choice_submitted',
        listeningRefs(question),
        {
          result: result.isCorrect ? 'correct' : 'wrong',
          segmentId,
          attribution: result.attribution,
        },
      );
    }
    await sceneCtl.notifyUserInteraction();
    try {
      const refreshed = await apiRequest<ListeningAttemptResponse>(
        `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(segmentId)}`,
      );
      if (version !== loadVersion || !segmentStates.value.includes(state)) return;
      if (refreshed.attempt.attemptId === attemptId && refreshed.segment.segmentId === segmentId) {
        applyRefreshedSegment(state, refreshed);
      }
    } catch {
      // 刷新失败仍保留已冻结的本段核对结果。
    }
    if (version === loadVersion && segmentStates.value.includes(state)) {
      statusToast.value = `本篇已核对：对 ${res.correctCount}/${res.totalQuestions}`;
    }
  } catch (err) {
    if (version === loadVersion && segmentStates.value.includes(state)) {
      statusToast.value = err instanceof Error ? err.message : '核对失败';
    }
  } finally {
    state.checking = false;
  }
}

const { vocabPopover, saving, lookup, saveWord, closeVocab, reportCorrection } = usePracticeVocab(() => {
  const data = attemptData.value;
  if (!data) return null;
  const q = currentQuestion.value ?? data.questions[0] ?? null;
  return {
    ...data.attempt,
    ...(q ? { itemId: q.itemId, skillId: q.skillId } : {}),
    materialFingerprint: data.attempt.paperId + ':' + data.segment.segmentId,
  };
}, statusToast);

const sceneChatQuery = computed<Record<string, string>>(() => {
  const data = attemptData.value;
  const state = activeSegmentState.value;
  const q = currentQuestion.value;
  const query: Record<string, string> = {};
  if (data) {
    query.paperId = data.attempt.paperId;
    query.attemptId = data.attempt.attemptId;
  }
  if (state) query.segmentId = state.segmentId;
  const itemId = activeScene.value?.target.itemId ?? q?.itemId;
  if (itemId) query.itemId = itemId;
  return query;
});

function activeCueIdForState(state: SegmentState | null): string | undefined {
  if (!state) return undefined;
  const now = currentTimeMs.value;
  return state.data.segment.cues.find((cue) => now >= cue.rangeMs[0] && now < cue.rangeMs[1])?.id;
}

function getListeningContext(): Partial<AiClientContext> {
  const state = activeSegmentState.value;
  const data = attemptData.value;
  const q = currentQuestion.value;
  const context: Partial<AiClientContext> = {
    ...(data ? { paperId: data.attempt.paperId, attemptId: data.attempt.attemptId } : {}),
    ...(state ? { segmentId: state.segmentId } : {}),
    ...(q ? { itemId: q.itemId } : {}),
    visibleAnchors: {
      itemIds: segmentStates.value.flatMap((item) => item.data.questions.map((question) => question.itemId)).slice(0, 60),
      sentenceIds: segmentStates.value
        .flatMap((item) => item.data.segment.cues.map((cue) => cue.sentenceId ?? cue.id))
        .slice(0, 120),
    },
    audioState: {
      ...(state ? { segmentId: state.segmentId } : {}),
      currentTimeMs: Math.max(0, Math.round(currentTimeMs.value)),
      ...(activeCueIdForState(state) ? { activeCueId: activeCueIdForState(state) } : {}),
      playing: isPlayingMain.value || isPlayingSnippet.value,
      rate: playbackRate.value,
    },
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
  for (const state of segmentStates.value) {
    const q = state.data.questions.find((item) => item.itemId === itemId);
    if (!q) continue;
    const checked = state.checkSummary?.results.find((r) => r.itemId === itemId);
    return {
      itemId: q.itemId,
      printedNo: q.printedNo ?? null,
      stem: '',
      options: q.options.map((opt) => ({ key: opt.key, text: opt.text })),
      correctAnswer: checked?.correctAnswer ?? q.hint?.revealed?.answer ?? null,
    };
  }
  return null;
}

function releaseAiAudioControl(
  options: { restoreRate?: boolean; userTakeover?: boolean } = {},
): void {
  if (options.userTakeover !== false && !aiDrivingSceneFlag) {
    sceneCtl.userTakeover();
  }
  aiAudioControlActive.value = false;
  if (!aiAudioBackup) return;
  const backup = aiAudioBackup;
  aiAudioBackup = null;
  setLoop(null);
  if (options.restoreRate !== false && backup.rate !== playbackRate.value) {
    playbackRate.value = backup.rate;
  }
}

function takeBackAudioControl(): void {
  releaseAiAudioControl({ restoreRate: true });
  statusToast.value = '已取回播放器控制。';
}

const LISTEN_RATE_STORAGE_KEY = 'inkprep_listen_rate_v1';
const VALID_LISTEN_RATES = new Set([0.85, 1, 1.15]);

function loadSavedListenRate(): number {
  if (typeof window === 'undefined') return 1;
  try {
    const raw = Number(window.localStorage.getItem(LISTEN_RATE_STORAGE_KEY));
    return VALID_LISTEN_RATES.has(raw) ? raw : 1;
  } catch {
    return 1;
  }
}

function saveListenRate(rate: number): void {
  if (typeof window === 'undefined' || !VALID_LISTEN_RATES.has(rate)) return;
  try {
    window.localStorage.setItem(LISTEN_RATE_STORAGE_KEY, String(rate));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function handleUserRateChange(): void {
  saveListenRate(playbackRate.value);
  releaseAiAudioControl({ restoreRate: false });
}

async function enterListeningScene(scene: AiTeachingScene): Promise<{ renderMode: string; statusHint?: string }> {
  const ordered = [...scene.steps].sort((a, b) => a.stepNo - b.stepNo);
  aiDrivingSceneFlag = true;
  try {
    await nextTick();
    const anchors = ordered.flatMap((step) => {
      const list: Array<NonNullable<typeof step.focusAnchor>> = [];
      if (step.focusAnchor) list.push(step.focusAnchor);
      for (const overlay of step.overlays) {
        if (overlay.op === 'connect_arrow') list.push(overlay.from, overlay.to);
        else if (overlay.op !== 'audio_cue_mark') list.push(overlay.anchor);
      }
      return list;
    });
    const cueAnchor = anchors.find(
      (anchor) => anchor.kind === 'cue' || anchor.kind === 'sentence' || anchor.kind === 'text_span',
    );
    const cueId = cueAnchor?.kind === 'cue' ? cueAnchor.cueId : cueAnchor?.sentenceId;
    if (cueId) {
      const cueNode = Array.from(document.querySelectorAll<HTMLElement>('[data-cue-id]')).find(
        (node) => node.dataset.cueId === cueId,
      );
      if (!cueNode) {
        return {
          renderMode: 'text_fallback',
          statusHint: '原文字幕当前未展开，已用底部 AI 讲解卡片对照；可在字幕中查看原句。',
        };
      }
      return { renderMode: 'same_page' };
    }
    const itemId = scene.target.itemId;
    if (itemId) {
      const itemNode = Array.from(document.querySelectorAll<HTMLElement>('[data-item]')).find(
        (node) => node.dataset.item === itemId,
      );
      if (itemNode) {
        itemNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return { renderMode: 'same_page' };
      }
    }
    return {
      renderMode: 'text_fallback',
      statusHint: '未在当前听力页面定位到精确锚点，已用底部 AI 讲解卡片对照。',
    };
  } finally {
    aiDrivingSceneFlag = false;
  }
}

async function handleListeningClientAction(payload: AiClientActionPayload): Promise<AiClientActionOutcome> {
  return await listeningCapability.execute(payload);
}

function handleSceneDockedNotes(notes: string[]): void {
  sceneCtl.dockedNotes.value = notes;
}

async function tryConsumeQueuedListeningScene() {
  const data = attemptData.value;
  if (!data) return;
  const scene = consumeQueuedPaperScene({ paperId: data.attempt.paperId });
  if (!scene) return;
  await nextTick();
  const outcome = await listeningCapability.execute({
    runId: '',
    actionId: `queued_scene_${scene.sceneId}`,
    action: PAGE_ACTIONS.APPLY_SCENE,
    scene,
    targetRouteEpoch: aiStore.routeEpoch,
  });
  if (outcome.notice) statusToast.value = outcome.notice;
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

async function showDeferredScene() {
  const result = await sceneCtl.showDeferred();
  if (result?.notice) sceneStatusHint.value = result.notice;
}

async function exitScene() {
  releaseAiAudioControl({ restoreRate: true, userTakeover: false });
  await sceneCtl.exitScene({ restore: true });
}

async function requestAiExplanation(action: 'explain' | 'follow_up', userMessage?: string) {
  if (!attemptData.value || !currentQuestion.value) return;
  drawerOpen.value = true;
  await nextTick();
  const q = currentQuestion.value;
  const prompt =
    action === 'follow_up' && userMessage
      ? userMessage
      : `请讲解当前听力第 ${q.printedNo} 题：结合我的选项与已解锁提示说明错因和依据，不要修改作答或泄露未解锁答案。`;
  await aiPanelRef.value?.ask(prompt);
}

async function applyDevProfile(profileId: 'perception_weak' | 'revision_logic_weak' | 'clear') {
  const res = await apiRequest<{ label: string }>('/api/dev/seed-profile', {
    method: 'POST',
    body: JSON.stringify({ profileId }),
  });
  activeSeedProfile.value = profileId === 'clear' ? 'none' : profileId;
  statusToast.value = `已切换测试学习画像：${res.label}。点击「重新生成本题讲解」即可对比差异化讲解。`;
}

async function lookupSubtitleWord(rawWord: string, sentence: string, anchorElement: HTMLElement) {
  if (!attemptData.value) return;
  syncFromAudio();
  await lookup(rawWord, sentence, currentTimeMs.value, anchorElement);
}

async function lookupOptionWord(payload: {
  word: string;
  sentence: string;
  anchor: HTMLElement;
}) {
  if (!attemptData.value) return;
  syncFromAudio();
  await lookup(payload.word, payload.sentence, currentTimeMs.value, payload.anchor);
}
</script>

<template>
  <div class="paper-shell listen-page">
    <audio
      ref="mainAudioRef"
      class="hidden"
      :src="trackSrc || undefined"
      preload="auto"
      @loadedmetadata="handleLoadedMetadata"
      @timeupdate="handleTimeUpdate"
      @pause="handlePauseEvent"
      @ended="handleEndedEvent"
    />

    <VocabPopover v-if="vocabPopover" :entry="vocabPopover" :saving="saving" @save="saveWord" @close="closeVocab" />

    <div class="paper-bar listen-top">
      <div class="paper-bar-main listen-top-main">
        <span class="listen-brand">
          <Headphones class="h-3.5 w-3.5" aria-hidden="true" />
          听力
        </span>
        <select v-model="selectedSelection" class="field listen-select" aria-label="选择听力练习">
          <optgroup v-if="fixturesEnabled" label="练习示例">
            <option v-for="paper in fixturePaperCatalogsComputed" :key="paper.paperId" :value="paper.paperId">
              {{ paper.label }}
            </option>
          </optgroup>
          <optgroup v-for="paper in officialPaperCatalogs" :key="paper.paperId" :label="paper.label">
            <template v-for="section in paper.sections" :key="section.key">
              <option
                v-if="section.ready || sectionPreviewAllowed(section, paper)"
                :value="section.key"
              >
                {{ section.title }}
              </option>
              <option
                v-for="seg in section.segments.filter((s) => s.publishable || segmentPreviewAllowed(s, paper))"
                :key="paper.paperId + '|' + seg.segmentId"
                :value="paper.paperId + '|' + seg.segmentId"
              >
                {{ section.id }}节 · {{ segmentOptionText(seg) }}
              </option>
            </template>
          </optgroup>
        </select>
      </div>

      <div class="paper-bar-actions listen-top-actions">
        <button
          v-if="attemptData"
          type="button"
          class="listen-btn listen-lasso-btn"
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
          class="listen-btn listen-ai-ready"
          data-ai-scene-ready
          @click="showDeferredScene"
        >
          <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
          AI 讲解已暂缓 · 停笔后展示
        </button>
        <button
          v-if="attemptData"
          type="button"
          class="listen-btn"
          :aria-pressed="listeningFocused"
          data-practice-focus-toggle
          @click="toggleListeningFocus"
        >
          专注
        </button>
        <PracticeTimer v-if="attemptIdForPaper" :attempt-id="attemptIdForPaper" />
        <button
          v-if="attemptData"
          type="button"
          class="listen-btn"
          data-open-ai-tutor
          @click="drawerOpen = true"
        >
          <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
          AI 讲解
        </button>
        <button
          v-if="canPlayWholeSection"
          type="button"
          class="listen-btn listen-btn-play"
          data-action="play-section"
          title="连续播放本节"
          @click="playWholeSection"
        >
          <Pause
            v-if="playbackTarget?.kind === 'section' && isPlayingMain"
            :size="18"
            :stroke-width="1.75"
            aria-hidden="true"
          />
          <Play v-else :size="18" :stroke-width="1.75" aria-hidden="true" />
          {{ wholeSectionPlayLabel }}
        </button>
        <ThemeToggle compact surface="paper" />
      </div>
    </div>

    <div v-if="showDiagnostics" class="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
      <span class="text-stone-500">教学画像</span>
      <button
        type="button"
        class="listen-profile-chip rounded-lg border px-2 py-1"
        :class="{ 'is-active': activeSeedProfile === 'perception_weak' }"
        @click="applyDevProfile('perception_weak')"
      >
        画像A·辨音弱
      </button>
      <button
        type="button"
        class="listen-profile-chip rounded-lg border px-2 py-1"
        :class="{ 'is-active': activeSeedProfile === 'revision_logic_weak' }"
        @click="applyDevProfile('revision_logic_weak')"
      >
        画像B·改口逻辑弱
      </button>
      <button
        type="button"
        class="rounded-lg border border-stone-300 px-2 py-1 text-stone-600 hover:bg-stone-50"
        @click="applyDevProfile('clear')"
      >
        清空画像
      </button>
    </div>

    <div
      v-if="statusToast"
      class="mb-3 flex items-center justify-between gap-2 rounded-lg border border-stone-200 bg-paper px-3 py-2 text-xs text-stone-700"
      role="status"
    >
      <span>{{ statusToast }}</span>
      <button type="button" class="underline" @click="statusToast = ''">关闭</button>
    </div>

    <div v-if="audioError" class="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900">
      {{ audioError }}
    </div>

    <PaperPage
      v-if="attemptData && currentQuestion && attemptIdForPaper"
      ref="paperPageRef"
      :attempt-id="attemptIdForPaper"
      :anchor-id="paperAnchorId"
      :page-no="1"
      :lasso-active="lassoMode"
      @lasso-select="handleLassoSelect"
    >
      <template #ai-overlay>
        <AiSceneLayer
          :scene="activeScene"
          :step-no="sceneStepNo"
          @docked-notes="handleSceneDockedNotes"
        />
      </template>
      <div class="listen-sheet">
        <div class="listen-controls" data-no-ink>
          <label class="listen-rate-wrap">
            <span>倍速</span>
            <select
              v-model.number="playbackRate"
              class="listen-rate"
              aria-label="播放速度"
              @change="handleUserRateChange"
            >
              <option :value="0.85">0.85x</option>
              <option :value="1">1.0x</option>
              <option :value="1.15">1.15x</option>
            </select>
          </label>
          <span v-if="currentQuestion.seenRelatedEvidence" class="listen-related">已看过共享证据</span>
          <span v-if="snippetReplayCount > 0" class="listen-chip-note">
            本篇已回听 {{ snippetReplayCount }} 次
          </span>
          <button
            v-if="aiAudioControlActive"
            type="button"
            class="listen-btn listen-take-control"
            data-ai-take-control
            @click="takeBackAudioControl"
          >
            取回播放器控制
          </button>
        </div>

        <div v-if="isLoadingSnippet" class="listen-status listen-status--amber">
          <span>
            <Volume2 class="h-3.5 w-3.5 animate-pulse" aria-hidden="true" />
            正在加载回放…
          </span>
          <button type="button" @click="stopSnippetPlaybackAndRestore">取消并返回原进度</button>
        </div>

        <div v-if="isPlayingSnippet" class="listen-status listen-status--red">
          <span>
            <Volume2 class="h-3.5 w-3.5 animate-pulse" aria-hidden="true" />
            正在回放答案句
          </span>
          <button type="button" @click="stopSnippetPlaybackAndRestore">取消并返回原进度</button>
        </div>

        <div v-if="showReplayFromStartRed" class="listen-status listen-status--amber">
          <span>答案句已播过。</span>
          <button type="button" @click="restartPlaybackFromStart">从本篇重听</button>
        </div>

        <div class="listen-questions">
          <section
            v-for="(group, groupIndex) in displayedQuestionGroups"
            :key="group.segmentId"
            class="listen-group"
            :data-segment="group.segmentId"
          >
            <header class="listen-group-head">
              <div class="listen-group-title-wrap">
                <span class="listen-group-title">{{ groupTitle(group, groupIndex) }}</span>
                <p class="listen-group-intro" data-group-intro>
                  <PaperIconBtn
                    class="listen-intro-play"
                    :label="isSegmentPlaying(group) ? '暂停' : '播放本篇'"
                    data-action="play-segment"
                    @click="toggleSegmentPlayback(group)"
                  >
                    <Pause v-if="isSegmentPlaying(group)" aria-hidden="true" />
                    <Play v-else aria-hidden="true" />
                  </PaperIconBtn>
                  <span class="listen-intro-text">{{ segmentIntro(group) }}</span>
                </p>
              </div>
              <div class="listen-segment-controls" data-no-ink>
                <span v-if="segmentIsActivePlayback(group)" class="listen-segment-clock">
                  {{ segmentClockText(group) }}
                </span>
                <PaperIconBtn
                  label="字幕"
                  data-action="subtitles"
                  :active="group.data.segment.subtitlesEnabled && group.subtitleOpen"
                  :aria-pressed="group.data.segment.subtitlesEnabled && group.subtitleOpen"
                  :disabled="group.subtitlesBusy"
                  @click="toggleSegmentSubtitles(group)"
                >
                  <EyeOff
                    v-if="group.data.segment.subtitlesEnabled && group.subtitleOpen"
                    aria-hidden="true"
                  />
                  <Eye v-else aria-hidden="true" />
                </PaperIconBtn>
              </div>
            </header>

            <div
              v-if="segmentIsActivePlayback(group)"
              class="listen-segment-progress"
              aria-hidden="true"
            >
              <div
                class="listen-progress-bar"
                :class="{ 'is-snippet': isPlayingSnippet }"
                :style="{ width: segmentProgressPercent(group) }"
              />
            </div>

            <p v-if="subtitlePendingReview && group.data.segment.subtitlesEnabled && group.subtitleOpen" class="listen-auto-note" data-subtitle-review>
              字幕待人工校对
            </p>
            <ListeningTranscript
              v-if="group.data.segment.subtitlesEnabled && group.subtitleOpen"
              :cues="group.data.segment.cues"
              :segment-id="group.segmentId"
              :range-ms="group.data.segment.rangeMs"
              :current-time-ms="currentTimeMs"
              :active="playbackSegmentId === group.segmentId"
              :playing="isSegmentPlaying(group) || (isPlayingSnippet && snippetOwnerSegmentId === group.segmentId)"
              :evidence-cue-ids="groupEvidenceCueIds(group)"
              @seek="(payload) => seekCuePlayback(group, payload.cue, payload.startMs)"
              @lookup="(payload) => lookupSubtitleWord(payload.word, payload.sentence, payload.element)"
            />

            <div class="listen-group-grid">
              <div
                v-for="q in group.data.questions"
                :key="q.itemId"
                class="listen-qcell"
                :class="{ 'is-short-options': optionsLayout(q) === 'grid' }"
                :data-question="q.itemId"
                :data-options-layout="optionsLayout(q)"
              >
                <div class="listen-qbar" data-no-ink>
                  <PaperIconBtn
                    class="listen-unsure-btn"
                    :label="isUnsure(q) ? '取消存疑' : '标记存疑'"
                    tone="amber"
                    :active="isUnsure(q)"
                    :aria-pressed="isUnsure(q)"
                    :data-toggle-unsure="q.itemId"
                    :data-unsure-item="q.itemId"
                    :data-unsure="isUnsure(q) ? 'true' : 'false'"
                    data-paper-interactive
                    @click="toggleUnsure(group, q)"
                  >
                    <Flag :fill="isUnsure(q) ? 'currentColor' : 'none'" aria-hidden="true" />
                  </PaperIconBtn>
                  <PaperIconBtn
                    v-if="!q.isChecked && q.hintLevel < 4"
                    :label="`提示：${hintActionLabel(q)}（${q.hintLevel}/4）`"
                    :active="q.hintLevel > 0"
                    tone="amber"
                    :disabled="isQuestionHintBusy(group, q)"
                    data-action="hint"
                    :data-question-item="q.itemId"
                    :data-hint-level="q.hintLevel"
                    @click="requestQuestionHint(group, q)"
                  >
                    <Lightbulb class="text-amber-600" aria-hidden="true" />
                  </PaperIconBtn>
                  <PaperIconBtn
                    v-else
                    label="解析"
                    data-action="parse"
                    :data-question-item="q.itemId"
                    @click="openQuestionAnalysis(group, q)"
                  >
                    <BookOpenText aria-hidden="true" />
                  </PaperIconBtn>
                </div>
                <PaperChoices
                  :id="q.itemId"
                  :no="q.printedNo"
                  :options="q.options"
                  :value="q.draftAnswer"
                  :correct="correctAnswerFor(group, q)"
                  :disabled="group.checking"
                  :active="q.itemId === currentQuestion.itemId"
                  lookup-enabled
                  @choose="(key) => chooseOption(group, q, key)"
                  @focus-question="focusItem(q.itemId)"
                  @lookup-word="lookupOptionWord"
                />
                <div
                  v-if="q.hintLevel >= 3 && (q.hint?.snippetPlan?.clips?.length ?? 0) > 0"
                  class="listen-replay"
                >
                  <button
                    v-for="clip in q.hint?.snippetPlan?.clips ?? []"
                    :key="clip.clipId"
                    type="button"
                    class="listen-btn listen-btn-snippet"
                    @click="replaySnippetClip(group, q, clip)"
                  >
                    <Volume2 class="h-3 w-3" aria-hidden="true" />
                    {{ clip.replayButtonLabel }}（{{ formatClipRange(group, clip) }}）
                  </button>
                </div>
                <span v-if="q.seenRelatedEvidence" class="listen-related">已看过共享证据</span>
              </div>
            </div>

            <footer class="listen-group-foot" data-no-ink>
              <div class="listen-group-foot-note">
                <span v-if="group.confirmIncomplete" class="listen-group-warn">
                  本篇还有 {{ segmentUnansweredCount(group) }} 题未作答，再点一次核对
                </span>
              </div>
              <div class="listen-group-foot-actions">
                <button
                  v-if="group.checkSummary"
                  type="button"
                  class="listen-group-result"
                  @click="openGroupSummary(group)"
                >
                  对 {{ group.checkSummary.correctCount }}/{{ group.checkSummary.totalQuestions }} · 盲听首答
                  {{ group.checkSummary.blindCorrectCount }}
                </button>
                <button
                  type="button"
                  class="listen-btn listen-group-check"
                  data-action="check-segment"
                  :disabled="group.checking || group.data.segment.segmentChecked || Boolean(group.checkSummary)"
                  @click="checkSegment(group)"
                >
                  <CheckCircle2 :size="18" :stroke-width="1.75" aria-hidden="true" />
                  {{ group.checking ? '核对中…' : '核对本篇' }}
                </button>
              </div>
            </footer>
          </section>
        </div>
      </div>
    </PaperPage>

    <section v-else-if="isPreview" class="panel listen-preview">
      <div class="listen-preview-head">
        <span class="listen-preview-badge">{{ PREVIEW_LABEL }}</span>
        <span class="listen-preview-title">{{ previewSelectionLabel }}</span>
      </div>
      <div class="listen-controls">
          <button
            type="button"
            class="listen-btn listen-btn-play"
            @click="togglePreviewPlay"
          >
            <Pause v-if="previewPlaying" :size="18" :stroke-width="1.75" aria-hidden="true" />
            <Play v-else :size="18" :stroke-width="1.75" aria-hidden="true" />
            <span>{{ previewPlaying ? '暂停试听' : '播放试听' }}</span>
          </button>
        <button type="button" class="listen-btn" @click="restartPreviewFromZero">从头试听</button>
        <span class="listen-clock">{{ formatClockMs(previewCurrentMs) }} / {{ formatClockMs(previewDurationMs) }}</span>
        <div class="listen-progress" aria-hidden="true">
          <div
            class="listen-progress-bar"
            :style="{
              width: `${previewDurationMs > 0 ? Math.min(100, (previewCurrentMs / previewDurationMs) * 100) : 0}%`,
            }"
          />
        </div>
      </div>
    </section>

    <section v-else class="panel">
      <p class="text-sm text-stone-600">请选择上方听力内容开始练习。</p>
    </section>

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
      <div class="space-y-3 text-sm">
        <template v-if="currentQuestion">
          <div v-if="activeCheckSummary" class="rounded-xl border border-stone-200 bg-paper p-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-sm font-bold text-stone-900">本篇答题复盘</h3>
              <span class="text-xs font-semibold text-emerald-800">
                最终对 {{ activeCheckSummary.correctCount }}/{{ activeCheckSummary.totalQuestions }} · 盲听首答对
                {{ activeCheckSummary.blindCorrectCount }}
              </span>
            </div>
            <div class="mt-3 space-y-1.5 text-xs">
              <div
                v-for="r in activeCheckSummary.results"
                :key="r.itemId"
                class="flex flex-wrap items-center justify-between gap-1 rounded-lg bg-paper px-3 py-2"
              >
                <span>
                  第 {{ r.printedNo }} 题：独立首答
                  <strong>{{ r.independentFirstAnswer ?? r.blindAnswer ?? '空' }}</strong>
                  → 终选 <strong>{{ r.finalAnswer ?? '空' }}</strong>（正解 {{ r.correctAnswer }}）
                </span>
                <span class="rounded bg-stone-200 px-1.5 py-0.5 text-[10px] text-stone-700">
                  辅助效果：{{ aidLabels[r.aidEffect ?? r.attribution] ?? '待复核' }}
                </span>
              </div>
            </div>
            <div class="mt-3 flex flex-wrap items-center justify-end gap-2">
              <RouterLink
                :to="{
                  path: '/ai',
                  query: {
                    ...sceneChatQuery,
                    prompt: '请基于我刚才本篇听力的错题和重听记录，用真实原音生成一个「听觉显微镜」精听微练工作区，重点攻克听不清的连读弱读与转折设题句。',
                    autoSend: '1',
                  },
                }"
                class="btn-ai-outline"
                data-listening-microscope
              >
                <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
                生成本篇精听微练
              </RouterLink>
            </div>
          </div>

          <div v-if="currentQuestion.hint?.revealed" class="space-y-2 rounded-xl border border-stone-200 bg-paper p-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-sm font-bold text-stone-900">
                第 {{ currentQuestion.printedNo }} 题原声问句与答案
              </span>
              <span class="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-bold text-emerald-900">
                正确项：{{ currentQuestion.hint.revealed.answer }}
              </span>
            </div>
            <p class="paper-serif rounded-lg bg-amber-50/70 p-2.5 text-sm text-amber-950">
              Q: {{ currentQuestion.hint.revealed.spokenQuestion }}
            </p>
            <div class="flex flex-wrap items-center gap-2">
              <button
                v-if="
                  currentQuestion.hint.evidenceStartMs !== undefined ||
                  currentQuestion.hint.revealed.evidenceTimeRangesMs.length > 0
                "
                type="button"
                class="listen-btn"
                @click="playEvidenceForQuestion(currentQuestion)"
              >
                <Volume2 class="h-3 w-3" aria-hidden="true" />
                听依据句
              </button>
            </div>
            <p
              v-if="currentQuestion.hint.revealed.reviewedExplanationZh"
              class="rounded-lg bg-paper px-2.5 py-2 text-xs leading-6 text-stone-700"
            >
              {{ currentQuestion.hint.revealed.reviewedExplanationZh }}
            </p>
            <div class="space-y-1.5 text-xs">
              <div
                v-for="opt in currentQuestion.hint.revealed.optionsAnalysis"
                :key="opt.key"
                class="rounded-lg border border-stone-200 bg-paper p-2"
              >
                <div class="font-semibold text-stone-900">{{ opt.key }}. {{ opt.text }}</div>
                <p class="mt-0.5 text-stone-600">{{ opt.analysisZh }}</p>
              </div>
            </div>
          </div>

          <div
            v-if="!activeCheckSummary && !currentQuestion.hint?.revealed"
            class="rounded-lg border border-amber-200 bg-amber-50/60 p-3 text-xs leading-6 text-stone-700"
          >
            提示按需开启：字幕 → 标红答案句 → 回听 → 答案。核对后可在此查看本篇复盘。
          </div>

          <AiTutorPanel
            ref="aiPanelRef"
            title="听力讲解与错因分析"
            action-label="生成本题讲解"
            placeholder="针对本题追问"
            persist-key="inkprep.ai.listening.panel"
            :quick-actions="[
              { label: '0.85x 慢速循环关键句', prompt: '请把当前这一题对应的关键原音句调至 0.85 倍速并循环播放 2 遍（调用 audio_set_rate 和 audio_play_cue_loop）。' },
              { label: '标注连读与转折陷阱', prompt: '请分析本段听力里最容易听错的连读、弱读、吞音和转折设题信号词（未核对前请不要泄露答案）。' },
              { label: '生成精听听写工作区', prompt: '请用本篇真实原音为我生成一个精听填空工作区，专门练我容易漏听的核心实词。' },
            ]"
            :get-context="getListeningContext"
            :on-client-action="handleListeningClientAction"
            :chat-query="sceneChatQuery"
          >
            <template #correction>
              <div class="mt-2 flex flex-wrap gap-2">
                <button class="btn-muted" @click="reportCorrection('speech_perception_missed_verb')">没听清</button>
                <button class="btn-muted" @click="reportCorrection('initial_plan_confusion')">没听出改口</button>
                <button class="btn-muted" @click="reportCorrection('misclick')">只是手滑（纠错）</button>
              </div>
            </template>
            <div class="flex flex-wrap gap-2">
              <button
                class="btn-muted"
                @click="requestAiExplanation('follow_up', '为什么我选的项错了？')"
              >
                分析我的选项
              </button>
              <button
                class="btn-muted"
                @click="requestAiExplanation('follow_up', '换简单词说一下')"
              >
                换简单词说
              </button>
            </div>
          </AiTutorPanel>
        </template>
        <p v-else class="text-xs text-stone-500">先选择听力篇目并开始作答。</p>
      </div>
    </PracticeDrawer>
    <LassoDemoOverlay v-if="lassoOnboarding.show.value" label="用笔圈选字幕句或选项，交给 AI 讲解" />
  </div>
</template>

<style scoped>
.listen-page.paper-shell {
  padding: 0.25rem clamp(0.45rem, 1.4vw, 0.85rem) 0.75rem;
}

.listen-page button,
.listen-page select,
.listen-page .field {
  min-height: 28px;
  min-width: 0;
}

.listen-page .listen-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  margin: 0 0 0.4rem;
  padding-block: 0.15rem 0.45rem;
  gap: 0.4rem 0.6rem;
}

.listen-top-main {
  flex: 1 1 12rem;
  flex-wrap: nowrap;
}

.listen-top-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 0.35rem;
  margin-left: auto;
}

.listen-auto-note {
  margin: 0 0 0.2rem;
  padding: 0.1rem 0.36rem;
  border: 1px solid var(--warn-bd);
  border-radius: 3px;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.64rem;
  line-height: 1.35;
}

.listen-profile-chip {
  border-color: var(--paper-rule);
  color: var(--paper-ink-soft);
}

.listen-profile-chip.is-active {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
  box-shadow: inset 0 0 0 1px var(--select-bd);
}

.listen-progress-bar {
  height: 100%;
  background: var(--paper-ink-soft);
}

.listen-progress-bar.is-snippet {
  background: var(--ai);
}

.listen-brand {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 0.95rem;
  font-weight: 700;
  line-height: 1.2;
  white-space: nowrap;
}

.listen-select {
  flex: 1 1 10rem;
  min-width: 8rem;
  max-width: min(100%, 28rem);
}

.listen-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  padding: 0 0.55rem;
  border: 1px solid var(--paper-rule);
  border-radius: var(--ctl-radius, 8px);
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.78rem;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}

.listen-btn:hover:not(:disabled) {
  background: var(--select-bg);
}

.listen-btn:disabled {
  opacity: 0.5;
}

.listen-btn-play {
  border-color: var(--brand);
  background: var(--brand);
  color: var(--brand-fg);
}

.listen-btn-play:hover:not(:disabled) {
  background: var(--brand-hover);
  border-color: var(--brand-hover);
}

.listen-btn-hint {
  max-width: 42%;
  overflow: hidden;
  border-color: var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn);
  text-overflow: ellipsis;
}

.listen-btn-snippet {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.listen-lasso-btn {
  border-color: var(--ai-bd);
  color: var(--ai);
}

.listen-lasso-btn.is-active {
  border-color: var(--ai);
  background: var(--ai-soft);
  box-shadow: inset 0 0 0 1px var(--ai);
}

.listen-ai-ready {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.listen-chip-note {
  font-size: 0.63rem;
  color: var(--paper-muted);
}

.listen-sheet {
  min-width: 0;
}

.listen-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.35rem;
  min-width: 0;
}

.listen-clock {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.66rem;
  color: var(--paper-muted);
  white-space: nowrap;
}

.listen-progress {
  flex: 1 1 3.5rem;
  min-width: 2.5rem;
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--paper-rule-soft);
}

.listen-progress > div {
  height: 100%;
  transition: width 0.075s linear;
}

.listen-rate-wrap {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  height: 30px;
  padding-left: 0.45rem;
  border: 1px solid var(--paper-rule);
  border-radius: 6px;
  background: var(--paper-surface);
  color: var(--paper-muted);
  font-size: 0.72rem;
  box-sizing: border-box;
}

.listen-page .listen-rate {
  height: 100%;
  min-height: 0;
  padding: 0 0.35rem 0 0.1rem;
  border: 0;
  border-radius: 0 6px 6px 0;
  background: transparent;
  color: var(--paper-ink);
  font-size: 0.74rem;
  font-weight: 600;
}

.listen-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
  margin-top: 0.25rem;
  padding: 0.18rem 0.38rem;
  border: 1px solid;
  border-radius: 4px;
  font-size: 0.67rem;
  line-height: 1.35;
}

.listen-status > span {
  display: inline-flex;
  align-items: center;
  gap: 0.22rem;
  min-width: 0;
}

.listen-status > button {
  min-height: 22px;
  padding: 0.02rem 0.25rem;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 0.66rem;
  text-decoration: underline;
}

.listen-status--amber {
  border-color: var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn);
}

.listen-status--red {
  border-color: var(--wrong-bd);
  background: var(--wrong-bg);
  color: var(--wrong);
}

.listen-related {
  margin-left: auto;
  padding: 0 0.24rem;
  border-radius: 2px;
  background: var(--kw-bg);
  color: var(--evidence-ink);
  font-size: 0.62rem;
}

.listen-qcell .listen-related {
  align-self: flex-start;
  margin-left: 0;
  margin-top: 0.12rem;
}

.listen-replay {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.22rem 0.3rem;
  margin-top: 0.25rem;
  padding: 0.18rem 0.32rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 4px;
}

.listen-preview {
  padding: 0.55rem 0.65rem;
}

.listen-preview-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.listen-preview-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.08rem 0.34rem;
  border: 1px solid var(--warn-bd);
  border-radius: 3px;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.68rem;
  font-weight: 600;
  white-space: nowrap;
}

.listen-preview-title {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--paper-ink);
}

.listen-preview .listen-controls {
  margin-top: 0.4rem;
}

.listen-questions {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  margin-top: 0.28rem;
  padding-top: 0.25rem;
  border-top: 1px solid var(--paper-rule-soft);
}

.listen-group {
  min-width: 0;
}

.listen-group + .listen-group {
  padding-top: 0.25rem;
  border-top: 1px dashed var(--paper-rule-soft);
}

.listen-group-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.2rem 0.4rem;
  margin-bottom: 0.05rem;
}

.listen-group-title-wrap {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.06rem;
  min-width: 0;
  flex: 1 1 12rem;
}

.listen-group-title {
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 0.68rem;
  font-weight: 700;
  color: var(--paper-muted);
}

.listen-group-intro {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin: 0;
  min-width: 0;
  width: 100%;
}

.listen-intro-text {
  min-width: 0;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 0.74rem;
  line-height: 1.4;
  color: var(--paper-ink-soft);
}

.listen-page .listen-group-intro .listen-intro-play {
  width: 30px;
  height: 30px;
  border: 1px solid var(--brand);
  border-radius: 999px;
  background: var(--brand);
  color: var(--brand-fg);
}

.listen-page .listen-group-intro .listen-intro-play:hover:not(:disabled) {
  background: var(--brand-hover);
  border-color: var(--brand-hover);
  color: var(--brand-fg);
}

.listen-page .listen-group-intro .listen-intro-play:disabled {
  opacity: 0.32;
  pointer-events: none;
}

.listen-segment-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.22rem 0.3rem;
  margin-left: auto;
}

.listen-segment-clock {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.64rem;
  color: var(--paper-muted);
  white-space: nowrap;
}

.listen-segment-progress {
  height: 4px;
  margin: 0.1rem 0 0;
  overflow: hidden;
  border-radius: 999px;
  background: var(--paper-rule-soft);
}

.listen-segment-progress > div {
  height: 100%;
  transition: width 0.075s linear;
}

.listen-page .listen-group-check {
  height: 34px;
  min-height: 34px;
  padding: 0 0.75rem;
  border-color: var(--brand);
  border-radius: var(--ctl-radius, 8px);
  background: var(--brand);
  color: var(--brand-fg);
  font-size: 0.76rem;
  font-weight: 600;
}

.listen-page .listen-group-check:hover:not(:disabled) {
  border-color: var(--brand-hover);
  background: var(--brand-hover);
  color: var(--brand-fg);
}

.listen-page .listen-group-check:disabled {
  border-color: var(--paper-rule);
  background: var(--paper-subtle);
  color: var(--paper-muted);
  opacity: 0.8;
}

.listen-page .listen-btn-snippet,
.listen-preview .listen-btn {
  min-height: 36px;
}

.listen-group-result {
  min-height: 26px;
  padding: 0.06rem 0.42rem;
  border: 1px solid var(--correct-bd);
  border-radius: 999px;
  background: var(--correct-bg);
  color: var(--correct);
  font-size: 0.64rem;
  line-height: 1.25;
  white-space: nowrap;
}

.listen-group-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem 0.4rem;
  margin-top: 0.26rem;
  padding-top: 0.18rem;
  border-top: 1px dashed var(--paper-rule-soft);
}

.listen-group-foot-note {
  min-width: 0;
  flex: 1 1 auto;
}

.listen-group-foot-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 0.3rem;
  margin-left: auto;
}

.listen-qcell {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

/* 辅助图标横排在题目右侧，不再为每题单独空出一行。 */
.listen-qbar {
  position: absolute;
  top: 0;
  right: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-height: 0;
}

.listen-group-warn {
  font-size: 0.65rem;
  color: var(--warn);
}

.listen-group-grid {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

/* 听力卷面使用紧凑纸面阅读行距，避免全局按钮 44px 最小高度撑高整节。 */
.listen-page :deep(.paper-page) {
  gap: 0;
}

.listen-page :deep(.paper-page__toolbar) {
  padding-block: 0.15rem;
}

.listen-page :deep(.paper-page__sheet) {
  border-color: var(--paper-rule);
  border-radius: 0.35rem;
  box-shadow: none;
}

.listen-page :deep(.paper-page__content) {
  padding: 0.32rem 0.5rem 0.4rem;
}

.listen-page :deep(.paper-choice) {
  gap: 0.28rem;
  padding: 0.17rem 0;
  align-items: flex-start;
}

.listen-page :deep(.paper-choice-no) {
  min-width: 24px;
  min-height: 24px;
  padding: 0 0.14rem;
  border-radius: 6px;
  font-size: 0.78rem;
  line-height: 1;
}

.listen-page :deep(.paper-choice-content) {
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: stretch;
  gap: 0.02rem;
}

.listen-page :deep(.listen-qcell .paper-choice-content) {
  padding-right: 76px;
}

.listen-page :deep(.paper-choice-options) {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 0 0 auto;
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: stretch;
  column-gap: 0.9rem;
  row-gap: 0;
  width: 100%;
}

@media (min-width: 640px) {
  .listen-page :deep(.listen-qcell.is-short-options .paper-choice-options) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.listen-page :deep(.paper-option) {
  min-width: 0;
  min-height: 0;
  width: 100%;
  padding: 0.1rem 0.22rem;
  border-radius: 6px;
  font-size: clamp(0.82rem, 1.8vh, 1rem);
  line-height: 1.32;
  gap: 0.3rem;
}

.listen-page :deep(.paper-option[aria-pressed='true']) {
  background: var(--select-bg);
}

.listen-page :deep(.paper-option-key) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.5em;
  height: 1.5em;
  min-width: 1.5em;
  border-radius: 999px;
  font-size: 0.78em;
  line-height: 1;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
}

.listen-page :deep(.paper-option[aria-pressed='true'] .paper-option-key) {
  border: 1px solid var(--select-bd);
  color: var(--select-fg);
  font-weight: 700;
}

.listen-page :deep(.paper-option-text) {
  line-height: 1.32;
}
</style>
