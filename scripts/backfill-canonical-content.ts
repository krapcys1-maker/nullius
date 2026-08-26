/**
 * One-time backfill (2026-08-24): populates content/contentHash for the 50
 * CanonicalMemoryRecord rows that predate those columns — 28 from the S0
 * seed (V0/V1/V1b) + 22 from pilot V2b's own end-of-run retain. Content is
 * NEVER read from Hindsight for this — reconstructed from ResearchOS's own
 * immutable historical DB rows via the same pure builder functions
 * scripts/generate-s0-manifest.ts already uses, so this is exactly as
 * trustworthy as the S0 manifest's own content hashes, not a guess.
 *
 * Refuses to write anything if a reconstructed record has no matching
 * dedupHash in the table, or if any row remains unaccounted for — same
 * fail-loud discipline as generate-s0-manifest.ts.
 *
 * Run: pnpm tsx scripts/backfill-canonical-content.ts
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { prisma } from "../src/lib/db/prisma";
import { computeDedupKey, type MemoryRecordInput } from "../src/lib/research-memory";
import { buildRunOutputRecords } from "../src/lib/research-memory/pipeline-bridge";
import { buildRunSummaryRecords, buildRunFindingsInput, buildV1bFindingsInput, SHARED_RESEARCH_GOAL } from "./seed-research-memory";

const V2B_RUN_ID = "cmt7h65py0001zf4dy13y6983";

async function main() {
  const s0Records = [...buildRunSummaryRecords(), ...buildRunOutputRecords(await buildV1bFindingsInput())];
  const v2bRecords = buildRunOutputRecords(await buildRunFindingsInput(V2B_RUN_ID, SHARED_RESEARCH_GOAL));
  const reconstructed: MemoryRecordInput[] = [...s0Records, ...v2bRecords];

  console.log(`Reconstructed ${s0Records.length} S0 record(s) + ${v2bRecords.length} V2b record(s) = ${reconstructed.length} total.`);

  const existingRows = await prisma.canonicalMemoryRecord.findMany();
  const existingByHash = new Map(existingRows.map((r) => [r.dedupHash, r]));

  const missing: string[] = [];
  const updates: { dedupHash: string; content: string; contentHash: string }[] = [];
  for (const record of reconstructed) {
    const dedupHash = computeDedupKey(record);
    if (!existingByHash.has(dedupHash)) {
      missing.push(`${record.memoryType} (runId=${record.runId ?? "none"}): ${record.content.slice(0, 60)}...`);
      continue;
    }
    updates.push({
      dedupHash,
      content: record.content,
      contentHash: createHash("sha256").update(record.content).digest("hex"),
    });
  }

  if (missing.length > 0) {
    console.error(`REFUSING TO BACKFILL: ${missing.length} reconstructed record(s) have no matching CanonicalMemoryRecord row:`);
    for (const m of missing) console.error(`  - ${m}`);
    process.exit(1);
  }

  const uniqueUpdates = new Map(updates.map((u) => [u.dedupHash, u]));
  if (uniqueUpdates.size !== existingRows.length) {
    console.error(
      `REFUSING TO BACKFILL: reconstructed ${uniqueUpdates.size} unique record(s) but the table has ${existingRows.length} row(s) — mismatch means some existing row is unaccounted for. Investigate before proceeding.`,
    );
    process.exit(1);
  }

  let written = 0;
  for (const u of uniqueUpdates.values()) {
    await prisma.canonicalMemoryRecord.update({
      where: { dedupHash: u.dedupHash },
      data: { content: u.content, contentHash: u.contentHash },
    });
    written++;
  }
  console.log(`Backfilled content/contentHash for ${written} row(s). Now safe to migrate the columns to required.`);
}

main()
  .catch((e) => {
    console.error("ERROR", e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
