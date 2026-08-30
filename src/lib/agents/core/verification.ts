import { prisma } from "@/lib/db/prisma";

export interface VerifyResult {
  passed: boolean;
  reason: string;
  details?: Record<string, unknown>;
}

/**
 * An agent's own completion output, when it is available. Most verifiers
 * re-derive everything from durable rows and never need this — it exists for
 * the handful of agents whose own return value is the only place a legitimate
 * "nothing to do" decision is recorded. Before this, that decision was
 * discarded before verification ever ran (harness.ts only persists a task's
 * output when verification *passes*), so a correct completion with a
 * zero-producing outcome was structurally indistinguishable from a
 * malfunction — see RankingAgent/EvolutionAgent below.
 */
export type TaskOutput = { output?: unknown } | undefined;

/**
 * Per-agent verification predicates. The harness will refuse to mark a task
 * completed if its predicate returns passed=false.
 */
export const VERIFIERS: Record<string, (runId: string, taskId: string, result?: TaskOutput) => Promise<VerifyResult>> = {
  InitializerAgent: async (runId) => {
    const memCount = await prisma.agentMemory.count({
      where: { runId, memoryType: { in: ["objective", "plan", "decision"] } },
    });
    const cpCount = await prisma.agentCheckpoint.count({
      where: { runId, checkpointType: "initialization" },
    });
    if (memCount < 1 || cpCount < 1) {
      return {
        passed: false,
        reason: "Initialization requires at least one objective/plan memory and one initialization checkpoint.",
      };
    }
    return { passed: true, reason: "ok" };
  },

  LiteratureRetrievalAgent: async (runId, taskId) => {
    const sources = await prisma.sourceDocument.count({
      // Must include every literature-retrieval provider. Omitting "github"
      // made github documents invisible to this predicate, so a run whose only
      // enabled provider was github could retrieve and store real documents and
      // still fail its own verifier with "No source documents retrieved".
      where: { runId, sourceType: { in: ["pubmed", "openalex", "crossref", "github"] } },
    });
    const toolFailures = await prisma.toolCall.count({
      where: { runId, taskId, error: { not: null } },
    });
    const toolCalls = await prisma.toolCall.count({ where: { runId, taskId } });
    if (sources === 0 && toolCalls === toolFailures && toolCalls > 0) {
      // A pass where EVERY provider call failed is not a successful pass.
      //
      // This used to return passed:true, on the reasoning that the failures
      // were at least captured and the supervisor could decide what to do.
      // That reasoning stopped holding the moment logToolCall started writing
      // handled failures into `error`: the 39-call HTTP 401 pass that made two
      // runs meaningless now satisfies `toolCalls === toolFailures` exactly,
      // and would be verified as successful — so the circuit breaker never
      // trips, the supervisor advances, and the run proceeds to conclude
      // things about a corpus it never retrieved.
      //
      // Failing here is what the circuit breaker exists for: three of these in
      // a row is a provider that is not coming back, and the run should stop
      // and say so rather than report on an empty corpus.
      return {
        passed: false,
        reason: `All ${toolCalls} source call(s) failed; no documents were retrieved.`,
        details: { toolCalls, toolFailures },
      };
    }
    if (sources === 0 && toolCalls === 0) {
      return { passed: false, reason: "No source documents retrieved and no tool calls recorded." };
    }
    return { passed: true, reason: "ok", details: { sourceCount: sources } };
  },

  DomainRetrievalAgent: async (runId, taskId) => {
    const docs = await prisma.sourceDocument.count({
      where: { runId, sourceType: { in: ["chembl", "uniprot", "alphafold"] } },
    });
    const calls = await prisma.toolCall.count({ where: { runId, taskId } });
    if (docs === 0 && calls === 0) {
      return { passed: true, reason: "Domain retrieval skipped (no relevant tools)." };
    }
    return { passed: true, reason: "ok", details: { docCount: docs } };
  },

  GenerationAgent: async (runId, taskId) => {
    const created = await prisma.hypothesis.count({
      where: { runId, createdAt: { gte: await taskStartTime(taskId) } },
    });
    if (created < 3) {
      return { passed: false, reason: `Generation produced only ${created} hypotheses; minimum 3 expected.` };
    }
    return { passed: true, reason: "ok", details: { count: created } };
  },

  ProximityAgent: async (runId) => {
    const hyps = await prisma.hypothesis.findMany({
      where: { runId },
      select: { id: true, clusterId: true },
    });
    if (hyps.length === 0) {
      return { passed: false, reason: "No hypotheses to cluster." };
    }
    const clustered = hyps.filter((h) => h.clusterId).length;
    if (clustered === 0) {
      return { passed: false, reason: "Proximity agent did not assign any clusterIds." };
    }
    return { passed: true, reason: "ok", details: { clustered, total: hyps.length } };
  },

  ReflectionAgent: async (runId) => {
    // "rejected" belongs in this allowlist: runReflection() (reflection.ts)
    // writes status "rejected" for any hypothesis whose critique recommends
    // rejecting it, and "clustered" otherwise — those are the only two
    // outcomes it writes. A critique pass that rejects every hypothesis in
    // the batch (all weak/unevidenced) is a legitimate, successful outcome,
    // not a sign the agent produced nothing. Before this fix, an all-reject
    // pass left zero hypotheses in the allowlist and the verifier reported
    // "No hypotheses to critique," even though critiquing had just
    // happened correctly. Observed live 2026-08-25 (run
    // cmt8artz60001wwojguqdzky1): 4/4 hypotheses correctly rejected for
    // lacking measured evidence, verifier failed 3x on identical
    // fingerprint, circuit breaker stopped the run.
    const reflected = await prisma.hypothesis.count({
      where: { runId, status: { in: ["clustered", "debated", "evolved", "selected", "generated", "rejected"] } },
    });
    if (reflected === 0) return { passed: false, reason: "No hypotheses to critique." };
    return { passed: true, reason: "ok" };
  },

  VerificationAgent: async (runId, taskId, result) => {
    const evid = await prisma.evidence.count({
      where: { runId, createdAt: { gte: await taskStartTime(taskId) } },
    });
    if (evid === 0) {
      // Same rule as RankingAgent and EvolutionAgent below: only the exact
      // sentinel counts, never a bare zero. A pass that had hypotheses and
      // sources and still produced nothing IS a malfunction and must still
      // fail here.
      const declined = (result?.output as { declinedReason?: string } | undefined)?.declinedReason;
      if (declined === "no_candidates" || declined === "no_sources") {
        return { passed: true, reason: `Verification declined: ${declined}.`, details: { declined } };
      }
      return { passed: false, reason: "No evidence rows were produced." };
    }
    return { passed: true, reason: "ok", details: { evidence: evid } };
  },

  RankingAgent: async (runId, taskId, result) => {
    const debates = await prisma.debateRound.count({
      where: { runId, createdAt: { gte: await taskStartTime(taskId) } },
    });
    const rankings = await prisma.ranking.count({ where: { runId } });
    if (debates === 0) {
      // Only the exact sentinel counts — a bare zero does not. Every attempt
      // that reaches the debate loop and has every pairing throw still lands
      // here with debates===0 and no sentinel, and that IS a real failure.
      const declined = (result?.output as { declinedReason?: string } | undefined)?.declinedReason;
      if (declined === "insufficient_candidates") {
        return { passed: true, reason: "Fewer than two hypotheses are currently eligible to re-rank.", details: { declined } };
      }
      return { passed: false, reason: "Ranking produced no debate rounds." };
    }
    if (rankings === 0) {
      return { passed: false, reason: "Ranking produced no ranking rows." };
    }
    return { passed: true, reason: "ok", details: { debates, rankings } };
  },

  EvolutionAgent: async (runId, taskId, result) => {
    const evolved = await prisma.hypothesis.findMany({
      where: {
        runId,
        createdAt: { gte: await taskStartTime(taskId) },
      },
      select: { id: true, parentHypothesisIds: true, status: true },
    });
    if (evolved.length === 0) {
      const declined = (result?.output as { declinedReason?: string } | undefined)?.declinedReason;
      if (declined === "budget_exhausted" || declined === "no_candidates") {
        return { passed: true, reason: `Evolution declined: ${declined}.`, details: { declined } };
      }
      if (declined === "invalid_parent_ids") {
        // The model produced hypotheses and every one cited a parent id that
        // does not exist in this run, so none could be stored. Reporting this
        // as "produced no new hypotheses" hid the real cause and, repeated
        // three times, opened the circuit breaker. It is a real problem — but
        // it is a prompt problem, and it must say so rather than masquerade as
        // an agent that did nothing.
        const dropped = (result?.output as { droppedForBadParents?: number } | undefined)?.droppedForBadParents;
        return {
          passed: false,
          reason: `Evolution produced ${dropped ?? "some"} hypotheses, all citing parent ids absent from this run.`,
          details: { declined, dropped },
        };
      }
      return { passed: false, reason: "Evolution produced no new hypotheses." };
    }
    const withParents = evolved.filter(
      (h) => Array.isArray(h.parentHypothesisIds) && (h.parentHypothesisIds as unknown[]).length > 0,
    );
    if (withParents.length === 0) {
      return { passed: false, reason: "Evolved hypotheses lack parentHypothesisIds." };
    }
    return { passed: true, reason: "ok", details: { evolved: withParents.length } };
  },

  CompletionAssessorAgent: async (runId, taskId) => {
    const cnt = await prisma.completionAssessment.count({
      where: { runId, createdAt: { gte: await taskStartTime(taskId) } },
    });
    if (cnt === 0) return { passed: false, reason: "No completion assessment recorded." };
    return { passed: true, reason: "ok" };
  },

  MetaReviewAgent: async (runId, taskId) => {
    const reports = await prisma.finalReport.count({
      where: { runId, createdAt: { gte: await taskStartTime(taskId) } },
    });
    if (reports === 0) return { passed: false, reason: "Meta-review produced no final report." };
    return { passed: true, reason: "ok" };
  },
};

async function taskStartTime(taskId: string): Promise<Date> {
  const t = await prisma.agentTask.findUnique({
    where: { id: taskId },
    select: { startedAt: true, createdAt: true },
  });
  return t?.startedAt ?? t?.createdAt ?? new Date(Date.now() - 1000 * 60 * 60 * 24);
}

export async function verifyTask(runId: string, taskId: string, agentName: string, result?: TaskOutput): Promise<VerifyResult> {
  const fn = VERIFIERS[agentName];
  if (!fn) return { passed: true, reason: "no verifier registered" };
  return fn(runId, taskId, result);
}
