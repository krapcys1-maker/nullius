/**
 * ProximityAgent maxTokens calibration — pilot v1 postmortem follow-up.
 *
 * Replicates ProximityAgent's real prompt/schema (imported, not duplicated)
 * against the FROZEN pilot v1 hypothesis set, read-only — no new generation,
 * no writes to that run (no Hypothesis.clusterId changes, no memory written,
 * no ModelCall logged against it). Under the 2026-08-24 autonomy contract's
 * "max 2 reasonable larger configurations" allowance, tests three configs:
 *   1) 1800 — the value that failed 6/6 times in pilot v1 (confirmatory).
 *      RESULT: FAIL, wasEmpty=true — 0 progress before cutoff.
 *   2) 4500 — first larger value (2.5x). RESULT: FAIL, but wasEmpty=false —
 *      real content was forming, just not enough room to finish. That rules
 *      out "the model never gets started" and points at genuine reasoning
 *      overhead for this specific task, not a stuck/empty generation.
 *   3) 7500 — second (final, per the 2-larger-config ceiling) larger value.
 *      Reasoned from GenerationAgent's own calibrated ceiling (8000) for a
 *      *materially bigger* output — if a reasoning-heavy structured-output
 *      call on this model needs that much headroom regardless of final JSON
 *      size, Proximity (small final JSON, same model, same "reasoning
 *      model" class) plausibly needs comparable headroom, not a small bump.
 * Uses maxRetries: 0 (single attempt each) to keep spend minimal — this is
 * about whether the token budget itself is viable, not exercising the
 * repair-retry loop.
 *
 * Run: pnpm tsx scripts/calibrate-proximity.ts
 * Hard cost cap: $0.03 (enforced in-script; aborts before exceeding it).
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { ModelRouter } from "../src/lib/models/router";
import { safeGenerateJSON, SafeJsonError } from "../src/lib/models/safe-json";
import { ProximitySchema, SYSTEM } from "../src/lib/agents/scientist/proximity";

const FROZEN_V1_RUN_ID = "cmt79ofzt000114nf1cei8uc1";
const HARD_COST_CAP_USD = 0.03;

async function buildUserPrompt(runId: string): Promise<string> {
  const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
  const hyps = await prisma.hypothesis.findMany({
    where: { runId },
    orderBy: { createdAt: "asc" },
    select: { id: true, title: true, summary: true, mechanism: true },
  });

  return [
    `Goal: ${run.normalizedGoal ?? run.researchGoal}`,
    "",
    "Hypotheses:",
    hyps
      .map(
        (h) =>
          `id=${h.id}\n  title: ${h.title}\n  summary: ${h.summary.slice(0, 240)}\n  mechanism: ${h.mechanism.slice(0, 240)}`,
      )
      .join("\n"),
    "",
    "Group hypotheses by mechanism / target / approach. Identify underexplored angles relative to the goal.",
    "",
    "Schema:",
    `{
  "clusters": [
    { "label": "short cluster label", "hypothesisIds": ["...", "..."] }
  ],
  "underexplored": ["angle 1", "angle 2"],
  "recommendMoreGeneration": true | false
}`,
    "Return ONLY the JSON object.",
  ].join("\n");
}

let totalCostUsd = 0;

async function testConfig(provider: ReturnType<typeof ModelRouter.for>, userPrompt: string, maxTokens: number) {
  console.log(`\n=== Testing maxTokens=${maxTokens} ===`);
  const t0 = Date.now();
  try {
    const result = await safeGenerateJSON({
      provider,
      schema: ProximitySchema,
      systemPrompt: SYSTEM,
      userPrompt,
      maxTokens,
      temperature: 0.2,
      maxRetries: 0, // single attempt — testing budget viability, not the repair loop
    });
    console.log(`  RESULT: PASS — ${result.data.clusters.length} clusters, ${result.attempts} attempt(s)`);
    console.log(
      `  latencyMs=${Date.now() - t0} promptTokens=${result.promptTokens} completionTokens=${result.completionTokens}`,
    );
    return { ok: true as const, promptTokens: result.promptTokens, completionTokens: result.completionTokens };
  } catch (err) {
    if (err instanceof SafeJsonError) {
      const d = err.diagnostics;
      console.log(`  RESULT: FAIL — ${d?.classification ?? "UNKNOWN"}`);
      console.log(
        `  finishReason=${d?.finishReason} completionTokens=${d?.completionTokens} maxTokens=${d?.maxTokens} wasEmpty=${d?.wasEmpty}`,
      );
      return { ok: false as const, promptTokens: undefined, completionTokens: d?.completionTokens };
    }
    console.log(`  RESULT: FAIL — non-schema error: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

// Configs 1 (1800) and 2 (4500) already ran in a prior invocation of this
// script — both FAIL, both real live results, not estimates:
//   1800: FAIL, finishReason=length, wasEmpty=true,  cost $0.0042
//   4500: FAIL, finishReason=length, wasEmpty=false, cost $0.0095
// Re-running them here would re-pay ~$0.0137 for already-known results.
// This invocation spends only on the one new config.
const PRIOR_RESULTS = {
  r1: { maxTokens: 1800, ok: false, wasEmpty: true, costUsd: 0.0042 },
  r2: { maxTokens: 4500, ok: false, wasEmpty: false, costUsd: 0.0095 },
};

async function main() {
  const provider = ModelRouter.for("hypothesisCritique");
  console.log(`provider=${provider.name} model=${provider.model}`);
  console.log(`prior (already spent, not re-run): 1800=FAIL ($0.0042), 4500=FAIL ($0.0095)`);
  totalCostUsd = PRIOR_RESULTS.r1.costUsd + PRIOR_RESULTS.r2.costUsd;

  const userPrompt = await buildUserPrompt(FROZEN_V1_RUN_ID);
  console.log(`userPrompt length: ${userPrompt.length} chars (frozen pilot v1 hypotheses, read-only)`);

  const projectedNext = 0.015; // conservative worst-case for a 7500-completion-token call
  if (totalCostUsd + projectedNext > HARD_COST_CAP_USD) {
    console.log(`\n[calibration] STOPPING before config 3 — projected cost would risk exceeding the $${HARD_COST_CAP_USD} cap.`);
    process.exit(1);
  }

  // Config 3: second (final, per the 2-larger-config ceiling) larger value.
  const r3 = await testConfig(provider, userPrompt, 7500);
  const cost3 = estimateLastCallCost(provider, r3);
  totalCostUsd += cost3;
  console.log(`  estCostUsd=${cost3.toFixed(4)} runningTotal=${totalCostUsd.toFixed(4)}`);

  console.log(`\n=== SUMMARY ===`);
  console.log(`1800: FAIL (prior run)`);
  console.log(`4500: FAIL (prior run)`);
  console.log(`7500: ${r3.ok ? "PASS" : "FAIL"}`);
  console.log(`Total calibration spend: $${totalCostUsd.toFixed(4)} (cap: $${HARD_COST_CAP_USD})`);

  if (!r3.ok) {
    console.log(
      `\n[calibration] STOP — this branch is exhausted (2-larger-config ceiling reached). Root cause needs classification, not another token bump.`,
    );
    process.exit(1);
  }
  process.exit(0);
}

// Cost isn't returned by safeGenerateJSON on failure (it throws before
// returning usage), so re-derive from the diagnostics' completionTokens plus
// a conservative fixed estimate for prompt tokens (observed pilot v1 range
// for this exact prompt shape: 907-961).
function estimateLastCallCost(
  provider: ReturnType<typeof ModelRouter.for>,
  r: { ok: boolean; completionTokens?: number },
): number {
  if (!provider.estimateCostUsd) return 0;
  const completionTokens = r.completionTokens ?? (r.ok ? 2000 : 1800);
  const promptTokens = 960;
  return provider.estimateCostUsd(promptTokens, completionTokens);
}

main().catch((e) => {
  console.error("[calibration] ERROR", e);
  process.exit(1);
});
