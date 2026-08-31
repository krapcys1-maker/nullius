import { describe, it, expect, vi } from "vitest";

// [G] Regression guard: proactive preflight calibration (autonomy contract
// §8, docs/postmortems/CAMPAIGN_LEDGER.md) found maxTokens: 1500 was below
// ProximityAgent's just-failed 1800 on the same reasoning model. 4000 was a
// marginal pass (95% usage); 6000 passed cleanly (56% usage). This asserts
// the calibrated value is actually what RankingAgent sends, so a future
// accidental revert to 1500 fails this test instead of silently
// reintroducing a high-risk-ceiling agent.
//
// Note: unlike Generation/Proximity, RankingAgent catches each pair's
// runAgentJson failure and continues the tournament (by design — "skip this
// pair"), so it never throws here. The test instead lets every pair fail
// (via the same rejecting mock) and asserts every call used the calibrated
// maxTokens, not that the function rejects.

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { id: "h1", title: "H1", summary: "s1", mechanism: "m1", testability: "t1", overallScore: 0.6 },
          { id: "h2", title: "H2", summary: "s2", mechanism: "m2", testability: "t2", overallScore: 0.5 },
        ]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    ranking: {
      findMany: vi.fn().mockResolvedValue([]),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    debateRound: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));
vi.mock("@/lib/models/router", () => ({
  ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "fake-1" }) },
}));
vi.mock("@/lib/agents/core/memory", () => ({
  writeMemory: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

const { runAgentJsonMock } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn().mockRejectedValue(new Error("intentional test short-circuit")),
}));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));

import { runRanking } from "@/lib/agents/scientist/ranking";

const baseRun = {
  id: "r1",
  researchGoal: "test goal",
  normalizedGoal: null,
} as unknown as import("@prisma/client").ResearchRun;

const baseSession = { id: "s1", runId: "r1" } as unknown as import("@prisma/client").AgentSession;

describe("RankingAgent maxTokens config", () => {
  it("[G] sends the calibrated maxTokens (9000), not any earlier calibration", async () => {
    await runRanking({
      run: baseRun,
      session: baseSession,
      task: { id: "t1", runId: "r1", sessionId: "s1" },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof runRanking>[0]);

    expect(runAgentJsonMock).toHaveBeenCalled();
    for (const call of runAgentJsonMock.mock.calls) {
      // 9000 since 2026-08-31. The earlier 6000 came from a preflight
      // calibration that measured 56% usage; run cmtg7821u (V17) then measured
      // this agent live at 5303 completion tokens across 16 calls — 88% of
      // 6000, with deepseek-v4-pro's chain of thought and its answer sharing
      // one budget. Nothing failed at 88%, and that is the reason for the
      // raise rather than an argument against it: a debate truncated
      // mid-comparison does not error, it returns a shorter verdict, and no
      // consumer downstream can tell the two apart.
      expect(call[0].maxTokens).toBe(9000);
      expect(call[0].maxTokens).not.toBe(1500);
      expect(call[0].maxTokens).not.toBe(6000);
    }
  });
});
