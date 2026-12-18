import { describe, expect, it } from 'vitest';
import {
  decodeReasoningRecord,
  encodeReasoningRecord,
  formatThinkingSummary,
  shouldEnableDeepThinking,
} from '../server/services/tutor/thinkingPolicy.js';
import { describeToolArgs } from '../server/services/tutor/toolSteps.js';
import { WORKSPACE_KINDS } from '../server/services/tutor/uiCompiler.js';
import { MAX_TOOLS_PER_TURN, SKILL_IDS, loadSkillBody, skillCatalog } from '../server/services/tutor/skills.js';
import { formatPaperItemLabel } from '../web/src/components/ai/harness.js';

describe('AI 2.0 upgrade verification', () => {
  it('honors explicit thinkingMode off/auto/deep', () => {
    // off forces disabled even for complex diagnostic queries
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '请综合分析我这篇作文的语法问题并逐句批改',
        skillId: 'writing/essay-and-translation',
        thinkingMode: 'off',
      }),
    ).toBe(false);

    // deep forces enabled even for short everyday queries on opencode-go
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '你好',
        thinkingMode: 'deep',
      }),
    ).toBe(true);

    // auto falls back to heuristic
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '你好',
        thinkingMode: 'auto',
      }),
    ).toBe(false);
    expect(
      shouldEnableDeepThinking({
        provider: 'opencode-go',
        message: '帮我看看作文',
        skillId: 'writing/essay-and-translation',
        thinkingMode: 'auto',
      }),
    ).toBe(true);
  });

  it('encodes/decodes safe reasoning records while rejecting unguarded legacy raw strings', () => {
    const summary = formatThinkingSummary(4200);
    const encoded = encodeReasoningRecord(
      summary,
      '先定位第 3 段依据句，再对比选项 D。sk-secret1234567890 应该被脱敏。',
    );
    expect(encoded).toBeTruthy();
    const decoded = decodeReasoningRecord(encoded);
    expect(decoded.summary).toBe('已深度思考 4.2s');
    expect(decoded.content).toContain('先定位第 3 段依据句');
    expect(decoded.content).not.toContain('sk-secret1234567890');
    expect(decoded.content).toContain('[已脱敏]');

    // Legacy raw string without verified summary header must be rejected
    expect(decodeReasoningRecord('Raw leaked CoT without safe header')).toEqual({
      summary: null,
      content: null,
    });

    // Summary-only (locked item) round-trips without reasoning body
    const lockedOnly = decodeReasoningRecord(encodeReasoningRecord(summary, null));
    expect(lockedOnly).toEqual({ summary: '已深度思考 4.2s', content: null });
  });

  it('keeps toolSteps WORKSPACE_KINDS aligned with all 7 compiler workspace kinds', () => {
    for (const kind of WORKSPACE_KINDS) {
      const summary = describeToolArgs('workspace_compose', { kind });
      expect(summary).toContain(kind);
    }
  });

  it('loads all 8 skills including writing/essay-and-translation and reading/word-bank within tool cap', () => {
    const catalog = skillCatalog();
    expect(catalog.map((s) => s.skillId)).toEqual([...SKILL_IDS]);
    expect(catalog).toHaveLength(8);
    expect(catalog.some((s) => s.skillId === 'writing/essay-and-translation')).toBe(true);
    expect(catalog.some((s) => s.skillId === 'reading/word-bank')).toBe(true);
    expect(loadSkillBody('writing/essay-and-translation')).toContain('四级写作与汉译英');
    expect(loadSkillBody('reading/word-bank')).toContain('选词填空');
    expect(MAX_TOOLS_PER_TURN).toBe(10);
  });

  it('formats internal paper/item IDs into clean learner-facing labels', () => {
    expect(formatPaperItemLabel('CET4-2025-12-1-48')).toBe('2025年12月第1套 · 第48题');
    expect(formatPaperItemLabel('CET4-2025-06-2-0W')).toBe('2025年6月第2套 · 写作');
    expect(formatPaperItemLabel('CET4-2025-06-2-0T')).toBe('2025年6月第2套 · 翻译');
    expect(formatPaperItemLabel('CET4-2025-12-1')).toBe('2025年12月第1套');
  });
});
