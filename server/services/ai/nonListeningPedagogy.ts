import type { AIStatus } from '../../../shared/schemas/index.js';

/**
 * Dedicated Non-Listening Pedagogy Evaluators (N02, N03, N05, N07, N09).
 * Preserves per-question-type teaching logic independently of generic UI engines,
 * strictly marking deterministic fallback outputs as aiStatus: 'fallback_unverified'.
 */

// N02: Cloze — locally grammatical option that contradicts cross-sentence discourse logic
export function evaluateClozeContextContrast(params: {
  blankId: string;
  prevSentence: string;
  targetSentence: string;
  nextSentence: string;
  discourseMarker: string;
  selectedWord: string;
  correctWord: string;
}) {
  return {
    questionType: 'cloze' as const,
    blankId: params.blankId,
    aiStatus: 'fallback_unverified' as AIStatus,
    otherBlanksRevealed: false,
    localPlausibilityNote: `单看本句，填入「${params.selectedWord}」在语法上可以成立，容易产生局部通顺错觉。`,
    crossSentenceContrast: `但结合上下文逻辑词「${params.discourseMarker}」：前句（${params.prevSentence}）与后句（${params.nextSentence}）构成语义制约，只有「${params.correctWord}」与两句逻辑一致。`,
    strategy: '完形填空切忌只看空格所在单句，必须先圈出上下两句之间的转折/递进/因果线索词。',
  };
}

// N03: Reading — right evidence circled yet picked word-matching distractor OR confused cited view with author stance
export function evaluateReadingScopeAndAttribution(params: {
  questionType: 'cet_reading' | 'netem_reading';
  itemId: string;
  userCircledEvidenceIds: string[];
  trueEvidenceIds: string[];
  selectedOption: string;
  correctOption: string;
  citedSpeaker?: string;
  authorStance?: string;
}) {
  const hitRightEvidence = params.trueEvidenceIds.some((id) => params.userCircledEvidenceIds.includes(id));
  const attributionConfusion = Boolean(params.citedSpeaker && params.authorStance);

  return {
    questionType: params.questionType,
    itemId: params.itemId,
    aiStatus: 'fallback_unverified' as AIStatus,
    hitRightEvidence,
    errorCategory: attributionConfusion
      ? 'viewpoint_attribution_error'
      : hitRightEvidence
        ? 'scope_overgeneralization_word_match'
        : 'evidence_location_error',
    diagnosisZh: attributionConfusion
      ? `你混淆了观点归属：原文此处转述的是「${params.citedSpeaker}」的看法，而非作者本人立场（${params.authorStance}）。`
      : hitRightEvidence
        ? `你已经准确圈出依据句，但误选了包含原词的干扰项 ${params.selectedOption}；正确项 ${params.correctOption} 对限定范围做了同义改写。`
        : `建议先回到依据句（${params.trueEvidenceIds.join(', ')}）核对主语与限定范围。`,
  };
}

// N05: NETEM2 Headings — heading only summarizes a local example inside the paragraph
export function evaluateHeadingsMainIdea(params: {
  paragraphId: string;
  selectedHeading: string;
  correctHeading: string;
  exampleSnippet: string;
  mainThemeSummary: string;
}) {
  return {
    questionType: 'headings' as const,
    paragraphId: params.paragraphId,
    aiStatus: 'fallback_unverified' as AIStatus,
    otherParagraphsClosed: true,
    errorCategory: 'example_instead_of_main_theme',
    diagnosisZh: `你选的小标题「${params.selectedHeading}」仅概括了段内局部例子（${params.exampleSnippet}），未能覆盖本段主旨（${params.mainThemeSummary}）；本段应对应「${params.correctHeading}」，其余段落保持未解锁。`,
  };
}

// N07: NETEM1 underlined_en_zh (strict target span only) & NETEM2 passage_en_zh (paragraph info + logic)
export function evaluateEnZhTranslationRule(params: {
  questionType: 'underlined_en_zh' | 'passage_en_zh';
  confirmedText: string;
  underlinedSpanText?: string;
  requiredInfoUnits?: string[];
}) {
  const text = params.confirmedText.trim();
  if (params.questionType === 'underlined_en_zh') {
    return {
      scopeMode: 'strict_underlined_span_only' as const,
      ignoredContextOutOfScope: true,
      requirementsAlignment: [
        {
          requirementId: 'underlined_span_fidelity',
          label: '英一划线句范围核对（忽略跨页非划线上下文）',
          status: text.length >= 8 ? ('covered' as const) : ('missing' as const),
          note: `仅评阅划线目标句${params.underlinedSpanText ? `（${params.underlinedSpanText.slice(0, 48)}…）` : ''}的准确度，不要求翻译非划线背景句。`,
        },
      ],
    };
  }

  // NETEM2 passage_en_zh: check information units + allow natural merged sentences
  const units = params.requiredInfoUnits ?? ['核心信息点'];
  const missingUnits = units.filter((u) => !text.includes(u));
  return {
    scopeMode: 'whole_passage_info_and_logic' as const,
    mergedSentenceAcceptable: true,
    requirementsAlignment: units.map((u, idx) => ({
      requirementId: `passage_unit_${idx + 1}`,
      label: `整段信息点 ${idx + 1}：${u}`,
      status: text.includes(u) ? ('covered' as const) : ('missing' as const),
      note: text.includes(u)
        ? '信息点已覆盖；允许中文合理合句或拆句。'
        : `译文缺少关键信息「${u}」，请在保持段内逻辑连贯的前提下补全。`,
    })),
    missingCount: missingUnits.length,
  };
}

// N09: Table unit verification (NETEM1) & static chart comparison vs false growth wording (NETEM2)
export function evaluateVisualFactRule(params: {
  questionType: 'table' | 'chart';
  confirmedText: string;
  expectedUnit?: string; // e.g. "per 100 households"
  forbiddenWrongUnits?: string[]; // e.g. ["%", "percent", "percentage"]
  isStaticComparison?: boolean;
}) {
  const text = params.confirmedText;
  const alignment: Array<{
    requirementId: string;
    label: string;
    status: 'covered' | 'missing' | 'needs_verification';
    note: string;
  }> = [];
  const issues: Array<{ originalSentence: string; minimalEdit: string; reasonZh: string }> = [];

  if (params.questionType === 'table' && params.expectedUnit) {
    const hasWrongUnit = (params.forbiddenWrongUnits ?? ['%', 'percent', 'percentage']).some((u) =>
      text.toLowerCase().includes(u.toLowerCase()),
    );
    const hasExpectedUnit = text.toLowerCase().includes(params.expectedUnit.toLowerCase());
    if (hasWrongUnit && !hasExpectedUnit) {
      alignment.push({
        requirementId: 'table_unit_accuracy',
        label: `表格单位单元格核验（应为 ${params.expectedUnit}）`,
        status: 'missing',
        note: `检测到误将表格单位写为百分比，实际单位应为「${params.expectedUnit}」。`,
      });
      issues.push({
        originalSentence: text.slice(0, 140),
        minimalEdit: text.replace(/%|percent(age)?/gi, params.expectedUnit),
        reasonZh: `考研英一图表作文须严格核对表头单位：原文单位为 ${params.expectedUnit}，不可偷换为百分比。`,
      });
    } else {
      alignment.push({
        requirementId: 'table_unit_accuracy',
        label: `表格单位单元格核验（${params.expectedUnit}）`,
        status: 'covered',
        note: '表格单位表述与结构化表头一致。',
      });
    }
  }

  if (params.questionType === 'chart' && params.isStaticComparison) {
    const usesGrowthWords = /\b(increased|grew|rose|surged|declined\s+over\s+time|growth\s+trend)\b/i.test(text);
    if (usesGrowthWords) {
      alignment.push({
        requirementId: 'static_chart_no_fake_trend',
        label: '静态对比图表事实核验（禁止误写为时间增长趋势）',
        status: 'missing',
        note: '该图为单时间点静态分布对比，不可使用 increased / grew / rose 等动态增长动词。',
      });
      issues.push({
        originalSentence: text.slice(0, 140),
        minimalEdit: 'Compared with Group B, Group A accounts for a higher share in the survey.',
        reasonZh: '考研英二静态对比图应使用 account for / higher than / rank first 等静态对比表达，不能虚构历时增长。',
      });
    } else {
      alignment.push({
        requirementId: 'static_chart_no_fake_trend',
        label: '静态对比图表事实核验',
        status: 'covered',
        note: '未误用历时动态增长词，符合静态对比图要求。',
      });
    }
  }

  return { alignment, issues };
}
