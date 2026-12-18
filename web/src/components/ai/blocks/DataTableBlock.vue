<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import { asRecord, asString } from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();

interface TableColumn {
  key: string;
  label: string;
}

function normalizeColumns(raw: unknown, rows: unknown[]): TableColumn[] {
  if (Array.isArray(raw) && raw.length) {
    return raw
      .map((item, index) => {
        if (typeof item === 'string') return { key: item, label: item };
        if (!isPlainObject(item)) return null;
        const key = asString(item.key ?? item.field ?? item.id ?? item.name ?? String(index));
        const label = asString(item.label ?? item.title ?? item.header ?? item.name ?? key);
        return { key, label };
      })
      .filter((item): item is TableColumn => Boolean(item));
  }
  const first = rows.find(isPlainObject);
  if (!first) return [];
  return Object.keys(first).map((key) => ({ key, label: key }));
}

function rowValues(rawRow: unknown, columns: TableColumn[]): string[] {
  if (Array.isArray(rawRow)) {
    return columns.map((_, index) => formatCell(rawRow[index]));
  }
  const obj = isPlainObject(rawRow) ? rawRow : {};
  return columns.map((column) => formatCell(obj[column.key]));
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(formatCell).filter(Boolean).join('、');
  return '';
}

const p = computed(() => asRecord(props.node.props));
const rawRows = computed<unknown[]>(() => {
  const raw = p.value.rows ?? p.value.items ?? p.value.data ?? p.value.records;
  return Array.isArray(raw) ? raw : [];
});
const columns = computed<TableColumn[]>(() => normalizeColumns(p.value.columns ?? p.value.headers, rawRows.value));
const rows = computed(() => rawRows.value.map((row) => rowValues(row, columns.value)));
</script>

<template>
  <div class="ink-ui-block ink-datatable" data-ui-block="DataTableBlock" :data-ui-node-id="node.id">
    <h4 v-if="asString(p.title ?? p.caption)" class="ink-block-title">{{ asString(p.title ?? p.caption) }}</h4>
    <div v-if="columns.length && rows.length" class="ink-table-wrap">
      <table class="ink-table" data-data-table>
        <thead>
          <tr>
            <th v-for="column in columns" :key="column.key" scope="col">{{ column.label }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, rowIndex) in rows" :key="rowIndex" data-data-table-row>
            <td
              v-for="(cell, cellIndex) in row"
              :key="cellIndex"
              :data-label="columns[cellIndex]?.label"
            >
              {{ cell }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="ink-block-caption">暂无表格内容。</p>
  </div>
</template>
