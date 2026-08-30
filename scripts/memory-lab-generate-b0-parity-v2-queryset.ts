/**
 * Generates the FROZEN query set for B0_PARITY_V2 and writes it to
 * docs/memory-lab/b0-parity-v2-frozen-queries.json. Run exactly once, its
 * output committed BEFORE scripts/memory-lab-b0-parity-v2.ts is ever run —
 * see docs/memory-lab/B0_PARITY_V2_PROTOCOL.md. $0 — pure Postgres read.
 *
 * Usage: pnpm tsx scripts/memory-lab-generate-b0-parity-v2-queryset.ts
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { selectFrozenQuerySet } from "../src/lib/memory-lab/parity-v2";
import { prisma } from "../src/lib/db/prisma";

const TARGET_COUNT = 24;
const OUT_PATH = join(__dirname, "..", "docs", "memory-lab", "b0-parity-v2-frozen-queries.json");

async function main() {
  const queries = await selectFrozenQuerySet(TARGET_COUNT);
  const byType = new Map<string, number>();
  for (const q of queries) byType.set(q.memoryType, (byType.get(q.memoryType) ?? 0) + 1);

  const manifest = {
    generatedAt: new Date().toISOString(),
    targetCount: TARGET_COUNT,
    actualCount: queries.length,
    byMemoryType: Object.fromEntries(byType),
    selectionMethod:
      "Stratified proportional-quota systematic sampling per memoryType, sorted by dedupHash (content-independent) before sampling. See selectFrozenQuerySet() in src/lib/memory-lab/parity-v2.ts.",
    queries,
  };

  writeFileSync(OUT_PATH, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(`[generate-b0-parity-v2-queryset] wrote ${queries.length} frozen queries to ${OUT_PATH}`);
  console.log(JSON.stringify(manifest.byMemoryType, null, 2));
}

main()
  .catch((e) => {
    console.error("[generate-b0-parity-v2-queryset] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
