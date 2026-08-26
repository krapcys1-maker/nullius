import { describe, it, expect } from "vitest";
import { hasPendingQueries } from "@/lib/agents/core/requested-queries";

/**
 * Verbatim from run cmtaax6o2 (2026-08-26, $0.1741), read out of the durable
 * recommendation events. These strings were posted to OpenAlex, Crossref,
 * PubMed and GitHub as query strings. Each returned nothing, which the
 * supervisor read as "still work to do", which scheduled another pass:
 * retrieval passes 6 through 13 fetched zero documents each.
 *
 * The CompletionAssessor was not wrong to say these things. It was wrong to
 * put them where a search engine would read them.
 */
const REAL_PROSE_FROM_V5 = [
  "No explicit exclusion check against prohibited methods and duplicate rejected designs",
  "No candidate has been assigned a justified evidence class (REPO_ARTIFACT_VERIFIED, CODE_VERIFIED, EXTERNAL_MEASURED, REPO_CLAIM, or PAPER_CLAIM).",
  "Explicitly determine whether zero candidates is the correct outcome and document search coverage/source limitations",
  "Explicitly screen candidates against rejected designs: inline temporal instruction, single-shot HyDE, embedding-cosine sample-and-cluster with top-1-anchored remedy",
];

/** Also verbatim from the same run — these are real mechanism searches and must survive. */
const REAL_QUERIES_FROM_V5 = [
  "INITE Brain documentation on relative date handling and temporal query filtering",
  "Startorch implementation details for Personalized PageRank and whether it supports entity-based anchors",
  "Non-lexical, embedding-based anchor fusion for Mode B that does not rely solely on entity-seeded PageRank or BM25",
];

describe("a gap statement is not a search query", () => {
  it("does not schedule a retrieval pass for prose about the run itself", () => {
    expect(hasPendingQueries(REAL_PROSE_FROM_V5, new Set())).toBe(false);
  });

  it("still schedules one for a real mechanism question", () => {
    expect(hasPendingQueries(REAL_QUERIES_FROM_V5, new Set())).toBe(true);
  });

  it("is not simply refusing everything — each real query passes on its own", () => {
    // A filter that rejected the lot would also stop the run learning, and the
    // symptom (retrieval fetches nothing) would look identical.
    for (const q of REAL_QUERIES_FROM_V5) {
      expect(hasPendingQueries([q], new Set())).toBe(true);
    }
  });

  it("rejects each prose item on its own, not just in a batch", () => {
    for (const p of REAL_PROSE_FROM_V5) {
      expect(hasPendingQueries([p], new Set())).toBe(false);
    }
  });

});
