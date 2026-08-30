import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/db/prisma", () => ({
  prisma: { canonicalMemoryRecord: { findMany: vi.fn() } },
}));

import { selectFrozenQuerySet, aggregateB0ParityV2 } from "@/lib/memory-lab/parity-v2";
import type { QueryParityResult } from "@/lib/memory-lab/parity";
import { prisma } from "@/lib/db/prisma";

const findMany = prisma.canonicalMemoryRecord.findMany as unknown as ReturnType<typeof vi.fn>;

function makeRecords(counts: Record<string, number>) {
  const out: { dedupHash: string; memoryType: string; content: string }[] = [];
  for (const [type, count] of Object.entries(counts)) {
    for (let i = 0; i < count; i++) {
      out.push({ dedupHash: `${type}-${String(i).padStart(3, "0")}`, memoryType: type, content: `${type} content ${i}` });
    }
  }
  return out;
}

describe("Memory Lab — selectFrozenQuerySet (deterministic stratified sampling)", () => {
  beforeEach(() => findMany.mockReset());

  it("is fully deterministic — identical input always produces identical output", async () => {
    const records = makeRecords({ VERIFIED_EVIDENCE: 25, FINAL_HYPOTHESIS: 22, OPEN_QUESTION: 24, RUN_SUMMARY: 7, NEGATIVE_EVIDENCE: 24 });
    findMany.mockResolvedValue(records);
    const a = await selectFrozenQuerySet(24);
    const b = await selectFrozenQuerySet(24);
    expect(a).toEqual(b);
  });

  it("stratifies proportionally across memoryTypes — no type is skipped, no type dominates", async () => {
    const records = makeRecords({ VERIFIED_EVIDENCE: 25, FINAL_HYPOTHESIS: 22, OPEN_QUESTION: 24, RUN_SUMMARY: 7, NEGATIVE_EVIDENCE: 24 });
    findMany.mockResolvedValue(records);
    const selected = await selectFrozenQuerySet(24);

    const byType = new Map<string, number>();
    for (const q of selected) byType.set(q.memoryType, (byType.get(q.memoryType) ?? 0) + 1);

    expect(byType.size).toBe(5); // every type represented
    for (const count of byType.values()) expect(count).toBeGreaterThan(0);
    // RUN_SUMMARY (7/102, smallest share) should get noticeably fewer than
    // VERIFIED_EVIDENCE (25/102, largest share) — proportionality holds.
    expect(byType.get("RUN_SUMMARY")!).toBeLessThan(byType.get("VERIFIED_EVIDENCE")!);
  });

  it("total selected count lands near the target (within stratification rounding)", async () => {
    const records = makeRecords({ VERIFIED_EVIDENCE: 25, FINAL_HYPOTHESIS: 22, OPEN_QUESTION: 24, RUN_SUMMARY: 7, NEGATIVE_EVIDENCE: 24 });
    findMany.mockResolvedValue(records);
    const selected = await selectFrozenQuerySet(24);
    expect(selected.length).toBeGreaterThanOrEqual(20);
    expect(selected.length).toBeLessThanOrEqual(30);
  });

  it("never selects the same dedupHash twice", async () => {
    const records = makeRecords({ VERIFIED_EVIDENCE: 25, FINAL_HYPOTHESIS: 22, OPEN_QUESTION: 24, RUN_SUMMARY: 7, NEGATIVE_EVIDENCE: 24 });
    findMany.mockResolvedValue(records);
    const selected = await selectFrozenQuerySet(24);
    const hashes = selected.map((q) => q.dedupHash);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it("uses systematic (spread) sampling, not just the first N — selected indices span the full sorted range of a large type", async () => {
    const records = makeRecords({ VERIFIED_EVIDENCE: 100 });
    findMany.mockResolvedValue(records);
    const selected = await selectFrozenQuerySet(10); // quota for this single type ~10
    const indices = selected.map((q) => Number(q.dedupHash.split("-")[1]));
    // If this were "just take the first N", every index would be < 10.
    // Systematic sampling should include indices from well into the back half too.
    expect(Math.max(...indices)).toBeGreaterThan(50);
  });
});

function item(id: string, ids: string[] = [], aOnly: string[] = [], bOnly: string[] = []): QueryParityResult {
  return {
    query: id,
    aIds: ids,
    bIds: ids,
    overlapCount: 0,
    jaccard: 0,
    rankDifferences: [],
    aOnly,
    bOnly,
    aContextTokensEstimate: 0,
    bContextTokensEstimate: 0,
    aLatencyMs: 0,
    bLatencyMs: 0,
  };
}

describe("Memory Lab — aggregateB0ParityV2 (pure)", () => {
  it("computes mean and median jaccard correctly, including for an even-length sample", () => {
    const perQuery = [0.2, 0.4, 0.6, 0.8].map((j, i) => ({ ...item(`q${i}`), jaccard: j }));
    const report = aggregateB0ParityV2(perQuery, 100);
    expect(report.meanJaccard).toBeCloseTo(0.5);
    expect(report.medianJaccard).toBeCloseTo(0.5); // (0.4+0.6)/2
  });

  it("top1AgreementRate counts agreement only when the first id truly matches, and does not score a both-empty query at all", () => {
    // This metric used to count `(undefined === undefined)` as agreement, so a
    // query where neither side retrieved anything raised the rate. A run in
    // which retrieval collapsed on every query scored 1.000. Both-empty
    // queries (jaccard === null, set by parity.ts) are now excluded from the
    // denominator and reported as bothEmptyQueryCount instead.
    const perQuery = [
      { ...item("q1"), aIds: ["a", "b"], bIds: ["a", "c"], jaccard: 0.5 }, // agree on top-1
      { ...item("q2"), aIds: ["x"], bIds: ["y"], jaccard: 0 }, // disagree
      { ...item("q3"), aIds: [], bIds: [], jaccard: null }, // both empty -> not scored
    ];
    const report = aggregateB0ParityV2(perQuery, 100);
    expect(report.top1AgreementRate).toBeCloseTo(1 / 2); // 1 of the 2 SCORED queries
    expect(report.bothEmptyQueryCount).toBe(1);
    expect(report.scoredQueryCount).toBe(2);
    expect(report.queryCount).toBe(3);
  });

  it("a run where every query collapsed reports zero scored queries, not perfect agreement", () => {
    const perQuery = [
      { ...item("q1"), aIds: [], bIds: [], jaccard: null },
      { ...item("q2"), aIds: [], bIds: [], jaccard: null },
    ];
    const report = aggregateB0ParityV2(perQuery, 100);
    expect(report.scoredQueryCount).toBe(0);
    expect(report.bothEmptyQueryCount).toBe(2);
    expect(report.meanJaccard).toBe(0);
    expect(report.top1AgreementRate).toBe(0);
    expect(report.overlapAtK.every((o) => o.rate === 0)).toBe(true);
  });

  it("overlapAtK computes per-k overlap rate correctly", () => {
    const perQuery = [{ ...item("q1"), aIds: ["1", "2", "3"], bIds: ["1", "2", "9"] }];
    const report = aggregateB0ParityV2(perQuery, 100);
    const k1 = report.overlapAtK.find((o) => o.k === 1)!;
    const k3 = report.overlapAtK.find((o) => o.k === 3)!;
    expect(k1.rate).toBe(1); // top-1 both "1"
    expect(k3.rate).toBeCloseTo(2 / 3); // 2 of 3 overlap
  });

  it("tailOnlyDifferenceRate is true only when every differing item sits at the strict last rank", () => {
    const tailOnly = { ...item("q1"), aIds: ["1", "2", "3"], bIds: ["1", "2", "4"], aOnly: ["3"], bOnly: ["4"] };
    const midDiff = { ...item("q2"), aIds: ["1", "9", "3"], bIds: ["1", "2", "3"], aOnly: ["9"], bOnly: ["2"] };
    const report = aggregateB0ParityV2([tailOnly, midDiff], 100);
    expect(report.tailOnlyDifferenceRate).toBeCloseTo(0.5); // only tailOnly qualifies
  });

  it("directionalBias reports NONE when A-only and B-only counts are close", () => {
    const perQuery = [
      { ...item("q1"), aOnly: ["x"], bOnly: ["y"] },
      { ...item("q2"), aOnly: ["z"], bOnly: ["w"] },
    ];
    const report = aggregateB0ParityV2(perQuery, 100);
    expect(report.directionalBias.direction).toBe("NONE");
  });

  it("directionalBias reports A_FINDS_MORE_UNIQUE when A consistently has more exclusive results", () => {
    const perQuery = [
      { ...item("q1"), aOnly: ["a1", "a2", "a3"], bOnly: [] },
      { ...item("q2"), aOnly: ["a4", "a5", "a6"], bOnly: [] },
    ];
    const report = aggregateB0ParityV2(perQuery, 100);
    expect(report.directionalBias.direction).toBe("A_FINDS_MORE_UNIQUE");
  });

  it("systematicLoss flags a dedupHash missing from B across 2+ different queries, not a single-query fluke", () => {
    const perQuery = [
      { ...item("q1"), aOnly: ["chronic-miss", "one-off-1"] },
      { ...item("q2"), aOnly: ["chronic-miss", "one-off-2"] },
      { ...item("q3"), aOnly: ["one-off-3"] },
    ];
    const report = aggregateB0ParityV2(perQuery, 100);
    expect(report.systematicLoss.consistentlyMissingFromB).toEqual(["chronic-miss"]);
  });

  it("returns honest zeros for an empty query set rather than NaN", () => {
    const report = aggregateB0ParityV2([], 0);
    expect(report.meanJaccard).toBe(0);
    expect(report.medianJaccard).toBe(0);
    expect(report.top1AgreementRate).toBe(0);
    expect(Number.isNaN(report.meanJaccard)).toBe(false);
  });
});
