import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

const RUN_ID = "cmt7dq3ls0001zlkf6kklrq49";

async function main() {
  const tasks = await prisma.agentTask.findMany({
    where: { runId: RUN_ID, agentName: "InitializerAgent" },
    select: { id: true, status: true, failureReason: true, failureDiagnostics: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  for (const t of tasks) {
    console.log(`\n--- ${t.id} (${t.status}) ---`);
    console.log("failureReason:", t.failureReason);
    console.log("failureDiagnostics:", JSON.stringify(t.failureDiagnostics, null, 2));
  }

  const events = await prisma.agentEvent.findMany({
    where: { runId: RUN_ID, agentName: "InitializerAgent" },
    select: { eventType: true, title: true, message: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\n=== InitializerAgent events (${events.length}) ===`);
  for (const e of events) {
    console.log(`${e.createdAt.toISOString()} [${e.eventType}] ${e.title} — ${(e.message ?? "").slice(0, 300)}`);
  }

  // Was the prior-memory AgentMemory entry written before or after the failures?
  const mem = await prisma.agentMemory.findFirst({
    where: { runId: RUN_ID, title: "Prior research memory (recalled)" },
    select: { content: true, createdAt: true },
  });
  console.log(`\n=== Prior-memory AgentMemory entry ===`);
  console.log("createdAt:", mem?.createdAt.toISOString());
  console.log("content length (chars):", mem?.content.length);
  console.log("content preview:", mem?.content.slice(0, 500));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
