/**
 * RankingAgent maxTokens calibration — proactive preflight (autonomy contract
 * §8), not a reaction to a live failure. RankingAgent's maxTokens (1500) is
 * BELOW ProximityAgent's just-failed 1800, on the same reasoning model, with
 * a comparably compact schema (5 flat fields, no arrays-of-objects) — the
 * exact "extremely low maxTokens + reasoning model + structured output"
 * trigger for a cheap preflight check before risking it inside a full run.
 *
 * Skips re-confirming a smaller value fails (no direct live evidence for
 * 1500 specifically, but strong analogical evidence from Proximity, and
 * confirming a near-certain failure isn't worth a paid call under the
 * "$0 analysis first" / <$0.02-per-agent budget discipline).
 *
 * Config 1 (already run): 4000 — same 2.67x ratio Generation's 3000→8000
 *   calibration used. RESULT: technically PASS (valid JSON, winner=B) but
 *   completionTokens=3801/4000 = 95% usage, only 5% headroom — a genuine
 *   natural completion, not a truncation, but far too tight to trust across
 *   different hypothesis pairs. Does not clear the <85%-usage pass gate.
 * Config 2: 6000, reasoned directly from the observed 3801 real need (not a
 *   blind guess) — enough margin that ~3800 tokens would land at ~63-70%
 *   usage instead of 95%.
 *
 * Uses a frozen real hypothesis pair from pilot V1 (read-only) — the exact
 * shape RankingAgent's real debate prompt builds.
 *
 * Run: pnpm tsx scripts/calibrate-ranking.ts
 * Hard cost cap: $0.03 (enforced in-script; aborts before exceeding it).
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { ModelRouter } from "../src/lib/models/router";
import { safeGenerateJSON, SafeJsonError } from "../src/lib/models/safe-json";
import { JudgeSchema, JUDGE_SYSTEM, buildDebatePrompt } from "../src/lib/agents/scientist/ranking";
import type { AgentInvocation } from "../src/lib/agents/scientist/context";

const FROZEN_V1_RUN_ID = "cmt79ofzt000114nf1cei8uc1";
const HARD_COST_CAP_USD = 0.03;
const PRIOR_SPEND_USD = 0.008; // config 1 (4000), already paid — marginal pass, not re-run
const CANDIDATE_MAX_TOKENS = 6000;

async function main() {
  const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: FROZEN_V1_RUN_ID } });
  const [a, b] = await prisma.hypothesis.findMany({
    where: { runId: FROZEN_V1_RUN_ID },
    orderBy: { createdAt: "asc" },
    take: 2,
  });
  if (!a || !b) throw new Error("Frozen V1 run doesn't have 2 hypotheses to debate.");

  const provider = ModelRouter.for("debateJudge");
  console.log(`provider=${provider.name} model=${provider.model}`);

  const fakeCtx = { run } as unknown as AgentInvocation;
  const userPrompt = buildDebatePrompt(fakeCtx, a, b);
  console.log(`userPrompt length: ${userPrompt.length} chars (frozen pilot v1 hypothesis pair, read-only)`);
  console.log(`prior spend (config 1, maxTokens=4000, marginal pass, not re-run): $${PRIOR_SPEND_USD.toFixed(4)}`);

  const projectedNext = 0.013; // conservative worst-case for a 6000-completion-token call
  if (PRIOR_SPEND_USD + projectedNext > HARD_COST_CAP_USD) {
    console.log(`\n[calibration] STOPPING — projected cost would risk exceeding the $${HARD_COST_CAP_USD} cap.`);
    process.exit(1);
  }

  console.log(`\n=== Testing maxTokens=${CANDIDATE_MAX_TOKENS} ===`);
  try {
    const result = await safeGenerateJSON({
      provider,
      schema: JudgeSchema,
      systemPrompt: JUDGE_SYSTEM,
      userPrompt,
      maxTokens: CANDIDATE_MAX_TOKENS,
      temperature: 0.3,
      maxRetries: 0,
    });
    const usagePct = ((result.completionTokens ?? 0) / CANDIDATE_MAX_TOKENS) * 100;
    console.log(`  RESULT: PASS — winner=${result.data.winner}, ${result.attempts} attempt(s)`);
    console.log(
      `  promptTokens=${result.promptTokens} completionTokens=${result.completionTokens} usage=${usagePct.toFixed(1)}% headroom=${(100 - usagePct).toFixed(1)}%`,
    );
    const cost = provider.estimateCostUsd?.(result.promptTokens ?? 0, result.completionTokens ?? 0) ?? 0;
    console.log(`  estCostUsd=${cost.toFixed(4)} runningTotal=${(PRIOR_SPEND_USD + cost).toFixed(4)} (cap $${HARD_COST_CAP_USD})`);
    if (usagePct >= 85) {
      console.log(`  WARNING: usage at/above the 85% pass-gate threshold — treat as marginal, not a clean pass.`);
    }
    process.exit(usagePct < 85 ? 0 : 1);
  } catch (err) {
    if (err instanceof SafeJsonError) {
      const d = err.diagnostics;
      console.log(`  RESULT: FAIL — ${d?.classification ?? "UNKNOWN"}`);
      console.log(`  finishReason=${d?.finishReason} completionTokens=${d?.completionTokens} wasEmpty=${d?.wasEmpty}`);
      process.exit(1);
    }
    throw err;
  }
}

main().catch((e) => {
  console.error("[calibration] ERROR", e);
  process.exit(1);
});
