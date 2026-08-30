import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

const RUN_ID = "cmt7h65py0001zf4dy13y6983";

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
  console.log(`by supportType: ${JSON.stringify(countBy(evidence, "supportType"))}`);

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
  console.log(`\nby agentName x status: ${JSON.stringify(countBy(tasks, "agentName", "status"))}`);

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
  console.log(`\n=== TOTAL ESTIMATED RESEARCHOS MODEL COST: $${totalCost.toFixed(4)} ===`);

  // --- Memory-specific: did this REAL run actually recall/cache/deliver? ---
  const memOps = await prisma.memoryOperation.findMany({ where: { runId: RUN_ID }, orderBy: { createdAt: "asc" } });
  console.log(`\n=== MEMORY OPERATIONS FOR THIS RUN: ${memOps.length} ===`);
  console.log(JSON.stringify(memOps, null, 2));

  const runMemoryContext = await prisma.researchRunMemoryContext.findUnique({ where: { runId: RUN_ID } });
  console.log(`\n=== RESEARCH RUN MEMORY CONTEXT ===`);
  if (runMemoryContext) {
    console.log(`recordIds: ${JSON.stringify(runMemoryContext.recordIds)}`);
    console.log(`contextText.length: ${runMemoryContext.contextText.length}`);
    console.log(`contextHash: ${runMemoryContext.contextHash}`);
    console.log(`tokenEstimate: ${runMemoryContext.tokenEstimate}`);
    console.log(`recalledAt: ${runMemoryContext.recalledAt.toISOString()}`);
    console.log(`\n--- contextText ---\n${runMemoryContext.contextText}`);
  } else {
    console.log("NONE — ensureRunMemoryContext never persisted a row for this run. This would be a serious finding.");
  }
}

function countBy<T extends Record<string, unknown>>(items: T[], ...fields: (keyof T)[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const key = fields.map((f) => String(item[f])).join("|");
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
