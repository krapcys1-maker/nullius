/**
 * A/B Hindsight-index coverage check (contract: "A/B Hindsight record
 * coverage = PASS") — distinct from the canonical-facts sync watchdog.
 * Checks whether Memory B's REAL Hindsight bank actually contains each
 * canonical record from a given snapshot, not just its Postgres mirror.
 *
 * $0 — memories/list tag lookups only, no LLM call.
 *
 * Usage: pnpm tsx scripts/memory-lab-hindsight-coverage-check.ts [snapshotId] [--variant=B0]
 */
import "dotenv/config";
import { listSnapshotRecords } from "../src/lib/memory-lab/snapshot";
import { checkBankCoverage, listBanks } from "../src/lib/memory-lab/bank-admin";
import { bankIdForVariant } from "../src/lib/memory-lab/config";
import { recordExperimentEvent } from "../src/lib/memory-lab/state";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const args = process.argv.slice(2);
  const snapshotId = args.find((a) => !a.startsWith("--")) ?? "PROJECT_MEMORY_SNAPSHOT_V1";
  const variant = (args.find((a) => a.startsWith("--variant="))?.slice("--variant=".length) as "B0" | "B1" | undefined) ?? "B0";
  const bankId = bankIdForVariant(variant);

  const records = await listSnapshotRecords(snapshotId);
  const dedupHashes = records.map((r) => r.dedupHash);

  console.log(`[coverage] checking ${dedupHashes.length} snapshot records against bank ${bankId}...`);
  const coverage = await checkBankCoverage(bankId, dedupHashes);

  const banks = await listBanks();
  const aBank = banks.find((b) => b.bank_id === "researchos");
  const bBank = banks.find((b) => b.bank_id === bankId);

  // The verdict comes from checkBankCoverage, not from `missing.length === 0`.
  // A mistyped snapshotId (or an empty snapshot) yields zero hashes to check,
  // and "nothing was missing" then read as HINDSIGHT_COVERAGE_PASS — a pass
  // recorded in the durable experiment ledger for a bank nobody looked in.
  const verdict =
    coverage.verdict === "COVERAGE_COMPLETE"
      ? "HINDSIGHT_COVERAGE_PASS"
      : coverage.verdict === "NOTHING_CHECKED"
        ? "HINDSIGHT_COVERAGE_NOT_CHECKED"
        : coverage.verdict === "COVERAGE_UNKNOWN"
          ? "HINDSIGHT_COVERAGE_UNKNOWN"
          : "HINDSIGHT_COVERAGE_FAIL";

  const result = {
    snapshotId,
    bankId,
    aHindsightFactCount: aBank?.fact_count ?? null,
    bHindsightFactCount: bBank?.fact_count ?? null,
    snapshotRecordCount: dedupHashes.length,
    bCoveragePresent: coverage.present.length,
    bCoverageMissing: coverage.missing.length,
    bCoverageUnknown: coverage.unknown.length,
    missingDedupHashes: coverage.missing,
    unknownDedupHashes: coverage.unknown,
    coverageVerdict: coverage.verdict,
    verdict,
  };

  console.log(JSON.stringify(result, null, 2));
  console.log(`\nVERDICT: ${result.verdict}`);
  if (verdict !== "HINDSIGHT_COVERAGE_PASS") process.exitCode = 1;

  await recordExperimentEvent({
    controlProvider: "hindsight (bankId=researchos)",
    experimentalProvider: `hindsight_memlab_${variant.toLowerCase()} (bankId=${bankId})`,
    bVariant: variant,
    snapshotId,
    recordCount: dedupHashes.length,
    benchmarkStatus: "INFRA_ONLY",
    event: { script: "memory-lab-hindsight-coverage-check.ts", ...result },
    costUsd: 0,
    costBasis: "ZERO_BY_CONSTRUCTION",
    note: `Hindsight-index coverage check: ${result.verdict} (${coverage.present.length}/${dedupHashes.length} present, ${coverage.unknown.length} unanswered)`,
  });
}

main()
  .catch((e) => {
    console.error("[memory-lab-hindsight-coverage-check] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
