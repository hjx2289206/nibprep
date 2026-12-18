<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import { asNumber, asRecord, asString } from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();

interface Metric {
  label: string;
  valueText: string;
  percent: number;
  note: string;
  sampleLabel: string;
  tone: string;
}

function sampleLabel(raw: unknown): string {
  switch (asString(raw)) {
    case 'no_sample':
      return '暂无样本';
    case 'insufficient':
      return '样本不足';
    case 'preliminary':
    case 'low':
      return '置信度较低';
    case 'medium':
      return '置信度中等';
    case 'stable':
    case 'high':
      return '置信度较高';
    default:
      return '';
  }
}

function normalizeMetric(raw: unknown): Metric | null {
  if (!isPlainObject(raw)) return null;
  const label = asString(raw.label ?? raw.name ?? raw.title ?? '').trim();
  if (!label) return null;
  const max = asNumber(raw.max, 0);
  const value = raw.value;
  let percent = 0;
  if (typeof raw.rate === 'number' && Number.isFinite(raw.rate)) {
    percent = Math.max(0, Math.min(100, raw.rate * 100));
  } else if (typeof raw.percent === 'number' && Number.isFinite(raw.percent)) {
    percent = Math.max(0, Math.min(100, raw.percent));
  } else if (typeof value === 'number' && max > 0) {
    percent = Math.max(0, Math.min(100, (value / max) * 100));
  } else if (typeof raw.ratio === 'number' && Number.isFinite(raw.ratio)) {
    percent = Math.max(0, Math.min(100, raw.ratio * 100));
  }
  const valueText =
    typeof raw.valueText === 'string'
      ? raw.valueText
      : typeof value === 'number' && max > 0
        ? `${Math.round(value * 10) / 10} / ${max}`
        : value !== undefined && value !== null
          ? asString(value)
          : `${Math.round(percent)}%`;
  return {
    label,
    valueText,
    percent: Math.round(percent * 10) / 10,
    note: asString(raw.note ?? raw.hint ?? raw.summary ?? ''),
    sampleLabel: sampleLabel(raw.sampleLevel ?? raw.sample ?? raw.confidence),
    tone: asString(raw.tone ?? raw.variant ?? ''),
  };
}

const metrics = computed<Metric[]>(() => {
  const p = asRecord(props.node.props);
  const raw = p.items ?? p.metrics ?? p.bars ?? p.dims ?? p.rows;
  let list: Metric[] = [];
  if (Array.isArray(raw)) {
    list = raw.map(normalizeMetric).filter((item): item is Metric => Boolean(item));
  }
  if (list.length === 0) {
    const single = normalizeMetric({ ...p, sampleLevel: p.sampleLevel ?? p.confidence });
    if (single) list = [single];
  }
  return list;
});
</script>

<template>
  <div class="ink-ui-block ink-metric" data-ui-block="MetricBarBlock" :data-ui-node-id="node.id">
    <h4 v-if="asString(asRecord(node.props).title)" class="ink-block-title">
      {{ asString(asRecord(node.props).title) }}
    </h4>
    <div v-for="(metric, index) in metrics" :key="index" class="ink-metric-row" data-metric-bar>
      <div class="ink-metric-head">
        <span class="ink-metric-label">{{ metric.label }}</span>
        <span class="ink-metric-value">{{ metric.valueText }}</span>
      </div>
      <div
        class="ink-metric-track"
        role="progressbar"
        :aria-valuenow="metric.percent"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-label="metric.label"
      >
        <span class="ink-metric-fill" :class="metric.tone ? `tone-${metric.tone}` : ''" :style="{ width: `${metric.percent}%` }"></span>
      </div>
      <div v-if="metric.note || metric.sampleLabel" class="ink-metric-foot">
        <span v-if="metric.sampleLabel" class="ink-metric-sample">{{ metric.sampleLabel }}</span>
        <span v-if="metric.note" class="ink-metric-note">{{ metric.note }}</span>
      </div>
    </div>
    <p v-if="metrics.length === 0" class="ink-block-caption">暂无指标数据。</p>
  </div>
</template>
