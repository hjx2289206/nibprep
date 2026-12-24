import { validIntervals } from '../../shared/listeningReview.js';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DbClient } from '../db/database.js';
import { officialAudio, recordedAudioAsync } from './officialAudio.js';
import type { ListeningPracticeTier } from '../../shared/runtimeContent.js';

export async function getWorkbenchSummary(db: DbClient, exam: string | null = null) {
  const types = new Map<string, { type: string; count: number; publishable_count: number }>();
  const papers = await Promise.all((await db.query(`SELECT paper_id, exam, exam_year, actual_exam_date, month, variant,
              source_index, source_confirmed, current_paper_version
       FROM papers WHERE is_fixture = 0 AND ($1::text IS NULL OR exam = $2)
       ORDER BY exam, exam_year DESC, month DESC, variant ASC`, [exam, exam]))
    .map(async (p) => {
      const paperId = String(p.paper_id);
      let transcribedItems = 0, reviewedItems = 0, priorityAudioItems = 0;
      const audit = (await inspectPaper(db, paperId, (_id, ready, _changed, item) => {
        const type = String(item.type);
        let row = types.get(type);
        if (!row) {
          row = { type, count: 0, publishable_count: 0 };
          types.set(type, row);
        }
        row.count++;
        if (ready) row.publishable_count++;
        if (item.transcription_state === 'draft' || item.transcription_state === 'reviewed') transcribedItems++;
        if (item.transcription_state === 'reviewed' && item.key_state === 'reviewed') reviewedItems++;
        if (item.audio_mapping === 'verify_shared_or_missing') priorityAudioItems++;
      }))!;
      return {
        paperId,
        exam: String(p.exam),
        examYear: Number(p.exam_year),
        actualExamDate: String(p.actual_exam_date),
        month: p.month === null ? null : Number(p.month),
        variant: p.variant === null ? null : Number(p.variant),
        sourceIndex: String(p.source_index),
        sourceConfirmed: Number(p.source_confirmed) === 1,
        currentPaperVersion: String(p.current_paper_version),
        examPublishable: audit.examPublishable,
        personalExamReady: audit.personalExamReady,
        personalExamDisabledReason: audit.personalExamDisabledReason,
        totalItems: audit.totalItems,
        transcribedItems,
        reviewedItems,
        publishableItems: audit.publishableItems,
        practiceReadyItems: audit.practiceReadyItems,
        priorityAudioItems,
        blockedItems: audit.gaps.blockedItems.length,
      };
    }));

  const totals = papers.reduce(
    (acc, p) => {
      acc.paperCount++;
      acc.positionCount += p.totalItems;
      acc.transcribedCount += p.transcribedItems;
      acc.reviewedCount += p.reviewedItems;
      acc.publishableCount += p.publishableItems;
      acc.practiceReadyCount += p.practiceReadyItems;
      acc.priorityAudioVerifyCount += p.priorityAudioItems;
      if (p.examPublishable) acc.examReadyPapers++;
      if (p.personalExamReady) acc.personalExamReadyPapers++;
      return acc;
    },
    {
      paperCount: 0,
      positionCount: 0,
      transcribedCount: 0,
      reviewedCount: 0,
      publishableCount: 0,
      practiceReadyCount: 0,
      priorityAudioVerifyCount: 0,
      examReadyPapers: 0,
      personalExamReadyPapers: 0,
    },
  );

  return {
    scope: '2025 exam year only',
    totals,
    countsByType: [...types.values()].sort((a, b) => b.count - a.count),
    papers,
  };
}

export async function getWorkbenchPaperDetail(db: DbClient, paperId: string) {
  const paper = await db.queryOne(`SELECT * FROM papers WHERE paper_id = $1`, [paperId]) as
    | Record<string, unknown>
    | undefined;
  if (!paper) return null;

  const materials = await db.query(`SELECT * FROM materials WHERE paper_id = $1 ORDER BY material_id`, [paperId]);
  const items = await db.query(`SELECT * FROM items WHERE paper_id = $1 ORDER BY paper_order ASC`, [paperId]);
  const versions = await db.query(`SELECT * FROM paper_versions WHERE paper_id = $1 ORDER BY created_at DESC`, [paperId]);

  const segments = await db.query(`SELECT * FROM listening_segments WHERE paper_id = $1 ORDER BY start_ms ASC, segment_id ASC`, [paperId]);

  return { paper, materials, segments, items, versions };
}

export async function registerSourceImport(
  db: DbClient,
  input: {
    paperId: string;
    examYear: number;
    actualExamDate: string;
    sourceType: string;
    sourceUrlOrPath: string;
    sourceHash: string;
    notes?: string;
  },
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  // Allow multi-year CET-4 real papers (2015–2035); keep 2025 gate for other exam tracks.
  const isCet4MultiYear =
    input.paperId.startsWith('CET4-') && input.examYear >= 2015 && input.examYear <= 2035;
  if (input.examYear !== 2025 && !isCet4MultiYear) {
    return {
      statusCode: 400,
      body: {
        error: 'NON_2025_SCOPE_REJECTED',
        message: `非四级题库当前限定 2025 卷面年份，已拒绝 examYear=${input.examYear}（实考日期 ${input.actualExamDate}）的导入请求。`,
      },
    };
  }

  const paper = await db.queryOne(`SELECT paper_id FROM papers WHERE paper_id = $1`, [input.paperId]);
  if (!paper) {
    return {
      statusCode: 404,
      body: { error: 'PAPER_NOT_IN_2025_MANIFEST', paperId: input.paperId },
    };
  }

  const importId = `imp-${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  await db.execute(`INSERT INTO source_imports
      (import_id, paper_id, exam_year, actual_exam_date, source_type, source_url_or_path, source_hash, schema_version, status, report_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '1.0', 'registered', $8, $9)`, [importId, input.paperId, input.examYear, input.actualExamDate, input.sourceType, input.sourceUrlOrPath, input.sourceHash, JSON.stringify({ notes: input.notes ?? null }), now]);

  return {
    statusCode: 201,
    body: {
      importId,
      paperId: input.paperId,
      examYear: input.examYear,
      actualExamDate: input.actualExamDate,
      status: 'registered',
    },
  };
}

export async function getSourceImportById(db: DbClient, importId: string) {
  return await db.queryOne(`SELECT * FROM source_imports WHERE import_id = $1`, [importId]) ?? null;
}

export async function patchMaterialTranscript(
  db: DbClient,
  materialId: string,
  input: {
    expectedVersion: number;
    sourceLocator?: string;
    transcriptRef?: string;
    contentJson?: Record<string, unknown>;
    reviewState?: 'pending' | 'draft' | 'reviewed' | 'blocked';
    editor: string;
    reason: string;
  },
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await db.withTransaction(async (tx) => {
    const mat = await tx.queryOne(`SELECT * FROM materials WHERE material_id = $1 FOR UPDATE`, [materialId]) as
      | Record<string, unknown>
      | undefined;
    if (!mat) {
      return { statusCode: 404, body: { error: 'MATERIAL_NOT_FOUND' } };
    }

    const currentVersion = Number(mat.transcript_version);
    if (currentVersion !== input.expectedVersion) {
      return {
        statusCode: 409,
        body: {
          error: 'TRANSCRIPT_VERSION_CONFLICT',
          currentVersion,
          expectedVersion: input.expectedVersion,
        },
      };
    }

    const nextVersion = currentVersion + 1;
    const now = new Date().toISOString();
    const contentChanged = input.contentJson !== undefined;

    await tx.execute(`UPDATE materials
       SET source_locator = COALESCE($1, source_locator),
           transcript_ref = COALESCE($2, transcript_ref),
           content_json = COALESCE($3, content_json),
           review_state = COALESCE($4, review_state),
           transcript_version = $5,
           needs_recheck = CASE WHEN $6 = 1 THEN 1 ELSE needs_recheck END,
           updated_at = $7
       WHERE material_id = $8`, [input.sourceLocator ?? null, input.transcriptRef ?? null, contentChanged ? JSON.stringify(input.contentJson) : null, input.reviewState ?? null, nextVersion, contentChanged ? 1 : 0, now, materialId]);

    const affectedItems = await tx.query(`SELECT item_id FROM items WHERE section_material_id = $1`, [materialId]) as Array<{ item_id: string }>;

    // D04: Revising original content sends downstream evidence & AI reviews back to draft/recheck
    if (contentChanged) {
      await tx.execute(`UPDATE items
         SET evidence_state = CASE WHEN evidence_state = 'reviewed' THEN 'draft' ELSE evidence_state END,
             ai_review_state = CASE WHEN ai_review_state = 'reviewed' THEN 'draft' ELSE ai_review_state END,
             item_publishable = 0,
             updated_at = $1
         WHERE section_material_id = $2`, [now, materialId]);
    }

    const revisionId = `mrev-${crypto.randomUUID().slice(0, 12)}`;
    await tx.execute(`INSERT INTO material_revisions
        (revision_id, material_id, from_version, to_version, editor, reason, before_json, after_json, affected_dependencies_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [revisionId, materialId, currentVersion, nextVersion, input.editor, input.reason, mat.content_json ? String(mat.content_json) : null, contentChanged ? JSON.stringify(input.contentJson) : null, JSON.stringify(affectedItems.map((a) => a.item_id)), now]);

    return {
      statusCode: 200,
      body: {
        materialId,
        revisionId,
        transcriptVersion: nextVersion,
        downstreamNeedsRecheck: contentChanged ? affectedItems.map((a) => a.item_id) : [],
      },
    };
  });
}

/**
 * Single canonical item publication predicate (Day 5 #2-3).
 * Keeps verbatim human verification independent from optional real-LLM ai_review_state.
 */
export function computeItemPublishable(it: Record<string, unknown>, segmentTimingReady = false): boolean {
  const audioOk = it.audio_mapping || String(it.type).startsWith('listen_')
    ? it.audio_mapping === 'verified' && segmentTimingReady
    : true;
  return (
    it.transcription_state === 'reviewed' &&
    it.key_state === 'reviewed' &&
    it.evidence_state === 'reviewed' &&
    audioOk
  );
}

const PERSONAL_EXAM_ITEM_COUNT = 57;
const PERSONAL_EXAM_KEY_COUNT = 55;
const PERSONAL_EXAM_AUDIO_DRIFT_MS = 250;
const PERSONAL_EXAM_TYPE_COUNTS: Record<string, number> = {
  cet_essay: 1,
  zh_en: 1,
  listen_news: 7,
  listen_conversation: 8,
  listen_passage: 10,
  word_bank: 10,
  paragraph_match: 10,
  cet_reading: 10,
};
const PERSONAL_EXAM_CONTENT_MATERIAL_TYPES: Record<string, true> = {
  cet_essay: true,
  word_bank: true,
  paragraph_match: true,
  cet_reading: true,
  zh_en: true,
};
const LISTENING_TYPES: Record<string, true> = {
  listen_news: true,
  listen_conversation: true,
  listen_passage: true,
  listen_lecture: true,
};

interface PersonalExamAudioMeta {
  assetId: string;
  sourceHash: string;
  durationMs: number;
  reviewState: string;
  stopWritingVerified: boolean;
  stopWritingAtMs: number | null;
}

export interface PersonalExamAudit {
  ready: boolean;
  disabledReason: string | null;
  totalItems: number;
  keyedItems: number;
  listeningItems: number;
  missingContentItems: string[];
  invalidKeyItems: string[];
  missingAudioMappingItems: string[];
  missingMaterialContentIds: string[];
  blockedItems: string[];
  audioMatched: boolean;
  audioDurationMs: number | null;
  probedDurationMs: number | null;
  durationVerified: boolean;
}

interface TrackIdentity {
  file: string;
  version: string;
}

const probedTrackDurations = new Map<
  string,
  { version: string; durationMs: number | null; exact: boolean }
>();

function mp4DurationMs(buf: Buffer): number | null {
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const rawSize = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    let header = 8;
    let size = rawSize;
    if (rawSize === 1) {
      if (offset + 16 > buf.length) return null;
      const large = buf.readBigUInt64BE(offset + 8);
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(large);
      header = 16;
    } else if (rawSize === 0) {
      size = buf.length - offset;
    }
    if (size < header || offset + size > buf.length) return null;
    if (type === 'moov') {
      const end = offset + size;
      let cursor = offset + header;
      while (cursor + 8 <= end) {
        const rawChildSize = buf.readUInt32BE(cursor);
        const childType = buf.toString('ascii', cursor + 4, cursor + 8);
        let childHeader = 8;
        let childSize = rawChildSize;
        if (rawChildSize === 1) {
          if (cursor + 16 > end) return null;
          const large = buf.readBigUInt64BE(cursor + 8);
          if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null;
          childSize = Number(large);
          childHeader = 16;
        } else if (rawChildSize === 0) {
          childSize = end - cursor;
        }
        if (childSize < childHeader || cursor + childSize > end) return null;
        if (childType === 'mvhd') {
          const payload = cursor + childHeader;
          const version = buf[payload];
          const timescaleOffset = version === 1 ? payload + 20 : payload + 12;
          const durationOffset = version === 1 ? payload + 24 : payload + 16;
          const minimumLength = version === 1 ? 32 : 20;
          if (payload + minimumLength > cursor + childSize) return null;
          const timescale = buf.readUInt32BE(timescaleOffset);
          const duration =
            version === 1 ? Number(buf.readBigUInt64BE(durationOffset)) : buf.readUInt32BE(durationOffset);
          if (!Number.isFinite(timescale) || timescale <= 0 || !Number.isFinite(duration) || duration <= 0) {
            return null;
          }
          return Math.round((duration / timescale) * 1000);
        }
        cursor += childSize;
      }
      return null;
    }
    offset += size;
  }
  return null;
}

function wavDurationMs(buf: Buffer): number | null {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let byteRate = 0;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 8 + 12 <= buf.length) {
      byteRate = buf.readUInt32LE(offset + 16);
    } else if (id === 'data') {
      dataSize = size;
    }
    offset += 8 + size + (size % 2);
  }
  return byteRate > 0 && dataSize > 0 ? Math.round((dataSize / byteRate) * 1000) : null;
}

function externalDurationMs(file: string): number | null {
  try {
    const out = execFileSync('afinfo', [file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /estimated duration:\s*([\d.]+)\s*sec/i.exec(out);
    if (match) return Math.round(Number(match[1]) * 1000);
  } catch {
    // Try ffprobe next.
  }
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const sec = Number(out.trim());
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  } catch {
    // Duration cannot be probed in this runtime.
  }
  return null;
}

/**
 * Pure/local probe for the actual full-track recording, memoized by stat version.
 * Catalog/readiness checks use the dependency-free container parser first; only file
 * replacement (version change) recomputes it. Imports may request external exact
 * probing so stored durations keep matching the probed source metadata.
 */
export function probeTrackDurationMs(
  track: TrackIdentity,
  options: { preferExternal?: boolean } = {},
): number | null {
  const key = path.resolve(track.file);
  const cached = probedTrackDurations.get(key);
  const wantExact = options.preferExternal === true;
  if (cached?.version === track.version && (!wantExact || cached.exact)) return cached.durationMs;
  let durationMs: number | null = null;
  let usedExternal = false;
  if (wantExact) {
    durationMs = externalDurationMs(track.file);
    usedExternal = durationMs !== null;
  }
  if (durationMs === null) {
    try {
      const ext = path.extname(track.file).toLowerCase();
      if (ext === '.m4a' || ext === '.mp4') {
        durationMs = mp4DurationMs(fs.readFileSync(track.file));
      } else if (ext === '.wav') {
        durationMs = wavDurationMs(fs.readFileSync(track.file));
      }
    } catch {
      durationMs = null;
    }
  }
  if (durationMs === null && !wantExact) {
    durationMs = externalDurationMs(track.file);
    usedExternal = durationMs !== null;
  }
  probedTrackDurations.set(key, { version: track.version, durationMs, exact: usedExternal });
  return durationMs;
}

function parseObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function nonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasFourOptions(payload: Record<string, unknown>): boolean {
  if (!Array.isArray(payload.options) || payload.options.length !== 4) return false;
  const keys: string[] = [];
  for (const raw of payload.options) {
    if (!raw || typeof raw !== 'object') return false;
    const option = raw as Record<string, unknown>;
    if (typeof option.key !== 'string' || !nonEmptyText(option.text)) return false;
    keys.push(option.key);
  }
  return keys.slice().sort().join('') === 'ABCD';
}

function evaluatePersonalExamAudit(
  exam: string,
  items: Array<Record<string, unknown>>,
  materials: Array<Record<string, unknown>>,
  audio: PersonalExamAudioMeta | null,
  track: TrackIdentity | null,
): PersonalExamAudit {
  const missingContentItems: string[] = [];
  const invalidKeyItems: string[] = [];
  const missingAudioMappingItems: string[] = [];
  const blockedItems: string[] = [];
  const typeCounts: Record<string, number> = {};
  let keyedItems = 0;
  let listeningItems = 0;

  for (const it of items) {
    const id = String(it.item_id);
    const type = String(it.type);
    typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    if (String(it.transcription_state) === 'blocked' || String(it.key_state) === 'blocked' ||
        String(it.evidence_state) === 'blocked' || String(it.ai_review_state) === 'blocked') {
      blockedItems.push(id);
    }
    const payload = parseObject(it.payload_json);
    if (!payload) {
      missingContentItems.push(id);
      continue;
    }
    const answerKey = typeof payload.answerKey === 'string' ? payload.answerKey.trim() : '';
    if (LISTENING_TYPES[type]) {
      listeningItems++;
      const contentOk = (nonEmptyText(payload.spokenQuestion) || nonEmptyText(payload.stem)) && hasFourOptions(payload);
      if (!contentOk) missingContentItems.push(id);
      const optionKeys = Array.isArray(payload.options)
        ? payload.options
            .map((option) => (option && typeof option === 'object' ? String((option as Record<string, unknown>).key ?? '') : ''))
            .filter(Boolean)
        : [];
      if (!answerKey || !optionKeys.includes(answerKey)) invalidKeyItems.push(id);
      else keyedItems++;
      const mapping = String(it.audio_mapping ?? '');
      if (!it.segment_id || mapping === 'conflict_blocked' || mapping === 'missing_confirmed' || mapping === 'verify_shared_or_missing') {
        missingAudioMappingItems.push(id);
      }
    } else if (type === 'cet_reading') {
      if (!nonEmptyText(payload.stem) || !hasFourOptions(payload)) missingContentItems.push(id);
      const optionKeys = Array.isArray(payload.options)
        ? payload.options.map((option) => String((option as Record<string, unknown>)?.key ?? ''))
        : [];
      if (!answerKey || !optionKeys.includes(answerKey)) invalidKeyItems.push(id);
      else keyedItems++;
    } else if (type === 'word_bank') {
      if (!nonEmptyText(payload.targetWord)) missingContentItems.push(id);
      if (!/^[A-O]$/.test(answerKey)) invalidKeyItems.push(id);
      else keyedItems++;
    } else if (type === 'paragraph_match') {
      if (!nonEmptyText(payload.stem)) missingContentItems.push(id);
      if (!/^[A-P]$/.test(answerKey)) invalidKeyItems.push(id);
      else keyedItems++;
    } else if (type === 'cet_essay') {
      if (!nonEmptyText(payload.directions) && !nonEmptyText(payload.prompt) && !nonEmptyText(payload.title)) {
        missingContentItems.push(id);
      }
    } else if (type === 'zh_en') {
      if (!nonEmptyText(payload.chinese) && !nonEmptyText(payload.prompt) && !nonEmptyText(payload.sourceText)) {
        missingContentItems.push(id);
      }
    } else {
      missingContentItems.push(id);
    }
  }

  const missingMaterialContentIds = materials
    .filter((m) => PERSONAL_EXAM_CONTENT_MATERIAL_TYPES[String(m.type)] && !parseObject(m.content_json))
    .map((m) => String(m.material_id));
  const blockedMaterials = materials
    .filter((m) => String(m.review_state) === 'blocked')
    .map((m) => String(m.material_id));
  const allBlockedItems = Array.from(new Set([...blockedItems, ...blockedMaterials]));
  const audioMatched = Boolean(audio && audio.reviewState !== 'blocked' && audio.durationMs > 0);
  const audioDurationMs = audioMatched ? Number(audio!.durationMs) : null;
  const probedDurationMs = audioMatched && track ? probeTrackDurationMs(track) : null;
  const durationVerified =
    audioDurationMs !== null &&
    probedDurationMs !== null &&
    Math.abs(audioDurationMs - probedDurationMs) <= PERSONAL_EXAM_AUDIO_DRIFT_MS;

  const typeShapeOk =
    items.length === PERSONAL_EXAM_ITEM_COUNT &&
    Object.entries(PERSONAL_EXAM_TYPE_COUNTS).every(([type, expected]) => typeCounts[type] === expected);
  const keysOk = keyedItems === PERSONAL_EXAM_KEY_COUNT;

  let disabledReason: string | null = null;
  if (exam !== 'CET4') {
    disabledReason = '个人模考仅开放四级真题。';
  } else if (!typeShapeOk) {
    disabledReason = `试卷结构不完整（需 57 题：写作 1、听力 25、选词 10、匹配 10、仔细阅读 10、翻译 1）。`;
  } else if (missingContentItems.length > 0 || missingMaterialContentIds.length > 0) {
    disabledReason = `题面或材料内容不完整（缺 ${missingContentItems.length + missingMaterialContentIds.length} 处）。`;
  } else if (!keysOk || invalidKeyItems.length > 0) {
    disabledReason = `可靠标准答案不完整（${keyedItems}/55，异常 ${invalidKeyItems.length} 题）。`;
  } else if (missingAudioMappingItems.length > 0) {
    disabledReason = '听力题目未对应真实整轨或音频映射存在冲突。';
  } else if (allBlockedItems.length > 0) {
    disabledReason = `存在硬阻塞题目或材料（${allBlockedItems.length} 项）。`;
  } else if (!audioMatched) {
    disabledReason = '整轨录音缺失、损坏或与入库记录不符。';
  } else if (probedDurationMs === null) {
    disabledReason = '无法核验整轨录音的真实时长。';
  } else if (!durationVerified) {
    disabledReason = '整轨录音时长与元数据不一致。';
  }

  return {
    ready: disabledReason === null,
    disabledReason,
    totalItems: items.length,
    keyedItems,
    listeningItems,
    missingContentItems,
    invalidKeyItems,
    missingAudioMappingItems,
    missingMaterialContentIds,
    blockedItems: allBlockedItems,
    audioMatched,
    audioDurationMs,
    probedDurationMs,
    durationVerified,
  };
}

export interface PaperInspection {
  paperId: string;
  totalItems: number;
  publishableItems: number;
  fullAudioReady: boolean;
  audioAvailable: boolean;
  audioUrl: string | null;
  practiceOpenListeningSegments: number;
  practiceReadyItems: number;
  practiceSegments: Record<string, { practiceTier: ListeningPracticeTier; practiceReady: boolean }>;
  listeningAudit: {
    required: boolean;
    totalSegments: number;
    humanVerifiedSegments: number;
    autoAlignedSegments: number;
    placeholderSegments: number;
    invalidBoundarySegments: string[];
    missingCueOrEvidenceItems: string[];
    ready: boolean;
  };
  examPublishable: boolean;
  personalExamReady: boolean;
  personalExamDisabledReason: string | null;
  personalExamAudit: PersonalExamAudit;
  gaps: {
    missingTranscriptCount: number;
    missingKeyOrRubricCount: number;
    missingEvidenceCount: number;
    missingAiReviewCount: number;
    unverifiedAudioCount: number;
    blockedItems: string[];
  };
}

export async function validatePaperForPublish(db: DbClient, paperId: string) {
  return await db.withTransaction(async (tx) => {
    const ids: string[] = [];
    const states: number[] = [];
    const result = await inspectPaper(tx, paperId, (id, ready, changed) => {
      if (changed) {
        ids.push(id);
        states.push(Number(ready));
      }
    });
    if (ids.length) await tx.execute(
      `UPDATE items i SET item_publishable = s.ready
       FROM unnest($1::text[], $2::int[]) AS s(id,ready) WHERE i.item_id = s.id`,
      [ids, states],
    );
    if (result) {
      const ready = Number(result.examPublishable);
      await tx.execute('UPDATE papers SET exam_publishable = $1 WHERE paper_id = $2 AND exam_publishable IS DISTINCT FROM $1', [ready, paperId]);
    }
    return result;
  });
}

export async function inspectPaper(db: DbClient, paperId: string,
  onItem?: (id: string, ready: boolean, changed: boolean, item: Record<string, unknown>) => void): Promise<PaperInspection | null> {
  const paper = await db.queryOne(`SELECT exam, full_audio_json FROM papers WHERE paper_id = $1`, [paperId]) as
    | Record<string, unknown>
    | undefined;
  if (!paper) return null;

  const items = await db.query(`SELECT item_id, type, section_material_id, transcription_state, key_state, evidence_state, ai_review_state,
        audio_mapping, segment_id, printed_no, item_publishable, payload_json
      FROM items WHERE paper_id = $1 ORDER BY paper_order`, [paperId]);
  const materials = await db.query(`SELECT material_id, type, content_json, review_state
      FROM materials WHERE paper_id = $1 ORDER BY material_id`, [paperId]);

  // An individual checked segment needs a recording, not a confirmed exam stop time.
  const isListeningExam = paper.exam === 'CET4' || paper.exam === 'CET6';
  const audio = isListeningExam ? await recordedAudioAsync(paperId, paper.full_audio_json) : null;
  const localTrack = isListeningExam ? officialAudio(paperId) : null;
  const personalExamAudit = evaluatePersonalExamAudit(
    String(paper.exam),
    items,
    materials,
    audio,
    localTrack ? { file: localTrack.file, version: localTrack.version } : null,
  );
  const fullAudioDurationMs = audio && audio.reviewState !== 'blocked' ? audio.durationMs : null;
  const stopWritingAtMs = audio?.stopWritingAtMs ?? 0;
  let fullAudioReady = !isListeningExam || (audio?.reviewState === 'reviewed' &&
    audio.stopWritingVerified === true && Number.isSafeInteger(stopWritingAtMs) &&
    stopWritingAtMs > 0 && stopWritingAtMs <= audio.durationMs);
  const segRows = await db.query(`SELECT * FROM listening_segments WHERE paper_id = $1 ORDER BY start_ms ASC, segment_id ASC`, [paperId]) as Array<Record<string, unknown>>;
  const segMap = new Map(segRows.map((s) => [String(s.segment_id), s]));
  const cueRows = await db.query(`SELECT c.* FROM listening_cues c
       JOIN listening_segments s ON s.segment_id = c.segment_id
       WHERE s.paper_id = $1 ORDER BY c.segment_id, c.order_index ASC`, [paperId]) as Array<Record<string, unknown>>;
  const cuesBySeg = new Map<string, Array<Record<string, unknown>>>();
  for (const c of cueRows) {
    const sid = String(c.segment_id);
    const list = cuesBySeg.get(sid) ?? [];
    list.push(c);
    cuesBySeg.set(sid, list);
  }

  let humanVerifiedSegments = 0;
  let autoAlignedSegments = 0;
  let placeholderSegments = 0;
  const invalidBoundarySegments: string[] = [];
  const segmentReadyMap = new Map<string, boolean>();
  const segmentPhysics = new Map<
    string,
    { audioAssetOk: boolean; boundsValid: boolean; cuesValid: boolean; timingSource: string; reviewState: string }
  >();

  let previousEnd = 0;
  for (const s of segRows) {
    const sid = String(s.segment_id);
    const ts = String(s.timing_source ?? 'placeholder');
    const rs = String(s.review_state ?? 'pending');
    const startMs = Number(s.start_ms ?? 0);
    const endMs = Number(s.end_ms ?? 0);

    if (ts === 'human_verified') humanVerifiedSegments++;
    else if (ts === 'auto_aligned') autoAlignedSegments++;
    else placeholderSegments++;

    const segBoundsValid =
      startMs >= previousEnd &&
      endMs > startMs &&
      fullAudioDurationMs !== null && endMs <= fullAudioDurationMs;

    previousEnd = endMs;
    const segCues = cuesBySeg.get(sid) ?? [];
    const cuesValid = validIntervals(segCues.map(c => ({
      startMs: Number(c.start_ms), endMs: Number(c.end_ms),
    })), startMs, endMs);

    if (!segBoundsValid || !cuesValid) {
      invalidBoundarySegments.push(sid);
    }

    segmentReadyMap.set(sid, rs === 'reviewed' && ts === 'human_verified' &&
      s.audio_asset_id === audio?.assetId && segBoundsValid && cuesValid);
    segmentPhysics.set(sid, {
      audioAssetOk: !!audio && audio.reviewState !== 'blocked' && s.audio_asset_id === audio.assetId,
      boundsValid: segBoundsValid,
      cuesValid,
      timingSource: ts,
      reviewState: rs,
    });
  }

  if (isListeningExam && fullAudioReady) {
    if (segRows.some(s => s.audio_asset_id !== audio?.assetId) ||
        cueRows.some(c => Number(c.end_ms) > stopWritingAtMs)) fullAudioReady = false;
  }

  const missingTranscript: string[] = [];
  const missingKeyOrRubric: string[] = [];
  const missingEvidence: string[] = [];
  const missingAiReview: string[] = [];
  const unverifiedAudio: string[] = [];
  const missingCueOrEvidenceItems: string[] = [];
  const blockedItems: string[] = [];
  let publishableItems = 0;
  const itemCueEvidenceValid = new Map<string, boolean>();

  for (const it of items) {
    const id = String(it.item_id);
    if (it.transcription_state !== 'reviewed') missingTranscript.push(id);
    if (it.key_state !== 'reviewed') missingKeyOrRubric.push(id);
    if (it.evidence_state !== 'reviewed') missingEvidence.push(id);
    if (it.ai_review_state !== 'reviewed') missingAiReview.push(id);
    if (it.transcription_state === 'blocked' || it.key_state === 'blocked') blockedItems.push(id);

    let segmentTimingReady = true;
    if (it.audio_mapping || String(it.type).startsWith('listen_')) {
      const sid = it.segment_id ? String(it.segment_id) : null;
      const seg = sid ? segMap.get(sid) : undefined;
      const segCues = sid ? cuesBySeg.get(sid) ?? [] : [];
      const payload = JSON.parse(String(it.payload_json || '{}')) as {
        printedNo?: number;
        evidenceCueIds?: string[];
      };
      const printedNo = Number(it.printed_no ?? payload.printedNo ?? 0);
      const hasQuestionCue = segCues.some(
        (c) => c.kind === 'question' && c.cue_id === `${sid}-q${printedNo}` && String(c.text).trim().length > 0,
      );
      const evIds = Array.isArray(payload.evidenceCueIds) ? payload.evidenceCueIds : [];
      const hasValidEvidenceCues =
        evIds.length > 0 &&
        evIds.every((eid) => segCues.some((c) => c.cue_id === eid && c.kind === 'utterance' && String(c.text).trim().length > 0));

      if (!seg || !hasQuestionCue || !hasValidEvidenceCues) {
        missingCueOrEvidenceItems.push(id);
      }
      itemCueEvidenceValid.set(id, Boolean(seg && hasQuestionCue && hasValidEvidenceCues));
      segmentTimingReady = Boolean(it.audio_mapping && sid && segmentReadyMap.get(sid) && hasQuestionCue && hasValidEvidenceCues);
      if (it.audio_mapping !== 'verified' || !segmentTimingReady) {
        unverifiedAudio.push(id);
      }
    }

    const isPub = computeItemPublishable(it, segmentTimingReady);
    if (isPub) publishableItems++;
    onItem?.(id, isPub, Number(it.item_publishable ?? 0) !== Number(isPub), it);
  }

  const itemsBySegment = new Map<string, Array<Record<string, unknown>>>();
  for (const it of items) {
    const sid = it.segment_id ? String(it.segment_id) : null;
    if (!sid) continue;
    const list = itemsBySegment.get(sid) ?? [];
    list.push(it);
    itemsBySegment.set(sid, list);
  }
  const practiceSegments: Record<string, { practiceTier: ListeningPracticeTier; practiceReady: boolean }> = {};
  let practiceOpenListeningSegments = 0;
  for (const s of segRows) {
    const sid = String(s.segment_id);
    const physics = segmentPhysics.get(sid);
    const segItems = itemsBySegment.get(sid) ?? [];
    const allItemsReviewed =
      segItems.length > 0 &&
      segItems.every(
        (it) =>
          it.transcription_state === 'reviewed' &&
          it.key_state === 'reviewed' &&
          it.evidence_state === 'reviewed',
      );
    const allItemCuesValid =
      segItems.length > 0 && segItems.every((it) => itemCueEvidenceValid.get(String(it.item_id)) === true);
    const allAudioMappingsVerified =
      segItems.length > 0 && segItems.every((it) => it.audio_mapping === 'verified');
    const allAudioMappingsUsable =
      segItems.length > 0 &&
      segItems.every((it) => it.audio_mapping !== 'conflict_blocked' && it.audio_mapping !== 'missing_confirmed');
    let practiceTier: ListeningPracticeTier = 'locked';
    if (physics?.audioAssetOk && physics.boundsValid && physics.reviewState !== 'blocked') {
      if (!allItemsReviewed) {
        practiceTier = 'audio_only';
      } else if (physics.cuesValid && allItemCuesValid && allAudioMappingsUsable) {
        if (
          physics.timingSource === 'human_verified' &&
          physics.reviewState === 'reviewed' &&
          allAudioMappingsVerified
        ) {
          practiceTier = 'verified_official';
        } else if (physics.timingSource === 'auto_aligned') {
          practiceTier = 'auto_aligned_practice';
        }
      }
    }
    const practiceReady = practiceTier === 'auto_aligned_practice' || practiceTier === 'verified_official';
    if (practiceReady) practiceOpenListeningSegments++;
    practiceSegments[sid] = { practiceTier, practiceReady };
  }

  let practiceReadyItems = 0;
  for (const it of items) {
    const id = String(it.item_id);
    if (it.segment_id) {
      const segPractice = practiceSegments[String(it.segment_id)];
      if (segPractice?.practiceReady && itemCueEvidenceValid.get(id) === true) practiceReadyItems++;
    } else if (computeItemPublishable(it, false)) {
      practiceReadyItems++;
    }
  }

  const listeningAudit = {
    required: isListeningExam,
    totalSegments: segRows.length,
    humanVerifiedSegments,
    autoAlignedSegments,
    placeholderSegments,
    invalidBoundarySegments,
    missingCueOrEvidenceItems,
    ready:
      !isListeningExam ||
      (segRows.length > 0 &&
        humanVerifiedSegments === segRows.length &&
        invalidBoundarySegments.length === 0 &&
        missingCueOrEvidenceItems.length === 0 &&
        [...segmentReadyMap.values()].every(Boolean)),
  };

  const examPublishable =
    publishableItems === items.length &&
    items.length > 0 &&
    fullAudioReady &&
    listeningAudit.ready &&
    blockedItems.length === 0;
  return {
    paperId,
    totalItems: items.length,
    publishableItems,
    fullAudioReady,
    audioAvailable: !!audio,
    audioUrl: audio ? `/api/official/audio/${paperId}?v=${audio.sourceHash}` : null,
    practiceOpenListeningSegments,
    practiceReadyItems,
    practiceSegments,
    listeningAudit,
    examPublishable,
    personalExamReady: personalExamAudit.ready,
    personalExamDisabledReason: personalExamAudit.disabledReason,
    personalExamAudit,
    gaps: {
      missingTranscriptCount: missingTranscript.length,
      missingKeyOrRubricCount: missingKeyOrRubric.length,
      missingEvidenceCount: missingEvidence.length,
      missingAiReviewCount: missingAiReview.length,
      unverifiedAudioCount: unverifiedAudio.length,
      blockedItems,
    },
  };
}

export async function publishPaperVersion(db: DbClient, paperId: string) {
  return await db.withTransaction(async (tx) => {
    const paper = await tx.queryOne(`SELECT paper_id FROM papers WHERE paper_id = $1 FOR UPDATE`, [paperId]);
    if (!paper) return null;
    const validation = await validatePaperForPublish(tx, paperId);
    if (!validation) return null;

    if (validation.publishableItems === 0) {
      return {
        statusCode: 400,
        body: {
          error: 'NO_PUBLISHABLE_ITEMS',
          message: '当前试卷尚无通过全链路审校的题目，无法生成发布版本。',
          validation,
        },
      };
    }

    const scope = validation.examPublishable ? 'full_exam' : 'section_only';
    const now = new Date().toISOString();
    const contentHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(validation) + now)
      .digest('hex');
    const paperVersion = `${paperId}@pub-${contentHash.slice(0, 10)}`;

    await tx.execute(`INSERT INTO paper_versions
        (paper_version, paper_id, manifest_hash, content_hash, enhancement_version, availability_json, publish_scope, published_at, created_at)
       VALUES ($1, $2, $3, $4, 'm1-m5.v1', $5, $6, $7, $8)`, [paperVersion, paperId, contentHash, contentHash, JSON.stringify(validation), scope, now, now]);

    await tx.execute(`UPDATE papers SET current_paper_version = $1, exam_publishable = $2, updated_at = $3 WHERE paper_id = $4`, [paperVersion, validation.examPublishable ? 1 : 0, now, paperId]);

    return {
      statusCode: 200,
      body: { paperId, paperVersion, publishScope: scope, validation },
    };
  });
}

export async function splitMaterialIntoSegments(
  db: DbClient,
  sectionMaterialId: string,
  segments: Array<{
    segmentId: string;
    audioAssetId: string;
    trackOffsetMs: number;
    startMs: number;
    endMs: number;
    timingSource?: 'placeholder' | 'auto_aligned' | 'human_verified';
    itemIds: string[];
    reviewState: 'pending' | 'draft' | 'reviewed' | 'blocked';
  }>,
  options?: { seedPlaceholderOnly?: boolean; forceOverwriteReviewed?: boolean },
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await db.withTransaction(async (tx) => {
    const mat = await tx.queryOne(`SELECT material_id, paper_id, type FROM materials WHERE material_id = $1`, [sectionMaterialId]) as { material_id: string; paper_id: string; type: string } | undefined;
    if (!mat) return { statusCode: 404, body: { error: 'MATERIAL_NOT_FOUND' } };

    const now = new Date().toISOString();
    const seedOnly = options?.seedPlaceholderOnly === true;

    // P0-2: Protect human-reviewed segments and verified millisecond timings from rerun overwrites!
    const upsertSeg = seedOnly
      ? `INSERT INTO listening_segments
            (segment_id, paper_id, section_material_id, canonical_segment_id, audio_asset_id, track_offset_ms, start_ms, end_ms, timing_source, question_ids_json, review_state, updated_at)
           VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING`
      : `INSERT INTO listening_segments
            (segment_id, paper_id, section_material_id, canonical_segment_id, audio_asset_id, track_offset_ms, start_ms, end_ms, timing_source, question_ids_json, review_state, updated_at)
           VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT(segment_id) DO UPDATE SET
            audio_asset_id = excluded.audio_asset_id,
            track_offset_ms = excluded.track_offset_ms,
            start_ms = excluded.start_ms,
            end_ms = excluded.end_ms,
            timing_source = excluded.timing_source,
            question_ids_json = excluded.question_ids_json,
            review_state = excluded.review_state,
            updated_at = excluded.updated_at
           WHERE ${options?.forceOverwriteReviewed ? '1=1' : "(listening_segments.review_state != 'reviewed' AND listening_segments.timing_source != 'human_verified')"}`;

    const bindItem = seedOnly
      ? `UPDATE items SET segment_id = $1, updated_at = $2
           WHERE item_id = $3 AND section_material_id = $4 AND segment_id IS NULL`
      : `UPDATE items SET segment_id = $1, updated_at = $2 WHERE item_id = $3 AND section_material_id = $4`;

    let segmentsAffected = 0;
    let segmentsProtected = 0;
    let boundCount = 0;

    for (const seg of segments) {
      if (seg.endMs <= seg.startMs) {
        return { statusCode: 400, body: { error: 'INVALID_SEGMENT_RANGE', segmentId: seg.segmentId } };
      }
      const timingSource = seg.timingSource ?? (seedOnly ? 'placeholder' : 'auto_aligned');
      const res = await tx.execute(upsertSeg, [seg.segmentId, mat.paper_id, sectionMaterialId, seg.audioAssetId, seg.trackOffsetMs, seg.startMs, seg.endMs, timingSource, JSON.stringify(seg.itemIds), seg.reviewState, now]);
      if (Number(res.rowCount) > 0) segmentsAffected++;
      else segmentsProtected++;

      for (const itemId of seg.itemIds) {
        const r = await tx.execute(bindItem, [seg.segmentId, now, itemId, sectionMaterialId]);
        boundCount += Number(r.rowCount);
      }
    }

    return {
      statusCode: 200,
      body: {
        sectionMaterialId,
        paperId: mat.paper_id,
        segmentsCreated: segmentsAffected,
        segmentsProtected,
        itemsBound: boundCount,
      },
    };
  });
}

export async function patchPaperFullAudio(
  db: DbClient,
  paperId: string,
  audio: {
    assetId: string;
    sourceHash: string;
    durationMs: number | null;
    stopWritingAtMs: number | null;
    stopWritingVerified?: boolean;
    candidateMs?: number;
    reviewState: 'pending' | 'draft' | 'reviewed' | 'blocked';
  },
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const paper = await db.queryOne(`SELECT paper_id FROM papers WHERE paper_id = $1`, [paperId]);
  if (!paper) return { statusCode: 404, body: { error: 'PAPER_NOT_FOUND' } };

  if (audio.durationMs !== null && audio.durationMs <= 0) {
    return { statusCode: 400, body: { error: 'INVALID_AUDIO_DURATION' } };
  }
  if (audio.stopWritingAtMs !== null) {
    if (audio.stopWritingAtMs <= 0 || (audio.durationMs !== null && audio.stopWritingAtMs > audio.durationMs)) {
      return { statusCode: 400, body: { error: 'STOP_WRITING_EXCEEDS_DURATION' } };
    }
  }
  if (audio.stopWritingVerified && (!audio.durationMs || !audio.stopWritingAtMs)) {
    return {
      statusCode: 400,
      body: { error: 'STOP_WRITING_REQUIRES_REAL_DURATION_AND_TIMESTAMP' },
    };
  }

  const normalized = {
    ...audio,
    stopWritingVerified: Boolean(audio.stopWritingVerified),
  };
  const now = new Date().toISOString();
  await db.execute(`UPDATE papers SET full_audio_json = $1, updated_at = $2 WHERE paper_id = $3`, [JSON.stringify(normalized), now, paperId]);
  return { statusCode: 200, body: { paperId, fullAudio: normalized } };
}

export async function patchItemReview(
  db: DbClient,
  itemId: string,
  patch: {
    transcriptionState?: 'pending' | 'draft' | 'reviewed' | 'blocked';
    keyState?: 'pending' | 'draft' | 'reviewed' | 'blocked';
    evidenceState?: 'pending' | 'draft' | 'reviewed' | 'blocked';
    aiReviewState?: 'pending' | 'draft' | 'reviewed' | 'blocked';
    audioMapping?: 'verify_listed' | 'verify_shared_or_missing' | 'verified' | 'missing_confirmed' | 'conflict_blocked';
    payloadJson?: Record<string, unknown>;
  },
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await db.withTransaction(async (tx) => {
    const item = await tx.queryOne(`SELECT * FROM items WHERE item_id = $1 FOR UPDATE`, [itemId]) as
      | Record<string, unknown>
      | undefined;
    if (!item) return { statusCode: 404, body: { error: 'ITEM_NOT_FOUND' } };

    const tState = patch.transcriptionState ?? String(item.transcription_state);
    const kState = patch.keyState ?? String(item.key_state);
    const eState = patch.evidenceState ?? String(item.evidence_state);
    const aState = patch.aiReviewState ?? String(item.ai_review_state);
    const audioMap = patch.audioMapping !== undefined ? patch.audioMapping : (item.audio_mapping as string | null);

    const now = new Date().toISOString();
    await tx.execute(`UPDATE items
       SET transcription_state = $1,
           key_state = $2,
           evidence_state = $3,
           ai_review_state = $4,
           audio_mapping = $5,
           payload_json = COALESCE($6, payload_json),
           updated_at = $7
       WHERE item_id = $8`, [tState, kState, eState, aState, audioMap, patch.payloadJson ? JSON.stringify(patch.payloadJson) : null, now, itemId]);

    // Use the same cue, timing and evidence checks as the catalog and exam.
    await validatePaperForPublish(tx, String(item.paper_id));
    const publishable = (await tx.queryOne('SELECT item_publishable FROM items WHERE item_id=$1', [itemId]))?.item_publishable === 1;

    return {
      statusCode: 200,
      body: {
        itemId,
        transcriptionState: tState,
        keyState: kState,
        evidenceState: eState,
        aiReviewState: aState,
        audioMapping: audioMap,
        itemPublishable: publishable,
      },
    };
  });
}
