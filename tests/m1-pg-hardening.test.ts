import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { createTestDb, type DbClient } from '../server/db/database.js';
import { rateStudyWord } from '../server/services/vocabStudy.js';
import { initializePracticeScopeStates } from '../server/services/tutor/itemAccess.js';
import { evaluateSubjectiveDraft } from '../server/services/ai/subjectiveGrader.js';
import { notifyExamStarted } from '../server/services/tutor/examLock.js';

describe('M1 PG hardening (RBAC owner guard & concurrent first-time vocab rating)', () => {
  let db: DbClient | undefined;
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await db?.close();
    db = undefined;
  });

  it('blocks self-registered non-owner users from workbench/admin endpoints while allowing owner', async () => {
    db = await createTestDb();
    app = await buildApp({
      db,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        INKPREP_PAIRING_CODE: 'owner-pair-code-1',
        INKPREP_OWNER_USER_ID: 'local-learner-1',
      },
      autoImportManifest: false,
    });
    await app.ready();

    // Self-register a normal learner account
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        username: 'normal_learner',
        password: 'password123',
      },
    });
    expect(reg.statusCode).toBe(201);
    const cookie = String(reg.headers['set-cookie'] ?? '').split(';')[0];

    const status = await app.inject({
      method: 'GET',
      url: '/api/auth/status',
      headers: { cookie },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json().isOwner).toBe(false);

    const wbSummary = await app.inject({
      method: 'GET',
      url: '/api/workbench/summary',
      headers: { cookie },
    });
    expect(wbSummary.statusCode).toBe(403);
    expect(wbSummary.json().error).toBe('OWNER_REQUIRED');

    const wbImport = await app.inject({
      method: 'POST',
      url: '/api/imports',
      headers: { cookie },
      payload: {},
    });
    expect(wbImport.statusCode).toBe(403);
    expect(wbImport.json().error).toBe('OWNER_REQUIRED');

    // Pair as owner device
    const pair = await app.inject({
      method: 'POST',
      url: '/api/auth/pair',
      payload: { code: 'owner-pair-code-1' },
    });
    expect(pair.statusCode).toBe(200);
    const ownerCookie = String(pair.headers['set-cookie'] ?? '').split(';')[0];

    const ownerStatus = await app.inject({
      method: 'GET',
      url: '/api/auth/status',
      headers: { cookie: ownerCookie },
    });
    expect(ownerStatus.statusCode).toBe(200);
    expect(ownerStatus.json().isOwner).toBe(true);

    const ownerWb = await app.inject({
      method: 'GET',
      url: '/api/workbench/summary',
      headers: { cookie: ownerCookie },
    });
    expect(ownerWb.statusCode).toBe(200);
  });

  it('serializes concurrent first-time ratings for a brand-new lemma without losing updates or double-counting new_count', async () => {
    db = await createTestDb();
    const userId = 'local-learner-1';

    const [r1, r2] = await Promise.all([
      rateStudyWord(db, userId, { lemma: 'abandon', rating: 'known' }),
      rateStudyWord(db, userId, { lemma: 'abandon', rating: 'again' }),
    ]);

    const reviewCounts = [r1.reviewCount, r2.reviewCount].sort((a, b) => a - b);
    expect(reviewCounts).toEqual([1, 2]);

    const row = await db.queryOne<{ review_count: number }>(
      `SELECT review_count FROM vocab_word_progress WHERE user_id = $1 AND lemma = 'abandon'`,
      [userId],
    );
    expect(Number(row?.review_count)).toBe(2);

    const logRow = await db.queryOne<{ new_count: number; review_count: number }>(
      `SELECT SUM(new_count)::int AS new_count, SUM(review_count)::int AS review_count
         FROM vocab_daily_logs WHERE user_id = $1`,
      [userId],
    );
    expect(Number(logRow?.new_count)).toBe(1);
    expect(Number(logRow?.review_count)).toBe(1);

    // Idempotent replay with the same actionId must not advance review_count again.
    const firstIdem = await rateStudyWord(db, userId, {
      lemma: 'abandon',
      rating: 'known',
      actionId: 'idem-rate-1',
    });
    const replayIdem = await rateStudyWord(db, userId, {
      lemma: 'abandon',
      rating: 'again',
      actionId: 'idem-rate-1',
    });
    expect(replayIdem.reviewCount).toBe(firstIdem.reviewCount);
    expect(replayIdem.effectiveRating).toBe(firstIdem.effectiveRating);
  });

  it('withholds listening evidence context on unchecked unsure-only items in /api/mobile/mistakes', async () => {
    db = await createTestDb();
    app = await buildApp({ db });
    await app.ready();

    const nowIso = new Date().toISOString();
    const paperId = 'CET4-2025-12-1';
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-unsure-listen', 'local-learner-1', $1, 'v1', 'CET4', 'practice', 'in_progress', $2, $3)`,
      [paperId, Date.now(), nowIso],
    );
    await db.execute(
      `INSERT INTO attempt_item_states
         (attempt_id, item_id, confidence, updated_at)
       VALUES ('att-unsure-listen', $1, 'unsure', $2)`,
      [`${paperId}-01`, nowIso],
    );

    const res = await app.inject({ url: '/api/mobile/mistakes' });
    expect(res.statusCode).toBe(200);
    const items = res.json<{
      items: Array<{
        itemId: string;
        context: string;
        unsure: boolean;
        source?: { segmentId?: string };
        capabilities?: { aiExplain: boolean; aiHint: boolean };
      }>;
    }>().items;
    const item = items.find((i) => i.itemId === `${paperId}-01`);
    expect(item).toBeTruthy();
    expect(item?.unsure).toBe(true);
    expect(item?.context).toBe('');
    expect(item?.source?.segmentId).toBeTruthy();
    expect(item?.capabilities?.aiExplain).toBe(false);
    expect(item?.capabilities?.aiHint).toBe(true);
  });

  it('re-locks listening evidence and mistake check when a past wrong item is actively re-practiced under R12', async () => {
    db = await createTestDb();
    app = await buildApp({ db });
    await app.ready();

    const paperId = 'CET4-2025-12-1';
    const itemId = `${paperId}-01`;
    const paperRow = await db.queryOne<{ current_paper_version: string }>(
      `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
      [paperId],
    );
    const paperVersion = paperRow!.current_paper_version;
    const t1 = Date.now() - 60_000;
    const t1Iso = new Date(t1).toISOString();

    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-old-wrong', 'local-learner-1', $1, $2, 'CET4', 'practice', 'in_progress', $3, $4)`,
      [paperId, paperVersion, t1, t1Iso],
    );
    await db.execute(
      `INSERT INTO attempt_item_states
         (attempt_id, item_id, is_correct, confidence, checked_at, updated_at)
       VALUES ('att-old-wrong', $1, 0, 'sure', $2, $2)`,
      [itemId, t1Iso],
    );

    const beforeRes = await app.inject({ url: '/api/mobile/mistakes' });
    expect(beforeRes.statusCode).toBe(200);
    const beforeItem = beforeRes.json<{ items: Array<{ itemId: string; context: string; capabilities?: { aiExplain: boolean } }> }>().items.find((i) => i.itemId === itemId);
    expect(beforeItem?.context.length).toBeGreaterThan(0);
    expect(beforeItem?.capabilities?.aiExplain).toBe(true);

    const checkBefore = await app.inject({
      method: 'POST',
      url: `/api/mobile/mistakes/${encodeURIComponent(itemId)}/check`,
      payload: { answer: 'A' },
    });
    expect(checkBefore.statusCode).toBe(200);

    // Now start a fresh scoped practice attempt covering the same item (R12 re-lock).
    const t2 = Date.now();
    const t2Iso = new Date(t2).toISOString();
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-repractice', 'local-learner-1', $1, $2, 'CET4', 'practice', 'in_progress', $3, $4)`,
      [paperId, paperVersion, t2, t2Iso],
    );
    await initializePracticeScopeStates(db, 'att-repractice', [itemId], t2Iso);

    const lockedRes = await app.inject({ url: '/api/mobile/mistakes' });
    expect(lockedRes.statusCode).toBe(200);
    const lockedItem = lockedRes.json<{ items: Array<{ itemId: string; stem: string; context: string; capabilities?: { aiExplain: boolean; aiHint: boolean; intensive: boolean } }> }>().items.find((i) => i.itemId === itemId);
    expect(lockedItem).toBeTruthy();
    expect(lockedItem?.context).toBe('');
    expect(lockedItem?.stem).toBe('第 1 题');
    expect(lockedItem?.capabilities?.aiExplain).toBe(false);
    expect(lockedItem?.capabilities?.aiHint).toBe(true);
    expect(lockedItem?.capabilities?.intensive).toBe(false);

    const checkLocked = await app.inject({
      method: 'POST',
      url: `/api/mobile/mistakes/${encodeURIComponent(itemId)}/check`,
      payload: { answer: 'A' },
    });
    expect(checkLocked.statusCode).toBe(403);
    expect(checkLocked.json<{ error: string }>().error).toBe('ITEM_ANSWER_LOCKED');
  });

  it('serves unified deduplicated due queue on mobile /words matching /api/mobile/today dueCount', async () => {
    db = await createTestDb();
    app = await buildApp({ db });
    await app.ready();

    const userId = 'local-learner-1';
    const paperId = 'CET4-2025-12-1';
    const pastIso = new Date(Date.now() - 3600_000).toISOString();
    const futureIso = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const nowIso = new Date().toISOString();

    // 1 due saved word (abandon) + 1 future saved word (benefit)
    await db.execute(
      `INSERT INTO vocab_entries (vocab_id, user_id, lemma, sense_key, phonetic, pos, meaning_zh, status, created_at, updated_at)
       VALUES
         ('voc-c1-1', $1, 'abandon', 'abandon.1', '/əˈbændən/', 'v.', '放弃', 'active', $2, $2),
         ('voc-c1-2', $1, 'benefit', 'benefit.1', '/ˈbenɪfɪt/', 'n.', '益处', 'active', $2, $2)`,
      [userId, nowIso],
    );
    await db.execute(
      `INSERT INTO vocab_contexts (context_id, vocab_id, surface_form, sentence, paper_id, item_id, created_at)
       VALUES
         ('ctx-c1-1', 'voc-c1-1', 'abandon', 'Do not abandon your goal.', $1, $2, $3),
         ('ctx-c1-2', 'voc-c1-2', 'benefit', 'Reading has clear benefit.', $1, $2, $3)`,
      [paperId, `${paperId}-46`, nowIso],
    );
    // Progress rows: abandon (overlapping due), benefit (future), accomplish (wordbook-only due)
    await db.execute(
      `INSERT INTO vocab_word_progress
         (user_id, lemma, book_id, stage, ease_factor, interval_days, repetitions, lapse_count, review_count, mastery_status, next_review_at, updated_at)
       VALUES
         ($1, 'abandon', 'cet4_core_high_freq', 1, 2.5, 1, 1, 0, 1, 'reviewing', $2, $4),
         ($1, 'benefit', 'cet4_core_high_freq', 2, 2.5, 4, 2, 0, 2, 'reviewing', $3, $4),
         ($1, 'accomplish', 'cet4_core_high_freq', 1, 2.5, 1, 1, 0, 1, 'reviewing', $2, $4)`,
      [userId, pastIso, futureIso, nowIso],
    );

    const today1 = (await app.inject({ url: '/api/mobile/today' })).json<{ dueCount: number }>();
    const words1 = (await app.inject({ url: '/api/mobile/words' })).json<{
      words: Array<{ vocabId: string; word: string; dueAtMs: number }>;
    }>().words;
    const dueWords1 = words1.filter((w) => w.dueAtMs <= Date.now());
    expect(today1.dueCount).toBe(2);
    expect(dueWords1).toHaveLength(2);
    expect(dueWords1.map((w) => w.word).sort()).toEqual(['abandon', 'accomplish']);
    expect(dueWords1.find((w) => w.word === 'accomplish')?.vocabId).toBe('study:accomplish');

    // Rate the study-book-only card through mobile endpoint + verify idempotency.
    const rate1 = await app.inject({
      method: 'POST',
      url: '/api/mobile/words/study%3Aaccomplish/rate',
      payload: { rating: 'known', actionId: 'c1-study-rate-1' },
    });
    expect(rate1.statusCode).toBe(200);
    const replay = await app.inject({
      method: 'POST',
      url: '/api/mobile/words/study%3Aaccomplish/rate',
      payload: { rating: 'again', actionId: 'c1-study-rate-1' },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(rate1.json());

    const today2 = (await app.inject({ url: '/api/mobile/today' })).json<{ dueCount: number }>();
    const words2 = (await app.inject({ url: '/api/mobile/words' })).json<{
      words: Array<{ vocabId: string; word: string; dueAtMs: number }>;
    }>().words;
    expect(today2.dueCount).toBe(1);
    expect(words2.filter((w) => w.dueAtMs <= Date.now())).toHaveLength(1);
  });

  it('aggregates real CET-4 paper progress while ignoring bare scoped-init rows and deduplicating retries', async () => {
    db = await createTestDb();
    app = await buildApp({ db });
    await app.ready();

    const paperId = 'CET4-2025-12-1';
    const paperRow = await db.queryOne<{ current_paper_version: string }>(
      `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
      [paperId],
    );
    const paperVersion = paperRow!.current_paper_version;
    const t1 = Date.now() - 120_000;
    const t2 = Date.now() - 60_000;
    const t1Iso = new Date(t1).toISOString();
    const t2Iso = new Date(t2).toISOString();

    // Attempt 1: scoped init on 3 items, but only 2 actually answered (one wrong, one right)
    await db.execute(
      `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-prog-1', 'local-learner-1', $1, $2, 'CET4', 'practice', 'in_progress', $3, $4)`,
      [paperId, paperVersion, t1, t1Iso],
    );
    await initializePracticeScopeStates(db, 'att-prog-1', [`${paperId}-46`, `${paperId}-47`, `${paperId}-48`], t1Iso);
    await db.execute(
      `UPDATE attempt_item_states SET draft_answer = 'A', checked_at = $2, is_correct = 1, updated_at = $2
        WHERE attempt_id = 'att-prog-1' AND item_id = $1`,
      [`${paperId}-46`, t1Iso],
    );
    await db.execute(
      `UPDATE attempt_item_states SET draft_answer = 'B', checked_at = $2, is_correct = 0, updated_at = $2
        WHERE attempt_id = 'att-prog-1' AND item_id = $1`,
      [`${paperId}-47`, t2Iso],
    );

    // Attempt 2: repeat item 46 -> must NOT inflate answeredItems beyond 2
    await db.execute(
      `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-prog-2', 'local-learner-1', $1, $2, 'CET4', 'practice', 'in_progress', $3, $4)`,
      [paperId, paperVersion, t2, t2Iso],
    );
    await db.execute(
      `INSERT INTO attempt_item_states (attempt_id, item_id, draft_answer, checked_at, is_correct, updated_at)
       VALUES ('att-prog-2', $1, 'A', $2, 1, $2)`,
      [`${paperId}-46`, t1Iso],
    );

    const res = await app.inject({ url: '/api/learning/paper-progress' });
    expect(res.statusCode).toBe(200);
    const papers = res.json<{
      papers: Array<{
        paperId: string;
        totalItems: number;
        answeredItems: number;
        mistakeCount: number;
        status: string;
        lastActivity: { itemId: string; printedNo: number | null; materialId: string | null } | null;
      }>;
    }>().papers;
    const target = papers.find((p) => p.paperId === paperId);
    expect(target).toBeTruthy();
    expect(target!.totalItems).toBeGreaterThan(2);
    expect(target!.answeredItems).toBe(2);
    expect(target!.mistakeCount).toBe(1);
    expect(target!.status).toBe('in_progress');
    expect(target!.lastActivity?.itemId).toBe(`${paperId}-47`);
    expect(target!.lastActivity?.printedNo).toBe(47);
    expect(target!.lastActivity?.materialId).toBeTruthy();
  });

  it('routes CET-4 writing/translation grading through unified modelTransport with clean fallback and exam lock', async () => {
    db = await createTestDb();
    app = await buildApp({ db });
    await app.ready();

    const paperId = 'CET4-2025-12-1';
    const essayRow = await db.queryOne<{ item_id: string; paper_version: string }>(
      `SELECT i.item_id, p.current_paper_version AS paper_version
         FROM items i
         JOIN papers p ON p.paper_id = i.paper_id
        WHERE i.paper_id = $1 AND i.type = 'cet_essay'
        LIMIT 1`,
      [paperId],
    );
    expect(essayRow).toBeTruthy();
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-write-c3', 'local-learner-1', $1, $2, 'CET4', 'practice', 'in_progress', $3, $4)`,
      [paperId, essayRow!.paper_version, Date.now(), nowIso],
    );

    const enabledEnv: NodeJS.ProcessEnv = {
      ...process.env,
      INKPREP_AI_PROVIDER: 'local',
      INKPREP_AI_ENABLED: '1',
      INKPREP_AI_BASE_URL: 'http://127.0.0.1:11434/v1',
      INKPREP_AI_MODEL: 'qwen3-8b',
      INKPREP_AI_RESIDENT_MODELS: 'qwen3-8b',
    };

    const capturedPrompts: string[] = [];
    const first = await evaluateSubjectiveDraft({
      db,
      attemptId: 'att-write-c3',
      mode: 'practice',
      itemId: essayRow!.item_id,
      questionType: 'cet_essay',
      requestId: 'c3-write-req-1',
      draftStage: 'first',
      confirmedText: 'I suggest organizing an English drama club to enrich campus life and help students practice speaking.',
      env: enabledEnv,
      modelTransport: async (step) => {
        capturedPrompts.push(String(step.messages[0]?.content ?? ''));
        return {
          text: JSON.stringify({
            requirementsAlignment: [
              { requirementId: 'task_1', label: '提出活动建议', status: 'covered', note: '已明确提出英语戏剧社建议。' },
            ],
            topIssues: [
              {
                originalSentence: 'I suggest organizing an English drama club to enrich campus life.',
                minimalEdit: 'I propose launching a weekly English drama club to enrich students’ campus life.',
                reasonZh: '补充频率与对象细节，四级作文内容更具体。',
              },
            ],
            secondDraftGoal: '二稿请补充两段具体论证并满足 120 词要求。',
          }),
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 120, outputTokens: 90, totalTokens: 210 },
        };
      },
    });
    expect(first.aiStatus).toBe('verified_llm');
    expect(first.fallbackReason).toBeUndefined();
    expect(first.topIssues[0]?.minimalEdit).toContain('weekly English drama club');

    // Second draft receives frozen first draft context and gracefully falls back if model errors.
    const second = await evaluateSubjectiveDraft({
      db,
      attemptId: 'att-write-c3',
      mode: 'practice',
      itemId: essayRow!.item_id,
      questionType: 'cet_essay',
      requestId: 'c3-write-req-2',
      draftStage: 'second',
      confirmedText: 'I propose launching a weekly English drama club to enrich students campus life and help students relax after class.',
      env: enabledEnv,
      modelTransport: async (step) => {
        capturedPrompts.push(String(step.messages[0]?.content ?? ''));
        throw new Error('upstream provider error');
      },
    });
    expect(second.aiStatus).toBe('fallback_unverified');
    expect(second.fallbackReason).toBe('provider_error');
    expect(capturedPrompts[1]).toContain('<first_draft>');

    // Live exam on the same user blocks subjective AI grading globally.
    await db.execute(
      `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-exam-block-c3', 'local-learner-1', $1, $2, 'CET4', 'exam', 'in_progress', $3, $4)`,
      [paperId, essayRow!.paper_version, Date.now(), nowIso],
    );
    await expect(
      evaluateSubjectiveDraft({
        db,
        attemptId: 'att-write-c3',
        mode: 'practice',
        itemId: essayRow!.item_id,
        questionType: 'cet_essay',
        requestId: 'c3-write-req-3',
        draftStage: 'second',
        confirmedText: 'Another revision during exam.',
        env: enabledEnv,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('D1 regressions: blocks /api/mobile/tracks during cross-paper exam, passes Chinese source to translation grader, aborts mid-inference exam start, and dedupes concurrent grading', async () => {
    db = await createTestDb();
    app = await buildApp({ db });
    await app.ready();

    const paper1 = 'CET4-2025-12-1';
    const paper2 = 'CET4-2025-12-2';
    const transItemId = `${paper1}-0T`;
    const p1Row = await db.queryOne<{ current_paper_version: string }>(
      `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
      [paper1],
    );
    const p2Row = await db.queryOne<{ current_paper_version: string }>(
      `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
      [paper2],
    );
    const transPayload = await db.queryOne<{ payload_json: string }>(
      `SELECT payload_json FROM items WHERE item_id = $1`,
      [transItemId],
    );
    const chineseText = String((JSON.parse(transPayload!.payload_json) as { chinese?: string }).chinese ?? '');
    expect(chineseText.length).toBeGreaterThan(20);

    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-d1-trans', 'local-learner-1', $1, $2, 'CET4', 'practice', 'in_progress', $3, $4)`,
      [paper1, p1Row!.current_paper_version, Date.now(), nowIso],
    );

    const enabledEnv: NodeJS.ProcessEnv = {
      ...process.env,
      INKPREP_AI_PROVIDER: 'local',
      INKPREP_AI_ENABLED: '1',
      INKPREP_AI_BASE_URL: 'http://127.0.0.1:11434/v1',
      INKPREP_AI_MODEL: 'qwen3-8b',
      INKPREP_AI_RESIDENT_MODELS: 'qwen3-8b',
    };

    // R03 + R04: Concurrent identical requestId calls model ONLY ONCE and sends full Chinese source text.
    let modelCalls = 0;
    let capturedPrompt = '';
    const transport = async (step: { messages: Array<{ content: string }>; sessionId?: string }) => {
      modelCalls += 1;
      capturedPrompt = String(step.messages[0]?.content ?? '');
      expect(step.sessionId).toMatch(/^subj-[0-9a-f]{24}$/);
      await new Promise((r) => setTimeout(r, 60));
      return {
        text: JSON.stringify({
          requirementsAlignment: [
            { requirementId: 'zh_1', label: '核心译文要点', status: 'covered', note: '译文准确覆盖核心信息。' },
          ],
          topIssues: [],
          secondDraftGoal: '继续优化表达地道度。',
        }),
        reasoning: '',
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 80, outputTokens: 50, totalTokens: 130 },
      };
    };

    const [r1, r2] = await Promise.all([
      evaluateSubjectiveDraft({
        db,
        attemptId: 'att-d1-trans',
        mode: 'practice',
        itemId: transItemId,
        questionType: 'zh_en',
        requestId: 'd1-idem-req-1',
        confirmedText: 'Private enterprises have achieved rapid development in China.',
        env: enabledEnv,
        modelTransport: transport,
      }),
      evaluateSubjectiveDraft({
        db,
        attemptId: 'att-d1-trans',
        mode: 'practice',
        itemId: transItemId,
        questionType: 'zh_en',
        requestId: 'd1-idem-req-1',
        confirmedText: 'Private enterprises have achieved rapid development in China.',
        env: enabledEnv,
        modelTransport: transport,
      }),
    ]);
    expect(modelCalls).toBe(1);
    expect(capturedPrompt).toContain(chineseText.slice(0, 30));
    expect(r1.aiStatus).toBe('verified_llm');
    expect(r2.evalId).toBe(r1.evalId);

    // R04: Concurrent omitted-draftStage first drafts on a fresh attempt must NOT silently create a second draft.
    await db.execute(
      `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-d1-race', 'local-learner-1', $1, $2, 'CET4', 'practice', 'in_progress', $3, $4)`,
      [paper1, p1Row!.current_paper_version, Date.now(), nowIso],
    );
    const raceResults = await Promise.allSettled([
      evaluateSubjectiveDraft({
        db,
        attemptId: 'att-d1-race',
        mode: 'practice',
        itemId: transItemId,
        questionType: 'zh_en',
        requestId: 'd1-race-req-a',
        confirmedText: 'Draft A for concurrent test.',
        env: enabledEnv,
        modelTransport: transport,
      }),
      evaluateSubjectiveDraft({
        db,
        attemptId: 'att-d1-race',
        mode: 'practice',
        itemId: transItemId,
        questionType: 'zh_en',
        requestId: 'd1-race-req-b',
        confirmedText: 'Draft B for concurrent test.',
        env: enabledEnv,
        modelTransport: transport,
      }),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: 'FIRST_DRAFT_FROZEN' });

    // R02: Exam started mid-inference aborts grading with 403 and writes ZERO evaluations.
    const evalsBefore = await db.queryOne<{ c: string | number }>(
      `SELECT COUNT(*) AS c FROM subjective_evaluations WHERE attempt_id = 'att-d1-trans'`,
    );
    const midInferencePromise = evaluateSubjectiveDraft({
      db,
      attemptId: 'att-d1-trans',
      mode: 'practice',
      itemId: transItemId,
      questionType: 'zh_en',
      requestId: 'd1-mid-exam-req',
      draftStage: 'second',
      confirmedText: 'Second draft submitted just before exam starts.',
      env: enabledEnv,
      modelTransport: async (step) => {
        // Simulate another device starting an exam on paper2 while model is running
        await db!.execute(
          `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
           VALUES ('att-d1-live-exam', 'local-learner-1', $1, $2, 'CET4', 'exam', 'in_progress', $3, $4)`,
          [paper2, p2Row!.current_paper_version, Date.now(), nowIso],
        );
        notifyExamStarted('local-learner-1');
        expect(step.abortSignal?.aborted).toBe(true);
        return {
          text: JSON.stringify({
            requirementsAlignment: [{ requirementId: 'x', label: 'x', status: 'covered', note: 'ok' }],
            topIssues: [],
            secondDraftGoal: 'ok',
          }),
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      },
    });
    await expect(midInferencePromise).rejects.toMatchObject({ statusCode: 403 });
    const evalsAfter = await db.queryOne<{ c: string | number }>(
      `SELECT COUNT(*) AS c FROM subjective_evaluations WHERE attempt_id = 'att-d1-trans'`,
    );
    expect(Number(evalsAfter?.c)).toBe(Number(evalsBefore?.c));

    // R01: Cross-paper live exam on paper2 must ALSO block /api/mobile/tracks list globally!
    const tracksRes = await app.inject({ url: '/api/mobile/tracks' });
    expect(tracksRes.statusCode).toBe(200);
    expect(tracksRes.json<{ tracks: unknown[] }>().tracks).toEqual([]);
  });

  it('D2 regressions: deduplicates multi-sense saved lemmas, enforces dailyReviewLimit across saved+wordbook, zeroes dueCount in live exam, and syncs bookshelf mistakes with mastery + submitted exams', async () => {
    db = await createTestDb();
    app = await buildApp({ db });
    await app.ready();

    const userId = 'local-learner-1';
    const paper1 = 'CET4-2025-12-1';
    const paper2 = 'CET4-2025-12-2';
    const p1Row = await db.queryOne<{ current_paper_version: string }>(
      `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
      [paper1],
    );
    const p2Row = await db.queryOne<{ current_paper_version: string }>(
      `SELECT current_paper_version FROM papers WHERE paper_id = $1`,
      [paper2],
    );
    const nowIso = new Date().toISOString();
    const pastIso = new Date(Date.now() - 3600_000).toISOString();

    // R05: Two saved senses of the SAME lemma ('abandon') + 1 wordbook word ('accomplish') -> strictly 2 unique lemmas!
    await db.execute(
      `INSERT INTO vocab_entries (vocab_id, user_id, lemma, sense_key, phonetic, pos, meaning_zh, status, created_at, updated_at)
       VALUES
         ('voc-d2-1a', $1, 'abandon', 'abandon.v.1', '/əˈbændən/', 'v.', '放弃', 'active', $2, $2),
         ('voc-d2-1b', $1, 'abandon', 'abandon.n.2', '/əˈbændən/', 'n.', '放任', 'active', $2, $2)`,
      [userId, nowIso],
    );
    await db.execute(
      `INSERT INTO vocab_contexts (context_id, vocab_id, surface_form, sentence, paper_id, item_id, created_at)
       VALUES
         ('ctx-d2-1a', 'voc-d2-1a', 'abandon', 'Never abandon hope.', $1, $2, $3),
         ('ctx-d2-1b', 'voc-d2-1b', 'abandon', 'With wild abandon.', $1, $2, $3)`,
      [paper1, `${paper1}-46`, nowIso],
    );
    await db.execute(
      `INSERT INTO vocab_word_progress
         (user_id, lemma, book_id, stage, ease_factor, interval_days, repetitions, lapse_count, review_count, mastery_status, next_review_at, updated_at)
       VALUES
         ($1, 'accomplish', 'cet4_core_high_freq', 1, 2.5, 1, 1, 0, 1, 'reviewing', $2, $3)`,
      [userId, pastIso, nowIso],
    );

    const wordsBeforeCap = (await app.inject({ url: '/api/mobile/words' })).json<{
      words: Array<{ word: string; dueAtMs: number }>;
    }>().words;
    const todayBeforeCap = (await app.inject({ url: '/api/mobile/today' })).json<{ dueCount: number }>();
    expect(todayBeforeCap.dueCount).toBe(2);
    expect(wordsBeforeCap.filter((w) => w.dueAtMs <= Date.now()).map((w) => w.word).sort()).toEqual([
      'abandon',
      'accomplish',
    ]);

    // Exhaust dailyReviewLimit (80/80) -> BOTH saved and wordbook due cards drop to 0!
    const todayDate = new Date();
    const localDateStr = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`;
    await db.execute(
      `INSERT INTO vocab_daily_logs (user_id, study_date, new_count, review_count, known_count, hard_count, again_count, updated_at)
       VALUES ($1, $2, 0, 80, 80, 0, 0, $3)
       ON CONFLICT (user_id, study_date) DO UPDATE SET review_count = 80`,
      [userId, localDateStr, nowIso],
    );
    const todayAtCap = (await app.inject({ url: '/api/mobile/today' })).json<{ dueCount: number }>();
    const wordsAtCap = (await app.inject({ url: '/api/mobile/words' })).json<{
      words: Array<{ word: string; dueAtMs: number }>;
    }>().words;
    expect(todayAtCap.dueCount).toBe(0);
    expect(wordsAtCap.filter((w) => w.dueAtMs <= Date.now())).toHaveLength(0);

    // Restore budget, then verify R06 (submitted exam mistake + mastery sync) & R08 (resume attemptId)
    await db.execute(`UPDATE vocab_daily_logs SET review_count = 0 WHERE user_id = $1`, [userId]);
    await db.execute(
      `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, submitted_at, frozen_snapshot_json, created_at)
       VALUES ('att-d2-exam-sub', $1, $2, $3, 'CET4', 'exam', 'submitted', $4, $5, $6, $5)`,
      [
        userId,
        paper1,
        p1Row!.current_paper_version,
        Date.now() - 5000,
        nowIso,
        JSON.stringify({
          submittedAt: nowIso,
          review: [{ no: 46, correct: 'A', chosen: 'B' }],
          answers: [{ itemId: `${paper1}-46`, answer: 'B', text: null }],
        }),
      ],
    );

    const prog1 = (await app.inject({ url: '/api/learning/paper-progress' })).json<{
      papers: Array<{ paperId: string; mistakeCount: number; totalItems: number; answeredItems: number }>;
    }>().papers.find((p) => p.paperId === paper1)!;
    expect(prog1.mistakeCount).toBe(1);
    expect(prog1.answeredItems).toBe(1);

    // Mark mastered via /api/mobile/mistakes/:itemId/master -> bookshelf mistakeCount MUST drop to 0!
    const masterRes = await app.inject({
      method: 'POST',
      url: `/api/mobile/mistakes/${encodeURIComponent(`${paper1}-46`)}/master`,
      payload: { mastered: true },
    });
    expect(masterRes.statusCode).toBe(200);
    const prog2 = (await app.inject({ url: '/api/learning/paper-progress' })).json<{
      papers: Array<{ paperId: string; mistakeCount: number }>;
    }>().papers.find((p) => p.paperId === paper1)!;
    expect(prog2.mistakeCount).toBe(0);

    // R05: Live exam on paper2 zeroes dueCount & /api/mobile/words globally
    await db.execute(
      `INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, tab_lease_token, created_at)
       VALUES ('att-d2-live-exam', $1, $2, $3, 'CET4', 'exam', 'in_progress', $4, 'lease-owner-1', $5)`,
      [userId, paper2, p2Row!.current_paper_version, Date.now(), nowIso],
    );
    const todayExam = (await app.inject({ url: '/api/mobile/today' })).json<{ dueCount: number }>();
    const wordsExam = (await app.inject({ url: '/api/mobile/words' })).json<{ words: unknown[] }>();
    expect(todayExam.dueCount).toBe(0);
    expect(wordsExam.words).toEqual([]);

    // Read-only tab (wrong or missing lease token) cannot abort an active leased exam
    const abortNoLease = await app.inject({
      method: 'POST',
      url: '/api/exam/attempts/att-d2-live-exam/abort',
      payload: {},
    });
    expect(abortNoLease.statusCode).toBe(403);
    expect(abortNoLease.json<{ error: string }>().error).toBe('TAB_LEASE_REQUIRED');

    const abortWrongLease = await app.inject({
      method: 'POST',
      url: '/api/exam/attempts/att-d2-live-exam/abort',
      payload: { tabLeaseToken: 'lease-readonly-2' },
    });
    expect(abortWrongLease.statusCode).toBe(409);
    expect(abortWrongLease.json<{ error: string }>().error).toBe('TAB_READ_ONLY');

    // Owner tab abort unlocks global exam lock, freezes state to non-editable FINISHED, and blocks submit
    const abortRes = await app.inject({
      method: 'POST',
      url: '/api/exam/attempts/att-d2-live-exam/abort',
      payload: { tabLeaseToken: 'lease-owner-1' },
    });
    expect(abortRes.statusCode).toBe(200);
    expect(abortRes.json<{ status: string; alreadyAborted: boolean }>()).toMatchObject({
      status: 'aborted',
      alreadyAborted: false,
    });

    const abortedState = (
      await app.inject({
        url: '/api/exam/attempts/att-d2-live-exam/state?tabLeaseToken=lease-owner-1',
      })
    ).json<{ status: string; clock: { canEditCard1: boolean; canEditCard2: boolean; phase: string } }>();
    expect(abortedState.status).toBe('aborted');
    expect(abortedState.clock.phase).toBe('FINISHED');
    expect(abortedState.clock.canEditCard1).toBe(false);
    expect(abortedState.clock.canEditCard2).toBe(false);

    const abortRepeat = await app.inject({
      method: 'POST',
      url: '/api/exam/attempts/att-d2-live-exam/abort',
      payload: { tabLeaseToken: 'lease-owner-1' },
    });
    expect(abortRepeat.statusCode).toBe(200);
    expect(abortRepeat.json<{ alreadyAborted: boolean }>().alreadyAborted).toBe(true);

    const tracksAfterAbort = await app.inject({ url: '/api/mobile/tracks' });
    expect(tracksAfterAbort.statusCode).toBe(200);

    const submitAfterAbort = await app.inject({
      method: 'POST',
      url: '/api/exam/attempts/att-d2-live-exam/submit',
      payload: { tabLeaseToken: 'any-token' },
    });
    expect(submitAfterAbort.statusCode).toBe(409);
    expect(submitAfterAbort.json<{ error: string }>().error).toBe('EXAM_ALREADY_ABORTED');
  });
});
