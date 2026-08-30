import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadPriorKnowledge,
  assessAgainstPriorKnowledge,
  renderPriorKnowledgeBrief,
} from "@/lib/campaign/prior-knowledge";

/**
 * Fixtures, never the real AAMR bridge: these tests must pass on a machine
 * that has no AAMR checkout, and must never depend on (or touch) production
 * research records.
 *
 * The shapes mirror the real ledger, including the detail that made this
 * module necessary — a DROP entry whose failure is specific to one design and
 * whose reopen_condition names the untested alternative.
 */
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pk-"));
  writeFileSync(
    join(dir, "DO_NOT_REDISCOVER.md"),
    [
      "# Do Not Rediscover",
      "",
      "### Entry L — `SECOND_HOP_ASSOCIATIVE_EXPANSION`",
      "",
      "- **canonical_name:** SECOND_HOP_ASSOCIATIVE_EXPANSION",
      "- **source_system:** SomeSystem (someorg/somerepo)",
      "- **status:** `DROP` (regime confirmed)",
      "- **failure_reason:** seeding hop two with top-1 text optimises for similarity to top-1, not to the query.",
      "- **do_not_retry:** identical design (seed=top-1 text).",
      "- **reopen_condition:** query-seeded (not top-1-seeded) second hop — untested.",
      "",
      "### Entry K — `RETRIEVAL_RANK_ANNOTATION`",
      "",
      "- **canonical_name:** RETRIEVAL_RANK_ANNOTATION",
      "- **status:** `FAILED` (fired universally, net negative)",
      "- **do_not_retry:** any unconditional annotation mechanism.",
      "- **reopen_condition:** —",
      "",
      "### Entry H — `RAW_PROVENANCE`",
      "",
      "- **canonical_name:** RAW_PROVENANCE",
      "- **status:** `REPLICATED_VALIDATED`",
      "- **do_not_retry:** n/a",
      "- **reopen_condition:** n/a",
      "",
    ].join("\n"),
    "utf-8",
  );
  writeFileSync(
    join(dir, "OPEN_TESTABLE_GAPS.md"),
    [
      "## GAP-002 — Retrieval anchor failure",
      "",
      "- **title:** Does a remedy anchored somewhere other than top-1 repair RETRIEVAL_ANCHOR_FAILURE?",
      "- **status:** OPEN",
      "- **priority:** HIGH (raised 2026-08-25)",
      "",
      "## GAP-009 — Something already closed",
      "",
      "- **title:** A closed question",
      "- **status:** CLOSED",
      "- **priority:** LOW",
      "",
    ].join("\n"),
    "utf-8",
  );
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("reading what the tester already knows", () => {
  it("parses entries with their status, do-not-retry and reopen path", () => {
    const pk = loadPriorKnowledge(dir);
    expect(pk.available).toBe(true);
    const l = pk.entries.find((e) => e.entryId === "L")!;
    expect(l.canonicalName).toBe("SECOND_HOP_ASSOCIATIVE_EXPANSION");
    expect(l.status).toBe("DROP");
    expect(l.doNotRetry).toContain("top-1 text");
    expect(l.reopenCondition).toContain("query-seeded");
  });

  it("treats a missing ledger as unavailable rather than as an empty ledger", () => {
    const pk = loadPriorKnowledge(join(dir, "nope"));
    expect(pk.available).toBe(false);
    // An absent ledger must not read as "nothing has ever been tested".
    // Verdict UNKNOWN, not NOVEL: NOVEL is the answer to a comparison that was
    // actually performed, and none was.
    expect(assessAgainstPriorKnowledge("anything at all", pk).verdict).toBe("UNKNOWN");
    expect(assessAgainstPriorKnowledge("anything at all", pk).rationale).toContain("no prior-knowledge ledger");
  });

  it("still says NOVEL when the ledger WAS read and simply holds nothing matching", () => {
    // The distinction the UNKNOWN verdict exists to protect: "we looked and
    // found nothing" is a finding, "we could not look" is not.
    const pk = loadPriorKnowledge(dir);
    expect(pk.available).toBe(true);
    expect(assessAgainstPriorKnowledge("speaker diarisation for audio streams", pk).verdict).toBe("NOVEL");
  });
});

describe("proximity to settled work is surfaced, not guessed", () => {
  it("flags a proposal near a settled entry and hands over BOTH criteria", () => {
    const pk = loadPriorKnowledge(dir);
    const a = assessAgainstPriorKnowledge(
      "second hop associative expansion seeded from entities in the current query",
      pk,
    );
    expect(a.verdict).toBe("NEAR_SETTLED_WITH_REOPEN_PATH");
    expect(a.entryId).toBe("L");
    expect(a.doNotRetry).toContain("top-1 text");
    expect(a.reopenCondition).toContain("query-seeded");
  });

  it("calls it a duplicate only when the settled entry names no way back in", () => {
    const pk = loadPriorKnowledge(dir);
    const a = assessAgainstPriorKnowledge("retrieval rank annotation on every result", pk);
    expect(a.verdict).toBe("LIKELY_DUPLICATE");
    expect(a.entryId).toBe("K");
  });

  it("does not treat a validated (not settled-negative) entry as a duplicate", () => {
    const pk = loadPriorKnowledge(dir);
    const a = assessAgainstPriorKnowledge("raw provenance passthrough", pk);
    expect(a.verdict).toBe("NOVEL");
    expect(a.status).toBe("REPLICATED_VALIDATED");
  });

  it("says NOVEL when nothing in the ledger is close", () => {
    const pk = loadPriorKnowledge(dir);
    expect(assessAgainstPriorKnowledge("speaker diarisation for audio streams", pk).verdict).toBe("NOVEL");
  });
});

describe("the brief handed to the generator", () => {
  it("carries statuses, do-not-retry designs and reopen paths", () => {
    const brief = renderPriorKnowledgeBrief(loadPriorKnowledge(dir));
    expect(brief).toContain("SECOND_HOP_ASSOCIATIVE_EXPANSION");
    expect(brief).toContain("do not retry");
    expect(brief).toContain("REOPEN PATH");
  });

  it("lists open questions but not closed ones", () => {
    const brief = renderPriorKnowledgeBrief(loadPriorKnowledge(dir));
    expect(brief).toContain("GAP-002");
    expect(brief).not.toContain("GAP-009");
  });

  // The real ledger names donor systems inside do_not_retry and
  // reopen_condition prose, not only in source_system — "naiwny (równoległy do
  // Mem0's reconciliation) design", "patrz Entry M's HYDE". Mem0 is one of the
  // systems excluded from the held-out set precisely because it is known.
  it("redacts donor-system names that appear inside ledger prose", () => {
    const local = mkdtempSync(join(tmpdir(), "pk2-"));
    writeFileSync(
      join(local, "DO_NOT_REDISCOVER.md"),
      [
        "### Entry F — `CURRENT_STATE_OVER_HISTORY`",
        "",
        "- **canonical_name:** CURRENT_STATE_OVER_HISTORY",
        "- **status:** `DROP`",
        "- **do_not_retry:** naive design parallel to Mem0's reconciliation.",
        "- **reopen_condition:** intervene inside the HippoRAG call, not beside it.",
        "",
      ].join("\n"),
      "utf-8",
    );
    const brief = renderPriorKnowledgeBrief(loadPriorKnowledge(local));
    expect(brief).not.toMatch(/Mem0/i);
    expect(brief).not.toMatch(/HippoRAG/i);
    expect(brief).toContain("[a donor system]");
    // The mechanism knowledge itself must survive redaction.
    expect(brief).toContain("CURRENT_STATE_OVER_HISTORY");
    expect(brief).toContain("reconciliation");
    rmSync(local, { recursive: true, force: true });
  });

  it("keeps canonical mechanism names even when they contain a system name", () => {
    // HYDE_QUERY_REFORMULATION is the ledger's own identifier for a tested
    // mechanism; redacting it would destroy the knowledge the brief exists to
    // carry. Only free-prose references to the product are removed.
    const local = mkdtempSync(join(tmpdir(), "pk3-"));
    writeFileSync(
      join(local, "DO_NOT_REDISCOVER.md"),
      [
        "### Entry M — `HYDE_QUERY_REFORMULATION`",
        "",
        "- **canonical_name:** HYDE_QUERY_REFORMULATION",
        "- **status:** `DROP`",
        "- **do_not_retry:** plain single-shot HyDE without pre-screening.",
        "- **reopen_condition:** —",
        "",
      ].join("\n"),
      "utf-8",
    );
    const brief = renderPriorKnowledgeBrief(loadPriorKnowledge(local));
    expect(brief).toContain("HYDE_QUERY_REFORMULATION");
    expect(brief).toContain("[a donor system]"); // the inline "HyDE" mention
    rmSync(local, { recursive: true, force: true });
  });

  /**
   * Found 2026-08-30. An unreadable ledger returned "", so the generator
   * prompt was byte-for-byte identical to one built where nothing has ever
   * been settled — no marker, nothing for the run's own report to inherit, and
   * no way for anyone reading afterwards to tell whether the slate was blank
   * or merely unread.
   */
  it("says so, in the prompt, when the ledger could not be read at all", () => {
    const brief = renderPriorKnowledgeBrief(loadPriorKnowledge(join(dir, "does-not-exist")));

    expect(brief).not.toBe("");
    expect(brief).toContain("PRIOR KNOWLEDGE UNAVAILABLE");
    // And it must not be readable as "nothing has been settled".
    expect(brief).toContain("evidence of nothing");
  });

  it("does not put the bridge filesystem path into a model prompt", () => {
    // The `reason` field carries an absolute path. It belongs in logs, not in
    // a block handed to the generator.
    const missing = join(dir, "does-not-exist");
    const brief = renderPriorKnowledgeBrief(loadPriorKnowledge(missing));
    expect(brief).not.toContain(missing);
  });

  it("distinguishes an unreadable ledger from one that was read and holds nothing", () => {
    const empty = mkdtempSync(join(tmpdir(), "pk-empty-"));
    writeFileSync(join(empty, "DO_NOT_REDISCOVER.md"), "# Do Not Rediscover\n\n(no entries yet)\n", "utf-8");
    const brief = renderPriorKnowledgeBrief(loadPriorKnowledge(empty));

    expect(brief).toContain("was read");
    expect(brief).not.toContain("PRIOR KNOWLEDGE UNAVAILABLE");
    rmSync(empty, { recursive: true, force: true });
  });

  it("never leaks a system or repository name into the prompt", () => {
    // The ledger records source_system; handing that to the generator would
    // give it a name to echo back and would destroy held-out recall scoring.
    const brief = renderPriorKnowledgeBrief(loadPriorKnowledge(dir));
    expect(brief).not.toContain("SomeSystem");
    expect(brief).not.toContain("someorg/somerepo");
  });
});
