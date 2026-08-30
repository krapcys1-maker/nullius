import { describe, it, expect } from "vitest";
import { selectReposForInspection, repoFullNameOf, type InspectableSource } from "@/lib/sources/code-inspection";
import type { MechanismVocabulary } from "@/lib/agents/core/mechanism-terms";

/**
 * The defect this covers set the ceiling on the whole project.
 *
 * Selection was `sources.filter(github).slice(0, 3)` over a list ordered by
 * `createdAt desc` — the three most recently *retrieved* repositories, with no
 * notion of relevance. Across 39 runs, 108 GitHub repositories were fetched
 * and 15 were ever opened; no claim in 29 final reports ever exceeded
 * REPO_CLAIM, which is all an unopened repository can support.
 */

const VOCAB: MechanismVocabulary = {
  phrases: [
    "bitemporal knowledge graph",
    "personalized pagerank retrieval",
    "reciprocal rank fusion",
    "conversational memory",
    "agent memory",
  ],
  terms: ["bitemporal", "pagerank", "reciprocal", "fusion", "memory", "retrieval", "temporal", "graph"],
};

/**
 * The twelve repositories run cmtfhykdq (V14, 2026-08-30) retrieved, in the
 * order the old code saw them.
 *
 * Production reads `orderBy: { createdAt: "desc" }` — NEWEST FIRST — then took
 * `.slice(0, 3)`. So the least relevant, most recently retrieved repositories
 * sat at the head of this list and were the ones opened, while the three that
 * answer the goal's three failure modes were retrieved earliest, sat at the
 * tail, and were never touched.
 *
 * The ordering here is load-bearing. A first draft listed the failure-mode
 * candidates first, and every ranking assertion below then passed even with
 * ranking disabled, because slice(0,3) happened to take them. Reverting the
 * fix is what exposed that. This list is faithful to production.
 */
const V14_SOURCES: InspectableSource[] = [
  // Newest three: exactly what the old selector opened.
  {
    title: "Muskansuman/AutoValuator-AI-LLM-Powered-Car-Price-Prediction-Assistant",
    url: "https://github.com/Muskansuman/AutoValuator-AI-LLM-Powered-Car-Price-Prediction-Assistant",
    sourceType: "github",
    abstract: "An LLM powered assistant that predicts used car prices from listing attributes.",
  },
  {
    title: "STiFLeR7/memex",
    url: "https://github.com/STiFLeR7/memex",
    sourceType: "github",
    abstract: "A small memex-style note store.",
  },
  {
    title: "douglasjordan2/c0",
    url: "https://github.com/douglasjordan2/c0",
    sourceType: "github",
    abstract: "Scratch repository.",
  },
  {
    title: "ardiannurcahya/open-graph-memory",
    url: "https://github.com/ardiannurcahya/open-graph-memory",
    sourceType: "github",
    abstract: "Open graph memory experiment.",
  },
  // A paper in the middle: must never be selected, whatever it says.
  {
    title: "Spreading activation in semantic networks",
    url: "https://openalex.org/W123",
    sourceType: "openalex",
    abstract: "Classic account of spreading activation and priming in semantic memory retrieval.",
  },
  {
    title: "Shadow-Azure/Golem",
    url: "https://github.com/Shadow-Azure/Golem",
    sourceType: "github",
    abstract: "A general purpose assistant scaffold.",
  },
  {
    title: "huypham-0607/startorch",
    url: "https://github.com/huypham-0607/startorch",
    sourceType: "github",
    abstract: "Retrieval experiments over graph structures.",
  },
  {
    title: "arc-labs-ai/brain-db",
    url: "https://github.com/arc-labs-ai/brain-db",
    sourceType: "github",
    abstract: "A database for agent memory with temporal fields.",
  },
  {
    title: "hippmem/hippmem",
    url: "https://github.com/hippmem/hippmem",
    sourceType: "github",
    abstract: "Associative agent memory with spreading activation over a graph.",
  },
  // Retrieved earliest, so last here — and never opened by the old selector.
  {
    title: "inite-ai/inite-brain-service",
    url: "https://github.com/inite-ai/inite-brain-service",
    sourceType: "github",
    abstract: "Bitemporal knowledge graph memory service recording both event time and transaction time.",
  },
  {
    title: "artemMprokhorov/hippograph-pro",
    url: "https://github.com/artemMprokhorov/hippograph-pro",
    sourceType: "github",
    abstract:
      "Graph memory with reciprocal rank fusion over multiple retrieval candidates and temporal decay. " +
      "Benchmarked on multi-hop question answering.",
  },
  {
    title: "microsoft/SeCom",
    url: "https://github.com/microsoft/SeCom",
    sourceType: "github",
    abstract:
      "On Memory Construction and Retrieval for Personalized Conversational Agents. Turn-level, session-level " +
      "and summarization-based memory struggle with retrieval accuracy; SeCom constructs conversational memory " +
      "at topical segment granularity.",
  },
];

const pick = (limit: number, seen: ReadonlySet<string> = new Set()) =>
  selectReposForInspection(V14_SOURCES, VOCAB, seen, limit).map((r) => r.repo);

describe("repository selection opens the relevant repositories, not the recent ones", () => {
  it("selects all three failure-mode candidates, though they are last in the corpus", () => {
    // MAX_REPOS_INSPECTED is 6 in production. Asserting at 3 would over-specify:
    // three failure modes competing for three slots makes the assertion about
    // tie-breaking rather than about relevance, which is not what this guards.
    const chosen = pick(6);

    expect(chosen).toContain("microsoft/SeCom");
    expect(chosen).toContain("artemMprokhorov/hippograph-pro");
    expect(chosen).toContain("inite-ai/inite-brain-service");
  });

  it("ranks a failure-mode candidate above every irrelevant repository", () => {
    const chosen = pick(12);
    const worstRelevant = Math.max(
      chosen.indexOf("microsoft/SeCom"),
      chosen.indexOf("artemMprokhorov/hippograph-pro"),
      chosen.indexOf("inite-ai/inite-brain-service"),
    );
    const bestIrrelevant = Math.min(
      ...["douglasjordan2/c0", "STiFLeR7/memex", "Shadow-Azure/Golem"]
        .map((r) => chosen.indexOf(r))
        .filter((i) => i >= 0),
    );

    expect(worstRelevant).toBeLessThan(bestIrrelevant);
  });

  it("does not open the car price predictor before them", () => {
    // V14 opened exactly this one and skipped all three above.
    expect(pick(6)).not.toContain(
      "Muskansuman/AutoValuator-AI-LLM-Powered-Car-Price-Prediction-Assistant",
    );
  });

  it("never selects a non-github source", () => {
    const all = selectReposForInspection(V14_SOURCES, VOCAB, new Set(), 50);
    expect(all.every((r) => r.source.sourceType === "github")).toBe(true);
  });

  it("prefers a repository this run has not opened yet", () => {
    // The strongest candidate, already read: a second pass must move on rather
    // than re-read it. V14 performed 75 inspections across 5 repositories.
    const chosen = selectReposForInspection(V14_SOURCES, VOCAB, new Set(["microsoft/SeCom"]), 3);

    expect(chosen[0].repo).not.toBe("microsoft/SeCom");
    expect(chosen.map((r) => r.repo)).toContain("artemMprokhorov/hippograph-pro");
  });

  it("still re-reads an already-seen repository rather than doing nothing", () => {
    // When everything has been read once, a pass should fall back to the best
    // of them, not silently perform no work.
    const seen = new Set(V14_SOURCES.map((s) => repoFullNameOf(s.url, s.title)).filter(Boolean) as string[]);
    const chosen = selectReposForInspection(V14_SOURCES, VOCAB, seen, 2);

    expect(chosen).toHaveLength(2);
    expect(chosen.every((r) => r.seenBefore)).toBe(true);
  });

  it("deduplicates a repository retrieved twice", () => {
    const dup = [...V14_SOURCES, V14_SOURCES[V14_SOURCES.length - 1]];
    const chosen = selectReposForInspection(dup, VOCAB, new Set(), 50);
    expect(chosen.filter((r) => r.repo === "microsoft/SeCom")).toHaveLength(1);
  });

  it("respects the limit and handles an empty corpus", () => {
    expect(pick(2)).toHaveLength(2);
    expect(selectReposForInspection([], VOCAB, new Set(), 5)).toEqual([]);
  });
});

describe("repoFullNameOf", () => {
  it("reads owner/name out of a github url", () => {
    expect(repoFullNameOf("https://github.com/microsoft/SeCom", "x")).toBe("microsoft/SeCom");
    expect(repoFullNameOf("https://github.com/microsoft/SeCom.git", "x")).toBe("microsoft/SeCom");
  });

  it("falls back to a title already shaped like owner/name", () => {
    expect(repoFullNameOf(null, "microsoft/SeCom")).toBe("microsoft/SeCom");
  });

  it("returns null when neither is a repository", () => {
    expect(repoFullNameOf("https://openalex.org/W123", "Some paper title")).toBeNull();
  });
});
