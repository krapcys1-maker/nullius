import { describe, it, expect, vi } from "vitest";

// Run cmtf8woru… (V11, 2026-08-30) posted "Final report including
// references, falsification criteria, limitations, open questions, and
// final recommendation" as a literature-search query — nearly verbatim from
// this agent's own checklist item "Final report will include references,
// falsification criteria, next steps, limitations, open questions". It came
// from `missingWork`, a field with no prompt guidance distinguishing
// checklist/process items from genuine external knowledge gaps, so the model
// filled it with whatever it considered "missing" — including its own
// checklist wording. completion.ts now reads queries from a separate
// `externalKnowledgeGaps` field instead, with an explicit prompt description
// of what belongs in each. This asserts the plumbing: missingWork content
// must never reach `recommendations[].queries`, only externalKnowledgeGaps
// content (after the isProcessWork() defense-in-depth filter) may.

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: { findMany: vi.fn().mockResolvedValue([{ id: "h1", overallScore: 0.5, title: "t", status: "debated" }]) },
    evidence: { count: vi.fn().mockResolvedValue(1) },
    ranking: { count: vi.fn().mockResolvedValue(1) },
    sourceDocument: { count: vi.fn().mockResolvedValue(1) },
    agentMemory: { findFirst: vi.fn().mockResolvedValue(null) },
    agentTask: { count: vi.fn().mockResolvedValue(1) },
    debateRound: { count: vi.fn().mockResolvedValue(1) },
    completionAssessment: { create: vi.fn().mockResolvedValue({}) },
    researchRun: { update: vi.fn().mockResolvedValue({}) },
  },
}));
vi.mock("@/lib/models/router", () => ({
  ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "fake-1" }) },
}));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn().mockResolvedValue({}) }));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue({}) }));

const { runAgentJsonMock } = vi.hoisted(() => ({ runAgentJsonMock: vi.fn() }));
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

const invoke = () =>
  runCompletionAssessment({
    run: baseRun,
    session: baseSession,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as unknown as Parameters<typeof runCompletionAssessment>[0]);

describe("completion assessment keeps process todos out of search queries", () => {
  it("never turns missingWork items into queries, even when externalKnowledgeGaps is empty", async () => {
    runAgentJsonMock.mockResolvedValueOnce({
      data: {
        isComplete: false,
        confidenceScore: 0.4,
        missingWork: [
          "Final report including references, falsification criteria, limitations, open questions, and final recommendation",
          "Resolve the 2 contradictory evidence rows and document falsification status for each final candidate.",
        ],
        externalKnowledgeGaps: [],
        blockers: [],
        recommendedNextTasks: [],
        rationale: "not done yet",
      },
    });

    const result = await invoke();
    expect(result.recommendations ?? []).toEqual([]);
  });

  it("turns externalKnowledgeGaps items into queries, filtered through isProcessWork", async () => {
    runAgentJsonMock.mockResolvedValueOnce({
      data: {
        isComplete: false,
        confidenceScore: 0.4,
        missingWork: ["Resolve the 2 contradictory evidence rows and document falsification status."],
        externalKnowledgeGaps: [
          "bitemporal knowledge graph agent memory",
          // Still filtered even inside the scoped field — defense-in-depth,
          // not a substitute for it.
          "Deduplicate top hypotheses to exactly one candidate per failure mode.",
        ],
        blockers: [],
        recommendedNextTasks: [],
        rationale: "not done yet",
      },
    });

    const result = await invoke();
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations![0].queries).toEqual(["bitemporal knowledge graph agent memory"]);
  });
});
