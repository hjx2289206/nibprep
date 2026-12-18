import { WORKSPACE_KINDS as COMPILER_WORKSPACE_KINDS } from './uiCompiler.js';

/**
 * Safe, user-visible tool-step projections for the AI Harness timeline.
 *
 * Raw tool arguments/results stay in `ai_tool_calls` (and the model loop);
 * history and SSE only receive these curated one-line summaries plus real
 * status/timing/ack metadata. Never include free-form user text, answers,
 * transcripts, attachment payloads or model reasoning here.
 */

export type ToolStepSide = 'server' | 'client' | 'unknown';
export type ToolStepRisk = 'read' | 'ui_ephemeral' | 'write_reversible' | 'write_confirm';
export type ToolStepStatus =
  | 'pending'
  | 'approved'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'rejected';
export type ToolStepAckStatus =
  | 'applied'
  | 'deferred'
  | 'rejected'
  | 'stale_route'
  | 'timeout'
  | 'failed';

export interface ToolStepAck {
  status: ToolStepAckStatus;
  reason: string | null;
  renderMode: string | null;
  deferredByStylus: boolean;
}

export interface ToolStepView {
  callId: string;
  toolCallId: string | null;
  toolName: string;
  side: ToolStepSide;
  risk: ToolStepRisk | null;
  status: ToolStepStatus;
  ok: boolean;
  error: string | null;
  argsSummary: string;
  resultSummary: string | null;
  ack: ToolStepAck | null;
  durationMs: number | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ToolCallRecord {
  call_id: string;
  tool_name: string;
  status: string;
  args_jsonb?: unknown;
  result_jsonb?: unknown;
  created_at?: Date | string | null;
  finished_at?: Date | string | null;
}

const CLIENT_TOOLS: Record<string, true> = {
  present_teaching_scene: true,
  clear_teaching_scene: true,
  audio_play_cue_loop: true,
  audio_set_rate: true,
};

const TOOL_META: Record<string, { side: ToolStepSide; risk: ToolStepRisk }> = {
  get_item_detail: { side: 'server', risk: 'read' },
  get_learning_summary: { side: 'server', risk: 'read' },
  get_vocab_summary: { side: 'server', risk: 'read' },
  search_items: { side: 'server', risk: 'read' },
  get_current_learning_state: { side: 'server', risk: 'read' },
  present_teaching_scene: { side: 'client', risk: 'ui_ephemeral' },
  clear_teaching_scene: { side: 'client', risk: 'ui_ephemeral' },
  memory_save_fact: { side: 'server', risk: 'write_reversible' },
  guidance_save_personal_override: { side: 'server', risk: 'write_confirm' },
  audio_play_cue_loop: { side: 'client', risk: 'ui_ephemeral' },
  audio_set_rate: { side: 'client', risk: 'ui_ephemeral' },
  present_ai_card: { side: 'server', risk: 'ui_ephemeral' },
  drill_create_temp_practice: { side: 'server', risk: 'ui_ephemeral' },
  study_plan_create: { side: 'server', risk: 'write_confirm' },
  workspace_compose: { side: 'server', risk: 'write_reversible' },
  workspace_patch: { side: 'server', risk: 'write_reversible' },
  propose_teaching_preference: { side: 'server', risk: 'write_confirm' },
};

/**
 * Tools whose controlled server result may mention an item id (e.g. recent
 * learning focus) without ever revealing answers/evidence. Such calls must not
 * by themselves lock conversation history; every other tool stays reviewed.
 */
const HISTORY_LOCK_EXEMPT_TOOLS: Record<string, true> = {
  get_current_learning_state: true,
};

export function isHistoryLockExemptTool(toolName: unknown): boolean {
  return typeof toolName === 'string' && HISTORY_LOCK_EXEMPT_TOOLS[toolName] === true;
}

const TOOL_STEP_STATUSES: readonly ToolStepStatus[] = [
  'pending',
  'approved',
  'running',
  'succeeded',
  'failed',
  'rejected',
];
const ACK_STATUSES: readonly ToolStepAckStatus[] = [
  'applied',
  'deferred',
  'rejected',
  'stale_route',
  'timeout',
  'failed',
];
const MEMORY_CATEGORIES = [
  'preference',
  'goal',
  'weakness',
  'recurring_error',
  'mastery',
  'vocab_grammar_note',
  'uploaded_note_ref',
] as const;
const CARD_TYPES = [
  'evidence_contrast',
  'paraphrase_contrast',
  'vocab_matrix',
  'mini_drill',
  'audio_loop',
  'writing_diff',
  'skill_trend',
  'study_plan_draft',
] as const;
const WORKSPACE_KINDS: Record<string, true> = Object.fromEntries(
  COMPILER_WORKSPACE_KINDS.map((kind) => [kind, true as const]),
);

const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,119}$/;
const SAFE_RENDER_MODE_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

function parseJsonish(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  const parsed = parseJsonish(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function safeToken(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = String(value).trim();
  return SAFE_TOKEN_PATTERN.test(text) ? text : '';
}

function safeToolName(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return TOOL_NAME_PATTERN.test(text) ? text : 'unknown_tool';
}

function safeEnum(value: unknown, allowed: readonly string[]): string {
  return typeof value === 'string' && allowed.includes(value) ? value : '';
}

function safeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000
    ? Math.floor(value)
    : null;
}

function safeRate(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.25 && value <= 4
    ? String(Math.round(value * 100) / 100)
    : '';
}

function formatClock(ms: number): string {
  const totalTenths = Math.max(0, Math.round(ms / 100));
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
}

function toIsoTimestamp(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function toolSideOf(toolName: string): ToolStepSide {
  if (CLIENT_TOOLS[toolName]) return 'client';
  if (TOOL_META[toolName]) return 'server';
  if (toolName === 'unknown' || !TOOL_NAME_PATTERN.test(toolName)) return 'unknown';
  return 'unknown';
}

export function isToolResultSuccess(value: unknown): boolean {
  const record = asRecord(value);
  if (record.ok === true) return true;
  return record.ok === undefined && record.status === 'applied';
}

export function extractToolErrorCode(value: unknown): string | null {
  const record = asRecord(value);
  const raw = record.error;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  return ERROR_CODE_PATTERN.test(text) ? text : 'TOOL_FAILED';
}

export function extractToolStepAck(toolName: string, value: unknown): ToolStepAck | null {
  if (toolSideOf(toolName) !== 'client') return null;
  const record = asRecord(value);
  const status = safeEnum(record.status, ACK_STATUSES) as ToolStepAckStatus | '';
  if (!status) return null;
  const reasonRaw = typeof record.reason === 'string' ? record.reason.trim() : '';
  const renderRaw =
    typeof record.renderMode === 'string'
      ? record.renderMode.trim()
      : typeof record.mode === 'string'
        ? record.mode.trim()
        : '';
  return {
    status,
    reason: ERROR_CODE_PATTERN.test(reasonRaw) ? reasonRaw : null,
    renderMode: SAFE_RENDER_MODE_PATTERN.test(renderRaw) ? renderRaw : null,
    deferredByStylus: record.deferredByStylus === true,
  };
}

/** Safe one-line argument summary. Never echoes free-form user/model text. */
export function describeToolArgs(toolName: string, rawArgs: unknown): string {
  const args = asRecord(rawArgs);
  const name = safeToolName(toolName);
  switch (name) {
    case 'get_item_detail': {
      const itemId = safeToken(args.itemId);
      return `读取题目详情${itemId ? ` · ${itemId}` : ''}`;
    }
    case 'get_learning_summary': {
      const limit = safeCount(args.limit);
      return `读取最近作答统计${limit !== null ? ` · 最多 ${limit} 条` : ''}`;
    }
    case 'get_vocab_summary': {
      const limit = safeCount(args.limit);
      return `读取生词本摘要${limit !== null ? ` · 最多 ${limit} 条` : ''}`;
    }
    case 'search_items': {
      const limit = safeCount(args.limit);
      return `检索 2025 四级真题与材料${limit !== null ? ` · 最多 ${limit} 条` : ''}`;
    }
    case 'get_current_learning_state':
      return '读取最近学习焦点';
    case 'present_teaching_scene': {
      const target = asRecord(args.target);
      const itemId = safeToken(target.itemId);
      const materialId = safeToken(target.materialId);
      const segmentId = safeToken(target.segmentId);
      const label = itemId
        ? `题目 ${itemId}`
        : materialId
          ? `材料 ${materialId}`
          : segmentId
            ? `听力段 ${segmentId}`
            : '';
      const steps = safeCount(args.stepCount) ?? (Array.isArray(args.steps) ? args.steps.length : null);
      return `展示页面讲解${label ? ` · ${label}` : ''}${steps !== null ? ` · ${steps} 步` : ''}`;
    }
    case 'clear_teaching_scene':
      return '清除页面 AI 标注';
    case 'memory_save_fact': {
      const category = safeEnum(args.category, MEMORY_CATEGORIES);
      return `保存长期记忆${category ? ` · ${category}` : ''}`;
    }
    case 'guidance_save_personal_override': {
      const itemId = safeToken(args.itemId);
      return `保存个人讲解版本${itemId ? ` · ${itemId}` : ''}（仅本人可见）`;
    }
    case 'audio_play_cue_loop': {
      const cueId = safeToken(args.cueId);
      const startMs = typeof args.startMs === 'number' && Number.isFinite(args.startMs) && args.startMs >= 0 ? args.startMs : null;
      const endMs = typeof args.endMs === 'number' && Number.isFinite(args.endMs) && args.endMs >= 0 ? args.endMs : null;
      const rate = safeRate(args.rate);
      const range = startMs !== null || endMs !== null
        ? ` · ${startMs !== null ? formatClock(startMs) : '?'}–${endMs !== null ? formatClock(endMs) : '?'}`
        : '';
      return `定位并循环原音句${cueId ? ` · ${cueId}` : ''}${range}${rate ? ` · ${rate}x` : ''}`;
    }
    case 'audio_set_rate': {
      const rate = safeRate(args.rate);
      return `调整原音倍速${rate ? ` · ${rate}x` : ''}`;
    }
    case 'present_ai_card': {
      const cardType = safeEnum(args.cardType, CARD_TYPES);
      return `展示学习卡片${cardType ? ` · ${cardType}` : ''}`;
    }
    case 'drill_create_temp_practice': {
      const items = Array.isArray(args.items) ? args.items.length : null;
      return `生成临时微训练${items !== null ? ` · ${items} 题` : ''}`;
    }
    case 'study_plan_create': {
      const minutes = safeCount(args.budgetMinutes);
      return `创建并开始学习计划${minutes !== null ? ` · ${minutes} 分钟` : ''}`;
    }
    case 'workspace_compose': {
      const kindRaw = typeof args.kind === 'string' ? args.kind : '';
      const kind = WORKSPACE_KINDS[kindRaw] ? kindRaw : '';
      const workspaceId = safeToken(args.workspaceId);
      const blocks = Array.isArray(args.blocks) ? args.blocks.length : null;
      return `生成学习工作区${workspaceId ? ` · ${workspaceId}` : kind ? ` · ${kind}` : ''}${blocks !== null ? ` · ${blocks} 块` : ''}`;
    }
    case 'workspace_patch': {
      const workspaceId = safeToken(args.workspaceId);
      const appendBlocks = Array.isArray(args.appendBlocks) ? args.appendBlocks.length : null;
      const blocks = Array.isArray(args.blocks) ? args.blocks.length : null;
      const patch = asRecord(args.patch);
      const nodeId = safeToken(args.nodeId ?? patch.nodeId);
      return `更新学习工作区${workspaceId ? ` · ${workspaceId}` : ''}${nodeId ? ` · 节点 ${nodeId}` : ''}${appendBlocks !== null ? ` · 追加 ${appendBlocks} 块` : blocks !== null ? ` · ${blocks} 块` : ''}`;
    }
    case 'propose_teaching_preference': {
      const targetSkillId = safeToken(args.targetSkillId);
      return `提出个人教学偏好${targetSkillId ? ` · ${targetSkillId}` : ''}`;
    }
    default:
      return `调用工具 · ${name}`;
  }
}

/** Safe one-line result summary. Never echoes answers, transcripts or private text. */
export function describeToolResult(
  toolName: string,
  rawResult: unknown,
  rawArgs?: unknown,
): string {
  const name = safeToolName(toolName);
  const result = asRecord(rawResult);
  const args = asRecord(rawArgs);
  const ok = isToolResultSuccess(result);
  if (!ok) {
    const error = extractToolErrorCode(result);
    if (error === 'NO_ACTIVE_PAGE') return '当前没有可执行的页面，未执行';
    const ack = extractToolStepAck(name, result);
    if (ack) {
      switch (ack.status) {
        case 'deferred':
          return '页面暂缓执行，尚未生效';
        case 'stale_route':
          return '页面已切换，已降级为纯文本';
        case 'timeout':
          return '页面未回执，已降级为纯文本';
        case 'rejected':
          return ack.reason === 'AUTOPLAY_BLOCKED'
            ? '浏览器拦截自动播放，未执行'
            : '页面已拒绝，未执行';
        case 'failed':
          return '页面执行失败';
        case 'applied':
          break;
      }
    }
    if (error === 'INVALID_TOOL_ARGS') return '参数不合法，未执行';
    if (error === 'UNKNOWN_TOOL') return '未知工具，未执行';
    if (error === 'USER_REJECTED') return '用户已取消确认';
    if (error === 'APPROVAL_TIMEOUT') return '确认超时，已取消';
    return `未完成${error ? ` · ${error}` : ''}`;
  }

  switch (name) {
    case 'get_item_detail': {
      const itemId = safeToken(result.itemId);
      const unlocked = result.answerUnlocked === true;
      return `已读取题目${itemId ? ` ${itemId}` : ''}详情（答案${unlocked ? '已解锁' : '未解锁'}）`;
    }
    case 'get_learning_summary': {
      const checked = safeCount(result.totalChecked);
      const correct = safeCount(result.totalCorrect);
      return checked !== null && correct !== null
        ? `已读取作答统计 · 核对 ${checked} 题 / 正确 ${correct} 题`
        : '已读取作答统计';
    }
    case 'get_vocab_summary': {
      const entries = Array.isArray(result.entries) ? result.entries.length : null;
      return `已读取生词本摘要${entries !== null ? ` · ${entries} 条` : ''}`;
    }
    case 'search_items': {
      const results = Array.isArray(result.results) ? result.results.length : 0;
      const mode = result.mode === 'lexical_fallback' ? ' · 词法回退' : '';
      return `命中 ${results} 条${mode}`;
    }
    case 'get_current_learning_state': {
      const focus = Array.isArray(result.recentFocus) ? result.recentFocus.length : 0;
      const paused = result.recordingPaused === true ? ' · 学习记录已暂停' : '';
      return `已读取最近学习焦点 · ${focus} 条${paused}`;
    }
    case 'present_teaching_scene': {
      const sceneId = safeToken(result.sceneId);
      if (result.mode === 'stored') return '已保存可重放讲解场景';
      return `页面已应用讲解标注${sceneId ? ` · ${sceneId}` : ''}`;
    }
    case 'clear_teaching_scene':
      return '页面已清除 AI 标注';
    case 'memory_save_fact':
      return `已保存长期记忆${result.deduplicated === true ? '（已存在）' : ''}`;
    case 'guidance_save_personal_override': {
      const guidanceId = safeToken(result.guidanceId);
      return `已保存个人讲解版本${guidanceId ? ` · ${guidanceId}` : ''}`;
    }
    case 'audio_play_cue_loop': {
      const cueId = safeToken(result.cueId) || safeToken(args.cueId);
      const rate = safeRate(result.rate) || safeRate(args.rate);
      return `已定位并循环原音句${cueId ? ` · ${cueId}` : ''}${rate ? ` · ${rate}x` : ''}`;
    }
    case 'audio_set_rate': {
      const rate = safeRate(result.rate) || safeRate(args.rate);
      return `原音倍速已更新${rate ? ` · ${rate}x` : ''}`;
    }
    case 'present_ai_card': {
      const card = asRecord(result.card);
      const cardType = safeEnum(card.type, CARD_TYPES);
      return `已展示学习卡片${cardType ? ` · ${cardType}` : ''}`;
    }
    case 'drill_create_temp_practice': {
      const card = result.card;
      if (card === null || card === undefined) return '暂无可用于复习的材料';
      return '已生成临时微训练卡片';
    }
    case 'study_plan_create': {
      const plan = asRecord(result.plan);
      const minutes = safeCount(plan.budgetMinutes);
      return `已创建并开始学习计划${minutes !== null ? ` · ${minutes} 分钟` : ''}`;
    }
    case 'workspace_compose':
    case 'workspace_patch': {
      const workspace = asRecord(result.workspace);
      const workspaceId = safeToken(result.workspaceId ?? workspace.workspaceId);
      const docVersion = safeCount(result.docVersion);
      const verb = name === 'workspace_compose' ? '已生成' : '已更新';
      return `${verb}学习工作区${workspaceId ? ` · ${workspaceId}` : ''}${docVersion !== null ? ` · v${docVersion}` : ''}`;
    }
    case 'propose_teaching_preference':
      return '个人教学偏好已保存';
    default:
      return '已完成';
  }
}

function normalizeStatus(raw: string): ToolStepStatus {
  return (TOOL_STEP_STATUSES as readonly string[]).includes(raw)
    ? (raw as ToolStepStatus)
    : 'failed';
}

export function buildToolStepFromRow(row: ToolCallRecord): ToolStepView {
  const toolName = safeToolName(row.tool_name);
  const status = normalizeStatus(row.status);
  const args = parseJsonish(row.args_jsonb);
  const result = parseJsonish(row.result_jsonb);
  const resultPresent = result !== undefined && result !== null;
  const ok = status === 'succeeded' && isToolResultSuccess(result);
  const terminal = status === 'succeeded' || status === 'failed' || status === 'rejected';
  const error = resultPresent ? extractToolErrorCode(result) : null;
  const ack = resultPresent ? extractToolStepAck(toolName, result) : null;
  const startedAt = toIsoTimestamp(row.created_at);
  const finishedAt = toIsoTimestamp(row.finished_at);
  let durationMs: number | null = null;
  if (startedAt && finishedAt) {
    const diff = Date.parse(finishedAt) - Date.parse(startedAt);
    if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
  }
  return {
    callId: String(row.call_id ?? ''),
    toolCallId: null,
    toolName,
    side: toolSideOf(toolName),
    risk: TOOL_META[toolName]?.risk ?? null,
    status,
    ok,
    error: ok ? null : error,
    argsSummary: describeToolArgs(toolName, args),
    resultSummary: terminal ? describeToolResult(toolName, result, args) : null,
    ack,
    durationMs,
    startedAt,
    finishedAt,
  };
}
