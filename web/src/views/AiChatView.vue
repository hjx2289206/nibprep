<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import {
  ArrowLeft,
  BookOpen,
  Check,
  Compass,
  Headphones,
  History,
  LayoutGrid,
  MessageSquarePlus,
  Paperclip,
  Pencil,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-vue-next';
import type { LearningStateResponse } from '@shared/learning/events';
import {
  deleteAiSession,
  listAiSessions,
  renameAiSession,
  type AiClientContext,
  type AiSession,
  type AiTeachingScene,
} from '../api/ai';
import { useAiRuntime } from '../composables/useAiRuntime';
import { useDeviceLayout } from '../composables/useDeviceLayout';
import { fetchLearningState } from '../composables/useLearningTracker';
import { queuePaperScene, useAiStore } from '../stores/ai';
import { formatPaperItemLabel } from '../components/ai/harness';
import AiChatThread from '../components/ai/AiChatThread.vue';
import ThemeToggle from '../components/ThemeToggle.vue';
import AiChatComposer from '../components/ai/AiChatComposer.vue';
import AiWorkspaceView from './AiWorkspaceView.vue';
import VisionDraftAssist from '../components/ai/VisionDraftAssist.vue';
import type { UiAskAiRequest } from '../components/ai/workspaceContext';

const route = useRoute();
const router = useRouter();
const aiStore = useAiStore();
const { isDesktop, isCompact } = useDeviceLayout();

const sessions = ref<AiSession[]>([]);
const sessionsLoading = ref(false);
const sessionsError = ref('');
const listNotice = ref('');
const input = ref('');
const sidebarOpen = ref(false);
const attachOpen = ref(false);
const renamingId = ref<string | null>(null);
const renameText = ref('');
const pendingDeleteId = ref<string | null>(null);
const threadScrollRef = ref<HTMLElement | null>(null);
const pageRef = ref<HTMLElement | null>(null);
const workspaceBannerId = ref('');
const workspaceBannerText = ref('');
const workspaceSyncTick = ref(0);
const learningState = ref<LearningStateResponse | null>(null);

interface StarterCard {
  id: string;
  tag: string;
  title: string;
  desc: string;
  prompt: string;
  icon: 'compass' | 'book' | 'headphones' | 'sparkles';
}

const starterCards = computed<StarterCard[]>(() => {
  const cards: StarterCard[] = [];
  const item = queryString('itemId');
  const recent = learningState.value?.recentFocus?.[0];
  if (item) {
    cards.push({
      id: 'current-item',
      tag: '当前题目',
      title: `深度剖析 ${formatPaperItemLabel(item)}`,
      desc: '拆解原文依据、长难句骨架与干扰项陷阱',
      prompt: `请结合原文证据，深度讲解 ${formatPaperItemLabel(item)} 的解题思路和干扰项陷阱；若尚未解锁答案请先做引导。`,
      icon: 'book',
    });
  } else if (recent?.refs?.itemId) {
    const recentItemId = recent.refs.itemId;
    cards.push({
      id: 'recent-focus',
      tag: '继续上次',
      title: `复盘 ${formatPaperItemLabel(recentItemId)}`,
      desc: '读取最近作答与查词轨迹，直击卡点原因',
      prompt: `帮我复盘刚刚做的 ${formatPaperItemLabel(recentItemId)}，结合我刚才的作答和查词记录分析问题出在哪里。`,
      icon: 'compass',
    });
  }
  cards.push({
    id: 'weakness-radar',
    tag: '讲一道错题',
    title: '诊断近期薄弱项并出 5 分钟微练',
    desc: '结合近期错题找出失分点，生成 5 分钟专项练习',
    prompt: '请读取我最近的学习记录与错题画像，诊断最容易提分的 1-2 个薄弱点，并为我创建一个 5 分钟互动微训练工作区。',
    icon: 'sparkles',
  });
  cards.push({
    id: 'listening-microscope',
    tag: '练一句听力',
    title: '真题原音精听与连读辨音',
    desc: '针对听不清的转折句、连读弱读做变速精听听写',
    prompt: '帮我找出最近听力里反复重听或易错的句子，用真实原音做一个精听与连读弱读辨音练习。',
    icon: 'headphones',
  });
  cards.push({
    id: 'vocab-contrast',
    tag: '四级易混词',
    title: '高频易混词真题语境对照',
    desc: '结合生词本里反复查的词，生成真题例句对比表',
    prompt: '请结合我的生词本和反复查询记录，挑出 4 组最容易混淆的四级词汇，生成真题语境辨析对照卡片。',
    icon: 'book',
  });
  return cards.slice(0, 4);
});

function triggerStarter(card: StarterCard): void {
  if (busy.value) return;
  input.value = card.prompt;
  void sendMessage();
}

function queryString(key: string): string {
  const value = route.query[key];
  return typeof value === 'string' ? value.trim() : '';
}

const routeContextQuery = computed(() => {
  const keys = ['paperId', 'paperVersion', 'materialId', 'segmentId', 'attemptId', 'itemId', 'selection', 'workspaceId'] as const;
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = queryString(key);
    if (value) out[key] = value;
  }
  return out;
});

const contextChips = computed(() => {
  const chips: Array<{ label: string; value: string }> = [];
  const paper = queryString('paperId');
  const item = queryString('itemId');
  const segment = queryString('segmentId');
  const selection = queryString('selection');
  const workspace = queryString('workspaceId');
  if (paper) chips.push({ label: '试卷', value: formatPaperItemLabel(paper) });
  if (item) chips.push({ label: '题目', value: formatPaperItemLabel(item) });
  if (segment) {
    const segMatch = /^CET4-2025-(06|12)-([123])-SEG-([A-Za-z0-9]+)$/.exec(segment);
    chips.push({
      label: '听力段',
      value: segMatch ? `${Number(segMatch[1])}月第${segMatch[2]}套 · ${segMatch[3]}` : formatPaperItemLabel(segment),
    });
  }
  if (selection) chips.push({ label: '圈选', value: selection.slice(0, 32) });
  if (workspace) chips.push({ label: '工作区', value: workspace });
  return chips;
});

function getContext(): Partial<AiClientContext> {
  const context: Partial<AiClientContext> = {};
  for (const [key, value] of Object.entries(routeContextQuery.value)) {
    if (key === 'selection') context.selection = { text: value };
    else if (key === 'itemId') context.itemId = value;
    else if (key === 'paperId') context.paperId = value;
    else if (key === 'paperVersion') context.paperVersion = value;
    else if (key === 'materialId') context.materialId = value;
    else if (key === 'segmentId') context.segmentId = value;
    else if (key === 'attemptId') context.attemptId = value;
    else if (key === 'workspaceId') context.workspaceId = value;
  }
  if (queryString('itemId') && !context.visibleAnchors) {
    context.visibleAnchors = { itemIds: [queryString('itemId')] };
  }
  return context;
}

const workspaceViewOpen = computed(() => queryString('view') === 'workspace' || Boolean(queryString('ws')));
const activeWorkspaceId = computed(() => queryString('ws'));

function workspaceQuery(nextView: 'chat' | 'workspace', ws?: string): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(route.query)) {
    if (key === 'view' || key === 'ws') continue;
    if (typeof value === 'string' && value) next[key] = value;
  }
  if (nextView === 'workspace') next.view = 'workspace';
  if (ws) next.ws = ws;
  return next;
}

function openWorkspaceView(ws?: string): void {
  void router.replace({ path: '/ai', query: workspaceQuery('workspace', ws) });
}

function openWorkspaceInPage(id: string): void {
  openWorkspaceView(id);
}

function backToWorkspaceList(): void {
  openWorkspaceView();
}

function showChatView(): void {
  if (!workspaceViewOpen.value) return;
  void router.replace({ path: '/ai', query: workspaceQuery('chat') });
}

const runtime = useAiRuntime({
  getContext,
  persistKey: 'inkprep.ai.chat.persisted',
  acceptSceneAsChatCard: true,
  onEvent: (event) => {
    if (event.event !== 'workspace_changed') return;
    const data = event.data as Record<string, unknown>;
    const workspaceId = typeof data.workspaceId === 'string' ? data.workspaceId : '';
    if (!workspaceId) return;
    workspaceBannerId.value = workspaceId;
    workspaceBannerText.value = data.action === 'patch' ? 'AI 已更新学习工作区。' : 'AI 已生成学习工作区。';
    workspaceSyncTick.value += 1;
    if (isDesktop.value) {
      openWorkspaceInPage(workspaceId);
    }
  },
  onRunFinished: () => {
    void loadSessions();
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
  sessionId,
  sessionTitle,
  thinkingMode,
  teachingStyle,
  setThinkingMode,
  setTeachingStyle,
} = runtime;

const activeTitle = computed(
  () => sessionTitle.value || sessions.value.find((s) => s.sessionId === sessionId.value)?.title || '新对话',
);

function formatTime(value: string | null): string {
  if (!value) return '';
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '';
  const diff = Date.now() - time;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

async function loadSessions() {
  sessionsLoading.value = true;
  sessionsError.value = '';
  try {
    sessions.value = await listAiSessions();
  } catch (err) {
    sessionsError.value = err instanceof Error ? err.message : '会话列表加载失败';
  } finally {
    sessionsLoading.value = false;
  }
}

async function selectSession(session: AiSession) {
  if (busy.value || runtime.runActive.value) {
    listNotice.value = '当前回答进行中，请先停止或等待完成后再切换会话。';
    return;
  }
  listNotice.value = '';
  try {
    await runtime.loadSession(session.sessionId, queryString('attemptId') || undefined);
    sidebarOpen.value = false;
  } catch (err) {
    listNotice.value = err instanceof Error ? err.message : '会话加载失败';
  }
}

function newSession() {
  if (runtime.canStop.value) void runtime.stop();
  runtime.newConversationState();
  listNotice.value = '';
  sidebarOpen.value = false;
  input.value = '';
  if (!isDesktop.value && workspaceViewOpen.value) showChatView();
  // One click creates a blank draft; the first question creates and auto-names the session.
}

function beginRename(session: AiSession) {
  renamingId.value = session.sessionId;
  renameText.value = session.title;
  pendingDeleteId.value = null;
}

async function saveRename(session: AiSession) {
  const title = renameText.value.trim();
  if (!title) {
    listNotice.value = '会话标题不能为空。';
    return;
  }
  try {
    const updated = await renameAiSession(session.sessionId, title);
    sessions.value = sessions.value.map((item) => (item.sessionId === updated.sessionId ? updated : item));
    if (sessionId.value === updated.sessionId) sessionTitle.value = updated.title;
    renamingId.value = null;
  } catch (err) {
    listNotice.value = err instanceof Error ? err.message : '重命名失败';
  }
}

async function confirmDelete(session: AiSession) {
  try {
    await deleteAiSession(session.sessionId);
    sessions.value = sessions.value.filter((item) => item.sessionId !== session.sessionId);
    if (sessionId.value === session.sessionId) runtime.newConversationState();
    pendingDeleteId.value = null;
  } catch (err) {
    listNotice.value = err instanceof Error ? err.message : '删除会话失败';
  }
}

async function sendMessage() {
  const text = input.value.trim();
  if (!text || busy.value) return;
  const ok = await runtime.sendMessage(text);
  if (ok) {
    input.value = '';
    void loadSessions();
    if (!isDesktop.value && workspaceViewOpen.value) showChatView();
  }
}

function stop() {
  void runtime.stop();
}

function applyVisionDraft(text: string) {
  if (!text.trim()) return;
  input.value = text;
  attachOpen.value = false;
  listNotice.value = '已将家庭 Vision 结果填入待核对输入框，请核对修改后再发送。';
}

async function reconnect() {
  try {
    await runtime.reconnect();
  } catch (err) {
    listNotice.value = err instanceof Error ? err.message : '重连失败';
  }
}

function openPaper(payload: { itemId?: string; scene?: AiTeachingScene }) {
  const scene = payload.scene ?? undefined;
  if (scene) {
    try {
      queuePaperScene(scene);
    } catch {
      // If queueing fails we still navigate to the target paper; the scene degrades to text.
    }
  }
  const target = (scene as unknown as {
    target?: { paperId?: string; materialId?: string; segmentId?: string; itemId?: string };
  } | undefined)?.target;
  const itemId = payload.itemId ?? target?.itemId ?? queryString('itemId');
  const paperId = target?.paperId ?? queryString('paperId');
  const materialId = target?.materialId ?? queryString('materialId');
  const segmentId = target?.segmentId ?? queryString('segmentId');
  if (segmentId) {
    const fixture = paperId ? `${paperId}|${segmentId}` : segmentId;
    void router.push({
      path: '/listening',
      query: { fixture, ...(itemId ? { item: itemId } : {}) },
    });
    return;
  }
  if (materialId && paperId) {
    void router.push({
      path: '/practice',
      query: { fixture: `${paperId}|${materialId}`, ...(itemId ? { item: itemId } : {}) },
    });
    return;
  }
  if (itemId) {
    void router.push({ path: '/practice', query: { item: itemId } });
    return;
  }
  void router.push('/practice');
}

function handleCardAskAi(request: UiAskAiRequest): void {
  const prompt = request.prompt?.trim();
  if (!prompt || busy.value) return;
  input.value = prompt;
  void sendMessage();
}

function handleCardNavigate(target: string, params: Record<string, string>): void {
  if (target === 'open_workspace') {
    const id = params.workspaceId || params.id;
    if (id) openWorkspaceView(id);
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
  openPaper({ itemId: params.itemId });
}

let lastHandledPromptKey = '';

async function consumePromptQuery(): Promise<void> {
  const prefillPrompt = queryString('prompt');
  if (!prefillPrompt) return;
  const autoSend = queryString('autoSend') === '1';
  const key = `${prefillPrompt}::${autoSend ? '1' : '0'}::${queryString('workspaceId')}::${queryString('itemId')}`;
  if (key === lastHandledPromptKey) return;
  lastHandledPromptKey = key;
  if (!isDesktop.value && workspaceViewOpen.value) showChatView();
  input.value = prefillPrompt;
  const cleanedQuery: Record<string, string> = {};
  for (const [k, v] of Object.entries(route.query)) {
    if (k === 'prompt' || k === 'autoSend') continue;
    if (typeof v === 'string' && v) cleanedQuery[k] = v;
  }
  void router.replace({ path: '/ai', query: cleanedQuery });
  if (autoSend) await sendMessage();
}

watch(
  () => [route.query.prompt, route.query.autoSend, route.query.workspaceId, route.query.itemId] as const,
  ([prompt]) => {
    if (typeof prompt === 'string' && prompt.trim()) {
      void consumePromptQuery();
    }
  },
);

function scrollThreadToBottom() {
  const el = threadScrollRef.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

let viewportFrame = 0;
let viewportTimer: number | null = null;

function syncPageHeight(): void {
  const el = pageRef.value;
  if (!el || typeof window === 'undefined') return;
  const vv = window.visualViewport;
  const keyboardOpen = Boolean(vv && vv.height > 0 && vv.height < window.innerHeight - 80);
  if (!keyboardOpen || !vv) {
    el.style.removeProperty('--ai-page-h');
    return;
  }
  const rect = el.getBoundingClientRect();
  const parent = el.parentElement;
  let parentContent = window.innerHeight;
  if (parent) {
    const style = window.getComputedStyle(parent);
    const padTop = Number.parseFloat(style.paddingTop) || 0;
    const padBottom = Number.parseFloat(style.paddingBottom) || 0;
    parentContent = Math.max(200, parent.clientHeight - padTop - padBottom);
  }
  const visibleAvailable = Math.max(200, Math.floor((vv.offsetTop ?? 0) + vv.height - rect.top));
  const available = Math.min(parentContent, visibleAvailable);
  el.style.setProperty('--ai-page-h', `${available}px`);
}

function schedulePageHeightSync(): void {
  if (typeof window === 'undefined') return;
  if (viewportFrame) window.cancelAnimationFrame(viewportFrame);
  viewportFrame = window.requestAnimationFrame(() => {
    viewportFrame = 0;
    syncPageHeight();
  });
  if (viewportTimer !== null) window.clearTimeout(viewportTimer);
  viewportTimer = window.setTimeout(() => {
    viewportTimer = null;
    syncPageHeight();
  }, 260);
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && sidebarOpen.value) sidebarOpen.value = false;
}

watch(
  () => [
    messages.value.length,
    runtime.streamingText.value,
    runtime.pendingConfirm.value?.submitting,
    runtime.currentSteps.value.length,
  ],
  async () => {
    await nextTick();
    scrollThreadToBottom();
  },
);

onMounted(async () => {
  window.addEventListener('resize', schedulePageHeightSync, { passive: true });
  window.addEventListener('orientationchange', schedulePageHeightSync);
  window.visualViewport?.addEventListener('resize', schedulePageHeightSync);
  window.visualViewport?.addEventListener('scroll', schedulePageHeightSync);
  window.addEventListener('keydown', handleKeydown);
  schedulePageHeightSync();
  await nextTick();
  syncPageHeight();
  await loadSessions();
  void fetchLearningState().then((res) => {
    learningState.value = res;
  }).catch(() => undefined);
  await runtime.restore();
  if (!sessionId.value && queryString('session')) {
    try {
      await runtime.loadSession(queryString('session'), queryString('attemptId') || undefined);
    } catch {
      // Ignore stale link; the empty state remains usable.
    }
  }
  await consumePromptQuery();
  await nextTick();
  scrollThreadToBottom();
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', schedulePageHeightSync);
  window.removeEventListener('orientationchange', schedulePageHeightSync);
  window.visualViewport?.removeEventListener('resize', schedulePageHeightSync);
  window.visualViewport?.removeEventListener('scroll', schedulePageHeightSync);
  window.removeEventListener('keydown', handleKeydown);
  if (viewportFrame) window.cancelAnimationFrame(viewportFrame);
  if (viewportTimer !== null) window.clearTimeout(viewportTimer);
});
</script>

<template>
  <div
    ref="pageRef"
    class="page-shell ai-chat-page"
    :style="{ height: 'var(--ai-page-h, 100%)', maxHeight: 'var(--ai-page-h, 100%)' }"
    data-ai-chat-page
  >
    <header class="ai-chat-top panel">
      <div class="ai-chat-top-main">
        <div class="ai-chat-heading">
          <h1 class="ai-chat-title">AI 老师</h1>
          <p class="ai-chat-subtitle">
            {{ activeTitle }}
          </p>
        </div>
        <div class="ai-chat-top-actions">
          <ThemeToggle v-if="isCompact" compact />
          <button
            type="button"
            class="btn-muted ai-chat-icon-action ai-chat-history-btn"
            data-ai-history-toggle
            aria-label="历史会话"
            :aria-expanded="sidebarOpen ? 'true' : 'false'"
            @click="sidebarOpen = !sidebarOpen"
          >
            <History class="ai-chat-btn-icon" aria-hidden="true" />
            <span class="ai-chat-action-text">历史</span>
          </button>
          <RouterLink
            :to="{ path: '/ai', query: workspaceQuery('workspace', activeWorkspaceId || undefined) }"
            class="btn-muted ai-chat-settings-link"
            data-ai-workspace-link
          >
            <LayoutGrid class="ai-chat-btn-icon" aria-hidden="true" />
            <span class="ai-chat-action-text">工作区</span>
          </RouterLink>
          <RouterLink to="/ai/profile" class="btn-muted ai-chat-settings-link ai-chat-profile-link" data-ai-profile-link>
            <SlidersHorizontal class="ai-chat-btn-icon" aria-hidden="true" />
            <span class="ai-chat-action-text">档案</span>
          </RouterLink>
        </div>
      </div>

      <div v-if="contextChips.length" class="ai-chat-context" data-ai-context-bar>
        <span v-for="chip in contextChips" :key="chip.label" class="ai-context-chip">
          <span class="ai-context-key">{{ chip.label }}</span>
          {{ chip.value }}
        </span>
      </div>

      <div v-if="workspaceBannerId" class="ai-chat-workspace-banner" role="status" data-ai-workspace-banner>
        <span>{{ workspaceBannerText }}</span>
        <div class="ai-chat-workspace-banner-actions">
          <RouterLink
            :to="{ path: '/ai', query: { view: 'workspace', ws: workspaceBannerId } }"
            class="btn-muted ai-chat-workspace-link"
            data-ai-workspace-open
          >
            打开学习工作区
          </RouterLink>
          <button
            type="button"
            class="btn-muted ai-chat-workspace-close"
            aria-label="关闭工作区提示"
            @click="workspaceBannerId = ''"
          >
            <X class="ai-chat-btn-icon" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>

    <div class="ai-chat-layout" :class="{ 'is-workspace-mode': workspaceViewOpen }">
      <aside
        class="ai-session-sidebar panel"
        :class="{ 'is-open': sidebarOpen }"
        aria-label="AI 会话列表"
        data-ai-session-sidebar
      >
        <div class="ai-session-sidebar-head">
          <span class="ai-session-sidebar-title">会话</span>
          <button
            type="button"
            class="btn-muted ai-session-close"
            aria-label="关闭会话列表"
            @click="sidebarOpen = false"
          >
            <X class="ai-chat-btn-icon" aria-hidden="true" />
          </button>
        </div>
        <p v-if="sessionsError" class="ai-chat-error" role="alert">{{ sessionsError }}</p>
        <p v-if="listNotice" class="ai-chat-notice" role="status">{{ listNotice }}</p>
        <div v-if="sessionsLoading && sessions.length === 0" class="ai-session-empty">正在加载会话…</div>
        <div v-else-if="sessions.length === 0" class="ai-session-empty">
          暂无对话
        </div>
        <ul v-else class="ai-session-list">
          <li
            v-for="session in sessions"
            :key="session.sessionId"
            class="ai-session-item"
            :class="{ 'is-active': session.sessionId === sessionId }"
            :data-ai-session-id="session.sessionId"
          >
            <template v-if="renamingId === session.sessionId">
              <form class="ai-session-rename" @submit.prevent="saveRename(session)">
                <input
                  v-model="renameText"
                  class="ai-session-rename-input"
                  maxlength="80"
                  aria-label="会话标题"
                  data-ai-rename-input
                />
                <button type="submit" class="ai-session-icon-btn" aria-label="保存标题" data-ai-rename-save>
                  <Check class="ai-chat-btn-icon" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="ai-session-icon-btn"
                  aria-label="取消重命名"
                  @click="renamingId = null"
                >
                  <X class="ai-chat-btn-icon" aria-hidden="true" />
                </button>
              </form>
            </template>
            <template v-else-if="pendingDeleteId === session.sessionId">
              <div class="ai-session-delete-confirm">
                <span>删除「{{ session.title }}」及全部消息？已保存的学习工作区不会删除。</span>
                <div class="ai-session-delete-actions">
                  <button
                    type="button"
                    class="btn-muted ai-session-mini"
                    data-ai-delete-confirm
                    @click="confirmDelete(session)"
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    class="btn-muted ai-session-mini"
                    @click="pendingDeleteId = null"
                  >
                    取消
                  </button>
                </div>
              </div>
            </template>
            <template v-else>
              <button
                type="button"
                class="ai-session-main"
                :aria-current="session.sessionId === sessionId ? 'true' : undefined"
                @click="selectSession(session)"
              >
                <span class="ai-session-title">{{ session.title }}</span>
                <span class="ai-session-meta">
                  {{ session.messageCount ?? 0 }} 条 · {{ formatTime(session.updatedAt) }}
                </span>
              </button>
              <div class="ai-session-actions">
                <button
                  type="button"
                  class="ai-session-icon-btn"
                  :aria-label="`重命名会话 ${session.title}`"
                  @click="beginRename(session)"
                >
                  <Pencil class="ai-chat-btn-icon" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="ai-session-icon-btn"
                  :aria-label="`删除会话 ${session.title}`"
                  @click="pendingDeleteId = session.sessionId"
                >
                  <Trash2 class="ai-chat-btn-icon" aria-hidden="true" />
                </button>
              </div>
            </template>
          </li>
        </ul>
      </aside>

      <main class="ai-chat-main panel" data-ai-chat-main>
        <div ref="threadScrollRef" class="ai-chat-scroll" data-ai-chat-scroll>
          <div v-if="streamState === 'error' || runError" class="ai-chat-reconnect" role="alert">
            <span>{{ runError || 'AI 连接已断开' }}</span>
            <button type="button" class="btn-muted" data-ai-reconnect @click="reconnect">
              <RefreshCw class="ai-chat-btn-icon" aria-hidden="true" />
              重连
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
            allow-jump
            @resolve-confirm="runtime.resolveConfirm"
            @open-paper="openPaper"
            @ask-ai="handleCardAskAi"
            @navigate="handleCardNavigate"
          >
            <template #empty>
              <div class="ai-hero">
                <h2 class="ai-hero-title">今天想先攻克哪一块？</h2>
                <div class="ai-starter-grid">
                  <button
                    v-for="card in starterCards"
                    :key="card.id"
                    type="button"
                    class="ai-starter-card"
                    :disabled="busy"
                    @click="triggerStarter(card)"
                  >
                    <span class="ai-starter-top">
                      <Compass v-if="card.icon === 'compass'" :size="14" aria-hidden="true" />
                      <Headphones v-else-if="card.icon === 'headphones'" :size="14" aria-hidden="true" />
                      <Sparkles v-else-if="card.icon === 'sparkles'" :size="14" aria-hidden="true" />
                      <BookOpen v-else :size="14" aria-hidden="true" />
                      <span class="ai-starter-tag">{{ card.tag }}</span>
                    </span>
                    <span class="ai-starter-title">{{ card.title }}</span>
                    <span class="ai-starter-desc">{{ card.desc }}</span>
                  </button>
                </div>
              </div>
            </template>
          </AiChatThread>
        </div>

        <div v-if="attachOpen" class="ai-chat-attach-panel">
          <VisionDraftAssist
            :kind="queryString('paperId') ? 'essay_photo' : 'upload'"
            :paper-id="queryString('paperId') || undefined"
            :attempt-id="queryString('attemptId') || undefined"
            :purpose="queryString('paperId') ? 'essay_annotation' : 'handwriting_ocr'"
            :content-scopes="queryString('paperId') ? ['essay_photo'] : ['private_upload']"
            compact
            title="上传手写稿或图片（仅作待核对草稿）"
            @apply-draft="applyVisionDraft"
          />
        </div>

        <div class="ai-chat-composer-wrap">
          <AiChatComposer
            v-model="input"
            :busy="busy"
            :can-stop="canStop"
            :thinking-mode="thinkingMode"
            :teaching-style="teachingStyle"
            :placeholder="
              queryString('itemId')
                ? '问这道题的依据、思路或让 AI 回到真卷讲解…'
                : '直接问题目、句子，或让 AI 帮你梳理复习…'
            "
            @update:thinking-mode="setThinkingMode"
            @update:teaching-style="setTeachingStyle"
            @send="sendMessage"
            @stop="stop"
          >
            <template #tools>
              <button
                type="button"
                class="ai-dock-attach-btn"
                :class="{ 'is-active': attachOpen }"
                :aria-expanded="attachOpen"
                title="上传手写稿或题目图片"
                data-ai-attach-toggle
                @click="attachOpen = !attachOpen"
              >
                <Paperclip :size="13" aria-hidden="true" />
                <span>图片</span>
              </button>
            </template>
            <template #row-actions>
              <button
                type="button"
                class="ai-composer-new"
                data-ai-new-session
                aria-label="新对话"
                title="新对话"
                @click="newSession"
              >
                <MessageSquarePlus class="ai-chat-btn-icon" aria-hidden="true" />
              </button>
            </template>
          </AiChatComposer>
        </div>
      </main>

      <section class="ai-workspace-pane panel" data-ai-workspace-pane>
        <div class="ai-workspace-pane-head">
          <button
            type="button"
            class="btn-muted ai-workspace-chat-back"
            data-ai-mode-chat
            @click="showChatView"
          >
            <ArrowLeft class="ai-chat-btn-icon" aria-hidden="true" />
            返回对话
          </button>
          <span class="ai-workspace-pane-title">学习工作区</span>
        </div>
        <div class="ai-workspace-pane-body">
          <AiWorkspaceView
            v-if="isDesktop || workspaceViewOpen"
            :workspace-id="activeWorkspaceId"
            :sync-tick="workspaceSyncTick"
            embedded
            @select-workspace="openWorkspaceInPage"
            @back="backToWorkspaceList"
          />
        </div>
      </section>
    </div>
    <button
      v-if="sidebarOpen"
      type="button"
      class="ai-sidebar-backdrop"
      aria-label="关闭会话列表"
      @click="sidebarOpen = false"
    ></button>
  </div>
</template>

<style scoped>
.ai-chat-page {
  max-width: 78rem;
  height: var(--ai-page-h, 100%);
  max-height: var(--ai-page-h, 100%);
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.55rem clamp(0.6rem, 2vw, 1.1rem) max(0.55rem, env(safe-area-inset-bottom));
  box-sizing: border-box;
  overflow: hidden;
}

.ai-chat-top {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  margin-bottom: 0;
  padding: 0.5rem 0.65rem;
}

.ai-chat-top-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.55rem;
}

.ai-chat-title {
  margin: 0;
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 1.2rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.ai-chat-subtitle {
  margin: 0.15rem 0 0;
  color: var(--paper-muted);
  font-size: 0.74rem;
}

.ai-chat-top-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.ai-chat-btn-icon {
  width: 15px;
  height: 15px;
}

.ai-chat-settings-link,
.ai-chat-new,
.ai-chat-icon-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  min-height: 36px;
  padding: 0 0.55rem;
  text-decoration: none;
  font-size: 0.78rem;
  min-width: 0;
}

.ai-chat-context {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.ai-context-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.1rem 0.45rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-bg);
  color: var(--paper-ink-soft);
  font-size: 0.7rem;
}

.ai-context-key {
  color: var(--paper-muted);
}

.ai-chat-layout {
  flex: 1 1 auto;
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
  gap: 0.6rem;
  align-items: stretch;
  min-height: 0;
}

.ai-session-sidebar {
  position: fixed;
  top: 0;
  bottom: 0;
  left: 0;
  z-index: 80;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  width: min(21rem, calc(100vw - 2rem));
  height: 100dvh;
  min-width: 0;
  max-height: none;
  padding: max(0.8rem, env(safe-area-inset-top)) 0.75rem max(0.8rem, env(safe-area-inset-bottom));
  box-sizing: border-box;
  overflow: auto;
  border-radius: 0;
  border-left: 0;
  border-block: 0;
  transform: translateX(-103%);
  visibility: hidden;
  pointer-events: none;
  transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), visibility 0.22s;
  box-shadow: 18px 0 48px -30px rgba(0, 0, 0, 0.55);
  background: var(--paper-surface);
}

.ai-session-sidebar.is-open {
  transform: translateX(0);
  visibility: visible;
  pointer-events: auto;
}

.ai-sidebar-backdrop {
  position: fixed;
  inset: 0;
  z-index: 79;
  min-width: 0;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: rgba(20, 19, 18, 0.34);
}

.ai-session-sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.ai-session-sidebar-title {
  font-size: 0.82rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.ai-session-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 0 0.4rem;
}

.ai-session-list {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ai-session-item {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.3rem 0.35rem;
  border: 1px solid transparent;
  border-radius: 0.5rem;
}

.ai-session-item.is-active {
  border-color: var(--select-bd);
  background: var(--select-bg);
}

.ai-session-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.1rem;
  padding: 0.15rem 0.2rem;
  border: 0;
  background: transparent;
  color: var(--paper-ink);
  text-align: left;
}

.ai-session-title {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.78rem;
  font-weight: 600;
}

.ai-session-meta {
  color: var(--paper-muted);
  font-size: 0.66rem;
}

.ai-session-actions {
  display: inline-flex;
  gap: 0.1rem;
  flex: none;
}

.ai-session-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 30px;
  min-height: 30px;
  border: 1px solid transparent;
  border-radius: 0.35rem;
  background: transparent;
  color: var(--paper-muted);
}

.ai-session-icon-btn:hover {
  background: var(--paper-subtle);
  color: var(--paper-ink);
}

.ai-session-rename {
  display: flex;
  align-items: center;
  gap: 0.2rem;
  flex: 1 1 auto;
  min-width: 0;
}

.ai-session-rename-input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 30px;
  padding: 0 0.35rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.35rem;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.75rem;
}

.ai-session-delete-confirm {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  width: 100%;
  font-size: 0.72rem;
  color: var(--paper-ink-soft);
}

.ai-session-delete-actions {
  display: flex;
  gap: 0.25rem;
}

.ai-session-mini {
  min-height: 28px;
  padding: 0 0.4rem;
  font-size: 0.68rem;
}

.ai-session-empty {
  padding: 0.6rem 0.2rem;
  color: var(--paper-muted);
  font-size: 0.74rem;
  line-height: 1.5;
}

.ai-chat-main {
  display: flex;
  flex-direction: column;
  gap: 0;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  padding: 0;
}

.ai-chat-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  padding: 1rem clamp(0.9rem, 3vw, 1.8rem);
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.ai-chat-scroll :deep(.ai-thread) {
  flex: 1 0 auto;
  width: 100%;
  max-width: 760px;
  margin-inline: auto;
}

.ai-chat-composer-wrap {
  width: 100%;
  max-width: 790px;
  margin-inline: auto;
}

.ai-hero {
  width: 100%;
  max-width: 680px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 0.45rem;
}

.ai-hero-title {
  margin: 0;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: clamp(1.2rem, 1.05rem + 0.6vw, 1.5rem);
  font-weight: 700;
  color: var(--paper-ink);
}

.ai-hero-sub {
  margin: 0 0 0.65rem;
  font-size: 0.8rem;
  color: var(--paper-muted);
}

.ai-starter-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.6rem;
  width: 100%;
  text-align: left;
}

@media (max-width: 640px) {
  .ai-starter-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.ai-starter-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.28rem;
  padding: 0.72rem 0.82rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.8rem;
  background: var(--paper-surface);
  color: var(--paper-ink);
  transition: border-color 0.14s ease, transform 0.14s ease, background-color 0.14s ease;
}

.ai-starter-card:hover:not(:disabled) {
  border-color: var(--ai-bd);
  background: color-mix(in srgb, var(--ai-soft) 50%, var(--paper-surface));
  transform: translateY(-1px);
}

.ai-starter-top {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  color: var(--ai);
  font-size: 0.7rem;
  font-weight: 600;
}

.ai-starter-title {
  font-size: 0.84rem;
  font-weight: 600;
  line-height: 1.35;
  color: var(--paper-ink);
}

.ai-starter-desc {
  font-size: 0.73rem;
  line-height: 1.45;
  color: var(--paper-muted);
}

.ai-dock-attach-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.22rem;
  min-height: 28px;
  min-width: 0;
  padding: 0 0.52rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 999px;
  background: transparent;
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
  font-weight: 500;
}

.ai-dock-attach-btn:hover,
.ai-dock-attach-btn.is-active {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.ai-chat-scroll :deep(.ai-thread-empty) {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 1.5rem 0.8rem;
}

.ai-chat-reconnect {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
  padding: 0.4rem 0.55rem;
  border: 1px solid var(--warn-bd);
  border-radius: 0.45rem;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.76rem;
}

.ai-chat-error {
  margin: 0;
  color: var(--wrong);
  font-size: 0.75rem;
}

.ai-chat-notice {
  margin: 0;
  color: var(--paper-ink-soft);
  font-size: 0.74rem;
}

.ai-chat-attach-panel {
  flex: 0 0 auto;
  max-height: min(36dvh, 18rem);
  overflow: auto;
  padding: 0.5rem 0.8rem;
  border-top: 1px solid var(--paper-rule-soft);
  background: var(--paper-surface);
}

.ai-chat-composer-wrap {
  flex: 0 0 auto;
  padding: 0.45rem 0.8rem 0.2rem;
  border-top: 1px solid var(--paper-rule-soft);
  background: var(--paper-surface);
}

.ai-chat-composer-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.ai-chat-tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 32px;
  padding: 0 0.5rem;
  font-size: 0.72rem;
}

.ai-chat-tool-hint {
  color: var(--paper-muted);
  font-size: 0.7rem;
}


.ai-empty-title {
  margin: 0 0 0.25rem;
  color: var(--paper-ink);
  font-size: 0.95rem;
  font-weight: 700;
}

.ai-empty-hint {
  margin: 0 auto;
  max-width: 32rem;
  font-size: 0.78rem;
  line-height: 1.65;
}

.ai-quick-prompts {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.35rem;
  margin-top: 0.6rem;
}

.ai-quick-prompt {
  max-width: 100%;
  padding: 0.35rem 0.65rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 0.75rem;
  text-align: left;
}

.ai-quick-prompt:hover {
  border-color: var(--ai-bd);
  color: var(--ai);
}

.ai-workspace-pane {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  min-width: 0;
  min-height: 0;
  padding: 0.5rem 0.6rem;
  overflow: hidden;
}

.ai-workspace-pane-head {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex: 0 0 auto;
}

.ai-workspace-chat-back {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 32px;
  padding: 0 0.45rem;
  font-size: 0.74rem;
}

.ai-workspace-pane-title {
  color: var(--paper-ink);
  font-size: 0.8rem;
  font-weight: 700;
}

.ai-workspace-pane-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}

@media (min-width: 1024px) {
  .ai-workspace-chat-back {
    display: none;
  }

  .ai-workspace-pane-head {
    display: none;
  }
}

@media (max-width: 1023.98px) {
  .ai-chat-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .ai-chat-layout .ai-workspace-pane {
    display: none;
  }

  .ai-chat-layout.is-workspace-mode .ai-chat-main {
    display: none;
  }

  .ai-chat-layout.is-workspace-mode .ai-workspace-pane {
    display: flex;
    overflow: hidden;
  }
}

@media (max-width: 640px) {
  .ai-chat-page {
    padding: 0.35rem 0.4rem max(0.35rem, env(safe-area-inset-bottom));
  }

  .ai-chat-top {
    padding: 0.45rem 0.5rem;
  }

  .ai-chat-top-actions {
    gap: 0.25rem;
  }

  .ai-chat-settings-link,
  .ai-chat-new,
  .ai-chat-icon-action {
    padding: 0 0.45rem;
    font-size: 0.74rem;
  }

  .ai-chat-profile-link .ai-chat-action-text,
  .ai-chat-history-btn .ai-chat-action-text,
  .ai-chat-settings-link .ai-chat-action-text {
    display: none;
  }

  .ai-chat-scroll {
    padding: 0.55rem 0.5rem;
  }

  .ai-chat-composer-wrap {
    padding: 0.4rem 0.5rem 0.15rem;
  }

  .ai-chat-attach-panel {
    padding: 0.45rem 0.5rem;
  }
}

.ai-chat-workspace-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding: 0.35rem 0.5rem;
  border: 1px solid var(--ai-bd);
  border-radius: 0.5rem;
  background: var(--ai-soft);
  color: var(--paper-ink);
  font-size: 0.76rem;
}

.ai-chat-workspace-banner-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
}

.ai-chat-workspace-link {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 0.2rem 0.55rem;
  text-decoration: none;
  font-size: 0.74rem;
}

.ai-chat-workspace-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 30px;
  padding: 0 0.35rem;
}
</style>
