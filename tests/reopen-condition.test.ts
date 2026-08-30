import { describe, it, expect } from "vitest";
import { validateWriteGate } from "@/lib/research-memory/write-gate";
import { buildRunOutputRecords, formatPriorContext } from "@/lib/research-memory/pipeline-bridge";
import type { MemoryRecordInput } from "@/lib/research-memory/types";

/**
 * A negative in memory is only useful if a later run can tell whether it still
 * holds. `rejectionReason` looks backward — why this was dropped. On its own it
 * produces a dead end: run 7 recalls "this was tried and failed" and has no way
 * to know whether the world changed.
 *
 * The asymmetry that prompted this: AAMR publishes `reopen_condition` on its
 * DO_NOT_REDISCOVER entries and this project's bridge has read it since
 * 2026-08-24 (bridge-intake.ts even notes the condition is "not auto-evaluated
 * here"). We consumed the concept from a partner for days without producing it.
 */

function base(overrides: Partial<MemoryRecordInput> = {}): MemoryRecordInput {
  return { memoryType: "VERIFIED_EVIDENCE", content: "a claim", ...overrides };
}

describe("a negative must say what would overturn it", () => {
  it("rejects NEGATIVE_EVIDENCE with no reopen condition", () => {
    // Carries a verifying class so this case isolates the reopen requirement —
    // without one it would be rejected by the class floor instead (see the
    // "a bucket named negative" suite below) and this test would stop testing
    // the thing it names.
    const r = validateWriteGate(base({ memoryType: "NEGATIVE_EVIDENCE", epistemicStatus: "EXTERNAL_MEASURED" }));

    expect(r.allowed).toBe(false);
    expect(r.reason).toContain("reopenCondition");
  });

  it("rejects REJECTED_HYPOTHESIS that has a reason but no way back", () => {
    const r = validateWriteGate(
      base({ memoryType: "REJECTED_HYPOTHESIS", rejectionReason: "lost every pairwise comparison" }),
    );

    expect(r.allowed).toBe(false);
    expect(r.reason).toContain("reopenCondition");
  });

  it("treats whitespace as absent, the same way rejectionReason does", () => {
    const r = validateWriteGate(base({ memoryType: "NEGATIVE_EVIDENCE", epistemicStatus: "EXTERNAL_MEASURED", reopenCondition: "   " }));

    expect(r.allowed).toBe(false);
    expect(r.reason).toContain("reopenCondition");
  });

  it("admits a negative that carries both halves", () => {
    const r = validateWriteGate(
      base({
        memoryType: "REJECTED_HYPOTHESIS",
        rejectionReason: "no code-level support found",
        reopenCondition: "Reopen if a repository implementing it publishes eval results.",
      }),
    );

    expect(r.allowed).toBe(true);
  });

  it("leaves the positive categories alone", () => {
    // The reopen requirement is about negatives. Demanding it everywhere would
    // make every write path carry a field most of them cannot honestly fill.
    // VERIFIED_EVIDENCE now needs a verifying class for a separate reason —
    // see the bucket-name suite below — so it is passed one here rather than
    // dropped from this case.
    expect(validateWriteGate(base({ memoryType: "VERIFIED_EVIDENCE", epistemicStatus: "CODE_VERIFIED" })).allowed).toBe(true);
    expect(validateWriteGate(base({ memoryType: "OPEN_QUESTION" })).allowed).toBe(true);
    expect(validateWriteGate(base({ memoryType: "RUN_SUMMARY" })).allowed).toBe(true);
  });
});

describe("the condition is derived from the refutation, not invented", () => {
  const evidenceInput = (supportType: string, source: Record<string, string> | null, epistemicClass?: string) => ({
    runId: "run-1",
    researchGoal: "g",
    topHypotheses: [],
    evidence: [{ hypothesisId: "h1", claim: "X does Y", supportType, source, epistemicClass }],
    openQuestions: [],
    runSummary: "s",
  });

  it("names the source the negative rests on, so it can be checked", () => {
    const records = buildRunOutputRecords(
      evidenceInput("contradicts", { url: "https://example.org/paper", doi: "10.1234/abc" }, "EXTERNAL_MEASURED") as never,
    );
    const neg = records.find((r) => r.memoryType === "NEGATIVE_EVIDENCE");

    expect(neg).toBeDefined();
    expect(neg!.reopenCondition).toContain("doi:10.1234/abc");
    // And it passes its own gate — a producer that emits records its gate
    // rejects is a bug that only shows up in production.
    expect(validateWriteGate(neg!).allowed).toBe(true);
  });

  it("asks for a matching rung back when the negative rests on inspected code", () => {
    const records = buildRunOutputRecords(
      evidenceInput("contradicts", { url: "https://github.com/acme/thing" }, "CODE_VERIFIED") as never,
    );
    const neg = records.find((r) => r.memoryType === "NEGATIVE_EVIDENCE");

    expect(neg!.epistemicStatus).toBe("CODE_VERIFIED");
    // The ladder read backwards: a negative resting on code that was read is
    // not overturned by a description of intent.
    expect(neg!.reopenCondition).toContain("code");
    expect(validateWriteGate(neg!).allowed).toBe(true);
  });
});

/**
 * Found 2026-08-30, by reading the gate next to the bucket it guards.
 *
 * VERIFIED_EVIDENCE has required a verifying class since 2026-08-26.
 * NEGATIVE_EVIDENCE required only a reopenCondition, so a refutation resting
 * on an unread abstract went into the bucket every later run reads as "PRIOR
 * NEGATIVE RESULTS" — the strongest suppression signal in that prompt block.
 * The asymmetry runs the wrong way: a wrong positive costs one run that checks
 * and finds nothing, a wrong negative stops the check from ever being made.
 */
describe("a bucket named negative must contain evidence, not an assertion", () => {
  it("refuses NEGATIVE_EVIDENCE resting on a paper's own abstract, reopen condition or not", () => {
    const r = validateWriteGate({
      memoryType: "NEGATIVE_EVIDENCE",
      content: "Graph expansion does not improve recall.",
      epistemicStatus: "PAPER_CLAIM",
      reopenCondition: "Reopen if a measurement shows otherwise.",
    });

    expect(r.allowed).toBe(false);
    expect(r.reason).toContain("actually verifies");
  });

  it("refuses it for a repository describing itself too", () => {
    expect(
      validateWriteGate({
        memoryType: "NEGATIVE_EVIDENCE",
        content: "x",
        epistemicStatus: "REPO_CLAIM",
        reopenCondition: "Reopen if code is read.",
      }).allowed,
    ).toBe(false);
  });

  it("admits it when something was actually measured or read", () => {
    for (const cls of ["CODE_VERIFIED", "REPO_ARTIFACT_VERIFIED", "EXTERNAL_MEASURED", "AAMR_MEASURED"] as const) {
      expect(
        validateWriteGate({
          memoryType: "NEGATIVE_EVIDENCE",
          content: "x",
          epistemicStatus: cls,
          reopenCondition: "Reopen if a contradicting measurement appears.",
        }).allowed,
      ).toBe(true);
    }
  });

  it("routes a sourced-but-unverified refutation to SOURCE_CLAIM, and says which way the source points", () => {
    // The heading a SOURCE_CLAIM renders under says "not verified"; it does
    // not say "and this source disagrees". Without the prefix the refutation
    // would read as support for the claim it disputes.
    const records = buildRunOutputRecords({
      runId: "run-1",
      researchGoal: "g",
      topHypotheses: [],
      evidence: [{ hypothesisId: "h1", claim: "X does Y", supportType: "contradicts", source: { doi: "10.1234/abc" } }],
      openQuestions: [],
      runSummary: "s",
    } as never);

    expect(records.filter((r) => r.memoryType === "NEGATIVE_EVIDENCE")).toHaveLength(0);
    const claim = records.find((r) => r.memoryType === "SOURCE_CLAIM")!;
    expect(claim.content).toContain("argues against this");
    expect(claim.epistemicStatus).toBe("PAPER_CLAIM");
    // The producer must not emit what its own gate would reject.
    expect(validateWriteGate(claim).allowed).toBe(true);
  });
});

/**
 * Found 2026-08-30. The no-source rule existed for `unsupported` (dropped) and
 * for `contradicts` (filed as an open question), and was never applied to
 * `supports`. A supporting row with no url/doi/pmid was stored as SOURCE_CLAIM
 * with sourceType PAPER and rendered to every later run under "PRIOR SOURCE
 * CLAIMS (a source describing itself)". No source described anything — the
 * model asserted it, and the record's own provenance field named a paper that
 * does not exist.
 */
describe("a supporting claim with no source is not a source claim", () => {
  const noSourceSupports = () =>
    buildRunOutputRecords({
      runId: "run-1",
      researchGoal: "g",
      topHypotheses: [],
      evidence: [{ hypothesisId: "h1", claim: "X does Y", supportType: "supports", source: null }],
      openQuestions: [],
      runSummary: "s",
    } as never);

  it("files it as an open question, never as a source claim", () => {
    const records = noSourceSupports();

    expect(records.filter((r) => r.memoryType === "SOURCE_CLAIM")).toHaveLength(0);
    expect(records.filter((r) => r.memoryType === "VERIFIED_EVIDENCE")).toHaveLength(0);
    const open = records.filter((r) => r.memoryType === "OPEN_QUESTION");
    expect(open).toHaveLength(1);
    expect(open[0].content).toContain("no source was cited");
    expect(open[0].content).toContain("X does Y");
  });

  it("does not invent a source type for a record that has no source", () => {
    const open = noSourceSupports().find((r) => r.memoryType === "OPEN_QUESTION")!;
    expect(open.sourceType).toBe("UNKNOWN");
    expect(open.sourceId).toBeUndefined();
    expect(open.sourceUrl).toBeUndefined();
  });
});

describe("a refutation with no source is not a refutation", () => {
  it("files it as an open question rather than a negative result", () => {
    // The mirror of the `unsupported` rule fixed months earlier. This branch
    // survived because the whole history held zero `contradicts` rows, so it
    // never fired. An unreachable path is not a correct path.
    const records = buildRunOutputRecords({
      runId: "run-1",
      researchGoal: "g",
      topHypotheses: [],
      evidence: [{ hypothesisId: "h1", claim: "X does not do Y", supportType: "contradicts", source: null }],
      openQuestions: [],
      runSummary: "s",
    } as never);

    const neg = records.filter((r) => r.memoryType === "NEGATIVE_EVIDENCE");
    const open = records.filter((r) => r.memoryType === "OPEN_QUESTION");

    expect(neg).toHaveLength(0);
    expect(open.length).toBeGreaterThan(0);
    expect(open[0].content).toContain("no source was cited for the refutation");
    expect(open[0].epistemicStatus).toBe("HYPOTHESIS");
  });
});

describe("the condition reaches the prompt, not just the store", () => {
  const item = (memoryType: string, content: string, reopenCondition?: string) =>
    ({ record: { id: "r1", memoryType, content, reopenCondition }, score: 1 }) as never;

  it("renders REOPEN IF under a recalled negative", () => {
    const text = formatPriorContext(
      [item("NEGATIVE_EVIDENCE", "Graph expansion did not help recall.", "Reopen if a query-seeded variant is measured.")],
      4000,
    );

    expect(text).toContain("PRIOR NEGATIVE RESULTS");
    expect(text).toContain("Graph expansion did not help recall.");
    expect(text).toContain("REOPEN IF: Reopen if a query-seeded variant is measured.");
  });

  it("does not attach reopen text to positives", () => {
    const text = formatPriorContext([item("VERIFIED_EVIDENCE", "X is implemented in Y.")], 4000);

    expect(text).toContain("X is implemented in Y.");
    expect(text).not.toContain("REOPEN IF");
  });

  it("degrades quietly for a legacy negative written before the field existed", () => {
    // The bank already holds records from before this rule. They must still
    // render — refusing to display them would turn a schema change into
    // silent memory loss.
    const text = formatPriorContext([item("NEGATIVE_EVIDENCE", "An older negative with no condition.")], 4000);

    expect(text).toContain("An older negative with no condition.");
    expect(text).not.toContain("REOPEN IF");
  });
});

/**
 * Found by reading all 345 rows in the production bank on 2026-08-26, not by
 * any test: every single one of the 77 VERIFIED_EVIDENCE records carried a
 * class that is not a verification — 55 PAPER_CLAIM, 22 REPO_CLAIM, zero
 * CODE_VERIFIED, zero EXTERNAL_MEASURED. Every run since had been handed them
 * under the prompt heading "PRIOR VERIFIED RESEARCH MEMORY".
 *
 * The same run wrote "Memory entries store event_time and transaction_time per
 * fact" as verified evidence and, minutes later, "does that repository
 * actually implement this or only document it?" as an open question.
 */
describe("a bucket named verified must contain verified things", () => {
  it("refuses VERIFIED_EVIDENCE resting on a repository describing itself", () => {
    const r = validateWriteGate({
      memoryType: "VERIFIED_EVIDENCE",
      content: "Memory entries store event_time and transaction_time per fact.",
      epistemicStatus: "REPO_CLAIM",
    });

    expect(r.allowed).toBe(false);
    expect(r.reason).toContain("actually verifies");
  });

  it("refuses it for a paper's own abstract too", () => {
    expect(
      validateWriteGate({ memoryType: "VERIFIED_EVIDENCE", content: "x", epistemicStatus: "PAPER_CLAIM" }).allowed,
    ).toBe(false);
  });

  it("admits it when something was actually read", () => {
    for (const cls of ["CODE_VERIFIED", "REPO_ARTIFACT_VERIFIED", "EXTERNAL_MEASURED", "AAMR_MEASURED"] as const) {
      expect(validateWriteGate({ memoryType: "VERIFIED_EVIDENCE", content: "x", epistemicStatus: cls }).allowed).toBe(true);
    }
  });

  it("routes a supported-but-unverified claim to SOURCE_CLAIM, not silently upward", () => {
    const records = buildRunOutputRecords({
      runId: "run-1",
      researchGoal: "g",
      topHypotheses: [],
      evidence: [
        { hypothesisId: "h1", claim: "INITE Brain stores event_time and transaction_time", supportType: "supports", source: { url: "https://github.com/inite-ai/inite-brain-service" } },
      ],
      openQuestions: [],
      runSummary: "s",
    } as never);

    const claim = records.find((r) => r.memoryType === "SOURCE_CLAIM");
    expect(claim?.memoryType).toBe("SOURCE_CLAIM");
    expect(claim?.epistemicStatus).toBe("REPO_CLAIM");
    // And the producer must not emit what its own gate would reject.
    expect(validateWriteGate(claim!).allowed).toBe(true);
  });

  it("shows source claims under a heading that cannot be read as verification", () => {
    const text = formatPriorContext(
      [{ record: { id: "1", memoryType: "SOURCE_CLAIM", content: "INITE Brain stores two clocks." }, score: 1 } as never],
      4000,
    );

    expect(text).toContain("not verified");
    expect(text).not.toContain("PRIOR VERIFIED RESEARCH MEMORY");
  });
});
