import { env } from "@/lib/utils/env";
import { fetchWithRetry } from "./http";
import type { NormalizedDocument, SourceHealth, SourceSearchInput, SourceSearchResult } from "./types";

/**
 * GitHub repository search.
 * Docs: https://docs.github.com/en/rest/search/search#search-repositories
 *
 * Deliberately searches repositories, not GitHub's code-search endpoint
 * (`/search/code`): code search requires an authenticated token even for
 * public repos and has a much tighter rate limit, whereas repository
 * search works unauthenticated (10 req/min) or authenticated (30 req/min)
 * via the same optional-token pattern already used for NCBI/OpenAlex. This
 * is the minimal capability that closes the "ResearchOS has no GitHub/code
 * search at all" gap (see docs/SYSTEM_INTEGRATION_AUDIT_2026-08-25.md).
 *
 * Evidence-class ceiling: a repository existing (and its README, fetched
 * below) is at most REPO_CLAIM evidence -- a repo's own description of
 * itself, not independently verified behavior. Reaching CODE_VERIFIED
 * requires actually reading/tracing the linked source, which is a
 * separate, deliberate step this provider does not attempt.
 */
const SEARCH_BASE = "https://api.github.com/search/repositories";
const REPOS_BASE = "https://api.github.com/repos";

/** Bounds the extra per-result README fetch so one search can't multiply into `limit` more requests against GitHub's tighter unauthenticated rate limit. */
const MAX_README_FETCHES = 5;
const README_CHAR_LIMIT = 6000;

function authHeaders(): Record<string, string> {
  const token = env().GITHUB_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

interface GithubRepoItem {
  full_name?: string;
  html_url?: string;
  description?: string | null;
  stargazers_count?: number;
  language?: string | null;
  topics?: string[];
  pushed_at?: string;
  created_at?: string;
}

export async function githubSearch(input: SourceSearchInput): Promise<SourceSearchResult> {
  const limit = Math.min(input.limit ?? 20, 30);
  const failures: SourceSearchResult["failures"] = [];
  const documents: NormalizedDocument[] = [];

  const params = new URLSearchParams();
  params.set("q", input.query);
  params.set("per_page", String(limit));
  // No `sort`/`order`: omitting them is how GitHub's best-match relevance
  // ranking is requested, and relevance is what this search is for.
  //
  // It used to force sort=stars&order=desc. The retrieval loop often calls
  // with limit=1, so that asked "which is the most-starred repository that
  // matches these words at all", not "which repository best matches them" —
  // and returned a 40k-star general framework instead of the 300-star
  // reference implementation of the mechanism under investigation. GitHub is
  // the only source that can yield CODE_VERIFIED, so the one repository this
  // returns decides whether code evidence is reachable at all; ranking it by
  // popularity meant the run inspected the wrong repository and then recorded
  // that the mechanism could not be found in code.


  try {
    const res = await fetchWithRetry(
      `${SEARCH_BASE}?${params}`,
      { method: "GET", headers: { ...authHeaders(), "X-GitHub-Api-Version": "2022-11-28" } },
      { acceptHeader: "application/vnd.github+json" },
    );
    // GitHub's rate-limit/auth-required responses come back as ordinary
    // non-2xx JSON (often 403, not always 429/5xx), which fetchWithRetry
    // doesn't treat as retryable -- check res.ok explicitly so a
    // rate-limited run reports a diagnosable failure instead of a
    // silent, indistinguishable-from-genuine "0 results".
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      failures.push({ source: "github.search_repositories", message: `HTTP ${res.status}: ${body.slice(0, 200)}` });
      return { documents, failures };
    }
    const json = (await res.json()) as { total_count?: number; items?: GithubRepoItem[] };
    const items = Array.isArray(json.items) ? json.items : [];

    let readmeFetches = 0;
    for (const repo of items) {
      const fullName = typeof repo.full_name === "string" ? repo.full_name : undefined;
      if (!fullName) continue;

      let readme: string | undefined;
      if (readmeFetches < MAX_README_FETCHES) {
        readmeFetches++;
        readme = await fetchReadme(fullName);
      }

      const year =
        typeof repo.pushed_at === "string"
          ? Number(repo.pushed_at.slice(0, 4))
          : typeof repo.created_at === "string"
            ? Number(repo.created_at.slice(0, 4))
            : undefined;

      documents.push({
        sourceType: "github",
        title: fullName,
        abstract: readme ?? repo.description ?? undefined,
        url: repo.html_url,
        year: Number.isFinite(year) ? year : undefined,
        raw: {
          full_name: repo.full_name,
          description: repo.description,
          stargazers_count: repo.stargazers_count,
          language: repo.language,
          topics: repo.topics,
          pushed_at: repo.pushed_at,
          evidence_ceiling: "REPO_CLAIM",
        },
      });
    }
    return { documents, failures, totalFound: json.total_count ?? items.length };
  } catch (err) {
    failures.push({
      source: "github.search_repositories",
      message: err instanceof Error ? err.message : String(err),
    });
    return { documents, failures };
  }
}

/** Best-effort: a missing/unreadable README should never fail the whole search. */
async function fetchReadme(fullName: string): Promise<string | undefined> {
  try {
    const res = await fetchWithRetry(
      `${REPOS_BASE}/${fullName}/readme`,
      { method: "GET", headers: { ...authHeaders(), "X-GitHub-Api-Version": "2022-11-28" } },
      { acceptHeader: "application/vnd.github+json", maxAttempts: 1 },
    );
    if (!res.ok) return undefined;
    const json = (await res.json()) as { content?: string; encoding?: string };
    if (json.encoding !== "base64" || typeof json.content !== "string") return undefined;
    const text = Buffer.from(json.content, "base64").toString("utf-8");
    return text.slice(0, README_CHAR_LIMIT);
  } catch {
    return undefined;
  }
}

export async function githubHealth(): Promise<SourceHealth> {
  const t0 = Date.now();
  try {
    const res = await fetchWithRetry(
      `${SEARCH_BASE}?q=test&per_page=1`,
      { method: "GET", headers: { ...authHeaders(), "X-GitHub-Api-Version": "2022-11-28" } },
      { acceptHeader: "application/vnd.github+json" },
    );
    return { ok: res.ok, message: res.ok ? "ok" : `HTTP ${res.status}`, latencyMs: Date.now() - t0 };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - t0 };
  }
}
