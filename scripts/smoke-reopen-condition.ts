/**
 * End-to-end smoke test for reopenCondition against a real Hindsight.
 *
 * The unit tests prove each hop in isolation. They cannot prove the field
 * survives the round trip, and that is the hop that actually matters: a value
 * can be built correctly, pass its gate, and be dropped by the store's
 * metadata serialisation without a single test noticing. Same class of thing
 * as an evidence gate that was never fed real repositories.
 *
 * Safe to run against a live instance:
 *   - writes to a throwaway bank, never the production one
 *   - canonical store is an in-memory stub, so no Postgres rows are created
 *
 * Usage: pnpm tsx scripts/smoke-reopen-condition.ts
 */
import {
  HindsightResearchMemoryProvider,
  type CanonicalRecordStore,
} from "@/lib/research-memory/hindsight-provider";
import { formatPriorContext } from "@/lib/research-memory/pipeline-bridge";
import { validateWriteGate } from "@/lib/research-memory/write-gate";
import type { MemoryRecordInput } from "@/lib/research-memory/types";

const BANK = "reopen_condition_smoke";
const MARKER = `smoke-${Date.now().toString(36)}`;

/** Keeps every write in process memory so the real CanonicalMemoryRecord table is untouched. */
function inMemoryStore(): CanonicalRecordStore {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    async upsert(args) {
      rows.set(args.where.dedupHash, { ...args.create, dedupHash: args.where.dedupHash });
      return rows.get(args.where.dedupHash);
    },
    async findMany(args) {
      return args.where.dedupHash.in
        .map((h) => rows.get(h))
        .filter(Boolean) as never;
    },
  };
}

/**
 * The fixture is CODE_VERIFIED, not PAPER_CLAIM.
 *
 * It used to be PAPER_CLAIM, and the write gate has since been tightened to
 * refuse a NEGATIVE_EVIDENCE record whose epistemic class does not actually
 * verify anything — a negative nobody checked suppresses future work on the
 * strength of an assertion. That tightening is correct and this fixture was
 * simply left behind by it, so the smoke test failed on its own setup and
 * never reached the hop it exists to exercise.
 *
 * Raising the fixture's class is the right correction, not relaxing the gate:
 * the gate's class rule already has its own unit coverage, while the round
 * trip this file tests — does reopenCondition survive being written to and
 * read back from a real store — has none anywhere else. That hop is exactly
 * where rejectionReason was lost for weeks: written into the index metadata,
 * rebuilt from Postgres, and silently absent on recall while every unit test
 * passed, because they all asserted the write.
 */
const RECORD: MemoryRecordInput = {
  memoryType: "NEGATIVE_EVIDENCE",
  content: `${MARKER}: top-1-text-seeded graph expansion did not improve recall of specific systems.`,
  sourceType: "REPOSITORY",
  sourceUrl: "https://example.org/smoke",
  epistemicStatus: "CODE_VERIFIED",
  reopenCondition:
    "Reopen if a query-seeded (not top-1-seeded) expansion is measured on the same held-out set. This negative rests on inspection of the implementation at https://example.org/smoke (CODE_VERIFIED).",
};

function check(label: string, ok: boolean, detail = ""): boolean {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

async function main() {
  const provider = new HindsightResearchMemoryProvider({ bankId: BANK, canonicalStore: inMemoryStore() });
  const results: boolean[] = [];

  const health = await provider.healthCheck();
  results.push(check("Hindsight reachable", health.ok, `${health.message}, ${health.latencyMs}ms`));
  if (!health.ok) {
    console.log("\nHindsight is not up — start it with `docker compose up -d` and re-run.");
    process.exit(2);
  }

  const gate = validateWriteGate(RECORD);
  results.push(check("write gate admits the record", gate.allowed, gate.reason ?? ""));

  const withoutCondition = validateWriteGate({ ...RECORD, reopenCondition: undefined });
  results.push(
    check("write gate refuses the same record without a condition", !withoutCondition.allowed, withoutCondition.reason ?? ""),
  );

  const retained = await provider.retain(RECORD);
  results.push(check("retained", Boolean(retained.id), `id=${retained.id} deduped=${retained.deduped}`));

  const recalled = await provider.recall(MARKER, { limit: 5 });
  const mine = recalled.items.find((i) => i.record.content.includes(MARKER));
  results.push(check("recalled the record back", Boolean(mine), `${recalled.items.length} item(s) returned`));

  const got = (mine?.record as { reopenCondition?: string } | undefined)?.reopenCondition;
  results.push(
    check(
      "reopenCondition survived the round trip",
      got === RECORD.reopenCondition,
      got ? `got ${got.length} chars` : "field missing on the recalled record",
    ),
  );

  const prompt = mine ? formatPriorContext([mine], 4000) : "";
  results.push(check("condition reaches the prompt block", prompt.includes("REOPEN IF:")));
  results.push(check("the negative itself is in the prompt block", prompt.includes(MARKER)));

  if (mine) {
    console.log("\n--- what a later run would actually read ---");
    console.log(
      prompt
        .split("\n")
        .filter((l) => l.includes("PRIOR NEGATIVE") || l.includes(MARKER) || l.includes("REOPEN IF"))
        .map((l) => `  ${l.slice(0, 150)}`)
        .join("\n"),
    );
  }

  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} checks passed (bank: ${BANK}, marker: ${MARKER})`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error("smoke test itself failed:", err);
  process.exit(3);
});
