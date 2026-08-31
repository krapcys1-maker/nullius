/**
 * Did an earlier run already find what the recent ones keep reporting absent?
 *
 * Recall surfaced two records from run cmt8rlp5u whose own text begins
 * "CODE_VERIFIED:" and names concrete systems for two of the three failure
 * modes. Every run since has returned NO_CANDIDATE_FOUND for those same
 * modes. Either the earlier finding was wrong, or the later runs stopped being
 * able to see it — and which of those is true matters more than any fix.
 *
 * Read-only.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const needle = process.argv[2] ?? "CODE_VERIFIED";

  const recs = await prisma.canonicalMemoryRecord.findMany({
    where: { content: { contains: needle } },
    select: { runId: true, memoryType: true, epistemicStatus: true, content: true, sourceUrl: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  console.log(`rekordy pamieci zawierajace "${needle}": ${recs.length}`);
  if (recs.length === 0) {
    console.log("Zero. To zero, nie odfiltrowany wynik.");
  }
  for (const r of recs) {
    console.log(`\n--- run ${r.runId ?? "(brak)"}  typ=${r.memoryType}  klasa=${r.epistemicStatus ?? "null"}`);
    if (r.sourceUrl) console.log(`    url: ${r.sourceUrl}`);
    console.log("    " + r.content.replace(/\s+/g, " ").slice(0, 700));
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
