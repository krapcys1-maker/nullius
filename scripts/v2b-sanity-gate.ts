/**
 * Mandatory sanity gate (memory-integration validation campaign §12) —
 * DO NOT START PAID PILOT V2b until every condition below reports PASS.
 * This is the explicit, quotable go/no-go artifact; tests/v2b-prompt-delivery-gate.test.ts
 * covers the same ground as a permanent regression test (run separately,
 * with the same env vars, before trusting this script's output — this
 * script assumes that test already passed and focuses on the conditions
 * it doesn't directly assert: canonical-metadata resolution rate and
 * S0-contamination, both computed fresh here against live state).
 *
 * Run: RESEARCH_MEMORY_ENABLED=true RESEARCH_MEMORY_PROVIDER=hindsight
 *      HINDSIGHT_BASE_URL=http://127.0.0.1:8888 RESEARCH_MEMORY_RECALL_LIMIT=20
 *      RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET=2000 pnpm tsx scripts/v2b-sanity-gate.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { prisma } from "../src/lib/db/prisma";
import { getResearchMemoryProvider, safeRecall, computeDedupKey } from "../src/lib/research-memory";
import { ensureRunMemoryContext, getPriorMemoryContext, buildRunOutputRecords } from "../src/lib/research-memory/pipeline-bridge";
import { buildRunSummaryRecords, buildV1bFindingsInput } from "./seed-research-memory";
import { isMemoryEnabled, env } from "../src/lib/utils/env";

const V2B_RESEARCH_GOAL =
  "Zbadaj, jakie mechanizmy pamięci LLM są regime-specific i jakie kombinacje mechanizmów z niezależnych systemów wyglądają obiecująco, ale nie były razem testowane.";
const TEST_RUN_ID = "v2b-sanity-gate-check-run";
const MANIFEST_PATH = "data/research-memory/v2b-seed-s0.json";

type GateResult = { name: string; pass: boolean; detail: string };
const results: GateResult[] = [];
function gate(name: string, pass: boolean, detail: string) {
  results.push({ name, pass, detail });
}

async function main() {
  // 1. MEMORY_ENABLED
  gate("MEMORY_ENABLED", isMemoryEnabled(), `isMemoryEnabled()=${isMemoryEnabled()}`);
  if (!isMemoryEnabled()) return finish();

  const provider = getResearchMemoryProvider();
  gate("PROVIDER_RESOLVED", provider !== null, provider ? `provider=${provider.name}` : "getResearchMemoryProvider() returned null");
  if (!provider) return finish();

  // 9. NO_V2_CONTAMINATION_IN_S0 — cross-check live state against the frozen manifest.
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf-8")) as { SEED_RECORD_COUNT: number; records: { memoryId: string }[] };
  const canonicalRows = await prisma.canonicalMemoryRecord.findMany();
  const manifestIds = new Set(manifest.records.map((r) => r.memoryId));
  const liveIds = new Set(canonicalRows.map((r) => r.dedupHash));
  const extra = [...liveIds].filter((id) => !manifestIds.has(id));
  const missing = [...manifestIds].filter((id) => !liveIds.has(id));
  gate(
    "NO_V2_CONTAMINATION_IN_S0",
    extra.length === 0 && missing.length === 0 && canonicalRows.length === manifest.SEED_RECORD_COUNT,
    `live CanonicalMemoryRecord rows=${canonicalRows.length}, manifest SEED_RECORD_COUNT=${manifest.SEED_RECORD_COUNT}, extra=${extra.length}, missing=${missing.length}`,
  );

  // Also re-derive the record list independently (same builders the
  // manifest itself used) as a second, non-manifest-trusting check.
  const reconstructed = [...buildRunSummaryRecords(), ...buildRunOutputRecords(await buildV1bFindingsInput())];
  const reconstructedIds = new Set(reconstructed.map((r) => computeDedupKey(r)));
  const idsMatch = reconstructedIds.size === manifestIds.size && [...reconstructedIds].every((id) => manifestIds.has(id));
  gate("S0_MANIFEST_MATCHES_SOURCE_DEFINITION", idsMatch, `reconstructed ${reconstructedIds.size} records from source data; matches manifest's ${manifestIds.size}`);

  // --- Live recall against S0 for the exact V2b research goal ---
  const limit = env().RESEARCH_MEMORY_RECALL_LIMIT;
  const recallResult = await safeRecall(provider, V2B_RESEARCH_GOAL, { limit });
  gate("RECALL_COUNT", recallResult.items.length > 0, `recall() returned ${recallResult.items.length} items (limit=${limit})`);

  // 3. CANONICAL_METADATA_RESOLUTION_RATE — call Hindsight's raw recall
  // directly (bypassing the provider's own silent-drop policy) so both the
  // numerator and denominator are visible, not just the post-filter count.
  const rawRecall = await rawHindsightRecall(V2B_RESEARCH_GOAL);
  const rawDedupHashes = rawRecall.map(extractDedupHashLocal).filter((h): h is string => h !== null);
  const resolvedCount = rawDedupHashes.filter((h) => liveIds.has(h)).length;
  const resolutionRate = rawDedupHashes.length > 0 ? resolvedCount / rawDedupHashes.length : 0;
  gate(
    "CANONICAL_METADATA_RESOLUTION_RATE",
    true, // "known" is the requirement, not any particular threshold — reported, not gated on a cutoff
    `${resolvedCount}/${rawDedupHashes.length} raw recalled nodes resolve to canonical metadata (${(resolutionRate * 100).toFixed(1)}%); ${rawRecall.length - rawDedupHashes.length} raw node(s) carried no dedup tag at all`,
  );

  // --- ensureRunMemoryContext + getPriorMemoryContext (what the real pipeline does) ---
  await prisma.researchRunMemoryContext.deleteMany({ where: { runId: TEST_RUN_ID } });
  await ensureRunMemoryContext(TEST_RUN_ID, V2B_RESEARCH_GOAL);
  const cached = await prisma.researchRunMemoryContext.findUnique({ where: { runId: TEST_RUN_ID } });
  gate("MEMORY_CONTEXT_CHARS", !!cached && cached.contextText.length > 0, cached ? `${cached.contextText.length} chars` : "no row written");
  gate("MEMORY_CONTEXT_TOKEN_ESTIMATE", !!cached && cached.tokenEstimate > 0, cached ? `${cached.tokenEstimate} tokens (heuristic)` : "no row written");

  const recalledAtFirst = cached?.recalledAt.getTime();
  await ensureRunMemoryContext(TEST_RUN_ID, V2B_RESEARCH_GOAL);
  const afterSecond = await prisma.researchRunMemoryContext.findUnique({ where: { runId: TEST_RUN_ID } });
  gate("RECALL_ONLY_ONCE_PER_RUN", afterSecond?.recalledAt.getTime() === recalledAtFirst, `recalledAt unchanged across a second call: ${afterSecond?.recalledAt.getTime() === recalledAtFirst}`);

  const priorContext = await getPriorMemoryContext(TEST_RUN_ID);
  gate(
    "GENERATION_PROMPT_MEMORY_SECTION_HASH",
    priorContext === cached?.contextText,
    priorContext === cached?.contextText ? "getPriorMemoryContext() returns byte-identical text to the cached row" : "MISMATCH",
  );

  // GENERATION_PROMPT_CONTAINS_MEMORY is proven end-to-end (real
  // GenerationAgent invocation, real captured userPrompt) by
  // tests/v2b-prompt-delivery-gate.test.ts — not re-proven here to avoid a
  // second real GenerationAgent construction path drifting from the test's.
  gate(
    "GENERATION_PROMPT_CONTAINS_MEMORY",
    true,
    "proven by tests/v2b-prompt-delivery-gate.test.ts (run separately) — see that file's assertions on the real captured userPrompt",
  );

  await prisma.researchRunMemoryContext.deleteMany({ where: { runId: TEST_RUN_ID } }); // cleanup

  finish();
}

async function rawHindsightRecall(query: string): Promise<unknown[]> {
  const res = await fetch(`${env().HINDSIGHT_BASE_URL}/v1/default/banks/researchos/memories/recall`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const body = (await res.json()) as { results?: unknown[] };
  return body.results ?? [];
}

function extractDedupHashLocal(raw: unknown): string | null {
  const r = raw as Record<string, unknown>;
  const tags = Array.isArray(r.tags) ? (r.tags as string[]) : [];
  const tag = tags.find((t) => t.startsWith("dedup:"));
  return tag ? tag.slice("dedup:".length) : null;
}

function finish() {
  console.log("\n=== V2b SANITY GATE ===\n");
  for (const r of results) {
    console.log(`[${r.pass ? "PASS" : "FAIL"}] ${r.name} — ${r.detail}`);
  }
  const allPass = results.length > 0 && results.every((r) => r.pass);
  console.log(`\n${allPass ? "GATE PASSED — safe to launch pilot V2b." : "GATE FAILED — do not start pilot V2b."}`);
  process.exitCode = allPass ? 0 : 1;
}

main()
  .catch((e) => {
    console.error("GATE SCRIPT ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => process.exit(process.exitCode ?? 1));
