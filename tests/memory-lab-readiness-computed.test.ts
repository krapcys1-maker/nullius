import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db/prisma", () => ({
  prisma: { canonicalMemoryRecord: { findMany: vi.fn() } },
}));

import { computeReadinessMetrics } from "@/lib/memory-lab/readiness";
import { prisma } from "@/lib/db/prisma";

const findMany = prisma.canonicalMemoryRecord.findMany as unknown as ReturnType<typeof vi.fn>;

function row(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    dedupHash: "h",
    memoryType: "OPEN_QUESTION",
    runId: null,
    mechanism: null,
    sourceId: null,
    evidenceStatus: null,
    supersedes: null,
    supersededBy: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

describe("Memory Lab — computeReadinessMetrics: decisionChains and resolvedQuestions (phase 2 additions)", () => {
  it("decisionChains counts supersedes chains only among FINAL_HYPOTHESIS/REJECTED_HYPOTHESIS, ignoring other memoryTypes", async () => {
    findMany.mockResolvedValue([
      row({ dedupHash: "d1", memoryType: "FINAL_HYPOTHESIS", supersedes: "d2" }),
      row({ dedupHash: "d2", memoryType: "REJECTED_HYPOTHESIS", supersedes: "d3" }),
      row({ dedupHash: "d3", memoryType: "REJECTED_HYPOTHESIS" }),
      // A non-decision chain of the same length must NOT count toward decisionChains.
      row({ dedupHash: "e1", memoryType: "VERIFIED_EVIDENCE", supersedes: "e2" }),
      row({ dedupHash: "e2", memoryType: "VERIFIED_EVIDENCE", supersedes: "e3" }),
      row({ dedupHash: "e3", memoryType: "VERIFIED_EVIDENCE" }),
    ]);

    const metrics = await computeReadinessMetrics();
    expect(metrics.decisionChains).toBe(1); // d1->d2->d3
    expect(metrics.dependencyChains).toBe(2); // both chains, memoryType-agnostic
  });

  it("resolvedQuestions counts OPEN_QUESTION rows with a non-null supersededBy", async () => {
    findMany.mockResolvedValue([
      row({ dedupHash: "q1", memoryType: "OPEN_QUESTION", supersededBy: "ans1" }),
      row({ dedupHash: "q2", memoryType: "OPEN_QUESTION", supersededBy: null }),
      row({ dedupHash: "q3", memoryType: "FINAL_HYPOTHESIS", supersededBy: "x" }), // not an OPEN_QUESTION — must not count
    ]);

    const metrics = await computeReadinessMetrics();
    expect(metrics.resolvedQuestions).toBe(1);
  });

  it("real-corpus values (0 decisions ever superseded, 0 questions ever resolved) reproduce the honest zero this task measured", async () => {
    findMany.mockResolvedValue(
      Array.from({ length: 102 }, (_, i) => row({ dedupHash: `r${i}`, memoryType: i % 2 === 0 ? "FINAL_HYPOTHESIS" : "OPEN_QUESTION" })),
    );
    const metrics = await computeReadinessMetrics();
    expect(metrics.decisionChains).toBe(0);
    expect(metrics.resolvedQuestions).toBe(0);
  });
});
