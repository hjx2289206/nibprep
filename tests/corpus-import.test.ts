import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../server/db/database.js';
import { createTestDb } from '../server/db/database.js';
import { SCHEMA_TABLE_NAMES } from '../server/db/schema.js';
import { importManifestIntoDb } from '../server/scripts/import-manifest.js';
import {
  CORPUS_PAPER_IDS,
  importCorpusIntoDb,
  type CorpusPaperId,
} from '../server/scripts/corpus/import-corpus.js';
import {
  getOfficialPaperCatalog,
  listOfficialSubjectiveItems,
  loadOfficialListeningSegment,
  loadOfficialReadingMaterial,
  loadOfficialWordBank,
} from '../server/services/officialPaperLoader.js';
import {
  getWorkbenchPaperDetail,
  getWorkbenchSummary,
  validatePaperForPublish,
} from '../server/services/workbenchService.js';
import { createReadonlySqliteSnapshot, hashFileSha256 } from '../server/scripts/sqlite-snapshot.js';
import { importSqliteSnapshotToPg } from '../server/scripts/migrate-sqlite-to-pg.js';
import { recoverPgToSqlite } from '../server/scripts/recover-pg-to-sqlite.js';
import {
  assertSafeMigrationSourcePath,
  generateMigrationSourceSqlite,
} from './fixtures/migration-source.js';

const MANIFEST_PATH = path.resolve(process.cwd(), 'data/manifest/InkPrep-2025-transcription-manifest.json');
const MANIFEST_RAW = fs.readFileSync(MANIFEST_PATH, 'utf8');

const INDEPENDENT_PAPERS: CorpusPaperId[] = ['CET4-2025-06-1', 'CET4-2025-06-2', 'CET4-2025-12-2'];
const SHARED_PAPERS: CorpusPaperId[] = ['CET4-2025-06-3', 'CET4-2025-12-3'];

async function count(db: DbClient, sql: string, params: readonly unknown[] = []): Promise<number> {
  const row = await db.queryOne<{ c: number | string }>(sql, params);
  return Number(row?.c ?? 0);
}

async function tableCounts(db: DbClient, tables: readonly string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of tables) {
    out[table] = await count(db, `SELECT COUNT(*) AS c FROM "${table}"`);
  }
  return out;
}

function parseJson<T = Record<string, unknown>>(raw: unknown): T {
  return JSON.parse(String(raw ?? '{}')) as T;
}

describe('2025 corpus expansion import (real PostgreSQL test schemas)', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
    await importManifestIntoDb(db, MANIFEST_RAW);
  });

  afterEach(async () => {
    await db?.close();
  });

  it('imports all 5 papers as unpublished drafts while preserving the full 342 CET4 and 784 2025 position scopes', async () => {
    const beforeCounts = await tableCounts(db, ['papers', 'paper_versions', 'materials', 'items', 'source_imports']);
    expect(beforeCounts.papers).toBe(14);
    expect(beforeCounts.items).toBe(784);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items i JOIN papers p ON p.paper_id = i.paper_id WHERE p.exam = 'CET4'`)).toBe(342);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items i JOIN papers p ON p.paper_id = i.paper_id WHERE p.exam = 'CET6'`)).toBe(342);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items i JOIN papers p ON p.paper_id = i.paper_id WHERE p.exam IN ('NETEM1','NETEM2')`)).toBe(100);
    expect(beforeCounts.source_imports).toBe(1);

    const versionsBefore = await db.query<{ paper_id: string; current_paper_version: string }>(
      `SELECT paper_id, current_paper_version FROM papers WHERE paper_id = ANY($1::text[]) ORDER BY paper_id`,
      [[...CORPUS_PAPER_IDS]],
    );
    const versionSnapshot = new Map(versionsBefore.map((row) => [row.paper_id, row.current_paper_version]));

    const report = await importCorpusIntoDb(db);
    expect(report.papers).toHaveLength(5);
    const byPaper = new Map(report.papers.map((paper) => [paper.paperId, paper]));

    for (const paperId of INDEPENDENT_PAPERS) {
      const r = byPaper.get(paperId)!.modes;
      expect(r.draftItemsUpdated).toBe(57);
      expect(r.protectedItems).toBe(0);
      expect(r.segmentsUpserted).toBe(8);
      expect(r.cuesWritten).toBeGreaterThan(100);
      expect(r.audioUpdated).toBe(true);
      expect(r.sourcesRegistered).toBe(4);
    }
    for (const paperId of SHARED_PAPERS) {
      const r = byPaper.get(paperId)!.modes;
      expect(r.draftItemsUpdated).toBe(32);
      expect(r.sharedListeningPendingItems).toBe(25);
      expect(r.segmentsUpserted).toBe(0);
      expect(r.cuesWritten).toBe(0);
      expect(r.audioUpdated).toBe(false);
      expect(r.sourcesRegistered).toBe(3);
    }

    const afterCounts = await tableCounts(db, ['papers', 'paper_versions', 'materials', 'items', 'source_imports']);
    expect(afterCounts.papers).toBe(14);
    expect(afterCounts.paper_versions).toBe(14);
    expect(afterCounts.materials).toBe(beforeCounts.materials);
    expect(afterCounts.items).toBe(784);
    expect(afterCounts.source_imports).toBe(beforeCounts.source_imports + 18);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items i JOIN papers p ON p.paper_id = i.paper_id WHERE p.exam = 'CET4'`)).toBe(342);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items i JOIN papers p ON p.paper_id = i.paper_id WHERE p.exam = 'CET6'`)).toBe(342);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items i JOIN papers p ON p.paper_id = i.paper_id WHERE p.exam IN ('NETEM1','NETEM2')`)).toBe(100);

    const versionsAfter = await db.query<{ paper_id: string; current_paper_version: string }>(
      `SELECT paper_id, current_paper_version FROM papers WHERE paper_id = ANY($1::text[]) ORDER BY paper_id`,
      [[...CORPUS_PAPER_IDS]],
    );
    for (const row of versionsAfter) expect(row.current_paper_version).toBe(versionSnapshot.get(row.paper_id));

    for (const paperId of CORPUS_PAPER_IDS) {
      const isIndependent = INDEPENDENT_PAPERS.includes(paperId);
      const paperRow = (await db.queryOne<Record<string, unknown>>(
        `SELECT paper_id, exam_year, exam, exam_publishable, full_audio_json FROM papers WHERE paper_id = $1`,
        [paperId],
      ))!;
      expect(Number(paperRow.exam_year)).toBe(2025);
      expect(paperRow.exam).toBe('CET4');
      expect(Number(paperRow.exam_publishable)).toBe(0);
      expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND item_publishable = 1`, [paperId])).toBe(0);
      expect(await count(db, `SELECT COUNT(*) AS c FROM paper_versions WHERE paper_id = $1 AND publish_scope <> 'draft'`, [paperId])).toBe(0);

      // Ordering and states of the 57 positions.
      const detail = (await getWorkbenchPaperDetail(db, paperId))!;
      expect(detail.items).toHaveLength(57);
      expect(detail.items[0].item_id).toBe(`${paperId}-0W`);
      expect(Number(detail.items[0].paper_order)).toBe(1);
      expect(detail.items[56].item_id).toBe(`${paperId}-0T`);
      expect(Number(detail.items[56].paper_order)).toBe(57);
      expect(detail.materials.length).toBeGreaterThanOrEqual(6);

      if (isIndependent) {
        expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND transcription_state = 'draft' AND key_state = 'draft' AND evidence_state = 'draft'`, [paperId])).toBe(57);
        expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND type LIKE 'listen_%' AND segment_id IS NOT NULL AND audio_mapping = 'verify_listed'`, [paperId])).toBe(25);
        expect(await count(db, `SELECT COUNT(*) AS c FROM listening_segments WHERE paper_id = $1 AND timing_source = 'auto_aligned' AND review_state = 'draft'`, [paperId])).toBe(8);
        expect(await count(db, `SELECT COUNT(*) AS c FROM listening_cues c JOIN listening_segments s ON s.segment_id = c.segment_id WHERE s.paper_id = $1 AND c.kind = 'question'`, [paperId])).toBe(25);
        expect(detail.segments).toHaveLength(8);
        const fullAudio = parseJson<Record<string, unknown>>(paperRow.full_audio_json);
        expect(fullAudio.reviewState).toBe('draft');
        expect(fullAudio.stopWritingVerified).toBe(false);
        expect(fullAudio.stopWritingAtMs).toBeNull();
        expect(Number(fullAudio.durationMs)).toBeGreaterThan(0);
        expect(await count(db, `SELECT COUNT(*) AS c FROM materials WHERE paper_id = $1 AND material_id LIKE '%-L%' AND review_state = 'draft'`, [paperId])).toBe(3);
      } else {
        expect(paperRow.full_audio_json).toBeNull();
        expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND transcription_state = 'draft' AND key_state = 'draft' AND evidence_state = 'draft'`, [paperId])).toBe(32);
        expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND type LIKE 'listen_%' AND transcription_state = 'pending' AND key_state = 'pending' AND evidence_state = 'pending'`, [paperId])).toBe(25);
        expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND type LIKE 'listen_%' AND audio_mapping = 'verify_shared_or_missing' AND segment_id IS NULL AND option_order_map_json IS NULL AND payload_json IS NULL`, [paperId])).toBe(25);
        expect(await count(db, `SELECT COUNT(*) AS c FROM listening_segments WHERE paper_id = $1`, [paperId])).toBe(0);
        expect(await count(db, `SELECT COUNT(*) AS c FROM listening_cues c JOIN listening_segments s ON s.segment_id = c.segment_id WHERE s.paper_id = $1`, [paperId])).toBe(0);
        expect(await count(db, `SELECT COUNT(*) AS c FROM materials WHERE paper_id = $1 AND material_id LIKE '%-L%' AND review_state = 'pending'`, [paperId])).toBe(3);
        // No guessed listening keys for third sets.
        expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND type LIKE 'listen_%' AND payload_json IS NOT NULL`, [paperId])).toBe(0);
      }

      const validation = (await validatePaperForPublish(db, paperId))!;
      expect(validation.examPublishable).toBe(false);
      expect(validation.publishableItems).toBe(0);
      expect(validation.practiceReadyItems).toBe(0);
      expect(validation.fullAudioReady).toBe(false);
      expect(validation.audioAvailable).toBe(isIndependent);
      expect(validation.gaps.unverifiedAudioCount).toBe(25);
      expect(validation.listeningAudit.totalSegments).toBe(isIndependent ? 8 : 0);

      const catalog = (await getOfficialPaperCatalog(db, paperId, true))!;
      expect(catalog.examReady).toBe(false);
      expect(catalog.validation.examPublishable).toBe(false);
      expect(catalog.listeningSegments).toHaveLength(isIndependent ? 8 : 0);
      expect(catalog.listeningSegments.every((segment) => !segment.publishable && !segment.practiceReady)).toBe(true);
      expect(catalog.readingMaterials.length).toBeGreaterThan(0);
      expect(catalog.readingMaterials.every((material) => !material.publishable)).toBe(true);
      expect(catalog.wordBank?.publishable ?? false).toBe(false);

      // Drafts must not leak into practice loaders.
      expect(await loadOfficialReadingMaterial(db, paperId, `${paperId}-46`)).toBeNull();
      expect(await loadOfficialReadingMaterial(db, paperId, `${paperId}-36`)).toBeNull();
      expect(await loadOfficialListeningSegment(db, paperId, `${paperId}-SEG-N1`, { allowAutoAlignedPractice: true })).toBeNull();
      const wb = await loadOfficialWordBank(db, paperId);
      expect(wb?.publishable).toBe(false);
    }

    expect(await listOfficialSubjectiveItems(db)).toHaveLength(0);

    const summary = await getWorkbenchSummary(db, 'CET4');
    expect(summary.totals.paperCount).toBe(6);
    expect(summary.totals.positionCount).toBe(342);
    expect(summary.totals.transcribedCount).toBe(235);
    expect(summary.totals.reviewedCount).toBe(0);
    expect(summary.totals.publishableCount).toBe(0);
    expect(summary.totals.practiceReadyCount).toBe(0);
    expect(summary.totals.priorityAudioVerifyCount).toBe(50);
    expect(summary.totals.examReadyPapers).toBe(0);
    for (const paperId of CORPUS_PAPER_IDS) {
      const row = summary.papers.find((p) => p.paperId === paperId)!;
      const isIndependent = INDEPENDENT_PAPERS.includes(paperId);
      expect(row.totalItems).toBe(57);
      expect(row.transcribedItems).toBe(isIndependent ? 57 : 32);
      expect(row.reviewedItems).toBe(0);
      expect(row.publishableItems).toBe(0);
      expect(row.practiceReadyItems).toBe(0);
      expect(row.priorityAudioItems).toBe(isIndependent ? 0 : 25);
      expect(row.examPublishable).toBe(false);
    }
    expect(summary.papers.find((p) => p.paperId === 'CET4-2025-12-1')?.transcribedItems).toBe(0);
  });

  it('is idempotent across repeated imports (no duplicate rows, stable payloads and timestamps)', async () => {
    const first = await importCorpusIntoDb(db);
    expect(first.papers).toHaveLength(5);

    const tables = ['papers', 'paper_versions', 'materials', 'items', 'listening_segments', 'listening_cues', 'source_imports'];
    const countsAfterFirst = await tableCounts(db, tables);
    expect(countsAfterFirst.listening_segments).toBe(24);
    expect(countsAfterFirst.listening_cues).toBeGreaterThan(600);
    expect(countsAfterFirst.source_imports).toBe(19);

    const stableSnapshots = async () => ({
      itemPayloads: await db.query(`SELECT item_id, payload_json, transcription_state, key_state, evidence_state, segment_id, audio_mapping FROM items WHERE paper_id = ANY($1::text[]) ORDER BY item_id`, [[...CORPUS_PAPER_IDS]]),
      materialContent: await db.query(`SELECT material_id, content_json, review_state, transcript_version FROM materials WHERE paper_id = ANY($1::text[]) ORDER BY material_id`, [[...CORPUS_PAPER_IDS]]),
      audio: await db.query(`SELECT paper_id, full_audio_json, current_paper_version FROM papers WHERE paper_id = ANY($1::text[]) ORDER BY paper_id`, [[...CORPUS_PAPER_IDS]]),
      cues: await db.query(`SELECT cue_id, segment_id, kind, speaker, start_ms, end_ms, text, order_index FROM listening_cues ORDER BY cue_id`),
      segments: await db.query(`SELECT segment_id, paper_id, start_ms, end_ms, timing_source, review_state, question_ids_json FROM listening_segments ORDER BY segment_id`),
      sourceImports: await db.query(`SELECT import_id, paper_id, source_type, source_hash, status, report_json FROM source_imports ORDER BY import_id`),
    });
    const before = await stableSnapshots();

    const second = await importCorpusIntoDb(db);
    expect(second.papers).toHaveLength(5);
    const countsAfterSecond = await tableCounts(db, tables);
    expect(countsAfterSecond).toEqual(countsAfterFirst);
    expect(await stableSnapshots()).toEqual(before);

    // Re-running the base manifest import after corpus import never strips drafts/corpus rows.
    const manifestAgain = await importManifestIntoDb(db, MANIFEST_RAW);
    expect(manifestAgain.itemsImported).toBe(784);
    expect(await tableCounts(db, tables)).toEqual(countsAfterFirst);
    expect(await stableSnapshots()).toEqual(before);
  });

  it('protects reviewed/human-verified drafts, materials, audio and shared-listening states from re-import overwrite', async () => {
    await importCorpusIntoDb(db);

    // Simulate human review decisions that a repeated corpus import must not clobber.
    await db.execute(
      `UPDATE listening_segments
       SET timing_source = 'human_verified', review_state = 'reviewed', start_ms = 0, end_ms = 160000
       WHERE segment_id = 'CET4-2025-06-1-SEG-N1'`,
    );
    await db.execute(
      `UPDATE listening_cues SET start_ms = 42000, end_ms = 48000 WHERE cue_id = 'CET4-2025-06-1-SEG-N1-s1'`,
    );
    await db.execute(
      `UPDATE items
       SET transcription_state = 'reviewed', key_state = 'reviewed', evidence_state = 'reviewed',
           audio_mapping = 'verified', item_publishable = 1,
           payload_json = '{"humanReviewed":true,"answerKey":"A"}'
       WHERE item_id = 'CET4-2025-06-1-01'`,
    );
    await db.execute(
      `UPDATE papers SET full_audio_json = $1 WHERE paper_id = 'CET4-2025-06-1'`,
      [JSON.stringify({
        assetId: 'CET4-2025-06-1-full-track',
        sourceHash: 'h'.repeat(64),
        durationMs: 1415950,
        candidateMs: 1413225,
        stopWritingAtMs: 1413000,
        stopWritingVerified: true,
        reviewState: 'reviewed',
      })],
    );
    await db.execute(
      `UPDATE materials
       SET content_json = '{"humanMaterialLocked":true}', review_state = 'reviewed', source_locator = 'human-review'
       WHERE material_id = 'CET4-2025-06-1-W'`,
    );
    await db.execute(
      `UPDATE items
       SET transcription_state = 'reviewed', key_state = 'reviewed', evidence_state = 'reviewed',
           item_publishable = 1, payload_json = '{"humanReadingLocked":true}'
       WHERE item_id = 'CET4-2025-06-1-46'`,
    );
    await db.execute(
      `UPDATE items
       SET transcription_state = 'reviewed', key_state = 'reviewed', evidence_state = 'reviewed',
           audio_mapping = 'verified', payload_json = '{"humanSharedLocked":true}'
       WHERE item_id = 'CET4-2025-06-3-01'`,
    );

    const protectedSnapshot = async () => ({
      segment: await db.queryOne(`SELECT * FROM listening_segments WHERE segment_id = 'CET4-2025-06-1-SEG-N1'`),
      cue: await db.queryOne(`SELECT * FROM listening_cues WHERE cue_id = 'CET4-2025-06-1-SEG-N1-s1'`),
      listeningItem: await db.queryOne(`SELECT * FROM items WHERE item_id = 'CET4-2025-06-1-01'`),
      audio: await db.queryOne(`SELECT full_audio_json FROM papers WHERE paper_id = 'CET4-2025-06-1'`),
      writingMaterial: await db.queryOne(`SELECT * FROM materials WHERE material_id = 'CET4-2025-06-1-W'`),
      readingItem: await db.queryOne(`SELECT * FROM items WHERE item_id = 'CET4-2025-06-1-46'`),
      sharedItem: await db.queryOne(`SELECT * FROM items WHERE item_id = 'CET4-2025-06-3-01'`),
    });
    const before = await protectedSnapshot();

    const report = await importCorpusIntoDb(db);
    const r = report.papers.find((paper) => paper.paperId === 'CET4-2025-06-1')!.modes;
    expect(r.protectedSegments).toBe(1);
    expect(r.protectedItems).toBeGreaterThanOrEqual(2);
    expect(report.papers.find((paper) => paper.paperId === 'CET4-2025-06-3')!.modes.protectedItems).toBe(1);

    const after = await protectedSnapshot();
    expect(after.segment).toEqual(before.segment);
    expect(after.cue).toEqual(before.cue);
    expect(after.listeningItem).toEqual(before.listeningItem);
    expect(after.audio).toEqual(before.audio);
    expect(after.writingMaterial).toEqual(before.writingMaterial);
    expect(after.readingItem).toEqual(before.readingItem);
    expect(after.sharedItem).toEqual(before.sharedItem);

    // Unprotected draft rows in the same and other papers still refresh normally.
    const draftItem = (await db.queryOne<Record<string, unknown>>(
      `SELECT transcription_state, key_state, evidence_state, item_publishable, payload_json FROM items WHERE item_id = 'CET4-2025-06-1-36'`,
    ))!;
    expect(draftItem.transcription_state).toBe('draft');
    expect(draftItem.item_publishable).toBe(0);
    expect(parseJson<Record<string, unknown>>(draftItem.payload_json).answerKey).toBe('H');
    expect(await count(db, `SELECT COUNT(*) AS c FROM listening_segments WHERE segment_id = 'CET4-2025-06-1-SEG-N1' AND timing_source = 'human_verified' AND review_state = 'reviewed'`)).toBe(1);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE item_id = 'CET4-2025-06-1-03' AND segment_id = 'CET4-2025-06-1-SEG-N2' AND audio_mapping = 'verify_listed'`)).toBe(1);
    const paper0602 = parseJson<Record<string, unknown>>(
      (await db.queryOne<{ full_audio_json: string }>(`SELECT full_audio_json FROM papers WHERE paper_id = 'CET4-2025-06-2'`))!
        .full_audio_json,
    );
    expect(paper0602.reviewState).toBe('draft');
  });
});

describe('synthetic SQLite legacy migration fixture and rehearsal helpers', () => {
  function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'inkprep-migration-fixture-'));
  }

  it('generates a non-empty legacy SQLite source with JSON/ms/review/vocab-review data and rejects unsafe targets', () => {
    const tempDir = makeTempDir();
    try {
      // Production paths, existing targets, and non-temp CLI targets are refused before any write.
      expect(() => generateMigrationSourceSqlite(path.resolve('data/db/inkprep.sqlite'))).toThrow(/REFUSE_PROTECTED/);
      const nonTempPath = path.join(path.parse(os.tmpdir()).root, 'inkprep-non-temp-check', 'legacy-source.sqlite');
      expect(() =>
        assertSafeMigrationSourcePath(nonTempPath, {
          requireTempRoot: true,
          allowExisting: true,
        }),
      ).toThrow(/NOT_TEMP/);

      const sourcePath = path.join(tempDir, 'legacy-source.sqlite');
      expect(() =>
        assertSafeMigrationSourcePath(path.join(tempDir, 'allowed.sqlite'), { requireTempRoot: true }),
      ).not.toThrow();
      const report = generateMigrationSourceSqlite(sourcePath);
      expect(fs.existsSync(sourcePath)).toBe(true);
      expect(report.sha256).toBe(hashFileSha256(sourcePath));
      expect(report.bytes).toBe(fs.statSync(sourcePath).size);
      for (const table of [...SCHEMA_TABLE_NAMES, 'vocab_review_states']) {
        expect(report.tables).toContain(table);
        expect(report.rowsByTable[table]).toBeGreaterThan(0);
      }
      expect(report.totalRows).toBeGreaterThanOrEqual(50);
      expect(report.representativeChecks).toMatchObject({
        users: 2,
        reviewedItems: 2,
        humanVerifiedSegments: 1,
        inkStrokesWithJsonPoints: 2,
        vocabReviewStates: 2,
      });
      expect(report.representativeChecks.bigintMsSample).toBeGreaterThan(2 ** 40);

      expect(() => generateMigrationSourceSqlite(sourcePath)).toThrow(/TARGET_EXISTS/);

      const sqlite = new DatabaseSync(sourcePath, { readOnly: true });
      try {
        const integrity = sqlite.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined;
        expect(String(integrity?.integrity_check ?? '')).toBe('ok');
        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);

        const pref = sqlite
          .prepare(`SELECT explanation_depth, paper_theme, stylus_mode, preference_version FROM user_preferences WHERE user_id = 'local-learner-1'`)
          .get() as Record<string, unknown>;
        expect(pref).toMatchObject({ explanation_depth: 'step', paper_theme: 'dark', stylus_mode: 'pen_only', preference_version: 3 });

        const attempt = sqlite
          .prepare(`SELECT started_at_ms, time_scale, stage_deadlines_json, anomalies_json FROM attempts WHERE attempt_id = 'att-synthetic-exam-1'`)
          .get() as Record<string, unknown>;
        expect(attempt.started_at_ms).toBe(1765537200000);
        expect(attempt.time_scale).toBe(1.25);
        expect(Object.keys(parseJson(attempt.stage_deadlines_json)).length).toBeGreaterThanOrEqual(3);
        expect(Array.isArray(parseJson(attempt.anomalies_json))).toBe(true);

        const stroke = sqlite
          .prepare(`SELECT points_json, anchor_type, tool FROM ink_strokes WHERE stroke_id = 'stroke-synthetic-1'`)
          .get() as Record<string, unknown>;
        expect(stroke).toMatchObject({ anchor_type: 'reading_range', tool: 'pen' });
        expect(Array.isArray(parseJson(stroke.points_json))).toBe(true);

        const segment = sqlite
          .prepare(`SELECT timing_source, review_state, start_ms, end_ms FROM listening_segments WHERE segment_id = 'CET4-2025-12-1-SEG-N1'`)
          .get() as Record<string, unknown>;
        expect(segment).toMatchObject({ timing_source: 'human_verified', review_state: 'reviewed', start_ms: 0, end_ms: 144075 });

        const review = sqlite
          .prepare(`SELECT stage, interval_days, review_count, last_rating, next_review_at FROM vocab_review_states WHERE vocab_id = 'vocab-synthetic-1'`)
          .get() as Record<string, unknown>;
        expect(review).toMatchObject({ stage: 2, interval_days: 6, review_count: 4, last_rating: 'good' });
        expect(String(review.next_review_at)).toMatch(/^2026-12-21T/);

        const jsonColumns = sqlite
          .prepare(`SELECT payload_json, option_order_map_json FROM items WHERE item_id = 'CET4-2025-12-1-01'`)
          .get() as Record<string, unknown>;
        expect(parseJson(jsonColumns.payload_json).answerKey).toBe('B');
      } finally {
        sqlite.close();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('imports the sealed snapshot into real PG, rejects non-empty targets, and recovers a matching SQLite copy', async () => {
    const tempDir = makeTempDir();
    let db: DbClient | null = null;
    try {
      const sourcePath = path.join(tempDir, 'legacy-source.sqlite');
      const fixture = generateMigrationSourceSqlite(sourcePath);
      const snapshotPath = path.join(tempDir, 'sealed-snapshot.sqlite');
      const snapshot = createReadonlySqliteSnapshot(sourcePath, snapshotPath);
      expect(snapshot.integrity).toBe('ok');
      expect(snapshot.sha256).toBe(hashFileSha256(snapshotPath));

      db = await createTestDb({ seedDefaultUser: false });
      const importReport = await importSqliteSnapshotToPg(snapshotPath, db, { verify: true });
      expect(importReport.verification).not.toBeNull();
      expect(importReport.verification!.ok).toBe(true);
      expect(importReport.totalRows).toBe(fixture.totalRows);
      for (const table of fixture.tables) {
        expect(importReport.rowsByTable[table]).toBe(fixture.rowsByTable[table]);
      }
      const verificationByTable = new Map(importReport.verification!.tables.map((row) => [row.table, row]));
      for (const table of fixture.tables) {
        expect(verificationByTable.get(table)?.match).toBe(true);
      }

      // Representative values survive JSON/ms/Chinese-text conversion.
      const attempt = (await db.queryOne<Record<string, unknown>>(
        `SELECT started_at_ms, time_scale, stage_deadlines_json FROM attempts WHERE attempt_id = 'att-synthetic-exam-1'`,
      ))!;
      expect(Number(attempt.started_at_ms)).toBe(1765537200000);
      expect(Number(attempt.time_scale)).toBe(1.25);
      expect(parseJson(attempt.stage_deadlines_json).writing).toBeDefined();

      const stroke = (await db.queryOne<Record<string, unknown>>(
        `SELECT points_json, anchor_type FROM ink_strokes WHERE stroke_id = 'stroke-synthetic-1'`,
      ))!;
      expect(stroke.anchor_type).toBe('reading_range');
      expect(Array.isArray(parseJson(stroke.points_json))).toBe(true);

      const vocab = (await db.queryOne<Record<string, unknown>>(
        `SELECT meaning_zh FROM vocab_entries WHERE vocab_id = 'vocab-synthetic-1'`,
      ))!;
      expect(vocab.meaning_zh).toContain('一丝不苟');
      const review = (await db.queryOne<Record<string, unknown>>(
        `SELECT stage, interval_days, review_count FROM vocab_review_states WHERE vocab_id = 'vocab-synthetic-1'`,
      ))!;
      expect(Number(review.stage)).toBe(2);
      expect(Number(review.interval_days)).toBe(6);
      expect(Number(review.review_count)).toBe(4);

      const paper = (await db.queryOne<Record<string, unknown>>(
        `SELECT full_audio_json FROM papers WHERE paper_id = 'CET4-2025-12-1'`,
      ))!;
      const fullAudio = parseJson<Record<string, unknown>>(paper.full_audio_json);
      expect(fullAudio.stopWritingVerified).toBe(true);
      expect(Number(fullAudio.durationMs)).toBe(1371089);

      // A second import into the now non-empty target must be refused.
      await expect(importSqliteSnapshotToPg(snapshotPath, db, { verify: false })).rejects.toThrow(/TARGET_NOT_EMPTY/);

      // PG -> new SQLite recovery keeps every source table row and verifies against PG.
      const recoveredPath = path.join(tempDir, 'recovered.sqlite');
      const recovery = await recoverPgToSqlite({ snapshotPath, outputPath: recoveredPath, db });
      expect(recovery.verification.ok).toBe(true);
      expect(recovery.totalRows).toBe(fixture.totalRows);
      for (const table of fixture.tables) {
        expect(recovery.rowsByTable[table]).toBe(fixture.rowsByTable[table]);
      }
      expect(recovery.outputSha256).toBe(hashFileSha256(recoveredPath));
      expect(recovery.pgOnlyColumns.users).toContain('memory_epoch');

      const recovered = new DatabaseSync(recoveredPath, { readOnly: true });
      try {
        const integrity = recovered.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined;
        expect(String(integrity?.integrity_check ?? '')).toBe('ok');
        expect(recovered.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
        const restoredReview = recovered
          .prepare(`SELECT stage, interval_days, review_count, last_rating FROM vocab_review_states WHERE vocab_id = 'vocab-synthetic-1'`)
          .get() as Record<string, unknown>;
        expect(restoredReview).toMatchObject({ stage: 2, interval_days: 6, review_count: 4, last_rating: 'good' });
        const restoredStroke = recovered
          .prepare(`SELECT points_json FROM ink_strokes WHERE stroke_id = 'stroke-synthetic-1'`)
          .get() as Record<string, unknown>;
        expect(Array.isArray(parseJson(restoredStroke.points_json))).toBe(true);
      } finally {
        recovered.close();
      }

      // Sealed snapshot and synthetic source are untouched by rehearsal.
      expect(hashFileSha256(snapshotPath)).toBe(snapshot.sha256);
      expect(hashFileSha256(sourcePath)).toBe(fixture.sha256);
    } finally {
      if (db) await db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
