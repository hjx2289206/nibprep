<script setup lang="ts">
import { computed, ref } from 'vue';
import type { UiActionSpec, UiNode } from '@shared/ai/uiDocument';
import { asRecord, asString, useUiRenderContext } from '../workspaceContext';
import { isPlainObject } from '../guards';

const props = defineProps<{ node: UiNode }>();
const ctx = useUiRenderContext();
const busyId = ref<string | null>(null);
const feedback = ref('');

interface ActionButton {
  id: string;
  label: string;
  variant: string;
  disabled: boolean;
  action: UiActionSpec | null;
  eventName: string;
  payload: Record<string, unknown>;
  prompt: string;
}

function normalizeButton(raw: unknown, index: number): ActionButton | null {
  if (typeof raw === 'string') {
    const label = raw.trim();
    return label
      ? { id: `btn_${index}`, label, variant: '', disabled: false, action: null, eventName: '', payload: {}, prompt: label }
      : null;
  }
  if (!isPlainObject(raw)) return null;
  const id = asString(raw.id ?? raw.key ?? raw.event ?? `btn_${index}`, `btn_${index}`);
  const label = asString(raw.label ?? raw.text ?? raw.title ?? id).trim();
  if (!label) return null;
  const rawAction = isPlainObject(raw.action) && typeof raw.action.kind === 'string'
    ? (raw.action as UiActionSpec)
    : null;
  return {
    id,
    label,
    variant: asString(raw.variant ?? raw.tone ?? raw.style ?? ''),
    disabled: raw.disabled === true,
    action: rawAction,
    eventName: asString(raw.event ?? raw.eventName ?? ''),
    payload: isPlainObject(raw.payload) ? raw.payload : {},
    prompt: asString(raw.prompt ?? label),
  };
}

const buttons = computed<ActionButton[]>(() => {
  const p = asRecord(props.node.props);
  const raw = p.buttons ?? p.actions ?? p.items;
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeButton).filter((item): item is ActionButton => Boolean(item));
});

async function click(button: ActionButton): Promise<void> {
  if (ctx.readonly || button.disabled || busyId.value) return;
  feedback.value = '';
  const action = resolveAction(button);
  if (!action) {
    if (ctx.bus?.askAi) {
      ctx.bus.askAi({ prompt: button.prompt, nodeId: props.node.id });
      return;
    }
    ctx.notify('该操作需要连接学习工作区后执行。');
    return;
  }
  busyId.value = button.id;
  try {
    const result = await ctx.callAction(props.node.id, action, {
      buttonId: button.id,
      ...button.payload,
    });
    if (result.queued) {
      feedback.value = '离线已保存操作，联网后自动同步。';
    } else if (!result.ok) {
      feedback.value = result.error || '操作未能完成，请稍后重试。';
    }
  } finally {
    busyId.value = null;
  }
}

function resolveAction(button: ActionButton): UiActionSpec | null {
  if (button.action) return button.action;
  const events = props.node.events ?? {};
  if (button.eventName && events[button.eventName]) return events[button.eventName];
  if (events[button.id]) return events[button.id];
  const capitalized = `on${button.id.charAt(0).toUpperCase()}${button.id.slice(1)}`;
  if (events[capitalized]) return events[capitalized];
  if (events.onClick) return events.onClick;
  if (events.onAction) return events.onAction;
  return null;
}
</script>

<template>
  <div class="ink-ui-block ink-action-bar" data-ui-block="ActionBarBlock" :data-ui-node-id="node.id">
    <div class="ink-action-buttons" data-action-bar role="group">
      <button
        v-for="button in buttons"
        :key="button.id"
        type="button"
        class="ink-btn"
        :class="[
          button.variant === 'primary' || button.variant === 'ai' ? 'ink-btn-primary' : '',
          button.variant ? `ink-btn-${button.variant}` : '',
        ]"
        data-action-button
        :data-action-button-id="button.id"
        :disabled="ctx.readonly || button.disabled || busyId === button.id"
        @click="click(button)"
      >
        {{ button.label }}
      </button>
    </div>
    <p v-if="feedback" class="ink-block-note" role="status" data-action-feedback>{{ feedback }}</p>
  </div>
</template>
