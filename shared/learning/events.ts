/**
 * Falling-into-R11 shared learning event contract (v2.0).
 * Pure types/constants (no runtime dependencies) so both web and server import it.
 */

export const EPISTEMIC_STATES = [
  'observed',
  'derived',
  'self_reported',
  'inferred',
  'confirmed',
  'retracted',
  'uncertain',
] as const;

export type EpistemicState = (typeof EPISTEMIC_STATES)[number];

export const LEARNING_DOMAINS = [
  'reading',
  'listening',
  'vocab',
  'writing',
  'exam',
  'ai',
  'workspace',
] as const;

export type LearningDomain = (typeof LEARNING_DOMAINS)[number];

export const LEARNING_EVENT_TYPE = {
  reading: {
    itemFocused: 'reading.item_focused',
    choiceSubmitted: 'reading.choice_submitted',
    hintUsed: 'reading.hint_used',
    vocabLookedUp: 'reading.vocab_looked_up',
    evidenceRevisited: 'reading.evidence_revisited',
    itemRevised: 'reading.item_revised',
  },
  listening: {
    itemFocused: 'listening.item_focused',
    choiceSubmitted: 'listening.choice_submitted',
    windowPlayed: 'listening.window_played',
    cueReplayed: 'listening.cue_replayed',
    subtitleToggled: 'listening.subtitle_toggled',
    dictationChecked: 'listening.dictation_checked',
  },
  vocab: {
    lookup: 'vocab.lookup',
    saved: 'vocab.saved',
    unsaved: 'vocab.unsaved',
    reviewed: 'vocab.reviewed',
    independentEncounter: 'vocab.independent_encounter',
  },
  writing: {
    draftSaved: 'writing.draft_saved',
    reviewFeedbackApplied: 'writing.review_feedback_applied',
  },
  exam: {
    stageCompleted: 'exam.stage_completed',
    submitted: 'exam.submitted',
    postReviewOpened: 'exam.post_review_opened',
  },
  ai: {
    sessionAsked: 'ai.session_asked',
    explanationFeedback: 'ai.explanation_feedback',
    postCoachingTransfer: 'ai.post_coaching_transfer',
  },
  workspace: {
    drillSubmitted: 'workspace.drill_submitted',
    drillGraded: 'workspace.drill_graded',
    action: 'workspace.action',
    composed: 'workspace.composed',
    patched: 'workspace.patched',
    restored: 'workspace.restored',
  },
} as const;

type ValueOf<T> = T[keyof T];
type NestedEventTypes = typeof LEARNING_EVENT_TYPE;

/** Flat list of every standard eventType string (server validation + analytics). */
export const ALL_LEARNING_EVENT_TYPES: string[] = Object.values(LEARNING_EVENT_TYPE).flatMap((domain) =>
  Object.values(domain as Record<string, string>),
);

/** Convenience alias used by Runtime/Skills: EVENT_TYPES['ai.explanation_feedback']. */
export const EVENT_TYPES: Record<string, string> = Object.fromEntries(
  ALL_LEARNING_EVENT_TYPES.map((value) => [value, value]),
);

export type StandardLearningEventType = ValueOf<{
  [K in keyof NestedEventTypes]: ValueOf<NestedEventTypes[K]>;
}>;

export interface LearningEventRefs {
  attemptId?: string;
  paperId?: string;
  materialId?: string;
  materialFingerprint?: string;
  itemId?: string;
  segmentId?: string;
  cueId?: string;
  workspaceId?: string;
  skillId?: string;
}

export interface AssistanceContext {
  hintLevelUsed?: number;
  lookedUpBeforeAnswer?: boolean;
  subtitleBeforeReveal?: boolean;
  aiAssisted?: boolean;
  examLocked?: boolean;
}

export interface LearningEventEnvelope {
  schemaVersion: '2.0';
  eventId: string;
  /** Always overwritten by server auth on ingest. */
  userId?: string;
  deviceId: string;
  clientSessionId?: string;
  correlationId?: string;
  domain: LearningDomain;
  eventType: string;
  epistemicState: EpistemicState;
  occurredAtMs: number;
  receivedAt?: string;
  refs: LearningEventRefs;
  assistanceContext?: AssistanceContext;
  payload: Record<string, unknown>;
}

/** Input accepted by POST /api/learning/events/batch (client can omit defaults). */
export interface LearningEventBatchItem {
  schemaVersion?: '2.0';
  eventId: string;
  deviceId?: string;
  clientSessionId?: string;
  correlationId?: string;
  domain: LearningDomain;
  eventType: string;
  epistemicState?: EpistemicState;
  occurredAtMs?: number;
  refs?: LearningEventRefs;
  assistanceContext?: AssistanceContext;
  payload?: Record<string, unknown>;
}

export interface LearningEventBatchRequest {
  clientNowMs?: number;
  generation?: number;
  events: LearningEventBatchItem[];
}

export interface LearningEventBatchResponse {
  acceptedIds: string[];
  recordingPaused: boolean;
  generation: number;
}

/** One item in the 12-anchor cross-page / cross-device recent focus ring. */
export interface RecentFocusItem {
  eventId: string;
  domain: LearningDomain;
  eventType: string;
  deviceId: string;
  refs: LearningEventRefs;
  payload: Record<string, unknown>;
  epistemicState: EpistemicState;
  occurredAtMs: number;
  receivedAt: string;
}

export interface StoredLearningEvent extends RecentFocusItem {
  schemaVersion: '2.0';
  clientSessionId?: string;
  correlationId?: string;
  assistanceContext?: AssistanceContext;
}

export interface LearningStateResponse {
  recordingPaused: boolean;
  recentFocus: RecentFocusItem[];
  events: StoredLearningEvent[];
  generation: number;
}

export interface LearningStatePatchRequest {
  recordingPaused?: boolean;
  /** Permanently delete this user's learning events and derived snapshots. */
  clearHistory?: boolean;
}

export const LEARNING_EVENT_LIMITS = {
  maxBatchEvents: 30,
  maxPayloadBytes: 4096,
  recentFocusRingSize: 12,
  eventsReturned: 100,
  clockSkewThresholdMs: 60_000,
  eventIdMaxLength: 128,
  eventTypeMaxLength: 120,
  deviceIdMaxLength: 120,
  metaMaxLength: 160,
  maxAssistanceHints: 100,
} as const;

export function isLearningDomain(value: unknown): value is LearningDomain {
  return typeof value === 'string' && (LEARNING_DOMAINS as readonly string[]).includes(value);
}

export function isEpistemicState(value: unknown): value is EpistemicState {
  return typeof value === 'string' && (EPISTEMIC_STATES as readonly string[]).includes(value);
}
