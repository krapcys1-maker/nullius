import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Near the hypothesis-budget edge the prompt read:
 *
 *   "Produce between 3 and 1 new, distinct hypotheses."
 *
 * — an instruction with no satisfying answer, while GenerationSchema enforces
 * `.min(3)` regardless. So the model returned 3, `slice(0, remaining)` stored
 * 1, and the GenerationAgent verifier failed the pass with "produced only 1;
 * minimum 3 expected". A budget-respecting pass recorded as a deterministic
 * failure, after a model call that had already been paid for — and since the
 * budget does not change between retries, three identical retries open the
 * circuit and end the run.
 */

const { runAgentJsonMock, createdHypotheses, hypothesisCount } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn(),
  createdHypotheses: [] as any[],
  hypothesisCount: { value: 0 },
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      count: vi.fn(async () => hypothesisCount.value),
      findMany: vi.fn(async () => []),
      create: vi.fn(async (args: any) => {
        createdHypotheses.push(args.data);
        return { id: `h${createdHypotheses.length}`, overallScore: 0.5 };
      }),
    },
    sourceDocument: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    researchRunMemoryContext: { findUnique: vi.fn(async () => null) },
    agentTask: { findUnique: vi.fn(async () => ({ startedAt: new Date(), createdAt: new Date() })) },
  },
}));
vi.mock("@/lib/models/router", () => ({ ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "f" }) } }));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));
vi.mock("@/lib/agents/core/memory", () => ({
  writeMemory: vi.fn().mockResolvedValue(undefined),
  buildContextBlock: vi.fn().mockResolvedValue(""),
}));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

import { runGeneration } from "@/lib/agents/scientist/generation";
import { VERIFIERS } from "@/lib/agents/core/verification";

/** What the schema's `.min(3)` guarantees the model returns, whatever we ask. */
function modelReturnsThree() {
  runAgentJsonMock.mockResolvedValue({
    data: {
      hypotheses: [1, 2, 3].map((i) => ({
        title: `Hypothesis number ${i}`,
        summary: "s".repeat(40),
        mechanism: "m".repeat(40),
        noveltyRationale: "n".repeat(30),
        testability: "t".repeat(30),
        proposedExperimentHighLevel: "p".repeat(30),
        evidenceNeeded: [],
        riskLevel: "low" as const,
        initialScores: { novelty: 0.5, feasibility: 0.5, impact: 0.5, evidence: 0.3, confidence: 0.5 },
      })),
    },
  });
}

async function generate(maxHypotheses: number) {
  return runGeneration({
    run: {
      id: "r1",
      researchGoal: "test goal",
      normalizedGoal: null,
      domain: null,
      constraints: {},
      maxHypotheses,
    } as unknown as import("@prisma/client").ResearchRun,
    session: { id: "s1", runId: "r1" } as unknown as import("@prisma/client").AgentSession,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as never);
}

const promptSent = () => runAgentJsonMock.mock.calls[0][0].userPrompt as string;

/**
 * Runs the verifier with `createdSinceTaskStart` as the scoped hypothesis
 * count — the verifier asks for rows newer than the task's start, which the
 * shared `count` mock (a run-wide total) cannot answer on its own.
 */
async function verify(createdSinceTaskStart: number, result: unknown) {
  const { prisma } = await import("@/lib/db/prisma");
  vi.mocked(prisma.hypothesis.count).mockResolvedValueOnce(createdSinceTaskStart as never);
  return VERIFIERS.GenerationAgent("r1", "t1", result as { output?: unknown });
}

beforeEach(() => {
  createdHypotheses.length = 0;
  runAgentJsonMock.mockReset();
  hypothesisCount.value = 0;
});

describe("generation near the hypothesis-budget edge", () => {
  it("never asks for a range with no satisfying answer", async () => {
    hypothesisCount.value = 7; // maxHypotheses 8 → room for exactly 1
    modelReturnsThree();

    await generate(8);

    expect(promptSent(), "the prompt asked for 'between 3 and 1'").not.toMatch(/between 3 and [12]\b/);
    expect(promptSent()).toContain("Produce between 1 and 1");
  });

  it("keeps asking for at least 3 when the budget has room for them", async () => {
    hypothesisCount.value = 0;
    modelReturnsThree();

    await generate(8);

    expect(promptSent()).toContain("Produce between 3 and 8");
  });

  it("declines rather than reporting a shortfall it was told to produce", async () => {
    hypothesisCount.value = 7;
    modelReturnsThree();

    const result = await generate(8);

    expect(createdHypotheses, "the budget allows exactly one more").toHaveLength(1);
    const verdict = await verify(createdHypotheses.length, result);
    expect(
      verdict.passed,
      "a pass that stored everything the budget allowed was recorded as a deterministic failure",
    ).toBe(true);
    expect(verdict.details).toMatchObject({ declined: "budget_headroom" });
  });

  it("declines when the budget is fully exhausted, without paying for a call", async () => {
    hypothesisCount.value = 8;
    modelReturnsThree();

    const result = await generate(8);

    expect(runAgentJsonMock, "a run with no room still paid for a generation call").not.toHaveBeenCalled();
    const verdict = await verify(0, result);
    expect(verdict.passed).toBe(true);
    expect(verdict.details).toMatchObject({ declined: "budget_exhausted" });
  });

  it("still fails a pass that underdelivered with room to spare", async () => {
    // The counterpart that stops the sentinel from excusing everything: room
    // for eight, two stored, no sentinel — a real malfunction, still a failure.
    hypothesisCount.value = 0;
    runAgentJsonMock.mockResolvedValue({ data: { hypotheses: [] } });

    const result = await generate(8);

    expect(result.output.declinedReason).toBeUndefined();
    const verdict = await verify(2, result);
    expect(verdict.passed).toBe(false);
    expect(verdict.reason).toContain("minimum 3 expected");
  });
});
