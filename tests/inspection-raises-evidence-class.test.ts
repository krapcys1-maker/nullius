import { describe, it, expect } from "vitest";
import { maxEvidenceClassForSource } from "@/lib/agents/core/source-coverage";

/**
 * Issue #2, open since 2026-08-25: a successful code inspection did not raise
 * the evidence class of the claim it supported.
 *
 * Run cmtff3izu (V13, 2026-08-30) is the cleanest evidence of the cost. Source
 * coverage was COMPLETE, all four providers answered, eleven code inspections
 * ran, and one of them reached BENCHMARK_FOUND on
 * artemMprokhorov/hippograph-pro, matching reciprocal rank fusion in real code
 * at src/rrf_fusion.py:22. The final report still said "no code was read" and
 * returned no qualifying candidate for RETRIEVAL_ANCHOR_FAILURE — the failure
 * mode that mechanism directly addresses.
 *
 * maxEvidenceClassForSource() saw only the stored README and the provider
 * name, and a GitHub source is capped at REPO_CLAIM on those alone. The
 * evidence had been obtained and could not reach the claim.
 */

const githubSource = { sourceType: "github", abstract: "A memory system with graph retrieval. ".repeat(8) };
const paperSource = { sourceType: "openalex", abstract: "We evaluate multi-hop retrieval. ".repeat(8) };
const titleOnlyGithub = { sourceType: "github", abstract: null };

describe("a code inspection raises the evidence class of the source it read", () => {
  it("caps an uninspected GitHub source at REPO_CLAIM, however full its README", () => {
    expect(maxEvidenceClassForSource(githubSource)).toBe("REPO_CLAIM");
  });

  it("promotes to CODE_VERIFIED when the code itself was inspected", () => {
    expect(maxEvidenceClassForSource(githubSource, "CODE_INSPECTED")).toBe("CODE_VERIFIED");
  });

  it("caps a benchmark-found repository at CODE_VERIFIED for any individual claim", () => {
    // ceilingForDepth maps BENCHMARK_FOUND to EXTERNAL_MEASURED, and that is
    // right for the REPOSITORY — eval and result artifacts are present. It is
    // wrong for an arbitrary CLAIM citing it. Run cmtfoj5cy promoted eighteen
    // claims this way, including "INITE Brain persists typed facts on a graph
    // with two clocks per fact" — an architectural description, not a
    // measurement. "The repo contains a benchmark" and "this claim was
    // benchmarked" are different statements.
    expect(maxEvidenceClassForSource(githubSource, "BENCHMARK_FOUND")).toBe("CODE_VERIFIED");
  });

  it("never awards EXTERNAL_MEASURED from an inspection depth alone", () => {
    // Nothing in the pipeline extracts a measured result and ties it to a
    // claim, so nothing may award the class that asserts one was.
    for (const depth of ["REPO_FOUND", "README_READ", "CODE_INSPECTED", "BENCHMARK_FOUND", "LOCALLY_REPRODUCED"] as const) {
      expect(maxEvidenceClassForSource(githubSource, depth)).not.toBe("EXTERNAL_MEASURED");
    }
  });

  it("does NOT promote on a shallow inspection", () => {
    // code-inspection.ts assigns README_READ precisely when its own
    // verification did not pass, so these must stay where they were. A fix
    // that promoted on any inspection at all would be evidence inflation
    // wearing a bug fix's clothes.
    expect(maxEvidenceClassForSource(githubSource, "README_READ")).toBe("REPO_CLAIM");
    expect(maxEvidenceClassForSource(githubSource, "REPO_FOUND")).toBe("REPO_CLAIM");
  });

  it("does not let a shallow depth promote a paper to a repository claim", () => {
    // REPO_CLAIM outranks PAPER_CLAIM on this ladder, so a naive
    // "take the stronger of the two" would promote a paper source to
    // REPO_CLAIM on the strength of a README having been read. This case does
    // not arise in production — only github sources resolve to a repository —
    // but the rule has to be right on its own terms, not by accident of the
    // caller.
    expect(maxEvidenceClassForSource(paperSource)).toBe("PAPER_CLAIM");
    expect(maxEvidenceClassForSource(paperSource, "README_READ")).toBe("PAPER_CLAIM");
    expect(maxEvidenceClassForSource(paperSource, "REPO_FOUND")).toBe("PAPER_CLAIM");
  });

  it("still promotes a paper source when its artifact was genuinely inspected", () => {
    expect(maxEvidenceClassForSource(paperSource, "CODE_INSPECTED")).toBe("CODE_VERIFIED");
  });

  it("promotes on depth even when no README text was stored", () => {
    // What matters is what was read from the repository, not what the search
    // result happened to carry.
    expect(maxEvidenceClassForSource(titleOnlyGithub)).toBe("REPO_CLAIM");
    expect(maxEvidenceClassForSource(titleOnlyGithub, "CODE_INSPECTED")).toBe("CODE_VERIFIED");
  });
});
