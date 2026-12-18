import type { DbClient } from '../../db/database.js';

export interface EvidenceRow {
  attempt_id: string;
  item_id: string;
  hint_level: number | null;
  first_aid_type: string | null;
  is_correct: number | boolean | null;
  confidence: string | null;
  checked_at: string | null;
  revealed_at: string | null;
  updated_at: string | null;
  attempt_started_at_ms: number | string | null;
  canonical_item_id: string | null;
  item_type: string | null;
  material_id: string | null;
  canonical_material_id: string | null;
}

const AID_TYPES = [
  'none',
  'vocab_only',
  'hint_1',
  'hint_2',
  'listening_snippet',
  'revealed',
  'unanswered',
] as const;

function rowTimeMs(row: EvidenceRow): number {
  for (const raw of [row.checked_at, row.revealed_at, row.updated_at]) {
    if (raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  const started = Number(row.attempt_started_at_ms ?? 0);
  return Number.isFinite(started) ? started : 0;
}

function rowHasResult(row: EvidenceRow): boolean {
  return (
    (row.is_correct !== null && row.is_correct !== undefined) ||
    Boolean(row.checked_at) ||
    Boolean(row.revealed_at)
  );
}

function rowIsCorrect(row: EvidenceRow): boolean {
  return row.is_correct === true || Number(row.is_correct) === 1;
}

export function wilsonInterval(correct: number, total: number, z = 1.96): { low: number; high: number } | null {
  if (total <= 0) return null;
  const p = correct / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

/**
 * Four orthogonal, deterministic dimensions computed from first-party learning data.
 * No synthetic weighted total score is emitted.
 */
export async function computeFourDimensionProfile(db: DbClient, userId: string): Promise<{
  generatedAt: string;
  exam: 'CET4';
  dims: {
    independentMastery: {
      sampleLevel: 'no_sample' | 'insufficient' | 'preliminary' | 'stable';
      n: number;
      k: number;
      rate: number | null;
      wilson95: { low: number; high: number } | null;
      grade: 'strong' | 'developing' | 'needs_support' | null;
      repeatPracticeIgnored: number;
    };
    aidDependency: {
      totalFirstCompleted: number;
      distribution: Array<{ aidType: string; count: number; ratio: number }>;
      unsure: { count: number; total: number; ratio: number | null };
    };
    memoryRetention: {
      sampleLevel: 'no_sample' | 'preliminary' | 'stable';
      trackedWords: number;
      reviewedWords: number;
      knownCount: number;
      recallRate: number | null;
      lastRating: Record<'known' | 'hard' | 'again', number>;
      lapseDistribution: { zero: number; one: number; twoPlus: number };
    };
    crossMaterialTransfer: {
      sampleLevel: 'no_sample' | 'insufficient' | 'stable';
      independentMaterials: number;
      qualifiedMaterials: number;
      stable: boolean;
      perMaterial: Array<{
        materialKey: string;
        n: number;
        k: number;
        accuracy: number;
        qualified: boolean;
      }>;
    };
    /** Cross-device deterministic event activity summary (v2 learning_events; retracted excluded). */
    eventActivity: {
      totalEvents: number;
      byDomain: Array<{ domain: string; count: number }>;
      activeDevices: number;
      lastEventAt: string | null;
    };
  };
}> {
  const rows = await db.query<EvidenceRow>(
    `SELECT st.attempt_id, st.item_id, st.hint_level, st.first_aid_type, st.is_correct,
            st.confidence, st.checked_at, st.revealed_at, st.updated_at,
            a.started_at_ms AS attempt_started_at_ms,
            i.canonical_item_id, i.type AS item_type,
            m.material_id, m.canonical_material_id
       FROM attempt_item_states st
       JOIN attempts a ON a.attempt_id = st.attempt_id
       LEFT JOIN items i ON i.item_id = st.item_id
       LEFT JOIN materials m ON m.material_id = i.section_material_id
      WHERE a.user_id = $1
        AND a.exam = 'CET4'
        AND a.status <> 'aborted'
        AND a.paper_id NOT LIKE 'FIXTURE-%'
      ORDER BY COALESCE(st.checked_at, st.revealed_at, st.updated_at) ASC,
               a.started_at_ms ASC,
               st.item_id ASC`,
    [userId],
  );

  const sorted = [...rows].sort((a, b) => {
    const diff = rowTimeMs(a) - rowTimeMs(b);
    if (diff !== 0) return diff;
    return a.item_id.localeCompare(b.item_id);
  });

  const firstByItem = new Map<string, EvidenceRow>();
  let repeatIgnored = 0;
  for (const row of sorted) {
    if (!rowHasResult(row)) continue;
    if (row.item_id.startsWith('FIXTURE-')) continue;
    const canonical = row.canonical_item_id || row.item_id;
    if (firstByItem.has(canonical)) {
      repeatIgnored += 1;
      continue;
    }
    firstByItem.set(canonical, row);
  }

  const completedRows = [...firstByItem.values()];
  const aidCounts = new Map<string, number>(AID_TYPES.map((type) => [type, 0]));
  let unsureCount = 0;
  let confidenceTotal = 0;
  for (const row of completedRows) {
    const rawAid = row.first_aid_type && row.first_aid_type.trim() ? row.first_aid_type : 'none';
    const aid = aidCounts.has(rawAid) ? rawAid : 'unanswered';
    aidCounts.set(aid, (aidCounts.get(aid) ?? 0) + 1);
    if (row.confidence) {
      confidenceTotal += 1;
      if (row.confidence === 'unsure') unsureCount += 1;
    }
  }
  const totalFirstCompleted = completedRows.length;

  const independentRows = completedRows.filter(
    (row) => row.first_aid_type === 'none' || row.first_aid_type === 'vocab_only',
  );
  const independentN = independentRows.length;
  const independentK = independentRows.filter(rowIsCorrect).length;
  const ci = wilsonInterval(independentK, independentN);
  const masterySampleLevel: 'no_sample' | 'insufficient' | 'preliminary' | 'stable' =
    independentN === 0 ? 'no_sample' : independentN < 3 ? 'insufficient' : independentN < 6 ? 'preliminary' : 'stable';
  const grade =
    independentN >= 6 && ci
      ? ci.low >= 0.7
        ? ('strong' as const)
        : ci.low >= 0.4
          ? ('developing' as const)
          : ('needs_support' as const)
      : null;

  const vocabRows = await db.query<{
    stage: number | null;
    lapse_count: number | null;
    review_count: number | null;
    last_rating: string | null;
  }>(
    `SELECT vrs.stage, vrs.lapse_count, vrs.review_count, vrs.last_rating
       FROM vocab_review_states vrs
       JOIN vocab_entries ve ON ve.vocab_id = vrs.vocab_id
      WHERE ve.user_id = $1`,
    [userId],
  );
  const lastRating = { known: 0, hard: 0, again: 0 };
  const lapseDistribution = { zero: 0, one: 0, twoPlus: 0 };
  let reviewedWords = 0;
  for (const row of vocabRows) {
    const reviewCount = Number(row.review_count ?? 0);
    if (reviewCount > 0) reviewedWords += 1;
    if (row.last_rating === 'known') lastRating.known += 1;
    else if (row.last_rating === 'hard') lastRating.hard += 1;
    else if (row.last_rating === 'again') lastRating.again += 1;
    const lapses = Number(row.lapse_count ?? 0);
    if (lapses <= 0) lapseDistribution.zero += 1;
    else if (lapses === 1) lapseDistribution.one += 1;
    else lapseDistribution.twoPlus += 1;
  }

  const materialGroups = new Map<string, { n: number; k: number }>();
  for (const row of independentRows) {
    const key =
      row.canonical_material_id ||
      row.material_id ||
      (row.canonical_item_id || row.item_id).replace(/-\d+$/, '');
    const existing = materialGroups.get(key) ?? { n: 0, k: 0 };
    existing.n += 1;
    if (rowIsCorrect(row)) existing.k += 1;
    materialGroups.set(key, existing);
  }
  const perMaterial = [...materialGroups.entries()]
    .map(([materialKey, agg]) => ({
      materialKey,
      n: agg.n,
      k: agg.k,
      accuracy: agg.n > 0 ? agg.k / agg.n : 0,
      qualified: agg.n > 0 && agg.k / agg.n >= 0.8,
    }))
    .sort((a, b) => a.materialKey.localeCompare(b.materialKey));
  const qualifiedMaterials = perMaterial.filter((material) => material.qualified).length;
  const independentMaterials = perMaterial.length;
  const transferSampleLevel: 'no_sample' | 'insufficient' | 'stable' =
    independentMaterials === 0 ? 'no_sample' : independentMaterials < 2 ? 'insufficient' : 'stable';

  const eventRows = await db.query<{ domain: string; count: number | string; last_at: Date | string | null }>(
    `SELECT CASE
              WHEN domain IN ('reading', 'listening', 'vocab', 'writing', 'exam', 'ai', 'workspace') THEN domain
              WHEN event_type LIKE 'listening%' THEN 'listening'
              WHEN event_type LIKE 'writing%' THEN 'writing'
              WHEN event_type LIKE 'vocab%' THEN 'vocab'
              WHEN event_type LIKE 'exam%' THEN 'exam'
              WHEN event_type LIKE 'ai%' THEN 'ai'
              WHEN event_type LIKE 'workspace%' THEN 'workspace'
              ELSE 'reading'
            END AS domain,
            COUNT(*) AS count,
            MAX(COALESCE(occurred_at, received_at, NOW())) AS last_at
       FROM learning_events
      WHERE user_id = $1
        AND epistemic_state <> 'retracted'
        AND source_kind <> 'user_correction'
      GROUP BY 1
      ORDER BY COUNT(*) DESC, 1 ASC`,
    [userId],
  );
  let totalEvents = 0;
  let lastEventMs = 0;
  const byDomain = eventRows.map((row) => {
    const count = Number(row.count ?? 0);
    totalEvents += count;
    if (row.last_at) {
      const ms = row.last_at instanceof Date ? row.last_at.getTime() : Date.parse(String(row.last_at));
      if (Number.isFinite(ms) && ms > lastEventMs) lastEventMs = ms;
    }
    return { domain: String(row.domain), count };
  });
  const deviceCountRow = await db.queryOne<{ c: number | string }>(
    `SELECT COUNT(DISTINCT device_id) AS c
       FROM learning_events
      WHERE user_id = $1 AND device_id IS NOT NULL
        AND epistemic_state <> 'retracted' AND source_kind <> 'user_correction'`,
    [userId],
  );

  return {
    generatedAt: new Date().toISOString(),
    exam: 'CET4',
    dims: {
      independentMastery: {
        sampleLevel: masterySampleLevel,
        n: independentN,
        k: independentK,
        rate: independentN > 0 ? independentK / independentN : null,
        wilson95: ci,
        grade,
        repeatPracticeIgnored: repeatIgnored,
      },
      aidDependency: {
        totalFirstCompleted,
        distribution: AID_TYPES.map((aidType) => ({
          aidType,
          count: aidCounts.get(aidType) ?? 0,
          ratio: totalFirstCompleted > 0 ? (aidCounts.get(aidType) ?? 0) / totalFirstCompleted : 0,
        })),
        unsure: {
          count: unsureCount,
          total: confidenceTotal,
          ratio: confidenceTotal > 0 ? unsureCount / confidenceTotal : null,
        },
      },
      memoryRetention: {
        sampleLevel: reviewedWords === 0 ? 'no_sample' : reviewedWords < 5 ? 'preliminary' : 'stable',
        trackedWords: vocabRows.length,
        reviewedWords,
        knownCount: lastRating.known,
        recallRate: reviewedWords > 0 ? lastRating.known / reviewedWords : null,
        lastRating,
        lapseDistribution,
      },
      crossMaterialTransfer: {
        sampleLevel: transferSampleLevel,
        independentMaterials,
        qualifiedMaterials,
        stable: qualifiedMaterials >= 2,
        perMaterial,
      },
      eventActivity: {
        totalEvents,
        byDomain,
        activeDevices: Number(deviceCountRow?.c ?? 0),
        lastEventAt: lastEventMs > 0 ? new Date(lastEventMs).toISOString() : null,
      },
    },
  };
}
