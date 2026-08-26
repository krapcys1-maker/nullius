/**
 * Generic post-run investigation — reusable across the night research
 * campaign's many bounded runs (generalized from investigate-v2b.ts, which
 * hardcoded a single runId).
 *
 * Run: pnpm tsx scripts/investigate-run.ts <runId>
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const RUN_ID = process.argv[2];
  if (!RUN_ID) {
    console.error("usage: pnpm tsx scripts/investigate-run.ts <runId>");
    process.exit(1);
  }

  const run = await prisma.researchRun.findUnique({ where: { id: RUN_ID } });
  console.log("=== RUN ===");
  console.log(JSON.stringify(run, null, 2));
  if (!run) return;

  const hypotheses = await prisma.hypothesis.findMany({
    where: { runId: RUN_ID },
    select: { id: true, title: true, status: true, summary: true, mechanism: true, overallScore: true, clusterId: true, createdByAgent: true, createdAt: true },
  });
  console.log(`\n=== HYPOTHESES (${hypotheses.length}) ===`);
  console.log(JSON.stringify(hypotheses, null, 2));

  const evidence = await prisma.evidence.findMany({
    where: { runId: RUN_ID },
    select: { id: true, hypothesisId: true, supportType: true, claim: true, sourceDocumentId: true, confidence: true },
  });
  console.log(`\n=== EVIDENCE (${evidence.length}) ===`);
  console.log(`by supportType: ${JSON.stringify(countBy(evidence, "supportType"))}`);

  const sources = await prisma.sourceDocument.findMany({ where: { runId: RUN_ID }, select: { title: true, sourceType: true, doi: true, pmid: true, url: true } });
  console.log(`\n=== SOURCE DOCUMENTS: ${sources.length} ===`);

  const tasks = await prisma.agentTask.findMany({
    where: { runId: RUN_ID },
    select: { agentName: true, status: true, failureKind: true, failureFingerprint: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\n=== AGENT TASKS (${tasks.length}) === by agentName x status: ${JSON.stringify(countBy(tasks, "agentName", "status"))}`);

  const modelCalls = await prisma.modelCall.findMany({
    where: { runId: RUN_ID },
    select: { agentName: true, status: true, promptTokens: true, completionTokens: true, estimatedCostUsd: true },
  });
  const byAgent: Record<string, { calls: number; cost: number }> = {};
  for (const c of modelCalls) {
    byAgent[c.agentName] ??= { calls: 0, cost: 0 };
    byAgent[c.agentName].calls++;
    byAgent[c.agentName].cost += c.estimatedCostUsd ?? 0;
  }
  console.log(`\n=== MODEL CALLS (${modelCalls.length}) === by agent: ${JSON.stringify(byAgent)}`);
  const totalCost = modelCalls.reduce((s, c) => s + (c.estimatedCostUsd ?? 0), 0);
  console.log(`\n=== TOTAL ESTIMATED RESEARCHOS MODEL COST: $${totalCost.toFixed(4)} ===`);

  const runMemoryContext = await prisma.researchRunMemoryContext.findUnique({ where: { runId: RUN_ID } });
  console.log(`\n=== RESEARCH RUN MEMORY CONTEXT ===`);
  if (runMemoryContext) {
    console.log(`recordIds: ${(runMemoryContext.recordIds as string[]).length} items, contextText.length=${runMemoryContext.contextText.length}, tokenEstimate=${runMemoryContext.tokenEstimate}`);
  } else {
    console.log("NONE");
  }

  const report = await prisma.finalReport.findFirst({ where: { runId: RUN_ID }, orderBy: { createdAt: "desc" } });
  console.log(`\n=== FINAL REPORT ===`);
  if (report) {
    console.log(`title: ${(report.json as any)?.title}`);
    console.log(`executiveSummary: ${report.executiveSummary}`);
    console.log(`openQuestions: ${JSON.stringify((report.json as any)?.openQuestions, null, 2)}`);
    console.log(`bestHypothesis: ${JSON.stringify((report.json as any)?.bestHypothesis, null, 2)}`);
    console.log(`unresolvedGaps: ${JSON.stringify((report.json as any)?.unresolvedGaps, null, 2)}`);
  } else {
    console.log("NONE");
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
