import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";
process.env.MEMORY_LAB_HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    memoryLabExperimentalRecord: { upsert: vi.fn().mockResolvedValue({}), findMany: vi.fn().mockResolvedValue([]) },
    memoryOperation: { create: vi.fn().mockResolvedValue({}) },
  },
}));

import { indexCanonicalRecordInB, resetIndexSyncProviderForTests } from "@/lib/memory-lab/hindsight-sync";
import { resetMemoryLabEnvForTests, bankIdForVariant } from "@/lib/memory-lab/config";
import { prisma } from "@/lib/db/prisma";
import type { MemoryRecordInput } from "@/lib/research-memory/types";

const upsertMock = prisma.memoryLabExperimentalRecord.upsert as unknown as ReturnType<typeof vi.fn>;

const RECORD: MemoryRecordInput = {
  memoryType: "VERIFIED_EVIDENCE",
  content: "Index-sync test record.",
  sourceId: "index-sync-test:1",
  // A verifying class: these cases are about bank routing, not about
  // evidence strength, and the write gate now refuses a VERIFIED_EVIDENCE
  // record that rests on a source describing itself.
  epistemicStatus: "CODE_VERIFIED",
};

function setFlags(enabled: boolean, indexSync: boolean) {
  resetMemoryLabEnvForTests();
  resetIndexSyncProviderForTests();
  process.env.MEMORY_LAB_ENABLED = String(enabled);
  process.env.MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC = String(indexSync);
}

describe("Memory Lab — continuous Hindsight-index sync (hindsight-sync.ts)", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
    upsertMock.mockClear();
  });

  it("is a zero-cost no-op when MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC is unset — no fetch call, i.e. no paid retain()", async () => {
    setFlags(true, false);
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    await indexCanonicalRecordInB(RECORD);

    expect(fetchSpy).not.toHaveBeenCalled();
    global.fetch = originalFetch;
  });

  it("is a zero-cost no-op when MEMORY_LAB_ENABLED is false even if the index-sync flag is true — both flags required", async () => {
    setFlags(false, true);
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    await indexCanonicalRecordInB(RECORD);

    expect(fetchSpy).not.toHaveBeenCalled();
    global.fetch = originalFetch;
  });

  it("calls a real retain() against B's bank only when BOTH flags are explicitly set", async () => {
    setFlags(true, true);
    const calls: string[] = [];
    global.fetch = vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes("/memories/list")) {
        return { ok: true, status: 200, json: async () => ({ items: [] }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ success: true, items_count: 1, async: false }) } as Response;
    }) as unknown as typeof fetch;

    await indexCanonicalRecordInB(RECORD);

    const retainCall = calls.find((c) => c.includes("/memories") && !c.includes("/list"));
    expect(retainCall).toContain(`/banks/${bankIdForVariant("B0")}/memories`);
    expect(retainCall).not.toContain("/banks/researchos/memories");
    global.fetch = originalFetch;
  });

  it("tags rows it writes as CONTINUOUS_HINDSIGHT_SYNC, distinguishable from a one-time snapshot seed", async () => {
    setFlags(true, true);
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/memories/list")) return { ok: true, status: 200, json: async () => ({ items: [] }) } as Response;
      return { ok: true, status: 200, json: async () => ({ success: true, items_count: 1, async: false }) } as Response;
    }) as unknown as typeof fetch;

    await indexCanonicalRecordInB(RECORD);

    expect(upsertMock).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ origin: "CONTINUOUS_HINDSIGHT_SYNC" }) }));
    global.fetch = originalFetch;
  });

  it("never throws even when Memory B is completely unreachable — Memory A's already-succeeded write must never be undone or blocked", async () => {
    setFlags(true, true);
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as unknown as typeof fetch;

    await expect(indexCanonicalRecordInB(RECORD)).resolves.toBeUndefined();
    global.fetch = originalFetch;
  });

  it("never writes to canonicalMemoryRecord (Memory A's table) — only memoryLabExperimentalRecord", async () => {
    setFlags(true, true);
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/memories/list")) return { ok: true, status: 200, json: async () => ({ items: [] }) } as Response;
      return { ok: true, status: 200, json: async () => ({ success: true, items_count: 1, async: false }) } as Response;
    }) as unknown as typeof fetch;

    await indexCanonicalRecordInB(RECORD);

    // The mocked prisma module has no canonicalMemoryRecord property at all —
    // if the code under test ever tried to call it, this would throw
    // "Cannot read properties of undefined", which indexCanonicalRecordInB
    // would swallow into a warn-log rather than a test failure. Assert
    // instead on the positive: exactly one call, and it's the experimental table.
    expect(upsertMock).toHaveBeenCalledTimes(1);
  });
});
