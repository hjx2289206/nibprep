import type { LearningDomain, RecentFocusItem, StoredLearningEvent } from '../../../shared/learning/events.js';
import type { DbClient } from '../../db/database.js';
import { LEARNING_EVENT_LIMITS } from '../../../shared/learning/events.js';
import { rowToStoredEvent } from './events.js';

export { recordLearningEvent, batchIngestEvents } from './events.js';
export type {
  RecordLearningEventInput,
  RecordLearningEventResult,
  BatchIngestOptions,
  BatchIngestResult,
} from './events.js';

export interface LearningContext {
  recentFocus: RecentFocusItem[];
  recordingPaused: boolean;
}

export interface LearningState extends LearningContext {
  events: StoredLearningEvent[];
  generation: number;
}

interface StateRow {
  user_id: string;
  active_device_id: string | null;
  active_route: string | null;
  active_attempt_id: string | null;
  active_paper_id: string | null;
  active_item_id: string | null;
  active_segment_id: string | null;
  active_cue_id: string | null;
  active_workspace_id: string | null;
  recent_focus_ring: unknown;
  live_struggle_brief: unknown;
  recording_paused: boolean;
  generation: number | string;
}

function parseRecentFocus(raw: unknown): RecentFocusItem[] {
  let entries: unknown = raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      entries = JSON.parse(raw);
    } catch {
      entries = [];
    }
  }
  if (!Array.isArray(entries)) return [];
  const domains = new Set(['reading', 'listening', 'vocab', 'writing', 'exam', 'ai', 'workspace']);
  return entries
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .filter((entry) => typeof entry.eventId === 'string' && domains.has(String(entry.domain)))
    .map((entry) => ({
      eventId: String(entry.eventId),
      domain: String(entry.domain) as LearningDomain,
      eventType: String(entry.eventType ?? ''),
      deviceId: String(entry.deviceId ?? 'unknown'),
      refs: (entry.refs && typeof entry.refs === 'object' ? entry.refs : {}) as RecentFocusItem['refs'],
      payload: (entry.payload && typeof entry.payload === 'object' ? entry.payload : {}) as Record<string, unknown>,
      epistemicState: (entry.epistemicState as RecentFocusItem['epistemicState']) ?? 'observed',
      occurredAtMs: Number(entry.occurredAtMs ?? 0),
      receivedAt: String(entry.receivedAt ?? new Date(0).toISOString()),
    }))
    .slice(0, LEARNING_EVENT_LIMITS.recentFocusRingSize);
}

async function readStateRow(db: DbClient, userId: string): Promise<StateRow | undefined> {
  return await db.queryOne<StateRow>(
    `SELECT * FROM learner_current_state WHERE user_id = $1`,
    [userId],
  );
}

async function readStoredEvents(db: DbClient, userId: string, limit: number): Promise<StoredLearningEvent[]> {
  const rows = await db.query<Record<string, unknown>>(
    `SELECT * FROM learning_events
      WHERE user_id = $1
      ORDER BY received_at DESC, created_at DESC, event_id DESC
      LIMIT $2`,
    [userId, limit],
  );
  return rows.map(rowToStoredEvent);
}

/** Runtime's deterministic recent-context reader (no model calls, no writes). */
export async function getLearningContext(db: DbClient, userId: string): Promise<LearningContext> {
  const row = await readStateRow(db, userId);
  if (!row) return { recentFocus: [], recordingPaused: false };
  return {
    recentFocus: parseRecentFocus(row.recent_focus_ring),
    recordingPaused: Boolean(row.recording_paused),
  };
}

export async function getLearningState(db: DbClient, userId: string): Promise<LearningState> {
  const row = await readStateRow(db, userId);
  const events = await readStoredEvents(db, userId, LEARNING_EVENT_LIMITS.eventsReturned);
  return {
    recordingPaused: Boolean(row?.recording_paused),
    recentFocus: row ? parseRecentFocus(row.recent_focus_ring) : [],
    events,
    generation: Number(row?.generation ?? 1),
  };
}

export interface PatchLearningStateInput {
  recordingPaused?: boolean;
  clearHistory?: boolean;
}

export async function patchLearningState(
  db: DbClient,
  userId: string,
  input: PatchLearningStateInput,
): Promise<LearningState> {
  return await db.withTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO learner_current_state (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
    const row = await tx.queryOne<StateRow>(
      `SELECT * FROM learner_current_state WHERE user_id = $1 FOR UPDATE`,
      [userId],
    );
    if (!row) throw new Error('LEARNER_STATE_MISSING');

    let recordingPaused = Boolean(row.recording_paused);
    let generation = Number(row.generation ?? 1);
    let recentFocusRing = row.recent_focus_ring;
    let activeCleared = false;

    if (input.clearHistory) {
      // Only clear new client behavior analytics. Legacy grading evidence (v1),
      // authoritative exam submissions and workspace completion events are kept,
      // and existing skill_snapshots remain intact.
      await tx.execute(
        `DELETE FROM learning_events
          WHERE user_id = $1
            AND schema_version = '2.0'
            AND domain NOT IN ('exam', 'workspace')`,
        [userId],
      );
      recentFocusRing = '[]';
      activeCleared = true;
      generation += 1;
    }
    if (typeof input.recordingPaused === 'boolean' && input.recordingPaused !== recordingPaused) {
      recordingPaused = input.recordingPaused;
      generation += 1;
    }

    if (activeCleared) {
      await tx.execute(
        `UPDATE learner_current_state
            SET active_device_id = NULL,
                active_route = NULL,
                active_attempt_id = NULL,
                active_paper_id = NULL,
                active_item_id = NULL,
                active_segment_id = NULL,
                active_cue_id = NULL,
                active_workspace_id = NULL,
                recent_focus_ring = '[]'::jsonb,
                live_struggle_brief = '{}'::jsonb,
                recording_paused = $2,
                generation = $3,
                updated_at = NOW()
          WHERE user_id = $1`,
        [userId, recordingPaused, generation],
      );
    } else {
      await tx.execute(
        `UPDATE learner_current_state
            SET recent_focus_ring = $2::jsonb,
                recording_paused = $3,
                generation = $4,
                updated_at = NOW()
          WHERE user_id = $1`,
        [userId, JSON.stringify(recentFocusRing), recordingPaused, generation],
      );
    }
    const events = await readStoredEvents(tx, userId, LEARNING_EVENT_LIMITS.eventsReturned);
    return {
      recordingPaused,
      recentFocus: parseRecentFocus(recentFocusRing),
      events,
      generation,
    };
  });
}

