import { describe, it, expect, vi, afterEach } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { HindsightResearchMemoryProvider, computeDedupKey } from "@/lib/research-memory";

// [11] Real Postgres integration test: memory operations are audited in
// their own MemoryOperation table, never mixed into ModelCall (which is
// specifically for LLM provider calls that cost real money) — and local
// Hindsight calls are recorded at costUsd: 0.

describe("memory operation cost tracking is separate from ModelCall", () => {
  let originalFetch: typeof fetch;
  const createdOpIds: string[] = [];
  const createdCanonicalHashes: string[] = [];

  afterEach(async () => {
    global.fetch = originalFetch;
    if (createdOpIds.length > 0) {
      await prisma.memoryOperation.deleteMany({ where: { id: { in: createdOpIds } } });
      createdOpIds.length = 0;
    }
    if (createdCanonicalHashes.length > 0) {
      await prisma.canonicalMemoryRecord.deleteMany({ where: { dedupHash: { in: createdCanonicalHashes } } });
      createdCanonicalHashes.length = 0;
    }
  });

  it("healthCheck writes a MemoryOperation row with costUsd 0, not a ModelCall row", async () => {
    originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }) as unknown as typeof fetch;

    // Scoped to memory-provider rows rather than a global ModelCall count:
    // the invariant under test is "memory operations never land in ModelCall",
    // and a global count silently depends on no other test creating ModelCall
    // rows in parallel (which tests/source-coverage.test.ts legitimately does).
    const memoryProviderCalls = () => prisma.modelCall.count({ where: { provider: "hindsight" } });

    const before = await memoryProviderCalls();
    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    await provider.healthCheck();

    const afterModelCallCount = await memoryProviderCalls();
    expect(afterModelCallCount).toBe(before); // untouched
    expect(afterModelCallCount).toBe(0);

    const ops = await prisma.memoryOperation.findMany({
      where: { operation: "healthCheck", provider: "hindsight" },
      orderBy: { createdAt: "desc" },
      take: 1,
    });
    expect(ops.length).toBe(1);
    expect(ops[0].costUsd).toBe(0);
    expect(ops[0].status).toBe("ok");
    createdOpIds.push(ops[0].id);
  });

  it("records recordsWritten/recordsReturned distinctly for retain vs recall", async () => {
    // Fix B (2026-08-24): recall resolves memoryType from CanonicalMemoryRecord
    // via each item's own dedup:<hash> tag, never from Hindsight's own metadata —
    // seed real canonical rows so these fake recall results resolve instead of
    // being dropped under the UNKNOWN_METADATA policy.
    await prisma.canonicalMemoryRecord.createMany({
      data: [
        { dedupHash: "test-hash-a", memoryId: "test-hash-a", memoryType: "OPEN_QUESTION", content: "x", contentHash: "x" },
        { dedupHash: "test-hash-b", memoryId: "test-hash-b", memoryType: "OPEN_QUESTION", content: "y", contentHash: "y" },
      ],
    });
    createdCanonicalHashes.push("test-hash-a", "test-hash-b");

    originalFetch = global.fetch;
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/memories/list")) return { ok: true, status: 200, json: async () => ({ items: [], total: 0, limit: 1, offset: 0 }) } as Response;
      if (String(url).includes("/recall"))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [
              { id: "a", text: "x", tags: ["dedup:test-hash-a"], metadata: { memoryType: "OPEN_QUESTION" } },
              { id: "b", text: "y", tags: ["dedup:test-hash-b"], metadata: { memoryType: "OPEN_QUESTION" } },
            ],
          }),
        } as Response;
      return { ok: true, status: 200, json: async () => ({ success: true, bank_id: "researchos", items_count: 1, async: false }) } as Response;
    }) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const uniqueContent = "unique question " + Date.now();
    await provider.retain({ memoryType: "OPEN_QUESTION", content: uniqueContent });
    createdCanonicalHashes.push(computeDedupKey({ memoryType: "OPEN_QUESTION", content: uniqueContent }));
    await provider.recall("anything");

    const retainOp = await prisma.memoryOperation.findFirst({
      where: { operation: "retain" },
      orderBy: { createdAt: "desc" },
    });
    const recallOp = await prisma.memoryOperation.findFirst({
      where: { operation: "recall" },
      orderBy: { createdAt: "desc" },
    });
    expect(retainOp?.recordsWritten).toBe(1);
    expect(recallOp?.recordsReturned).toBe(2);
    if (retainOp) createdOpIds.push(retainOp.id);
    if (recallOp) createdOpIds.push(recallOp.id);
  });
});
