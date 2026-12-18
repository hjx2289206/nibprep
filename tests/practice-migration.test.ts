import fs from 'node:fs';
import path from 'node:path';
import type { DbClient } from '../server/db/database.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { runAsUser } from '../server/auth/identity.js';
import { importManifestIntoDb } from '../server/scripts/import-manifest.js';
import { prepareCet4202512Set1 } from '../server/scripts/prepare-cet4-2025-12-1.js';
import { advanceReadingHint, type TrimmedHintView } from '../server/services/hintEngine.js';
import { loadOfficialReadingMaterial } from '../server/services/officialPaperLoader.js';
import { loadReadingGuidance } from '../server/services/readingGuidance.js';
import { FIXTURE_CAREFUL_READING } from '../shared/demo/regressionFixtures.js';

const PAPER_ID = 'CET4-2025-12-1';
const ITEM_ID = 'CET4-2025-12-1-46';

async function prepareOfficialPaper(db: DbClient): Promise<void> {
  const manifestPath = path.resolve(
    process.cwd(),
    'data/manifest/InkPrep-2025-transcription-manifest.json',
  );
  await importManifestIntoDb(db, fs.readFileSync(manifestPath, 'utf8'));
  await prepareCet4202512Set1(db);
}

async function insertAttempt(db: DbClient, attemptId: string, paperId: string, paperVersion: string): Promise<void> {
  const now = new Date().toISOString();
  await db.execute(`INSERT INTO attempts
      (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
     VALUES ($1, $2, $3, $4, 'CET4', 'practice', 'in_progress', $5, $6)`,
  [attemptId, DEFAULT_USER_ID, paperId, paperVersion, Date.now(), now]);
}

describe('practice migration: item_guidance_versions', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  it('seeds the ten honest system rows bound to the real first paper version during preparation, then reads DB as source of truth', async () => {
    await prepareOfficialPaper(db);
    const fixture = await loadOfficialReadingMaterial(db, PAPER_ID, ITEM_ID);
    expect(fixture).not.toBeNull();
    const question = fixture!.questions.find((q) => q.itemId === ITEM_ID)!;
    const paper = await db.queryOne<{ current_paper_version: string }>(
      `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
      [PAPER_ID],
    );
    const realVersion = paper!.current_paper_version;
    expect(realVersion).toBe(fixture!.paperVersion);
    expect(realVersion).toMatch(/^CET4-2025-12-1@m1-m5\.v1-[0-9a-f]{8}$/);
    expect(realVersion).not.toBe(`${PAPER_ID}@v1`);

    const before = await db.query(`SELECT guidance_id FROM item_guidance_versions`);
    expect(before).toHaveLength(10);

    const loaded = await loadReadingGuidance(db, question, PAPER_ID, fixture!.paperVersion);
    expect(loaded.paraphrases).toHaveLength(2);
    expect(loaded.explanation).toContain('故答案为 A');

    const rows = await db.query(
      `SELECT guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id, is_active
         FROM item_guidance_versions ORDER BY item_id`,
    ) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      expect(row).toMatchObject({
        applicable_paper_version: realVersion,
        source_kind: 'system_authored_unreviewed',
        review_state: 'unreviewed',
        user_id: null,
        is_active: true,
      });
    }
    expect(rows.find((row) => row.item_id === ITEM_ID)).toMatchObject({
      guidance_id: `guidance-${ITEM_ID}-v1`,
    });

    await loadReadingGuidance(db, question, PAPER_ID, fixture!.paperVersion);
    const afterReload = await db.query(`SELECT guidance_id FROM item_guidance_versions`);
    expect(afterReload).toHaveLength(10);

    // Demo fixture guidance stays local and never enters the real table.
    const demoQuestion = FIXTURE_CAREFUL_READING.questions[0];
    const demoGuidance = await loadReadingGuidance(
      db,
      demoQuestion,
      FIXTURE_CAREFUL_READING.paperId,
      FIXTURE_CAREFUL_READING.paperVersion,
    );
    expect(demoGuidance.explanation).toContain('故答案为 B');
    const demoRows = await db.queryOne(
      `SELECT COUNT(*) AS c FROM item_guidance_versions WHERE item_id = $1`,
      [demoQuestion.itemId],
    ) as { c: number };
    expect(Number(demoRows.c)).toBe(0);

    // A reviewed official row takes precedence over the unreviewed system seed.
    await db.execute(
      `INSERT INTO item_guidance_versions
         (guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id,
          parent_guidance_id, paraphrases_json, explanation_md, options_analysis_json, is_active)
       VALUES ($1, $2, $3, 'official_human_reviewed', 'reviewed', NULL, NULL, '[]'::jsonb, $4, '[]'::jsonb, TRUE)`,
      ['guidance-reviewed-46', ITEM_ID, realVersion, '人工复核解析'],
    );
    const reviewed = await loadReadingGuidance(db, question, PAPER_ID, fixture!.paperVersion);
    expect(reviewed.explanation).toBe('人工复核解析');
  });

  it('serves DB guidance through the 4-step hint flow without leaking at L3 and uses DB explanation at L4', async () => {
    await prepareOfficialPaper(db);
    const fixture = await loadOfficialReadingMaterial(db, PAPER_ID, ITEM_ID);
    const question = fixture!.questions.find((q) => q.itemId === ITEM_ID)!;
    const attemptId = 'att-practice-guidance';
    await insertAttempt(db, attemptId, PAPER_ID, `${PAPER_ID}@draft`);

    await runAsUser(DEFAULT_USER_ID, async () => {
      const step = (expectedLevel: number) => advanceReadingHint({
        db,
        attemptId,
        itemId: ITEM_ID,
        expectedLevel,
        actionId: `guidance-step-${expectedLevel}`,
      });

      for (const level of [0, 1, 2]) {
        const res = await step(level);
        expect(res.statusCode).toBe(200);
        if (level === 2) {
          const hint = res.body.hint as TrimmedHintView;
          expect(hint.hintLevel).toBe(3);
          expect(hint.revealed).toBeUndefined();
          expect(hint.paraphrases?.length).toBeGreaterThan(0);
          const serialized = JSON.stringify(hint.paraphrases);
          expect(serialized).not.toContain(question.answer);
          expect(serialized).not.toContain('故答案为');
          expect(serialized).not.toContain(question.evidenceExcerpt);
          expect(serialized).not.toContain(question.evidenceLocationLabel);
        }
      }

      await db.execute(
        `UPDATE item_guidance_versions SET explanation_md = $1 WHERE guidance_id = $2`,
        ['DB_GUIDANCE_MARKER', `guidance-${ITEM_ID}-v1`],
      );
      const reveal = await step(3);
      expect(reveal.statusCode).toBe(200);
      const hint = reveal.body.hint as TrimmedHintView;
      expect(hint.revealed?.reviewedExplanationZh).toBe('DB_GUIDANCE_MARKER');
      expect(hint.revealed?.answer).toBe(question.answer);
    });
  });
});
