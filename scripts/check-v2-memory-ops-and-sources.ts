import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

const RUN_ID = "cmt7dq3ls0001zlkf6kklrq49";

async function main() {
  const ops = await prisma.memoryOperation.findMany({
    where: { runId: RUN_ID },
    orderBy: { createdAt: "asc" },
  });
  console.log(`=== MemoryOperation rows tied to V2 (runId set) — ${ops.length} ===`);
  for (const o of ops) {
    console.log(
      `${o.createdAt.toISOString()} ${o.operation.padEnd(8)} status=${o.status} written=${o.recordsWritten ?? "-"} returned=${o.recordsReturned ?? "-"} tokens=${o.tokensInjected ?? "-"} latencyMs=${o.latencyMs} costUsd=${o.costUsd}`,
    );
  }
  // The recall call during InitializerAgent doesn't pass runId (recallPriorContext
  // doesn't thread it through to safeRecall) — find it by time window instead.
  const untaggedOps = await prisma.memoryOperation.findMany({
    where: { runId: null, createdAt: { gte: new Date("2026-08-24T15:16:00Z"), lte: new Date("2026-08-24T15:42:00Z") } },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\n=== MemoryOperation rows in V2's time window, runId=null (recall calls) — ${untaggedOps.length} ===`);
  for (const o of untaggedOps) {
    console.log(
      `${o.createdAt.toISOString()} ${o.operation.padEnd(8)} status=${o.status} returned=${o.recordsReturned ?? "-"} latencyMs=${o.latencyMs}`,
    );
  }

  const sources = await prisma.sourceDocument.findMany({
    where: { runId: RUN_ID },
    select: { title: true, doi: true, pmid: true, sourceType: true },
  });
  const v1bSources = await prisma.sourceDocument.findMany({
    where: { runId: "cmt7b6j8c0001sw89ni6s7s6o" },
    select: { title: true, doi: true, pmid: true },
  });
  const v1bKeys = new Set(v1bSources.map((s) => s.doi ?? s.pmid ?? s.title));
  const overlap = sources.filter((s) => v1bKeys.has(s.doi ?? s.pmid ?? s.title));
  console.log(`\n=== V2 sources: ${sources.length}, overlap with V1b's 25: ${overlap.length} ===`);
  for (const o of overlap) console.log(`  OVERLAP: ${o.title}`);

  const evidence = await prisma.evidence.findMany({ where: { runId: RUN_ID }, select: { supportType: true } });
  const dist: Record<string, number> = {};
  for (const e of evidence) dist[e.supportType] = (dist[e.supportType] ?? 0) + 1;
  console.log(`\n=== V2 evidence supportType distribution ===`, dist);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
