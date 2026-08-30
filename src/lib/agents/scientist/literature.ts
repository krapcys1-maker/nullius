import { prisma } from "@/lib/db/prisma";
import { writeMemory } from "@/lib/agents/core/memory";
import { emitEvent } from "@/lib/agents/core/events";
import { logToolCall } from "@/lib/tools/registry";
import {
  SOURCE_REGISTRY,
  DEFAULT_SOURCE_CONFIG,
  dedupeDocuments,
  type SourceId,
} from "@/lib/sources";
import type { NormalizedDocument } from "@/lib/sources/types";
import type { AgentInvocation, AgentExecResult } from "./context";
import { isLikelyBiomedical, allocateSourceQuotas } from "./retrieval-policy";
import { filterByRelevance } from "./relevance-gate";
import { assessSourceCoverage, type RetrievalPassRecord } from "@/lib/agents/core/source-coverage";
import {
  pendingRequestedQueries,
  executedFor,
  isPendingForAnyProvider,
  normalizeQuery,
} from "@/lib/agents/core/requested-queries";
import { isProcessWork } from "@/lib/agents/core/mechanism-terms";

interface LitRetrievalOutput {
  retrieved: number;
  storedNew: number;
  sourcesAttempted: string[];
  sourceFailures: { source: string; message: string }[];
  totalSourcesInRun: number;
  /** Diagnostics — pilot v0 remediation item #8 ("diversity gate"). */
  domainClassification: "biomedical" | "general";
  quotasByProvider: Record<string, number>;
  sourceCountByProvider: Record<string, number>;
  duplicateCount: number;
  /** Enabled + queried sources that returned zero documents. */
  providerStarvation: string[];
  /** Documents dropped by the relevance gate before ever reaching SourceDocument. */
  irrelevantCount: number;
  /**
   * This pass's own per-provider outcome. Read back by source-coverage.ts to
   * derive run-wide coverage, so "where we looked" survives in durable state.
   */
  providerCoverage: RetrievalPassRecord[];
  /** Providers skipped because an earlier pass already covered them. */
  skippedAsCovered: string[];
}

// github is disabled by default (DEFAULT_SOURCE_CONFIG) — listing it here
// only means a run that explicitly opts in (sourceConfig.github.enabled)
// gets queried; it changes nothing for runs that don't. Exported so tests
// can assert on membership directly (a plain array literal, unlike
// SOURCE_REGISTRY/DEFAULT_SOURCE_CONFIG, isn't exhaustiveness-checked by
// their Record<SourceId, ...> types, so tsc won't catch a missing entry).
export const LIT_SOURCES: SourceId[] = ["pubmed", "openalex", "crossref", "github"];

/**
 * Upper bound on queries executed per retrieval pass. Spend is already bounded
 * by each provider's document quota; this only stops a pathological plan from
 * issuing unlimited API calls.
 */
export const MAX_QUERIES_PER_PASS = 20;

/**
 * Last-resort shortening for a query the process-work filter rejected only for
 * being long — a research goal used as its own query, typically. Keeps the
 * opening clause, which carries the topic, and drops the instructions that
 * follow it. Better than sending 2000 characters to four search APIs, and much
 * better than sending nothing.
 */
function toShortQuery(q: string): string {
  const firstSentence = (q.split(/[.\n]/)[0] ?? "").trim();
  const head = firstSentence.length > 0 ? firstSentence : q;
  if (head.length <= 200) return head;
  const cut = head.lastIndexOf(" ", 200);
  return head.slice(0, cut > 0 ? cut : 200);
}

/**
 * LiteratureRetrievalAgent
 *
 * Reads the initializer's retrieval plan (queries + sources), executes them
 * across enabled literature databases, deduplicates by DOI/PMID/title, and
 * persists new SourceDocument rows.
 *
 * Honors `run.maxSources` as a global cap so a runaway plan can't blow past
 * the budget. Within that cap, each enabled source gets a *reserved* share
 * (see retrieval-policy.ts) instead of a shared first-come-first-served
 * pool — pilot v0 let PubMed alone consume the entire budget before
 * OpenAlex/Crossref were ever queried. See
 * docs/postmortems/2026-08-24-pilot-v0.md and
 * docs/postmortems/2026-08-24-pilot-v0-remediation.md.
 */
export async function runLiteratureRetrieval(ctx: AgentInvocation): Promise<AgentExecResult<LitRetrievalOutput>> {
  const cfg = (ctx.run.sourceConfig as Record<string, { enabled?: boolean; maxResults?: number }> | null) ?? {};
  const constraints = (ctx.run.constraints as Record<string, unknown> | null) ?? {};
  const retrievalPlan = (constraints?.retrievalPlan ?? null) as { queries?: string[]; sources?: string[] } | null;

  // Hoisted above the query planning below because "already searched" is a
  // per-provider question, and answering it needs to know which providers are
  // in play. It depends on nothing but `cfg`.
  const allEnabled = LIT_SOURCES.filter((sid) => {
    const sCfg = { ...DEFAULT_SOURCE_CONFIG[sid], ...(cfg?.[sid] ?? {}) };
    return sCfg.enabled;
  });

  // Follow-up searches requested by earlier agents (Reflection's
  // `retrievalNeeded`, Proximity's underexplored areas) that this run has not
  // executed yet. This is the inquiry loop: an agent says "to judge this I
  // need evidence on X", and X actually gets searched. Previously these
  // topics reached the supervisor as prose and were dropped, so every later
  // pass re-ran the original plan and found nothing new.
  const { requested: requestedQueries, executed } = await pendingRequestedQueries(ctx.run.id, allEnabled);

  const planQueries: string[] =
    retrievalPlan?.queries && Array.isArray(retrievalPlan.queries) && retrievalPlan.queries.length > 0
      // Was slice(0, 6): a plan of 15 targeted queries was silently truncated to
      // its first 6, so the most specific ones never ran no matter how the
      // per-provider quota was tuned. Observed across both validation runs
      // (cmt8km141…, cmt8n5d2j…): exactly 6 github queries issued from a 15-query
      // plan. The real cost ceiling is the per-provider document quota below,
      // which already bounds spend; truncating the query list on top of it only
      // discards search breadth. Kept generous rather than unbounded so a
      // pathological plan still cannot issue unlimited API calls.
      ? (retrievalPlan.queries as string[]).slice(0, MAX_QUERIES_PER_PASS)
      : [ctx.run.normalizedGoal ?? ctx.run.researchGoal];

  // Requested follow-ups lead: they are the questions the run discovered it
  // could not answer, so they are worth more than re-running the opening plan.
  // Plan queries already issued in an earlier pass are dropped — re-issuing
  // them costs API calls whose results are then discarded by the dedupe
  // below, and it lets the opening plan crowd the follow-ups out of
  // MAX_QUERIES_PER_PASS. A first pass has an empty log, so nothing is lost.
  //
  // "Already issued" is per provider. Read run-wide it meant a query pubmed
  // answered was retired for github too, so the pass the supervisor scheduled
  // precisely to cover github found nothing left to ask and issued zero calls
  // — and github stayed uncovered, forever.
  const freshPlanQueries = planQueries.filter((q) => isPendingForAnyProvider(executed, allEnabled, q));
  // The last gate before anything reaches a search engine, and deliberately a
  // second one: pendingRequestedQueries() already drops process prose on the
  // way in, and run cmtairyfb (V6, 2026-08-27) still executed three of these:
  //
  //   "Classify each surviving candidate with one evidence class from
  //    REPO_ARTIFACT_VERIFIED, CODE_VERIFIED, ..."
  //   "Produce final zero candidates if no candidate reaches CODE_VERIFIED..."
  //
  // isProcessWork() recognises all three — one contains REPO_ARTIFACT_VERIFIED,
  // which is literally in its marker list — so detection was never the problem.
  // They are absent from the run's 15-query retrieval plan, so they arrived by
  // some path neither of the two request-side filters covers.
  //
  // Rather than hunt that path, filter where every query converges regardless
  // of origin. A query that cannot be answered by a search engine has no
  // business being sent to four of them, whatever produced it.
  const candidates = [...new Set([...requestedQueries, ...freshPlanQueries])];
  const searchable = candidates.filter((q) => !isProcessWork(q));
  // Filtering everything out is not the same as having nothing to search, and
  // treating it that way would replace one silent failure with another.
  //
  // isProcessWork() also rejects anything over MAX_QUERY_CHARS, on the sound
  // grounds that a 200-character "query" is an instruction. But when a run has
  // no retrieval plan, planQueries falls back to the research goal itself,
  // which is long by nature — so the filter ate the only query and the pass
  // searched nothing. Caught by tests/relevance-gate.test.ts within minutes of
  // the filter being added; it would have looked exactly like the starvation
  // the filter was written to cure.
  // The fallback exists for one case only: a candidate rejected purely for
  // being longer than MAX_QUERY_CHARS, which shortening genuinely fixes. It
  // used to send EVERY rejected candidate when none survived, merely
  // truncated — so a plan full of checklist prose was posted verbatim to
  // PubMed, OpenAlex, Crossref and GitHub, and whatever came back was stored
  // as citable corpus. That is the leak this filter exists to stop, arriving
  // through the escape hatch added to fix the opposite failure.
  //
  // Re-checking the shortened form is the whole point: "Document screening
  // against every forbidden design and exclude candidates relying on
  // fine-tuning..." still matches isProcessWork() at 200 characters.
  const rescued = searchable.length > 0 ? [] : candidates.map(toShortQuery).filter((q) => !isProcessWork(q));
  const queries = (searchable.length > 0 ? searchable : rescued).slice(0, MAX_QUERIES_PER_PASS);

  const attempted: string[] = [];
  const failures: { source: string; message: string }[] = [];
  const collected: NormalizedDocument[] = [];
  const sourceCountByProvider: Record<string, number> = {};

  const currentTotal = await prisma.sourceDocument.count({ where: { runId: ctx.run.id } });
  const remainingBudget = Math.max(0, ctx.run.maxSources - currentTotal);
  if (remainingBudget === 0) {
    await emitEvent({
      runId: ctx.run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "LiteratureRetrievalAgent",
      eventType: "info",
      title: "Source budget reached",
      message: `maxSources=${ctx.run.maxSources} already met by ${currentTotal} stored documents.`,
    });
    return {
      output: {
        retrieved: 0,
        storedNew: 0,
        sourcesAttempted: [],
        sourceFailures: [],
        totalSourcesInRun: currentTotal,
        domainClassification: isLikelyBiomedical(ctx.run) ? "biomedical" : "general",
        quotasByProvider: {},
        sourceCountByProvider: {},
        duplicateCount: 0,
        providerStarvation: [],
        irrelevantCount: 0,
        providerCoverage: [],
        skippedAsCovered: [],
      },
      summary: `Source budget reached (${currentTotal}/${ctx.run.maxSources}). No new fetches.`,
    };
  }

  // Only query providers that still need coverage. A provider that already
  // completed a real pass isn't re-queried (no re-paying for the same corpus),
  // but one that was never run — or that failed — still is. Providers required
  // by an evidence class are always included even if a prior pass predates
  // them, which is exactly the case a bare pass-count missed.
  const priorCoverage = await assessSourceCoverage(ctx.run);
  const alreadyCompleted = new Set(
    priorCoverage.coverage.filter((c) => c.completed).map((c) => c.provider),
  );
  // "Covered" means every planned query has been put to that provider — not
  // that the provider can never be asked anything again. When earlier agents
  // have requested genuinely new searches, every enabled provider is back in
  // play: skipping them would silently discard the run's own follow-up
  // questions, which is the failure this inquiry loop exists to prevent.
  const enabledSources =
    requestedQueries.length > 0 ? allEnabled : allEnabled.filter((sid) => !alreadyCompleted.has(sid));
  const skippedAsCovered = allEnabled.filter((sid) => alreadyCompleted.has(sid));

  const biomedical = isLikelyBiomedical(ctx.run);
  const quotas = allocateSourceQuotas(enabledSources, remainingBudget, biomedical);

  // Per-provider outcome for this pass, persisted into this task's output so
  // coverage is derivable from durable state rather than re-inferred.
  const providerCoverage: RetrievalPassRecord[] = [];

  for (const sid of enabledSources) {
    const sCfg = { ...DEFAULT_SOURCE_CONFIG[sid], ...(cfg?.[sid] ?? {}) };
    const sourceQuota = quotas[sid] ?? 0;
    attempted.push(sid);
    sourceCountByProvider[sid] = 0;
    if (sourceQuota <= 0) continue;

    // What THIS provider still owes an answer on. The pass-level `queries`
    // list is deliberately unfiltered by execution history: filtering it once,
    // run-wide, is what let a query pubmed had already answered be struck off
    // github's list as well, so a pass scheduled to cover github issued zero
    // calls and the run looped until max_iterations. A failed call is not an
    // answer (getExecutedQueries excludes rows with an error), so a provider
    // that 401'd on all 15 plan queries still owes all 15.
    const answeredHere = executedFor(executed, sid);
    const providerQueries = queries.filter((q) => !answeredHere.has(normalizeQuery(q)));

    // Spread the quota across ALL planned queries instead of letting the first
    // few consume it. Observed 2026-08-25 (run cmt8km141000112fai51s73i9):
    // github had a 15-doc quota and 15 planned queries, but the first three
    // generic queries returned 15 low-signal repos and the loop broke — so the
    // 12 remaining, far more specific queries ("personalized pagerank
    // retrieval", "multi-hop retrieval", "temporal knowledge graph memory")
    // never ran at all. Code search especially returns noise for broad terms,
    // so a document-count cap silently trades away precision for whatever
    // happened to be queried first. For prior-art discovery breadth beats
    // depth: every query deserves at least one shot.
    const perQueryMax = Math.max(1, Math.ceil(sourceQuota / Math.max(1, providerQueries.length)));

    let providerFailure: string | undefined;
    let queriesIssued = 0;
    for (const q of providerQueries) {
      if (sourceCountByProvider[sid] >= sourceQuota) break;
      queriesIssued++;
      const max = Math.min(sCfg.maxResults ?? 20, perQueryMax, sourceQuota - sourceCountByProvider[sid]);
      try {
        const result = await logToolCall(
          {
            runId: ctx.run.id,
            sessionId: ctx.session.id,
            taskId: ctx.task.id,
            agentName: "LiteratureRetrievalAgent",
          },
          `${sid}.search`,
          { query: q, limit: max },
          () => SOURCE_REGISTRY[sid].search({ query: q, limit: max }),
        );
        for (const f of result.failures) {
          failures.push(f);
          // A provider-level failure (rate limit, auth, network) must not be
          // reported as "searched and found nothing" — that's precisely the
          // conflation that let a coverage hole look like a research result.
          providerFailure ??= f.message;
        }
        for (const d of result.documents) {
          collected.push(d);
          sourceCountByProvider[sid]++;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push({ source: sid, message });
        providerFailure ??= message;
      }
    }

    // "Completed" must mean work happened, not merely that no failure was
    // seen. It used to be the default — true unless a failure was observed —
    // and the query loop can run zero times, because `queries` is filtered
    // against everything already in the ToolCall log. So: pass 1 issues 15
    // github searches, all 401, provider correctly marked failed; the
    // supervisor schedules a retry; pass 2 finds every query already
    // "executed", issues nothing, observes no failure, and records
    // `completed: true`. Completion is sticky across passes, so coverage then
    // reports COMPLETE for a provider that never once answered — and
    // MetaReview is told every required source was searched.
    //
    // A provider that failed at all is failed, even if one query slipped
    // through: 14 auth failures and one lucky hit is not a searched provider.
    const failed = Boolean(providerFailure);
    providerCoverage.push({
      provider: sid,
      attempted: true,
      completed: !failed && queriesIssued > 0,
      failed,
      failureReason: providerFailure,
      documentsFound: sourceCountByProvider[sid] ?? 0,
      queriesIssued,
    });
  }

  const providerStarvation = attempted.filter((sid) => (sourceCountByProvider[sid] ?? 0) === 0);

  const fresh = dedupeDocuments(collected);
  const duplicateCount = collected.length - fresh.length;

  // Relevance gate: drop documents that merely share generic technical
  // vocabulary with the goal (see relevance-gate.ts for why a GIS paper or
  // a chemistry/LLM review can otherwise pass as "agent memory" evidence)
  // before they ever reach SourceDocument. Topic vocabulary comes from the
  // run's own goal + domain + retrieval-plan queries — never a hardcoded
  // domain list, so this doesn't penalize runs that are genuinely about
  // biomedical/chemistry topics.
  const topicText = [ctx.run.normalizedGoal ?? ctx.run.researchGoal, ctx.run.domain ?? "", queries.join(" ")].join(
    " ",
  );
  const relevanceResult = filterByRelevance(topicText, fresh, ctx.run.domain ?? undefined);
  const relevantDocs = relevanceResult.relevant;
  const irrelevantCount = relevanceResult.rejected.length;

  // Filter against already-stored docs for this run (by DOI / PMID / title).
  const existing = await prisma.sourceDocument.findMany({
    where: { runId: ctx.run.id },
    select: { doi: true, pmid: true, title: true },
  });
  const seenDoi = new Set(existing.map((e) => e.doi?.toLowerCase()).filter(Boolean) as string[]);
  const seenPmid = new Set(existing.map((e) => e.pmid).filter(Boolean) as string[]);
  const seenTitle = new Set(existing.map((e) => e.title.toLowerCase().trim()));

  const toInsert = relevantDocs.filter((d) => {
    if (d.doi && seenDoi.has(d.doi.toLowerCase())) return false;
    if (d.pmid && seenPmid.has(d.pmid)) return false;
    if (!d.doi && !d.pmid && seenTitle.has(d.title.toLowerCase().trim())) return false;
    return true;
  });

  if (toInsert.length > 0) {
    await prisma.sourceDocument.createMany({
      data: toInsert.map((d) => ({
        runId: ctx.run.id,
        sourceType: d.sourceType,
        title: d.title.slice(0, 1000),
        authors: (d.authors ?? []) as unknown as object,
        abstract: d.abstract?.slice(0, 12_000),
        url: d.url?.slice(0, 1000),
        doi: d.doi?.slice(0, 200),
        pmid: d.pmid?.slice(0, 50),
        year: d.year,
        raw: d.raw as unknown as object,
      })),
    });
  }

  const total = await prisma.sourceDocument.count({ where: { runId: ctx.run.id } });
  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "source_summary",
    title: `Retrieved ${toInsert.length} new sources (${total} total)`,
    content: toInsert
      .slice(0, 30)
      .map((d) => `- ${d.sourceType.toUpperCase()} ${d.year ?? "n.d."} — ${d.title.slice(0, 240)}`)
      .join("\n"),
    payload: { queries, sources: attempted, failures, domainClassification: biomedical ? "biomedical" : "general", quotas },
    importanceScore: 0.55,
  });

  await emitEvent({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    taskId: ctx.task.id,
    agentName: "LiteratureRetrievalAgent",
    eventType: "info",
    title: "Retrieval diversity diagnostics",
    message: `domain=${biomedical ? "biomedical" : "general"} quotas=${JSON.stringify(quotas)} collected=${JSON.stringify(sourceCountByProvider)} duplicates=${duplicateCount} irrelevant=${irrelevantCount}${providerStarvation.length > 0 ? ` starved=${providerStarvation.join(",")}` : ""}`,
    payload: {
      domainClassification: biomedical ? "biomedical" : "general",
      quotasByProvider: quotas,
      sourceCountByProvider,
      duplicateCount,
      providerStarvation,
      irrelevantCount,
      topicTerms: relevanceResult.topicTerms,
      rejectedSample: relevanceResult.rejected.slice(0, 10).map((r) => ({ title: r.document.title, matchedTerms: r.matchedTerms })),
    },
  });

  const recommendations =
    toInsert.length < 5 && total < ctx.run.maxSources
      ? [
          {
            kind: "phase" as const,
            target: "literature_retrieval",
            rationale: "Few new sources retrieved; consider another retrieval pass with different queries.",
            fromAgent: "LiteratureRetrievalAgent",
          },
        ]
      : [];

  return {
    output: {
      retrieved: relevantDocs.length,
      storedNew: toInsert.length,
      sourcesAttempted: attempted,
      sourceFailures: failures,
      totalSourcesInRun: total,
      domainClassification: biomedical ? "biomedical" : "general",
      quotasByProvider: quotas,
      sourceCountByProvider,
      duplicateCount,
      providerStarvation,
      irrelevantCount,
      providerCoverage,
      skippedAsCovered,
    },
    summary: `${toInsert.length} new sources stored (${total}/${ctx.run.maxSources}) across ${attempted.join(", ")}.`,
    recommendations,
  };
}
