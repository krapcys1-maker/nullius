/**
 * DESTRUCTIVE. Deletes a Hindsight bank and rebuilds it from the ResearchOS
 * database through the *fixed* classification.
 *
 * Why rebuild rather than patch: Hindsight exposes no per-memory DELETE, so
 * mislabelled records cannot be removed in place. And they must be removed —
 * 188 records in the production bank and 48 in the lab bank were written as
 * NEGATIVE_EVIDENCE from `unsupported` verdicts, then recalled to every later
 * run under the heading "PRIOR NEGATIVE RESULTS". Not merely noise: entries
 * like "HippoRAG constructs an OpenIE knowledge graph from the agent's memory
 * corpus" and "The implementation is code-verified in an open-source
 * repository" are true positive statements presented to the system as things
 * that had already failed. The database has never held one `contradicts` row,
 * so every one of those records is inverted.
 *
 * The database is the source of truth; memory is derived from it. Replaying
 * buildRunOutputRecords() — which now separates refuted from unverified —
 * makes each bank exactly what the corrected code would have produced.
 *
 * Both banks are rebuilt from the same builder so production and the
 * experimental lab bank stay identical in classification.
 *
 * Requires --execute. Refuses to run without a backup on disk.
 *
 * Usage: pnpm tsx scripts/memory-rebuild.ts <bankId> [--execute]
 */
import "dotenv/config";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/lib/db/prisma";
import { buildRunOutputRecords } from "../src/lib/research-memory/pipeline-bridge";
import { HindsightResearchMemoryProvider } from "../src/lib/research-memory/hindsight-provider";
import { WriteGateError } from "../src/lib/research-memory/write-gate";
import { deleteBank, createOrUpdateBank, checkBankCoverage } from "../src/lib/memory-lab/bank-admin";
import { computeDedupKey } from "../src/lib/research-memory/dedup";
import { withAdvisoryLock, LOCKS } from "../src/lib/db/advisory-lock";
import { createMemoryLabExperimentalProvider } from "../src/lib/memory-lab/experimental-provider";

const DEFAULT_BANK = "researchos";
import type { MemoryRecordInput } from "../src/lib/research-memory/types";

const BACKUP_DIR = "data/research-memory/backups";
const BANK_NAMES: Record<string, string> = {
  researchos: "researchos",
  researchos_memlab_b0: "ResearchOS Memory Lab — B0",
};

async function collectRecords(): Promise<{ records: MemoryRecordInput[]; runs: number }> {
  const runs = await prisma.researchRun.findMany({
    where: { finalReports: { some: {} } },
    orderBy: { createdAt: "asc" },
    select: { id: true, researchGoal: true },
  });

  const all: MemoryRecordInput[] = [];
  for (const run of runs) {
    const report = await prisma.finalReport.findFirst({ where: { runId: run.id }, orderBy: { createdAt: "desc" } });
    const j = (report?.json ?? {}) as { executiveSummary?: string; openQuestions?: string[] };
    const topHyps = await prisma.hypothesis.findMany({
      where: { runId: run.id, status: { in: ["debated", "evolved", "selected"] } },
      select: { id: true, status: true, title: true, summary: true, mechanism: true },
    });
    const evidence = await prisma.evidence.findMany({
      where: { runId: run.id },
      select: {
        hypothesisId: true, supportType: true, claim: true,
        source: { select: { title: true, doi: true, pmid: true, url: true } },
      },
    });
    all.push(
      ...buildRunOutputRecords({
        runId: run.id,
        researchGoal: run.researchGoal,
        reportSummary: j.executiveSummary ?? "(no executive summary recorded)",
        topHypotheses: topHyps,
        evidence: evidence.map((e) => ({
          hypothesisId: e.hypothesisId, supportType: e.supportType, claim: e.claim, source: e.source ?? null,
        })),
        openQuestions: j.openQuestions ?? [],
      }),
    );
  }
  return { records: all, runs: runs.length };
}

export interface ReplayResult {
  /** How many records the provider accepted — the only ones that can be in the bank. */
  retained: number;
  /** Records the write gate deliberately refused. A normal, reportable outcome. */
  rejected: number;
  /** Non-gate errors: a write that should have happened and did not. */
  failures: string[];
  /**
   * The dedup keys the bank is required to contain afterwards.
   *
   * Derived from what was RETAINED, never from the replay list. Building it
   * from every replayed record put the write gate's deliberate rejections —
   * counted and printed as a normal outcome one line below — into the set the
   * bank must contain. checkBankCoverage then reported each of them missing, so
   * any rebuild with rejected > 0 exited 1 claiming an incompleteness that could
   * never clear, and the remedy it printed was "re-run this script", which
   * begins by deleting the bank. Records that failed for non-gate reasons are
   * excluded too — they are already reported, by name, as `failures`.
   */
  expectedInBank: string[];
}

/**
 * Replays a record set through a provider, separating the three outcomes.
 *
 * Extracted so the coverage set is derived from what was actually retained, and
 * so that separation is testable without deleting a bank.
 */
export async function replayRecords(
  provider: { retain: (rec: MemoryRecordInput) => Promise<unknown> },
  replay: MemoryRecordInput[],
): Promise<ReplayResult> {
  const retainedRecords: MemoryRecordInput[] = [];
  let rejected = 0;
  const failures: string[] = [];
  for (const rec of replay) {
    try {
      await provider.retain(rec);
      retainedRecords.push(rec);
    } catch (err) {
      if (err instanceof WriteGateError) {
        rejected++;
      } else {
        // Previously `throw err` — a single TimeoutError aborted main(), and
        // the process exited leaving the bank deleted and half-repopulated
        // with nothing recording that. Collect and keep going: finishing the
        // other 240 records and then reporting honestly is strictly better
        // than stopping at record 12 and reporting nothing.
        failures.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  return {
    retained: retainedRecords.length,
    rejected,
    failures,
    expectedInBank: retainedRecords.map((r) => computeDedupKey(r)),
  };
}

async function main() {
  const bankId = process.argv[2];
  const execute = process.argv.includes("--execute");
  if (!bankId) {
    console.error("usage: pnpm tsx scripts/memory-rebuild.ts <bankId> [--execute]");
    process.exit(1);
  }
  const backup = join(BACKUP_DIR, `${bankId}.json`);
  if (!existsSync(backup)) {
    console.error(`REFUSING: no backup at ${backup}. Run memory-backup-and-inventory.ts first.`);
    process.exit(1);
  }

  const { records, runs } = await collectRecords();
  const byType: Record<string, number> = {};
  for (const r of records) byType[r.memoryType] = (byType[r.memoryType] ?? 0) + 1;

  console.log(`bank: ${bankId}`);
  console.log(`backup present: ${backup}`);
  console.log(`source runs (with a final report): ${runs}`);
  console.log(`records the corrected code produces: ${records.length}`);
  console.log(`  by type: ${JSON.stringify(byType)}`);
  console.log(`  NEGATIVE_EVIDENCE: ${byType.NEGATIVE_EVIDENCE ?? 0} (was 188 prod / 48 lab, all mislabelled)`);

  if (!execute) {
    console.log("\nDRY RUN — bank untouched. Re-run with --execute.");
    await prisma.$disconnect();
    return;
  }

  await withAdvisoryLock(LOCKS.memoryBankRebuild(bankId), async () => {
  console.log("\ndeleting bank...");
  await deleteBank(bankId);
  await createOrUpdateBank(bankId, BANK_NAMES[bankId] ?? bankId);
  console.log("bank recreated empty.");

  // A lab bank needs the experimental provider, not the default one.
  //
  // `new HindsightResearchMemoryProvider({ bankId })` sets the Hindsight bank
  // but leaves the canonical store at its default, which is Memory A's table.
  // Rebuilding researchos_memlab_b0 therefore wrote the index to bank B and
  // the metadata to table A, where every dedupHash already existed, so the
  // upserts were no-ops and MemoryLabExperimentalRecord stayed empty. The
  // script reported "written: 245" throughout, because retain() had genuinely
  // succeeded — just into the wrong table.
  //
  // Found on 2026-08-26 by checking the row counts after a rebuild instead of
  // reading the script's own success line.
  const provider = bankId === DEFAULT_BANK
    ? new HindsightResearchMemoryProvider({ bankId })
    : createMemoryLabExperimentalProvider({ variant: "B0", bankId });
  // Re-derived AFTER the delete, not before.
  //
  // The list printed above was snapshotted at the top of the script. Anything a
  // research run finished and wrote between that snapshot and the delete was
  // removed from the index and was not in the replay list, so it was lost from
  // the bank permanently — while its canonical Postgres rows survived, which is
  // why computeSyncStatus still reported SYNC_CLEAN and no health check ever
  // noticed. Re-deriving now means the replay set is whatever Postgres holds at
  // the moment the bank is empty, which is the only set that can be complete.
  const { records: replay } = await collectRecords();
  if (replay.length !== records.length) {
    console.log(`note: ${replay.length - records.length} record(s) appeared since the dry-run snapshot; replaying all ${replay.length}.`);
  }

  const { retained, rejected, failures, expectedInBank: expected } = await replayRecords(provider, replay);
  console.log(`written: ${retained}, rejected by write gate: ${rejected}, failed: ${failures.length}, of ${replay.length}`);

  // Verify, rather than trusting the counter above. The script has previously
  // reported "written: 245" while writing to the wrong table entirely.
  const coverage = await checkBankCoverage(bankId, expected);
  console.log(
    `verified present in bank: ${coverage.present.length}/${expected.length}` +
      `${coverage.unknown.length > 0 ? ` (${coverage.unknown.length} could not be checked)` : ""} — ${coverage.verdict}`,
  );

  // COVERAGE_COMPLETE is the only pass. NOTHING_CHECKED (zero records were
  // retained, so zero were verified) and COVERAGE_UNKNOWN (the bank could not
  // be asked) both used to fall through the `missing.length > 0` test and
  // print "rebuild verified complete" over a bank that had been deleted and
  // never repopulated.
  if (failures.length > 0 || coverage.verdict !== "COVERAGE_COMPLETE") {
    console.error(
      `\nREBUILD INCOMPLETE — bank "${bankId}": ${coverage.verdict}, ${coverage.missing.length} record(s) missing` +
        `${coverage.unknown.length > 0 ? `, ${coverage.unknown.length} unverifiable` : ""}` +
        `${failures.length > 0 ? `, ${failures.length} write(s) failed` : ""}.`,
    );
    if (coverage.verdict === "NOTHING_CHECKED") {
      console.error("  nothing was retained, so nothing was verified — the bank is empty or the replay set was.");
    }
    for (const f of failures.slice(0, 5)) console.error(`  write error: ${f}`);
    for (const m of coverage.missing.slice(0, 5)) console.error(`  missing: ${m}`);
    for (const u of coverage.unknown.slice(0, 5)) console.error(`  unverifiable: ${u}`);
    console.error("Re-run this script to replay; it is idempotent.");
    await prisma.$disconnect();
    process.exit(1);
  }

  console.log("rebuild verified complete.");
  });

  await prisma.$disconnect();
}

// Only when executed as a script. This module is now imported by tests for
// replayRecords, and an unconditional main() there deletes a bank — or, with no
// argv, calls process.exit(1) and takes the test runner down with it. Same
// guard scripts/cost-guard.ts already uses, for the same reason.
const entry = (process.argv[1] ?? "").replace(/\\/g, "/");
if (/\/memory-rebuild\.[cm]?ts$/.test(entry)) {
  main().catch(async (e) => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1);
  });
}
