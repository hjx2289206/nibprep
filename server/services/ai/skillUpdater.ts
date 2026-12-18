import { currentUserId } from '../../auth/identity.js';
import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';

/** Only authoritative grading/revision events may shape skill mastery snapshots. */
const SKILL_GRADING_EVENT_TYPES: Record<string, true> = {
  question_checked: true,
  listening_segment_checked: true,
  segment_checked: true,
  error_hypothesis: true,
  error_correction: true,
};

export function isSkillGradingEventType(eventType: string): boolean {
  return Boolean(SKILL_GRADING_EVENT_TYPES[eventType]);
}

export interface LearningEventInput {
  eventId?: string;
  userId?: string;
  attemptId?: string | null;
  exam?: string;
  materialFingerprint: string;
  skillId: string;
  eventType: string;
  sourceKind: 'observed_fact' | 'user_self_report' | 'model_hypothesis' | 'user_correction';
  supersedesEventId?: string | null;
  payload: Record<string, unknown>;
}

export interface SkillSnapshotRecord {
  userId: string;
  exam: string;
  skillId: string;
  independentCorrect: number;
  independentTotal: number;
  distinctMaterials: number;
  aidDistribution: Record<string, number>;
  confirmedErrorTags: string[];
  status: string;
  basisEventIds: string[];
  snapshotVersion: number;
}

/**
 * Independent Skill Updater Module (§7.3, A04, A08).
 * - Appends idempotent learning_events
 * - Deduplicates repeated attempts on the same material_fingerprint so
 *   repeating one passage 5 times NEVER counts as 5 independent materials (A08)
 * - Supports user_correction events superseding prior hypotheses (A04)
 */
export async function recordLearningEvent(
  db: DbClient,
  input: LearningEventInput,
): Promise<{ eventId: string; duplicated: boolean; snapshot: SkillSnapshotRecord }> {
  const userId = input.userId ?? currentUserId();
  const eventId = input.eventId ?? `evt-${crypto.randomUUID().slice(0, 12)}`;
  const exam = input.exam ?? 'CET4';
  const now = new Date().toISOString();

  return await db.withTransaction(async (tx) => {
    const inserted = await tx.execute(`INSERT INTO learning_events
          (event_id, user_id, attempt_id, material_fingerprint, skill_id, event_type, source_kind, supersedes_event_id, payload_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (event_id) DO NOTHING`,
      [eventId, userId, input.attemptId ?? null, input.materialFingerprint, input.skillId, input.eventType,
        input.sourceKind, input.supersedesEventId ?? null, JSON.stringify(input.payload), now]);

    const snapshot = await recomputeSkillSnapshot(tx, userId, exam, input.skillId);
    return { eventId, duplicated: inserted.rowCount === 0, snapshot };
  });
}

/** Recomputes each distinct skillId exactly once (batch ingest deduplicates before calling). */
export async function recomputeSkillSnapshots(
  db: DbClient,
  userId: string,
  exam: string,
  skillIds: Iterable<string>,
): Promise<SkillSnapshotRecord[]> {
  const unique = Array.from(new Set(skillIds)).filter((skillId) => skillId.length > 0).sort();
  const snapshots: SkillSnapshotRecord[] = [];
  for (const skillId of unique) {
    snapshots.push(await recomputeSkillSnapshot(db, userId, exam, skillId));
  }
  return snapshots;
}

export async function recomputeSkillSnapshot(
  db: DbClient,
  userId: string,
  exam: string,
  skillId: string,
): Promise<SkillSnapshotRecord> {
  const rows = await db.query(`SELECT * FROM learning_events
       WHERE user_id = $1 AND skill_id = $2
         AND event_type = ANY($3::text[])
       ORDER BY created_at ASC, event_id ASC`, [userId, skillId, Object.keys(SKILL_GRADING_EVENT_TYPES)]) as Array<{
      event_id: string;
      material_fingerprint: string;
      event_type: string;
      source_kind: string;
      supersedes_event_id: string | null;
      payload_json: string;
    }>;

  const supersededIds = new Set<string>();
  for (const r of rows) {
    if (r.supersedes_event_id) supersededIds.add(r.supersedes_event_id);
  }

  const activeRows = rows.filter((r) => !supersededIds.has(r.event_id));
  const seenIndependentMaterials = new Map<string, { correct: boolean; eventId: string }>();
  const aidDistribution: Record<string, number> = {};
  const confirmedErrorTags = new Set<string>();
  const basisEventIds: string[] = [];

  for (const r of activeRows) {
    const payload = JSON.parse(r.payload_json) as Record<string, unknown>;
    basisEventIds.push(r.event_id);

    if (r.source_kind === 'user_correction') {
      if (typeof payload.correctedTag === 'string' && payload.correctedTag !== 'misclick') {
        confirmedErrorTags.add(payload.correctedTag);
      }
      continue;
    }

    const aid = String(payload.firstAidType ?? 'none');
    aidDistribution[aid] = (aidDistribution[aid] ?? 0) + 1;
    if (typeof payload.aidEffect === 'string' && payload.aidEffect !== 'none') {
      const effectKey = `aid_effect:${payload.aidEffect}`;
      aidDistribution[effectKey] = (aidDistribution[effectKey] ?? 0) + 1;
    }

    const hasExplicitIndependent =
      payload.independentFirstAnswer !== undefined
        ? payload.independentFirstAnswer !== null && payload.seenRelatedEvidenceBeforeBlind !== true
        : aid === 'none' && payload.seenRelatedEvidence !== true;
    const isIndependent = hasExplicitIndependent && payload.isRetry !== true;
    if (isIndependent && !seenIndependentMaterials.has(r.material_fingerprint)) {
      const independentResult =
        typeof payload.independentCorrect === 'boolean'
          ? payload.independentCorrect
          : payload.isCorrect === true;
      seenIndependentMaterials.set(r.material_fingerprint, {
        correct: independentResult,
        eventId: r.event_id,
      });
    }

    if (r.source_kind === 'user_self_report' && typeof payload.errorTag === 'string') {
      confirmedErrorTags.add(payload.errorTag);
    }
  }

  // Rolling window of latest 5 distinct materials (§7.3)
  const latest5 = Array.from(seenIndependentMaterials.values()).slice(-5);
  const independentTotal = latest5.length;
  const independentCorrect = latest5.filter((x) => x.correct).length;
  const distinctMaterials = seenIndependentMaterials.size;

  let status = 'insufficient_sample';
  if (independentTotal >= 5 && independentCorrect >= 4) {
    status = 'mastered_pending_spaced_check';
  } else if (independentTotal >= 3 && independentTotal - independentCorrect >= 2) {
    status = 'priority_training';
  } else if (independentTotal > 0) {
    status = 'observing';
  }

  const now = new Date().toISOString();
  const saved = await db.queryOne(`INSERT INTO skill_snapshots
      (user_id, exam, skill_id, independent_correct, independent_total, distinct_materials, aid_distribution_json, confirmed_error_tags_json, status, basis_event_ids_json, snapshot_version, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11)
     ON CONFLICT(user_id, exam, skill_id) DO UPDATE SET
      independent_correct = excluded.independent_correct,
      independent_total = excluded.independent_total,
      distinct_materials = excluded.distinct_materials,
      aid_distribution_json = excluded.aid_distribution_json,
      confirmed_error_tags_json = excluded.confirmed_error_tags_json,
      status = excluded.status,
      basis_event_ids_json = excluded.basis_event_ids_json,
      snapshot_version = skill_snapshots.snapshot_version + 1,
      updated_at = excluded.updated_at
     RETURNING snapshot_version`, [userId, exam, skillId, independentCorrect, independentTotal, distinctMaterials, JSON.stringify(aidDistribution), JSON.stringify(Array.from(confirmedErrorTags)), status, JSON.stringify(basisEventIds), now]) as { snapshot_version: number | string } | undefined;
  const nextVersion = Number(saved?.snapshot_version ?? 1);

  return {
    userId,
    exam,
    skillId,
    independentCorrect,
    independentTotal,
    distinctMaterials,
    aidDistribution,
    confirmedErrorTags: Array.from(confirmedErrorTags),
    status,
    basisEventIds,
    snapshotVersion: nextVersion,
  };
}

export async function listSkillSnapshots(
  db: DbClient,
  userId: string = currentUserId(),
  exam?: string,
): Promise<SkillSnapshotRecord[]> {
  const rows = (
    exam
      ? await db.query(`SELECT * FROM skill_snapshots WHERE user_id = $1 AND exam = $2 ORDER BY updated_at DESC`, [userId, exam])
      : await db.query(`SELECT * FROM skill_snapshots WHERE user_id = $1 ORDER BY updated_at DESC`, [userId])
  ) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    userId: String(r.user_id),
    exam: String(r.exam),
    skillId: String(r.skill_id),
    independentCorrect: Number(r.independent_correct),
    independentTotal: Number(r.independent_total),
    distinctMaterials: Number(r.distinct_materials),
    aidDistribution: JSON.parse(String(r.aid_distribution_json)),
    confirmedErrorTags: JSON.parse(String(r.confirmed_error_tags_json)),
    status: String(r.status),
    basisEventIds: JSON.parse(String(r.basis_event_ids_json)),
    snapshotVersion: Number(r.snapshot_version),
  }));
}
