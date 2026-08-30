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
