import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openDatabase, type DbClient } from '../db/database.js';
import {
  GuidanceContentMismatchError,
  SYSTEM_GUIDANCE_CONTENT_SHA256,
  SYSTEM_GUIDANCE_ITEM_IDS,
  SYSTEM_GUIDANCE_PAPER_ID,
  readingGuidanceContentFingerprint,
  seedSystemGuidanceForPaper,
  type GuidanceSeedResult,
} from '../services/readingGuidance.js';

export interface SqliteGuidanceBackfillReport {
  paperId: string;
  paperVersion: string;
  sqlitePath: string;
  status: Exclude<GuidanceSeedResult['status'], 'skipped_version_moved'>;
  checkedItemIds: string[];
  insertedItemIds: string[];
  unchangedItemIds: string[];
}

interface SqlitePaperRow {
  paper_id: string;
  current_paper_version: string | null;
  exam: string | null;
  exam_year: number | null;
  is_fixture: number | null;
}

interface SqliteItemRow {
  paper_id: string;
  section_material_id: string | null;
  payload_json: string | null;
}

interface SqliteMaterialRow {
  paper_id: string;
  content_json: string | null;
}

/**
 * Explicit, provenance-checked backfill for SQLite-migrated old data.
 * - Opens the legacy SQLite file read-only; never modifies source data.
 * - Requires a real registered first paper version in both SQLite and PostgreSQL;
 *   refuses to guess @v1 or copy guidance to a different/later paper version.
 * - Compares the ten careful-reading items' source text fingerprints between
 *   SQLite, PostgreSQL and the guidance-authored baseline before writing rows.
 */
export async function backfillGuidanceFromSqlite(
  db: DbClient,
  options: { sqlitePath: string; paperId?: string },
): Promise<SqliteGuidanceBackfillReport> {
  const paperId = options.paperId ?? SYSTEM_GUIDANCE_PAPER_ID;
  if (paperId !== SYSTEM_GUIDANCE_PAPER_ID) {
    throw new Error(`GUIDANCE_PAPER_UNSUPPORTED: ${paperId}`);
  }
  const sqlitePath = path.resolve(options.sqlitePath);
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`SQLITE_FILE_NOT_FOUND: ${sqlitePath}`);
  }

  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const sqlitePaper = sqlite
      .prepare(
        `SELECT paper_id, current_paper_version, exam, exam_year, is_fixture
           FROM papers WHERE paper_id = ?`,
      )
      .get(paperId) as SqlitePaperRow | undefined;
    if (!sqlitePaper) throw new Error(`SQLITE_PAPER_NOT_FOUND: ${paperId}`);
    if (
      sqlitePaper.exam !== 'CET4' ||
      Number(sqlitePaper.exam_year) !== 2025 ||
      Number(sqlitePaper.is_fixture) === 1
    ) {
      throw new Error(`SQLITE_PAPER_SCOPE_MISMATCH: ${paperId}`);
    }
    const oldPaperVersion = sqlitePaper.current_paper_version
      ? String(sqlitePaper.current_paper_version).trim()
      : '';
    if (!oldPaperVersion) throw new Error(`SQLITE_PAPER_VERSION_MISSING: ${paperId}`);
    const oldVersionRows = sqlite
      .prepare(
        `SELECT paper_version FROM paper_versions
          WHERE paper_id = ?
          ORDER BY created_at ASC, paper_version ASC`,
      )
      .all(paperId) as unknown as Array<{ paper_version: string }>;
    if (oldVersionRows.length === 0) {
      throw new Error(`SQLITE_PAPER_VERSION_UNREGISTERED: ${oldPaperVersion}`);
    }
    if (!oldVersionRows.some((row) => String(row.paper_version) === oldPaperVersion)) {
      throw new Error(`SQLITE_PAPER_VERSION_UNREGISTERED: ${oldPaperVersion}`);
    }
    const oldFirstVersion = String(oldVersionRows[0].paper_version);
    if (oldFirstVersion !== oldPaperVersion) {
      throw new Error(
        `SQLITE_PAPER_VERSION_NOT_FIRST: ${oldPaperVersion} (first=${oldFirstVersion})`,
      );
    }

    const oldFingerprints = new Map<string, string>();
    const oldItemStmt = sqlite.prepare(
      `SELECT paper_id, section_material_id, payload_json
         FROM items WHERE item_id = ? AND paper_id = ?`,
    );
    const oldMaterialStmt = sqlite.prepare(
      `SELECT paper_id, content_json FROM materials WHERE material_id = ? AND paper_id = ?`,
    );
    for (const itemId of SYSTEM_GUIDANCE_ITEM_IDS) {
      const expected = SYSTEM_GUIDANCE_CONTENT_SHA256[itemId];
      if (!expected) throw new Error(`GUIDANCE_BASELINE_MISSING: ${itemId}`);
      const oldItem = oldItemStmt.get(itemId, paperId) as SqliteItemRow | undefined;
      if (!oldItem) throw new Error(`SQLITE_GUIDANCE_ITEM_MISSING: ${itemId}`);
      if (!oldItem.section_material_id) {
        throw new Error(`SQLITE_GUIDANCE_MATERIAL_MISSING: ${itemId}`);
      }
      if (oldItem.payload_json === null || oldItem.payload_json === undefined) {
        throw new Error(`SQLITE_GUIDANCE_SOURCE_EMPTY: ${itemId}`);
      }
      const oldMaterial = oldMaterialStmt.get(oldItem.section_material_id, paperId) as
        | SqliteMaterialRow
        | undefined;
      if (!oldMaterial || oldMaterial.content_json === null || oldMaterial.content_json === undefined) {
        throw new Error(`SQLITE_GUIDANCE_MATERIAL_MISSING: ${itemId}`);
      }
      const fingerprint = readingGuidanceContentFingerprint(
        oldItem.payload_json,
        oldMaterial.content_json,
      );
      if (fingerprint !== expected) {
        throw new GuidanceContentMismatchError(
          `sqlite ${itemId}: expected ${expected}, got ${fingerprint}`,
        );
      }
      oldFingerprints.set(itemId, fingerprint);
    }

    return await db.withTransaction(async (tx) => {
      const pgPaper = await tx.queryOne<{
        current_paper_version: string | null;
        exam: string | null;
        exam_year: number | null;
        is_fixture: number | boolean | null;
      }>(
        `SELECT p.current_paper_version, p.exam, p.exam_year, p.is_fixture
           FROM papers p WHERE p.paper_id = $1 AND p.is_fixture = 0`,
        [paperId],
      );
      if (!pgPaper) throw new Error(`PG_PAPER_NOT_FOUND: ${paperId}`);
      if (pgPaper.exam !== 'CET4' || Number(pgPaper.exam_year) !== 2025) {
        throw new Error(`PG_PAPER_SCOPE_MISMATCH: ${paperId}`);
      }
      const pgCurrentVersion = pgPaper.current_paper_version
        ? String(pgPaper.current_paper_version).trim()
        : '';
      if (!pgCurrentVersion) throw new Error(`PG_PAPER_VERSION_MISSING: ${paperId}`);
      if (pgCurrentVersion !== oldPaperVersion) {
        throw new Error(
          `PAPER_VERSION_MISMATCH: sqlite=${oldPaperVersion} pg=${pgCurrentVersion}`,
        );
      }
      const pgVersionRow = await tx.queryOne(
        `SELECT 1 AS present FROM paper_versions WHERE paper_id = $1 AND paper_version = $2`,
        [paperId, oldPaperVersion],
      );
      if (!pgVersionRow) {
        throw new Error(`PG_PAPER_VERSION_UNREGISTERED: ${oldPaperVersion}`);
      }
      const pgFirstVersion = await tx.queryOne<{ paper_version: string }>(
        `SELECT paper_version
           FROM paper_versions
          WHERE paper_id = $1
          ORDER BY created_at ASC, paper_version ASC
          LIMIT 1`,
        [paperId],
      );
      if (!pgFirstVersion || String(pgFirstVersion.paper_version) !== oldPaperVersion) {
        throw new Error(
          `PG_PAPER_VERSION_NOT_FIRST: ${oldPaperVersion} (first=${pgFirstVersion ? String(pgFirstVersion.paper_version) : 'none'})`,
        );
      }

      const pgRows = await tx.query<{
        item_id: string;
        payload_json: unknown;
        material_content_json: unknown;
      }>(
        `SELECT i.item_id, i.payload_json, m.content_json AS material_content_json
           FROM items i
           LEFT JOIN materials m
             ON m.material_id = i.section_material_id AND m.paper_id = i.paper_id
          WHERE i.paper_id = $1 AND i.item_id = ANY($2::text[])`,
        [paperId, SYSTEM_GUIDANCE_ITEM_IDS],
      );
      const pgByItem = new Map(pgRows.map((row) => [String(row.item_id), row]));
      for (const itemId of SYSTEM_GUIDANCE_ITEM_IDS) {
        const expected = oldFingerprints.get(itemId)!;
        const row = pgByItem.get(itemId);
        if (
          !row ||
          row.payload_json === null ||
          row.payload_json === undefined ||
          row.material_content_json === null ||
          row.material_content_json === undefined
        ) {
          throw new Error(`PG_GUIDANCE_SOURCE_MISSING: ${itemId}`);
        }
        const pgFingerprint = readingGuidanceContentFingerprint(
          row.payload_json,
          row.material_content_json,
        );
        if (pgFingerprint !== expected) {
          throw new Error(
            `SQLITE_PG_CONTENT_MISMATCH: ${itemId} sqlite=${expected} pg=${pgFingerprint}`,
          );
        }
      }

      const seedResult = await seedSystemGuidanceForPaper(tx, paperId, {
        paperVersion: oldPaperVersion,
      });
      if (seedResult.status === 'skipped_version_moved') {
        throw new Error(`GUIDANCE_VERSION_MOVED: ${oldPaperVersion}`);
      }
      return {
        paperId,
        paperVersion: oldPaperVersion,
        sqlitePath,
        status: seedResult.status,
        checkedItemIds: [...SYSTEM_GUIDANCE_ITEM_IDS],
        insertedItemIds: seedResult.insertedItemIds,
        unchangedItemIds: seedResult.unchangedItemIds,
      };
    });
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
    const sqliteArg = args.get('sqlite');
    if (!sqliteArg || sqliteArg === 'true') {
      throw new Error(
        'Usage: tsx server/scripts/backfill-guidance-from-sqlite.ts --sqlite <legacy.sqlite> [--paper-id CET4-2025-12-1] [--database-url <url>]',
      );
    }
    const paperArg = args.get('paper-id');
    const paperId = paperArg && paperArg !== 'true' ? paperArg : SYSTEM_GUIDANCE_PAPER_ID;
    const explicitUrl = args.get('database-url');
    const url =
      explicitUrl && explicitUrl !== 'true'
        ? explicitUrl
        : process.env.DATABASE_URL?.trim();
    if (!url) {
      throw new Error(
        'DATABASE_URL or --database-url <url> is required for guidance backfill',
      );
    }
    const db = await openDatabase(url);
    try {
      const report = await backfillGuidanceFromSqlite(db, { sqlitePath: sqliteArg, paperId });
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await db.close();
    }
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
