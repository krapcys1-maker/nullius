import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/db/prisma", () => {
  return {
    prisma: {
      agentTask: { count: vi.fn(), findMany: vi.fn() },
      hypothesis: { count: vi.fn(), findMany: vi.fn() },
      finalReport: { findFirst: vi.fn() },
      completionAssessment: { findFirst: vi.fn(), count: vi.fn() },
      // Evidence-freshness gates: re-verify / re-rank when new material landed.
      sourceDocument: { count: vi.fn() },
      evidence: { count: vi.fn() },
      agentEvent: { findMany: vi.fn(), findFirst: vi.fn() },
      // Durable log of searches actually issued — the supervisor reads it to
      // tell a live follow-up request from a spent one.
      toolCall: { findMany: vi.fn() },
    },
  };
});
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn() }));

// Stagnation is computed from durable rows, which this file mocks away. Mocked
// as its own module so the existing cases keep exercising exactly what they
// exercised before — the default verdict is "healthy" and the guard never
// fires — while the two cases at the bottom can turn it on deliberately.
vi.mock("@/lib/agents/core/stagnation", () => ({
  assessRunStagnation: vi.fn(async () => ({
    stagnating: false,
    reason: "knowledge grew within the last 3 step(s)",
    stepsSinceProgress: 0,
    nPoints: 8,
    lastProgressAtStep: 8,
    totals: { sources: 20, groundedEvidence: 12, hypotheses: 4 },
  })),
}));

import { pickNextAction } from "@/lib/agents/core/supervisor";
import { prisma } from "@/lib/db/prisma";
import { assessRunStagnation } from "@/lib/agents/core/stagnation";

const baseRun = {
  id: "r1",
  researchGoal: "test",
  maxIterations: 25,
  maxRuntimeMinutes: 60,
  maxSources: 50,
  maxHypotheses: 20,
  status: "running",
  sourceConfig: {},
  constraints: {},
  disabledAgents: [] as string[],
  skipCurrent: false,
} as unknown as import("@prisma/client").ResearchRun;

const baseSession = {
  id: "s1",
  runId: "r1",
  iterationCount: 0,
  status: "active",
} as unknown as import("@prisma/client").AgentSession;

function stubCounts(opts: {
  init?: number;
  lit?: number;
  domain?: number;
  reflection?: number;
  verification?: number;
  ranking?: number;
  evolution?: number;
  hypotheses?: number;
  topHypotheses?: number;
  clusterCount?: number;
  recommendations?: { target: string; fromAgent: string; message: string; queries?: string[] }[];
  executedQueries?: string[];
}) {
  const taskCount = vi.mocked(prisma.agentTask.count);
  // Order in supervisor's Promise.all:
  //   init, lit, domain, hypothesisCount (separate), reflection,
  //   verification, ranking, evolution, finalReport, latestAssessment,
  //   recommendations.
  taskCount.mockResolvedValueOnce(opts.init ?? 0);
  taskCount.mockResolvedValueOnce(opts.lit ?? 0);
  taskCount.mockResolvedValueOnce(opts.domain ?? 0);
  vi.mocked(prisma.hypothesis.count).mockResolvedValueOnce(opts.hypotheses ?? 0);
  taskCount.mockResolvedValueOnce(opts.reflection ?? 0);
  taskCount.mockResolvedValueOnce(opts.verification ?? 0);
  taskCount.mockResolvedValueOnce(opts.ranking ?? 0);
  taskCount.mockResolvedValueOnce(opts.evolution ?? 0);
  // topHypothesisCount and clusterCount queries both call hypothesis.count
  vi.mocked(prisma.hypothesis.count).mockResolvedValueOnce(opts.topHypotheses ?? 0);
  vi.mocked(prisma.hypothesis.count).mockResolvedValueOnce(opts.clusterCount ?? 0);
  vi.mocked(prisma.finalReport.findFirst).mockResolvedValue(null);
  vi.mocked(prisma.completionAssessment.findFirst).mockResolvedValue(null);
  vi.mocked(prisma.agentEvent.findMany).mockResolvedValue(
    (opts.recommendations ?? []).map((r) => ({
      agentName: r.fromAgent,
      message: r.message,
      payload: { kind: "phase", target: r.target, ...(r.queries ? { queries: r.queries } : {}) },
    })) as never,
  );
  // No failure history by default — the circuit breaker (scheduleOrBlock)
  // should be a no-op for these gate-selection tests unless a test opts in.
  vi.mocked(prisma.agentTask.findMany).mockResolvedValue([] as never);
  // Healthy by default, set here rather than in the vi.mock factory because
  // the reset between tests wipes factory implementations. Every gate-selection
  // case below therefore behaves exactly as it did before the guard existed.
  vi.mocked(assessRunStagnation).mockResolvedValue({
    stagnating: false,
    reason: "knowledge grew within the last 3 step(s)",
    stepsSinceProgress: 0,
    nPoints: 8,
    lastProgressAtStep: 8,
    totals: { sources: 20, groundedEvidence: 12, hypotheses: 4 },
  } as never);
  // No circuit_reset event by default — getConsecutiveFailureInfo's reset
  // boundary should be a no-op for these tests unless one opts in.
  vi.mocked(prisma.agentEvent.findFirst).mockResolvedValue(null);
  // Nothing arrived after any stage by default, so the freshness gates are
  // inert unless a test opts in.
  vi.mocked(prisma.sourceDocument.count).mockResolvedValue(0);
  vi.mocked(prisma.evidence.count).mockResolvedValue(0);
  vi.mocked(prisma.toolCall.findMany).mockResolvedValue(
    (opts.executedQueries ?? []).map((q) => ({ input: { query: q } })) as never,
  );
}

beforeEach(() => {
  // resetAllMocks (not clearAllMocks): pickNextAction's early-return branches
  // mean some tests never consume every mockResolvedValueOnce queued by
  // stubCounts (e.g. hypothesisCount===0 returns before clusterCount is
  // read) — clearAllMocks leaves that leftover queued value to leak into
  // the next test's first call to the same mock. resetAllMocks drains it.
  vi.resetAllMocks();
});

describe("supervisor.pickNextAction", () => {
  it("schedules InitializerAgent when not initialized", async () => {
    stubCounts({});
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("schedule");
    if (action.kind === "schedule") expect(action.agentName).toBe("InitializerAgent");
  });

  it("schedules LiteratureRetrieval after initialization", async () => {
    stubCounts({ init: 1 });
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("schedule");
    if (action.kind === "schedule") expect(action.agentName).toBe("LiteratureRetrievalAgent");
  });

  it("schedules Generation after retrieval", async () => {
    stubCounts({ init: 1, lit: 1 });
    const action = await pickNextAction(baseRun, baseSession);
    if (action.kind === "schedule") expect(action.agentName).toBe("GenerationAgent");
  });

  it("honors disabledAgents and skips to the next gate", async () => {
    stubCounts({ init: 1 });
    const run = {
      ...baseRun,
      disabledAgents: ["LiteratureRetrievalAgent"],
    } as unknown as import("@prisma/client").ResearchRun;
    const action = await pickNextAction(run, baseSession);
    expect(action.kind).toBe("schedule");
    if (action.kind === "schedule") {
      expect(action.agentName).toBe("GenerationAgent");
    }
  });
});

/**
 * Fabricates the shape getConsecutiveFailureInfo's query selects, most-recent
 * first (matching its `orderBy: { createdAt: "desc" }`). createdAt is only
 * needed by tests that also stub a circuit_reset event (the reset-boundary
 * check compares against it) — omitted elsewhere, matching every other test
 * in this file that never sets it.
 */
function failedTasks(kind: "deterministic" | "transient", fingerprint: string, n: number, createdAt?: Date) {
  return Array.from({ length: n }, () => ({
    status: "failed",
    failureKind: kind,
    failureFingerprint: fingerprint,
    createdAt,
  }));
}

describe("supervisor.pickNextAction — circuit breaker", () => {
  // Pilot v0 regression: GenerationAgent failed 18/18 times with the same
  // truncation fingerprint and the supervisor kept rescheduling it anyway.
  // See docs/postmortems/2026-08-24-pilot-v0.md.

  it("[A] blocks scheduling after 3 consecutive deterministic failures with the same fingerprint", async () => {
    stubCounts({ init: 1, lit: 1 }); // would otherwise schedule GenerationAgent
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(
      failedTasks("deterministic", "GenerationAgent|schema|TRUNCATED_BEFORE_JSON|3000", 3) as never,
    );
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("blocked");
    if (action.kind === "blocked") expect(action.agentName).toBe("GenerationAgent");
  });

  it("[C] a blocked agent is not immediately rescheduled on the next tick", async () => {
    // Same setup as [A]; asserting the action is NOT "schedule" (i.e. the
    // supervisor doesn't just try the identical doomed call again).
    stubCounts({ init: 1, lit: 1 });
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(
      failedTasks("deterministic", "GenerationAgent|schema|TRUNCATED_BEFORE_JSON|3000", 3) as never,
    );
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).not.toBe("schedule");
  });

  it("still schedules after only 2 consecutive deterministic failures (below the open threshold)", async () => {
    stubCounts({ init: 1, lit: 1 });
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(
      failedTasks("deterministic", "GenerationAgent|schema|TRUNCATED_BEFORE_JSON|3000", 2) as never,
    );
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("schedule");
  });

  it("[B] transient failures get a higher open threshold than deterministic ones", async () => {
    stubCounts({ init: 1, lit: 1 });
    // 3 consecutive transient failures — below the transient threshold (5),
    // above the deterministic one (3). Must still schedule: transient errors
    // (network hiccups, provider 5xx) deserve more retry slack since they
    // may resolve without any config change.
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(
      failedTasks("transient", "GenerationAgent|transient|FetchError|socket hang up", 3) as never,
    );
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("schedule");
  });

  it("[B] a differing fingerprint resets the same-fingerprint streak", async () => {
    stubCounts({ init: 1, lit: 1 });
    // Most-recent-first: 2 failures with fingerprint B, 1 older with A. The
    // streak stops at 2 (fingerprint B) rather than walking into A, and the
    // total (3) is still inside the stage budget, so another attempt is due.
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue([
      ...failedTasks("deterministic", "fingerprint-B", 2),
      ...failedTasks("deterministic", "fingerprint-A", 1),
    ] as never);
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("schedule"); // 2 < deterministic threshold of 3
  });

  // [2026-08-25] Validation run #3: the same-fingerprint reset above is what
  // let the InitializerAgent defect run unchecked — it alternated between
  // TRUNCATED_BEFORE_JSON and SCHEMA_MISMATCH, so the streak never reached 3
  // and four failed tasks produced two separate "failed 2x" warnings. An agent
  // that has failed this many times in a row must stop regardless of how its
  // failures are labelled.
  it("[B2] blocks once the stage failure budget is spent, however the fingerprints alternate", async () => {
    stubCounts({ init: 1, lit: 1 });
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue([
      ...failedTasks("deterministic", "fingerprint-B", 2),
      ...failedTasks("deterministic", "fingerprint-A", 5),
    ] as never);
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("blocked");
  });

  it("a completed task resets the streak even if earlier failures would have opened the circuit", async () => {
    stubCounts({ init: 1, lit: 1 });
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue([
      { status: "completed", failureKind: null, failureFingerprint: null },
      ...failedTasks("deterministic", "GenerationAgent|schema|TRUNCATED_BEFORE_JSON|3000", 5),
    ] as never);
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("schedule");
  });

  // [2026-08-25] resetCircuitBreaker(): a circuit_reset event newer than the
  // failures clears the block through pickNextAction, not just at the
  // getConsecutiveFailureInfo unit level (see circuit-breaker.test.ts for
  // that). Built to resume run cmt8artz60001wwojguqdzky1 after fixing the
  // ReflectionAgent verifier bug.
  it("a circuit_reset event newer than the failures clears the block", async () => {
    stubCounts({ init: 1, lit: 1 });
    const before = new Date("2026-08-25T06:00:00Z");
    const after = new Date("2026-08-25T07:00:00Z");
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(
      failedTasks("deterministic", "GenerationAgent|schema|TRUNCATED_BEFORE_JSON|3000", 3, before) as never,
    );
    vi.mocked(prisma.agentEvent.findFirst).mockResolvedValue({ createdAt: after } as never);
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("schedule");
  });

  // [2026-08-25] Regression: the escape hatch added for the loop below became
  // its own loop. `hasNewQueries` meant "the payload has a queries array",
  // while literature.ts skips any query already in the ToolCall log — so a
  // spent recommendation looked actionable forever: schedule -> issue nothing
  // -> recommendation still standing -> schedule again. The supervisor and the
  // retrieval agent must read "still to search" from the same durable state.
  it("does not honor a retrieval recommendation whose queries have all already been searched", async () => {
    stubCounts({
      init: 1,
      lit: 1,
      hypotheses: 5,
      reflection: 1,
      verification: 1,
      ranking: 1,
      evolution: 1,
      clusterCount: 1,
      recommendations: [
        {
          target: "literature_retrieval",
          fromAgent: "CompletionAssessorAgent",
          message: "missing work",
          queries: ["personalized pagerank retrieval", "spreading activation memory"],
        },
      ],
      executedQueries: ["Personalized PageRank retrieval", "spreading   activation memory"],
    });
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue([
      {
        output: {
          providerCoverage: [
            { provider: "pubmed", attempted: true, completed: true, failed: false, documentsFound: 3 },
          ],
        },
      },
    ] as never);

    const action = await pickNextAction(baseRun, baseSession);
    if (action.kind === "schedule") {
      expect(action.agentName).not.toBe("LiteratureRetrievalAgent");
    }
  });

  // The other half of the contract: a genuinely unanswered question must still
  // reach retrieval even when every provider is nominally "covered" — covered
  // means "asked the planned queries", not "can never be asked anything else".
  it("honors a retrieval recommendation carrying a query that was never searched", async () => {
    stubCounts({
      init: 1,
      lit: 1,
      hypotheses: 5,
      reflection: 1,
      verification: 1,
      ranking: 1,
      evolution: 1,
      clusterCount: 1,
      recommendations: [
        {
          target: "literature_retrieval",
          fromAgent: "CompletionAssessorAgent",
          message: "missing work",
          queries: ["temporal knowledge graph benchmarks"],
        },
      ],
      executedQueries: ["personalized pagerank retrieval"],
    });
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue([
      {
        output: {
          providerCoverage: [
            { provider: "pubmed", attempted: true, completed: true, failed: false, documentsFound: 3 },
          ],
        },
      },
    ] as never);

    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("schedule");
    if (action.kind === "schedule") expect(action.agentName).toBe("LiteratureRetrievalAgent");
  });

  // [2026-08-25] Regression: coverage-aware retrieval correctly re-queries
  // nothing once every provider is covered, so a "few new sources, try again"
  // recommendation becomes unsatisfiable and the supervisor looped on it —
  // 11 retrieval passes, 10 issuing zero queries, ending in max_iterations.
  it("does not honor a retrieval recommendation when every required provider is already covered", async () => {
    stubCounts({
      init: 1,
      lit: 1,
      hypotheses: 5,
      reflection: 1,
      verification: 1,
      ranking: 1,
      evolution: 1,
      clusterCount: 1,
      recommendations: [
        { target: "literature_retrieval", fromAgent: "LiteratureRetrievalAgent", message: "Few new sources retrieved" },
      ],
    });
    // Every provider already completed -> providersNeedingRetrieval() is empty.
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue([
      {
        output: {
          providerCoverage: [
            { provider: "pubmed", attempted: true, completed: true, failed: false, documentsFound: 3 },
          ],
        },
      },
    ] as never);

    const action = await pickNextAction(baseRun, baseSession);
    if (action.kind === "schedule") {
      expect(action.agentName).not.toBe("LiteratureRetrievalAgent");
    }
  });

  it("a circuit_reset event OLDER than the failures does not clear the block", async () => {
    stubCounts({ init: 1, lit: 1 });
    const before = new Date("2026-08-25T06:00:00Z");
    const after = new Date("2026-08-25T07:00:00Z");
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(
      failedTasks("deterministic", "GenerationAgent|schema|TRUNCATED_BEFORE_JSON|3000", 3, after) as never,
    );
    vi.mocked(prisma.agentEvent.findFirst).mockResolvedValue({ createdAt: before } as never);
    const action = await pickNextAction(baseRun, baseSession);
    expect(action.kind).toBe("blocked");
  });
});

// [2026-08-25] Closing the inquiry loop only half worked without these gates:
// an agent could request follow-up evidence and the search would run, but
// verification was already gated shut by `verificationPasses === 0`, so the
// new sources landed where nothing could consume them. These assert the
// SUPERVISOR acts on staleness — the freshness module having correct logic is
// worthless if nothing calls it, which is exactly how query-variants.ts sat
// unused while the defect it fixed survived.
describe("supervisor.pickNextAction — evidence freshness gates", () => {
  const pastStages = {
    init: 1,
    lit: 1,
    hypotheses: 5,
    reflection: 1,
    verification: 1,
    ranking: 1,
    evolution: 1,
    clusterCount: 1,
  };

  /** A completed task for the freshness lookup; harmless to the circuit breaker. */
  function completedStage(at: string) {
    return [{ status: "completed", completedAt: new Date(at), createdAt: new Date(at), failureKind: null, failureFingerprint: null }];
  }

  it("re-schedules VerificationAgent when sources arrived after it last completed", async () => {
    stubCounts(pastStages);
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(completedStage("2026-08-25T10:00:00Z") as never);
    vi.mocked(prisma.sourceDocument.count).mockResolvedValue(3); // follow-up results

    const action = await pickNextAction(baseRun, baseSession);

    expect(action.kind).toBe("schedule");
    if (action.kind === "schedule") {
      expect(action.agentName).toBe("VerificationAgent");
      expect(action.reason).toContain("Re-verifying");
    }
  });

  it("does not re-verify when nothing new arrived", async () => {
    stubCounts(pastStages);
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(completedStage("2026-08-25T10:00:00Z") as never);
    vi.mocked(prisma.sourceDocument.count).mockResolvedValue(0);

    const action = await pickNextAction(baseRun, baseSession);

    if (action.kind === "schedule") expect(action.agentName).not.toBe("VerificationAgent");
  });

  it("re-schedules RankingAgent when evidence was created after the ranking", async () => {
    stubCounts(pastStages);
    vi.mocked(prisma.agentTask.findMany).mockResolvedValue(completedStage("2026-08-25T10:00:00Z") as never);
    vi.mocked(prisma.sourceDocument.count).mockResolvedValue(0); // verification is fresh
    vi.mocked(prisma.evidence.count).mockResolvedValue(4); // but new evidence exists

    const action = await pickNextAction(baseRun, baseSession);

    expect(action.kind).toBe("schedule");
    if (action.kind === "schedule") {
      expect(action.agentName).toBe("RankingAgent");
      expect(action.reason).toContain("Re-ranking");
    }
  });
});

describe("supervisor.pickNextAction — GenerationAgent headroom guard", () => {
  // Pilot v1b regression (docs/postmortems/2026-08-24-pilot-v1b.md §5):
  // ProximityAgent's "recommendMoreGeneration" fired after the run already
  // had maxHypotheses hypotheses. The supervisor honored the recommendation
  // anyway, rescheduling GenerationAgent 22 times in under a second (each
  // producing 0 new hypotheses and failing its own verifier) until the
  // unrelated max_iterations budget stopped it. hasGenerationHeadroom() must
  // block this at the scheduling decision, not rely on the downstream
  // failure + circuit breaker to absorb it.
  const atCapRun = { ...baseRun, maxHypotheses: 8 } as unknown as import("@prisma/client").ResearchRun;

  it("[I] does not honor a 'generation' recommendation when hypothesisCount >= maxHypotheses", async () => {
    stubCounts({
      init: 1,
      lit: 1,
      hypotheses: 8,
      reflection: 1,
      verification: 1,
      ranking: 1,
      evolution: 1,
      clusterCount: 1, // already clustered — don't re-trigger Proximity's own gate
      recommendations: [{ target: "generation", fromAgent: "ProximityAgent", message: "underexplored areas" }],
    });
    const action = await pickNextAction(atCapRun, baseSession);
    expect(action.kind).not.toBe("schedule");
    if (action.kind === "schedule") expect(action.agentName).not.toBe("GenerationAgent");
  });

  it("still honors a 'generation' recommendation when headroom remains", async () => {
    stubCounts({
      init: 1,
      lit: 1,
      hypotheses: 5, // below maxHypotheses: 8
      reflection: 1,
      verification: 1,
      ranking: 1,
      evolution: 1,
      clusterCount: 1,
      recommendations: [{ target: "generation", fromAgent: "ProximityAgent", message: "underexplored areas" }],
    });
    const action = await pickNextAction(atCapRun, baseSession);
    expect(action.kind).toBe("schedule");
    if (action.kind === "schedule") expect(action.agentName).toBe("GenerationAgent");
  });

  // Note: pickNextAction also has a second GenerationAgent-recommending path
  // (the `recommendedNextTasks`/`missing-work` fallback after "the latest
  // assessment said incomplete") guarded the same way — but that block sits
  // behind `needsAssess` returning early whenever isComplete !== true, and
  // when isComplete === true, produce_final_report/stop trigger first since
  // s.completionPassed reads the same assessment. It appears unreachable
  // under the current control flow regardless of this guard, pre-existing
  // and unrelated to this fix — guarded defensively above, not separately
  // tested here since there's no legitimate reachable state to construct.
});


/**
 * Run cmtaax6o2… (V5, 2026-08-26) completed 26 steps, last learned anything at
 * step 10, and spent the remaining sixteen re-confirming what it had — eight of
 * those were retrieval passes that fetched nothing at all. Two narrower guards
 * in this file already exist for two earlier no-op loops; V5 found a third way
 * through. These cover the general form.
 */
describe("a run that has stopped learning stops buying", () => {
  const stagnant = {
    stagnating: true,
    reason: "no new sources, grounded evidence or hypotheses for 16 consecutive completed step(s) — last growth at step 10",
    stepsSinceProgress: 16,
    nPoints: 26,
    lastProgressAtStep: 10,
    totals: { sources: 14, groundedEvidence: 11, hypotheses: 6 },
  };

  it("does not schedule retrieval again once the run has stagnated", async () => {
    vi.mocked(assessRunStagnation).mockResolvedValueOnce(stagnant as never);
    // Initialized, one retrieval pass done: without the guard this returns
    // LiteratureRetrievalAgent, which is precisely the pass that fetched
    // nothing eight times in a row.
    stubCounts({ init: 1, lit: 1 });

    const action = await pickNextAction(baseRun, baseSession);

    if (action.kind === "schedule") {
      expect(action.agentName).not.toBe("LiteratureRetrievalAgent");
      expect(action.agentName).not.toBe("DomainRetrievalAgent");
      expect(action.agentName).not.toBe("GenerationAgent");
      expect(action.agentName).not.toBe("EvolutionAgent");
    }
  });

  it("still lets a stagnant run reach a verdict rather than killing it", async () => {
    vi.mocked(assessRunStagnation).mockResolvedValueOnce(stagnant as never);
    stubCounts({ init: 1, lit: 1, hypotheses: 6, reflection: 1, verification: 1, ranking: 1, evolution: 1, clusterCount: 2 });

    const action = await pickNextAction(baseRun, baseSession);

    // Whatever it picks, it must not be a dead end: a run that stopped
    // learning must still be able to say what it found. Reporting nothing
    // would turn "we stopped learning" into "we produced nothing".
    expect(["schedule", "assess_completion", "final_report", "complete"]).toContain(action.kind);
  });

  it("actually reaches the stagnation check on every decision", async () => {
    // The gap V6 exposed. The replay test in stagnation-supervisor.test.ts
    // proves detectStagnation() reads a real trajectory correctly; it never
    // touches pickNextAction, so it would pass unchanged if the call were
    // deleted from the supervisor entirely. When the run emitted zero
    // stagnation_detected events, nothing in the suite could distinguish
    // "detector wrong" from "detector never consulted".
    vi.mocked(assessRunStagnation).mockClear();
    stubCounts({ init: 1, lit: 1 });

    await pickNextAction(baseRun, baseSession);

    expect(assessRunStagnation).toHaveBeenCalledTimes(1);
    expect(assessRunStagnation).toHaveBeenCalledWith(baseRun.id);
  });

  it("records the verdict where a human can find it afterwards", async () => {
    // Not just "does it disable agents" — the run has to leave a trace. V6's
    // whole diagnosis rested on being able to count these rows.
    const { emitEvent } = await import("@/lib/agents/core/events");
    vi.mocked(emitEvent).mockClear();
    vi.mocked(assessRunStagnation).mockResolvedValueOnce(stagnant as never);
    stubCounts({ init: 1, lit: 1 });

    await pickNextAction(baseRun, baseSession);

    const calls = vi.mocked(emitEvent).mock.calls.map((c) => c[0].eventType);
    expect(calls).toContain("stagnation_detected");
  });
});
