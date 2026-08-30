import { describe, it, expect, vi, afterEach } from "vitest";
import { alphafoldSearch } from "@/lib/sources/alphafold";

/**
 * AlphaFold DB is addressable only by UniProt accession. A plan query is
 * natural language, so for many queries the adapter found nothing
 * accession-shaped, made NO network call at all, and returned
 * `{documents: [], failures: []}`.
 *
 * literature.ts reads an empty `failures` as a completed provider, so the run
 * recorded "AlphaFold: searched, 0 results" for a query this provider is
 * structurally incapable of searching — an absence of any search recorded as
 * evidence of absence, and the reason nobody ever went looking for the
 * accession that would have made the query answerable.
 */

afterEach(() => vi.unstubAllGlobals());

function entryResponse(acc: string) {
  return {
    ok: true,
    status: 200,
    json: async () => [{ uniprotId: acc, uniprotDescription: `Protein ${acc}`, organismScientificName: "Homo sapiens" }],
    text: async () => "",
  };
}

describe("alphafoldSearch — an unsearchable query is a failure, not an empty result", () => {
  it("records an explicit failure when the query holds no accession, and makes no request", async () => {
    const fetchMock = vi.fn(async () => entryResponse("P04637"));
    vi.stubGlobal("fetch", fetchMock);

    // Every token here is either shorter than six characters or carries
    // punctuation. That matters: the accession filter's fallback branch
    // (/^[A-Z0-9]{6,10}$/) treats ANY six-to-ten-character word as
    // accession-shaped, so "AGENTS" or "RETRIEVAL" would be looked up and
    // 404 — a different (and already-reported) failure path. This case is the
    // one where nothing at all was requested.
    const result = await alphafoldSearch({ query: "how does an agent keep a plan in mind?" });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.documents).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].source).toBe("alphafold.query");
    expect(result.failures[0].message).toContain("accession");
    // The distinction the whole class of defect turns on, stated in the record
    // rather than left for a reader to infer.
    expect(result.failures[0].message).toContain("never searched");
  });

  it("records the truncation when more accessions were named than were looked up", async () => {
    const fetchMock = vi.fn(async (url: string) => entryResponse(url.split("/").pop() ?? ""));
    vi.stubGlobal("fetch", fetchMock);

    // Seven accessions, default limit of 5.
    const result = await alphafoldSearch({
      query: "P04637 P01308 P68871 P69905 P02768 Q9Y6K9 P38398",
    });

    expect(result.documents).toHaveLength(5);
    const truncation = result.failures.find((f) => f.source === "alphafold.truncated");
    expect(truncation).toBeDefined();
    expect(truncation!.message).toContain("7 accessions");
    // Names the ones that were never asked about, so "no AlphaFold entry" and
    // "never requested" stay separable.
    expect(truncation!.message).toContain("Q9Y6K9");
    expect(truncation!.message).toContain("P38398");
  });

  /**
   * [2026-08-30] The mirror image of the defect above, introduced by the fix
   * for a different one. expectOk now throws on every non-2xx, so a 404 — the
   * database answering that it holds no predicted structure for a valid
   * accession — was caught and pushed into `failures`. literature.ts marks a
   * provider failed and reschedules it on any failure entry, so one protein
   * without a model took the whole AlphaFold provider down for the run.
   */
  it("records a 404 as an absence, not as a provider failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const acc = url.split("/").pop() ?? "";
        if (acc === "P01308") return { ok: false, status: 404, json: async () => ({}), text: async () => "not found" };
        return entryResponse(acc);
      }),
    );

    const result = await alphafoldSearch({ query: "P04637, P01308" });

    expect(result.documents).toHaveLength(1);
    expect(result.documents[0].url).toBe("https://alphafold.ebi.ac.uk/entry/P04637");
    // The whole point: a definitive negative answer must not read as an outage.
    expect(result.failures).toEqual([]);
    // But it must still be recorded — "no entry exists" and "never asked" are
    // exactly the two things this module keeps having to keep apart.
    expect(result.notFound).toEqual(["P01308"]);
  });

  it("still records a 403 as a failure — that one really is the provider refusing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}), text: async () => "forbidden" })),
    );

    const result = await alphafoldSearch({ query: "P04637" });

    expect(result.documents).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].source).toBe("alphafold.P04637");
    expect(result.failures[0].message).toContain("403");
    expect(result.notFound).toBeUndefined();
  });

  it("stays failure-free when every named accession was looked up", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => entryResponse(url.split("/").pop() ?? "")),
    );

    const result = await alphafoldSearch({ query: "P04637, P01308" });

    expect(result.documents).toHaveLength(2);
    expect(result.failures).toEqual([]);
    expect(result.documents[0].url).toBe("https://alphafold.ebi.ac.uk/entry/P04637");
  });
});
