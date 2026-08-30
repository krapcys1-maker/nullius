import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory } from "@/lib/agents/core/memory";
import { nanoId } from "@/lib/utils/ids";
import type { AgentInvocation, AgentExecResult } from "./context";

// Exported for scripts/calibrate-proximity.ts — same reuse pattern as
// generation.ts's GenerationSchema/SYSTEM. No behavior change.
export const ProximitySchema = z.object({
  clusters: z.array(
    z.object({
      label: z.string().min(2),
      hypothesisIds: z.array(z.string()).min(1),
    }),
  ),
  underexplored: z.array(z.string()).optional().default([]),
  recommendMoreGeneration: z.boolean().default(false),
});
const Schema = ProximitySchema;

export const SYSTEM = "You are the ResearchOS ProximityAgent. Cluster hypotheses by mechanism similarity.";

/**
 * Why this clustering pass legitimately produced no clusters.
 *
 * Same contract as GenerationAgent/RankingAgent/EvolutionAgent (see
 * src/lib/agents/core/verification.ts): only an explicit sentinel makes a
 * zero-result pass verifiable, and a bare zero must still fail.
 * `invalid_hypothesis_ids` is a sentinel that names a FAILURE — the verifier
 * uses it to report the real cause instead of "did not assign any clusterIds",
 * exactly as EvolutionAgent's `invalid_parent_ids` does.
 */
export type ProximityDecline = "no_candidates" | "invalid_hypothesis_ids";

export async function runProximity(
  ctx: AgentInvocation,
): Promise<
  AgentExecResult<{
    clusters: { label: string; size: number }[];
    underexplored: string[];
    declinedReason?: ProximityDecline;
    droppedForBadIds?: number;
  }>
> {
  const hyps = await prisma.hypothesis.findMany({
    where: { runId: ctx.run.id },
    orderBy: { createdAt: "asc" },
    select: { id: true, title: true, summary: true, mechanism: true },
  });
  if (hyps.length === 0) {
    return {
      output: { clusters: [], underexplored: [], declinedReason: "no_candidates" },
      summary: "No hypotheses to cluster.",
    };
  }
  const provider = ModelRouter.for("hypothesisCritique");
  const userPrompt = [
    `Goal: ${ctx.run.normalizedGoal ?? ctx.run.researchGoal}`,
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

  const { data } = await runAgentJson({
    provider,
    schema: Schema,
    systemPrompt: SYSTEM,
    userPrompt,
    // Calibrated 2026-08-24 (pilot v1 postmortem): 1800 failed 6/6 in the
    // real run and again under the calibration harness (TRUNCATED_BEFORE_JSON,
    // finishReason=length every time) despite the schema itself being small —
    // the reasoning pass alone can exhaust a small ceiling before any JSON
    // starts. 7500 passed with 4966/7500 (66%) completion tokens, 1 attempt.
    maxTokens: 7500,
    temperature: 0.2,
    signal: ctx.signal,
    runId: ctx.run.id,
    ctx: { runId: ctx.run.id, sessionId: ctx.session.id, taskId: ctx.task.id, agentName: "ProximityAgent" },
  });

  const validIds = new Set(hyps.map((h) => h.id));
  const clusterSizes: { label: string; size: number }[] = [];
  let droppedForBadIds = 0;
  for (const c of data.clusters) {
    const id = nanoId(10);
    const targets = c.hypothesisIds.filter((hid) => validIds.has(hid));
    if (targets.length === 0) {
      droppedForBadIds++;
      continue;
    }
    clusterSizes.push({ label: c.label, size: targets.length });
    await prisma.hypothesis.updateMany({
      where: { id: { in: targets } },
      data: { clusterId: id, status: "clustered" },
    });
  }

  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "decision",
    title: `Clustered ${hyps.length} hypotheses into ${clusterSizes.length} clusters`,
    content:
      clusterSizes.map((c) => `- ${c.label} (${c.size})`).join("\n") +
      (data.underexplored.length ? `\nUnderexplored:\n- ${data.underexplored.join("\n- ")}` : ""),
    payload: { clusters: clusterSizes, underexplored: data.underexplored },
    importanceScore: 0.6,
  });

  // An underexplored area is two separate requests: generate ideas for it,
  // and go find out what already exists there. Only the first was ever made,
  // so gaps this agent identified were filled by invention rather than by
  // looking — the opposite of what a prior-art request needs.
  const recommendations =
    data.underexplored.length > 0
      ? [
          ...(data.recommendMoreGeneration
            ? [
                {
                  kind: "phase" as const,
                  target: "generation",
                  rationale: `Proximity flagged underexplored areas: ${data.underexplored.slice(0, 3).join("; ")}`,
                  fromAgent: "ProximityAgent",
                },
              ]
            : []),
          {
            kind: "phase" as const,
            target: "literature_retrieval",
            rationale: `Proximity flagged coverage gaps worth searching: ${data.underexplored.slice(0, 3).join("; ")}`,
            fromAgent: "ProximityAgent",
            queries: data.underexplored.slice(0, 4),
          },
        ]
      : [];

  // Every cluster the model proposed cited only hypothesis ids that do not
  // exist in this run, so not one clusterId was written. `clusters: []` on its
  // own is indistinguishable from "the model returned no clusters", and the
  // ProximityAgent verifier used to re-derive its verdict from a RUN-WIDE
  // count of hypotheses carrying a clusterId — which an earlier pass may have
  // set — so a pass that clustered nothing could verify as "ok" on another
  // pass's work. Naming the cause here is what lets the verifier fail it for
  // the right reason instead of "did not assign any clusterIds".
  const declinedReason: ProximityDecline | undefined =
    clusterSizes.length === 0 && droppedForBadIds > 0 ? "invalid_hypothesis_ids" : undefined;

  return {
    output: { clusters: clusterSizes, underexplored: data.underexplored, declinedReason, droppedForBadIds },
    summary: `Clustered into ${clusterSizes.length} groups${
      data.underexplored.length ? `, ${data.underexplored.length} underexplored area(s).` : "."
    }`,
    recommendations,
  };
}
