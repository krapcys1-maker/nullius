import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Same convention as tests/research-memory.test.ts: env() (and Memory Lab's
// own memoryLabEnv()) cache on first read — set before any import that
// would trigger it.
process.env.RESEARCH_MEMORY_ENABLED = "true";
process.env.RESEARCH_MEMORY_PROVIDER = "hindsight";
process.env.HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";
process.env.MEMORY_LAB_ENABLED = "true";
process.env.MEMORY_LAB_HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    memoryOperation: { create: vi.fn().mockResolvedValue({}) },
    canonicalMemoryRecord: {
      upsert: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
    },
    memoryLabExperimentalRecord: {
      upsert: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
}));

import { HindsightResearchMemoryProvider } from "@/lib/research-memory/hindsight-provider";
import { createMemoryLabExperimentalProvider, createExperimentalCanonicalStore } from "@/lib/memory-lab/experimental-provider";
import { bankIdForVariant } from "@/lib/memory-lab/config";
import { prisma } from "@/lib/db/prisma";
import type { MemoryRecordInput } from "@/lib/research-memory/types";

const canonicalMemoryRecord = prisma.canonicalMemoryRecord as unknown as { upsert: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
const memoryLabExperimentalRecord = prisma.memoryLabExperimentalRecord as unknown as {
  upsert: ReturnType<typeof vi.fn>;
  findMany: ReturnType<typeof vi.fn>;
};

const VERIFIED: MemoryRecordInput = {
  memoryType: "VERIFIED_EVIDENCE",
  content: "Isolation-test record: A and B must never cross-write.",
  sourceId: "isolation-test:1",
  // A verifying class: these cases are about bank routing, not about
  // evidence strength, and the write gate now refuses a VERIFIED_EVIDENCE
  // record that rests on a source describing itself.
  epistemicStatus: "CODE_VERIFIED",
};

function mockFetchSequence() {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/memories/list")) {
      return { ok: true, status: 200, json: async () => ({ items: [], total: 0, limit: 1, offset: 0 }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ success: true, items_count: 1, async: false }) } as Response;
  });
  return { impl, calls };
}

describe("Memory Lab isolation — A (production) vs B (experimental)", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    canonicalMemoryRecord.upsert.mockClear();
    canonicalMemoryRecord.findMany.mockClear();
    memoryLabExperimentalRecord.upsert.mockClear();
    memoryLabExperimentalRecord.findMany.mockClear();
  });
  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("default HindsightResearchMemoryProvider() (Memory A) targets bank 'researchos' and writes only to canonicalMemoryRecord — unchanged from before this refactor", async () => {
    const { impl, calls } = mockFetchSequence();
    global.fetch = impl as unknown as typeof fetch;

    const providerA = new HindsightResearchMemoryProvider();
    await providerA.retain(VERIFIED);

    const retainCall = calls.find((c) => c.url.includes("/memories") && !c.url.includes("/list"));
    expect(retainCall!.url).toContain("/banks/researchos/memories");
    expect(canonicalMemoryRecord.upsert).toHaveBeenCalledTimes(1);
    expect(memoryLabExperimentalRecord.upsert).not.toHaveBeenCalled();
  });

  it("Memory B (createMemoryLabExperimentalProvider) targets an isolated bank and writes only to memoryLabExperimentalRecord — never canonicalMemoryRecord", async () => {
    const { impl, calls } = mockFetchSequence();
    global.fetch = impl as unknown as typeof fetch;

    const providerB = createMemoryLabExperimentalProvider({ variant: "B0" });
    await providerB.retain(VERIFIED);

    const retainCall = calls.find((c) => c.url.includes("/memories") && !c.url.includes("/list"));
    expect(retainCall!.url).toContain(`/banks/${bankIdForVariant("B0")}/memories`);
    expect(retainCall!.url).not.toContain("/banks/researchos/memories");
    expect(memoryLabExperimentalRecord.upsert).toHaveBeenCalledTimes(1);
    expect(canonicalMemoryRecord.upsert).not.toHaveBeenCalled();
  });

  it("Memory B's upsert payload never includes memoryId — MemoryLabExperimentalRecord has no such column (regression: the first real, non-mocked write through this path failed 100% of the time with a Prisma validation error until this was fixed; the mocked prisma.upsert here doesn't validate schema shape, so this explicit assertion is the only thing that would catch a regression)", async () => {
    const { impl } = mockFetchSequence();
    global.fetch = impl as unknown as typeof fetch;

    const providerB = createMemoryLabExperimentalProvider({ variant: "B0" });
    await providerB.retain(VERIFIED);

    const call = memoryLabExperimentalRecord.upsert.mock.calls[0][0];
    expect(call.create).not.toHaveProperty("memoryId");
    expect(call.update).not.toHaveProperty("memoryId");
  });

  it("Memory B's canonical writes are scoped by bankId in the upsert where-clause, never a bare dedupHash", async () => {
    const { impl } = mockFetchSequence();
    global.fetch = impl as unknown as typeof fetch;

    const bankId = bankIdForVariant("B1");
    const providerB1 = createMemoryLabExperimentalProvider({ variant: "B1", bankId });
    await providerB1.retain(VERIFIED);

    expect(memoryLabExperimentalRecord.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ bankId_dedupHash: expect.objectContaining({ bankId }) }),
      }),
    );
  });

  it("Memory B's recall() resolves canonical metadata from memoryLabExperimentalRecord, never canonicalMemoryRecord — non-vacuous: findMany is actually invoked", async () => {
    // Regression-proofing note (found by an adversarial audit of this test
    // suite): an earlier version of this test mocked the recall endpoint to
    // return `{ results: [] }`, which makes hindsight-provider.ts's recall()
    // short-circuit its `dedupHashes.length ? findMany(...) : []` ternary
    // WITHOUT ever calling canonicalStore.findMany — so the old assertion
    // (`canonicalMemoryRecord.findMany` not called) passed vacuously even
    // when the store pointed at the wrong table entirely. This version
    // returns a real raw item with a `dedup:<hash>` tag so `findMany` is
    // provably invoked, and asserts it landed on the right table with the
    // right bankId — not just that the wrong table was avoided.
    const calls: { url: string }[] = [];
    global.fetch = vi.fn(async (url: string) => {
      calls.push({ url: String(url) });
      if (String(url).includes("/memories/recall")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ results: [{ id: "b-item", tags: ["dedup:hash-recall-test"], text: "t", scores: { final: 0.9 } }] }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    memoryLabExperimentalRecord.findMany.mockResolvedValueOnce([
      { dedupHash: "hash-recall-test", content: "t", contentHash: "c", memoryType: "VERIFIED_EVIDENCE" },
    ]);

    const bankId = bankIdForVariant("B0");
    const providerB = createMemoryLabExperimentalProvider({ variant: "B0", bankId });
    const result = await providerB.recall("anything");

    const recallCall = calls.find((c) => c.url.includes("/memories/recall"));
    expect(recallCall!.url).toContain(`/banks/${bankId}/memories/recall`);
    expect(memoryLabExperimentalRecord.findMany).toHaveBeenCalledTimes(1);
    expect(memoryLabExperimentalRecord.findMany).toHaveBeenCalledWith({ where: { bankId, dedupHash: { in: ["hash-recall-test"] } } });
    expect(canonicalMemoryRecord.findMany).not.toHaveBeenCalled();
    // And the resolved item actually carries the canonical content back —
    // proof the wiring is end-to-end, not just "no call to the wrong table."
    expect(result.items).toHaveLength(1);
    expect(result.items[0].record.content).toBe("t");
  });

  it("two different bankIds write to distinct where-clauses — not just distinct object identities", async () => {
    // Regression-proofing note: the prior version of this test asserted
    // `storeB0 !== storeB1` on two object literals from separate factory
    // calls, which is always true regardless of what bankId either closure
    // actually captured — a tautology, not a real isolation check. This
    // version calls each store's upsert with the SAME dedupHash and asserts
    // the underlying Prisma mock actually received two different bankIds.
    const bankIdB0 = bankIdForVariant("B0");
    const bankIdB1 = bankIdForVariant("B1");
    const storeB0 = createExperimentalCanonicalStore(bankIdB0, "B0");
    const storeB1 = createExperimentalCanonicalStore(bankIdB1, "B1");

    const writeData = {
      dedupHash: "same-hash",
      memoryId: "same-hash",
      content: "x",
      contentHash: "y",
      memoryType: "VERIFIED_EVIDENCE",
      epistemicStatus: null,
      sourceType: null,
      sourceId: null,
      sourceUrl: null,
      runId: null,
      mechanism: null,
      regime: null,
      failureMode: null,
      evidenceStatus: null,
      verificationStatus: null,
      provenance: null,
      rejectionReason: null,
      reopenCondition: null,
      confidence: null,
      supersedes: null,
    } as const;

    await storeB0.upsert({ where: { dedupHash: "same-hash" }, create: writeData, update: writeData });
    await storeB1.upsert({ where: { dedupHash: "same-hash" }, create: writeData, update: writeData });

    expect(memoryLabExperimentalRecord.upsert).toHaveBeenCalledTimes(2);
    const [firstCallArgs, secondCallArgs] = memoryLabExperimentalRecord.upsert.mock.calls;
    expect(firstCallArgs[0].where.bankId_dedupHash.bankId).toBe(bankIdB0);
    expect(secondCallArgs[0].where.bankId_dedupHash.bankId).toBe(bankIdB1);
    expect(firstCallArgs[0].where.bankId_dedupHash.bankId).not.toBe(secondCallArgs[0].where.bankId_dedupHash.bankId);
  });

  it("bankIdForVariant is deterministic and never resolves to Memory A's bank id", () => {
    expect(bankIdForVariant("B0")).toBe("researchos_memlab_b0");
    expect(bankIdForVariant("B1")).toBe("researchos_memlab_b1");
    expect(bankIdForVariant("B0")).not.toBe("researchos");
    expect(bankIdForVariant("B1")).not.toBe("researchos");
  });
});
