import { describe, it, expect, vi, beforeEach } from "vitest";

// env() caches on first read — set before any import that triggers it.
process.env.RESEARCH_MEMORY_ENABLED = "true";
process.env.RESEARCH_MEMORY_RECALL_LIMIT = "20";
process.env.RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET = "2000";

const { getProviderMock, safeRecallMock, safeRetainMock } = vi.hoisted(() => ({
  getProviderMock: vi.fn(),
  safeRecallMock: vi.fn(),
  safeRetainMock: vi.fn(),
}));
vi.mock("@/lib/research-memory/index", () => ({
  getResearchMemoryProvider: getProviderMock,
  safeRecall: safeRecallMock,
  safeRetain: safeRetainMock,
}));

// Small in-memory fake for ResearchRunMemoryContext, keyed by runId — this
// exercises ensureRunMemoryContext's real findUnique-then-create control
// flow (fix C's recall-once-per-run guard IS this existence check), rather
// than hand-sequencing mockResolvedValueOnce calls that could silently
// drift from the real implementation.
const { findUniqueMock, createMock, resetRunMemoryContextStore } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const findUniqueMock = vi.fn(async ({ where: { runId } }: any) => store.get(runId) ?? null);
  const createMock = vi.fn(async ({ data }: any) => {
    const row = { id: `rmc_${data.runId}`, ...data };
    store.set(data.runId, row);
    return row;
  });
  return { findUniqueMock, createMock, resetRunMemoryContextStore: () => store.clear() };
});
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    researchRunMemoryContext: { findUnique: findUniqueMock, create: createMock },
  },
}));

import { ensureRunMemoryContext, getPriorMemoryContext, retainRunOutputs } from "@/lib/research-memory/pipeline-bridge";

const FAKE_PROVIDER = { name: "hindsight" } as any;

function item(memoryType: string, content: string) {
  return { record: { id: `id-${content.slice(0, 8)}`, memoryType, content }, score: 0.9 } as any;
}

describe("ensureRunMemoryContext / getPriorMemoryContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRunMemoryContextStore();
  });

  it("[K] getPriorMemoryContext returns null when memory is disabled (provider is null) — no recall, no row written", async () => {
    getProviderMock.mockReturnValue(null);
    await ensureRunMemoryContext("run-1", "some goal");
    expect(safeRecallMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(await getPriorMemoryContext("run-1")).toBeNull();
  });

  it("[K] getPriorMemoryContext returns null when recall is empty", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRecallMock.mockResolvedValue({ items: [], latencyMs: 5, empty: true });
    await ensureRunMemoryContext("run-2", "some goal");
    expect(createMock).not.toHaveBeenCalled();
    expect(await getPriorMemoryContext("run-2")).toBeNull();
  });

  it("[K] sections recalled items by memoryType with clear prior-memory labeling", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRecallMock.mockResolvedValue({
      items: [
        item("VERIFIED_EVIDENCE", "reflection summaries help under X"),
        item("NEGATIVE_EVIDENCE", "naive compaction did not replicate"),
        item("FINAL_HYPOTHESIS", "combine A and B"),
        item("OPEN_QUESTION", "does A+B compound or is it redundant?"),
      ],
      latencyMs: 10,
      empty: false,
    });
    await ensureRunMemoryContext("run-3", "goal");
    const result = await getPriorMemoryContext("run-3");
    expect(result).toContain("PRIOR RESEARCH MEMORY");
    expect(result).toContain("NOT freshly retrieved external evidence");
    expect(result).toContain("PRIOR VERIFIED RESEARCH MEMORY:");
    expect(result).toContain("reflection summaries help under X");
    expect(result).toContain("PRIOR NEGATIVE RESULTS:");
    expect(result).toContain("naive compaction did not replicate");
    expect(result).toContain("PRIOR HYPOTHESES:");
    expect(result).toContain("combine A and B");
    expect(result).toContain("OPEN QUESTIONS:");
    expect(result).toContain("does A+B compound or is it redundant?");
  });

  it("passes RESEARCH_MEMORY_RECALL_LIMIT to the recall call", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRecallMock.mockResolvedValue({ items: [item("OPEN_QUESTION", "x")], latencyMs: 1, empty: false });
    await ensureRunMemoryContext("run-4", "goal");
    expect(safeRecallMock).toHaveBeenCalledWith(FAKE_PROVIDER, "goal", { limit: 20 });
  });

  it("[2026-08-25 fix] a long researchGoal is truncated before being sent to recall, so it never repeats Hindsight's real HTTP 400 (query too long: 1091 tokens exceeds maximum of 500)", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRecallMock.mockResolvedValue({ items: [item("OPEN_QUESTION", "x")], latencyMs: 1, empty: false });
    const longGoal = "Zbadaj trzy failure modes. ".repeat(120); // well over 1000 chars, same shape as the real failure
    expect(longGoal.length).toBeGreaterThan(1000);
    await ensureRunMemoryContext("run-long-goal", longGoal);
    const sentQuery = safeRecallMock.mock.calls[safeRecallMock.mock.calls.length - 1][1];
    expect(sentQuery.length).toBeLessThanOrEqual(1000);
    expect(longGoal.startsWith(sentQuery)).toBe(true); // truncated prefix, not a different string
  });

  it("[2026-08-25 fix] a short researchGoal is passed to recall unchanged (no truncation for goals already under the cap)", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRecallMock.mockResolvedValue({ items: [item("OPEN_QUESTION", "x")], latencyMs: 1, empty: false });
    const shortGoal = "a short goal well under the cap";
    await ensureRunMemoryContext("run-short-goal", shortGoal);
    expect(safeRecallMock).toHaveBeenCalledWith(FAKE_PROVIDER, shortGoal, { limit: 20 });
  });

  it("truncates to roughly the context token budget rather than dumping everything", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    process.env.RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET = "200"; // schema floor, ~800 chars
    vi.resetModules();
    const fresh = await import("@/lib/research-memory/pipeline-bridge");
    safeRecallMock.mockResolvedValue({
      items: [item("OPEN_QUESTION", "a".repeat(5000))],
      latencyMs: 1,
      empty: false,
    });
    await fresh.ensureRunMemoryContext("run-5", "goal");
    const result = await fresh.getPriorMemoryContext("run-5");
    expect(result!.length).toBeLessThan(5000);
    expect(result).toContain("truncated");
    process.env.RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET = "2000";
  });

  it("[fix C] recall-exactly-once: a second call for the same runId does not call safeRecall again", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRecallMock.mockResolvedValue({ items: [item("OPEN_QUESTION", "x")], latencyMs: 1, empty: false });
    await ensureRunMemoryContext("run-6", "goal");
    expect(safeRecallMock).toHaveBeenCalledTimes(1);

    // Simulates an InitializerAgent retry re-entering the same run.
    await ensureRunMemoryContext("run-6", "goal");
    expect(safeRecallMock).toHaveBeenCalledTimes(1); // still 1 — no duplicate recall
    expect(createMock).toHaveBeenCalledTimes(1); // still 1 — no duplicate row

    const result = await getPriorMemoryContext("run-6");
    expect(result).toContain("x");
  });

  it("[fix C] retry-no-duplicate-recall: a different runId still triggers its own recall", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRecallMock.mockResolvedValue({ items: [item("OPEN_QUESTION", "x")], latencyMs: 1, empty: false });
    await ensureRunMemoryContext("run-7a", "goal");
    await ensureRunMemoryContext("run-7b", "goal");
    expect(safeRecallMock).toHaveBeenCalledTimes(2);
  });
});

describe("retainRunOutputs", () => {
  beforeEach(() => vi.clearAllMocks());

  const baseInput = {
    runId: "r1",
    researchGoal: "goal",
    reportSummary: "summary text",
    topHypotheses: [
      { id: "h1", status: "selected", title: "H1", summary: "s1", mechanism: "m1" },
      { id: "h2", status: "generated", title: "H2 (not yet ranked)", summary: "s2", mechanism: "m2" },
    ],
    evidence: [
      { hypothesisId: "h1", supportType: "supports", claim: "claim A", source: { title: "Paper A", doi: "10.1/a", pmid: null, url: null } },
      // "unsupported" WITH a source: we looked there and it did not support the
      // claim — informative, retained as an open question, never as a refutation.
      { hypothesisId: "h1", supportType: "unsupported", claim: "claim B", source: { title: "Paper B", doi: "10.1/b", pmid: null, url: null } },
      // "unsupported" with NO source: the model restating its own invented
      // detail. 113 of 214 real evidence rows looked like this; they flood the
      // bank and tell a later run nothing, so they are not retained at all.
      { hypothesisId: "h1", supportType: "unsupported", claim: "claim B2 (no source, dropped)", source: null },
      // Only a source arguing AGAINST the claim is a negative result.
      { hypothesisId: "h1", supportType: "contradicts", claim: "claim E", source: { title: "Paper E", doi: "10.1/e", pmid: null, url: null } },
      // Backed by a repository, not a paper.
      { hypothesisId: "h1", supportType: "supports", claim: "claim R", source: { title: "org/repo", doi: null, pmid: null, url: "https://github.com/org/repo" } },
      { hypothesisId: "h1", supportType: "mixed", claim: "claim C (mixed, should be skipped)", source: null },
      { hypothesisId: "h1", supportType: "background", claim: "claim D (background, should be skipped)", source: null },
    ],
    openQuestions: ["does X hold under Y?"],
  };

  it("[L] no-op when memory is disabled", async () => {
    getProviderMock.mockReturnValue(null);
    const result = await retainRunOutputs(baseInput);
    expect(result).toEqual({ attempted: 0, retained: 0 });
    expect(safeRetainMock).not.toHaveBeenCalled();
  });

  it("[L] retains RUN_SUMMARY, ranked hypotheses, and evidence classified by what it actually shows", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRetainMock.mockResolvedValue({ id: "x", deduped: false });
    const result = await retainRunOutputs(baseInput);

    const memoryTypes = safeRetainMock.mock.calls.map((c) => c[1].memoryType);
    expect(memoryTypes).toContain("RUN_SUMMARY");
    expect(memoryTypes).toContain("FINAL_HYPOTHESIS");
    // [2026-08-26] SOURCE_CLAIM, not VERIFIED_EVIDENCE. "supports" means a
    // source backs the claim; it does not mean anyone checked the source. Read
    // straight off the production bank that day: all 77 VERIFIED_EVIDENCE
    // records carried PAPER_CLAIM or REPO_CLAIM, and every run since had been
    // handed them under the heading "PRIOR VERIFIED RESEARCH MEMORY".
    expect(memoryTypes).toContain("SOURCE_CLAIM");
    expect(memoryTypes).not.toContain("VERIFIED_EVIDENCE");
    expect(memoryTypes).toContain("OPEN_QUESTION");

    // [2026-08-30] Nothing here reaches NEGATIVE_EVIDENCE any more, and that
    // is the honest count. "claim E" is a paper's abstract arguing against a
    // claim — nobody read the paper. The bucket a later run sees as "PRIOR
    // NEGATIVE RESULTS" now requires a class that verifies, exactly as
    // VERIFIED_EVIDENCE has since 2026-08-26; a refuting abstract is stored as
    // what it is, with its direction stated in the text.
    expect(memoryTypes).not.toContain("NEGATIVE_EVIDENCE");
    const refuting = safeRetainMock.mock.calls.find((c) => String(c[1].content).includes("claim E"))![1];
    expect(refuting.memoryType).toBe("SOURCE_CLAIM");
    expect(refuting.content).toContain("argues against this");

    // [2026-08-25] The distinction this test still protects. Filing
    // "unsupported" as a refutation told later runs that unrefuted ideas
    // had already failed: across the whole history there were 111 `unsupported`
    // rows and ZERO `contradicts`, so every "PRIOR NEGATIVE RESULT" memory
    // offered was merely unverified.
    const unsupportedRecords = safeRetainMock.mock.calls.filter((c) => String(c[1].content).includes("claim B"));
    expect(unsupportedRecords.map((c) => c[1].memoryType)).toEqual(["OPEN_QUESTION"]);

    // An unverified claim is marked as such rather than stated flatly.
    const openQs = safeRetainMock.mock.calls.filter((c) => c[1].memoryType === "OPEN_QUESTION").map((c) => c[1].content);
    expect(openQs.join(" ")).toContain("Asserted but unverified");

    // A repository describing itself is REPO_CLAIM, not PAPER_CLAIM. Run #4
    // stored "INITE Brain provides bitemporal graph storage", sourced from a
    // GitHub README, as PAPER_CLAIM — while the same run's claim ledger called
    // the same claim REPO_CLAIM. One system, two answers for one claim.
    const repoBacked = safeRetainMock.mock.calls.find((c) => String(c[1].content).includes("claim R"));
    expect(repoBacked?.[1].epistemicStatus).toBe("REPO_CLAIM");
    expect(repoBacked?.[1].sourceType).toBe("REPOSITORY");

    // Nothing without a source may claim paper-level provenance.
    for (const [, rec] of safeRetainMock.mock.calls) {
      if (rec.epistemicStatus === "PAPER_CLAIM") expect(rec.sourceId ?? rec.sourceUrl).toBeTruthy();
    }

    // Sourceless unsupported claims are dropped entirely, not stored.
    expect(safeRetainMock.mock.calls.map((c) => c[1].content).join(" ")).not.toContain("claim B2");

    // h2 (status="generated") never went through ranking — not retained.
    const hypothesisContents = safeRetainMock.mock.calls.filter((c) => c[1].memoryType === "FINAL_HYPOTHESIS").map((c) => c[1].content);
    expect(hypothesisContents.join(" ")).not.toContain("H2 (not yet ranked)");

    // "mixed"/"background" evidence never forced into ANY bucket. Checked
    // against every retained record, not only the two evidence buckets —
    // those are now empty for this input, so restricting the check to them
    // would make it pass without testing anything.
    const allContents = safeRetainMock.mock.calls.map((c) => String(c[1].content)).join(" ");
    expect(allContents).not.toContain("claim C");
    expect(allContents).not.toContain("claim D");

    // 1 summary + 1 hypothesis + 3 evidence (supports, unsupported-with-source,
    // contradicts) + 1 open question. The sourceless unsupported claim is dropped.
    expect(result.attempted).toBe(7);
    expect(result.retained).toBe(7);
  });

  it("continues retaining remaining records if one is rejected by the write gate", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    const { WriteGateError } = await import("@/lib/research-memory/write-gate");
    safeRetainMock
      .mockRejectedValueOnce(new WriteGateError({ allowed: false, reason: "bad" }))
      .mockResolvedValue({ id: "x", deduped: false });
    const result = await retainRunOutputs(baseInput);
    expect(result.attempted).toBe(7);
    expect(result.retained).toBe(6); // one rejected, six succeeded
  });

  it("populates sourceUrl/sourceId from the evidence's linked source when known", async () => {
    getProviderMock.mockReturnValue(FAKE_PROVIDER);
    safeRetainMock.mockResolvedValue({ id: "x", deduped: false });
    await retainRunOutputs(baseInput);
    const verified = safeRetainMock.mock.calls.find((c) => c[1].memoryType === "SOURCE_CLAIM")![1];
    expect(verified.sourceId).toBe("10.1/a");
  });
});
