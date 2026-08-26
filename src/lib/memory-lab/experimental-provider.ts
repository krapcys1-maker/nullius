/**
 * Memory B — an isolated, freely-mutable experimental ResearchMemoryProvider.
 *
 * B0 is deliberately "exact functional replica, isolated": the *same*
 * HindsightResearchMemoryProvider class Memory A uses (same retain/recall/
 * dedup/write-gate logic, unit-tested against both), pointed at
 * - a different Hindsight bank (isolation at the semantic-index layer), and
 * - a different canonical-metadata table, MemoryLabExperimentalRecord
 *   (isolation at the ground-truth-content layer).
 *
 * Nothing in this file ever touches `prisma.canonicalMemoryRecord` or the
 * "researchos" bank. See docs/memory-lab/ARCHITECTURE.md §Isolation and
 * tests/memory-lab-isolation.test.ts.
 */
import { prisma } from "@/lib/db/prisma";
import {
  HindsightResearchMemoryProvider,
  type CanonicalRecordRow,
  type CanonicalRecordStore,
} from "@/lib/research-memory/hindsight-provider";
import type { MemoryRecordInput } from "@/lib/research-memory/types";
import { bankIdForVariant, getHindsightBaseUrl } from "./config";
import { listSnapshotRecords } from "./snapshot";

/**
 * Builds a CanonicalRecordStore backed by MemoryLabExperimentalRecord,
 * scoped to one (bankId, variant). `sourceSnapshotId`, when given, is
 * stamped onto every row this store creates — used by seedFromSnapshot()
 * for traceability back to the frozen snapshot a record came from.
 * `origin`, when given, overrides the schema's default ("SNAPSHOT_SEED")
 * — e.g. the continuous Hindsight-index-sync path
 * (src/lib/memory-lab/hindsight-sync.ts) passes "CONTINUOUS_HINDSIGHT_SYNC"
 * so those rows are distinguishable from a one-time snapshot seed.
 */
export function createExperimentalCanonicalStore(
  bankId: string,
  variant: string,
  sourceSnapshotId?: string,
  origin?: string,
): CanonicalRecordStore {
  return {
    async upsert(args) {
      // `memoryId` is part of CanonicalRecordWriteData (hindsight-provider.ts)
      // because CanonicalMemoryRecord (Memory A's table) has that column —
      // MemoryLabExperimentalRecord never did (dedupHash alone is already
      // the stable identity here, same as CanonicalMemoryRecord's own
      // documented "memoryId equals dedupHash in this implementation").
      // Found live: the first real (non-mocked) write through this adapter
      // — the one-time paid B0 seed — failed Prisma's argument validation
      // on this exact field for all 102 records ("Unknown argument
      // `memoryId`"). Stripped here rather than adding an unused column,
      // since its value is always redundant with dedupHash anyway.
      const { dedupHash, memoryId: _memoryId, ...createData } = args.create as typeof args.create & { memoryId?: string };
      const { memoryId: _updateMemoryId, ...updateData } = args.update as typeof args.update & { memoryId?: string };
      return prisma.memoryLabExperimentalRecord.upsert({
        where: { bankId_dedupHash: { bankId, dedupHash } },
        create: {
          bankId,
          dedupHash,
          variant,
          sourceSnapshotId: sourceSnapshotId ?? null,
          ...(origin ? { origin } : {}),
          ...createData,
        },
        update: { ...updateData },
      });
    },
    async findMany(args) {
      const rows = await prisma.memoryLabExperimentalRecord.findMany({
        where: { bankId, dedupHash: { in: args.where.dedupHash.in } },
      });
      return rows as unknown as CanonicalRecordRow[];
    },
  };
}

export interface ExperimentalProviderOptions {
  variant?: "B0" | "B1";
  bankId?: string;
  /** Stamped onto every canonical row this instance writes via retain(). */
  sourceSnapshotId?: string;
  /** Overrides the default "SNAPSHOT_SEED" origin tag — see createExperimentalCanonicalStore(). */
  origin?: string;
}

/**
 * Constructs Memory B. `new HindsightResearchMemoryProvider({...})` — no
 * duplicated retain/recall logic, just different bankId/canonicalStore/name.
 */
export function createMemoryLabExperimentalProvider(options?: ExperimentalProviderOptions): HindsightResearchMemoryProvider {
  const variant = options?.variant ?? "B0";
  const bankId = options?.bankId ?? bankIdForVariant(variant);
  return new HindsightResearchMemoryProvider({
    baseUrl: getHindsightBaseUrl(),
    bankId,
    canonicalStore: createExperimentalCanonicalStore(bankId, variant, options?.sourceSnapshotId, options?.origin),
    providerName: `hindsight_memlab_${variant.toLowerCase()}`,
  });
}

export interface SeedResult {
  attempted: number;
  retained: number;
  deduped: number;
  errors: { dedupHash: string; error: string }[];
}

/**
 * Seeds Memory B from a frozen snapshot — reads MemoryLabSnapshotRecord
 * (never the live CanonicalMemoryRecord table), converts each row back into
 * a MemoryRecordInput, and retains it through the given provider. Because
 * computeDedupKey() is a pure function of (memoryType, sourceId, content),
 * re-deriving it from identical content reproduces the *same* dedupHash the
 * snapshot recorded — the basis of the §4 snapshot-validation proof (A's
 * hash set == B's seeded hash set).
 */
export async function seedExperimentalProviderFromSnapshot(
  provider: HindsightResearchMemoryProvider,
  snapshotId: string,
): Promise<SeedResult> {
  const records = await listSnapshotRecords(snapshotId);
  const result: SeedResult = { attempted: records.length, retained: 0, deduped: 0, errors: [] };

  for (const r of records) {
    const input: MemoryRecordInput = {
      memoryType: r.memoryType as MemoryRecordInput["memoryType"],
      content: r.content,
      sourceType: (r.sourceType ?? undefined) as MemoryRecordInput["sourceType"],
      sourceId: r.sourceId ?? undefined,
      sourceUrl: r.sourceUrl ?? undefined,
      runId: r.runId ?? undefined,
      mechanism: r.mechanism ?? undefined,
      regime: r.regime ?? undefined,
      failureMode: r.failureMode ?? undefined,
      evidenceStatus: r.evidenceStatus ?? undefined,
      verificationStatus: r.verificationStatus ?? undefined,
      epistemicStatus: (r.epistemicStatus ?? undefined) as MemoryRecordInput["epistemicStatus"],
      confidence: r.confidence ?? undefined,
      provenance: r.provenance ?? undefined,
      supersedes: r.supersedes ?? undefined,
      timestamp: r.originalCreatedAt.toISOString(),
    };
    try {
      const { deduped } = await provider.retain(input);
      if (deduped) result.deduped++;
      else result.retained++;
    } catch (err) {
      result.errors.push({ dedupHash: r.dedupHash, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return result;
}
