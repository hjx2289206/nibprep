import { computed, ref } from 'vue';
import { PAGE_ACTIONS, type ClientActionClientStatus } from '@shared/ai/pageActionConstants';
import {
  createAiRun,
  getAiRun,
  getAiSession,
  isActiveAiRunStatus,
  resolveAiApproval,
  sendAiClientAck,
  streamAiRun,
  cancelAiRun,
  type AiClientContext,
  type AiMessage,
  type AiRunEvent,
  type AiRunStatus,
  type AiTeachingScene,
  type AiTeachingStyle,
  type AiThinkingMode,
  type AiToolStep,
} from '../api/ai';
import {
  normalizeToolStep,
  normalizeToolSteps,
  runErrorMessage,
  sanitizeThinkingSummary,
} from '../components/ai/harness';
import { useAiStore } from '../stores/ai';

export type AiStreamState = 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'error' | 'closed';

export interface AiConfirmState {
  runId: string;
  confirmId: string;
  toolName: string;
  summary: string;
  argsPreview: unknown;
  submitting: boolean;
  error: string;
  resolved?: boolean;
}

export interface AiClientActionOutcome {
  status?: ClientActionClientStatus;
  reason?: string;
  renderMode?: string;
  deferredByStylus?: boolean;
  notice?: string;
}

export interface AiClientActionPayload {
  runId: string;
  actionId: string;
  action: string;
  scene?: AiTeachingScene;
  args?: Record<string, unknown>;
  targetRouteEpoch: number;
}

export interface UseAiRuntimeOptions {
  getContext: () => Partial<AiClientContext>;
  onClientAction?: (payload: AiClientActionPayload) => Promise<AiClientActionOutcome> | AiClientActionOutcome;
  onEvent?: (event: AiRunEvent) => void;
  onRunFinished?: (status: AiRunStatus) => void;
  persistKey?: string;
  /** Standalone chat accepts paper.apply_scene as an inline replay card. */
  acceptSceneAsChatCard?: boolean;
}

interface PersistedRun {
  sessionId?: string;
  runId?: string;
  title?: string;
}

function normalizeMessage(raw: Partial<AiMessage>): AiMessage {
  const rawSteps = raw.toolSteps ?? ('toolCalls' in raw ? raw.toolCalls : 'steps' in raw ? raw.steps : undefined);
  return {
    messageId: String(raw.messageId ?? `msg_local_${Math.random().toString(36).slice(2)}`),
    sessionId: String(raw.sessionId ?? ''),
    runId: raw.runId ?? null,
    workspaceId: raw.workspaceId ?? null,
    role: (raw.role as AiMessage['role']) ?? 'assistant',
    contentMd: String(raw.contentMd ?? ''),
    reasoningSummary: raw.reasoningSummary ?? null,
    reasoningContent: typeof raw.reasoningContent === 'string' && raw.reasoningContent ? raw.reasoningContent : null,
    thinkingSafeOnly: Boolean(raw.thinkingSafeOnly),
    attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
    scene: (raw.scene as AiTeachingScene | null) ?? null,
    cards: Array.isArray(raw.cards) ? raw.cards : [],
    referencedItems: Array.isArray(raw.referencedItems) ? raw.referencedItems : [],
    usedMemoryIds: Array.isArray(raw.usedMemoryIds) ? raw.usedMemoryIds : [],
    provenanceKind: raw.provenanceKind ?? 'ai_generated',
    aiStatus: raw.aiStatus ?? 'verified_llm',
    modelAlias: raw.modelAlias ?? null,
    tokenIn: Number(raw.tokenIn ?? 0),
    tokenOut: Number(raw.tokenOut ?? 0),
    createdAt: raw.createdAt ?? null,
    redacted: raw.redacted,
    toolSteps: normalizeToolSteps(rawSteps),
  };
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function httpStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('status' in error)) return undefined;
  const value = error.status;
  return typeof value === 'number' ? value : undefined;
}

function httpPayloadOf(error: unknown): Record<string, unknown> | undefined {
  if (!error || typeof error !== 'object' || !('payload' in error)) return undefined;
  const value = error.payload;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

const THINKING_MODE_STORAGE_KEY = 'inkprep.ai.thinkingMode.v1';
const TEACHING_STYLE_STORAGE_KEY = 'inkprep.ai.teachingStyle.v1';

function readStoredThinkingMode(): AiThinkingMode {
  try {
    const raw = localStorage.getItem(THINKING_MODE_STORAGE_KEY);
    if (raw === 'off' || raw === 'auto' || raw === 'deep') return raw;
  } catch {
    // ignore
  }
  return 'auto';
}

function readStoredTeachingStyle(): AiTeachingStyle {
  try {
    const raw = localStorage.getItem(TEACHING_STYLE_STORAGE_KEY);
    if (raw === 'socratic' || raw === 'direct') return raw;
  } catch {
    // ignore
  }
  return 'socratic';
}

export function useAiRuntime(options: UseAiRuntimeOptions) {
  const aiStore = useAiStore();

  const thinkingMode = ref<AiThinkingMode>(readStoredThinkingMode());
  const teachingStyle = ref<AiTeachingStyle>(readStoredTeachingStyle());

  function setThinkingMode(next: AiThinkingMode): void {
    thinkingMode.value = next;
    try {
      localStorage.setItem(THINKING_MODE_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }

  function setTeachingStyle(next: AiTeachingStyle): void {
    teachingStyle.value = next;
    try {
      localStorage.setItem(TEACHING_STYLE_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }

  const sessionId = ref<string | null>(null);
  const sessionTitle = ref('');
  const messages = ref<AiMessage[]>([]);
  const loadingSession = ref(false);
  const sending = ref(false);
  const runId = ref<string | null>(null);
  const runStatus = ref<AiRunStatus>('completed');
  const streamState = ref<AiStreamState>('idle');
  const lastSeq = ref(0);
  const modelAlias = ref('');
  const fallbackNotice = ref('');
  const runError = ref('');
  const sendingError = ref('');
  const streamingText = ref('');
  const reasoningText = ref('');
  const reasoningStream = ref('');
  const thinkingSafeOnly = ref(false);
  const streamingAssistantId = ref<string | null>(null);
  const pendingConfirm = ref<AiConfirmState | null>(null);
  const currentSteps = ref<AiToolStep[]>([]);
  const actionNotice = ref('');
  const lastFinishedStatus = ref<AiRunStatus | null>(null);

  const runStepsByRun = new Map<string, AiToolStep[]>();
  const stepStartedAt = new Map<string, number>();
  let streamAbort: AbortController | null = null;
  let streamToken = 0;
  let disposed = false;
  let finishedThisStream = false;
  let stopRequested = false;
  let confirmActionBusy = false;
  const handledActionIds = new Set<string>();
  let finalizePromise: Promise<void> | null = null;
  let persistenceTimer: number | null = null;

  const runActive = computed(
    () => Boolean(runId.value) && isActiveAiRunStatus(runStatus.value),
  );
  const busy = computed(
    () =>
      sending.value ||
      runActive.value ||
      streamState.value === 'connecting' ||
      streamState.value === 'reconnecting',
  );
  const canStop = computed(() => Boolean(runId.value) && runActive.value);

  function persist(): void {
    if (!options.persistKey || typeof window === 'undefined') return;
    const payload: PersistedRun = {};
    if (sessionId.value) payload.sessionId = sessionId.value;
    if (runId.value && isActiveAiRunStatus(runStatus.value)) payload.runId = runId.value;
    if (sessionTitle.value) payload.title = sessionTitle.value;
    if (persistenceTimer !== null) window.clearTimeout(persistenceTimer);
    persistenceTimer = null;
    try {
      if (Object.keys(payload).length === 0) window.sessionStorage.removeItem(options.persistKey);
      else window.sessionStorage.setItem(options.persistKey, JSON.stringify(payload));
    } catch {
      // Session persistence is best-effort.
    }
  }

  function readPersisted(): PersistedRun | null {
    if (!options.persistKey || typeof window === 'undefined') return null;
    try {
      const raw = window.sessionStorage.getItem(options.persistKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as PersistedRun;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function clearPersistedRun(): void {
    if (!options.persistKey || typeof window === 'undefined') return;
    const existing = readPersisted();
    if (!existing) return;
    const next: PersistedRun = {};
    if (sessionId.value) next.sessionId = sessionId.value;
    if (sessionTitle.value) next.title = sessionTitle.value;
    try {
      if (Object.keys(next).length === 0) window.sessionStorage.removeItem(options.persistKey);
      else window.sessionStorage.setItem(options.persistKey, JSON.stringify(next));
    } catch {
      // best-effort
    }
  }

  function findStepIndex(
    steps: AiToolStep[],
    ids: { toolCallId?: string | null; callId?: string | null },
  ): number {
    return steps.findIndex(
      (step) =>
        (ids.callId && step.callId === ids.callId) ||
        (ids.toolCallId && step.toolCallId === ids.toolCallId),
    );
  }

  function publishSteps(steps: AiToolStep[]): void {
    currentSteps.value = steps;
    if (runId.value) {
      runStepsByRun.set(runId.value, steps);
      if (runStepsByRun.size > 20) {
        const oldest = runStepsByRun.keys().next().value;
        if (oldest) runStepsByRun.delete(oldest);
      }
    }
    ensureStreamingAssistant();
    continueAssistantMessage({ toolSteps: steps });
  }

  function continueAssistantMessage(patch: Partial<AiMessage>): void {
    const id = streamingAssistantId.value;
    if (!id) return;
    const index = messages.value.findIndex((message) => message.messageId === id);
    if (index >= 0) {
      const next = [...messages.value];
      next[index] = { ...next[index], ...patch };
      messages.value = next;
      return;
    }
    messages.value = [
      ...messages.value,
      normalizeMessage({
        messageId: id,
        sessionId: sessionId.value ?? '',
        runId: runId.value,
        role: 'assistant',
        ...patch,
      }),
    ];
  }

  function ensureStreamingAssistant(): string {
    if (streamingAssistantId.value) return streamingAssistantId.value;
    const id = `msg_stream_${Date.now().toString(36)}`;
    streamingAssistantId.value = id;
    messages.value = [
      ...messages.value,
      normalizeMessage({
        messageId: id,
        sessionId: sessionId.value ?? '',
        runId: runId.value,
        role: 'assistant',
        contentMd: streamingText.value,
        reasoningSummary: reasoningText.value || null,
        aiStatus: 'verified_llm',
      }),
    ];
    return id;
  }

  async function refreshSessionMessages(attemptId?: string): Promise<void> {
    if (!sessionId.value) return;
    const id = sessionId.value;
    const data = await getAiSession(id, attemptId);
    if (sessionId.value !== id) return;
    sessionTitle.value = data.session.title;
    messages.value = (data.messages ?? []).map(normalizeMessage).map((message) => {
      if (message.redacted) return { ...message, toolSteps: [] };
      if (message.toolSteps && message.toolSteps.length > 0) return message;
      const localSteps = message.runId ? runStepsByRun.get(message.runId) : undefined;
      return localSteps && localSteps.length ? { ...message, toolSteps: localSteps } : message;
    });
    streamingAssistantId.value = null;
    streamingText.value = '';
    reasoningText.value = '';
    currentSteps.value = [];
    stepStartedAt.clear();
  }

  async function loadSession(id: string, attemptId?: string): Promise<void> {
    loadingSession.value = true;
    sendingError.value = '';
    try {
      sessionId.value = id;
      await refreshSessionMessages(attemptId);
      persist();
    } catch (err) {
      sendingError.value = errorMessage(err, '加载会话失败');
      throw err;
    } finally {
      loadingSession.value = false;
    }
  }

  function finalizeRun(sessionAttemptId?: string): Promise<void> {
    if (finalizePromise) return finalizePromise;
    const task = (async () => {
      const status = runStatus.value;
      if (sessionId.value) {
        try {
          const previousStreamingId = streamingAssistantId.value;
          const previousText = streamingText.value;
          const previousReasoning = reasoningText.value;
          await refreshSessionMessages(sessionAttemptId);
          // If the session fetch raced a final write and returned empty content, keep streamed text.
          if (previousText && !messages.value.some((m) => m.contentMd && m.contentMd === previousText)) {
            const targetId = previousStreamingId;
            const index = messages.value.findIndex((m) => m.messageId === targetId);
            if (index >= 0) {
              const next = [...messages.value];
              next[index] = { ...next[index], contentMd: previousText, reasoningSummary: previousReasoning || null };
              messages.value = next;
            }
          }
        } catch {
          // Keep streamed state when reload fails; the user can retry.
        }
      }
      streamingAssistantId.value = null;
      streamingText.value = '';
      reasoningText.value = '';
      runId.value = null;
      pendingConfirm.value = null;
      currentSteps.value = [];
      clearPersistedRun();
      lastFinishedStatus.value = status;
      options.onRunFinished?.(status);
    })();
    finalizePromise = task.finally(() => {
      finalizePromise = null;
    });
    return finalizePromise;
  }

  async function handleClientAction(data: Record<string, unknown>): Promise<void> {
    const actionId = String(data.actionId ?? '');
    if (!actionId) return;
    const action = String(data.action ?? '');
    const targetClient = data.targetClientSessionId ? String(data.targetClientSessionId) : null;
    const targetEpoch = Number(data.targetRouteEpoch ?? -1);
    const currentEpoch = aiStore.routeEpoch;
    const currentClient = aiStore.clientSessionId;

    if (targetClient && targetClient !== currentClient) return;
    if (handledActionIds.has(actionId)) return;

    // Non-required actions are intentionally not ack'd; they execute once.
    if (data.requiresAck === true) handledActionIds.add(actionId);
    else handledActionIds.add(actionId);

    let outcome: AiClientActionOutcome;
    if (!Number.isFinite(targetEpoch) || targetEpoch !== currentEpoch) {
      outcome = { status: 'stale_route', renderMode: 'stale_route', notice: '页面已切换，已忽略旧页面讲解指令。' };
    } else if (action === PAGE_ACTIONS.APPLY_SCENE && options.acceptSceneAsChatCard) {
      const scene = (data.scene as AiTeachingScene | undefined) ?? undefined;
      if (scene) {
        ensureStreamingAssistant();
        continueAssistantMessage({ scene });
        outcome = { status: 'applied', renderMode: 'chat_card' };
      } else {
        outcome = { status: 'rejected', reason: 'MISSING_SCENE', renderMode: 'missing_scene' };
      }
    } else if (action === PAGE_ACTIONS.CLEAR_SCENE && options.acceptSceneAsChatCard) {
      const id = streamingAssistantId.value;
      if (id) continueAssistantMessage({ scene: null });
      outcome = { status: 'applied', renderMode: 'chat_card' };
    } else if (options.onClientAction) {
      try {
        outcome = await options.onClientAction({
          runId: runId.value ?? '',
          actionId,
          action,
          scene: (data.scene as AiTeachingScene | undefined) ?? undefined,
          args: (data.args as Record<string, unknown> | undefined) ?? undefined,
          targetRouteEpoch: targetEpoch,
        });
      } catch {
        outcome = { status: 'failed', reason: 'HANDLER_ERROR', renderMode: 'handler_error' };
      }
    } else {
      const isKnownAction = (Object.values(PAGE_ACTIONS) as string[]).includes(action);
      outcome = {
        status: isKnownAction ? 'rejected' : 'failed',
        reason: 'ACTION_NOT_SUPPORTED',
        renderMode: 'unsupported',
        notice: action.startsWith('audio.')
          ? '该音频控制需在对应听力练习页执行。'
          : '当前页面无法执行该卷面指令。',
      };
    }
    if (outcome.notice) actionNotice.value = outcome.notice;

    if (data.requiresAck === true && runId.value) {
      try {
        await sendAiClientAck(runId.value, {
          actionId,
          clientSessionId: currentClient,
          routeEpoch: currentEpoch,
          status: outcome.status ?? 'applied',
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          renderMode: outcome.renderMode,
          deferredByStylus: outcome.deferredByStylus,
        });
      } catch {
        // Server may have already timed out the client action; never retry a stale contract.
      }
    }
  }

  async function handleEvent(event: AiRunEvent): Promise<void> {
    if (event.seq <= lastSeq.value) return;
    lastSeq.value = event.seq;
    const type = event.event;
    const data = event.data;
    options.onEvent?.(event);

    if (type === 'run_started') {
      runStatus.value = 'streaming';
      if (typeof data.modelAlias === 'string') modelAlias.value = data.modelAlias;
      return;
    }
    if (type === 'text_delta') {
      const delta = typeof data.delta === 'string' ? data.delta : '';
      if (!delta) return;
      ensureStreamingAssistant();
      streamingText.value += delta;
      continueAssistantMessage({ contentMd: streamingText.value });
      return;
    }
    if (type === 'reasoning_delta') {
      const delta = typeof data.delta === 'string' ? data.delta : '';
      if (!delta) return;
      ensureStreamingAssistant();
      reasoningStream.value += delta;
      if (!reasoningText.value) reasoningText.value = '正在深度思考…';
      continueAssistantMessage({
        reasoningSummary: reasoningText.value,
        reasoningContent: reasoningStream.value,
        thinkingSafeOnly: false,
      });
      return;
    }
    if (type === 'thinking_status') {
      if (data.enabled === false) return;
      const phase = typeof data.phase === 'string' ? data.phase : 'done';
      const safeOnly = Boolean(data.safeOnly);
      thinkingSafeOnly.value = safeOnly;
      const rawSummary = typeof data.summary === 'string' ? data.summary : '';
      const durationMs = typeof data.durationMs === 'number' ? data.durationMs : 0;
      const summary =
        phase === 'thinking'
          ? rawSummary || (safeOnly ? '正在安全分析思路…' : '正在深度思考…')
          : sanitizeThinkingSummary(rawSummary) ||
            (durationMs > 0 ? `已深度思考 ${(durationMs / 1000).toFixed(1)}s` : '已深度思考');
      reasoningText.value = summary;
      ensureStreamingAssistant();
      continueAssistantMessage({
        reasoningSummary: summary,
        thinkingSafeOnly: safeOnly,
        ...(reasoningStream.value ? { reasoningContent: reasoningStream.value } : {}),
      });
      return;
    }
    if (type === 'model_fallback') {
      fallbackNotice.value = 'AI 暂不可用。';
      modelAlias.value = String(data.modelAlias ?? 'deterministic_fallback');
      ensureStreamingAssistant();
      continueAssistantMessage({ aiStatus: 'fallback_unverified' });
      return;
    }
    if (type === 'tool_call_requested') {
      const toolCallId = String(data.toolCallId ?? '').trim() || null;
      const callId = String(data.callId ?? '').trim() || null;
      const toolName = String(data.toolName ?? 'tool');
      const now = Date.now();
      const startedAt = typeof data.startedAt === 'string' && data.startedAt
        ? data.startedAt
        : new Date(now).toISOString();
      const normalized = normalizeToolStep(
        {
          ...data,
          callId: callId ?? toolCallId ?? `pending_${now}_${currentSteps.value.length}`,
          toolCallId,
          toolName,
          status: 'running',
          ok: false,
          error: null,
          startedAt,
        },
        currentSteps.value.length,
      );
      if (!normalized) return;
      stepStartedAt.set(normalized.callId, now);
      if (normalized.toolCallId) stepStartedAt.set(normalized.toolCallId, now);
      const next = [...currentSteps.value];
      const index = findStepIndex(next, { callId: normalized.callId, toolCallId: normalized.toolCallId });
      if (index >= 0) next[index] = normalized;
      else next.push(normalized);
      publishSteps(next);
      return;
    }
    if (type === 'tool_call_result') {
      const toolCallId = String(data.toolCallId ?? '').trim() || null;
      const callId = String(data.callId ?? '').trim() || null;
      const toolName = String(data.toolName ?? 'tool');
      const index = findStepIndex(currentSteps.value, { callId, toolCallId });
      const existing = index >= 0 ? currentSteps.value[index] : null;
      const now = Date.now();
      const startedAt =
        (callId ? stepStartedAt.get(callId) : undefined) ??
        (toolCallId ? stepStartedAt.get(toolCallId) : undefined);
      const rawStatus = typeof data.status === 'string' ? data.status : '';
      const status = ['pending', 'approved', 'running', 'succeeded', 'failed', 'rejected'].includes(rawStatus)
        ? rawStatus
        : data.ok === false
          ? (data.error === 'USER_REJECTED' || data.error === 'APPROVAL_TIMEOUT' ? 'rejected' : 'failed')
          : 'succeeded';
      const durationMs =
        typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)
          ? data.durationMs
          : startedAt
            ? Math.max(0, now - startedAt)
            : existing?.durationMs ?? null;
      const normalized = normalizeToolStep(
        {
          ...(existing ?? {
            callId: callId ?? toolCallId ?? `step_${now}`,
            toolCallId,
            toolName,
            argsSummary: '',
          }),
          ...data,
          callId: callId ?? existing?.callId ?? toolCallId ?? `step_${now}`,
          toolCallId: toolCallId ?? existing?.toolCallId ?? null,
          toolName: String(data.toolName ?? existing?.toolName ?? 'tool'),
          status,
          ok: data.ok === true,
          error: data.error ?? existing?.error ?? null,
          durationMs,
          startedAt: typeof data.startedAt === 'string' && data.startedAt ? data.startedAt : existing?.startedAt ?? null,
          finishedAt: typeof data.finishedAt === 'string' && data.finishedAt
            ? data.finishedAt
            : new Date(now).toISOString(),
        },
        index >= 0 ? index : currentSteps.value.length,
      );
      if (!normalized) return;
      if (callId) stepStartedAt.delete(callId);
      if (toolCallId) stepStartedAt.delete(toolCallId);
      if (existing?.callId) stepStartedAt.delete(existing.callId);
      if (existing?.toolCallId) stepStartedAt.delete(existing.toolCallId);
      const next = [...currentSteps.value];
      const targetIndex = findStepIndex(next, { callId: normalized.callId, toolCallId: normalized.toolCallId });
      if (targetIndex >= 0) next[targetIndex] = normalized;
      else next.push(normalized);
      publishSteps(next);
      if (data.toolName === 'guidance_save_personal_override' && data.ok === true) {
        actionNotice.value = '个人讲解版本已保存（仅本人可见、未审核，可在阅读解析区回退）。';
      }
      return;
    }
    if (type === 'confirm_required') {
      pendingConfirm.value = {
        runId: runId.value ?? String(data.runId ?? ''),
        confirmId: String(data.confirmId ?? data.callId ?? ''),
        toolName: String(data.toolName ?? ''),
        summary: String(data.summary ?? 'AI 请求执行写操作'),
        argsPreview: data.argsPreview ?? null,
        submitting: false,
        error: '',
      };
      runStatus.value = 'waiting_approval';
      return;
    }
    if (type === 'confirm_resolved') {
      const confirmId = String(data.confirmId ?? '');
      if (pendingConfirm.value && pendingConfirm.value.confirmId === confirmId) {
        if (data.decision === 'rejected') {
          actionNotice.value = data.reason === 'APPROVAL_TIMEOUT' ? '确认已超时，本次操作已取消。' : '已取消该操作。';
        }
        pendingConfirm.value = null;
      }
      if (data.decision === 'approved') runStatus.value = 'streaming';
      return;
    }
    if (type === 'client_action_dispatched') {
      runStatus.value = 'waiting_client_action';
      await handleClientAction(data);
      return;
    }
    if (type === 'client_action_ack') {
      const status = String(data.status ?? '');
      if (status === 'timeout') actionNotice.value = '页面未及时响应，已降级为纯文本讲解。';
      else if (status === 'stale_route') actionNotice.value = '页面已切换，已降级为纯文本讲解。';
      else if (status === 'deferred') actionNotice.value = '页面动作已暂缓，完成当前书写后再展示。';
      else if (status === 'rejected') actionNotice.value = '页面拒绝了该动作，已保留文字讲解。';
      else if (status === 'failed') actionNotice.value = '页面动作执行失败，已保留文字讲解。';
      return;
    }
    if (type === 'teaching_scene') {
      const scene = data.scene as AiTeachingScene | undefined;
      if (scene) {
        ensureStreamingAssistant();
        continueAssistantMessage({ scene });
      }
      return;
    }
    if (type === 'memory_saved') {
      const memory = data.memory as { statement?: string } | undefined;
      if (memory?.statement) actionNotice.value = `已保存记忆：${memory.statement}`;
      return;
    }
    if (type === 'error') {
      const rawMessage = typeof data.message === 'string' && data.message
        ? data.message
        : typeof data.error === 'string' && data.error
          ? runErrorMessage(data.error)
          : 'AI 运行失败';
      runError.value = rawMessage;
      if (typeof data.status === 'string') runStatus.value = data.status as AiRunStatus;
      return;
    }
    if (type === 'run_finished') {
      const status = String(data.status ?? runStatus.value) as AiRunStatus;
      runStatus.value = status;
      finishedThisStream = true;
      pendingConfirm.value = null;
      if (status === 'cancelled') {
        actionNotice.value = data.errorCode === 'EXAM_IN_PROGRESS_LOCKED'
          ? '模考进行中，AI 权限已锁定。'
          : '已停止本次回答。';
      } else if (status === 'interrupted_resumable') {
        actionNotice.value = '连接中断，本次回答已暂停；可重新发送问题继续。';
      } else if (status === 'quota_stopped') {
        actionNotice.value = '已达到本次技术配额上限，回答已收束。';
      } else if (status === 'failed') {
        runError.value = runErrorMessage(String(data.errorCode ?? 'AI 运行失败'));
      }
      return;
    }
  }

  function stopStream(): void {
    if (streamAbort) {
      streamAbort.abort();
      streamAbort = null;
    }
  }

  async function connectRunStream(id: string, startSeq = 0): Promise<void> {
    const token = ++streamToken;
    stopStream();
    const controller = new AbortController();
    streamAbort = controller;
    let afterSeq = startSeq;
    let attempt = 0;

    while (!disposed && token === streamToken) {
      finishedThisStream = false;
      if (attempt === 0) streamState.value = 'streaming';
      try {
        await streamAiRun(id, {
          afterSeq,
          signal: controller.signal,
          onEvent: async (event) => {
            afterSeq = Math.max(afterSeq, event.seq);
            await handleEvent(event);
          },
        });
      } catch (err) {
        if (disposed || token !== streamToken || controller.signal.aborted) return;
        const status = httpStatusOf(err);
        if (status === 403 || status === 404) {
          runError.value = errorMessage(err, '无法连接 AI 运行');
          streamState.value = 'error';
          return;
        }
        if (finishedThisStream) break;
        // Network drop: poll run state and reconnect with last seq within the server grace window.
        try {
          const run = await getAiRun(id);
          if (runStatus.value !== run.status) runStatus.value = run.status;
          if (!isActiveAiRunStatus(run.status)) {
            await finalizeRun(options.getContext().attemptId);
            streamState.value = 'closed';
            return;
          }
        } catch {
          // transient; continue retrying
        }
        attempt += 1;
        if (attempt > 12) {
          streamState.value = 'error';
          runError.value = 'SSE 连接中断；请点击“重连”继续接收。';
          return;
        }
        streamState.value = 'reconnecting';
        await wait(Math.min(300 + attempt * 350, 2400));
        if (disposed || token !== streamToken || controller.signal.aborted || stopRequested) return;
        continue;
      }

      if (disposed || token !== streamToken) return;
      if (finishedThisStream) {
        await finalizeRun(options.getContext().attemptId);
        streamState.value = 'closed';
        return;
      }
      // Stream ended without run_finished: check authoritative run status.
      let runStatusNow: AiRunStatus | null = null;
      try {
        const run = await getAiRun(id);
        runStatusNow = run.status;
        runStatus.value = run.status;
      } catch {
        // status check failed; decide below
      }
      if (runStatusNow && !isActiveAiRunStatus(runStatusNow)) {
        await finalizeRun(options.getContext().attemptId);
        streamState.value = 'closed';
        return;
      }
      if (stopRequested || !isActiveAiRunStatus(runStatusNow ?? 'streaming')) return;
      attempt += 1;
      if (attempt > 12) {
        streamState.value = 'error';
        runError.value = 'AI 连接已断开；请点击“重连”继续恢复。';
        return;
      }
      streamState.value = 'reconnecting';
      await wait(Math.min(400 * attempt, 2400));
      if (disposed || token !== streamToken || controller.signal.aborted || stopRequested) return;
    }
  }

  function resetRunDraftState(): void {
    lastSeq.value = 0;
    runError.value = '';
    fallbackNotice.value = '';
    actionNotice.value = '';
    currentSteps.value = [];
    stepStartedAt.clear();
    pendingConfirm.value = null;
    streamingText.value = '';
    reasoningText.value = '';
    reasoningStream.value = '';
    thinkingSafeOnly.value = false;
    stopRequested = false;
  }

  async function sendMessage(text: string, extraContext?: Partial<AiClientContext>): Promise<boolean> {
    const message = text.trim();
    if (!message || busy.value) return false;
    sending.value = true;
    sendingError.value = '';
    runError.value = '';
    resetRunDraftState();
    const localUserId = `msg_local_user_${Date.now().toString(36)}`;
    const localAssistantId = `msg_local_assistant_${Date.now().toString(36)}`;
    streamingAssistantId.value = localAssistantId;
    messages.value = [
      ...messages.value,
      normalizeMessage({
        messageId: localUserId,
        sessionId: sessionId.value ?? '',
        role: 'user',
        contentMd: message,
        provenanceKind: 'ai_generated',
        aiStatus: 'user_input',
      }),
      normalizeMessage({
        messageId: localAssistantId,
        sessionId: sessionId.value ?? '',
        role: 'assistant',
        contentMd: '',
        aiStatus: 'verified_llm',
      }),
    ];
    try {
      const context = aiStore.buildContext({ ...options.getContext(), ...(extraContext ?? {}) });
      const res = await createAiRun({
        ...(sessionId.value ? { sessionId: sessionId.value } : {}),
        message,
        clientRequestId: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
        thinkingMode: thinkingMode.value,
        teachingStyle: teachingStyle.value,
        clientContext: context,
      });
      sessionId.value = res.sessionId;
      runId.value = res.runId;
      runStatus.value = res.status;
      modelAlias.value = res.modelAlias ?? '';
      lastSeq.value = 0;
      streamingAssistantId.value = res.assistantMessageId;
      // Replace the optimistic assistant id with the real server message id.
      const index = messages.value.findIndex((m) => m.messageId === localAssistantId);
      if (index >= 0) {
        const next = [...messages.value];
        next[index] = {
          ...next[index],
          messageId: res.assistantMessageId,
          sessionId: res.sessionId,
          runId: res.runId,
        };
        messages.value = next;
      }
      persist();
      stopRequested = false;
      void connectRunStream(res.runId, 0);
      return true;
    } catch (err) {
      const payload = httpPayloadOf(err);
      const activeRunId = typeof payload?.activeRunId === 'string' ? payload.activeRunId : '';
      if (httpStatusOf(err) === 409 && activeRunId) {
        messages.value = messages.value.filter(
          (m) => m.messageId !== localUserId && m.messageId !== localAssistantId,
        );
        streamingAssistantId.value = null;
        sending.value = false;
        sendingError.value = '已有 AI 任务正在运行，已尝试接入该任务。';
        await resumeRun(activeRunId);
        return true;
      }
      messages.value = messages.value.filter((m) => m.messageId !== localAssistantId);
      sendingError.value = errorMessage(err, '发送失败，请重试');
      streamingAssistantId.value = null;
      return false;
    } finally {
      sending.value = false;
    }
  }

  async function resumeRun(id: string): Promise<void> {
    const run = await getAiRun(id);
    sessionId.value = run.sessionId;
    runId.value = run.runId;
    runStatus.value = run.status;
    modelAlias.value = run.modelAlias;
    lastSeq.value = 0;
    streamingText.value = '';
    reasoningText.value = '';
    currentSteps.value = [];
    stepStartedAt.clear();
    runError.value = '';
    pendingConfirm.value = null;
    stopRequested = false;
    persist();
    const attemptId = options.getContext().attemptId;
    if (sessionId.value) {
      try {
        await refreshSessionMessages(attemptId);
      } catch {
        messages.value = [];
      }
    }
    if (isActiveAiRunStatus(run.status)) {
      // Prepare a streaming target matching the server assistant message.
      const targetId = run.assistantMessageId ?? `msg_stream_${Date.now().toString(36)}`;
      streamingAssistantId.value = targetId;
      const existing = messages.value.find((m) => m.messageId === targetId);
      if (existing) {
        streamingText.value = '';
        const next = [...messages.value];
        const idx = next.findIndex((m) => m.messageId === targetId);
        next[idx] = { ...next[idx], contentMd: '', reasoningSummary: null, toolSteps: [] };
        messages.value = next;
      } else {
        messages.value = [
          ...messages.value,
          normalizeMessage({
            messageId: targetId,
            sessionId: run.sessionId,
            runId: run.runId,
            role: 'assistant',
            contentMd: '',
          }),
        ];
      }
      void connectRunStream(run.runId, 0);
    }
  }

  async function restore(): Promise<void> {
    const persisted = readPersisted();
    if (!persisted) return;
    if (persisted.title) sessionTitle.value = persisted.title;
    if (persisted.runId) {
      try {
        await resumeRun(persisted.runId);
        return;
      } catch {
        // Fall through to loading the session if the run expired.
      }
    }
    if (persisted.sessionId) {
      try {
        await loadSession(persisted.sessionId, options.getContext().attemptId);
      } catch {
        // Ignore stale session ids.
      }
    }
  }

  async function reconnect(): Promise<void> {
    if (!runId.value) return;
    runError.value = '';
    stopRequested = false;
    streamState.value = 'connecting';
    const run = await getAiRun(runId.value);
    runStatus.value = run.status;
    if (!isActiveAiRunStatus(run.status)) {
      await finalizeRun(options.getContext().attemptId);
      streamState.value = 'closed';
      return;
    }
    void connectRunStream(runId.value, lastSeq.value);
  }

  async function stop(): Promise<void> {
    if (!runId.value || !isActiveAiRunStatus(runStatus.value)) return;
    stopRequested = true;
    const targetRun = runId.value;
    stopStream();
    streamToken += 1;
    pendingConfirm.value = null;
    try {
      await cancelAiRun(targetRun);
      runStatus.value = 'cancelled';
      actionNotice.value = '已停止本次回答。';
      await refreshSessionMessages(options.getContext().attemptId);
    } catch (err) {
      // If cancel failed, keep the run id so the user can retry or reconnect.
      sendingError.value = errorMessage(err, '停止失败，请重试');
      return;
    } finally {
      if (runId.value === targetRun) {
        runId.value = null;
        streamState.value = 'closed';
        streamingAssistantId.value = null;
        streamingText.value = '';
        reasoningText.value = '';
        currentSteps.value = [];
        stepStartedAt.clear();
        clearPersistedRun();
      }
    }
  }

  async function cancelActive(): Promise<void> {
    await stop();
  }

  async function resolveConfirm(decision: 'approve' | 'reject'): Promise<void> {
    const pending = pendingConfirm.value;
    if (!pending || confirmActionBusy || pending.submitting) return;
    if (!runId.value) {
      pending.error = '运行已结束，无法确认。';
      return;
    }
    confirmActionBusy = true;
    pending.submitting = true;
    pending.error = '';
    try {
      await resolveAiApproval(runId.value, decision, pending.confirmId);
      if (decision === 'reject') {
        pendingConfirm.value = null;
        runStatus.value = 'cancelled';
      } else {
        pendingConfirm.value = null;
        runStatus.value = 'streaming';
      }
    } catch (err) {
      const current = pendingConfirm.value;
      if (current && current.confirmId === pending.confirmId) {
        current.submitting = false;
        current.error = errorMessage(err, '确认失败，请重试');
      }
    } finally {
      confirmActionBusy = false;
    }
  }

  function dispose(): void {
    disposed = true;
    streamToken += 1;
    stopStream();
    if (persistenceTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(persistenceTimer);
      persistenceTimer = null;
    }
    // Keep the run server-side for reconnect/resume; do not cancel on unmount.
  }

  function newConversationState(): void {
    stopStream();
    streamToken += 1;
    runId.value = null;
    sessionId.value = null;
    sessionTitle.value = '';
    messages.value = [];
    pendingConfirm.value = null;
    runStatus.value = 'completed';
    streamState.value = 'idle';
    sendingError.value = '';
    runError.value = '';
    actionNotice.value = '';
    streamingAssistantId.value = null;
    streamingText.value = '';
    reasoningText.value = '';
    currentSteps.value = [];
    stepStartedAt.clear();
    runStepsByRun.clear();
    if (options.persistKey && typeof window !== 'undefined') {
      try {
        window.sessionStorage.removeItem(options.persistKey);
      } catch {
        // ignore
      }
    }
  }

  return {
    sessionId,
    sessionTitle,
    messages,
    loadingSession,
    sending,
    runId,
    runStatus,
    streamState,
    modelAlias,
    fallbackNotice,
    runError,
    sendingError,
    streamingText,
    reasoningText,
    reasoningStream,
    thinkingMode,
    teachingStyle,
    setThinkingMode,
    setTeachingStyle,
    streamingAssistantId,
    pendingConfirm,
    currentSteps,
    actionNotice,
    lastFinishedStatus,
    runActive,
    busy,
    canStop,
    sendMessage,
    stop,
    cancelActive,
    resolveConfirm,
    loadSession,
    refreshSessionMessages,
    resumeRun,
    restore,
    reconnect,
    dispose,
    newConversationState,
    persist,
  };
}
