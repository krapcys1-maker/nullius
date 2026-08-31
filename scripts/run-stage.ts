/**
 * Which stage is this run actually at, and how far from a final report.
 *
 * watch-run.ts answers "is it healthy". This answers "why is there no result
 * yet" — a question that deserves a stage list rather than a reassurance.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  if (!runId) {
    console.error("usage: tsx scripts/run-stage.ts <runId>");
    process.exit(2);
  }

  const run = await prisma.researchRun.findUnique({
    where: { id: runId },
    select: { status: true, maxIterations: true, maxRuntimeMinutes: true, startedAt: true },
  });
  if (!run) {
    console.log("run does not exist");
    await prisma.$disconnect();
    return;
  }

  const tasks = await prisma.agentTask.findMany({
    where: { runId },
    select: { agentName: true, status: true, startedAt: true, completedAt: true },
    orderBy: { createdAt: "asc" },
  });

  console.log("ZADANIA PO KOLEI:");
  tasks.forEach((t, i) => {
    const secs =
      t.startedAt && t.completedAt ? `${Math.round((t.completedAt.getTime() - t.startedAt.getTime()) / 1000)}s` : "";
    console.log(`  ${String(i + 1).padStart(2)}. ${t.agentName.padEnd(26)} ${t.status.padEnd(10)} ${secs}`);
  });

  const session = await prisma.agentSession.findFirst({ where: { runId }, select: { iterationCount: true } });
  const elapsedMin = run.startedAt ? (Date.now() - run.startedAt.getTime()) / 60000 : 0;

  console.log(`\nstatus:    ${run.status}`);
  console.log(`iteracja:  ${session?.iterationCount ?? 0} z ${run.maxIterations}`);
  console.log(`czas:      ${elapsedMin.toFixed(1)} min z ${run.maxRuntimeMinutes}`);

  // The report is produced by MetaReviewAgent, and the supervisor only
  // schedules it once reflection, verification, ranking and at least one
  // evolution pass have happened. Naming what is still missing is more useful
  // than a percentage.
  const done = new Set(tasks.filter((t) => t.status === "completed").map((t) => t.agentName));
  const REQUIRED = [
    "InitializerAgent",
    "LiteratureRetrievalAgent",
    "GenerationAgent",
    "ReflectionAgent",
    "VerificationAgent",
    "RankingAgent",
    "EvolutionAgent",
  ];
  const missing = REQUIRED.filter((a) => !done.has(a));
  console.log(
    missing.length === 0
      ? `\nWszystkie etapy przed raportem zrobione. Brakuje juz tylko MetaReviewAgent.`
      : `\nEtapy jeszcze niezrobione przed raportem: ${missing.join(", ")}`,
  );

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
