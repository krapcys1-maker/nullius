/** Prints a run's final report. Read-only. */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  const r = await prisma.finalReport.findFirst({ where: { runId }, orderBy: { createdAt: "desc" } });
  if (!r) {
    console.log("BRAK RAPORTU dla tego runu — to zero, nie odfiltrowany wynik");
    await prisma.$disconnect();
    process.exit(1);
  }
  console.log("TYTUL: " + r.title);
  console.log("\n--- STRESZCZENIE ---");
  console.log(String(r.executiveSummary ?? "(puste)"));
  const md = String(r.markdown ?? "");
  console.log(`\n--- RAPORT: ${md.length} znakow, pierwsze 2500 ---`);
  console.log(md.slice(0, 2500));
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
