/**
 * Falling-into-R11 continuous learning tracker.
 *
 * Records deterministic, privacy-minimal learning events locally first (Dexie
 * `learningEventQueue`), aggregates noisy repeats / choice changes in memory,
 * computes effective thinking time (hidden tab + >45s idle excluded, 300s cap),
 * and batch-syncs to `/api/learning/events/batch` with idempotent event ids.
 */
import { apiRequest } from '../api/client';
import { localDb, type LocalLearningEventRecord } from '../db/localDb';
import { refreshAuthStatus } from './useAuthStatus';
import {
  LEARNING_EVENT_LIMITS,
  LEARNING_EVENT_TYPE,
  isEpistemicState,
  isLearningDomain,
  type AssistanceContext,
  type EpistemicState,
  type LearningDomain,
  type LearningEventBatchItem,
  type LearningEventBatchRequest,
  type LearningEventBatchResponse,
  type LearningEventRefs,
  type LearningStatePatchRequest,
  type LearningStateResponse,
} from '@shared/learning/events';

export type LearningRefsInput = Record<string, string | undefined>;

const IDLE_TIMEOUT_MS = 45_000;
const MAX_THINK_MS = 300_000;
const AGGREGATE_WINDOW_MS = 10_000;
const FLUSH_INTERVAL_MS = 15_000;
const BATCH_LIMIT = LEARNING_EVENT_LIMITS.maxBatchEvents;
const MAX_PAYLOAD_BYTES = LEARNING_EVENT_LIMITS.maxPayloadBytes;
const DEVICE_KEY = 'inkprep.learning.deviceId';
const OWNER_KEY = 'inkprep.learning.owner';
const META_KEY = 'inkprep.learning.meta';
const AI_SESSION_KEY = 'inkprep.ai.clientSessionId';
const ANONYMOUS_OWNER = 'anonymous';
const REF_KEYS: Array<keyof LearningEventRefs> = [
  'attemptId',
  'paperId',
  'materialId',
  'materialFingerprint',
  'itemId',
  'segmentId',
  'cueId',
  'workspaceId',
  'skillId',
];
const AGGREGATABLE_EVENT_TYPES = new Set<string>([
  LEARNING_EVENT_TYPE.listening.cueReplayed,
  LEARNING_EVENT_TYPE.reading.evidenceRevisited,
]);
// Privacy red line: never let raw ink strokes, screenshots or private content enter the event queue.
const FORBIDDEN_PAYLOAD_KEY =
  /^(stroke|strokes|stroke_points|strokepoints|raw_strokes|rawstrokes|ink|ink_strokes|inkstrokes|rawInk|raw_ink|inkPoints|inkBoxes|points|pressure|handwriting|handwriting_image|screenshot|screenshots|image|images|imageData|image_data|imageBase64|image_base64|base64|dataUrl|data_url|rawImage|raw_image|photo|pixels|file_content|fileContent|fileData|file_data|filedata|attachments|attachment|draftText|draft_text|essayText|essay_text|rawText|raw_text|handwritingData|handwriting_data)$/i;
// Mirror of the server CLIENT_EVENT_POLICY: authoritative exam/workspace/skill events are never
// accepted from client batches, and one forbidden event would reject the whole batch.
const CLIENT_TRACKABLE_EVENT_TYPES: Record<string, true> = {
  'reading.item_focused': true,
  'reading.choice_submitted': true,
  'reading.hint_used': true,
  'reading.vocab_looked_up': true,
  'reading.evidence_revisited': true,
  'reading.item_revised': true,
  'listening.item_focused': true,
  'listening.choice_submitted': true,
  'listening.hint_used': true,
  'listening.window_played': true,
  'listening.cue_replayed': true,
  'listening.subtitle_toggled': true,
  'listening.dictation_checked': true,
  'vocab.lookup': true,
  'vocab.saved': true,
  'vocab.unsaved': true,
  'vocab.reviewed': true,
  'writing.draft_saved': true,
  'writing.review_feedback_applied': true,
  'ai.session_asked': true,
  'ai.explanation_feedback': true,
};
const CLIENT_EPISTEMIC_STATES: readonly EpistemicState[] = ['observed', 'self_reported', 'uncertain'];

interface PendingChoiceState {
  key: string;
  domain: LearningDomain;
  refs: LearningEventRefs;
  accumulatedMs: number;
  runningSinceMs: number | null;
  hasChoice: boolean;
  firstChoice: string;
  lastChoice: string;
  changeCount: number;
  preAnswerLookupWords: string[];
  maxHintLevel: number;
  startedAtMs: number;
}

interface AggregateEntry {
  key: string;
  eventId: string;
  eventType: string;
  domain: LearningDomain;
  refs: LearningEventRefs;
  payload: Record<string, unknown>;
  count: number;
  epistemicState: EpistemicState;
  correlationId?: string;
  assistanceContext?: AssistanceContext;
  expiresAtMs: number;
  lastAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

const memoryQueue = new Map<string, LocalLearningEventRecord>();
const pendingItems = new Map<string, PendingChoiceState>();
const aggregates = new Map<string, AggregateEntry>();

let liteInitialized = false;
let queueLoaded = false;
let queueLoadPromise: Promise<void> | null = null;
let domListenersAttached = false;
let visibilityState: 'visible' | 'hidden' =
  typeof document !== 'undefined' && document.visibilityState === 'hidden' ? 'hidden' : 'visible';
let lastActivityMs = Date.now();
let activeKey: string | null = null;
let recordingPaused = false;
// Server learning state defaults to generation 1 (learner_current_state default).
let currentGeneration = 1;
let currentOwnerId = '';
// In real browsers nothing may upload until /api/auth/status confirms the account owner.
let ownerVerified = typeof window === 'undefined';
let ownerVerifyInFlight: Promise<boolean> | null = null;
let deviceIdMemory = '';
let clientSessionMemory = '';
let flushTimer: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
let flushing: Promise<void> | null = null;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function nowMs(): number {
  return Date.now();
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

/** Client-side UUIDv7 (48-bit unix-ms timestamp + random bits). */
export function createUuidV7(timestampMs = nowMs()): string {
  const bytes = randomBytes(16);
  let ts = Math.max(0, Math.floor(timestampMs));
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = ts % 256;
    ts = Math.floor(ts / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function readStorage(kind: 'local' | 'session', key: string): string {
  try {
    if (typeof window === 'undefined') return '';
    const storage = kind === 'local' ? window.localStorage : window.sessionStorage;
    return storage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStorage(kind: 'local' | 'session', key: string, value: string): void {
  try {
    if (typeof window === 'undefined') return;
    const storage = kind === 'local' ? window.localStorage : window.sessionStorage;
    storage.setItem(key, value);
  } catch {
    // Storage may be unavailable (private mode); in-memory ids still work.
  }
}

function getDeviceId(): string {
  if (deviceIdMemory) return deviceIdMemory;
  const stored = readStorage('local', DEVICE_KEY);
  if (stored) {
    deviceIdMemory = stored;
    return stored;
  }
  deviceIdMemory = `dev_${createUuidV7()}`;
  writeStorage('local', DEVICE_KEY, deviceIdMemory);
  return deviceIdMemory;
}

function getClientSessionId(): string {
  if (clientSessionMemory) return clientSessionMemory;
  const stored = readStorage('session', AI_SESSION_KEY);
  if (stored) {
    clientSessionMemory = stored;
    return stored;
  }
  clientSessionMemory = `tab_${createUuidV7()}`;
  writeStorage('session', AI_SESSION_KEY, clientSessionMemory);
  return clientSessionMemory;
}

function ownerKey(): string {
  return currentOwnerId || ANONYMOUS_OWNER;
}

function ownerMetaKey(owner: string): string {
  return `${META_KEY}:${owner}`;
}

function persistMeta(): void {
  if (currentOwnerId) writeStorage('local', OWNER_KEY, currentOwnerId);
  writeStorage(
    'local',
    ownerMetaKey(ownerKey()),
    JSON.stringify({
      recordingPaused,
      generation: currentGeneration,
    }),
  );
}

function loadOwnerMeta(owner: string): void {
  recordingPaused = false;
  currentGeneration = 1;
  const raw = readStorage('local', ownerMetaKey(owner || ANONYMOUS_OWNER));
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { recordingPaused?: unknown; generation?: unknown };
    if (parsed.recordingPaused === true) recordingPaused = true;
    if (typeof parsed.generation === 'number' && Number.isFinite(parsed.generation) && parsed.generation >= 1) {
      currentGeneration = Math.floor(parsed.generation);
    }
  } catch {
    // Corrupted cache: fall back to defaults; server state will refresh it.
  }
}

function loadStoredMeta(): void {
  const ownerRaw = readStorage('local', OWNER_KEY);
  if (ownerRaw.trim()) currentOwnerId = ownerRaw.trim();
  const raw = readStorage('local', META_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as {
        recordingPaused?: unknown;
        generation?: unknown;
        ownerUserId?: unknown;
      };
      if (!currentOwnerId && typeof parsed.ownerUserId === 'string' && parsed.ownerUserId.trim()) {
        currentOwnerId = parsed.ownerUserId.trim();
      }
      if (!readStorage('local', ownerMetaKey(currentOwnerId || ANONYMOUS_OWNER))) {
        if (parsed.recordingPaused === true) recordingPaused = true;
        if (
          typeof parsed.generation === 'number' &&
          Number.isFinite(parsed.generation) &&
          parsed.generation >= 1
        ) {
          currentGeneration = Math.floor(parsed.generation);
        }
        persistMeta();
      }
    } catch {
      // Corrupted legacy cache: defaults apply.
    }
  }
  loadOwnerMeta(currentOwnerId);
}

function sanitizeRefs(refs: LearningRefsInput | LearningEventRefs | undefined): LearningEventRefs {
  const out: LearningEventRefs = {};
  if (!refs) return out;
  for (const key of REF_KEYS) {
    const value = (refs as Record<string, unknown>)[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) out[key] = trimmed.slice(0, 160);
    }
  }
  return out;
}

function parseDomain(eventType: string): LearningDomain {
  const prefix = eventType.split('.')[0];
  return isLearningDomain(prefix) ? prefix : 'ai';
}

function itemKeyFor(domain: LearningDomain, refs: LearningEventRefs): string {
  const anchor =
    refs.itemId ??
    refs.cueId ??
    refs.segmentId ??
    refs.paperId ??
    refs.workspaceId ??
    refs.materialId ??
    'global';
  return `${domain}:${refs.attemptId ?? ''}:${anchor}`;
}

function trimPayloadValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.length > 512 ? `${value.slice(0, 512)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => trimPayloadValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      if (FORBIDDEN_PAYLOAD_KEY.test(key)) continue;
      const trimmed = trimPayloadValue(entry, depth + 1);
      if (trimmed !== undefined) out[key.slice(0, 80)] = trimmed;
    }
    return out;
  }
  return undefined;
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length;
}

function sanitizePayload(payload: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!payload) return {};
  const trimmed = trimPayloadValue(payload, 0);
  const obj = trimmed && typeof trimmed === 'object' && !Array.isArray(trimmed)
    ? (trimmed as Record<string, unknown>)
    : {};
  let json = '';
  try {
    json = JSON.stringify(obj);
  } catch {
    return {};
  }
  if (byteLength(json) > MAX_PAYLOAD_BYTES) {
    return { truncated: true, keys: Object.keys(obj).slice(0, 12) };
  }
  return obj;
}

function extractAssistanceContext(payload: Record<string, unknown>): AssistanceContext | undefined {
  const raw = payload.assistanceContext;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: AssistanceContext = {};
  if (typeof src.hintLevelUsed === 'number' && Number.isFinite(src.hintLevelUsed)) {
    out.hintLevelUsed = Math.max(0, Math.min(LEARNING_EVENT_LIMITS.maxAssistanceHints, Math.floor(src.hintLevelUsed)));
  }
  if (typeof src.lookedUpBeforeAnswer === 'boolean') out.lookedUpBeforeAnswer = src.lookedUpBeforeAnswer;
  if (typeof src.subtitleBeforeReveal === 'boolean') out.subtitleBeforeReveal = src.subtitleBeforeReveal;
  if (typeof src.aiAssisted === 'boolean') out.aiAssisted = src.aiAssisted;
  if (typeof src.examLocked === 'boolean') out.examLocked = src.examLocked;
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------------------
// Queue persistence (Dexie + in-memory fallback)
// ---------------------------------------------------------------------------

async function ensureQueueLoaded(): Promise<void> {
  if (queueLoaded) return;
  if (queueLoadPromise) return queueLoadPromise;
  queueLoadPromise = (async () => {
    if (hasIndexedDb()) {
      try {
        const owner = ownerKey();
        const rows = await localDb.learningEventQueue.toArray();
        const staleIds: string[] = [];
        const upgraded: LocalLearningEventRecord[] = [];
        for (const row of rows) {
          const legacyOwner = typeof row.ownerUserId === 'string' && row.ownerUserId ? row.ownerUserId : owner;
          if (legacyOwner !== owner) continue; // belongs to another account: never load or upload here
          const rowGeneration =
            typeof row.generation === 'number' && Number.isFinite(row.generation)
              ? row.generation
              : currentGeneration;
          if (rowGeneration !== currentGeneration) {
            staleIds.push(row.eventId);
            continue;
          }
          const normalized: LocalLearningEventRecord = {
            ...row,
            ownerUserId: owner,
            generation: rowGeneration,
          };
          if (normalized.ownerUserId !== row.ownerUserId || normalized.generation !== row.generation) {
            upgraded.push(normalized);
          }
          if (!memoryQueue.has(normalized.eventId)) memoryQueue.set(normalized.eventId, normalized);
        }
        if (staleIds.length) await localDb.learningEventQueue.bulkDelete(staleIds);
        if (upgraded.length) await localDb.learningEventQueue.bulkPut(upgraded);
      } catch {
        // IndexedDB unavailable/corrupt: keep working from the memory queue.
      }
    }
    queueLoaded = true;
  })();
  try {
    await queueLoadPromise;
  } finally {
    queueLoadPromise = null;
  }
}

function persistQueueRecord(record: LocalLearningEventRecord): void {
  if (!hasIndexedDb()) return;
  void localDb.learningEventQueue.put(record).catch(() => {
    // Local persistence is best-effort; the memory queue keeps the event for this session.
  });
}

function deletePersistedQueueIds(ids: string[]): void {
  if (!hasIndexedDb() || !ids.length) return;
  void localDb.learningEventQueue.bulkDelete(ids).catch(() => {});
}

async function clearPersistedQueueForOwner(): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    const owner = ownerKey();
    const rows = await localDb.learningEventQueue.toArray();
    const ids = rows
      .filter((row) => {
        const rowOwner = typeof row.ownerUserId === 'string' && row.ownerUserId ? row.ownerUserId : owner;
        return rowOwner === owner;
      })
      .map((row) => row.eventId);
    if (ids.length) await localDb.learningEventQueue.bulkDelete(ids);
  } catch {
    // ignore
  }
}

/** Drops in-memory records that belong to another account or an obsolete generation. */
function pruneMemoryQueueForScope(): void {
  if (!memoryQueue.size) return;
  const owner = ownerKey();
  const staleIds: string[] = [];
  for (const [eventId, record] of memoryQueue) {
    const recordOwner = record.ownerUserId || ANONYMOUS_OWNER;
    if (recordOwner !== owner) {
      memoryQueue.delete(eventId);
      continue;
    }
    if (record.generation !== currentGeneration) {
      memoryQueue.delete(eventId);
      staleIds.push(eventId);
    }
  }
  if (staleIds.length) deletePersistedQueueIds(staleIds);
}

async function adoptAnonymousQueue(newOwner: string): Promise<void> {
  for (const record of memoryQueue.values()) {
    if (!record.ownerUserId || record.ownerUserId === ANONYMOUS_OWNER) {
      record.ownerUserId = newOwner;
      persistQueueRecord(record);
    }
  }
  if (!hasIndexedDb()) return;
  try {
    const rows = await localDb.learningEventQueue.toArray();
    const adopted = rows
      .filter((row) => !row.ownerUserId || row.ownerUserId === ANONYMOUS_OWNER)
      .map((row) => ({ ...row, ownerUserId: newOwner }));
    if (adopted.length) await localDb.learningEventQueue.bulkPut(adopted);
  } catch {
    // Best-effort adoption of events recorded before auth resolved.
  }
}

async function refreshVerifiedOwner(): Promise<boolean> {
  ownerVerified = false;
  try {
    const auth = await refreshAuthStatus();
    const ownerUserId = auth?.authenticated && typeof auth.userId === 'string' ? auth.userId.trim() : '';
    if (!ownerUserId) return false;
    await setLearningOwner(ownerUserId);
    ownerVerified = true;
    return true;
  } catch {
    return false;
  }
}

async function requestOwnerVerification(): Promise<boolean> {
  if (ownerVerifyInFlight) return ownerVerifyInFlight;
  ownerVerifyInFlight = refreshVerifiedOwner().finally(() => {
    ownerVerifyInFlight = null;
  });
  const verified = await ownerVerifyInFlight;
  if (verified && !recordingPaused) void flushLearningEvents();
  return verified;
}

async function setLearningOwner(nextOwner: string): Promise<void> {
  const normalized = nextOwner.trim();
  if (!normalized) return;
  initLite();
  if (currentOwnerId && currentOwnerId !== normalized) {
    ownerVerified = false;
    // Account switch: persist current account's pending events under the old owner, then isolate.
    if (hasIndexedDb() && memoryQueue.size > 0) {
      try {
        await localDb.learningEventQueue.bulkPut([...memoryQueue.values()]);
      } catch {
        // ignore
      }
    }
    dropAllTrackingState();
    memoryQueue.clear();
    queueLoaded = false;
    queueLoadPromise = null;
    clearRetry();
    currentOwnerId = normalized;
    loadOwnerMeta(normalized);
    persistMeta();
    await ensureQueueLoaded();
    return;
  }
  if (!currentOwnerId || currentOwnerId === ANONYMOUS_OWNER) {
    currentOwnerId = normalized;
    if (!readStorage('local', ownerMetaKey(normalized))) loadOwnerMeta(normalized);
    await adoptAnonymousQueue(normalized);
    persistMeta();
    return;
  }
  currentOwnerId = normalized;
}

// ---------------------------------------------------------------------------
// Effective thinking-time tracking
// ---------------------------------------------------------------------------

function settleActive(now: number): void {
  if (!activeKey) return;
  const state = pendingItems.get(activeKey);
  if (!state || state.runningSinceMs === null) return;
  const end = Math.min(now, lastActivityMs + IDLE_TIMEOUT_MS);
  if (end > state.runningSinceMs) state.accumulatedMs += end - state.runningSinceMs;
  state.runningSinceMs = null;
}

function effectiveThinkMs(state: PendingChoiceState, now: number): { ms: number; capped: boolean } {
  let total = state.accumulatedMs;
  if (state.runningSinceMs !== null && visibilityState === 'visible') {
    const end = Math.min(now, lastActivityMs + IDLE_TIMEOUT_MS);
    if (end > state.runningSinceMs) total += end - state.runningSinceMs;
  }
  const capped = total >= MAX_THINK_MS;
  return { ms: Math.max(0, Math.min(MAX_THINK_MS, Math.round(total))), capped };
}

function markActivity(): void {
  if (recordingPaused) return;
  const now = nowMs();
  if (visibilityState !== 'visible') {
    lastActivityMs = now;
    return;
  }
  if (activeKey) {
    const state = pendingItems.get(activeKey);
    if (state && state.runningSinceMs !== null) {
      const end = Math.min(now, lastActivityMs + IDLE_TIMEOUT_MS);
      if (end > state.runningSinceMs) state.accumulatedMs += end - state.runningSinceMs;
      state.runningSinceMs = now;
    }
  }
  lastActivityMs = now;
}

function resumeActiveTimer(now: number): void {
  if (!activeKey || recordingPaused || visibilityState !== 'visible') return;
  const state = pendingItems.get(activeKey);
  if (state) state.runningSinceMs = now;
}

function createPendingState(
  key: string,
  domain: LearningDomain,
  refs: LearningEventRefs,
  now: number,
): PendingChoiceState {
  return {
    key,
    domain,
    refs,
    accumulatedMs: 0,
    runningSinceMs: visibilityState === 'visible' ? now : null,
    hasChoice: false,
    firstChoice: '',
    lastChoice: '',
    changeCount: 0,
    preAnswerLookupWords: [],
    maxHintLevel: 0,
    startedAtMs: now,
  };
}

function mergeRefs(target: LearningEventRefs, next: LearningEventRefs): void {
  for (const key of REF_KEYS) {
    if (next[key]) target[key] = next[key];
  }
}

function buildChoicePayload(
  state: PendingChoiceState,
  extra: Record<string, unknown>,
  now: number,
): { payload: Record<string, unknown>; assistanceContext: AssistanceContext } {
  const think = effectiveThinkMs(state, now);
  const payload: Record<string, unknown> = {
    ...extra,
    firstChoice: state.firstChoice,
    finalChoice: state.lastChoice,
    lastChoice: state.lastChoice,
    changeCount: state.changeCount,
    activeThinkSec: Math.round(think.ms / 1000),
    capped: think.capped,
    preAnswerLookupWords: [...state.preAnswerLookupWords],
    maxHintLevel: state.maxHintLevel,
  };
  if (typeof payload.activeThinkMs !== 'number' && typeof payload.activeThinkSec === 'number') {
    payload.activeThinkMs = think.ms;
  }
  const assistanceContext: AssistanceContext = {
    hintLevelUsed: state.maxHintLevel,
    lookedUpBeforeAnswer: state.preAnswerLookupWords.length > 0,
    aiAssisted: false,
    examLocked: false,
  };
  return { payload, assistanceContext };
}

// ---------------------------------------------------------------------------
// Event enqueue / aggregation
// ---------------------------------------------------------------------------

function enqueueEvent(
  eventType: string,
  domain: LearningDomain,
  refs: LearningEventRefs,
  payload: Record<string, unknown>,
  options: {
    epistemicState?: EpistemicState;
    correlationId?: string;
    assistanceContext?: AssistanceContext;
    eventId?: string;
    occurredAtMs?: number;
    rawPayload?: Record<string, unknown>;
  } = {},
): void {
  const now = options.occurredAtMs ?? nowMs();
  const cleanPayload = sanitizePayload(payload);
  const record: LocalLearningEventRecord = {
    eventId: options.eventId ?? createUuidV7(now),
    schemaVersion: '2.0',
    deviceId: getDeviceId(),
    clientSessionId: getClientSessionId(),
    domain,
    eventType,
    epistemicState: options.epistemicState ?? 'observed',
    occurredAtMs: now,
    refs,
    payload: cleanPayload,
    queuedAtMs: now,
    ownerUserId: ownerKey(),
    generation: currentGeneration,
  };
  if (options.correlationId) record.correlationId = options.correlationId;
  if (options.assistanceContext && Object.keys(options.assistanceContext).length) {
    record.assistanceContext = options.assistanceContext;
  }
  memoryQueue.set(record.eventId, record);
  persistQueueRecord(record);
  ensureFlushTimer();
}

function aggregateEvent(
  eventType: string,
  domain: LearningDomain,
  refs: LearningEventRefs,
  payload: Record<string, unknown>,
  options: {
    epistemicState: EpistemicState;
    correlationId?: string;
    assistanceContext?: AssistanceContext;
  },
): void {
  const now = nowMs();
  const cueId = refs.cueId ?? (typeof payload.cueId === 'string' ? payload.cueId : '');
  const key = `${eventType}|${refs.itemId ?? ''}|${refs.segmentId ?? ''}|${cueId}`;
  const incomingCountRaw = Number(payload.count);
  const incomingCount = Number.isFinite(incomingCountRaw) && incomingCountRaw > 0 ? Math.floor(incomingCountRaw) : 1;
  const existing = aggregates.get(key);
  if (existing && now < existing.expiresAtMs) {
    existing.count += incomingCount;
    existing.lastAtMs = now;
    const merged: Record<string, unknown> = { ...existing.payload, ...payload };
    if (typeof existing.payload.minRate === 'number' || typeof payload.minRate === 'number') {
      const rates = [existing.payload.minRate, payload.minRate].filter(
        (value): value is number => typeof value === 'number' && Number.isFinite(value),
      );
      if (rates.length) merged.minRate = Math.min(...rates);
    }
    if (existing.payload.usedMinusHalf === true || payload.usedMinusHalf === true) {
      merged.usedMinusHalf = true;
    }
    merged.count = existing.count;
    existing.payload = merged;
    if (!existing.correlationId && options.correlationId) existing.correlationId = options.correlationId;
    return;
  }
  if (existing) flushAggregate(key);
  const entry: AggregateEntry = {
    key,
    eventId: createUuidV7(now),
    eventType,
    domain,
    refs,
    payload: { ...payload, count: incomingCount },
    count: incomingCount,
    epistemicState: options.epistemicState,
    correlationId: options.correlationId,
    assistanceContext: options.assistanceContext,
    expiresAtMs: now + AGGREGATE_WINDOW_MS,
    lastAtMs: now,
    timer: null,
  };
  entry.timer = setTimeout(() => {
    flushAggregate(key);
  }, AGGREGATE_WINDOW_MS);
  unrefTimer(entry.timer);
  aggregates.set(key, entry);
}

function flushAggregate(key: string): void {
  const entry = aggregates.get(key);
  if (!entry) return;
  aggregates.delete(key);
  clearTimeout(entry.timer ?? undefined);
  if (recordingPaused) return;
  enqueueEvent(
    entry.eventType,
    entry.domain,
    entry.refs,
    { ...entry.payload, count: entry.count },
    {
      epistemicState: entry.epistemicState,
      correlationId: entry.correlationId,
      assistanceContext: entry.assistanceContext,
      eventId: entry.eventId,
      occurredAtMs: entry.lastAtMs,
    },
  );
}

function drainAggregates(): void {
  for (const key of [...aggregates.keys()]) flushAggregate(key);
}

// ---------------------------------------------------------------------------
// Choice aggregation
// ---------------------------------------------------------------------------

function finalizePendingChoice(
  state: PendingChoiceState,
  now: number,
  extraPayload: Record<string, unknown> = {},
  options: { explicit?: boolean; epistemicState?: EpistemicState; correlationId?: string; assistanceContext?: AssistanceContext } = {},
): void {
  if (!state.hasChoice) return;
  const { payload, assistanceContext } = buildChoicePayload(state, extraPayload, now);
  enqueueEvent(
    `${state.domain}.choice_submitted`,
    state.domain,
    state.refs,
    payload,
    {
      epistemicState: options.epistemicState,
      correlationId: options.correlationId,
      assistanceContext: { ...assistanceContext, ...(options.assistanceContext ?? {}) },
    },
  );
}

function finalizePreviousActive(now: number): void {
  if (!activeKey) return;
  const previous = pendingItems.get(activeKey);
  activeKey = null;
  if (!previous) return;
  pendingItems.delete(previous.key);
  if (previous.hasChoice) {
    finalizePendingChoice(previous, now, { auto: 'item_switch' });
  }
}

function focusItem(domain: LearningDomain, refs: LearningEventRefs, now: number): void {
  const key = itemKeyFor(domain, refs);
  if (activeKey && activeKey !== key) finalizePreviousActive(now);
  let state = pendingItems.get(key);
  if (!state) {
    state = createPendingState(key, domain, refs, now);
    pendingItems.set(key, state);
  } else {
    mergeRefs(state.refs, refs);
    if (state.runningSinceMs === null && visibilityState === 'visible') state.runningSinceMs = now;
  }
  activeKey = key;
  lastActivityMs = now;
}

function recordChoice(domain: LearningDomain, refsInput: LearningRefsInput, choice: string): void {
  initLite();
  if (recordingPaused || typeof choice !== 'string' || !choice.trim()) return;
  const now = nowMs();
  const refs = sanitizeRefs(refsInput);
  const key = itemKeyFor(domain, refs);
  if (activeKey && activeKey !== key) finalizePreviousActive(now);
  let state = pendingItems.get(key);
  if (!state) {
    state = createPendingState(key, domain, refs, now);
    pendingItems.set(key, state);
  } else {
    mergeRefs(state.refs, refs);
    if (activeKey !== key) {
      state.runningSinceMs = visibilityState === 'visible' ? now : null;
    }
  }
  activeKey = key;
  const next = choice.trim();
  if (!state.hasChoice) {
    state.hasChoice = true;
    state.firstChoice = next;
    state.lastChoice = next;
    state.changeCount = 0;
  } else if (state.lastChoice !== next) {
    state.lastChoice = next;
    state.changeCount += 1;
  }
  markActivity();
}

// ---------------------------------------------------------------------------
// Public tracking API
// ---------------------------------------------------------------------------

function extractPayloadOptions(raw: Record<string, unknown>): {
  payload: Record<string, unknown>;
  epistemicState?: EpistemicState;
  assistanceContext?: AssistanceContext;
} {
  const payload = { ...raw };
  let epistemicState: EpistemicState | undefined;
  if (
    isEpistemicState(payload.epistemicState) &&
    CLIENT_EPISTEMIC_STATES.includes(payload.epistemicState)
  ) {
    epistemicState = payload.epistemicState;
  }
  delete payload.epistemicState;
  const assistanceContext = extractAssistanceContext(payload);
  if ('assistanceContext' in payload) delete payload.assistanceContext;
  return { payload, epistemicState, assistanceContext };
}

export function trackChoice(
  domain: 'reading' | 'listening',
  refs: Record<string, string | undefined>,
  choice: string,
): void {
  recordChoice(domain, refs, choice);
}

export function trackLearning(
  eventType: string,
  refs: Record<string, string | undefined>,
  payload?: Record<string, unknown>,
): void {
  initLite();
  if (recordingPaused || typeof eventType !== 'string' || !eventType.trim()) return;
  if (!CLIENT_TRACKABLE_EVENT_TYPES[eventType]) return;
  const domain = parseDomain(eventType);
  const cleanRefs = sanitizeRefs(refs);
  const correlationId =
    typeof refs?.correlationId === 'string' && refs.correlationId.trim()
      ? refs.correlationId.trim().slice(0, 160)
      : undefined;
  const now = nowMs();
  const extracted = extractPayloadOptions(payload ?? {});
  const rawPayload = extracted.payload;
  const epistemicState = extracted.epistemicState;
  const explicitAssistance = extracted.assistanceContext;

  // Item focus: switch effective timer and auto-finalize the prior item's choice.
  if (
    eventType === LEARNING_EVENT_TYPE.reading.itemFocused ||
    eventType === LEARNING_EVENT_TYPE.listening.itemFocused ||
    eventType === 'listening.item_focused'
  ) {
    focusItem(domain, cleanRefs, now);
    enqueueEvent(eventType, domain, cleanRefs, rawPayload, {
      epistemicState,
      correlationId,
      assistanceContext: explicitAssistance,
    });
    return;
  }

  // Choice submission: merge with accumulated first/last/change/effective-time.
  if (eventType.endsWith('.choice_submitted')) {
    const key = itemKeyFor(domain, cleanRefs);
    const state = pendingItems.get(key);
    if (state && state.hasChoice) {
      mergeRefs(state.refs, cleanRefs);
      if (typeof rawPayload.choice === 'string' && rawPayload.choice.trim()) {
        const next = rawPayload.choice.trim();
        if (next !== state.lastChoice) {
          state.lastChoice = next;
          state.changeCount += 1;
        }
      }
      pendingItems.delete(key);
      if (activeKey === key) activeKey = null;
      finalizePendingChoice(state, now, rawPayload, {
        explicit: true,
        epistemicState,
        correlationId,
        assistanceContext: explicitAssistance,
      });
      return;
    }
    // No in-memory selection tracked (e.g. page reload): accept payload fields defensively.
    const pendingForItem = pendingItems.get(key);
    if (pendingForItem) {
      pendingItems.delete(key);
      if (activeKey === key) activeKey = null;
    }
    const choice =
      typeof rawPayload.choice === 'string'
        ? rawPayload.choice
        : typeof rawPayload.finalChoice === 'string'
          ? rawPayload.finalChoice
          : typeof rawPayload.selected === 'string'
            ? rawPayload.selected
            : undefined;
    const enriched: Record<string, unknown> = { ...rawPayload };
    const firstChoice = typeof enriched.firstChoice === 'string' ? enriched.firstChoice : choice;
    const finalChoice = typeof enriched.finalChoice === 'string' ? enriched.finalChoice : choice;
    if (firstChoice) enriched.firstChoice = firstChoice;
    if (finalChoice) {
      enriched.finalChoice = finalChoice;
      if (typeof enriched.lastChoice !== 'string') enriched.lastChoice = finalChoice;
    }
    if (typeof enriched.changeCount !== 'number' && firstChoice) {
      enriched.changeCount = Number(firstChoice !== finalChoice ? 1 : 0);
    }
    if (typeof enriched.activeThinkSec !== 'number' && typeof enriched.activeThinkMs === 'number') {
      enriched.activeThinkSec = Math.round(Number(enriched.activeThinkMs) / 1000);
    }
    if (typeof enriched.capped !== 'boolean') enriched.capped = false;
    const assistance = explicitAssistance ?? {};
    if (!('hintLevelUsed' in assistance)) {
      const hint = Number(enriched.maxHintLevel ?? 0);
      if (Number.isFinite(hint) && hint > 0) assistance.hintLevelUsed = hint;
    }
    if (!('lookedUpBeforeAnswer' in assistance) && Array.isArray(enriched.preAnswerLookupWords)) {
      assistance.lookedUpBeforeAnswer = enriched.preAnswerLookupWords.length > 0;
    }
    enqueueEvent(eventType, domain, cleanRefs, enriched, {
      epistemicState,
      correlationId,
      assistanceContext: explicitAssistance ?? (Object.keys(assistance).length ? assistance : undefined),
    });
    return;
  }

  // Pre-answer vocabulary lookups affect assistance context of the active item.
  if (eventType === LEARNING_EVENT_TYPE.reading.vocabLookedUp) {
    const key = itemKeyFor(domain, cleanRefs);
    const state = pendingItems.get(key);
    const word = String(rawPayload.word ?? rawPayload.lemma ?? '').trim();
    let lookedUpBeforeAnswer: boolean | undefined;
    if (word) {
      const timing = String(rawPayload.timing ?? '');
      const beforeAnswer = timing === 'before_answer' || (state ? !state.hasChoice : false);
      if (beforeAnswer) lookedUpBeforeAnswer = true;
      if (state && beforeAnswer && !state.preAnswerLookupWords.includes(word)) {
        state.preAnswerLookupWords.push(word);
        if (state.preAnswerLookupWords.length > 50) state.preAnswerLookupWords.shift();
      }
    }
    enqueueEvent(eventType, domain, cleanRefs, rawPayload, {
      epistemicState,
      correlationId,
      assistanceContext:
        lookedUpBeforeAnswer !== undefined
          ? { ...(explicitAssistance ?? {}), lookedUpBeforeAnswer }
          : explicitAssistance,
    });
    return;
  }

  if (eventType === LEARNING_EVENT_TYPE.reading.hintUsed || eventType === 'listening.hint_used') {
    const key = itemKeyFor(domain, cleanRefs);
    const state = pendingItems.get(key);
    const levelRaw = Number(rawPayload.level ?? rawPayload.hintLevel ?? 1);
    const level = Number.isFinite(levelRaw) ? Math.max(1, Math.floor(levelRaw)) : 1;
    if (state) state.maxHintLevel = Math.max(state.maxHintLevel, level);
    enqueueEvent(eventType, domain, cleanRefs, rawPayload, {
      epistemicState,
      correlationId,
      assistanceContext: {
        ...(explicitAssistance ?? {}),
        hintLevelUsed: Math.max(explicitAssistance?.hintLevelUsed ?? 0, level),
      },
    });
    return;
  }

  if (eventType === LEARNING_EVENT_TYPE.listening.subtitleToggled) {
    const beforeReveal =
      typeof rawPayload.beforeReveal === 'boolean'
        ? rawPayload.beforeReveal
        : typeof explicitAssistance?.subtitleBeforeReveal === 'boolean'
          ? explicitAssistance.subtitleBeforeReveal
          : undefined;
    enqueueEvent(eventType, domain, cleanRefs, rawPayload, {
      epistemicState,
      correlationId,
      assistanceContext:
        beforeReveal !== undefined
          ? { ...(explicitAssistance ?? {}), subtitleBeforeReveal: beforeReveal }
          : explicitAssistance,
    });
    return;
  }

  // Aggregatable noisy events (repeated cue loops / evidence revisits) merge within 10s.
  if (AGGREGATABLE_EVENT_TYPES.has(eventType)) {
    let payloadForAggregate = rawPayload;
    let refsForAggregate = cleanRefs;
    if (
      eventType === LEARNING_EVENT_TYPE.listening.cueReplayed &&
      !refsForAggregate.cueId &&
      typeof payloadForAggregate.cueId === 'string' &&
      payloadForAggregate.cueId.trim()
    ) {
      refsForAggregate = { ...refsForAggregate, cueId: payloadForAggregate.cueId.trim() };
    }
    if (
      eventType === LEARNING_EVENT_TYPE.listening.cueReplayed &&
      typeof payloadForAggregate.cueId !== 'string' &&
      refsForAggregate.cueId
    ) {
      payloadForAggregate = { ...payloadForAggregate, cueId: refsForAggregate.cueId };
    }
    aggregateEvent(eventType, domain, refsForAggregate, payloadForAggregate, {
      epistemicState: epistemicState ?? 'observed',
      correlationId,
      assistanceContext: explicitAssistance,
    });
    return;
  }

  enqueueEvent(eventType, domain, cleanRefs, rawPayload, {
    epistemicState,
    correlationId,
    assistanceContext: explicitAssistance,
  });
}

// ---------------------------------------------------------------------------
// Flush / batching / privacy state API
// ---------------------------------------------------------------------------

function unrefTimer(timer: unknown): void {
  if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }
}

function ensureFlushTimer(): void {
  if (flushTimer !== null) return;
  flushTimer = setInterval(() => {
    if (recordingPaused) return;
    if (memoryQueue.size > 0 || aggregates.size > 0) void flushLearningEvents();
  }, FLUSH_INTERVAL_MS);
  unrefTimer(flushTimer);
}

function scheduleRetry(): void {
  if (recordingPaused || retryTimer !== null) return;
  retryAttempt += 1;
  const delayMs = Math.min(60_000, 1000 * 2 ** Math.min(retryAttempt - 1, 6));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!recordingPaused) void flushLearningEvents();
  }, delayMs);
  unrefTimer(retryTimer);
}

function clearRetry(): void {
  retryAttempt = 0;
  clearTimeout(retryTimer ?? undefined);
  retryTimer = null;
}

function toBatchItem(record: LocalLearningEventRecord): LearningEventBatchItem {
  const item: LearningEventBatchItem = {
    schemaVersion: '2.0',
    eventId: record.eventId,
    deviceId: record.deviceId,
    clientSessionId: record.clientSessionId,
    correlationId: record.correlationId,
    domain: record.domain,
    eventType: record.eventType,
    epistemicState: record.epistemicState,
    occurredAtMs: record.occurredAtMs,
    refs: record.refs,
    payload: record.payload,
  };
  if (record.assistanceContext) item.assistanceContext = record.assistanceContext;
  return item;
}

function removeQueueIds(ids: string[]): void {
  if (!ids.length) return;
  for (const id of ids) memoryQueue.delete(id);
  deletePersistedQueueIds(ids);
}

async function clearLocalLearningQueue(): Promise<void> {
  memoryQueue.clear();
  await clearPersistedQueueForOwner();
}

function dropAllTrackingState(): void {
  for (const entry of aggregates.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer);
  }
  aggregates.clear();
  pendingItems.clear();
  activeKey = null;
}

function applyRemoteMeta(recordingPausedNext: unknown, generationNext: unknown): void {
  if (typeof generationNext === 'number' && Number.isFinite(generationNext) && generationNext >= 0) {
    currentGeneration = Math.floor(generationNext);
  }
  if (typeof recordingPausedNext === 'boolean') recordingPaused = recordingPausedNext;
  if (recordingPaused) {
    dropAllTrackingState();
    clearRetry();
  }
  // Records created under an older generation/account must never upload after a scope change.
  pruneMemoryQueueForScope();
  persistMeta();
}

async function syncStaleGeneration(serverGeneration: number): Promise<void> {
  if (serverGeneration > currentGeneration) {
    await clearLocalLearningQueue();
    dropAllTrackingState();
    currentGeneration = serverGeneration;
    persistMeta();
  }
  try {
    await fetchLearningState();
  } catch {
    // Next state refresh or batch attempt will retry.
  }
}

type BatchSendResult = 'ok' | 'stale' | 'fail';

async function sendBatch(batch: LocalLearningEventRecord[], keepalive: boolean): Promise<BatchSendResult> {
  const sentGeneration = currentGeneration;
  const body: LearningEventBatchRequest & { ownerUserId: string } = {
    clientNowMs: nowMs(),
    generation: sentGeneration,
    ownerUserId: currentOwnerId || ANONYMOUS_OWNER,
    events: batch.map(toBatchItem),
  };
  try {
    const res = await apiRequest<LearningEventBatchResponse>('/api/learning/events/batch', {
      method: 'POST',
      body: JSON.stringify(body),
      keepalive,
    });
    if (typeof res?.generation === 'number' && res.generation > sentGeneration) {
      await syncStaleGeneration(res.generation);
      return 'stale';
    }
    if (typeof res?.recordingPaused === 'boolean') recordingPaused = res.recordingPaused;
    if (recordingPaused) dropAllTrackingState();
    const accepted = Array.isArray(res?.acceptedIds)
      ? res.acceptedIds.filter((id): id is string => typeof id === 'string')
      : [];
    if (accepted.length === 0) return 'fail';
    removeQueueIds(accepted);
    if (typeof res?.generation === 'number' && Number.isFinite(res.generation) && res.generation >= 0) {
      currentGeneration = Math.floor(res.generation);
    }
    persistMeta();
    return 'ok';
  } catch (error) {
    const status = error instanceof Error && 'status' in error ? Number(error.status) : 0;
    // Permanent client-policy/schema rejection must not poison the queue forever.
    if (status === 400 || status === 403 || status === 422) {
      removeQueueIds(batch.map((item) => item.eventId));
      return 'ok';
    }
    return 'fail';
  }
}

export async function flushLearningEvents(options?: { keepalive?: boolean }): Promise<void> {
  initLite();
  if (recordingPaused) return;
  if (!ownerVerified) {
    // Never upload queued events before the authenticated owner is confirmed.
    void requestOwnerVerification();
    return;
  }
  drainAggregates();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    scheduleRetry();
    return;
  }
  if (flushing) return flushing;
  flushing = (async () => {
    await ensureQueueLoaded();
    pruneMemoryQueueForScope();
    let progressed = false;
    while (!recordingPaused) {
      const items = [...memoryQueue.values()].sort(
        (a, b) => a.queuedAtMs - b.queuedAtMs || a.occurredAtMs - b.occurredAtMs || a.eventId.localeCompare(b.eventId),
      );
      if (items.length === 0) break;
      const batch = items.slice(0, BATCH_LIMIT);
      const result = await sendBatch(batch, Boolean(options?.keepalive));
      if (result === 'ok') {
        progressed = true;
        continue;
      }
      if (result === 'stale') {
        progressed = true;
        break;
      }
      scheduleRetry();
      return;
    }
    if (progressed) clearRetry();
  })().finally(() => {
    flushing = null;
  });
  try {
    await flushing;
  } catch {
    scheduleRetry();
  }
}

function beaconFlush(): void {
  if (recordingPaused || !ownerVerified) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  drainAggregates();
  pruneMemoryQueueForScope();
  const items = [...memoryQueue.values()]
    .sort((a, b) => a.queuedAtMs - b.queuedAtMs)
    .slice(0, BATCH_LIMIT);
  if (!items.length) return;
  const body: LearningEventBatchRequest & { ownerUserId: string } = {
    clientNowMs: nowMs(),
    generation: currentGeneration,
    ownerUserId: currentOwnerId || ANONYMOUS_OWNER,
    events: items.map(toBatchItem),
  };
  const json = JSON.stringify(body);
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([json], { type: 'application/json' });
      const sent = navigator.sendBeacon('/api/learning/events/batch', blob);
      if (sent) return;
    } catch {
      // fall through to keepalive fetch
    }
  }
  void flushLearningEvents({ keepalive: true });
}

export async function fetchLearningState(): Promise<LearningStateResponse> {
  initLite();
  const state = await apiRequest<LearningStateResponse>('/api/learning/state');
  const stale = typeof state.generation === 'number' && state.generation > currentGeneration;
  if (stale) {
    await clearLocalLearningQueue();
    dropAllTrackingState();
  }
  applyRemoteMeta(state.recordingPaused, state.generation);
  return state;
}

export async function updateLearningState(patch: LearningStatePatchRequest): Promise<LearningStateResponse> {
  initLite();
  const state = await apiRequest<LearningStateResponse>('/api/learning/state', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  if (patch.clearHistory === true) {
    await clearLocalLearningQueue();
    dropAllTrackingState();
    clearRetry();
  }
  // PATCH responses are authoritative; never treat their generation bump as a stale queue.
  applyRemoteMeta(state.recordingPaused, state.generation);
  if (!recordingPaused && memoryQueue.size > 0) void flushLearningEvents();
  return state;
}

export async function setLearningRecordingPaused(paused: boolean): Promise<LearningStateResponse> {
  return updateLearningState({ recordingPaused: paused });
}

export async function clearLearningHistory(): Promise<LearningStateResponse> {
  initLite();
  const state = await apiRequest<LearningStateResponse>('/api/learning/events', {
    method: 'DELETE',
  });
  await clearLocalLearningQueue();
  dropAllTrackingState();
  clearRetry();
  applyRemoteMeta(state.recordingPaused, state.generation);
  return state;
}

export function isLearningRecordingPaused(): boolean {
  initLite();
  return recordingPaused;
}

// ---------------------------------------------------------------------------
// Lifecycle / listeners
// ---------------------------------------------------------------------------

function handleActivity(): void {
  markActivity();
}

function handleVisibilityChange(): void {
  const now = nowMs();
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    visibilityState = 'hidden';
    settleActive(now);
    beaconFlush();
  } else {
    visibilityState = 'visible';
    lastActivityMs = now;
    resumeActiveTimer(now);
  }
}

function handlePageHide(): void {
  visibilityState = 'hidden';
  settleActive(nowMs());
  beaconFlush();
}

function handleOnline(): void {
  clearRetry();
  if (recordingPaused) return;
  if (!ownerVerified) {
    void requestOwnerVerification();
    return;
  }
  void flushLearningEvents();
}

function attachDomListeners(): void {
  if (domListenersAttached || typeof window === 'undefined') return;
  domListenersAttached = true;
  for (const eventName of ['pointerdown', 'keydown', 'touchstart', 'wheel'] as const) {
    window.addEventListener(eventName, handleActivity, { passive: true, capture: true });
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('online', handleOnline);
}

function detachDomListeners(): void {
  if (!domListenersAttached || typeof window === 'undefined') return;
  domListenersAttached = false;
  for (const eventName of ['pointerdown', 'keydown', 'touchstart', 'wheel'] as const) {
    window.removeEventListener(eventName, handleActivity, { capture: true });
  }
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  window.removeEventListener('pagehide', handlePageHide);
  window.removeEventListener('online', handleOnline);
}

function initLite(): void {
  if (liteInitialized) return;
  liteInitialized = true;
  loadStoredMeta();
  attachDomListeners();
}

/** Called once from App shell: loads persisted queue + server state and flushes leftovers. */
export async function initLearningTracker(): Promise<void> {
  initLite();
  await refreshVerifiedOwner();
  await ensureQueueLoaded();
  pruneMemoryQueueForScope();
  try {
    await fetchLearningState();
  } catch {
    // Offline or unpaired: keep local queue and retry later.
  }
  if (ownerVerified && !recordingPaused && memoryQueue.size > 0) void flushLearningEvents();
}

/** Test-only reset of module state, listeners and timers. */
export function __resetLearningTrackerForTests(): void {
  detachDomListeners();
  liteInitialized = false;
  queueLoaded = false;
  queueLoadPromise = null;
  clearInterval(flushTimer ?? undefined);
  flushTimer = null;
  clearRetry();
  dropAllTrackingState();
  memoryQueue.clear();
  visibilityState = 'visible';
  lastActivityMs = nowMs();
  recordingPaused = false;
  currentGeneration = 1;
  currentOwnerId = '';
  ownerVerified = typeof window === 'undefined';
  ownerVerifyInFlight = null;
  deviceIdMemory = '';
  clientSessionMemory = '';
  flushing = null;
}

/** Test-only synchronous snapshot of locally queued envelopes. */
export function __learningQueueSnapshot(): LocalLearningEventRecord[] {
  return [...memoryQueue.values()].map((record) => ({
    ...record,
    refs: { ...record.refs },
    payload: { ...record.payload },
  }));
}
