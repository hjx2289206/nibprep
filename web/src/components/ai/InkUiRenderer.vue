<script setup lang="ts">
import {
  computed,
  inject,
  provide,
  reactive,
  ref,
  watch,
  type Component,
} from 'vue';
import type { InkUiDocument, UiActionSpec, UiNode } from '@shared/ai/uiDocument';
import {
  UI_RENDER_CONTEXT,
  asRecord,
  asString,
  cloneJson,
  evaluateSafeExpr,
  readStatePath,
  summarizeNode,
  writeStatePath,
  type UiActionBus,
  type UiActionResult,
  type UiRenderContext,
} from './workspaceContext';
import { isPlainObject } from './guards';
import { renderSafeMarkdown } from './safeMarkdown';
import MarkdownBlock from './blocks/MarkdownBlock.vue';
import PassageQuoteBlock from './blocks/PassageQuoteBlock.vue';
import ChoiceDrillBlock from './blocks/ChoiceDrillBlock.vue';
import SyntaxTreeBlock from './blocks/SyntaxTreeBlock.vue';
import ParaphraseTableBlock from './blocks/ParaphraseTableBlock.vue';
import VocabStudioBlock from './blocks/VocabStudioBlock.vue';
import CueAudioBlock from './blocks/CueAudioBlock.vue';
import WritingDiffBlock from './blocks/WritingDiffBlock.vue';
import StudyPlanBlock from './blocks/StudyPlanBlock.vue';
import DragReorderBlock from './blocks/DragReorderBlock.vue';
import PairMatchBlock from './blocks/PairMatchBlock.vue';
import ClozeInputBlock from './blocks/ClozeInputBlock.vue';
import MetricBarBlock from './blocks/MetricBarBlock.vue';
import DataTableBlock from './blocks/DataTableBlock.vue';
import ActionBarBlock from './blocks/ActionBarBlock.vue';

const props = withDefaults(
  defineProps<{
    doc?: InkUiDocument | null;
    node?: UiNode;
    state?: Record<string, unknown> | null;
    mode?: 'blind_practice' | 'guided_hint' | 'review' | 'workspace_drill';
    readonly?: boolean;
    unlockedNodeIds?: string[];
    bus?: UiActionBus;
    depth?: number;
  }>(),
  {
    doc: null,
    node: undefined,
    state: null,
    mode: 'workspace_drill',
    readonly: false,
    unlockedNodeIds: () => [],
    bus: undefined,
    depth: 0,
  },
);

const emit = defineEmits<{
  'update-state': [nodeId: string, value: unknown];
  action: [payload: { nodeId: string; action: UiActionSpec; payload: Record<string, unknown> }];
  'ask-ai': [request: { prompt: string; nodeId: string; stateSummary?: Record<string, unknown> }];
  notify: [message: string];
  navigate: [target: string, params: Record<string, string>];
}>();

const BLOCK_COMPONENTS: Record<string, Component> = {
  MarkdownBlock,
  PassageQuoteBlock,
  ChoiceDrillBlock,
  SyntaxTreeBlock,
  ParaphraseTableBlock,
  VocabStudioBlock,
  CueAudioBlock,
  WritingDiffBlock,
  StudyPlanBlock,
  DragReorderBlock,
  PairMatchBlock,
  ClozeInputBlock,
  MetricBar: MetricBarBlock,
  DataTable: DataTableBlock,
  ActionBar: ActionBarBlock,
  MetricBarBlock,
  DataTableBlock,
  ActionBarBlock,
};

const CONTAINER_COMPONENTS = new Set(['Stack', 'SplitPane', 'Tabs', 'Accordion']);
const MAX_DEPTH = 8;

const parentCtx = inject(UI_RENDER_CONTEXT, null);
const localState = reactive<Record<string, unknown>>({});
const notice = ref('');

function applyExternalState(external: Record<string, unknown> | null | undefined): void {
  if (!external) return;
  for (const [key, value] of Object.entries(external)) {
    if (JSON.stringify(localState[key]) !== JSON.stringify(value)) {
      localState[key] = cloneJson(value);
    }
  }
}

function initLocalState(): void {
  const initial = cloneJson(asRecord(props.doc?.initialState ?? {}));
  for (const key of Object.keys(localState)) delete localState[key];
  Object.assign(localState, initial);
  applyExternalState(props.state);
}

if (!parentCtx) {
  initLocalState();
  watch(
    () => props.doc,
    () => {
      initLocalState();
    },
  );
  watch(
    () => props.state,
    (next) => {
      applyExternalState(next);
    },
    { deep: true },
  );
}

const unlockedSet = computed(() => new Set(props.unlockedNodeIds));

function findNodeById(root: UiNode | undefined, id: string): UiNode | null {
  if (!root) return null;
  if (root.id === id) return root;
  const stack: UiNode[] = [...(root.children ?? [])];
  let guard = 0;
  while (stack.length && guard < 500) {
    guard += 1;
    const current = stack.shift() as UiNode;
    if (current.id === id) return current;
    if (current.children?.length) stack.push(...current.children);
  }
  return null;
}

function persistStateRoot(nodeId: string): void {
  const value = localState[nodeId];
  if (props.bus?.updateState) props.bus.updateState(nodeId, value);
  emit('update-state', nodeId, value);
}

function applyLocalActionResult(nodeId: string, path: string, value: unknown): UiActionResult {
  if (!writeStatePath(localState, path, value)) {
    return { ok: false, error: '该状态路径不受支持。' };
  }
  const rootSegment = path.trim().startsWith('/state/')
    ? path.trim().slice('/state/'.length).split('/')[0]
    : '';
  if (rootSegment) persistStateRoot(rootSegment);
  const _node = nodeId;
  void _node;
  return { ok: true };
}

function requireUiContext(): UiRenderContext {
  return activeCtx;
}

const context: UiRenderContext = {
  state: localState,
  mode: props.mode,
  readonly: props.readonly,
  unlockedNodeIds: unlockedSet.value,
  bus: props.bus,
  updateNodeState(nodeId: string, value: unknown): void {
    localState[nodeId] = value;
    persistStateRoot(nodeId);
  },
  async callAction(nodeId: string, action: UiActionSpec, extraPayload?: Record<string, unknown>): Promise<UiActionResult> {
    const record = action as unknown as Record<string, unknown>;
    if (action.kind === 'local_set') {
      const path = asString(record.path);
      return applyLocalActionResult(nodeId, path, record.value);
    }
    if (action.kind === 'local_toggle') {
      const path = asString(record.path);
      const current = readStatePath(localState, path);
      return applyLocalActionResult(nodeId, path, !current);
    }
    if (action.kind === 'server_deterministic') {
      const payloadBase = isPlainObject(record.payload) ? record.payload : {};
      const payload = { ...payloadBase, ...(extraPayload ?? {}) };
      const endpoint = asString(record.endpoint, 'record_event');
      if (endpoint === 'record_event') {
        emit('action', { nodeId, action, payload });
        if (props.bus?.performAction) {
          return props.bus.performAction(nodeId, 'record_event', payload);
        }
        return { ok: true };
      }
      if (props.bus?.performAction) {
        return props.bus.performAction(
          nodeId,
          endpoint as Parameters<NonNullable<UiActionBus['performAction']>>[1],
          payload,
        );
      }
      return { ok: false, error: '该交互需要在学习工作区中执行。' };
    }
    if (action.kind === 'page_nav') {
      const params = isPlainObject(record.params)
        ? Object.fromEntries(
            Object.entries(record.params).map(([key, value]) => [key, asString(value)]),
          )
        : {};
      if (props.bus?.navigate) props.bus.navigate(asString(record.target), params);
      else emit('navigate', asString(record.target), params);
      return { ok: true };
    }
    if (action.kind === 'ask_model' || action.kind === 'skill_continue') {
      const prompt =
        action.kind === 'ask_model'
          ? asString(record.promptTemplate)
          : asString(record.step || record.skillId || '继续讲解');
      const stateSummary = { [nodeId]: cloneJson(localState[nodeId]) };
      const request = { prompt: prompt || '继续讲解', nodeId, stateSummary };
      if (props.bus?.askAi) props.bus.askAi(request);
      else emit('ask-ai', request);
      emit('action', { nodeId, action, payload: extraPayload ?? {} });
      return { ok: true };
    }
    return { ok: false, error: '不支持的操作类型。' };
  },
  async callEvent(nodeId: string, eventName: string, payload?: Record<string, unknown>): Promise<UiActionResult> {
    const target = findNodeById(props.doc?.root ?? props.node, nodeId);
    const action = target?.events?.[eventName] ?? target?.events?.[`on${eventName.charAt(0).toUpperCase()}${eventName.slice(1)}`];
    if (!action) return { ok: false, error: '该事件未配置动作。' };
    return this.callAction(nodeId, action, payload);
  },
  notify(message: string): void {
    if (props.bus?.notify) props.bus.notify(message);
    else {
      notice.value = message;
      emit('notify', message);
    }
  },
};

const activeCtx: UiRenderContext = parentCtx ?? context;
if (!parentCtx) {
  provide(UI_RENDER_CONTEXT, context);
}

// Keep reactive config fields in sync for nested/updated props.
watch(
  () => props.readonly,
  (value) => {
    context.readonly = value;
  },
);
watch(
  () => props.mode,
  (value) => {
    context.mode = value;
  },
);
watch(
  () => props.bus,
  (value) => {
    context.bus = value;
  },
);
watch(
  () => props.unlockedNodeIds,
  (value) => {
    context.unlockedNodeIds = new Set(value ?? []);
  },
);

const node = computed<UiNode | null>(() => props.node ?? props.doc?.root ?? null);

const visible = computed(() => {
  const current = node.value;
  if (!current) return false;
  if (unlockedSet.value.has(current.id)) return true;
  if (!current.visibleWhen) return true;
  try {
    return evaluateSafeExpr(current.visibleWhen, activeCtx.state);
  } catch {
    return false;
  }
});

const depthLimitExceeded = computed(() => props.depth > MAX_DEPTH);

const componentName = computed(() => node.value?.component ?? '');
const isContainer = computed(() => CONTAINER_COMPONENTS.has(componentName.value));
const resolvedBlock = computed<Component | null>(() => {
  if (!isContainer.value) return BLOCK_COMPONENTS[componentName.value] ?? null;
  return null;
});
const isKnown = computed(() => isContainer.value || Boolean(resolvedBlock.value));
const nodeProps = computed(() => asRecord(node.value?.props));
const summary = computed(() => (node.value ? summarizeNode(node.value) : ''));
const children = computed<UiNode[]>(() => {
  const raw = node.value?.children;
  return Array.isArray(raw) ? raw : [];
});

// ---- Stack / SplitPane / Tabs / Accordion helpers ----
const stackDirectionValue = computed(() => asString(nodeProps.value.direction ?? nodeProps.value.orientation ?? 'column'));
const stackDirection = computed(() =>
  stackDirectionValue.value === 'horizontal' ||
  stackDirectionValue.value === 'row' ||
  stackDirectionValue.value === 'responsive' ||
  nodeProps.value.horizontal === true ||
  nodeProps.value.row === true
    ? 'horizontal'
    : 'vertical',
);
const stackGapClass = computed(() => {
  const gap = asString(nodeProps.value.gap ?? 'md');
  return ['xs', 'sm', 'md', 'lg'].includes(gap) ? `gap-${gap}` : 'gap-md';
});
const stackColumns = computed(() => {
  const raw = nodeProps.value.columns;
  if (typeof raw === 'number' && raw > 1 && raw <= 6) return Math.floor(raw);
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (parsed > 1 && parsed <= 6) return parsed;
  }
  return 0;
});

const splitStyle = computed<Record<string, string>>(() => {
  const raw = nodeProps.value.leftRatio ?? nodeProps.value.ratio ?? nodeProps.value.split ?? nodeProps.value.proportion;
  let cols = 'minmax(0, 1fr) minmax(0, 1fr)';
  if (typeof raw === 'number' && raw > 0.1 && raw < 0.9) {
    return { '--ink-split-cols': `${raw}fr ${1 - raw}fr` };
  }
  if (typeof raw === 'string' && raw.includes(':')) {
    const [a, b] = raw.split(':').map((part) => Number(part));
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) cols = `${a}fr ${b}fr`;
  } else if (Array.isArray(raw) && raw.length === 2) {
    const a = Number(raw[0]);
    const b = Number(raw[1]);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) cols = `${a}fr ${b}fr`;
  } else if (typeof raw === 'number' && raw > 0.1 && raw < 0.9) {
    cols = `${raw}fr ${1 - raw}fr`;
  } else if (children.value.length >= 2) {
    const p = nodeProps.value.leftWidth ?? nodeProps.value.left;
    if (typeof p === 'number' && p > 0 && p < 1) cols = `${p}fr ${1 - p}fr`;
  }
  return { '--ink-split-cols': cols };
});

interface TabDef {
  id: string;
  label: string;
}

const tabs = computed<TabDef[]>(() => {
  const rawTabs = nodeProps.value.tabs;
  let defs: TabDef[] = [];
  if (Array.isArray(rawTabs)) {
    defs = rawTabs
      .map((item, index) => {
        if (typeof item === 'string') return { id: `tab_${index}`, label: item };
        if (!isPlainObject(item)) return null;
        const id = asString(item.id ?? item.key ?? item.tabId ?? `tab_${index}`);
        const label = asString(item.label ?? item.title ?? item.name ?? id);
        return { id, label };
      })
      .filter((item): item is TabDef => Boolean(item));
  }
  const kids = children.value;
  if (defs.length === 0 && kids.length > 1) {
    const anyTabLabel = kids.some((child) => {
      const p = asRecord(child.props);
      return Boolean(p.tabId ?? p.tab ?? p.tabLabel ?? p.title ?? p.label);
    });
    if (anyTabLabel) {
      defs = kids.map((child, index) => {
        const p = asRecord(child.props);
        const id = asString(p.tabId ?? p.tab ?? `tab_${index}`, `tab_${index}`);
        const label = asString(p.tabLabel ?? p.title ?? p.label ?? `第 ${index + 1} 部分`);
        return { id, label };
      });
    }
  }
  return defs;
});

const activeTabId = computed(() => {
  const current = node.value;
  if (!current) return '';
  const state = asRecord(activeCtx.state[current.id]);
  const candidates = [state.activeTab, state.activeId, nodeProps.value.activeId];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && tabs.value.some((tab) => tab.id === candidate)) return candidate;
  }
  return tabs.value[0]?.id ?? '';
});

const visibleTabChildren = computed<UiNode[]>(() => {
  const kids = children.value;
  if (tabs.value.length === 0) return kids;
  const active = activeTabId.value;
  const withTabIds = kids.filter((child) => {
    const p = asRecord(child.props);
    return Boolean(p.tabId ?? p.tab);
  });
  if (withTabIds.length > 0) {
    return kids.filter((child) => {
      const p = asRecord(child.props);
      const tabId = asString(p.tabId ?? p.tab ?? '');
      return !tabId || tabId === active;
    });
  }
  if (kids.length === tabs.value.length) {
    const index = tabs.value.findIndex((tab) => tab.id === active);
    return index >= 0 ? [kids[index]] : kids;
  }
  return kids;
});

function selectTab(id: string): void {
  const current = node.value;
  if (!current || activeCtx.readonly) return;
  const existing = asRecord(activeCtx.state[current.id]);
  activeCtx.updateNodeState(current.id, { ...existing, activeTab: id, activeId: id });
}

interface AccordionEntry {
  key: string;
  title: string;
  html: string;
  node?: UiNode;
}

const accordionEntries = computed<AccordionEntry[]>(() => {
  const p = nodeProps.value;
  const rawItems = p.items ?? p.entries;
  if (Array.isArray(rawItems)) {
    const out: AccordionEntry[] = [];
    rawItems.forEach((raw, index) => {
      if (typeof raw === 'string') {
        const title = raw.trim();
        if (title) out.push({ key: `acc_${index}`, title, html: '' });
        return;
      }
      if (!isPlainObject(raw)) return;
      const title = asString(raw.title ?? raw.label ?? raw.heading ?? raw.summary ?? `第 ${index + 1} 项`);
      const content = asString(raw.content ?? raw.body ?? raw.markdown ?? raw.text ?? '');
      const rawNode = raw.node;
      const nestedNode =
        isPlainObject(rawNode) && typeof rawNode.component === 'string' && typeof rawNode.id === 'string'
          ? (rawNode as unknown as UiNode)
          : undefined;
      out.push({
        key: asString(raw.id ?? `acc_${index}`, `acc_${index}`),
        title,
        html: content ? renderSafeMarkdown(content) : '',
        node: nestedNode,
      });
    });
    return out;
  }
  return children.value.map((child, index) => {
    const cp = asRecord(child.props);
    return {
      key: child.id || `acc_${index}`,
      title: asString(cp.title ?? cp.summary ?? cp.label ?? cp.heading ?? `第 ${index + 1} 项`),
      html: '',
      node: child,
    };
  });
});

const tabsDefined = computed(() => tabs.value.length > 0);
const currentComponent = computed(() => (node.value ? node.value.component : ''));
const blockFallbackStyle = computed(() => null);
void blockFallbackStyle;
void requireUiContext;
</script>

<template>
  <div v-if="!node" class="ink-ui-root" :data-ui-doc-id="doc?.docId" data-ink-ui-renderer>
    <InkUiRenderer v-if="doc?.root" :node="doc.root" :depth="0" />
    <p v-if="notice" class="ink-ui-notice" role="status" data-ink-ui-notice>{{ notice }}</p>
  </div>

  <template v-else-if="visible">
    <div
      v-if="depthLimitExceeded"
      class="ink-ui-block ink-ui-fallback"
      :data-ui-node-id="node.id"
      :data-ui-component="currentComponent"
      data-ui-depth-fallback
    >
      <p class="ink-block-caption">内容层级较深，已折叠展示。</p>
      <p v-if="summary" class="ink-block-prompt">{{ summary }}</p>
    </div>

    <template v-else-if="currentComponent === 'Stack'">
      <div
        class="ink-ui-block ink-stack"
        :class="[stackDirection === 'horizontal' ? 'is-horizontal' : '', stackGapClass, stackColumns > 1 ? 'is-grid' : '']"
        :style="stackColumns > 1 ? { '--ink-stack-cols': String(stackColumns) } : undefined"
        :data-ui-node-id="node.id"
        data-ui-component="Stack"
        data-ui-block="Stack"
      >
        <h4 v-if="asString(nodeProps.title)" class="ink-block-title">{{ asString(nodeProps.title) }}</h4>
        <InkUiRenderer
          v-for="child in children"
          :key="child.id"
          :node="child"
          :depth="depth + 1"
        />
      </div>
    </template>

    <template v-else-if="currentComponent === 'SplitPane'">
      <div
        class="ink-ui-block ink-split"
        :style="splitStyle"
        :class="{ 'is-horizontal': asString(nodeProps.direction ?? '') === 'horizontal' }"
        :data-ui-node-id="node.id"
        data-ui-component="SplitPane"
        data-ui-block="SplitPane"
      >
        <h4 v-if="asString(nodeProps.title)" class="ink-block-title ink-split-title">{{ asString(nodeProps.title) }}</h4>
        <div class="ink-split-grid">
          <InkUiRenderer
            v-for="child in children"
            :key="child.id"
            :node="child"
            :depth="depth + 1"
          />
        </div>
      </div>
    </template>

    <template v-else-if="currentComponent === 'Tabs'">
      <div
        class="ink-ui-block ink-tabs"
        :data-ui-node-id="node.id"
        data-ui-component="Tabs"
        data-ui-block="Tabs"
      >
        <h4 v-if="asString(nodeProps.title)" class="ink-block-title">{{ asString(nodeProps.title) }}</h4>
        <div v-if="tabsDefined" class="ink-tabs-bar" role="tablist">
          <button
            v-for="tab in tabs"
            :key="tab.id"
            type="button"
            class="ink-tab-btn"
            :class="{ 'is-active': activeTabId === tab.id }"
            role="tab"
            :aria-selected="activeTabId === tab.id ? 'true' : 'false'"
            data-ui-tab
            :data-ui-tab-id="tab.id"
            @click="selectTab(tab.id)"
          >
            {{ tab.label }}
          </button>
        </div>
        <div class="ink-tabs-panel" role="tabpanel">
          <InkUiRenderer
            v-for="child in visibleTabChildren"
            :key="child.id"
            :node="child"
            :depth="depth + 1"
          />
        </div>
      </div>
    </template>

    <template v-else-if="currentComponent === 'Accordion'">
      <div
        class="ink-ui-block ink-accordion"
        :data-ui-node-id="node.id"
        data-ui-component="Accordion"
        data-ui-block="Accordion"
      >
        <h4 v-if="asString(nodeProps.title)" class="ink-block-title">{{ asString(nodeProps.title) }}</h4>
        <details
          v-for="(entry, index) in accordionEntries"
          :key="entry.key"
          class="ink-accordion-item"
          data-ui-accordion-item
          :open="index === 0 || nodeProps.openAll === true || (Array.isArray(nodeProps.openIds) && nodeProps.openIds.includes(entry.key))"
        >
          <summary class="ink-accordion-summary">{{ entry.title }}</summary>
          <div class="ink-accordion-body">
            <div v-if="entry.html" class="ink-markdown" v-html="entry.html"></div>
            <InkUiRenderer
              v-if="entry.node"
              :node="entry.node"
              :depth="depth + 1"
            />
          </div>
        </details>
      </div>
    </template>

    <component
      :is="resolvedBlock"
      v-else-if="resolvedBlock"
      :node="node"
      :data-ui-component="currentComponent"
    />

    <div
      v-else
      class="ink-ui-block ink-ui-fallback"
      :data-ui-node-id="node.id"
      :data-ui-component="currentComponent"
      data-ui-unknown
    >
      <p class="ink-block-caption">该组件暂不支持，已降级展示可读内容。</p>
      <p v-if="summary" class="ink-block-prompt">{{ summary }}</p>
    </div>
  </template>
</template>

<style src="./ui-blocks.css"></style>
