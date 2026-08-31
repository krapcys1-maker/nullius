/** What this run actually inspected, and how deeply. Read-only. */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "VerificationAgent" },
    select: { output: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  type Insp = {
    repo?: string; outcome?: string; depth?: string; verdictReason?: string;
    filesExamined?: number; filesEnumerated?: number; negativeIsPartial?: boolean;
    searchedTerms?: string[]; oversizeSkipped?: string[]; treeTruncated?: boolean;
  };
  const all: Insp[] = [];
  for (const t of tasks) {
    const list = (t.output as { codeInspections?: unknown } | null)?.codeInspections;
    if (Array.isArray(list)) all.push(...(list as Insp[]));
  }

  if (all.length === 0) {
    console.log("ZERO inspekcji kodu zapisanych. To zero, nie stan przejsciowy.");
    await prisma.$disconnect();
    return;
  }

  const byRepo = new Map<string, Insp>();
  for (const i of all) if (i.repo) byRepo.set(i.repo, i);

  console.log(`inspekcje zapisane: ${all.length}, roznych repo: ${byRepo.size}\n`);
  for (const [repo, i] of byRepo) {
    console.log(`${repo}`);
    console.log(`   outcome=${i.outcome}  depth=${i.depth}`);
    console.log(`   plikow otwartych: ${i.filesExamined ?? "?"} z ${i.filesEnumerated ?? "?"}` +
      `   czesciowe=${i.negativeIsPartial === undefined ? "(brak pola)" : i.negativeIsPartial}`);
    if (i.treeTruncated) console.log(`   UWAGA: drzewo plikow uciete przez GitHub`);
    if (i.oversizeSkipped?.length) console.log(`   pominiete za duze: ${i.oversizeSkipped.join(", ").slice(0, 120)}`);
    if (i.verdictReason) console.log(`   powod: ${i.verdictReason.slice(0, 160)}`);
    if (i.searchedTerms?.length) console.log(`   szukane: ${i.searchedTerms.slice(0, 8).join(", ")}`);
    console.log("");
  }

  const deep = [...byRepo.values()].filter((i) => i.depth === "CODE_INSPECTED" || i.depth === "BENCHMARK_FOUND");
  console.log(`repo z odczytem kodu (CODE_INSPECTED lub glebiej): ${deep.length} z ${byRepo.size}`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
