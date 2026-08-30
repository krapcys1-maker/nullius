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
import { type MechanismVocabulary, isMechanisticPhrase, isDistinctiveTerm } from "@/lib/agents/core/mechanism-terms";

const MAX_FILES_EXAMINED = 12;
const MAX_FILE_BYTES = 200_000;
const SNIPPET_CONTEXT_LINES = 3;
/**
 * Recording cap, applied PER FILE rather than to the whole scan.
 *
 * It used to break out of the file loop: a prose-heavy first file whose
 * comments name the mechanism 25 times ended the entire inspection, so the
 * remaining ranked files — including the one holding the implementation —
 * were never fetched, and the run reported CODE_NOT_VERIFIED about a search
 * it had abandoned after one file. The point of the cap is to stop one file
 * from filling the match list, not to stop the search; the file budget
 * (MAX_FILES_EXAMINED) is the thing that bounds the request count, and it is
 * always spent now.
 */
const MAX_MATCHES_PER_FILE = 25;

function authHeaders(): Record<string, string> {
  const token = env().GITHUB_TOKEN;
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), "X-GitHub-Api-Version": "2022-11-28" };
}

const SOURCE_EXTENSIONS = [
  ".py", ".ts", ".tsx", ".js", ".jsx", ".java", ".go", ".rs", ".cpp", ".cc", ".c", ".h", ".hpp",
  ".rb", ".scala", ".kt", ".jl", ".m", ".mm", ".cs", ".swift",
];

/**
 * Files that evidence an experiment was actually run, not merely described.
 *
 * Matched against the FILE NAME as whole words (see hasArtifactHint), not as
 * substrings of the whole path, and the bare entries are gone. `depth:
 * "BENCHMARK_FOUND"` used to be granted to essentially any repository: ".json"
 * caught package.json, "main." caught src/main.ts, and "log" caught
 * src/logger.ts — that last one the same substring-not-token defect as
 * "fusion" matching "confusion". Three ordinary files of a TypeScript project
 * satisfied all three categories, so the top depth on the artifact ladder cost
 * nothing to reach and therefore meant nothing.
 *
 * Also dropped: "test_" and "run_" (a prefix cannot have a word boundary on
 * both sides, and a unit test is not evidence an experiment was run), and
 * "output"/"log", which name directories far more often than result files.
 */
const EVALUATION_HINTS = ["eval", "benchmark", "experiment", "reproduce"];
const CONFIG_HINTS = ["config", "hparam", "hyperparameters", "settings"];
const RESULT_HINTS = ["result", "score", "metric", "leaderboard"];
/** Extensions are matched as suffixes; a word-boundary test cannot see ".yaml". */
const CONFIG_EXTENSIONS = [".yaml", ".yml", ".toml"];
const RESULT_EXTENSIONS = [".csv", ".tsv"];

/**
 * Whether a path's file name carries one of these artifact hints.
 *
 * The basename, because "results/scores.csv" is a result file while
 * "results/README.md" is not, and whole-path containment cannot tell them
 * apart. Whole words (containsWord, which allows one trailing "s"), because
 * "log" inside "logger.ts" is not a log.
 */
function hasArtifactHint(path: string, words: string[], extensions: string[] = []): boolean {
  const name = path.toLowerCase().split("/").pop() ?? "";
  if (extensions.some((ext) => name.endsWith(ext))) return true;
  return words.some((w) => containsWord(name, w));
}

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
   * Whether this match sits in a comment or docstring, decided with knowledge
   * of enclosing block state rather than from the line alone.
   *
   * Downstream used to re-derive this by calling looksLikeComment on
   * snippetLine, which cannot see that the line is the third line of a
   * docstring — so a prose mention was graded as an implementation site.
   */
  inComment: boolean;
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

/**
 * Connectors that survive `isDistinctiveTerm` — they are neither meta-words nor
 * generic domain words — but that carry no mechanism on their own.
 */
const CORROBORATION_STOPWORDS = new Set(["based", "using", "which", "these", "there", "their"]);

/**
 * Words specific enough that seeing one in code corroborates a prose mention.
 *
 * The bar is `isDistinctiveTerm`, the SAME predicate that decides which single
 * words may become standalone search terms — not a private length-plus-stoplist
 * rule. The private rule re-admitted every word GENERIC_DOMAIN_WORDS
 * deliberately bars: "memory", "graph", "knowledge", "retrieval", "search",
 * "ranking", "model", "system". So a docstring saying "inspired by a bitemporal
 * knowledge graph" was corroborated by `from knowledge_base import KB`, and the
 * HippoRAG prose-only overclaim this module says it fixed came back through a
 * new door — one generic import line granting CODE_VERIFIED.
 *
 * The stoplist stays on top of it: "based" and "using" are distinctive by the
 * shared predicate (not meta, not generic, five letters) and still corroborate
 * nothing.
 */
function distinctiveWords(term: string): string[] {
  return term
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => isDistinctiveTerm(w) && !CORROBORATION_STOPWORDS.has(w));
}

/**
 * Looks for a non-comment line in the same file that uses a distinctive word of
 * `term`. A docstring saying "- Personalized PageRank based re-ranking" is a
 * claim; the same file calling `personalized_pagerank(...)` is the thing the
 * claim is about.
 */
function findCorroboratingCode(lines: string[], term: string, skipIndex: number, inBlock: boolean[]): { line: number; text: string } | null {
  const words = distinctiveWords(term);
  if (words.length === 0) return null;
  for (let i = 0; i < lines.length; i++) {
    if (i === skipIndex) continue;
    const line = lines[i];
    // `inBlock[i]` matters as much as the line-local test: corroborating a
    // docstring claim with another line of the same docstring is the prose
    // vouching for itself.
    if (looksLikeComment(line) || inBlock[i]) continue;
    const lower = line.toLowerCase();
    // containsTerm, not includes(). The whole-token helper exists in this file
    // precisely because "fusion" matched "confusion"; corroboration was the one
    // place that still used raw substring containment, so `self.confusion_matrix`
    // vouched for a docstring claiming anchor fusion, and "knowledge" was
    // satisfied by `acknowledged`. Both leaks pointed the same way: toward
    // granting CODE_VERIFIED.
    if (words.some((w) => containsTerm(lower, w))) return { line: i + 1, text: line.slice(0, 200) };
  }
  return null;
}

/**
 * How much evidential weight one match carries. Used only to decide which
 * match a verdict cites; every match is still recorded.
 */
function matchStrength(m: CodeMatch): number {
  let s = 0;
  if (!m.inComment) s += 4; // real code beats prose
  if (m.symbol) s += 2; // inside a named definition beats a bare line
  return s;
}

export interface CodeInspectionResult {
  repo: string;
  outcome: CodeInspectionOutcome;
  /** Total source files in the tree — the population we sampled from. */
  filesEnumerated: number;
  /**
   * GitHub returned only part of the repository's file tree.
   *
   * The API caps a recursive tree listing and sets `truncated: true` when it
   * does; the flag was declared on the response type here and never read. For
   * a large repository that means the implementation file may simply not be in
   * the list we ranked and opened, `filesEnumerated` is a denominator for a
   * population we never saw, and CODE_NOT_VERIFIED is then a fact about
   * GitHub's page size rather than about the repository. A negative derived
   * from a truncated listing has to say so out loud.
   */
  treeTruncated: boolean;
  /** Files whose contents were actually fetched and read. */
  filesExamined: string[];
  /**
   * One entry per file we ranked, opened and failed to read.
   *
   * Only the all-or-nothing case used to be reported (via INSPECTION_FAILED):
   * if a single file came back, the other eleven failures were discarded. Ten
   * of twelve reads failing on a rate limit produced CODE_NOT_VERIFIED with
   * "no mechanism phrase or term matched in the files read" and nothing
   * anywhere recording that most of the reads never happened.
   */
  readFailures: string[];
  /**
   * Files whose scan stopped at MAX_MATCHES_PER_FILE, so the rest of the file
   * was never examined.
   *
   * The cap protects the match list; it also silently abandons a file part-way
   * through and left no trace of having done so. A 1200-line module whose
   * header docstring names the mechanism 25 times exhausted the cap inside the
   * docstring, so `class BitemporalStore` at line 700 was never reached — and
   * the result was a flat CODE_NOT_VERIFIED with `readFailures: []` and
   * `treeTruncated: false`, i.e. a negative that claimed to have read a file it
   * had only read the top of.
   */
  matchesTruncatedIn: string[];
  /**
   * Files that ranked above zero but were never opened because of
   * MAX_FILE_BYTES.
   *
   * The size filter used to run BEFORE the sort, so a 260 KB file that would
   * have ranked FIRST was dropped without ever competing — while still being
   * counted in `filesEnumerated`, never appearing in `readFailures`, and
   * producing no caveat. The most likely place for a large repository's
   * implementation to live is its largest file.
   */
  oversizeSkipped: string[];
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
    // No `if (!res.ok)` branch: fetchWithRetry's expectOk defaults to true and
    // throws on any non-2xx, so a local status check here has been unreachable
    // since that default landed. It stayed in the file long enough to read as
    // if status were still handled locally, which is the only thing it did. The
    // catch below turns the same status into the same error string ("HTTP 403
    // from <url>: …"), which is what readFailures and failureReason carry.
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

type BlockDelimiter = '"""' | "'''" | "/*" | "<!--";

function closerFor(d: BlockDelimiter): string {
  return d === "/*" ? "*/" : d === "<!--" ? "-->" : d;
}

/** Languages whose block comments are `/* … *​/`. */
const C_STYLE_BLOCK_EXTENSIONS = [
  ".ts", ".tsx", ".js", ".jsx", ".java", ".go", ".rs", ".cpp", ".cc", ".c",
  ".h", ".hpp", ".scala", ".kt", ".cs", ".swift", ".m", ".mm", ".vue", ".svelte",
];
/** Languages with triple-quoted docstrings. */
const DOCSTRING_EXTENSIONS = [".py", ".jl"];
/** Markup where `<!-- … -->` is the comment form. */
const SGML_COMMENT_EXTENSIONS = [".html", ".htm", ".xml", ".vue", ".svelte", ".md"];

/**
 * The block-comment openers a file's language actually has.
 *
 * Scanning for all four everywhere is what let a Python glob pattern open a
 * `/*` block that never closed. Python has no `/* … *​/`; JavaScript has no
 * `"""`. Anything not recognised gets no block delimiters, which costs at most
 * some prose being read as code — and that direction is caught downstream by
 * looksLikeComment plus the corroboration rule, whereas the reverse produced a
 * false claim about a line we had read.
 */
function blockDelimitersFor(path: string): BlockDelimiter[] {
  const lower = path.toLowerCase();
  const has = (exts: string[]) => exts.some((e) => lower.endsWith(e));
  const out: BlockDelimiter[] = [];
  if (has(DOCSTRING_EXTENSIONS)) out.push('"""', "'''");
  if (has(C_STYLE_BLOCK_EXTENSIONS)) out.push("/*");
  if (has(SGML_COMMENT_EXTENSIONS)) out.push("<!--");
  return out;
}

/**
 * Marks every line that sits inside a block comment or docstring.
 *
 * looksLikeComment() is line-local, and only the FIRST line of a Python
 * docstring starts with `"""`. So this:
 *
 *     """HippoRAG retriever.
 *
 *     We use personalized PageRank over the passage graph to re-rank.
 *     """
 *
 * has its third line classified as real code — the phrase match is counted as
 * an implementation site, `verified` becomes true, and the verdict cites a
 * docstring line as proof the mechanism is implemented. That is precisely the
 * overclaim this module's comments say was already fixed; the earlier fix only
 * caught the bullet form and the opening delimiter. The body of a `/* … *​/`
 * block whose continuation lines are not `*`-prefixed had the same hole.
 *
 * Returns a parallel array so callers can ask about a line by index without
 * re-scanning. Deliberately simple: it tracks the delimiter that opened the
 * block and ignores anything inside string literals, which is wrong in
 * principle and mostly harmless — the cost of a false "this is a comment" is
 * refusing to grant CODE_VERIFIED, and refusing is the safe direction.
 *
 * "Mostly", because one shape of that error is not merely conservative. A
 * Python file containing
 *
 *     return glob.glob("**​/*.py")
 *
 * has `indexOf("/*")` hit the `/` in front of `*.py`; the rest of the line
 * holds no `*​/`, so the block opened and never closed and EVERY remaining line
 * of the file was marked as prose. A real definition — `def
 * spreading_activation(...)` at line 900 — was then recorded `inComment: true`
 * and the verdict read "the repository only describes itself": a specific,
 * checkable, false statement about code we had in fact read. Hence
 * `blockDelimitersFor` (a language that has no `/*` cannot open one) and the
 * start-of-line requirement below.
 */
function markBlockComments(lines: string[], path: string): boolean[] {
  const inBlock = new Array<boolean>(lines.length).fill(false);
  const delimiters = blockDelimitersFor(path);
  let open: BlockDelimiter | null = null;

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();

    if (open) {
      inBlock[i] = true;
      const closer = closerFor(open);
      if (t.includes(closer)) open = null;
      continue;
    }

    for (const d of delimiters) {
      // `/*` and `<!--` must START the trimmed line. Anywhere-in-line was the
      // glob bug above. A docstring delimiter is still matched anywhere,
      // because `doc = """` genuinely opens a multi-line string whose body is
      // prose, and missing that one grants CODE_VERIFIED off a string literal.
      const at = d === '"""' || d === "'''" ? t.indexOf(d) : t.startsWith(d) ? 0 : -1;
      if (at === -1) continue;
      const closer = closerFor(d);
      // A block that opens and closes on the same line is already handled by
      // looksLikeComment; only an unterminated opener starts a block.
      if (!t.slice(at + d.length).includes(closer)) {
        open = d;
        inBlock[i] = true;
      }
      break;
    }
  }
  return inBlock;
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
    treeTruncated: false,
    filesExamined: [],
    readFailures: [],
    matchesTruncatedIn: [],
    oversizeSkipped: [],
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

  // GitHub sets this when the recursive listing hit its cap. Everything below
  // — the ranking, the file budget, `filesEnumerated` — then describes a
  // partial view of the repository, and every negative has to carry that.
  const treeTruncated = tree.data.truncated === true;

  const all = (tree.data.tree ?? []).filter((e) => e.type === "blob" && typeof e.path === "string");
  const sourceFiles = all.filter((e) => SOURCE_EXTENSIONS.some((ext) => e.path!.toLowerCase().endsWith(ext)));

  const artifacts = {
    config: all.filter((e) => hasArtifactHint(e.path!, CONFIG_HINTS, CONFIG_EXTENSIONS)).map((e) => e.path!).slice(0, 10),
    evaluation: all.filter((e) => hasArtifactHint(e.path!, EVALUATION_HINTS)).map((e) => e.path!).slice(0, 10),
    results: all.filter((e) => hasArtifactHint(e.path!, RESULT_HINTS, RESULT_EXTENSIONS)).map((e) => e.path!).slice(0, 10),
  };

  // Open the files most likely to hold the mechanism first; a bounded budget
  // means ordering decides what we actually get to see.
  //
  // Rank FIRST, then drop the oversized ones. The other order threw away a
  // 260 KB file before it could compete for a slot, so nothing downstream could
  // tell that the highest-scoring file in the repository had never been opened.
  const rankedAll = sourceFiles
    .map((e) => ({ path: e.path!, size: e.size ?? 0, score: scoreFilePath(e.path!, searchedTerms) }))
    .sort((a, b) => b.score - a.score);
  // Only files that actually scored: a 300 KB vendored blob nobody would have
  // opened anyway is not a hole in the search, and listing it as one would make
  // the caveat meaningless by making it universal.
  const oversizeSkipped = rankedAll
    .filter((f) => f.size > MAX_FILE_BYTES && f.score > 0)
    .slice(0, 10)
    .map((f) => `${f.path} (${Math.round(f.size / 1024)} KB > ${Math.round(MAX_FILE_BYTES / 1024)} KB cap, score ${f.score})`);
  const ranked = rankedAll.filter((f) => f.size <= MAX_FILE_BYTES).slice(0, MAX_FILES_EXAMINED);

  const matches: CodeMatch[] = [];
  const examined: string[] = [];
  // Every failed read, not just the first: see CodeInspectionResult.readFailures.
  const readFailures: string[] = [];
  // Files abandoned part-way by the per-file cap: see matchesTruncatedIn.
  const matchesTruncatedIn: string[] = [];

  for (const f of ranked) {
    const file = await ghJson<{ content?: string; encoding?: string }>(
      `${REPOS_BASE}/${repo}/contents/${encodeURI(f.path)}?ref=${encodeURIComponent(branch)}`,
    );
    if (!file.ok) {
      readFailures.push(`contents ${f.path}: ${file.error}`);
      continue;
    }
    if (file.data.encoding !== "base64" || typeof file.data.content !== "string") {
      // Also a file we opened and could not read (submodule, oversized blob,
      // unexpected payload). Skipping it silently makes the negative look
      // like it rested on more evidence than it did.
      readFailures.push(`contents ${f.path}: unreadable payload (encoding ${String(file.data.encoding)})`);
      continue;
    }

    const text = Buffer.from(file.data.content, "base64").toString("utf-8");
    examined.push(f.path);
    const lines = text.split(/\r?\n/);
    // Computed once per file: which lines sit inside a docstring or block
    // comment. looksLikeComment() alone sees only the opening delimiter.
    // Path-aware: which delimiters exist depends on the language.
    const inBlock = markBlockComments(lines, f.path);

    let matchesInFile = 0;
    for (let i = 0; i < lines.length; i++) {
      const lower = lines[i].toLowerCase();
      for (const term of [...phrases, ...singles]) {
        const hit = termVariants(term).find((v) => containsTerm(lower, v));
        if (!hit) continue;
        const isProse = looksLikeComment(lines[i]) || inBlock[i];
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
          inComment: isProse,
          // Only prose needs corroborating; a match already in code is its own.
          corroboratingCode: isProse ? findCorroboratingCode(lines, term, i, inBlock) : undefined,
        });
        matchesInFile++;
        break;
      }
      // Per file, so a chatty README-ish module stops filling the match list
      // without also ending the scan of every file ranked below it. Recorded,
      // because the lines below this point were not searched and a negative
      // that does not say so describes a scan that did not happen.
      if (matchesInFile >= MAX_MATCHES_PER_FILE) {
        matchesTruncatedIn.push(f.path);
        break;
      }
    }
  }

  // Could not read a single file: that is a failed inspection, not a negative
  // result. Reporting it as "not verified" would let an outage masquerade as
  // evidence of absence.
  if (examined.length === 0) {
    return {
      ...base,
      outcome: "INSPECTION_FAILED",
      filesEnumerated: sourceFiles.length,
      treeTruncated,
      readFailures,
      oversizeSkipped,
      artifacts,
      failureReason: readFailures[0] ?? "no readable source files could be fetched",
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
  const codePhrases = phraseMatches.filter((m) => !m.inComment);
  // Prose that points at real code in the same file. A comment reading
  // "# personalized pagerank over the candidate graph" directly above
  // `nx.pagerank(graph, personalization=seeds)` is an annotation of an
  // implementation, not a marketing line — and refusing it would trade this
  // overclaim for a false negative, which is the same error facing the other way.
  const corroboratedPhrases = phraseMatches.filter((m) => m.inComment && m.corroboratingCode);
  const uncorroboratedPhrase = codePhrases.length === 0 && corroboratedPhrases.length === 0 ? phraseMatches[0] : undefined;
  const codeSingles = new Set(
    matches
      .filter((m) => !isMechanisticPhrase(m.matchedTerm) && !m.inComment)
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
            .filter((m) => !isMechanisticPhrase(m.matchedTerm) && !m.inComment)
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
    treeTruncated,
    filesExamined: examined,
    readFailures,
    matchesTruncatedIn,
    oversizeSkipped,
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
    // Two ways this negative can be weaker than the sentence above suggests,
    // and both were previously computed (or computable) and then dropped: a
    // file list GitHub truncated, and files we opened but could not read. A
    // reader deciding what this verdict is worth needs them in the same line
    // as the verdict, not in a field nobody prints.
    const caveats: string[] = [];
    if (r.treeTruncated) {
      caveats.push(
        `GitHub truncated the file tree, so the ${r.filesEnumerated} enumerated file(s) are not the whole repository and the implementation may never have been in the list we ranked`,
      );
    }
    if (r.readFailures.length > 0) {
      const attempted = r.filesExamined.length + r.readFailures.length;
      caveats.push(
        `${r.readFailures.length} of ${attempted} file read(s) failed (first: ${r.readFailures[0]}), so fewer files were actually searched than were selected`,
      );
    }
    // Two more ways this negative can be narrower than "searched N/M files"
    // sounds: a file we stopped scanning part-way, and a file we never opened
    // because of its size. Both were invisible — the first left no field at
    // all, the second was filtered out before it could even be ranked.
    const truncated = r.matchesTruncatedIn ?? [];
    if (truncated.length > 0) {
      caveats.push(
        `the per-file match cap stopped the scan part-way through ${truncated.length} file(s) (${truncated.slice(0, 3).join(", ")}), so lines below that point were never examined`,
      );
    }
    const oversize = r.oversizeSkipped ?? [];
    if (oversize.length > 0) {
      caveats.push(
        `${oversize.length} relevant-looking file(s) were never opened because they exceed the size cap (${oversize.slice(0, 3).join("; ")})`,
      );
    }
    const caveat = caveats.length > 0 ? ` Caveat: ${caveats.join("; ")}.` : "";
    return `${r.repo}: ${scope}. Not verified — ${found}.${caveat} This does not establish that no implementation exists.`;
  }
  return `${r.repo}: ${scope}, found ${r.matches.length} match(es). Verified — ${r.verdictReason ?? "no reason recorded"}`;
}

/**
 * A source that might be a code repository worth opening.
 * Deliberately structural, so the selector can be tested without a database.
 */
export interface InspectableSource {
  title: string;
  url?: string | null;
  abstract?: string | null;
  sourceType?: string | null;
}

/** A repository chosen for inspection, with the score that chose it. */
export interface RepoSelection {
  repo: string;
  source: InspectableSource;
  score: number;
  /** True when a previous pass in this run already inspected it. */
  seenBefore: boolean;
}

/**
 * Whole-word containment, without building a regex from untrusted term text.
 *
 * A trailing "s" on the text counts as the same word: the vocabulary comes
 * from plan queries written in the singular ("agent memory") while a README
 * writes the plural ("Conversational Agents"). Without this, microsoft/SeCom
 * scored below a scratch repository on a corpus its own abstract describes.
 * Only that one suffix — anything more becomes stemming, and stemming is how
 * "rank" starts matching "ranking" and a single generic word carries a verdict.
 */
function containsWord(haystack: string, word: string): boolean {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(word, from);
    if (at === -1) return false;
    const before = at === 0 ? "" : haystack[at - 1];
    const isWordChar = (c: string) => c !== "" && /[a-z0-9]/.test(c);
    if (!isWordChar(before)) {
      const after = haystack[at + word.length] ?? "";
      if (!isWordChar(after)) return true;
      // Allow exactly one trailing "s", and only if the word ends there.
      if (after === "s" && !isWordChar(haystack[at + word.length + 1] ?? "")) return true;
    }
    from = at + 1;
  }
}

/** Extracts "owner/name" from a GitHub URL, falling back to the stored title. */
export function repoFullNameOf(url: string | null | undefined, title: string): string | null {
  const fromUrl = url?.match(/github\.com\/([^/]+\/[^/#?]+)/)?.[1];
  if (fromUrl) return fromUrl.replace(/\.git$/, "");
  return /^[\w.-]+\/[\w.-]+$/.test(title) ? title : null;
}

/**
 * Chooses which repositories to open, and in what order.
 *
 * The previous rule was `sources.filter(github).slice(0, 3)` over a list
 * ordered by `createdAt desc` — the three most recently *retrieved*
 * repositories, with no notion of relevance. That single line set the ceiling
 * on the entire project: across 39 runs, 108 GitHub repositories were fetched
 * and 15 were ever opened, and no claim in 29 final reports ever exceeded
 * REPO_CLAIM, because REPO_CLAIM is all an unopened repository can support.
 *
 * Run cmtfhykdq (V14, 2026-08-30) is the clearest case. It retrieved
 * microsoft/SeCom, artemMprokhorov/hippograph-pro and inite-ai/inite-brain-service
 * — one for each failure mode under investigation — and opened none of them.
 * It opened Muskansuman/AutoValuator-AI-LLM-Powered-Car-Price-Prediction-Assistant,
 * because that arrived later. The report then stated that only REPO_CLAIM
 * evidence existed for SeCom, which was true solely because nobody had looked.
 *
 * Two rules, in order:
 *
 *  1. A repository not yet inspected in this run outranks one already
 *     inspected. V14 ran 25 verification passes and performed 75 inspections
 *     across 5 distinct repositories — the same handful reopened fifteen times
 *     each while seven others were never touched. Re-reading a repository with
 *     the same vocabulary cannot produce a new verdict.
 *
 *  2. Within each group, rank by how much of the mechanism vocabulary appears
 *     in the repository's own text. This is the same vocabulary the inspection
 *     will then search the code for, so it is a direct estimate of "is this
 *     worth opening", not a generic popularity or recency proxy. Phrases count
 *     for more than single terms because a phrase is far less likely to match
 *     incidentally — the same reasoning the inspection verdict itself uses.
 *
 * Ties keep the input order, so behaviour stays deterministic for a given
 * source list.
 */
export function selectReposForInspection(
  sources: InspectableSource[],
  vocabulary: MechanismVocabulary,
  alreadyInspected: ReadonlySet<string>,
  limit: number,
): RepoSelection[] {
  const phrases = vocabulary.phrases.map((p) => p.toLowerCase()).filter(Boolean);
  const terms = vocabulary.terms.map((t) => t.toLowerCase()).filter(Boolean);

  const scored: (RepoSelection & { order: number })[] = [];
  const seenRepo = new Set<string>();

  sources.forEach((s, order) => {
    if (s.sourceType !== "github") return;
    const repo = repoFullNameOf(s.url, s.title);
    if (!repo || seenRepo.has(repo)) return;
    seenRepo.add(repo);

    const haystack = `${s.title} ${s.abstract ?? ""}`.toLowerCase();
    let score = 0;
    for (const p of phrases) {
      if (haystack.includes(p)) {
        score += 3;
        continue;
      }
      // A phrase whose words are all present but not adjacent still means the
      // repository is about that mechanism. Requiring literal adjacency scored
      // microsoft/SeCom below a scratch repository: the plan phrase was
      // "personalized conversational agent memory" and SeCom's README says
      // "Personalized Conversational Agents … constructs conversational
      // memory" — every word, none adjacent. Worth less than a literal hit,
      // because scattered words can co-occur by chance; worth more than
      // nothing, because they usually do not.
      const words = p.split(/\s+/).filter((w) => w.length > 2);
      if (words.length >= 2 && words.every((w) => containsWord(haystack, w))) score += 2;
    }
    // Word-boundary match so "rank" does not score on "ranking", and
    // "temporal" does not score on "bitemporal"; a single term is weak
    // evidence and must at least be the whole word.
    for (const t of terms) if (containsWord(haystack, t)) score += 1;

    scored.push({ repo, source: s, score, seenBefore: alreadyInspected.has(repo), order });
  });

  scored.sort((a, b) => {
    if (a.seenBefore !== b.seenBefore) return a.seenBefore ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    return a.order - b.order;
  });

  return scored.slice(0, Math.max(0, limit)).map(({ order: _order, ...rest }) => rest);
}
