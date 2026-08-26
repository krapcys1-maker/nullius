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
  stale: boolean;
  /** Sources created after the stage last completed. */
  newSourcesSince: number;
  lastCompletedAt: Date | null;
  /** False when the pass budget is exhausted, regardless of new material. */
  withinPassBudget: boolean;
  reason: string;
}

async function lastCompletionOf(runId: string, agentName: string): Promise<{ at: Date | null; passes: number }> {
  const completed = await prisma.agentTask.findMany({
    where: { runId, agentName, status: "completed" },
    orderBy: { completedAt: "desc" },
    select: { completedAt: true, createdAt: true },
  });
  return {
    at: completed[0]?.completedAt ?? completed[0]?.createdAt ?? null,
    passes: completed.length,
  };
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
      newSourcesSince: 0,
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
      newSourcesSince: 0,
      lastCompletedAt: null,
      withinPassBudget,
      reason: "ranking has not run yet — the first-pass gate covers this",
    };
  }

  const newEvidenceSince = await prisma.evidence.count({
    where: { runId, createdAt: { gt: at } },
  });

  if (newEvidenceSince === 0) {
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
