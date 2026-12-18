<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import {
  asRecord,
  asString,
  useUiRenderContext,
} from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

interface VocabEntry {
  key: string;
  term: string;
  phonetic: string;
  pos: string;
  meaningZh: string;
  contrastZh: string;
  example: string;
}

function normalizeEntry(raw: unknown, index: number): VocabEntry | null {
  if (typeof raw === 'string') {
    const term = raw.trim();
    return term
      ? { key: `w${index}`, term, phonetic: '', pos: '', meaningZh: '', contrastZh: '', example: '' }
      : null;
  }
  if (!isPlainObject(raw)) return null;
  const term = asString(raw.term ?? raw.word ?? raw.headword ?? raw.text ?? '').trim();
  if (!term) return null;
  return {
    key: asString(raw.id ?? raw.wordId ?? `${term}_${index}`),
    term,
    phonetic: asString(raw.phonetic ?? raw.ipa ?? raw.pronunciation ?? ''),
    pos: asString(raw.pos ?? raw.partOfSpeech ?? ''),
    meaningZh: asString(raw.meaningZh ?? raw.meaning ?? raw.definitionZh ?? raw.definition ?? ''),
    contrastZh: asString(raw.contrastZh ?? raw.contrast ?? raw.note ?? raw.distinction ?? ''),
    example: asString(raw.example ?? raw.exampleEn ?? raw.exampleSentence ?? raw.sentence ?? ''),
  };
}

const entries = computed<VocabEntry[]>(() => {
  const p = asRecord(props.node.props);
  const raw = p.entries ?? p.words ?? p.items ?? p.cards ?? p.confusables;
  let list: VocabEntry[] = [];
  if (Array.isArray(raw)) {
    list = raw.map((item, index) => normalizeEntry(item, index)).filter((item): item is VocabEntry => Boolean(item));
  }
  if (list.length === 0 && p.term) {
    const single = normalizeEntry(p, 0);
    if (single) list = [single];
  }
  return list;
});

const rawState = computed(() => asRecord(ctx.state[props.node.id]));
const flippedMap = computed<Record<string, boolean>>(() => asRecord(rawState.value.flippedMap ?? rawState.value.flipped) as Record<string, boolean>);
const savedMap = computed<Record<string, boolean>>(() => asRecord(rawState.value.savedMap) as Record<string, boolean>);
const ratingsMap = computed<Record<string, string>>(() => asRecord(rawState.value.ratingsMap) as Record<string, string>);
const pendingKey = computed(() => asString(rawState.value.pendingKey ?? ''));
const statusNote = computed(() => asString(rawState.value.note ?? ''));

function isFlipped(entry: VocabEntry): boolean {
  return flippedMap.value[entry.key] === true;
}

function isSaved(entry: VocabEntry): boolean {
  if (savedMap.value[entry.key] === true) return true;
  if (rawState.value.saved === true && rawState.value.term === entry.term) return true;
  return savedMap.value[entry.key] === false ? false : false;
}

function ratingOf(entry: VocabEntry): string {
  if (typeof ratingsMap.value[entry.key] === 'string') return ratingsMap.value[entry.key] as string;
  if (rawState.value.term === entry.term && typeof rawState.value.rating === 'string') {
    return rawState.value.rating;
  }
  return '';
}

function writeState(patch: Record<string, unknown>): void {
  ctx.updateNodeState(props.node.id, { ...rawState.value, ...patch });
}

function toggleFlip(entry: VocabEntry): void {
  const nextFlipped = { ...flippedMap.value, [entry.key]: !isFlipped(entry) };
  writeState({ flipped: nextFlipped });
  const action = props.node.events?.onFlip;
  if (action && action.kind === 'local_set') {
    void ctx.callAction(props.node.id, action, { entryKey: entry.key, flipped: nextFlipped[entry.key] });
  }
}

function serverFieldsFor(result: Awaited<ReturnType<typeof ctx.callAction>>, nodeId: string): Record<string, unknown> {
  const patch = result.response?.progressPatch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const entry = (patch as Record<string, unknown>)[nodeId];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {};
  const value = (entry as Record<string, unknown>).value;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function toggleSave(entry: VocabEntry): Promise<void> {
  if (ctx.readonly) return;
  const previousSaved = savedMap.value[entry.key];
  const nextSaved = !isSaved(entry);
  const nextMap = { ...savedMap.value, [entry.key]: nextSaved };
  writeState({
    savedMap: nextMap,
    pendingKey: entry.key,
    note: '',
  });
  const payload = {
    term: entry.term,
    entryKey: entry.key,
    saved: nextSaved,
    meaningZh: entry.meaningZh || undefined,
    sentence: entry.example || undefined,
  };
  const action = props.node.events?.onSave ?? props.node.events?.onSaveVocab;
  const result = action
    ? await ctx.callAction(props.node.id, action, payload)
    : await ctx.callAction(
        props.node.id,
        { kind: 'server_deterministic', endpoint: 'save_vocab', payload },
        payload,
      );
  if (result.queued) {
    writeState({
      pendingKey: entry.key,
      note: nextSaved ? '离线已收藏，联网后同步到生词本。' : '离线已取消收藏，联网后同步。',
    });
    return;
  }
  if (!result.ok) {
    // Revert optimistic state when the server refused before any persistence happened.
    writeState({
      savedMap: { ...savedMap.value, [entry.key]: previousSaved as boolean },
      pendingKey: '',
      note: result.error || '收藏失败，请稍后重试。',
    });
    return;
  }
  writeState({
    savedMap: nextMap,
    pendingKey: '',
    note: nextSaved ? `已收藏 ${entry.term}` : `已取消收藏 ${entry.term}`,
    ...serverFieldsFor(result, props.node.id),
  });
}

async function rate(entry: VocabEntry, rating: 'again' | 'hard' | 'good'): Promise<void> {
  if (ctx.readonly) return;
  const nextMap = { ...ratingsMap.value, [entry.key]: rating };
  writeState({
    ratingsMap: nextMap,
    pendingKey: entry.key,
    note: '',
  });
  const payload = { term: entry.term, entryKey: entry.key, rating };
  const action = props.node.events?.onRate ?? props.node.events?.onRateVocab ?? props.node.events?.onGrade;
  const result = action
    ? await ctx.callAction(props.node.id, action, payload)
    : await ctx.callAction(
        props.node.id,
        { kind: 'server_deterministic', endpoint: 'rate_vocab', payload },
        payload,
      );
  if (result.queued) {
    writeState({ pendingKey: entry.key, note: '离线已记录复习评分，联网后同步。' });
    return;
  }
  if (!result.ok) {
    writeState({ pendingKey: '', note: result.error || '评分保存失败，请稍后重试。' });
    return;
  }
  writeState({
    ratingsMap: nextMap,
    pendingKey: '',
    note: `已记录「${entry.term}」的复习评分。`,
    ...serverFieldsFor(result, props.node.id),
  });
}
</script>

<template>
  <div class="ink-ui-block ink-vocab" data-ui-block="VocabStudioBlock" :data-ui-node-id="node.id">
    <p v-if="asString(asRecord(node.props).title ?? asRecord(node.props).note)" class="ink-block-caption">
      {{ asString(asRecord(node.props).title ?? asRecord(node.props).note) }}
    </p>
    <ul class="ink-vocab-list">
      <li
        v-for="entry in entries"
        :key="entry.key"
        class="ink-vocab-card"
        :class="{ 'is-flipped': isFlipped(entry) }"
        data-vocab-card
        :data-vocab-key="entry.key"
      >
        <div class="ink-vocab-front" @click="toggleFlip(entry)">
          <span class="ink-vocab-term" data-vocab-term>{{ entry.term }}</span>
          <span v-if="entry.phonetic" class="ink-vocab-phonetic">{{ entry.phonetic }}</span>
          <span v-if="entry.pos" class="ink-vocab-pos">{{ entry.pos }}</span>
        </div>
        <div v-if="isFlipped(entry)" class="ink-vocab-back" data-vocab-meaning>
          <p v-if="entry.meaningZh" class="ink-vocab-line"><strong>释义</strong>{{ entry.meaningZh }}</p>
          <p v-if="entry.contrastZh" class="ink-vocab-line"><strong>辨析</strong>{{ entry.contrastZh }}</p>
          <p v-if="entry.example" class="ink-vocab-line"><strong>例句</strong>{{ entry.example }}</p>
        </div>
        <div class="ink-vocab-actions">
          <button type="button" class="ink-btn" data-vocab-flip :disabled="ctx.readonly" @click="toggleFlip(entry)">
            {{ isFlipped(entry) ? '收起释义' : '翻转看释义' }}
          </button>
          <button
            type="button"
            class="ink-btn"
            :class="{ 'is-active': isSaved(entry) }"
            data-vocab-save
            :disabled="ctx.readonly || pendingKey === entry.key"
            @click="toggleSave(entry)"
          >
            {{ isSaved(entry) ? '已收藏' : '收藏' }}
          </button>
        </div>
        <div class="ink-vocab-rate" role="group" aria-label="复习评分">
          <button
            type="button"
            class="ink-btn ink-btn-rate again"
            :class="{ 'is-active': ratingOf(entry) === 'again' }"
            data-vocab-rate="again"
            :disabled="ctx.readonly || pendingKey === entry.key"
            @click="rate(entry, 'again')"
          >
            重来
          </button>
          <button
            type="button"
            class="ink-btn ink-btn-rate hard"
            :class="{ 'is-active': ratingOf(entry) === 'hard' }"
            data-vocab-rate="hard"
            :disabled="ctx.readonly || pendingKey === entry.key"
            @click="rate(entry, 'hard')"
          >
            一般
          </button>
          <button
            type="button"
            class="ink-btn ink-btn-rate good"
            :class="{ 'is-active': ratingOf(entry) === 'good' }"
            data-vocab-rate="good"
            :disabled="ctx.readonly || pendingKey === entry.key"
            @click="rate(entry, 'good')"
          >
            记住
          </button>
        </div>
      </li>
    </ul>
    <p v-if="statusNote" class="ink-block-note" role="status" data-vocab-note>{{ statusNote }}</p>
  </div>
</template>
