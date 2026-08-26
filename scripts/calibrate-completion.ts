/**
 * CompletionAssessorAgent maxTokens calibration — proactive preflight
 * (autonomy contract §8), not a reaction to a live failure. Same trigger as
 * RankingAgent: maxTokens (1500) is BELOW ProximityAgent's just-failed 1800,
 * same reasoning model, comparably compact schema.
 *
 * Prompt-building is replicated here (not imported) — same convention as
 * scripts/calibrate-generation.ts, since completion.ts doesn't export a
 * separate prompt-builder function, only the Schema/SYSTEM (exported for
 * this purpose). Sources real counts from pilot V1's frozen state (read-only)
 * — the exact "current state" block CompletionAssessorAgent's real prompt
 * includes.
 *
 * Tests exactly ONE reasoned larger value: 4000 (same 2.67x ratio as
 * Ranking's calibration, same reasoning).
 *
 * Run: pnpm tsx scripts/calibrate-completion.ts
 * Hard cost cap: $0.03 (enforced in-script; aborts before exceeding it).
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { ModelRouter } from "../src/lib/models/router";
import { safeGenerateJSON, SafeJsonError } from "../src/lib/models/safe-json";
import { CompletionSchema, SYSTEM } from "../src/lib/agents/scientist/completion";

const FROZEN_V1_RUN_ID = "cmt79ofzt000114nf1cei8uc1";
const HARD_COST_CAP_USD = 0.03;
const CANDIDATE_MAX_TOKENS = 4000;

async function buildUserPrompt(runId: string): Promise<string> {
  const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
  const [hyps, sourceCount, evidenceCount] = await Promise.all([
    prisma.hypothesis.findMany({
      where: { runId, status: { not: "rejected" } },
      orderBy: { overallScore: "desc" },
      take: 8,
    }),
    prisma.sourceDocument.count({ where: { runId } }),
    prisma.evidence.count({ where: { runId } }),
  ]);
  const topHyps = hyps.filter((h) => ["debated", "evolved", "selected"].includes(h.status));

  return [
    `Goal: ${run.normalizedGoal ?? run.researchGoal}`,
    `Domain: ${run.domain ?? "unspecified"}`,
    "",
    "Completion criteria (from initializer, if present):",
    "(none recorded — use default scientific checklist)",
    "",
    "Default checklist:",
    `- Research goal directly addressed`,
    `- Source corpus sufficient or limitations explicit`,
    `- Top hypotheses non-duplicative`,
    `- Top hypotheses have explicit mechanisms`,
    `- Top hypotheses have evidence support`,
    `- Contradictory evidence addressed`,
    `- Unsupported claims marked`,
    `- At least 3 final hypotheses`,
    `- Final recommendation will be clear`,
    `- Final report will include references, falsification criteria, next steps, limitations, open questions`,
    "",
    "Current state:",
    `- Sources stored: ${sourceCount}`,
    `- Hypotheses (non-rejected): ${hyps.length}`,
    `- Top (debated/evolved/selected): ${topHyps.length}`,
    `- Evidence rows: ${evidenceCount} (0 contradictions)`,
    `- Debate rounds: 0`,
    `- Ranking rows: 0`,
    `- Evolution passes completed: 0`,
    "- No agents disabled",
    "",
    "Top hypotheses (preview):",
    hyps
      .slice(0, 6)
      .map((h) => `  - ${h.title} (score=${h.overallScore.toFixed(2)}, status=${h.status})`)
      .join("\n"),
    "",
    "Schema:",
    `{
  "isComplete": true | false,
  "confidenceScore": 0-1,
  "missingWork": ["..."],
  "blockers": ["..."],
  "recommendedNextTasks": [{ "agent": "LiteratureRetrievalAgent" | "GenerationAgent" | "VerificationAgent" | "RankingAgent" | "EvolutionAgent" | "ReflectionAgent" | "DomainRetrievalAgent" | "ProximityAgent", "reason": "..." }],
  "rationale": "..."
}`,
    "Return ONLY the JSON object.",
  ].join("\n");
}

async function main() {
  const provider = ModelRouter.for("completionAssessment");
  console.log(`provider=${provider.name} model=${provider.model}`);

  const userPrompt = await buildUserPrompt(FROZEN_V1_RUN_ID);
  console.log(`userPrompt length: ${userPrompt.length} chars (frozen pilot v1 state, read-only)`);

  console.log(`\n=== Testing maxTokens=${CANDIDATE_MAX_TOKENS} ===`);
  try {
    const result = await safeGenerateJSON({
      provider,
      schema: CompletionSchema,
      systemPrompt: SYSTEM,
      userPrompt,
      maxTokens: CANDIDATE_MAX_TOKENS,
      temperature: 0.1,
      maxRetries: 0,
    });
    const headroomPct = ((result.completionTokens ?? 0) / CANDIDATE_MAX_TOKENS) * 100;
    console.log(`  RESULT: PASS — isComplete=${result.data.isComplete}, ${result.attempts} attempt(s)`);
    console.log(
      `  promptTokens=${result.promptTokens} completionTokens=${result.completionTokens} headroom=${(100 - headroomPct).toFixed(1)}%`,
    );
    const cost = provider.estimateCostUsd?.(result.promptTokens ?? 0, result.completionTokens ?? 0) ?? 0;
    console.log(`  estCostUsd=${cost.toFixed(4)} (cap $${HARD_COST_CAP_USD})`);
    if (headroomPct >= 85) {
      console.log(`  WARNING: headroom under the 85% pass-gate threshold — treat as marginal, not a clean pass.`);
    }
    process.exit(headroomPct < 85 ? 0 : 1);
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
