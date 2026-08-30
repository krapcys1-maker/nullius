import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * [2][9] The verdict gate: MetaReview must not be able to claim "no qualifying
 * candidates" when a required source was never searched.
 *
 * This is the regression test for the core of the 2026-08-25 incident. The
 * pipeline required CODE_VERIFIED evidence, never queried a code host, and then
 * rejected every hypothesis for lacking CODE_VERIFIED evidence — a verdict
 * about the world drawn from a hole in our own coverage.
 *
 * The model is mocked to *propose* ZERO_QUALIFYING_CANDIDATES in every case
 * here, so these tests isolate exactly one thing: whether the gate overrides it
 * based on real coverage state. A fix that merely prompted the model more
 * firmly would fail these.
 */

const { runAgentJsonMock, assessSourceCoverageMock, emitEventMock, createdReports } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn(),
  assessSourceCoverageMock: vi.fn(),
  emitEventMock: vi.fn().mockResolvedValue(undefined),
  createdReports: [] as any[],
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    researchRun: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "r1", researchGoal: "g", normalizedGoal: null, domain: null, constraints: {}, sourceConfig: {}, status: "running", completionConfidence: null }) },
    hypothesis: { findMany: vi.fn().mockResolvedValue([{ id: "h1", title: "H1", summary: "s", mechanism: "m", testability: "t", overallScore: 0.5, status: "debated", riskLevel: "low" }]), update: vi.fn().mockResolvedValue({}) },
    debateRound: { findMany: vi.fn().mockResolvedValue([]) },
    ranking: { findMany: vi.fn().mockResolvedValue([]) },
    evidence: { findMany: vi.fn().mockResolvedValue([]) },
    sourceDocument: { findMany: vi.fn().mockResolvedValue([]) },
    completionAssessment: { findFirst: vi.fn().mockResolvedValue(null) },
    agentMemory: { findMany: vi.fn().mockResolvedValue([]) },
    // Read by the claim ledger to find how deeply each repository was actually
    // inspected — see tests/inspection-raises-evidence-class.test.ts. These
    // cases are about the verdict gate, so no inspections is the right fixture.
    agentTask: { findMany: vi.fn().mockResolvedValue([]) },
    finalReport: {
      create: vi.fn(async (args: any) => {
        createdReports.push(args.data);
        return { id: "report-1", ...args.data };
      }),
    },
  },
}));
vi.mock("@/lib/models/router", () => ({ ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "fake-1" }) } }));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));
vi.mock("@/lib/agents/core/memory", () => ({ writeMemory: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: emitEventMock }));
vi.mock("@/lib/research-memory/pipeline-bridge", () => ({ retainRunOutputs: vi.fn().mockResolvedValue({ attempted: 0, retained: 0 }) }));
vi.mock("@/lib/agents/core/source-coverage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/core/source-coverage")>();
  return { ...actual, assessSourceCoverage: assessSourceCoverageMock };
});

import { runMetaReview } from "@/lib/agents/scientist/meta-review";

function modelProposes(verdict: string) {
  runAgentJsonMock.mockResolvedValue({
    data: {
      title: "A report title here",
      executiveSummary: "x".repeat(60),
      topHypothesesNarrative: "y".repeat(60),
      bestHypothesis: { id: "h1", title: "H1", rationale: "r" },
      evidenceTable: [],
      contradictoryEvidence: [],
      unsupportedClaims: [],
      nextExperimentsHighLevel: ["next"],
      falsificationCriteria: ["falsify"],
      limitations: ["limit"],
      openQuestions: ["open"],
      unresolvedGaps: [],
      // Zod's .default([]) fills this in production; the mock bypasses Zod, so
      // it must supply what the schema guarantees or it misrepresents the
      // contract the renderer is typed against.
      mechanismProfiles: [],
      candidateVerdict: verdict,
    },
  });
}

function coverage(over: Partial<Awaited<ReturnType<typeof import("@/lib/agents/core/source-coverage").assessSourceCoverage>>>) {
  assessSourceCoverageMock.mockResolvedValue({
    verdict: "COVERAGE_COMPLETE",
    complete: true,
    missingProviders: [],
    failedProviders: [],
    requiredClasses: [],
    coverage: [],
    gapSummary: "all required sources were searched",
    ...over,
  });
}

async function run() {
  return runMetaReview({
    run: { id: "r1" } as any,
    session: { id: "s1" } as any,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as any);
}

beforeEach(() => {
  createdReports.length = 0;
  emitEventMock.mockClear();
});

describe("[2] required provider never searched", () => {
  it("overrides ZERO_QUALIFYING_CANDIDATES to INCOMPLETE_SOURCE_COVERAGE", async () => {
    modelProposes("ZERO_QUALIFYING_CANDIDATES");
    coverage({
      verdict: "INCOMPLETE_SOURCE_COVERAGE",
      complete: false,
      missingProviders: ["github"],
      requiredClasses: ["CODE_VERIFIED"],
      gapSummary: "required provider(s) never searched: github (needed for evidence class(es): CODE_VERIFIED)",
    });

    await run();

    expect(createdReports[0].json.candidateVerdict).toBe("INCOMPLETE_SOURCE_COVERAGE");
    expect(createdReports[0].json.verdictOverride).not.toBeNull();
    expect(createdReports[0].json.verdictOverride.proposedVerdict).toBe("ZERO_QUALIFYING_CANDIDATES");
  });

  it("also overrides the softer NO_CANDIDATES_IN_SEARCHED_SOURCES", async () => {
    modelProposes("NO_CANDIDATES_IN_SEARCHED_SOURCES");
    coverage({ verdict: "INCOMPLETE_SOURCE_COVERAGE", complete: false, missingProviders: ["github"], requiredClasses: ["CODE_VERIFIED"] });

    await run();
    expect(createdReports[0].json.candidateVerdict).toBe("INCOMPLETE_SOURCE_COVERAGE");
  });

  it("records the override as a visible event, not a silent rewrite", async () => {
    modelProposes("ZERO_QUALIFYING_CANDIDATES");
    coverage({ verdict: "INCOMPLETE_SOURCE_COVERAGE", complete: false, missingProviders: ["github"], requiredClasses: ["CODE_VERIFIED"] });

    await run();

    const override = emitEventMock.mock.calls.find((c) => String(c[0]?.title).includes("Verdict overridden"));
    expect(override).toBeDefined();
    expect(override![0].payload.missingProviders).toContain("github");
  });

  it("surfaces the exact gap in the rendered report", async () => {
    modelProposes("ZERO_QUALIFYING_CANDIDATES");
    coverage({
      verdict: "INCOMPLETE_SOURCE_COVERAGE",
      complete: false,
      missingProviders: ["github"],
      requiredClasses: ["CODE_VERIFIED"],
      gapSummary: "required provider(s) never searched: github (needed for evidence class(es): CODE_VERIFIED)",
      coverage: [{ provider: "github", required: true, enabled: true, attempted: false, completed: false, failed: false, documentsFound: 0, verifiedArtifacts: 0 }],
    });

    await run();

    const md = createdReports[0].markdown as string;
    expect(md).toContain("INCOMPLETE_SOURCE_COVERAGE");
    expect(md).toContain("Source coverage");
    expect(md).toContain("github");
  });
});

// [2026-08-25] Hypothesis.mechanism is one free-text field answering "what is
// this", which is enough to decide whether a system exists and useless for
// deciding whether to test it. A tester needs the atomic operator and — above
// all — where it should fail, or no cheap falsifying contrast can be designed.
describe("mechanism profiles reach the report", () => {
  it("renders the operator, causal chain and failure regime", async () => {
    runAgentJsonMock.mockResolvedValue({
      data: {
        title: "A report title here",
        executiveSummary: "x".repeat(60),
        topHypothesesNarrative: "y".repeat(60),
        bestHypothesis: { id: "h1", title: "H1", rationale: "r" },
        evidenceTable: [],
        contradictoryEvidence: [],
        unsupportedClaims: [],
        nextExperimentsHighLevel: ["next"],
        falsificationCriteria: ["falsify"],
        limitations: ["limit"],
        openQuestions: ["open"],
        unresolvedGaps: [],
        mechanismProfiles: [
          {
            hypothesisId: "h1",
            what: "Personalized PageRank over a document graph",
            how: ["seed from semantic top-k", "expand graph neighbourhood", "diffuse and re-rank"],
            whyItMayHelp: "recovers evidence distributed across documents that one anchor misses",
            whenItApplies: "multi-hop questions with evidence spread over several documents",
            whenItMayHurt: ["dense irrelevant neighbourhoods dilute the ranking", "wrong seed entities"],
          },
        ],
        candidateVerdict: "CANDIDATES_FOUND",
      },
    });
    coverage({ complete: true, verdict: "COVERAGE_COMPLETE" });

    await run();

    const md = createdReports[0].markdown as string;
    expect(md).toContain("Mechanism profiles");
    expect(md).toContain("Personalized PageRank over a document graph");
    expect(md).toContain("diffuse and re-rank");
    expect(md).toContain("When it may hurt");
    expect(md).toContain("dense irrelevant neighbourhoods");
  });

  it("omits the section entirely when there is no candidate to profile", async () => {
    modelProposes("NO_CANDIDATES_IN_SEARCHED_SOURCES");
    coverage({ complete: true, verdict: "COVERAGE_COMPLETE" });

    await run();

    expect(createdReports[0].markdown as string).not.toContain("Mechanism profiles");
  });
});

// [2026-08-30] targetFindings defaults to [], and nothing requires the model to
// populate it or to match the number of targets the goal names. When it is
// empty NO gating happens at all and unresolvedGaps renders verbatim — which
// reproduces run cmtfahu4h after the fix built to stop it: "No candidate for
// assistant-turn representation loss (A) with required evidence", asserted as
// prose, on a run whose 39 GitHub searches all returned HTTP 401.
describe("unresolved gaps cannot pass as conclusions when nothing gated them", () => {
  function modelReturnsGaps(gaps: string[], targetFindings: unknown[] = []) {
    runAgentJsonMock.mockResolvedValue({
      data: {
        title: "A report title here",
        executiveSummary: "x".repeat(60),
        topHypothesesNarrative: "y".repeat(60),
        bestHypothesis: { id: "h1", title: "H1", rationale: "r" },
        evidenceTable: [],
        contradictoryEvidence: [],
        unsupportedClaims: [],
        nextExperimentsHighLevel: ["next"],
        falsificationCriteria: ["falsify"],
        limitations: ["limit"],
        openQuestions: ["open"],
        unresolvedGaps: gaps,
        mechanismProfiles: [],
        candidateVerdict: "CANDIDATES_FOUND",
        targetFindings,
      },
    });
  }

  const V12_GAPS = [
    "No candidate for assistant-turn representation loss (A) with required evidence.",
    "No candidate for temporal representation loss (C) with required evidence.",
  ];

  it("prefixes the rendered gaps with the INCONCLUSIVE_COVERAGE caveat", async () => {
    modelReturnsGaps(V12_GAPS);
    coverage({
      verdict: "RETRIEVAL_FAILED",
      complete: false,
      failedProviders: ["github"],
      requiredClasses: ["CODE_VERIFIED"],
      gapSummary: "required provider(s) failed: github (HTTP 401: Bad credentials)",
    });

    await run();

    const md = createdReports[0].markdown as string;
    const gapsAt = md.indexOf("## Unresolved gaps");
    expect(gapsAt).toBeGreaterThan(-1);
    const section = md.slice(gapsAt);
    expect(section, "the gaps were rendered with no coverage caveat at all").toContain("INCONCLUSIVE_COVERAGE");
    expect(section).toContain("HTTP 401");
    // The caveat has to precede the gaps it qualifies, not trail them.
    expect(section.indexOf("INCONCLUSIVE_COVERAGE")).toBeLessThan(section.indexOf(V12_GAPS[0]));
  });

  it("emits a warning event naming the ungated gaps", async () => {
    modelReturnsGaps(V12_GAPS);
    coverage({
      verdict: "RETRIEVAL_FAILED",
      complete: false,
      failedProviders: ["github"],
      gapSummary: "required provider(s) failed: github (HTTP 401: Bad credentials)",
    });

    await run();

    const warned = emitEventMock.mock.calls.find((c) => c[0]?.eventType === "warning");
    expect(warned, "an ungated set of gaps was rendered with nothing recorded about it").toBeDefined();
    expect(warned![0].payload.unresolvedGaps).toEqual(V12_GAPS);
  });

  it("adds no caveat when coverage is complete", async () => {
    // A genuine negative on a fully-searched corpus is a real result and must
    // read as one; a caveat added unconditionally would destroy it.
    modelReturnsGaps(V12_GAPS);
    coverage({ complete: true, verdict: "COVERAGE_COMPLETE" });

    await run();

    expect(createdReports[0].markdown as string).not.toContain("INCONCLUSIVE_COVERAGE");
  });

  it("adds no caveat when per-target findings exist, since the gate has already run", async () => {
    modelReturnsGaps(["Corpus is thin on temporal benchmarks."], [
      { target: "A: assistant-turn representation loss", outcome: "NO_CANDIDATE_FOUND", rationale: "nothing qualified" },
    ]);
    coverage({
      verdict: "RETRIEVAL_FAILED",
      complete: false,
      failedProviders: ["github"],
      gapSummary: "required provider(s) failed: github (HTTP 401: Bad credentials)",
    });

    await run();

    const md = createdReports[0].markdown as string;
    const gapsAt = md.indexOf("## Unresolved gaps");
    expect(md.slice(gapsAt)).not.toContain("INCONCLUSIVE_COVERAGE");
    // …and the gate itself did fire, on the data it was actually given.
    expect(createdReports[0].json.targetFindings[0].outcome).toBe("INCONCLUSIVE_COVERAGE");
  });
});

describe("[3] required provider failed", () => {
  it("overrides a no-candidates verdict to RETRIEVAL_FAILED", async () => {
    modelProposes("ZERO_QUALIFYING_CANDIDATES");
    coverage({
      verdict: "RETRIEVAL_FAILED",
      complete: false,
      failedProviders: ["github"],
      requiredClasses: ["CODE_VERIFIED"],
      gapSummary: "required provider(s) failed: github (HTTP 403: API rate limit exceeded)",
    });

    await run();
    expect(createdReports[0].json.candidateVerdict).toBe("RETRIEVAL_FAILED");
  });
});

// [2026-08-30] `const clip = (t) => t.replace(/\|/g, "\|")` is not an escape.
// In a JS string literal "\|" collapses to "|", so every pipe was replaced
// with itself and a claim containing one shifted every cell in its row —
// stance, source counts and evidence class all misattributed, silently. The
// siblings in the same file (the targetFindings clip, escapeMd) use "\\|".
describe("a pipe inside a claim does not shift the claim-ledger table", () => {
  it("escapes pipes in the rendered claim cell", async () => {
    const { prisma } = await import("@/lib/db/prisma");
    const CLAIM = "Recall@2 | MuSiQue improves under graph expansion";
    vi.mocked(prisma.evidence.findMany).mockResolvedValue([
      {
        id: "e1",
        runId: "r1",
        hypothesisId: "h1",
        claim: CLAIM,
        supportType: "supports",
        quote: null,
        confidence: 0.8,
        createdAt: new Date(),
        source: {
          id: "src1",
          title: "A paper",
          sourceType: "openalex",
          abstract: "x".repeat(400),
          url: null,
          doi: null,
          pmid: null,
        },
      },
    ] as never);
    modelProposes("CANDIDATES_FOUND");
    coverage({ complete: true, verdict: "COVERAGE_COMPLETE" });

    try {
      await run();

      const md = createdReports[0].markdown as string;
      const row = md.split("\n").find((l) => l.includes("Recall@2"))!;
      expect(row, "the claim-ledger row is missing entirely").toBeDefined();
      expect(row, "the pipe inside the claim was not escaped, so every cell after it shifted").toContain(
        "Recall@2 \\| MuSiQue",
      );
      // Five columns, so six pipes delimit them; an unescaped claim pipe makes seven.
      expect(row.split(/(?<!\\)\|/).length - 1).toBe(6);
    } finally {
      vi.mocked(prisma.evidence.findMany).mockResolvedValue([] as never);
    }
  });
});

describe("[9] coverage complete", () => {
  it("permits ZERO_QUALIFYING_CANDIDATES once every required source was searched", async () => {
    modelProposes("ZERO_QUALIFYING_CANDIDATES");
    coverage({ complete: true, verdict: "COVERAGE_COMPLETE", requiredClasses: ["CODE_VERIFIED"] });

    await run();

    expect(createdReports[0].json.candidateVerdict).toBe("ZERO_QUALIFYING_CANDIDATES");
    expect(createdReports[0].json.verdictOverride).toBeNull();
  });

  it("never downgrades a positive CANDIDATES_FOUND verdict, even on incomplete coverage", async () => {
    // Incomplete coverage means we may have missed *more* candidates; it does
    // not invalidate one we actually found and verified.
    modelProposes("CANDIDATES_FOUND");
    coverage({ verdict: "INCOMPLETE_SOURCE_COVERAGE", complete: false, missingProviders: ["github"] });

    await run();
    expect(createdReports[0].json.candidateVerdict).toBe("CANDIDATES_FOUND");
  });
});
