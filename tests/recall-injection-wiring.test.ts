/**
 * Wiring test for the recall -> injection record.
 *
 * The helper being correct is not the same as the caller using it. Asserting
 * `formatPriorContext` truncates, and separately asserting the injection
 * predicate discriminates, still leaves the possibility that
 * ensureRunMemoryContext passes the untruncated list — which is precisely the
 * "the write was never the broken part" failure the Hindsight rejectionReason
 * postmortem describes. This asserts what actually reaches
 * recordRecallInjection().
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.RESEARCH_MEMORY_ENABLED = "true";
process.env.RESEARCH_MEMORY_RECALL_LIMIT = "20";
// 100 tokens -> 400 chars of budget, so a large recall set cannot all fit.
process.env.RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET = "200";

const { getProviderMock, safeRecallMock, safeRetainMock } = vi.hoisted(() => ({
  getProviderMock: vi.fn(),
  safeRecallMock: vi.fn(),
  safeRetainMock: vi.fn(),
}));
vi.mock("@/lib/research-memory/index", () => ({
  getResearchMemoryProvider: getProviderMock,
  safeRecall: safeRecallMock,
  safeRetain: safeRetainMock,
}));

const { recallTraceMock, recallInjectionMock, retainTraceMock } = vi.hoisted(() => ({
  recallTraceMock: vi.fn().mockResolvedValue(undefined),
  recallInjectionMock: vi.fn().mockResolvedValue(undefined),
  retainTraceMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/memory-lab/trace", () => ({
  recordRecallTrace: recallTraceMock,
  recordRecallInjection: recallInjectionMock,
  recordRetainTrace: retainTraceMock,
}));

const { createMock, findUniqueMock, resetStore } = vi.hoisted(() => {
  const store = new Map<string, any>();
  return {
    findUniqueMock: vi.fn(async ({ where: { runId } }: any) => store.get(runId) ?? null),
    createMock: vi.fn(async ({ data }: any) => {
      const row = { id: `rmc_${data.runId}`, ...data };
      store.set(data.runId, row);
      return row;
    }),
    resetStore: () => store.clear(),
  };
});
vi.mock("@/lib/db/prisma", () => ({
  prisma: { researchRunMemoryContext: { findUnique: findUniqueMock, create: createMock } },
}));

import { ensureRunMemoryContext } from "@/lib/research-memory/pipeline-bridge";

const FAKE_PROVIDER = { name: "hindsight" } as any;
const item = (id: string, content: string) => ({ record: { id, memoryType: "VERIFIED_EVIDENCE", content }, score: 0.9 }) as any;

describe("ensureRunMemoryContext records injection, not retrieval", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
  });

  it("records the recall trace with NO injectedIds — nothing is injected at trace time", async () => {
    safeRecallMock.mockResolvedValue({ items: [item("r1", "alpha")], latencyMs: 5, empty: false });
    await ensureRunMemoryContext("run-trace", "goal");
    expect(recallTraceMock).toHaveBeenCalledTimes(1);
    expect(recallTraceMock.mock.calls[0][0].injectedIds).toBeUndefined();
  });

  it("reports ONLY the records that survived the context-budget truncation as injected", async () => {
    const items = [item("r1", "A".repeat(300)), item("r2", "B".repeat(300)), item("r3", "C".repeat(300))];
    safeRecallMock.mockResolvedValue({ items, latencyMs: 5, empty: false });

    await ensureRunMemoryContext("run-truncated", "goal");

    expect(recallInjectionMock).toHaveBeenCalledTimes(1);
    const [, injectedIds] = recallInjectionMock.mock.calls[0];
    // The whole point: fewer than were recalled, and specifically not the tail.
    expect(injectedIds.length).toBeLessThan(items.length);
    expect(injectedIds).not.toContain("r3");
    // The stored contextText really is shortened, so this is not a vacuous check.
    //
    // Either marker satisfies it. The block used to be cut with a blind
    // slice() and always said "truncated to fit context token budget"; it now
    // drops whole records first and says how many were omitted, keeping the
    // old wording only for the hard clamp that fires when a single record is
    // itself larger than the entire budget. What this assertion is for is
    // unchanged — proving the block really was shortened, so the
    // injected-ids check above cannot pass over an untouched block.
    expect(createMock.mock.calls[0][0].data.contextText).toMatch(
      /truncated to fit context token budget|omitted to fit the context budget/,
    );
  });

  it("reports every record when the whole set fits", async () => {
    safeRecallMock.mockResolvedValue({ items: [item("r1", "alpha finding"), item("r2", "beta finding")], latencyMs: 5, empty: false });
    await ensureRunMemoryContext("run-fits", "goal");
    expect(recallInjectionMock.mock.calls[0][1]).toEqual(["r1", "r2"]);
  });

  it("never claims an injection when no context row was written", async () => {
    safeRecallMock.mockResolvedValue({ items: [], latencyMs: 5, empty: true });
    await ensureRunMemoryContext("run-empty", "goal");
    expect(recallInjectionMock).not.toHaveBeenCalled();
  });

  it("never claims an injection when persisting the context row failed", async () => {
    safeRecallMock.mockResolvedValue({ items: [item("r1", "alpha")], latencyMs: 5, empty: false });
    createMock.mockRejectedValueOnce(new Error("unique constraint"));
    await ensureRunMemoryContext("run-write-failed", "goal");
    expect(recallInjectionMock).not.toHaveBeenCalled();
  });
});
