/**
 * Shadow mode (contract §22-24, docs/memory-lab/SHADOW_MODE.md).
 *
 * SHADOW_MEMORY_B=true lets Memory B observe real production recall
 * queries — ingest, index, retrieve diagnostically — WITHOUT ever
 * influencing what ResearchOS actually answers with. The one call site
 * that wires this in (src/lib/research-memory/pipeline-bridge.ts,
 * ensureRunMemoryContext) only ever does `void shadowCompareRecall(...)` —
 * fire-and-forget, never awaited by the production path, and every
 * function in this file independently guarantees it never throws.
 *
 * Both MEMORY_LAB_ENABLED and SHADOW_MEMORY_B must be true (config.ts,
 * isShadowModeEnabled()) — two flags, not one, so shadow mode can't turn on
 * by accident as a side effect of enabling the rest of Memory Lab.
 */
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/utils/logger";
import type { RecallResult, RecallResultItem } from "@/lib/research-memory/types";
import { canonicalRecordId } from "@/lib/research-memory/dedup";
import { isShadowModeEnabled, getDefaultBVariant } from "./config";
import { createMemoryLabExperimentalProvider } from "./experimental-provider";
import type { HindsightResearchMemoryProvider } from "@/lib/research-memory/hindsight-provider";

let _shadowProvider: HindsightResearchMemoryProvider | undefined;

function getShadowProvider(): HindsightResearchMemoryProvider {
  if (!_shadowProvider) {
    _shadowProvider = createMemoryLabExperimentalProvider({ variant: getDefaultBVariant() });
  }
  return _shadowProvider;
}

/** Test-only: forces a fresh provider (and therefore a fresh bankId) on the next call. */
export function resetShadowProviderForTests() {
  _shadowProvider = undefined;
}

export interface ShadowCompareInput {
  runId?: string;
  query: string;
  /** Memory A's already-computed result — this function performs zero extra Memory A calls. */
  aResult: RecallResult;
}

/**
 * Thin, file-local alias — the trace.ts shape, and for the same reason.
 *
 * The ids logged here MUST be canonical dedupHash values, never Hindsight's
 * own `record.id`: that id is bank-scoped (dedup.ts's own docblock, confirmed
 * live), so Memory A's and Memory B's ids can never match even for
 * byte-identical content. This file compared `record.id` on both sides, so
 * every MemoryLabShadowLog row ever written recorded overlapCount 0, and
 * analysis.ts's summarizeShadowOverlap() then classified essentially every
 * query as HIGH_NOISE_DIFFERENCE / a rescue candidate — total disagreement
 * reported as a finding, regardless of what the two banks actually returned.
 * parity.ts and trace.ts were both fixed for this; this file was missed.
 *
 * Rows written BEFORE this fix still hold Hindsight ids and still read as
 * zero overlap; they cannot be repaired after the fact, because the mapping
 * from a bank-scoped id back to a canonical hash is not recoverable from the
 * log. Treat any shadow log row predating this change as uninformative.
 */
function canonicalId(item: RecallResultItem): string {
  return canonicalRecordId(item.record);
}

/**
 * The only function pipeline-bridge.ts calls. Always resolves, never
 * rejects — every internal failure (B unreachable, DB write failure,
 * anything) is caught and logged as a `MemoryLabShadowLog.errorB` row
 * (or, if even the DB write fails, a warn log) rather than propagating.
 * A no-op, zero-cost early return when shadow mode is disabled.
 */
export async function shadowCompareRecall(input: ShadowCompareInput): Promise<void> {
  if (!isShadowModeEnabled()) return;

  const queryHash = createHash("sha256").update(input.query).digest("hex");
  const aRecordIds = input.aResult.items.map(canonicalId);
  const t0 = Date.now();

  let bRecordIds: string[] = [];
  let bLatencyMs: number | undefined;
  let errorB: string | undefined;

  try {
    const provider = getShadowProvider();
    const bResult = await provider.recall(input.query);
    bLatencyMs = Date.now() - t0;
    bRecordIds = bResult.items.map(canonicalId);
  } catch (err) {
    bLatencyMs = Date.now() - t0;
    errorB = err instanceof Error ? err.message : String(err);
  }

  const overlapCount = aRecordIds.filter((id) => bRecordIds.includes(id)).length;

  try {
    await prisma.memoryLabShadowLog.create({
      data: {
        runId: input.runId ?? null,
        queryHash,
        aRecordIds,
        bRecordIds,
        overlapCount,
        aLatencyMs: input.aResult.latencyMs,
        bLatencyMs: bLatencyMs ?? null,
        candidateCountA: input.aResult.items.length,
        candidateCountB: bRecordIds.length,
        errorB: errorB ?? null,
      },
    });
  } catch (err) {
    logger.warn({ err }, "shadowCompareRecall: failed to write MemoryLabShadowLog row — shadow observation lost, production path unaffected");
  }
}
