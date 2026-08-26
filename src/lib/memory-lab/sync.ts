/**
 * Continuous canonical mirror + sync watchdog (contract §2-3, §28).
 *
 * The prior phase's snapshot mechanism (snapshot.ts) is a ONE-TIME freeze —
 * good for a frozen comparison baseline, but Memory A keeps growing after a
 * snapshot is taken, and nothing kept Memory B's canonical facts in sync
 * with that growth. This module closes that gap, at $0:
 *
 *   NEW CANONICAL RECORD (Memory A writes it for real)
 *           │
 *           ├── already in CanonicalMemoryRecord (Memory A, unchanged)
 *           └── mirrorCanonicalRecordToB() → MemoryLabExperimentalRecord
 *               (bankId = B0's bank, origin = CONTINUOUS_MIRROR)
 *
 * Deliberately CANONICAL FACTS ONLY — content, contentHash, metadata,
 * provenance, runId, timestamp, epistemicStatus, memoryType (contract §1's
 * exact field list). This is a plain Postgres-to-Postgres copy: it never
 * calls Hindsight's retain() (the part that costs real DeepSeek spend), so
 * it can run on every real write, forever, at $0. Memory B's Hindsight
 * semantic index (the DERIVED structure, not a canonical fact) can lag
 * behind and gets built later via the existing paid-gated seed path
 * (experimental-provider.ts) — contract §1 explicitly allows A and B to
 * have different derived structures, only requiring identical canonical
 * facts.
 *
 * The one call site (pipeline-bridge.ts's retainRunOutputs()) fires this
 * fire-and-forget, same safety shape as shadow.ts: never awaited by the
 * production write path, and this function independently guarantees it
 * never throws.
 */
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/utils/logger";
import { computeDedupKey } from "@/lib/research-memory/dedup";
import type { MemoryRecordInput } from "@/lib/research-memory/types";
import { bankIdForVariant, isMemoryLabEnabled } from "./config";

const MIRROR_VARIANT = "B0" as const;

/**
 * Mirrors one canonical write into Memory B's canonical table. A zero-cost
 * no-op unless MEMORY_LAB_ENABLED is set — same master-switch contract as
 * every other Memory Lab side effect (config.ts's own docblock: "if false,
 * no Memory Lab code path does anything with side effects"). Never throws
 * — every failure is caught and warn-logged, exactly like shadow.ts's own
 * write path, because this runs on Memory A's real production write path
 * and must never be able to affect it.
 */
export async function mirrorCanonicalRecordToB(record: MemoryRecordInput): Promise<void> {
  if (!isMemoryLabEnabled()) return;
  try {
    const bankId = bankIdForVariant(MIRROR_VARIANT);
    const dedupHash = computeDedupKey(record);
    const contentHash = createHash("sha256").update(record.content).digest("hex");
    const data = {
      variant: MIRROR_VARIANT,
      content: record.content,
      contentHash,
      memoryType: record.memoryType,
      epistemicStatus: record.epistemicStatus ?? null,
      sourceType: record.sourceType ?? null,
      sourceId: record.sourceId ?? null,
      sourceUrl: record.sourceUrl ?? null,
      runId: record.runId ?? null,
      mechanism: record.mechanism ?? null,
      regime: record.regime ?? null,
      failureMode: record.failureMode ?? null,
      evidenceStatus: record.evidenceStatus ?? null,
      verificationStatus: record.verificationStatus ?? null,
      provenance: record.provenance ?? null,
      confidence: record.confidence ?? null,
      supersedes: record.supersedes ?? null,
      origin: "CONTINUOUS_MIRROR",
    };
    await prisma.memoryLabExperimentalRecord.upsert({
      where: { bankId_dedupHash: { bankId, dedupHash } },
      // An existing row (e.g. already seeded from a snapshot, or a
      // previous mirror of the same content) keeps its own origin/variant —
      // this call only needs to guarantee the canonical facts are present
      // and current, not overwrite provenance about how the row got there
      // the first time. supersededBy is deliberately omitted for the same
      // reason writeCanonicalMetadata() omits it in hindsight-provider.ts.
      create: { bankId, dedupHash, ...data },
      update: {
        content: data.content,
        contentHash: data.contentHash,
        memoryType: data.memoryType,
        epistemicStatus: data.epistemicStatus,
        sourceType: data.sourceType,
        sourceId: data.sourceId,
        sourceUrl: data.sourceUrl,
        runId: data.runId,
        mechanism: data.mechanism,
        regime: data.regime,
        failureMode: data.failureMode,
        evidenceStatus: data.evidenceStatus,
        verificationStatus: data.verificationStatus,
        provenance: data.provenance,
        confidence: data.confidence,
        supersedes: data.supersedes,
      },
    });
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), memoryType: record.memoryType },
      "mirrorCanonicalRecordToB failed — Memory A's write already succeeded; B's canonical mirror will show SYNC_PENDING/SYNC_DRIFT until repaired",
    );
  }
}

/**
 * One-time, $0 catch-up for every CanonicalMemoryRecord written *before*
 * the continuous mirror existed (mirrorCanonicalRecordToB only fires on
 * writes from here forward). Same canonical-facts-only, no-Hindsight-call
 * shape — a plain Postgres-to-Postgres copy, safe to re-run (upsert,
 * idempotent). Unlike mirrorCanonicalRecordToB, this is an explicit,
 * deliberately-invoked operation (a script), not a passive hook — so it is
 * NOT gated behind isMemoryLabEnabled(): a human running it has already
 * decided to run it.
 */
export async function backfillCanonicalMirror(): Promise<{ attempted: number; mirrored: number; errors: { dedupHash: string; error: string }[] }> {
  const bankId = bankIdForVariant(MIRROR_VARIANT);
  const liveRows = await prisma.canonicalMemoryRecord.findMany();
  const errors: { dedupHash: string; error: string }[] = [];
  let mirrored = 0;

  for (const r of liveRows) {
    try {
      await prisma.memoryLabExperimentalRecord.upsert({
        where: { bankId_dedupHash: { bankId, dedupHash: r.dedupHash } },
        create: {
          bankId,
          dedupHash: r.dedupHash,
          variant: MIRROR_VARIANT,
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
          origin: "CONTINUOUS_MIRROR",
        },
        update: {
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
        },
      });
      mirrored++;
    } catch (err) {
      errors.push({ dedupHash: r.dedupHash, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { attempted: liveRows.length, mirrored, errors };
}

export type SyncVerdict = "SYNC_CLEAN" | "SYNC_PENDING" | "SYNC_DRIFT";

export interface SyncStatusResult {
  verdict: SyncVerdict;
  aCount: number;
  bCount: number;
  missingInB: string[];
  missingInA: string[];
  contentMismatch: { dedupHash: string; aContentHash: string; bContentHash: string }[];
  checkedAt: string;
}

/**
 * Deterministic, zero-LLM sync watchdog (contract §3, §28). Compares
 * Memory A's canonical dedupHash/contentHash set against Memory B's
 * mirrored set — no network call beyond Postgres.
 *
 * SYNC_CLEAN: identical sets, identical content hashes.
 * SYNC_PENDING: B is missing records A has, but nothing present in both
 *   disagrees — the expected, transient state right after a burst of new
 *   writes (mirroring is fire-and-forget, not synchronous with A's write).
 * SYNC_DRIFT: content hash disagreement, or B has a canonical id A doesn't
 *   (structurally shouldn't happen — B never originates new canonical
 *   facts on its own in this phase) — treated as the more serious verdict.
 */
export async function computeSyncStatus(): Promise<SyncStatusResult> {
  const bankId = bankIdForVariant(MIRROR_VARIANT);
  const [aRows, bRows] = await Promise.all([
    prisma.canonicalMemoryRecord.findMany({ select: { dedupHash: true, contentHash: true } }),
    prisma.memoryLabExperimentalRecord.findMany({ where: { bankId }, select: { dedupHash: true, contentHash: true } }),
  ]);

  const aByHash = new Map(aRows.map((r) => [r.dedupHash, r.contentHash]));
  const bByHash = new Map(bRows.map((r) => [r.dedupHash, r.contentHash]));

  const missingInB = [...aByHash.keys()].filter((h) => !bByHash.has(h));
  const missingInA = [...bByHash.keys()].filter((h) => !aByHash.has(h));
  const contentMismatch: SyncStatusResult["contentMismatch"] = [];
  for (const [hash, aHash] of aByHash) {
    const bHash = bByHash.get(hash);
    if (bHash !== undefined && bHash !== aHash) {
      contentMismatch.push({ dedupHash: hash, aContentHash: aHash, bContentHash: bHash });
    }
  }

  let verdict: SyncVerdict = "SYNC_CLEAN";
  if (contentMismatch.length > 0 || missingInA.length > 0) verdict = "SYNC_DRIFT";
  else if (missingInB.length > 0) verdict = "SYNC_PENDING";

  return {
    verdict,
    aCount: aRows.length,
    bCount: bRows.length,
    missingInB,
    missingInA,
    contentMismatch,
    checkedAt: new Date().toISOString(),
  };
}
