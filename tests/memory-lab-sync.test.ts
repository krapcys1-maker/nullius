import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.MEMORY_LAB_HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    memoryLabExperimentalRecord: { upsert: vi.fn().mockResolvedValue({}), findMany: vi.fn().mockResolvedValue([]) },
    canonicalMemoryRecord: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

import { mirrorCanonicalRecordToB, computeSyncStatus, backfillCanonicalMirror } from "@/lib/memory-lab/sync";
import { computeDedupKey } from "@/lib/research-memory/dedup";
import { resetMemoryLabEnvForTests, bankIdForVariant } from "@/lib/memory-lab/config";
import { prisma } from "@/lib/db/prisma";
import type { MemoryRecordInput } from "@/lib/research-memory/types";

const upsertMock = prisma.memoryLabExperimentalRecord.upsert as unknown as ReturnType<typeof vi.fn>;
const experimentalFindMany = prisma.memoryLabExperimentalRecord.findMany as unknown as ReturnType<typeof vi.fn>;
const canonicalFindMany = prisma.canonicalMemoryRecord.findMany as unknown as ReturnType<typeof vi.fn>;

const RECORD: MemoryRecordInput = {
  memoryType: "VERIFIED_EVIDENCE",
  content: "Continuous-sync test record.",
  sourceId: "sync-test:1",
};

function setMemoryLabEnabled(enabled: boolean) {
  resetMemoryLabEnvForTests();
  process.env.MEMORY_LAB_ENABLED = String(enabled);
}

describe("Memory Lab — continuous canonical mirror (sync.ts)", () => {
  beforeEach(() => {
    upsertMock.mockClear();
    experimentalFindMany.mockClear();
    canonicalFindMany.mockClear();
  });

  it("is a zero-cost no-op when MEMORY_LAB_ENABLED is false — the same master switch every other Memory Lab side effect respects", async () => {
    setMemoryLabEnabled(false);
    await mirrorCanonicalRecordToB(RECORD);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("mirrors into MemoryLabExperimentalRecord scoped to B0's bankId, with origin=CONTINUOUS_MIRROR", async () => {
    setMemoryLabEnabled(true);
    await mirrorCanonicalRecordToB(RECORD);

    expect(upsertMock).toHaveBeenCalledTimes(1);
    const args = upsertMock.mock.calls[0][0];
    expect(args.where.bankId_dedupHash.bankId).toBe(bankIdForVariant("B0"));
    expect(args.create.origin).toBe("CONTINUOUS_MIRROR");
    expect(args.create.variant).toBe("B0");
  });

  it("computes the SAME dedupHash Memory A's own write path would compute — the basis of the canonicalRecordId parity requirement", async () => {
    setMemoryLabEnabled(true);
    await mirrorCanonicalRecordToB(RECORD);

    const args = upsertMock.mock.calls[0][0];
    expect(args.where.bankId_dedupHash.dedupHash).toBe(computeDedupKey(RECORD));
    expect(args.create.dedupHash).toBe(computeDedupKey(RECORD));
  });

  /**
   * Found 2026-08-30. The mirror copied 16 fields and silently dropped
   * rejectionReason and reopenCondition, both of which exist on
   * MemoryLabExperimentalRecord precisely so B stays field-for-field identical
   * to A. A NEGATIVE_EVIDENCE record therefore arrived in B stripped of the
   * one field that makes a negative actionable — and computeSyncStatus()
   * compared only dedupHash/contentHash, so the loss still reported
   * SYNC_CLEAN.
   */
  it("carries rejectionReason and reopenCondition into B, on both the create and the update path", async () => {
    setMemoryLabEnabled(true);
    await mirrorCanonicalRecordToB({
      memoryType: "NEGATIVE_EVIDENCE",
      content: "Graph expansion did not improve recall.",
      epistemicStatus: "EXTERNAL_MEASURED",
      rejectionReason: "lost every pairwise comparison",
      reopenCondition: "Reopen if a query-seeded variant is measured on the same held-out set.",
    });

    const args = upsertMock.mock.calls[0][0];
    expect(args.create.reopenCondition).toContain("query-seeded");
    expect(args.create.rejectionReason).toBe("lost every pairwise comparison");
    // The update path matters just as much: a record already mirrored before
    // this fix must be repaired the next time it is written, not left stripped.
    expect(args.update.reopenCondition).toContain("query-seeded");
    expect(args.update.rejectionReason).toBe("lost every pairwise comparison");
  });

  it("never throws even when the mirror write itself fails — Memory A's write already succeeded by the time this runs", async () => {
    setMemoryLabEnabled(true);
    upsertMock.mockRejectedValueOnce(new Error("db down"));
    await expect(mirrorCanonicalRecordToB(RECORD)).resolves.toBeUndefined();
  });

  it("an existing row's origin/variant is not clobbered by a later mirror call (update omits those fields)", async () => {
    setMemoryLabEnabled(true);
    await mirrorCanonicalRecordToB(RECORD);
    const args = upsertMock.mock.calls[0][0];
    expect(args.update.origin).toBeUndefined();
    expect(args.update.variant).toBeUndefined();
  });
});

describe("Memory Lab — backfillCanonicalMirror", () => {
  beforeEach(() => {
    upsertMock.mockClear();
    canonicalFindMany.mockClear();
  });

  it("runs even when MEMORY_LAB_ENABLED is false — it's an explicit, deliberately-invoked catch-up, not a passive hook", async () => {
    setMemoryLabEnabled(false);
    canonicalFindMany.mockResolvedValue([
      { dedupHash: "h1", contentHash: "c1", content: "x", memoryType: "OPEN_QUESTION", epistemicStatus: null, sourceType: null, sourceId: null, sourceUrl: null, runId: null, mechanism: null, regime: null, failureMode: null, evidenceStatus: null, verificationStatus: null, provenance: null, confidence: null, supersedes: null },
    ]);
    const result = await backfillCanonicalMirror();
    expect(result.mirrored).toBe(1);
    expect(upsertMock).toHaveBeenCalledTimes(1);
  });

  it("mirrors every pre-existing canonical record with origin=CONTINUOUS_MIRROR, preserving A's own contentHash exactly (no recomputation)", async () => {
    canonicalFindMany.mockResolvedValue([
      { dedupHash: "h1", contentHash: "c1-exact", content: "x", memoryType: "OPEN_QUESTION", epistemicStatus: null, sourceType: null, sourceId: null, sourceUrl: null, runId: null, mechanism: null, regime: null, failureMode: null, evidenceStatus: null, verificationStatus: null, provenance: null, confidence: null, supersedes: null },
    ]);
    const result = await backfillCanonicalMirror();
    expect(result).toEqual({ attempted: 1, mirrored: 1, errors: [] });
    const args = upsertMock.mock.calls[0][0];
    expect(args.create.contentHash).toBe("c1-exact");
    expect(args.create.origin).toBe("CONTINUOUS_MIRROR");
    expect(args.where.bankId_dedupHash.bankId).toBe(bankIdForVariant("B0"));
  });

  it("backfills rejectionReason and reopenCondition too — the catch-up path had the same gap as the live mirror", async () => {
    canonicalFindMany.mockResolvedValue([
      {
        dedupHash: "h1", contentHash: "c1", content: "x", memoryType: "NEGATIVE_EVIDENCE", epistemicStatus: "EXTERNAL_MEASURED",
        sourceType: null, sourceId: null, sourceUrl: null, runId: null, mechanism: null, regime: null, failureMode: null,
        evidenceStatus: null, verificationStatus: null, provenance: null, confidence: null, supersedes: null,
        rejectionReason: "did not replicate", reopenCondition: "Reopen on an independent replication.",
      },
    ]);
    await backfillCanonicalMirror();
    const args = upsertMock.mock.calls[0][0];
    expect(args.create.reopenCondition).toBe("Reopen on an independent replication.");
    expect(args.create.rejectionReason).toBe("did not replicate");
    expect(args.update.reopenCondition).toBe("Reopen on an independent replication.");
  });

  it("continues past a per-record failure and reports it instead of losing the whole batch", async () => {
    canonicalFindMany.mockResolvedValue([
      { dedupHash: "h1", contentHash: "c1", content: "x", memoryType: "OPEN_QUESTION", epistemicStatus: null, sourceType: null, sourceId: null, sourceUrl: null, runId: null, mechanism: null, regime: null, failureMode: null, evidenceStatus: null, verificationStatus: null, provenance: null, confidence: null, supersedes: null },
      { dedupHash: "h2", contentHash: "c2", content: "y", memoryType: "OPEN_QUESTION", epistemicStatus: null, sourceType: null, sourceId: null, sourceUrl: null, runId: null, mechanism: null, regime: null, failureMode: null, evidenceStatus: null, verificationStatus: null, provenance: null, confidence: null, supersedes: null },
    ]);
    upsertMock.mockRejectedValueOnce(new Error("row error")).mockResolvedValueOnce({});
    const result = await backfillCanonicalMirror();
    expect(result.attempted).toBe(2);
    expect(result.mirrored).toBe(1);
    expect(result.errors).toEqual([{ dedupHash: "h1", error: "row error" }]);
  });
});

describe("Memory Lab — sync watchdog (computeSyncStatus)", () => {
  beforeEach(() => {
    canonicalFindMany.mockClear();
    experimentalFindMany.mockClear();
  });

  it("SYNC_CLEAN when A and B sets match exactly", async () => {
    canonicalFindMany.mockResolvedValue([{ dedupHash: "h1", contentHash: "c1" }]);
    experimentalFindMany.mockResolvedValue([{ dedupHash: "h1", contentHash: "c1" }]);
    const status = await computeSyncStatus();
    expect(status.verdict).toBe("SYNC_CLEAN");
    expect(status.missingInB).toEqual([]);
    expect(status.missingInA).toEqual([]);
    expect(status.contentMismatch).toEqual([]);
  });

  it("SYNC_PENDING when B hasn't caught up yet but nothing disagrees", async () => {
    canonicalFindMany.mockResolvedValue([
      { dedupHash: "h1", contentHash: "c1" },
      { dedupHash: "h2", contentHash: "c2" },
    ]);
    experimentalFindMany.mockResolvedValue([{ dedupHash: "h1", contentHash: "c1" }]);
    const status = await computeSyncStatus();
    expect(status.verdict).toBe("SYNC_PENDING");
    expect(status.missingInB).toEqual(["h2"]);
  });

  it("SYNC_DRIFT when a shared id has mismatched content hashes", async () => {
    canonicalFindMany.mockResolvedValue([{ dedupHash: "h1", contentHash: "c1" }]);
    experimentalFindMany.mockResolvedValue([{ dedupHash: "h1", contentHash: "DIFFERENT" }]);
    const status = await computeSyncStatus();
    expect(status.verdict).toBe("SYNC_DRIFT");
    expect(status.contentMismatch).toEqual([{ dedupHash: "h1", aContentHash: "c1", bContentHash: "DIFFERENT" }]);
  });

  it("SYNC_DRIFT when a shared id agrees on content but B is missing the reopen condition — a hash-only comparison called this CLEAN", async () => {
    // The exact live shape of the mirror bug: identical content, identical
    // contentHash, and B holding null where A holds the negative's way out.
    // contentHash covers `content` and nothing else, so this watchdog
    // certified the loss as a clean sync.
    canonicalFindMany.mockResolvedValue([
      { dedupHash: "h1", contentHash: "c1", rejectionReason: null, reopenCondition: "Reopen on a query-seeded variant." },
    ]);
    experimentalFindMany.mockResolvedValue([{ dedupHash: "h1", contentHash: "c1", rejectionReason: null, reopenCondition: null }]);
    const status = await computeSyncStatus();
    expect(status.verdict).toBe("SYNC_DRIFT");
    expect(status.contentMismatch).toEqual([]); // hashes agree — that was the whole problem
    expect(status.fieldMismatch).toEqual([
      { dedupHash: "h1", field: "reopenCondition", aValue: "Reopen on a query-seeded variant.", bValue: null },
    ]);
  });

  it("SYNC_DRIFT when B has an id A doesn't (structurally shouldn't happen)", async () => {
    canonicalFindMany.mockResolvedValue([]);
    experimentalFindMany.mockResolvedValue([{ dedupHash: "ghost", contentHash: "c1" }]);
    const status = await computeSyncStatus();
    expect(status.verdict).toBe("SYNC_DRIFT");
    expect(status.missingInA).toEqual(["ghost"]);
  });

  it("only reads Memory B's B0-bank-scoped rows, never a bare unscoped query", async () => {
    canonicalFindMany.mockResolvedValue([]);
    experimentalFindMany.mockResolvedValue([]);
    await computeSyncStatus();
    expect(experimentalFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ bankId: bankIdForVariant("B0") }) }));
  });
});
