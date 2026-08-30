import { describe, it, expect, vi } from "vitest";
import { extractTopicTerms, filterByRelevance, MIN_OVERLAP_TERMS } from "@/lib/agents/scientist/relevance-gate";
import type { NormalizedDocument } from "@/lib/sources/types";

const AGENT_MEMORY_GOAL =
  "Research goal: precise extraction and representation of assistant-turn content for long-term " +
  "agent memory. Focus on multi-anchor retrieval and temporal representation for conversational " +
  "agent memory systems, targeting LLM agent memory retrieval failures.";

function doc(overrides: Partial<NormalizedDocument> = {}): NormalizedDocument {
  return {
    sourceType: "openalex",
    title: "Untitled",
    raw: {},
    ...overrides,
  };
}

describe("extractTopicTerms", () => {
  it("excludes stopwords and generic technical filler words", () => {
    const terms = extractTopicTerms(AGENT_MEMORY_GOAL);
    expect(terms).not.toContain("extraction");
    expect(terms).not.toContain("representation");
    expect(terms).not.toContain("the");
    expect(terms).not.toContain("and");
    expect(terms).not.toContain("for");
  });

  it("keeps specific, meaningful vocabulary", () => {
    const terms = extractTopicTerms(AGENT_MEMORY_GOAL);
    expect(terms).toContain("agent");
    expect(terms).toContain("memory");
    expect(terms).toContain("retrieval");
  });

  it("returns an empty list for text with no usable words", () => {
    expect(extractTopicTerms("the a of in on")).toEqual([]);
    expect(extractTopicTerms("")).toEqual([]);
  });
});

describe("filterByRelevance", () => {
  // [2026-08-25] Reproduces the exact false positive from pilot run
  // cmt88rag60001p6crgu9coq5p: a GIS paper and a chemistry/LLM review were
  // cited as evidence for an agent-memory goal despite sharing only
  // generic words ("extraction", "representation") with it.
  it("rejects a document that only shares generic technical filler words with the goal (GIS false positive)", () => {
    const gisPaper = doc({
      title: "Feature extraction and spatial representation in GIS remote sensing pipelines",
      abstract: "A survey of extraction and representation techniques for geographic information systems.",
    });
    const result = filterByRelevance(AGENT_MEMORY_GOAL, [gisPaper]);
    expect(result.relevant).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].matchedTerms.length).toBeLessThan(MIN_OVERLAP_TERMS);
  });

  it("rejects a document that only shares generic technical filler words with the goal (chemistry/LLM false positive)", () => {
    const chemistryReview = doc({
      title: "A review of large language models for molecular representation extraction in chemistry",
      abstract: "We survey extraction and representation methods applied to chemical compound analysis.",
    });
    const result = filterByRelevance(AGENT_MEMORY_GOAL, [chemistryReview]);
    expect(result.relevant).toEqual([]);
    expect(result.rejected).toHaveLength(1);
  });

  it("accepts a document that genuinely overlaps the goal's specific vocabulary", () => {
    const onTopic = doc({
      title: "Multi-anchor retrieval for conversational agent memory",
      abstract: "We propose a retrieval mechanism for long-term agent memory in conversational LLM systems.",
    });
    const result = filterByRelevance(AGENT_MEMORY_GOAL, [onTopic]);
    expect(result.relevant).toEqual([onTopic]);
    expect(result.rejected).toEqual([]);
  });

  it("rejects a document with zero overlap", () => {
    const unrelated = doc({
      title: "Protein folding prediction using deep neural architectures",
      abstract: "A structural biology benchmark for folding accuracy.",
    });
    const result = filterByRelevance(AGENT_MEMORY_GOAL, [unrelated]);
    expect(result.relevant).toEqual([]);
    expect(result.rejected).toHaveLength(1);
  });

  it("fails open (treats everything as relevant) when the topic text has no usable terms", () => {
    const anyDoc = doc({ title: "Anything at all" });
    const result = filterByRelevance("the a of in on", [anyDoc]);
    expect(result.relevant).toEqual([anyDoc]);
    expect(result.topicTerms).toEqual([]);
  });

  // Replaces a test called "returns the matched terms for accepted and
  // rejected documents alike (diagnostics)" that was a verbatim duplicate of
  // "accepts a document that genuinely overlaps…" above and never read
  // `matchedTerms` at all. Its name could not be honoured either:
  // RelevanceGateResult.relevant is a bare NormalizedDocument[], so there are
  // no matched terms on the accepted side to return. What the gate does
  // record is why it rejected something, and that is what is asserted here —
  // a near miss has to name the terms it did share, or a threshold rejection
  // is indistinguishable from a document with nothing in common at all.
  it("names the terms a rejected document actually matched, so a near miss is diagnosable", () => {
    const nearMiss = doc({
      title: "Cache memory hierarchies in GPU rasterization",
      abstract: "Tiling strategies for texture caches on discrete graphics hardware.",
    });
    const noOverlap = doc({
      title: "Crystallography of perovskite thin films",
      abstract: "Lattice parameters measured by X-ray diffraction.",
    });

    const result = filterByRelevance(AGENT_MEMORY_GOAL, [nearMiss, noOverlap]);

    expect(result.relevant).toEqual([]);
    expect(result.rejected).toHaveLength(2);

    const nearMissRejection = result.rejected.find((r) => r.document === nearMiss)!;
    // It shares "memory" with the goal and nothing else — one term, below the
    // threshold of two. The diagnostic must say so rather than report zero.
    expect(nearMissRejection.matchedTerms).toContain("memory");
    expect(nearMissRejection.matchedTerms.length).toBeLessThan(MIN_OVERLAP_TERMS);

    const noOverlapRejection = result.rejected.find((r) => r.document === noOverlap)!;
    expect(noOverlapRejection.matchedTerms).toEqual([]);

    // Every reported term must be one the gate was actually looking for.
    for (const r of result.rejected) {
      for (const t of r.matchedTerms) expect(result.topicTerms).toContain(t);
    }
  });
});

// --- Integration: proves runLiteratureRetrieval actually applies the gate
// before SourceDocument.createMany, not just that the pure function above
// works in isolation.

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    sourceDocument: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // runLiteratureRetrieval consults source coverage before deciding which
    // providers still need a pass; no prior passes exist in this fixture.
    agentTask: { findMany: vi.fn().mockResolvedValue([]) },
    // …and reads pending follow-up searches requested by earlier agents
    // (the inquiry loop). None requested in this fixture.
    agentEvent: { findMany: vi.fn().mockResolvedValue([]) },
    toolCall: { findMany: vi.fn().mockResolvedValue([]) },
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
      pubmed: {
        ...actual.SOURCE_REGISTRY.pubmed,
        search: vi.fn().mockResolvedValue({
          documents: [
            {
              sourceType: "pubmed",
              title: "Multi-anchor retrieval for conversational agent memory",
              abstract: "A retrieval mechanism for long-term agent memory in conversational LLM systems.",
              raw: {},
            },
            {
              sourceType: "pubmed",
              title: "Feature extraction and spatial representation in GIS pipelines",
              abstract: "A survey of extraction and representation techniques for geographic information systems.",
              raw: {},
            },
          ],
          failures: [],
        }),
      },
    },
  };
});

// [2026-08-25] The inquiry loop. ReflectionAgent asked for "Empirical
// evaluations of bitemporal knowledge graph memory for LLM agents" and
// ProximityAgent flagged concrete coverage gaps; both were flattened into a
// prose `rationale` and never searched, so every later pass re-ran the opening
// plan and returned 0 new sources. The run asked exactly the right question
// and then ignored its own answer.
describe("requested follow-up searches actually get executed", () => {
  it("runs topics an earlier agent asked for, and does not re-run ones already searched", async () => {
    vi.resetModules();
    const { prisma } = await import("@/lib/db/prisma");

    vi.mocked(prisma.agentEvent.findMany).mockResolvedValue([
      { payload: { target: "literature_retrieval", queries: ["temporal reasoning benchmark agent memory", "already asked this"] } },
    ] as never);
    // One of the two was already issued in a prior pass — it must not repeat.
    // `toolName` is part of the row now: "already searched" is a per-provider
    // question (a query pubmed answered says nothing about github), so the
    // fixture has to say WHO answered it. pubmed is the only enabled provider
    // in this run.
    vi.mocked(prisma.toolCall.findMany).mockResolvedValue([
      { toolName: "pubmed.search", input: { query: "Already Asked This" } },
    ] as never);

    const { runLiteratureRetrieval } = await import("@/lib/agents/scientist/literature");
    const searchMock = vi.mocked((await import("@/lib/sources")).SOURCE_REGISTRY.pubmed.search);
    searchMock.mockClear();

    const run = {
      id: "r1",
      researchGoal: AGENT_MEMORY_GOAL,
      normalizedGoal: null,
      domain: "AI / machine learning — LLM agent memory",
      constraints: { retrievalPlan: { queries: ["original plan query"] } },
      sourceConfig: { openalex: { enabled: false }, crossref: { enabled: false }, github: { enabled: false } },
      maxSources: 20,
    } as unknown as import("@prisma/client").ResearchRun;

    await runLiteratureRetrieval({
      run,
      session: { id: "s1", runId: "r1" } as unknown as import("@prisma/client").AgentSession,
      task: { id: "t1", runId: "r1", sessionId: "s1" },
      signal: new AbortController().signal,
    } as never);

    const issued = searchMock.mock.calls.map((c) => (c[0] as { query: string }).query);
    expect(issued, "the requested follow-up topic was never searched").toContain(
      "temporal reasoning benchmark agent memory",
    );
    expect(issued, "an already-searched query was repeated").not.toContain("already asked this");
    // Requested topics lead; the original plan still runs after them.
    expect(issued[0]).toBe("temporal reasoning benchmark agent memory");
  });
});

describe("runLiteratureRetrieval (integration)", () => {
  it("drops the irrelevant document before it reaches SourceDocument.createMany", async () => {
    const { runLiteratureRetrieval } = await import("@/lib/agents/scientist/literature");
    const { prisma } = await import("@/lib/db/prisma");
    // This test asserts an absolute call count, so it must start from a clean
    // spy: the inquiry-loop test above also drives runLiteratureRetrieval.
    vi.mocked(prisma.sourceDocument.createMany).mockClear();
    vi.mocked(prisma.agentEvent.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.toolCall.findMany).mockResolvedValue([] as never);

    const run = {
      id: "r1",
      researchGoal: AGENT_MEMORY_GOAL,
      normalizedGoal: null,
      domain: "AI / machine learning — LLM agent memory",
      constraints: {},
      sourceConfig: { openalex: { enabled: false }, crossref: { enabled: false }, github: { enabled: false } },
      maxSources: 20,
    } as unknown as import("@prisma/client").ResearchRun;
    const session = { id: "s1", runId: "r1" } as unknown as import("@prisma/client").AgentSession;

    const result = await runLiteratureRetrieval({
      run,
      session,
      task: { id: "t1", runId: "r1", sessionId: "s1" },
      signal: new AbortController().signal,
    } as never);

    expect(result.output.irrelevantCount).toBe(1);
    expect(prisma.sourceDocument.createMany).toHaveBeenCalledTimes(1);
    const inserted = vi.mocked(prisma.sourceDocument.createMany).mock.calls[0][0] as {
      data: { title: string }[];
    };
    const titles = inserted.data.map((d) => d.title);
    expect(titles).toContain("Multi-anchor retrieval for conversational agent memory");
    expect(titles).not.toContain("Feature extraction and spatial representation in GIS pipelines");
  });
});

// [2026-08-25] Validation run #4 retrieved "Intersection Turn-Level Traffic Flow
// Prediction Based on Spatio-Temporal Dynamic Graph" for a goal about
// conversation-turn memory granularity. `turn`, `temporal` and `graph` are three
// shared words and the threshold is two, so it passed. Mechanism vocabulary
// travels across domains; the domain itself does not, so it is now checked
// separately.
describe("domain anchoring separates shared mechanism words from shared domain", () => {
  const TOPIC =
    "turn-level versus session-level memory granularity, temporal knowledge graph memory, " +
    "spreading activation retrieval for LLM agent memory";
  const DOMAIN = "AI / machine learning — LLM agent memory";

  const doc = (title: string, abstract = "") =>
    ({ title, abstract, sourceType: "openalex", externalId: title }) as never;

  it("rejects the traffic-prediction paper that run #4 actually retrieved", () => {
    const r = filterByRelevance(
      TOPIC,
      [doc("Intersection Turn-Level Traffic Flow Prediction Based on Spatio-Temporal Dynamic Graph Networks")],
      DOMAIN,
    );
    expect(r.relevant).toHaveLength(0);
    expect(r.rejected).toHaveLength(1);
  });

  it("rejects unrelated papers that share only generic technical words", () => {
    const r = filterByRelevance(
      TOPIC,
      [
        doc("QUANTUM ESPRESSO: a modular and open-source software project for quantum simulations of materials"),
        doc("Attention mechanisms in computer vision: A survey"),
      ],
      DOMAIN,
    );
    expect(r.relevant).toHaveLength(0);
  });

  it("keeps the genuinely relevant systems run #4 found", () => {
    const r = filterByRelevance(
      TOPIC,
      [
        doc(
          "microsoft/SeCom",
          "SeCom: On Memory Construction and Retrieval for Personalized Conversational Agents. Turn-level, " +
            "session-level and summarization-based memory struggle with retrieval accuracy.",
        ),
        doc(
          "Towards Probabilistic Bitemporal Knowledge Graphs",
          "A bitemporal knowledge graph model recording valid time and transaction time for agent memory facts.",
        ),
      ],
      DOMAIN,
    );
    expect(r.relevant).toHaveLength(2);
  });

  // [2026-08-30] The anchor was an unconditional AND over words pulled from a
  // free-text domain label. For "AI / machine learning — LLM agent memory" the
  // anchors are {machine, agent, memory}, so a repository README that never
  // uses one of those three words was rejected however much of the run's own
  // mechanism vocabulary it matched — and mechanism vocabulary is exactly what
  // a code host returns. The run's best evidence, discarded for not repeating
  // the label on the tin.
  it("keeps a document that matches the mechanism vocabulary but never says the domain's own words", () => {
    const bitemporalRepo = doc(
      "someone/bitemporal-store",
      "A bitemporal entity graph with valid-time and transaction-time edges. Supports " +
        "spreading activation over the graph and turn-level granularity for retrieval.",
    );

    const r = filterByRelevance(TOPIC, [bitemporalRepo], DOMAIN);

    expect(
      r.relevant,
      "a document matching four topic terms was rejected for not containing machine/agent/memory",
    ).toHaveLength(1);
  });

  it("still applies the anchor at the bare minimum overlap, where two words can be coincidence", () => {
    // The counterpart that keeps the tiebreak honest: the traffic-prediction
    // paper matches exactly MIN_OVERLAP_TERMS, which is where the domain has
    // to decide. Above that threshold the overlap speaks for itself.
    const r = filterByRelevance(
      TOPIC,
      [doc("Intersection Turn-Level Traffic Flow Prediction Based on Spatio-Temporal Dynamic Graph Networks")],
      DOMAIN,
    );
    expect(r.relevant).toHaveLength(0);
    expect(r.rejected[0].matchedTerms).toHaveLength(MIN_OVERLAP_TERMS);
  });

  it("fails open when no domain is given, rather than discarding everything", () => {
    const r = filterByRelevance(TOPIC, [doc("Some turn-level temporal graph paper")], undefined);
    expect(r.relevant.length + r.rejected.length).toBe(1);
    // Without a domain the gate must behave exactly as before this change.
    expect(r.relevant).toHaveLength(1);
  });
});
