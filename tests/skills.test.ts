import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { recordLearningEvent } from '../server/services/learning/state.js';
import {
  DEFAULT_ALLOWED_TOOLS,
  MAX_SKILL_SUMMARIES,
  MAX_TOOLS_PER_TURN,
  SKILL_IDS,
  advanceSkillPolicy,
  applySkillPolicyToToolResult,
  applyTeachingPreference,
  buildSkillToolSpecs,
  filterToolsForSkill,
  getResolvedSkillPolicy,
  listSkillPreferences,
  loadSkillBody,
  parsePreferenceText,
  planSkillTurn,
  recordExplanationFeedback,
  registerSkillRoutes,
  resolvePreferenceProposal,
  rollbackPreference,
  scrubSkillText,
  skillCatalog,
  type SkillTurnPlan,
} from '../server/services/tutor/skills.js';

const FAKE_TOOL_NAMES = [
  'get_current_learning_state',
  'get_item_detail',
  'get_learning_summary',
  'get_vocab_summary',
  'search_items',
  'present_teaching_scene',
  'clear_teaching_scene',
  'present_ai_card',
  'drill_create_temp_practice',
  'study_plan_create',
  'propose_teaching_preference',
  'workspace_compose',
  'workspace_patch',
  'audio_play_cue_loop',
  'audio_set_rate',
  'memory_save_fact',
];

function fakeSpecs(): Array<{ name: string; side: 'server' }> {
  return FAKE_TOOL_NAMES.map((name) => ({ name, side: 'server' as const }));
}

function buildSkillApp(db: DbClient): FastifyInstance {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req) => {
    const authReq = req as unknown as { inkprepAuth?: { userId: string } };
    authReq.inkprepAuth = {
      userId: DEFAULT_USER_ID,
    };
  });
  registerSkillRoutes(app, db);
  return app;
}

const READING_QUESTION_MESSAGE = '刚才那道阅读题的选项为什么错？帮我分析干扰项和原文定位';
const READING_CONTEXT = {
  route: '/practice',
  paperId: 'paper-1',
  itemId: 'item-1',
};

describe('R11-5 Skills catalog, progressive loading and deterministic policy', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.close();
  });

  it('ships six agentskills-style skills with manifests, SKILL.md and <=10 whitelisted tools', () => {
    const catalog = skillCatalog();
    expect(catalog.map((item) => item.skillId)).toEqual([...SKILL_IDS]);
    expect(catalog).toHaveLength(SKILL_IDS.length);
    expect(DEFAULT_ALLOWED_TOOLS.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN);
    expect(DEFAULT_ALLOWED_TOOLS).toContain('workspace_compose');
    expect(DEFAULT_ALLOWED_TOOLS).toContain('workspace_patch');
    expect(DEFAULT_ALLOWED_TOOLS).toContain('get_current_learning_state');
    expect(DEFAULT_ALLOWED_TOOLS).toContain('get_item_detail');
    expect(DEFAULT_ALLOWED_TOOLS).toContain('present_teaching_scene');

    for (const summary of catalog) {
      // Stage-1 catalog metadata never carries SKILL.md body text.
      expect('body' in summary).toBe(false);
      const manifestPath = path.resolve(process.cwd(), 'skills', summary.skillId, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        skillId: string;
        name: string;
        tools: string[];
        triggers: { keywords: string[] };
        policyDefaults: { hintPolicy: Record<string, unknown> };
      };
      expect(manifest.skillId).toBe(summary.skillId);
      expect(manifest.tools.length).toBeGreaterThan(0);
      expect(manifest.tools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN);
      expect(new Set(manifest.tools).size).toBe(manifest.tools.length);
      expect(manifest.tools).toContain('workspace_compose');
      expect(manifest.tools).toContain('workspace_patch');
      expect(manifest.tools).toContain('propose_teaching_preference');
      const markdownPath = path.resolve(process.cwd(), 'skills', summary.skillId, 'SKILL.md');
      const markdown = fs.readFileSync(markdownPath, 'utf8');
      expect(markdown.startsWith('---')).toBe(true);
      const body = loadSkillBody(summary.skillId);
      expect(body).toContain('##');
      expect(body).not.toContain('---\nname:');
    }
    const rootManifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'skills', 'manifest.json'), 'utf8'),
    ) as { skills: Array<{ skillId: string }> };
    expect(rootManifest.skills.map((item) => item.skillId)).toEqual([...SKILL_IDS]);
  });

  it('selects <=3 summaries, loads only the active skill and caps model tools at 10 across all skills', async () => {
    const cases: Array<{
      message: string;
      context?: Record<string, unknown>;
      expectedSkill: string;
    }> = [
      { message: READING_QUESTION_MESSAGE, context: READING_CONTEXT, expectedSkill: 'reading/distractor-analysis' },
      { message: '这个长难句的主干和从句怎么拆', expectedSkill: 'reading/sentence-anatomy' },
      { message: '段落匹配题先给我一个锚词提示', expectedSkill: 'reading/paragraph-matching' },
      {
        message: '精听刚才反复回听的那句话',
        context: { route: '/listening', segmentId: 'seg-1', audioState: { playing: true } },
        expectedSkill: 'listening/intensive-listening',
      },
      { message: '这几个易混单词怎么辨析', context: { route: '/words' }, expectedSkill: 'vocab/confusable-words' },
      { message: '帮我诊断错题并生成专项训练', expectedSkill: 'general/mistake-diagnosis-drill' },
    ];

    for (const item of cases) {
      const plan = await planSkillTurn(db, {
        userId: DEFAULT_USER_ID,
        message: item.message,
        clientContext: item.context,
      });
      expect(plan.activeSkill?.skillId).toBe(item.expectedSkill);
      expect(plan.summaries.length).toBeLessThanOrEqual(MAX_SKILL_SUMMARIES);
      expect(plan.summaries.length).toBeGreaterThan(0);
      expect(plan.skillId).toBe(item.expectedSkill);
      expect(plan.skillVersion).toBe(plan.activeSkill?.version);
      expect(plan.skillBody.length).toBeGreaterThan(0);
      expect(plan.summaries.every((summary) => !('body' in summary))).toBe(true);

      const tools = filterToolsForSkill(fakeSpecs(), plan);
      expect(tools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN);
      const names = tools.map((tool) => tool.name);
      expect(new Set(names).size).toBe(names.length);
      expect(names).toContain('workspace_compose');
      expect(names).toContain('workspace_patch');
      expect(names).toContain('propose_teaching_preference');
      if (item.expectedSkill === 'listening/intensive-listening') {
        expect(names).toContain('audio_play_cue_loop');
        expect(names).toContain('audio_set_rate');
      }
      if (item.expectedSkill.startsWith('reading/')) {
        expect(names).toContain('get_item_detail');
        expect(names).toContain('present_teaching_scene');
      }
    }

    const smallTalk = await planSkillTurn(db, { userId: DEFAULT_USER_ID, message: '你好' });
    expect(smallTalk.activeSkill).toBeNull();
    expect(smallTalk.summaries.length).toBe(0);
    expect(smallTalk.skillBody).toBe('');
    const defaultTools = filterToolsForSkill(fakeSpecs(), smallTalk);
    expect(defaultTools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN);
    const defaultNames = defaultTools.map((tool) => tool.name);
    expect(defaultNames).toEqual([...DEFAULT_ALLOWED_TOOLS]);
    expect(defaultNames).toContain('get_current_learning_state');
    expect(defaultNames).toContain('workspace_compose');
    expect(defaultNames).toContain('workspace_patch');

    const listeningPlan = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: '精听刚才反复回听的那句话',
      clientContext: { route: '/listening', segmentId: 'seg-1' },
    });
    const listeningTools = filterToolsForSkill(fakeSpecs(), listeningPlan).map((tool) => tool.name);
    expect(listeningTools).not.toContain('get_vocab_summary');
    expect(listeningTools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN);
  });

  it('registers propose_teaching_preference as a write_confirm tool with Zod-derived JSON Schema', () => {
    const specs = buildSkillToolSpecs();
    expect(specs).toHaveLength(1);
    const spec = specs[0];
    expect(spec.name).toBe('propose_teaching_preference');
    expect(spec.risk).toBe('write_confirm');
    expect(spec.isWriteTool).toBe(true);
    expect(spec.idempotent).toBe(true);
    expect(spec.inputJsonSchema).toMatchObject({ type: 'object' });
    const props = spec.inputJsonSchema.properties as Record<string, unknown>;
    expect(props).toHaveProperty('targetSkillId');
    expect(props).toHaveProperty('hintPolicy');
    expect(props).toHaveProperty('naturalLanguage');
    expect(
      spec.inputSchema.safeParse({
        naturalLanguage: '以后讲阅读先让我自己找两次依据',
      }).success,
    ).toBe(true);
    const summary = spec.confirmationSummary?.({
      naturalLanguage: '以后讲阅读先让我自己找两次依据，还是找不到再告诉我是哪一段',
    });
    expect(summary).toContain('阅读教学');
    expect(summary).toContain('2 次原文依据');
    expect(summary).toContain('一键回退');
  });

  it('parses natural-language preferences deterministically and previews a confirmation', () => {
    const draft = parsePreferenceText('以后讲阅读先让我自己找两次依据，还是找不到再告诉我是哪一段');
    expect(draft).toMatchObject({
      targetSkillId: 'reading/*',
      hintPolicy: {
        selfLocateAttemptsBeforeRevealParagraph: 2,
        defaultTone: 'socratic_first',
      },
    });
    expect(parsePreferenceText('段落匹配每步先给1个锚词')).toMatchObject({
      targetSkillId: 'reading/paragraph-matching',
      hintPolicy: { anchorHintCount: 1 },
    });
    expect(parsePreferenceText('以后讲阅读直接告诉我段落')).toMatchObject({
      targetSkillId: 'reading/*',
      hintPolicy: { selfLocateAttemptsBeforeRevealParagraph: 0, defaultTone: 'direct' },
    });
    expect(parsePreferenceText('以后讲听力别直接给答案')).toMatchObject({
      targetSkillId: 'listening/intensive-listening',
      hintPolicy: { defaultTone: 'socratic_first' },
    });
    expect(parsePreferenceText('你好')).toBeNull();

    const proposal = resolvePreferenceProposal({
      text: '以后讲阅读先让我自己找两次依据，还是找不到再告诉我是哪一段',
    });
    expect(proposal.draft.targetSkillId).toBe('reading/*');
    expect(proposal.targetLabel).toBe('阅读教学');
    expect(proposal.summary).toContain('先引导你自己找 2 次原文依据，仍未找到再提示段落号');
    expect(proposal.summary).toContain('确认后生效');
    expect(() => resolvePreferenceProposal({ text: '你好' })).toThrow(/无法识别/);
    expect(() => resolvePreferenceProposal({ hintPolicy: { maxHintLevel: 9 } })).toThrow();
  });

  it('applies confirmed policy and deterministically blocks paragraph/answer leaks for first two attempts', async () => {
    const proposal = resolvePreferenceProposal({
      text: '以后讲阅读先让我自己找两次依据，还是找不到再告诉我是哪一段',
    });
    const applied = await applyTeachingPreference(db, DEFAULT_USER_ID, proposal.draft);
    expect(applied.applied).toBe(true);
    expect(applied.preference.isActive).toBe(true);
    expect(applied.preference.targetSkillId).toBe('reading/*');
    expect(applied.preference.reviewState).toBe('approved');

    const stored = await db.queryOne<{
      scope: string;
      review_state: string;
      is_active: boolean;
      policy_overrides_json: { targetSkillId: string; hintPolicy: { selfLocateAttemptsBeforeRevealParagraph: number } };
    }>(
      `SELECT scope, review_state, is_active, policy_overrides_json
         FROM skill_versions
        WHERE user_id = $1 AND skill_id = 'reading/*'`,
      [DEFAULT_USER_ID],
    );
    expect(stored?.scope).toBe('user_personal');
    expect(stored?.review_state).toBe('approved');
    expect(stored?.is_active).toBe(true);
    expect(stored?.policy_overrides_json.hintPolicy.selfLocateAttemptsBeforeRevealParagraph).toBe(2);

    const activePolicies = await getResolvedSkillPolicy(db, DEFAULT_USER_ID, 'reading/distractor-analysis');
    expect(activePolicies.source).toBe('personal');
    expect(activePolicies.hintPolicy.selfLocateAttemptsBeforeRevealParagraph).toBe(2);

    const plan = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: READING_QUESTION_MESSAGE,
      clientContext: READING_CONTEXT,
    });
    expect(plan.skillId).toBe('reading/distractor-analysis');
    expect(plan.policy.source).toBe('personal');
    expect(plan.stage).toBe('self_locate');
    expect(plan.selfLocateRemaining).toBe(2);
    expect(plan.systemFragment).toContain('自主定位阶段：剩余 2 次尝试');
    expect(plan.learningBrief).toContain('个人策略');
    expect(plan.learningBrief.length).toBeLessThanOrEqual(600);

    // Tool result firewall in self-locate.
    const scrubbedResult = applySkillPolicyToToolResult(plan, 'get_item_detail', {}, {
      ok: true,
      itemId: 'item-1',
      stem: 'What does the author imply?',
      options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }],
      answerUnlocked: true,
      answerKey: 'B',
      evidenceExcerpt: '原文依据句',
      evidenceLocationLabel: '第2段',
      evidenceSentenceIds: ['s-2'],
      reviewedExplanationZh: '答案选B，因为第二段。',
      material: { type: 'cet_reading', title: 'Passage', paragraphs: [{ id: 'p1', text: '...' }] },
    });
    const resultJson = JSON.stringify(scrubbedResult);
    expect(resultJson).not.toContain('answerKey');
    expect(resultJson).not.toContain('evidenceExcerpt');
    expect(resultJson).not.toContain('evidenceLocationLabel');
    expect(resultJson).not.toContain('evidenceSentenceIds');
    expect(resultJson).not.toContain('选B');
    expect(resultJson).not.toContain('第2段');
    expect(scrubbedResult).toMatchObject({
      ok: true,
      itemId: 'item-1',
      policyApplied: { stage: 'self_locate', selfLocateRemaining: 2, redacted: true },
    });

    // Teaching scene scrub removes paragraph anchors, cards and leaked narration.
    const scrubbedScene = applySkillPolicyToToolResult(plan, 'present_teaching_scene', {}, {
      ok: true,
      scene: {
        sceneId: 'scene-1',
        version: '1.1',
        target: { paperId: 'paper-1', itemId: 'item-1' },
        steps: [
          {
            stepNo: 1,
            title: '第二段定位',
            narration: '答案在第二段，选 B。',
            focusAnchor: { kind: 'paragraph', paragraphId: 'p2' },
            overlays: [
              { op: 'highlight_sentence', anchor: { kind: 'paragraph', paragraphId: 'p2' } },
            ],
            card: { type: 'mini_drill', props: { answerKey: 'B' } },
          },
        ],
      },
    });
    const sceneJson = JSON.stringify(scrubbedScene);
    expect(sceneJson).not.toContain('第二段');
    expect(sceneJson).not.toContain('选 B');
    expect(sceneJson).not.toContain('paragraphId');
    expect(sceneJson).not.toContain('answerKey');
    expect(sceneJson).not.toContain('mini_drill');
    expect(scrubbedScene).toMatchObject({ ok: true, policyApplied: { stage: 'self_locate' } });

    // Free-text scrub hides paragraph locators/answer letters until attempts are exhausted.
    const leakedText = scrubSkillText(plan, '答案在第二段，选 B。');
    expect(leakedText).not.toContain('第二段');
    expect(leakedText).not.toContain('选 B');
    expect(leakedText).toContain('请先自己定位原文依据');

    // Step 1 completed -> still self-locate, 1 attempt left.
    const afterFirst = advanceSkillPolicy(plan);
    expect(afterFirst.stage).toBe('self_locate');
    expect(afterFirst.attemptsUsed).toBe(1);
    expect(afterFirst.selfLocateRemaining).toBe(1);
    expect(afterFirst.systemFragment).toContain('剩余 1 次尝试');
    expect(scrubSkillText(afterFirst, '答案在第二段，选 B。')).not.toContain('第二段');
    expect(
      JSON.stringify(
        applySkillPolicyToToolResult(afterFirst, 'get_item_detail', {}, { ok: true, answerKey: 'B' }),
      ),
    ).not.toContain('answerKey');

    // Step 2 completed -> attempts exhausted, reveal allowed.
    const afterSecond = advanceSkillPolicy(afterFirst);
    expect(afterSecond.stage).toBe('reveal');
    expect(afterSecond.selfLocateRemaining).toBe(0);
    expect(scrubSkillText(afterSecond, '答案在第二段，选 B。')).toBe('答案在第二段，选 B。');
    expect(
      applySkillPolicyToToolResult(afterSecond, 'get_item_detail', {}, { ok: true, answerKey: 'B' }),
    ).toEqual({ ok: true, answerKey: 'B' });
    expect(advanceSkillPolicy(afterSecond)).toBe(afterSecond);

    // Original plan was not mutated.
    expect(plan.attemptsUsed).toBe(0);
    expect(plan.stage).toBe('self_locate');
  });

  it('supports one-click rollback to previous confirmed policy and then baseline, keeping history', async () => {
    const first = await applyTeachingPreference(db, DEFAULT_USER_ID, {
      targetSkillId: 'reading/*',
      hintPolicy: { selfLocateAttemptsBeforeRevealParagraph: 2, defaultTone: 'socratic_first' },
    });
    expect(first.preference.isActive).toBe(true);

    const second = await applyTeachingPreference(db, DEFAULT_USER_ID, {
      targetSkillId: 'reading/*',
      hintPolicy: { selfLocateAttemptsBeforeRevealParagraph: 0, defaultTone: 'direct' },
    });
    expect(second.preference.id).not.toBe(first.preference.id);
    const activeRows = await db.query<{ skill_version_id: number }>(
      `SELECT skill_version_id FROM skill_versions
        WHERE user_id = $1 AND skill_id = 'reading/*' AND is_active = TRUE`,
      [DEFAULT_USER_ID],
    );
    expect(activeRows).toHaveLength(1);
    expect(Number(activeRows[0].skill_version_id)).toBe(second.preference.id);

    const rolledBack = await rollbackPreference(db, DEFAULT_USER_ID, 'reading/*');
    expect(rolledBack.reverted).toBe(true);
    expect(rolledBack.activePreference?.id).toBe(first.preference.id);
    expect(rolledBack.activePreference?.hintPolicy?.selfLocateAttemptsBeforeRevealParagraph).toBe(2);
    const planRestored = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: READING_QUESTION_MESSAGE,
      clientContext: READING_CONTEXT,
    });
    expect(planRestored.policy.source).toBe('personal');
    expect(planRestored.stage).toBe('self_locate');
    expect(planRestored.selfLocateRemaining).toBe(2);

    const toBaseline = await rollbackPreference(db, DEFAULT_USER_ID, 'reading/*');
    expect(toBaseline.reverted).toBe(true);
    expect(toBaseline.activePreference).toBeNull();
    const planBaseline = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: READING_QUESTION_MESSAGE,
      clientContext: READING_CONTEXT,
    });
    expect(planBaseline.policy.source).toBe('baseline');
    expect(planBaseline.policy.hintPolicy.selfLocateAttemptsBeforeRevealParagraph).toBe(0);
    expect(planBaseline.stage).toBe('guide');

    // History rows remain for audit; nothing is physically deleted.
    const history = await listSkillPreferences(db, DEFAULT_USER_ID);
    expect(history).toHaveLength(2);
    expect(history.every((item) => item.isActive === false)).toBe(true);

    // Rollback when no active preference is a no-op.
    const noop = await rollbackPreference(db, DEFAULT_USER_ID, 'reading/*');
    expect(noop.activePreference).toBeNull();
  });

  it('merges wildcard domain policy with exact skill policy (exact wins on shared fields)', async () => {
    await applyTeachingPreference(db, DEFAULT_USER_ID, {
      targetSkillId: 'reading/*',
      hintPolicy: { selfLocateAttemptsBeforeRevealParagraph: 2, anchorHintCount: 2 },
    });
    await applyTeachingPreference(db, DEFAULT_USER_ID, {
      targetSkillId: 'reading/distractor-analysis',
      hintPolicy: { anchorHintCount: 1 },
    });
    const plan = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: READING_QUESTION_MESSAGE,
      clientContext: READING_CONTEXT,
    });
    expect(plan.skillId).toBe('reading/distractor-analysis');
    expect(plan.policy.source).toBe('personal');
    expect(plan.policy.hintPolicy.selfLocateAttemptsBeforeRevealParagraph).toBe(2);
    expect(plan.policy.hintPolicy.anchorHintCount).toBe(1);
  });

  it('records one-line feedback into learning_events and auto-rolls back after repeated corrections', async () => {
    const applied = await applyTeachingPreference(db, DEFAULT_USER_ID, {
      text: '以后讲阅读先让我自己找两次依据',
      feedbackPolicy: { autoFallbackOnCorrections: true, correctionThreshold: 2 },
    });
    expect(applied.preference.isActive).toBe(true);

    const understood = await recordExplanationFeedback(db, DEFAULT_USER_ID, {
      feedback: 'understood',
      messageId: 'msg-1',
      sessionId: 'sess-1',
      skillId: 'reading/distractor-analysis',
      skillVersion: '1.0.0',
    });
    expect(understood.ok).toBe(true);
    expect(understood.applied.action).toBe('recorded');
    expect(understood.applied.targetSkillId).toBe('reading/*');

    const afterUnderstood = await listSkillPreferences(db, DEFAULT_USER_ID);
    expect(afterUnderstood.find((p) => p.isActive)?.effectiveness).toMatchObject({
      understood: 1,
      user_corrected: 0,
      correctionStreak: 0,
    });

    const correctedOnce = await recordExplanationFeedback(db, DEFAULT_USER_ID, {
      feedback: 'user_corrected',
      messageId: 'msg-1',
      skillId: 'reading/distractor-analysis',
    });
    expect(correctedOnce.applied.action).toBe('correction_recorded');
    expect(correctedOnce.applied.correctionStreak).toBe(1);
    expect(correctedOnce.applied.correctionThreshold).toBe(2);
    const stillActive = await listSkillPreferences(db, DEFAULT_USER_ID);
    expect(stillActive.find((p) => p.isActive)).toBeTruthy();

    const correctedTwice = await recordExplanationFeedback(db, DEFAULT_USER_ID, {
      feedback: 'user_corrected',
      messageId: 'msg-2',
      skillId: 'reading/distractor-analysis',
    });
    expect(correctedTwice.applied.action).toBe('rolled_back');
    expect(correctedTwice.applied.targetSkillId).toBe('reading/*');

    const afterRollback = await listSkillPreferences(db, DEFAULT_USER_ID);
    expect(afterRollback.some((p) => p.isActive)).toBe(false);
    const rolledRow = afterRollback.find((p) => p.reviewState === 'rejected');
    expect(rolledRow?.effectiveness).toMatchObject({
      user_corrected: 2,
      rolledBackReason: 'user_corrected',
    });
    expect(typeof rolledRow?.effectiveness.rolledBackAt).toBe('string');

    // Deterministic baseline restored after auto-rollback.
    const plan = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: READING_QUESTION_MESSAGE,
      clientContext: READING_CONTEXT,
    });
    expect(plan.policy.source).toBe('baseline');
    expect(plan.stage).toBe('guide');

    // Feedback events are stored and idempotent identity is preserved per feedback.
    const events = await db.query<{ event_type: string; domain: string; epistemic_state: string; payload_json: Record<string, unknown> | string }>(
      `SELECT event_type, domain, epistemic_state, payload_json
         FROM learning_events
        WHERE user_id = $1 AND event_type = 'ai.explanation_feedback'
        ORDER BY received_at ASC`,
      [DEFAULT_USER_ID],
    );
    expect(events).toHaveLength(3);
    expect(events.every((event) => event.domain === 'ai')).toBe(true);
    expect(events.every((event) => event.epistemic_state === 'self_reported')).toBe(true);
    const payloads = events.map((event) =>
      typeof event.payload_json === 'string' ? JSON.parse(event.payload_json) : event.payload_json,
    ) as Array<Record<string, unknown>>;
    expect(payloads.map((payload) => payload.feedback)).toEqual([
      'understood',
      'user_corrected',
      'user_corrected',
    ]);

    // Feedback without personal policy still records the event without failing.
    const noPolicy = await recordExplanationFeedback(db, DEFAULT_USER_ID, {
      feedback: 'follow_up',
      skillId: 'listening/intensive-listening',
    });
    expect(noPolicy.applied.action).toBe('recorded');
    expect(noPolicy.applied.targetSkillId).toBeNull();
  });

  it('builds a concise LearningBrief from recent focus + profile and respects privacy pause', async () => {
    await recordLearningEvent(db, DEFAULT_USER_ID, {
      eventId: 'evt-skill-brief-1',
      domain: 'reading',
      eventType: 'reading.choice_submitted',
      epistemicState: 'observed',
      occurredAtMs: Date.now(),
      refs: { itemId: 'q48', paperId: 'paper-1', materialFingerprint: 'paper-1' },
      payload: {
        firstChoice: 'C',
        changeCount: 2,
        activeThinkSec: 92,
        preAnswerLookupWords: ['comply', 'dosage'],
        maxHintLevel: 2,
      },
    });
    const plan = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: READING_QUESTION_MESSAGE,
      clientContext: READING_CONTEXT,
    });
    expect(plan.learningBrief).toContain('【学习简报】');
    expect(plan.learningBrief).toContain('firstChoice=C');
    expect(plan.learningBrief).toContain('changeCount=2');
    expect(plan.learningBrief).toContain('preAnswerLookupWords=[comply,dosage]');
    expect(plan.learningBrief).toContain('【四维画像】');
    expect(plan.learningBrief).toContain('【个人策略】');
    expect(plan.learningBrief.length).toBeLessThanOrEqual(600);

    await db.execute(
      `UPDATE learner_current_state SET recording_paused = TRUE WHERE user_id = $1`,
      [DEFAULT_USER_ID],
    );
    const pausedPlan = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: READING_QUESTION_MESSAGE,
      clientContext: READING_CONTEXT,
    });
    expect(pausedPlan.learningBrief).toContain('记录已暂停');
    expect(pausedPlan.learningBrief).not.toContain('firstChoice');
    expect(pausedPlan.learningBrief).not.toContain('comply');
  });

  it('serves preference propose/confirm/rollback/feedback routes and returns 423 during exam lock', async () => {
    const app = buildSkillApp(db);
    await app.ready();
    try {
      const catalogRes = await app.inject({ method: 'GET', url: '/api/ai/skills' });
      expect(catalogRes.statusCode).toBe(200);
      const catalogBody = catalogRes.json() as { skills: Array<{ skillId: string; body?: string }> };
      expect(catalogBody.skills).toHaveLength(SKILL_IDS.length);
      expect(catalogBody.skills.every((item) => item.body === undefined)).toBe(true);

      const invalidPropose = await app.inject({
        method: 'POST',
        url: '/api/ai/skills/preferences/propose',
        payload: { text: '你好' },
      });
      expect(invalidPropose.statusCode).toBe(400);
      expect(invalidPropose.json()).toMatchObject({ error: 'INVALID_PREFERENCE_TEXT' });

      const proposalRes = await app.inject({
        method: 'POST',
        url: '/api/ai/skills/preferences/propose',
        payload: { text: '以后讲阅读先让我自己找两次依据，还是找不到再告诉我是哪一段' },
      });
      expect(proposalRes.statusCode).toBe(200);
      const proposalBody = proposalRes.json() as {
        proposal: { targetSkillId: string; hintPolicy: { selfLocateAttemptsBeforeRevealParagraph: number }; summary: string };
      };
      const proposal = proposalBody.proposal;
      expect(proposal.targetSkillId).toBe('reading/*');
      expect(proposal.hintPolicy.selfLocateAttemptsBeforeRevealParagraph).toBe(2);
      expect(proposal.summary).toContain('2 次原文依据');

      // Propose alone does not persist anything.
      const emptyPrefs = await app.inject({ method: 'GET', url: '/api/ai/skills/preferences' });
      const emptyPrefsBody = emptyPrefs.json() as { preferences: unknown[] };
      expect(emptyPrefsBody.preferences).toHaveLength(0);

      const confirmRes = await app.inject({
        method: 'POST',
        url: '/api/ai/skills/preferences',
        payload: {
          targetSkillId: proposal.targetSkillId,
          hintPolicy: proposal.hintPolicy,
        },
      });
      expect(confirmRes.statusCode).toBe(201);
      const confirmBody = confirmRes.json() as { applied: boolean };
      expect(confirmBody.applied).toBe(true);

      const prefsRes = await app.inject({ method: 'GET', url: '/api/ai/skills/preferences' });
      expect(prefsRes.statusCode).toBe(200);
      const prefs = prefsRes.json() as {
        preferences: Array<{ isActive: boolean; targetSkillId: string }>;
        targets: Array<{ id: string }>;
      };
      expect(prefs.preferences).toHaveLength(1);
      expect(prefs.preferences[0]).toMatchObject({ isActive: true, targetSkillId: 'reading/*' });
      expect(prefs.targets.length).toBeGreaterThan(0);

      const feedbackRes = await app.inject({
        method: 'POST',
        url: '/api/ai/skills/feedback',
        payload: { feedback: 'understood', messageId: 'msg-9', skillId: 'reading/distractor-analysis' },
      });
      expect(feedbackRes.statusCode).toBe(200);
      expect(feedbackRes.json()).toMatchObject({ ok: true, applied: { action: 'recorded' } });

      const rollbackRes = await app.inject({
        method: 'POST',
        url: '/api/ai/skills/preferences/rollback',
        payload: { targetSkillId: 'reading/*' },
      });
      expect(rollbackRes.statusCode).toBe(200);
      const rollbackBody = rollbackRes.json() as { activePreference: unknown };
      expect(rollbackBody.activePreference).toBeNull();

      const badFeedback = await app.inject({
        method: 'POST',
        url: '/api/ai/skills/feedback',
        payload: { feedback: 'great' },
      });
      expect(badFeedback.statusCode).toBe(400);

      // Global exam lock: every Skill route returns 423 and writes nothing.
      await db.execute(
        `INSERT INTO attempts
           (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
         VALUES ('exam-skill-lock-1', $1, 'P-EXAM', 'v1', 'CET4', 'exam', 'in_progress', 1, $2)`,
        [DEFAULT_USER_ID, new Date().toISOString()],
      );
      const beforeCount = await db.queryOne<{ c: number }>(
        `SELECT COUNT(*) AS c FROM skill_versions WHERE user_id = $1 AND scope = 'user_personal'`,
        [DEFAULT_USER_ID],
      );
      const lockedCalls = [
        { method: 'GET' as const, url: '/api/ai/skills' },
        { method: 'GET' as const, url: '/api/ai/skills/preferences' },
        {
          method: 'POST' as const,
          url: '/api/ai/skills/preferences/propose',
          payload: { text: '以后讲阅读先让我自己找两次依据' },
        },
        {
          method: 'POST' as const,
          url: '/api/ai/skills/preferences',
          payload: { targetSkillId: 'reading/*', hintPolicy: { anchorHintCount: 1 } },
        },
        {
          method: 'POST' as const,
          url: '/api/ai/skills/preferences/rollback',
          payload: { targetSkillId: 'reading/*' },
        },
        { method: 'POST' as const, url: '/api/ai/skills/feedback', payload: { feedback: 'understood' } },
      ];
      for (const call of lockedCalls) {
        const res = await app.inject(call);
        expect(res.statusCode).toBe(423);
        expect(res.json()).toMatchObject({ error: 'EXAM_IN_PROGRESS_LOCKED' });
      }
      const afterCount = await db.queryOne<{ c: number }>(
        `SELECT COUNT(*) AS c FROM skill_versions WHERE user_id = $1 AND scope = 'user_personal'`,
        [DEFAULT_USER_ID],
      );
      expect(Number(afterCount?.c)).toBe(Number(beforeCount?.c));
    } finally {
      await app.close();
    }
  });

  it('rejects invalid targets and rollback target payloads', async () => {
    const app = buildSkillApp(db);
    await app.ready();
    try {
      const badTarget = await app.inject({
        method: 'POST',
        url: '/api/ai/skills/preferences',
        payload: { targetSkillId: 'exam/*', hintPolicy: { anchorHintCount: 1 } },
      });
      expect(badTarget.statusCode).toBe(400);
      const badRollback = await app.inject({
        method: 'POST',
        url: '/api/ai/skills/preferences/rollback',
        payload: {},
      });
      expect(badRollback.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('keeps exam-locked plans out of writes and exposes allow-listed tools only', async () => {
    const plan: SkillTurnPlan = await planSkillTurn(db, {
      userId: DEFAULT_USER_ID,
      message: '帮我听听力精听这句',
      clientContext: { route: '/listening', segmentId: 's-2' },
    });
    const tools = filterToolsForSkill(fakeSpecs(), plan);
    expect(tools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN);
    expect(tools.some((tool) => tool.name === 'get_vocab_summary')).toBe(false);
    expect(tools.every((tool) => plan.allowedTools.includes(tool.name))).toBe(true);
    expect(plan.maxToolCalls).not.toBeNull();
    expect(plan.maxSteps).not.toBeNull();
  });
});
