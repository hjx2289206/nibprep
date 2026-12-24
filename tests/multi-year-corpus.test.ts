import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../server/db/database.js';
import { createTestDb } from '../server/db/database.js';
import { importManifestIntoDb } from '../server/scripts/import-manifest.js';
import { importCorpusIntoDb } from '../server/scripts/corpus/import-corpus.js';
import { promoteVerifiedPaper } from '../server/scripts/corpus/promote-verified.js';
import {
  listOfficialPapers,
  loadOfficialListeningSegments,
  loadOfficialReadingMaterial,
  loadOfficialWordBank,
} from '../server/services/officialPaperLoader.js';

const MANIFEST_PATH = path.resolve(process.cwd(), 'data/manifest/InkPrep-2025-transcription-manifest.json');
const MANIFEST_RAW = fs.readFileSync(MANIFEST_PATH, 'utf8');

async function count(db: DbClient, sql: string, params: readonly unknown[] = []): Promise<number> {
  const row = await db.queryOne<{ c: number | string }>(sql, params);
  return Number(row?.c ?? 0);
}

describe('multi-year CET-4 corpus import & promotion', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
    await importManifestIntoDb(db, MANIFEST_RAW);
  });

  afterEach(async () => {
    await db?.close();
  });

  it('imports non-2025 CET-4 papers as drafts, promotes verified items, and orders newest-first', async () => {
    const fullAudioId = 'CET4-2024-06-2';
    const set3Id = 'CET4-2024-06-3';

    const report = await importCorpusIntoDb(db, { paperIds: [fullAudioId, set3Id] });
    expect(report.papers).toHaveLength(2);

    // Before promotion: papers stay in draft and are gated by availableForPractice/reviewed state.
    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND transcription_state = 'draft'`, [fullAudioId])).toBe(57);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND item_publishable = 1`, [fullAudioId])).toBe(0);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND transcription_state = 'draft'`, [set3Id])).toBe(32);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND transcription_state = 'pending'`, [set3Id])).toBe(25);
    expect(await loadOfficialWordBank(db, fullAudioId)).toMatchObject({ publishable: false });

    const beforePromote = await listOfficialPapers(db);
    expect(beforePromote.find((p) => p.paperId === fullAudioId)?.examReady).toBe(false);
    expect(beforePromote.find((p) => p.paperId === fullAudioId)?.wordBank).toBeNull();
    expect(beforePromote.find((p) => p.paperId === set3Id)?.personalExamReady).toBe(false);
    expect(beforePromote.find((p) => p.paperId === set3Id)?.wordBank).toBeNull();

    // Promote both papers after verifyPaper() succeeds.
    const fullPromo = await promoteVerifiedPaper(db, fullAudioId);
    expect(fullPromo.verified).toBe(true);
    expect(fullPromo.errors).toEqual([]);
    expect(fullPromo.independentTrack).toBe(true);
    expect(fullPromo.examPublishable).toBe(false);
    expect(fullPromo.personalExamReady).toBe(true);

    const set3Promo = await promoteVerifiedPaper(db, set3Id);
    expect(set3Promo.verified).toBe(true);
    expect(set3Promo.errors).toEqual([]);
    expect(set3Promo.independentTrack).toBe(false);
    expect(set3Promo.examPublishable).toBe(false);
    expect(set3Promo.personalExamReady).toBe(false);

    // Item & segment state checks.
    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND transcription_state = 'reviewed' AND key_state = 'reviewed' AND evidence_state = 'reviewed'`, [fullAudioId])).toBe(57);
    expect(await count(db, `SELECT COUNT(*) AS c FROM listening_segments WHERE paper_id = $1 AND timing_source = 'auto_aligned' AND review_state = 'draft'`, [fullAudioId])).toBe(8);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND type NOT LIKE 'listen_%' AND transcription_state = 'reviewed'`, [set3Id])).toBe(32);
    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND type LIKE 'listen_%' AND transcription_state = 'pending'`, [set3Id])).toBe(25);
    expect(await count(db, `SELECT COUNT(*) AS c FROM listening_segments WHERE paper_id = $1`, [set3Id])).toBe(0);

    // Catalog ordering: 2025 CET-4 papers come before 2024 CET-4 papers.
    const papers = await listOfficialPapers(db);
    const cet4Ids = papers.filter((p) => p.exam === 'CET4').map((p) => p.paperId);
    const idx2025 = cet4Ids.indexOf('CET4-2025-12-1');
    const idx2024_2 = cet4Ids.indexOf(fullAudioId);
    const idx2024_3 = cet4Ids.indexOf(set3Id);
    expect(idx2025).toBeGreaterThanOrEqual(0);
    expect(idx2024_2).toBeGreaterThan(idx2025);
    expect(idx2024_3).toBeGreaterThan(idx2024_2);

    const promotedFull = papers.find((p) => p.paperId === fullAudioId)!;
    const promotedSet3 = papers.find((p) => p.paperId === set3Id)!;
    expect(promotedFull.personalExamReady).toBe(true);
    expect(promotedFull.wordBank).not.toBeNull();
    expect(promotedSet3.personalExamReady).toBe(false);
    expect(promotedSet3.wordBank).not.toBeNull();

    // Loaders work end-to-end on promoted non-2025 papers.
    expect(await loadOfficialWordBank(db, fullAudioId)).toMatchObject({ publishable: true });
    expect(await loadOfficialReadingMaterial(db, fullAudioId, undefined, `${fullAudioId}-C1`)).not.toBeNull();
    expect(await loadOfficialListeningSegments(db, fullAudioId, { allowAutoAlignedPractice: true })).toHaveLength(8);
  });

  it('imports and promotes a scanned-PDF VLM CET-4 paper (CET4-2023-12-1)', async () => {
    const scannedId = 'CET4-2023-12-1';
    const report = await importCorpusIntoDb(db, { paperIds: [scannedId] });
    expect(report.papers).toHaveLength(1);
    expect(report.papers[0].modes.draftItemsUpdated).toBe(57);
    expect(report.papers[0].modes.segmentsUpserted).toBe(8);

    const promo = await promoteVerifiedPaper(db, scannedId);
    expect(promo.verified).toBe(true);
    expect(promo.errors).toEqual([]);
    expect(promo.independentTrack).toBe(true);
    expect(promo.examPublishable).toBe(false);
    expect(promo.personalExamReady).toBe(true);

    expect(await count(db, `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND transcription_state = 'reviewed' AND key_state = 'reviewed' AND evidence_state = 'reviewed'`, [scannedId])).toBe(57);
    expect(await count(db, `SELECT COUNT(*) AS c FROM listening_segments WHERE paper_id = $1 AND timing_source = 'auto_aligned' AND review_state = 'draft'`, [scannedId])).toBe(8);
    expect(await loadOfficialWordBank(db, scannedId)).toMatchObject({ publishable: true });
    expect(await loadOfficialReadingMaterial(db, scannedId, undefined, `${scannedId}-C1`)).not.toBeNull();
    expect(await loadOfficialListeningSegments(db, scannedId, { allowAutoAlignedPractice: true })).toHaveLength(8);
  });
});
