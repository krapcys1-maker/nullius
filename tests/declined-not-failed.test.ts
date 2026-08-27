import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    debateRound: { count: vi.fn() },
    ranking: { count: vi.fn() },
    hypothesis: { findMany: vi.fn() },
    agentTask: { findUnique: vi.fn() },
  },
}));

import { VERIFIERS } from "@/lib/agents/core/verification";
import { prisma } from "@/lib/db/prisma";

/**
 * Run cmtaz4a4a (V7, 2026-08-27) stopped at 19/26 steps: RankingAgent, 3
 * consecutive deterministic failures, fingerprint "RankingAgent|verification|
 * Ranking produced no debate rounds.". Run cmtb128rq (V8, same day) stopped at
 * 8/26: EvolutionAgent, same shape, "Evolution produced no new hypotheses.".
 *
 * Both agents' own code already has a branch for this — runRanking() returns
 * early with a summary of "Not enough hypotheses to rank" when fewer than two
 * hypotheses currently qualify; runEvolution() returns early with "Hypothesis
 * budget exhausted" or "No hypotheses available to evolve". Neither is a
 * malfunction. Both are correct, informative completions.
 *
 * The information never reached verification: harness.ts only persists a
 * task's `output` to the database when verification *passes* (completeTask),
 * so the one place that said "there was nothing to do" was discarded before
 * the check that needed it ran. verifyTask() did not even receive the
 * agent's result as a parameter. classifyVerificationFailure() then
 * fingerprints every verification failure as deterministic regardless of
 * cause, so three consecutive re-triggers reaching the same "nothing to do"
 * branch — which is expected, since nothing in the run's state changes
 * between them — look identical to the agent being broken, and the circuit
 * breaker kills the run.
 */
describe("a legitimate decline is not a verification failure", () => {
  it("passes RankingAgent when it declined for lack of candidates", async () => {
    vi.mocked(prisma.debateRound.count).mockResolvedValue(0);
    vi.mocked(prisma.ranking.count).mockResolvedValue(0);
    vi.mocked(prisma.agentTask.findUnique).mockResolvedValue({ createdAt: new Date() } as never);

    const result = await VERIFIERS.RankingAgent("run-1", "task-1", {
      output: { debates: 0, ranked: 0, declinedReason: "insufficient_candidates" },
    });

    expect(result.passed).toBe(true);
  });

  it("still fails RankingAgent when debates are zero WITHOUT the sentinel", async () => {
    // The case that must keep failing: candidates.length >= 2, the debate loop
    // ran, and every pairing's LLM call threw. That is a real malfunction and
    // looks identical to the legitimate case by debate count alone — only the
    // sentinel distinguishes them.
    vi.mocked(prisma.debateRound.count).mockResolvedValue(0);
    vi.mocked(prisma.ranking.count).mockResolvedValue(0);
    vi.mocked(prisma.agentTask.findUnique).mockResolvedValue({ createdAt: new Date() } as never);

    const withNoResult = await VERIFIERS.RankingAgent("run-1", "task-1", undefined);
    const withUnrelatedOutput = await VERIFIERS.RankingAgent("run-1", "task-1", { output: { debates: 0, ranked: 0 } });

    expect(withNoResult.passed).toBe(false);
    expect(withUnrelatedOutput.passed).toBe(false);
  });

  it("passes EvolutionAgent when it declined for budget exhaustion", async () => {
    vi.mocked(prisma.hypothesis.findMany).mockResolvedValue([]);
    vi.mocked(prisma.agentTask.findUnique).mockResolvedValue({ createdAt: new Date() } as never);

    const result = await VERIFIERS.EvolutionAgent("run-1", "task-1", {
      output: { evolvedCount: 0, ids: [], declinedReason: "budget_exhausted" },
    });

    expect(result.passed).toBe(true);
  });

  it("passes EvolutionAgent when it declined for lack of candidates", async () => {
    vi.mocked(prisma.hypothesis.findMany).mockResolvedValue([]);
    vi.mocked(prisma.agentTask.findUnique).mockResolvedValue({ createdAt: new Date() } as never);

    const result = await VERIFIERS.EvolutionAgent("run-1", "task-1", {
      output: { evolvedCount: 0, ids: [], declinedReason: "no_candidates" },
    });

    expect(result.passed).toBe(true);
  });

  it("still fails EvolutionAgent when it produced nothing WITHOUT the sentinel", async () => {
    vi.mocked(prisma.hypothesis.findMany).mockResolvedValue([]);
    vi.mocked(prisma.agentTask.findUnique).mockResolvedValue({ createdAt: new Date() } as never);

    const result = await VERIFIERS.EvolutionAgent("run-1", "task-1", undefined);

    expect(result.passed).toBe(false);
  });
});
