import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * `invalid_parent_ids` and `droppedForBadParents` were declared in
 * runEvolution's return type and in its decline union, and core/verification.ts
 * has carried a branch honouring them — but runEvolution never set either. It
 * did `if (parents.length === 0) continue;` and returned
 * `{ evolvedCount: ids.length, ids }` regardless.
 *
 * So a model that shortens every parent id (a truncated cuid, an id it made up)
 * loses its entire output silently, and the run reports "Evolution produced no
 * new hypotheses" — a deterministic verification failure whose fingerprint is
 * identical on every retry, because the run's state does not change between
 * them. Three of those open the circuit and end the run, with the log blaming
 * an agent that in fact produced four hypotheses.
 *
 * The declared branch was unreachable code. These tests drive runEvolution with
 * the ids mangled exactly that way and follow its output into the verifier.
 */

const { runAgentJsonMock, createdHypotheses } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn(),
  createdHypotheses: [] as any[],
}));

const TOP = [
  { id: "cmtb128rq0001aaaaaaaaaaaa", title: "Parent A", summary: "s", mechanism: "m", testability: "t", overallScore: 0.8 },
  { id: "cmtb128rq0002bbbbbbbbbbbb", title: "Parent B", summary: "s", mechanism: "m", testability: "t", overallScore: 0.7 },
];

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      count: vi.fn(async () => 2),
      findMany: vi.fn(async () => TOP),
      create: vi.fn(async (args: any) => {
        createdHypotheses.push(args.data);
        return { id: `new-${createdHypotheses.length}` };
      }),
    },
    // Read only by the EvolutionAgent verifier (taskStartTime).
    agentTask: { findUnique: vi.fn(async () => ({ startedAt: new Date(), createdAt: new Date() })) },
  },
}));
vi.mock("@/lib/models/router", () => ({ ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "f" }) } }));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn().mockResolvedValue(undefined) }));

import { runEvolution } from "@/lib/agents/scientist/evolution";
import { VERIFIERS } from "@/lib/agents/core/verification";

/** One evolved hypothesis, complete apart from whichever parents it cites. */
function evolved(parentIds: string[], title: string) {
  return {
    parentIds,
    title,
    summary: "s".repeat(30),
    mechanism: "m".repeat(30),
    noveltyRationale: "n".repeat(30),
    testability: "t".repeat(30),
    proposedExperimentHighLevel: "p".repeat(30),
    improvements: ["sharper mechanism"],
    riskLevel: "low" as const,
    scores: { novelty: 0.5, feasibility: 0.5, impact: 0.5, evidence: 0.5, confidence: 0.5 },
  };
}

function modelReturns(evolvedList: ReturnType<typeof evolved>[]) {
  runAgentJsonMock.mockResolvedValue({ data: { evolved: evolvedList } });
}

async function evolve() {
  return runEvolution({
    run: { id: "r1", researchGoal: "g", normalizedGoal: null, maxHypotheses: 12 } as any,
    session: { id: "s1" } as any,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as any);
}

beforeEach(() => {
  createdHypotheses.length = 0;
  runAgentJsonMock.mockReset();
});

describe("evolution that produced hypotheses nobody could store says so", () => {
  it("returns the invalid_parent_ids sentinel and the drop count when every parent id is bogus", async () => {
    // The exact shape observed: the model echoed truncated parent ids.
    modelReturns([
      evolved(["cmtb128rq0001"], "Evolved from a truncated id"),
      evolved(["cmtb128rq0002"], "Evolved from another truncated id"),
      evolved(["hypId1"], "Evolved from the schema's own placeholder"),
    ]);

    const result = await evolve();

    expect(createdHypotheses, "nothing could be stored, which is the premise").toHaveLength(0);
    expect(
      result.output.declinedReason,
      "three hypotheses were produced and dropped, and the run was told the agent produced nothing",
    ).toBe("invalid_parent_ids");
    expect(result.output.droppedForBadParents).toBe(3);
  });

  it("verification reports the real cause instead of 'produced no new hypotheses'", async () => {
    modelReturns([evolved(["nope-1"], "A"), evolved(["nope-2"], "B")]);
    const result = await evolve();

    // Verifier-side fixture: no hypothesis exists newer than the task's start,
    // which is the state that used to be reported as a bare malfunction.
    const { prisma } = await import("@/lib/db/prisma");
    vi.mocked(prisma.hypothesis.findMany).mockResolvedValueOnce([] as never);
    const verdict = await VERIFIERS.EvolutionAgent("r1", "t1", result as { output?: unknown });

    expect(verdict.passed).toBe(false);
    expect(verdict.reason).toContain("parent ids");
    expect(verdict.reason).not.toContain("produced no new hypotheses");
    expect(verdict.details).toMatchObject({ declined: "invalid_parent_ids", dropped: 2 });
  });

  it("stays silent when at least one hypothesis was stored", async () => {
    // A partially-bad batch is not a decline: real work happened, and claiming
    // otherwise would turn a successful pass into a reported problem.
    modelReturns([evolved([TOP[0].id], "Genuinely evolved"), evolved(["bogus"], "Dropped")]);

    const result = await evolve();

    expect(createdHypotheses).toHaveLength(1);
    expect(result.output.declinedReason).toBeUndefined();
    expect(result.output.evolvedCount).toBe(1);
  });
});
