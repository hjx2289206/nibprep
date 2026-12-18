import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../server/db/database.js';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { registerAuth } from '../server/auth/index.js';
import { registerLearningRoutes } from '../server/services/learning/routes.js';
import { listExpectedMigrations, listKnownMigrationNames } from '../server/db/migrations.js';
import { recordLearningEvent as recordLegacySkillEvent } from '../server/services/ai/skillUpdater.js';
import {
  getLearningContext,
  getLearningState,
  patchLearningState,
  recordLearningEvent,
} from '../server/services/learning/state.js';
import { computeFourDimensionProfile } from '../server/services/tutor/profile.js';
import { runAsUser } from '../server/auth/identity.js';
import { createExamAttempt, submitExamAttempt } from '../server/services/examService.js';
import { FIXTURE_EXAM_CET4_DEMO } from '../shared/demo/day3Fixtures.js';

describe('Data R11 learning events, privacy, recent focus and exam authority', () => {
  let db: DbClient;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = await createTestDb();
    app = Fastify();
    registerAuth(app, db, { ...process.env, NODE_ENV: 'test', INKPREP_TEST_PAIRING: '0' });
    registerLearningRoutes(app, db);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('batch ingest is idempotent, uses payload allowlist, overrides deviceId and never writes skill mastery', async () => {
    const payload = {
      clientNowMs: Date.now(),
      events: [
        {
          eventId: 'evt-r-1',
          deviceId: 'tablet-a',
          domain: 'reading',
          eventType: 'reading.choice_submitted',
          occurredAtMs: Date.now() - 4000,
          refs: { paperId: 'CET4-2025-12-1', itemId: 'item-48', skillId: 'reading.detail', materialFingerprint: 'fp-1' },
          payload: {
            firstChoice: 'C',
            finalChoice: 'D',
            changeCount: 3,
            activeThinkSec: 92,
            strokes: [{ points: [[1, 2]] }],
            rawInk: 'secret',
            mastery: 'mastered',
            isCorrect: true,
            score: 100,
          },
        },
        {
          eventId: 'evt-r-2',
          deviceId: 'tablet-a',
          domain: 'reading',
          eventType: 'reading.hint_used',
          occurredAtMs: Date.now() - 1000,
          refs: { paperId: 'CET4-2025-12-1', itemId: 'item-48', skillId: 'reading.detail' },
          payload: { maxHintLevel: 2, level: 2, aiAssisted: true },
        },
      ],
    };
    const first = await app.inject({ method: 'POST', url: '/api/learning/events/batch', payload });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ acceptedIds: ['evt-r-1', 'evt-r-2'], recordingPaused: false, generation: 1 });

    const second = await app.inject({ method: 'POST', url: '/api/learning/events/batch', payload });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().acceptedIds).toEqual(['evt-r-1', 'evt-r-2']);
    const count = await db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM learning_events`);
    expect(Number(count?.c)).toBe(2);
    const snapCount = await db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM skill_snapshots`);
    expect(Number(snapCount?.c)).toBe(0);

    const stored = await db.queryOne<{ payload_json: string; device_id: string }>(
      `SELECT payload_json, device_id FROM learning_events WHERE event_id = 'evt-r-1'`,
    );
    expect(stored?.device_id).toBe('server');
    expect(stored?.payload_json).not.toContain('strokes');
    expect(stored?.payload_json).not.toContain('rawInk');
    expect(stored?.payload_json).not.toContain('mastery');
    expect(stored?.payload_json).not.toContain('isCorrect');
    expect(stored?.payload_json).not.toContain('score');
    expect(JSON.parse(stored!.payload_json)).toEqual({
      firstChoice: 'C',
      finalChoice: 'D',
      changeCount: 3,
      activeThinkSec: 92,
    });

    const stateRes = await app.inject({ method: 'GET', url: '/api/learning/state' });
    expect(stateRes.statusCode, stateRes.body).toBe(200);
    const state = stateRes.json();
    expect(state.recordingPaused).toBe(false);
    expect(state.generation).toBe(1);
    expect(state.recentFocus).toHaveLength(2);
    expect(state.recentFocus[0].eventId).toBe('evt-r-2');
    expect(state.recentFocus[0].deviceId).toBe('server');
    expect(state.recentFocus[1].refs.itemId).toBe('item-48');
    expect(state.recentFocus[1].payload.firstChoice).toBe('C');
    expect(state.events).toHaveLength(2);
  });

  it('rejects forged client exam/workspace/mastery events', async () => {
    const forgedEvents = [
      { eventId: 'forged-exam', domain: 'exam', eventType: 'exam.submitted', payload: { objectiveAccuracy: 1 } },
      { eventId: 'forged-exam-stage', domain: 'exam', eventType: 'exam.stage_completed', payload: {} },
      { eventId: 'forged-ws', domain: 'workspace', eventType: 'workspace.drill_graded', payload: { isCorrect: true } },
      { eventId: 'forged-mastery', domain: 'vocab', eventType: 'vocab.independent_encounter', payload: { lemma: 'comply' } },
      { eventId: 'forged-transfer', domain: 'ai', eventType: 'ai.post_coaching_transfer', payload: {} },
      { eventId: 'forged-domain', domain: 'workspace', eventType: 'reading.choice_submitted', payload: {} },
      {
        eventId: 'forged-confirmed',
        domain: 'reading',
        eventType: 'reading.choice_submitted',
        epistemicState: 'confirmed',
        payload: {},
      },
    ];
    for (const event of forgedEvents) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/learning/events/batch',
        payload: { events: [event] },
      });
      expect(res.statusCode, `${event.eventId}: ${res.body}`).toBe(403);
      expect(res.json().error).toMatch(/^CLIENT_(EVENT|EPISTEMIC)_FORBIDDEN$/);
    }
    expect(Number((await db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM learning_events`))?.c)).toBe(0);
    expect(Number((await db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM skill_snapshots`))?.c)).toBe(0);
  });

  it('honors pause, stale generation and clearing only new behavior analytics', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/api/learning/events/batch',
      payload: {
        generation: 1,
        events: [
          {
            eventId: 'evt-p-1',
            occurredAtMs: Date.now(),
            deviceId: 'phone-b',
            domain: 'listening',
            eventType: 'listening.cue_replayed',
            refs: { paperId: 'CET4-2025-12-1', segmentId: 'seg-1', cueId: 'cue-5', materialFingerprint: 'fp-2' },
            payload: { replayCount: 4, minRate: 0.75 },
          },
          {
            eventId: 'evt-p-2',
            occurredAtMs: Date.now() - 5000,
            deviceId: 'tablet-a',
            domain: 'reading',
            eventType: 'reading.item_focused',
            refs: { paperId: 'CET4-2025-12-1', itemId: 'item-48' },
            payload: {},
          },
        ],
      },
    });
    expect(first.statusCode, first.body).toBe(200);

    const ctx = await getLearningContext(db, DEFAULT_USER_ID);
    expect(ctx.recordingPaused).toBe(false);
    expect(ctx.recentFocus.map((item) => item.eventId)).toEqual(['evt-p-1', 'evt-p-2']);
    expect(ctx.recentFocus[0].refs.cueId).toBe('cue-5');
    expect(ctx.recentFocus[0].deviceId).toBe('server');

    await recordLearningEvent(db, DEFAULT_USER_ID, {
      eventId: 'evt-p-3',
      deviceId: 'tablet-a',
      domain: 'writing',
      eventType: 'writing.draft_saved',
      refs: { paperId: 'CET4-2025-12-1', itemId: 'item-w1', materialFingerprint: 'fp-w' },
      payload: { wordCount: 120, draftStage: 'first' },
    });
    await recordLearningEvent(db, DEFAULT_USER_ID, {
      eventId: 'evt-p-4',
      deviceId: 'phone-b',
      domain: 'reading',
      eventType: 'reading.item_focused',
      refs: { paperId: 'CET4-2025-12-1', itemId: 'item-49' },
      payload: { printedNo: 49 },
    });
    await recordLegacySkillEvent(db, {
      eventId: 'evt-legacy-grade-1',
      userId: DEFAULT_USER_ID,
      materialFingerprint: 'fp-grading',
      skillId: 'reading.detail',
      eventType: 'question_checked',
      sourceKind: 'observed_fact',
      payload: { isCorrect: true, firstAidType: 'none', independentFirstAnswer: 'D' },
    });
    await recordLearningEvent(db, DEFAULT_USER_ID, {
      eventId: 'evt-ws-keep',
      deviceId: 'tablet-a',
      domain: 'workspace',
      eventType: 'workspace.drill_graded',
      refs: { workspaceId: 'ws-keep', itemId: 'dr_001', materialFingerprint: 'workspace:ws-keep' },
      payload: { isCorrect: true },
    });
    await recordLearningEvent(db, DEFAULT_USER_ID, {
      eventId: 'evt-exam-keep',
      deviceId: 'tablet-a',
      domain: 'exam',
      eventType: 'exam.submitted',
      refs: { attemptId: 'attempt-keep', paperId: 'CET4-2025-12-1', materialFingerprint: 'exam:CET4-2025-12-1' },
      payload: { exam: 'CET4', answeredCount: 2 },
    });

    const profile = await computeFourDimensionProfile(db, DEFAULT_USER_ID);
    expect(profile.dims.eventActivity.totalEvents).toBe(7);
    expect(profile.dims.eventActivity.activeDevices).toBe(3);
    expect(profile.dims.eventActivity.byDomain).toEqual(
      expect.arrayContaining([
        { domain: 'listening', count: 1 },
        { domain: 'reading', count: 3 },
        { domain: 'writing', count: 1 },
        { domain: 'workspace', count: 1 },
        { domain: 'exam', count: 1 },
      ]),
    );

    const paused = await app.inject({
      method: 'PATCH',
      url: '/api/learning/state',
      payload: { recordingPaused: true },
    });
    expect(paused.statusCode, paused.body).toBe(200);
    expect(paused.json().recordingPaused).toBe(true);
    expect(paused.json().generation).toBe(2);

    const whilePaused = await app.inject({
      method: 'POST',
      url: '/api/learning/events/batch',
      payload: {
        generation: 2,
        events: [
          {
            eventId: 'evt-p-paused',
            domain: 'vocab',
            eventType: 'vocab.lookup',
            payload: { lemma: 'comply' },
          },
        ],
      },
    });
    expect(whilePaused.json()).toEqual({
      acceptedIds: ['evt-p-paused'],
      recordingPaused: true,
      generation: 2,
    });
    const suppressed = await recordLearningEvent(db, DEFAULT_USER_ID, {
      eventId: 'evt-p-server',
      domain: 'workspace',
      eventType: 'workspace.action',
      refs: { workspaceId: 'ws-paused' },
      payload: {},
    });
    expect(suppressed.suppressed).toBe(true);
    expect(Number((await db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM learning_events`))?.c)).toBe(7);

    const resumed = await patchLearningState(db, DEFAULT_USER_ID, { recordingPaused: false });
    expect(resumed.recordingPaused).toBe(false);
    expect(resumed.generation).toBe(3);

    const stale = await app.inject({
      method: 'POST',
      url: '/api/learning/events/batch',
      payload: {
        generation: 1,
        events: [
          {
            eventId: 'evt-p-stale',
            domain: 'reading',
            eventType: 'reading.choice_submitted',
            payload: { firstChoice: 'A' },
          },
        ],
      },
    });
    expect(stale.json()).toEqual({ acceptedIds: [], recordingPaused: false, generation: 3 });
    expect(Number((await db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM learning_events`))?.c)).toBe(7);

    const cleared = await app.inject({ method: 'DELETE', url: '/api/learning/events' });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json()).toMatchObject({ recordingPaused: false, generation: 4, recentFocus: [] });
    const kept = await db.query<{ event_id: string }>(`SELECT event_id FROM learning_events ORDER BY event_id ASC`);
    expect(kept.map((row) => row.event_id)).toEqual(['evt-exam-keep', 'evt-legacy-grade-1', 'evt-ws-keep']);
    const snap = await db.queryOne<{ independent_total: number | string; independent_correct: number | string }>(
      `SELECT independent_total, independent_correct FROM skill_snapshots WHERE user_id = $1 AND skill_id = 'reading.detail'`,
      [DEFAULT_USER_ID],
    );
    expect(Number(snap?.independent_total)).toBe(1);
    expect(Number(snap?.independent_correct)).toBe(1);

    const afterClear = await getLearningState(db, DEFAULT_USER_ID);
    expect(afterClear.events.map((event) => event.eventId).sort()).toEqual([
      'evt-exam-keep',
      'evt-legacy-grade-1',
      'evt-ws-keep',
    ]);
    expect(afterClear.recentFocus).toEqual([]);
  });

  it('recordLearningEvent is transaction-compatible for workspace sources and idempotent', async () => {
    await db.withTransaction(async (tx) => {
      const first = await recordLearningEvent(tx, DEFAULT_USER_ID, {
        eventId: 'evt-ws-1',
        domain: 'workspace',
        eventType: 'workspace.drill_submitted',
        refs: { workspaceId: 'ws-1', itemId: 'dr_001', materialFingerprint: 'workspace:ws-1' },
        payload: { itemNodeId: 'dr_001', isCorrect: true },
        epistemicState: 'observed',
      });
      expect(first.duplicated).toBe(false);
      const again = await recordLearningEvent(tx, DEFAULT_USER_ID, {
        eventId: 'evt-ws-1',
        domain: 'workspace',
        eventType: 'workspace.drill_submitted',
        refs: { workspaceId: 'ws-1', itemId: 'dr_001', materialFingerprint: 'workspace:ws-1' },
        payload: { itemNodeId: 'dr_001', isCorrect: true },
      });
      expect(again.duplicated).toBe(true);
    });
    await recordLearningEvent(db, DEFAULT_USER_ID, {
      eventId: 'earlier-on-another-device', domain: 'reading', eventType: 'reading.item_focused',
      refs: { itemId: 'item-48' }, payload: {}, occurredAtMs: Date.now() - 60_000,
    });
    const rows = await db.query(`SELECT event_id, domain, epistemic_state FROM learning_events WHERE event_id = 'evt-ws-1'`);
    expect(rows).toEqual([{ event_id: 'evt-ws-1', domain: 'workspace', epistemic_state: 'observed' }]);
    const ctx = await getLearningContext(db, DEFAULT_USER_ID);
    expect(ctx.recentFocus[0]).toMatchObject({
      eventId: 'evt-ws-1',
      domain: 'workspace',
      refs: { workspaceId: 'ws-1', itemId: 'dr_001' },
    });
  });

  it('exam submit writes authoritative exam.submitted and stage events without client upload', async () => {
    const START = 1_700_000_000_000;
    const env = { ...process.env, NODE_ENV: 'test', ENABLE_TEST_CLOCK: 'true', LLM_API_KEY: '' };
    const created = await runAsUser(DEFAULT_USER_ID, () =>
      createExamAttempt({
        db,
        exam: 'CET4',
        paperId: FIXTURE_EXAM_CET4_DEMO.paperId,
        nowMs: START,
        env,
      }),
    );
    expect(created.statusCode, JSON.stringify(created.body)).toBe(201);
    const { attemptId, tabLeaseToken } = created.body as { attemptId: string; tabLeaseToken: string };
    const submitted = await runAsUser(DEFAULT_USER_ID, () =>
      submitExamAttempt({
        db,
        attemptId,
        tabLeaseToken,
        nowMs: START + 15 * 60_000,
        env,
      }),
    );
    expect(submitted.statusCode, JSON.stringify(submitted.body)).toBe(200);
    const rows = await db.query<{ event_type: string; domain: string; payload_json: string }>(
      `SELECT event_type, domain, payload_json FROM learning_events
        WHERE user_id = $1 AND domain = 'exam'
        ORDER BY event_type ASC`,
      [DEFAULT_USER_ID],
    );
    const types = rows.map((row) => row.event_type);
    expect(types).toContain('exam.submitted');
    expect(types).toContain('exam.stage_completed');
    const submittedRow = rows.find((row) => row.event_type === 'exam.submitted');
    const payload = JSON.parse(submittedRow!.payload_json);
    expect(payload).toMatchObject({ exam: 'CET4', strictCompletionValid: true });
    expect(typeof payload.objectiveAccuracy).toBe('number');

    await runAsUser(DEFAULT_USER_ID, () => submitExamAttempt({ db, attemptId, tabLeaseToken, nowMs: START + 15 * 60_000, env }));
    const count = await db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM learning_events WHERE user_id = $1 AND event_type = 'exam.submitted'`,
      [DEFAULT_USER_ID],
    );
    expect(Number(count?.c)).toBe(1);
  });

  it('registers real migrations 0005/0006 in the migrator', async () => {
    const names = listKnownMigrationNames();
    expect(names).toEqual(
      expect.arrayContaining([
        'server/db/migrations/0001_core_schema.sql',
        'server/db/migrations/0004_core_media_assets.sql',
        'server/db/migrations/0005_learning_events_and_state.sql',
        'server/db/migrations/0006_ai_workspaces_and_skills.sql',
      ]),
    );
    const versions = listExpectedMigrations().map((migration) => migration.version);
    expect(versions).toEqual(expect.arrayContaining(['0005_learning_events_and_state', '0006_ai_workspaces_and_skills']));
    const tables = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = ANY(current_schemas(false))
          AND table_name = ANY($1::text[])`,
      [['learner_current_state', 'learning_workspaces', 'workspace_revisions', 'skill_versions']],
    );
    expect(tables.map((row) => row.table_name).sort()).toEqual(
      ['learner_current_state', 'learning_workspaces', 'skill_versions', 'workspace_revisions'].sort(),
    );
  });
});
