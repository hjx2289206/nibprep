import {
  getRemainingDailyReviewBudget,
  getVocabStudyOverview,
  listDueVocabStudyWords,
  rateStudyWord,
} from './vocabStudy.js';
import { assertExamLockedError, hasInProgressExam } from './tutor/examLock.js';
import { evaluateItemPermissions } from './tutor/itemAccess.js';
import { currentUserId } from '../auth/identity.js';
import crypto from 'node:crypto';
import type { DbClient } from '../db/database.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  AudioWindow,
  MistakeCheckResult,
  MobileCue,
  MobileTrack,
  RateWordResult,
  ReviewItem,
  ReviewItemOption,
  ReviewWord,
  ReviewWordSource,
  TodaySummary,
  WordRating,
} from '../../shared/mobileReview.js';
import { assertAttemptOwnsItem, loadAttempt } from './attemptGuard.js';
import { loadOfficialListeningSegments } from './officialPaperLoader.js';
import type { ListeningFixtureSegment } from '../../shared/runtimeContent.js';
import { inspectPaper } from './workbenchService.js';
import { recordSegmentProgress } from './listeningEngine.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const STAGE_INTERVALS_DAYS = [0, 1, 3, 7, 15, 30] as const;
const RATING_VALUES = ['again', 'hard', 'known'] as const;

const rateBodySchema = z
  .object({
    rating: z.enum(RATING_VALUES),
    actionId: z.string().min(1).max(128),
  })
  .strict();
const checkBodySchema = z.object({ answer: z.string().min(1).max(300) }).strict();
const masterBodySchema = z.object({ mastered: z.boolean() }).strict();
const progressBodySchema = z.object({ positionMs: z.number().finite().nonnegative() }).strict();
const unsureBodySchema = z.object({ unsure: z.boolean() }).strict();

interface FormalPaperInfo {
  paperId: string;
  label: string;
  audioUrl: string | null;
  audioAvailable: boolean;
}

interface SegmentProgressRow {
  segmentId: string;
  positionMs: number;
  updatedAt: string;
}

interface TrackEntry {
  track: MobileTrack;
  updatedAt: string | null;
  progressMs: number;
}

interface VocabContextRow {
  contextId: string;
  vocabId: string;
  surfaceForm: string;
  sentence: string;
  paperId: string;
  itemId: string;
  audioTimeMs: number | null;
  createdAt: string;
}

interface MistakeCandidate {
  item: ReviewItem;
  row: ItemHistoryRow;
  latestMistakeAt: string;
  mistakeFingerprint: string;
  permissions: {
    subtitles: boolean;
    evidence: boolean;
    answer: boolean;
    hints: boolean;
  };
  accessReason: string;
}

interface MasteryEvent {
  mastered: boolean;
  basedOnMistakeAt: string | null;
  basedOnMistakeFingerprint: string | null;
  createdAt: string;
}

interface ItemHistoryRow {
  attemptId: string;
  itemId: string;
  paperId: string;
  type: string;
  printedNo: number | null;
  segmentId: string | null;
  sectionMaterialId: string | null;
  payloadJson: string;
  isCorrect: number | null;
  confidence: string | null;
  updatedAt: string;
  startedAtMs: number;
}


const MISTAKE_MASTERY_EVENT = 'mobile_mistake_mastery';
const MISTAKE_MASTERY_SKILL = 'mobile.mistake_mastery';
const MISTAKE_MASTERY_SOURCE = 'user_self_report';



function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeAnswer(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toUpperCase();
}

function paperLabel(row: { exam_year?: unknown; month?: unknown; variant?: unknown }): string {
  const year = Number(row.exam_year ?? 2025);
  const month = row.month === null || row.month === undefined ? null : Number(row.month);
  const variant = row.variant === null || row.variant === undefined ? 1 : Number(row.variant);
  const prefix = month && Number.isFinite(month) ? `${year}-${String(month).padStart(2, '0')}` : String(year);
  return `${prefix} 第${Number.isFinite(variant) && variant > 0 ? variant : 1}套`;
}

async function inProgressExamPaperIds(db: DbClient, userId: string): Promise<Set<string>> {
  const rows = await db.query(`SELECT DISTINCT paper_id FROM attempts
       WHERE user_id = $1 AND mode = 'exam' AND status = 'in_progress'`, [userId]) as Array<{ paper_id: string }>;
  return new Set(rows.map((r) => String(r.paper_id)));
}

async function formalPaperRows(db: DbClient): Promise<Array<{
  paperId: string;
  label: string;
  examYear: number;
  month: number | null;
  variant: number | null;
}>> {
  const rows = await db.query(`SELECT paper_id, exam_year, month, variant FROM papers
       WHERE is_fixture = 0 AND exam = 'CET4' AND exam_year = 2025
       ORDER BY month DESC, variant ASC, paper_id ASC`) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    paperId: String(r.paper_id),
    label: paperLabel(r),
    examYear: Number(r.exam_year),
    month: r.month === null || r.month === undefined ? null : Number(r.month),
    variant: r.variant === null || r.variant === undefined ? null : Number(r.variant),
  }));
}

async function loadAllowedPaperInfos(
  db: DbClient,
  blockedPaperIds: Set<string>,
): Promise<Map<string, FormalPaperInfo>> {
  const out = new Map<string, FormalPaperInfo>();
  for (const row of await formalPaperRows(db)) {
    if (blockedPaperIds.has(row.paperId)) continue;
    const validation = await inspectPaper(db, row.paperId);
    if (!validation) continue;
    const audioUrl =
      typeof validation.audioUrl === 'string' && validation.audioUrl
        ? validation.audioUrl
        : null;
    out.set(row.paperId, {
      paperId: row.paperId,
      label: row.label,
      audioUrl,
      audioAvailable: validation.audioAvailable === true,
    });
  }
  return out;
}

async function loadFormalVocabContexts(
  db: DbClient,
  userId: string,
  paperInfos: Map<string, FormalPaperInfo>,
): Promise<Map<string, VocabContextRow[]>> {
  const rows = await db.query(`SELECT vc.context_id, vc.vocab_id, vc.surface_form, vc.sentence, vc.paper_id,
              vc.item_id, vc.audio_time_ms, vc.created_at
       FROM vocab_contexts vc
       JOIN vocab_entries ve ON ve.vocab_id = vc.vocab_id
       WHERE ve.user_id = $1
       ORDER BY vc.created_at DESC, vc.context_id DESC`, [userId]) as Array<Record<string, unknown>>;
  const byVocab = new Map<string, VocabContextRow[]>();
  for (const r of rows) {
    const paperId = String(r.paper_id);
    if (!paperInfos.has(paperId) || paperId.startsWith('FIXTURE-')) continue;
    const vocabId = String(r.vocab_id);
    const list = byVocab.get(vocabId) ?? [];
    list.push({
      contextId: String(r.context_id),
      vocabId,
      surfaceForm: String(r.surface_form ?? ''),
      sentence: String(r.sentence ?? ''),
      paperId,
      itemId: String(r.item_id ?? ''),
      audioTimeMs:
        r.audio_time_ms === null || r.audio_time_ms === undefined
          ? null
          : Number(r.audio_time_ms),
      createdAt: String(r.created_at ?? ''),
    });
    byVocab.set(vocabId, list);
  }
  return byVocab;
}

async function loadReviewWords(
  db: DbClient,
  userId: string,
  nowMs: number = Date.now(),
): Promise<ReviewWord[]> {
  // Global exam lock: during any live exam, surface 0 due review cards so today.dueCount
  // and /api/mobile/words match the 403 rating lock consistently across devices.
  if (await hasInProgressExam(db, userId)) {
    return [];
  }
  const blocked = await inProgressExamPaperIds(db, userId);
  const paperInfos = await loadAllowedPaperInfos(db, blocked);
  const contextsByVocab = await loadFormalVocabContexts(db, userId, paperInfos);
  const entries = await db.query(`SELECT vocab_id, lemma, phonetic, pos, meaning_zh, status, created_at, updated_at
       FROM vocab_entries WHERE user_id = $1
       ORDER BY updated_at DESC, created_at DESC`, [userId]) as Array<Record<string, unknown>>;
  const states = new Map<
    string,
    { stage: number; lapseCount: number; dueAtMs: number; nextReviewAt: string | null }
  >();
  const stateRows = await db.query(`SELECT vrs.vocab_id, vrs.stage, vrs.lapse_count, vrs.next_review_at
       FROM vocab_review_states vrs
       JOIN vocab_entries ve ON ve.vocab_id = vrs.vocab_id
       WHERE ve.user_id = $1`, [userId]) as Array<Record<string, unknown>>;
  for (const r of stateRows) {
    const next = r.next_review_at ? String(r.next_review_at) : null;
    const parsed = next ? Date.parse(next) : NaN;
    states.set(String(r.vocab_id), {
      stage: Number(r.stage ?? 0),
      lapseCount: Number(r.lapse_count ?? 0),
      dueAtMs: Number.isFinite(parsed) ? parsed : 0,
      nextReviewAt: next,
    });
  }
  const progressByLemma = new Map<
    string,
    { stage: number; lapseCount: number; dueAtMs: number; nextReviewAt: string | null }
  >();
  const progressRows = await db.query(
    `SELECT lemma, stage, lapse_count, mastery_status, next_review_at
       FROM vocab_word_progress
      WHERE user_id = $1 AND mastery_status <> 'new'`,
    [userId],
  ) as Array<Record<string, unknown>>;
  for (const r of progressRows) {
    const next = r.next_review_at ? String(r.next_review_at) : null;
    const parsed = next ? Date.parse(next) : NaN;
    progressByLemma.set(String(r.lemma ?? '').toLowerCase(), {
      stage: Number(r.stage ?? 0),
      lapseCount: Number(r.lapse_count ?? 0),
      dueAtMs: Number.isFinite(parsed) ? parsed : 0,
      nextReviewAt: next,
    });
  }

  const allContexts: VocabContextRow[] = [];
  for (const entry of entries) {
    const contexts = contextsByVocab.get(String(entry.vocab_id)) ?? [];
    if (contexts.length) allContexts.push(...contexts);
  }
  const itemKey = (paperId: string, itemId: string) => `${paperId}\0${itemId}`;
  const itemById = new Map<string, { printedNo: number | null; segmentId: string | null }>();
  if (allContexts.length > 0) {
    const uniqueItemIds = Array.from(new Set(allContexts.map((ctx) => ctx.itemId)));
    const itemRows = await db.query(
      `SELECT item_id, paper_id, printed_no, segment_id FROM items WHERE item_id = ANY($1::text[])`,
      [uniqueItemIds],
    ) as Array<Record<string, unknown>>;
    for (const row of itemRows) {
      itemById.set(itemKey(String(row.paper_id), String(row.item_id)), {
        printedNo: row.printed_no === null || row.printed_no === undefined ? null : Number(row.printed_no),
        segmentId: row.segment_id ? String(row.segment_id) : null,
      });
    }
  }
  const fallbackSegmentById = new Map<string, string>();
  const fallbackIds = Array.from(new Set(
    allContexts
      .filter((ctx) => !itemById.get(itemKey(ctx.paperId, ctx.itemId))?.segmentId)
      .map((ctx) => ctx.itemId),
  ));
  if (fallbackIds.length > 0) {
    const segRows = await db.query(
      `SELECT paper_id, segment_id FROM listening_segments WHERE segment_id = ANY($1::text[])`,
      [fallbackIds],
    ) as Array<{ paper_id: string; segment_id: string }>;
    for (const row of segRows) fallbackSegmentById.set(itemKey(String(row.paper_id), String(row.segment_id)), String(row.segment_id));
  }
  const segmentForContext = (ctx: VocabContextRow): string | null => {
    const item = itemById.get(itemKey(ctx.paperId, ctx.itemId));
    if (item?.segmentId) return item.segmentId;
    return fallbackSegmentById.get(itemKey(ctx.paperId, ctx.itemId)) ?? null;
  };
  const neededSegmentIds = Array.from(new Set(
    allContexts.map(segmentForContext).filter((id): id is string => Boolean(id)),
  ));
  const cuesBySegment = new Map<string, Array<Record<string, unknown>>>();
  if (neededSegmentIds.length > 0) {
    const cueRows = await db.query(
      `SELECT segment_id, cue_id, kind, start_ms, end_ms, text FROM listening_cues
        WHERE segment_id = ANY($1::text[]) ORDER BY segment_id, order_index ASC`,
      [neededSegmentIds],
    ) as Array<Record<string, unknown>>;
    for (const cue of cueRows) {
      const sid = String(cue.segment_id);
      const list = cuesBySegment.get(sid) ?? [];
      list.push(cue);
      cuesBySegment.set(sid, list);
    }
  }

  const words: Array<{ word: ReviewWord; isNew: boolean; order: number }> = [];
  const seenLemmas = new Set<string>();
  for (const [order, entry] of entries.entries()) {
    const vocabId = String(entry.vocab_id);
    const contexts = contextsByVocab.get(vocabId) ?? [];
    if (!contexts.length) continue;
    const primary = contexts[0];
    const paperInfo = paperInfos.get(primary.paperId);
    const sources: ReviewWordSource[] = contexts.map((ctx) => {
      const item = itemById.get(itemKey(ctx.paperId, ctx.itemId));
      const info = paperInfos.get(ctx.paperId);
      const printed = item?.printedNo;
      const url = info?.audioUrl;
      const segmentId = segmentForContext(ctx);
      const cues = segmentId ? cuesBySegment.get(segmentId) ?? [] : [];
      let audio: AudioWindow | null = null;
      if (url && segmentId && cues.length > 0) {
        const sentence = normalizeText(ctx.sentence);
        let cue: Record<string, unknown> | undefined;
        if (sentence) {
          cue = cues.find((c) => {
            const text = normalizeText(String(c.text ?? ''));
            return text.length > 0 && (text.includes(sentence) || sentence.includes(text));
          });
        }
        if (!cue && ctx.audioTimeMs !== null && Number.isFinite(ctx.audioTimeMs)) {
          const at = ctx.audioTimeMs;
          cue = cues.find((c) => at >= Number(c.start_ms) && at <= Number(c.end_ms));
        }
        if (cue) {
          const startMs = Number(cue.start_ms);
          const endMs = Number(cue.end_ms);
          if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
            audio = { url, startMs, endMs };
          }
        }
      }
      return {
        contextId: ctx.contextId,
        paperId: ctx.paperId,
        itemId: ctx.itemId,
        sentence: ctx.sentence,
        surfaceForm: ctx.surfaceForm,
        sourceLabel: printed
          ? `${info?.label ?? ctx.paperId} · 第 ${printed} 题`
          : (info?.label ?? ctx.paperId),
        audio,
      };
    });
    const primaryPrinted = itemById.get(itemKey(primary.paperId, primary.itemId))?.printedNo;
    const sourceLabel = primaryPrinted
      ? `${paperInfo?.label ?? primary.paperId} · 第 ${primaryPrinted} 题`
      : (paperInfo?.label ?? primary.paperId);
    const lemmaLower = String(entry.lemma ?? '').trim().toLowerCase();
    if (!lemmaLower || seenLemmas.has(lemmaLower)) continue;
    seenLemmas.add(lemmaLower);
    const state = progressByLemma.get(lemmaLower) ?? states.get(vocabId);
    const word: ReviewWord = {
      vocabId,
      word: String(entry.lemma ?? ''),
      meaning: String(entry.meaning_zh ?? ''),
      sentence: primary.sentence,
      stage: state?.stage ?? 0,
      lapseCount: state?.lapseCount ?? 0,
      dueAtMs: state?.dueAtMs ?? 0,
      audio: sources[0]?.audio ?? null,
      phonetic: String(entry.phonetic ?? ''),
      pos: String(entry.pos ?? ''),
      sourceLabel,
      sources,
    };
    words.push({ word, isNew: !state, order });
  }

  // Merge due wordbook study words (deduplicated by lemma) so mobile /words queue
  // and /api/mobile/today dueCount share the exact same authoritative due set.
  const [dueStudyWords, remainingBudget] = await Promise.all([
    listDueVocabStudyWords(db, userId, nowMs, { applyBudget: false }),
    getRemainingDailyReviewBudget(db, userId, nowMs),
  ]);
  let studyOrder = entries.length;
  for (const item of dueStudyWords) {
    const lemmaLower = item.lemma.toLowerCase();
    if (seenLemmas.has(lemmaLower)) continue;
    seenLemmas.add(lemmaLower);
    words.push({
      word: {
        vocabId: `study:${lemmaLower}`,
        word: item.lemma,
        meaning: item.meaningZh,
        sentence: item.sentence,
        stage: item.stage,
        lapseCount: item.lapseCount,
        dueAtMs: item.dueAtMs,
        audio: null,
        phonetic: item.phonetic,
        pos: item.pos,
        sourceLabel: item.sourceLabel,
        sources: [],
      },
      isNew: false,
      order: studyOrder++,
    });
  }

  const bucket = (item: { word: ReviewWord; isNew: boolean }) => {
    const due = item.word.dueAtMs <= nowMs;
    if (due && item.word.lapseCount >= 2) return 0;
    if (due && !item.isNew) return 1;
    if (item.isNew) return 2;
    return 3;
  };
  words.sort((a, b) => {
    const ba = bucket(a);
    const bb = bucket(b);
    if (ba !== bb) return ba - bb;
    if (ba === 2) return a.order - b.order;
    if (a.word.dueAtMs !== b.word.dueAtMs) return a.word.dueAtMs - b.word.dueAtMs;
    return a.order - b.order;
  });

  // Apply daily review budget uniformly AFTER merging and deduplicating saved + wordbook words.
  // Non-due future saved words remain visible in 词表 browsing, while due items are strictly bounded.
  const out: ReviewWord[] = [];
  let dueKept = 0;
  for (const entry of words) {
    if (entry.word.dueAtMs <= nowMs) {
      if (dueKept >= remainingBudget) continue;
      dueKept += 1;
    }
    out.push(entry.word);
  }
  return out;
}

async function loadSegmentProgressMap(
  db: DbClient,
  userId: string,
): Promise<Map<string, SegmentProgressRow>> {
  const rows = await db.query(`SELECT sa.segment_id, sa.play_position_ms, sa.updated_at
       FROM segment_attempts sa
       JOIN attempts a ON a.attempt_id = sa.attempt_id
       JOIN papers p ON p.paper_id = a.paper_id
       WHERE a.user_id = $1 AND a.mode != 'exam' AND a.status != 'aborted'
         AND p.is_fixture = 0 AND p.exam = 'CET4' AND p.exam_year = 2025
       ORDER BY sa.updated_at DESC, sa.segment_id DESC`, [userId]) as Array<Record<string, unknown>>;
  const out = new Map<string, SegmentProgressRow>();
  for (const r of rows) {
    const segmentId = String(r.segment_id);
    if (out.has(segmentId)) continue;
    const ms = Number(r.play_position_ms ?? 0);
    out.set(segmentId, {
      segmentId,
      positionMs: Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0,
      updatedAt: String(r.updated_at ?? ''),
    });
  }
  return out;
}

const SEGMENT_TYPE_LABELS: Record<string, string> = {
  listen_news: '新闻',
  listen_conversation: '对话',
  listen_passage: '篇章',
  listen_lecture: '讲座',
};

async function loadAvailableTracks(
  db: DbClient,
  userId: string,
  paperInfos: Map<string, FormalPaperInfo>,
): Promise<{ tracks: MobileTrack[]; progress: Map<string, SegmentProgressRow>; entries: TrackEntry[] }> {
  const progress = await loadSegmentProgressMap(db, userId);
  const tracks: MobileTrack[] = [];
  const entries: TrackEntry[] = [];
  for (const info of paperInfos.values()) {
    if (!info.audioAvailable || !info.audioUrl) continue;
    const segments = await loadOfficialListeningSegments(db, info.paperId, {
      allowAutoAlignedPractice: true,
    });
    const loaded: Array<{ segment: ListeningFixtureSegment }> = [];
    for (const segment of segments) {
      if (!segment.cues.length) continue;
      loaded.push({ segment });
    }
    const counts = new Map<string, number>();
    for (const { segment } of loaded) {
      const typeLabel = SEGMENT_TYPE_LABELS[segment.type] ?? segment.type;
      const nextCount = (counts.get(segment.type) ?? 0) + 1;
      counts.set(segment.type, nextCount);
      const startMs = segment.rangeMs[0];
      const endMs = segment.rangeMs[1];
      const saved = progress.get(segment.segmentId);
      const rawPosition = saved?.positionMs ?? 0;
      const positionMs = Math.max(0, Math.min(endMs, Math.round(rawPosition)));
      const cues: MobileCue[] = segment.cues.map((cue) => ({
        id: cue.id,
        sentenceId: cue.sentenceId ?? null,
        kind: cue.kind,
        ...(cue.speaker ? { speaker: cue.speaker } : {}),
        startMs: cue.rangeMs[0],
        endMs: cue.rangeMs[1],
        text: cue.text,
      }));
      const itemIds = segment.questions.map((q) => q.itemId);
      const track: MobileTrack = {
        paperId: info.paperId,
        segmentId: segment.segmentId,
        title: `${info.label} · ${typeLabel} ${nextCount}`,
        url: info.audioUrl,
        startMs,
        endMs,
        positionMs,
        cues,
        paperLabel: info.label,
        durationMs: endMs - startMs,
        ...(itemIds[0] ? { itemId: itemIds[0] } : {}),
        itemIds,
      };
      tracks.push(track);
      entries.push({
        track,
        updatedAt: saved?.updatedAt ?? null,
        progressMs: rawPosition,
      });
    }
  }
  return { tracks, progress, entries };
}

async function locateFormalSegment(db: DbClient, segmentId: string): Promise<{
  paperId: string;
  formal: boolean;
} | null> {
  const row = await db.queryOne(`SELECT ls.paper_id, p.is_fixture, p.exam, p.exam_year
       FROM listening_segments ls
       JOIN papers p ON p.paper_id = ls.paper_id
       WHERE ls.segment_id = $1`, [segmentId]) as Record<string, unknown> | undefined;
  if (!row) return null;
  const formal =
    Number(row.is_fixture) === 0 && String(row.exam) === 'CET4' && Number(row.exam_year) === 2025;
  return { paperId: String(row.paper_id), formal };
}

async function loadMasteryEvents(db: DbClient, userId: string): Promise<Map<string, MasteryEvent>> {
  const rows = await db.query(`SELECT payload_json, created_at FROM learning_events
       WHERE user_id = $1 AND event_type = $2 AND skill_id = $3 AND source_kind = $4
       ORDER BY created_at DESC, event_id DESC`, [userId, MISTAKE_MASTERY_EVENT, MISTAKE_MASTERY_SKILL, MISTAKE_MASTERY_SOURCE]) as Array<
    Record<string, unknown>
  >;
  const out = new Map<string, MasteryEvent>();
  for (const row of rows) {
    const payload = parseJsonRecord(row.payload_json);
    const itemId = typeof payload.itemId === 'string' ? payload.itemId : '';
    if (!itemId || out.has(itemId)) continue;
    out.set(itemId, {
      mastered: payload.mastered === true,
      basedOnMistakeAt:
        typeof payload.basedOnMistakeAt === 'string' ? payload.basedOnMistakeAt : null,
      basedOnMistakeFingerprint:
        typeof payload.basedOnMistakeFingerprint === 'string'
          ? payload.basedOnMistakeFingerprint
          : null,
      createdAt: String(row.created_at ?? ''),
    });
  }
  return out;
}

function masteryApplies(
  event: MasteryEvent | undefined,
  latestMistakeAt: string,
  fingerprint: string,
): boolean {
  if (!event || !event.mastered) return false;
  if (event.basedOnMistakeFingerprint !== null) {
    return event.basedOnMistakeFingerprint === fingerprint;
  }
  if (event.basedOnMistakeAt !== null) return latestMistakeAt <= event.basedOnMistakeAt;
  return latestMistakeAt <= event.createdAt;
}

async function loadSubmittedExamMistakeRows(
  db: DbClient,
  userId: string,
  paperInfos: Map<string, FormalPaperInfo>,
): Promise<ItemHistoryRow[]> {
  const attempts = await db.query(`SELECT a.attempt_id, a.paper_id, a.frozen_snapshot_json, a.submitted_at, a.started_at_ms
       FROM attempts a
       JOIN papers p ON p.paper_id = a.paper_id
       WHERE a.user_id = $1 AND a.mode = 'exam' AND a.status = 'submitted'
         AND p.is_fixture = 0 AND p.exam = 'CET4' AND p.exam_year = 2025
       ORDER BY a.submitted_at ASC, a.attempt_id ASC`, [userId]) as Array<Record<string, unknown>>;
  const out: ItemHistoryRow[] = [];
  const itemsByPaper = new Map<string, Array<Record<string, unknown>>>();
  for (const att of attempts) {
    const paperId = String(att.paper_id);
    if (!paperInfos.has(paperId)) continue;
    const snapshot = parseJsonRecord(att.frozen_snapshot_json);
    if (!Object.keys(snapshot).length) continue;
    const submittedAt =
      typeof snapshot.submittedAt === 'string' && snapshot.submittedAt
        ? snapshot.submittedAt
        : typeof att.submitted_at === 'string' && att.submitted_at
          ? att.submitted_at
          : new Date(Number(att.started_at_ms ?? 0)).toISOString();
    let itemRows = itemsByPaper.get(paperId);
    if (!itemRows) {
      itemRows = await db.query(`SELECT item_id, printed_no, type, segment_id, section_material_id, payload_json,
                  transcription_state, key_state, evidence_state
           FROM items WHERE paper_id = $1`, [paperId]) as Array<Record<string, unknown>>;
      itemsByPaper.set(paperId, itemRows);
    }
    const qualified = itemRows.filter(
      (r) =>
        r.transcription_state === 'reviewed' &&
        r.key_state === 'reviewed' &&
        r.evidence_state === 'reviewed',
    );
    const byId = new Map<string, Record<string, unknown>>();
    const byNo = new Map<number, Record<string, unknown>>();
    for (const item of qualified) {
      byId.set(String(item.item_id), item);
      const no = Number(item.printed_no);
      if (Number.isSafeInteger(no) && no > 0) byNo.set(no, item);
    }
    const seen = new Set<string>();
    const pushWrong = (item: Record<string, unknown>) => {
      const itemId = String(item.item_id);
      const key = `${String(att.attempt_id)}|${itemId}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        attemptId: String(att.attempt_id),
        itemId,
        paperId,
        type: String(item.type ?? ''),
        printedNo:
          item.printed_no === null || item.printed_no === undefined
            ? null
            : Number(item.printed_no),
        segmentId: item.segment_id ? String(item.segment_id) : null,
        sectionMaterialId: item.section_material_id ? String(item.section_material_id) : null,
        payloadJson: String(item.payload_json ?? '{}'),
        isCorrect: 0,
        confidence: null,
        updatedAt: submittedAt,
        startedAtMs: Number(att.started_at_ms ?? 0),
      });
    };

    const reviewRows = Array.isArray(snapshot.review) ? snapshot.review : [];
    let hasReview = false;
    for (const raw of reviewRows) {
      if (!raw || typeof raw !== 'object') continue;
      hasReview = true;
      const row = raw as Record<string, unknown>;
      const no = Number(row.no);
      const chosen = row.chosen;
      const correct = row.correct;
      if (!Number.isSafeInteger(no) || no <= 0) continue;
      if (chosen === null || chosen === undefined || String(chosen).trim() === '') continue;
      if (correct === null || correct === undefined || String(correct).trim() === '') continue;
      if (
        String(chosen).trim().toUpperCase() === String(correct).trim().toUpperCase()
      ) {
        continue;
      }
      const item = byNo.get(no);
      if (item) pushWrong(item);
    }
    if (!hasReview && Array.isArray(snapshot.answers)) {
      for (const raw of snapshot.answers) {
        if (!raw || typeof raw !== 'object') continue;
        const ans = raw as Record<string, unknown>;
        const itemId = typeof ans.itemId === 'string' ? ans.itemId : '';
        const chosen = ans.answer;
        if (!itemId || chosen === null || chosen === undefined || String(chosen).trim() === '') {
          continue;
        }
        const item = byId.get(itemId);
        if (!item) continue;
        const payload = parseJsonRecord(item.payload_json);
        const correct = payload.answerKey ?? payload.key ?? payload.answer;
        if (typeof correct !== 'string' || !correct.trim()) continue;
        if (
          String(chosen).trim().toUpperCase() ===
          String(correct).trim().toUpperCase()
        ) {
          continue;
        }
        pushWrong(item);
      }
    }
  }
  return out;
}

async function loadMistakeItems(
  db: DbClient,
  userId: string,
  paperInfos: Map<string, FormalPaperInfo>,
): Promise<MistakeCandidate[]> {
  const rows = await db.query(`SELECT st.attempt_id, st.item_id, st.is_correct, st.confidence, st.updated_at,
              a.paper_id, a.started_at_ms,
              i.type, i.printed_no, i.segment_id, i.section_material_id, i.payload_json,
              i.transcription_state, i.key_state, i.evidence_state
       FROM attempt_item_states st
       JOIN attempts a ON a.attempt_id = st.attempt_id
       JOIN items i ON i.paper_id = a.paper_id AND i.item_id = st.item_id
       JOIN papers p ON p.paper_id = a.paper_id
       WHERE a.user_id = $1 AND a.mode = 'practice' AND a.status != 'aborted'
         AND p.is_fixture = 0 AND p.exam = 'CET4' AND p.exam_year = 2025
       ORDER BY st.updated_at DESC, a.started_at_ms DESC`, [userId]) as Array<Record<string, unknown>>;

  const masteries = await loadMasteryEvents(db, userId);
  const grouped = new Map<string, { rows: ItemHistoryRow[]; latest: ItemHistoryRow }>();
  const addHistory = (history: ItemHistoryRow) => {
    const entry = grouped.get(history.itemId);
    if (!entry) {
      grouped.set(history.itemId, { rows: [history], latest: history });
      return;
    }
    entry.rows.push(history);
    if (
      history.updatedAt > entry.latest.updatedAt ||
      (history.updatedAt === entry.latest.updatedAt &&
        history.startedAtMs > entry.latest.startedAtMs)
    ) {
      entry.latest = history;
    }
  };

  for (const r of rows) {
    const paperId = String(r.paper_id);
    if (!paperInfos.has(paperId)) continue;
    if (
      r.transcription_state !== 'reviewed' ||
      r.key_state !== 'reviewed' ||
      r.evidence_state !== 'reviewed'
    ) {
      continue;
    }
    addHistory({
      attemptId: String(r.attempt_id),
      itemId: String(r.item_id),
      paperId,
      type: String(r.type ?? ''),
      printedNo:
        r.printed_no === null || r.printed_no === undefined ? null : Number(r.printed_no),
      segmentId: r.segment_id ? String(r.segment_id) : null,
      sectionMaterialId: r.section_material_id ? String(r.section_material_id) : null,
      payloadJson: String(r.payload_json ?? '{}'),
      isCorrect:
        r.is_correct === null || r.is_correct === undefined ? null : Number(r.is_correct),
      confidence: r.confidence === null || r.confidence === undefined ? null : String(r.confidence),
      updatedAt: String(r.updated_at ?? ''),
      startedAtMs: Number(r.started_at_ms ?? 0),
    });
  }
  for (const history of await loadSubmittedExamMistakeRows(db, userId, paperInfos)) {
    addHistory(history);
  }

  const pending: Array<{
    latest: ItemHistoryRow;
    state: { unsure: boolean; mastered: boolean; wrongCount: number };
    latestMistakeAt: string;
    mistakeFingerprint: string;
  }> = [];
  for (const { rows: historyRows, latest } of grouped.values()) {
    const wrongAttempts = new Set(
      historyRows.filter((r) => r.isCorrect === 0).map((r) => r.attemptId),
    );
    const unsure = latest.confidence === 'unsure';
    if (wrongAttempts.size === 0 && !unsure) continue;
    const mistakeRows = historyRows.filter(
      (r) => r.isCorrect === 0 || r.confidence === 'unsure',
    );
    let latestMistakeAt = '';
    for (const r of mistakeRows) {
      if (r.updatedAt > latestMistakeAt) latestMistakeAt = r.updatedAt;
    }
    const mistakeFingerprint = mistakeRows
      .map(
        (r) =>
          `${r.attemptId}|${r.itemId}|${r.updatedAt}|${r.isCorrect === 0 ? 'w' : 'u'}`,
      )
      .sort()
      .join('\n');
    const latestStateMistakeAt = latestMistakeAt || latest.updatedAt;
    const mastered = masteryApplies(
      masteries.get(latest.itemId),
      latestStateMistakeAt,
      mistakeFingerprint,
    );
    pending.push({
      latest,
      state: { unsure, mastered, wrongCount: wrongAttempts.size },
      latestMistakeAt: latestStateMistakeAt,
      mistakeFingerprint,
    });
  }

  const paperIds = Array.from(new Set(pending.map((entry) => entry.latest.paperId)));
  const segmentIds = Array.from(new Set(
    pending.map((entry) => entry.latest.segmentId).filter((id): id is string => Boolean(id)),
  ));
  const materialsByPaperMaterial = new Map<string, { type: string; content: Record<string, unknown> }>();
  const materialsByPaperType = new Map<string, Array<{ type: string; content: Record<string, unknown> }>>();
  if (paperIds.length > 0) {
    const matRows = await db.query(
      `SELECT paper_id, material_id, type, content_json FROM materials
        WHERE paper_id = ANY($1::text[]) ORDER BY paper_id ASC, material_id ASC`,
      [paperIds],
    ) as Array<Record<string, unknown>>;
    for (const row of matRows) {
      const mat = { type: String(row.type ?? ''), content: parseJsonRecord(row.content_json) };
      materialsByPaperMaterial.set(`${String(row.paper_id)}\0${String(row.material_id)}`, mat);
      const typeKey = `${String(row.paper_id)}\0${String(row.type)}`;
      const list = materialsByPaperType.get(typeKey) ?? [];
      list.push(mat);
      materialsByPaperType.set(typeKey, list);
    }
  }
  const cuesBySegment = new Map<string, Array<Record<string, unknown>>>();
  if (segmentIds.length > 0) {
    const cueRows = await db.query(
      `SELECT segment_id, cue_id, kind, text FROM listening_cues
        WHERE segment_id = ANY($1::text[]) ORDER BY segment_id, order_index ASC`,
      [segmentIds],
    ) as Array<Record<string, unknown>>;
    for (const row of cueRows) {
      const sid = String(row.segment_id);
      const list = cuesBySegment.get(sid) ?? [];
      list.push(row);
      cuesBySegment.set(sid, list);
    }
  }

  const items: Array<{ candidate: MistakeCandidate; sortTime: string }> = [];
  for (const p of pending) {
    const latest = p.latest;
    let material = latest.sectionMaterialId
      ? materialsByPaperMaterial.get(`${latest.paperId}\0${latest.sectionMaterialId}`) ?? null
      : null;
    if (!material) {
      const wanted = materialTypeForItem(latest.type);
      if (wanted) material = (materialsByPaperType.get(`${latest.paperId}\0${wanted}`) ?? [])[0] ?? null;
    }
    const paperInfo = paperInfos.get(latest.paperId);
    const permResult = await evaluateItemPermissions(db, userId, latest.itemId, {
      attemptId: latest.attemptId,
    });
    const permissions = {
      subtitles: permResult.permissions.subtitles,
      evidence: permResult.permissions.evidence,
      answer: permResult.permissions.answer,
      hints: permResult.permissions.hints,
    };
    const item = await buildReviewItem(db, latest, paperInfo, p.state, {
      material,
      listeningCues: latest.segmentId ? cuesBySegment.get(latest.segmentId) ?? [] : [],
      permissions,
      attemptId: latest.attemptId,
    });
    items.push({
      candidate: {
        item,
        row: latest,
        latestMistakeAt: p.latestMistakeAt,
        mistakeFingerprint: p.mistakeFingerprint,
        permissions,
        accessReason: permResult.reason,
      },
      sortTime: latest.updatedAt,
    });
  }
  items.sort((a, b) => {
    if (a.candidate.item.mastered !== b.candidate.item.mastered) {
      return a.candidate.item.mastered ? 1 : -1;
    }
    if (a.sortTime !== b.sortTime) return a.sortTime < b.sortTime ? 1 : -1;
    if (a.candidate.item.paperId !== b.candidate.item.paperId) {
      return a.candidate.item.paperId.localeCompare(b.candidate.item.paperId);
    }
    return a.candidate.item.printedNo - b.candidate.item.printedNo;
  });
  return items.map((x) => x.candidate);
}

function materialTypeForItem(type: string): string | null {
  return type === 'word_bank'
    ? 'word_bank'
    : type === 'paragraph_match'
      ? 'paragraph_match'
      : type === 'cloze'
        ? 'cloze'
        : type === 'headings'
          ? 'headings'
          : type === 'cet_reading' || type === 'netem_reading'
            ? 'cet_reading'
            : null;
}

async function materialForItem(
  db: DbClient,
  row: { paperId: string; sectionMaterialId: string | null; type: string },
): Promise<{ type: string; content: Record<string, unknown> } | null> {
  let mat: Record<string, unknown> | undefined;
  if (row.sectionMaterialId) {
    mat = await db.queryOne(`SELECT type, content_json FROM materials WHERE paper_id = $1 AND material_id = $2`, [row.paperId, row.sectionMaterialId]) as Record<string, unknown> | undefined;
  }
  if (!mat) {
    const wanted = materialTypeForItem(row.type);
    if (wanted) {
      mat = await db.queryOne(`SELECT type, content_json FROM materials
           WHERE paper_id = $1 AND type = $2 ORDER BY material_id ASC LIMIT 1`, [row.paperId, wanted]) as Record<string, unknown> | undefined;
    }
  }
  if (!mat) return null;
  return { type: String(mat.type ?? ''), content: parseJsonRecord(mat.content_json) };
}

function paragraphPlainText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const obj = value as Record<string, unknown>;
  if (Array.isArray(obj.sentences)) {
    return obj.sentences
      .map((s) => {
        if (typeof s === 'string') return s;
        if (s && typeof s === 'object' && 'text' in s && typeof s.text === 'string') {
          return s.text;
        }
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  return typeof obj.text === 'string' ? obj.text : '';
}

function parseWordBankOptions(content: Record<string, unknown>): ReviewItemOption[] {
  const raw = content.wordBank;
  if (!Array.isArray(raw)) return [];
  const options: ReviewItemOption[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry === 'string') {
      const match = /^\s*([A-Z])\s*[).:\u3001]\s*(.+)$/i.exec(entry);
      if (match) {
        options.push({ key: match[1].toUpperCase(), text: match[2].trim() });
      } else {
        options.push({
          key: String.fromCharCode(65 + index),
          text: entry.trim(),
        });
      }
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      const key = obj.key ?? obj.id ?? String.fromCharCode(65 + index);
      const text = obj.text ?? obj.word ?? obj.value ?? '';
      options.push({ key: String(key), text: String(text) });
    }
  });
  return options;
}

async function buildReviewItem(
  db: DbClient,
  row: {
    itemId: string;
    paperId: string;
    type: string;
    printedNo: number | null;
    segmentId: string | null;
    sectionMaterialId: string | null;
    payloadJson: string;
  },
  paperInfo: FormalPaperInfo | undefined,
  state: { unsure: boolean; mastered: boolean; wrongCount: number },
  preloaded?: {
    material: { type: string; content: Record<string, unknown> } | null;
    listeningCues: Array<Record<string, unknown>>;
    permissions?: {
      subtitles: boolean;
      evidence: boolean;
      answer: boolean;
      hints: boolean;
    };
    attemptId?: string;
  },
): Promise<ReviewItem> {
  const payload = parseJsonRecord(row.payloadJson);
  const printedNo = Number(row.printedNo ?? payload.printedNo ?? 0) || 0;
  const type = row.type;
  const isListening = type.startsWith('listen_');
  const material = preloaded ? preloaded.material : await materialForItem(db, row);
  const content = material?.content ?? {};
  const rawParagraphs = Array.isArray(content.paragraphs) ? content.paragraphs : [];

  const allowListeningStem =
    !isListening ||
    !preloaded?.permissions ||
    preloaded.permissions.subtitles ||
    preloaded.permissions.evidence ||
    preloaded.permissions.answer;

  const stemFromPayload =
    typeof payload.stem === 'string' && payload.stem.trim()
      ? payload.stem.trim()
      : allowListeningStem && typeof payload.spokenQuestion === 'string' && payload.spokenQuestion.trim()
        ? payload.spokenQuestion.trim()
        : '';
  let stem = stemFromPayload;
  if (!stem && isListening && allowListeningStem && row.segmentId) {
    const cue = preloaded
      ? preloaded.listeningCues.find(
          (c) =>
            c.kind === 'question' &&
            (String(c.cue_id) === `${row.segmentId}-q${printedNo}` ||
              String(c.cue_id).endsWith(`-q${printedNo}`)),
        )
      : await db.queryOne(`SELECT text FROM listening_cues
           WHERE segment_id = $1 AND kind = 'question'
             AND (cue_id = $2 OR cue_id LIKE $3)
           ORDER BY order_index ASC LIMIT 1`, [row.segmentId, `${row.segmentId}-q${printedNo}`, `%-q${printedNo}`]) as
          | { text?: string }
          | undefined;
    if (cue && typeof cue.text === 'string') stem = cue.text.trim();
  }
  if (!stem) {
    stem = type === 'word_bank' ? `选词填空 · 第 ${printedNo} 空` : `第 ${printedNo} 题`;
  }

  let options: ReviewItemOption[] = [];
  if (Array.isArray(payload.options)) {
    options = (payload.options as unknown[])
      .map((opt) => {
        if (!opt || typeof opt !== 'object') return null;
        const obj = opt as Record<string, unknown>;
        const key = obj.key;
        const text = obj.text;
        if (key === undefined || key === null || typeof text !== 'string') return null;
        return { key: String(key), text };
      })
      .filter((o): o is ReviewItemOption => o !== null);
  }
  if (!options.length && type === 'paragraph_match') {
    options = rawParagraphs
      .map((p, index) => {
        if (typeof p === 'string') {
          const key = String.fromCharCode(65 + index);
          return { key, text: `第 ${key} 段` };
        }
        if (!p || typeof p !== 'object') return null;
        const obj = p as Record<string, unknown>;
        const key = String(obj.id ?? obj.label ?? String.fromCharCode(65 + index));
        const label = String(obj.label ?? obj.id ?? key);
        return { key, text: `第 ${label} 段` };
      })
      .filter((o): o is ReviewItemOption => o !== null);
  }
  if (!options.length && type === 'word_bank') {
    options = parseWordBankOptions(content);
  }

  const allowListeningEvidence = preloaded?.permissions
    ? preloaded.permissions.evidence || preloaded.permissions.subtitles
    : true;
  const allowReadingEvidence = preloaded?.permissions ? preloaded.permissions.evidence : true;

  let context = '';
  if (isListening) {
    // Never expose listening evidence sentences or transcript cues for unchecked/unsure items.
    if (allowListeningEvidence) {
      const cues = preloaded
        ? preloaded.listeningCues
        : row.segmentId
          ? (await db.query(`SELECT cue_id, kind, text FROM listening_cues
                 WHERE segment_id = $1 ORDER BY order_index ASC`, [row.segmentId]) as Array<Record<string, unknown>>)
          : [];
      const evidenceIds = new Set(
        Array.isArray(payload.evidenceCueIds)
          ? (payload.evidenceCueIds as unknown[]).map((x) => String(x))
          : [],
      );
      const evidenceTexts = cues
        .filter((c) => evidenceIds.has(String(c.cue_id)))
        .map((c) => String(c.text ?? '').trim())
        .filter(Boolean);
      if (evidenceTexts.length && (preloaded?.permissions ? preloaded.permissions.evidence : true)) {
        context = evidenceTexts.join(' ');
      } else if (
        typeof payload.evidenceExcerpt === 'string' &&
        payload.evidenceExcerpt.trim() &&
        (preloaded?.permissions ? preloaded.permissions.evidence : true)
      ) {
        context = payload.evidenceExcerpt.trim();
      } else if (preloaded?.permissions ? preloaded.permissions.subtitles : true) {
        context = cues
          .filter((c) => c.kind === 'utterance')
          .map((c) => String(c.text ?? '').trim())
          .filter(Boolean)
          .join(' ');
      }
    }
  } else if (type === 'word_bank') {
    const paragraphs = rawParagraphs.map(paragraphPlainText).filter(Boolean);
    const blankPattern = new RegExp(`_{2,}\\s*${printedNo}\\s*_{2,}`);
    const target = paragraphs.find((p) => blankPattern.test(p));
    context = target ?? paragraphs.join('\n\n');
  } else {
    const paragraphs = rawParagraphs
      .map((p, index) => {
        const text = paragraphPlainText(p);
        if (!text) return '';
        if (type !== 'paragraph_match' || typeof p === 'string' || !p || typeof p !== 'object') {
          return text;
        }
        const obj = p as Record<string, unknown>;
        const label = String(obj.label ?? obj.id ?? String.fromCharCode(65 + index));
        return `[${label}] ${text}`;
      })
      .filter(Boolean);
    if (paragraphs.length) {
      context = paragraphs.join('\n\n');
    } else if (allowReadingEvidence && typeof payload.evidenceExcerpt === 'string' && payload.evidenceExcerpt.trim()) {
      context = payload.evidenceExcerpt.trim();
    }
  }

  return {
    itemId: row.itemId,
    paperId: row.paperId,
    printedNo,
    type,
    stem,
    options,
    unsure: state.unsure,
    mastered: state.mastered,
    context,
    wrongCount: state.wrongCount,
    paperLabel: paperInfo?.label,
    source: {
      ...(row.sectionMaterialId ? { materialId: row.sectionMaterialId } : {}),
      ...(row.segmentId ? { segmentId: row.segmentId } : {}),
      ...(preloaded?.attemptId ? { attemptId: preloaded.attemptId } : {}),
    },
    capabilities: {
      openOriginal: Boolean(row.segmentId || row.sectionMaterialId || type === 'word_bank'),
      intensive: Boolean(isListening && row.segmentId && paperInfo?.audioAvailable && allowListeningStem),
      aiHint: preloaded?.permissions ? preloaded.permissions.hints : true,
      aiExplain: preloaded?.permissions ? preloaded.permissions.answer : false,
    },
  };
}

async function wordBankEntryForAnswer(
  db: DbClient,
  row: { paperId: string; sectionMaterialId: string | null; type: string },
  payload: Record<string, unknown>,
): Promise<{ targetWord: string; key: string }> {
  const targetWord = typeof payload.targetWord === 'string' ? payload.targetWord.trim() : '';
  const material = await materialForItem(db, row);
  const options = material ? parseWordBankOptions(material.content) : [];
  let key = String(payload.answerKey ?? payload.key ?? payload.answer ?? '');
  if (!key && targetWord) {
    const found = options.find((o) => normalizeText(o.text) === normalizeText(targetWord));
    key = found?.key ?? '';
  }
  return { targetWord, key };
}

interface MistakeAnswerBase {
  correctAnswer: string;
  explanation: string;
  options: ReviewItemOption[];
  targetWord: string;
}

async function buildMistakeAnswer(db: DbClient, row: ItemHistoryRow): Promise<MistakeAnswerBase> {
  const payload = parseJsonRecord(row.payloadJson);
  const type = row.type;
  let correctAnswer = String(
    payload.answerKey ?? payload.answer ?? payload.correctAnswer ?? payload.key ?? '',
  ).trim();
  let targetWord = typeof payload.targetWord === 'string' ? payload.targetWord.trim() : '';
  let optionsForExplanation: ReviewItemOption[] = [];
  if (Array.isArray(payload.options)) {
    optionsForExplanation = (payload.options as unknown[])
      .map((opt) => {
        if (!opt || typeof opt !== 'object') return null;
        const obj = opt as Record<string, unknown>;
        if (obj.key === undefined || obj.key === null || typeof obj.text !== 'string') return null;
        return { key: String(obj.key), text: obj.text };
      })
      .filter((o): o is ReviewItemOption => o !== null);
  }
  if (type === 'word_bank' || (!correctAnswer && targetWord)) {
    const wb = await wordBankEntryForAnswer(db, row, payload);
    if (!targetWord) targetWord = wb.targetWord;
    if (!correctAnswer) correctAnswer = wb.key;
    if (!optionsForExplanation.length) {
      const material = await materialForItem(db, row);
      optionsForExplanation = material ? parseWordBankOptions(material.content) : [];
    }
  }
  if (!correctAnswer && targetWord) correctAnswer = targetWord;
  const key = correctAnswer;
  const normalizedKey = normalizeAnswer(key);
  const correctOption = optionsForExplanation.find((o) => normalizeAnswer(o.key) === normalizedKey);

  const lines: string[] = [];
  const answerDisplay =
    correctOption && type === 'word_bank'
      ? `${key}. ${correctOption.text}`
      : key || targetWord;
  lines.push(`正确答案：${answerDisplay}`);
  const reviewed = payload.reviewedExplanationZh ?? payload.explanationZh ?? payload.explanation;
  if (typeof reviewed === 'string' && reviewed.trim()) {
    lines.push(reviewed.trim());
  }
  const rawOptions = Array.isArray(payload.options) ? (payload.options as unknown[]) : [];
  const correctAnalysis = rawOptions
    .map((opt) => (opt && typeof opt === 'object' ? (opt as Record<string, unknown>) : null))
    .filter((opt): opt is Record<string, unknown> => opt !== null)
    .find((opt) => normalizeAnswer(String(opt.key ?? '')) === normalizedKey);
  const analysisZh = correctAnalysis?.analysisZh;
  if (typeof analysisZh === 'string' && analysisZh.trim() && analysisZh.trim() !== (typeof reviewed === 'string' ? reviewed.trim() : '')) {
    lines.push(analysisZh.trim());
  }
  if (typeof payload.evidenceExcerpt === 'string' && payload.evidenceExcerpt.trim()) {
    const loc =
      typeof payload.evidenceLocationLabel === 'string' && payload.evidenceLocationLabel.trim()
        ? `（${payload.evidenceLocationLabel.trim()}）`
        : '';
    lines.push(`原文依据${loc}：${payload.evidenceExcerpt.trim()}`);
  } else if (row.segmentId) {
    const evidenceIds = new Set(
      Array.isArray(payload.evidenceCueIds)
        ? (payload.evidenceCueIds as unknown[]).map((x) => String(x))
        : [],
    );
    if (evidenceIds.size) {
      const cues = await db.query(`SELECT cue_id, text FROM listening_cues WHERE segment_id = $1 ORDER BY order_index ASC`, [row.segmentId]) as Array<Record<string, unknown>>;
      const text = cues
        .filter((c) => evidenceIds.has(String(c.cue_id)))
        .map((c) => String(c.text ?? '').trim())
        .filter(Boolean)
        .join(' ');
      if (text) lines.push(`原文依据：${text}`);
    }
  }
  if (type === 'word_bank' && targetWord) {
    lines.push(`目标词：${targetWord}`);
  }
  if (lines.length === 1 && !reviewed) {
    lines.push(`原卷核验答案：${correctAnswer || targetWord}`);
  }
  return {
    correctAnswer: correctAnswer || targetWord,
    explanation: lines.join('\n'),
    options: optionsForExplanation,
    targetWord,
  };
}

async function computeMistakeCheck(
  db: DbClient,
  row: ItemHistoryRow,
  answer: string,
): Promise<MistakeCheckResult> {
  const base = await buildMistakeAnswer(db, row);
  const normalized = normalizeAnswer(answer);
  const accepted = new Set<string>();
  if (base.correctAnswer) accepted.add(normalizeAnswer(base.correctAnswer));
  if (base.targetWord) accepted.add(normalizeAnswer(base.targetWord));
  const correctOption = base.options.find(
    (o) => normalizeAnswer(o.key) === normalizeAnswer(base.correctAnswer),
  );
  if (correctOption?.text) accepted.add(normalizeAnswer(correctOption.text));
  let isCorrect = accepted.has(normalized);
  if (!isCorrect) {
    // Accept "A) option text" / "A. option text" when the key prefix is correct.
    const prefix = /^\s*([A-Z])\s*[).:\u3001]\s*(.+)$/i.exec(answer);
    if (prefix && base.correctAnswer) {
      isCorrect = normalizeAnswer(prefix[1]) === normalizeAnswer(base.correctAnswer);
    }
  }
  return {
    correctAnswer: base.correctAnswer,
    explanation: base.explanation,
    isCorrect,
  };
}




function nextSrsState(
  rating: WordRating,
  prevStage: number,
  prevLapse: number,
  nowMs: number,
): { stage: number; lapseCount: number; intervalDays: number; dueAtMs: number } {
  const stage = Math.max(0, Math.min(5, Math.trunc(prevStage)));
  if (rating === 'again') {
    return { stage: 0, lapseCount: prevLapse + 1, intervalDays: 0, dueAtMs: nowMs };
  }
  if (rating === 'known') {
    const nextStage = Math.min(5, stage + 1);
    const intervalDays = STAGE_INTERVALS_DAYS[nextStage];
    return {
      stage: nextStage,
      lapseCount: prevLapse,
      intervalDays,
      dueAtMs: nowMs + intervalDays * DAY_MS,
    };
  }
  const nextStage = stage >= 2 ? stage - 1 : stage;
  const intervalDays = Math.max(1, STAGE_INTERVALS_DAYS[nextStage]);
  return {
    stage: nextStage,
    lapseCount: prevLapse,
    intervalDays,
    dueAtMs: nowMs + intervalDays * DAY_MS,
  };
}

function registerUnsureRoutes(app: FastifyInstance, db: DbClient): void {
  app.get('/api/attempts/:id/unsure', async (req, reply) => {
    const { id } = req.params as { id: string };
    const attemptRes = await loadAttempt(db, id);
    if (!attemptRes.ok) return reply.code(attemptRes.statusCode).send(attemptRes.body);
    const rows = await db.query(`SELECT item_id, confidence FROM attempt_item_states
         WHERE attempt_id = $1 AND confidence IS NOT NULL`, [id]) as Array<Record<string, unknown>>;
    return {
      items: rows.map((r) => ({
        itemId: String(r.item_id),
        unsure: String(r.confidence) === 'unsure',
      })),
    };
  });

  app.post('/api/attempts/:id/questions/:qid/unsure', async (req, reply) => {
    const { id, qid } = req.params as { id: string; qid: string };
    const parsed = unsureBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    return await db.withTransaction(async (tx) => {
      const attemptRes = await loadAttempt(tx, id);
      if (!attemptRes.ok) return reply.code(attemptRes.statusCode).send(attemptRes.body);
      const attempt = attemptRes.value;
      if (attempt.mode === 'exam') {
        return reply.code(403).send({
          error: 'EXAM_MODE_FORBIDDEN',
          message: '仿真考场中禁止标记存疑。',
        });
      }
      if (attempt.status === 'submitted') {
        return reply.code(409).send({ error: 'ATTEMPT_ALREADY_SUBMITTED' });
      }
      const owned = await assertAttemptOwnsItem(tx, id, qid);
      if (!owned.ok) return reply.code(owned.statusCode).send(owned.body);
      const now = new Date().toISOString();
      const unsure = parsed.data.unsure;
      if (unsure) {
        await tx.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [id, qid, now]);
        await tx.execute(`UPDATE attempt_item_states
           SET confidence = 'unsure', updated_at = $1
           WHERE attempt_id = $2 AND item_id = $3`, [now, id, qid]);
      } else {
        await tx.execute(`UPDATE attempt_item_states
           SET confidence = NULL, updated_at = $1
           WHERE attempt_id = $2 AND item_id = $3 AND confidence = 'unsure'`, [now, id, qid]);
      }
      return { itemId: qid, unsure };
    });
  });
}

export async function loadUnmasteredMistakeCountsByPaper(
  db: DbClient,
  userId: string,
): Promise<Map<string, number>> {
  const blocked = await inProgressExamPaperIds(db, userId);
  const paperInfos = await loadAllowedPaperInfos(db, blocked);
  const candidates = await loadMistakeItems(db, userId, paperInfos);
  const counts = new Map<string, number>();
  for (const c of candidates) {
    if (c.item.mastered) continue;
    counts.set(c.item.paperId, (counts.get(c.item.paperId) ?? 0) + 1);
  }
  return counts;
}

export function registerMobileReview(app: FastifyInstance, db: DbClient): void {
  registerUnsureRoutes(app, db);


  app.get('/api/mobile/today', async () => {
    const userId = currentUserId();
    const nowMs = Date.now();
    const blocked = await inProgressExamPaperIds(db, userId);
    const paperInfos = await loadAllowedPaperInfos(db, blocked);
    const words = await loadReviewWords(db, userId, nowMs);
    const mistakes = await loadMistakeItems(db, userId, paperInfos);
    const dueCount = words.filter((w) => w.dueAtMs <= nowMs).length;
    const mistakeCount = mistakes.filter((m) => !m.item.mastered).length;
    const examLocked = await hasInProgressExam(db, userId);
    let resume: MobileTrack | null = null;
    if (!examLocked) {
      const { entries } = await loadAvailableTracks(db, userId, paperInfos);
      let bestUpdated = '';
      for (const entry of entries) {
        if (entry.progressMs <= 0 || !entry.updatedAt) continue;
        if (!bestUpdated || entry.updatedAt > bestUpdated) {
          bestUpdated = entry.updatedAt;
          resume = entry.track;
        }
      }
    }
    const studyOverview = await getVocabStudyOverview(db, userId).catch(() => null);
    const activeBook = studyOverview?.books.find((b) => b.bookId === studyOverview.plan.activeBookId);
    const summary = {
      dueCount,
      mistakeCount,
      resume,
      ...(studyOverview
        ? {
            vocabPlan: {
              activeBookId: studyOverview.plan.activeBookId,
              activeBookTitle: activeBook?.title ?? '四级真题核心高频词',
              dailyNewLimit: studyOverview.plan.dailyNewLimit,
              dailyReviewLimit: studyOverview.plan.dailyReviewLimit,
              newDone: studyOverview.today.newDone,
              newTarget: studyOverview.today.newTarget,
              reviewDone: studyOverview.today.reviewDone,
              reviewTarget: studyOverview.today.reviewTarget,
              streakDays: studyOverview.today.streakDays,
              completed: studyOverview.today.completed,
            },
          }
        : {}),
    };
    return summary;
  });

  app.get('/api/mobile/words', async () => {
    const userId = currentUserId();
    return { words: await loadReviewWords(db, userId, Date.now()) };
  });

  app.post('/api/mobile/words/:vocabId/rate', async (req, reply) => {
    const userId = currentUserId();
    if (await hasInProgressExam(db, userId)) {
      const err = assertExamLockedError('EXAM_MODE_VOCAB_BLOCKED') as Error & { statusCode: number; code: string };
      return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    }
    const { vocabId } = req.params as { vocabId: string };
    const parsed = rateBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const { rating, actionId } = parsed.data;
    const scopedKey = `mobile_word_rate|${userId}|${vocabId}|${actionId}`;
    let targetLemma: string;
    let linkedVocabId: string | undefined;

    if (vocabId.startsWith('study:')) {
      const studyLemma = vocabId.slice('study:'.length).trim().toLowerCase();
      if (!studyLemma) return reply.code(404).send({ error: 'WORD_NOT_FOUND', vocabId });
      const progRow = await db.queryOne<{ lemma: string; vocab_id: string | null }>(
        `SELECT lemma, vocab_id FROM vocab_word_progress WHERE user_id = $1 AND lemma = $2`,
        [userId, studyLemma],
      );
      if (!progRow) return reply.code(404).send({ error: 'WORD_NOT_FOUND', vocabId });
      targetLemma = progRow.lemma;
      linkedVocabId = progRow.vocab_id ?? undefined;
    } else {
      const blocked = await inProgressExamPaperIds(db, userId);
      const paperInfos = await loadAllowedPaperInfos(db, blocked);
      const ctxRows = await db.query(`SELECT vc.paper_id FROM vocab_contexts vc
           JOIN vocab_entries ve ON ve.vocab_id = vc.vocab_id
           WHERE ve.vocab_id = $1 AND ve.user_id = $2`, [vocabId, userId]) as Array<{ paper_id: string }>;
      const hasFormalContext = ctxRows.some((r) => {
        const pid = String(r.paper_id);
        return !pid.startsWith('FIXTURE-') && paperInfos.has(pid);
      });
      if (!hasFormalContext) {
        return reply.code(404).send({ error: 'WORD_NOT_FOUND', vocabId });
      }
      const entryRow = await db.queryOne<{ lemma: string }>(
        `SELECT lemma FROM vocab_entries WHERE vocab_id = $1 AND user_id = $2`,
        [vocabId, userId],
      );
      if (!entryRow) return reply.code(404).send({ error: 'WORD_NOT_FOUND', vocabId });
      targetLemma = entryRow.lemma;
      linkedVocabId = vocabId;
    }

    const cached = await db.queryOne<{ response_json: string }>(
      `SELECT response_json FROM action_idempotency WHERE action_id = $1`,
      [scopedKey],
    );
    if (cached) return JSON.parse(cached.response_json);

    // Delegate to the single authoritative vocabStudy scheduler & locked transaction.
    const rated = await rateStudyWord(db, userId, {
      lemma: targetLemma,
      vocabId: linkedVocabId,
      rating,
      actionId: scopedKey,
    });
    const dueAtMs = Date.parse(rated.nextReviewAt);
    const result: RateWordResult = {
      stage: rated.stage,
      dueAtMs: Number.isFinite(dueAtMs) ? dueAtMs : Date.now(),
      lapseCount: rated.lapseCount,
    };
    await db.execute(
      `INSERT INTO action_idempotency
          (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
       VALUES ($1, $2, 'mobile_word_rate', '', $3, 200, $4, $5) ON CONFLICT DO NOTHING`,
      [scopedKey, actionId, vocabId, JSON.stringify(result), new Date().toISOString()],
    );
    return result;
  });

  app.get('/api/mobile/mistakes', async () => {
    const userId = currentUserId();
    const blocked = await inProgressExamPaperIds(db, userId);
    const paperInfos = await loadAllowedPaperInfos(db, blocked);
    return { items: (await loadMistakeItems(db, userId, paperInfos)).map((c) => c.item) };
  });

  app.post('/api/mobile/mistakes/:itemId/check', async (req, reply) => {
    const userId = currentUserId();
    if (await hasInProgressExam(db, userId)) {
      const err = assertExamLockedError('EXAM_IN_PROGRESS_LOCKED') as Error & { statusCode: number; code: string };
      return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    }
    const { itemId } = req.params as { itemId: string };
    const parsed = checkBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const blocked = await inProgressExamPaperIds(db, userId);
    const paperInfos = await loadAllowedPaperInfos(db, blocked);
    const candidates = await loadMistakeItems(db, userId, paperInfos);
    const found = candidates.find((c) => c.item.itemId === itemId);
    if (!found) return reply.code(404).send({ error: 'MISTAKE_NOT_FOUND', itemId });
    if (!found.permissions.answer) {
      return reply.code(403).send({
        error: 'ITEM_ANSWER_LOCKED',
        reason: found.accessReason,
        message: '该题正在重新练习或尚未核对，请先回到练习页完成核对。',
      });
    }
    return await computeMistakeCheck(db, found.row, parsed.data.answer);
  });

  app.post('/api/mobile/mistakes/:itemId/master', async (req, reply) => {
    const userId = currentUserId();
    const { itemId } = req.params as { itemId: string };
    const parsed = masterBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const blocked = await inProgressExamPaperIds(db, userId);
    const paperInfos = await loadAllowedPaperInfos(db, blocked);
    const candidates = await loadMistakeItems(db, userId, paperInfos);
    const found = candidates.find((c) => c.item.itemId === itemId);
    if (!found) return reply.code(404).send({ error: 'MISTAKE_NOT_FOUND', itemId });
    const nowIso = new Date().toISOString();
    const eventId = `mistake-mastery-${crypto.randomUUID().slice(0, 12)}`;
    const payload = {
      itemId,
      paperId: found.item.paperId,
      mastered: parsed.data.mastered,
      basedOnMistakeAt: found.latestMistakeAt,
      basedOnMistakeFingerprint: found.mistakeFingerprint,
    };
    await db.execute(`INSERT INTO learning_events
        (event_id, user_id, attempt_id, material_fingerprint, skill_id, event_type,
         source_kind, supersedes_event_id, payload_json, created_at)
       VALUES ($1, $2, NULL, $3, $4, $5, $6, NULL, $7, $8)`, [eventId, userId, `mobile-mistake:${itemId}`, MISTAKE_MASTERY_SKILL, MISTAKE_MASTERY_EVENT, MISTAKE_MASTERY_SOURCE, JSON.stringify(payload), nowIso]);
    return { ok: true, mastered: parsed.data.mastered };
  });

  app.get('/api/mobile/tracks', async () => {
    const userId = currentUserId();
    if (await hasInProgressExam(db, userId)) {
      return { tracks: [] };
    }
    const blocked = await inProgressExamPaperIds(db, userId);
    const paperInfos = await loadAllowedPaperInfos(db, blocked);
    const { tracks } = await loadAvailableTracks(db, userId, paperInfos);
    return { tracks };
  });

  app.get('/api/mobile/tracks/:segmentId', async (req, reply) => {
    const userId = currentUserId();
    const { segmentId } = req.params as { segmentId: string };
    const blocked = await inProgressExamPaperIds(db, userId);
    const located = await locateFormalSegment(db, segmentId);
    if ((located && blocked.has(located.paperId)) || (await hasInProgressExam(db, userId))) {
      return reply.code(403).send({ error: 'EXAM_IN_PROGRESS', message: '考试进行中，暂不提供该精听内容。' });
    }
    const paperInfos = await loadAllowedPaperInfos(db, blocked);
    const { tracks } = await loadAvailableTracks(db, userId, paperInfos);
    const track = tracks.find((t) => t.segmentId === segmentId);
    if (!track) return reply.code(404).send({ error: 'TRACK_NOT_FOUND', segmentId });
    return { track };
  });

  app.post('/api/mobile/tracks/:segmentId/progress', async (req, reply) => {
    const userId = currentUserId();
    const { segmentId } = req.params as { segmentId: string };
    const parsed = progressBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const blocked = await inProgressExamPaperIds(db, userId);
    const located = await locateFormalSegment(db, segmentId);
    if ((located && blocked.has(located.paperId)) || (await hasInProgressExam(db, userId))) {
      return reply.code(403).send({ error: 'EXAM_IN_PROGRESS', message: '考试进行中，暂不同步该段进度。' });
    }
    const paperInfos = await loadAllowedPaperInfos(db, blocked);
    const { tracks } = await loadAvailableTracks(db, userId, paperInfos);
    const track = tracks.find((t) => t.segmentId === segmentId);
    if (!track) return reply.code(404).send({ error: 'TRACK_NOT_FOUND', segmentId });
    const positionMs = Math.max(0, Math.min(track.endMs, Math.round(parsed.data.positionMs)));

    return await db.withTransaction(async (tx) => {
      const paperRow = await tx.queryOne(
        `SELECT current_paper_version FROM papers WHERE paper_id = $1 FOR UPDATE`,
        [track.paperId],
      ) as { current_paper_version?: string } | undefined;
      let attemptId: string;
      const existingSegAttempt = await tx.queryOne(`SELECT a.attempt_id FROM segment_attempts sa
           JOIN attempts a ON a.attempt_id = sa.attempt_id
           WHERE a.user_id = $1 AND a.paper_id = $2 AND a.mode = 'practice' AND a.status != 'aborted'
             AND sa.segment_id = $3
           ORDER BY sa.updated_at DESC, a.started_at_ms DESC
           LIMIT 1 FOR UPDATE OF a`, [userId, track.paperId, segmentId]) as { attempt_id: string } | undefined;
      if (existingSegAttempt) {
        attemptId = String(existingSegAttempt.attempt_id);
      } else {
        const existingAttempt = await tx.queryOne(`SELECT attempt_id FROM attempts
             WHERE user_id = $1 AND paper_id = $2 AND mode = 'practice' AND status != 'aborted'
             ORDER BY started_at_ms DESC, attempt_id DESC LIMIT 1 FOR UPDATE`, [userId, track.paperId]) as { attempt_id: string } | undefined;
        if (existingAttempt) {
          attemptId = String(existingAttempt.attempt_id);
        } else {
          const nowMs = Date.now();
          attemptId = `att-${crypto.randomUUID().slice(0, 12)}`;
          await tx.execute(`INSERT INTO attempts
              (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
             VALUES ($1, $2, $3, $4, 'CET4', 'practice', 'in_progress', $5, $6)`, [attemptId, userId, track.paperId, String(paperRow?.current_paper_version ?? `${track.paperId}@mobile`), nowMs, new Date(nowMs).toISOString()]);
        }
      }

      const res = await recordSegmentProgress({
        db: tx,
        attemptId,
        segmentId,
        playPositionMs: positionMs,
      });
      if (res.statusCode >= 400) return reply.code(res.statusCode).send(res.body);
      return { ok: true };
    });
  });
}
