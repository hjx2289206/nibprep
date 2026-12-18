import { currentUserId } from '../auth/identity.js';
import { demoStore } from '../db/database.js';
import crypto from 'node:crypto';
import type { DbClient } from '../db/database.js';
import { findExactMatchesInPassage, type ExactMatchResult } from '../../shared/textIndex.js';
import {
  ALL_READING_FIXTURES,
  type ReadingFixtureMaterial,
  type ReadingFixtureQuestion,
} from '../../shared/demo/regressionFixtures.js';
import { buildScopedActionKey } from '../db/database.js';
import { recordLearningEvent } from './ai/skillUpdater.js';
import { loadOfficialReadingMaterial } from './officialPaperLoader.js';
import {
  loadReadingGuidance,
  loadReadingGuidanceBatch,
  readingGuidance,
  type ReadingGuidance,
  type ReadingParaphrase,
} from './readingGuidance.js';

/**
 * Only CET4 careful reading uses the 4-step flow (paraphrase step before reveal).
 * Paragraph matching, CET6 reading, and all other reading types keep their legacy 3-step flow.
 */
export function isFourLevelReading(
  fixture: ReadingFixtureMaterial,
  question: ReadingFixtureQuestion,
): boolean {
  return fixture.exam === 'CET4' && question.type === 'cet_reading';
}

/**
 * Resolves the effective hint level without writing to SQLite.
 * Legacy CET4 careful-reading rows that already revealed at level 3 (revealed_at set)
 * are treated as level 4 under the new 4-step flow.
 */
export function resolveReadingHintLevel(
  fixture: ReadingFixtureMaterial,
  question: ReadingFixtureQuestion,
  state: { hint_level?: unknown; revealed_at?: unknown } | null | undefined,
): number {
  const stored = Number(state?.hint_level ?? 0);
  if (!isFourLevelReading(fixture, question)) return stored;
  if (stored === 3 && state?.revealed_at) return 4;
  return Math.min(4, Math.max(0, stored));
}

function compactLeakText(value: string): string {
  return value.replace(/\s+/g, '').toLowerCase();
}

/**
 * Defense in depth for the L3 paraphrase step: reject any entry that names an option key,
 * quotes the full evidence sentence/excerpt, or exposes the evidence location/ID.
 */
function sanitizeReadingParaphrases(
  fixture: ReadingFixtureMaterial,
  question: ReadingFixtureQuestion,
  paraphrases: ReadingParaphrase[],
): ReadingParaphrase[] {
  if (!Array.isArray(paraphrases)) return [];
  const optionKeys = question.options
    .map((option) => option.key)
    .filter((key) => typeof key === 'string' && key.length > 0);
  const optionPattern =
    optionKeys.length > 0
      ? new RegExp(
          `(^|[^A-Za-z])(${optionKeys
            .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('|')})(?![A-Za-z])`,
        )
      : null;
  const evidenceSentenceTexts = fixture.paragraphs
    .flatMap((paragraph) => paragraph.sentences)
    .filter((sentence) => question.evidenceSentenceIds.includes(sentence.id))
    .map((sentence) => compactLeakText(sentence.text));
  const forbiddenFullSentences = [question.evidenceExcerpt, ...evidenceSentenceTexts]
    .map((text) => compactLeakText(text))
    .filter((text) => text.length >= 8);
  const locationCompact = compactLeakText(question.evidenceLocationLabel);
  const evidenceIdCompacts = question.evidenceSentenceIds
    .map((id) => compactLeakText(id))
    .filter((id) => id.length >= 3);

  return paraphrases.filter((entry) => {
    if (
      !entry ||
      typeof entry.phrase !== 'string' ||
      typeof entry.equivalent !== 'string' ||
      typeof entry.note !== 'string'
    ) {
      return false;
    }
    const fields = [entry.phrase, entry.equivalent, entry.note];
    if (fields.some((field) => field.trim().length === 0)) return false;
    return fields.every((field) => {
      if (optionPattern && optionPattern.test(field)) return false;
      const compact = compactLeakText(field);
      if (locationCompact.length >= 4 && compact.includes(locationCompact)) return false;
      if (evidenceIdCompacts.some((id) => compact.includes(id))) return false;
      if (forbiddenFullSentences.some((sentence) => compact.includes(sentence))) return false;
      return true;
    });
  });
}

export function getReadingFixtureByPaperId(paperId: string): ReadingFixtureMaterial | undefined {
  return ALL_READING_FIXTURES.find((f) => f.paperId === paperId);
}

export function getFixtureQuestion(
  fixture: ReadingFixtureMaterial,
  itemId: string,
): ReadingFixtureQuestion | undefined {
  return fixture.questions.find((q) => q.itemId === itemId);
}

export interface TrimmedHintView {
  itemId: string;
  hintLevel: number;
  maxHintLevel: 3 | 4;
  allowTranslation: boolean;
  stemKeywords?: Array<{ text: string; start: number; end: number }>;
  passageMatches?: ExactMatchResult;
  zeroHitNotice?: string;
  zeroHitExclusionTip?: string;
  paraphrases?: ReadingParaphrase[];
  revealed?: {
    answer: string;
    evidenceLocationLabel: string;
    evidenceSentenceIds: string[];
    evidenceExcerpt: string;
    optionsAnalysis: ReadingFixtureQuestion['options'];
    reviewedExplanationZh: string;
  };
}

/**
 * Pure projection: builds ONLY the data permitted at the given hintLevel / checked state.
 * Never leaks unrevealed answers or passage evidence at lower levels (R01, R02, A05).
 */
export function buildReadingHintView(
  fixture: ReadingFixtureMaterial,
  question: ReadingFixtureQuestion,
  hintLevel: number,
  isChecked: boolean,
  guidanceOverride?: ReadingGuidance | null,
): TrimmedHintView {
  const fourLevel = isFourLevelReading(fixture, question);
  const maxHintLevel = fourLevel ? 4 : 3;
  const view: TrimmedHintView = {
    itemId: question.itemId,
    hintLevel,
    maxHintLevel,
    allowTranslation: question.allowTranslation,
  };

  if (hintLevel >= 1) {
    view.stemKeywords = question.keywords;
  }

  if (hintLevel >= 2) {
    const kwTexts = question.keywords.map((k) => k.text);
    const matchRes = findExactMatchesInPassage(fixture.paragraphs, kwTexts);
    view.passageMatches = matchRes;
    if (matchRes.totalHits === 0) {
      view.zeroHitNotice = '全文没有完全相同的词';
      if (question.zeroHitExclusionTip) {
        view.zeroHitExclusionTip = question.zeroHitExclusionTip;
      }
    }
  }

  const guidance =
    fourLevel && (hintLevel >= 3 || isChecked)
      ? (guidanceOverride !== undefined ? guidanceOverride : readingGuidance(question))
      : null;
  if (hintLevel >= 3 && guidance) {
    view.paraphrases = sanitizeReadingParaphrases(fixture, question, guidance.paraphrases);
  }
  if (hintLevel >= maxHintLevel || isChecked) {
    view.revealed = {
      answer: question.answer,
      evidenceLocationLabel: question.evidenceLocationLabel,
      evidenceSentenceIds: question.evidenceSentenceIds,
      evidenceExcerpt: question.evidenceExcerpt,
      optionsAnalysis: question.options,
      reviewedExplanationZh: guidance?.explanation ?? question.reviewedExplanationZh,
    };
  }

  return view;
}

export async function advanceReadingHint(params: {
  db: DbClient;
  attemptId: string;
  itemId: string;
  expectedLevel: number;
  actionId: string;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    // P0-1: ALWAYS validate attempt, mode, and ownership BEFORE checking idempotency cache!
    const attempt = await tx.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND user_id = $2 FOR UPDATE`, [params.attemptId, currentUserId()]) as Record<string, unknown> | undefined;
    if (!attempt) {
      return { statusCode: 404, body: { error: 'ATTEMPT_NOT_FOUND' } };
    }
    if (attempt.mode === 'exam') {
      return {
        statusCode: 403,
        body: { error: 'EXAM_MODE_HINT_BLOCKED', message: '仿真考场禁止使用分级提示。' },
      };
    }
    if (attempt.status !== 'in_progress') {
      return {
        statusCode: 409,
        body: {
          error: attempt.status === 'submitted' ? 'ATTEMPT_ALREADY_SUBMITTED' : 'ATTEMPT_ABORTED',
          message: '会话已结束，无法继续推进提示。',
        },
      };
    }

    const fixture =
      getReadingFixtureByPaperId(String(attempt.paper_id)) ??
      await loadOfficialReadingMaterial(tx, String(attempt.paper_id), params.itemId);
    if (!fixture) {
      if (!String(attempt.paper_id).startsWith('FIXTURE-')) {
        return { statusCode: 403, body: { error: 'MATERIAL_NOT_PUBLISHABLE' } };
      }
      return { statusCode: 404, body: { error: 'MATERIAL_NOT_LOADED' } };
    }
    const question = getFixtureQuestion(fixture, params.itemId);
    if (!question) {
      return { statusCode: 400, body: { error: 'ITEM_NOT_IN_ATTEMPT', message: `题目 ${params.itemId} 不属于当前会话。` } };
    }

    // Scoped idempotency lookup: bound strictly to (endpoint, attemptId, itemId, actionId)
    const scopedKey = buildScopedActionKey('reading_hint', params.attemptId, params.itemId, params.actionId);
    const cached = await tx.queryOne(`SELECT status_code, response_json FROM action_idempotency WHERE action_id = $1`, [scopedKey]) as { status_code: number; response_json: string } | undefined;
    if (cached) {
      return {
        statusCode: cached.status_code,
        body: { ...JSON.parse(cached.response_json), idempotentReplay: true },
      };
    }

    const now = new Date().toISOString();
    await tx.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [params.attemptId, params.itemId, now]);

    const state = await tx.queryOne(`SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [params.attemptId, params.itemId]) as Record<string, unknown>;

    const fourLevel = isFourLevelReading(fixture, question);
    const maxHintLevel = fourLevel ? 4 : 3;
    const currentLevel = resolveReadingHintLevel(fixture, question, state);

    // 2. CAS check (R03: stale expectedLevel is rejected without skipping levels)
    if (params.expectedLevel !== currentLevel) {
      return {
        statusCode: 409,
        body: {
          error: 'HINT_LEVEL_CONFLICT',
          currentLevel,
          expectedLevel: params.expectedLevel,
          message: '提示层级已变化，已阻止越级推进。',
        },
      };
    }

    const nextLevel = Math.min(maxHintLevel, currentLevel + 1);
    const isRevealLevel = nextLevel >= maxHintLevel;
    let firstAidType =
      String(state.first_aid_type) === 'none'
        ? nextLevel === 1
          ? 'hint_1'
          : nextLevel === 2 || (fourLevel && nextLevel === 3)
            ? 'hint_2'
            : 'revealed'
        : String(state.first_aid_type);
    if (fourLevel && isRevealLevel) firstAidType = 'revealed';

    // Preserve draft answer snapshot when entering reveal
    const firstIndependentAnswer =
      state.first_independent_answer !== null
        ? String(state.first_independent_answer)
        : currentLevel === 0 && state.draft_answer !== null
          ? String(state.draft_answer)
          : null;

    const revealedAt = isRevealLevel
      ? String(state.revealed_at ?? now)
      : (state.revealed_at as string | null);

    const preRevealAnswer = isRevealLevel
      ? state.pre_reveal_answer !== null
        ? String(state.pre_reveal_answer)
        : (state.draft_answer as string | null)
      : (state.pre_reveal_answer as string | null);

    await tx.execute(`UPDATE attempt_item_states
         SET hint_level = $1,
             first_independent_answer = $2,
             pre_reveal_answer = $3,
             first_aid_type = $4,
             revealed_at = $5,
             version = version + 1,
             updated_at = $6
         WHERE attempt_id = $7 AND item_id = $8`, [nextLevel, firstIndependentAnswer, preRevealAnswer, firstAidType, revealedAt, now, params.attemptId, params.itemId]);

    const guidance =
      fourLevel && (nextLevel >= 3 || Boolean(state.checked_at))
        ? await loadReadingGuidance(tx, question, fixture.paperId, fixture.paperVersion)
        : null;

    // L4 with an existing draft: immediately freeze the single-question check,
    // preserving the draft option and marking it as revealed (never independent).
    let checkResult: Record<string, unknown> | undefined;
    const draftAnswer =
      state.draft_answer !== null && state.draft_answer !== undefined && String(state.draft_answer).length > 0
        ? String(state.draft_answer)
        : null;
    if (fourLevel && isRevealLevel && draftAnswer !== null) {
      const checked = await checkReadingQuestionInTransaction({
        db: tx,
        attemptId: params.attemptId,
        attempt,
        fixture,
        question,
        itemId: params.itemId,
        selectedAnswer: draftAnswer,
        guidance,
      });
      if (checked.statusCode === 200) {
        checkResult = checked.body;
      }
    }

    const hintView = buildReadingHintView(
      fixture,
      question,
      nextLevel,
      Boolean(state.checked_at),
      guidance,
    );

    const responseBody: Record<string, unknown> = {
      attemptId: params.attemptId,
      itemId: params.itemId,
      previousLevel: currentLevel,
      currentLevel: nextLevel,
      firstAidType,
      preservedDraftAnswer: state.draft_answer ?? null,
      hint: hintView,
    };
    if (checkResult) responseBody.checkResult = checkResult;

    await tx.execute(`INSERT INTO action_idempotency (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
         VALUES ($1, $2, 'reading_hint', $3, $4, 200, $5, $6)`, [scopedKey, params.actionId, params.attemptId, params.itemId, JSON.stringify(responseBody), now]);

    return { statusCode: 200, body: responseBody };
  });
}

async function checkReadingQuestionInTransaction(params: {
  db: DbClient;
  attemptId: string;
  attempt: Record<string, unknown>;
  fixture: ReadingFixtureMaterial;
  question: ReadingFixtureQuestion;
  itemId: string;
  selectedAnswer?: string;
  userEvidenceSentenceIds?: string[];
  confidence?: 'sure' | 'unsure' | 'guess';
  actionId?: string;
  guidance?: ReadingGuidance | null;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const { attempt, fixture, question } = params;
  const scopedKey = params.actionId
      ? buildScopedActionKey('reading_check', params.attemptId, params.itemId, params.actionId)
      : null;
    if (scopedKey) {
      const cached = await params.db.queryOne(`SELECT status_code, response_json FROM action_idempotency WHERE action_id = $1`, [scopedKey]) as { status_code: number; response_json: string } | undefined;
      if (cached) {
        return { statusCode: cached.status_code, body: JSON.parse(cached.response_json) };
      }
    }

    const now = new Date().toISOString();
    await params.db.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [params.attemptId, params.itemId, now]);

    const state = await params.db.queryOne(`SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [params.attemptId, params.itemId]) as Record<string, unknown>;

    if (state.checked_at && state.frozen_check_result_json) {
      return {
        statusCode: 200,
        body: { ...JSON.parse(String(state.frozen_check_result_json)), alreadyChecked: true },
      };
    }

    const finalAnswer = params.selectedAnswer ?? (state.draft_answer as string | null);
    if (!finalAnswer) {
      return {
        statusCode: 400,
        body: { error: 'ANSWER_REQUIRED_TO_CHECK', message: '请先选择一个选项后再核对本题。' },
      };
    }

    const alreadyRevealed = Boolean(state.revealed_at);
    const hintLevel = resolveReadingHintLevel(fixture, question, state);
    const isCorrect = finalAnswer === question.answer;

    // S01: Distinguish independent correct, aided correct, and post-reveal revision
    const firstAidType = alreadyRevealed
      ? 'revealed'
      : hintLevel === 0
        ? Number(state.lookup_count) > 0
          ? 'vocab_only'
          : 'none'
        : hintLevel === 1
          ? 'hint_1'
          : 'hint_2';

    const firstIndependentAnswer =
      state.first_independent_answer !== null
        ? String(state.first_independent_answer)
        : !alreadyRevealed
          ? finalAnswer
          : null;

    const evidenceJson = JSON.stringify(
      params.userEvidenceSentenceIds ?? JSON.parse(String(state.user_evidence_json || '[]')),
    );

    await params.db.execute(`UPDATE attempt_item_states
         SET draft_answer = $1,
             first_independent_answer = $2,
             first_aid_type = $3,
             user_evidence_json = $4,
             confidence = COALESCE($5, confidence),
             checked_at = COALESCE(checked_at, $6),
             is_correct = $7,
             version = version + 1,
             updated_at = $8
         WHERE attempt_id = $9 AND item_id = $10`, [finalAnswer, firstIndependentAnswer, firstAidType, evidenceJson, params.confidence ?? null, now, isCorrect ? 1 : 0, now, params.attemptId, params.itemId]);

    // Record answer revision
    const revCountRow = await params.db.queryOne(`SELECT COUNT(*) as c FROM answer_revisions WHERE attempt_id = $1 AND item_id = $2`, [params.attemptId, params.itemId]) as { c: number };
    await params.db.execute(`INSERT INTO answer_revisions
          (revision_id, attempt_id, item_id, revision_no, phase, answer_value, text_content, audio_position_ms, hint_level_at_time, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, $7, $8)`, [`rev-${crypto.randomUUID().slice(0, 10)}`, params.attemptId, params.itemId, Number(revCountRow.c) + 1, alreadyRevealed ? 'post_reveal' : 'pre_check', finalAnswer, hintLevel, now]);

    // Emit learning event (idempotent per attempt+item first check)
    await recordLearningEvent(fixture.isFixture ? demoStore(params.db) : params.db, {
      eventId: `evt-check-${params.attemptId}-${params.itemId}`,
      userId: String(attempt.user_id),
      attemptId: params.attemptId,
      exam: String(attempt.exam),
      materialFingerprint: fixture.materialId,
      skillId: question.skillId,
      eventType: 'question_checked',
      sourceKind: 'observed_fact',
      payload: {
        itemId: params.itemId,
        selectedAnswer: finalAnswer,
        correctAnswer: question.answer,
        isCorrect,
        firstAidType,
        alreadyRevealed,
        countedAsIndependent: firstAidType === 'none' && !alreadyRevealed,
      },
    });

    const guidance =
      params.guidance !== undefined
        ? params.guidance
        : isFourLevelReading(fixture, question)
          ? await loadReadingGuidance(params.db, question, fixture.paperId, fixture.paperVersion)
          : null;
    const hintView = buildReadingHintView(fixture, question, hintLevel, true, guidance);

    const responseBody = {
      attemptId: params.attemptId,
      itemId: params.itemId,
      selectedAnswer: finalAnswer,
      correctAnswer: question.answer,
      isCorrect,
      firstAidType,
      countedAsIndependent: firstAidType === 'none' && !alreadyRevealed,
      frozen: true,
      hint: hintView,
    };

    await params.db.execute(`UPDATE attempt_item_states
         SET frozen_check_result_json = COALESCE(frozen_check_result_json, $1)
         WHERE attempt_id = $2 AND item_id = $3`, [JSON.stringify(responseBody), params.attemptId, params.itemId]);

    if (scopedKey && params.actionId) {
      await params.db.execute(`INSERT INTO action_idempotency (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
           VALUES ($1, $2, 'reading_check', $3, $4, 200, $5, $6)`, [scopedKey, params.actionId, params.attemptId, params.itemId, JSON.stringify(responseBody), now]);
    }

  return { statusCode: 200, body: responseBody };
}

export async function checkReadingQuestion(params: {
  db: DbClient;
  attemptId: string;
  itemId: string;
  selectedAnswer?: string;
  userEvidenceSentenceIds?: string[];
  confidence?: 'sure' | 'unsure' | 'guess';
  actionId?: string;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    // P0-1: Validate attempt, mode, and item ownership BEFORE checking idempotency cache!
    const attempt = await tx.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND user_id = $2 FOR UPDATE`, [params.attemptId, currentUserId()]) as Record<string, unknown> | undefined;
    if (!attempt) {
      return { statusCode: 404, body: { error: 'ATTEMPT_NOT_FOUND' } };
    }
    if (attempt.mode === 'exam') {
      return {
        statusCode: 403,
        body: { error: 'EXAM_MODE_CHECK_BLOCKED', message: '仿真考场中不允许逐题核对。' },
      };
    }
    if (attempt.status !== 'in_progress') {
      return {
        statusCode: 409,
        body: {
          error: attempt.status === 'submitted' ? 'ATTEMPT_ALREADY_SUBMITTED' : 'ATTEMPT_ABORTED',
          message: '会话已结束，无法核对本题。',
        },
      };
    }

    const fixture =
      getReadingFixtureByPaperId(String(attempt.paper_id)) ??
      await loadOfficialReadingMaterial(tx, String(attempt.paper_id), params.itemId);
    if (!fixture) {
      if (!String(attempt.paper_id).startsWith('FIXTURE-')) {
        return { statusCode: 403, body: { error: 'MATERIAL_NOT_PUBLISHABLE' } };
      }
      return { statusCode: 404, body: { error: 'MATERIAL_NOT_LOADED' } };
    }
    const question = getFixtureQuestion(fixture, params.itemId);
    if (!question) {
      return { statusCode: 400, body: { error: 'ITEM_NOT_IN_ATTEMPT' } };
    }

    return await checkReadingQuestionInTransaction({
      db: tx,
      attemptId: params.attemptId,
      attempt,
      fixture,
      question,
      itemId: params.itemId,
      selectedAnswer: params.selectedAnswer,
      userEvidenceSentenceIds: params.userEvidenceSentenceIds,
      confidence: params.confidence,
      actionId: params.actionId,
    });
  });
}

class ReadingPassageCheckAborted extends Error {
  constructor(readonly result: { statusCode: number; body: Record<string, unknown> }) {
    super('READING_PASSAGE_CHECK_ABORTED');
  }
}

/**
 * Checks every question of a reading material in one transaction, reusing the
 * single-question check logic (including per-item frozen/idempotent results).
 * Any invalid/incomplete answer map rejects the whole passage without partial writes.
 */
export async function checkReadingPassage(params: {
  db: DbClient;
  attemptId: string;
  materialId: string;
  answers: Record<string, string>;
  actionId: string;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  try {
    return await params.db.withTransaction(async (tx) => {
      // P0-1: Validate attempt, mode, and material ownership BEFORE any state writes.
      const attempt = await tx.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND user_id = $2 FOR UPDATE`, [params.attemptId, currentUserId()]) as Record<string, unknown> | undefined;
      if (!attempt) {
        return { statusCode: 404, body: { error: 'ATTEMPT_NOT_FOUND' } };
      }
      if (attempt.mode === 'exam') {
        return {
          statusCode: 403,
          body: { error: 'EXAM_MODE_CHECK_BLOCKED', message: '仿真考场中不允许逐题核对。' },
        };
      }
      if (attempt.mode !== 'practice') {
        return {
          statusCode: 403,
          body: { error: 'PRACTICE_MODE_REQUIRED', message: '仅练习模式可进行整篇核对。' },
        };
      }
      if (attempt.status === 'submitted') {
        return {
          statusCode: 409,
          body: { error: 'ATTEMPT_ALREADY_SUBMITTED', message: '答卷已交卷冻结，禁止核对。' },
        };
      }
      if (attempt.status === 'aborted') {
        return {
          statusCode: 409,
          body: { error: 'ATTEMPT_ABORTED', message: '会话已终止，无法核对。' },
        };
      }

      if (typeof params.materialId !== 'string' || params.materialId.trim().length === 0) {
        return { statusCode: 400, body: { error: 'INVALID_BODY', message: '缺少有效材料编号。' } };
      }
      if (typeof params.actionId !== 'string' || params.actionId.trim().length === 0) {
        return { statusCode: 400, body: { error: 'INVALID_BODY', message: '缺少有效 actionId。' } };
      }
      const rawAnswers = params.answers as unknown;
      if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
        return { statusCode: 400, body: { error: 'INVALID_BODY', message: 'answers 必须为题目与选项的映射。' } };
      }
      const answers = rawAnswers as Record<string, unknown>;

      const paperId = String(attempt.paper_id);
      const fixtureByPaper = getReadingFixtureByPaperId(paperId);
      let fixture: ReadingFixtureMaterial | null = null;
      if (fixtureByPaper) {
        if (fixtureByPaper.materialId !== params.materialId) {
          return {
            statusCode: 400,
            body: {
              error: 'CROSS_MATERIAL_MISMATCH',
              message: `材料 ${params.materialId} 不属于当前会话试卷 ${paperId}。`,
            },
          };
        }
        fixture = fixtureByPaper;
      } else {
        fixture = await loadOfficialReadingMaterial(tx, paperId, undefined, params.materialId);
        if (!fixture) {
          if (paperId.startsWith('FIXTURE-')) {
            return { statusCode: 404, body: { error: 'MATERIAL_NOT_LOADED' } };
          }
          const materialRow = await tx.queryOne(`SELECT paper_id FROM materials WHERE material_id = $1`, [params.materialId]) as { paper_id: string } | undefined;
          if (materialRow && String(materialRow.paper_id) !== paperId) {
            return {
              statusCode: 400,
              body: {
                error: 'CROSS_MATERIAL_MISMATCH',
                message: `材料 ${params.materialId} 不属于当前会话试卷 ${paperId}。`,
              },
            };
          }
          return { statusCode: 403, body: { error: 'MATERIAL_NOT_PUBLISHABLE' } };
        }
      }

      const questions = fixture.questions;
      const questionById = new Map(questions.map((q) => [q.itemId, q]));
      const extraItemIds = Object.keys(answers).filter((itemId) => !questionById.has(itemId));
      if (extraItemIds.length > 0) {
        return {
          statusCode: 400,
          body: {
            error: 'ITEM_NOT_IN_ATTEMPT',
            itemIds: extraItemIds,
            message: `答案中包含不属于材料 ${params.materialId} 的题目：${extraItemIds.join('、')}。`,
          },
        };
      }

      const missingItemIds: string[] = [];
      for (const question of questions) {
        const value = Object.prototype.hasOwnProperty.call(answers, question.itemId)
          ? answers[question.itemId]
          : undefined;
        if (typeof value !== 'string' || value.trim().length === 0) {
          missingItemIds.push(question.itemId);
        }
      }
      if (missingItemIds.length > 0) {
        return {
          statusCode: 400,
          body: {
            error: 'ANSWER_REQUIRED_TO_CHECK',
            itemIds: missingItemIds,
            message: `整篇核对需完成所有题目：${missingItemIds.join('、')}。`,
          },
        };
      }

      const selectedAnswers = new Map<string, string>();
      for (const question of questions) {
        const rawValue = answers[question.itemId] as string;
        const selectedAnswer = rawValue.trim();
        const validOptionKeys = new Set(question.options.map((option) => option.key));
        if (!validOptionKeys.has(selectedAnswer)) {
          return {
            statusCode: 400,
            body: {
              error: 'INVALID_OPTION',
              itemId: question.itemId,
              selectedAnswer: rawValue,
              message: `题目 ${question.itemId} 的选项 ${rawValue} 无效。`,
            },
          };
        }
        selectedAnswers.set(question.itemId, selectedAnswer);
      }

      const guidanceMap = questions.some((question) => isFourLevelReading(fixture, question))
        ? await loadReadingGuidanceBatch(tx, questions, fixture.paperId, fixture.paperVersion)
        : null;
      const results: Array<Record<string, unknown>> = [];
      for (const question of questions) {
        const result = await checkReadingQuestionInTransaction({
          db: tx,
          attemptId: params.attemptId,
          attempt,
          fixture,
          question,
          itemId: question.itemId,
          selectedAnswer: selectedAnswers.get(question.itemId)!,
          actionId: params.actionId,
          guidance: guidanceMap?.get(question.itemId) ?? null,
        });
        if (result.statusCode !== 200) {
          throw new ReadingPassageCheckAborted(result);
        }
        results.push(result.body);
      }

      return { statusCode: 200, body: { results } };
    });
  } catch (error) {
    if (error instanceof ReadingPassageCheckAborted) {
      return error.result;
    }
    throw error;
  }
}
