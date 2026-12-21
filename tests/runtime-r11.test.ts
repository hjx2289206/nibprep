import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../server/db/database.js';
import { createTestDb } from '../server/db/database.js';
import {
  CLIENT_ACTION_CLIENT_STATUSES,
  PAGE_ACTIONS,
  PAGE_ACTION_ARGS_SCHEMAS,
  PAGE_ACTIONS_REQUIRING_ACK,
  pageActionRequiresAck,
} from '../shared/ai/pageActions.js';
import { TeachingSceneSchema } from '../shared/ai/teachingScene.js';
import {
  buildToolsForContext,
  deriveInputJsonSchema,
  executeServerTool,
  listAllTools,
} from '../server/services/tutor/tools.js';
import { clientActionAckToToolResult } from '../server/services/tutor/runner.js';
import { listSessionMessages } from '../server/services/tutor/history.js';
import { initializePracticeScopeStates } from '../server/services/tutor/itemAccess.js';

const baseSceneV10 = {
  sceneId: 'scene-r11-compat',
  version: '1.0',
  target: { paperId: 'CET4-2025-12-1' },
  steps: [{ stepNo: 1, title: '定位', narration: '先看原句。', overlays: [] }],
};

describe('R11 runtime contracts: page actions, teaching scene v1.1, tool schemas and history firewall', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  it('freezes page action ids and requires acknowledgement for every side-effecting action', () => {
    expect(PAGE_ACTIONS).toEqual({
      APPLY_SCENE: 'paper.apply_scene',
      CLEAR_SCENE: 'paper.clear_scene',
      AUDIO_PLAY_CUE_LOOP: 'audio.play_cue_loop',
      AUDIO_SET_RATE: 'audio.set_rate',
    });
    expect([...PAGE_ACTIONS_REQUIRING_ACK].sort()).toEqual(Object.values(PAGE_ACTIONS).sort());
    for (const action of Object.values(PAGE_ACTIONS)) {
      expect(pageActionRequiresAck(action)).toBe(true);
    }
    expect(CLIENT_ACTION_CLIENT_STATUSES).toEqual(
      expect.arrayContaining(['applied', 'deferred', 'stale_route', 'rejected', 'failed']),
    );
    expect(PAGE_ACTION_ARGS_SCHEMAS[PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP].safeParse({ cueId: 'cue-1' }).success).toBe(true);
    expect(PAGE_ACTION_ARGS_SCHEMAS[PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP].safeParse({}).success).toBe(false);
    expect(PAGE_ACTION_ARGS_SCHEMAS[PAGE_ACTIONS.AUDIO_SET_RATE].safeParse({ rate: 2 }).success).toBe(false);
  });

  it('parses legacy TeachingScene v1.0 and extended v1.1 with page actions, waitForUser and completion events', () => {
    const v10 = TeachingSceneSchema.safeParse(baseSceneV10);
    expect(v10.success).toBe(true);

    const v11 = TeachingSceneSchema.safeParse({
      ...baseSceneV10,
      version: '1.1',
      steps: [
        {
          ...baseSceneV10.steps[0],
          pageActions: [
            {
              action: PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
              mode: 'sync_ack',
              args: { cueId: 'cue-1', rate: 0.75 },
            },
          ],
          waitForUser: { kind: 'click_next', promptLabel: '想一想再继续' },
          onCompleteEvent: { domain: 'listening', eventType: 'listening.cue_replayed' },
        },
      ],
    });
    expect(v11.success).toBe(true);
    if (v11.success) {
      expect(v11.data.steps[0].pageActions?.[0].action).toBe(PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP);
      expect(v11.data.steps[0].waitForUser?.kind).toBe('click_next');
      expect(v11.data.steps[0].onCompleteEvent?.eventType).toBe('listening.cue_replayed');
    }

    const badArgs = TeachingSceneSchema.safeParse({
      ...baseSceneV10,
      version: '1.1',
      steps: [
        {
          ...baseSceneV10.steps[0],
          pageActions: [{ action: PAGE_ACTIONS.AUDIO_SET_RATE, mode: 'sync_ack', args: { rate: 5 } }],
        },
      ],
    });
    expect(badArgs.success).toBe(false);

    const duplicateApply = TeachingSceneSchema.safeParse({
      ...baseSceneV10,
      version: '1.1',
      steps: [
        {
          ...baseSceneV10.steps[0],
          pageActions: [{ action: PAGE_ACTIONS.APPLY_SCENE, mode: 'sync_ack', args: {} }],
        },
      ],
    });
    expect(duplicateApply.success).toBe(false);

    const duplicateStep = TeachingSceneSchema.safeParse({
      ...baseSceneV10,
      steps: [baseSceneV10.steps[0], baseSceneV10.steps[0]],
    });
    expect(duplicateStep.success).toBe(false);
  });

  it('derives complete transport JSON Schema from each tool Zod inputSchema', () => {
    const all = listAllTools();
    const names = all.map((spec) => spec.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'present_teaching_scene',
        'audio_play_cue_loop',
        'audio_set_rate',
        'present_ai_card',
        'workspace_compose',
        'workspace_patch',
        'get_current_learning_state',
      ]),
    );
    for (const spec of all) {
      expect(spec.inputJsonSchema).toEqual(deriveInputJsonSchema(spec.inputSchema));
      expect(spec.inputJsonSchema.type, spec.name).toBe('object');
    }

    const byName = new Map(all.map((spec) => [spec.name, spec]));
    const teachingJson = JSON.stringify(byName.get('present_teaching_scene')?.inputJsonSchema);
    expect(teachingJson).not.toContain('"focusAnchor":{}');
    expect(teachingJson).toContain('paragraphId');
    expect(teachingJson).toContain('ink_box');
    expect(teachingJson).toContain('pageActions');
    expect(teachingJson).toContain('waitForUser');

    const cardJson = JSON.stringify(byName.get('present_ai_card')?.inputJsonSchema);
    expect(cardJson).toContain('audio_loop');
    expect(cardJson).toContain('skill_trend');

    const loopJson = JSON.stringify(byName.get('audio_play_cue_loop')?.inputJsonSchema);
    expect(loopJson).toContain('"required":["cueId"]');
    const rateJson = JSON.stringify(byName.get('audio_set_rate')?.inputJsonSchema);
    expect(rateJson).toContain('"required":["rate"]');

    const drillJson = JSON.stringify(byName.get('drill_create_temp_practice')?.inputJsonSchema);
    expect(drillJson).toContain('answerKey');
    expect(drillJson).toContain('options');
    const composeJson = JSON.stringify(byName.get('workspace_compose')?.inputJsonSchema);
    expect(composeJson).toContain('workspaceId');
    expect(composeJson).toContain('kind');
  });

  it('keeps injected tool set <= 10 and boosts context/skill relevant tools', () => {
    const defaultSpecs = buildToolsForContext({});
    expect(defaultSpecs.length).toBeLessThanOrEqual(10);
    const defaultNames = new Set(defaultSpecs.map((spec) => spec.name));
    expect(defaultNames.has('present_ai_card')).toBe(true);
    expect(defaultNames.has('drill_create_temp_practice')).toBe(true);
    expect(defaultNames.has('study_plan_create')).toBe(true);

    const listeningSpecs = buildToolsForContext(
      { clientSessionId: 'tab-a', route: '/listening', routeEpoch: 1, segmentId: 'seg-1' },
      { message: '刚刚这句话没听出来，帮我循环一下并整理成听写工作区', includeLearningState: true },
    );
    expect(listeningSpecs.length).toBeLessThanOrEqual(10);
    const listeningNames = new Set(listeningSpecs.map((spec) => spec.name));
    expect(listeningNames.has('audio_play_cue_loop')).toBe(true);
    expect(listeningNames.has('audio_set_rate')).toBe(true);
    expect(listeningNames.has('get_current_learning_state')).toBe(true);
    expect(listeningNames.has('workspace_compose')).toBe(true);

    const preferenceSpecs = buildToolsForContext(
      { clientSessionId: 'tab-b', route: '/reading', routeEpoch: 2, itemId: 'CET4-2025-12-1-46' },
      { message: '以后讲阅读先让我自己找两次依据，再告诉我段落', includeLearningState: true },
    );
    expect(preferenceSpecs.length).toBeLessThanOrEqual(10);
    expect(preferenceSpecs.some((spec) => spec.name === 'propose_teaching_preference')).toBe(true);
  });

  it('wires get_current_learning_state to the deterministic learning context', async () => {
    const spec = listAllTools().find((tool) => tool.name === 'get_current_learning_state');
    expect(spec).toBeTruthy();
    const executed = await executeServerTool(spec!, {}, {
      db,
      env: {},
      userId: 'local-learner-1',
      runId: 'run-learning-state-test',
      sessionId: 'ses-learning-state-test',
      clientContext: {},
    });
    expect(executed).toMatchObject({
      ok: true,
      result: { ok: true, recordingPaused: false, recentFocus: [] },
    });
  });

  it('maps ACK statuses without claiming deferred/rejected/timeout as success', () => {
    const applied = clientActionAckToToolResult({
      actionId: 'act-1',
      action: PAGE_ACTIONS.APPLY_SCENE,
      status: 'applied',
      scene: TeachingSceneSchema.parse(baseSceneV10),
    });
    expect(applied).toMatchObject({ ok: true, status: 'applied', mode: 'applied', sceneId: 'scene-r11-compat' });

    const deferred = clientActionAckToToolResult({
      actionId: 'act-2',
      action: PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
      status: 'deferred',
    });
    expect(deferred).toMatchObject({ ok: false, status: 'deferred', error: 'ACTION_DEFERRED' });

    const rejected = clientActionAckToToolResult({
      actionId: 'act-3',
      action: PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
      status: 'rejected',
      reason: 'AUTOPLAY_BLOCKED',
    });
    expect(rejected).toMatchObject({
      ok: false,
      status: 'rejected',
      error: 'CLIENT_ACTION_REJECTED',
      reason: 'AUTOPLAY_BLOCKED',
    });
    expect(String(rejected.message)).toContain('自动播放');

    expect(
      clientActionAckToToolResult({ actionId: 'act-4', action: PAGE_ACTIONS.CLEAR_SCENE, status: 'stale_route' }),
    ).toMatchObject({ ok: false, status: 'stale_route', degraded: 'text_only' });
    expect(
      clientActionAckToToolResult({ actionId: 'act-5', action: PAGE_ACTIONS.CLEAR_SCENE, status: 'timeout' }),
    ).toMatchObject({ ok: false, status: 'timeout', degraded: 'text_only' });
    expect(
      clientActionAckToToolResult({ actionId: 'act-6', action: PAGE_ACTIONS.CLEAR_SCENE, status: 'failed' }),
    ).toMatchObject({ ok: false, status: 'failed' });
  });

  it('redacts locked-answer history even when the session query has no attemptId', async () => {
    const userId = 'local-learner-1';
    const paperId = 'CET4-2025-12-1-redact-test';
    const itemId = 'CET4-2025-12-1-redact-test-46';
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO papers
         (paper_id, exam_year, actual_exam_date, exam, source_index, current_paper_version, created_at, updated_at)
       VALUES ($1, 2025, '2025-12-13', 'CET4', 'redact-test', 'v1', $2, $2)`,
      [paperId, nowIso],
    );
    await db.execute(
      `INSERT INTO materials (material_id, paper_id, type, template, review_state, updated_at)
       VALUES ($1, $2, 'careful_reading', 'reading', 'reviewed', $3)`,
      ['mat-redact-test', paperId, nowIso],
    );
    await db.execute(
      `INSERT INTO items
         (item_id, paper_id, paper_order, printed_no, section_material_id, type, updated_at)
       VALUES ($1, $2, 1, 46, $3, 'cet_reading', $4)`,
      [itemId, paperId, 'mat-redact-test', nowIso],
    );
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ($1, $2, $3, 'v1', 'CET4', 'practice', 'in_progress', $4, $5)`,
      ['att-redact-no-query', userId, paperId, Date.now(), nowIso],
    );
    await initializePracticeScopeStates(db, 'att-redact-no-query', [itemId], nowIso);
    await db.execute(
      `INSERT INTO learning_workspaces (workspace_id, user_id, kind, title, doc_jsonb)
       VALUES ('ws-redact-test', $1, 'drill_session', '测试工作区', '{}'::jsonb)`,
      [userId],
    );
    await db.execute(
      `INSERT INTO ai_sessions (session_id, user_id, title, created_at, updated_at)
       VALUES ('ses-redact-test', $1, '历史脱敏', $2, $2)`,
      [userId, nowIso],
    );
    await db.execute(
      `INSERT INTO ai_messages
         (message_id, session_id, user_id, role, content_md, reasoning_summary, attachments_json,
          scene_json, cards_json, referenced_items_json, provenance_kind, ai_status, workspace_id, created_at)
       VALUES ('msg-redact-assistant', 'ses-redact-test', $1, 'assistant',
               '这道题答案是 D，依据在第一段。', '答案 D 来自第一段', '[{"kind":"image"}]'::jsonb,
               $2::jsonb, $3::jsonb, $4::jsonb,
               'ai_generated', 'verified_llm', 'ws-redact-test', $5)`,
      [
        userId,
        JSON.stringify(baseSceneV10),
        JSON.stringify([{ type: 'vocab_matrix', props: { entries: [{ term: 'evidence' }] } }]),
        JSON.stringify([itemId]),
        nowIso,
      ],
    );

    const lockedView = await listSessionMessages(db, userId, 'ses-redact-test', {});
    expect(lockedView).toHaveLength(1);
    expect(lockedView[0].redacted).toBe(true);
    expect(lockedView[0].contentMd).toContain('已折叠');
    expect(lockedView[0].reasoningSummary).toBeNull();
    expect(lockedView[0].attachments).toEqual([]);
    expect(lockedView[0].scene).toBeNull();
    expect(lockedView[0].cards).toEqual([]);
    expect(lockedView[0].workspaceId).toBe('ws-redact-test');

    const bogusAttemptView = await listSessionMessages(db, userId, 'ses-redact-test', {
      attemptId: 'att-not-owned-or-stale',
    });
    expect(bogusAttemptView[0].redacted).toBe(true);

    await db.execute(
      `UPDATE attempt_item_states
          SET checked_at = $2, updated_at = $2
        WHERE attempt_id = 'att-redact-no-query' AND item_id = $1`,
      [itemId, nowIso],
    );
    const unlockedView = await listSessionMessages(db, userId, 'ses-redact-test', {});
    expect(unlockedView[0].redacted).toBeUndefined();
    expect(unlockedView[0].contentMd).toContain('答案是 D');
    expect(unlockedView[0].workspaceId).toBe('ws-redact-test');
  });
});
