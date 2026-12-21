import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../server/app.js';
import { createTestDb, DEFAULT_USER_ID, type DbClient } from '../server/db/database.js';
import { listPublicWordbooks } from '../shared/wordbooks.js';
import { computeNextWordSrs } from '../server/services/vocabStudy.js';

function extractCookie(setCookie: string | string[] | undefined): string {
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return (first ?? '').split(';')[0] ?? '';
}

describe('public CET-4 wordbooks & SM-2 SRS scheduler', () => {
  it('bundles four MIT/CC-BY CET-4 wordbooks with 2025 exam frequency, bilingual examples, senses and collocations', () => {
    const books = listPublicWordbooks();
    expect(books.map((b) => b.bookId)).toEqual([
      'cet4_core_high_freq',
      'cet4_2025_exam_freq',
      'cet4_complete_syllabus',
      'cet4_phrases_collocations',
    ]);
    expect(books[0].words.length).toBeGreaterThanOrEqual(1000);
    expect(books[1].words.length).toBeGreaterThanOrEqual(1000);
    expect(books[2].words.length).toBeGreaterThanOrEqual(2500);
    expect(books[3].words.length).toBeGreaterThanOrEqual(500);
    // Default book (cet4_core_high_freq) leads with genuine 2025 CET-4 exam-hit words + bilingual Tatoeba examples
    expect(books[0].words[0].phoneticUs).toMatch(/^\/.+\/$/);
    expect(books[0].words[0].examFreq2025).toBeGreaterThan(0);
    expect(books[0].words[0].examples.length).toBeGreaterThan(0);
    expect(books[0].words[0].senses.length).toBeGreaterThan(0);
    expect(books[3].words[0].phrases.length).toBeGreaterThanOrEqual(3);
  });

  it('schedules intervals, lapses and intra-session requeue cleanly across ratings', () => {
    const base = { stage: 0, easeFactor: 2.5, intervalDays: 0, repetitions: 0, lapseCount: 0, reviewCount: 0 };
    const again = computeNextWordSrs(base, 'again', 1_700_000_000_000);
    expect(again.requeueInSession).toBe(true);
    expect(again.lapseCount).toBe(1);
    expect(again.masteryStatus).toBe('learning');

    const known1 = computeNextWordSrs(base, 'known', 1_700_000_000_000);
    expect(known1.requeueInSession).toBe(false);
    expect(known1.intervalDays).toBe(1);
    expect(known1.masteryStatus).toBe('reviewing');

    const known2 = computeNextWordSrs(known1, 'known', 1_700_000_000_000);
    expect(known2.intervalDays).toBe(4);

    const easy = computeNextWordSrs(base, 'easy', 1_700_000_000_000);
    expect(easy.masteryStatus).toBe('mastered');
    expect(easy.intervalDays).toBeGreaterThanOrEqual(21);

    // Core Shanbay rule: clicking "认识" AFTER seeing a hint MUST be recorded as 不熟 (unfamiliar)
    // and scheduled for follow-up review + intra-session blind pass.
    const hintedKnown = computeNextWordSrs(known2, 'known', 1_700_000_000_000, { hintUsed: true });
    expect(hintedKnown.effectiveRating).toBe('unfamiliar');
    expect(hintedKnown.recordedLabel).toBe('不熟');
    expect(hintedKnown.masteryStatus).toBe('learning');
    expect(hintedKnown.requeueInSession).toBe(true);
    expect(hintedKnown.requiredPasses).toBe(1);
    expect(hintedKnown.intervalDays).toBeLessThanOrEqual(1);
  });
});

describe('user registration, login and integrated vocab SRS persistence', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db?.close();
  });

  it('registers a new account, logs in by username/email, isolates users and detects device platform', async () => {
    const app = await buildApp({
      db,
      env: { ...process.env, NODE_ENV: 'test', INKPREP_TEST_PAIRING: '1' },
      autoImportManifest: false,
    });
    await app.ready();
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username: 'alice_cet4',
          email: 'alice@example.com',
          displayName: 'Alice',
          password: 'password123',
          platform: 'tablet',
        },
      });
      expect(reg.statusCode).toBe(201);
      const regBody = reg.json() as { ok: boolean; userId: string; username: string; platform: string };
      expect(regBody.ok).toBe(true);
      expect(regBody.username).toBe('alice_cet4');
      expect(regBody.platform).toBe('tablet');
      const regCookie = extractCookie(reg.headers['set-cookie']);
      expect(regCookie).toContain('inkprep_session=');

      const statusRes = await app.inject({
        method: 'GET',
        url: '/api/auth/status',
        headers: { cookie: regCookie },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toMatchObject({
        authenticated: true,
        authType: 'account',
        username: 'alice_cet4',
        displayName: 'Alice',
        platform: 'tablet',
      });

      const dup = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'ALICE_CET4', password: 'password123' },
      });
      expect(dup.statusCode).toBe(409);

      const badLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: 'alice@example.com', password: 'wrong-password' },
      });
      expect(badLogin.statusCode).toBe(401);

      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: 'alice@example.com', password: 'password123', platform: 'phone' },
      });
      expect(login.statusCode).toBe(200);
      expect(login.json()).toMatchObject({ ok: true, userId: regBody.userId, platform: 'phone' });
    } finally {
      await app.close();
    }
  });

  it('deeply integrates paper vocab saves, daily plan, session rating, lookup enrichment and Today summary', async () => {
    const app = await buildApp({
      db,
      env: { ...process.env, NODE_ENV: 'test' },
      autoImportManifest: false,
    });
    await app.ready();
    try {
      // Save a word encountered while practicing a real CET-4 paper
      const saveRes = await app.inject({
        method: 'POST',
        url: '/api/vocab',
        payload: {
          word: 'abandoned',
          lemma: 'abandon',
          senseKey: 'v.1',
          meaningZh: '放弃；抛弃',
          phonetic: '/əˈbændən/',
          pos: 'v.',
          sentence: 'They refused to abandon the rescue mission despite the storm.',
          paperId: 'CET4-2025-12-1',
          itemId: 'CET4-2025-12-1-46',
        },
      });
      expect([200, 201]).toContain(saveRes.statusCode);

      // Update daily study plan
      const planRes = await app.inject({
        method: 'PATCH',
        url: '/api/vocab/study/plan',
        payload: {
          activeBookId: 'cet4_core_high_freq',
          dailyNewLimit: 15,
          dailyReviewLimit: 60,
          studyMode: 'mixed',
        },
      });
      expect(planRes.statusCode).toBe(200);
      expect(planRes.json().plan).toMatchObject({
        activeBookId: 'cet4_core_high_freq',
        dailyNewLimit: 15,
        dailyReviewLimit: 60,
      });

      // Build daily session — paper-encountered word + rich 2025 exam appearances & bilingual examples!
      const sessRes = await app.inject({ method: 'GET', url: '/api/vocab/study/session' });
      expect(sessRes.statusCode).toBe(200);
      const sessBody = sessRes.json() as {
        queue: Array<{
          lemma: string;
          inPaperVocab: boolean;
          paperContexts: Array<{ itemId: string }>;
          senses: Array<{ pos: string; meaningZh: string }>;
          examples: Array<{ en: string; zh: string }>;
          examFreq2025: number;
          examAppearances: Array<{ paperId: string; sentence: string }>;
        }>;
      };
      expect(sessBody.queue.length).toBeGreaterThan(0);
      const abandonCard = sessBody.queue.find((c) => c.lemma === 'abandon');
      expect(abandonCard).toBeTruthy();
      expect(abandonCard?.inPaperVocab).toBe(true);
      expect(abandonCard?.paperContexts[0]?.itemId).toBe('CET4-2025-12-1-46');

      const coreCard = sessBody.queue.find((c) => c.lemma !== 'abandon');
      expect(coreCard).toBeTruthy();
      expect(coreCard!.senses.length).toBeGreaterThan(0);
      expect(coreCard!.examFreq2025).toBeGreaterThan(0);
      expect(coreCard!.examAppearances.length).toBeGreaterThan(0);
      expect(coreCard!.examples.length).toBeGreaterThan(0);

      // Personal note syncs across study & in-paper lookup
      const noteRes = await app.inject({
        method: 'PATCH',
        url: '/api/vocab/study/note',
        payload: { lemma: 'abandon', note: '常考搭配 abandon the plan，注意与 abundant 区分' },
      });
      expect(noteRes.statusCode).toBe(200);
      expect(noteRes.json()).toMatchObject({
        ok: true,
        lemma: 'abandon',
        personalNote: '常考搭配 abandon the plan，注意与 abundant 区分',
      });

      // Per-paper pre-exam warm-up session (?paperId=CET4-2025-06-1)
      const paperSessRes = await app.inject({
        method: 'GET',
        url: '/api/vocab/study/session?paperId=CET4-2025-06-1&limit=8',
      });
      expect(paperSessRes.statusCode).toBe(200);
      const paperSess = paperSessRes.json() as {
        focusPaperId: string;
        sessionTitle: string;
        queue: Array<{ lemma: string; examAppearances: Array<{ paperId: string }> }>;
      };
      expect(paperSess.focusPaperId).toBe('CET4-2025-06-1');
      expect(paperSess.sessionTitle).toContain('2025.06');
      expect(paperSess.queue.length).toBe(8);
      expect(paperSess.queue[0].examAppearances.some((a) => a.paperId === 'CET4-2025-06-1')).toBe(true);

      // Batch enqueue from mistake card
      const batchRes = await app.inject({
        method: 'POST',
        url: '/api/vocab/study/enqueue-batch',
        payload: { lemmas: ['accelerating', 'complex'] },
      });
      expect(batchRes.statusCode).toBe(200);
      expect(batchRes.json()).toMatchObject({ ok: true, count: 2 });

      // Rate word as "known" AFTER viewing a hint -> MUST downgrade to unfamiliar (不熟) & schedule review
      const rateHinted = await app.inject({
        method: 'POST',
        url: '/api/vocab/study/rate',
        payload: { lemma: 'abandon', bookId: 'cet4_core_high_freq', rating: 'known', hintUsed: true },
      });
      expect(rateHinted.statusCode).toBe(200);
      expect(rateHinted.json()).toMatchObject({
        effectiveRating: 'unfamiliar',
        recordedLabel: '不熟',
        masteryStatus: 'learning',
        requeueInSession: true,
        requiredPasses: 1,
      });

      // Rate word as "again" -> requeueInSession = true, requiredPasses = 2
      const rateAgain = await app.inject({
        method: 'POST',
        url: '/api/vocab/study/rate',
        payload: { lemma: 'abandon', bookId: 'cet4_core_high_freq', rating: 'again', hintUsed: true },
      });
      expect(rateAgain.statusCode).toBe(200);
      expect(rateAgain.json()).toMatchObject({ requeueInSession: true, requiredPasses: 2, lapseCount: 2 });

      // Lookup in reading passage reflects SRS lapse, wordbook membership & personal note
      const lookupRes = await app.inject({ method: 'GET', url: '/api/vocab/lookup?word=abandon' });
      expect(lookupRes.statusCode).toBe(200);
      expect(lookupRes.json().studyStatus).toMatchObject({
        lemma: 'abandon',
        lapseCount: 2,
        masteryStatus: 'learning',
        personalNote: '常考搭配 abandon the plan，注意与 abundant 区分',
      });

      // Rate as "easy" -> mastered and synced back to vocab_entries + learning_events + Today summary
      const rateEasy = await app.inject({
        method: 'POST',
        url: '/api/vocab/study/rate',
        payload: { lemma: 'abandon', bookId: 'cet4_core_high_freq', rating: 'easy' },
      });
      expect(rateEasy.statusCode).toBe(200);
      expect(rateEasy.json()).toMatchObject({ masteryStatus: 'mastered', requeueInSession: false });

      const vocabRow = await db.queryOne<{ status: string }>(
        `SELECT status FROM vocab_entries WHERE user_id = $1 AND lemma = 'abandon'`,
        [DEFAULT_USER_ID],
      );
      expect(vocabRow?.status).toBe('mastered');

      const todayRes = await app.inject({ method: 'GET', url: '/api/mobile/today' });
      expect(todayRes.statusCode).toBe(200);
      expect(todayRes.json().vocabPlan).toMatchObject({
        activeBookId: 'cet4_core_high_freq',
        dailyNewLimit: 15,
      });
      expect(todayRes.json().vocabPlan.streakDays).toBeGreaterThanOrEqual(1);
    } finally {
      await app.close();
    }
  });
});
