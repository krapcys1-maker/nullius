import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory } from "@/lib/agents/core/memory";
import type { AgentInvocation, AgentExecResult } from "./context";

const EvolveSchema = z.object({
  evolved: z.array(
    z.object({
      parentIds: z.array(z.string()).min(1),
      title: z.string().min(8),
      summary: z.string().min(20),
      mechanism: z.string().min(20),
      noveltyRationale: z.string().min(20),
      testability: z.string().min(20),
      proposedExperimentHighLevel: z.string().min(20),
      improvements: z.array(z.string()).min(1),
      riskLevel: z.enum(["low", "medium", "high"]).default("low"),
      scores: z.object({
        novelty: z.number().min(0).max(1),
        feasibility: z.number().min(0).max(1),
        impact: z.number().min(0).max(1),
        evidence: z.number().min(0).max(1),
        confidence: z.number().min(0).max(1),
      }),
    }),
  ).min(1),
});

type EvolutionDecline = "budget_exhausted" | "no_candidates" | "invalid_parent_ids";

export async function runEvolution(
  ctx: AgentInvocation,
): Promise<AgentExecResult<{ evolvedCount: number; ids: string[]; declinedReason?: EvolutionDecline; droppedForBadParents?: number }>> {
  // Both early returns below are correct completions, not malfunctions: the
  // run's own state left nothing eligible to evolve. verification.ts used to
  // read only `evolved.length === 0` after the fact and could not distinguish
  // this from an agent that tried and produced nothing — three consecutive
  // supervisor-triggered attempts (state does not change between them, so
  // every retry reaches the same branch) fingerprint identically and trip the
  // deterministic-failure circuit breaker (observed 2026-08-27, run
  // cmtb128rq…: EvolutionAgent, 3 consecutive, run ended at 8/26 steps). The
  // sentinel carries the reason through so verification can tell them apart.
  const remaining = await remainingBudget(ctx.run.id, ctx.run.maxHypotheses);
  if (remaining <= 0) {
    return {
      output: { evolvedCount: 0, ids: [], declinedReason: "budget_exhausted" },
      summary: "Hypothesis budget exhausted; cannot evolve new ones.",
    };
  }
  const top = await prisma.hypothesis.findMany({
    where: { runId: ctx.run.id, status: { in: ["debated", "clustered", "evolved", "selected"] } },
    orderBy: { overallScore: "desc" },
    take: 6,
  });
  if (top.length === 0) {
    return {
      output: { evolvedCount: 0, ids: [], declinedReason: "no_candidates" },
      summary: "No hypotheses available to evolve.",
    };
  }

  const provider = ModelRouter.for("hypothesisEvolution");
  const userPrompt = [
    `Goal: ${ctx.run.normalizedGoal ?? ctx.run.researchGoal}`,
    "",
    "Top-ranked hypotheses to evolve:",
    top
      .map(
        (h) =>
          `id=${h.id} score=${h.overallScore.toFixed(2)}\n  title: ${h.title}\n  summary: ${h.summary.slice(0, 360)}\n  mechanism: ${h.mechanism.slice(0, 360)}\n  testability: ${h.testability.slice(0, 240)}`,
      )
      .join("\n"),
    "",
    `Produce up to ${Math.min(4, remaining)} evolved hypotheses. Improve mechanism specificity, evidence grounding,`,
    `and testability. Combine complementary hypotheses where useful. Preserve parentIds.`,
    "Do not merely rephrase — every evolved hypothesis must be meaningfully improved.",
    "",
    "Schema:",
    `{
  "evolved": [
    {
      "parentIds": ["hypId1", "hypId2"],
      "title": "...",
      "summary": "...",
      "mechanism": "...",
      "noveltyRationale": "...",
      "testability": "...",
      "proposedExperimentHighLevel": "...",
      "improvements": ["what got better and why"],
      "riskLevel": "low" | "medium" | "high",
      "scores": { "novelty": 0-1, "feasibility": 0-1, "impact": 0-1, "evidence": 0-1, "confidence": 0-1 }
    }
  ]
}`,
    "Return ONLY the JSON object.",
  ].join("\n");

  const { data } = await runAgentJson({
    provider,
    schema: EvolveSchema,
    systemPrompt:
      "You are the ResearchOS EvolutionAgent. You refine and combine top hypotheses to be more specific, grounded, and testable.",
    userPrompt,
    // Not yet exercised by a real run — produces the same shape of large,
    // multi-field hypothesis output as GenerationAgent, which needed 8000
    // after calibration. Applying the same value as a precaution pending
    // real observed usage. See docs/postmortems/2026-08-24-pilot-v0-remediation.md.
    maxTokens: 8000,
    temperature: 0.4,
    signal: ctx.signal,
    runId: ctx.run.id,
    ctx: { runId: ctx.run.id, sessionId: ctx.session.id, taskId: ctx.task.id, agentName: "EvolutionAgent" },
  });

  const validIds = new Set(top.map((t) => t.id));
  const ids: string[] = [];
  // Counted, not merely skipped. A model that shortens or invents every parent
  // id loses its entire output here, and the run then reported "Evolution
  // produced no new hypotheses" — indistinguishable from an agent that tried
  // and produced nothing, deterministic-fingerprinted, and three of those open
  // the circuit. verification.ts has carried a branch for the
  // `invalid_parent_ids` sentinel since the decline union was written; nothing
  // ever set it, so the branch was unreachable and the real cause (a prompt
  // problem) stayed hidden behind a message about an agent doing nothing.
  let droppedForBadParents = 0;
  for (const e of data.evolved.slice(0, remaining)) {
    const parents = e.parentIds.filter((pid) => validIds.has(pid));
    if (parents.length === 0) {
      droppedForBadParents++;
      continue;
    }
    const overall =
      0.25 * e.scores.novelty +
      0.2 * e.scores.feasibility +
      0.25 * e.scores.impact +
      0.15 * e.scores.evidence +
      0.15 * e.scores.confidence;
    const row = await prisma.hypothesis.create({
      data: {
        runId: ctx.run.id,
        title: e.title.slice(0, 280),
        summary: e.summary,
        mechanism: e.mechanism,
        noveltyRationale: e.noveltyRationale,
        testability: e.testability,
        proposedExperimentHighLevel: e.proposedExperimentHighLevel,
        riskLevel: e.riskLevel,
        confidenceScore: e.scores.confidence,
        noveltyScore: e.scores.novelty,
        feasibilityScore: e.scores.feasibility,
        impactScore: e.scores.impact,
        evidenceScore: e.scores.evidence,
        overallScore: overall,
        status: "evolved",
        parentHypothesisIds: parents as unknown as object,
        createdByAgent: "EvolutionAgent",
      },
    });
    ids.push(row.id);
  }

  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "decision",
    title: `Evolved ${ids.length} hypotheses`,
    content: data.evolved
      .slice(0, 4)
      .map((e, i) => `${i + 1}. ${e.title}\n   improvements: ${e.improvements.join("; ")}`)
      .join("\n"),
    importanceScore: 0.75,
  });

  // Only when NOTHING survived and something was dropped. A pass that stored
  // even one hypothesis worked; a pass that stored none and dropped none had
  // an empty model response, which is a different failure and must keep
  // reporting itself as one.
  if (ids.length === 0 && droppedForBadParents > 0) {
    return {
      output: { evolvedCount: 0, ids: [], declinedReason: "invalid_parent_ids", droppedForBadParents },
      summary: `Produced ${droppedForBadParents} evolved hypotheses, every one citing parent ids absent from this run.`,
    };
  }

  return {
    output: { evolvedCount: ids.length, ids },
    summary: `Evolved ${ids.length} hypotheses with explicit improvements.`,
  };
}

async function remainingBudget(runId: string, max: number): Promise<number> {
  const c = await prisma.hypothesis.count({ where: { runId } });
  return Math.max(0, max - c);
}
