import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * getExecutedQueries() selected run-wide with no provider filter, while every
 * coverage decision downstream is per-provider. The two disagree in a way that
 * loops, and it is the loop that ended real runs in max_iterations:
 *
 *   pass 1 — pubmed answers all 15 plan queries; github returns HTTP 401 on all
 *            15, so nothing github touched is recorded as executed;
 *   supervisor — providersNeedingRetrieval() reports github, schedules a pass
 *            "for the missing providers";
 *   pass 2 — every plan query is already in the executed set (from the PUBMED
 *            rows), so the pass has nothing to send, issues zero calls to
 *            github, and records a pass with queriesIssued: 0;
 *   repeat.
 *
 * Answered by pubmed is not answered by github. These tests drive the real
 * runLiteratureRetrieval() and read the queries it actually puts to each
 * provider.
 */

const { githubSearch, pubmedSearch, toolCallRows, priorPasses } = vi.hoisted(() => ({
  githubSearch: vi.fn(),
  pubmedSearch: vi.fn(),
  toolCallRows: [] as any[],
  priorPasses: [] as any[],
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    sourceDocument: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // Read by assessSourceCoverage(): the prior passes' own records.
    agentTask: { findMany: vi.fn(async () => priorPasses) },
    // No follow-up requests in these fixtures; the plan alone is enough.
    agentEvent: { findMany: vi.fn().mockResolvedValue([]) },
    toolCall: { findMany: vi.fn(async () => toolCallRows) },
  },
}));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/tools/registry", () => ({
  logToolCall: vi.fn((_ctx: unknown, _name: string, _input: unknown, fn: () => unknown) => fn()),
}));
vi.mock("@/lib/sources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sources")>();
  return {
    ...actual,
    SOURCE_REGISTRY: {
      ...actual.SOURCE_REGISTRY,
      github: { ...actual.SOURCE_REGISTRY.github, search: githubSearch },
      pubmed: { ...actual.SOURCE_REGISTRY.pubmed, search: pubmedSearch },
    },
  };
});

import { runLiteratureRetrieval } from "@/lib/agents/scientist/literature";

const PLAN = [
  "bitemporal knowledge graph memory",
  "spreading activation retrieval",
  "personalized pagerank retrieval",
];

const EMPTY_RESULT = { documents: [], failures: [] };

/** One ToolCall row exactly as logToolCall writes it for an ANSWERED search. */
function answered(provider: string, query: string) {
  return { toolName: `${provider}.search`, input: { query }, error: null };
}

/** One provider's line in a prior pass's persisted providerCoverage. */
function passRecord(provider: string, over: Record<string, unknown> = {}) {
  return {
    provider,
    attempted: true,
    completed: false,
    failed: false,
    documentsFound: 0,
    queriesIssued: PLAN.length,
    ...over,
  };
}

async function retrieve() {
  return runLiteratureRetrieval({
    run: {
      id: "r1",
      researchGoal: "agent memory mechanisms for long-term recall",
      normalizedGoal: null,
      domain: "AI / machine learning — LLM agent memory",
      constraints: {
        requiredEvidenceClasses: ["CODE_VERIFIED"],
        retrievalPlan: { queries: PLAN },
      },
      sourceConfig: {
        github: { enabled: true },
        pubmed: { enabled: true },
        openalex: { enabled: false },
        crossref: { enabled: false },
      },
      maxSources: 40,
    } as unknown as import("@prisma/client").ResearchRun,
    session: { id: "s1", runId: "r1" } as unknown as import("@prisma/client").AgentSession,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as never);
}

const queriesPutTo = (mock: typeof githubSearch) => mock.mock.calls.map((c) => (c[0] as { query: string }).query);

beforeEach(() => {
  toolCallRows.length = 0;
  priorPasses.length = 0;
  githubSearch.mockReset().mockResolvedValue(EMPTY_RESULT);
  pubmedSearch.mockReset().mockResolvedValue(EMPTY_RESULT);
});

describe("a query answered by one provider is not struck off another's list", () => {
  it("puts every plan query to the provider that 401'd, though pubmed already answered them all", async () => {
    priorPasses.push({
      output: {
        providerCoverage: [
          passRecord("pubmed", { completed: true, documentsFound: 12 }),
          passRecord("github", { failed: true, failureReason: "HTTP 401: Bad credentials" }),
        ],
      },
    });
    // Only pubmed's calls were answered. github's 401s are (correctly) absent:
    // logToolCall records them with `error` set, and an errored row is not an
    // answer.
    for (const q of PLAN) toolCallRows.push(answered("pubmed", q));

    const result = await retrieve();

    expect(
      queriesPutTo(githubSearch),
      "the pass scheduled to cover github issued nothing, because pubmed had already been asked",
    ).toEqual(PLAN);
    const github = result.output.providerCoverage.find((c) => c.provider === "github")!;
    expect(github.queriesIssued).toBe(PLAN.length);
  });

  it("still does not re-ask a provider a question it has already answered", async () => {
    // The counterpart. Without it the fix would just be "ask everyone
    // everything again", which is the API spend the filter exists to prevent.
    priorPasses.push({
      output: {
        providerCoverage: [
          passRecord("pubmed", { failed: true, failureReason: "HTTP 429: rate limited", queriesIssued: 1 }),
          passRecord("github", { failed: true, failureReason: "HTTP 401: Bad credentials" }),
        ],
      },
    });
    toolCallRows.push(answered("pubmed", PLAN[0]));

    await retrieve();

    expect(queriesPutTo(pubmedSearch), "pubmed was asked again what it had already answered").toEqual([
      PLAN[1],
      PLAN[2],
    ]);
    expect(queriesPutTo(githubSearch)).toEqual(PLAN);
  });
});
