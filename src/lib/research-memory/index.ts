import { env, isMemoryEnabled } from "@/lib/utils/env";
import { logger } from "@/lib/utils/logger";
import { HindsightResearchMemoryProvider } from "./hindsight-provider";
import { WriteGateError } from "./write-gate";
import type { MemoryRecordInput, RecallOptions, RecallResult, ResearchMemoryProvider } from "./types";

export * from "./types";
export { validateWriteGate, WriteGateError, type WriteGateResult } from "./write-gate";
export { computeDedupKey, dedupTag } from "./dedup";
export { HindsightResearchMemoryProvider } from "./hindsight-provider";

let _provider: ResearchMemoryProvider | null | undefined;

/**
 * Returns the active memory provider, or `null` when
 * RESEARCH_MEMORY_ENABLED=false (the default, and mandatory for Pilot V1) —
 * so ResearchOS behaves exactly as it did before this integration. Nothing
 * in this module makes a network call when memory is disabled.
 */
export function getResearchMemoryProvider(): ResearchMemoryProvider | null {
  if (!isMemoryEnabled()) return null;
  if (_provider !== undefined) return _provider;
  const providerName = env().RESEARCH_MEMORY_PROVIDER;
  _provider = providerName === "hindsight" ? new HindsightResearchMemoryProvider() : null;
  return _provider;
}

/** Test-only: clears the cached provider instance. */
export function resetResearchMemoryProvider() {
  _provider = undefined;
}

/**
 * Failure behavior (spec §20): if memory is enabled but Hindsight is
 * unreachable, WARN and continue without memory — never throw and never
 * take the run down with it. A WriteGateError is different: that's the
 * caller asking to write something it shouldn't, not a transient outage, so
 * it always propagates rather than being silently swallowed.
 */
export async function safeRecall(
  provider: ResearchMemoryProvider,
  query: string,
  options?: RecallOptions,
): Promise<RecallResult> {
  try {
    return await provider.recall(query, options);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "research memory recall failed — continuing without memory");
    return { items: [], latencyMs: 0, empty: true };
  }
}

export async function safeRetain(
  provider: ResearchMemoryProvider,
  record: MemoryRecordInput,
): Promise<{ id: string; deduped: boolean } | null> {
  try {
    return await provider.retain(record);
  } catch (err) {
    if (err instanceof WriteGateError) throw err;
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "research memory retain failed — continuing without memory");
    return null;
  }
}
