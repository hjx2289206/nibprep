import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openRuntimeDatabase, type DbClient } from '../db/database.js';
import { SCHEMA_TABLE_NAMES } from '../db/schema.js';
import {
  verifySqliteSnapshotAgainstPg,
  type MigrationVerificationReport,
} from './migrate-sqlite-to-pg.js';
import { hashFileSha256 } from './sqlite-snapshot.js';

export interface RecoveryReport {
  sourceSnapshotPath: string;
  sourceSnapshotSha256: string;
  outputPath: string;
  outputSha256: string;
  restoredAt: string;
  tables: string[];
  rowsByTable: Record<string, number>;
  totalRows: number;
  pgOnlyTables: string[];
  pgOnlyColumns: Record<string, string[]>;
  verification: MigrationVerificationReport;
}

type SqliteValue = string | number | null;

function quoteSqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function listTables(sqlite: DatabaseSync): string[] {
  const rows = sqlite
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
    )
    .all() as unknown as Array<{ name?: unknown }>;
  return rows.map((row) => String(row.name ?? '')).filter((name) => name.length > 0);
}

function listColumns(sqlite: DatabaseSync, table: string): string[] {
  const rows = sqlite
    .prepare(`PRAGMA table_info(${quoteSqlIdentifier(table)})`)
    .all() as unknown as Array<{ name?: unknown }>;
  return rows.map((row) => String(row.name ?? '')).filter((name) => name.length > 0);
}

function orderTables(tables: string[]): string[] {
  const known = new Map<string, number>(
    SCHEMA_TABLE_NAMES.map((name, index): [string, number] => [name, index]),
  );
  const base = tables
    .filter((table) => known.has(table))
    .sort((a, b) => (known.get(a) ?? 0) - (known.get(b) ?? 0));
  const extra = tables.filter((table) => !known.has(table)).sort();
  return [...base, ...extra];
}

function toSqliteValue(value: unknown, location: string): SqliteValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value) || typeof value === 'object') {
    return JSON.stringify(value);
  }
  throw new Error(`UNSUPPORTED_PG_VALUE ${location}: ${typeof value}`);
}

export async function recoverPgToSqlite(options: {
  snapshotPath: string;
  outputPath: string;
  db: DbClient;
}): Promise<RecoveryReport> {
  const sourcePath = path.resolve(options.snapshotPath);
  const outputPath = path.resolve(options.outputPath);
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`SQLITE_SNAPSHOT_NOT_FOUND: ${sourcePath}`);
  }
  if (sourcePath === outputPath) {
    throw new Error('RECOVERY_OUTPUT_MUST_DIFFER_FROM_SOURCE_SNAPSHOT');
  }
  if (fs.existsSync(outputPath)) {
    throw new Error(`RECOVERY_OUTPUT_EXISTS: ${outputPath}`);
  }
  const sourceHashBefore = hashFileSha256(sourcePath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.copyFileSync(sourcePath, outputPath, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(outputPath, 0o644);

  const rowsByTable: Record<string, number> = {};
  const pgOnlyColumns: Record<string, string[]> = {};
  const sqlite = new DatabaseSync(outputPath);
  try {
    sqlite.exec('PRAGMA busy_timeout = 5000;');
    sqlite.exec('PRAGMA foreign_keys = OFF;');
    const tables = orderTables(listTables(sqlite));
    if (tables.length === 0) throw new Error('RECOVERY_SNAPSHOT_HAS_NO_TABLES');

    const columnsByTable = new Map<string, string[]>();
    for (const table of tables) {
      columnsByTable.set(table, listColumns(sqlite, table));
    }

    const pgCatalogRows = await options.db.query<{ table_name: string }>(
      `SELECT DISTINCT table_name
       FROM information_schema.tables
       WHERE table_schema::text = ANY(
         ARRAY(SELECT unnest(current_schemas(false))::text EXCEPT SELECT 'public'::text
               EXCEPT SELECT 'information_schema'::text)
       ) AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'`,
    );
    const pgTables = new Set(pgCatalogRows.map((row) => String(row.table_name)));
    const missingInPg = tables.filter((table) => !pgTables.has(table));
    if (missingInPg.length > 0) {
      throw new Error(`SQLITE_TABLES_MISSING_IN_PG: ${missingInPg.join(', ')}`);
    }

    const pgColumnRows = await options.db.query<{
      table_schema: string;
      table_name: string;
      column_name: string;
    }>(
      `SELECT table_schema, table_name, column_name
       FROM information_schema.columns
       WHERE table_schema::text = ANY(
         ARRAY(SELECT unnest(current_schemas(false))::text EXCEPT SELECT 'public'::text
               EXCEPT SELECT 'information_schema'::text)
       )
       ORDER BY table_schema, table_name, ordinal_position`,
    );
    const pgColumnsByTable = new Map<string, Set<string>>();
    for (const row of pgColumnRows) {
      const table = String(row.table_name);
      if (!pgColumnsByTable.has(table)) pgColumnsByTable.set(table, new Set());
      pgColumnsByTable.get(table)?.add(String(row.column_name));
    }
    for (const table of tables) {
      const sqliteColumns = new Set(columnsByTable.get(table) ?? []);
      const extras = [...(pgColumnsByTable.get(table) ?? new Set<string>())]
        .filter((column) => !sqliteColumns.has(column))
        .sort();
      if (extras.length > 0) pgOnlyColumns[table] = extras;
    }

    const pgRowsByTable = new Map<string, Array<Record<string, unknown>>>();
    for (const table of tables) {
      const columns = columnsByTable.get(table) ?? [];
      const selectSql = `SELECT ${columns.map(quoteSqlIdentifier).join(', ')} FROM ${quoteSqlIdentifier(table)}`;
      const pgRows = await options.db.query<Record<string, unknown>>(selectSql);
      rowsByTable[table] = pgRows.length;
      pgRowsByTable.set(table, pgRows);
    }

    sqlite.exec('BEGIN IMMEDIATE');
    try {
      for (const table of [...tables].reverse()) {
        sqlite.exec(`DELETE FROM ${quoteSqlIdentifier(table)}`);
      }
      for (const table of tables) {
        const columns = columnsByTable.get(table) ?? [];
        if (columns.length === 0) continue;
        const pgRows = pgRowsByTable.get(table) ?? [];
        const insertSql = `INSERT INTO ${quoteSqlIdentifier(table)} (${columns
          .map(quoteSqlIdentifier)
          .join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
        const statement = sqlite.prepare(insertSql);
        for (let rowIndex = 0; rowIndex < pgRows.length; rowIndex++) {
          const pgRow = pgRows[rowIndex];
          const values: SqliteValue[] = columns.map((column) =>
            toSqliteValue(pgRow[column], `${table}.${column}#${rowIndex}`),
          );
          statement.run(...values);
        }
      }
      const violations = sqlite
        .prepare('PRAGMA foreign_key_check')
        .all() as unknown as Array<Record<string, unknown>>;
      if (violations.length > 0) {
        throw new Error(`RECOVERY_FOREIGN_KEY_VIOLATIONS: ${violations.length}`);
      }
      sqlite.exec('COMMIT');
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK');
      } catch {
        // ignore rollback failure; original recovery error wins
      }
      throw err;
    }
  } finally {
    sqlite.close();
  }

  fs.chmodSync(outputPath, 0o444);
  const sourceHashAfter = hashFileSha256(sourcePath);
  if (sourceHashBefore !== sourceHashAfter) {
    throw new Error('SQLITE_SOURCE_SNAPSHOT_CHANGED_DURING_RECOVERY');
  }
  const outputSha256 = hashFileSha256(outputPath);
  const verification = await verifySqliteSnapshotAgainstPg(outputPath, options.db);
  const pgOnlyRows = await options.db.query<{ table_name: string }>(
    `SELECT DISTINCT table_name
     FROM information_schema.tables
     WHERE table_schema::text = ANY(
       ARRAY(SELECT unnest(current_schemas(false))::text EXCEPT SELECT 'public'::text
             EXCEPT SELECT 'information_schema'::text)
     ) AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'
     ORDER BY table_name ASC`,
  );
  const restoredSet = new Set(Object.keys(rowsByTable));
  const pgOnlyTables = pgOnlyRows
    .map((row) => String(row.table_name))
    .filter((table) => !restoredSet.has(table));

  return {
    sourceSnapshotPath: sourcePath,
    sourceSnapshotSha256: sourceHashBefore,
    outputPath,
    outputSha256,
    restoredAt: new Date().toISOString(),
    tables: Object.keys(rowsByTable),
    rowsByTable,
    totalRows: Object.values(rowsByTable).reduce((sum, count) => sum + count, 0),
    pgOnlyTables,
    pgOnlyColumns,
    verification,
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
    const snapshotPath = args.get('snapshot');
    const outputPath = args.get('out');
    if (!snapshotPath || snapshotPath === 'true' || !outputPath || outputPath === 'true') {
      throw new Error(
        'Usage: tsx server/scripts/recover-pg-to-sqlite.ts --snapshot <sealed.sqlite> --out <recovered-new.sqlite> --database-url <url>',
      );
    }
    const explicitUrl = args.get('database-url');
    const url = explicitUrl && explicitUrl !== 'true' ? explicitUrl : process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is required (PostgreSQL connection string)');
    const db = await openRuntimeDatabase(url, { seedDefaultUser: false });
    try {
      const report = await recoverPgToSqlite({ snapshotPath, outputPath, db });
      console.log(JSON.stringify(report, null, 2));
      if (!report.verification.ok) process.exitCode = 1;
    } finally {
      await db.close();
    }
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
