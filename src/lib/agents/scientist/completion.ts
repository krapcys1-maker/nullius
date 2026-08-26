import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory } from "@/lib/agents/core/memory";
import { emitEvent } from "@/lib/agents/core/events";
import { isProcessWork } from "@/lib/agents/core/mechanism-terms";
import type { AgentInvocation, AgentExecResult } from "./context";

// Exported for scripts/calibrate-completion.ts — same reuse pattern as
// generation.ts's GenerationSchema/SYSTEM. No behavior change.
export const CompletionSchema = z.object({
  isComplete: z.boolean(),
  confidenceScore: z.number().min(0).max(1),
  missingWork: z.array(z.string()).default([]),
  blockers: z.array(z.string()).default([]),
  recommendedNextTasks: z
    .array(
      z.object({
        agent: z.string(),
        reason: z.string(),
      }),
    )
    .default([]),
  rationale: z.string().min(10),
});

export type CompletionOutput = z.infer<typeof CompletionSchema>;

export const SYSTEM =
  "You are the ResearchOS CompletionAssessorAgent. You decide whether the research run satisfies its goal AND its checklist.";

/**
 * CompletionAssessorAgent
 *
 * Returns strict JSON with isComplete + confidence + missing-work + next-tasks.
 * The supervisor gates final-report production on isComplete=true plus the
 * deterministic checklist enforced here (min 3 hypotheses, evidence coverage,
 * contradictions addressed).
 */
export async function runCompletionAssessment(
  ctx: AgentInvocation,
): Promise<AgentExecResult<CompletionOutput>> {
  const disabledAgents = new Set<string>(((ctx.run as unknown as { disabledAgents?: string[] }).disabledAgents) ?? []);
  const [
    hyps,
    topHyps,
    evidenceCount,
    contradictionsCount,
    rankingCount,
    sourceCount,
    completionCriteriaMemory,
    evolutionCount,
    debateCount,
  ] = await Promise.all([
    prisma.hypothesis.findMany({
      where: { runId: ctx.run.id, status: { not: "rejected" } },
      orderBy: { overallScore: "desc" },
      take: 8,
    }),
    prisma.hypothesis.findMany({
      where: { runId: ctx.run.id, status: { in: ["debated", "evolved", "selected"] } },
      orderBy: { overallScore: "desc" },
      take: 5,
    }),
    prisma.evidence.count({ where: { runId: ctx.run.id } }),
    prisma.evidence.count({ where: { runId: ctx.run.id, supportType: "contradicts" } }),
    prisma.ranking.count({ where: { runId: ctx.run.id } }),
    prisma.sourceDocument.count({ where: { runId: ctx.run.id } }),
    prisma.agentMemory.findFirst({
      where: { runId: ctx.run.id, memoryType: "decision", title: "Completion criteria" },
    }),
    prisma.agentTask.count({
      where: { runId: ctx.run.id, agentName: "EvolutionAgent", status: "completed" },
    }),
    prisma.debateRound.count({ where: { runId: ctx.run.id } }),
  ]);

  // Hard deterministic floor: even if the model says complete, we override on these.
  // We weaken floors for agents the user has disabled (e.g. skipping Evolution).
  const deterministicBlockers: string[] = [];
  if (hyps.length < 3) deterministicBlockers.push(`Only ${hyps.length} candidate hypotheses; need >= 3.`);
  if (topHyps.length === 0 && !disabledAgents.has("RankingAgent") && !disabledAgents.has("EvolutionAgent"))
    deterministicBlockers.push("No hypotheses have reached debated/evolved/selected status.");
  if (evidenceCount === 0 && sourceCount > 0 && !disabledAgents.has("VerificationAgent"))
    deterministicBlockers.push("No evidence rows linking hypotheses to sources.");
  if (rankingCount === 0 && !disabledAgents.has("RankingAgent")) deterministicBlockers.push("No ranking rows.");
  if (evolutionCount === 0 && !disabledAgents.has("EvolutionAgent"))
    deterministicBlockers.push("No evolution pass completed.");

  const provider = ModelRouter.for("completionAssessment");
  const userPrompt = [
    `Goal: ${ctx.run.normalizedGoal ?? ctx.run.researchGoal}`,
    `Domain: ${ctx.run.domain ?? "unspecified"}`,
    "",
    "Completion criteria (from initializer, if present):",
    completionCriteriaMemory?.content ?? "(none recorded — use default scientific checklist)",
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
    `- Evidence rows: ${evidenceCount} (${contradictionsCount} contradictions)`,
    `- Debate rounds: ${debateCount}`,
    `- Ranking rows: ${rankingCount}`,
    `- Evolution passes completed: ${evolutionCount}`,
    disabledAgents.size > 0
      ? `- Disabled agents (user opted to skip): ${Array.from(disabledAgents).join(", ")}`
      : "- No agents disabled",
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

  const { data } = await runAgentJson({
    provider,
    schema: CompletionSchema,
    systemPrompt: SYSTEM,
    userPrompt,
    // Calibrated 2026-08-24 (proactive preflight, autonomy contract §8):
    // 1500 was below ProximityAgent's just-failed 1800 on the same
    // reasoning model. 4000 passed cleanly on the first try: 1023/4000
    // (26% usage, 74% headroom).
    maxTokens: 4000,
    temperature: 0.1,
    signal: ctx.signal,
    runId: ctx.run.id,
    ctx: { runId: ctx.run.id, sessionId: ctx.session.id, taskId: ctx.task.id, agentName: "CompletionAssessorAgent" },
  });

  // Deterministic override
  let isComplete = data.isComplete;
  const blockers = [...new Set([...(data.blockers ?? []), ...deterministicBlockers])];
  if (deterministicBlockers.length > 0) isComplete = false;

  const finalData: CompletionOutput = {
    ...data,
    isComplete,
    blockers,
  };

  await prisma.completionAssessment.create({
    data: {
      runId: ctx.run.id,
      sessionId: ctx.session.id,
      isComplete: finalData.isComplete,
      confidenceScore: finalData.confidenceScore,
      missingWork: finalData.missingWork as unknown as object,
      blockers: finalData.blockers as unknown as object,
      recommendedNextTasks: finalData.recommendedNextTasks as unknown as object,
      rationale: finalData.rationale.slice(0, 4000),
    },
  });
  await prisma.researchRun.update({
    where: { id: ctx.run.id },
    data: { completionConfidence: finalData.confidenceScore },
  });

  await emitEvent({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    taskId: ctx.task.id,
    agentName: "CompletionAssessorAgent",
    eventType: "completion_assessed",
    title: finalData.isComplete ? "Completion: PASSED" : "Completion: incomplete",
    message: finalData.rationale.slice(0, 400),
    payload: finalData,
  });

  if (!finalData.isComplete) {
    await writeMemory({
      runId: ctx.run.id,
      sessionId: ctx.session.id,
      memoryType: "blocker",
      title: "Completion blockers",
      content: blockers.join("\n") || "(see assessor recommendations)",
      payload: { blockers, recommendedNextTasks: finalData.recommendedNextTasks },
      importanceScore: 0.8,
    });
  }

  // The assessor's "what is still missing" is the most direct statement a run
  // ever makes about its own knowledge gap, and it was being reduced to a
  // regex sniff in the supervisor (`missing.some(m => /retriev/i.test(m))`)
  // that scheduled a retrieval pass while discarding the text of what was
  // actually missing — so the pass re-ran the opening plan. Carrying the
  // statements through as queries makes the gap drive the search, matching
  // what ReflectionAgent and ProximityAgent already do.
  // Only genuine knowledge gaps become searches. Validation run #3 issued
  // "Select at most 3 final candidates...", "Assign explicit evidence class..."
  // and "Confirm all enabled sources were queried" as literature queries —
  // which is what retrieved a cardiology paper about selecting candidates for
  // heart-failure therapy. Process work is work for the pipeline to do, not
  // information for it to find.
  const knowledgeGaps = finalData.missingWork.filter((m) => !isProcessWork(m));

  const recommendations =
    !finalData.isComplete && knowledgeGaps.length > 0
      ? [
          {
            kind: "phase" as const,
            target: "literature_retrieval",
            rationale: `Completion assessor flagged missing knowledge: ${knowledgeGaps.slice(0, 3).join("; ")}`,
            fromAgent: "CompletionAssessorAgent",
            queries: knowledgeGaps.slice(0, 4),
          },
        ]
      : [];

  return {
    output: finalData,
    summary: finalData.isComplete
      ? `Completion PASSED (conf=${finalData.confidenceScore.toFixed(2)}).`
      : `Completion INCOMPLETE: ${blockers.slice(0, 2).join(" | ")}`,
    recommendations,
  };
}
