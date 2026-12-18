import fs from 'node:fs';
import path from 'node:path';
import type { DbClient } from '../server/db/database.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { runAsUser } from '../server/auth/identity.js';
import { importManifestIntoDb } from '../server/scripts/import-manifest.js';
import { prepareCet4202512Set1 } from '../server/scripts/prepare-cet4-2025-12-1.js';
import {
  advanceReadingHint,
  buildReadingHintView,
  checkReadingPassage,
  checkReadingQuestion,
  resolveReadingHintLevel,
  type TrimmedHintView,
} from '../server/services/hintEngine.js';
import { loadReadingGuidance } from '../server/services/readingGuidance.js';
import { loadOfficialReadingMaterial } from '../server/services/officialPaperLoader.js';
import {
  FIXTURE_CAREFUL_READING,
  FIXTURE_PARAGRAPH_MATCH,
} from '../shared/demo/regressionFixtures.js';

interface ResultView {
  attemptId: string;
  itemId: string;
  selectedAnswer: string;
  correctAnswer: string;
  isCorrect: boolean;
  frozen: boolean;
  alreadyChecked?: boolean;
  hint: {
    itemId: string;
    hintLevel: number;
    revealed?: { answer: string; evidenceSentenceIds: string[] };
  };
}

const MATCH_ANSWERS: Record<string, string> = {
  'match-36': 'C',
  'match-37': 'A',
  'match-38': 'B',
};

const OFFICIAL_C1_ANSWERS: Record<string, string> = {
  'CET4-2025-12-1-46': 'A',
  'CET4-2025-12-1-47': 'C',
  'CET4-2025-12-1-48': 'A',
  'CET4-2025-12-1-49': 'B',
  'CET4-2025-12-1-50': 'C',
};

function resultsOf(body: Record<string, unknown>): ResultView[] {
  return body.results as ResultView[];
}

async function insertAttempt(
  db: DbClient,
  attemptId: string,
  paperId: string,
  options: {
    mode?: 'practice' | 'exam';
    status?: 'in_progress' | 'submitted' | 'aborted';
    paperVersion?: string;
  } = {},
): Promise<void> {
  const now = new Date().toISOString();
  await db.execute(`INSERT INTO attempts
      (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
     VALUES ($1, 'local-learner-1', $2, $3, 'CET4', $4, $5, $6, $7)`, [attemptId, paperId, options.paperVersion ?? `${paperId}@test`, options.mode ?? 'practice', options.status ?? 'in_progress', Date.now(), now]);
}

async function countRows(db: DbClient, sql: string, ...params: string[]): Promise<number> {
  const row: unknown = await db.queryOne(sql, params);
  if (row && typeof row === 'object' && 'c' in row) return Number(row.c);
  return 0;
}

async function writeCounts(db: DbClient, attemptId: string) {
  return {
    states: await countRows(
      db,
      'SELECT COUNT(*) AS c FROM attempt_item_states WHERE attempt_id = $1',
      attemptId,
    ),
    revisions: await countRows(
      db,
      'SELECT COUNT(*) AS c FROM answer_revisions WHERE attempt_id = $1',
      attemptId,
    ),
    actions: await countRows(
      db,
      'SELECT COUNT(*) AS c FROM action_idempotency WHERE attempt_id = $1',
      attemptId,
    ),
  };
}

async function prepareOfficialPaper(db: DbClient): Promise<void> {
  const manifestPath = path.resolve(
    process.cwd(),
    'data/manifest/InkPrep-2025-transcription-manifest.json',
  );
  await importManifestIntoDb(db, fs.readFileSync(manifestPath, 'utf8'));
  await prepareCet4202512Set1(db);
}

describe('reading passage bulk check', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  it('checks every question of a fixture passage in one transaction with per-item hints', () => runAsUser(DEFAULT_USER_ID, async () => {
    const attemptId = 'att-fixture-passage';
    await insertAttempt(db, attemptId, FIXTURE_PARAGRAPH_MATCH.paperId, {
      paperVersion: FIXTURE_PARAGRAPH_MATCH.paperVersion,
    });

    const res = await checkReadingPassage({
      db,
      attemptId,
      materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
      answers: MATCH_ANSWERS,
      actionId: 'fixture-passage-action-1',
    });

    expect(res.statusCode).toBe(200);
    const results = resultsOf(res.body);
    expect(results.map((item) => item.itemId)).toEqual(
      FIXTURE_PARAGRAPH_MATCH.questions.map((question) => question.itemId),
    );
    for (const [index, result] of results.entries()) {
      const question = FIXTURE_PARAGRAPH_MATCH.questions[index];
      expect(result).toMatchObject({
        attemptId,
        itemId: question.itemId,
        selectedAnswer: question.answer,
        correctAnswer: question.answer,
        isCorrect: true,
        frozen: true,
      });
      expect(result.hint.itemId).toBe(question.itemId);
      expect(result.hint.revealed?.answer).toBe(question.answer);
      expect(result.hint.revealed?.evidenceSentenceIds).toEqual(question.evidenceSentenceIds);
    }
    expect(await writeCounts(db, attemptId)).toEqual({ states: 3, revisions: 3, actions: 3 });
  }));

  it('rejects incomplete, blank, extra-material, and invalid-option maps without partial writes, then retries cleanly', () => runAsUser(DEFAULT_USER_ID, async () => {
    const attemptId = 'att-fixture-invalid';
    await insertAttempt(db, attemptId, FIXTURE_PARAGRAPH_MATCH.paperId, {
      paperVersion: FIXTURE_PARAGRAPH_MATCH.paperVersion,
    });
    const run = async (answers: Record<string, string>, actionId = 'invalid-retry-action') =>
      await checkReadingPassage({
        db,
        attemptId,
        materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
        answers,
        actionId,
      });

    const missing = await run({ 'match-36': 'C', 'match-37': 'A' });
    expect(missing.statusCode).toBe(400);
    expect(missing.body.error).toBe('ANSWER_REQUIRED_TO_CHECK');
    expect(await writeCounts(db, attemptId)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const blank = await run({ ...MATCH_ANSWERS, 'match-37': '   ' });
    expect(blank.statusCode).toBe(400);
    expect(blank.body.error).toBe('ANSWER_REQUIRED_TO_CHECK');
    expect(await writeCounts(db, attemptId)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const extra = await run({ ...MATCH_ANSWERS, 'reading-46': 'B' });
    expect(extra.statusCode).toBe(400);
    expect(extra.body.error).toBe('ITEM_NOT_IN_ATTEMPT');
    expect(await writeCounts(db, attemptId)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const invalid = await run({ ...MATCH_ANSWERS, 'match-38': 'Z' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body.error).toBe('INVALID_OPTION');
    expect(invalid.body.itemId).toBe('match-38');
    expect(await writeCounts(db, attemptId)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const malformed = await checkReadingPassage({
      db,
      attemptId,
      materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
      answers: null as unknown as Record<string, string>,
      actionId: 'invalid-retry-action-2',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body.error).toBe('INVALID_BODY');
    expect(await writeCounts(db, attemptId)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const retry = await run(MATCH_ANSWERS);
    expect(retry.statusCode).toBe(200);
    expect(resultsOf(retry.body)).toHaveLength(3);
    expect(await writeCounts(db, attemptId)).toEqual({ states: 3, revisions: 3, actions: 3 });
  }));

  it('is idempotent for the same actionId and keeps frozen results when retried with a new actionId', () => runAsUser(DEFAULT_USER_ID, async () => {
    const attemptId = 'att-fixture-idempotent';
    await insertAttempt(db, attemptId, FIXTURE_PARAGRAPH_MATCH.paperId, {
      paperVersion: FIXTURE_PARAGRAPH_MATCH.paperVersion,
    });
    const params = {
      db,
      attemptId,
      materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
      answers: MATCH_ANSWERS,
      actionId: 'idempotent-passage-action',
    };

    const first = await checkReadingPassage(params);
    expect(first.statusCode).toBe(200);
    const afterFirst = await writeCounts(db, attemptId);
    const stateVersions = await db.query(`SELECT item_id, version FROM attempt_item_states WHERE attempt_id = $1 ORDER BY item_id`, [attemptId]);

    const replay = await checkReadingPassage(params);
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(await writeCounts(db, attemptId)).toEqual(afterFirst);
    expect(
      await db.query(`SELECT item_id, version FROM attempt_item_states WHERE attempt_id = $1 ORDER BY item_id`, [attemptId]),
    ).toEqual(stateVersions);

    const frozenRetry = await checkReadingPassage({
      ...params,
      answers: { 'match-36': 'A', 'match-37': 'B', 'match-38': 'C' },
      actionId: 'idempotent-passage-action-new',
    });
    expect(frozenRetry.statusCode).toBe(200);
    const frozenResults = resultsOf(frozenRetry.body);
    expect(frozenResults.every((item) => item.alreadyChecked === true)).toBe(true);
    expect(frozenResults.find((item) => item.itemId === 'match-36')).toMatchObject({
      selectedAnswer: 'C',
      isCorrect: true,
    });
    expect(await writeCounts(db, attemptId)).toEqual(afterFirst);
  }));

  it('preserves an existing single-question frozen check when its passage is checked', () => runAsUser(DEFAULT_USER_ID, async () => {
    const attemptId = 'att-fixture-existing-frozen';
    await insertAttempt(db, attemptId, FIXTURE_PARAGRAPH_MATCH.paperId, {
      paperVersion: FIXTURE_PARAGRAPH_MATCH.paperVersion,
    });
    const single = await checkReadingQuestion({
      db,
      attemptId,
      itemId: 'match-36',
      selectedAnswer: 'A',
      actionId: 'single-check-first',
    });
    expect(single.statusCode).toBe(200);
    expect(single.body.isCorrect).toBe(false);
    const frozenBefore = await db.queryOne(`SELECT draft_answer, is_correct, frozen_check_result_json
         FROM attempt_item_states WHERE attempt_id = $1 AND item_id = 'match-36'`, [attemptId]);

    const passage = await checkReadingPassage({
      db,
      attemptId,
      materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
      answers: MATCH_ANSWERS,
      actionId: 'passage-after-single',
    });
    expect(passage.statusCode).toBe(200);
    const results = resultsOf(passage.body);
    expect(results.find((item) => item.itemId === 'match-36')).toMatchObject({
      alreadyChecked: true,
      selectedAnswer: 'A',
      correctAnswer: 'C',
      isCorrect: false,
      frozen: true,
    });
    expect(results.find((item) => item.itemId === 'match-37')).toMatchObject({
      selectedAnswer: 'A',
      isCorrect: true,
      frozen: true,
    });
    expect(results.find((item) => item.itemId === 'match-37')?.alreadyChecked).toBeUndefined();

    const frozenAfter = await db.queryOne(`SELECT draft_answer, is_correct, frozen_check_result_json
         FROM attempt_item_states WHERE attempt_id = $1 AND item_id = 'match-36'`, [attemptId]);
    expect(frozenAfter).toEqual(frozenBefore);
    const frozenRevisions = await countRows(
      db,
      `SELECT COUNT(*) AS c FROM answer_revisions WHERE attempt_id = $1 AND item_id = 'match-36'`,
      attemptId,
    );
    expect(frozenRevisions).toBe(1);
    expect(await writeCounts(db, attemptId)).toEqual({ states: 3, revisions: 3, actions: 3 });
  }));

  it('blocks mock-exam, wrong-material, submitted, aborted, and missing attempts without writes', () => runAsUser(DEFAULT_USER_ID, async () => {
    const examAttempt = 'att-exam-blocked';
    await insertAttempt(db, examAttempt, FIXTURE_PARAGRAPH_MATCH.paperId, { mode: 'exam' });
    const examRes = await checkReadingPassage({
      db,
      attemptId: examAttempt,
      materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
      answers: MATCH_ANSWERS,
      actionId: 'exam-blocked-action',
    });
    expect(examRes.statusCode).toBe(403);
    expect(examRes.body.error).toBe('EXAM_MODE_CHECK_BLOCKED');
    expect(await writeCounts(db, examAttempt)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const fixtureAttempt = 'att-wrong-material';
    await insertAttempt(db, fixtureAttempt, FIXTURE_PARAGRAPH_MATCH.paperId);
    const wrongMaterial = await checkReadingPassage({
      db,
      attemptId: fixtureAttempt,
      materialId: FIXTURE_CAREFUL_READING.materialId,
      answers: { 'reading-46': 'B' },
      actionId: 'wrong-material-action',
    });
    expect(wrongMaterial.statusCode).toBe(400);
    expect(wrongMaterial.body.error).toBe('CROSS_MATERIAL_MISMATCH');
    expect(await writeCounts(db, fixtureAttempt)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const submittedAttempt = 'att-submitted-blocked';
    await insertAttempt(db, submittedAttempt, FIXTURE_PARAGRAPH_MATCH.paperId, {
      status: 'submitted',
    });
    const submitted = await checkReadingPassage({
      db,
      attemptId: submittedAttempt,
      materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
      answers: MATCH_ANSWERS,
      actionId: 'submitted-blocked-action',
    });
    expect(submitted.statusCode).toBe(409);
    expect(submitted.body.error).toBe('ATTEMPT_ALREADY_SUBMITTED');
    expect(await writeCounts(db, submittedAttempt)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const abortedAttempt = 'att-aborted-blocked';
    await insertAttempt(db, abortedAttempt, FIXTURE_PARAGRAPH_MATCH.paperId, { status: 'aborted' });
    const aborted = await checkReadingPassage({
      db,
      attemptId: abortedAttempt,
      materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
      answers: MATCH_ANSWERS,
      actionId: 'aborted-blocked-action',
    });
    expect(aborted.statusCode).toBe(409);
    expect(aborted.body.error).toBe('ATTEMPT_ABORTED');

    const missing = await checkReadingPassage({
      db,
      attemptId: 'att-does-not-exist',
      materialId: FIXTURE_PARAGRAPH_MATCH.materialId,
      answers: MATCH_ANSWERS,
      actionId: 'missing-attempt-action',
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.body.error).toBe('ATTEMPT_NOT_FOUND');
  }));

  it('supports official CET4-2025-12-1 reading materials and rejects cross-material extras and foreign materials', () => runAsUser(DEFAULT_USER_ID, async () => {
    await prepareOfficialPaper(db);
    const attemptId = 'att-official-passage';
    await insertAttempt(db, attemptId, 'CET4-2025-12-1');

    const res = await checkReadingPassage({
      db,
      attemptId,
      materialId: 'CET4-2025-12-1-C1',
      answers: OFFICIAL_C1_ANSWERS,
      actionId: 'official-passage-action',
    });
    expect(res.statusCode).toBe(200);
    const results = resultsOf(res.body);
    expect(results.map((item) => item.itemId)).toEqual(Object.keys(OFFICIAL_C1_ANSWERS));
    expect(results.every((item) => item.isCorrect && item.frozen)).toBe(true);
    for (const result of results) {
      expect(result.hint.revealed?.answer).toBe(result.correctAnswer);
      expect(result.hint.revealed?.evidenceSentenceIds.length ?? 0).toBeGreaterThan(0);
    }
    expect(await writeCounts(db, attemptId)).toEqual({ states: 5, revisions: 5, actions: 5 });

    const rejectAttempt = 'att-official-rejected';
    await insertAttempt(db, rejectAttempt, 'CET4-2025-12-1');
    const extra = await checkReadingPassage({
      db,
      attemptId: rejectAttempt,
      materialId: 'CET4-2025-12-1-C1',
      answers: { ...OFFICIAL_C1_ANSWERS, 'CET4-2025-12-1-51': 'A' },
      actionId: 'official-extra-action',
    });
    expect(extra.statusCode).toBe(400);
    expect(extra.body.error).toBe('ITEM_NOT_IN_ATTEMPT');
    expect(await writeCounts(db, rejectAttempt)).toEqual({ states: 0, revisions: 0, actions: 0 });

    const foreignMaterial = await checkReadingPassage({
      db,
      attemptId: rejectAttempt,
      materialId: 'CET4-2025-12-2-C1',
      answers: OFFICIAL_C1_ANSWERS,
      actionId: 'official-foreign-material-action',
    });
    expect(foreignMaterial.statusCode).toBe(400);
    expect(foreignMaterial.body.error).toBe('CROSS_MATERIAL_MISMATCH');
    expect(await writeCounts(db, rejectAttempt)).toEqual({ states: 0, revisions: 0, actions: 0 });

    await db.execute(`UPDATE items
       SET transcription_state = 'blocked', item_publishable = 0
       WHERE paper_id = 'CET4-2025-12-1' AND section_material_id = 'CET4-2025-12-1-C1'`);
    const blockedAttempt = 'att-official-blocked';
    await insertAttempt(db, blockedAttempt, 'CET4-2025-12-1');
    const blocked = await checkReadingPassage({
      db,
      attemptId: blockedAttempt,
      materialId: 'CET4-2025-12-1-C1',
      answers: OFFICIAL_C1_ANSWERS,
      actionId: 'official-blocked-action',
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.body.error).toBe('MATERIAL_NOT_PUBLISHABLE');
    expect(await writeCounts(db, blockedAttempt)).toEqual({ states: 0, revisions: 0, actions: 0 });
  }));

  it('runs the 4-step CET4 careful-reading flow on an official item with safe L3 paraphrases and L4 draft check reuse', () => runAsUser(DEFAULT_USER_ID, async () => {
    await prepareOfficialPaper(db);
    const attemptId = 'att-official-hint';
    const itemId = 'CET4-2025-12-1-46';
    await insertAttempt(db, attemptId, 'CET4-2025-12-1');
    const fixture = await loadOfficialReadingMaterial(db, 'CET4-2025-12-1', itemId);
    expect(fixture).not.toBeNull();
    const question = fixture!.questions.find((q) => q.itemId === itemId);
    expect(question).toBeDefined();
    expect(question!.type).toBe('cet_reading');
    const evidenceSentences = fixture!.paragraphs
      .flatMap((paragraph) => paragraph.sentences)
      .filter((sentence) => question!.evidenceSentenceIds.includes(sentence.id))
      .map((sentence) => sentence.text);

    const now = new Date().toISOString();
    await db.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, draft_answer, updated_at)
       VALUES ($1, $2, $3, $4)`, [attemptId, itemId, 'C', now]);

    const h1 = await advanceReadingHint({
      db,
      attemptId,
      itemId,
      expectedLevel: 0,
      actionId: 'official-hint-1',
    });
    expect(h1.statusCode).toBe(200);
    expect(h1.body.currentLevel).toBe(1);
    const hint1 = h1.body.hint as TrimmedHintView;
    expect(hint1.maxHintLevel).toBe(4);
    expect(hint1.stemKeywords).toHaveLength(question!.keywords.length);
    expect(hint1.paraphrases).toBeUndefined();
    expect(hint1.revealed).toBeUndefined();
    expect(h1.body.checkResult).toBeUndefined();

    const h2 = await advanceReadingHint({
      db,
      attemptId,
      itemId,
      expectedLevel: 1,
      actionId: 'official-hint-2',
    });
    expect(h2.statusCode).toBe(200);
    expect(h2.body.currentLevel).toBe(2);
    const hint2 = h2.body.hint as TrimmedHintView;
    expect(hint2.passageMatches).toBeDefined();
    expect(hint2.paraphrases).toBeUndefined();
    expect(hint2.revealed).toBeUndefined();
    expect(h2.body.checkResult).toBeUndefined();

    const h3 = await advanceReadingHint({
      db,
      attemptId,
      itemId,
      expectedLevel: 2,
      actionId: 'official-hint-3',
    });
    expect(h3.statusCode).toBe(200);
    expect(h3.body.currentLevel).toBe(3);
    const hint3 = h3.body.hint as TrimmedHintView;
    expect(hint3.revealed).toBeUndefined();
    expect(h3.body.checkResult).toBeUndefined();
    expect(hint3.paraphrases?.length).toBeGreaterThan(0);
    const l3Json = JSON.stringify(hint3.paraphrases);
    expect(l3Json).not.toMatch(/(^|[^A-Za-z])[A-D](?![A-Za-z])/);
    expect(l3Json).not.toContain(question!.evidenceExcerpt);
    expect(l3Json).not.toContain(question!.evidenceLocationLabel);
    for (const sentenceId of question!.evidenceSentenceIds) {
      expect(l3Json).not.toContain(sentenceId);
    }
    for (const sentence of evidenceSentences) {
      expect(l3Json).not.toContain(sentence);
    }
    const preRevealRow = await db.queryOne(`SELECT revealed_at FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, itemId]) as { revealed_at: string | null } | undefined;
    expect(preRevealRow?.revealed_at).toBeNull();

    const h4 = await advanceReadingHint({
      db,
      attemptId,
      itemId,
      expectedLevel: 3,
      actionId: 'official-hint-4',
    });
    expect(h4.statusCode).toBe(200);
    expect(h4.body.currentLevel).toBe(4);
    const hint4 = h4.body.hint as TrimmedHintView;
    expect(hint4.revealed).toMatchObject({
      answer: question!.answer,
      evidenceLocationLabel: question!.evidenceLocationLabel,
      evidenceSentenceIds: question!.evidenceSentenceIds,
      optionsAnalysis: question!.options,
    });
    expect(hint4.revealed?.reviewedExplanationZh).toBe(
      (await loadReadingGuidance(db, question!, fixture!.paperId, fixture!.paperVersion)).explanation,
    );
    expect(h4.body.checkResult).toMatchObject({
      attemptId,
      itemId,
      selectedAnswer: 'C',
      correctAnswer: question!.answer,
      isCorrect: false,
      firstAidType: 'revealed',
      countedAsIndependent: false,
      frozen: true,
    });

    const revisionCountBefore = await countRows(
      db,
      `SELECT COUNT(*) AS c FROM answer_revisions WHERE attempt_id = $1 AND item_id = $2`,
      attemptId,
      itemId,
    );
    const replay = await advanceReadingHint({
      db,
      attemptId,
      itemId,
      expectedLevel: 3,
      actionId: 'official-hint-4',
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.checkResult).toEqual(h4.body.checkResult);
    expect(
      await countRows(
        db,
        `SELECT COUNT(*) AS c FROM answer_revisions WHERE attempt_id = $1 AND item_id = $2`,
        attemptId,
        itemId,
      ),
    ).toBe(revisionCountBefore);

    const bulk = await checkReadingPassage({
      db,
      attemptId,
      materialId: fixture!.materialId,
      answers: OFFICIAL_C1_ANSWERS,
      actionId: 'official-hint-bulk',
    });
    expect(bulk.statusCode).toBe(200);
    const frozen46 = resultsOf(bulk.body).find((item) => item.itemId === itemId);
    expect(frozen46).toMatchObject({
      alreadyChecked: true,
      selectedAnswer: 'C',
      correctAnswer: question!.answer,
      isCorrect: false,
      frozen: true,
    });
  }));

  it('keeps the legacy 3-level flow for paragraph matching and CET6 reading while treating old CET4 level-3 reveals as level 4', () => {
    const matchQuestion = FIXTURE_PARAGRAPH_MATCH.questions[0];
    const matchView2 = buildReadingHintView(FIXTURE_PARAGRAPH_MATCH, matchQuestion, 2, false);
    expect(matchView2.maxHintLevel).toBe(3);
    expect(matchView2.paraphrases).toBeUndefined();
    expect(matchView2.revealed).toBeUndefined();
    const matchView3 = buildReadingHintView(FIXTURE_PARAGRAPH_MATCH, matchQuestion, 3, false);
    expect(matchView3.maxHintLevel).toBe(3);
    expect(matchView3.paraphrases).toBeUndefined();
    expect(matchView3.revealed?.answer).toBe(matchQuestion.answer);
    expect(
      resolveReadingHintLevel(FIXTURE_PARAGRAPH_MATCH, matchQuestion, {
        hint_level: 3,
        revealed_at: '2025-01-01T00:00:00.000Z',
      }),
    ).toBe(3);

    const cet6Fixture = { ...FIXTURE_CAREFUL_READING, exam: 'CET6' as const };
    const cet6Question = cet6Fixture.questions[0];
    const cet6View2 = buildReadingHintView(cet6Fixture, cet6Question, 2, false);
    expect(cet6View2.maxHintLevel).toBe(3);
    expect(cet6View2.paraphrases).toBeUndefined();
    expect(cet6View2.revealed).toBeUndefined();
    const cet6View3 = buildReadingHintView(cet6Fixture, cet6Question, 3, false);
    expect(cet6View3.revealed?.answer).toBe(cet6Question.answer);
    expect(cet6View3.paraphrases).toBeUndefined();
    expect(
      resolveReadingHintLevel(cet6Fixture, cet6Question, {
        hint_level: 3,
        revealed_at: '2025-01-01T00:00:00.000Z',
      }),
    ).toBe(3);

    const cet4Question = FIXTURE_CAREFUL_READING.questions[0];
    expect(
      resolveReadingHintLevel(FIXTURE_CAREFUL_READING, cet4Question, {
        hint_level: 3,
        revealed_at: null,
      }),
    ).toBe(3);
    expect(
      resolveReadingHintLevel(FIXTURE_CAREFUL_READING, cet4Question, {
        hint_level: 3,
        revealed_at: '2025-01-01T00:00:00.000Z',
      }),
    ).toBe(4);
    const legacyView = buildReadingHintView(
      FIXTURE_CAREFUL_READING,
      cet4Question,
      4,
      false,
    );
    expect(legacyView.maxHintLevel).toBe(4);
    expect(legacyView.revealed?.answer).toBe(cet4Question.answer);
  });
});
