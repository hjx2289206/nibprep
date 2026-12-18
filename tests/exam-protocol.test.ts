import { describe, expect, it } from 'vitest';
import type { DbClient } from '../server/db/database.js';
import { buildApp } from '../server/app.js';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { validatePaperForPublish } from '../server/services/workbenchService.js';
import { IN_FLIGHT_DEADLINE_GRACE_MS } from '../server/services/examService.js';
import { listAllTools, resolveItemAccess } from '../server/services/tutor/tools.js';
import { importCorpusIntoDb } from '../server/scripts/corpus/import-corpus.js';
import type { PaperStroke } from '../shared/paperInk.js';
import { FIXTURE_EXAM_CET4_DEMO } from './fixtures/day3Fixtures.js';

const PAPER = 'CET4-2025-12-1';
const START = 1_700_000_000_000;
const MIN = 60_000;
const TEST_ENV = {
  ...process.env,
  LLM_API_KEY: '',
  ENABLE_TEST_CLOCK: 'true',
  NODE_ENV: 'test',
};

const stroke = (
  strokeId: string,
  pageNo: number,
  x = 100,
  y = 200,
): PaperStroke => ({
  strokeId,
  pageNo,
  tool: 'pen',
  color: '#1f2937',
  points: [
    [x, y, 0.5],
    [x + 4, y + 6, 0.7],
  ],
});

async function setupOfficialApp() {
  const db = await createTestDb();
  const app = await buildApp({ db, env: TEST_ENV });
  return { db, app };
}

async function verifyOfficialPaper(db: DbClient) {
  await db.execute(`UPDATE listening_segments SET timing_source='human_verified', review_state='reviewed' WHERE paper_id=$1`, [PAPER]);
  await db.execute(`UPDATE items SET audio_mapping='verified' WHERE paper_id=$1 AND type LIKE 'listen_%'`, [PAPER]);
  const row = await db.queryOne('SELECT full_audio_json FROM papers WHERE paper_id=$1', [PAPER]) as {
    full_audio_json: string;
  };
  const audio = JSON.parse(row.full_audio_json) as {
    durationMs: number;
    stopWritingAtMs: number | null;
    reviewState: string;
    stopWritingVerified: boolean;
  };
  audio.reviewState = 'reviewed';
  audio.stopWritingVerified = true;
  audio.stopWritingAtMs = 1370150;
  await db.execute('UPDATE papers SET full_audio_json=$1 WHERE paper_id=$2', [JSON.stringify(audio), PAPER]);
  const validation = await validatePaperForPublish(db, PAPER);
  expect(validation?.examPublishable).toBe(true);
  return audio;
}

async function sectionAnchor(db: DbClient, itemId: string) {
  const item = await db.queryOne('SELECT type, section_material_id FROM items WHERE item_id=$1', [itemId]) as { type: string; section_material_id: string | null } | undefined;
  expect(item).toBeDefined();
  if (item!.type === 'cet_essay' || item!.type === 'zh_en') return itemId;
  const first = await db.queryOne(`SELECT item_id FROM items
       WHERE paper_id=$1 AND section_material_id=$2
       ORDER BY paper_order ASC LIMIT 1`, [PAPER, item!.section_material_id]) as { item_id: string } | undefined;
  return String(first?.item_id ?? itemId);
}

describe('CET4 exam protocol', () => {
  it('serializes concurrent saves and submission; replay cannot overwrite newer text or ink', async () => {
    const db = await createTestDb();
    const app = await buildApp({db, env: TEST_ENV, autoImportManifest: false});
    try {
      const created = await app.inject({
        method:'POST', url:'/api/exam/attempts',
        payload:{ exam:'CET4', paperId:FIXTURE_EXAM_CET4_DEMO.paperId, nowMs:START },
      });
      expect(created.statusCode, created.body).toBe(201);
      const { attemptId,tabLeaseToken } = created.json();
      const root = `/api/exam/attempts/${attemptId}`;
      const nowMs = START + 15*MIN;
      const save = (clientActionId:string, textDraft:string, clientEditedAtMs=nowMs) => app.inject({
        method:'PATCH', url:`${root}/card`, payload:{
          clientActionId, clientEditedAtMs, nowMs, tabLeaseToken, itemId:'task-w1',
          textDraft, ink:[stroke(clientActionId,1)],
        },
      });
      const [one,two] = await Promise.all([save('edit-a','new'),save('edit-a','new')]);
      expect(one.statusCode, one.body).toBe(200);
      expect(two.json()).toEqual(one.json());
      expect((await save('edit-a','changed')).json().error).toBe('ACTION_CONFLICT');
      expect((await save('delayed','old',nowMs-1)).json().error).toBe('STALE_EDIT');
      const submit = () => app.inject({method:'POST',url:`${root}/submit`,payload:{tabLeaseToken,nowMs}});
      const [first,second] = await Promise.all([submit(),submit()]);
      expect(first.statusCode,first.body).toBe(200);
      expect(first.json().snapshotId).toBeTruthy();
      expect(second.json().snapshotId).toBe(first.json().snapshotId);
      expect(first.json().inkByItem['task-w1']).toEqual([expect.objectContaining({strokeId:'edit-a'})]);
      expect(await db.queryOne('SELECT draft_text FROM attempt_item_states WHERE attempt_id=$1', [attemptId])).toEqual({draft_text:'new'});
      expect((await save('edit-b','too late')).statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });
  it('separates real full-track duration from approved stop point and enforces phase write windows', async () => {
    const { db, app } = await setupOfficialApp();
    try {
      const audio = await verifyOfficialPaper(db);
      const durationMs = audio.durationMs;
      const stopMs = audio.stopWritingAtMs!;
      expect(stopMs).toBe(1370150);
      expect(durationMs).toBeGreaterThan(stopMs);

      const createdRes = await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: {
          exam: 'CET4',
          paperId: PAPER,
          nowMs: START,
          listeningDurationMs: 60_000,
          actualListeningStopMs: 60_000,
        },
      });
      expect(createdRes.statusCode).toBe(201);
      const created = createdRes.json();
      expect(created.listeningDurationMs).toBe(durationMs);
      expect(created.actualListeningStopMs).toBe(stopMs);
      expect(created.clock.phase).toBe('PRE_CHECK');

      const listeningEnd = 40 * MIN + durationMs;
      const bufferEnd = listeningEnd + 20_000;
      const collectEnd = bufferEnd < 70 * MIN ? 70 * MIN : bufferEnd + 5 * MIN;
      const examEnd = collectEnd + 70 * MIN;
      expect(collectEnd).toBe(70 * MIN);
      expect(examEnd).toBe(140 * MIN);
      expect(created.examEndRealMs).toBe(START + examEnd);

      const { attemptId, tabLeaseToken } = created as { attemptId: string; tabLeaseToken: string };
      const stateAt = (nowMs: number, knownPhase?: string) => {
        const q = new URLSearchParams({ nowMs: String(nowMs), tabLeaseToken });
        if (knownPhase) q.set('knownPhase', knownPhase);
        return app.inject({ url: `/api/exam/attempts/${attemptId}/state?${q}` });
      };
      const patchAt = (nowMs: number, payload: Record<string, unknown>) =>
        app.inject({
          method: 'PATCH',
          url: `/api/exam/attempts/${attemptId}/card`,
          payload: { ...payload, tabLeaseToken, nowMs },
        });

      // PRE_CHECK: writing visible read-only; writing/ink writes are stop-locked.
      let state = (await stateAt(START + 5 * MIN)).json();
      expect(state.clock).toMatchObject({
        phase: 'PRE_CHECK',
        canEditCard1: false,
        canEditCard2: false,
        canViewWriting: true,
        canAnnotate: false,
        shouldPlayFullTrack: false,
        isLocked: true,
      });
      expect(state.sections.map((s: { type: string }) => s.type)).toEqual(['cet_essay']);
      const preWriting = await patchAt(START + 5 * MIN, {
        card: 'card1',
        itemId: PAPER + '-0W',
        textDraft: 'early',
      });
      expect(preWriting.statusCode).toBe(403);
      expect(preWriting.json().error).toBe('STOP_WRITING_LOCKED');
      const preInk = await patchAt(START + 5 * MIN, {
        card: 'card1',
        itemId: PAPER + '-0W',
        ink: [stroke('pre-ink', 1)],
      });
      expect(preInk.statusCode).toBe(403);
      expect(preInk.json().error).toBe('STOP_WRITING_LOCKED');

      // WRITING: only essay writable; sections refresh when knownPhase changes.
      const writingTime = START + 15 * MIN;
      state = (await stateAt(writingTime, 'PRE_CHECK')).json();
      expect(state.clock).toMatchObject({
        phase: 'WRITING',
        canEditCard1: true,
        canEditCard2: false,
        canViewWriting: true,
        canAnnotate: true,
        shouldPlayFullTrack: false,
        isLocked: false,
      });
      expect(state.sections.map((s: { type: string }) => s.type)).toEqual(['cet_essay']);
      expect((await stateAt(writingTime, 'WRITING')).json().sections).toBeUndefined();
      expect(
        (
          await patchAt(writingTime, {
            card: 'card1',
            itemId: PAPER + '-0W',
            textDraft: 'Dear Student Union, I suggest an intercultural festival.',
          })
        ).statusCode,
      ).toBe(200);
      const writingListening = await patchAt(writingTime, {
        card: 'card1',
        itemId: PAPER + '-01',
        answerValue: 'A',
      });
      expect(writingListening.statusCode).toBe(403);
      expect(writingListening.json().error).toBe('LISTENING_NOT_OPEN');
      const writingReading = await patchAt(writingTime, {
        card: 'card2',
        itemId: PAPER + '-46',
        answerValue: 'A',
      });
      expect(writingReading.statusCode).toBe(403);
      expect(writingReading.json().error).toBe('CARD_2_NOT_OPEN');

      // LISTENING: 25 published listening questions, options only, no answer keys.
      const listeningTime = START + 45 * MIN;
      state = (await stateAt(listeningTime, 'WRITING')).json();
      expect(state.clock).toMatchObject({
        phase: 'LISTENING',
        canEditCard1: true,
        canEditCard2: false,
        canViewListening: true,
        canViewWriting: false,
        canAnnotate: true,
        shouldPlayFullTrack: true,
        isLocked: false,
      });
      expect(state.clock.expectedAudioOffsetMs).toBe(5 * MIN);
      const listeningTypes = state.sections.map((s: { type: string }) => s.type);
      expect(listeningTypes.length).toBeGreaterThan(0);
      expect(listeningTypes.every((t: string) => t.startsWith('listen_'))).toBe(true);
      const listeningQuestions = state.sections.flatMap(
        (s: { questions: Array<Record<string, unknown>> }) => s.questions,
      );
      expect(listeningQuestions).toHaveLength(25);
      for (const q of listeningQuestions) {
        const options = q.options as Array<{ key: string; text: string }>;
        expect(options.length).toBeGreaterThan(0);
        expect(options.every((o) => o.key.length > 0 && o.text.length > 0)).toBe(true);
        expect(q.choices).toEqual(options.map((o) => o.key));
        expect(q).not.toHaveProperty('answerKey');
        expect(q).not.toHaveProperty('correct');
        expect(q).not.toHaveProperty('answer');
      }
      expect(JSON.stringify(state.sections)).not.toContain('answerKey');
      expect(
        (
          await patchAt(listeningTime, {
            card: 'card1',
            itemId: PAPER + '-01',
            answerValue: 'A',
          })
        ).statusCode,
      ).toBe(200);
      const listeningEssayText = await patchAt(listeningTime, {
        card: 'card1',
        itemId: PAPER + '-0W',
        textDraft: 'late essay edit during listening',
      });
      expect(listeningEssayText.statusCode).toBe(403);
      expect(listeningEssayText.json().error).toBe('STOP_WRITING_LOCKED');
      const listeningEssay = await patchAt(listeningTime, {
        card: 'card1',
        itemId: PAPER + '-0W',
        ink: [stroke('late-essay-ink', 1)],
      });
      expect(listeningEssay.statusCode).toBe(403);
      expect(listeningEssay.json().error).toBe('STOP_WRITING_LOCKED');

      // Approved stop point is metadata only; listening continues until real duration ends.
      const atStop = (await stateAt(START + 40 * MIN + stopMs, 'LISTENING')).json();
      expect(atStop.clock.phase).toBe('LISTENING');
      expect(atStop.clock.shouldPlayFullTrack).toBe(true);
      expect(atStop.clock.expectedAudioOffsetMs).toBe(stopMs);
      expect((await stateAt(START + listeningEnd - 1)).json().clock.phase).toBe('LISTENING');

      // LISTENING_BUFFER: 20s read-only, no playback, all writes stop-locked.
      state = (await stateAt(START + listeningEnd, 'LISTENING')).json();
      expect(state.clock).toMatchObject({
        phase: 'LISTENING_BUFFER',
        canEditCard1: false,
        canEditCard2: false,
        canViewListening: true,
        canViewWriting: false,
        canAnnotate: false,
        shouldPlayFullTrack: false,
        isLocked: true,
      });
      expect(state.sections.map((s: { type: string }) => s.type)).toEqual(listeningTypes);
      const bufferPayloads: Array<Record<string, unknown>> = [
        { card: 'card1', itemId: PAPER + '-02', answerValue: 'B' },
        { card: 'card1', itemId: PAPER + '-0W', textDraft: 'buffer edit' },
        { card: 'card2', itemId: PAPER + '-46', answerValue: 'B' },
      ];
      for (const payload of bufferPayloads) {
        const res = await patchAt(START + listeningEnd, payload);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toBe('STOP_WRITING_LOCKED');
      }
      const bufferInk = await patchAt(START + listeningEnd, {
        card: 'card1',
        itemId: PAPER + '-02',
        ink: [stroke('buffer-ink', 1)],
      });
      expect(bufferInk.statusCode).toBe(403);
      expect(bufferInk.json().error).toBe('STOP_WRITING_LOCKED');

      // COLLECT_CARD_1: only second-half four types visible read-only until 10:10.
      state = (await stateAt(START + bufferEnd, 'LISTENING_BUFFER')).json();
      expect(state.clock).toMatchObject({
        phase: 'COLLECT_CARD_1',
        canEditCard1: false,
        canEditCard2: false,
        canViewListening: false,
        canViewWriting: false,
        canViewReadingTranslation: true,
        canAnnotate: false,
        isLocked: true,
      });
      const secondHalfTypes = state.sections.map((s: { type: string }) => s.type);
      expect(secondHalfTypes.slice().sort()).toEqual(
        ['cet_reading', 'cet_reading', 'paragraph_match', 'word_bank', 'zh_en'],
      );
      expect(secondHalfTypes).not.toContain('cet_essay');
      expect(secondHalfTypes.some((t: string) => t.startsWith('listen_'))).toBe(false);
      const secondHalfQuestions = state.sections.flatMap(
        (s: { questions: Array<Record<string, unknown>> }) => s.questions,
      );
      expect(secondHalfQuestions).toHaveLength(31);
      for (const section of state.sections as Array<{
        type: string;
        questions: Array<Record<string, unknown>>;
      }>) {
        for (const q of section.questions) {
          expect(Array.isArray(q.options)).toBe(true);
          expect(Array.isArray(q.choices)).toBe(true);
          if (section.type === 'zh_en') expect(q.choices).toEqual([]);
          else expect((q.choices as unknown[]).length).toBeGreaterThan(0);
          expect(q).not.toHaveProperty('answerKey');
          expect(q).not.toHaveProperty('correct');
          expect(q).not.toHaveProperty('answer');
        }
      }
      const readingSection = (state.sections as Array<{
        type: string;
        questions: Array<{ options: Array<{ key: string; text: string }>; choices: string[] }>;
      }>).find((s) => s.type === 'cet_reading')!;
      for (const q of readingSection.questions) {
        expect(q.options.map((o) => o.key)).toEqual(['A', 'B', 'C', 'D']);
        expect(q.options.every((o) => o.text.length > 0)).toBe(true);
        expect(q.choices).toEqual(q.options.map((o) => o.key));
      }
      const wordBankSection = (state.sections as Array<{
        type: string;
        questions: Array<{ choices: string[] }>;
      }>).find((s) => s.type === 'word_bank')!;
      expect(
        wordBankSection.questions.every(
          (q) => q.choices.length > 0 && q.choices.every((c) => typeof c === 'string' && c.length === 1),
        ),
      ).toBe(true);
      expect(JSON.stringify(state.sections)).not.toContain('answerKey');
      const collectRead = await patchAt(START + bufferEnd, {
        card: 'card2',
        itemId: PAPER + '-46',
        answerValue: 'A',
      });
      expect(collectRead.statusCode).toBe(403);
      expect(collectRead.json().error).toBe('STOP_WRITING_LOCKED');
      const collectInk = await patchAt(START + bufferEnd, {
        card: 'card2',
        itemId: PAPER + '-46',
        ink: [stroke('collect-ink', 1)],
      });
      expect(collectInk.statusCode).toBe(403);
      expect(collectInk.json().error).toBe('STOP_WRITING_LOCKED');
      expect((await stateAt(START + 70 * MIN - 1)).json().clock.phase).toBe('COLLECT_CARD_1');

      // READING_TRANSLATION: only second-half writable for 70 minutes.
      state = (await stateAt(START + 70 * MIN, 'COLLECT_CARD_1')).json();
      expect(state.clock).toMatchObject({
        phase: 'READING_TRANSLATION',
        canEditCard1: false,
        canEditCard2: true,
        canViewReadingTranslation: true,
        canViewListening: false,
        canViewWriting: false,
        canAnnotate: true,
        isLocked: false,
      });
      expect(
        (state.sections.map((s: { type: string }) => s.type) as string[]).slice().sort(),
      ).toEqual(['cet_reading', 'cet_reading', 'paragraph_match', 'word_bank', 'zh_en']);
      expect(
        (
          await patchAt(START + 75 * MIN, {
            card: 'card2',
            itemId: PAPER + '-46',
            answerValue: 'A',
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await patchAt(START + 75 * MIN, {
            card: 'card2',
            itemId: PAPER + '-0T',
            textDraft: 'Translation draft',
          })
        ).statusCode,
      ).toBe(200);
      const readingListening = await patchAt(START + 75 * MIN, {
        card: 'card1',
        itemId: PAPER + '-01',
        answerValue: 'B',
      });
      expect(readingListening.statusCode).toBe(403);
      expect(readingListening.json().error).toBe('CARD_1_LOCKED');
      const readingEssay = await patchAt(START + 75 * MIN, {
        card: 'card1',
        itemId: PAPER + '-0W',
        textDraft: 'late essay during reading',
      });
      expect(readingEssay.statusCode).toBe(403);
      expect(readingEssay.json().error).toBe('CARD_1_LOCKED');
      expect((await stateAt(START + examEnd - 1)).json().clock.phase).toBe('READING_TRANSLATION');

      // FINISHED before submit: no sections, answers, ink or answer keys leak.
      state = (await stateAt(START + examEnd, 'READING_TRANSLATION')).json();
      expect(state.status).toBe('in_progress');
      expect(state.clock).toMatchObject({
        phase: 'FINISHED',
        canEditCard1: false,
        canEditCard2: false,
        canAnnotate: false,
        shouldPlayFullTrack: false,
        isLocked: true,
      });
      expect(state.sections).toBeUndefined();
      expect(state.answers).toEqual([]);
      expect(state.inkByItem).toEqual({});
      expect(state.frozenSnapshot).toBeNull();
      expect(JSON.stringify(state)).not.toContain('answerKey');
      const finishedWrite = await patchAt(START + examEnd, {
        card: 'card2',
        itemId: PAPER + '-47',
        answerValue: 'C',
        clientEditedAtMs: START + examEnd,
      });
      expect(finishedWrite.statusCode).toBe(403);
      expect(finishedWrite.json().error).toBe('STOP_WRITING_LOCKED');

      // Pre-deadline in-flight request within 1800ms grace lands and is flagged.
      const inFlight = await patchAt(START + examEnd + 1000, {
        card: 'card2',
        itemId: PAPER + '-47',
        answerValue: 'C',
        clientEditedAtMs: START + examEnd - 100,
      });
      expect(inFlight.statusCode).toBe(200);
      expect(inFlight.json().acceptedViaDeadlineGrace).toBe(true);
      const pastGrace = await patchAt(START + examEnd + IN_FLIGHT_DEADLINE_GRACE_MS + 1, {
        card: 'card2',
        itemId: PAPER + '-47',
        answerValue: 'D',
        clientEditedAtMs: START + examEnd - 100,
      });
      expect(pastGrace.statusCode).toBe(403);
      expect(pastGrace.json().error).toBe('STOP_WRITING_LOCKED');

      // FINISHED non-empty pendingDrafts rejected.
      const latePending = await app.inject({
        method: 'POST',
        url: `/api/exam/attempts/${attemptId}/submit`,
        payload: {
          tabLeaseToken,
          nowMs: START + examEnd + 1100,
          pendingDrafts: [{ itemId: PAPER + '-0W', textDraft: 'post-deadline bypass' }],
        },
      });
      expect(latePending.statusCode).toBe(403);
      expect(latePending.json().error).toBe('POST_DEADLINE_DRAFT_REJECTED');

      const submitted = await app.inject({
        method: 'POST',
        url: `/api/exam/attempts/${attemptId}/submit`,
        payload: { tabLeaseToken, nowMs: START + examEnd + 1200 },
      });
      expect(submitted.statusCode).toBe(200);
      const snapshot = submitted.json();
      expect(snapshot.strictCompletionValid).toBe(false);
      expect(
        (snapshot.anomalies as Array<{ type: string }>).some((a) => a.type === 'SAVE_DELAYED_AT_DEADLINE'),
      ).toBe(true);
      expect(
        (snapshot.answers as Array<{ itemId: string; answer: string | null }>).find(
          (a) => a.itemId === PAPER + '-47',
        )?.answer,
      ).toBe('C');

      const submittedState = (await stateAt(START + examEnd + 1300, 'READING_TRANSLATION')).json();
      expect(submittedState.status).toBe('submitted');
      expect(submittedState.sections.flatMap((s: { questions: unknown[] }) => s.questions)).toHaveLength(57);
      expect(submittedState.frozenSnapshot.snapshotId).toBe(snapshot.snapshotId);
    } finally {
      await app.close();
    }
  });

  it('normalizes ink anchors, hides invisible phase ink, and freezes both objective and handwritten answers', async () => {
    const { db, app } = await setupOfficialApp();
    try {
      await verifyOfficialPaper(db);
      expect(await sectionAnchor(db, PAPER + '-02')).toBe(PAPER + '-01');
      expect(await sectionAnchor(db, PAPER + '-48')).toBe(PAPER + '-46');
      expect(await sectionAnchor(db, PAPER + '-36')).toBe(PAPER + '-36');
      expect(await sectionAnchor(db, PAPER + '-0W')).toBe(PAPER + '-0W');
      expect(await sectionAnchor(db, PAPER + '-0T')).toBe(PAPER + '-0T');

      const created = (
        await app.inject({
          method: 'POST',
          url: '/api/exam/attempts',
          payload: { exam: 'CET4', paperId: PAPER, nowMs: START },
        })
      ).json();
      const { attemptId, tabLeaseToken } = created as { attemptId: string; tabLeaseToken: string };
      const stateAt = (nowMs: number, knownPhase?: string) => {
        const q = new URLSearchParams({ nowMs: String(nowMs), tabLeaseToken });
        if (knownPhase) q.set('knownPhase', knownPhase);
        return app.inject({ url: `/api/exam/attempts/${attemptId}/state?${q}` });
      };
      const patchAt = (nowMs: number, payload: Record<string, unknown>) =>
        app.inject({
          method: 'PATCH',
          url: `/api/exam/attempts/${attemptId}/card`,
          payload: { ...payload, tabLeaseToken, nowMs },
        });

      const writingTime = START + 15 * MIN;
      const essayPage1 = stroke('essay-page-1', 1, 120, 300);
      const essayPage2 = stroke('essay-page-2', 2, 140, 420);
      expect(
        (
          await patchAt(writingTime, {
            card: 'card1',
            itemId: PAPER + '-0W',
            textDraft: 'Dear Student Union, I suggest an intercultural festival.',
            ink: [essayPage1, essayPage2],
          })
        ).statusCode,
      ).toBe(200);
      let state = (await stateAt(writingTime)).json();
      expect(state.inkByItem[PAPER + '-0W']).toEqual([essayPage1, essayPage2]);
      expect(Object.keys(state.inkByItem)).toEqual([PAPER + '-0W']);

      // Idempotent replacement of an item's all-page strokes.
      const essayPage2Updated = stroke('essay-page-2', 2, 160, 440);
      expect(
        (
          await patchAt(writingTime, {
            card: 'card1',
            itemId: PAPER + '-0W',
            ink: [essayPage2Updated],
          })
        ).statusCode,
      ).toBe(200);
      state = (await stateAt(writingTime)).json();
      expect(state.inkByItem[PAPER + '-0W']).toEqual([essayPage2Updated]);

      // [] clears all strokes for that item.
      expect(
        (
          await patchAt(writingTime, {
            card: 'card1',
            itemId: PAPER + '-0W',
            ink: [],
          })
        ).statusCode,
      ).toBe(200);
      state = (await stateAt(writingTime)).json();
      expect(state.inkByItem[PAPER + '-0W']).toBeUndefined();

      // Restore writing ink before leaving WRITING.
      const essayInk = stroke('essay-final', 1, 150, 360);
      expect(
        (
          await patchAt(writingTime, {
            card: 'card1',
            itemId: PAPER + '-0W',
            ink: [essayInk],
          })
        ).statusCode,
      ).toBe(200);

      // 25 listening items writable; ink normalizes to section-first anchor and hides writing ink.
      const listeningTime = START + 45 * MIN;
      const listeningInk = stroke('listen-ink', 1, 80, 180);
      const listenPatch = await patchAt(listeningTime, {
        itemId: PAPER + '-02',
        answerValue: 'A',
        ink: [listeningInk],
      });
      expect(listenPatch.statusCode).toBe(200);
      expect(listenPatch.json().card).toBe('card1');
      state = (await stateAt(listeningTime, 'WRITING')).json();
      expect(state.inkByItem[PAPER + '-01']).toEqual([listeningInk]);
      expect(state.inkByItem[PAPER + '-02']).toBeUndefined();
      expect(state.inkByItem[PAPER + '-0W']).toBeUndefined();
      expect(state.answers.map((a: { itemId: string }) => a.itemId)).toEqual([PAPER + '-02']);
      const collected = (await stateAt(START + 68 * MIN, 'COLLECT_CARD_1')).json();
      expect(collected.clock.phase).toBe('COLLECT_CARD_1');
      expect(collected.answers).toEqual([]);
      expect(collected.audioUrl).toBeNull();
      expect(collected.inkByItem).toEqual({});

      // Second-half: reading/translation anchors; objective ink does not count as an answer.
      const readingTime = START + 75 * MIN;
      const readingInk = stroke('reading-ink', 1, 200, 500);
      expect(
        (
          await patchAt(readingTime, {
            itemId: PAPER + '-48',
            answerValue: 'B',
            ink: [readingInk],
          })
        ).statusCode,
      ).toBe(200);
      const paragraphInk = stroke('paragraph-ink', 1, 220, 520);
      expect(
        (
          await patchAt(readingTime, {
            itemId: PAPER + '-36',
            ink: [paragraphInk],
          })
        ).statusCode,
      ).toBe(200);
      const translationInk = stroke('translation-ink', 1, 240, 600);
      expect(
        (
          await patchAt(readingTime, {
            itemId: PAPER + '-0T',
            ink: [translationInk],
          })
        ).statusCode,
      ).toBe(200);
      state = (await stateAt(readingTime, 'LISTENING_BUFFER')).json();
      expect(state.inkByItem[PAPER + '-46']).toEqual([readingInk]);
      expect(state.inkByItem[PAPER + '-48']).toBeUndefined();
      expect(state.inkByItem[PAPER + '-36']).toEqual([paragraphInk]);
      expect(state.inkByItem[PAPER + '-0T']).toEqual([translationInk]);
      expect(state.inkByItem[PAPER + '-01']).toBeUndefined();
      expect(state.inkByItem[PAPER + '-0W']).toBeUndefined();

      // Early submit freezes objective answers, subjective handwriting, annotations and ink.
      const snapshot = (
        await app.inject({
          method: 'POST',
          url: `/api/exam/attempts/${attemptId}/submit`,
          payload: { tabLeaseToken, nowMs: readingTime + 1000 },
        })
      ).json();
      expect(snapshot.alreadySubmitted).toBe(false);
      expect(snapshot.inkByItem[PAPER + '-0W']).toEqual([essayInk]);
      expect(snapshot.inkByItem[PAPER + '-01']).toEqual([listeningInk]);
      expect(snapshot.inkByItem[PAPER + '-46']).toEqual([readingInk]);
      expect(snapshot.inkByItem[PAPER + '-36']).toEqual([paragraphInk]);
      expect(snapshot.inkByItem[PAPER + '-0T']).toEqual([translationInk]);
      expect(snapshot.answers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ itemId: PAPER + '-0W' }),
          expect.objectContaining({ itemId: PAPER + '-02', answer: 'A' }),
          expect.objectContaining({ itemId: PAPER + '-48', answer: 'B' }),
          expect.objectContaining({ itemId: PAPER + '-0T', answer: null, text: null }),
        ]),
      );
      expect(
        (snapshot.answers as Array<{ itemId: string }>).some((a) => a.itemId === PAPER + '-36'),
      ).toBe(false);
      // Objective ink annotation is not answered; subjective handwriting converts to a draft answer.
      expect(snapshot.answeredCount).toBe(4);
      expect(snapshot.review.find((r: { no: number }) => r.no === 2)).toMatchObject({ chosen: 'A' });
      expect(snapshot.review.find((r: { no: number }) => r.no === 48)).toMatchObject({ chosen: 'B' });
      expect(snapshot.review.find((r: { no: number }) => r.no === 36)?.chosen).toBeNull();
      expect(snapshot.review.find((r: { no: number }) => r.no === 37)?.chosen).toBeNull();

      // First submitted state poll (with matching knownPhase) must refresh full sections and frozen review.
      const submittedState = (await stateAt(readingTime + 1200, 'READING_TRANSLATION')).json();
      expect(submittedState.status).toBe('submitted');
      expect(submittedState.clock).toMatchObject({
        phase: 'FINISHED',
        isLocked: true,
        canEditCard1: false,
        canEditCard2: false,
        canViewWriting: false,
        canViewListening: false,
        canViewReadingTranslation: false,
        canAnnotate: false,
        phaseRemainingMs: 0,
        totalRemainingMs: 0,
      });
      expect(submittedState.frozenSnapshot.snapshotId).toBe(snapshot.snapshotId);
      const allQuestions = submittedState.sections.flatMap(
        (s: { questions: Array<{ id: string; no: number }> }) => s.questions,
      );
      expect(allQuestions).toHaveLength(57);
      expect(new Set<string>(allQuestions.map((q: { id: string }) => q.id)).size).toBe(57);
      expect(submittedState.inkByItem).toMatchObject({
        [PAPER + '-0W']: [essayInk],
        [PAPER + '-01']: [listeningInk],
        [PAPER + '-46']: [readingInk],
        [PAPER + '-36']: [paragraphInk],
        [PAPER + '-0T']: [translationInk],
      });

      // Frozen exam rejects further writes, ink changes and returns the same immutable snapshot.
      const frozenText = await patchAt(readingTime + 1500, {
        itemId: PAPER + '-48',
        answerValue: 'D',
      });
      expect(frozenText.statusCode).toBe(409);
      expect(frozenText.json().error).toBe('EXAM_ALREADY_SUBMITTED');
      const frozenInk = await patchAt(readingTime + 1500, {
        itemId: PAPER + '-46',
        ink: [],
      });
      expect(frozenInk.statusCode).toBe(409);
      expect(frozenInk.json().error).toBe('EXAM_ALREADY_SUBMITTED');
      const resubmit = await app.inject({
        method: 'POST',
        url: `/api/exam/attempts/${attemptId}/submit`,
        payload: { tabLeaseToken, nowMs: readingTime + 1600 },
      });
      expect(resubmit.statusCode).toBe(200);
      expect(resubmit.json().alreadySubmitted).toBe(true);
      expect(resubmit.json().snapshotId).toBe(snapshot.snapshotId);
    } finally {
      await app.close();
    }
  });

  it('keeps stop-phase pendingDrafts from bypassing locks', async () => {
    const { db, app } = await setupOfficialApp();
    try {
      await verifyOfficialPaper(db);
      const created = (
        await app.inject({
          method: 'POST',
          url: '/api/exam/attempts',
          payload: { exam: 'CET4', paperId: PAPER, nowMs: START },
        })
      ).json();
      const { attemptId, tabLeaseToken } = created as { attemptId: string; tabLeaseToken: string };
      const collectTime = START + 65 * MIN;
      const res = await app.inject({
        method: 'POST',
        url: `/api/exam/attempts/${attemptId}/submit`,
        payload: {
          tabLeaseToken,
          nowMs: collectTime,
          pendingDrafts: [
            { itemId: PAPER + '-0W', textDraft: 'bypass writing during collect' },
            { itemId: PAPER + '-02', answerValue: 'B' },
            { itemId: PAPER + '-46', answerValue: 'C' },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const snapshot = res.json();
      expect(
        (snapshot.answers as Array<{ itemId: string }>).map((a) => a.itemId),
      ).not.toContain(PAPER + '-0W');
      expect(
        (snapshot.answers as Array<{ itemId: string }>).map((a) => a.itemId),
      ).not.toContain(PAPER + '-02');
      expect(
        (snapshot.answers as Array<{ itemId: string }>).map((a) => a.itemId),
      ).not.toContain(PAPER + '-46');
      expect(snapshot.answers).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('keeps 20s buffer and full 70m reading window for abnormally long fixture audio', async () => {
    const { app } = await setupOfficialApp();
    try {
      const injectedDuration = 40 * MIN;
      const createdRes = await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: {
          exam: 'CET4',
          paperId: FIXTURE_EXAM_CET4_DEMO.paperId,
          timeScale: 1,
          listeningDurationMs: injectedDuration,
          nowMs: START,
        },
      });
      expect(createdRes.statusCode).toBe(201);
      const created = createdRes.json();
      expect(created.listeningDurationMs).toBe(injectedDuration);
      expect(created.actualListeningStopMs).toBe(FIXTURE_EXAM_CET4_DEMO.actualListeningStopMs);
      const listeningEnd = 40 * MIN + injectedDuration;
      const bufferEnd = listeningEnd + 20_000;
      const collectEnd = bufferEnd + 5 * MIN;
      const examEnd = collectEnd + 70 * MIN;
      expect(created.examEndRealMs).toBe(START + examEnd);
      const { attemptId, tabLeaseToken } = created as { attemptId: string; tabLeaseToken: string };
      const phaseAt = async (nowMs: number) => {
        const res = await app.inject({
          url: `/api/exam/attempts/${attemptId}/state?tabLeaseToken=${tabLeaseToken}&nowMs=${nowMs}`,
        });
        return res.json().clock.phase as string;
      };
      expect(await phaseAt(START + listeningEnd - 1)).toBe('LISTENING');
      expect(await phaseAt(START + listeningEnd)).toBe('LISTENING_BUFFER');
      expect(await phaseAt(START + bufferEnd - 1)).toBe('LISTENING_BUFFER');
      expect(await phaseAt(START + bufferEnd)).toBe('COLLECT_CARD_1');
      expect(await phaseAt(START + collectEnd - 1)).toBe('COLLECT_CARD_1');
      expect(await phaseAt(START + collectEnd)).toBe('READING_TRANSLATION');
      expect(await phaseAt(START + examEnd - 1)).toBe('READING_TRANSLATION');
      expect(await phaseAt(START + examEnd)).toBe('FINISHED');
    } finally {
      await app.close();
    }
  });
});

describe('R12 personal CET4 mock exam: separation, clock, rejection and post-exam AI review', () => {
  const SOURCE_PAPERS = [
    'CET4-2025-06-1',
    'CET4-2025-06-2',
    'CET4-2025-06-3',
    'CET4-2025-12-1',
    'CET4-2025-12-2',
    'CET4-2025-12-3',
  ] as const;
  const CORPUS_PAPERS = [
    'CET4-2025-06-1',
    'CET4-2025-06-2',
    'CET4-2025-06-3',
    'CET4-2025-12-2',
    'CET4-2025-12-3',
  ] as const;
  const READY_PAPERS = [
    'CET4-2025-06-1',
    'CET4-2025-06-2',
    'CET4-2025-12-1',
    'CET4-2025-12-2',
  ];
  const UNREADY_PAPERS = ['CET4-2025-06-3', 'CET4-2025-12-3'];

  async function setupAllSources() {
    const { db, app } = await setupOfficialApp();
    await importCorpusIntoDb(db, { paperIds: CORPUS_PAPERS });
    return { db, app };
  }

  it('opens only the actually reliable disk/PG sources and derives personal readiness without touching formal publish flags', async () => {
    const { db, app } = await setupAllSources();
    try {
      const listedRes = await app.inject({ url: '/api/official/papers' });
      expect(listedRes.statusCode).toBe(200);
      const allPapers = listedRes.json().papers as Array<{
        paperId: string;
        exam: string;
        examReady: boolean;
        personalExamReady: boolean;
        personalExamDisabledReason: string | null;
      }>;
      const papers = allPapers.filter((paper) => paper.exam === 'CET4');
      const byId = new Map(papers.map((paper) => [paper.paperId, paper]));
      expect(papers.map((paper) => paper.paperId).sort()).toEqual([...SOURCE_PAPERS].sort());
      expect(
        papers
          .filter((paper) => paper.personalExamReady)
          .map((paper) => paper.paperId)
          .sort(),
      ).toEqual([...READY_PAPERS].sort());
      for (const id of SOURCE_PAPERS) {
        expect(byId.get(id)?.examReady).toBe(false);
      }
      for (const id of READY_PAPERS) {
        expect(byId.get(id)).toMatchObject({
          personalExamReady: true,
          personalExamDisabledReason: null,
        });
      }
      for (const id of UNREADY_PAPERS) {
        expect(byId.get(id)?.personalExamReady).toBe(false);
        expect(byId.get(id)?.personalExamDisabledReason).toBeTruthy();
      }

      const summary = (await app.inject({ url: '/api/workbench/summary?exam=CET4' })).json();
      expect(summary.totals.examReadyPapers).toBe(0);
      expect(summary.totals.personalExamReadyPapers).toBe(READY_PAPERS.length);

      const createdByPaper = new Map<string, { attemptId: string; tabLeaseToken: string }>();
      for (const id of READY_PAPERS) {
        const catalog = (await app.inject({ url: `/api/official/papers/${id}/catalog` })).json();
        expect(catalog.personalExamReady).toBe(true);
        expect(catalog.examReady).toBe(false);
        expect(catalog.validation.personalExamAudit).toMatchObject({
          ready: true,
          totalItems: 57,
          keyedItems: 55,
          audioMatched: true,
          durationVerified: true,
        });
        const durationMs = catalog.validation.personalExamAudit.audioDurationMs as number;
        expect(durationMs).toBeGreaterThan(0);
        const createdRes = await app.inject({
          method: 'POST',
          url: '/api/exam/attempts',
          payload: { exam: 'CET4', paperId: id, nowMs: START },
        });
        expect(createdRes.statusCode, createdRes.body).toBe(201);
        const created = createdRes.json();
        expect(created).toMatchObject({
          examMode: 'personal',
          listeningDurationMs: durationMs,
          actualListeningStopMs: null,
        });
        createdByPaper.set(id, { attemptId: created.attemptId, tabLeaseToken: created.tabLeaseToken });
      }

      // Draft corpus papers still expose content through the exam gate (not formal item_publishable).
      const draftAttempt = createdByPaper.get('CET4-2025-06-1')!;
      const draftListening = (
        await app.inject({
          url: `/api/exam/attempts/${draftAttempt.attemptId}/state?tabLeaseToken=${draftAttempt.tabLeaseToken}&nowMs=${START + 45 * MIN}&knownPhase=WRITING`,
        })
      ).json();
      expect(draftListening.clock.phase).toBe('LISTENING');
      expect(
        draftListening.sections.flatMap((section: { questions: unknown[] }) => section.questions),
      ).toHaveLength(25);
      const draftReading = (
        await app.inject({
          url: `/api/exam/attempts/${draftAttempt.attemptId}/state?tabLeaseToken=${draftAttempt.tabLeaseToken}&nowMs=${START + 75 * MIN}&knownPhase=LISTENING`,
        })
      ).json();
      expect(draftReading.clock.phase).toBe('READING_TRANSLATION');
      expect(
        draftReading.sections.flatMap((section: { questions: unknown[] }) => section.questions),
      ).toHaveLength(31);

      // Formal publication stays blocked for every unreliable reading state.
      const formalBlocked = await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId: 'CET4-2025-12-1', examMode: 'formal', nowMs: START },
      });
      expect(formalBlocked.statusCode).toBe(403);
      expect(formalBlocked.json().error).toBe('PAPER_NOT_PUBLISHABLE_FOR_EXAM');

      for (const id of UNREADY_PAPERS) {
        const rejected = await app.inject({
          method: 'POST',
          url: '/api/exam/attempts',
          payload: { exam: 'CET4', paperId: id, nowMs: START },
        });
        expect(rejected.statusCode).toBe(403);
        expect(rejected.json()).toMatchObject({
          error: 'PAPER_NOT_PUBLISHABLE_FOR_EXAM',
          requestedMode: 'personal',
          personalExamReady: false,
        });
      }

      // Dynamic readiness: corrupting duration, content or hard-blocking an item closes only that volume.
      const audioRow = (await db.queryOne(
        `SELECT full_audio_json FROM papers WHERE paper_id = $1`,
        ['CET4-2025-06-1'],
      )) as { full_audio_json: string };
      const badAudio = JSON.parse(audioRow.full_audio_json) as Record<string, unknown>;
      badAudio.durationMs = 25 * MIN;
      await db.execute(`UPDATE papers SET full_audio_json = $1 WHERE paper_id = $2`, [
        JSON.stringify(badAudio),
        'CET4-2025-06-1',
      ]);
      let brokenCatalog = (
        await app.inject({ url: '/api/official/papers/CET4-2025-06-1/catalog' })
      ).json();
      expect(brokenCatalog.personalExamReady).toBe(false);
      expect(brokenCatalog.personalExamDisabledReason).toContain('时长');
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/exam/attempts',
            payload: { exam: 'CET4', paperId: 'CET4-2025-06-1', nowMs: START },
          })
        ).statusCode,
      ).toBe(403);
      await db.execute(`UPDATE papers SET full_audio_json = $1 WHERE paper_id = $2`, [
        audioRow.full_audio_json,
        'CET4-2025-06-1',
      ]);
      expect(
        (await app.inject({ url: '/api/official/papers/CET4-2025-06-1/catalog' })).json()
          .personalExamReady,
      ).toBe(true);

      const payloadRow = (await db.queryOne(
        `SELECT payload_json FROM items WHERE item_id = $1`,
        ['CET4-2025-06-1-26'],
      )) as { payload_json: string };
      await db.execute(`UPDATE items SET payload_json = NULL WHERE item_id = $1`, [
        'CET4-2025-06-1-26',
      ]);
      brokenCatalog = (
        await app.inject({ url: '/api/official/papers/CET4-2025-06-1/catalog' })
      ).json();
      expect(brokenCatalog.personalExamReady).toBe(false);
      expect(brokenCatalog.personalExamDisabledReason).toContain('题面');
      await db.execute(`UPDATE items SET payload_json = $1 WHERE item_id = $2`, [
        payloadRow.payload_json,
        'CET4-2025-06-1-26',
      ]);

      await db.execute(`UPDATE items SET transcription_state = 'blocked' WHERE item_id = $1`, [
        'CET4-2025-06-1-26',
      ]);
      brokenCatalog = (
        await app.inject({ url: '/api/official/papers/CET4-2025-06-1/catalog' })
      ).json();
      expect(brokenCatalog.personalExamReady).toBe(false);
      expect(brokenCatalog.personalExamDisabledReason).toContain('硬阻塞');
      await db.execute(`UPDATE items SET transcription_state = 'draft' WHERE item_id = $1`, [
        'CET4-2025-06-1-26',
      ]);
      expect(
        (await app.inject({ url: '/api/official/papers/CET4-2025-06-1/catalog' })).json()
          .personalExamReady,
      ).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('uses real track duration plus 20s buffer, does not mutate status, and unlocks runtime AI only after submit', async () => {
    const { db, app } = await setupOfficialApp();
    try {
      const beforePaper = await db.queryOne(
        `SELECT exam_publishable, full_audio_json, current_paper_version FROM papers WHERE paper_id = $1`,
        [PAPER],
      );
      const beforeItems = await db.query(
        `SELECT item_id, transcription_state, key_state, evidence_state, ai_review_state,
                audio_mapping, segment_id, item_publishable, payload_json
           FROM items WHERE paper_id = $1 ORDER BY item_id`,
        [PAPER],
      );
      const createdRes = await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId: PAPER, nowMs: START },
      });
      expect(createdRes.statusCode, createdRes.body).toBe(201);
      const created = createdRes.json();
      const durationMs = 1371089;
      expect(created).toMatchObject({
        examMode: 'personal',
        listeningDurationMs: durationMs,
        actualListeningStopMs: null,
        examEndRealMs: START + 140 * MIN,
      });
      expect(
        await db.queryOne(
          `SELECT exam_publishable, full_audio_json, current_paper_version FROM papers WHERE paper_id = $1`,
          [PAPER],
        ),
      ).toEqual(beforePaper);
      expect(
        await db.query(
          `SELECT item_id, transcription_state, key_state, evidence_state, ai_review_state,
                  audio_mapping, segment_id, item_publishable, payload_json
             FROM items WHERE paper_id = $1 ORDER BY item_id`,
          [PAPER],
        ),
      ).toEqual(beforeItems);

      const { attemptId, tabLeaseToken } = created as { attemptId: string; tabLeaseToken: string };
      const stateAt = async (nowMs: number, knownPhase?: string) => {
        const q = new URLSearchParams({ nowMs: String(nowMs), tabLeaseToken });
        if (knownPhase) q.set('knownPhase', knownPhase);
        return (await app.inject({ url: `/api/exam/attempts/${attemptId}/state?${q}` })).json();
      };
      const patchAt = (nowMs: number, payload: Record<string, unknown>) =>
        app.inject({
          method: 'PATCH',
          url: `/api/exam/attempts/${attemptId}/card`,
          payload: { ...payload, tabLeaseToken, nowMs },
        });

      // Exam-period AI / vocab lock applies even on the personal exam path.
      const lockedRun = await app.inject({
        method: 'POST',
        url: '/api/ai/runs',
        payload: {
          message: '模考中不应允许调用 AI。',
          clientContext: { route: '/exam', attemptId, paperId: PAPER, itemId: `${PAPER}-01` },
        },
      });
      expect(lockedRun.statusCode).toBe(403);
      expect(lockedRun.json()).toMatchObject({ error: 'EXAM_IN_PROGRESS_LOCKED' });
      const lockedVocab = await app.inject({ url: '/api/vocab/lookup?word=achieve' });
      expect(lockedVocab.statusCode).toBe(403);
      expect(lockedVocab.json()).toMatchObject({ error: 'EXAM_IN_PROGRESS_LOCKED' });
      expect(
        (await resolveItemAccess(db, DEFAULT_USER_ID, `${PAPER}-01`, { attemptId })).unlocked,
      ).toBe(false);

      const writingTime = START + 15 * MIN;
      expect((await stateAt(writingTime)).clock.phase).toBe('WRITING');
      expect(
        (
          await patchAt(writingTime, {
            card: 'card1',
            itemId: `${PAPER}-0W`,
            textDraft: 'Dear Student Union, I suggest an intercultural reading week.',
          })
        ).statusCode,
      ).toBe(200);

      const listeningTime = START + 45 * MIN;
      const listeningState = await stateAt(listeningTime);
      expect(listeningState.clock).toMatchObject({
        phase: 'LISTENING',
        shouldPlayFullTrack: true,
        canViewListening: true,
      });
      expect(
        listeningState.sections.flatMap((s: { questions: Array<{ no: number }> }) => s.questions),
      ).toHaveLength(25);
      expect(
        (
          await patchAt(listeningTime, {
            card: 'card1',
            itemId: `${PAPER}-01`,
            answerValue: 'A',
          })
        ).statusCode,
      ).toBe(200);

      const listeningEnd = START + 40 * MIN + durationMs;
      expect((await stateAt(listeningEnd - 1)).clock.phase).toBe('LISTENING');
      const bufferState = await stateAt(listeningEnd);
      expect(bufferState.clock).toMatchObject({
        phase: 'LISTENING_BUFFER',
        canAnnotate: false,
        shouldPlayFullTrack: false,
      });
      const bufferWrite = await patchAt(listeningEnd + 1_000, {
        card: 'card1',
        itemId: `${PAPER}-02`,
        answerValue: 'B',
      });
      expect(bufferWrite.statusCode).toBe(403);
      expect(bufferWrite.json().error).toBe('STOP_WRITING_LOCKED');
      expect((await stateAt(listeningEnd + 20_000 - 1)).clock.phase).toBe('LISTENING_BUFFER');
      expect((await stateAt(listeningEnd + 20_000)).clock.phase).toBe('COLLECT_CARD_1');

      const readingTime = START + 70 * MIN;
      const readingState = await stateAt(readingTime);
      expect(readingState.clock).toMatchObject({
        phase: 'READING_TRANSLATION',
        canEditCard2: true,
      });
      expect(
        readingState.sections.flatMap((s: { questions: unknown[] }) => s.questions),
      ).toHaveLength(31);
      expect(
        (
          await patchAt(readingTime + 5 * MIN, {
            card: 'card2',
            itemId: `${PAPER}-46`,
            answerValue: 'A',
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await patchAt(readingTime + 5 * MIN, {
            card: 'card2',
            itemId: `${PAPER}-0T`,
            textDraft: 'Yuan Longping and his team developed hybrid rice.',
          })
        ).statusCode,
      ).toBe(200);

      const submitRes = await app.inject({
        method: 'POST',
        url: `/api/exam/attempts/${attemptId}/submit`,
        payload: { tabLeaseToken, nowMs: readingTime + 6 * MIN },
      });
      expect(submitRes.statusCode, submitRes.body).toBe(200);
      const snapshot = submitRes.json();
      expect(snapshot.strictCompletionValid).toBe(true);
      expect(snapshot.review).toHaveLength(55);
      expect(
        snapshot.sections.flatMap((s: { questions: Array<{ id: string }> }) => s.questions),
      ).toHaveLength(57);
      expect(snapshot.answers.map((a: { itemId: string }) => a.itemId)).toEqual(
        expect.arrayContaining([
          `${PAPER}-0W`,
          `${PAPER}-01`,
          `${PAPER}-46`,
          `${PAPER}-0T`,
        ]),
      );

      const submittedState = await stateAt(readingTime + 6 * MIN + 1_000, 'READING_TRANSLATION');
      expect(submittedState.status).toBe('submitted');
      expect(submittedState.examMode).toBe('personal');
      expect(
        submittedState.sections.flatMap((s: { questions: unknown[] }) => s.questions),
      ).toHaveLength(57);

      // Post-submit: answer/evidence access opens for this paper's 57 items, including listening/writing/translation.
      for (const itemId of [`${PAPER}-01`, `${PAPER}-0W`, `${PAPER}-0T`]) {
        expect(
          (await resolveItemAccess(db, DEFAULT_USER_ID, itemId, { attemptId })).unlocked,
          itemId,
        ).toBe(true);
      }
      expect(
        (await resolveItemAccess(db, DEFAULT_USER_ID, 'CET4-2025-06-1-01', { attemptId })).unlocked,
      ).toBe(false);

      const detailTool = listAllTools().find((tool) => tool.name === 'get_item_detail');
      expect(detailTool?.execute).toBeTypeOf('function');
      const toolContext = (itemId: string) => ({
        db,
        env: TEST_ENV,
        userId: DEFAULT_USER_ID,
        runId: 'r12-exam-review-test',
        sessionId: 'r12-exam-review-session',
        attemptId,
        clientContext: { route: '/exam', paperId: PAPER, attemptId, itemId },
      });
      const listeningDetail = (await detailTool!.execute!(
        { itemId: `${PAPER}-01` },
        toolContext(`${PAPER}-01`),
      )) as Record<string, unknown>;
      expect(listeningDetail.answerUnlocked).toBe(true);
      expect(listeningDetail.answerKey).toBeTruthy();
      expect(listeningDetail.spokenQuestion).toBeTruthy();
      expect(Array.isArray(listeningDetail.listeningCues)).toBe(true);
      expect((listeningDetail.listeningCues as unknown[]).length).toBeGreaterThan(0);

      const writingDetail = (await detailTool!.execute!(
        { itemId: `${PAPER}-0W` },
        toolContext(`${PAPER}-0W`),
      )) as Record<string, unknown>;
      expect(writingDetail.answerUnlocked).toBe(true);
      expect(String(writingDetail.directions ?? writingDetail.promptText ?? '')).not.toBe('');

      const translationDetail = (await detailTool!.execute!(
        { itemId: `${PAPER}-0T` },
        toolContext(`${PAPER}-0T`),
      )) as Record<string, unknown>;
      expect(translationDetail.answerUnlocked).toBe(true);
      expect(String(translationDetail.chinese ?? translationDetail.promptText ?? '')).not.toBe('');

      // Real AI runtime is callable again with exam context for the score-page explanation.
      const vocabAfter = await app.inject({ url: '/api/vocab/lookup?word=achieve' });
      expect(vocabAfter.statusCode).toBe(200);
      const runRes = await app.inject({
        method: 'POST',
        url: '/api/ai/runs',
        payload: {
          message: '请结合我的作答讲解本场第 1 题，并说明听力原文依据。',
          clientRequestId: 'r12-exam-review-run-001',
          clientContext: {
            route: '/exam',
            paperId: PAPER,
            attemptId,
            itemId: `${PAPER}-01`,
            visibleAnchors: { itemIds: [`${PAPER}-01`] },
          },
        },
      });
      expect(runRes.statusCode, runRes.body).toBe(202);
      const run = runRes.json() as { runId: string; status: string };
      expect(run.status).toBe('queued');
      const stream = await app.inject({ url: `/api/ai/runs/${run.runId}/stream` });
      expect(stream.statusCode).toBe(200);
      expect(stream.body).toContain('run_finished');
    } finally {
      await app.close();
    }
  });
});
