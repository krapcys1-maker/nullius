/**
 * Deterministic, $0, zero-LLM sync watchdog (contract §3, §28) — compares
 * Memory A's canonical dedupHash/contentHash set against Memory B's
 * continuously-mirrored set (src/lib/memory-lab/sync.ts).
 *
 * Usage: pnpm tsx scripts/memory-lab-sync-watchdog.ts [--record] [--backfill]
 *   --backfill  before checking, $0-mirror every pre-existing canonical
 *               record that predates the continuous mirror (one-time catch-up)
 */
import "dotenv/config";
import { computeSyncStatus, backfillCanonicalMirror } from "../src/lib/memory-lab/sync";
import { recordExperimentEvent } from "../src/lib/memory-lab/state";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const shouldRecord = process.argv.includes("--record");
  const shouldBackfill = process.argv.includes("--backfill");

  if (shouldBackfill) {
    const result = await backfillCanonicalMirror();
    console.log(`[backfill] attempted=${result.attempted} mirrored=${result.mirrored} errors=${result.errors.length}`);
    if (result.errors.length) console.log(JSON.stringify(result.errors, null, 2));
  }

  const status = await computeSyncStatus();

  console.log(JSON.stringify(status, null, 2));
  console.log(`\nVERDICT: ${status.verdict}`);
  console.log(`A (canonical, live): ${status.aCount} records`);
  console.log(`B (mirror, continuous): ${status.bCount} records`);
  if (status.missingInB.length) console.log(`missingInB: ${status.missingInB.length} (expected if MEMORY_LAB_ENABLED was off for some writes, or a transient pending window)`);
  if (status.missingInA.length) console.log(`missingInA: ${status.missingInA.length} (should be 0 — B never originates canonical facts on its own)`);
  if (status.contentMismatch.length) console.log(`contentMismatch: ${status.contentMismatch.length} (should be 0 — investigate immediately)`);

  if (shouldRecord) {
    await recordExperimentEvent({
      controlProvider: "hindsight (bankId=researchos)",
      experimentalProvider: "hindsight_memlab_b0 canonical mirror (bankId=researchos_memlab_b0)",
      benchmarkStatus: "INFRA_ONLY",
      event: { script: "memory-lab-sync-watchdog.ts", ...status },
      // Canonical-mirror comparison only: Postgres reads plus (with
      // --backfill) Postgres writes. sync.ts never calls Hindsight retain().
      costUsd: 0,
      costBasis: "ZERO_BY_CONSTRUCTION",
      note: `Sync watchdog: ${status.verdict}`,
    });
    console.log("\n[memory-lab-sync-watchdog] recorded to MemoryLabExperiment.");
  }
}

main()
  .catch((e) => {
    console.error("[memory-lab-sync-watchdog] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
