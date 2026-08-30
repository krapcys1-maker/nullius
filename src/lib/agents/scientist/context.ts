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
     * queries.
     *
     * The mechanism now lives in src/lib/agents/core/requested-queries.ts
     * (pendingRequestedQueries reads these off `recommendation` events) and is
     * exercised by tests/query-is-not-prose.test.ts. This comment used to cite
     * docs/postmortems/2026-08-25-inquiry-loop.md, which does not exist in
     * docs/postmortems/ — a citation to a file nobody can open is a claim of
     * evidence that isn't there, which is the thing this codebase is auditing
     * itself for.
     *
     * Optional on purpose, and the ambiguity is real: an agent that omits
     * `queries` is indistinguishable from one that has nothing to ask. The
     * consumer is safe either way — hasPendingQueries() returns false for a
     * missing array and the supervisor simply does not schedule a retrieval
     * pass — but no agent's "I found no follow-up worth searching" is recorded
     * anywhere as a decision. Making it a required field is an agent-contract
     * change across ten call sites; see the audit report rather than reading
     * this absence as a covered case.
     */
    queries?: string[];
  }[];
}
