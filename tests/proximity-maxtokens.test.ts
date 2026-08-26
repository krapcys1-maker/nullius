import { describe, it, expect, vi } from "vitest";

// [F] Regression guard: pilot v1's postmortem (docs/postmortems/2026-08-24-pilot-v1.md)
// found maxTokens: 1800 fails 6/6 times against deepseek-v4-pro's reasoning
// overhead — same failure class as GenerationAgent's pilot v0 truncation,
// despite ProximityAgent's schema being much smaller. Calibration
// (scripts/calibrate-proximity.ts) confirmed 7500 passes with real headroom
// (4966/7500, 66%). This asserts the calibrated value is actually what
// ProximityAgent sends, so a future accidental revert to 1800 fails this
// test instead of silently reintroducing a 100%-failure-rate agent.

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      findMany: vi.fn().mockResolvedValue([{ id: "h1", title: "H1", summary: "s", mechanism: "m" }]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));
vi.mock("@/lib/models/router", () => ({
  ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "fake-1" }) },
}));
vi.mock("@/lib/agents/core/memory", () => ({
  writeMemory: vi.fn().mockResolvedValue(undefined),
}));

const { runAgentJsonMock } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn().mockRejectedValue(new Error("intentional test short-circuit")),
}));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));

import { runProximity } from "@/lib/agents/scientist/proximity";

const baseRun = {
  id: "r1",
  researchGoal: "test goal",
  normalizedGoal: null,
} as unknown as import("@prisma/client").ResearchRun;

const baseSession = { id: "s1", runId: "r1" } as unknown as import("@prisma/client").AgentSession;

describe("ProximityAgent maxTokens config", () => {
  it("[F] sends the calibrated maxTokens (7500), not the pre-calibration 1800", async () => {
    await expect(
      runProximity({
        run: baseRun,
        session: baseSession,
        task: { id: "t1", runId: "r1", sessionId: "s1" },
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof runProximity>[0]),
    ).rejects.toThrow("intentional test short-circuit");

    expect(runAgentJsonMock).toHaveBeenCalledTimes(1);
    const callArgs = runAgentJsonMock.mock.calls[0][0];
    expect(callArgs.maxTokens).toBe(7500);
    expect(callArgs.maxTokens).not.toBe(1800);
  });
});
