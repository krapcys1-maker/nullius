import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory } from "@/lib/agents/core/memory";
import type { AgentInvocation, AgentExecResult } from "./context";

const CritiqueSchema = z.object({
  critiques: z
    .array(
      z.object({
        hypothesisId: z.string(),
        strengths: z.array(z.string()).default([]),
        weaknesses: z.array(z.string()).default([]),
        logicalGaps: z.array(z.string()).default([]),
        unsupportedAssumptions: z.array(z.string()).default([]),
        scores: z.object({
          novelty: z.number().min(0).max(1),
          feasibility: z.number().min(0).max(1),
          impact: z.number().min(0).max(1),
          evidence: z.number().min(0).max(1),
          confidence: z.number().min(0).max(1),
        }),
        recommendation: z.enum(["keep", "revise", "reject", "needs_more_evidence"]),
      }),
    )
    .min(1),
  retrievalNeeded: z.array(z.string()).optional().default([]),
});

/**
 * Why this critique pass legitimately produced nothing.
 *
 * Same contract as GenerationAgent/RankingAgent/EvolutionAgent (see
 * src/lib/agents/core/verification.ts): only an explicit sentinel makes a
 * zero-result pass verifiable as a success, and a bare zero must still fail.
 *
 * `no_eligible_hypotheses` is deliberately narrower than "no hypotheses": it
 * means the run HAS hypotheses but every one has already moved past the
 * critique-eligible statuses (a previous pass rejected them all, or ranking
 * moved them to `debated`). A run holding no hypotheses at all is not a
 * decline — it is Generation having failed upstream — and gets no sentinel, so
 * the verifier keeps failing it.
 */
export type ReflectionDecline = "no_eligible_hypotheses" | "invalid_hypothesis_ids";

export async function runReflection(
  ctx: AgentInvocation,
): Promise<
  AgentExecResult<{ critiqued: number; revisions: number; declinedReason?: ReflectionDecline }>
> {
  const hyps = await prisma.hypothesis.findMany({
    where: { runId: ctx.run.id, status: { in: ["generated", "clustered", "evolved"] } },
    take: 30,
    orderBy: { overallScore: "desc" },
  });
  if (hyps.length === 0) {
    // This early return used to carry no sentinel at all, and the
    // ReflectionAgent verifier counted hypotheses RUN-WIDE across a status
    // allowlist that includes `rejected`, `debated` and `selected`. So a
    // second reflection pass over a run whose hypotheses had all been rejected
    // found nothing to critique, made no model call, returned zeros — and
    // verified as plain "ok" on the strength of rows an earlier pass had
    // written. The supervisor recorded another completed reflection pass and
    // the run went on believing its hypotheses had been critiqued twice.
    const totalHypotheses = await prisma.hypothesis.count({ where: { runId: ctx.run.id } });
    return {
      output: {
        critiqued: 0,
        revisions: 0,
        declinedReason: totalHypotheses > 0 ? "no_eligible_hypotheses" : undefined,
      },
      summary:
        totalHypotheses > 0
          ? `No hypotheses eligible for critique: all ${totalHypotheses} have already moved past generated/clustered/evolved.`
          : "No hypotheses to reflect on.",
    };
  }

  const provider = ModelRouter.for("hypothesisCritique");
  const sources = await prisma.sourceDocument.findMany({
    where: { runId: ctx.run.id },
    take: 8,
    orderBy: { createdAt: "desc" },
    select: { id: true, title: true, abstract: true, year: true, doi: true, pmid: true, sourceType: true },
  });

  const userPrompt = [
    `Goal: ${ctx.run.normalizedGoal ?? ctx.run.researchGoal}`,
    "",
    "Hypotheses to critique:",
    hyps
      .map(
        (h) =>
          `id=${h.id} risk=${h.riskLevel} score=${h.overallScore.toFixed(2)}\n  title: ${h.title}\n  summary: ${h.summary.slice(0, 360)}\n  mechanism: ${h.mechanism.slice(0, 360)}`,
      )
      .join("\n"),
    "",
    `Source corpus excerpts (${sources.length}):`,
    sources
      .map(
        (s, i) =>
          `[S${i + 1}] (${s.sourceType}) ${s.title}\n  ${(s.abstract ?? "").slice(0, 600)}`,
      )
      .join("\n"),
    "",
    "Schema:",
    `{
  "critiques": [
    {
      "hypothesisId": "...",
      "strengths": ["..."],
      "weaknesses": ["..."],
      "logicalGaps": ["..."],
      "unsupportedAssumptions": ["..."],
      "scores": { "novelty": 0-1, "feasibility": 0-1, "impact": 0-1, "evidence": 0-1, "confidence": 0-1 },
      "recommendation": "keep" | "revise" | "reject" | "needs_more_evidence"
    }
  ],
  "retrievalNeeded": ["topics that would improve evidence"]
}`,
    "Return ONLY the JSON object.",
  ].join("\n");

  const { data } = await runAgentJson({
    provider,
    schema: CritiqueSchema,
    systemPrompt: "You are the ResearchOS ReflectionAgent. Critique each hypothesis rigorously and update scores.",
    userPrompt,
    // Not yet exercised by a real run (pilot v0 never reached Reflection —
    // Generation failed first), but this produces the same shape of large,
    // multi-field structured output that needed 8000 for GenerationAgent
    // after calibration. Applying the same value as a precaution pending
    // real observed usage. See docs/postmortems/2026-08-24-pilot-v0-remediation.md.
    maxTokens: 8000,
    temperature: 0.2,
    signal: ctx.signal,
    runId: ctx.run.id,
    ctx: { runId: ctx.run.id, sessionId: ctx.session.id, taskId: ctx.task.id, agentName: "ReflectionAgent" },
  });

  let revisions = 0;
  const validIds = new Set(hyps.map((h) => h.id));
  for (const c of data.critiques) {
    if (!validIds.has(c.hypothesisId)) continue;
    const overall = combinedScore(c.scores);
    await prisma.hypothesis.update({
      where: { id: c.hypothesisId },
      data: {
        noveltyScore: c.scores.novelty,
        feasibilityScore: c.scores.feasibility,
        impactScore: c.scores.impact,
        evidenceScore: c.scores.evidence,
        confidenceScore: c.scores.confidence,
        overallScore: overall,
        status: c.recommendation === "reject" ? "rejected" : "clustered",
      },
    });
    revisions++;
  }

  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "critique_summary",
    title: `Critiqued ${data.critiques.length} hypotheses`,
    content: data.critiques
      .slice(0, 8)
      .map((c) => `- ${c.hypothesisId.slice(0, 8)}: ${c.recommendation} (impact=${c.scores.impact.toFixed(2)}, evidence=${c.scores.evidence.toFixed(2)})`)
      .join("\n"),
    payload: { retrievalNeeded: data.retrievalNeeded },
    importanceScore: 0.7,
  });

  const recommendations =
    data.retrievalNeeded.length > 0
      ? [
          {
            kind: "phase" as const,
            target: "literature_retrieval",
            rationale: `Reflection requested more evidence on: ${data.retrievalNeeded.slice(0, 3).join("; ")}`,
            fromAgent: "ReflectionAgent",
            // The topics themselves, not just prose: these become real queries
            // in the next retrieval pass. Previously they existed only inside
            // the rationale string and were never searched.
            queries: data.retrievalNeeded.slice(0, 6),
          },
        ]
      : [];

  // `critiqued` counts what the MODEL claimed; `revisions` counts what was
  // durably written. They come apart when every returned hypothesisId is
  // absent from this run — the `validIds` guard above then skips every
  // critique and not one score is updated. That pass reported
  // `critiqued: 4, revisions: 0` and verified as "ok", because the verifier
  // re-derived success from run-wide hypothesis statuses that predate the
  // task. Same shape EvolutionAgent already names `invalid_parent_ids`: the
  // agent did produce output, none of it could be applied, and that must not
  // masquerade either as work done or as an agent that did nothing.
  const declinedReason: ReflectionDecline | undefined =
    revisions === 0 && data.critiques.length > 0 ? "invalid_hypothesis_ids" : undefined;

  return {
    output: { critiqued: data.critiques.length, revisions, declinedReason },
    summary: `Critiqued ${data.critiques.length} hypotheses; updated ${revisions}.`,
    recommendations,
  };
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
