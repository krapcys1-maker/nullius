/**
 * GenerationAgent maxTokens calibration — pilot v0 remediation, item #5.
 *
 * Replicates GenerationAgent's real prompt/schema (imported, not duplicated)
 * against the FROZEN pilot v0 source set, read-only — no new retrieval, no
 * writes to that run (no Hypothesis rows created, no memory written, no
 * ModelCall logged against it). Tests exactly two maxTokens configs:
 *   1) 3000  — the value that failed 36/36 times in pilot v0 (confirmatory).
 *   2) 8000  — one reasoned larger value (~2.67x), not a sweep.
 * Uses maxRetries: 0 (single attempt each) to keep spend minimal — this is
 * about whether the token budget itself is viable, not exercising the
 * repair-retry loop.
 *
 * Run: pnpm tsx scripts/calibrate-generation.ts
 * Hard cost cap: $0.03 (enforced in-script; aborts before exceeding it).
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { ModelRouter } from "../src/lib/models/router";
import { safeGenerateJSON, SafeJsonError } from "../src/lib/models/safe-json";
import { buildContextBlock } from "../src/lib/agents/core/memory";
import { GenerationSchema, SYSTEM } from "../src/lib/agents/scientist/generation";

const FROZEN_V0_RUN_ID = "cmt73vzp60003ty022g9vrdtf";
const HARD_COST_CAP_USD = 0.03;

async function buildUserPrompt(runId: string): Promise<string> {
  const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
  const sources = await prisma.sourceDocument.findMany({
    where: { runId },
    take: 20,
    orderBy: { createdAt: "desc" },
  });
  const memoryBlock = await buildContextBlock(runId, 4000);
  // Pilot v0 never created any Hypothesis rows, so "existing" is empty —
  // matches what GenerationAgent actually saw on every one of its 36 calls.
  const existing: { title: string }[] = [];
  const remaining = run.maxHypotheses; // no hypotheses created yet

  return [
    `Research goal: ${run.normalizedGoal ?? run.researchGoal}`,
    `Domain: ${run.domain ?? "unspecified"}`,
    `Constraints: ${JSON.stringify(run.constraints ?? {})}`,
    "",
    "Durable context (memory):",
    memoryBlock || "(empty)",
    "",
    `Source corpus (${sources.length} of ${await prisma.sourceDocument.count({ where: { runId } })} total):`,
    sources
      .slice(0, 12)
      .map(
        (s, i) =>
          `[S${i + 1}] (${s.sourceType}) ${s.title}${s.year ? ` (${s.year})` : ""}${
            s.doi ? ` doi:${s.doi}` : ""
          }${s.pmid ? ` pmid:${s.pmid}` : ""}\n  abstract: ${(s.abstract ?? "").slice(0, 800)}`,
      )
      .join("\n"),
    "",
    existing.length > 0
      ? `Existing hypotheses to AVOID duplicating:\n${existing.map((e, i) => `  ${i + 1}. ${e.title}`).join("\n")}\n`
      : "",
    `Produce between 3 and ${Math.min(8, remaining)} new, distinct hypotheses.`,
    "",
    "Schema:",
    `{
  "hypotheses": [
    {
      "title": "concise hypothesis title",
      "summary": "1-2 sentence summary",
      "mechanism": "molecular / cellular / systems-level mechanism explanation",
      "noveltyRationale": "why this is non-obvious vs. existing literature",
      "testability": "how this could be falsified in principle, high level",
      "proposedExperimentHighLevel": "research direction or category of experiment (NOT a protocol)",
      "evidenceNeeded": ["data type 1", "data type 2"],
      "riskLevel": "low" | "medium" | "high",
      "initialScores": { "novelty": 0-1, "feasibility": 0-1, "impact": 0-1, "evidence": 0-1, "confidence": 0-1 }
    }
  ]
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
      schema: GenerationSchema,
      systemPrompt: SYSTEM,
      userPrompt,
      maxTokens,
      temperature: 0.6,
      maxRetries: 0, // single attempt — testing budget viability, not the repair loop
    });
    console.log(`  RESULT: PASS — ${result.data.hypotheses.length} valid hypotheses, ${result.attempts} attempt(s)`);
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

async function main() {
  const provider = ModelRouter.for("hypothesisGeneration");
  console.log(`provider=${provider.name} model=${provider.model}`);

  const userPrompt = await buildUserPrompt(FROZEN_V0_RUN_ID);
  console.log(`userPrompt length: ${userPrompt.length} chars (frozen pilot v0 sources, read-only)`);

  // Config 1: reproduce the pilot v0 failure under identical conditions.
  const before1 = totalCostUsd;
  const r1 = await testConfig(provider, userPrompt, 3000);
  const cost1 = estimateLastCallCost(provider, r1);
  totalCostUsd += cost1;
  console.log(`  estCostUsd=${cost1.toFixed(4)} runningTotal=${totalCostUsd.toFixed(4)}`);

  if (totalCostUsd + 0.02 > HARD_COST_CAP_USD) {
    console.log(`\n[calibration] STOPPING — projected next call would risk exceeding the $${HARD_COST_CAP_USD} cap.`);
    process.exit(1);
  }

  // Config 2: one reasoned larger value (~2.67x), not a sweep.
  const r2 = await testConfig(provider, userPrompt, 8000);
  const cost2 = estimateLastCallCost(provider, r2);
  totalCostUsd += cost2;
  console.log(`  estCostUsd=${cost2.toFixed(4)} runningTotal=${totalCostUsd.toFixed(4)}`);

  console.log(`\n=== SUMMARY ===`);
  console.log(`3000: ${r1.ok ? "PASS" : "FAIL"}`);
  console.log(`8000: ${r2.ok ? "PASS" : "FAIL"}`);
  console.log(`Total calibration spend: $${totalCostUsd.toFixed(4)} (cap: $${HARD_COST_CAP_USD})`);

  if (!r1.ok && !r2.ok) {
    console.log(`\n[calibration] STOP — neither config produced valid JSON. Do not proceed to Pilot V1.`);
    process.exit(1);
  }
  process.exit(0);
}

// Cost isn't returned by safeGenerateJSON on failure (it throws before
// returning usage), so re-derive from the diagnostics' completionTokens plus
// a conservative fixed estimate for prompt tokens (same prompt every call).
function estimateLastCallCost(
  provider: ReturnType<typeof ModelRouter.for>,
  r: { ok: boolean; completionTokens?: number },
): number {
  if (!provider.estimateCostUsd) return 0;
  const completionTokens = r.completionTokens ?? (r.ok ? 3500 : 3000); // rough fallback
  const promptTokens = 3400; // observed pilot v0 range for this exact prompt shape
  return provider.estimateCostUsd(promptTokens, completionTokens);
}

main().catch((e) => {
  console.error("[calibration] ERROR", e);
  process.exit(1);
});
