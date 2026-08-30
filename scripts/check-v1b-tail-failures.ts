import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

const RUN_ID = "cmt7b6j8c0001sw89ni6s7s6o";

async function main() {
  const tasks = await prisma.agentTask.findMany({
    where: { runId: RUN_ID, agentName: "GenerationAgent", status: "failed" },
    select: {
      id: true,
      failureReason: true,
      failureKind: true,
      failureFingerprint: true,
      failureDiagnostics: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
  console.log(`${tasks.length} failed GenerationAgent tasks`);
  for (const t of tasks.slice(0, 5)) {
    console.log(`\n--- ${t.id} ---`);
    console.log("failureReason:", t.failureReason);
    console.log("failureKind:", t.failureKind);
    console.log("failureFingerprint:", t.failureFingerprint);
    console.log("failureDiagnostics:", JSON.stringify(t.failureDiagnostics, null, 2));
  }

  const distinctFingerprints = new Set(tasks.map((t) => t.failureFingerprint));
  console.log("\ndistinct fingerprints:", [...distinctFingerprints]);

  const events = await prisma.agentEvent.findMany({
    where: { runId: RUN_ID, createdAt: { gte: new Date("2026-08-24T14:18:00Z") } },
    select: { agentName: true, eventType: true, title: true, message: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\n=== EVENTS from 14:18:00 onward (${events.length}) ===`);
  for (const e of events) {
    console.log(`${e.createdAt.toISOString()} [${e.eventType}] ${e.agentName} :: ${e.title} — ${(e.message ?? "").slice(0, 250)}`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
