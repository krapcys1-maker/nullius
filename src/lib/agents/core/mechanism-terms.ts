/**
 * Mechanism vocabulary — the terms that describe *how a system works*, as
 * distinct from the terms that describe *what we were asked to do*.
 *
 * Validation run #3 (cmt8rlp5u, 2026-08-25) established why this distinction
 * needs its own module. Code inspection derived its search terms with
 * `extractTopicTerms(normalizedGoal, 6)` and got:
 *
 *     ["failure", "exactly", "loss", "remedy", "temporal", "evidence"]
 *
 * Those are the highest-frequency words of a *task description* ("identify
 * systems that address exactly one of three failure modes ... with measured
 * evidence"). Searching source code for them granted CODE_VERIFIED to a
 * literature-search engine because a C++ file contained the word "exactly".
 *
 * The same root pattern produced a second bug in the same run: the completion
 * assessor's `missingWork` was carried through as literature queries, and
 * process items like "Assign explicit evidence class for each candidate"
 * were issued as searches — which is what retrieved a cardiology paper about
 * selecting candidates for heart-failure therapy.
 *
 * So: one module, two exports. `deriveMechanismTerms` says what vocabulary is
 * legitimate to search *with*; `isProcessWork` says what text is not a
 * knowledge gap and must never become a query.
 */

/**
 * Words that describe the research process, evidence bookkeeping, or the
 * shape of the assignment. None of them is a mechanism, and all of them occur
 * freely in ordinary source code and paper titles, so matching on them carries
 * no information.
 */
const META_WORDS = new Set([
  // assignment / task framing
  "failure", "failures", "mode", "modes", "exactly", "candidate", "candidates",
  "select", "selection", "identify", "target", "targeting", "remedy", "remedies",
  "solution", "solutions", "approach", "existing", "prior", "art", "final",
  // evidence bookkeeping
  "evidence", "verified", "verify", "verification", "measured", "measurement",
  "claim", "claims", "class", "classes", "confirm", "assign", "justified",
  "criteria", "criterion", "exclusion", "source", "sources", "retrieved",
  "benchmark", "benchmarks", "report", "reporting",
  // generic outcome words
  "loss", "problem", "issue", "improve", "improvement", "better", "worse",
  "result", "results", "effect", "effects", "impact",
]);

/** Phrases that mark a statement as process work rather than a knowledge gap. */
const PROCESS_MARKERS = [
  /\bselect\s+(at\s+most|up\s+to|\d)/i,
  /\bassign\b.*\b(class|score|rating)/i,
  /\bconfirm\b/i,
  /\bverify\s+(exclusion|that|all|each)/i,
  /\bensure\b/i,
  /\bdocument\b.*\b(finding|result)/i,
  /\bproduce\b.*\breport\b/i,
  /\breview\b.*\b(above|previous|prior)\b/i,
  /\bfor\s+each\s+candidate\b/i,
  /\bwere\s+queried\b/i,
  // Added after validation run #4, which issued all four of these as searches.
  /\bproduce\s+a\s+final\b/i,
  /\bdocument\s+screening\b/i,
  /\bexclude\s+candidates\b/i,
  /\bresolve\s+(near-)?duplicate/i,
  /\bprovide\s+(measured|evidence|verification|code-level)/i,
  /\bconsolidat(e|ed|ing)\b.*\b(candidate|famil|duplicate)/i,
  // [2026-08-26] A different register, missed by everything above. Every
  // marker so far was derived from imperative task instructions ("ensure",
  // "confirm", "select at most 3"). Run cmtaax6o2's CompletionAssessor wrote
  // declarative gap statements instead, none of which matched, and all four
  // were posted verbatim to OpenAlex, Crossref, PubMed and GitHub as query
  // strings. Retrieval passes 6 through 13 fetched zero documents each.
  // Taken word for word from that run's recommendation events:
  //
  //   "No explicit exclusion check against prohibited methods..."
  //   "No candidate has been assigned a justified evidence class (...)"
  //   "Explicitly determine whether zero candidates is the correct outcome
  //    and document search coverage/source limitations"
  //
  // `^no\s+\w+` and not a bare /no/: "Non-lexical, embedding-based anchor
  // fusion for Mode B..." is a real mechanism query from the same run and has
  // to survive. Checked against it, not assumed.
  /^no\s+\w+/i,
  /\bexplicitly\s+(determine|screen|check|verify|document|assign)/i,
  // This project's own evidence taxonomy. These identifiers exist nowhere but
  // this codebase, so a literature search for one can only return nothing.
  /\b(REPO_ARTIFACT_VERIFIED|CODE_VERIFIED|EXTERNAL_MEASURED|REPO_CLAIM|PAPER_CLAIM|EVIDENCE_NOT_VERIFIED)\b/,
  /\bsearch\s+coverage\b/i,
  /\bsource\s+limitations\b/i,
  /\bhas\s+been\s+assigned\b/i,
  // [2026-08-29] Run V10 (cmtb4podw…, the run that finally confirmed the
  // Ranking/Evolution circuit-breaker fix works) still leaked 5 distinct
  // process-work strings — each posted twice, once verbatim and once through
  // toSearchQuery()'s keyword extraction, because queryFormsFor() derives
  // both forms from one topic and this filter runs on the topic before that
  // split. Every marker above was written for a specific verb or phrase seen
  // once; VerificationAgent and CompletionAssessorAgent used different ones
  // this time — "resolve", "deduplicate", "reduce N to M" — so none matched.
  // Rather than add exactly those three verbs (fixing this run and no other),
  // this targets what they have in common: an imperative verb aimed at the
  // run's own state, or a bare count of the run's own bookkeeping objects.
  // Neither shape occurs in a real mechanism query in this domain — those are
  // noun phrases ("personalized pagerank retrieval"), never sentences telling
  // the agent what to do to its own rows. Taken verbatim from that run:
  //
  //   "Resolve and document the 2 contradictory evidence rows and explicitly
  //    mark any unsupported claims."
  //   "Deduplicate top hypotheses to exactly one candidate per failure mode
  //    (A: SeCom, B: Startorch, C: INITE Brain) and finalize the at most 3
  //    distinct candidates."
  //   "Reduce 6 non-rejected / 5 top hypotheses to at most 3 final
  //    candidates, one per failure mode A, B, C, removing duplicate INITE
  //    Brain, SeCom, and Startorch entries."
  /^(resolve|deduplicate|dedupe|reduce)\b/i,
  /\bfinalize\s+the\b/i,
  /\b\d+\s+(non-rejected\s+)?(contradictory\s+)?(evidence\s+rows?|hypothes[ei]s(?:es)?|final\s+candidates?)\b/i,
];

/**
 * Above this length a "query" is an instruction, not a question.
 *
 * A structural backstop for the wording-based markers above, which will
 * always lag the ways a model can phrase an instruction. Validation run #4
 * issued "Document screening against every forbidden design and exclude
 * candidates relying on fine-tuning, hidden activations, provider-side
 * training, direct weight updates, inline temporal instruction in extraction
 * prompts, single-shot HyDE, or..." as a literature query. GitHub rejected it
 * with HTTP 422 ("The search is longer than 256 characters") and that
 * retrieval pass returned no repositories at all — so the leak cost real
 * coverage, not just a wasted call.
 *
 * 200 leaves headroom under GitHub's 256-character ceiling once the keyword
 * form and provider-specific prefixes are added.
 */
const MAX_QUERY_CHARS = 200;

/**
 * True when `text` describes work the pipeline must *do*, not information it
 * must *find*. Such text must never be turned into a retrieval query: it
 * matches on process vocabulary and pulls in unrelated domains.
 */
export function isProcessWork(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.length > MAX_QUERY_CHARS) return true;
  return PROCESS_MARKERS.some((re) => re.test(t));
}

/**
 * Words that are perfectly good *inside* a mechanism phrase but carry almost
 * no evidence on their own, because they occur in essentially any software
 * repository — and especially in any repository about memory or retrieval.
 *
 * Found by inspecting what deriveMechanismTerms actually produced from run
 * #3's plan rather than by assuming the meta-word filter was enough: the
 * standalone term list contained "memory", "time", "graph", "level", "rank"
 * and even "versus" (a connector from "turn-level versus session-level").
 * Two of those co-occurring in one file would have cleared the >=2-distinct
 * bar, which is the same defect as before wearing better clothes.
 */
const GENERIC_DOMAIN_WORDS = new Set([
  "memory", "time", "times", "graph", "graphs", "level", "levels", "versus",
  "rank", "ranking", "score", "scores", "agent", "agents", "fact", "facts",
  "knowledge", "retrieval", "retrieve", "conversation", "conversational",
  "session", "sessions", "context", "query", "queries", "search", "index",
  "store", "storage", "state", "data", "model", "models", "system", "systems",
  "node", "nodes", "edge", "edges", "value", "values", "field", "fields",
  "type", "types", "event", "events", "role", "roles", "turn", "turns",
  "content", "text", "document", "documents", "record", "records",
]);

/** A term is mechanistic if it survives the meta-word filter. */
function isMechanistic(word: string): boolean {
  const w = word.toLowerCase();
  return w.length > 2 && !META_WORDS.has(w);
}

/**
 * A term strong enough to count toward CODE_VERIFIED on its own merits.
 * Stricter than isMechanistic(): it must also be distinctive, not merely
 * non-meta, and long enough that it is unlikely to collide incidentally.
 */
export function isDistinctiveTerm(word: string): boolean {
  const w = word.toLowerCase();
  return w.length >= 5 && isMechanistic(w) && !GENERIC_DOMAIN_WORDS.has(w);
}

/**
 * A multi-word phrase carries far more evidential weight than a single word:
 * "personalized pagerank" appearing in source is meaningful, "temporal" is
 * not. Phrases are kept only when at least two of their words are mechanistic.
 */
export function isMechanisticPhrase(phrase: string): boolean {
  const words = phrase.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.filter(isMechanistic).length >= 2;
}

export interface MechanismVocabulary {
  /** Multi-word mechanism phrases — strong evidence when matched. */
  phrases: string[];
  /** Single mechanistic words — weak evidence; several are needed. */
  terms: string[];
}

/**
 * Builds the vocabulary a code inspection may search for.
 *
 * Sources, in order of trustworthiness:
 *  1. the run's retrieval plan queries — these are already mechanism-shaped
 *     ("spreading activation memory retrieval", "bitemporal knowledge graph"),
 *     because they were written to search literature for mechanisms;
 *  2. the mechanism text of the hypotheses actually under verification.
 *
 * The normalized goal is deliberately NOT a source. It is a task description,
 * and using it is precisely the defect this module exists to prevent.
 */
export function deriveMechanismTerms(
  planQueries: string[],
  hypothesisMechanisms: string[],
  maxPhrases = 12,
): MechanismVocabulary {
  // Round-robin across sources, one phrase each per lap.
  //
  // This used to drain each source in turn until the budget ran out, and
  // splitIntoPhrases emits EVERY overlapping trigram and bigram of a fragment,
  // so a single seven-word query produced nine phrases and consumed nine of
  // the twelve slots. Run cmtg7821u (V17) is the proof: of its ten plan
  // queries, the first two contributed all twelve phrases and the remaining
  // eight contributed NOTHING — including all four queries for the
  // retrieval-anchor failure mode and all four for the temporal one.
  //
  // Every repository in that run was therefore searched with the vocabulary of
  // one failure mode only, and the report then returned NO_CANDIDATE_FOUND for
  // the other two — negatives about targets whose words were never once put to
  // a line of code. That is this project's defect in its purest form: not a
  // search that failed, but a search that never happened, recorded as a search
  // that found nothing.
  //
  // Taking one phrase per source per lap means a source can only crowd out the
  // others once the others are exhausted. With ten queries and a budget of
  // twelve, every query now contributes at least one.
  const perSource = [...planQueries, ...hypothesisMechanisms].map((raw) =>
    splitIntoPhrases(raw).filter((c) => isMechanisticPhrase(c)),
  );

  const phrases: string[] = [];
  const seenPhrase = new Set<string>();
  for (let lap = 0; phrases.length < maxPhrases; lap++) {
    let tookAny = false;
    for (const candidates of perSource) {
      if (phrases.length >= maxPhrases) break;
      const candidate = candidates[lap];
      if (candidate === undefined) continue;
      tookAny = true;
      const key = candidate.toLowerCase();
      if (seenPhrase.has(key)) continue;
      seenPhrase.add(key);
      phrases.push(candidate);
    }
    // Every source is exhausted; another lap would spin forever.
    if (!tookAny) break;
  }

  // Only DISTINCTIVE words become standalone search terms. A phrase may
  // legitimately contain "memory" or "time"; those words matching a source
  // file on their own establish nothing.
  const terms: string[] = [];
  const seenTerm = new Set<string>();
  for (const p of phrases) {
    for (const w of p.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
      if (!isDistinctiveTerm(w) || seenTerm.has(w)) continue;
      seenTerm.add(w);
      terms.push(w);
    }
  }

  return { phrases, terms };
}

/**
 * Plan queries are already short. Hypothesis mechanism text is prose, so it is
 * split on clause boundaries and only reasonably short fragments are kept —
 * a whole sentence is not a searchable phrase.
 */
function splitIntoPhrases(text: string): string[] {
  const fragments = text
    .split(/[.;,()\n]|\b(?:that|which|so|because|rather than|instead of)\b/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const frag of fragments) {
    const words = frag.split(/\s+/).filter(Boolean);
    if (words.length >= 2 && words.length <= 6) {
      out.push(frag);
      continue;
    }
    // Longer prose ("Runs approximate personalized pagerank over an entity
    // graph to obtain multiple anchors") contains the phrase we want but is
    // not itself searchable. Slide a window over it and let the mechanistic
    // filter pick out the real terms — clause-splitting alone silently
    // discarded every hypothesis mechanism, which is prose by construction.
    for (let n = 3; n >= 2; n--) {
      for (let i = 0; i + n <= words.length; i++) {
        const gram = words.slice(i, i + n).join(" ");
        if (isMechanisticPhrase(gram)) out.push(gram);
      }
    }
  }
  return out;
}
