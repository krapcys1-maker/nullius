import type { SourceId } from "@/lib/sources";

/**
 * Retrieval starvation fix (pilot v0 remediation, item #7).
 *
 * Pilot v0: LiteratureRetrievalAgent iterated sources in a fixed order
 * (pubmed, openalex, crossref) sharing one pool, so PubMed alone filled the
 * entire `maxSources` budget across its queries before OpenAlex/Crossref
 * ever ran — both were "enabled" but got zero queries. All 25 sources in
 * that run were PubMed, a biomedical database, for a CS/ML question.
 *
 * This isn't a naive equal split either (e.g. 8/8/8 regardless of topic) —
 * PubMed is a poor fit for AI/CS topics and a good fit for biomedical ones,
 * so each enabled source gets a *reserved* share of the budget, weighted by
 * a simple, explainable domain heuristic — not an ML router.
 */

const BIOMEDICAL_ENTITY_KEYS = ["genes", "proteins", "diseases", "pathways", "compounds", "organisms"] as const;

const BIOMEDICAL_DOMAIN_KEYWORDS = [
  "bio",
  "medic",
  "clinical",
  "disease",
  "drug",
  "cell",
  "protein",
  "gene",
  "molecul",
  "pharma",
  "patholog",
  "physiolog",
  "genom",
  "oncolog",
  "neuro",
];

/**
 * Two signals, both already produced by InitializerAgent for every run —
 * no new data collection needed:
 *  1. `constraints.domainEntities` — non-empty biomedical entity arrays
 *     (genes/proteins/diseases/...) mean the goal is concretely biomedical.
 *  2. `run.domain` free-text label — keyword match as a fallback when the
 *     entity extraction came back empty (e.g. broad/exploratory goals).
 */
export function isLikelyBiomedical(run: { domain?: string | null; constraints?: unknown }): boolean {
  const domainEntities = (run.constraints as { domainEntities?: Record<string, unknown> } | null)?.domainEntities;
  if (domainEntities) {
    const hasEntities = BIOMEDICAL_ENTITY_KEYS.some((k) => {
      const v = domainEntities[k];
      return Array.isArray(v) && v.length > 0;
    });
    if (hasEntities) return true;
  }
  const domainText = (run.domain ?? "").toLowerCase();
  return BIOMEDICAL_DOMAIN_KEYWORDS.some((kw) => domainText.includes(kw));
}

/**
 * Every SourceId needs a weight here, and the type must force that.
 *
 * These were `Partial<Record<SourceId, number>>` covering only the three
 * literature indexes, with the allocator falling back to `weights[id] ?? 1`.
 * That default is 2x the largest explicit weight and 6.7x the smallest, so any
 * unweighted provider silently outranked every weighted one: enabling github
 * on a general-domain run gave it 1/(1+0.15+0.5+0.35) = 50% of maxSources,
 * and enabling all four unweighted providers left the three literature indexes
 * sharing 20% between them.
 *
 * Invisible to tsc because Partial makes every key optional, and invisible to
 * the tests because tests/retrieval-policy.test.ts declares its own
 * three-element provider list and never allocates to any other.
 *
 * Now a total Record: adding a SourceId without a weight is a compile error,
 * which is the only reliable way to keep this in step with the registry.
 */
const BIOMEDICAL_WEIGHTS: Record<SourceId, number> = {
  pubmed: 0.5,
  openalex: 0.3,
  crossref: 0.2,
  // Domain sources: valuable when the goal calls for them, but they answer a
  // narrower question than a literature index and must not crowd one out.
  chembl: 0.25,
  uniprot: 0.25,
  alphafold: 0.15,
  // Code hosts answer "does an implementation exist", which is a different
  // question from "what has been measured". Weighted to earn a real share
  // without dominating: it is the only source that can reach CODE_VERIFIED.
  github: 0.35,
};
const GENERAL_WEIGHTS: Record<SourceId, number> = {
  pubmed: 0.15,
  openalex: 0.5,
  crossref: 0.35,
  chembl: 0.1,
  uniprot: 0.1,
  alphafold: 0.05,
  github: 0.4,
};

/**
 * Splits `totalBudget` slots across `enabledSources` proportionally to their
 * domain-weighted priority, using the largest-remainder method (Hamilton's
 * method): guarantees the allocations sum to exactly `totalBudget` and every
 * enabled source gets at least 1 slot whenever totalBudget >= the number of
 * enabled sources — no source can be silently zeroed out by rounding, and no
 * single source can claim the whole budget regardless of processing order.
 */
export function allocateSourceQuotas(
  enabledSources: SourceId[],
  totalBudget: number,
  biomedical: boolean,
): Record<string, number> {
  const result: Record<string, number> = {};
  if (enabledSources.length === 0 || totalBudget <= 0) return result;

  const weights = biomedical ? BIOMEDICAL_WEIGHTS : GENERAL_WEIGHTS;
  // No `?? 1` fallback: the tables are total, so a missing weight is now a
  // compile error rather than a silent 2x-6.7x boost.
  const weightSum = enabledSources.reduce((s, id) => s + weights[id], 0) || enabledSources.length;

  const exact = enabledSources.map((id) => ({ id, value: (totalBudget * weights[id]) / weightSum }));
  let allocated = 0;
  for (const e of exact) {
    result[e.id] = Math.floor(e.value);
    allocated += result[e.id];
  }
  let remainder = totalBudget - allocated;
  const byFraction = [...exact].sort((a, b) => b.value - Math.floor(b.value) - (a.value - Math.floor(a.value)));
  for (let i = 0; remainder > 0 && i < byFraction.length; i++, remainder--) {
    result[byFraction[i].id]++;
  }
  return result;
}
