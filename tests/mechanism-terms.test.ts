import { describe, it, expect } from "vitest";
import {
  deriveMechanismTerms,
  isProcessWork,
  isMechanisticPhrase,
  isDistinctiveTerm,
} from "@/lib/agents/core/mechanism-terms";

/**
 * Regression tests for validation run #3 (cmt8rlp5u, 2026-08-25).
 *
 * The run's code inspection searched source files for
 *   ["failure", "exactly", "loss", "remedy", "temporal", "evidence"]
 * and granted CODE_VERIFIED to a literature-search engine because a C++ file
 * contained the word "exactly".
 *
 * Nothing caught this, because tests/code-inspection.test.ts handed
 * inspectRepository good mechanism terms directly — the engine was tested and
 * its fuel was not. These tests cover the derivation itself, and they are
 * written against *behaviour* rather than the specific words from that run:
 * a goal phrased as a task description must not yield task vocabulary,
 * whatever the task happens to be about.
 */

describe("task-meta vocabulary never becomes search vocabulary", () => {
  it("rejects the words run #3 actually searched code for", () => {
    for (const w of ["failure", "exactly", "loss", "remedy", "evidence", "candidate", "verify"]) {
      // A single meta word can never form a mechanistic phrase with itself.
      expect(isMechanisticPhrase(`${w} ${w}`)).toBe(false);
    }
  });

  it("derives nothing mechanistic from a pure task description", () => {
    // Deliberately not the run #3 goal: any assignment-shaped prose must fail.
    const goal =
      "Identify at most three existing solutions that address exactly one of the " +
      "specified failure modes, and assign an explicit evidence class to each candidate.";
    const { phrases, terms } = deriveMechanismTerms([goal], []);
    for (const t of terms) {
      expect(["failure", "exactly", "evidence", "candidate", "class", "solution"]).not.toContain(t);
    }
    // Whatever survives must be genuinely multi-word mechanistic, not task framing.
    for (const p of phrases) expect(isMechanisticPhrase(p)).toBe(true);
  });

  it("keeps real mechanism phrases from the retrieval plan", () => {
    const { phrases } = deriveMechanismTerms(
      ["spreading activation memory retrieval", "bitemporal knowledge graph"],
      [],
    );
    expect(phrases.some((p) => p.includes("spreading activation"))).toBe(true);
    expect(phrases.some((p) => p.includes("bitemporal knowledge graph"))).toBe(true);
  });

  it("draws vocabulary from hypothesis mechanisms too", () => {
    const { phrases } = deriveMechanismTerms(
      [],
      ["Runs approximate personalized pagerank over an entity graph to obtain multiple anchors"],
    );
    expect(phrases.some((p) => p.toLowerCase().includes("personalized pagerank"))).toBe(true);
  });

  it("never emits a single meta word as a standalone search term", () => {
    const { terms } = deriveMechanismTerms(["measured evidence of retrieval failure"], []);
    expect(terms).not.toContain("evidence");
    expect(terms).not.toContain("failure");
    expect(terms).not.toContain("measured");
  });
});

// Found by inspecting the real output of deriveMechanismTerms on run #3's
// plan, not by assuming the meta-word filter sufficed. The standalone term
// list contained "memory", "time", "graph", "level", "rank" and "versus" — any
// two of which co-occur in essentially every memory/retrieval repository, so
// the ">=2 distinct terms" path would have re-admitted the same inflation.
describe("standalone terms must be distinctive, not merely non-meta", () => {
  it("keeps generic domain words out of the standalone term list", () => {
    const { terms } = deriveMechanismTerms(
      ["turn-level versus session-level memory", "time aware memory retrieval", "associative memory graph agent"],
      [],
    );
    for (const generic of ["memory", "time", "graph", "level", "versus", "agent", "retrieval", "session"]) {
      expect(terms).not.toContain(generic);
    }
  });

  it("still keeps the words that actually identify a mechanism", () => {
    const { terms } = deriveMechanismTerms(
      ["personalized pagerank retrieval", "bitemporal knowledge graph", "spreading activation memory retrieval"],
      [],
    );
    expect(terms).toContain("pagerank");
    expect(terms).toContain("bitemporal");
    expect(terms).toContain("spreading");
  });

  it("rejects short tokens that could collide incidentally", () => {
    expect(isDistinctiveTerm("turn")).toBe(false); // 4 chars, and generic
    expect(isDistinctiveTerm("ppr")).toBe(false); // too short to stand alone
    expect(isDistinctiveTerm("bitemporal")).toBe(true);
  });
});

describe("process work is not a knowledge gap", () => {
  // These four were issued as literature queries by run #3 and pulled in a
  // cardiology paper about selecting candidates for heart-failure therapy.
  it("recognises the completion-assessor items that became bogus searches", () => {
    expect(isProcessWork("Select at most 3 final candidates, each targeting exactly one failure mode.")).toBe(true);
    expect(isProcessWork("Assign explicit evidence class for each candidate, justified by retrieved evidence.")).toBe(true);
    expect(isProcessWork("Verify exclusion criteria for each candidate.")).toBe(true);
    expect(isProcessWork("Confirm all enabled sources were queried.")).toBe(true);
  });

  it("still lets a genuine knowledge gap through", () => {
    expect(isProcessWork("Empirical evaluations of bitemporal knowledge graph memory for LLM agents")).toBe(false);
    expect(isProcessWork("Benchmarks measuring multi-hop retrieval accuracy on long dialogues")).toBe(false);
  });

  it("treats empty text as process work rather than searching for nothing", () => {
    expect(isProcessWork("   ")).toBe(true);
  });

  // [2026-08-25] Validation run #4 issued each of these four as a literature
  // query. The last one is 250+ characters; GitHub rejected it with HTTP 422
  // ("The search is longer than 256 characters") and that retrieval pass
  // returned no repositories at all — the leak cost coverage, not just a call.
  it("catches the four instructions run #4 actually searched for", () => {
    expect(isProcessWork("Produce a final candidate set of at most 3 mechanisms, each mapped to exactly one failure mode.")).toBe(true);
    expect(isProcessWork("Provide measured benchmark or code-level verification of retrieval efficacy for each candidate.")).toBe(true);
    expect(isProcessWork("Resolve near-duplicate top hypotheses into distinct non-duplicative candidates.")).toBe(true);
    expect(
      isProcessWork(
        "Document screening against every forbidden design and exclude candidates relying on fine-tuning, " +
          "hidden activations, provider-side training, direct weight updates, inline temporal instruction in " +
          "extraction prompts, single-shot HyDE, or embedding-cosine sample-and-cluster triggers.",
      ),
    ).toBe(true);
  });

  // A structural backstop: wording markers will always lag how a model can
  // phrase an instruction, but nothing that long is a search query.
  it("rejects anything too long to be a query, whatever it says", () => {
    const longButTopical = "bitemporal knowledge graph memory ".repeat(8).trim();
    expect(longButTopical.length).toBeGreaterThan(200);
    expect(isProcessWork(longButTopical)).toBe(true);
    // ...while a normal-length mechanism question still passes.
    expect(isProcessWork("Empirical evaluations of bitemporal knowledge graph memory for LLM agents")).toBe(false);
  });
});

describe("process work in a new register: imperative verbs and bookkeeping counts", () => {
  it("catches the five instructions V10 (cmtb4podw…) actually searched for", () => {
    expect(
      isProcessWork(
        "Resolve and document the 2 contradictory evidence rows and explicitly mark any unsupported claims.",
      ),
    ).toBe(true);
    expect(
      isProcessWork(
        "Resolve the 2 contradictory evidence rows and document falsification status for each final candidate.",
      ),
    ).toBe(true);
    expect(
      isProcessWork(
        "Resolve the two existing contradictory evidence rows and document how contradictions were addressed.",
      ),
    ).toBe(true);
    expect(
      isProcessWork(
        "Deduplicate top hypotheses to exactly one candidate per failure mode (A: SeCom, B: Startorch, C: INITE Brain) and finalize the at most 3 distinct candidates.",
      ),
    ).toBe(true);
    expect(
      isProcessWork(
        "Reduce 6 non-rejected / 5 top hypotheses to at most 3 final candidates, one per failure mode A, B, C, removing duplicate INITE Brain, SeCom, and Startorch entries.",
      ),
    ).toBe(true);
  });

  it("does not catch the real candidate-name searches from the same run", () => {
    expect(isProcessWork("SeCom full paper and code to verify memory construction details")).toBe(false);
    expect(isProcessWork("INITE Brain source code or docs showing session timestamp handling")).toBe(false);
    expect(isProcessWork("Retrieval anchor escalation and multi-anchor reranking in agent memory")).toBe(false);
    expect(isProcessWork("Measured evaluations of temporal representation loss and assistant-turn loss")).toBe(
      false,
    );
  });
});
