/**
 * Stale-session recovery scan.
 *
 * Extracted from `workers/index.ts` so the classification below can be tested
 * without booting a worker: importing index.ts connects to Redis and starts
 * consuming the queue.
 */
import { enqueueRun, type EnqueueRunResult } from "@/lib/jobs/queue";
import { findStaleSessions, type StaleSession } from "@/lib/agents/core/resume";
import { logger } from "@/lib/utils/logger";

export interface StaleScanDeps {
  findStale?: () => Promise<StaleSession[]>;
  enqueue?: (input: { runId: string; reason: string }) => Promise<EnqueueRunResult>;
  log?: Pick<typeof logger, "info" | "warn" | "error">;
}

export interface StaleScanResult {
  /** Runs this scan actually put back on the queue (added or retried). */
  resumed: string[];
  /** Runs that already had a live job — this scan did nothing for them. */
  alreadyQueued: string[];
  /** Runs whose enqueue threw; they are still stale. */
  failed: string[];
  /** Set when the scan itself could not run; the list of stale runs is unknown. */
  scanError?: string;
}

/**
 * Re-enqueue runs whose session heartbeat went stale, and report what happened
 * to each one.
 *
 * The previous version logged "resumed stale session" for every entry it looked
 * at, unconditionally — including the common case where enqueueRun found a live
 * job and deliberately did nothing. A worker that resumed nothing produced a log
 * indistinguishable from one that resumed a run per scan, every scan interval,
 * for as long as the run took. That reading of the logs is what "recovery is
 * working" was based on.
 */
export async function scanForStaleSessions(label: string, deps: StaleScanDeps = {}): Promise<StaleScanResult> {
  const findStale = deps.findStale ?? findStaleSessions;
  const enqueue = deps.enqueue ?? enqueueRun;
  const log = deps.log ?? logger;

  const result: StaleScanResult = { resumed: [], alreadyQueued: [], failed: [] };

  let stale: StaleSession[];
  try {
    stale = await findStale();
  } catch (err) {
    result.scanError = String(err);
    log.error({ err, label }, "stale session scan failed");
    return result;
  }

  for (const s of stale) {
    try {
      const outcome = await enqueue({ runId: s.runId, reason: `resume:${label}` });
      if (outcome.outcome === "existing") {
        result.alreadyQueued.push(s.runId);
        log.info(
          { runId: s.runId, label, jobState: outcome.state },
          "stale session already has a live job — nothing to resume",
        );
      } else {
        result.resumed.push(s.runId);
        log.info({ runId: s.runId, label, outcome: outcome.outcome }, "resumed stale session");
      }
    } catch (err) {
      // Per-run, not per-scan: one unenqueueable run must not hide the rest.
      result.failed.push(s.runId);
      log.error({ err, label, runId: s.runId }, "failed to resume stale session");
    }
  }

  return result;
}
