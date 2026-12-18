import { currentUserId } from '../../auth/identity.js';
import type { DbClient } from '../../db/database.js';
import { SEED_PROFILES } from '../../../shared/demo/regressionFixtures.js';
import { recomputeSkillSnapshot, recordLearningEvent, type SkillSnapshotRecord } from './skillUpdater.js';

export type SeedProfileId = 'perception_weak' | 'revision_logic_weak' | 'clear';

/**
 * Loads one of the two preset learning histories for A01 verification (§1.3 & §7.4),
 * or clears seeded history cleanly.
 */
export async function applySeedProfile(
  db: DbClient,
  profileId: SeedProfileId,
  userId: string = currentUserId(),
): Promise<{ profileId: SeedProfileId; label: string; snapshot: SkillSnapshotRecord }> {
  return await db.withTransaction(async (tx) => {
    // Remove previous seeded events without touching real attempt history
    await tx.execute(`DELETE FROM learning_events
       WHERE user_id = $1 AND (event_id LIKE 'seed-a-%' OR event_id LIKE 'seed-b-%')`, [userId]);

    if (profileId === 'clear') {
      const snapshot = await recomputeSkillSnapshot(tx, userId, 'CET4', 'listening.final_decision');
      return { profileId, label: '已清除测试画像', snapshot };
    }

    const profile = SEED_PROFILES[profileId];
    let snapshot!: SkillSnapshotRecord;
    for (const evt of profile.events) {
      const res = await recordLearningEvent(tx, {
        eventId: evt.eventId,
        userId,
        exam: profile.exam,
        materialFingerprint: evt.materialFingerprint,
        skillId: evt.skillId,
        eventType: evt.eventType,
        sourceKind: evt.sourceKind,
        payload: evt.payload,
      });
      snapshot = res.snapshot;
    }

    return { profileId, label: profile.label, snapshot };
  });
}
