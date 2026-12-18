import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';

export interface DbNamespace {
  core: string;
  ai: string;
  ops: string;
}

export type MigrationDomain = 'core' | 'ai' | 'ops';

interface LoadedMigration {
  version: string;
  name: string;
  sql: string;
  checksum: string;
  domain: MigrationDomain;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(THIS_DIR, 'migrations');
const MIGRATION_TABLE = 'schema_migrations';
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

const EXTERNAL_SCHEMA_FILES: Array<{
  version: string;
  name: string;
  url: string;
  defaultDomain: MigrationDomain;
}> = [
  { version: 'external_auth_schema', name: 'server/auth/schema.sql', url: '../auth/schema.sql', defaultDomain: 'core' },
  { version: 'external_tutor_schema', name: 'server/services/tutor/schema.sql', url: '../services/tutor/schema.sql', defaultDomain: 'ai' },
  { version: 'external_guidance_sql', name: 'server/services/guidance.sql', url: '../services/guidance.sql', defaultDomain: 'ai' },
  { version: 'external_practice_sql', name: 'server/services/practice.sql', url: '../services/practice.sql', defaultDomain: 'core' },
  { version: 'external_search_schema', name: 'server/services/search/schema.sql', url: '../services/search/schema.sql', defaultDomain: 'core' },
];

export function validateNamespaceName(name: string): string {
  if (!SAFE_IDENTIFIER.test(name) || name.length > 63) {
    throw new Error(`INVALID_PG_NAMESPACE: ${name}`);
  }
  return name;
}

export function quoteIdentifier(name: string): string {
  validateNamespaceName(name);
  return `"${name}"`;
}

function qualified(schema: string, table: string): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
}

export function searchPathForNamespace(namespace: DbNamespace): string {
  return [
    validateNamespaceName(namespace.core),
    validateNamespaceName(namespace.ai),
    validateNamespaceName(namespace.ops),
    'public',
  ].join(',');
}

function searchPathForDomain(namespace: DbNamespace, domain: MigrationDomain): string {
  const ordered =
    domain === 'ai'
      ? [namespace.ai, namespace.core, namespace.ops]
      : domain === 'ops'
        ? [namespace.ops, namespace.core, namespace.ai]
        : [namespace.core, namespace.ai, namespace.ops];
  return [...ordered.map(validateNamespaceName), 'public'].join(',');
}

export async function ensureNamespaces(pool: Pool, namespace: DbNamespace): Promise<void> {
  const wanted = [
    validateNamespaceName(namespace.core),
    validateNamespaceName(namespace.ai),
    validateNamespaceName(namespace.ops),
  ];
  const existingRows = await pool.query<{ schema_name: string }>(
    `SELECT nspname AS schema_name FROM pg_catalog.pg_namespace WHERE nspname::text = ANY($1::text[])`,
    [wanted],
  );
  const existing = new Set(existingRows.rows.map((row) => String(row.schema_name)));
  for (const name of wanted) {
    if (existing.has(name)) continue;
    try {
      await pool.query(`CREATE SCHEMA ${quoteIdentifier(name)}`);
    } catch (err) {
      let code: unknown;
      if (err && typeof err === 'object' && 'code' in err) code = err.code;
      if (code === '42P06') continue; // duplicate_schema: concurrently created
      throw new Error(
        `UNABLE_TO_CREATE_SCHEMA ${name}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
}

function parseDomainDirective(sql: string, fallback: MigrationDomain): MigrationDomain {
  const match = /^\s*--\s*target-schema:\s*(core|ai|ops)\s*$/im.exec(sql);
  return match ? (match[1] as MigrationDomain) : fallback;
}

function checksumOf(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

let cachedBaseMigrations: LoadedMigration[] | null = null;

function loadBaseMigrations(): LoadedMigration[] {
  if (cachedBaseMigrations) return cachedBaseMigrations;
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(`MIGRATIONS_DIR_NOT_FOUND: ${MIGRATIONS_DIR}`);
  }
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  const loaded = files.map((fileName) => {
    const fullPath = path.join(MIGRATIONS_DIR, fileName);
    const sql = fs.readFileSync(fullPath, 'utf8');
    return {
      version: fileName.replace(/\.sql$/, ''),
      name: `server/db/migrations/${fileName}`,
      sql,
      checksum: checksumOf(sql),
      domain: parseDomainDirective(sql, 'core'),
    };
  });
  cachedBaseMigrations = loaded;
  return loaded;
}

function loadExternalMigrations(): LoadedMigration[] {
  const loaded: LoadedMigration[] = [];
  for (const def of EXTERNAL_SCHEMA_FILES) {
    const fullPath = fileURLToPath(new URL(def.url, import.meta.url));
    if (!fs.existsSync(fullPath)) continue;
    const sql = fs.readFileSync(fullPath, 'utf8');
    loaded.push({
      version: def.version,
      name: def.name,
      sql,
      checksum: checksumOf(sql),
      domain: parseDomainDirective(sql, def.defaultDomain),
    });
  }
  return loaded;
}

function loadAllMigrations(): LoadedMigration[] {
  const base = loadBaseMigrations();
  const earlyBase = base.filter((migration) => Number.parseInt(migration.version, 10) <= 3);
  const lateBase = base.filter((migration) => Number.parseInt(migration.version, 10) > 3);
  return [...earlyBase, ...loadExternalMigrations(), ...lateBase];
}

export interface ExpectedMigration {
  version: string;
  name: string;
  checksum: string;
}

/** Read-only view used by runtime/worker readiness checks; never modifies the DB. */
export function listExpectedMigrations(): ExpectedMigration[] {
  return loadAllMigrations().map((migration) => ({
    version: migration.version,
    name: migration.name,
    checksum: migration.checksum,
  }));
}

async function applyMigration(
  client: PoolClient,
  namespace: DbNamespace,
  migration: LoadedMigration,
): Promise<void> {
  const searchPath = searchPathForDomain(namespace, migration.domain);
  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('search_path', $1, true)`, [searchPath]);
    await client.query(migration.sql);
    await client.query(
      `INSERT INTO ${qualified(namespace.ops, MIGRATION_TABLE)} (version, name, checksum)
       VALUES ($1, $2, $3)`,
      [migration.version, migration.name, migration.checksum],
    );
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback failure; surface the original migration error
    }
    throw new Error(
      `MIGRATION_FAILED ${migration.name}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export async function migrateDatabase(pool: Pool, namespace: DbNamespace): Promise<void> {
  searchPathForNamespace(namespace); // validate identifiers early
  const client = await pool.connect();
  const lockKey = `inkprep:migrations:${namespace.core}:${namespace.ai}:${namespace.ops}`;
  let lockAcquired = false;
  let unlockSucceeded = true;
  try {
    await client.query(`SELECT pg_advisory_lock(hashtextextended($1::text, 0::bigint))`, [lockKey]);
    lockAcquired = true;
    const migrationTable = qualified(namespace.ops, MIGRATION_TABLE);
    const existsResult = await client.query<{ present: boolean }>(
      `SELECT to_regclass($1) IS NOT NULL AS present`,
      [migrationTable],
    );
    if (!existsResult.rows[0]?.present) {
      await client.query(
        `CREATE TABLE ${migrationTable} (
           version TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           checksum TEXT NOT NULL,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`,
      );
    }
    const appliedRows = await client.query<{ version: string; checksum: string }>(
      `SELECT version, checksum FROM ${migrationTable}`,
    );
    const applied = new Map(appliedRows.rows.map((row) => [String(row.version), String(row.checksum)]));

    for (const migration of loadAllMigrations()) {
      const priorChecksum = applied.get(migration.version);
      if (priorChecksum !== undefined) {
        if (priorChecksum !== migration.checksum) {
          throw new Error(
            `MIGRATION_CHECKSUM_MISMATCH ${migration.name} (${migration.version}): applied=${priorChecksum} current=${migration.checksum}`,
          );
        }
        continue;
      }
      await applyMigration(client, namespace, migration);
      applied.set(migration.version, migration.checksum);
    }
  } finally {
    if (lockAcquired) {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtextextended($1::text, 0::bigint))`, [lockKey]);
      } catch {
        unlockSucceeded = false;
      }
    }
    client.release(unlockSucceeded ? undefined : true);
  }
}

/** Read-only helper for migration tools/reporting. */
export function listKnownMigrationNames(): string[] {
  return loadAllMigrations().map((m) => m.name);
}
