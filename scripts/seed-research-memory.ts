/**
 * Curated research-memory seed — executed once, per the memory experiment
 * design (2026-08-24). Seeds ONLY real, already-produced ResearchOS
 * history:
 *   - RUN_SUMMARY for V0, V1, V1b (accurate, from their own postmortems)
 *   - V1b's real FINAL_HYPOTHESIS / VERIFIED_EVIDENCE / NEGATIVE_EVIDENCE /
 *     OPEN_QUESTION, via the exact same retainRunOutputs() filter logic a
 *     live run would have used had memory been on during V1b
 *
 * Deliberately NOT seeded:
 *   - REJECTED_HYPOTHESIS — no hypothesis in V0/V1/V1b has a status of
 *     "rejected" with a stated reason; ResearchOS's Hypothesis model has no
 *     rejectionReason field at all. Nothing real to seed here.
 *   - AAMR_VALID_RESULT — this engagement has no access to the AAMR repo or
 *     its results (explicitly out of scope from the very first instruction).
 *     Nothing real to seed here either. Not fabricated.
 *   - V1's own "selected" hypothesis — V1 never reached RankingAgent (it
 *     was blocked at ProximityAgent); MetaReviewAgent's partial-report
 *     fallback still picks a topHyps[0] and marks it "selected" even
 *     without a real ranking pass, so status alone isn't a reliable "this
 *     passed pipeline critique" signal for a run that never ranked.
 *     Excluded manually here; noted as a latent edge case in
 *     retainRunOutputs() for a future run that partially blocks after
 *     Generation but before Ranking.
 *
 * Run: pnpm tsx scripts/seed-research-memory.ts
 */
import "dotenv/config";
import { fileURLToPath } from "node:url";
import { prisma } from "../src/lib/db/prisma";
import { retainRunOutputs, type RetainRunOutputsInput } from "../src/lib/research-memory/pipeline-bridge";
import { getResearchMemoryProvider, safeRetain, type MemoryRecordInput } from "../src/lib/research-memory";
import { isMemoryEnabled } from "../src/lib/utils/env";

export const V0_RUN_ID = "cmt73vzp60003ty022g9vrdtf";
export const V1_RUN_ID = "cmt79ofzt000114nf1cei8uc1";
export const V1B_RUN_ID = "cmt7b6j8c0001sw89ni6s7s6o";

/**
 * Pure builder — the 3 hand-written RUN_SUMMARY records, with no side
 * effects. Exported so scripts/generate-s0-manifest.ts can reconstruct the
 * exact same record list (and therefore the exact same dedupHashes via the
 * shared computeDedupKey()) without a second, hand-copied source of truth.
 */
export function buildRunSummaryRecords(): MemoryRecordInput[] {
  return [
    {
      runId: V0_RUN_ID,
      content:
        "Pilot V0 (2026-08-24): INFRASTRUCTURE_FAILURE. GenerationAgent's maxTokens (3000) was too small for deepseek-v4-pro's reasoning overhead — 36/36 calls truncated (TRUNCATED_BEFORE_JSON), 0 hypotheses produced. Retrieval also starved: PubMed alone consumed the full source budget before OpenAlex/Crossref were ever queried. Not a research-quality result — no hypotheses, no evidence. See docs/postmortems/2026-08-24-pilot-v0.md.",
    },
    {
      runId: V1_RUN_ID,
      content:
        "Pilot V1 (2026-08-24): INFRASTRUCTURE_FAILURE, but a step further than V0. Retrieval/Generation/Reflection all passed cleanly (5 real hypotheses, calibrated GenerationAgent maxTokens=8000 worked, retrieval quota fix worked with 0 starvation). Blocked at ProximityAgent — maxTokens=1800 failed 6/6 with the same TRUNCATED_BEFORE_JSON pattern as V0's GenerationAgent, just on a different, previously-uncalibrated agent. Circuit breaker caught it and stopped the run cleanly after ~4 minutes instead of burning the full budget. Never reached Verification or Ranking; 0 Evidence rows. See docs/postmortems/2026-08-24-pilot-v1.md.",
    },
    {
      runId: V1B_RUN_ID,
      content:
        "Pilot V1b (2026-08-24): VALID_RESEARCHOS_BASELINE_CANDIDATE — first run to clear the full pipeline bar (Retrieval, Generation, Reflection, Verification, Ranking, plus Evolution). 8 hypotheses, 21 Evidence rows, cost $0.1704, memory OFF throughout. A narrow tail-end supervisor bug (rescheduling GenerationAgent past maxHypotheses) occurred after every required stage had already passed and cost $0 — fixed afterward, not before this run. See docs/postmortems/2026-08-24-pilot-v1b.md.",
    },
  ].map((s) => ({
    memoryType: "RUN_SUMMARY" as const,
    content: s.content,
    sourceType: "RESEARCHOS_RUN" as const,
    runId: s.runId,
  }));
}

async function seedRunSummaries() {
  const provider = getResearchMemoryProvider();
  if (!provider) throw new Error("Memory is disabled — this script must be run with RESEARCH_MEMORY_ENABLED=true.");

  const records = buildRunSummaryRecords();
  let retained = 0;
  for (const record of records) {
    const result = await safeRetain(provider, record);
    if (result) retained++;
    console.log(`[seed] RUN_SUMMARY for ${record.runId}: ${result ? `retained (id=${result.id}, deduped=${result.deduped})` : "FAILED"}`);
  }
  return retained;
}

export const SHARED_RESEARCH_GOAL =
  "Zbadaj, jakie mechanizmy pamięci LLM są regime-specific i jakie kombinacje mechanizmów z niezależnych systemów wyglądają obiecująco, ale nie były razem testowane.";

/**
 * Reconstructs the exact RetainRunOutputsInput retainRunOutputs() would
 * have built from a given (immutable, historical) run's real DB rows —
 * exported so scripts/generate-s0-manifest.ts, scripts/v2b-sanity-gate.ts,
 * and scripts/backfill-canonical-content.ts can derive the identical
 * record list via buildRunOutputRecords() without querying Hindsight or
 * re-deriving the filter logic a second time. Generalized from a
 * V1b-only version (2026-08-24) once V2b needed the same reconstruction
 * for its own run — same query shape, parametrized by runId/researchGoal
 * instead of hardcoded to V1b's.
 */
export async function buildRunFindingsInput(runId: string, researchGoal: string): Promise<RetainRunOutputsInput> {
  const [topHyps, evidence, report] = await Promise.all([
    prisma.hypothesis.findMany({
      where: { runId, status: { not: "rejected" } },
      orderBy: { overallScore: "desc" },
      take: 8,
    }),
    prisma.evidence.findMany({
      where: { runId },
      take: 40,
      include: { source: true },
    }),
    prisma.finalReport.findFirst({ where: { runId }, orderBy: { createdAt: "desc" } }),
  ]);
  if (!report) throw new Error(`Run ${runId} has no final report — nothing to build.`);

  const openQuestions = ((report.json as any)?.openQuestions as string[] | undefined) ?? [];

  return {
    runId,
    researchGoal,
    reportSummary: report.executiveSummary,
    topHypotheses: topHyps.map((h) => ({ id: h.id, status: h.status, title: h.title, summary: h.summary, mechanism: h.mechanism })),
    evidence: evidence.map((e) => ({
      hypothesisId: e.hypothesisId,
      supportType: e.supportType,
      claim: e.claim,
      source: e.source ? { title: e.source.title, doi: e.source.doi, pmid: e.source.pmid, url: e.source.url } : null,
    })),
    openQuestions,
  };
}

/** Thin V1b-specific wrapper, kept for existing callers. */
export async function buildV1bFindingsInput(): Promise<RetainRunOutputsInput> {
  return buildRunFindingsInput(V1B_RUN_ID, SHARED_RESEARCH_GOAL);
}

async function seedV1bFindings() {
  const input = await buildV1bFindingsInput();
  const result = await retainRunOutputs(input);
  console.log(`[seed] V1b findings: attempted=${result.attempted} retained=${result.retained}`);
  // retainRunOutputs also writes a RUN_SUMMARY for V1b — already covered by
  // seedRunSummaries() above with a hand-written, more complete summary;
  // dedup (same memoryType+sourceId+normalized content would differ here
  // since content differs) means this is a SEPARATE record, not a
  // duplicate-skip. Acceptable: two RUN_SUMMARY entries for the same run
  // (one curated, one auto-generated from the report) is exactly what
  // non-destructive, additive memory is for — nothing overwritten.
  return result;
}

async function main() {
  if (!isMemoryEnabled()) {
    console.error("REFUSING TO SEED: RESEARCH_MEMORY_ENABLED is not true in this process's env.");
    process.exit(1);
  }
  const summariesRetained = await seedRunSummaries();
  const findings = await seedV1bFindings();
  console.log(`\n[seed] DONE. RUN_SUMMARY retained: ${summariesRetained}/3. V1b findings retained: ${findings.retained}/${findings.attempted}.`);
}

// Guarded: scripts/generate-s0-manifest.ts imports the pure builders above
// (buildRunSummaryRecords, buildV1bFindingsInput) from this same file to
// avoid a second, hand-copied source of truth. Without this guard, that
// import would also re-run the real (paid, DeepSeek-backed) seeding
// process as a side effect of module evaluation — this only fires when the
// file is executed directly.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .catch((e) => {
      console.error("[seed] ERROR", e);
      process.exit(1);
    })
    .finally(() => process.exit(0));
}
