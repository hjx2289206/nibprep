<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import { asRecord, asString } from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();

interface Row {
  phrase: string;
  equivalent: string;
  note: string;
  optionKey: string;
}

function normalizeRow(raw: unknown): Row | null {
  if (!isPlainObject(raw)) return null;
  const phrase = asString(raw.phrase ?? raw.original ?? raw.originalSentence ?? raw.source ?? raw.evidence ?? raw.quote ?? '');
  const equivalent = asString(raw.equivalent ?? raw.paraphrase ?? raw.replacement ?? raw.optionText ?? raw.target ?? '');
  const note = asString(raw.note ?? raw.reasonZh ?? raw.reason ?? raw.trap ?? raw.explanationZh ?? '');
  const optionKey = asString(raw.optionKey ?? raw.key ?? '');
  if (!phrase && !equivalent && !note) return null;
  return { phrase, equivalent, note, optionKey };
}

const rows = computed<Row[]>(() => {
  const p = asRecord(props.node.props);
  const raw = p.items ?? p.rows ?? p.pairs ?? p.entries ?? p.contrasts;
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeRow).filter((row): row is Row => Boolean(row));
});

const title = computed(() => asString(asRecord(props.node.props).title ?? ''));
const note = computed(() => asString(asRecord(props.node.props).note ?? ''));
</script>

<template>
  <div class="ink-ui-block ink-paraphrase" data-ui-block="ParaphraseTableBlock" :data-ui-node-id="node.id">
    <h4 v-if="title" class="ink-block-title">{{ title }}</h4>
    <p v-if="note" class="ink-block-caption">{{ note }}</p>
    <div v-if="rows.length" class="ink-table-wrap">
      <table class="ink-table" data-paraphrase-table>
        <thead>
          <tr>
            <th scope="col">原文表达</th>
            <th scope="col">同义替换 / 选项表达</th>
            <th scope="col">提示</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, index) in rows" :key="index" data-paraphrase-row>
            <td data-label="原文表达">
              <span v-if="row.optionKey" class="ink-option-pill">{{ row.optionKey }}</span>
              {{ row.phrase }}
            </td>
            <td data-label="同义替换">{{ row.equivalent }}</td>
            <td data-label="提示">{{ row.note }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="ink-block-caption">暂无对照内容。</p>
  </div>
</template>
