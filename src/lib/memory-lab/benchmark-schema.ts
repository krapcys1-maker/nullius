/**
 * Benchmark schema — TYPES ONLY (contract §13-16, §27). No execution logic
 * lives here and no benchmark run happens as part of this task (contract
 * §21/§34: infrastructure + readiness, not a paid scientific benchmark).
 * These shapes exist so a future task that DOES run a benchmark has a
 * frozen, reviewable contract to implement against instead of improvising
 * one under time pressure. See docs/memory-lab/BENCHMARK_DESIGN.md.
 */

/** Contract §16 — tag every task with a regime, never just one aggregate score. */
export type BenchmarkRegime =
  | "SINGLE_HOP"
  | "MULTI_HOP"
  | "TEMPORAL"
  | "SUPERSESSION"
  | "CONTRADICTION"
  | "PROVENANCE"
  | "FAILURE_RECALL"
  | "DECISION_RATIONALE"
  | "DEPENDENCY"
  | "ENTITY_ASSOCIATION"
  | "DUPLICATE_WORK"
  | "DISTRACTION"
  | "LONG_TAIL"
  | "STALE_STATE";

/** Contract §15 — one evaluation task, derived from real project history but frozen before any retrieval system sees it (no gold-aware retrieval). */
export interface BenchmarkTask {
  taskId: string;
  regime: BenchmarkRegime;
  difficulty: "EASY" | "MEDIUM" | "HARD";
  /** The question/prompt posed to the system under test. */
  prompt: string;
  /** dedupHash values (or snapshot record ids) a correct answer must draw on. */
  requiredFacts: string[];
  /** What the system must believe is CURRENTLY true, distinct from historically true — the core of TEMPORAL/STALE_STATE/SUPERSESSION regimes. */
  requiredTemporalState: string;
  /** dedupHash values of facts that were once true but have since been superseded — citing these as current is a failure. */
  supersededFacts: string[];
  /** dedupHash values of NEGATIVE_EVIDENCE / failure-mode records relevant to this task. */
  relevantFailures: string[];
  /** dedupHash of the decision record this task's answer causally depends on, if any. */
  decisionDependency: string | null;
  /** The evidence a grader checks the answer against. */
  goldEvidence: string[];
  /** Free-text description of what counts as a correct/passing answer — read by the judge, never by the system under test. */
  evaluationCriteria: string;
}

/** Contract §13 Mode A — identical frozen snapshot, identical frozen task set, A vs B. Measures representation/retrieval quality. */
export interface StaticBenchmarkMetrics {
  retrievalHitRate: number;
  currentStateAccuracy: number;
  decisionRecallRate: number;
  failureRecallRate: number;
  supersessionCorrectnessRate: number;
  provenanceRecoveryRate: number;
  dependencyRecoveryRate: number;
  reasonForDecisionRecallRate: number;
  duplicateResearchDetectionRate: number;
  avgContextTokens: number;
  avgLatencyMs: number;
  totalModelTokens: number;
  totalCostUsd: number;
}

/** Contract §13 Mode B — A and B start from the same snapshot, then work independently over the same sequential workload; measured after N steps. */
export interface LongitudinalBenchmarkMetrics {
  repeatedMistakes: number;
  duplicateWorkInstances: number;
  staleDecisionsUsed: number;
  supersededFactsUsedAsCurrent: number;
  dependencyFailures: number;
  missedNegativeEvidence: number;
  taskCompletionIterations: number;
  contextTokensTotal: number;
  totalCostUsd: number;
  avgLatencyMs: number;
  finalTaskSuccessRate: number;
  /** Free-form, since "accumulated memory quality" isn't a single number by design (contract §14: no single aggregate score). */
  accumulatedMemoryQualityNotes: string;
}

/** Contract §27 — everything that must be pinned before any future paid comparison run, so no tuning-on-eval-set can happen after the fact. */
export interface BenchmarkFreezeConfig {
  snapshotId: string;
  taskSetVersion: string;
  readerModel: string;
  readerPrompt: string;
  temperature: number;
  maxTokens: number;
  judgeModel: string;
  judgePrompt: string;
  memoryConfigA: Record<string, unknown>;
  memoryConfigB: Record<string, unknown>;
  retrievalLimit: number;
  contextTokenBudget: number;
  /** Absent when a run has no meaningful seed (e.g. purely deterministic tasks). */
  randomSeed?: number;
  costCapUsd: number;
  stopRules: string[];
  frozenAt: string;
}
