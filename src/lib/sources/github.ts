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

/**
 * Words that must never reach a repository search.
 *
 * The first group is this system's own evidence vocabulary. Run cmtgqmr6u
 * (V19) sent GitHub `"code-verified implementations of bitemporal memory
 * extraction with epoch-day normalization"` and
 * `"external benchmark results for assistant-turn role-preserving retrieval"`.
 * "code-verified" and "external benchmark" are our internal names for evidence
 * classes; nobody writes them in a repository description, so including them
 * guarantees zero matches. Asking a code host to find code that has already
 * been verified is asking it for the answer rather than the material.
 *
 * The second group is research prose — the connective tissue of a sentence,
 * which a keyword index scores as noise at best.
 */
const NON_SEARCH_WORDS = new Set([
  // our own evidence vocabulary
  "code", "verified", "codeverified", "external", "externally", "measured",
  "measurable", "benchmark", "benchmarks", "benchmarked", "evaluation",
  "evaluations", "evaluated", "ablation", "ablations", "evidence", "claim",
  "claims", "verification", "reproduced", "artifact", "artifacts",
  // research prose
  "existing", "implementation", "implementations", "implementing", "system",
  "systems", "approach", "approaches", "method", "methods", "technique",
  "techniques", "results", "outcome", "outcomes", "compared", "comparison",
  "repository", "repositories", "repo", "repos", "library", "libraries",
  "project", "projects", "source", "sourcecode", "framework", "tool", "tools",
  "showing", "shows", "that", "which", "with", "without", "from", "into",
  "over", "under", "across", "between", "through", "using", "used", "based",
  "handles", "handling", "crossing", "and", "the", "for", "are", "was", "were",
  "can", "does", "how", "why", "what", "when", "any", "all", "its", "their",
]);

/**
 * Turns a natural-language research query into something a repository index
 * can actually match.
 *
 * GitHub's search matches repository names, descriptions and topics. It does
 * not do semantic search over prose, so a twelve-word sentence returns
 * nothing — and that nothing is then read as "no such code exists". Of the
 * twenty github queries run cmtgqmr6u issued, nineteen returned zero results
 * and the only one that returned anything was the shortest:
 * `"existing LLM agent memory systems code"`. The run required CODE_VERIFIED
 * evidence, ended with ONE repository out of sixteen sources, and reported no
 * candidate found for all three targets.
 *
 * Keeps the distinctive terms in their original order and caps the count:
 * GitHub ANDs the terms, so every extra word is another chance to match
 * nothing. Short queries under-constrain, which is the right direction here —
 * the inspection stage is what filters, and it cannot filter what was never
 * retrieved.
 */
export function toRepoSearchQuery(prose: string, maxTerms = 3): string {
  // THREE terms, measured against the live API rather than chosen.
  //
  //   "entity-community graph anchor selection"  (4) -> 0 results
  //   "graph anchor selection"                   (3) -> 2 results
  //   "graph anchor"                             (2) -> 5 results
  //   "bitemporal knowledge graph"               (3) -> 5 results
  //   "reciprocal rank fusion"                   (3) -> 5 results
  //
  // GitHub ANDs the terms, so each additional one multiplies the chance of
  // matching no description at all. A first attempt at this fix capped at five
  // and changed nothing: all six of the failed run's queries still returned
  // zero. The cap was the whole point and it was set by guesswork.
  //
  // Hyphens are split, not preserved. "code-verified" survived the filter as a
  // single token because the split was on whitespace only, so the very jargon
  // this function exists to remove went straight through into the query.
  const words = prose
    .toLowerCase()
    .replace(/[^a-z0-9+#.\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);

  const kept: string[] = [];
  const seen = new Set<string>();
  for (const w of words) {
    const bare = w.replace(/^[-.]+|[-.]+$/g, "");
    if (bare.length < 3 || NON_SEARCH_WORDS.has(bare) || seen.has(bare)) continue;
    seen.add(bare);
    kept.push(bare);
    if (kept.length >= maxTerms) break;
  }

  // Every word was filtered out. Returning "" would search for everything, so
  // fall back to the original: a bad query that finds nothing is better than
  // an empty one that finds anything.
  return kept.length === 0 ? prose.trim() : kept.join(" ");
}

export async function githubSearch(input: SourceSearchInput): Promise<SourceSearchResult> {
  const limit = Math.min(input.limit ?? 20, 30);
  const failures: SourceSearchResult["failures"] = [];
  const documents: NormalizedDocument[] = [];

  const params = new URLSearchParams();
  params.set("q", toRepoSearchQuery(input.query));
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
