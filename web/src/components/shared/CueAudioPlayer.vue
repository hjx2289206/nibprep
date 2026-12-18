<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Pause, Play, RotateCcw, Volume2 } from 'lucide-vue-next';
import { useListeningPlayer, type ListeningWindow } from '../../composables/useListeningPlayer';

const props = withDefaults(
  defineProps<{
    cueId?: string;
    src?: string;
    label?: string;
    compact?: boolean;
    autoplay?: boolean;
    loop?: boolean;
    rate?: number;
    startMs?: number;
    endMs?: number;
  }>(),
  {
    cueId: '',
    src: '',
    label: '',
    compact: false,
    autoplay: false,
    loop: false,
    rate: 1,
    startMs: 0,
    endMs: undefined,
  },
);

const emit = defineEmits<{
  play: [];
  pause: [];
  seeked: [positionMs: number];
  ended: [];
  'loop-done': [];
  'update:rate': [rate: number];
  error: [message: string];
  'play-blocked': [];
}>();

const audioRef = ref<HTMLAudioElement | null>(null);
const internalRate = ref(props.rate);
const playbackError = ref('');
const seekMs = ref(props.startMs);
let suppressPauseEmit = false;

const {
  currentTimeMs,
  isPlaying,
  playbackRate,
  audioError,
  playWindow,
  seekToMs,
  pause: pausePlayer,
  restorePosition,
  setLoop,
} = useListeningPlayer({
  audioRef,
  getTrackSrc: () => props.src ?? '',
  onTime: (ms) => {
    seekMs.value = ms;
  },
  onPause: () => {
    if (!suppressPauseEmit) emit('pause');
  },
  onEnded: () => {
    emit('ended');
    if (props.loop) emit('loop-done');
  },
  onError: (message) => {
    playbackError.value = message;
    emit('error', message);
  },
});

const effectiveRate = computed(() => playbackRate.value);
const rangeText = computed(() => {
  const start = Math.max(0, Math.round(props.startMs ?? 0));
  const end = props.endMs !== undefined ? Math.max(start, Math.round(props.endMs)) : 0;
  return end > start ? `${Math.round((end - start) / 100) / 10}s` : '';
});

const rateOptions = [0.5, 0.75, 1, 1.25];

function activeWindow(): ListeningWindow | null {
  const durationMs =
    audioRef.value && Number.isFinite(audioRef.value.duration)
      ? Math.round(audioRef.value.duration * 1000)
      : 0;
  const start = Math.max(0, Math.round(props.startMs ?? 0));
  const explicitEnd = props.endMs !== undefined ? Math.round(props.endMs) : 0;
  const end = explicitEnd > start ? explicitEnd : durationMs;
  if (end > start) return { startMs: start, endMs: end };
  return null;
}

async function play(): Promise<void> {
  playbackError.value = '';
  if (!props.src) {
    playbackError.value = '缺少音频地址。';
    emit('error', playbackError.value);
    return;
  }
  const win = activeWindow();
  if (props.loop) {
    const loopWin = win ?? { startMs: 0, endMs: 1 };
    if (win) {
      setLoop(win);
      await playWindow(win, { restart: true });
    } else {
      // Metadata not ready yet: retry once metadata is loaded.
      await new Promise<void>((resolve) => {
        const el = audioRef.value;
        if (!el) return resolve();
        const done = () => {
          el.removeEventListener('loadedmetadata', done);
          resolve();
        };
        el.addEventListener('loadedmetadata', done);
        setTimeout(done, 1200);
      });
      const ready = activeWindow();
      if (ready) {
        setLoop(ready);
        await playWindow(ready, { restart: true });
      } else {
        setLoop(loopWin);
        await playWindow(loopWin, { restart: true });
      }
    }
  } else if (win) {
    setLoop(null);
    await playWindow(win);
  } else {
    // Wait for metadata for window bounds; fall back to full track.
    await new Promise<void>((resolve) => {
      const el = audioRef.value;
      if (!el || el.readyState >= 1) return resolve();
      const done = () => {
        el.removeEventListener('loadedmetadata', done);
        resolve();
      };
      el.addEventListener('loadedmetadata', done);
      setTimeout(done, 1200);
    });
    const ready = activeWindow();
    if (ready) await playWindow(ready);
  }
  if (audioError.value || playbackError.value) {
    emit('play-blocked');
    return;
  }
  emit('play');
}

 function pause(): void {
   suppressPauseEmit = true;
   try {
     pausePlayer();
   } finally {
     suppressPauseEmit = false;
   }
   if (props.loop) emit('loop-done');
   emit('pause');
 }

async function togglePlay(): Promise<void> {
  if (isPlaying.value) pause();
  else await play();
}

async function restart(): Promise<void> {
  const win = activeWindow();
  if (!win) {
    await play();
    return;
  }
  setLoop(props.loop ? win : null);
  await seekToMs(win.startMs, { play: true, window: win });
  if (!audioError.value) emit('play');
}

async function onSeekInput(event: Event): Promise<void> {
  const target = Number((event.target as HTMLInputElement).value);
  if (!Number.isFinite(target)) return;
  const win = activeWindow();
  if (win && props.loop) return;
  await seekToMs(target, { play: isPlaying.value, window: null, clampToWindow: false });
  emit('seeked', Math.round(target));
}

function pickRate(rate: number): void {
  internalRate.value = rate;
  playbackRate.value = rate;
  emit('update:rate', rate);
}

watch(
  () => props.rate,
  (rate) => {
    if (!Number.isFinite(rate) || rate <= 0) return;
    if (internalRate.value === rate) return;
    internalRate.value = rate;
    playbackRate.value = rate;
  },
);

watch(
  () => props.src,
  () => {
    playbackError.value = '';
    seekMs.value = props.startMs ?? 0;
    setLoop(null);
    restorePosition(props.startMs ?? 0);
  },
);

const sliderMax = computed(() => {
  const durationMs =
    audioRef.value && Number.isFinite(audioRef.value.duration)
      ? Math.round(audioRef.value.duration * 1000)
      : 0;
  if (props.endMs !== undefined) return Math.max(1000, Math.round(props.endMs));
  return Math.max(1000, durationMs || 1000);
});

onMounted(() => {
  if (props.autoplay && props.src) {
    void play();
  }
});

 onBeforeUnmount(() => {
   suppressPauseEmit = true;
   pausePlayer({ notify: false });
   suppressPauseEmit = false;
 });

defineExpose({
  play,
  pause,
  restart,
  seekTo: seekToMs,
  isPlaying,
  currentTimeMs,
});
</script>

<template>
  <div
    class="cue-audio"
    :class="{ 'is-compact': compact }"
    data-cue-audio-player
    :data-cue-id="cueId || undefined"
  >
    <audio
      ref="audioRef"
      :src="src || undefined"
      preload="metadata"
      playsinline
      class="cue-audio__el"
    ></audio>
    <div class="cue-audio__bar">
      <button
        type="button"
        class="cue-audio__btn"
        :aria-label="isPlaying ? '暂停音频' : '播放音频'"
        data-cue-audio-toggle
        @click="togglePlay"
      >
        <Pause v-if="isPlaying" class="cue-audio__icon" aria-hidden="true" />
        <Play v-else class="cue-audio__icon" aria-hidden="true" />
      </button>
      <button
        type="button"
        class="cue-audio__btn"
        aria-label="从头重播"
        data-cue-audio-restart
        @click="restart"
      >
        <RotateCcw class="cue-audio__icon" aria-hidden="true" />
      </button>
      <div class="cue-audio__meta">
        <span class="cue-audio__label">
          <Volume2 class="cue-audio__icon" aria-hidden="true" />
          {{ label || '原音句循环' }}
        </span>
        <span v-if="cueId" class="cue-audio__cue">{{ cueId }}</span>
        <span v-if="rangeText" class="cue-audio__range">{{ rangeText }}</span>
        <span v-if="loop" class="cue-audio__loop">循环</span>
      </div>
      <div v-if="!compact" class="cue-audio__rates" role="group" aria-label="播放速度">
        <button
          v-for="option in rateOptions"
          :key="option"
          type="button"
          class="cue-audio__rate"
          :class="{ 'is-active': effectiveRate === option }"
          :aria-pressed="effectiveRate === option"
          @click="pickRate(option)"
        >
          {{ option }}x
        </button>
      </div>
    </div>
    <input
      v-if="!compact && !loop"
      class="cue-audio__seek"
      type="range"
      min="0"
      :max="sliderMax"
      step="100"
      :value="Math.min(seekMs, sliderMax)"
      aria-label="音频进度"
      @input="onSeekInput"
    />
    <p v-if="playbackError || audioError" class="cue-audio__error" role="alert">
      {{ playbackError || audioError }}
    </p>
  </div>
</template>

<style scoped>
.cue-audio {
  display: grid;
  gap: 0.3rem;
  padding: 0.45rem 0.55rem;
  border: 1px solid var(--ai-bd, var(--paper-rule));
  border-radius: 0.55rem;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.74rem;
}

.cue-audio.is-compact {
  padding: 0.35rem 0.45rem;
}

.cue-audio__el {
  display: none;
}

.cue-audio__bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
}

.cue-audio__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 32px;
  min-height: 32px;
  border: 1px solid var(--paper-rule);
  border-radius: 0.4rem;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
}

.cue-audio__icon {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
}

.cue-audio__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
  min-width: 0;
  flex: 1;
}

.cue-audio__label {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.cue-audio__cue,
.cue-audio__range,
.cue-audio__loop {
  padding: 0.02rem 0.3rem;
  border-radius: 999px;
  background: var(--ai-soft, var(--paper-rule-soft));
  color: var(--ai, var(--paper-ink-soft));
  font-size: 0.66rem;
}

.cue-audio__rates {
  display: inline-flex;
  gap: 0.2rem;
}

.cue-audio__rate {
  min-width: 34px;
  min-height: 30px;
  padding: 0 0.3rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.35rem;
  background: var(--paper-surface);
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.cue-audio__rate.is-active {
  border-color: var(--ai, var(--brand));
  color: var(--ai, var(--brand));
  font-weight: 700;
}

.cue-audio__seek {
  width: 100%;
  accent-color: var(--ai, var(--brand));
}

.cue-audio__error {
  margin: 0;
  color: var(--wrong, #b91c1c);
  font-size: 0.7rem;
}
</style>
