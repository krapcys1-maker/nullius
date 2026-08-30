import { describe, it, expect, vi, afterEach } from "vitest";
import { pubmedSearch } from "@/lib/sources/pubmed";

/**
 * NCBI E-utilities report their own failures inside an HTTP 200 body:
 *
 *     {"esearchresult":{"ERROR":"Search Backend failed: ..."}}
 *
 * No status check can see that. `idlist` is then absent, `pmids` is empty, and
 * the adapter returned `{documents: [], failures: []}` — byte-for-byte the
 * shape of a genuine "this query has no hits". literature.ts reads an empty
 * `failures` as a completed provider, so one backend error was recorded as
 * PubMed having been searched and having found nothing.
 *
 * This is the same conflation fetchWithRetry's expectOk default exists to
 * prevent, arriving one layer further in — inside a 200.
 */

afterEach(() => vi.unstubAllGlobals());

function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
}

function textResponse(text: string, status = 200) {
  return { ok: status < 400, status, json: async () => ({}), text: async () => text };
}

/** Dispatches by E-utility, matching how pubmedSearch actually calls fetch. */
function mockEutils(opts: { esearch: unknown; esummary?: unknown; efetch?: string }) {
  return vi.fn(async (url: string) => {
    if (url.includes("/esearch.fcgi")) return opts.esearch;
    if (url.includes("/esummary.fcgi")) return jsonResponse(opts.esummary ?? { result: {} });
    if (url.includes("/efetch.fcgi")) return textResponse(opts.efetch ?? "");
    return jsonResponse({}, 404);
  });
}

describe("pubmedSearch — an NCBI error inside a 200 is a failure, not an empty result", () => {
  it("reports esearchresult.ERROR as a failure instead of zero documents and zero failures", async () => {
    vi.stubGlobal(
      "fetch",
      mockEutils({
        esearch: jsonResponse({
          esearchresult: { ERROR: "Search Backend failed: Exception:'timed out'" },
        }),
      }),
    );

    const result = await pubmedSearch({ query: "agent memory consolidation" });

    expect(result.documents).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].source).toBe("pubmed.esearch");
    expect(result.failures[0].message).toContain("Search Backend failed");
  });

  it("reports a top-level error field the same way", async () => {
    vi.stubGlobal(
      "fetch",
      mockEutils({ esearch: jsonResponse({ error: "API key invalid" }) }),
    );

    const result = await pubmedSearch({ query: "q" });

    expect(result.documents).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].message).toContain("API key invalid");
  });

  it("does not fetch summaries or abstracts once esearch has reported an error", async () => {
    const fetchMock = mockEutils({ esearch: jsonResponse({ esearchresult: { ERROR: "boom" } }) });
    vi.stubGlobal("fetch", fetchMock);

    await pubmedSearch({ query: "q" });

    const urls = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(urls.some((u) => u.includes("esearch.fcgi"))).toBe(true);
    expect(urls.some((u) => u.includes("esummary.fcgi"))).toBe(false);
    expect(urls.some((u) => u.includes("efetch.fcgi"))).toBe(false);
  });

  it("still reports a genuinely empty result set as a clean, failure-free search", async () => {
    // The mirror-image lie is just as bad: a query with no hits must not be
    // dressed up as a provider failure, or every honest zero becomes noise.
    vi.stubGlobal(
      "fetch",
      mockEutils({ esearch: jsonResponse({ esearchresult: { count: "0", idlist: [] } }) }),
    );

    const result = await pubmedSearch({ query: "a query with no hits" });

    expect(result.documents).toEqual([]);
    expect(result.failures).toEqual([]);
  });

  it("still parses a normal successful response", async () => {
    vi.stubGlobal(
      "fetch",
      mockEutils({
        esearch: jsonResponse({ esearchresult: { idlist: ["12345"] } }),
        esummary: {
          result: {
            "12345": {
              title: "A paper about memory.",
              authors: [{ name: "Doe J" }],
              pubdate: "2024 Mar 12",
              articleids: [{ idtype: "doi", value: "10.1000/xyz" }],
            },
          },
        },
        efetch:
          "<PubmedArticle><PMID>12345</PMID><AbstractText>We show that memory helps.</AbstractText></PubmedArticle>",
      }),
    );

    const result = await pubmedSearch({ query: "memory" });

    expect(result.failures).toEqual([]);
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0].pmid).toBe("12345");
    expect(result.documents[0].title).toBe("A paper about memory");
    expect(result.documents[0].year).toBe(2024);
    expect(result.documents[0].doi).toBe("10.1000/xyz");
    expect(result.documents[0].abstract).toContain("memory helps");
  });
});
