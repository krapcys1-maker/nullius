import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const tasks = await prisma.agentTask.findMany({
    where: { runId: "cmt79ofzt000114nf1cei8uc1", agentName: "ProximityAgent" },
    select: { id: true, status: true, failureDiagnostics: true, output: true, input: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  for (const t of tasks) {
    console.log(`\n--- ${t.id} (${t.status}) ---`);
    console.log("failureDiagnostics:", JSON.stringify(t.failureDiagnostics, null, 2));
  }

  const modelCalls = await prisma.modelCall.findMany({
    where: { runId: "cmt79ofzt000114nf1cei8uc1", agentName: "ProximityAgent" },
    select: { status: true, promptTokens: true, completionTokens: true, latencyMs: true, error: true },
    orderBy: { createdAt: "asc" },
  });
  console.log("\n=== ProximityAgent model calls ===");
  console.log(JSON.stringify(modelCalls, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
