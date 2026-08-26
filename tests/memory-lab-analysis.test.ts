import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    memoryLabSessionTrace: { findMany: vi.fn().mockResolvedValue([]) },
    canonicalMemoryRecord: { count: vi.fn().mockResolvedValue(0) },
    memoryLabShadowLog: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

import { computeWriteReuseAudit, summarizeShadowOverlap } from "@/lib/memory-lab/analysis";
import { prisma } from "@/lib/db/prisma";

const traceFindMany = prisma.memoryLabSessionTrace.findMany as unknown as ReturnType<typeof vi.fn>;
const canonicalCount = prisma.canonicalMemoryRecord.count as unknown as ReturnType<typeof vi.fn>;
const shadowFindMany = prisma.memoryLabShadowLog.findMany as unknown as ReturnType<typeof vi.fn>;

describe("Memory Lab — computeWriteReuseAudit", () => {
  beforeEach(() => {
    traceFindMany.mockReset();
    canonicalCount.mockReset();
  });

  it("reports honestly (no false 'dead memory' claim) when there are zero traces yet", async () => {
    traceFindMany.mockResolvedValue([]);
    canonicalCount.mockResolvedValue(102);
    const result = await computeWriteReuseAudit();
    expect(result.recallTraceCount).toBe(0);
    expect(result.distinctRecordsInjectedA).toBe(0);
    expect(result.reuseRateA).toBeNull();
    // Correct but flagged-as-not-yet-meaningful in the script's own output —
    // the function itself must not silently claim these are "dead."
    expect(result.neverRetrievedCount).toBe(102);
  });

  it("counts reuse across multiple traces, by canonical dedupHash", async () => {
    traceFindMany.mockResolvedValue([
      { aInjectedIds: ["h1", "h2"] },
      { aInjectedIds: ["h1"] },
      { aInjectedIds: ["h1", "h3"] },
    ]);
    canonicalCount.mockResolvedValue(5);

    const result = await computeWriteReuseAudit();
    expect(result.distinctRecordsInjectedA).toBe(3); // h1, h2, h3
    expect(result.totalInjectionEventsA).toBe(5); // h1 x3 (every trace) + h2 x1 + h3 x1
    expect(result.reuseRateA).toBeCloseTo(5 / 3);
    expect(result.topReusedRecords[0]).toEqual({ dedupHash: "h1", timesInjectedA: 3 });
    expect(result.neverRetrievedCount).toBe(2); // 5 total canonical - 3 ever-injected
  });

  it("ignores malformed non-string entries defensively rather than throwing", async () => {
    traceFindMany.mockResolvedValue([{ aInjectedIds: ["h1", 42, null, {}] }]);
    canonicalCount.mockResolvedValue(1);
    const result = await computeWriteReuseAudit();
    expect(result.distinctRecordsInjectedA).toBe(1);
  });
});

describe("Memory Lab — summarizeShadowOverlap", () => {
  beforeEach(() => shadowFindMany.mockReset());

  it("reports zero counts honestly with no logs yet", async () => {
    shadowFindMany.mockResolvedValue([]);
    const result = await summarizeShadowOverlap();
    expect(result.logCount).toBe(0);
    expect(result.meanOverlapRate).toBeNull();
  });

  it("flags B_RESCUE_CANDIDATE when B found something and A found nothing", async () => {
    shadowFindMany.mockResolvedValue([{ aRecordIds: [], bRecordIds: ["b1"], overlapCount: 0, candidateCountA: 0, candidateCountB: 1 }]);
    const result = await summarizeShadowOverlap();
    expect(result.bRescueCandidateCount).toBe(1);
    expect(result.aRescueCandidateCount).toBe(0);
  });

  it("flags A_RESCUE_CANDIDATE when A found something and B found nothing", async () => {
    shadowFindMany.mockResolvedValue([{ aRecordIds: ["a1"], bRecordIds: [], overlapCount: 0, candidateCountA: 1, candidateCountB: 0 }]);
    const result = await summarizeShadowOverlap();
    expect(result.aRescueCandidateCount).toBe(1);
  });

  it("counts agreement when both sides found overlapping results", async () => {
    shadowFindMany.mockResolvedValue([{ aRecordIds: ["x"], bRecordIds: ["x"], overlapCount: 1, candidateCountA: 1, candidateCountB: 1 }]);
    const result = await summarizeShadowOverlap();
    expect(result.agreementCount).toBe(1);
    expect(result.meanOverlapRate).toBe(1);
  });

  it("does not flag either rescue candidate when both sides are simply empty (nothing to rescue)", async () => {
    shadowFindMany.mockResolvedValue([{ aRecordIds: [], bRecordIds: [], overlapCount: 0, candidateCountA: 0, candidateCountB: 0 }]);
    const result = await summarizeShadowOverlap();
    expect(result.bRescueCandidateCount).toBe(0);
    expect(result.aRescueCandidateCount).toBe(0);
    expect(result.agreementCount).toBe(0);
  });
});
