import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../server/app.js';
import { createTestDb, DEFAULT_USER_ID, type DbClient } from '../server/db/database.js';
import { gradeChoice, gradeCloze, gradeReorder } from '../server/services/sharedGrader.js';
import { compileWorkspaceDoc } from '../server/services/tutor/uiCompiler.js';
import {
  applyWorkspaceAction,
  composeWorkspace,
  getWorkspace,
  listWorkspaceRevisions,
  listWorkspaces,
  patchWorkspace,
  restoreWorkspaceRevision,
} from '../server/services/tutor/workspaces.js';
import {
  UI_COMPONENTS,
  collectUiNodes,
  evaluateSafeExpr,
  legacyCardToUiNode,
  normalizeAiCardForView,
  sanitizeAiCardProps,
  sanitizeUiDocument,
} from '../shared/ai/uiDocument.js';
import { PresentAiCardInputSchema } from '../server/services/tutor/drills.js';
import { executeServerTool, listAllTools } from '../server/services/tutor/tools.js';
import { zodToJsonSchema } from 'zod-to-json-schema';

const T0 = '2026-12-16T08:00:00.000Z';

function drillParams() {
  return {
    title: '专项训练',
    items: [
      {
        id: 'q1',
        prompt: 'The policy fell short of expectations. 同义替换？',
        options: [
          { key: 'A', text: 'failed to achieve expected results' },
          { key: 'B', text: 'exceeded the budget' },
        ],
        answerKey: 'A',
        explanationZh: 'fell short of = 未达到',
      },
      {
        id: 'q2',
        prompt: 'Which word is closest to "comply"?',
        options: [
          { key: 'A', text: 'follow rules' },
          { key: 'B', text: 'break rules' },
        ],
        answerKey: 'A',
        explanationZh: 'comply = 遵守',
      },
    ],
  };
}

async function insertOfficialItem(
  db: DbClient,
  params: { paperId: string; itemId: string; version?: string; answerKey?: string },
) {
  const version = params.version ?? `${params.paperId}@v1`;
  await db.execute(
    `INSERT INTO papers
       (paper_id, exam_year, actual_exam_date, exam, month, variant, source_index, source_confirmed,
        current_paper_version, section_publishable_json, exam_publishable, is_fixture, created_at, updated_at)
     VALUES ($1, 2025, '2025-12-13', 'CET4', 12, 1, 'test', 1, $2, '{}', 0, 0, $3, $3)`,
    [params.paperId, version, T0],
  );
  const materialId = `${params.paperId}-M`;
  await db.execute(
    `INSERT INTO materials
       (material_id, paper_id, type, template, content_json, review_state, needs_recheck, updated_at)
     VALUES ($1, $2, 'cet_reading', 'passage', '{"title":"test"}', 'reviewed', 0, $3)`,
    [materialId, params.paperId, T0],
  );
  await db.execute(
    `INSERT INTO items
       (item_id, paper_id, paper_order, printed_no, section_material_id, type,
        transcription_state, key_state, evidence_state, ai_review_state, item_publishable, payload_json, updated_at)
     VALUES ($1, $2, 1, 1, $3, 'cet_reading', 'reviewed', 'reviewed', 'reviewed', 'reviewed', 1, $4, $5)`,
    [
      params.itemId,
      params.paperId,
      materialId,
      JSON.stringify({
        stem: 'Official stem',
        options: [
          { key: 'A', text: 'option a' },
          { key: 'B', text: 'option b' },
        ],
        answerKey: params.answerKey ?? 'B',
        reviewedExplanationZh: '官方解析',
      }),
      T0,
    ],
  );
}

async function unlockItem(db: DbClient, params: { paperId: string; itemId: string; version?: string }) {
  const version = params.version ?? `${params.paperId}@v1`;
  await db.execute(
    `INSERT INTO attempts
       (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
     VALUES ($1, $2, $3, $4, 'CET4', 'practice', 'submitted', $5, $6)`,
    [`att-${params.itemId}`, DEFAULT_USER_ID, params.paperId, version, Date.parse(T0), T0],
  );
  await db.execute(
    `INSERT INTO attempt_item_states
       (attempt_id, item_id, draft_answer, checked_at, is_correct, updated_at)
     VALUES ($1, $2, 'B', $3, 1, $3)`,
    [`att-${params.itemId}`, params.itemId, T0],
  );
}

describe('shared card protocol and InkUiDocument security', () => {
  it('uses one shared card normalizer for backend and view models', () => {
    const props = sanitizeAiCardProps('mini_drill', {
      title: '微训练',
      paperId: 'CET4-2025-12-1',
      items: [
        {
          prompt: 'Pick one',
          options: ['A. first', 'B. second'],
          answerKey: 'B',
          explanationZh: 'second is right',
          itemId: 'CET4-2025-12-1-48',
        },
      ],
    });
    expect(props).toBeTruthy();
    expect(JSON.stringify(props)).not.toContain('CET4-2025-12-1');
    const view = normalizeAiCardForView({ type: 'mini_drill', props: props! });
    expect(view?.kind).toBe('mini_drill');
    if (view?.kind === 'mini_drill') {
      expect(view.items[0].answerKey).toBe('B');
      expect(view.items[0].options).toHaveLength(2);
    }
    expect(UI_COMPONENTS.length).toBeLessThanOrEqual(20);
    for (const type of ['mini_drill', 'vocab_matrix', 'writing_diff', 'study_plan_draft', 'evidence_contrast', 'paraphrase_contrast', 'audio_loop', 'skill_trend']) {
      const sample =
        type === 'mini_drill'
          ? props ?? {}
          : type === 'vocab_matrix'
            ? { entries: [{ term: 'affect', meaningZh: '影响' }] }
            : type === 'writing_diff'
              ? { items: [{ original: 'a', improved: 'b' }] }
              : type === 'study_plan_draft'
                ? { tasks: [{ title: 't' }] }
                : type === 'evidence_contrast'
                  ? { items: [{ quote: 'q', evidence: 'e' }] }
                  : type === 'paraphrase_contrast'
                    ? { items: [{ phrase: 'p', equivalent: 'e' }] }
                    : type === 'audio_loop'
                      ? { quote: 'q' }
                      : { items: [{ label: 'x', value: 1 }] };
      const node = legacyCardToUiNode({ type, props: sample }, 'n1');
      expect(node, type).toBeTruthy();
      expect(UI_COMPONENTS).toContain(node!.component);
    }
  });

  it('sanitizes malicious expressions, unknown components, nesting and bad actions', () => {
    const deep = (depth: number): Record<string, unknown> => ({
      id: `n${depth}`,
      component: 'Stack',
      props: {},
      children: depth >= 8 ? [] : [deep(depth + 1)],
    });
    const raw = {
      schemaVersion: '1.0',
      docId: 'doc_1',
      title: '安全测试',
      kind: 'workspace',
      permissionScope: { userId: 'u1', referencedItemIds: [], requiresUnlockedAnswers: false },
      initialState: { q1: { selected: null } },
      root: {
        id: 'root',
        component: 'Stack',
        props: { gap: 'md' },
        visibleWhen: { op: 'eq', path: '/state/__proto__/x', value: 1 },
        events: {
          bad: { kind: 'server_deterministic', endpoint: 'evil_endpoint', payload: {} },
          bad2: { kind: 'ask_model', promptTemplate: 'x', includeStatePaths: ['/state/../secret'] },
        },
        children: [
          { id: 'q1', component: 'ChoiceDrillBlock', props: { prompt: 'p', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }] } },
          { id: 'unknown_1', component: 'DangerousHtml', props: { title: '降级标题', html: '<script>alert(1)</script>' } },
          { id: 'audio_bad', component: 'CueAudioBlock', props: { src: 'https://evil.example/a.mp3' } },
          deep(1),
        ],
      },
    };
    const doc = sanitizeUiDocument(raw)!;
    expect(doc).toBeTruthy();
    expect(doc.root.visibleWhen).toBeUndefined();
    expect(doc.root.events?.bad).toBeUndefined();
    expect(JSON.stringify(doc.root.events ?? {})).not.toContain('secret');
    const nodes = collectUiNodes(doc);
    expect(nodes.length).toBeLessThanOrEqual(60);
    const unknown = nodes.find((node) => node.id === 'unknown_1')!;
    expect(unknown.component).toBe('MarkdownBlock');
    expect(String(unknown.props.markdown)).not.toContain('html');
    expect(unknown.props.html).toBeUndefined();
    const badAudio = nodes.find((node) => node.id === 'audio_bad')!;
    expect(badAudio.component).toBe('MarkdownBlock');
    const depthIds = nodes.filter((node) => node.id.startsWith('n')).map((node) => node.id);
    expect(Math.max(...depthIds.map((id) => Number(id.slice(1))))).toBeLessThanOrEqual(3);
    expect(evaluateSafeExpr({ op: 'eq', path: '/state/q1/selected', value: 'B' }, { q1: { selected: 'B' } })).toBe(true);
    expect(evaluateSafeExpr({ op: 'eq', path: '/state/__proto__/x', value: 1 }, {})).toBe(false);
  });
});

describe('present_ai_card precise props schema', () => {
  it('derives concrete per-card props schema instead of an empty record shell', () => {
    const json = zodToJsonSchema(PresentAiCardInputSchema, {
      target: 'jsonSchema7',
      effectStrategy: 'input',
      $refStrategy: 'none',
    }) as Record<string, unknown>;
    expect(json.type).toBe('object');
    const text = JSON.stringify(json);
    expect(text).toContain('explanationZh');
    expect(text).toContain('answerKey');
    expect(text).toContain('entries');
    expect(text).toContain('tasks');
    expect(text).not.toContain('"props":{"type":"object"}');
    expect(
      PresentAiCardInputSchema.safeParse({
        cardType: 'audio_loop',
        props: { title: '精听', quote: 'A short sentence.' },
      }).success,
    ).toBe(true);
    expect(
      PresentAiCardInputSchema.safeParse({
        cardType: 'mini_drill',
        props: { items: [] },
      }).success,
    ).toBe(false);
  });
});

describe('sharedGrader and uiCompiler determinism', () => {
  it('grades choice/reorder/cloze deterministically', () => {
    const grade = gradeChoice({
      selected: 'b',
      answerKey: 'B. second',
      options: [
        { key: 'A', text: 'first' },
        { key: 'B', text: 'second' },
      ],
      explanationZh: 'x',
    });
    expect(grade.correct).toBe(true);
    expect(grade.answerKey).toBe('B');
    const wrong = gradeChoice({ selected: 'A', answerKey: 'B' });
    expect(wrong.correct).toBe(false);
    expect(gradeReorder({ order: ['t2', 't1'], correctOrder: ['t1', 't2'] })).toMatchObject({ correct: false, matchedPositions: 0, total: 2 });
    expect(gradeReorder({ order: ['t1', 't3', 't2'], correctOrder: ['t1', 't2', 't3'] })).toMatchObject({ correct: false, matchedPositions: 1, total: 3 });
    expect(gradeReorder({ order: ['t1', 't2'], correctOrder: ['t1', 't2'] }).correct).toBe(true);
    const cloze = gradeCloze({
      answers: ['Affect', 'wrong'],
      blanks: [
        { id: 'b1', answer: 'affect' },
        { id: 'b2', answer: 'effect' },
      ],
    });
    expect(cloze.correct).toBe(false);
    expect(cloze.correctCount).toBe(1);
    expect(cloze.itemResults.map((item) => item.correct)).toEqual([true, false]);
  });

  it('compiles intents/blocks into sanitized InkUiDocument and extracts official references', () => {
    const compiled = compileWorkspaceDoc({
      userId: DEFAULT_USER_ID,
      mode: 'intent',
      intent: 'drill',
      params: drillParams(),
    });
    expect(compiled.doc.schemaVersion).toBe('1.0');
    expect(compiled.doc.root.children?.map((node) => node.id)).toEqual(['q1', 'q2']);
    expect(compiled.doc.permissionScope.userId).toBe(DEFAULT_USER_ID);
    const official = compileWorkspaceDoc({
      userId: DEFAULT_USER_ID,
      intent: 'drill',
      params: {
        paperId: 'CET4-2025-12-1',
        itemId: 'CET4-2025-12-1-48',
        items: [{ id: 'q1', prompt: 'stem', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }] }],
      },
    });
    expect(official.referencedItemIds).toContain('CET4-2025-12-1-48');
    const blocks = compileWorkspaceDoc({
      userId: DEFAULT_USER_ID,
      mode: 'blocks',
      blocks: [
        { id: 'm1', component: 'MarkdownBlock', props: { markdown: '**hi**' } },
        { id: 'x', component: 'Nope', props: { title: 'fallback' } },
      ],
    });
    expect(blocks.doc.root.children?.map((node) => node.component)).toEqual(['MarkdownBlock', 'MarkdownBlock']);
  });

  it('normalizes natural-language intent and flat semantic blocks produced by LLMs', () => {
    const intentCompiled = compileWorkspaceDoc({
      userId: DEFAULT_USER_ID,
      kind: 'drill_session',
      mode: 'intent',
      title: '5分钟微训练',
      intent: '5分钟互动微训练：定位新闻细节与同义替换',
      params: {
        drills: [
          {
            id: 'd1',
            title: '微练1',
            prompt: 'Where was the black cat found?',
            options: [
              { key: 'A', text: 'At a school gate' },
              { key: 'B', text: 'Under an engine cover' },
            ],
            answerKey: 'B',
            explanationZh: 'Where 问地点',
          },
        ],
      },
    });
    expect(intentCompiled.doc.root.children?.map((node) => node.component)).toEqual(['ChoiceDrillBlock']);
    expect(intentCompiled.doc.root.children?.[0]?.props.answerKey).toBe('B');

    const blocksCompiled = compileWorkspaceDoc({
      userId: DEFAULT_USER_ID,
      kind: 'drill_session',
      mode: 'blocks',
      blocks: [
        { id: 'b1', type: 'header', title: '5分钟微训练', subtitle: '来源：第1题' },
        { id: 'b2', type: 'diagnosis', title: '薄弱点诊断', items: [{ label: '薄弱点1', detail: '同场景词干扰' }] },
        {
          id: 'b3',
          type: 'micro_drill',
          title: '微练1',
          prompt: 'Which option matches?',
          options: ['A. First', 'B. Second'],
          answerKey: 'B',
          explanationZh: '解析',
        },
      ],
    });
    expect(blocksCompiled.doc.root.children?.map((node) => node.component)).toEqual([
      'MarkdownBlock',
      'MarkdownBlock',
      'ChoiceDrillBlock',
    ]);
    const drillNode = blocksCompiled.doc.root.children?.[2];
    expect(drillNode?.props.options).toEqual([
      { key: 'A', text: 'First' },
      { key: 'B', text: 'Second' },
    ]);
    expect(drillNode?.events?.onSubmit).toMatchObject({ kind: 'server_deterministic', endpoint: 'grade_drill' });
  });
});

describe('workspace persistence, dual versions, permissions and exam lock', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db?.close();
  });

  it('keeps progress and learning evidence intact across layout patch and restore', async () => {
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '训练',
      intent: 'drill',
      params: drillParams(),
    });
    const wsId = composed.workspaceId;
    expect(composed.docVersion).toBe(1);

    const graded = await applyWorkspaceAction(db, DEFAULT_USER_ID, wsId, {
      endpoint: 'grade_drill',
      nodeId: 'q1',
      payload: { selected: 'A' },
    });
    expect(graded.gradedResult.correct).toBe(true);
    expect(graded.progressPatch.q1.value).toMatchObject({ selected: 'A', submitted: true, correct: true });
    expect(graded.progressVersion).toBe(2);

    const before = await getWorkspace(db, DEFAULT_USER_ID, wsId);
    const patched = await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: wsId,
      baseDocVersion: 1,
      nodeId: 'q1',
      patch: { props: { title: 'AI 改过的标题' } },
      summary: 'AI 修改布局标题',
    });
    expect(patched.docVersion).toBe(2);
    expect(patched.progress).toEqual(before.progress);
    expect(patched.progressVersion).toBe(2);
    expect(patched.doc.root.children?.[0].props.title).toBe('AI 改过的标题');

    const revisions = await listWorkspaceRevisions(db, DEFAULT_USER_ID, wsId);
    expect(revisions.length).toBeGreaterThanOrEqual(2);
    const v1 = revisions.find((revision) => revision.docVersion === 1)!;
    expect(v1).toBeTruthy();

    const restored = await restoreWorkspaceRevision(db, DEFAULT_USER_ID, wsId, v1.revisionId);
    expect(restored.docVersion).toBe(3);
    expect(restored.doc.root.children?.[0].props.title).toBeUndefined();
    expect(restored.progress).toEqual(before.progress);
    expect(restored.progressVersion).toBe(2);

    const after = await getWorkspace(db, DEFAULT_USER_ID, wsId);
    expect(after.progress.q1.value).toMatchObject({ selected: 'A', submitted: true, correct: true });
    const events = await db.query<{ event_type: string; event_id: string }>(
      `SELECT event_type, event_id FROM learning_events WHERE user_id = $1 AND workspace_id = $2`,
      [DEFAULT_USER_ID, wsId],
    );
    expect(events.some((event) => event.event_type === 'workspace.drill_submitted')).toBe(true);
    expect(events.some((event) => event.event_type === 'workspace.restored')).toBe(true);
  });

  it('merges offline progress per nodeId and rejects stale doc versions without losing progress', async () => {
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '离线合并',
      intent: 'drill',
      params: drillParams(),
    });
    const wsId = composed.workspaceId;

    await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: wsId,
      baseProgressVersion: 1,
      progressPatch: { q1: { value: { selected: 'A', updatedAtMs: 1000 }, updatedAtMs: 1000 } },
    });
    await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: wsId,
      baseProgressVersion: 1,
      progressPatch: { q2: { value: { selected: 'B', updatedAtMs: 2000 }, updatedAtMs: 2000 } },
    });
    let view = await getWorkspace(db, DEFAULT_USER_ID, wsId);
    expect(view.progress.q1.value).toMatchObject({ selected: 'A' });
    expect(view.progress.q2.value).toMatchObject({ selected: 'B' });

    await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: wsId,
      progressPatch: { q1: { value: { selected: 'C', updatedAtMs: 3000 }, updatedAtMs: 3000 } },
    });
    await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: wsId,
      progressPatch: { q1: { value: { selected: 'D', updatedAtMs: 2500 }, updatedAtMs: 2500 } },
    });
    view = await getWorkspace(db, DEFAULT_USER_ID, wsId);
    expect(view.progress.q1.value).toMatchObject({ selected: 'C' });
    expect(view.progress.q2.value).toMatchObject({ selected: 'B' });

    await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: wsId,
      baseDocVersion: 1,
      nodeId: 'q1',
      patch: { props: { title: '设备 A 改版' } },
    });
    let conflict: { statusCode?: number; code?: string; workspace?: { progress: Record<string, { value: unknown }> } } | undefined;
    try {
      await patchWorkspace(db, DEFAULT_USER_ID, {
        workspaceId: wsId,
        baseDocVersion: 1,
        nodeId: 'q1',
        patch: { props: { title: '设备 B 改版' } },
      });
    } catch (error) {
      conflict = error as typeof conflict;
    }
    expect(conflict?.statusCode).toBe(409);
    expect(conflict?.code).toBe('DOC_VERSION_CONFLICT');
    expect(conflict?.workspace?.progress.q1.value).toMatchObject({ selected: 'C' });
  });

  it('keeps workspace when the source chat message is deleted', async () => {
    const sessionId = 'sess-ws-delete';
    const messageId = 'msg-ws-delete';
    await db.execute(
      `INSERT INTO ai_sessions (session_id, user_id, title) VALUES ($1, $2, '会话')`,
      [sessionId, DEFAULT_USER_ID],
    );
    await db.execute(
      `INSERT INTO ai_messages (message_id, session_id, user_id, role, content_md) VALUES ($1, $2, $3, 'assistant', 'hi')`,
      [messageId, sessionId, DEFAULT_USER_ID],
    );
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '保留工作区',
      intent: 'drill',
      params: drillParams(),
      sourceSessionId: sessionId,
      sourceMessageId: messageId,
    });
    await db.execute(`DELETE FROM ai_messages WHERE message_id = $1`, [messageId]);
    const view = await getWorkspace(db, DEFAULT_USER_ID, composed.workspaceId);
    expect(view.workspaceId).toBe(composed.workspaceId);
    expect(view.sourceMessageId).toBeNull();
  });

  it('redacts locked/withdrawn official items, blocks locked grading, and unlocks after practice', async () => {
    const paperId = 'CET4-2025-12-LOCK';
    const itemId = `${paperId}-Q1`;
    await insertOfficialItem(db, { paperId, itemId, answerKey: 'B' });
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '官方引用',
      intent: 'drill',
      params: {
        paperId,
        itemId,
        items: [
          {
            id: 'q1',
            prompt: 'Official stem',
            options: [
              { key: 'A', text: 'option a' },
              { key: 'B', text: 'option b' },
            ],
            itemId,
            paperId,
          },
        ],
      },
    });
    const wsId = composed.workspaceId;
    let view = await getWorkspace(db, DEFAULT_USER_ID, wsId);
    expect(view.sanitized).toBe(true);
    expect(view.redactedItems).toEqual([{ itemId, reason: 'locked' }]);
    expect(view.doc.root.children?.[0].component).toBe('MarkdownBlock');

    let lockedAction: { statusCode?: number; code?: string } | undefined;
    try {
      await applyWorkspaceAction(db, DEFAULT_USER_ID, wsId, {
        endpoint: 'grade_drill',
        nodeId: 'q1',
        payload: { selected: 'B' },
      });
    } catch (error) {
      lockedAction = error as typeof lockedAction;
    }
    expect(lockedAction?.statusCode).toBe(409);
    expect(lockedAction?.code).toBe('ITEM_UNLOCKED_REQUIRED');

    await unlockItem(db, { paperId, itemId });
    view = await getWorkspace(db, DEFAULT_USER_ID, wsId);
    expect(view.sanitized).toBe(false);
    expect(view.redactedItems).toEqual([]);
    expect(view.doc.root.children?.[0].component).toBe('ChoiceDrillBlock');
    const graded = await applyWorkspaceAction(db, DEFAULT_USER_ID, wsId, {
      endpoint: 'grade_drill',
      nodeId: 'q1',
      payload: { selected: 'B' },
    });
    expect(graded.gradedResult.correct).toBe(true);
    expect(graded.gradedResult.answerKey).toBe('B');

    await db.execute(`UPDATE papers SET current_paper_version = $1 WHERE paper_id = $2`, [`${paperId}@withdrawn`, paperId]);
    view = await getWorkspace(db, DEFAULT_USER_ID, wsId);
    expect(view.sanitized).toBe(true);
    expect(view.redactedItems).toEqual([{ itemId, reason: 'withdrawn' }]);
    expect(view.doc.root.children?.[0].component).toBe('MarkdownBlock');
  });

  it('ignores forged client answer keys and grades official items from the server bank only', async () => {
    const paperId = 'CET4-2025-12-FORGE';
    const itemId = `${paperId}-Q1`;
    await insertOfficialItem(db, { paperId, itemId, answerKey: 'B' });
    await unlockItem(db, { paperId, itemId });
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '防伪造判分',
      intent: 'drill',
      params: {
        paperId,
        itemId,
        items: [
          {
            id: 'q1',
            prompt: 'Official stem',
            options: [
              { key: 'A', text: 'option a' },
              { key: 'B', text: 'option b' },
            ],
            answerKey: 'A',
            itemId,
            paperId,
          },
        ],
      },
    });
    const forged = await applyWorkspaceAction(db, DEFAULT_USER_ID, composed.workspaceId, {
      endpoint: 'grade_drill',
      nodeId: 'q1',
      payload: { selected: 'A', answerKey: 'A', correct: true, explanationZh: 'forged' },
    });
    expect(forged.gradedResult.correct).toBe(false);
    expect(forged.gradedResult.answerKey).toBe('B');
    const truth = await applyWorkspaceAction(db, DEFAULT_USER_ID, composed.workspaceId, {
      endpoint: 'grade_drill',
      nodeId: 'q1',
      payload: { selected: 'B', answerKey: 'A' },
    });
    expect(truth.gradedResult.correct).toBe(true);
    expect(truth.gradedResult.answerKey).toBe('B');
  });

  it('rejects client-supplied answers for dictation grading when the stored document has no answer', async () => {
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'listening_dictation',
      title: '听写校验',
      intent: 'listening',
      params: { text: 'A sentence.', blanks: [{ id: 'b1' }] },
    });
    let actionError: { statusCode?: number; code?: string } | undefined;
    try {
      await applyWorkspaceAction(db, DEFAULT_USER_ID, composed.workspaceId, {
        endpoint: 'check_dictation',
        nodeId: 'cloze_1',
        payload: { answers: ['arbitrary'], blanks: [{ id: 'b1', answer: 'arbitrary' }] },
      });
    } catch (error) {
      actionError = error as typeof actionError;
    }
    expect(actionError?.statusCode).toBe(409);
    expect(actionError?.code).toBe('NO_ANSWER_KEY');
  });

  it('makes workspace actions idempotent by clientRequestId without double grading or events', async () => {
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '幂等动作',
      intent: 'drill',
      params: drillParams(),
    });
    const first = await applyWorkspaceAction(db, DEFAULT_USER_ID, composed.workspaceId, {
      endpoint: 'grade_drill',
      nodeId: 'q1',
      clientRequestId: 'req-action-1',
      payload: { selected: 'A' },
    });
    const replay = await applyWorkspaceAction(db, DEFAULT_USER_ID, composed.workspaceId, {
      endpoint: 'grade_drill',
      nodeId: 'q1',
      clientRequestId: 'req-action-1',
      payload: { selected: 'B' },
    });
    expect(replay).toEqual(first);
    const view = await getWorkspace(db, DEFAULT_USER_ID, composed.workspaceId);
    expect(view.progress.q1.value).toMatchObject({ selected: 'A', attemptCount: 1 });
    expect(view.progressVersion).toBe(first.progressVersion);
    const events = await db.query<{ c: number | string }>(
      `SELECT COUNT(*) AS c FROM learning_events
        WHERE user_id = $1 AND workspace_id = $2 AND event_type = 'workspace.drill_submitted'`,
      [DEFAULT_USER_ID, composed.workspaceId],
    );
    expect(Number(events[0].c)).toBe(1);
  });

  it('supports archiving and soft deletion without removing learning events', async () => {
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '归档删除',
      intent: 'drill',
      params: drillParams(),
    });
    await applyWorkspaceAction(db, DEFAULT_USER_ID, composed.workspaceId, {
      endpoint: 'grade_drill',
      nodeId: 'q1',
      payload: { selected: 'A' },
    });
    const archived = await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: composed.workspaceId,
      status: 'archived',
    });
    expect(archived.workspace.status).toBe('archived');
    const restoredActive = await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: composed.workspaceId,
      status: 'active',
    });
    expect(restoredActive.workspace.status).toBe('active');

    const deleted = await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: composed.workspaceId,
      status: 'deleted',
    });
    expect(deleted.workspace.status).toBe('deleted');
    await expect(getWorkspace(db, DEFAULT_USER_ID, composed.workspaceId)).rejects.toMatchObject({ statusCode: 404 });
    const listed = await listWorkspaces(db, DEFAULT_USER_ID);
    expect(listed.some((workspace) => workspace.workspaceId === composed.workspaceId)).toBe(false);
    const events = await db.query<{ c: number | string }>(
      `SELECT COUNT(*) AS c FROM learning_events WHERE user_id = $1 AND workspace_id = $2`,
      [DEFAULT_USER_ID, composed.workspaceId],
    );
    expect(Number(events[0].c)).toBeGreaterThan(0);
  });

  it('does not silently overwrite progress of unsynced nodes with stale or reserved patches', async () => {
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '进度冲突',
      intent: 'drill',
      params: drillParams(),
    });
    await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: composed.workspaceId,
      progressPatch: { q2: { value: { selected: 'B', updatedAtMs: 5000 }, updatedAtMs: 5000 } },
    });
    await patchWorkspace(db, DEFAULT_USER_ID, {
      workspaceId: composed.workspaceId,
      baseProgressVersion: 1,
      progressPatch: {
        q2: { value: { selected: 'A', updatedAtMs: 4000 }, updatedAtMs: 4000 },
        q1: { value: { selected: 'A', updatedAtMs: 4100 }, updatedAtMs: 4100 },
        _idempotency: { value: { forged: true }, updatedAtMs: 9000 },
      },
    });
    const view = await getWorkspace(db, DEFAULT_USER_ID, composed.workspaceId);
    expect(view.progress.q2.value).toMatchObject({ selected: 'B' });
    expect(view.progress.q1.value).toMatchObject({ selected: 'A' });
    expect(view.progress._idempotency).toBeUndefined();
  });

  it('creates a new workspace when workspace_compose tool receives a hallucinated slug workspaceId', async () => {
    const spec = listAllTools().find((tool) => tool.name === 'workspace_compose')!;
    expect(spec).toBeTruthy();
    await db.execute(
      `INSERT INTO ai_sessions (session_id, user_id, title) VALUES ('sess_test', $1, '测试会话')`,
      [DEFAULT_USER_ID],
    );
    const res = await executeServerTool(
      spec,
      {
        workspaceId: 'ws-cet4-listening-micro-5min',
        sourceSessionId: 'hallucinated-session-id',
        kind: 'drill_session',
        mode: 'intent',
        title: '5分钟微训练',
        intent: '5分钟互动微训练：定位新闻细节',
        params: drillParams(),
      },
      {
        db,
        env: process.env,
        userId: DEFAULT_USER_ID,
        runId: 'run_test',
        sessionId: 'sess_test',
        clientContext: {},
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const payload = res.result as { workspaceId: string; doc: { root: { children?: Array<{ component: string }> } } };
    expect(payload.workspaceId).toMatch(/^ws_/);
    expect(payload.workspaceId).not.toBe('ws-cet4-listening-micro-5min');
    expect(payload.doc.root.children?.map((c) => c.component)).toEqual(['ChoiceDrillBlock', 'ChoiceDrillBlock']);

    // Passing the real server-issued workspaceId updates the existing workspace in place.
    const updated = await executeServerTool(
      spec,
      {
        workspaceId: payload.workspaceId,
        kind: 'drill_session',
        mode: 'intent',
        title: '5分钟微训练（已更新）',
        intent: 'drill',
        params: drillParams(),
      },
      {
        db,
        env: process.env,
        userId: DEFAULT_USER_ID,
        runId: 'run_test_2',
        sessionId: 'sess_test',
        clientContext: {},
      },
    );
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      const updatedPayload = updated.result as { workspaceId: string; docVersion: number };
      expect(updatedPayload.workspaceId).toBe(payload.workspaceId);
      expect(updatedPayload.docVersion).toBe(2);
    }
  });

  it('returns 423 during an in-progress exam for workspace routes', async () => {
    const composed = await composeWorkspace(db, DEFAULT_USER_ID, {
      kind: 'drill_session',
      title: '考场锁定',
      intent: 'drill',
      params: drillParams(),
    });
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('exam-lock-attempt', $1, 'CET4-EXAM', 'CET4-EXAM@v1', 'CET4', 'exam', 'in_progress', $2, $3)`,
      [DEFAULT_USER_ID, Date.parse(T0), T0],
    );
    await expect(getWorkspace(db, DEFAULT_USER_ID, composed.workspaceId)).rejects.toMatchObject({
      statusCode: 423,
      code: 'EXAM_IN_PROGRESS_LOCKED',
    });
    await expect(listWorkspaces(db, DEFAULT_USER_ID)).rejects.toMatchObject({ code: 'EXAM_IN_PROGRESS_LOCKED' });

    const app = await buildApp({
      db,
      env: { ...process.env, NODE_ENV: 'test' },
      autoImportManifest: false,
    });
    await app.ready();
    try {
      const locked = await app.inject({ method: 'GET', url: '/api/ai/workspaces' });
      expect(locked.statusCode).toBe(423);
      await db.execute(`UPDATE attempts SET status = 'submitted' WHERE attempt_id = 'exam-lock-attempt'`);
      const listed = await app.inject({ method: 'GET', url: '/api/ai/workspaces' });
      expect(listed.statusCode).toBe(200);
      const body = listed.json() as { workspaces: Array<{ workspaceId: string }> };
      expect(body.workspaces.some((workspace) => workspace.workspaceId === composed.workspaceId)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
