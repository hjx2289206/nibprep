import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { buildApp } from '../server/app.js';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { assertAttemptOwnsSegment } from '../server/services/attemptGuard.js';
import { runAsUser } from '../server/auth/identity.js';
import { loadOfficialListeningSegment } from '../server/services/officialPaperLoader.js';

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

interface SegmentView {
  segmentId: string;
  startMs: number;
  endMs: number;
  cueCount: number;
  timingSource: string;
  reviewState: string;
  totalItems: number;
  publishableItems: number;
  publishable: boolean;
  practiceReady: boolean;
  practiceTier: string;
}

interface SectionSegmentsView {
  segmentId: string;
  startMs: number;
  endMs: number;
  numbers: number[];
  publishable: boolean;
  practiceReady: boolean;
}

interface SectionView {
  id: string;
  title: string;
  publishable: boolean;
  practiceReady: boolean;
  segments: SectionSegmentsView[];
}

interface CatalogView {
  validation: {
    publishableItems: number;
    practiceReadyItems: number;
    practiceOpenListeningSegments: number;
    audioAvailable: boolean;
    listeningAudit: { invalidBoundarySegments: string[] };
  };
  listeningSegments: SegmentView[];
  listeningSections: SectionView[];
  examReady: boolean;
  personalExamReady: boolean;
}

interface ListedPaperView {
  paperId: string;
  examReady: boolean;
  personalExamReady: boolean;
  audioAvailable: boolean;
  hasLocalAudio: boolean;
  listeningSegments: SegmentView[];
  listeningSections: SectionView[];
}

interface SummaryView {
  totals: {
    publishableCount: number;
    practiceReadyCount: number;
    examReadyPapers: number;
  };
  papers: Array<{
    paperId: string;
    publishableItems: number;
    practiceReadyItems: number;
    examPublishable: boolean;
  }>;
}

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

async function catalog(app: FastifyInstance): Promise<CatalogView> {
  const res = await app.inject({ url: `/api/official/papers/${paperId}/catalog` });
  expect(res.statusCode).toBe(200);
  return res.json() as CatalogView;
}

async function listedPaper(app: FastifyInstance, id = paperId): Promise<ListedPaperView> {
  const res = await app.inject({ url: '/api/official/papers' });
  expect(res.statusCode).toBe(200);
  const body = res.json() as { papers: ListedPaperView[] };
  const paper = body.papers.find((item) => item.paperId === id);
  expect(paper).toBeDefined();
  return paper!;
}

async function markVerified(db: DbClient, ids: string[]) {
  const now = new Date().toISOString();
  const seg = `UPDATE listening_segments
     SET review_state = 'reviewed', timing_source = 'human_verified', updated_at = $1
     WHERE paper_id = $2 AND segment_id = $3`;
  const item = `UPDATE items
     SET audio_mapping = 'verified', item_publishable = 1, updated_at = $1
     WHERE paper_id = $2 AND segment_id = $3`;
  for (const id of ids) {
    await db.execute(seg, [now, paperId, id]);
    await db.execute(item, [now, paperId, id]);
  }
}

async function createPracticeAttempt(app: FastifyInstance) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/attempts',
    payload: { paperId, mode: 'practice', exam: 'CET4' },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { attemptId: string }).attemptId;
}

describe('L0-L3 listening practice tiers without faking human verification', () => {
  it('opens the auto-aligned first set as L2 practice while preserving publishable/exam gates and summary counts', async () => {
    const { db, app } = await setupApp();
    try {
      const cat = await catalog(app);
      expect(cat.validation.publishableItems).toBe(32);
      expect(cat.validation.practiceOpenListeningSegments).toBe(8);
      expect(cat.validation.practiceReadyItems).toBe(57);
      expect(cat.examReady).toBe(false);
      expect(cat.personalExamReady).toBe(true);
      expect(cat.listeningSegments.every((seg) => seg.publishable === false)).toBe(true);
      expect(
        cat.listeningSegments.every(
          (seg) => seg.practiceTier === 'auto_aligned_practice' && seg.practiceReady,
        ),
      ).toBe(true);
      expect(
        cat.listeningSections.every((section) => section.publishable === false && section.practiceReady),
      ).toBe(true);
      expect(
        cat.listeningSections
          .flatMap((section) => section.segments)
          .every((seg) => seg.publishable === false && seg.practiceReady),
      ).toBe(true);

      const listed = await listedPaper(app);
      expect(listed.hasLocalAudio).toBe(true);
      expect(listed.listeningSegments).toEqual(cat.listeningSegments);
      expect(listed.listeningSections).toEqual(cat.listeningSections);
      expect(listed.examReady).toBe(false);
      expect(listed.personalExamReady).toBe(true);
      const other = await listedPaper(app, 'CET4-2025-06-1');
      expect(other.audioAvailable).toBe(false);

      const summary = (await app.inject({ url: '/api/workbench/summary?exam=CET4' })).json() as SummaryView;
      expect(summary.totals.publishableCount).toBe(32);
      expect(summary.totals.practiceReadyCount).toBe(57);
      expect(summary.papers.find((p) => p.paperId === paperId)).toMatchObject({
        publishableItems: 32,
        practiceReadyItems: 57,
        examPublishable: false,
      });

      const n1 = segmentIds[0];
      expect(await loadOfficialListeningSegment(db, paperId, n1)).toBeNull();
      const l2 = await loadOfficialListeningSegment(db, paperId, n1, { allowAutoAlignedPractice: true });
      expect(l2?.timelineVerified).toBe(false);
      expect(l2?.questions.length).toBe(2);

      const attemptId = await createPracticeAttempt(app);
      const blockedExam = await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId, examMode: 'formal' },
      });
      expect(blockedExam.statusCode).toBe(403);
      expect(blockedExam.json().error).toBe('PAPER_NOT_PUBLISHABLE_FOR_EXAM');

      const nowMs = Date.now();
      await db.execute(`INSERT INTO attempts
          (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, ['att-exam-l2', DEFAULT_USER_ID, paperId, `${paperId}@draft`, 'CET4', 'exam', 'in_progress', nowMs, new Date(nowMs).toISOString()]);
      await runAsUser(DEFAULT_USER_ID, async () => {
        const practiceGuard = await assertAttemptOwnsSegment(db, attemptId, n1);
        expect(practiceGuard.ok).toBe(true);
        const examGuard = await assertAttemptOwnsSegment(db, 'att-exam-l2', n1);
        expect(examGuard.ok).toBe(false);
        if (!examGuard.ok) expect(examGuard.statusCode).toBe(403);
      });

      const loaded = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(n1)}`,
      });
      expect(loaded.statusCode).toBe(200);
      const initial = loaded.json() as {
        segment: { cues: unknown[] };
        questions: Array<Record<string, unknown> & { itemId: string }>;
      };
      expect(initial.segment.cues).toEqual([]);
      expect(initial.questions.map((q) => q.itemId)).toEqual([`${paperId}-01`, `${paperId}-02`]);
      for (const q of initial.questions) {
        expect(q).not.toHaveProperty('answer');
        expect((q.hint as Record<string, unknown>).revealed).toBeUndefined();
      }

      const subtitles = await app.inject({
        method: 'POST',
        url: `/api/attempts/${attemptId}/segments/${encodeURIComponent(n1)}/subtitles`,
        payload: {},
      });
      expect(subtitles.statusCode).toBe(200);
      expect((subtitles.json() as { cues: unknown[] }).cues.length).toBeGreaterThan(0);

      const answers = await db.query(`SELECT item_id, (payload_json::jsonb ->> 'answerKey') AS "answerKey"
           FROM items WHERE paper_id = $1 AND segment_id = $2 ORDER BY paper_order`, [paperId, n1]) as Array<{ item_id: string; answerKey: string }>;
      expect(answers.map((a) => a.item_id)).toEqual([`${paperId}-01`, `${paperId}-02`]);
      for (const row of answers) {
        const patch = await app.inject({
          method: 'PATCH',
          url: `/api/attempts/${attemptId}/draft`,
          payload: { itemId: row.item_id, selectedAnswer: row.answerKey },
        });
        expect(patch.statusCode).toBe(200);
      }

      const check = await app.inject({
        method: 'POST',
        url: `/api/attempts/${attemptId}/segments/${encodeURIComponent(n1)}/check`,
        payload: { actionId: 'l2-check-1' },
      });
      expect(check.statusCode).toBe(200);
      const checked = check.json() as { correctCount: number; results: unknown[] };
      expect(checked.correctCount).toBe(2);
      expect(checked.results).toHaveLength(2);

      const first = answers[0];
      const wrong = first.answerKey === 'A' ? 'B' : 'A';
      const revision = await app.inject({
        method: 'POST',
        url: `/api/attempts/${attemptId}/questions/${first.item_id}/revisions`,
        payload: { answerValue: wrong },
      });
      expect(revision.statusCode).toBe(201);
      expect((revision.json() as { preservesFrozenOriginal: boolean }).preservesFrozenOriginal).toBe(true);
      const frozenDraft = await app.inject({
        method: 'PATCH',
        url: `/api/attempts/${attemptId}/draft`,
        payload: { itemId: first.item_id, selectedAnswer: wrong },
      });
      expect(frozenDraft.statusCode).toBe(409);

      const segmentRow = await db.queryOne(`SELECT timing_source, review_state FROM listening_segments WHERE segment_id = $1`, [n1]) as { timing_source: string; review_state: string };
      expect(segmentRow).toEqual({ timing_source: 'auto_aligned', review_state: 'draft' });
      const itemRow = await db.queryOne(`SELECT audio_mapping FROM items WHERE item_id = $1`, [`${paperId}-01`]) as { audio_mapping: string };
      expect(itemRow.audio_mapping).toBe('verify_listed');
      const paperRow = await db.queryOne(`SELECT exam_publishable FROM papers WHERE paper_id = $1`, [paperId]) as { exam_publishable: number };
      expect(paperRow.exam_publishable).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('downgrades an unreviewed item to audio_only (L1) and blocks single-segment practice', async () => {
    const { db, app } = await setupApp();
    try {
      await db.execute(`UPDATE items SET key_state = 'draft' WHERE item_id = $1`, [`${paperId}-01`]);
      const cat = await catalog(app);
      const n1 = cat.listeningSegments.find((seg) => seg.segmentId === segmentIds[0]);
      const n2 = cat.listeningSegments.find((seg) => seg.segmentId === segmentIds[1]);
      expect(n1).toMatchObject({ practiceTier: 'audio_only', practiceReady: false, publishable: false });
      expect(n2).toMatchObject({
        practiceTier: 'auto_aligned_practice',
        practiceReady: true,
        publishable: false,
      });
      expect(cat.listeningSections[0].practiceReady).toBe(false);
      expect(cat.listeningSections[0].publishable).toBe(false);
      expect(cat.listeningSections[1].practiceReady).toBe(true);
      expect(cat.validation.practiceOpenListeningSegments).toBe(7);
      expect(cat.validation.practiceReadyItems).toBe(55);
      expect(cat.validation.publishableItems).toBe(32);
      expect(cat.examReady).toBe(false);

      const summary = (await app.inject({ url: '/api/workbench/summary?exam=CET4' })).json() as SummaryView;
      expect(summary.totals.publishableCount).toBe(32);
      expect(summary.totals.practiceReadyCount).toBe(55);

      const attemptId = await createPracticeAttempt(app);
      const blocked = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(segmentIds[0])}`,
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error).toBe('SEGMENT_NOT_PUBLISHABLE');
      const sibling = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(segmentIds[1])}`,
      });
      expect(sibling.statusCode).toBe(200);
      expect(await loadOfficialListeningSegment(db, paperId, segmentIds[0], { allowAutoAlignedPractice: true })).toBeNull();

      await db.execute(`UPDATE items SET key_state = 'reviewed', audio_mapping = 'conflict_blocked' WHERE item_id = $1`, [`${paperId}-01`]);
      const conflicted = await catalog(app);
      expect(conflicted.listeningSegments.find((seg) => seg.segmentId === segmentIds[0])).toMatchObject({
        practiceTier: 'locked',
        practiceReady: false,
      });
    } finally {
      await app.close();
    }
  });

  it('blocks blocked segments and invalid or missing question cues without changing publishable flags', async () => {
    const { db, app } = await setupApp();
    try {
      const n1 = segmentIds[0];
      const attemptId = await createPracticeAttempt(app);

      await db.execute(`UPDATE listening_segments SET review_state = 'blocked' WHERE segment_id = $1`, [n1]);
      let cat = await catalog(app);
      let seg = cat.listeningSegments.find((item) => item.segmentId === n1);
      expect(seg).toMatchObject({ practiceTier: 'locked', practiceReady: false, publishable: false });
      expect(cat.validation.practiceOpenListeningSegments).toBe(7);
      expect(cat.examReady).toBe(false);
      let res = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(n1)}`,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('SEGMENT_NOT_PUBLISHABLE');

      await db.execute(`UPDATE listening_segments SET review_state = 'draft' WHERE segment_id = $1`, [n1]);
      await db.execute(`UPDATE listening_cues SET kind = 'utterance' WHERE cue_id = $1`, [`${n1}-q1`]);
      cat = await catalog(app);
      seg = cat.listeningSegments.find((item) => item.segmentId === n1);
      expect(seg).toMatchObject({ practiceTier: 'locked', practiceReady: false, publishable: false });
      expect(await loadOfficialListeningSegment(db, paperId, n1, { allowAutoAlignedPractice: true })).toBeNull();

      await db.execute(`UPDATE listening_cues SET kind = 'question' WHERE cue_id = $1`, [`${n1}-q1`]);
      const firstCue = await db.queryOne(`SELECT cue_id FROM listening_cues WHERE segment_id = $1 ORDER BY order_index ASC LIMIT 1`, [n1]) as { cue_id: string };
      await db.execute(`UPDATE listening_cues SET end_ms = end_ms + 1000000 WHERE cue_id = $1`, [firstCue.cue_id]);
      cat = await catalog(app);
      seg = cat.listeningSegments.find((item) => item.segmentId === n1);
      expect(seg).toMatchObject({ practiceTier: 'locked', practiceReady: false, publishable: false });
      expect(cat.validation.listeningAudit.invalidBoundarySegments).toContain(n1);
      res = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(n1)}`,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('SEGMENT_NOT_PUBLISHABLE');
    } finally {
      await app.close();
    }
  });

  it('requires the real source hash to match before opening L2 practice or counting practiceReady items', async () => {
    const { db, app } = await setupApp();
    try {
      const raw = await db.queryOne(`SELECT full_audio_json FROM papers WHERE paper_id = $1`, [paperId]) as {
        full_audio_json: string;
      };
      const audio = JSON.parse(raw.full_audio_json) as Record<string, unknown>;
      audio.sourceHash = '0'.repeat(64);
      await db.execute(`UPDATE papers SET full_audio_json = $1 WHERE paper_id = $2`, [JSON.stringify(audio), paperId]);
      const cat = await catalog(app);
      expect(cat.validation.audioAvailable).toBe(false);
      expect(cat.validation.practiceOpenListeningSegments).toBe(0);
      expect(cat.validation.practiceReadyItems).toBe(32);
      expect(
        cat.listeningSegments.every((seg) => seg.practiceTier === 'locked' && seg.practiceReady === false),
      ).toBe(true);
      expect(cat.listeningSegments.every((seg) => seg.publishable === false)).toBe(true);
      expect(
        cat.listeningSections.every(
          (section) => section.practiceReady === false && section.publishable === false,
        ),
      ).toBe(true);
      expect(cat.examReady).toBe(false);

      const listed = await listedPaper(app);
      expect(listed.hasLocalAudio).toBe(true);
      expect(listed.audioAvailable).toBe(false);
      const summary = (await app.inject({ url: '/api/workbench/summary?exam=CET4' })).json() as SummaryView;
      expect(summary.totals.publishableCount).toBe(32);
      expect(summary.totals.practiceReadyCount).toBe(32);

      const attemptId = await createPracticeAttempt(app);
      const res = await app.inject({
        url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(segmentIds[0])}`,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('SEGMENT_NOT_PUBLISHABLE');
    } finally {
      await app.close();
    }
  });

  it('promotes verified segments to L3 verified_official and keeps publishable/exam gates honest', async () => {
    const { db, app } = await setupApp();
    try {
      await markVerified(db, segmentIds);
      const cat = await catalog(app);
      expect(
        cat.listeningSegments.every(
          (seg) => seg.practiceTier === 'verified_official' && seg.practiceReady && seg.publishable,
        ),
      ).toBe(true);
      expect(
        cat.listeningSections.every((section) => section.practiceReady && section.publishable),
      ).toBe(true);
      expect(
        cat.listeningSections.every((section) =>
          section.segments.every((seg) => seg.practiceReady && seg.publishable),
        ),
      ).toBe(true);
      expect(cat.validation.publishableItems).toBe(57);
      expect(cat.validation.practiceReadyItems).toBe(57);
      expect(cat.validation.practiceOpenListeningSegments).toBe(8);
      expect(cat.examReady).toBe(false);
      expect(cat.personalExamReady).toBe(true);

      const verified = await loadOfficialListeningSegment(db, paperId, segmentIds[0]);
      expect(verified).not.toBeNull();
      expect(verified?.timelineVerified).toBe(true);

      const summary = (await app.inject({ url: '/api/workbench/summary?exam=CET4' })).json() as SummaryView;
      expect(summary.totals.publishableCount).toBe(57);
      expect(summary.totals.practiceReadyCount).toBe(57);
      expect(summary.totals.examReadyPapers).toBe(0);

      const exam = await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId, examMode: 'formal' },
      });
      expect(exam.statusCode).toBe(403);
      expect(exam.json().error).toBe('PAPER_NOT_PUBLISHABLE_FOR_EXAM');
    } finally {
      await app.close();
    }
  });
});
