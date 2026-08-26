/**
 * Query-variant generation for retrieval.
 *
 * The 2026-08-25 incident surfaced a second, quieter search defect alongside
 * the coverage hole: retrieval queries were phrased in the system's *own*
 * invented hypothesis vocabulary ("Multi-Anchor Retrieval Diversification via
 * Neighborhood Graph Walks"). Real prior art rarely uses the name a system
 * just made up for its own idea — it describes the same mechanism as
 * "spreading activation", "personalized PageRank", "multi-hop retrieval", or
 * "graph traversal". Searching only for the coined name finds nothing and
 * looks like an absence of prior art.
 *
 * So each failure mode expands into several deliberately different angles:
 * the problem name, the observable symptom, the mechanism family, and known
 * scientific/engineering synonyms. Deterministic and $0 — no LLM call.
 */

export interface FailureModeQuerySpec {
  /** Stable identifier, e.g. "RETRIEVAL_ANCHOR_FAILURE". */
  id: string;
  /** What goes wrong, in plain descriptive terms (not the system's coined name). */
  symptom: string;
  /** Families of technique that plausibly address it. */
  mechanismFamilies: string[];
  /** Terms the literature/codebases actually use for those mechanisms. */
  synonyms: string[];
}

/** Lowercase, collapse whitespace, drop duplicates while preserving order. */
function dedupeQueries(queries: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of queries) {
    const norm = q.toLowerCase().replace(/\s+/g, " ").trim();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(q.replace(/\s+/g, " ").trim());
  }
  return out;
}

/**
 * Builds query variants for one failure mode across four angles. `perMode`
 * caps how many survive, so a many-mode request can't blow past a provider's
 * rate limits.
 */
export function buildQueryVariants(spec: FailureModeQuerySpec, perMode = 6): string[] {
  const humanName = spec.id.toLowerCase().replace(/_/g, " ");
  // Ordered by how likely each angle is to match real prior art, because
  // `perMode` truncates the tail. Synonyms lead: they are the terms papers and
  // repositories actually use, and a coined internal name is the *least*
  // likely phrasing to appear anywhere outside this system — putting it first
  // is what made a tight cap spend its whole query budget on a name nobody
  // else uses, which is the search half of the 2026-08-25 incident.
  const variants: string[] = [
    // 1. Terms the literature/code actually uses.
    ...spec.synonyms,
    // 2. Mechanism families that plausibly address it.
    ...spec.mechanismFamilies,
    // 3. The observable symptom, in descriptive language.
    spec.symptom,
    // 4. Cross-products: mechanism family grounded in domain vocabulary.
    ...spec.mechanismFamilies.slice(0, 2).map((m) => `${m} ${spec.synonyms[0] ?? humanName}`),
    // 5. The system's own name for the problem — kept last, lowest yield.
    humanName,
  ];
  return dedupeQueries(variants).slice(0, perMode);
}

/**
 * Expands one free-form requested topic into the phrasings worth searching.
 *
 * Follow-up requests from Reflection/Proximity arrive as prose ("Empirical
 * evaluations of bitemporal knowledge graph memory for LLM agents"), and
 * different indexes reward opposite shapes: OpenAlex and Crossref match
 * sentence-like queries reasonably, while GitHub repository search looks at
 * name/description/topics where filler words only dilute the signal. Issuing
 * both forms costs one extra query and avoids betting the follow-up on a
 * guess about which index we are talking to.
 *
 * `keywordForm` is supplied by the caller (literature.ts already derives it
 * via extractTopicTerms) so this module stays free of relevance-gate imports.
 */
export function expandRequestedTopic(topic: string, keywordForm: string): string[] {
  const original = topic.trim();
  const keywords = keywordForm.trim();
  if (!original) return [];
  // Identical after keyword extraction — nothing gained by issuing it twice.
  if (!keywords || keywords.toLowerCase() === original.toLowerCase()) return [original];
  return [keywords, original];
}

/** Flattens several failure modes into one query list, round-robin so no single mode starves the others. */
export function buildQueryPlan(specs: FailureModeQuerySpec[], perMode = 6, totalCap = 18): string[] {
  const perModeQueries = specs.map((s) => buildQueryVariants(s, perMode));
  const out: string[] = [];
  for (let i = 0; i < perMode; i++) {
    for (const queries of perModeQueries) {
      if (queries[i]) out.push(queries[i]);
    }
  }
  return dedupeQueries(out).slice(0, totalCap);
}
