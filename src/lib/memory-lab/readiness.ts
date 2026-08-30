/**
 * Data-maturity readiness checker (contract §17-20, docs/memory-lab/READINESS.md).
 *
 * Deterministic, zero-LLM, $0: every metric here is a plain count or group-by
 * over CanonicalMemoryRecord (Memory A's live table — READ ONLY, same as
 * snapshot.ts). No network call, no model call. Thresholds are an
 * operational heuristic, not a scientific boundary (contract §18) —
 * documented explicitly, not hidden inside a magic number.
 */
import { prisma } from "@/lib/db/prisma";
import type { BenchmarkRegime } from "./benchmark-schema";

export interface ReadinessMetrics {
  canonicalRecords: number;
  sourceRuns: number;
  finalHypotheses: number;
  verifiedEvidence: number;
  negativeEvidence: number;
  openQuestions: number;
  runSummaries: number;
  supersessionExamples: number;
  /** Proxy: records whose free-text `evidenceStatus` field is exactly "contradicts". No semantic contradiction detection — see module docblock. */
  contradictionExamples: number;
  /** Proxy: non-null `mechanism` values shared by 2+ records. */
  repeatedMechanismFamilies: number;
  /** Proxy: non-null `sourceId` values shared by 2+ records (e.g. multiple evidence rows citing the same paper). */
  repeatedSourceIdFamilies: number;
  /** Proxy: supersedes chains of length > 1 (A supersedes B supersedes C, etc.). 0 when nothing chains beyond a single link. */
  dependencyChains: number;
  /** Proxy: supersedes chains restricted to decision-type records (FINAL_HYPOTHESIS/REJECTED_HYPOTHESIS) — a narrower, domain-specific slice of dependencyChains, added phase 2 (contract §19's separate "decisionChains" field). */
  decisionChains: number;
  /** Proxy: OPEN_QUESTION records with a non-null supersededBy — something else in the store was later recorded as resolving/replacing them. 0 when nothing links back to an open question yet. */
  resolvedQuestions: number;
  /** Wall-clock span between the oldest and newest record, in days. */
  longHorizonCoverageDays: number;
  oldestRecordAt: Date | null;
  newestRecordAt: Date | null;
}

export const READINESS_THRESHOLDS = {
  /** Below this record count, nothing here is worth benchmarking regardless of other signals. */
  minRecordsForStatic: 300,
  /** Below this many days of real spread, "long-horizon" claims aren't meaningful yet. */
  minCoverageDaysForStatic: 3,
  minSupersessionForLongitudinal: 5,
  minContradictionForLongitudinal: 3,
  minCoverageDaysForLongitudinal: 14,
} as const;

export type ReadinessVerdict = "READY_FOR_STATIC_BENCHMARK" | "READY_FOR_LONGITUDINAL_BENCHMARK" | "TOO_EARLY_FOR_MEANINGFUL_BENCHMARK";

export interface ReadinessResult {
  metrics: ReadinessMetrics;
  verdict: ReadinessVerdict;
  recommendedBenchmarkMode: "MODE_A_STATIC" | "MODE_B_LONGITUDINAL" | null;
  reasoning: string[];
  /**
   * BenchmarkRegime names for which this store currently holds ZERO gold
   * data. A benchmark scores 0 on these regimes and that 0 is not a result:
   * it says the regime had nothing to test, not that the system under test
   * failed it.
   *
   * The verdict is a record-count-and-calendar-spread gate; it says nothing
   * about which regimes are populated, even though every count needed to
   * answer that is already in `metrics` and was being discarded. A run that
   * spends money benchmarking SUPERSESSION against a store with zero
   * supersession examples produces a confident, wrong number.
   */
  unmeasurableRegimes: BenchmarkRegime[];
}

/**
 * Which regimes are structurally untestable given these metrics. Pure; only
 * covers the regimes whose gold data ReadinessMetrics actually counts —
 * regimes not listed here are not thereby measurable, only unassessed by
 * this function.
 */
export function unmeasurableRegimesFor(metrics: ReadinessMetrics): BenchmarkRegime[] {
  const out: BenchmarkRegime[] = [];
  if (metrics.canonicalRecords === 0) out.push("SINGLE_HOP", "LONG_TAIL", "DISTRACTION");
  if (metrics.supersessionExamples === 0) out.push("SUPERSESSION", "STALE_STATE");
  if (metrics.contradictionExamples === 0) out.push("CONTRADICTION");
  if (metrics.negativeEvidence === 0) out.push("FAILURE_RECALL");
  if (metrics.finalHypotheses === 0) out.push("DECISION_RATIONALE");
  if (metrics.dependencyChains === 0) out.push("DEPENDENCY");
  if (metrics.repeatedSourceIdFamilies === 0) out.push("PROVENANCE");
  if (metrics.repeatedMechanismFamilies === 0) out.push("ENTITY_ASSOCIATION");
  if (metrics.sourceRuns < 2) out.push("DUPLICATE_WORK");
  if (metrics.longHorizonCoverageDays === 0) out.push("TEMPORAL");
  return out;
}

function countGroupsWithMultipleMembers(values: (string | null)[]): number {
  const counts = new Map<string, number>();
  for (const v of values) {
    if (v === null) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  let groups = 0;
  for (const count of counts.values()) if (count > 1) groups++;
  return groups;
}

/** Longest chain reachable by following `supersedes` pointers, for any starting record. Pure function of the (dedupHash -> supersedes) map — no I/O. */
export function longestSupersessionChainCount(bySupersedes: Map<string, string | null>): number {
  let chains = 0;
  for (const [id] of bySupersedes) {
    let cur: string | null = id;
    let length = 0;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const next: string | null = bySupersedes.get(cur) ?? null;
      if (!next) break;
      length++;
      cur = next;
    }
    if (length > 1) chains++;
  }
  return chains;
}

export async function computeReadinessMetrics(): Promise<ReadinessMetrics> {
  const records = await prisma.canonicalMemoryRecord.findMany({
    select: {
      dedupHash: true,
      memoryType: true,
      runId: true,
      mechanism: true,
      sourceId: true,
      evidenceStatus: true,
      supersedes: true,
      supersededBy: true,
      createdAt: true,
    },
  });

  const distinctRuns = new Set(records.map((r) => r.runId).filter((v): v is string => v !== null));
  const supersessionExamples = records.filter((r) => r.supersedes !== null || r.supersededBy !== null).length;
  const contradictionExamples = records.filter((r) => (r.evidenceStatus ?? "").toLowerCase() === "contradicts").length;
  const repeatedMechanismFamilies = countGroupsWithMultipleMembers(records.map((r) => r.mechanism));
  const repeatedSourceIdFamilies = countGroupsWithMultipleMembers(records.map((r) => r.sourceId));

  const bySupersedes = new Map(records.map((r) => [r.dedupHash, r.supersedes]));
  const dependencyChains = longestSupersessionChainCount(bySupersedes);

  const DECISION_TYPES = new Set(["FINAL_HYPOTHESIS", "REJECTED_HYPOTHESIS"]);
  const bySupersedesDecisionsOnly = new Map(
    records.filter((r) => DECISION_TYPES.has(r.memoryType)).map((r) => [r.dedupHash, r.supersedes]),
  );
  const decisionChains = longestSupersessionChainCount(bySupersedesDecisionsOnly);

  const resolvedQuestions = records.filter((r) => r.memoryType === "OPEN_QUESTION" && r.supersededBy !== null).length;

  const sorted = [...records].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const oldestRecordAt = sorted[0]?.createdAt ?? null;
  const newestRecordAt = sorted[sorted.length - 1]?.createdAt ?? null;
  const longHorizonCoverageDays =
    oldestRecordAt && newestRecordAt ? (newestRecordAt.getTime() - oldestRecordAt.getTime()) / (1000 * 60 * 60 * 24) : 0;

  const byType = (t: string) => records.filter((r) => r.memoryType === t).length;

  return {
    canonicalRecords: records.length,
    sourceRuns: distinctRuns.size,
    finalHypotheses: byType("FINAL_HYPOTHESIS"),
    verifiedEvidence: byType("VERIFIED_EVIDENCE"),
    negativeEvidence: byType("NEGATIVE_EVIDENCE"),
    openQuestions: byType("OPEN_QUESTION"),
    runSummaries: byType("RUN_SUMMARY"),
    supersessionExamples,
    contradictionExamples,
    repeatedMechanismFamilies,
    repeatedSourceIdFamilies,
    dependencyChains,
    decisionChains,
    resolvedQuestions,
    longHorizonCoverageDays,
    oldestRecordAt,
    newestRecordAt,
  };
}

/** Pure — takes metrics, returns a verdict. Unit-tested directly with synthetic inputs (tests/memory-lab-readiness.test.ts) so the threshold logic doesn't require a database to verify. */
export function decideVerdict(metrics: ReadinessMetrics): ReadinessResult {
  const t = READINESS_THRESHOLDS;
  const reasoning: string[] = [];
  const unmeasurableRegimes = unmeasurableRegimesFor(metrics);
  if (unmeasurableRegimes.length > 0) {
    reasoning.push(
      `${unmeasurableRegimes.length} benchmark regime(s) have ZERO gold data in this store and cannot be scored — ` +
        `a 0 on them would mean "nothing to test", not "the system failed": ${unmeasurableRegimes.join(", ")}`,
    );
  }

  const meetsStaticFloor = metrics.canonicalRecords >= t.minRecordsForStatic && metrics.longHorizonCoverageDays >= t.minCoverageDaysForStatic;
  if (!meetsStaticFloor) {
    reasoning.push(
      `canonicalRecords=${metrics.canonicalRecords} (need >=${t.minRecordsForStatic}) and/or longHorizonCoverageDays=${metrics.longHorizonCoverageDays.toFixed(2)} (need >=${t.minCoverageDaysForStatic}) below the static-benchmark floor`,
    );
    return { metrics, verdict: "TOO_EARLY_FOR_MEANINGFUL_BENCHMARK", recommendedBenchmarkMode: null, reasoning, unmeasurableRegimes };
  }

  const meetsLongitudinalBar =
    metrics.supersessionExamples >= t.minSupersessionForLongitudinal &&
    metrics.contradictionExamples >= t.minContradictionForLongitudinal &&
    metrics.longHorizonCoverageDays >= t.minCoverageDaysForLongitudinal;

  if (meetsLongitudinalBar) {
    reasoning.push(
      `supersessionExamples=${metrics.supersessionExamples}, contradictionExamples=${metrics.contradictionExamples}, longHorizonCoverageDays=${metrics.longHorizonCoverageDays.toFixed(2)} all clear the longitudinal bar`,
    );
    return { metrics, verdict: "READY_FOR_LONGITUDINAL_BENCHMARK", recommendedBenchmarkMode: "MODE_B_LONGITUDINAL", reasoning, unmeasurableRegimes };
  }

  reasoning.push(
    `static floor met (canonicalRecords=${metrics.canonicalRecords}, coverage=${metrics.longHorizonCoverageDays.toFixed(2)}d) but longitudinal bar not met: supersessionExamples=${metrics.supersessionExamples} (need >=${t.minSupersessionForLongitudinal}), contradictionExamples=${metrics.contradictionExamples} (need >=${t.minContradictionForLongitudinal}), coverage need >=${t.minCoverageDaysForLongitudinal}d`,
  );
  return { metrics, verdict: "READY_FOR_STATIC_BENCHMARK", recommendedBenchmarkMode: "MODE_A_STATIC", reasoning, unmeasurableRegimes };
}

export async function checkReadiness(): Promise<ReadinessResult> {
  const metrics = await computeReadinessMetrics();
  return decideVerdict(metrics);
}
