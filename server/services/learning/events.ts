import crypto from 'node:crypto';
import {
  EPISTEMIC_STATES,
  LEARNING_DOMAINS,
  LEARNING_EVENT_LIMITS,
  type AssistanceContext,
  type EpistemicState,
  type LearningDomain,
  type LearningEventRefs,
  type RecentFocusItem,
  type StoredLearningEvent,
} from '../../../shared/learning/events.js';
import type { DbClient } from '../../db/database.js';
import { isSkillGradingEventType, recomputeSkillSnapshot } from '../ai/skillUpdater.js';

export interface RecordLearningEventInput {
  eventId?: string;
  domain: LearningDomain;
  eventType: string;
  refs?: Partial<LearningEventRefs>;
  payload?: Record<string, unknown>;
  epistemicState?: EpistemicState;
  occurredAtMs?: number;
  deviceId?: string;
  clientSessionId?: string;
  correlationId?: string;
  assistanceContext?: AssistanceContext;
  supersedesEventId?: string | null;
}

export interface RecordLearningEventResult {
  eventId: string;
  duplicated: boolean;
  /** True when the user's recording_paused privacy switch suppressed persistence. */
  suppressed?: boolean;
}

export interface BatchIngestOptions {
  clientNowMs?: number;
  generation?: number;
  deviceId?: string;
  /** Client-declared queue owner; must match the authenticated account when provided. */
  ownerUserId?: string;
}

export interface BatchIngestResult {
  acceptedIds: string[];
  recordingPaused: boolean;
  generation: number;
}

interface NormalizedEvent {
  eventId: string;
  domain: LearningDomain;
  eventType: string;
  epistemicState: EpistemicState;
  deviceId: string;
  clientSessionId: string | null;
  correlationId: string | null;
  occurredAtMs: number;
  receivedAtMs: number;
  refs: LearningEventRefs;
  payload: Record<string, unknown>;
  assistanceContext: AssistanceContext | undefined;
  supersedesEventId: string | null;
}

export class LearningEventValidationError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, code = 'INVALID_LEARNING_EVENT', statusCode = 400) {
    super(message);
    this.name = 'LearningEventValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface ClientEventPolicy {
  domain: LearningDomain;
  payloadKeys: readonly string[];
}

/**
 * Client offline tracker may only submit deterministic behavior analytics.
 * Authoritative exam / workspace / skill-grading / derived-transfer events are
 * never accepted from client batches.
 */
const CLIENT_EVENT_POLICY: Record<string, ClientEventPolicy> = {
  'reading.item_focused': { domain: 'reading', payloadKeys: ['printedNo', 'source', 'sceneId', 'stepNo'] },
  'reading.choice_submitted': {
    domain: 'reading',
    payloadKeys: [
      'firstChoice', 'finalChoice', 'lastChoice', 'changeCount', 'activeThinkSec', 'activeThinkMs', 'capped',
      'preAnswerLookupWords', 'maxHintLevel', 'result', 'via', 'printedNo', 'source', 'questionType', 'sceneId', 'stepNo',
    ],
  },
  'reading.hint_used': { domain: 'reading', payloadKeys: ['level', 'maxHintLevel', 'source', 'sceneId', 'stepNo'] },
  'reading.vocab_looked_up': { domain: 'reading', payloadKeys: ['word', 'timing', 'source', 'sceneId', 'stepNo'] },
  'reading.evidence_revisited': { domain: 'reading', payloadKeys: ['sentenceId', 'count', 'source', 'sceneId', 'stepNo'] },
  'reading.item_revised': {
    domain: 'reading',
    payloadKeys: ['firstChoice', 'finalChoice', 'lastChoice', 'changeCount', 'result', 'source', 'sceneId', 'stepNo'],
  },
  'listening.item_focused': { domain: 'listening', payloadKeys: ['printedNo', 'source', 'sceneId', 'stepNo'] },
  'listening.choice_submitted': {
    domain: 'listening',
    payloadKeys: [
      'firstChoice', 'finalChoice', 'lastChoice', 'changeCount', 'activeThinkSec', 'activeThinkMs', 'capped',
      'preAnswerLookupWords', 'maxHintLevel', 'result', 'segmentId', 'attribution', 'printedNo', 'source', 'questionType',
    ],
  },
  'listening.window_played': {
    domain: 'listening',
    payloadKeys: ['startMs', 'endMs', 'source', 'segmentId', 'cueId', 'clipId', 'playbackRate', 'count'],
  },
  'listening.cue_replayed': {
    domain: 'listening',
    payloadKeys: ['clipId', 'minRate', 'usedMinusHalf', 'cueId', 'count', 'replayCount', 'source', 'segmentId'],
  },
  'listening.subtitle_toggled': { domain: 'listening', payloadKeys: ['visible', 'beforeReveal', 'segmentId'] },
  'listening.dictation_checked': {
    domain: 'listening',
    payloadKeys: ['result', 'wordCount', 'correctCount', 'total', 'source'],
  },
  'listening.hint_used': {
    domain: 'listening',
    payloadKeys: ['level', 'maxHintLevel', 'segmentId', 'source', 'sceneId', 'stepNo'],
  },
  'vocab.lookup': {
    domain: 'vocab',
    payloadKeys: ['lemma', 'surfaceForm', 'senseKey', 'foundInLocalDict', 'hasAudioWindow', 'occurrence', 'word', 'timing'],
  },
  'vocab.saved': {
    domain: 'vocab',
    payloadKeys: ['lemma', 'senseKey', 'audioTimeMs', 'demo', 'occurrence', 'word', 'source'],
  },
  'vocab.unsaved': { domain: 'vocab', payloadKeys: ['lemma', 'senseKey', 'occurrence', 'source'] },
  'vocab.reviewed': {
    domain: 'vocab',
    payloadKeys: ['vocabId', 'lemma', 'rating', 'stageBefore', 'stageAfter', 'lapseCount', 'intervalDays', 'mode', 'source'],
  },
  'writing.draft_saved': {
    domain: 'writing',
    payloadKeys: ['wordCount', 'source', 'draftStage', 'submitted', 'inputMode', 'sceneId', 'stepNo'],
  },
  'writing.review_feedback_applied': {
    domain: 'writing',
    payloadKeys: ['issueCount', 'source', 'draftStage', 'sceneId', 'stepNo'],
  },
  'ai.session_asked': {
    domain: 'ai',
    payloadKeys: ['source', 'intent', 'skillId', 'skillVersion', 'hasContext'],
  },
  'ai.explanation_feedback': {
    domain: 'ai',
    payloadKeys: ['feedback', 'outcome', 'value', 'rating', 'skillId', 'skillVersion', 'messageId', 'source'],
  },
};

const CLIENT_EPISTEMIC_STATES: readonly EpistemicState[] = ['observed', 'self_reported', 'uncertain'];

const PRIVATE_KEYS: Record<string, true> = {
  strokes: true,
  stroke: true,
  inkstrokes: true,
  ink_points: true,
  inkpoints: true,
  points: true,
  pressure: true,
  rawink: true,
  raw_ink: true,
  stroke_points: true,
  strokepoints: true,
  handwriting: true,
  handwriting_image: true,
  image_base64: true,
  imagebase64: true,
  data_url: true,
  dataurl: true,
  raw_image: true,
  rawimage: true,
  file_content: true,
  filecontent: true,
  raw_strokes: true,
  rawstrokes: true,
  drafttext: true,
  draft_text: true,
  essaytext: true,
  essay_text: true,
  rawtext: true,
  raw_text: true,
  handwritingdata: true,
  handwriting_data: true,
  imagedata: true,
  image_data: true,
  filedata: true,
  file_data: true,
  attachments: true,
  attachment: true,
};

const LIVE_BRIEF_KEYS = [
  'firstChoice',
  'finalChoice',
  'selectedAnswer',
  'changeCount',
  'activeThinkSec',
  'activeThinkMs',
  'capped',
  'confidence',
  'preAnswerLookupWords',
  'maxHintLevel',
  'replayCount',
  'minRate',
  'subtitleBeforeReveal',
  'isCorrect',
  'firstAidType',
  'correctRate',
  'count',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stripPrivateKeys(value: unknown, depth = 0): unknown {
  if (depth > 6) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => stripPrivateKeys(entry, depth + 1)).filter((entry) => entry !== undefined);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (PRIVATE_KEYS[key.toLowerCase()]) continue;
      const cleaned = stripPrivateKeys(inner, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return undefined;
  return value;
}

/** Strict per-eventType business payload allowlist for client tracker uploads. */
function sanitizeClientPayload(eventType: string, payload: unknown): Record<string, unknown> {
  const policy = CLIENT_EVENT_POLICY[eventType];
  if (!policy) {
    throw new LearningEventValidationError(`CLIENT_EVENT_FORBIDDEN: ${eventType}`, 'CLIENT_EVENT_FORBIDDEN', 403);
  }
  if (!isPlainObject(payload)) return {};
  const out: Record<string, unknown> = {};
  for (const key of policy.payloadKeys) {
    const value = payload[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      out[key] = value.slice(0, 200);
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key] = value;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      if (key !== 'preAnswerLookupWords') continue;
      out[key] = value
        .filter((entry): entry is string => typeof entry === 'string')
        .slice(0, 20)
        .map((entry) => entry.slice(0, 80));
    }
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > LEARNING_EVENT_LIMITS.maxPayloadBytes) {
    throw new LearningEventValidationError('LEARNING_EVENT_PAYLOAD_TOO_LARGE');
  }
  return out;
}

/** Removes raw ink / image payload keys and enforces the <= 4KB aggregate payload limit (server sources). */
export function sanitizeLearningPayload(
  payload: unknown,
  limitBytes: number = LEARNING_EVENT_LIMITS.maxPayloadBytes,
): Record<string, unknown> {
  const cleaned = isPlainObject(payload) ? stripPrivateKeys(payload) : {};
  const object = isPlainObject(cleaned) ? cleaned : {};
  if (Buffer.byteLength(JSON.stringify(object), 'utf8') > limitBytes) {
    throw new LearningEventValidationError('LEARNING_EVENT_PAYLOAD_TOO_LARGE');
  }
  return object;
}

function cleanMetaString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

export function sanitizeRefs(raw: unknown): LearningEventRefs {
  if (!isPlainObject(raw)) return {};
  const out: LearningEventRefs = {};
  const max = LEARNING_EVENT_LIMITS.metaMaxLength;
  const pick = (key: keyof LearningEventRefs) => {
    const value = cleanMetaString(raw[key], max);
    if (value) out[key] = value;
  };
  pick('attemptId');
  pick('paperId');
  pick('materialId');
  pick('materialFingerprint');
  pick('itemId');
  pick('segmentId');
  pick('cueId');
  pick('workspaceId');
  pick('skillId');
  return out;
}

function sanitizeAssistanceContext(raw: unknown): AssistanceContext | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: AssistanceContext = {};
  if (typeof raw.hintLevelUsed === 'number' && Number.isFinite(raw.hintLevelUsed)) {
    out.hintLevelUsed = Math.max(0, Math.min(LEARNING_EVENT_LIMITS.maxAssistanceHints, Math.floor(raw.hintLevelUsed)));
  }
  if (typeof raw.lookedUpBeforeAnswer === 'boolean') out.lookedUpBeforeAnswer = raw.lookedUpBeforeAnswer;
  if (typeof raw.subtitleBeforeReveal === 'boolean') out.subtitleBeforeReveal = raw.subtitleBeforeReveal;
  if (typeof raw.aiAssisted === 'boolean') out.aiAssisted = raw.aiAssisted;
  if (typeof raw.examLocked === 'boolean') out.examLocked = raw.examLocked;
  return Object.keys(out).length > 0 ? out : undefined;
}

function assertDomain(value: unknown): LearningDomain {
  if (typeof value !== 'string' || !(LEARNING_DOMAINS as readonly string[]).includes(value)) {
    throw new LearningEventValidationError(`INVALID_LEARNING_DOMAIN: ${String(value)}`);
  }
  return value as LearningDomain;
}

function assertEpistemicState(value: unknown): EpistemicState {
  if (value === undefined || value === null || value === '') return 'observed';
  if (typeof value !== 'string' || !(EPISTEMIC_STATES as readonly string[]).includes(value)) {
    throw new LearningEventValidationError(`INVALID_EPISTEMIC_STATE: ${String(value)}`);
  }
  return value as EpistemicState;
}

function normalizeInput(
  input: RecordLearningEventInput,
  options: {
    mode: 'client' | 'server';
    serverNowMs: number;
    skewMs: number;
    forcedDeviceId?: string;
  },
): NormalizedEvent {
  const eventId = cleanMetaString(input.eventId, LEARNING_EVENT_LIMITS.eventIdMaxLength) ??
    `evt-${crypto.randomUUID()}`;
  const domain = assertDomain(input.domain);
  const eventType = cleanMetaString(input.eventType, LEARNING_EVENT_LIMITS.eventTypeMaxLength);
  if (!eventType) throw new LearningEventValidationError('MISSING_EVENT_TYPE');
  if (options.mode === 'client') {
    const policy = CLIENT_EVENT_POLICY[eventType];
    if (!policy || policy.domain !== domain) {
      throw new LearningEventValidationError(`CLIENT_EVENT_FORBIDDEN: ${domain}/${eventType}`, 'CLIENT_EVENT_FORBIDDEN', 403);
    }
    const state = input.epistemicState ?? 'observed';
    if (!CLIENT_EPISTEMIC_STATES.includes(state as EpistemicState)) {
      throw new LearningEventValidationError(`CLIENT_EPISTEMIC_FORBIDDEN: ${String(state)}`, 'CLIENT_EPISTEMIC_FORBIDDEN', 403);
    }
  }
  const deviceId = options.forcedDeviceId
    ? options.forcedDeviceId
    : cleanMetaString(input.deviceId, LEARNING_EVENT_LIMITS.deviceIdMaxLength) ?? 'server';
  const rawOccurredAt = input.occurredAtMs;
  if (rawOccurredAt !== undefined && (typeof rawOccurredAt !== 'number' || !Number.isFinite(rawOccurredAt) || rawOccurredAt < 0)) {
    throw new LearningEventValidationError('INVALID_OCCURRED_AT');
  }
  const occurredAtMs = Math.round((rawOccurredAt ?? options.serverNowMs) + options.skewMs);
  return {
    eventId,
    domain,
    eventType,
    epistemicState: assertEpistemicState(input.epistemicState),
    deviceId,
    clientSessionId: cleanMetaString(input.clientSessionId, LEARNING_EVENT_LIMITS.metaMaxLength) ?? null,
    correlationId: cleanMetaString(input.correlationId, LEARNING_EVENT_LIMITS.metaMaxLength) ?? null,
    occurredAtMs,
    receivedAtMs: options.serverNowMs,
    refs: sanitizeRefs(input.refs),
    payload:
      options.mode === 'client'
        ? sanitizeClientPayload(eventType, input.payload ?? {})
        : sanitizeLearningPayload(input.payload ?? {}),
    assistanceContext: sanitizeAssistanceContext(input.assistanceContext),
    supersedesEventId: cleanMetaString(input.supersedesEventId ?? undefined, LEARNING_EVENT_LIMITS.metaMaxLength) ?? null,
  };
}

function sourceKindFor(epistemicState: EpistemicState): string {
  switch (epistemicState) {
    case 'self_reported':
      return 'user_self_report';
    case 'inferred':
      return 'model_hypothesis';
    case 'retracted':
      return 'user_correction';
    default:
      return 'observed_fact';
  }
}

function materialFingerprintFor(refs: LearningEventRefs): string {
  return refs.materialFingerprint ?? refs.materialId ?? refs.paperId ?? '';
}

async function insertEvent(
  db: DbClient,
  userId: string,
  event: NormalizedEvent,
): Promise<boolean> {
  const receivedIso = new Date(event.receivedAtMs).toISOString();
  const occurredIso = new Date(event.occurredAtMs).toISOString();
  const payloadJson = JSON.stringify({
    ...event.payload,
    ...(event.assistanceContext && Object.keys(event.assistanceContext).length > 0
      ? { assistanceContext: event.assistanceContext }
      : {}),
  });
  const result = await db.execute(
    `INSERT INTO learning_events
      (event_id, user_id, attempt_id, material_fingerprint, skill_id, event_type, source_kind,
       supersedes_event_id, payload_json, created_at, schema_version, domain, device_id,
       paper_id, item_id, segment_id, cue_id, workspace_id, epistemic_state, occurred_at,
       received_at, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '2.0', $11, $12, $13, $14, $15,
             $16, $17, $18, $19, $20, $21)
     ON CONFLICT (event_id) DO NOTHING`,
    [
      event.eventId,
      userId,
      event.refs.attemptId ?? null,
      materialFingerprintFor(event.refs),
      event.refs.skillId ?? '',
      event.eventType,
      sourceKindFor(event.epistemicState),
      event.supersedesEventId,
      payloadJson,
      receivedIso,
      event.domain,
      event.deviceId,
      event.refs.paperId ?? null,
      event.refs.itemId ?? null,
      event.refs.segmentId ?? null,
      event.refs.cueId ?? null,
      event.refs.workspaceId ?? null,
      event.epistemicState,
      occurredIso,
      receivedIso,
      event.correlationId,
    ],
  );
  return result.rowCount > 0;
}

function toFocusItem(event: NormalizedEvent): RecentFocusItem {
  return {
    eventId: event.eventId,
    domain: event.domain,
    eventType: event.eventType,
    deviceId: event.deviceId,
    refs: event.refs,
    payload: event.payload,
    epistemicState: event.epistemicState,
    occurredAtMs: event.occurredAtMs,
    receivedAt: new Date(event.receivedAtMs).toISOString(),
  };
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (isPlainObject(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

async function applyStateEvents(db: DbClient, userId: string, events: NormalizedEvent[]): Promise<void> {
  if (events.length === 0) return;
  await db.execute(
    `INSERT INTO learner_current_state (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
    [userId],
  );
  const row = await db.queryOne<Record<string, unknown>>(
    `SELECT * FROM learner_current_state WHERE user_id = $1 FOR UPDATE`,
    [userId],
  );
  if (!row) return;

  const sorted = [...events].sort((a, b) => a.occurredAtMs - b.occurredAtMs || a.eventId.localeCompare(b.eventId));
  let ring = parseJsonArray(row.recent_focus_ring) as RecentFocusItem[];
  let brief = parseJsonObject(row.live_struggle_brief);
  let activeDevice = row.active_device_id ? String(row.active_device_id) : null;
  let activeAttempt: string | null = row.active_attempt_id ? String(row.active_attempt_id) : null;
  let activePaper: string | null = row.active_paper_id ? String(row.active_paper_id) : null;
  let activeItem: string | null = row.active_item_id ? String(row.active_item_id) : null;
  let activeSegment: string | null = row.active_segment_id ? String(row.active_segment_id) : null;
  let activeCue: string | null = row.active_cue_id ? String(row.active_cue_id) : null;
  let activeWorkspace: string | null = row.active_workspace_id ? String(row.active_workspace_id) : null;

  for (const event of sorted) {
    const item = toFocusItem(event);
    // Offline batches can arrive after a newer focus from another device.
    ring = [item, ...ring.filter((entry) => entry && entry.eventId !== item.eventId)]
      .sort((a, b) => b.occurredAtMs - a.occurredAtMs || b.eventId.localeCompare(a.eventId))
      .slice(0, LEARNING_EVENT_LIMITS.recentFocusRingSize);
    if (ring[0] !== item) continue;

    activeDevice = event.deviceId;
    activeAttempt = event.refs.attemptId ?? null;
    activePaper = event.refs.paperId ?? null;
    activeItem = event.refs.itemId ?? null;
    activeSegment = event.refs.segmentId ?? null;
    activeCue = event.refs.cueId ?? null;
    activeWorkspace = event.refs.workspaceId ?? null;

    const focusId = event.refs.itemId ?? event.refs.cueId ?? event.refs.workspaceId;
    if (focusId) {
      const targetKey = `${event.domain}:${focusId}`;
      if (brief.targetKey !== targetKey) {
        brief = {
          targetKey,
          domain: event.domain,
          itemId: event.refs.itemId ?? null,
          cueId: event.refs.cueId ?? null,
          workspaceId: event.refs.workspaceId ?? null,
          paperId: event.refs.paperId ?? null,
          segmentId: event.refs.segmentId ?? null,
          startedAtMs: event.occurredAtMs,
        };
      }
      for (const key of LIVE_BRIEF_KEYS) {
        if (event.payload[key] !== undefined) brief[key] = event.payload[key];
      }
      if (event.assistanceContext) {
        if (event.assistanceContext.hintLevelUsed !== undefined) {
          brief.hintLevelUsed = event.assistanceContext.hintLevelUsed;
          brief.maxHintLevel = Math.max(
            Number(brief.maxHintLevel ?? 0),
            event.assistanceContext.hintLevelUsed,
          );
        }
        if (event.assistanceContext.lookedUpBeforeAnswer !== undefined) {
          brief.lookedUpBeforeAnswer = event.assistanceContext.lookedUpBeforeAnswer;
        }
        if (event.assistanceContext.subtitleBeforeReveal !== undefined) {
          brief.subtitleBeforeReveal = event.assistanceContext.subtitleBeforeReveal;
        }
        if (event.assistanceContext.aiAssisted !== undefined) brief.aiAssisted = event.assistanceContext.aiAssisted;
        if (event.assistanceContext.examLocked !== undefined) brief.examLocked = event.assistanceContext.examLocked;
      }
      brief.eventType = event.eventType;
      brief.epistemicState = event.epistemicState;
      brief.updatedAtMs = event.occurredAtMs;
    }
  }

  await db.execute(
    `UPDATE learner_current_state
        SET active_device_id = $2,
            active_attempt_id = $3,
            active_paper_id = $4,
            active_item_id = $5,
            active_segment_id = $6,
            active_cue_id = $7,
            active_workspace_id = $8,
            recent_focus_ring = $9::jsonb,
            live_struggle_brief = $10::jsonb,
            updated_at = NOW()
      WHERE user_id = $1`,
    [
      userId,
      activeDevice,
      activeAttempt,
      activePaper,
      activeItem,
      activeSegment,
      activeCue,
      activeWorkspace,
      JSON.stringify(ring),
      JSON.stringify(brief),
    ],
  );
}

/**
 * Authoritative server-side recorder for Work/Skills/Runtime/Exam sources.
 * Safe to call with an already-open transaction client; idempotent on eventId.
 * Applies recent-focus state and recomputes that event's skill snapshot (if any).
 */
export async function recordLearningEvent(
  db: DbClient,
  userId: string,
  input: RecordLearningEventInput,
): Promise<RecordLearningEventResult> {
  if (!userId) throw new LearningEventValidationError('MISSING_USER_ID');
  const serverNowMs = Date.now();
  const event = normalizeInput(input, { mode: 'server', serverNowMs, skewMs: 0 });
  return await db.withTransaction(async (tx) => {
    const privacy = await tx.queryOne<{ recording_paused: boolean }>(
      `SELECT recording_paused FROM learner_current_state WHERE user_id = $1`,
      [userId],
    );
    if (privacy?.recording_paused) {
      return { eventId: event.eventId, duplicated: false, suppressed: true };
    }
    const inserted = await insertEvent(tx, userId, event);
    if (!inserted) return { eventId: event.eventId, duplicated: true };
    await applyStateEvents(tx, userId, [event]);
    if (event.refs.skillId && isSkillGradingEventType(event.eventType)) {
      await recomputeSkillSnapshot(tx, userId, 'CET4', event.refs.skillId);
    }
    return { eventId: event.eventId, duplicated: false };
  });
}

/**
 * Batch ingest for client offline queues (<= 30 events per call).
 * - Duplicate eventIds are treated as accepted (no duplicate row, no snapshot bump).
 * - recordingPaused discards writes and returns submitted ids so clients can clear queues.
 * - Stale client generation (< server generation) returns acceptedIds=[] for resync.
 * - Client analytics never modify authoritative skill_snapshots.
 */
export async function batchIngestEvents(
  db: DbClient,
  userId: string,
  rawEvents: RecordLearningEventInput[],
  options: BatchIngestOptions = {},
): Promise<BatchIngestResult> {
  if (!userId) throw new LearningEventValidationError('MISSING_USER_ID');
  if (
    typeof options.ownerUserId === 'string' &&
    options.ownerUserId.trim().length > 0 &&
    options.ownerUserId.trim() !== userId
  ) {
    throw new LearningEventValidationError(
      'CLIENT_OWNER_FORBIDDEN',
      'CLIENT_OWNER_FORBIDDEN',
      403,
    );
  }
  if (!Array.isArray(rawEvents) || rawEvents.length === 0) {
    throw new LearningEventValidationError('EMPTY_EVENT_BATCH');
  }
  if (rawEvents.length > LEARNING_EVENT_LIMITS.maxBatchEvents) {
    throw new LearningEventValidationError('TOO_MANY_EVENTS_IN_BATCH');
  }
  const serverNowMs = Date.now();
  let skewMs = 0;
  if (typeof options.clientNowMs === 'number' && Number.isFinite(options.clientNowMs)) {
    const diff = serverNowMs - options.clientNowMs;
    if (Math.abs(diff) > LEARNING_EVENT_LIMITS.clockSkewThresholdMs) skewMs = diff;
  }
  const forcedDeviceId = cleanMetaString(options.deviceId, LEARNING_EVENT_LIMITS.deviceIdMaxLength) ?? 'server';
  const normalized = rawEvents.map((input) =>
    normalizeInput(input, { mode: 'client', serverNowMs, skewMs, forcedDeviceId }),
  );
  const submittedIds = Array.from(new Set(normalized.map((event) => event.eventId)));

  return await db.withTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO learner_current_state (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
    const state = await tx.queryOne<{
      recording_paused: boolean;
      generation: number | string;
    }>(
      `SELECT recording_paused, generation FROM learner_current_state WHERE user_id = $1 FOR UPDATE`,
      [userId],
    );
    const recordingPaused = Boolean(state?.recording_paused);
    const generation = Number(state?.generation ?? 1);
    if (recordingPaused) {
      return { acceptedIds: submittedIds, recordingPaused, generation };
    }
    if (
      typeof options.generation === 'number' &&
      Number.isFinite(options.generation) &&
      options.generation < generation
    ) {
      return { acceptedIds: [], recordingPaused, generation };
    }

    const insertedEvents: NormalizedEvent[] = [];
    for (const event of normalized) {
      const inserted = await insertEvent(tx, userId, event);
      if (!inserted) continue;
      insertedEvents.push(event);
    }
    if (insertedEvents.length > 0) await applyStateEvents(tx, userId, insertedEvents);
    // Client analytics events never rewrite authoritative skill_snapshots.
    return { acceptedIds: submittedIds, recordingPaused, generation };
  });
}

export function rowToStoredEvent(row: Record<string, unknown>): StoredLearningEvent {
  const domain = normalizeRowDomain(row.domain, row.event_type);
  const refs = sanitizeRefs({
    attemptId: row.attempt_id,
    paperId: row.paper_id,
    materialFingerprint: row.material_fingerprint,
    itemId: row.item_id,
    segmentId: row.segment_id,
    cueId: row.cue_id,
    workspaceId: row.workspace_id,
    skillId: row.skill_id,
  });
  const payload = parseJsonObject(row.payload_json);
  const assistanceContext = sanitizeAssistanceContext(payload.assistanceContext);
  if (assistanceContext && 'assistanceContext' in payload) delete payload.assistanceContext;
  const occurredAtMs = toTimestampMs(row.occurred_at ?? row.created_at);
  const receivedIso = toIsoString(row.received_at ?? row.created_at);
  const epistemic = (EPISTEMIC_STATES as readonly string[]).includes(String(row.epistemic_state))
    ? (String(row.epistemic_state) as EpistemicState)
    : 'observed';
  return {
    schemaVersion: '2.0',
    eventId: String(row.event_id),
    domain,
    eventType: String(row.event_type),
    deviceId: String(row.device_id ?? 'legacy'),
    refs,
    payload,
    epistemicState: epistemic,
    occurredAtMs,
    receivedAt: receivedIso,
    ...(row.client_session_id ? { clientSessionId: String(row.client_session_id) } : {}),
    ...(row.correlation_id ? { correlationId: String(row.correlation_id) } : {}),
    ...(assistanceContext ? { assistanceContext } : {}),
  };
}

function normalizeRowDomain(rawDomain: unknown, rawEventType: unknown): LearningDomain {
  if (typeof rawDomain === 'string' && (LEARNING_DOMAINS as readonly string[]).includes(rawDomain)) {
    return rawDomain as LearningDomain;
  }
  const eventType = String(rawEventType ?? '');
  const prefix = eventType.split('.')[0];
  if ((LEARNING_DOMAINS as readonly string[]).includes(prefix)) return prefix as LearningDomain;
  if (eventType.includes('listening')) return 'listening';
  if (eventType.includes('writing')) return 'writing';
  if (eventType.includes('vocab')) return 'vocab';
  if (eventType.includes('exam')) return 'exam';
  return 'reading';
}

function toTimestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim()) return value;
  return new Date(0).toISOString();
}
