import crypto from 'node:crypto';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { DbClient } from '../../db/database.js';
import { AudioPlayCueLoopArgsSchema, AudioSetRateArgsSchema } from '../../../shared/ai/pageActions.js';
import { searchContent } from '../search/index.js';
import { getLearningContext } from '../learning/state.js';
import { MEMORY_CATEGORIES, createMemory } from './memory.js';
import { TeachingSceneSchema } from './teachingScene.js';
import { assertExamLockedError, hasInProgressExam } from './examLock.js';
import { evaluateItemPermissions, resolveItemAccess, loadAttemptItemUserState, latestAttemptIdForItem } from './itemAccess.js';
export { resolveItemAccess } from './itemAccess.js';
import { getVocabStudyOverview } from '../vocabStudy.js';
import type { TransportTool } from './modelTransport.js';
import {
  DrillCreateInputSchema,
  PresentAiCardInputSchema,
  StudyPlanCreateInputSchema,
  createStudyPlanTool,
  createTempDrillTool,
  presentAiCardTool,
} from './drills.js';
import {
  ComposeWorkspaceSchema,
  PatchWorkspaceSchema,
  composeWorkspace,
  patchWorkspace,
} from './workspaces.js';
import { buildSkillToolSpecs } from './skills.js';

export const ClientContextSchema = z.object({
  clientSessionId: z.string().min(1).max(120).optional(),
  deviceKind: z.enum(['tablet', 'phone', 'desktop']).optional(),
  route: z.string().max(200).optional(),
  routeEpoch: z.number().int().nonnegative().optional(),
  pageInstanceId: z.string().max(120).optional(),
  paperId: z.string().max(160).optional(),
  paperVersion: z.string().max(120).optional(),
  materialId: z.string().max(160).optional(),
  segmentId: z.string().max(160).optional(),
  attemptId: z.string().max(160).optional(),
  itemId: z.string().max(160).optional(),
  visibleAnchors: z
    .object({
      paragraphIds: z.array(z.string().max(160)).max(60).optional(),
      sentenceIds: z.array(z.string().max(200)).max(120).optional(),
      itemIds: z.array(z.string().max(160)).max(60).optional(),
    })
    .optional(),
  selection: z
    .object({
      text: z.string().max(2000).optional(),
      itemId: z.string().max(160).optional(),
      sentenceId: z.string().max(200).optional(),
    })
    .optional(),
  lasso: z
    .object({
      kind: z.enum(['word', 'sentence', 'option', 'handwriting_crop']).optional(),
      anchorBlockId: z.string().max(128).optional(),
      itemId: z.string().max(160).optional(),
      optionKey: z.string().max(8).optional(),
      attachmentId: z.string().max(160).optional(),
    })
    .optional(),
  inkState: z
    .object({
      writingNow: z.boolean().optional(),
      lastPenAtMs: z.number().finite().optional(),
      space: z.enum(['page', 'line_100', 'block_1000']).optional(),
    })
    .optional(),
  audioState: z
    .object({
      segmentId: z.string().max(160).optional(),
      currentTimeMs: z.number().finite().nonnegative().optional(),
      activeCueId: z.string().max(160).optional(),
      playing: z.boolean().optional(),
      rate: z.number().finite().optional(),
    })
    .optional(),
  activeScene: z
    .object({
      sceneId: z.string().max(120).optional(),
      stepNo: z.number().int().min(0).optional(),
    })
    .optional(),
  workspaceId: z.string().min(1).max(160).optional(),
  recentActions: z
    .array(
      z.object({
        type: z.string().max(60),
        refId: z.string().max(160).optional(),
        meta: z.record(z.string(), z.string()).optional(),
        atMs: z.number().finite().optional(),
      }),
    )
    .max(10)
    .optional(),
});

export type ClientContext = z.infer<typeof ClientContextSchema>;

export type ToolSide = 'server' | 'client';
export type ToolDomain = 'core' | 'reading' | 'listening' | 'writing' | 'vocab' | 'planner';
export type ToolRisk = 'read' | 'ui_ephemeral' | 'write_reversible' | 'write_confirm';

export interface ToolExecContext {
  db: DbClient;
  env: NodeJS.ProcessEnv;
  userId: string;
  runId: string;
  sessionId: string;
  assistantMessageId?: string;
  attemptId?: string;
  workspaceId?: string | null;
  clientContext: ClientContext;
  signal?: AbortSignal;
}

export interface TutorToolSpec {
  name: string;
  description: string;
  side: ToolSide;
  domain: ToolDomain;
  risk: ToolRisk;
  isWriteTool: boolean;
  idempotent: boolean;
  inputSchema: z.ZodTypeAny;
  inputJsonSchema: Record<string, unknown>;
  execute?: (args: unknown, ctx: ToolExecContext) => Promise<unknown>;
  confirmationSummary?: (args: unknown) => string;
}

/** Single source of truth: transport JSON Schema is always derived from the Zod inputSchema. */
export function deriveInputJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return zodToJsonSchema(schema, {
    target: 'jsonSchema7',
    effectStrategy: 'input',
    $refStrategy: 'none',
  }) as Record<string, unknown>;
}

/**
 * Authentication/authorization/abort failures are fatal: tools must never swallow
 * them into a degraded result or allow a run to continue past the error.
 */
export function isFatalToolError(error: unknown): boolean {
  const err = error as { name?: string; code?: string; statusCode?: number } | null | undefined;
  return (
    err?.name === 'AbortError' ||
    err?.code === 'ABORT_ERR' ||
    err?.code === 'AUTH_REQUIRED' ||
    err?.code === 'AUTHENTICATION_REQUIRED' ||
    err?.code === 'ATTEMPT_NOT_FOUND' ||
    err?.code === 'EXAM_IN_PROGRESS_LOCKED' ||
    err?.code === 'EXAM_MODE_AI_BLOCKED' ||
    err?.statusCode === 401 ||
    err?.statusCode === 403
  );
}

function parseMaybeObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function parseMaybeArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

async function itemDetailTool(args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const { itemId } = z.object({ itemId: z.string().min(1).max(160) }).parse(args);
  const row = await ctx.db.queryOne<{
    item_id: string;
    paper_id: string;
    printed_no: number | null;
    type: string;
    section_material_id: string | null;
    segment_id: string | null;
    canonical_item_id: string | null;
    payload_json: string | null;
    paper_version: string | null;
    material_type: string | null;
    material_content_json: string | null;
  }>(
    `SELECT i.item_id, i.paper_id, i.printed_no, i.type, i.section_material_id, i.segment_id,
            i.canonical_item_id, i.payload_json,
            p.current_paper_version AS paper_version,
            m.type AS material_type, m.content_json AS material_content_json
       FROM items i
       LEFT JOIN papers p ON p.paper_id = i.paper_id
       LEFT JOIN materials m ON m.material_id = i.section_material_id
      WHERE i.item_id = $1`,
    [itemId],
  );
  if (!row) return { ok: false, error: 'ITEM_NOT_FOUND' };
  const permissions = (await evaluateItemPermissions(ctx.db, ctx.userId, itemId, {
    attemptId: ctx.attemptId,
  })).permissions;
  const unlocked = permissions.answer;
  const payload = parseMaybeObject(row.payload_json);
  const rawOptions = parseMaybeArray(payload.options);
  const options = rawOptions.map((option) => {
    const opt = parseMaybeObject(option);
    return {
      key: String(opt.key ?? opt.id ?? ''),
      text: String(opt.text ?? ''),
    };
  });
  const detail: Record<string, unknown> = {
    ok: true,
    itemId: row.item_id,
    paperId: row.paper_id,
    paperVersion: row.paper_version,
    printedNo: row.printed_no,
    type: row.type,
    materialId: row.section_material_id,
    segmentId: row.segment_id,
    permissions,
    answerUnlocked: unlocked,
  };
  const stateAttemptId = ctx.attemptId ?? ctx.clientContext.attemptId ??
    (await latestAttemptIdForItem(ctx.db, ctx.userId, row.item_id));
  let userState = await loadAttemptItemUserState(ctx.db, ctx.userId, stateAttemptId, row.item_id);
  if (!userState) {
    const latestAttemptId = await latestAttemptIdForItem(ctx.db, ctx.userId, row.item_id);
    if (latestAttemptId && latestAttemptId !== stateAttemptId) {
      userState = await loadAttemptItemUserState(ctx.db, ctx.userId, latestAttemptId, row.item_id);
    }
  }
  if (userState) detail.userState = userState;

  if (!permissions.stem) {
    detail.hidden = '当前状态禁止读取题目内容。';
    return detail;
  }

  detail.stem = String(payload.stem ?? '');
  detail.options = options;
  if (permissions.stem || permissions.hints) {
    detail.keywords = parseMaybeArray(payload.keywords);
  }

  // Writing / translation prompt content is visible question paper material.
  const promptText = String(
    payload.directions ??
      payload.chinese ??
      payload.prompt ??
      payload.sourceText ??
      payload.stem ??
      '',
  );
  if (promptText) detail.promptText = promptText;
  if (typeof payload.title === 'string') detail.title = payload.title;
  if (typeof payload.directions === 'string') detail.directions = payload.directions;
  if (typeof payload.chinese === 'string') detail.chinese = payload.chinese;
  if (typeof payload.sourceText === 'string') detail.sourceText = payload.sourceText;
  const requiredPoints = Array.isArray(payload.requiredPoints)
    ? payload.requiredPoints
    : Array.isArray(payload.requiredInfoUnits)
      ? payload.requiredInfoUnits
      : [];
  detail.requiredPoints = requiredPoints;
  if (Array.isArray(payload.requiredInfoUnits)) detail.requiredInfoUnits = payload.requiredInfoUnits;
  if (payload.wordCountMin !== undefined) detail.wordCountMin = payload.wordCountMin;
  if (payload.wordCountMax !== undefined) detail.wordCountMax = payload.wordCountMax;

  if (permissions.answer) {
    detail.answerKey = payload.answerKey ?? null;
    detail.reviewedExplanationZh = payload.reviewedExplanationZh ?? null;
    detail.optionsWithAnalysis = rawOptions.map((option) => {
      const opt = parseMaybeObject(option);
      return {
        key: String(opt.key ?? opt.id ?? ''),
        text: String(opt.text ?? ''),
        analysisZh: opt.analysisZh ?? null,
        evidenceRelation: opt.evidenceRelation ?? null,
      };
    });
    for (const field of ['referenceAnswer', 'referenceTranslation', 'sampleEssay', 'modelEssay', 'answerText']) {
      if (payload[field] !== undefined) detail[field] = payload[field];
    }
  } else {
    detail.hidden = '答案、依据与解析在核对/揭晓前不可见。';
  }
  if (permissions.evidence) {
    detail.evidenceExcerpt = payload.evidenceExcerpt ?? null;
    detail.evidenceLocationLabel = payload.evidenceLocationLabel ?? null;
    detail.evidenceSentenceIds = parseMaybeArray(payload.evidenceSentenceIds);
    detail.evidenceCueIds = parseMaybeArray(payload.evidenceCueIds);
  }

  if (permissions.context && row.material_type && row.material_content_json) {
    const content = parseMaybeObject(row.material_content_json);
    if (String(row.material_type) === 'cet_reading' || String(row.material_type) === 'paragraph_match' || String(row.material_type) === 'cloze' || String(row.material_type) === 'headings') {
      const paragraphs = parseMaybeArray(content.paragraphs).map((p) => {
        const para = parseMaybeObject(p);
        return {
          id: para.id ?? null,
          label: para.label ?? null,
          text: String(para.text ?? ''),
        };
      });
      detail.material = {
        type: row.material_type,
        title: String(content.title ?? ''),
        paragraphs,
      };
    }
  }

  if (row.segment_id) {
    if (permissions.audio) {
      const cues = await ctx.db.query<{
        cue_id: string;
        sentence_id: string | null;
        kind: string;
        speaker: string | null;
        start_ms: number;
        end_ms: number;
        text: string;
      }>(
        `SELECT cue_id, sentence_id, kind, speaker, start_ms, end_ms, text
           FROM listening_cues WHERE segment_id = $1 ORDER BY order_index ASC`,
        [row.segment_id],
      );
      detail.listeningCues = cues.map((cue) => ({
        cueId: cue.cue_id,
        sentenceId: cue.sentence_id,
        kind: cue.kind,
        speaker: cue.speaker,
        startMs: Number(cue.start_ms),
        endMs: Number(cue.end_ms),
        ...(permissions.subtitles ? { text: cue.text } : {}),
      }));
      if (permissions.subtitles) {
        const spokenFromPayload = typeof payload.spokenQuestion === 'string' ? payload.spokenQuestion.trim() : '';
        const questionCue = cues.find((cue) => cue.kind === 'question' && cue.cue_id.endsWith(`-q${row.printed_no ?? ''}`))
          ?? cues.find((cue) => cue.kind === 'question');
        const spokenQuestion = spokenFromPayload || questionCue?.text || '';
        if (spokenQuestion) detail.spokenQuestion = spokenQuestion;
      } else {
        detail.listeningTranscriptHidden = true;
      }
    } else {
      detail.listeningAudioHidden = true;
    }
  }
  return detail;
}

async function learningSummaryTool(args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const { limit } = z
    .object({ limit: z.number().int().min(1).max(20).optional() })
    .parse(args ?? {});
  const maxItems = limit ?? 10;
  const totals = await ctx.db.queryOne<{ checked: number | string; correct: number | string }>(
    `SELECT COUNT(*) AS checked,
            COALESCE(SUM(CASE WHEN st.is_correct = 1 OR st.is_correct = TRUE THEN 1 ELSE 0 END), 0) AS correct
       FROM attempt_item_states st
       JOIN attempts a ON a.attempt_id = st.attempt_id
      WHERE a.user_id = $1
        AND a.exam = 'CET4'
        AND a.paper_id NOT LIKE 'FIXTURE-%'
        AND (st.checked_at IS NOT NULL OR st.is_correct IS NOT NULL)`,
    [ctx.userId],
  );
  const itemRows = await ctx.db.query<{
    item_id: string;
    is_correct: number | boolean | null;
    checked_at: string | null;
    updated_at: string | null;
    paper_id: string | null;
    printed_no: number | null;
    type: string | null;
  }>(
    `SELECT st.item_id, st.is_correct, st.checked_at, st.updated_at,
            i.paper_id, i.printed_no, i.type
       FROM attempt_item_states st
       JOIN attempts a ON a.attempt_id = st.attempt_id
       LEFT JOIN items i ON i.item_id = st.item_id
      WHERE a.user_id = $1
        AND a.exam = 'CET4'
        AND a.paper_id NOT LIKE 'FIXTURE-%'
        AND (st.checked_at IS NOT NULL OR st.is_correct IS NOT NULL)
      ORDER BY COALESCE(st.checked_at, st.updated_at) DESC
      LIMIT $2`,
    [ctx.userId, maxItems],
  );
  const recent = itemRows
    .filter((row) => !row.item_id.startsWith('FIXTURE-'))
    .map((row) => ({
      itemId: row.item_id,
      paperId: row.paper_id,
      printedNo: row.printed_no,
      type: row.type,
      isCorrect: row.is_correct === true || Number(row.is_correct) === 1,
      checkedAt: row.checked_at ?? row.updated_at,
    }));
  return {
    ok: true,
    totalChecked: Number(totals?.checked ?? 0),
    totalCorrect: Number(totals?.correct ?? 0),
    recentItems: recent,
    recentWrongItems: recent.filter((row) => !row.isCorrect),
  };
}

async function vocabSummaryTool(args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const { limit } = z
    .object({ limit: z.number().int().min(1).max(50).optional() })
    .parse(args ?? {});
  const maxItems = limit ?? 20;
  const rows = await ctx.db.query<{
    vocab_id: string;
    lemma: string;
    meaning_zh: string;
    status: string;
    stage: number | null;
    lapse_count: number | null;
    review_count: number | null;
  }>(
    `SELECT ve.vocab_id, ve.lemma, ve.meaning_zh, ve.status,
            vrs.stage, vrs.lapse_count, vrs.review_count
       FROM vocab_entries ve
       LEFT JOIN vocab_review_states vrs ON vrs.vocab_id = ve.vocab_id
      WHERE ve.user_id = $1
      ORDER BY ve.updated_at DESC, ve.vocab_id ASC
      LIMIT $2`,
    [ctx.userId, maxItems],
  );
  const studyOverview = await getVocabStudyOverview(ctx.db, ctx.userId).catch(() => null);
  return {
    ok: true,
    entries: rows.map((row) => ({
      vocabId: row.vocab_id,
      lemma: row.lemma,
      meaningZh: row.meaning_zh,
      status: row.status,
      stage: row.stage === null ? null : Number(row.stage),
      lapseCount: row.lapse_count === null ? null : Number(row.lapse_count),
      reviewCount: row.review_count === null ? null : Number(row.review_count),
    })),
    ...(studyOverview
      ? {
          studyPlan: studyOverview.plan,
          todayProgress: studyOverview.today,
          weakWordbookWords: studyOverview.weakWords,
        }
      : {}),
  };
}

async function lexicalFallbackSearch(
  ctx: ToolExecContext,
  query: string,
  limit: number,
): Promise<Array<{ id: string; title: string; text: string; paperId?: string; itemId?: string; version: string }>> {
  if (await hasInProgressExam(ctx.db, ctx.userId)) {
    throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
  }
  const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
  const results: Array<{ id: string; title: string; text: string; paperId?: string; itemId?: string; version: string }> = [];
  const materialRows = await ctx.db.query<{
    material_id: string;
    paper_id: string;
    type: string;
    content_json: string | null;
    current_paper_version: string | null;
  }>(
    `SELECT m.material_id, m.paper_id, m.type, m.content_json, p.current_paper_version
       FROM materials m
       JOIN papers p ON p.paper_id = m.paper_id
      WHERE p.exam = 'CET4' AND p.exam_year = 2025 AND p.is_fixture = 0
        AND m.review_state = 'reviewed'
        AND m.content_json ILIKE $1 ESCAPE '\\'
      ORDER BY m.paper_id ASC, m.material_id ASC
      LIMIT $2`,
    [pattern, Math.max(1, Math.min(2, limit))],
  );
  for (const row of materialRows) {
    const content = parseMaybeObject(row.content_json);
    const paragraphs = parseMaybeArray(content.paragraphs)
      .map((p) => String(parseMaybeObject(p).text ?? ''))
      .filter(Boolean)
      .join('\n');
    results.push({
      id: row.material_id,
      title: String(content.title ?? `${row.paper_id} ${row.type}`),
      text: paragraphs.slice(0, 1500),
      paperId: row.paper_id,
      version: row.current_paper_version ?? `${row.paper_id}@v1`,
    });
  }
  const itemRows = await ctx.db.query<{
    item_id: string;
    paper_id: string;
    printed_no: number | null;
    type: string;
    payload_json: string | null;
    current_paper_version: string | null;
  }>(
    `SELECT i.item_id, i.paper_id, i.printed_no, i.type, i.payload_json, p.current_paper_version
       FROM items i
       JOIN papers p ON p.paper_id = i.paper_id
      WHERE p.exam = 'CET4' AND p.exam_year = 2025 AND p.is_fixture = 0
        AND i.transcription_state = 'reviewed'
        AND i.key_state = 'reviewed'
        AND i.evidence_state = 'reviewed'
        AND i.payload_json ILIKE $1 ESCAPE '\\'
      ORDER BY i.paper_id ASC, i.paper_order ASC
      LIMIT $2`,
    [pattern, Math.max(1, Math.min(4, limit - results.length))],
  );
  for (const row of itemRows) {
    if (results.length >= limit) break;
    const payload = parseMaybeObject(row.payload_json);
    const options = parseMaybeArray(payload.options)
      .map((opt) => {
        const o = parseMaybeObject(opt);
        return `${String(o.key ?? o.id ?? '')}. ${String(o.text ?? '')}`;
      })
      .join(' ');
    results.push({
      id: row.item_id,
      title: `第 ${row.printed_no ?? row.item_id} 题 · ${row.paper_id}`,
      text: `${String(payload.stem ?? '')} ${options}`.trim().slice(0, 1200),
      paperId: row.paper_id,
      itemId: row.item_id,
      version: row.current_paper_version ?? `${row.paper_id}@v1`,
    });
  }
  return results.slice(0, limit);
}

async function searchItemsTool(args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const { query, limit } = z
    .object({
      query: z.string().trim().min(1).max(300),
      limit: z.number().int().min(1).max(8).optional(),
    })
    .parse(args);
  const maxItems = limit ?? 5;
  try {
    const results = await searchContent(ctx.db, ctx.userId, query, {
      attemptId: ctx.attemptId ?? ctx.clientContext.attemptId,
      limit: maxItems,
      signal: ctx.signal,
    });
    return { ok: true, mode: 'search', results: results.slice(0, maxItems) };
  } catch (error) {
    if (isFatalToolError(error)) throw error;
    const results = await lexicalFallbackSearch(ctx, query, maxItems);
    return { ok: true, mode: 'lexical_fallback', results };
  }
}

async function memorySaveFactTool(args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const parsed = z
    .object({
      statement: z.string().trim().min(2).max(300),
      category: z.enum(MEMORY_CATEGORIES),
      confidence: z.number().min(0).max(0.6).optional(),
    })
    .parse(args);
  const { memory, deduplicated } = await createMemory(ctx.db, ctx.userId, {
    category: parsed.category,
    statement: parsed.statement,
    source: 'ai_inferred',
    confidence: parsed.confidence ?? 0.5,
  });
  return { ok: true, deduplicated, memory };
}

async function guidanceOverrideTool(args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const parsed = z
    .object({
      itemId: z.string().min(1).max(160),
      explanationMd: z.string().trim().min(1).max(2000),
      paraphrases: z
        .array(
          z.object({
            phrase: z.string().min(1).max(200),
            equivalent: z.string().min(1).max(200),
            note: z.string().max(300).default(''),
          }),
        )
        .max(6)
        .optional(),
    })
    .parse(args);
  const item = await ctx.db.queryOne<{
    item_id: string;
    paper_id: string;
    year: number | null;
    exam: string | null;
    is_fixture: number | boolean | null;
    paper_version: string | null;
  }>(
    `SELECT i.item_id, i.paper_id, p.exam_year AS year, p.exam, p.is_fixture,
            p.current_paper_version AS paper_version
       FROM items i
       JOIN papers p ON p.paper_id = i.paper_id
      WHERE i.item_id = $1`,
    [parsed.itemId],
  );
  if (!item || item.is_fixture === true || Number(item.is_fixture) === 1 || item.exam !== 'CET4' || Number(item.year) !== 2025) {
    throw Object.assign(new Error('只能为 2025 年四级正式题目保存个人解析。'), {
      code: 'ITEM_NOT_2025_CET4',
    });
  }
  const paperVersion = item.paper_version || `${item.paper_id}@v1`;
  const guidanceId = `guidance-personal-${parsed.itemId}-${crypto.randomUUID().slice(0, 10)}`;
  const paraphrases = parsed.paraphrases
    ? parsed.paraphrases.map((p) => ({ phrase: p.phrase, equivalent: p.equivalent, note: p.note ?? '' }))
    : [];
  await ctx.db.withTransaction(async (tx) => {
    const parent = await tx.queryOne<{ guidance_id: string }>(
      `SELECT guidance_id FROM item_guidance_versions
        WHERE item_id = $1 AND applicable_paper_version = $2
          AND is_active = TRUE
          AND (user_id = $3 OR (user_id IS NULL AND source_kind IN ('official_human_reviewed', 'system_authored_unreviewed')))
        ORDER BY (source_kind = 'official_human_reviewed') DESC, created_at DESC
        LIMIT 1`,
      [parsed.itemId, paperVersion, ctx.userId],
    );
    await tx.execute(
      `UPDATE item_guidance_versions
          SET is_active = FALSE
        WHERE item_id = $1 AND applicable_paper_version = $2
          AND user_id = $3 AND source_kind = 'user_personal' AND is_active = TRUE`,
      [parsed.itemId, paperVersion, ctx.userId],
    );
    await tx.execute(
      `INSERT INTO item_guidance_versions
         (guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id,
          parent_guidance_id, paraphrases_json, explanation_md, options_analysis_json, is_active)
       VALUES ($1, $2, $3, 'user_personal', 'unreviewed', $4, $5, $6::jsonb, $7, '[]'::jsonb, TRUE)`,
      [
        guidanceId,
        parsed.itemId,
        paperVersion,
        ctx.userId,
        parent?.guidance_id ?? null,
        JSON.stringify(paraphrases),
        parsed.explanationMd,
      ],
    );
  });
  return { ok: true, guidanceId, itemId: parsed.itemId, applicablePaperVersion: paperVersion };
}

async function currentLearningStateTool(_args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const context = await getLearningContext(ctx.db, ctx.userId);
  const attemptId = ctx.attemptId ?? ctx.clientContext.attemptId ?? null;
  const itemId = ctx.clientContext.itemId ?? null;
  const resolvedAttemptId = attemptId ?? (itemId ? await latestAttemptIdForItem(ctx.db, ctx.userId, itemId) : null);
  const fallbackAttemptId = resolvedAttemptId ?? (await ctx.db.queryOne<{ attempt_id: string }>(
    `SELECT attempt_id FROM attempts
      WHERE user_id = $1 AND mode = 'practice' AND status = 'in_progress'
      ORDER BY started_at_ms DESC, created_at DESC, attempt_id DESC LIMIT 1`,
    [ctx.userId],
  ))?.attempt_id ?? null;
  const currentItemState = itemId
    ? await loadAttemptItemUserState(ctx.db, ctx.userId, fallbackAttemptId, itemId)
    : null;
  const attemptStates = fallbackAttemptId
    ? await ctx.db.query<{
        item_id: string;
        paper_id: string | null;
        printed_no: number | null;
        type: string | null;
        draft_answer: string | null;
        draft_text: string | null;
        checked_at: string | null;
        revealed_at: string | null;
        is_correct: number | boolean | null;
        hint_level: number | string | null;
        confidence: string | null;
      }>(
        `SELECT st.item_id, i.paper_id, i.printed_no, i.type,
                st.draft_answer, st.draft_text, st.checked_at, st.revealed_at,
                st.is_correct, st.hint_level, st.confidence
           FROM attempt_item_states st
           JOIN attempts a ON a.attempt_id = st.attempt_id
           LEFT JOIN items i ON i.item_id = st.item_id
          WHERE st.attempt_id = $1 AND a.user_id = $2
            AND (st.draft_answer IS NOT NULL OR st.draft_text IS NOT NULL
                 OR st.checked_at IS NOT NULL OR st.revealed_at IS NOT NULL
                 OR st.hint_level > 0)
          ORDER BY COALESCE(st.updated_at, a.started_at_ms::text) DESC
          LIMIT 40`,
        [fallbackAttemptId, ctx.userId],
      )
    : [];
  return {
    ok: true,
    recordingPaused: context.recordingPaused,
    recentFocus: context.recentFocus,
    attemptId: fallbackAttemptId,
    currentItemState,
    recentItemStates: attemptStates.map((row) => ({
      itemId: row.item_id,
      paperId: row.paper_id,
      printedNo: row.printed_no,
      type: row.type,
      draftAnswer: row.draft_answer,
      draftText: row.draft_text,
      checked: Boolean(row.checked_at),
      revealed: Boolean(row.revealed_at),
      isCorrect: row.checked_at && row.is_correct !== null
        ? row.is_correct === true || Number(row.is_correct) === 1
        : null,
      hintLevel: Number(row.hint_level ?? 0),
      confidence: row.confidence,
      state: row.checked_at
        ? row.is_correct === null ? 'revealed'
          : row.is_correct === true || Number(row.is_correct) === 1 ? 'checked_correct' : 'checked_wrong'
        : row.revealed_at ? 'revealed'
        : (row.draft_answer && row.draft_answer.trim()) || (row.draft_text && row.draft_text.trim())
          ? 'answered_unchecked' : 'unanswered',
    })),
    recentActions: ctx.clientContext.recentActions ?? [],
    note: 'currentItemState / recentItemStates 来自服务端真实作答记录；recentActions 是页面最近操作。只读，不含标准答案。',
  };
}

async function workspaceComposeTool(args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const input = ComposeWorkspaceSchema.parse(args ?? {});
  let workspaceId: string | undefined = input.workspaceId ?? ctx.workspaceId ?? undefined;
  if (workspaceId) {
    const existing = await ctx.db.queryOne<{ workspace_id: string }>(
      `SELECT workspace_id
         FROM learning_workspaces
        WHERE workspace_id = $1 AND user_id = $2 AND status <> 'deleted'`,
      [workspaceId, ctx.userId],
    );
    if (!existing) {
      // Models occasionally invent slug IDs (e.g. "ws-cet4-micro-5min") when creating a new workspace.
      // Create a fresh server-assigned workspace for this user instead of looping on WORKSPACE_NOT_FOUND,
      // while never disclosing whether another user owns that ID.
      workspaceId = undefined;
    }
  }
  const {
    workspaceId: _ignoredWorkspaceId,
    sourceSessionId: _ignoredSessionId,
    sourceMessageId: _ignoredMessageId,
    ...restInput
  } = input;
  const result = await composeWorkspace(ctx.db, ctx.userId, {
    ...restInput,
    ...(workspaceId ? { workspaceId } : {}),
    ...(ctx.sessionId ? { sourceSessionId: ctx.sessionId } : {}),
    ...(ctx.assistantMessageId ? { sourceMessageId: ctx.assistantMessageId } : {}),
  });
  return { ok: true, ...result };
}

async function workspacePatchTool(args: unknown, ctx: ToolExecContext): Promise<unknown> {
  const input = PatchWorkspaceSchema.parse(args ?? {});
  const workspaceId = input.workspaceId ?? ctx.workspaceId ?? undefined;
  const result = await patchWorkspace(ctx.db, ctx.userId, {
    ...input,
    ...(workspaceId ? { workspaceId } : {}),
  });
  return { ok: true, ...result };
}

type RawToolSpec = Omit<TutorToolSpec, 'inputJsonSchema'>;

const rawTools: RawToolSpec[] = [
  {
    name: 'get_item_detail',
    description:
      '读取一道 2025 四级题目的题干/题面、选项、所属材料、真实音频定位、按权限分离的字幕/证据/答案解析，以及当前用户在该题的真实作答/核对/提示状态 userState。未核对时仅返回页面内容与不泄题提示，不返回答案、依据、解析、答案选项或听力学字幕文本；已核对/已交卷复盘按权限返回。',
    side: 'server',
    domain: 'core',
    risk: 'read',
    isWriteTool: false,
    idempotent: true,
    inputSchema: z.object({ itemId: z.string().min(1).max(160) }),
    execute: itemDetailTool,
  },
  {
    name: 'get_learning_summary',
    description: '读取当前用户最近的做题记录统计与错题列表（只读，不含标准答案）。',
    side: 'server',
    domain: 'core',
    risk: 'read',
    isWriteTool: false,
    idempotent: true,
    inputSchema: z.object({ limit: z.number().int().min(1).max(20).optional() }),
    execute: learningSummaryTool,
  },
  {
    name: 'get_vocab_summary',
    description: '读取当前用户生词本摘要（词条、释义、复习阶段与遗忘次数）。',
    side: 'server',
    domain: 'core',
    risk: 'read',
    isWriteTool: false,
    idempotent: true,
    inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
    execute: vocabSummaryTool,
  },
  {
    name: 'search_items',
    description:
      '在 2025 四级真题与材料中检索与问题相关的题目/段落（已按权限过滤；本地无向量模型时退化为词法检索）。',
    side: 'server',
    domain: 'core',
    risk: 'read',
    isWriteTool: false,
    idempotent: true,
    inputSchema: z.object({
      query: z.string().trim().min(1).max(300),
      limit: z.number().int().min(1).max(8).optional(),
    }),
    execute: searchItemsTool,
  },
  {
    name: 'get_current_learning_state',
    description:
      '读取最近确定性学习焦点、当前用户真实作答/核对/提示状态 currentItemState、同一练习的 recentItemStates 与页面 recentActions，用于解析“刚才”“这道题”等指代并避免误判未作答。只读，不包含标准答案。',
    side: 'server',
    domain: 'core',
    risk: 'read',
    isWriteTool: false,
    idempotent: true,
    inputSchema: z.object({}),
    execute: currentLearningStateTool,
  },
  {
    name: 'present_teaching_scene',
    description:
      '在真卷页面第 4 层展示语义 TeachingScene（分步高亮/圈画/连线，最多 4 个 overlay/步；v1.1 可选 pageActions/waitForUser/onCompleteEvent）。未核对题仅允许页面操作与不泄题提示；答案、证据、答案选项与答案卡需核对/揭晓或已交卷复盘解锁。需要目标页面回执确认，未确认或延后不得视为成功。',
    side: 'client',
    domain: 'core',
    risk: 'ui_ephemeral',
    isWriteTool: false,
    idempotent: false,
    inputSchema: TeachingSceneSchema,
  },
  {
    name: 'clear_teaching_scene',
    description: '清除真卷第 4 层 AI 标注，恢复原卷面（不影响用户手写与作答）。需要目标页面回执确认。',
    side: 'client',
    domain: 'core',
    risk: 'ui_ephemeral',
    isWriteTool: false,
    idempotent: true,
    inputSchema: z.object({}),
  },
  {
    name: 'memory_save_fact',
    description:
      '仅当用户明确要求“记住”或明确表达长期偏好时，保存一条可撤销的 AI 记忆（低置信度、30 天后自动衰减，用户可删除/驳回）。',
    side: 'server',
    domain: 'core',
    risk: 'write_reversible',
    isWriteTool: true,
    idempotent: true,
    inputSchema: z.object({
      statement: z.string().trim().min(2).max(300),
      category: z.enum(MEMORY_CATEGORIES),
      confidence: z.number().min(0).max(0.6).optional(),
    }),
    execute: memorySaveFactTool,
  },
  {
    name: 'guidance_save_personal_override',
    description:
      '为一道 2025 四级正式题目保存本人的个性化讲解版本（user_personal，未审核标记，可回退；不会修改官方真题或答案）。必须经用户二次确认后生效。',
    side: 'server',
    domain: 'reading',
    risk: 'write_confirm',
    isWriteTool: true,
    idempotent: true,
    inputSchema: z.object({
      itemId: z.string().min(1).max(160),
      explanationMd: z.string().trim().min(1).max(2000),
      paraphrases: z
        .array(
          z.object({
            phrase: z.string().min(1).max(200),
            equivalent: z.string().min(1).max(200),
            note: z.string().max(300).default(''),
          }),
        )
        .max(6)
        .optional(),
    }),
    execute: guidanceOverrideTool,
    confirmationSummary: (args) => {
      const parsed = z.object({ itemId: z.string() }).safeParse(args);
      return `为题目 ${parsed.success ? parsed.data.itemId : '未知题目'} 保存个人讲解版本（仅本人可见，可回退，不修改官方答案）`;
    },
  },
  {
    name: 'audio_play_cue_loop',
    description:
      '控制真实听力原轨定位并循环某一字幕句（遵守 -0.5s 前置缓冲；不修改播放进度以外的任何数据）。需要目标听力页回执确认；自动播放被浏览器拦截时必须如实返回 rejected。',
    side: 'client',
    domain: 'listening',
    risk: 'ui_ephemeral',
    isWriteTool: false,
    idempotent: false,
    inputSchema: AudioPlayCueLoopArgsSchema,
  },
  {
    name: 'audio_set_rate',
    description: '设置真实听力原轨播放速度（0.5 到 1.25）。需要目标听力页回执确认。',
    side: 'client',
    domain: 'listening',
    risk: 'ui_ephemeral',
    isWriteTool: false,
    idempotent: false,
    inputSchema: AudioSetRateArgsSchema,
  },
  {
    name: 'present_ai_card',
    description:
      '展示一张受控白名单字段的互动学习卡（evidence_contrast/paraphrase_contrast/vocab_matrix/mini_drill/audio_loop/writing_diff/skill_trend/study_plan_draft），不写入真题或成绩。',
    side: 'server',
    domain: 'core',
    risk: 'ui_ephemeral',
    isWriteTool: false,
    idempotent: false,
    inputSchema: PresentAiCardInputSchema,
    execute: async (args, ctx) => presentAiCardTool(args, ctx),
  },
  {
    name: 'drill_create_temp_practice',
    description:
      '创建仅本次会话可用的临时微训练卡（不写入题库、不计入真题成绩）；未提供题目时按用户收藏词/已核对错题做确定性复习。',
    side: 'server',
    domain: 'core',
    risk: 'ui_ephemeral',
    isWriteTool: false,
    idempotent: false,
    inputSchema: DrillCreateInputSchema,
    execute: async (args, ctx) => createTempDrillTool(args, ctx),
  },
  {
    name: 'study_plan_create',
    description:
      '经用户明确确认后创建并开始 CET4 学习计划（默认 20 分钟，可设 5-60 分钟），不修改真题、答案或成绩。',
    side: 'server',
    domain: 'core',
    risk: 'write_confirm',
    isWriteTool: true,
    idempotent: true,
    inputSchema: StudyPlanCreateInputSchema,
    confirmationSummary: (args) => {
      const record = (args && typeof args === 'object' ? args : {}) as { budgetMinutes?: number };
      const minutes = Number.isInteger(record.budgetMinutes) ? record.budgetMinutes : 20;
      return `创建并开始 CET4 学习计划（${minutes} 分钟）：确认后写入/开始学习计划，不修改真题、答案或成绩。`;
    },
    execute: async (args, ctx) => createStudyPlanTool(args, ctx),
  },
  {
    name: 'workspace_compose',
    description:
      '创建或更新持久化学习工作区（专项训练/语法树/听写/词卡/写作/诊断/互动工具）。新建工作区时请省略 workspaceId（由服务端自动生成）；推荐使用 mode="intent" + 标准 intent（drill / sentence_anatomy / listening_dictation / vocab_studio / writing_diff / study_plan / analytics_report / evidence_contrast / drag_reorder / pair_match / cloze_input）+ params，或 mode="blocks" + 白名单 { id, component, props } 块数组。',
    side: 'server',
    domain: 'core',
    risk: 'write_reversible',
    isWriteTool: false,
    idempotent: false,
    inputSchema: ComposeWorkspaceSchema,
    execute: workspaceComposeTool,
  },
  {
    name: 'workspace_patch',
    description:
      '增量修改已有学习工作区的指定块或追加块（保留用户既有作答进度，docVersion 递增并生成可撤销版本快照）。',
    side: 'server',
    domain: 'core',
    risk: 'write_reversible',
    isWriteTool: false,
    idempotent: false,
    inputSchema: PatchWorkspaceSchema,
    execute: workspacePatchTool,
  },
];

const ALL_TOOLS: TutorToolSpec[] = [...rawTools, ...buildSkillToolSpecs()].map((spec) => ({
  ...spec,
  inputJsonSchema: deriveInputJsonSchema(spec.inputSchema),
}));

export function listAllTools(): TutorToolSpec[] {
  return ALL_TOOLS;
}

/** Full context-appropriate tool registry (before Skill whitelist filtering and the 10-tool cap). */
export function listContextTools(context: ClientContext): TutorToolSpec[] {
  const listening =
    Boolean(context.segmentId) ||
    Boolean(context.audioState) ||
    Boolean(context.route && /listening/i.test(context.route));
  return ALL_TOOLS.filter((spec) => spec.domain !== 'listening' || listening);
}

export interface BuildToolsOptions {
  message?: string;
  workspaceId?: string | null;
  includeLearningState?: boolean;
}

const TOOL_SELECTION_LIMIT = 10;

/**
 * Domain + skill-aware tool injection. Always capped to <= 10 tools per turn.
 * Core tools are prioritized; listening/reading/workspace/preference tools are
 * boosted only by the matching context and message intent.
 */
export function buildToolsForContext(
  context: ClientContext,
  options: BuildToolsOptions = {},
): TutorToolSpec[] {
  const route = context.route ?? '';
  const listening =
    Boolean(context.segmentId) ||
    Boolean(context.audioState) ||
    Boolean(route && /listening/i.test(route));
  const reading = Boolean(context.itemId || context.paperId || (route && /reading|practice/i.test(route)));
  const workspace = Boolean(
    options.workspaceId ||
      context.workspaceId ||
      (context.recentActions ?? []).some((action) => Boolean(action.refId) && /workspace/i.test(action.type)) ||
      /workspace/i.test(route),
  );
  const message = options.message ?? '';
  const wantsState =
    options.includeLearningState === true ||
    Boolean(context.recentActions?.length) ||
    /(刚才|刚刚|上面|这里|那个|上次|前面|为什么|哪里)/.test(message);
  const wantsPreference = /(以后|每次|偏好|不要直接|先让我|先自己|先给.*线索|讲解时)/.test(message);
  const wantsWorkspace = workspace || /(工作区|整理成|做成|生成.*(练习|工具|卡片|闪卡)|听写|专项训练|可视化)/.test(message);
  const wantsPatch = workspace || /(修改|调整|更新|改成|布局|加一|删掉|重新排)/.test(message);

  const priority: Record<string, number> = {
    get_item_detail: 100,
    present_teaching_scene: 115,
    get_learning_summary: 100,
    get_vocab_summary: 100,
    search_items: 100,
    memory_save_fact: 100,
    present_ai_card: 118,
    clear_teaching_scene: 95,
    drill_create_temp_practice: 80,
    study_plan_create: 80,
    get_current_learning_state: wantsState ? 120 : 70,
    guidance_save_personal_override: reading ? 95 : 30,
    audio_play_cue_loop: listening ? 120 : 0,
    audio_set_rate: listening ? 120 : 0,
    workspace_compose: wantsWorkspace ? 105 : 50,
    workspace_patch: wantsPatch ? 100 : 40,
    propose_teaching_preference: wantsPreference ? 130 : 20,
  };

  return ALL_TOOLS.map((spec, index) => ({ spec, index }))
    .filter(({ spec }) => spec.domain !== 'listening' || listening)
    .map(({ spec, index }) => ({
      spec,
      index,
      score: priority[spec.name] ?? 90,
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, TOOL_SELECTION_LIMIT)
    .map(({ spec }) => spec);
}

export function toTransportTools(specs: TutorToolSpec[]): TransportTool[] {
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputJsonSchema: spec.inputJsonSchema,
  }));
}

export interface ToolCallRow {
  call_id: string;
  run_id: string;
  user_id: string;
  tool_name: string;
  is_write_tool: boolean;
  idempotency_key: string | null;
  args_jsonb: unknown;
  result_jsonb: unknown;
  status: string;
  created_at: Date | string;
  finished_at: Date | string | null;
}

export async function beginToolCall(
  db: DbClient,
  params: {
    runId: string;
    userId: string;
    toolName: string;
    isWriteTool: boolean;
    idempotencyKey?: string | null;
    args: unknown;
    initialStatus?: 'pending' | 'running';
  },
): Promise<{ callId: string; replay: boolean; replayResult: unknown }> {
  const callId = `tc_${crypto.randomUUID()}`;
  const idempotencyKey = params.idempotencyKey ?? null;
  const initialStatus = params.initialStatus ?? 'running';

  if (params.isWriteTool && idempotencyKey) {
    const inserted = await db.queryOne<{ call_id: string }>(
      `INSERT INTO ai_tool_calls
         (call_id, run_id, user_id, tool_name, is_write_tool, idempotency_key, args_jsonb, status)
       VALUES ($1, $2, $3, $4, TRUE, $5, $6::jsonb, $7)
       ON CONFLICT DO NOTHING
       RETURNING call_id`,
      [
        callId,
        params.runId,
        params.userId,
        params.toolName,
        idempotencyKey,
        JSON.stringify(params.args ?? {}),
        initialStatus,
      ],
    );
    if (inserted) return { callId: inserted.call_id, replay: false, replayResult: undefined };
    const existing = await db.queryOne<ToolCallRow>(
      `SELECT * FROM ai_tool_calls
        WHERE user_id = $1 AND tool_name = $2 AND idempotency_key = $3
          AND is_write_tool = TRUE`,
      [params.userId, params.toolName, idempotencyKey],
    );
    if (existing) {
      return {
        callId: existing.call_id,
        replay: true,
        replayResult: existing.result_jsonb ?? null,
      };
    }
  }

  await db.execute(
    `INSERT INTO ai_tool_calls
       (call_id, run_id, user_id, tool_name, is_write_tool, idempotency_key, args_jsonb, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [
      callId,
      params.runId,
      params.userId,
      params.toolName,
      params.isWriteTool,
      idempotencyKey,
      JSON.stringify(params.args ?? {}),
      initialStatus,
    ],
  );
  return { callId, replay: false, replayResult: undefined };
}

export async function markToolCallRunning(db: DbClient, callId: string): Promise<void> {
  await db.execute(
    `UPDATE ai_tool_calls SET status = 'running' WHERE call_id = $1 AND status IN ('pending', 'approved')`,
    [callId],
  );
}

export async function finishToolCall(
  db: DbClient,
  callId: string,
  status: 'succeeded' | 'failed' | 'rejected',
  result?: unknown,
): Promise<void> {
  await db.execute(
    `UPDATE ai_tool_calls
        SET status = $2,
            result_jsonb = CASE WHEN $3::jsonb IS NULL THEN result_jsonb ELSE $3::jsonb END,
            finished_at = NOW()
      WHERE call_id = $1`,
    [callId, status, result === undefined ? null : JSON.stringify(result)],
  );
}

export async function executeServerTool(
  spec: TutorToolSpec,
  rawArgs: unknown,
  ctx: ToolExecContext,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string; issues?: unknown }> {
  if (!spec.execute) return { ok: false, error: 'TOOL_NOT_EXECUTABLE' };
  const parsed = spec.inputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return { ok: false, error: 'INVALID_TOOL_ARGS', issues: parsed.error.issues };
  }
  try {
    const result = await spec.execute(parsed.data, ctx);
    return { ok: true, result };
  } catch (error) {
    if (isFatalToolError(error)) throw error;
    const err = error as Error & { code?: string; statusCode?: number };
    return { ok: false, error: err.code ?? err.message ?? 'TOOL_EXECUTION_FAILED' };
  }
}

