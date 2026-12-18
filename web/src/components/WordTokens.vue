<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { usePaperInputArbiterOptional, type PaperTapPoint } from '../composables/usePaperInputArbiter';

interface Token {
  text: string;
  isWord: boolean;
}

export interface WordTokenClickPayload {
  word: string;
  sentence: string;
  sentenceId?: string;
  anchor: HTMLElement;
}

const props = withDefaults(
  defineProps<{
    text: string;
    sentence?: string;
    sentenceId?: string;
    interactive?: boolean;
    disabled?: boolean;
    /** When true taps on words stop DOM propagation (e.g. option rows that also select). */
    stopTap?: boolean;
    tag?: string;
  }>(),
  {
    sentence: '',
    sentenceId: undefined,
    interactive: true,
    disabled: false,
    stopTap: false,
    tag: 'span',
  },
);

const emit = defineEmits<{
  (e: 'wordClick', payload: WordTokenClickPayload): void;
}>();

const arbiter = usePaperInputArbiterOptional();
const starts = new Map<number, { point: PaperTapPoint; at: number }>();
let swallowClickUntil = 0;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function tokenizeWords(input: string): Token[] {
  const out: Token[] = [];
  const regex = /([A-Za-z][A-Za-z'-]*|[^A-Za-z]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(input)) !== null) {
    out.push({ text: match[0], isWord: /^[A-Za-z]/.test(match[0]) });
  }
  return out;
}

function cleanWord(raw: string): string {
  return raw.replace(/^[^a-zA-Z]+|[^a-zA-Z'-]+$/g, '');
}

function resolveSentence(): string {
  return props.sentence || props.text;
}

function emitLookup(rawWord: string, anchor: HTMLElement): void {
  const word = cleanWord(rawWord);
  if (!word || !/[a-zA-Z]/.test(word) || !props.interactive || props.disabled) return;
  emit('wordClick', {
    word,
    sentence: resolveSentence(),
    ...(props.sentenceId ? { sentenceId: props.sentenceId } : {}),
    anchor,
  });
}

function allowTap(event: PointerEvent | MouseEvent, start: PaperTapPoint | null): boolean {
  if (!props.interactive || props.disabled) return false;
  if (arbiter) return arbiter.canTapWord(event, start);
  if (event instanceof PointerEvent && event.pointerType === 'pen') return false;
  if (start) {
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.hypot(dx, dy) >= 8) return false;
  }
  return true;
}

function handlePointerDown(event: PointerEvent): void {
  if (!props.interactive || props.disabled) return;
  if (event.button !== undefined && event.button !== 0 && event.pointerType === 'mouse') return;
  starts.set(event.pointerId, {
    point: { x: event.clientX, y: event.clientY },
    at: nowMs(),
  });
}

function handlePointerUp(event: PointerEvent, rawText: string): void {
  const start = starts.get(event.pointerId);
  starts.delete(event.pointerId);
  if (!props.interactive || props.disabled) return;
  if (!start) return;
  if (!allowTap(event, start.point)) return;
  const anchor = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  if (!anchor) return;
  swallowClickUntil = nowMs() + 450;
  // Do not stop pointerup propagation here: an enclosing paper sheet still needs it to
  // finish its pointer session. The synthetic click is swallowed in `handleClick`.
  emitLookup(rawText, anchor);
}

function handlePointerCancel(event: PointerEvent): void {
  starts.delete(event.pointerId);
}

function handleClick(event: MouseEvent, rawText: string): void {
  if (!props.interactive || props.disabled) return;
  if (nowMs() < swallowClickUntil || !allowTap(event, null)) {
    // Pen/palm clicks on lookup-enabled words must never fall through to option selection
    // or subtitle sentence seeking.
    if (props.stopTap) {
      event.stopPropagation();
      event.preventDefault();
    }
    return;
  }
  const anchor = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  if (!anchor) return;
  if (props.stopTap) {
    event.stopPropagation();
    event.preventDefault();
  }
  emitLookup(rawText, anchor);
}

onBeforeUnmount(() => {
  starts.clear();
});
</script>

<template>
  <component :is="tag" class="word-tokens">
    <template v-for="(tok, idx) in tokenizeWords(text)" :key="`${idx}-${tok.text}`">
      <span
        v-if="tok.isWord"
        :data-word="tok.text"
        class="word-token cursor-pointer"
        :class="{ 'is-disabled': disabled || !interactive }"
        @pointerdown="handlePointerDown"
        @pointerup="(event) => handlePointerUp(event, tok.text)"
        @pointercancel="handlePointerCancel"
        @click="(event) => handleClick(event, tok.text)"
        >{{ tok.text }}</span
      >
      <template v-else>{{ tok.text }}</template>
    </template>
  </component>
</template>

<style scoped>
.word-tokens {
  display: inline;
}

.word-token {
  cursor: pointer;
  border-radius: 2px;
  touch-action: manipulation;
}

.word-token:hover {
  background: var(--kw-bg);
}

.word-token.is-disabled {
  cursor: inherit;
}

.word-token.is-disabled:hover {
  background: transparent;
}
</style>
