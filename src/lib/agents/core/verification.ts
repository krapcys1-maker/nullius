import type { SourceType } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
// Type-only: supervisor.ts does not import this module, and erasing the import
// at compile time keeps it that way no matter what either file grows into.
import type { SupervisorScientistName } from "./supervisor";

export interface VerifyResult {
  passed: boolean;
  reason: string;
  details?: Record<string, unknown>;
}

/**
 * Title of the memory row carrying the run's completion criteria.
 *
 * Shared with the writer (`runInitializer`) rather than repeated as a literal
 * in both files: the InitializerAgent verifier below identifies that row by
 * title, and a title changed on one side only would silently stop identifying
 * it. Declared here, in the module that must not import the agent — harness.ts
 * imports this file eagerly and the scientist agents lazily, to keep the
 * Anthropic SDK out of edge bundles — so the dependency runs agent -> core.
 */
export const COMPLETION_CRITERIA_MEMORY_TITLE = "Completion criteria";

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
/**
 * Every agent the supervisor can dispatch, plus CompletionAssessorAgent, which
 * the harness dispatches directly.
 *
 * Typed as an exhaustive Record rather than `Record<string, …>` so that adding
 * an agent to SupervisorScientistName without adding a verifier here is a
 * compile error. That is the only check that actually holds: a runtime guard
 * fires when the agent runs, which is after its paid call.
 */
type VerifiableAgentName = SupervisorScientistName | "CompletionAssessorAgent";

export const VERIFIERS: Record<
  VerifiableAgentName,
  (runId: string, taskId: string, result?: TaskOutput) => Promise<VerifyResult>
> = {
  InitializerAgent: async (runId, taskId) => {
    // Scoped to THIS pass and specific about WHICH memories, unlike the
    // version this replaces. That one counted
    // `memoryType: { in: ["objective", "plan", "decision"] }` run-wide and
    // passed on `>= 1`, which is two separate holes in the one verifier that
    // guards the first agent every run dispatches:
    //
    //   - the union. "decision" is the memory type most agents in this
    //     codebase write, and runInitializer writes four rows (objective,
    //     plan, and two decisions). A single surviving row of ANY of the three
    //     types satisfied the predicate, so a pass that wrote a retrieval-plan
    //     decision and no objective and no plan verified as "ok" — and the
    //     objective and the completion criteria are what every later agent
    //     reads.
    //   - the run-wide scope, which every other verifier in this file
    //     deliberately does not use. It let a later InitializerAgent pass be
    //     confirmed by rows an earlier pass had written.
    //
    // Both are the shape this file exists to catch, sitting in its first
    // entry. runInitializer writes all four rows and the checkpoint
    // unconditionally after its paid call returns, so requiring the two
    // load-bearing ones by type cannot fail a correct pass.
    const startedAt = await taskStartTime(taskId);
    const [objective, plan, criteria, cpCount] = await Promise.all([
      prisma.agentMemory.count({ where: { runId, memoryType: "objective", createdAt: { gte: startedAt } } }),
      prisma.agentMemory.count({ where: { runId, memoryType: "plan", createdAt: { gte: startedAt } } }),
      prisma.agentMemory.count({
        where: {
          runId,
          memoryType: "decision",
          title: COMPLETION_CRITERIA_MEMORY_TITLE,
          createdAt: { gte: startedAt },
        },
      }),
      prisma.agentCheckpoint.count({
        where: { runId, checkpointType: "initialization", createdAt: { gte: startedAt } },
      }),
    ]);
    const missing = [
      objective < 1 ? "objective memory" : null,
      plan < 1 ? "plan memory" : null,
      criteria < 1 ? "completion-criteria memory" : null,
      cpCount < 1 ? "initialization checkpoint" : null,
    ].filter(Boolean);
    if (missing.length > 0) {
      return {
        passed: false,
        reason:
          `Initialization did not write ${missing.join(", ")} in this pass. Every later agent reads these; ` +
          `a run that advances without them plans, generates and verifies against no objective.`,
        details: { objective, plan, criteria, cpCount },
      };
    }
    return { passed: true, reason: "ok", details: { objective, plan, criteria, cpCount } };
  },

  LiteratureRetrievalAgent: async (runId, taskId) => {
    // Must include every literature-retrieval provider. Omitting "github"
    // made github documents invisible to this predicate, so a run whose only
    // enabled provider was github could retrieve and store real documents and
    // still fail its own verifier with "No source documents retrieved".
    const LIT_TYPES: SourceType[] = ["pubmed", "openalex", "crossref", "github"];
    const toolFailures = await prisma.toolCall.count({
      where: { runId, taskId, error: { not: null } },
    });
    const toolCalls = await prisma.toolCall.count({ where: { runId, taskId } });
    if (toolCalls > 0 && toolCalls === toolFailures) {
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
      //
      // The document count guarding this branch is scoped to THIS task, the
      // way every other verifier in this file scopes with
      // `createdAt: { gte: await taskStartTime(taskId) }`. Counting run-wide
      // made the branch unreachable after the very first successful pass: once
      // a run had stored anything at all, a later pass whose 39 calls every
      // one returned HTTP 401 read `sources = 12` from documents a DIFFERENT
      // task had stored, skipped this branch, and verified as successful — so
      // the outage stayed invisible to the breaker exactly when it mattered.
      const storedByThisPass = await prisma.sourceDocument.count({
        where: { runId, sourceType: { in: LIT_TYPES }, createdAt: { gte: await taskStartTime(taskId) } },
      });
      if (storedByThisPass === 0) {
        return {
          passed: false,
          reason: `All ${toolCalls} source call(s) failed; no documents were retrieved.`,
          details: { toolCalls, toolFailures },
        };
      }
    }
    // Deliberately run-wide, unlike the branch above. This one asks "did this
    // run ever retrieve anything?", because a pass that issues no calls at all
    // is a legitimate completion — the source budget is already met, or every
    // enabled provider was covered by an earlier pass — and scoping it to the
    // task would fail those correct no-op passes.
    const sources = await prisma.sourceDocument.count({
      where: { runId, sourceType: { in: LIT_TYPES } },
    });
    if (sources === 0 && toolCalls === 0) {
      return { passed: false, reason: "No source documents retrieved and no tool calls recorded." };
    }
    return { passed: true, reason: "ok", details: { sourceCount: sources } };
  },

  DomainRetrievalAgent: async (runId, taskId, result) => {
    // This predicate could not fail. Every branch returned passed:true — so a
    // pass in which ChEMBL, UniProt and AlphaFold each returned HTTP 500 for
    // every query verified as "ok" with docCount 0, the circuit breaker never
    // saw the outage, and the run's durable record said the domain databases
    // had been searched and held nothing. That is the same defect
    // LiteratureRetrievalAgent above was fixed for, in the one agent nobody
    // had checked.
    //
    // Scoped to THIS task, like every other verifier here. Counting run-wide
    // would make the all-failed branch unreachable the moment any earlier pass
    // had stored a single domain document.
    const startedAt = await taskStartTime(taskId);
    const docs = await prisma.sourceDocument.count({
      where: {
        runId,
        sourceType: { in: ["chembl", "uniprot", "alphafold"] },
        createdAt: { gte: startedAt },
      },
    });
    const calls = await prisma.toolCall.count({ where: { runId, taskId } });
    const callFailures = await prisma.toolCall.count({
      where: { runId, taskId, error: { not: null } },
    });

    // Source adapters handle their own transport errors and return them in
    // `failures` rather than throwing; logToolCall writes those into `error`
    // (see tools/registry.ts), so an all-failed pass is visible here as
    // calls === callFailures.
    if (calls > 0 && calls === callFailures && docs === 0) {
      return {
        passed: false,
        reason: `All ${calls} domain source call(s) failed; no domain documents were retrieved.`,
        details: { calls, callFailures },
      };
    }

    if (calls === 0) {
      // Only the exact sentinel counts, never a bare zero. runDomainRetrieval
      // sets one when no domain source is enabled, or when none of them had a
      // usable query (no compounds/proteins/genes named and the goal is task
      // prose, not a database subject). Anything else that reaches zero calls
      // without saying why is a malfunction.
      const declined = (result?.output as { declinedReason?: string } | undefined)?.declinedReason;
      if (declined === "no_domain_sources" || declined === "no_domain_entities") {
        return { passed: true, reason: `Domain retrieval declined: ${declined}.`, details: { declined } };
      }
      return { passed: false, reason: "Domain retrieval issued no source calls and gave no reason." };
    }

    return { passed: true, reason: "ok", details: { docCount: docs, calls, callFailures } };
  },

  GenerationAgent: async (runId, taskId, result) => {
    const created = await prisma.hypothesis.count({
      where: { runId, createdAt: { gte: await taskStartTime(taskId) } },
    });
    if (created < 3) {
      // Same rule as RankingAgent and EvolutionAgent below: only the exact
      // sentinel counts, never a bare shortfall. runGeneration sets one only
      // when the run's own maxHypotheses left room for fewer than three — the
      // prompt then asks for what fits, and storing what fits is the correct
      // outcome. Before this, that pass was failed with "produced only 1;
      // minimum 3 expected" after a paid call, and three of them in a row (the
      // budget does not change between retries, so the fingerprint is
      // identical) opened the circuit.
      const declined = (result?.output as { declinedReason?: string } | undefined)?.declinedReason;
      if (declined === "budget_exhausted" || declined === "budget_headroom") {
        return { passed: true, reason: `Generation declined: ${declined}.`, details: { declined, created } };
      }
      return { passed: false, reason: `Generation produced only ${created} hypotheses; minimum 3 expected.` };
    }
    return { passed: true, reason: "ok", details: { count: created } };
  },

  ProximityAgent: async (runId, taskId, result) => {
    // Scoped to THIS pass. The clustered count was run-wide, so once any
    // earlier pass had written clusterIds, a later pass that clustered nothing
    // at all — the model returned no clusters, or every cluster cited
    // hypothesis ids absent from the run — read those earlier rows and
    // verified as "ok". `updatedAt` is what moves when runProximity's
    // updateMany assigns a clusterId, so it is what scopes this pass's work.
    const startedAt = await taskStartTime(taskId);
    const total = await prisma.hypothesis.count({ where: { runId } });
    const clustered = await prisma.hypothesis.count({
      where: { runId, clusterId: { not: null }, updatedAt: { gte: startedAt } },
    });
    if (clustered === 0) {
      const output = result?.output as
        | { declinedReason?: string; droppedForBadIds?: number }
        | undefined;
      const declined = output?.declinedReason;
      // Only the exact sentinel counts, never a bare zero.
      if (declined === "no_candidates" && total === 0) {
        return {
          passed: true,
          reason: "Proximity declined: no hypotheses to cluster.",
          details: { declined, total },
        };
      }
      if (declined === "invalid_hypothesis_ids") {
        // The model produced clusters and every one cited hypothesis ids that
        // do not exist in this run. That is a real failure and must fail — but
        // reporting it as "did not assign any clusterIds" hides a prompt
        // problem behind an agent that looks idle. Same rule as
        // EvolutionAgent's invalid_parent_ids below.
        return {
          passed: false,
          reason: `Proximity produced ${output?.droppedForBadIds ?? "some"} cluster(s), all citing hypothesis ids absent from this run.`,
          details: { declined, dropped: output?.droppedForBadIds },
        };
      }
      if (total === 0) {
        return { passed: false, reason: "No hypotheses to cluster." };
      }
      return { passed: false, reason: "Proximity agent did not assign any clusterIds." };
    }
    return { passed: true, reason: "ok", details: { clustered, total } };
  },

  ReflectionAgent: async (runId, taskId, result) => {
    // Scoped to THIS pass, and that is the whole point of the change.
    //
    // The count below was RUN-WIDE over a status allowlist that includes
    // `generated`, `rejected`, `debated` and `selected` — i.e. over every
    // status a hypothesis can hold at any point after Generation. So the
    // predicate answered "does this run contain hypotheses?", never "did this
    // pass critique any?". A second ReflectionAgent dispatch over a run whose
    // hypotheses had all been rejected found nothing eligible, made no model
    // call, wrote nothing, and verified as plain "ok" on rows the FIRST pass
    // had written. The supervisor counted another reflection pass and the run
    // proceeded believing its hypotheses had been critiqued twice.
    //
    // runReflection's write-back is a prisma.hypothesis.update per critique,
    // so `updatedAt` moves for exactly the hypotheses this pass touched.
    //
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
    const startedAt = await taskStartTime(taskId);
    const reflected = await prisma.hypothesis.count({
      where: {
        runId,
        updatedAt: { gte: startedAt },
        status: { in: ["clustered", "debated", "evolved", "selected", "generated", "rejected"] },
      },
    });
    if (reflected === 0) {
      const declined = (result?.output as { declinedReason?: string } | undefined)?.declinedReason;
      // Only the exact sentinel counts, never a bare zero. runReflection sets
      // `no_eligible_hypotheses` only when the run HAS hypotheses and every one
      // has already moved past generated/clustered/evolved — a genuine
      // nothing-to-do. A run holding no hypotheses at all gets no sentinel and
      // keeps failing here, because that is Generation having failed upstream.
      if (declined === "no_eligible_hypotheses") {
        return { passed: true, reason: `Reflection declined: ${declined}.`, details: { declined } };
      }
      if (declined === "invalid_hypothesis_ids") {
        return {
          passed: false,
          reason: "Reflection produced critiques, all citing hypothesis ids absent from this run.",
          details: { declined },
        };
      }
      return { passed: false, reason: "No hypotheses to critique." };
    }
    return { passed: true, reason: "ok", details: { reflected } };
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

/**
 * The instant this task began, used to scope every "did THIS pass do work?"
 * count in this file.
 *
 * The missing-row fallback used to be `now - 24h`, which is the widest
 * possible window: with no task row, every scoped count silently became a
 * run-wide count and every scoped verifier passed on rows some earlier pass
 * had written. That is the defect this whole file guards against, sitting in
 * the helper the guards depend on.
 *
 * `now` is the safe direction instead: a task whose row cannot be read is not
 * a task whose work can be confirmed, so the scoped counts come back zero and
 * the verifier fails. verifyTask is only ever called with a taskId the harness
 * created moments earlier, so this fires only when something is genuinely
 * wrong.
 */
async function taskStartTime(taskId: string): Promise<Date> {
  const t = await prisma.agentTask.findUnique({
    where: { id: taskId },
    select: { startedAt: true, createdAt: true },
  });
  return t?.startedAt ?? t?.createdAt ?? new Date();
}

export async function verifyTask(runId: string, taskId: string, agentName: string, result?: TaskOutput): Promise<VerifyResult> {
  const fn = (VERIFIERS as Record<string, (typeof VERIFIERS)[VerifiableAgentName] | undefined>)[agentName];

  // An unregistered agent must FAIL, not pass.
  //
  // This line used to read `return { passed: true, reason: "no verifier
  // registered" }` — the purest instance of this codebase's recurring defect,
  // sitting inside the function whose entire job is to catch it. "We did not
  // check" was returned as "the check succeeded", and the harness then marked
  // the task completed, the supervisor counted the pass, and the run advanced
  // on work nothing had confirmed.
  //
  // Safe to fail closed because it is currently unreachable: every name in
  // SupervisorScientistName, plus CompletionAssessorAgent, has a verifier
  // above, and the exhaustive Record type is what keeps that true. So the only
  // way to arrive here is a new agent added without one — precisely the case
  // that must stop the run rather than sail through it. The failure is loud
  // and names the fix.
  if (!fn) {
    return {
      passed: false,
      reason:
        `No verifier is registered for "${agentName}", so nothing confirmed this task did its work. ` +
        `Add an entry to VERIFIERS in src/lib/agents/core/verification.ts.`,
      details: { agentName, registered: Object.keys(VERIFIERS) },
    };
  }
  return fn(runId, taskId, result);
}
