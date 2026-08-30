import { prisma } from "@/lib/db/prisma";
import { env } from "@/lib/utils/env";
import { logger } from "@/lib/utils/logger";

/**
 * On worker boot, find sessions whose lastHeartbeatAt is older than the stale
 * threshold and re-enqueue their runs. Avoids duplicate execution by relying on
 * the per-run Redis lock in the harness.
 */
export interface StaleSession {
  runId: string;
  sessionId: string;
}

export interface SessionRecoveryScan {
  /** Sessions old enough to hand to the re-enqueuer. */
  stale: StaleSession[];
  /** `running` runs examined by this scan. */
  runningRuns: number;
  /** `running` runs with an active session whose heartbeat is still fresh. */
  healthy: number;
  /**
   * `running` runs with no session in the `active` state.
   *
   * Recovery is deliberately not attempted for these — resuming a run whose
   * session is `completed` would make ensureSession() mint a fresh session with
   * iterationCount 0, buying a whole extra paid iteration budget — but they are
   * reported, because they are invisible to every other mechanism in the
   * system. A run left `running` with a `failed` or `completed` session (the
   * harness writes the session status and the run status in two separate
   * statements, so a crash between them produces exactly this) is not stale, is
   * not finished, and nothing will ever touch it again.
   */
  unrecoverable: { runId: string; sessionStatuses: string[] }[];
}

/**
 * Classify every `running` run, rather than only returning the stale ones.
 *
 * The previous implementation logged only when it found something:
 *
 *     if (sessions.length) logger.info(..., "found stale sessions to resume");
 *
 * so a scan that found nothing and a scan whose predicate could never match
 * anything produced byte-identical evidence — no log line at all. That is the
 * same defect scanForStaleSessions() was rewritten to fix one level up ("A
 * worker that resumed nothing produced a log indistinguishable from one that
 * resumed a run per scan"); it simply moved down here. A scan now always states
 * how many running runs it examined and how each was classified, so "recovery
 * is working" can be read off the numbers instead of assumed from silence.
 */
export async function scanSessionRecovery(): Promise<SessionRecoveryScan> {
  const cutoff = new Date(Date.now() - env().RESEARCH_STALE_SESSION_AGE_MS);
  const runs = await prisma.researchRun.findMany({
    where: { status: "running" },
    select: {
      id: true,
      sessions: { select: { id: true, status: true, lastHeartbeatAt: true } },
    },
  });

  const scan: SessionRecoveryScan = {
    stale: [],
    runningRuns: runs.length,
    healthy: 0,
    unrecoverable: [],
  };

  for (const run of runs) {
    const active = run.sessions.filter((s) => s.status === "active");
    if (active.length === 0) {
      scan.unrecoverable.push({ runId: run.id, sessionStatuses: run.sessions.map((s) => s.status) });
      continue;
    }
    const stale = active.filter((s) => s.lastHeartbeatAt < cutoff);
    if (stale.length === 0) {
      scan.healthy++;
      continue;
    }
    for (const s of stale) scan.stale.push({ runId: run.id, sessionId: s.id });
  }

  return scan;
}

export async function findStaleSessions(): Promise<StaleSession[]> {
  const scan = await scanSessionRecovery();
  logger.info(
    {
      runningRuns: scan.runningRuns,
      healthy: scan.healthy,
      stale: scan.stale.length,
      unrecoverable: scan.unrecoverable.length,
      staleAgeMs: env().RESEARCH_STALE_SESSION_AGE_MS,
    },
    "session recovery scan complete",
  );
  if (scan.unrecoverable.length) {
    logger.error(
      { runs: scan.unrecoverable },
      "runs stuck in `running` with no active session — recovery cannot see these and will not resume them",
    );
  }
  return scan.stale;
}
