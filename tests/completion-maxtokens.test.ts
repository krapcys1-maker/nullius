import { describe, it, expect, vi } from "vitest";

// [H] Regression guard: proactive preflight calibration (autonomy contract
// §8, docs/postmortems/CAMPAIGN_LEDGER.md) found maxTokens: 1500 was below
// ProximityAgent's just-failed 1800 on the same reasoning model. 4000 passed
// cleanly on the first try (1023/4000, 26% usage). This asserts the
// calibrated value is actually what CompletionAssessorAgent sends, so a
// future accidental revert to 1500 fails this test instead of silently
// reintroducing a high-risk-ceiling agent.

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: { findMany: vi.fn().mockResolvedValue([]) },
    evidence: { count: vi.fn().mockResolvedValue(0) },
    ranking: { count: vi.fn().mockResolvedValue(0) },
    sourceDocument: { count: vi.fn().mockResolvedValue(0) },
    agentMemory: { findFirst: vi.fn().mockResolvedValue(null) },
    agentTask: { count: vi.fn().mockResolvedValue(0) },
    debateRound: { count: vi.fn().mockResolvedValue(0) },
  },
}));
vi.mock("@/lib/models/router", () => ({
  ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "fake-1" }) },
}));

const { runAgentJsonMock } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn().mockRejectedValue(new Error("intentional test short-circuit")),
}));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));

import { runCompletionAssessment } from "@/lib/agents/scientist/completion";

const baseRun = {
  id: "r1",
  researchGoal: "test goal",
  normalizedGoal: null,
  domain: null,
  disabledAgents: [],
} as unknown as import("@prisma/client").ResearchRun;

const baseSession = { id: "s1", runId: "r1" } as unknown as import("@prisma/client").AgentSession;

describe("CompletionAssessorAgent maxTokens config", () => {
  it("[H] sends the calibrated maxTokens (4000), not the pre-calibration 1500", async () => {
    await expect(
      runCompletionAssessment({
        run: baseRun,
        session: baseSession,
        task: { id: "t1", runId: "r1", sessionId: "s1" },
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof runCompletionAssessment>[0]),
    ).rejects.toThrow("intentional test short-circuit");

    expect(runAgentJsonMock).toHaveBeenCalledTimes(1);
    const callArgs = runAgentJsonMock.mock.calls[0][0];
    expect(callArgs.maxTokens).toBe(4000);
    expect(callArgs.maxTokens).not.toBe(1500);
  });
});
