import { describe, it, expect, vi, beforeEach } from "vitest";
import { hasReadableContent, maxEvidenceClassForSource, meetsClass } from "@/lib/agents/core/source-coverage";

/**
 * Evidence guard: a claim cannot be supported by a source we never read.
 *
 * Validation run cmt8n5d2j… reported a paper as EXTERNAL_MEASURED evidence
 * while its stored `abstract` was null — the pipeline held the title and
 * nothing else, and inferred "reports multi-hop benchmark results" from the
 * words in that title. External checking later showed the paper does report
 * those numbers, so the conclusion was correct; the pipeline simply had no
 * way to know that. Right by luck is not evidence discipline.
 *
 * The model is instructed not to do this, but instructions can be ignored, so
 * the downgrade is enforced in code. These tests exercise the enforcement.
 */

const { runAgentJsonMock, createdEvidence, emitEventMock, inspectRepositoryMock, githubSources } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn(),
  createdEvidence: [] as any[],
  emitEventMock: vi.fn().mockResolvedValue(undefined),
  inspectRepositoryMock: vi.fn(),
  githubSources: [] as any[],
}));

const LITERATURE_SOURCES = [
  // [0] title only — exactly the BRIDGE shape from the real run.
  { id: "src-titleonly", title: "BRIDGE: Quantized Inter-Document Graph With Personalized PageRank", abstract: null, sourceType: "crossref", year: 2026, doi: "10.1109/x", pmid: null, url: null },
  // [1] real content we actually hold.
  { id: "src-full", title: "A paper we really read", abstract: "x".repeat(400), sourceType: "openalex", year: 2025, doi: null, pmid: null, url: null },
];

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      findMany: vi.fn().mockResolvedValue([
        { id: "h1", title: "H", summary: "s", mechanism: "personalized pagerank over an entity graph", overallScore: 0.5, noveltyScore: 0.5, feasibilityScore: 0.5, impactScore: 0.5, confidenceScore: 0.5 },
      ]),
      findUnique: vi.fn().mockResolvedValue({ id: "h1", noveltyScore: 0.5, feasibilityScore: 0.5, impactScore: 0.5, confidenceScore: 0.5 }),
      update: vi.fn().mockResolvedValue({}),
    },
    sourceDocument: {
      // Two different queries reach this delegate: the prompt corpus
      // (`take: 30`, every provider) and the code-inspection candidate list
      // (`where.sourceType === "github"`, no take). They are answered
      // separately because the second is the one the inspection path depends
      // on, and collapsing them would hide which query actually ran.
      findMany: vi.fn(async (args: any) =>
        args?.where?.sourceType === "github" ? githubSources : LITERATURE_SOURCES,
      ),
    },
    // Repositories opened by earlier verification passes in this run.
    agentTask: { findMany: vi.fn().mockResolvedValue([]) },
    evidence: {
      create: vi.fn(async (args: any) => {
        createdEvidence.push(args.data);
        return args.data;
      }),
    },
  },
}));
vi.mock("@/lib/models/router", () => ({ ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "f" }) } }));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: emitEventMock }));
// Only the network boundary is replaced. repoFullNameOf and
// selectReposForInspection stay real, because the selection → inspection →
// persistence wiring is exactly what has no coverage: the run must resolve a
// stored SourceDocument to the same "owner/name" the inspection reports back,
// and a mock of the selector would assume the thing under test.
vi.mock("@/lib/sources/code-inspection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sources/code-inspection")>()),
  inspectRepository: inspectRepositoryMock,
}));

import { runVerification } from "@/lib/agents/scientist/verification";

function modelClaims(claims: any[]) {
  runAgentJsonMock.mockResolvedValue({ data: { perHypothesis: [{ hypothesisId: "h1", claims }] } });
}

async function run(constraints: unknown = null) {
  return runVerification({
    run: { id: "r1", researchGoal: "g", normalizedGoal: null, constraints } as any,
    session: { id: "s1" } as any,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as any);
}

beforeEach(() => {
  createdEvidence.length = 0;
  emitEventMock.mockClear();
  inspectRepositoryMock.mockReset();
  githubSources.length = 0;
});

describe("content-availability classification", () => {
  it("treats a null or trivially short abstract as unread", () => {
    expect(hasReadableContent({ abstract: null })).toBe(false);
    expect(hasReadableContent({ abstract: "   " })).toBe(false);
    expect(hasReadableContent({ abstract: "Too short to verify anything." })).toBe(false);
    expect(hasReadableContent({ abstract: "x".repeat(400) })).toBe(true);
  });

  it("caps a title-only source below CODE_VERIFIED and EXTERNAL_MEASURED", () => {
    const titleOnly = { abstract: null, sourceType: "crossref" };
    const cls = maxEvidenceClassForSource(titleOnly);
    expect(meetsClass(cls, "EXTERNAL_MEASURED")).toBe(false);
    expect(meetsClass(cls, "CODE_VERIFIED")).toBe(false);
  });

  it("caps a README-only repository at REPO_CLAIM, never CODE_VERIFIED", () => {
    const repo = { abstract: "y".repeat(500), sourceType: "github" };
    expect(maxEvidenceClassForSource(repo)).toBe("REPO_CLAIM");
    expect(meetsClass(maxEvidenceClassForSource(repo), "CODE_VERIFIED")).toBe(false);
  });
});

describe("verification downgrades claims against unread sources", () => {
  it("downgrades 'supports' to 'background' when the cited source has no content", async () => {
    modelClaims([
      { claim: "This method reports measured multi-hop gains.", supportType: "supports", sourceIndex: 0, quote: "invented quote", explanation: "the title says so", confidence: 0.9 },
    ]);

    const result = await run();

    expect(createdEvidence).toHaveLength(1);
    expect(createdEvidence[0].supportType).toBe("background");
    expect(createdEvidence[0].explanation).toContain("[evidence guard]");
    expect(result.output.downgradedClaims).toBe(1);
  });

  it("strips a fabricated quote from an unread source and caps confidence", async () => {
    modelClaims([
      { claim: "c", supportType: "supports", sourceIndex: 0, quote: "a quote that cannot exist", explanation: "e", confidence: 0.95 },
    ]);

    await run();

    expect(createdEvidence[0].quote).toBeNull();
    expect(createdEvidence[0].confidence).toBeLessThanOrEqual(0.3);
  });

  it("downgrades 'contradicts' and 'mixed' too, not just 'supports'", async () => {
    modelClaims([
      { claim: "c1", supportType: "contradicts", sourceIndex: 0, quote: null, explanation: "e", confidence: 0.8 },
      { claim: "c2", supportType: "mixed", sourceIndex: 0, quote: null, explanation: "e", confidence: 0.8 },
    ]);

    const result = await run();

    expect(createdEvidence.map((e) => e.supportType)).toEqual(["background", "background"]);
    expect(result.output.contradictions).toBe(0);
    expect(result.output.downgradedClaims).toBe(2);
  });

  it("leaves claims against a source we actually read untouched", async () => {
    modelClaims([
      { claim: "c", supportType: "supports", sourceIndex: 1, quote: "a real quote", explanation: "e", confidence: 0.9 },
    ]);

    const result = await run();

    expect(createdEvidence[0].supportType).toBe("supports");
    expect(createdEvidence[0].quote).toBe("a real quote");
    expect(createdEvidence[0].confidence).toBe(0.9);
    expect(result.output.downgradedClaims).toBe(0);
  });

  it("leaves 'background' and 'unsupported' against an unread source untouched", async () => {
    // These assert nothing about the source's content, so they are honest.
    modelClaims([
      { claim: "c1", supportType: "background", sourceIndex: 0, quote: null, explanation: "e", confidence: 0.5 },
      { claim: "c2", supportType: "unsupported", sourceIndex: null, quote: null, explanation: "e", confidence: 0.5 },
    ]);

    const result = await run();

    expect(createdEvidence.map((e) => e.supportType)).toEqual(["background", "unsupported"]);
    expect(result.output.downgradedClaims).toBe(0);
  });

  it("reports the downgrade as a visible event rather than silently rewriting", async () => {
    modelClaims([
      { claim: "c", supportType: "supports", sourceIndex: 0, quote: null, explanation: "e", confidence: 0.9 },
    ]);

    await run();

    const ev = emitEventMock.mock.calls.find((c) => String(c[0]?.title).includes("Evidence guard"));
    expect(ev).toBeDefined();
    expect(ev![0].payload.downgradedClaims).toBe(1);
  });

  it("tells the model which sources have no content, so absence differs from brevity", async () => {
    modelClaims([]);
    await run();

    const prompt = runAgentJsonMock.mock.calls[0][0].userPrompt as string;
    expect(prompt).toContain("[NO CONTENT RETRIEVED");
    // The source we did read must not be marked.
    const readSectionIdx = prompt.indexOf("A paper we really read");
    expect(prompt.slice(readSectionIdx, readSectionIdx + 200)).not.toContain("NO CONTENT RETRIEVED");
  });
});

/**
 * The code-inspection block inside runVerification is the ONLY path from
 * REPO_CLAIM to CODE_VERIFIED, and until now no test entered it: every call to
 * runVerification in this file passed a run with no `constraints`, so
 * `needsCodeEvidence` was false and the whole block was skipped. `grep -rn
 * codeInspections tests/` returned nothing. Selection, vocabulary derivation,
 * the repo-name round trip and the durable `codeInspections` record were all
 * unexercised — which is precisely where run cmtff3izu lost an inspection it
 * had actually performed.
 */
describe("code inspection: the only path from REPO_CLAIM to CODE_VERIFIED", () => {
  const CODE_RUN_CONSTRAINTS = {
    requiredEvidenceClasses: ["CODE_VERIFIED"],
    retrievalPlan: { queries: ["personalized pagerank retrieval", "multi-anchor graph memory"] },
  };

  const inspectionOf = (repo: string) => ({
    repo,
    outcome: "CODE_VERIFIED" as const,
    filesEnumerated: 42,
    filesExamined: ["src/rrf_fusion.py"],
    matches: [
      {
        file: "src/rrf_fusion.py",
        line: 22,
        symbol: "run_ppr",
        matchedTerm: "personalized pagerank",
        snippet: "graph.personalized_pagerank(seeds)",
        snippetLine: "    graph.personalized_pagerank(seeds)",
        inComment: false,
      },
    ],
    artifacts: { config: [], evaluation: [], results: [] },
    depth: "CODE_INSPECTED" as const,
    searchedTerms: ["personalized pagerank"],
    verdictReason: 'matched mechanism phrase "personalized pagerank" at src/rrf_fusion.py:22 in `run_ppr`',
    // The caveat fields, which this mock omitted while every real
    // CodeInspectionResult carries them as required properties.
    //
    // They are what distinguishes a partial search from an exhaustive one —
    // a truncated file tree, a size-capped file, a failed read — and they
    // used to be computed and then dropped at the persistence boundary, so a
    // repository whose 336 KB implementation file was never opened stored a
    // verdict identical to one produced by reading everything. Persisting
    // them is the fix; a mock that leaves them out is a mock asserting a
    // shape production never produces, which is how their absence stayed
    // invisible in the first place.
    treeTruncated: false,
    readFailures: [],
    matchesTruncatedIn: [],
    oversizeSkipped: [],
  });

  it("inspects the run's github sources and records the result in the task output", async () => {
    modelClaims([]);
    githubSources.push({
      id: "src-repo",
      title: "owner/repo",
      abstract: "A retrieval system using personalized pagerank over an entity graph.",
      sourceType: "github",
      url: "https://github.com/owner/repo",
    });
    inspectRepositoryMock.mockImplementation(async (repo: string) => inspectionOf(repo));

    const result = await run(CODE_RUN_CONSTRAINTS);

    // The durable record — not merely an event payload. This is what
    // claim-ledger.ts reads back to promote a claim to CODE_VERIFIED.
    expect(result.output.codeInspections, "the code-inspection block never ran").toHaveLength(1);
    const [rec] = result.output.codeInspections;
    expect(rec.repo).toBe("owner/repo");
    expect(rec.outcome).toBe("CODE_VERIFIED");
    expect(rec.depth).toBe("CODE_INSPECTED");
    expect(rec.matches[0]).toMatchObject({ file: "src/rrf_fusion.py", line: 22, symbol: "run_ppr" });

    // The repository name handed to the inspection must be the same
    // "owner/name" the ledger later derives from the stored SourceDocument.
    expect(inspectRepositoryMock).toHaveBeenCalledTimes(1);
    expect(inspectRepositoryMock.mock.calls[0][0]).toBe("owner/repo");

    // Searched with MECHANISM vocabulary from the retrieval plan, not the
    // goal's own prose — validation run #3 searched code for "exactly".
    const vocabulary = inspectRepositoryMock.mock.calls[0][1] as { phrases: string[]; terms: string[] };
    expect(vocabulary.phrases.length + vocabulary.terms.length).toBeGreaterThan(0);
    expect([...vocabulary.phrases, ...vocabulary.terms].join(" ").toLowerCase()).toContain("pagerank");
  });

  it("resolves the repository from the stored url, not only from a slug-shaped title", async () => {
    // The ledger and the inspection must agree on "owner/name" or a
    // successful inspection never reaches the claim it supports. A GitHub
    // document whose title is the repo description rather than the slug is
    // the ordinary case, and it must still resolve.
    modelClaims([]);
    githubSources.push({
      id: "src-repo",
      title: "SeCom: memory construction and retrieval for conversational agents",
      abstract: "personalized pagerank retrieval over conversation memory",
      sourceType: "github",
      url: "https://github.com/microsoft/SeCom",
    });
    inspectRepositoryMock.mockImplementation(async (repo: string) => inspectionOf(repo));

    const result = await run(CODE_RUN_CONSTRAINTS);

    expect(inspectRepositoryMock.mock.calls[0][0]).toBe("microsoft/SeCom");
    expect(result.output.codeInspections[0].repo).toBe("microsoft/SeCom");
  });

  it("a failed inspection is recorded as such, never as an empty success", async () => {
    modelClaims([]);
    githubSources.push({
      id: "src-repo",
      title: "owner/repo",
      abstract: "personalized pagerank retrieval",
      sourceType: "github",
      url: "https://github.com/owner/repo",
    });
    inspectRepositoryMock.mockResolvedValue({
      ...inspectionOf("owner/repo"),
      outcome: "INSPECTION_FAILED",
      depth: "REPO_FOUND",
      matches: [],
      failureReason: "repo metadata: HTTP 401: Bad credentials",
    });

    const result = await run(CODE_RUN_CONSTRAINTS);

    expect(result.output.codeInspections).toHaveLength(1);
    expect(result.output.codeInspections[0].outcome).toBe("INSPECTION_FAILED");
    expect(result.output.codeInspections[0].failureReason).toContain("401");
  });

  it("records what made a search partial, so a give-up is not stored as a genuine negative", async () => {
    // inspectRepository computes six caveats — a truncated file tree, a
    // size-capped file, a failed read, a per-file match cap, and the ratio of
    // files opened to files enumerated — each added to fix a specific way a
    // search can quietly stop short. All six were dropped at the persistence
    // boundary, surviving only inside the prose of an AgentEvent message that
    // nothing parses.
    //
    // Run cmtg7821u opened 12 of 48 source files in its best candidate and
    // skipped that repository's 336 KB store implementation for exceeding the
    // size cap. Its durable record showed neither, so that negative was stored
    // identically to one produced by reading everything — and a target-level
    // NO_CANDIDATE_FOUND was built on it.
    modelClaims([]);
    githubSources.push({
      id: "src-repo",
      title: "owner/repo",
      abstract: "personalized pagerank retrieval",
      sourceType: "github",
      url: "https://github.com/owner/repo",
    });
    inspectRepositoryMock.mockResolvedValue({
      ...inspectionOf("owner/repo"),
      outcome: "CODE_NOT_VERIFIED",
      depth: "README_READ",
      matches: [],
      filesEnumerated: 48,
      filesExamined: ["src/a.rs", "src/b.rs"],
      treeTruncated: true,
      readFailures: ["src/c.rs: HTTP 403"],
      oversizeSkipped: ["src/db.rs (336 KB > 195 KB cap)"],
    });

    const result = await run(CODE_RUN_CONSTRAINTS);
    const stored = result.output.codeInspections[0];

    expect(stored.filesExamined).toBe(2);
    expect(stored.filesEnumerated).toBe(48);
    expect(stored.treeTruncated).toBe(true);
    expect(stored.readFailures).toContain("src/c.rs: HTTP 403");
    expect(stored.oversizeSkipped[0]).toContain("336 KB");
    // The single flag downstream can gate on without re-deriving the rule.
    expect(stored.negativeIsPartial).toBe(true);
  });

  it("does not call an exhaustive search partial", async () => {
    // The over-correction guard. If everything enumerated was opened and no
    // caveat fired, the negative is as strong as this pipeline can make it,
    // and marking it partial would devalue the one result that is not.
    modelClaims([]);
    githubSources.push({
      id: "src-repo",
      title: "owner/repo",
      abstract: "personalized pagerank retrieval",
      sourceType: "github",
      url: "https://github.com/owner/repo",
    });
    inspectRepositoryMock.mockResolvedValue({
      ...inspectionOf("owner/repo"),
      outcome: "CODE_NOT_VERIFIED",
      depth: "README_READ",
      matches: [],
      filesEnumerated: 2,
      filesExamined: ["src/a.rs", "src/b.rs"],
    });

    const result = await run(CODE_RUN_CONSTRAINTS);

    expect(result.output.codeInspections[0].negativeIsPartial).toBe(false);
  });

  it("does not inspect anything when the run never asked for code-grade evidence", async () => {
    // The negative control. Without it the assertions above would also hold
    // for a build that inspected on every run, and an ordinary literature run
    // would silently pay for GitHub traffic it never needed.
    modelClaims([]);
    githubSources.push({
      id: "src-repo",
      title: "owner/repo",
      abstract: "personalized pagerank retrieval",
      sourceType: "github",
      url: "https://github.com/owner/repo",
    });
    inspectRepositoryMock.mockImplementation(async (repo: string) => inspectionOf(repo));

    const result = await run({ requiredEvidenceClasses: ["PAPER_CLAIM"] });

    expect(result.output.codeInspections).toEqual([]);
    expect(inspectRepositoryMock).not.toHaveBeenCalled();
  });
});
