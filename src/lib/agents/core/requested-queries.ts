import { prisma } from "@/lib/db/prisma";
import { isProcessWork } from "./mechanism-terms";
import { extractTopicTerms } from "@/lib/agents/scientist/relevance-gate";
import { expandRequestedTopic } from "@/lib/agents/scientist/query-variants";

/**
 * One definition of "which follow-up searches does this run still owe?".
 *
 * This lived inside literature.ts, where only the retrieval agent could see
 * it. The supervisor answered the same question with a different, weaker rule
 * — `payload.queries.length > 0` — and the two disagreed in a way that loops:
 * the supervisor sees a recommendation "carrying queries", schedules a
 * retrieval pass, literature finds every one of those queries already in the
 * ToolCall log, issues nothing, stores nothing, and the recommendation is
 * still sitting there next iteration. That is the same no-op retrieval loop
 * that ended run cmt8n5d2j… in max_iterations (11 passes, 10 with zero
 * queries); the `hasNewQueries` escape hatch added to break it left the door
 * open for recommendations that *do* carry queries.
 *
 * Both callers now read the same durable state, so "there is new work" and
 * "work actually gets issued" cannot drift apart.
 */

/** Case/whitespace-insensitive identity for a query string. */
export function normalizeQuery(q: string): string {
  return q.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Turns an agent's prose request into something a keyword index can match.
 *
 * Requested topics arrive as LLM sentences ("Empirical evaluations of
 * bitemporal knowledge graph memory for LLM agents"). Sent verbatim they
 * search badly — GitHub's repository search matches name/description/topics,
 * not full prose, so filler words dilute the signal. extractTopicTerms()
 * already strips stopwords and generic technical filler for the relevance
 * gate; reusing it here keeps one definition of "which words carry meaning".
 * Short requests are passed through untouched — they are already keyword-like.
 */
export function toSearchQuery(topic: string): string {
  const trimmed = topic.trim();
  if (trimmed.split(/\s+/).length <= 6) return trimmed;
  const terms = extractTopicTerms(trimmed, 8);
  return terms.length >= 2 ? terms.join(" ") : trimmed;
}

/**
 * Every search query this run has actually been *answered* on, normalized.
 *
 * `error: null` is load-bearing. logToolCall deliberately writes a row for
 * failed calls too, with `error` populated — that was the fix for the silent
 * 401 postmortem. Counting those rows here turned that fix into a new defect:
 * a query that returned "HTTP 401: Bad credentials" was recorded as already
 * executed, so it was filtered out of every later pass. Fix the token, resume
 * the run, and the 39 queries that never got an answer are never re-issued —
 * and a follow-up request an agent made is retired without ever being served.
 *
 * Issued is not answered. Only rows with no error count.
 */
export async function getExecutedQueries(runId: string): Promise<Set<string>> {
  const executed = await prisma.toolCall.findMany({
    where: { runId, toolName: { endsWith: ".search" }, error: null },
    select: { input: true },
  });
  return new Set(
    executed
      .map((t) => (t.input as { query?: string } | null)?.query)
      .filter((q): q is string => typeof q === "string")
      .map(normalizeQuery),
  );
}

/**
 * The search forms one requested topic expands into — keyword and prose.
 * Different indexes reward opposite shapes, and one extra query is cheaper
 * than betting a follow-up on a guess about which index we are talking to.
 */
export function queryFormsFor(topic: string): string[] {
  return expandRequestedTopic(topic, toSearchQuery(topic));
}

/**
 * Does this recommendation still ask for something we have not searched?
 *
 * Used by the supervisor to decide whether scheduling another retrieval pass
 * can accomplish anything. A recommendation whose queries are all in the
 * ToolCall log is spent, however recently it was emitted.
 */
/**
 * A follow-up request is only a search if a search engine could answer it.
 *
 * Read out of run cmtaax6o2 (2026-08-26) by comparing what agents asked for
 * against what was actually sent to the providers. The requests included:
 *
 *   "No explicit exclusion check against prohibited methods and duplicate
 *    rejected designs"
 *   "No candidate has been assigned a justified evidence class
 *    (REPO_ARTIFACT_VERIFIED, CODE_VERIFIED, EXTERNAL_MEASURED, ...)"
 *   "Explicitly determine whether zero candidates is the correct outcome and
 *    document search coverage/source limitations"
 *
 * Those are the CompletionAssessor correctly naming gaps in the run. They were
 * then posted verbatim to OpenAlex, Crossref, PubMed and GitHub as query
 * strings, which returned nothing, which the supervisor read as "still work to
 * do", which scheduled another pass. Retrieval passes 6 through 13 of that run
 * fetched zero documents each — not filtered out, never found — and the run
 * spent sixteen of its twenty-six steps this way.
 *
 * It is the same mistake as run #3's `["failure", "exactly", "loss", "remedy",
 * "evidence"]`: process vocabulary mistaken for mechanism vocabulary. That was
 * fixed for code-inspection terms and for the recall query; the follow-up
 * request path was left, because nothing had looked at what it actually sent.
 *
 * A gap statement is a real and useful signal — it just belongs in the
 * assessor's verdict, not in a search box.
 */
function isSearchable(q: string): boolean {
  return !isProcessWork(q);
}

export function hasPendingQueries(queries: unknown, executed: Set<string>): boolean {
  if (!Array.isArray(queries)) return false;
  return queries.some(
    (q) =>
      typeof q === "string" &&
      isSearchable(q) &&
      queryFormsFor(q).some((form) => !executed.has(normalizeQuery(form))),
  );
}

/**
 * Follow-up searches requested by earlier agents that this run has not yet
 * executed.
 *
 * Requests live on `recommendation` events (payload.queries); already-executed
 * queries are read back from the durable ToolCall log, so a request is
 * consumed exactly once and a resumed run does not re-issue searches it
 * already paid for.
 */
export async function pendingRequestedQueries(
  runId: string,
): Promise<{ requested: string[]; alreadyRun: Set<string> }> {
  const [events, alreadyRun] = await Promise.all([
    prisma.agentEvent.findMany({
      where: { runId, eventType: "recommendation" },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: { payload: true },
    }),
    getExecutedQueries(runId),
  ]);

  const out: string[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    const qs = (e.payload as { queries?: unknown } | null)?.queries;
    if (!Array.isArray(qs)) continue;
    for (const q of qs) {
      if (typeof q !== "string") continue;
      // Same gate as hasPendingQueries above, and it has to be here too: that
      // one decides whether to schedule another pass, this one decides what
      // the pass actually sends. Filtering in only one of them would either
      // schedule a pass with nothing to search, or send prose the scheduler
      // already knew was not a search.
      if (!isSearchable(q)) continue;
      for (const asQuery of queryFormsFor(q)) {
        const norm = normalizeQuery(asQuery);
        if (!norm || seen.has(norm) || alreadyRun.has(norm)) continue;
        seen.add(norm);
        out.push(asQuery);
      }
    }
  }
  return { requested: out, alreadyRun };
}
