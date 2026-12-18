<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import { asRecord, asString, useUiRenderContext } from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

interface SyntaxPart {
  id: string;
  depth: number;
  label: string;
  role: string;
  text: string;
  note: string;
}

function flatten(raw: unknown, depth: number, prefix: string, out: SyntaxPart[]): void {
  if (!Array.isArray(raw)) return;
  raw.forEach((item, index) => {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) out.push({ id: `${prefix}${index}`, depth, label: '', role: '', text, note: '' });
      return;
    }
    if (!isPlainObject(item)) return;
    const id = asString(item.id ?? `${prefix}${index}`, `${prefix}${index}`);
    const label = asString(item.label ?? item.name ?? item.title ?? '');
    const role = asString(item.role ?? item.type ?? item.component ?? item.kind ?? '');
    const text = asString(item.text ?? item.phrase ?? item.content ?? item.value ?? '');
    const note = asString(item.note ?? item.explanation ?? item.explanationZh ?? item.description ?? '');
    if (label || role || text || note) {
      out.push({ id, depth, label, role, text, note });
    }
    if (Array.isArray(item.children)) {
      flatten(item.children, depth + 1, `${id}_`, out);
    }
  });
}

const p = computed(() => asRecord(props.node.props));
const sentence = computed(() =>
  asString(p.value.sentence ?? p.value.text ?? p.value.source ?? p.value.analysis ?? ''),
);
const parts = computed<SyntaxPart[]>(() => {
  const raw = p.value.nodes ?? p.value.tree ?? p.value.components ?? p.value.parts ?? p.value.elements;
  const out: SyntaxPart[] = [];
  flatten(raw, 0, '', out);
  return out;
});

const rawState = computed(() => asRecord(ctx.state[props.node.id]));
const activeId = computed(() => asString(rawState.value.activeId ?? rawState.value.active ?? ''));

const activePart = computed(() => parts.value.find((part) => part.id === activeId.value) ?? null);

const sentenceSegments = computed<Array<{ text: string; match: boolean }>>(() => {
  const text = sentence.value;
  const active = activePart.value;
  if (!text) return [];
  if (!active?.text) return [{ text, match: false }];
  const needle = active.text.trim();
  if (!needle) return [{ text, match: false }];
  const at = text.toLowerCase().indexOf(needle.toLowerCase());
  if (at < 0) return [{ text, match: false }];
  const segments: Array<{ text: string; match: boolean }> = [];
  if (at > 0) segments.push({ text: text.slice(0, at), match: false });
  segments.push({ text: text.slice(at, at + needle.length), match: true });
  if (at + needle.length < text.length) segments.push({ text: text.slice(at + needle.length), match: false });
  return segments;
});

function selectPart(part: SyntaxPart): void {
  const next = activeId.value === part.id ? '' : part.id;
  ctx.updateNodeState(props.node.id, { ...rawState.value, activeId: next });
  const action = props.node.events?.onSelect ?? props.node.events?.onFocus;
  if (action) {
    void ctx.callAction(props.node.id, action, { partId: part.id, activeId: next });
  }
}
</script>

<template>
  <div class="ink-ui-block ink-syntax-tree" data-ui-block="SyntaxTreeBlock" :data-ui-node-id="node.id">
    <p v-if="asString(p.title ?? p.prompt)" class="ink-block-prompt">{{ asString(p.title ?? p.prompt) }}</p>
    <p v-if="sentence" class="ink-syntax-sentence" data-syntax-sentence>
      <template v-for="(segment, index) in sentenceSegments" :key="index">
        <mark v-if="segment.match" class="ink-syntax-mark">{{ segment.text }}</mark>
        <template v-else>{{ segment.text }}</template>
      </template>
    </p>
    <ul v-if="parts.length" class="ink-syntax-parts" data-syntax-tree>
      <li
        v-for="part in parts"
        :key="part.id"
        class="ink-syntax-part"
        :class="{ 'is-active': activeId === part.id }"
        :style="{ marginLeft: `${part.depth * 14}px` }"
      >
        <button
          type="button"
          class="ink-syntax-part-btn"
          data-syntax-part
          :data-syntax-part-id="part.id"
          :aria-pressed="activeId === part.id"
          @click="selectPart(part)"
        >
          <span v-if="part.label || part.role" class="ink-syntax-label">
            {{ part.label || part.role }}
          </span>
          <span class="ink-syntax-text">{{ part.text }}</span>
        </button>
        <p v-if="part.note" class="ink-syntax-note">{{ part.note }}</p>
      </li>
    </ul>
    <p v-if="activePart && !sentence" class="ink-block-note">
      {{ activePart.label || activePart.role }}：{{ activePart.text || activePart.note }}
    </p>
  </div>
</template>
