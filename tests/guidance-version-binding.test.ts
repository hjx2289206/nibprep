import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { registerAuth } from '../server/auth/index.js';
import { importManifestIntoDb } from '../server/scripts/import-manifest.js';
import { prepareCet4202512Set1 } from '../server/scripts/prepare-cet4-2025-12-1.js';
import { backfillGuidanceFromSqlite } from '../server/scripts/backfill-guidance-from-sqlite.js';
import { registerCoaching } from '../server/services/coaching.js';
import { loadOfficialReadingMaterial } from '../server/services/officialPaperLoader.js';
import {
  GuidanceContentMismatchError,
  SYSTEM_GUIDANCE_ITEM_IDS,
  loadReadingGuidance,
  seedSystemGuidanceForPaper,
} from '../server/services/readingGuidance.js';

const PAPER_ID = 'CET4-2025-12-1';
const ITEM_ID = 'CET4-2025-12-1-46';

function toJsonText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

async function prepareOfficialPaper(db: DbClient): Promise<void> {
  const manifestPath = path.resolve(
    process.cwd(),
    'data/manifest/InkPrep-2025-transcription-manifest.json',
  );
  await importManifestIntoDb(db, fs.readFileSync(manifestPath, 'utf8'));
  await prepareCet4202512Set1(db);
}

async function currentPaperVersion(db: DbClient): Promise<string> {
  const row = await db.queryOne<{ current_paper_version: string }>(
    `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
    [PAPER_ID],
  );
  return String(row!.current_paper_version);
}

async function insertPublishedVersion(db: DbClient, version: string): Promise<void> {
  const now = new Date(Date.now() + 1000).toISOString();
  await db.execute(
    `INSERT INTO paper_versions
       (paper_version, paper_id, manifest_hash, content_hash, enhancement_version,
        availability_json, publish_scope, published_at, created_at)
     VALUES ($1, $2, $3, $4, 'm1-m5.v1', '{}', 'draft', $5, $5)`,
    [version, PAPER_ID, `manifest-${version}`, `content-${version}`, now],
  );
  await db.execute(
    `UPDATE papers SET current_paper_version = $1 WHERE paper_id = $2`,
    [version, PAPER_ID],
  );
}

describe('guidance version binding', () => {
  let db: DbClient;
  let tempDir: string | null = null;

  beforeEach(async () => {
    db = await createTestDb();
    await prepareOfficialPaper(db);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkprep-guidance-'));
  });

  afterEach(async () => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    await db.close();
  });

  it('ignores wrong versions and unreviewed official rows and never seeds lazily at runtime', async () => {
    const fixture = await loadOfficialReadingMaterial(db, PAPER_ID, ITEM_ID);
    const question = fixture!.questions.find((q) => q.itemId === ITEM_ID)!;
    const realVersion = await currentPaperVersion(db);
    expect(fixture!.paperVersion).toBe(realVersion);

    const system = await loadReadingGuidance(db, question, PAPER_ID, realVersion);
    expect(system.explanation).toContain('故答案为 A');
    expect(system.paraphrases).toHaveLength(2);

    const wrongVersion = `${PAPER_ID}@m1-m5.v1-deadbeef`;
    const wrong = await loadReadingGuidance(db, question, PAPER_ID, wrongVersion);
    expect(wrong).toEqual({ paraphrases: [], explanation: question.reviewedExplanationZh });
    const legacyV1 = await loadReadingGuidance(db, question, PAPER_ID, `${PAPER_ID}@v1`);
    expect(legacyV1).toEqual({ paraphrases: [], explanation: question.reviewedExplanationZh });

    await db.execute(
      `INSERT INTO item_guidance_versions
         (guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id,
          parent_guidance_id, paraphrases_json, explanation_md, options_analysis_json, is_active)
       VALUES ($1, $2, $3, 'official_human_reviewed', 'unreviewed', NULL, NULL, '[]'::jsonb, $4, '[]'::jsonb, TRUE)`,
      ['guidance-unreviewed-official', ITEM_ID, realVersion, '未审官方解析不得使用'],
    );
    const stillSystem = await loadReadingGuidance(db, question, PAPER_ID, realVersion);
    expect(stillSystem.explanation).toBe(system.explanation);

    await db.execute(
      `INSERT INTO item_guidance_versions
         (guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id,
          parent_guidance_id, paraphrases_json, explanation_md, options_analysis_json, is_active)
       VALUES ($1, $2, $3, 'official_human_reviewed', 'reviewed', NULL, NULL, '[]'::jsonb, $4, '[]'::jsonb, TRUE)`,
      ['guidance-reviewed-wrong-version', ITEM_ID, wrongVersion, '错版官方解析不得使用'],
    );
    const stillSystemWithWrongReviewed = await loadReadingGuidance(
      db,
      question,
      PAPER_ID,
      realVersion,
    );
    expect(stillSystemWithWrongReviewed.explanation).toBe(system.explanation);

    await db.execute(
      `INSERT INTO item_guidance_versions
         (guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id,
          parent_guidance_id, paraphrases_json, explanation_md, options_analysis_json, is_active)
       VALUES ($1, $2, $3, 'official_human_reviewed', 'reviewed', NULL, NULL, '[]'::jsonb, $4, '[]'::jsonb, TRUE)`,
      ['guidance-reviewed-real-version', ITEM_ID, realVersion, '正版官方解析'],
    );
    const reviewed = await loadReadingGuidance(db, question, PAPER_ID, realVersion);
    expect(reviewed.explanation).toBe('正版官方解析');

    await db.execute(`DELETE FROM item_guidance_versions`);
    const afterDelete = await loadReadingGuidance(db, question, PAPER_ID, realVersion);
    expect(afterDelete).toEqual({ paraphrases: [], explanation: question.reviewedExplanationZh });
    const countRow = await db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM item_guidance_versions`,
    );
    expect(Number(countRow!.c)).toBe(0);
  });

  it('does not auto-copy guidance after the paper version moves and refuses changed source text', async () => {
    const realVersion = await currentPaperVersion(db);
    const fixture = await loadOfficialReadingMaterial(db, PAPER_ID, ITEM_ID);
    const question = fixture!.questions.find((q) => q.itemId === ITEM_ID)!;

    const nextVersion = `${PAPER_ID}@pub-test`;
    await insertPublishedVersion(db, nextVersion);
    const prep = await prepareCet4202512Set1(db);
    expect(prep.guidanceSeed.status).toBe('skipped_version_moved');

    const rows = await db.query<{ applicable_paper_version: string }>(
      `SELECT applicable_paper_version FROM item_guidance_versions`,
    );
    expect(rows).toHaveLength(10);
    expect(rows.every((row) => row.applicable_paper_version === realVersion)).toBe(true);

    const seedSkipped = await seedSystemGuidanceForPaper(db, PAPER_ID);
    expect(seedSkipped.status).toBe('skipped_version_moved');
    const nextVersionGuidance = await loadReadingGuidance(db, question, PAPER_ID, nextVersion);
    expect(nextVersionGuidance).toEqual({
      paraphrases: [],
      explanation: question.reviewedExplanationZh,
    });

    const materialRow = await db.queryOne<{ content_json: unknown }>(
      `SELECT content_json FROM materials WHERE material_id = $1`,
      ['CET4-2025-12-1-C1'],
    );
    const material = JSON.parse(toJsonText(materialRow!.content_json)) as {
      paragraphs: Array<{ sentences: Array<{ text: string }> }>;
    };
    material.paragraphs[0].sentences[0].text += ' altered';
    await db.execute(
      `UPDATE materials SET content_json = $1 WHERE material_id = $2`,
      [JSON.stringify(material), 'CET4-2025-12-1-C1'],
    );
    await expect(
      seedSystemGuidanceForPaper(db, PAPER_ID, { paperVersion: realVersion }),
    ).rejects.toBeInstanceOf(GuidanceContentMismatchError);
    const afterMismatch = await db.query<{ applicable_paper_version: string }>(
      `SELECT applicable_paper_version FROM item_guidance_versions`,
    );
    expect(afterMismatch).toHaveLength(10);
    expect(afterMismatch.every((row) => row.applicable_paper_version === realVersion)).toBe(true);
  });

  it('backfills SQLite-migrated guidance only with matching source text and real first version', async () => {
    const realVersion = await currentPaperVersion(db);
    const pgRows = await db.query<{
      item_id: string;
      section_material_id: string;
      payload_json: unknown;
      content_json: unknown;
    }>(
      `SELECT i.item_id, i.section_material_id, i.payload_json, m.content_json
         FROM items i
         JOIN materials m ON m.material_id = i.section_material_id AND m.paper_id = i.paper_id
        WHERE i.paper_id = $1 AND i.item_id = ANY($2::text[])
        ORDER BY i.item_id`,
      [PAPER_ID, SYSTEM_GUIDANCE_ITEM_IDS],
    );
    expect(pgRows).toHaveLength(10);

    const createLegacySqlite = (
      fileName: string,
      options: { version: string; mutateItem46?: boolean },
    ): string => {
      const filePath = path.join(tempDir!, fileName);
      const legacy = new DatabaseSync(filePath);
      try {
        legacy.exec(`
          CREATE TABLE papers (
            paper_id TEXT PRIMARY KEY,
            current_paper_version TEXT,
            exam TEXT,
            exam_year INTEGER,
            is_fixture INTEGER
          );
          CREATE TABLE paper_versions (
            paper_version TEXT PRIMARY KEY,
            paper_id TEXT,
            created_at TEXT
          );
          CREATE TABLE items (
            item_id TEXT PRIMARY KEY,
            paper_id TEXT,
            section_material_id TEXT,
            payload_json TEXT
          );
          CREATE TABLE materials (
            material_id TEXT PRIMARY KEY,
            paper_id TEXT,
            content_json TEXT
          );
        `);
        legacy
          .prepare(
            `INSERT INTO papers (paper_id, current_paper_version, exam, exam_year, is_fixture)
             VALUES (?, ?, 'CET4', 2025, 0)`,
          )
          .run(PAPER_ID, options.version);
        legacy
          .prepare(
            `INSERT INTO paper_versions (paper_version, paper_id, created_at)
             VALUES (?, ?, ?)`,
          )
          .run(options.version, PAPER_ID, '2026-12-14T00:00:00.000Z');
        const seenMaterials = new Set<string>();
        const insertItem = legacy.prepare(
          `INSERT INTO items (item_id, paper_id, section_material_id, payload_json)
           VALUES (?, ?, ?, ?)`,
        );
        const insertMaterial = legacy.prepare(
          `INSERT INTO materials (material_id, paper_id, content_json)
           VALUES (?, ?, ?)`,
        );
        for (const row of pgRows) {
          let payloadText = toJsonText(row.payload_json);
          if (options.mutateItem46 && row.item_id === ITEM_ID) {
            const payload = JSON.parse(payloadText) as { stem: string };
            payload.stem += ' altered';
            payloadText = JSON.stringify(payload);
          }
          insertItem.run(row.item_id, PAPER_ID, row.section_material_id, payloadText);
          if (!seenMaterials.has(row.section_material_id)) {
            seenMaterials.add(row.section_material_id);
            insertMaterial.run(
              row.section_material_id,
              PAPER_ID,
              toJsonText(row.content_json),
            );
          }
        }
      } finally {
        legacy.close();
      }
      return filePath;
    };

    await db.execute(`DELETE FROM item_guidance_versions`);
    const goodSqlite = createLegacySqlite('legacy-good.sqlite', { version: realVersion });
    const report = await backfillGuidanceFromSqlite(db, {
      sqlitePath: goodSqlite,
      paperId: PAPER_ID,
    });
    expect(report.status).toBe('seeded');
    expect(report.paperVersion).toBe(realVersion);
    expect(report.checkedItemIds).toHaveLength(10);
    expect(report.insertedItemIds).toHaveLength(10);
    const rows = await db.query<Record<string, unknown>>(
      `SELECT applicable_paper_version, source_kind, review_state, user_id
         FROM item_guidance_versions`,
    );
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      expect(row).toMatchObject({
        applicable_paper_version: realVersion,
        source_kind: 'system_authored_unreviewed',
        review_state: 'unreviewed',
        user_id: null,
      });
    }

    await db.execute(`DELETE FROM item_guidance_versions`);
    const wrongVersionSqlite = createLegacySqlite('legacy-wrong-version.sqlite', {
      version: `${PAPER_ID}@m1-m5.v1-deadbeef`,
    });
    await expect(
      backfillGuidanceFromSqlite(db, { sqlitePath: wrongVersionSqlite, paperId: PAPER_ID }),
    ).rejects.toThrow(/PAPER_VERSION_MISMATCH/);
    const afterWrongVersion = await db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM item_guidance_versions`,
    );
    expect(Number(afterWrongVersion!.c)).toBe(0);

    const changedSqlite = createLegacySqlite('legacy-changed.sqlite', {
      version: realVersion,
      mutateItem46: true,
    });
    await expect(
      backfillGuidanceFromSqlite(db, { sqlitePath: changedSqlite, paperId: PAPER_ID }),
    ).rejects.toBeInstanceOf(GuidanceContentMismatchError);
    const afterChanged = await db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM item_guidance_versions`,
    );
    expect(Number(afterChanged!.c)).toBe(0);

    const materialRow = await db.queryOne<{ content_json: unknown }>(
      `SELECT content_json FROM materials WHERE material_id = $1`,
      ['CET4-2025-12-1-C1'],
    );
    const material = JSON.parse(toJsonText(materialRow!.content_json)) as {
      paragraphs: Array<{ sentences: Array<{ text: string }> }>;
    };
    material.paragraphs[0].sentences[0].text += ' pg changed';
    await db.execute(
      `UPDATE materials SET content_json = $1 WHERE material_id = $2`,
      [JSON.stringify(material), 'CET4-2025-12-1-C1'],
    );
    await expect(
      backfillGuidanceFromSqlite(db, { sqlitePath: goodSqlite, paperId: PAPER_ID }),
    ).rejects.toThrow(/SQLITE_PG_CONTENT_MISMATCH/);
    const afterPgChanged = await db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM item_guidance_versions`,
    );
    expect(Number(afterPgChanged!.c)).toBe(0);
  });

  it('keeps coaching on the exact current paper version without copying old guidance', async () => {
    const realVersion = await currentPaperVersion(db);
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ($1, $2, $3, $4, 'CET4', 'practice', 'in_progress', $5, $6)`,
      ['att-version', DEFAULT_USER_ID, PAPER_ID, `${PAPER_ID}@draft`, Date.now(), now],
    );
    await db.execute(
      `INSERT INTO attempt_item_states
         (attempt_id, item_id, hint_level, checked_at, updated_at)
       VALUES ($1, $2, 4, $3, $4)`,
      ['att-version', ITEM_ID, now, now],
    );
    const app = Fastify({ logger: false });
    registerAuth(app, db, { NODE_ENV: 'test' });
    registerCoaching(app, db);
    await app.ready();
    try {
      const before = await app.inject({
        url: `/api/coaching/items/${ITEM_ID}/guidance?attemptId=att-version`,
      });
      expect(before.statusCode).toBe(200);
      expect(before.json().active).toMatchObject({
        sourceKind: 'system_authored_unreviewed',
        applicablePaperVersion: realVersion,
      });

      const nextVersion = `${PAPER_ID}@pub-test`;
      await insertPublishedVersion(db, nextVersion);
      await db.execute(
        `INSERT INTO item_guidance_versions
           (guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id,
            parent_guidance_id, paraphrases_json, explanation_md, options_analysis_json, is_active)
         VALUES ($1, $2, $3, 'official_human_reviewed', 'unreviewed', NULL, NULL, '[]'::jsonb, $4, '[]'::jsonb, TRUE)`,
        ['guidance-unreviewed-new-version', ITEM_ID, nextVersion, '未审新版官方解析'],
      );
      const after = await app.inject({
        url: `/api/coaching/items/${ITEM_ID}/guidance?attemptId=att-version`,
      });
      expect(after.statusCode).toBe(200);
      expect(after.json().paperVersion).toBe(nextVersion);
      expect(after.json().active).toBeNull();
      expect(JSON.stringify(after.json())).not.toContain('故答案为 A');

      const saved = await app.inject({
        method: 'POST',
        url: `/api/coaching/items/${ITEM_ID}/guidance`,
        payload: {
          attemptId: 'att-version',
          actionId: 'coach-version-save-1',
          explanationMd: '新版个人讲解',
        },
      });
      expect(saved.statusCode).toBe(201);
      expect(saved.json().active).toMatchObject({
        sourceKind: 'user_personal',
        applicablePaperVersion: nextVersion,
        parentGuidanceId: null,
      });
    } finally {
      await app.close();
    }
  });
});
