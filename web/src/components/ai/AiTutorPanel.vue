<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { ExternalLink, MessageSquarePlus, Sparkles } from 'lucide-vue-next';
import type { AiClientContext, AiTeachingScene } from '../../api/ai';
import { useAiRuntime, type AiClientActionPayload, type AiClientActionOutcome } from '../../composables/useAiRuntime';
import { queuePaperScene, useAiStore } from '../../stores/ai';
import AiChatThread from './AiChatThread.vue';
import AiChatComposer from './AiChatComposer.vue';
import type { UiAskAiRequest } from './workspaceContext';

export interface AiQuickAction {
  label: string;
  prompt: string;
}

const props = withDefaults(
  defineProps<{
    title: string;
    placeholder?: string;
    actionLabel?: string;
    explainPrompt?: string;
    quickActions?: AiQuickAction[];
    getContext: () => Partial<AiClientContext>;
    onClientAction?: (payload: AiClientActionPayload) => Promise<AiClientActionOutcome> | AiClientActionOutcome;
    persistKey?: string;
    chatQuery?: Record<string, string>;
    cancelOnUnmount?: boolean;
    autoRestore?: boolean;
  }>(),
  {
    placeholder: '追问当前题目的依据或思路…',
    actionLabel: '生成本题讲解',
    explainPrompt: '请直接在卷面上分步标注讲解当前这道题（调用 present_teaching_scene），先确认我当前的作答与提示状态；未解锁答案不要泄露。',
    quickActions: () => [],
    persistKey: '',
    chatQuery: () => ({}),
    cancelOnUnmount: true,
    autoRestore: true,
  },
);

const emit = defineEmits<{ openChat: [] }>();
const router = useRouter();
const aiStore = useAiStore();
const input = ref('');
const runtime = useAiRuntime({
  getContext: () => props.getContext(),
  onClientAction: props.onClientAction,
  persistKey: props.persistKey || undefined,
  onEvent: (event) => {
    if (event.event === 'client_action_dispatched') {
      // Context changes while an AI action is pending are handled by the parent.
    }
  },
});

const {
  messages,
  busy,
  canStop,
  runStatus,
  streamState,
  streamingAssistantId,
  pendingConfirm,
  fallbackNotice,
  runError,
  sendingError,
  actionNotice,
  thinkingMode,
  teachingStyle,
  setThinkingMode,
  setTeachingStyle,
} = runtime;

const chatLink = computed(() => ({
  path: '/ai',
  query: { ...props.chatQuery },
}));

async function ask(message?: string, extraContext?: Partial<AiClientContext>): Promise<boolean> {
  const text = (message ?? props.explainPrompt).trim();
  if (!text) return false;
  input.value = '';
  return await runtime.sendMessage(text, extraContext);
}

async function askLasso(text: string, extraContext?: Partial<AiClientContext>): Promise<boolean> {
  const excerpt = text.trim().replace(/\s+/g, ' ').slice(0, 100);
  const message = excerpt
    ? `请讲解我圈选的这部分：「${excerpt}」。结合当前题目上下文说明含义或作用，不要直接泄露未解锁答案。`
    : '请讲解我圈选的这部分内容，不要直接泄露未解锁答案。';
  return await ask(message, extraContext);
}

async function sendFromComposer(): Promise<void> {
  if (!input.value.trim()) return;
  const text = input.value;
  const ok = await ask(text);
  if (ok) input.value = '';
}

function stop(): void {
  void runtime.stop();
}

async function startNewChat(): Promise<void> {
  if (runtime.busy.value || runtime.runActive.value) {
    await runtime.cancelActive();
  }
  runtime.newConversationState();
  input.value = '';
}

async function resetForContextChange(): Promise<void> {
  if (runtime.busy.value || runtime.runActive.value) {
    await runtime.cancelActive();
  }
  runtime.newConversationState();
}

function handleContextChanged(): void {
  if (runtime.busy.value || runtime.runActive.value) {
    void runtime.cancelActive().finally(() => {
      runtime.newConversationState();
    });
  } else if (messages.value.length > 0) {
    runtime.newConversationState();
  }
  aiStore.bumpRouteEpoch();
}

function handleThreadOpenPaper(payload: { itemId?: string; scene?: AiTeachingScene }): void {
  if (payload.scene) {
    try {
      queuePaperScene(payload.scene);
    } catch {
      // Fall through to navigation even if queueing fails.
    }
  }
  const target = (payload.scene as unknown as {
    target?: { paperId?: string; materialId?: string; segmentId?: string; itemId?: string };
  } | undefined)?.target;
  const itemId = payload.itemId ?? target?.itemId;
  const paperId = target?.paperId;
  const materialId = target?.materialId;
  const segmentId = target?.segmentId;
  if (segmentId) {
    const fixture = paperId ? `${paperId}|${segmentId}` : segmentId;
    void router.push({ path: '/listening', query: { fixture, ...(itemId ? { item: itemId } : {}) } });
    return;
  }
  if (materialId && paperId) {
    void router.push({ path: '/practice', query: { fixture: `${paperId}|${materialId}`, ...(itemId ? { item: itemId } : {}) } });
    return;
  }
  if (itemId) {
    const el = document.querySelector<HTMLElement>(
      `[data-question-id="${CSS.escape(itemId)}"],[data-item="${CSS.escape(itemId)}"]`,
    );
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    void router.push({ path: '/practice', query: { item: itemId } });
    return;
  }
  emit('openChat');
}

function handleThreadAskAi(request: UiAskAiRequest): void {
  const prompt = request.prompt?.trim();
  if (!prompt) return;
  void ask(prompt);
}

function handleThreadNavigate(target: string, params: Record<string, string>): void {
  if (target === 'open_workspace') {
    const id = params.workspaceId || params.id;
    if (id) void router.push({ path: '/ai', query: { view: 'workspace', ws: id } });
    return;
  }
  if (target === 'open_listening_cue' || params.segmentId || params.cueId) {
    const fixture = params.paperId && params.segmentId ? `${params.paperId}|${params.segmentId}` : params.segmentId;
    void router.push({
      path: '/listening',
      query: {
        ...(fixture ? { fixture } : {}),
        ...(params.cueId ? { cue: params.cueId } : {}),
        ...(params.itemId ? { item: params.itemId } : {}),
      },
    });
    return;
  }
  handleThreadOpenPaper({ itemId: params.itemId });
}

onMounted(() => {
  if (props.autoRestore && props.persistKey) void runtime.restore();
});

onBeforeUnmount(() => {
  if (props.cancelOnUnmount && (runtime.busy.value || runtime.runActive.value)) {
    void runtime.cancelActive();
  }
  runtime.dispose();
});

defineExpose({
  ask,
  askLasso,
  resetForContextChange,
  handleContextChanged,
  busy,
});
</script>

<template>
  <section class="ai-tutor-panel" data-ai-tutor-panel>
    <header class="ai-tutor-head">
      <h3 class="ai-tutor-title">
        <Sparkles class="ai-tutor-icon" aria-hidden="true" />
        {{ title }}
      </h3>
      <div class="ai-tutor-head-actions">
        <button
          type="button"
          class="btn-muted ai-tutor-action"
          data-ai-explain
          :disabled="busy"
          @click="ask()"
        >
          {{ actionLabel }}
        </button>
        <RouterLink :to="chatLink" class="ai-tutor-chat-link" data-ai-open-chat @click="emit('openChat')">
          <ExternalLink class="ai-tutor-link-icon" aria-hidden="true" />
          独立对话页
        </RouterLink>
      </div>
    </header>

    <div v-if="quickActions.length" class="ai-tutor-quick" data-ai-quick-actions>
      <button
        v-for="act in quickActions"
        :key="act.label"
        type="button"
        class="ai-tutor-quick-chip"
        :disabled="busy"
        @click="ask(act.prompt)"
      >
        {{ act.label }}
      </button>
    </div>

    <AiChatThread
      :messages="messages"
      :streaming-assistant-id="streamingAssistantId"
      :pending-confirm="pendingConfirm"
      :fallback-notice="fallbackNotice"
      :run-error="runError"
      :sending-error="sendingError"
      :action-notice="actionNotice"
      :run-status="runStatus"
      :stream-state="streamState"
      @resolve-confirm="runtime.resolveConfirm"
      @open-paper="handleThreadOpenPaper"
      @ask-ai="handleThreadAskAi"
      @navigate="handleThreadNavigate"
    >
      <template #empty>
        <p class="ai-empty-title">有问题就直接问</p>
      </template>
    </AiChatThread>

    <slot />
    <slot name="correction" />

    <AiChatComposer
      v-model="input"
      compact
      :busy="busy"
      :can-stop="canStop"
      :placeholder="placeholder"
      :thinking-mode="thinkingMode"
      :teaching-style="teachingStyle"
      @update:thinking-mode="setThinkingMode"
      @update:teaching-style="setTeachingStyle"
      @send="sendFromComposer"
      @stop="stop"
    >
      <template #row-actions>
        <button
          type="button"
          class="ai-composer-new"
          data-ai-tutor-new-chat
          aria-label="新对话"
          title="新对话"
          @click="startNewChat"
        >
          <MessageSquarePlus class="ai-tutor-link-icon" aria-hidden="true" />
        </button>
      </template>
    </AiChatComposer>
  </section>
</template>

<style scoped>
.ai-tutor-panel {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding: 0.7rem 0.75rem;
  border: 1px solid var(--ai-bd);
  border-radius: 0.75rem;
  background: var(--paper-surface);
  color: var(--paper-ink);
  min-width: 0;
}

.ai-tutor-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
}

.ai-tutor-title {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  margin: 0;
  font-size: 0.86rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.ai-tutor-icon {
  width: 16px;
  height: 16px;
  color: var(--ai);
}

.ai-tutor-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.ai-tutor-quick {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.ai-tutor-quick-chip {
  min-height: 28px;
  min-width: 0;
  padding: 0 0.6rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
  font-weight: 500;
  transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
}

.ai-tutor-quick-chip:hover:not(:disabled) {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.ai-tutor-action {
  min-height: 34px;
  font-size: 0.75rem;
}

.ai-tutor-chat-link {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  padding: 0 0.2rem;
  color: var(--ai);
  font-size: 0.74rem;
  font-weight: 600;
  text-decoration: none;
}

.ai-tutor-chat-link:hover {
  text-decoration: underline;
}

.ai-tutor-link-icon {
  width: 14px;
  height: 14px;
}

.ai-empty-title {
  margin: 0 0 0.2rem;
  color: var(--paper-ink);
  font-size: 0.8rem;
  font-weight: 600;
}

.ai-empty-hint {
  margin: 0 auto;
  max-width: 24rem;
  font-size: 0.75rem;
  line-height: 1.6;
}
</style>
