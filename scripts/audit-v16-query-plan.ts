/**
 * Prints the exact query plan V16 will execute, classified by search angle.
 *
 * A plan that is 12 synonyms and 3 mechanism families is single-vocabulary
 * search. When it returns nothing, that reads as an absence of prior art, and
 * it is an absence of angles — the precise failure this run exists to test,
 * arriving inside the run's own setup.
 *
 * No model calls, no run created. Builds the plan and looks at it.
 */
import "dotenv/config";
import { buildQueryPlan, type FailureModeQuerySpec } from "@/lib/agents/scientist/query-variants";
import { FAILURE_MODES } from "./v16-failure-modes";

function angleOf(q: string, specs: FailureModeQuerySpec[]): string {
  const lower = q.toLowerCase();
  for (const s of specs) {
    if (s.synonyms?.some((x) => lower === x.toLowerCase())) return "synonym";
    if (s.mechanismFamilies?.some((x) => lower === x.toLowerCase())) return "mechanism-family";
    if (lower === s.symptom.toLowerCase()) return "symptom";
  }
  // Anything not equal to a declared input is a derived/cross query.
  return "cross/derived";
}

function main() {
  const queries = buildQueryPlan(FAILURE_MODES, 5, 15);
  const counts = new Map<string, number>();

  console.log(`=== V16 QUERY PLAN (${queries.length} queries) ===`);
  queries.forEach((q, i) => {
    const a = angleOf(q, FAILURE_MODES);
    counts.set(a, (counts.get(a) ?? 0) + 1);
    console.log(`  ${String(i + 1).padStart(2)}. [${a.padEnd(16)}] ${q}`);
  });

  console.log("\n=== ANGLES ===");
  for (const [k, v] of [...counts.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(18)} ${v}`);

  // The three the 2026-08-25 postmortem names as never having executed. Their
  // position matters as much as their presence: the per-provider quota
  // exhausts the tail of the plan first, so a query at position 15 is planned
  // and not run, which is indistinguishable in the record from planned and
  // fruitless.
  const MUST_RUN = ["multi-hop retrieval", "temporal knowledge graph memory", "conversational memory construction"];
  console.log("\n=== QUERIES THE POSTMORTEM SAYS NEVER EXECUTED ===");
  let missing = 0;
  for (const m of MUST_RUN) {
    const idx = queries.findIndex((q) => q.toLowerCase() === m);
    if (idx < 0) {
      missing += 1;
      console.log(`  ABSENT     ${m}`);
    } else {
      console.log(`  position ${String(idx + 1).padStart(2)} ${m}`);
    }
  }

  const symptoms = counts.get("symptom") ?? 0;
  const families = counts.get("mechanism-family") ?? 0;
  console.log("");
  if (missing > 0) console.log(`FAIL: ${missing} of the three named queries are not in the plan at all.`);
  if (families < FAILURE_MODES.length) {
    console.log(`WARN: only ${families} mechanism-family queries for ${FAILURE_MODES.length} failure modes.`);
  }
  if (symptoms === 0) {
    console.log("NOTE: zero symptom queries. Some symptoms are correctly refused by the process-work gate;");
    console.log("      check that the refusal is the reason, not the cap.");
  }
  process.exit(missing > 0 ? 1 : 0);
}

main();
