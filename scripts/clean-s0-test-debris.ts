/**
 * One-time cleanup before rebuilding frozen seed state S0 (2026-08-24).
 * Removes CanonicalMemoryRecord rows with runId=null — these can only be
 * test debris (every real seed/pipeline record sets runId; confirmed by
 * scripts/check-s0-contamination.ts finding exactly one such row, an
 * OPEN_QUESTION with no runId, which matches nothing in the intended
 * 28-record S0 definition and predates this table even existing at V2's
 * run time — so it cannot be V2 contamination either, just leftover from
 * this session's own Fix B development).
 *
 * Run: pnpm tsx scripts/clean-s0-test-debris.ts
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const orphans = await prisma.canonicalMemoryRecord.findMany({ where: { runId: null } });
  console.log(`Found ${orphans.length} CanonicalMemoryRecord row(s) with runId=null:`);
  for (const row of orphans) {
    console.log(`  dedupHash=${row.dedupHash} memoryType=${row.memoryType} createdAt=${row.createdAt.toISOString()}`);
  }
  if (orphans.length === 0) return;
  const result = await prisma.canonicalMemoryRecord.deleteMany({ where: { runId: null } });
  console.log(`Deleted ${result.count} row(s).`);
}

main()
  .catch((e) => {
    console.error("ERROR", e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
