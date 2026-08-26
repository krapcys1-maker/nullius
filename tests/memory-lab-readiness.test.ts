import { describe, it, expect } from "vitest";
import { decideVerdict, longestSupersessionChainCount, READINESS_THRESHOLDS, type ReadinessMetrics } from "@/lib/memory-lab/readiness";

function metrics(overrides: Partial<ReadinessMetrics> = {}): ReadinessMetrics {
  return {
    canonicalRecords: 0,
    sourceRuns: 0,
    finalHypotheses: 0,
    verifiedEvidence: 0,
    negativeEvidence: 0,
    openQuestions: 0,
    runSummaries: 0,
    supersessionExamples: 0,
    contradictionExamples: 0,
    repeatedMechanismFamilies: 0,
    repeatedSourceIdFamilies: 0,
    dependencyChains: 0,
    decisionChains: 0,
    resolvedQuestions: 0,
    longHorizonCoverageDays: 0,
    oldestRecordAt: null,
    newestRecordAt: null,
    ...overrides,
  };
}

describe("Memory Lab — readiness verdict (pure logic)", () => {
  it("the real corpus this task was built against (102 records, 0 supersession, ~0.11 days span) is TOO_EARLY", () => {
    const result = decideVerdict(metrics({ canonicalRecords: 102, longHorizonCoverageDays: 0.11, supersessionExamples: 0, contradictionExamples: 0 }));
    expect(result.verdict).toBe("TOO_EARLY_FOR_MEANINGFUL_BENCHMARK");
    expect(result.recommendedBenchmarkMode).toBeNull();
  });

  it("below the record-count floor is TOO_EARLY even with a long time span", () => {
    const result = decideVerdict(metrics({ canonicalRecords: 10, longHorizonCoverageDays: 30 }));
    expect(result.verdict).toBe("TOO_EARLY_FOR_MEANINGFUL_BENCHMARK");
  });

  it("below the coverage-days floor is TOO_EARLY even with many records", () => {
    const result = decideVerdict(metrics({ canonicalRecords: 10_000, longHorizonCoverageDays: 0.01 }));
    expect(result.verdict).toBe("TOO_EARLY_FOR_MEANINGFUL_BENCHMARK");
  });

  it("clearing the static floor without clearing the longitudinal bar is READY_FOR_STATIC_BENCHMARK", () => {
    const result = decideVerdict(
      metrics({
        canonicalRecords: READINESS_THRESHOLDS.minRecordsForStatic,
        longHorizonCoverageDays: READINESS_THRESHOLDS.minCoverageDaysForStatic,
        supersessionExamples: 0,
        contradictionExamples: 0,
      }),
    );
    expect(result.verdict).toBe("READY_FOR_STATIC_BENCHMARK");
    expect(result.recommendedBenchmarkMode).toBe("MODE_A_STATIC");
  });

  it("clearing every longitudinal threshold is READY_FOR_LONGITUDINAL_BENCHMARK", () => {
    const result = decideVerdict(
      metrics({
        canonicalRecords: READINESS_THRESHOLDS.minRecordsForStatic,
        longHorizonCoverageDays: READINESS_THRESHOLDS.minCoverageDaysForLongitudinal,
        supersessionExamples: READINESS_THRESHOLDS.minSupersessionForLongitudinal,
        contradictionExamples: READINESS_THRESHOLDS.minContradictionForLongitudinal,
      }),
    );
    expect(result.verdict).toBe("READY_FOR_LONGITUDINAL_BENCHMARK");
    expect(result.recommendedBenchmarkMode).toBe("MODE_B_LONGITUDINAL");
  });

  it("one threshold short of longitudinal falls back to static, not longitudinal", () => {
    const result = decideVerdict(
      metrics({
        canonicalRecords: READINESS_THRESHOLDS.minRecordsForStatic,
        longHorizonCoverageDays: READINESS_THRESHOLDS.minCoverageDaysForLongitudinal,
        supersessionExamples: READINESS_THRESHOLDS.minSupersessionForLongitudinal - 1,
        contradictionExamples: READINESS_THRESHOLDS.minContradictionForLongitudinal,
      }),
    );
    expect(result.verdict).toBe("READY_FOR_STATIC_BENCHMARK");
  });

  it("always returns non-empty reasoning", () => {
    expect(decideVerdict(metrics()).reasoning.length).toBeGreaterThan(0);
    expect(decideVerdict(metrics({ canonicalRecords: 100_000, longHorizonCoverageDays: 100 })).reasoning.length).toBeGreaterThan(0);
  });
});

describe("Memory Lab — longestSupersessionChainCount (pure)", () => {
  it("returns 0 when nothing supersedes anything", () => {
    const m = new Map([
      ["a", null],
      ["b", null],
    ]);
    expect(longestSupersessionChainCount(m)).toBe(0);
  });

  it("counts a single A->B link as not a chain (length 1, not > 1)", () => {
    const m = new Map([
      ["a", "b"],
      ["b", null],
    ]);
    expect(longestSupersessionChainCount(m)).toBe(0);
  });

  it("counts a real chain A->B->C as one chain", () => {
    const m = new Map([
      ["a", "b"],
      ["b", "c"],
      ["c", null],
    ]);
    expect(longestSupersessionChainCount(m)).toBe(1);
  });

  it("never infinite-loops on a cycle (defensive — should not occur in real data)", () => {
    const m = new Map([
      ["a", "b"],
      ["b", "a"],
    ]);
    expect(() => longestSupersessionChainCount(m)).not.toThrow();
  });
});
