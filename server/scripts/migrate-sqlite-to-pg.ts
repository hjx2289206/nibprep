import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openRuntimeDatabase, type DbClient } from '../db/database.js';
import { SCHEMA_TABLE_NAMES } from '../db/schema.js';
import { hashFileSha256 } from './sqlite-snapshot.js';

export interface SqliteColumnInfo {
  name: string;
  declaredType: string;
  notNull: boolean;
  primaryKey: boolean;
}

export interface PgColumnInfo {
  name: string;
  dataType: string;
  udtName: string;
  nullable: boolean;
  hasDefault: boolean;
  position: number;
}

export interface PgTableMeta {
  schema: string;
  columns: PgColumnInfo[];
}

export interface TableVerification {
  table: string;
  sourceRowCount: number;
  pgRowCount: number;
  sourceChecksum: string;
  pgChecksum: string;
  match: boolean;
  sourceOnlyColumns: string[];
  pgOnlyColumns: string[];
}

export interface MigrationVerificationReport {
  snapshotPath: string;
  snapshotSha256: string;
  ok: boolean;
  tables: TableVerification[];
  missingSourceTablesInPg: string[];
  pgOnlyTables: string[];
  totalSourceRows: number;
  verifiedAt: string;
}

export interface SqliteImportReport {
  snapshotPath: string;
  snapshotSha256: string;
  tables: string[];
  rowsByTable: Record<string, number>;
  totalRows: number;
  verification: MigrationVerificationReport | null;
}

type NormalizedSqlValue = string | number | boolean | null;

interface PreparedTable {
  table: string;
  columns: string[];
  rows: NormalizedSqlValue[][];
}

interface PgCatalog {
  schemas: string[];
  tables: Map<string, PgTableMeta>;
  allTableNames: string[];
}

function quoteSqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function listSourceTables(sqlite: DatabaseSync): string[] {
  const rows = sqlite
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
    )
    .all() as unknown as Array<{ name?: unknown }>;
  return rows.map((row) => String(row.name ?? '')).filter((name) => name.length > 0);
}

function readSourceColumns(sqlite: DatabaseSync, table: string): SqliteColumnInfo[] {
  const rows = sqlite
    .prepare(`PRAGMA table_info(${quoteSqlIdentifier(table)})`)
    .all() as unknown as Array<{
    name?: unknown;
    type?: unknown;
    notnull?: unknown;
    pk?: unknown;
  }>;
  return rows.map((row) => ({
    name: String(row.name ?? ''),
    declaredType: String(row.type ?? ''),
    notNull: Number(row.notnull ?? 0) === 1,
    primaryKey: Number(row.pk ?? 0) > 0,
  }));
}

function orderSourceTables(sourceTables: string[]): string[] {
  const known = new Map<string, number>(
    SCHEMA_TABLE_NAMES.map((name, index): [string, number] => [name, index]),
  );
  const base = sourceTables
    .filter((table) => known.has(table))
    .sort((a, b) => (known.get(a) ?? 0) - (known.get(b) ?? 0));
  const extra = sourceTables.filter((table) => !known.has(table)).sort();
  return [...base, ...extra];
}

async function loadPgCatalog(db: DbClient): Promise<PgCatalog> {
  const schemaRows = await db.query<{ schema_name: string }>(
    `SELECT unnest(current_schemas(false)) AS schema_name`,
  );
  const schemas = schemaRows
    .map((row) => String(row.schema_name))
    .filter(
      (name) => name !== 'public' && name !== 'information_schema' && !name.startsWith('pg_'),
    );
  if (schemas.length === 0) {
    throw new Error('PG_CONTROLLED_SCHEMAS_NOT_FOUND');
  }
  const schemaRank = new Map<string, number>(
    schemas.map((name, index): [string, number] => [name, index]),
  );
  const tableRows = await db.query<{ table_schema: string; table_name: string }>(
    `SELECT table_schema, table_name
     FROM information_schema.tables
     WHERE table_schema::text = ANY($1::text[]) AND table_type = 'BASE TABLE'`,
    [schemas],
  );
  const chosenSchema = new Map<string, string>();
  for (const row of tableRows) {
    const table = String(row.table_name);
    if (table === 'schema_migrations') continue;
    const schema = String(row.table_schema);
    const prior = chosenSchema.get(table);
    if (
      prior === undefined ||
      (schemaRank.get(schema) ?? Number.MAX_SAFE_INTEGER) <
        (schemaRank.get(prior) ?? Number.MAX_SAFE_INTEGER)
    ) {
      chosenSchema.set(table, schema);
    }
  }
  const columnRows = await db.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    udt_name: string;
    is_nullable: string;
    column_default: string | null;
    ordinal_position: number;
  }>(
    `SELECT table_schema, table_name, column_name, data_type, udt_name, is_nullable, column_default, ordinal_position
     FROM information_schema.columns
     WHERE table_schema::text = ANY($1::text[])
     ORDER BY table_schema, table_name, ordinal_position`,
    [schemas],
  );
  const columnsByTable = new Map<string, PgColumnInfo[]>();
  for (const table of chosenSchema.keys()) columnsByTable.set(table, []);
  for (const row of columnRows) {
    const table = String(row.table_name);
    const schema = String(row.table_schema);
    if (chosenSchema.get(table) !== schema) continue;
    const list = columnsByTable.get(table);
    if (!list) continue;
    list.push({
      name: String(row.column_name),
      dataType: String(row.data_type),
      udtName: String(row.udt_name),
      nullable: String(row.is_nullable) === 'YES',
      hasDefault: row.column_default !== null && row.column_default !== undefined,
      position: Number(row.ordinal_position),
    });
  }
  const tables = new Map<string, PgTableMeta>();
  for (const [table, schema] of chosenSchema) {
    tables.set(table, { schema, columns: columnsByTable.get(table) ?? [] });
  }
  return {
    schemas,
    tables,
    allTableNames: [...chosenSchema.keys()].sort(),
  };
}

function convertSqliteValue(
  rawValue: unknown,
  table: string,
  column: string,
  pgColumn: PgColumnInfo,
  rowIndex: number,
): NormalizedSqlValue {
  if (rawValue === null || rawValue === undefined) return null;
  const type = pgColumn.dataType.toLowerCase();
  const location = `${table}.${column}#${rowIndex}`;
  if (rawValue instanceof Uint8Array) {
    throw new Error(`UNSUPPORTED_BLOB_VALUE ${location}`);
  }
  if (type === 'integer' || type === 'bigint' || type === 'smallint') {
    let num: number;
    if (typeof rawValue === 'bigint') {
      num = Number(rawValue);
    } else if (typeof rawValue === 'number') {
      num = rawValue;
    } else if (typeof rawValue === 'string' && /^-?\d+$/.test(rawValue.trim())) {
      num = Number(rawValue.trim());
    } else {
      throw new Error(`TYPE_MISMATCH ${location}: expected integer, got ${typeof rawValue}`);
    }
    if (!Number.isSafeInteger(num)) {
      throw new Error(`INTEGER_OUT_OF_SAFE_RANGE ${location}: ${String(rawValue)}`);
    }
    return num;
  }
  if (type === 'double precision' || type === 'real' || type === 'numeric') {
    let num: number;
    if (typeof rawValue === 'bigint') num = Number(rawValue);
    else if (typeof rawValue === 'number') num = rawValue;
    else if (typeof rawValue === 'string' && rawValue.trim() !== '') num = Number(rawValue);
    else throw new Error(`TYPE_MISMATCH ${location}: expected numeric, got ${typeof rawValue}`);
    if (!Number.isFinite(num)) {
      throw new Error(`NON_FINITE_NUMBER ${location}: ${String(rawValue)}`);
    }
    return num;
  }
  if (type === 'boolean') {
    if (typeof rawValue === 'boolean') return rawValue;
    if (rawValue === 0 || rawValue === '0') return false;
    if (rawValue === 1 || rawValue === '1') return true;
    throw new Error(`TYPE_MISMATCH ${location}: expected boolean, got ${String(rawValue)}`);
  }
  if (type === 'jsonb' || type === 'json') {
    if (typeof rawValue !== 'string') {
      throw new Error(`TYPE_MISMATCH ${location}: expected JSON text, got ${typeof rawValue}`);
    }
    try {
      JSON.parse(rawValue);
    } catch (err) {
      throw new Error(
        `INVALID_JSON_TEXT ${location}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return rawValue;
  }
  if (type === 'text' || type === 'character varying' || type === 'character') {
    let text: string;
    if (typeof rawValue === 'string') text = rawValue;
    else if (typeof rawValue === 'number' || typeof rawValue === 'bigint') text = String(rawValue);
    else throw new Error(`TYPE_MISMATCH ${location}: expected text, got ${typeof rawValue}`);
    if (column.endsWith('_json') && text.length > 0) {
      try {
        JSON.parse(text);
      } catch (err) {
        throw new Error(
          `INVALID_JSON_TEXT ${location}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return text;
  }
  throw new Error(`UNSUPPORTED_TARGET_TYPE ${location}: ${pgColumn.dataType}`);
}

function readAndPrepareTable(
  sqlite: DatabaseSync,
  table: string,
  meta: PgTableMeta,
): PreparedTable {
  const sourceColumns = readSourceColumns(sqlite, table);
  if (sourceColumns.length === 0) {
    throw new Error(`SOURCE_TABLE_HAS_NO_COLUMNS ${table}`);
  }
  const pgByName = new Map<string, PgColumnInfo>(meta.columns.map((column) => [column.name, column]));
  const sourceNames = new Set(sourceColumns.map((column) => column.name));
  for (const column of sourceColumns) {
    if (!pgByName.has(column.name)) {
      throw new Error(`SOURCE_COLUMN_NOT_IN_PG ${table}.${column.name}`);
    }
  }
  for (const pgColumn of meta.columns) {
    if (!sourceNames.has(pgColumn.name) && !pgColumn.nullable && !pgColumn.hasDefault) {
      throw new Error(`SOURCE_MISSING_REQUIRED_COLUMN ${table}.${pgColumn.name}`);
    }
  }
  const columns = sourceColumns.map((column) => column.name);
  const selectSql = `SELECT ${columns.map(quoteSqlIdentifier).join(', ')} FROM ${quoteSqlIdentifier(table)}`;
  const rawRows = sqlite.prepare(selectSql).all() as unknown as Array<Record<string, unknown>>;
  const rows = rawRows.map((rawRow, rowIndex) =>
    columns.map((columnName) => {
      const pgColumn = pgByName.get(columnName);
      if (!pgColumn) throw new Error(`SOURCE_COLUMN_NOT_IN_PG ${table}.${columnName}`);
      return convertSqliteValue(rawRow[columnName], table, columnName, pgColumn, rowIndex);
    }),
  );
  return { table, columns, rows };
}

function canonicalCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    const num = Number(value);
    return Number.isSafeInteger(num) ? num : value.toString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value) || typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function sha256Lines(lines: string[]): string {
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

export async function verifySqliteSnapshotAgainstPg(
  snapshotPath: string,
  db: DbClient,
): Promise<MigrationVerificationReport> {
  const resolvedPath = path.resolve(snapshotPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`SQLITE_SNAPSHOT_NOT_FOUND: ${resolvedPath}`);
  }
  const shaBefore = hashFileSha256(resolvedPath);
  const sqlite = new DatabaseSync(resolvedPath, { readOnly: true });
  try {
    const sourceTables = listSourceTables(sqlite);
    const catalog = await loadPgCatalog(db);
    const missingSourceTablesInPg = sourceTables
      .filter((table) => !catalog.tables.has(table))
      .sort();
    const verifiedTables: TableVerification[] = [];
    const ordered = orderSourceTables(sourceTables);
    for (const table of ordered) {
      const meta = catalog.tables.get(table);
      if (!meta) continue;
      const prepared = readAndPrepareTable(sqlite, table, meta);
      const selectSql = `SELECT ${prepared.columns
        .map(quoteSqlIdentifier)
        .join(', ')} FROM ${quoteSqlIdentifier(table)}`;
      const pgRows = await db.query<Record<string, unknown>>(selectSql);
      const sourceLines = prepared.rows
        .map((row) => JSON.stringify(row.map(canonicalCell)))
        .sort();
      const pgLines = pgRows
        .map((row) =>
          JSON.stringify(prepared.columns.map((column) => canonicalCell(row[column]))),
        )
        .sort();
      const sourceChecksum = sha256Lines(sourceLines);
      const pgChecksum = sha256Lines(pgLines);
      const rowsMatch =
        sourceLines.length === pgLines.length &&
        sourceLines.every((line, index) => line === pgLines[index]);
      const sourceColumnSet = new Set(prepared.columns);
      verifiedTables.push({
        table,
        sourceRowCount: prepared.rows.length,
        pgRowCount: pgRows.length,
        sourceChecksum,
        pgChecksum,
        match: rowsMatch && sourceChecksum === pgChecksum,
        sourceOnlyColumns: [],
        pgOnlyColumns: meta.columns
          .map((column) => column.name)
          .filter((name) => !sourceColumnSet.has(name))
          .sort(),
      });
    }
    const sourceSet = new Set(sourceTables);
    const pgOnlyTables = catalog.allTableNames.filter((table) => !sourceSet.has(table));
    const shaAfter = hashFileSha256(resolvedPath);
    if (shaBefore !== shaAfter) {
      throw new Error('SQLITE_SNAPSHOT_CHANGED_DURING_VERIFICATION');
    }
    const totalSourceRows = verifiedTables.reduce((sum, table) => sum + table.sourceRowCount, 0);
    return {
      snapshotPath: resolvedPath,
      snapshotSha256: shaBefore,
      ok:
        missingSourceTablesInPg.length === 0 &&
        verifiedTables.every((table) => table.match),
      tables: verifiedTables,
      missingSourceTablesInPg,
      pgOnlyTables,
      totalSourceRows,
      verifiedAt: new Date().toISOString(),
    };
  } finally {
    sqlite.close();
  }
}

export async function importSqliteSnapshotToPg(
  snapshotPath: string,
  db: DbClient,
  options?: { verify?: boolean },
): Promise<SqliteImportReport> {
  const resolvedPath = path.resolve(snapshotPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`SQLITE_SNAPSHOT_NOT_FOUND: ${resolvedPath}`);
  }
  const shaBefore = hashFileSha256(resolvedPath);
  const sqlite = new DatabaseSync(resolvedPath, { readOnly: true });
  try {
    const sourceTables = listSourceTables(sqlite);
    if (sourceTables.length === 0) {
      throw new Error('SQLITE_SNAPSHOT_HAS_NO_TABLES');
    }
    const catalog = await loadPgCatalog(db);
    const missingTables = sourceTables.filter((table) => !catalog.tables.has(table));
    if (missingTables.length > 0) {
      throw new Error(`SOURCE_TABLES_NOT_IN_PG: ${missingTables.join(', ')}`);
    }
    const ordered = orderSourceTables(sourceTables);

    const nonEmptyTables: Array<{ table: string; rows: number }> = [];
    for (const table of ordered) {
      const countRow = await db.queryOne<{ c: number }>(
        `SELECT COUNT(*) AS c FROM ${quoteSqlIdentifier(table)}`,
      );
      const rows = Number(countRow?.c ?? 0);
      if (rows > 0) nonEmptyTables.push({ table, rows });
    }
    if (nonEmptyTables.length > 0) {
      throw new Error(
        `TARGET_NOT_EMPTY: ${nonEmptyTables.map((item) => `${item.table}=${item.rows}`).join(', ')}`,
      );
    }

    const preparedTables: PreparedTable[] = ordered.map((table) => {
      const meta = catalog.tables.get(table);
      if (!meta) throw new Error(`SOURCE_TABLES_NOT_IN_PG: ${table}`);
      return readAndPrepareTable(sqlite, table, meta);
    });

    const rowsByTable: Record<string, number> = {};
    for (const prepared of preparedTables) rowsByTable[prepared.table] = 0;

    await db.withTransaction(async (tx) => {
      for (const prepared of preparedTables) {
        if (prepared.rows.length === 0) continue;
        const columns = prepared.columns;
        const columnList = columns.map(quoteSqlIdentifier).join(', ');
        const maxRowsPerInsert = Math.max(1, Math.floor(60_000 / Math.max(1, columns.length)));
        let inserted = 0;
        for (let start = 0; start < prepared.rows.length; start += maxRowsPerInsert) {
          const chunk = prepared.rows.slice(start, start + maxRowsPerInsert);
          const params: unknown[] = [];
          const valueGroups: string[] = [];
          for (const row of chunk) {
            const placeholders = row.map((value) => {
              params.push(value);
              return `$${params.length}`;
            });
            valueGroups.push(`(${placeholders.join(', ')})`);
          }
          const result = await tx.execute(
            `INSERT INTO ${quoteSqlIdentifier(prepared.table)} (${columnList}) VALUES ${valueGroups.join(', ')}`,
            params,
          );
          inserted += result.rowCount;
        }
        if (inserted !== prepared.rows.length) {
          throw new Error(
            `IMPORT_ROWCOUNT_MISMATCH ${prepared.table}: expected ${prepared.rows.length}, inserted ${inserted}`,
          );
        }
        rowsByTable[prepared.table] = inserted;
      }
    });

    const shaAfter = hashFileSha256(resolvedPath);
    if (shaBefore !== shaAfter) {
      throw new Error('SQLITE_SNAPSHOT_CHANGED_DURING_IMPORT');
    }
    const verification =
      options?.verify === false
        ? null
        : await verifySqliteSnapshotAgainstPg(resolvedPath, db);
    return {
      snapshotPath: resolvedPath,
      snapshotSha256: shaBefore,
      tables: ordered,
      rowsByTable,
      totalRows: Object.values(rowsByTable).reduce((sum, count) => sum + count, 0),
      verification,
    };
  } finally {
    sqlite.close();
  }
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
    if (!snapshotPath || snapshotPath === 'true') {
      throw new Error(
        'Usage: tsx server/scripts/migrate-sqlite-to-pg.ts --snapshot <sealed.sqlite> [--verify-only] [--database-url <url>]',
      );
    }
    const explicitUrl = args.get('database-url');
    const url =
      explicitUrl && explicitUrl !== 'true'
        ? explicitUrl
        : process.env.MIGRATOR_DATABASE_URL?.trim();
    if (!url) {
      throw new Error(
        'MIGRATOR_DATABASE_URL or --database-url <migrator-url> is required for SQLite -> PostgreSQL import',
      );
    }
    const db = await openRuntimeDatabase(url, { seedDefaultUser: false });
    try {
      if (args.has('verify-only')) {
        const report = await verifySqliteSnapshotAgainstPg(snapshotPath, db);
        console.log(JSON.stringify(report, null, 2));
        if (!report.ok) process.exitCode = 1;
      } else {
        const report = await importSqliteSnapshotToPg(snapshotPath, db, {
          verify: !args.has('no-verify'),
        });
        console.log(JSON.stringify(report, null, 2));
        if (report.verification && !report.verification.ok) process.exitCode = 1;
      }
    } finally {
      await db.close();
    }
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
