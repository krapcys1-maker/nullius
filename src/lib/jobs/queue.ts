import { Queue, QueueEvents, type Job } from "bullmq";
import IORedis, { type Redis } from "ioredis";
import { env } from "@/lib/utils/env";
import { logger } from "@/lib/utils/logger";

export const RESEARCH_QUEUE = "research-runs";

let _connection: Redis | null = null;

export function bullConnection(): Redis {
  if (_connection) return _connection;
  // REDIS_URL is optional in the env schema and `new IORedis(undefined)` does
  // not fail — ioredis silently falls back to localhost:6379. A process started
  // without REDIS_URL therefore connected to *a* Redis (or to nothing, retrying
  // forever) while every enqueue reported success: the run row said `queued`,
  // the intended queue never saw the job, and no log line said otherwise.
  // agents/core/locks.ts already refuses the same way for the same reason.
  const url = env().REDIS_URL;
  if (!url) throw new Error("REDIS_URL is not configured");
  _connection = new IORedis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    // ioredis only flushes its pending command queue with an error when
    // `maxRetriesPerRequest` is a NUMBER. With it set to null (which BullMQ
    // requires) and the offline queue left at its default `true`, a command
    // issued while the socket is not writable is buffered and retried forever:
    // it neither resolves nor rejects. `queue.add` then hangs instead of
    // throwing, and every compensation built on that rejection — createRun's
    // "mark failed and remove the job", resumeRun's "restore paused",
    // appendRunMessage's "restore the completion record" — is unreachable code.
    // A request that hangs forever is worse than one that 503s.
    //
    // Safe for BullMQ's own traffic: Queue/QueueEvents await their connection's
    // ready state before issuing any command, so this only rejects commands
    // sent after a connection that WAS up went away — exactly the case the
    // compensations exist for.
    //
    // Caveat worth knowing: BullMQ builds the Worker's blocking connection by
    // calling `.duplicate()` on this instance, which copies these options, so
    // the worker's BRPOPLPUSH connection inherits the same fail-fast policy.
    // That is not distinguishable from here — workers/index.ts passes this very
    // client — and a blocking read that fails fast is retried by BullMQ's own
    // loop, so the trade is deliberate.
    enableOfflineQueue: false,
  });
  return _connection;
}

let _queue: Queue | null = null;
export function researchQueue(): Queue {
  if (_queue) return _queue;
  _queue = new Queue(RESEARCH_QUEUE, { connection: bullConnection() });
  return _queue;
}

let _events: QueueEvents | null = null;
export function researchQueueEvents(): QueueEvents {
  if (_events) return _events;
  _events = new QueueEvents(RESEARCH_QUEUE, { connection: bullConnection() });
  return _events;
}

export interface EnqueueRunInput {
  runId: string;
  reason?: string;
}

/**
 * What enqueueRun actually did.
 *
 * - `added`    — a new job now exists that did not before.
 * - `retried`  — a terminal job was moved back to wait under the same ID.
 * - `existing` — a live job was already there; this call changed nothing.
 *
 * Callers used to get a `Job` back and had no way to tell these apart, so
 * `workers/index.ts` logged "resumed stale session" for all three, including
 * the case where it did nothing at all.
 */
export type EnqueueOutcome = "added" | "retried" | "existing";

export interface EnqueueRunResult {
  outcome: EnqueueOutcome;
  /** BullMQ state of the pre-existing job, when there was one. */
  state?: string;
  job: Job;
}

/**
 * Job states in which something will run the job without our help.
 *
 * Deliberately an allow-list. The previous `else return existing` treated every
 * non-terminal state as live, which swept in BullMQ's `unknown` — a job hash
 * that is in no list at all and will therefore never run — and reported it as
 * queued.
 */
const LIVE_STATES = new Set(["waiting", "waiting-children", "active", "delayed", "prioritized", "paused"]);

export async function enqueueRun({ runId, reason }: EnqueueRunInput): Promise<EnqueueRunResult> {
  const queue = researchQueue();
  const jobId = `run-${runId}`;

  const add = () =>
    queue.add(
      "run-session",
      { runId, reason: reason ?? "user_requested" },
      {
        jobId,
        attempts: 3,
        backoff: { type: "exponential", delay: 30_000 },
        removeOnComplete: { count: 200, age: 60 * 60 * 24 * 7 },
        removeOnFail: { count: 200, age: 60 * 60 * 24 * 7 },
      },
    );

  // BullMQ treats a jobId as unique forever: adding a job whose ID already
  // exists is a silent no-op *even when that job is in a terminal state*. A
  // resume of a previously-finished run therefore appeared to enqueue while
  // BullMQ had nothing runnable — Postgres said "queued", the worker never
  // saw it, and the run sat idle indefinitely. Retry the finished job instead,
  // which moves it back to wait under the same ID (no duplicate).
  // See docs/postmortems/2026-08-25-incomplete-source-coverage.md (Q8).
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === "completed" || state === "failed") {
      await existing.retry(state);
      return { outcome: "retried", state, job: existing };
    }
    if (LIVE_STATES.has(state)) {
      // Already waiting/active/delayed — a live job exists, nothing to do.
      return { outcome: "existing", state, job: existing };
    }
    // Anything else — in practice `unknown`, which BullMQ reports for a job
    // hash that belongs to no list — is not runnable and never will be.
    // Returning it as if it were queued is the same silent no-op the retry
    // branch above exists to prevent, just one state further out. Clear it and
    // add a real job; a removal failure must surface rather than be reported
    // as an enqueue.
    logger.warn({ runId, state }, "enqueueRun: job exists in a non-runnable state — replacing it");
    await existing.remove();
    return { outcome: "added", state, job: await add() };
  }

  return { outcome: "added", job: await add() };
}

/**
 * What removeRunFromQueue actually did.
 *
 * `locked` is the load-bearing one: BullMQ refuses to remove a job a worker
 * currently holds, and that refusal used to be swallowed by a bare `catch {}`,
 * so a caller that removed a job to stop it from running had no way to learn
 * that it is running right now. pauseRun depends on the distinction.
 */
export type RemoveRunOutcome = "removed" | "absent" | "locked" | "error";

export interface RemoveRunResult {
  outcome: RemoveRunOutcome;
  error?: string;
}

export async function removeRunFromQueue(runId: string): Promise<RemoveRunResult> {
  const job = await researchQueue().getJob(`run-${runId}`);
  if (!job) return { outcome: "absent" };
  try {
    await job.remove();
    return { outcome: "removed" };
  } catch (err) {
    const message = String(err);
    // "could not be removed because it is locked by another worker" — thrown by
    // Job.remove() when a worker holds the job, i.e. the run is being executed.
    const outcome: RemoveRunOutcome = /locked by another worker/i.test(message) ? "locked" : "error";
    logger.warn({ runId, err: message, outcome }, "removeRunFromQueue did not remove the job");
    return { outcome, error: message };
  }
}
