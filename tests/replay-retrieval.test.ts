import { describe, it, expect, vi, beforeEach } from "vitest";
import { replayRegistry, recordedBadCredentials, recordedFailures, type ReplayHandle } from "./support/replay";

/**
 * Retrieval behaviour, tested offline against real recorded provider
 * responses instead of a live 45-minute run.
 *
 * The scenarios here are the ones twelve live runs could not test, because
 * you cannot ask GitHub to have an expired token on demand. Two of them —
 * the 401 and the 422 — are not hypotheticals: they are the recorded
 * responses that made runs cmtf8woru and cmtfahu4h reach zero code evidence
 * while reporting that they had searched.
 */

const holder: { handle: ReplayHandle | null } = { handle: null };

vi.mock("@/lib/sources", async () => {
  const actual = await vi.importActual<typeof import("@/lib/sources")>("@/lib/sources");
  return {
    ...actual,
    get SOURCE_REGISTRY() {
      return holder.handle?.registry ?? {};
    },
  };
});

const { toolCallCreate } = vi.hoisted(() => ({ toolCallCreate: vi.fn().mockResolvedValue({}) }));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    sourceDocument: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    toolCall: { create: toolCallCreate, findMany: vi.fn().mockResolvedValue([]) },
    agentEvent: { findMany: vi.fn().mockResolvedValue([]) },
    agentTask: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn().mockResolvedValue({}) }));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue({}) }));

import { runLiteratureRetrieval } from "@/lib/agents/scientist/literature";

const PLAN = ["bitemporal knowledge graph", "personalized pagerank retrieval", "multi-hop retrieval"];

function ctxWith(sources: string[]) {
  const sourceConfig: Record<string, { enabled: boolean; maxResults: number }> = {};
  for (const s of ["pubmed", "openalex", "crossref", "github", "chembl", "uniprot", "alphafold"]) {
    sourceConfig[s] = { enabled: sources.includes(s), maxResults: 10 };
  }
  return {
    run: {
      id: "run-replay",
      researchGoal: "Find existing measured or code-verified solutions for LLM agent memory failure modes.",
      normalizedGoal: null,
      domain: "AI / machine learning — LLM agent memory",
      maxSources: 30,
      sourceConfig,
      constraints: {
        requiredEvidenceClasses: ["CODE_VERIFIED", "EXTERNAL_MEASURED"],
        retrievalPlan: { queries: PLAN, sources },
      },
    },
    session: { id: "sess-replay" },
    task: { id: "task-replay", runId: "run-replay", sessionId: "sess-replay" },
    signal: new AbortController().signal,
  } as unknown as Parameters<typeof runLiteratureRetrieval>[0];
}

const coverageFor = (out: unknown, provider: string) =>
  (out as { providerCoverage: { provider: string; failed: boolean; completed: boolean; failureReason?: string }[] })
    .providerCoverage.find((c) => c.provider === provider);

beforeEach(() => {
  toolCallCreate.mockClear();
  holder.handle = null;
});

describe("a provider that fails every call is reported as failed, not as empty", () => {
  it("marks GitHub failed — not completed-with-nothing — when every call returns 401", async () => {
    // The exact recorded response from the expired token.
    holder.handle = replayRegistry(["github", "openalex"], { force: { github: recordedBadCredentials() } });

    const result = await runLiteratureRetrieval(ctxWith(["github", "openalex"]));

    const github = coverageFor(result.output, "github");
    expect(github?.failed).toBe(true);
    expect(github?.completed).toBe(false);
    expect(github?.failureReason).toContain("401");
  });

  it("distinguishes it from a provider that genuinely searched and found nothing", async () => {
    // Same zero documents, entirely different meaning. Before the coverage
    // record existed these two were the same observation, which is how "we
    // could not look" became "there is nothing there".
    holder.handle = replayRegistry(["github", "openalex"], { empty: ["github"] });

    const result = await runLiteratureRetrieval(ctxWith(["github", "openalex"]));

    const github = coverageFor(result.output, "github");
    expect(github?.failed).toBe(false);
    expect(github?.completed).toBe(true);
  });

  it("writes the 401 into the ToolCall error column, so an audit query can see it", async () => {
    // The adapter catches its own transport error and returns it rather than
    // throwing, so logToolCall's catch block never runs. Every one of V12's
    // 39 GitHub calls was stored with error = NULL until this was fixed.
    holder.handle = replayRegistry(["github"], { force: { github: recordedBadCredentials() } });

    await runLiteratureRetrieval(ctxWith(["github"]));

    const rows = toolCallCreate.mock.calls.map((c) => c[0].data as { toolName: string; error: string | null });
    const githubRows = rows.filter((r) => r.toolName === "github.search");
    expect(githubRows.length).toBeGreaterThan(0);
    expect(githubRows.every((r) => typeof r.error === "string" && r.error.includes("401"))).toBe(true);
  });

  it("keeps a healthy provider unaffected by a broken one", async () => {
    holder.handle = replayRegistry(["github", "openalex"], { force: { github: recordedBadCredentials() } });

    const result = await runLiteratureRetrieval(ctxWith(["github", "openalex"]));

    expect(coverageFor(result.output, "openalex")?.failed).toBe(false);
    expect(holder.handle.queriesFor("openalex.search").length).toBeGreaterThan(0);
  });
});

describe("every recorded failure shape is handled the same way", () => {
  // Recorded from real runs: 401 bad credentials, 403 rate limit, 422 query
  // too long. Each was discovered by a live run failing; none had a test.
  const shapes = recordedFailures("github.search");

  it("has recordings of more than one distinct failure", () => {
    expect(shapes.length).toBeGreaterThan(1);
  });

  it.each(shapes.map((s, i) => [i, JSON.stringify(s.output).slice(0, 60)] as const))(
    "shape %i is recorded as a provider failure (%s…)",
    async (i) => {
      holder.handle = replayRegistry(["github"], { force: { github: shapes[i].output } });

      const result = await runLiteratureRetrieval(ctxWith(["github"]));

      expect(coverageFor(result.output, "github")?.failed).toBe(true);
    },
  );
});
