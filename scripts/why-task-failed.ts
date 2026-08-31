/**
 * Why did a task fail? Reads every place a reason could have been recorded.
 *
 * Exists because watch-run.ts showed two failed GenerationAgent tasks with
 * "(no verificationResult recorded)" — a failure whose cause was not written
 * to the column that names causes. A failure with no recorded reason is the
 * defect class arriving at the moment it does the most damage: three of them
 * in a row open the circuit breaker, and nothing on the row says what to fix.
 *
 * So this looks in all four places rather than trusting one: the task row, the
 * run's event stream, the ToolCall log, and the ModelCall log.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  const agentFilter = process.argv[3];
  if (!runId) {
    console.error("usage: tsx scripts/why-task-failed.ts <runId> [agentName]");
    process.exit(2);
  }

  const tasks = await prisma.agentTask.findMany({
    where: { runId, status: { in: ["failed", "blocked"] }, ...(agentFilter ? { agentName: agentFilter } : {}) },
    orderBy: { createdAt: "desc" },
    take: 6,
    select: {
      id: true, agentName: true, status: true, createdAt: true, startedAt: true,
      verificationResult: true, output: true, failureFingerprint: true,
    },
  });

  if (tasks.length === 0) {
    console.log("no failed or blocked tasks — that is a real zero, not a missing query");
    await prisma.$disconnect();
    return;
  }

  for (const t of tasks) {
    console.log(`\n=== ${t.agentName}  ${t.status}  task ${t.id}`);
    console.log(`    fingerprint: ${t.failureFingerprint ?? "(none)"}`);
    console.log(`    verificationResult: ${JSON.stringify(t.verificationResult) ?? "null"}`);
    const out = t.output as Record<string, unknown> | null;
    console.log(`    output: ${out ? JSON.stringify(out).slice(0, 300) : "null"}`);

    const events = await prisma.agentEvent.findMany({
      where: { runId, createdAt: { gte: t.startedAt ?? t.createdAt } },
      orderBy: { createdAt: "asc" },
      take: 6,
      select: { eventType: true, agentName: true, title: true, message: true },
    });
    if (events.length > 0) {
      console.log("    events after this task started:");
      for (const e of events) {
        console.log(`      [${e.eventType}] ${e.agentName} — ${e.title}: ${(e.message ?? "").slice(0, 160)}`);
      }
    }

    const calls = await prisma.modelCall.findMany({
      where: { runId, taskId: t.id },
      select: { status: true, error: true, promptTokens: true, completionTokens: true, model: true },
    });
    console.log(`    model calls: ${calls.length}`);
    for (const c of calls) {
      console.log(
        `      ${c.status} ${c.model} in=${c.promptTokens ?? "?"} out=${c.completionTokens ?? "?"}` +
          `${c.error ? `  ERROR: ${c.error.slice(0, 200)}` : ""}`,
      );
    }
  }

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
