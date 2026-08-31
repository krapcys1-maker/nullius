import { describe, it, expect } from "vitest";
import { looksLikeInstruction } from "../scripts/audit-query-leak";

/**
 * The audit script's second signal exists because its first one is a
 * tautology: literature.ts filters through isProcessWork() before dispatch,
 * so on the current build no filter-flagged query can appear in ToolCall at
 * all. A run that leaks is one that leaks past the filter, which is exactly
 * what the filter cannot report.
 *
 * That makes this heuristic the only thing standing between a real leak and
 * a clean-looking audit, so it gets tested against real strings from real
 * runs rather than invented examples. Both lists are verbatim from
 * cmtf8woru… (V11, 2026-08-30), which spent 40 of its 86 search calls on the
 * "must flag" list.
 */
describe("audit heuristic flags instructions the phrase-filter misses", () => {
  const mustFlag = [
    // Sentence form, as the assessor wrote it.
    "Complete evolution passes and final ranking according to the evidence hierarchy.",
    "Exclude any candidate using rejected designs or unsupported claims.",
    "Expand the source corpus beyond the four stored sources to support strict evidence hierarchy and measured/code-verified claims.",
    // Keyword-extracted twin of each of the above: no period, half the words.
    // toSearchQuery() produces one of these for every requested topic, so a
    // heuristic that only sees the sentence form catches half the leak.
    "complete evolution passes final ranking according evidence hierarchy",
    "exclude candidate rejected designs unsupported claims",
    "expand source corpus beyond four stored sources support",
    // No period, no leading verb — a checklist item rendered as a noun pile.
    "Final candidate list (0-3) with explicit evidence class and exact failure-mode mapping",
    "Final report including references, falsification criteria, limitations, open questions, and final recommendation",
    "final candidate list explicit evidence class exact failure-mode",
    "final report including references falsification criteria limitations open",
    "Verification that each candidate is an existing measured or code-verified system, not merely a proposed design",
    "verification candidate existing measured code-verified merely design",
  ];

  const mustNotFlag = [
    // Real mechanism queries from the same run's plan.
    "bitemporal knowledge graph",
    "spreading activation memory retrieval",
    "turn-level versus session-level memory",
    "personalized pagerank retrieval",
    "event time versus transaction time",
    // Real follow-ups the run generated — long, but genuine search topics.
    "code repositories implementing LLM agent long-term memory with role-tagged turn records",
    "External measured evaluation of temporal normalization against temporal QA benchmarks",
    "Code-verified implementations of assistant-turn role-tagging and dual-granularity retrieval",
    "Retrieval anchor failure mechanisms with non-graph or learned anchor approaches",
    "anchor retrieval failure mechanisms non-graph learned",
  ];

  it.each(mustFlag)("flags: %s", (q) => {
    expect(looksLikeInstruction(q)).toBe(true);
  });

  it.each(mustNotFlag)("leaves alone: %s", (q) => {
    expect(looksLikeInstruction(q)).toBe(false);
  });
});
