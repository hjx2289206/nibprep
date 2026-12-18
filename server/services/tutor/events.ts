import type { DbClient } from '../../db/database.js';

export type RunStatus =
  | 'queued'
  | 'streaming'
  | 'waiting_approval'
  | 'waiting_client_action'
  | 'completed'
  | 'cancelled'
  | 'interrupted_resumable'
  | 'quota_stopped'
  | 'failed';

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  'queued',
  'streaming',
  'waiting_approval',
  'waiting_client_action',
];

export function isActiveRunStatus(status: string): boolean {
  return (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);
}

export interface RunRow {
  run_id: string;
  session_id: string;
  user_id: string;
  device_id: string | null;
  page_instance_id: string | null;
  route_epoch: number;
  status: RunStatus;
  max_steps: number;
  steps_used: number;
  max_tool_calls: number;
  tool_calls_used: number;
  max_output_tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  model_alias: string;
  last_event_seq: number;
  detach_deadline_at: Date | string | null;
  error_code: string | null;
  cancel_reason: string | null;
  client_context_json: Record<string, unknown>;
  client_request_id: string | null;
  assistant_message_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface RunEventRow {
  event_id: number;
  run_id: string;
  seq: number;
  event_type: string;
  idempotency_key: string | null;
  payload_jsonb: Record<string, unknown>;
  created_at: Date | string;
}

export async function appendRunEvent(
  db: DbClient,
  input: {
    runId: string;
    eventType: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  },
): Promise<{ seq: number; deduped: boolean }> {
  return db.withTransaction(async (tx) => {
    const run = await tx.queryOne<{ last_event_seq: number; status: RunStatus }>(
      `SELECT last_event_seq, status FROM ai_runs WHERE run_id = $1 FOR UPDATE`,
      [input.runId],
    );
    if (!run) {
      throw Object.assign(new Error('AI run not found'), { statusCode: 404, code: 'RUN_NOT_FOUND' });
    }
    if (!isActiveRunStatus(run.status)) {
      return { seq: Number(run.last_event_seq), deduped: true };
    }
    if (input.idempotencyKey) {
      const existing = await tx.queryOne<{ seq: number }>(
        `SELECT seq FROM ai_run_events WHERE run_id = $1 AND idempotency_key = $2`,
        [input.runId, input.idempotencyKey],
      );
      if (existing) return { seq: Number(existing.seq), deduped: true };
    }
    const seq = Number(run.last_event_seq) + 1;
    const payload = { runId: input.runId, ...input.payload };
    await tx.execute(
      `UPDATE ai_runs SET last_event_seq = $2, updated_at = NOW() WHERE run_id = $1`,
      [input.runId, seq],
    );
    await tx.execute(
      `INSERT INTO ai_run_events (run_id, seq, event_type, idempotency_key, payload_jsonb)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        input.runId,
        seq,
        input.eventType,
        input.idempotencyKey ?? null,
        JSON.stringify(payload),
      ],
    );
    return { seq, deduped: false };
  });
}

export async function listRunEvents(
  db: DbClient,
  runId: string,
  afterSeq: number,
  limit = 200,
): Promise<RunEventRow[]> {
  const rows = await db.query<RunEventRow>(
    `SELECT event_id, run_id, seq, event_type, idempotency_key, payload_jsonb, created_at
       FROM ai_run_events
      WHERE run_id = $1 AND seq > $2
      ORDER BY seq ASC
      LIMIT $3`,
    [runId, afterSeq, limit],
  );
  return rows;
}

export async function getOwnedRun(
  db: DbClient,
  runId: string,
  userId: string,
): Promise<RunRow | undefined> {
  return db.queryOne<RunRow>(
    `SELECT * FROM ai_runs WHERE run_id = $1 AND user_id = $2`,
    [runId, userId],
  );
}

export interface FinalizeRunResult {
  finalized: boolean;
  status: RunStatus;
  errorCode: string | null;
  cancelReason: string | null;
  seq: number;
}

/**
 * Atomically transitions an active run to a terminal state and appends its
 * single `run_finished` event under the run row lock. If the run is already
 * terminal (e.g. user cancelled), the existing terminal state is preserved.
 */
export async function finalizeRun(
  db: DbClient,
  input: {
    runId: string;
    status: Exclude<RunStatus, 'queued' | 'streaming' | 'waiting_approval' | 'waiting_client_action'>;
    errorCode?: string | null;
    cancelReason?: string | null;
    payload?: Record<string, unknown>;
  },
): Promise<FinalizeRunResult> {
  return db.withTransaction(async (tx) => {
    const run = await tx.queryOne<{
      status: RunStatus;
      error_code: string | null;
      cancel_reason: string | null;
      last_event_seq: number;
    }>(
      `SELECT status, error_code, cancel_reason, last_event_seq
         FROM ai_runs WHERE run_id = $1 FOR UPDATE`,
      [input.runId],
    );
    if (!run) {
      throw Object.assign(new Error('AI run not found'), { statusCode: 404, code: 'RUN_NOT_FOUND' });
    }
    if (!isActiveRunStatus(run.status)) {
      return {
        finalized: false,
        status: run.status,
        errorCode: run.error_code,
        cancelReason: run.cancel_reason,
        seq: Number(run.last_event_seq),
      };
    }
    const existing = await tx.queryOne<{ seq: number }>(
      `SELECT seq FROM ai_run_events
        WHERE run_id = $1 AND idempotency_key = 'run_finished'`,
      [input.runId],
    );
    if (existing) {
      return {
        finalized: false,
        status: run.status,
        errorCode: run.error_code,
        cancelReason: run.cancel_reason,
        seq: Number(existing.seq),
      };
    }
    const seq = Number(run.last_event_seq) + 1;
    await tx.execute(
      `UPDATE ai_runs
          SET status = $2,
              error_code = $3,
              cancel_reason = $4,
              last_event_seq = $5,
              detach_deadline_at = NULL,
              updated_at = NOW()
        WHERE run_id = $1`,
      [
        input.runId,
        input.status,
        input.errorCode ?? null,
        input.cancelReason ?? null,
        seq,
      ],
    );
    const payload = {
      runId: input.runId,
      status: input.status,
      errorCode: input.errorCode ?? null,
      ...(input.payload ?? {}),
    };
    await tx.execute(
      `INSERT INTO ai_run_events (run_id, seq, event_type, idempotency_key, payload_jsonb)
       VALUES ($1, $2, 'run_finished', 'run_finished', $3::jsonb)`,
      [input.runId, seq, JSON.stringify(payload)],
    );
    return {
      finalized: true,
      status: input.status,
      errorCode: input.errorCode ?? null,
      cancelReason: input.cancelReason ?? null,
      seq,
    };
  });
}

export async function updateRunStatus(
  db: DbClient,
  runId: string,
  status: RunStatus,
  extra: { errorCode?: string | null; cancelReason?: string | null } = {},
): Promise<void> {
  await db.execute(
    `UPDATE ai_runs
        SET status = $2,
            error_code = CASE WHEN $3::text IS NOT NULL THEN $3::text ELSE error_code END,
            cancel_reason = CASE WHEN $4::text IS NOT NULL THEN $4::text ELSE cancel_reason END,
            updated_at = NOW()
      WHERE run_id = $1
        AND status IN ('queued', 'streaming', 'waiting_approval', 'waiting_client_action')`,
    [runId, status, extra.errorCode ?? null, extra.cancelReason ?? null],
  );
}

export async function updateRunProgress(
  db: DbClient,
  runId: string,
  patch: {
    stepsUsed?: number;
    toolCallsUsed?: number;
    promptTokens?: number;
    completionTokens?: number;
    status?: RunStatus;
  },
): Promise<void> {
  await db.execute(
      `UPDATE ai_runs
        SET steps_used = COALESCE($2, steps_used),
            tool_calls_used = COALESCE($3, tool_calls_used),
            prompt_tokens = COALESCE($4, prompt_tokens),
            completion_tokens = COALESCE($5, completion_tokens),
            status = CASE
              WHEN status IN ('queued', 'streaming', 'waiting_approval', 'waiting_client_action')
                THEN COALESCE($6, status)
              ELSE status
            END,
            updated_at = NOW()
      WHERE run_id = $1`,
    [
      runId,
      patch.stepsUsed ?? null,
      patch.toolCallsUsed ?? null,
      patch.promptTokens ?? null,
      patch.completionTokens ?? null,
      patch.status ?? null,
    ],
  );
}

export function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
  }
  return null;
}
