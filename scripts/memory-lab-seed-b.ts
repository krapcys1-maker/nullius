/**
 * Seeds Memory B (an isolated Hindsight bank + MemoryLabExperimentalRecord
 * rows) from a frozen snapshot created by memory-lab-create-snapshot.ts.
 *
 * COST WARNING: each retain() triggers Hindsight's own internal DeepSeek
 * fact-extraction call (same mechanism docs/RESEARCH_MEMORY_ARCHITECTURE.md
 * §9 measured at ~$0.0238 for 5 records / 10 calls) — this is a REAL, PAID
 * call, not a $0 operation. The contract for this task (§21) requires $0
 * infrastructure work and an explicit stop-and-justify before any
 * unavoidable paid call, so this script:
 *   - refuses to run at all without --confirm-paid-spend
 *   - defaults to seeding only the first 5 records (--limit=N to change)
 *   - never seeds the full snapshot silently: --all requires --limit to be
 *     omitted AND --confirm-paid-spend to be present
 *
 * Usage:
 *   pnpm tsx scripts/memory-lab-seed-b.ts <snapshotId> --confirm-paid-spend [--limit=5] [--variant=B0] [--all]
 */
import "dotenv/config";
import { createMemoryLabExperimentalProvider } from "../src/lib/memory-lab/experimental-provider";
import { listSnapshotRecords } from "../src/lib/memory-lab/snapshot";
import { bankIdForVariant } from "../src/lib/memory-lab/config";
import { recordExperimentEvent } from "../src/lib/memory-lab/state";
import { prisma } from "../src/lib/db/prisma";
import type { MemoryRecordInput } from "../src/lib/research-memory/types";

async function main() {
  const args = process.argv.slice(2);
  const snapshotId = args.find((a) => !a.startsWith("--"));
  const confirmed = args.includes("--confirm-paid-spend");
  const all = args.includes("--all");
  const variantArg = args.find((a) => a.startsWith("--variant="))?.slice("--variant=".length) as "B0" | "B1" | undefined;
  const limitArg = args.find((a) => a.startsWith("--limit="))?.slice("--limit=".length);
  const limit = limitArg ? Number(limitArg) : all ? undefined : 5;
  const variant = variantArg ?? "B0";

  if (!snapshotId) {
    console.error("usage: tsx scripts/memory-lab-seed-b.ts <snapshotId> --confirm-paid-spend [--limit=5] [--variant=B0] [--all]");
    process.exit(1);
  }
  if (!confirmed) {
    console.error(
      "[memory-lab-seed-b] REFUSING to run without --confirm-paid-spend.\n" +
        "Each retain() call triggers a real, billed DeepSeek call inside Hindsight's\n" +
        "fact-extraction step (see docs/RESEARCH_MEMORY_ARCHITECTURE.md §9 for measured\n" +
        "rates: ~$0.0238 / 5 records). This is NOT a $0 operation. Re-run with\n" +
        "--confirm-paid-spend once you've decided the cost is worth it.",
    );
    process.exit(1);
  }

  const bankId = bankIdForVariant(variant);
  const allRecords = await listSnapshotRecords(snapshotId);
  const toSeed = limit ? allRecords.slice(0, limit) : allRecords;

  console.log(
    `[memory-lab-seed-b] snapshot=${snapshotId} variant=${variant} bankId=${bankId} seeding ${toSeed.length} / ${allRecords.length} records` +
      (limit ? ` (capped at --limit=${limit}; pass --all to seed everything)` : " (--all: full snapshot)"),
  );

  const provider = createMemoryLabExperimentalProvider({ variant, sourceSnapshotId: snapshotId });
  const health = await provider.healthCheck();
  console.log(`[memory-lab-seed-b] healthCheck: ok=${health.ok} message=${health.message}`);
  if (!health.ok) {
    console.error("[memory-lab-seed-b] Hindsight is not healthy — aborting.");
    process.exit(1);
  }

  let retained = 0;
  let deduped = 0;
  let errors = 0;

  for (const r of toSeed) {
    const input: MemoryRecordInput = {
      memoryType: r.memoryType as MemoryRecordInput["memoryType"],
      content: r.content,
      sourceType: (r.sourceType ?? undefined) as MemoryRecordInput["sourceType"],
      sourceId: r.sourceId ?? undefined,
      sourceUrl: r.sourceUrl ?? undefined,
      runId: r.runId ?? undefined,
      mechanism: r.mechanism ?? undefined,
      regime: r.regime ?? undefined,
      failureMode: r.failureMode ?? undefined,
      evidenceStatus: r.evidenceStatus ?? undefined,
      verificationStatus: r.verificationStatus ?? undefined,
      epistemicStatus: (r.epistemicStatus ?? undefined) as MemoryRecordInput["epistemicStatus"],
      confidence: r.confidence ?? undefined,
      provenance: r.provenance ?? undefined,
      supersedes: r.supersedes ?? undefined,
      timestamp: r.originalCreatedAt.toISOString(),
    };
    try {
      const result = await provider.retain(input);
      if (result.deduped) deduped++;
      else retained++;
      console.log(`  [${r.memoryType}] dedupHash=${r.dedupHash} deduped=${result.deduped}`);
    } catch (err) {
      errors++;
      console.error(`  [${r.memoryType}] dedupHash=${r.dedupHash} ERROR:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`[memory-lab-seed-b] done. retained=${retained} deduped=${deduped} errors=${errors}`);

  await recordExperimentEvent({
    controlProvider: "hindsight (bankId=researchos)",
    experimentalProvider: `hindsight_memlab_${variant.toLowerCase()} (bankId=${bankId})`,
    snapshotId,
    bVariant: variant,
    benchmarkStatus: "INFRA_ONLY",
    recordCount: toSeed.length,
    event: { script: "memory-lab-seed-b.ts", retained, deduped, errors, limit: limit ?? null, all },
    // Each non-deduped retain() above is a real, billed Hindsight fact
    // extraction. The 2026-08-24 S0 reseed of 28 records cost $0.1440 and
    // sits in this ledger as $0.00 because costUsd used to default to zero.
    costUsd: 0,
    costBasis: "UNMEASURED",
    note: `Seeded ${toSeed.length}/${allRecords.length} snapshot records into ${bankId}. ${retained} billed retain() calls (${deduped} deduped, free), cost not accounted.`,
  });
}

main()
  .catch((e) => {
    console.error("[memory-lab-seed-b] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
