/** Which providers this run's sources came from, and which repos it holds. Read-only. */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  const byType = await prisma.sourceDocument.groupBy({ by: ["sourceType"], where: { runId }, _count: true });
  console.log("zrodla wg typu:");
  if (byType.length === 0) console.log("  ZERO zrodel — to zero, nie stan przejsciowy");
  for (const t of byType) console.log(`  ${String(t.sourceType).padEnd(10)} ${t._count}`);

  const gh = await prisma.sourceDocument.findMany({
    where: { runId, sourceType: "github" },
    select: { title: true, url: true },
  });
  console.log(`\nrepozytoria github: ${gh.length}`);
  for (const g of gh) console.log(`  ${g.title}  ${g.url ?? ""}`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
