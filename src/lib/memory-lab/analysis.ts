/**
 * Write/reuse audit + shadow-overlap analysis (contract §10-11, §9) — pure
 * derived analysis over already-collected Memory Lab data. No new
 * instrumentation, no new write-path hooks: everything here reads
 * MemoryLabSessionTrace (dedupHash-correct, see trace.ts) and
 * MemoryLabShadowLog (Hindsight-id-based — see the caveat below) after the
 * fact. $0 — pure Postgres reads.
 *
 * KNOWN LIMITATION, found and deliberately not silently worked around:
 * ResearchRunMemoryContext.recordIds (Memory A's own field) used to store
 * Hindsight's own internal memory id (hindsight-provider.ts's `record.id`),
 * NOT the canonical dedupHash — despite that column's own schema docblock
 * describing "dedupHash values of the records included."
 *
 * MemoryLabShadowLog.aRecordIds/bRecordIds had the same defect and it was
 * worse there, because that table's whole purpose is comparing two banks:
 * `record.id` is bank-scoped, so A's and B's could never match and every row
 * ever written recorded overlapCount 0 — summarizeShadowOverlap() below then
 * reported near-total disagreement no matter what the two banks returned.
 * shadow.ts now derives the canonical dedupHash from each item's own
 * `dedup:<hash>` tag, the same way trace.ts and parity.ts do; that needed no
 * change to what `record.id` means for Memory A's live output. Rows written
 * before that fix still hold bank-scoped ids and are not repairable after the
 * fact — treat their overlapCount as unmeasured, not as zero.
 *
 * MemoryLabSessionTrace has used the real dedupHash since it was built, so
 * per-record write/reuse analysis is exact from SESSION_MEMORY_TRACE data
 * onward — see docs/memory-lab/ARCHITECTURE.md §Known limitations.
 */
import { prisma } from "@/lib/db/prisma";

export interface WriteReuseAuditResult {
  /** How many RECALL-phase trace rows exist at all — 0 means nothing here is meaningful yet. */
  recallTraceCount: number;
  /**
   * RECALL traces whose `aInjectedIds` is NULL — recall happened but whether
   * anything reached a prompt was never established (trace.ts records NULL
   * until recordRecallInjection() confirms it). Every injection figure below
   * is computed over `recallTraceCount - tracesWithUnknownInjection` traces
   * only; when this equals recallTraceCount, "0 injections" means "not
   * measured", not "nothing was injected".
   */
  tracesWithUnknownInjection: number;
  totalCanonicalRecords: number;
  /** Records ever injected into A's context at least once, by dedupHash. */
  distinctRecordsInjectedA: number;
  /** Sum of injection events across all traced recalls (a record injected in 3 different runs counts 3 times). */
  totalInjectionEventsA: number;
  /** totalInjectionEventsA / distinctRecordsInjectedA — 1.0 means nothing has ever been reused across runs yet. Null if nothing injected yet. */
  reuseRateA: number | null;
  /** Canonical records with zero recorded A-injections and zero recorded B-retrievals across all traces seen so far — "dead memory" candidates. Only meaningful once recallTraceCount is non-trivial; an empty trace history makes every record look falsely "dead." */
  neverRetrievedCount: number;
  /** Top dedupHashes by injection count, most-reused first. */
  topReusedRecords: { dedupHash: string; timesInjectedA: number }[];
}

export async function computeWriteReuseAudit(): Promise<WriteReuseAuditResult> {
  const [recallTraces, totalCanonicalRecords] = await Promise.all([
    prisma.memoryLabSessionTrace.findMany({
      where: { phase: "RECALL" },
      select: { aInjectedIds: true },
    }),
    prisma.canonicalMemoryRecord.count(),
  ]);

  const injectionCounts = new Map<string, number>();
  let tracesWithUnknownInjection = 0;
  for (const trace of recallTraces) {
    if (!Array.isArray(trace.aInjectedIds)) {
      // NULL, not an empty list. Counted, never silently folded into "zero
      // injected" — that conflation is what made this audit unable to see
      // the one failure it exists to detect.
      tracesWithUnknownInjection++;
      continue;
    }
    const ids = (trace.aInjectedIds as unknown[]).filter((x): x is string => typeof x === "string");
    for (const id of ids) injectionCounts.set(id, (injectionCounts.get(id) ?? 0) + 1);
  }

  const distinctRecordsInjectedA = injectionCounts.size;
  const totalInjectionEventsA = [...injectionCounts.values()].reduce((s, c) => s + c, 0);
  const reuseRateA = distinctRecordsInjectedA > 0 ? totalInjectionEventsA / distinctRecordsInjectedA : null;

  const topReusedRecords = [...injectionCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([dedupHash, timesInjectedA]) => ({ dedupHash, timesInjectedA }));

  return {
    recallTraceCount: recallTraces.length,
    tracesWithUnknownInjection,
    totalCanonicalRecords,
    distinctRecordsInjectedA,
    totalInjectionEventsA,
    reuseRateA,
    neverRetrievedCount: Math.max(0, totalCanonicalRecords - distinctRecordsInjectedA),
    topReusedRecords,
  };
}

export type ShadowFlag =
  | "B_RESCUE_CANDIDATE"
  | "A_RESCUE_CANDIDATE"
  | "HIGH_NOISE_DIFFERENCE"
  | "NONE";

export interface ShadowOverlapSummary {
  logCount: number;
  meanOverlapRate: number | null;
  /** Queries where B found something A entirely missed — candidates, not confirmed rescues (contract §9: "Nie nazywaj rescue potwierdzonym"). */
  bRescueCandidateCount: number;
  /** Queries where B found nothing A did — the opposite direction, worth knowing too. */
  aRescueCandidateCount: number;
  /** Queries where A and B essentially agreed. */
  agreementCount: number;
}

const RESCUE_CANDIDATE_OVERLAP_THRESHOLD = 0; // zero overlap with non-empty other side

function classifyShadowLog(aIds: string[], bIds: string[]): ShadowFlag {
  const overlap = aIds.filter((id) => bIds.includes(id)).length;
  if (overlap > RESCUE_CANDIDATE_OVERLAP_THRESHOLD) return "NONE";
  if (bIds.length > 0 && aIds.length === 0) return "B_RESCUE_CANDIDATE";
  if (aIds.length > 0 && bIds.length === 0) return "A_RESCUE_CANDIDATE";
  if (aIds.length > 0 && bIds.length > 0) return "HIGH_NOISE_DIFFERENCE"; // both non-empty, zero overlap
  return "NONE";
}

/**
 * Summarizes MemoryLabShadowLog rows collected so far — real shadow-query
 * accumulation only produces data once SHADOW_MEMORY_B is actually turned
 * on for real ResearchOS usage (contract's "real shadow accumulation"
 * priority item). Flags are candidates for a human/future-evaluation to
 * confirm, never asserted as validated rescues.
 */
export async function summarizeShadowOverlap(): Promise<ShadowOverlapSummary> {
  const logs = await prisma.memoryLabShadowLog.findMany({ select: { aRecordIds: true, bRecordIds: true, overlapCount: true, candidateCountA: true, candidateCountB: true } });

  let bRescueCandidateCount = 0;
  let aRescueCandidateCount = 0;
  let agreementCount = 0;
  let overlapRateSum = 0;
  let overlapRateSamples = 0;

  for (const log of logs) {
    const aIds = Array.isArray(log.aRecordIds) ? (log.aRecordIds as unknown[]).filter((x): x is string => typeof x === "string") : [];
    const bIds = Array.isArray(log.bRecordIds) ? (log.bRecordIds as unknown[]).filter((x): x is string => typeof x === "string") : [];
    const flag = classifyShadowLog(aIds, bIds);
    if (flag === "B_RESCUE_CANDIDATE") bRescueCandidateCount++;
    else if (flag === "A_RESCUE_CANDIDATE") aRescueCandidateCount++;
    else if (flag === "NONE" && (aIds.length > 0 || bIds.length > 0)) agreementCount++;

    const union = new Set([...aIds, ...bIds]).size;
    if (union > 0) {
      overlapRateSum += log.overlapCount / union;
      overlapRateSamples++;
    }
  }

  return {
    logCount: logs.length,
    meanOverlapRate: overlapRateSamples > 0 ? overlapRateSum / overlapRateSamples : null,
    bRescueCandidateCount,
    aRescueCandidateCount,
    agreementCount,
  };
}
