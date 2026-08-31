import { describe, it, expect } from "vitest";
import { latestTournamentOnly, tournamentCount } from "@/lib/agents/core/ranking-tournament";

/**
 * A run that ranks more than once must not present its tournaments as one list.
 *
 * runRanking ends with a createMany writing `rank: i + 1` across the whole
 * field, and nothing supersedes, deletes or marks the previous pass's rows.
 * The Ranking model has no sessionId, no taskId, no passIndex and no
 * supersededAt, so `createdAt` is the only thing separating one tournament
 * from the next — and no consumer filtered on it.
 *
 * Run cmtg7821u (V17) ranked three times: sixteen rows carrying THREE rank-1
 * entries. Ordering by rank produced 1,1,1,2,2,2,3,3,3,4 with the intra-rank
 * order left to Postgres, and one hypothesis appeared at ranks 1, 2, 3 and 6
 * in the same ten-line list. That list went into MetaReview's prompt as
 * "Rankings (Elo)", into the run page, and into durable compaction memory.
 *
 * Three superseded tournaments spliced into one ordered list is not a degraded
 * ranking. It is a fabricated one, and it reads as authoritative precisely
 * because rank order looks like rank order.
 */

function row(hypothesisId: string, rank: number, at: string) {
  return { hypothesisId, rank, eloScore: 1000 + rank, createdAt: new Date(at) };
}

/** Three tournaments, exactly the shape V17 stored. */
const THREE_PASSES = [
  row("h1", 1, "2026-08-30T19:34:20.165Z"),
  row("h2", 2, "2026-08-30T19:34:20.165Z"),
  row("h2", 1, "2026-08-30T19:43:05.567Z"),
  row("h3", 2, "2026-08-30T19:43:05.567Z"),
  row("h3", 1, "2026-08-30T19:52:59.124Z"),
  row("h1", 2, "2026-08-30T19:52:59.124Z"),
];

describe("ranking rows scoped to one tournament", () => {
  it("returns only the newest pass", () => {
    const current = latestTournamentOnly(THREE_PASSES);
    expect(current).toHaveLength(2);
    expect(current.map((r) => r.hypothesisId).sort()).toEqual(["h1", "h3"]);
  });

  it("leaves exactly one row at each rank", () => {
    // The defect in its observable form: an unscoped list has three rank-1
    // rows, and a reader taking "the top-ranked hypothesis" gets whichever
    // Postgres returned first.
    const current = latestTournamentOnly(THREE_PASSES);
    const rank1 = current.filter((r) => r.rank === 1);
    expect(rank1).toHaveLength(1);
    expect(THREE_PASSES.filter((r) => r.rank === 1)).toHaveLength(3);
  });

  it("does not let one hypothesis occupy several ranks at once", () => {
    const current = latestTournamentOnly(THREE_PASSES);
    const ids = current.map((r) => r.hypothesisId);
    expect(new Set(ids).size).toBe(ids.length);
    // Unscoped, h1 sits at both rank 1 and rank 2.
    const unscopedH1 = THREE_PASSES.filter((r) => r.hypothesisId === "h1").map((r) => r.rank);
    expect(unscopedH1.length).toBeGreaterThan(1);
  });

  it("counts the tournaments, so the dropped passes are not invisible", () => {
    // Dropping superseded rows is right. Dropping them without anyone able to
    // notice is how this table held three rank-1 entries unremarked for the
    // life of a run.
    expect(tournamentCount(THREE_PASSES)).toBe(3);
  });

  it("passes a single tournament through untouched", () => {
    // Over-correction guard: the ordinary case must not lose rows.
    const single = [row("h1", 1, "2026-08-30T19:34:20.165Z"), row("h2", 2, "2026-08-30T19:34:20.165Z")];
    expect(latestTournamentOnly(single)).toHaveLength(2);
    expect(tournamentCount(single)).toBe(1);
  });

  it("handles a run that never ranked", () => {
    expect(latestTournamentOnly([])).toEqual([]);
    expect(tournamentCount([])).toBe(0);
  });
});
