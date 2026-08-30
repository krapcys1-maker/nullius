/**
 * B0_PARITY_V2 runner — reads the FROZEN query set
 * (docs/memory-lab/b0-parity-v2-frozen-queries.json, generated and
 * committed before this script is ever run) and executes the real
 * comparison. Deliberately does NOT re-derive queries from the live
 * database — that would defeat the point of freezing them. $0: recall()
 * only, no LLM call either side.
 *
 * Usage: pnpm tsx scripts/memory-lab-b0-parity-v2.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HindsightResearchMemoryProvider } from "../src/lib/research-memory/hindsight-provider";
import { createMemoryLabExperimentalProvider } from "../src/lib/memory-lab/experimental-provider";
import { compareRecallResults } from "../src/lib/memory-lab/parity";
import { aggregateB0ParityV2, type FrozenQuery } from "../src/lib/memory-lab/parity-v2";
import { recordExperimentEvent } from "../src/lib/memory-lab/state";
import { prisma } from "../src/lib/db/prisma";

const FROZEN_QUERIES_PATH = join(__dirname, "..", "docs", "memory-lab", "b0-parity-v2-frozen-queries.json");

async function main() {
  const manifest = JSON.parse(readFileSync(FROZEN_QUERIES_PATH, "utf8")) as { generatedAt: string; queries: FrozenQuery[] };
  console.log(`[b0-parity-v2] loaded ${manifest.queries.length} frozen queries generated at ${manifest.generatedAt}`);

  const providerA = new HindsightResearchMemoryProvider();
  const providerB = createMemoryLabExperimentalProvider({ variant: "B0" });

  const bStats = await providerB.getStats();
  if (!bStats.totalRecords || bStats.totalRecords === 0) {
    console.error("[b0-parity-v2] Memory B's Hindsight bank is empty — nothing to compare. Aborting without a misleading verdict.");
    process.exitCode = 1;
    return;
  }

  const perQuery = [];
  for (const q of manifest.queries) {
    const [aResult, bResult] = await Promise.all([providerA.recall(q.query), providerB.recall(q.query)]);
    perQuery.push(compareRecallResults(q.query, aResult, bResult));
    process.stdout.write(".");
  }
  console.log("");

  const report = aggregateB0ParityV2(perQuery, bStats.totalRecords);
  console.log(JSON.stringify(report, null, 2));

  console.log("\n=== B0_PARITY_V2 SUMMARY ===");
  console.log(`queryCount: ${report.queryCount}`);
  console.log(`meanJaccard: ${report.meanJaccard.toFixed(3)}`);
  console.log(`medianJaccard: ${report.medianJaccard.toFixed(3)}`);
  console.log(`top1AgreementRate: ${report.top1AgreementRate.toFixed(3)}`);
  for (const o of report.overlapAtK) console.log(`overlap@${o.k}: ${o.rate.toFixed(3)}`);
  console.log(`tailOnlyDifferenceRate: ${report.tailOnlyDifferenceRate.toFixed(3)}`);
  console.log(`directionalBias: ${report.directionalBias.direction} (avgAOnly=${report.directionalBias.avgAOnlyCount.toFixed(2)}, avgBOnly=${report.directionalBias.avgBOnlyCount.toFixed(2)})`);
  console.log(`systematicLoss.consistentlyMissingFromB: ${report.systematicLoss.consistentlyMissingFromB.length}`);
  console.log(`systematicLoss.consistentlyMissingFromA: ${report.systematicLoss.consistentlyMissingFromA.length}`);

  await recordExperimentEvent({
    controlProvider: "hindsight (bankId=researchos)",
    experimentalProvider: "hindsight_memlab_b0 (bankId=researchos_memlab_b0)",
    bVariant: "B0",
    benchmarkStatus: "B0_PARITY_V2_RUN",
    event: {
      script: "memory-lab-b0-parity-v2.ts",
      frozenQuerySetGeneratedAt: manifest.generatedAt,
      queryCount: report.queryCount,
      meanJaccard: report.meanJaccard,
      medianJaccard: report.medianJaccard,
      top1AgreementRate: report.top1AgreementRate,
      overlapAtK: report.overlapAtK,
      tailOnlyDifferenceRate: report.tailOnlyDifferenceRate,
      directionalBias: report.directionalBias,
      systematicLossCountB: report.systematicLoss.consistentlyMissingFromB.length,
      systematicLossCountA: report.systematicLoss.consistentlyMissingFromA.length,
    },
    // Same reasoning as memory-lab-b0-parity-check.ts: real recall() traffic
    // against both banks, with no accounted per-call figure. 0 is a floor.
    costUsd: 0,
    costBasis: "UNMEASURED",
    note: `B0_PARITY_V2: meanJaccard=${report.meanJaccard.toFixed(3)}, medianJaccard=${report.medianJaccard.toFixed(3)}, top1Agreement=${report.top1AgreementRate.toFixed(3)} (recall cost not accounted)`,
  });
}

main()
  .catch((e) => {
    console.error("[memory-lab-b0-parity-v2] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
