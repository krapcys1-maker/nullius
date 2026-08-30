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
