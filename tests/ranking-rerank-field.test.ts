import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RankingAgent's candidate query excluded "debated" — the very status the
 * agent writes onto its own top half at the end of every pass. So the second
 * pass, which isRankingStale() triggers whenever fresh evidence lands (a
 * wholly different test from the status filter here), saw only the hypotheses
 * pass 1 had ranked LOWEST. It debated those, and wrote them as rank 1, 2, 3.
 *
 * The Ranking table then holds several rows at rank 1, and meta-review reads
 * `orderBy: { rank: "asc" }` with no recency tiebreak — so the field the first
 * pass ranked last can present as the run's best.
 *
 * The prisma mock below honours the `where.status.in` filter and the
 * `updateMany` write, so the two passes interact exactly as they do in a run.
 */

const { runAgentJsonMock, rankingRows, hypotheses } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn(),
  rankingRows: [] as any[],
  hypotheses: [] as any[],
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      findMany: vi.fn(async (args: any) => {
        const allowed: string[] = args.where.status.in;
        return hypotheses
          .filter((h) => allowed.includes(h.status))
          .sort((a, b) => b.overallScore - a.overallScore)
          .slice(0, args.take ?? hypotheses.length);
      }),
      updateMany: vi.fn(async (args: any) => {
        const ids: string[] = args.where.id.in;
        for (const h of hypotheses) if (ids.includes(h.id)) h.status = args.data.status;
        return { count: ids.length };
      }),
    },
    ranking: {
      findMany: vi.fn(async () =>
        // Newest first, as the real query orders it.
        [...rankingRows].reverse(),
      ),
      createMany: vi.fn(async (args: any) => {
        rankingRows.push(...args.data);
        return { count: args.data.length };
      }),
    },
    debateRound: { create: vi.fn(async (args: any) => args.data) },
  },
}));
vi.mock("@/lib/models/router", () => ({ ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "f" }) } }));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

import { runRanking } from "@/lib/agents/scientist/ranking";

/** Six hypotheses, all freshly generated, with a clear prior ordering. */
function seed() {
  hypotheses.length = 0;
  for (let i = 0; i < 6; i++) {
    hypotheses.push({
      id: `h${i}`,
      title: `Hypothesis ${i}`,
      summary: "s",
      mechanism: "m",
      testability: "t",
      overallScore: 0.9 - i * 0.1,
      status: "generated",
    });
  }
}

/** The judge always favours A, which is whichever hypothesis is ordered first. */
function judgeFavoursA() {
  runAgentJsonMock.mockResolvedValue({
    data: {
      argumentA: "a".repeat(30),
      argumentB: "b".repeat(30),
      verdict: "v".repeat(20),
      winner: "A",
      rationale: "r".repeat(20),
    },
  });
}

async function rank() {
  return runRanking({
    run: { id: "r1", researchGoal: "g", normalizedGoal: null } as any,
    session: { id: "s1" } as any,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as any);
}

beforeEach(() => {
  rankingRows.length = 0;
  runAgentJsonMock.mockReset();
  seed();
});

describe("a re-rank reconsiders the whole field, not only the losers", () => {
  it("still sees the hypotheses the previous pass promoted to 'debated'", async () => {
    judgeFavoursA();
    await rank();

    const debated = hypotheses.filter((h) => h.status === "debated").map((h) => h.id);
    expect(debated.length, "the first pass is supposed to mark its top half").toBeGreaterThan(0);

    const secondPass = await rank();

    expect(
      secondPass.output.ranked,
      "the re-rank saw only the hypotheses the first pass ranked lowest",
    ).toBe(hypotheses.length);
  });

  it("does not hand rank 1 to a hypothesis the previous pass ranked last", async () => {
    judgeFavoursA();
    await rank();
    const firstPassTop = rankingRows.filter((r) => r.rank <= 3).map((r) => r.hypothesisId);
    const firstPassBottom = rankingRows.filter((r) => r.rank > 3).map((r) => r.hypothesisId);
    rankingRows.length = 0;

    await rank();

    const newRankOne = rankingRows.find((r) => r.rank === 1)!.hypothesisId;
    expect(
      firstPassBottom,
      `re-rank promoted ${newRankOne} — a hypothesis the previous pass placed in its bottom half — to rank 1`,
    ).not.toContain(newRankOne);
    expect(firstPassTop).toContain(newRankOne);
  });
});
