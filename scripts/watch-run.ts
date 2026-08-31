/**
 * One-shot progress snapshot for a run. No polling loop — call it when you
 * want to know, so the caller decides the cadence.
 *
 * Reports the things a run can lie about: task failures are shown with their
 * reasons rather than summed into a count, and every "0" is printed as a zero
 * rather than omitted, because a missing line reads as absence of a problem.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";
import { getModelCostUsd } from "@/lib/runs/service";

async function main() {
  const runId = process.argv[2];
  if (!runId) {
    console.error("usage: tsx scripts/watch-run.ts <runId>");
    process.exit(2);
  }

  const run = await prisma.researchRun.findUnique({
    where: { id: runId },
    select: { id: true, status: true, startedAt: true, completedAt: true, error: true, maxModelCostUsd: true },
  });
  if (!run) {
    console.log(`run ${runId} does not exist`);
    await prisma.$disconnect();
    process.exit(1);
  }

  const [sessions, tasksByStatus, sources, hyps, evidence, reports, modelCalls, toolFailures, memCtx, memRecords] =
    await Promise.all([
      prisma.agentSession.findMany({ where: { runId }, select: { status: true, iterationCount: true } }),
      prisma.agentTask.groupBy({ by: ["status"], where: { runId }, _count: true }),
      prisma.sourceDocument.count({ where: { runId } }),
      prisma.hypothesis.count({ where: { runId } }),
      prisma.evidence.count({ where: { runId } }),
      prisma.finalReport.count({ where: { runId } }),
      prisma.modelCall.count({ where: { runId } }),
      prisma.toolCall.count({ where: { runId, error: { not: null } } }),
      prisma.researchRunMemoryContext.findUnique({ where: { runId }, select: { contextText: true } }),
      prisma.canonicalMemoryRecord.count({ where: { runId } }),
    ]);

  const cost = await getModelCostUsd(runId);
  const elapsedMin = run.startedAt ? (Date.now() - run.startedAt.getTime()) / 60000 : 0;

  console.log(`run       ${run.id}`);
  console.log(`status    ${run.status}${run.error ? `  error: ${run.error.slice(0, 120)}` : ""}`);
  console.log(`elapsed   ${elapsedMin.toFixed(1)} min`);
  console.log(`iteration ${sessions.map((s) => `${s.status}:${s.iterationCount}`).join(", ") || "(no session yet)"}`);
  console.log(`tasks     ${tasksByStatus.map((t) => `${t.status}=${t._count}`).join("  ") || "(none)"}`);
  console.log(`sources=${sources}  hypotheses=${hyps}  evidence=${evidence}  reports=${reports}`);
  console.log(`modelCalls=${modelCalls}  failedToolCalls=${toolFailures}`);
  console.log(`cost      $${cost.toFixed(4)} of $${run.maxModelCostUsd?.toFixed(2) ?? "(no cap)"}`);
  console.log(
    `memory    priorContext=${memCtx ? `${memCtx.contextText?.length ?? 0} chars` : "NOT SET"}  ` +
      `canonicalRecordsWritten=${memRecords}`,
  );

  const failed = await prisma.agentTask.findMany({
    where: { runId, status: { in: ["failed", "blocked"] } },
    select: { agentName: true, status: true, verificationResult: true },
    orderBy: { createdAt: "desc" },
    take: 8,
  });
  if (failed.length > 0) {
    console.log(`\nfailed/blocked tasks (${failed.length} shown):`);
    for (const f of failed) {
      const r = (f.verificationResult as { reason?: string } | null)?.reason ?? "(no verificationResult recorded)";
      console.log(`  ${f.status.padEnd(8)} ${f.agentName.padEnd(24)} ${r.slice(0, 110)}`);
    }
  } else {
    console.log("\nfailed/blocked tasks: 0");
  }

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
