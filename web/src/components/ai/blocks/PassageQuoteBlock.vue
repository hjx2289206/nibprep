<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import { asRecord, asString, useUiRenderContext } from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

const p = computed(() => asRecord(props.node.props));
const title = computed(() => asString(p.value.title ?? p.value.label ?? ''));
const quote = computed(() =>
  asString(p.value.quote ?? p.value.text ?? p.value.passage ?? p.value.paragraph ?? p.value.sentence ?? p.value.content ?? ''),
);
const source = computed(() => asString(p.value.source ?? p.value.sourceNote ?? p.value.citation ?? ''));
const itemId = computed(() => asString(p.value.itemId ?? ''));
const paperId = computed(() => asString(p.value.paperId ?? ''));
const sentenceId = computed(() => asString(p.value.sentenceId ?? ''));
const optionKey = computed(() => asString(p.value.optionKey ?? ''));

interface QuoteItem {
  key: string;
  evidence: string;
  quote: string;
  phrase: string;
  equivalent: string;
  optionKey: string;
  optionText: string;
  note: string;
}

function pick(raw: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = asString(raw[key]).trim();
    if (value) return value;
  }
  return '';
}

const items = computed<QuoteItem[]>(() => {
  const raw = p.value.items;
  if (!Array.isArray(raw)) return [];
  const out: QuoteItem[] = [];
  raw.forEach((entry, index) => {
    if (!isPlainObject(entry)) return;
    const evidence = pick(entry, ['evidence', 'quote']);
    const quoteText = pick(entry, ['quote']);
    const phrase = pick(entry, ['phrase']);
    const equivalent = pick(entry, ['equivalent']);
    const optionKeyText = pick(entry, ['optionKey']);
    const optionText = pick(entry, ['optionText']);
    const note = pick(entry, ['note', 'reasonZh']);
    if (!evidence && !quoteText && !phrase && !equivalent && !optionKeyText && !optionText && !note) return;
    out.push({
      key: `q${index}`,
      evidence,
      quote: quoteText,
      phrase,
      equivalent,
      optionKey: optionKeyText,
      optionText,
      note,
    });
  });
  return out;
});

const provenance = computed(() => {
  const explicit = asString(p.value.provenanceLabel ?? '');
  if (explicit) return explicit;
  switch (props.node.provenance) {
    case 'official_verbatim':
      return '官方原文';
    case 'human_reviewed_guidance':
      return '人工复核解析';
    case 'system_draft_guidance':
      return '系统编写解析 · 未经复核';
    case 'ai_generated':
      return 'AI 生成 · 非官方内容';
    default:
      return '';
  }
});

async function openInPaper(): Promise<void> {
  if (!itemId.value && !paperId.value) return;
  const action = props.node.events?.onOpenPaper ?? props.node.events?.onOpen ?? props.node.events?.openPaper;
  if (action) {
    await ctx.callAction(props.node.id, action, {
      itemId: itemId.value || undefined,
      paperId: paperId.value || undefined,
      sentenceId: sentenceId.value || undefined,
      optionKey: optionKey.value || undefined,
    });
    return;
  }
  if (ctx.bus?.navigate) {
    ctx.bus.navigate('open_paper_scene', {
      ...(itemId.value ? { itemId: itemId.value } : {}),
      ...(paperId.value ? { paperId: paperId.value } : {}),
      ...(sentenceId.value ? { sentenceId: sentenceId.value } : {}),
      ...(optionKey.value ? { optionKey: optionKey.value } : {}),
    });
    return;
  }
  ctx.notify('请在对应真卷中查看该句。');
}
</script>

<template>
  <div class="ink-ui-block ink-passage-quote" data-ui-block="PassageQuoteBlock" :data-ui-node-id="node.id">
    <div class="ink-quote-head">
      <span v-if="title" class="ink-quote-title">{{ title }}</span>
      <span v-if="provenance" class="ink-quote-provenance">{{ provenance }}</span>
    </div>
    <blockquote v-if="quote" class="ink-quote-text" data-passage-quote>
      {{ quote }}
    </blockquote>
    <ul v-if="items.length" class="ink-quote-items">
      <li v-for="item in items" :key="item.key" class="ink-quote-item" data-passage-item>
        <p v-if="item.evidence" class="ink-quote-evidence" data-passage-quote>{{ item.evidence }}</p>
        <p v-if="item.phrase || item.equivalent" class="ink-quote-paraphrase">
          <span v-if="item.phrase">{{ item.phrase }}</span>
          <span v-if="item.phrase && item.equivalent" class="ink-quote-arrow" aria-hidden="true">→</span>
          <span v-if="item.equivalent">{{ item.equivalent }}</span>
        </p>
        <p v-if="item.optionKey || item.optionText" class="ink-quote-option">
          <span v-if="item.optionKey" class="ink-option-pill">{{ item.optionKey }}</span>
          {{ item.optionText }}
        </p>
        <p v-if="item.note" class="ink-quote-note">{{ item.note }}</p>
      </li>
    </ul>
    <div v-if="source || itemId || paperId" class="ink-quote-foot">
      <span v-if="source" class="ink-quote-source">{{ source }}</span>
      <button
        v-if="itemId || paperId"
        type="button"
        class="ink-btn ink-btn-mini"
        data-passage-open-paper
        @click="openInPaper"
      >
        在真卷中查看
      </button>
    </div>
  </div>
</template>
