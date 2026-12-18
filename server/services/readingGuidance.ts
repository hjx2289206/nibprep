import crypto from 'node:crypto';
import type { DbClient } from '../db/database.js';
import { currentUserId } from '../auth/identity.js';
import type { ReadingFixtureQuestion } from '../../shared/runtimeContent.js';

export interface ReadingParaphrase {
  phrase: string;
  equivalent: string;
  note: string;
}

export interface ReadingGuidance {
  paraphrases: ReadingParaphrase[];
  explanation: string;
}

export const SYSTEM_GUIDANCE_PAPER_ID = 'CET4-2025-12-1';
export const SYSTEM_GUIDANCE_SOURCE_KIND = 'system_authored_unreviewed';
export const SYSTEM_GUIDANCE_REVIEW_STATE = 'unreviewed';

/**
 * Legacy demo fixture guidance stays local and never enters item_guidance_versions.
 * The ten 2025-12-1 careful-reading items are seeded once at first real source import,
 * bound to the actual first paper version.
 */
const DEMO_GUIDANCE_BY_ITEM_ID: Record<string, ReadingGuidance> = {
  'reading-46': {
    paraphrases: [
      {
        phrase: 'extend',
        equivalent: 'make something longer / lengthen',
        note: '题干问延长开放时间的原因，需要在原文寻找明确的目的表达。',
      },
      {
        phrase: 'opening hours',
        equivalent: 'the times during which a place is open',
        note: '注意区分“延长开放时间”的目的与“图书馆本来受游客欢迎”的事实。',
      },
    ],
    explanation:
      '题干问图书馆为什么延长开放时间。第二段第二句用 so that 引出目的：让学生下班后还能学习，after work 对应 working students，故答案为 B。A 项借第一句“图书馆受游客欢迎”制造干扰，但受欢迎不是延长开放时间的目的；C 项的削减员工成本和 D 项的筹备节日均无原文依据。',
  },
};

interface SystemGuidanceSeed {
  itemId: string;
  guidanceId: string;
  paraphrases: ReadingParaphrase[];
  explanation: string;
}

const SYSTEM_GUIDANCE_SEED: SystemGuidanceSeed[] = [
  {
    itemId: 'CET4-2025-12-1-46',
    guidanceId: 'guidance-CET4-2025-12-1-46-v1',
    paraphrases: [
      {
        phrase: 'timing',
        equivalent: 'when something is done / the time chosen for an action',
        note: '题干问的是行为发生的时间点，而不是行为种类本身。',
      },
      {
        phrase: 'behaviors',
        equivalent: 'actions people take, such as exercise or eating',
        note: '结合日常活动理解，可具体化为锻炼、进食等行为。',
      },
    ],
    explanation:
      '题干问文章告诉我们行为时机（如锻炼、进食的时间安排）有什么影响。第一段在说明人体功能遵循昼夜节律后指出，行为时机能显著影响健康，significantly influence 与 considerable impact 同义，故答案为 A。B 项把“昼夜节律影响人体功能”倒置成“行为时机限制我们”；C 项混淆了“人体功能遵循节律”与“行为时机要求我们遵循”；D 项用 all 把范围绝对化。',
  },
  {
    itemId: 'CET4-2025-12-1-47',
    guidanceId: 'guidance-CET4-2025-12-1-47-v1',
    paraphrases: [
      {
        phrase: 'a 24-hour time period',
        equivalent: 'a full day and night',
        note: '这里的时间范围是一昼夜，不是服药后的某一个时刻。',
      },
      {
        phrase: 'modify',
        equivalent: 'change / alter something',
        note: '留意 modify 的主语和宾语：谁改变谁？',
      },
    ],
    explanation:
      '题干问作者如何描述体内的蛋白质。第二段说明药物所针对的特定蛋白质在一天24小时内对药物的反应会有所不同，react differently 对应 reaction changes during the day-night cycle，故答案为 C。A 项主客倒置，原文是药物被设计来改变蛋白质；B 项把按时服药可减少副作用误安到蛋白质身上；D 项“蛋白质自身设计决定反应差异”文中没有依据。',
  },
  {
    itemId: 'CET4-2025-12-1-48',
    guidanceId: 'guidance-CET4-2025-12-1-48-v1',
    paraphrases: [
      {
        phrase: 'prescribing medicine',
        equivalent: 'ordering or deciding on medicine for a patient',
        note: '题干问医生开药时的通常做法，而不是患者如何自行服药。',
      },
      {
        phrase: 'doctors',
        equivalent: 'physicians / medical practitioners',
        note: '注意题干主语是医生这一群体，不是患者或药品生产商。',
      },
    ],
    explanation:
      '题干问医生给患者开药时通常会怎么做。第三段首句指出医生很少考虑服药的最佳时间，rarely consider 对应 give little thought to，即很少为了让药效最大化而安排服药时间，故答案为 A。B 项把“最佳服药时间”偷换成“哪种药对哪位患者更有效”；C 项的24小时副作用告知和 D 项的药厂说明都属原文未提。',
  },
  {
    itemId: 'CET4-2025-12-1-49',
    guidanceId: 'guidance-CET4-2025-12-1-49-v1',
    paraphrases: [
      {
        phrase: 'advise patients to take',
        equivalent: 'direct patients to use a medicine',
        note: '题干问的是医生提出这种服药时间安排的目的。',
      },
      {
        phrase: 'in the morning or in the evening',
        equivalent: 'at the start or at the end of the day',
        note: '这只是服药时段的具体化，判断目的时要回到原文的因果表述。',
      },
    ],
    explanation:
      '题干问医生建议多数药物在早晚服用的目的。第三段末句说明这样做主要是为了保证患者的依从性（compliance），也就是让患者按医嘱服药，与 take the drugs as instructed 同义，故答案为 B。A 项利用 compliance 与 complaints 的形近混淆；C 项与“多数药物尚未研究24小时差异”相悖；D 项与医生很少考虑最佳药效时机相悖。',
  },
  {
    itemId: 'CET4-2025-12-1-50',
    guidanceId: 'guidance-CET4-2025-12-1-50-v1',
    paraphrases: [
      {
        phrase: 'suggest near the end of the passage',
        equivalent: 'propose in the final part of the passage',
        note: '注意定位作者在结尾提出的主张，而不是前文陈述的现状。',
      },
      {
        phrase: 'administer treatments',
        equivalent: 'give or carry out medical treatment',
        note: 'administer 在此表示“给药、实施治疗”，不是“管理”。',
      },
    ],
    explanation:
      '题干问作者在文章结尾提出的建议。末段首句明确表示需要更多研究来确定不同疾病的最佳治疗时机，conducting more studies 对应 more research is needed，故答案为 C。A 项只是前文提到医生开药时忽略时机的事实，不是末段建议；B 项的“降低治疗复杂度”无原文依据；D 项把“研究最佳给药时机”偷换为“寻找最有效的药物”。',
  },
  {
    itemId: 'CET4-2025-12-1-51',
    guidanceId: 'guidance-CET4-2025-12-1-51-v1',
    paraphrases: [
      {
        phrase: 'economics professor',
        equivalent: 'economist / specialist in economics',
        note: '题干用身份全称，原文可能用简称或职业名称。',
      },
      {
        phrase: 'continuing to work',
        equivalent: 'staying in a job / not stopping work yet',
        note: '关注两人继续工作的理由，而非他们是否赞成推迟退休。',
      },
    ],
    explanation:
      '题干问经济学家和理发师的情况。第一段指出经济学家计划继续工作是因为她愿意，理发师同意继续工作但原因不同——她需要钱，因此两人继续工作的理由不同，答案为 A。B 项称两人都工作到70多岁，原文未提；C 项说两人满意财务状况，与理发师需要钱矛盾；D 项说两人对推迟退休持不同看法，但原文是理发师 agreed，两人对继续工作本身态度一致。',
  },
  {
    itemId: 'CET4-2025-12-1-52',
    guidanceId: 'guidance-CET4-2025-12-1-52-v1',
    paraphrases: [
      {
        phrase: 'delay retirement',
        equivalent: 'postpone stopping work / keep working longer',
        note: '找出有关继续工作的表述，再区分原因和结果。',
      },
      {
        phrase: 'in the private sector',
        equivalent: 'in privately owned companies rather than state ones',
        note: '这是限定范围，不能把只适用于特定部门的情况扩大为普遍现象。',
      },
    ],
    explanation:
      '题干问人们延迟退休的原因之一。第三段把多年实际工资增长缓慢（real wages 的缓慢上升意味着购买力增长放缓）列为财务原因之一，与 C 项同义，故答案为 C。A 项把 less labor-intensive（体力强度较低）错换成“智力挑战较低”；B 项的私营部门适合老年人的岗位增加原文未提；D 项把原文限定在 private sector 的传统养老金变化扩大为所有人的普遍情况。',
  },
  {
    itemId: 'CET4-2025-12-1-53',
    guidanceId: 'guidance-CET4-2025-12-1-53-v1',
    paraphrases: [
      {
        phrase: 'general trend',
        equivalent: 'overall pattern across different groups',
        note: '题干问整体统计趋势，需要比较不同群体在数据中的比例关系。',
      },
      {
        phrase: 'more likely to',
        equivalent: 'have a greater tendency to / be more probable to',
        note: '注意比较的是哪一维度的群体，不要被其他维度的干扰项带偏。',
      },
    ],
    explanation:
      '题干问延迟退休的总体趋势。第五段按受教育程度比较：本科学历者进入70多岁仍在工作的比例接近20%，部分大学学历约15%，高中及以下约10%，学历越高越可能延迟退休，故答案为 D。A 项把“按学历分层”偷换为“按收入分层”；B 项的 job satisfaction 不是该段给出的统计趋势；C 项原文只提到退休后的孤立感在男性中更明显，并未比较男女延迟退休比例。',
  },
  {
    itemId: 'CET4-2025-12-1-54',
    guidanceId: 'guidance-CET4-2025-12-1-54-v1',
    paraphrases: [
      {
        phrase: 'chief reason',
        equivalent: 'main cause / primary reason',
        note: '看到 more for … than for … 时，注意区分主要原因和次要原因。',
      },
      {
        phrase: 'college-educated workers',
        equivalent: 'workers who have received a college education',
        note: '定位特定受教育群体的观点，不要扩大为所有劳动者。',
      },
    ],
    explanation:
      '题干问按经济学家的说法，受过大学教育的劳动者延迟退休的主要原因。第六段指出这类劳动者留在劳动力市场更多是为了社交收益（social benefits，避免 isolation 和 loneliness），而非财务原因，对应 staying connected socially，故答案为 B。A 项与“更多为社交而非财务原因”相反；C 项的专业贡献原文未提；D 项的社保缴费属无中生有。',
  },
  {
    itemId: 'CET4-2025-12-1-55',
    guidanceId: 'guidance-CET4-2025-12-1-55-v1',
    paraphrases: [
      {
        phrase: 'manual work',
        equivalent: 'physical labor / work using bodily effort',
        note: '原文可能用 physical jobs 等近义表达，需先识别同义替换。',
      },
      {
        phrase: 'financial troubles',
        equivalent: 'money difficulties',
        note: '注意区分“部分人因经济原因继续工作”与“所有体力劳动者都有财务困难”。',
      },
    ],
    explanation:
      '题干问文章如何描述从事体力劳动的人。末段指出体力岗位的劳动者更可能期待退休，look forward to retiring 对应 anticipate retirement，故答案为 D。A 项“退休后享乐”是对期待退休的过度引申；B 项把部分留下者出于经济原因继续工作扩大成所有体力劳动者都有财务麻烦；C 项原文并未直接断言他们普遍不喜欢自己的工作。',
  },
];

export const SYSTEM_GUIDANCE_ITEM_IDS = SYSTEM_GUIDANCE_SEED.map((seed) => seed.itemId);

/**
 * Baseline SHA-256 of the reviewed source text (item stem/options/answer/evidence and
 * linked passage paragraph sentences) that the ten guidance entries were authored
 * against. Seeding refuses to bind guidance when current item/material text differs.
 */
export const SYSTEM_GUIDANCE_CONTENT_SHA256: Readonly<Record<string, string>> = {
  'CET4-2025-12-1-46': 'c703e5720386be5071d2c665234aabf7cb27c4eb8ed67ddc13d2cc2c5ae1df5e',
  'CET4-2025-12-1-47': 'f93bae102f19e32090dc219720a39f498f1d0dd71b095622fdffd15a17a61f90',
  'CET4-2025-12-1-48': '873a0617e5c9e20a7b893e64c2d1a0af8c3d5f5d5369234d8e62f7fdfbd18208',
  'CET4-2025-12-1-49': '6224c076100f0607634fa1299a2f92fe6662a8f1d907f7202ab7a2e3bfbcd3e4',
  'CET4-2025-12-1-50': 'e2ae0eef3f4193018944932324a8742d0f620d185428e768a044c40d409fb884',
  'CET4-2025-12-1-51': '356062300d5ca434b12b2a4b34b7c3f8c4ac852a94a26692d0c92a369073d0c5',
  'CET4-2025-12-1-52': '1224f17fb8854e8d16e61f52793b1fe8932f63ea4c8dd890a8d08418b962d752',
  'CET4-2025-12-1-53': '4dfb51d67f51a96d0b5afaa71e8eae77f1f07b970b83c14683ef7e71ad26abaf',
  'CET4-2025-12-1-54': 'b321e749b6d7f0a6d0cc3120295b4910e988c389f271149859d9f73598fbd3d7',
  'CET4-2025-12-1-55': '6a44245e8e0832280696b247a724e1549533780e4032cd5f711863369f685da5',
};

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = canonicalizeJson(record[key]);
    return sorted;
  }
  return value;
}

/**
 * Stable fingerprint of the reviewed source text used by guidance: item stem/options/
 * answer/evidence plus the linked passage's paragraph sentence texts. Excludes
 * mutable annotations such as sourceConflict, analysisZh and sourceLocator.
 */
export function readingGuidanceContentFingerprint(itemPayload: unknown, materialContent: unknown): string {
  const item = asRecord(parseJsonValue(itemPayload));
  const material = asRecord(parseJsonValue(materialContent));
  const options = Array.isArray(item.options)
    ? item.options.map((entry) => {
        const option = asRecord(entry);
        return { key: option.key ?? null, text: option.text ?? null };
      })
    : null;
  const paragraphs = Array.isArray(material.paragraphs)
    ? material.paragraphs.map((entry) => {
        const paragraph = asRecord(entry);
        const sentences = Array.isArray(paragraph.sentences)
          ? paragraph.sentences.map((sentenceEntry) => {
              const sentence = asRecord(sentenceEntry);
              return { id: sentence.id ?? null, text: sentence.text ?? null };
            })
          : null;
        return { id: paragraph.id ?? null, sentences };
      })
    : null;
  const normalized = canonicalizeJson({
    item: {
      itemId: item.itemId ?? null,
      printedNo: item.printedNo ?? null,
      answerKey: item.answerKey ?? null,
      stem: item.stem ?? null,
      options,
      evidenceSentenceIds: item.evidenceSentenceIds ?? null,
      evidenceExcerpt: item.evidenceExcerpt ?? null,
    },
    paragraphs,
  });
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function normalizeParaphrases(raw: unknown): ReadingParaphrase[] {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
    )
    .map((entry) => ({
      phrase: String(entry.phrase ?? ''),
      equivalent: String(entry.equivalent ?? ''),
      note: String(entry.note ?? ''),
    }))
    .filter((entry) => entry.phrase.trim() && entry.equivalent.trim() && entry.note.trim());
}

/**
 * Pure synchronous fallback used for demo fixtures and pure projections.
 * Official CET4-2025-12-1 items read item_guidance_versions through loadReadingGuidance.
 */
export function readingGuidance(question: ReadingFixtureQuestion): ReadingGuidance {
  return DEMO_GUIDANCE_BY_ITEM_ID[question.itemId] ?? {
    paraphrases: [],
    explanation: question.reviewedExplanationZh,
  };
}

interface GuidanceRow {
  item_id: string;
  user_id: string | null;
  paraphrases_json: unknown;
  explanation_md: string;
}

function toGuidance(row: GuidanceRow | undefined): ReadingGuidance | null {
  if (!row) return null;
  const explanation = String(row.explanation_md ?? '').trim();
  if (!explanation) return null;
  return {
    paraphrases: normalizeParaphrases(row.paraphrases_json),
    explanation,
  };
}

export class GuidanceContentMismatchError extends Error {
  readonly code = 'GUIDANCE_CONTENT_MISMATCH';
  constructor(detail: string) {
    super(`GUIDANCE_CONTENT_MISMATCH: ${detail}`);
    this.name = 'GuidanceContentMismatchError';
  }
}

export class GuidanceVersionConflictError extends Error {
  readonly code = 'GUIDANCE_VERSION_CONFLICT';
  constructor(detail: string) {
    super(`GUIDANCE_VERSION_CONFLICT: ${detail}`);
    this.name = 'GuidanceVersionConflictError';
  }
}

export interface GuidanceSeedResult {
  status: 'seeded' | 'unchanged' | 'skipped_version_moved';
  paperId: string;
  paperVersion: string | null;
  firstPaperVersion: string | null;
  insertedItemIds: string[];
  unchangedItemIds: string[];
}

/**
 * Binds the ten system-authored guidance rows to the actual first paper version.
 * - Never runs at request time; called only by first-source preparation or an
 *   explicit SQLite backfill command.
 * - Requires the target version to be a real earliest paper_versions row and equal
 *   to papers.current_paper_version unless an explicitly validated first version is
 *   supplied (backfill). Once a paper has moved to a later version, prepare skips
 *   seeding instead of auto-copying guidance to the new version.
 * - Verifies every item's source-text fingerprint against the authored baseline
 *   before writing any row; refuses to overwrite reviewed/foreign/other-version rows.
 */
export async function seedSystemGuidanceForPaper(
  db: DbClient,
  paperId = SYSTEM_GUIDANCE_PAPER_ID,
  options: { paperVersion?: string } = {},
): Promise<GuidanceSeedResult> {
  if (paperId !== SYSTEM_GUIDANCE_PAPER_ID) {
    throw new Error(`GUIDANCE_PAPER_UNSUPPORTED: ${paperId}`);
  }
  return await db.withTransaction(async (tx) => {
    const paper = await tx.queryOne<{
      current_paper_version: string | null;
      is_fixture: number | boolean | null;
    }>(
      `SELECT current_paper_version, is_fixture FROM papers WHERE paper_id = $1`,
      [paperId],
    );
    if (!paper) throw new Error(`GUIDANCE_PAPER_NOT_FOUND: ${paperId}`);
    if (paper.is_fixture === true || Number(paper.is_fixture) === 1) {
      throw new Error(`GUIDANCE_FIXTURE_NOT_ALLOWED: ${paperId}`);
    }
    const currentPaperVersion = paper.current_paper_version
      ? String(paper.current_paper_version).trim()
      : null;
    const firstVersionRow = await tx.queryOne<{ paper_version: string }>(
      `SELECT paper_version
         FROM paper_versions
        WHERE paper_id = $1
        ORDER BY created_at ASC, paper_version ASC
        LIMIT 1`,
      [paperId],
    );
    const firstPaperVersion = firstVersionRow ? String(firstVersionRow.paper_version).trim() : null;
    if (!firstPaperVersion) throw new Error(`GUIDANCE_VERSION_NOT_FOUND: ${paperId}`);

    const requestedVersion = options.paperVersion === undefined ? undefined : options.paperVersion.trim();
    if (requestedVersion !== undefined) {
      if (!requestedVersion) throw new Error('GUIDANCE_VERSION_INVALID: empty paperVersion');
      if (requestedVersion !== firstPaperVersion) {
        throw new Error(
          `GUIDANCE_VERSION_NOT_FIRST: ${requestedVersion} (first=${firstPaperVersion})`,
        );
      }
    } else {
      if (!currentPaperVersion) throw new Error(`GUIDANCE_VERSION_NOT_FOUND: ${paperId}`);
      if (currentPaperVersion !== firstPaperVersion) {
        return {
          status: 'skipped_version_moved',
          paperId,
          paperVersion: null,
          firstPaperVersion,
          insertedItemIds: [],
          unchangedItemIds: [],
        };
      }
    }
    const targetVersion = requestedVersion ?? currentPaperVersion;
    if (!targetVersion) throw new Error(`GUIDANCE_VERSION_NOT_FOUND: ${paperId}`);
    const versionExists = await tx.queryOne<{ present: number }>(
      `SELECT 1 AS present FROM paper_versions WHERE paper_id = $1 AND paper_version = $2`,
      [paperId, targetVersion],
    );
    if (!versionExists) throw new Error(`GUIDANCE_VERSION_NOT_FOUND: ${targetVersion}`);

    const contentRows = await tx.query<{
      item_id: string;
      payload_json: unknown;
      material_content_json: unknown;
    }>(
      `SELECT i.item_id, i.payload_json, m.content_json AS material_content_json
         FROM items i
         LEFT JOIN materials m
           ON m.material_id = i.section_material_id AND m.paper_id = i.paper_id
        WHERE i.paper_id = $1 AND i.item_id = ANY($2::text[])`,
      [paperId, SYSTEM_GUIDANCE_ITEM_IDS],
    );
    const contentByItem = new Map(contentRows.map((row) => [String(row.item_id), row]));
    for (const seed of SYSTEM_GUIDANCE_SEED) {
      const row = contentByItem.get(seed.itemId);
      if (
        !row ||
        row.payload_json === null ||
        row.payload_json === undefined ||
        row.material_content_json === null ||
        row.material_content_json === undefined
      ) {
        throw new GuidanceContentMismatchError(`${seed.itemId}: item/material source text missing`);
      }
      const expected = SYSTEM_GUIDANCE_CONTENT_SHA256[seed.itemId];
      if (!expected) {
        throw new GuidanceContentMismatchError(`${seed.itemId}: baseline fingerprint missing`);
      }
      const actual = readingGuidanceContentFingerprint(row.payload_json, row.material_content_json);
      if (actual !== expected) {
        throw new GuidanceContentMismatchError(
          `${seed.itemId}: expected ${expected}, got ${actual}`,
        );
      }
    }

    const existingRows = await tx.query<{
      guidance_id: string;
      item_id: string;
      applicable_paper_version: string;
      user_id: string | null;
      source_kind: string;
      review_state: string;
    }>(
      `SELECT guidance_id, item_id, applicable_paper_version, user_id, source_kind, review_state
         FROM item_guidance_versions
        WHERE item_id = ANY($1::text[])`,
      [SYSTEM_GUIDANCE_ITEM_IDS],
    );
    const existingById = new Map(existingRows.map((row) => [String(row.guidance_id), row]));
    const toInsert: SystemGuidanceSeed[] = [];
    const unchangedItemIds: string[] = [];
    for (const seed of SYSTEM_GUIDANCE_SEED) {
      const existing = existingById.get(seed.guidanceId);
      if (existing) {
        if (
          String(existing.item_id) !== seed.itemId ||
          existing.user_id !== null ||
          String(existing.applicable_paper_version) !== targetVersion
        ) {
          throw new GuidanceVersionConflictError(
            `${seed.guidanceId} is bound to ${String(existing.applicable_paper_version)}`,
          );
        }
        unchangedItemIds.push(seed.itemId);
      } else {
        toInsert.push(seed);
      }
    }
    const insertedItemIds: string[] = [];
    if (toInsert.length > 0) {
      const params: unknown[] = [];
      const placeholders = toInsert.map((seed, index) => {
        const base = index * 7;
        params.push(
          seed.guidanceId,
          seed.itemId,
          targetVersion,
          SYSTEM_GUIDANCE_SOURCE_KIND,
          SYSTEM_GUIDANCE_REVIEW_STATE,
          JSON.stringify(seed.paraphrases),
          seed.explanation,
        );
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, NULL, NULL, $${base + 6}::jsonb, $${base + 7}, '[]'::jsonb, TRUE)`;
      });
      await tx.execute(
        `INSERT INTO item_guidance_versions
           (guidance_id, item_id, applicable_paper_version, source_kind, review_state, user_id,
            parent_guidance_id, paraphrases_json, explanation_md, options_analysis_json, is_active)
         VALUES ${placeholders.join(', ')}
         ON CONFLICT (guidance_id) DO NOTHING`,
        params,
      );
      for (const seed of toInsert) insertedItemIds.push(seed.itemId);
    }
    return {
      status: insertedItemIds.length > 0 ? 'seeded' : 'unchanged',
      paperId,
      paperVersion: targetVersion,
      firstPaperVersion,
      insertedItemIds,
      unchangedItemIds,
    };
  });
}

/**
 * Loads guidance for reading questions from item_guidance_versions.
 * Demo fixtures stay local. Official items match the exact current paper version
 * only; rows are pre-seeded at first source import, never lazily at request time.
 * Only reviewed official_human_reviewed or explicit system_authored_unreviewed
 * (unreviewed) public rows are eligible; unreviewed "official" rows are ignored.
 */
export async function loadReadingGuidanceBatch(
  db: DbClient,
  questions: ReadingFixtureQuestion[],
  paperId: string,
  paperVersion: string,
  userId?: string | null,
): Promise<Map<string, ReadingGuidance>> {
  const result = new Map<string, ReadingGuidance>();
  const officialQuestions: ReadingFixtureQuestion[] = [];
  for (const question of questions) {
    const demo = DEMO_GUIDANCE_BY_ITEM_ID[question.itemId];
    if (demo) {
      result.set(question.itemId, demo);
    } else if (!paperId.startsWith('FIXTURE-')) {
      officialQuestions.push(question);
    } else {
      result.set(question.itemId, {
        paraphrases: [],
        explanation: question.reviewedExplanationZh,
      });
    }
  }
  if (officialQuestions.length === 0) return result;

  let resolvedUserId: string | null = userId ?? null;
  if (resolvedUserId === null && userId === undefined) {
    try {
      resolvedUserId = currentUserId();
    } catch {
      resolvedUserId = null;
    }
  }
  const itemIds = officialQuestions.map((q) => q.itemId);
  const rows = await db.query<GuidanceRow>(
    `SELECT item_id, user_id, paraphrases_json, explanation_md
       FROM item_guidance_versions
      WHERE item_id = ANY($1::text[])
        AND is_active = TRUE
        AND applicable_paper_version = $2
        AND (
          (user_id IS NULL AND source_kind = 'official_human_reviewed' AND review_state = 'reviewed')
          OR (user_id IS NULL AND source_kind = 'system_authored_unreviewed' AND review_state = 'unreviewed')
          OR (user_id = $3 AND source_kind = 'user_personal' AND review_state = 'unreviewed')
        )
      ORDER BY
        CASE
          WHEN user_id = $3 THEN 0
          WHEN source_kind = 'official_human_reviewed' AND review_state = 'reviewed' THEN 1
          ELSE 2
        END,
        created_at DESC,
        guidance_id ASC`,
    [itemIds, paperVersion, resolvedUserId],
  );

  const bestByItem = new Map<string, GuidanceRow>();
  for (const row of rows) {
    if (!bestByItem.has(row.item_id)) bestByItem.set(row.item_id, row);
  }
  for (const question of officialQuestions) {
    const guidance = toGuidance(bestByItem.get(question.itemId));
    result.set(
      question.itemId,
      guidance ?? {
        paraphrases: [],
        explanation: question.reviewedExplanationZh,
      },
    );
  }
  return result;
}

export async function loadReadingGuidance(
  db: DbClient,
  question: ReadingFixtureQuestion,
  paperId: string,
  paperVersion: string,
  userId?: string | null,
): Promise<ReadingGuidance> {
  const map = await loadReadingGuidanceBatch(db, [question], paperId, paperVersion, userId);
  return map.get(question.itemId) ?? {
    paraphrases: [],
    explanation: question.reviewedExplanationZh,
  };
}
