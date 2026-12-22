<script setup lang="ts">
import {
  computed,
  markRaw,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowLeft, Pause, Play, Repeat1, RotateCcw, Settings } from 'lucide-vue-next';
import type { MobileTrack } from '@shared/mobileReview';
import { formatClockMs } from '@shared/audioClock';
import { apiRequest } from '../../api/client';
import type { VocabEntry, VocabSense } from '../../api/practiceTypes';
import ListeningTranscript from '../../components/ListeningTranscript.vue';
import VocabPopover from '../../components/VocabPopover.vue';
import { useListeningPlayer } from '../../composables/useListeningPlayer';
import { useDeviceLayout } from '../../composables/useDeviceLayout';
import { trackLearning } from '../../composables/useLearningTracker';
import { LEARNING_EVENT_TYPE } from '@shared/learning/events';
import ThemeToggle from '../../components/ThemeToggle.vue';

const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false });
const { isCompact } = useDeviceLayout();

const RATES = [0.85, 1, 1.15] as const;

interface LookupPayload {
  lemma: string;
  phonetic?: string;
  pos?: string;
  senseKey: string;
  meaningZh: string;
  primaryMeaningZh?: string;
  extraSenses?: VocabSense[];
  foundInLocalDict?: boolean;
  surfaceForm: string;
}

interface VocabCardEntry extends VocabEntry {
  lemma: string;
  primaryMeaningZh?: string;
  extraSenses?: VocabSense[];
  foundInLocalDict?: boolean;
}

const route = useRoute();
const router = useRouter();

function goBack() {
  const historyState = window.history.state as { back?: string | null } | null;
  if (historyState?.back) {
    router.back();
    return;
  }
  void router.push('/mistakes');
}

const tracks = ref<MobileTrack[]>([]);
const loading = ref(true);
const loadError = ref('');
const selectedSegmentId = ref('');
const loopCueId = ref<string | null>(null);
const toast = ref('');
const audioRef = ref<HTMLAudioElement | null>(null);
const vocabEntry = ref<VocabCardEntry | null>(null);
const savingWord = ref(false);

let firstActivation = true;
let lookupToken = 0;
let progressTimer: ReturnType<typeof setInterval> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let lastSavedPositionMs: number | null = null;

const activeTrack = computed<MobileTrack | null>(() => {
  if (!tracks.value.length) return null;
  return (
    tracks.value.find((track) => track.segmentId === selectedSegmentId.value) ?? tracks.value[0] ?? null
  );
});

const activeAudioSrc = computed(() => (activeTrack.value ? trackSrc(activeTrack.value) : ''));

const activeRangeMs = computed<[number, number]>(() => {
  const track = activeTrack.value;
  return track ? [track.startMs, track.endMs] : [0, 0];
});

const transcriptCues = computed(() =>
  (activeTrack.value?.cues ?? []).map((cue) => ({
    id: cue.id,
    sentenceId: cue.sentenceId ?? null,
    kind: cue.kind,
    speaker: cue.speaker,
    rangeMs: [cue.startMs, cue.endMs] as [number, number],
    text: cue.text,
  })),
);

const playableCues = computed(() =>
  (activeTrack.value?.cues ?? []).filter(
    (cue) => cue.kind !== 'silence' && cue.kind !== 'direction' && cue.text.trim().length > 0,
  ),
);

const loopCue = computed(() =>
  loopCueId.value
    ? (activeTrack.value?.cues ?? []).find((cue) => cue.id === loopCueId.value) ?? null
    : null,
);

const trackDurationMs = computed(() => {
  const track = activeTrack.value;
  if (!track) return 0;
  return Math.max(1, track.endMs - track.startMs);
});

const {
  currentTimeMs,
  isPlaying,
  hasEnded,
  audioError,
  playbackRate,
  playWindow,
  seekToMs,
  restorePosition,
  pause: pausePlayer,
  setLoop,
  clearError,
  handleLoadedMetadata,
  handleTimeUpdate,
  handlePauseEvent,
  handleEndedEvent,
} = useListeningPlayer({
  audioRef,
  getTrackSrc: () => activeAudioSrc.value,
  onPause: (ms) => {
    const track = activeTrack.value;
    if (track) void saveProgress(ms, { force: true });
  },
  onEnded: (window) => {
    const track = activeTrack.value;
    if (track) void saveProgress(window?.endMs ?? track.endMs, { force: true });
  },
});

const INTENSIVE_RATE_STORAGE_KEY = 'inkprep_intensive_rate_v1';

function loadSavedIntensiveRate(): number {
  if (typeof window === 'undefined') return 1;
  try {
    const raw = Number(window.localStorage.getItem(INTENSIVE_RATE_STORAGE_KEY));
    return RATES.includes(raw as (typeof RATES)[number]) ? raw : 1;
  } catch {
    return 1;
  }
}

const initialIntensiveRate = loadSavedIntensiveRate();
if (initialIntensiveRate !== playbackRate.value) {
  playbackRate.value = initialIntensiveRate;
}

const displayMs = computed(() => {
  const track = activeTrack.value;
  if (!track) return 0;
  return Math.max(0, Math.min(trackDurationMs.value, currentTimeMs.value - track.startMs));
});

const progressPercent = computed(() => {
  if (!activeTrack.value) return 0;
  return Math.min(100, Math.max(0, (displayMs.value / trackDurationMs.value) * 100));
});

const rateLabel = computed(() =>
  playbackRate.value === 1 ? '1.0x' : `${playbackRate.value}x`,
);

watch(isPlaying, (playing) => {
  if (progressTimer !== null) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
  if (playing) {
    progressTimer = setInterval(() => {
      if (isPlaying.value) void saveProgress(currentTimeMs.value);
    }, 5000);
  }
});

function showToast(message: string) {
  toast.value = message;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = '';
  }, 2600);
}

function trackWindow(track: MobileTrack) {
  return { startMs: track.startMs, endMs: track.endMs };
}

function querySegmentId() {
  const raw = route.query.segment ?? route.query.segmentId;
  return typeof raw === 'string' ? raw.trim() : '';
}


function trackSrc(track: MobileTrack) {
  return track.url || `/api/official/audio/${encodeURIComponent(track.paperId)}`;
}

function resumePosition(track: MobileTrack) {
  const pos = Number.isFinite(track.positionMs) ? Math.round(track.positionMs) : 0;
  if (pos >= track.startMs && pos < track.endMs) return Math.max(track.startMs, pos);
  return track.startMs;
}

function clampRange(ms: number, track: MobileTrack) {
  return Math.max(track.startMs, Math.min(track.endMs, Math.round(ms)));
}

async function load(silent = false) {
  if (!silent) {
    loading.value = true;
    loadError.value = '';
  }
  try {
    const res = await apiRequest<{ tracks: MobileTrack[] }>('/api/mobile/tracks');
    tracks.value = Array.isArray(res.tracks) ? res.tracks : [];
    loadError.value = '';
    const wanted = querySegmentId() || selectedSegmentId.value;
    const chosen =
      tracks.value.find((track) => track.segmentId === wanted) ?? tracks.value[0] ?? null;
    if (chosen) {
      if (chosen.segmentId !== selectedSegmentId.value) {
        selectedSegmentId.value = chosen.segmentId;
      } else if (!audioRef.value?.getAttribute('src')) {
        loadTrack(chosen);
      }
    } else {
      selectedSegmentId.value = '';
      loadTrack(null);
    }
  } catch (error) {
    if (!silent) {
      loadError.value = error instanceof Error && error.message ? error.message : '精听列表加载失败';
    }
  } finally {
    loading.value = false;
  }
}

function saveProgress(ms: number, options?: { force?: boolean; keepalive?: boolean }) {
  const track = activeTrack.value;
  if (!track) return;
  const positionMs = clampRange(ms, track);
  const entry = tracks.value.find((item) => item.segmentId === track.segmentId);
  if (entry) entry.positionMs = positionMs;
  if (!options?.force && lastSavedPositionMs === positionMs) return;
  lastSavedPositionMs = positionMs;
  void apiRequest<{ ok: boolean }>(
    `/api/mobile/tracks/${encodeURIComponent(track.segmentId)}/progress`,
    {
      method: 'POST',
      body: JSON.stringify({ positionMs }),
      keepalive: Boolean(options?.keepalive),
    },
  ).catch(() => {
    // Cross-device progress sync is best-effort; keep local playback state.
  });
}

function loadTrack(track: MobileTrack | null) {
  clearError();
  loopCueId.value = null;
  setLoop(null);
  lastSavedPositionMs = null;
  closeVocab();
  pausePlayer({ notify: false });
  if (!track) {
    currentTimeMs.value = 0;
    return;
  }
  restorePosition(resumePosition(track));
}

function trackRefs(track: MobileTrack, cueId?: string) {
  return {
    paperId: track.paperId,
    segmentId: track.segmentId,
    itemId: track.itemId,
    materialId: track.segmentId,
    materialFingerprint: `${track.paperId}:${track.segmentId}`,
    cueId,
  };
}

async function startPlaying() {
  const track = activeTrack.value;
  if (!track) return;
  const window = trackWindow(track);
  const loop = loopCue.value;
  const ms = currentTimeMs.value;
  trackLearning(
    LEARNING_EVENT_TYPE.listening.windowPlayed,
    trackRefs(track, loop?.id),
    {
      startMs: track.startMs,
      endMs: track.endMs,
      source: loop ? 'cue_loop' : 'natural_play',
      playbackRate: playbackRate.value,
    },
  );
  if (loop && (ms < loop.startMs || ms >= loop.endMs)) {
    await seekToMs(loop.startMs, { play: true, window });
    return;
  }
  if (hasEnded.value || ms < track.startMs || ms >= track.endMs) {
    await playWindow(window, { restart: true });
    return;
  }
  await playWindow(window);
}

function togglePlay() {
  if (isPlaying.value) {
    pausePlayer();
    return;
  }
  void startPlaying();
}

function cycleRate() {
  const index = RATES.indexOf(playbackRate.value as (typeof RATES)[number]);
  const next = RATES[(index + 1) % RATES.length];
  playbackRate.value = next;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(INTENSIVE_RATE_STORAGE_KEY, String(next));
    } catch {
      // Ignore storage errors.
    }
  }
}

function toggleLoop() {
  const track = activeTrack.value;
  if (!track) return;
  if (loopCueId.value) {
    loopCueId.value = null;
    setLoop(null);
    return;
  }
  const t = currentTimeMs.value;
  const cue =
    playableCues.value.find((item) => t >= item.startMs && t < item.endMs) ??
    playableCues.value.find((item) => item.endMs > t) ??
    playableCues.value[0] ??
    null;
  if (!cue) return;
  loopCueId.value = cue.id;
  setLoop({ startMs: cue.startMs, endMs: cue.endMs });
  trackLearning(
    LEARNING_EVENT_TYPE.listening.cueReplayed,
    trackRefs(track, cue.id),
    {
      cueId: cue.id,
      count: 1,
      source: 'cue_loop',
      minRate: playbackRate.value,
      usedMinusHalf: false,
    },
  );
  if (t < cue.startMs || t >= cue.endMs) {
    void seekToMs(cue.startMs, { play: isPlaying.value, window: trackWindow(track) });
  }
}

function skipBack() {
  const track = activeTrack.value;
  if (!track) return;
  const loop = loopCue.value;
  const floor = loop?.startMs ?? track.startMs;
  void seekToMs(Math.max(floor, currentTimeMs.value - 5000), {
    play: isPlaying.value,
    window: trackWindow(track),
  });
}

function onSeekCue(payload: { cue: { id: string; rangeMs: [number, number] }; startMs: number }) {
  const track = activeTrack.value;
  if (!track) return;
  const cue = playableCues.value.find((item) => item.id === payload.cue.id);
  trackLearning(
    LEARNING_EVENT_TYPE.listening.cueReplayed,
    trackRefs(track, payload.cue.id),
    {
      cueId: payload.cue.id,
      count: 1,
      source: loopCueId.value ? 'cue_loop' : 'manual_seek',
      minRate: playbackRate.value,
      usedMinusHalf: false,
    },
  );
  if (loopCueId.value) {
    loopCueId.value = payload.cue.id;
    if (cue) setLoop({ startMs: cue.startMs, endMs: cue.endMs });
    void seekToMs(cue ? cue.startMs : Math.max(track.startMs, payload.startMs), {
      play: true,
      window: trackWindow(track),
    });
    return;
  }
  void seekToMs(Math.max(track.startMs, Math.min(track.endMs - 1, payload.startMs)), {
    play: true,
    window: trackWindow(track),
  });
}

function onAudioError() {
  audioError.value = '音频加载失败，请检查网络后重试。';
}

function selectTrack(segmentId: string) {
  if (!segmentId || segmentId === selectedSegmentId.value) return;
  const current = activeTrack.value;
  if (current) void saveProgress(currentTimeMs.value, { force: true });
  selectedSegmentId.value = segmentId;
}

function onSelectTrack(event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  selectTrack(value);
}

function openOriginal() {
  const track = activeTrack.value;
  if (!track) return;
  void saveProgress(currentTimeMs.value, { force: true });
  const query: Record<string, string> = {
    fixture: `${track.paperId}|${track.segmentId}`,
    ms: String(clampRange(currentTimeMs.value, track)),
  };
  if (track.itemId) query.item = track.itemId;
  void router.push({ path: '/listening', query });
}

function closeVocab() {
  lookupToken++;
  vocabEntry.value = null;
}

async function onLookup(payload: { word: string; sentence: string; element?: HTMLElement }) {
  const track = activeTrack.value;
  if (!track) return;
  closeVocab();
  const request = lookupToken;
  try {
    const query = new URLSearchParams({ word: payload.word, sentence: payload.sentence });
    const { result } = await apiRequest<{ result: LookupPayload }>(
      `/api/vocab/lookup?${query.toString()}`,
    );
    if (request !== lookupToken) return;
    trackLearning(
      LEARNING_EVENT_TYPE.vocab.lookup,
      trackRefs(track),
      {
        lemma: result.lemma,
        surfaceForm: result.surfaceForm || payload.word,
        senseKey: result.senseKey,
        foundInLocalDict: Boolean(result.foundInLocalDict),
        occurrence: 'mobile_intensive',
      },
    );
    vocabEntry.value = {
      word: result.surfaceForm || payload.word,
      lemma: result.lemma,
      phonetic: result.phonetic ?? '',
      pos: result.pos ?? '',
      senseKey: result.senseKey,
      meaningZh: result.primaryMeaningZh ?? result.meaningZh,
      primaryMeaningZh: result.primaryMeaningZh,
      extraSenses: result.extraSenses ?? [],
      foundInLocalDict: result.foundInLocalDict,
      sentence: payload.sentence,
      saved: false,
      anchorElement: payload.element ? markRaw(payload.element) : undefined,
    };
  } catch {
    showToast('查词失败，请稍后再试。');
  }
}

async function saveWord() {
  const entry = vocabEntry.value;
  const track = activeTrack.value;
  if (!entry || entry.saved || savingWord.value || !track) return;
  savingWord.value = true;
  try {
    await apiRequest('/api/vocab', {
      method: 'POST',
      body: JSON.stringify({
        word: entry.word,
        lemma: entry.lemma,
        senseKey: entry.senseKey,
        meaningZh: entry.meaningZh,
        phonetic: entry.phonetic,
        pos: entry.pos,
        sentence: entry.sentence,
        paperId: track.paperId,
        itemId: track.itemId ?? track.segmentId,
        audioTimeMs: clampRange(currentTimeMs.value, track),
      }),
    });
    trackLearning(
      LEARNING_EVENT_TYPE.vocab.saved,
      trackRefs(track),
      {
        lemma: entry.lemma,
        senseKey: entry.senseKey,
        audioTimeMs: clampRange(currentTimeMs.value, track),
        occurrence: 'mobile_intensive',
      },
    );
    if (vocabEntry.value === entry) {
      entry.saved = true;
      showToast(`已收藏「${entry.lemma}」和原句。`);
    }
  } catch {
    showToast('未能收藏，请重试。');
  } finally {
    savingWord.value = false;
  }
}

function stopForLeave() {
  const positionMs = currentTimeMs.value;
  pausePlayer({ notify: false });
  if (activeTrack.value) {
    void saveProgress(positionMs, { force: true, keepalive: true });
  }
}

function handlePageHide() {
  if (activeTrack.value) {
    void saveProgress(currentTimeMs.value, { force: true, keepalive: true });
  }
}

function handleVisibilityChange() {
  if (document.visibilityState === 'hidden' && activeTrack.value) {
    void saveProgress(currentTimeMs.value, { force: true, keepalive: true });
  }
}

watch(
  () => [activeTrack.value?.segmentId, loading.value] as const,
  ([segmentId]) => {
    if (loading.value) return;
    if (!segmentId) {
      loadTrack(null);
      return;
    }
    loadTrack(activeTrack.value);
  },
  { flush: 'post' },
);

watch(
  () => [route.path, route.query.segment, route.query.segmentId] as const,
  () => {
    if (route.path !== '/intensive') return;
    const wanted = querySegmentId();
    if (!wanted) return;
    if (tracks.value.some((track) => track.segmentId === wanted)) selectTrack(wanted);
  },
);

onMounted(() => {
  window.addEventListener('pagehide', handlePageHide);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  void load();
});

onActivated(() => {
  if (firstActivation) {
    firstActivation = false;
    return;
  }
  void load(true);
});

onDeactivated(stopForLeave);

onBeforeUnmount(() => {
  stopForLeave();
  window.removeEventListener('pagehide', handlePageHide);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  if (progressTimer !== null) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
  if (toastTimer) clearTimeout(toastTimer);
});
</script>

<template>
  <div class="mobile-review mobile-intensive" :class="{ 'is-embedded': props.embedded }" data-page="mobile-intensive">
    <header class="intensive-head">
      <div class="intensive-head__row">
        <button
          v-if="!props.embedded"
          type="button"
          class="mobile-icon-btn"
          aria-label="返回"
          title="返回"
          @click="goBack"
        >
          <ArrowLeft aria-hidden="true" />
        </button>
        <h1>口袋精听</h1>
        <button
          type="button"
          class="intensive-rate"
          :aria-label="`播放倍速 ${rateLabel}`"
          :title="`播放倍速 ${rateLabel}`"
          :data-rate="playbackRate"
          @click="cycleRate"
        >
          {{ rateLabel }}
        </button>
        <ThemeToggle v-if="!props.embedded && isCompact" compact />
        <RouterLink
          v-if="!props.embedded"
          to="/settings"
          class="mobile-icon-btn"
          aria-label="我的与设置"
          title="我的与设置"
        >
          <Settings aria-hidden="true" />
        </RouterLink>
      </div>
      <div v-if="tracks.length" class="intensive-picker">
        <select
          class="intensive-track-select"
          aria-label="选择精听篇目"
          :value="selectedSegmentId"
          @change="onSelectTrack"
        >
          <option v-for="track in tracks" :key="track.segmentId" :value="track.segmentId">
            {{ track.title }}
          </option>
        </select>
      </div>
    </header>

    <p v-if="toast" class="intensive-toast" role="status">{{ toast }}</p>

    <div v-if="loading" class="intensive-state" data-state="loading">正在加载精听篇目…</div>

    <div v-else-if="loadError" class="intensive-state intensive-state--error" role="alert">
      <p>精听列表加载失败：{{ loadError }}</p>
      <button type="button" class="intensive-btn intensive-btn--primary" @click="load()">重试</button>
    </div>

    <div v-else-if="!tracks.length" class="intensive-state intensive-state--empty" data-empty="tracks">
      <p class="intensive-state__title">暂无可精听的真题</p>
      <RouterLink to="/listening" class="intensive-link">去听力练习</RouterLink>
    </div>

    <div v-else-if="activeTrack" class="intensive-player" :data-track-segment="activeTrack.segmentId">

      <div class="intensive-progress-row">
        <div class="intensive-progress" aria-hidden="true">
          <div class="intensive-progress__fill" :style="{ width: `${progressPercent}%` }"></div>
        </div>
        <span class="intensive-clock" data-clock>
          {{ formatClockMs(displayMs) }} / {{ formatClockMs(trackDurationMs) }}
        </span>
      </div>

      <p v-if="audioError" class="intensive-audio-error" role="alert">{{ audioError }}</p>

      <audio
        ref="audioRef"
        class="intensive-audio"
        :src="activeAudioSrc || undefined"
        preload="metadata"
        @loadedmetadata="handleLoadedMetadata"
        @timeupdate="handleTimeUpdate"
        @pause="handlePauseEvent"
        @ended="handleEndedEvent"
        @error="onAudioError"
      ></audio>

      <ListeningTranscript
        :cues="transcriptCues"
        :segment-id="activeTrack.segmentId"
        :range-ms="activeRangeMs"
        :current-time-ms="currentTimeMs"
        :active="true"
        :playing="isPlaying"
        :evidence-cue-ids="[]"
        :loop-cue-id="loopCueId"
        @seek="onSeekCue"
        @lookup="onLookup"
      />

      <p v-if="loopCue" class="intensive-loop-note" data-loop-cue>
        单句循环：{{ loopCue.text }}
      </p>

      <div class="intensive-controls" role="group" aria-label="精听播放控制">
        <button
          type="button"
          class="intensive-ctrl"
          :class="{ 'is-active': Boolean(loopCueId) }"
          :aria-pressed="Boolean(loopCueId)"
          aria-label="单句循环"
          title="单句循环"
          @click="toggleLoop"
        >
          <Repeat1 class="intensive-ctrl__icon" aria-hidden="true" />
          <span class="intensive-ctrl__label">单句循环</span>
        </button>
        <button
          type="button"
          class="intensive-ctrl"
          aria-label="后退 5 秒"
          title="后退 5 秒"
          @click="skipBack"
        >
          <RotateCcw class="intensive-ctrl__icon" aria-hidden="true" />
          <span class="intensive-ctrl__label">-5s</span>
        </button>
        <button
          type="button"
          class="intensive-ctrl intensive-ctrl--play"
          :aria-label="isPlaying ? '暂停' : '播放'"
          :title="isPlaying ? '暂停' : '播放'"
          data-action="toggle-play"
          @click="togglePlay"
        >
          <Pause v-if="isPlaying" class="intensive-ctrl__icon intensive-ctrl__icon--play" aria-hidden="true" />
          <Play v-else class="intensive-ctrl__icon intensive-ctrl__icon--play" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="intensive-ctrl"
          aria-label="跳转原题"
          title="跳转原题"
          data-action="open-original"
          @click="openOriginal"
        >
          <span class="intensive-ctrl__label intensive-ctrl__label--text">原题</span>
        </button>
      </div>
    </div>

    <VocabPopover
      v-if="vocabEntry"
      :entry="vocabEntry"
      :saving="savingWord"
      @save="saveWord"
      @close="closeVocab"
    />
  </div>
</template>

<style scoped>
.mobile-intensive {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
  padding-top: 0.85rem;
  color: var(--paper-ink, #1c1917);
}

.intensive-head {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  min-width: 0;
}

.intensive-head__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.intensive-head__row h1 {
  margin: 0 auto 0 0;
  font-size: 1.15rem;
  font-weight: 700;
  line-height: 1.3;
}

.intensive-rate {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: var(--mobile-ctl-h, 38px);
  min-height: var(--mobile-ctl-h, 38px);
  min-width: 52px;
  padding: 0 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: var(--mobile-ctl-radius, 10px);
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.82rem;
  font-weight: 700;
  line-height: 1;
  text-decoration: none;
  cursor: pointer;
  box-sizing: border-box;
  -webkit-tap-highlight-color: transparent;
}

.intensive-picker {
  min-width: 0;
}

.intensive-track-select {
  width: 100%;
  min-width: 0;
  min-height: 42px;
  padding: 0.35rem 0.55rem;
  border: 1px solid var(--paper-rule);
  border-radius: 10px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.86rem;
}

.intensive-toast {
  margin: 0;
  padding: 0.5rem 0.65rem;
  border-radius: 10px;
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  font-size: 0.8rem;
  line-height: 1.4;
}

.intensive-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.55rem;
  padding: 1.75rem 1rem;
  border: 1px dashed var(--paper-rule);
  border-radius: 14px;
  background: var(--paper-surface);
  color: var(--paper-muted);
  font-size: 0.88rem;
  line-height: 1.55;
  text-align: center;
}

.intensive-state p {
  margin: 0;
}

.intensive-state__title {
  color: var(--paper-ink);
  font-size: 1rem;
  font-weight: 700;
}

.intensive-state--error {
  border-style: solid;
  border-color: var(--wrong-bd);
  background: var(--wrong-bg);
  color: var(--wrong);
}

.intensive-btn {
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.45rem 0.95rem;
  border: 1px solid var(--paper-rule);
  border-radius: 10px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
}

.intensive-btn--primary {
  border-color: var(--brand);
  background: var(--brand);
  color: var(--brand-fg);
}

.intensive-link {
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.45rem 0.95rem;
  border-radius: 10px;
  background: var(--brand);
  color: var(--brand-fg);
  font-size: 0.84rem;
  font-weight: 600;
  text-decoration: none;
}

.intensive-player {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  min-width: 0;
  padding: 0.85rem;
  border: 1px solid var(--paper-rule);
  border-radius: 14px;
  background: var(--paper-surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}

.intensive-progress-row {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  min-width: 0;
}

.intensive-progress {
  flex: 1 1 auto;
  height: 4px;
  border-radius: 999px;
  background: var(--paper-rule-soft);
  overflow: hidden;
}

.intensive-progress__fill {
  height: 100%;
  border-radius: 999px;
  background: var(--brand);
  transition: width 80ms linear;
}

.intensive-clock {
  flex: 0 0 auto;
  color: var(--paper-muted);
  font-size: 0.74rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.intensive-audio-error {
  margin: 0;
  padding: 0.45rem 0.6rem;
  border-radius: 8px;
  background: var(--wrong-bg);
  color: var(--wrong);
  font-size: 0.8rem;
}

.intensive-audio {
  display: none;
}

.intensive-loop-note {
  margin: 0;
  padding: 0.4rem 0.55rem;
  border-radius: 8px;
  background: var(--evidence-bg);
  color: var(--evidence-ink);
  font-size: 0.78rem;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.intensive-controls {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 0.9fr) 56px minmax(0, 0.8fr);
  align-items: center;
  gap: 0.42rem;
  min-width: 0;
}

.intensive-ctrl {
  min-width: 0;
  min-height: 48px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  padding: 0.35rem 0.4rem;
  border: 1px solid var(--paper-rule);
  border-radius: 12px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.intensive-ctrl.is-active {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
  box-shadow: inset 0 0 0 1px var(--select-bd);
}

.intensive-ctrl__icon {
  width: 18px;
  height: 18px;
  flex: 0 0 auto;
}

.intensive-ctrl__icon--play {
  width: 24px;
  height: 24px;
}

.intensive-ctrl__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.intensive-ctrl--play {
  min-width: 56px;
  min-height: 52px;
  border-color: var(--brand);
  border-radius: 50%;
  background: var(--brand);
  color: var(--brand-fg);
}

@media (max-width: 360px) {
  .intensive-controls {
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 0.85fr) 52px minmax(0, 0.75fr);
    gap: 0.3rem;
  }

  .intensive-ctrl {
    padding-left: 0.28rem;
    padding-right: 0.28rem;
    font-size: 0.72rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  .intensive-progress__fill {
    transition: none;
  }
}
</style>
