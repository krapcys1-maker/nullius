import { describe, it, expect, vi, afterEach } from "vitest";
import { inspectRepository, describeInspection } from "@/lib/sources/code-inspection";

/**
 * Code inspection turns REPO_CLAIM into CODE_VERIFIED by reading real files.
 *
 * The distinction these tests protect hardest: "we looked and found nothing"
 * (CODE_NOT_VERIFIED) is not "no implementation exists", and neither is "we
 * could not look" (INSPECTION_FAILED). Collapsing those is how a rate limit or
 * a 404 turns into a false negative research result — the same conflation that
 * let an unsearched provider read as "searched and found nothing" earlier.
 *
 * Verified live against real repositories before these were written:
 * OSU-NLP-Group/HippoRAG yields src/hipporag/HippoRAG.py:2168 in `run_ppr`;
 * the same repo searched for an absent term yields CODE_NOT_VERIFIED; a
 * nonexistent repo yields INSPECTION_FAILED.
 */

afterEach(() => vi.unstubAllGlobals());

function b64(s: string) {
  return Buffer.from(s, "utf-8").toString("base64");
}

function mockGithub(opts: {
  meta?: unknown;
  tree?: unknown;
  files?: Record<string, string>;
  metaStatus?: number;
  treeStatus?: number;
  /** Per-path status override, so a partial read failure can be simulated. */
  fileStatus?: Record<string, number>;
}) {
  return vi.fn(async (url: string) => {
    const ok = (status: number, json: unknown) => ({ ok: status < 400, status, json: async () => json, text: async () => "err" });
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return ok(opts.metaStatus ?? 200, opts.meta ?? { default_branch: "main" });
    if (url.includes("/git/trees/")) return ok(opts.treeStatus ?? 200, opts.tree ?? { tree: [] });
    const m = url.match(/\/contents\/(.+?)\?/);
    if (m) {
      const path = decodeURI(m[1]);
      const forced = opts.fileStatus?.[path];
      if (forced != null) return ok(forced, {});
      const content = opts.files?.[path];
      if (content == null) return ok(404, {});
      return ok(200, { content: b64(content), encoding: "base64" });
    }
    return ok(404, {});
  });
}

const TREE_WITH_SOURCE = {
  tree: [
    { type: "blob", path: "src/retrieval/graph.py", size: 900 },
    { type: "blob", path: "README.md", size: 400 },
    { type: "blob", path: "configs/default.yaml", size: 100 },
    { type: "blob", path: "eval/run_benchmark.py", size: 300 },
    { type: "blob", path: "results/scores.csv", size: 200 },
  ],
};

describe("CODE_VERIFIED requires a real file and symbol", () => {
  it("locates the implementing file, line and enclosing symbol", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: TREE_WITH_SOURCE,
        files: {
          "src/retrieval/graph.py": [
            "import networkx as nx",
            "",
            "def run_ppr(graph, seeds):",
            "    # personalized pagerank over the candidate graph",
            "    return nx.pagerank(graph, personalization=seeds)",
          ].join("\n"),
          "eval/run_benchmark.py": "print('bench')",
        },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.matches.length).toBeGreaterThan(0);
    expect(r.matches[0].file).toBe("src/retrieval/graph.py");
    expect(r.matches[0].symbol).toBe("run_ppr");
    expect(r.matches[0].line).toBeGreaterThan(0);
    expect(r.matches[0].snippet).toContain("pagerank");
  });

  it("matches snake_case and camelCase spellings of a multi-word term", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.ts", size: 200 }] },
        files: { "src/a.ts": "export function personalizedPageRank(g) { return g; }" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized page rank"], terms: [] });
    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.matches[0].symbol).toBe("personalizedPageRank");
  });

  it("reaches BENCHMARK_FOUND only when evaluation AND result artifacts both exist", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: TREE_WITH_SOURCE,
        // Real call, not `pass`. These depth tests are about artifacts, but a
        // fixture whose body does nothing quietly asserts that a comment alone
        // earns CODE_VERIFIED — which is how the prose-only overclaim survived
        // a green suite.
        files: { "src/retrieval/graph.py": "def f():\n    # personalized pagerank\n    return personalized_pagerank(graph)" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });
    expect(r.artifacts.evaluation.length).toBeGreaterThan(0);
    expect(r.artifacts.results.length).toBeGreaterThan(0);
    expect(r.depth).toBe("BENCHMARK_FOUND");
  });

  it("stays at CODE_INSPECTED when there is code but no evaluation/result artifacts", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.py", size: 200 }] },
        files: { "src/a.py": "def f():\n    # personalized pagerank\n    return personalized_pagerank(graph)" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });
    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.depth).toBe("CODE_INSPECTED");
  });
});

// [2026-08-25] Validation run #3 (cmt8rlp5u): `verified = matches.length > 0`
// granted CODE_VERIFIED to huypham-0607/startorch — a literature search engine
// — because cpp/src/retrieval/merge_inverted_blocks.cpp contained the word
// "exactly". One incidental generic word is not evidence that a mechanism is
// implemented. These pin the evidence bar itself, not the search engine.
describe("the evidence bar for CODE_VERIFIED", () => {
  it("refuses CODE_VERIFIED when only one generic single word matched", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.py", size: 200 }] },
        // Contains the weak term but nothing mechanistic.
        files: { "src/a.py": "def f():\n    # matches exactly one block\n    pass" },
      }),
    );

    const r = await inspectRepository("owner/repo", {
      phrases: ["personalized pagerank"],
      terms: ["exactly"],
    });

    expect(r.matches.length).toBeGreaterThan(0); // it did match something...
    expect(r.outcome).toBe("CODE_NOT_VERIFIED"); // ...but that is not verification
    expect(r.verdictReason).toContain("below the evidence bar");
  });

  it("accepts two distinct mechanism terms as sufficient", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.py", size: 300 }] },
        // Both terms in code. Counting distinct terms is only meaningful if the
        // terms are used; two words in two comments is one sentence of prose.
        files: { "src/a.py": "def f():\n    row = bitemporal_range(valid_from, valid_to)\n    return transaction_clock(row)" },
      }),
    );

    const r = await inspectRepository("owner/repo", {
      phrases: [],
      terms: ["bitemporal", "transaction"],
    });

    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.verdictReason).toContain("distinct mechanism terms");
  });

  it("states why the verdict was reached, so the class can be audited later", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.py", size: 200 }] },
        files: { "src/a.py": "def run():\n    # personalized pagerank here\n    return personalized_pagerank(g)" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.verdictReason).toContain("personalized pagerank");
    expect(r.verdictReason).toContain("src/a.py:");
    // The provenance a reader needs to check the claim themselves.
    expect(r.matches[0].matchedTerm).toBe("personalized pagerank");
    expect(r.matches[0].snippet).toContain("pagerank");
  });
});

// [2026-08-25] All three found by reading the post-V3 archaeology output
// rather than trusting the repaired gate.
describe("what a verdict cites, and what counts as a match", () => {
  it("cites an implementation site rather than the first prose mention", async () => {
    // Mirrors HippoRAG: a docstring bullet on an early line, the real call
    // much later. The verdict must point at the code.
    const body = [
      "class Engine:",
      "    def retrieve(self):",
      '        """',
      "        - Personalized PageRank based re-ranking",
      '        """',
      "        pass",
      "",
      "    def run_ppr(self, seeds):",
      "        scores = self.graph.personalized_pagerank(reset_vertices=seeds)",
      "        return scores",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/a.py", size: 400 }] }, files: { "src/a.py": body } }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.verdictReason).toContain("run_ppr");
    expect(r.verdictReason).not.toContain("(in a comment");
  });

  it("says so when the only evidence is a prose mention", async () => {
    const body = ["class Engine:", "    def retrieve(self):", "        # personalized pagerank based re-ranking", "        pass"].join("\n");
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/a.py", size: 200 }] }, files: { "src/a.py": body } }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });
    // This used to assert only that the reason *mentioned* the comment, while
    // the outcome was still CODE_VERIFIED. Saying "this is prose" and grading it
    // as code is the collapse, not the cure. The body here is `pass`: the file
    // names the mechanism and never uses it.
    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    expect(r.verdictReason).toContain("comment or docstring");
    expect(r.verdictReason).toContain("repo claim, not code evidence");
  });

  it("does not match a term inside a longer word", async () => {
    // APPNP: "fusion" matched "confusion" in a docstring.
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.py", size: 200 }] },
        files: { "src/a.py": "def f():\n    # to avoid confusion, note the subgraph\n    pass" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: [], terms: ["fusion", "spreading"] });
    expect(r.matches).toEqual([]);
    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
  });

  it("opens implementation files before examples and landing pages", async () => {
    // LangGraph: all 12 opened files were libs/cli/*-example scaffolding, so
    // the real checkpoint implementation was never read and the run reported
    // CODE_NOT_VERIFIED about its own file selection.
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: {
          tree: [
            { type: "blob", path: "examples/agent/graph.py", size: 200 },
            { type: "blob", path: "docs/demo/tour.py", size: 200 },
            { type: "blob", path: "brain-landing/components/BitemporalDemo.tsx", size: 200 },
            { type: "blob", path: "libs/checkpoint/saver.py", size: 200 },
          ],
        },
        // Every candidate returns content, so ordering — not fetch success —
        // decides what gets read first. (An earlier version of this test only
        // gave content to the implementation file, so it passed even with the
        // ranking penalty removed.)
        files: {
          "examples/agent/graph.py": "def demo():\n    # valid time example\n    pass",
          "docs/demo/tour.py": "def tour():\n    # valid time tour\n    pass",
          "brain-landing/components/BitemporalDemo.tsx": "export function Demo() {\n  // valid time demo\n}",
          "libs/checkpoint/saver.py": "def put(self):\n    scores = write(valid_time=t)\n    pass",
        },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["valid time"], terms: [] });
    // The implementation path must be read first; ordering decides what is seen.
    expect(r.filesExamined[0]).toBe("libs/checkpoint/saver.py");
    // And the verdict must cite the implementation, not one of the demos.
    expect(r.verdictReason).toContain("libs/checkpoint/saver.py");
  });
});

describe("not-found is never confused with could-not-look", () => {
  it("returns CODE_NOT_VERIFIED — explicitly not proof of absence — when files were read but nothing matched", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.py", size: 200 }] },
        files: { "src/a.py": "def unrelated():\n    return 1" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    expect(r.filesExamined.length).toBeGreaterThan(0);
    expect(describeInspection(r)).toContain("does not establish that no implementation exists");
  });

  it("returns INSPECTION_FAILED when the repo cannot be reached at all", async () => {
    vi.stubGlobal("fetch", mockGithub({ metaStatus: 404 }));

    const r = await inspectRepository("owner/missing", { phrases: [], terms: ["x"] });

    expect(r.outcome).toBe("INSPECTION_FAILED");
    expect(r.failureReason).toContain("404");
    expect(r.matches).toEqual([]);
  });

  it("returns INSPECTION_FAILED, not CODE_NOT_VERIFIED, when no file could be fetched", async () => {
    // A rate limit mid-inspection must never read as a negative result.
    vi.stubGlobal("fetch", mockGithub({ tree: TREE_WITH_SOURCE, files: {} }));

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("INSPECTION_FAILED");
    expect(r.filesExamined).toEqual([]);
    expect(describeInspection(r)).toContain("nothing established either way");
  });

  it("refuses to search with no terms rather than reporting a vacuous negative", async () => {
    vi.stubGlobal("fetch", mockGithub({ tree: TREE_WITH_SOURCE }));
    const r = await inspectRepository("owner/repo", { phrases: [], terms: [] });
    expect(r.outcome).toBe("INSPECTION_FAILED");
    expect(r.failureReason).toContain("no mechanism terms");
  });

  it("records exactly what was searched, so a negative result is interpretable", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/a.py", size: 100 }] }, files: { "src/a.py": "pass" } }),
    );
    const r = await inspectRepository("owner/repo", { phrases: ["term one", "term two"], terms: [] });
    expect(r.searchedTerms).toEqual(["term one", "term two"]);
    expect(r.filesEnumerated).toBe(1);
  });
});

/**
 * Found by hand, not by this suite — which is the point of writing it down.
 *
 * Running the real inspector against OSU-NLP-Group/HippoRAG returned
 * CODE_VERIFIED on a phrase match at src/hipporag/HippoRAG.py:700. That line is
 * "- Personalized PageRank based re-ranking": a bullet in the docstring of
 * `retrieve`. The gate had already computed that the match was prose — it
 * appended "(in a comment — prose mention, not an implementation site)" to its
 * own reason — and returned CODE_VERIFIED anyway.
 *
 * Nothing here caught it because every existing case feeds the gate synthetic
 * lines that are unambiguously code. A repository describing itself in a
 * docstring is REPO_CLAIM on this project's ladder. Granting it CODE_VERIFIED
 * is the same collapse as everywhere else: the distinction was computed,
 * reported, and then not acted on.
 */
describe("a mechanism named only in prose is not code evidence", () => {
  const DOCSTRING_ONLY = `class Retriever:
    """Retrieval pipeline.

    Steps:
    - Personalized PageRank based re-ranking
    - Return top-k passages
    """

    def retrieve(self, query):
        return self.index.search(query)
`;

  it("refuses CODE_VERIFIED when the only phrase match is inside a docstring", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/retriever.py", size: 400 }] },
        files: { "src/retriever.py": DOCSTRING_ONLY },
      }),
    );
    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    // The match is still recorded — we did find something, and saying otherwise
    // would be the mirror-image lie.
    expect(r.matches.length).toBeGreaterThan(0);
    expect(r.verdictReason).toMatch(/comment or docstring/);
    // Recorded as prose with nothing behind it — the field a reader checks.
    expect(r.matches[0].corroboratingCode).toBeNull();
    expect(describeInspection(r)).toMatch(/does not establish that no implementation exists/);
  });

  it("still grants CODE_VERIFIED for the same phrase at a real call site", async () => {
    const REAL_CODE = `def rank(self, query):
    scores = self.personalized_pagerank(query, self.graph)
    return scores
`;
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/rank.py", size: 400 }] },
        files: { "src/rank.py": REAL_CODE },
      }),
    );
    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.verdictReason).toContain("src/rank.py");
    expect(r.verdictReason).not.toMatch(/docstring/);
  });

  it("summarises a prose-only result without claiming nothing was found", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/retriever.py", size: 400 }] },
        files: { "src/retriever.py": DOCSTRING_ONLY },
      }),
    );
    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(describeInspection(r)).not.toMatch(/found no match/);
    expect(describeInspection(r)).toMatch(/comment or docstring/);
  });
});

describe("a docstring body is prose, not an implementation site", () => {
  /**
   * looksLikeComment() is line-local, and only the FIRST line of a Python
   * docstring starts with `"""`. The line below carrying the mechanism has no
   * comment marker at all, so it was classified as real code: the phrase match
   * counted as an implementation site, `verified` became true, and the verdict
   * cited a docstring line as proof the mechanism is implemented.
   *
   * The existing prose test above escapes this only because its line begins
   * with "- ", which the line-local test happens to recognise. Remove that
   * bullet and the old code graded the same docstring as CODE_VERIFIED.
   */
  const DOCSTRING_BODY = `class Retriever:
    """HippoRAG retriever.

    We use personalized pagerank over the passage graph to re-rank candidates.
    """

    def retrieve(self, query):
        return self.index.search(query)
`;

  const BLOCK_COMMENT_BODY = `/*
 * Retrieval pipeline.
 * The scoring stage applies personalized pagerank to the candidate graph.
 */
export function retrieve(q) {
  return index.search(q);
}
`;

  it("refuses CODE_VERIFIED for a phrase inside a docstring body with no marker on its line", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/retriever.py", size: 400 }] },
        files: { "src/retriever.py": DOCSTRING_BODY },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    expect(r.matches[0].inComment).toBe(true);
    expect(r.verdictReason).toMatch(/comment or docstring/);
  });

  it("does the same for a block comment whose continuation lines are not star-prefixed", async () => {
    const NO_STARS = BLOCK_COMMENT_BODY.replace(/^ \* /gm, "  ");
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/retrieve.js", size: 400 }] },
        files: { "src/retrieve.js": NO_STARS },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    expect(r.matches[0].inComment).toBe(true);
  });

  it("still grants CODE_VERIFIED when the phrase is in real code below the docstring", async () => {
    // The guard must not swing the other way: a genuine implementation site
    // after a docstring is still an implementation site.
    const WITH_CODE = DOCSTRING_BODY.replace(
      "        return self.index.search(query)",
      "        return personalized_pagerank(self.graph, query)",
    );
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/retriever.py", size: 400 }] },
        files: { "src/retriever.py": WITH_CODE },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_VERIFIED");
  });
});

/**
 * [2026-08-30] Three ways an inspection can search less than it reports, all
 * found by reading inspectRepository rather than by any failing test. Each one
 * ends in the same place: a CODE_NOT_VERIFIED whose scope line describes a
 * search that did not happen the way it says it did.
 */
describe("a negative must describe the search that actually happened", () => {
  it("carries GitHub's truncated-tree flag into the result and into the summary", async () => {
    // GitHub caps a recursive tree listing and sets truncated: true. The flag
    // was declared on the response type and never read, so for a large repo
    // the implementation file could simply be absent from the list we ranked
    // and the run still reported "searched 1/1 source file(s)".
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { truncated: true, tree: [{ type: "blob", path: "src/a.py", size: 200 }] },
        files: { "src/a.py": "def unrelated():\n    return 1" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    expect(r.treeTruncated).toBe(true);
    expect(describeInspection(r)).toMatch(/truncated/i);
    expect(describeInspection(r)).toMatch(/does not establish that no implementation exists/);
  });

  it("reports treeTruncated false when GitHub returned the whole tree", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.py", size: 200 }] },
        files: { "src/a.py": "def unrelated():\n    return 1" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.treeTruncated).toBe(false);
    expect(describeInspection(r)).not.toMatch(/truncated/i);
  });

  it("records every failed file read, not only the first, and says how many failed", async () => {
    // A rate limit that lets one read through and rejects the rest used to be
    // invisible: firstFailure was consulted only in the all-or-nothing
    // INSPECTION_FAILED branch, so 2-of-3 failing produced a plain "no
    // mechanism phrase or term matched in the files read".
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: {
          tree: [
            { type: "blob", path: "src/a.py", size: 200 },
            { type: "blob", path: "src/b.py", size: 200 },
            { type: "blob", path: "src/c.py", size: 200 },
          ],
        },
        files: { "src/b.py": "def unrelated():\n    return 1" },
        fileStatus: { "src/a.py": 403, "src/c.py": 403 },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    expect(r.filesExamined).toEqual(["src/b.py"]);
    expect(r.readFailures).toHaveLength(2);
    expect(r.readFailures[0]).toContain("src/a.py");
    expect(r.readFailures[0]).toContain("403");
    const summary = describeInspection(r);
    expect(summary).toContain("2 of 3 file read(s) failed");
    expect(summary).toMatch(/does not establish that no implementation exists/);
  });

  it("caps matches per file, so a prose-heavy first file cannot end the whole scan", async () => {
    // The cap used to break the FILE loop. A module whose comments name the
    // mechanism 25 times exhausted it before any other file was fetched, and
    // the implementation ranked directly below was never opened — a
    // CODE_NOT_VERIFIED produced by our own budget accounting.
    const chatty = [
      "def helper():",
      ...Array.from({ length: 30 }, (_, i) => `    # personalized pagerank, discussed in note ${i}`),
      "    return 1",
    ].join("\n");
    const implementation = [
      "def rank(graph, seeds):",
      "    return personalized_pagerank(graph, seeds)",
    ].join("\n");

    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: {
          tree: [
            { type: "blob", path: "src/aaa_notes.py", size: 900 },
            { type: "blob", path: "src/bbb_rank.py", size: 300 },
          ],
        },
        files: { "src/aaa_notes.py": chatty, "src/bbb_rank.py": implementation },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    // The file budget is spent, not abandoned.
    expect(r.filesExamined).toContain("src/bbb_rank.py");
    // And the verdict rests on the implementation the old cap hid.
    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.verdictReason).toContain("src/bbb_rank.py");
    // The cap itself still holds — per file, so one chatty file cannot fill
    // the match list either.
    expect(r.matches.filter((m) => m.file === "src/aaa_notes.py")).toHaveLength(25);
  });
});

/**
 * [2026-08-30] Four more, found by auditing the changes above rather than the
 * code they replaced. Three of them are defects the repairs introduced.
 */
describe("corroborating code must be code, and the word must be distinctive", () => {
  // The corroboration rule is the one door left open to CODE_VERIFIED from a
  // prose mention, so its two tests — "is this line code" and "is this word
  // distinctive" — are the only things standing between a docstring and a
  // verdict. Both were weaker than the tests the rest of the module uses.

  it("does not let a generic word in an import corroborate a docstring claim", async () => {
    // `distinctiveWords` had its own length>=5 rule, which re-admitted every
    // word GENERIC_DOMAIN_WORDS bars: memory, graph, knowledge, retrieval,
    // search, ranking, model, system. So "bitemporal knowledge graph" named in
    // a docstring was corroborated by `from knowledge_base import KB` — an
    // import line, in a file that never touches bitemporality.
    const body = [
      "from knowledge_base import KB",
      "",
      "class Store:",
      '    """Storage layer.',
      "",
      "    Inspired by the bitemporal knowledge graph design of Snodgrass.",
      '    """',
      "",
      "    def get(self, k):",
      "        return self.kb.get(k)",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/store.py", size: 400 }] }, files: { "src/store.py": body } }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["bitemporal knowledge graph"], terms: [] });

    expect(r.matches.length).toBeGreaterThan(0);
    expect(r.matches[0].inComment).toBe(true);
    expect(r.matches[0].corroboratingCode).toBeNull();
    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    expect(r.verdictReason).toContain("repo claim, not code evidence");
  });

  it("does not let a substring hit corroborate: confusion is not fusion", async () => {
    // The same defect the whole-token helper exists for, in the one place that
    // still used `lower.includes(w)`. `self.confusion_matrix` vouched for a
    // docstring claiming anchor fusion.
    const body = [
      "class Ranker:",
      '    """Ranking stage.',
      "",
      "    Uses anchor fusion retrieval over the candidate graph.",
      '    """',
      "",
      "    def rank(self, q):",
      "        self.confusion_matrix = None",
      "        return self.index.search(q)",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/rank.py", size: 400 }] }, files: { "src/rank.py": body } }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["anchor fusion retrieval"], terms: [] });

    expect(r.matches[0].corroboratingCode).toBeNull();
    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
  });

  it("still corroborates a comment from a real call site — the guard must not swing the other way", async () => {
    const body = [
      "class Ranker:",
      '    """Ranking stage.',
      "",
      "    Uses personalized pagerank over the candidate graph.",
      '    """',
      "",
      "    def rank(self, q):",
      "        return pagerank(self.graph, personalization=q)",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/rank.py", size: 400 }] }, files: { "src/rank.py": body } }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.verdictReason).toContain("backed by code at");
  });
});

describe("a block-comment delimiter belongs to a language, and starts a line", () => {
  it("does not let a Python glob pattern open a comment block that never closes", async () => {
    // `indexOf("/*")` hits the `/` in front of `*.py`, the rest of the line has
    // no `*/`, and every line to EOF was marked as prose. A real definition
    // below it was then recorded inComment: true and the verdict said the
    // repository only describes itself — a specific false statement about code
    // that had been read.
    const body = [
      "import glob",
      "",
      "def collect(root):",
      '    return glob.glob("**/*.py")',
      "",
      "def spreading_activation(graph, seeds):",
      "    return propagate(graph, seeds)",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/scan.py", size: 400 }] }, files: { "src/scan.py": body } }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["spreading activation"], terms: [] });

    expect(r.matches).toHaveLength(1);
    expect(r.matches[0].line).toBe(6);
    expect(r.matches[0].symbol).toBe("spreading_activation");
    expect(r.matches[0].inComment).toBe(false);
    expect(r.outcome).toBe("CODE_VERIFIED");
  });

  it("still tracks a real /* block in a language that has one", async () => {
    // The negative control for the fix above: gating the delimiter by file type
    // must not stop JavaScript block comments from being recognised.
    const body = [
      "/*",
      "  Retrieval pipeline.",
      "  The scoring stage applies personalized pagerank to the candidate graph.",
      " */",
      "export function retrieve(q) {",
      "  return index.search(q);",
      "}",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/retrieve.js", size: 400 }] }, files: { "src/retrieve.js": body } }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.matches[0].inComment).toBe(true);
    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
  });
});

describe("a scan abandoned part-way must say so", () => {
  it("records the file whose scan the per-file cap ended, and caveats it", async () => {
    // The cap stops one file from filling the match list. It also stops reading
    // that file: a header docstring naming the mechanism 25 times exhausts it
    // before `class BitemporalStore` further down is ever reached, and the
    // result was a flat CODE_NOT_VERIFIED with readFailures: [] and
    // treeTruncated: false — nothing anywhere saying the file was half-read.
    const body = [
      '"""Bitemporal store.',
      ...Array.from({ length: 30 }, (_, i) => `Uses a bitemporal store, see note ${i}.`),
      '"""',
      ...Array.from({ length: 50 }, () => "x = 1"),
      // Below the cap, so never reached. Deliberately a DIFFERENT phrase from
      // the one filling the docstring: this line would be a code-grade match
      // for "valid time range" on its own, and it is invisible for one reason
      // only — the scan of this file stopped 60 lines above it.
      "def valid_time_range(self, t):",
      "    return t",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      mockGithub({ tree: { tree: [{ type: "blob", path: "src/store.py", size: 4000 }] }, files: { "src/store.py": body } }),
    );

    const r = await inspectRepository("owner/repo", {
      phrases: ["bitemporal store", "valid time range"],
      terms: [],
    });

    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    // Neither of the two existing caveats fires here, so the summary said the
    // search was complete.
    expect(r.readFailures).toEqual([]);
    expect(r.treeTruncated).toBe(false);
    expect(r.matchesTruncatedIn).toEqual(["src/store.py"]);
    // The match that was never made, because the scan ended above it.
    expect(r.matches.some((m) => m.matchedTerm === "valid time range")).toBe(false);
    const summary = describeInspection(r);
    expect(summary).toMatch(/match cap/);
    expect(summary).toMatch(/never examined/);
  });

  it("leaves matchesTruncatedIn empty when every file was scanned to the end", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: { tree: [{ type: "blob", path: "src/a.py", size: 200 }] },
        files: { "src/a.py": "def f():\n    return personalized_pagerank(g)" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });
    expect(r.matchesTruncatedIn).toEqual([]);
  });
});

describe("a file too large to open is a hole in the search, not a non-event", () => {
  it("records a high-scoring file dropped by the size cap, and caveats it", async () => {
    // The size filter ran BEFORE the sort, so the highest-scoring file in the
    // repository was discarded without ever competing for a slot — while still
    // counted in filesEnumerated, absent from readFailures, and producing no
    // caveat. In a large repository the implementation is often in the largest
    // file.
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: {
          tree: [
            { type: "blob", path: "src/bitemporal_store.py", size: 260_000 },
            { type: "blob", path: "src/util.py", size: 500 },
          ],
        },
        files: { "src/util.py": "def helper():\n    return 1" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["bitemporal store"], terms: [] });

    expect(r.outcome).toBe("CODE_NOT_VERIFIED");
    expect(r.filesExamined).toEqual(["src/util.py"]);
    // It was counted in the denominator, so it has to be accounted for.
    expect(r.filesEnumerated).toBe(2);
    expect(r.oversizeSkipped.join(" ")).toContain("src/bitemporal_store.py");
    expect(describeInspection(r)).toMatch(/size cap/);
  });

  it("does not caveat an oversized file nothing would have opened anyway", async () => {
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: {
          tree: [
            { type: "blob", path: "vendor/blob.py", size: 300_000 },
            { type: "blob", path: "util.py", size: 500 },
          ],
        },
        files: { "util.py": "def helper():\n    return 1" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["bitemporal store"], terms: [] });
    expect(r.oversizeSkipped).toEqual([]);
    expect(describeInspection(r)).not.toMatch(/size cap/);
  });
});

describe("BENCHMARK_FOUND must cost more than having a package.json", () => {
  it("does not grant BENCHMARK_FOUND to an ordinary TypeScript repository", async () => {
    // CONFIG_HINTS held ".json", EVALUATION_HINTS held "main.", RESULT_HINTS
    // held "log" — so package.json, src/main.ts and src/logger.ts satisfied all
    // three categories, and the top of the artifact ladder was free. "log"
    // matching "logger.ts" is the same substring-not-token defect as "fusion"
    // matching "confusion".
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: {
          tree: [
            { type: "blob", path: "package.json", size: 300 },
            { type: "blob", path: "src/main.ts", size: 300 },
            { type: "blob", path: "src/logger.ts", size: 300 },
            { type: "blob", path: "src/rank.ts", size: 300 },
          ],
        },
        files: {
          "src/main.ts": "export function main() { return 0; }",
          "src/logger.ts": "export const log = console.log;",
          "src/rank.ts": "export function rank(g) {\n  return personalizedPageRank(g);\n}",
        },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.outcome).toBe("CODE_VERIFIED");
    expect(r.artifacts.config).toEqual([]);
    expect(r.artifacts.evaluation).toEqual([]);
    expect(r.artifacts.results).toEqual([]);
    expect(r.depth).toBe("CODE_INSPECTED");
  });

  it("still grants it for real evaluation and result artifacts", async () => {
    // The other half: dropping the bare entries must not make BENCHMARK_FOUND
    // unreachable. configs/default.yaml, eval/run_benchmark.py and
    // results/scores.csv are the shape this depth was written for.
    vi.stubGlobal(
      "fetch",
      mockGithub({
        tree: TREE_WITH_SOURCE,
        files: { "src/retrieval/graph.py": "def f():\n    return personalized_pagerank(graph)" },
      }),
    );

    const r = await inspectRepository("owner/repo", { phrases: ["personalized pagerank"], terms: [] });

    expect(r.artifacts.config).toContain("configs/default.yaml");
    expect(r.artifacts.evaluation).toContain("eval/run_benchmark.py");
    expect(r.artifacts.results).toContain("results/scores.csv");
    expect(r.depth).toBe("BENCHMARK_FOUND");
  });
});
