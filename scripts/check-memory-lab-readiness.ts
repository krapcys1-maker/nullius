/**
 * Deterministic, $0, zero-LLM data-maturity readiness check (contract §20).
 * Reads only the live CanonicalMemoryRecord table (Memory A) — no writes,
 * no network call beyond Postgres, no model call.
 *
 * Usage: pnpm tsx scripts/check-memory-lab-readiness.ts [--record]
 *   --record  also appends a MemoryLabExperiment row with this check's result
 */
import "dotenv/config";
import { checkReadiness } from "../src/lib/memory-lab/readiness";
import { recordExperimentEvent } from "../src/lib/memory-lab/state";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const shouldRecord = process.argv.includes("--record");
  const result = await checkReadiness();

  console.log(JSON.stringify(result, null, 2));
  console.log(`\nVERDICT: ${result.verdict}`);
  console.log(`recommendedBenchmarkMode: ${result.recommendedBenchmarkMode ?? "none"}`);
  for (const line of result.reasoning) console.log(`  - ${line}`);

  if (shouldRecord) {
    await recordExperimentEvent({
      controlProvider: "hindsight (bankId=researchos)",
      experimentalProvider: "n/a (readiness check only)",
      benchmarkStatus: result.verdict === "TOO_EARLY_FOR_MEANINGFUL_BENCHMARK" ? "INFRA_ONLY" : result.verdict,
      lastReadinessCheck: result,
      event: { script: "check-memory-lab-readiness.ts" },
      // Pure Postgres counts/group-bys over CanonicalMemoryRecord. No network
      // call, no model call is reachable from checkReadiness().
      costUsd: 0,
      costBasis: "ZERO_BY_CONSTRUCTION",
      note: `Readiness check: ${result.verdict}`,
    });
    console.log("\n[check-memory-lab-readiness] recorded to MemoryLabExperiment.");
  }
}

main()
  .catch((e) => {
    console.error("[check-memory-lab-readiness] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
