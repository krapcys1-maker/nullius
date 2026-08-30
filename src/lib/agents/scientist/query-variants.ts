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

import { isProcessWork } from "@/lib/agents/core/mechanism-terms";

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
 * Interleave the angle buckets so the first `n` items of the result contain
 * `n` DIFFERENT angles rather than the first `n` items of whichever bucket
 * happens to be longest.
 *
 * The flat concatenation this replaces read `[...synonyms, ...families,
 * symptom, ...crosses]` and then `.slice(0, perMode)`. That looks fair only
 * when the bucket sizes happen to fit under the cap. They do not in the call
 * this module actually serves: scripts/start-arr-…-validation-v15.ts runs
 * `buildQueryPlan(FAILURE_MODES, 5, 15)` against specs carrying four synonyms
 * and three mechanism families each, so every one of the three failure modes
 * resolved to `4 synonyms + 1 mechanism family` — no symptom query, no
 * cross-product, and two of three mechanism families discarded, for all three
 * modes, silently.
 *
 * That is the whole defect this module was written to prevent, arriving
 * through the cap instead of through the ordering: a search issued in one
 * vocabulary, returning nothing, read as an absence of prior art. Round-robin
 * makes `perMode` buy breadth, which is the thing that was being paid for.
 */
function interleave(buckets: string[][]): string[] {
  const out: string[] = [];
  const longest = Math.max(0, ...buckets.map((b) => b.length));
  for (let i = 0; i < longest; i++) {
    for (const b of buckets) {
      if (i < b.length) out.push(b[i]);
    }
  }
  return out;
}

/**
 * Builds query variants for one failure mode across four angles. `perMode`
 * caps how many survive, so a many-mode request can't blow past a provider's
 * rate limits.
 *
 * Every variant is passed through `isProcessWork()` — the same gate
 * literature.ts applies immediately before dispatch. Not defensive
 * duplication: without it the two disagree, and the disagreement is silent in
 * the direction that matters. `buildQueryPlan`'s output is written into
 * `constraints.retrievalPlan.queries` at run creation and recorded as the
 * run's "Retrieval plan" decision memory, so a variant the pre-dispatch gate
 * will drop is a query the run's durable record claims to have planned and no
 * provider is ever asked. Two of the three symptoms in the v15 launch script
 * are process-work by this codebase's own filter ("no session dates or
 * temporal relations survive extraction…" matches `/^no\s+\w+/i`), so this is
 * a live case, not a hypothetical: filtering here keeps the recorded plan
 * equal to the executed plan.
 *
 * Throws rather than degrading. A spec that yields nothing but its own coined
 * name is a broken spec, and the coined name is documented above as the least
 * likely phrasing to match anything outside this system — returning it alone
 * is precisely the "found no prior art" illusion. These specs are authored by
 * hand in launch scripts and this runs before `createRun`, so failing loudly
 * here costs nothing and stops the run before it is created.
 */
export function buildQueryVariants(spec: FailureModeQuerySpec, perMode = 6): string[] {
  if (!Number.isInteger(perMode) || perMode < 1) {
    throw new Error(`buildQueryVariants: perMode must be a positive integer, got ${perMode}`);
  }
  const humanName = spec.id.toLowerCase().replace(/_/g, " ");
  const searchable = (xs: string[]) => xs.filter((q) => typeof q === "string" && !isProcessWork(q));

  // Ordered within each bucket by how likely that phrasing is to match real
  // prior art. Synonyms lead the round: they are the terms papers and
  // repositories actually use, and a coined internal name is the *least*
  // likely phrasing to appear anywhere outside this system — putting it first
  // is what made a tight cap spend its whole query budget on a name nobody
  // else uses, which is the search half of the 2026-08-25 incident.
  const productive = interleave([
    // 1. Terms the literature/code actually uses.
    searchable(spec.synonyms),
    // 2. Mechanism families that plausibly address it.
    searchable(spec.mechanismFamilies),
    // 3. The observable symptom, in descriptive language.
    searchable([spec.symptom]),
    // 4. Cross-products: mechanism family grounded in domain vocabulary.
    searchable(spec.mechanismFamilies.slice(0, 2).map((m) => `${m} ${spec.synonyms[0] ?? humanName}`)),
  ]);

  const productiveQueries = dedupeQueries(productive);
  if (productiveQueries.length === 0) {
    throw new Error(
      `buildQueryVariants: spec "${spec.id}" produced no searchable query from its synonyms, ` +
        `mechanism families or symptom, so the only remaining phrasing is the coined name ` +
        `"${humanName}" — which is the phrasing this module exists to avoid searching alone. ` +
        `Give the spec at least one synonym or mechanism family that isProcessWork() accepts.`,
    );
  }

  // 5. The system's own name for the problem — appended after the round-robin,
  //    never inside it, so it stays the lowest-yield tail item it is
  //    documented to be rather than winning a slot in the first round.
  return dedupeQueries([...productiveQueries, ...searchable([humanName])]).slice(0, perMode);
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

/**
 * Flattens several failure modes into one query list, round-robin so no single
 * mode starves the others.
 *
 * `totalCap` below the number of specs would guarantee that at least one
 * failure mode is never searched at all, while the returned plan looks like a
 * full plan — the caller has no way to tell a mode that found nothing from a
 * mode that was never asked. Refused rather than truncated.
 */
export function buildQueryPlan(specs: FailureModeQuerySpec[], perMode = 6, totalCap = 18): string[] {
  if (specs.length === 0) {
    throw new Error("buildQueryPlan: no failure-mode specs given; an empty query plan is not a plan");
  }
  if (!Number.isInteger(totalCap) || totalCap < specs.length) {
    throw new Error(
      `buildQueryPlan: totalCap ${totalCap} cannot cover ${specs.length} failure mode(s) — ` +
        `at least one mode would be dropped from the plan without saying so`,
    );
  }
  const perModeQueries = specs.map((s) => buildQueryVariants(s, perMode));
  const out: string[] = [];
  for (let i = 0; i < perMode; i++) {
    for (const queries of perModeQueries) {
      if (queries[i]) out.push(queries[i]);
    }
  }
  const plan = dedupeQueries(out).slice(0, totalCap);

  // Cross-spec dedupe can retire a mode's rank-0 query against an identical one
  // from an earlier mode, so "every mode got a slot" is not implied by the
  // round-robin alone. Checked, not assumed.
  const covered = new Set(plan.map((q) => q.toLowerCase()));
  const starved = specs.filter((s, i) => !perModeQueries[i].some((q) => covered.has(q.toLowerCase())));
  if (starved.length > 0) {
    throw new Error(
      `buildQueryPlan: failure mode(s) ${starved.map((s) => s.id).join(", ")} contributed no query to the ` +
        `final plan of ${plan.length} — they would be reported on without ever being searched. ` +
        `Raise totalCap or give them distinct synonyms.`,
    );
  }
  return plan;
}
