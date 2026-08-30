import { prisma } from "@/lib/db/prisma";
import type { SupervisorScientistName } from "./supervisor";

/**
 * Pre-dispatch budget reservation.
 *
 * The existing gate (harness.ts) compares money *already spent* against the
 * cap once per supervisor iteration, then dispatches whatever comes next. It
 * has no idea what that next task will cost, so a task can start with a
 * fraction of a cent of headroom and spend orders of magnitude more.
 *
 * Observed 2026-08-25: spend was $0.1299 against a $0.1293 cap when
 * MetaReviewAgent was dispatched; that single ~6.5-minute call settled at
 * $0.1509. The cap was already exceeded at dispatch time and the gate still
 * let a large call begin. See docs/postmortems/2026-08-25-incomplete-source-coverage.md (Q9).
 *
 * This estimates the next task's cost from that agent's own observed history
 * (and a conservative default when it has none) and refuses to start it when
 * the estimate does not fit in the remaining headroom. It never raises a
 * budget — it only declines to start work that would blow through one.
 */

/**
 * Conservative per-agent defaults, used only until a run has real observations
 * for that agent. Deliberately biased high: under-estimating causes the exact
 * overshoot this module exists to prevent, while over-estimating only defers
 * a task to a run with more headroom.
 */
const DEFAULT_COST_ESTIMATE_USD: Record<string, number> = {
  InitializerAgent: 0.01,
  LiteratureRetrievalAgent: 0.001,
  DomainRetrievalAgent: 0.001,
  GenerationAgent: 0.02,
  ProximityAgent: 0.005,
  ReflectionAgent: 0.01,
  VerificationAgent: 0.02,
  RankingAgent: 0.025,
  EvolutionAgent: 0.025,
  CompletionAssessorAgent: 0.01,
  MetaReviewAgent: 0.025,
};

const FALLBACK_ESTIMATE_USD = 0.02;

/**
 * Safety multiplier on the historical mean. Agent cost varies run to run with
 * corpus and hypothesis-count; the mean alone systematically under-predicts
 * the expensive tail that actually breaches a cap.
 */
const ESTIMATE_SAFETY_FACTOR = 1.5;

/**
 * What one model call with no recorded usage is charged when estimating.
 *
 * Must stay identical to `UNKNOWN_CALL_COST_FLOOR_USD` in src/lib/runs/service.ts,
 * which is what the run's *actual* spend accounting charges such a call. The
 * two numbers answer the same question — "what did a call we have no usage for
 * cost?" — and if they disagree the gate is estimating against a different run
 * than the one the accountant is billing.
 */
const UNKNOWN_CALL_COST_FLOOR_USD = 0.002;

export interface CostEstimate {
  agentName: string;
  estimateUsd: number;
  basis: "observed" | "default";
  observedCalls: number;
  /**
   * Calls in the observation set whose usage was never reported, charged at
   * UNKNOWN_CALL_COST_FLOOR_USD. A high count means the estimate rests on a
   * floor rather than on measurement.
   */
  unpricedCalls: number;
}

/**
 * Estimates what one more dispatch of `agentName` will cost in this run,
 * preferring that agent's own observed per-task cost in this run over the
 * static default.
 *
 * Unpriced calls are included at a floor rather than excluded.
 *
 * The previous query filtered them out with `estimatedCostUsd: { not: null }`.
 * A NULL there does not mean the call was free — it means the provider never
 * returned usage, which is what an abort (the Stop button) or an error after
 * the prompt was already read produces. getModelCostUsd() charges every one of
 * those a $0.002 floor precisely because "charging it zero is the one answer
 * guaranteed to be wrong"; this function then dropped the same rows entirely,
 * so the spend accountant and the pre-dispatch gate disagreed about the same
 * calls. An agent whose dispatches keep being aborted mid-flight presented as
 * either "no history, use the default" or an `observed` estimate computed from
 * whichever minority of its calls happened to report tokens — an under-estimate
 * carrying the word "observed", which is the label that stops anyone looking
 * further.
 */
export async function estimateTaskCostUsd(runId: string, agentName: string): Promise<CostEstimate> {
  const calls = await prisma.modelCall.findMany({
    where: { runId, agentName },
    select: { estimatedCostUsd: true, taskId: true },
  });

  if (calls.length === 0) {
    return {
      agentName,
      estimateUsd: DEFAULT_COST_ESTIMATE_USD[agentName] ?? FALLBACK_ESTIMATE_USD,
      basis: "default",
      observedCalls: 0,
      unpricedCalls: 0,
    };
  }

  // Group by task so multi-call agents (e.g. RankingAgent's debate rounds) are
  // estimated per *dispatch*, not per individual model call.
  const perTask = new Map<string, number>();
  let unpricedCalls = 0;
  for (const c of calls) {
    const key = c.taskId ?? "unknown";
    const cost = c.estimatedCostUsd;
    if (cost == null) unpricedCalls++;
    perTask.set(key, (perTask.get(key) ?? 0) + (cost ?? UNKNOWN_CALL_COST_FLOOR_USD));
  }
  const totals = [...perTask.values()];
  const mean = totals.reduce((a, b) => a + b, 0) / totals.length;
  const max = Math.max(...totals);

  // Use the worse of (mean x safety) and the observed max: a single prior
  // expensive dispatch is direct evidence this agent can cost that much again.
  //
  // Floored at the static default when the whole observation set is unpriced.
  // Otherwise an agent every one of whose calls aborted would be estimated at
  // a few tenths of a cent and wave through a dispatch that has never once been
  // measured — the emptiest possible evidence base producing the most
  // permissive possible answer.
  const observed = Math.max(mean * ESTIMATE_SAFETY_FACTOR, max);
  const allUnpriced = unpricedCalls === calls.length;
  const staticDefault = DEFAULT_COST_ESTIMATE_USD[agentName] ?? FALLBACK_ESTIMATE_USD;

  return {
    agentName,
    estimateUsd: allUnpriced ? Math.max(observed, staticDefault) : observed,
    basis: "observed",
    observedCalls: calls.length,
    unpricedCalls,
  };
}

export interface BudgetCheck {
  allowed: boolean;
  estimate: CostEstimate;
  spentUsd: number;
  remainingUsd: number;
  reason?: string;
}

/**
 * Decides whether `agentName` may start given the run's remaining headroom.
 * `maxModelCostUsd == null` means no cap configured, so everything is allowed.
 */
export async function canAffordTask(
  runId: string,
  agentName: SupervisorScientistName | string,
  maxModelCostUsd: number | null,
  spentUsd: number,
): Promise<BudgetCheck> {
  const estimate = await estimateTaskCostUsd(runId, agentName);
  if (maxModelCostUsd == null) {
    return { allowed: true, estimate, spentUsd, remainingUsd: Infinity };
  }
  const remainingUsd = maxModelCostUsd - spentUsd;
  if (estimate.estimateUsd > remainingUsd) {
    return {
      allowed: false,
      estimate,
      spentUsd,
      remainingUsd,
      reason: `${agentName} is estimated at $${estimate.estimateUsd.toFixed(4)} (${estimate.basis}) but only $${remainingUsd.toFixed(4)} of the $${maxModelCostUsd.toFixed(4)} budget remains.`,
    };
  }
  return { allowed: true, estimate, spentUsd, remainingUsd };
}
