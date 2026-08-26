/**
 * Stagnation detection — is the run still learning anything?
 *
 * The circuit breaker in circuit-breaker.ts answers a different question. It
 * counts *failures*: a task threw, a schema did not parse, a provider timed
 * out. Everything here can be true while every single task succeeds.
 *
 * Validation run #3 spent real money on a retrieval loop that returned no new
 * documents, iteration after iteration, with a green task record throughout.
 * The specific cause was `hasNewQueries` meaning "has queries" rather than
 * "has queries nobody has searched yet", and that is fixed. What is not fixed
 * is the general shape: a loop can succeed its way to nowhere, and nothing in
 * this system notices.
 *
 * Borrowed, as a design, from the ledger in Xiangyue-Zhang/auto-deep-researcher-24x7
 * (Apache-2.0), whose `detect_stagnation` watches a metric trajectory rather
 * than an error count. Reimplemented here rather than ported — theirs tracks a
 * training metric over experiment cycles; ours tracks whether durable knowledge
 * rows grew between completed agent tasks. Two properties of theirs are worth
 * copying exactly and are copied:
 *
 *   1. It is ADVISORY. It returns a verdict and never acts on it. Something
 *      that both measures and decides can be wrong twice for one reason.
 *   2. "Not enough data yet" is a DISTINCT outcome from "not stagnating".
 *      Both carry stagnating: false, and collapsing them would be this
 *      project's recurring bug wearing yet another costume: a run that has
 *      barely started would read as a run confirmed healthy.
 */
import { prisma } from "@/lib/db/prisma";

/**
 * One completed unit of work, with the knowledge counts as they stood when it
 * finished. A "step" is a completed AgentTask, not a supervisor iteration:
 * AgentTask carries `completedAt`, iterations are not stamped on rows, and
 * inventing a mapping between them would put a guess underneath a measurement.
 */
export interface ProgressPoint {
  step: number;
  agentName: string;
  at: Date;
  /** Cumulative, monotone counts of durable knowledge at this moment. */
  sources: number;
  /** Evidence rows that actually point at a retrieved document. */
  groundedEvidence: number;
  hypotheses: number;
}

export interface StagnationVerdict {
  stagnating: boolean;
  /**
   * Always populated, including when stagnating is false. Reading only the
   * boolean is how "we have no data" becomes "everything is fine".
   */
  reason: string;
  /** Consecutive steps whose knowledge counts did not grow. */
  stepsSinceProgress: number;
  /** Steps examined. Below `threshold + 1` no verdict is possible. */
  nPoints: number;
  /** Step number at which knowledge last grew, or null if it never has. */
  lastProgressAtStep: number | null;
  /** What has been accumulated in total, for the message a human reads. */
  totals: { sources: number; groundedEvidence: number; hypotheses: number };
}

/**
 * Consecutive fruitless steps before a run is called stagnant. Three, because
 * a single barren retrieval pass is normal (a provider can legitimately return
 * nothing new), two is a coincidence worth watching, and by three the loop is
 * spending money to reconfirm what it already knows.
 */
const DEFAULT_THRESHOLD_STEPS = 3;

function total(p: ProgressPoint): number {
  return p.sources + p.groundedEvidence + p.hypotheses;
}

/**
 * Pure. Never throws, never reads the clock, never touches the database — a
 * health signal that can itself fail is not a health signal.
 */
export function detectStagnation(
  points: ProgressPoint[],
  opts: { thresholdSteps?: number } = {},
): StagnationVerdict {
  const threshold = opts.thresholdSteps ?? DEFAULT_THRESHOLD_STEPS;
  const empty = { sources: 0, groundedEvidence: 0, hypotheses: 0 };

  if (points.length === 0) {
    return {
      stagnating: false,
      reason: "no completed steps yet — nothing has been measured",
      stepsSinceProgress: 0,
      nPoints: 0,
      lastProgressAtStep: null,
      totals: empty,
    };
  }

  const last = points[points.length - 1];
  const totals = { sources: last.sources, groundedEvidence: last.groundedEvidence, hypotheses: last.hypotheses };

  // A verdict needs at least `threshold` transitions to observe, which takes
  // threshold + 1 points. Saying "not stagnating" before that would be a
  // statement about the data we do not have.
  if (points.length <= threshold) {
    return {
      stagnating: false,
      reason: `only ${points.length} completed step(s) — need more than ${threshold} before stagnation can be judged`,
      stepsSinceProgress: 0,
      nPoints: points.length,
      lastProgressAtStep: null,
      totals,
    };
  }

  let best = total(points[0]);
  let stepsSinceProgress = 0;
  let lastProgressAtStep: number | null = null;

  for (const p of points.slice(1)) {
    if (total(p) > best) {
      best = total(p);
      stepsSinceProgress = 0;
      lastProgressAtStep = p.step;
    } else {
      stepsSinceProgress += 1;
    }
  }

  const stagnating = stepsSinceProgress >= threshold;
  return {
    stagnating,
    reason: stagnating
      ? `no new sources, grounded evidence or hypotheses for ${stepsSinceProgress} consecutive completed step(s)` +
        (lastProgressAtStep === null
          ? " — and none since the run began"
          : ` — last growth at step ${lastProgressAtStep}`)
      : `knowledge grew within the last ${threshold} step(s)`,
    stepsSinceProgress,
    nPoints: points.length,
    lastProgressAtStep,
    totals,
  };
}

/**
 * Rebuilds the trajectory from durable rows. Nothing is stamped at write time
 * specially for this: each completed task is a timestamp, and the counts are
 * "how much did this run know by then". That means the signal survives a
 * restart and can be recomputed for a run that finished months ago.
 *
 * `groundedEvidence` deliberately counts only rows with a sourceDocumentId. In
 * production data, 125 of 127 source-less Evidence rows are `unsupported` —
 * the row's own claim is that nothing backs it. Counting those as knowledge
 * would let a run look productive precisely while it fails to find support.
 */
export async function readProgressTrajectory(runId: string): Promise<ProgressPoint[]> {
  const tasks = await prisma.agentTask.findMany({
    where: { runId, status: "completed", completedAt: { not: null } },
    orderBy: { completedAt: "asc" },
    select: { agentName: true, completedAt: true },
  });
  if (tasks.length === 0) return [];

  const points: ProgressPoint[] = [];
  for (let i = 0; i < tasks.length; i++) {
    const at = tasks[i].completedAt as Date;
    const [sources, groundedEvidence, hypotheses] = await Promise.all([
      prisma.sourceDocument.count({ where: { runId, createdAt: { lte: at } } }),
      prisma.evidence.count({ where: { runId, createdAt: { lte: at }, sourceDocumentId: { not: null } } }),
      prisma.hypothesis.count({ where: { runId, createdAt: { lte: at } } }),
    ]);
    points.push({ step: i + 1, agentName: tasks[i].agentName, at, sources, groundedEvidence, hypotheses });
  }
  return points;
}

/** Convenience for callers that just want the verdict for a run. */
export async function assessRunStagnation(
  runId: string,
  opts: { thresholdSteps?: number } = {},
): Promise<StagnationVerdict> {
  return detectStagnation(await readProgressTrajectory(runId), opts);
}
