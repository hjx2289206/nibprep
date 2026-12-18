import { z } from 'zod';

/**
 * Shared AI contracts (R11):
 * 1) Legacy teaching card normalizers (single source for server + web).
 * 2) InkUiDocument v1 declarative UI protocol, whitelist component catalog and
 *    deterministic sanitization.
 */

// ---------------------------------------------------------------------------
// Legacy teaching card models (previously duplicated in cardModel.ts / drills.ts)
// ---------------------------------------------------------------------------

export const AI_CARD_TYPES = [
  'evidence_contrast',
  'paraphrase_contrast',
  'vocab_matrix',
  'mini_drill',
  'audio_loop',
  'writing_diff',
  'skill_trend',
  'study_plan_draft',
] as const;

export type AiCardType = (typeof AI_CARD_TYPES)[number];

export interface AiCard {
  type: AiCardType;
  props: Record<string, unknown>;
}

export interface AiTeachingCardLike {
  type: string;
  props: Record<string, unknown>;
}

export interface MiniDrillOption {
  key: 'A' | 'B' | 'C' | 'D';
  text: string;
}

export interface MiniDrillItem {
  prompt: string;
  options: MiniDrillOption[];
  answerKey: 'A' | 'B' | 'C' | 'D';
  explanationZh?: string;
  tip?: string;
}

export interface MiniDrillModel {
  kind: 'mini_drill';
  title?: string;
  instructions?: string;
  origin: 'ai_generated' | 'deterministic_review';
  sourceNote?: string;
  items: MiniDrillItem[];
}

export interface VocabMatrixEntry {
  term: string;
  phonetic?: string;
  pos?: string;
  meaningZh?: string;
  contrastZh?: string;
  example?: string;
}

export interface VocabMatrixModel {
  kind: 'vocab_matrix';
  title?: string;
  note?: string;
  entries: VocabMatrixEntry[];
}

export interface WritingDiffItem {
  original: string;
  improved: string;
  minimalEdit?: string;
  reasonZh?: string;
}

export interface WritingDiffModel {
  kind: 'writing_diff';
  title?: string;
  task?: string;
  note?: string;
  items: WritingDiffItem[];
}

export interface StudyPlanTaskModel {
  title: string;
  estimatedMinutes?: number;
  actions: string[];
  successCriteria?: string;
  availabilityNote?: string;
}

export interface StudyPlanModel {
  kind: 'study_plan_draft';
  title?: string;
  goalSummary?: string;
  budgetMinutes?: number;
  applied: boolean;
  note?: string;
  tasks: StudyPlanTaskModel[];
}

export interface EvidenceContrastItemModel {
  quote?: string;
  evidence?: string;
  phrase?: string;
  equivalent?: string;
  optionKey?: string;
  optionText?: string;
  note?: string;
  reasonZh?: string;
}

export interface EvidenceContrastModel {
  kind: 'evidence_contrast';
  title?: string;
  summary?: string;
  items: EvidenceContrastItemModel[];
}

export interface ParaphraseItemModel {
  phrase: string;
  equivalent: string;
  note?: string;
}

export interface ParaphraseContrastModel {
  kind: 'paraphrase_contrast';
  title?: string;
  note?: string;
  items: ParaphraseItemModel[];
}

export interface AudioLoopModel {
  kind: 'audio_loop';
  title?: string;
  quote?: string;
  note?: string;
}

export interface SkillTrendItemModel {
  label: string;
  value?: string | number;
  note?: string;
}

export interface SkillTrendModel {
  kind: 'skill_trend';
  title?: string;
  summary?: string;
  items: SkillTrendItemModel[];
}

export type CardModel =
  | MiniDrillModel
  | VocabMatrixModel
  | WritingDiffModel
  | StudyPlanModel
  | EvidenceContrastModel
  | ParaphraseContrastModel
  | AudioLoopModel
  | SkillTrendModel;

const OPTION_KEYS = ['A', 'B', 'C', 'D'] as const;
type OptionKey = (typeof OPTION_KEYS)[number];
const OPTION_KEY_SET = new Set<string>(OPTION_KEYS);

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function cleanText(value: unknown, max = 1200): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).slice(0, max);
  return undefined;
}

export function pickText(obj: Record<string, unknown>, keys: readonly string[], max = 1200): string | undefined {
  for (const key of keys) {
    const text = cleanText(obj[key], max);
    if (text) return text;
  }
  return undefined;
}

export function pickValue(obj: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

export function onlyDefined(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function cleanInt(value: unknown, min: number, max: number): number | undefined {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(num)) return undefined;
  const rounded = Math.round(num);
  return rounded >= min && rounded <= max ? rounded : undefined;
}

function parseOptionString(value: string): { key?: string; text: string } {
  const trimmed = value.trim();
  const match = /^([A-Da-d])\s*[\.\)）]、:：．-]\s*(.+)$/s.exec(trimmed);
  if (match) return { key: match[1].toUpperCase(), text: match[2].trim() };
  return { text: trimmed };
}

export function normalizeOptions(raw: unknown): Array<{ key: OptionKey; text: string }> | null {
  const out: Array<{ key: OptionKey; text: string }> = [];
  const used = new Set<OptionKey>();
  let autoIndex = 0;
  const nextAutoKey = (): OptionKey | null => {
    while (autoIndex < OPTION_KEYS.length && used.has(OPTION_KEYS[autoIndex])) autoIndex++;
    if (autoIndex >= OPTION_KEYS.length) return null;
    return OPTION_KEYS[autoIndex++];
  };
  const push = (rawKey: string | undefined, rawText: unknown): boolean => {
    const text = cleanText(rawText, 500);
    if (!text) return false;
    let key: OptionKey | null = null;
    if (rawKey !== undefined) {
      const upper = rawKey.trim().toUpperCase();
      if (upper) {
        if (!OPTION_KEY_SET.has(upper)) return false;
        key = upper as OptionKey;
      }
    }
    if (!key) key = nextAutoKey();
    if (!key || used.has(key) || out.length >= 4) return false;
    used.add(key);
    out.push({ key, text });
    return true;
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') {
        const parsed = parseOptionString(entry);
        if (!parsed.text) continue;
        if (!push(parsed.key, parsed.text)) return null;
      } else {
        const obj = asRecord(entry);
        if (!obj) return null;
        const rawKeyValue = pickValue(obj, ['key', 'optionKey', 'id']);
        const rawKey =
          typeof rawKeyValue === 'string' && /^[A-Da-d]$/.test(rawKeyValue.trim())
            ? rawKeyValue.trim()
            : undefined;
        if (!push(rawKey, pickValue(obj, ['text', 'label', 'content', 'option', 'value']))) return null;
      }
    }
  } else {
    const obj = asRecord(raw);
    if (!obj) return null;
    for (const [key, value] of Object.entries(obj)) {
      if (!/^[A-Da-d]$/.test(key)) return null;
      const text = typeof value === 'string' ? value : pickValue(asRecord(value) ?? {}, ['text', 'label', 'content']);
      if (!push(key, text)) return null;
    }
  }
  if (out.length < 2 || out.length > 4) return null;
  return out.sort((a, b) => OPTION_KEYS.indexOf(a.key) - OPTION_KEYS.indexOf(b.key));
}

export function normalizeAnswerKey(raw: unknown, options: Array<{ key: OptionKey; text: string }>): OptionKey | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^[A-Da-d]$/.test(trimmed)) {
      const key = trimmed.toUpperCase() as OptionKey;
      return options.some((option) => option.key === key) ? key : null;
    }
    const parsed = parseOptionString(trimmed);
    if (parsed.key && options.some((option) => option.key === parsed.key)) return parsed.key as OptionKey;
    const byText = options.find((option) => option.text.toLowerCase() === trimmed.toLowerCase());
    if (byText) return byText.key;
    const atStart = /^([A-Da-d])\b/.exec(trimmed);
    if (atStart) {
      const key = atStart[1].toUpperCase() as OptionKey;
      if (options.some((option) => option.key === key)) return key;
    }
    return null;
  }
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw < options.length) {
    return options[raw].key;
  }
  return null;
}

const PLAN_ACTION_LABELS: Record<string, string> = {
  blind_attempt: '先独立作答，不借助提示',
  review_evidence: '回原文核对证据句',
  verify_new_material: '在新材料中独立验证',
  snippet_replay_no_subtitles: '关闭字幕，原速局部回听',
  blind_new_conversation: '盲听一段新对话',
  confirm_verb_recognition: '确认改口动词与最终信息',
  blind_segment: '盲听该听力片段',
  compare_initial_vs_final: '对比初始与最终安排',
};

export function humanizePlanAction(action: string): string | undefined {
  const trimmed = action.trim();
  if (!trimmed) return undefined;
  const mapped = PLAN_ACTION_LABELS[trimmed.toLowerCase()];
  if (mapped) return mapped;
  if (/^[a-z][a-z0-9_.-]*$/.test(trimmed)) return undefined;
  return trimmed;
}

// ---------- Canonical whitelist schemas (strict) ----------

const ShortText = (max: number) => z.string().trim().min(1).max(max);
const OptionKeySchema = z.enum(['A', 'B', 'C', 'D']);

const MiniDrillOptionSchema = z.object({ key: OptionKeySchema, text: ShortText(500) }).strict();
const MiniDrillItemSchema = z
  .object({
    prompt: ShortText(1200),
    options: z.array(MiniDrillOptionSchema).min(2).max(4),
    answerKey: OptionKeySchema,
    explanationZh: ShortText(2000).optional(),
    tip: ShortText(400).optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    const keys = item.options.map((option) => option.key);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate option key', path: ['options'] });
    }
    if (!keys.includes(item.answerKey)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'answerKey not in options', path: ['answerKey'] });
    }
  });

const MiniDrillPropsSchema = z
  .object({
    title: ShortText(120).optional(),
    instructions: ShortText(400).optional(),
    origin: z.enum(['ai_generated', 'deterministic_review']).optional(),
    sourceNote: ShortText(400).optional(),
    items: z.array(MiniDrillItemSchema).min(1).max(5),
  })
  .strict();

const VocabEntrySchema = z
  .object({
    term: ShortText(120),
    phonetic: ShortText(120).optional(),
    pos: ShortText(40).optional(),
    meaningZh: ShortText(600).optional(),
    contrastZh: ShortText(800).optional(),
    example: ShortText(1000).optional(),
  })
  .strict();
const VocabMatrixPropsSchema = z
  .object({
    title: ShortText(120).optional(),
    note: ShortText(600).optional(),
    entries: z.array(VocabEntrySchema).min(1).max(12),
  })
  .strict();

const WritingDiffItemSchema = z
  .object({
    original: ShortText(1200),
    improved: ShortText(1200),
    minimalEdit: ShortText(800).optional(),
    reasonZh: ShortText(1000).optional(),
  })
  .strict();
const WritingDiffPropsSchema = z
  .object({
    title: ShortText(120).optional(),
    task: ShortText(600).optional(),
    note: ShortText(600).optional(),
    items: z.array(WritingDiffItemSchema).min(1).max(8),
  })
  .strict();

const StudyPlanTaskSchema = z
  .object({
    title: ShortText(200),
    estimatedMinutes: z.number().int().min(1).max(240).optional(),
    actions: z.array(ShortText(400)).max(6).optional(),
    successCriteria: ShortText(500).optional(),
    availabilityNote: ShortText(500).optional(),
  })
  .strict();
const StudyPlanDraftPropsSchema = z
  .object({
    title: ShortText(120).optional(),
    goalSummary: ShortText(700).optional(),
    budgetMinutes: z.number().int().min(5).max(120).optional(),
    applied: z.boolean().optional(),
    note: ShortText(500).optional(),
    tasks: z.array(StudyPlanTaskSchema).min(1).max(8),
  })
  .strict();

const EvidenceContrastItemSchema = z
  .object({
    quote: ShortText(800).optional(),
    evidence: ShortText(800).optional(),
    phrase: ShortText(300).optional(),
    equivalent: ShortText(300).optional(),
    optionKey: OptionKeySchema.optional(),
    optionText: ShortText(800).optional(),
    note: ShortText(800).optional(),
    reasonZh: ShortText(800).optional(),
  })
  .strict();
const EvidenceContrastPropsSchema = z
  .object({
    title: ShortText(120).optional(),
    summary: ShortText(700).optional(),
    items: z.array(EvidenceContrastItemSchema).min(1).max(12),
  })
  .strict();

const ParaphraseContrastItemSchema = z
  .object({
    phrase: ShortText(300),
    equivalent: ShortText(300),
    note: ShortText(600).optional(),
  })
  .strict();
const ParaphraseContrastPropsSchema = z
  .object({
    title: ShortText(120).optional(),
    note: ShortText(600).optional(),
    items: z.array(ParaphraseContrastItemSchema).min(1).max(12),
  })
  .strict();

const AudioLoopPropsSchema = z
  .object({
    title: ShortText(120).optional(),
    quote: ShortText(800).optional(),
    note: ShortText(500).optional(),
  })
  .strict();

const SkillTrendItemSchema = z
  .object({
    label: ShortText(120),
    value: z.union([ShortText(80), z.number().finite()]).optional(),
    note: ShortText(300).optional(),
  })
  .strict();
const SkillTrendPropsSchema = z
  .object({
    title: ShortText(120).optional(),
    summary: ShortText(700).optional(),
    items: z.array(SkillTrendItemSchema).min(1).max(12),
  })
  .strict();

// ---------- Canonical normalizers (server) ----------

function normalizeMiniDrillItems(rawItems: unknown[], max = 5): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const rawItem of rawItems) {
    if (out.length >= max) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const prompt = pickText(obj, ['prompt', 'question', 'stem'], 1200);
    if (!prompt) continue;
    const options = normalizeOptions(pickValue(obj, ['options', 'choices', 'answers']));
    if (!options) continue;
    const answerKey = normalizeAnswerKey(
      pickValue(obj, ['answerKey', 'answer', 'correct', 'correctKey', 'correctOption', 'correctAnswer']),
      options,
    );
    if (!answerKey) continue;
    out.push(
      onlyDefined({
        prompt,
        options,
        answerKey,
        explanationZh: pickText(obj, ['explanationZh', 'explanation', 'analysisZh', 'reasonZh'], 2000),
        tip: pickText(obj, ['tip', 'hint', 'note'], 400),
      }),
    );
  }
  return out;
}

function normalizeMiniDrillProps(
  raw: Record<string, unknown>,
  originOverride?: 'ai_generated' | 'deterministic_review',
): Record<string, unknown> | null {
  const rawListRaw = pickValue(raw, ['items', 'questions', 'drills']);
  let rawItems: unknown[] = [];
  if (Array.isArray(rawListRaw)) rawItems = rawListRaw;
  else if (rawListRaw === undefined && (raw.prompt !== undefined || raw.question !== undefined || raw.stem !== undefined)) {
    rawItems = [raw];
  }
  const items = normalizeMiniDrillItems(rawItems, 5);
  if (items.length === 0) return null;
  const originRaw = raw.origin === 'deterministic_review' ? 'deterministic_review' : raw.origin === 'ai_generated' ? 'ai_generated' : undefined;
  const origin = originOverride ?? originRaw ?? 'ai_generated';
  const parsed = MiniDrillPropsSchema.safeParse(
    onlyDefined({
      title: pickText(raw, ['title', 'heading'], 120),
      instructions: pickText(raw, ['instructions', 'note', 'tip'], 400),
      origin,
      sourceNote: pickText(raw, ['sourceNote', 'source'], 400),
      items,
    }),
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

function normalizeVocabMatrixProps(raw: Record<string, unknown>): Record<string, unknown> | null {
  const rawListRaw = pickValue(raw, ['entries', 'words', 'items']);
  let rawEntries: unknown[] = [];
  if (Array.isArray(rawListRaw)) rawEntries = rawListRaw;
  else if (rawListRaw === undefined && (raw.term !== undefined || raw.word !== undefined || raw.phrase !== undefined || raw.lemma !== undefined)) {
    rawEntries = [raw];
  }
  const entries: Array<Record<string, unknown>> = [];
  for (const rawEntry of rawEntries) {
    if (entries.length >= 12) break;
    const obj = asRecord(rawEntry);
    if (!obj) continue;
    const term = pickText(obj, ['term', 'word', 'phrase', 'lemma', 'original'], 120);
    if (!term) continue;
    const entry = onlyDefined({
      term,
      phonetic: pickText(obj, ['phonetic', 'ipa'], 120),
      pos: pickText(obj, ['pos'], 40),
      meaningZh: pickText(obj, ['meaningZh', 'meaning', 'definitionZh', 'definition', 'translationZh'], 600),
      contrastZh: pickText(obj, ['contrastZh', 'contrast', 'differenceZh', 'usage', 'equivalent', 'reasonZh', 'explanationZh', 'note'], 800),
      example: pickText(obj, ['example', 'exampleSentence', 'sentence', 'context'], 1000),
    });
    if (!entry.meaningZh && !entry.contrastZh && !entry.example) continue;
    entries.push(entry);
  }
  if (entries.length === 0) return null;
  const parsed = VocabMatrixPropsSchema.safeParse(
    onlyDefined({
      title: pickText(raw, ['title', 'heading'], 120),
      note: pickText(raw, ['note', 'tip', 'summary'], 600),
      entries,
    }),
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

function normalizeWritingDiffProps(raw: Record<string, unknown>): Record<string, unknown> | null {
  const rawListRaw = pickValue(raw, ['items', 'entries', 'diffs']);
  let rawItems: unknown[] = [];
  if (Array.isArray(rawListRaw) && rawListRaw.length > 0) rawItems = rawListRaw;
  else if (raw.original !== undefined || raw.originalSentence !== undefined || raw.before !== undefined || raw.improved !== undefined || raw.revised !== undefined || raw.after !== undefined) {
    rawItems = [raw];
  }
  const items: Array<Record<string, unknown>> = [];
  for (const rawItem of rawItems) {
    if (items.length >= 8) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const original = pickText(obj, ['original', 'originalSentence', 'before', 'draft'], 1200);
    const improved = pickText(obj, ['improved', 'revised', 'after', 'final'], 1200);
    if (!original || !improved) continue;
    items.push(
      onlyDefined({
        original,
        improved,
        minimalEdit: pickText(obj, ['minimalEdit', 'edit', 'change'], 800),
        reasonZh: pickText(obj, ['reasonZh', 'reason', 'note', 'explanationZh'], 1000),
      }),
    );
  }
  if (items.length === 0) return null;
  const parsed = WritingDiffPropsSchema.safeParse(
    onlyDefined({
      title: pickText(raw, ['title', 'heading'], 120),
      task: pickText(raw, ['task', 'prompt', 'question'], 600),
      note: pickText(raw, ['note', 'tip'], 600),
      items,
    }),
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

function normalizeStudyPlanProps(raw: Record<string, unknown>): Record<string, unknown> | null {
  const rawListRaw = pickValue(raw, ['tasks', 'steps', 'items']);
  if (!Array.isArray(rawListRaw)) return null;
  const tasks: Array<Record<string, unknown>> = [];
  for (const rawTask of rawListRaw) {
    if (tasks.length >= 8) break;
    if (typeof rawTask === 'string') {
      const title = cleanText(rawTask, 200);
      if (title) tasks.push({ title });
      continue;
    }
    const obj = asRecord(rawTask);
    if (!obj) continue;
    const title = pickText(obj, ['title', 'name', 'task'], 200);
    if (!title) continue;
    const rawActions = pickValue(obj, ['actions', 'steps']);
    let actions: string[] | undefined;
    if (Array.isArray(rawActions)) {
      actions = rawActions
        .map((a) => (typeof a === 'string' ? cleanText(a, 400) : typeof a === 'object' && a ? pickText(a as Record<string, unknown>, ['text', 'title', 'action'], 400) : undefined))
        .filter((a): a is string => Boolean(a))
        .slice(0, 6);
    } else if (typeof rawActions === 'string') {
      const single = cleanText(rawActions, 400);
      actions = single ? [single] : undefined;
    }
    tasks.push(
      onlyDefined({
        title,
        estimatedMinutes: cleanInt(pickValue(obj, ['estimatedMinutes', 'minutes', 'durationMinutes']), 1, 240),
        actions: actions && actions.length > 0 ? actions : undefined,
        successCriteria: pickText(obj, ['successCriteria', 'criteria'], 500),
        availabilityNote: pickText(obj, ['availabilityNote', 'availability'], 500),
      }),
    );
  }
  if (tasks.length === 0) return null;
  const parsed = StudyPlanDraftPropsSchema.safeParse(
    onlyDefined({
      title: pickText(raw, ['title', 'heading'], 120),
      goalSummary: pickText(raw, ['goalSummary', 'goal', 'summary', 'strategy'], 700),
      budgetMinutes: cleanInt(pickValue(raw, ['budgetMinutes', 'minutes']), 5, 120),
      applied: typeof raw.applied === 'boolean' ? raw.applied : undefined,
      note: pickText(raw, ['note', 'tip'], 500),
      tasks,
    }),
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

function normalizeEvidenceContrastProps(raw: Record<string, unknown>): Record<string, unknown> | null {
  const rawListRaw = pickValue(raw, ['items', 'entries', 'contrasts']);
  let rawItems: unknown[] = [];
  if (Array.isArray(rawListRaw) && rawListRaw.length > 0) rawItems = rawListRaw;
  else if (raw.quote !== undefined || raw.evidence !== undefined || raw.optionText !== undefined) rawItems = [raw];
  const items: Array<Record<string, unknown>> = [];
  for (const rawItem of rawItems) {
    if (items.length >= 12) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const rawKey = pickText(obj, ['optionKey'], 4);
    const optionKey = rawKey && /^[A-Da-d]$/.test(rawKey) ? rawKey.toUpperCase() : undefined;
    const item = onlyDefined({
      quote: pickText(obj, ['quote', 'original', 'excerpt'], 800),
      evidence: pickText(obj, ['evidence', 'evidenceZh', 'source'], 800),
      phrase: pickText(obj, ['phrase'], 300),
      equivalent: pickText(obj, ['equivalent'], 300),
      optionKey,
      optionText: pickText(obj, ['optionText', 'option', 'optionZh'], 800),
      note: pickText(obj, ['note', 'tip'], 800),
      reasonZh: pickText(obj, ['reasonZh', 'reason', 'analysisZh'], 800),
    });
    if (Object.keys(item).length === 0) continue;
    items.push(item);
  }
  if (items.length === 0) return null;
  const parsed = EvidenceContrastPropsSchema.safeParse(
    onlyDefined({
      title: pickText(raw, ['title', 'heading'], 120),
      summary: pickText(raw, ['summary', 'note', 'tip'], 700),
      items,
    }),
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

function normalizeParaphraseContrastProps(raw: Record<string, unknown>): Record<string, unknown> | null {
  const rawListRaw = pickValue(raw, ['items', 'entries', 'contrasts']);
  let rawItems: unknown[] = [];
  if (Array.isArray(rawListRaw) && rawListRaw.length > 0) rawItems = rawListRaw;
  else if (raw.phrase !== undefined || raw.equivalent !== undefined || raw.original !== undefined || raw.improved !== undefined) rawItems = [raw];
  const items: Array<Record<string, unknown>> = [];
  for (const rawItem of rawItems) {
    if (items.length >= 12) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const phrase = pickText(obj, ['phrase', 'original', 'originalSentence', 'source'], 300);
    const equivalent = pickText(obj, ['equivalent', 'paraphrase', 'replacement', 'improved', 'revised', 'target'], 300);
    if (!phrase || !equivalent) continue;
    items.push(
      onlyDefined({
        phrase,
        equivalent,
        note: pickText(obj, ['note', 'reasonZh', 'reason', 'explanationZh'], 600),
      }),
    );
  }
  if (items.length === 0) return null;
  const parsed = ParaphraseContrastPropsSchema.safeParse(
    onlyDefined({
      title: pickText(raw, ['title', 'heading'], 120),
      note: pickText(raw, ['note', 'tip', 'summary'], 600),
      items,
    }),
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

function normalizeAudioLoopProps(raw: Record<string, unknown>): Record<string, unknown> | null {
  const parsed = AudioLoopPropsSchema.safeParse(
    onlyDefined({
      title: pickText(raw, ['title', 'heading'], 120),
      quote: pickText(raw, ['quote', 'text', 'sentence'], 800),
      note: pickText(raw, ['note', 'tip'], 500),
    }),
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

function normalizeSkillTrendProps(raw: Record<string, unknown>): Record<string, unknown> | null {
  const rawListRaw = pickValue(raw, ['items', 'entries', 'trend']);
  if (!Array.isArray(rawListRaw)) return null;
  const items: Array<Record<string, unknown>> = [];
  for (const rawItem of rawListRaw) {
    if (items.length >= 12) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const label = pickText(obj, ['label', 'name', 'date'], 120);
    if (!label) continue;
    const rawValue = pickValue(obj, ['value', 'score', 'rate']);
    const value = typeof rawValue === 'number' && Number.isFinite(rawValue) ? rawValue : cleanText(rawValue, 80);
    items.push(onlyDefined({ label, value, note: pickText(obj, ['note', 'tip'], 300) }));
  }
  if (items.length === 0) return null;
  const parsed = SkillTrendPropsSchema.safeParse(
    onlyDefined({
      title: pickText(raw, ['title', 'heading'], 120),
      summary: pickText(raw, ['summary', 'note', 'tip'], 700),
      items,
    }),
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

function sanitizeCardPropsInternal(
  type: string,
  raw: unknown,
  originOverride?: 'ai_generated' | 'deterministic_review',
): Record<string, unknown> | null {
  if (!(AI_CARD_TYPES as readonly string[]).includes(type)) return null;
  const obj = asRecord(raw);
  if (!obj) return null;
  switch (type as AiCardType) {
    case 'mini_drill':
      return normalizeMiniDrillProps(obj, originOverride);
    case 'vocab_matrix':
      return normalizeVocabMatrixProps(obj);
    case 'writing_diff':
      return normalizeWritingDiffProps(obj);
    case 'study_plan_draft':
      return normalizeStudyPlanProps(obj);
    case 'evidence_contrast':
      return normalizeEvidenceContrastProps(obj);
    case 'paraphrase_contrast':
      return normalizeParaphraseContrastProps(obj);
    case 'audio_loop':
      return normalizeAudioLoopProps(obj);
    case 'skill_trend':
      return normalizeSkillTrendProps(obj);
    default:
      return null;
  }
}

/**
 * Whitelist-only projection for AI teaching cards. Unknown/technical keys are
 * always dropped; malformed or empty cards return null rather than raw JSON.
 */
export function sanitizeAiCardProps(
  type: string,
  raw: unknown,
  originOverride?: 'ai_generated' | 'deterministic_review',
): Record<string, unknown> | null {
  return sanitizeCardPropsInternal(type, raw, originOverride);
}

export function normalizeAiCard(raw: unknown): AiCard | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (!(AI_CARD_TYPES as readonly string[]).includes(type)) return null;
  const props = sanitizeCardPropsInternal(type, obj.props);
  if (!props) return null;
  return { type: type as AiCardType, props };
}

// ---------- View model normalizers (web, backward compatible) ----------

function parseViewMiniDrill(props: Record<string, unknown>): MiniDrillModel | null {
  const rawList = pickValue(props, ['items', 'questions', 'drills']);
  let rawItems: unknown[];
  if (Array.isArray(rawList)) rawItems = rawList;
  else if (rawList === undefined && (props.prompt !== undefined || props.question !== undefined || props.stem !== undefined)) rawItems = [props];
  else rawItems = [];
  const items: MiniDrillItem[] = [];
  for (const rawItem of rawItems) {
    if (items.length >= 5) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const prompt = pickText(obj, ['prompt', 'question', 'stem'], 1200);
    if (!prompt) continue;
    const options = normalizeOptions(pickValue(obj, ['options', 'choices', 'answers']));
    if (!options) continue;
    const answerKey = normalizeAnswerKey(
      pickValue(obj, ['answerKey', 'answer', 'correct', 'correctKey', 'correctOption', 'correctAnswer']),
      options,
    );
    if (!answerKey) continue;
    items.push({
      prompt,
      options,
      answerKey,
      explanationZh: pickText(obj, ['explanationZh', 'explanation', 'analysisZh', 'reasonZh'], 2000),
      tip: pickText(obj, ['tip', 'hint', 'note'], 400),
    });
  }
  if (items.length === 0) return null;
  return {
    kind: 'mini_drill',
    title: pickText(props, ['title', 'heading'], 120),
    instructions: pickText(props, ['instructions', 'note', 'tip'], 400),
    origin: props.origin === 'deterministic_review' ? 'deterministic_review' : 'ai_generated',
    sourceNote: pickText(props, ['sourceNote', 'source'], 400),
    items,
  };
}

function parseViewVocabMatrix(props: Record<string, unknown>): VocabMatrixModel | null {
  const rawList = pickValue(props, ['entries', 'words', 'items']);
  let rawEntries: unknown[];
  if (Array.isArray(rawList)) rawEntries = rawList;
  else if (rawList === undefined && (props.term !== undefined || props.word !== undefined || props.phrase !== undefined || props.lemma !== undefined)) rawEntries = [props];
  else rawEntries = [];
  const entries: VocabMatrixEntry[] = [];
  for (const rawEntry of rawEntries) {
    if (entries.length >= 12) break;
    if (typeof rawEntry === 'string') {
      const term = cleanText(rawEntry, 120);
      if (term) entries.push({ term });
      continue;
    }
    const obj = asRecord(rawEntry);
    if (!obj) continue;
    const term = pickText(obj, ['term', 'word', 'phrase', 'lemma', 'original'], 120);
    if (!term) continue;
    const meaningZh = pickText(obj, ['meaningZh', 'meaning', 'definitionZh', 'definition', 'translationZh'], 600);
    const contrastZh = pickText(
      obj,
      ['contrastZh', 'contrast', 'differenceZh', 'usage', 'equivalent', 'reasonZh', 'explanationZh', 'note'],
      800,
    );
    const example = pickText(obj, ['example', 'exampleSentence', 'sentence', 'context'], 1000);
    if (!meaningZh && !contrastZh && !example) continue;
    entries.push({
      term,
      phonetic: pickText(obj, ['phonetic', 'ipa'], 120),
      pos: pickText(obj, ['pos'], 40),
      meaningZh,
      contrastZh,
      example,
    });
  }
  if (entries.length === 0) return null;
  return {
    kind: 'vocab_matrix',
    title: pickText(props, ['title', 'heading'], 120),
    note: pickText(props, ['note', 'tip', 'summary'], 600),
    entries,
  };
}

function parseViewWritingDiff(props: Record<string, unknown>): WritingDiffModel | null {
  const rawList = pickValue(props, ['items', 'entries', 'diffs']);
  let rawItems: unknown[];
  if (Array.isArray(rawList) && rawList.length > 0) rawItems = rawList;
  else if (
    props.original !== undefined ||
    props.originalSentence !== undefined ||
    props.before !== undefined ||
    props.improved !== undefined ||
    props.revised !== undefined ||
    props.after !== undefined
  ) {
    rawItems = [props];
  } else rawItems = [];
  const items: WritingDiffItem[] = [];
  for (const rawItem of rawItems) {
    if (items.length >= 8) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const original = pickText(obj, ['original', 'originalSentence', 'before', 'draft'], 1200);
    const improved = pickText(obj, ['improved', 'revised', 'after', 'final'], 1200);
    if (!original || !improved) continue;
    items.push({
      original,
      improved,
      minimalEdit: pickText(obj, ['minimalEdit', 'edit', 'change'], 800),
      reasonZh: pickText(obj, ['reasonZh', 'reason', 'note', 'explanationZh'], 1000),
    });
  }
  if (items.length === 0) return null;
  return {
    kind: 'writing_diff',
    title: pickText(props, ['title', 'heading'], 120),
    task: pickText(props, ['task', 'prompt', 'question'], 600),
    note: pickText(props, ['note', 'tip'], 600),
    items,
  };
}

function parseViewStudyPlan(props: Record<string, unknown>): StudyPlanModel | null {
  const rawList = pickValue(props, ['tasks', 'steps', 'items']);
  const tasks: StudyPlanTaskModel[] = [];
  if (Array.isArray(rawList)) {
    for (const rawTask of rawList) {
      if (tasks.length >= 8) break;
      if (typeof rawTask === 'string') {
        const title = cleanText(rawTask, 200);
        if (title) tasks.push({ title, actions: [] });
        continue;
      }
      const obj = asRecord(rawTask);
      if (!obj) continue;
      const title = pickText(obj, ['title', 'name', 'task'], 200);
      if (!title) continue;
      const rawActions = pickValue(obj, ['actions', 'steps']);
      let actions: string[] = [];
      if (Array.isArray(rawActions)) {
        actions = rawActions
          .map((action) =>
            typeof action === 'string'
              ? cleanText(action, 400)
              : pickText(asRecord(action) ?? {}, ['text', 'title', 'action'], 400),
          )
          .map((action) => (action ? humanizePlanAction(action) : undefined))
          .filter((action): action is string => Boolean(action))
          .slice(0, 6);
      } else if (typeof rawActions === 'string') {
        const single = cleanText(rawActions, 400);
        const humanized = single ? humanizePlanAction(single) : undefined;
        if (humanized) actions = [humanized];
      }
      tasks.push({
        title,
        estimatedMinutes: cleanInt(pickValue(obj, ['estimatedMinutes', 'minutes', 'durationMinutes']), 1, 240),
        actions,
        successCriteria: pickText(obj, ['successCriteria', 'criteria'], 500),
        availabilityNote: pickText(obj, ['availabilityNote', 'availability'], 500),
      });
    }
  }
  const goalSummary = pickText(props, ['goalSummary', 'goal', 'summary', 'strategy'], 700);
  const note = pickText(props, ['note', 'tip'], 500);
  const title = pickText(props, ['title', 'heading'], 120);
  if (tasks.length === 0 && !goalSummary && !note && !title) return null;
  return {
    kind: 'study_plan_draft',
    title,
    goalSummary,
    budgetMinutes: cleanInt(pickValue(props, ['budgetMinutes', 'minutes']), 5, 120),
    applied: props.applied === true,
    note,
    tasks,
  };
}

function parseViewEvidenceContrast(props: Record<string, unknown>): EvidenceContrastModel | null {
  const rawList = pickValue(props, ['items', 'entries', 'contrasts']);
  let rawItems: unknown[];
  if (Array.isArray(rawList) && rawList.length > 0) rawItems = rawList;
  else if (props.quote !== undefined || props.evidence !== undefined || props.optionText !== undefined) rawItems = [props];
  else rawItems = [];
  const items: EvidenceContrastItemModel[] = [];
  for (const rawItem of rawItems) {
    if (items.length >= 12) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const rawKey = pickText(obj, ['optionKey'], 4);
    const optionKey = rawKey && /^[A-Da-d]$/.test(rawKey) ? rawKey.toUpperCase() : undefined;
    const item: EvidenceContrastItemModel = {
      quote: pickText(obj, ['quote', 'original', 'excerpt'], 800),
      evidence: pickText(obj, ['evidence', 'evidenceZh', 'source'], 800),
      phrase: pickText(obj, ['phrase', 'originalSentence'], 300),
      equivalent: pickText(obj, ['equivalent', 'revised', 'paraphrase'], 300),
      optionKey,
      optionText: pickText(obj, ['optionText', 'option', 'optionZh'], 800),
      note: pickText(obj, ['note', 'tip'], 800),
      reasonZh: pickText(obj, ['reasonZh', 'reason', 'analysisZh'], 800),
    };
    if (!Object.values(item).some((value) => value !== undefined)) continue;
    items.push(item);
  }
  if (items.length === 0) return null;
  return {
    kind: 'evidence_contrast',
    title: pickText(props, ['title', 'heading'], 120),
    summary: pickText(props, ['summary', 'note', 'tip'], 700),
    items,
  };
}

function parseViewParaphraseContrast(props: Record<string, unknown>): ParaphraseContrastModel | null {
  const rawList = pickValue(props, ['items', 'entries', 'contrasts']);
  let rawItems: unknown[];
  if (Array.isArray(rawList) && rawList.length > 0) rawItems = rawList;
  else if (props.phrase !== undefined || props.equivalent !== undefined || props.original !== undefined || props.improved !== undefined) rawItems = [props];
  else rawItems = [];
  const items: ParaphraseItemModel[] = [];
  for (const rawItem of rawItems) {
    if (items.length >= 12) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const phrase = pickText(obj, ['phrase', 'original', 'originalSentence', 'source'], 300);
    const equivalent = pickText(obj, ['equivalent', 'paraphrase', 'replacement', 'improved', 'revised', 'target'], 300);
    if (!phrase || !equivalent) continue;
    items.push({
      phrase,
      equivalent,
      note: pickText(obj, ['note', 'reasonZh', 'reason', 'explanationZh'], 600),
    });
  }
  if (items.length === 0) return null;
  return {
    kind: 'paraphrase_contrast',
    title: pickText(props, ['title', 'heading'], 120),
    note: pickText(props, ['note', 'tip', 'summary'], 600),
    items,
  };
}

function parseViewAudioLoop(props: Record<string, unknown>): AudioLoopModel | null {
  const model: AudioLoopModel = {
    kind: 'audio_loop',
    title: pickText(props, ['title', 'heading'], 120),
    quote: pickText(props, ['quote', 'text', 'sentence'], 800),
    note: pickText(props, ['note', 'tip'], 500),
  };
  if (!model.title && !model.quote && !model.note) return null;
  return model;
}

function parseViewSkillTrend(props: Record<string, unknown>): SkillTrendModel | null {
  const rawList = pickValue(props, ['items', 'entries', 'trend']);
  if (!Array.isArray(rawList)) return null;
  const items: SkillTrendItemModel[] = [];
  for (const rawItem of rawList) {
    if (items.length >= 12) break;
    const obj = asRecord(rawItem);
    if (!obj) continue;
    const label = pickText(obj, ['label', 'name', 'date'], 120);
    if (!label) continue;
    const rawValue = pickValue(obj, ['value', 'score', 'rate']);
    const value = typeof rawValue === 'number' && Number.isFinite(rawValue) ? rawValue : cleanText(rawValue, 80);
    items.push({ label, value, note: pickText(obj, ['note', 'tip'], 300) });
  }
  if (items.length === 0) return null;
  return {
    kind: 'skill_trend',
    title: pickText(props, ['title', 'heading'], 120),
    summary: pickText(props, ['summary', 'note', 'tip'], 700),
    items,
  };
}

/**
 * Client-side whitelist projection: cards render only known display fields and
 * never dump arbitrary props/technical keys or raw JSON.
 */
export function normalizeAiCardForView(card: AiTeachingCardLike | null | undefined): CardModel | null {
  if (!card || typeof card !== 'object') return null;
  const props = asRecord(card.props);
  if (!props) return null;
  switch (card.type) {
    case 'mini_drill':
      return parseViewMiniDrill(props);
    case 'vocab_matrix':
      return parseViewVocabMatrix(props);
    case 'writing_diff':
      return parseViewWritingDiff(props);
    case 'study_plan_draft':
      return parseViewStudyPlan(props);
    case 'evidence_contrast':
      return parseViewEvidenceContrast(props);
    case 'paraphrase_contrast':
      return parseViewParaphraseContrast(props);
    case 'audio_loop':
      return parseViewAudioLoop(props);
    case 'skill_trend':
      return parseViewSkillTrend(props);
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// InkUiDocument v1
// ---------------------------------------------------------------------------

export type UiProvenance =
  | 'official_verbatim'
  | 'human_reviewed_guidance'
  | 'system_draft_guidance'
  | 'ai_generated';

export const UI_PROVENANCES: readonly UiProvenance[] = [
  'official_verbatim',
  'human_reviewed_guidance',
  'system_draft_guidance',
  'ai_generated',
];

export type SafeExpr =
  | { op: 'eq' | 'neq' | 'gt' | 'gte'; path: string; value: string | number | boolean | null }
  | { op: 'truthy' | 'falsy'; path: string }
  | { op: 'and' | 'or'; operands: SafeExpr[] };

export const SAFE_EXPR_OPS = ['eq', 'neq', 'gt', 'gte', 'truthy', 'falsy', 'and', 'or'] as const;

export const UI_ACTION_ENDPOINTS = [
  'grade_drill',
  'rate_vocab',
  'save_vocab',
  'check_reorder',
  'check_dictation',
  'apply_plan',
  'accept_writing_edit',
  'record_event',
] as const;
export type UiActionEndpoint = (typeof UI_ACTION_ENDPOINTS)[number];

export const UI_PAGE_NAV_TARGETS = ['open_paper_scene', 'open_listening_cue', 'open_workspace'] as const;

export type UiActionSpec =
  | { kind: 'local_set'; path: string; value: unknown }
  | { kind: 'local_toggle'; path: string }
  | {
      kind: 'server_deterministic';
      endpoint: UiActionEndpoint;
      payload: Record<string, unknown>;
    }
  | { kind: 'page_nav'; target: (typeof UI_PAGE_NAV_TARGETS)[number]; params: Record<string, string> }
  | { kind: 'skill_continue'; skillId: string; step: string; userPayload?: Record<string, unknown> }
  | { kind: 'ask_model'; promptTemplate: string; includeStatePaths: string[] };

export interface UiNode {
  id: string;
  component: string;
  provenance?: UiProvenance;
  visibleWhen?: SafeExpr;
  props: Record<string, unknown>;
  bindings?: Record<string, string>;
  events?: Record<string, UiActionSpec>;
  children?: UiNode[];
}

export interface UiPermissionScope {
  userId: string;
  referencedItemIds: string[];
  requiresUnlockedAnswers: boolean;
}

export interface InkUiDocument {
  schemaVersion: '1.0';
  docId: string;
  workspaceId?: string;
  title: string;
  kind: 'inline_message' | 'workspace';
  permissionScope: UiPermissionScope;
  initialState: Record<string, unknown>;
  root: UiNode;
}

export const UI_COMPONENTS = [
  // Level 1: base primitives
  'Stack',
  'SplitPane',
  'MarkdownBlock',
  'Tabs',
  'Accordion',
  'MetricBar',
  'DataTable',
  'ActionBar',
  // Level 2: teaching components
  'PassageQuoteBlock',
  'ChoiceDrillBlock',
  'SyntaxTreeBlock',
  'ParaphraseTableBlock',
  'VocabStudioBlock',
  'CueAudioBlock',
  'WritingDiffBlock',
  'StudyPlanBlock',
  // Level 3: parameterized interaction primitives
  'DragReorderBlock',
  'PairMatchBlock',
  'ClozeInputBlock',
] as const;

export type UiComponent = (typeof UI_COMPONENTS)[number];
export const UI_COMPONENT_SET: ReadonlySet<string> = new Set(UI_COMPONENTS);

export const UI_LIMITS = {
  maxNodes: 60,
  maxDepth: 4,
  maxBytes: 64 * 1024,
  maxChildrenPerNode: 24,
  maxStringLength: 12000,
  maxInitialStateDepth: 8,
} as const;

export const UI_PATCH_EVENT_TYPES = [
  'ui.create',
  'ui.patch_node',
  'ui.append_block',
  'ui.replace_block',
  'ui.reveal',
  'ui.focus',
  'ui.snapshot',
  'ui.restore',
  'ui.close',
] as const;
export type UiPatchEventType = (typeof UI_PATCH_EVENT_TYPES)[number];

export interface UiPatchEvent {
  type: UiPatchEventType;
  docId?: string;
  workspaceId?: string;
  versionNo?: number;
  nodeId?: string;
  parentId?: string;
  node?: UiNode;
  patch?: { props?: Record<string, unknown>; state?: Record<string, unknown> };
  revisionId?: string;
  doc?: InkUiDocument;
}

export interface UiBlockLifecycleProps<TProps = Record<string, unknown>, TState = Record<string, unknown>> {
  nodeId: string;
  mode: 'blind_practice' | 'guided_hint' | 'review' | 'workspace_drill';
  props: TProps;
  modelValue: TState;
  readonly?: boolean;
}

export type UiBlockActionEndpoint = UiActionEndpoint;

export interface UiBlockActionRequest {
  nodeId: string;
  endpoint: UiActionEndpoint;
  payload: Record<string, unknown>;
}

export interface UiBlockEmits {
  'update:modelValue': [nextState: unknown];
  action: [req: UiBlockActionRequest];
  'learning-event': [evt: Record<string, unknown>];
  'ask-ai': [req: { prompt: string; nodeId: string; stateSummary: Record<string, unknown> }];
}

export const UI_COMPONENT_CONTRACT = {
  maxComponents: UI_COMPONENTS.length,
  maxNesting: UI_LIMITS.maxDepth,
  maxNodes: UI_LIMITS.maxNodes,
} as const;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_PATH_RE = /^\/state(\/[A-Za-z0-9_-]{1,60}){1,4}$/;
const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const FIELD_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;

export function isSafeStatePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 240) return false;
  if (!SAFE_PATH_RE.test(path)) return false;
  return !path.split('/').some((segment) => FORBIDDEN_KEYS.has(segment));
}

function sanitizeScalarString(value: unknown, max: number = UI_LIMITS.maxStringLength): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return value.length > UI_LIMITS.maxStringLength ? value.slice(0, UI_LIMITS.maxStringLength) : value;
  if (depth >= UI_LIMITS.maxInitialStateDepth) return undefined;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const entry of value.slice(0, 60)) {
      const clean = sanitizeJsonValue(entry, depth + 1);
      if (clean !== undefined) out.push(clean);
    }
    return out;
  }
  const obj = asRecord(value);
  if (!obj) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(key) || key.length > 80) continue;
    const clean = sanitizeJsonValue(entry, depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

function sanitizePlainRecord(value: unknown, maxKeys = 40): Record<string, unknown> | undefined {
  const obj = asRecord(value);
  if (!obj) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(key) || !FIELD_KEY_RE.test(key)) continue;
    const clean = sanitizeJsonValue(entry);
    if (clean === undefined && entry !== null && entry !== false && entry !== 0) continue;
    out[key] = clean;
    count += 1;
    if (count >= maxKeys) break;
  }
  return out;
}

export function sanitizeSafeExpr(raw: unknown, depth = 0): SafeExpr | null {
  if (depth > 4) return null;
  const obj = asRecord(raw);
  if (!obj) return null;
  const op = obj.op;
  if (op === 'truthy' || op === 'falsy') {
    return isSafeStatePath(obj.path) ? { op, path: obj.path } : null;
  }
  if (op === 'and' || op === 'or') {
    if (!Array.isArray(obj.operands) || obj.operands.length === 0 || obj.operands.length > 12) return null;
    const operands: SafeExpr[] = [];
    for (const operand of obj.operands) {
      const clean = sanitizeSafeExpr(operand, depth + 1);
      if (!clean) return null;
      operands.push(clean);
    }
    return { op, operands };
  }
  if (op === 'eq' || op === 'neq' || op === 'gt' || op === 'gte') {
    if (!isSafeStatePath(obj.path)) return null;
    const value = obj.value;
    if (value === null || typeof value === 'boolean') return { op, path: obj.path, value };
    if (typeof value === 'number' && Number.isFinite(value)) return { op, path: obj.path, value };
    if (typeof value === 'string' && value.length <= 1000) return { op, path: obj.path, value };
    return null;
  }
  return null;
}

export function evaluateSafeExpr(expr: SafeExpr | undefined, state: Record<string, unknown>): boolean {
  if (!expr) return true;
  if (expr.op === 'and' || expr.op === 'or') {
    return expr.op === 'and'
      ? expr.operands.every((operand) => evaluateSafeExpr(operand, state))
      : expr.operands.some((operand) => evaluateSafeExpr(operand, state));
  }
  if (!('path' in expr)) return false;
  const path = expr.path;
  if (!isSafeStatePath(path)) return false;
  let current: unknown = state;
  for (const segment of path.split('/').slice(2)) {
    if (FORBIDDEN_KEYS.has(segment)) return false;
    const obj = asRecord(current);
    if (!obj) return false;
    current = obj[segment];
  }
  if (expr.op === 'truthy') return Boolean(current);
  if (expr.op === 'falsy') return !current;
  if (!('value' in expr)) return false;
  if (expr.op === 'eq') return current === expr.value;
  if (expr.op === 'neq') return current !== expr.value;
  if (expr.op === 'gt') return typeof current === 'number' && typeof expr.value === 'number' && current > expr.value;
  if (expr.op === 'gte') return typeof current === 'number' && typeof expr.value === 'number' && current >= expr.value;
  return false;
}

function sanitizeActionSpec(raw: unknown): UiActionSpec | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  switch (obj.kind) {
    case 'local_set': {
      if (!isSafeStatePath(obj.path)) return null;
      const value = sanitizeJsonValue(obj.value);
      return { kind: 'local_set', path: obj.path, value: value === undefined ? null : value };
    }
    case 'local_toggle': {
      if (!isSafeStatePath(obj.path)) return null;
      return { kind: 'local_toggle', path: obj.path };
    }
    case 'server_deterministic': {
      if (typeof obj.endpoint !== 'string' || !(UI_ACTION_ENDPOINTS as readonly string[]).includes(obj.endpoint)) return null;
      const payload = sanitizePlainRecord(obj.payload ?? {}, 30) ?? {};
      return { kind: 'server_deterministic', endpoint: obj.endpoint as UiActionEndpoint, payload };
    }
    case 'page_nav': {
      if (typeof obj.target !== 'string' || !(UI_PAGE_NAV_TARGETS as readonly string[]).includes(obj.target)) return null;
      const params: Record<string, string> = {};
      const rawParams = asRecord(obj.params);
      if (rawParams) {
        for (const [key, value] of Object.entries(rawParams)) {
          if (!FIELD_KEY_RE.test(key)) continue;
          if (typeof value === 'string' && value.length <= 300) params[key] = value;
        }
      }
      return { kind: 'page_nav', target: obj.target as (typeof UI_PAGE_NAV_TARGETS)[number], params };
    }
    case 'skill_continue': {
      const skillId = sanitizeScalarString(obj.skillId, 120);
      const step = sanitizeScalarString(obj.step, 80);
      if (!skillId || !step) return null;
      const userPayload = obj.userPayload === undefined ? undefined : sanitizePlainRecord(obj.userPayload, 20);
      return userPayload ? { kind: 'skill_continue', skillId, step, userPayload } : { kind: 'skill_continue', skillId, step };
    }
    case 'ask_model': {
      const promptTemplate = sanitizeScalarString(obj.promptTemplate, 2000);
      if (!promptTemplate) return null;
      const includeStatePaths: string[] = [];
      if (Array.isArray(obj.includeStatePaths)) {
        for (const path of obj.includeStatePaths.slice(0, 10)) {
          if (isSafeStatePath(path)) includeStatePaths.push(path);
        }
      }
      return { kind: 'ask_model', promptTemplate, includeStatePaths };
    }
    default:
      return null;
  }
}

// ---------- Component prop schemas ----------

const zOptKey = z.enum(['A', 'B', 'C', 'D']);
const zMiniOption = z.object({ key: zOptKey, text: z.string().trim().min(1).max(500) });
const zMiniItem = z.object({
  prompt: z.string().trim().min(1).max(1200),
  options: z.array(zMiniOption).min(2).max(4),
  answerKey: zOptKey.optional(),
  explanationZh: z.string().max(2000).optional(),
  tip: z.string().max(400).optional(),
});
const zVocabEntry = z.object({
  term: z.string().trim().min(1).max(120),
  phonetic: z.string().max(120).optional(),
  pos: z.string().max(40).optional(),
  meaningZh: z.string().max(600).optional(),
  contrastZh: z.string().max(800).optional(),
  example: z.string().max(1000).optional(),
});
const zWritingDiffItem = z.object({
  original: z.string().trim().min(1).max(1200),
  improved: z.string().trim().min(1).max(1200),
  minimalEdit: z.string().max(800).optional(),
  reasonZh: z.string().max(1000).optional(),
});
const zPlanTask = z.object({
  title: z.string().trim().min(1).max(200),
  estimatedMinutes: z.number().int().min(1).max(240).optional(),
  actions: z.array(z.string().max(400)).max(6).optional(),
  successCriteria: z.string().max(500).optional(),
  availabilityNote: z.string().max(500).optional(),
});
const zContrastItem = z.object({
  quote: z.string().max(800).optional(),
  evidence: z.string().max(800).optional(),
  phrase: z.string().max(300).optional(),
  equivalent: z.string().max(300).optional(),
  optionKey: z.string().max(4).optional(),
  optionText: z.string().max(800).optional(),
  note: z.string().max(800).optional(),
  reasonZh: z.string().max(800).optional(),
});

const zAudioSrc = z
  .string()
  .max(400)
  .refine((value) => value.startsWith('/api/') && !value.includes('..') && !value.includes('//'), 'invalid audio src');
const zSyntaxChild = z.object({
  label: z.string().trim().min(1).max(120),
  role: z.string().max(60).optional(),
  text: z.string().max(600).optional(),
});
const zSyntaxNode = z.object({
  label: z.string().trim().min(1).max(120),
  role: z.string().max(60).optional(),
  text: z.string().max(600).optional(),
  children: z.array(zSyntaxChild).max(12).optional(),
});

const UiPropsSchemas: Record<UiComponent, z.ZodTypeAny> = {
  Stack: z.object({
    gap: z.enum(['xs', 'sm', 'md', 'lg']).optional(),
    direction: z.enum(['row', 'column', 'responsive']).optional(),
  }).strip(),
  SplitPane: z.object({
    leftRatio: z.number().min(0.2).max(0.8).optional(),
    collapsible: z.boolean().optional(),
  }).strip(),
  MarkdownBlock: z.object({
    markdown: z.string().max(12000),
    tone: z.enum(['default', 'muted', 'warning']).optional(),
  }).strip(),
  Tabs: z.object({
    tabs: z.array(z.object({ id: z.string().max(60), label: z.string().max(80) })).max(8),
    activeId: z.string().max(60).optional(),
  }).strip(),
  Accordion: z.object({
    items: z.array(z.object({
      id: z.string().max(60),
      title: z.string().max(120),
      content: z.string().max(4000).optional(),
    })).max(10),
    openIds: z.array(z.string().max(60)).max(10).optional(),
  }).strip(),
  MetricBar: z.object({
    label: z.string().max(120),
    value: z.number().finite(),
    max: z.number().finite().positive().optional(),
    note: z.string().max(300).optional(),
    confidence: z.enum(['low', 'medium', 'high']).optional(),
  }).strip(),
  DataTable: z.object({
    title: z.string().max(120).optional(),
    columns: z.array(z.object({ key: z.string().max(60), label: z.string().max(80) })).min(1).max(8),
    rows: z.array(z.record(z.string(), z.union([z.string().max(600), z.number().finite(), z.boolean(), z.null()]))).max(50),
    note: z.string().max(400).optional(),
  }).strip(),
  ActionBar: z.object({
    buttons: z.array(z.object({
      id: z.string().max(60),
      label: z.string().max(80),
      variant: z.enum(['default', 'primary', 'ai', 'ghost']).optional(),
      disabled: z.boolean().optional(),
    })).min(1).max(8),
  }).strip(),
  PassageQuoteBlock: z.object({
    title: z.string().max(120).optional(),
    summary: z.string().max(700).optional(),
    quote: z.string().max(2400).optional(),
    items: z.array(zContrastItem).max(12).optional(),
    sourceNote: z.string().max(300).optional(),
    paperId: z.string().max(160).optional(),
    itemId: z.string().max(160).optional(),
    sentenceId: z.string().max(160).optional(),
    provenanceLabel: z.string().max(120).optional(),
  }).strip(),
  ChoiceDrillBlock: z.object({
    drillItemId: z.string().max(160).optional(),
    itemId: z.string().max(160).optional(),
    paperId: z.string().max(160).optional(),
    title: z.string().max(120).optional(),
    instructions: z.string().max(400).optional(),
    prompt: z.string().max(1200).optional(),
    options: z.array(zMiniOption).min(2).max(4).optional(),
    answerKey: zOptKey.optional(),
    explanationZh: z.string().max(2000).optional(),
    tip: z.string().max(400).optional(),
    items: z.array(zMiniItem).min(1).max(5).optional(),
    sourceNote: z.string().max(400).optional(),
    origin: z.enum(['ai_generated', 'deterministic_review']).optional(),
  }).strip(),
  SyntaxTreeBlock: z.object({
    sentence: z.string().max(1200).optional(),
    nodes: z.array(zSyntaxNode).max(12).optional(),
    notes: z.string().max(1000).optional(),
  }).strip(),
  ParaphraseTableBlock: z.object({
    title: z.string().max(120).optional(),
    note: z.string().max(600).optional(),
    items: z.array(z.object({
      phrase: z.string().trim().min(1).max(300),
      equivalent: z.string().trim().min(1).max(300),
      note: z.string().max(600).optional(),
    })).max(20),
  }).strip(),
  VocabStudioBlock: z.object({
    title: z.string().max(120).optional(),
    note: z.string().max(600).optional(),
    mode: z.enum(['flashcard', 'matrix']).optional(),
    entries: z.array(zVocabEntry).min(1).max(20),
  }).strip(),
  CueAudioBlock: z.object({
    title: z.string().max(120).optional(),
    paperId: z.string().max(160).optional(),
    segmentId: z.string().max(160).optional(),
    cueId: z.string().max(160).optional(),
    src: zAudioSrc.optional(),
    startMs: z.number().finite().nonnegative().optional(),
    endMs: z.number().finite().nonnegative().optional(),
    text: z.string().max(1200).optional(),
    note: z.string().max(500).optional(),
    mode: z.enum(['loop', 'dictation', 'listen']).optional(),
  }).strip(),
  WritingDiffBlock: z.object({
    title: z.string().max(120).optional(),
    task: z.string().max(600).optional(),
    note: z.string().max(600).optional(),
    items: z.array(zWritingDiffItem).min(1).max(12),
  }).strip(),
  StudyPlanBlock: z.object({
    title: z.string().max(120).optional(),
    goalSummary: z.string().max(700).optional(),
    budgetMinutes: z.number().int().min(5).max(120).optional(),
    applied: z.boolean().optional(),
    note: z.string().max(500).optional(),
    tasks: z.array(zPlanTask).min(1).max(12),
  }).strip(),
  DragReorderBlock: z.object({
    prompt: z.string().max(800).optional(),
    tokens: z.array(z.object({ id: z.string().max(60), text: z.string().max(200) })).min(2).max(20),
    correctOrder: z.array(z.string().max(60)).max(20).optional(),
    mode: z.enum(['drag', 'click']).optional(),
  }).strip(),
  PairMatchBlock: z.object({
    prompt: z.string().max(800).optional(),
    pairs: z.array(z.object({
      id: z.string().max(60),
      left: z.string().max(300),
      right: z.string().max(300),
    })).min(2).max(12),
  }).strip(),
  ClozeInputBlock: z.object({
    prompt: z.string().max(800).optional(),
    mode: z.enum(['dictation', 'cloze', 'spelling']).optional(),
    blanks: z.array(z.object({
      id: z.string().max(60),
      hint: z.string().max(200).optional(),
      answer: z.string().max(200).optional(),
    })).min(1).max(20),
    wordBank: z.array(z.string().max(120)).max(30).optional(),
  }).strip(),
};

export function sanitizeUiProps(component: string, raw: unknown): Record<string, unknown> | null {
  if (!UI_COMPONENT_SET.has(component)) return null;
  const obj = asRecord(raw) ?? {};
  const parsed = UiPropsSchemas[component as UiComponent].safeParse(obj);
  if (!parsed.success) return null;
  return sanitizeJsonValue(parsed.data) as Record<string, unknown>;
}

function summarizeFallback(component: string, rawProps: unknown): string {
  const obj = asRecord(rawProps);
  if (!obj) return `不支持的组件：${component}`;
  for (const key of ['title', 'prompt', 'markdown', 'text', 'label', 'note']) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      const summary = value.trim().slice(0, 300);
      return `${summary}\n\n（原组件 ${component} 暂不支持，已降级显示）`;
    }
  }
  return `不支持的组件：${component}`;
}

interface SanitizeContext {
  nodes: number;
  warnings: string[];
  sanitized: boolean;
}

function sanitizeUiNode(
  raw: unknown,
  ctx: SanitizeContext,
  depth: number,
  seenIds: Set<string>,
): UiNode | null {
  if (depth > UI_LIMITS.maxDepth) {
    ctx.sanitized = true;
    ctx.warnings.push('MAX_DEPTH_EXCEEDED');
    return null;
  }
  if (ctx.nodes >= UI_LIMITS.maxNodes) {
    ctx.sanitized = true;
    ctx.warnings.push('MAX_NODES_EXCEEDED');
    return null;
  }
  const obj = asRecord(raw);
  if (!obj) {
    ctx.sanitized = true;
    ctx.warnings.push('INVALID_NODE');
    return null;
  }
  ctx.nodes += 1;
  let id = typeof obj.id === 'string' && NODE_ID_RE.test(obj.id) ? obj.id : `node_${ctx.nodes}`;
  if (seenIds.has(id)) {
    id = `${id}_${ctx.nodes}`;
    ctx.sanitized = true;
  }
  seenIds.add(id);

  const rawComponent = typeof obj.component === 'string' ? obj.component : '';
  let component: string = rawComponent;
  let props: Record<string, unknown> | null = null;
  if (UI_COMPONENT_SET.has(rawComponent)) {
    props = sanitizeUiProps(rawComponent, obj.props);
    if (!props) {
      ctx.sanitized = true;
      ctx.warnings.push(`INVALID_PROPS:${rawComponent}`);
    }
  } else {
    ctx.sanitized = true;
    ctx.warnings.push(`UNKNOWN_COMPONENT:${rawComponent || 'empty'}`);
  }
  if (!props) {
    component = 'MarkdownBlock';
    props = { markdown: summarizeFallback(rawComponent || 'Unknown', obj.props), tone: 'muted' };
  }

  const node: UiNode = { id, component, props };
  if (typeof obj.provenance === 'string' && (UI_PROVENANCES as readonly string[]).includes(obj.provenance)) {
    node.provenance = obj.provenance as UiProvenance;
  }
  if (obj.visibleWhen !== undefined) {
    const expr = sanitizeSafeExpr(obj.visibleWhen);
    if (expr) node.visibleWhen = expr;
    else {
      ctx.sanitized = true;
      ctx.warnings.push('UNSAFE_EXPR_DROPPED');
    }
  }
  if (obj.bindings !== undefined) {
    const rawBindings = asRecord(obj.bindings);
    if (rawBindings) {
      const bindings: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawBindings)) {
        if (!FIELD_KEY_RE.test(key) || !isSafeStatePath(value)) {
          ctx.sanitized = true;
          ctx.warnings.push('UNSAFE_BINDING_DROPPED');
          continue;
        }
        bindings[key] = value;
      }
      if (Object.keys(bindings).length > 0) node.bindings = bindings;
    }
  }
  if (obj.events !== undefined) {
    const rawEvents = asRecord(obj.events);
    if (rawEvents) {
      const events: Record<string, UiActionSpec> = {};
      for (const [key, value] of Object.entries(rawEvents)) {
        if (!FIELD_KEY_RE.test(key)) continue;
        const action = sanitizeActionSpec(value);
        if (action) events[key] = action;
        else {
          ctx.sanitized = true;
          ctx.warnings.push('UNSAFE_ACTION_DROPPED');
        }
      }
      if (Object.keys(events).length > 0) node.events = events;
    }
  }
  if (Array.isArray(obj.children)) {
    const children: UiNode[] = [];
    for (const rawChild of obj.children.slice(0, UI_LIMITS.maxChildrenPerNode)) {
      const child = sanitizeUiNode(rawChild, ctx, depth + 1, seenIds);
      if (child) children.push(child);
    }
    if (children.length > 0) node.children = children;
  }
  return node;
}

export interface SanitizeUiDocumentResult {
  doc: InkUiDocument | null;
  warnings: string[];
  sanitized: boolean;
}

export function inspectUiDocument(raw: unknown, options: { userId?: string; docId?: string; workspaceId?: string; kind?: InkUiDocument['kind']; title?: string } = {}): SanitizeUiDocumentResult {
  const warnings: string[] = [];
  const obj = asRecord(raw);
  if (!obj) return { doc: null, warnings: ['INVALID_DOCUMENT'], sanitized: false };
  const version = obj.schemaVersion ?? '1.0';
  if (version !== '1.0') warnings.push('SCHEMA_VERSION_COERCED');
  const docId = sanitizeScalarString(obj.docId, 120) ?? options.docId ?? 'ui_doc';
  const title = sanitizeScalarString(obj.title, 160) ?? options.title ?? '学习内容';
  const kind = obj.kind === 'workspace' || obj.kind === 'inline_message' ? obj.kind : options.kind ?? 'workspace';
  const rawScope = asRecord(obj.permissionScope);
  const referencedItemIds: string[] = [];
  if (rawScope && Array.isArray(rawScope.referencedItemIds)) {
    for (const id of rawScope.referencedItemIds.slice(0, 60)) {
      const clean = sanitizeScalarString(id, 160);
      if (clean && !referencedItemIds.includes(clean)) referencedItemIds.push(clean);
    }
  }
  const rawInitial = asRecord(obj.initialState);
  const initialState = (rawInitial ? sanitizeJsonValue(rawInitial) : {}) as Record<string, unknown>;
  const ctx: SanitizeContext = { nodes: 0, warnings, sanitized: false };
  const root = sanitizeUiNode(obj.root, ctx, 1, new Set());
  if (!root) return { doc: null, warnings: [...warnings, 'MISSING_ROOT'], sanitized: true };
  const workspaceId = sanitizeScalarString(obj.workspaceId, 120) ?? options.workspaceId;
  const doc: InkUiDocument = {
    schemaVersion: '1.0',
    docId,
    ...(workspaceId ? { workspaceId } : {}),
    title,
    kind,
    permissionScope: {
      userId: sanitizeScalarString(rawScope?.userId, 120) ?? options.userId ?? '',
      referencedItemIds,
      requiresUnlockedAnswers: rawScope?.requiresUnlockedAnswers === true,
    },
    initialState: initialState ?? {},
    root,
  };
  if (version !== '1.0') ctx.sanitized = true;
  if (JSON.stringify(doc).length > UI_LIMITS.maxBytes) {
    warnings.push('MAX_BYTES_EXCEEDED');
    ctx.sanitized = true;
    return { doc: null, warnings, sanitized: true };
  }
  return { doc, warnings, sanitized: ctx.sanitized };
}

/** Returns a safe, whitelisted InkUiDocument or null when unrecoverable. */
export function sanitizeUiDocument(raw: unknown, options?: Parameters<typeof inspectUiDocument>[1]): InkUiDocument | null {
  return inspectUiDocument(raw, options).doc;
}

// ---------- Doc helpers & legacy card compatibility mapping ----------

export function collectUiNodes(doc: InkUiDocument | null | undefined): UiNode[] {
  if (!doc?.root) return [];
  const out: UiNode[] = [];
  const walk = (node: UiNode): void => {
    out.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(doc.root);
  return out;
}

export function findUiNode(doc: InkUiDocument | null | undefined, nodeId: string): UiNode | null {
  return collectUiNodes(doc).find((node) => node.id === nodeId) ?? null;
}

export function collectUiNodeIds(doc: InkUiDocument | null | undefined): string[] {
  return collectUiNodes(doc).map((node) => node.id);
}

export function collectReferencedItemIds(doc: InkUiDocument | null | undefined): string[] {
  const ids = new Set<string>();
  for (const node of collectUiNodes(doc)) {
    const value = node.props.itemId;
    if (typeof value === 'string' && value.trim()) ids.add(value.trim());
  }
  for (const id of doc?.permissionScope?.referencedItemIds ?? []) ids.add(id);
  return [...ids];
}

export const LEGACY_CARD_BLOCK_MAP: Record<AiCardType, UiComponent> = {
  mini_drill: 'ChoiceDrillBlock',
  vocab_matrix: 'VocabStudioBlock',
  writing_diff: 'WritingDiffBlock',
  study_plan_draft: 'StudyPlanBlock',
  evidence_contrast: 'PassageQuoteBlock',
  paraphrase_contrast: 'ParaphraseTableBlock',
  audio_loop: 'CueAudioBlock',
  skill_trend: 'DataTable',
};

export function legacyCardToUiNode(card: AiTeachingCardLike | AiCard | null | undefined, nodeId?: string): UiNode | null {
  if (!card || typeof card !== 'object' || typeof card.type !== 'string') return null;
  const type = card.type as AiCardType;
  if (!(AI_CARD_TYPES as readonly string[]).includes(type)) return null;
  const props = sanitizeCardPropsInternal(type, card.props) ?? asRecord(card.props);
  if (!props) return null;
  const component = LEGACY_CARD_BLOCK_MAP[type];
  const id = nodeId ?? `legacy_${type}`;
  const originProps = { ...props } as Record<string, unknown>;
  if (type === 'skill_trend') {
    const items = Array.isArray(originProps.items) ? originProps.items : [];
    const columns = [
      { key: 'label', label: '项目' },
      { key: 'value', label: '数值' },
      { key: 'note', label: '说明' },
    ];
    const rows = (items as Array<Record<string, unknown>>).map((item) => ({
      label: item.label === undefined ? '' : String(item.label),
      value: item.value === undefined ? '' : (typeof item.value === 'number' ? item.value : String(item.value)),
      note: item.note === undefined ? '' : String(item.note),
    }));
    const raw = {
      title: originProps.title,
      columns,
      rows,
      note: originProps.summary,
    };
    const safe = sanitizeUiProps('DataTable', raw);
    if (!safe) return null;
    return { id, component: 'DataTable', provenance: 'ai_generated', props: safe };
  }
  if (type === 'audio_loop') {
    const raw = {
      title: originProps.title,
      text: originProps.quote,
      note: originProps.note,
      src: originProps.src,
      paperId: originProps.paperId,
    };
    const safe = sanitizeUiProps('CueAudioBlock', raw);
    if (!safe) return null;
    return { id, component: 'CueAudioBlock', provenance: 'ai_generated', props: safe };
  }
  const safe = sanitizeUiProps(component, originProps);
  if (!safe) return null;
  return {
    id,
    component,
    provenance: type === 'mini_drill' && originProps.origin === 'deterministic_review' ? 'system_draft_guidance' : 'ai_generated',
    props: safe,
  };
}

export function legacyCardToUiDocument(
  card: AiTeachingCardLike | AiCard | null | undefined,
  options: { docId?: string; title?: string; userId?: string; workspaceId?: string; kind?: InkUiDocument['kind'] } = {},
): InkUiDocument | null {
  const node = legacyCardToUiNode(card, 'card_1');
  if (!node) return null;
  const docId = options.docId ?? `doc_${card?.type ?? 'card'}`;
  const raw: InkUiDocument = {
    schemaVersion: '1.0',
    docId,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    title: options.title ?? `AI 卡片：${card?.type ?? ''}`,
    kind: options.kind ?? 'inline_message',
    permissionScope: { userId: options.userId ?? '', referencedItemIds: [], requiresUnlockedAnswers: false },
    initialState: {},
    root: {
      id: 'root_stack',
      component: 'Stack',
      props: { gap: 'md', direction: 'column' },
      children: [node],
    },
  };
  return sanitizeUiDocument(raw, { userId: options.userId, docId, title: raw.title, kind: raw.kind });
}

export function createEmptyUiDocument(options: { docId: string; title: string; userId: string; kind?: InkUiDocument['kind']; workspaceId?: string }): InkUiDocument {
  return {
    schemaVersion: '1.0',
    docId: options.docId,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    title: options.title,
    kind: options.kind ?? 'workspace',
    permissionScope: { userId: options.userId, referencedItemIds: [], requiresUnlockedAnswers: false },
    initialState: {},
    root: {
      id: 'root_stack',
      component: 'Stack',
      props: { gap: 'md', direction: 'column' },
      children: [{ id: 'intro_markdown', component: 'MarkdownBlock', props: { markdown: options.title } }],
    },
  };
}
