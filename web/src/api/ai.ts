import type { ClientActionClientStatus, PageActionId } from '@shared/ai/pageActions';
import { apiRequest } from './client';

export type AiRunStatus =
  | 'queued'
  | 'streaming'
  | 'waiting_approval'
  | 'waiting_client_action'
  | 'completed'
  | 'cancelled'
  | 'interrupted_resumable'
  | 'quota_stopped'
  | 'failed';

export const ACTIVE_AI_RUN_STATUSES: readonly AiRunStatus[] = [
  'queued',
  'streaming',
  'waiting_approval',
  'waiting_client_action',
];

export function isActiveAiRunStatus(status: string | null | undefined): boolean {
  return ACTIVE_AI_RUN_STATUSES.includes(status as AiRunStatus);
}

export type AiProvenanceKind =
  | 'official_verbatim'
  | 'human_reviewed_guidance'
  | 'system_draft_guidance'
  | 'ai_generated';

export interface AiSession {
  sessionId: string;
  title: string;
  contextScope: Record<string, unknown>;
  summaryDirty?: boolean;
  messageCount?: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface AiSemanticAnchor {
  kind: 'paragraph' | 'sentence' | 'text_span' | 'option' | 'option_span' | 'cue' | 'ink_box';
  paragraphId?: string;
  sentenceId?: string;
  quote?: string;
  itemId?: string;
  optionKey?: string;
  cueId?: string;
  pageNo?: number;
  unit?: 'line_100' | 'block_1000';
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export type AiTeachingOverlay =
  | { op: 'highlight_sentence'; anchor: AiSemanticAnchor; tone?: 'warm_evidence' | 'ai_focus' }
  | { op: 'underline_span'; anchor: AiSemanticAnchor; label?: string }
  | { op: 'circle_span'; anchor: AiSemanticAnchor; label?: string }
  | { op: 'ai_span'; anchor: AiSemanticAnchor; quote: string; tag?: string }
  | {
      op: 'connect_arrow';
      from: AiSemanticAnchor;
      to: AiSemanticAnchor;
      style?: 'solid' | 'dashed';
      label?: string;
    }
  | { op: 'audio_cue_mark'; cueId: string; phenomenon?: string };

export type AiTeachingCardType =
  | 'evidence_contrast'
  | 'paraphrase_contrast'
  | 'vocab_matrix'
  | 'mini_drill'
  | 'audio_loop'
  | 'writing_diff'
  | 'skill_trend'
  | 'study_plan_draft';

export interface AiTeachingCard {
  type: AiTeachingCardType;
  props: Record<string, unknown>;
}

export interface AiCrossPageFallback {
  pinItemId: string;
  highlightOptionKey?: string;
  circleQuote?: string;
  badge?: string;
  relationHint?: string;
}

export interface AiTeachingSceneStep {
  stepNo: number;
  title: string;
  narration: string;
  focusAnchor?: AiSemanticAnchor;
  overlays: AiTeachingOverlay[];
  card?: AiTeachingCard;
  crossPageFallback?: AiCrossPageFallback;
  // v1.1 additions (backward compatible with v1.0)
  pageActions?: Array<{
    action: PageActionId;
    mode: 'sync_ack' | 'async_fire';
    args: Record<string, unknown>;
  }>;
  waitForUser?: {
    kind: 'click_next' | 'select_option' | 'check_dictation';
    promptLabel: string;
  };
  onCompleteEvent?: {
    domain: 'reading' | 'listening' | 'writing';
    eventType: string;
  };
}

export interface AiTeachingScene {
  sceneId: string;
  version: '1.0' | '1.1';
  target: {
    paperId: string;
    materialId?: string;
    itemId?: string;
    segmentId?: string;
  };
  steps: AiTeachingSceneStep[];
}

export type AiToolStepStatus = 'pending' | 'approved' | 'running' | 'succeeded' | 'failed' | 'rejected';
export type AiToolAckStatus = 'applied' | 'deferred' | 'rejected' | 'stale_route' | 'timeout' | 'failed';

export interface AiToolAck {
  status: AiToolAckStatus | string;
  reason?: string | null;
  renderMode?: string | null;
  deferredByStylus?: boolean;
}

export interface AiToolStep {
  callId: string;
  toolCallId: string | null;
  toolName: string;
  side?: 'server' | 'client' | 'unknown' | string;
  risk?: 'read' | 'ui_ephemeral' | 'write_reversible' | 'write_confirm' | null | string;
  status: AiToolStepStatus;
  ok: boolean;
  error: string | null;
  argsSummary: string;
  resultSummary: string | null;
  ack: AiToolAck | null;
  durationMs: number | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export type AiThinkingMode = 'off' | 'auto' | 'deep';
export type AiTeachingStyle = 'socratic' | 'direct';

export interface AiMessage {
  messageId: string;
  sessionId: string;
  runId: string | null;
  workspaceId?: string | null;
  role: 'user' | 'assistant' | 'system_notice';
  contentMd: string;
  reasoningSummary: string | null;
  reasoningContent?: string | null;
  thinkingSafeOnly?: boolean;
  attachments: unknown[];
  scene: AiTeachingScene | null;
  cards: AiTeachingCard[];
  referencedItems: string[];
  usedMemoryIds: string[];
  provenanceKind: AiProvenanceKind;
  aiStatus: 'verified_llm' | 'fallback_unverified' | 'user_input';
  modelAlias: string | null;
  tokenIn: number;
  tokenOut: number;
  createdAt: string | null;
  redacted?: boolean;
  toolSteps?: AiToolStep[];
}

export interface AiRun {
  runId: string;
  sessionId: string;
  status: AiRunStatus;
  errorCode: string | null;
  cancelReason: string | null;
  stepsUsed: number;
  maxSteps: number | null;
  toolCallsUsed: number;
  maxToolCalls: number | null;
  maxOutputTokens: number | null;
  promptTokens: number;
  completionTokens: number;
  modelAlias: string;
  routeEpoch: number;
  lastEventSeq: number;
  detachDeadlineAt: string | null;
  assistantMessageId: string | null;
  pendingClientAction?: {
    actionId: string;
    toolName: string;
    targetClientSessionId: string;
    targetRouteEpoch: number;
    scene: AiTeachingScene;
  } | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface AiClientContext {
  clientSessionId?: string;
  deviceKind?: 'tablet' | 'phone' | 'desktop';
  route?: string;
  routeEpoch?: number;
  pageInstanceId?: string;
  paperId?: string;
  paperVersion?: string;
  materialId?: string;
  segmentId?: string;
  attemptId?: string;
  itemId?: string;
  workspaceId?: string;
  visibleAnchors?: {
    paragraphIds?: string[];
    sentenceIds?: string[];
    itemIds?: string[];
  };
  selection?: { text?: string; itemId?: string; sentenceId?: string };
  lasso?: {
    kind?: 'word' | 'sentence' | 'option' | 'handwriting_crop';
    anchorBlockId?: string;
    itemId?: string;
    optionKey?: string;
    attachmentId?: string;
  };
  inkState?: {
    writingNow?: boolean;
    lastPenAtMs?: number;
    space?: 'page' | 'line_100' | 'block_1000';
  };
  audioState?: {
    segmentId?: string;
    currentTimeMs?: number;
    activeCueId?: string;
    playing?: boolean;
    rate?: number;
  };
  activeScene?: { sceneId?: string; stepNo?: number };
  recentActions?: Array<{
    type: string;
    refId?: string;
    meta?: Record<string, string>;
    atMs?: number;
  }>;
}

export interface AiRunCreateResponse {
  runId: string;
  sessionId: string;
  assistantMessageId: string;
  status: AiRunStatus;
  modelAlias?: string;
  streamUrl: string;
  createdAt?: string;
  deduplicated?: boolean;
}

export interface AiRunEvent {
  seq: number;
  event: string;
  data: Record<string, unknown> & { runId?: string };
}

export interface AiMemory {
  memoryId: string;
  category:
    | 'preference'
    | 'goal'
    | 'weakness'
    | 'recurring_error'
    | 'mastery'
    | 'vocab_grammar_note'
    | 'uploaded_note_ref';
  statement: string;
  confidence: number;
  source: 'user_explicit' | 'observed_event' | 'ai_inferred';
  evidenceRefs: unknown[];
  status: string;
  hitCount: number;
  lastConfirmedAt: string | null;
  decayAt: string | null;
  active: boolean;
  deletedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface AiProfileResponse {
  generatedAt: string;
  exam: 'CET4';
  dims: {
    independentMastery: {
      sampleLevel: 'no_sample' | 'insufficient' | 'preliminary' | 'stable';
      n: number;
      k: number;
      rate: number | null;
      wilson95: { low: number; high: number } | null;
      grade: 'strong' | 'developing' | 'needs_support' | null;
      repeatPracticeIgnored: number;
    };
    aidDependency: {
      totalFirstCompleted: number;
      distribution: Array<{ aidType: string; count: number; ratio: number }>;
      unsure: { count: number; total: number; ratio: number | null };
    };
    memoryRetention: {
      sampleLevel: 'no_sample' | 'preliminary' | 'stable';
      trackedWords: number;
      reviewedWords: number;
      knownCount: number;
      recallRate: number | null;
      lastRating: Record<'known' | 'hard' | 'again', number>;
      lapseDistribution: { zero: number; one: number; twoPlus: number };
    };
    crossMaterialTransfer: {
      sampleLevel: 'no_sample' | 'insufficient' | 'stable';
      independentMaterials: number;
      qualifiedMaterials: number;
      stable: boolean;
      perMaterial: Array<{
        materialKey: string;
        n: number;
        k: number;
        accuracy: number;
        qualified: boolean;
      }>;
    };
  };
}

export interface AiGuidanceVersion {
  guidanceId: string;
  itemId: string;
  applicablePaperVersion: string;
  sourceKind: 'official_human_reviewed' | 'system_authored_unreviewed' | 'ai_candidate' | 'user_personal';
  reviewState: 'unreviewed' | 'reviewed' | 'rejected';
  parentGuidanceId?: string | null;
  paraphrases: unknown[];
  explanationMd: string;
  isActive?: boolean;
  createdAt?: string | null;
}

// ---------- Session APIs ----------

export async function listAiSessions(): Promise<AiSession[]> {
  const res = await apiRequest<{ sessions: AiSession[] }>('/api/ai/sessions');
  return res.sessions ?? [];
}

export async function createAiSession(
  title?: string,
  contextScope?: Record<string, unknown>,
): Promise<AiSession> {
  const res = await apiRequest<{ session: AiSession }>('/api/ai/sessions', {
    method: 'POST',
    body: JSON.stringify({ ...(title ? { title } : {}), ...(contextScope ? { contextScope } : {}) }),
  });
  return res.session;
}

export async function getAiSession(
  sessionId: string,
  attemptId?: string,
): Promise<{ session: AiSession; messages: AiMessage[] }> {
  const qs = attemptId ? `?attemptId=${encodeURIComponent(attemptId)}` : '';
  return await apiRequest<{ session: AiSession; messages: AiMessage[] }>(
    `/api/ai/sessions/${encodeURIComponent(sessionId)}${qs}`,
  );
}

export async function renameAiSession(sessionId: string, title: string): Promise<AiSession> {
  const res = await apiRequest<{ session: AiSession }>(
    `/api/ai/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'PATCH', body: JSON.stringify({ title }) },
  );
  return res.session;
}

export async function deleteAiSession(sessionId: string): Promise<void> {
  await apiRequest(`/api/ai/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

// ---------- Run APIs ----------

export function createAiRun(body: {
  sessionId?: string;
  message: string;
  clientRequestId?: string;
  clientContext?: AiClientContext;
  workspaceId?: string | null;
  thinkingMode?: AiThinkingMode;
  teachingStyle?: AiTeachingStyle;
  maxSteps?: number;
  maxToolCalls?: number;
  maxOutputTokens?: number;
}): Promise<AiRunCreateResponse> {
  return apiRequest<AiRunCreateResponse>('/api/ai/runs', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function getAiRun(runId: string): Promise<AiRun> {
  const res = await apiRequest<{ run: AiRun }>(`/api/ai/runs/${encodeURIComponent(runId)}`);
  return res.run;
}

export async function cancelAiRun(runId: string): Promise<{ ok: boolean; status?: string }> {
  return apiRequest(`/api/ai/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
}

export async function resolveAiApproval(
  runId: string,
  decision: 'approve' | 'reject',
  confirmId?: string,
): Promise<void> {
  await apiRequest(
    `/api/ai/runs/${encodeURIComponent(runId)}/${decision === 'approve' ? 'approve' : 'reject'}`,
    {
      method: 'POST',
      body: JSON.stringify({ ...(confirmId ? { confirmId } : {}), decision }),
    },
  );
}

export interface AiClientAckPayload {
  actionId: string;
  clientSessionId?: string;
  routeEpoch: number;
  status: ClientActionClientStatus;
  reason?: string;
  renderMode?: string;
  deferredByStylus?: boolean;
}

export async function sendAiClientAck(runId: string, ack: AiClientAckPayload): Promise<void> {
  await apiRequest(`/api/ai/runs/${encodeURIComponent(runId)}/client-ack`, {
    method: 'POST',
    body: JSON.stringify(ack),
  });
}

export function detachAiRun(runId: string): void {
  if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return;
  try {
    navigator.sendBeacon(
      `/api/ai/runs/${encodeURIComponent(runId)}/detach`,
      new Blob([JSON.stringify({})], { type: 'application/json' }),
    );
  } catch {
    // Best-effort detach; SSE close will still start the server grace period.
  }
}

// ---------- Memory / Profile APIs ----------

export async function getAiProfile(): Promise<AiProfileResponse> {
  return apiRequest<AiProfileResponse>('/api/ai/profile');
}

export async function listAiMemories(status?: string): Promise<AiMemory[]> {
  const qs = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : '';
  const res = await apiRequest<{ memories: AiMemory[] }>(`/api/ai/memories${qs}`);
  return res.memories ?? [];
}

export async function createAiMemory(input: {
  category: AiMemory['category'];
  statement: string;
  source?: AiMemory['source'];
  confidence?: number;
}): Promise<{ memory: AiMemory; deduplicated: boolean }> {
  return apiRequest('/api/ai/memories', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateAiMemory(
  memoryId: string,
  patch: Partial<{
    category: AiMemory['category'];
    statement: string;
    status: 'active' | 'rejected' | 'archived';
    confidence: number;
  }>,
): Promise<AiMemory> {
  const res = await apiRequest<{ memory: AiMemory }>(
    `/api/ai/memories/${encodeURIComponent(memoryId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  );
  return res.memory;
}

export async function deleteAiMemory(memoryId: string): Promise<void> {
  await apiRequest(`/api/ai/memories/${encodeURIComponent(memoryId)}`, { method: 'DELETE' });
}

export async function resetAiMemories(): Promise<{ deletedCount?: number }> {
  return apiRequest('/api/ai/memories/reset', { method: 'POST', body: JSON.stringify({}) });
}

// ---------- SSE stream reader ----------

function dispatchAuthRequiredIfNeeded(status: number, data: Record<string, unknown>) {
  if (
    status === 401 &&
    (data.pairingRequired === true || String(data.error ?? '').startsWith('AUTH_')) &&
    typeof window !== 'undefined'
  ) {
    window.dispatchEvent(
      new CustomEvent('inkprep:auth-required', { detail: { error: data.error } }),
    );
  }
}

/**
 * Reads one SSE connection for a run from `afterSeq` (exclusive).
 * Returns when the server closes the stream (including after run_finished), so the
 * runtime can decide whether to reconnect with the last seen sequence number.
 */
export async function streamAiRun(
  runId: string,
  options: {
    afterSeq: number;
    signal?: AbortSignal;
    onEvent: (event: AiRunEvent) => void | Promise<void>;
  },
): Promise<{ lastSeq: number }> {
  const res = await fetch(
    `/api/ai/runs/${encodeURIComponent(runId)}/stream?afterSeq=${Math.max(0, options.afterSeq)}`,
    {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: options.signal,
    },
  );
  if (!res.ok || !res.body) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    dispatchAuthRequiredIfNeeded(res.status, data);
    const err = new Error(String(data.message || data.error || `HTTP ${res.status}`)) as Error & {
      status?: number;
      code?: string;
      payload?: unknown;
    };
    err.status = res.status;
    err.code = String(data.error ?? 'STREAM_ERROR');
    err.payload = data;
    throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastSeq = options.afterSeq;
  let eventName = 'message';
  let eventSeq: number | null = null;
  let dataLines: string[] = [];

  const flush = async () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n');
    dataLines = [];
    const currentEvent = eventName;
    const currentSeq = eventSeq;
    eventName = 'message';
    eventSeq = null;
    if (!raw.trim()) return;
    let data: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      data = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return;
    }
    const seq =
      currentSeq !== null && Number.isFinite(currentSeq)
        ? currentSeq
        : Number(data.seq ?? lastSeq + 1);
    if (seq <= lastSeq) return;
    lastSeq = seq;
    await options.onEvent({ seq, event: currentEvent, data: data as AiRunEvent['data'] });
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let separator = buffer.search(/\r?\n\r?\n/);
      while (separator >= 0) {
        const block = buffer.slice(0, separator);
        const sepMatch = buffer.slice(separator).match(/^\r?\n\r?\n/);
        buffer = buffer.slice(separator + (sepMatch ? sepMatch[0].length : 2));
        eventName = 'message';
        eventSeq = null;
        dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (!line || line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon >= 0 ? line.slice(0, colon) : line;
          let valuePart = colon >= 0 ? line.slice(colon + 1) : '';
          if (valuePart.startsWith(' ')) valuePart = valuePart.slice(1);
          if (field === 'event') eventName = valuePart || 'message';
          else if (field === 'data') dataLines.push(valuePart);
          else if (field === 'id') {
            const parsed = Number(valuePart);
            if (Number.isFinite(parsed)) eventSeq = Math.floor(parsed);
          }
        }
        await flush();
        separator = buffer.search(/\r?\n\r?\n/);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader already released/cancelled.
    }
  }
  return { lastSeq };
}
