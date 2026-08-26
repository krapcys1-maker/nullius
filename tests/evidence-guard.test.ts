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

const { runAgentJsonMock, createdEvidence, emitEventMock } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn(),
  createdEvidence: [] as any[],
  emitEventMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    hypothesis: {
      findMany: vi.fn().mockResolvedValue([
        { id: "h1", title: "H", summary: "s", mechanism: "m", overallScore: 0.5, noveltyScore: 0.5, feasibilityScore: 0.5, impactScore: 0.5, confidenceScore: 0.5 },
      ]),
      findUnique: vi.fn().mockResolvedValue({ id: "h1", noveltyScore: 0.5, feasibilityScore: 0.5, impactScore: 0.5, confidenceScore: 0.5 }),
      update: vi.fn().mockResolvedValue({}),
    },
    sourceDocument: {
      findMany: vi.fn().mockResolvedValue([
        // [0] title only — exactly the BRIDGE shape from the real run.
        { id: "src-titleonly", title: "BRIDGE: Quantized Inter-Document Graph With Personalized PageRank", abstract: null, sourceType: "crossref", year: 2026, doi: "10.1109/x", pmid: null },
        // [1] real content we actually hold.
        { id: "src-full", title: "A paper we really read", abstract: "x".repeat(400), sourceType: "openalex", year: 2025, doi: null, pmid: null },
      ]),
    },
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

import { runVerification } from "@/lib/agents/scientist/verification";

function modelClaims(claims: any[]) {
  runAgentJsonMock.mockResolvedValue({ data: { perHypothesis: [{ hypothesisId: "h1", claims }] } });
}

async function run() {
  return runVerification({
    run: { id: "r1", researchGoal: "g", normalizedGoal: null } as any,
    session: { id: "s1" } as any,
    task: { id: "t1", runId: "r1", sessionId: "s1" },
    signal: new AbortController().signal,
  } as any);
}

beforeEach(() => {
  createdEvidence.length = 0;
  emitEventMock.mockClear();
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
