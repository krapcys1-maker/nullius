/**
 * Two write-path/read-path mismatches found in the 2026-08-30 audit:
 *
 *  1. MemoryLabSessionTrace.aInjectedIds was written from what RECALL
 *     returned, and computeWriteReuseAudit() reads that column as "records
 *     ever injected into A's context". Pilot V2's whole finding was that
 *     recall can succeed while nothing reaches a prompt — so the audit built
 *     to detect that failure would have reported healthy injection through
 *     the exact run where zero records were injected.
 *
 *  2. MemoryLabExperiment.costUsd defaulted to 0 and not one of its seven
 *     call sites passed it, so every row in the cost ledger — including the
 *     paid seed script's — records $0.00.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";
process.env.MEMORY_LAB_HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    memoryLabSessionTrace: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    memoryLabExperiment: { create: vi.fn().mockResolvedValue({}) },
    canonicalMemoryRecord: {
      count: vi.fn().mockResolvedValue(102),
      findFirst: vi.fn().mockResolvedValue({ createdAt: new Date("2026-08-24T19:14:58.785Z") }),
    },
    memoryLabExperimentalRecord: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn().mockResolvedValue({}) },
    memoryOperation: { create: vi.fn().mockResolvedValue({}) },
  },
}));

import { recordRecallTrace, recordRecallInjection, resetTraceProviderForTests } from "@/lib/memory-lab/trace";
import { recordExperimentEvent } from "@/lib/memory-lab/state";
import { resetMemoryLabEnvForTests } from "@/lib/memory-lab/config";
import { prisma } from "@/lib/db/prisma";
import type { RecallResult } from "@/lib/research-memory/types";

const traceCreate = prisma.memoryLabSessionTrace.create as unknown as ReturnType<typeof vi.fn>;
const traceUpdate = prisma.memoryLabSessionTrace.updateMany as unknown as ReturnType<typeof vi.fn>;
const experimentCreate = prisma.memoryLabExperiment.create as unknown as ReturnType<typeof vi.fn>;

function setFlags(enabled: boolean, shadow = false) {
  resetMemoryLabEnvForTests();
  resetTraceProviderForTests();
  process.env.MEMORY_LAB_ENABLED = String(enabled);
  process.env.SHADOW_MEMORY_B = String(shadow);
}

const aResult: RecallResult = {
  items: [
    { record: { id: "r1", memoryType: "VERIFIED_EVIDENCE", content: "x".repeat(40), timestamp: "2026-01-01T00:00:00Z" }, score: 0.9 },
    { record: { id: "r2", memoryType: "OPEN_QUESTION", content: "y".repeat(40), timestamp: "2026-01-01T00:00:00Z" }, score: 0.7 },
  ],
  latencyMs: 15,
  empty: false,
};

describe("SESSION_MEMORY_TRACE — retrieval is not injection", () => {
  beforeEach(() => {
    traceCreate.mockClear();
    traceUpdate.mockClear();
  });

  it("records aInjectedIds as NULL when the caller has not established injection", async () => {
    setFlags(true);
    await recordRecallTrace({ runId: "run-a", query: "q", aResult });

    const data = traceCreate.mock.calls[0][0].data;
    // The two retrieved records are recorded as retrieved...
    expect(data.aRetrievedIds).toEqual(["r1", "r2"]);
    // ...and NOT as injected. undefined -> SQL NULL -> "not established".
    expect(data.aInjectedIds).toBeUndefined();
    expect(data.aInjectedIds).not.toEqual(["r1", "r2"]);
  });

  it("records an EMPTY injection list as [] when the caller states it, distinct from NULL", async () => {
    setFlags(true);
    await recordRecallTrace({ runId: "run-b", query: "q", aResult, injectedIds: [] });
    expect(traceCreate.mock.calls[0][0].data.aInjectedIds).toEqual([]);
  });

  it("recordRecallInjection fills the column in once injection is a fact", async () => {
    setFlags(true);
    await recordRecallInjection("run-c", ["r1", "r2"]);
    expect(traceUpdate).toHaveBeenCalledTimes(1);
    const call = traceUpdate.mock.calls[0][0];
    expect(call.where).toEqual({ sessionId: "run-c", phase: "RECALL" });
    expect(call.data.aInjectedIds).toEqual(["r1", "r2"]);
  });

  it("recordRecallInjection never fabricates a trace row when none exists", async () => {
    setFlags(true);
    traceUpdate.mockResolvedValueOnce({ count: 0 });
    await expect(recordRecallInjection("run-missing", ["r1"])).resolves.toBeUndefined();
    expect(traceCreate).not.toHaveBeenCalled();
  });

  it("is a no-op when Memory Lab is off", async () => {
    setFlags(false);
    await recordRecallInjection("run-d", ["r1"]);
    expect(traceUpdate).not.toHaveBeenCalled();
  });

  it("marks a FAILED B-side recall distinguishably from shadow being off", async () => {
    const originalFetch = global.fetch;
    setFlags(true, true);
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as unknown as typeof fetch;
    await recordRecallTrace({ runId: "run-e", query: "q", aResult });
    const failed = traceCreate.mock.calls[0][0].data;
    expect(failed.experimentalVersion).toContain("RECALL_FAILED");
    expect(failed.bRetrievedIds).toBeUndefined();

    traceCreate.mockClear();
    setFlags(true, false);
    await recordRecallTrace({ runId: "run-f", query: "q", aResult });
    const shadowOff = traceCreate.mock.calls[0][0].data;
    // Both leave bRetrievedIds NULL; only experimentalVersion separates them.
    expect(shadowOff.bRetrievedIds).toBeUndefined();
    expect(shadowOff.experimentalVersion).toBeNull();
    expect(failed.experimentalVersion).not.toEqual(shadowOff.experimentalVersion);

    global.fetch = originalFetch;
  });
});

describe("MemoryLabExperiment cost ledger — an unmeasured cost is not a zero cost", () => {
  beforeEach(() => experimentCreate.mockClear());

  const base = { controlProvider: "a", experimentalProvider: "b", benchmarkStatus: "INFRA_ONLY" } as const;

  it("records the costBasis alongside the number, so a 0 can never be read without its justification", async () => {
    await recordExperimentEvent({ ...base, costUsd: 0, costBasis: "UNMEASURED", event: { script: "seed.ts", retained: 28 } });
    const data = experimentCreate.mock.calls[0][0].data;
    expect(data.costUsd).toBe(0);
    expect(data.event).toMatchObject({ script: "seed.ts", retained: 28, costBasis: "UNMEASURED" });
  });

  it("keeps ZERO_BY_CONSTRUCTION honest — it may not accompany a non-zero cost", async () => {
    await expect(recordExperimentEvent({ ...base, costUsd: 0.14, costBasis: "ZERO_BY_CONSTRUCTION" })).rejects.toThrow(/contradicts/);
  });

  it("rejects a non-finite or negative cost rather than storing it", async () => {
    await expect(recordExperimentEvent({ ...base, costUsd: Number.NaN, costBasis: "MEASURED" })).rejects.toThrow(/finite/);
    await expect(recordExperimentEvent({ ...base, costUsd: -1, costBasis: "MEASURED" })).rejects.toThrow(/non-negative/);
  });

  it("stores a real measured figure as MEASURED", async () => {
    await recordExperimentEvent({ ...base, costUsd: 0.144, costBasis: "MEASURED" });
    const data = experimentCreate.mock.calls[0][0].data;
    expect(data.costUsd).toBeCloseTo(0.144);
    expect(data.event).toMatchObject({ costBasis: "MEASURED" });
  });
});
