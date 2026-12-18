import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../../db/database.js';
import { getRequestAuth } from '../../auth/index.js';
import { currentUserId } from '../../auth/identity.js';
import {
  UI_ACTION_ENDPOINTS,
  collectUiNodes,
  collectUiNodeIds,
  findUiNode,
  inspectUiDocument,
  sanitizeUiDocument,
  type InkUiDocument,
  type UiActionEndpoint,
  type UiNode,
  type UiPatchEvent,
} from '../../../shared/ai/uiDocument.js';
import { LEARNING_EVENT_TYPE, isLearningDomain, type LearningDomain } from '../../../shared/learning/events.js';
import { recordLearningEvent } from '../learning/state.js';
import { saveWordWithContext } from '../vocabService.js';
import { gradeChoice, gradeCloze, gradeReorder } from '../sharedGrader.js';
import { hasInProgressExam } from './examLock.js';
import { resolveItemAccess } from './itemAccess.js';
import {
  compileWorkspaceDoc,
  deriveWorkspaceKind,
  WORKSPACE_KINDS,
  WORKSPACE_PROVENANCE_KINDS,
  type WorkspaceKind,
} from './uiCompiler.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const ProgressPatchEntrySchema = z.object({
  value: z.unknown(),
  updatedAtMs: z.number().finite().nonnegative(),
});

const ProgressPatchSchema = z.record(z.string().min(1).max(80), ProgressPatchEntrySchema);

export const ComposeWorkspaceSchema = z
  .object({
    workspaceId: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .describe('仅更新已存在的工作区时传入服务端返回过的 workspaceId（如 ws_...）；新建工作区时必须省略，切勿自行编造 ID。')
      .optional(),
    kind: z
      .enum(WORKSPACE_KINDS)
      .describe('工作区类型：drill_session | sentence_anatomy | listening_dictation | vocab_studio | writing_workshop | analytics_report | interactive_tool')
      .optional(),
    title: z.string().trim().min(1).max(120).describe('工作区标题').optional(),
    intent: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .describe(
        '结构化意图标识（非自由文案）：drill | drill_session | sentence_anatomy | listening_dictation | vocab_studio | writing_diff | study_plan | analytics_report | evidence_contrast | drag_reorder | pair_match | cloze_input',
      )
      .optional(),
    params: z
      .record(z.string(), z.unknown())
      .describe('与 intent 对应的结构化参数，如 drill 使用 { items: [{ id, title, prompt, options: [{ key: "A", text }], answerKey, explanationZh, tip }] }')
      .optional(),
    mode: z.enum(['intent', 'blocks']).describe('编译模式：intent（推荐）或 blocks').optional(),
    blocks: z
      .array(z.unknown())
      .max(30)
      .describe(
        '白名单 UI 块数组，每项必须为 { id, component, props }；component 仅限 MarkdownBlock | ChoiceDrillBlock | PassageQuoteBlock | SyntaxTreeBlock | ParaphraseTableBlock | VocabStudioBlock | CueAudioBlock | WritingDiffBlock | StudyPlanBlock | DragReorderBlock | PairMatchBlock | ClozeInputBlock | MetricBar | DataTable | ActionBar',
      )
      .optional(),
    doc: z.unknown().optional(),
    sourceSessionId: z.string().trim().min(1).max(120).optional(),
    sourceMessageId: z.string().trim().min(1).max(160).optional(),
    referencedItemIds: z.array(z.string().trim().min(1).max(160)).max(40).optional(),
    provenanceKind: z.enum(['official_verbatim', 'human_reviewed_guidance', 'system_draft_guidance', 'ai_generated']).optional(),
  })
  .strict();

export type ComposeWorkspaceInput = z.infer<typeof ComposeWorkspaceSchema>;

export const PatchWorkspaceSchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(120).optional(),
    baseDocVersion: z.number().int().min(1).optional(),
    baseProgressVersion: z.number().int().min(1).optional(),
    progressPatch: ProgressPatchSchema.optional(),
    title: z.string().trim().min(1).max(120).optional(),
    status: z.enum(['active', 'pinned', 'archived', 'deleted']).optional(),
    pinned: z.boolean().optional(),
    mode: z.enum(['intent', 'blocks']).optional(),
    intent: z.string().trim().min(1).max(80).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    blocks: z.array(z.unknown()).max(30).optional(),
    doc: z.unknown().optional(),
    nodeId: z.string().trim().min(1).max(80).optional(),
    patch: z
      .object({
        props: z.record(z.string(), z.unknown()).optional(),
        state: z.record(z.string(), z.unknown()).optional(),
        replace: z.unknown().optional(),
      })
      .strict()
      .optional(),
    appendBlocks: z.array(z.unknown()).max(20).optional(),
    summary: z.string().trim().max(200).optional(),
    referencedItemIds: z.array(z.string().trim().min(1).max(160)).max(40).optional(),
  })
  .strict();

export type PatchWorkspaceInput = z.infer<typeof PatchWorkspaceSchema>;

const WorkspaceActionRequestSchema = z
  .object({
    endpoint: z.enum(UI_ACTION_ENDPOINTS),
    nodeId: z.string().trim().min(1).max(80).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    clientRequestId: z.string().trim().min(1).max(128).optional(),
    updatedAtMs: z.number().finite().nonnegative().optional(),
  })
  .strict();

const RestoreBodySchema = z.object({ revisionId: z.union([z.string(), z.number()]) }).strict();

// ---------------------------------------------------------------------------
// Errors & row types
// ---------------------------------------------------------------------------

function workspaceError(
  code: string,
  message: string,
  statusCode: number,
  extra: Record<string, unknown> = {},
): Error {
  return Object.assign(new Error(message), { code, statusCode, ...extra });
}

function examLockedError(): Error {
  return workspaceError('EXAM_IN_PROGRESS_LOCKED', '模考进行中，学习工作区已锁定。', 423);
}

async function assertWorkspaceUnlocked(db: DbClient, userId: string): Promise<void> {
  if (await hasInProgressExam(db, userId)) throw examLockedError();
}

interface WorkspaceRow {
  workspace_id: string;
  user_id: string;
  source_session_id: string | null;
  source_message_id: string | null;
  kind: WorkspaceKind;
  title: string;
  schema_version: string;
  provenance_kind: string;
  referenced_items_json: unknown;
  doc_jsonb: unknown;
  doc_version: number;
  progress_jsonb: unknown;
  progress_version: number;
  run_round: number;
  status: string;
  last_opened_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RevisionRow {
  revision_id: number | string;
  workspace_id: string;
  doc_version: number;
  actor: string;
  summary: string;
  doc_jsonb: unknown;
  created_at: Date | string;
}

export interface WorkspaceProgressEntry {
  value: unknown;
  updatedAtMs: number;
}

export type WorkspaceProgressMap = Record<string, WorkspaceProgressEntry>;

interface StoredIdempotentResult {
  result: WorkspaceActionResult;
  atMs: number;
}

interface ParsedProgress {
  nodes: WorkspaceProgressMap;
  archived: WorkspaceProgressMap;
  idempotency: Record<string, StoredIdempotentResult>;
}

export interface WorkspaceRedactedItem {
  itemId: string;
  reason: string;
}

export interface WorkspaceView {
  workspaceId: string;
  title: string;
  kind: WorkspaceKind;
  status: string;
  pinned: boolean;
  schemaVersion: string;
  provenanceKind: string;
  doc: InkUiDocument;
  progress: WorkspaceProgressMap;
  archivedProgress: WorkspaceProgressMap;
  docVersion: number;
  progressVersion: number;
  runRound: number;
  referencedItems: string[];
  redactedItems: WorkspaceRedactedItem[];
  sanitized: boolean;
  sourceSessionId: string | null;
  sourceMessageId: string | null;
  lastOpenedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ComposeWorkspaceResult {
  workspace: WorkspaceView;
  workspaceId: string;
  doc: InkUiDocument;
  progress: WorkspaceProgressMap;
  docVersion: number;
  progressVersion: number;
  actions: UiPatchEvent[];
  warnings: string[];
}

export interface PatchWorkspaceResult extends ComposeWorkspaceResult {
  acceptedProgress?: WorkspaceProgressMap;
}

export interface WorkspaceRevisionView {
  revisionId: string;
  docVersion: number;
  actor: string;
  summary: string;
  createdAt: string | null;
}

export interface WorkspaceActionResult {
  progressPatch: WorkspaceProgressMap;
  gradedResult: Record<string, unknown>;
  unlockNodeIds: string[];
  progressVersion: number;
  workspaceId: string;
}

// ---------------------------------------------------------------------------
// JSON / DB helpers
// ---------------------------------------------------------------------------

function parseJsonValue(value: unknown): unknown {
  if (typeof value === 'string' && value.trim()) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  const parsed = parseJsonValue(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function parseJsonArray(value: unknown): unknown[] {
  const parsed = parseJsonValue(value);
  return Array.isArray(parsed) ? parsed : [];
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function normalizeProgressEntry(value: unknown, fallbackUpdatedAtMs = 0): WorkspaceProgressEntry {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if ('value' in obj && typeof obj.updatedAtMs === 'number' && Number.isFinite(obj.updatedAtMs)) {
      return { value: obj.value, updatedAtMs: obj.updatedAtMs };
    }
  }
  return { value, updatedAtMs: fallbackUpdatedAtMs };
}

function parseProgress(raw: unknown): ParsedProgress {
  const obj = parseJsonObject(raw);
  const nodes: WorkspaceProgressMap = {};
  const archived: WorkspaceProgressMap = {};
  const idempotency: Record<string, StoredIdempotentResult> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === '_archivedItems') {
      const rawArchived = parseJsonObject(value);
      for (const [archivedKey, archivedValue] of Object.entries(rawArchived)) {
        archived[archivedKey] = normalizeProgressEntry(archivedValue);
      }
      continue;
    }
    if (key === '_idempotency') {
      const rawResults = parseJsonObject(value);
      for (const [requestId, rawStored] of Object.entries(rawResults)) {
        const stored = asRecord(rawStored);
        const result = asRecord(stored.result);
        if (typeof stored.atMs === 'number' && Number.isFinite(stored.atMs) && typeof result.workspaceId === 'string') {
          idempotency[requestId] = { result: result as unknown as WorkspaceActionResult, atMs: stored.atMs };
        }
      }
      continue;
    }
    if (key.startsWith('_')) continue;
    nodes[key] = normalizeProgressEntry(value);
  }
  return { nodes, archived, idempotency };
}

function serializeProgress(progress: ParsedProgress): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(progress.nodes)) out[key] = entry;
  if (Object.keys(progress.archived).length > 0) out._archivedItems = progress.archived;
  if (Object.keys(progress.idempotency).length > 0) out._idempotency = progress.idempotency;
  return out;
}

function rememberIdempotentResult(
  progress: ParsedProgress,
  clientRequestId: string,
  result: WorkspaceActionResult,
  atMs: number,
): void {
  progress.idempotency[clientRequestId] = { result, atMs };
  const entries = Object.entries(progress.idempotency);
  if (entries.length > 50) {
    entries.sort((a, b) => a[1].atMs - b[1].atMs);
    for (const [key] of entries.slice(0, entries.length - 50)) delete progress.idempotency[key];
  }
}

function mergeProgressPatches(
  progress: ParsedProgress,
  patches: Record<string, WorkspaceProgressEntry>,
): { accepted: WorkspaceProgressMap; changed: boolean } {
  const accepted: WorkspaceProgressMap = {};
  let changed = false;
  for (const [nodeId, patch] of Object.entries(patches)) {
    if (!nodeId || nodeId.startsWith('_')) continue;
    const existing = progress.nodes[nodeId];
    if (existing && existing.updatedAtMs >= patch.updatedAtMs) continue;
    progress.nodes[nodeId] = { value: patch.value, updatedAtMs: patch.updatedAtMs };
    accepted[nodeId] = progress.nodes[nodeId];
    changed = true;
  }
  return { accepted, changed };
}

function reconcileProgressWithDoc(progress: ParsedProgress, doc: InkUiDocument): boolean {
  const activeIds = new Set(collectUiNodeIds(doc));
  let changed = false;
  for (const [nodeId, entry] of Object.entries(progress.nodes)) {
    if (activeIds.has(nodeId)) continue;
    delete progress.nodes[nodeId];
    const archived = progress.archived[nodeId];
    if (!archived || entry.updatedAtMs > archived.updatedAtMs) progress.archived[nodeId] = entry;
    changed = true;
  }
  for (const [nodeId, entry] of Object.entries(progress.archived)) {
    if (!activeIds.has(nodeId)) continue;
    delete progress.archived[nodeId];
    const current = progress.nodes[nodeId];
    if (!current || entry.updatedAtMs > current.updatedAtMs) progress.nodes[nodeId] = entry;
    changed = true;
  }
  return changed;
}

function extractRefEntries(raw: unknown): Array<{ itemId: string; paperVersion?: string }> {
  const out: Array<{ itemId: string; paperVersion?: string }> = [];
  const seen = new Set<string>();
  for (const entry of parseJsonArray(raw)) {
    if (typeof entry === 'string' && entry.trim()) {
      if (seen.has(entry.trim())) continue;
      seen.add(entry.trim());
      out.push({ itemId: entry.trim() });
      continue;
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      const itemId = typeof obj.itemId === 'string' ? obj.itemId.trim() : '';
      if (!itemId || seen.has(itemId)) continue;
      seen.add(itemId);
      out.push({
        itemId,
        ...(typeof obj.paperVersion === 'string' && obj.paperVersion ? { paperVersion: obj.paperVersion } : {}),
      });
    }
  }
  return out;
}

async function resolveReferencedItems(
  db: DbClient,
  itemIds: string[],
): Promise<Array<{ itemId: string; paperVersion: string | null; paperId: string | null }>> {
  const out: Array<{ itemId: string; paperVersion: string | null; paperId: string | null }> = [];
  const seen = new Set<string>();
  for (const itemId of itemIds) {
    if (!itemId || seen.has(itemId)) continue;
    seen.add(itemId);
    const row = await db.queryOne<{ item_id: string; paper_id: string; paper_version: string | null }>(
      `SELECT i.item_id, i.paper_id, p.current_paper_version AS paper_version
         FROM items i
         LEFT JOIN papers p ON p.paper_id = i.paper_id
        WHERE i.item_id = $1`,
      [itemId],
    );
    out.push({
      itemId,
      paperVersion: row?.paper_version ?? null,
      paperId: row?.paper_id ?? null,
    });
  }
  return out;
}

async function evaluateReferencedAccess(
  db: DbClient,
  userId: string,
  rawRefs: unknown,
): Promise<{ redactedItems: WorkspaceRedactedItem[]; redactedIds: Set<string> }> {
  const redactedItems: WorkspaceRedactedItem[] = [];
  const redactedIds = new Set<string>();
  for (const ref of extractRefEntries(rawRefs)) {
    const row = await db.queryOne<{
      item_id: string;
      paper_id: string;
      item_publishable: number | boolean | null;
      current_paper_version: string | null;
    }>(
      `SELECT i.item_id, i.paper_id, i.item_publishable, p.current_paper_version
         FROM items i
         LEFT JOIN papers p ON p.paper_id = i.paper_id
        WHERE i.item_id = $1`,
      [ref.itemId],
    );
    let reason: string | null = null;
    if (!row) reason = 'withdrawn';
    else if (!row.current_paper_version) reason = 'withdrawn';
    else if (ref.paperVersion && row.current_paper_version !== ref.paperVersion) reason = 'withdrawn';
    if (!reason) {
      const access = await resolveItemAccess(db, userId, ref.itemId);
      if (!access.unlocked) {
        reason = access.reason === 'item_not_found_or_fixture' || access.reason === 'exam_in_progress' ? 'withdrawn' : 'locked';
      }
    }
    if (reason) {
      redactedItems.push({ itemId: ref.itemId, reason });
      redactedIds.add(ref.itemId);
    }
  }
  return { redactedItems, redactedIds };
}

const SENSITIVE_PROP_KEYS = new Set(['answerKey', 'correctOrder', 'explanationZh', 'evidence', 'evidenceExcerpt']);

function stripSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stripSensitive(entry));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_PROP_KEYS.has(key)) continue;
      out[key] = stripSensitive(entry);
    }
    return out;
  }
  return value;
}

function redactDocumentForPermissions(
  doc: InkUiDocument,
  redactedIds: Set<string>,
): { doc: InkUiDocument; sanitized: boolean } {
  if (redactedIds.size === 0) {
    return { doc, sanitized: false };
  }
  let changed = false;
  const stripAll = doc.permissionScope.requiresUnlockedAnswers;
  const visit = (node: UiNode): UiNode => {
    const itemId = typeof node.props.itemId === 'string' ? node.props.itemId : '';
    if (itemId && redactedIds.has(itemId)) {
      changed = true;
      return {
        id: node.id,
        component: 'MarkdownBlock',
        provenance: node.provenance,
        props: { markdown: '该题尚未核对或已失效，内容已折叠，核对后可见。', tone: 'warning' },
      };
    }
    let nextProps = node.props;
    if (stripAll) {
      nextProps = stripSensitive(node.props) as Record<string, unknown>;
    }
    const children = node.children?.map((child) => visit(child));
    if (children && JSON.stringify(children) !== JSON.stringify(node.children)) changed = true;
    if (nextProps !== node.props) changed = true;
    return { ...node, props: nextProps, ...(children ? { children } : {}) };
  };
  const nextRoot = visit(doc.root);
  if (!changed) return { doc, sanitized: false };
  const copy: InkUiDocument = {
    ...doc,
    permissionScope: { ...doc.permissionScope, referencedItemIds: doc.permissionScope.referencedItemIds.filter((id) => !redactedIds.has(id)) },
    root: nextRoot,
  };
  return { doc: copy, sanitized: true };
}

function buildWorkspaceView(
  row: WorkspaceRow,
  doc: InkUiDocument,
  progress: ParsedProgress,
  redactedItems: WorkspaceRedactedItem[],
  sanitized: boolean,
): WorkspaceView {
  return {
    workspaceId: row.workspace_id,
    title: row.title,
    kind: row.kind,
    status: row.status,
    pinned: row.status === 'pinned',
    schemaVersion: row.schema_version,
    provenanceKind: row.provenance_kind,
    doc,
    progress: progress.nodes,
    archivedProgress: progress.archived,
    docVersion: Number(row.doc_version),
    progressVersion: Number(row.progress_version),
    runRound: Number(row.run_round),
    referencedItems: extractRefEntries(row.referenced_items_json).map((entry) => entry.itemId),
    redactedItems,
    sanitized,
    sourceSessionId: row.source_session_id,
    sourceMessageId: row.source_message_id,
    lastOpenedAt: toIso(row.last_opened_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function loadStoredDoc(row: WorkspaceRow): InkUiDocument {
  const raw = parseJsonValue(row.doc_jsonb);
  const inspected = inspectUiDocument(raw, { userId: row.user_id, docId: `wsdoc_${row.workspace_id}` });
  if (inspected.doc) return inspected.doc;
  return {
    schemaVersion: '1.0',
    docId: `wsdoc_${row.workspace_id}`,
    workspaceId: row.workspace_id,
    title: row.title,
    kind: 'workspace',
    permissionScope: { userId: row.user_id, referencedItemIds: [], requiresUnlockedAnswers: false },
    initialState: {},
    root: { id: 'root_stack', component: 'Stack', props: { gap: 'md', direction: 'column' }, children: [] },
  };
}

async function workspaceViewForRow(
  db: DbClient,
  userId: string,
  row: WorkspaceRow,
): Promise<WorkspaceView> {
  const doc = loadStoredDoc(row);
  const progress = parseProgress(row.progress_jsonb);
  const access = await evaluateReferencedAccess(db, userId, row.referenced_items_json);
  const redacted = redactDocumentForPermissions(doc, access.redactedIds);
  return buildWorkspaceView(row, redacted.doc, progress, access.redactedItems, redacted.sanitized);
}

async function loadWorkspaceRow(
  db: DbClient,
  userId: string,
  workspaceId: string,
  options: { includeDeleted?: boolean; forUpdate?: boolean } = {},
): Promise<WorkspaceRow> {
  const row = await db.queryOne<WorkspaceRow>(
    `SELECT workspace_id, user_id, source_session_id, source_message_id, kind, title,
            schema_version, provenance_kind, referenced_items_json, doc_jsonb, doc_version,
            progress_jsonb, progress_version, run_round, status, last_opened_at, created_at, updated_at
       FROM learning_workspaces
      WHERE workspace_id = $1 AND user_id = $2
      ${options.includeDeleted ? '' : "AND status <> 'deleted'"}
      ${options.forUpdate ? 'FOR UPDATE' : ''}`,
    [workspaceId, userId],
  );
  if (!row) throw workspaceError('WORKSPACE_NOT_FOUND', '工作区不存在或无权访问。', 404);
  return row;
}

async function insertRevision(
  tx: DbClient,
  workspaceId: string,
  docVersion: number,
  actor: 'ai' | 'user' | 'system_restore',
  summary: string,
  doc: InkUiDocument,
): Promise<void> {
  await tx.execute(
    `INSERT INTO workspace_revisions (workspace_id, doc_version, actor, summary, doc_jsonb)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (workspace_id, doc_version) DO UPDATE
       SET actor = EXCLUDED.actor, summary = EXCLUDED.summary, doc_jsonb = EXCLUDED.doc_jsonb`,
    [workspaceId, docVersion, actor, summary.slice(0, 200), JSON.stringify(doc)],
  );
  await tx.execute(
    `DELETE FROM workspace_revisions
      WHERE workspace_id = $1
        AND revision_id NOT IN (
          SELECT revision_id FROM workspace_revisions
           WHERE workspace_id = $1
           ORDER BY doc_version DESC
           LIMIT 20
        )`,
    [workspaceId],
  );
}

function buildReferencedPayload(
  items: Array<{ itemId: string; paperVersion: string | null }>,
): Array<{ itemId: string; paperVersion: string | null }> {
  return items.map((entry) => ({ itemId: entry.itemId, paperVersion: entry.paperVersion }));
}

async function recordWorkspaceEvent(
  tx: DbClient,
  userId: string,
  params: {
    baseEventType: string;
    domain: 'workspace' | 'vocab' | 'writing' | 'ai';
    workspaceId: string;
    itemId?: string;
    paperId?: string;
    payload?: Record<string, unknown>;
  },
): Promise<{ eventId: string; duplicated: boolean }> {
  return recordLearningEvent(tx, userId, {
    domain: params.domain,
    eventType: params.baseEventType,
    epistemicState: 'observed',
    refs: {
      workspaceId: params.workspaceId,
      materialFingerprint: `workspace:${params.workspaceId}`,
      ...(params.itemId ? { itemId: params.itemId } : {}),
      ...(params.paperId ? { paperId: params.paperId } : {}),
    },
    payload: params.payload ?? {},
  });
}

function buildUiEventsForCreate(doc: InkUiDocument, workspaceId: string, docVersion: number): UiPatchEvent[] {
  return [{ type: 'ui.create', docId: doc.docId, workspaceId, versionNo: docVersion, doc }];
}

function buildUiEventsForPatch(doc: InkUiDocument, workspaceId: string, docVersion: number, nodeId?: string): UiPatchEvent[] {
  if (nodeId) {
    const node = findUiNode(doc, nodeId);
    return [{ type: 'ui.patch_node', docId: doc.docId, workspaceId, versionNo: docVersion, nodeId, ...(node ? { node } : {}) }];
  }
  return [{ type: 'ui.replace_block', docId: doc.docId, workspaceId, versionNo: docVersion, node: doc.root }];
}

function collectUnlockNodeIds(doc: InkUiDocument, submittedNodeId: string): string[] {
  const needle = `/state/${submittedNodeId}`;
  const ids: string[] = [];
  for (const node of collectUiNodes(doc)) {
    if (!node.visibleWhen) continue;
    if (JSON.stringify(node.visibleWhen).includes(needle)) ids.push(node.id);
  }
  return ids;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function pickString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Workspace compose / patch (used by tools + HTTP)
// ---------------------------------------------------------------------------

export async function composeWorkspace(
  db: DbClient,
  userId: string,
  rawInput: unknown,
): Promise<ComposeWorkspaceResult> {
  if (!userId) throw workspaceError('AUTH_REQUIRED', '请先登录。', 401);
  const parsed = ComposeWorkspaceSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw workspaceError('INVALID_WORKSPACE_INPUT', '工作区参数不合法。', 400, { issues: parsed.error.issues });
  }
  const input = parsed.data;
  await assertWorkspaceUnlocked(db, userId);

  return db.withTransaction(async (tx) => {
    if (input.workspaceId) {
      const row = await loadWorkspaceRow(tx, userId, input.workspaceId, { forUpdate: true });
      const oldDoc = loadStoredDoc(row);
      const compiled = compileWorkspaceDoc({
        ...input,
        workspaceId: row.workspace_id,
        userId,
        docId: oldDoc.docId,
        referencedItemIds: input.referencedItemIds,
      });
      const doc: InkUiDocument = {
        ...compiled.doc,
        workspaceId: row.workspace_id,
        docId: oldDoc.docId,
        kind: 'workspace',
        title: input.title ?? compiled.doc.title,
        permissionScope: {
          userId,
          referencedItemIds: compiled.referencedItemIds,
          requiresUnlockedAnswers: compiled.referencedItemIds.length > 0,
        },
      };
      const progress = parseProgress(row.progress_jsonb);
      const allRefIds = [...new Set([...compiled.referencedItemIds, ...(input.referencedItemIds ?? [])])];
      const referenced = await resolveReferencedItems(tx, allRefIds);
      const docWithRefs: InkUiDocument = {
        ...doc,
        permissionScope: {
          userId,
          referencedItemIds: referenced.map((entry) => entry.itemId),
          requiresUnlockedAnswers: referenced.length > 0,
        },
      };
      const progressReconciled = reconcileProgressWithDoc(progress, docWithRefs);
      const nextDocVersion = Number(row.doc_version) + 1;
      const nextProgressVersion = Number(row.progress_version) + (progressReconciled ? 1 : 0);
      const title = input.title ?? row.title;
      await tx.execute(
        `UPDATE learning_workspaces
            SET doc_jsonb = $3::jsonb,
                doc_version = $4,
                title = $5,
                schema_version = $6,
                provenance_kind = $7,
                referenced_items_json = $8::jsonb,
                progress_jsonb = $9::jsonb,
                progress_version = $10,
                last_opened_at = NOW(),
                updated_at = NOW()
          WHERE workspace_id = $1 AND user_id = $2`,
        [
          row.workspace_id,
          userId,
          JSON.stringify(docWithRefs),
          nextDocVersion,
          title,
          docWithRefs.schemaVersion,
          compiled.provenanceKind,
          JSON.stringify(buildReferencedPayload(referenced)),
          JSON.stringify(serializeProgress(progress)),
          nextProgressVersion,
        ],
      );
      await insertRevision(tx, row.workspace_id, nextDocVersion, 'ai', input.title ? '更新工作区内容' : 'AI 更新工作区', docWithRefs);
      await recordWorkspaceEvent(tx, userId, {
        baseEventType: LEARNING_EVENT_TYPE.workspace.patched,
        domain: 'workspace',
        workspaceId: row.workspace_id,
        payload: { action: 'compose', docVersion: nextDocVersion },
      });
      const updated = await loadWorkspaceRow(tx, userId, row.workspace_id, { forUpdate: true });
      const view = await workspaceViewForRow(tx, userId, updated);
      return {
        workspace: view,
        workspaceId: view.workspaceId,
        doc: view.doc,
        progress: view.progress,
        docVersion: view.docVersion,
        progressVersion: view.progressVersion,
        actions: buildUiEventsForPatch(doc, view.workspaceId, view.docVersion),
        warnings: compiled.warnings,
      };
    }

    const kind = deriveWorkspaceKind({
      kind: input.kind,
      intent: input.intent,
      mode: input.mode,
      doc: input.doc,
    });
    const workspaceId = `ws_${crypto.randomUUID()}`;
    const docId = `wsdoc_${workspaceId}`;
    const compiled = compileWorkspaceDoc({
      ...input,
      kind,
      workspaceId,
      userId,
      docId,
      referencedItemIds: input.referencedItemIds,
    });
    const referenced = await resolveReferencedItems(tx, [
      ...new Set([...compiled.referencedItemIds, ...(input.referencedItemIds ?? [])]),
    ]);
    const doc: InkUiDocument = {
      ...compiled.doc,
      workspaceId,
      docId,
      kind: 'workspace',
      permissionScope: {
        userId,
        referencedItemIds: referenced.map((entry) => entry.itemId),
        requiresUnlockedAnswers: referenced.length > 0,
      },
    };
    const title = input.title ?? compiled.title;
    const docWithTitle: InkUiDocument = { ...doc, title };
    const kindValue: WorkspaceKind = (WORKSPACE_KINDS as readonly string[]).includes(kind) ? kind : 'interactive_tool';
    await tx.execute(
      `INSERT INTO learning_workspaces
         (workspace_id, user_id, source_session_id, source_message_id, kind, title, schema_version,
          provenance_kind, referenced_items_json, doc_jsonb, doc_version, progress_jsonb, progress_version,
          run_round, status, last_opened_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, '1.0', $7, $8::jsonb, $9::jsonb, 1, '{}'::jsonb, 1, 1, 'active', NOW(), NOW(), NOW())`,
      [
        workspaceId,
        userId,
        input.sourceSessionId ?? null,
        input.sourceMessageId ?? null,
        kindValue,
        title,
        compiled.provenanceKind,
        JSON.stringify(buildReferencedPayload(referenced)),
        JSON.stringify(docWithTitle),
      ],
    );
    await insertRevision(tx, workspaceId, 1, 'user', '创建工作区', docWithTitle);
    await recordWorkspaceEvent(tx, userId, {
      baseEventType: LEARNING_EVENT_TYPE.workspace.composed,
      domain: 'workspace',
      workspaceId,
      payload: { kind: kindValue, intent: input.intent ?? null, nodeCount: collectUiNodes(docWithTitle).length },
    });
    const row = await loadWorkspaceRow(tx, userId, workspaceId, { forUpdate: true });
    const view = await workspaceViewForRow(tx, userId, row);
    return {
      workspace: view,
      workspaceId: view.workspaceId,
      doc: view.doc,
      progress: view.progress,
      docVersion: view.docVersion,
      progressVersion: view.progressVersion,
      actions: buildUiEventsForCreate(docWithTitle, workspaceId, view.docVersion),
      warnings: compiled.warnings,
    };
  });
}

function applyNodePatch(
  doc: InkUiDocument,
  nodeId: string,
  patch: { props?: Record<string, unknown>; state?: Record<string, unknown>; replace?: unknown },
): InkUiDocument {
  const cloned = JSON.parse(JSON.stringify(doc)) as InkUiDocument;
  let found = false;
  const visit = (node: UiNode): UiNode => {
    if (node.id === nodeId) {
      found = true;
      if (patch.replace !== undefined) {
        const replacement = asRecord(patch.replace);
        return {
          ...node,
          ...replacement,
          id: node.id,
          ...(replacement.props ? { props: { ...asRecord(replacement.props) } } : {}),
        } as UiNode;
      }
      if (patch.props) {
        return { ...node, props: { ...node.props, ...patch.props } };
      }
      return node;
    }
    if (!node.children) return node;
    return { ...node, children: node.children.map((child) => visit(child)) };
  };
  cloned.root = visit(cloned.root);
  if (!found) throw workspaceError('NODE_NOT_FOUND', '工作区中未找到指定节点。', 404);
  const sanitized = sanitizeUiDocument(cloned, {
    userId: cloned.permissionScope.userId,
    docId: cloned.docId,
    title: cloned.title,
    kind: cloned.kind,
  });
  if (!sanitized) throw workspaceError('INVALID_UI_DOCUMENT', '更新后的工作区结构不合法。', 400);
  return {
    ...sanitized,
    docId: doc.docId,
    workspaceId: doc.workspaceId,
    title: doc.title,
    kind: doc.kind,
    initialState: doc.initialState,
    permissionScope: doc.permissionScope,
  };
}

function appendBlocksToDoc(doc: InkUiDocument, parentId: string | undefined, blocks: unknown[]): InkUiDocument {
  const cloned = JSON.parse(JSON.stringify(doc)) as InkUiDocument;
  const targetId = parentId ?? cloned.root.id;
  let found = false;
  const visit = (node: UiNode): UiNode => {
    if (node.id === targetId) {
      found = true;
      return { ...node, children: [...(node.children ?? []), ...blocks] } as UiNode;
    }
    if (!node.children) return node;
    return { ...node, children: node.children.map((child) => visit(child)) };
  };
  cloned.root = visit(cloned.root);
  if (!found) throw workspaceError('NODE_NOT_FOUND', '未找到追加目标节点。', 404);
  const sanitized = sanitizeUiDocument(cloned, {
    userId: cloned.permissionScope.userId,
    docId: cloned.docId,
    title: cloned.title,
    kind: cloned.kind,
  });
  if (!sanitized) throw workspaceError('INVALID_UI_DOCUMENT', '追加后的工作区结构不合法。', 400);
  return {
    ...sanitized,
    docId: doc.docId,
    workspaceId: doc.workspaceId,
    title: doc.title,
    kind: doc.kind,
    initialState: doc.initialState,
    permissionScope: doc.permissionScope,
  };
}

export async function patchWorkspace(
  db: DbClient,
  userId: string,
  rawInput: unknown,
): Promise<PatchWorkspaceResult> {
  if (!userId) throw workspaceError('AUTH_REQUIRED', '请先登录。', 401);
  const parsed = PatchWorkspaceSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw workspaceError('INVALID_WORKSPACE_INPUT', '工作区参数不合法。', 400, { issues: parsed.error.issues });
  }
  const input = parsed.data;
  const workspaceId = input.workspaceId;
  if (!workspaceId) throw workspaceError('INVALID_WORKSPACE_INPUT', '缺少工作区标识。', 400);
  await assertWorkspaceUnlocked(db, userId);

  return db.withTransaction(async (tx) => {
    const row = await loadWorkspaceRow(tx, userId, workspaceId, { forUpdate: true });
    const oldDoc = loadStoredDoc(row);
    const progress = parseProgress(row.progress_jsonb);
    const warnings: string[] = [];
    const nowMs = Date.now();
    let docChanged = false;
    let progressChanged = false;
    let nextDoc = oldDoc;
    let docRevisionActor: 'ai' | 'user' = 'ai';
    let revisionSummary = input.summary ?? 'AI 更新工作区';
    let title = input.title ?? row.title;
    let status = row.status;
    let referencedIds = extractRefEntries(row.referenced_items_json).map((entry) => entry.itemId);

    const wantsDocChange =
      input.doc !== undefined ||
      input.mode !== undefined ||
      input.intent !== undefined ||
      input.blocks !== undefined ||
      input.appendBlocks !== undefined ||
      (input.nodeId !== undefined && (input.patch?.replace !== undefined || input.patch?.props !== undefined));
    if (wantsDocChange && input.baseDocVersion !== undefined && input.baseDocVersion !== Number(row.doc_version)) {
      const view = await workspaceViewForRow(tx, userId, row);
      throw workspaceError('DOC_VERSION_CONFLICT', '工作区内容已被更新，请合并后再试。', 409, { workspace: view });
    }

    if (input.blocks !== undefined || input.intent !== undefined || input.mode !== undefined || input.doc !== undefined) {
      if (input.intent !== undefined || input.mode !== undefined || input.blocks !== undefined) {
        const compiled = compileWorkspaceDoc({
          workspaceId: row.workspace_id,
          userId,
          docId: oldDoc.docId,
          mode: input.mode ?? (input.blocks !== undefined ? 'blocks' : 'intent'),
          intent: input.intent,
          params: input.params,
          blocks: input.blocks,
          referencedItemIds: input.referencedItemIds,
        });
        warnings.push(...compiled.warnings);
        nextDoc = {
          ...compiled.doc,
          docId: oldDoc.docId,
          workspaceId: row.workspace_id,
          title: input.title ?? compiled.doc.title,
          kind: 'workspace',
          initialState: oldDoc.initialState,
          permissionScope: {
            userId,
            referencedItemIds: [...new Set([...referencedIds, ...compiled.referencedItemIds])],
            requiresUnlockedAnswers: [...referencedIds, ...compiled.referencedItemIds].length > 0,
          },
        };
        docRevisionActor = 'ai';
        revisionSummary = input.summary ?? 'AI 更新工作区内容';
        if (input.title) title = input.title;
      } else {
        const compiled = compileWorkspaceDoc({
          workspaceId: row.workspace_id,
          userId,
          docId: oldDoc.docId,
          doc: input.doc,
          referencedItemIds: input.referencedItemIds,
        });
        nextDoc = {
          ...compiled.doc,
          docId: oldDoc.docId,
          workspaceId: row.workspace_id,
          title: input.title ?? compiled.doc.title,
          kind: 'workspace',
          initialState: oldDoc.initialState,
          permissionScope: {
            userId,
            referencedItemIds: [...new Set([...referencedIds, ...compiled.referencedItemIds])],
            requiresUnlockedAnswers: compiled.referencedItemIds.length > 0,
          },
        };
        warnings.push(...compiled.warnings);
        if (input.title) title = input.title;
      }
      docChanged = true;
    } else if (input.nodeId !== undefined && input.patch && (input.patch.replace !== undefined || input.patch.props !== undefined)) {
      nextDoc = applyNodePatch(oldDoc, input.nodeId, input.patch);
      if (input.title) {
        title = input.title;
        nextDoc = { ...nextDoc, title };
      }
      docChanged = true;
      docRevisionActor = 'ai';
      revisionSummary = input.summary ?? `更新节点 ${input.nodeId}`;
    } else if (input.appendBlocks && input.appendBlocks.length > 0) {
      nextDoc = appendBlocksToDoc(oldDoc, input.nodeId, input.appendBlocks);
      docChanged = true;
      docRevisionActor = 'ai';
      revisionSummary = input.summary ?? 'AI 追加内容块';
    } else if (input.title && input.title !== row.title) {
      title = input.title;
      nextDoc = { ...oldDoc, title };
      docChanged = true;
      docRevisionActor = 'user';
      revisionSummary = input.summary ?? '重命名工作区';
    }

    // doc-level patch.state merges into node progress (does not bump doc version)
    let acceptedProgress: WorkspaceProgressMap = {};
    if (input.nodeId && input.patch?.state) {
      const nodeId = input.nodeId;
      const current = progress.nodes[nodeId];
      const baseValue = current && current.value && typeof current.value === 'object' && !Array.isArray(current.value)
        ? (current.value as Record<string, unknown>)
        : {};
      const mergedValue = { ...baseValue, ...input.patch.state };
      const updatedAtMs = Math.max(nowMs, (current?.updatedAtMs ?? 0) + 1);
      const merged = mergeProgressPatches(progress, { [nodeId]: { value: mergedValue, updatedAtMs } });
      for (const [key, entry] of Object.entries(merged.accepted)) acceptedProgress[key] = entry;
      if (merged.changed) progressChanged = true;
    }

    if (input.progressPatch) {
      const normalizedPatches: WorkspaceProgressMap = {};
      for (const [nodeId, entry] of Object.entries(input.progressPatch)) {
        normalizedPatches[nodeId] = { value: entry.value, updatedAtMs: entry.updatedAtMs };
      }
      const merged = mergeProgressPatches(progress, normalizedPatches);
      for (const [key, entry] of Object.entries(merged.accepted)) acceptedProgress[key] = entry;
      if (merged.changed) progressChanged = true;
    }

    if (input.status !== undefined) status = input.status;
    if (input.pinned !== undefined) {
      if (input.pinned) status = 'pinned';
      else if (status === 'pinned') status = 'active';
    }
    if (input.status === 'deleted') {
      await tx.execute(
        `UPDATE learning_workspaces SET status = 'deleted', updated_at = NOW()
          WHERE workspace_id = $1 AND user_id = $2`,
        [row.workspace_id, userId],
      );
      const deletedRow = await loadWorkspaceRow(tx, userId, row.workspace_id, { includeDeleted: true, forUpdate: true });
      const view = await workspaceViewForRow(tx, userId, deletedRow);
      return {
        workspace: view,
        workspaceId: view.workspaceId,
        doc: view.doc,
        progress: view.progress,
        docVersion: view.docVersion,
        progressVersion: view.progressVersion,
        actions: [],
        warnings,
      };
    }

    let nextDocVersion = Number(row.doc_version);
    let nextProgressVersion = Number(row.progress_version);

    if (docChanged) {
      if (reconcileProgressWithDoc(progress, nextDoc)) progressChanged = true;
      const docNodeRefs = collectUiNodes(nextDoc)
        .map((node) => (typeof node.props.itemId === 'string' ? node.props.itemId : ''))
        .filter((id): id is string => Boolean(id));
      const allRefIds = [...new Set([...docNodeRefs, ...(input.referencedItemIds ?? [])])];
      const referenced = await resolveReferencedItems(tx, allRefIds);
      referencedIds = referenced.map((entry) => entry.itemId);
      nextDoc = {
        ...nextDoc,
        title,
        permissionScope: {
          ...nextDoc.permissionScope,
          userId,
          referencedItemIds: referencedIds,
          requiresUnlockedAnswers: referencedIds.length > 0 || nextDoc.permissionScope.requiresUnlockedAnswers,
        },
      };
      nextDocVersion += 1;
    }
    if (progressChanged) nextProgressVersion += 1;

    if (docChanged || progressChanged || input.status !== undefined || input.pinned !== undefined || title !== row.title) {
      const referencedPayload = docChanged
        ? buildReferencedPayload(await resolveReferencedItems(tx, referencedIds))
        : null;
      await tx.execute(
        `UPDATE learning_workspaces
            SET doc_jsonb = $3::jsonb,
                doc_version = $4,
                title = $5,
                status = $6,
                referenced_items_json = COALESCE($7::jsonb, referenced_items_json),
                progress_jsonb = $8::jsonb,
                progress_version = $9,
                updated_at = NOW()
          WHERE workspace_id = $1 AND user_id = $2`,
        [
          row.workspace_id,
          userId,
          JSON.stringify(nextDoc),
          nextDocVersion,
          title,
          status,
          referencedPayload ? JSON.stringify(referencedPayload) : null,
          JSON.stringify(serializeProgress(progress)),
          nextProgressVersion,
        ],
      );
      if (docChanged) {
        await insertRevision(tx, row.workspace_id, nextDocVersion, docRevisionActor, revisionSummary, nextDoc);
        await recordWorkspaceEvent(tx, userId, {
          baseEventType: LEARNING_EVENT_TYPE.workspace.patched,
          domain: 'workspace',
          workspaceId: row.workspace_id,
          payload: { action: input.nodeId ?? 'patch', docVersion: nextDocVersion },
        });
      }
    }

    const updated = await loadWorkspaceRow(tx, userId, row.workspace_id, { forUpdate: true });
    const view = await workspaceViewForRow(tx, userId, updated);
    return {
      workspace: view,
      workspaceId: view.workspaceId,
      doc: view.doc,
      progress: view.progress,
      docVersion: view.docVersion,
      progressVersion: view.progressVersion,
      actions: docChanged ? buildUiEventsForPatch(nextDoc, view.workspaceId, view.docVersion, input.nodeId) : [],
      warnings,
      ...(Object.keys(acceptedProgress).length > 0 ? { acceptedProgress } : {}),
    } as PatchWorkspaceResult;
  });
}

// ---------------------------------------------------------------------------
// Revisions & restore
// ---------------------------------------------------------------------------

export async function listWorkspaceRevisions(
  db: DbClient,
  userId: string,
  workspaceId: string,
): Promise<WorkspaceRevisionView[]> {
  await assertWorkspaceUnlocked(db, userId);
  await loadWorkspaceRow(db, userId, workspaceId);
  const rows = await db.query<RevisionRow>(
    `SELECT revision_id, workspace_id, doc_version, actor, summary, doc_jsonb, created_at
       FROM workspace_revisions
      WHERE workspace_id = $1
      ORDER BY doc_version DESC, revision_id DESC
      LIMIT 20`,
    [workspaceId],
  );
  return rows.map((revision) => ({
    revisionId: String(revision.revision_id),
    docVersion: Number(revision.doc_version),
    actor: revision.actor,
    summary: revision.summary,
    createdAt: toIso(revision.created_at),
  }));
}

export async function restoreWorkspaceRevision(
  db: DbClient,
  userId: string,
  workspaceId: string,
  rawRevisionId: unknown,
): Promise<ComposeWorkspaceResult> {
  await assertWorkspaceUnlocked(db, userId);
  const revisionId = typeof rawRevisionId === 'number' ? String(rawRevisionId) : typeof rawRevisionId === 'string' ? rawRevisionId.trim() : '';
  if (!revisionId) throw workspaceError('INVALID_REVISION_ID', '版本号不合法。', 400);
  return db.withTransaction(async (tx) => {
    const row = await loadWorkspaceRow(tx, userId, workspaceId, { forUpdate: true });
    const revision = await tx.queryOne<RevisionRow>(
      `SELECT revision_id, workspace_id, doc_version, actor, summary, doc_jsonb, created_at
         FROM workspace_revisions
        WHERE revision_id = $1 AND workspace_id = $2`,
      [revisionId, workspaceId],
    );
    if (!revision) throw workspaceError('REVISION_NOT_FOUND', '历史版本不存在。', 404);
    const restoredRaw = parseJsonValue(revision.doc_jsonb);
    const inspected = inspectUiDocument(restoredRaw, { userId, docId: `wsdoc_${workspaceId}`, title: row.title });
    if (!inspected.doc) throw workspaceError('INVALID_REVISION_DOC', '历史版本内容无法恢复。', 400);
    const nextDocVersion = Number(row.doc_version) + 1;
    const restoredDoc: InkUiDocument = {
      ...inspected.doc,
      docId: inspected.doc.docId || `wsdoc_${workspaceId}`,
      workspaceId,
      kind: 'workspace',
      title: row.title,
      permissionScope: {
        userId,
        referencedItemIds: inspected.doc.permissionScope.referencedItemIds,
        requiresUnlockedAnswers: inspected.doc.permissionScope.requiresUnlockedAnswers,
      },
    };
    // Only doc_jsonb/doc_version change. progress_jsonb, progress_version and
    // learning_events are never rolled back, reset or deleted by a restore.
    await tx.execute(
      `UPDATE learning_workspaces
          SET doc_jsonb = $3::jsonb,
              doc_version = $4,
              updated_at = NOW()
        WHERE workspace_id = $1 AND user_id = $2`,
      [workspaceId, userId, JSON.stringify(restoredDoc), nextDocVersion],
    );
    await insertRevision(
      tx,
      workspaceId,
      nextDocVersion,
      'system_restore',
      `恢复版本 v${Number(revision.doc_version)}`,
      restoredDoc,
    );
    await recordWorkspaceEvent(tx, userId, {
      baseEventType: LEARNING_EVENT_TYPE.workspace.restored,
      domain: 'workspace',
      workspaceId,
      payload: { restoredRevisionId: revisionId, docVersion: nextDocVersion },
    });
    const updated = await loadWorkspaceRow(tx, userId, workspaceId, { forUpdate: true });
    const view = await workspaceViewForRow(tx, userId, updated);
    return {
      workspace: view,
      workspaceId: view.workspaceId,
      doc: view.doc,
      progress: view.progress,
      docVersion: view.docVersion,
      progressVersion: view.progressVersion,
      actions: [
        {
          type: 'ui.restore',
          docId: view.doc.docId,
          workspaceId: view.workspaceId,
          versionNo: view.docVersion,
          revisionId,
          doc: view.doc,
        },
      ],
      warnings: [],
    };
  });
}

// ---------------------------------------------------------------------------
// Deterministic workspace actions
// ---------------------------------------------------------------------------

function nodeAnswerForChoice(
  node: UiNode,
  payload: Record<string, unknown>,
): { answerKey: string; options: Array<{ key: string; text: string }>; explanationZh?: string } | null {
  const props = node.props;
  if (typeof props.answerKey === 'string' && props.answerKey.trim()) {
    const options = Array.isArray(props.options)
      ? props.options.map((option) => asRecord(option)).map((option) => ({
          key: String(option.key ?? ''),
          text: String(option.text ?? ''),
        }))
      : [];
    return {
      answerKey: props.answerKey,
      options,
      ...(typeof props.explanationZh === 'string' ? { explanationZh: props.explanationZh } : {}),
    };
  }
  if (Array.isArray(props.items) && props.items.length > 0) {
    const rawIndex = payload.questionIndex ?? payload.itemIndex ?? 0;
    const index = typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
    const item = asRecord(props.items[Math.min(index, props.items.length - 1)]);
    if (typeof item.answerKey === 'string' && item.answerKey.trim()) {
      const options = Array.isArray(item.options)
        ? item.options.map((option) => asRecord(option)).map((option) => ({
            key: String(option.key ?? ''),
            text: String(option.text ?? ''),
          }))
        : [];
      return {
        answerKey: item.answerKey,
        options,
        ...(typeof item.explanationZh === 'string' ? { explanationZh: item.explanationZh } : {}),
      };
    }
  }
  return null;
}

async function resolveOfficialItemGrade(
  tx: DbClient,
  userId: string,
  node: UiNode,
  payload: Record<string, unknown>,
): Promise<{ answerKey: string; options: Array<{ key: string; text: string }>; explanationZh?: string; itemId: string; paperId?: string } | null> {
  const itemId =
    pickString(node.props, ['itemId']) ??
    pickString(payload, ['itemId', 'drillItemId']) ??
    '';
  if (!itemId) return null;
  const access = await resolveItemAccess(tx, userId, itemId);
  if (!access.unlocked) {
    throw workspaceError('ITEM_UNLOCKED_REQUIRED', '该题尚未核对或已失效，暂不可判分。', 409);
  }
  const row = await tx.queryOne<{ item_id: string; paper_id: string; payload_json: string | null }>(
    `SELECT item_id, paper_id, payload_json FROM items WHERE item_id = $1`,
    [itemId],
  );
  if (!row) throw workspaceError('ITEM_UNLOCKED_REQUIRED', '该题已失效，暂不可判分。', 409);
  const itemPayload = parseJsonObject(row.payload_json);
  const rawKey = itemPayload.answerKey ?? itemPayload.correct ?? itemPayload.answer;
  const answerKey = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!answerKey) throw workspaceError('NO_ANSWER_KEY', '官方题库缺少可判分答案。', 409);
  const rawOptions = parseJsonArray(itemPayload.options);
  const options = rawOptions.map((option) => asRecord(option)).map((option) => ({
    key: String(option.key ?? option.id ?? ''),
    text: String(option.text ?? ''),
  }));
  const explanation = typeof itemPayload.reviewedExplanationZh === 'string'
    ? itemPayload.reviewedExplanationZh
    : typeof itemPayload.explanationZh === 'string'
      ? itemPayload.explanationZh
      : undefined;
  return {
    answerKey,
    options,
    ...(explanation ? { explanationZh: explanation } : {}),
    itemId: row.item_id,
    paperId: row.paper_id,
  };
}

export async function applyWorkspaceAction(
  db: DbClient,
  userId: string,
  workspaceId: string,
  rawInput: unknown,
): Promise<WorkspaceActionResult> {
  if (!userId) throw workspaceError('AUTH_REQUIRED', '请先登录。', 401);
  const parsed = WorkspaceActionRequestSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw workspaceError('INVALID_WORKSPACE_ACTION', '工作区动作参数不合法。', 400, { issues: parsed.error.issues });
  }
  const request = parsed.data;
  const endpoint: UiActionEndpoint = request.endpoint;
  await assertWorkspaceUnlocked(db, userId);

  return db.withTransaction(async (tx) => {
    const row = await loadWorkspaceRow(tx, userId, workspaceId, { forUpdate: true });
    const doc = loadStoredDoc(row);
    const progress = parseProgress(row.progress_jsonb);
    if (request.clientRequestId) {
      const cached = progress.idempotency[request.clientRequestId];
      if (cached) return cached.result;
    }
    const payload = request.payload ?? {};
    const nodeId = request.nodeId ?? pickString(payload, ['nodeId']);
    const nowMs = Date.now();
    let gradedResult: Record<string, unknown> = {};
    let statePatch: Record<string, unknown> | undefined;
    let progressNodeId = nodeId;
    let unlockNodeIds: string[] = [];
    let eventDomain: 'workspace' | 'vocab' | 'writing' | 'ai' = 'workspace';
    let eventType: string = LEARNING_EVENT_TYPE.workspace.action;
    let eventPayload: Record<string, unknown> = { endpoint, nodeId: nodeId ?? null };
    let itemIdForEvent: string | undefined;
    let paperIdForEvent: string | undefined;
    let recordDirectEvent: { domain: LearningDomain; eventType: string; refs?: Record<string, unknown>; payload?: Record<string, unknown> } | null = null;

    const requireNode = (): UiNode => {
      if (!nodeId) throw workspaceError('NODE_ID_REQUIRED', '缺少节点标识。', 400);
      const node = findUiNode(doc, nodeId);
      if (!node) throw workspaceError('NODE_NOT_FOUND', '工作区中未找到指定节点。', 404);
      return node;
    };

    if (endpoint === 'grade_drill') {
      const node = requireNode();
      if (node.component !== 'ChoiceDrillBlock') {
        throw workspaceError('INVALID_DRILL_NODE', '该节点不是作答题目。', 400);
      }
      const selected = payload.selected ?? payload.choice ?? payload.answer;
      if (selected === undefined || selected === null || selected === '') {
        throw workspaceError('MISSING_ANSWER', '请先选择答案。', 400);
      }
      const officialItemId = typeof node.props.itemId === 'string' ? node.props.itemId.trim() : '';
      let answerInfo: { answerKey: string; options: Array<{ key: string; text: string }>; explanationZh?: string } | null = null;
      if (officialItemId) {
        const official = await resolveOfficialItemGrade(tx, userId, node, payload);
        if (official) {
          answerInfo = { answerKey: official.answerKey, options: official.options, explanationZh: official.explanationZh };
          itemIdForEvent = official.itemId;
          paperIdForEvent = official.paperId;
        }
      } else {
        answerInfo = nodeAnswerForChoice(node, payload);
      }
      if (!answerInfo) {
        throw workspaceError('NO_ANSWER_KEY', '该题缺少可判分答案。', 409);
      }
      const graded = gradeChoice({
        selected,
        answerKey: answerInfo.answerKey,
        options: answerInfo.options,
        explanationZh: answerInfo.explanationZh,
      });
      const current = progress.nodes[node.id];
      const currentValue = asRecord(current?.value);
      const prevAttempts = typeof currentValue.attemptCount === 'number' ? currentValue.attemptCount : 0;
      const attemptCount = prevAttempts + 1;
      statePatch = {
        selected: graded.selected,
        choice: graded.selected,
        answer: graded.selected,
        submitted: true,
        correct: graded.correct,
        answerKey: graded.answerKey,
        ...(graded.explanationZh ? { explanationZh: graded.explanationZh } : {}),
        attemptCount,
        attempts: attemptCount,
        lastSubmittedAtMs: nowMs,
      };
      gradedResult = {
        nodeId: node.id,
        correct: graded.correct,
        selected: graded.selected,
        answerKey: graded.answerKey,
        ...(graded.explanationZh ? { explanationZh: graded.explanationZh } : {}),
        attemptCount,
      };
      unlockNodeIds = collectUnlockNodeIds(doc, node.id);
      eventType = LEARNING_EVENT_TYPE.workspace.drillSubmitted;
      eventPayload = {
        endpoint,
        nodeId: node.id,
        selected: graded.selected,
        correct: graded.correct,
        attemptCount,
        firstAttempt: attemptCount === 1,
        ...(itemIdForEvent ? { itemId: itemIdForEvent } : {}),
      };
    } else if (endpoint === 'check_reorder') {
      const node = requireNode();
      if (node.component !== 'DragReorderBlock') {
        throw workspaceError('INVALID_ACTION_NODE', '该节点不支持排序校验。', 400);
      }
      const tokens = Array.isArray(node.props.tokens) ? node.props.tokens.map((token) => asRecord(token)) : [];
      const tokenTextToId = new Map<string, string>();
      for (const token of tokens) {
        const id = typeof token.id === 'string' ? token.id : '';
        const text = typeof token.text === 'string' ? token.text.trim() : '';
        if (id && text) tokenTextToId.set(text, id);
      }
      const correctRaw = Array.isArray(node.props.correctOrder) && node.props.correctOrder.length > 0
        ? node.props.correctOrder.map((entry) => String(entry))
        : tokens.map((token) => String(token.id ?? ''));
      if (correctRaw.length === 0) throw workspaceError('NO_ANSWER_KEY', '该排序题缺少标准顺序。', 409);
      const rawOrder = Array.isArray(payload.selectedOrder)
        ? payload.selectedOrder
        : Array.isArray(payload.order)
          ? payload.order
          : [];
      const normalizedOrder = rawOrder.map((entry) => {
        const text = String(entry);
        return tokenTextToId.get(text) ?? text;
      });
      const graded = gradeReorder({ order: normalizedOrder, correctOrder: correctRaw });
      statePatch = {
        order: normalizedOrder,
        selectedOrder: normalizedOrder,
        submitted: true,
        correct: graded.correct,
        matchedPositions: graded.matchedPositions,
        total: graded.total,
        lastSubmittedAtMs: nowMs,
      };
      gradedResult = {
        nodeId: node.id,
        correct: graded.correct,
        matchedPositions: graded.matchedPositions,
        total: graded.total,
      };
      eventType = LEARNING_EVENT_TYPE.workspace.action;
      eventPayload = { endpoint, nodeId: node.id, correct: graded.correct, matchedPositions: graded.matchedPositions, total: graded.total };
    } else if (endpoint === 'check_dictation') {
      const node = requireNode();
      if (node.component !== 'ClozeInputBlock') {
        throw workspaceError('INVALID_ACTION_NODE', '该节点不支持听写校验。', 400);
      }
      const nodeBlanks = Array.isArray(node.props.blanks) ? node.props.blanks.map((blank) => asRecord(blank)) : [];
      const blanks = nodeBlanks.map((blank, index) => ({
        id: typeof blank.id === 'string' && blank.id ? blank.id : `blank_${index + 1}`,
        answer: typeof blank.answer === 'string' ? blank.answer : typeof blank.expected === 'string' ? blank.expected : null,
      }));
      if (blanks.length === 0) throw workspaceError('NO_BLANKS', '该节点缺少待校验空格。', 409);
      if (!blanks.some((blank) => blank.answer)) throw workspaceError('NO_ANSWER_KEY', '听写节点缺少标准答案。', 409);
      const answers = payload.answers ?? payload.values ?? {};
      const graded = gradeCloze({ answers, blanks });
      statePatch = {
        values: answers,
        answers,
        submitted: true,
        correct: graded.correct,
        results: graded.itemResults,
        itemResults: graded.itemResults,
        correctCount: graded.correctCount,
        total: graded.total,
        lastSubmittedAtMs: nowMs,
      };
      gradedResult = {
        nodeId: node.id,
        correct: graded.correct,
        correctCount: graded.correctCount,
        total: graded.total,
        itemResults: graded.itemResults,
      };
      eventType = LEARNING_EVENT_TYPE.workspace.action;
      eventPayload = {
        endpoint,
        nodeId: node.id,
        correct: graded.correct,
        correctCount: graded.correctCount,
        total: graded.total,
      };
    } else if (endpoint === 'rate_vocab') {
      const node = nodeId ? requireNode() : null;
      if (node && node.component !== 'VocabStudioBlock') {
        throw workspaceError('INVALID_ACTION_NODE', '该节点不支持词汇评分。', 400);
      }
      const rating = typeof payload.rating === 'string' ? payload.rating.trim() : '';
      if (!['again', 'hard', 'good'].includes(rating)) {
        throw workspaceError('INVALID_RATING', '词汇评分不合法。', 400);
      }
      const term = typeof payload.term === 'string' && payload.term.trim() ? payload.term.trim() : undefined;
      statePatch = {
        ...(term ? { term } : {}),
        rating,
        ratedAtMs: nowMs,
        lastRatedAtMs: nowMs,
      };
      gradedResult = { nodeId: node?.id ?? null, rating, ...(term ? { term } : {}) };
      eventType = LEARNING_EVENT_TYPE.vocab.reviewed;
      eventPayload = { rating, ...(term ? { term } : {}), source: 'workspace', nodeId: node?.id ?? null };
    } else if (endpoint === 'save_vocab') {
      const node = nodeId ? requireNode() : null;
      if (node && node.component !== 'VocabStudioBlock') {
        throw workspaceError('INVALID_ACTION_NODE', '该节点不支持词汇收藏。', 400);
      }
      const term = typeof payload.term === 'string' && payload.term.trim() ? payload.term.trim() : undefined;
      if (!term) throw workspaceError('MISSING_TERM', '缺少要收藏的词。', 400);
      let vocabId: string | undefined;
      const sentence = typeof payload.sentence === 'string' ? payload.sentence : '';
      const paperId = typeof payload.paperId === 'string' ? payload.paperId : '';
      const itemId = typeof payload.itemId === 'string' ? payload.itemId : '';
      if (sentence && paperId && itemId) {
        const saved = await saveWordWithContext(tx, {
          userId,
          word: term,
          sentence,
          paperId,
          itemId,
          ...(typeof payload.meaningZh === 'string' ? { meaningZh: payload.meaningZh } : {}),
          ...(typeof payload.phonetic === 'string' ? { phonetic: payload.phonetic } : {}),
          ...(typeof payload.pos === 'string' ? { pos: payload.pos } : {}),
        });
        vocabId = saved.vocabId;
      }
      statePatch = { term, saved: true, savedAtMs: nowMs };
      gradedResult = { nodeId: node?.id ?? null, saved: true, term, ...(vocabId ? { vocabId } : {}) };
      eventType = LEARNING_EVENT_TYPE.vocab.saved;
      eventPayload = { term, source: 'workspace', nodeId: node?.id ?? null };
      if (paperId) paperIdForEvent = paperId;
      if (itemId) itemIdForEvent = itemId;
    } else if (endpoint === 'apply_plan') {
      const node = requireNode();
      if (node.component !== 'StudyPlanBlock') {
        throw workspaceError('INVALID_ACTION_NODE', '该节点不支持应用计划。', 400);
      }
      const tasks = Array.isArray(payload.tasks) ? payload.tasks : Array.isArray(node.props.tasks) ? node.props.tasks : [];
      const done = Array.isArray(payload.done) ? payload.done : [];
      statePatch = {
        applied: true,
        accepted: true,
        tasks,
        done,
        appliedAtMs: nowMs,
      };
      gradedResult = { nodeId: node.id, applied: true };
      eventType = LEARNING_EVENT_TYPE.workspace.action;
      eventPayload = { endpoint, nodeId: node.id, taskCount: tasks.length };
    } else if (endpoint === 'accept_writing_edit') {
      const node = requireNode();
      if (node.component !== 'WritingDiffBlock') {
        throw workspaceError('INVALID_ACTION_NODE', '该节点不支持写作修改采纳。', 400);
      }
      const items = Array.isArray(node.props.items) ? node.props.items.map((item) => asRecord(item)) : [];
      const rawIndex = payload.index ?? payload.itemIndex ?? 0;
      const index = typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
      const item = items[Math.min(index, Math.max(items.length - 1, 0))] ?? {};
      const acceptedText = typeof item.improved === 'string' ? item.improved : undefined;
      const acceptedList = Array.isArray(payload.accepted)
        ? payload.accepted.filter((value): value is number => typeof value === 'number')
        : [index];
      statePatch = {
        accepted: acceptedList.length > 0 ? acceptedList : [index],
        acceptedIndex: index,
        ...(acceptedText ? { acceptedText } : {}),
        acceptedAtMs: nowMs,
      };
      gradedResult = { nodeId: node.id, accepted: true, acceptedText: acceptedText ?? null };
      eventDomain = 'writing';
      eventType = LEARNING_EVENT_TYPE.writing.reviewFeedbackApplied;
      eventPayload = { nodeId: node.id, itemIndex: index, source: 'workspace' };
    } else if (endpoint === 'record_event') {
      const rawEventType = pickString(payload, ['eventType', 'type', 'event']) ?? '';
      if (!rawEventType || rawEventType.length > 120) {
        throw workspaceError('INVALID_EVENT_TYPE', '事件类型不合法。', 400);
      }
      const rawDomain = payload.domain;
      const domain = isLearningDomain(rawDomain) ? rawDomain : 'workspace';
      const rawRefs = asRecord(payload.refs);
      const nestedPayload = asRecord(payload.payload);
      const safeRefs: Record<string, string> = {};
      for (const key of ['attemptId', 'paperId', 'materialId', 'materialFingerprint', 'itemId', 'segmentId', 'cueId', 'skillId']) {
        if (typeof rawRefs[key] === 'string') safeRefs[key] = String(rawRefs[key]);
      }
      recordDirectEvent = {
        domain: domain as LearningDomain,
        eventType: rawEventType,
        refs: safeRefs,
        payload: { ...nestedPayload, source: 'workspace' },
      };
      gradedResult = { nodeId: nodeId ?? null, recorded: true, eventType: rawEventType };
      statePatch = { lastEventType: rawEventType, lastEventAtMs: nowMs };
      eventType = rawEventType;
      eventPayload = {};
    } else {
      throw workspaceError('UNSUPPORTED_ACTION', '不支持的工作区动作。', 400);
    }

    let recordedEvent: { eventId: string; duplicated: boolean } | null = null;
    if (recordDirectEvent) {
      const mergedRefs = {
        workspaceId,
        materialFingerprint: `workspace:${workspaceId}`,
        ...(recordDirectEvent.refs ?? {}),
      };
      recordedEvent = await recordLearningEvent(tx, userId, {
        domain: recordDirectEvent.domain,
        eventType: recordDirectEvent.eventType,
        epistemicState: 'observed',
        refs: mergedRefs,
        payload: recordDirectEvent.payload ?? {},
      });
      gradedResult = { ...gradedResult, eventId: recordedEvent.eventId };
    } else {
      recordedEvent = await recordWorkspaceEvent(tx, userId, {
        baseEventType: eventType,
        domain: eventDomain,
        workspaceId,
        ...(itemIdForEvent ? { itemId: itemIdForEvent } : {}),
        ...(paperIdForEvent ? { paperId: paperIdForEvent } : {}),
        payload: eventPayload,
      });
      gradedResult = { ...gradedResult, eventId: recordedEvent.eventId };
    }

    const progressPatch: WorkspaceProgressMap = {};
    let progressChanged = false;
    if (statePatch && progressNodeId) {
      const existing = progress.nodes[progressNodeId];
      const baseRecord = asRecord(existing?.value);
      const nextValue = { ...baseRecord, ...statePatch };
      const nextEntry: WorkspaceProgressEntry = {
        value: nextValue,
        updatedAtMs: Math.max(nowMs, (existing?.updatedAtMs ?? 0) + 1),
      };
      progress.nodes[progressNodeId] = nextEntry;
      progressPatch[progressNodeId] = nextEntry;
      progressChanged = true;
    } else if (statePatch && !progressNodeId && nodeId) {
      progressNodeId = nodeId;
    }
    const nextProgressVersion = Number(row.progress_version) + (progressChanged ? 1 : 0);
    const actionResult: WorkspaceActionResult = {
      progressPatch,
      gradedResult,
      unlockNodeIds,
      progressVersion: nextProgressVersion,
      workspaceId,
    };
    let idempotencyStored = false;
    if (request.clientRequestId) {
      rememberIdempotentResult(progress, request.clientRequestId, actionResult, nowMs);
      idempotencyStored = true;
    }
    if (progressChanged || idempotencyStored) {
      await tx.execute(
        `UPDATE learning_workspaces
            SET progress_jsonb = $3::jsonb,
                progress_version = $4,
                updated_at = NOW()
          WHERE workspace_id = $1 AND user_id = $2`,
        [workspaceId, userId, JSON.stringify(serializeProgress(progress)), nextProgressVersion],
      );
    }
    return actionResult;
  });
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

export async function getWorkspace(
  db: DbClient,
  userId: string,
  workspaceId: string,
): Promise<WorkspaceView> {
  if (!userId) throw workspaceError('AUTH_REQUIRED', '请先登录。', 401);
  await assertWorkspaceUnlocked(db, userId);
  const row = await loadWorkspaceRow(db, userId, workspaceId);
  return workspaceViewForRow(db, userId, row);
}

export async function listWorkspaces(
  db: DbClient,
  userId: string,
  options: { status?: string } = {},
): Promise<WorkspaceView[]> {
  if (!userId) throw workspaceError('AUTH_REQUIRED', '请先登录。', 401);
  await assertWorkspaceUnlocked(db, userId);
  const status = options.status && ['active', 'pinned', 'archived'].includes(options.status) ? options.status : null;
  const rows = await db.query<WorkspaceRow>(
    `SELECT workspace_id, user_id, source_session_id, source_message_id, kind, title,
            schema_version, provenance_kind, referenced_items_json, doc_jsonb, doc_version,
            progress_jsonb, progress_version, run_round, status, last_opened_at, created_at, updated_at
       FROM learning_workspaces
      WHERE user_id = $1
        ${status ? 'AND status = $2' : "AND status <> 'deleted'"}
      ORDER BY CASE status WHEN 'pinned' THEN 0 ELSE 1 END, updated_at DESC, workspace_id DESC
      LIMIT 100`,
    status ? [userId, status] : [userId],
  );
  const views: WorkspaceView[] = [];
  for (const row of rows) {
    views.push(await workspaceViewForRow(db, userId, row));
  }
  return views;
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

function routeUserId(req: FastifyRequest): string {
  return getRequestAuth(req)?.userId ?? currentUserId();
}

function sendWorkspaceRouteError(reply: FastifyReply, error: unknown): unknown {
  const err = error as Error & { statusCode?: number; code?: string; workspace?: unknown; issues?: unknown };
  const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 500;
  return reply.code(statusCode).send({
    error: err?.code ?? 'WORKSPACE_ERROR',
    code: err?.code ?? 'WORKSPACE_ERROR',
    message: err?.message ?? '工作区服务错误',
    ...(err?.workspace !== undefined ? { workspace: err.workspace } : {}),
    ...(err?.issues !== undefined ? { issues: err.issues } : {}),
  });
}

export function registerWorkspaceRoutes(app: FastifyInstance, db: DbClient): void {
  app.get('/api/ai/workspaces', async (req, reply) => {
    try {
      const userId = routeUserId(req);
      const query = asRecord(req.query);
      const status = typeof query.status === 'string' ? query.status : undefined;
      const workspaces = await listWorkspaces(db, userId, { status });
      return reply.send({ workspaces });
    } catch (error) {
      return sendWorkspaceRouteError(reply, error);
    }
  });

  app.post('/api/ai/workspaces', async (req, reply) => {
    try {
      const userId = routeUserId(req);
      const result = await composeWorkspace(db, userId, req.body ?? {});
      return reply.code(201).send({ workspace: result.workspace, workspaceId: result.workspaceId, actions: result.actions });
    } catch (error) {
      return sendWorkspaceRouteError(reply, error);
    }
  });

  app.get('/api/ai/workspaces/:id', async (req, reply) => {
    try {
      const userId = routeUserId(req);
      const params = asRecord(req.params);
      const workspaceId = typeof params.id === 'string' ? params.id : '';
      const workspace = await getWorkspace(db, userId, workspaceId);
      return reply.send({ workspace });
    } catch (error) {
      return sendWorkspaceRouteError(reply, error);
    }
  });

  app.patch('/api/ai/workspaces/:id', async (req, reply) => {
    try {
      const userId = routeUserId(req);
      const params = asRecord(req.params);
      const workspaceId = typeof params.id === 'string' ? params.id : '';
      const body = asRecord(req.body);
      if (body.workspaceId !== undefined && body.workspaceId !== workspaceId) {
        throw workspaceError('WORKSPACE_ID_MISMATCH', '路径与请求体中的工作区不一致。', 400);
      }
      const result = await patchWorkspace(db, userId, { ...body, workspaceId });
      return reply.send({
        workspace: result.workspace,
        workspaceId: result.workspaceId,
        docVersion: result.docVersion,
        progressVersion: result.progressVersion,
        actions: result.actions,
      });
    } catch (error) {
      return sendWorkspaceRouteError(reply, error);
    }
  });

  app.post('/api/ai/workspaces/:id/actions', async (req, reply) => {
    try {
      const userId = routeUserId(req);
      const params = asRecord(req.params);
      const workspaceId = typeof params.id === 'string' ? params.id : '';
      const result = await applyWorkspaceAction(db, userId, workspaceId, req.body ?? {});
      return reply.send(result);
    } catch (error) {
      return sendWorkspaceRouteError(reply, error);
    }
  });

  app.delete('/api/ai/workspaces/:id', async (req, reply) => {
    try {
      const userId = routeUserId(req);
      const params = asRecord(req.params);
      const workspaceId = typeof params.id === 'string' ? params.id : '';
      const result = await patchWorkspace(db, userId, { workspaceId, status: 'deleted' });
      return reply.send({ workspace: result.workspace, workspaceId: result.workspaceId });
    } catch (error) {
      return sendWorkspaceRouteError(reply, error);
    }
  });

  app.get('/api/ai/workspaces/:id/revisions', async (req, reply) => {
    try {
      const userId = routeUserId(req);
      const params = asRecord(req.params);
      const workspaceId = typeof params.id === 'string' ? params.id : '';
      const revisions = await listWorkspaceRevisions(db, userId, workspaceId);
      return reply.send({ revisions });
    } catch (error) {
      return sendWorkspaceRouteError(reply, error);
    }
  });

  app.post('/api/ai/workspaces/:id/restore', async (req, reply) => {
    try {
      const userId = routeUserId(req);
      const params = asRecord(req.params);
      const workspaceId = typeof params.id === 'string' ? params.id : '';
      const parsed = RestoreBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw workspaceError('INVALID_REVISION_ID', '版本号不合法。', 400, { issues: parsed.error.issues });
      }
      const result = await restoreWorkspaceRevision(db, userId, workspaceId, parsed.data.revisionId);
      return reply.send({
        workspace: result.workspace,
        workspaceId: result.workspaceId,
        actions: result.actions,
      });
    } catch (error) {
      return sendWorkspaceRouteError(reply, error);
    }
  });
}
