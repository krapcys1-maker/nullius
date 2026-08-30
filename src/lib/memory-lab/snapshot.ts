/**
 * PROJECT_MEMORY_SNAPSHOT — an immutable, point-in-time export of Memory
 * A's canonical knowledge (`CanonicalMemoryRecord`), frozen into
 * `MemoryLabSnapshot` + `MemoryLabSnapshotRecord`. See
 * docs/memory-lab/SNAPSHOT_PROTOCOL.md.
 *
 * Read-only with respect to Memory A: every function here only ever reads
 * `prisma.canonicalMemoryRecord`, never writes to it. Memory B is seeded
 * from the frozen `MemoryLabSnapshotRecord` rows this module writes, not
 * from the live table directly — so rebuilding Memory B later doesn't
 * silently depend on Memory A's table still holding the same rows.
 */
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";

export interface SnapshotManifest {
  snapshotId: string;
  createdAt: Date;
  sourceCommit: string | null;
  schemaVersion: number;
  canonicalRecordCount: number;
  aggregateHash: string;
  memoryTypeCounts: Record<string, number>;
  epistemicStatusCounts: Record<string, number>;
  sourceRunCounts: Record<string, number>;
  provenanceCoverage: number;
  label: string | null;
}

const SCHEMA_VERSION = 1;

/**
 * sha256 over the sorted `dedupHash:contentHash` pairs of every record in
 * the set — changes iff the record set or any record's content changed.
 * Order-independent (sorted first) so re-deriving this from a differently
 * ordered read of the same rows always agrees.
 */
export function computeAggregateHash(records: { dedupHash: string; contentHash: string }[]): string {
  const lines = records.map((r) => `${r.dedupHash}:${r.contentHash}`).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function countBy<T>(items: T[], key: (item: T) => string | null | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const k = key(item) ?? "UNKNOWN";
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return counts;
}

/**
 * Creates a new immutable snapshot from the live CanonicalMemoryRecord
 * table. `snapshotId` defaults to "PROJECT_MEMORY_SNAPSHOT_V1" — passing an
 * id that already exists throws (MemoryLabSnapshot.snapshotId is a primary
 * key), which is the immutability guarantee: there is no update path, only
 * "create a new one."
 */
export async function createSnapshot(options?: {
  snapshotId?: string;
  label?: string;
  sourceCommit?: string;
}): Promise<SnapshotManifest> {
  const snapshotId = options?.snapshotId ?? "PROJECT_MEMORY_SNAPSHOT_V1";

  const liveRecords = await prisma.canonicalMemoryRecord.findMany({ orderBy: { dedupHash: "asc" } });

  const aggregateHash = computeAggregateHash(liveRecords);
  const memoryTypeCounts = countBy(liveRecords, (r) => r.memoryType);
  const epistemicStatusCounts = countBy(liveRecords, (r) => r.epistemicStatus);
  const sourceRunCounts = countBy(liveRecords, (r) => r.runId);
  const provenanceCoverage = liveRecords.filter((r) => r.provenance !== null).length;

  await prisma.$transaction([
    prisma.memoryLabSnapshot.create({
      data: {
        snapshotId,
        sourceCommit: options?.sourceCommit ?? null,
        schemaVersion: SCHEMA_VERSION,
        canonicalRecordCount: liveRecords.length,
        aggregateHash,
        memoryTypeCounts,
        epistemicStatusCounts,
        sourceRunCounts,
        provenanceCoverage,
        label: options?.label ?? null,
      },
    }),
    // KNOWN GAP — MemoryLabSnapshotRecord cannot hold a complete negative.
    //
    // CanonicalMemoryRecord has `rejectionReason` and `reopenCondition`
    // (schema.prisma:675-676); MemoryLabSnapshotRecord does not, so the 17
    // fields copied below are every field there is a column for. The write gate
    // requires both on NEGATIVE_EVIDENCE and REJECTED_HYPOTHESIS, which means a
    // snapshot cannot reseed a single negative record — and
    // validateSnapshotIntegrity will not say so, because its aggregate hash
    // covers only dedupHash and contentHash.
    //
    // Fixing this needs two columns on MemoryLabSnapshotRecord and a re-taken
    // snapshot; schema changes are out of scope here. Until then,
    // seedExperimentalProviderFromSnapshot refuses outright rather than
    // producing a Memory B quietly missing the class of record that suppresses
    // future work.
    prisma.memoryLabSnapshotRecord.createMany({
      data: liveRecords.map((r) => ({
        snapshotId,
        dedupHash: r.dedupHash,
        content: r.content,
        contentHash: r.contentHash,
        memoryType: r.memoryType,
        epistemicStatus: r.epistemicStatus,
        sourceType: r.sourceType,
        sourceId: r.sourceId,
        sourceUrl: r.sourceUrl,
        runId: r.runId,
        mechanism: r.mechanism,
        regime: r.regime,
        failureMode: r.failureMode,
        evidenceStatus: r.evidenceStatus,
        verificationStatus: r.verificationStatus,
        provenance: r.provenance,
        confidence: r.confidence,
        supersedes: r.supersedes,
        supersededBy: r.supersededBy,
        originalCreatedAt: r.createdAt,
      })),
    }),
  ]);

  const manifest = await prisma.memoryLabSnapshot.findUniqueOrThrow({ where: { snapshotId } });
  return manifest as SnapshotManifest;
}

export async function getSnapshotManifest(snapshotId: string): Promise<SnapshotManifest | null> {
  return prisma.memoryLabSnapshot.findUnique({ where: { snapshotId } }) as Promise<SnapshotManifest | null>;
}

export async function listSnapshotRecords(snapshotId: string) {
  return prisma.memoryLabSnapshotRecord.findMany({ where: { snapshotId }, orderBy: { dedupHash: "asc" } });
}

export interface SnapshotIntegrityResult {
  ok: boolean;
  manifestRecordCount: number;
  actualRecordCount: number;
  manifestAggregateHash: string;
  recomputedAggregateHash: string;
  issues: string[];
}

/**
 * Tamper-evidence check: recomputes the aggregate hash from the frozen
 * `MemoryLabSnapshotRecord` rows and compares against the manifest's stored
 * value. Does NOT compare against the live CanonicalMemoryRecord table —
 * that table is expected to keep growing as ResearchOS keeps working; a
 * snapshot is frozen by design, not a live mirror.
 */
export async function validateSnapshotIntegrity(snapshotId: string): Promise<SnapshotIntegrityResult> {
  const manifest = await getSnapshotManifest(snapshotId);
  const records = await listSnapshotRecords(snapshotId);
  const issues: string[] = [];

  if (!manifest) {
    return {
      ok: false,
      manifestRecordCount: 0,
      actualRecordCount: records.length,
      manifestAggregateHash: "",
      recomputedAggregateHash: "",
      issues: [`no MemoryLabSnapshot row for snapshotId "${snapshotId}"`],
    };
  }

  const recomputedAggregateHash = computeAggregateHash(records);
  if (records.length !== manifest.canonicalRecordCount) {
    issues.push(`record count mismatch: manifest says ${manifest.canonicalRecordCount}, found ${records.length} MemoryLabSnapshotRecord rows`);
  }
  if (recomputedAggregateHash !== manifest.aggregateHash) {
    issues.push(`aggregate hash mismatch: manifest says ${manifest.aggregateHash}, recomputed ${recomputedAggregateHash}`);
  }

  return {
    ok: issues.length === 0,
    manifestRecordCount: manifest.canonicalRecordCount,
    actualRecordCount: records.length,
    manifestAggregateHash: manifest.aggregateHash,
    recomputedAggregateHash,
    issues,
  };
}
