import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';
import {
  isVectorIndexingConfigured,
  isVectorStoreConfigured,
  loadSearchConfig,
  type SearchConfig,
} from './config.js';
import {
  cleanupExpiredSearchDocuments,
  rebuildSearchIndex,
  syncUserMemories,
} from './indexing.js';
import { computeSearchSourceSignature } from './sources.js';
import {
  processSearchOutboxBatch,
  type SearchOutboxBatchResult,
  type SearchOutboxOptions,
} from './outbox.js';
import type { SearchDomain } from './types.js';
import { parseJsonObject } from './text.js';

export type SearchJobType = 'search.rebuild' | 'search.cleanup' | 'search.sync_memory';
export type SearchJobLane = 'gpu_serial' | 'io_embed' | 'maintenance';

export interface SearchJobRow {
  job_id: number;
  queue_lane: string;
  job_type: string;
  user_id: string | null;
  dedupe_key: string | null;
  status: string;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_after: string | Date;
  lease_owner: string | null;
  lease_until: string | Date | null;
  progress_pct: number;
  payload_jsonb: Record<string, unknown> | string | null;
  last_error: string | null;
}

class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

export async function enqueueSearchJob(
  db: DbClient,
  input: {
    type: SearchJobType;
    payload?: Record<string, unknown>;
    userId?: string | null;
    dedupeKey?: string | null;
    queueLane?: SearchJobLane;
    priority?: number;
    maxAttempts?: number;
  },
): Promise<{ jobId: number; deduplicated: boolean }> {
  const lane = input.queueLane ?? 'maintenance';
  const dedupeKey = input.dedupeKey ?? null;
  const inserted = await db.queryOne<{ job_id: number }>(
    `INSERT INTO ai_jobs
       (queue_lane, job_type, user_id, dedupe_key, priority, max_attempts, payload_jsonb)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING job_id`,
    [
      lane,
      input.type,
      input.userId ?? null,
      dedupeKey,
      input.priority ?? 50,
      input.maxAttempts ?? 5,
      JSON.stringify(input.payload ?? {}),
    ],
  );
  if (inserted) return { jobId: Number(inserted.job_id), deduplicated: false };
  if (dedupeKey) {
    const existing = await db.queryOne<{ job_id: number }>(
      `SELECT job_id FROM ai_jobs
        WHERE dedupe_key = $1 AND status IN ('queued', 'running', 'retry_wait')
        ORDER BY job_id ASC LIMIT 1`,
      [dedupeKey],
    );
    if (existing) return { jobId: Number(existing.job_id), deduplicated: true };
  }
  throw new Error('SEARCH_JOB_ENQUEUE_FAILED');
}

export interface SearchJobsOptions {
  limit?: number;
  leaseMs?: number;
  maxAttempts?: number;
  owner?: string;
  config?: SearchConfig;
  signal?: AbortSignal;
  heartbeat?: boolean;
  deps?: SearchOutboxOptions['deps'];
}

export interface SearchJobsBatchResult {
  claimed: number;
  succeeded: number;
  skipped: number;
  retried: number;
  dead: number;
}

async function updateJobSuccess(db: DbClient, jobId: number, owner: string): Promise<void> {
  await db.execute(
    `UPDATE ai_jobs
        SET status = 'succeeded', progress_pct = 100, lease_owner = NULL,
            lease_until = NULL, last_error = NULL, updated_at = NOW()
      WHERE job_id = $1 AND lease_owner = $2 AND status = 'running'`,
    [jobId, owner],
  );
}

async function updateJobFailure(
  db: DbClient,
  job: SearchJobRow,
  owner: string,
  error: string,
  maxAttempts: number,
  permanent: boolean,
): Promise<'retried' | 'dead'> {
  const attempts = Number(job.attempts ?? 1);
  if (permanent || attempts >= maxAttempts) {
    await db.execute(
      `UPDATE ai_jobs
          SET status = 'dead', lease_owner = NULL, lease_until = NULL,
              last_error = $3, updated_at = NOW()
        WHERE job_id = $1 AND lease_owner = $2`,
      [job.job_id, owner, error.slice(0, 500)],
    );
    return 'dead';
  }
  const backoffSeconds = Math.min(300, Math.max(2, 2 ** Math.min(8, attempts)));
  await db.execute(
    `UPDATE ai_jobs
        SET status = 'retry_wait',
            run_after = NOW() + ($4::bigint * INTERVAL '1 second'),
            lease_owner = NULL, lease_until = NULL, last_error = $3, updated_at = NOW()
      WHERE job_id = $1 AND lease_owner = $2`,
    [job.job_id, owner, error.slice(0, 500), backoffSeconds],
  );
  return 'retried';
}

async function executeSearchJob(
  db: DbClient,
  job: SearchJobRow,
  config: SearchConfig,
): Promise<string | null> {
  const payload = parseJsonObject(job.payload_jsonb);
  if (job.job_type === 'search.rebuild') {
    if (!isVectorIndexingConfigured(config)) return 'vector_index_not_configured';
    const rawDomains = Array.isArray(payload.domains) ? payload.domains : undefined;
    const domains = rawDomains
      ? (rawDomains.filter((d): d is SearchDomain => d === 'public' || d === 'private'))
      : undefined;
    const userId = typeof payload.userId === 'string' && payload.userId.trim() ? payload.userId.trim() : undefined;
    await rebuildSearchIndex(db, {
      domains: domains && domains.length > 0 ? domains : undefined,
      userId,
      force: payload.force !== false,
      config,
    });
    return null;
  }
  if (job.job_type === 'search.cleanup') {
    if (!isVectorStoreConfigured(config)) return 'vector_store_not_configured';
    await cleanupExpiredSearchDocuments(db, { config });
    return null;
  }
  if (job.job_type === 'search.sync_memory') {
    if (!isVectorIndexingConfigured(config)) return 'vector_index_not_configured';
    const userId = typeof payload.userId === 'string' ? payload.userId.trim() : '';
    if (!userId) throw new PermanentJobError('SYNC_MEMORY_MISSING_USER_ID');
    await syncUserMemories(db, userId, {
      force: payload.force === true,
      config,
    });
    return null;
  }
  throw new PermanentJobError(`UNSUPPORTED_SEARCH_JOB: ${job.job_type}`);
}

/**
 * Claims search.* jobs from ops.ai_jobs with short transactions, lease/heartbeat,
 * timeout recovery, exponential retry and dead-lettering. No row lock is held
 * while rebuild/embedding work runs.
 */
export async function processSearchJobsBatch(
  db: DbClient,
  options: SearchJobsOptions = {},
): Promise<SearchJobsBatchResult> {
  const config = options.config ?? loadSearchConfig();
  const limit = Math.max(1, Math.min(options.limit ?? 5, 20));
  const leaseMs = options.leaseMs ?? config.jobLeaseMs;
  const maxAttempts = options.maxAttempts ?? config.jobMaxAttempts;
  const owner = options.owner ?? `search-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

  const claimed = await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE ai_jobs
          SET status = 'dead', lease_owner = NULL, lease_until = NULL,
              last_error = 'lease_expired_max_attempts', updated_at = NOW()
        WHERE job_type LIKE 'search.%'
          AND status = 'running'
          AND (lease_until IS NULL OR lease_until <= NOW())
          AND attempts >= max_attempts`,
    );
    await tx.execute(
      `UPDATE ai_jobs
          SET status = 'retry_wait', run_after = NOW(), lease_owner = NULL,
              lease_until = NULL, updated_at = NOW()
        WHERE job_type LIKE 'search.%'
          AND status = 'running'
          AND (lease_until IS NULL OR lease_until <= NOW())
          AND attempts < max_attempts`,
    );
    return tx.query<SearchJobRow>(
      `WITH candidates AS (
         SELECT job_id
           FROM ai_jobs
          WHERE job_type LIKE 'search.%'
            AND status IN ('queued', 'retry_wait')
            AND run_after <= NOW()
            AND (lease_owner IS NULL OR lease_until IS NULL OR lease_until <= NOW())
          ORDER BY priority DESC, run_after ASC, job_id ASC
          FOR UPDATE SKIP LOCKED
          LIMIT $1
       )
       UPDATE ai_jobs j
          SET status = 'running',
              attempts = j.attempts + 1,
              lease_owner = $2,
              lease_until = NOW() + ($3::bigint * INTERVAL '1 millisecond'),
              updated_at = NOW()
         FROM candidates c
        WHERE j.job_id = c.job_id
       RETURNING j.*`,
      [limit, owner, leaseMs],
    );
  });

  const result: SearchJobsBatchResult = {
    claimed: claimed.length,
    succeeded: 0,
    skipped: 0,
    retried: 0,
    dead: 0,
  };
  for (const job of claimed) {
    if (options.signal?.aborted) {
      await db
        .execute(
          `UPDATE ai_jobs
              SET status = 'retry_wait', run_after = NOW(), lease_owner = NULL,
                  lease_until = NULL, updated_at = NOW()
            WHERE job_id = $1 AND lease_owner = $2 AND status = 'running'`,
          [job.job_id, owner],
        )
        .catch(() => undefined);
      continue;
    }
    let heartbeat: NodeJS.Timeout | undefined;
    if (options.heartbeat !== false) {
      const intervalMs = Math.max(1000, Math.floor(leaseMs / 3));
      heartbeat = setInterval(() => {
        void db
          .execute(
            `UPDATE ai_jobs
                SET lease_until = NOW() + ($3::bigint * INTERVAL '1 millisecond'),
                    updated_at = NOW()
              WHERE job_id = $1 AND lease_owner = $2 AND status = 'running'`,
            [job.job_id, owner, leaseMs],
          )
          .catch(() => undefined);
      }, intervalMs);
      heartbeat.unref?.();
    }
    try {
      const skipReason = await executeSearchJob(db, job, config);
      if (skipReason) {
        await db.execute(
          `UPDATE ai_jobs
              SET status = 'succeeded', progress_pct = 0, lease_owner = NULL,
                  lease_until = NULL, last_error = $3, updated_at = NOW()
            WHERE job_id = $1 AND lease_owner = $2 AND status = 'running'`,
          [job.job_id, owner, `skipped:${skipReason}`],
        );
        result.skipped++;
      } else {
        await updateJobSuccess(db, job.job_id, owner);
        result.succeeded++;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const permanent = err instanceof PermanentJobError;
      const outcome = await updateJobFailure(db, job, owner, message, maxAttempts, permanent);
      if (outcome === 'dead') result.dead++;
      else result.retried++;
    } finally {
      clearInterval(heartbeat);
    }
  }
  return result;
}

export interface SearchWorkerState {
  lastSyncedSignature?: string;
  lastSyncCheckAtMs?: number;
}

export interface SearchSyncTickResult {
  ran: boolean;
  skippedReason?: 'vector_index_not_configured' | 'not_due' | 'unchanged' | 'disabled';
  result?: { scanned: number; upserted: number; enqueued: number; deleted: number };
  error?: string;
}

export interface SearchWorkerOptions extends SearchJobsOptions {
  intervalMs?: number;
  jobLimit?: number;
  outboxLimit?: number;
  outboxLeaseMs?: number;
  runJobs?: boolean;
  runOutbox?: boolean;
  autoSync?: boolean;
  syncIntervalMs?: number;
  state?: SearchWorkerState;
  nowMs?: () => number;
  onError?: (error: unknown) => void;
}

export interface SearchWorkerTickResult {
  jobs: SearchJobsBatchResult;
  sync: SearchSyncTickResult;
  outbox: SearchOutboxBatchResult;
}

async function maybeIncrementalSync(
  db: DbClient,
  config: SearchConfig,
  options: SearchWorkerOptions,
): Promise<SearchSyncTickResult> {
  const state = options.state ?? {};
  if (options.autoSync === false) return { ran: false, skippedReason: 'disabled' };
  if (!isVectorIndexingConfigured(config)) {
    return { ran: false, skippedReason: 'vector_index_not_configured' };
  }
  const now = (options.nowMs ?? Date.now)();
  const interval = options.syncIntervalMs ?? config.syncIntervalMs;
  const due =
    state.lastSyncCheckAtMs === undefined ||
    state.lastSyncedSignature === undefined ||
    now - state.lastSyncCheckAtMs >= interval;
  if (!due) return { ran: false, skippedReason: 'not_due' };
  const signature = await computeSearchSourceSignature(db);
  if (signature === state.lastSyncedSignature) {
    state.lastSyncCheckAtMs = now;
    return { ran: false, skippedReason: 'unchanged' };
  }
  const result = await rebuildSearchIndex(db, { force: false, config });
  state.lastSyncedSignature = signature;
  state.lastSyncCheckAtMs = now;
  return { ran: true, result };
}

export async function runSearchWorkerTick(
  db: DbClient,
  options: SearchWorkerOptions = {},
): Promise<SearchWorkerTickResult> {
  const config = options.config ?? loadSearchConfig();
  const state = options.state ?? {};
  const jobs =
    options.runJobs === false
      ? { claimed: 0, succeeded: 0, skipped: 0, retried: 0, dead: 0 }
      : await processSearchJobsBatch(db, {
          ...options,
          config,
          limit: options.jobLimit ?? options.limit,
        });
  let sync: SearchSyncTickResult;
  let syncError: unknown = null;
  try {
    sync = await maybeIncrementalSync(db, config, { ...options, state });
  } catch (err) {
    sync = { ran: false, error: err instanceof Error ? err.message : String(err) };
    syncError = err;
  }
  const outbox =
    options.runOutbox === false
      ? { claimed: 0, done: 0, retried: 0, dead: 0, skipped: 0 }
      : await processSearchOutboxBatch(db, {
          config,
          limit: options.outboxLimit,
          leaseMs: options.outboxLeaseMs,
          deps: options.deps,
          signal: options.signal,
        });
  if (syncError) throw syncError;
  return { jobs, sync, outbox };
}

export interface SearchWorkerHandle {
  tick: () => Promise<SearchWorkerTickResult>;
  stop: () => Promise<void>;
}

/**
 * Optional polling loop for server/index.ts or a dedicated worker process.
 * Callers may instead call `runSearchWorkerTick(db)` from an existing loop.
 */
export function startSearchWorker(
  db: DbClient,
  options: SearchWorkerOptions & { signal?: AbortSignal } = {},
): SearchWorkerHandle {
  const intervalMs = Math.max(200, options.intervalMs ?? loadSearchConfig().workerPollMs);
  const owner = options.owner ?? `search-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const state: SearchWorkerState = options.state ?? {};
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | null = null;

  async function runOnce(): Promise<void> {
    if (stopped || options.signal?.aborted) return;
    const promise = runSearchWorkerTick(db, { ...options, owner, state })
      .then(() => undefined)
      .catch((err: unknown) => {
        options.onError?.(err);
      });
    running = promise;
    await promise;
    if (running === promise) running = null;
    if (!stopped && !options.signal?.aborted) schedule();
  }

  function schedule(): void {
    if (stopped || options.signal?.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      void runOnce();
    }, intervalMs);
    timer.unref?.();
  }

  schedule();
  const onAbort = () => {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  return {
    tick: () => runSearchWorkerTick(db, { ...options, owner, state }),
    stop: async () => {
      stopped = true;
      options.signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      timer = undefined;
      if (running) await running.catch(() => undefined);
    },
  };
}

