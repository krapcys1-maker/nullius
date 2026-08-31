/**
 * Which ranking rows belong to the LATEST tournament.
 *
 * runRanking ends with a `createMany` writing `rank: i + 1` across the whole
 * field, and nothing supersedes, deletes or marks the previous pass's rows.
 * The Ranking model has no sessionId, no taskId, no passIndex and no
 * supersededAt — the only thing separating one tournament from the next is
 * `createdAt`, and no consumer filtered on it.
 *
 * Run cmtg7821u (V17) ranked three times: 16 rows carrying THREE rank-1
 * entries, written at 19:34:20, 19:43:05 and 19:52:59. Two of the three share
 * a byte-identical rationale ("Elo after 6 round(s)"), so even a human reading
 * the table cannot tell them apart. A consumer ordering by rank got
 * 1,1,1,2,2,2,3,3,3,4 with the intra-rank order left to Postgres: one
 * hypothesis appeared at ranks 1, 2, 3 and 6 in the same ten-line list, and
 * that list went into MetaReview's prompt as "Rankings (Elo)".
 *
 * Three superseded tournaments spliced into one ordered list is not a degraded
 * ranking, it is a fabricated one — and it reads as authoritative precisely
 * because rank order looks like rank order.
 *
 * A PURE FUNCTION over rows the caller already fetched, deliberately. The
 * first version issued its own `findFirst` to locate the newest timestamp,
 * which meant a second database round trip at every call site and a new method
 * on every prisma mock in the suite. Filtering in memory needs neither, and
 * the row sets here are small — one tournament is the hypothesis field.
 *
 * Scoping by newest `createdAt` is chosen over adding a column: it needs no
 * migration and is correct as long as one pass writes its rows in a single
 * createMany, which it does. If ranking ever writes in batches this needs a
 * real tournament id — that is the condition to watch, not the timestamp.
 */
export function latestTournamentOnly<T extends { createdAt: Date }>(rows: T[]): T[] {
  if (rows.length === 0) return rows;
  let newest = rows[0].createdAt.getTime();
  for (const r of rows) {
    const t = r.createdAt.getTime();
    if (t > newest) newest = t;
  }
  return rows.filter((r) => r.createdAt.getTime() === newest);
}

/**
 * How many distinct tournaments the given rows span.
 *
 * Exists so a caller can report "these rankings come from N passes" rather
 * than silently discarding the others: dropping superseded rows is right, and
 * dropping them without anyone able to notice is how this table came to hold
 * three rank-1 entries unremarked for the life of a run.
 */
export function tournamentCount<T extends { createdAt: Date }>(rows: T[]): number {
  return new Set(rows.map((r) => r.createdAt.getTime())).size;
}
