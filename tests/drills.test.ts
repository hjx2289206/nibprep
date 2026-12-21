import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../server/db/database.js';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import {
  buildDeterministicReviewCard,
  buildStudyPlanDraftCard,
  createStudyPlanTool,
  createTempDrillTool,
  presentAiCardTool,
  sanitizeAiCardProps,
  type AiCard,
} from '../server/services/tutor/drills.js';
import { getCurrentStudyPlan, type StudyPlanRecord } from '../server/services/ai/studyPlanner.js';
import { buildToolsForContext } from '../server/services/tutor/tools.js';

const T0 = '2026-12-16T08:00:00.000Z';

function ctxFor(db: DbClient, env: NodeJS.ProcessEnv = { ...process.env, LLM_API_KEY: '' }) {
  return { db, userId: DEFAULT_USER_ID, env };
}

function miniDrillProps(card: AiCard): {
  title?: string;
  instructions?: string;
  origin?: string;
  sourceNote?: string;
  items: Array<{
    prompt: string;
    options: Array<{ key: string; text: string }>;
    answerKey: string;
    explanationZh?: string;
    tip?: string;
  }>;
} {
  expect(card.type).toBe('mini_drill');
  return card.props as unknown as {
    title?: string;
    instructions?: string;
    origin?: string;
    sourceNote?: string;
    items: Array<{
      prompt: string;
      options: Array<{ key: string; text: string }>;
      answerKey: string;
      explanationZh?: string;
      tip?: string;
    }>;
  };
}

async function insertVocab(
  db: DbClient,
  vocabId: string,
  lemma: string,
  meaning: string,
  options: { pos?: string; phonetic?: string; lapse?: number; review?: number; updatedAt?: string } = {},
) {
  const updatedAt = options.updatedAt ?? T0;
  await db.execute(
    `INSERT INTO vocab_entries
       (vocab_id, user_id, lemma, sense_key, phonetic, pos, meaning_zh, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9)`,
    [vocabId, DEFAULT_USER_ID, lemma, `${lemma}.test.1`, options.phonetic ?? '/test/', options.pos ?? 'n.', meaning, updatedAt, updatedAt],
  );
  if (options.lapse !== undefined || options.review !== undefined) {
    await db.execute(
      `INSERT INTO vocab_review_states
         (vocab_id, stage, interval_days, lapse_count, review_count, last_rating, last_reviewed_at, next_review_at)
       VALUES ($1, 1, 2, $2, $3, 'again', $4, $5)`,
      [vocabId, options.lapse ?? 0, options.review ?? 0, updatedAt, '2026-12-18T08:00:00.000Z'],
    );
  }
}

async function insertWrongItemFixture(
  db: DbClient,
  params: {
    attemptId: string;
    itemId: string;
    paperId: string;
    printedNo: number;
    stem: string;
    options: Array<{ key: string; text: string }>;
    answerKey: string;
    explanationZh: string;
    checked?: boolean;
    isCorrect?: number | null;
    attemptStatus?: 'in_progress' | 'submitted' | 'aborted';
    mode?: 'practice' | 'exam';
    exam?: string;
    examYear?: number;
    isFixture?: number;
  },
) {
  const now = T0;
  await db.execute(
    `INSERT INTO papers
       (paper_id, exam_year, actual_exam_date, exam, month, variant, source_index, source_confirmed,
        current_paper_version, section_publishable_json, exam_publishable, is_fixture, created_at, updated_at)
     VALUES ($1, $2, '2025-12-13', $3, 12, 1, 'test', 1, $4, '{}', 0, $5, $6, $6)
     ON CONFLICT (paper_id) DO NOTHING`,
    [params.paperId, params.examYear ?? 2025, params.exam ?? 'CET4', `${params.paperId}@test`, params.isFixture ?? 0, now],
  );
  const materialId = `${params.paperId}-M`;
  await db.execute(
    `INSERT INTO materials
       (material_id, paper_id, type, template, content_json, review_state, needs_recheck, updated_at)
     VALUES ($1, $2, 'cet_reading', 'passage', '{"title":"test"}', 'reviewed', 0, $3)
     ON CONFLICT (material_id) DO NOTHING`,
    [materialId, params.paperId, now],
  );
  await db.execute(
    `INSERT INTO items
       (item_id, paper_id, paper_order, printed_no, section_material_id, type,
        transcription_state, key_state, evidence_state, ai_review_state, item_publishable, payload_json, updated_at)
     VALUES ($1, $2, $3, $3, $4, 'cet_reading', 'reviewed', 'reviewed', 'reviewed', 'reviewed', 1, $5, $6)
     ON CONFLICT (item_id) DO NOTHING`,
    [
      params.itemId,
      params.paperId,
      params.printedNo,
      materialId,
      JSON.stringify({
        stem: params.stem,
        options: params.options,
        answerKey: params.answerKey,
        reviewedExplanationZh: params.explanationZh,
      }),
      now,
    ],
  );
  await db.execute(
    `INSERT INTO attempts
       (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (attempt_id) DO NOTHING`,
    [
      params.attemptId,
      DEFAULT_USER_ID,
      params.paperId,
      `${params.paperId}@test`,
      params.exam ?? 'CET4',
      params.mode ?? 'practice',
      params.attemptStatus ?? 'submitted',
      Date.parse(T0),
      T0,
    ],
  );
  await db.execute(
    `INSERT INTO attempt_item_states
       (attempt_id, item_id, draft_answer, checked_at, is_correct, updated_at)
     VALUES ($1, $2, 'A', $3, $4, $5)`,
    [
      params.attemptId,
      params.itemId,
      params.checked === false ? null : now,
      params.isCorrect === undefined ? 0 : params.isCorrect,
      now,
    ],
  );
  return { paperId: params.paperId, itemId: params.itemId };
}

describe('AI teaching cards: whitelist sanitization and interactive tools', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db?.close();
  });

  it('sanitizes cards to allowed display fields only and drops technical keys/raw JSON', () => {
    const vocab = sanitizeAiCardProps('vocab_matrix', {
      title: '易混词对照',
      note: '先看搭配再看词性',
      vocabId: 'voc-secret',
      paperId: 'CET4-2025-12-1',
      debug: { raw: true },
      entries: [
        {
          vocabId: 'voc-1',
          word: 'affect',
          pos: 'v.',
          meaningZh: '影响（动词）',
          contrastZh: '多作动词，强调对……产生影响',
          example: 'Smoking affects health.',
          itemId: 'CET4-2025-12-1-46',
        },
        { term: 'effect', pos: 'n.', meaningZh: '影响；效果', technicalKey: 'x' },
      ],
    })!;
    expect(vocab).toBeTruthy();
    expect(Object.keys(vocab).sort()).toEqual(['entries', 'note', 'title']);
    expect(JSON.stringify(vocab)).not.toContain('voc-1');
    expect(JSON.stringify(vocab)).not.toContain('CET4-2025-12-1');
    expect((vocab.entries as Array<Record<string, unknown>>)[0]).toEqual({
      term: 'affect',
      pos: 'v.',
      meaningZh: '影响（动词）',
      contrastZh: '多作动词，强调对……产生影响',
      example: 'Smoking affects health.',
    });

    const writing = sanitizeAiCardProps('writing_diff', {
      title: '写作对照',
      attemptId: 'att-secret',
      originalSentence: 'I think this is very good.',
      revised: 'From my perspective, this measure is highly beneficial.',
      minimalEdit: '将 very good 改为 highly beneficial',
      reasonZh: '用更准确正式的书面表达',
      answerKey: 'A',
    })!;
    expect(Object.keys(writing).sort()).toEqual(['items', 'title'].filter((k) => k in writing).sort());
    expect((writing.items as Array<Record<string, unknown>>)[0]).toMatchObject({
      original: 'I think this is very good.',
      improved: 'From my perspective, this measure is highly beneficial.',
      minimalEdit: '将 very good 改为 highly beneficial',
      reasonZh: '用更准确正式的书面表达',
    });
    expect(JSON.stringify(writing)).not.toContain('att-secret');
    expect(JSON.stringify(writing)).not.toContain('answerKey');

    const drill = sanitizeAiCardProps('mini_drill', {
      title: '无中生有干扰项',
      itemId: 'CET4-2025-12-1-48',
      items: [
        {
          itemId: 'CET4-2025-12-1-48',
          question: 'Which option is NOT mentioned in the passage?',
          choices: { A: 'Option A text', B: 'Option B text', C: 'Option C text', D: 'Option D text' },
          answer: 'B',
          explanation: '原文没有提及 B。',
          tip: '先回原文定位。',
          officialAnswer: 'secret',
        },
      ],
    })!;
    expect(Object.keys(drill).sort()).toEqual(['items', 'origin', 'title']);
    expect(JSON.stringify(drill)).not.toContain('CET4-2025-12-1');
    expect(JSON.stringify(drill)).not.toContain('officialAnswer');
    expect(drill.origin).toBe('ai_generated');
    const drillItem = (drill.items as Array<Record<string, unknown>>)[0];
    expect(drillItem.answerKey).toBe('B');
    expect(Object.keys(drillItem).sort()).toEqual(['answerKey', 'explanationZh', 'options', 'prompt', 'tip']);

    const plan = sanitizeAiCardProps('study_plan_draft', {
      title: '计划草稿',
      goalSummary: '先练阅读定位',
      budgetMinutes: 20,
      materialId: 'CET4-2025-12-1-C1',
      tasks: [
        {
          title: '限时阅读训练',
          materialId: 'CET4-2025-12-1-C1',
          estimatedMinutes: 15,
          actions: ['定位关键词', '回原文核对'],
          successCriteria: '独立正确率达到 80%',
          availabilityNote: '使用已审核材料',
          internalKey: 'drop-me',
        },
      ],
    })!;
    expect(Object.keys(plan).sort()).toEqual(['budgetMinutes', 'goalSummary', 'tasks', 'title']);
    expect(JSON.stringify(plan)).not.toContain('materialId');
    expect(JSON.stringify(plan)).not.toContain('internalKey');
    expect(JSON.stringify(plan)).not.toContain('CET4-2025-12-1');

    expect(sanitizeAiCardProps('vocab_matrix', { title: '空卡片', entries: [{ word: 'only' }] })).toBeNull();
    expect(sanitizeAiCardProps('unknown_card', { title: 'x' })).toBeNull();
    expect(
      sanitizeAiCardProps('mini_drill', {
        items: [{ prompt: 'q', options: ['A. one', 'B. two'], answerKey: 'D' }],
      }),
    ).toBeNull();
  });

  it('present_ai_card and drill_create_temp_practice return ephemeral sanitized cards without DB writes', async () => {
    await insertVocab(db, 'voc-1', 'curriculum', '课程；全部课程', { pos: 'n.' });
    await insertVocab(db, 'voc-2', 'schedule', '时间表；日程安排', { pos: 'n.' });
    await insertVocab(db, 'voc-3', 'deadline', '截止日期', { pos: 'n.' });

    const beforeItems = await db.queryOne<{ c: number | string }>(`SELECT COUNT(*) AS c FROM items`);
    const beforePlans = await db.queryOne<{ c: number | string }>(`SELECT COUNT(*) AS c FROM study_plans`);

    const presented = (await presentAiCardTool(
      {
        cardType: 'vocab_matrix',
        props: {
          title: '课程相关词',
          vocabId: 'voc-1',
          entries: [{ word: 'curriculum', meaningZh: '课程', contrastZh: '可数/不可数含义' }],
        },
      },
      ctxFor(db),
    )) as { ok: boolean; card: AiCard; cards: AiCard[] };
    expect(presented.ok).toBe(true);
    expect(presented.cards).toEqual([presented.card]);
    expect(presented.card.type).toBe('vocab_matrix');
    expect(JSON.stringify(presented.card)).not.toContain('vocabId');

    const passed = (await createTempDrillTool(
      {
        title: '干扰项微训练',
        skill: '阅读排除',
        items: [
          {
            prompt: 'Which statement is supported by the passage?',
            options: [
              { key: 'A', text: 'It was mentioned explicitly.' },
              { key: 'B', text: 'It was never mentioned.' },
              { key: 'C', text: 'It contradicts the autho.' },
              { key: 'D', text: 'It is unrelated.' },
            ],
            answerKey: 'A',
            explanationZh: 'A 在原文中有明确依据。',
            itemId: 'CET4-2025-12-1-48',
          },
        ],
      },
      ctxFor(db),
    )) as { ok: boolean; temporary: boolean; persisted: boolean; card: AiCard; cards: AiCard[] };
    expect(passed).toMatchObject({ ok: true, temporary: true, persisted: false });
    expect(passed.cards).toEqual([passed.card]);
    const props = miniDrillProps(passed.card);
    expect(props.origin).toBe('ai_generated');
    expect(props.sourceNote).toContain('非官方');
    expect(props.items).toHaveLength(1);
    expect(props.items[0].answerKey).toBe('A');
    expect(props.items[0].options).toHaveLength(4);
    expect(JSON.stringify(passed.card)).not.toContain('CET4-2025-12-1-48');

    // Without generated items the tool falls back to deterministic review from saved vocab.
    const deterministic = (await createTempDrillTool({}, ctxFor(db))) as {
      ok: boolean;
      temporary: boolean;
      persisted: boolean;
      card: AiCard;
    };
    expect(deterministic).toMatchObject({ ok: true, temporary: true, persisted: false });
    const detProps = miniDrillProps(deterministic.card);
    expect(detProps.origin).toBe('deterministic_review');
    expect(detProps.sourceNote).toContain('非官方');
    expect(detProps.items).toHaveLength(3);
    for (const item of detProps.items) {
      expect(item.options.length).toBeGreaterThanOrEqual(2);
      expect(item.options.length).toBeLessThanOrEqual(4);
      expect(item.options.some((option) => option.key === item.answerKey)).toBe(true);
      expect(item.prompt).toContain('四级语境');
    }
    const stems = detProps.items.map((item) => item.prompt);
    expect(new Set(stems).size).toBe(3);
    const correctMeaning = detProps.items.map((item) => item.options.find((o) => o.key === item.answerKey)?.text);
    expect(correctMeaning).toEqual(expect.arrayContaining(['课程；全部课程', '时间表；日程安排', '截止日期']));
    expect(JSON.stringify(deterministic.card)).not.toContain('voc-1');

    const invalid = await presentAiCardTool({ cardType: 'mini_drill', props: { items: [] } }, ctxFor(db)).catch(
      (err) => err as Error & { code?: string },
    );
    expect((invalid as { code?: string }).code).toBe('INVALID_AI_CARD');

    // Pure card generation must not write official items or study plans.
    expect(Number((await db.queryOne<{ c: number | string }>(`SELECT COUNT(*) AS c FROM items`))!.c)).toBe(
      Number(beforeItems!.c),
    );
    expect(Number((await db.queryOne<{ c: number | string }>(`SELECT COUNT(*) AS c FROM study_plans`))!.c)).toBe(
      Number(beforePlans!.c),
    );
  });

  it('builds deterministic mini drills from saved vocab and unlocked wrong items only (no locked answers)', async () => {
    expect(await buildDeterministicReviewCard(db, DEFAULT_USER_ID)).toBeNull();

    // Single saved word still yields answerable 2-option deterministic review.
    await insertVocab(db, 'voc-single', 'ambiguous', '模棱两可的；含糊的', { pos: 'adj.', lapse: 2, review: 1 });
    const singleCard = (await buildDeterministicReviewCard(db, DEFAULT_USER_ID))!;
    expect(singleCard.type).toBe('mini_drill');
    const singleProps = miniDrillProps(singleCard);
    expect(singleProps.items).toHaveLength(1);
    expect(singleProps.items[0].prompt).toContain('ambiguous');
    expect(singleProps.items[0].options).toHaveLength(2);
    expect(singleProps.items[0].options.find((o) => o.key === singleProps.items[0].answerKey)?.text).toBe(
      '模棱两可的；含糊的',
    );
    expect(singleProps.origin).toBe('deterministic_review');
    expect(singleProps.sourceNote).toContain('非官方');

    // Add a checked wrong practice item (answer already unlocked by the learner).
    await insertWrongItemFixture(db, {
      attemptId: 'att-wrong-1',
      itemId: 'CET4-2025-12-1-46',
      paperId: 'CET4-2025-12-1',
      printedNo: 46,
      stem: 'What does the author suggest about sleep timing?',
      options: [
        { key: 'A', text: 'It should follow a fixed schedule.' },
        { key: 'B', text: 'It matters more than sleep duration.' },
        { key: 'C', text: 'It is unrelated to health.' },
        { key: 'D', text: 'It only affects older adults.' },
      ],
      answerKey: 'B',
      explanationZh: '原文强调服药与睡眠时机相关。',
      checked: true,
      isCorrect: 0,
      attemptStatus: 'submitted',
    });

    // A locked wrong-looking item without checked/revealed state must never leak.
    await insertWrongItemFixture(db, {
      attemptId: 'att-locked-1',
      itemId: 'CET4-2025-12-1-47',
      paperId: 'CET4-2025-12-1',
      printedNo: 47,
      stem: 'LOCKED STEM SHOULD NEVER APPEAR',
      options: [
        { key: 'A', text: 'LOCKED OPTION A' },
        { key: 'B', text: 'LOCKED OPTION B' },
      ],
      answerKey: 'A',
      explanationZh: 'LOCKED EXPLANATION SHOULD NEVER APPEAR',
      checked: false,
      isCorrect: 0,
      attemptStatus: 'in_progress',
    });

    const card = (await buildDeterministicReviewCard(db, DEFAULT_USER_ID, { limit: 3 }))!;
    const props = miniDrillProps(card);
    expect(props.origin).toBe('deterministic_review');
    expect(props.sourceNote).toContain('收藏词');
    expect(props.items).toHaveLength(2);
    const wrongItem = props.items.find((item) => item.prompt.includes('sleep timing'));
    expect(wrongItem).toBeTruthy();
    expect(wrongItem!.answerKey).toBe('B');
    expect(wrongItem!.options).toHaveLength(4);
    expect(wrongItem!.explanationZh).toContain('睡眠时机');
    expect(JSON.stringify(card)).not.toContain('LOCKED STEM');
    expect(JSON.stringify(card)).not.toContain('CET4-2025-12-1');
    expect(JSON.stringify(card)).not.toContain('itemId');

    // Same user, only wrong item with no saved vocab (new user) still gets review card; locked item alone yields null.
    const otherUser = 'drill-user-2';
    await db.execute(
      `INSERT INTO users (user_id, display_name, target_exam, created_at) VALUES ($1, '二号学员', 'CET4', $2)`,
      [otherUser, T0],
    );
    expect(await buildDeterministicReviewCard(db, otherUser)).toBeNull();

    // During an in-progress exam, deterministic review must respect the global AI lock.
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-exam-during-drill', $1, 'CET4-2025-12-1', 'CET4-2025-12-1@test', 'CET4', 'exam', 'in_progress', $2, $3)`,
      [DEFAULT_USER_ID, Date.parse(T0), T0],
    );
    await expect(buildDeterministicReviewCard(db, DEFAULT_USER_ID)).rejects.toMatchObject({
      code: 'EXAM_IN_PROGRESS_LOCKED',
    });
  });

  it('requires confirmation semantics for study_plan_create and reuses the study planner service', async () => {
    const env = { ...process.env, LLM_API_KEY: '' };
    const result = (await createStudyPlanTool({ budgetMinutes: 25 }, ctxFor(db, env))) as {
      ok: boolean;
      plan: StudyPlanRecord;
      card: AiCard;
      cards: AiCard[];
    };
    expect(result.ok).toBe(true);
    expect(result.plan.status).toBe('in_progress');
    expect(result.plan.budgetMinutes).toBe(25);
    expect(result.cards).toEqual([result.card]);
    expect(result.card.type).toBe('study_plan_draft');
    const props = result.card.props as Record<string, unknown>;
    expect(props.applied).toBe(true);
    expect(props.budgetMinutes).toBe(25);
    expect(props.note).toContain('确认');
    const tasks = props.tasks as Array<Record<string, unknown>>;
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    for (const task of tasks) {
      expect(task.title).toBeTruthy();
      expect(task).not.toHaveProperty('materialId');
      expect(task).not.toHaveProperty('internalKey');
    }
    expect(JSON.stringify(result.card)).not.toContain('planId');
    expect(JSON.stringify(result.card)).not.toContain('blind_attempt');
    expect(JSON.stringify(result.card)).not.toContain('review_evidence');

    const planRow = await db.queryOne<{ plan_id: string; user_id: string; status: string; budget_minutes: number }>(
      `SELECT plan_id, user_id, status, budget_minutes FROM study_plans WHERE plan_id = $1`,
      [result.plan.planId],
    );
    expect(planRow).toMatchObject({
      plan_id: result.plan.planId,
      user_id: DEFAULT_USER_ID,
      status: 'in_progress',
      budget_minutes: 25,
    });
    const current = await getCurrentStudyPlan(db, DEFAULT_USER_ID);
    expect(current?.planId).toBe(result.plan.planId);
    expect(current?.status).toBe('in_progress');

    // A draft card can be presented without applying it; it must stay display-only.
    const draft = (await presentAiCardTool(
      {
        cardType: 'study_plan_draft',
        props: {
          title: '计划预览',
          goalSummary: '本周主攻阅读定位',
          budgetMinutes: 20,
          applied: false,
          note: '确认后才会加入学习计划',
          tasks: [
            {
              title: '定位训练',
              estimatedMinutes: 12,
              actions: ['圈关键词', '回原文定位'],
              successCriteria: '3 题内定位准确',
              materialId: 'should-drop',
            },
          ],
        },
      },
      ctxFor(db, env),
    )) as { card: AiCard };
    expect(draft.card.type).toBe('study_plan_draft');
    expect((draft.card.props as Record<string, unknown>).applied).toBe(false);
    expect(JSON.stringify(draft.card)).not.toContain('materialId');
    const planCount = await db.queryOne<{ c: number | string }>(`SELECT COUNT(*) AS c FROM study_plans`);
    expect(Number(planCount!.c)).toBe(1);

    const builtFromPlan = buildStudyPlanDraftCard(
      { ...result.plan, status: 'active' },
      { applied: false },
    );
    expect(builtFromPlan?.type).toBe('study_plan_draft');
    expect((builtFromPlan?.props as Record<string, unknown>).applied).toBe(false);
  });
  it('registers the three AI card tools with ephemeral vs confirmation semantics', () => {
    const specs = buildToolsForContext({});
    const byName = new Map(specs.map((spec) => [spec.name, spec]));

    const present = byName.get('present_ai_card');
    expect(present).toBeTruthy();
    expect(present).toMatchObject({
      side: 'server',
      domain: 'core',
      isWriteTool: false,
    });
    expect(present?.risk).not.toBe('write_confirm');

    const drill = byName.get('drill_create_temp_practice');
    expect(drill).toBeTruthy();
    expect(drill).toMatchObject({
      side: 'server',
      domain: 'core',
      isWriteTool: false,
    });
    expect(drill?.risk).not.toBe('write_confirm');

    const plan = byName.get('study_plan_create');
    expect(plan).toBeTruthy();
    expect(plan).toMatchObject({
      side: 'server',
      domain: 'core',
      risk: 'write_confirm',
      isWriteTool: true,
      idempotent: true,
    });
    expect(typeof plan?.confirmationSummary).toBe('function');
    expect(plan?.confirmationSummary?.({ budgetMinutes: 25 })).toContain('25');
    expect(plan?.confirmationSummary?.({ budgetMinutes: 25 })).toContain('确认');
  });
});
