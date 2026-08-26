import { env } from "@/lib/utils/env";
import { fetchWithRetry } from "./http";
import type { ArtifactDepth } from "@/lib/agents/core/source-coverage";

/**
 * Code inspection: repository -> concrete file -> concrete symbol.
 *
 * Until this existed, CODE_VERIFIED was a class ResearchOS could name but
 * never earn: the GitHub provider retrieves a README, which is the repository
 * describing itself (REPO_CLAIM). Candidate BRIDGE was held back precisely
 * here — strong mechanistic fit, no locatable implementation, so no honest way
 * to claim its code does what its title says.
 *
 * The core is deliberately deterministic. A match is not a model's opinion
 * that code implements a mechanism; it is a file path, a line number, and the
 * surrounding source. That is checkable by a human and cannot be hallucinated.
 *
 * The single most important distinction here: failing to find an
 * implementation yields CODE_NOT_VERIFIED, never NO_CODE_EXISTS. We searched a
 * bounded set of files for a bounded set of terms in one repository. Absence
 * of a match is a fact about our search, not about the world.
 */

const REPOS_BASE = "https://api.github.com/repos";

/** Bounds against GitHub's rate limit (10 req/min unauthenticated). */
import { type MechanismVocabulary, isMechanisticPhrase } from "@/lib/agents/core/mechanism-terms";

const MAX_FILES_EXAMINED = 12;
const MAX_FILE_BYTES = 200_000;
const SNIPPET_CONTEXT_LINES = 3;

function authHeaders(): Record<string, string> {
  const token = env().GITHUB_TOKEN;
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), "X-GitHub-Api-Version": "2022-11-28" };
}

const SOURCE_EXTENSIONS = [
  ".py", ".ts", ".tsx", ".js", ".jsx", ".java", ".go", ".rs", ".cpp", ".cc", ".c", ".h", ".hpp",
  ".rb", ".scala", ".kt", ".jl", ".m", ".mm", ".cs", ".swift",
];

/** Files that evidence an experiment was actually run, not merely described. */
const EVALUATION_HINTS = ["eval", "benchmark", "experiment", "test_", "run_", "reproduce", "main."];
const CONFIG_HINTS = ["config", "conf/", ".yaml", ".yml", ".toml", ".json", "hparam", "settings"];
const RESULT_HINTS = ["result", "output", "score", "metric", "log", ".csv", ".tsv", "leaderboard"];

export type CodeInspectionOutcome =
  /** A concrete file and symbol implementing the mechanism was located and read. */
  | "CODE_VERIFIED"
  /**
   * We looked and did not find it. NOT a claim that no implementation exists:
   * we examined a bounded file set for a bounded term set in one repository.
   */
  | "CODE_NOT_VERIFIED"
  /** We could not look at all (rate limit, network, private/missing repo). */
  | "INSPECTION_FAILED";

export interface CodeMatch {
  file: string;
  line: number;
  /** Enclosing definition, when one is recognisable above the match. */
  symbol: string | null;
  matchedTerm: string;
  snippet: string;
  /** The matched line alone — lets a reader see whether it is code or prose. */
  snippetLine: string;
  /**
   * Set only when this match is prose (comment or docstring) and the same file
   * also contains a real code line using a distinctive word of the matched
   * term. That code line is the implementation site the prose is talking
   * about, and it — not the prose — is what a verdict should cite.
   *
   * Null on a prose match means the file names the mechanism and never uses it:
   * the repository describing itself, which is REPO_CLAIM, not CODE_VERIFIED.
   */
  corroboratingCode?: { line: number; text: string } | null;
}

/** Words specific enough that seeing one in code corroborates a prose mention. */
function distinctiveWords(term: string): string[] {
  return term
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 5 && !["based", "using", "which", "these", "there", "their"].includes(w));
}

/**
 * Looks for a non-comment line in the same file that uses a distinctive word of
 * `term`. A docstring saying "- Personalized PageRank based re-ranking" is a
 * claim; the same file calling `personalized_pagerank(...)` is the thing the
 * claim is about.
 */
function findCorroboratingCode(lines: string[], term: string, skipIndex: number): { line: number; text: string } | null {
  const words = distinctiveWords(term);
  if (words.length === 0) return null;
  for (let i = 0; i < lines.length; i++) {
    if (i === skipIndex) continue;
    const line = lines[i];
    if (looksLikeComment(line)) continue;
    const lower = line.toLowerCase();
    if (words.some((w) => lower.includes(w))) return { line: i + 1, text: line.slice(0, 200) };
  }
  return null;
}

/**
 * How much evidential weight one match carries. Used only to decide which
 * match a verdict cites; every match is still recorded.
 */
function matchStrength(m: CodeMatch): number {
  let s = 0;
  if (!looksLikeComment(m.snippetLine)) s += 4; // real code beats prose
  if (m.symbol) s += 2; // inside a named definition beats a bare line
  return s;
}

export interface CodeInspectionResult {
  repo: string;
  outcome: CodeInspectionOutcome;
  /** Total source files in the tree — the population we sampled from. */
  filesEnumerated: number;
  /** Files whose contents were actually fetched and read. */
  filesExamined: string[];
  matches: CodeMatch[];
  /** Artifacts that raise the ceiling from CODE_VERIFIED to REPO_ARTIFACT_VERIFIED. */
  artifacts: { config: string[]; evaluation: string[]; results: string[] };
  depth: ArtifactDepth;
  /** Set when outcome is INSPECTION_FAILED — never conflated with "not found". */
  failureReason?: string;
  /** Exactly what was searched, so the negative result is interpretable. */
  searchedTerms: string[];
  /**
   * Why this outcome was reached, in words a human can check against the
   * matches. An evidence class that cannot say why it was granted is not
   * auditable, so this is required rather than optional.
   */
  verdictReason?: string;
}

interface TreeEntry {
  path?: string;
  type?: string;
  size?: number;
}

async function ghJson<T>(url: string): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const res = await fetchWithRetry(url, { method: "GET", headers: authHeaders() }, {
      acceptHeader: "application/vnd.github+json",
      maxAttempts: 2,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, error: `HTTP ${res.status}: ${body.slice(0, 160)}` };
    }
    return { ok: true, data: (await res.json()) as T };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Recognises the definition a matched line sits inside, scanning upward. */
function findEnclosingSymbol(lines: string[], matchIndex: number): string | null {
  const patterns = [
    /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/,
    /^\s*class\s+([A-Za-z_][\w]*)/,
    /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/,
    /^\s*(?:pub\s+)?fn\s+([A-Za-z_][\w]*)/,
    /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/,
  ];
  for (let i = matchIndex; i >= 0 && i > matchIndex - 200; i--) {
    for (const p of patterns) {
      const m = lines[i].match(p);
      if (m) return m[1];
    }
  }
  return null;
}

/**
 * Normalises a mechanism term into the shapes source code actually uses:
 * "personalized pagerank" also matches `personalized_pagerank`,
 * `personalizedPageRank` and `personalizedpagerank`.
 */
function termVariants(term: string): string[] {
  const words = term.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length === 0) return [];
  const joined = words.join("");
  const snake = words.join("_");
  const camel = words[0] + words.slice(1).map((w) => w[0].toUpperCase() + w.slice(1)).join("");
  return [...new Set([term.toLowerCase(), joined, snake, camel.toLowerCase()])];
}

/**
 * Whole-token containment, not substring. `lower.includes("fusion")` matched
 * the word "confusion" in APPNP's sparsegraph.py during the post-V3
 * archaeology, and would have been offered as mechanism evidence.
 */
function containsTerm(haystack: string, needle: string): boolean {
  const isWordChar = (ch: string) => ch !== "" && /[a-z0-9]/.test(ch);
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i < 0) return false;
    const before = i === 0 ? "" : haystack[i - 1];
    const after = i + needle.length >= haystack.length ? "" : haystack[i + needle.length];
    if (!isWordChar(before) && !isWordChar(after)) return true;
    from = i + 1;
  }
}

/**
 * A line that only *mentions* the mechanism in prose is weaker evidence than
 * one that implements it. Post-V3 archaeology justified HippoRAG's verdict
 * with `- Personalized PageRank based re-ranking` — a docstring bullet on
 * line 700 — while `run_ppr` calling `graph.personalized_pagerank(...)` sat
 * at line 2191 in the same match list.
 */
function looksLikeComment(line: string): boolean {
  const t = line.trim();
  return (
    t.startsWith("#") || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") ||
    t.startsWith('"""') || t.startsWith("'''") || t.startsWith("- ") || t.startsWith("<!--")
  );
}

function scoreFilePath(path: string, terms: string[]): number {
  const lower = path.toLowerCase();
  let score = 0;
  for (const t of terms) for (const v of termVariants(t)) if (containsTerm(lower, v)) score += 10;
  // Prefer library code over tests/examples when ranking what to open first.
  if (/(^|\/)(src|lib|core)\//.test(lower)) score += 3;
  // Examples, scaffolding and marketing pages are penalised hard, not gently.
  // Post-V3 archaeology opened 12/12 LangGraph files under libs/cli/*-example
  // and never reached libs/checkpoint, then reported CODE_NOT_VERIFIED — a
  // conclusion about our own file selection, not about the repository. The
  // same weakness surfaced a landing-page React demo as bitemporal evidence.
  if (/(^|\/)(examples?|samples?|demo|docs?|website|landing|scaffold)(\/|$)/.test(lower)) score -= 25;
  if (/(test|spec|fixture|mock)/.test(lower)) score -= 8;
  if (/-(example|demo|landing)|\.(stories|demo)\./.test(lower)) score -= 15;
  return score;
}

/**
 * Inspects one repository for concrete evidence that `mechanismTerms` are
 * implemented, by reading real files.
 *
 * `repo` is "owner/name".
 */
export async function inspectRepository(
  repo: string,
  vocabulary: MechanismVocabulary,
): Promise<CodeInspectionResult> {
  // Phrases are strong evidence, single words are weak. Both are searched, but
  // only the phrase/distinct-word rule below decides CODE_VERIFIED.
  const phrases = vocabulary.phrases.filter((t) => t.trim().length > 0);
  const singles = vocabulary.terms.filter((t) => t.trim().length > 0);
  const searchedTerms = [...phrases, ...singles];
  const base: CodeInspectionResult = {
    repo,
    outcome: "CODE_NOT_VERIFIED",
    filesEnumerated: 0,
    filesExamined: [],
    matches: [],
    artifacts: { config: [], evaluation: [], results: [] },
    depth: "REPO_FOUND",
    searchedTerms,
  };
  if (searchedTerms.length === 0) {
    return { ...base, outcome: "INSPECTION_FAILED", failureReason: "no mechanism terms supplied to search for" };
  }

  const meta = await ghJson<{ default_branch?: string }>(`${REPOS_BASE}/${repo}`);
  if (!meta.ok) return { ...base, outcome: "INSPECTION_FAILED", failureReason: `repo metadata: ${meta.error}` };
  const branch = meta.data.default_branch ?? "main";

  const tree = await ghJson<{ tree?: TreeEntry[]; truncated?: boolean }>(
    `${REPOS_BASE}/${repo}/git/trees/${branch}?recursive=1`,
  );
  if (!tree.ok) return { ...base, outcome: "INSPECTION_FAILED", failureReason: `file tree: ${tree.error}` };

  const all = (tree.data.tree ?? []).filter((e) => e.type === "blob" && typeof e.path === "string");
  const sourceFiles = all.filter((e) => SOURCE_EXTENSIONS.some((ext) => e.path!.toLowerCase().endsWith(ext)));

  const artifacts = {
    config: all.filter((e) => CONFIG_HINTS.some((h) => e.path!.toLowerCase().includes(h))).map((e) => e.path!).slice(0, 10),
    evaluation: all.filter((e) => EVALUATION_HINTS.some((h) => e.path!.toLowerCase().includes(h))).map((e) => e.path!).slice(0, 10),
    results: all.filter((e) => RESULT_HINTS.some((h) => e.path!.toLowerCase().includes(h))).map((e) => e.path!).slice(0, 10),
  };

  // Open the files most likely to hold the mechanism first; a bounded budget
  // means ordering decides what we actually get to see.
  const ranked = sourceFiles
    .map((e) => ({ path: e.path!, size: e.size ?? 0, score: scoreFilePath(e.path!, searchedTerms) }))
    .filter((f) => f.size <= MAX_FILE_BYTES)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_FILES_EXAMINED);

  const matches: CodeMatch[] = [];
  const examined: string[] = [];
  let firstFailure: string | undefined;

  for (const f of ranked) {
    const file = await ghJson<{ content?: string; encoding?: string }>(
      `${REPOS_BASE}/${repo}/contents/${encodeURI(f.path)}?ref=${encodeURIComponent(branch)}`,
    );
    if (!file.ok) {
      firstFailure ??= `contents ${f.path}: ${file.error}`;
      continue;
    }
    if (file.data.encoding !== "base64" || typeof file.data.content !== "string") continue;

    const text = Buffer.from(file.data.content, "base64").toString("utf-8");
    examined.push(f.path);
    const lines = text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const lower = lines[i].toLowerCase();
      for (const term of [...phrases, ...singles]) {
        const hit = termVariants(term).find((v) => containsTerm(lower, v));
        if (!hit) continue;
        matches.push({
          file: f.path,
          line: i + 1,
          symbol: findEnclosingSymbol(lines, i),
          matchedTerm: term,
          snippetLine: lines[i],
          snippet: lines
            .slice(Math.max(0, i - SNIPPET_CONTEXT_LINES), i + SNIPPET_CONTEXT_LINES + 1)
            .join("\n")
            .slice(0, 800),
          // Only prose needs corroborating; a match already in code is its own.
          corroboratingCode: looksLikeComment(lines[i]) ? findCorroboratingCode(lines, term, i) : undefined,
        });
        break;
      }
      if (matches.length >= 25) break;
    }
    if (matches.length >= 25) break;
  }

  // Could not read a single file: that is a failed inspection, not a negative
  // result. Reporting it as "not verified" would let an outage masquerade as
  // evidence of absence.
  if (examined.length === 0) {
    return {
      ...base,
      outcome: "INSPECTION_FAILED",
      filesEnumerated: sourceFiles.length,
      artifacts,
      failureReason: firstFailure ?? "no readable source files could be fetched",
    };
  }

  // The evidence bar. `matches.length > 0` was far too weak: validation run #3
  // granted CODE_VERIFIED to a literature-search engine because one C++ file
  // contained the word "exactly". A single generic word appearing somewhere in
  // a repository is not evidence that a mechanism is implemented.
  //
  // CODE_VERIFIED now requires either:
  //   - one multi-word mechanism phrase ("personalized pagerank"), which is
  //     specific enough to stand alone; or
  //   - two DISTINCT mechanistic single words, so one incidental word cannot
  //     carry the verdict by itself.
  // Strongest first: a phrase inside real code beats the same phrase in a
  // docstring, and a match with an enclosing symbol beats a bare line.
  const phraseMatches = matches
    .filter((m) => isMechanisticPhrase(m.matchedTerm))
    .sort((a, b) => matchStrength(b) - matchStrength(a));
  const distinctSingles = new Set(
    matches.filter((m) => !isMechanisticPhrase(m.matchedTerm)).map((m) => m.matchedTerm.toLowerCase()),
  );
  // A match inside a comment or a docstring is the repository describing
  // itself. On this project's own ladder that is REPO_CLAIM — one rung below
  // CODE_VERIFIED, which means we read the code and saw the mechanism.
  //
  // That distinction used to be computed here and then ignored. A prose-only
  // phrase still returned CODE_VERIFIED, with "(in a comment — prose mention,
  // not an implementation site)" appended to the reason: the system knew, said
  // so out loud, and graded it as code anyway.
  //
  // Found by inspecting OSU-NLP-Group/HippoRAG by hand. "personalized pagerank"
  // matched HippoRAG.py:700, which is the line "- Personalized PageRank based
  // re-ranking" — a bullet in the docstring of `retrieve`. HippoRAG does
  // implement PPR, and that is not the point. The point is that this inspection
  // never read the line where it does, so the verdict was not earned. No test
  // caught it because every test fed the gate synthetic code lines.
  const codePhrases = phraseMatches.filter((m) => !looksLikeComment(m.snippetLine));
  // Prose that points at real code in the same file. A comment reading
  // "# personalized pagerank over the candidate graph" directly above
  // `nx.pagerank(graph, personalization=seeds)` is an annotation of an
  // implementation, not a marketing line — and refusing it would trade this
  // overclaim for a false negative, which is the same error facing the other way.
  const corroboratedPhrases = phraseMatches.filter((m) => looksLikeComment(m.snippetLine) && m.corroboratingCode);
  const uncorroboratedPhrase = codePhrases.length === 0 && corroboratedPhrases.length === 0 ? phraseMatches[0] : undefined;
  const codeSingles = new Set(
    matches
      .filter((m) => !isMechanisticPhrase(m.matchedTerm) && !looksLikeComment(m.snippetLine))
      .map((m) => m.matchedTerm.toLowerCase()),
  );
  const proseOnlyPhrase = uncorroboratedPhrase;
  const verified = codePhrases.length > 0 || corroboratedPhrases.length > 0 || codeSingles.size >= 2;
  const verdictReason = verified
    ? codePhrases.length > 0
      ? `matched mechanism phrase "${codePhrases[0].matchedTerm}" at ${codePhrases[0].file}:${codePhrases[0].line}` +
        (codePhrases[0].symbol ? ` in \`${codePhrases[0].symbol}\`` : "")
      : corroboratedPhrases.length > 0
        ? // Cite the code, not the comment that advertised it. The comment is how
          // we found the site; the site is the evidence.
          (() => {
            const m = corroboratedPhrases[0];
            const c = m.corroboratingCode!;
            return (
              `mechanism phrase "${m.matchedTerm}" named in a comment at ${m.file}:${m.line}` +
              (m.symbol ? ` in \`${m.symbol}\`` : "") +
              `, backed by code at ${m.file}:${c.line} — ${c.text.trim().slice(0, 90)}`
            );
          })()
      : `matched ${codeSingles.size} distinct mechanism terms in code (${[...codeSingles].join(", ")})` +
        // Name a location for this path too. Validation run #4 justified two
        // CODE_VERIFIED verdicts with a bare list of words and no file:line,
        // so half of each verdict could not be checked against anything.
        (() => {
          const best = matches
            .filter((m) => !isMechanisticPhrase(m.matchedTerm) && !looksLikeComment(m.snippetLine))
            .sort((a, b) => matchStrength(b) - matchStrength(a))[0];
          if (!best) return "";
          return ` — e.g. "${best.matchedTerm}" at ${best.file}:${best.line}` + (best.symbol ? ` in \`${best.symbol}\`` : "");
        })()
    : proseOnlyPhrase
      ? `mechanism phrase "${proseOnlyPhrase.matchedTerm}" appears at ${proseOnlyPhrase.file}:${proseOnlyPhrase.line}` +
        (proseOnlyPhrase.symbol ? ` in \`${proseOnlyPhrase.symbol}\`` : "") +
        ` but only inside a comment or docstring, and no line of code in that file uses the mechanism —` +
        ` the repository describing itself, which is a repo claim, not code evidence`
      : matches.length > 0
        ? `only ${distinctSingles.size} distinct generic term(s) matched — below the evidence bar for CODE_VERIFIED`
        : "no mechanism phrase or term matched in the files read";
  const hasEvalArtifacts = artifacts.evaluation.length > 0 && artifacts.results.length > 0;

  return {
    repo,
    outcome: verified ? "CODE_VERIFIED" : "CODE_NOT_VERIFIED",
    filesEnumerated: sourceFiles.length,
    filesExamined: examined,
    matches,
    artifacts,
    depth: verified ? (hasEvalArtifacts ? "BENCHMARK_FOUND" : "CODE_INSPECTED") : "README_READ",
    searchedTerms,
    verdictReason,
  };
}

/** One-line, human-checkable summary of what was actually established. */
export function describeInspection(r: CodeInspectionResult): string {
  if (r.outcome === "INSPECTION_FAILED") {
    return `${r.repo}: inspection failed (${r.failureReason ?? "unknown"}) — nothing established either way.`;
  }
  // Both branches defer to verdictReason rather than re-deriving a summary.
  // They used to re-derive, and both got it wrong in the same direction. The
  // CODE_NOT_VERIFIED line said "found no match" even when matches existed and
  // were merely prose, and the CODE_VERIFIED line cited r.matches[0] — the
  // first match in file order — while the verdict rested on a different, better
  // one. Two independently-written summaries of one decision is two chances to
  // describe it more confidently than it was made.
  const scope = `searched ${r.filesExamined.length}/${r.filesEnumerated} source file(s)`;
  if (r.outcome === "CODE_NOT_VERIFIED") {
    // The disclaimer is unconditional, not a fallback for when there is no
    // reason to give. Every negative this function produces is a statement
    // about what was read, never about what exists.
    const found = r.verdictReason ?? `no match for ${r.searchedTerms.join(", ")}`;
    return `${r.repo}: ${scope}. Not verified — ${found}. This does not establish that no implementation exists.`;
  }
  return `${r.repo}: ${scope}, found ${r.matches.length} match(es). Verified — ${r.verdictReason ?? "no reason recorded"}`;
}
