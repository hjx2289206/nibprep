import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildScopedActionKey, createTestDb, type DbClient } from '../db/database.js';
import {
  importSqliteSnapshotToPg,
  verifySqliteSnapshotAgainstPg,
  type MigrationVerificationReport,
} from './migrate-sqlite-to-pg.js';
import { createReadonlySqliteSnapshot, hashFileSha256 } from './sqlite-snapshot.js';

export interface DrillRunReport {
  run: number;
  snapshotSha256: string;
  targetDatabase: string;
  targetUser: string;
  importRows: number;
  verification: MigrationVerificationReport;
  writeSmoke: {
    nestedSavepointRollbackAbsent: boolean;
    rootTransactionRollbackAbsent: boolean;
    committedReadBack: boolean;
    cleanupDeleted: boolean;
  };
  postSmokeVerificationOk: boolean;
}

export interface MigrationDrillReport {
  ok: boolean;
  snapshotPath: string;
  snapshotSha256: string;
  snapshotCreated: boolean;
  runs: number;
  startedAt: string;
  finishedAt: string;
  runReports: DrillRunReport[];
}

function uniqueSnapshotPath(dir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(path.resolve(dir), `inkprep-snapshot-${stamp}-${crypto.randomBytes(3).toString('hex')}.sqlite`);
}

async function runWriteSmoke(db: DbClient): Promise<{
  nestedSavepointRollbackAbsent: boolean;
  rootTransactionRollbackAbsent: boolean;
  committedReadBack: boolean;
  cleanupDeleted: boolean;
}> {
  const now = new Date().toISOString();
  const nowMs = Date.now();
  const probeSuffix = crypto.randomBytes(6).toString('hex');
  const savepointUserId = `drill-rollback-${probeSuffix}`;
  const rootRollbackUserId = `drill-root-rollback-${probeSuffix}`;
  const userId = `drill-user-${probeSuffix}`;
  const attemptId = `drill-attempt-${probeSuffix}`;
  const actionId = `drill-action-${probeSuffix}`;
  const scopedKey = buildScopedActionKey('drill_endpoint', attemptId, 'resource', actionId);

  await db.withTransaction(async (tx) => {
    try {
      await tx.withTransaction(async (inner) => {
        await inner.execute(
          `INSERT INTO users (user_id, display_name, target_exam, created_at) VALUES ($1, $2, 'CET4', $3)`,
          [savepointUserId, 'drill rollback', now],
        );
        throw new Error('DRILL_SAVEPOINT_ROLLBACK');
      });
    } catch (err) {
      if (!(err instanceof Error) || err.message !== 'DRILL_SAVEPOINT_ROLLBACK') throw err;
    }
    await tx.execute(
      `INSERT INTO users (user_id, display_name, target_exam, created_at) VALUES ($1, $2, 'CET4', $3)`,
      [userId, 'drill user', now],
    );
    await tx.execute(
      `INSERT INTO attempts
        (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ($1, $2, 'DRILL-PAPER', 'DRILL-PAPER@v1', 'CET4', 'practice', 'in_progress', $3, $4)`,
      [attemptId, userId, nowMs, now],
    );
    await tx.execute(
      `INSERT INTO action_idempotency
        (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
       VALUES ($1, 'raw-drill', 'drill_endpoint', $2, 'resource', 200, '{}', $3)`,
      [scopedKey, attemptId, now],
    );
  });

  const savepointRow = await db.queryOne<{ user_id: string }>(
    `SELECT user_id FROM users WHERE user_id = $1`,
    [savepointUserId],
  );
  const nestedSavepointRollbackAbsent = !savepointRow;

  try {
    await db.withTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO users (user_id, display_name, target_exam, created_at) VALUES ($1, $2, 'CET4', $3)`,
        [rootRollbackUserId, 'root rollback', now],
      );
      throw new Error('DRILL_ROOT_ROLLBACK');
    });
  } catch (err) {
    if (!(err instanceof Error) || err.message !== 'DRILL_ROOT_ROLLBACK') throw err;
  }
  const rootRollbackRow = await db.queryOne<{ user_id: string }>(
    `SELECT user_id FROM users WHERE user_id = $1`,
    [rootRollbackUserId],
  );
  const rootTransactionRollbackAbsent = !rootRollbackRow;

  const readAttempt = await db.queryOne<{ attempt_id: string; user_id: string; started_at_ms: number }>(
    `SELECT attempt_id, user_id, started_at_ms FROM attempts WHERE attempt_id = $1`,
    [attemptId],
  );
  const readAction = await db.queryOne<{ action_id: string }>(
    `SELECT action_id FROM action_idempotency WHERE action_id = $1`,
    [scopedKey],
  );
  const committedReadBack =
    readAttempt !== undefined &&
    readAttempt.attempt_id === attemptId &&
    readAttempt.user_id === userId &&
    Number(readAttempt.started_at_ms) === nowMs &&
    readAction?.action_id === scopedKey;

  await db.withTransaction(async (tx) => {
    await tx.execute(`DELETE FROM action_idempotency WHERE action_id = $1`, [scopedKey]);
    await tx.execute(`DELETE FROM attempts WHERE attempt_id = $1`, [attemptId]);
    await tx.execute(`DELETE FROM users WHERE user_id = $1`, [userId]);
  });
  const remainingAttempt = await db.queryOne<{ attempt_id: string }>(
    `SELECT attempt_id FROM attempts WHERE attempt_id = $1`,
    [attemptId],
  );
  const remainingUser = await db.queryOne<{ user_id: string }>(
    `SELECT user_id FROM users WHERE user_id = $1`,
    [userId],
  );
  const cleanupDeleted = !remainingAttempt && !remainingUser;

  return {
    nestedSavepointRollbackAbsent,
    rootTransactionRollbackAbsent,
    committedReadBack,
    cleanupDeleted,
  };
}

export async function runMigrationDrill(options?: {
  sourceDbPath?: string;
  snapshotPath?: string;
  snapshotDir?: string;
  runs?: number;
}): Promise<MigrationDrillReport> {
  const requestedRuns = options?.runs ?? 2;
  const runs = Number.isFinite(requestedRuns) ? Math.max(1, Math.trunc(requestedRuns)) : 2;
  const startedAt = new Date().toISOString();
  let snapshotPath: string;
  let snapshotCreated = false;
  let snapshotSourcePath: string | null = null;
  let snapshotSourceHash: string | null = null;
  if (options?.snapshotPath) {
    snapshotPath = path.resolve(options.snapshotPath);
    if (!fs.existsSync(snapshotPath)) {
      throw new Error(`SQLITE_SNAPSHOT_NOT_FOUND: ${snapshotPath}`);
    }
  } else if (options?.sourceDbPath) {
    snapshotSourcePath = path.resolve(options.sourceDbPath);
    if (!fs.existsSync(snapshotSourcePath)) {
      throw new Error(`SQLITE_SOURCE_NOT_FOUND: ${snapshotSourcePath}`);
    }
    snapshotSourceHash = hashFileSha256(snapshotSourcePath);
    const dir = options?.snapshotDir ?? path.join(process.cwd(), 'data/db/snapshots');
    snapshotPath = uniqueSnapshotPath(dir);
    createReadonlySqliteSnapshot(snapshotSourcePath, snapshotPath);
    snapshotCreated = true;
  } else {
    throw new Error(
      'SQLITE_SOURCE_OR_SNAPSHOT_REQUIRED: pass an explicit --source <sqlite> or --snapshot <sealed.sqlite>; default official database paths are forbidden',
    );
  }
  const snapshotSha256 = hashFileSha256(snapshotPath);
  const runReports: DrillRunReport[] = [];

  for (let run = 1; run <= runs; run++) {
    const db = await createTestDb({ seedDefaultUser: false });
    try {
      const identity = await db.queryOne<{ db: string; usr: string }>(
        `SELECT current_database() AS db, current_user AS usr`,
      );
      const importReport = await importSqliteSnapshotToPg(snapshotPath, db, { verify: true });
      const verification = importReport.verification;
      if (!verification) throw new Error('DRILL_IMPORT_VERIFICATION_MISSING');
      const writeSmoke = await runWriteSmoke(db);
      const postSmoke = await verifySqliteSnapshotAgainstPg(snapshotPath, db);

      runReports.push({
        run,
        snapshotSha256,
        targetDatabase: String(identity?.db ?? ''),
        targetUser: String(identity?.usr ?? ''),
        importRows: importReport.totalRows,
        verification,
        writeSmoke,
        postSmokeVerificationOk: postSmoke.ok,
      });
    } finally {
      await db.close();
    }
  }

  const finishedAt = new Date().toISOString();
  const sourceHashUnchanged =
    snapshotSourcePath === null ||
    snapshotSourceHash === null ||
    (fs.existsSync(snapshotSourcePath) && hashFileSha256(snapshotSourcePath) === snapshotSourceHash);
  const sealedSnapshotUnchanged = hashFileSha256(snapshotPath) === snapshotSha256;
  const ok =
    sealedSnapshotUnchanged &&
    sourceHashUnchanged &&
    runReports.every(
      (report) =>
        report.verification.ok &&
        report.postSmokeVerificationOk &&
        report.writeSmoke.nestedSavepointRollbackAbsent &&
        report.writeSmoke.rootTransactionRollbackAbsent &&
        report.writeSmoke.committedReadBack &&
        report.writeSmoke.cleanupDeleted,
    );
  return {
    ok,
    snapshotPath,
    snapshotSha256,
    snapshotCreated,
    runs,
    startedAt,
    finishedAt,
    runReports,
  };
}

function parseCliArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args.set(key, next);
      i++;
    } else {
      args.set(key, 'true');
    }
  }
  return args;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  void (async () => {
    const args = parseCliArgs(process.argv.slice(2));
    const runsArg = args.get('runs');
    const rawSource = args.get('source');
    const rawSnapshot = args.get('snapshot');
    const rawSnapshotDir = args.get('snapshot-dir');
    const report = await runMigrationDrill({
      sourceDbPath: rawSource && rawSource !== 'true' ? rawSource : undefined,
      snapshotPath: rawSnapshot && rawSnapshot !== 'true' ? rawSnapshot : undefined,
      snapshotDir: rawSnapshotDir && rawSnapshotDir !== 'true' ? rawSnapshotDir : undefined,
      runs: runsArg && runsArg !== 'true' ? Number(runsArg) : undefined,
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
