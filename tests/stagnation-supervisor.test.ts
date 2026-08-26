import { describe, it, expect } from "vitest";
import { detectStagnation, type ProgressPoint } from "@/lib/agents/core/stagnation";

/**
 * Replay of the real V5 trajectory (run cmtaax6o2…, 2026-08-26, $0.1741).
 *
 * The numbers below are the actual cumulative counts read back from durable
 * rows after that run finished — not a scenario invented to make the guard
 * look good. V5 completed 26 steps; the last time any of sources, grounded
 * evidence or hypotheses increased was step 10. Retrieval passes 6 through 13
 * fetched nothing at all: zero retrieved, zero stored, zero even rejected.
 *
 * V4 is included as the control. It is the same request, the same query plan,
 * the same sources, and it must NOT trip the guard — a stagnation check that
 * fires on a healthy run is worse than none, because it would cut runs short
 * and the loss would be invisible.
 */

function trajectory(counts: [number, number, number][]): ProgressPoint[] {
  return counts.map(([sources, groundedEvidence, hypotheses], i) => ({
    step: i + 1,
    agentName: "LiteratureRetrievalAgent",
    at: new Date(1_787_760_000_000 + i * 60_000),
    sources,
    groundedEvidence,
    hypotheses,
  }));
}

// V4, 14 steps. Read from the database after the run: growth continues to the
// end, one flat step at the tail.
const V4 = trajectory([
  [4, 0, 0], [7, 0, 0], [7, 0, 3], [10, 3, 3], [12, 3, 3], [15, 7, 3], [15, 7, 3],
  [15, 7, 6], [20, 7, 6], [20, 22, 6], [20, 22, 6], [20, 22, 6], [22, 22, 6], [22, 22, 6],
]);

// V5, 26 steps. Flat from step 10 onward — sixteen consecutive steps that
// bought nothing.
const V5 = trajectory([
  [3, 0, 0], [8, 0, 0], [13, 0, 0], [13, 0, 0], [13, 2, 0], [13, 2, 3], [13, 5, 6],
  [14, 8, 6], [14, 9, 6], [14, 11, 6],
  [14, 11, 6], [14, 11, 6], [14, 11, 6], [14, 11, 6], [14, 11, 6], [14, 11, 6],
  [14, 11, 6], [14, 11, 6], [14, 11, 6], [14, 11, 6], [14, 11, 6], [14, 11, 6],
  [14, 11, 6], [14, 11, 6], [14, 11, 6], [14, 11, 6],
]);

describe("the guard on the run that actually leaked money", () => {
  it("flags V5, and names the step where learning stopped", () => {
    const v = detectStagnation(V5);

    expect(v.stagnating).toBe(true);
    expect(v.lastProgressAtStep).toBe(10);
    expect(v.stepsSinceProgress).toBe(16);
  });

  it("does not flag V4 — the control must survive", () => {
    const v = detectStagnation(V4);

    expect(v.stagnating).toBe(false);
    expect(v.reason).toContain("knowledge grew");
  });

  it("would have caught V5 at step 13, not step 26", () => {
    // What the supervisor sees: the verdict is recomputed before every
    // decision, so the guard fires the first time the threshold is crossed.
    // Growth ends at 10, so steps 11, 12 and 13 are the three fruitless ones
    // that trip it — thirteen steps of the run's twenty-six, saved.
    const firstFiring = V5.map((_, i) => i + 1).find((n) => detectStagnation(V5.slice(0, n)).stagnating);

    expect(firstFiring).toBe(13);
    expect(V5.length - firstFiring!).toBe(13);
  });

  it("keeps flagging once it starts — no flapping back to healthy", () => {
    // A guard that oscillates would re-enable acquisition on the next
    // decision and the loop resumes, which is how a fix becomes decoration.
    for (let n = 13; n <= V5.length; n++) {
      expect(detectStagnation(V5.slice(0, n)).stagnating).toBe(true);
    }
  });
});
