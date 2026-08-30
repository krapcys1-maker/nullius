/**
 * External cost-guard for a single research run — defense in depth on top of
 * the in-process maxModelCostUsd budget gate in harness.ts.
 *
 * The in-process gate only checks between supervisor ticks, so a single
 * multi-call agent step (e.g. RankingAgent's debate rounds) could in theory
 * push spend past maxModelCostUsd before the next check fires. This script
 * polls actual DB cost independently and force-cancels the run if spend ever
 * reaches a hard ceiling, regardless of what the harness is doing.
 *
 * Usage: pnpm tsx scripts/cost-guard.ts <runId> [hardCeilingUsd] [pollMs]
 * Not part of the app — a standalone babysitting script for supervised runs.
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { DEFAULTS, getModelCostUsd, cancelRun } from "../src/lib/runs/service";

const TERMINAL_STATUSES = ["completed", "completed_with_limit", "failed", "cancelled"];

/**
 * How long the guard keeps watching, as a multiple of the run's own runtime
 * limit, plus a fixed grace period.
 *
 * This used to be `MAX_POLLS = 400`, a count with no relationship to anything
 * the run was allowed to do: at the default 20s interval it expired after 133
 * minutes, while the default maxRuntimeMinutes is 180. The guard therefore
 * stopped watching 47 minutes before the run was even entitled to finish,
 * printed a warning, and exited 0 — leaving the run it exists to bound running
 * with no external ceiling at all, and leaving a console log that reads exactly
 * like a completed watch. An external guard that gives up quietly is worse than
 * no guard, because someone believes it is there.
 *
 * The bound is now derived from the run's own maxRuntimeMinutes so it cannot
 * expire before the run legitimately can, and reaching it is a hard failure
 * (non-zero exit, explicit "UNGUARDED" message), not a return.
 */
const DEADLINE_RUNTIME_FACTOR = 2;
const DEADLINE_GRACE_MS = 10 * 60_000;

/**
 * How many polls in a row may fail to read the database before the guard
 * admits it is not guarding anything.
 *
 * A single transient Postgres error used to propagate out of the loop, through
 * main().catch, into process.exit(1) — killing the external ceiling and leaving
 * the run spending with nothing watching it. That is precisely the outcome the
 * deadline rewrite above exists to prevent, reached by a different door, and it
 * needed only one dropped connection.
 *
 * A read failure is not evidence about the run, so the guard keeps polling. But
 * it must not loop forever pretending to guard either: a guard that cannot read
 * spend cannot enforce a ceiling, and cannot cancel. This bounds the pretending.
 */
const MAX_CONSECUTIVE_READ_FAILURES = 10;

export interface GuardedRun {
  status: string;
  userId: string;
  maxRuntimeMinutes: number;
}

export interface GuardDeps {
  readRun?: (runId: string) => Promise<GuardedRun | null>;
  readSpend?: (runId: string) => Promise<number>;
  cancel?: (runId: string, userId: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

export type GuardResult =
  | { outcome: "run_missing"; polls: number }
  | { outcome: "terminal"; status: string; spentUsd: number; polls: number }
  | { outcome: "cancelled"; spentUsd: number; polls: number };

export async function guardRun(
  opts: { runId: string; hardCeilingUsd: number; pollMs: number },
  deps: GuardDeps = {},
): Promise<GuardResult> {
  const readRun =
    deps.readRun ??
    (async (runId: string) =>
      prisma.researchRun.findUnique({
        where: { id: runId },
        select: { status: true, userId: true, maxRuntimeMinutes: true },
      }));
  const readSpend = deps.readSpend ?? getModelCostUsd;
  const cancel = deps.cancel ?? cancelRun;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  // eslint-disable-next-line no-console
  const log = deps.log ?? ((line: string) => console.log(line));

  const { runId, hardCeilingUsd, pollMs } = opts;
  let watchStartedAt: number | null = null;
  let consecutiveReadFailures = 0;

  for (let poll = 1; ; poll++) {
    let run: GuardedRun | null;
    let spent: number;
    try {
      run = await readRun(runId);
      spent = run ? await readSpend(runId) : 0;
    } catch (err) {
      // A failed read says nothing about the run — it is still alive and still
      // spending. Exiting here (which is what an uncaught throw did) removes
      // the only external ceiling over a run that is still going.
      consecutiveReadFailures++;
      log(
        `[cost-guard] poll ${poll} READ FAILED (${consecutiveReadFailures}/${MAX_CONSECUTIVE_READ_FAILURES}): ` +
          `${String(err)} — still watching.`,
      );
      if (consecutiveReadFailures >= MAX_CONSECUTIVE_READ_FAILURES) {
        throw new Error(
          `[cost-guard] GAVE UP after ${MAX_CONSECUTIVE_READ_FAILURES} consecutive failed reads of run ${runId} ` +
            `(last error: ${String(err)}). A guard that cannot read spend cannot enforce a ceiling and cannot ` +
            "cancel. THE RUN IS NOW UNGUARDED — cancel it by hand or restart the guard.",
        );
      }
      await sleep(pollMs);
      continue;
    }
    consecutiveReadFailures = 0;

    if (!run) {
      log("[cost-guard] run not found — exiting.");
      return { outcome: "run_missing", polls: poll };
    }

    // Re-derived from the run on EVERY poll, not frozen at the first one.
    //
    // maxRuntimeMinutes is not a constant: PATCH /config (updateRunConfig,
    // addRuntimeMinutes) raises it mid-run, and that is the sanctioned way to
    // let a run keep going. A deadline computed once from the original value
    // made the guard throw "THE RUN IS NOW UNGUARDED" while the run was
    // legitimately entitled to continue — the guard reporting its own staleness
    // as the run's fault, and exiting 1 on a healthy run.
    if (watchStartedAt === null) watchStartedAt = now();
    const deadlineAt = watchStartedAt + run.maxRuntimeMinutes * 60_000 * DEADLINE_RUNTIME_FACTOR + DEADLINE_GRACE_MS;

    log(
      `[cost-guard] poll ${poll} status=${run.status} spent=$${spent.toFixed(4)} / $${hardCeilingUsd.toFixed(2)}`,
    );

    if (TERMINAL_STATUSES.includes(run.status)) {
      log(`[cost-guard] run reached terminal status '${run.status}' at $${spent.toFixed(4)}. Exiting.`);
      return { outcome: "terminal", status: run.status, spentUsd: spent, polls: poll };
    }

    if (spent >= hardCeilingUsd) {
      log(
        `[cost-guard] HARD CEILING HIT ($${spent.toFixed(4)} >= $${hardCeilingUsd.toFixed(2)}) — force-cancelling run.`,
      );
      await cancel(runId, run.userId);
      log("[cost-guard] cancelled. Exiting.");
      return { outcome: "cancelled", spentUsd: spent, polls: poll };
    }

    if (now() >= deadlineAt) {
      // Loud on purpose. The run is still alive and spending, and this process
      // is no longer watching it.
      throw new Error(
        `[cost-guard] GAVE UP after ${poll} polls: run ${runId} is STILL ACTIVE (status=${run.status}, ` +
          `spent $${spent.toFixed(4)}) past ${DEADLINE_RUNTIME_FACTOR}x its ${run.maxRuntimeMinutes}-minute limit. ` +
          "THE RUN IS NOW UNGUARDED — cancel it by hand or restart the guard.",
      );
    }

    await sleep(pollMs);
  }
}

/**
 * Argument parsing, separated so the defaults are assertable.
 *
 * The hard ceiling defaulted to a literal 0.5 while DEFAULTS.maxModelCostUsd is
 * 2.0 — so `tsx scripts/cost-guard.ts <runId>`, the way it is actually invoked,
 * force-cancelled at a quarter of the budget the run was sanctioned to spend
 * and reported it as HARD CEILING HIT. A guard whose default kills healthy runs
 * gets switched off, which costs more than the guard ever saved. Tracking
 * DEFAULTS keeps the two from drifting apart again.
 */
export function parseGuardArgs(argv: string[]): { runId: string | undefined; hardCeilingUsd: number; pollMs: number } {
  return {
    runId: argv[2],
    hardCeilingUsd: argv[3] === undefined ? DEFAULTS.maxModelCostUsd : Number(argv[3]),
    pollMs: argv[4] === undefined ? 20_000 : Number(argv[4]),
  };
}

async function main() {
  const { runId, hardCeilingUsd, pollMs } = parseGuardArgs(process.argv);
  if (!runId) {
    console.error("usage: tsx scripts/cost-guard.ts <runId> [hardCeilingUsd] [pollMs]");
    process.exit(1);
  }

  console.log(
    `[cost-guard] watching run ${runId} — hard ceiling $${hardCeilingUsd.toFixed(2)}, polling every ${pollMs}ms`,
  );

  await guardRun({ runId, hardCeilingUsd, pollMs });
}

// Only when executed as a script: tests import guardRun directly, and starting
// an infinite poll loop on import would be its own kind of surprise.
const entry = (process.argv[1] ?? "").replace(/\\/g, "/");
if (/\/cost-guard\.[cm]?ts$/.test(entry)) {
  main().catch((e) => {
    console.error("[cost-guard] ERROR", e);
    process.exit(1);
  });
}
