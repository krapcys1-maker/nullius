import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory, buildContextBlock } from "@/lib/agents/core/memory";
import { emitEvent } from "@/lib/agents/core/events";
import { loadPriorKnowledge, renderPriorKnowledgeBrief } from "@/lib/campaign/prior-knowledge";
import { getPriorMemoryContext } from "@/lib/research-memory/pipeline-bridge";
import type { AgentInvocation, AgentExecResult } from "./context";

const HypothesisSchema = z.object({
  title: z.string().min(8).max(280),
  summary: z.string().min(30),
  mechanism: z.string().min(30),
  noveltyRationale: z.string().min(20),
  testability: z.string().min(20),
  proposedExperimentHighLevel: z.string().min(20),
  evidenceNeeded: z.array(z.string()).default([]),
  riskLevel: z.enum(["low", "medium", "high"]).default("low"),
  initialScores: z
    .object({
      novelty: z.number().min(0).max(1).default(0.5),
      feasibility: z.number().min(0).max(1).default(0.5),
      impact: z.number().min(0).max(1).default(0.5),
      evidence: z.number().min(0).max(1).default(0.3),
      confidence: z.number().min(0).max(1).default(0.5),
    })
    .default({ novelty: 0.5, feasibility: 0.5, impact: 0.5, evidence: 0.3, confidence: 0.5 }),
});

// Exported (no behavior change) so scripts/calibrate-generation.ts can
// exercise the exact real schema/prompt without duplicating them.
export const GenerationSchema = z.object({
  hypotheses: z.array(HypothesisSchema).min(3).max(8),
});

type _GenerationOutput = z.infer<typeof GenerationSchema>;

/**
 * A correct completion that could not produce three hypotheses, because the
 * run's own hypothesis budget did not have room for three.
 *
 * The GenerationAgent verifier fails any pass storing fewer than 3, which is
 * right when the model underdelivered and wrong when the budget was the
 * constraint. Without a sentinel the two are indistinguishable after the fact
 * — the same shape of defect RankingAgent and EvolutionAgent already carry
 * sentinels for.
 */
export type GenerationDecline = "budget_exhausted" | "budget_headroom";

/** Below this the schema's own floor cannot be satisfied by a stored result. */
const MIN_HYPOTHESES_PER_PASS = 3;

export async function runGeneration(
  ctx: AgentInvocation,
): Promise<AgentExecResult<{ created: number; ids: string[]; declinedReason?: GenerationDecline }>> {
  const remaining = await remainingHypothesisBudget(ctx.run.id, ctx.run.maxHypotheses);
  if (remaining <= 0) {
    // Zero room is a correct completion, and it was reported as a bare
    // `created: 0` — which the verifier reads as "produced only 0 hypotheses;
    // minimum 3 expected", a deterministic failure on an agent that did
    // exactly the right thing.
    return {
      output: { created: 0, ids: [], declinedReason: "budget_exhausted" },
      summary: `Hypothesis budget exhausted (${ctx.run.maxHypotheses}).`,
    };
  }

  const provider = ModelRouter.for("hypothesisGeneration");
  const sources = await prisma.sourceDocument.findMany({
    where: { runId: ctx.run.id },
    take: 20,
    orderBy: { createdAt: "desc" },
  });
  const memoryBlock = await buildContextBlock(ctx.run.id, 4000);
  // Reserved, dedicated slot (memory-integration fix A) — read directly
  // from ResearchRunMemoryContext, never through buildContextBlock's
  // shared budget above, which is exactly what silently dropped prior
  // memory in pilot V2 (objective/plan/completion-criteria always won the
  // budget first). Its own token budget was already applied when this was
  // cached (RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET), so it's injected as-is.
  const priorMemoryContext = await getPriorMemoryContext(ctx.run.id);
  const existing = await prisma.hypothesis.findMany({
    where: { runId: ctx.run.id },
    select: { title: true, summary: true },
    take: 20,
  });

  // What the tester has already settled, and what it still wants answered.
  // Without this the generator re-proposes designs that are already refuted
  // and cannot tell that it has landed on an explicitly-reopened question —
  // validation run #3 did both. Names of systems/repositories are stripped by
  // renderPriorKnowledgeBrief so this cannot leak a search target.
  const priorBrief = renderPriorKnowledgeBrief(loadPriorKnowledge());

  const userPrompt = [
    `Research goal: ${ctx.run.normalizedGoal ?? ctx.run.researchGoal}`,
    `Domain: ${ctx.run.domain ?? "unspecified"}`,
    `Constraints: ${JSON.stringify(ctx.run.constraints ?? {})}`,
    "",
    "Durable context (memory):",
    memoryBlock || "(empty)",
    "",
    ...(priorBrief
      ? [
          "WHAT THE TESTER HAS ALREADY ESTABLISHED (read this before proposing):",
          priorBrief,
          "",
          "A settled entry closes ONLY the design it names in do-not-retry. Where a REOPEN PATH is",
          "given, that variant is explicitly NOT excluded — proposing it is legitimate and valuable,",
          "but you must say which reopen path you are taking and how your design differs from the one",
          "that failed. Targeting an OPEN question above is worth more than a novel-but-unasked idea.",
          "",
        ]
      : []),
    `Source corpus (${sources.length} of ${await prisma.sourceDocument.count({
      where: { runId: ctx.run.id },
    })} total):`,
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
    priorMemoryContext ?? "",
    "",
    existing.length > 0
      ? `Existing hypotheses to AVOID duplicating:\n${existing.map((e, i) => `  ${i + 1}. ${e.title}`).join("\n")}\n`
      : "",
    // Clamped, because near the budget edge this read "Produce between 3 and
    // 1 new, distinct hypotheses" — an instruction with no satisfying answer.
    // The schema enforces .min(3) regardless, so the model returned 3, the
    // slice below stored 1, and the verifier failed the pass with "produced
    // only 1; minimum 3 expected": a budget-respecting pass recorded as a
    // deterministic failure, after a call that had already been paid for.
    `Produce between ${Math.min(MIN_HYPOTHESES_PER_PASS, remaining)} and ${Math.min(8, remaining)} new, distinct hypotheses.`,
    remaining < MIN_HYPOTHESES_PER_PASS
      ? `Only ${remaining} more hypothes${remaining === 1 ? "is" : "es"} can be stored for this run, so put the strongest first — anything beyond that is discarded.`
      : "",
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

  const { data } = await runAgentJson({
    provider,
    schema: GenerationSchema,
    systemPrompt: SYSTEM,
    userPrompt,
    // Calibrated 2026-08-24 against pilot v0's frozen sources: 3000 failed
    // 36/36 times in the wild (100% truncated by deepseek-v4-pro's reasoning
    // overhead before any visible JSON), 8000 passed with 42% headroom to
    // spare (4612/8000 completion tokens). See docs/postmortems/2026-08-24-pilot-v0-remediation.md.
    maxTokens: 8000,
    temperature: 0.6,
    signal: ctx.signal,
    runId: ctx.run.id,
    ctx: { runId: ctx.run.id, sessionId: ctx.session.id, taskId: ctx.task.id, agentName: "GenerationAgent" },
  });

  const created: string[] = [];
  for (const h of data.hypotheses.slice(0, remaining)) {
    const row = await prisma.hypothesis.create({
      data: {
        runId: ctx.run.id,
        title: h.title.slice(0, 280),
        summary: h.summary,
        mechanism: h.mechanism,
        noveltyRationale: h.noveltyRationale,
        testability: h.testability,
        proposedExperimentHighLevel: h.proposedExperimentHighLevel,
        riskLevel: h.riskLevel,
        confidenceScore: h.initialScores.confidence,
        noveltyScore: h.initialScores.novelty,
        feasibilityScore: h.initialScores.feasibility,
        impactScore: h.initialScores.impact,
        evidenceScore: h.initialScores.evidence,
        overallScore: combinedScore(h.initialScores),
        status: "generated",
        createdByAgent: "GenerationAgent",
      },
    });
    created.push(row.id);
    await emitEvent({
      runId: ctx.run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "GenerationAgent",
      eventType: "hypothesis_created",
      title: `New hypothesis: ${h.title}`,
      message: h.summary,
      payload: { hypothesisId: row.id, overallScore: row.overallScore },
    });
  }

  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "hypothesis_summary",
    title: `Generated ${created.length} hypotheses`,
    content: data.hypotheses
      .slice(0, 6)
      .map((h, i) => `${i + 1}. ${h.title} — ${h.summary}`)
      .join("\n"),
    importanceScore: 0.7,
  });

  // Only when the BUDGET is what held the count down. A pass with room for
  // three that stored fewer than three underdelivered, and must keep failing:
  // the sentinel says "the run's own ceiling stopped me", never "I could not
  // manage it".
  // Only when the BUDGET is what held the count down. A pass with room for
  // three that stored fewer than three underdelivered, and must keep failing:
  // the sentinel says "the run's own ceiling stopped me", never "I could not
  // manage it".
  if (created.length < MIN_HYPOTHESES_PER_PASS && remaining < MIN_HYPOTHESES_PER_PASS) {
    return {
      output: { created: created.length, ids: created, declinedReason: "budget_headroom" },
      summary: `Generated ${created.length} new hypotheses; only ${remaining} fitted within maxHypotheses=${ctx.run.maxHypotheses}.`,
    };
  }

  return {
    output: { created: created.length, ids: created },
    summary: `Generated ${created.length} new hypotheses.`,
  };
}

async function remainingHypothesisBudget(runId: string, max: number): Promise<number> {
  const existing = await prisma.hypothesis.count({ where: { runId } });
  return Math.max(0, max - existing);
}

function combinedScore(s: {
  novelty: number;
  feasibility: number;
  impact: number;
  evidence: number;
  confidence: number;
}): number {
  return (
    0.25 * s.novelty + 0.2 * s.feasibility + 0.25 * s.impact + 0.15 * s.evidence + 0.15 * s.confidence
  );
}

export const SYSTEM = `You are the ResearchOS GenerationAgent. You generate diverse, mechanism-grounded, testable
research hypotheses that address the user's goal.

Rules:
- Each hypothesis must have a specific mechanism, not a vague speculation.
- Each hypothesis must be in-principle falsifiable.
- Cite (in narrative form) which source corpus items inspired the idea by referring to "[S1]" etc.
- Stay at the research-strategy / high-level-experiment level rather than detailed protocols.
- Avoid duplicating existing hypotheses.

Return strict JSON.`;
