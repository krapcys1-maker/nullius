import { prisma } from "@/lib/db/prisma";
import type { AgentSession, ResearchRun } from "@prisma/client";
import { emitEvent } from "./events";
import { getConsecutiveFailureInfo, isCircuitOpen, isCircuitWarn } from "./circuit-breaker";
import { assessSourceCoverage, providersNeedingRetrieval } from "./source-coverage";
import { isVerificationStale, isRankingStale } from "./evidence-freshness";
import { hasPendingQueries, getExecutedQueries } from "./requested-queries";
import { assessRunStagnation } from "./stagnation";

/**
 * SupervisorAgent
 *
 * Decides the next task for an active session by reading durable state.
 *
 * The policy is phase-aware and gates progression on minimum coverage:
 *  - At least one literature retrieval pass must precede generation.
 *  - At least one generation pass must precede clustering/reflection.
 *  - Reflection, verification, ranking, and at least one evolution pass must
 *    precede the final report.
 *  - CompletionAssessor decides whether more passes are needed.
 *  - Any agent listed in `run.disabledAgents` is skipped entirely; if its
 *    gate is "required" the supervisor falls through to the next stage.
 *  - Recent user instructions (mid-run follow-up messages) are surfaced to
 *    every agent via memory, never modifying the supervisor decision tree.
 *
 * Recommendations from prior agents (stored as events with type "recommendation")
 * boost the priority of matching candidate actions but never bypass the gates.
 */

export type SupervisorAction =
  | { kind: "schedule"; agentName: SupervisorScientistName; phase: string; reason: string }
  | { kind: "assess_completion"; reason: string }
  | { kind: "produce_final_report"; reason: string }
  | { kind: "stop"; status: "completed"; reason: string }
  | { kind: "blocked"; agentName: SupervisorScientistName; reason: string };

/**
 * How many times a run may ask "are we done yet?" before it must instead act on
 * the answer (more retrieval / evolution / generation, per the recovery paths
 * below) or produce its report. Each assessment is a paid model call.
 */
const MAX_COMPLETION_ASSESSMENTS = 3;

export type SupervisorScientistName =
  | "InitializerAgent"
  | "LiteratureRetrievalAgent"
  | "DomainRetrievalAgent"
  | "GenerationAgent"
  | "ProximityAgent"
  | "ReflectionAgent"
  | "VerificationAgent"
  | "RankingAgent"
  | "EvolutionAgent"
  | "MetaReviewAgent";

export interface SupervisorState {
  iteration: number;
  initialized: boolean;
  retrievalPasses: number;
  domainRetrievalPasses: number;
  hypothesisCount: number;
  topHypothesisCount: number;
  reflectionPasses: number;
  verificationPasses: number;
  rankingPasses: number;
  evolutionPasses: number;
  finalReportExists: boolean;
  completionPassed: boolean;
  disabledAgents: Set<string>;
  recommendations: { kind: string; target: string; rationale: string; fromAgent: string; hasNewQueries: boolean }[];
}

export async function readSupervisorState(run: ResearchRun, session: AgentSession): Promise<SupervisorState> {
  const [
    initCount,
    litTaskCount,
    domainTaskCount,
    hypothesisCount,
    reflectionTaskCount,
    verificationTaskCount,
    rankingTaskCount,
    evolutionTaskCount,
    finalReport,
    latestAssessment,
    recommendationEvents,
  ] = await Promise.all([
    prisma.agentTask.count({
      where: { runId: run.id, agentName: "InitializerAgent", status: "completed" },
    }),
    prisma.agentTask.count({
      where: { runId: run.id, agentName: "LiteratureRetrievalAgent", status: "completed" },
    }),
    prisma.agentTask.count({
      where: { runId: run.id, agentName: "DomainRetrievalAgent", status: "completed" },
    }),
    prisma.hypothesis.count({ where: { runId: run.id } }),
    prisma.agentTask.count({
      where: { runId: run.id, agentName: "ReflectionAgent", status: "completed" },
    }),
    prisma.agentTask.count({
      where: { runId: run.id, agentName: "VerificationAgent", status: "completed" },
    }),
    prisma.agentTask.count({
      where: { runId: run.id, agentName: "RankingAgent", status: "completed" },
    }),
    prisma.agentTask.count({
      where: { runId: run.id, agentName: "EvolutionAgent", status: "completed" },
    }),
    prisma.finalReport.findFirst({ where: { runId: run.id }, orderBy: { createdAt: "desc" } }),
    prisma.completionAssessment.findFirst({
      where: { runId: run.id },
      orderBy: { createdAt: "desc" },
    }),
    prisma.agentEvent.findMany({
      where: { runId: run.id, eventType: "recommendation" },
      orderBy: { createdAt: "desc" },
      take: 5,
    }),
  ]);

  const executedQueries = await getExecutedQueries(run.id);

  const topHypothesisCount = await prisma.hypothesis.count({
    where: { runId: run.id, status: { in: ["debated", "evolved", "selected"] } },
  });

  const disabledAgents = new Set<string>(((run as unknown as { disabledAgents?: string[] }).disabledAgents) ?? []);

  return {
    iteration: session.iterationCount,
    initialized: initCount > 0,
    retrievalPasses: litTaskCount,
    domainRetrievalPasses: domainTaskCount,
    hypothesisCount,
    topHypothesisCount,
    reflectionPasses: reflectionTaskCount,
    verificationPasses: verificationTaskCount,
    rankingPasses: rankingTaskCount,
    evolutionPasses: evolutionTaskCount,
    finalReportExists: Boolean(finalReport),
    completionPassed: Boolean(latestAssessment?.isComplete),
    disabledAgents,
    recommendations: recommendationEvents.map((e) => ({
      kind: (e.payload as { kind?: string } | null)?.kind ?? "phase",
      target: (e.payload as { target?: string } | null)?.target ?? "",
      rationale: e.message,
      fromAgent: e.agentName,
      // "New" must mean *not yet searched*, not merely *present*. Counting a
      // recommendation as actionable because it carries queries — when every
      // one of them is already in the ToolCall log — schedules a retrieval
      // pass that issues nothing, leaves the recommendation standing, and
      // schedules it again next iteration. Same no-op loop as run cmt8n5d2j…,
      // reached through the escape hatch that was added to break it.
      // `anyProvider`, deliberately: this asks the run-wide question "is there
      // a topic nobody has searched at all?", which is what decides whether
      // another retrieval pass could accomplish anything new. Per-provider
      // coverage is a separate question, answered by
      // providersNeedingRetrieval() above.
      hasNewQueries: hasPendingQueries(
        (e.payload as { queries?: unknown } | null)?.queries,
        executedQueries.anyProvider,
      ),
    })),
  };
}

/**
 * Returns a "schedule" action for `agentName`, unless its circuit is open —
 * i.e. the same agent has already failed `CIRCUIT_OPEN_THRESHOLD` times in a
 * row with the same failure fingerprint (see circuit-breaker.ts). In that
 * case returns "blocked" instead, so the harness ends the run cleanly with a
 * partial report rather than retrying an already-proven-doomed call.
 *
 * Emits a `circuit_warn` event on the 2nd consecutive same-fingerprint
 * failure (still allows the next attempt) so this is visible in the run's
 * event stream before the circuit actually opens.
 */
async function scheduleOrBlock(
  run: ResearchRun,
  session: AgentSession,
  agentName: SupervisorScientistName,
  phase: string,
  reason: string,
): Promise<SupervisorAction> {
  const circuit = await getConsecutiveFailureInfo(run.id, agentName);
  if (isCircuitOpen(circuit)) {
    return {
      kind: "blocked",
      agentName,
      reason: `${circuit.count} consecutive ${circuit.kind} failures with fingerprint "${circuit.fingerprint}".`,
    };
  }
  if (isCircuitWarn(circuit)) {
    await emitEvent({
      runId: run.id,
      sessionId: session.id,
      agentName,
      eventType: "circuit_warn",
      title: `${agentName} failed ${circuit.count}x in a row`,
      message: `Same ${circuit.kind} failure fingerprint (${circuit.fingerprint}). One more identical failure opens the circuit.`,
    });
  }
  return { kind: "schedule", agentName, phase, reason };
}

/**
 * Agents that acquire new knowledge. When a run has stopped learning, these
 * are the ones still costing money for nothing; everything else either
 * consumes what is already there or moves toward a verdict.
 */
const KNOWLEDGE_ACQUISITION_AGENTS: SupervisorScientistName[] = [
  "LiteratureRetrievalAgent",
  "DomainRetrievalAgent",
  "GenerationAgent",
  "EvolutionAgent",
];

export async function pickNextAction(run: ResearchRun, session: AgentSession): Promise<SupervisorAction> {
  const s = await readSupervisorState(run, session);

  // The general form of a defect this file has now patched three times.
  //
  // `retrievalUnsatisfiable` below and MAX_COMPLETION_ASSESSMENTS further down
  // were each written after watching one specific run burn its budget in one
  // specific loop. Both are correct and both are narrow, and V5
  // (cmtaax6o2…, 2026-08-26) found a third way through anyway: 26 completed
  // steps, the last knowledge growth at step 10, and retrieval passes 6 to 13
  // fetching literally nothing — zero retrieved, zero stored, zero rejected.
  // V4 never showed it only because it ran out of money after three passes.
  //
  // Enumerating loops one at a time is losing. This asks the question none of
  // the specific guards ask: is the run still learning anything? If not, the
  // agents that acquire knowledge are switched off and the run proceeds to a
  // verdict on what it has.
  //
  // Deliberately not a hard stop. The run still reflects, verifies, ranks,
  // assesses completion and writes its report — a stagnant run must still be
  // able to say what it found, and killing it outright would turn "we stopped
  // learning" into "we produced nothing", which is a different claim.
  //
  // detectStagnation() itself stays advisory and never acts; the decision to
  // act lives here. Measurement and policy in one function is how a wrong
  // measurement becomes a wrong action with nothing in between to inspect.
  const stagnation = await assessRunStagnation(run.id);
  const disabled = new Set(s.disabledAgents);
  if (stagnation.stagnating) {
    for (const a of KNOWLEDGE_ACQUISITION_AGENTS) disabled.add(a);
    await emitEvent({
      runId: run.id,
      sessionId: session.id,
      agentName: "Supervisor",
      eventType: "stagnation_detected",
      title: "Run has stopped learning — acquisition agents disabled",
      message: stagnation.reason,
      payload: {
        reason: stagnation.reason,
        stepsSinceProgress: stagnation.stepsSinceProgress,
        lastProgressAtStep: stagnation.lastProgressAtStep,
        totals: stagnation.totals,
        disabledAgents: KNOWLEDGE_ACQUISITION_AGENTS,
      },
    });
  }
  const isDisabled = (name: SupervisorScientistName) => disabled.has(name);
  const schedule = (agentName: SupervisorScientistName, phase: string, reason: string) =>
    scheduleOrBlock(run, session, agentName, phase, reason);

  if (!s.initialized && !isDisabled("InitializerAgent")) {
    return schedule("InitializerAgent", "initializing", "Initialize run plan, budgets, and completion criteria.");
  }

  // Retrieval is gated on per-provider *coverage*, not a bare pass count.
  // Counting completed tasks made a provider added after the first pass
  // structurally unreachable: a resume saw retrievalPasses>0 and skipped
  // retrieval forever, so an enabled GitHub source was never queried and the
  // run then rejected hypotheses for lacking exactly the evidence it never
  // looked for. See docs/postmortems/2026-08-25-incomplete-source-coverage.md.
  if (!isDisabled("LiteratureRetrievalAgent")) {
    const coverage = await assessSourceCoverage(run);
    const missing = providersNeedingRetrieval(coverage.coverage);
    if (s.retrievalPasses === 0) {
      return schedule("LiteratureRetrievalAgent", "literature_retrieval", "Build the initial source corpus.");
    }
    if (missing.length > 0) {
      return schedule(
        "LiteratureRetrievalAgent",
        "literature_retrieval",
        `Required source(s) not yet covered: ${missing.join(", ")}. Retrieval runs only for the missing providers.`,
      );
    }
  }

  if (s.domainRetrievalPasses === 0 && shouldAttemptDomain(run) && !isDisabled("DomainRetrievalAgent")) {
    return schedule(
      "DomainRetrievalAgent",
      "domain_retrieval",
      "Pull domain data (ChEMBL/UniProt/AlphaFold) where relevant.",
    );
  }

  if (s.hypothesisCount === 0 && !isDisabled("GenerationAgent")) {
    return schedule("GenerationAgent", "generation", "Generate the first batch of hypotheses.");
  }

  if (s.reflectionPasses === 0 && !isDisabled("ReflectionAgent")) {
    return schedule("ReflectionAgent", "reflection", "Critique generated hypotheses.");
  }

  // Cluster after at least one reflection pass to identify duplicates/diversity gaps.
  const clusterCount = await prisma.hypothesis.count({
    where: { runId: run.id, clusterId: { not: null } },
  });
  if (clusterCount === 0 && s.hypothesisCount >= 3 && !isDisabled("ProximityAgent")) {
    return schedule("ProximityAgent", "clustering", "Cluster hypotheses and detect coverage gaps.");
  }

  if (s.verificationPasses === 0 && !isDisabled("VerificationAgent")) {
    return schedule("VerificationAgent", "verification", "Verify claims against the source corpus.");
  }

  // Re-verify when evidence arrived that the last verification never saw.
  // Without this, closing the inquiry loop only half worked: an agent could
  // request follow-up evidence and the search would run, but the evidence
  // landed after verification had already been gated shut, so nothing
  // consumed it. The run paid for sources that could not change any verdict.
  if (!isDisabled("VerificationAgent")) {
    const freshness = await isVerificationStale(run.id);
    if (freshness.stale) {
      return schedule("VerificationAgent", "verification", `Re-verifying: ${freshness.reason}.`);
    }
  }

  if (s.rankingPasses === 0 && !isDisabled("RankingAgent")) {
    return schedule("RankingAgent", "ranking", "Run pairwise debate and update rankings.");
  }

  // Re-rank when verification produced evidence after the ranking was decided,
  // since the ordering was reached on a now-superseded evidence base.
  if (!isDisabled("RankingAgent")) {
    const freshness = await isRankingStale(run.id);
    if (freshness.stale) {
      return schedule("RankingAgent", "ranking", `Re-ranking: ${freshness.reason}.`);
    }
  }

  if (s.evolutionPasses === 0 && !isDisabled("EvolutionAgent")) {
    return schedule("EvolutionAgent", "evolution", "Evolve the top-ranked hypotheses.");
  }

  // Honor recommendations from prior agents (e.g. "need more retrieval"):
  const reco = s.recommendations.find((r) =>
    [
      "literature_retrieval",
      "domain_retrieval",
      "generation",
      "verification",
      "ranking",
      "evolution",
    ].includes(r.target),
  );
  if (reco) {
    const candidate = phaseToAgent(reco.target);
    const hasHeadroom = candidate !== "GenerationAgent" || hasGenerationHeadroom(s, run);
    // A retrieval recommendation is unsatisfiable once every required provider
    // is already covered: coverage-aware retrieval correctly re-queries nothing,
    // so the pass stores 0 sources, re-emits the same "few new sources" advice,
    // and the supervisor schedules it again — a no-op loop that burns the
    // iteration budget. Observed 2026-08-25 (run cmt8n5d2j…): 11 retrieval
    // passes, 10 of them issuing zero queries, ending in max_iterations. This
    // is an interaction between coverage gating and the pre-existing
    // recommendation path, not a fault in either alone.
    // …unless the recommendation carries genuinely new questions. A request
    // like "I need evidence on temporal-reasoning benchmarks" is satisfiable
    // even when every provider is "covered", because covered means "asked the
    // planned queries", not "can never be asked anything again".
    const retrievalUnsatisfiable =
      candidate === "LiteratureRetrievalAgent" &&
      !reco.hasNewQueries &&
      providersNeedingRetrieval((await assessSourceCoverage(run)).coverage).length === 0;
    if (!isDisabled(candidate) && hasHeadroom && !retrievalUnsatisfiable) {
      return schedule(candidate, reco.target, `Recommendation from ${reco.fromAgent}: ${reco.rationale}`);
    }
  }

  // Periodic completion assessment.
  const latestAssessment = await prisma.completionAssessment.findFirst({
    where: { runId: run.id },
    orderBy: { createdAt: "desc" },
  });
  // Bounded: re-assessing forever is not a strategy. Previously any
  // `isComplete === false` returned assess_completion again, so a run the
  // assessor was never going to be satisfied with looped on paid assessment
  // calls until max_iterations — and the recovery logic further down (which
  // exists precisely to act on an incomplete assessment) was unreachable dead
  // code. Observed 2026-08-25 (run cmt8km141000112fai51s73i9): 13 consecutive
  // CompletionAssessor calls, all isComplete=false, then max_iterations.
  const assessmentCount = await prisma.completionAssessment.count({ where: { runId: run.id } });
  const needsAssess =
    !latestAssessment || (latestAssessment.isComplete === false && assessmentCount < MAX_COMPLETION_ASSESSMENTS);
  if (needsAssess) {
    return {
      kind: "assess_completion",
      reason: "Determine whether the run satisfies completion criteria.",
    };
  }

  if (s.completionPassed && !s.finalReportExists) {
    return { kind: "produce_final_report", reason: "Completion criteria met; produce final report." };
  }

  if (s.finalReportExists) {
    return { kind: "stop", status: "completed", reason: "Final report exists and completion passed." };
  }

  // If we got here, the latest assessment said incomplete — re-loop with another retrieval or generation pass.
  if (latestAssessment) {
    const missing = (latestAssessment.missingWork as unknown as string[] | undefined) ?? [];
    const next =
      (latestAssessment.recommendedNextTasks as unknown as { agent?: string; reason?: string }[] | undefined) ?? [];
    // `isDisabled`, not the raw `s.disabledAgents`. Every other site in this
    // function goes through the local set, which carries the agents the
    // stagnation guard switched off a few lines above. Reading the raw set
    // here let the completion-assessor recovery path re-schedule
    // LiteratureRetrievalAgent one step after `stagnation_detected` fired and
    // the log said acquisition agents were disabled — resuming exactly the
    // budget-burning loop the guard exists to end, while claiming it was off.
    const candidate = next.find(
      (n) =>
        n.agent &&
        isScientist(n.agent) &&
        !isDisabled(n.agent as SupervisorScientistName) &&
        (n.agent !== "GenerationAgent" || hasGenerationHeadroom(s, run)),
    );
    if (candidate?.agent) {
      const agentName = candidate.agent as SupervisorScientistName;
      return schedule(
        agentName,
        agentToPhase(agentName),
        candidate.reason ?? "Completion assessor recommended this agent.",
      );
    }
    if (missing.some((m) => /retriev/i.test(m)) && !isDisabled("LiteratureRetrievalAgent")) {
      return schedule(
        "LiteratureRetrievalAgent",
        "literature_retrieval",
        "Completion assessor flagged insufficient sources.",
      );
    }
    if (missing.some((m) => /evolve|evolution|specific/i.test(m)) && !isDisabled("EvolutionAgent")) {
      return schedule("EvolutionAgent", "evolution", "Completion assessor flagged need for more evolution.");
    }
    if (
      missing.some((m) => /diversit|cluster|underexplored/i.test(m)) &&
      !isDisabled("GenerationAgent") &&
      hasGenerationHeadroom(s, run)
    ) {
      return schedule("GenerationAgent", "generation", "Completion assessor flagged diversity gap; generate more.");
    }
  }

  // Fall through: produce report rather than loop forever if everything else is disabled.
  if (!s.finalReportExists) {
    return { kind: "produce_final_report", reason: "All gates passed or disabled; producing final report." };
  }
  return { kind: "stop", status: "completed", reason: "Nothing left to do." };
}

/**
 * V1b postmortem (docs/postmortems/2026-08-24-pilot-v1b.md §5): every
 * recommendation-honoring path below can propose GenerationAgent regardless
 * of how many hypotheses already exist. When the run is already at
 * maxHypotheses, GenerationAgent itself correctly generates 0 new ones and
 * fails its own "at least 3" completion check — but nothing stopped the
 * supervisor from rescheduling it again immediately, in a tight loop that
 * only stopped because max_iterations happened to fire. This guard makes
 * "no headroom left" a scheduling precondition, not just a downstream
 * failure the circuit breaker has to absorb.
 */
function hasGenerationHeadroom(s: SupervisorState, run: ResearchRun): boolean {
  return s.hypothesisCount < run.maxHypotheses;
}

function shouldAttemptDomain(run: ResearchRun): boolean {
  const cfg = (run.sourceConfig as Record<string, { enabled?: boolean }> | null) ?? {};
  const enabled = (id: string) => cfg?.[id]?.enabled === true;
  return enabled("chembl") || enabled("uniprot") || enabled("alphafold");
}

function isScientist(name: string): name is SupervisorScientistName {
  return [
    "InitializerAgent",
    "LiteratureRetrievalAgent",
    "DomainRetrievalAgent",
    "GenerationAgent",
    "ProximityAgent",
    "ReflectionAgent",
    "VerificationAgent",
    "RankingAgent",
    "EvolutionAgent",
    "MetaReviewAgent",
  ].includes(name);
}

function phaseToAgent(phase: string): SupervisorScientistName {
  switch (phase) {
    case "literature_retrieval":
      return "LiteratureRetrievalAgent";
    case "domain_retrieval":
      return "DomainRetrievalAgent";
    case "generation":
      return "GenerationAgent";
    case "verification":
      return "VerificationAgent";
    case "ranking":
      return "RankingAgent";
    case "evolution":
      return "EvolutionAgent";
    default:
      return "ReflectionAgent";
  }
}

function agentToPhase(agent: SupervisorScientistName): string {
  switch (agent) {
    case "InitializerAgent":
      return "initializing";
    case "LiteratureRetrievalAgent":
      return "literature_retrieval";
    case "DomainRetrievalAgent":
      return "domain_retrieval";
    case "GenerationAgent":
      return "generation";
    case "ProximityAgent":
      return "clustering";
    case "ReflectionAgent":
      return "reflection";
    case "VerificationAgent":
      return "verification";
    case "RankingAgent":
      return "ranking";
    case "EvolutionAgent":
      return "evolution";
    case "MetaReviewAgent":
      return "meta_review";
  }
}
