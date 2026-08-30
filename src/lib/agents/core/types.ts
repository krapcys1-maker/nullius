import type {
  AgentSession,
  AgentTask,
  ResearchRun,
} from "@prisma/client";

/**
 * NOTE: nothing in src/ or app/ imports this module (verified 2026-08-30 —
 * `PHASES`, `Phase`, `AgentRecommendation`, `AgentRunResult` and `AgentContext`
 * have zero importers). The live equivalents of the last three are
 * `AgentExecResult` and `AgentInvocation` in
 * src/lib/agents/scientist/context.ts, and those are what every agent actually
 * uses.
 *
 * Kept rather than deleted because a phase vocabulary is worth having in one
 * place — but treat it as a hazard, not as API: two structurally similar
 * definitions of the same concept, one of them unmaintained, is how a fixed
 * defect gets reintroduced by an import that type-checks. Before importing
 * anything from here, check whether context.ts already defines it.
 */

/**
 * Phase = which stage of the research loop we're currently in. Used for UI
 * display, completion gating, and supervisor decisioning.
 */
export const PHASES = [
  "initializing",
  "literature_retrieval",
  "domain_retrieval",
  "generation",
  "clustering",
  "reflection",
  "verification",
  "ranking",
  "evolution",
  "completion_assessment",
  "meta_review",
  "final_report",
  "completed",
] as const;

export type Phase = (typeof PHASES)[number];

export interface AgentRecommendation {
  /** A phase or specific action the recommending agent thinks should happen next. */
  kind: "phase" | "action";
  target: string;
  rationale: string;
  fromAgent: string;
  /**
   * Concrete follow-up searches, mirroring `AgentExecResult` in
   * src/lib/agents/scientist/context.ts.
   *
   * Present here only so the two definitions cannot diverge back into the
   * inquiry-loop defect: the live type gained `queries` after a run flattened
   * ReflectionAgent's requested searches into the `rationale` string and then
   * re-ran its original queries. This copy did not, so an agent that imported
   * the wrong `AgentRecommendation` would have lost them again with no type
   * error to say so. See context.ts for the full account.
   */
  queries?: string[];
}

export interface AgentRunResult<T = unknown> {
  /** Agent's primary output, persisted as part of AgentTask.output. */
  output: T;
  /** Soft signals to the SupervisorAgent. */
  recommendations?: AgentRecommendation[];
  /** Human-readable summary, persisted as an AgentEvent and surfaced in the UI. */
  summary: string;
}

export interface AgentContext {
  run: ResearchRun;
  session: AgentSession;
  task: AgentTask;
}
