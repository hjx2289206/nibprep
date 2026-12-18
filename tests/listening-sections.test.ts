import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';
import type { OfficialListeningSectionMeta } from '../server/services/officialPaperLoader.js';

const paperId = 'CET4-2025-12-1';
const segmentIds = [
  `${paperId}-SEG-N1`,
  `${paperId}-SEG-N2`,
  `${paperId}-SEG-N3`,
  `${paperId}-SEG-C1`,
  `${paperId}-SEG-C2`,
  `${paperId}-SEG-P1`,
  `${paperId}-SEG-P2`,
  `${paperId}-SEG-P3`,
];

async function setupApp() {
  const db = await createTestDb();
  const app = await buildApp({
    db,
    env: { ...process.env, LLM_API_KEY: '' },
    autoImportManifest: true,
  });
  await app.ready();
  return { db, app };
}

async function verifySegments(db: DbClient, ids: string[]) {
  const now = new Date().toISOString();
  const markSegment = `UPDATE listening_segments
     SET review_state = 'reviewed', timing_source = 'human_verified', updated_at = $1
     WHERE paper_id = $2 AND segment_id = $3`;
  const markItems = `UPDATE items
     SET audio_mapping = 'verified', item_publishable = 1, updated_at = $1
     WHERE paper_id = $2 AND segment_id = $3`;
  for (const segmentId of ids) {
    await db.execute(markSegment, [now, paperId, segmentId]);
    await db.execute(markItems, [now, paperId, segmentId]);
  }
}

async function readCatalogSections(app: FastifyInstance) {
  const res = await app.inject({ url: `/api/official/papers/${paperId}/catalog` });
  expect(res.statusCode).toBe(200);
  return res.json().listeningSections as OfficialListeningSectionMeta[];
}

async function readListedSections(app: FastifyInstance) {
  const res = await app.inject({ url: '/api/official/papers' });
  expect(res.statusCode).toBe(200);
  const paper = (res.json().papers as Array<{ paperId: string; listeningSections: OfficialListeningSectionMeta[] }>).find(
    (p) => p.paperId === paperId,
  );
  expect(paper).toBeDefined();
  return paper!.listeningSections;
}

describe('official listening section metadata and single-segment content gate', () => {
  it('reports unpublished A/B/C metadata from real segment numbers without leaking content', async () => {
    const { db, app } = await setupApp();
    try {
      const sections = await readCatalogSections(app);
      const listed = await readListedSections(app);
      expect(listed).toEqual(sections);
      expect(sections.map((s) => s.id)).toEqual(['A', 'B', 'C']);
      expect(sections.map((s) => s.segments.map((seg) => seg.numbers))).toEqual([
        [[1, 2], [3, 4], [5, 6, 7]],
        [[8, 9, 10, 11], [12, 13, 14, 15]],
        [[16, 17, 18], [19, 20, 21], [22, 23, 24, 25]],
      ]);

      const timingRows = await db.query(`SELECT segment_id, start_ms, end_ms FROM listening_segments WHERE paper_id = $1`, [paperId]) as Array<{ segment_id: string; start_ms: number; end_ms: number }>;
      const timingById = new Map(timingRows.map((row) => [row.segment_id, row]));

      for (const section of sections) {
        expect(section.publishable).toBe(false);
        expect(section.title.length).toBeGreaterThan(0);
        expect(Object.keys(section).sort()).toEqual([
          'id',
          'practiceReady',
          'publishable',
          'segments',
          'title',
        ]);
        expect(section.practiceReady).toBe(true);
        for (const segment of section.segments) {
          expect(segment.publishable).toBe(false);
          expect(segment.practiceReady).toBe(true);
          expect(segment.endMs).toBeGreaterThan(segment.startMs);
          expect(Object.keys(segment).sort()).toEqual([
            'endMs',
            'numbers',
            'practiceReady',
            'publishable',
            'segmentId',
            'startMs',
          ]);
          const row = timingById.get(segment.segmentId)!;
          expect(segment.startMs).toBe(Number(row.start_ms));
          expect(segment.endMs).toBe(Number(row.end_ms));
        }
      }

      const cue = await db.queryOne(`SELECT text FROM listening_cues WHERE segment_id = $1 ORDER BY order_index ASC LIMIT 1`, [segmentIds[0]]) as { text: string };
      const serialized = JSON.stringify(sections);
      expect(serialized).not.toContain(cue.text);
      expect(serialized).not.toContain('answerKey');
      expect(serialized).not.toContain('evidenceExcerpt');
      expect(serialized).not.toContain('reviewedExplanationZh');

      const other = await app.inject({ url: '/api/official/papers/CET4-2025-06-1/catalog' });
      expect(other.statusCode).toBe(200);
      const otherSections = other.json().listeningSections as OfficialListeningSectionMeta[];
      expect(otherSections.map((s) => s.id)).toEqual(['A', 'B', 'C']);
      expect(otherSections.every((s) => !s.publishable && s.segments.length === 0)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('keeps a section unpublished until all segments and the real question-number range are complete', async () => {
    const { db, app } = await setupApp();
    try {
      await verifySegments(db, [segmentIds[0]]);
      let sections = await readCatalogSections(app);
      expect(sections[0].segments[0].publishable).toBe(true);
      expect(sections[0].segments.slice(1).every((seg) => !seg.publishable)).toBe(true);
      expect(sections[0].publishable).toBe(false);
      expect(sections[1].publishable).toBe(false);
      expect(sections[2].publishable).toBe(false);

      await verifySegments(db, [segmentIds[1], segmentIds[2]]);
      sections = await readCatalogSections(app);
      expect(sections[0].publishable).toBe(true);
      expect(sections[0].segments.every((seg) => seg.publishable)).toBe(true);
      expect(sections[1].publishable).toBe(false);
      expect(sections[2].publishable).toBe(false);

      await db.execute(`UPDATE items SET printed_no = 8 WHERE paper_id = $1 AND item_id = $2`, [paperId, `${paperId}-07`]);
      sections = await readCatalogSections(app);
      expect(sections[0].publishable).toBe(false);
      expect(sections[0].segments.find((seg) => seg.segmentId === segmentIds[2])?.publishable).toBe(false);

      await db.execute(`UPDATE items SET printed_no = 7 WHERE paper_id = $1 AND item_id = $2`, [paperId, `${paperId}-07`]);
      sections = await readCatalogSections(app);
      expect(sections[0].publishable).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('publishes complete A/B/C metadata only when all eight segments are verified and numbered 1-25', async () => {
    const { db, app } = await setupApp();
    try {
      await verifySegments(db, segmentIds);
      let sections = await readCatalogSections(app);
      expect(sections.map((s) => s.publishable)).toEqual([true, true, true]);
      expect(sections.map((s) => s.segments.map((seg) => seg.numbers))).toEqual([
        [[1, 2], [3, 4], [5, 6, 7]],
        [[8, 9, 10, 11], [12, 13, 14, 15]],
        [[16, 17, 18], [19, 20, 21], [22, 23, 24, 25]],
      ]);
      expect(sections.every((s) => s.segments.every((seg) => seg.publishable))).toBe(true);
      expect(await readListedSections(app)).toEqual(sections);

      await db.execute(`UPDATE items SET printed_no = NULL WHERE paper_id = $1 AND item_id = $2`, [paperId, `${paperId}-07`]);
      sections = await readCatalogSections(app);
      expect(sections[0].publishable).toBe(false);
      expect(sections[0].segments[2].publishable).toBe(false);
      expect(sections[0].segments[2].numbers).toEqual([5, 6]);
      expect(sections[1].publishable).toBe(true);
      expect(sections[2].publishable).toBe(true);

      await db.execute(`UPDATE items SET printed_no = 7 WHERE paper_id = $1 AND item_id = $2`, [paperId, `${paperId}-07`]);
      sections = await readCatalogSections(app);
      expect(sections.map((s) => s.publishable)).toEqual([true, true, true]);
    } finally {
      await app.close();
    }
  });

  it('gates single-segment content until that segment passes verification without exposing sibling content', async () => {
    const { db, app } = await setupApp();
    try {
      const create = await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId, mode: 'practice', exam: 'CET4' },
      });
      expect(create.statusCode).toBe(201);
      const { attemptId } = create.json() as { attemptId: string };
      const n1 = segmentIds[0];
      const n2 = segmentIds[1];
      const n1Cue = await db.queryOne(`SELECT text FROM listening_cues WHERE segment_id = $1 ORDER BY order_index ASC LIMIT 1`, [n1]) as { text: string };
      const n2Cue = await db.queryOne(`SELECT text FROM listening_cues WHERE segment_id = $1 ORDER BY order_index ASC LIMIT 1`, [n2]) as { text: string };

      await db.execute(`UPDATE listening_segments SET review_state = 'blocked' WHERE paper_id = $1 AND segment_id IN ($2, $3)`, [paperId, n1, n2]);

      const blocked = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(n1)}`,
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error).toBe('SEGMENT_NOT_PUBLISHABLE');
      expect(blocked.json().segment).toBeUndefined();
      expect(blocked.json().questions).toBeUndefined();
      expect(blocked.body).not.toContain(n1Cue.text);

      const unknown = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(`${paperId}-SEG-X1`)}`,
      });
      expect(unknown.statusCode).toBe(404);

      await verifySegments(db, [n1]);
      const published = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(n1)}`,
      });
      expect(published.statusCode).toBe(200);
      const data = published.json();
      expect(data.segment.segmentId).toBe(n1);
      expect(data.segment.cues).toEqual([]);
      expect(data.questions.map((q: { itemId: string }) => q.itemId)).toEqual([
        `${paperId}-01`,
        `${paperId}-02`,
      ]);
      for (const q of data.questions as Array<Record<string, unknown>>) {
        expect(q).not.toHaveProperty('answer');
        expect((q.hint as Record<string, unknown>).revealed).toBeUndefined();
        expect((q.hint as Record<string, unknown>).evidenceCueIds).toBeUndefined();
      }
      expect(published.body).not.toContain(n1Cue.text);
      expect(published.body).not.toContain('"answer":');

      const sibling = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(n2)}`,
      });
      expect(sibling.statusCode).toBe(403);
      expect(sibling.json().error).toBe('SEGMENT_NOT_PUBLISHABLE');
      expect(sibling.body).not.toContain(n2Cue.text);

      const hint = await app.inject({
        method: 'POST',
        url: `/api/attempts/${attemptId}/segments/${n1}/questions/${paperId}-01/hint`,
        payload: { expectedLevel: 0, actionId: 'listening-sections-gate-1' },
      });
      expect(hint.statusCode).toBe(200);
      const cues = hint.json().cues as Array<{ id?: string; text?: string }>;
      expect(cues.length).toBeGreaterThan(0);
      expect(cues.every((cue) => String(cue.id).includes(n1))).toBe(true);
      expect(hint.body).not.toContain(n2Cue.text);
      expect(hint.json().hint.revealed).toBeUndefined();

      await db.execute(`DELETE FROM listening_cues WHERE cue_id = $1`, [`${n1}-q1`]);
      const closed = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(n1)}`,
      });
      expect(closed.statusCode).toBe(403);
      expect(closed.json().error).toBe('SEGMENT_NOT_PUBLISHABLE');
      expect(closed.body).not.toContain(n1Cue.text);
    } finally {
      await app.close();
    }
  });
});
