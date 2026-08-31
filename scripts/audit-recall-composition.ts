/**
 * What is actually IN the recalled context block, and where did it come from?
 *
 * The block stopped being truncated (8043 -> 22590 chars) and carry-over from
 * the previous run did not move: still 1 of 18. So truncation was not the
 * binding constraint, and raising the recall limit on that assumption would be
 * guessing.
 *
 * This asks the question directly: of the records recall actually returned,
 * how many come from recent runs versus the legacy seed, and are the legacy
 * ones relevant or merely first? A crowding problem and a relevance problem
 * need opposite fixes — reserve slots for recent records, or improve the
 * query — and they are indistinguishable from the block's size alone.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  const ctx = await prisma.researchRunMemoryContext.findUnique({
    where: { runId },
    select: { contextText: true, recordIds: true },
  });
  if (!ctx) {
    console.log("brak wiersza kontekstu — to zero, nie stan przejsciowy");
    await prisma.$disconnect();
    process.exit(1);
  }

  const ids = (ctx.recordIds as string[] | null) ?? [];
  console.log(`blok: ${ctx.contextText.length} znakow, recordIds: ${ids.length}`);
  if (ids.length === 0) {
    console.log("recordIds puste — nie da sie powiedziec, skad pochodza wpisy. To luka, nie wynik.");
  }

  const recs = ids.length
    ? await prisma.canonicalMemoryRecord.findMany({
        where: { dedupHash: { in: ids } },
        select: { dedupHash: true, runId: true, memoryType: true, content: true, createdAt: true },
      })
    : [];

  const byRun = new Map<string, number>();
  for (const r of recs) byRun.set(r.runId ?? "(bez runId)", (byRun.get(r.runId ?? "(bez runId)") ?? 0) + 1);

  console.log(`\nrozwiazano ${recs.length} z ${ids.length} identyfikatorow`);
  console.log("zrodlo rekordow w bloku:");
  for (const [rid, n] of [...byRun.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(3)}  ${rid}`);
  }

  const byType = new Map<string, number>();
  for (const r of recs) byType.set(r.memoryType, (byType.get(r.memoryType) ?? 0) + 1);
  console.log("\ntypy: " + [...byType.entries()].map(([k, v]) => `${k}=${v}`).join("  "));

  console.log("\ntresc wpisow w bloku (pierwsze 20):");
  for (const r of recs.slice(0, 20)) {
    const age = r.runId ? r.runId.slice(0, 10) : "seed";
    console.log(`  [${age}/${r.memoryType}] ${r.content.replace(/\s+/g, " ").slice(0, 95)}`);
  }

  const total = await prisma.canonicalMemoryRecord.count();
  console.log(`\nbank ma ${total} rekordow lacznie; recall zwrocil ${ids.length}`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
