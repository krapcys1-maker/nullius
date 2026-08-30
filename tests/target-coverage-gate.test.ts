import { describe, it, expect } from "vitest";
import {
  gateTargetFindings,
  type CoverageAssessment,
  type TargetFinding,
} from "@/lib/agents/core/source-coverage";

/**
 * Run cmtfahu4h (V12, 2026-08-30) proposed CANDIDATES_FOUND, on the strength
 * of one candidate (GeAR) for failure mode B. The run-level coverage gate only
 * overrides run-level *no-candidate* verdicts, so it correctly stood down.
 *
 * The same report then asserted, in unresolvedGaps prose:
 *   "No candidate for assistant-turn representation loss (A) with required evidence."
 *   "No candidate for temporal representation loss (C) with required evidence."
 * while every one of its 39 GitHub searches had returned HTTP 401. Nothing had
 * been determined about A or C. One positive finding was laundering two
 * unexamined negatives past a gate built to stop exactly that.
 */

const incomplete: CoverageAssessment = {
  verdict: "RETRIEVAL_FAILED",
  complete: false,
  missingProviders: [],
  failedProviders: ["github"],
  requiredClasses: ["CODE_VERIFIED", "EXTERNAL_MEASURED"],
  coverage: [],
  gapSummary: "required provider(s) failed: github (HTTP 401: Bad credentials)",
};

const complete: CoverageAssessment = {
  ...incomplete,
  verdict: "COVERAGE_COMPLETE",
  complete: true,
  failedProviders: [],
  gapSummary: "all required sources were searched",
};

/** V12's three targets, as the report would now be required to state them. */
const v12Findings: TargetFinding[] = [
  { target: "A: assistant-turn representation loss", outcome: "NO_CANDIDATE_FOUND", rationale: "nothing qualified" },
  { target: "B: retrieval anchor failure", outcome: "CANDIDATE_FOUND", rationale: "GeAR, EXTERNAL_MEASURED" },
  { target: "C: temporal representation loss", outcome: "NO_CANDIDATE_FOUND", rationale: "nothing qualified" },
];

describe("a negative per-target finding needs the coverage to support it", () => {
  it("downgrades A and C to inconclusive when the deciding provider failed", () => {
    const gated = gateTargetFindings(v12Findings, incomplete);

    expect(gated.find((t) => t.target.startsWith("A"))?.outcome).toBe("INCONCLUSIVE_COVERAGE");
    expect(gated.find((t) => t.target.startsWith("C"))?.outcome).toBe("INCONCLUSIVE_COVERAGE");
  });

  it("leaves the positive finding for B untouched", () => {
    // A coverage hole can only have cost us more evidence, never invented the
    // evidence already in hand — so a positive survives it.
    const gated = gateTargetFindings(v12Findings, incomplete);

    const b = gated.find((t) => t.target.startsWith("B"));
    expect(b?.outcome).toBe("CANDIDATE_FOUND");
    expect(b?.gatedFrom).toBeUndefined();
  });

  it("records what it downgraded and why, rather than silently rewriting", () => {
    const gated = gateTargetFindings(v12Findings, incomplete);

    const a = gated.find((t) => t.target.startsWith("A"))!;
    expect(a.gatedFrom).toBe("NO_CANDIDATE_FOUND");
    expect(a.gatedReason).toContain("401");
  });

  it("leaves every finding alone when coverage is complete", () => {
    // The whole point is that a genuine negative still reads as a negative.
    // A gate that downgrades unconditionally would destroy real results.
    expect(gateTargetFindings(v12Findings, complete)).toEqual(v12Findings);
  });

  it("handles a run with no per-target findings", () => {
    expect(gateTargetFindings([], incomplete)).toEqual([]);
  });
});
