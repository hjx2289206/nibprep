import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { DbClient } from '../../db/database.js';
import { getRequestAuth } from '../../auth/index.js';
import { currentUserId } from '../../auth/identity.js';
import { hasInProgressExam } from './examLock.js';
import { computeFourDimensionProfile } from './profile.js';
import { getLearningContext, recordLearningEvent } from '../learning/state.js';
import type { RecentFocusItem } from '../../../shared/learning/events.js';
import type { TutorToolSpec } from './tools.js';

/* ------------------------------------------------------------------ */
/* 常量与共享契约                                                       */
/* ------------------------------------------------------------------ */

export const SKILL_IDS = [
  'reading/distractor-analysis',
  'reading/sentence-anatomy',
  'reading/paragraph-matching',
  'listening/intensive-listening',
  'vocab/confusable-words',
  'general/mistake-diagnosis-drill',
  'reading/word-bank',
  'writing/essay-and-translation',
] as const;
export type SkillId = (typeof SKILL_IDS)[number];
export type SkillDomain = 'reading' | 'listening' | 'vocab' | 'writing' | 'general';

export const WILDCARD_TARGET_IDS = ['reading/*', 'listening/*', 'vocab/*', 'writing/*', 'general/*'] as const;
export const POLICY_TARGET_IDS = [...WILDCARD_TARGET_IDS, ...SKILL_IDS] as const;
export type PolicyTargetId = (typeof POLICY_TARGET_IDS)[number];

export const MAX_SKILL_SUMMARIES = 3;
export const MAX_TOOLS_PER_TURN = 10;
export const LEARNING_BRIEF_MAX_CHARS = 480;

/** No active skill selected: keep the core tool belt at exactly <=10 tools. */
export const DEFAULT_ALLOWED_TOOLS = [
  'get_current_learning_state',
  'get_item_detail',
  'search_items',
  'present_teaching_scene',
  'workspace_compose',
  'workspace_patch',
  'present_ai_card',
  'drill_create_temp_practice',
  'study_plan_create',
  'propose_teaching_preference',
] as const;

export const TARGET_LABELS: Record<string, string> = {
  'reading/*': '阅读教学',
  'listening/*': '听力教学',
  'vocab/*': '词汇教学',
  'writing/*': '写作与翻译教学',
  'general/*': '通用教学',
  'reading/distractor-analysis': '阅读·干扰项辨析',
  'reading/sentence-anatomy': '阅读·长难句拆解',
  'reading/paragraph-matching': '阅读·段落匹配定位',
  'reading/word-bank': '阅读·选词填空定位',
  'listening/intensive-listening': '听力·精听',
  'vocab/confusable-words': '词汇·易混词辨析',
  'writing/essay-and-translation': '写作与翻译·精批升格',
  'general/mistake-diagnosis-drill': '通用·错题诊断与专项训练',
};

export const POLICY_TARGET_OPTIONS: Array<{ id: PolicyTargetId; label: string }> = POLICY_TARGET_IDS.map(
  (id) => ({ id, label: TARGET_LABELS[id] ?? id }),
);

export const TONE_LABELS: Record<HintTone, string> = {
  socratic_first: '先引导后点拨',
  concise: '讲解简洁',
  direct: '直接给出要点',
};

/* ------------------------------------------------------------------ */
/* 策略与偏好 Schema                                                    */
/* ------------------------------------------------------------------ */

export const HintToneSchema = z.enum(['socratic_first', 'concise', 'direct']);
export type HintTone = z.infer<typeof HintToneSchema>;

export const HintPolicySchema = z
  .object({
    selfLocateAttemptsBeforeRevealParagraph: z.number().int().min(0).max(5).optional(),
    anchorHintCount: z.number().int().min(1).max(3).optional(),
    defaultTone: HintToneSchema.optional(),
    maxHintLevel: z.number().int().min(1).max(4).optional(),
  })
  .strict();
export type HintPolicy = z.infer<typeof HintPolicySchema>;

export const FeedbackPolicySchema = z
  .object({
    autoFallbackOnCorrections: z.boolean().optional(),
    correctionThreshold: z.number().int().min(1).max(5).optional(),
  })
  .strict();
export type FeedbackPolicy = z.infer<typeof FeedbackPolicySchema>;

export const TeachingPolicyOverridesSchema = z
  .object({
    targetSkillId: z.enum(POLICY_TARGET_IDS),
    hintPolicy: HintPolicySchema.optional(),
    feedbackPolicy: FeedbackPolicySchema.optional(),
  })
  .strict();
export type TeachingPolicyOverrides = z.infer<typeof TeachingPolicyOverridesSchema>;

export const ProposeTeachingPreferenceInputSchema = z
  .object({
    targetSkillId: z.enum(POLICY_TARGET_IDS).optional(),
    hintPolicy: HintPolicySchema.optional(),
    feedbackPolicy: FeedbackPolicySchema.optional(),
    naturalLanguage: z.string().trim().min(2).max(500).optional(),
  })
  .strict();
export type ProposeTeachingPreferenceInput = z.infer<typeof ProposeTeachingPreferenceInputSchema>;

export const ExplanationFeedbackSchema = z
  .object({
    feedback: z.enum(['understood', 'follow_up', 'user_corrected', 'skipped']),
    messageId: z.string().trim().min(1).max(160).optional(),
    sessionId: z.string().trim().min(1).max(120).optional(),
    skillId: z.string().trim().min(1).max(120).optional(),
    skillVersion: z.string().trim().max(64).optional(),
  })
  .strict();
export type ExplanationFeedbackInput = z.infer<typeof ExplanationFeedbackSchema>;
export type ExplanationFeedbackKind = ExplanationFeedbackInput['feedback'];

class SkillError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/* ------------------------------------------------------------------ */
/* Skills 目录：agentskills.io + manifest.json 渐进加载                  */
/* ------------------------------------------------------------------ */

const SKILLS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../skills');

const SkillManifestSchema = z.object({
  name: z.string().min(1).max(120),
  skillId: z.string().min(1).max(120),
  version: z.string().min(1).max(40),
  domain: z.enum(['reading', 'listening', 'vocab', 'writing', 'general']),
  description: z.string().min(1).max(400),
  entry: z.string().min(1).max(120).default('SKILL.md'),
  triggers: z.object({
    keywords: z.array(z.string().min(1)).min(1),
    routes: z.array(z.string()).default([]),
    surfaces: z.array(z.string()).default([]),
  }),
  tools: z.array(z.string().min(1)).min(1).max(MAX_TOOLS_PER_TURN),
  permissions: z
    .object({
      read: z.array(z.string()).default([]),
      write: z.array(z.string()).default([]),
      confirmRequired: z.array(z.string()).default([]),
    })
    .default({ read: [], write: [], confirmRequired: [] }),
  policyDefaults: z
    .object({
      hintPolicy: HintPolicySchema.optional(),
      feedbackPolicy: FeedbackPolicySchema.optional(),
    })
    .optional(),
  limits: z
    .object({
      maxToolCalls: z.number().int().min(0).max(24).default(8),
      maxSteps: z.number().int().min(1).max(12).default(4),
    })
    .optional(),
});
type SkillManifest = z.infer<typeof SkillManifestSchema>;

const RootCatalogSchema = z.object({
  schemaVersion: z.string().optional(),
  skills: z
    .array(
      z.object({
        skillId: z.string().min(1),
        version: z.string().min(1),
        name: z.string().min(1),
        domain: z.enum(['reading', 'listening', 'vocab', 'writing', 'general']),
        path: z.string().min(1),
        description: z.string().min(1),
      }),
    )
    .min(1),
});

export interface SkillSummary {
  skillId: string;
  version: string;
  name: string;
  domain: SkillDomain;
  description: string;
  toolCount: number;
}

interface CatalogEntry {
  summary: SkillSummary;
  manifest: SkillManifest;
  dir: string;
  order: number;
}

let catalogCache: CatalogEntry[] | null = null;
const bodyCache = new Map<string, string>();

function resolveInsideSkills(relativePath: string): string {
  const resolved = path.resolve(SKILLS_ROOT, relativePath);
  if (resolved !== SKILLS_ROOT && !resolved.startsWith(SKILLS_ROOT + path.sep)) {
    throw new SkillError('INVALID_SKILL_PATH', 'Skill 路径越界', 500);
  }
  return resolved;
}

function loadCatalogInternal(): CatalogEntry[] {
  if (catalogCache) return catalogCache;
  const rootFile = path.join(SKILLS_ROOT, 'manifest.json');
  if (!fs.existsSync(rootFile)) {
    throw new SkillError('SKILL_CATALOG_MISSING', 'Skill 目录缺失', 500);
  }
  const root = RootCatalogSchema.parse(JSON.parse(fs.readFileSync(rootFile, 'utf8')));
  const entries: CatalogEntry[] = [];
  root.skills.forEach((entry, index) => {
    const dir = resolveInsideSkills(entry.path);
    const manifestFile = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestFile)) {
      throw new SkillError('SKILL_MANIFEST_MISSING', `缺少 Skill manifest: ${entry.skillId}`, 500);
    }
    const manifest = SkillManifestSchema.parse(JSON.parse(fs.readFileSync(manifestFile, 'utf8')));
    if (manifest.skillId !== entry.skillId) {
      throw new SkillError('SKILL_MANIFEST_MISMATCH', `Skill 目录与 manifest 不一致: ${entry.skillId}`, 500);
    }
    const tools = Array.from(new Set(manifest.tools));
    if (tools.length > MAX_TOOLS_PER_TURN) {
      throw new SkillError('SKILL_TOOLS_OVER_LIMIT', `Skill 工具白名单超过上限: ${entry.skillId}`, 500);
    }
    entries.push({
      order: index,
      dir,
      manifest: { ...manifest, tools },
      summary: {
        skillId: manifest.skillId,
        version: manifest.version,
        name: entry.name,
        domain: manifest.domain,
        description: manifest.description,
        toolCount: tools.length,
      },
    });
  });
  // Stable order: catalog declaration order; guards accidental duplicates.
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.manifest.skillId)) {
      throw new SkillError('SKILL_DUPLICATED', `Skill 重复定义: ${entry.manifest.skillId}`, 500);
    }
    seen.add(entry.manifest.skillId);
  }
  catalogCache = entries;
  return entries;
}

/** Metadata only (no SKILL.md bodies): safe for catalog/preferences UI. */
export function skillCatalog(): SkillSummary[] {
  return loadCatalogInternal().map((entry) => ({ ...entry.summary }));
}

/** Test helper: clear in-memory catalog/body caches. */
export function resetSkillCatalogCache(): void {
  catalogCache = null;
  bodyCache.clear();
}

/** Stage 2 progressive load: SKILL.md body is read only for the selected active skill. */
export function loadSkillBody(skillId: string): string {
  const cached = bodyCache.get(skillId);
  if (cached !== undefined) return cached;
  const entry = loadCatalogInternal().find((item) => item.summary.skillId === skillId);
  if (!entry) throw new SkillError('SKILL_NOT_FOUND', `未知 Skill: ${skillId}`, 404);
  const bodyFile = resolveInsideSkills(path.relative(SKILLS_ROOT, path.join(entry.dir, entry.manifest.entry)));
  if (!fs.existsSync(bodyFile)) {
    throw new SkillError('SKILL_BODY_MISSING', `缺少 SKILL.md: ${skillId}`, 500);
  }
  const raw = fs.readFileSync(bodyFile, 'utf8');
  let body = raw;
  if (raw.startsWith('---')) {
    const end = raw.indexOf('\n---', 3);
    if (end >= 0) {
      const after = raw.indexOf('\n', end + 4);
      body = after >= 0 ? raw.slice(after + 1) : '';
    }
  }
  body = body.trim();
  if (!body) throw new SkillError('SKILL_BODY_EMPTY', `SKILL.md 为空: ${skillId}`, 500);
  bodyCache.set(skillId, body);
  return body;
}

function getCatalogEntry(skillId: string): CatalogEntry | undefined {
  return loadCatalogInternal().find((entry) => entry.summary.skillId === skillId);
}

/* ------------------------------------------------------------------ */
/* 策略解析（三漏斗两阶段 Selection / Policy）                           */
/* ------------------------------------------------------------------ */

export interface ResolvedPolicy {
  targetSkillId: string | null;
  matchedSkillId: string | null;
  source: 'baseline' | 'personal';
  rowId: number | null;
  version: string | null;
  label: string;
  hintPolicy: {
    selfLocateAttemptsBeforeRevealParagraph: number;
    anchorHintCount: number;
    defaultTone: HintTone;
    maxHintLevel: number;
  };
  feedbackPolicy: {
    autoFallbackOnCorrections: boolean;
    correctionThreshold: number;
  };
  summary: string;
}

export const GLOBAL_HINT_DEFAULTS: ResolvedPolicy['hintPolicy'] = {
  selfLocateAttemptsBeforeRevealParagraph: 0,
  anchorHintCount: 2,
  defaultTone: 'socratic_first',
  maxHintLevel: 4,
};

export const GLOBAL_FEEDBACK_DEFAULTS: ResolvedPolicy['feedbackPolicy'] = {
  autoFallbackOnCorrections: true,
  correctionThreshold: 2,
};

function parseJsonObject(value: unknown): Record<string, unknown> {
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

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function targetLabel(targetSkillId: string): string {
  return TARGET_LABELS[targetSkillId] ?? targetSkillId;
}

function mergeHintPolicy(base: ResolvedPolicy['hintPolicy'], override: unknown): ResolvedPolicy['hintPolicy'] {
  const obj = parseJsonObject(override);
  const next = { ...base };
  if (typeof obj.selfLocateAttemptsBeforeRevealParagraph === 'number') {
    next.selfLocateAttemptsBeforeRevealParagraph = Math.max(
      0,
      Math.min(5, Math.floor(obj.selfLocateAttemptsBeforeRevealParagraph)),
    );
  }
  if (typeof obj.anchorHintCount === 'number') {
    next.anchorHintCount = Math.max(1, Math.min(3, Math.floor(obj.anchorHintCount)));
  }
  if (obj.defaultTone === 'socratic_first' || obj.defaultTone === 'concise' || obj.defaultTone === 'direct') {
    next.defaultTone = obj.defaultTone;
  }
  if (typeof obj.maxHintLevel === 'number') {
    next.maxHintLevel = Math.max(1, Math.min(4, Math.floor(obj.maxHintLevel)));
  }
  return next;
}

function mergeFeedbackPolicy(
  base: ResolvedPolicy['feedbackPolicy'],
  override: unknown,
): ResolvedPolicy['feedbackPolicy'] {
  const obj = parseJsonObject(override);
  const next = { ...base };
  if (typeof obj.autoFallbackOnCorrections === 'boolean') {
    next.autoFallbackOnCorrections = obj.autoFallbackOnCorrections;
  }
  if (typeof obj.correctionThreshold === 'number') {
    next.correctionThreshold = Math.max(1, Math.min(5, Math.floor(obj.correctionThreshold)));
  }
  return next;
}

function describeResolvedPolicy(
  policy: Omit<ResolvedPolicy, 'summary'>,
  isBaseline: boolean,
): string {
  const parts: string[] = [];
  if (policy.hintPolicy.selfLocateAttemptsBeforeRevealParagraph > 0) {
    parts.push(`先自主定位 ${policy.hintPolicy.selfLocateAttemptsBeforeRevealParagraph} 次再提示段落`);
  }
  parts.push(`每步锚词 ${policy.hintPolicy.anchorHintCount} 个`);
  parts.push(TONE_LABELS[policy.hintPolicy.defaultTone]);
  parts.push(`提示最多第 ${policy.hintPolicy.maxHintLevel} 级`);
  if (policy.feedbackPolicy.autoFallbackOnCorrections) {
    parts.push(`连续 ${policy.feedbackPolicy.correctionThreshold} 次纠正自动回退`);
  }
  const label = policy.targetSkillId ? targetLabel(policy.targetSkillId) : '通用教学';
  return `${label}（${isBaseline ? '默认基线' : '个人已确认偏好'}）：${parts.join('；')}`;
}

function baselinePolicyFor(skillId: string | null): ResolvedPolicy['hintPolicy'] & ResolvedPolicy['feedbackPolicy'] {
  const entry = skillId ? getCatalogEntry(skillId) : undefined;
  return {
    ...GLOBAL_HINT_DEFAULTS,
    ...(entry?.manifest.policyDefaults?.hintPolicy ?? {}),
    ...GLOBAL_FEEDBACK_DEFAULTS,
    ...(entry?.manifest.policyDefaults?.feedbackPolicy ?? {}),
  };
}

export interface SkillVersionRow {
  skill_version_id: number | string;
  skill_id: string;
  version: string;
  scope: string;
  user_id: string | null;
  review_state: string;
  is_active: boolean;
  policy_overrides_json: unknown;
  effectiveness_json: unknown;
  source_text: string | null;
  manifest_json: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

const SKILL_VERSION_COLUMNS = `skill_version_id, skill_id, version, scope, user_id, review_state, is_active,
  policy_overrides_json, effectiveness_json, source_text, manifest_json, created_at, updated_at`;

async function getActivePersonalRows(db: DbClient, userId: string): Promise<SkillVersionRow[]> {
  return await db.query<SkillVersionRow>(
    `SELECT ${SKILL_VERSION_COLUMNS}
       FROM skill_versions
      WHERE scope = 'user_personal'
        AND user_id = $1
        AND is_active = TRUE
        AND review_state = 'approved'
      ORDER BY updated_at DESC, skill_version_id DESC`,
    [userId],
  );
}

export async function getResolvedSkillPolicy(
  db: DbClient,
  userId: string,
  skillId: string | null,
): Promise<ResolvedPolicy> {
  const baseline = baselinePolicyFor(skillId);
  let hintPolicy: ResolvedPolicy['hintPolicy'] = {
    selfLocateAttemptsBeforeRevealParagraph: baseline.selfLocateAttemptsBeforeRevealParagraph,
    anchorHintCount: baseline.anchorHintCount,
    defaultTone: baseline.defaultTone,
    maxHintLevel: baseline.maxHintLevel,
  };
  let feedbackPolicy: ResolvedPolicy['feedbackPolicy'] = {
    autoFallbackOnCorrections: baseline.autoFallbackOnCorrections,
    correctionThreshold: baseline.correctionThreshold,
  };
  const domain = skillId ? skillId.split('/')[0] : null;
  let targetSkillId: string | null = skillId;
  let matchedSkillId: string | null = null;
  let rowId: number | null = null;
  let version: string | null = null;
  let source: 'baseline' | 'personal' = 'baseline';

  if (skillId) {
    const rows = await getActivePersonalRows(db, userId);
    const wildcardId = domain ? `${domain}/*` : null;
    const applicable = rows
      .filter((row) => row.skill_id === skillId || (wildcardId !== null && row.skill_id === wildcardId))
      .sort((a, b) => {
        const aExact = a.skill_id === skillId ? 1 : 0;
        const bExact = b.skill_id === skillId ? 1 : 0;
        if (aExact !== bExact) return aExact - bExact; // wildcard first, exact last (applied last)
        return Number(a.skill_version_id) - Number(b.skill_version_id);
      });
    for (const row of applicable) {
      const overrides = parseJsonObject(row.policy_overrides_json);
      hintPolicy = mergeHintPolicy(hintPolicy, overrides.hintPolicy);
      feedbackPolicy = mergeFeedbackPolicy(feedbackPolicy, overrides.feedbackPolicy);
      targetSkillId = row.skill_id;
      matchedSkillId = skillId;
      rowId = Number(row.skill_version_id);
      version = row.version;
      source = 'personal';
    }
  }

  const base: Omit<ResolvedPolicy, 'summary'> = {
    targetSkillId,
    matchedSkillId,
    source,
    rowId,
    version,
    label: targetSkillId ? targetLabel(targetSkillId) : '通用教学',
    hintPolicy,
    feedbackPolicy,
  };
  return { ...base, summary: describeResolvedPolicy(base, source === 'baseline') };
}

export interface ActivePersonalPolicy {
  skillVersionRowId: number;
  targetSkillId: string;
  version: string;
  policyOverrides: TeachingPolicyOverrides;
  effectiveness: Record<string, unknown>;
  updatedAt: string | null;
}

/** Runtime helper: deterministic list of the user's currently active policy_overrides. */
export async function loadActivePersonalPolicies(
  db: DbClient,
  userId: string,
): Promise<ActivePersonalPolicy[]> {
  const rows = await getActivePersonalRows(db, userId);
  return rows.map((row) => ({
    skillVersionRowId: Number(row.skill_version_id),
    targetSkillId: row.skill_id,
    version: row.version,
    policyOverrides: normalizeStoredDraft(row.skill_id, row.policy_overrides_json),
    effectiveness: parseJsonObject(row.effectiveness_json),
    updatedAt: toIso(row.updated_at),
  }));
}

function normalizeStoredDraft(targetSkillId: string, raw: unknown): TeachingPolicyOverrides {
  const obj = parseJsonObject(raw);
  const candidate: Record<string, unknown> = {};
  if ((POLICY_TARGET_IDS as readonly string[]).includes(targetSkillId)) {
    candidate.targetSkillId = targetSkillId;
  } else {
    candidate.targetSkillId = 'general/*';
  }
  const hint = HintPolicySchema.safeParse(parseJsonObject(obj.hintPolicy));
  if (hint.success && Object.keys(hint.data).length > 0) candidate.hintPolicy = hint.data;
  const feedback = FeedbackPolicySchema.safeParse(parseJsonObject(obj.feedbackPolicy));
  if (feedback.success && Object.keys(feedback.data).length > 0) candidate.feedbackPolicy = feedback.data;
  const parsed = TeachingPolicyOverridesSchema.safeParse(candidate);
  return parsed.success
    ? parsed.data
    : { targetSkillId: (POLICY_TARGET_IDS as readonly string[]).includes(targetSkillId)
        ? (targetSkillId as PolicyTargetId)
        : 'general/*' };
}

/* ------------------------------------------------------------------ */
/* 自然语言偏好 → 结构化 policy_overrides（确定性规则，无模型调用）        */
/* ------------------------------------------------------------------ */

const CN_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function parseSmallNumber(raw: string): number | null {
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  if (raw.length === 1 && raw in CN_DIGITS) return CN_DIGITS[raw];
  if (/^十[一二三四五]$/.test(raw)) return 10 + CN_DIGITS[raw[1]];
  if (/^[一二三四五]十$/.test(raw)) return CN_DIGITS[raw[0]] * 10;
  return null;
}

function detectTargetSkill(text: string): PolicyTargetId | null {
  for (const id of SKILL_IDS) if (text.includes(id)) return id;
  if (/干扰项?|distractor/.test(text)) return 'reading/distractor-analysis';
  if (/长难句|句子成分|语法树|主干|从句/.test(text)) return 'reading/sentence-anatomy';
  if (/段落匹配|信息匹配|匹配题|段落定位|标题匹配|小标题|headings/.test(text)) {
    return 'reading/paragraph-matching';
  }
  if (/精听|听写|回听|听力/.test(text)) return 'listening/intensive-listening';
  if (/易混|形近|近义词|单词|词汇|辨析/.test(text)) return 'vocab/confusable-words';
  if (/错题|诊断|专项|薄弱|混合训练/.test(text)) return 'general/mistake-diagnosis-drill';
  if (/阅读|原文|选项|定位|依据|段落号|段落/.test(text)) return 'reading/*';
  if (/音频|倍速/.test(text)) return 'listening/*';
  if (/复习|训练|计划|提高/.test(text)) return 'general/*';
  return null;
}

/**
 * Deterministic parser: converts concise Chinese teaching preferences into
 * structured overrides. Returns null when no stable policy field is recognised.
 */
export function parsePreferenceText(
  rawText: string,
  fallbackTargetSkillId?: string,
): TeachingPolicyOverrides | null {
  const text = rawText.trim().slice(0, 500);
  if (!text) return null;
  const targetSkillId = detectTargetSkill(text) ?? (fallbackTargetSkillId as PolicyTargetId | undefined) ?? null;
  if (!targetSkillId || !(POLICY_TARGET_IDS as readonly string[]).includes(targetSkillId)) return null;

  const hintPolicy: HintPolicy = {};
  const feedbackPolicy: FeedbackPolicy = {};

  const noAutoFallback = /(?:不要|别|不用)(?:自动)?回退/.test(text);
  if (noAutoFallback) {
    feedbackPolicy.autoFallbackOnCorrections = false;
  } else if (
    /(?:连续[^。；;]{0,8})?(?:纠正|说错|答错|不对)[^。；;]{0,14}(?:自动)?(?:回退|恢复默认|降低提示|减少提示|别讲太细)/.test(text)
  ) {
    feedbackPolicy.autoFallbackOnCorrections = true;
    const thresholdMatch = /(?:连续)?\s*([0-9二两三四五])\s*次/.exec(text);
    if (thresholdMatch) {
      const n = parseSmallNumber(thresholdMatch[1]);
      if (n !== null) feedbackPolicy.correctionThreshold = Math.max(1, Math.min(5, n));
    }
  }

  const directNoSelfLocate =
    /(?:不要|别|不用)(?:再)?(?:先)?(?:让)?我?(?:自己)?(?:找|想|试|定位|排除)/.test(text) ||
    /(?<!别)(?<!不要)(?<!不用)直接(?:告诉|说|给我?|提示)(?:我)?(?:段落|哪一段|答案)/.test(text);
  if (directNoSelfLocate) {
    hintPolicy.selfLocateAttemptsBeforeRevealParagraph = 0;
  } else {
    const selfLocateMatch =
      /(?:先|第一)?(?:让|要)?我?自己(?:先)?(?:找|想|试|定位|排除|看|尝试)[^0-9一二两三四五]{0,10}([0-9一二两三四五])\s*次/.exec(text) ??
      /(?:自己|自主)(?:先)?(?:找|想|试|定位|排除|看|尝试)[^0-9一二两三四五]{0,10}([0-9一二两三四五])\s*次/.exec(text) ??
      /先(?:让我?)?(?:自己)?(?:找|想|试|尝试|定位)[^0-9一二两三四五]{0,10}([0-9一二两三四五])\s*次/.exec(text);
    if (selfLocateMatch) {
      const n = parseSmallNumber(selfLocateMatch[1]);
      if (n !== null) hintPolicy.selfLocateAttemptsBeforeRevealParagraph = Math.max(1, Math.min(5, n));
    } else if (/先(?:让|要)?我?自己(?:找|想|试|定位|排除|看)/.test(text)) {
      hintPolicy.selfLocateAttemptsBeforeRevealParagraph = 2;
    }
  }
  if ((hintPolicy.selfLocateAttemptsBeforeRevealParagraph ?? 0) > 0 && !hintPolicy.defaultTone) {
    hintPolicy.defaultTone = 'socratic_first';
  }

  const anchorMatch = /([0-9一二两三四五])\s*个(?:锚词|关键词|提示词|线索)/.exec(text);
  if (anchorMatch) {
    const n = parseSmallNumber(anchorMatch[1]);
    if (n !== null) hintPolicy.anchorHintCount = Math.max(1, Math.min(3, n));
  }

  if (/苏格拉底|先引导|别直接|不要直接|先问/.test(text)) {
    hintPolicy.defaultTone = 'socratic_first';
  } else if (/简洁|简短|少说|精简/.test(text)) {
    hintPolicy.defaultTone = 'concise';
  } else if (/(?<!别)(?<!不要)(?<!不用)(?:直接(?:告诉|说|给|讲)|别绕弯|直说)/.test(text)) {
    hintPolicy.defaultTone = 'direct';
  }

  const maxHintMatch =
    /提示(?:最多|不超过|只到|到)?\s*(?:第)?\s*([1-4一二三四])\s*级/.exec(text) ??
    /最多[^。；;]{0,8}第?\s*([1-4一二三四])\s*级/.exec(text);
  if (maxHintMatch) {
    const n = parseSmallNumber(maxHintMatch[1]);
    if (n !== null) hintPolicy.maxHintLevel = Math.max(1, Math.min(4, n));
  }

  if (Object.keys(hintPolicy).length === 0 && Object.keys(feedbackPolicy).length === 0) return null;
  const parsed = TeachingPolicyOverridesSchema.safeParse({
    targetSkillId,
    ...(Object.keys(hintPolicy).length > 0 ? { hintPolicy } : {}),
    ...(Object.keys(feedbackPolicy).length > 0 ? { feedbackPolicy } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export function describePolicyDraft(draft: TeachingPolicyOverrides): string {
  const label = targetLabel(draft.targetSkillId);
  const parts: string[] = [];
  const h = draft.hintPolicy ?? {};
  if (h.selfLocateAttemptsBeforeRevealParagraph !== undefined) {
    parts.push(
      h.selfLocateAttemptsBeforeRevealParagraph > 0
        ? `先引导你自己找 ${h.selfLocateAttemptsBeforeRevealParagraph} 次原文依据，仍未找到再提示段落号`
        : '直接提示段落号',
    );
  }
  if (h.anchorHintCount !== undefined) parts.push(`每步先给 ${h.anchorHintCount} 个锚词`);
  if (h.defaultTone) parts.push(TONE_LABELS[h.defaultTone]);
  if (h.maxHintLevel !== undefined) parts.push(`提示最多到第 ${h.maxHintLevel} 级`);
  const f = draft.feedbackPolicy ?? {};
  if (f.autoFallbackOnCorrections === false) {
    parts.push('纠正反馈不自动回退');
  } else if (f.autoFallbackOnCorrections === true || f.correctionThreshold !== undefined) {
    parts.push(`连续 ${f.correctionThreshold ?? GLOBAL_FEEDBACK_DEFAULTS.correctionThreshold} 次纠正后自动回退到默认`);
  }
  return `将${label}设为：${parts.join('；')}（确认后生效，可随时在档案页修改或一键回退）`;
}

export interface ResolvedPreferenceProposal {
  draft: TeachingPolicyOverrides;
  targetLabel: string;
  summary: string;
}

/**
 * Resolves natural language and/or structured input into a validated draft.
 * Never writes: the confirmation card shows `summary`, then applyTeachingPreference persists it.
 */
export function resolvePreferenceProposal(input: unknown): ResolvedPreferenceProposal {
  const raw = parseJsonObject(input);
  const naturalLanguage =
    typeof raw.naturalLanguage === 'string'
      ? raw.naturalLanguage
      : typeof raw.text === 'string'
        ? raw.text
        : undefined;

  let targetSkillId: PolicyTargetId | undefined;
  let hintPolicy: HintPolicy | undefined;
  let feedbackPolicy: FeedbackPolicy | undefined;

  if (naturalLanguage && naturalLanguage.trim()) {
    const parsed = parsePreferenceText(naturalLanguage);
    if (parsed) {
      targetSkillId = parsed.targetSkillId;
      if (parsed.hintPolicy) hintPolicy = { ...parsed.hintPolicy };
      if (parsed.feedbackPolicy) feedbackPolicy = { ...parsed.feedbackPolicy };
    }
  }

  if (raw.targetSkillId !== undefined) {
    const targetParsed = z.enum(POLICY_TARGET_IDS).safeParse(raw.targetSkillId);
    if (!targetParsed.success) {
      throw new SkillError('INVALID_PREFERENCE_TARGET', '偏好目标 Skill 不合法', 400);
    }
    targetSkillId = targetParsed.data;
  }
  if (raw.hintPolicy !== undefined) {
    if (!isPlainObject(raw.hintPolicy)) {
      throw new SkillError('INVALID_PREFERENCE_HINT_POLICY', 'hintPolicy 必须为对象', 400);
    }
    const base = hintPolicy ?? {};
    const merged = { ...base, ...raw.hintPolicy };
    const hintParsed = HintPolicySchema.safeParse(merged);
    if (!hintParsed.success) {
      throw new SkillError('INVALID_PREFERENCE_HINT_POLICY', '提示策略字段不合法', 400);
    }
    hintPolicy = hintParsed.data;
  }
  if (raw.feedbackPolicy !== undefined) {
    if (!isPlainObject(raw.feedbackPolicy)) {
      throw new SkillError('INVALID_PREFERENCE_FEEDBACK_POLICY', 'feedbackPolicy 必须为对象', 400);
    }
    const base = feedbackPolicy ?? {};
    const merged = { ...base, ...raw.feedbackPolicy };
    const feedbackParsed = FeedbackPolicySchema.safeParse(merged);
    if (!feedbackParsed.success) {
      throw new SkillError('INVALID_PREFERENCE_FEEDBACK_POLICY', '反馈策略字段不合法', 400);
    }
    feedbackPolicy = feedbackParsed.data;
  }

  const resolvedTarget = targetSkillId ?? (naturalLanguage ? detectTargetSkill(naturalLanguage) : null);
  if (!resolvedTarget) {
    throw new SkillError('INVALID_PREFERENCE_TEXT', '无法识别教学偏好，请说明具体教学方式', 400);
  }

  const hasHint = hintPolicy !== undefined && Object.keys(hintPolicy).length > 0;
  const hasFeedback = feedbackPolicy !== undefined && Object.keys(feedbackPolicy).length > 0;
  if (!hasHint && !hasFeedback) {
    throw new SkillError('INVALID_PREFERENCE_EMPTY', '未识别到可应用的教学偏好项', 400);
  }

  const draftParsed = TeachingPolicyOverridesSchema.safeParse({
    targetSkillId: resolvedTarget,
    ...(hasHint ? { hintPolicy } : {}),
    ...(hasFeedback ? { feedbackPolicy } : {}),
  });
  if (!draftParsed.success) {
    throw new SkillError('INVALID_PREFERENCE_DRAFT', '教学偏好草案不合法', 400);
  }
  const draft = draftParsed.data;
  return {
    draft,
    targetLabel: targetLabel(draft.targetSkillId),
    summary: describePolicyDraft(draft),
  };
}

/* ------------------------------------------------------------------ */
/* 偏好视图 / 持久化 / 回退                                             */
/* ------------------------------------------------------------------ */

export interface SkillPreferenceView {
  id: number;
  targetSkillId: string;
  targetLabel: string;
  version: string;
  reviewState: string;
  isActive: boolean;
  policyOverrides: TeachingPolicyOverrides;
  hintPolicy: HintPolicy | null;
  feedbackPolicy: FeedbackPolicy | null;
  effectiveness: Record<string, unknown>;
  sourceText: string | null;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
}

function skillPreferenceView(row: SkillVersionRow): SkillPreferenceView {
  const policyOverrides = normalizeStoredDraft(row.skill_id, row.policy_overrides_json);
  const raw = parseJsonObject(row.policy_overrides_json);
  let summary: string;
  try {
    summary = describePolicyDraft(policyOverrides);
  } catch {
    summary = `将${targetLabel(row.skill_id)}设为个人偏好`;
  }
  return {
    id: Number(row.skill_version_id),
    targetSkillId: row.skill_id,
    targetLabel: targetLabel(row.skill_id),
    version: row.version,
    reviewState: row.review_state,
    isActive: Boolean(row.is_active),
    policyOverrides,
    hintPolicy: policyOverrides.hintPolicy ?? null,
    feedbackPolicy: policyOverrides.feedbackPolicy ?? null,
    effectiveness: parseJsonObject(row.effectiveness_json),
    sourceText: row.source_text ?? (typeof raw.sourceText === 'string' ? raw.sourceText : null),
    summary,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export async function listSkillPreferences(db: DbClient, userId: string): Promise<SkillPreferenceView[]> {
  const rows = await db.query<SkillVersionRow>(
    `SELECT ${SKILL_VERSION_COLUMNS}
       FROM skill_versions
      WHERE scope = 'user_personal'
        AND user_id = $1
      ORDER BY updated_at DESC, skill_version_id DESC
      LIMIT 100`,
    [userId],
  );
  return rows.map(skillPreferenceView);
}

export interface ApplyTeachingPreferenceResult {
  ok: true;
  preference: SkillPreferenceView;
  applied: true;
}

/**
 * Persists a confirmed personal policy. Each change archives the prior active
 * row for that target, so rollback can restore the previous configuration.
 */
export async function applyTeachingPreference(
  db: DbClient,
  userId: string,
  input: unknown,
): Promise<ApplyTeachingPreferenceResult> {
  const raw = parseJsonObject(input);
  const proposal = resolvePreferenceProposal(input);
  const sourceText =
    (typeof raw.sourceText === 'string' && raw.sourceText.trim().slice(0, 500)) ||
    (typeof raw.naturalLanguage === 'string' && raw.naturalLanguage.trim().slice(0, 500)) ||
    (typeof raw.text === 'string' && raw.text.trim().slice(0, 500)) ||
    proposal.summary.slice(0, 500);
  const version = `p-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const manifest = {
    targetSkillId: proposal.draft.targetSkillId,
    label: proposal.targetLabel,
    summary: proposal.summary,
  };

  const row = await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE skill_versions
          SET is_active = FALSE, review_state = 'archived', updated_at = NOW()
        WHERE scope = 'user_personal'
          AND user_id = $1
          AND skill_id = $2
          AND is_active = TRUE`,
      [userId, proposal.draft.targetSkillId],
    );
    const inserted = await tx.queryOne<SkillVersionRow>(
      `INSERT INTO skill_versions
         (skill_id, version, scope, user_id, review_state, is_active,
          policy_overrides_json, effectiveness_json, source_text, manifest_json)
       VALUES ($1, $2, 'user_personal', $3, 'approved', TRUE, $4::jsonb, '{}'::jsonb, $5, $6::jsonb)
       RETURNING ${SKILL_VERSION_COLUMNS}`,
      [
        proposal.draft.targetSkillId,
        version,
        userId,
        JSON.stringify(proposal.draft),
        sourceText,
        JSON.stringify(manifest),
      ],
    );
    if (!inserted) throw new SkillError('PREFERENCE_WRITE_FAILED', '偏好保存失败', 500);
    return inserted;
  });

  return { ok: true, preference: skillPreferenceView(row), applied: true };
}

export interface RollbackPreferenceResult {
  reverted: true;
  targetSkillId: string;
  activePreference: SkillPreferenceView | null;
}

/** One-click rollback: restore the previous archived policy for this target, or baseline when none exists. */
export async function rollbackPreference(
  db: DbClient,
  userId: string,
  targetSkillId: string,
): Promise<RollbackPreferenceResult> {
  if (!(POLICY_TARGET_IDS as readonly string[]).includes(targetSkillId)) {
    throw new SkillError('INVALID_PREFERENCE_TARGET', '偏好目标 Skill 不合法', 400);
  }
  const result = await db.withTransaction(async (tx) => {
    const rows = await tx.query<SkillVersionRow>(
      `SELECT ${SKILL_VERSION_COLUMNS}
         FROM skill_versions
        WHERE scope = 'user_personal'
          AND user_id = $1
          AND skill_id = $2
        ORDER BY skill_version_id DESC
        FOR UPDATE`,
      [userId, targetSkillId],
    );
    const active = rows.find((row) => Boolean(row.is_active));
    if (!active) {
      return { reverted: true as const, targetSkillId, activePreference: null };
    }
    await tx.execute(
      `UPDATE skill_versions
          SET is_active = FALSE, review_state = 'rejected', updated_at = NOW()
        WHERE skill_version_id = $1`,
      [active.skill_version_id],
    );
    // Restore the most recent archived configuration created before the active one.
    const previous = rows.find(
      (row) =>
        !row.is_active &&
        row.review_state === 'archived' &&
        Number(row.skill_version_id) < Number(active.skill_version_id),
    );
    let activePreference: SkillPreferenceView | null = null;
    if (previous) {
      const restored = await tx.queryOne<SkillVersionRow>(
        `UPDATE skill_versions
            SET is_active = TRUE, review_state = 'approved', updated_at = NOW()
          WHERE skill_version_id = $1
         RETURNING ${SKILL_VERSION_COLUMNS}`,
        [previous.skill_version_id],
      );
      if (restored) activePreference = skillPreferenceView(restored);
    }
    return { reverted: true as const, targetSkillId, activePreference };
  });
  return result;
}

/* ------------------------------------------------------------------ */
/* 反馈效果与自动回退                                                   */
/* ------------------------------------------------------------------ */

export interface ExplanationFeedbackApplied {
  action: 'recorded' | 'correction_recorded' | 'rolled_back';
  targetSkillId: string | null;
  skillVersionRowId: number | null;
  correctionStreak?: number;
  correctionThreshold?: number;
  message: string;
}

export interface RecordExplanationFeedbackResult {
  ok: true;
  feedbackId: string;
  applied: ExplanationFeedbackApplied;
}

async function pickFeedbackRow(
  db: DbClient,
  userId: string,
  skillId: string | undefined,
): Promise<SkillVersionRow | null> {
  const rows = await getActivePersonalRows(db, userId);
  if (rows.length === 0) return null;
  if (!skillId) return rows[0] ?? null;
  const domain = skillId.split('/')[0];
  const exact = rows.find((row) => row.skill_id === skillId);
  if (exact) return exact;
  const wildcard = rows.find((row) => row.skill_id === `${domain}/*`);
  if (wildcard) return wildcard;
  const domainSkillMatch = rows.find((row) => row.skill_id.startsWith(`${domain}/`));
  return domainSkillMatch ?? null;
}

/**
 * Records one-line explanation feedback (user self-report) into learning_events
 * and deterministically updates the matching personal policy's effectiveness.
 * Repeated corrections auto-rollback the personal policy to baseline.
 */
export async function recordExplanationFeedback(
  db: DbClient,
  userId: string,
  rawInput: unknown,
): Promise<RecordExplanationFeedbackResult> {
  const parsed = ExplanationFeedbackSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new SkillError('INVALID_FEEDBACK', '反馈参数不合法', 400);
  }
  const input = parsed.data;
  const targetRow = await pickFeedbackRow(db, userId, input.skillId);
  const resolvedSkillId = input.skillId ?? targetRow?.skill_id ?? null;
  const feedbackId = `fb_${crypto.randomUUID()}`;

  await recordLearningEvent(db, userId, {
    eventId: `evt_${feedbackId}`,
    domain: 'ai',
    eventType: 'ai.explanation_feedback',
    epistemicState: 'self_reported',
    occurredAtMs: Date.now(),
    refs: resolvedSkillId ? { skillId: resolvedSkillId } : {},
    payload: {
      feedback: input.feedback,
      feedbackId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.skillVersion ? { skillVersion: input.skillVersion } : {}),
      ...(targetRow ? { targetSkillId: targetRow.skill_id } : {}),
    },
  });

  if (!targetRow) {
    return {
      ok: true,
      feedbackId,
      applied: {
        action: 'recorded',
        targetSkillId: null,
        skillVersionRowId: null,
        message: '已记录讲解反馈',
      },
    };
  }

  const overrides = normalizeStoredDraft(targetRow.skill_id, targetRow.policy_overrides_json);
  const feedbackPolicy = mergeFeedbackPolicy(GLOBAL_FEEDBACK_DEFAULTS, overrides.feedbackPolicy);
  const threshold = feedbackPolicy.correctionThreshold;
  const prevEff = parseJsonObject(targetRow.effectiveness_json);
  const eff: Record<string, unknown> = { ...prevEff };
  const counts = {
    understood: Number(prevEff.understood ?? 0),
    follow_up: Number(prevEff.follow_up ?? 0),
    user_corrected: Number(prevEff.user_corrected ?? 0),
    skipped: Number(prevEff.skipped ?? 0),
  };
  counts[input.feedback] += 1;
  const nowIso = new Date().toISOString();
  const correctionStreak =
    input.feedback === 'user_corrected'
      ? Number(prevEff.correctionStreak ?? 0) + 1
      : input.feedback === 'understood'
        ? 0
        : Number(prevEff.correctionStreak ?? 0);

  Object.assign(eff, counts, {
    totalFeedback: counts.understood + counts.follow_up + counts.user_corrected + counts.skipped,
    lastFeedback: input.feedback,
    lastFeedbackAt: nowIso,
    correctionStreak,
    ...(input.messageId ? { lastMessageId: input.messageId } : {}),
    ...(input.skillVersion ? { lastSkillVersion: input.skillVersion } : {}),
  });

  if (input.feedback === 'user_corrected' && feedbackPolicy.autoFallbackOnCorrections && correctionStreak >= threshold) {
    eff.rolledBackAt = nowIso;
    eff.rolledBackReason = 'user_corrected';
    await db.execute(
      `UPDATE skill_versions
          SET is_active = FALSE,
              review_state = 'rejected',
              effectiveness_json = $2::jsonb,
              updated_at = NOW()
        WHERE skill_version_id = $1 AND user_id = $3`,
      [targetRow.skill_version_id, JSON.stringify(eff), userId],
    );
    return {
      ok: true,
      feedbackId,
      applied: {
        action: 'rolled_back',
        targetSkillId: targetRow.skill_id,
        skillVersionRowId: Number(targetRow.skill_version_id),
        correctionStreak,
        correctionThreshold: threshold,
        message: '已根据连续纠正反馈回退该偏好到默认策略',
      },
    };
  }

  await db.execute(
    `UPDATE skill_versions
        SET effectiveness_json = $2::jsonb, updated_at = NOW()
      WHERE skill_version_id = $1 AND user_id = $3`,
    [targetRow.skill_version_id, JSON.stringify(eff), userId],
  );
  return {
    ok: true,
    feedbackId,
    applied: {
      action: input.feedback === 'user_corrected' ? 'correction_recorded' : 'recorded',
      targetSkillId: targetRow.skill_id,
      skillVersionRowId: Number(targetRow.skill_version_id),
      ...(input.feedback === 'user_corrected' ? { correctionStreak, correctionThreshold: threshold } : {}),
      message:
        input.feedback === 'user_corrected'
          ? `已记录纠正（连续 ${correctionStreak}/${threshold} 次将自动回退）`
          : '已记录讲解反馈',
    },
  };
}

/* ------------------------------------------------------------------ */
/* 三漏斗两阶段 Skill 选择 + 工具过滤 + 确定性策略执行                    */
/* ------------------------------------------------------------------ */

export type SkillStage = 'self_locate' | 'guide' | 'reveal';

export interface SkillTurnPlan {
  activeSkill: SkillSummary | null;
  /** Always <= MAX_SKILL_SUMMARIES (3); metadata only, never SKILL.md bodies. */
  summaries: SkillSummary[];
  allowedTools: string[];
  policy: ResolvedPolicy;
  stage: SkillStage;
  attemptsUsed: number;
  selfLocateRemaining: number;
  skillId: string | null;
  skillVersion: string | null;
  learningBrief: string;
  systemFragment: string;
  /** Internal: loaded SKILL.md body for the active skill only. */
  skillBody: string;
  maxToolCalls: number | null;
  maxSteps: number | null;
}

export interface SkillTurnInput {
  userId: string;
  message: string;
  clientContext?: Record<string, unknown>;
  workspaceId?: string | null;
}

type DomainScores = Record<SkillDomain, number>;

function inferDomainScores(message: string, ctx: Record<string, unknown>): DomainScores {
  const scores: DomainScores = { reading: 0, listening: 0, vocab: 0, writing: 0, general: 0 };
  const flag = (pattern: RegExp, domain: SkillDomain, weight = 1) => {
    if (pattern.test(message)) scores[domain] += weight;
  };
  flag(/阅读|原文|段落|选项|干扰|长难句|语法|句子成分|匹配题|小标题|同义替换|定位|文章|依据|选词填空|词库|词性/, 'reading');
  flag(/听力|精听|听写|回听|音频|倍速|语速|没听清|听不懂|字幕|录音/, 'listening');
  flag(/单词|词汇|易混|形近|近义词|辨析|词义|背词|忘词|混淆/, 'vocab');
  flag(/作文|写作|翻译|汉译英|批改|润色|升格|范文|立意|语病|中式英语|二稿/, 'writing');
  flag(/错题|诊断|专项|薄弱|提高|复习|训练|计划|总是错|总结/, 'general');

  const route = typeof ctx.route === 'string' ? ctx.route : '';
  if (route) {
    if (/listening/i.test(route)) scores.listening += 2;
    if (/reading|practice|matching|slots/i.test(route)) scores.reading += 2;
    if (/writing/i.test(route)) scores.writing += 3;
    if (/words|vocab/i.test(route)) scores.vocab += 2;
    if (/review|profile|home/i.test(route)) scores.general += 1;
  }
  if (ctx.segmentId || ctx.cueId || ctx.audioState) scores.listening += 3;
  if ((ctx.itemId || ctx.paperId) && !ctx.segmentId && !ctx.audioState && !/writing/i.test(route)) scores.reading += 2;
  if (ctx.selection || ctx.lasso) scores.reading += 1;
  if (ctx.workspaceId) scores.general += 1;
  return scores;
}

function scoreCatalogEntry(
  entry: CatalogEntry,
  message: string,
  ctx: Record<string, unknown>,
  domainScores: DomainScores,
): number {
  let score = domainScores[entry.summary.domain] * 5;
  const loweredMessage = message.toLowerCase();
  if (message.includes(entry.summary.skillId)) score += 50;
  if (loweredMessage.includes(entry.manifest.name.toLowerCase())) score += 30;
  if (message.includes(entry.summary.name)) score += 30;

  for (const keyword of entry.manifest.triggers.keywords) {
    if (keyword && message.includes(keyword)) score += 8;
  }
  const route = typeof ctx.route === 'string' ? ctx.route : '';
  if (route) {
    for (const triggerRoute of entry.manifest.triggers.routes) {
      if (triggerRoute === route || route.startsWith(triggerRoute)) {
        score += 2;
        break;
      }
    }
  }
  if (entry.summary.domain === 'reading' && (ctx.itemId || ctx.paperId) && !ctx.segmentId && !ctx.audioState) {
    score += 3;
  }
  if (entry.summary.domain === 'listening' && (ctx.segmentId || ctx.audioState || ctx.cueId)) {
    score += 5;
  }
  if (entry.summary.domain === 'vocab' && /words|vocab/i.test(route)) score += 4;
  if (entry.summary.domain === 'writing' && /writing/i.test(route)) score += 5;
  return score;
}

function computeStage(policy: ResolvedPolicy, attemptsUsed: number): { stage: SkillStage; remaining: number } {
  const required = policy.hintPolicy.selfLocateAttemptsBeforeRevealParagraph;
  if (required <= 0) return { stage: 'guide', remaining: 0 };
  const remaining = Math.max(0, required - attemptsUsed);
  return { stage: remaining > 0 ? 'self_locate' : 'reveal', remaining };
}

const FOCUS_PAYLOAD_KEYS = [
  'itemId', 'printedNo', 'firstChoice', 'finalChoice', 'changeCount', 'activeThinkSec',
  'preAnswerLookupWords', 'maxHintLevel', 'hintLevel', 'cueReplayCount', 'count',
  'minRate', 'playbackRate', 'subtitleBeforeReveal', 'targetSkillId', 'skillId',
  'timedOut', 'isCorrect',
] as const;
const FOCUS_REF_KEYS = ['itemId', 'paperId', 'segmentId', 'cueId', 'workspaceId'] as const;

function compactFocusItem(item: RecentFocusItem): string {
  const refs: string[] = [];
  for (const key of FOCUS_REF_KEYS) {
    const value = item.refs?.[key];
    if (typeof value === 'string' && value.trim()) refs.push(`${key}=${value.trim().slice(0, 40)}`);
  }
  const payloadParts: string[] = [];
  for (const key of FOCUS_PAYLOAD_KEYS) {
    const value = item.payload?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') payloadParts.push(`${key}=${value.slice(0, 32)}`);
    else if (typeof value === 'number' || typeof value === 'boolean') payloadParts.push(`${key}=${String(value)}`);
    else if (Array.isArray(value)) {
      const list = value
        .filter((entry): entry is string => typeof entry === 'string')
        .slice(0, 4)
        .map((entry) => entry.slice(0, 24));
      if (list.length) payloadParts.push(`${key}=[${list.join(',')}]`);
    }
  }
  const payload = payloadParts.length ? `(${payloadParts.join(',')})` : '';
  return `${item.domain}.${item.eventType}${refs.length ? `@${refs.join(',')}` : ''}${payload}`;
}

interface FourDimensionProfileBrief {
  dims: {
    independentMastery: {
      sampleLevel: string;
      k: number;
      n: number;
      rate: number | null;
      grade: string | null;
    };
    aidDependency: {
      distribution: Array<{ aidType: string; count: number }>;
    };
    memoryRetention: {
      trackedWords: number;
      reviewedWords: number;
      lapseDistribution: { twoPlus: number };
    };
    crossMaterialTransfer: {
      independentMaterials: number;
      stable: boolean;
    };
  };
}

function profileBriefLine(profile: FourDimensionProfileBrief): string {
  const dims = profile.dims;
  const mastery = dims.independentMastery;
  const rate = mastery.rate === null ? '—' : `${Math.round(mastery.rate * 100)}%`;
  const aidTop = dims.aidDependency.distribution
    .filter((item) => item.count > 0)
    .slice(0, 3)
    .map((item) => `${item.aidType}:${item.count}`)
    .join('/') || '无';
  const retention = dims.memoryRetention;
  const transfer = dims.crossMaterialTransfer;
  return [
    `独立掌握:${mastery.sampleLevel} ${mastery.k}/${mastery.n}(${rate}${mastery.grade ? `/${mastery.grade}` : ''})`,
    `辅助依赖:${aidTop}`,
    `词汇保持:词${retention.trackedWords}/复${retention.reviewedWords}/遗忘2+ ${retention.lapseDistribution.twoPlus}`,
    `跨材料:${transfer.independentMaterials}篇(${transfer.stable ? '已稳定' : '未稳定'})`,
  ].join('；');
}

function clampBrief(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= LEARNING_BRIEF_MAX_CHARS) return compact;
  return `${compact.slice(0, LEARNING_BRIEF_MAX_CHARS - 1)}…`;
}

async function buildLearningBrief(
  db: DbClient,
  userId: string,
  activeSkillId: string | null,
  policy: ResolvedPolicy,
): Promise<string> {
  const [learningContext, profile] = await Promise.all([
    getLearningContext(db, userId),
    computeFourDimensionProfile(db, userId),
  ]);
  const parts: string[] = [];
  if (learningContext.recordingPaused) {
    parts.push('【学习简报】记录已暂停（不读取近期行为）');
  } else {
    const focus = learningContext.recentFocus;
    const wantedDomain = activeSkillId ? activeSkillId.split('/')[0] : null;
    const relevant =
      wantedDomain && ['reading', 'listening', 'vocab'].includes(wantedDomain)
        ? focus.filter((item) => item.domain === wantedDomain)
        : focus;
    const picked = (relevant.length > 0 ? relevant : focus).slice(0, 2);
    const joined = picked.length ? picked.map(compactFocusItem).join('; ') : '暂无';
    const focusText = joined.length > 210 ? `${joined.slice(0, 209)}…` : joined;
    parts.push(`【学习简报】最近焦点:${focusText}`);
  }
  parts.push(`【个人策略】${policy.summary}`);
  parts.push(`【四维画像】${profileBriefLine(profile)}`);
  return clampBrief(parts.join('\n'));
}

function composeSystemFragment(plan: SkillTurnPlan): string {
  const lines: string[] = [];
  if (plan.activeSkill) {
    lines.push(`【当前 Skill】${plan.activeSkill.skillId}@${plan.activeSkill.version}（${plan.activeSkill.name}）`);
    lines.push(`【Skill 规则（按需加载）】\n${plan.skillBody}`);
  } else {
    lines.push('【当前 Skill】无匹配专项 Skill，按通用苏格拉底引导。');
  }
  lines.push(`【个人策略】${plan.policy.summary}`);
  if (plan.stage === 'self_locate') {
    lines.push(
      `【阶段约束】自主定位阶段：剩余 ${plan.selfLocateRemaining} 次尝试。只引导方法或追问依据，禁止给出段落号、段落位置、答案字母、依据句或会泄露它们的标注；工具返回已由服务端确定性脱敏。`,
    );
  } else if (plan.stage === 'reveal') {
    lines.push('【阶段约束】自主定位次数已用完：可以给出段落定位与依据对照，但仍不替学生作答。');
  } else {
    lines.push('【阶段约束】正常引导阶段：遵守个人策略的提示梯度与语气。');
  }
  if (plan.summaries.length > 0) {
    lines.push(
      `【候选 Skill 摘要（最多 ${MAX_SKILL_SUMMARIES} 个）】\n${plan.summaries
        .map((summary) => `- ${summary.skillId}：${summary.description}`)
        .join('\n')}`,
    );
  }
  return lines.join('\n');
}

function resolveFallbackAllowedTools(message: string, ctx: Record<string, unknown>): string[] {
  const base: string[] = Array.from(DEFAULT_ALLOWED_TOOLS);
  const route = typeof ctx.route === 'string' ? ctx.route : '';
  const hasSegment = typeof ctx.segmentId === 'string' && ctx.segmentId.trim().length > 0;
  const hasPaperContext =
    Boolean(ctx.itemId || ctx.materialId || ctx.segmentId || ctx.paperId) ||
    /\/(practice|matching|listening|writing|slots)/i.test(route);

  const replaceTool = (preferred: string, victims: string[]) => {
    if (base.includes(preferred)) return;
    for (const victim of victims) {
      const idx = base.indexOf(victim);
      if (idx !== -1) {
        base[idx] = preferred;
        return;
      }
    }
    if (base.length < MAX_TOOLS_PER_TURN) base.push(preferred);
  };

  if (hasSegment || /\/listening/i.test(route)) {
    replaceTool('audio_play_cue_loop', ['study_plan_create', 'drill_create_temp_practice']);
    replaceTool('audio_set_rate', ['drill_create_temp_practice', 'propose_teaching_preference']);
  }
  if (/(记住|记下来|帮我记|长期记忆|记录偏好)/.test(message)) {
    replaceTool('memory_save_fact', ['drill_create_temp_practice', 'study_plan_create']);
  }
  if (/(清除标注|清掉标注|取消标注|恢复原页|关闭讲解标注|清空标注)/.test(message) && hasPaperContext) {
    replaceTool('clear_teaching_scene', ['study_plan_create', 'drill_create_temp_practice']);
  }
  if (/(学情|学习总结|薄弱|正确率|成绩分析|最近表现)/.test(message)) {
    replaceTool('get_learning_summary', hasPaperContext ? ['study_plan_create'] : ['present_teaching_scene', 'study_plan_create']);
  }
  if (/(生词本|背词|词汇量|查词统计|生词总结)/.test(message)) {
    replaceTool('get_vocab_summary', ['study_plan_create', 'drill_create_temp_practice']);
  }
  if (/(个人解析|保存我的解析|覆盖解析|专属解析)/.test(message)) {
    replaceTool('guidance_save_personal_override', ['study_plan_create', 'drill_create_temp_practice']);
  }

  return base.slice(0, MAX_TOOLS_PER_TURN);
}

/**
 * Per-turn Skill resolution: funnel 1 metadata surface filter, funnel 2 keyword/route
 * scoring, funnel 3 top-3 summaries; stage 2 loads only the active SKILL.md body.
 */
export async function planSkillTurn(db: DbClient, input: SkillTurnInput): Promise<SkillTurnPlan> {
  const catalog = loadCatalogInternal();
  const message = String(input.message ?? '').trim().slice(0, 2000);
  const ctx = parseJsonObject(input.clientContext);
  if (input.workspaceId) ctx.workspaceId = input.workspaceId;
  const domainScores = inferDomainScores(message, ctx);

  // Funnel 1-2: route/domain metadata filter + deterministic scoring.
  const scored = catalog
    .map((entry) => ({ entry, score: scoreCatalogEntry(entry, message, ctx, domainScores) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => (b.score - a.score) || (a.entry.order - b.entry.order));

  // Funnel 3: at most 3 summaries; active skill is the strongest match above threshold.
  const summaries = scored.slice(0, MAX_SKILL_SUMMARIES).map((item) => ({ ...item.entry.summary }));
  const activeEntry = scored.length > 0 && scored[0].score >= 4 ? scored[0].entry : undefined;
  const activeSkill = activeEntry ? { ...activeEntry.summary } : null;
  const skillId = activeSkill?.skillId ?? null;

  if (!input.userId) throw new SkillError('MISSING_USER_ID', '缺少用户身份', 400);
  const policy = await getResolvedSkillPolicy(db, input.userId, skillId);
  const allowedTools = (
    activeEntry
      ? activeEntry.manifest.tools
      : resolveFallbackAllowedTools(message, ctx)
  ).slice(0, MAX_TOOLS_PER_TURN);
  const skillBody = activeEntry ? loadSkillBody(activeEntry.summary.skillId) : '';
  const learningBrief = await buildLearningBrief(db, input.userId, skillId, policy);
  const { stage, remaining } = computeStage(policy, 0);

  const plan: SkillTurnPlan = {
    activeSkill,
    summaries,
    allowedTools,
    policy,
    stage,
    attemptsUsed: 0,
    selfLocateRemaining: remaining,
    skillId,
    skillVersion: activeSkill?.version ?? null,
    learningBrief,
    systemFragment: '',
    skillBody,
    maxToolCalls: activeEntry?.manifest.limits?.maxToolCalls ?? null,
    maxSteps: activeEntry?.manifest.limits?.maxSteps ?? null,
  };
  plan.systemFragment = composeSystemFragment(plan);
  return plan;
}

/**
 * Advances the deterministic self-locate policy. Call this AFTER each completed
 * model step (never before the first step), then re-filter tools for the next step.
 */
export function advanceSkillPolicy(plan: SkillTurnPlan): SkillTurnPlan {
  if (plan.stage !== 'self_locate') return plan;
  const required = plan.policy.hintPolicy.selfLocateAttemptsBeforeRevealParagraph;
  const attemptsUsed = Math.min(required, plan.attemptsUsed + 1);
  const { stage, remaining } = computeStage(plan.policy, attemptsUsed);
  const next: SkillTurnPlan = {
    ...plan,
    attemptsUsed,
    stage,
    selfLocateRemaining: remaining,
    summaries: plan.summaries.map((summary) => ({ ...summary })),
    allowedTools: [...plan.allowedTools],
  };
  next.systemFragment = composeSystemFragment(next);
  return next;
}

/** Deterministic whitelist + hard cap: the model never sees more than 10 tools. */
export function filterToolsForSkill<T extends { name: string }>(specs: T[], plan: SkillTurnPlan): T[] {
  const whitelist = plan.allowedTools.length > 0 ? plan.allowedTools : Array.from(DEFAULT_ALLOWED_TOOLS);
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const picked: T[] = [];
  const seen = new Set<string>();
  for (const name of whitelist) {
    if (picked.length >= MAX_TOOLS_PER_TURN) break;
    if (seen.has(name)) continue;
    const spec = byName.get(name);
    if (!spec) continue;
    picked.push(spec);
    seen.add(name);
  }
  return picked;
}

const PARAGRAPH_LOCATOR_RE =
  /(?:第\s*[0-9一二两三四五六七八九十]+\s*(?:段|自然段|节)|段落\s*(?:[0-9一二两三四五六七八九十]+|#\d+)|(?:paragraph|para\.?)\s*#?\s*\d+)/giu;
const ANSWER_REVEAL_RE =
  /(?:答案(?:是|为|选|应为)?\s*[A-D]\b|正确选项(?:是|为)?\s*[A-D]\b|应该选\s*[A-D]\b|(?:选|选择)\s*[A-D]\s*项?)/giu;

/** Scrubs paragraph locators / answer letters during the deterministic self-locate stage. */
export function scrubSkillText(plan: SkillTurnPlan, text: string): string {
  if (plan.stage !== 'self_locate' || typeof text !== 'string' || !text) return text;
  return text
    .replace(PARAGRAPH_LOCATOR_RE, '（请先自己定位原文依据）')
    .replace(ANSWER_REVEAL_RE, '（请先自己核对原文依据）');
}

const SELF_LOCATE_SENSITIVE_KEYS = new Set([
  'answerkey',
  'correctanswer',
  'answer',
  'answers',
  'evidenceexcerpt',
  'evidencelocationlabel',
  'evidencesentenceids',
  'evidencecueids',
  'reviewedexplanationzh',
  'optionswithanalysis',
  'analysiszh',
  'evidencerelation',
  'evidence',
  'evidencequote',
  'evidencetext',
  'evidencelines',
  'paragraphid',
  'paragraphids',
  'sentenceid',
  'sentenceids',
  'focusanchor',
  'location',
  'explanation',
  'explanationmd',
  'paragraphlabel',
  'paragraphno',
  'paragraphindex',
  'listeningcues',
  'listeningtranscript',
  'highlightoptionkey',
  'circlequote',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSceneLike(value: unknown): boolean {
  return isPlainObject(value) && Array.isArray(value.steps) && typeof value.sceneId === 'string';
}

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneJson(item)) as unknown as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneJson(item);
    return out as T;
  }
  return value;
}

function scrubSceneSelfLocate(plan: SkillTurnPlan, scene: Record<string, unknown>): Record<string, unknown> {
  const next = cloneJson(scene);
  const steps = Array.isArray(next.steps) ? next.steps : [];
  next.steps = steps.map((rawStep) => {
    if (!isPlainObject(rawStep)) return rawStep;
    const step: Record<string, unknown> = { ...rawStep };
    step.title = typeof step.title === 'string' ? scrubSkillText(plan, step.title) : step.title;
    step.narration =
      typeof step.narration === 'string'
        ? scrubSkillText(plan, step.narration) || '请先自己回到原文定位依据。'
        : step.narration;
    step.overlays = [];
    delete step.focusAnchor;
    delete step.card;
    delete step.pageActions;
    if (isPlainObject(step.crossPageFallback)) {
      const fallback: Record<string, unknown> = { ...step.crossPageFallback };
      delete fallback.highlightOptionKey;
      delete fallback.circleQuote;
      if (typeof fallback.badge === 'string') fallback.badge = scrubSkillText(plan, fallback.badge);
      if (typeof fallback.relationHint === 'string') {
        fallback.relationHint = scrubSkillText(plan, fallback.relationHint);
      }
      step.crossPageFallback = fallback;
    }
    return step;
  });
  return next;
}

function scrubValueSelfLocate(plan: SkillTurnPlan, value: unknown): unknown {
  if (typeof value === 'string') return scrubSkillText(plan, value);
  if (Array.isArray(value)) return value.map((item) => scrubValueSelfLocate(plan, item));
  if (!isPlainObject(value)) return value;
  if (isSceneLike(value)) return scrubSceneSelfLocate(plan, value);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (SELF_LOCATE_SENSITIVE_KEYS.has(key.toLowerCase())) continue;
    if (key.toLowerCase() === 'scene' && isPlainObject(item) && isSceneLike(item)) {
      out[key] = scrubSceneSelfLocate(plan, item);
      continue;
    }
    out[key] = scrubValueSelfLocate(plan, item);
  }
  return out;
}

/**
 * Deterministic tool-result firewall for the self-locate stage: strips answers,
 * evidence and paragraph/sentence anchors from server tool results and scenes.
 */
export function applySkillPolicyToToolResult(
  plan: SkillTurnPlan,
  _toolName: string,
  _args: unknown,
  result: unknown,
): unknown {
  if (plan.stage !== 'self_locate') return result;
  const scrubbed = scrubValueSelfLocate(plan, result);
  if (isPlainObject(scrubbed)) {
    if (isSceneLike(scrubbed)) return scrubbed;
    return {
      ...scrubbed,
      policyApplied: {
        stage: 'self_locate',
        selfLocateRemaining: plan.selfLocateRemaining,
        redacted: true,
      },
    };
  }
  return scrubbed;
}

/* ------------------------------------------------------------------ */
/* 供 Runtime 注册的写确认工具                                          */
/* ------------------------------------------------------------------ */

export function buildSkillToolSpecs(): TutorToolSpec[] {
  return [
    {
      name: 'propose_teaching_preference',
      description:
        '当用户表达长期教学偏好（例如“以后讲阅读先让我自己找两次依据”）时，调用本工具提出结构化个人教学偏好草案；经用户在确认卡片点击确认后生效，可随时在学习档案页修改或一键回退。',
      side: 'server',
      domain: 'core',
      risk: 'write_confirm',
      isWriteTool: true,
      idempotent: true,
      inputSchema: ProposeTeachingPreferenceInputSchema,
      inputJsonSchema: zodToJsonSchema(ProposeTeachingPreferenceInputSchema, {
        target: 'jsonSchema7',
        $refStrategy: 'none',
      }) as Record<string, unknown>,
      confirmationSummary: (args) => {
        try {
          return resolvePreferenceProposal(args).summary;
        } catch {
          return '保存个人教学偏好（确认后生效，可随时在档案页修改或回退）。';
        }
      },
      execute: async (args, ctx) => {
        return await applyTeachingPreference(ctx.db, ctx.userId, args);
      },
    },
  ];
}

/* ------------------------------------------------------------------ */
/* HTTP 路由（exam lock 期间统一 423）                                   */
/* ------------------------------------------------------------------ */

const proposeBodySchema = z
  .object({
    text: z.string().trim().min(2).max(500).optional(),
    naturalLanguage: z.string().trim().min(2).max(500).optional(),
    targetSkillId: z.enum(POLICY_TARGET_IDS).optional(),
    hintPolicy: HintPolicySchema.optional(),
    feedbackPolicy: FeedbackPolicySchema.optional(),
    sourceText: z.string().trim().max(500).optional(),
  })
  .strict();

const rollbackBodySchema = z.object({ targetSkillId: z.enum(POLICY_TARGET_IDS) }).strict();

function requireUserId(req: FastifyRequest): string {
  const auth = getRequestAuth(req);
  if (auth?.userId) return auth.userId;
  return currentUserId();
}

function sendSkillError(reply: { code: (status: number) => { send: (body: unknown) => unknown } }, error: unknown): unknown {
  const err = error as Error & { statusCode?: number; code?: string };
  const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 500;
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]+$/.test(err.code) ? err.code : 'SKILL_ERROR';
  return reply.code(statusCode).send({
    error: code,
    message: statusCode === 500 ? '教学策略服务暂时不可用' : err?.message ?? '教学策略请求失败',
  });
}

export function registerSkillRoutes(app: FastifyInstance, db: DbClient): void {
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS') return;
    const pathname = req.url.split('?')[0];
    if (!pathname.startsWith('/api/ai/skills')) return;
    let userId: string;
    try {
      userId = requireUserId(req);
    } catch {
      return; // auth hook handles unauthenticated requests
    }
    if (!userId) return;
    if (await hasInProgressExam(db, userId)) {
      return reply.code(423).send({
        error: 'EXAM_IN_PROGRESS_LOCKED',
        code: 'EXAM_IN_PROGRESS_LOCKED',
        message: '模考进行中，教学 Skill 与个性化偏好接口已锁定。',
      });
    }
  });

  // Catalog metadata (stage-1 summaries only; SKILL.md body is never sent here).
  app.get('/api/ai/skills', async () => {
    return {
      skills: skillCatalog(),
      targets: POLICY_TARGET_OPTIONS,
    };
  });

  app.get('/api/ai/skills/preferences', async (req, reply) => {
    try {
      const userId = requireUserId(req);
      const preferences = await listSkillPreferences(db, userId);
      return {
        preferences,
        targets: POLICY_TARGET_OPTIONS,
        catalog: skillCatalog(),
      };
    } catch (error) {
      return sendSkillError(reply, error);
    }
  });

  // Deterministic natural-language -> structured policy preview (no write, no model).
  app.post('/api/ai/skills/preferences/propose', async (req, reply) => {
    const parsed = proposeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    try {
      requireUserId(req);
      const proposal = resolvePreferenceProposal(parsed.data);
      return {
        proposal: {
          ...proposal.draft,
          targetLabel: proposal.targetLabel,
          summary: proposal.summary,
        },
      };
    } catch (error) {
      return sendSkillError(reply, error);
    }
  });

  // Confirmation endpoint: persist the reviewed draft as an active approved policy.
  app.post('/api/ai/skills/preferences', async (req, reply) => {
    const parsed = proposeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    try {
      const userId = requireUserId(req);
      const result = await applyTeachingPreference(db, userId, parsed.data);
      return reply.code(201).send(result);
    } catch (error) {
      return sendSkillError(reply, error);
    }
  });

  // One-click rollback to previous confirmed policy (or baseline when none).
  app.post('/api/ai/skills/preferences/rollback', async (req, reply) => {
    const parsed = rollbackBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    try {
      const userId = requireUserId(req);
      const result = await rollbackPreference(db, userId, parsed.data.targetSkillId);
      return result;
    } catch (error) {
      return sendSkillError(reply, error);
    }
  });

  // One-line explanation feedback; deterministically updates policy effectiveness / auto-rollback.
  app.post('/api/ai/skills/feedback', async (req, reply) => {
    const parsed = ExplanationFeedbackSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    try {
      const userId = requireUserId(req);
      return await recordExplanationFeedback(db, userId, parsed.data);
    } catch (error) {
      return sendSkillError(reply, error);
    }
  });
}
