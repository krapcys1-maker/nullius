import { describe, it, expect } from "vitest";
import { formatPriorContext } from "@/lib/research-memory/pipeline-bridge";

/**
 * A rejected hypothesis must reach the prompt as a REFUTATION, carrying the
 * cause the write gate insisted on collecting.
 *
 * Two defects lived here, both found by a live round trip
 * (scripts/smoke-rejection-reason.ts) and neither visible to the suite:
 *
 *  1. REJECTED_HYPOTHESIS and FINAL_HYPOTHESIS shared one list under the
 *     heading "PRIOR HYPOTHESES", with nothing marking which was which. A
 *     later run read a refuted idea in the same shape and the same section as
 *     one that survived. That is worse than omitting it — the block is all the
 *     model sees.
 *
 *  2. rejectionReason and reopenCondition were dropped by the renderer. The
 *     write gate REFUSES a REJECTED_HYPOTHESIS lacking either one, so the
 *     system was enforcing the collection of information it then discarded at
 *     the only point where it could have an effect. Same defect as the
 *     original write-only rejectionReason, one hop further out — which is why
 *     these assertions are on the rendered text, not on the stored record.
 */

function item(memoryType: string, content: string, extra: Record<string, unknown> = {}) {
  return {
    score: 1,
    record: { memoryType, content, ...extra },
  } as unknown as Parameters<typeof formatPriorContext>[0][number];
}

const REASON = "Inspected implementation never queries the second clock, so contradictions are recorded and not resolved.";
const REOPEN = "Reopen if an implementation is measured that actually queries on the second clock.";

describe("rejected hypotheses in the prior-context block", () => {
  it("renders the rejection reason", () => {
    const block = formatPriorContext(
      [item("REJECTED_HYPOTHESIS", "bitemporal versioning alone resolves contradiction", { rejectionReason: REASON, reopenCondition: REOPEN })],
      4000,
    );
    expect(block).toContain(REASON);
    expect(block).toContain("REJECTED BECAUSE");
  });

  it("renders the reopen condition, so the rejection is not permanent", () => {
    const block = formatPriorContext(
      [item("REJECTED_HYPOTHESIS", "bitemporal versioning alone resolves contradiction", { rejectionReason: REASON, reopenCondition: REOPEN })],
      4000,
    );
    expect(block).toContain(REOPEN);
    expect(block).toContain("REOPEN IF");
  });

  it("does not file a refuted hypothesis under the same heading as a surviving one", () => {
    const block = formatPriorContext(
      [
        item("FINAL_HYPOTHESIS", "retrieval-side denoising reduces stale recall"),
        item("REJECTED_HYPOTHESIS", "bitemporal versioning alone resolves contradiction", { rejectionReason: REASON, reopenCondition: REOPEN }),
      ],
      4000,
    );

    const hypothesesIdx = block.indexOf("PRIOR HYPOTHESES");
    const rejectedIdx = block.indexOf("PRIOR REJECTED HYPOTHESES");
    expect(hypothesesIdx).toBeGreaterThanOrEqual(0);
    expect(rejectedIdx).toBeGreaterThanOrEqual(0);
    expect(rejectedIdx).not.toBe(hypothesesIdx);

    // The surviving hypothesis must sit above the rejected heading, and the
    // refuted one below it — otherwise they are still in one undifferentiated
    // list and the split is cosmetic.
    const survivingIdx = block.indexOf("retrieval-side denoising");
    const refutedIdx = block.indexOf("bitemporal versioning");
    expect(survivingIdx).toBeGreaterThan(hypothesesIdx);
    expect(survivingIdx).toBeLessThan(rejectedIdx);
    expect(refutedIdx).toBeGreaterThan(rejectedIdx);
  });

  it("says so when a rejection carries no recorded reason", () => {
    // Unreachable for records written through today's gate, but rows predating
    // it can still surface. A rejection whose cause is missing must not read
    // like one that never needed a cause.
    const block = formatPriorContext([item("REJECTED_HYPOTHESIS", "some older refuted idea")], 4000);
    expect(block).toContain("no reason recorded");
    expect(block).toContain("unverified");
  });

  it("still renders a surviving hypothesis with no rejection furniture", () => {
    // Guard against over-correction: the split must not leak refutation
    // wording onto hypotheses that were never rejected.
    const block = formatPriorContext([item("FINAL_HYPOTHESIS", "retrieval-side denoising reduces stale recall")], 4000);
    expect(block).toContain("retrieval-side denoising");
    expect(block).not.toContain("REJECTED BECAUSE");
    expect(block).not.toContain("PRIOR REJECTED HYPOTHESES");
  });
});

/**
 * Trimming to the context budget must drop whole RECORDS, never lines.
 *
 * The first version of the budget trimmer split each rendered section on "\n"
 * and popped a line. Records are not lines: `record.content` contains newlines
 * (RUN_SUMMARY is an executive summary verbatim), and the negative and
 * rejected renderers emit two or three lines per record deliberately. So the
 * trimmer stripped "REOPEN IF:" off a negative, then "REJECTED BECAUSE:" off a
 * refuted hypothesis, leaving a bare bullet under a heading that calls it
 * refuted — a verbatim reintroduction of the defect the tests above exist to
 * prevent, committed by the fix meant to stop blind cutting.
 *
 * Every test in this file passed against that version. It was found by reading
 * the code adversarially, which is why these assertions are about what
 * SURVIVES a squeeze rather than about what a roomy budget renders.
 */
describe("trimming to the context budget", () => {
  const REASON2 = "Measured on the held-out set and did not reproduce.";
  const REOPEN2 = "Reopen if a second implementation reproduces the reported gain.";

  function crowded() {
    // Enough source claims to force trimming, plus one rejected hypothesis
    // whose furniture must survive intact.
    const items = [];
    for (let i = 0; i < 40; i++) {
      items.push(item("SOURCE_CLAIM", `source claim number ${i} ${"padding ".repeat(20)}`));
    }
    items.push(
      item("REJECTED_HYPOTHESIS", "bitemporal versioning alone resolves contradiction", {
        rejectionReason: REASON2,
        reopenCondition: REOPEN2,
      }),
    );
    return items;
  }

  // Asserted unconditionally, not behind `if (block.includes(...))`.
  // A conditional assertion here would pass vacuously the moment the record
  // it guards got trimmed away — the exact vacuous-pass defect this suite
  // exists to catch, in the test written to catch it. The record is
  // guaranteed present: trimming only takes from sections holding more than
  // one record, and the rejected section holds exactly one.
  it("never leaves a refuted hypothesis without its reason", () => {
    const block = formatPriorContext(crowded(), 400);
    expect(block).toContain("bitemporal versioning alone resolves contradiction");
    expect(block).toContain("REJECTED BECAUSE");
    expect(block).toContain(REASON2);
  });

  it("never leaves a refuted hypothesis without its reopen condition", () => {
    const block = formatPriorContext(crowded(), 400);
    expect(block).toContain("bitemporal versioning alone resolves contradiction");
    expect(block).toContain("REOPEN IF");
    expect(block).toContain(REOPEN2);
  });

  it("states that entries were omitted rather than dropping them silently", () => {
    const block = formatPriorContext(crowded(), 400);
    expect(block).toMatch(/omitted to fit the context budget|truncated to fit/);
  });

  it("keeps a record whose own content spans several lines intact", () => {
    // RUN_SUMMARY is stored as the executive summary verbatim and routinely
    // contains newlines. Line-based trimming cut such a record mid-sentence
    // while reporting a whole entry removed.
    const multi = "first line of the summary\nsecond line\nthird line ends here";
    const items = [item("RUN_SUMMARY", multi), item("SOURCE_CLAIM", "a claim")];
    const block = formatPriorContext(items, 4000);
    expect(block).toContain(multi);
  });
});
