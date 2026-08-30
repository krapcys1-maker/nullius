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
      // Both of these exist on MemoryLabExperimentalRecord (its own schema
      // comment: "Memory B must stay field-for-field identical to Memory A or
      // a parity experiment measures the schema difference rather than the
      // retrieval difference") and both were being dropped on the floor here.
      // A NEGATIVE_EVIDENCE record arrived in B stripped of the one field that
      // makes a negative actionable, and computeSyncStatus() compared only
      // dedupHash/contentHash, so the loss reported SYNC_CLEAN — a mirror that
      // silently drops a column while certifying itself complete.
      rejectionReason: record.rejectionReason ?? null,
      reopenCondition: record.reopenCondition ?? null,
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
        rejectionReason: data.rejectionReason,
        reopenCondition: data.reopenCondition,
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
          rejectionReason: r.rejectionReason,
          reopenCondition: r.reopenCondition,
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
          rejectionReason: r.rejectionReason,
          reopenCondition: r.reopenCondition,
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
  /**
   * Records present in both banks whose content hashes agree but whose
   * non-content canonical fields do not.
   *
   * contentHash covers `content` and nothing else, so a mirror that silently
   * dropped a column certified itself SYNC_CLEAN: `reopenCondition` was in
   * fact never copied at all, and this watchdog reported a clean sync over
   * every negative in the bank with its reopen path missing. A field the
   * comparison does not look at is a field the mirror does not have to carry.
   */
  fieldMismatch: { dedupHash: string; field: string; aValue: string | null; bValue: string | null }[];
  checkedAt: string;
}

/**
 * The canonical fields compared beyond contentHash. Deliberately the two the
 * mirror was found to be dropping rather than all sixteen: adding a field here
 * without also adding it to the mirror turns every row into a false
 * SYNC_DRIFT, so the list grows only alongside a proven copy.
 */
const COMPARED_FIELDS = ["rejectionReason", "reopenCondition"] as const;

/**
 * Deterministic, zero-LLM sync watchdog (contract §3, §28). Compares
 * Memory A's canonical dedupHash/contentHash set against Memory B's
 * mirrored set — no network call beyond Postgres.
 *
 * SYNC_CLEAN: identical sets, identical content hashes, and agreement on
 *   every field in COMPARED_FIELDS.
 * SYNC_PENDING: B is missing records A has, but nothing present in both
 *   disagrees — the expected, transient state right after a burst of new
 *   writes (mirroring is fire-and-forget, not synchronous with A's write).
 * SYNC_DRIFT: content hash disagreement, a COMPARED_FIELDS disagreement, or
 *   B has a canonical id A doesn't (structurally shouldn't happen — B never
 *   originates new canonical facts on its own in this phase) — treated as
 *   the more serious verdict.
 */
export async function computeSyncStatus(): Promise<SyncStatusResult> {
  const bankId = bankIdForVariant(MIRROR_VARIANT);
  const select = { dedupHash: true, contentHash: true, rejectionReason: true, reopenCondition: true } as const;
  const [aRows, bRows] = await Promise.all([
    prisma.canonicalMemoryRecord.findMany({ select }),
    prisma.memoryLabExperimentalRecord.findMany({ where: { bankId }, select }),
  ]);

  type ComparedRow = { contentHash: string; rejectionReason: string | null; reopenCondition: string | null };
  const aByHash = new Map<string, ComparedRow>(aRows.map((r) => [r.dedupHash, r]));
  const bByHash = new Map<string, ComparedRow>(bRows.map((r) => [r.dedupHash, r]));

  const missingInB = [...aByHash.keys()].filter((h) => !bByHash.has(h));
  const missingInA = [...bByHash.keys()].filter((h) => !aByHash.has(h));
  const contentMismatch: SyncStatusResult["contentMismatch"] = [];
  const fieldMismatch: SyncStatusResult["fieldMismatch"] = [];
  for (const [hash, aRow] of aByHash) {
    const bRow = bByHash.get(hash);
    if (bRow === undefined) continue;
    if (bRow.contentHash !== aRow.contentHash) {
      contentMismatch.push({ dedupHash: hash, aContentHash: aRow.contentHash, bContentHash: bRow.contentHash });
    }
    for (const field of COMPARED_FIELDS) {
      const aValue = aRow[field] ?? null;
      const bValue = bRow[field] ?? null;
      if (aValue !== bValue) fieldMismatch.push({ dedupHash: hash, field, aValue, bValue });
    }
  }

  let verdict: SyncVerdict = "SYNC_CLEAN";
  if (contentMismatch.length > 0 || fieldMismatch.length > 0 || missingInA.length > 0) verdict = "SYNC_DRIFT";
  else if (missingInB.length > 0) verdict = "SYNC_PENDING";

  return {
    verdict,
    aCount: aRows.length,
    bCount: bRows.length,
    missingInB,
    missingInA,
    contentMismatch,
    fieldMismatch,
    checkedAt: new Date().toISOString(),
  };
}
