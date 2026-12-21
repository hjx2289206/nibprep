import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../server/db/database.js';
import { createTestDb } from '../server/db/database.js';
import {
  buildToolStepFromRow,
  describeToolArgs,
  describeToolResult,
  extractToolStepAck,
  isHistoryLockExemptTool,
  isToolResultSuccess,
} from '../server/services/tutor/toolSteps.js';
import {
  formatThinkingSummary,
  shouldEnableDeepThinking,
} from '../server/services/tutor/thinkingPolicy.js';
import {
  listLockedSessionIds,
  listSessionMessages,
  runHasLockedContent,
} from '../server/services/tutor/history.js';
import { buildApp } from '../server/app.js';
import { pairDevice } from './helpers/auth.js';

describe('AI Harness tool steps and thinking policy', () => {
  it('summarizes tool args/results without leaking private text, answers or evidence', () => {
    const privateStatement = '我的私密记忆：答案是 D 因为第二段';
    const argsSummary = describeToolArgs('memory_save_fact', {
      statement: privateStatement,
      category: 'preference',
    });
    expect(argsSummary).toContain('preference');
    expect(argsSummary).not.toContain('私密记忆');
    expect(argsSummary).not.toContain('答案');

    const guidanceArgs = describeToolArgs('guidance_save_personal_override', {
      itemId: 'CET4-2025-12-1-46',
      explanationMd: '答案是 D，原文证据在第二段。',
    });
    expect(guidanceArgs).toContain('CET4-2025-12-1-46');
    expect(guidanceArgs).not.toContain('答案是 D');

    const sceneArgs = describeToolArgs('present_teaching_scene', {
      target: { paperId: 'CET4-2025-12-1', itemId: 'CET4-2025-12-1-46' },
      sceneId: 'scene-1',
      stepCount: 2,
      steps: [{ narration: '答案 D 在这一段' }],
    });
    expect(sceneArgs).toContain('CET4-2025-12-1-46');
    expect(sceneArgs).toContain('2 步');
    expect(sceneArgs).not.toContain('答案');

    const itemDetail = describeToolResult('get_item_detail', {
      ok: true,
      itemId: 'CET4-2025-12-1-46',
      answerKey: 'D',
      evidenceExcerpt: '原文证据句',
      stem: '题干原文',
      answerUnlocked: true,
    });
    expect(itemDetail).toContain('答案已解锁');
    expect(itemDetail).not.toContain('原文证据句');
    expect(itemDetail).not.toContain('answerKey');
    expect(itemDetail).not.toContain('题干原文');
    expect(itemDetail).not.toContain(' D ');

    const deferred = {
      ok: false,
      status: 'deferred',
      error: 'ACTION_DEFERRED',
      actionId: 'act-1',
      action: 'audio.play_cue_loop',
      message: '稍后执行',
    };
    expect(isToolResultSuccess(deferred)).toBe(false);
    expect(isToolResultSuccess({ ok: true })).toBe(true);
    expect(isToolResultSuccess({ ok: false, status: 'applied' })).toBe(false);
    expect(extractToolStepAck('audio_play_cue_loop', deferred)).toMatchObject({
      status: 'deferred',
      deferredByStylus: false,
    });
    expect(describeToolResult('audio_play_cue_loop', deferred)).toBe('页面暂缓执行，尚未生效');
    expect(
      describeToolResult('audio_play_cue_loop', {
        ok: false,
        status: 'rejected',
        error: 'CLIENT_ACTION_REJECTED',
        reason: 'AUTOPLAY_BLOCKED',
      }),
    ).toBe('浏览器拦截自动播放，未执行');
    expect(
      describeToolResult('audio_set_rate', {
        ok: true,
        status: 'applied',
        mode: 'applied',
      }, { rate: 0.85 }),
    ).toContain('0.85x');
  });

  it('never reports failed/deferred/replayed-as-failed rows as success', () => {
    const started = new Date(1_700_000_000_000);
    const finished = new Date(1_700_000_000_123);
    const falseSuccess = buildToolStepFromRow({
      call_id: 'tc-false-success',
      tool_name: 'get_item_detail',
      status: 'succeeded',
      args_jsonb: JSON.stringify({ itemId: 'CET4-2025-12-1-46' }),
      result_jsonb: JSON.stringify({ ok: false, error: 'ITEM_NOT_FOUND' }),
      created_at: started,
      finished_at: finished,
    });
    expect(falseSuccess).toMatchObject({
      callId: 'tc-false-success',
      toolCallId: null,
      toolName: 'get_item_detail',
      side: 'server',
      status: 'succeeded',
      ok: false,
      error: 'ITEM_NOT_FOUND',
      durationMs: 123,
    });
    expect(falseSuccess.resultSummary).toContain('未完成');

    const deferred = buildToolStepFromRow({
      call_id: 'tc-deferred',
      tool_name: 'audio_play_cue_loop',
      status: 'failed',
      args_jsonb: JSON.stringify({ cueId: 'cue-1', startMs: 1000, endMs: 2500, rate: 0.85 }),
      result_jsonb: JSON.stringify({
        ok: false,
        status: 'deferred',
        error: 'ACTION_DEFERRED',
        actionId: 'act-2',
        action: 'audio.play_cue_loop',
      }),
      created_at: started,
      finished_at: finished,
    });
    expect(deferred).toMatchObject({
      side: 'client',
      status: 'failed',
      ok: false,
      error: 'ACTION_DEFERRED',
      durationMs: 123,
    });
    expect(deferred.argsSummary).toContain('cue-1');
    expect(deferred.ack?.status).toBe('deferred');
    expect(deferred.resultSummary).toBe('页面暂缓执行，尚未生效');

    const pending = buildToolStepFromRow({
      call_id: 'tc-pending',
      tool_name: 'get_item_detail',
      status: 'running',
      args_jsonb: JSON.stringify({ itemId: 'CET4-2025-12-1-46' }),
      result_jsonb: null,
      created_at: started,
      finished_at: null,
    });
    expect(pending).toMatchObject({
      status: 'running',
      ok: false,
      error: null,
      resultSummary: null,
      durationMs: null,
      finishedAt: null,
    });
  });

  it('defaults to normal mode and only enables thinking for complex diagnosis/writing tasks', () => {
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '解释一下 abandon 这个词',
        skillId: null,
        route: '/ai',
      }),
    ).toBe(false);
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '播放第三句再听一遍',
        skillId: 'listening/intensive-listening',
        route: '/listening',
      }),
    ).toBe(false);
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '帮我分析刚才第一段听力为什么做错了',
        skillId: null,
        route: '/listening',
      }),
    ).toBe(true);
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '请看下这篇作文',
        skillId: null,
        route: '/writing',
      }),
    ).toBe(true);
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '继续',
        skillId: 'general/mistake-diagnosis-drill',
        route: '/ai',
      }),
    ).toBe(true);
    expect(
      shouldEnableDeepThinking({
        provider: 'local',
        message: '帮我诊断为什么这道题总是错',
        skillId: null,
        route: '/ai',
      }),
    ).toBe(false);
    expect(formatThinkingSummary(1200)).toBe('已深度思考 1.2s');
  });
});

describe('AI Harness history timeline redaction and toolSteps', () => {
  let db: DbClient;
  const userId = 'local-learner-1';
  const paperId = 'CET4-2025-12-1-harness-test';
  const itemId = `${paperId}-46`;
  const sessionId = 'ses-harness-timeline';
  const runId = 'run-harness-timeline';

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db?.close();
  });

  it('clears all toolSteps when locked (even if only tool calls reference the item) and returns safe steps when unlocked', async () => {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const t0 = new Date(startedMs - 5000);
    const t1 = new Date(t0.getTime() + 120);
    const t2 = new Date(t0.getTime() + 500);
    const t3 = new Date(t0.getTime() + 545);
    await db.execute(
      `INSERT INTO papers
         (paper_id, exam_year, actual_exam_date, exam, source_index, current_paper_version, created_at, updated_at)
       VALUES ($1, 2025, '2025-12-13', 'CET4', 'harness-test', 'v1', $2, $2)`,
      [paperId, startedIso],
    );
    await db.execute(
      `INSERT INTO materials (material_id, paper_id, type, template, review_state, updated_at)
       VALUES ('mat-harness-test', $1, 'careful_reading', 'reading', 'reviewed', $2)`,
      [paperId, startedIso],
    );
    await db.execute(
      `INSERT INTO items
         (item_id, paper_id, paper_order, printed_no, section_material_id, type, updated_at)
       VALUES ($1, $2, 1, 46, 'mat-harness-test', 'cet_reading', $3)`,
      [itemId, paperId, startedIso],
    );
    await db.execute(
      `INSERT INTO ai_sessions (session_id, user_id, title, created_at, updated_at)
       VALUES ($1, $2, 'Harness 历史', $3, $3)`,
      [sessionId, userId, startedIso],
    );
    await db.execute(
      `INSERT INTO ai_runs
         (run_id, session_id, user_id, status, model_alias, assistant_message_id, last_event_seq, created_at, updated_at)
       VALUES ($1, $2, $3, 'completed', 'mock-local', 'msg-harness-assistant', 0, $4, $4)`,
      [runId, sessionId, userId, startedIso],
    );
    await db.execute(
      `INSERT INTO ai_messages
         (message_id, session_id, user_id, run_id, role, content_md, reasoning_summary,
          referenced_items_json, provenance_kind, ai_status, model_alias, created_at)
       VALUES ('msg-harness-assistant', $1, $2, $3, 'assistant',
               '这道题答案是 D，依据在第二段。', '已深度思考 1.2s', '[]'::jsonb,
               'ai_generated', 'verified_llm', 'mock-local', $4)`,
      [sessionId, userId, runId, startedIso],
    );
    await db.execute(
      `INSERT INTO ai_tool_calls
         (call_id, run_id, user_id, tool_name, is_write_tool, args_jsonb, result_jsonb, status, created_at, finished_at)
       VALUES
         ('tc-harness-1', $1, $2, 'get_item_detail', FALSE, $3::jsonb, $4::jsonb, 'succeeded', $5, $6),
         ('tc-harness-2', $1, $2, 'audio_play_cue_loop', FALSE, $7::jsonb, $8::jsonb, 'failed', $5, $9)`,
      [
        runId,
        userId,
        JSON.stringify({ itemId }),
        JSON.stringify({
          ok: true,
          itemId,
          answerKey: 'D',
          evidenceExcerpt: '原文证据句',
          answerUnlocked: true,
        }),
        t0,
        t1,
        JSON.stringify({ cueId: 'cue-1', startMs: 1000, endMs: 2500, rate: 0.85 }),
        JSON.stringify({
          ok: false,
          status: 'deferred',
          error: 'ACTION_DEFERRED',
          actionId: 'act-2',
          action: 'audio.play_cue_loop',
        }),
        t3,
      ],
    );
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-harness', $1, $2, 'v1', 'CET4', 'practice', 'in_progress', $3, $4)`,
      [userId, paperId, startedMs - 1000, startedIso],
    );
    await db.execute(
      `INSERT INTO attempt_item_states (attempt_id, item_id, hint_level, updated_at)
       VALUES ('att-harness', $1, 0, $2)`,
      [itemId, startedIso],
    );

    const locked = await listSessionMessages(db, userId, sessionId, {});
    expect(locked).toHaveLength(1);
    expect(locked[0]).toMatchObject({
      redacted: true,
      reasoningSummary: null,
      toolSteps: [],
    });
    expect(locked[0].contentMd).toContain('已折叠');
    expect(JSON.stringify(locked[0])).not.toContain('原文证据句');
    expect(await listLockedSessionIds(db, userId)).toContain(sessionId);

    await db.execute(
      `UPDATE attempt_item_states SET checked_at = $2, updated_at = $2
       WHERE attempt_id = 'att-harness' AND item_id = $1`,
      [itemId, startedIso],
    );
    expect(await listLockedSessionIds(db, userId)).not.toContain(sessionId);

    const unlocked = await listSessionMessages(db, userId, sessionId, {});
    expect(unlocked[0].redacted).toBeUndefined();
    expect(unlocked[0].toolSteps).toHaveLength(2);
    const [itemStep, audioStep] = unlocked[0].toolSteps;
    expect(itemStep).toMatchObject({
      callId: 'tc-harness-1',
      toolCallId: null,
      toolName: 'get_item_detail',
      side: 'server',
      risk: 'read',
      status: 'succeeded',
      ok: true,
      error: null,
      durationMs: 120,
      startedAt: t0.toISOString(),
      finishedAt: t1.toISOString(),
      ack: null,
    });
    expect(itemStep.argsSummary).toContain(itemId);
    expect(itemStep.resultSummary).toContain('答案已解锁');
    expect(JSON.stringify(unlocked[0].toolSteps)).not.toContain('原文证据句');
    expect(JSON.stringify(unlocked[0].toolSteps)).not.toContain('answerKey');

    expect(audioStep).toMatchObject({
      callId: 'tc-harness-2',
      toolName: 'audio_play_cue_loop',
      side: 'client',
      status: 'failed',
      ok: false,
      error: 'ACTION_DEFERRED',
      durationMs: 545,
    });
    expect(audioStep.ack).toMatchObject({
      status: 'deferred',
      reason: null,
      deferredByStylus: false,
    });
    expect(audioStep.resultSummary).toBe('页面暂缓执行，尚未生效');
  });

  it('does not lock messages or session titles for pure get_current_learning_state focus metadata, while other tools stay guarded', async () => {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const oldIso = new Date(startedMs - 60_000).toISOString();
    const t0 = new Date(startedMs - 500);
    const t1 = new Date(startedMs - 400);
    const paperId = 'CET4-2025-12-1-focus-guard';
    const itemId = `${paperId}-46`;
    const sessionId = 'ses-focus-safe';
    const runId = 'run-focus-safe';
    await db.execute(
      `INSERT INTO papers
         (paper_id, exam_year, actual_exam_date, exam, source_index, current_paper_version, created_at, updated_at)
       VALUES ($1, 2025, '2025-12-13', 'CET4', 'focus-guard', 'v1', $2, $2)`,
      [paperId, oldIso],
    );
    await db.execute(
      `INSERT INTO materials (material_id, paper_id, type, template, review_state, updated_at)
       VALUES ('mat-focus-guard', $1, 'careful_reading', 'reading', 'reviewed', $2)`,
      [paperId, oldIso],
    );
    await db.execute(
      `INSERT INTO items
         (item_id, paper_id, paper_order, printed_no, section_material_id, type, updated_at)
       VALUES ($1, $2, 1, 46, 'mat-focus-guard', 'cet_reading', $3)`,
      [itemId, paperId, oldIso],
    );
    await db.execute(
      `INSERT INTO ai_sessions (session_id, user_id, title, created_at, updated_at)
       VALUES ($1, $2, '当前题型询问', $3, $3)`,
      [sessionId, userId, oldIso],
    );
    await db.execute(
      `INSERT INTO ai_runs
         (run_id, session_id, user_id, status, model_alias, assistant_message_id, last_event_seq,
          client_context_json, created_at, updated_at)
       VALUES ($1, $2, $3, 'completed', 'mock-local', 'msg-focus-safe-assistant', 2, $4::jsonb, $5, $5)`,
      [runId, sessionId, userId, JSON.stringify({ route: '/ai' }), oldIso],
    );
    await db.execute(
      `INSERT INTO ai_messages
         (message_id, session_id, user_id, run_id, role, content_md, reasoning_summary,
          referenced_items_json, provenance_kind, ai_status, model_alias, created_at)
       VALUES ('msg-focus-safe-assistant', $1, $2, $3, 'assistant',
               '当前最近学习焦点在阅读题，建议先定位原文。', NULL, '[]'::jsonb,
               'ai_generated', 'verified_llm', 'mock-local', $4)`,
      [sessionId, userId, runId, startedIso],
    );
    await db.execute(
      `INSERT INTO ai_tool_calls
         (call_id, run_id, user_id, tool_name, is_write_tool, args_jsonb, result_jsonb,
          status, created_at, finished_at)
       VALUES ('tc-focus-safe', $1, $2, 'get_current_learning_state', FALSE, '{}'::jsonb, $3::jsonb,
               'succeeded', $4, $5)`,
      [
        runId,
        userId,
        JSON.stringify({
          ok: true,
          recordingPaused: false,
          recentFocus: [
            {
              eventId: 'evt-focus-1',
              domain: 'reading',
              eventType: 'reading.practice_started',
              refs: { paperId, itemId },
              payload: {},
              epistemicState: 'observed',
              occurredAtMs: startedMs,
              receivedAt: startedIso,
            },
          ],
        }),
        t0,
        t1,
      ],
    );
    // Legacy event payload shape also carried get_current_learning_state result itemId.
    await db.execute(
      `INSERT INTO ai_run_events (run_id, seq, event_type, payload_jsonb)
       VALUES ($1, 1, 'tool_call_requested', $2::jsonb),
              ($1, 2, 'tool_call_result', $3::jsonb)`,
      [
        runId,
        JSON.stringify({ runId, toolCallId: 'call_focus', toolName: 'get_current_learning_state' }),
        JSON.stringify({
          runId,
          toolCallId: 'call_focus',
          toolName: 'get_current_learning_state',
          result: { recentFocus: [{ refs: { itemId } }] },
        }),
      ],
    );
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-focus-guard', $1, $2, 'v1', 'CET4', 'practice', 'in_progress', $3, $4)`,
      [userId, paperId, startedMs, startedIso],
    );
    await db.execute(
      `INSERT INTO attempt_item_states (attempt_id, item_id, hint_level, updated_at)
       VALUES ('att-focus-guard', $1, 0, $2)`,
      [itemId, startedIso],
    );

    expect(isHistoryLockExemptTool('get_current_learning_state')).toBe(true);
    expect(isHistoryLockExemptTool('get_item_detail')).toBe(false);

    const views = await listSessionMessages(db, userId, sessionId, {});
    expect(views).toHaveLength(1);
    expect(views[0].redacted).toBeUndefined();
    expect(views[0].toolSteps).toHaveLength(1);
    expect(views[0].toolSteps[0]).toMatchObject({
      callId: 'tc-focus-safe',
      toolName: 'get_current_learning_state',
      status: 'succeeded',
      ok: true,
    });
    expect(views[0].toolSteps[0].resultSummary).not.toContain(itemId);
    expect(views[0].toolSteps[0].resultSummary).toContain('已读取最近学习焦点');
    expect(await listLockedSessionIds(db, userId)).not.toContain(sessionId);
    expect(
      await runHasLockedContent(db, userId, {
        run_id: runId,
        status: 'completed',
        created_at: oldIso,
        client_context_json: { route: '/ai' },
      }),
    ).toBe(false);

    // Any other tool touching the locked item must still fold history immediately.
    await db.execute(
      `INSERT INTO ai_tool_calls
         (call_id, run_id, user_id, tool_name, is_write_tool, args_jsonb, result_jsonb,
          status, created_at, finished_at)
       VALUES ('tc-focus-detail', $1, $2, 'get_item_detail', FALSE, $3::jsonb, $4::jsonb,
               'failed', $5, $6)`,
      [
        runId,
        userId,
        JSON.stringify({ itemId }),
        JSON.stringify({ ok: false, error: 'ITEM_NOT_FOUND' }),
        t0,
        t1,
      ],
    );
    const lockedViews = await listSessionMessages(db, userId, sessionId, {});
    expect(lockedViews[0]).toMatchObject({ redacted: true, toolSteps: [] });
    expect(await listLockedSessionIds(db, userId)).toContain(sessionId);
    expect(
      await runHasLockedContent(db, userId, {
        run_id: runId,
        status: 'completed',
        created_at: oldIso,
        client_context_json: { route: '/ai' },
      }),
    ).toBe(true);
  });

  it('does not fold unlocked-focused chats because of unrelated visibleAnchors, while explicit locked item context still locks', async () => {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const oldIso = new Date(startedMs - 60_000).toISOString();
    const paperId = 'CET4-2025-12-1-anchor-guard';
    const unlockedItem = `${paperId}-46`;
    const lockedItem = `${paperId}-47`;
    const attemptId = 'att-anchor-guard';
    await db.execute(
      `INSERT INTO papers
         (paper_id, exam_year, actual_exam_date, exam, source_index, current_paper_version, created_at, updated_at)
       VALUES ($1, 2025, '2025-12-13', 'CET4', 'anchor-guard', 'v1', $2, $2)`,
      [paperId, oldIso],
    );
    await db.execute(
      `INSERT INTO materials (material_id, paper_id, type, template, review_state, updated_at)
       VALUES ('mat-anchor-guard', $1, 'careful_reading', 'reading', 'reviewed', $2)`,
      [paperId, oldIso],
    );
    for (const [idx, itemId] of [unlockedItem, lockedItem].entries()) {
      await db.execute(
        `INSERT INTO items
           (item_id, paper_id, paper_order, printed_no, section_material_id, type, updated_at)
         VALUES ($1, $2, $3, $4, 'mat-anchor-guard', 'cet_reading', $5)`,
        [itemId, paperId, idx + 1, 46 + idx, oldIso],
      );
    }
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ($1, $2, $3, 'v1', 'CET4', 'practice', 'in_progress', $4, $5)`,
      [attemptId, userId, paperId, startedMs - 1000, startedIso],
    );
    await db.execute(
      `INSERT INTO attempt_item_states (attempt_id, item_id, hint_level, checked_at, updated_at)
       VALUES ($1, $2, 0, $3, $3)`,
      [attemptId, unlockedItem, startedIso],
    );
    const pairingCode = 'anchor-guard-pairing';
    const app = await buildApp({
      db,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        INKPREP_PAIRING_CODE: pairingCode,
        INKPREP_AI_DISABLED: '1',
        LLM_API_KEY: '',
      },
      autoImportManifest: false,
    });
    await app.ready();
    try {
      const device = await pairDevice(app, pairingCode, { deviceLabel: 'anchor-guard-device' });
      const submitAndWait = async (
        payload: Record<string, unknown>,
      ): Promise<{ runId: string; sessionId: string }> => {
        const runRes = await app.inject({
          method: 'POST',
          url: '/api/ai/runs',
          headers: { cookie: device.cookie },
          payload,
        });
        expect(runRes.statusCode, runRes.body).toBe(202);
        const created = runRes.json() as { runId: string; sessionId: string; streamUrl: string };
        const streamRes = await app.inject({
          method: 'GET',
          url: created.streamUrl,
          headers: { cookie: device.cookie },
        });
        expect(streamRes.statusCode).toBe(200);
        expect(streamRes.body).toContain('event: run_finished');
        return { runId: created.runId, sessionId: created.sessionId };
      };
      const messageItemIds = async (sessionId: string): Promise<{ user: string[]; assistant: string[] }> => {
        const rows = await db.query<{ role: string; referenced_items_json: unknown }>(
          `SELECT role, referenced_items_json FROM ai_messages
            WHERE session_id = $1 ORDER BY created_at ASC, message_id ASC`,
          [sessionId],
        );
        const parseRefs = (raw: unknown): string[] => {
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
        };
        return {
          user: parseRefs(rows.find((row) => row.role === 'user')?.referenced_items_json ?? []),
          assistant: parseRefs(rows.find((row) => row.role === 'assistant')?.referenced_items_json ?? []),
        };
      };

      const visibleAnchors = { itemIds: [unlockedItem, lockedItem] };
      const unlockedRun = await submitAndWait({
        message: '帮我梳理仔细阅读的定位方法',
        clientRequestId: 'anchor-unlocked-focus',
        clientContext: {
          route: '/ai',
          paperId,
          attemptId,
          itemId: unlockedItem,
          visibleAnchors,
        },
      });
      const unlockedRefs = await messageItemIds(unlockedRun.sessionId);
      expect(unlockedRefs.user).toContain(unlockedItem);
      expect(unlockedRefs.user).not.toContain(lockedItem);
      expect(unlockedRefs.assistant).toContain(unlockedItem);
      expect(unlockedRefs.assistant).not.toContain(lockedItem);
      const unlockedMessages = await listSessionMessages(db, userId, unlockedRun.sessionId, {});
      expect(unlockedMessages.some((message) => message.redacted === true)).toBe(false);
      expect(await listLockedSessionIds(db, userId)).not.toContain(unlockedRun.sessionId);
      const unlockedRunRow = await db.queryOne<Record<string, unknown>>(
        `SELECT * FROM ai_runs WHERE run_id = $1`,
        [unlockedRun.runId],
      );
      expect(await runHasLockedContent(db, userId, unlockedRunRow as never)).toBe(false);

      // Explicit context on the locked item still folds history (strict practice firewall).
      const lockedRun = await submitAndWait({
        message: '这道第 47 题怎么定位原文？',
        clientRequestId: 'anchor-locked-focus',
        clientContext: {
          route: '/ai',
          paperId,
          attemptId,
          itemId: lockedItem,
          visibleAnchors,
        },
      });
      const lockedRefs = await messageItemIds(lockedRun.sessionId);
      expect(lockedRefs.assistant).toContain(lockedItem);
      const lockedMessages = await listSessionMessages(db, userId, lockedRun.sessionId, {});
      expect(lockedMessages.some((message) => message.redacted === true)).toBe(true);
      expect(await listLockedSessionIds(db, userId)).toContain(lockedRun.sessionId);
      const lockedRunRow = await db.queryOne<Record<string, unknown>>(
        `SELECT * FROM ai_runs WHERE run_id = $1`,
        [lockedRun.runId],
      );
      expect(await runHasLockedContent(db, userId, lockedRunRow as never)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
