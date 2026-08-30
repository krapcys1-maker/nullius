import type { NormalizedDocument } from "@/lib/sources/types";

/**
 * Source relevance gate.
 *
 * Pilot run cmt88rag60001p6crgu9coq5p cited a GIS paper and a chemistry/LLM
 * review as supporting evidence for an "LLM agent memory" research goal —
 * both papers use words that also appear in the goal text ("extraction",
 * "representation") without being about the goal's actual subject at all.
 * Nothing upstream of hypothesis generation checked topical relevance
 * before a retrieved document became citable evidence.
 *
 * This is a deterministic lexical-overlap heuristic, not an ML classifier —
 * consistent with isLikelyBiomedical()/allocateSourceQuotas() in
 * retrieval-policy.ts, which favor a simple, explainable rule over a
 * trained router. It derives its topic vocabulary from the run's OWN goal
 * text (plus domain label and retrieval-plan queries, when available) —
 * never a hardcoded domain list — because ResearchOS runs span many fields
 * (biomedical sources are a first-class, deliberate use case here, not
 * something to blanket-exclude); the same document that's a false positive
 * for an agent-memory run is exactly the right evidence for a genuinely
 * chemistry-themed run whose own goal text supplies chemistry vocabulary.
 *
 * The GIS/chemistry-review false positives specifically shared only
 * generic technical filler words with the goal ("extraction",
 * "representation"), not anything about agent memory itself — so requiring
 * a single shared term is not enough. GENERIC_TECH_TERMS excludes exactly
 * that class of word from the topic vocabulary, and MIN_OVERLAP_TERMS
 * requires multiple distinct (non-generic) shared terms before a document
 * counts as relevant.
 */

const MIN_TERM_LENGTH = 4;
const TOP_TOPIC_TERMS = 30;
export const MIN_OVERLAP_TERMS = 2;

const STOPWORDS = new Set([
  // English
  "the", "a", "an", "and", "or", "of", "in", "on", "for", "to", "with", "by", "is", "are",
  "was", "were", "this", "that", "these", "those", "as", "at", "from", "into", "not", "no",
  "if", "than", "then", "it", "its", "be", "been", "being", "has", "have", "had", "can",
  "could", "would", "should", "will", "which", "who", "what", "when", "where", "how", "why",
  "also", "such", "all", "any", "each", "other", "some", "does", "do", "did", "but", "we",
  // Polish (this project's research goals are written in Polish)
  "i", "w", "na", "do", "z", "ze", "dla", "po", "od", "o", "się", "nie", "już", "tylko",
  "jest", "są", "to", "jak", "co", "czy", "gdy", "oraz", "lub", "albo", "ten", "ta", "te",
  "tego", "tej", "tych", "który", "która", "które", "bez", "przez", "przed", "między",
  "może", "będzie", "być", "tym", "tam", "tu", "gdzie", "nad", "pod", "przy", "aby", "żeby",
]);

/**
 * Legitimate, non-stopword technical vocabulary that's too generic to be
 * evidence of topical overlap on its own — shows up across almost any
 * CS/ML paper regardless of subject. Excluded from the topic term pool
 * entirely, not just down-weighted, so two documents can't both "match"
 * the goal by sharing only words from this list.
 */
const GENERIC_TECH_TERMS = new Set([
  "extraction", "extract", "extracted", "representation", "representations", "analysis",
  "system", "systems", "based", "using", "approach", "approaches", "method", "methods",
  "model", "models", "framework", "frameworks", "data", "novel", "study", "studies",
  "review", "survey", "paper", "research", "performance", "results", "evaluation",
  "improve", "improved", "improving", "propose", "proposed", "task", "tasks", "large",
  "language", "learning", "neural", "network", "networks", "architecture",
]);

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-zà-ž0-9][a-zà-ž0-9_-]{2,}/gi) ?? []).filter(
    (t) => t.length >= MIN_TERM_LENGTH,
  );
}

/**
 * Extracts up to `limit` significant, non-generic terms from `text`,
 * ranked by frequency within the text (ties broken by first appearance,
 * for deterministic output).
 */
export function extractTopicTerms(text: string, limit = TOP_TOPIC_TERMS): string[] {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const t of tokenize(text)) {
    if (STOPWORDS.has(t) || GENERIC_TECH_TERMS.has(t)) continue;
    if (!counts.has(t)) order.push(t);
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return order.sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0)).slice(0, limit);
}

export interface RelevanceRejection {
  document: NormalizedDocument;
  matchedTerms: string[];
}

export interface RelevanceGateResult {
  relevant: NormalizedDocument[];
  rejected: RelevanceRejection[];
  topicTerms: string[];
}

/**
 * Splits `documents` into relevant/rejected against the topic vocabulary
 * extracted from `topicText` (typically the run's goal + domain + retrieval
 * plan queries, combined by the caller). A document passes if its title +
 * abstract contain at least MIN_OVERLAP_TERMS distinct topic terms.
 *
 * Fails open (treats as relevant) when `topicText` yields no usable topic
 * terms at all — an empty/unparseable goal is a data problem for something
 * upstream to catch, not a reason to silently discard every source this
 * run retrieves.
 */
export function filterByRelevance(
  topicText: string,
  documents: NormalizedDocument[],
  domainText?: string,
): RelevanceGateResult {
  const topicTerms = extractTopicTerms(topicText);
  if (topicTerms.length === 0) {
    return { relevant: documents, rejected: [], topicTerms };
  }
  const topicTermSet = new Set(topicTerms);
  // Domain anchors are kept SEPARATE from mechanism vocabulary. Term overlap
  // alone cannot tell "turn-level conversation memory" from "turn-level
  // traffic flow prediction at road intersections" — validation run #4
  // retrieved the latter for the former, because `turn`, `temporal` and
  // `graph` are three shared words and the threshold is two. Mechanism words
  // travel across domains; the domain itself does not.
  const anchors = domainText ? new Set(extractTopicTerms(domainText, 12)) : null;

  const relevant: NormalizedDocument[] = [];
  const rejected: RelevanceRejection[] = [];
  for (const doc of documents) {
    const docTerms = new Set(tokenize(`${doc.title} ${doc.abstract ?? ""}`));
    const matchedTerms = [...docTerms].filter((t) => topicTermSet.has(t));
    // The anchor is a TIEBREAK, not a second hard requirement.
    //
    // It was an unconditional AND over words extracted from a free-text domain
    // label, which is not vocabulary anyone chose for this purpose. For
    // `domain = "AI / machine learning — LLM agent memory"` the anchors come
    // out as {machine, agent, memory} — so a repository whose README reads
    // "bitemporal entity graph with valid-time and transaction-time edges" was
    // rejected no matter how many topic terms it matched, because it never
    // says the word "memory". That is the run's best evidence discarded for
    // not repeating the label on the tin.
    //
    // The anchor was introduced for the traffic-prediction false positive,
    // which matched exactly two terms — the bare minimum. That is where the
    // ambiguity actually lives: two shared words can be coincidence, and the
    // domain is what separates "turn-level conversation memory" from
    // "turn-level traffic flow at intersections". Above the minimum the
    // overlap is doing the work on its own.
    const anchored =
      matchedTerms.length > MIN_OVERLAP_TERMS ||
      !anchors ||
      anchors.size === 0 ||
      [...docTerms].some((t) => anchors.has(t));
    if (matchedTerms.length >= MIN_OVERLAP_TERMS && anchored) {
      relevant.push(doc);
    } else {
      rejected.push({ document: doc, matchedTerms });
    }
  }
  return { relevant, rejected, topicTerms };
}
