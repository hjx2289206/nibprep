<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { Check, Copy, LoaderCircle, Sparkles } from 'lucide-vue-next';
import type { InkUiDocument } from '@shared/ai/uiDocument';
import type { AiMessage, AiRunStatus, AiTeachingScene } from '../../api/ai';
import type { AiConfirmState } from '../../composables/useAiRuntime';
import { apiRequest } from '../../api/client';
import AiConfirmCard from './AiConfirmCard.vue';
import AiHarnessTimeline from './AiHarnessTimeline.vue';
import AiScenePreview from './AiScenePreview.vue';
import CollapsibleAnswer from './CollapsibleAnswer.vue';
import InkUiRenderer from './InkUiRenderer.vue';
import { legacyCardDocument } from './legacyCard';
import { formatPaperItemLabel, sanitizeThinkingSummary } from './harness';
import { renderSafeMarkdown } from './safeMarkdown';
import type { UiAskAiRequest } from './workspaceContext';

const props = withDefaults(
  defineProps<{
    messages: AiMessage[];
    streamingAssistantId?: string | null;
    pendingConfirm?: AiConfirmState | null;
    fallbackNotice?: string;
    runError?: string;
    sendingError?: string;
    actionNotice?: string;
    runStatus?: AiRunStatus;
    streamState?: string;
    allowJump?: boolean;
    showEmptyState?: boolean;
  }>(),
  {
    streamingAssistantId: null,
    pendingConfirm: null,
    fallbackNotice: '',
    runError: '',
    sendingError: '',
    actionNotice: '',
    runStatus: 'completed',
    streamState: 'idle',
    allowJump: true,
    showEmptyState: true,
  },
);

const emit = defineEmits<{
  resolveConfirm: [decision: 'approve' | 'reject'];
  openPaper: [payload: { itemId?: string; scene?: AiTeachingScene }];
  askAi: [request: UiAskAiRequest];
  navigate: [target: string, params: Record<string, string>];
}>();

const inlineCardNotice = ref('');
const copiedMessageId = ref('');
const inlineCardStates = reactive<Record<string, Record<string, unknown>>>({});
const expandedMessageIds = reactive<Record<string, boolean>>({});

function toggleMessageExpanded(messageId: string): void {
  expandedMessageIds[messageId] = !expandedMessageIds[messageId];
}

async function copyAssistantText(message: AiMessage): Promise<void> {
  const text = (message.contentMd ?? '').trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copiedMessageId.value = message.messageId;
    window.setTimeout(() => {
      if (copiedMessageId.value === message.messageId) copiedMessageId.value = '';
    }, 1800);
  } catch {
    inlineCardNotice.value = '复制失败，请手动选中文本复制。';
  }
}

function showProvenanceBadge(message: AiMessage): boolean {
  return (
    isFallback(message) ||
    message.provenanceKind === 'official_verbatim' ||
    message.provenanceKind === 'human_reviewed_guidance' ||
    message.provenanceKind === 'system_draft_guidance'
  );
}

function hasTrace(message: AiMessage): boolean {
  if (message.redacted) return false;
  return Boolean(
    stepsOf(message).length > 0 ||
      thinkingSummaryOf(message) ||
      (message.reasoningContent && message.reasoningContent.trim()),
  );
}

function cardStateOf(key: string): Record<string, unknown> {
  if (!inlineCardStates[key]) inlineCardStates[key] = {};
  return inlineCardStates[key];
}

function handleCardStateUpdate(key: string, nodeId: string, value: unknown): void {
  const bucket = cardStateOf(key);
  bucket[nodeId] = value;
}

function handleCardAskAi(request: UiAskAiRequest): void {
  emit('askAi', request);
}

function handleCardNavigate(target: string, params: Record<string, string>): void {
  if (params.itemId && (target === 'open_paper' || target === 'open_item' || target === 'reading')) {
    emit('openPaper', { itemId: params.itemId });
    return;
  }
  emit('navigate', target, params);
}

function handleCardNotify(message: string): void {
  inlineCardNotice.value = message;
}

const pendingIsActive = computed(() => Boolean(props.pendingConfirm));

const streamLabel = computed(() => {
  if (props.streamState === 'reconnecting') return '网络波动，正在续传回答…';
  if (props.streamState === 'connecting') return '正在连接 AI…';
  if (props.runStatus === 'waiting_approval') return '等待你的确认…';
  if (props.runStatus === 'waiting_client_action') return '等待页面执行讲解动作…';
  return '';
});

function isStreaming(message: AiMessage): boolean {
  return Boolean(props.streamingAssistantId && message.messageId === props.streamingAssistantId);
}

function stepsOf(message: AiMessage) {
  return message.toolSteps ?? [];
}

function thinkingSummaryOf(message: AiMessage): string {
  if (message.aiStatus === 'fallback_unverified') return '';
  return sanitizeThinkingSummary(message.reasoningSummary);
}

type LegacyCardEntry = {
  key: string;
  doc: NonNullable<ReturnType<typeof legacyCardDocument>>;
  readonly: boolean;
};

// Stable per-message documents keep local drill/state progress alive while later messages stream
// and when the server refreshes the same message body.
const legacyCardDocs = new Map<string, LegacyCardEntry[]>();

const cardDocsByMessage = computed(() => {
  const map = new Map<string, LegacyCardEntry[]>();
  if (legacyCardDocs.size > 400) legacyCardDocs.clear();
  for (const message of props.messages) {
    if (!message.cards.length || message.redacted) continue;
    let docs = legacyCardDocs.get(message.messageId);
    if (!docs) {
      docs = [];
      message.cards.forEach((card, index) => {
        const doc = legacyCardDocument(card, {
          id: `${message.messageId}_card_${index}`,
          title: `AI 教学卡片：${card.type}`,
        });
        if (doc) {
          docs!.push({
            key: `${message.messageId}_card_${index}`,
            doc,
            readonly: false,
          });
        }
      });
      legacyCardDocs.set(message.messageId, docs);
    }
    if (docs.length) map.set(message.messageId, docs);
  }
  return map;
});

function provenanceLabel(message: AiMessage): string {
  if (message.role === 'user') return '你';
  if (message.role === 'system_notice') return '系统提示';
  if (message.aiStatus === 'fallback_unverified') return '本地提示 · 非 AI 生成';
  if (message.provenanceKind === 'official_verbatim') return '官方原文';
  if (message.provenanceKind === 'human_reviewed_guidance') return '人工复核解析';
  if (message.provenanceKind === 'system_draft_guidance') return '系统编写解析 · 未经人工复核';
  return 'AI 生成';
}

function isFallback(message: AiMessage): boolean {
  return (
    message.role === 'assistant' &&
    (message.aiStatus === 'fallback_unverified' || message.modelAlias === 'deterministic_fallback')
  );
}

function openItem(itemId: string) {
  emit('openPaper', { itemId });
}

type FeedbackValue = 'understood' | 'follow_up' | 'user_corrected';
interface FeedbackLocalState {
  selected: FeedbackValue | '';
  submitting: boolean;
  error: string;
}

const feedbackOptions: Array<{ value: FeedbackValue; label: string }> = [
  { value: 'understood', label: '听懂了' },
  { value: 'follow_up', label: '换种讲法' },
  { value: 'user_corrected', label: '没帮上忙' },
];
const feedbackByMessage = reactive<Record<string, FeedbackLocalState>>({});

function feedbackStateOf(messageId: string): FeedbackLocalState | undefined {
  return feedbackByMessage[messageId];
}

function canFeedback(message: AiMessage): boolean {
  return (
    message.role === 'assistant' &&
    !isStreaming(message) &&
    !message.redacted &&
    Boolean(message.contentMd && message.contentMd.trim())
  );
}

function workspaceIdOf(message: AiMessage): string {
  const raw = (message as unknown as { workspaceId?: string | null }).workspaceId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function uiDocOf(message: AiMessage): InkUiDocument | null {
  const raw = message as unknown as { uiDoc?: InkUiDocument | null; uiDocument?: InkUiDocument | null };
  const candidate = raw.uiDoc ?? raw.uiDocument ?? null;
  if (!candidate || typeof candidate !== 'object') return null;
  if (candidate.schemaVersion !== '1.0' || !candidate.root) return null;
  return candidate;
}

function messageSkillId(message: AiMessage): string {
  const raw = (message as unknown as { skillId?: string }).skillId;
  return typeof raw === 'string' ? raw : '';
}

function patchFeedbackState(messageId: string, patch: Partial<FeedbackLocalState>): void {
  const previous = feedbackByMessage[messageId] ?? { selected: '', submitting: false, error: '' };
  feedbackByMessage[messageId] = { ...previous, ...patch };
}

async function submitFeedback(message: AiMessage, feedback: FeedbackValue): Promise<void> {
  const existing = feedbackByMessage[message.messageId];
  if (existing?.submitting) return;
  patchFeedbackState(message.messageId, { submitting: true, error: '' });
  const skillId = messageSkillId(message);
  try {
    await apiRequest('/api/ai/skills/feedback', {
      method: 'POST',
      body: JSON.stringify({
        feedback,
        messageId: message.messageId,
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
        ...(skillId ? { skillId } : {}),
      }),
    });
    patchFeedbackState(message.messageId, { selected: feedback, submitting: false, error: '' });
  } catch (err) {
    const status = (err as { status?: number }).status;
    const messageText =
      status === 423
        ? '模考进行中，暂不能记录反馈。'
        : status === 403
          ? '当前不可记录反馈。'
          : '反馈记录失败，请稍后重试。';
    patchFeedbackState(message.messageId, { submitting: false, error: messageText });
  }
}
</script>

<template>
  <div class="ai-thread" data-ai-thread>
    <div v-if="!messages.length && showEmptyState" class="ai-thread-empty">
      <Sparkles class="ai-empty-icon" aria-hidden="true" />
      <slot name="empty">
        <p class="ai-empty-title">今天想先弄明白哪道题？</p>
      </slot>
    </div>

    <article
      v-for="message in messages"
      :key="message.messageId"
      class="ai-turn"
      :class="{
        'is-user': message.role === 'user',
        'is-system': message.role === 'system_notice',
        'is-assistant': message.role === 'assistant',
        'is-streaming': isStreaming(message),
      }"
      :data-ai-message="message.role"
      :data-ai-message-id="message.messageId"
      :data-ai-status="message.aiStatus"
    >
      <template v-if="message.role === 'user'">
        <div class="ai-user-bubble" data-ai-message-content>{{ message.contentMd }}</div>
      </template>

      <template v-else-if="message.role === 'system_notice'">
        <div class="ai-system-notice">{{ message.contentMd }}</div>
      </template>

      <template v-else>
        <header class="ai-turn-head">
          <span class="ai-turn-author">
            <Sparkles class="ai-turn-icon" aria-hidden="true" />
            AI 老师
          </span>
          <span
            v-if="showProvenanceBadge(message)"
            class="ai-turn-provenance"
            :class="{
              'is-fallback': isFallback(message),
              'is-ai': !isFallback(message),
            }"
            data-ai-provenance
          >
            {{ provenanceLabel(message) }}
          </span>
        </header>

        <AiHarnessTimeline
          v-if="hasTrace(message)"
          :steps="stepsOf(message)"
          :reasoning-summary="thinkingSummaryOf(message)"
          :reasoning-content="message.reasoningContent ?? null"
          :thinking-safe-only="Boolean(message.thinkingSafeOnly)"
          :running="isStreaming(message)"
          :run-status="runStatus"
        />

        <CollapsibleAnswer
          v-if="message.contentMd && !message.redacted"
          :html="renderSafeMarkdown(message.contentMd)"
          :expanded="Boolean(expandedMessageIds[message.messageId])"
          :streaming="isStreaming(message)"
          @toggle="toggleMessageExpanded(message.messageId)"
        />
        <div
          v-else-if="isStreaming(message)"
          class="ai-thinking"
          role="status"
        >
          <LoaderCircle class="ai-spin" aria-hidden="true" />
          <span>AI 正在整理讲解…</span>
        </div>

        <div v-if="message.redacted" class="ai-redacted-note">
          核对本题后可查看讲解。
        </div>

        <div v-if="message.referencedItems.length && !message.redacted" class="ai-refs">
          <span class="ai-refs-label">涉及真题</span>
          <button
            v-for="itemId in message.referencedItems"
            :key="itemId"
            type="button"
            class="ai-ref-chip"
            :data-ai-ref-item="itemId"
            :title="itemId"
            @click="openItem(itemId)"
          >
            {{ formatPaperItemLabel(itemId) }}
          </button>
        </div>

        <AiScenePreview
          v-if="message.scene && !message.redacted"
          :scene="message.scene"
          compact
          :allow-jump="allowJump"
          @open-paper="(payload) => emit('openPaper', payload)"
        />

        <InkUiRenderer
          v-if="uiDocOf(message) && !message.redacted"
          :doc="uiDocOf(message)"
          :state="cardStateOf(`doc:${message.messageId}`)"
          mode="guided_hint"
          :readonly="Boolean(streamingAssistantId && message.messageId === streamingAssistantId)"
          @update-state="(nodeId, value) => handleCardStateUpdate(`doc:${message.messageId}`, nodeId, value)"
          @ask-ai="handleCardAskAi"
          @navigate="handleCardNavigate"
          @notify="handleCardNotify"
        />

        <div v-if="cardDocsByMessage.get(message.messageId)?.length" class="ai-cards">
          <InkUiRenderer
            v-for="entry in cardDocsByMessage.get(message.messageId)"
            :key="entry.key"
            :doc="entry.doc"
            :state="cardStateOf(entry.key)"
            mode="guided_hint"
            :readonly="entry.readonly || Boolean(streamingAssistantId && message.messageId === streamingAssistantId)"
            @update-state="(nodeId, value) => handleCardStateUpdate(entry.key, nodeId, value)"
            @ask-ai="handleCardAskAi"
            @navigate="handleCardNavigate"
            @notify="handleCardNotify"
          />
        </div>
        <p v-if="inlineCardNotice && isStreaming(message) === false && message === messages[messages.length - 1]" class="ai-activity" role="status">
          {{ inlineCardNotice }}
        </p>

        <div v-if="workspaceIdOf(message) && !message.redacted" class="ai-workspace-anchor" data-ai-workspace-anchor>
          <span class="ai-workspace-anchor-label">已生成学习工作区</span>
          <RouterLink
            :to="{ path: '/ai', query: { view: 'workspace', ws: workspaceIdOf(message) } }"
            class="btn-muted ai-workspace-anchor-link"
            data-ai-workspace-open
          >
            打开学习工作区
          </RouterLink>
        </div>

        <div v-if="canFeedback(message)" class="ai-feedback-row" data-ai-feedback :data-message-id="message.messageId">
          <button
            type="button"
            class="ai-feedback-btn ai-copy-btn"
            :title="copiedMessageId === message.messageId ? '已复制' : '复制回答'"
            @click="copyAssistantText(message)"
          >
            <Check v-if="copiedMessageId === message.messageId" :size="12" aria-hidden="true" />
            <Copy v-else :size="12" aria-hidden="true" />
            <span>{{ copiedMessageId === message.messageId ? '已复制' : '复制' }}</span>
          </button>
          <span class="ai-feedback-divider" aria-hidden="true"></span>
          <button
            v-for="option in feedbackOptions"
            :key="option.value"
            type="button"
            class="ai-feedback-btn"
            :class="{ 'is-selected': feedbackStateOf(message.messageId)?.selected === option.value }"
            :disabled="Boolean(feedbackStateOf(message.messageId)?.submitting)"
            :aria-pressed="feedbackStateOf(message.messageId)?.selected === option.value ? 'true' : 'false'"
            data-ai-feedback-choice
            :data-ai-feedback-value="option.value"
            @click="submitFeedback(message, option.value)"
          >
            {{ option.label }}
          </button>
          <span v-if="feedbackStateOf(message.messageId)?.error" class="ai-feedback-error" role="alert" data-ai-feedback-error>
            {{ feedbackStateOf(message.messageId)?.error }}
          </span>
          <span v-else-if="feedbackStateOf(message.messageId)?.selected" class="ai-feedback-done" role="status" data-ai-feedback-done>
            已记录反馈
          </span>
        </div>

        <div v-if="isStreaming(message) && message.contentMd" class="ai-streaming-cursor" aria-hidden="true"></div>
      </template>
    </article>

    <div v-if="streamLabel" class="ai-activity" role="status" aria-live="polite">
      <span class="ai-activity-text">
        <LoaderCircle v-if="streamState === 'connecting' || streamState === 'reconnecting'" class="ai-spin" aria-hidden="true" />
        {{ streamLabel }}
      </span>
    </div>

    <AiConfirmCard
      v-if="pendingConfirm && pendingIsActive"
      :confirm="pendingConfirm"
      @resolve="(decision) => emit('resolveConfirm', decision)"
    />

    <div v-if="fallbackNotice && !messages.some((m) => isFallback(m))" class="ai-fallback-banner" role="note">
      {{ fallbackNotice }}
    </div>
    <div v-if="runError" class="ai-error-banner" role="alert" data-ai-run-error>{{ runError }}</div>
    <div v-if="sendingError" class="ai-error-banner" role="alert" data-ai-send-error>{{ sendingError }}</div>
    <div v-if="actionNotice" class="ai-action-notice" role="status" data-ai-action-notice>{{ actionNotice }}</div>
  </div>
</template>

<style scoped>
.ai-thread {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  font-size: 0.86rem;
  color: var(--paper-ink);
}

.ai-thread-empty {
  padding: 1.2rem 0.8rem;
  text-align: center;
  color: var(--paper-muted);
}

.ai-empty-icon {
  width: 22px;
  height: 22px;
  color: var(--ai);
}

.ai-empty-title {
  margin: 0.4rem 0 0.2rem;
  color: var(--paper-ink);
  font-weight: 700;
}

.ai-empty-hint {
  max-width: 34rem;
  margin: 0 auto;
  font-size: 0.78rem;
  line-height: 1.65;
}

.ai-turn {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-width: 0;
}

.ai-turn.is-user {
  align-items: flex-end;
}

.ai-user-bubble {
  max-width: min(88%, 36rem);
  padding: 0.62rem 0.92rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 1rem 1rem 0.3rem 1rem;
  background: var(--paper-subtle);
  color: var(--paper-ink);
  font-size: 0.9rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.65;
}

.ai-turn.is-system .ai-system-notice {
  padding: 0.45rem 0.65rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.45rem;
  background: var(--paper-subtle);
  color: var(--paper-muted);
  font-size: 0.75rem;
}

.ai-turn-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.ai-turn-author {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  color: var(--ai);
  font-size: 0.78rem;
  font-weight: 700;
}

.ai-turn-icon {
  width: 15px;
  height: 15px;
}

.ai-turn-provenance {
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  font-size: 0.68rem;
  font-weight: 600;
}

.ai-turn-provenance.is-ai {
  background: var(--ai-soft);
  color: var(--ai);
}

.ai-turn-provenance.is-fallback {
  background: var(--warn-bg);
  color: var(--warn);
}

.ai-assistant-content {
  padding-left: 0.05rem;
  font-size: 0.92rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.8;
  color: var(--paper-ink);
}

.ai-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
}

.ai-feedback-divider {
  width: 1px;
  height: 12px;
  background: var(--paper-rule-soft);
}

.ai-thinking {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  color: var(--paper-muted);
  font-size: 0.78rem;
}

.ai-spin {
  width: 14px;
  height: 14px;
  animation: ai-spin 1s linear infinite;
}

@keyframes ai-spin {
  to {
    transform: rotate(360deg);
  }
}

.ai-thinking-chip {
  align-self: flex-start;
  padding: 0.05rem 0.4rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-muted);
  font-size: 0.66rem;
  line-height: 1.4;
}

.ai-btn-icon {
  width: 14px;
  height: 14px;
}

.ai-redacted-note {
  padding: 0.45rem 0.6rem;
  border: 1px solid var(--warn-bd);
  border-radius: 0.45rem;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.75rem;
}

.ai-refs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.72rem;
}

.ai-refs-label {
  color: var(--paper-muted);
}

.ai-ref-chip {
  padding: 0.15rem 0.45rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 0.7rem;
}

.ai-ref-chip:hover {
  border-color: var(--ai-bd);
  color: var(--ai);
}

.ai-cards {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.ai-streaming-cursor {
  width: 0.5rem;
  height: 1rem;
  margin-left: 0.7rem;
  background: var(--ai);
  animation: ai-blink 1s steps(2, start) infinite;
}

@keyframes ai-blink {
  to {
    opacity: 0;
  }
}

.ai-activity {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.74rem;
  color: var(--paper-muted);
}

.ai-activity-text {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.15rem 0.45rem;
  border-radius: 999px;
  background: var(--paper-subtle);
}

.ai-fallback-banner {
  padding: 0.45rem 0.6rem;
  border: 1px solid var(--warn-bd);
  border-left: 3px solid var(--warn);
  border-radius: 0.45rem;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.76rem;
  line-height: 1.55;
}

.ai-error-banner {
  padding: 0.45rem 0.6rem;
  border: 1px solid var(--wrong-bd);
  border-radius: 0.45rem;
  background: var(--wrong-bg);
  color: var(--wrong);
  font-size: 0.76rem;
}

.ai-action-notice {
  padding: 0.35rem 0.55rem;
  border-left: 2px solid var(--ai);
  background: var(--ai-soft);
  color: var(--paper-ink-soft);
  font-size: 0.75rem;
}

.ai-markdown {
  line-height: 1.68;
  overflow-wrap: anywhere;
}

.ai-markdown > :first-child {
  margin-top: 0;
}

.ai-markdown > :last-child {
  margin-bottom: 0;
}

.ai-markdown p,
.ai-markdown ul,
.ai-markdown ol,
.ai-markdown table,
.ai-markdown pre,
.ai-markdown blockquote {
  margin: 0.4rem 0;
}

.ai-markdown h1,
.ai-markdown h2,
.ai-markdown h3,
.ai-markdown h4 {
  margin: 0.5rem 0 0.25rem;
  font-size: 0.9rem;
  color: var(--paper-ink);
}

.ai-markdown ul,
.ai-markdown ol {
  padding-left: 1.25rem;
}

.ai-markdown code {
  padding: 0.05rem 0.3rem;
  border-radius: 0.3rem;
  background: var(--paper-subtle);
  font-size: 0.85em;
}

.ai-markdown pre {
  padding: 0.45rem 0.55rem;
  border-radius: 0.45rem;
  background: var(--paper-subtle);
  overflow-x: auto;
  max-width: 100%;
}

.ai-markdown pre code {
  padding: 0;
  background: transparent;
}

.ai-markdown table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.78rem;
}

.ai-markdown th,
.ai-markdown td {
  padding: 0.28rem 0.4rem;
  border: 1px solid var(--paper-rule-soft);
  text-align: left;
  overflow-wrap: anywhere;
}

.ai-markdown blockquote {
  padding-left: 0.6rem;
  border-left: 3px solid var(--paper-rule);
  color: var(--paper-muted);
}

.ai-markdown img {
  display: none;
}

.ai-markdown a {
  color: var(--ai);
  text-decoration: underline;
  overflow-wrap: anywhere;
}

.ai-workspace-anchor {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding: 0.4rem 0.55rem;
  border: 1px solid var(--ai-bd);
  border-radius: 0.5rem;
  background: var(--ai-soft);
  font-size: 0.76rem;
}

.ai-workspace-anchor-label {
  color: var(--paper-ink);
  font-weight: 600;
}

.ai-workspace-anchor-link {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 0.2rem 0.6rem;
  text-decoration: none;
  font-size: 0.76rem;
}

.ai-feedback-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.72rem;
  color: var(--paper-muted);
}

.ai-feedback-btn {
  min-height: 28px;
  padding: 0.15rem 0.5rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 999px;
  background: var(--paper-bg);
  color: var(--paper-muted);
  font-size: 0.7rem;
  cursor: pointer;
}

.ai-feedback-btn.is-selected {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.ai-feedback-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.ai-feedback-done {
  color: var(--ai);
}

.ai-feedback-error {
  color: var(--wrong);
}
</style>
