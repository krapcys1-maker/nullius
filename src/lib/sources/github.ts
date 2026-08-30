import { env } from "@/lib/utils/env";
import { fetchWithRetry, httpErrorStatus } from "./http";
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
    // non-2xx JSON (often 403, not always 429/5xx), and they must reach
    // `failures` rather than becoming a silent, indistinguishable-from-genuine
    // "0 results".
    //
    // That check used to live here as `if (!res.ok)`. fetchWithRetry's expectOk
    // now defaults to true and throws on any non-2xx, so the branch was
    // unreachable — a local status check that had not run since expectOk
    // landed, and reading it suggested the status was still handled here. The
    // catch below records the identical information (the thrown message is
    // "HTTP 403 from <url>: API rate limit exceeded").
    const json = (await res.json()) as { total_count?: number; items?: GithubRepoItem[] };
    const items = Array.isArray(json.items) ? json.items : [];

    let readmeFetches = 0;
    for (const repo of items) {
      const fullName = typeof repo.full_name === "string" ? repo.full_name : undefined;
      if (!fullName) continue;

      let readme: string | undefined;
      if (readmeFetches < MAX_README_FETCHES) {
        readmeFetches++;
        const attempt = await fetchReadme(fullName);
        readme = attempt.text;
        // The README fetch was the one place a provider-level failure could
        // happen where nothing could see it: with an expired token the search
        // endpoint still answers 200 while every README fetch 401s, and the run
        // recorded `completed: true, documentsFound: 10` believing it had read
        // ten READMEs. handledFailure cannot help — it only ever sees what
        // reaches `failures`, and nothing was ever put there.
        if (attempt.failure) {
          failures.push({ source: `github.readme.${fullName}`, message: attempt.failure });
        }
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

/**
 * Fetches one README. A missing README must not fail the whole search — but an
 * *unreadable* one must not be indistinguishable from a missing one either.
 *
 * This used to `catch { return undefined }` and report nothing, so every
 * possible failure — 401 on an expired token, 403 on the rate limit, a network
 * drop — arrived at the caller as "this repo has no README", the document was
 * built from the short description instead, and the run recorded a completed
 * search over READMEs it never read.
 *
 * A 404 is the exception, and deliberately so: it is GitHub answering that the
 * repository has no README, which is a fact, not an outage. literature.ts marks
 * a provider `failed` if it produces even one failure entry, so reporting the
 * ordinary no-README case would take the whole GitHub provider down for the run
 * — exactly the conflation this change exists to remove, facing the other way.
 */
async function fetchReadme(fullName: string): Promise<{ text?: string; failure?: string }> {
  try {
    const res = await fetchWithRetry(
      `${REPOS_BASE}/${fullName}/readme`,
      { method: "GET", headers: { ...authHeaders(), "X-GitHub-Api-Version": "2022-11-28" } },
      { acceptHeader: "application/vnd.github+json", maxAttempts: 1 },
    );
    // No `if (!res.ok)` here: expectOk defaults to true, so a non-2xx has
    // already been thrown and is handled in the catch below. See #9.
    const json = (await res.json()) as { content?: string; encoding?: string };
    if (json.encoding !== "base64" || typeof json.content !== "string") {
      return { failure: `README for ${fullName}: unreadable payload (encoding ${String(json.encoding)})` };
    }
    const text = Buffer.from(json.content, "base64").toString("utf-8");
    return { text: text.slice(0, README_CHAR_LIMIT) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (httpErrorStatus(err) === 404) return {};
    return { failure: `README for ${fullName}: ${message}` };
  }
}

export async function githubHealth(): Promise<SourceHealth> {
  const t0 = Date.now();
  try {
    const res = await fetchWithRetry(
      `${SEARCH_BASE}?q=test&per_page=1`,
      { method: "GET", headers: { ...authHeaders(), "X-GitHub-Api-Version": "2022-11-28" } },
      // expectOk: false is what makes the res.ok check below a real check. This
      // was the last health() probe still on the throwing default — the other
      // six all opt out — so its status branch was unreachable and every non-2xx
      // reached the caller as a thrown error string instead of a reachability
      // report. Same dead-branch class as the two removed above; opting out is
      // the fix here because this probe genuinely inspects status and never
      // consumes a body.
      { acceptHeader: "application/vnd.github+json", expectOk: false },
    );
    return { ok: res.ok, message: res.ok ? "ok" : `HTTP ${res.status}`, latencyMs: Date.now() - t0 };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - t0 };
  }
}
