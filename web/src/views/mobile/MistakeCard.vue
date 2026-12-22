<script setup lang="ts">
import { computed, ref } from 'vue';
import { BookOpen, Check, Flag, Headphones, Plus, RotateCcw, Sparkles, X } from 'lucide-vue-next';
import { RouterLink, type RouteLocationRaw } from 'vue-router';
import type { MistakeCheckResult, ReviewItem } from '@shared/mobileReview';
import { apiRequest } from '../../api/client';

const props = defineProps<{
  item: ReviewItem;
  selected: string;
  result: MistakeCheckResult | null;
  checking: boolean;
  mastering: boolean;
}>();

const emit = defineEmits<{
  select: [key: string];
  check: [];
  reset: [];
  master: [];
}>();

const contextOpen = ref(false);
const enqueuingVocab = ref(false);
const enqueuedVocabCount = ref<number | null>(null);

const MISTAKE_STOP_WORDS = new Set([
  'about', 'after', 'again', 'against', 'almost', 'already', 'always', 'among', 'another',
  'because', 'before', 'being', 'between', 'could', 'during', 'every', 'first', 'found',
  'great', 'however', 'important', 'including', 'into', 'large', 'later', 'little', 'might',
  'never', 'often', 'other', 'people', 'place', 'point', 'question', 'really', 'right',
  'several', 'should', 'since', 'small', 'something', 'still', 'story', 'study', 'their',
  'there', 'these', 'thing', 'things', 'think', 'those', 'though', 'through', 'today',
  'under', 'until', 'using', 'water', 'where', 'which', 'while', 'without', 'woman', 'world',
  'would', 'years', 'according', 'passage', 'author', 'speaker', 'following', 'learn', 'paragraph',
]);

const extractedKeywords = computed<string[]>(() => {
  const source = `${props.item.stem} ${props.item.context}`;
  const matches = source.match(/[A-Za-z]{5,}/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const low = raw.toLowerCase();
    if (seen.has(low) || MISTAKE_STOP_WORDS.has(low)) continue;
    seen.add(low);
    out.push(low);
    if (out.length >= 6) break;
  }
  return out;
});

async function enqueueMistakeWords() {
  if (!extractedKeywords.value.length || enqueuingVocab.value) return;
  enqueuingVocab.value = true;
  try {
    const res = await apiRequest<{ ok: boolean; count: number }>('/api/vocab/study/enqueue-batch', {
      method: 'POST',
      body: JSON.stringify({ lemmas: extractedKeywords.value }),
    });
    enqueuedVocabCount.value = res.count;
  } catch {
    // ignore transient failure
  } finally {
    enqueuingVocab.value = false;
  }
}

const TYPE_LABELS: Record<string, string> = {
  listen_news: '听力 · 新闻',
  listen_conversation: '听力 · 长对话',
  listen_passage: '听力 · 篇章',
  listen_lecture: '听力 · 讲座',
  cet_reading: '仔细阅读',
  paragraph_match: '段落匹配',
  word_bank: '选词填空',
  headings: '标题匹配',
  cloze: '完形填空',
  netem_reading: '阅读理解',
};

const typeLabel = computed(() => TYPE_LABELS[props.item.type] ?? props.item.type);
const correctOption = computed(() =>
  props.result ? props.item.options.find((option) => option.key === props.result!.correctAnswer) : null,
);
const correctKey = computed(() => props.result?.correctAnswer ?? '');

const originalRoute = computed<RouteLocationRaw | null>(() => {
  const item = props.item;
  if (item.capabilities && !item.capabilities.openOriginal) return null;
  if (item.type.startsWith('listen_') && item.source?.segmentId) {
    return {
      path: '/listening',
      query: { fixture: `${item.paperId}|${item.source.segmentId}`, item: item.itemId },
    };
  }
  if (item.type === 'word_bank') {
    return { path: '/slots', query: { paperId: item.paperId, item: item.itemId } };
  }
  if (item.type === 'paragraph_match' && item.source?.materialId) {
    return {
      path: '/matching',
      query: { fixture: `${item.paperId}|${item.source.materialId}`, item: item.itemId },
    };
  }
  if (item.source?.materialId) {
    return {
      path: '/practice',
      query: { fixture: `${item.paperId}|${item.source.materialId}`, item: item.itemId },
    };
  }
  return null;
});

const intensiveRoute = computed<RouteLocationRaw | null>(() => {
  const item = props.item;
  if (!item.capabilities?.intensive || !item.source?.segmentId) return null;
  return {
    path: '/intensive',
    query: { segment: item.source.segmentId, item: item.itemId },
  };
});

const aiRoute = computed<RouteLocationRaw | null>(() => {
  const item = props.item;
  if (item.capabilities && !item.capabilities.aiHint && !item.capabilities.aiExplain) return null;
  const canExplain = Boolean(props.result || item.capabilities?.aiExplain);
  const prompt = canExplain
    ? `请结合我的作答，解释第 ${item.printedNo} 题为什么错，并指出原文依据。`
    : `请给我第 ${item.printedNo} 题的解题提示，先不要告诉我正确答案。`;
  return {
    path: '/ai',
    query: {
      paperId: item.paperId,
      itemId: item.itemId,
      ...(item.source?.materialId ? { materialId: item.source.materialId } : {}),
      ...(item.source?.segmentId ? { segmentId: item.source.segmentId } : {}),
      ...(item.source?.attemptId ? { attemptId: item.source.attemptId } : {}),
      prompt,
    },
  };
});
const aiLabel = computed(() => (props.result || props.item.capabilities?.aiExplain ? 'AI 讲解' : 'AI 提示'));

function optionClass(key: string) {
  return {
    'is-selected': props.selected === key,
    'is-correct': Boolean(props.result) && correctKey.value === key,
    'is-wrong': Boolean(props.result) && !props.result!.isCorrect && props.selected === key,
  };
}

function choose(key: string) {
  if (props.result || props.checking) return;
  emit('select', key);
}
</script>

<template>
  <article
    class="mistake-card"
    :class="{ 'is-mastered': item.mastered }"
    :data-mistake-item="item.itemId"
    :data-printed-no="item.printedNo"
    :data-unsure="item.unsure ? 'true' : 'false'"
    :data-mastered="item.mastered ? 'true' : 'false'"
  >
    <header class="mistake-card__head">
      <div class="mistake-card__meta">
        <strong>第 {{ item.printedNo }} 题</strong>
        <span class="mistake-card__dot" aria-hidden="true">·</span>
        <span>{{ typeLabel }}</span>
        <template v-if="item.wrongCount">
          <span class="mistake-card__dot" aria-hidden="true">·</span>
          <span>错 {{ item.wrongCount }} 次</span>
        </template>
        <span v-if="item.paperLabel" class="mistake-card__paper">{{ item.paperLabel }}</span>
      </div>
      <div class="mistake-card__badges">
        <span v-if="item.unsure" class="mistake-badge mistake-badge--unsure">
          <Flag class="mistake-badge__icon" aria-hidden="true" />
          存疑
        </span>
        <span v-if="item.mastered" class="mistake-badge mistake-badge--mastered">
          <Check class="mistake-badge__icon" aria-hidden="true" />
          已掌握
        </span>
      </div>
    </header>

    <p class="mistake-card__stem">{{ item.stem }}</p>

    <div class="mistake-card__options" role="group" :aria-label="`第 ${item.printedNo} 题选项`">
      <button
        v-for="option in item.options"
        :key="option.key"
        type="button"
        class="mistake-option"
        :class="optionClass(option.key)"
        :data-option="option.key"
        :aria-pressed="selected === option.key"
        :disabled="checking || Boolean(result)"
        @click="choose(option.key)"
      >
        <span class="mistake-option__key" aria-hidden="true">{{ option.key }}</span>
        <span class="mistake-option__text">{{ option.text }}</span>
      </button>
    </div>

    <div v-if="result" class="mistake-result" role="status" :data-correct="result.isCorrect ? 'true' : 'false'">
      <p class="mistake-result__verdict">
        <Check v-if="result.isCorrect" class="mistake-result__icon" aria-hidden="true" />
        <X v-else class="mistake-result__icon" aria-hidden="true" />
        <span>{{ result.isCorrect ? '回答正确' : '回答错误' }}</span>
        <span class="mistake-result__answer">
          正确答案：<strong>{{ result.correctAnswer }}</strong>
          <template v-if="correctOption"> · {{ correctOption.text }}</template>
        </span>
      </p>
      <div class="mistake-result__explain">
        <h3>解析</h3>
        <p>{{ result.explanation || '暂无解析。' }}</p>
      </div>
    </div>

    <div class="mistake-card__actions">
      <button
        v-if="item.context.trim()"
        type="button"
        class="mistake-btn mistake-btn--ghost"
        :aria-expanded="contextOpen"
        @click="contextOpen = !contextOpen"
      >
        {{ contextOpen ? '收起原文依据' : '展开原文依据' }}
      </button>
      <RouterLink
        v-if="originalRoute"
        :to="originalRoute"
        class="mistake-btn mistake-btn--ghost"
        data-mistake-open-original
      >
        <BookOpen class="mistake-btn__icon" aria-hidden="true" />
        回到原题
      </RouterLink>
      <RouterLink
        v-if="intensiveRoute"
        :to="intensiveRoute"
        class="mistake-btn mistake-btn--ghost"
        data-mistake-open-intensive
      >
        <Headphones class="mistake-btn__icon" aria-hidden="true" />
        进入精听
      </RouterLink>
      <RouterLink
        v-if="aiRoute"
        :to="aiRoute"
        class="mistake-btn mistake-btn--ghost"
        data-mistake-open-ai
      >
        <Sparkles class="mistake-btn__icon" aria-hidden="true" />
        {{ aiLabel }}
      </RouterLink>
      <button
        v-if="!result && item.capabilities?.aiExplain !== false"
        type="button"
        class="mistake-btn mistake-btn--primary"
        :disabled="!selected || checking"
        @click="emit('check')"
      >
        {{ checking ? '核对中…' : '核对答案' }}
      </button>
      <button v-else-if="result" type="button" class="mistake-btn mistake-btn--primary" @click="emit('reset')">
        <RotateCcw class="mistake-btn__icon" aria-hidden="true" />
        重做本题
      </button>
    </div>

    <section v-if="contextOpen" class="mistake-context" aria-label="原文依据">
      <h3>原文依据</h3>
      <blockquote v-if="item.context.trim()">{{ item.context }}</blockquote>
      <p v-else class="mistake-context__empty">暂无原文依据。</p>
    </section>

    <footer class="mistake-card__footer">
      <div v-if="extractedKeywords.length" class="mistake-vocab-link">
        <button
          v-if="enqueuedVocabCount === null"
          type="button"
          class="mistake-btn mistake-btn--ghost"
          :disabled="enqueuingVocab"
          data-mistake-enqueue-vocab
          @click="enqueueMistakeWords"
        >
          <Plus class="mistake-btn__icon" aria-hidden="true" />
          {{ enqueuingVocab ? '加入中…' : `本错题关键词加入背词 (${extractedKeywords.length})` }}
        </button>
        <RouterLink
          v-else
          to="/words/study?from=/mistakes"
          class="mistake-btn mistake-btn--ghost"
        >
          已加入 {{ enqueuedVocabCount }} 词 · 去背词 →
        </RouterLink>
      </div>
      <button
        type="button"
        class="mistake-btn mistake-btn--master"
        :class="{ 'is-mastered': item.mastered }"
        :aria-pressed="item.mastered"
        :disabled="mastering"
        @click="emit('master')"
      >
        <Check v-if="item.mastered" class="mistake-btn__icon" aria-hidden="true" />
        {{ mastering ? '保存中…' : item.mastered ? '仍需复习' : '标为已掌握' }}
      </button>
    </footer>
  </article>
</template>

<style scoped>
.mistake-card {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
  padding: 0.85rem;
  border: 1px solid var(--paper-rule);
  border-radius: 14px;
  background: var(--paper-surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}

.mistake-card.is-mastered {
  background: var(--paper-subtle);
}

.mistake-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem;
  min-width: 0;
}

.mistake-card__meta {
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
  color: var(--paper-muted);
  font-size: 0.78rem;
  line-height: 1.3;
}

.mistake-card__meta strong {
  color: var(--paper-ink);
  font-size: 0.86rem;
}

.mistake-card__dot {
  opacity: 0.6;
}

.mistake-card__paper {
  max-width: 100%;
  overflow-wrap: anywhere;
}

.mistake-card__badges {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.3rem;
}

.mistake-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  padding: 0.12rem 0.42rem;
  border-radius: 999px;
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}

.mistake-badge__icon {
  width: 0.78rem;
  height: 0.78rem;
}

.mistake-badge--unsure {
  background: var(--warn-bg);
  color: var(--warn);
}

.mistake-badge--mastered {
  background: var(--correct-bg);
  color: var(--correct);
}

.mistake-card__stem {
  margin: 0;
  color: var(--paper-ink);
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 0.95rem;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.mistake-card__options {
  display: grid;
  gap: 0.42rem;
  min-width: 0;
}

.mistake-option {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  padding: 0.5rem 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 10px;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.88rem;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mistake-option:disabled {
  cursor: default;
  opacity: 1;
}

.mistake-option.is-selected {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
}

.mistake-option.is-correct {
  border-color: var(--correct-bd);
  background: var(--correct-bg);
  color: var(--correct);
}

.mistake-option.is-wrong {
  border-color: var(--wrong-bd);
  background: var(--wrong-bg);
  color: var(--wrong);
}

.mistake-option__key {
  flex: 0 0 auto;
  min-width: 1.25em;
  text-align: center;
  color: var(--paper-muted);
  font-weight: 700;
}

.mistake-option__text {
  min-width: 0;
  flex: 1 1 auto;
  overflow-wrap: anywhere;
}

.mistake-result {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.65rem;
  border-radius: 10px;
  background: var(--paper-subtle);
  font-size: 0.84rem;
  line-height: 1.5;
}

.mistake-result[data-correct='true'] {
  background: var(--correct-bg);
}

.mistake-result[data-correct='false'] {
  background: var(--wrong-bg);
}

.mistake-result__verdict {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
  font-weight: 600;
}

.mistake-result__icon {
  width: 1rem;
  height: 1rem;
  flex: 0 0 auto;
}

.mistake-result__answer {
  font-weight: 400;
  color: var(--paper-muted);
  overflow-wrap: anywhere;
}

.mistake-result__explain h3,
.mistake-context h3 {
  margin: 0 0 0.25rem;
  font-size: 0.76rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: var(--paper-muted);
}

.mistake-result__explain p,
.mistake-context p {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.mistake-card__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.mistake-btn {
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.28rem;
  padding: 0.45rem 0.85rem;
  border-radius: 10px;
  border: 1px solid var(--paper-rule);
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mistake-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.mistake-btn--ghost {
  flex: 1 1 auto;
}

.mistake-btn--primary {
  flex: 1 1 auto;
  border-color: var(--brand);
  background: var(--brand);
  color: var(--brand-fg);
}

.mistake-btn--primary:disabled {
  background: var(--paper-subtle);
  border-color: var(--paper-rule);
  color: var(--paper-muted);
}

.mistake-btn__icon {
  width: 0.95rem;
  height: 0.95rem;
}

.mistake-context {
  padding: 0.65rem;
  border-radius: 10px;
  background: var(--paper-subtle);
  border: 1px solid var(--paper-rule-soft);
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 0.85rem;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.mistake-context blockquote {
  margin: 0;
  padding-left: 0.55rem;
  border-left: 3px solid var(--evidence-bd);
  background: var(--evidence-bg);
  color: var(--paper-ink);
  white-space: pre-wrap;
}

.mistake-context__empty {
  color: var(--paper-muted);
  font-family: inherit;
}

.mistake-card__footer {
  display: flex;
  justify-content: flex-end;
  padding-top: 0.45rem;
  border-top: 1px dashed var(--paper-rule-soft);
}

.mistake-btn--master {
  width: 100%;
  border-color: var(--paper-rule);
  background: var(--paper-subtle);
}

.mistake-btn--master.is-mastered {
  border-color: var(--correct-bd);
  background: var(--correct-bg);
  color: var(--correct);
}
</style>
