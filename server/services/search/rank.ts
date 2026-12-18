export const RRF_K = 60;

/**
 * Reciprocal Rank Fusion over ranked id lists. Preserves deterministic tie
 * breaking by first appearance order in the input lists.
 */
export function reciprocalRankFusion(rankedLists: string[][], k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of rankedLists) {
    const seen = new Set<string>();
    let rank = 0;
    for (const id of list) {
      if (seen.has(id)) continue;
      seen.add(id);
      rank++;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank));
    }
  }
  return scores;
}

export function sortByRrf(scores: Map<string, number>, orderHint: Map<string, number>, limit: number): string[] {
  return [...scores.entries()]
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return (orderHint.get(a[0]) ?? Number.MAX_SAFE_INTEGER) - (orderHint.get(b[0]) ?? Number.MAX_SAFE_INTEGER);
    })
    .slice(0, limit)
    .map(([id]) => id);
}

/** Clamp result limit to the contract safety range. */
export function clampSearchLimit(raw: number | undefined, fallback = 8, max = 30): number {
  if (raw === undefined || raw === null || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(raw)));
}
