import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Elo rating updates as RankingAgent actually performs them.
 *
 * This file used to define its own `expectedScore(eA, eB)` at the top and test
 * that — it imported nothing but vitest. The production Elo update lives
 * inline inside runRanking() (ranking.ts), and could have been deleted,
 * inverted, or given the wrong K factor without a single assertion here
 * changing colour. Three green tests proved only that the test file could do
 * arithmetic.
 *
 * ranking.ts exports no `expectedScore` — the expectation, the K-factor
 * multiply and the two rating writes are one expression sequence inside the
 * debate loop — so the only honest way to test the real implementation is to
 * drive runRanking() and read the ratings it writes. Everything at the
 * boundary (the judge model, the database) is mocked; the rating arithmetic
 * itself is real.
 *
 * The expected numbers below are written as literal constants rather than
 * recomputed from the Elo formula, deliberately: a test that re-derives the
 * expectation from the same formula it is checking agrees with production
 * even when both are inverted.
 */

const { runAgentJsonMock, debateRounds, createdRankings, priorRankings } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn(),
  debateRounds: [] as any[],
  createdRankings: [] as any[],
  priorRankings: [] as any[],
}));

const CANDIDATES = [
  {
    id: "hyp-a",
    title: "Hypothesis A",
    summary: "summary a",
    mechanism: "mechanism a",
    testability: "testability a",
    overallScore: 0.6,
    status: "generated",
  },
  {
    id: "hyp-b",
    title: "Hypothesis B",
    summary: "summary b",
    mechanism: "mechanism b",
    testability: "testability b",
    overallScore: 0.5,
    status: "generated",
  },
];

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      findMany: vi.fn(async () => CANDIDATES),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    ranking: {
      findMany: vi.fn(async () => priorRankings),
      createMany: vi.fn(async (args: any) => {
        createdRankings.push(...args.data);
        return { count: args.data.length };
      }),
    },
    debateRound: {
      create: vi.fn(async (args: any) => {
        debateRounds.push(args.data);
        return args.data;
      }),
    },
  },
}));
vi.mock("@/lib/models/router", () => ({ ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "f" }) } }));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

import { runRanking } from "@/lib/agents/scientist/ranking";

/** The judge always returns the same verdict, so only the ratings vary. */
function judgeSays(winner: "A" | "B" | "tie") {
  runAgentJsonMock.mockResolvedValue({
    data: {
      argumentA: "a".repeat(30),
      argumentB: "b".repeat(30),
      verdict: "v".repeat(20),
      winner,
      rationale: "r".repeat(20),
    },
  });
}

/** Seeds the ratings each hypothesis starts the tournament on. */
function startingRatings(a: number, b: number) {
  priorRankings.push({ hypothesisId: "hyp-a", eloScore: a }, { hypothesisId: "hyp-b", eloScore: b });
}

async function rank() {
  return runRanking({
    run: { id: "r1", researchGoal: "g", normalizedGoal: null } as any,
    session: { id: "s1" } as any,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as any);
}

const eloOf = (id: string) => createdRankings.find((r) => r.hypothesisId === id)!.eloScore;

beforeEach(() => {
  debateRounds.length = 0;
  createdRankings.length = 0;
  priorRankings.length = 0;
  runAgentJsonMock.mockReset();
});

describe("RankingAgent Elo updates (the real implementation)", () => {
  it("moves K/2 in each direction when equally-rated hypotheses meet", async () => {
    // Both start at the initial 1000, so the expected score is 0.5 and the
    // winner takes exactly half the K factor: 32 * (1 - 0.5) = 16.
    judgeSays("A");

    const result = await rank();

    expect(result.output.debates).toBe(1);
    expect(result.output.ranked).toBe(2);
    expect(debateRounds).toHaveLength(1);
    expect(debateRounds[0].scoreDeltaA).toBeCloseTo(16, 6);
    expect(debateRounds[0].scoreDeltaB).toBeCloseTo(-16, 6);
    expect(eloOf("hyp-a")).toBeCloseTo(1016, 6);
    expect(eloOf("hyp-b")).toBeCloseTo(984, 6);
  });

  it("awards the winner's gain to whoever actually won", async () => {
    judgeSays("B");

    await rank();

    expect(debateRounds[0].winnerHypothesisId).toBe("hyp-b");
    expect(debateRounds[0].scoreDeltaA).toBeCloseTo(-16, 6);
    expect(eloOf("hyp-b")).toBeCloseTo(1016, 6);
    expect(eloOf("hyp-a")).toBeCloseTo(984, 6);
  });

  it("leaves equal ratings untouched on a tie", async () => {
    judgeSays("tie");

    await rank();

    expect(debateRounds[0].winnerHypothesisId).toBeNull();
    expect(debateRounds[0].scoreDeltaA).toBeCloseTo(0, 6);
    expect(debateRounds[0].scoreDeltaB).toBeCloseTo(0, 6);
    expect(eloOf("hyp-a")).toBeCloseTo(1000, 6);
  });

  it("gives the favourite little for beating the underdog", async () => {
    // 1200 vs 1000 → expected 0.7597, so the favourite's win is worth
    // 32 * (1 - 0.7597) = 7.688. An expectation computed with the rating
    // difference the wrong way round yields 24.312 here instead.
    startingRatings(1200, 1000);
    judgeSays("A");

    await rank();

    expect(debateRounds[0].scoreDeltaA).toBeCloseTo(7.688, 3);
    expect(debateRounds[0].scoreDeltaB).toBeCloseTo(-7.688, 3);
    expect(eloOf("hyp-a")).toBeCloseTo(1207.688, 3);
    expect(eloOf("hyp-b")).toBeCloseTo(992.312, 3);
  });

  it("gives the underdog a great deal for beating the favourite", async () => {
    // The mirror image: 1000 vs 1200 → 32 * (1 - 0.2403) = 24.312. Together
    // with the case above this pins the direction of the rating difference,
    // which is the one thing a self-consistent reimplementation cannot fake.
    startingRatings(1000, 1200);
    judgeSays("A");

    await rank();

    expect(debateRounds[0].scoreDeltaA).toBeCloseTo(24.312, 3);
    expect(eloOf("hyp-a")).toBeCloseTo(1024.312, 3);
    expect(eloOf("hyp-b")).toBeCloseTo(1175.688, 3);
  });

  it("is zero-sum: what the winner gains, the loser loses", async () => {
    startingRatings(1350, 1010);
    judgeSays("B");

    await rank();

    expect(debateRounds[0].scoreDeltaA + debateRounds[0].scoreDeltaB).toBeCloseTo(0, 6);
    expect(debateRounds[0].scoreDeltaB).toBeGreaterThan(0);
  });

  it("ranks by final Elo, strongest first", async () => {
    // hyp-b enters behind and wins, which is enough to overtake.
    startingRatings(1000, 990);
    judgeSays("B");

    await rank();

    const byRank = [...createdRankings].sort((x, y) => x.rank - y.rank);
    expect(byRank.map((r) => r.hypothesisId)).toEqual(["hyp-b", "hyp-a"]);
    expect(byRank[0].eloScore).toBeGreaterThan(byRank[1].eloScore);
  });

  it("declines rather than failing when fewer than two hypotheses are eligible", async () => {
    const { prisma } = await import("@/lib/db/prisma");
    vi.mocked(prisma.hypothesis.findMany).mockResolvedValueOnce([CANDIDATES[0]] as never);

    const result = await rank();

    expect(result.output.declinedReason).toBe("insufficient_candidates");
    expect(debateRounds).toHaveLength(0);
  });
});
