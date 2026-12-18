import { z } from 'zod';
import type { DbClient } from '../../db/database.js';
import { generateStudyPlan, startStudyPlan, type StudyPlanRecord } from '../ai/studyPlanner.js';
import {
  AI_CARD_TYPES,
  asRecord,
  cleanText,
  humanizePlanAction,
  normalizeAiCard,
  normalizeAnswerKey,
  normalizeOptions,
  onlyDefined,
  pickText,
  pickValue,
  sanitizeAiCardProps,
  type AiCard,
  type AiCardType,
} from '../../../shared/ai/uiDocument.js';
import { assertExamLockedError, hasInProgressExam } from './examLock.js';

export { AI_CARD_TYPES, normalizeAiCard, sanitizeAiCardProps };
export type { AiCard, AiCardType };

export interface DrillToolContext {
  db: DbClient;
  userId: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  sessionId?: string;
  runId?: string;
}

const OPTION_KEYS = ['A', 'B', 'C', 'D'] as const;
type OptionKey = (typeof OPTION_KEYS)[number];

// ---------- Tool input schemas ----------

const cardText = (max: number) => z.string().trim().min(1).max(max);
const CardOptionKeySchema = z.enum(['A', 'B', 'C', 'D']);

const MiniDrillInputItemSchema = z
  .object({
    prompt: cardText(1200).describe('题干'),
    options: z
      .union([
        z.array(z.object({ key: CardOptionKeySchema, text: cardText(500) }).passthrough()).min(2).max(4),
        z.array(cardText(500)).min(2).max(4),
      ])
      .describe('选项数组：优先 [{key:"A"|"B"|"C"|"D", text}]，也兼容 "A. 文本"'),
    answerKey: CardOptionKeySchema.describe('正确选项'),
    explanationZh: cardText(2000).optional(),
    tip: cardText(400).optional(),
  })
  .passthrough();

const MiniDrillPropsInputSchema = z
  .object({
    title: cardText(120).optional(),
    instructions: cardText(400).optional(),
    origin: z.enum(['ai_generated', 'deterministic_review']).optional(),
    sourceNote: cardText(400).optional(),
    items: z.array(MiniDrillInputItemSchema).min(1).max(5),
  })
  .passthrough();

const VocabMatrixEntryInputSchema = z
  .object({
    term: cardText(120).optional().describe('词条，优先使用 term'),
    word: cardText(120).optional(),
    phonetic: cardText(120).optional(),
    pos: cardText(40).optional(),
    meaningZh: cardText(600).optional(),
    contrastZh: cardText(800).optional(),
    example: cardText(1000).optional(),
  })
  .passthrough();

const VocabMatrixPropsInputSchema = z
  .object({
    title: cardText(120).optional(),
    note: cardText(600).optional(),
    entries: z.array(VocabMatrixEntryInputSchema).min(1).max(12),
  })
  .passthrough();

const WritingDiffItemInputSchema = z
  .object({
    original: cardText(1200),
    improved: cardText(1200),
    minimalEdit: cardText(800).optional(),
    reasonZh: cardText(1000).optional(),
  })
  .passthrough();

const WritingDiffPropsInputSchema = z
  .object({
    title: cardText(120).optional(),
    task: cardText(600).optional(),
    note: cardText(600).optional(),
    items: z.array(WritingDiffItemInputSchema).min(1).max(8),
  })
  .passthrough();

const StudyPlanTaskInputSchema = z
  .object({
    title: cardText(200),
    estimatedMinutes: z.number().int().min(1).max(240).optional(),
    actions: z.array(cardText(400)).max(6).optional(),
    successCriteria: cardText(500).optional(),
    availabilityNote: cardText(500).optional(),
  })
  .passthrough();

const StudyPlanDraftPropsInputSchema = z
  .object({
    title: cardText(120).optional(),
    goalSummary: cardText(700).optional(),
    budgetMinutes: z.number().int().min(5).max(120).optional(),
    applied: z.boolean().optional(),
    note: cardText(500).optional(),
    tasks: z.array(StudyPlanTaskInputSchema).min(1).max(8),
  })
  .passthrough();

const EvidenceContrastItemInputSchema = z
  .object({
    quote: cardText(800).optional(),
    evidence: cardText(800).optional(),
    phrase: cardText(300).optional(),
    equivalent: cardText(300).optional(),
    optionKey: CardOptionKeySchema.optional(),
    optionText: cardText(800).optional(),
    note: cardText(800).optional(),
    reasonZh: cardText(800).optional(),
  })
  .passthrough();

const EvidenceContrastPropsInputSchema = z
  .object({
    title: cardText(120).optional(),
    summary: cardText(700).optional(),
    items: z.array(EvidenceContrastItemInputSchema).min(1).max(12),
  })
  .passthrough();

const ParaphraseContrastItemInputSchema = z
  .object({
    phrase: cardText(300),
    equivalent: cardText(300),
    note: cardText(600).optional(),
  })
  .passthrough();

const ParaphraseContrastPropsInputSchema = z
  .object({
    title: cardText(120).optional(),
    note: cardText(600).optional(),
    items: z.array(ParaphraseContrastItemInputSchema).min(1).max(12),
  })
  .passthrough();

const AudioLoopPropsInputSchema = z
  .object({
    title: cardText(120).optional(),
    quote: cardText(800).optional(),
    note: cardText(500).optional(),
  })
  .passthrough();

const SkillTrendItemInputSchema = z
  .object({
    label: cardText(120),
    value: z.union([cardText(80), z.number().finite()]).optional(),
    note: cardText(300).optional(),
  })
  .passthrough();

const SkillTrendPropsInputSchema = z
  .object({
    title: cardText(120).optional(),
    summary: cardText(700).optional(),
    items: z.array(SkillTrendItemInputSchema).min(1).max(12),
  })
  .passthrough();

const AI_CARD_PROP_INPUT_SCHEMAS: Record<AiCardType, z.ZodTypeAny> = {
  mini_drill: MiniDrillPropsInputSchema,
  vocab_matrix: VocabMatrixPropsInputSchema,
  writing_diff: WritingDiffPropsInputSchema,
  study_plan_draft: StudyPlanDraftPropsInputSchema,
  evidence_contrast: EvidenceContrastPropsInputSchema,
  paraphrase_contrast: ParaphraseContrastPropsInputSchema,
  audio_loop: AudioLoopPropsInputSchema,
  skill_trend: SkillTrendPropsInputSchema,
};

export const PresentAiCardPropsSchema = z.union([
  MiniDrillPropsInputSchema,
  VocabMatrixPropsInputSchema,
  WritingDiffPropsInputSchema,
  StudyPlanDraftPropsInputSchema,
  EvidenceContrastPropsInputSchema,
  ParaphraseContrastPropsInputSchema,
  SkillTrendPropsInputSchema,
  AudioLoopPropsInputSchema,
]);

export const PresentAiCardInputSchema = z
  .object({
    cardType: z
      .enum([
        'evidence_contrast',
        'paraphrase_contrast',
        'vocab_matrix',
        'mini_drill',
        'writing_diff',
        'study_plan_draft',
        'audio_loop',
        'skill_trend',
      ])
      .describe('教学卡片类型：evidence_contrast/paraphrase_contrast/vocab_matrix/mini_drill/writing_diff/study_plan_draft/audio_loop/skill_trend'),
    props: PresentAiCardPropsSchema.describe('对应 cardType 的卡片 props（8 类精确结构之一；未知技术键会被清洗丢弃）'),
  })
  .strict()
  .superRefine((value, ctx) => {
    const schema = AI_CARD_PROP_INPUT_SCHEMAS[value.cardType as AiCardType];
    const parsed = schema.safeParse(value.props);
    if (!parsed.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['props'],
        message: `props 不符合 ${value.cardType} 卡片字段结构`,
      });
    }
  });

const TempDrillItemSchema = z
  .object({
    prompt: z.string().trim().min(1).max(1200),
    options: z
      .array(
        z.object({
          key: z.enum(['A', 'B', 'C', 'D']),
          text: z.string().trim().min(1).max(500),
        }),
      )
      .min(2)
      .max(4),
    answerKey: z.enum(['A', 'B', 'C', 'D']),
    explanationZh: z.string().trim().max(2000).optional(),
    tip: z.string().trim().max(400).optional(),
  })
  .strip();

export const DrillCreateInputSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    skill: z.string().trim().min(1).max(120).optional(),
    items: z.array(TempDrillItemSchema).min(1).max(5).optional(),
  })
  .strict();

export const StudyPlanCreateInputSchema = z
  .object({
    budgetMinutes: z.number().int().min(5).max(60).optional(),
    goalSummary: z.string().trim().min(4).max(300).optional(),
  })
  .strict();

function toolArgsError(issues: unknown): Error {
  return Object.assign(new Error('工具参数不合法'), {
    code: 'INVALID_TOOL_ARGS',
    issues,
  });
}

function invalidAiCardError(message = 'AI 卡片内容不合法或缺少可展示字段'): Error {
  return Object.assign(new Error(message), { code: 'INVALID_AI_CARD' });
}

// ---------- Tool implementations ----------

export async function presentAiCardTool(args: unknown, _ctx: DrillToolContext): Promise<unknown> {
  const parsed = PresentAiCardInputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    const raw = asRecord(args);
    const rawProps = asRecord(raw?.props);
    const rawType = typeof raw?.cardType === 'string' ? raw.cardType : '';
    if (rawProps && (AI_CARD_TYPES as readonly string[]).includes(rawType)) {
      throw invalidAiCardError();
    }
    throw toolArgsError(parsed.error.issues);
  }
  let props = sanitizeAiCardProps(parsed.data.cardType, parsed.data.props, 'ai_generated');
  if (!props) throw invalidAiCardError();
  if (parsed.data.cardType === 'mini_drill' && !props.sourceNote) {
    props = { ...props, sourceNote: 'AI 临时生成题目，非官方真题，不写入题库。' };
  }
  const card: AiCard = { type: parsed.data.cardType, props };
  return { ok: true, card, cards: [card] };
}

export async function createTempDrillTool(args: unknown, ctx: DrillToolContext): Promise<unknown> {
  const parsed = DrillCreateInputSchema.safeParse(args ?? {});
  if (!parsed.success) throw toolArgsError(parsed.error.issues);
  const payload = parsed.data;
  if (payload.items && payload.items.length > 0) {
    const title = payload.title ?? (payload.skill ? `${payload.skill} · 3 分钟微训练` : 'AI 专项微训练');
    const props = sanitizeAiCardProps(
      'mini_drill',
      {
        title,
        instructions: '先独立选择答案，再揭晓解析；可重试，不计入真题成绩。',
        origin: 'ai_generated',
        sourceNote: 'AI 临时生成题目，非官方真题，不写入题库。',
        items: payload.items,
      },
      'ai_generated',
    );
    if (!props) throw invalidAiCardError('微训练题目缺少题干、选项或正确答案');
    const card: AiCard = { type: 'mini_drill', props };
    return { ok: true, temporary: true, persisted: false, card, cards: [card] };
  }

  const deterministic = await buildDeterministicReviewCard(ctx.db, ctx.userId);
  if (!deterministic) {
    return {
      ok: true,
      temporary: true,
      persisted: false,
      card: null,
      cards: [],
      reason: 'NO_REVIEW_MATERIAL',
      message: '暂无可用于复习的收藏词或已核对错题，请先收藏单词或完成一次练习核对。',
    };
  }
  let card = deterministic;
  if (payload.title) {
    const props = sanitizeAiCardProps('mini_drill', { ...deterministic.props, title: payload.title }, 'deterministic_review');
    if (props) card = { type: 'mini_drill', props };
  }
  return { ok: true, temporary: true, persisted: false, card, cards: [card] };
}

export function buildStudyPlanDraftCard(
  plan: StudyPlanRecord,
  options: { applied?: boolean } = {},
): AiCard | null {
  const props = sanitizeAiCardProps('study_plan_draft', {
    title: '学习计划',
    goalSummary: plan.goalSummary,
    budgetMinutes: plan.budgetMinutes,
    applied: options.applied === true,
    note:
      options.applied === true
        ? '已通过你的明确确认加入并开始学习计划。'
        : '这是学习计划草稿，需经你明确确认后才会写入并开始。',
    tasks: plan.tasks.map((task) => ({
      title: task.title,
      estimatedMinutes: task.estimatedMinutes,
      actions: task.actions.map(humanizePlanAction).filter((action): action is string => Boolean(action)),
      successCriteria: task.successCriteria,
      availabilityNote:
        task.materialId && task.availabilityNote
          ? task.availabilityNote.split(task.materialId).join('已核准 2025 材料')
          : task.availabilityNote,
    })),
  });
  return props ? { type: 'study_plan_draft', props } : null;
}

export async function createStudyPlanTool(args: unknown, ctx: DrillToolContext): Promise<unknown> {
  const parsed = StudyPlanCreateInputSchema.safeParse(args ?? {});
  if (!parsed.success) throw toolArgsError(parsed.error.issues);
  const budgetMinutes = parsed.data.budgetMinutes ?? 20;
  const plan = await generateStudyPlan({
    db: ctx.db,
    userId: ctx.userId,
    exam: 'CET4',
    budgetMinutes,
    env: ctx.env,
  });
  const started = await startStudyPlan(ctx.db, plan.planId, ctx.userId);
  if (!started) {
    throw Object.assign(new Error('学习计划创建后未能开始'), { code: 'PLAN_START_FAILED' });
  }
  const startedPlan: StudyPlanRecord = { ...plan, status: 'in_progress' };
  const card = buildStudyPlanDraftCard(startedPlan, { applied: true });
  if (!card) throw invalidAiCardError('学习计划卡片生成失败');
  return { ok: true, plan: startedPlan, card, cards: [card] };
}

// ---------- Deterministic no-model review ----------

function buildOptionsForReview(correct: string, distractors: string[], index: number): {
  options: Array<{ key: OptionKey; text: string }>;
  answerKey: OptionKey;
} {
  const uniqueDistractors: string[] = [];
  for (const raw of distractors) {
    const text = cleanText(raw, 500);
    if (!text) continue;
    if (text === correct) continue;
    if (uniqueDistractors.includes(text)) continue;
    uniqueDistractors.push(text);
    if (uniqueDistractors.length >= 3) break;
  }
  const pool = uniqueDistractors.length > 0 ? uniqueDistractors.slice(0, 3) : ['以上都不正确'];
  const total = Math.min(4, 1 + pool.length);
  const answerPos = index % total;
  const ordered: string[] = [];
  let poolIdx = 0;
  for (let pos = 0; pos < total; pos += 1) {
    if (pos === answerPos) ordered.push(correct);
    else {
      ordered.push(pool[poolIdx] ?? '以上都不正确');
      poolIdx += 1;
    }
  }
  const options = ordered.map((text, pos) => ({ key: OPTION_KEYS[pos], text }));
  return { options, answerKey: OPTION_KEYS[answerPos] };
}

function parsePayloadJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return asRecord(parsed);
    } catch {
      return null;
    }
  }
  return asRecord(raw);
}

interface DeterministicReviewOptions {
  limit?: number;
}

/**
 * Builds an ephemeral, non-official mini_drill from the user's own saved
 * vocabulary and/or previously checked wrong practice items. Deterministic:
 * no model call, no database writes, no locked official answers.
 */
export async function buildDeterministicReviewCard(
  db: DbClient,
  userId: string,
  options: DeterministicReviewOptions = {},
): Promise<AiCard | null> {
  if (await hasInProgressExam(db, userId)) {
    throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
  }
  const limit = Math.max(1, Math.min(5, Math.floor(options.limit ?? 3)));

  const vocabRows = await db.query<{
    vocab_id: string;
    lemma: string;
    phonetic: string | null;
    pos: string | null;
    meaning_zh: string;
    lapse_count: number | string | null;
    review_count: number | string | null;
  }>(
    `SELECT ve.vocab_id, ve.lemma, ve.phonetic, ve.pos, ve.meaning_zh,
            COALESCE(vrs.lapse_count, 0) AS lapse_count,
            COALESCE(vrs.review_count, 0) AS review_count
       FROM vocab_entries ve
       LEFT JOIN vocab_review_states vrs ON vrs.vocab_id = ve.vocab_id
      WHERE ve.user_id = $1
        AND LENGTH(TRIM(ve.meaning_zh)) > 0
      ORDER BY COALESCE(vrs.lapse_count, 0) DESC, COALESCE(vrs.review_count, 0) ASC, ve.updated_at DESC, ve.vocab_id ASC
      LIMIT 12`,
    [userId],
  );

  const vocabItems: Array<Record<string, unknown>> = [];

  const meanings = vocabRows
    .map((row) => cleanText(row.meaning_zh, 500))
    .filter((meaning): meaning is string => Boolean(meaning));
  for (let i = 0; i < vocabRows.length && vocabItems.length < limit; i += 1) {
    const row = vocabRows[i];
    const lemma = cleanText(row.lemma, 120);
    const meaning = cleanText(row.meaning_zh, 500);
    if (!lemma || !meaning) continue;
    const distractors = meanings.filter((m) => m !== meaning);
    const rotated = distractors.length > 1 ? [...distractors.slice(i % distractors.length), ...distractors.slice(0, i % distractors.length)] : distractors;
    const { options, answerKey } = buildOptionsForReview(meaning, rotated, i);
    const pos = cleanText(row.pos, 40);
    vocabItems.push(
      onlyDefined({
        prompt: `请选择 “${lemma}” 在四级语境中的中文释义`,
        options,
        answerKey,
        explanationZh: `你收藏的释义：${meaning}${pos ? `（${pos}）` : ''}`,
        tip: '答错可重试；可回到生词本查看例句并完成复习。',
      }),
    );
  }

  const wrongRows = await db.query<{
    item_id: string;
    paper_id: string;
    printed_no: number | string | null;
    type: string;
    payload_json: string | null;
    checked_at: string | null;
    revealed_at: string | null;
    is_correct: number | boolean | null;
  }>(
    `SELECT i.item_id, i.paper_id, i.printed_no, i.type, i.payload_json,
            st.checked_at, st.revealed_at, st.is_correct
       FROM attempt_item_states st
       JOIN attempts a ON a.attempt_id = st.attempt_id
       JOIN items i ON i.item_id = st.item_id
       JOIN papers p ON p.paper_id = i.paper_id
      WHERE a.user_id = $1
        AND a.exam = 'CET4'
        AND a.mode = 'practice'
        AND a.status <> 'aborted'
        AND a.paper_id NOT LIKE 'FIXTURE-%'
        AND i.item_id NOT LIKE 'FIXTURE-%'
        AND p.exam_year = 2025
        AND p.is_fixture = 0
        AND p.exam = 'CET4'
        AND st.is_correct = 0
        AND (st.checked_at IS NOT NULL OR st.revealed_at IS NOT NULL)
      ORDER BY COALESCE(st.checked_at, st.revealed_at, st.updated_at) DESC, i.item_id ASC
      LIMIT 8`,
    [userId],
  );
  const wrongItems: Array<Record<string, unknown>> = [];
  const seenPrompts = new Set<string>();
  for (const row of wrongRows) {
    if (wrongItems.length >= limit) break;
    const payload = parsePayloadJson(row.payload_json);
    if (!payload) continue;
    const stem = pickText(payload, ['stem', 'question', 'prompt'], 1200);
    if (!stem) continue;
    const options = normalizeOptions(pickValue(payload, ['options', 'choices']));
    if (!options) continue;
    const answerKey = normalizeAnswerKey(
      pickValue(payload, ['answerKey', 'answer', 'correct', 'correctOption']),
      options,
    );
    if (!answerKey) continue;
    const prompt = `错题回顾：${stem}`;
    if (seenPrompts.has(prompt)) continue;
    seenPrompts.add(prompt);
    const explanation =
      pickText(payload, ['reviewedExplanationZh', 'explanationZh', 'analysisZh', 'explanation'], 2000) ??
      `正确答案是 ${answerKey}。`;
    wrongItems.push(
      onlyDefined({
        prompt,
        options,
        answerKey,
        explanationZh: explanation,
        tip: '来自你此前已核对过的错题回顾；本题仅用于本地复习，不写入题库。',
      }),
    );
  }

  const items: Array<Record<string, unknown>> = [];
  let vocabQuestions = 0;
  let wrongQuestions = 0;
  let vocabIdx = 0;
  let wrongIdx = 0;
  for (let slot = 0; slot < limit; slot += 1) {
    const preferVocab = slot % 2 === 0;
    const takeVocab = preferVocab ? vocabIdx < vocabItems.length : vocabIdx >= vocabItems.length;
    if (takeVocab) {
      if (vocabIdx < vocabItems.length) {
        items.push(vocabItems[vocabIdx]);
        vocabIdx += 1;
        vocabQuestions += 1;
        continue;
      }
      if (wrongIdx < wrongItems.length) {
        items.push(wrongItems[wrongIdx]);
        wrongIdx += 1;
        wrongQuestions += 1;
        continue;
      }
      break;
    }
    if (wrongIdx < wrongItems.length) {
      items.push(wrongItems[wrongIdx]);
      wrongIdx += 1;
      wrongQuestions += 1;
    } else if (vocabIdx < vocabItems.length) {
      items.push(vocabItems[vocabIdx]);
      vocabIdx += 1;
      vocabQuestions += 1;
    } else {
      break;
    }
  }

  if (items.length === 0) return null;

  const sourceParts: string[] = [];
  if (vocabQuestions > 0) sourceParts.push('已收藏词');
  if (wrongQuestions > 0) sourceParts.push('已核对错题');
  const sourceNote = `本地确定性复习 · 非官方真题、不写入题库（来自你的${sourceParts.join('与')}）`;
  const props = sanitizeAiCardProps(
    'mini_drill',
    {
      title: '本地复习微训练',
      instructions: '先独立选择答案，再揭晓解析；可重试，不计入真题成绩。',
      origin: 'deterministic_review',
      sourceNote,
      items,
    },
    'deterministic_review',
  );
  return props ? { type: 'mini_drill', props } : null;
}
