import { describe, it, expect, vi } from "vitest";
import { compareRecallResults, runB0ParityCheck } from "@/lib/memory-lab/parity";
import type { RecallResultItem } from "@/lib/research-memory/types";

function item(id: string, content = "x"): RecallResultItem {
  return { record: { id, memoryType: "VERIFIED_EVIDENCE", content, timestamp: "2026-01-01T00:00:00Z" } };
}

describe("Memory Lab — compareRecallResults (pure)", () => {
  it("regression: compares on canonical dedupHash (from tags), not Hindsight's own bank-scoped record.id — found live: the first real post-seed parity run showed a false 0.0 jaccard on every query because two DIFFERENT banks assign two DIFFERENT internal ids to the SAME canonical content", () => {
    const aItem: RecallResultItem = {
      record: { id: "a-bank-internal-uuid-111", memoryType: "VERIFIED_EVIDENCE", content: "same content", timestamp: "2026-01-01T00:00:00Z", tags: ["dedup:shared-canonical-hash"] },
    };
    const bItem: RecallResultItem = {
      record: { id: "b-bank-internal-uuid-999", memoryType: "VERIFIED_EVIDENCE", content: "same content", timestamp: "2026-01-01T00:00:00Z", tags: ["dedup:shared-canonical-hash"] },
    };
    const result = compareRecallResults("q", { items: [aItem], latencyMs: 5 }, { items: [bItem], latencyMs: 5 });

    // Different record.ids (as two independent banks would actually produce)
    expect(aItem.record.id).not.toBe(bItem.record.id);
    // ...but the comparison correctly recognizes them as the same canonical record.
    expect(result.overlapCount).toBe(1);
    expect(result.jaccard).toBe(1);
    expect(result.aIds).toEqual(["shared-canonical-hash"]);
    expect(result.bIds).toEqual(["shared-canonical-hash"]);
  });

  it("regression: jaccard never exceeds 1 even when the same canonical record appears multiple times in one side's raw items — found live: Hindsight's retain() produces both an 'observation' and a derived 'world' fact per record (docs/RESEARCH_MEMORY_ARCHITECTURE.md §4), both recalled, so a real recall's raw item list legitimately contains duplicate canonical ids; the first real post-fix parity run produced jaccard=3 before this dedup was added", () => {
    const dupItem = (id: string): RecallResultItem => ({
      record: { id: `hindsight-node-${Math.random()}`, memoryType: "VERIFIED_EVIDENCE", content: "x", timestamp: "2026-01-01T00:00:00Z", tags: [`dedup:${id}`] },
    });
    // "h1" appears twice on the A side (observation + world fact), "h2" three times on B.
    const a = { items: [dupItem("h1"), dupItem("h1"), dupItem("h2")], latencyMs: 5 };
    const b = { items: [dupItem("h1"), dupItem("h2"), dupItem("h2"), dupItem("h2")], latencyMs: 5 };
    const result = compareRecallResults("q", a, b);

    expect(result.jaccard).toBeLessThanOrEqual(1);
    expect(result.aIds).toEqual(["h1", "h2"]); // deduped, first-occurrence order
    expect(result.bIds).toEqual(["h1", "h2"]);
    expect(result.overlapCount).toBe(2);
    expect(result.jaccard).toBe(1);
  });

  it("perfect overlap: jaccard=1, no rank differences, no A-only/B-only", () => {
    const a = { items: [item("1"), item("2")], latencyMs: 10 };
    const b = { items: [item("1"), item("2")], latencyMs: 12 };
    const result = compareRecallResults("q", a, b);
    expect(result.jaccard).toBe(1);
    expect(result.overlapCount).toBe(2);
    expect(result.rankDifferences).toEqual([]);
    expect(result.aOnly).toEqual([]);
    expect(result.bOnly).toEqual([]);
  });

  it("zero overlap: jaccard=0, everything is A-only or B-only", () => {
    const a = { items: [item("1")], latencyMs: 10 };
    const b = { items: [item("2")], latencyMs: 10 };
    const result = compareRecallResults("q", a, b);
    expect(result.jaccard).toBe(0);
    expect(result.overlapCount).toBe(0);
    expect(result.aOnly).toEqual(["1"]);
    expect(result.bOnly).toEqual(["2"]);
  });

  it("partial overlap with items unique to BOTH sides: jaccard = |intersection|/|union|, not overlapCount/|A| — the case that actually distinguishes the two formulas (found missing by an adversarial audit of this test file)", () => {
    // a=[1,2], b=[2,3]: overlap={2}, union={1,2,3}. Correct jaccard = 1/3.
    // A denominator bug (overlapCount / aIds.length) would instead give 1/2
    // — every other case in this file happens to make |A| == |A∪B|, which
    // hides that bug. This case doesn't.
    const a = { items: [item("1"), item("2")], latencyMs: 10 };
    const b = { items: [item("2"), item("3")], latencyMs: 10 };
    const result = compareRecallResults("q", a, b);
    expect(result.overlapCount).toBe(1);
    expect(result.jaccard).toBeCloseTo(1 / 3);
    expect(result.jaccard).not.toBeCloseTo(1 / 2);
  });

  it("both empty: jaccard is NULL, not 1 — neither side retrieved anything, so there is nothing to agree about", () => {
    // This used to be defined as 1 ("perfect agreement on 'nothing'"), which
    // meant a query where retrieval collapsed entirely contributed a perfect
    // score, and a run where EVERY query collapsed reported B0_PARITY_PASS.
    const result = compareRecallResults("q", { items: [], latencyMs: 5 }, { items: [], latencyMs: 5 });
    expect(result.jaccard).toBeNull();
  });

  it("one side empty is still a real, scoreable disagreement — only both-empty is unmeasurable", () => {
    const result = compareRecallResults("q", { items: [item("1")], latencyMs: 5 }, { items: [], latencyMs: 5 });
    expect(result.jaccard).toBe(0);
  });

  it("detects a rank difference when the same id appears at a different position", () => {
    const a = { items: [item("1"), item("2")], latencyMs: 10 };
    const b = { items: [item("2"), item("1")], latencyMs: 10 };
    const result = compareRecallResults("q", a, b);
    expect(result.rankDifferences).toHaveLength(2);
    expect(result.rankDifferences.find((r) => r.id === "1")).toEqual({ id: "1", rankA: 0, rankB: 1 });
  });

  it("estimates context tokens from content length, roughly 4 chars/token", () => {
    const a = { items: [item("1", "a".repeat(400))], latencyMs: 1 };
    const b = { items: [], latencyMs: 1 };
    const result = compareRecallResults("q", a, b);
    expect(result.aContextTokensEstimate).toBe(100);
    expect(result.bContextTokensEstimate).toBe(0);
  });
});

describe("Memory Lab — runB0ParityCheck (live-provider orchestration)", () => {
  it("returns BLOCKED_NO_HINDSIGHT_INDEX without attempting any query when B's Hindsight bank is empty — never reports a misleading PASS/FAIL", async () => {
    const providerA = { recall: vi.fn(), getStats: vi.fn() } as never;
    const providerB = { recall: vi.fn(), getStats: vi.fn().mockResolvedValue({ totalRecords: 0, providerName: "hindsight" }) } as never;

    const report = await runB0ParityCheck(providerA, providerB, ["query 1", "query 2"]);

    expect(report.verdict).toBe("BLOCKED_NO_HINDSIGHT_INDEX");
    expect(report.perQuery).toEqual([]);
    expect(report.meanJaccard).toBeNull();
    // No recall() should ever fire — no point querying an index we already
    // know is empty, and no reason to spend the round-trip.
    expect((providerA as { recall: ReturnType<typeof vi.fn> }).recall).not.toHaveBeenCalled();
    expect((providerB as { recall: ReturnType<typeof vi.fn> }).recall).not.toHaveBeenCalled();
  });

  it("runs real comparisons and reaches B0_PARITY_PASS when B's index is populated and results agree", async () => {
    const recallResult = { items: [item("1"), item("2")], latencyMs: 5, empty: false };
    const providerA = { recall: vi.fn().mockResolvedValue(recallResult), getStats: vi.fn() } as never;
    const providerB = {
      recall: vi.fn().mockResolvedValue(recallResult),
      getStats: vi.fn().mockResolvedValue({ totalRecords: 42, providerName: "hindsight" }),
    } as never;

    const report = await runB0ParityCheck(providerA, providerB, ["q1"]);

    expect(report.verdict).toBe("B0_PARITY_PASS");
    expect(report.meanJaccard).toBe(1);
  });

  /**
   * Found 2026-08-30. getStats() catches every error and returns
   * `{ providerName }` with totalRecords undefined; `?? 0` turned "we could
   * not ask" into "it contains nothing", and the BLOCKED_NO_HINDSIGHT_INDEX
   * text then asserted that B had never been paid-seeded and told the reader
   * to run a paid seed script. Hindsight being unreachable for ten seconds
   * produced that same instruction against a possibly-full bank.
   */
  it("returns BLOCKED_STATS_UNAVAILABLE, not BLOCKED_NO_HINDSIGHT_INDEX, when B's stats call failed", async () => {
    const providerA = { recall: vi.fn(), getStats: vi.fn() } as never;
    // Exactly what HindsightResearchMemoryProvider.getStats() returns from its catch.
    const providerB = { recall: vi.fn(), getStats: vi.fn().mockResolvedValue({ providerName: "hindsight" }) } as never;

    const report = await runB0ParityCheck(providerA, providerB, ["q1"]);

    expect(report.verdict).toBe("BLOCKED_STATS_UNAVAILABLE");
    expect(report.bIndexedRecords).toBeNull(); // not 0 — 0 is an answer, this is the absence of one
    expect(report.reasoning).toContain("Do NOT re-seed");
    expect((providerB as { recall: ReturnType<typeof vi.fn> }).recall).not.toHaveBeenCalled();
  });

  it("returns BLOCKED_NO_RETRIEVAL when every query came back empty on BOTH sides — total collapse is not agreement", async () => {
    const empty = { items: [], latencyMs: 5, empty: true };
    const providerA = { recall: vi.fn().mockResolvedValue(empty), getStats: vi.fn() } as never;
    const providerB = {
      recall: vi.fn().mockResolvedValue(empty),
      getStats: vi.fn().mockResolvedValue({ totalRecords: 42, providerName: "hindsight" }),
    } as never;

    const report = await runB0ParityCheck(providerA, providerB, ["q1", "q2"]);

    // Before the fix each of these scored jaccard=1 and the run reported PASS.
    expect(report.verdict).toBe("BLOCKED_NO_RETRIEVAL");
    expect(report.meanJaccard).toBeNull();
    expect(report.bothEmptyQueryCount).toBe(2);
  });

  it("excludes both-empty queries from meanJaccard instead of scoring them as agreement", async () => {
    const nonEmpty = { items: [item("1")], latencyMs: 5, empty: false };
    const empty = { items: [], latencyMs: 5, empty: true };
    const providerA = { recall: vi.fn().mockResolvedValueOnce(nonEmpty).mockResolvedValueOnce(empty), getStats: vi.fn() } as never;
    const providerB = {
      recall: vi.fn().mockResolvedValueOnce({ items: [item("2")], latencyMs: 5, empty: false }).mockResolvedValueOnce(empty),
      getStats: vi.fn().mockResolvedValue({ totalRecords: 42, providerName: "hindsight" }),
    } as never;

    const report = await runB0ParityCheck(providerA, providerB, ["q1", "q2"]);

    // q1 disagrees completely (0), q2 is unmeasurable. Mean over the one
    // scored query is 0 — averaging the old vacuous 1.0 in gave 0.5 and turned
    // a total miss into "half agreement".
    expect(report.meanJaccard).toBe(0);
    expect(report.bothEmptyQueryCount).toBe(1);
    expect(report.verdict).toBe("B0_PARITY_FAIL");
  });

  it("reaches B0_PARITY_FAIL when B's index is populated but results diverge heavily", async () => {
    const providerA = { recall: vi.fn().mockResolvedValue({ items: [item("1")], latencyMs: 5, empty: false }), getStats: vi.fn() } as never;
    const providerB = {
      recall: vi.fn().mockResolvedValue({ items: [item("2")], latencyMs: 5, empty: false }),
      getStats: vi.fn().mockResolvedValue({ totalRecords: 42, providerName: "hindsight" }),
    } as never;

    const report = await runB0ParityCheck(providerA, providerB, ["q1"]);

    expect(report.verdict).toBe("B0_PARITY_FAIL");
    expect(report.meanJaccard).toBe(0);
  });
});
