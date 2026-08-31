/** Cancels a run through the service, so compensation and locks are handled. */
import "dotenv/config";
import { cancelRun } from "@/lib/runs/service";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  const userId = process.argv[3];
  await cancelRun(runId, userId);
  const r = await prisma.researchRun.findUnique({ where: { id: runId }, select: { status: true, error: true } });
  console.log(`status: ${r?.status}  ${r?.error ?? ""}`);
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
