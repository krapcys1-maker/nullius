/**
 * End-to-end smoke test for rejectionReason against a real Hindsight.
 *
 * This is the field that was write-only from the day it was introduced. It was
 * stored in the Hindsight index's metadata, and `toRecallItem()` rebuilds
 * records from Postgres rather than from the index's echo — so every negative
 * result the system recorded was silently discarded the moment anything tried
 * to read it back. It survived weeks of a fully green suite, because every
 * test asserted the write, and the write was never the broken part.
 *
 * A companion to smoke-reopen-condition.ts, which covers the other half of the
 * same pair. Until now `rejectionReason` had NO live round-trip coverage
 * anywhere: every existing test is a unit test over a mock, which is exactly
 * the shape that hid the original defect.
 *
 * What this proves that a unit test cannot: the value survives being written
 * to a real store, read back out of it, and rendered into the block a later
 * run's prompt actually receives. Four hops, of which the middle two are the
 * ones no mock exercises.
 *
 * Safe to run against a live instance:
 *   - writes to a throwaway bank, never the production one
 *   - canonical store is an in-memory stub, so no Postgres rows are created
 *   - local self-hosted retain/recall: no per-call API billing
 *
 * Usage: pnpm tsx scripts/smoke-rejection-reason.ts
 */
import {
  HindsightResearchMemoryProvider,
  type CanonicalRecordStore,
} from "@/lib/research-memory/hindsight-provider";
import { formatPriorContext } from "@/lib/research-memory/pipeline-bridge";
import { validateWriteGate } from "@/lib/research-memory/write-gate";
import type { MemoryRecordInput } from "@/lib/research-memory/types";

const BANK = "rejection_reason_smoke";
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
      return args.where.dedupHash.in.map((h) => rows.get(h)).filter(Boolean) as never;
    },
  };
}

const RECORD: MemoryRecordInput = {
  memoryType: "REJECTED_HYPOTHESIS",
  content: `${MARKER}: bitemporal fact versioning alone resolves stale-memory contradiction in multi-session agents.`,
  sourceType: "REPOSITORY",
  sourceUrl: "https://example.org/smoke-rejected",
  epistemicStatus: "CODE_VERIFIED",
  rejectionReason:
    "Inspected implementation stores two clocks per fact but never queries on the second, so contradictions are recorded and not resolved. Lost every pairwise comparison against retrieval-side denoising.",
  // The gate requires BOTH fields on a REJECTED_HYPOTHESIS, and is right to:
  // a rejection with a stated cause but no way back is a permanent one, and
  // permanently closing a direction on one run's evidence is how a system
  // stops looking at the thing it was built to find. The first version of this
  // fixture carried only the reason and was correctly refused.
  reopenCondition:
    "Reopen if an implementation is measured that actually queries on the second clock, or if retrieval-side denoising is shown to depend on versioning it does not itself perform.",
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
    console.log("\nHindsight is not reachable; the rest would prove nothing. Not reporting a pass.");
    process.exit(1);
  }

  const gate = validateWriteGate(RECORD);
  results.push(check("write gate admits the record", gate.allowed, gate.allowed ? "" : gate.reason));

  // The gate must refuse the same record with the reason removed. If it does
  // not, a rejected hypothesis could be stored with no stated cause — which
  // suppresses future work on that direction while giving nobody a way to
  // judge whether the suppression was earned.
  const withoutReason = validateWriteGate({ ...RECORD, rejectionReason: undefined });
  results.push(
    check("write gate refuses the same record without a reason", !withoutReason.allowed, withoutReason.reason ?? ""),
  );

  if (!gate.allowed) {
    console.log("\nThe record cannot be written, so the round trip cannot be tested. Not reporting a pass.");
    process.exit(1);
  }

  const retained = await provider.retain(RECORD);
  results.push(check("retained", Boolean(retained?.id), `id=${retained?.id} deduped=${retained?.deduped}`));

  const recalled = await provider.recall(MARKER, { limit: 5 });
  const mine = recalled.items.find((i) => (i.record?.content ?? "").includes(MARKER));
  results.push(check("recalled the record back", Boolean(mine), `${recalled.items.length} item(s) returned`));

  // The hop that was broken. Everything above it passed for weeks while this
  // came back undefined.
  const got = (mine?.record as { rejectionReason?: string } | undefined)?.rejectionReason;
  results.push(
    check(
      "rejectionReason survived the round trip",
      got === RECORD.rejectionReason,
      got ? `got ${got.length} chars` : `got ${JSON.stringify(got)} — THIS IS THE ORIGINAL DEFECT`,
    ),
  );

  // Surviving recall is not enough: it has to reach the text a later run reads.
  const block = formatPriorContext(recalled.items, 4000);
  results.push(check("the rejected hypothesis is in the prompt block", block.includes(MARKER)));
  results.push(
    check(
      "the reason reaches the prompt block",
      RECORD.rejectionReason != null && block.includes(RECORD.rejectionReason.slice(0, 60)),
    ),
  );

  console.log("\n--- what a later run would actually read ---");
  for (const line of block.split("\n").filter((l) => l.includes(MARKER) || /REJECT/i.test(l)).slice(0, 6)) {
    console.log(`  ${line.slice(0, 160)}`);
  }

  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} checks passed (bank: ${BANK}, marker: ${MARKER})`);
  if (passed !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error("smoke test itself failed:", err);
  process.exit(1);
});
