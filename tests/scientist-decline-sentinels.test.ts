import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The other half of the decline contract: the verifiers in
 * src/lib/agents/core/verification.ts only accept an exact `declinedReason`
 * sentinel, so an agent that reaches a legitimate nothing-to-do outcome and
 * returns a bare zero is failed — and an agent that malfunctions and returns a
 * bare zero must be failed. These tests pin which is which at the source, for
 * the three agents that had no sentinel at all.
 *
 * They also pin the inverse: a sentinel must never be set on a path that has
 * not earned it, because a sentinel is a licence to pass verification.
 */

const h = vi.hoisted(() => ({
  hypotheses: [] as Record<string, unknown>[],
  totalHypotheses: 0,
  updates: [] as unknown[],
  toolResults: new Map<string, { documents: unknown[]; failures: { source: string; message: string }[] }>(),
  toolCalls: [] as string[],
  json: { data: {} as unknown },
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      findMany: vi.fn(async () => h.hypotheses),
      count: vi.fn(async () => h.totalHypotheses),
      update: vi.fn(async (args: unknown) => {
        h.updates.push(args);
        return args;
      }),
      updateMany: vi.fn(async (args: unknown) => {
        h.updates.push(args);
        return { count: 1 };
      }),
    },
    sourceDocument: {
      findMany: vi.fn(async () => []),
      createMany: vi.fn(async () => ({ count: 0 })),
    },
  },
}));

vi.mock("@/lib/models/router", () => ({
  ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "fake-1" }) },
}));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn(async () => undefined) }));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: vi.fn(async () => h.json) }));
vi.mock("@/lib/tools/registry", () => ({
  logToolCall: vi.fn(async (_ctx: unknown, toolName: string, _input: unknown, fn: () => Promise<unknown>) => {
    h.toolCalls.push(toolName);
    return fn();
  }),
}));

// Offline only: without this the registry's real adapters would issue live
// HTTP requests to ChEMBL/UniProt/AlphaFold from the unit suite.
vi.mock("@/lib/sources", () => {
  const stub = { documents: [], failures: [] };
  const search = vi.fn(async () => stub);
  return {
    SOURCE_IDS: ["pubmed", "openalex", "crossref", "chembl", "uniprot", "alphafold", "github"],
    SOURCE_REGISTRY: {
      chembl: { search },
      uniprot: { search },
      alphafold: { search },
    },
    DEFAULT_SOURCE_CONFIG: {
      chembl: { enabled: false, maxResults: 10 },
      uniprot: { enabled: false, maxResults: 10 },
      alphafold: { enabled: false, maxResults: 5 },
    },
    dedupeDocuments: (docs: unknown[]) => docs,
  };
});

import { runReflection } from "@/lib/agents/scientist/reflection";
import { runProximity } from "@/lib/agents/scientist/proximity";
import { runDomainRetrieval } from "@/lib/agents/scientist/domain";

type Run = import("@prisma/client").ResearchRun;
type Session = import("@prisma/client").AgentSession;

function ctxFor(run: Partial<Run>) {
  return {
    run: { id: "r1", researchGoal: "test goal", normalizedGoal: null, ...run } as unknown as Run,
    session: { id: "s1", runId: "r1" } as unknown as Session,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: undefined,
  };
}

function hypothesis(id: string) {
  return { id, title: id, summary: "s", mechanism: "m", riskLevel: "low", overallScore: 0.5 };
}

const scores = { novelty: 0.5, feasibility: 0.5, impact: 0.5, evidence: 0.5, confidence: 0.5 };

beforeEach(() => {
  h.hypotheses = [];
  h.totalHypotheses = 0;
  h.updates = [];
  h.toolCalls = [];
  h.json = { data: {} };
});

describe("runReflection declines explicitly", () => {
  it("names no_eligible_hypotheses when the run holds hypotheses but none can still be critiqued", async () => {
    // Every hypothesis was rejected by an earlier pass. Nothing is eligible,
    // no model call is made, and this is a legitimate completion — but only a
    // sentinel makes it distinguishable from an agent that broke.
    h.hypotheses = [];
    h.totalHypotheses = 4;

    const res = await runReflection(ctxFor({}));

    expect(res.output.declinedReason).toBe("no_eligible_hypotheses");
    expect(res.output.critiqued).toBe(0);
  });

  it("sets NO sentinel when the run holds no hypotheses at all", async () => {
    // Not a decline: reaching Reflection with an empty run means Generation
    // failed upstream, and the verifier must keep failing it.
    h.hypotheses = [];
    h.totalHypotheses = 0;

    const res = await runReflection(ctxFor({}));

    expect(res.output.declinedReason).toBeUndefined();
  });

  it("names invalid_hypothesis_ids when every critique cited an id absent from the run", async () => {
    // The model produced four critiques and not one could be applied. Reported
    // as `critiqued: 4` with no sentinel, this passed verification and the run
    // recorded four hypotheses as critiqued with not one score changed.
    h.hypotheses = [hypothesis("h1"), hypothesis("h2")];
    h.json = {
      data: {
        critiques: ["ghost-1", "ghost-2", "ghost-3", "ghost-4"].map((hypothesisId) => ({
          hypothesisId,
          strengths: [],
          weaknesses: [],
          logicalGaps: [],
          unsupportedAssumptions: [],
          scores,
          recommendation: "keep",
        })),
        retrievalNeeded: [],
      },
    };

    const res = await runReflection(ctxFor({}));

    expect(res.output.revisions).toBe(0);
    expect(res.output.declinedReason).toBe("invalid_hypothesis_ids");
    expect(h.updates).toHaveLength(0);
  });

  it("sets no sentinel when critiques were actually applied", async () => {
    h.hypotheses = [hypothesis("h1")];
    h.json = {
      data: {
        critiques: [
          {
            hypothesisId: "h1",
            strengths: [],
            weaknesses: [],
            logicalGaps: [],
            unsupportedAssumptions: [],
            scores,
            recommendation: "keep",
          },
        ],
        retrievalNeeded: [],
      },
    };

    const res = await runReflection(ctxFor({}));

    expect(res.output.revisions).toBe(1);
    expect(res.output.declinedReason).toBeUndefined();
  });
});

describe("runProximity declines explicitly", () => {
  it("names no_candidates when there are no hypotheses to cluster", async () => {
    h.hypotheses = [];

    const res = await runProximity(ctxFor({}));

    expect(res.output.declinedReason).toBe("no_candidates");
  });

  it("names invalid_hypothesis_ids when every proposed cluster cited unknown ids", async () => {
    h.hypotheses = [hypothesis("h1"), hypothesis("h2")];
    h.json = {
      data: {
        clusters: [
          { label: "A", hypothesisIds: ["ghost-1"] },
          { label: "B", hypothesisIds: ["ghost-2", "ghost-3"] },
        ],
        underexplored: [],
        recommendMoreGeneration: false,
      },
    };

    const res = await runProximity(ctxFor({}));

    expect(res.output.clusters).toHaveLength(0);
    expect(res.output.droppedForBadIds).toBe(2);
    expect(res.output.declinedReason).toBe("invalid_hypothesis_ids");
  });

  it("sets no sentinel when clusters were actually written", async () => {
    h.hypotheses = [hypothesis("h1"), hypothesis("h2")];
    h.json = {
      data: {
        clusters: [{ label: "A", hypothesisIds: ["h1", "h2"] }],
        underexplored: [],
        recommendMoreGeneration: false,
      },
    };

    const res = await runProximity(ctxFor({}));

    expect(res.output.clusters).toHaveLength(1);
    expect(res.output.declinedReason).toBeUndefined();
  });
});

describe("runDomainRetrieval declines explicitly, and never searches with task prose", () => {
  it("names no_domain_sources when no domain source is enabled", async () => {
    const res = await runDomainRetrieval(ctxFor({ sourceConfig: {}, constraints: {} } as Partial<Run>));

    expect(res.output.declinedReason).toBe("no_domain_sources");
    expect(res.output.queriesIssued).toBe(0);
    expect(h.toolCalls).toHaveLength(0);
  });

  it("declines rather than searching ChEMBL for an English task description", async () => {
    // The fallback used to hand ChEMBL's molecule index and UniProt's protein
    // index the first 80 characters of the goal whenever no entity was named.
    // Those searches return nothing, reliably, and the pass then recorded
    // `attempted: ["chembl","uniprot"], stored: 0, failures: []` — which reads
    // as "we searched the chemistry and protein databases and there is nothing
    // there" when the truth is "this run never had a compound to look up".
    // Same root pattern as the CODE_VERIFIED defect: task-meta prose used as
    // domain vocabulary.
    const res = await runDomainRetrieval(
      ctxFor({
        normalizedGoal:
          "Confirm all enabled sources were queried and assign an explicit evidence class for each candidate",
        sourceConfig: { chembl: { enabled: true }, uniprot: { enabled: true } },
        constraints: {},
      } as Partial<Run>),
    );

    expect(h.toolCalls, "no search may be sent for task prose").toHaveLength(0);
    expect(res.output.attempted).toEqual([]);
    expect(res.output.queriesIssued).toBe(0);
    expect(res.output.declinedReason).toBe("no_domain_entities");
  });

  it("still searches when the constraints name real entities", async () => {
    // The counterpart that stops the assertion above from disabling domain
    // retrieval outright.
    const res = await runDomainRetrieval(
      ctxFor({
        normalizedGoal: "anything",
        sourceConfig: { uniprot: { enabled: true } },
        constraints: { domainEntities: { proteins: ["TP53"] } },
      } as Partial<Run>),
    );

    expect(res.output.attempted).toContain("uniprot");
    expect(res.output.queriesIssued).toBeGreaterThan(0);
    expect(res.output.declinedReason).toBeUndefined();
  });

  it("still searches when the goal itself names its subject", async () => {
    const res = await runDomainRetrieval(
      ctxFor({
        normalizedGoal: "BRD4 inhibitors in triple-negative breast cancer",
        sourceConfig: { chembl: { enabled: true } },
        constraints: {},
      } as Partial<Run>),
    );

    expect(res.output.attempted).toContain("chembl");
    expect(res.output.declinedReason).toBeUndefined();
  });
});
