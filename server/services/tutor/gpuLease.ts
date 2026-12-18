import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';

export interface GpuLeaseOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  owner?: string;
  pollMs?: number;
}

function abortError(): Error {
  const err = new Error('GPU lease wait aborted');
  err.name = 'AbortError';
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Cross-process single-slot local GPU lease backed by PostgreSQL.
 * Shared by Tutor model inference and Search embedding/reranker calls so local
 * GPU concurrency stays at 1 across API, worker and search processes.
 */
export async function withLocalGpuLease<T>(
  db: DbClient,
  fn: () => Promise<T>,
  options: GpuLeaseOptions = {},
): Promise<T> {
  const env = options.env ?? process.env;
  const owner = options.owner ?? `gpu-${process.pid}-${crypto.randomUUID().slice(0, 12)}`;
  const timeoutMs = options.timeoutMs ?? Number(env.INKPREP_GPU_LOCK_TIMEOUT_MS ?? 30_000);
  const leaseMs = Number(env.INKPREP_GPU_LEASE_MS ?? 20_000);
  const pollMs = options.pollMs ?? 150;
  const deadline = Date.now() + Math.max(1, timeoutMs);

  let acquired = false;
  while (!acquired) {
    if (options.signal?.aborted) throw abortError();
    const row = await db.queryOne<{ slot_id: number }>(
      `INSERT INTO local_gpu_leases (slot_id, lease_owner, lease_until)
       VALUES (1, $1, NOW() + ($2::bigint * INTERVAL '1 millisecond'))
       ON CONFLICT (slot_id) DO UPDATE
         SET lease_owner = EXCLUDED.lease_owner,
             lease_until = EXCLUDED.lease_until
         WHERE local_gpu_leases.lease_owner IS NULL OR local_gpu_leases.lease_until < NOW()
       RETURNING slot_id`,
      [owner, leaseMs],
    );
    if (row) {
      acquired = true;
      break;
    }
    if (Date.now() >= deadline) {
      const err = new Error('LOCAL_GPU_BUSY') as Error & { code?: string; statusCode?: number };
      err.code = 'LOCAL_GPU_BUSY';
      err.statusCode = 503;
      throw err;
    }
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())), options.signal);
  }

  const heartbeat = setInterval(() => {
    void db
      .execute(
        `UPDATE local_gpu_leases
            SET lease_until = NOW() + ($2::bigint * INTERVAL '1 millisecond')
          WHERE slot_id = 1 AND lease_owner = $1`,
        [owner, leaseMs],
      )
      .catch(() => undefined);
  }, Math.max(500, Math.floor(leaseMs / 3)));
  heartbeat.unref?.();

  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    await db
      .execute(
        `UPDATE local_gpu_leases
            SET lease_owner = NULL, lease_until = NULL
          WHERE slot_id = 1 AND lease_owner = $1`,
        [owner],
      )
      .catch(() => undefined);
  }
}
