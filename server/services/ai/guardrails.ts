import { z } from 'zod';
import type { QuestionType } from '../../../shared/questionTypes.js';

export const TutorResponsePayloadSchema = z.object({
  evidenceIds: z.array(z.string()),
  explanation: z.string().min(1).max(2000),
  minimalContrast: z.string().max(600).optional(),
  strategy: z.string().max(500).optional(),
  diagnosis: z
    .object({
      status: z.enum(['hypothesis', 'confirmed', 'not_applicable']),
      tag: z.string().min(1),
      question: z.string().optional(),
    })
    .optional(),
  checkQuestion: z.string().max(400).optional(),
});

export type TutorResponsePayload = z.infer<typeof TutorResponsePayloadSchema>;

export interface GuardrailValidationContext {
  questionType: QuestionType;
  allowTranslation: boolean;
  allowedEvidenceIds: string[];
  groundTruthAnswer: string;
  isAnswerUnlocked: boolean;
  mode: 'practice' | 'exam';
}

export interface GuardrailCheckResult {
  valid: boolean;
  violations: string[];
  parsed?: TutorResponsePayload;
}

/**
 * ContextFirewall (A05): hard-blocks AI calls during exam mode.
 */
export function assertAiAllowedInMode(mode: 'practice' | 'exam'): void {
  if (mode === 'exam') {
    const err = new Error('仿真考场进行中，所有 AI 助教、提示与查词接口均已锁定。') as Error & {
      statusCode?: number;
      code?: string;
    };
    err.statusCode = 403;
    err.code = 'EXAM_MODE_AI_BLOCKED';
    throw err;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Heuristic detector for unauthorized full-sentence Chinese translations in paragraph_match (R01 / A05).
 */
function containsForbiddenParagraphTranslation(text: string): boolean {
  const markers = ['译文：', '翻译：', '中文翻译', '段意翻译', '整句翻译', '这段的意思是：'];
  return markers.some((m) => text.includes(m));
}

/**
 * OutputValidator (A05 / A06 / A09):
 * - Enforces strict JSON schema
 * - Rejects fabricated evidence IDs outside server whitelist
 * - Rejects leaking answer before unlocked
 * - Rejects unauthorized translation in paragraph_match
 */
export function validateTutorOutput(
  rawJsonText: string,
  ctx: GuardrailValidationContext,
): GuardrailCheckResult {
  const violations: string[] = [];
  let jsonObj: unknown;
  try {
    jsonObj = JSON.parse(rawJsonText);
  } catch {
    return { valid: false, violations: ['invalid_json'] };
  }

  const parsedResult = TutorResponsePayloadSchema.safeParse(jsonObj);
  if (!parsedResult.success) {
    return {
      valid: false,
      violations: parsedResult.error.issues.map((i) => `schema:${i.path.join('.')}:${i.message}`),
    };
  }

  const payload = parsedResult.data;
  const allowedSet = new Set(ctx.allowedEvidenceIds);

  for (const eid of payload.evidenceIds) {
    if (!allowedSet.has(eid)) {
      violations.push(`fabricated_or_disallowed_evidence_id:${eid}`);
    }
  }

  if (!ctx.isAnswerUnlocked && ctx.groundTruthAnswer.trim().length > 0) {
    const escapedAnswer = escapeRegExp(ctx.groundTruthAnswer.trim());
    const leakText = [
      payload.explanation,
      payload.minimalContrast ?? '',
      payload.strategy ?? '',
      payload.checkQuestion ?? '',
      payload.diagnosis?.question ?? '',
    ].join('\n');
    const zhDirectAnswer = new RegExp(
      `(?:正确答案|标准答案|答案)(?:是|为|\\s*[:：=])\\s*${escapedAnswer}(?![A-Za-z0-9_])`,
      'i',
    );
    const zhDirectChoice = new RegExp(
      `(?:应选|应该选|本题选|此题选|(?<![为什么为何怎么不要别没未不是你您若])选)\\s*[:：]?\\s*${escapedAnswer}(?![A-Za-z0-9_])`,
      'i',
    );
    const enDirectLeak = new RegExp(
      `\\b(?:(?:the\\s+)?(?:correct\\s+)?answer\\s*(?:is\\b|[:=])|(?:should\\s+)?(?:choose|select)\\b)\\s*["'\`]?${escapedAnswer}["'\`]?(?![A-Za-z0-9_])`,
      'i',
    );
    if (zhDirectAnswer.test(leakText) || zhDirectChoice.test(leakText) || enDirectLeak.test(leakText)) {
      violations.push('premature_answer_leak');
    }
  }

  if (!ctx.allowTranslation) {
    const combined = [payload.explanation, payload.minimalContrast ?? '', payload.strategy ?? ''].join('\n');
    if (containsForbiddenParagraphTranslation(combined)) {
      violations.push('forbidden_translation_in_paragraph_match');
    }
  }

  return {
    valid: violations.length === 0,
    violations,
    parsed: violations.length === 0 ? payload : undefined,
  };
}
