/**
 * Shared contract for the compact/mobile review experience (round 6).
 *
 * Every endpoint behind these types only reads formal 2025 CET4 records owned by
 * the local learner, excludes FIXTURE-* demo data, and never mutates original
 * attempt/answer history.
 */

/** Absolute, versioned full-track audio window (milliseconds on the full recording). */
export interface AudioWindow {
  url: string;
  startMs: number;
  endMs: number;
}

export interface MobileCue {
  id: string;
  sentenceId: string | null;
  kind: 'direction' | 'utterance' | 'question' | 'silence';
  speaker?: string;
  /** Absolute milliseconds on the full recording. */
  startMs: number;
  endMs: number;
  text: string;
}

/** Alias kept explicit for consumers that prefer the cue-specific name. */
export type MobileTrackCue = MobileCue;

export interface ReviewWordSource {
  contextId: string;
  paperId: string;
  itemId: string;
  sentence: string;
  surfaceForm: string;
  /** Human label such as "2025-12 第1套 · 第 47 题". */
  sourceLabel: string;
  audio?: AudioWindow | null;
}

export interface ReviewWord {
  vocabId: string;
  /** Lemma (fallback surface form). */
  word: string;
  /** Primary CET4 Chinese meaning. */
  meaning: string;
  /** Primary real-exam context sentence (never a fixture sentence). */
  sentence: string;
  /** 0..5 Leitner-Lite stage; new/unreviewed words are stage 0. */
  stage: number;
  lapseCount: number;
  /** Absolute epoch ms; <= now means due today. New words use 0. */
  dueAtMs: number;
  /** Listening original-sentence window when the primary context is listening audio. */
  audio?: AudioWindow | null;
  phonetic?: string;
  pos?: string;
  /** Label for the primary context source. */
  sourceLabel?: string;
  /** All real sources for this word, newest first. */
  sources?: ReviewWordSource[];
}

export type WordRating = 'again' | 'hard' | 'known';

export interface RateWordResult {
  stage: number;
  dueAtMs: number;
  lapseCount: number;
}

export interface ReviewItemOption {
  key: string;
  text: string;
}

export type ReviewItemType =
  | 'listen_news'
  | 'listen_conversation'
  | 'listen_passage'
  | 'listen_lecture'
  | 'word_bank'
  | 'paragraph_match'
  | 'cet_reading'
  | 'cloze'
  | 'headings'
  | 'netem_reading'
  | string;

export interface ReviewItem {
  itemId: string;
  paperId: string;
  printedNo: number;
  /** Canonical DB question type: listen_*, word_bank, paragraph_match, cet_reading, ... */
  type: ReviewItemType;
  stem: string;
  /** Option keys/text only; analysis and correct answers are never included here. */
  options: ReviewItemOption[];
  /** attempt_item_states.confidence === 'unsure' on the latest formal practice state. */
  unsure: boolean;
  /** Learner mastery derived from isolated user_self_report learning events; original attempt rows stay untouched. */
  mastered: boolean;
  /**
   * Plain source context (relevant passage / word-bank paragraph with blanks /
   * listening evidence transcript). Contains no answer key or explanation.
   */
  context: string;
  /** Optional display metadata. */
  wrongCount?: number;
  paperLabel?: string;
  /** Safe deep-link locator metadata (never contains answers or payloads). */
  source?: {
    materialId?: string;
    segmentId?: string;
    attemptId?: string;
  };
  /** UI affordance hints; server always re-authorizes on access. */
  capabilities?: {
    openOriginal: boolean;
    intensive: boolean;
    aiHint: boolean;
    aiExplain: boolean;
  };
}

export interface MistakeCheckResult {
  correctAnswer: string;
  explanation: string;
  isCorrect: boolean;
}

export interface MobileTrack extends AudioWindow {
  paperId: string;
  segmentId: string;
  title: string;
  /** Last synced play position in absolute full-track milliseconds (0 when never played). */
  positionMs: number;
  /** Listening cues with absolute full-track millisecond ranges. */
  cues: MobileCue[];
  paperLabel?: string;
  durationMs?: number;
  /** First question item in this segment, usable as itemId when saving a word via POST /api/vocab. */
  itemId?: string;
  itemIds?: string[];
}

export interface TodayVocabPlanSummary {
  activeBookId: string;
  activeBookTitle: string;
  dailyNewLimit: number;
  dailyReviewLimit: number;
  newDone: number;
  newTarget: number;
  reviewDone: number;
  reviewTarget: number;
  streakDays: number;
  completed: boolean;
}

export interface TodaySummary {
  dueCount: number;
  mistakeCount: number;
  resume: MobileTrack | null;
  vocabPlan?: TodayVocabPlanSummary;
}

export interface MobileWordsResponse {
  words: ReviewWord[];
}

export interface MobileMistakesResponse {
  items: ReviewItem[];
}

export interface MobileTracksResponse {
  tracks: MobileTrack[];
}

/** Response of GET /api/attempts/:id/unsure. */
export interface AttemptUnsureResponse {
  items: Array<{ itemId: string; unsure: boolean }>;
}

/** Response of POST /api/attempts/:id/questions/:qid/unsure. */
export interface SetUnsureResponse {
  itemId: string;
  unsure: boolean;
}
