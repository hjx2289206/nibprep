import type { DbClient } from '../../db/database.js';
import { sceneTargetItemIds, parseStoredScene } from './teachingScene.js';
import { resolveItemAccess } from './itemAccess.js';
import { decodeReasoningRecord } from './thinkingPolicy.js';
import {
  buildToolStepFromRow,
  isHistoryLockExemptTool,
  type ToolCallRecord,
  type ToolStepView,
} from './toolSteps.js';

export interface MessageRow {
  message_id: string;
  session_id: string;
  user_id: string;
  run_id: string | null;
  role: 'user' | 'assistant' | 'system_notice';
  content_md: string;
  reasoning_summary: string | null;
  attachments_json: unknown;
  scene_json: unknown;
  cards_json: unknown;
  referenced_items_json: unknown;
  used_memory_ids: string[] | null;
  provenance_kind: string;
  ai_status: string;
  model_alias: string | null;
  token_in: number;
  token_out: number;
  workspace_id?: string | null;
  created_at: Date | string;
}

export interface MessageView {
  messageId: string;
  sessionId: string;
  runId: string | null;
  role: 'user' | 'assistant' | 'system_notice';
  contentMd: string;
  reasoningSummary: string | null;
  reasoningContent: string | null;
  attachments: unknown[];
  scene: unknown;
  cards: unknown[];
  referencedItems: string[];
  usedMemoryIds: string[];
  provenanceKind: string;
  aiStatus: string;
  modelAlias: string | null;
  tokenIn: number;
  tokenOut: number;
  workspaceId: string | null;
  toolSteps: ToolStepView[];
  createdAt: string | null;
  redacted?: boolean;
}

function parseArrayValue(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseSceneValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  return parseStoredScene(value) ?? (typeof value === 'object' ? value : null);
}

function toIso(value: Date | string): string | null {
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function messageView(row: MessageRow): MessageView {
  const refs = parseArrayValue(row.referenced_items_json)
    .map((item) => (typeof item === 'string' ? item : ''))
    .filter(Boolean);
  const decodedReasoning = decodeReasoningRecord(row.reasoning_summary);
  return {
    messageId: row.message_id,
    sessionId: row.session_id,
    runId: row.run_id,
    role: row.role,
    contentMd: String(row.content_md ?? ''),
    reasoningSummary: decodedReasoning.summary,
    reasoningContent: decodedReasoning.content,
    attachments: parseArrayValue(row.attachments_json),
    scene: parseSceneValue(row.scene_json),
    cards: parseArrayValue(row.cards_json),
    referencedItems: refs,
    usedMemoryIds: Array.isArray(row.used_memory_ids) ? row.used_memory_ids : [],
    provenanceKind: row.provenance_kind,
    aiStatus: row.ai_status,
    modelAlias: row.model_alias,
    tokenIn: Number(row.token_in ?? 0),
    tokenOut: Number(row.token_out ?? 0),
    workspaceId: row.workspace_id ?? null,
    toolSteps: [],
    createdAt: toIso(row.created_at),
  };
}

export const REDACTED_LOCKED_NOTICE = '[含本题已揭晓记录，当前练习未核对已折叠，核对后可见]';
export const REDACTED_SESSION_TITLE = '含未核对内容，已折叠';

/**
 * Only items actually locked by the current active practice (or unverifiable ids)
 * are hidden. Items outside the active attempt / never practiced are not folded,
 * so authorized practice hints and unrelated history stay visible.
 */
function isAccessBlocked(access: { unlocked: boolean; reason: string }): boolean {
  return !access.unlocked && access.reason !== 'not_yet_unlocked';
}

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

function collectItemIdsFromValue(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const entry of value) collectItemIdsFromValue(entry, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of ['itemId', 'pinItemId']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate && !candidate.startsWith('FIXTURE-')) out.add(candidate);
  }
  const itemIds = record.itemIds;
  if (Array.isArray(itemIds)) {
    for (const candidate of itemIds) {
      if (typeof candidate === 'string' && candidate && !candidate.startsWith('FIXTURE-')) out.add(candidate);
    }
  }
  for (const [key, inner] of Object.entries(record)) {
    if (key === 'itemId' || key === 'pinItemId' || key === 'itemIds') continue;
    collectItemIdsFromValue(inner, out, depth + 1);
  }
}

function collectMessageItemIds(
  referenced: unknown,
  scene: unknown,
  cards: unknown,
  out: Set<string>,
): void {
  const refs = parseJsonish(referenced);
  if (Array.isArray(refs)) {
    for (const ref of refs) {
      if (typeof ref === 'string' && ref && !ref.startsWith('FIXTURE-')) out.add(ref);
    }
  }
  const storedScene = parseStoredScene(parseJsonish(scene));
  if (storedScene) {
    for (const itemId of sceneTargetItemIds(storedScene)) {
      if (!itemId.startsWith('FIXTURE-')) out.add(itemId);
    }
  }
  collectItemIdsFromValue(parseJsonish(cards), out);
}

interface ActivePracticeAttempt {
  attemptId: string;
  startedAtMs: number;
}

async function activePracticeAttempt(db: DbClient, userId: string): Promise<ActivePracticeAttempt | null> {
  const active = await db.queryOne<{
    attempt_id: string;
    started_at_ms: number | string | null;
    created_at: Date | string | null;
  }>(
    `SELECT attempt_id, started_at_ms, created_at FROM attempts
      WHERE user_id = $1 AND status = 'in_progress' AND mode = 'practice'
      ORDER BY started_at_ms DESC, created_at DESC, attempt_id DESC LIMIT 1`,
    [userId],
  );
  if (!active) return null;
  const fromStarted = Number(active.started_at_ms);
  const fromCreated = active.created_at ? Date.parse(String(active.created_at)) : NaN;
  const startedAtMs = Number.isFinite(fromStarted) && fromStarted > 0
    ? fromStarted
    : Number.isFinite(fromCreated)
      ? fromCreated
      : 0;
  return { attemptId: active.attempt_id, startedAtMs };
}

async function activePracticeAttemptId(db: DbClient, userId: string): Promise<string | null> {
  return (await activePracticeAttempt(db, userId))?.attemptId ?? null;
}

export async function redactMessagesForAttempt(
  db: DbClient,
  userId: string,
  messages: MessageView[],
  _attemptId?: string,
): Promise<MessageView[]> {
  // Redact against any active practice attempt regardless of whether the caller
  // supplied a valid attemptId: opening /ai directly or passing a stale id must
  // never bypass the unlocked-answer firewall.
  const activeAttemptId = await activePracticeAttemptId(db, userId);
  if (!activeAttemptId) return messages;

  const runIds = [
    ...new Set(
      messages
        .filter((message) => message.role === 'assistant' && typeof message.runId === 'string' && message.runId)
        .map((message) => message.runId as string),
    ),
  ];
  const toolItemIdsByRun = new Map<string, Set<string>>();
  if (runIds.length > 0) {
    const toolRows = await db.query<{
      run_id: string;
      tool_name: string;
      args_jsonb: unknown;
      result_jsonb: unknown;
    }>(
      `SELECT run_id, tool_name, args_jsonb, result_jsonb
         FROM ai_tool_calls
        WHERE user_id = $1 AND run_id = ANY($2::text[])`,
      [userId, runIds],
    );
    for (const row of toolRows) {
      // get_current_learning_state returns only controlled recent-focus metadata;
      // item ids there are not an unlocked-answer source. All other tools remain
      // reviewed as potential locked-content references.
      if (isHistoryLockExemptTool(row.tool_name)) continue;
      const ids = toolItemIdsByRun.get(row.run_id) ?? new Set<string>();
      collectItemIdsFromValue(parseJsonish(row.args_jsonb), ids);
      collectItemIdsFromValue(parseJsonish(row.result_jsonb), ids);
      toolItemIdsByRun.set(row.run_id, ids);
    }
  }

  const accessCache = new Map<string, boolean>();
  const isUnlocked = async (itemId: string): Promise<boolean> => {
    if (itemId.startsWith('FIXTURE-')) return true;
    const cached = accessCache.get(itemId);
    if (cached !== undefined) return cached;
    const access = await resolveItemAccess(db, userId, itemId);
    const allowed = !isAccessBlocked(access);
    accessCache.set(itemId, allowed);
    return allowed;
  };

  const output: MessageView[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') {
      output.push(message);
      continue;
    }
    const itemIds = new Set<string>();
    collectMessageItemIds(message.referencedItems, message.scene, message.cards, itemIds);
    if (message.runId) {
      for (const itemId of toolItemIdsByRun.get(message.runId) ?? []) itemIds.add(itemId);
    }
    if (itemIds.size === 0) {
      output.push(message);
      continue;
    }
    let locked = false;
    for (const itemId of itemIds) {
      if (!(await isUnlocked(itemId))) {
        locked = true;
        break;
      }
    }
    if (!locked) {
      output.push(message);
      continue;
    }
    output.push({
      ...message,
      contentMd: REDACTED_LOCKED_NOTICE,
      reasoningSummary: null,
      reasoningContent: null,
      attachments: [],
      scene: null,
      cards: [],
      toolSteps: [],
      redacted: true,
    });
  }
  return output;
}

/**
 * Returns session ids that currently contain folded assistant content for the
 * user's active practice attempt, so session titles are masked consistently.
 */
export async function listLockedSessionIds(db: DbClient, userId: string): Promise<Set<string>> {
  const locked = new Set<string>();
  if (!(await activePracticeAttemptId(db, userId))) return locked;
  const rows = await db.query<{
    session_id: string;
    referenced_items_json: unknown;
    scene_json: unknown;
    cards_json: unknown;
  }>(
    `SELECT session_id, referenced_items_json, scene_json, cards_json
       FROM ai_messages
      WHERE user_id = $1 AND role = 'assistant'
      ORDER BY created_at DESC, message_id DESC
      LIMIT 500`,
    [userId],
  );
  const cache = new Map<string, boolean>();
  const isBlocked = async (itemId: string): Promise<boolean> => {
    if (itemId.startsWith('FIXTURE-')) return false;
    const cached = cache.get(itemId);
    if (cached !== undefined) return cached;
    const access = await resolveItemAccess(db, userId, itemId);
    const blocked = isAccessBlocked(access);
    cache.set(itemId, blocked);
    return blocked;
  };
  for (const row of rows) {
    if (locked.has(row.session_id)) continue;
    const ids = new Set<string>();
    collectMessageItemIds(row.referenced_items_json, row.scene_json, row.cards_json, ids);
    for (const itemId of ids) {
      if (await isBlocked(itemId)) {
        locked.add(row.session_id);
        break;
      }
    }
  }
  const toolRows = await db.query<{
    session_id: string;
    tool_name: string;
    args_jsonb: unknown;
    result_jsonb: unknown;
  }>(
    `SELECT m.session_id, tc.tool_name, tc.args_jsonb, tc.result_jsonb
       FROM ai_messages m
       JOIN ai_tool_calls tc ON tc.run_id = m.run_id AND tc.user_id = m.user_id
      WHERE m.user_id = $1 AND m.role = 'assistant' AND m.run_id IS NOT NULL
      ORDER BY m.created_at DESC, m.message_id DESC, tc.created_at ASC
      LIMIT 2000`,
    [userId],
  );
  for (const row of toolRows) {
    if (locked.has(row.session_id)) continue;
    if (isHistoryLockExemptTool(row.tool_name)) continue;
    const ids = new Set<string>();
    collectItemIdsFromValue(parseJsonish(row.args_jsonb), ids);
    collectItemIdsFromValue(parseJsonish(row.result_jsonb), ids);
    for (const itemId of ids) {
      if (await isBlocked(itemId)) {
        locked.add(row.session_id);
        break;
      }
    }
  }
  return locked;
}

function collectRunItemIds(run: { client_context_json?: unknown }): Set<string> {
  const ids = new Set<string>();
  const context = parseJsonish(run.client_context_json);
  if (context && typeof context === 'object' && !Array.isArray(context)) {
    // visibleAnchors are client-supplied page visibility hints, not proof the run
    // used a locked item; explicit itemId/selection/lasso and server tool/scene
    // references below remain authoritative lock triggers.
    const { visibleAnchors: _visibleAnchors, ...scoped } = context as Record<string, unknown>;
    collectItemIdsFromValue(scoped, ids);
  } else {
    collectItemIdsFromValue(context, ids);
  }
  return ids;
}

/**
 * True when an old run (message/tool result/scene/event) references an item
 * locked by the user's active practice attempt. Used to reject SSE replay and
 * hide pending confirmations/scenes without breaking authorized practice replay.
 */
export async function runHasLockedContent(
  db: DbClient,
  userId: string,
  run: {
    run_id: string;
    client_context_json?: unknown;
    status?: string;
    created_at?: Date | string | null;
  },
): Promise<boolean> {
  const activeAttempt = await activePracticeAttempt(db, userId);
  if (!activeAttempt) return false;
  const activeRunStatuses = ['queued', 'streaming', 'waiting_approval', 'waiting_client_action'];
  const isActiveRun = typeof run.status === 'string' && activeRunStatuses.includes(run.status);
  if (isActiveRun) {
    // A run started during this practice only contains Socratic/safe hints; an
    // older still-running run from before the practice must still be guarded.
    const runCreatedMs = run.created_at ? Date.parse(String(run.created_at)) : NaN;
    if (
      Number.isFinite(runCreatedMs) &&
      activeAttempt.startedAtMs > 0 &&
      runCreatedMs >= activeAttempt.startedAtMs
    ) {
      return false;
    }
  }
  const ids = collectRunItemIds(run);
  const messageRows = await db.query<{
    referenced_items_json: unknown;
    scene_json: unknown;
    cards_json: unknown;
  }>(
    `SELECT referenced_items_json, scene_json, cards_json
       FROM ai_messages
      WHERE run_id = $1 AND user_id = $2`,
    [run.run_id, userId],
  );
  for (const row of messageRows) {
    collectMessageItemIds(row.referenced_items_json, row.scene_json, row.cards_json, ids);
  }
  const toolRows = await db.query<{
    tool_name: string;
    args_jsonb: unknown;
    result_jsonb: unknown;
  }>(
    `SELECT tool_name, args_jsonb, result_jsonb
       FROM ai_tool_calls
      WHERE run_id = $1 AND user_id = $2`,
    [run.run_id, userId],
  );
  for (const row of toolRows) {
    if (isHistoryLockExemptTool(row.tool_name)) continue;
    collectItemIdsFromValue(parseJsonish(row.args_jsonb), ids);
    collectItemIdsFromValue(parseJsonish(row.result_jsonb), ids);
  }
  const eventRows = await db.query<{ payload_jsonb: unknown }>(
    `SELECT payload_jsonb FROM ai_run_events WHERE run_id = $1 ORDER BY seq ASC LIMIT 500`,
    [run.run_id],
  );
  for (const row of eventRows) {
    const payload = parseJsonish(row.payload_jsonb);
    if (
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      isHistoryLockExemptTool((payload as Record<string, unknown>).toolName)
    ) {
      continue;
    }
    collectItemIdsFromValue(payload, ids);
  }
  const cache = new Map<string, boolean>();
  for (const itemId of ids) {
    if (itemId.startsWith('FIXTURE-')) continue;
    const cached = cache.get(itemId);
    const blocked =
      cached ??
      isAccessBlocked(await resolveItemAccess(db, userId, itemId));
    cache.set(itemId, blocked);
    if (blocked) return true;
  }
  return false;
}

export async function listSessionMessages(
  db: DbClient,
  userId: string,
  sessionId: string,
  options: { attemptId?: string } = {},
): Promise<MessageView[]> {
  const rows = await db.query<MessageRow>(
    `SELECT message_id, session_id, user_id, run_id, role, content_md, reasoning_summary,
            attachments_json, scene_json, cards_json, referenced_items_json, used_memory_ids,
            provenance_kind, ai_status, model_alias, token_in, token_out, workspace_id, created_at
       FROM ai_messages
      WHERE session_id = $1 AND user_id = $2
      ORDER BY created_at ASC, message_id ASC
      LIMIT 300`,
    [sessionId, userId],
  );
  const views = rows.map(messageView);
  const runIds = [
    ...new Set(
      views
        .filter((view) => view.role === 'assistant' && typeof view.runId === 'string' && view.runId)
        .map((view) => view.runId as string),
    ),
  ];
  const toolStepsByRun = new Map<string, ToolStepView[]>();
  if (runIds.length > 0) {
    const toolRows = await db.query<ToolCallRecord & { run_id: string }>(
      `SELECT call_id, run_id, tool_name, status, args_jsonb, result_jsonb, created_at, finished_at
         FROM ai_tool_calls
        WHERE user_id = $1 AND run_id = ANY($2::text[])
        ORDER BY created_at ASC, call_id ASC`,
      [userId, runIds],
    );
    for (const row of toolRows) {
      const steps = toolStepsByRun.get(row.run_id) ?? [];
      steps.push(buildToolStepFromRow(row));
      toolStepsByRun.set(row.run_id, steps);
    }
  }
  const withSteps = views.map((view) => {
    if (view.role !== 'assistant' || !view.runId) return view;
    const toolSteps = toolStepsByRun.get(view.runId);
    return toolSteps ? { ...view, toolSteps } : view;
  });
  return redactMessagesForAttempt(db, userId, withSteps, options.attemptId);
}
