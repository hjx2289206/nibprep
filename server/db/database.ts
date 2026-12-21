import crypto from 'node:crypto';
import pg from 'pg';
import type { Pool as PgPool, PoolClient as PgPoolClient } from 'pg';
import { SCHEMA_TABLE_NAMES } from './schema.js';
import {
  ensureNamespaces,
  listExpectedMigrations,
  migrateDatabase,
  quoteIdentifier,
  searchPathForNamespace,
  type DbNamespace,
} from './migrations.js';

const { Pool, types } = pg;

export const DEFAULT_USER_ID = 'local-learner-1';

// Production/demo fixtures use this fixed namespace, pre-created by the migrator
// so the DDL-free runtime role never needs CREATE SCHEMA. Tests keep ephemeral
// random namespaces and drop them in closeDemoStore().
export const DEMO_NAMESPACE: DbNamespace = {
  core: 'demo',
  ai: 'demo_ai',
  ops: 'demo_ops',
};

export interface DbClient {
  query<T = Record<string, any>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  queryOne<T = Record<string, any>>(sql: string, params?: readonly unknown[]): Promise<T | undefined>;
  execute(sql: string, params?: readonly unknown[]): Promise<{ rowCount: number }>;
  withTransaction<T>(fn: (tx: DbClient) => Promise<T> | T): Promise<T>;
  close(): Promise<void>;
  readonly isTest: boolean;
}

// PostgreSQL OID 20 (int8/BIGINT) is returned as text by default. Legacy SQLite
// callers expect JS numbers (COUNT(*), millisecond columns); refuse silent loss.
types.setTypeParser(20, (raw: string) => {
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`PG_BIGINT_OUT_OF_SAFE_RANGE: ${raw}`);
  }
  return parsed;
});

interface RootState {
  kind: 'root';
  url: string;
  namespace: DbNamespace;
  pool: PgPool;
  isTest: boolean;
  isDemo: boolean;
  cleanupSchemas: string[] | null;
  seedDefaultUser: boolean;
  migrate: boolean;
  initPromise: Promise<void> | null;
  closed: boolean;
  client: DbClient;
  demo?: RootState;
  demoOwner?: RootState;
}

interface TxState {
  kind: 'tx';
  root: RootState;
  client: PgPoolClient;
  txClient: DbClient;
  savepointSeq: number;
  closed: boolean;
}

type ClientState = RootState | TxState;

const clientStates = new WeakMap<DbClient, ClientState>();

function createRootState(options: {
  url: string;
  namespace: DbNamespace;
  isTest: boolean;
  isDemo: boolean;
  cleanupSchemas: string[] | null;
  seedDefaultUser: boolean;
  migrate: boolean;
}): RootState {
  const searchPath = searchPathForNamespace(options.namespace);
  const envPoolMax = Number(process.env.PG_POOL_MAX);
  const poolMax = options.isTest
    ? 4
    : Number.isInteger(envPoolMax) && envPoolMax >= 2 && envPoolMax <= 100
      ? envPoolMax
      : 10;
  const envStmtTimeout = Number(process.env.PG_STATEMENT_TIMEOUT_MS);
  const stmtTimeout =
    Number.isInteger(envStmtTimeout) && envStmtTimeout >= 1_000 ? envStmtTimeout : undefined;
  const pool = new Pool({
    connectionString: options.url,
    max: poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ...(stmtTimeout ? { statement_timeout: stmtTimeout } : {}),
    options: `-c search_path=${searchPath}`,
  });
  pool.on('error', (err) => {
    console.error('[inkprep-pg] idle client error:', err.message);
  });

  const state: RootState = {
    kind: 'root',
    url: options.url,
    namespace: options.namespace,
    pool,
    isTest: options.isTest,
    isDemo: options.isDemo,
    cleanupSchemas: options.cleanupSchemas,
    seedDefaultUser: options.seedDefaultUser,
    migrate: options.migrate,
    initPromise: null,
    closed: false,
    client: undefined as unknown as DbClient,
  };
  const client = makeClient(state);
  state.client = client;
  clientStates.set(client, state);
  return state;
}

function ensureRootReady(state: RootState): Promise<void> {
  if (state.initPromise) return state.initPromise;
  const pending = (async () => {
    if (state.migrate) {
      await ensureNamespaces(state.pool, state.namespace);
      await migrateDatabase(state.pool, state.namespace);
      if (!state.isTest && !state.isDemo) {
        await ensureNamespaces(state.pool, DEMO_NAMESPACE);
        await migrateDatabase(state.pool, DEMO_NAMESPACE);
      }
    }
    if (state.seedDefaultUser) {
      await seedDefaultUserVia((sql, params) =>
        state.pool.query(sql, params as unknown[]),
      );
    }
  })().catch((err) => {
    if (state.initPromise === pending) state.initPromise = null;
    throw err;
  });
  state.initPromise = pending;
  return pending;
}

function makeClient(state: ClientState): DbClient {
  const client: DbClient = {
    isTest: state.kind === 'root' ? state.isTest : state.root.isTest,
    query<T = Record<string, any>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
      return runClientQuery<T>(state, sql, params);
    },
    async queryOne<T = Record<string, any>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<T | undefined> {
      const rows = await runClientQuery<T>(state, sql, params);
      return rows[0];
    },
    execute(sql: string, params?: readonly unknown[]): Promise<{ rowCount: number }> {
      return runClientExecute(state, sql, params);
    },
    withTransaction<T>(fn: (tx: DbClient) => Promise<T> | T): Promise<T> {
      if (state.kind === 'root') {
        return runRootTransaction(state, fn);
      }
      return runNestedTransaction(state, fn);
    },
    close(): Promise<void> {
      if (state.kind === 'root') return closeRootState(state);
      return Promise.resolve();
    },
  };
  clientStates.set(client, state);
  if (state.kind === 'tx') state.txClient = client;
  return client;
}

async function resolveExecutor(state: ClientState): Promise<PgPool | PgPoolClient> {
  if (state.kind === 'root') {
    if (state.closed) throw new Error('DB_CLIENT_CLOSED');
    await ensureRootReady(state);
    return state.pool;
  }
  if (state.closed) throw new Error('TRANSACTION_CLOSED');
  return state.client;
}

async function runClientQuery<T>(
  state: ClientState,
  sql: string,
  params?: readonly unknown[],
): Promise<T[]> {
  const executor = await resolveExecutor(state);
  const result = await executor.query(sql, params as unknown[] | undefined);
  return result.rows as unknown as T[];
}

async function runClientExecute(
  state: ClientState,
  sql: string,
  params?: readonly unknown[],
): Promise<{ rowCount: number }> {
  const executor = await resolveExecutor(state);
  const result = await executor.query(sql, params as unknown[] | undefined);
  return { rowCount: result.rowCount ?? 0 };
}

async function runRootTransaction<T>(
  root: RootState,
  fn: (tx: DbClient) => Promise<T> | T,
): Promise<T> {
  if (root.closed) throw new Error('DB_CLIENT_CLOSED');
  await ensureRootReady(root);
  const conn = await root.pool.connect();
  try {
    await conn.query('BEGIN');
    const txState: TxState = {
      kind: 'tx',
      root,
      client: conn,
      txClient: undefined as unknown as DbClient,
      savepointSeq: 0,
      closed: false,
    };
    const txClient = makeClient(txState);
    try {
      const result = await fn(txClient);
      await conn.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await conn.query('ROLLBACK');
      } catch {
        // ignore rollback failure; surface the original callback error
      }
      throw err;
    } finally {
      txState.closed = true;
    }
  } finally {
    conn.release();
  }
}

async function runNestedTransaction<T>(
  existing: TxState,
  fn: (tx: DbClient) => Promise<T> | T,
): Promise<T> {
  if (existing.closed) throw new Error('TRANSACTION_CLOSED');
  const savepoint = `sp_${++existing.savepointSeq}`;
  await existing.client.query(`SAVEPOINT ${savepoint}`);
  try {
    const result = await fn(existing.txClient);
    await existing.client.query(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (err) {
    try {
      await existing.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await existing.client.query(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // connection/transaction may already be aborted; keep the original error
    }
    throw err;
  }
}

async function seedDefaultUserVia(
  execute: (sql: string, params: readonly unknown[]) => Promise<unknown>,
): Promise<void> {
  const now = new Date().toISOString();
  await execute(
    `INSERT INTO users (user_id, display_name, target_exam, created_at)
     VALUES ($1, $2, 'CET4', $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [DEFAULT_USER_ID, '课程内测学员', now],
  );
  await execute(
    `INSERT INTO user_preferences (user_id, updated_at)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO NOTHING`,
    [DEFAULT_USER_ID, now],
  );
}

export async function ensureDefaultUser(db: DbClient): Promise<void> {
  await seedDefaultUserVia((sql, params) => db.execute(sql, params));
}

function parsePostgresUrl(url: string): { dbName: string } {
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new Error('DATABASE_URL_REQUIRED');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('INVALID_DATABASE_URL');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`UNSUPPORTED_DATABASE_URL_PROTOCOL: ${parsed.protocol}`);
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!dbName) throw new Error('DATABASE_URL_MISSING_DB_NAME');
  return { dbName };
}

export interface OpenDatabaseOptions {
  seedDefaultUser?: boolean;
  /**
   * When false, opening never runs DDL or reads migration files. Use
   * openRuntimeDatabase() for application/worker runtimes that must hold only
   * the restricted runtime role.
   */
  migrate?: boolean;
}

export async function openDatabase(url: string, options?: OpenDatabaseOptions): Promise<DbClient> {
  parsePostgresUrl(url);
  const migrate = options?.migrate ?? process.env.DATABASE_AUTO_MIGRATE !== '0';
  const state = createRootState({
    url,
    namespace: { core: 'core', ai: 'ai', ops: 'ops' },
    isTest: false,
    isDemo: false,
    cleanupSchemas: null,
    seedDefaultUser: options?.seedDefaultUser !== false,
    migrate,
  });
  try {
    await ensureRootReady(state);
    return state.client;
  } catch (err) {
    await closeRootState(state).catch(() => undefined);
    throw err;
  }
}

/**
 * Opens a pre-migrated database with the restricted runtime role. It never
 * creates schemas, runs migrations, or reads migration SQL. Default seed inserts
 * only the local default user (DML) unless options.seedDefaultUser=false (used
 * by workers). Call assertSchemaReady()/assertRuntimeDatabaseRole() before
 * serving work.
 */
export async function openRuntimeDatabase(
  url: string,
  options?: { seedDefaultUser?: boolean },
): Promise<DbClient> {
  const db = await openDatabase(url, {
    migrate: false,
    seedDefaultUser: options?.seedDefaultUser !== false,
  });
  await db.query('SELECT 1 AS ok');
  return db;
}

export async function createTestDb(options?: OpenDatabaseOptions): Promise<DbClient> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || url.trim().length === 0) {
    throw new Error(
      'TEST_DATABASE_URL is required for createTestDb(); refusing to fall back to DATABASE_URL',
    );
  }
  const { dbName } = parsePostgresUrl(url);
  if (!dbName.endsWith('_test')) {
    throw new Error(
      `REFUSE_TO_RUN_TESTS_ON_PROD_DB: database "${dbName}" must end with "_test"`,
    );
  }
  const base = `test_${crypto.randomBytes(6).toString('hex')}`;
  const namespace: DbNamespace = {
    core: base,
    ai: `${base}_ai`,
    ops: `${base}_ops`,
  };
  const state = createRootState({
    url,
    namespace,
    isTest: true,
    isDemo: false,
    cleanupSchemas: [namespace.core, namespace.ai, namespace.ops],
    seedDefaultUser: options?.seedDefaultUser !== false,
    migrate: true,
  });
  try {
    const probe = await state.pool.query<{ current_database: string }>(
      'SELECT current_database() AS current_database',
    );
    const actualName = String(probe.rows[0]?.current_database ?? '');
    if (!actualName.endsWith('_test')) {
      throw new Error(
        `REFUSE_TO_RUN_TESTS_ON_PROD_DB: connected database "${actualName}" must end with "_test"`,
      );
    }
    await ensureRootReady(state);
    return state.client;
  } catch (err) {
    await closeRootState(state).catch(() => undefined);
    throw err;
  }
}

async function closeRootState(state: RootState): Promise<void> {
  if (state.closed) return;
  state.closed = true;
  if (state.demoOwner && state.demoOwner.demo === state) {
    state.demoOwner.demo = undefined;
  }
  const demo = state.demo;
  state.demo = undefined;
  if (demo) await closeRootState(demo);

  try {
    if (state.initPromise) {
      try {
        await state.initPromise;
      } catch {
        // failed startup may still have created partial schemas; attempt cleanup
      }
    }
    if (state.cleanupSchemas && state.cleanupSchemas.length > 0 && state.initPromise) {
      const dropSql = state.cleanupSchemas
        .map((schema) => `DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`)
        .join('; ');
      await state.pool.query(dropSql);
    }
  } finally {
    await state.pool.end().catch(() => undefined);
  }
}

function stateOf(db: DbClient): ClientState {
  const state = clientStates.get(db);
  if (!state) throw new Error('INVALID_DB_CLIENT');
  return state;
}

function rootOf(db: DbClient): RootState {
  const state = stateOf(db);
  return state.kind === 'root' ? state : state.root;
}

export function listSchemaTables(db: DbClient): Promise<string[]> {
  const root = rootOf(db);
  const schemas = [root.namespace.core, root.namespace.ai, root.namespace.ops];
  return db
    .query<{ table_name: string }>(
      `SELECT DISTINCT table_name
       FROM information_schema.tables
       WHERE table_schema::text = ANY($1::text[])
         AND table_type = 'BASE TABLE'
         AND table_name <> 'schema_migrations'
       ORDER BY table_name ASC`,
      [schemas],
    )
    .then((rows) => rows.map((row) => String(row.table_name)));
}

export async function verifyAllSchemaTablesPresent(db: DbClient): Promise<{
  expectedCount: number;
  actualCount: number;
  missing: string[];
}> {
  const actual = new Set(await listSchemaTables(db));
  const missing = SCHEMA_TABLE_NAMES.filter((table) => !actual.has(table));
  return {
    expectedCount: SCHEMA_TABLE_NAMES.length,
    actualCount: actual.size,
    missing,
  };
}

export interface SchemaReadinessReport {
  ok: boolean;
  migrationTablePresent: boolean;
  expectedMigrations: number;
  appliedMigrations: number;
  missingMigrations: string[];
  checksumMismatches: string[];
  schema: { expectedCount: number; actualCount: number; missing: string[] };
}

/**
 * Read-only readiness check: verifies all known migrations are applied with
 * matching checksums and all expected tables exist. Executes no DDL, so it is
 * safe for the restricted runtime/worker role.
 */
export async function verifySchemaReady(db: DbClient): Promise<SchemaReadinessReport> {
  const expected = listExpectedMigrations();
  const tableRow = await db.queryOne<{ present: boolean }>(
    `SELECT to_regclass('schema_migrations') IS NOT NULL AS present`,
  );
  const migrationTablePresent = Boolean(tableRow?.present);
  const appliedRows = migrationTablePresent
    ? await db.query<{ version: string; checksum: string }>(
        `SELECT version, checksum FROM schema_migrations`,
      )
    : [];
  const applied = new Map(appliedRows.map((row) => [String(row.version), String(row.checksum)]));
  const missingMigrations: string[] = [];
  const checksumMismatches: string[] = [];
  for (const migration of expected) {
    const checksum = applied.get(migration.version);
    if (checksum === undefined) {
      missingMigrations.push(migration.version);
    } else if (checksum !== migration.checksum) {
      checksumMismatches.push(migration.version);
    }
  }
  const schema = await verifyAllSchemaTablesPresent(db);
  return {
    ok:
      migrationTablePresent &&
      missingMigrations.length === 0 &&
      checksumMismatches.length === 0 &&
      schema.missing.length === 0,
    migrationTablePresent,
    expectedMigrations: expected.length,
    appliedMigrations: applied.size,
    missingMigrations,
    checksumMismatches,
    schema,
  };
}

export async function assertSchemaReady(db: DbClient): Promise<SchemaReadinessReport> {
  const report = await verifySchemaReady(db);
  if (!report.ok) {
    throw new Error(
      `SCHEMA_NOT_READY: missing=${report.missingMigrations.join(',') || 'none'} checksum=${report.checksumMismatches.join(',') || 'none'} tables=${report.schema.missing.join(',') || 'none'} migrationTable=${report.migrationTablePresent}`,
    );
  }
  return report;
}

export interface DemoNamespaceReadinessReport {
  ok: boolean;
  namespace: { core: string; ai: string; ops: string };
  migrationTablePresent: boolean;
  missingMigrations: string[];
  checksumMismatches: string[];
  missingTables: string[];
}

/**
 * Verifies the fixed production/demo namespace was provisioned by the
 * migrator (demoStore never runs DDL with the runtime role). Read-only.
 */
export async function verifyDemoNamespaceReady(db: DbClient): Promise<DemoNamespaceReadinessReport> {
  const migrationTable = `${quoteIdentifier(DEMO_NAMESPACE.ops)}.${quoteIdentifier('schema_migrations')}`;
  const tableRow = await db.queryOne<{ present: boolean }>(
    `SELECT to_regclass($1::text) IS NOT NULL AS present`,
    [migrationTable],
  );
  const migrationTablePresent = Boolean(tableRow?.present);
  const expected = listExpectedMigrations();
  const appliedRows = migrationTablePresent
    ? await db.query<{ version: string; checksum: string }>(
        `SELECT version, checksum FROM ${migrationTable}`,
      )
    : [];
  const applied = new Map(appliedRows.map((row) => [String(row.version), String(row.checksum)]));
  const missingMigrations: string[] = [];
  const checksumMismatches: string[] = [];
  for (const migration of expected) {
    const checksum = applied.get(migration.version);
    if (checksum === undefined) missingMigrations.push(migration.version);
    else if (checksum !== migration.checksum) checksumMismatches.push(migration.version);
  }
  const tableRows = await db.query<{ table_name: string }>(
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema::text = $1::text
        AND table_type = 'BASE TABLE'
        AND table_name <> 'schema_migrations'`,
    [DEMO_NAMESPACE.core],
  );
  const actualTables = new Set(tableRows.map((row) => String(row.table_name)));
  const missingTables = SCHEMA_TABLE_NAMES.filter((table) => !actualTables.has(table));
  return {
    ok:
      migrationTablePresent &&
      missingMigrations.length === 0 &&
      checksumMismatches.length === 0 &&
      missingTables.length === 0,
    namespace: DEMO_NAMESPACE,
    migrationTablePresent,
    missingMigrations,
    checksumMismatches,
    missingTables,
  };
}

export interface DatabaseRoleReport {
  currentUser: string;
  sessionUser: string;
  isSuperuser: boolean;
  canCreateDatabase: boolean;
  canCreateRuntimeSchema: boolean;
  roleLooksLikeMigrator: boolean;
}

export async function inspectDatabaseRole(db: DbClient): Promise<DatabaseRoleReport> {
  const row = await db.queryOne<{
    current_user_name: string;
    session_user_name: string;
    is_superuser: boolean;
    can_create_database: boolean;
    can_create_runtime_schema: boolean;
  }>(
    `SELECT current_user::text AS current_user_name,
            session_user::text AS session_user_name,
            r.rolsuper AS is_superuser,
            has_database_privilege(current_database()::text, 'CREATE') AS can_create_database,
            EXISTS (
              SELECT 1
                FROM unnest(current_schemas(false)) AS s(schema_name)
               WHERE s.schema_name::text NOT IN ('pg_catalog', 'information_schema', 'public')
                 AND has_schema_privilege(current_user::text, s.schema_name::text, 'CREATE')
            ) AS can_create_runtime_schema
       FROM pg_roles r
      WHERE r.rolname = current_user`,
  );
  const currentUser = String(row?.current_user_name ?? '');
  const sessionUser = String(row?.session_user_name ?? '');
  const isSuperuser = Boolean(row?.is_superuser);
  const canCreateDatabase = Boolean(row?.can_create_database);
  const canCreateRuntimeSchema = Boolean(row?.can_create_runtime_schema);
  const configuredMigrator = (process.env.DATABASE_MIGRATOR_ROLE ?? '').trim().toLowerCase();
  const lowered = currentUser.toLowerCase();
  const roleLooksLikeMigrator =
    isSuperuser ||
    lowered === 'postgres' ||
    (configuredMigrator !== '' && lowered === configuredMigrator) ||
    /(?:^|_)migrator$/.test(lowered);
  return {
    currentUser,
    sessionUser,
    isSuperuser,
    canCreateDatabase,
    canCreateRuntimeSchema,
    roleLooksLikeMigrator,
  };
}

/**
 * Verifies the runtime account is not a superuser/migrator and has no DDL
 * privileges on the database or runtime schemas. Throws by default; pass
 * allowSuperuser/allowCreateDatabase for isolated local test databases.
 */
export async function assertRuntimeDatabaseRole(
  db: DbClient,
  options: {
    allowSuperuser?: boolean;
    allowCreateDatabase?: boolean;
    allowSchemaCreate?: boolean;
  } = {},
): Promise<DatabaseRoleReport> {
  const report = await inspectDatabaseRole(db);
  const reasons: string[] = [];
  if (report.isSuperuser && !options.allowSuperuser) reasons.push('superuser');
  if (report.canCreateDatabase && !options.allowCreateDatabase) reasons.push('database_create');
  if (report.canCreateRuntimeSchema && !options.allowSchemaCreate) reasons.push('schema_create');
  if (report.roleLooksLikeMigrator && !options.allowSuperuser) reasons.push('migrator_role');
  if (reasons.length > 0) {
    throw new Error(
      `RUNTIME_DB_ROLE_FORBIDDEN: current_user=${report.currentUser} reasons=${reasons.join(',')}`,
    );
  }
  return report;
}

export function buildScopedActionKey(
  endpoint: string,
  attemptId: string,
  resourceKey: string,
  rawActionId: string,
): string {
  return `${endpoint}|${attemptId}|${resourceKey}|${rawActionId}`;
}

// Practice examples and test personas have a separate learning history in
// isolated PostgreSQL schemas. Tests keep an ephemeral random demo namespace
// (created/migrated and dropped by the test role). Non-test runtimes use the
// fixed DEMO_NAMESPACE pre-provisioned by the migrator and never issue DDL.
export function demoStore(db: DbClient): DbClient {
  const root = rootOf(db);
  if (root.isDemo) return root.client;
  if (root.closed) throw new Error('DB_CLIENT_CLOSED');
  if (!root.demo) {
    if (root.isTest) {
      const base = `demo_${crypto.randomBytes(6).toString('hex')}`;
      const namespace: DbNamespace = {
        core: base,
        ai: `${base}_ai`,
        ops: `${base}_ops`,
      };
      const demo = createRootState({
        url: root.url,
        namespace,
        isTest: true,
        isDemo: true,
        cleanupSchemas: [namespace.core, namespace.ai, namespace.ops],
        seedDefaultUser: true,
        migrate: true,
      });
      demo.demoOwner = root;
      root.demo = demo;
    } else {
      const demo = createRootState({
        url: root.url,
        namespace: DEMO_NAMESPACE,
        isTest: false,
        isDemo: true,
        cleanupSchemas: null,
        seedDefaultUser: true,
        migrate: false,
      });
      demo.demoOwner = root;
      root.demo = demo;
    }
  }
  return root.demo.client;
}

export async function closeDemoStore(db: DbClient): Promise<void> {
  const root = rootOf(db);
  const demo = root.isDemo ? root : root.demo;
  if (!demo) return;
  if (root.demo === demo) root.demo = undefined;
  await closeRootState(demo);
}
