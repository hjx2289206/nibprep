/**
 * Deterministic objective grader shared by workspace actions and drills.
 * Pure functions: no model calls, no database access, no side effects.
 */

export interface ChoiceGradeResult {
  correct: boolean;
  selected: string | null;
  answerKey: string | null;
  explanationZh?: string;
}

export interface ReorderGradeResult {
  correct: boolean;
  matchedPositions: number;
  total: number;
}

export interface ClozeItemResult {
  id: string;
  correct: boolean;
  expected?: string;
}

export interface ClozeGradeResult {
  correct: boolean;
  itemResults: ClozeItemResult[];
  correctCount: number;
  total: number;
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

export function normalizeChoiceKey(raw: unknown): string | null {
  const text = normalizeText(raw);
  if (!text) return null;
  const direct = /^([A-Da-d])$/.exec(text);
  if (direct) return direct[1].toUpperCase();
  const prefixed = /^([A-Da-d])\s*[\.\)）]、:：．-]\s*\S/.exec(text);
  if (prefixed) return prefixed[1].toUpperCase();
  const leading = /^([A-Da-d])\b/.exec(text);
  return leading ? leading[1].toUpperCase() : null;
}

export function gradeChoice(input: {
  selected: unknown;
  answerKey: unknown;
  options?: Array<{ key: string; text: string }>;
  explanationZh?: unknown;
}): ChoiceGradeResult {
  const rawSelected = normalizeText(input.selected);
  const options = input.options ?? [];
  let selectedKey = normalizeChoiceKey(rawSelected);
  if (!selectedKey && rawSelected) {
    const byText = options.find((option) => normalizeText(option.text).toLowerCase() === rawSelected.toLowerCase());
    if (byText) selectedKey = byText.key.toUpperCase();
  }
  let answerKey = normalizeChoiceKey(input.answerKey);
  if (!answerKey && typeof input.answerKey === 'string') {
    const answerText = normalizeText(input.answerKey).toLowerCase();
    const byText = options.find((option) => normalizeText(option.text).toLowerCase() === answerText);
    if (byText) answerKey = byText.key.toUpperCase();
  }
  const explanationZh = normalizeText(input.explanationZh);
  return {
    correct: Boolean(selectedKey && answerKey && selectedKey === answerKey),
    selected: selectedKey,
    answerKey,
    ...(explanationZh ? { explanationZh } : {}),
  };
}

export function gradeReorder(input: { order: unknown; correctOrder: unknown }): ReorderGradeResult {
  const order = Array.isArray(input.order) ? input.order.map((item) => normalizeText(item)) : [];
  const correctOrder = Array.isArray(input.correctOrder) ? input.correctOrder.map((item) => normalizeText(item)) : [];
  if (correctOrder.length === 0 || order.length !== correctOrder.length) {
    return { correct: false, matchedPositions: 0, total: correctOrder.length };
  }
  let matched = 0;
  for (let i = 0; i < correctOrder.length; i += 1) {
    if (order[i] === correctOrder[i]) matched += 1;
  }
  return { correct: matched === correctOrder.length, matchedPositions: matched, total: correctOrder.length };
}

function normalizeClozeCompare(value: string): string {
  return value.trim().toLowerCase().replace(/[.,!?;:"']/g, '').replace(/\s+/g, ' ');
}

export function gradeCloze(input: {
  answers: unknown;
  blanks: Array<{ id: string; answer?: string | null }>;
  caseSensitive?: boolean;
}): ClozeGradeResult {
  const answers = input.answers;
  const itemResults: ClozeItemResult[] = [];
  let correctCount = 0;
  for (let index = 0; index < input.blanks.length; index += 1) {
    const blank = input.blanks[index];
    let provided: unknown;
    if (Array.isArray(answers)) provided = answers[index];
    else if (answers && typeof answers === 'object') provided = (answers as Record<string, unknown>)[blank.id];
    const expected = normalizeText(blank.answer);
    const got = normalizeText(provided);
    if (!expected) {
      itemResults.push({ id: blank.id, correct: false });
      continue;
    }
    const comparableExpected = input.caseSensitive ? expected.trim() : normalizeClozeCompare(expected);
    const comparableGot = input.caseSensitive ? got.trim() : normalizeClozeCompare(got);
    const correct = comparableGot.length > 0 && comparableGot === comparableExpected;
    if (correct) correctCount += 1;
    itemResults.push({ id: blank.id, correct, expected });
  }
  return {
    correct: itemResults.length > 0 && correctCount === itemResults.length,
    itemResults,
    correctCount,
    total: itemResults.length,
  };
}
