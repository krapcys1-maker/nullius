/**
 * B0 parity check (contract §5) — compares Memory A vs Memory B0 retrieval
 * on the same queries. $0: recall() never calls Hindsight's LLM (only
 * retain()/reflect() do) — safe to run anytime, unlike seeding.
 *
 * Usage: pnpm tsx scripts/memory-lab-b0-parity-check.ts [query1] [query2] ...
 * With no args, uses a small set of queries derived from real RUN_SUMMARY
 * content in the live canonical store.
 */
import "dotenv/config";
import { HindsightResearchMemoryProvider } from "../src/lib/research-memory/hindsight-provider";
import { createMemoryLabExperimentalProvider } from "../src/lib/memory-lab/experimental-provider";
import { runB0ParityCheck } from "../src/lib/memory-lab/parity";
import { recordExperimentEvent } from "../src/lib/memory-lab/state";
import { prisma } from "../src/lib/db/prisma";

async function defaultQueries(): Promise<string[]> {
  const summaries = await prisma.canonicalMemoryRecord.findMany({
    where: { memoryType: "RUN_SUMMARY" },
    take: 3,
    select: { content: true },
  });
  if (summaries.length === 0) return ["memory failure mechanisms", "temporal memory decay", "agent research pipeline"];
  return summaries.map((s) => s.content.slice(0, 120));
}

async function main() {
  const queries = process.argv.slice(2).length ? process.argv.slice(2) : await defaultQueries();
  console.log(`[b0-parity] running ${queries.length} queries:`, queries.map((q) => q.slice(0, 60)));

  const providerA = new HindsightResearchMemoryProvider();
  const providerB = createMemoryLabExperimentalProvider({ variant: "B0" });

  const report = await runB0ParityCheck(providerA, providerB, queries);
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nVERDICT: ${report.verdict}`);
  console.log(report.reasoning);

  await recordExperimentEvent({
    controlProvider: "hindsight (bankId=researchos)",
    experimentalProvider: "hindsight_memlab_b0 (bankId=researchos_memlab_b0)",
    bVariant: "B0",
    benchmarkStatus: report.verdict === "BLOCKED_NO_HINDSIGHT_INDEX" ? "INFRA_ONLY" : report.verdict,
    event: { script: "memory-lab-b0-parity-check.ts", verdict: report.verdict, bIndexedRecords: report.bIndexedRecords, queries: queries.length },
    // Issues real recall() traffic against both banks. Hindsight's recall
    // reports no separate LLM token usage (pilot-v2 postmortem §6), but that
    // was "likely local embedding + reranker", never an accounted figure —
    // so 0 here is a floor with no measurement behind it, not a known zero.
    costUsd: 0,
    costBasis: "UNMEASURED",
    note: `B0 parity check: ${report.verdict} (cost of ${queries.length} recall pairs not accounted)`,
  });
}

main()
  .catch((e) => {
    console.error("[memory-lab-b0-parity-check] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
