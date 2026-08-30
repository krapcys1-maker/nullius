import { prisma } from "@/lib/db/prisma";

/**
 * Evidence freshness: did anything arrive that an earlier stage never saw?
 *
 * Closing the inquiry loop (agents can now request follow-up searches and
 * those searches actually run) created a new hole at the other end. The
 * supervisor gates verification on `verificationPasses === 0`, so once a run
 * has verified anything it never verifies again — and follow-up evidence
 * arrives *after* verification, ranking and evolution have already happened.
 * The result was:
 *
 *     identify gap -> search gap -> evidence arrives -> nobody uses it
 *
 * which is barely better than not searching at all: the run pays for sources
 * that cannot influence any verdict.
 *
 * Staleness is decided on timestamps, not on a model's judgement: a stage is
 * stale when source documents exist that were created after that stage last
 * completed. Deliberately bounded — re-verification is only worth doing while
 * genuinely new material keeps arriving, and an unbounded rule would recreate
 * the assess_completion loop this codebase already fixed once.
 */

/** How many times a run may re-verify because new evidence landed. */
export const MAX_VERIFICATION_PASSES = 3;
/** How many times ranking may be redone because verification changed under it. */
export const MAX_RANKING_PASSES = 3;

export interface StalenessCheck {
  /**
   * True when new material exists AND the stage may still act on it — this is
   * the supervisor's scheduling signal, not a pure statement about the corpus.
   * When the pass budget is spent this is `false` even though new material
   * arrived; `newSourcesSince` and `withinPassBudget` together are what
   * distinguish "nothing new" from "new, but we have stopped looking".
   */
  stale: boolean;
  /**
   * Sources created after the stage last completed, or `null` when no count
   * was performed because the stage has never completed.
   *
   * `null`, not `0`. A zero here used to be returned by the never-ran branch,
   * where nothing had been counted at all — a measurement that was never taken
   * reported as a measurement of none, which is the defect this codebase keeps
   * finding in its own ledgers.
   */
  newSourcesSince: number | null;
  lastCompletedAt: Date | null;
  /** False when the pass budget is exhausted, regardless of new material. */
  withinPassBudget: boolean;
  reason: string;
}

async function lastCompletionOf(runId: string, agentName: string): Promise<{ at: Date | null; passes: number }> {
  const completed = await prisma.agentTask.findMany({
    where: { runId, agentName, status: "completed" },
    select: { completedAt: true, createdAt: true },
  });
  // Reduced in JS rather than by `orderBy: { completedAt: "desc" }` + [0].
  //
  // Postgres sorts DESC as NULLS FIRST, so any completed row whose completedAt
  // is null — the case the `?? createdAt` fallback below exists for, so it is
  // anticipated — sorted to the FRONT and became "the last completion". Every
  // staleness answer for that run was then computed against an arbitrary
  // task's createdAt: too early and the run re-verifies material it has
  // already seen, too late and genuinely new sources are counted as zero and
  // the evidence is never re-verified. Ordering by the column that may be
  // absent is what made the absence decide the answer.
  let at: Date | null = null;
  for (const t of completed) {
    const candidate = t.completedAt ?? t.createdAt;
    if (candidate && (at == null || candidate.getTime() > at.getTime())) at = candidate;
  }
  return { at, passes: completed.length };
}

/**
 * True when source documents arrived after VerificationAgent last completed,
 * so the existing evidence rows were formed without them.
 */
export async function isVerificationStale(runId: string): Promise<StalenessCheck> {
  const { at, passes } = await lastCompletionOf(runId, "VerificationAgent");
  const withinPassBudget = passes < MAX_VERIFICATION_PASSES;

  if (at == null) {
    return {
      stale: false,
      newSourcesSince: null,
      lastCompletedAt: null,
      withinPassBudget,
      reason: "verification has not run yet — the first-pass gate covers this",
    };
  }

  const newSourcesSince = await prisma.sourceDocument.count({
    where: { runId, createdAt: { gt: at } },
  });

  if (newSourcesSince === 0) {
    return { stale: false, newSourcesSince, lastCompletedAt: at, withinPassBudget, reason: "no new sources since verification" };
  }
  if (!withinPassBudget) {
    return {
      stale: false,
      newSourcesSince,
      lastCompletedAt: at,
      withinPassBudget,
      reason: `${newSourcesSince} new source(s) but verification already ran ${passes}x (budget ${MAX_VERIFICATION_PASSES})`,
    };
  }
  return {
    stale: true,
    newSourcesSince,
    lastCompletedAt: at,
    withinPassBudget,
    reason: `${newSourcesSince} source(s) retrieved after the last verification — existing evidence was formed without them`,
  };
}

/**
 * True when verification produced evidence after RankingAgent last completed,
 * so the ranking was decided on a now-superseded evidence base.
 *
 * Keyed on Evidence rows rather than on source documents: ranking only needs
 * redoing if the new sources actually changed the evidence, not merely because
 * something was retrieved.
 */
export async function isRankingStale(runId: string): Promise<StalenessCheck> {
  const { at, passes } = await lastCompletionOf(runId, "RankingAgent");
  const withinPassBudget = passes < MAX_RANKING_PASSES;

  if (at == null) {
    return {
      stale: false,
      newSourcesSince: null,
      lastCompletedAt: null,
      withinPassBudget,
      reason: "ranking has not run yet — the first-pass gate covers this",
    };
  }

  const newEvidenceSince = await prisma.evidence.count({
    where: { runId, createdAt: { gt: at } },
  });

  if (newEvidenceSince === 0) {
    // A counted zero, unlike the never-ran branch above.
    return { stale: false, newSourcesSince: 0, lastCompletedAt: at, withinPassBudget, reason: "no new evidence since ranking" };
  }
  if (!withinPassBudget) {
    return {
      stale: false,
      newSourcesSince: newEvidenceSince,
      lastCompletedAt: at,
      withinPassBudget,
      reason: `${newEvidenceSince} new evidence row(s) but ranking already ran ${passes}x (budget ${MAX_RANKING_PASSES})`,
    };
  }
  return {
    stale: true,
    newSourcesSince: newEvidenceSince,
    lastCompletedAt: at,
    withinPassBudget,
    reason: `${newEvidenceSince} evidence row(s) created after the last ranking — the ranking predates them`,
  };
}
