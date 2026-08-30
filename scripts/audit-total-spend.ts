/**
 * What every run to date has actually cost, and how much of that figure is
 * a guess.
 *
 * A null `estimatedCostUsd` is not $0. It is a call whose price was never recorded,
 * and summing it as zero is the same defect this project keeps producing:
 * missing data reported as a favourable value. So the two numbers are kept
 * apart — what is known, and what the nulls would add at the floor the cost
 * guard already charges them.
 */
import { prisma } from "@/lib/db/prisma";

const UNKNOWN_CALL_COST_FLOOR_USD = 0.002;

async function main() {
  const all = await prisma.modelCall.findMany({ select: { estimatedCostUsd: true, runId: true } });
  const known = all.filter((c) => c.estimatedCostUsd != null);
  const unknown = all.length - known.length;
  const total = known.reduce((s, c) => s + (c.estimatedCostUsd ?? 0), 0);

  console.log(`model calls: ${all.length}   with a recorded cost: ${known.length}   with NULL cost: ${unknown}`);
  console.log(`sum of recorded costs:            $${total.toFixed(4)}`);
  console.log(
    `nulls charged at the $${UNKNOWN_CALL_COST_FLOOR_USD} floor: +$${(unknown * UNKNOWN_CALL_COST_FLOOR_USD).toFixed(4)}`,
  );
  console.log(`upper bound on total spend:       $${(total + unknown * UNKNOWN_CALL_COST_FLOOR_USD).toFixed(4)}`);

  const byRun = new Map<string, { cost: number; calls: number; nulls: number }>();
  for (const c of all) {
    const e = byRun.get(c.runId) ?? { cost: 0, calls: 0, nulls: 0 };
    e.calls += 1;
    if (c.estimatedCostUsd == null) e.nulls += 1;
    else e.cost += c.estimatedCostUsd;
    byRun.set(c.runId, e);
  }
  const top = [...byRun.entries()].sort((a, b) => b[1].cost - a[1].cost).slice(0, 8);
  console.log("\nmost expensive runs (recorded cost, calls, of which null-cost):");
  for (const [r, e] of top) {
    console.log(`  ${r}  $${e.cost.toFixed(4)}  ${String(e.calls).padStart(4)} calls  ${e.nulls} null`);
  }

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error("FAILED:", err);
  await prisma.$disconnect();
  process.exit(1);
});
