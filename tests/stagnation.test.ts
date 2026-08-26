import { describe, it, expect } from "vitest";
import { detectStagnation, type ProgressPoint } from "@/lib/agents/core/stagnation";

/**
 * The circuit breaker catches runs that break. These catch runs that succeed
 * at nothing — validation run #3 billed for a retrieval loop that returned no
 * new documents while every task reported completed.
 *
 * The assertion these protect hardest is not `stagnating === true`. It is that
 * a run with too little history reports a *different reason* from a run that
 * is genuinely progressing. Both are `stagnating: false`; treating them as the
 * same value is how "we have not measured this" turns into "this is fine".
 */

function point(step: number, sources: number, groundedEvidence = 0, hypotheses = 0): ProgressPoint {
  return {
    step,
    agentName: "LiteratureRetrievalAgent",
    at: new Date(1_760_000_000_000 + step * 60_000),
    sources,
    groundedEvidence,
    hypotheses,
  };
}

describe("a run that succeeds at nothing", () => {
  it("flags a flat trajectory once there is enough of it to judge", () => {
    // Four steps, no growth after the first: exactly the V3 shape.
    const v = detectStagnation([point(1, 12), point(2, 12), point(3, 12), point(4, 12)]);

    expect(v.stagnating).toBe(true);
    expect(v.stepsSinceProgress).toBe(3);
    expect(v.lastProgressAtStep).toBeNull();
    expect(v.reason).toContain("none since the run began");
  });

  it("does not flag a run that is still finding things", () => {
    const v = detectStagnation([point(1, 4), point(2, 9), point(3, 14), point(4, 20)]);

    expect(v.stagnating).toBe(false);
    expect(v.stepsSinceProgress).toBe(0);
    expect(v.lastProgressAtStep).toBe(4);
  });

  it("counts growth in any of sources, grounded evidence or hypotheses", () => {
    // Sources flat throughout; evidence and hypotheses carry the progress.
    const v = detectStagnation([
      point(1, 10, 0, 0),
      point(2, 10, 2, 0),
      point(3, 10, 2, 1),
      point(4, 10, 5, 1),
    ]);

    expect(v.stagnating).toBe(false);
    expect(v.lastProgressAtStep).toBe(4);
  });

  it("names when growth last happened, so the message is checkable", () => {
    const v = detectStagnation([point(1, 3), point(2, 8), point(3, 8), point(4, 8), point(5, 8)]);

    expect(v.stagnating).toBe(true);
    expect(v.stepsSinceProgress).toBe(3);
    expect(v.lastProgressAtStep).toBe(2);
    expect(v.reason).toContain("last growth at step 2");
  });
});

describe("too little data is not a clean bill of health", () => {
  it("reports the absence of data as its own reason, not as 'not stagnating'", () => {
    const v = detectStagnation([point(1, 5), point(2, 5), point(3, 5)]);

    expect(v.stagnating).toBe(false);
    // The distinction the whole module exists for. A caller reading only the
    // boolean sees the same value as a healthy run; the reason must not.
    expect(v.reason).toContain("need more than");
    expect(v.reason).not.toContain("knowledge grew");
    expect(v.nPoints).toBe(3);
  });

  it("says so when nothing has completed at all", () => {
    const v = detectStagnation([]);

    expect(v.stagnating).toBe(false);
    expect(v.reason).toContain("nothing has been measured");
    expect(v.nPoints).toBe(0);
    expect(v.totals).toEqual({ sources: 0, groundedEvidence: 0, hypotheses: 0 });
  });

  it("keeps the two below-threshold cases distinguishable from each other", () => {
    const none = detectStagnation([]);
    const some = detectStagnation([point(1, 5), point(2, 5)]);

    expect(none.stagnating).toBe(false);
    expect(some.stagnating).toBe(false);
    expect(none.reason).not.toBe(some.reason);
  });
});

describe("the verdict is advisory and total", () => {
  it("reports totals even while refusing to judge", () => {
    const v = detectStagnation([point(1, 7, 3, 2)]);

    expect(v.nPoints).toBe(1);
    expect(v.totals).toEqual({ sources: 7, groundedEvidence: 3, hypotheses: 2 });
  });

  it("honours a caller-supplied threshold in both directions", () => {
    const flat = [point(1, 6), point(2, 6), point(3, 6)];

    // Threshold 2: two flat transitions are enough, and three points is enough
    // history to judge them.
    expect(detectStagnation(flat, { thresholdSteps: 2 }).stagnating).toBe(true);
    // Threshold 5: the same trajectory is too short to say anything.
    const patient = detectStagnation(flat, { thresholdSteps: 5 });
    expect(patient.stagnating).toBe(false);
    expect(patient.reason).toContain("need more than 5");
  });

  it("never throws on a trajectory that goes backwards", () => {
    // Counts should be monotone, but a deleted row or a cascade could break
    // that. A health check that crashes on unexpected input is worse than none.
    const v = detectStagnation([point(1, 20), point(2, 5), point(3, 5), point(4, 5), point(5, 5)]);

    expect(v.stagnating).toBe(true);
    expect(v.totals.sources).toBe(5);
  });
});
