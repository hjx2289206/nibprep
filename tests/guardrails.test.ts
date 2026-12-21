import { describe, expect, it } from 'vitest';
import { validateTutorOutput } from '../server/services/ai/guardrails.js';

function makePayload(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    evidenceIds: ['ev-1'],
    explanation: '请先定位题干关键词所在的段落并比对同义替换。',
    ...overrides,
  });
}

describe('AI tutor guardrails (R08 premature answer leak & regex safety)', () => {
  const baseCtx = {
    questionType: 'cet_reading' as const,
    allowTranslation: true,
    allowedEvidenceIds: ['ev-1'],
    groundTruthAnswer: 'A',
    isAnswerUnlocked: false,
    mode: 'practice' as const,
  };

  it.each([
    '正确答案是 A，因为原文提到...',
    '答案是 A',
    '答案：A',
    '本题选 A',
    'Choose A for this question.',
    'The answer is A.',
    'Answer:A',
  ])('blocks premature answer leak in explanation: %s', (explanation) => {
    const res = validateTutorOutput(makePayload({ explanation }), baseCtx);
    expect(res.valid).toBe(false);
    expect(res.violations).toContain('premature_answer_leak');
  });

  it('catches leaks in secondary fields (strategy / minimalContrast)', () => {
    const res = validateTutorOutput(
      makePayload({ strategy: '直接排除干扰项，答案：A' }),
      baseCtx,
    );
    expect(res.valid).toBe(false);
    expect(res.violations).toContain('premature_answer_leak');
  });

  it('does not falsely flag Socratic probes asking why the student picked an option', () => {
    const res = validateTutorOutput(
      makePayload({
        explanation: '你为什么选 A？可以先回到第 2 段再核对主语。',
        checkQuestion: '你选 A 的依据是哪一句？',
      }),
      baseCtx,
    );
    expect(res.valid).toBe(true);
    expect(res.violations).toEqual([]);
  });

  it('safely escapes regex metacharacters in groundTruthAnswer', () => {
    const res = validateTutorOutput(
      makePayload({ explanation: '先分析词根与语境。' }),
      { ...baseCtx, groundTruthAnswer: '(a+b)?[test].*' },
    );
    expect(res.valid).toBe(true);
  });
});
