import { nextTick, ref, watch, type Ref } from 'vue';

/**
 * Listening playback contract shared by the tablet listening view and the mobile
 * intensive-listening view.
 *
 * One <audio> element is bound to one immutable track URL (for official papers the
 * full original recording at `/api/official/audio/:paperId?v=<hash>`). Every mode
 * (whole section, single passage, clicked sentence) is only a [startMs, endMs]
 * window on the absolute recording timeline. Switching window never changes `src`,
 * and natural playback across cue/passage boundaries never pauses or seeks.
 */
export interface ListeningWindow {
  startMs: number;
  endMs: number;
}

export interface ListeningPlayerOptions {
  audioRef: Ref<HTMLAudioElement | null>;
  /** Current track URL. Must stay stable while a paper/section is loaded. */
  getTrackSrc: () => string;
  /** Absolute timeline milliseconds, rounded from audio.currentTime. */
  onTime?: (ms: number) => void;
  onPause?: (ms: number) => void;
  onEnded?: (window: ListeningWindow | null) => void;
  onError?: (message: string) => void;
}

export function useListeningPlayer(options: ListeningPlayerOptions) {
  const currentTimeMs = ref(0);
  const isPlaying = ref(false);
  const hasEnded = ref(false);
  const audioError = ref('');
  const playbackRate = ref(1);
  const activeWindow = ref<ListeningWindow | null>(null);
  const loopWindow = ref<ListeningWindow | null>(null);

  let rafId: number | null = null;
  let opEpoch = 0;
  let readySrc = '';
  let pendingSeekMs: number | null = null;

  function stopRaf() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function clearError() {
    audioError.value = '';
  }

  function setError(message: string) {
    audioError.value = message;
    options.onError?.(message);
  }

  function clampMs(ms: number, win: ListeningWindow | null) {
    if (!win) return Math.max(0, Math.round(ms));
    return Math.max(win.startMs, Math.min(win.endMs - 1, Math.round(ms)));
  }

  function applySeek(el: HTMLAudioElement, ms: number) {
    const target = Math.max(0, ms) / 1000;
    try {
      el.currentTime = target;
    } catch {
      // Metadata may not be ready yet; pendingSeekMs is applied on loadedmetadata.
      pendingSeekMs = ms;
    }
    currentTimeMs.value = Math.max(0, Math.round(ms));
  }

  async function ensureReady(epoch: number): Promise<HTMLAudioElement | null> {
    await nextTick();
    if (epoch !== opEpoch) return null;
    const src = options.getTrackSrc();
    if (!src) return null;
    const el = options.audioRef.value;
    if (!el) return null;
    if (el.getAttribute('src') !== src) {
      await nextTick();
      if (epoch !== opEpoch) return null;
    }
    const current = options.audioRef.value;
    if (!current || current.getAttribute('src') !== src) return null;
    if (current.readyState >= 1) {
      readySrc = src;
      return current;
    }
    return new Promise<HTMLAudioElement | null>((resolve) => {
      let settled = false;
      const cleanup = () => {
        current.removeEventListener('loadedmetadata', onMeta);
        current.removeEventListener('error', onError);
      };
      const finish = (value: HTMLAudioElement | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onMeta = () => {
        if (epoch !== opEpoch || options.audioRef.value !== current) {
          finish(null);
          return;
        }
        readySrc = current.getAttribute('src') ?? src;
        finish(readySrc === src ? current : null);
      };
      const onError = () => finish(null);
      current.addEventListener('loadedmetadata', onMeta);
      current.addEventListener('error', onError, { once: true });
      if (epoch === opEpoch && options.audioRef.value === current && current.readyState >= 1) {
        readySrc = src;
        finish(current);
      }
    });
  }

  function finishAtWindowEnd(el: HTMLAudioElement, win: ListeningWindow) {
    const endMs = Number.isFinite(el.duration) ? Math.min(win.endMs, Math.round(el.duration * 1000)) : win.endMs;
    isPlaying.value = false;
    hasEnded.value = true;
    loopWindow.value = null;
    stopRaf();
    try {
      el.pause();
    } catch {
      // ignore already paused audio
    }
    try {
      el.currentTime = Math.max(0, endMs) / 1000;
    } catch {
      // ignore metadata races
    }
    currentTimeMs.value = Math.max(win.startMs, endMs);
    options.onTime?.(currentTimeMs.value);
    options.onEnded?.(win);
  }

  function startRaf() {
    stopRaf();
    const tick = () => {
      rafId = null;
      if (!isPlaying.value) return;
      const el = options.audioRef.value;
      if (!el) {
        isPlaying.value = false;
        return;
      }
      const ms = Math.round(el.currentTime * 1000);
      const loop = loopWindow.value;
      if (loop && loop.endMs > loop.startMs && ms >= loop.endMs) {
        applySeek(el, loop.startMs);
        options.onTime?.(currentTimeMs.value);
        rafId = requestAnimationFrame(tick);
        return;
      }
      const win = activeWindow.value;
      if (win && ms >= win.endMs) {
        finishAtWindowEnd(el, win);
        return;
      }
      currentTimeMs.value = Math.max(0, ms);
      options.onTime?.(currentTimeMs.value);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  /**
   * Plays a window on the single track.
   * - If playback is already inside the requested window, it resumes/continues
   *   from the current position without seeking or pausing.
   * - Otherwise it seeks directly to window.startMs and plays.
   * - While already playing, this never calls pause() and never reloads the source.
   */
  async function playWindow(win: ListeningWindow, opts: { restart?: boolean } = {}) {
    const audio = options.audioRef.value;
    if (!audio) return;
    const epoch = ++opEpoch;
    clearError();
    const normalized: ListeningWindow = {
      startMs: Math.max(0, Math.round(win.startMs)),
      endMs: Math.max(0, Math.round(win.endMs)),
    };
    if (normalized.endMs <= normalized.startMs) return;
    activeWindow.value = normalized;
    const wasEnded = hasEnded.value;
    hasEnded.value = false;
    const el = await ensureReady(epoch);
    if (!el || epoch !== opEpoch) return;
    if (pendingSeekMs !== null) {
      const pending = pendingSeekMs;
      pendingSeekMs = null;
      applySeek(el, pending);
    }
    const abs = Math.round(el.currentTime * 1000);
    const inside = abs >= normalized.startMs - 50 && abs < normalized.endMs - 20;
    if (opts.restart || wasEnded || !inside) {
      applySeek(el, normalized.startMs);
    } else {
      currentTimeMs.value = Math.max(0, abs);
    }
    el.playbackRate = playbackRate.value;
    try {
      await el.play();
      if (epoch !== opEpoch) return;
      if (el !== options.audioRef.value) return;
      if (el.paused) return;
      isPlaying.value = true;
      hasEnded.value = false;
      startRaf();
    } catch {
      if (epoch === opEpoch) setError('音频未能播放，请重试。');
    }
  }

  /**
   * Directly jumps to an absolute position and (by default) plays immediately.
   * Never pauses first: while already playing, only currentTime changes so audio
   * continues without a stop/restart gap.
   */
  async function seekToMs(
    ms: number,
    opts: { play?: boolean; window?: ListeningWindow | null; clampToWindow?: boolean } = {},
  ) {
    const audio = options.audioRef.value;
    if (!audio) return;
    const epoch = ++opEpoch;
    clearError();
    const play = opts.play !== false;
    let win = opts.window !== undefined ? opts.window : activeWindow.value;
    if (win) {
      if (opts.window !== undefined && opts.window !== null) {
        win = {
          startMs: Math.max(0, Math.round(opts.window.startMs)),
          endMs: Math.max(0, Math.round(opts.window.endMs)),
        };
        activeWindow.value = win;
      }
      if (win.endMs <= win.startMs) return;
    }
    hasEnded.value = false;
    const target = opts.clampToWindow === false ? Math.max(0, Math.round(ms)) : clampMs(ms, win);
    pendingSeekMs = null;
    const el = await ensureReady(epoch);
    if (!el || epoch !== opEpoch) return;
    applySeek(el, target);
    el.playbackRate = playbackRate.value;
    if (!play) {
      if (!el.paused) {
        try {
          el.pause();
        } catch {
          // ignore
        }
      }
      isPlaying.value = false;
      stopRaf();
      return;
    }
    if (!el.paused) {
      isPlaying.value = true;
      startRaf();
      return;
    }
    try {
      await el.play();
      if (epoch !== opEpoch) return;
      if (el !== options.audioRef.value) return;
      if (el.paused) return;
      isPlaying.value = true;
      startRaf();
    } catch {
      if (epoch === opEpoch) setError('音频未能播放，请重试。');
    }
  }

  /** Remembers a paused breakpoint until metadata is ready (does not play). */
  function restorePosition(ms: number) {
    opEpoch++;
    const el = options.audioRef.value;
    const src = options.getTrackSrc();
    const target = Math.max(0, Math.round(ms));
    const sameTrack = el !== null && src.length > 0 && el.getAttribute('src') === src;
    if (el !== null && sameTrack && el.readyState >= 1) {
      readySrc = src;
      pendingSeekMs = null;
      try {
        el.currentTime = target / 1000;
      } catch {
        pendingSeekMs = target;
      }
    } else {
      pendingSeekMs = target;
    }
    currentTimeMs.value = target;
    hasEnded.value = false;
  }

  function pause(opts: { notify?: boolean } = {}) {
    opEpoch++;
    stopRaf();
    const el = options.audioRef.value;
    const wasPlaying = isPlaying.value;
    if (el) {
      if (!el.paused) {
        try {
          el.pause();
        } catch {
          // ignore
        }
      }
      currentTimeMs.value = Math.max(0, Math.round(el.currentTime * 1000));
    }
    isPlaying.value = false;
    if (opts.notify !== false && wasPlaying) options.onPause?.(currentTimeMs.value);
  }

  function reset(opts: { keepRate?: boolean } = {}) {
    opEpoch++;
    stopRaf();
    const el = options.audioRef.value;
    if (el) {
      try {
        el.pause();
      } catch {
        // ignore
      }
    }
    activeWindow.value = null;
    loopWindow.value = null;
    hasEnded.value = false;
    isPlaying.value = false;
    currentTimeMs.value = 0;
    pendingSeekMs = null;
    readySrc = '';
    audioError.value = '';
    if (el) {
      try {
        el.currentTime = 0;
      } catch {
        // metadata may not be ready
      }
    }
    if (!opts.keepRate) playbackRate.value = 1;
  }

  function setLoop(win: ListeningWindow | null) {
    loopWindow.value = win
      ? { startMs: Math.max(0, Math.round(win.startMs)), endMs: Math.max(0, Math.round(win.endMs)) }
      : null;
  }

  function handleLoadedMetadata() {
    const el = options.audioRef.value;
    if (!el) return;
    readySrc = el.getAttribute('src') ?? options.getTrackSrc();
    el.playbackRate = playbackRate.value;
    if (pendingSeekMs !== null) {
      const pending = pendingSeekMs;
      pendingSeekMs = null;
      try {
        el.currentTime = Math.max(0, pending) / 1000;
      } catch {
        // ignore
      }
      currentTimeMs.value = Math.max(0, Math.round(pending));
    }
  }

  function handleTimeUpdate() {
    const el = options.audioRef.value;
    if (!el) return;
    const ms = Math.max(0, Math.round(el.currentTime * 1000));
    // While playing, rAF is the authoritative clock; timeupdate is the paused seek
    // fallback used by transcript previews/tests.
    if (!isPlaying.value) {
      currentTimeMs.value = ms;
    }
    if (isPlaying.value && activeWindow.value && ms >= activeWindow.value.endMs) {
      finishAtWindowEnd(el, activeWindow.value);
    }
  }

  function handlePauseEvent() {
    const el = options.audioRef.value;
    if (el) currentTimeMs.value = Math.max(0, Math.round(el.currentTime * 1000));
    if (isPlaying.value) {
      isPlaying.value = false;
      stopRaf();
      options.onPause?.(currentTimeMs.value);
    }
  }

  function handleEndedEvent() {
    const el = options.audioRef.value;
    const win = activeWindow.value;
    if (el && win) {
      finishAtWindowEnd(el, win);
      return;
    }
    isPlaying.value = false;
    hasEnded.value = true;
    stopRaf();
    if (el) currentTimeMs.value = Math.max(0, Math.round(el.currentTime * 1000));
    options.onEnded?.(win);
  }

  function syncFromAudio() {
    const el = options.audioRef.value;
    if (!el) return;
    if (!isPlaying.value) currentTimeMs.value = Math.max(0, Math.round(el.currentTime * 1000));
  }

  watch(playbackRate, (rate) => {
    const el = options.audioRef.value;
    if (el) el.playbackRate = rate;
  });

  return {
    currentTimeMs,
    isPlaying,
    hasEnded,
    audioError,
    playbackRate,
    activeWindow,
    loopWindow,
    playWindow,
    seekToMs,
    restorePosition,
    pause,
    reset,
    setLoop,
    clearError,
    handleLoadedMetadata,
    handleTimeUpdate,
    handlePauseEvent,
    handleEndedEvent,
    syncFromAudio,
    clampMs,
  };
}
