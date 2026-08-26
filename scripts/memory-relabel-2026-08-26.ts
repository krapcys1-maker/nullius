/**
 * One-off corrective migration for the memory banks. DESTRUCTIVE with
 * --execute; a read-only report without it.
 *
 * Found on 2026-08-26 by reading all 345 rows in the production bank rather
 * than counting them:
 *
 *  1. All 77 VERIFIED_EVIDENCE records carried an epistemic class that is not
 *     a verification — 55 PAPER_CLAIM, 22 REPO_CLAIM, zero CODE_VERIFIED, zero
 *     EXTERNAL_MEASURED. Every run since had been handed them under the prompt
 *     heading "PRIOR VERIFIED RESEARCH MEMORY". The claims themselves are real
 *     and worth keeping; the label was the lie. They are RELABELLED to
 *     SOURCE_CLAIM, not deleted — content, source and class stay untouched.
 *
 *  2. All 94 NEGATIVE_EVIDENCE records trace back to Evidence rows with
 *     supportType 'unsupported'. Checked: 94 of 94 matched, and the database
 *     has never held a single 'contradicts' row. They are refutations that
 *     never happened. A recall against the live bank returns none of them
 *     (the Hindsight side was rebuilt earlier), so they are unreachable
 *     orphans in Postgres — but they still inflate every count an audit reads,
 *     and would become live again if the index were ever rebuilt from this
 *     table. They are DELETED.
 *
 * Replaying the corrected producer over all 21 runs emits 66 FINAL_HYPOTHESIS
 * — exactly what is stored, so the comparison is trustworthy — 0
 * VERIFIED_EVIDENCE and 0 NEGATIVE_EVIDENCE.
 *
 * Memory B gets the identical treatment: a parity experiment across banks that
 * classify differently measures the classification, not the retrieval.
 *
 * Take a backup first. This script refuses to run without one.
 *
 * Usage:
 *   pnpm tsx scripts/memory-relabel-2026-08-26.ts            # report only
 *   pnpm tsx scripts/memory-relabel-2026-08-26.ts --execute   # apply
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

const VERIFYING = ["CODE_VERIFIED", "REPO_ARTIFACT_VERIFIED", "EXTERNAL_MEASURED", "AAMR_MEASURED"];
const EXECUTE = process.argv.includes("--execute");

async function counts(table: string) {
  const rows = await prisma.$queryRawUnsafe<{ memoryType: string; n: bigint }[]>(
    `SELECT "memoryType", count(*) AS n FROM "${table}" GROUP BY 1 ORDER BY 2 DESC`,
  );
  return rows.map((r) => `${r.memoryType}=${r.n}`).join("  ");
}

async function main() {
  const backups = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
    `SELECT table_name FROM information_schema.tables WHERE table_name LIKE '\\_backup\\_canonical\\_%'`,
  );
  if (backups.length === 0) {
    console.error("REFUSING: no _backup_canonical_* table found. Take a backup before running this.");
    process.exit(2);
  }
  console.log(`backups on disk: ${backups.map((b) => b.table_name).join(", ")}\n`);

  for (const t of ["CanonicalMemoryMetadata", "MemoryLabExperimentalRecord"]) {
    console.log(`${t} before: ${await counts(t)}`);
  }

  const q = (t: string) =>
    `SELECT count(*) AS n FROM "${t}" WHERE "memoryType" = 'VERIFIED_EVIDENCE' AND coalesce("epistemicStatus", '') NOT IN (${VERIFYING.map((c) => `'${c}'`).join(",")})`;
  const [relA] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(q("CanonicalMemoryMetadata"));
  const [relB] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(q("MemoryLabExperimentalRecord"));
  const [delA] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "CanonicalMemoryMetadata" WHERE "memoryType" = 'NEGATIVE_EVIDENCE'`);
  const [delB] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "MemoryLabExperimentalRecord" WHERE "memoryType" = 'NEGATIVE_EVIDENCE'`);

  console.log(`\nwould relabel VERIFIED_EVIDENCE -> SOURCE_CLAIM:  A=${relA.n}  B=${relB.n}`);
  console.log(`would delete NEGATIVE_EVIDENCE:                   A=${delA.n}  B=${delB.n}`);

  if (!EXECUTE) {
    console.log("\nreport only — pass --execute to apply, or --purge-all --execute to empty both tables");
    return;
  }

  // --purge-all: empty both canonical tables outright, so a rebuild from the
  // database is the only thing that repopulates them. Preferred over relabelling
  // when the intent is a clean bank: relabelling fixes the two known defects and
  // leaves every other stale row — 87 stored OPEN_QUESTION against 82 the
  // corrected code produces, 21 RUN_SUMMARY against 17 — because a rebuild
  // upserts by content hash and cannot remove what it no longer generates.
  //
  // Nothing is lost. Postgres holds the runs, hypotheses and evidence; the bank
  // is derived from them by buildRunOutputRecords(), so it can always be
  // regenerated. That is the whole reason this is safe to do at all.
  if (process.argv.includes("--purge-all")) {
    const [a, b] = await prisma.$transaction([
      prisma.$executeRawUnsafe(`DELETE FROM "CanonicalMemoryMetadata"`),
      prisma.$executeRawUnsafe(`DELETE FROM "MemoryLabExperimentalRecord"`),
    ]);
    console.log(`\npurged: A=${a} rows, B=${b} rows. Rebuild with scripts/memory-rebuild.ts.`);
    return;
  }

  await prisma.$transaction([
    prisma.$executeRawUnsafe(
      `UPDATE "CanonicalMemoryMetadata" SET "memoryType" = 'SOURCE_CLAIM' WHERE "memoryType" = 'VERIFIED_EVIDENCE' AND coalesce("epistemicStatus", '') NOT IN (${VERIFYING.map((c) => `'${c}'`).join(",")})`,
    ),
    prisma.$executeRawUnsafe(`DELETE FROM "CanonicalMemoryMetadata" WHERE "memoryType" = 'NEGATIVE_EVIDENCE'`),
    prisma.$executeRawUnsafe(
      `UPDATE "MemoryLabExperimentalRecord" SET "memoryType" = 'SOURCE_CLAIM' WHERE "memoryType" = 'VERIFIED_EVIDENCE' AND coalesce("epistemicStatus", '') NOT IN (${VERIFYING.map((c) => `'${c}'`).join(",")})`,
    ),
    prisma.$executeRawUnsafe(`DELETE FROM "MemoryLabExperimentalRecord" WHERE "memoryType" = 'NEGATIVE_EVIDENCE'`),
  ]);

  console.log("\napplied.");
  for (const t of ["CanonicalMemoryMetadata", "MemoryLabExperimentalRecord"]) {
    console.log(`${t} after:  ${await counts(t)}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
