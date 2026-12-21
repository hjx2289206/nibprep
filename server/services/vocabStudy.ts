import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/database.js';
import { currentUserId } from '../auth/identity.js';
import { lookupWord } from './vocabService.js';
import { hasInProgressExam, assertExamLockedError } from './tutor/examLock.js';
import { recordLearningEvent } from './learning/state.js';
import { LEARNING_EVENT_TYPE } from '../../shared/learning/events.js';
import {
  getPaperTopWords,
  getPublicWordbook,
  listIndexedPapers,
  listPublicWordbooks,
  lookupPaperWordIndex,
  lookupWordbookEntry,
  type PaperAppearanceRole,
  type PaperAppearanceSection,
  type WordbookEntry,
  type WordbookExample,
  type WordbookSense,
} from '../../shared/wordbooks.js';

export type VocabStudyMode = 'mixed' | 'review_first' | 'new_first';
export type VocabMasteryStatus = 'new' | 'learning' | 'reviewing' | 'mastered';
export type VocabStudyRating = 'again' | 'unfamiliar' | 'hard' | 'known' | 'easy';

export const PAPER_BOOK_ID = 'paper_mistakes_book';
export const DEFAULT_BOOK_ID = 'cet4_core_high_freq';

export interface VocabStudyPlan {
  activeBookId: string;
  dailyNewLimit: number;
  dailyReviewLimit: number;
  studyMode: VocabStudyMode;
}

export interface VocabDailyProgress {
  studyDate: string;
  newDone: number;
  newTarget: number;
  reviewDone: number;
  reviewTarget: number;
  knownCount: number;
  hardCount: number;
  againCount: number;
  completed: boolean;
  streakDays: number;
  estimatedDaysLeft: number | null;
}

export interface WordbookSummaryView {
  bookId: string;
  title: string;
  subtitle: string;
  category: 'core' | 'exam' | 'syllabus' | 'collocation' | 'paper';
  sourceLabel: string;
  totalWords: number;
  learnedWords: number;
  masteredWords: number;
  dueCount: number;
  isDynamic: boolean;
}

export interface StudySessionWordContext {
  paperId: string;
  itemId: string;
  sentence: string;
  surfaceForm: string;
  audioTimeMs: number | null;
}

export interface StudyExamAppearance {
  paperId: string;
  paperLabel: string;
  section: PaperAppearanceSection;
  sectionLabel: string;
  materialId?: string;
  itemId?: string;
  printedNo?: number;
  segmentId?: string;
  hasAudio: boolean;
  audioClipUrl?: string;
  clipStartMs?: number;
  clipEndMs?: number;
  audioTimeMs?: number;
  role: PaperAppearanceRole;
  roleLabel: string;
  surfaceForm: string;
  sentence: string;
  isUserMistake: boolean;
  isUserTapped: boolean;
}

export interface StudyWordFamilyMember {
  lemma: string;
  pos: string;
  meaningZh: string;
  masteryStatus: VocabMasteryStatus;
}

export interface StudySessionCard {
  lemma: string;
  bookId: string;
  queueType: 'review' | 'new';
  phoneticUs: string;
  phoneticUk: string;
  pos: string;
  meaningZh: string;
  senses: WordbookSense[];
  inflections: string[];
  wordFamily: StudyWordFamilyMember[];
  phrases: Array<{ phrase: string; zh: string }>;
  examples: WordbookExample[];
  examFreq2025: number;
  examAppearances: StudyExamAppearance[];
  personalNote: string;
  priorityReason: string | null;
  masteryStatus: VocabMasteryStatus;
  stage: number;
  easeFactor: number;
  intervalDays: number;
  reviewCount: number;
  lapseCount: number;
  lastRating: string | null;
  nextReviewAt: string | null;
  vocabId: string | null;
  paperContexts: StudySessionWordContext[];
  inPaperVocab: boolean;
}

const patchPlanSchema = z
  .object({
    activeBookId: z.string().trim().min(1).max(80).optional(),
    dailyNewLimit: z.number().int().min(5).max(200).optional(),
    dailyReviewLimit: z.number().int().min(10).max(500).optional(),
    studyMode: z.enum(['mixed', 'review_first', 'new_first']).optional(),
  })
  .strict();

const rateWordSchema = z
  .object({
    lemma: z.string().trim().min(1).max(80),
    bookId: z.string().trim().min(1).max(80).optional(),
    rating: z.enum(['again', 'unfamiliar', 'hard', 'known', 'easy']),
    hintUsed: z.boolean().optional(),
    mode: z.enum(['recall', 'spelling']).optional(),
    meaningZh: z.string().trim().max(200).optional(),
    actionId: z.string().trim().min(1).max(160).optional(),
  })
  .strict();

const addToPlanSchema = z
  .object({
    lemma: z.string().trim().min(1).max(80),
    bookId: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

const enqueueBatchSchema = z
  .object({
    lemmas: z.array(z.string().trim().min(2).max(60)).min(1).max(20),
    bookId: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

const updateNoteSchema = z
  .object({
    lemma: z.string().trim().min(1).max(80),
    note: z.string().max(300),
  })
  .strict();

export function localStudyDate(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isValidBookId(bookId: string): boolean {
  return bookId === PAPER_BOOK_ID || Boolean(getPublicWordbook(bookId));
}

export async function getOrCreateStudyPlan(db: DbClient, userId: string): Promise<VocabStudyPlan> {
  const row = await db.queryOne<{
    active_book_id: string;
    daily_new_limit: number;
    daily_review_limit: number;
    study_mode: string;
  }>(
    `SELECT active_book_id, daily_new_limit, daily_review_limit, study_mode
       FROM vocab_study_plans
      WHERE user_id = $1`,
    [userId],
  );
  if (row) {
    return {
      activeBookId: isValidBookId(row.active_book_id) ? row.active_book_id : DEFAULT_BOOK_ID,
      dailyNewLimit: Number(row.daily_new_limit) || 20,
      dailyReviewLimit: Number(row.daily_review_limit) || 80,
      studyMode: (row.study_mode as VocabStudyMode) || 'mixed',
    };
  }
  await db.execute(
    `INSERT INTO vocab_study_plans (user_id, active_book_id, daily_new_limit, daily_review_limit, study_mode, updated_at)
     VALUES ($1, $2, 20, 80, 'mixed', NOW())
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, DEFAULT_BOOK_ID],
  );
  return {
    activeBookId: DEFAULT_BOOK_ID,
    dailyNewLimit: 20,
    dailyReviewLimit: 80,
    studyMode: 'mixed',
  };
}

export async function updateStudyPlan(
  db: DbClient,
  userId: string,
  patch: Partial<VocabStudyPlan>,
): Promise<VocabStudyPlan> {
  const current = await getOrCreateStudyPlan(db, userId);
  const nextBookId =
    patch.activeBookId && isValidBookId(patch.activeBookId)
      ? patch.activeBookId
      : current.activeBookId;
  const nextNew = patch.dailyNewLimit ?? current.dailyNewLimit;
  const nextReview = patch.dailyReviewLimit ?? current.dailyReviewLimit;
  const nextMode = patch.studyMode ?? current.studyMode;
  await db.execute(
    `INSERT INTO vocab_study_plans (user_id, active_book_id, daily_new_limit, daily_review_limit, study_mode, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET active_book_id = EXCLUDED.active_book_id,
           daily_new_limit = EXCLUDED.daily_new_limit,
           daily_review_limit = EXCLUDED.daily_review_limit,
           study_mode = EXCLUDED.study_mode,
           updated_at = NOW()`,
    [userId, nextBookId, nextNew, nextReview, nextMode],
  );
  return {
    activeBookId: nextBookId,
    dailyNewLimit: nextNew,
    dailyReviewLimit: nextReview,
    studyMode: nextMode,
  };
}

/**
 * FSRS / Shanbay-inspired spaced repetition schedule.
 * Note: Clicking "认识" AFTER viewing a hint is enforced as `unfamiliar` (不熟),
 * which always schedules short-term review and requires an intra-session blind pass.
 */
export function computeNextWordSrs(
  prev: {
    stage: number;
    easeFactor: number;
    intervalDays: number;
    repetitions: number;
    lapseCount: number;
    reviewCount: number;
  },
  rating: VocabStudyRating,
  nowMs = Date.now(),
  options: { hintUsed?: boolean } = {},
): {
  effectiveRating: VocabStudyRating;
  recordedLabel: '认识' | '不熟' | '忘记' | '已斩词';
  stage: number;
  easeFactor: number;
  intervalDays: number;
  repetitions: number;
  lapseCount: number;
  reviewCount: number;
  masteryStatus: VocabMasteryStatus;
  nextReviewAt: string;
  requeueInSession: boolean;
  requiredPasses: number;
} {
  // Core Shanbay rule: recognizing a word only after seeing a hint counts as 不熟 (unfamiliar),
  // NEVER as full unassisted recall, and MUST schedule follow-up reviews.
  const effectiveRating: VocabStudyRating =
    options.hintUsed && (rating === 'known' || rating === 'easy') ? 'unfamiliar' : rating;

  const ef0 = Number.isFinite(prev.easeFactor) && prev.easeFactor >= 1.3 ? prev.easeFactor : 2.5;
  const rep0 = Math.max(0, Math.floor(prev.repetitions || 0));
  const int0 = Math.max(0, Number(prev.intervalDays || 0));
  const stage0 = Math.max(0, Math.floor(prev.stage || 0));
  const lapses0 = Math.max(0, Math.floor(prev.lapseCount || 0));
  const reviews = Math.max(0, Math.floor(prev.reviewCount || 0)) + 1;

  if (effectiveRating === 'again') {
    const ef = Math.max(1.3, Number((ef0 - 0.2).toFixed(2)));
    const nextMs = nowMs + 10 * 60_000; // 10 minutes + intra-session reinforcement
    return {
      effectiveRating,
      recordedLabel: '忘记',
      stage: 1,
      easeFactor: ef,
      intervalDays: 0,
      repetitions: 0,
      lapseCount: lapses0 + 1,
      reviewCount: reviews,
      masteryStatus: 'learning',
      nextReviewAt: new Date(nextMs).toISOString(),
      requeueInSession: true,
      requiredPasses: 2,
    };
  }

  if (effectiveRating === 'unfamiliar' || effectiveRating === 'hard') {
    const ef = Math.max(1.3, Number((ef0 - 0.15).toFixed(2)));
    // Always schedule short-term review (12 hours to 1 day) so unfamiliar words are never skipped
    const nextInterval = int0 >= 2 ? 1 : 0.5;
    const nextMs = nowMs + Math.round(nextInterval * 86_400_000);
    return {
      effectiveRating: 'unfamiliar',
      recordedLabel: '不熟',
      stage: Math.max(1, Math.min(stage0, 2)),
      easeFactor: ef,
      intervalDays: nextInterval,
      repetitions: Math.min(1, rep0),
      lapseCount: lapses0 + (options.hintUsed ? 1 : 0),
      reviewCount: reviews,
      masteryStatus: 'learning',
      nextReviewAt: new Date(nextMs).toISOString(),
      requeueInSession: true,
      requiredPasses: 1,
    };
  }

  if (effectiveRating === 'easy') {
    const ef = Math.min(3.0, Number((ef0 + 0.15).toFixed(2)));
    const nextInterval = Math.max(21, Math.round((int0 || 7) * 2.5));
    const nextMs = nowMs + nextInterval * 86_400_000;
    return {
      effectiveRating,
      recordedLabel: '已斩词',
      stage: 5,
      easeFactor: ef,
      intervalDays: nextInterval,
      repetitions: rep0 + 2,
      lapseCount: lapses0,
      reviewCount: reviews,
      masteryStatus: 'mastered',
      nextReviewAt: new Date(nextMs).toISOString(),
      requeueInSession: false,
      requiredPasses: 0,
    };
  }

  // effectiveRating === 'known' (unassisted recall verified)
  const nextRep = rep0 + 1;
  const ef = Math.min(3.0, Number((ef0 + 0.05).toFixed(2)));
  let nextInterval: number;
  if (nextRep === 1) nextInterval = 1;
  else if (nextRep === 2) nextInterval = 4;
  else if (nextRep === 3) nextInterval = 9;
  else nextInterval = Math.max(12, Math.round((int0 || 9) * ef));
  const nextStage = Math.min(5, Math.max(stage0 + 1, nextRep));
  const masteryStatus: VocabMasteryStatus = nextInterval >= 14 ? 'mastered' : 'reviewing';
  const nextMs = nowMs + nextInterval * 86_400_000;
  return {
    effectiveRating,
    recordedLabel: '认识',
    stage: nextStage,
    easeFactor: ef,
    intervalDays: nextInterval,
    repetitions: nextRep,
    lapseCount: lapses0,
    reviewCount: reviews,
    masteryStatus,
    nextReviewAt: new Date(nextMs).toISOString(),
    requeueInSession: false,
    requiredPasses: 0,
  };
}

interface ProgressRow {
  lemma: string;
  book_id: string;
  vocab_id: string | null;
  stage: number;
  ease_factor: number;
  interval_days: number;
  repetitions: number;
  lapse_count: number;
  review_count: number;
  mastery_status: string;
  last_rating: string | null;
  personal_note: string | null;
  first_learned_at: Date | string | null;
  last_reviewed_at: Date | string | null;
  next_review_at: Date | string | null;
}

interface PaperVocabRow {
  vocab_id: string;
  lemma: string;
  phonetic: string | null;
  pos: string | null;
  meaning_zh: string;
  status: string;
}

interface ContextJoinRow {
  lemma: string;
  vocab_id: string;
  paper_id: string;
  item_id: string;
  sentence: string;
  surface_form: string;
  audio_time_ms: number | string | null;
}

function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString();
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : v;
}

/**
 * Single authoritative due-check shared by overview, daily session queue, and mobile today.
 * - Excludes unlearned `new` rows consistently.
 * - Respects `next_review_at` for all non-new rows (including `learning` after a short-term schedule).
 */
export function isVocabProgressDue(
  p: { mastery_status: string; next_review_at: Date | string | null | undefined } | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!p || p.mastery_status === 'new') return false;
  if (!p.next_review_at) return p.mastery_status !== 'mastered';
  const ms = Date.parse(toIsoOrNull(p.next_review_at) ?? '');
  return Number.isFinite(ms) && ms <= nowMs;
}

export interface DueVocabStudyWord {
  lemma: string;
  stage: number;
  lapseCount: number;
  dueAtMs: number;
  meaningZh: string;
  phonetic: string;
  pos: string;
  sentence: string;
  sourceLabel: string;
}

export async function getRemainingDailyReviewBudget(
  db: DbClient,
  userId: string,
  nowMs: number = Date.now(),
): Promise<number> {
  const plan = await getOrCreateStudyPlan(db, userId);
  const todayStr = localStudyDate(new Date(nowMs));
  const logRow = await db.queryOne<{ review_count: number | string }>(
    `SELECT review_count FROM vocab_daily_logs WHERE user_id = $1 AND study_date = $2`,
    [userId, todayStr],
  );
  const reviewDone = Number(logRow?.review_count ?? 0);
  return Math.max(0, plan.dailyReviewLimit - reviewDone);
}

export async function listDueVocabStudyWords(
  db: DbClient,
  userId: string,
  nowMs: number = Date.now(),
  options: { applyBudget?: boolean } = {},
): Promise<DueVocabStudyWord[]> {
  const applyBudget = options.applyBudget ?? true;
  const remainingBudget = applyBudget ? await getRemainingDailyReviewBudget(db, userId, nowMs) : Number.MAX_SAFE_INTEGER;
  if (remainingBudget <= 0) return [];
  const rows = await db.query<{
    lemma: string;
    book_id: string;
    stage: number | string;
    lapse_count: number | string;
    mastery_status: string;
    next_review_at: Date | string | null;
  }>(
    `SELECT lemma, book_id, stage, lapse_count, mastery_status, next_review_at
       FROM vocab_word_progress
      WHERE user_id = $1 AND mastery_status <> 'new'`,
    [userId],
  );

  const dueRows = rows
    .filter((row) => isVocabProgressDue(row, nowMs))
    .map((row) => {
      const nextIso = toIsoOrNull(row.next_review_at);
      const parsedMs = nextIso ? Date.parse(nextIso) : NaN;
      return {
        lemma: String(row.lemma ?? '').trim().toLowerCase(),
        bookId: String(row.book_id ?? ''),
        stage: Number(row.stage ?? 0),
        lapseCount: Number(row.lapse_count ?? 0),
        dueAtMs: Number.isFinite(parsedMs) ? parsedMs : 0,
      };
    })
    .filter((row) => Boolean(row.lemma))
    .sort((a, b) => {
      const aErr = a.lapseCount >= 2 ? 0 : 1;
      const bErr = b.lapseCount >= 2 ? 0 : 1;
      if (aErr !== bErr) return aErr - bErr;
      if (a.dueAtMs !== b.dueAtMs) return a.dueAtMs - b.dueAtMs;
      return a.lemma.localeCompare(b.lemma);
    })
    .slice(0, remainingBudget);

  return dueRows.map((row) => {
    const wbFound = lookupWordbookEntry(row.lemma);
    const wbEntry = wbFound?.entry;
    const dict = !wbEntry ? lookupWord(row.lemma) : null;
    const book =
      getPublicWordbook(row.bookId) ??
      (wbFound?.bookIds[0] ? getPublicWordbook(wbFound.bookIds[0]) : undefined);
    return {
      lemma: row.lemma,
      stage: row.stage,
      lapseCount: row.lapseCount,
      dueAtMs: row.dueAtMs,
      meaningZh: wbEntry?.meaningZh || dict?.meaningZh || '暂无释义',
      phonetic: wbEntry?.phoneticUs || dict?.phonetic || '',
      pos: wbEntry?.pos || dict?.pos || '',
      sentence: wbEntry?.examples?.[0]?.en || '',
      sourceLabel: book?.title || '四级词书计划',
    };
  });
}

export async function listDueVocabLemmas(
  db: DbClient,
  userId: string,
  nowMs: number = Date.now(),
): Promise<string[]> {
  const rows = await db.query<{
    lemma: string;
    mastery_status: string;
    next_review_at: Date | string | null;
  }>(
    `SELECT lemma, mastery_status, next_review_at
       FROM vocab_word_progress
      WHERE user_id = $1 AND mastery_status <> 'new'`,
    [userId],
  );
  const out: string[] = [];
  for (const row of rows) {
    if (isVocabProgressDue(row, nowMs)) out.push(row.lemma.toLowerCase());
  }
  return out;
}

async function computeStreakDays(db: DbClient, userId: string, todayStr: string): Promise<number> {
  const logs = await db.query<{ study_date: string; new_count: number; review_count: number }>(
    `SELECT study_date, new_count, review_count
       FROM vocab_daily_logs
      WHERE user_id = $1 AND (new_count > 0 OR review_count > 0)
      ORDER BY study_date DESC
      LIMIT 365`,
    [userId],
  );
  if (logs.length === 0) return 0;
  const activeDates = new Set(logs.map((r) => r.study_date));
  const cursor = new Date(`${todayStr}T00:00:00`);
  if (!activeDates.has(todayStr)) {
    cursor.setDate(cursor.getDate() - 1);
  }
  let streak = 0;
  while (streak < 365) {
    const key = localStudyDate(cursor);
    if (!activeDates.has(key)) break;
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

async function loadPaperContextsByLemma(
  db: DbClient,
  userId: string,
): Promise<{
  paperWords: Map<string, PaperVocabRow>;
  contextsByLemma: Map<string, StudySessionWordContext[]>;
}> {
  const vocabRows = await db.query<PaperVocabRow>(
    `SELECT vocab_id, lemma, phonetic, pos, meaning_zh, status
       FROM vocab_entries
      WHERE user_id = $1
      ORDER BY updated_at DESC`,
    [userId],
  );
  const paperWords = new Map<string, PaperVocabRow>();
  for (const row of vocabRows) {
    const key = row.lemma.trim().toLowerCase();
    if (!paperWords.has(key)) paperWords.set(key, row);
  }

  const ctxRows = await db.query<ContextJoinRow>(
    `SELECT ve.lemma, ve.vocab_id, vc.paper_id, vc.item_id, vc.sentence, vc.surface_form, vc.audio_time_ms
       FROM vocab_contexts vc
       JOIN vocab_entries ve ON ve.vocab_id = vc.vocab_id
      WHERE ve.user_id = $1
      ORDER BY vc.created_at DESC`,
    [userId],
  );
  const contextsByLemma = new Map<string, StudySessionWordContext[]>();
  for (const row of ctxRows) {
    const key = row.lemma.trim().toLowerCase();
    const list = contextsByLemma.get(key) ?? [];
    if (list.length < 3) {
      list.push({
        paperId: row.paper_id,
        itemId: row.item_id,
        sentence: row.sentence,
        surfaceForm: row.surface_form,
        audioTimeMs: row.audio_time_ms === null ? null : Number(row.audio_time_ms),
      });
      contextsByLemma.set(key, list);
    }
  }
  return { paperWords, contextsByLemma };
}

export async function getVocabStudyOverview(
  db: DbClient,
  userId: string,
): Promise<{
  plan: VocabStudyPlan;
  today: VocabDailyProgress;
  books: WordbookSummaryView[];
  indexedPapers: Array<{ paperId: string; label: string; hasAudio: boolean; topWordCount: number }>;
  weakWords: Array<{ lemma: string; meaningZh: string; lapseCount: number; reviewCount: number; inPaperVocab: boolean }>;
}> {
  const plan = await getOrCreateStudyPlan(db, userId);
  const todayStr = localStudyDate();
  const nowMs = Date.now();

  const [progressRows, todayRow, streakDays, { paperWords }] = await Promise.all([
    db.query<ProgressRow>(
      `SELECT lemma, book_id, vocab_id, stage, ease_factor, interval_days, repetitions,
              lapse_count, review_count, mastery_status, last_rating, personal_note,
              first_learned_at, last_reviewed_at, next_review_at
         FROM vocab_word_progress
        WHERE user_id = $1`,
      [userId],
    ),
    db.queryOne<{
      new_count: number;
      review_count: number;
      known_count: number;
      hard_count: number;
      again_count: number;
      completed: boolean;
    }>(
      `SELECT new_count, review_count, known_count, hard_count, again_count, completed
         FROM vocab_daily_logs
        WHERE user_id = $1 AND study_date = $2`,
      [userId, todayStr],
    ),
    computeStreakDays(db, userId, todayStr),
    loadPaperContextsByLemma(db, userId),
  ]);

  const progressMap = new Map<string, ProgressRow>();
  for (const r of progressRows) {
    progressMap.set(r.lemma.toLowerCase(), r);
  }

  const isDue = (p: ProgressRow | undefined): boolean => isVocabProgressDue(p, nowMs);

  const books: WordbookSummaryView[] = listPublicWordbooks().map((book) => {
    let learnedWords = 0;
    let masteredWords = 0;
    let dueCount = 0;
    for (const w of book.words) {
      const p = progressMap.get(w.lemma);
      if (p && p.mastery_status !== 'new') {
        learnedWords += 1;
        if (p.mastery_status === 'mastered') masteredWords += 1;
        if (isDue(p)) dueCount += 1;
      }
    }
    return {
      bookId: book.bookId,
      title: book.title,
      subtitle: book.subtitle,
      category: book.category,
      sourceLabel: book.sourceLabel,
      totalWords: book.words.length,
      learnedWords,
      masteredWords,
      dueCount,
      isDynamic: false,
    };
  });

  // Dynamic 4th book: Paper Encountered / Mistake Vocab Book
  let paperLearned = 0;
  let paperMastered = 0;
  let paperDue = 0;
  for (const [lemma, row] of paperWords.entries()) {
    const p = progressMap.get(lemma);
    if (p && p.mastery_status !== 'new') {
      paperLearned += 1;
      if (p.mastery_status === 'mastered') paperMastered += 1;
      if (isDue(p)) paperDue += 1;
    } else if (row.status === 'mastered') {
      paperLearned += 1;
      paperMastered += 1;
    } else {
      paperDue += 1;
    }
  }
  books.unshift({
    bookId: PAPER_BOOK_ID,
    title: '我的真题生词本',
    subtitle: '自动汇总你在阅读、听力、选词与模考中查过并收藏的四级真题词，保留原卷句子与音频位置',
    category: 'paper',
    sourceLabel: '与真题练习深度联动 · 自动沉淀',
    totalWords: paperWords.size,
    learnedWords: paperLearned,
    masteredWords: paperMastered,
    dueCount: paperDue,
    isDynamic: true,
  });

  const activeBook = books.find((b) => b.bookId === plan.activeBookId) ?? books[1] ?? books[0];
  const remainingNewInBook = Math.max(0, (activeBook?.totalWords ?? 0) - (activeBook?.learnedWords ?? 0));
  const estimatedDaysLeft =
    remainingNewInBook > 0 && plan.dailyNewLimit > 0
      ? Math.ceil(remainingNewInBook / plan.dailyNewLimit)
      : 0;

  const newDone = Number(todayRow?.new_count ?? 0);
  const reviewDone = Number(todayRow?.review_count ?? 0);
  const totalDueNow = progressRows.filter((p) => isDue(p)).length;
  const reviewTarget = Math.min(plan.dailyReviewLimit, reviewDone + totalDueNow);
  const newTarget = Math.min(plan.dailyNewLimit, newDone + remainingNewInBook);

  const weakWords = progressRows
    .filter(
      (p) =>
        Number(p.lapse_count) > 0 ||
        p.last_rating === 'again' ||
        p.last_rating === 'unfamiliar' ||
        p.last_rating === 'hard',
    )
    .sort((a, b) => Number(b.lapse_count) - Number(a.lapse_count) || Number(b.review_count) - Number(a.review_count))
    .slice(0, 12)
    .map((p) => {
      const wb = lookupWordbookEntry(p.lemma)?.entry;
      const pv = paperWords.get(p.lemma.toLowerCase());
      return {
        lemma: p.lemma,
        meaningZh: pv?.meaning_zh || wb?.meaningZh || lookupWord(p.lemma).meaningZh || '',
        lapseCount: Number(p.lapse_count),
        reviewCount: Number(p.review_count),
        inPaperVocab: Boolean(pv),
      };
    });

  return {
    plan,
    today: {
      studyDate: todayStr,
      newDone,
      newTarget: Math.max(newTarget, plan.dailyNewLimit > 0 && remainingNewInBook > 0 ? Math.min(plan.dailyNewLimit, remainingNewInBook) : newDone),
      reviewDone,
      reviewTarget,
      knownCount: Number(todayRow?.known_count ?? 0),
      hardCount: Number(todayRow?.hard_count ?? 0),
      againCount: Number(todayRow?.again_count ?? 0),
      completed:
        Boolean(todayRow?.completed) ||
        (newDone >= newTarget && totalDueNow === 0 && (newDone > 0 || reviewDone > 0)),
      streakDays,
      estimatedDaysLeft,
    },
    books,
    indexedPapers: listIndexedPapers().map((p) => ({
      ...p,
      topWordCount: getPaperTopWords(p.paperId).length,
    })),
    weakWords,
  };
}

function mapSkillToExamSection(skillId: string): PaperAppearanceSection | null {
  const low = skillId.toLowerCase();
  if (low.includes('listen')) return 'listening';
  if (low.includes('slot') || low.includes('bank') || low.includes('cloze')) return 'word_bank';
  if (low.includes('match')) return 'paragraph_match';
  if (low.includes('read')) return 'careful_reading';
  if (low.includes('writ')) return 'writing';
  if (low.includes('trans')) return 'translation';
  return null;
}

const SECTION_ZH_NAME: Record<PaperAppearanceSection, string> = {
  listening: '听力',
  word_bank: '选词填空',
  paragraph_match: '段落匹配',
  careful_reading: '仔细阅读',
  writing: '写作',
  translation: '翻译',
};

async function loadUserMistakeItemsAndWeakSection(
  db: DbClient,
  userId: string,
): Promise<{
  mistakeItemIds: Set<string>;
  mistakePaperIds: Set<string>;
  weakSection: PaperAppearanceSection | null;
}> {
  const [mistakeRows, skillRows] = await Promise.all([
    db.query<{ item_id: string; paper_id: string }>(
      `SELECT DISTINCT ais.item_id, a.paper_id
         FROM attempt_item_states ais
         JOIN attempts a ON a.attempt_id = ais.attempt_id
        WHERE a.user_id = $1 AND ais.is_correct = 0`,
      [userId],
    ),
    db.query<{
      skill_id: string;
      independent_correct: number;
      independent_total: number;
      status: string;
    }>(
      `SELECT skill_id, independent_correct, independent_total, status
         FROM skill_snapshots
        WHERE user_id = $1 AND exam = 'CET4'`,
      [userId],
    ),
  ]);

  const mistakeItemIds = new Set<string>();
  const mistakePaperIds = new Set<string>();
  for (const r of mistakeRows) {
    if (r.item_id) mistakeItemIds.add(r.item_id);
    if (r.paper_id) mistakePaperIds.add(r.paper_id);
  }

  let weakSection: PaperAppearanceSection | null = null;
  let worstRate = 0.72;
  for (const s of skillRows) {
    const total = Number(s.independent_total ?? 0);
    if (total < 2) continue;
    const rate = Number(s.independent_correct ?? 0) / total;
    const sec = mapSkillToExamSection(s.skill_id);
    if (sec && rate < worstRate) {
      worstRate = rate;
      weakSection = sec;
    }
  }

  return { mistakeItemIds, mistakePaperIds, weakSection };
}

function buildExamAppearancesForLemma(params: {
  lemma: string;
  contexts: StudySessionWordContext[];
  mistakeItemIds: Set<string>;
  focusPaperId?: string;
}): { examFreq2025: number; examAppearances: StudyExamAppearance[]; hasMistakeHit: boolean } {
  const { lemma, contexts, mistakeItemIds, focusPaperId } = params;
  const idx = lookupPaperWordIndex(lemma);
  const tappedItemIds = new Set(contexts.map((c) => c.itemId));
  const tappedPaperIds = new Set(contexts.map((c) => c.paperId));

  const appearances: StudyExamAppearance[] = (idx?.appearances ?? []).map((a) => {
    const isUserMistake = Boolean(a.itemId && mistakeItemIds.has(a.itemId));
    const isUserTapped = Boolean(
      (a.itemId && tappedItemIds.has(a.itemId)) || (!a.itemId && tappedPaperIds.has(a.paperId)),
    );
    const hasAudio = Boolean(
      a.hasAudio &&
      a.segmentId &&
      typeof a.startMs === 'number' &&
      typeof a.endMs === 'number' &&
      a.endMs > a.startMs,
    );
    const segStart = typeof a.segmentStartMs === 'number' ? a.segmentStartMs : 0;
    const clipStartMs = hasAudio ? Math.max(0, (a.startMs ?? 0) - segStart) : undefined;
    const clipEndMs = hasAudio ? Math.max((clipStartMs ?? 0) + 600, (a.endMs ?? 0) - segStart) : undefined;

    return {
      paperId: a.paperId,
      paperLabel: a.paperLabel,
      section: a.section,
      sectionLabel: a.sectionLabel,
      materialId: a.materialId,
      itemId: a.itemId,
      printedNo: a.printedNo,
      segmentId: a.segmentId,
      hasAudio,
      audioClipUrl: hasAudio && a.segmentId
        ? `/api/official/audio/${encodeURIComponent(a.paperId)}/clip?segmentId=${encodeURIComponent(a.segmentId)}`
        : undefined,
      clipStartMs,
      clipEndMs,
      audioTimeMs: typeof a.startMs === 'number' ? a.startMs : undefined,
      role: a.role,
      roleLabel: a.roleLabel,
      surfaceForm: a.surfaceForm,
      sentence: a.sentence,
      isUserMistake,
      isUserTapped,
    };
  });

  // Sort: user mistakes first, then focusPaperId, then user tapped, then audio/answer_key
  appearances.sort((a, b) => {
    if (a.isUserMistake !== b.isUserMistake) return a.isUserMistake ? -1 : 1;
    if (focusPaperId) {
      const af = a.paperId === focusPaperId ? 1 : 0;
      const bf = b.paperId === focusPaperId ? 1 : 0;
      if (af !== bf) return bf - af;
    }
    if (a.isUserTapped !== b.isUserTapped) return a.isUserTapped ? -1 : 1;
    return 0;
  });

  return {
    examFreq2025: idx?.totalHits ?? 0,
    examAppearances: appearances.slice(0, 4),
    hasMistakeHit: appearances.some((a) => a.isUserMistake),
  };
}

function buildSessionCard(params: {
  lemma: string;
  bookId: string;
  queueType: 'review' | 'new';
  wbEntry?: WordbookEntry;
  paperRow?: PaperVocabRow;
  progress?: ProgressRow;
  progressMap?: Map<string, ProgressRow>;
  contexts: StudySessionWordContext[];
  mistakeItemIds: Set<string>;
  weakSection: PaperAppearanceSection | null;
  focusPaperId?: string;
}): StudySessionCard {
  const {
    lemma,
    bookId,
    queueType,
    wbEntry,
    paperRow,
    progress,
    progressMap,
    contexts,
    mistakeItemIds,
    weakSection,
    focusPaperId,
  } = params;
  const fallbackLookup = !wbEntry ? lookupWord(lemma) : null;
  const phoneticUs = wbEntry?.phoneticUs || paperRow?.phonetic || fallbackLookup?.phonetic || '';
  const phoneticUk = wbEntry?.phoneticUk || phoneticUs;
  const pos = wbEntry?.pos || paperRow?.pos || fallbackLookup?.pos || 'vocab';
  const meaningZh =
    paperRow?.meaning_zh ||
    wbEntry?.meaningZh ||
    fallbackLookup?.meaningZh ||
    '暂无释义';

  const senses: WordbookSense[] =
    wbEntry?.senses && wbEntry.senses.length > 0
      ? wbEntry.senses
      : fallbackLookup
        ? [
            { pos: fallbackLookup.pos || pos, meaningZh: fallbackLookup.primaryMeaningZh || meaningZh },
            ...(fallbackLookup.extraSenses ?? []).map((s) => ({ pos: s.pos, meaningZh: s.meaningZh })),
          ]
        : [{ pos, meaningZh }];

  const { examFreq2025, examAppearances, hasMistakeHit } = buildExamAppearancesForLemma({
    lemma,
    contexts,
    mistakeItemIds,
    focusPaperId,
  });

  const wordFamily: StudyWordFamilyMember[] = (wbEntry?.wordFamily ?? [])
    .map((famLemma) => {
      const famEntry = lookupWordbookEntry(famLemma)?.entry;
      const famDict = !famEntry ? lookupWord(famLemma) : null;
      const famProg = progressMap?.get(famLemma);
      return {
        lemma: famLemma,
        pos: famEntry?.pos || famDict?.pos || 'vocab',
        meaningZh: famEntry?.meaningZh || famDict?.meaningZh || '',
        masteryStatus: (famProg?.mastery_status as VocabMasteryStatus) ?? 'new',
      };
    })
    .filter((m) => Boolean(m.meaningZh));

  let priorityReason: string | null = null;
  if (hasMistakeHit) {
    priorityReason = '曾出现在你的错题中';
  } else if (paperRow) {
    priorityReason = '你在刷真题时收藏过';
  } else if (examAppearances.some((a) => a.role === 'answer_key')) {
    priorityReason = '2025 选词填空答案词';
  } else if (weakSection && examAppearances.some((a) => a.section === weakSection)) {
    priorityReason = `薄弱项「${SECTION_ZH_NAME[weakSection]}」真题高频`;
  } else if (examAppearances.some((a) => a.role === 'evidence')) {
    priorityReason = '2025 真题答案定位句词';
  } else if (focusPaperId && examAppearances.some((a) => a.paperId === focusPaperId)) {
    priorityReason = '本卷高频考点词';
  }

  return {
    lemma,
    bookId,
    queueType,
    phoneticUs,
    phoneticUk,
    pos,
    meaningZh,
    senses,
    inflections: wbEntry?.inflections ?? [],
    wordFamily,
    phrases: wbEntry?.phrases ?? [],
    examples: wbEntry?.examples ?? [],
    examFreq2025,
    examAppearances,
    personalNote: progress?.personal_note ?? '',
    priorityReason,
    masteryStatus: (progress?.mastery_status as VocabMasteryStatus) ?? 'new',
    stage: Number(progress?.stage ?? 0),
    easeFactor: Number(progress?.ease_factor ?? 2.5),
    intervalDays: Number(progress?.interval_days ?? 0),
    reviewCount: Number(progress?.review_count ?? 0),
    lapseCount: Number(progress?.lapse_count ?? 0),
    lastRating: progress?.last_rating ?? null,
    nextReviewAt: toIsoOrNull(progress?.next_review_at),
    vocabId: paperRow?.vocab_id ?? progress?.vocab_id ?? null,
    paperContexts: contexts,
    inPaperVocab: Boolean(paperRow),
  };
}

export async function buildDailyStudySession(
  db: DbClient,
  userId: string,
  options: { bookId?: string; paperId?: string; limit?: number; extraNew?: number } = {},
): Promise<{
  plan: VocabStudyPlan;
  today: VocabDailyProgress;
  activeBookId: string;
  sessionTitle: string;
  focusPaperId: string | null;
  weakSkillHint: string | null;
  queue: StudySessionCard[];
  dueTotal: number;
  newRemaining: number;
}> {
  const overview = await getVocabStudyOverview(db, userId);
  const plan = overview.plan;
  const focusPaperId = options.paperId?.trim() || null;
  const activeBookId =
    options.bookId && isValidBookId(options.bookId) ? options.bookId : plan.activeBookId;
  const nowMs = Date.now();

  const [progressRows, { paperWords, contextsByLemma }, { mistakeItemIds, weakSection }] = await Promise.all([
    db.query<ProgressRow>(
      `SELECT lemma, book_id, vocab_id, stage, ease_factor, interval_days, repetitions,
              lapse_count, review_count, mastery_status, last_rating, personal_note,
              first_learned_at, last_reviewed_at, next_review_at
         FROM vocab_word_progress
        WHERE user_id = $1`,
      [userId],
    ),
    loadPaperContextsByLemma(db, userId),
    loadUserMistakeItemsAndWeakSection(db, userId),
  ]);

  const progressMap = new Map<string, ProgressRow>();
  for (const r of progressRows) progressMap.set(r.lemma.toLowerCase(), r);

  // Paper pre-study mode: study top high-frequency words of a specific 2025 CET-4 paper before practicing!
  if (focusPaperId) {
    const paperMeta = listIndexedPapers().find((p) => p.paperId === focusPaperId);
    const topWords = getPaperTopWords(focusPaperId);
    const maxQueue = Math.min(options.limit ?? 15, 40);
    const cards: StudySessionCard[] = [];
    for (const lemma of topWords) {
      if (cards.length >= maxQueue) break;
      const p = progressMap.get(lemma);
      if (p?.mastery_status === 'mastered') continue;
      cards.push(
        buildSessionCard({
          lemma,
          bookId: activeBookId,
          queueType: p && p.mastery_status !== 'new' ? 'review' : 'new',
          wbEntry: lookupWordbookEntry(lemma)?.entry,
          paperRow: paperWords.get(lemma),
          progress: p,
          progressMap,
          contexts: contextsByLemma.get(lemma) ?? [],
          mistakeItemIds,
          weakSection,
          focusPaperId,
        }),
      );
    }
    return {
      plan,
      today: overview.today,
      activeBookId,
      sessionTitle: `${paperMeta?.label ?? focusPaperId} · 考前高频扫词`,
      focusPaperId,
      weakSkillHint: weakSection ? `已优先突出「${SECTION_ZH_NAME[weakSection]}」薄弱项考点` : null,
      queue: cards,
      dueTotal: cards.filter((c) => c.queueType === 'review').length,
      newRemaining: cards.filter((c) => c.queueType === 'new').length,
    };
  }

  // 1) Collect due reviews (prioritize mistake-linked, paper words & lapsed words)
  const reviewBudget = Math.max(0, plan.dailyReviewLimit - overview.today.reviewDone);
  const dueProgress = progressRows
    .filter((p) => isVocabProgressDue(p, nowMs))
    .sort((a, b) => {
      const aPaper = paperWords.has(a.lemma.toLowerCase()) ? 1 : 0;
      const bPaper = paperWords.has(b.lemma.toLowerCase()) ? 1 : 0;
      if (aPaper !== bPaper) return bPaper - aPaper;
      if (Number(a.lapse_count) !== Number(b.lapse_count)) return Number(b.lapse_count) - Number(a.lapse_count);
      const aMs = Date.parse(toIsoOrNull(a.next_review_at) ?? '') || 0;
      const bMs = Date.parse(toIsoOrNull(b.next_review_at) ?? '') || 0;
      return aMs - bMs;
    });

  const reviewCards: StudySessionCard[] = [];
  const seenLemmas = new Set<string>();
  for (const p of dueProgress.slice(0, reviewBudget)) {
    const lemma = p.lemma.toLowerCase();
    seenLemmas.add(lemma);
    reviewCards.push(
      buildSessionCard({
        lemma,
        bookId: p.book_id,
        queueType: 'review',
        wbEntry: lookupWordbookEntry(lemma)?.entry,
        paperRow: paperWords.get(lemma),
        progress: p,
        progressMap,
        contexts: contextsByLemma.get(lemma) ?? [],
        mistakeItemIds,
        weakSection,
      }),
    );
  }

  // 2) Collect today's new words from activeBookId (plus optional extraNew batch)
  const extraNew = Math.max(0, Math.min(50, Math.floor(options.extraNew ?? 0)));
  const newRemaining = Math.max(0, plan.dailyNewLimit - overview.today.newDone) + extraNew;
  const newCards: StudySessionCard[] = [];

  if (activeBookId === PAPER_BOOK_ID) {
    for (const [lemma, paperRow] of paperWords.entries()) {
      if (newCards.length >= newRemaining) break;
      if (seenLemmas.has(lemma)) continue;
      const p = progressMap.get(lemma);
      if (p && p.mastery_status !== 'new') continue;
      if (paperRow.status === 'mastered') continue;
      seenLemmas.add(lemma);
      newCards.push(
        buildSessionCard({
          lemma,
          bookId: PAPER_BOOK_ID,
          queueType: 'new',
          wbEntry: lookupWordbookEntry(lemma)?.entry,
          paperRow,
          progress: p,
          progressMap,
          contexts: contextsByLemma.get(lemma) ?? [],
          mistakeItemIds,
          weakSection,
        }),
      );
    }
  } else {
    const book = getPublicWordbook(activeBookId);
    if (book) {
      // Deep integration ordering:
      // 1) User tapped paper words -> 2) User mistake-linked words -> 3) User weak-skill 2025 exam words -> 4) Book curated order
      const ordered = [...book.words].sort((a, b) => {
        const scoreWord = (w: WordbookEntry): number => {
          let s = 0;
          if (paperWords.has(w.lemma)) s += 100;
          const idx = lookupPaperWordIndex(w.lemma);
          if (idx?.appearances.some((ap) => ap.itemId && mistakeItemIds.has(ap.itemId))) s += 80;
          if (weakSection && w.examSections2025.includes(weakSection)) s += 30;
          return s;
        };
        return scoreWord(b) - scoreWord(a);
      });
      for (const entry of ordered) {
        if (newCards.length >= newRemaining) break;
        if (seenLemmas.has(entry.lemma)) continue;
        const p = progressMap.get(entry.lemma);
        if (p && p.mastery_status !== 'new') continue;
        seenLemmas.add(entry.lemma);
        newCards.push(
          buildSessionCard({
            lemma: entry.lemma,
            bookId: activeBookId,
            queueType: 'new',
            wbEntry: entry,
            paperRow: paperWords.get(entry.lemma),
            progress: p,
            progressMap,
            contexts: contextsByLemma.get(entry.lemma) ?? [],
            mistakeItemIds,
            weakSection,
          }),
        );
      }
    }
  }

  // 3) Interleave according to user's studyMode (Shanbay mixed: 2 reviews + 1 new)
  let queue: StudySessionCard[] = [];
  if (plan.studyMode === 'review_first') {
    queue = [...reviewCards, ...newCards];
  } else if (plan.studyMode === 'new_first') {
    queue = [...newCards, ...reviewCards];
  } else {
    let rIdx = 0;
    let nIdx = 0;
    while (rIdx < reviewCards.length || nIdx < newCards.length) {
      for (let k = 0; k < 2 && rIdx < reviewCards.length; k += 1) queue.push(reviewCards[rIdx++]);
      if (nIdx < newCards.length) queue.push(newCards[nIdx++]);
    }
  }

  const activeBookMeta = overview.books.find((b) => b.bookId === activeBookId);
  const maxQueue = Math.min(options.limit ?? 60, 120);
  return {
    plan,
    today: overview.today,
    activeBookId,
    sessionTitle: activeBookMeta?.title ?? '今日背词',
    focusPaperId: null,
    weakSkillHint: weakSection ? `已按你的薄弱维度优先推送「${SECTION_ZH_NAME[weakSection]}」真题词` : null,
    queue: queue.slice(0, maxQueue),
    dueTotal: dueProgress.length,
    newRemaining,
  };
}

export async function rateStudyWord(
  db: DbClient,
  userId: string,
  input: {
    lemma: string;
    bookId?: string;
    vocabId?: string;
    rating: VocabStudyRating;
    hintUsed?: boolean;
    mode?: 'recall' | 'spelling';
    meaningZh?: string;
    actionId?: string;
  },
): Promise<{
  lemma: string;
  effectiveRating: VocabStudyRating;
  recordedLabel: '认识' | '不熟' | '忘记' | '已斩词';
  masteryStatus: VocabMasteryStatus;
  stage: number;
  easeFactor: number;
  intervalDays: number;
  reviewCount: number;
  lapseCount: number;
  nextReviewAt: string;
  requeueInSession: boolean;
  requiredPasses: number;
  today: VocabDailyProgress;
}> {
  const lemma = input.lemma.trim().toLowerCase();
  const plan = await getOrCreateStudyPlan(db, userId);
  const bookId = input.bookId && isValidBookId(input.bookId) ? input.bookId : plan.activeBookId;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const todayStr = localStudyDate(new Date(nowMs));
  const idempotencyKey = input.actionId
    ? `vocab_study_rate|${userId}|${lemma}|${input.actionId}`
    : null;

  const txOutcome = await db.withTransaction(async (tx) => {
    // Ensure a row exists before SELECT ... FOR UPDATE so concurrent first-time ratings
    // serialize on the row lock instead of both observing NULL and double-counting new_count.
    await tx.execute(
      `INSERT INTO vocab_word_progress (user_id, lemma, book_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, lemma) DO NOTHING`,
      [userId, lemma, bookId],
    );

    const prev = await tx.queryOne<ProgressRow>(
      `SELECT lemma, book_id, vocab_id, stage, ease_factor, interval_days, repetitions,
              lapse_count, review_count, mastery_status, last_rating,
              first_learned_at, last_reviewed_at, next_review_at
         FROM vocab_word_progress
        WHERE user_id = $1 AND lemma = $2
        FOR UPDATE`,
      [userId, lemma],
    );

    if (idempotencyKey) {
      const cached = await tx.queryOne<{ response_json: string }>(
        `SELECT response_json FROM action_idempotency WHERE action_id = $1`,
        [idempotencyKey],
      );
      if (cached) {
        return { replayed: true as const, cached: JSON.parse(cached.response_json) };
      }
    }

    const paperRow = input.vocabId
      ? { vocab_id: input.vocabId }
      : await tx.queryOne<{ vocab_id: string }>(
          `SELECT vocab_id FROM vocab_entries WHERE user_id = $1 AND LOWER(lemma) = $2 ORDER BY updated_at DESC LIMIT 1`,
          [userId, lemma],
        );
    const vocabId = paperRow?.vocab_id ?? prev?.vocab_id ?? null;

    // On-demand compatibility import from legacy vocab_review_states if word_progress has no reviews yet.
    let baseStage = Number(prev?.stage ?? 0);
    let baseInterval = Number(prev?.interval_days ?? 0);
    let baseReps = Number(prev?.repetitions ?? 0);
    let baseLapses = Number(prev?.lapse_count ?? 0);
    let baseReviews = Number(prev?.review_count ?? 0);
    let baseFirstLearned = toIsoOrNull(prev?.first_learned_at);
    if (baseReviews === 0 && vocabId) {
      const legacy = await tx.queryOne<{
        stage: number;
        interval_days: number;
        lapse_count: number;
        review_count: number;
        last_reviewed_at: string | null;
      }>(
        `SELECT stage, interval_days, lapse_count, review_count, last_reviewed_at
           FROM vocab_review_states WHERE vocab_id = $1`,
        [vocabId],
      );
      if (legacy && Number(legacy.review_count ?? 0) > 0) {
        baseStage = Number(legacy.stage ?? 0);
        baseInterval = Number(legacy.interval_days ?? 0);
        baseReps = Math.max(0, baseStage);
        baseLapses = Number(legacy.lapse_count ?? 0);
        baseReviews = Number(legacy.review_count ?? 0);
        baseFirstLearned = toIsoOrNull(legacy.last_reviewed_at) ?? baseFirstLearned;
      }
    }

    const firstLearn = baseReviews === 0 && (!prev || prev.mastery_status === 'new' || !baseFirstLearned);
    const nextSrs = computeNextWordSrs(
      {
        stage: baseStage,
        easeFactor: Number(prev?.ease_factor ?? 2.5),
        intervalDays: baseInterval,
        repetitions: baseReps,
        lapseCount: baseLapses,
        reviewCount: baseReviews,
      },
      input.rating,
      nowMs,
      { hintUsed: input.hintUsed === true },
    );

    await tx.execute(
      `INSERT INTO vocab_word_progress
         (user_id, lemma, book_id, vocab_id, stage, ease_factor, interval_days, repetitions,
          lapse_count, review_count, mastery_status, last_rating, first_learned_at, last_reviewed_at, next_review_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
       ON CONFLICT (user_id, lemma) DO UPDATE
         SET book_id = COALESCE(EXCLUDED.book_id, vocab_word_progress.book_id),
             vocab_id = COALESCE(EXCLUDED.vocab_id, vocab_word_progress.vocab_id),
             stage = EXCLUDED.stage,
             ease_factor = EXCLUDED.ease_factor,
             interval_days = EXCLUDED.interval_days,
             repetitions = EXCLUDED.repetitions,
             lapse_count = EXCLUDED.lapse_count,
             review_count = EXCLUDED.review_count,
             mastery_status = EXCLUDED.mastery_status,
             last_rating = EXCLUDED.last_rating,
             first_learned_at = COALESCE(vocab_word_progress.first_learned_at, EXCLUDED.first_learned_at),
             last_reviewed_at = EXCLUDED.last_reviewed_at,
             next_review_at = EXCLUDED.next_review_at,
             updated_at = NOW()`,
      [
        userId,
        lemma,
        bookId,
        vocabId,
        nextSrs.stage,
        nextSrs.easeFactor,
        nextSrs.intervalDays,
        nextSrs.repetitions,
        nextSrs.lapseCount,
        nextSrs.reviewCount,
        nextSrs.masteryStatus,
        nextSrs.effectiveRating,
        firstLearn ? nowIso : baseFirstLearned ?? nowIso,
        nowIso,
        nextSrs.nextReviewAt,
      ],
    );

    // Sync into vocab_review_states + vocab_entries when linked to real paper vocab
    if (vocabId) {
      const legacyRating =
        nextSrs.effectiveRating === 'easy'
          ? 'known'
          : nextSrs.effectiveRating === 'unfamiliar'
            ? 'hard'
            : nextSrs.effectiveRating;
      await tx.execute(
        `INSERT INTO vocab_review_states
           (vocab_id, stage, interval_days, lapse_count, review_count, last_rating, last_reviewed_at, next_review_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (vocab_id) DO UPDATE
           SET stage = EXCLUDED.stage,
               interval_days = EXCLUDED.interval_days,
               lapse_count = EXCLUDED.lapse_count,
               review_count = EXCLUDED.review_count,
               last_rating = EXCLUDED.last_rating,
               last_reviewed_at = EXCLUDED.last_reviewed_at,
               next_review_at = EXCLUDED.next_review_at`,
        [
          vocabId,
          nextSrs.stage,
          Math.max(0, Math.round(nextSrs.intervalDays)),
          nextSrs.lapseCount,
          nextSrs.reviewCount,
          legacyRating,
          nowIso,
          nextSrs.nextReviewAt,
        ],
      );
      await tx.execute(
        `UPDATE vocab_entries SET status = $2, updated_at = $3 WHERE vocab_id = $1`,
        [vocabId, nextSrs.masteryStatus === 'mastered' ? 'mastered' : 'active', nowIso],
      );
    }

    const addNew = firstLearn ? 1 : 0;
    const addReview = firstLearn ? 0 : 1;
    const addKnown = nextSrs.effectiveRating === 'known' || nextSrs.effectiveRating === 'easy' ? 1 : 0;
    const addHard = nextSrs.effectiveRating === 'unfamiliar' || nextSrs.effectiveRating === 'hard' ? 1 : 0;
    const addAgain = nextSrs.effectiveRating === 'again' ? 1 : 0;

    await tx.execute(
      `INSERT INTO vocab_daily_logs
         (user_id, study_date, new_count, review_count, known_count, hard_count, again_count, completed, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, NOW())
       ON CONFLICT (user_id, study_date) DO UPDATE
         SET new_count = vocab_daily_logs.new_count + EXCLUDED.new_count,
             review_count = vocab_daily_logs.review_count + EXCLUDED.review_count,
             known_count = vocab_daily_logs.known_count + EXCLUDED.known_count,
             hard_count = vocab_daily_logs.hard_count + EXCLUDED.hard_count,
             again_count = vocab_daily_logs.again_count + EXCLUDED.again_count,
             updated_at = NOW()`,
      [userId, todayStr, addNew, addReview, addKnown, addHard, addAgain],
    );

    const payload = {
      lemma,
      effectiveRating: nextSrs.effectiveRating,
      recordedLabel: nextSrs.recordedLabel,
      masteryStatus: nextSrs.masteryStatus,
      stage: nextSrs.stage,
      easeFactor: nextSrs.easeFactor,
      intervalDays: nextSrs.intervalDays,
      reviewCount: nextSrs.reviewCount,
      lapseCount: nextSrs.lapseCount,
      nextReviewAt: nextSrs.nextReviewAt,
      requeueInSession: nextSrs.requeueInSession,
      requiredPasses: nextSrs.requiredPasses,
    };

    if (idempotencyKey && input.actionId) {
      await tx.execute(
        `INSERT INTO action_idempotency
           (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
         VALUES ($1, $2, 'vocab_study_rate', '', $3, 200, $4, $5)
         ON CONFLICT DO NOTHING`,
        [idempotencyKey, input.actionId, lemma, JSON.stringify(payload), nowIso],
      );
    }

    return { replayed: false as const, isFirstLearn: firstLearn, srs: nextSrs, payload };
  });

  if (txOutcome.replayed) {
    const overview = await getVocabStudyOverview(db, userId);
    return { ...txOutcome.cached, today: overview.today };
  }

  const { isFirstLearn, srs, payload } = txOutcome;

  // Record unified learning event so AI Tutor & 4D learning profile see wordbook progress
  try {
    await recordLearningEvent(db, userId, {
      eventId: crypto.randomUUID(),
      eventType: LEARNING_EVENT_TYPE.vocab.reviewed,
      domain: 'vocab',
      refs: {
        skillId: 'vocab.srs_review',
        materialFingerprint: `wordbook:${bookId}:${lemma}`,
      },
      epistemicState: 'observed',
      payload: {
        lemma,
        bookId,
        rating: srs.effectiveRating,
        rawRating: input.rating,
        hintUsed: input.hintUsed === true,
        mode: input.mode ?? 'recall',
        masteryStatus: srs.masteryStatus,
        intervalDays: srs.intervalDays,
        lapseCount: srs.lapseCount,
        isFirstLearn,
      },
    });
  } catch {
    // Non-fatal telemetry failure should never block rating
  }

  const overview = await getVocabStudyOverview(db, userId);
  return {
    ...payload,
    today: overview.today,
  };
}

/**
 * Enrich in-paper word lookups with wordbook membership and personal SRS mastery status.
 */
export async function getWordStudyStatus(
  db: DbClient,
  userId: string,
  lemmaRaw: string,
): Promise<{
  lemma: string;
  inWordbooks: Array<{ bookId: string; title: string }>;
  masteryStatus: VocabMasteryStatus;
  reviewCount: number;
  lapseCount: number;
  nextReviewAt: string | null;
  personalNote: string;
  examFreq2025: number;
  examAppearances: Array<{
    paperId: string;
    paperLabel: string;
    sectionLabel: string;
    roleLabel: string;
    sentence: string;
    surfaceForm: string;
  }>;
  examples: WordbookExample[];
  phrases: Array<{ phrase: string; zh: string }>;
}> {
  const lemma = lemmaRaw.trim().toLowerCase();
  const wb = lookupWordbookEntry(lemma);
  const paperIdx = lookupPaperWordIndex(lemma);
  const inWordbooks = (wb?.bookIds ?? [])
    .map((id) => getPublicWordbook(id))
    .filter((b): b is NonNullable<typeof b> => Boolean(b))
    .map((b) => ({ bookId: b.bookId, title: b.title }));

  const row = await db.queryOne<{
    mastery_status: string;
    review_count: number;
    lapse_count: number;
    next_review_at: Date | string | null;
    personal_note: string | null;
  }>(
    `SELECT mastery_status, review_count, lapse_count, next_review_at, personal_note
       FROM vocab_word_progress
      WHERE user_id = $1 AND lemma = $2`,
    [userId, lemma],
  );

  return {
    lemma,
    inWordbooks,
    masteryStatus: (row?.mastery_status as VocabMasteryStatus) ?? 'new',
    reviewCount: Number(row?.review_count ?? 0),
    lapseCount: Number(row?.lapse_count ?? 0),
    nextReviewAt: toIsoOrNull(row?.next_review_at),
    personalNote: row?.personal_note ?? '',
    examFreq2025: paperIdx?.totalHits ?? 0,
    examAppearances: (paperIdx?.appearances ?? []).slice(0, 2).map((a) => ({
      paperId: a.paperId,
      paperLabel: a.paperLabel,
      sectionLabel: a.sectionLabel,
      roleLabel: a.roleLabel,
      sentence: a.sentence,
      surfaceForm: a.surfaceForm,
    })),
    examples: (wb?.entry.examples ?? []).slice(0, 1),
    phrases: wb?.entry.phrases ?? [],
  };
}

export async function updateWordPersonalNote(
  db: DbClient,
  userId: string,
  lemmaRaw: string,
  noteRaw: string,
): Promise<{ lemma: string; personalNote: string }> {
  const lemma = lemmaRaw.trim().toLowerCase();
  const personalNote = noteRaw.trim().slice(0, 300);
  const wb = lookupWordbookEntry(lemma);
  const bookId = wb?.bookIds[0] ?? PAPER_BOOK_ID;

  await db.execute(
    `INSERT INTO vocab_word_progress
       (user_id, lemma, book_id, stage, ease_factor, interval_days, repetitions,
        lapse_count, review_count, mastery_status, personal_note, updated_at)
     VALUES ($1, $2, $3, 0, 2.5, 0, 0, 0, 0, 'new', $4, NOW())
     ON CONFLICT (user_id, lemma) DO UPDATE
       SET personal_note = EXCLUDED.personal_note,
           updated_at = NOW()`,
    [userId, lemma, bookId, personalNote],
  );
  return { lemma, personalNote };
}

/**
 * Syncs a paper-encountered word into vocab_word_progress so it immediately enters the SRS review loop.
 */
export async function syncPaperWordToStudyQueue(
  db: DbClient,
  userId: string,
  lemmaRaw: string,
  vocabId: string,
): Promise<void> {
  const lemma = lemmaRaw.trim().toLowerCase();
  if (!lemma) return;
  const wb = lookupWordbookEntry(lemma);
  const bookId = wb?.bookIds[0] ?? PAPER_BOOK_ID;
  await db.execute(
    `INSERT INTO vocab_word_progress
       (user_id, lemma, book_id, vocab_id, stage, ease_factor, interval_days, repetitions,
        lapse_count, review_count, mastery_status, next_review_at, updated_at)
     VALUES ($1, $2, $3, $4, 0, 2.5, 0, 0, 0, 0, 'learning', NOW(), NOW())
     ON CONFLICT (user_id, lemma) DO UPDATE
       SET vocab_id = COALESCE(vocab_word_progress.vocab_id, EXCLUDED.vocab_id),
           mastery_status = CASE
             WHEN vocab_word_progress.mastery_status = 'new' THEN 'learning'
             ELSE vocab_word_progress.mastery_status
           END,
           next_review_at = CASE
             WHEN vocab_word_progress.mastery_status = 'new' THEN NOW()
             ELSE vocab_word_progress.next_review_at
           END,
           updated_at = NOW()`,
    [userId, lemma, bookId, vocabId],
  );
}

export function registerVocabStudyRoutes(app: FastifyInstance, db: DbClient): void {
  app.get('/api/vocab/study/overview', async () => {
    const userId = currentUserId();
    return getVocabStudyOverview(db, userId);
  });

  app.patch('/api/vocab/study/plan', async (req, reply) => {
    const parsed = patchPlanSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_PLAN', details: parsed.error.issues });
    }
    if (parsed.data.activeBookId && !isValidBookId(parsed.data.activeBookId)) {
      return reply.code(400).send({ error: 'UNKNOWN_WORDBOOK', message: '未找到指定词书。' });
    }
    const userId = currentUserId();
    const plan = await updateStudyPlan(db, userId, parsed.data);
    const overview = await getVocabStudyOverview(db, userId);
    return { ok: true, plan, overview };
  });

  app.get('/api/vocab/study/session', async (req) => {
    const query = req.query as { bookId?: string; paperId?: string; limit?: string; extraNew?: string };
    const userId = currentUserId();
    const limitNum = query.limit ? Number(query.limit) : undefined;
    const extraNewNum = query.extraNew ? Number(query.extraNew) : undefined;
    return buildDailyStudySession(db, userId, {
      bookId: query.bookId,
      paperId: query.paperId,
      limit: Number.isFinite(limitNum) && limitNum! > 0 ? limitNum : undefined,
      extraNew: Number.isFinite(extraNewNum) && extraNewNum! > 0 ? extraNewNum : undefined,
    });
  });

  app.post('/api/vocab/study/rate', async (req, reply) => {
    const userId = currentUserId();
    if (await hasInProgressExam(db, userId)) {
      const err = assertExamLockedError('EXAM_MODE_VOCAB_BLOCKED') as Error & { statusCode: number; code: string };
      return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    }
    const parsed = rateWordSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_RATING', details: parsed.error.issues });
    }
    return rateStudyWord(db, userId, parsed.data);
  });

  app.post('/api/vocab/study/enqueue', async (req, reply) => {
    const userId = currentUserId();
    const parsed = addToPlanSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const lemma = parsed.data.lemma.toLowerCase();
    const wb = lookupWordbookEntry(lemma);
    const bookId = parsed.data.bookId && isValidBookId(parsed.data.bookId)
      ? parsed.data.bookId
      : wb?.bookIds[0] ?? PAPER_BOOK_ID;
    await db.execute(
      `INSERT INTO vocab_word_progress
         (user_id, lemma, book_id, stage, ease_factor, interval_days, repetitions,
          lapse_count, review_count, mastery_status, next_review_at, updated_at)
       VALUES ($1, $2, $3, 0, 2.5, 0, 0, 0, 0, 'learning', NOW(), NOW())
       ON CONFLICT (user_id, lemma) DO UPDATE
         SET mastery_status = 'learning',
             next_review_at = NOW(),
             updated_at = NOW()`,
      [userId, lemma, bookId],
    );
    return { ok: true, lemma, bookId };
  });

  app.post('/api/vocab/study/enqueue-batch', async (req, reply) => {
    const userId = currentUserId();
    const parsed = enqueueBatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const enqueued: string[] = [];
    const seen = new Set<string>();
    for (const raw of parsed.data.lemmas) {
      const resolved = lookupWord(raw);
      const lemma = (resolved.lemma || raw).trim().toLowerCase();
      if (!lemma || lemma.length < 3 || seen.has(lemma)) continue;
      seen.add(lemma);
      const wb = lookupWordbookEntry(lemma);
      const bookId = parsed.data.bookId && isValidBookId(parsed.data.bookId)
        ? parsed.data.bookId
        : wb?.bookIds[0] ?? PAPER_BOOK_ID;
      await db.execute(
        `INSERT INTO vocab_word_progress
           (user_id, lemma, book_id, stage, ease_factor, interval_days, repetitions,
            lapse_count, review_count, mastery_status, next_review_at, updated_at)
         VALUES ($1, $2, $3, 0, 2.5, 0, 0, 0, 0, 'learning', NOW(), NOW())
         ON CONFLICT (user_id, lemma) DO UPDATE
           SET mastery_status = 'learning',
               next_review_at = NOW(),
               updated_at = NOW()`,
        [userId, lemma, bookId],
      );
      enqueued.push(lemma);
    }
    return { ok: true, count: enqueued.length, lemmas: enqueued };
  });

  app.patch('/api/vocab/study/note', async (req, reply) => {
    const userId = currentUserId();
    const parsed = updateNoteSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_NOTE', details: parsed.error.issues });
    }
    const result = await updateWordPersonalNote(db, userId, parsed.data.lemma, parsed.data.note);
    return { ok: true, ...result };
  });

  app.get('/api/vocab/study/word/:lemma', async (req) => {
    const userId = currentUserId();
    const { lemma } = req.params as { lemma: string };
    return getWordStudyStatus(db, userId, lemma);
  });
}
