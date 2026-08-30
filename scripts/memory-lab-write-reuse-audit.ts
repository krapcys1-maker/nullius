/**
 * Write/reuse audit + shadow-overlap summary (contract §10-11, §9) — $0,
 * pure Postgres reads over already-collected SESSION_MEMORY_TRACE and
 * MemoryLabShadowLog data. See src/lib/memory-lab/analysis.ts for the
 * known dedupHash-vs-Hindsight-id limitation this respects.
 *
 * Usage: pnpm tsx scripts/memory-lab-write-reuse-audit.ts
 */
import "dotenv/config";
import { computeWriteReuseAudit, summarizeShadowOverlap } from "../src/lib/memory-lab/analysis";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const writeReuse = await computeWriteReuseAudit();
  console.log("=== Write/reuse audit (from SESSION_MEMORY_TRACE) ===");
  console.log(JSON.stringify(writeReuse, null, 2));
  if (writeReuse.recallTraceCount === 0) {
    console.log("\nNo RECALL-phase traces exist yet — this becomes meaningful once ResearchOS runs with MEMORY_LAB_ENABLED=true.");
  }

  const shadow = await summarizeShadowOverlap();
  console.log("\n=== Shadow overlap summary (from MemoryLabShadowLog) ===");
  console.log(JSON.stringify(shadow, null, 2));
  if (shadow.logCount === 0) {
    console.log("\nNo shadow logs exist yet — requires SHADOW_MEMORY_B=true during real ResearchOS usage.");
  }
}

main()
  .catch((e) => {
    console.error("[memory-lab-write-reuse-audit] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
