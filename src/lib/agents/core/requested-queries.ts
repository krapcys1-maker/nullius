import { prisma } from "@/lib/db/prisma";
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

/** Every search query this run has actually issued, normalized. */
export async function getExecutedQueries(runId: string): Promise<Set<string>> {
  const executed = await prisma.toolCall.findMany({
    where: { runId, toolName: { endsWith: ".search" } },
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
export function hasPendingQueries(queries: unknown, executed: Set<string>): boolean {
  if (!Array.isArray(queries)) return false;
  return queries.some(
    (q) => typeof q === "string" && queryFormsFor(q).some((form) => !executed.has(normalizeQuery(form))),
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
