import type { AgentSession, ResearchRun } from "@prisma/client";

export interface AgentInvocation<Extra = Record<string, unknown>> {
  run: ResearchRun;
  session: AgentSession;
  task: { id: string; runId: string; sessionId: string };
  /** AbortSignal that every model/tool call should honor. */
  signal?: AbortSignal;
  /** Optional extras passed by the harness (e.g. partial-report flag). */
  partial?: boolean;
  limitReason?: string;
  extras?: Extra;
}

export interface AgentExecResult<T = unknown> {
  output: T;
  summary: string;
  recommendations?: {
    kind: "phase" | "action";
    target: string;
    rationale: string;
    fromAgent: string;
    /**
     * Concrete follow-up searches this agent wants run, as structured data.
     *
     * Without this the inquiry loop was open: ReflectionAgent produced
     * `retrievalNeeded` ("Empirical evaluations of bitemporal knowledge graph
     * memory for LLM agents", …) and ProximityAgent produced underexplored
     * areas, both of which were flattened into the `rationale` STRING and used
     * only as a human-readable scheduling reason. LiteratureRetrievalAgent
     * reads its queries from `constraints.retrievalPlan.queries` — a list
     * fixed at initialization — so the requested topics were never searched.
     * The run asked exactly the right question and then re-ran its original
     * queries. See docs/postmortems/2026-08-25-inquiry-loop.md.
     */
    queries?: string[];
  }[];
}
