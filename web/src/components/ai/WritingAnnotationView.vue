<script setup lang="ts">
import { computed } from 'vue';
import { CheckCircle2, Sparkles } from 'lucide-vue-next';

export interface WritingIssueAnnotation {
  originalSentence: string;
  minimalEdit: string;
  reasonZh: string;
}

const props = withDefaults(
  defineProps<{
    text: string;
    issues: WritingIssueAnnotation[];
    aiStatus: 'verified_llm' | 'fallback_unverified';
    confirmedSource?: 'handwriting_confirmed' | 'typed' | string;
  }>(),
  { confirmedSource: 'typed' },
);

interface TextSegment {
  text: string;
  issueIndex: number | null;
}

const segments = computed<TextSegment[]>(() => {
  const source = props.text ?? '';
  if (!source) return [];
  const ranges: Array<{ start: number; end: number; issueIndex: number }> = [];
  props.issues.forEach((issue, issueIndex) => {
    const needle = (issue.originalSentence ?? '').trim();
    if (!needle) return;
    const start = source.indexOf(needle);
    if (start < 0) return;
    ranges.push({ start, end: start + needle.length, issueIndex });
  });
  ranges.sort((a, b) => a.start - b.start);
  const out: TextSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    if (range.start > cursor) {
      out.push({ text: source.slice(cursor, range.start), issueIndex: null });
    }
    out.push({ text: source.slice(range.start, range.end), issueIndex: range.issueIndex });
    cursor = range.end;
  }
  if (cursor < source.length) out.push({ text: source.slice(cursor), issueIndex: null });
  return out;
});

const unmatchedIssues = computed(() =>
  props.issues
    .map((issue, index) => ({ issue, index }))
    .filter(({ issue }) => {
      const needle = (issue.originalSentence ?? '').trim();
      return !needle || !(props.text ?? '').includes(needle);
    }),
);

const sourceLabel = computed(() =>
  props.confirmedSource === 'handwriting_confirmed'
    ? '基于你对照手写稿手动确认的文本'
    : '基于你手动输入的文本',
);
</script>

<template>
  <section class="writing-annotation" data-writing-ai-layer :data-writing-annotation-status="aiStatus">
    <header class="writing-annotation-head">
      <span class="writing-annotation-title">
        <Sparkles class="writing-annotation-icon" aria-hidden="true" />
        AI 文本批注 · 非手写识别
      </span>
      <span
        class="writing-annotation-badge"
        :class="aiStatus === 'verified_llm' ? 'is-ai' : 'is-fallback'"
      >
        {{ aiStatus === 'verified_llm' ? 'AI 评阅' : '基础批改 · 非模型输出' }}
      </span>
    </header>
    <p class="writing-annotation-note">
      {{ sourceLabel }}；系统不会自动识别手写笔迹，原手写稿单独保留，AI 批注不会改写真实稿件。
    </p>

    <div v-if="text" class="writing-annotation-text paper-serif" data-writing-annotation-text>
      <template v-for="(segment, idx) in segments" :key="idx">
        <mark
          v-if="segment.issueIndex !== null"
          class="writing-annotation-mark"
          :data-writing-annotation-mark="segment.issueIndex"
        >
          {{ segment.text }}
        </mark>
        <span v-else>{{ segment.text }}</span>
      </template>
    </div>

    <ul v-if="issues.length" class="writing-annotation-list">
      <li
        v-for="(issue, idx) in issues"
        :key="idx"
        class="writing-annotation-item"
        :data-writing-annotation-item="idx"
      >
        <div class="writing-annotation-original">原句：{{ issue.originalSentence }}</div>
        <div class="writing-annotation-edit">
          <CheckCircle2 class="writing-annotation-check" aria-hidden="true" />
          建议：{{ issue.minimalEdit }}
        </div>
        <div class="writing-annotation-reason">{{ issue.reasonZh }}</div>
      </li>
    </ul>
    <p v-else class="writing-annotation-empty">本次文本没有可定位的句子级修改建议。</p>

    <div v-if="unmatchedIssues.length" class="writing-annotation-unmatched">
      <div class="writing-annotation-unmatched-title">未在当前文本中精确匹配到的建议</div>
      <ul>
        <li v-for="{ issue, index } in unmatchedIssues" :key="index">
          {{ issue.originalSentence }} → {{ issue.minimalEdit }}
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.writing-annotation {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid var(--ai-bd);
  border-left: 3px solid var(--ai);
  border-radius: 0.65rem;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.78rem;
  line-height: 1.65;
}

.writing-annotation-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
}

.writing-annotation-title {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  color: var(--ai);
  font-weight: 700;
}

.writing-annotation-icon {
  width: 15px;
  height: 15px;
}

.writing-annotation-badge {
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  font-size: 0.68rem;
  font-weight: 600;
}

.writing-annotation-badge.is-ai {
  background: var(--ai-soft);
  color: var(--ai);
}

.writing-annotation-badge.is-fallback {
  background: var(--warn-bg);
  color: var(--warn);
}

.writing-annotation-note {
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.72rem;
}

.writing-annotation-text {
  padding: 0.5rem 0.6rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.45rem;
  background: var(--paper-bg);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 0.86rem;
  line-height: 1.8;
}

.writing-annotation-mark {
  padding: 0 0.05rem;
  border-bottom: 1.5px solid var(--ai);
  background: var(--ai-soft);
  color: inherit;
}

.writing-annotation-list {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.writing-annotation-item {
  padding: 0.4rem 0.5rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.45rem;
  background: var(--paper-bg);
  font-size: 0.75rem;
}

.writing-annotation-original {
  color: var(--paper-muted);
}

.writing-annotation-edit {
  display: flex;
  align-items: flex-start;
  gap: 0.25rem;
  margin-top: 0.15rem;
  font-weight: 600;
  color: var(--paper-ink);
}

.writing-annotation-check {
  width: 14px;
  height: 14px;
  flex: none;
  margin-top: 0.2rem;
  color: var(--correct);
}

.writing-annotation-reason {
  margin-top: 0.15rem;
  color: var(--paper-ink-soft);
}

.writing-annotation-empty {
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.74rem;
}

.writing-annotation-unmatched {
  padding: 0.4rem 0.5rem;
  border: 1px dashed var(--paper-rule);
  border-radius: 0.45rem;
  font-size: 0.72rem;
  color: var(--paper-ink-soft);
}

.writing-annotation-unmatched-title {
  font-weight: 600;
}

.writing-annotation-unmatched ul {
  margin: 0.2rem 0 0;
  padding-left: 1rem;
}
</style>
