import { QUESTION_TYPE_REGISTRY, type QuestionType } from '../../shared/questionTypes.js';
import type { DbClient } from '../db/database.js';
import type {
  ListeningCueSpec,
  ListeningFixtureSegment,
  ListeningQuestionSpec,
  ReadingFixtureMaterial,
  ListeningPracticeTier,
  ReadingFixtureQuestion,
} from '../../shared/runtimeContent.js';
import type { WordBankItem } from '../../shared/runtimeContent.js';
import { officialAudio } from './officialAudio.js';
import { computeItemPublishable, inspectPaper, type PaperInspection } from './workbenchService.js';

export interface OfficialSubjectiveItemView {
  paperId: string;
  itemId: string;
  materialId: string;
  exam: string;
  examYear: number;
  type: QuestionType;
  title: string;
  promptText: string;
  requiredPoints: string[];
  wordCountMin?: number;
  wordCountMax?: number;
  itemPublishable: boolean;
  isFixture: false;
}

export interface OfficialWordBankView extends WordBankItem {
  title: string;
  materialId: string;
  paragraphs: string[];
  publishable: boolean;
  isFixture: false;
}

export type OfficialListeningSectionId = 'A' | 'B' | 'C';

export interface OfficialListeningSectionSegmentMeta {
  segmentId: string;
  startMs: number;
  endMs: number;
  numbers: number[];
  publishable: boolean;
  practiceReady: boolean;
}

export interface OfficialListeningSectionMeta {
  id: OfficialListeningSectionId;
  title: string;
  publishable: boolean;
  practiceReady: boolean;
  segments: OfficialListeningSectionSegmentMeta[];
}

// Official CET4 listening sections use fixed printed-number ranges; metadata never carries content.
const LISTENING_SECTION_SPECS = [
  { id: 'A', title: 'Section A · 短篇新闻', materialTypes: ['listen_news'], range: [1, 7] },
  { id: 'B', title: 'Section B · 长对话', materialTypes: ['listen_conversation'], range: [8, 15] },
  { id: 'C', title: 'Section C · 听力篇章', materialTypes: ['listen_passage', 'listen_lecture'], range: [16, 25] },
] as const;

/**
 * Lists publishable official subjective items (Writing + Translation) directly from PostgreSQL.
 */
export async function listOfficialSubjectiveItems(db: DbClient): Promise<OfficialSubjectiveItemView[]> {
  const rows = await db.query(`SELECT i.item_id, i.paper_id, i.section_material_id, i.printed_no, i.type, i.transcription_state,
              i.key_state, i.evidence_state, i.audio_mapping, i.payload_json, p.exam, p.exam_year
       FROM items i
       JOIN papers p ON p.paper_id = i.paper_id
       WHERE p.is_fixture = 0 AND i.type IN ('cet_essay','zh_en','underlined_en_zh','passage_en_zh','reply','invitation','table','chart')
       ORDER BY p.exam_year DESC, p.month DESC, p.variant ASC, i.paper_order ASC`) as Array<Record<string, unknown>>;

  return rows.filter(availableForPractice).map((r) => {
    const payload = JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>;
    const type = r.type as QuestionType;
    const isEssay = type === 'cet_essay';
    return {
      paperId: String(r.paper_id),
      itemId: String(r.item_id),
      materialId: String(r.section_material_id),
      exam: String(r.exam),
      examYear: Number(r.exam_year),
      type,
      title:
        String(payload.title ?? QUESTION_TYPE_REGISTRY[type].displayName) +
        (r.printed_no ? ' · 第 ' + r.printed_no + ' 题' : ''),
      promptText: String(
        payload.directions ?? payload.chinese ?? payload.prompt ?? payload.sourceText ?? payload.stem ?? '',
      ),
      requiredPoints: Array.isArray(payload.requiredPoints)
        ? (payload.requiredPoints as string[])
        : Array.isArray(payload.requiredInfoUnits)
          ? (payload.requiredInfoUnits as string[])
          : [],
      wordCountMin: isEssay ? Number(payload.wordCountMin ?? 120) : undefined,
      wordCountMax: isEssay ? Number(payload.wordCountMax ?? 180) : undefined,
      itemPublishable: true,
      isFixture: false,
    };
  });
}

/** Backwards-compatible alias returning official writing items. */
export async function listOfficialWritingItems(db: DbClient) {
  return (await listOfficialSubjectiveItems(db))
    .filter((i) => i.type === 'cet_essay')
    .map((i) => ({ ...i, directions: i.promptText }));
}

/**
 * Public non-leaking official word bank view (Day 6 #4: NEVER exposes targetWord or answer-bearing chainConflictHint!).
 */
export async function loadOfficialWordBankPublic(db: DbClient, paperId: string) {
  const full = await loadOfficialWordBank(db, paperId);
  if (!full) return null;
  return {
    paperId: full.paperId,
    materialId: full.materialId,
    title: full.title,
    isFixture: false as const,
    publishable: full.publishable,
    paragraphs: full.paragraphs,
    wordBank: full.wordBank,
    blanks: full.blanks.map((b, idx) => ({
      id: b.id,
      printedNo: 26 + idx,
    })),
  };
}

// Only for non-listening items. Segments also require inspectPaper's timing audit.
export function availableForPractice(item: Record<string, unknown>) {
  return computeItemPublishable(item);
}

export async function loadOfficialWordBank(db: DbClient, paperId: string): Promise<OfficialWordBankView | null> {
  const mat = await db.queryOne(`SELECT * FROM materials WHERE paper_id = $1 AND type = 'word_bank' LIMIT 1`, [paperId]) as Record<string, unknown> | undefined;
  if (!mat) return null;

  const itemRows = await db.query(`SELECT * FROM items WHERE paper_id = $1 AND section_material_id = $2 ORDER BY paper_order ASC`, [paperId, String(mat.material_id)]) as Array<Record<string, unknown>>;
  if (itemRows.length === 0) return null;

  const allPublishable = itemRows.every(availableForPractice);
  const content = JSON.parse(String(mat.content_json || '{}')) as Record<string, unknown>;
  const paragraphs = Array.isArray(content.paragraphs) ? (content.paragraphs as string[]) : [];
  const wordBank = Array.isArray(content.wordBank) ? (content.wordBank as string[]) : [];

  return {
    paperId,
    materialId: String(mat.material_id),
    title: String(content.title ?? `${paperId} 选词填空`),
    isFixture: false,
    publishable: allPublishable && paragraphs.length > 0 && wordBank.length > 0,
    paragraphs,
    wordBank,
    blanks: itemRows.map((it) => {
      const p = JSON.parse(String(it.payload_json || '{}')) as Record<string, unknown>;
      return {
        id: String(it.item_id),
        targetWord: String(p.targetWord ?? ''),
        chainConflictHint: p.evidenceExcerpt ? `依据上下文：${String(p.evidenceExcerpt)}` : undefined,
      };
    }),
  };
}

/**
 * Loads an official 2025 DB listening segment + bound items into the unified ListeningFixtureSegment runtime shape.
 */
export async function loadOfficialListeningSegment(
  db: DbClient,
  paperId: string,
  segmentId?: string,
  options?: { allowAutoAlignedPractice?: boolean },
): Promise<ListeningFixtureSegment | null> {
  const segRow = (
    segmentId
      ? await db.queryOne(`SELECT * FROM listening_segments WHERE paper_id = $1 AND segment_id = $2`, [paperId, segmentId])
      : await db.queryOne(`SELECT * FROM listening_segments WHERE paper_id = $1 ORDER BY start_ms ASC, segment_id ASC LIMIT 1`, [paperId])
  ) as Record<string, unknown> | undefined;
  if (!segRow) return null;
  const paper = await db.queryOne(`SELECT exam, current_paper_version FROM papers WHERE paper_id = $1`, [paperId]) as { exam: string; current_paper_version: string } | undefined;
  if (!paper) return null;

  const validation = await inspectPaper(db, paperId);
  if (!validation) return null;
  const segmentIdValue = String(segRow.segment_id);
  const cueRows = await db.query(`SELECT * FROM listening_cues WHERE segment_id = $1 ORDER BY order_index ASC`, [segmentIdValue]) as Array<Record<string, unknown>>;
  const itemRows = await db.query(`SELECT * FROM items WHERE paper_id = $1 AND segment_id = $2 ORDER BY paper_order ASC`, [paperId, segmentIdValue]) as Array<Record<string, unknown>>;
  return buildOfficialListeningSegment({
    paperId,
    paperVersion: paper.current_paper_version,
    exam: paper.exam,
    segRow,
    validation,
    cueRows,
    itemRows,
    options,
  });
}

/**
 * Loads all allowed official listening segments for a paper with a single inspectPaper pass.
 * Prevents per-segment N+1 inspection in mobile review.
 */
export async function loadOfficialListeningSegments(
  db: DbClient,
  paperId: string,
  options?: { allowAutoAlignedPractice?: boolean },
): Promise<ListeningFixtureSegment[]> {
  const paper = await db.queryOne(`SELECT exam, current_paper_version FROM papers WHERE paper_id = $1`, [paperId]) as { exam: string; current_paper_version: string } | undefined;
  if (!paper) return [];
  const validation = await inspectPaper(db, paperId);
  if (!validation) return [];
  const segRows = await db.query(
    `SELECT * FROM listening_segments WHERE paper_id = $1 ORDER BY start_ms ASC, segment_id ASC`,
    [paperId],
  ) as Array<Record<string, unknown>>;
  if (!segRows.length) return [];
  const cueRows = await db.query(
    `SELECT c.* FROM listening_cues c
       JOIN listening_segments s ON s.segment_id = c.segment_id
      WHERE s.paper_id = $1
      ORDER BY c.segment_id, c.order_index ASC`,
    [paperId],
  ) as Array<Record<string, unknown>>;
  const itemRows = await db.query(
    `SELECT * FROM items WHERE paper_id = $1 AND segment_id IS NOT NULL ORDER BY paper_order ASC`,
    [paperId],
  ) as Array<Record<string, unknown>>;
  const cuesBySeg = groupRowsByKey(cueRows, 'segment_id');
  const itemsBySeg = groupRowsByKey(itemRows, 'segment_id');
  const out: ListeningFixtureSegment[] = [];
  for (const segRow of segRows) {
    const sid = String(segRow.segment_id);
    const segment = buildOfficialListeningSegment({
      paperId,
      paperVersion: paper.current_paper_version,
      exam: paper.exam,
      segRow,
      validation,
      cueRows: cuesBySeg.get(sid) ?? [],
      itemRows: itemsBySeg.get(sid) ?? [],
      options,
    });
    if (segment) out.push(segment);
  }
  return out;
}

function groupRowsByKey(
  rows: Array<Record<string, unknown>>,
  key: string,
): Map<string, Array<Record<string, unknown>>> {
  const out = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const value = String(row[key]);
    const list = out.get(value) ?? [];
    list.push(row);
    out.set(value, list);
  }
  return out;
}

function buildOfficialListeningSegment(params: {
  paperId: string;
  paperVersion: string;
  exam: string;
  segRow: Record<string, unknown>;
  validation: PaperInspection;
  cueRows: Array<Record<string, unknown>>;
  itemRows: Array<Record<string, unknown>>;
  options?: { allowAutoAlignedPractice?: boolean };
}): ListeningFixtureSegment | null {
  const { paperId, paperVersion, exam, segRow, validation, cueRows, itemRows, options } = params;
  const practice = validation.practiceSegments?.[String(segRow.segment_id)];
  const practiceTier = practice?.practiceTier ?? 'locked';
  const timelineVerified = practiceTier === 'verified_official';
  const allowed =
    timelineVerified ||
    (options?.allowAutoAlignedPractice === true && practiceTier === 'auto_aligned_practice');
  if (!allowed || !practice?.practiceReady || !validation.audioUrl) return null;

  const startMs = Number(segRow.start_ms ?? 0);
  const endMs = Number(segRow.end_ms ?? 0);
  const cues: ListeningCueSpec[] = cueRows.map((c) => ({
    id: String(c.cue_id),
    sentenceId: c.sentence_id ? String(c.sentence_id) : null,
    kind: (c.kind as ListeningCueSpec['kind']) ?? 'utterance',
    speaker: c.speaker ? String(c.speaker) : undefined,
    rangeMs: [Number(c.start_ms), Number(c.end_ms)],
    text: String(c.text ?? ''),
  }));

  if (
    !itemRows.length ||
    !itemRows.every(
      (it) =>
        it.transcription_state === 'reviewed' &&
        it.key_state === 'reviewed' &&
        it.evidence_state === 'reviewed',
    )
  )
    return null;
  const questions: ListeningQuestionSpec[] = itemRows.map((it) => {
    const payload = JSON.parse(String(it.payload_json || '{}')) as Record<string, unknown>;
    const answerKey = String(payload.answerKey ?? '');
    const printedNo = Number(it.printed_no ?? 0);
    const qCue = cues.find((c) => c.kind === 'question' && c.id.endsWith(`-q${printedNo}`));
    const rawOptions = Array.isArray(payload.options)
      ? (payload.options as ListeningQuestionSpec['options'])
      : (['A', 'B', 'C', 'D'] as const).map((k) => ({
          key: k,
          text: `[待补录选项 ${k}]`,
          analysisZh: '待核验',
        }));

    return {
      itemId: String(it.item_id),
      printedNo,
      type: (it.type as ListeningQuestionSpec['type']) ?? 'listen_news',
      spokenCueId: qCue?.id ?? null,
      evidenceCueIds: Array.isArray(payload.evidenceCueIds) ? (payload.evidenceCueIds as string[]) : [],
      answer: answerKey || 'A',
      skillId: `${String(it.type ?? 'listen_news')}.detail_match`,
      options: rawOptions,
      reviewedExplanationZh: payload.evidenceExcerpt
        ? `原卷答案 ${answerKey}，依据原文句：“${String(payload.evidenceExcerpt)}”。`
        : '本题原文证据待校对。',
    };
  });

  const segType = (questions[0]?.type ?? 'listen_news') as ListeningFixtureSegment['type'];

  return {
    segmentId: String(segRow.segment_id),
    paperId,
    paperVersion,
    exam: exam as ListeningFixtureSegment['exam'],
    title: `${paperId} · ${String(segRow.segment_id)}`,
    type: segType,
    audioAssetId: String(segRow.audio_asset_id),
    audioUrl: validation.audioUrl,
    rangeMs: [startMs, endMs],
    isFixture: false,
    timelineVerified,
    cues,
    questions,
  };
}

/**
 * Loads an official 2025 DB reading material + bound items into the unified ReadingFixtureMaterial runtime shape.
 */
export async function loadOfficialReadingMaterial(
  db: DbClient,
  paperId: string,
  targetItemId?: string,
  explicitMaterialId?: string,
): Promise<ReadingFixtureMaterial | null> {
  const paper = await db.queryOne(`SELECT paper_id, exam, exam_year, current_paper_version FROM papers WHERE paper_id = $1 AND is_fixture = 0`, [paperId]) as { paper_id: string; exam: string; exam_year: number; current_paper_version: string } | undefined;
  if (!paper) return null;

  let materialId: string | null = explicitMaterialId ?? null;
  if (!materialId && targetItemId) {
    const it = await db.queryOne(`SELECT section_material_id, type FROM items WHERE paper_id = $1 AND item_id = $2`, [paperId, targetItemId]) as { section_material_id: string; type: string } | undefined;
    if (!it || !['paragraph_match', 'cet_reading', 'netem_reading', 'cloze', 'headings'].includes(it.type)) {
      return null;
    }
    materialId = it.section_material_id;
  }
  if (!materialId) {
    const mat = await db.queryOne(`SELECT material_id FROM materials
         WHERE paper_id = $1 AND type IN ('paragraph_match', 'cet_reading', 'netem_reading', 'cloze', 'headings')
         ORDER BY material_id ASC LIMIT 1`, [paperId]) as { material_id: string } | undefined;
    materialId = mat?.material_id ?? null;
  }
  if (!materialId) return null;

  const matRow = await db.queryOne(`SELECT * FROM materials WHERE material_id = $1 AND paper_id = $2`, [materialId, paperId]) as Record<string, unknown> | undefined;
  if (!matRow) return null;

  const content = JSON.parse(String(matRow.content_json || '{}')) as Record<string, unknown>;
  const paragraphs = Array.isArray(content.paragraphs)
    ? (content.paragraphs as ReadingFixtureMaterial['paragraphs'])
    : [];

  const itemRows = await db.query(`SELECT * FROM items WHERE paper_id = $1 AND section_material_id = $2 ORDER BY paper_order ASC`, [paperId, materialId]) as Array<Record<string, unknown>>;

  if (
    !itemRows.length ||
    !itemRows.every(availableForPractice) ||
    !['paragraph_match', 'cet_reading', 'netem_reading', 'cloze', 'headings'].includes(String(itemRows[0].type)) ||
    (targetItemId && !itemRows.some((row) => row.item_id === targetItemId))
  )
    return null;

  const questions: ReadingFixtureQuestion[] = itemRows.map((it) => {
    const payload = JSON.parse(String(it.payload_json || '{}')) as Record<string, unknown>;
    const answerKey = String(payload.answerKey ?? '');
    const stem = String(payload.stem ?? `第 ${it.printed_no ?? it.item_id} 题`);
    const keywords = Array.isArray(payload.keywords)
      ? (payload.keywords as Array<{ text: string; start: number; end: number }>)
      : [];
    const options: ReadingFixtureQuestion['options'] = Array.isArray(payload.options)
      ? (payload.options as ReadingFixtureQuestion['options'])
      : it.type === 'paragraph_match'
        ? paragraphs.map((p) => ({
            key: p.id,
            text: `第 ${p.label} 段`,
            analysisZh:
              p.id === answerKey
                ? String(payload.reviewedExplanationZh ?? `对应第 ${p.label} 段`)
                : `第 ${p.label} 段与本题干核心信息不匹配。`,
            evidenceRelation: p.id === answerKey ? 'supported' : 'not_mentioned',
          }))
        : (['A', 'B', 'C', 'D'] as const).map((k) => ({
            key: k,
            text: `[待补录选项 ${k}]`,
            analysisZh: '待核验',
            evidenceRelation: k === answerKey ? 'supported' : 'not_mentioned',
          }));

    return {
      itemId: String(it.item_id),
      printedNo: Number(it.printed_no ?? 0),
      type: it.type as ReadingFixtureQuestion['type'],
      materialId,
      stem,
      keywords,
      options,
      answer: answerKey || 'A',
      evidenceLocationLabel: String(
        payload.evidenceLocationLabel ?? (answerKey ? `第 ${answerKey} 段` : '待核验'),
      ),
      evidenceSentenceIds: Array.isArray(payload.evidenceSentenceIds)
        ? (payload.evidenceSentenceIds as string[])
        : ['P1.1'],
      evidenceExcerpt: String(payload.evidenceExcerpt ?? ''),
      allowTranslation: it.type !== 'paragraph_match',
      skillId: `${String(it.type)}.locate_and_verify`,
      reviewedExplanationZh: String(
        payload.reviewedExplanationZh ?? `${paper.exam_year} 真题核验答案：${answerKey}（原卷 PDF 逐字核验）。`,
      ),
    };
  });

  return {
    fixtureId: materialId,
    paperId,
    paperVersion: paper.current_paper_version,
    exam: paper.exam as ReadingFixtureMaterial['exam'],
    title: String(content.title ?? `${paperId} · ${materialId}`),
    materialId,
    type: itemRows[0].type as ReadingFixtureMaterial['type'],
    isFixture: false,
    allowParagraphReuse: matRow.type === 'paragraph_match',
    paragraphs,
    questions,
  };
}

/**
 * Returns authoritative section-level readiness & publication gates for an official 2025 paper.
 * Unpublishable sections explicitly report disabledReason so UI keeps them disabled (Day 5 #2-5).
 */
export async function getOfficialPaperCatalog(db: DbClient, paperId: string, includeSubjective = true) {
  const ready = new Set<string>();
  const validation = await inspectPaper(db, paperId, (id, ok) => {
    if (ok) ready.add(id);
  });
  if (!validation) return null;

  const mats = await db.query(`SELECT material_id, type, content_json, review_state FROM materials WHERE paper_id = $1 ORDER BY material_id ASC`, [paperId]) as Array<Record<string, unknown>>;
  const segs = await db.query(`SELECT segment_id, section_material_id, start_ms, end_ms, timing_source, review_state FROM listening_segments WHERE paper_id = $1 ORDER BY start_ms ASC`, [paperId]) as Array<Record<string, unknown>>;
  const catalogItems = await db.query(
    `SELECT item_id, section_material_id, segment_id, printed_no, type
       FROM items WHERE paper_id = $1 ORDER BY paper_order ASC`,
    [paperId],
  ) as Array<Record<string, unknown>>;
  const itemsByMaterial = new Map<string, Array<Record<string, unknown>>>();
  for (const item of catalogItems) {
    const matId = String(item.section_material_id);
    const list = itemsByMaterial.get(matId) ?? [];
    list.push(item);
    itemsByMaterial.set(matId, list);
  }

  const readingMaterials = mats
    .filter((m) =>
      ['paragraph_match', 'cet_reading', 'netem_reading', 'cloze', 'headings'].includes(String(m.type)),
    )
    .map((m) => {
      const mId = String(m.material_id);
      const rows = itemsByMaterial.get(mId) ?? [];
      const cnt = {
        total: rows.length,
        pub: rows.filter((it) => ready.has(String(it.item_id))).length,
      };
      const content = JSON.parse(String(m.content_json || '{}')) as { title?: string };
      const publishable = cnt.total > 0 && cnt.pub === cnt.total;
      return {
        paperId,
        materialId: mId,
        type: String(m.type),
        title: content.title ?? QUESTION_TYPE_REGISTRY[m.type as QuestionType].displayName,
        totalItems: cnt.total,
        publishableItems: cnt.pub,
        publishable,
        disabledReason: publishable ? null : '部分题目尚未完成原卷转录或审校，暂不可发布练习。',
      };
    });

  const listeningNumberRows = catalogItems.filter((item) => item.segment_id !== null && item.segment_id !== undefined);
  const listeningNumbersBySegment = new Map<string, Array<number | null>>();
  const itemsBySegment = new Map<string, Array<Record<string, unknown>>>();
  for (const row of listeningNumberRows) {
    const sId = String(row.segment_id);
    const raw = row.printed_no;
    const n = raw === null || raw === undefined ? NaN : Number(raw);
    const value = Number.isSafeInteger(n) && n > 0 ? n : null;
    const list = listeningNumbersBySegment.get(sId) ?? [];
    list.push(value);
    listeningNumbersBySegment.set(sId, list);
    const group = itemsBySegment.get(sId) ?? [];
    group.push(row);
    itemsBySegment.set(sId, group);
  }
  const materialTypeById = new Map(mats.map((m) => [String(m.material_id), String(m.type)]));
  const segIds = segs.map((s) => String(s.segment_id));
  const cueCountsBySegment = new Map<string, number>();
  if (segIds.length > 0) {
    const cueCountRows = await db.query(
      `SELECT segment_id, COUNT(*) AS c FROM listening_cues WHERE segment_id = ANY($1::text[]) GROUP BY segment_id`,
      [segIds],
    ) as Array<{ segment_id: string; c: number | string }>;
    for (const row of cueCountRows) {
      cueCountsBySegment.set(String(row.segment_id), Number(row.c));
    }
  }

  const wordBank = await loadOfficialWordBank(db, paperId);
  const subjective = includeSubjective ? (await listOfficialSubjectiveItems(db)).filter((s) => s.paperId === paperId) : [];

  const listeningSegments = segs.map((s) => {
    const sId = String(s.segment_id);
    const practice = validation.practiceSegments?.[sId];
    const practiceTier: ListeningPracticeTier = practice?.practiceTier ?? 'locked';
    const practiceReady = practice?.practiceReady === true;
    const group = itemsBySegment.get(sId) ?? [];
    const cnt = {
      total: group.length,
      pub: group.filter((it) => ready.has(String(it.item_id))).length,
    };
    const cueCnt = cueCountsBySegment.get(sId) ?? 0;
    const timingSource = String(s.timing_source);
    const reviewState = String(s.review_state);
    const publishable =
      cnt.total > 0 &&
      cnt.pub === cnt.total &&
      timingSource === 'human_verified' &&
      reviewState === 'reviewed' &&
      cueCnt > 0;
    return {
      segmentId: sId,
      type: group[0]?.type ?? null,
      startMs: Number(s.start_ms),
      endMs: Number(s.end_ms),
      cueCount: cueCnt,
      timingSource,
      reviewState,
      totalItems: cnt.total,
      publishableItems: cnt.pub,
      publishable,
      practiceTier,
      practiceReady,
      disabledReason: publishable
        ? null
        : !validation.audioAvailable
          ? '整轨录音缺失或与入库记录不符，请核对原始音频。'
        : timingSource === 'auto_aligned'
          ? `已完成声学自动对齐（${cueCnt} 条字幕/问句/静音边界，timing_source=auto_aligned），待人工听校确认为 human_verified 后开放发布。`
          : '本段的问句、证据或时间轴尚未通过校验，暂不开放练习。',
    };
  });

  const listeningSections: OfficialListeningSectionMeta[] = (() => {
    const hasListening =
      listeningSegments.length > 0 ||
      listeningNumberRows.length > 0 ||
      mats.some((m) =>
        LISTENING_SECTION_SPECS.some((spec) =>
          (spec.materialTypes as readonly string[]).includes(String(m.type)),
        ),
      );
    if (!hasListening) return [];
    const segmentMetaById = new Map(listeningSegments.map((s) => [s.segmentId, s]));
    return LISTENING_SECTION_SPECS.map((spec) => {
      const [min, max] = spec.range;
      const segments: OfficialListeningSectionSegmentMeta[] = [];
      for (const s of segs) {
        const materialType = materialTypeById.get(String(s.section_material_id));
        if (!materialType || !(spec.materialTypes as readonly string[]).includes(materialType)) continue;
        const segmentId = String(s.segment_id);
        const base = segmentMetaById.get(segmentId);
        if (!base) continue;
        const rawNumbers = listeningNumbersBySegment.get(segmentId) ?? [];
        const numbers = rawNumbers
          .filter((n): n is number => n !== null)
          .sort((a, b) => a - b);
        const numbersValid =
          rawNumbers.length > 0 &&
          numbers.length === rawNumbers.length &&
          new Set(numbers).size === numbers.length &&
          numbers.every((n) => n >= min && n <= max);
        segments.push({
          segmentId,
          startMs: Number(s.start_ms),
          endMs: Number(s.end_ms),
          numbers,
          publishable: base.publishable && numbersValid,
          practiceReady: base.practiceReady && numbersValid,
        });
      }
      const seen = new Map<number, number>();
      for (const seg of segments) {
        for (const n of seg.numbers) seen.set(n, (seen.get(n) ?? 0) + 1);
      }
      const numbersComplete =
        segments.length > 0 &&
        seen.size === max - min + 1 &&
        Array.from({ length: max - min + 1 }, (_, i) => min + i).every((n) => seen.get(n) === 1);
      return {
        id: spec.id,
        title: spec.title,
        publishable: numbersComplete && segments.every((seg) => seg.publishable),
        practiceReady: numbersComplete && segments.every((seg) => seg.practiceReady),
        segments,
      };
    });
  })();

  return {
    paperId,
    isFixture: false,
    validation,
    readingMaterials,
    wordBank: wordBank
      ? {
          paperId,
          materialId: wordBank.materialId,
          title: wordBank.title,
          publishable: wordBank.publishable,
          disabledReason: wordBank.publishable ? null : '选词填空尚未完成原卷逐字核验。',
        }
      : null,
    subjective,
    listeningSegments,
    listeningSections,
    examReady: validation.examPublishable,
    examDisabledReason: validation.examPublishable
      ? null
      : `正式发布暂未达标：可练 ${validation.publishableItems}/${validation.totalItems} 题。` +
        (validation.fullAudioReady ? '' : validation.audioAvailable ? '整轨录音或停笔点待核对。' : '整轨录音缺失或与入库记录不符。'),
    personalExamReady: validation.personalExamReady,
    personalExamDisabledReason: validation.personalExamDisabledReason,
    personalExamAudit: validation.personalExamAudit,
  };
}

export async function listOfficialPapers(db: DbClient) {
  return await Promise.all((await db.query(`SELECT paper_id,exam,exam_year,month,variant
    FROM papers WHERE is_fixture=0 ORDER BY exam, exam_year DESC, month DESC, variant ASC`))
    .map(async (row) => {
      const paperId = String(row.paper_id);
      const exam = String(row.exam);
      const name = (
        { CET4: '四级', CET6: '六级', NETEM1: '考研英语一', NETEM2: '考研英语二' } as Record<string, string>
      )[exam];
      const label = row.month
        ? row.exam_year + ' 年 ' + row.month + ' 月' + name + '第 ' + row.variant + ' 套'
        : row.exam_year + ' ' + name;
      const catalog = (await getOfficialPaperCatalog(db, paperId, false))!;
      return {
        paperId,
        exam,
        label,
        examReady: catalog.examReady,
        examDisabledReason: catalog.examDisabledReason,
        personalExamReady: catalog.personalExamReady,
        personalExamDisabledReason: catalog.personalExamDisabledReason,
        audioAvailable: catalog.validation.audioAvailable,
        hasLocalAudio: !!officialAudio(paperId),
        canReviewAudio: catalog.validation.audioAvailable && catalog.listeningSegments.length > 0,
        readingMaterials: catalog.readingMaterials,
        listeningSegments: catalog.listeningSegments,
        listeningSections: catalog.listeningSections,
        wordBank: catalog.wordBank?.publishable ? catalog.wordBank : null,
      };
    }));
}
