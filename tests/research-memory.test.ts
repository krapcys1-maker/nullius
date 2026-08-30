import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";

// env() caches on first read per module instance — set before any import
// that would trigger it (same pattern as tests/deepseek-provider.test.ts).
process.env.RESEARCH_MEMORY_ENABLED = "true";
process.env.RESEARCH_MEMORY_PROVIDER = "hindsight";
process.env.HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";
process.env.RESEARCH_MEMORY_RECALL_LIMIT = "20";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    memoryOperation: { create: vi.fn().mockResolvedValue({}) },
    canonicalMemoryRecord: {
      upsert: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
}));

import {
  HindsightResearchMemoryProvider,
  validateWriteGate,
  WriteGateError,
  computeDedupKey,
  dedupTag,
  safeRecall,
  safeRetain,
  getResearchMemoryProvider,
  resetResearchMemoryProvider,
  type MemoryRecordInput,
} from "@/lib/research-memory";
import { isMemoryEnabled, env } from "@/lib/utils/env";
import { prisma } from "@/lib/db/prisma";

/** Builds a fake CanonicalMemoryRecord row (Fix B) with sensible defaults. */
function canonicalRow(dedupHash: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    dedupHash,
    memoryId: dedupHash,
    content: null,
    contentHash: null,
    memoryType: "OPEN_QUESTION",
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
    confidence: null,
    supersedes: null,
    supersededBy: null,
    createdAt: new Date(),
    ...overrides,
  };
}

const VERIFIED: MemoryRecordInput = {
  memoryType: "VERIFIED_EVIDENCE",
  content: "Cross-attention retrieval improves recall in retrieval-heavy multi-turn settings.",
  sourceId: "pmid:40400752",
  sourceType: "PAPER",
  epistemicStatus: "EXTERNAL_MEASURED",
};

function mockFetchOnce(status: number, body: unknown) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
}

describe("[1] [12] RESEARCH_MEMORY_ENABLED=false behaves like before integration", () => {
  it("env() parses the literal string 'false' as boolean false (not JS Boolean('false') truthiness)", async () => {
    vi.resetModules();
    process.env.RESEARCH_MEMORY_ENABLED = "false";
    const mod = await import("@/lib/utils/env");
    expect(mod.isMemoryEnabled()).toBe(false);
  });

  it("defaults to disabled when the var is entirely absent (Pilot V1's actual config)", async () => {
    vi.resetModules();
    delete process.env.RESEARCH_MEMORY_ENABLED;
    const mod = await import("@/lib/utils/env");
    expect(mod.isMemoryEnabled()).toBe(false);
  });

  it("parses 'true' as enabled", async () => {
    vi.resetModules();
    process.env.RESEARCH_MEMORY_ENABLED = "true";
    const mod = await import("@/lib/utils/env");
    expect(mod.isMemoryEnabled()).toBe(true);
  });

  it("getResearchMemoryProvider() returns null when disabled — no provider instance, no network capability", async () => {
    vi.resetModules();
    process.env.RESEARCH_MEMORY_ENABLED = "false";
    const mod = await import("@/lib/research-memory");
    expect(mod.getResearchMemoryProvider()).toBeNull();
  });
});

describe("write gate", () => {
  it("[3] allows a complete VERIFIED_EVIDENCE record", () => {
    expect(validateWriteGate(VERIFIED)).toEqual({ allowed: true });
  });

  it("[5] allows NEGATIVE_EVIDENCE that was actually measured and says what would overturn it", () => {
    // Used to pass with content alone, then with content + reopenCondition. It
    // now also needs a class that verifies: a negative is the strongest
    // suppression signal in the recalled prompt block, so it may not rest on a
    // source's own say-so — see tests/reopen-condition.test.ts.
    expect(
      validateWriteGate({
        memoryType: "NEGATIVE_EVIDENCE",
        content: "X did not replicate.",
        epistemicStatus: "EXTERNAL_MEASURED",
        reopenCondition: "Reopen if an independent replication reports a positive effect.",
      }).allowed,
    ).toBe(true);
  });

  it("[4] blocks a record with an unrecognized memoryType", () => {
    const bad = { memoryType: "RAW_DRAFT", content: "x" } as unknown as MemoryRecordInput;
    expect(validateWriteGate(bad).allowed).toBe(false);
  });

  it("[4] blocks empty content", () => {
    expect(validateWriteGate({ memoryType: "OPEN_QUESTION", content: "   " }).allowed).toBe(false);
  });

  it("[4] blocks REJECTED_HYPOTHESIS without a rejectionReason", () => {
    const r = validateWriteGate({ memoryType: "REJECTED_HYPOTHESIS", content: "H3" });
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/rejectionReason/);
  });

  it("allows REJECTED_HYPOTHESIS with both a rejectionReason and a way back", () => {
    expect(
      validateWriteGate({
        memoryType: "REJECTED_HYPOTHESIS",
        content: "H3",
        rejectionReason: "duplicate of H1",
        reopenCondition: "Reopen if H1 is itself refuted, since H3 was only ever dropped as its duplicate.",
      }).allowed,
    ).toBe(true);
  });

  it("[4] blocks AAMR_VALID_RESULT without explicit provenance", () => {
    const r = validateWriteGate({ memoryType: "AAMR_VALID_RESULT", content: "measured 83.6%" });
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/provenance/);
  });
});

describe("HindsightResearchMemoryProvider", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("[2] healthCheck reports ok on HTTP 200", async () => {
    global.fetch = mockFetchOnce(200, { status: "ok" }) as unknown as typeof fetch;
    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const health = await provider.healthCheck();
    expect(health.ok).toBe(true);
  });

  it("[2] healthCheck reports failure when the request throws (Hindsight down)", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as unknown as typeof fetch;
    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const health = await provider.healthCheck();
    expect(health.ok).toBe(false);
    expect(health.message).toContain("ECONNREFUSED");
  });

  it("[3] retain() sends the verified record to the memories endpoint with namespace/memoryType tags", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/memories/list")) {
        return { ok: true, status: 200, json: async () => ({ items: [], total: 0, limit: 1, offset: 0 }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ success: true, bank_id: "researchos", items_count: 1, async: false }) } as Response;
    }) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.retain(VERIFIED);

    // retain's real response never carries a created memory id synchronously —
    // this provider's dedup key is the stable identity it returns instead.
    expect(result.id).toBe(computeDedupKey(VERIFIED));
    expect(result.deduped).toBe(false);
    const retainCall = calls.find((c) => c.url.includes("/memories") && !c.url.includes("/list"));
    expect(retainCall).toBeTruthy();
    const body = JSON.parse(String(retainCall!.init!.body));
    expect(body.items[0].tags).toEqual(
      expect.arrayContaining(["namespace:research_verified", "memoryType:VERIFIED_EVIDENCE", "sourceType:PAPER"]),
    );
    expect(body.items[0].metadata.memoryType).toBe("VERIFIED_EVIDENCE");
  });

  it("[4] retain() throws WriteGateError before making any HTTP call for a disallowed record", async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    await expect(
      provider.retain({ memoryType: "AAMR_VALID_RESULT", content: "x" } as MemoryRecordInput),
    ).rejects.toBeInstanceOf(WriteGateError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("[7] namespace separation: different memoryTypes tag into different namespaces", async () => {
    const seenTags: string[][] = [];
    global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/memories/list")) return { ok: true, status: 200, json: async () => ({ items: [], total: 0, limit: 1, offset: 0 }) } as Response;
      if (init?.body) seenTags.push(JSON.parse(String(init.body)).items[0].tags);
      return { ok: true, status: 200, json: async () => ({ success: true, bank_id: "researchos", items_count: 1, async: false }) } as Response;
    }) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    await provider.retain(VERIFIED);
    await provider.retain({
      memoryType: "NEGATIVE_EVIDENCE",
      content: "did not replicate",
      epistemicStatus: "EXTERNAL_MEASURED",
      reopenCondition: "Reopen on an independent replication.",
    });
    await provider.retain({ memoryType: "OPEN_QUESTION", content: "does X generalize to Y?" });

    expect(seenTags[0]).toContain("namespace:research_verified");
    expect(seenTags[1]).toContain("namespace:research_negative");
    expect(seenTags[2]).toContain("namespace:research_open_questions");
  });

  it("[8] dedup: retain() skips writing when a record with the same dedup tag already exists", async () => {
    let writeCalled = false;
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/memories/list")) {
        return { ok: true, status: 200, json: async () => ({ items: [{ id: "existing-id" }], total: 1, limit: 1, offset: 0 }) } as Response;
      }
      writeCalled = true;
      return { ok: true, status: 200, json: async () => ({ success: true, bank_id: "researchos", items_count: 1, async: false }) } as Response;
    }) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.retain(VERIFIED);
    expect(result).toEqual({ id: "existing-id", deduped: true });
    expect(writeCalled).toBe(false);
  });

  it("[D] retain is idempotent across a client-timeout-then-retry: a server-side success is recognized on retry via the stable dedup tag, never duplicated", async () => {
    // Fix D (2026-08-24): observed live during v1b's memory seed — Hindsight's
    // background consolidation competes with retain's own fact-extraction
    // call for DeepSeek capacity, so a write can succeed server-side after
    // the client's own timeout already fired and the caller saw a rejected
    // promise. A caller (e.g. scripts/seed-research-memory.ts) that retries
    // retain() with the same record must land on the record that already
    // exists, not create a duplicate — computeDedupKey() is deterministic
    // over record content alone, so the retry's dedup lookup finds exactly
    // what attempt 1 actually wrote, regardless of what the client observed.
    let writeCallCount = 0;
    let listCallCount = 0;
    const listTagsSeen: string[] = [];
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/memories/list")) {
        listCallCount++;
        listTagsSeen.push(new URL(String(url)).searchParams.get("tags") ?? "");
        // Attempt 1: nothing recorded yet. Retry: attempt 1's write actually
        // landed server-side, even though the client never saw the response.
        if (listCallCount === 1) {
          return { ok: true, status: 200, json: async () => ({ items: [], total: 0, limit: 1, offset: 0 }) } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [{ id: "server-side-id" }], total: 1, limit: 1, offset: 0 }),
        } as Response;
      }
      // The write endpoint — simulates AbortSignal.timeout firing client-side
      // on attempt 1, after the request already reached the server.
      writeCallCount++;
      throw new Error("The operation was aborted due to timeout");
    }) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");

    await expect(provider.retain(VERIFIED)).rejects.toThrow(/timeout/i);
    expect(writeCallCount).toBe(1);

    const retryResult = await provider.retain(VERIFIED);
    expect(retryResult).toEqual({ id: "server-side-id", deduped: true });

    // No second write on the retry — it took the dedup-hit branch instead of re-POSTing.
    expect(writeCallCount).toBe(1);

    // Both attempts searched for the exact same dedup tag: proof the retry's
    // identity is derived purely from record content, not from any per-attempt state.
    expect(listTagsSeen).toHaveLength(2);
    expect(listTagsSeen[0]).toBe(listTagsSeen[1]);
    expect(listTagsSeen[0]).toBe(dedupTag(computeDedupKey(VERIFIED)));
  });

  it("[8] computeDedupKey is stable for identical input and differs when content differs", () => {
    const k1 = computeDedupKey(VERIFIED);
    const k2 = computeDedupKey({ ...VERIFIED });
    const k3 = computeDedupKey({ ...VERIFIED, content: "a completely different finding" });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it("[6] recall() forwards query, scopes by namespace tags, and applies limit client-side (recall has no wire-level count field)", async () => {
    let captured: any;
    const tenResults = Array.from({ length: 10 }, (_, i) => ({
      id: `m${i}`,
      text: `result ${i}`,
      tags: [`dedup:hash${i}`],
      metadata: { memoryType: "OPEN_QUESTION" },
    }));
    vi.mocked(prisma.canonicalMemoryRecord.findMany).mockResolvedValueOnce(
      tenResults.map((_, i) => canonicalRow(`hash${i}`)) as never,
    );
    global.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      captured = JSON.parse(String(init!.body));
      return { ok: true, status: 200, json: async () => ({ results: tenResults }) } as Response;
    }) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.recall("temporal memory failures", { namespaces: ["research_negative"], limit: 5 });
    expect(captured.query).toBe("temporal memory failures");
    expect(captured.limit).toBeUndefined(); // not a real RecallRequest field
    expect(captured.tags).toContain("namespace:research_negative");
    expect(result.items.length).toBe(5); // 10 returned, capped to the requested limit client-side
  });

  /**
   * Found 2026-08-30. `limit` was applied to the RAW Hindsight node list, and
   * each retained record yields at least two nodes (a raw "observation" and a
   * derived "world" fact — the provider's own class docblock says so, and
   * parity.ts's distinctInOrder() already corrects for it). A limit of 20
   * therefore returned about 10 distinct records, each of them twice, and
   * formatPriorContext() then spent the prompt's character budget rendering
   * each one twice as well. Half the retrieval depth, silently.
   */
  const twoNodesPerRecord = (hashes: string[]) =>
    hashes.flatMap((h, i) => [
      { id: `${h}-observation`, text: `record ${i}`, tags: [`dedup:${h}`], scores: { final: 0.9 - i * 0.1 } },
      { id: `${h}-world`, text: `record ${i}`, tags: [`dedup:${h}`], scores: { final: 0.95 - i * 0.1 } },
    ]);

  it("[2026-08-30] recall()'s limit counts DISTINCT canonical records, not raw Hindsight nodes", async () => {
    const hashes = ["hash0", "hash1", "hash2"];
    vi.mocked(prisma.canonicalMemoryRecord.findMany).mockResolvedValueOnce(hashes.map((h) => canonicalRow(h)) as never);
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ results: twoNodesPerRecord(hashes) }),
    })) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.recall("query", { limit: 2 });

    expect(result.items).toHaveLength(2);
    // Two DIFFERENT records — not one record delivered twice, which is what
    // slicing the raw node list produced.
    expect(result.items.map((i) => i.record.canonicalId)).toEqual(["hash0", "hash1"]);
    // The surviving node for a record is its best-scoring one.
    expect(result.items[0].score).toBe(0.95);
  });

  it("[2026-08-30] recall() returns every distinct record when the limit is not the binding constraint, collapsing duplicates rather than emitting them", async () => {
    const hashes = ["hash0", "hash1", "hash2"];
    vi.mocked(prisma.canonicalMemoryRecord.findMany).mockResolvedValueOnce(hashes.map((h) => canonicalRow(h)) as never);
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ results: twoNodesPerRecord(hashes) }),
    })) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.recall("query", { limit: 20 });

    expect(result.items).toHaveLength(3); // 6 raw nodes in, 3 records out
    expect(new Set(result.items.map((i) => i.record.canonicalId)).size).toBe(3);
  });

  it("[M] recall() resolves memoryType from canonical metadata (Postgres), never from Hindsight's own metadata", async () => {
    // The actual V2 finding: Hindsight recalled a positive claim's metadata
    // mislabeled. Canonical metadata (VERIFIED_EVIDENCE) must win even when
    // Hindsight's own metadata field disagrees (NEGATIVE_EVIDENCE here).
    vi.mocked(prisma.canonicalMemoryRecord.findMany).mockResolvedValueOnce([
      canonicalRow("real-hash", { memoryType: "VERIFIED_EVIDENCE", sourceId: "pmid:123" }),
    ] as never);
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        results: [{ id: "m1", text: "some claim", tags: ["dedup:real-hash"], metadata: { memoryType: "NEGATIVE_EVIDENCE" } }],
      }),
    })) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.recall("query");
    expect(result.items).toHaveLength(1);
    expect(result.items[0].record.memoryType).toBe("VERIFIED_EVIDENCE");
    expect(result.items[0].record.sourceId).toBe("pmid:123");
  });

  it("[M] recall() prefers canonical.content over Hindsight's own echo when both are present", async () => {
    // Same principle as memoryType above, applied to content (added
    // 2026-08-24): Hindsight's background consolidation can restate text,
    // canonical is the ground truth, not the other way around.
    vi.mocked(prisma.canonicalMemoryRecord.findMany).mockResolvedValueOnce([
      canonicalRow("real-hash", { content: "the original, exact retained content" }),
    ] as never);
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        results: [{ id: "m1", text: "a paraphrase introduced by consolidation", tags: ["dedup:real-hash"], metadata: {} }],
      }),
    })) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.recall("query");
    expect(result.items[0].record.content).toBe("the original, exact retained content");
  });

  it("[M] recall() falls back to Hindsight's own text when canonical.content is null (pre-backfill rows)", async () => {
    vi.mocked(prisma.canonicalMemoryRecord.findMany).mockResolvedValueOnce([canonicalRow("real-hash")] as never); // content: null by default
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        results: [{ id: "m1", text: "only available from Hindsight's own echo", tags: ["dedup:real-hash"], metadata: {} }],
      }),
    })) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.recall("query");
    expect(result.items[0].record.content).toBe("only available from Hindsight's own echo");
  });

  it("[M] recall() drops items with no resolvable canonical metadata (UNKNOWN_METADATA policy — never guesses)", async () => {
    vi.mocked(prisma.canonicalMemoryRecord.findMany).mockResolvedValueOnce([] as never); // no canonical rows found
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        results: [{ id: "m1", text: "orphaned item", tags: ["dedup:unknown-hash"], metadata: { memoryType: "OPEN_QUESTION" } }],
      }),
    })) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    const result = await provider.recall("query");
    expect(result.items).toHaveLength(0);
    expect(result.empty).toBe(true);
  });

  it("[M] retain() writes canonical metadata keyed by dedupHash, from the input record, not from any Hindsight response field", async () => {
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/memories/list")) return { ok: true, status: 200, json: async () => ({ items: [], total: 0, limit: 1, offset: 0 }) } as Response;
      return { ok: true, status: 200, json: async () => ({ success: true, bank_id: "researchos", items_count: 1, async: false }) } as Response;
    }) as unknown as typeof fetch;

    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    await provider.retain(VERIFIED);

    expect(prisma.canonicalMemoryRecord.upsert).toHaveBeenCalled();
    const call = vi.mocked(prisma.canonicalMemoryRecord.upsert).mock.calls[0][0] as any;
    expect(call.where.dedupHash).toBe(computeDedupKey(VERIFIED));
    expect(call.create.memoryType).toBe("VERIFIED_EVIDENCE");
    expect(call.create.sourceId).toBe("pmid:40400752");
    expect(call.create.epistemicStatus).toBe("EXTERNAL_MEASURED");
    // Content storage (added 2026-08-24): the record's actual text survives
    // independently of Hindsight, which is the whole point — Hindsight is
    // one retrieval engine, not the owner of the research.
    expect(call.create.content).toBe(VERIFIED.content);
    expect(call.create.contentHash).toBe(createHash("sha256").update(VERIFIED.content).digest("hex"));
  });

  it("[9] the provider interface exposes no delete method — superseded records can never be destroyed through it", () => {
    const provider = new HindsightResearchMemoryProvider("http://127.0.0.1:8888");
    expect((provider as unknown as Record<string, unknown>).delete).toBeUndefined();
    expect((provider as unknown as Record<string, unknown>).deleteMemory).toBeUndefined();
  });
});

describe("[10] safeRecall / safeRetain — graceful fallback on provider failure", () => {
  it("safeRecall does not throw when the provider is down, and marks the result degraded rather than empty", async () => {
    // This test previously asserted `{ items: [], latencyMs: 0, empty: true }`
    // — the same value a healthy bank returns when it genuinely holds nothing
    // on the topic. RecallResult.empty is documented as "a healthy provider
    // responded but found nothing — distinct from a failed/degraded recall",
    // and the catch violated that contract directly. A restarting Hindsight
    // container therefore looked exactly like "no prior research exists", and
    // the run wrote its report as though hundreds of records did not.
    const failing = { recall: vi.fn().mockRejectedValue(new Error("down")) } as any;

    const result = await safeRecall(failing, "query");

    expect(result.items).toEqual([]);
    expect(result.degraded).toBe(true);
    expect(result.error).toContain("down");
    // The load-bearing assertion: a failure must NOT masquerade as emptiness.
    expect(result.empty).toBe(false);
  });

  it("safeRetain returns null instead of throwing on a transient failure", async () => {
    const failing = { retain: vi.fn().mockRejectedValue(new Error("down")) } as any;
    const result = await safeRetain(failing, VERIFIED);
    expect(result).toBeNull();
  });

  it("safeRetain still propagates WriteGateError — a caller bug, not a transient outage", async () => {
    const gateErr = new WriteGateError({ allowed: false, reason: "bad" });
    const failing = { retain: vi.fn().mockRejectedValue(gateErr) } as any;
    await expect(safeRetain(failing, VERIFIED)).rejects.toBeInstanceOf(WriteGateError);
  });
});
