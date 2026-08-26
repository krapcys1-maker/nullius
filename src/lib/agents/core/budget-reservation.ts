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

export interface CostEstimate {
  agentName: string;
  estimateUsd: number;
  basis: "observed" | "default";
  observedCalls: number;
}

/**
 * Estimates what one more dispatch of `agentName` will cost in this run,
 * preferring that agent's own observed per-task cost in this run over the
 * static default.
 */
export async function estimateTaskCostUsd(runId: string, agentName: string): Promise<CostEstimate> {
  const calls = await prisma.modelCall.findMany({
    where: { runId, agentName, estimatedCostUsd: { not: null } },
    select: { estimatedCostUsd: true, taskId: true },
  });

  if (calls.length === 0) {
    return {
      agentName,
      estimateUsd: DEFAULT_COST_ESTIMATE_USD[agentName] ?? FALLBACK_ESTIMATE_USD,
      basis: "default",
      observedCalls: 0,
    };
  }

  // Group by task so multi-call agents (e.g. RankingAgent's debate rounds) are
  // estimated per *dispatch*, not per individual model call.
  const perTask = new Map<string, number>();
  for (const c of calls) {
    const key = c.taskId ?? "unknown";
    perTask.set(key, (perTask.get(key) ?? 0) + (c.estimatedCostUsd ?? 0));
  }
  const totals = [...perTask.values()];
  const mean = totals.reduce((a, b) => a + b, 0) / totals.length;
  const max = Math.max(...totals);

  // Use the worse of (mean x safety) and the observed max: a single prior
  // expensive dispatch is direct evidence this agent can cost that much again.
  return {
    agentName,
    estimateUsd: Math.max(mean * ESTIMATE_SAFETY_FACTOR, max),
    basis: "observed",
    observedCalls: calls.length,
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
