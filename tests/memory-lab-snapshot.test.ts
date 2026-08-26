import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.MEMORY_LAB_ENABLED = "true";

const liveCanonicalRows = [
  {
    dedupHash: "hash-a",
    memoryId: "hash-a",
    content: "Record A",
    contentHash: "content-hash-a",
    memoryType: "VERIFIED_EVIDENCE",
    epistemicStatus: "PAPER_CLAIM",
    sourceType: "PAPER",
    sourceId: "src-a",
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
    createdAt: new Date("2026-08-24T16:00:00Z"),
  },
  {
    dedupHash: "hash-b",
    memoryId: "hash-b",
    content: "Record B",
    contentHash: "content-hash-b",
    memoryType: "OPEN_QUESTION",
    epistemicStatus: null,
    sourceType: null,
    sourceId: null,
    sourceUrl: null,
    runId: "run-1",
    mechanism: null,
    regime: null,
    failureMode: null,
    evidenceStatus: null,
    verificationStatus: null,
    provenance: "explicit-import:test",
    confidence: null,
    supersedes: null,
    supersededBy: null,
    createdAt: new Date("2026-08-24T19:00:00Z"),
  },
];

// vi.mock factories are hoisted above top-level const declarations — state
// the mock needs (the Maps below) must go through vi.hoisted() so it exists
// by the time the factory runs, same reasoning as vitest's own docs example.
const { snapshotStore, snapshotRecordStore, prismaMock } = vi.hoisted(() => {
  const snapshotStore = new Map<string, unknown>();
  const snapshotRecordStore: unknown[] = [];
  const prismaMock = {
    canonicalMemoryRecord: { findMany: vi.fn() },
    memoryLabSnapshot: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        snapshotStore.set(args.data.snapshotId as string, args.data);
        return args.data;
      }),
      findUniqueOrThrow: vi.fn(async (args: { where: { snapshotId: string } }) => snapshotStore.get(args.where.snapshotId)),
      findUnique: vi.fn(async (args: { where: { snapshotId: string } }) => snapshotStore.get(args.where.snapshotId) ?? null),
    },
    memoryLabSnapshotRecord: {
      createMany: vi.fn(async (args: { data: unknown[] }) => {
        snapshotRecordStore.push(...args.data);
        return { count: args.data.length };
      }),
      findMany: vi.fn(async (args: { where: { snapshotId: string } }) =>
        snapshotRecordStore.filter((r) => (r as { snapshotId: string }).snapshotId === args.where.snapshotId),
      ),
    },
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  return { snapshotStore, snapshotRecordStore, prismaMock };
});

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaMock }));

import { createSnapshot, validateSnapshotIntegrity, computeAggregateHash } from "@/lib/memory-lab/snapshot";

describe("Memory Lab — snapshot", () => {
  beforeEach(() => {
    snapshotStore.clear();
    snapshotRecordStore.length = 0;
    vi.clearAllMocks();
    prismaMock.canonicalMemoryRecord.findMany.mockResolvedValue(liveCanonicalRows);
  });

  it("computeAggregateHash is order-independent", () => {
    const a = computeAggregateHash([
      { dedupHash: "x", contentHash: "1" },
      { dedupHash: "y", contentHash: "2" },
    ]);
    const b = computeAggregateHash([
      { dedupHash: "y", contentHash: "2" },
      { dedupHash: "x", contentHash: "1" },
    ]);
    expect(a).toBe(b);
  });

  it("computeAggregateHash changes when any record's content hash changes", () => {
    const a = computeAggregateHash([{ dedupHash: "x", contentHash: "1" }]);
    const b = computeAggregateHash([{ dedupHash: "x", contentHash: "1-modified" }]);
    expect(a).not.toBe(b);
  });

  it("createSnapshot reads only from canonicalMemoryRecord (Memory A, read-only) and never calls any update/delete on it", async () => {
    await createSnapshot({ snapshotId: "TEST_SNAPSHOT_1" });
    expect(prismaMock.canonicalMemoryRecord.findMany).toHaveBeenCalledTimes(1);
  });

  it("createSnapshot's manifest counts match the live record set exactly", async () => {
    const manifest = await createSnapshot({ snapshotId: "TEST_SNAPSHOT_2" });
    expect(manifest.canonicalRecordCount).toBe(2);
    expect(manifest.memoryTypeCounts).toEqual({ VERIFIED_EVIDENCE: 1, OPEN_QUESTION: 1 });
    expect(manifest.sourceRunCounts).toEqual({ "run-1": 2 });
    expect(manifest.provenanceCoverage).toBe(1); // only hash-b has non-null provenance
  });

  it("validateSnapshotIntegrity passes for an untampered snapshot", async () => {
    const manifest = await createSnapshot({ snapshotId: "TEST_SNAPSHOT_3" });
    const result = await validateSnapshotIntegrity(manifest.snapshotId);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("validateSnapshotIntegrity detects a missing frozen record (tamper-evidence)", async () => {
    const manifest = await createSnapshot({ snapshotId: "TEST_SNAPSHOT_4" });
    // Simulate one frozen row disappearing after the fact.
    const idx = snapshotRecordStore.findIndex((r) => (r as { snapshotId: string }).snapshotId === manifest.snapshotId);
    snapshotRecordStore.splice(idx, 1);

    const result = await validateSnapshotIntegrity(manifest.snapshotId);
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("returns a clear not-found result for an unknown snapshotId instead of throwing", async () => {
    const result = await validateSnapshotIntegrity("DOES_NOT_EXIST");
    expect(result.ok).toBe(false);
    expect(result.issues[0]).toMatch(/no MemoryLabSnapshot row/);
  });
});
