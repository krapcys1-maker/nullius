import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

const RUN_ID = "cmt7b6j8c0001sw89ni6s7s6o";

async function main() {
  const run = await prisma.researchRun.findUnique({ where: { id: RUN_ID } });
  console.log("=== RUN ===");
  console.log(JSON.stringify(run, null, 2));

  const hypotheses = await prisma.hypothesis.findMany({
    where: { runId: RUN_ID },
    select: {
      id: true,
      title: true,
      status: true,
      summary: true,
      overallScore: true,
      clusterId: true,
      createdByAgent: true,
      createdAt: true,
    },
  });
  console.log(`\n=== HYPOTHESES (${hypotheses.length}) ===`);
  console.log(JSON.stringify(hypotheses, null, 2));

  const evidence = await prisma.evidence.findMany({
    where: { runId: RUN_ID },
    select: { id: true, hypothesisId: true, supportType: true, sourceDocumentId: true, confidence: true, createdAt: true },
  });
  console.log(`\n=== EVIDENCE (${evidence.length}) ===`);
  console.log(JSON.stringify(evidence.slice(0, 20), null, 2));

  const sources = await prisma.sourceDocument.count({ where: { runId: RUN_ID } });
  console.log(`\n=== SOURCE DOCUMENTS: ${sources} ===`);

  const tasks = await prisma.agentTask.findMany({
    where: { runId: RUN_ID },
    select: {
      id: true,
      agentName: true,
      status: true,
      failureKind: true,
      failureFingerprint: true,
      createdAt: true,
      completedAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\n=== AGENT TASKS (${tasks.length}) ===`);
  for (const t of tasks) {
    console.log(
      `${t.createdAt.toISOString()} ${t.agentName.padEnd(24)} ${t.status.padEnd(10)} ${t.failureKind ?? ""} ${t.failureFingerprint ?? ""}`,
    );
  }

  const events = await prisma.agentEvent.findMany({
    where: { runId: RUN_ID },
    select: { agentName: true, eventType: true, title: true, message: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\n=== EVENTS (${events.length}) ===`);
  for (const e of events) {
    console.log(`${e.createdAt.toISOString()} [${e.eventType}] ${e.agentName} :: ${e.title} — ${(e.message ?? "").slice(0, 200)}`);
  }

  const modelCalls = await prisma.modelCall.findMany({
    where: { runId: RUN_ID },
    select: {
      agentName: true,
      provider: true,
      model: true,
      status: true,
      promptTokens: true,
      completionTokens: true,
      estimatedCostUsd: true,
      latencyMs: true,
      error: true,
    },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\n=== MODEL CALLS (${modelCalls.length}) ===`);
  const byAgent: Record<string, { calls: number; ok: number; err: number; cost: number; completionTokens: number }> = {};
  for (const c of modelCalls) {
    byAgent[c.agentName] ??= { calls: 0, ok: 0, err: 0, cost: 0, completionTokens: 0 };
    byAgent[c.agentName].calls++;
    if (c.status === "ok") byAgent[c.agentName].ok++;
    else byAgent[c.agentName].err++;
    byAgent[c.agentName].cost += c.estimatedCostUsd ?? 0;
    byAgent[c.agentName].completionTokens += c.completionTokens ?? 0;
  }
  console.log(JSON.stringify(byAgent, null, 2));
  const failedCalls = modelCalls.filter((c) => c.status !== "ok");
  console.log(`\n=== FAILED MODEL CALLS (${failedCalls.length}) ===`);
  console.log(JSON.stringify(failedCalls, null, 2));

  const totalCost = modelCalls.reduce((s, c) => s + (c.estimatedCostUsd ?? 0), 0);
  console.log(`\n=== TOTAL ESTIMATED COST: $${totalCost.toFixed(4)} ===`);

  const memOps = await prisma.memoryOperation.count({ where: { runId: RUN_ID } });
  console.log(`\n=== MEMORY OPERATIONS FOR THIS RUN: ${memOps} (must be 0 — memory is OFF) ===`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
