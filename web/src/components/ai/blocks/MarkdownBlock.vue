<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import { asRecord, asString } from '../workspaceContext';
import { renderSafeMarkdown } from '../safeMarkdown';

const props = defineProps<{ node: UiNode }>();

const p = computed(() => asRecord(props.node.props));
const title = computed(() => asString(p.value.title ?? p.value.heading ?? ''));
const source = computed(() =>
  asString(p.value.content ?? p.value.markdown ?? p.value.text ?? p.value.body ?? ''),
);
const html = computed(() => renderSafeMarkdown(source.value));
</script>

<template>
  <div class="ink-ui-block ink-markdown-block" data-ui-block="MarkdownBlock" :data-ui-node-id="node.id">
    <h4 v-if="title" class="ink-block-title">{{ title }}</h4>
    <div class="ink-markdown" v-html="html"></div>
  </div>
</template>
