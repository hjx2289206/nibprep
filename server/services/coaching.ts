import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/database.js';
import { buildScopedActionKey } from '../db/database.js';
import { currentUserId } from '../auth/identity.js';
import { getRequestAuth } from '../auth/index.js';
import { getQuestionTypeSpec, type QuestionType } from '../../shared/questionTypes.js';
import { assertExamLockedError, hasInProgressExam } from './tutor/examLock.js';

interface CoachingError extends Error {
  statusCode: number;
  code: string;
}

function coachingError(statusCode: number, code: string, message: string): CoachingError {
  return Object.assign(new Error(message), { statusCode, code });
}

function sendError(reply: FastifyReply, error: unknown): unknown {
  const err = error as Error & { statusCode?: number; code?: string };
  const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 500;
  return reply.code(statusCode).send({
    error: err?.code ?? 'COACHING_ERROR',
    message: err?.message ?? '教学版本服务错误',
  });
}

function requireUserId(req: FastifyRequest): string {
  return getRequestAuth(req)?.userId ?? currentUserId();
}

function hashPayload(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
  }
  return new Date(String(value ?? 0)).toISOString();
}

function parseParaphrases(raw: unknown): Array<{ phrase: string; equivalent: string; note: string }> {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
    )
    .map((entry) => ({
      phrase: String(entry.phrase ?? ''),
      equivalent: String(entry.equivalent ?? ''),
      note: String(entry.note ?? ''),
    }))
    .filter((entry) => entry.phrase.trim() && entry.equivalent.trim());
}

interface CoachingGuidanceRow {
  guidance_id: string;
  item_id: string;
  applicable_paper_version: string;
  source_kind: string;
  review_state: string;
  user_id: string | null;
  parent_guidance_id: string | null;
  paraphrases_json: unknown;
  explanation_md: string;
  is_active: boolean;
  created_at: Date | string;
}

interface CoachingContext {
  userId: string;
  attemptId: string;
  itemId: string;
  paperId: string;
  paperVersion: string;
  skillId: string;
  currentMaterialKeys: string[];
  unlocked: boolean;
}

const GUIDANCE_COLUMNS = `guidance_id, item_id, applicable_paper_version, source_kind, review_state,
  user_id, parent_guidance_id, paraphrases_json, explanation_md, is_active, created_at`;

function guidancePriority(row: CoachingGuidanceRow): number[] {
  const isPersonal = row.source_kind === 'user_personal';
  const createdAtMs = Date.parse(toIsoString(row.created_at));
  return [
    isPersonal && row.is_active ? 0 : row.source_kind === 'official_human_reviewed' && row.review_state === 'reviewed' ? 1 : 2,
    // later created_at wins; invert via negative timestamp for ascending sort
    Number.isFinite(createdAtMs) ? -createdAtMs : 0,
  ];
}

function compareGuidancePriority(a: CoachingGuidanceRow, b: CoachingGuidanceRow): number {
  const pa = guidancePriority(a);
  const pb = guidancePriority(b);
  for (let i = 0; i < pa.length; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return a.guidance_id.localeCompare(b.guidance_id);
}

function mapGuidanceView(row: CoachingGuidanceRow, includeContent: boolean): Record<string, unknown> {
  const base = {
    guidanceId: String(row.guidance_id),
    itemId: String(row.item_id),
    applicablePaperVersion: String(row.applicable_paper_version),
    sourceKind: String(row.source_kind),
    reviewState: String(row.review_state),
    parentGuidanceId: row.parent_guidance_id ? String(row.parent_guidance_id) : null,
    isActive: Boolean(row.is_active),
    createdAt: toIsoString(row.created_at),
  };
  if (!includeContent) return base;
  return {
    ...base,
    explanation: String(row.explanation_md),
    paraphrases: parseParaphrases(row.paraphrases_json),
  };
}

async function loadCoachingContext(
  db: DbClient,
  params: {
    attemptId: string;
    itemId: string;
    userId: string;
    lockAttempt?: boolean;
  },
): Promise<CoachingContext> {
  const attempt = await db.queryOne(
    `SELECT attempt_id, user_id, paper_id, paper_version, exam, mode, status
       FROM attempts WHERE attempt_id = $1 AND user_id = $2
       ${params.lockAttempt ? 'FOR UPDATE' : ''}`,
    [params.attemptId, params.userId],
  ) as
    | {
        attempt_id: string;
        user_id: string;
        paper_id: string;
        paper_version: string;
        exam: string;
        mode: string;
        status: string;
      }
    | undefined;
  if (!attempt) throw coachingError(404, 'ATTEMPT_NOT_FOUND', '会话不存在或无权访问。');
  if (attempt.mode === 'exam') {
    throw coachingError(403, 'EXAM_MODE_FORBIDDEN', '仿真考场中禁止教学辅助。');
  }
  if (attempt.status === 'aborted') {
    throw coachingError(409, 'ATTEMPT_ABORTED', '会话已终止，无法使用教学辅助。');
  }
  if (await hasInProgressExam(db, params.userId)) {
    throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
  }

  const item = await db.queryOne(
    `SELECT i.item_id, i.paper_id, i.type, i.section_material_id, i.segment_id,
            p.exam, p.exam_year, p.is_fixture, p.current_paper_version,
            m.canonical_material_id
       FROM items i
       JOIN papers p ON p.paper_id = i.paper_id
       LEFT JOIN materials m ON m.material_id = i.section_material_id
      WHERE i.item_id = $1 AND i.paper_id = $2`,
    [params.itemId, attempt.paper_id],
  ) as
    | {
        item_id: string;
        paper_id: string;
        type: string;
        section_material_id: string | null;
        segment_id: string | null;
        exam: string;
        exam_year: number;
        is_fixture: number;
        current_paper_version: string;
        canonical_material_id: string | null;
      }
    | undefined;
  if (!item) throw coachingError(404, 'ITEM_NOT_FOUND', '题目不存在或不属于当前会话。');
  if (Number(item.is_fixture) === 1 || item.exam !== 'CET4' || Number(item.exam_year) !== 2025) {
    throw coachingError(403, 'ITEM_NOT_2025_CET4', '仅支持 2025 年四级正式题目。');
  }

  let unlocked = attempt.status === 'submitted';
  const state = await db.queryOne(
    `SELECT hint_level, checked_at, revealed_at FROM attempt_item_states
      WHERE attempt_id = $1 AND item_id = $2`,
    [params.attemptId, params.itemId],
  ) as { hint_level: number; checked_at: string | null; revealed_at: string | null } | undefined;
  if (!unlocked) {
    let maxHintLevel = 4;
    try {
      maxHintLevel = getQuestionTypeSpec(item.type as QuestionType).maxHintLevel;
    } catch {
      maxHintLevel = 4;
    }
    if (state?.checked_at || state?.revealed_at || Number(state?.hint_level ?? 0) >= maxHintLevel) {
      unlocked = true;
    } else if (item.segment_id) {
      const segState = await db.queryOne(
        `SELECT checked_at FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`,
        [params.attemptId, item.segment_id],
      ) as { checked_at: string | null } | undefined;
      if (segState?.checked_at) unlocked = true;
    }
  }

  const paperId = String(item.paper_id);
  const paperVersion = item.current_paper_version ? String(item.current_paper_version).trim() : '';
  if (!paperVersion) {
    throw coachingError(409, 'GUIDANCE_VERSION_UNAVAILABLE', '当前真题版本未绑定，无法使用讲解。');
  }
  const versionExists = await db.queryOne(
    `SELECT 1 AS present FROM paper_versions WHERE paper_id = $1 AND paper_version = $2`,
    [paperId, paperVersion],
  );
  if (!versionExists) {
    throw coachingError(409, 'GUIDANCE_VERSION_UNAVAILABLE', '当前真题版本未登记，无法使用讲解。');
  }
  const materialId = String(item.section_material_id ?? '');
  const canonicalMaterialId = item.canonical_material_id ? String(item.canonical_material_id) : null;
  const currentMaterialKeys = [materialId, canonicalMaterialId, item.segment_id ? `${paperId}:${String(item.segment_id)}` : null]
    .filter((value): value is string => Boolean(value));
  const skillId = item.type.startsWith('listen_')
    ? `${item.type}.detail_match`
    : `${item.type}.locate_and_verify`;

  return {
    userId: params.userId,
    attemptId: params.attemptId,
    itemId: params.itemId,
    paperId,
    paperVersion,
    skillId,
    currentMaterialKeys,
    unlocked,
  };
}

async function loadVisibleGuidanceRows(db: DbClient, ctx: CoachingContext): Promise<CoachingGuidanceRow[]> {
  return await db.query<CoachingGuidanceRow>(
    `SELECT ${GUIDANCE_COLUMNS}
       FROM item_guidance_versions
      WHERE item_id = $1
        AND applicable_paper_version = $2
        AND (
          (user_id IS NULL AND source_kind = 'official_human_reviewed' AND review_state = 'reviewed' AND is_active = TRUE)
          OR (user_id IS NULL AND source_kind = 'system_authored_unreviewed' AND review_state = 'unreviewed' AND is_active = TRUE)
          OR (user_id = $3 AND source_kind = 'user_personal' AND review_state <> 'rejected')
        )
      ORDER BY created_at DESC, guidance_id ASC`,
    [ctx.itemId, ctx.paperVersion, ctx.userId],
  );
}

function pickActiveGuidance(rows: CoachingGuidanceRow[]): CoachingGuidanceRow | null {
  const activeRows = rows.filter((row) => Boolean(row.is_active) &&
    ((row.source_kind === 'official_human_reviewed' && row.review_state === 'reviewed') ||
      (row.source_kind === 'system_authored_unreviewed' && row.review_state === 'unreviewed') ||
      row.source_kind === 'user_personal'));
  if (activeRows.length === 0) return null;
  return [...activeRows].sort(compareGuidancePriority)[0] ?? null;
}

function activeGuidanceView(ctx: CoachingContext, rows: CoachingGuidanceRow[]): Record<string, unknown> | null {
  const active = pickActiveGuidance(rows);
  if (!active) return null;
  return mapGuidanceView(active, ctx.unlocked);
}

async function readCachedAction(
  db: DbClient,
  actionId: string,
  requestHash: string,
): Promise<Record<string, unknown> | null> {
  const row = await db.queryOne(
    `SELECT status_code, response_json FROM action_idempotency WHERE action_id = $1`,
    [actionId],
  ) as { status_code: number; response_json: string } | undefined;
  if (!row) return null;
  const parsed = JSON.parse(String(row.response_json)) as Record<string, unknown>;
  if (parsed.requestHash !== requestHash) {
    throw coachingError(409, 'ACTION_CONFLICT', '同一 actionId 的请求参数不一致。');
  }
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== 'requestHash') body[key] = value;
  }
  return body;
}

async function storeActionResult(
  db: DbClient,
  params: {
    actionId: string;
    rawActionId: string;
    endpoint: string;
    attemptId: string;
    resourceKey: string;
    statusCode: number;
    body: Record<string, unknown>;
    requestHash: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO action_idempotency
       (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (action_id) DO NOTHING`,
    [
      params.actionId,
      params.rawActionId,
      params.endpoint,
      params.attemptId,
      params.resourceKey,
      params.statusCode,
      JSON.stringify({ ...params.body, requestHash: params.requestHash }),
      now,
    ],
  );
}

const saveGuidanceBodySchema = z.object({
  attemptId: z.string().min(1).max(160),
  actionId: z.string().min(4).max(128),
  explanationMd: z.string().trim().min(1).max(2000),
  paraphrases: z.array(z.object({
    phrase: z.string().min(1).max(200),
    equivalent: z.string().min(1).max(200),
    note: z.string().max(300).default(''),
  })).max(6).optional(),
});

const rollbackBodySchema = z.object({
  attemptId: z.string().min(1).max(160),
  actionId: z.string().min(4).max(128),
  targetGuidanceId: z.string().min(1).max(200).nullable().optional(),
});

const feedbackBodySchema = z.object({
  attemptId: z.string().min(1).max(160),
  actionId: z.string().min(4).max(128),
  helpful: z.boolean(),
  reason: z.string().trim().max(300).optional(),
});

export function registerCoaching(app: FastifyInstance, db: DbClient): void {
  app.get<{ Params: { itemId: string }; Querystring: { attemptId?: string } }>(
    '/api/coaching/items/:itemId/guidance',
    async (req, reply) => {
    const userId = requireUserId(req);
    const { itemId } = req.params;
    const attemptId = req.query?.attemptId;
    if (!attemptId) return reply.code(400).send({ error: 'INVALID_BODY', message: '缺少 attemptId。' });
    try {
      const ctx = await loadCoachingContext(db, { attemptId, itemId, userId });
      const rows = await loadVisibleGuidanceRows(db, ctx);
      const activeRow = pickActiveGuidance(rows);
      const versions = rows
        .map((row) => ({ row, view: mapGuidanceView(row, ctx.unlocked) }))
        .sort((a, b) => {
          const activeDiff = Number(Boolean(b.row.is_active && b.row.user_id === activeRow?.user_id && b.row.guidance_id === activeRow?.guidance_id))
            - Number(Boolean(a.row.is_active && a.row.user_id === activeRow?.user_id && a.row.guidance_id === activeRow?.guidance_id));
          if (activeDiff !== 0) return activeDiff;
          return toIsoString(b.row.created_at).localeCompare(toIsoString(a.row.created_at));
        })
        .map((entry) => entry.view);
      return {
        itemId,
        attemptId,
        paperVersion: ctx.paperVersion,
        unlocked: ctx.unlocked,
        active: activeRow ? mapGuidanceView(activeRow, ctx.unlocked) : null,
        versions,
      };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { itemId: string } }>('/api/coaching/items/:itemId/guidance', async (req, reply) => {
    const parsed = saveGuidanceBodySchema.strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const { itemId } = req.params;
    const d = parsed.data;
    try {
      const result = await db.withTransaction(async (tx) => {
        const ctx = await loadCoachingContext(tx, {
          attemptId: d.attemptId,
          itemId,
          userId,
          lockAttempt: true,
        });
        if (!ctx.unlocked) {
          throw coachingError(403, 'ITEM_NOT_UNLOCKED', '完成核对或揭晓后才可保存个人讲解。');
        }
        const paraphrases = (d.paraphrases ?? []).map((entry) => ({
          phrase: entry.phrase,
          equivalent: entry.equivalent,
          note: entry.note ?? '',
        }));
        const requestHash = hashPayload({ explanationMd: d.explanationMd, paraphrases });
        const scopedKey = buildScopedActionKey('coaching_guidance_save', d.attemptId, itemId, d.actionId);
        const cached = await readCachedAction(tx, scopedKey, requestHash);
        if (cached) return { statusCode: 200, body: { ...cached, idempotentReplay: true } };

        const parent = await tx.queryOne(
          `SELECT guidance_id FROM item_guidance_versions
            WHERE item_id = $1 AND applicable_paper_version = $2
              AND is_active = TRUE
              AND (
                (user_id IS NULL AND source_kind = 'official_human_reviewed' AND review_state = 'reviewed')
                OR (user_id IS NULL AND source_kind = 'system_authored_unreviewed' AND review_state = 'unreviewed')
                OR (user_id = $3 AND source_kind = 'user_personal' AND review_state = 'unreviewed')
              )
            ORDER BY CASE
                       WHEN user_id = $3 THEN 0
                       WHEN source_kind = 'official_human_reviewed' THEN 1
                       ELSE 2
                     END,
                     created_at DESC, guidance_id DESC
            LIMIT 1`,
          [itemId, ctx.paperVersion, userId],
        ) as { guidance_id: string } | undefined;

        await tx.execute(
          `UPDATE item_guidance_versions
              SET is_active = FALSE
            WHERE item_id = $1 AND applicable_paper_version = $2
              AND user_id = $3 AND source_kind = 'user_personal' AND is_active = TRUE`,
          [itemId, ctx.paperVersion, userId],
        );
        const guidanceId = `guidance-personal-${itemId}-${crypto.randomUUID().slice(0, 10)}`;
        await tx.execute(
          `INSERT INTO item_guidance_versions
             (guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id,
              parent_guidance_id, paraphrases_json, explanation_md, options_analysis_json, is_active)
           VALUES ($1, $2, $3, 'user_personal', 'unreviewed', $4, $5, $6::jsonb, $7, '[]'::jsonb, TRUE)`,
          [
            guidanceId,
            itemId,
            ctx.paperVersion,
            userId,
            parent?.guidance_id ?? null,
            JSON.stringify(paraphrases),
            d.explanationMd,
          ],
        );
        const activeRow = await tx.queryOne<CoachingGuidanceRow>(
          `SELECT ${GUIDANCE_COLUMNS} FROM item_guidance_versions WHERE guidance_id = $1`,
          [guidanceId],
        );
        if (!activeRow) throw coachingError(500, 'GUIDANCE_SAVE_FAILED', '个人讲解保存失败。');
        const body = { guidanceId, itemId, active: mapGuidanceView(activeRow, true) };
        await storeActionResult(tx, {
          actionId: scopedKey,
          rawActionId: d.actionId,
          endpoint: 'coaching_guidance_save',
          attemptId: d.attemptId,
          resourceKey: itemId,
          statusCode: 201,
          body,
          requestHash,
        });
        return { statusCode: 201, body };
      });
      return reply.code(result.statusCode).send(result.body);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { itemId: string } }>('/api/coaching/items/:itemId/guidance/rollback', async (req, reply) => {
    const parsed = rollbackBodySchema.strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const { itemId } = req.params;
    const d = parsed.data;
    try {
      const result = await db.withTransaction(async (tx) => {
        const ctx = await loadCoachingContext(tx, {
          attemptId: d.attemptId,
          itemId,
          userId,
          lockAttempt: true,
        });
        const targetGuidanceId = d.targetGuidanceId ?? null;
        const requestHash = hashPayload({ targetGuidanceId });
        const scopedKey = buildScopedActionKey('coaching_guidance_rollback', d.attemptId, itemId, d.actionId);
        const cached = await readCachedAction(tx, scopedKey, requestHash);
        if (cached) return { statusCode: 200, body: { ...cached, idempotentReplay: true } };

        let target: CoachingGuidanceRow | undefined;
        if (targetGuidanceId) {
          target = await tx.queryOne(
            `SELECT ${GUIDANCE_COLUMNS} FROM item_guidance_versions
              WHERE guidance_id = $1 AND item_id = $2`,
            [targetGuidanceId, itemId],
          ) as CoachingGuidanceRow | undefined;
          if (!target) throw coachingError(404, 'GUIDANCE_NOT_FOUND', '讲解版本不存在。');
          if (
            target.user_id !== userId ||
            target.source_kind !== 'user_personal' ||
            target.review_state === 'rejected'
          ) {
            throw coachingError(403, 'GUIDANCE_FORBIDDEN', '只能回退或恢复本人的个人讲解版本。');
          }
          if (String(target.applicable_paper_version) !== ctx.paperVersion) {
            throw coachingError(409, 'GUIDANCE_VERSION_MISMATCH', '该版本不适用于当前真题版本。');
          }
        }

        await tx.execute(
          `UPDATE item_guidance_versions
              SET is_active = FALSE
            WHERE item_id = $1 AND applicable_paper_version = $2
              AND user_id = $3 AND source_kind = 'user_personal' AND is_active = TRUE`,
          [itemId, ctx.paperVersion, userId],
        );
        if (target) {
          await tx.execute(
            `UPDATE item_guidance_versions
                SET is_active = TRUE
              WHERE guidance_id = $1 AND item_id = $2
                AND user_id = $3 AND source_kind = 'user_personal'
                AND review_state <> 'rejected'`,
            [target.guidance_id, itemId, userId],
          );
        }
        const rows = await loadVisibleGuidanceRows(tx, ctx);
        const active = activeGuidanceView(ctx, rows);
        const body = { ok: true, active };
        await storeActionResult(tx, {
          actionId: scopedKey,
          rawActionId: d.actionId,
          endpoint: 'coaching_guidance_rollback',
          attemptId: d.attemptId,
          resourceKey: itemId,
          statusCode: 200,
          body,
          requestHash,
        });
        return { statusCode: 200, body };
      });
      return reply.code(result.statusCode).send(result.body);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { guidanceId: string } }>('/api/coaching/guidance/:guidanceId/feedback', async (req, reply) => {
    const parsed = feedbackBodySchema.strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const { guidanceId } = req.params;
    const d = parsed.data;
    try {
      const result = await db.withTransaction(async (tx) => {
        const guidance = await tx.queryOne(
          `SELECT ${GUIDANCE_COLUMNS} FROM item_guidance_versions WHERE guidance_id = $1`,
          [guidanceId],
        ) as CoachingGuidanceRow | undefined;
        if (!guidance) throw coachingError(404, 'GUIDANCE_NOT_FOUND', '讲解版本不存在。');
        const ctx = await loadCoachingContext(tx, {
          attemptId: d.attemptId,
          itemId: String(guidance.item_id),
          userId,
          lockAttempt: true,
        });
        const versionMatches = String(guidance.applicable_paper_version) === ctx.paperVersion;
        const visible =
          versionMatches &&
          ((guidance.user_id === null &&
            guidance.source_kind === 'official_human_reviewed' &&
            guidance.review_state === 'reviewed') ||
            (guidance.user_id === null &&
              guidance.source_kind === 'system_authored_unreviewed' &&
              guidance.review_state === 'unreviewed') ||
            (guidance.user_id === userId &&
              guidance.source_kind === 'user_personal' &&
              guidance.review_state === 'unreviewed'));
        if (!visible) throw coachingError(403, 'GUIDANCE_FORBIDDEN', '无权评价该讲解版本。');
        if (!ctx.unlocked) throw coachingError(403, 'ITEM_NOT_UNLOCKED', '完成核对或揭晓后才可评价讲解。');

        const requestHash = hashPayload({ helpful: d.helpful, reason: d.reason ?? null });
        const scopedKey = buildScopedActionKey('coaching_guidance_feedback', d.attemptId, guidanceId, d.actionId);
        const cached = await readCachedAction(tx, scopedKey, requestHash);
        if (cached) return { statusCode: 200, body: { ...cached, idempotentReplay: true } };

        const feedbackId = `evt-gf-${hashPayload({ userId, attemptId: d.attemptId, guidanceId, actionId: d.actionId }).slice(0, 24)}`;
        const now = new Date().toISOString();
        await tx.execute(
          `INSERT INTO learning_events
             (event_id, user_id, attempt_id, material_fingerprint, skill_id, event_type,
              source_kind, supersedes_event_id, payload_json, created_at)
           VALUES ($1, $2, $3, $4, 'coaching.guidance_feedback', 'guidance_feedback',
                   'user_self_report', NULL, $5, $6)
           ON CONFLICT (event_id) DO NOTHING`,
          [
            feedbackId,
            userId,
            d.attemptId,
            `guidance:${guidanceId}`,
            JSON.stringify({
              guidanceId,
              itemId: String(guidance.item_id),
              sourceKind: String(guidance.source_kind),
              reviewState: String(guidance.review_state),
              helpful: d.helpful,
              reason: d.reason ?? null,
            }),
            now,
          ],
        );
        const body = { ok: true, feedbackId, guidanceId, helpful: d.helpful };
        await storeActionResult(tx, {
          actionId: scopedKey,
          rawActionId: d.actionId,
          endpoint: 'coaching_guidance_feedback',
          attemptId: d.attemptId,
          resourceKey: guidanceId,
          statusCode: 201,
          body,
          requestHash,
        });
        return { statusCode: 201, body };
      });
      return reply.code(result.statusCode).send(result.body);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Params: { itemId: string }; Querystring: { attemptId?: string } }>(
    '/api/coaching/items/:itemId/guidance/effect',
    async (req, reply) => {
    const userId = requireUserId(req);
    const { itemId } = req.params;
    const attemptId = req.query?.attemptId;
    if (!attemptId) return reply.code(400).send({ error: 'INVALID_BODY', message: '缺少 attemptId。' });
    try {
      const ctx = await loadCoachingContext(db, { attemptId, itemId, userId });
      if (!ctx.unlocked) {
        throw coachingError(403, 'ITEM_NOT_UNLOCKED', '完成核对或揭晓后才可查看效果评估。');
      }
      const personalRow = await db.queryOne(
        `SELECT ${GUIDANCE_COLUMNS} FROM item_guidance_versions
          WHERE item_id = $1 AND user_id = $2 AND source_kind = 'user_personal'
            AND applicable_paper_version = $3
            AND review_state = 'unreviewed'
          ORDER BY is_active DESC, created_at DESC, guidance_id DESC
          LIMIT 1`,
        [itemId, userId, ctx.paperVersion],
      ) as CoachingGuidanceRow | undefined;
      if (!personalRow) {
        return {
          status: 'insufficient_sample',
          guidanceId: null,
          skillId: ctx.skillId,
          pre: { independentCorrect: 0, independentTotal: 0 },
          post: { independentCorrect: 0, independentTotal: 0 },
          rateDelta: null,
          note: '尚未保存个人讲解版本，暂无可评估的干预。',
        };
      }
      const interventionMs = Date.parse(toIsoString(personalRow.created_at));
      const events = await db.query(
        `SELECT event_id, event_type, material_fingerprint, payload_json, created_at
           FROM learning_events
          WHERE user_id = $1 AND skill_id = $2 AND source_kind = 'observed_fact'
            AND event_type IN ('question_checked', 'listening_segment_checked')
          ORDER BY created_at ASC, event_id ASC`,
        [userId, ctx.skillId],
      ) as Array<{
        event_id: string;
        event_type: string;
        material_fingerprint: string;
        payload_json: string;
        created_at: string;
      }>;
      const currentKeys = new Set(ctx.currentMaterialKeys);
      const seenMaterials = new Set<string>();
      let preCorrect = 0;
      let preTotal = 0;
      let postCorrect = 0;
      let postTotal = 0;
      for (const event of events) {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(String(event.payload_json ?? '{}')) as Record<string, unknown>;
        } catch {
          continue;
        }
        const eventMaterial = String(event.material_fingerprint);
        if (currentKeys.has(eventMaterial)) continue;
        if (seenMaterials.has(eventMaterial)) continue;
        seenMaterials.add(eventMaterial);
        let independent: boolean;
        let correct: boolean;
        if (event.event_type === 'listening_segment_checked') {
          independent = payload.firstAidType === 'none' &&
            payload.independentFirstAnswer !== null &&
            payload.independentFirstAnswer !== undefined;
          correct = payload.independentCorrect === true;
        } else {
          independent =
            payload.countedAsIndependent === true ||
            (payload.countedAsIndependent === undefined &&
              payload.firstAidType === 'none' &&
              payload.alreadyRevealed !== true);
          correct = payload.isCorrect === true;
        }
        if (!independent) continue;
        const eventMs = Date.parse(toIsoString(event.created_at));
        if (!Number.isFinite(eventMs)) continue;
        if (eventMs <= interventionMs) {
          preTotal++;
          if (correct) preCorrect++;
        } else {
          postTotal++;
          if (correct) postCorrect++;
        }
      }
      const preRate = preTotal > 0 ? preCorrect / preTotal : null;
      const postRate = postTotal > 0 ? postCorrect / postTotal : null;
      const observed = preTotal > 0 && postTotal > 0;
      const rateDelta = preRate !== null && postRate !== null ? postRate - preRate : null;
      const note = observed
        ? `按同技能新材料独立首答统计（干预前 ${preTotal} 篇，干预后 ${postTotal} 篇）；干预后首答率${rateDelta !== null && rateDelta >= 0 ? '未下降' : '下降'}，样本较少时仅作参考，不以单篇复刷推断有效。`
        : '样本不足：需要干预前、干预后各有至少 1 篇同技能新材料的独立首答，复刷同篇不算新证据。';
      return {
        status: observed ? 'observed' : 'insufficient_sample',
        guidanceId: String(personalRow.guidance_id),
        skillId: ctx.skillId,
        pre: { independentCorrect: preCorrect, independentTotal: preTotal },
        post: { independentCorrect: postCorrect, independentTotal: postTotal },
        rateDelta,
        note,
      };
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
