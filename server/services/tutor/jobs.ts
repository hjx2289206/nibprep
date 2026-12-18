import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';
import { handleAssetObjectDeleteJob } from '../assets/mediaAssets.js';
import {
  messageView,
  redactMessagesForAttempt,
  type MessageRow,
} from './history.js';

export type JobLane = 'gpu_serial' | 'io_embed' | 'maintenance';
export type JobStatus = 'queued' | 'running' | 'retry_wait' | 'succeeded' | 'dead' | 'cancelled';

/** Job types owned and executed by the Tutor runtime (other lanes/types belong to Search/Assets). */
export const TUTOR_JOB_TYPES: readonly string[] = [
  'session_summarize',
  'memory_decay_cleanup',
  'asset_object_delete',
];

export interface JobRow {
  job_id: number;
  queue_lane: JobLane;
  job_type: string;
  user_id: string | null;
  dedupe_key: string | null;
  status: JobStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_after: Date | string;
  lease_owner: string | null;
  lease_until: Date | string | null;
  progress_pct: number;
  payload_jsonb: Record<string, unknown>;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export async function enqueueAiJob(
  db: DbClient,
  params: {
    queueLane: JobLane;
    jobType: string;
    userId?: string | null;
    dedupeKey?: string | null;
    priority?: number;
    maxAttempts?: number;
    payload: Record<string, unknown>;
    runAfterMs?: number;
  },
): Promise<number | null> {
  const row = await db.queryOne<{ job_id: number }>(
    `INSERT INTO ai_jobs
       (queue_lane, job_type, user_id, dedupe_key, priority, max_attempts, payload_jsonb, run_after)
     VALUES (
       $1, $2, $3, $4, $5, $6, $7::jsonb,
       CASE WHEN $8::bigint IS NULL THEN NOW()
            ELSE NOW() + ($8::bigint * INTERVAL '1 millisecond') END
     )
     ON CONFLICT DO NOTHING
     RETURNING job_id`,
    [
      params.queueLane,
      params.jobType,
      params.userId ?? null,
      params.dedupeKey ?? null,
      params.priority ?? 50,
      params.maxAttempts ?? 5,
      JSON.stringify(params.payload),
      params.runAfterMs ?? null,
    ],
  );
  return row ? Number(row.job_id) : null;
}

export async function claimAiJobs(
  db: DbClient,
  params: {
    owner: string;
    lanes?: JobLane[];
    jobTypes?: string[];
    limit?: number;
    leaseMs?: number;
  },
): Promise<JobRow[]> {
  const lanes = params.lanes ?? ['maintenance'];
  const jobTypes = params.jobTypes ?? null;
  const limit = params.limit ?? 5;
  const leaseMs = params.leaseMs ?? 30_000;
  return db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE ai_jobs
          SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'retry_wait' END,
              lease_owner = NULL,
              lease_until = NULL,
              last_error = COALESCE(last_error, 'LEASE_EXPIRED'),
              updated_at = NOW()
        WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < NOW()
          AND queue_lane = ANY($1::text[])
          AND ($2::text[] IS NULL OR job_type = ANY($2::text[]))`,
      [lanes, jobTypes],
    );
    return tx.query<JobRow>(
      `WITH candidate AS (
         SELECT job_id
           FROM ai_jobs
          WHERE queue_lane = ANY($1::text[])
            AND status IN ('queued', 'retry_wait')
            AND run_after <= NOW()
            AND (lease_until IS NULL OR lease_until < NOW())
            AND ($5::text[] IS NULL OR job_type = ANY($5::text[]))
          ORDER BY priority DESC, run_after ASC, job_id ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       UPDATE ai_jobs j
          SET status = 'running',
              lease_owner = $3,
              lease_until = NOW() + ($4::bigint * INTERVAL '1 millisecond'),
              attempts = j.attempts + 1,
              updated_at = NOW()
         FROM candidate c
        WHERE j.job_id = c.job_id
       RETURNING j.*`,
      [lanes, limit, params.owner, leaseMs, jobTypes],
    );
  });
}

async function finishJobSuccess(db: DbClient, jobId: number, owner: string): Promise<void> {
  await db.execute(
    `UPDATE ai_jobs
        SET status = 'succeeded', progress_pct = 100, lease_owner = NULL, lease_until = NULL,
            last_error = NULL, updated_at = NOW()
      WHERE job_id = $1 AND lease_owner = $2 AND status = 'running'`,
    [jobId, owner],
  );
}

async function finishJobFailure(
  db: DbClient,
  jobId: number,
  owner: string,
  error: unknown,
): Promise<string> {
  const message = error instanceof Error ? error.message : String(error);
  const job = await db.queryOne<{ attempts: number; max_attempts: number }>(
    `SELECT attempts, max_attempts FROM ai_jobs
      WHERE job_id = $1 AND lease_owner = $2 AND status = 'running'`,
    [jobId, owner],
  );
  if (!job) return 'skipped';
  const dead = Number(job.attempts) >= Number(job.max_attempts);
  const status: JobStatus = dead ? 'dead' : 'retry_wait';
  const backoffMs = dead ? 0 : Math.min(300_000, Number(job.attempts) ** 2 * 5_000);
  await db.execute(
    `UPDATE ai_jobs
        SET status = $2,
            lease_owner = NULL,
            lease_until = NULL,
            last_error = $3,
            run_after = CASE WHEN $4::bigint = 0 THEN run_after
                             ELSE NOW() + ($4::bigint * INTERVAL '1 millisecond') END,
            updated_at = NOW()
      WHERE job_id = $1`,
    [jobId, status, message.slice(0, 1000), backoffMs],
  );
  return status;
}

async function handleSessionSummarize(
  db: DbClient,
  payload: Record<string, unknown>,
): Promise<{ summary: string; sessionId: string }> {
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
  if (!sessionId) throw new Error('MISSING_SESSION_ID');
  const session = await db.queryOne<{ session_id: string; user_id: string }>(
    `SELECT session_id, user_id FROM ai_sessions WHERE session_id = $1`,
    [sessionId],
  );
  if (!session) return { summary: '', sessionId };
  const rows = await db.query<MessageRow>(
    `SELECT message_id, session_id, user_id, run_id, role, content_md, reasoning_summary,
            attachments_json, scene_json, cards_json, referenced_items_json, used_memory_ids,
            provenance_kind, ai_status, model_alias, token_in, token_out, workspace_id, created_at
       FROM ai_messages
      WHERE session_id = $1
      ORDER BY created_at ASC, message_id ASC
      LIMIT 200`,
    [sessionId],
  );
  const views = await redactMessagesForAttempt(db, session.user_id, rows.map(messageView));
  if (views.some((view) => view.redacted === true)) {
    // Do not persist a partial summary built from folded answers; regenerate on a later explicit pass.
    await db.execute(
      `UPDATE ai_sessions
          SET summary_text = NULL, summary_dirty = TRUE, updated_at = NOW()
        WHERE session_id = $1`,
      [sessionId],
    );
    return { summary: '', sessionId };
  }
  const recent = views.slice(-12);
  const lines = recent.map((message) => {
    const label = message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : '提示';
    const text = String(message.contentMd ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    return `${label}: ${text}`;
  });
  const summary = lines.join('\n').slice(0, 4000);
  await db.execute(
    `UPDATE ai_sessions
        SET summary_text = $2, summary_dirty = FALSE, updated_at = NOW()
      WHERE session_id = $1`,
    [sessionId, summary || null],
  );
  return { summary, sessionId };
}

async function handleMemoryDecayCleanup(
  db: DbClient,
  payload: Record<string, unknown>,
): Promise<{ archived: number }> {
  const userId = typeof payload.userId === 'string' ? payload.userId : null;
  const result = userId
    ? await db.execute(
        `UPDATE user_memories
            SET status = 'archived', active = FALSE, updated_at = NOW()
          WHERE user_id = $1 AND status = 'active' AND source = 'ai_inferred'
            AND decay_at IS NOT NULL AND decay_at < NOW()`,
        [userId],
      )
    : await db.execute(
        `UPDATE user_memories
            SET status = 'archived', active = FALSE, updated_at = NOW()
          WHERE status = 'active' AND source = 'ai_inferred'
            AND decay_at IS NOT NULL AND decay_at < NOW()`,
      );
  return { archived: result.rowCount };
}

export async function runTutorJobsOnce(
  db: DbClient,
  params: {
    owner?: string;
    lanes?: JobLane[];
    jobTypes?: string[];
    limit?: number;
    leaseMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{
  processed: number;
  results: Array<{ jobId: number; jobType: string; status: string }>;
}> {
  const owner = params.owner ?? `tutor-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const env = params.env ?? process.env;
  const jobs = await claimAiJobs(db, {
    owner,
    lanes: params.lanes ?? ['maintenance'],
    jobTypes: params.jobTypes ?? [...TUTOR_JOB_TYPES],
    limit: params.limit ?? 5,
    leaseMs: params.leaseMs ?? 30_000,
  });
  const results: Array<{ jobId: number; jobType: string; status: string }> = [];
  for (const job of jobs) {
    try {
      if (job.job_type === 'session_summarize') {
        await handleSessionSummarize(db, job.payload_jsonb ?? {});
      } else if (job.job_type === 'memory_decay_cleanup') {
        await handleMemoryDecayCleanup(db, job.payload_jsonb ?? {});
      } else if (job.job_type === 'asset_object_delete') {
        await handleAssetObjectDeleteJob(db, job, { env });
      } else {
        throw new Error(`UNKNOWN_JOB_TYPE:${job.job_type}`);
      }
      await finishJobSuccess(db, Number(job.job_id), owner);
      results.push({ jobId: Number(job.job_id), jobType: job.job_type, status: 'succeeded' });
    } catch (error) {
      const status = await finishJobFailure(db, Number(job.job_id), owner, error);
      results.push({ jobId: Number(job.job_id), jobType: job.job_type, status });
    }
  }
  return { processed: results.length, results };
}
