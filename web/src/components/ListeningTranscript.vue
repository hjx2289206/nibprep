<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import WordTokens from './WordTokens.vue';

interface TranscriptCue {
  id: string;
  sentenceId: string | null;
  kind: 'direction' | 'utterance' | 'question' | 'silence';
  speaker?: string;
  rangeMs: [number, number];
  text: string;
}

interface RenderCue {
  cue: TranscriptCue;
  text: string;
  speaker: string;
  showBadge: boolean;
  turnStart: boolean;
}

const props = withDefaults(
  defineProps<{
    cues: TranscriptCue[];
    segmentId: string;
    rangeMs: [number, number];
    currentTimeMs: number;
    active: boolean;
    playing: boolean;
    evidenceCueIds: string[];
    /** Controlled single-sentence loop target (used by mobile intensive listening). */
    loopCueId?: string | null;
    /** Shows the single-sentence loop toggle in the transcript bar. */
    allowSentenceLoop?: boolean;
  }>(),
  {
    loopCueId: null,
    allowSentenceLoop: false,
  },
);

interface TranscriptLoopPayload {
  cueId: string;
  startMs: number;
  endMs: number;
}

const emit = defineEmits<{
  (e: 'seek', payload: { cue: TranscriptCue; startMs: number }): void;
  (e: 'lookup', payload: { word: string; sentence: string; element: HTMLElement }): void;
  (e: 'loop', payload: TranscriptLoopPayload | null): void;
}>();

const showQuestions = ref(true);
const expanded = ref(false);
const autoFollow = ref(true);
const rootRef = ref<HTMLElement | null>(null);
const scrollRef = ref<HTMLElement | null>(null);
const pinnedCueId = ref<string | null>(null);
const pinUntilMs = ref(0);
const pinFromMs = ref(0);

function parseSpeaker(cue: TranscriptCue) {
  const explicit = (cue.speaker ?? '').trim();
  if (explicit) return explicit.toUpperCase();
  const match = /^\s*([MW])\s*[:：]\s*/i.exec(cue.text);
  return match ? match[1].toUpperCase() : '';
}

function displayText(cue: TranscriptCue) {
  if ((cue.speaker ?? '').trim()) return cue.text.trim();
  const match = /^\s*([MW])\s*[:：]\s*/i.exec(cue.text);
  return (match ? cue.text.slice(match[0].length) : cue.text).trim();
}

const renderCues = computed<RenderCue[]>(() => {
  let previousSpeaker = '';
  const rows: RenderCue[] = [];
  for (const cue of props.cues) {
    if (cue.kind === 'silence' || cue.kind === 'direction') continue;
    if (cue.kind === 'question' && !showQuestions.value) continue;
    const text = displayText(cue);
    if (!text) continue;
    const speaker = parseSpeaker(cue);
    const turnStart = Boolean(speaker) && speaker !== previousSpeaker;
    const showBadge = Boolean(speaker) && (turnStart || cue.kind === 'question');
    rows.push({
      cue,
      text,
      speaker,
      showBadge,
      turnStart,
    });
    if (speaker) previousSpeaker = speaker;
  }
  return rows;
});

const evidenceSet = computed(() => new Set(props.evidenceCueIds));

const activeCue = computed<TranscriptCue | null>(() => {
  if (!props.active) return null;
  if (pinnedCueId.value) {
    const pinned = renderCues.value.find((item) => item.cue.id === pinnedCueId.value)?.cue;
    if (pinned && props.currentTimeMs >= pinFromMs.value && props.currentTimeMs < pinUntilMs.value) {
      return pinned;
    }
  }
  const t = props.currentTimeMs;
  const hit = renderCues.value.find(
    (item) => t >= item.cue.rangeMs[0] && t < item.cue.rangeMs[1],
  );
  return hit?.cue ?? null;
});

watch(
  () => props.segmentId,
  () => {
    pinnedCueId.value = null;
    pinUntilMs.value = 0;
    pinFromMs.value = 0;
  },
);

let wasActive = props.active;
watch(
  () => props.active,
  (active) => {
    if (wasActive && !active) {
      pinnedCueId.value = null;
      pinUntilMs.value = 0;
      pinFromMs.value = 0;
    }
    wasActive = active;
  },
);

watch(
  () => props.currentTimeMs,
  (time) => {
    if (!pinnedCueId.value || !props.active) return;
    if (time >= pinUntilMs.value || time < pinFromMs.value - 40) {
      pinnedCueId.value = null;
    }
  },
);

function scrollToCue(cueId: string | null, behavior: ScrollBehavior = 'smooth') {
  if (!cueId || typeof document === 'undefined') return;
  const container = scrollRef.value;
  if (!container) return;
  const target = container.querySelector<HTMLElement>(`[data-cue-id="${CSS.escape(cueId)}"]`);
  if (!target) return;
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const margin = 6;
  if (targetRect.top < containerRect.top + margin || targetRect.bottom > containerRect.bottom - margin) {
    const delta = targetRect.top - containerRect.top - Math.max(margin, containerRect.height * 0.28);
    container.scrollTo({ top: Math.max(0, container.scrollTop + delta), behavior });
  }
}

watch(
  () => [activeCue.value?.id, autoFollow.value] as const,
  ([cueId]) => {
    if (!autoFollow.value || !cueId) return;
    void nextTick(() => {
      if (autoFollow.value) scrollToCue(cueId);
    });
  },
);

function markBrowsing() {
  if (autoFollow.value) autoFollow.value = false;
}

function markBrowsingFrom(event: Event) {
  const target = event.target as Element | null;
  if (target?.closest('button')) return;
  markBrowsing();
}

function locateCurrent() {
  autoFollow.value = true;
  void nextTick(() => scrollToCue(activeCue.value?.id ?? null));
}

function selectCue(cue: TranscriptCue) {
  pinnedCueId.value = cue.id;
  pinUntilMs.value = cue.rangeMs[0];
  autoFollow.value = true;
  const startMs = Math.max(props.rangeMs[0], cue.rangeMs[0] - 500);
  pinFromMs.value = startMs;
  if (props.allowSentenceLoop && props.loopCueId && props.loopCueId !== cue.id) {
    emit('loop', { cueId: cue.id, startMs: cue.rangeMs[0], endMs: cue.rangeMs[1] });
  }
  emit('seek', { cue, startMs });
  void nextTick(() => scrollToCue(cue.id));
}

function toggleSentenceLoop() {
  if (!props.allowSentenceLoop) return;
  if (props.loopCueId) {
    emit('loop', null);
    return;
  }
  const targetId = pinnedCueId.value ?? activeCue.value?.id ?? renderCues.value[0]?.cue.id;
  const cue = renderCues.value.find((item) => item.cue.id === targetId)?.cue;
  if (!cue) return;
  emit('loop', { cueId: cue.id, startMs: cue.rangeMs[0], endMs: cue.rangeMs[1] });
}

function onCueKeydown(event: KeyboardEvent, cue: TranscriptCue) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    selectCue(cue);
  }
}
</script>

<template>
  <div
    ref="rootRef"
    class="listen-transcript listen-caption"
    data-no-ink
    @wheel.passive="markBrowsing"
    @touchstart.passive="markBrowsing"
    @pointerdown="markBrowsingFrom"
  >
    <div class="listen-transcript-bar">
      <button
        type="button"
        class="listen-transcript-toggle"
        :aria-pressed="showQuestions"
        @click="showQuestions = !showQuestions"
      >
        问句
      </button>
      <button
        type="button"
        class="listen-transcript-toggle"
        :aria-pressed="expanded"
        @click="expanded = !expanded"
      >
        {{ expanded ? '收起全文' : '展开全文' }}
      </button>
      <button
        v-if="allowSentenceLoop"
        type="button"
        class="listen-transcript-toggle listen-transcript-loop"
        data-action="toggle-loop"
        :aria-pressed="Boolean(loopCueId)"
        @click="toggleSentenceLoop"
      >
        {{ loopCueId ? '关闭循环' : '单句循环' }}
      </button>
    </div>
    <div
      ref="scrollRef"
      class="listen-transcript-scroll"
      :class="{ 'is-expanded': expanded }"
      @wheel.passive="markBrowsing"
      @touchstart.passive="markBrowsing"
      @pointerdown="markBrowsingFrom"
    >
      <div
        v-for="item in renderCues"
        :key="item.cue.id"
        class="listen-cue"
        :class="{
          'is-active': activeCue?.id === item.cue.id,
          'is-looping': loopCueId === item.cue.id,
          'is-turn-start': item.turnStart,
          'is-question': item.cue.kind === 'question',
          'is-evidence': evidenceSet.has(item.cue.id),
        }"
        :data-looping="loopCueId === item.cue.id ? 'true' : undefined"
        :data-cue-id="item.cue.id"
        :data-active="activeCue?.id === item.cue.id ? 'true' : undefined"
        :aria-current="activeCue?.id === item.cue.id ? 'true' : undefined"
        role="button"
        tabindex="0"
        @click="selectCue(item.cue)"
        @keydown="onCueKeydown($event, item.cue)"
      >
        <span class="listen-speaker-slot">
          <span
            v-if="item.showBadge"
            class="listen-speaker"
            :class="
              item.speaker === 'M'
                ? 'listen-speaker--m'
                : item.speaker === 'W'
                  ? 'listen-speaker--w'
                  : 'listen-speaker--other'
            "
            >{{ item.speaker }}</span
          >
        </span>
        <span class="listen-cue-text" :class="{ 'evidence-sentence': evidenceSet.has(item.cue.id) }">
          <WordTokens
            :text="item.text"
            :sentence="item.text"
            :sentence-id="item.cue.id"
            stop-tap
            @word-click="(payload) => emit('lookup', { word: payload.word, sentence: payload.sentence, element: payload.anchor })"
          />
        </span>
      </div>
    </div>
    <button
      v-if="!autoFollow && playing"
      type="button"
      class="listen-locate"
      @click.stop="locateCurrent"
    >
      定位到当前句
    </button>
  </div>
</template>

<style scoped>
.listen-transcript {
  position: relative;
  margin: 0.18rem 0 0.28rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 4px;
  background: var(--paper-subtle);
}

.listen-transcript-bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.25rem;
  padding: 0.12rem 0.3rem;
  border-bottom: 1px dashed var(--paper-rule-soft);
}

.listen-transcript-toggle {
  min-height: 22px;
  padding: 0.02rem 0.32rem;
  border: 1px solid var(--paper-edge);
  border-radius: 3px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.62rem;
  line-height: 1.2;
}

.listen-transcript-toggle[aria-pressed='true'] {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
}

.listen-transcript-scroll {
  max-height: 32vh;
  max-height: 32dvh;
  overflow-y: auto;
  overscroll-behavior: contain;
  touch-action: pan-y;
  padding: 0.2rem 0.35rem 0.28rem;
  scrollbar-width: thin;
}

.listen-transcript-scroll.is-expanded {
  max-height: none;
  overflow-y: visible;
}

.listen-cue {
  display: flex;
  align-items: flex-start;
  gap: 0.25rem;
  padding: 0.12rem 0.18rem;
  border-left: 3px solid transparent;
  border-radius: 2px;
  cursor: pointer;
  line-height: 1.4;
}

.listen-cue.is-turn-start {
  margin-top: 0.24rem;
}

.listen-cue:first-child {
  margin-top: 0;
}

.listen-cue.is-question {
  background: var(--paper-subtle);
}

.listen-cue.is-active {
  border-left-color: var(--evidence-bd);
  background: var(--evidence-bg);
  color: var(--paper-ink);
}

.listen-cue.is-looping {
  box-shadow: inset 0 0 0 1px var(--ai-bd);
}

.listen-cue.is-evidence .listen-cue-text {
  border-left: 3px solid var(--evidence-bd);
  padding-left: 0.4rem;
  background: var(--evidence-bg);
  color: var(--paper-ink);
  font-weight: 600;
}

.listen-speaker-slot {
  flex: 0 0 1.15rem;
  min-height: 1.05rem;
  display: inline-flex;
  justify-content: center;
}

.listen-speaker {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.05rem;
  height: 1.05rem;
  border-radius: 3px;
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 0.6rem;
  font-weight: 700;
  line-height: 1;
  color: var(--paper-surface);
}

.listen-speaker--m {
  background: var(--paper-ink-soft);
}

.listen-speaker--w {
  background: var(--warn);
}

.listen-speaker--other {
  background: var(--paper-muted);
}

.listen-cue-text {
  min-width: 0;
  flex: 1 1 auto;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 0.8rem;
  line-height: 1.45;
  color: var(--paper-ink);
  overflow-wrap: anywhere;
}

.listen-locate {
  position: absolute;
  right: 0.4rem;
  bottom: 0.35rem;
  min-height: 24px;
  padding: 0.06rem 0.42rem;
  border: 1px solid var(--select-bd);
  border-radius: 999px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.64rem;
  line-height: 1.2;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.16);
}
</style>
