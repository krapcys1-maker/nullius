/**
 * Pre-flight check before rebuilding frozen seed state S0 (2026-08-24).
 * Confirms current Postgres contamination state for the two tables added
 * this session (CanonicalMemoryRecord, ResearchRunMemoryContext) before
 * any wipe/reseed — so the "before" counts are on record, not assumed.
 *
 * Run: pnpm tsx scripts/check-s0-contamination.ts
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const [canonicalCount, runContextCount, memoryOpCount] = await Promise.all([
    prisma.canonicalMemoryRecord.count(),
    prisma.researchRunMemoryContext.count(),
    prisma.memoryOperation.count(),
  ]);
  console.log(`CanonicalMemoryRecord rows: ${canonicalCount}`);
  console.log(`ResearchRunMemoryContext rows: ${runContextCount}`);
  console.log(`MemoryOperation rows (audit log, not wiped): ${memoryOpCount}`);

  if (canonicalCount > 0) {
    const sample = await prisma.canonicalMemoryRecord.findMany({ take: 10 });
    console.log("\nCanonicalMemoryRecord sample:");
    for (const row of sample) {
      console.log(`  ${row.dedupHash.slice(0, 12)}... memoryType=${row.memoryType} runId=${row.runId ?? "(none)"}`);
    }
  }
  if (runContextCount > 0) {
    const sample = await prisma.researchRunMemoryContext.findMany({ take: 10 });
    console.log("\nResearchRunMemoryContext sample:");
    for (const row of sample) {
      console.log(`  runId=${row.runId} tokenEstimate=${row.tokenEstimate} recalledAt=${row.recalledAt.toISOString()}`);
    }
  }
}

main()
  .catch((e) => {
    console.error("ERROR", e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
