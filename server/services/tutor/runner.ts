import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';
import {
  appendRunEvent,
  finalizeRun,
  getOwnedRun,
  isActiveRunStatus,
  updateRunProgress,
  updateRunStatus,
  type RunRow,
  type RunStatus,
} from './events.js';
import {
  buildToolsForContext,
  listContextTools,
  beginToolCall,
  ClientContextSchema,
  executeServerTool,
  finishToolCall,
  isFatalToolError,
  markToolCallRunning,
  resolveItemAccess,
  toTransportTools,
  type ClientContext,
  type ToolExecContext,
  type TutorToolSpec,
} from './tools.js';
import {
  loadPromptMemories,
  createMemory,
  extractExplicitMemory,
  type MemoryView,
} from './memory.js';
import {
  sceneTargetItemIds,
  validateTeachingScene,
  type TeachingScene,
} from './teachingScene.js';
import { redactMessagesForAttempt, messageView, type MessageRow, type MessageView } from './history.js';
import {
  resolveModelConfig,
  streamModelStep,
  type TransportMessage,
  type TransportToolCall,
  type ModelStepResult,
} from './modelTransport.js';
import {
  encodeReasoningRecord,
  formatThinkingSummary,
  sanitizeDisplayReasoning,
  shouldEnableDeepThinking,
  type TeachingStyle,
  type ThinkingMode,
} from './thinkingPolicy.js';
import {
  describeToolArgs,
  describeToolResult,
  extractToolErrorCode,
  extractToolStepAck,
  isToolResultSuccess,
} from './toolSteps.js';
import { withLocalGpuLease } from './gpuLease.js';
import { buildDeterministicReviewCard, normalizeAiCard } from './drills.js';
import { assertExamLockedError, hasInProgressExam, subscribeExamStart } from './examLock.js';
import { loadAttemptItemUserState } from './itemAccess.js';
import { enqueueAiJob } from './jobs.js';
import {
  PAGE_ACTIONS,
  pageActionRequiresAck,
  type ClientActionClientStatus,
  type ClientActionStatus,
  type PageActionId,
} from '../../../shared/ai/pageActions.js';
import { getLearningContext, recordLearningEvent } from '../learning/state.js';
import {
  advanceSkillPolicy,
  applySkillPolicyToToolResult,
  filterToolsForSkill,
  planSkillTurn,
  scrubSkillText,
  type SkillTurnPlan,
} from './skills.js';
import { parseStoredScene } from './teachingScene.js';

type TerminalStatus = 'completed' | 'cancelled' | 'interrupted_resumable' | 'quota_stopped' | 'failed';
type AbortReason = 'cancel' | 'detach_grace' | 'exam_lock' | 'shutdown' | null;

export interface ClientAckInput {
  actionId: string;
  clientSessionId?: string;
  routeEpoch: number;
  status: ClientActionClientStatus;
  reason?: string;
  renderMode?: string;
  deferredByStylus?: boolean;
}

export interface ClientAckResult extends Omit<ClientAckInput, 'status'> {
  status: ClientActionStatus;
}

/**
 * Maps a page acknowledgement into the tool result returned to the model.
 * Only `applied` is a success; deferred/rejected/timeout never masquerade as applied.
 */
export function clientActionAckToToolResult(input: {
  actionId: string;
  action: PageActionId;
  status: ClientActionStatus;
  reason?: string;
  scene?: TeachingScene;
}): Record<string, unknown> {
  const { actionId, action, status, reason, scene } = input;
  switch (status) {
    case 'applied':
      return {
        ok: true,
        status: 'applied',
        mode: 'applied',
        actionId,
        action,
        ...(scene ? { sceneId: scene.sceneId } : {}),
      };
    case 'deferred':
      return {
        ok: false,
        status: 'deferred',
        error: 'ACTION_DEFERRED',
        actionId,
        action,
        message: '页面已接收但因当前操作延后执行，尚未生效；不要当作已完成。',
      };
    case 'stale_route':
      return {
        ok: false,
        status: 'stale_route',
        error: 'STALE_ROUTE',
        degraded: 'text_only',
        actionId,
        message: '页面已切换，已降级为纯文本讲解。',
      };
    case 'rejected':
      return {
        ok: false,
        status: 'rejected',
        error: 'CLIENT_ACTION_REJECTED',
        reason: reason ?? null,
        actionId,
        action,
        message:
          reason === 'AUTOPLAY_BLOCKED'
            ? '浏览器拦截了自动播放，请提示用户点击页面播放按钮。'
            : '页面拒绝了该动作，请不要声称已执行。',
      };
    case 'timeout':
      return {
        ok: false,
        status: 'timeout',
        error: 'CLIENT_ACTION_TIMEOUT',
        degraded: 'text_only',
        actionId,
        message: '页面未回执，已降级为纯文本讲解。',
      };
    default:
      return {
        ok: false,
        status: 'failed',
        error: 'CLIENT_ACTION_FAILED',
        degraded: 'text_only',
        actionId,
      };
  }
}

export interface CreateRunBody {
  sessionId?: string;
  message: string;
  clientContext?: ClientContext;
  clientRequestId?: string;
  workspaceId?: string;
  thinkingMode?: ThinkingMode;
  teachingStyle?: TeachingStyle;
  maxSteps?: number;
  maxToolCalls?: number;
  maxOutputTokens?: number;
}

interface ActiveRun {
  runId: string;
  userId: string;
  abortController: AbortController;
  abortReason: AbortReason;
  subscribers: Set<() => void>;
  detachTimer: NodeJS.Timeout | null;
  approvalWaiters: Map<string, (decision: 'approve' | 'reject') => void>;
  clientActionWaiters: Map<string, (ack: ClientAckResult) => void>;
  pendingClientAction: {
    actionId: string;
    toolName: string;
    action: PageActionId;
    targetClientSessionId: string;
    targetRouteEpoch: number;
    scene?: TeachingScene;
    args?: Record<string, unknown>;
  } | null;
  finalized: boolean;
}

interface SessionRow {
  session_id: string;
  user_id: string;
  title: string;
  context_scope: unknown;
  summary_text: string | null;
  summary_dirty: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

class TextDeltaBatcher {
  private pending = '';
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly emitDelta: (delta: string) => Promise<void>) {}

  push(delta: string): void {
    if (this.stopped || !delta) return;
    this.pending += delta;
    if (this.pending.length >= 48) {
      void this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, 40);
      this.timer.unref?.();
    }
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending) {
      const chunk = this.pending;
      this.pending = '';
      this.chain = this.chain.then(() => this.emitDelta(chunk)).catch(() => undefined);
    }
    return this.chain;
  }

  async drain(): Promise<void> {
    await this.flush();
    await this.chain;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

function abortError(): Error {
  const err = new Error('AI run aborted');
  err.name = 'AbortError';
  return err;
}

// Stop repeated tool cycles, not productive multi-step lessons. IDs change on
// every model round; compare the actual operations instead (including A/B loops).
function guardToolCycle(history: string[], calls: TransportToolCall[]) {
  const signature = crypto.createHash('sha256')
    .update(JSON.stringify(calls.map(({ toolName, input }) => [toolName, input])))
    .digest('hex');
  history.push(signature);
  if (history.length > 12) history.shift();
  for (let period = 1; period <= Math.floor(history.length / 3); period++) {
    const start = history.length - 3 * period;
    let i = start + period;
    while (i < history.length && history[i] === history[i - period]) i++;
    if (i === history.length) {
      throw Object.assign(new Error('工具重复执行，已停止。请换个问法。'), { code: 'MODEL_TOOL_LOOP' });
    }
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function parseStoredClientContext(value: unknown): ClientContext {
  const parsed = ClientContextSchema.safeParse(parseJsonObject(value));
  return parsed.success ? parsed.data : {};
}

function waitForApproval(
  active: ActiveRun,
  confirmId: string,
  timeoutMs: number,
): Promise<'approve' | 'reject' | 'timeout'> {
  if (active.abortController.signal.aborted) return Promise.resolve('reject');
  return new Promise<'approve' | 'reject' | 'timeout'>((resolve) => {
    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      clearTimeout(timer ?? undefined);
      timer = null;
      active.abortController.signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      active.approvalWaiters.delete(confirmId);
      cleanup();
      resolve('reject');
    };
    timer = setTimeout(() => {
      active.approvalWaiters.delete(confirmId);
      cleanup();
      resolve('timeout');
    }, timeoutMs);
    active.approvalWaiters.set(confirmId, (decision) => {
      cleanup();
      resolve(decision);
    });
    active.abortController.signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForClientAck(
  active: ActiveRun,
  actionId: string,
  timeoutMs: number,
): Promise<ClientAckResult> {
  if (active.abortController.signal.aborted) {
    return Promise.resolve({ actionId, status: 'failed', routeEpoch: 0, reason: 'ABORTED' });
  }
  return new Promise<ClientAckResult>((resolve) => {
    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      clearTimeout(timer ?? undefined);
      timer = null;
      active.abortController.signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      active.clientActionWaiters.delete(actionId);
      cleanup();
      resolve({ actionId, status: 'failed', routeEpoch: 0, reason: 'ABORTED' });
    };
    timer = setTimeout(() => {
      active.clientActionWaiters.delete(actionId);
      cleanup();
      resolve({ actionId, status: 'timeout', routeEpoch: 0, reason: 'ACK_TIMEOUT' });
    }, timeoutMs);
    active.clientActionWaiters.set(actionId, (ack) => {
      cleanup();
      resolve(ack);
    });
    active.abortController.signal.addEventListener('abort', onAbort, { once: true });
  });
}

const EXTERNAL_CONTEXT_PRIVATE_KEYS: Record<string, true> = {
  attachment: true,
  attachments: true,
  attachmentid: true,
  image: true,
  images: true,
  imagebase64: true,
  imagedata: true,
  imageurl: true,
  rawimage: true,
  base64: true,
  dataurl: true,
  file: true,
  files: true,
  fileid: true,
  filename: true,
  filecontent: true,
  filedata: true,
  document: true,
  documents: true,
  documentid: true,
  documentdata: true,
  privatedocument: true,
  privatedocuments: true,
  uploadeddocument: true,
  uploadeddocuments: true,
  handwritingimage: true,
  strokes: true,
  rawstrokes: true,
  inkstrokes: true,
};

function stripExternalContextValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, 60)
      .map((entry) => stripExternalContextValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[_\-\s]/g, '');
      if (EXTERNAL_CONTEXT_PRIVATE_KEYS[normalized]) continue;
      const cleaned = stripExternalContextValue(inner, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return value;
}

function sanitizeExternalClientContext(context: ClientContext): ClientContext {
  const cleaned = stripExternalContextValue(context);
  return cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)
    ? (cleaned as ClientContext)
    : {};
}

function buildSystemPrompt(params: {
  clientContext: ClientContext;
  memories: MemoryView[];
  summaryText: string | null;
  summaryDirty: boolean;
  attemptLine: string;
  learningContextLine: string;
  skillPlan: SkillTurnPlan | null;
  teachingStyle?: TeachingStyle;
  thinkingMode?: ThinkingMode;
  external?: boolean;
}): string {
  const contextForPrompt = params.external
    ? sanitizeExternalClientContext(params.clientContext)
    : params.clientContext;
  const lines = [
    '你是 InkPrep 的 2025 年英语四级（CET4）学习助教。',
    '范围仅限 2025 年英语四级；不得声称未审核内容为官方解析。',
    '严禁修改或代写官方真题、标准答案、人工听校状态、用户正式作答、交卷快照或墨迹；不得替用户选答案、交卷或删除笔迹。',
    '仿真考场由服务端全局锁定。未解锁题目不得透露正确答案字母、依据句或完整原文证据；只能做苏格拉底式引导。',
    '回答使用简洁中文，结合原文证据；讲解题目、原文、听力或知识点时，默认生成原生富卡片并自动调用工具：有纸面上下文时优先 present_teaching_scene 在真卷上做分步语义标注（每步最多 4 个 overlay），同时用 present_ai_card 输出原生学习卡片；独立对话页优先 present_ai_card。文字只保留简短结论，不要只回复长段文字；只有工具被拒绝、无有效锚点或纯聊天无内容可展示时才用文字降级。',
    '用户是否已作答、已核对或选了什么，以服务端 userState/currentItemState 与工具返回为准；禁止在未读取这些状态时假定“尚未作答”。',
    '仅当用户明确要求“记住”或表达长期偏好时，才可调用 memory_save_fact；不要凭空写入长期记忆。',
    '需要可长期复用的专项训练、语法树、听写、词卡、诊断或互动工具时，优先使用 workspace_compose / workspace_patch，不要声称已保存但未实际调用工具。',
    '涉及“刚才/这里/那个”等指代时，先调用 get_current_learning_state 获取确定性最近焦点；不要臆测未记录的行为。',
    '用户表达长期教学偏好时使用 propose_teaching_preference，经用户确认后生效，不要只写进普通回复。',
    '客户端页面动作需要回执确认：只有工具结果为 applied 才算生效；deferred/rejected/stale_route/timeout/failed 必须如实说明，不得声称已执行。',
    '搜索结果若标注 lexical_fallback，表示仅词法检索而非语义检索，须如实说明。',
    `服务端时间（UTC）：${new Date().toISOString()}`,
    `客户端上下文（只读，仅作定位参考，不可信以为权限）：${JSON.stringify(contextForPrompt)}`,
  ];
  if (params.teachingStyle === 'direct') {
    lines.push(
      '教学风格（直接精讲）：在严格遵守未解锁不泄答案的前提下，省去冗余反问，直接给出「核心结论 → 原文/原音依据 → 干扰项错因对比 → 同类避坑要点」。',
    );
  } else if (params.teachingStyle === 'socratic') {
    lines.push(
      '教学风格（引导带练）：优先结合学习者最近作答与查词卡点，先抛出 1 个直击关键点的引导问题或互动微练，一步步带着学生自己推出结论，避免直接灌输长篇讲义。',
    );
  }
  if (params.thinkingMode === 'deep') {
    lines.push('深度分析模式：请充分核对原文证据、长难句结构与选项限定词差异，确保每条结论有理有据。');
  }
  if (params.attemptLine) lines.push(params.attemptLine);
  if (params.learningContextLine) lines.push(params.learningContextLine);
  if (params.skillPlan?.systemFragment) lines.push(params.skillPlan.systemFragment);
  if (params.skillPlan?.learningBrief) {
    lines.push(`学习简报（<=400 tokens，仅作教学策略参考）：\n${params.skillPlan.learningBrief}`);
  }
  if (params.summaryText && !params.summaryDirty) {
    lines.push(`会话摘要：\n${params.summaryText.slice(0, 2000)}`);
  }
  if (params.memories.length > 0) {
    lines.push(
      `用户长期记忆（用户可在记忆管理里纠正或删除，仅供参考）：\n${params.memories
        .map((memory) => `- [${memory.category}] ${memory.statement}`)
        .join('\n')}`,
    );
  }
  if (params.external) {
    lines.push(
      '外部文本模型边界：禁止请求、读取或传输原始附件、图片、手写笔迹或私有文档内容；仅使用本对话已提供的题目与已审核文本。',
    );
  }
  return lines.join('\n');
}

interface RunToolCallParams {
  run: RunRow;
  runId: string;
  userId: string;
  active: ActiveRun;
  spec: TutorToolSpec;
  call: TransportToolCall;
  toolCtx: ToolExecContext;
  clientContext: ClientContext;
  scenes: TeachingScene[];
  referencedItems: Set<string>;
  skillPlan: SkillTurnPlan | null;
}

function extractPolicyScene(raw: unknown): TeachingScene | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if ('scene' in raw) {
    const parsed = parseStoredScene(raw.scene);
    if (parsed) return parsed;
  }
  return parseStoredScene(raw);
}

interface WorkspaceToolResult {
  workspaceId: string;
  workspace?: Record<string, unknown>;
  doc?: unknown;
  progress?: unknown;
  docVersion?: number;
  progressVersion?: number;
}

function extractWorkspaceToolResult(toolName: string, result: unknown): WorkspaceToolResult | null {
  if (toolName !== 'workspace_compose' && toolName !== 'workspace_patch') return null;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const record = result as Record<string, unknown>;
  if (record.ok === false) return null;
  const workspace =
    record.workspace && typeof record.workspace === 'object' && !Array.isArray(record.workspace)
      ? (record.workspace as Record<string, unknown>)
      : undefined;
  const workspaceIdRaw = record.workspaceId ?? (workspace ? workspace.workspaceId : undefined);
  if (typeof workspaceIdRaw !== 'string' || !workspaceIdRaw) return null;
  return {
    workspaceId: workspaceIdRaw,
    workspace,
    doc: record.doc,
    progress: record.progress,
    docVersion: typeof record.docVersion === 'number' ? record.docVersion : undefined,
    progressVersion: typeof record.progressVersion === 'number' ? record.progressVersion : undefined,
  };
}

function collectPersistedItemIds(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const entry of value) collectPersistedItemIds(entry, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of ['itemId', 'pinItemId']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate && !candidate.startsWith('FIXTURE-')) {
      out.add(candidate);
    }
  }
  if (Array.isArray(record.itemIds)) {
    for (const candidate of record.itemIds) {
      if (typeof candidate === 'string' && candidate && !candidate.startsWith('FIXTURE-')) {
        out.add(candidate);
      }
    }
  }
  for (const [key, inner] of Object.entries(record)) {
    if (key === 'itemId' || key === 'pinItemId' || key === 'itemIds') continue;
    collectPersistedItemIds(inner, out, depth + 1);
  }
}

/**
 * Client tool args may carry model-authored scene quotes/explanations. Only
 * structural locators are persisted for audit/redaction; raw narrative stays
 * in the ephemeral SSE event stream (and the model loop) only.
 */
function projectPersistedToolArgs(
  toolName: string,
  side: 'server' | 'client',
  rawInput: unknown,
  parsed: unknown,
  parsedOk: boolean,
): unknown {
  if (side !== 'client') return parsedOk ? parsed : {};
  if (toolName !== 'present_teaching_scene' && !parsedOk) return {};
  const source = parsedOk && parsed && typeof parsed === 'object' ? parsed : rawInput;
  const record =
    source && typeof source === 'object' && !Array.isArray(source)
      ? (source as Record<string, unknown>)
      : {};
  if (toolName !== 'present_teaching_scene') return record;
  const target =
    record.target && typeof record.target === 'object' && !Array.isArray(record.target)
      ? (record.target as Record<string, unknown>)
      : {};
  const itemIds = new Set<string>();
  collectPersistedItemIds(record, itemIds);
  const projected: Record<string, unknown> = {
    ...(typeof target.paperId === 'string' ? { paperId: target.paperId } : {}),
    ...(typeof target.itemId === 'string' ? { itemId: target.itemId } : {}),
    ...(typeof target.materialId === 'string' ? { materialId: target.materialId } : {}),
    ...(typeof target.segmentId === 'string' ? { segmentId: target.segmentId } : {}),
    ...(typeof record.sceneId === 'string' ? { sceneId: record.sceneId } : {}),
    ...(Array.isArray(record.steps) ? { stepCount: record.steps.length } : {}),
    ...(itemIds.size > 0 ? { itemIds: [...itemIds] } : {}),
  };
  return projected;
}

interface ToolOutcome {
  toolResult: unknown;
  stop?: boolean;
  finalStatus?: TerminalStatus;
  finalError?: string | null;
  cancelReason?: string | null;
}

export class TutorRuntime {
  private readonly activeRuns = new Map<string, ActiveRun>();

  constructor(
    private readonly db: DbClient,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  private wakeRun(runId: string): void {
    const active = this.activeRuns.get(runId);
    if (!active) return;
    for (const wake of [...active.subscribers]) {
      try {
        wake();
      } catch {
        // Subscriber teardown errors must not break the runner.
      }
    }
  }

  private async emit(
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<number> {
    const active = this.activeRuns.get(runId);
    if (active?.finalized && eventType !== 'run_finished') return -1;
    const result = await appendRunEvent(this.db, { runId, eventType, payload, idempotencyKey });
    if (!result.deduped) this.wakeRun(runId);
    return result.seq;
  }

  async recoverStaleRunsForUser(userId: string): Promise<void> {
    const rows = await this.db.query<{ run_id: string }>(
      `SELECT run_id FROM ai_runs
        WHERE user_id = $1
          AND status IN ('queued', 'streaming', 'waiting_approval', 'waiting_client_action')`,
      [userId],
    );
    for (const row of rows) {
      if (this.activeRuns.has(row.run_id)) continue;
      await finalizeRun(this.db, {
        runId: row.run_id,
        status: 'interrupted_resumable',
        errorCode: 'PROCESS_RESTARTED',
      });
      this.wakeRun(row.run_id);
    }
  }

  async createRun(
    userId: string,
    deviceId: string | null,
    body: CreateRunBody,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const parsedClientContext = ClientContextSchema.parse(body.clientContext ?? {});
    const requestedWorkspaceId = body.workspaceId ?? parsedClientContext.workspaceId ?? null;
    if (requestedWorkspaceId) {
      const ownedWorkspace = await this.db.queryOne<{ workspace_id: string }>(
        `SELECT workspace_id FROM learning_workspaces
          WHERE workspace_id = $1 AND user_id = $2 AND status <> 'deleted'`,
        [requestedWorkspaceId, userId],
      );
      if (!ownedWorkspace) {
        return { statusCode: 404, body: { error: 'WORKSPACE_NOT_FOUND' } };
      }
    }
    const clientContext: ClientContext = requestedWorkspaceId
      ? { ...parsedClientContext, workspaceId: requestedWorkspaceId }
      : parsedClientContext;
    if (clientContext.attemptId) {
      const attempt = await this.db.queryOne<{
        attempt_id: string;
        mode: string;
        status: string;
      }>(
        `SELECT attempt_id, mode, status FROM attempts WHERE attempt_id = $1 AND user_id = $2`,
        [clientContext.attemptId, userId],
      );
      if (!attempt) {
        return { statusCode: 404, body: { error: 'ATTEMPT_NOT_FOUND' } };
      }
      if (attempt.mode === 'exam' && attempt.status === 'in_progress') {
        return {
          statusCode: 403,
          body: {
            error: 'EXAM_IN_PROGRESS_LOCKED',
            code: 'EXAM_IN_PROGRESS_LOCKED',
            message: '模考进行中，全账号禁止使用 AI、查词与检索。',
          },
        };
      }
    }

    if (await hasInProgressExam(this.db, userId)) {
      return {
        statusCode: 403,
        body: {
          error: 'EXAM_IN_PROGRESS_LOCKED',
          code: 'EXAM_IN_PROGRESS_LOCKED',
          message: '模考进行中，全账号禁止使用 AI、查词与检索。',
        },
      };
    }

    await this.recoverStaleRunsForUser(userId);

    let session: SessionRow | undefined;
    if (body.sessionId) {
      session = await this.db.queryOne<SessionRow>(
        `SELECT * FROM ai_sessions WHERE session_id = $1 AND user_id = $2`,
        [body.sessionId, userId],
      );
      if (!session) {
        return { statusCode: 404, body: { error: 'SESSION_NOT_FOUND' } };
      }
    }

    if (session && body.clientRequestId) {
      const existing = await this.db.queryOne<RunRow>(
        `SELECT * FROM ai_runs
          WHERE session_id = $1 AND client_request_id = $2 AND user_id = $3`,
        [session.session_id, body.clientRequestId, userId],
      );
      if (existing) {
        return {
          statusCode: 200,
          body: {
            runId: existing.run_id,
            sessionId: existing.session_id,
            assistantMessageId: existing.assistant_message_id,
            status: existing.status,
            streamUrl: `/api/ai/runs/${existing.run_id}/stream`,
            deduplicated: true,
          },
        };
      }
    }

    const activeExisting = await this.db.queryOne<{ run_id: string }>(
      `SELECT run_id FROM ai_runs
        WHERE user_id = $1
          AND status IN ('queued', 'streaming', 'waiting_approval', 'waiting_client_action')
        LIMIT 1`,
      [userId],
    );
    if (activeExisting) {
      return {
        statusCode: 409,
        body: { error: 'AI_RUN_ALREADY_ACTIVE', activeRunId: activeExisting.run_id },
      };
    }

    const config = resolveModelConfig(this.env);
    const modelAlias = config.enabled ? config.alias : 'deterministic_fallback';
    const nowIso = new Date().toISOString();
    const sessionId = session?.session_id ?? `ses_${crypto.randomUUID()}`;
    const runId = `run_${crypto.randomUUID()}`;
    const userMessageId = `msg_${crypto.randomUUID()}`;
    const assistantMessageId = `msg_${crypto.randomUUID()}`;
    const title = session?.title ?? (body.message.replace(/\s+/g, ' ').trim().slice(0, 30) || '新对话');
    const thinkingMode: ThinkingMode =
      body.thinkingMode === 'off' || body.thinkingMode === 'deep' || body.thinkingMode === 'auto'
        ? body.thinkingMode
        : 'auto';
    const teachingStyle: TeachingStyle =
      body.teachingStyle === 'direct' || body.teachingStyle === 'socratic'
        ? body.teachingStyle
        : 'socratic';
    const storedContext = {
      ...clientContext,
      _thinkingMode: thinkingMode,
      _teachingStyle: teachingStyle,
    };
    // Persist the policy at creation. -1 is server-only; zero tools means no tools.
    const unmetered = this.env.INKPREP_TUTOR_UNMETERED === '1';
    const defaultSteps = thinkingMode === 'deep' ? 10 : 8;
    const defaultOutput = thinkingMode === 'deep' ? 6144 : 4096;
    const maxSteps = unmetered ? -1 : body.maxSteps ?? defaultSteps;
    const maxToolCalls = unmetered ? -1 : body.maxToolCalls ?? 12;
    const maxOutputTokens = unmetered ? -1 : body.maxOutputTokens ?? defaultOutput;
    const refs = new Set<string>();
    const addRef = (id?: string | null) => {
      if (id && !id.startsWith('FIXTURE-')) refs.add(id);
    };
    addRef(clientContext.itemId);
    addRef(clientContext.selection?.itemId);
    addRef(clientContext.lasso?.itemId);

    try {
      await this.db.withTransaction(async (tx) => {
        if (!session) {
          await tx.execute(
            `INSERT INTO ai_sessions
               (session_id, user_id, title, context_scope, summary_dirty, created_at, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, TRUE, NOW(), NOW())`,
            [sessionId, userId, title, JSON.stringify(clientContext)],
          );
        } else {
          await tx.execute(
            `UPDATE ai_sessions
                SET context_scope = $2::jsonb, summary_dirty = TRUE, updated_at = NOW()
              WHERE session_id = $1 AND user_id = $3`,
            [sessionId, JSON.stringify(clientContext), userId],
          );
        }
        await tx.execute(
          `INSERT INTO ai_messages
             (message_id, session_id, user_id, role, content_md, referenced_items_json,
              provenance_kind, ai_status, workspace_id, created_at)
           VALUES ($1, $2, $3, 'user', $4, $5::jsonb, 'ai_generated', 'user_input', $6, clock_timestamp())`,
          [userMessageId, sessionId, userId, body.message, JSON.stringify([...refs]), clientContext.workspaceId ?? null],
        );
        await tx.execute(
          `INSERT INTO ai_runs
             (run_id, session_id, user_id, device_id, page_instance_id, route_epoch, status,
              max_steps, max_tool_calls, max_output_tokens, model_alias, client_context_json,
              client_request_id, assistant_message_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, $9, $10, $11::jsonb, $12, $13, NOW(), NOW())`,
          [
            runId,
            sessionId,
            userId,
            deviceId,
            clientContext.pageInstanceId ?? clientContext.clientSessionId ?? null,
            clientContext.routeEpoch ?? 0,
            maxSteps,
            maxToolCalls,
            maxOutputTokens,
            modelAlias,
            JSON.stringify(storedContext),
            body.clientRequestId ?? null,
            assistantMessageId,
          ],
        );
        await tx.execute(
          `INSERT INTO ai_messages
             (message_id, session_id, user_id, run_id, role, content_md,
              provenance_kind, ai_status, model_alias, workspace_id, created_at)
           VALUES ($1, $2, $3, $4, 'assistant', '', 'ai_generated', 'verified_llm', $5, $6, clock_timestamp())`,
          [assistantMessageId, sessionId, userId, runId, modelAlias, clientContext.workspaceId ?? null],
        );
      });
    } catch (error) {
      const err = error as { code?: string };
      if (err?.code === '23505') {
        return { statusCode: 409, body: { error: 'AI_RUN_ALREADY_ACTIVE' } };
      }
      throw error;
    }

    setImmediate(() => {
      void this.executeRun(runId).catch((err) => {
        console.error(`[InkPrep Tutor] unhandled error in executeRun(${runId}):`, err);
      });
    });

    return {
      statusCode: 202,
      body: {
        runId,
        sessionId,
        assistantMessageId,
        status: 'queued',
        modelAlias,
        streamUrl: `/api/ai/runs/${runId}/stream`,
        createdAt: nowIso,
      },
    };
  }

  async cancelRun(
    userId: string,
    runId: string,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const run = await getOwnedRun(this.db, runId, userId);
    if (!run) return { statusCode: 404, body: { error: 'RUN_NOT_FOUND' } };
    if (!isActiveRunStatus(run.status)) {
      return {
        statusCode: 200,
        body: { ok: true, runId, status: run.status, cancelled: false },
      };
    }
    const active = this.activeRuns.get(runId);
    const finalized = await finalizeRun(this.db, {
      runId,
      status: 'cancelled',
      errorCode: 'CANCELLED',
      cancelReason: 'user_cancelled',
      payload: { sessionId: run.session_id, assistantMessageId: run.assistant_message_id },
    });
    if (active) {
      active.finalized = true;
      active.abortReason = 'cancel';
      if (!active.abortController.signal.aborted) active.abortController.abort();
    }
    this.wakeRun(runId);
    return {
      statusCode: 200,
      body: { ok: true, runId, status: finalized.status, cancelled: true },
    };
  }

  async approveRun(
    userId: string,
    runId: string,
    confirmId: string | undefined,
    decision: 'approve' | 'reject',
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const run = await getOwnedRun(this.db, runId, userId);
    if (!run) return { statusCode: 404, body: { error: 'RUN_NOT_FOUND' } };
    if (run.status !== 'waiting_approval') {
      return {
        statusCode: 409,
        body: { error: 'RUN_NOT_WAITING_APPROVAL', status: run.status },
      };
    }
    const active = this.activeRuns.get(runId);
    if (!active || active.approvalWaiters.size === 0) {
      return { statusCode: 409, body: { error: 'CONFIRMATION_NOT_PENDING' } };
    }
    let target = confirmId ?? null;
    if (target !== null && !active.approvalWaiters.has(target)) {
      return { statusCode: 409, body: { error: 'CONFIRMATION_NOT_PENDING' } };
    }
    if (target === null) {
      target = active.approvalWaiters.keys().next().value ?? null;
    }
    if (target === null) {
      return { statusCode: 409, body: { error: 'CONFIRMATION_NOT_PENDING' } };
    }
    const waiter = active.approvalWaiters.get(target);
    active.approvalWaiters.delete(target);
    waiter?.(decision === 'approve' ? 'approve' : 'reject');
    return {
      statusCode: 200,
      body: { ok: true, runId, confirmId: target, decision },
    };
  }

  async resolveClientAck(
    userId: string,
    runId: string,
    ack: ClientAckInput,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const run = await getOwnedRun(this.db, runId, userId);
    if (!run) return { statusCode: 404, body: { error: 'RUN_NOT_FOUND' } };
    const active = this.activeRuns.get(runId);
    const waiter = active?.clientActionWaiters.get(ack.actionId);
    if (!active || !waiter) {
      return {
        statusCode: 409,
        body: { error: 'CLIENT_ACTION_NOT_PENDING', actionId: ack.actionId },
      };
    }
    const context = parseStoredClientContext(run.client_context_json);
    const expectedEpoch = Number(run.route_epoch ?? context.routeEpoch ?? 0);
    const expectedClient = context.clientSessionId ?? null;
    let status: ClientActionStatus = ack.status;
    if (
      status !== 'stale_route' &&
      (ack.routeEpoch !== expectedEpoch ||
        (expectedClient !== null && ack.clientSessionId !== undefined && ack.clientSessionId !== expectedClient))
    ) {
      status = 'stale_route';
    }
    const normalized: ClientAckResult = { ...ack, status };
    active.clientActionWaiters.delete(ack.actionId);
    waiter(normalized);
    return {
      statusCode: 200,
      body: { ok: true, runId, actionId: ack.actionId, accepted: true, status },
    };
  }

  getPendingClientAction(runId: string): {
    actionId: string;
    toolName: string;
    action: PageActionId;
    targetClientSessionId: string;
    targetRouteEpoch: number;
    scene?: TeachingScene;
    args?: Record<string, unknown>;
  } | null {
    return this.activeRuns.get(runId)?.pendingClientAction ?? null;
  }

  notifyDetach(runId: string): void {
    const active = this.activeRuns.get(runId);
    if (!active || active.subscribers.size > 0 || active.abortController.signal.aborted) return;
    void this.scheduleDetachGrace(runId);
  }

  private async scheduleDetachGrace(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (!active || active.subscribers.size > 0 || active.abortController.signal.aborted) return;
    const rawGrace = Number(this.env.INKPREP_TUTOR_DETACH_GRACE_MS);
    const graceMs =
      this.env.INKPREP_TUTOR_DETACH_GRACE_MS !== undefined &&
      Number.isFinite(rawGrace) &&
      rawGrace >= 0
        ? Math.floor(rawGrace)
        : 30_000;
    try {
      await this.db.execute(
        `UPDATE ai_runs
            SET detach_deadline_at = NOW() + ($2::bigint * INTERVAL '1 millisecond'),
                updated_at = NOW()
          WHERE run_id = $1
            AND status IN ('queued', 'streaming', 'waiting_approval', 'waiting_client_action')`,
        [runId, graceMs],
      );
    } catch {
      // Best-effort deadline visibility; timer still enforces grace.
    }
    if (
      this.activeRuns.get(runId) !== active ||
      active.subscribers.size > 0 ||
      active.abortController.signal.aborted
    ) {
      return;
    }
    if (active.detachTimer) clearTimeout(active.detachTimer);
    active.detachTimer = setTimeout(() => {
      active.detachTimer = null;
      if (this.activeRuns.get(runId) !== active) return;
      if (active.subscribers.size > 0) return;
      if (active.abortController.signal.aborted) return;
      active.abortReason = 'detach_grace';
      active.abortController.abort();
    }, graceMs);
  }

  attachSubscriber(runId: string, wake: () => void): () => void {
    const active = this.activeRuns.get(runId);
    if (!active) return () => undefined;
    active.subscribers.add(wake);
    if (active.detachTimer) {
      clearTimeout(active.detachTimer);
      active.detachTimer = null;
    }
    void this.db
      .execute(
        `UPDATE ai_runs SET detach_deadline_at = NULL
          WHERE run_id = $1 AND detach_deadline_at IS NOT NULL`,
        [runId],
      )
      .catch(() => undefined);
    return () => {
      active.subscribers.delete(wake);
      if (active.subscribers.size === 0 && this.activeRuns.get(runId) === active) {
        void this.scheduleDetachGrace(runId);
      }
    };
  }

  shutdown(): void {
    for (const active of this.activeRuns.values()) {
      if (active.detachTimer) {
        clearTimeout(active.detachTimer);
        active.detachTimer = null;
      }
      if (!active.abortController.signal.aborted) {
        active.abortReason = active.abortReason ?? 'shutdown';
        active.abortController.abort();
      }
    }
  }

  private async dispatchClientAction(params: {
    run: RunRow;
    runId: string;
    userId: string;
    active: ActiveRun;
    toolName: string;
    toolCallId: string;
    action: PageActionId;
    args: Record<string, unknown>;
    scene?: TeachingScene;
    clientContext: ClientContext;
  }): Promise<Record<string, unknown>> {
    const { run, runId, userId, active, toolName, toolCallId, action, args, scene, clientContext } = params;
    const signal = active.abortController.signal;
    const actionId = `act_${crypto.randomUUID()}`;
    const targetRouteEpoch = Number(run.route_epoch ?? clientContext.routeEpoch ?? 0);
    const requiresAck = pageActionRequiresAck(action);
    const targetClientSessionId = clientContext.clientSessionId ?? null;
    if (!targetClientSessionId) {
      await this.emit(runId, 'client_action_dispatched', {
        actionId,
        toolCallId,
        callId: null,
        action,
        targetClientSessionId: null,
        targetRouteEpoch,
        requiresAck,
        args,
        ...(scene ? { scene } : {}),
      });
      await this.emit(runId, 'client_action_ack', {
        actionId,
        status: 'rejected',
        reason: 'NO_ACTIVE_PAGE',
        clientSessionId: null,
        routeEpoch: targetRouteEpoch,
      });
      return {
        ok: false,
        status: 'rejected',
        error: 'NO_ACTIVE_PAGE',
        actionId,
        action,
        message: '当前没有可执行的页面，请提示用户在对应练习页操作。',
      };
    }
    active.pendingClientAction = {
      actionId,
      toolName,
      action,
      targetClientSessionId,
      targetRouteEpoch,
      ...(scene ? { scene } : {}),
      args,
    };
    await updateRunStatus(this.db, runId, 'waiting_client_action');
    await this.emit(runId, 'client_action_dispatched', {
      actionId,
      toolCallId,
      callId: null,
      action,
      targetClientSessionId,
      targetRouteEpoch,
      requiresAck,
      args,
      ...(scene ? { scene } : {}),
    });
    const ackTimeoutMs = parsePositiveInt(this.env.INKPREP_TUTOR_CLIENT_ACTION_TIMEOUT_MS, 3_000);
    const ack = requiresAck
      ? await waitForClientAck(active, actionId, ackTimeoutMs)
      : { actionId, status: 'applied' as ClientActionStatus, routeEpoch: targetRouteEpoch };
    active.pendingClientAction = null;
    if (signal.aborted) throw abortError();
    if (await hasInProgressExam(this.db, userId)) {
      active.abortReason = 'exam_lock';
      throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
    }
    await updateRunStatus(this.db, runId, 'streaming');
    await this.emit(runId, 'client_action_ack', {
      actionId,
      status: ack.status,
      clientSessionId: ack.clientSessionId ?? targetClientSessionId,
      routeEpoch: ack.routeEpoch,
      ...(ack.reason ? { reason: ack.reason } : {}),
      ...(ack.renderMode ? { renderMode: ack.renderMode } : {}),
      ...(ack.deferredByStylus ? { deferredByStylus: true } : {}),
    });
    const mapped = clientActionAckToToolResult({
      actionId,
      action,
      status: ack.status,
      reason: ack.reason,
      scene,
    });
    return {
      ...mapped,
      ...(ack.renderMode ? { renderMode: ack.renderMode } : {}),
      ...(ack.deferredByStylus ? { deferredByStylus: true } : {}),
    };
  }

  private async finishAndEmitToolStep(params: {
    runId: string;
    toolCallId: string;
    callId: string;
    toolName: string;
    toolResult: unknown;
    toolArgs?: unknown;
    argsSummary: string;
    startedAtMs: number;
    startedAt: string;
    persist?: boolean;
    replay?: boolean;
    statusOverride?: 'succeeded' | 'failed' | 'rejected';
    errorOverride?: string | null;
  }): Promise<void> {
    const {
      runId,
      toolCallId,
      callId,
      toolName,
      toolResult,
      toolArgs,
      argsSummary,
      startedAtMs,
      startedAt,
      persist = true,
      replay = false,
      statusOverride,
      errorOverride,
    } = params;
    const ok = isToolResultSuccess(toolResult);
    const candidateError = ok ? null : (errorOverride ?? extractToolErrorCode(toolResult));
    const error =
      candidateError === null
        ? null
        : /^[A-Z][A-Z0-9_]{1,63}$/.test(candidateError)
          ? candidateError
          : 'TOOL_FAILED';
    const status =
      statusOverride ??
      (ok
        ? 'succeeded'
        : error === 'USER_REJECTED' || error === 'APPROVAL_TIMEOUT'
          ? 'rejected'
          : 'failed');
    if (persist) {
      const dbStatus = status === 'rejected' ? 'rejected' : ok ? 'succeeded' : 'failed';
      await finishToolCall(this.db, callId, dbStatus, toolResult);
    }
    const finishedAtMs = Date.now();
    await this.emit(runId, 'tool_call_result', {
      toolCallId,
      callId,
      toolName,
      ok,
      status,
      error,
      argsSummary,
      resultSummary: describeToolResult(toolName, toolResult, toolArgs),
      ack: extractToolStepAck(toolName, toolResult),
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      ...(replay ? { replay: true } : {}),
    });
  }

  private async runToolCall(params: RunToolCallParams): Promise<ToolOutcome> {
    const { run, runId, userId, active, spec, call, toolCtx, clientContext, skillPlan } = params;
    const signal = active.abortController.signal;
    const baseKey = call.toolCallId || crypto.randomUUID();
    const idempotencyKey = `${runId}:${baseKey}`;
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const argsSummary = describeToolArgs(spec.name, call.input);

    if (call.input && typeof call.input === 'object') {
      const maybeItem = (call.input as Record<string, unknown>).itemId;
      if (typeof maybeItem === 'string' && maybeItem && !maybeItem.startsWith('FIXTURE-')) {
        params.referencedItems.add(maybeItem);
      }
    }

    if (await hasInProgressExam(this.db, userId)) {
      active.abortReason = 'exam_lock';
      throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
    }

    const parsedForPersist = spec.inputSchema.safeParse(call.input ?? {});
    const persistedArgs = projectPersistedToolArgs(
      spec.name,
      spec.side,
      call.input,
      parsedForPersist.success ? parsedForPersist.data : undefined,
      parsedForPersist.success,
    );
    const isWriteConfirm = spec.side === 'server' && spec.risk === 'write_confirm';
    const begin = await beginToolCall(this.db, {
      runId,
      userId,
      toolName: spec.name,
      isWriteTool: spec.isWriteTool,
      idempotencyKey: spec.isWriteTool ? idempotencyKey : null,
      args: persistedArgs,
      initialStatus: isWriteConfirm ? 'pending' : 'running',
    });
    const callId = begin.callId;

    await this.emit(runId, 'tool_call_requested', {
      toolCallId: call.toolCallId,
      callId,
      toolName: spec.name,
      side: spec.side,
      risk: spec.risk,
      argsSummary,
      startedAt,
    });

    const emitOutcome = (
      toolResult: unknown,
      options: {
        persist?: boolean;
        replay?: boolean;
        statusOverride?: 'succeeded' | 'failed' | 'rejected';
        errorOverride?: string | null;
      } = {},
    ) =>
      this.finishAndEmitToolStep({
        runId,
        toolCallId: call.toolCallId,
        callId,
        toolName: spec.name,
        toolResult,
        toolArgs: call.input,
        argsSummary,
        startedAtMs,
        startedAt,
        ...options,
      });

    if (spec.side === 'client') {
      if (spec.name === 'present_teaching_scene') {
        const validation = await validateTeachingScene(this.db, userId, call.input, {
          attemptId: toolCtx.attemptId,
        });
        if (!validation.ok) {
          const toolResult = {
            ok: false,
            error: validation.code,
            message: validation.message,
            issues: 'issues' in validation ? validation.issues : undefined,
          };
          await emitOutcome(toolResult, { errorOverride: validation.code });
          return { toolResult };
        }
        let scene = validation.scene;
        let policyApplied: unknown;
        if (skillPlan) {
          const policyResult = applySkillPolicyToToolResult(skillPlan, spec.name, call.input, {
            ok: true,
            scene,
          });
          scene = extractPolicyScene(policyResult) ?? scene;
          if (policyResult && typeof policyResult === 'object' && 'policyApplied' in policyResult) {
            policyApplied = policyResult.policyApplied;
          }
        }
        for (const itemId of sceneTargetItemIds(scene)) {
          if (!itemId.startsWith('FIXTURE-')) params.referencedItems.add(itemId);
        }
        const canDrivePage = Boolean(
          clientContext.clientSessionId && clientContext.route && Number.isFinite(Number(run.route_epoch)),
        );
        if (!canDrivePage) {
          params.scenes.push(scene);
          await this.emit(runId, 'teaching_scene', { scene, sceneId: scene.sceneId, mode: 'stored' });
          const toolResult = {
            ok: true,
            mode: 'stored',
            status: 'applied',
            sceneId: scene.sceneId,
            ...(policyApplied !== undefined ? { policyApplied } : {}),
          };
          await emitOutcome(toolResult);
          return { toolResult };
        }
        let dispatched = await this.dispatchClientAction({
          run,
          runId,
          userId,
          active,
          toolName: spec.name,
          toolCallId: call.toolCallId,
          action: PAGE_ACTIONS.APPLY_SCENE,
          args: { sceneId: scene.sceneId },
          scene,
          clientContext,
        });
        if (policyApplied !== undefined) dispatched = { ...dispatched, policyApplied };
        if (dispatched.ok === true) params.scenes.push(scene);
        await emitOutcome(dispatched);
        return { toolResult: dispatched };
      }

      const parsed = spec.inputSchema.safeParse(call.input ?? {});
      if (!parsed.success) {
        const toolResult = { ok: false, error: 'INVALID_TOOL_ARGS' };
        await emitOutcome(toolResult);
        return { toolResult };
      }
      const actionMap: Record<string, PageActionId> = {
        clear_teaching_scene: PAGE_ACTIONS.CLEAR_SCENE,
        audio_play_cue_loop: PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
        audio_set_rate: PAGE_ACTIONS.AUDIO_SET_RATE,
      };
      const action = actionMap[spec.name];
      if (!action) {
        const toolResult = { ok: false, error: 'UNSUPPORTED_CLIENT_ACTION' };
        await emitOutcome(toolResult);
        return { toolResult };
      }
      let toolResult = await this.dispatchClientAction({
        run,
        runId,
        userId,
        active,
        toolName: spec.name,
        toolCallId: call.toolCallId,
        action,
        args: parsed.data as Record<string, unknown>,
        clientContext,
      });
      if (skillPlan) {
        toolResult = applySkillPolicyToToolResult(
          skillPlan,
          spec.name,
          parsed.data,
          toolResult,
        ) as Record<string, unknown>;
      }
      await emitOutcome(toolResult);
      return { toolResult };
    }

    // Server tools
    const parsedArgs = spec.inputSchema.safeParse(call.input ?? {});
    if (!parsedArgs.success) {
      const toolResult = { ok: false, error: 'INVALID_TOOL_ARGS', issues: parsedArgs.error.issues };
      await emitOutcome(toolResult);
      return { toolResult };
    }

    if (isWriteConfirm) {
      if (begin.replay) {
        const toolResult = begin.replayResult ?? { ok: false, error: 'IDEMPOTENT_REPLAY_EMPTY' };
        await emitOutcome(toolResult, { persist: false, replay: true });
        return { toolResult };
      }
      const confirmId = begin.callId;
      const summary =
        spec.confirmationSummary?.(parsedArgs.data) ?? `执行写操作 ${spec.name}`;
      await updateRunStatus(this.db, runId, 'waiting_approval');
      await this.emit(runId, 'confirm_required', {
        confirmId,
        callId: confirmId,
        toolCallId: call.toolCallId,
        toolName: spec.name,
        summary,
        argsPreview: parsedArgs.data,
        idempotencyKey,
      });
      const approvalTimeoutMs = parsePositiveInt(
        this.env.INKPREP_TUTOR_APPROVAL_TIMEOUT_MS,
        10 * 60_000,
      );
      const decision = await waitForApproval(active, confirmId, approvalTimeoutMs);
      if (signal.aborted) throw abortError();
      if (await hasInProgressExam(this.db, userId)) {
        active.abortReason = 'exam_lock';
        throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
      }
      if (decision !== 'approve') {
        const reason = decision === 'timeout' ? 'APPROVAL_TIMEOUT' : 'USER_REJECTED';
        const toolResult = { ok: false, error: reason };
        await emitOutcome(toolResult, {
          statusOverride: 'rejected',
          errorOverride: reason,
        });
        await this.emit(runId, 'confirm_resolved', {
          confirmId,
          decision: 'rejected',
          reason,
        });
        return {
          toolResult,
          stop: true,
          finalStatus: 'cancelled',
          finalError: null,
          cancelReason: decision === 'timeout' ? 'approval_timeout' : 'approval_rejected',
        };
      }

      await this.emit(runId, 'confirm_resolved', { confirmId, decision: 'approved' });
      await markToolCallRunning(this.db, confirmId);
      await updateRunStatus(this.db, runId, 'streaming');
      if (await hasInProgressExam(this.db, userId)) {
        active.abortReason = 'exam_lock';
        throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
      }
      const executed = await executeServerTool(spec, parsedArgs.data, toolCtx);
      let toolResult: unknown = executed.ok
        ? executed.result
        : { ok: false, error: executed.error, issues: executed.issues };
      if (executed.ok && skillPlan) {
        toolResult = applySkillPolicyToToolResult(
          skillPlan,
          spec.name,
          parsedArgs.data,
          executed.result,
        );
      }
      await emitOutcome(toolResult, {
        errorOverride: executed.ok ? null : executed.error,
      });
      return { toolResult };
    }

    if (begin.replay) {
      const toolResult = begin.replayResult ?? { ok: false, error: 'IDEMPOTENT_REPLAY_EMPTY' };
      await emitOutcome(toolResult, { persist: false, replay: true });
      return { toolResult };
    }
    if (await hasInProgressExam(this.db, userId)) {
      active.abortReason = 'exam_lock';
      throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
    }
    const executed = await executeServerTool(spec, parsedArgs.data, toolCtx);
    let toolResult: unknown = executed.ok
      ? executed.result
      : { ok: false, error: executed.error, issues: executed.issues };
    if (executed.ok && skillPlan) {
      toolResult = applySkillPolicyToToolResult(
        skillPlan,
        spec.name,
        parsedArgs.data,
        executed.result,
      );
    }
    await emitOutcome(toolResult, {
      errorOverride: executed.ok ? null : executed.error,
    });
    return { toolResult };
  }

  private async executeRun(runId: string): Promise<void> {
    if (this.activeRuns.has(runId)) return;
    const run = await this.db.queryOne<RunRow>(`SELECT * FROM ai_runs WHERE run_id = $1`, [runId]);
    if (!run || !isActiveRunStatus(run.status)) return;
    if (run.status === 'waiting_approval' || run.status === 'waiting_client_action') return;

    const active: ActiveRun = {
      runId,
      userId: run.user_id,
      abortController: new AbortController(),
      abortReason: null,
      subscribers: new Set(),
      detachTimer: null,
      approvalWaiters: new Map(),
      clientActionWaiters: new Map(),
      pendingClientAction: null,
      finalized: false,
    };
    this.activeRuns.set(runId, active);
    const signal = active.abortController.signal;
    const batcher = new TextDeltaBatcher(async (delta) => {
      if (signal.aborted) return;
      await this.emit(runId, 'text_delta', { delta });
    });
    // Raw model reasoning is never emitted or persisted; only the safe
    // thinking-status summary below may reach the client/history.
    // Promptly abort an already-running AI turn (model step, approval wait, client
    // action, tool execution) as soon as any device starts an exam for this account.
    const abortForExamLock = () => {
      if (signal.aborted || active.finalized) return;
      active.abortReason = 'exam_lock';
      active.abortController.abort();
      this.wakeRun(runId);
    };
    const unsubscribeExamStart = subscribeExamStart(run.user_id, abortForExamLock);
    let examWatchBusy = false;
    const examWatchTimer = setInterval(() => {
      if (signal.aborted || active.finalized || examWatchBusy) return;
      examWatchBusy = true;
      void hasInProgressExam(this.db, run.user_id)
        .then((locked) => {
          if (locked) abortForExamLock();
        })
        .catch(() => undefined)
        .finally(() => {
          examWatchBusy = false;
        });
    }, parsePositiveInt(this.env.INKPREP_TUTOR_EXAM_WATCH_MS, 2_000));
    examWatchTimer.unref?.();

    let assistantText = '';
    let thinkingMs = 0;
    let thinkingSummary: string | null = null;
    let storedReasoningText = '';
    let allowReasoningText = false;
    const rawStoredCtx =
      typeof run.client_context_json === 'string'
        ? (() => {
            try {
              return JSON.parse(run.client_context_json) as Record<string, unknown>;
            } catch {
              return {};
            }
          })()
        : (run.client_context_json as Record<string, unknown> | null) ?? {};
    const runThinkingMode: ThinkingMode =
      rawStoredCtx._thinkingMode === 'off' ||
      rawStoredCtx._thinkingMode === 'deep' ||
      rawStoredCtx._thinkingMode === 'auto'
        ? rawStoredCtx._thinkingMode
        : 'auto';
    const runTeachingStyle: TeachingStyle =
      rawStoredCtx._teachingStyle === 'direct' || rawStoredCtx._teachingStyle === 'socratic'
        ? rawStoredCtx._teachingStyle
        : 'socratic';
    let totalIn = 0;
    let totalOut = 0;
    let stepsUsed = 0;
    let toolCallsUsed = 0;
    let finalStatus: TerminalStatus = 'completed';
    let finalError: string | null = null;
    let cancelReason: string | null = null;
    let modelAlias = run.model_alias;
    const assistantMessageId = run.assistant_message_id;
    const scenes: TeachingScene[] = [];
    const referencedItems = new Set<string>();
    let usedMemoryIds: string[] = [];
    let sessionIdForSummary = run.session_id;
    let latestWorkspaceId: string | null = null;
    let skillPlan: SkillTurnPlan | null = null;
    let selfLocateScrubPlan: SkillTurnPlan | null = null;
    let suppressedStreamingForSkill = false;
    const presentedCards: Array<{ type: string; props: Record<string, unknown> }> = [];
    const presentedCardKeys = new Set<string>();
    const addPresentedCard = (raw: unknown): void => {
      const card = normalizeAiCard(raw);
      if (!card) return;
      const key = `${card.type}:${JSON.stringify(card.props)}`;
      if (presentedCardKeys.has(key)) return;
      presentedCardKeys.add(key);
      presentedCards.push(card);
    };
    const collectToolCards = (toolResult: unknown): void => {
      if (!toolResult || typeof toolResult !== 'object' || Array.isArray(toolResult)) return;
      const record = toolResult as Record<string, unknown>;
      if (record.card !== undefined) addPresentedCard(record.card);
      if (Array.isArray(record.cards)) {
        for (const card of record.cards) addPresentedCard(card);
      }
    };

    try {
      const freshRun = await this.db.queryOne<{ status: string }>(
        `SELECT status FROM ai_runs WHERE run_id = $1`,
        [runId],
      );
      if (!freshRun || !isActiveRunStatus(freshRun.status)) {
        return;
      }
      await updateRunProgress(this.db, runId, { status: 'streaming' });
      if (signal.aborted) throw abortError();
      await this.emit(
        runId,
        'run_started',
        { sessionId: run.session_id, modelAlias: run.model_alias, status: 'streaming' },
        'run_started',
      );

      const session = await this.db.queryOne<SessionRow>(
        `SELECT * FROM ai_sessions WHERE session_id = $1 AND user_id = $2`,
        [run.session_id, run.user_id],
      );
      if (!session) {
        throw Object.assign(new Error('SESSION_NOT_FOUND'), { code: 'SESSION_NOT_FOUND' });
      }
      sessionIdForSummary = session.session_id;

      const clientContext = parseStoredClientContext(run.client_context_json);
      const attemptId = clientContext.attemptId;
      latestWorkspaceId = clientContext.workspaceId ?? null;

      const userMessageRow = await this.db.queryOne<{ content_md: string }>(
        `SELECT content_md FROM ai_messages
          WHERE run_id = $1 AND role = 'user'
          ORDER BY created_at DESC LIMIT 1`,
        [runId],
      );
      const userMessage = userMessageRow?.content_md ?? '';

      const extractedMemory = extractExplicitMemory(userMessage);
      if (extractedMemory) {
        try {
          const created = await createMemory(this.db, run.user_id, {
            category: extractedMemory.category,
            statement: extractedMemory.statement,
            source: 'user_explicit',
          });
          await this.emit(runId, 'memory_saved', { memory: created.memory });
        } catch {
          // Rejected duplicate or invalid statement: continue without saving.
        }
      }

      const promptMemories = await loadPromptMemories(this.db, run.user_id);
      usedMemoryIds = promptMemories.memories.map((memory) => memory.memoryId);

      const historyRows = await this.db.query<MessageRow>(
        `SELECT message_id, session_id, user_id, run_id, role, content_md, reasoning_summary,
                attachments_json, scene_json, cards_json, referenced_items_json, used_memory_ids,
                provenance_kind, ai_status, model_alias, token_in, token_out, workspace_id, created_at
           FROM ai_messages
          WHERE session_id = $1 AND user_id = $2
          ORDER BY created_at ASC, message_id ASC
          LIMIT 200`,
        [run.session_id, run.user_id],
      );
      const historyViews = historyRows
        .map(messageView)
        .filter((message) => message.messageId !== assistantMessageId);
      const redactedHistory = await redactMessagesForAttempt(
        this.db,
        run.user_id,
        historyViews,
        attemptId,
      );
      const hasRedactedHistory = redactedHistory.some((message) => message.redacted === true);
      const historyLimit = parsePositiveInt(this.env.INKPREP_TUTOR_HISTORY_MESSAGES, 8);
      const transportMessages: TransportMessage[] = [];
      for (const message of redactedHistory.slice(-historyLimit)) {
        if (message.role === 'system_notice') continue;
        if (message.role === 'assistant' && !message.contentMd.trim() && !message.scene) continue;
        transportMessages.push({
          role: message.role === 'user' ? 'user' : 'assistant',
          content: message.contentMd.slice(0, 4000),
        });
        for (const itemId of message.referencedItems) {
          if (!itemId.startsWith('FIXTURE-')) referencedItems.add(itemId);
        }
      }

      const addRef = (id?: string | null) => {
        if (id && !id.startsWith('FIXTURE-')) referencedItems.add(id);
      };
      addRef(clientContext.itemId);
      addRef(clientContext.selection?.itemId);
      addRef(clientContext.lasso?.itemId);

      let attemptLine = '';
      if (attemptId) {
        const attempt = await this.db.queryOne<{
          attempt_id: string;
          paper_id: string;
          mode: string;
          status: string;
        }>(
          `SELECT attempt_id, paper_id, mode, status FROM attempts
            WHERE attempt_id = $1 AND user_id = $2`,
          [attemptId, run.user_id],
        );
        if (attempt) {
          attemptLine = `当前练习：attemptId=${attempt.attempt_id}, paperId=${attempt.paper_id}, mode=${attempt.mode}, status=${attempt.status}。答案仅在题目已核对/揭晓时通过工具返回，不得泄露未解锁答案。`;
          if (clientContext.itemId) {
            const access = await resolveItemAccess(this.db, run.user_id, clientContext.itemId);
            attemptLine += `当前题目 ${clientContext.itemId} 答案解锁状态：${access.unlocked ? '已解锁' : '未解锁'}。`;
            const userState = await loadAttemptItemUserState(
              this.db, run.user_id, attempt.attempt_id, clientContext.itemId,
            );
            if (userState) {
              attemptLine += `当前题目真实作答状态（服务端权威，禁止臆测“尚未作答”）：${JSON.stringify(userState)}。`;
            }
          }
        }
      }

      const learningContext = await getLearningContext(this.db, run.user_id);
      let learningContextLine = '';
      if (learningContext.recordingPaused) {
        learningContextLine = '用户已暂停学习行为记录（recordingPaused=true），不得声称观察到新的学习行为。';
      } else if (learningContext.recentFocus.length > 0) {
        const focusSummary = learningContext.recentFocus
          .slice(0, 4)
          .map((item) => ({
            domain: item.domain,
            eventType: item.eventType,
            refs: item.refs,
            epistemicState: item.epistemicState,
          }));
        learningContextLine = `最近确定性学习焦点（只读，按时间新到旧）：${JSON.stringify(focusSummary)}`;
      }
      skillPlan = await planSkillTurn(this.db, {
        userId: run.user_id,
        message: userMessage,
        clientContext,
        workspaceId: latestWorkspaceId,
      });
      if (skillPlan.stage === 'self_locate') selfLocateScrubPlan = skillPlan;
      try {
        await recordLearningEvent(this.db, run.user_id, {
          eventId: crypto.randomUUID(),
          domain: 'ai',
          eventType: 'ai.session_asked',
          deviceId: run.device_id ?? 'server',
          correlationId: runId,
          refs: {
            attemptId: attemptId ?? undefined,
            paperId: clientContext.paperId,
            materialId: clientContext.materialId,
            itemId: clientContext.itemId,
            segmentId: clientContext.segmentId,
            workspaceId: latestWorkspaceId ?? undefined,
            skillId: skillPlan?.skillId ?? undefined,
          },
          payload: {
            hasContext: Boolean(attemptId || clientContext.paperId || clientContext.itemId),
            skillId: skillPlan?.skillId ?? null,
            skillVersion: skillPlan?.skillVersion ?? null,
          },
          epistemicState: 'observed',
          occurredAtMs: Date.now(),
        });
      } catch {
        // Learning-state evidence recording is auxiliary and must not block chat.
      }

      const config = resolveModelConfig(this.env);
      const externalModel = !config.local;
      // Decide once per run: everyday questions stay on normal mode; complex
      // diagnosis / writing review may use DeepSeek thinking with same-run echo.
      const thinkingEnabled = shouldEnableDeepThinking({
        provider: config.provider,
        message: userMessage,
        skillId: skillPlan?.skillId ?? null,
        route: clientContext.route ?? null,
        thinkingMode: runThinkingMode,
      });
      // Security gate: raw reasoning text may only stream/persist when every
      // referenced item in context is already unlocked (never leak answers via CoT).
      allowReasoningText = thinkingEnabled && skillPlan?.stage !== 'self_locate';
      if (allowReasoningText) {
        const checkIds = new Set<string>();
        for (const candidate of [clientContext.itemId, clientContext.selection?.itemId, clientContext.lasso?.itemId]) {
          if (typeof candidate === 'string' && candidate && !candidate.startsWith('FIXTURE-')) {
            checkIds.add(candidate);
          }
        }
        for (const itemId of checkIds) {
          const access = await resolveItemAccess(this.db, run.user_id, itemId, { attemptId });
          if (!access.unlocked) {
            allowReasoningText = false;
            break;
          }
        }
      }
      const buildCurrentSystemPrompt = () =>
        buildSystemPrompt({
          clientContext,
          memories: promptMemories.memories,
          summaryText: hasRedactedHistory ? null : session.summary_text,
          summaryDirty: Boolean(session.summary_dirty) || hasRedactedHistory,
          attemptLine,
          learningContextLine,
          skillPlan,
          teachingStyle: runTeachingStyle,
          thinkingMode: runThinkingMode,
          external: externalModel,
        });
      let systemPrompt = buildCurrentSystemPrompt();
      const contextualToolSpecs = listContextTools(clientContext);
      let activeToolSpecs = skillPlan
        ? filterToolsForSkill(contextualToolSpecs, skillPlan)
        : buildToolsForContext(clientContext, {
            message: userMessage,
            workspaceId: latestWorkspaceId,
            includeLearningState: true,
          });
      const toolCtx: ToolExecContext = {
        db: this.db,
        env: this.env,
        userId: run.user_id,
        runId,
        sessionId: run.session_id,
        assistantMessageId: assistantMessageId ?? undefined,
        attemptId,
        workspaceId: latestWorkspaceId,
        clientContext,
        signal,
      };

      if (!config.enabled) {
        if (await hasInProgressExam(this.db, run.user_id)) {
          active.abortReason = 'exam_lock';
          throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
        }
        const reason = config.reason ?? 'disabled';
        modelAlias = 'deterministic_fallback';
        assistantText = 'AI 暂不可用。问题已保存在对话中，你可以继续做题或查看本地解析。';
        await this.emit(runId, 'model_fallback', {
          reason,
          modelAlias: 'deterministic_fallback',
        });
        try {
          const deterministicCard = await buildDeterministicReviewCard(this.db, run.user_id);
          if (deterministicCard) {
            addPresentedCard(deterministicCard);
            assistantText = 'AI 暂不可用。可以先用你的学习记录做一组复习题。';
          }
        } catch (error) {
          if (isFatalToolError(error)) throw error;
        }
        batcher.push(assistantText);
        await batcher.drain();
        finalStatus = 'completed';
      } else {
        modelAlias = config.alias;
        const unmetered = run.max_steps === -1 && this.env.INKPREP_TUTOR_UNMETERED === '1';
        const timeoutMs = parsePositiveInt(this.env.INKPREP_AI_TIMEOUT_MS, unmetered ? 120_000 : 25_000);
        // Even in unmetered acceptance mode, enforce a high hard safety cap to prevent runaway loops.
        const maxSteps = unmetered ? 40 : Math.min(run.max_steps, skillPlan?.maxSteps ?? Infinity);
        const maxToolCalls = unmetered ? 60 : Math.min(run.max_tool_calls, skillPlan?.maxToolCalls ?? Infinity);
        const toolHistory: string[] = [];
        let stopLoop = false;

        for (let step = 0; step < maxSteps; step += 1) {
          if (stopLoop) break;
          if (signal.aborted) throw abortError();
          if (await hasInProgressExam(this.db, run.user_id)) {
            active.abortReason = 'exam_lock';
            throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
          }
          if (step > 0 && skillPlan) {
            skillPlan = advanceSkillPolicy(skillPlan);
            if (skillPlan.stage === 'self_locate') selfLocateScrubPlan = skillPlan;
            activeToolSpecs = filterToolsForSkill(contextualToolSpecs, skillPlan);
            systemPrompt = buildCurrentSystemPrompt();
          }
          const transportTools = toTransportTools(activeToolSpecs);
          const remainingOutput = unmetered ? undefined : run.max_output_tokens - totalOut;
          if (remainingOutput !== undefined && remainingOutput <= 0) {
            finalStatus = 'quota_stopped';
            finalError = 'MAX_OUTPUT_TOKENS';
            break;
          }
          stepsUsed = step + 1;
          await updateRunProgress(this.db, runId, { stepsUsed });

          const stepStartedAtMs = Date.now();
          const timeoutController = new AbortController();
          const timeoutTimer = setTimeout(() => timeoutController.abort(), timeoutMs);
          const combinedSignal = AbortSignal.any([signal, timeoutController.signal]);
          let stepResult: ModelStepResult;
          let emittedThinkingStart = false;
          let reasoningBuffer = '';
          let lastReasoningFlushMs = 0;
          const flushReasoningBuffer = async (force = false) => {
            if (!reasoningBuffer) return;
            const now = Date.now();
            if (!force && now - lastReasoningFlushMs < 140) return;
            const chunk = reasoningBuffer;
            reasoningBuffer = '';
            lastReasoningFlushMs = now;
            await this.emit(runId, 'reasoning_delta', { delta: chunk });
          };
          try {
            const invoke = () =>
              streamModelStep({
                config,
                system: systemPrompt,
                messages: transportMessages,
                tools: transportTools,
                abortSignal: combinedSignal,
                maxOutputTokens: remainingOutput,
                sessionId: run.session_id,
                thinkingEnabled,
                onReasoningDelta: thinkingEnabled
                  ? async (delta) => {
                      if (!emittedThinkingStart) {
                        emittedThinkingStart = true;
                        await this.emit(runId, 'thinking_status', {
                          enabled: true,
                          phase: 'thinking',
                          mode: runThinkingMode,
                          safeOnly: !allowReasoningText,
                          summary: allowReasoningText ? '正在深度思考…' : '正在安全分析思路（已防剧透）…',
                        });
                      }
                      if (!allowReasoningText || !delta) return;
                      reasoningBuffer += delta;
                      await flushReasoningBuffer(false);
                    }
                  : undefined,
                onTextDelta: (delta) => {
                  assistantText += delta;
                  if (suppressedStreamingForSkill || (skillPlan && skillPlan.stage === 'self_locate')) {
                    suppressedStreamingForSkill = true;
                    return;
                  }
                  batcher.push(delta);
                },
              });
            if (config.local) {
              // Local model classes share the same local GPU lease slot.
              stepResult = await withLocalGpuLease(this.db, invoke, {
                env: this.env,
                signal: combinedSignal,
                owner: 'tutor-chat',
              });
            } else {
              // External HTTPS provider does not consume the local GPU slot.
              stepResult = await invoke();
            }
          } catch (error) {
            if (signal.aborted) throw error;
            if (timeoutController.signal.aborted) {
              throw Object.assign(new Error('模型请求超时'), {
                code: 'MODEL_TIMEOUT',
                name: 'ModelTimeoutError',
              });
            }
            throw error;
          } finally {
            clearTimeout(timeoutTimer);
            await flushReasoningBuffer(true).catch(() => undefined);
            await batcher.drain();
          }

          if (signal.aborted) throw abortError();
          if (await hasInProgressExam(this.db, run.user_id)) {
            active.abortReason = 'exam_lock';
            throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
          }
          totalIn += stepResult.usage.inputTokens;
          totalOut += stepResult.usage.outputTokens;
          await updateRunProgress(this.db, runId, {
            promptTokens: totalIn,
            completionTokens: totalOut,
          });

          if (thinkingEnabled && stepResult.reasoning.trim()) {
            thinkingMs += Math.max(0, Date.now() - stepStartedAtMs);
            thinkingSummary = formatThinkingSummary(thinkingMs);
            if (allowReasoningText) {
              const sanitizedStep = sanitizeDisplayReasoning(stepResult.reasoning, 1400);
              if (sanitizedStep) {
                storedReasoningText = storedReasoningText
                  ? `${storedReasoningText}\n\n${sanitizedStep}`
                  : sanitizedStep;
              }
            }
            await this.emit(runId, 'thinking_status', {
              enabled: true,
              phase: 'done',
              mode: runThinkingMode,
              safeOnly: !allowReasoningText,
              durationMs: thinkingMs,
              summary: thinkingSummary,
            });
          }

          if (!unmetered && totalOut > run.max_output_tokens) {
            finalStatus = 'quota_stopped';
            finalError = 'MAX_OUTPUT_TOKENS';
            break;
          }

          if (stepResult.toolCalls.length === 0) break;
          guardToolCycle(toolHistory, stepResult.toolCalls);
          transportMessages.push({
            role: 'assistant',
            content: stepResult.text,
            toolCalls: stepResult.toolCalls,
            ...(thinkingEnabled && stepResult.reasoning
              ? { reasoningContent: stepResult.reasoning }
              : {}),
          });

          for (const call of stepResult.toolCalls) {
            if (signal.aborted) throw abortError();
            if (toolCallsUsed >= maxToolCalls) {
              finalStatus = 'quota_stopped';
              finalError = 'MAX_TOOL_CALLS_REACHED';
              stopLoop = true;
              break;
            }
            if (await hasInProgressExam(this.db, run.user_id)) {
              active.abortReason = 'exam_lock';
              throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
            }
            toolCallsUsed += 1;
            await updateRunProgress(this.db, runId, { toolCallsUsed });

            const spec = activeToolSpecs.find((tool) => tool.name === call.toolName);
            if (!spec) {
              const unknownName = call.toolName || 'unknown';
              const startedAtMs = Date.now();
              const startedAt = new Date(startedAtMs).toISOString();
              const argsSummary = describeToolArgs(unknownName, call.input);
              const unknownBegin = await beginToolCall(this.db, {
                runId,
                userId: run.user_id,
                toolName: unknownName,
                isWriteTool: false,
                args: {},
                initialStatus: 'running',
              });
              await this.emit(runId, 'tool_call_requested', {
                toolCallId: call.toolCallId,
                callId: unknownBegin.callId,
                toolName: unknownName,
                side: 'unknown',
                risk: 'read',
                argsSummary,
                startedAt,
              });
              const toolResult = { ok: false, error: 'UNKNOWN_TOOL', toolName: unknownName };
              await this.finishAndEmitToolStep({
                runId,
                toolCallId: call.toolCallId,
                callId: unknownBegin.callId,
                toolName: unknownName,
                toolResult,
                toolArgs: call.input,
                argsSummary,
                startedAtMs,
                startedAt,
              });
              transportMessages.push({
                role: 'tool',
                content: '',
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                toolResult,
              });
              continue;
            }

            const outcome = await this.runToolCall({
              run,
              runId,
              userId: run.user_id,
              active,
              spec,
              call,
              toolCtx,
              clientContext,
              scenes,
              referencedItems,
              skillPlan,
            });
            collectToolCards(outcome.toolResult);
            const workspaceResult = extractWorkspaceToolResult(spec.name, outcome.toolResult);
            if (workspaceResult) {
              latestWorkspaceId = workspaceResult.workspaceId;
              toolCtx.workspaceId = workspaceResult.workspaceId;
              await this.emit(runId, 'workspace_changed', {
                action: spec.name === 'workspace_compose' ? 'compose' : 'patch',
                workspaceId: workspaceResult.workspaceId,
                workspace: workspaceResult.workspace,
                doc: workspaceResult.doc,
                progress: workspaceResult.progress,
                docVersion: workspaceResult.docVersion,
                progressVersion: workspaceResult.progressVersion,
              });
            }
            if (outcome.stop) {
              stopLoop = true;
              finalStatus = outcome.finalStatus ?? 'cancelled';
              finalError = outcome.finalError ?? null;
              cancelReason = outcome.cancelReason ?? null;
              break;
            }
            transportMessages.push({
              role: 'tool',
              content: '',
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              toolResult: outcome.toolResult,
            });
          }

          if (!stopLoop && step === maxSteps - 1) {
            finalStatus = 'quota_stopped';
            finalError = 'MAX_STEPS_REACHED';
            break;
          }
        }
      }
      if (selfLocateScrubPlan) assistantText = scrubSkillText(selfLocateScrubPlan, assistantText);
      if (suppressedStreamingForSkill && assistantText) {
        batcher.push(assistantText);
      }
      // Never finalize a completed-looking turn if an abort or exam lock landed
      // while the fallback card or final output was being assembled.
      if (signal.aborted) throw abortError();
      if (await hasInProgressExam(this.db, run.user_id)) {
        active.abortReason = 'exam_lock';
        throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
      }
    } catch (error) {
      const err = error as Error & { code?: string; name?: string; statusCode?: number };
      if (signal.aborted && active.abortReason) {
        if (active.abortReason === 'detach_grace') {
          finalStatus = 'interrupted_resumable';
          finalError = 'DETACHED_GRACE_EXPIRED';
        } else if (active.abortReason === 'exam_lock') {
          finalStatus = 'cancelled';
          finalError = 'EXAM_IN_PROGRESS_LOCKED';
        } else if (active.abortReason === 'shutdown') {
          finalStatus = 'interrupted_resumable';
          finalError = 'SERVER_SHUTDOWN';
        } else {
          finalStatus = 'cancelled';
          finalError = 'CANCELLED';
        }
      } else if (err?.code === 'EXAM_IN_PROGRESS_LOCKED') {
        finalStatus = 'cancelled';
        finalError = 'EXAM_IN_PROGRESS_LOCKED';
      } else if (err?.code === 'AUTH_REQUIRED' || err?.statusCode === 401) {
        finalStatus = 'failed';
        finalError = 'AUTH_REQUIRED';
      } else if (err?.code === 'LOCAL_GPU_BUSY') {
        finalStatus = 'failed';
        finalError = 'LOCAL_GPU_BUSY';
      } else if (err?.code === 'MODEL_TIMEOUT' || err?.name === 'TimeoutError') {
        finalStatus = 'failed';
        finalError = 'MODEL_TIMEOUT';
      } else if (err?.name === 'AbortError') {
        finalStatus = 'failed';
        finalError = 'MODEL_ABORTED';
      } else {
        finalStatus = 'failed';
        finalError = err?.code && /^[A-Z0-9_]+$/.test(err.code) ? err.code : 'MODEL_ERROR';
      }
      if (!signal.aborted || finalStatus === 'failed' || finalError === 'EXAM_IN_PROGRESS_LOCKED') {
        await this.emit(runId, 'error', {
          error: finalError,
          message: (err?.message ?? 'AI 运行失败').slice(0, 300),
          status: finalStatus,
        }).catch(() => undefined);
      }
      await batcher.drain().catch(() => undefined);
    } finally {
      try {
        await batcher.drain().catch(() => undefined);
        const latestScene = scenes.length > 0 ? scenes[scenes.length - 1] : null;
        const cards: unknown[] = [...presentedCards];
        const cardKeys = new Set(
          presentedCards.map((card) => `${card.type}:${JSON.stringify(card.props)}`),
        );
        if (latestScene) {
          for (const step of latestScene.steps) {
            if (!step.card) continue;
            const normalized = normalizeAiCard(step.card);
            if (!normalized) continue;
            const key = `${normalized.type}:${JSON.stringify(normalized.props)}`;
            if (cardKeys.has(key)) continue;
            cardKeys.add(key);
            cards.push(normalized);
          }
        }
        if (assistantMessageId) {
          await this.db.execute(
            `UPDATE ai_messages
                SET content_md = $2,
                    reasoning_summary = $3,
                    scene_json = $4::jsonb,
                    cards_json = $5::jsonb,
                    referenced_items_json = $6::jsonb,
                    used_memory_ids = $7::text[],
                    ai_status = $8,
                    model_alias = $9,
                    token_in = $10,
                    token_out = $11,
                    workspace_id = $12
              WHERE message_id = $1`,
            [
              assistantMessageId,
              assistantText,
              encodeReasoningRecord(thinkingSummary, allowReasoningText ? storedReasoningText : null),
              latestScene ? JSON.stringify(latestScene) : null,
              JSON.stringify(cards),
              JSON.stringify([...referencedItems]),
              usedMemoryIds,
              modelAlias === 'deterministic_fallback' || !modelAlias ? 'fallback_unverified' : 'verified_llm',
              modelAlias,
              totalIn,
              totalOut,
              latestWorkspaceId,
            ],
          );
        }
        await this.db.execute(
          `UPDATE ai_sessions SET updated_at = NOW() WHERE session_id = $1`,
          [run.session_id],
        );
        await this.db.execute(
          `UPDATE ai_tool_calls
              SET status = 'failed', finished_at = NOW()
            WHERE run_id = $1 AND status IN ('pending', 'running', 'approved')`,
          [runId],
        );
        const finalResult = await finalizeRun(this.db, {
          runId,
          status: finalStatus,
          errorCode: finalError,
          cancelReason,
          payload: { sessionId: run.session_id, assistantMessageId },
        });
        active.finalized = true;
        this.wakeRun(runId);

        if (finalResult.status === 'completed' || finalResult.status === 'quota_stopped') {
          try {
            const countRow = await this.db.queryOne<{ c: number | string }>(
              `SELECT COUNT(*) AS c FROM ai_messages WHERE session_id = $1`,
              [sessionIdForSummary],
            );
            if (Number(countRow?.c ?? 0) >= 4) {
              await enqueueAiJob(this.db, {
                queueLane: 'maintenance',
                jobType: 'session_summarize',
                userId: run.user_id,
                dedupeKey: `session_summarize:${sessionIdForSummary}`,
                payload: { sessionId: sessionIdForSummary, userId: run.user_id },
              });
            }
          } catch {
            // Summary job enqueue is best-effort; history still works without it.
          }
        }
      } catch {
        // DB may be closing during shutdown; never leak unhandled rejections.
      } finally {
        unsubscribeExamStart();
        clearInterval(examWatchTimer);
        batcher.stop();
        if (active.detachTimer) {
          clearTimeout(active.detachTimer);
          active.detachTimer = null;
        }
        active.approvalWaiters.clear();
        active.clientActionWaiters.clear();
        this.activeRuns.delete(runId);
      }
    }
  }

  async getOwnedRun(runId: string, userId: string): Promise<RunRow | undefined> {
    return getOwnedRun(this.db, runId, userId);
  }
}
