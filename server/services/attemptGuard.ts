import { currentUserId } from '../auth/identity.js';
import type { DbClient } from '../db/database.js';
import {
  ALL_LISTENING_FIXTURES,
  ALL_READING_FIXTURES,
  type ListeningFixtureSegment,
  type ListeningQuestionSpec,
  type ReadingFixtureMaterial,
  type ReadingFixtureQuestion,
} from '../../shared/demo/regressionFixtures.js';
import {
  FIXTURE_CET_ESSAY,
  FIXTURE_PARAGRAPH_ORDER,
  FIXTURE_WORD_BANK,
  FIXTURE_WRITING_BRIDGE,
} from '../../shared/demo/day3Fixtures.js';
import { availableForPractice, loadOfficialListeningSegment } from './officialPaperLoader.js';

export type GuardResult<T> =
  | { ok: true; value: T }
  | { ok: false; statusCode: number; body: Record<string, unknown> };

export interface AttemptRecord {
  attempt_id: string;
  user_id: string;
  paper_id: string;
  paper_version: string;
  exam: string;
  mode: 'practice' | 'exam';
  status: 'in_progress' | 'submitted' | 'aborted';
  frozen_snapshot_json?: string | null;
}

export async function loadAttempt(db: DbClient, attemptId: string): Promise<GuardResult<AttemptRecord>> {
  const row = await db.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND user_id = $2 FOR UPDATE`, [attemptId, currentUserId()]) as
    | AttemptRecord
    | undefined;
  if (!row) {
    return { ok: false, statusCode: 404, body: { error: 'ATTEMPT_NOT_FOUND', attemptId } };
  }
  return { ok: true, value: row };
}

/**
 * Verifies attempt exists AND owns the given listening segment (prevents cross-material access).
 */
export async function assertAttemptOwnsSegment(
  db: DbClient,
  attemptId: string,
  segmentId: string,
  options?: { disallowExamMode?: boolean; examErrorCode?: string },
): Promise<GuardResult<{ attempt: AttemptRecord; segment: ListeningFixtureSegment }>> {
  const attRes = await loadAttempt(db, attemptId);
  if (!attRes.ok) return attRes;
  const attempt = attRes.value;

  if (options?.disallowExamMode && attempt.mode === 'exam') {
    return {
      ok: false,
      statusCode: 403,
      body: {
        error: options.examErrorCode ?? 'EXAM_MODE_FORBIDDEN',
        message: '仿真考场中禁止使用教学辅助或分段复盘操作。',
      },
    };
  }

  const segment =
    ALL_LISTENING_FIXTURES.find((s) => s.segmentId === segmentId) ??
    await loadOfficialListeningSegment(db, attempt.paper_id, segmentId, {
      allowAutoAlignedPractice: attempt.mode === 'practice',
    });
  if (!segment) {
    if (await db.queryOne('SELECT 1 FROM listening_segments WHERE paper_id=$1 AND segment_id=$2', [attempt.paper_id, segmentId])) {
      return { ok:false, statusCode:403, body:{ error:'SEGMENT_NOT_PUBLISHABLE', message:'本段尚未完成听校，请在转录工作台核对。' } };
    }
    return { ok: false, statusCode: 404, body: { error: 'SEGMENT_NOT_FOUND', segmentId } };
  }

  if (segment.paperId !== attempt.paper_id) {
    return {
      ok: false,
      statusCode: 400,
      body: {
        error: 'CROSS_MATERIAL_MISMATCH',
        message: `禁止跨材料操作：会话 ${attemptId} 属于 ${attempt.paper_id}，不包含听力段 ${segmentId}（属于 ${segment.paperId}）。`,
      },
    };
  }

  return { ok: true, value: { attempt, segment } };
}

export function assertSegmentOwnsQuestion(
  segment: ListeningFixtureSegment,
  itemId: string,
): GuardResult<ListeningQuestionSpec> {
  const q = segment.questions.find((it) => it.itemId === itemId);
  if (!q) {
    return {
      ok: false,
      statusCode: 400,
      body: {
        error: 'QUESTION_NOT_IN_SEGMENT',
        message: `题目 ${itemId} 不属于听力段 ${segment.segmentId}。`,
      },
    };
  }
  return { ok: true, value: q };
}

/**
 * Verifies attempt owns itemId (for reading fixtures, listening fixtures, or official 2025 papers).
 */
export async function assertAttemptOwnsItem(
  db: DbClient,
  attemptId: string,
  itemId: string,
): Promise<GuardResult<{
  attempt: AttemptRecord;
  kind: 'reading' | 'listening' | 'official';
  readingFixture?: ReadingFixtureMaterial;
  readingQuestion?: ReadingFixtureQuestion;
  listeningSegment?: ListeningFixtureSegment;
  listeningQuestion?: ListeningQuestionSpec;
}>> {
  const attRes = await loadAttempt(db, attemptId);
  if (!attRes.ok) return attRes;
  const attempt = attRes.value;

  const reading = ALL_READING_FIXTURES.find((f) => f.paperId === attempt.paper_id);
  if (reading) {
    const q = reading.questions.find((it) => it.itemId === itemId);
    if (!q) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          error: 'ITEM_NOT_IN_ATTEMPT',
          message: `题目 ${itemId} 不属于当前会话试卷 ${attempt.paper_id}。`,
        },
      };
    }
    return { ok: true, value: { attempt, kind: 'reading', readingFixture: reading, readingQuestion: q } };
  }

  const listening = ALL_LISTENING_FIXTURES.find((s) => s.paperId === attempt.paper_id);
  if (listening) {
    const q = listening.questions.find((it) => it.itemId === itemId);
    if (!q) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          error: 'ITEM_NOT_IN_ATTEMPT',
          message: `题目 ${itemId} 不属于当前会话听力段 ${listening.segmentId}。`,
        },
      };
    }
    return {
      ok: true,
      value: { attempt, kind: 'listening', listeningSegment: listening, listeningQuestion: q },
    };
  }

  if (attempt.paper_id === FIXTURE_WRITING_BRIDGE.paperId && itemId === FIXTURE_WRITING_BRIDGE.itemId) {
    return { ok: true, value: { attempt, kind: 'official' } };
  }
  if (attempt.paper_id === FIXTURE_CET_ESSAY.paperId && itemId === FIXTURE_CET_ESSAY.itemId) {
    return { ok: true, value: { attempt, kind: 'official' } };
  }
  if (
    attempt.paper_id === FIXTURE_WORD_BANK.paperId &&
    FIXTURE_WORD_BANK.blanks.some((b) => b.id === itemId)
  ) {
    return { ok: true, value: { attempt, kind: 'official' } };
  }
  if (
    attempt.paper_id === FIXTURE_PARAGRAPH_ORDER.paperId &&
    FIXTURE_PARAGRAPH_ORDER.movableSlots.some((s) => s.slotId === itemId)
  ) {
    return { ok: true, value: { attempt, kind: 'official' } };
  }

  const dbItem = await db.queryOne(`SELECT * FROM items WHERE paper_id = $1 AND item_id = $2`, [attempt.paper_id, itemId]) as { segment_id: string | null } | undefined;
  if (dbItem?.segment_id) {
    const owned = await assertAttemptOwnsSegment(db, attemptId, dbItem.segment_id, { disallowExamMode: true });
    if (!owned.ok) return owned;
    return { ok:true, value:{attempt, kind:'listening', listeningSegment:owned.value.segment} };
  }
  if (!dbItem) {
    return {
      ok: false,
      statusCode: 400,
      body: {
        error: 'ITEM_NOT_IN_ATTEMPT',
        message: `题目 ${itemId} 不属于试卷 ${attempt.paper_id}。`,
      },
    };
  }
  if (!availableForPractice(dbItem)) {
    return { ok: false, statusCode: 403, body: { error: 'ITEM_NOT_PUBLISHABLE', message: '该题尚未通过审核。' } };
  }
  return { ok: true, value: { attempt, kind: 'official' } };
}

/**
 * Blocks PATCH /draft once an item or its parent listening segment has been checked/frozen.
 * Post-check edits must go through POST /attempts/:id/questions/:qid/revisions.
 */
export async function assertItemEditableForDraft(
  db: DbClient,
  attempt: AttemptRecord,
  itemId: string,
  listeningSegmentId?: string,
): Promise<GuardResult<true>> {
  if (attempt.status === 'submitted') {
    return {
      ok: false,
      statusCode: 409,
      body: {
        error: 'ATTEMPT_ALREADY_SUBMITTED',
        message: '答卷已交卷冻结，禁止修改原稿；请使用独立订正接口。',
      },
    };
  }

  const itemState = await db.queryOne(`SELECT checked_at FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attempt.attempt_id, itemId]) as { checked_at: string | null } | undefined;
  if (itemState?.checked_at) {
    return {
      ok: false,
      statusCode: 409,
      body: {
        error: 'ITEM_OR_SEGMENT_ALREADY_CHECKED',
        message: '本题已核对冻结，禁止 PATCH 修改原答案；请调用独立订正接口记录订正。',
      },
    };
  }

  if (listeningSegmentId) {
    const segState = await db.queryOne(`SELECT checked_at FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`, [attempt.attempt_id, listeningSegmentId]) as { checked_at: string | null } | undefined;
    if (segState?.checked_at) {
      return {
        ok: false,
        statusCode: 409,
        body: {
          error: 'ITEM_OR_SEGMENT_ALREADY_CHECKED',
          message: '本听力段已提交冻结，禁止 PATCH 修改原答案；请调用独立订正接口记录订正。',
        },
      };
    }
  }

  return { ok: true, value: true };
}
