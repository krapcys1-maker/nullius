import { describe, it, expect } from "vitest";
import { toRepoSearchQuery } from "@/lib/sources/github";

/**
 * A repository search must be a repository search, not a sentence.
 *
 * GitHub matches names, descriptions and topics, and ANDs the terms. It does
 * not do semantic search over prose. Run cmtgqmr6u (V19) issued twenty
 * repository queries and NINETEEN returned zero results, because they were
 * English sentences:
 *
 *   "code-verified implementations of bitemporal memory extraction with
 *    epoch-day normalization"                                        -> 0
 *   "external benchmark results for assistant-turn role-preserving
 *    retrieval or shadow indexes"                                    -> 0
 *   "measured evaluations of multi-anchor retrieval fusion compared to
 *    top-1-anchored escalation"                                      -> 0
 *   "existing LLM agent memory systems code"                         -> 1
 *
 * The only one that returned anything was the shortest. That run required
 * CODE_VERIFIED evidence, which can only come from reading repository code,
 * and finished with ONE repository out of sixteen sources — a Semantic Kernel
 * mirror. It then reported no candidate found for all three targets. The
 * inspection pipeline was working by then; it had nothing to inspect.
 *
 * Two things make a query unanswerable, and both are visible above. The
 * queries carry this system's OWN evidence vocabulary — "code-verified",
 * "external benchmark", "measured evaluations" are our internal class names,
 * and asking a code host for code that has already been verified asks it for
 * the answer rather than the material. And they are too long: GitHub ANDs
 * every term, so each extra word is another chance to match nothing.
 *
 * The three-term cap is measured against the live API, not chosen:
 *   "entity-community graph anchor selection" (4) -> 0
 *   "graph anchor selection"                  (3) -> 2
 *   "graph anchor"                            (2) -> 5
 * A first version of this fix capped at five and changed nothing — all six
 * sample queries still returned zero. Live re-measurement after the cap and
 * the hyphen split: four of six return results.
 */

describe("prose is reduced to a repository query", () => {
  it("strips our own evidence-class vocabulary", () => {
    const q = toRepoSearchQuery(
      "code-verified implementations of bitemporal memory extraction with epoch-day normalization",
    );
    expect(q).not.toContain("verified");
    expect(q).not.toContain("code");
    expect(q).toContain("bitemporal");
  });

  it("splits hyphenated jargon instead of passing it through whole", () => {
    // "code-verified" survived an earlier version of this filter because the
    // split was on whitespace only, so the exact term this function exists to
    // remove went straight into the query as one token.
    const q = toRepoSearchQuery("code-verified multi-anchor retrieval");
    expect(q).not.toMatch(/code-verified/);
    expect(q).toContain("multi");
  });

  it("keeps at most three terms", () => {
    const q = toRepoSearchQuery(
      "measured evaluations of multi-anchor retrieval fusion compared to top-1-anchored escalation",
    );
    expect(q.split(/\s+/)).toHaveLength(3);
  });

  it("drops words that describe the search rather than the subject", () => {
    // "repositories" reached the live API in a version of this fix and cost
    // that query its only chance of matching: no repository describes itself
    // as a repository.
    const q = toRepoSearchQuery("code repositories showing deterministic dialogue-act storage");
    expect(q).not.toContain("repositories");
    expect(q).toContain("deterministic");
  });

  it("leaves an already-short technical query alone", () => {
    // Over-correction guard. These are the queries that DO work against the
    // live API, and the rewriter must not damage them.
    expect(toRepoSearchQuery("bitemporal knowledge graph")).toBe("bitemporal knowledge graph");
    expect(toRepoSearchQuery("reciprocal rank fusion")).toBe("reciprocal rank fusion");
  });

  it("preserves a project name a run is trying to locate", () => {
    // "graphiti" and "hipporag" resolve to getzep/graphiti and
    // OSU-NLP-Group/HippoRAG on the live API — the named candidates earlier
    // runs cited and never retrieved.
    expect(toRepoSearchQuery("graphiti")).toBe("graphiti");
    expect(toRepoSearchQuery("hipporag temporal memory")).toContain("hipporag");
  });

  it("never returns an empty query", () => {
    // An empty q searches for everything. A query of pure stopwords must fall
    // back to the original rather than silently matching the whole of GitHub.
    const q = toRepoSearchQuery("the and for with that which");
    expect(q.trim().length).toBeGreaterThan(0);
  });
});
