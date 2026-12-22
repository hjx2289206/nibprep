<script setup lang="ts">
import { computed } from 'vue';
import { BookOpenText } from 'lucide-vue-next';
import WordTokens from './WordTokens.vue';

interface BankBlank {
  id: string;
  no: number;
}

interface BankSegment {
  type: 'text' | 'blank';
  text?: string;
  id?: string;
  no?: number;
}

interface WordEntry {
  key: string;
  label: string;
  text: string;
}

const props = withDefaults(
  defineProps<{
    paragraphs: string[];
    words: string[];
    blanks: BankBlank[];
    answers: Record<string, string>;
    activeId?: string;
    disabled?: boolean;
    /** Post-check state: filling is closed while blanks stay focusable for per-blank review. */
    locked?: boolean;
    correct?: Record<string, string>;
    variant?: 'compact' | 'stacked';
    allowLookup?: boolean;
  }>(),
  {
    activeId: '',
    disabled: false,
    locked: false,
    variant: 'compact',
    allowLookup: false,
  },
);

const emit = defineEmits<{
  (e: 'choose', id: string, key: string): void;
  (e: 'focusBlank', id: string): void;
  (
    e: 'lookupWord',
    payload: { word: string; sentence: string; sentenceId: string; anchor: HTMLElement },
  ): void;
}>();

const MARKER_SOURCE = '_{2,}\\s*(\\d+)\\s*_{2,}';

const blankByNo = computed(() => new Map(props.blanks.map((b) => [b.no, b])));

const parsedParagraphs = computed(() => {
  const placed = new Set<string>();
  const segmentsList = props.paragraphs.map((paragraph) => {
    const segments: BankSegment[] = [];
    const re = new RegExp(MARKER_SOURCE, 'g');
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(paragraph)) !== null) {
      if (match.index > last) segments.push({ type: 'text', text: paragraph.slice(last, match.index) });
      const no = Number(match[1]);
      const blank = blankByNo.value.get(no);
      if (blank) {
        segments.push({ type: 'blank', id: blank.id, no: blank.no });
        placed.add(blank.id);
      } else {
        segments.push({ type: 'text', text: match[0] });
      }
      last = match.index + match[0].length;
    }
    if (last < paragraph.length) segments.push({ type: 'text', text: paragraph.slice(last) });
    return segments;
  });
  return { segmentsList, placed };
});

const unplacedBlanks = computed(() => props.blanks.filter((b) => !parsedParagraphs.value.placed.has(b.id)));

function wordKey(word: string, index: number, seen: Set<string>) {
  const m = /^\s*([A-Za-z])(?:[).、:：\-]|\s)/.exec(word);
  let key = (m ? m[1] : word.trim().charAt(0) || String.fromCharCode(65 + index)).toUpperCase();
  if (seen.has(key)) key = String.fromCharCode(65 + index);
  seen.add(key);
  return key;
}

const wordEntries = computed<WordEntry[]>(() => {
  const seen = new Set<string>();
  return props.words.map((label, index) => {
    const key = wordKey(label, index, seen);
    const stripped = label.replace(/^\s*[A-Za-z](?:\s*[).、:：\-]\s*|\s+)/, '').trim();
    return { key, label, text: stripped || label.trim() };
  });
});

const entryByKey = computed(() => new Map(wordEntries.value.map((entry) => [entry.key, entry])));

function resolveEntry(raw: string | null | undefined): WordEntry | undefined {
  const value = (raw ?? '').trim();
  if (!value) return undefined;
  const upper = value.toUpperCase();
  if (value.length === 1) {
    const byKey = entryByKey.value.get(upper);
    if (byKey) return byKey;
  }
  const lower = value.toLowerCase();
  return wordEntries.value.find(
    (entry) =>
      entry.label.trim().toLowerCase() === lower ||
      entry.text.toLowerCase() === lower ||
      entry.key.toLowerCase() === lower,
  );
}

function displayEntry(entry: WordEntry | undefined, fallback = '') {
  if (!entry) return fallback;
  return `${entry.key}) ${entry.text}`;
}

const usedKeys = computed(() => {
  const keys = new Set<string>();
  for (const raw of Object.values(props.answers)) {
    const entry = resolveEntry(raw);
    if (entry) keys.add(entry.key);
  }
  return keys;
});
const activeKey = computed(() => (props.activeId ? resolveEntry(props.answers[props.activeId])?.key ?? '' : ''));

function chooseWord(key: string) {
  if (props.disabled || props.locked) return;
  const targetId = props.activeId || props.blanks[0]?.id;
  if (!targetId) return;
  emit('choose', targetId, key);
}

function focusBlank(id: string) {
  if (props.disabled) return;
  emit('focusBlank', id);
}

function blankValue(id: string | undefined) {
  return id ? (props.answers[id] ?? '') : '';
}

function blankEntry(id: string | undefined) {
  return resolveEntry(blankValue(id));
}

function blankCorrect(id: string | undefined) {
  return id ? (props.correct?.[id] ?? '') : '';
}

function blankCorrectEntry(id: string | undefined) {
  return resolveEntry(blankCorrect(id));
}

function isBlankCorrect(id: string | undefined) {
  const chosen = blankEntry(id)?.key ?? blankValue(id);
  const expected = blankCorrectEntry(id)?.key ?? blankCorrect(id);
  return !!expected && !!chosen && chosen === expected;
}

function isBlankWrong(id: string | undefined) {
  const expected = blankCorrectEntry(id)?.key ?? blankCorrect(id);
  const chosen = blankEntry(id)?.key ?? blankValue(id);
  return !!expected && !!chosen && chosen !== expected;
}

function blankDisplay(id: string | undefined) {
  return displayEntry(blankEntry(id), blankValue(id));
}

function correctDisplay(id: string | undefined) {
  return displayEntry(blankCorrectEntry(id), blankCorrect(id));
}

/** Continuous sentence context for word lookup: blanks are replaced by their current choices. */
const paragraphSentences = computed(() =>
  parsedParagraphs.value.segmentsList.map((segments) =>
    segments
      .map((seg) => {
        if (seg.type !== 'blank') return seg.text ?? '';
        const chosen = blankEntry(seg.id);
        return chosen ? ` ${chosen.text} ` : ' ______ ';
      })
      .join('')
      .replace(/\s+/g, ' ')
      .trim(),
  ),
);

function handleParagraphWordClick(
  paragraphIndex: number,
  payload: { word: string; sentence: string; sentenceId?: string; anchor: HTMLElement },
) {
  if (!props.allowLookup || props.disabled) return;
  emit('lookupWord', {
    word: payload.word,
    sentence: payload.sentence || paragraphSentences.value[paragraphIndex] || '',
    sentenceId: payload.sentenceId || `slot-para-${paragraphIndex}`,
    anchor: payload.anchor,
  });
}

function handleBankLookup(entry: WordEntry, event: MouseEvent) {
  if (!props.allowLookup || props.disabled) return;
  const anchor =
    event.currentTarget instanceof HTMLElement
      ? event.currentTarget
      : (event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('.paper-word') : null) ?? undefined;
  if (!anchor) return;
  const lower = entry.text.toLowerCase();
  const sentence =
    paragraphSentences.value.find((text) => text.toLowerCase().includes(lower)) ||
    paragraphSentences.value[0] ||
    entry.text;
  emit('lookupWord', {
    word: entry.text,
    sentence,
    sentenceId: `slot-bank-${entry.key}`,
    anchor,
  });
}
</script>

<template>
  <div class="paper-bank paper-serif" :class="{ 'paper-bank--stacked': variant === 'stacked' }">
    <div class="paper-bank-grid">
      <div class="paper-bank-side">
        <div class="paper-bank-side-title">
          <BookOpenText v-if="variant === 'stacked'" class="paper-bank-side-icon" aria-hidden="true" />
          {{ variant === 'stacked' ? '词库 A–O' : '词表' }}
        </div>
        <div class="paper-word-bank" role="group" aria-label="词表">
          <div
            v-for="entry in wordEntries"
            :key="entry.key"
            class="paper-word"
            :class="{ 'is-used': usedKeys.has(entry.key), 'is-picked': activeKey === entry.key }"
            :data-word-key="entry.key"
          >
            <button
              type="button"
              class="paper-word-choose"
              data-paper-interactive
              :aria-label="`${entry.key}) ${entry.text}`"
              :disabled="disabled || locked"
              @click="chooseWord(entry.key)"
            >
              <span class="paper-word-key">{{ entry.key }})</span>
              <span class="paper-word-label">{{ entry.text }}</span>
            </button>
            <button
              v-if="allowLookup"
              type="button"
              class="paper-word-lookup"
              data-paper-interactive
              :aria-label="`查词 ${entry.text}`"
              :disabled="disabled"
              @click.stop="handleBankLookup(entry, $event)"
            >
              <BookOpenText aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      <div class="paper-text paper-bank-passage">
        <p
          v-for="(segments, pIndex) in parsedParagraphs.segmentsList"
          :key="pIndex"
          class="paper-bank-paragraph"
        >
          <template v-for="(seg, sIndex) in segments" :key="`${pIndex}-${sIndex}`">
            <template v-if="seg.type === 'blank'">
              <button
                type="button"
                class="paper-blank"
                :class="{
                  'is-active': activeId === seg.id,
                  'is-answered': !!blankValue(seg.id),
                  'is-correct': isBlankCorrect(seg.id),
                  'is-wrong': isBlankWrong(seg.id),
                }"
                :aria-label="`第 ${seg.no} 题`"
                :aria-current="activeId === seg.id ? 'true' : undefined"
                :disabled="disabled"
                @click="focusBlank(seg.id || '')"
              >
                <template v-if="blankCorrect(seg.id)">
                  <span v-if="isBlankWrong(seg.id)" class="paper-blank-chosen">{{ blankDisplay(seg.id) }}</span>
                  <span class="paper-redpen">{{ correctDisplay(seg.id) }}</span>
                </template>
                <template v-else-if="blankValue(seg.id)">
                  <span class="paper-blank-no">{{ seg.no }}.</span>
                  {{ blankDisplay(seg.id) }}
                </template>
                <template v-else>___{{ seg.no }}___</template>
              </button>
              <slot
                v-if="$slots['blank-action']"
                name="blank-action"
                :id="seg.id || ''"
                :no="seg.no ?? 0"
              />
            </template>
            <WordTokens
              v-else
              tag="span"
              :text="seg.text ?? ''"
              :sentence="paragraphSentences[pIndex]"
              :sentence-id="`slot-para-${pIndex}`"
              :interactive="allowLookup"
              :disabled="disabled"
              @word-click="(payload) => handleParagraphWordClick(pIndex, payload)"
            />
          </template>
        </p>

        <div v-if="unplacedBlanks.length" class="paper-blank-strip">
          <template v-for="blank in unplacedBlanks" :key="blank.id">
            <button
              type="button"
              class="paper-blank"
              :class="{
                'is-active': activeId === blank.id,
                'is-answered': !!blankValue(blank.id),
                'is-correct': isBlankCorrect(blank.id),
                'is-wrong': isBlankWrong(blank.id),
              }"
              :aria-label="`第 ${blank.no} 题`"
              :aria-current="activeId === blank.id ? 'true' : undefined"
              :disabled="disabled"
              @click="focusBlank(blank.id)"
            >
              <template v-if="blankCorrect(blank.id)">
                <span v-if="isBlankWrong(blank.id)" class="paper-blank-chosen">{{ blankDisplay(blank.id) }}</span>
                <span class="paper-redpen">{{ correctDisplay(blank.id) }}</span>
              </template>
              <template v-else-if="blankValue(blank.id)">
                <span class="paper-blank-no">{{ blank.no }}.</span>
                {{ blankDisplay(blank.id) }}
              </template>
              <template v-else>___{{ blank.no }}___</template>
            </button>
            <slot
              v-if="$slots['blank-action']"
              name="blank-action"
              :id="blank.id"
              :no="blank.no"
            />
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.paper-bank {
  min-width: 0;
  color: var(--paper-ink, #1d1b18);
}
.paper-bank-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.65fr) minmax(210px, 0.9fr);
  grid-template-areas: 'passage side';
  gap: 0.4rem 1.1rem;
  align-items: start;
}
.paper-bank-side {
  grid-area: side;
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  min-width: 0;
  margin-top: 0;
  padding-top: 0;
  border-top: 0;
}
.paper-bank-passage {
  grid-area: passage;
  min-width: 0;
  font-size: clamp(0.9rem, 0.84rem + 0.28vw, 0.98rem);
  line-height: 1.5;
}
.paper-bank-passage :deep(.word-token) {
  color: inherit;
}
.paper-bank-paragraph {
  margin: 0 0 0.45rem;
  font-size: inherit;
  line-height: 1.5;
  color: var(--paper-ink, #1d1b18);
  overflow-wrap: anywhere;
}
.paper-bank-paragraph:last-child {
  margin-bottom: 0;
}
.paper-blank {
  display: inline-block;
  height: auto;
  min-width: 0 !important;
  min-height: 0 !important;
  margin: 0 0.06rem;
  padding: 0.05rem 0.22rem;
  border: 0;
  border-bottom: 1.25px solid var(--select-bd, #b8ad9b);
  border-radius: 2px 2px 0 0;
  background: transparent;
  font: inherit;
  line-height: 1.25;
  color: var(--paper-ink);
  vertical-align: baseline;
  white-space: nowrap;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.paper-blank:hover:not(:disabled) {
  background: var(--select-bg);
}
.paper-blank.is-active {
  background: var(--select-bg);
  color: var(--select-fg);
  box-shadow: inset 0 -1.5px 0 var(--select-bd);
}
.paper-blank.is-answered {
  font-weight: 600;
}
.paper-blank.is-correct {
  border-bottom-color: var(--correct, #15803d);
  color: var(--correct, #15803d);
}
.paper-blank.is-wrong {
  border-bottom-style: dashed;
  border-bottom-color: var(--wrong, #b91c1c);
}
.paper-blank:disabled {
  opacity: 1;
  cursor: default;
}
.paper-blank-no {
  margin-right: 0.12rem;
  font-size: 0.82em;
  font-weight: 600;
  opacity: 0.72;
}
.paper-blank-chosen {
  margin-right: 0.24rem;
  color: var(--paper-muted);
  font-weight: 400;
  text-decoration: line-through;
}
.paper-redpen {
  color: var(--wrong, #b91c1c);
  font-weight: 600;
}
.paper-blank.is-correct .paper-redpen {
  color: var(--correct, #15803d);
}
.paper-blank-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem 0.9rem;
  padding-top: 0.35rem;
}
.paper-bank-side-title {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  margin: 0;
  padding-top: 0.3rem;
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 0.64rem;
  font-weight: 700;
  line-height: 1.2;
  letter-spacing: 0.08em;
  color: var(--paper-muted);
  white-space: nowrap;
}
.paper-bank-side-icon {
  width: 0.85rem;
  height: 0.85rem;
}
.paper-word-bank {
  flex: 1 1 auto;
  min-width: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 6.9rem), 1fr));
  gap: 0.08rem 0.55rem;
  font-size: clamp(0.8rem, 0.76rem + 0.22vw, 0.9rem);
}
.paper-word {
  display: flex;
  align-items: center;
  min-width: 0;
  min-height: 1.7rem;
  border-bottom: 1px solid var(--paper-rule, #d8d0c1);
  border-radius: 2px;
  background: transparent;
  font: inherit;
  line-height: 1.25;
  color: var(--paper-ink, #1d1b18);
}
.paper-word:hover .paper-word-choose {
  color: var(--paper-ink);
}
.paper-word-choose {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 0.28rem;
  min-height: inherit;
  height: auto;
  padding: 0.06rem 0.22rem;
  border: 0;
  border-radius: 2px;
  background: transparent;
  font: inherit;
  line-height: inherit;
  color: inherit;
  text-align: left;
  overflow-wrap: anywhere;
}
.paper-word-choose:hover:not(:disabled) {
  background: var(--select-bg);
}
.paper-word-choose:disabled {
  opacity: 1;
  cursor: default;
}
.paper-word-key {
  flex: 0 0 auto;
  font-weight: 600;
  color: var(--paper-muted, #6f675b);
}
.paper-word-label {
  min-width: 0;
  overflow-wrap: anywhere;
}
.paper-word.is-picked {
  background: var(--select-bg);
  box-shadow: inset 0 0 0 1px var(--select-bd);
}
.paper-word.is-picked .paper-word-key,
.paper-word.is-picked .paper-word-label {
  color: var(--select-fg);
}
.paper-word.is-used .paper-word-key {
  color: var(--paper-muted, #6f675b);
}
.paper-word.is-used .paper-word-label {
  position: relative;
  color: var(--paper-muted, #6f675b);
  opacity: 0.86;
}
.paper-word.is-used .paper-word-label::after {
  content: '';
  position: absolute;
  left: -3%;
  right: -3%;
  top: 52%;
  height: 1.5px;
  border-radius: 2px;
  background: var(--wrong, #b91c1c);
  opacity: 0.78;
  transform: rotate(-2.4deg);
  pointer-events: none;
}
.paper-word-lookup {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.55rem;
  height: 1.55rem;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--paper-muted, #6f675b);
}
.paper-word-lookup svg {
  width: 0.82rem;
  height: 0.82rem;
}
.paper-word-lookup:hover:not(:disabled) {
  background: var(--ai-soft, #f4f1ff);
  color: var(--ai, #5b4bc4);
}

/* Stacked real-paper layout (cloze practice): A–O bank on top, continuous passage below. */
.paper-bank--stacked .paper-bank-grid {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.65rem;
}
.paper-bank--stacked .paper-bank-side {
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: 0.5rem 0.65rem 0.55rem;
  border: 1px solid var(--paper-rule, #d8d0c1);
  border-radius: 4px;
  background: var(--paper-surface, #fffdf8);
}
.paper-bank--stacked .paper-bank-side-title {
  padding-top: 0;
  margin-bottom: 0.25rem;
  font-size: 0.66rem;
}
.paper-bank--stacked .paper-word-bank {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.06rem 0.9rem;
  font-size: clamp(0.82rem, 0.78rem + 0.18vw, 0.92rem);
}
.paper-bank--stacked .paper-word {
  min-height: 1.85rem;
}
.paper-bank--stacked .paper-word-choose {
  padding: 0.08rem 0.25rem;
}
.paper-bank--stacked .paper-word-choose:focus-visible {
  outline: 2px solid var(--ai, #5b4bc4);
  outline-offset: 1px;
}
.paper-bank--stacked .paper-bank-passage {
  font-size: clamp(0.95rem, 0.89rem + 0.3vw, 1.05rem);
  line-height: 1.72;
}
.paper-bank--stacked .paper-bank-paragraph {
  line-height: 1.72;
  margin-bottom: 0.55rem;
}
.paper-bank--stacked .paper-blank {
  min-width: 4.3em;
  text-align: left;
  line-height: 1.5;
}
.paper-bank--stacked .paper-blank[aria-label] {
  padding-inline: 0.28rem;
}
.paper-bank--stacked .paper-blank.is-correct {
  background: rgba(21, 128, 61, 0.08);
}
.paper-bank--stacked .paper-blank.is-wrong {
  background: rgba(185, 28, 28, 0.07);
}
@media (max-width: 860px) {
  .paper-bank:not(.paper-bank--stacked) .paper-bank-grid {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas: 'passage' 'side';
  }
  .paper-bank--stacked .paper-word-bank {
    gap: 0.04rem 0.55rem;
  }
}
@media (max-width: 640px) {
  .paper-bank--stacked .paper-bank-side {
    padding: 0.45rem 0.45rem 0.5rem;
  }
  .paper-bank--stacked .paper-word-bank {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.12rem 0.35rem;
    font-size: 0.78rem;
  }
}
</style>
