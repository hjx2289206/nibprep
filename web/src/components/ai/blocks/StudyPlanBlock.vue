<script setup lang="ts">
import { computed } from 'vue';
import type { UiNode } from '@shared/ai/uiDocument';
import {
  asRecord,
  asString,
  asStringArray,
  serverPatchFor,
  useUiRenderContext,
} from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();

interface PlanTask {
  key: string;
  title: string;
  estimatedMinutes: number;
  actions: string[];
  successCriteria: string;
}

function normalizeTask(raw: unknown, index: number): PlanTask | null {
  if (typeof raw === 'string') {
    const title = raw.trim();
    return title ? { key: `task_${index}`, title, estimatedMinutes: 0, actions: [], successCriteria: '' } : null;
  }
  if (!isPlainObject(raw)) return null;
  const title = asString(raw.title ?? raw.name ?? raw.task ?? raw.label ?? '').trim();
  if (!title) return null;
  const minutes = raw.estimatedMinutes ?? raw.minutes ?? raw.durationMinutes ?? raw.duration;
  return {
    key: asString(raw.id ?? raw.taskId ?? `task_${index}`, `task_${index}`),
    title,
    estimatedMinutes: typeof minutes === 'number' && Number.isFinite(minutes) ? minutes : Number(minutes) || 0,
    actions: asStringArray(raw.actions ?? raw.steps ?? raw.items),
    successCriteria: asString(raw.successCriteria ?? raw.criteria ?? raw.doneWhen ?? ''),
  };
}

const tasks = computed<PlanTask[]>(() => {
  const p = asRecord(props.node.props);
  const raw = p.tasks ?? p.items ?? p.plan ?? p.steps;
  if (!Array.isArray(raw)) return [];
  return raw.map((item, index) => normalizeTask(item, index)).filter((item): item is PlanTask => Boolean(item));
});

const rawState = computed(() => asRecord(ctx.state[props.node.id]));
const doneMap = computed<Record<string, boolean>>(() => {
  const rawDone = rawState.value.done;
  if (Array.isArray(rawDone)) {
    const out: Record<string, boolean> = {};
    for (const entry of rawDone) {
      if (typeof entry === 'string') out[entry] = true;
      else if (typeof entry === 'number') out[tasks.value[entry]?.key ?? `task_${entry}`] = true;
    }
    return out;
  }
  return asRecord(rawDone) as Record<string, boolean>;
});
const confirmed = computed(
  () => rawState.value.confirmed === true || rawState.value.applied === true || rawState.value.accepted === true,
);
const pending = computed(() => rawState.value.pending === true);
const note = computed(() => asString(rawState.value.note ?? ''));

function isDone(task: PlanTask): boolean {
  return doneMap.value[task.key] === true;
}

function toggleTask(task: PlanTask): void {
  if (ctx.readonly) return;
  ctx.updateNodeState(props.node.id, {
    ...rawState.value,
    done: { ...doneMap.value, [task.key]: !isDone(task) },
  });
}

async function confirmPlan(): Promise<void> {
  if (ctx.readonly || confirmed.value) return;
  const tasksPayload = tasks.value.map((task) => ({
    id: task.key,
    title: task.title,
    estimatedMinutes: task.estimatedMinutes,
    actions: task.actions,
    successCriteria: task.successCriteria,
    done: isDone(task),
  }));
  const doneKeys = tasks.value.filter((task) => isDone(task)).map((task) => task.key);
  const payload = { tasks: tasksPayload, done: doneKeys, accepted: true };
  const action =
    props.node.events?.onConfirm ??
    props.node.events?.onApply ??
    props.node.events?.onSubmit ??
    props.node.events?.confirm;
  const result = action
    ? await ctx.callAction(props.node.id, action, payload)
    : await ctx.callAction(
        props.node.id,
        { kind: 'server_deterministic', endpoint: 'apply_plan', payload },
        payload,
      );
  if (result.queued) {
    ctx.updateNodeState(props.node.id, {
      ...rawState.value,
      pending: true,
      note: '离线已保存学习计划，联网后写入。',
    });
    return;
  }
  if (!result.ok) {
    ctx.updateNodeState(props.node.id, {
      ...rawState.value,
      pending: false,
      note: result.error || '保存学习计划失败，请稍后重试。',
    });
    return;
  }
  if (serverPatchFor(result, props.node.id)) return;
  ctx.updateNodeState(props.node.id, {
    ...rawState.value,
    confirmed: true,
    pending: false,
    note: '已加入学习计划。',
  });
}
</script>

<template>
  <div class="ink-ui-block ink-study-plan" data-ui-block="StudyPlanBlock" :data-ui-node-id="node.id">
    <h4 v-if="asString(asRecord(node.props).title)" class="ink-block-title">
      {{ asString(asRecord(node.props).title) }}
    </h4>
    <p v-if="asString(asRecord(node.props).goalSummary ?? asRecord(node.props).summary)" class="ink-block-caption">
      {{ asString(asRecord(node.props).goalSummary ?? asRecord(node.props).summary) }}
    </p>
    <p v-if="typeof asRecord(node.props).budgetMinutes === 'number'" class="ink-block-caption">
      建议用时 {{ asRecord(node.props).budgetMinutes }} 分钟
    </p>
    <ul class="ink-plan-list">
      <li v-for="task in tasks" :key="task.key" class="ink-plan-task" data-plan-task :data-task-key="task.key">
        <label class="ink-plan-check">
          <input
            type="checkbox"
            :checked="isDone(task)"
            :disabled="ctx.readonly"
            data-plan-check
            @change="toggleTask(task)"
          />
          <span class="ink-plan-title">{{ task.title }}</span>
          <span v-if="task.estimatedMinutes > 0" class="ink-plan-minutes">{{ task.estimatedMinutes }} 分钟</span>
        </label>
        <ul v-if="task.actions.length" class="ink-plan-actions">
          <li v-for="(step, index) in task.actions" :key="index">{{ step }}</li>
        </ul>
        <p v-if="task.successCriteria" class="ink-plan-criteria">达标：{{ task.successCriteria }}</p>
      </li>
    </ul>
    <div class="ink-drill-actions">
      <button
        type="button"
        class="ink-btn ink-btn-primary"
        data-plan-confirm
        :disabled="ctx.readonly || confirmed || pending"
        @click="confirmPlan"
      >
        {{ confirmed ? '已加入学习计划' : pending ? '待联网同步' : '确认加入学习计划' }}
      </button>
    </div>
    <p v-if="note" class="ink-block-note" role="status" data-plan-note>{{ note }}</p>
  </div>
</template>
