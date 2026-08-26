/**
 * B0 parity test (contract §5) — "before we change B, prove A and B behave
 * as close to identically as possible on the same snapshot and config."
 *
 * Two layers, deliberately not conflated:
 *  - CANONICAL parity: do A and B hold the same facts? Answered by
 *    sync.ts's computeSyncStatus() — SYNC_CLEAN is canonical parity PASS,
 *    already proven live on the real corpus (see docs/memory-lab/READINESS.md).
 *  - RETRIEVAL-BEHAVIOR parity: given the same query against the same
 *    config, do A and B *retrieve* the same things? This requires Memory
 *    B's Hindsight bank to actually be populated (real, paid retain()
 *    calls) — canonical-facts parity alone doesn't make content
 *    semantically searchable in B, by design (contract §1: derived
 *    structures may differ/lag). This module builds the comparison
 *    mechanism; whether it has ever actually been *run* is a separate,
 *    honestly-reported fact — see runB0ParityCheck()'s BLOCKED verdict.
 *
 * IDENTITY, found live and fixed: comparison MUST use canonicalRecordId()
 * (research-memory/dedup.ts), never `record.id` directly.
 * `record.id` is Hindsight's own internal memory-node id — opaque and
 * *bank-scoped* — so comparing it across Memory A's and Memory B's recall
 * results always shows zero overlap, even for semantically identical
 * content, because each bank mints its own independent ids. Confirmed
 * live: the first real post-seed parity run reported overlapCount=0 /
 * jaccard=0 on all 3 queries — a false B0_PARITY_FAIL, not a real
 * retrieval-quality difference, entirely explained by this identity bug.
 */
import type { HindsightResearchMemoryProvider } from "@/lib/research-memory/hindsight-provider";
import type { RecallResultItem } from "@/lib/research-memory/types";
import { canonicalRecordId } from "@/lib/research-memory/dedup";

export interface QueryParityResult {
  query: string;
  aIds: string[];
  bIds: string[];
  overlapCount: number;
  jaccard: number;
  rankDifferences: { id: string; rankA: number | null; rankB: number | null }[];
  aOnly: string[];
  bOnly: string[];
  aContextTokensEstimate: number;
  bContextTokensEstimate: number;
  aLatencyMs: number;
  bLatencyMs: number;
}

function estimateTokens(items: RecallResultItem[]): number {
  return Math.ceil(items.reduce((sum, i) => sum + i.record.content.length, 0) / 4);
}

/**
 * De-duplicates a list of canonical ids to first-occurrence order. Found
 * live and required, not optional: each real Hindsight retain() produces
 * (at least) two graph nodes per canonical record — a raw "observation"
 * and a derived "world" fact (see docs/RESEARCH_MEMORY_ARCHITECTURE.md
 * §4) — and recall() returns both, so the same canonicalRecordId() can
 * legitimately appear more than once in one call's raw item list. Without
 * this, overlapCount can double-count a repeated id and jaccard can
 * exceed 1 — confirmed live: the first real post-fix parity run (still
 * using raw, duplicate-containing arrays) produced jaccard=3.
 */
function distinctInOrder(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Pure comparison of two already-computed recall results — no I/O, directly unit-testable. */
export function compareRecallResults(
  query: string,
  a: { items: RecallResultItem[]; latencyMs: number },
  b: { items: RecallResultItem[]; latencyMs: number },
): QueryParityResult {
  const aIds = distinctInOrder(a.items.map((i) => canonicalRecordId(i.record)));
  const bIds = distinctInOrder(b.items.map((i) => canonicalRecordId(i.record)));
  const aSet = new Set(aIds);
  const bSet = new Set(bIds);
  const union = new Set([...aIds, ...bIds]);
  const overlapCount = aIds.filter((id) => bSet.has(id)).length;

  const allIds = [...union];
  const rankDifferences = allIds
    .map((id) => ({
      id,
      rankA: aIds.includes(id) ? aIds.indexOf(id) : null,
      rankB: bIds.includes(id) ? bIds.indexOf(id) : null,
    }))
    .filter((r) => r.rankA !== r.rankB);

  return {
    query,
    aIds,
    bIds,
    overlapCount,
    jaccard: union.size === 0 ? 1 : overlapCount / union.size,
    rankDifferences,
    aOnly: aIds.filter((id) => !bSet.has(id)),
    bOnly: bIds.filter((id) => !aSet.has(id)),
    aContextTokensEstimate: estimateTokens(a.items),
    bContextTokensEstimate: estimateTokens(b.items),
    aLatencyMs: a.latencyMs,
    bLatencyMs: b.latencyMs,
  };
}

export type B0ParityVerdict = "B0_PARITY_PASS" | "B0_PARITY_FAIL" | "BLOCKED_NO_HINDSIGHT_INDEX";

export interface B0ParityReport {
  verdict: B0ParityVerdict;
  bIndexedRecords: number;
  perQuery: QueryParityResult[];
  meanJaccard: number | null;
  reasoning: string;
}

/**
 * Runs the real comparison against live providers. Checks B's Hindsight
 * index size first ($0 — getStats() is a read) and short-circuits to
 * BLOCKED_NO_HINDSIGHT_INDEX rather than reporting a misleading PASS/FAIL
 * when B has never been paid-seeded — canonical-mirror rows alone (from
 * sync.ts) do not make content retrievable, only a real retain() call does.
 */
export async function runB0ParityCheck(
  providerA: HindsightResearchMemoryProvider,
  providerB: HindsightResearchMemoryProvider,
  queries: string[],
): Promise<B0ParityReport> {
  const bStats = await providerB.getStats();
  const bIndexedRecords = bStats.totalRecords ?? 0;

  if (bIndexedRecords === 0) {
    return {
      verdict: "BLOCKED_NO_HINDSIGHT_INDEX",
      bIndexedRecords,
      perQuery: [],
      meanJaccard: null,
      reasoning:
        "Memory B's Hindsight bank has 0 indexed records. Canonical-facts parity (sync.ts) is a separate, already-proven property — " +
        "this specifically means B has never been paid-seeded via provider.retain(), so there is nothing for it to retrieve yet. " +
        "Running scripts/memory-lab-seed-b.ts --confirm-paid-spend is required before this check can produce a real PASS/FAIL.",
    };
  }

  const perQuery: QueryParityResult[] = [];
  for (const query of queries) {
    const [aResult, bResult] = await Promise.all([providerA.recall(query), providerB.recall(query)]);
    perQuery.push(compareRecallResults(query, aResult, bResult));
  }

  const meanJaccard = perQuery.length ? perQuery.reduce((s, r) => s + r.jaccard, 0) / perQuery.length : null;
  // Non-determinism-aware threshold (contract §5: "nie wymagaj byte-identical
  // output, jeżeli provider jest niedeterministyczny") — a real, documented
  // number rather than an unexplained magic constant.
  const PARITY_JACCARD_THRESHOLD = 0.8;
  const verdict: B0ParityVerdict = meanJaccard !== null && meanJaccard >= PARITY_JACCARD_THRESHOLD ? "B0_PARITY_PASS" : "B0_PARITY_FAIL";

  return {
    verdict,
    bIndexedRecords,
    perQuery,
    meanJaccard,
    reasoning: `meanJaccard=${meanJaccard?.toFixed(3)} over ${queries.length} queries, threshold=${PARITY_JACCARD_THRESHOLD}`,
  };
}
