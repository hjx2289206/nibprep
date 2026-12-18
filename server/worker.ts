import 'dotenv/config';
import crypto from 'node:crypto';
import type { DbClient } from './db/database.js';
import {
  assertRuntimeDatabaseRole,
  openRuntimeDatabase,
  verifySchemaReady,
} from './db/database.js';
import { runTutorJobsOnce } from './services/tutor/jobs.js';
import {
  cleanupExpiredSearchDocuments,
  isVectorIndexingConfigured,
  isVectorStoreConfigured,
  loadSearchConfig,
  rebuildSearchIndex,
  runSearchWorkerTick,
  type RebuildResult,
  type SearchDomain,
  type SearchWorkerState,
  type SearchWorkerTickResult,
} from './services/search/index.js';

type WorkerMode = 'loop' | 'once' | 'rebuild-search' | 'sync-search' | 'cleanup-search' | 'help';

interface WorkerCliOptions {
  mode: WorkerMode;
  domains?: SearchDomain[];
  userId?: string;
  force: boolean;
}

interface TutorTickResult {
  processed: number;
  results: Array<{ jobId: number; jobType: string; status: string }>;
}

interface WorkerTickSummary {
  tutor: TutorTickResult;
  search: SearchWorkerTickResult;
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number): number {
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? Math.trunc(value) : fallback;
}

function parseDomains(raw: string): SearchDomain[] {
  const values = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const domains: SearchDomain[] = [];
  for (const value of values) {
    if (value !== 'public' && value !== 'private') {
      throw new Error(`INVALID_DOMAIN: ${value}`);
    }
    if (!domains.includes(value)) domains.push(value);
  }
  if (domains.length === 0) throw new Error('INVALID_DOMAIN: empty');
  return domains;
}

function parseCli(argv: string[]): WorkerCliOptions {
  const options: WorkerCliOptions = { mode: 'loop', force: true };
  let explicitMode: WorkerMode | null = null;
  const selectMode = (mode: WorkerMode) => {
    if (explicitMode && explicitMode !== mode) {
      throw new Error(`CONFLICTING_MODES: ${explicitMode} and ${mode}`);
    }
    explicitMode = mode;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      selectMode('help');
    } else if (arg === '--once') {
      selectMode('once');
    } else if (arg === '--rebuild-search') {
      selectMode('rebuild-search');
    } else if (arg === '--sync-search') {
      selectMode('sync-search');
    } else if (arg === '--cleanup-search') {
      selectMode('cleanup-search');
    } else if (arg === '--no-force' || arg === '--incremental') {
      options.force = false;
    } else if (arg === '--domain' || arg === '--user') {
      const value = argv[++i];
      if (!value) throw new Error(`MISSING_VALUE: ${arg}`);
      if (arg === '--domain') options.domains = parseDomains(value);
      else options.userId = value;
    } else if (arg.startsWith('--domain=')) {
      options.domains = parseDomains(arg.slice('--domain='.length));
    } else if (arg.startsWith('--user=')) {
      const value = arg.slice('--user='.length).trim();
      if (!value) throw new Error('MISSING_VALUE: --user');
      options.userId = value;
    } else {
      throw new Error(`UNKNOWN_ARGUMENT: ${arg}`);
    }
  }
  const envMode = process.env.INKPREP_WORKER_MODE?.trim();
  if (explicitMode) {
    options.mode = explicitMode;
  } else if (envMode) {
    if (
      envMode !== 'loop' &&
      envMode !== 'once' &&
      envMode !== 'rebuild-search' &&
      envMode !== 'sync-search' &&
      envMode !== 'cleanup-search'
    ) {
      throw new Error(`INVALID_INKPREP_WORKER_MODE: ${envMode}`);
    }
    options.mode = envMode;
  }
  return options;
}

function printHelp(): void {
  console.log(`InkPrep worker entry

Usage:
  tsx server/worker.ts [options]

Modes (one at a time; default "loop"):
  --once             Run one full worker tick (Tutor jobs + Search jobs + sync + outbox), then exit
  --rebuild-search   Rebuild derived search index from PG and enqueue Qdrant outbox ops (force by default)
  --sync-search      Incremental search index sync (only changed sources; --no-force implied)
  --cleanup-search   Expire/remove stale private docs and memories from derived index/outbox
  --help             Show this help

Options:
  --domain <public|private|public,private>  Limit rebuild/sync scope
  --user <userId>                           Limit private rebuild/sync to one user
  --no-force, --incremental                 For --rebuild-search: diff only, do not force re-upsert

Environment:
  DATABASE_URL (runtime account, e.g. inkprep_app; never MIGRATOR_DATABASE_URL)
  INKPREP_WORKER_MODE=loop|once|rebuild-search|sync-search|cleanup-search
  INKPREP_WORKER_OWNER
  INKPREP_WORKER_POLL_MS (default 1500)
  INKPREP_WORKER_TUTOR_LIMIT (default 5)
  INKPREP_WORKER_JOB_LIMIT (default 5)
  INKPREP_WORKER_OUTBOX_LIMIT (default 20)
  INKPREP_WORKER_TUTOR_LEASE_MS (default 30000)
  INKPREP_SEARCH_AUTO_SYNC=0 to disable incremental sync in the loop
  INKPREP_WORKER_ALLOW_PRIVILEGED_DB=1 (local development only, ignored in production)

Worker never creates schemas/tables or runs migrations; run migrations separately first.`);
}

async function openWorkerDatabase(): Promise<DbClient> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error('DATABASE_URL_REQUIRED');
  const db = await openRuntimeDatabase(url, { seedDefaultUser: false });
  try {
    const ready = await verifySchemaReady(db);
    if (!ready.ok) {
      throw new Error(
        `SCHEMA_NOT_READY: migrationTable=${ready.migrationTablePresent} missing=${ready.missingMigrations.join(',') || 'none'} checksum=${ready.checksumMismatches.join(',') || 'none'} tables=${ready.schema.missing.join(',') || 'none'}`,
      );
    }
    const allowPrivileged =
      process.env.NODE_ENV !== 'production' &&
      process.env.INKPREP_WORKER_ALLOW_PRIVILEGED_DB === '1';
    const role = await assertRuntimeDatabaseRole(
      db,
      allowPrivileged
        ? { allowSuperuser: true, allowCreateDatabase: true, allowSchemaCreate: true }
        : {},
    );
    console.error(
      `[InkPrep Worker] database ready role=${role.currentUser} schemaMigrations=${ready.appliedMigrations}`,
    );
    return db;
  } catch (err) {
    await db.close().catch(() => undefined);
    throw err;
  }
}

function emitJson(payload: unknown): void {
  console.log(JSON.stringify(payload));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function runCliSearchMode(
  db: DbClient,
  cli: WorkerCliOptions,
): Promise<void> {
  const config = loadSearchConfig();
  if (cli.mode === 'rebuild-search' || cli.mode === 'sync-search') {
    if (!isVectorIndexingConfigured(config)) {
      emitJson({
        mode: cli.mode,
        skipped: true,
        reason: 'vector_index_not_configured',
        note: 'lexical search reads PG directly and needs no vector index; configure Qdrant + embeddings to build vectors',
      });
      return;
    }
    const force = cli.mode === 'rebuild-search' ? cli.force : false;
    const result: RebuildResult = await rebuildSearchIndex(db, {
      domains: cli.domains,
      userId: cli.userId,
      force,
      config,
    });
    emitJson({ mode: cli.mode, force, domains: cli.domains ?? ['public', 'private'], userId: cli.userId ?? null, ...result });
    return;
  }
  if (cli.mode === 'cleanup-search') {
    if (!isVectorStoreConfigured(config)) {
      emitJson({ mode: cli.mode, skipped: true, reason: 'vector_store_not_configured' });
      return;
    }
    const result = await cleanupExpiredSearchDocuments(db, { config });
    emitJson({ mode: cli.mode, ...result });
  }
}

async function main(): Promise<void> {
  let cli: WorkerCliOptions;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(`[InkPrep Worker] ${err instanceof Error ? err.message : String(err)}`);
    printHelp();
    process.exitCode = 2;
    return;
  }
  if (cli.mode === 'help') {
    printHelp();
    return;
  }

  let db: DbClient;
  try {
    db = await openWorkerDatabase();
  } catch (err) {
    console.error(`[InkPrep Worker] startup failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  try {
    if (
      cli.mode === 'rebuild-search' ||
      cli.mode === 'sync-search' ||
      cli.mode === 'cleanup-search'
    ) {
      await runCliSearchMode(db, cli);
      return;
    }

    const env = process.env;
    const owner =
      env.INKPREP_WORKER_OWNER?.trim() ||
      `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    const pollMs = parsePositiveInt(env.INKPREP_WORKER_POLL_MS, 1500, 200);
    const tutorLimit = parsePositiveInt(env.INKPREP_WORKER_TUTOR_LIMIT, 5, 1);
    const jobLimit = parsePositiveInt(env.INKPREP_WORKER_JOB_LIMIT, 5, 1);
    const outboxLimit = parsePositiveInt(env.INKPREP_WORKER_OUTBOX_LIMIT, 20, 1);
    const tutorLeaseMs = parsePositiveInt(env.INKPREP_WORKER_TUTOR_LEASE_MS, 30_000, 1000);
    const autoSync = env.INKPREP_SEARCH_AUTO_SYNC !== '0';
    const searchConfig = loadSearchConfig();
    const state: SearchWorkerState = {};
    const controller = new AbortController();

    const runTick = async (): Promise<WorkerTickSummary> => {
      const tutor = await runTutorJobsOnce(db, {
        owner,
        lanes: ['maintenance'],
        limit: tutorLimit,
        leaseMs: tutorLeaseMs,
        env,
      });
      const search = await runSearchWorkerTick(db, {
        owner,
        config: searchConfig,
        state,
        jobLimit,
        outboxLimit,
        autoSync,
        signal: controller.signal,
        heartbeat: true,
      });
      return { tutor, search };
    };

    if (cli.mode === 'once') {
      let summary: WorkerTickSummary | null = null;
      try {
        summary = await runTick();
      } catch (err) {
        console.error(`[InkPrep Worker] tick failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
        process.exitCode = 1;
      }
      if (summary) {
        emitJson({ event: 'worker_tick', owner, ...summary });
      }
      return;
    }

    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      controller.abort();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.error(
      `[InkPrep Worker] loop started owner=${owner} pollMs=${pollMs} vectorIndexing=${isVectorIndexingConfigured(searchConfig)} autoSync=${autoSync}`,
    );
    while (!stopping) {
      try {
        const summary = await runTick();
        const active =
          summary.tutor.processed > 0 ||
          summary.search.jobs.claimed > 0 ||
          summary.search.sync.ran ||
          Boolean(summary.search.sync.error) ||
          summary.search.outbox.claimed > 0;
        if (active) {
          emitJson({ event: 'worker_tick', owner, ...summary });
        }
      } catch (err) {
        console.error(
          `[InkPrep Worker] tick failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
        );
      }
      if (stopping) break;
      await sleep(pollMs, controller.signal);
    }
    console.error(`[InkPrep Worker] stopping owner=${owner}`);
  } finally {
    await db.close().catch(() => undefined);
  }
}

await main();
