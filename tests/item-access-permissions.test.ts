import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { createTestDb, DEFAULT_USER_ID, type DbClient } from '../server/db/database.js';
import {
  evaluateItemPermissions,
  initializePracticeScopeStates,
  resolveItemAccess,
  resolvePracticeScopeItems,
} from '../server/services/tutor/itemAccess.js';
import { validateTeachingScene } from '../server/services/tutor/teachingScene.js';
import {
  executeServerTool,
  listAllTools,
  type ToolExecContext,
} from '../server/services/tutor/tools.js';

const PAPER_ID = 'CET4-2025-12-1';
const SEGMENT_N1 = `${PAPER_ID}-SEG-N1`;
const SEGMENT_N2 = `${PAPER_ID}-SEG-N2`;
const ITEM_Q1 = `${PAPER_ID}-01`;
const ITEM_Q3 = `${PAPER_ID}-03`;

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

function makePageScene(itemId: string, paperId = PAPER_ID) {
  return {
    sceneId: `scene-page-${itemId}`,
    version: '1.1',
    target: { paperId, itemId },
    steps: [
      {
        stepNo: 1,
        title: '题干定位',
        narration: '先圈出题干关键词，再回到原文核对。',
        focusAnchor: { kind: 'ink_box', pageNo: 1, unit: 'line_100', x: 20, y: 20, w: 120, h: 20 },
        overlays: [],
      },
    ],
  };
}

function makeEvidenceScene(itemId: string, paperId = PAPER_ID) {
  return {
    sceneId: `scene-evidence-${itemId}`,
    version: '1.1',
    target: { paperId, itemId },
    steps: [
      {
        stepNo: 1,
        title: '证据与选项',
        narration: '定位答案依据。',
        overlays: [],
        card: { type: 'evidence_contrast', props: { quote: 'evidence excerpt' } },
      },
    ],
  };
}

function makeOptionScene(itemId: string, paperId = PAPER_ID) {
  return {
    sceneId: `scene-option-${itemId}`,
    version: '1.1',
    target: { paperId, itemId },
    steps: [
      {
        stepNo: 1,
        title: '标出选项',
        narration: '看这一项。',
        focusAnchor: { kind: 'option', itemId, optionKey: 'A' },
        overlays: [],
      },
    ],
  };
}

async function runItemDetail(
  db: DbClient,
  itemId: string,
  attemptId?: string,
): Promise<Record<string, unknown>> {
  const spec = listAllTools().find((tool) => tool.name === 'get_item_detail');
  expect(spec).toBeTruthy();
  const ctx: ToolExecContext = {
    db,
    env: {},
    userId: DEFAULT_USER_ID,
    runId: `run-detail-${itemId}-${attemptId ?? 'none'}`,
    sessionId: 'ses-detail-test',
    attemptId,
    clientContext: {},
  };
  const executed = await executeServerTool(spec!, { itemId }, ctx);
  if (!executed.ok) throw new Error(`get_item_detail failed: ${executed.error}`);
  return executed.result as Record<string, unknown>;
}

describe('R12 item access eight-dimensional permissions and exam review', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it('ignores empty legacy page-entry attempts and protects only an explicit scoped retry', async () => {
    const { app, db } = await setupApp();
    closers.push(() => app.close());
    const itemId = `${PAPER_ID}-46`;
    const start = async (offset: number, scoped = false) => {
      const res = await app.inject({
        method: 'POST', url: '/api/attempts',
        payload: { paperId: PAPER_ID, ...(scoped ? { scope: { itemId } } : {}) },
      });
      expect(res.statusCode).toBe(201);
      const id = res.json().attemptId as string;
      await db.execute('UPDATE attempts SET started_at_ms = $1 WHERE attempt_id = $2', [origin + offset, id]);
      return id;
    };
    const origin = Date.now() - 60_000;
    const practice = await start(0, true);
    await start(1000);
    await start(2000);
    const check = async (id: string, offset: number) => db.execute(
      'UPDATE attempt_item_states SET checked_at = $1 WHERE attempt_id = $2 AND item_id = $3',
      [new Date(origin + offset).toISOString(), id, itemId],
    );
    await check(practice, 3000);
    expect((await runItemDetail(db, itemId, practice)).answerUnlocked).toBe(true);
    expect((await resolveItemAccess(db, DEFAULT_USER_ID, itemId)).unlocked).toBe(true);
    await start(4000);
    expect((await runItemDetail(db, itemId, practice)).answerUnlocked).toBe(true);
    const retry = await start(5000, true);
    await check(practice, 6000);
    expect((await resolveItemAccess(db, DEFAULT_USER_ID, itemId)).unlocked).toBe(false);
    await check(retry, 7000);
    expect((await runItemDetail(db, itemId, retry)).answerUnlocked).toBe(true);
  });

  it('unlocks the checked listening segment immediately, keeps unchecked segments and same-paper other materials locked, and re-locks on scoped re-practice', async () => {
    const { db, app } = await setupApp();
    closers.push(() => app.close());

    const readingMaterial = await db.queryOne<{ material_id: string }>(
      `SELECT material_id FROM materials
        WHERE paper_id = $1 AND type = 'cet_reading'
        ORDER BY material_id ASC LIMIT 1`,
      [PAPER_ID],
    );
    expect(readingMaterial?.material_id).toBeTruthy();

    // Scope must belong to the paper; empty scope and foreign material are rejected.
    const emptyScope = await app.inject({
      method: 'POST',
      url: '/api/attempts',
      payload: { paperId: PAPER_ID, mode: 'practice', exam: 'CET4', scope: {} },
    });
    expect(emptyScope.statusCode).toBe(400);
    expect(emptyScope.json().error).toBe('EMPTY_PRACTICE_SCOPE');

    const foreignScope = await app.inject({
      method: 'POST',
      url: '/api/attempts',
      payload: { paperId: PAPER_ID, mode: 'practice', exam: 'CET4', scope: { materialId: 'foreign-material' } },
    });
    expect(foreignScope.statusCode).toBe(400);
    expect(foreignScope.json().error).toBe('SCOPE_NOT_IN_PAPER');

    // An unrelated active reading practice on the same paper must not lock listening items.
    const readingAttemptRes = await app.inject({
      method: 'POST',
      url: '/api/attempts',
      payload: {
        paperId: PAPER_ID,
        mode: 'practice',
        exam: 'CET4',
        scope: { materialId: readingMaterial!.material_id },
      },
    });
    expect(readingAttemptRes.statusCode).toBe(201);

    const listeningAttemptRes = await app.inject({
      method: 'POST',
      url: '/api/attempts',
      payload: {
        paperId: PAPER_ID,
        mode: 'practice',
        exam: 'CET4',
        scope: { segmentIds: [SEGMENT_N1, SEGMENT_N2] },
      },
    });
    expect(listeningAttemptRes.statusCode).toBe(201);
    const listeningAttemptId = listeningAttemptRes.json().attemptId as string;

    // Scoped initialization creates unchecked, unanswered rows with default version and no learning evidence.
    const initState = await db.queryOne<{
      hint_level: number;
      checked_at: string | null;
      draft_answer: string | null;
      version: number;
      is_correct: number | null;
    }>(
      `SELECT hint_level, checked_at, draft_answer, version, is_correct
         FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`,
      [listeningAttemptId, ITEM_Q1],
    );
    expect(initState).toEqual({
      hint_level: 0,
      checked_at: null,
      draft_answer: null,
      version: 1,
      is_correct: null,
    });
    const initialEvents = await db.query(`SELECT 1 FROM learning_events WHERE attempt_id = $1`, [listeningAttemptId]);
    expect(initialEvents).toHaveLength(0);

    // Unchecked listening item: audio locate/pageOps/hints allowed, subtitle/evidence/answer denied.
    const beforeCheck = await evaluateItemPermissions(db, DEFAULT_USER_ID, ITEM_Q1, {
      attemptId: listeningAttemptId,
    });
    expect(beforeCheck).toMatchObject({
      unlocked: false,
      reason: 'active_attempt_not_unlocked',
      permissions: {
        context: true,
        stem: true,
        pageOps: true,
        audio: true,
        subtitles: false,
        hints: true,
        evidence: false,
        answer: false,
      },
    });
    const q3Before = await evaluateItemPermissions(db, DEFAULT_USER_ID, ITEM_Q3, {
      attemptId: listeningAttemptId,
    });
    expect(q3Before.unlocked).toBe(false);
    expect(q3Before.permissions.audio).toBe(true);
    expect(q3Before.permissions.answer).toBe(false);

    const detailBefore = await runItemDetail(db, ITEM_Q1, listeningAttemptId);
    expect(detailBefore.answerUnlocked).toBe(false);
    expect(detailBefore).not.toHaveProperty('answerKey');
    expect(detailBefore).not.toHaveProperty('evidenceExcerpt');
    expect(detailBefore).not.toHaveProperty('evidenceCueIds');
    expect(detailBefore).not.toHaveProperty('spokenQuestion');
    expect(detailBefore.listeningTranscriptHidden).toBe(true);
    const cuesBefore = detailBefore.listeningCues as Array<Record<string, unknown>>;
    expect(cuesBefore.length).toBeGreaterThan(0);
    expect(cuesBefore[0]).toHaveProperty('cueId');
    expect(cuesBefore[0]).toHaveProperty('startMs');
    expect(cuesBefore[0]).not.toHaveProperty('text');

    // Subtitles are a separate capability: enabling them exposes transcript text but still no answer/evidence.
    const subtitles = await app.inject({
      method: 'POST',
      url: `/api/attempts/${listeningAttemptId}/segments/${encodeURIComponent(SEGMENT_N1)}/subtitles`,
      payload: {},
    });
    expect(subtitles.statusCode).toBe(200);
    const afterSubtitles = await evaluateItemPermissions(db, DEFAULT_USER_ID, ITEM_Q1, {
      attemptId: listeningAttemptId,
    });
    expect(afterSubtitles).toMatchObject({
      unlocked: false,
      reason: 'active_attempt_not_unlocked',
      permissions: { audio: true, subtitles: true, evidence: false, answer: false },
    });
    const detailWithSubtitles = await runItemDetail(db, ITEM_Q1, listeningAttemptId);
    expect(detailWithSubtitles).not.toHaveProperty('answerKey');
    expect(detailWithSubtitles).not.toHaveProperty('evidenceCueIds');
    expect(detailWithSubtitles).toHaveProperty('spokenQuestion');
    const subtitleCues = detailWithSubtitles.listeningCues as Array<Record<string, unknown>>;
    expect(subtitleCues.some((cue) => typeof cue.text === 'string' && cue.text.length > 0)).toBe(true);

    // Unchecked item allows only non-spoiler page scenes; evidence/option scenes are rejected.
    expect(await validateTeachingScene(db, DEFAULT_USER_ID, makePageScene(ITEM_Q1), {
      attemptId: listeningAttemptId,
    })).toMatchObject({ ok: true });
    expect(await validateTeachingScene(db, DEFAULT_USER_ID, makeEvidenceScene(ITEM_Q1), {
      attemptId: listeningAttemptId,
    })).toMatchObject({ ok: false, code: 'SCENE_ANSWER_LOCKED' });
    expect(await validateTeachingScene(db, DEFAULT_USER_ID, makeOptionScene(ITEM_Q1), {
      attemptId: listeningAttemptId,
    })).toMatchObject({ ok: false, code: 'SCENE_ANSWER_LOCKED' });

    // Checking segment N1 immediately unlocks its two items despite other active attempts.
    const check = await app.inject({
      method: 'POST',
      url: `/api/attempts/${listeningAttemptId}/segments/${encodeURIComponent(SEGMENT_N1)}/check`,
      payload: { actionId: 'r12-listening-scope-check' },
    });
    expect(check.statusCode).toBe(200);

    const afterCheck = await evaluateItemPermissions(db, DEFAULT_USER_ID, ITEM_Q1, {
      attemptId: listeningAttemptId,
    });
    expect(afterCheck).toMatchObject({
      unlocked: true,
      reason: 'unlocked_in_practice',
      permissions: {
        audio: true,
        subtitles: true,
        evidence: true,
        answer: true,
        hints: true,
        pageOps: true,
      },
    });
    // Segment N2 remains unchecked and locked, while its audio still locates.
    const q3After = await evaluateItemPermissions(db, DEFAULT_USER_ID, ITEM_Q3, {
      attemptId: listeningAttemptId,
    });
    expect(q3After).toMatchObject({
      unlocked: false,
      reason: 'active_attempt_not_unlocked',
      permissions: { audio: true, subtitles: false, evidence: false, answer: false },
    });
    expect(await validateTeachingScene(db, DEFAULT_USER_ID, makeEvidenceScene(ITEM_Q1), {
      attemptId: listeningAttemptId,
    })).toMatchObject({ ok: true });
    expect(await validateTeachingScene(db, DEFAULT_USER_ID, makeEvidenceScene(ITEM_Q3), {
      attemptId: listeningAttemptId,
    })).toMatchObject({ ok: false, code: 'SCENE_ANSWER_LOCKED' });

    const detailAfter = await runItemDetail(db, ITEM_Q1, listeningAttemptId);
    expect(detailAfter.answerUnlocked).toBe(true);
    expect(detailAfter).toHaveProperty('answerKey');
    expect(detailAfter).toHaveProperty('evidenceCueIds');
    const cuesAfter = detailAfter.listeningCues as Array<Record<string, unknown>>;
    expect(cuesAfter.some((cue) => typeof cue.text === 'string' && cue.text.length > 0)).toBe(true);

    // Re-practice the same segment with a brand-new scoped attempt (no answer/history rows touched):
    // covered items re-lock immediately and history folds because reason is active_attempt_not_unlocked.
    const restartRes = await app.inject({
      method: 'POST',
      url: '/api/attempts',
      payload: {
        paperId: PAPER_ID,
        mode: 'practice',
        exam: 'CET4',
        scope: { segmentIds: [SEGMENT_N1] },
      },
    });
    expect(restartRes.statusCode).toBe(201);
    const restartAttemptId = restartRes.json().attemptId as string;

    const afterRestart = await evaluateItemPermissions(db, DEFAULT_USER_ID, ITEM_Q1, {
      attemptId: restartAttemptId,
    });
    expect(afterRestart).toMatchObject({
      unlocked: false,
      reason: 'active_attempt_not_unlocked',
      permissions: { audio: true, subtitles: false, evidence: false, answer: false },
    });
    expect(await resolveItemAccess(db, DEFAULT_USER_ID, ITEM_Q1)).toEqual({
      unlocked: false,
      reason: 'active_attempt_not_unlocked',
    });
    const detailRestart = await runItemDetail(db, ITEM_Q1, restartAttemptId);
    expect(detailRestart).not.toHaveProperty('answerKey');
    expect(detailRestart).not.toHaveProperty('evidenceCueIds');
    expect(detailRestart).not.toHaveProperty('spokenQuestion');
  });

  it('globally locks during an in-progress exam, unlocks review only by the submitted exam paper, and protects cross-paper re-practice history', async () => {
    const { db, app } = await setupApp();
    closers.push(() => app.close());

    const paperRow = await db.queryOne<{ current_paper_version: string }>(
      `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
      [PAPER_ID],
    );
    expect(paperRow?.current_paper_version).toBeTruthy();
    const itemRow = await db.queryOne<{ canonical_item_id: string | null; segment_id: string }>(
      `SELECT canonical_item_id, segment_id FROM items WHERE item_id = $1`,
      [ITEM_Q1],
    );
    expect(itemRow?.segment_id).toBeTruthy();

    const otherPaperId = 'CET4-2025-12-1-LOCK-OTHER';
    const otherMaterialId = 'mat-lock-other';
    const otherItemId = 'CET4-2025-12-1-LOCK-OTHER-01';
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO papers
         (paper_id, exam_year, actual_exam_date, exam, source_index, current_paper_version, created_at, updated_at)
       VALUES ($1, 2025, '2025-12-13', 'CET4', 'lock-other', 'other-v1', $2, $2)`,
      [otherPaperId, nowIso],
    );
    await db.execute(
      `INSERT INTO materials (material_id, paper_id, type, template, review_state, updated_at)
       VALUES ($1, $2, 'listen_news', 'listening', 'reviewed', $3)`,
      [otherMaterialId, otherPaperId, nowIso],
    );
    await db.execute(
      `INSERT INTO items
         (item_id, paper_id, paper_order, printed_no, section_material_id, canonical_item_id, type,
          transcription_state, key_state, evidence_state, updated_at)
       VALUES ($1, $2, 1, 1, $3, $4, 'listen_news', 'reviewed', 'reviewed', 'reviewed', $5)`,
      [otherItemId, otherPaperId, otherMaterialId, itemRow!.canonical_item_id ?? ITEM_Q1, nowIso],
    );

    const writingItem = await db.queryOne<{ item_id: string }>(
      `SELECT item_id FROM items WHERE paper_id = $1 AND type = 'cet_essay' ORDER BY paper_order LIMIT 1`,
      [PAPER_ID],
    );
    const translationItem = await db.queryOne<{ item_id: string }>(
      `SELECT item_id FROM items WHERE paper_id = $1 AND type = 'zh_en' ORDER BY paper_order LIMIT 1`,
      [PAPER_ID],
    );
    expect(writingItem?.item_id).toBeTruthy();
    expect(translationItem?.item_id).toBeTruthy();

    // Prompt fields for writing/translation are visible before unlock; answers/evidence are not.
    const writingDetail = await runItemDetail(db, writingItem!.item_id);
    expect(String(writingDetail.promptText ?? '')).not.toBe('');
    expect(Array.isArray(writingDetail.requiredPoints)).toBe(true);
    expect(writingDetail).not.toHaveProperty('answerKey');
    expect(writingDetail).not.toHaveProperty('evidenceExcerpt');
    const translationDetail = await runItemDetail(db, translationItem!.item_id);
    expect(String(translationDetail.promptText ?? '')).not.toBe('');
    expect(translationDetail).not.toHaveProperty('answerKey');

    const examAttemptId = 'att-r12-exam-submit-review';
    const examStartedAt = Date.now() - 60_000;
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ($1, $2, $3, $4, 'CET4', 'exam', 'in_progress', $5, $6)`,
      [examAttemptId, DEFAULT_USER_ID, PAPER_ID, paperRow!.current_paper_version, examStartedAt, nowIso],
    );

    // Matrix row 9: in-progress exam locks every item and every paper on every device.
    for (const itemId of [ITEM_Q1, ITEM_Q3, otherItemId]) {
      const locked = await evaluateItemPermissions(db, DEFAULT_USER_ID, itemId);
      expect(locked.unlocked).toBe(false);
      expect(locked.reason).toBe('exam_in_progress');
      expect(Object.values(locked.permissions).every((value) => value === false)).toBe(true);
    }
    expect(await validateTeachingScene(db, DEFAULT_USER_ID, makePageScene(ITEM_Q1))).toMatchObject({
      ok: false,
      code: 'SCENE_ANSWER_LOCKED',
    });

    // Submit only that exam record.
    const submittedAt = new Date(Date.now() - 10_000).toISOString();
    await db.execute(
      `UPDATE attempts SET status = 'submitted', submitted_at = $2 WHERE attempt_id = $1`,
      [examAttemptId, submittedAt],
    );

    for (const itemId of [ITEM_Q1, ITEM_Q3, writingItem!.item_id, translationItem!.item_id]) {
      const reviewed = await evaluateItemPermissions(db, DEFAULT_USER_ID, itemId);
      expect(reviewed.unlocked).toBe(true);
      expect(reviewed.reason).toBe('unlocked_in_submitted_exam');
      expect(reviewed.examAttemptId).toBe(examAttemptId);
      expect(reviewed.permissions).toMatchObject({
        context: true,
        stem: true,
        pageOps: true,
        subtitles: true,
        hints: true,
        evidence: true,
        answer: true,
      });
    }
    expect(await validateTeachingScene(db, DEFAULT_USER_ID, makeEvidenceScene(ITEM_Q1))).toMatchObject({ ok: true });
    expect(await validateTeachingScene(db, DEFAULT_USER_ID, makeOptionScene(ITEM_Q1))).toMatchObject({ ok: true });

    // Another paper sharing the same canonical item is NOT unlocked by this exam record.
    const otherAfterSubmit = await evaluateItemPermissions(db, DEFAULT_USER_ID, otherItemId);
    expect(otherAfterSubmit.unlocked).toBe(false);
    expect(otherAfterSubmit.reason).toBe('not_yet_unlocked');
    expect(otherAfterSubmit.permissions.answer).toBe(false);

    // Submitted exam review detail returns full transcript/answer/evidence for that paper.
    const listeningReview = await runItemDetail(db, ITEM_Q1, examAttemptId);
    expect(listeningReview.answerUnlocked).toBe(true);
    expect(listeningReview).toHaveProperty('answerKey');
    expect(listeningReview).toHaveProperty('spokenQuestion');
    const reviewCues = listeningReview.listeningCues as Array<Record<string, unknown>>;
    expect(reviewCues.some((cue) => typeof cue.text === 'string' && cue.text.length > 0)).toBe(true);

    // Cross-paper re-practice (newer than exam submission) re-locks the shared canonical item and its history.
    const restartPaperAttemptId = 'att-r12-other-paper-restart';
    const restartStartedAt = Date.now();
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ($1, $2, $3, 'other-v1', 'CET4', 'practice', 'in_progress', $4, $5)`,
      [restartPaperAttemptId, DEFAULT_USER_ID, otherPaperId, restartStartedAt, new Date(restartStartedAt).toISOString()],
    );
    await initializePracticeScopeStates(db, restartPaperAttemptId, [otherItemId], new Date(restartStartedAt).toISOString());
    // direct helper path is equivalent to POST /api/attempts scope for this cross-paper row.
    const scopeResolved = await resolvePracticeScopeItems(db, otherPaperId, { itemId: otherItemId });
    expect(scopeResolved).toEqual({ ok: true, itemIds: [otherItemId] });

    const relocked = await evaluateItemPermissions(db, DEFAULT_USER_ID, ITEM_Q1);
    expect(relocked.unlocked).toBe(false);
    expect(relocked.reason).toBe('active_attempt_not_unlocked');
    expect(await resolveItemAccess(db, DEFAULT_USER_ID, ITEM_Q1)).toEqual({
      unlocked: false,
      reason: 'active_attempt_not_unlocked',
    });
    // A different, non-canonical paper item remains reviewable from the submitted exam.
    const readingItem = await db.queryOne<{ item_id: string }>(
      `SELECT item_id FROM items WHERE paper_id = $1 AND type = 'cet_reading' ORDER BY paper_order LIMIT 1`,
      [PAPER_ID],
    );
    const readingNotRelocked = await evaluateItemPermissions(db, DEFAULT_USER_ID, readingItem!.item_id);
    expect(readingNotRelocked.unlocked).toBe(true);

    // Explicitly opening that submitted exam record still grants its own review.
    const explicitReview = await evaluateItemPermissions(db, DEFAULT_USER_ID, ITEM_Q1, {
      attemptId: examAttemptId,
    });
    expect(explicitReview.unlocked).toBe(true);
    expect(explicitReview.reason).toBe('unlocked_in_submitted_exam');
  });
  it('returns the learner’s real answered and checked state to AI tools', async () => {
    const { app, db } = await setupApp();
    closers.push(() => app.close());
    const itemId = `${PAPER_ID}-46`;
    const res = await app.inject({
      method: 'POST', url: '/api/attempts',
      payload: { paperId: PAPER_ID, scope: { itemId } },
    });
    expect(res.statusCode).toBe(201);
    const attemptId = res.json().attemptId as string;
    await db.execute(
      `UPDATE attempt_item_states
          SET draft_answer = 'B', hint_level = 2, checked_at = $3, is_correct = 0
        WHERE attempt_id = $1 AND item_id = $2`,
      [attemptId, itemId, new Date().toISOString()],
    );
    const detail = await runItemDetail(db, itemId, attemptId);
    expect(detail.userState).toMatchObject({
      attemptId, itemId, answered: true, draftAnswer: 'B', checked: true,
      isCorrect: false, hintLevel: 2, state: 'checked_wrong',
    });
    const stateSpec = listAllTools().find((tool) => tool.name === 'get_current_learning_state')!;
    const executed = await executeServerTool(stateSpec, {}, {
      db, env: {}, userId: DEFAULT_USER_ID, runId: 'run-state', sessionId: 'ses-state',
      attemptId, clientContext: { itemId },
    });
    expect(executed.ok).toBe(true);
    if (!executed.ok) throw new Error(executed.error);
    expect(executed.result).toMatchObject({
      attemptId,
      currentItemState: { itemId, answered: true, draftAnswer: 'B', checked: true, state: 'checked_wrong' },
    });
    const recent = (executed.result as { recentItemStates: Array<Record<string, unknown>> }).recentItemStates;
    expect(recent.find((row) => row.itemId === itemId)).toMatchObject({
      draftAnswer: 'B', checked: true, isCorrect: false, state: 'checked_wrong',
    });
  });

});
