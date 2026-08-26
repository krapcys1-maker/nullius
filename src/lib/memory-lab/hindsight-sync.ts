/**
 * Continuous Hindsight-INDEX sync for Memory B — the paid counterpart to
 * sync.ts's free canonical mirror.
 *
 * Found this phase (user-reported and confirmed live: Memory B's Hindsight
 * bank had `fact_count: 0` while Memory A's had 293): the free continuous
 * mirror (sync.ts) only keeps CANONICAL FACTS in sync
 * (MemoryLabExperimentalRecord, a Postgres table) — it deliberately never
 * calls Hindsight's retain(), so Memory B's actual semantic/retrieval index
 * never grows past whatever a one-time paid seed put into it. Left alone,
 * this is exactly the drift the user warned about: canonical A/B staying
 * perfectly in sync while "Hindsight A: 500, Hindsight B: 102" — B slowly
 * going stale as a *retrieval* system even though its canonical mirror
 * looks perfect.
 *
 * This module is the fix: indexCanonicalRecordInB() calls a real Memory-B
 * provider's retain() — a genuine, billed Hindsight fact-extraction call,
 * same cost profile as the existing seed scripts — on every new canonical
 * record, keeping B's actual index current, not just its metadata mirror.
 *
 * Because this is a real, ongoing, UNBOUNDED recurring cost (proportional
 * to how much ResearchOS writes for as long as it's enabled), it is gated
 * behind its OWN explicit env flag (MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC,
 * config.ts) — separate from MEMORY_LAB_ENABLED and SHADOW_MEMORY_B, both
 * of which are and remain $0. See docs/memory-lab/ARCHITECTURE.md
 * §Continuous Hindsight-index sync for the cost math and the explicit
 * decision to keep this off by default even after the one-time seed.
 *
 * Same fire-and-forget, self-guarding safety shape as every other Memory
 * Lab hook in pipeline-bridge.ts: never awaited by the production write
 * path, never throws, and a failure here can never affect Memory A's
 * already-succeeded write.
 */
import { logger } from "@/lib/utils/logger";
import type { MemoryRecordInput } from "@/lib/research-memory/types";
import type { HindsightResearchMemoryProvider } from "@/lib/research-memory/hindsight-provider";
import { isHindsightIndexSyncEnabled, getDefaultBVariant } from "./config";
import { createMemoryLabExperimentalProvider } from "./experimental-provider";

let _indexSyncProvider: HindsightResearchMemoryProvider | undefined;
function getIndexSyncProvider(): HindsightResearchMemoryProvider {
  if (!_indexSyncProvider) {
    _indexSyncProvider = createMemoryLabExperimentalProvider({
      variant: getDefaultBVariant(),
      origin: "CONTINUOUS_HINDSIGHT_SYNC",
    });
  }
  return _indexSyncProvider;
}

/** Test-only: forces a fresh provider on the next call. */
export function resetIndexSyncProviderForTests() {
  _indexSyncProvider = undefined;
}

/**
 * Indexes one canonical record into Memory B's real Hindsight bank — a
 * genuine, billed retain() call. Zero-cost no-op unless BOTH
 * MEMORY_LAB_ENABLED and MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC are set. Never
 * throws — every failure is caught and warn-logged; Memory A's write has
 * already succeeded by the time this runs and must never be undone or
 * blocked by anything that happens here.
 */
export async function indexCanonicalRecordInB(record: MemoryRecordInput): Promise<void> {
  if (!isHindsightIndexSyncEnabled()) return;
  try {
    await getIndexSyncProvider().retain(record);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), memoryType: record.memoryType },
      "indexCanonicalRecordInB failed — Memory B's Hindsight index will lag until repaired; Memory A's write already succeeded and is unaffected",
    );
  }
}
