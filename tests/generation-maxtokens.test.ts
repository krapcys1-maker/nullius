import { describe, it, expect, vi } from "vitest";

// [E] Regression guard: pilot v0's calibration (docs/postmortems/2026-08-24-pilot-v0-remediation.md)
// found maxTokens: 3000 fails 36/36 times against deepseek-v4-pro's reasoning
// overhead, and 8000 passes with headroom to spare. This asserts the
// calibrated value is actually what GenerationAgent sends, so a future
// accidental revert to 3000 fails this test instead of silently
// reintroducing a 100%-failure-rate agent.

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    sourceDocument: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    researchRunMemoryContext: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  },
}));
vi.mock("@/lib/models/router", () => ({
  ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "fake-1" }) },
}));
vi.mock("@/lib/agents/core/memory", () => ({
  writeMemory: vi.fn().mockResolvedValue(undefined),
  buildContextBlock: vi.fn().mockResolvedValue(""),
}));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

const { runAgentJsonMock } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn().mockRejectedValue(new Error("intentional test short-circuit")),
}));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));

import { runGeneration } from "@/lib/agents/scientist/generation";

const baseRun = {
  id: "r1",
  researchGoal: "test goal",
  normalizedGoal: null,
  domain: null,
  constraints: {},
  maxHypotheses: 8,
} as unknown as import("@prisma/client").ResearchRun;

const baseSession = { id: "s1", runId: "r1" } as unknown as import("@prisma/client").AgentSession;

describe("GenerationAgent maxTokens config", () => {
  it("[E] sends the calibrated maxTokens (8000), not the pre-calibration 3000", async () => {
    await expect(
      runGeneration({
        run: baseRun,
        session: baseSession,
        task: { id: "t1", runId: "r1", sessionId: "s1" },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("intentional test short-circuit");

    expect(runAgentJsonMock).toHaveBeenCalledTimes(1);
    const callArgs = runAgentJsonMock.mock.calls[0][0];
    expect(callArgs.maxTokens).toBe(8000);
    expect(callArgs.maxTokens).not.toBe(3000);
  });
});
