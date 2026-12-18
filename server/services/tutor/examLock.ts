import type { DbClient } from '../../db/database.js';

/**
 * Global per-account exam lock: any in-progress exam attempt blocks AI, lookup
 * and retrieval from every device of that user until it is submitted/aborted.
 * Checked before every AI request, model step and tool execution.
 */
export async function hasInProgressExam(db: DbClient, userId: string): Promise<boolean> {
  const row = await db.queryOne<{ attempt_id: string }>(
    `SELECT attempt_id
       FROM attempts
      WHERE user_id = $1 AND mode = 'exam' AND status = 'in_progress'
      LIMIT 1`,
    [userId],
  );
  return Boolean(row);
}

export function assertExamLockedError(
  code: 'EXAM_IN_PROGRESS_LOCKED' | 'EXAM_MODE_AI_BLOCKED' | 'EXAM_MODE_VOCAB_BLOCKED',
): Error {
  const messages: Record<string, string> = {
    EXAM_IN_PROGRESS_LOCKED: '模考进行中，全账号禁止使用 AI、查词与检索。',
    EXAM_MODE_AI_BLOCKED: '仿真考场进行中，所有 AI 助教、提示与查词接口均已锁定。',
    EXAM_MODE_VOCAB_BLOCKED: '仿真考场禁止查词。',
  };
  return Object.assign(new Error(messages[code]), {
    code,
    statusCode: 403,
  });
}
