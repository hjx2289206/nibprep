import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { expect, it } from 'vitest';
import { DEFAULT_USER_ID, listSchemaTables, createTestDb } from '../server/db/database.js';
import { importManifestIntoDb } from '../server/scripts/import-manifest.js';
import { prepareCet4202512Set1 } from '../server/scripts/prepare-cet4-2025-12-1.js';
import { registerAuth } from '../server/auth/index.js';
import { registerMobileReview } from '../server/services/mobileReview.js';
import type {
  MistakeCheckResult,
  MobileTrack,
  ReviewItem,
  ReviewWord,
  TodaySummary,
} from '../shared/mobileReview.js';

const paperId = 'CET4-2025-12-1';
const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_TIME = '2026-12-15T00:00:00.000Z';

interface Setup {
  db: DbClient;
  app: FastifyInstance;
}

async function setup(): Promise<Setup> {
  const db = await createTestDb();
  const manifest = fs.readFileSync(
    path.resolve(process.cwd(), 'data/manifest/InkPrep-2025-transcription-manifest.json'),
    'utf8',
  );
  await importManifestIntoDb(db, manifest);
  await prepareCet4202512Set1(db);
  const app = Fastify({ logger: false });
  registerAuth(app, db, { NODE_ENV: 'test' });
  registerMobileReview(app, db);
  await app.ready();
  return { db, app };
}

async function insertVocab(
  db: DbClient,
  params: {
    vocabId: string;
    lemma: string;
    meaning: string;
    contexts: Array<{
      contextId: string;
      sentence: string;
      paperId: string;
      itemId: string;
      createdAt: string;
      audioTimeMs?: number | null;
    }>;
  },
) {
  await db.execute(`INSERT INTO vocab_entries
      (vocab_id, user_id, lemma, sense_key, phonetic, pos, meaning_zh, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, '/test/', 'n.', $5, 'active', $6, $7)`, [params.vocabId, DEFAULT_USER_ID, params.lemma, `${params.lemma}.test.1`, params.meaning, params.contexts[0]?.createdAt ?? FIXED_TIME, params.contexts[0]?.createdAt ?? FIXED_TIME]);
  for (const ctx of params.contexts) {
    await db.execute(`INSERT INTO vocab_contexts
        (context_id, vocab_id, surface_form, sentence, paper_id, item_id, audio_time_ms, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [ctx.contextId, params.vocabId, params.lemma, ctx.sentence, ctx.paperId, ctx.itemId, ctx.audioTimeMs ?? null, ctx.createdAt]);
  }
}

async function insertAttempt(
  db: DbClient,
  attemptId: string,
  mode: 'practice' | 'exam',
  status: 'in_progress' | 'submitted' | 'aborted',
  startedAtMs = Date.now(),
) {
  const paperRow = await db.queryOne<{ current_paper_version: string }>(
    `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
    [paperId],
  );
  const paperVersion = paperRow?.current_paper_version ?? `${paperId}@test`;
  await db.execute(`INSERT INTO attempts
      (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
     VALUES ($1, $2, $3, $4, 'CET4', $5, $6, $7, $8)`, [attemptId, DEFAULT_USER_ID, paperId, paperVersion, mode, status, startedAtMs, new Date(startedAtMs).toISOString()]);
}

async function insertState(
  db: DbClient,
  attemptId: string,
  itemId: string,
  fields: {
    isCorrect?: number | null;
    confidence?: string | null;
    draftAnswer?: string | null;
    checkedAt?: string | null;
    updatedAt?: string;
  },
) {
  await db.execute(`INSERT INTO attempt_item_states
      (attempt_id, item_id, draft_answer, confidence, checked_at, is_correct, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`, [attemptId, itemId, fields.draftAnswer ?? null, fields.confidence ?? null, fields.checkedAt ?? null, fields.isCorrect ?? null, fields.updatedAt ?? FIXED_TIME]);
}

async function scalarCount(db: DbClient, sql: string, ...params: Array<string | number>): Promise<number> {
  const row = await db.queryOne(sql, params) as { c: number };
  return row.c;
}

async function insertSegmentAttempt(
  db: DbClient,
  attemptId: string,
  segmentId: string,
  positionMs: number,
  updatedAt: string,
) {
  await db.execute(`INSERT INTO segment_attempts
      (segment_attempt_id, attempt_id, segment_id, play_position_ms, play_round, subtitles_enabled,
       seen_cue_ids_json, snippet_replays_json, updated_at)
     VALUES ($1, $2, $3, $4, 1, 0, '[]', '[]', $5)`, [`segatt-${attemptId}-${segmentId}`, attemptId, segmentId, positionMs, updatedAt]);
}

it('lists only formal words with listening audio windows and lazily creates SRS state on first rating', async () => {
  const { db, app } = await setup();
  try {
    const formalSentence =
      'A terrified cat has survived a five-mile round trip under the engine cover of a car on a school run.';
    await insertVocab(db, {
      vocabId: 'voc-formal-1',
      lemma: 'terrified',
      meaning: '恐惧的',
      contexts: [
        {
          contextId: 'ctx-formal-reading',
          sentence: 'The timing of behaviors can influence your health.',
          paperId,
          itemId: `${paperId}-46`,
          createdAt: '2026-12-15T00:00:00.000Z',
        },
        {
          contextId: 'ctx-formal-listening',
          sentence: formalSentence,
          paperId,
          itemId: `${paperId}-01`,
          createdAt: '2026-12-15T01:00:00.000Z',
          audioTimeMs: 43000,
        },
      ],
    });
    await insertVocab(db, {
      vocabId: 'voc-fixture-only',
      lemma: 'demo',
      meaning: '示例',
      contexts: [
        {
          contextId: 'ctx-fixture-only',
          sentence: 'Demo fixture sentence.',
          paperId: 'FIXTURE-CET4-READING-DEMO',
          itemId: 'FIXTURE-CET4-READING-DEMO-Q1',
          createdAt: FIXED_TIME,
        },
      ],
    });
    await insertVocab(db, {
      vocabId: 'voc-legacy-mixed',
      lemma: 'mixed',
      meaning: '混合',
      contexts: [
        {
          contextId: 'ctx-mixed-demo',
          sentence: 'Legacy fixture sentence.',
          paperId: 'FIXTURE-LISTENING-MEETING',
          itemId: 'FIXTURE-LISTENING-MEETING-Q1',
          createdAt: FIXED_TIME,
        },
        {
          contextId: 'ctx-mixed-formal',
          sentence: 'People tend to want as many choices as possible.',
          paperId,
          itemId: `${paperId}-26`,
          createdAt: '2026-12-15T02:00:00.000Z',
        },
      ],
    });

    expect(await scalarCount(db, 'SELECT COUNT(*) AS c FROM vocab_review_states')).toBe(0);
    const wordsRes = await app.inject({ url: '/api/mobile/words' });
    expect(wordsRes.statusCode).toBe(200);
    const words = wordsRes.json<{ words: ReviewWord[] }>().words;
    expect(words.map((w) => w.vocabId).sort()).toEqual(['voc-formal-1', 'voc-legacy-mixed']);
    for (const word of words) {
      expect(word.stage).toBe(0);
      expect(word.lapseCount).toBe(0);
      expect(word.dueAtMs).toBe(0);
      expect(word.sources?.every((s) => !s.paperId.startsWith('FIXTURE-'))).toBe(true);
    }
    const terrified = words.find((w) => w.vocabId === 'voc-formal-1')!;
    expect(terrified.word).toBe('terrified');
    expect(terrified.meaning).toBe('恐惧的');
    expect(terrified.sentence).toBe(formalSentence);
    expect(terrified.audio).not.toBeNull();
    expect(terrified.audio!.url).toMatch(new RegExp(`^/api/official/audio/${paperId}\\?v=[a-f0-9]+$`));
    const cue = await db.queryOne(`SELECT start_ms, end_ms FROM listening_cues
         WHERE segment_id = $1 AND text = $2 LIMIT 1`, [`${paperId}-SEG-N1`, formalSentence]) as { start_ms: number; end_ms: number };
    expect(terrified.audio!.startMs).toBe(Number(cue.start_ms));
    expect(terrified.audio!.endMs).toBe(Number(cue.end_ms));
    expect(await scalarCount(db, 'SELECT COUNT(*) AS c FROM vocab_review_states')).toBe(0);

    const todayBefore = (await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>();
    expect(todayBefore.dueCount).toBe(2);
    expect(todayBefore.mistakeCount).toBe(0);
    expect(todayBefore.resume).toBeNull();
    expect(await scalarCount(db, 'SELECT COUNT(*) AS c FROM vocab_review_states')).toBe(0);

    const rate = (rating: 'again' | 'hard' | 'known', actionId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/mobile/words/voc-formal-1/rate',
        payload: { rating, actionId },
      });

    const beforeKnown = Date.now();
    const first = await rate('known', 'rate-action-1');
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<{ stage: number; dueAtMs: number; lapseCount: number }>();
    expect(firstBody.stage).toBe(1);
    expect(firstBody.lapseCount).toBe(0);
    expect(firstBody.dueAtMs).toBeGreaterThanOrEqual(beforeKnown + DAY_MS - 1000);
    expect(firstBody.dueAtMs).toBeLessThanOrEqual(Date.now() + DAY_MS + 1000);
    expect(await listSchemaTables(db)).toContain('vocab_review_states');
    const stateAfterFirst = await db.queryOne(`SELECT stage, review_count FROM vocab_review_states WHERE vocab_id = $1`, ['voc-formal-1']) as { stage: number; review_count: number };
    expect(stateAfterFirst).toEqual({ stage: 1, review_count: 1 });
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().dueCount).toBe(1);

    const duplicate = await rate('again', 'rate-action-1');
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toEqual(firstBody);
    const stateAfterDuplicate = await db.queryOne(`SELECT stage, review_count FROM vocab_review_states WHERE vocab_id = $1`, ['voc-formal-1']) as { stage: number; review_count: number };
    expect(stateAfterDuplicate).toEqual(stateAfterFirst);

    const second = (await rate('known', 'rate-action-2')).json<{
      stage: number;
      dueAtMs: number;
      lapseCount: number;
    }>();
    expect(second.stage).toBe(2);
    expect(second.dueAtMs).toBeGreaterThanOrEqual(Date.now() + 3 * DAY_MS - 2000);

    const hard = (await rate('hard', 'rate-action-3')).json<{
      stage: number;
      dueAtMs: number;
      lapseCount: number;
    }>();
    expect(hard.stage).toBeGreaterThanOrEqual(1);
    expect(hard.stage).toBeLessThanOrEqual(2);
    expect(hard.dueAtMs).toBeGreaterThanOrEqual(Date.now() + 12 * 3600_000 - 2000);
    expect(hard.dueAtMs).toBeLessThanOrEqual(Date.now() + DAY_MS + 2000);

    for (const actionId of ['rate-action-4', 'rate-action-5', 'rate-action-6', 'rate-action-7']) {
      const res = await rate('known', actionId);
      expect(res.statusCode).toBe(200);
    }
    const masteredRow = await db.queryOne(`SELECT status FROM vocab_entries WHERE vocab_id = 'voc-formal-1'`) as { status: string };
    expect(masteredRow.status).toBe('mastered');

    const again = (await rate('again', 'rate-action-8')).json<{
      stage: number;
      dueAtMs: number;
      lapseCount: number;
    }>();
    expect(again.stage).toBe(1);
    expect(again.lapseCount).toBe(1);
    expect(again.dueAtMs).toBeGreaterThanOrEqual(Date.now() + 10 * 60_000 - 2000);
    expect(again.dueAtMs).toBeLessThanOrEqual(Date.now() + 10 * 60_000 + 2000);
    const reactivated = await db.queryOne(`SELECT status FROM vocab_entries WHERE vocab_id = 'voc-formal-1'`) as { status: string };
    expect(reactivated.status).toBe('active');

    // Unified scheduler puts `again` into 10-minute cross-session review (in-session re-queue handles immediate drill).
    const todayAfter = (await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>();
    expect(todayAfter.dueCount).toBe(1);
  } finally {
    await app.close();
    await db.close();
  }
});

it('aggregates formal wrong/unsure mistakes without leaking answers and isolates mastery + flags', async () => {
  const { db, app } = await setup();
  try {
    await insertAttempt(db, 'att-practice', 'practice', 'in_progress');
    await insertState(db, 'att-practice', `${paperId}-46`, {
      isCorrect: 0,
      confidence: 'unsure',
      checkedAt: FIXED_TIME,
      updatedAt: FIXED_TIME,
    });
    await insertState(db, 'att-practice', `${paperId}-26`, {
      isCorrect: 1,
      confidence: 'unsure',
      checkedAt: FIXED_TIME,
      updatedAt: '2026-12-15T00:00:01.000Z',
    });
    await insertState(db, 'att-practice', `${paperId}-01`, {
      isCorrect: 0,
      confidence: 'sure',
      checkedAt: FIXED_TIME,
      updatedAt: '2026-12-15T00:00:02.000Z',
    });
    await insertState(db, 'att-practice', `${paperId}-47`, {
      draftAnswer: 'B',
      updatedAt: '2026-12-15T00:00:03.000Z',
    });

    const res = await app.inject({ url: '/api/mobile/mistakes' });
    expect(res.statusCode).toBe(200);
    const items = res.json<{ items: ReviewItem[] }>().items;
    expect(items.map((i) => i.itemId).sort()).toEqual([
      `${paperId}-01`,
      `${paperId}-26`,
      `${paperId}-46`,
    ]);
    for (const item of items) {
      expect(item.mastered).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(item, 'correctAnswer')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(item, 'explanation')).toBe(false);
      for (const opt of item.options) {
        expect(Object.keys(opt).sort()).toEqual(['key', 'text']);
      }
      expect(JSON.stringify(item)).not.toContain('answerKey');
      expect(JSON.stringify(item)).not.toContain('analysisZh');
      expect(JSON.stringify(item)).not.toContain('reviewedExplanationZh');
    }
    const reading = items.find((i) => i.itemId === `${paperId}-46`)!;
    expect(reading.type).toBe('cet_reading');
    expect(reading.printedNo).toBe(46);
    expect(reading.unsure).toBe(true);
    expect(reading.wrongCount).toBe(1);
    expect(reading.stem).toContain('timing of our behaviors');
    expect(reading.options).toHaveLength(4);
    expect(reading.context).toContain('All living organisms');
    const wordBank = items.find((i) => i.itemId === `${paperId}-26`)!;
    expect(wordBank.type).toBe('word_bank');
    expect(wordBank.options).toContainEqual({ key: 'C', text: 'chance' });
    expect(wordBank.context).toContain('___26___');
    const listening = items.find((i) => i.itemId === `${paperId}-01`)!;
    expect(listening.type).toBe('listen_news');
    expect(listening.stem).toContain('black cat');
    expect(listening.context).toContain('black cat was found');
    expect(listening.unsure).toBe(false);

    const today = (await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>();
    expect(today.mistakeCount).toBe(3);

    const beforeStates = JSON.stringify(
      await db.query(`SELECT * FROM attempt_item_states ORDER BY attempt_id, item_id`),
    );
    const beforeLearning = await scalarCount(db, `SELECT COUNT(*) AS c FROM learning_events`);

    const check = (itemId: string, answer: string) =>
      app.inject({
        method: 'POST',
        url: `/api/mobile/mistakes/${encodeURIComponent(itemId)}/check`,
        payload: { answer },
      });
    const readingCorrect = await check(`${paperId}-46`, 'a');
    expect(readingCorrect.statusCode).toBe(200);
    expect(readingCorrect.json<MistakeCheckResult>()).toMatchObject({
      correctAnswer: 'A',
      isCorrect: true,
    });
    expect(readingCorrect.json<MistakeCheckResult>().explanation.length).toBeGreaterThan(0);
    const readingWrong = await check(`${paperId}-46`, 'B');
    expect(readingWrong.json<MistakeCheckResult>().isCorrect).toBe(false);
    const wbCorrect = await check(`${paperId}-26`, 'chance');
    expect(wbCorrect.json<MistakeCheckResult>()).toMatchObject({
      correctAnswer: 'C',
      isCorrect: true,
    });
    expect(wbCorrect.json<MistakeCheckResult>().explanation).toContain('chance');
    expect((await check(`${paperId}-47`, 'A')).statusCode).toBe(404);
    expect((await check('NOT-A-MISTAKE', 'A')).statusCode).toBe(404);
    expect(JSON.stringify(await db.query(`SELECT * FROM attempt_item_states ORDER BY attempt_id, item_id`))).toBe(
      beforeStates,
    );
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM learning_events`)).toBe(beforeLearning);

    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM skill_snapshots`)).toBe(0);
    const mastered = await app.inject({
      method: 'POST',
      url: `/api/mobile/mistakes/${paperId}-46/master`,
      payload: { mastered: true },
    });
    expect(mastered.statusCode).toBe(200);
    expect(mastered.json()).toEqual({ ok: true, mastered: true });
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM learning_events`)).toBe(beforeLearning + 1);
    const masteryRow = await db.queryOne(`SELECT event_type, source_kind, skill_id, payload_json FROM learning_events
         ORDER BY created_at DESC,event_id DESC LIMIT 1`) as {
      event_type: string;
      source_kind: string;
      skill_id: string;
      payload_json: string;
    };
    expect(masteryRow.event_type).toBe('mobile_mistake_mastery');
    expect(masteryRow.source_kind).toBe('user_self_report');
    expect(masteryRow.skill_id).toBe('mobile.mistake_mastery');
    const masteryPayload = JSON.parse(masteryRow.payload_json) as Record<string, unknown>;
    expect(masteryPayload.itemId).toBe(`${paperId}-46`);
    expect(masteryPayload.mastered).toBe(true);
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM skill_snapshots`)).toBe(0);
    expect(JSON.stringify(await db.query(`SELECT * FROM attempt_item_states ORDER BY attempt_id, item_id`))).toBe(
      beforeStates,
    );
    const afterMaster = (await app.inject({ url: '/api/mobile/mistakes' })).json<{
      items: ReviewItem[];
    }>().items;
    expect(afterMaster.find((i) => i.itemId === `${paperId}-46`)!.mastered).toBe(true);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(2);

    await insertAttempt(db, 'att-practice-2', 'practice', 'in_progress');
    await insertState(db, 'att-practice-2', `${paperId}-46`, {
      isCorrect: 0,
      confidence: null,
      checkedAt: '2026-12-15T00:05:00.000Z',
      updatedAt: '2026-12-15T00:05:00.000Z',
    });
    const reentered = (await app.inject({ url: '/api/mobile/mistakes' })).json<{
      items: ReviewItem[];
    }>().items.find((i) => i.itemId === `${paperId}-46`)!;
    expect(reentered.mastered).toBe(false);
    expect(reentered.wrongCount).toBe(2);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(3);

    const remaster = await app.inject({
      method: 'POST',
      url: `/api/mobile/mistakes/${paperId}-46/master`,
      payload: { mastered: true },
    });
    expect(remaster.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(2);
    const unmaster = await app.inject({
      method: 'POST',
      url: `/api/mobile/mistakes/${paperId}-46/master`,
      payload: { mastered: false },
    });
    expect(unmaster.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(3);
    const afterUnmaster = (await app.inject({ url: '/api/mobile/mistakes' })).json<{
      items: ReviewItem[];
    }>().items.find((i) => i.itemId === `${paperId}-46`)!;
    expect(afterUnmaster.mastered).toBe(false);
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM skill_snapshots`)).toBe(0);

    const unsureList = await app.inject({ url: '/api/attempts/att-practice/unsure' });
    expect(unsureList.statusCode).toBe(200);
    expect(unsureList.json<{ items: Array<{ itemId: string; unsure: boolean }> }>().items).toContainEqual({
      itemId: `${paperId}-46`,
      unsure: true,
    });
    const flag = await app.inject({
      method: 'POST',
      url: `/api/attempts/att-practice/questions/${paperId}-47/unsure`,
      payload: { unsure: true },
    });
    expect(flag.statusCode).toBe(200);
    expect(flag.json()).toEqual({ itemId: `${paperId}-47`, unsure: true });
    const flaggedItems = (await app.inject({ url: '/api/mobile/mistakes' })).json<{
      items: ReviewItem[];
    }>().items;
    expect(flaggedItems.find((i) => i.itemId === `${paperId}-47`)?.unsure).toBe(true);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(4);
    const draftRow = await db.queryOne(`SELECT draft_answer, checked_at, is_correct FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, ['att-practice', `${paperId}-47`]) as {
      draft_answer: string | null;
      checked_at: string | null;
      is_correct: number | null;
    };
    expect(draftRow).toEqual({ draft_answer: 'B', checked_at: null, is_correct: null });
    const unflag = await app.inject({
      method: 'POST',
      url: `/api/attempts/att-practice/questions/${paperId}-47/unsure`,
      payload: { unsure: false },
    });
    expect(unflag.json()).toEqual({ itemId: `${paperId}-47`, unsure: false });
    expect(
      (await app.inject({ url: '/api/mobile/mistakes' })).json<{ items: ReviewItem[] }>().items.some(
        (i) => i.itemId === `${paperId}-47`,
      ),
    ).toBe(false);

    await insertAttempt(db, 'att-exam', 'exam', 'in_progress');
    expect((await app.inject({ url: '/api/mobile/mistakes' })).json<{ items: ReviewItem[] }>().items).toEqual([]);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(0);
    const examFlag = await app.inject({
      method: 'POST',
      url: `/api/attempts/att-exam/questions/${paperId}-46/unsure`,
      payload: { unsure: true },
    });
    expect(examFlag.statusCode).toBe(403);
    expect(examFlag.json().error).toBe('EXAM_MODE_FORBIDDEN');
    expect((await app.inject({ url: '/api/mobile/tracks' })).json<{ tracks: MobileTrack[] }>().tracks).toEqual([]);
    await db.execute(`UPDATE attempts SET status = 'submitted' WHERE attempt_id = 'att-exam'`);
    expect((await app.inject({ url: '/api/mobile/mistakes' })).json<{ items: ReviewItem[] }>().items).toHaveLength(3);
  } finally {
    await app.close();
    await db.close();
  }
});

it('extracts wrong items from submitted formal exam snapshots but hides in-progress exams', async () => {
  const { db, app } = await setup();
  try {
    const getAnswerKey = async (itemId: string) => {
      const row = await db.queryOne(`SELECT payload_json FROM items WHERE item_id = $1`, [itemId]) as
        | { payload_json: string }
        | undefined;
      if (!row) return '';
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      return String(payload.answerKey ?? payload.key ?? '');
    };
    const correct48 = await getAnswerKey(`${paperId}-48`);
    const correct47 = await getAnswerKey(`${paperId}-47`);
    const wrong48 = correct48 === 'A' ? 'B' : 'A';
    const wrong47 = correct47 === 'A' ? 'B' : 'A';
    const submittedAt = '2026-12-15T06:00:00.000Z';

    await insertAttempt(db, 'att-exam-done', 'exam', 'submitted', Date.parse(submittedAt));
    await db.execute(`UPDATE attempts SET frozen_snapshot_json = $1, submitted_at = $2 WHERE attempt_id = $3`, [JSON.stringify({
        submittedAt,
        review: [{ no: 48, correct: correct48, chosen: wrong48 }],
        answers: [{ itemId: `${paperId}-48`, answer: wrong48, text: null }],
      }), submittedAt, 'att-exam-done']);
    await insertAttempt(db, 'att-exam-done-2', 'exam', 'submitted', Date.parse(submittedAt));
    await db.execute(`UPDATE attempts SET frozen_snapshot_json = $1, submitted_at = $2 WHERE attempt_id = $3`, [JSON.stringify({
        submittedAt,
        answers: [{ itemId: `${paperId}-47`, answer: wrong47, text: null }],
      }), submittedAt, 'att-exam-done-2']);

    const listed = await app.inject({ url: '/api/mobile/mistakes' });
    expect(listed.statusCode).toBe(200);
    const items = listed.json<{ items: ReviewItem[] }>().items;
    expect(items.map((i) => i.itemId).sort()).toEqual(
      [`${paperId}-47`, `${paperId}-48`].sort(),
    );
    for (const item of items) {
      expect(item.mastered).toBe(false);
      expect(item.unsure).toBe(false);
      expect(JSON.stringify(item)).not.toContain('answerKey');
      expect(JSON.stringify(item)).not.toContain('correctAnswer');
    }
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(2);

    const check = (itemId: string, answer: string) =>
      app.inject({
        method: 'POST',
        url: `/api/mobile/mistakes/${encodeURIComponent(itemId)}/check`,
        payload: { answer },
      });
    expect((await check(`${paperId}-48`, correct48)).json<MistakeCheckResult>().isCorrect).toBe(true);
    expect((await check(`${paperId}-48`, wrong48)).json<MistakeCheckResult>().isCorrect).toBe(false);
    expect((await check(`${paperId}-47`, correct47)).json<MistakeCheckResult>().isCorrect).toBe(true);

    const master = await app.inject({
      method: 'POST',
      url: `/api/mobile/mistakes/${paperId}-48/master`,
      payload: { mastered: true },
    });
    expect(master.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(1);

    await insertAttempt(db, 'att-exam-live', 'exam', 'in_progress');
    expect((await app.inject({ url: '/api/mobile/mistakes' })).json<{ items: ReviewItem[] }>().items).toEqual([]);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().mistakeCount).toBe(0);
    await db.execute(`UPDATE attempts SET status = 'submitted' WHERE attempt_id = 'att-exam-live'`);
    expect((await app.inject({ url: '/api/mobile/mistakes' })).json<{ items: ReviewItem[] }>().items).toHaveLength(2);
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM skill_snapshots`)).toBe(0);
  } finally {
    await app.close();
    await db.close();
  }
});

it('serves formal audio tracks with absolute cues and syncs progress without overwriting answer records', async () => {
  const { db, app } = await setup();
  try {
    const tracksRes = await app.inject({ url: '/api/mobile/tracks' });
    expect(tracksRes.statusCode).toBe(200);
    const tracks = tracksRes.json<{ tracks: MobileTrack[] }>().tracks;
    expect(tracks).toHaveLength(8);
    const n1 = tracks.find((t) => t.segmentId === `${paperId}-SEG-N1`)!;
    expect(n1.url).toMatch(new RegExp(`^/api/official/audio/${paperId}\\?v=[a-f0-9]+$`));
    expect(n1.paperId).toBe(paperId);
    expect(n1.title).toContain('2025-12 第1套');
    expect(n1.title).toContain('新闻 1');
    expect(n1.itemId).toBe(`${paperId}-01`);
    expect(n1.startMs).toBe(0);
    expect(n1.endMs).toBeGreaterThan(0);
    expect(n1.positionMs).toBe(0);
    expect(n1.cues.length).toBeGreaterThan(0);
    for (const cue of n1.cues) {
      expect(Number.isInteger(cue.startMs)).toBe(true);
      expect(Number.isInteger(cue.endMs)).toBe(true);
      expect(cue.startMs).toBeGreaterThanOrEqual(n1.startMs);
      expect(cue.endMs).toBeLessThanOrEqual(n1.endMs);
      expect(cue.endMs).toBeGreaterThan(cue.startMs);
    }
    expect(n1.cues.some((c) => c.kind === 'utterance' && c.text.includes('terrified cat'))).toBe(true);
    const detail = await app.inject({
      url: `/api/mobile/tracks/${encodeURIComponent(n1.segmentId)}`,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json<{ track: MobileTrack }>().track.segmentId).toBe(n1.segmentId);

    await insertAttempt(db, 'att-tablet', 'practice', 'in_progress');
    await insertSegmentAttempt(db, 'att-tablet', n1.segmentId, 50000, '2026-12-15T03:00:00.000Z');
    const withProgress = (await app.inject({ url: '/api/mobile/tracks' })).json<{
      tracks: MobileTrack[];
    }>().tracks.find((t) => t.segmentId === n1.segmentId)!;
    expect(withProgress.positionMs).toBe(50000);
    const resume = (await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().resume!;
    expect(resume.segmentId).toBe(n1.segmentId);
    expect(resume.positionMs).toBe(50000);

    const saveProgress = await app.inject({
      method: 'POST',
      url: `/api/mobile/tracks/${encodeURIComponent(n1.segmentId)}/progress`,
      payload: { positionMs: 51234 },
    });
    expect(saveProgress.statusCode).toBe(200);
    expect(saveProgress.json()).toEqual({ ok: true });
    const syncedRow = await db.queryOne(`SELECT play_position_ms FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`, ['att-tablet', n1.segmentId]) as { play_position_ms: number };
    expect(syncedRow.play_position_ms).toBe(51234);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().resume!.positionMs).toBe(51234);

    const n2 = tracks.find((t) => t.segmentId === `${paperId}-SEG-N2`)!;
    const saveN2 = await app.inject({
      method: 'POST',
      url: `/api/mobile/tracks/${encodeURIComponent(n2.segmentId)}/progress`,
      payload: { positionMs: 70000 },
    });
    expect(saveN2.statusCode).toBe(200);
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM attempts WHERE paper_id = $1`, paperId)).toBe(1);
    const n2Row = await db.queryOne(`SELECT play_position_ms FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`, ['att-tablet', n2.segmentId]) as { play_position_ms: number } | undefined;
    expect(n2Row?.play_position_ms).toBe(70000);
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM attempt_item_states`)).toBe(0);
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM learning_events`)).toBe(0);

    const clamped = await app.inject({
      method: 'POST',
      url: `/api/mobile/tracks/${encodeURIComponent(n1.segmentId)}/progress`,
      payload: { positionMs: 999999999 },
    });
    expect(clamped.statusCode).toBe(200);
    const afterClamp = (await app.inject({ url: '/api/mobile/tracks' })).json<{
      tracks: MobileTrack[];
    }>().tracks.find((t) => t.segmentId === n1.segmentId)!;
    expect(afterClamp.positionMs).toBe(n1.endMs);

    await insertAttempt(db, 'att-exam-audio', 'exam', 'in_progress');
    expect((await app.inject({ url: '/api/mobile/tracks' })).json<{ tracks: MobileTrack[] }>().tracks).toEqual([]);
    expect((await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().resume).toBeNull();
    const hiddenDetail = await app.inject({
      url: `/api/mobile/tracks/${encodeURIComponent(n1.segmentId)}`,
    });
    expect(hiddenDetail.statusCode).toBe(403);
    const hiddenProgress = await app.inject({
      method: 'POST',
      url: `/api/mobile/tracks/${encodeURIComponent(n1.segmentId)}/progress`,
      payload: { positionMs: 1000 },
    });
    expect(hiddenProgress.statusCode).toBe(403);
    await db.execute(`UPDATE attempts SET status = 'submitted' WHERE attempt_id = 'att-exam-audio'`);
    expect((await app.inject({ url: '/api/mobile/tracks' })).json<{ tracks: MobileTrack[] }>().tracks).toHaveLength(8);
  } finally {
    await app.close();
    await db.close();
  }
});

it('keeps fresh databases isolated while lazily persisting mobile-first progress and rejects invalid requests', async () => {
  const { db, app } = await setup();
  try {
    expect(await scalarCount(db, 'SELECT COUNT(*) AS c FROM vocab_review_states')).toBe(0);
    const emptyToday = await app.inject({ url: '/api/mobile/today' });
    expect(emptyToday.statusCode).toBe(200);
    expect(emptyToday.json<TodaySummary>()).toEqual({
      dueCount: 0,
      mistakeCount: 0,
      resume: null,
      vocabPlan: expect.objectContaining({
        newDone: 0,
        reviewDone: 0,
        reviewTarget: 0,
      }),
    });

    const progress = await app.inject({
      method: 'POST',
      url: `/api/mobile/tracks/${paperId}-SEG-N1/progress`,
      payload: { positionMs: 12345 },
    });
    expect(progress.statusCode).toBe(200);
    const attempts = await db.query(`SELECT attempt_id, user_id, mode, status FROM attempts`) as Array<{ attempt_id: string; user_id: string; mode: string; status: string }>;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      user_id: DEFAULT_USER_ID,
      mode: 'practice',
      status: 'in_progress',
    });
    const resume = (await app.inject({ url: '/api/mobile/today' })).json<TodaySummary>().resume!;
    expect(resume.segmentId).toBe(`${paperId}-SEG-N1`);
    expect(resume.positionMs).toBe(12345);

    await insertVocab(db, {
      vocabId: 'voc-fixture-rate',
      lemma: 'fixtureword',
      meaning: '示例',
      contexts: [
        {
          contextId: 'ctx-fixture-rate',
          sentence: 'Fixture only.',
          paperId: 'FIXTURE-CET4-READING-DEMO',
          itemId: 'FIXTURE-CET4-READING-DEMO-Q1',
          createdAt: FIXED_TIME,
        },
      ],
    });
    expect((await app.inject({ url: '/api/mobile/words' })).json<{ words: ReviewWord[] }>().words).toEqual([]);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mobile/words/voc-fixture-rate/rate',
          payload: { rating: 'known', actionId: 'fixture-rate-1' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mobile/words/UNKNOWN/rate',
          payload: { rating: 'known', actionId: 'unknown-rate-1' },
        })
      ).statusCode,
    ).toBe(404);

    const badRequests: Array<{
      method: 'GET' | 'POST';
      url: string;
      payload?: Record<string, unknown>;
      status: number;
    }> = [
      {
        method: 'POST',
        url: `/api/mobile/tracks/${paperId}-SEG-N1/progress`,
        payload: { positionMs: -1 },
        status: 400,
      },
      {
        method: 'POST',
        url: `/api/mobile/tracks/${paperId}-SEG-N1/progress`,
        payload: {},
        status: 400,
      },
      { method: 'GET', url: '/api/mobile/tracks/UNKNOWN-SEGMENT', status: 404 },
      {
        method: 'POST',
        url: `/api/mobile/mistakes/UNKNOWN/check`,
        payload: { answer: 'A' },
        status: 404,
      },
      {
        method: 'POST',
        url: `/api/mobile/mistakes/UNKNOWN/master`,
        payload: { mastered: true },
        status: 404,
      },
      { method: 'GET', url: '/api/attempts/UNKNOWN/unsure', status: 404 },
      {
        method: 'POST',
        url: '/api/attempts/UNKNOWN/questions/X/unsure',
        payload: { unsure: true },
        status: 404,
      },
    ];
    for (const req of badRequests) {
      const res = await app.inject({
        method: req.method,
        url: req.url,
        ...(req.payload !== undefined ? { payload: req.payload } : {}),
      });
      expect(res.statusCode, `${req.method} ${req.url}`).toBe(req.status);
    }
    expect(await scalarCount(db, 'SELECT COUNT(*) AS c FROM vocab_review_states')).toBe(0);
    expect(await scalarCount(db, `SELECT COUNT(*) AS c FROM learning_events`)).toBe(0);
  } finally {
    await app.close();
    await db.close();
  }
});
