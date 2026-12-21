import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { registerAuth } from '../server/auth/index.js';
import { runAsUser } from '../server/auth/identity.js';
import { importManifestIntoDb } from '../server/scripts/import-manifest.js';
import { prepareCet4202512Set1 } from '../server/scripts/prepare-cet4-2025-12-1.js';
import { registerCoaching } from '../server/services/coaching.js';
import { loadOfficialReadingMaterial } from '../server/services/officialPaperLoader.js';
import { loadReadingGuidance } from '../server/services/readingGuidance.js';

const PAPER_ID = 'CET4-2025-12-1';
const ITEM_ID = 'CET4-2025-12-1-46';

describe('coaching personal guidance versions', () => {
  let db: DbClient;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = await createTestDb();
    const manifestPath = path.resolve(
      process.cwd(),
      'data/manifest/InkPrep-2025-transcription-manifest.json',
    );
    await importManifestIntoDb(db, fs.readFileSync(manifestPath, 'utf8'));
    await prepareCet4202512Set1(db);
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ($1, $2, $3, $4, 'CET4', 'practice', 'in_progress', $5, $6)`,
      ['att-coach-1', DEFAULT_USER_ID, PAPER_ID, `${PAPER_ID}@draft`, Date.now(), now],
    );
    app = Fastify({ logger: false });
    registerAuth(app, db, { NODE_ENV: 'test' });
    registerCoaching(app, db);
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
    await db?.close();
  });

  it('hides content when locked, saves personal versions, supports feedback/rollback and feeds reading hints', async () => {
    const locked = await app.inject({
      url: `/api/coaching/items/${ITEM_ID}/guidance?attemptId=att-coach-1`,
    });
    expect(locked.statusCode).toBe(200);
    expect(locked.json().unlocked).toBe(false);
    expect(locked.json().active.sourceKind).toBe('system_authored_unreviewed');
    expect(locked.json().active).not.toHaveProperty('explanation');
    expect(locked.json().active).not.toHaveProperty('paraphrases');

    const lockedSave = await app.inject({
      method: 'POST',
      url: `/api/coaching/items/${ITEM_ID}/guidance`,
      payload: {
        attemptId: 'att-coach-1',
        actionId: 'coach-save-locked',
        explanationMd: '不应在未解锁时保存',
      },
    });
    expect(lockedSave.statusCode).toBe(403);
    expect(lockedSave.json().error).toBe('ITEM_NOT_UNLOCKED');

    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO attempt_item_states
         (attempt_id, item_id, hint_level, checked_at, updated_at)
       VALUES ($1, $2, 4, $3, $4)`,
      ['att-coach-1', ITEM_ID, now, now],
    );

    const unlocked = await app.inject({
      url: `/api/coaching/items/${ITEM_ID}/guidance?attemptId=att-coach-1`,
    });
    expect(unlocked.statusCode).toBe(200);
    expect(unlocked.json().unlocked).toBe(true);
    expect(unlocked.json().active.sourceKind).toBe('system_authored_unreviewed');
    expect(unlocked.json().active.reviewState).toBe('unreviewed');
    expect(unlocked.json().active.explanation).toContain('故答案为 A');

    const saved = await app.inject({
      method: 'POST',
      url: `/api/coaching/items/${ITEM_ID}/guidance`,
      payload: {
        attemptId: 'att-coach-1',
        actionId: 'coach-save-0001',
        explanationMd: '我的个人讲解：先找行为时机。',
        paraphrases: [{ phrase: 'timing', equivalent: 'when something is done', note: '不要背答案。' }],
      },
    });
    expect(saved.statusCode).toBe(201);
    const savedBody = saved.json();
    expect(savedBody.active).toMatchObject({
      itemId: ITEM_ID,
      sourceKind: 'user_personal',
      reviewState: 'unreviewed',
      isActive: true,
      explanation: '我的个人讲解：先找行为时机。',
    });
    expect(savedBody.active.parentGuidanceId).toBeTruthy();
    const personalRow = await db.queryOne(
      `SELECT guidance_id, user_id, applicable_paper_version, source_kind, review_state, is_active
         FROM item_guidance_versions WHERE guidance_id = $1`,
      [savedBody.guidanceId],
    ) as Record<string, unknown>;
    expect(personalRow).toMatchObject({
      user_id: DEFAULT_USER_ID,
      source_kind: 'user_personal',
      review_state: 'unreviewed',
      is_active: true,
    });
    const publicRows = await db.query(
      `SELECT source_kind, review_state FROM item_guidance_versions
        WHERE item_id = $1 AND user_id IS NULL`,
      [ITEM_ID],
    ) as Array<Record<string, unknown>>;
    expect(publicRows).toHaveLength(1);
    expect(publicRows[0]).toMatchObject({
      source_kind: 'system_authored_unreviewed',
      review_state: 'unreviewed',
    });

    const replay = await app.inject({
      method: 'POST',
      url: `/api/coaching/items/${ITEM_ID}/guidance`,
      payload: {
        attemptId: 'att-coach-1',
        actionId: 'coach-save-0001',
        explanationMd: '我的个人讲解：先找行为时机。',
        paraphrases: [{ phrase: 'timing', equivalent: 'when something is done', note: '不要背答案。' }],
      },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().idempotentReplay).toBe(true);
    expect(replay.json().guidanceId).toBe(savedBody.guidanceId);
    const personalCount = await db.queryOne(
      `SELECT COUNT(*) AS c FROM item_guidance_versions
        WHERE item_id = $1 AND user_id = $2 AND source_kind = 'user_personal'`,
      [ITEM_ID, DEFAULT_USER_ID],
    ) as { c: number };
    expect(Number(personalCount.c)).toBe(1);

    // The reading guidance loader follows the active personal version for this user.
    const fixture = await loadOfficialReadingMaterial(db, PAPER_ID, ITEM_ID);
    const question = fixture!.questions.find((q) => q.itemId === ITEM_ID)!;
    const personalGuidance = await runAsUser(DEFAULT_USER_ID, () =>
      loadReadingGuidance(db, question, PAPER_ID, fixture!.paperVersion),
    );
    expect(personalGuidance.explanation).toBe('我的个人讲解：先找行为时机。');

    const feedback = await app.inject({
      method: 'POST',
      url: `/api/coaching/guidance/${savedBody.guidanceId}/feedback`,
      payload: { attemptId: 'att-coach-1', actionId: 'coach-fb-0001', helpful: true, reason: '更易懂' },
    });
    expect(feedback.statusCode).toBe(201);
    expect(feedback.json()).toMatchObject({ ok: true, guidanceId: savedBody.guidanceId, helpful: true });
    const feedbackReplay = await app.inject({
      method: 'POST',
      url: `/api/coaching/guidance/${savedBody.guidanceId}/feedback`,
      payload: { attemptId: 'att-coach-1', actionId: 'coach-fb-0001', helpful: true, reason: '更易懂' },
    });
    expect(feedbackReplay.statusCode).toBe(200);
    expect(feedbackReplay.json().idempotentReplay).toBe(true);
    const feedbackConflict = await app.inject({
      method: 'POST',
      url: `/api/coaching/guidance/${savedBody.guidanceId}/feedback`,
      payload: { attemptId: 'att-coach-1', actionId: 'coach-fb-0001', helpful: false },
    });
    expect(feedbackConflict.statusCode).toBe(409);
    expect(feedbackConflict.json().error).toBe('ACTION_CONFLICT');
    const feedbackEvent = await db.queryOne(
      `SELECT event_type, skill_id, source_kind, payload_json FROM learning_events
        WHERE user_id = $1 AND event_type = 'guidance_feedback'`,
      [DEFAULT_USER_ID],
    ) as Record<string, unknown>;
    expect(feedbackEvent).toMatchObject({
      event_type: 'guidance_feedback',
      skill_id: 'coaching.guidance_feedback',
      source_kind: 'user_self_report',
    });

    const rollbackPublic = await app.inject({
      method: 'POST',
      url: `/api/coaching/items/${ITEM_ID}/guidance/rollback`,
      payload: { attemptId: 'att-coach-1', actionId: 'coach-rb-0001' },
    });
    expect(rollbackPublic.statusCode).toBe(200);
    expect(rollbackPublic.json().active.sourceKind).toBe('system_authored_unreviewed');
    expect(rollbackPublic.json().active.reviewState).toBe('unreviewed');
    const inactivePersonal = await db.queryOne(
      `SELECT is_active FROM item_guidance_versions WHERE guidance_id = $1`,
      [savedBody.guidanceId],
    ) as { is_active: boolean };
    expect(inactivePersonal.is_active).toBe(false);

    const rollbackTarget = await app.inject({
      method: 'POST',
      url: `/api/coaching/items/${ITEM_ID}/guidance/rollback`,
      payload: {
        attemptId: 'att-coach-1',
        actionId: 'coach-rb-0002',
        targetGuidanceId: savedBody.guidanceId,
      },
    });
    expect(rollbackTarget.statusCode).toBe(200);
    expect(rollbackTarget.json().active).toMatchObject({
      guidanceId: savedBody.guidanceId,
      sourceKind: 'user_personal',
    });
    const reactivated = await db.queryOne(
      `SELECT is_active FROM item_guidance_versions WHERE guidance_id = $1`,
      [savedBody.guidanceId],
    ) as { is_active: boolean };
    expect(reactivated.is_active).toBe(true);

    const effect = await app.inject({
      url: `/api/coaching/items/${ITEM_ID}/guidance/effect?attemptId=att-coach-1`,
    });
    expect(effect.statusCode).toBe(200);
    expect(effect.json()).toMatchObject({
      status: 'insufficient_sample',
      guidanceId: savedBody.guidanceId,
      skillId: 'cet_reading.locate_and_verify',
    });
  });
});
