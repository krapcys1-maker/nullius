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
  /**
   * NULL when neither side returned anything.
   *
   * This used to be `union.size === 0 ? 1 : ...` — two empty results scored as
   * perfect agreement. A query on which retrieval collapsed entirely therefore
   * contributed 1.0 to meanJaccard, and a run where EVERY query collapsed
   * scored 1.0 overall and reported B0_PARITY_PASS. Nothing had been
   * retrieved, compared, or agreed on. Null instead of a number, so the
   * absence of a measurement cannot be averaged into one; every rate computed
   * from these results excludes nulls and counts them separately.
   */
  jaccard: number | null;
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
    jaccard: union.size === 0 ? null : overlapCount / union.size,
    rankDifferences,
    aOnly: aIds.filter((id) => !bSet.has(id)),
    bOnly: bIds.filter((id) => !aSet.has(id)),
    aContextTokensEstimate: estimateTokens(a.items),
    bContextTokensEstimate: estimateTokens(b.items),
    aLatencyMs: a.latencyMs,
    bLatencyMs: b.latencyMs,
  };
}

export type B0ParityVerdict =
  | "B0_PARITY_PASS"
  | "B0_PARITY_FAIL"
  | "BLOCKED_NO_HINDSIGHT_INDEX"
  /**
   * B's index size could not be read at all. getStats() catches every error
   * and returns `{ providerName }` with totalRecords undefined, so `?? 0` used
   * to turn "we could not ask" into "it contains nothing" — and the
   * BLOCKED_NO_HINDSIGHT_INDEX text then asserted why it was empty and told
   * the reader to spend real money re-seeding a bank that may well be full.
   */
  | "BLOCKED_STATS_UNAVAILABLE"
  /**
   * Every query returned nothing on BOTH sides. Not agreement — no retrieval
   * happened, so there is nothing to agree about.
   */
  | "BLOCKED_NO_RETRIEVAL";

export interface B0ParityReport {
  verdict: B0ParityVerdict;
  /** Null when B's stats call failed — distinct from 0, which means the bank answered and is empty. */
  bIndexedRecords: number | null;
  perQuery: QueryParityResult[];
  /** Mean over the queries that actually retrieved something on at least one side. Null when there were none. */
  meanJaccard: number | null;
  /** Queries where both sides returned nothing, excluded from meanJaccard and reported here instead of being scored as agreement. */
  bothEmptyQueryCount: number;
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

  // "We could not ask" is not "it is empty". getStats() swallows every error
  // and returns totalRecords undefined; the old `?? 0` collapsed that into the
  // BLOCKED_NO_HINDSIGHT_INDEX branch, whose text confidently explains that B
  // was never paid-seeded and instructs the reader to run a paid seed script.
  // Hindsight being unreachable for ten seconds produced that same sentence.
  if (bStats.totalRecords === undefined) {
    return {
      verdict: "BLOCKED_STATS_UNAVAILABLE",
      bIndexedRecords: null,
      perQuery: [],
      meanJaccard: null,
      bothEmptyQueryCount: 0,
      reasoning:
        "Memory B's bank stats could not be read (getStats() reported no totalRecords — the call failed, see the MemoryOperation error row). " +
        "This says nothing about how many records B holds: it may be fully seeded. Do NOT re-seed on the strength of this result; " +
        "check that Hindsight is reachable at MEMORY_LAB_HINDSIGHT_BASE_URL and re-run.",
    };
  }

  const bIndexedRecords = bStats.totalRecords;

  if (bIndexedRecords === 0) {
    return {
      verdict: "BLOCKED_NO_HINDSIGHT_INDEX",
      bIndexedRecords,
      perQuery: [],
      meanJaccard: null,
      bothEmptyQueryCount: 0,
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

  // Only queries where at least one side retrieved something can carry a
  // score. A both-empty query is counted, not averaged — see
  // QueryParityResult.jaccard.
  const scored = perQuery.filter((r): r is QueryParityResult & { jaccard: number } => r.jaccard !== null);
  const bothEmptyQueryCount = perQuery.length - scored.length;
  const meanJaccard = scored.length ? scored.reduce((s, r) => s + r.jaccard, 0) / scored.length : null;

  if (meanJaccard === null) {
    return {
      verdict: "BLOCKED_NO_RETRIEVAL",
      bIndexedRecords,
      perQuery,
      meanJaccard: null,
      bothEmptyQueryCount,
      reasoning:
        `Neither Memory A nor Memory B returned anything on any of the ${queries.length} queries ` +
        `(${bothEmptyQueryCount} both-empty). Total retrieval collapse is not agreement — it used to score ` +
        `meanJaccard=1.000 and report B0_PARITY_PASS. There is no parity result here, only a retrieval failure to investigate.`,
    };
  }

  // Non-determinism-aware threshold (contract §5: "nie wymagaj byte-identical
  // output, jeżeli provider jest niedeterministyczny") — a real, documented
  // number rather than an unexplained magic constant.
  const PARITY_JACCARD_THRESHOLD = 0.8;
  const verdict: B0ParityVerdict = meanJaccard >= PARITY_JACCARD_THRESHOLD ? "B0_PARITY_PASS" : "B0_PARITY_FAIL";

  return {
    verdict,
    bIndexedRecords,
    perQuery,
    meanJaccard,
    bothEmptyQueryCount,
    reasoning:
      `meanJaccard=${meanJaccard.toFixed(3)} over ${scored.length} scored queries of ${queries.length}, ` +
      `threshold=${PARITY_JACCARD_THRESHOLD}` +
      (bothEmptyQueryCount > 0
        ? `; ${bothEmptyQueryCount} query/queries returned nothing on both sides and were excluded rather than scored as agreement`
        : ""),
  };
}
