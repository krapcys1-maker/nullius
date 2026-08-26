/**
 * SESSION_MEMORY_TRACE (contract §6-7) — full observable memory lifecycle
 * per real ResearchOS turn. See MemoryLabSessionTrace's schema docblock for
 * field meanings.
 *
 * Two call sites, both in pipeline-bridge.ts, both fire-and-forget and
 * self-guarding (never throw into the production path) — same safety shape
 * as shadow.ts and sync.ts:
 *   - recordRecallTrace() — after ensureRunMemoryContext()'s real recall.
 *   - recordRetainTrace() — after retainRunOutputs()'s real write loop.
 *
 * Gated behind isMemoryLabEnabled() only — the A-side fields always
 * populate when Memory Lab is on; B-side fields populate only when shadow
 * mode is ALSO on (recordRecallTrace makes its own independent B recall()
 * call in that case, rather than sharing shadow.ts's — a small, deliberate
 * duplication of a $0 call to keep this module fully independent of
 * shadow.ts's already-audited internals; see ARCHITECTURE.md).
 *
 * IDs stored here are canonical dedupHash values, not Hindsight's own
 * internal memory id — recovered from each RecallResultItem's own
 * `dedup:<hash>` tag (already public on MemoryRecord.tags, no change to
 * hindsight-provider.ts needed). This is deliberately DIFFERENT from
 * ResearchRunMemoryContext.recordIds and MemoryLabShadowLog's
 * aRecordIds/bRecordIds, both of which store Hindsight's own id despite
 * ResearchRunMemoryContext's schema docblock describing dedupHash — a
 * pre-existing discrepancy this phase found but does not fix (fixing it
 * would change hindsight-provider.ts's `record.id` semantics for Memory
 * A's live production output, a real behavior change, not a safe
 * additive one — see docs/memory-lab/ARCHITECTURE.md §Known limitations).
 * This table uses the correct identity from day one instead of inheriting
 * that gap, so it can actually join back to CanonicalMemoryRecord/
 * MemoryLabExperimentalRecord by dedupHash.
 */
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/utils/logger";
import type { RecallResult, RecallResultItem } from "@/lib/research-memory/types";
import { canonicalRecordId } from "@/lib/research-memory/dedup";
import { isMemoryLabEnabled, isShadowModeEnabled, getDefaultBVariant, bankIdForVariant } from "./config";
import { createMemoryLabExperimentalProvider } from "./experimental-provider";

/** Thin, file-local alias — keeps call sites below unchanged; the real logic lives in research-memory/dedup.ts (shared with parity.ts) since this exact "record.id is bank-scoped, dedup tag isn't" issue applies anywhere two banks' recall results get compared. */
function canonicalId(item: RecallResultItem): string {
  return canonicalRecordId(item.record);
}

async function canonicalStateHash(): Promise<string | null> {
  try {
    const [count, newest] = await Promise.all([
      prisma.canonicalMemoryRecord.count(),
      prisma.canonicalMemoryRecord.findFirst({ orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    ]);
    return createHash("sha256").update(`${count}:${newest?.createdAt.toISOString() ?? "none"}`).digest("hex");
  } catch {
    return null;
  }
}

let _traceProvider: ReturnType<typeof createMemoryLabExperimentalProvider> | undefined;
function getTraceProvider() {
  if (!_traceProvider) _traceProvider = createMemoryLabExperimentalProvider({ variant: getDefaultBVariant() });
  return _traceProvider;
}

/** Test-only: forces a fresh provider on the next call — the trace.ts analog of shadow.ts's resetShadowProviderForTests(). A prior version of this file had no such export, which an adversarial audit flagged as an asymmetry worth closing (tests/memory-lab-trace.test.ts's own setFlags() helper was calling shadow.ts's reset instead, which does nothing for this module's own singleton). */
export function resetTraceProviderForTests() {
  _traceProvider = undefined;
}

export interface RecallTraceInput {
  runId: string;
  query: string;
  aResult: RecallResult;
}

/** Never throws. Zero-cost no-op when Memory Lab is disabled. */
export async function recordRecallTrace(input: RecallTraceInput): Promise<void> {
  if (!isMemoryLabEnabled()) return;
  try {
    const queryHash = createHash("sha256").update(input.query).digest("hex");
    const aContextTokens = Math.ceil(input.aResult.items.reduce((s, i) => s + i.record.content.length, 0) / 4);

    let bRetrievedIds: string[] | null = null;
    let bScores: (number | null)[] | null = null;
    let bContextTokens: number | null = null;
    let bLatencyMs: number | null = null;
    let experimentalVersion: string | null = null;

    if (isShadowModeEnabled()) {
      experimentalVersion = `hindsight:${bankIdForVariant(getDefaultBVariant())}`;
      try {
        const bResult = await getTraceProvider().recall(input.query);
        bRetrievedIds = bResult.items.map(canonicalId);
        bScores = bResult.items.map((i) => i.score ?? null);
        bContextTokens = Math.ceil(bResult.items.reduce((s, i) => s + i.record.content.length, 0) / 4);
        bLatencyMs = bResult.latencyMs;
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : String(err) }, "recordRecallTrace: B-side recall failed — A-side trace still recorded");
      }
    }

    await prisma.memoryLabSessionTrace.create({
      data: {
        sessionId: input.runId,
        turnId: "recall",
        phase: "RECALL",
        queryHash,
        queryPreview: input.query.slice(0, 200),
        canonicalStateHash: await canonicalStateHash(),
        controlVersion: "hindsight:researchos",
        experimentalVersion,
        aRetrievedIds: input.aResult.items.map(canonicalId),
        aScores: input.aResult.items.map((i) => i.score ?? null),
        aInjectedIds: input.aResult.empty ? [] : input.aResult.items.map(canonicalId),
        aContextTokens,
        aLatencyMs: input.aResult.latencyMs,
        bRetrievedIds: bRetrievedIds ?? undefined,
        bScores: bScores ?? undefined,
        bContextTokens: bContextTokens ?? undefined,
        bLatencyMs: bLatencyMs ?? undefined,
        whichMemoryProducedAnswer: "A",
      },
    });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), runId: input.runId }, "recordRecallTrace failed — production recall path unaffected");
  }
}

export interface RetainTraceInput {
  runId: string;
  newCanonicalRecordIds: string[];
  attemptedCount: number;
  retainedCount: number;
}

/** Never throws. Zero-cost no-op when Memory Lab is disabled. */
export async function recordRetainTrace(input: RetainTraceInput): Promise<void> {
  if (!isMemoryLabEnabled()) return;
  try {
    await prisma.memoryLabSessionTrace.create({
      data: {
        sessionId: input.runId,
        turnId: "retain",
        phase: "RETAIN",
        canonicalStateHash: await canonicalStateHash(),
        controlVersion: "hindsight:researchos",
        whichMemoryProducedAnswer: "A",
        newCanonicalRecordIds: input.newCanonicalRecordIds,
        attemptedCount: input.attemptedCount,
        retainedCount: input.retainedCount,
        // The continuous mirror (sync.ts) is fire-and-forget — not known
        // synchronously here. scripts/memory-lab-sync-watchdog.ts is the
        // after-the-fact source of truth for whether it actually landed.
        bMirrorStatus: "PENDING_ASYNC",
      },
    });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), runId: input.runId }, "recordRetainTrace failed — production retain path unaffected");
  }
}
