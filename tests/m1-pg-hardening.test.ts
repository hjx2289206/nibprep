import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { createTestDb, type DbClient } from '../server/db/database.js';
import { rateStudyWord } from '../server/services/vocabStudy.js';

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
});
