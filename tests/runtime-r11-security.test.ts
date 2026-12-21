import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { createTestDb } from '../server/db/database.js';
import { buildApp } from '../server/app.js';
import { pairDevice } from './helpers/auth.js';
import {
  listLockedSessionIds,
  runHasLockedContent,
  REDACTED_SESSION_TITLE,
} from '../server/services/tutor/history.js';
import { TutorRuntime } from '../server/services/tutor/runner.js';
import { enqueueAiJob, runTutorJobsOnce } from '../server/services/tutor/jobs.js';
import { initializePracticeScopeStates } from '../server/services/tutor/itemAccess.js';
import { PAGE_ACTIONS } from '../shared/ai/pageActions.js';

interface DispatchActive {
  abortController: AbortController;
  abortReason: string | null;
  clientActionWaiters: Map<string, (ack: Record<string, unknown>) => void>;
  pendingClientAction: unknown;
  subscribers: Set<() => void>;
  detachTimer: null;
  approvalWaiters: Map<string, (decision: string) => void>;
  finalized: boolean;
}

function makeAckActive(ack: { status: string; reason?: string }): DispatchActive {
  const abortController = new AbortController();
  const waiters = new Map<string, (ack: Record<string, unknown>) => void>();
  const originalSet = waiters.set.bind(waiters);
  waiters.set = ((key: string, value: (ack: Record<string, unknown>) => void) => {
    const result = originalSet(key, value);
    queueMicrotask(() => {
      value({
        actionId: key,
        clientSessionId: 'tab-ack',
        routeEpoch: 1,
        status: ack.status,
        ...(ack.reason ? { reason: ack.reason } : {}),
      });
    });
    return result;
  }) as typeof waiters.set;
  return {
    abortController,
    abortReason: null,
    clientActionWaiters: waiters,
    pendingClientAction: null,
    subscribers: new Set(),
    detachTimer: null,
    approvalWaiters: new Map(),
    finalized: false,
  };
}

describe('R11 runtime cross-channel answer firewall and real page-action ACK flow', () => {
  let db: DbClient;
  let app: FastifyInstance;
  const pairingCode = 'runtime-r11-security-code';
  const userId = 'local-learner-1';

  beforeEach(async () => {
    db = await createTestDb();
    app = await buildApp({
      db,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        INKPREP_PAIRING_CODE: pairingCode,
        INKPREP_AI_DISABLED: '1',
      },
      autoImportManifest: false,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
    await db?.close();
  });

  it('blocks old run SSE replay/session title while locked, then restores replay once the practice item is unlocked', async () => {
    const paperId = 'CET4-2025-12-1-sse-guard';
    const itemId = 'CET4-2025-12-1-sse-guard-46';
    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 120_000).toISOString();
    const attemptIso = new Date(nowMs - 30_000).toISOString();
    const device = await pairDevice(app, pairingCode, { deviceLabel: 'sse-guard-device' });

    await db.execute(
      `INSERT INTO papers
         (paper_id, exam_year, actual_exam_date, exam, source_index, current_paper_version, created_at, updated_at)
       VALUES ($1, 2025, '2025-12-13', 'CET4', 'sse-guard', 'v1', $2, $2)`,
      [paperId, oldIso],
    );
    await db.execute(
      `INSERT INTO materials (material_id, paper_id, type, template, review_state, updated_at)
       VALUES ('mat-sse-guard', $1, 'careful_reading', 'reading', 'reviewed', $2)`,
      [paperId, oldIso],
    );
    await db.execute(
      `INSERT INTO items
         (item_id, paper_id, paper_order, printed_no, section_material_id, type, updated_at)
       VALUES ($1, $2, 1, 46, 'mat-sse-guard', 'cet_reading', $3)`,
      [itemId, paperId, oldIso],
    );
    await db.execute(
      `INSERT INTO ai_sessions (session_id, user_id, title, summary_text, summary_dirty, created_at, updated_at)
       VALUES ('ses-sse-guard', $1, '为什么第46题选D的解析', '助手：答案是 D，依据第一段。', FALSE, $2, $2)`,
      [userId, oldIso],
    );
    await db.execute(
      `INSERT INTO ai_runs
         (run_id, session_id, user_id, status, model_alias, client_context_json,
          assistant_message_id, last_event_seq, created_at, updated_at)
       VALUES ('run-sse-old', 'ses-sse-guard', $1, 'completed', 'mock-local', $2::jsonb,
               'msg-sse-assistant', 2, $3, $3)`,
      [userId, JSON.stringify({ clientSessionId: 'tab-old', route: '/reading', routeEpoch: 1 }), oldIso],
    );
    await db.execute(
      `INSERT INTO ai_messages
         (message_id, session_id, user_id, run_id, role, content_md, reasoning_summary,
          attachments_json, scene_json, cards_json, referenced_items_json,
          provenance_kind, ai_status, model_alias, created_at)
       VALUES ('msg-sse-user', 'ses-sse-guard', $1, 'run-sse-old', 'user',
               '为什么第46题选D？', NULL, '[]'::jsonb, NULL, '[]'::jsonb, $2::jsonb,
               'ai_generated', 'user_input', NULL, $3)`,
      [userId, JSON.stringify([itemId]), oldIso],
    );
    await db.execute(
      `INSERT INTO ai_messages
         (message_id, session_id, user_id, run_id, role, content_md, reasoning_summary,
          attachments_json, scene_json, cards_json, referenced_items_json,
          provenance_kind, ai_status, model_alias, created_at)
       VALUES ('msg-sse-assistant', 'ses-sse-guard', $1, 'run-sse-old', 'assistant',
               '答案是 D，依据在第一段。', '推导出答案 D', '[{"kind":"stroke"}]'::jsonb,
               $2::jsonb, $3::jsonb, $4::jsonb,
               'ai_generated', 'verified_llm', 'mock-local', $5)`,
      [
        userId,
        JSON.stringify({ sceneId: 'scene-sse', version: '1.0', target: { paperId, itemId }, steps: [{ stepNo: 1, title: '证据', narration: '第一段', overlays: [] }] }),
        JSON.stringify([{ type: 'vocab_matrix', props: { entries: [{ term: 'evidence' }] } }]),
        JSON.stringify([itemId]),
        oldIso,
      ],
    );
    await db.execute(
      `INSERT INTO ai_tool_calls
         (call_id, run_id, user_id, tool_name, is_write_tool, args_jsonb, result_jsonb, status)
       VALUES ('tc-sse-guard', 'run-sse-old', $1, 'get_item_detail', FALSE, $2::jsonb, $3::jsonb, 'succeeded')`,
      [
        userId,
        JSON.stringify({ itemId }),
        JSON.stringify({ ok: true, itemId, answerKey: 'D', evidenceExcerpt: '第一段' }),
      ],
    );
    await db.execute(
      `INSERT INTO ai_run_events (run_id, seq, event_type, payload_jsonb)
       VALUES ('run-sse-old', 1, 'text_delta', $1::jsonb),
              ('run-sse-old', 2, 'tool_call_result', $2::jsonb)`,
      [
        JSON.stringify({ runId: 'run-sse-old', delta: '答案是 D，依据第一段。' }),
        JSON.stringify({ runId: 'run-sse-old', toolName: 'get_item_detail', result: { itemId, answerKey: 'D' } }),
      ],
    );
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-sse-guard', $1, $2, 'v1', 'CET4', 'practice', 'in_progress', $3, $4)`,
      [userId, paperId, nowMs - 30_000, attemptIso],
    );
    await initializePracticeScopeStates(db, 'att-sse-guard', [itemId], attemptIso);

    // Locked practice: session title/list/detail and old SSE run must not leak the answer.
    const sessionDetailLocked = await app.inject({
      method: 'GET',
      url: '/api/ai/sessions/ses-sse-guard',
      headers: { cookie: device.cookie },
    });
    expect(sessionDetailLocked.statusCode).toBe(200);
    expect(sessionDetailLocked.json().session.title).toBe(REDACTED_SESSION_TITLE);
    expect(sessionDetailLocked.body).not.toContain('答案是 D');
    const lockedMessages = sessionDetailLocked.json().messages as Array<Record<string, unknown>>;
    const lockedAssistant = lockedMessages.find((m) => m.messageId === 'msg-sse-assistant');
    expect(lockedAssistant).toMatchObject({
      redacted: true,
      reasoningSummary: null,
      attachments: [],
      scene: null,
      cards: [],
    });

    const sessionListLocked = await app.inject({
      method: 'GET',
      url: '/api/ai/sessions',
      headers: { cookie: device.cookie },
    });
    expect(sessionListLocked.statusCode).toBe(200);
    const listed = sessionListLocked.json().sessions as Array<{ sessionId: string; title: string }>;
    expect(listed.find((s) => s.sessionId === 'ses-sse-guard')?.title).toBe(REDACTED_SESSION_TITLE);
    expect(await listLockedSessionIds(db, userId)).toContain('ses-sse-guard');

    const replayLocked = await app.inject({
      method: 'GET',
      url: '/api/ai/runs/run-sse-old/stream?afterSeq=0',
      headers: { cookie: device.cookie },
    });
    expect(replayLocked.statusCode).toBe(403);
    expect(replayLocked.json().error).toBe('RUN_ANSWER_LOCKED');
    expect(replayLocked.body).not.toContain('答案是 D');
    expect(replayLocked.body).not.toContain('answerKey');

    // Summary job must not persist folded answers while the practice is locked.
    await enqueueAiJob(db, {
      queueLane: 'maintenance',
      jobType: 'session_summarize',
      userId,
      dedupeKey: 'session_summarize:ses-sse-guard:locked',
      payload: { sessionId: 'ses-sse-guard' },
    });
    await runTutorJobsOnce(db, { jobTypes: ['session_summarize'], limit: 1, env: {} });
    const summaryLocked = await db.queryOne<{ summary_text: string | null; summary_dirty: boolean }>(
      `SELECT summary_text, summary_dirty FROM ai_sessions WHERE session_id = 'ses-sse-guard'`,
    );
    expect(summaryLocked?.summary_text).toBeNull();
    expect(summaryLocked?.summary_dirty).toBe(true);

    // A current run created during the active practice is allowed (safe Socratic hints).
    const currentRunLockedContent = await runHasLockedContent(db, userId, {
      run_id: 'run-sse-old',
      status: 'streaming',
      created_at: new Date(nowMs).toISOString(),
      client_context_json: { itemId },
    });
    expect(currentRunLockedContent).toBe(false);

    // Unlocked/authorized practice: title is restored, messages and SSE replay work again.
    await db.execute(
      `UPDATE attempt_item_states
          SET checked_at = $2, updated_at = $2
        WHERE attempt_id = 'att-sse-guard' AND item_id = $1`,
      [itemId, new Date(nowMs + 1_000).toISOString()],
    );
    expect(await listLockedSessionIds(db, userId)).not.toContain('ses-sse-guard');
    const sessionDetailUnlocked = await app.inject({
      method: 'GET',
      url: '/api/ai/sessions/ses-sse-guard',
      headers: { cookie: device.cookie },
    });
    expect(sessionDetailUnlocked.statusCode).toBe(200);
    expect(sessionDetailUnlocked.json().session.title).toBe('为什么第46题选D的解析');
    expect(sessionDetailUnlocked.body).toContain('答案是 D');
    await enqueueAiJob(db, {
      queueLane: 'maintenance',
      jobType: 'session_summarize',
      userId,
      dedupeKey: 'session_summarize:ses-sse-guard:unlocked',
      payload: { sessionId: 'ses-sse-guard' },
    });
    await runTutorJobsOnce(db, { jobTypes: ['session_summarize'], limit: 1, env: {} });
    const summaryUnlocked = await db.queryOne<{ summary_text: string | null; summary_dirty: boolean }>(
      `SELECT summary_text, summary_dirty FROM ai_sessions WHERE session_id = 'ses-sse-guard'`,
    );
    expect(summaryUnlocked?.summary_text).toContain('答案是 D');
    expect(summaryUnlocked?.summary_dirty).toBe(false);
    const replayUnlocked = await app.inject({
      method: 'GET',
      url: '/api/ai/runs/run-sse-old/stream?afterSeq=0',
      headers: { cookie: device.cookie },
    });
    expect(replayUnlocked.statusCode).toBe(200);
    expect(replayUnlocked.body).toContain('event: text_delta');
    expect(replayUnlocked.body).toContain('答案是 D');

    // Completed attempt: replay remains available even without any unlock row change.
    await db.execute(
      `UPDATE attempts SET status = 'submitted', submitted_at = $1 WHERE attempt_id = 'att-sse-guard'`,
      [new Date(nowMs + 2_000).toISOString()],
    );
    expect(await listLockedSessionIds(db, userId)).toEqual(new Set());
    const replayAfterPractice = await app.inject({
      method: 'GET',
      url: '/api/ai/runs/run-sse-old/stream?afterSeq=0',
      headers: { cookie: device.cookie },
    });
    expect(replayAfterPractice.statusCode).toBe(200);
  });

  it('streams rejected/deferred pageAction ACK back into tool results and run events', async () => {
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO ai_sessions (session_id, user_id, title, created_at, updated_at)
       VALUES ('ses-ack-test', $1, 'ACK 回流', $2, $2)`,
      [userId, nowIso],
    );
    await db.execute(
      `INSERT INTO ai_runs
         (run_id, session_id, user_id, status, model_alias, route_epoch, client_context_json, created_at, updated_at)
       VALUES ('run-ack-test', 'ses-ack-test', $1, 'streaming', 'mock-local', 1,
               '{"clientSessionId":"tab-ack","route":"/listening","routeEpoch":1}'::jsonb, $2, $2)`,
      [userId, nowIso],
    );
    const runtime = new TutorRuntime(db, {
      ...process.env,
      INKPREP_TUTOR_CLIENT_ACTION_TIMEOUT_MS: '500',
    });
    type DispatchFn = (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
    const dispatch = (
      runtime as unknown as { dispatchClientAction: DispatchFn }
    ).dispatchClientAction.bind(runtime);
    const runRow = { run_id: 'run-ack-test', route_epoch: 1 };
    const clientContext = { clientSessionId: 'tab-ack', route: '/listening', routeEpoch: 1 };

    const rejectedActive = makeAckActive({ status: 'rejected', reason: 'AUTOPLAY_BLOCKED' });
    const rejected = await dispatch({
      run: runRow,
      runId: 'run-ack-test',
      userId,
      active: rejectedActive,
      toolName: 'audio_play_cue_loop',
      toolCallId: 'call-ack-1',
      action: PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
      args: { cueId: 'cue-r11-1' },
      clientContext,
    });
    expect(rejected).toMatchObject({
      ok: false,
      status: 'rejected',
      error: 'CLIENT_ACTION_REJECTED',
      reason: 'AUTOPLAY_BLOCKED',
    });

    const deferredActive = makeAckActive({ status: 'deferred' });
    const deferred = await dispatch({
      run: runRow,
      runId: 'run-ack-test',
      userId,
      active: deferredActive,
      toolName: 'clear_teaching_scene',
      toolCallId: 'call-ack-2',
      action: PAGE_ACTIONS.CLEAR_SCENE,
      args: {},
      clientContext,
    });
    expect(deferred).toMatchObject({ ok: false, status: 'deferred', error: 'ACTION_DEFERRED' });

    const events = await db.query<{ event_type: string; payload_jsonb: Record<string, unknown> }>(
      `SELECT event_type, payload_jsonb FROM ai_run_events WHERE run_id = 'run-ack-test' ORDER BY seq ASC`,
    );
    const dispatchedEvents = events.filter((event) => event.event_type === 'client_action_dispatched');
    expect(dispatchedEvents).toHaveLength(2);
    expect(dispatchedEvents[0].payload_jsonb).toMatchObject({
      action: PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
      requiresAck: true,
      args: { cueId: 'cue-r11-1' },
    });
    expect(dispatchedEvents[1].payload_jsonb).toMatchObject({
      action: PAGE_ACTIONS.CLEAR_SCENE,
      requiresAck: true,
      args: {},
    });
    const ackEvents = events.filter((event) => event.event_type === 'client_action_ack');
    expect(ackEvents).toHaveLength(2);
    expect(ackEvents[0].payload_jsonb).toMatchObject({ status: 'rejected', reason: 'AUTOPLAY_BLOCKED' });
    expect(ackEvents[1].payload_jsonb).toMatchObject({ status: 'deferred' });
    expect(rejectedActive.pendingClientAction).toBeNull();
    expect(deferredActive.pendingClientAction).toBeNull();
    const runAfter = await db.queryOne<{ status: string }>(
      `SELECT status FROM ai_runs WHERE run_id = 'run-ack-test'`,
    );
    expect(runAfter?.status).toBe('streaming');
  });
});
