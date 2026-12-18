<script setup lang="ts">
import { computed } from 'vue';
import {
  buildHighlightSegments,
  type KeywordMatch,
  type LayeredSpan,
  type PassageParagraph,
} from '@shared/textIndex';
import ParagraphLabel from './ParagraphLabel.vue';
import WordTokens from './WordTokens.vue';

interface LookupPayload {
  word: string;
  sentence: string;
  sentenceId?: string;
  anchor: HTMLElement;
}

const props = withDefaults(
  defineProps<{
    paragraphs: PassageParagraph[];
    keywordMatches: KeywordMatch[];
    activeMatchIndex: number;
    evidenceSentenceIds: string[];
    userUnderlines: Record<string, Array<{ start: number; end: number }>>;
    matchMode?: boolean;
    activeAnswer?: string | null;
    assignments?: Record<string, number[]>;
    struckLabels?: Record<string, boolean>;
    matchDisabled?: boolean;
  }>(),
  {
    matchMode: false,
    activeAnswer: null,
    assignments: () => ({}),
    struckLabels: () => ({}),
    matchDisabled: false,
  },
);

const emit = defineEmits<{
  (e: 'lookupWord', payload: LookupPayload): void;
  (e: 'toggleLabel', label: string): void;
}>();

const activeMatch = computed(() =>
  props.activeMatchIndex >= 0 && props.activeMatchIndex < props.keywordMatches.length
    ? props.keywordMatches[props.activeMatchIndex]
    : null,
);

function getSentenceSegments(sentenceId: string, text: string) {
  const spans: LayeredSpan[] = [];

  for (const m of props.keywordMatches) {
    if (m.sentenceId === sentenceId) {
      const isAct =
        activeMatch.value !== null &&
        activeMatch.value.sentenceId === m.sentenceId &&
        activeMatch.value.start === m.start &&
        activeMatch.value.end === m.end;
      spans.push({ start: m.start, end: m.end, layer: 'keyword', active: isAct });
    }
  }

  for (const u of props.userUnderlines[sentenceId] ?? []) {
    spans.push({ start: u.start, end: u.end, layer: 'user' });
  }

  return buildHighlightSegments(text, spans);
}
</script>

<template>
  <div class="passage-view no-native-select">
    <div
      v-for="para in paragraphs"
      :key="para.id"
      :data-paragraph-id="para.id"
      :data-ink-block="`para-${para.id}`"
      class="passage-paragraph"
    >
      <div class="passage-head">
        <ParagraphLabel
          class="passage-label"
          :label="para.label ?? para.id"
          :struck="!!struckLabels[para.label ?? para.id]"
          :selected="matchMode && activeAnswer === (para.label ?? para.id)"
          :assigned-nos="matchMode ? (assignments[para.label ?? para.id] ?? []) : []"
          :interactive="matchMode"
          :disabled="matchMode && matchDisabled"
          @toggle="emit('toggleLabel', para.label ?? para.id)"
        />
      </div>

      <p class="passage-text paper-serif">
        <span
          v-for="sent in para.sentences"
          :key="sent.id"
          :data-sent-id="sent.id"
          class="passage-sentence"
          :class="{
            'evidence-sentence': evidenceSentenceIds.includes(sent.id),
          }"
        >
          <WordTokens
            v-for="(seg, idx) in getSentenceSegments(sent.id, sent.text)"
            :key="`${sent.id}-${idx}`"
            :text="seg.text"
            :sentence="sent.text"
            :sentence-id="sent.id"
            class="passage-segment"
            :class="{
              'kw-hit': seg.hasKeyword,
              'kw-hit-active': seg.isActiveKeyword,
              'user-underline': seg.hasUserUnderline,
            }"
            @word-click="(payload) => emit('lookupWord', payload)"
          />
        </span>
      </p>
    </div>
  </div>
</template>

<style scoped>
.passage-view {
  display: flex;
  flex-direction: column;
  gap: var(--rp-para-gap, 3px);
  width: 100%;
  min-width: 0;
}

.passage-paragraph {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  column-gap: 0.42rem;
  align-items: start;
  min-width: 0;
  color: var(--paper-ink);
}

.passage-head {
  display: flex;
  align-items: center;
  min-height: 1.3rem;
  padding-top: 0.14rem;
  line-height: 1;
}

.passage-text {
  margin: 0;
  font-size: var(--rp-font, 15.5px);
  line-height: var(--rp-line, 1.65);
  letter-spacing: 0;
  overflow-wrap: break-word;
}

.passage-sentence {
  margin-right: 0.27em;
}

.passage-sentence:last-child {
  margin-right: 0;
}

.passage-word {
  cursor: pointer;
  border-radius: 2px;
}

.passage-word:hover {
  background: var(--kw-bg);
}

.passage-sentence.evidence-sentence {
  display: inline;
  margin: 0;
  border-radius: 2px;
  padding: 0 2px 0 4px;
  font-weight: 600;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}
</style>
