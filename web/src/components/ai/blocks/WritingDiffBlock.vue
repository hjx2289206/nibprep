<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode, WritingDiffItem, WritingDiffModel } from '@shared/ai/uiDocument';
import {
  asRecord,
  asString,
  serverPatchFor,
  useOptionalUiRenderContext,
} from '../workspaceContext';
import WritingDiffContent from '../WritingDiffContent.vue';
import { isPlainObject } from '../guards';

const props = withDefaults(
  defineProps<{
    node?: UiNode;
    model?: WritingDiffModel;
  }>(),
  {
    node: undefined,
    model: undefined,
  },
);
const ctx = useOptionalUiRenderContext();

function modelFromNode(node: UiNode | undefined): WritingDiffModel {
  const p = asRecord(node?.props);
  const raw = p.items ?? p.diffs ?? p.edits ?? p.changes;
  const items: WritingDiffItem[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isPlainObject(entry)) continue;
      const original = asString(entry.original ?? entry.before ?? entry.draft ?? entry.source ?? '');
      const improved = asString(entry.improved ?? entry.after ?? entry.revised ?? entry.suggestion ?? '');
      if (!original && !improved) continue;
      items.push({
        original,
        improved,
        minimalEdit: asString(entry.minimalEdit ?? entry.edit ?? entry.rewrite ?? ''),
        reasonZh: asString(entry.reasonZh ?? entry.reason ?? entry.note ?? entry.explanationZh ?? ''),
      });
    }
  }
  return {
    kind: 'writing_diff',
    title: asString(p.title) || undefined,
    task: asString(p.task) || undefined,
    note: asString(p.note) || undefined,
    items,
  };
}

const model = computed<WritingDiffModel>(() => props.model ?? modelFromNode(props.node));
const rawState = computed(() => (props.node && ctx ? asRecord(ctx.state[props.node.id]) : {}));
const accepted = computed<number[]>(() => {
  const raw = rawState.value.accepted;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is number => typeof item === 'number' && Number.isInteger(item));
});
const pendingIndex = computed(() => (typeof rawState.value.pendingIndex === 'number' ? rawState.value.pendingIndex : -1));
const note = computed(() => asString(rawState.value.note ?? ''));
const draftText = computed(() => asString(rawState.value.draftText ?? rawState.value.acceptedText ?? ''));
const interactive = computed(() => Boolean(ctx && props.node));

function isAccepted(index: number): boolean {
  return accepted.value.includes(index);
}

function writeState(patch: Record<string, unknown>): void {
  if (!ctx || !props.node) return;
  ctx.updateNodeState(props.node.id, { ...rawState.value, ...patch });
}

async function accept(item: WritingDiffItem, index: number): Promise<void> {
  if (!ctx || !props.node || ctx.readonly) return;
  const previousAccepted = [...accepted.value];
  const nextAccepted = accepted.value.includes(index)
    ? accepted.value.filter((entry) => entry !== index)
    : [...accepted.value, index].sort((a, b) => a - b);
  writeState({ accepted: nextAccepted, pendingIndex: index, note: '' });
  const payload = {
    index,
    original: item.original,
    improved: item.improved,
    minimalEdit: item.minimalEdit ?? '',
    accepted: nextAccepted,
  };
  const action = props.node.events?.onAccept ?? props.node.events?.onAcceptEdit ?? props.node.events?.onApply;
  const result = action
    ? await ctx.callAction(props.node.id, action, payload)
    : await ctx.callAction(
        props.node.id,
        { kind: 'server_deterministic', endpoint: 'accept_writing_edit', payload },
        payload,
      );
  if (result.queued) {
    writeState({ pendingIndex: -1, note: '离线已记录修改接受状态，联网后写入二稿草稿。' });
    return;
  }
  if (!result.ok) {
    writeState({ accepted: previousAccepted, pendingIndex: -1, note: result.error || '接受修改失败，请稍后重试。' });
    return;
  }
  if (serverPatchFor(result, props.node.id)) return;
  const graded = asRecord(result.response?.gradedResult);
  const nextDraft = asString(graded.draftText ?? graded.acceptedText ?? graded.draft ?? graded.text ?? '');
  writeState({
    pendingIndex: -1,
    note: index >= 0 && nextAccepted.includes(index) ? '已接受这条修改并写入二稿草稿。' : '已更新修改选择。',
    ...(nextDraft ? { draftText: nextDraft } : {}),
  });
}
</script>

<template>
  <div class="ink-ui-block ink-writing-diff" data-ui-block="WritingDiffBlock" :data-ui-node-id="node?.id">
    <WritingDiffContent
      :model="model"
      :accepted="accepted"
      :pending-index="pendingIndex"
      :readonly="!interactive || !ctx || ctx.readonly"
    >
      <template v-if="interactive && ctx && !ctx.readonly" #actions="{ item, index }">
        <button
          type="button"
          class="ink-btn"
          :class="{ 'ink-btn-primary': isAccepted(index) }"
          data-writing-accept
          :disabled="Boolean(ctx?.readonly) || pendingIndex === index"
          @click="accept(item, index)"
        >
          {{ isAccepted(index) ? '已接受 · 点击取消' : '接受此修改' }}
        </button>
      </template>
    </WritingDiffContent>
    <p v-if="draftText" class="ink-diff-draft" data-writing-draft>{{ draftText }}</p>
    <p v-if="note" class="ink-block-note" role="status" data-writing-diff-note>{{ note }}</p>
  </div>
</template>
