/**
 * Does this run's recalled context actually contain what the PREVIOUS run wrote?
 *
 * "Memory works" has meant three different things in this project and only the
 * third one matters:
 *   1. records were written        — V17 did this (18 rows)
 *   2. a context block was built   — V16 and V17 both did this (8043 chars)
 *   3. the block a prompt receives contains what an earlier run learned
 *
 * Only 3 is knowledge carried forward. Both earlier runs built a block of
 * exactly 8043 characters, which is what you would see if they were both
 * reading only the legacy seed and neither had learned anything from the
 * other. This measures 3 directly: it takes the distinctive content of the
 * previous run's records and looks for it, verbatim, in this run's block.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  const priorRunId = process.argv[3];
  if (!runId || !priorRunId) {
    console.error("usage: tsx scripts/audit-memory-carryover.ts <runId> <priorRunId>");
    process.exit(2);
  }

  const ctx = await prisma.researchRunMemoryContext.findUnique({
    where: { runId },
    select: { contextText: true },
  });
  if (!ctx?.contextText) {
    console.log(`run ${runId} has NO recalled context row. That is a zero, not a pending state.`);
    await prisma.$disconnect();
    process.exit(1);
  }
  const block = ctx.contextText;
  console.log(`blok kontekstu tego runu: ${block.length} znakow`);

  const prior = await prisma.canonicalMemoryRecord.findMany({
    where: { runId: priorRunId },
    select: { memoryType: true, content: true },
  });
  console.log(`poprzedni run ${priorRunId} zapisal: ${prior.length} rekordow`);
  if (prior.length === 0) {
    console.log("Poprzedni run nic nie zapisal, wiec ten test nic nie dowodzi. To nie jest zaliczenie.");
    await prisma.$disconnect();
    process.exit(2);
  }

  // Match on a distinctive slice rather than the whole string: the block
  // truncates to a char budget, so a record can be present and clipped.
  let found = 0;
  const missing: string[] = [];
  for (const r of prior) {
    const probe = r.content.trim().slice(0, 60);
    if (probe.length >= 20 && block.includes(probe)) found += 1;
    else missing.push(`[${r.memoryType}] ${r.content.slice(0, 70)}`);
  }

  console.log(`\nrekordow poprzedniego runu widocznych w tym bloku: ${found} z ${prior.length}`);
  if (missing.length > 0) {
    console.log("nieobecne:");
    for (const m of missing.slice(0, 10)) console.log("  " + m);
  }

  console.log(
    found > 0
      ? `\nTAK — system niesie wiedze miedzy runami. ${found} rekordow z poprzedniego runu trafilo do tekstu, ktory czyta model.`
      : `\nNIE — ani jeden rekord poprzedniego runu nie trafil do bloku. Zapis dziala, przenoszenie wiedzy nie.`,
  );
  await prisma.$disconnect();
  process.exit(found > 0 ? 0 : 1);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
