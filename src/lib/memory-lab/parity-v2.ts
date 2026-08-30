/**
 * B0_PARITY_V2 — a pre-registered replication of the B0 parity check with a
 * larger frozen query set and richer, pre-committed metrics, per the
 * user's explicit methodological objection to V1: "nie wolno po zobaczeniu
 * 0.730 przesuwać progu 0.8, żeby dostać PASS." V1's threshold and 3-query
 * sample stand as they were — this is a NEW, separate, honestly-reported
 * measurement, not a retry of the same test with adjusted rules.
 *
 * Pre-registration discipline: selectFrozenQuerySet() and the metric
 * definitions below are committed to git BEFORE scripts/memory-lab-b0-
 * parity-v2.ts is ever run against them — see
 * docs/memory-lab/B0_PARITY_V2_PROTOCOL.md and its own commit, which
 * predates the results commit in git history. Nothing here was tuned
 * after seeing an outcome.
 *
 * ONE PRE-REGISTERED DEFINITION HAS SINCE BEEN CORRECTED, and it is recorded
 * here rather than quietly applied. Every rate below used to include queries
 * where NEITHER side returned anything: top1AgreementRate counted
 * `(undefined === undefined)` as agreement, and meanJaccard averaged in the
 * 1.0 that parity.ts assigned to an empty-vs-empty comparison. A run in which
 * retrieval collapsed on every query therefore scored 1.000 on both. That is
 * not a threshold moved after seeing a number — the metric was measuring
 * nothing and reporting it as perfect agreement. Both-empty queries are now
 * excluded from every rate and reported as `bothEmptyQueryCount` instead, so
 * the absence stays visible instead of being averaged away. The thresholds
 * and the frozen query set are untouched.
 */
import { prisma } from "@/lib/db/prisma";
import type { QueryParityResult } from "./parity";

export interface FrozenQuery {
  dedupHash: string;
  memoryType: string;
  query: string;
}

/**
 * Deterministic, stratified, systematic sampling — no cherry-picking.
 * Per memoryType: sort candidates by dedupHash (content-independent,
 * unbiased ordering), compute a proportional quota (rounded) of
 * `targetCount` total, then take evenly-spaced indices across that type's
 * sorted list (systematic sampling) rather than the first N (which could
 * bias toward whatever the hash ordering happens to cluster first).
 */
export async function selectFrozenQuerySet(targetCount: number): Promise<FrozenQuery[]> {
  const records = await prisma.canonicalMemoryRecord.findMany({
    select: { dedupHash: true, memoryType: true, content: true },
  });

  const byType = new Map<string, { dedupHash: string; content: string }[]>();
  for (const r of records) {
    const list = byType.get(r.memoryType) ?? [];
    list.push({ dedupHash: r.dedupHash, content: r.content });
    byType.set(r.memoryType, list);
  }
  for (const list of byType.values()) list.sort((a, b) => a.dedupHash.localeCompare(b.dedupHash));

  const total = records.length;
  const selected: FrozenQuery[] = [];
  for (const [memoryType, list] of byType) {
    const quota = Math.max(1, Math.round((list.length / total) * targetCount));
    const n = Math.min(quota, list.length);
    for (let i = 0; i < n; i++) {
      // Systematic sampling: evenly spaced indices across the sorted list.
      const idx = n === 1 ? 0 : Math.round((i * (list.length - 1)) / (n - 1));
      const rec = list[idx];
      selected.push({ dedupHash: rec.dedupHash, memoryType, query: rec.content });
    }
  }
  // Stable, deterministic final order.
  selected.sort((a, b) => a.dedupHash.localeCompare(b.dedupHash));
  return selected;
}

export interface B0ParityV2Report {
  queryCount: number;
  /** Queries where BOTH sides returned nothing. Excluded from every rate below — see the module docblock. */
  bothEmptyQueryCount: number;
  /** Queries that actually retrieved something on at least one side, i.e. the denominator of every rate below. */
  scoredQueryCount: number;
  bIndexedRecords: number;
  meanJaccard: number;
  medianJaccard: number;
  /** Fraction of SCORED queries where the top-ranked (rank 0) result agrees between A and B. Empty-vs-non-empty does not agree; both-empty is not scored at all. */
  top1AgreementRate: number;
  overlapAtK: { k: number; rate: number }[];
  /** Fraction of queries where every A-only/B-only item sits at the strict last rank of its own side's list — i.e. the difference is confined to the tail, not spread through the ranking. */
  tailOnlyDifferenceRate: number;
  directionalBias: {
    avgAOnlyCount: number;
    avgBOnlyCount: number;
    direction: "NONE" | "A_FINDS_MORE_UNIQUE" | "B_FINDS_MORE_UNIQUE";
  };
  /** dedupHashes A found and B missed (or vice versa) across 2+ DIFFERENT queries — a within-test signal of systematic loss, distinct from single-query noise. No external "importance" data exists yet (write/reuse audit is still empty), so recurrence across queries is the available $0 proxy. */
  systematicLoss: {
    consistentlyMissingFromB: string[];
    consistentlyMissingFromA: string[];
  };
  perQuery: QueryParityResult[];
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function topK(ids: string[], k: number): string[] {
  return ids.slice(0, k);
}

/** Pure aggregation over already-computed per-query results — no I/O, directly unit-testable. */
export function aggregateB0ParityV2(perQuery: QueryParityResult[], bIndexedRecords: number): B0ParityV2Report {
  // A query where neither side returned anything is not a data point about
  // agreement — see the module docblock. It is counted, never averaged.
  const scored = perQuery.filter((q): q is QueryParityResult & { jaccard: number } => q.jaccard !== null);
  const bothEmptyQueryCount = perQuery.length - scored.length;

  const jaccards = scored.map((q) => q.jaccard);
  const meanJaccard = jaccards.length ? jaccards.reduce((s, j) => s + j, 0) / jaccards.length : 0;
  const medianJaccard = median(jaccards);

  const top1Agreements = scored.filter((q) => (q.aIds[0] ?? null) === (q.bIds[0] ?? null));
  const top1AgreementRate = scored.length ? top1Agreements.length / scored.length : 0;

  const overlapAtK = [1, 3, 5].map((k) => {
    const rates = scored.map((q) => {
      const aTop = new Set(topK(q.aIds, k));
      const bTop = topK(q.bIds, k);
      const overlap = bTop.filter((id) => aTop.has(id)).length;
      return overlap / k;
    });
    return { k, rate: rates.length ? rates.reduce((s, r) => s + r, 0) / rates.length : 0 };
  });

  const tailOnlyFlags = scored.map((q) => {
    const aLastRank = q.aIds.length - 1;
    const bLastRank = q.bIds.length - 1;
    const aOnlyIsTail = q.aOnly.every((id) => q.aIds.indexOf(id) === aLastRank);
    const bOnlyIsTail = q.bOnly.every((id) => q.bIds.indexOf(id) === bLastRank);
    return aOnlyIsTail && bOnlyIsTail;
  });
  const tailOnlyDifferenceRate = scored.length ? tailOnlyFlags.filter(Boolean).length / scored.length : 0;

  const avgAOnlyCount = scored.length ? scored.reduce((s, q) => s + q.aOnly.length, 0) / scored.length : 0;
  const avgBOnlyCount = scored.length ? scored.reduce((s, q) => s + q.bOnly.length, 0) / scored.length : 0;
  const diff = avgAOnlyCount - avgBOnlyCount;
  const direction: B0ParityV2Report["directionalBias"]["direction"] = Math.abs(diff) < 0.5 ? "NONE" : diff > 0 ? "A_FINDS_MORE_UNIQUE" : "B_FINDS_MORE_UNIQUE";

  const aOnlyOccurrences = new Map<string, number>();
  const bOnlyOccurrences = new Map<string, number>();
  for (const q of perQuery) {
    for (const id of q.aOnly) aOnlyOccurrences.set(id, (aOnlyOccurrences.get(id) ?? 0) + 1);
    for (const id of q.bOnly) bOnlyOccurrences.set(id, (bOnlyOccurrences.get(id) ?? 0) + 1);
  }
  const consistentlyMissingFromB = [...aOnlyOccurrences.entries()].filter(([, count]) => count >= 2).map(([id]) => id);
  const consistentlyMissingFromA = [...bOnlyOccurrences.entries()].filter(([, count]) => count >= 2).map(([id]) => id);

  return {
    queryCount: perQuery.length,
    bothEmptyQueryCount,
    scoredQueryCount: scored.length,
    bIndexedRecords,
    meanJaccard,
    medianJaccard,
    top1AgreementRate,
    overlapAtK,
    tailOnlyDifferenceRate,
    directionalBias: { avgAOnlyCount, avgBOnlyCount, direction },
    systematicLoss: { consistentlyMissingFromB, consistentlyMissingFromA },
    perQuery,
  };
}
