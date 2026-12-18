import type { DbClient } from '../../db/database.js';
import { SearchError, type SearchDocumentRecord } from './types.js';

export interface SearchAccessContext {
  userId: string;
  attemptId: string | null;
  attemptPaperId: string | null;
  unlockedItemIds: Set<string>;
  lockedAt: string;
}

export async function assertSearchNotExamLocked(db: DbClient, userId: string): Promise<void> {
  const locked = await db.queryOne(
    `SELECT attempt_id FROM attempts
      WHERE user_id = $1 AND mode = 'exam' AND status = 'in_progress'
      LIMIT 1`,
    [userId],
  );
  if (locked) {
    throw new SearchError(
      'EXAM_IN_PROGRESS_LOCKED',
      403,
      '仿真考场进行中，同账号所有设备均禁止 AI 检索、查词与提示。',
    );
  }
}

/**
 * Resolves the live authorization boundary for a search request:
 * ownership of the user/attempt, whole-account exam lock, and the exact items
 * whose answers/explanations have been unlocked in the bound attempt.
 */
export async function resolveSearchAccess(
  db: DbClient,
  userId: string,
  attemptId?: string,
): Promise<SearchAccessContext> {
  if (!userId || !userId.trim()) {
    throw new SearchError('AUTH_REQUIRED', 401, 'Authentication required');
  }
  const user = await db.queryOne<{ user_id: string }>(
    'SELECT user_id FROM users WHERE user_id = $1',
    [userId],
  );
  if (!user) {
    throw new SearchError('AUTH_REQUIRED', 401, 'Unknown user');
  }

  await assertSearchNotExamLocked(db, userId);

  let attemptPaperId: string | null = null;
  let attemptStatus: string | null = null;
  const unlockedItemIds = new Set<string>();

  if (attemptId) {
    const attempt = await db.queryOne<{
      attempt_id: string;
      user_id: string;
      paper_id: string;
      mode: string;
      status: string;
    }>(
      `SELECT attempt_id, user_id, paper_id, mode, status
         FROM attempts
        WHERE attempt_id = $1 AND user_id = $2`,
      [attemptId, userId],
    );
    if (!attempt) {
      throw new SearchError('ATTEMPT_NOT_FOUND', 404, 'Attempt not found');
    }
    if (attempt.mode === 'exam' && attempt.status === 'in_progress') {
      throw new SearchError(
        'EXAM_IN_PROGRESS_LOCKED',
        403,
        '仿真考场进行中，同账号所有设备均禁止 AI 检索、查词与提示。',
      );
    }
    attemptPaperId = String(attempt.paper_id);
    attemptStatus = String(attempt.status);

    if (attemptStatus === 'submitted') {
      const rows = await db.query<{ item_id: string }>(
        'SELECT item_id FROM items WHERE paper_id = $1',
        [attemptPaperId],
      );
      for (const row of rows) unlockedItemIds.add(String(row.item_id));
    }

    const stateRows = await db.query<{ item_id: string }>(
      `SELECT DISTINCT s.item_id
         FROM attempt_item_states s
         JOIN attempts a ON a.attempt_id = s.attempt_id
        WHERE s.attempt_id = $1
          AND a.user_id = $2
          AND (
            (s.checked_at IS NOT NULL AND s.checked_at <> '')
            OR (s.revealed_at IS NOT NULL AND s.revealed_at <> '')
          )
        UNION
       SELECT DISTINCT i.item_id
         FROM segment_attempts sa
         JOIN attempts a ON a.attempt_id = sa.attempt_id
         JOIN items i ON i.segment_id = sa.segment_id AND i.paper_id = a.paper_id
        WHERE sa.attempt_id = $1
          AND a.user_id = $2
          AND sa.checked_at IS NOT NULL
          AND sa.checked_at <> ''`,
      [attemptId, userId],
    );
    for (const row of stateRows) unlockedItemIds.add(String(row.item_id));
  }

  return {
    userId,
    attemptId: attemptId ?? null,
    attemptPaperId,
    unlockedItemIds,
    lockedAt: new Date().toISOString(),
  };
}

export function isDocumentAuthorized(doc: SearchDocumentRecord, access: SearchAccessContext): boolean {
  if (doc.domain === 'public') {
    if (doc.chunkRole === 'guidance_answer') {
      return Boolean(doc.itemId && access.unlockedItemIds.has(doc.itemId));
    }
    return true;
  }
  if (!doc.ownerUserId || doc.ownerUserId !== access.userId) return false;
  if (doc.deletedAt) return false;
  if (doc.expiresAt && Date.parse(doc.expiresAt) <= Date.now()) return false;
  return true;
}
