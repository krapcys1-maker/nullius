import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";
process.env.MEMORY_LAB_HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    memoryLabSessionTrace: { create: vi.fn().mockResolvedValue({}) },
    canonicalMemoryRecord: {
      count: vi.fn().mockResolvedValue(102),
      findFirst: vi.fn().mockResolvedValue({ createdAt: new Date("2026-08-24T19:14:58.785Z") }),
    },
    memoryLabExperimentalRecord: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn().mockResolvedValue({}) },
    memoryOperation: { create: vi.fn().mockResolvedValue({}) },
  },
}));

import { recordRecallTrace, recordRetainTrace, resetTraceProviderForTests } from "@/lib/memory-lab/trace";
import { resetMemoryLabEnvForTests } from "@/lib/memory-lab/config";
import { resetShadowProviderForTests } from "@/lib/memory-lab/shadow";
import { prisma } from "@/lib/db/prisma";
import type { RecallResult } from "@/lib/research-memory/types";

const traceCreate = prisma.memoryLabSessionTrace.create as unknown as ReturnType<typeof vi.fn>;

function setFlags(enabled: boolean, shadow: boolean) {
  resetMemoryLabEnvForTests();
  // Resets THIS file's own module-level provider singleton
  // (trace.ts's _traceProvider) — an earlier version of this helper only
  // called shadow.ts's reset, which does nothing for trace.ts's own cached
  // instance (an adversarial audit flagged the asymmetry).
  resetTraceProviderForTests();
  resetShadowProviderForTests();
  process.env.MEMORY_LAB_ENABLED = String(enabled);
  process.env.SHADOW_MEMORY_B = String(shadow);
}

const aResult: RecallResult = {
  items: [{ record: { id: "a1", memoryType: "VERIFIED_EVIDENCE", content: "x".repeat(40), timestamp: "2026-01-01T00:00:00Z" }, score: 0.9 }],
  latencyMs: 15,
  empty: false,
};

describe("Memory Lab — SESSION_MEMORY_TRACE recall phase", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
    traceCreate.mockClear();
  });

  it("is a zero-cost no-op when MEMORY_LAB_ENABLED is false", async () => {
    setFlags(false, false);
    await recordRecallTrace({ runId: "run-1", query: "q", aResult });
    expect(traceCreate).not.toHaveBeenCalled();
    global.fetch = originalFetch;
  });

  it("stores the canonical dedupHash (from record.tags), not Hindsight's own record.id, when a dedup tag is present", async () => {
    setFlags(true, false);
    const tagged: RecallResult = {
      items: [
        {
          record: {
            id: "hindsight-internal-id-xyz",
            memoryType: "VERIFIED_EVIDENCE",
            content: "tagged",
            timestamp: "2026-01-01T00:00:00Z",
            tags: ["dedup:real-canonical-hash", "namespace:research_verified"],
          },
        },
      ],
      latencyMs: 5,
      empty: false,
    };
    await recordRecallTrace({ runId: "run-tagged", query: "q", aResult: tagged });

    const data = traceCreate.mock.calls[0][0].data;
    expect(data.aRetrievedIds).toEqual(["real-canonical-hash"]);
    expect(data.aRetrievedIds).not.toContain("hindsight-internal-id-xyz");
    global.fetch = originalFetch;
  });

  it("falls back to record.id when no dedup tag survived on the item", async () => {
    setFlags(true, false);
    const untagged: RecallResult = {
      items: [{ record: { id: "no-tag-id", memoryType: "VERIFIED_EVIDENCE", content: "x", timestamp: "2026-01-01T00:00:00Z" } }],
      latencyMs: 5,
      empty: false,
    };
    await recordRecallTrace({ runId: "run-untagged", query: "q", aResult: untagged });
    const data = traceCreate.mock.calls[0][0].data;
    expect(data.aRetrievedIds).toEqual(["no-tag-id"]);
    global.fetch = originalFetch;
  });

  it("records A-side fields when enabled, with B-side fields absent when shadow is off", async () => {
    setFlags(true, false);
    await recordRecallTrace({ runId: "run-1", query: "research question", aResult });

    expect(traceCreate).toHaveBeenCalledTimes(1);
    const data = traceCreate.mock.calls[0][0].data;
    expect(data.phase).toBe("RECALL");
    expect(data.sessionId).toBe("run-1");
    expect(data.aRetrievedIds).toEqual(["a1"]);
    expect(data.aLatencyMs).toBe(15);
    expect(data.bRetrievedIds).toBeUndefined();
    expect(data.experimentalVersion).toBeNull();
    global.fetch = originalFetch;
  });

  it("records B-side fields too when shadow mode is also on", async () => {
    setFlags(true, true);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ results: [] }),
    }) as unknown as typeof fetch;

    await recordRecallTrace({ runId: "run-2", query: "q", aResult });

    const data = traceCreate.mock.calls[0][0].data;
    expect(data.bRetrievedIds).toEqual([]);
    expect(data.experimentalVersion).toContain("researchos_memlab_b0");
    global.fetch = originalFetch;
  });

  it("never throws even when the DB write fails", async () => {
    setFlags(true, false);
    traceCreate.mockRejectedValueOnce(new Error("db down"));
    await expect(recordRecallTrace({ runId: "run-3", query: "q", aResult })).resolves.toBeUndefined();
    global.fetch = originalFetch;
  });

  it("still records the A-side trace even if the B-side recall throws (shadow on, B unreachable)", async () => {
    setFlags(true, true);
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as unknown as typeof fetch;

    await recordRecallTrace({ runId: "run-4", query: "q", aResult });

    expect(traceCreate).toHaveBeenCalledTimes(1);
    const data = traceCreate.mock.calls[0][0].data;
    expect(data.aRetrievedIds).toEqual(["a1"]);
    expect(data.bRetrievedIds).toBeUndefined();
    global.fetch = originalFetch;
  });
});

describe("Memory Lab — SESSION_MEMORY_TRACE retain phase", () => {
  beforeEach(() => traceCreate.mockClear());

  it("is a zero-cost no-op when MEMORY_LAB_ENABLED is false", async () => {
    setFlags(false, false);
    await recordRetainTrace({ runId: "run-1", newCanonicalRecordIds: ["h1"], attemptedCount: 1, retainedCount: 1 });
    expect(traceCreate).not.toHaveBeenCalled();
  });

  it("records the write-side fields with bMirrorStatus always PENDING_ASYNC (mirror is fire-and-forget)", async () => {
    setFlags(true, false);
    await recordRetainTrace({ runId: "run-1", newCanonicalRecordIds: ["h1", "h2"], attemptedCount: 3, retainedCount: 2 });

    const data = traceCreate.mock.calls[0][0].data;
    expect(data.phase).toBe("RETAIN");
    expect(data.newCanonicalRecordIds).toEqual(["h1", "h2"]);
    expect(data.attemptedCount).toBe(3);
    expect(data.retainedCount).toBe(2);
    expect(data.bMirrorStatus).toBe("PENDING_ASYNC");
  });

  it("never throws even when the DB write fails", async () => {
    setFlags(true, false);
    traceCreate.mockRejectedValueOnce(new Error("db down"));
    await expect(recordRetainTrace({ runId: "run-2", newCanonicalRecordIds: [], attemptedCount: 0, retainedCount: 0 })).resolves.toBeUndefined();
  });
});
