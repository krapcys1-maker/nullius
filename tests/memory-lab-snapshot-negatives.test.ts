import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * A snapshot cannot carry a negative record, and nothing said so.
 *
 * createSnapshot copies 17 canonical fields; `rejectionReason` and
 * `reopenCondition` are not among them, because MemoryLabSnapshotRecord has no
 * columns for them (prisma/schema.prisma:754). The write gate requires both on
 * NEGATIVE_EVIDENCE and REJECTED_HYPOTHESIS — so seeding Memory B from a
 * snapshot rejected EVERY negative record, one at a time, as an ordinary
 * per-record error inside a SeedResult that reported hundreds of successes
 * beside them.
 *
 * validateSnapshotIntegrity does not catch it either: its aggregate hash covers
 * only dedupHash and contentHash, so it returns ok for a snapshot that provably
 * cannot reproduce Memory A.
 *
 * The consequence is not a smaller B. It is a B reseeded structurally missing
 * exactly the class of record that suppresses future work — so any A-vs-B
 * comparison measures the absence of the negatives rather than the experiment.
 * A parity claim resting on that is worse than no parity claim.
 */

const { snapshotRecords, prismaMock } = vi.hoisted(() => {
  const snapshotRecords: Record<string, unknown>[] = [];
  return {
    snapshotRecords,
    prismaMock: {
      memoryLabSnapshotRecord: { findMany: vi.fn(async () => snapshotRecords) },
      memoryLabSnapshot: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn() },
      memoryLabExperimentalRecord: { upsert: vi.fn(), findMany: vi.fn(async () => []) },
      canonicalMemoryRecord: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    },
  };
});

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaMock }));

import { seedExperimentalProviderFromSnapshot } from "@/lib/memory-lab/experimental-provider";
import type { HindsightResearchMemoryProvider } from "@/lib/research-memory/hindsight-provider";

const row = (memoryType: string, dedupHash: string) => ({
  snapshotId: "SNAP",
  dedupHash,
  content: `content for ${dedupHash}`,
  contentHash: `ch-${dedupHash}`,
  memoryType,
  epistemicStatus: "CODE_VERIFIED",
  sourceType: "PAPER",
  sourceId: `src-${dedupHash}`,
  sourceUrl: null,
  runId: "run-1",
  mechanism: null,
  regime: null,
  failureMode: null,
  evidenceStatus: null,
  verificationStatus: null,
  provenance: null,
  confidence: null,
  supersedes: null,
  supersededBy: null,
  originalCreatedAt: new Date("2026-08-24T16:00:00Z"),
});

function fakeProvider() {
  const retain = vi.fn(async () => ({ deduped: false }));
  return { provider: { retain } as unknown as HindsightResearchMemoryProvider, retain };
}

describe("seeding Memory B from a snapshot that cannot carry negatives", () => {
  beforeEach(() => {
    snapshotRecords.length = 0;
    vi.clearAllMocks();
  });

  it("refuses the whole seed when the snapshot holds NEGATIVE_EVIDENCE", async () => {
    snapshotRecords.push(row("SOURCE_CLAIM", "hash-a"), row("NEGATIVE_EVIDENCE", "hash-b"));
    const { provider, retain } = fakeProvider();

    await expect(seedExperimentalProviderFromSnapshot(provider, "SNAP")).rejects.toThrow(
      /rejectionReason\/reopenCondition/,
    );
    // Nothing is written: a half-seeded B is a B whose comparison against A is
    // silently invalid, which is the state this guard exists to prevent.
    expect(retain).not.toHaveBeenCalled();
  });

  it("refuses on REJECTED_HYPOTHESIS for the same reason", async () => {
    snapshotRecords.push(row("REJECTED_HYPOTHESIS", "hash-c"));
    const { provider } = fakeProvider();
    await expect(seedExperimentalProviderFromSnapshot(provider, "SNAP")).rejects.toThrow(/REJECTED_HYPOTHESIS/);
  });

  it("names the count and an example, so the message is actionable", async () => {
    snapshotRecords.push(row("NEGATIVE_EVIDENCE", "hash-x"), row("NEGATIVE_EVIDENCE", "hash-y"));
    const { provider } = fakeProvider();
    const err = (await seedExperimentalProviderFromSnapshot(provider, "SNAP").catch((e) => e)) as Error;
    expect(err.message).toContain("2 record(s)");
    expect(err.message).toContain("hash-x");
  });

  it("still seeds normally when the snapshot holds no negative records", async () => {
    snapshotRecords.push(row("SOURCE_CLAIM", "hash-1"), row("RUN_SUMMARY", "hash-2"));
    const { provider, retain } = fakeProvider();

    const result = await seedExperimentalProviderFromSnapshot(provider, "SNAP");

    expect(result).toMatchObject({ attempted: 2, retained: 2, deduped: 0 });
    expect(result.errors).toEqual([]);
    expect(retain).toHaveBeenCalledTimes(2);
  });
});
