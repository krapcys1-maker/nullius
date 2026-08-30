/**
 * Portability test (contract §26 — MANDATORY): destroy Memory B's Hindsight
 * bank + its MemoryLabExperimentalRecord/MemoryLabGraphEdge rows entirely,
 * then rebuild it from nothing but the frozen snapshot, and verify the
 * rebuild matches. This is the proof that "seed B from a canonical
 * snapshot" actually works end-to-end, not just on paper.
 *
 * Two phases, split by cost:
 *   destroy+recreate+verify-empty  — $0 (bank admin + Postgres deletes only)
 *   reseed                         — PAID (delegates to memory-lab-seed-b.ts's
 *                                    logic and the same --confirm-paid-spend gate)
 *
 * Usage:
 *   pnpm tsx scripts/memory-lab-rebuild-b.ts <snapshotId> [--variant=B0] [--confirm-paid-spend] [--limit=5] [--all]
 *
 * Without --confirm-paid-spend, this only proves destroy+recreate+empty —
 * still a genuine, real, $0 proof that the bank lifecycle is scoped
 * correctly and Memory A is untouched by it.
 */
import "dotenv/config";
import { deleteBank, createOrUpdateBank, bankExists } from "../src/lib/memory-lab/bank-admin";
import { bankIdForVariant } from "../src/lib/memory-lab/config";
import { createMemoryLabExperimentalProvider } from "../src/lib/memory-lab/experimental-provider";
import { listSnapshotRecords } from "../src/lib/memory-lab/snapshot";
import { destroyGraph } from "../src/lib/memory-lab/graph";
import { recordExperimentEvent } from "../src/lib/memory-lab/state";
import { prisma } from "../src/lib/db/prisma";
import type { MemoryRecordInput } from "../src/lib/research-memory/types";

async function main() {
  const args = process.argv.slice(2);
  const snapshotId = args.find((a) => !a.startsWith("--"));
  const variantArg = args.find((a) => a.startsWith("--variant="))?.slice("--variant=".length) as "B0" | "B1" | undefined;
  const variant = variantArg ?? "B0";
  const confirmed = args.includes("--confirm-paid-spend");
  const all = args.includes("--all");
  const limitArg = args.find((a) => a.startsWith("--limit="))?.slice("--limit=".length);
  const limit = limitArg ? Number(limitArg) : all ? undefined : 5;

  if (!snapshotId) {
    console.error("usage: tsx scripts/memory-lab-rebuild-b.ts <snapshotId> [--variant=B0] [--confirm-paid-spend] [--limit=5] [--all]");
    process.exit(1);
  }

  const bankId = bankIdForVariant(variant);
  console.log(`[rebuild-b] target bankId=${bankId} (Memory A's "researchos" bank is never referenced by this script)`);

  // --- Phase 1: destroy, $0 ---
  const existedBefore = await bankExists(bankId);
  console.log(`[rebuild-b] bank exists before destroy: ${existedBefore}`);
  await deleteBank(bankId);
  const dbDeleted = await prisma.memoryLabExperimentalRecord.deleteMany({ where: { bankId } });
  const edgesDeleted = await destroyGraph(bankId);
  console.log(`[rebuild-b] destroyed: hindsightBank=${existedBefore} experimentalRecordRows=${dbDeleted.count} graphEdges=${edgesDeleted}`);

  const controlBankUntouched = await bankExists("researchos");
  console.log(`[rebuild-b] sanity: Memory A bank "researchos" still exists = ${controlBankUntouched} (must be true)`);
  if (!controlBankUntouched) {
    console.error("[rebuild-b] ABORT — Memory A's bank is missing. This should be structurally impossible (scoped bankId only). Investigate before proceeding.");
    process.exit(1);
  }

  // --- Phase 2: recreate empty bank, $0 ---
  await createOrUpdateBank(bankId, `ResearchOS Memory Lab — ${variant}`);
  const existsAfterRecreate = await bankExists(bankId);
  const rowsAfterRecreate = await prisma.memoryLabExperimentalRecord.count({ where: { bankId } });
  console.log(`[rebuild-b] recreated empty bank: exists=${existsAfterRecreate} experimentalRecordRows=${rowsAfterRecreate} (both should show a clean slate)`);

  // --- Phase 3: reseed from snapshot ---
  if (!confirmed) {
    console.log(
      "[rebuild-b] Stopping here — no --confirm-paid-spend given. Destroy + recreate-empty is proven ($0).\n" +
        "Reseeding from the snapshot calls provider.retain(), which is a real, billed DeepSeek\n" +
        "call per record (see docs/RESEARCH_MEMORY_ARCHITECTURE.md §9). Re-run with\n" +
        "--confirm-paid-spend [--limit=N | --all] to complete the full portability proof.",
    );
    await recordExperimentEvent({
      controlProvider: "hindsight (bankId=researchos)",
      experimentalProvider: `hindsight_memlab_${variant.toLowerCase()} (bankId=${bankId})`,
      snapshotId,
      bVariant: variant,
      benchmarkStatus: "INFRA_ONLY",
      event: { script: "memory-lab-rebuild-b.ts", phase: "destroy+recreate only", existedBefore, existsAfterRecreate },
      // Bank create/delete/list only — no retain(), so no fact extraction.
      costUsd: 0,
      costBasis: "ZERO_BY_CONSTRUCTION",
      note: "Destroy+recreate-empty portability proof completed at $0. Reseed not run (no --confirm-paid-spend).",
    });
    return;
  }

  const provider = createMemoryLabExperimentalProvider({ variant, sourceSnapshotId: snapshotId });
  const allRecords = await listSnapshotRecords(snapshotId);
  const toSeed = limit ? allRecords.slice(0, limit) : allRecords;
  let retained = 0;
  let errors = 0;
  for (const r of toSeed) {
    const input: MemoryRecordInput = {
      memoryType: r.memoryType as MemoryRecordInput["memoryType"],
      content: r.content,
      sourceId: r.sourceId ?? undefined,
      runId: r.runId ?? undefined,
      epistemicStatus: (r.epistemicStatus ?? undefined) as MemoryRecordInput["epistemicStatus"],
      provenance: r.provenance ?? undefined,
      supersedes: r.supersedes ?? undefined,
    };
    try {
      await provider.retain(input);
      retained++;
    } catch (err) {
      errors++;
      console.error(`  ERROR dedupHash=${r.dedupHash}:`, err instanceof Error ? err.message : err);
    }
  }

  const finalCount = await prisma.memoryLabExperimentalRecord.count({ where: { bankId } });
  const expectedHashes = new Set(toSeed.map((r) => r.dedupHash));
  const actualRows = await prisma.memoryLabExperimentalRecord.findMany({ where: { bankId }, select: { dedupHash: true } });
  const actualHashes = new Set(actualRows.map((r) => r.dedupHash));
  const missing = [...expectedHashes].filter((h) => !actualHashes.has(h));
  const extra = [...actualHashes].filter((h) => !expectedHashes.has(h));

  console.log(
    `[rebuild-b] reseed done: attempted=${toSeed.length} retained=${retained} errors=${errors} finalRowCount=${finalCount} missing=${missing.length} extra=${extra.length}`,
  );

  await recordExperimentEvent({
    controlProvider: "hindsight (bankId=researchos)",
    experimentalProvider: `hindsight_memlab_${variant.toLowerCase()} (bankId=${bankId})`,
    snapshotId,
    bVariant: variant,
    recordCount: toSeed.length,
    benchmarkStatus: "INFRA_ONLY",
    event: { script: "memory-lab-rebuild-b.ts", phase: "full reseed", retained, errors, missing: missing.length, extra: extra.length },
    // `retained` real, billed provider.retain() calls happened above — the
    // script's own --confirm-paid-spend gate says so. The per-call cost is
    // not returned by retain(), so this row cannot carry the real figure;
    // recording 0 as MEASURED would put a paid reseed in the ledger as free.
    costUsd: 0,
    costBasis: "UNMEASURED",
    note: `Full destroy -> recreate -> reseed(${toSeed.length}) portability proof. missing=${missing.length} extra=${extra.length}. ${retained} billed retain() calls, cost not accounted.`,
  });
}

main()
  .catch((e) => {
    console.error("[memory-lab-rebuild-b] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
