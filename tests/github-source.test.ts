import { describe, it, expect, vi, afterEach, afterAll } from "vitest";
import { SOURCE_REGISTRY, DEFAULT_SOURCE_CONFIG, ALL_SOURCE_IDS } from "@/lib/sources";
import { LIT_SOURCES } from "@/lib/agents/scientist/literature";
import { githubSearch as githubSearchDirect, githubHealth as githubHealthDirect } from "@/lib/sources/github";

const ORIGINAL_ENV = { ...process.env };

afterAll(() => {
  process.env = { ...ORIGINAL_ENV };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * env() (src/lib/utils/env.ts) is a lazy singleton cached for the lifetime of
 * the module instance — same gotcha documented in
 * model-router-provider-selection.test.ts, including the Prisma Client
 * auto-load-.env-at-import-time side effect that can silently repopulate a
 * deleted key. Mirrors that file's applyEnv-before-and-after-import pattern.
 */
function applyEnv(overrides: Record<string, string | undefined>) {
  delete process.env.GITHUB_TOKEN;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function freshGithubSource(envOverrides: Record<string, string | undefined> = {}) {
  applyEnv(envOverrides);
  vi.resetModules();
  const mod = await import("@/lib/sources/github");
  applyEnv(envOverrides);
  return mod;
}

function repoItem(overrides: Record<string, unknown> = {}) {
  return {
    full_name: "octocat/example",
    html_url: "https://github.com/octocat/example",
    description: "An example repo",
    stargazers_count: 42,
    language: "Python",
    topics: ["memory", "agents"],
    pushed_at: "2026-01-15T00:00:00Z",
    created_at: "2025-06-01T00:00:00Z",
    ...overrides,
  };
}

function searchResponse(items: unknown[], total?: number) {
  return { ok: true, status: 200, json: async () => ({ total_count: total ?? items.length, items }), text: async () => "" };
}

function readmeResponse(text: string) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ content: Buffer.from(text, "utf-8").toString("base64"), encoding: "base64" }),
    text: async () => "",
  };
}

/** Dispatches by URL: search endpoint vs. repo README endpoint, matching how githubSearch actually calls fetch. */
function mockFetchDispatch(opts: {
  search: unknown;
  readme?: (fullName: string) => unknown;
}) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.includes("/search/repositories")) return opts.search;
    const readmeMatch = url.match(/\/repos\/([^/]+\/[^/]+)\/readme/);
    if (readmeMatch && opts.readme) return opts.readme(readmeMatch[1]);
    return { ok: false, status: 404, json: async () => ({}), text: async () => "not found" };
  });
}

describe("githubSearch", () => {
  it("builds the search request with the query, per_page, and required GitHub headers", async () => {
    const fetchMock = mockFetchDispatch({ search: searchResponse([]) });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    await githubSearch({ query: "multi-anchor retrieval agent memory", limit: 7 });

    expect(fetchMock).toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe("https://api.github.com/search/repositories");
    // The query reaches GitHub REWRITTEN, not verbatim.
    //
    // Run cmtgqmr6u sent this API English sentences and nineteen of its twenty
    // repository searches returned zero results. GitHub matches names,
    // descriptions and topics and ANDs the terms, so prose cannot match and
    // its emptiness was read as "no such code exists". toRepoSearchQuery
    // splits hyphens, drops our own evidence vocabulary, and caps at three
    // terms — a cap measured against the live API, where four terms returned
    // 0 and three returned 2.
    expect(parsed.searchParams.get("q")).toBe("multi anchor retrieval");
    expect(parsed.searchParams.get("per_page")).toBe("7");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
    expect(headers.Authorization).toBeUndefined();
  });

  /**
   * [2026-08-30] The search forced sort=stars&order=desc. The retrieval loop
   * frequently calls with limit=1, so that asked GitHub for the most-starred
   * repository matching the words at all — a 40k-star general framework —
   * rather than the best match, which is typically the small reference
   * implementation of the mechanism under investigation. GitHub is the only
   * source that can produce CODE_VERIFIED evidence, so the repository this
   * returns decides whether code evidence is reachable; the run then recorded
   * "no implementation found" for a repository nobody had ranked as relevant.
   *
   * Omitting both parameters IS the request for best-match relevance; there is
   * no sort=relevance value to send.
   */
  it("does not force a popularity sort, leaving GitHub's best-match relevance in charge", async () => {
    const fetchMock = mockFetchDispatch({ search: searchResponse([]) });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    await githubSearch({ query: "personalized conversational agent memory", limit: 1 });

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.searchParams.get("sort")).toBeNull();
    expect(parsed.searchParams.get("order")).toBeNull();
    // Rewritten to three terms, same reason as above. The subject of this
    // test is the absence of sort/order, which is unaffected.
    expect(parsed.searchParams.get("q")).toBe("personalized conversational agent");
  });

  it("sends an Authorization header when GITHUB_TOKEN is configured, omits it otherwise", async () => {
    const fetchMock = mockFetchDispatch({ search: searchResponse([]) });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: "ghp_testtoken123" });

    await githubSearch({ query: "q" });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer ghp_testtoken123");
  });

  it("parses a successful response into NormalizedDocuments with sourceType github and a REPO_CLAIM evidence ceiling", async () => {
    const fetchMock = mockFetchDispatch({
      search: searchResponse([repoItem()]),
      readme: () => readmeResponse("# Example\n\nThis repo implements multi-anchor retrieval."),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    const result = await githubSearch({ query: "q" });

    expect(result.failures).toEqual([]);
    expect(result.documents).toHaveLength(1);
    const doc = result.documents[0];
    expect(doc.sourceType).toBe("github");
    expect(doc.title).toBe("octocat/example");
    expect(doc.url).toBe("https://github.com/octocat/example");
    expect(doc.year).toBe(2026);
    expect(doc.abstract).toContain("multi-anchor retrieval");
    expect(doc.raw.evidence_ceiling).toBe("REPO_CLAIM");
  });

  it("falls back to the repo description when the README fetch fails", async () => {
    const fetchMock = mockFetchDispatch({
      search: searchResponse([repoItem({ description: "Fallback description" })]),
      readme: () => ({ ok: false, status: 404, json: async () => ({}), text: async () => "not found" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    const result = await githubSearch({ query: "q" });

    expect(result.documents[0].abstract).toBe("Fallback description");
  });

  /**
   * [2026-08-30] fetchReadme caught everything and returned undefined, so a
   * failed README read was indistinguishable from a repository that has none.
   * With an expired token the search endpoint still answers 200 while every
   * README fetch 401s: the run recorded `completed: true, documentsFound: 10`
   * believing it had read ten READMEs, and handledFailure could not see it
   * because nothing was ever put in `failures`.
   */
  it("reports a 401 on the README fetch instead of silently falling back to the description", async () => {
    const fetchMock = mockFetchDispatch({
      search: searchResponse([repoItem({ description: "Fallback description" })]),
      readme: () => ({ ok: false, status: 401, json: async () => ({}), text: async () => "Bad credentials" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: "ghp_expired" });

    const result = await githubSearch({ query: "q" });

    // The document is still produced — a bad README must not lose the repo.
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0].abstract).toBe("Fallback description");
    // But the run must be able to tell that no README was actually read.
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].source).toContain("readme");
    expect(result.failures[0].message).toContain("401");
    expect(result.failures[0].message).toContain("octocat/example");
  });

  it("does not report a 404 README — that is a repo without one, not a failure", async () => {
    // literature.ts marks a provider failed, and reschedules it, on any single
    // failure entry. Reporting the ordinary no-README case would take the whole
    // GitHub provider down for the run: the same conflation, facing the other
    // way.
    const fetchMock = mockFetchDispatch({
      search: searchResponse([repoItem({ description: "Fallback description" })]),
      readme: () => ({ ok: false, status: 404, json: async () => ({}), text: async () => "Not Found" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    const result = await githubSearch({ query: "q" });

    expect(result.documents[0].abstract).toBe("Fallback description");
    expect(result.failures).toEqual([]);
  });

  it("caps README fetches even when more results are returned", async () => {
    const items = Array.from({ length: 8 }, (_, i) => repoItem({ full_name: `octocat/repo-${i}` }));
    let readmeCalls = 0;
    const fetchMock = mockFetchDispatch({
      search: searchResponse(items),
      readme: () => {
        readmeCalls++;
        return readmeResponse("content");
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    const result = await githubSearch({ query: "q", limit: 8 });

    expect(result.documents).toHaveLength(8);
    expect(readmeCalls).toBe(5); // MAX_README_FETCHES
  });

  it("reports a non-ok search response as a failure instead of silently returning zero results", async () => {
    const fetchMock = mockFetchDispatch({
      search: { ok: false, status: 403, json: async () => ({}), text: async () => "API rate limit exceeded" },
    });
    vi.stubGlobal("fetch", fetchMock);
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    const result = await githubSearch({ query: "q" });

    expect(result.documents).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].message).toContain("403");
    expect(result.failures[0].message).toContain("rate limit");
  });

  it("does not throw when fetch itself rejects (network error)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const { githubSearch } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    const result = await githubSearch({ query: "q" });

    expect(result.documents).toEqual([]);
    expect(result.failures[0].message).toContain("network down");
  });
});

describe("githubHealth", () => {
  it("reports ok on a successful response", async () => {
    vi.stubGlobal("fetch", mockFetchDispatch({ search: searchResponse([]) }));
    const { githubHealth } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    const health = await githubHealth();
    expect(health.ok).toBe(true);
  });

  it("reports not-ok with the status on a failing response", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetchDispatch({ search: { ok: false, status: 403, json: async () => ({}), text: async () => "" } }),
    );
    const { githubHealth } = await freshGithubSource({ GITHUB_TOKEN: undefined });

    const health = await githubHealth();
    expect(health.ok).toBe(false);
    expect(health.message).toContain("403");
    // Exactly the probe's own status line, not fetchWithRetry's thrown message.
    // githubHealth was the last health() probe still on the throwing expectOk
    // default, so its `res.ok ? ... : ...` branch could never run and a 403 was
    // reported as an exception rather than as reachability.
    expect(health.message).toBe("HTTP 403");
  });
});

describe("github source wiring", () => {
  it("is registered in SOURCE_REGISTRY and ALL_SOURCE_IDS", () => {
    expect(ALL_SOURCE_IDS).toContain("github");
    expect(SOURCE_REGISTRY.github.search).toBe(githubSearchDirect);
    expect(SOURCE_REGISTRY.github.health).toBe(githubHealthDirect);
  });

  it("is disabled by default, unlike pubmed/openalex/crossref", () => {
    expect(DEFAULT_SOURCE_CONFIG.github.enabled).toBe(false);
    expect(DEFAULT_SOURCE_CONFIG.pubmed.enabled).toBe(true);
    expect(DEFAULT_SOURCE_CONFIG.openalex.enabled).toBe(true);
    expect(DEFAULT_SOURCE_CONFIG.crossref.enabled).toBe(true);
  });

  it("is included in LiteratureRetrievalAgent's source list, alongside the pre-existing ones", () => {
    expect(LIT_SOURCES).toContain("github");
    expect(LIT_SOURCES).toContain("pubmed");
    expect(LIT_SOURCES).toContain("openalex");
    expect(LIT_SOURCES).toContain("crossref");
  });
});
