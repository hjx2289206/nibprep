import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';
import { toIso } from './events.js';
import { enqueueAiJob } from './jobs.js';

export const MEMORY_CATEGORIES = [
  'preference',
  'goal',
  'weakness',
  'recurring_error',
  'mastery',
  'vocab_grammar_note',
  'uploaded_note_ref',
] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MEMORY_SOURCES = ['user_explicit', 'observed_event', 'ai_inferred'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export interface MemoryRow {
  memory_id: string;
  user_id: string;
  category: MemoryCategory;
  statement: string;
  confidence: number;
  source: MemorySource;
  evidence_refs_json: unknown;
  status: string;
  hit_count: number;
  last_confirmed_at: Date | string | null;
  decay_at: Date | string | null;
  active: boolean;
  deleted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MemoryView {
  memoryId: string;
  category: MemoryCategory;
  statement: string;
  confidence: number;
  source: MemorySource;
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

function parseArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function memoryView(row: MemoryRow): MemoryView {
  return {
    memoryId: row.memory_id,
    category: row.category,
    statement: row.statement,
    confidence: Number(row.confidence),
    source: row.source,
    evidenceRefs: parseArray(row.evidence_refs_json),
    status: row.status,
    hitCount: Number(row.hit_count ?? 0),
    lastConfirmedAt: toIso(row.last_confirmed_at),
    decayAt: toIso(row.decay_at),
    active: Boolean(row.active),
    deletedAt: toIso(row.deleted_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

const MEMORY_CACHE_LIMIT = 500;
const promptMemoryCache = new Map<string, { epoch: string; memories: MemoryView[] }>();

export function invalidateMemoryCache(userId?: string): void {
  if (!userId) {
    promptMemoryCache.clear();
    return;
  }
  promptMemoryCache.delete(userId);
}

export function extractExplicitMemory(text: string): { statement: string; category: MemoryCategory } | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return null;
  if (/[?？]$/u.test(trimmed)) return null;
  const match = /^(?:请)?记住\s*[:：,，]?\s*(.+)$/su.exec(trimmed);
  if (!match) return null;
  const statement = match[1].trim().replace(/[。.!！?？]+$/u, '').slice(0, 500);
  if (statement.length < 2) return null;
  if (/^(吗|么|什么|是否|怎么|如何)/u.test(statement)) return null;
  return { statement, category: 'preference' };
}

export interface CreateMemoryInput {
  category: MemoryCategory;
  statement: string;
  source?: MemorySource;
  confidence?: number;
  evidenceRefs?: unknown[];
  decayAt?: string | null;
}

export async function listMemories(
  db: DbClient,
  userId: string,
  options: { status?: string } = {},
): Promise<MemoryView[]> {
  const status = options.status && options.status !== 'all' ? options.status : null;
  const rows = status
    ? await db.query<MemoryRow>(
        `SELECT * FROM user_memories
          WHERE user_id = $1 AND deleted_at IS NULL AND status = $2
          ORDER BY updated_at DESC, memory_id ASC`,
        [userId, status],
      )
    : await db.query<MemoryRow>(
        `SELECT * FROM user_memories
          WHERE user_id = $1 AND deleted_at IS NULL
          ORDER BY (status = 'active') DESC, updated_at DESC, memory_id ASC`,
        [userId],
      );
  return rows.map(memoryView);
}

export async function createMemory(
  db: DbClient,
  userId: string,
  input: CreateMemoryInput,
): Promise<{ memory: MemoryView; deduplicated: boolean }> {
  const category = input.category;
  if (!MEMORY_CATEGORIES.includes(category)) {
    throw Object.assign(new Error('无效的记忆分类'), { statusCode: 400, code: 'INVALID_MEMORY_CATEGORY' });
  }
  const statement = input.statement.trim();
  if (statement.length < 1 || statement.length > 500) {
    throw Object.assign(new Error('记忆内容需为 1-500 字'), { statusCode: 400, code: 'INVALID_MEMORY_STATEMENT' });
  }

  const rejected = await db.queryOne<{ memory_id: string }>(
    `SELECT memory_id FROM user_memories
      WHERE user_id = $1 AND status = 'rejected' AND lower(trim(statement)) = lower($2)
      LIMIT 1`,
    [userId, statement],
  );
  if (rejected) {
    throw Object.assign(new Error('该记忆已被用户驳回，不能再次生成。'), {
      statusCode: 409,
      code: 'MEMORY_REJECTED_DUPLICATE',
    });
  }

  const source: MemorySource = input.source ?? 'user_explicit';
  if (!MEMORY_SOURCES.includes(source)) {
    throw Object.assign(new Error('无效的记忆来源'), { statusCode: 400, code: 'INVALID_MEMORY_SOURCE' });
  }

  const existing = await db.queryOne<MemoryRow>(
    `SELECT * FROM user_memories
      WHERE user_id = $1 AND status = 'active' AND deleted_at IS NULL
        AND lower(trim(statement)) = lower($2)
      LIMIT 1`,
    [userId, statement],
  );
  if (existing) {
    if (existing.source === 'ai_inferred') {
      await enqueueAiJob(db, {
        queueLane: 'maintenance',
        jobType: 'memory_decay_cleanup',
        userId,
        dedupeKey: `memory_decay_cleanup:${userId}`,
        payload: { userId },
      }).catch(() => null);
    }
    const updated = await db.queryOne<MemoryRow>(
      `UPDATE user_memories
          SET confidence = GREATEST(confidence, $2),
              last_confirmed_at = NOW(),
              updated_at = NOW()
        WHERE memory_id = $1
        RETURNING *`,
      [existing.memory_id, Math.min(1, Math.max(0, input.confidence ?? Number(existing.confidence)))],
    );
    invalidateMemoryCache(userId);
    return { memory: memoryView(updated ?? existing), deduplicated: true };
  }

  const rawConfidence = input.confidence ?? (source === 'user_explicit' ? 0.8 : 0.5);
  let confidence = Math.min(1, Math.max(0, rawConfidence));
  if (source === 'ai_inferred') confidence = Math.min(0.6, confidence);
  const decayAt =
    input.decayAt !== undefined
      ? input.decayAt
      : source === 'ai_inferred'
        ? new Date(Date.now() + 30 * 86_400_000).toISOString()
        : null;
  const memoryId = `mem_${crypto.randomUUID()}`;
  const refs = Array.isArray(input.evidenceRefs) ? input.evidenceRefs.slice(0, 20) : [];

  const inserted = await db.queryOne<MemoryRow>(
    `INSERT INTO user_memories
       (memory_id, user_id, category, statement, confidence, source, evidence_refs_json,
        status, active, last_confirmed_at, decay_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'active', TRUE, NOW(), $8)
     RETURNING *`,
    [
      memoryId,
      userId,
      category,
      statement,
      confidence,
      source,
      JSON.stringify(refs),
      decayAt,
    ],
  );
  if (source === 'ai_inferred') {
    // Schedule automatic decay through the Tutor maintenance job queue.
    await enqueueAiJob(db, {
      queueLane: 'maintenance',
      jobType: 'memory_decay_cleanup',
      userId,
      dedupeKey: `memory_decay_cleanup:${userId}`,
      payload: { userId },
      runAfterMs: decayAt ? Math.max(0, Date.parse(decayAt) - Date.now()) : 0,
    }).catch(() => null);
  }
  invalidateMemoryCache(userId);
  return { memory: memoryView(inserted!), deduplicated: false };
}

export interface PatchMemoryInput {
  category?: MemoryCategory;
  statement?: string;
  status?: 'active' | 'rejected' | 'archived';
  confidence?: number;
  decayAt?: string | null;
  evidenceRefs?: unknown[];
}

export async function updateMemory(
  db: DbClient,
  userId: string,
  memoryId: string,
  patch: PatchMemoryInput,
): Promise<MemoryView | null> {
  const existing = await db.queryOne<MemoryRow>(
    `SELECT * FROM user_memories WHERE memory_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    [memoryId, userId],
  );
  if (!existing) return null;

  const sets: string[] = [];
  const params: unknown[] = [memoryId, userId];
  const push = (columnExpr: string, value: unknown) => {
    params.push(value);
    sets.push(`${columnExpr} = $${params.length}`);
  };

  if (patch.statement !== undefined) {
    const statement = patch.statement.trim();
    if (statement.length < 1 || statement.length > 500) {
      throw Object.assign(new Error('记忆内容需为 1-500 字'), {
        statusCode: 400,
        code: 'INVALID_MEMORY_STATEMENT',
      });
    }
    const rejected = await db.queryOne<{ memory_id: string }>(
      `SELECT memory_id FROM user_memories
        WHERE user_id = $1 AND status = 'rejected' AND memory_id <> $3
          AND lower(trim(statement)) = lower($2)
        LIMIT 1`,
      [userId, statement, memoryId],
    );
    if (rejected && patch.status !== 'active') {
      throw Object.assign(new Error('该记忆已被用户驳回，不能再次生成。'), {
        statusCode: 409,
        code: 'MEMORY_REJECTED_DUPLICATE',
      });
    }
    push('statement', statement);
  }
  if (patch.category !== undefined) {
    if (!MEMORY_CATEGORIES.includes(patch.category)) {
      throw Object.assign(new Error('无效的记忆分类'), {
        statusCode: 400,
        code: 'INVALID_MEMORY_CATEGORY',
      });
    }
    push('category', patch.category);
  }
  if (patch.status !== undefined) {
    push('status', patch.status);
    push('active', patch.status === 'active');
  }
  if (patch.confidence !== undefined) {
    const cap = existing.source === 'ai_inferred' ? 0.6 : 1;
    push('confidence', Math.min(cap, Math.max(0, patch.confidence)));
  }
  if (patch.decayAt !== undefined) {
    push('decay_at', patch.decayAt);
  }
  if (patch.evidenceRefs !== undefined) {
    params.push(JSON.stringify(Array.isArray(patch.evidenceRefs) ? patch.evidenceRefs.slice(0, 20) : []));
    sets.push(`evidence_refs_json = $${params.length}::jsonb`);
  }
  if (sets.length === 0) return memoryView(existing);

  sets.push('updated_at = NOW()');
  if (patch.status === 'active') sets.push('last_confirmed_at = NOW()');

  const updated = await db.queryOne<MemoryRow>(
    `UPDATE user_memories SET ${sets.join(', ')}
      WHERE memory_id = $1 AND user_id = $2 AND deleted_at IS NULL
      RETURNING *`,
    params,
  );
  invalidateMemoryCache(userId);
  return updated ? memoryView(updated) : null;
}

export interface MemoryDeleteCascadeResult {
  deleted: boolean;
  alreadyDeleted: boolean;
  memoryId: string;
  memoryEpoch: number | null;
  cancelledJobs: number;
  dirtiedSessions: number;
  qdrantOutboxQueued: number;
}

/**
 * Six-step memory deletion cascade inside one PG transaction:
 * 1 soft-delete + scrub, 2 memory_epoch++, 3 qdrant delete outbox, 4 cancel queued jobs,
 * 5 dirty dependent session summaries, 6 audit log.
 */
export async function deleteMemoryCascade(
  db: DbClient,
  userId: string,
  memoryId: string,
): Promise<MemoryDeleteCascadeResult | null> {
  const result = await db.withTransaction(async (tx) => {
    const row = await tx.queryOne<MemoryRow>(
      `SELECT * FROM user_memories WHERE memory_id = $1 AND user_id = $2 FOR UPDATE`,
      [memoryId, userId],
    );
    if (!row) return null;
    if (row.deleted_at) {
      return {
        deleted: false,
        alreadyDeleted: true,
        memoryId,
        memoryEpoch: null,
        cancelledJobs: 0,
        dirtiedSessions: 0,
        qdrantOutboxQueued: 0,
      };
    }

    await tx.execute(
      `UPDATE user_memories
          SET deleted_at = NOW(), statement = '[DELETED]', evidence_refs_json = '[]'::jsonb,
              active = FALSE, status = 'deleted', updated_at = NOW()
        WHERE memory_id = $1 AND user_id = $2`,
      [memoryId, userId],
    );

    const epochRow = await tx.queryOne<{ memory_epoch: number }>(
      `UPDATE users SET memory_epoch = memory_epoch + 1 WHERE user_id = $1 RETURNING memory_epoch`,
      [userId],
    );

    const pointId = `memory:${memoryId}`;
    await tx.execute(
      `INSERT INTO qdrant_outbox (collection_name, op, point_id, payload_jsonb)
       VALUES ('inkprep_private_v1', 'delete_point', $1, $2::jsonb)`,
      [
        pointId,
        JSON.stringify({ user_id: userId, memory_id: memoryId, kind: 'memory' }),
      ],
    );

    const cancelled = await tx.execute(
      `UPDATE ai_jobs
          SET status = 'cancelled', updated_at = NOW()
        WHERE status IN ('queued', 'retry_wait')
          AND payload_jsonb->>'source_memory_id' = $1`,
      [memoryId],
    );

    const dirtied = await tx.execute(
      `UPDATE ai_sessions
          SET summary_dirty = TRUE, summary_text = NULL, updated_at = NOW()
        WHERE user_id = $1
          AND EXISTS (
            SELECT 1 FROM ai_messages m
             WHERE m.session_id = ai_sessions.session_id
               AND $2::text = ANY(m.used_memory_ids)
          )`,
      [userId, memoryId],
    );

    const memoryEpoch = Number(epochRow?.memory_epoch ?? 0);
    await tx.execute(
      `INSERT INTO audit_logs
         (actor_user_id, action, target_type, target_id, before_jsonb, metadata_jsonb)
       VALUES ($1, 'memory_deleted', 'user_memory', $2, $3::jsonb, $4::jsonb)`,
      [
        userId,
        memoryId,
        JSON.stringify({
          category: row.category,
          statement: row.statement,
          source: row.source,
          confidence: Number(row.confidence),
          status: row.status,
        }),
        JSON.stringify({
          memory_epoch: memoryEpoch,
          cancelled_jobs: cancelled.rowCount,
          dirtied_sessions: dirtied.rowCount,
          qdrant_point_id: pointId,
        }),
      ],
    );

    return {
      deleted: true,
      alreadyDeleted: false,
      memoryId,
      memoryEpoch,
      cancelledJobs: cancelled.rowCount,
      dirtiedSessions: dirtied.rowCount,
      qdrantOutboxQueued: 1,
    };
  });
  if (result) invalidateMemoryCache(userId);
  return result;
}

export async function resetMemoriesCascade(
  db: DbClient,
  userId: string,
): Promise<{
  deletedCount: number;
  memoryEpoch: number | null;
  cancelledJobs: number;
  dirtiedSessions: number;
  qdrantOutboxQueued: number;
}> {
  const result = await db.withTransaction(async (tx) => {
    const rows = await tx.query<MemoryRow>(
      `SELECT * FROM user_memories
        WHERE user_id = $1 AND deleted_at IS NULL
        FOR UPDATE`,
      [userId],
    );
    if (rows.length === 0) {
      return {
        deletedCount: 0,
        memoryEpoch: null,
        cancelledJobs: 0,
        dirtiedSessions: 0,
        qdrantOutboxQueued: 0,
      };
    }
    const ids = rows.map((row) => row.memory_id);
    await tx.execute(
      `UPDATE user_memories
          SET deleted_at = NOW(), statement = '[DELETED]', evidence_refs_json = '[]'::jsonb,
              active = FALSE, status = 'deleted', updated_at = NOW()
        WHERE user_id = $1 AND memory_id = ANY($2::text[])`,
      [userId, ids],
    );
    const epochRow = await tx.queryOne<{ memory_epoch: number }>(
      `UPDATE users SET memory_epoch = memory_epoch + 1 WHERE user_id = $1 RETURNING memory_epoch`,
      [userId],
    );
    for (const memoryId of ids) {
      await tx.execute(
        `INSERT INTO qdrant_outbox (collection_name, op, point_id, payload_jsonb)
         VALUES ('inkprep_private_v1', 'delete_point', $1, $2::jsonb)`,
        [
          `memory:${memoryId}`,
          JSON.stringify({ user_id: userId, memory_id: memoryId, kind: 'memory' }),
        ],
      );
    }
    const cancelled = await tx.execute(
      `UPDATE ai_jobs
          SET status = 'cancelled', updated_at = NOW()
        WHERE status IN ('queued', 'retry_wait')
          AND payload_jsonb->>'source_memory_id' = ANY($1::text[])`,
      [ids],
    );
    const dirtied = await tx.execute(
      `UPDATE ai_sessions
          SET summary_dirty = TRUE, summary_text = NULL, updated_at = NOW()
        WHERE user_id = $1`,
      [userId],
    );
    const memoryEpoch = Number(epochRow?.memory_epoch ?? 0);
    await tx.execute(
      `INSERT INTO audit_logs
         (actor_user_id, action, target_type, target_id, before_jsonb, metadata_jsonb)
       VALUES ($1, 'memory_reset', 'user', $2, NULL, $3::jsonb)`,
      [
        userId,
        userId,
        JSON.stringify({
          deleted_count: ids.length,
          memory_epoch: memoryEpoch,
          cancelled_jobs: cancelled.rowCount,
          dirtied_sessions: dirtied.rowCount,
        }),
      ],
    );
    return {
      deletedCount: ids.length,
      memoryEpoch,
      cancelledJobs: cancelled.rowCount,
      dirtiedSessions: dirtied.rowCount,
      qdrantOutboxQueued: ids.length,
    };
  });
  invalidateMemoryCache(userId);
  return result;
}

export async function loadPromptMemories(
  db: DbClient,
  userId: string,
): Promise<{ memoryEpoch: string; memories: MemoryView[] }> {
  const userRow = await db.queryOne<{ memory_epoch: number }>(
    `SELECT memory_epoch FROM users WHERE user_id = $1`,
    [userId],
  );
  const epoch = String(userRow?.memory_epoch ?? 0);
  const cached = promptMemoryCache.get(userId);
  if (cached && cached.epoch === epoch) {
    return { memoryEpoch: epoch, memories: cached.memories };
  }
  const rows = await db.query<MemoryRow>(
    `SELECT * FROM user_memories
      WHERE user_id = $1 AND status = 'active' AND active = TRUE AND deleted_at IS NULL
        AND (decay_at IS NULL OR decay_at > NOW())
      ORDER BY confidence DESC, updated_at DESC
      LIMIT 20`,
    [userId],
  );
  const memories = rows.map(memoryView);
  if (promptMemoryCache.size >= MEMORY_CACHE_LIMIT) {
    const oldest = promptMemoryCache.keys().next().value;
    if (oldest !== undefined) promptMemoryCache.delete(oldest);
  }
  promptMemoryCache.set(userId, { epoch, memories });
  return { memoryEpoch: epoch, memories };
}
