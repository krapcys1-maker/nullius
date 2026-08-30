import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";
process.env.MEMORY_LAB_HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    memoryOperation: { create: vi.fn().mockResolvedValue({}) },
    memoryLabExperimentalRecord: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn().mockResolvedValue({}) },
    memoryLabShadowLog: { create: vi.fn().mockResolvedValue({}) },
  },
}));

import { shadowCompareRecall, resetShadowProviderForTests } from "@/lib/memory-lab/shadow";
import { resetMemoryLabEnvForTests } from "@/lib/memory-lab/config";
import { prisma } from "@/lib/db/prisma";
import type { RecallResult } from "@/lib/research-memory/types";

const shadowLogCreate = prisma.memoryLabShadowLog.create as unknown as ReturnType<typeof vi.fn>;
const memoryLabExperimentalRecordFindMany = prisma.memoryLabExperimentalRecord.findMany as unknown as ReturnType<typeof vi.fn>;

function setShadowFlags(enabled: boolean, shadow: boolean) {
  resetMemoryLabEnvForTests();
  resetShadowProviderForTests();
  process.env.MEMORY_LAB_ENABLED = String(enabled);
  process.env.SHADOW_MEMORY_B = String(shadow);
}

const emptyAResult: RecallResult = { items: [], latencyMs: 5, empty: true };

describe("Memory Lab — shadow mode", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    shadowLogCreate.mockClear();
    memoryLabExperimentalRecordFindMany.mockClear();
  });
  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("is a zero-cost no-op when SHADOW_MEMORY_B is unset (default) — no fetch, no DB write", async () => {
    setShadowFlags(true, false);
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    await shadowCompareRecall({ runId: "run-1", query: "anything", aResult: emptyAResult });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(shadowLogCreate).not.toHaveBeenCalled();
  });

  it("is a zero-cost no-op when MEMORY_LAB_ENABLED is false even if SHADOW_MEMORY_B=true", async () => {
    setShadowFlags(false, true);
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    await shadowCompareRecall({ runId: "run-1", query: "anything", aResult: emptyAResult });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(shadowLogCreate).not.toHaveBeenCalled();
  });

  it("never throws when Memory B is completely unreachable, and records the failure instead of losing it silently", async () => {
    setShadowFlags(true, true);
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as unknown as typeof fetch;

    await expect(shadowCompareRecall({ runId: "run-1", query: "anything", aResult: emptyAResult })).resolves.toBeUndefined();

    expect(shadowLogCreate).toHaveBeenCalledTimes(1);
    const data = shadowLogCreate.mock.calls[0][0].data;
    expect(data.errorB).toContain("ECONNREFUSED");
  });

  it("never throws even when the DB write itself fails", async () => {
    setShadowFlags(true, true);
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ results: [] }) }) as unknown as typeof fetch;
    shadowLogCreate.mockRejectedValueOnce(new Error("db down"));

    await expect(shadowCompareRecall({ runId: "run-1", query: "anything", aResult: emptyAResult })).resolves.toBeUndefined();
  });

  /**
   * Regression, found 2026-08-30: this comparison ran on `record.id`, which
   * dedup.ts documents as Hindsight's own BANK-SCOPED node id — two banks mint
   * independent ids for byte-identical content, so A's and B's could never
   * match. Every MemoryLabShadowLog row ever written therefore recorded
   * overlapCount 0, and analysis.ts's summarizeShadowOverlap() then reported
   * near-total disagreement no matter what the two banks actually returned.
   * parity.ts and trace.ts were both fixed for exactly this; shadow.ts was
   * missed.
   *
   * The fixture below is the realistic one: DIFFERENT internal ids on the two
   * sides, the SAME `dedup:<hash>` tag. The previous version of this test gave
   * both sides the id "shared-id", which is the one arrangement two real banks
   * never produce — so it passed while production always logged zero.
   */
  it("computes overlapCount on the canonical dedupHash, not on Hindsight's bank-scoped record id", async () => {
    setShadowFlags(true, true);
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/memories/recall")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [
              { id: "b-bank-node-8f21", tags: ["dedup:hash-shared"], text: "t1", scores: { final: 0.9 } },
              { id: "b-bank-node-1c04", tags: ["dedup:hash-b-only"], text: "t2", scores: { final: 0.5 } },
            ],
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    memoryLabExperimentalRecordFindMany.mockResolvedValue([
      { dedupHash: "hash-shared", content: "t1", contentHash: "c1", memoryType: "VERIFIED_EVIDENCE" },
      { dedupHash: "hash-b-only", content: "t2", contentHash: "c2", memoryType: "OPEN_QUESTION" },
    ]);

    const aResult: RecallResult = {
      items: [
        {
          record: {
            id: "a-bank-node-4d99", // A's own bank id — deliberately unequal to B's
            memoryType: "VERIFIED_EVIDENCE",
            content: "t1",
            timestamp: "2026-01-01T00:00:00Z",
            tags: ["dedup:hash-shared"],
          },
        },
      ],
      latencyMs: 12,
      empty: false,
    };

    await shadowCompareRecall({ runId: "run-2", query: "q", aResult });

    expect(shadowLogCreate).toHaveBeenCalledTimes(1);
    const data = shadowLogCreate.mock.calls[0][0].data;
    expect(data.aRecordIds).toEqual(["hash-shared"]);
    expect(data.bRecordIds).toEqual(["hash-shared", "hash-b-only"]);
    expect(data.overlapCount).toBe(1);
    expect(data.candidateCountB).toBe(2);
    expect(data.errorB).toBeNull();
  });

  it("fires even when Memory A's own recall was empty, so a production dead-end doesn't hide what B would have found", async () => {
    setShadowFlags(true, true);
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ results: [] }) }) as unknown as typeof fetch;

    await shadowCompareRecall({ runId: "run-3", query: "q", aResult: emptyAResult });

    expect(shadowLogCreate).toHaveBeenCalledTimes(1);
  });
});
