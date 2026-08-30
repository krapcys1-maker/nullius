import type { AgentSession, ResearchRun, SessionStatus } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { env } from "@/lib/utils/env";
import { logger } from "@/lib/utils/logger";
import { emitEvent } from "./events";
import { writeCheckpoint } from "./checkpoint";
import { writeMemory } from "./memory";
import { maybeCompact } from "./compaction";
import { pickNextAction, type SupervisorAction, type SupervisorScientistName } from "./supervisor";
import { acquireRunLock, type RunLock } from "./locks";
import {
  createTask,
  startTask,
  completeTask,
  failTask,
  cancelPendingTasksForSession,
} from "./task-ledger";
import { verifyTask } from "./verification";
import { subscribeControl, type ControlMessage, type ControlSubscription } from "@/lib/realtime/control";
import { isAbortError } from "@/lib/models/anthropic";
import { getModelCostUsd } from "@/lib/runs/service";
import { classifyError, classifyVerificationFailure, ABORTED_KIND } from "./circuit-breaker";
import { canAffordTask } from "./budget-reservation";

interface AgentInvocationCtx {
  run: ResearchRun;
  session: AgentSession;
  task: { id: string; runId: string; sessionId: string };
  /** Abort signal honored by every model-provider call this agent makes. */
  signal: AbortSignal;
}

// Lazy agent imports to avoid pulling Anthropic SDK into edge bundles.
async function runAgentByName(name: SupervisorScientistName, ctx: AgentInvocationCtx) {
  switch (name) {
    case "InitializerAgent": {
      const { runInitializer } = await import("@/lib/agents/scientist/initializer");
      return runInitializer(ctx);
    }
    case "LiteratureRetrievalAgent": {
      const { runLiteratureRetrieval } = await import("@/lib/agents/scientist/literature");
      return runLiteratureRetrieval(ctx);
    }
    case "DomainRetrievalAgent": {
      const { runDomainRetrieval } = await import("@/lib/agents/scientist/domain");
      return runDomainRetrieval(ctx);
    }
    case "GenerationAgent": {
      const { runGeneration } = await import("@/lib/agents/scientist/generation");
      return runGeneration(ctx);
    }
    case "ProximityAgent": {
      const { runProximity } = await import("@/lib/agents/scientist/proximity");
      return runProximity(ctx);
    }
    case "ReflectionAgent": {
      const { runReflection } = await import("@/lib/agents/scientist/reflection");
      return runReflection(ctx);
    }
    case "VerificationAgent": {
      const { runVerification } = await import("@/lib/agents/scientist/verification");
      return runVerification(ctx);
    }
    case "RankingAgent": {
      const { runRanking } = await import("@/lib/agents/scientist/ranking");
      return runRanking(ctx);
    }
    case "EvolutionAgent": {
      const { runEvolution } = await import("@/lib/agents/scientist/evolution");
      return runEvolution(ctx);
    }
    case "MetaReviewAgent": {
      const { runMetaReview } = await import("@/lib/agents/scientist/meta-review");
      return runMetaReview(ctx);
    }
  }
}

async function runAssessment(ctx: AgentInvocationCtx) {
  const { runCompletionAssessment } = await import("@/lib/agents/scientist/completion");
  return runCompletionAssessment(ctx);
}

export interface RunSessionOpts {
  runId: string;
  /** Resume an existing session if one is already active for this run. */
  resume?: boolean;
}

/**
 * Abort reason stamped on the in-flight step when this worker loses its Redis
 * run lock.
 *
 * The heartbeat used to call `currentController?.abort()` with no reason at
 * all, so the abort was indistinguishable from a user pressing interrupt or
 * skip: runAndCommit's catch recorded it as `aborted: interrupted` with
 * ABORTED_KIND, the event read "Step aborted by user", and
 * getConsecutiveFailureInfo() skips ABORTED_KIND rows outright. So losing the
 * lock — infrastructure failure, and the case where a SECOND worker may now be
 * running this same run — was invisible to the operator reading the log and to
 * the circuit breaker counting failures, both of which were told a person had
 * done it on purpose.
 */
export const LOCK_LOST_ABORT_REASON = "run_lock_lost";

/** Aborts the in-flight step because this worker no longer holds the run lock. */
export function abortForLostLock(controller: AbortController | null): void {
  controller?.abort(new DOMException(LOCK_LOST_ABORT_REASON, "AbortError"));
}

/**
 * How an aborted step should be recorded — the user's own action, or the loss
 * of the lock that entitled this worker to run at all.
 *
 * Pure and exported so the distinction is testable without standing up Redis,
 * a worker and a database.
 */
export function describeAbort(reasonStr: string): {
  /** ABORTED_KIND keeps the row out of the breaker's tally; anything else counts. */
  failureKind: string;
  taskReason: string;
  eventTitle: (agentName: string) => string;
  eventMessage: string;
} {
  if (reasonStr === LOCK_LOST_ABORT_REASON) {
    return {
      // Deliberately NOT ABORTED_KIND. "transient" is the honest reading — a
      // lost lock is usually a Redis blip or a slow heartbeat, and it may well
      // succeed next time — but it must reach the breaker, because a worker
      // that keeps losing its lock is a run that keeps paying twice.
      failureKind: "transient",
      taskReason: "run lock lost mid-step; another worker may hold this run",
      eventTitle: (agentName) => `${agentName} aborted: run lock lost`,
      eventMessage:
        "This worker's Redis run lock expired or was taken over while the step was in flight, so the " +
        "step was aborted to avoid two workers running the same run. This is infrastructure loss, not a " +
        "user action.",
    };
  }
  return {
    // A user pressing skip is not the agent failing; the breaker skips these.
    failureKind: ABORTED_KIND,
    taskReason: `aborted: ${reasonStr}`,
    eventTitle: (agentName) => `${agentName} aborted`,
    eventMessage: `Step aborted by user (${reasonStr}).`,
  };
}

/**
 * runSession — the durable supervisor loop.
 *
 * Invoked by the BullMQ worker for `research-runs` jobs. Keeps working until
 * the research goal is satisfied, the run is cancelled/paused, or a budget /
 * runtime / iteration limit is hit (in which case it produces a partial report
 * with status `completed_with_limit`).
 *
 * The harness subscribes to a Redis pubsub control channel and turns
 * `interrupt` / `skip` signals into AbortController aborts on the in-flight
 * agent step. Aborted steps record a `task_aborted` event and the supervisor
 * picks the next action (a fresh user message or a `disabledAgents` flag
 * change will steer it appropriately).
 *
 * Safe to call concurrently for the same runId thanks to the Redis lock.
 */
export async function runSession({ runId }: RunSessionOpts): Promise<void> {
  const cfg = env();
  const lockTtlMs = Math.max(60_000, cfg.RESEARCH_HEARTBEAT_INTERVAL_MS * 4);
  const lock: RunLock | null = await acquireRunLock(runId, lockTtlMs);
  if (!lock) {
    logger.warn({ runId }, "another worker holds the run lock; skipping");
    return;
  }

  let session: AgentSession | null = null;
  let controlSub: ControlSubscription | null = null;
  let currentController: AbortController | null = null;
  const skipBox: { current: { agentName?: string } | null } = { current: null };

  try {
    const run = await prisma.researchRun.findUnique({ where: { id: runId } });
    if (!run) {
      logger.warn({ runId }, "runSession: run not found");
      return;
    }

    // "paused" belongs here. pauseRun deliberately allows pausing a QUEUED run
    // and returns 200, but this check did not recognise the state and the
    // unconditional `status: "running"` update below then overwrote it. The
    // user's pause vanished with no trace and the run spent money they had
    // tried to stop. The service layer now also removes the job for the
    // unclaimed case; this closes the claimed one.
    if (run.status === "cancelled" || run.status === "completed" || run.status === "paused") {
      logger.info({ runId, status: run.status }, "runSession: run already terminal or paused");
      return;
    }

    session = await ensureSession(run);
    await prisma.researchRun.update({
      where: { id: runId },
      data: { status: "running", startedAt: run.startedAt ?? new Date() },
    });
    await emitEvent({
      runId,
      sessionId: session.id,
      agentName: "SupervisorAgent",
      eventType: "session_started",
      title: session.iterationCount > 0 ? "Session resumed" : "Session started",
      message: `Run ${run.id} entered active loop.`,
    });

    // Subscribe to control channel for this run.
    controlSub = await subscribeControl(runId, (msg: ControlMessage) => {
      if (msg.type === "interrupt") {
        if (currentController && !currentController.signal.aborted) {
          currentController.abort(new DOMException("interrupt", "AbortError"));
        }
      } else if (msg.type === "skip") {
        skipBox.current = { agentName: msg.agentName };
        if (currentController && !currentController.signal.aborted) {
          currentController.abort(new DOMException("skip", "AbortError"));
        }
      }
      // user_message and config_updated need no immediate action; the next
      // iteration will pick them up via DB reads.
    });

    // Runtime is measured from when the RUN started, not from when this
    // attempt did. `start = Date.now()` granted a full fresh maxRuntimeMinutes
    // on every resume — stale-session recovery, pause/resume, worker crash,
    // follow-up message — so a run resumed five times got five times its
    // stated budget, and completedAt - startedAt never matched the limit it
    // was supposedly bounded by.
    const startMs = (run.startedAt ?? new Date()).getTime();

    /**
     * Set when the run lock is found to be no longer ours.
     *
     * `lock.renew()` returns a boolean — false when the Redis key no longer
     * holds this worker's value — and that result was discarded, so nothing
     * ever re-checked ownership after the initial acquisition. The renewal
     * also sat in the same try as the heartbeat DB write, so a transient
     * Postgres failure skipped it: the key expired after its 60s TTL, the
     * session went stale at 120s, another worker acquired the free key, and
     * two workers ran the same run — two sets of paid model calls and two sets
     * of hypotheses, with the log claiming only a "heartbeat failed" warning.
     */
    let lockLost = false;
    const heartbeat = setInterval(async () => {
      // Renew FIRST and on its own, so a database problem cannot cost us the
      // lock. These are independent failures and must not share a try block.
      try {
        if (!(await lock.renew(lockTtlMs))) {
          lockLost = true;
          logger.error({ runId }, "run lock lost — aborting to avoid a second worker on the same run");
          abortForLostLock(currentController);
        }
      } catch (err) {
        lockLost = true;
        logger.error({ err: String(err), runId }, "run lock renewal failed — aborting");
        abortForLostLock(currentController);
      }
      try {
        if (!session) return;
        await prisma.agentSession.update({
          where: { id: session.id },
          data: { lastHeartbeatAt: new Date() },
        });
      } catch (err) {
        logger.warn({ err: String(err) }, "heartbeat write failed");
      }
    }, cfg.RESEARCH_HEARTBEAT_INTERVAL_MS);

    try {
      while (true) {
        const fresh = await prisma.researchRun.findUnique({ where: { id: runId } });
        if (!fresh) break;
        if (fresh.status === "paused") {
          await emitEvent({
            runId,
            sessionId: session.id,
            agentName: "SupervisorAgent",
            eventType: "session_paused",
            title: "Session paused",
            message: "Worker yielding due to paused run status.",
          });
          await prisma.agentSession.update({ where: { id: session.id }, data: { status: "paused" } });
          return;
        }
        if (fresh.status === "cancelled") {
          await cancelPendingTasksForSession(session.id);
          await prisma.agentSession.update({
            where: { id: session.id },
            data: { status: "cancelled", completedAt: new Date() },
          });
          await emitEvent({
            runId,
            sessionId: session.id,
            agentName: "SupervisorAgent",
            eventType: "session_cancelled",
            title: "Session cancelled",
            message: "Run was cancelled by user.",
          });
          return;
        }

        // Clear the skipCurrent flag if the API set it.
        if (fresh.skipCurrent) {
          await prisma.researchRun.update({
            where: { id: runId },
            data: { skipCurrent: false },
          });
        }

        // A lost lock means another worker may already be executing this run.
        // Stop before spending anything further; whoever holds the lock now is
        // the one entitled to continue.
        if (lockLost) {
          logger.error({ runId }, "run lock lost — this worker is standing down");
          return;
        }

        // Budget gates
        if (session.iterationCount >= fresh.maxIterations) {
          await finalizeWithLimit(runId, session.id, "max_iterations");
          return;
        }
        // Read from `fresh`, not from a value snapshotted before the loop:
        // updateRunConfig writes maxRuntimeMinutes mid-run, emits an event and
        // publishes on the control channel, and the running worker used to
        // ignore all of it — a user who extended a run watched it die at the
        // original limit anyway.
        if (Date.now() - startMs > Math.max(60_000, fresh.maxRuntimeMinutes * 60_000)) {
          await finalizeWithLimit(runId, session.id, "max_runtime");
          return;
        }
        let spentUsdForDispatch = 0;
        if (fresh.maxModelCostUsd != null) {
          spentUsdForDispatch = await getModelCostUsd(runId);
          if (spentUsdForDispatch >= fresh.maxModelCostUsd) {
            await finalizeWithLimit(runId, session.id, "max_cost");
            return;
          }
        }

        const action = await pickNextAction(fresh, session);

        // Pre-dispatch budget reservation: the check above only knows what was
        // already spent, so without this a task could start with a fraction of
        // a cent of headroom and spend far more (observed 2026-08-25:
        // MetaReview dispatched at $0.1299/$0.1293 and settled at $0.1509).
        // Estimate this specific agent's cost and decline to start it when it
        // does not fit. Never raises a budget — only refuses to overshoot one.
        // All three action kinds, not just "schedule". assess_completion runs
        // CompletionAssessorAgent at 4000 maxTokens and produce_final_report
        // runs MetaReviewAgent at 11000 — the two most expensive calls a run
        // makes — and both bypassed this reservation entirely, leaving them
        // gated only by the coarse already-spent check above. That is verbatim
        // the incident this module was written for: $0.1290 spent against a
        // $0.1293 cap, coarse gate passes, MetaReview dispatched with no
        // estimate check, settles at $0.15 — 2.2x the configured cap.
        const paidAgent: SupervisorScientistName | "CompletionAssessorAgent" | null =
          action.kind === "schedule"
            ? action.agentName
            : action.kind === "assess_completion"
              ? "CompletionAssessorAgent"
              : action.kind === "produce_final_report"
                ? "MetaReviewAgent"
                : null;
        if (fresh.maxModelCostUsd != null && paidAgent) {
          const check = await canAffordTask(runId, paidAgent, fresh.maxModelCostUsd, spentUsdForDispatch);
          if (!check.allowed) {
            await emitEvent({
              runId,
              sessionId: session.id,
              agentName: "SupervisorAgent",
              eventType: "budget_limit",
              title: `Task declined: insufficient budget for ${paidAgent}`,
              message: check.reason ?? "estimated cost exceeds remaining budget",
              payload: {
                agentName: paidAgent,
                estimateUsd: check.estimate.estimateUsd,
                basis: check.estimate.basis,
                remainingUsd: check.remainingUsd,
              },
            });
            await finalizeWithLimit(runId, session.id, "max_cost", check.reason);
            return;
          }
        }
        await emitEvent({
          runId,
          sessionId: session.id,
          agentName: "SupervisorAgent",
          eventType: "phase_transition",
          title: `Supervisor: ${describeAction(action)}`,
          message:
            action.kind === "stop" || action.kind === "schedule" || action.kind === "blocked"
              ? action.reason
              : "supervisor decision",
          payload: action,
        });

        if (action.kind === "stop") {
          await prisma.researchRun.update({
            where: { id: runId },
            data: { status: "completed", completedAt: new Date() },
          });
          await prisma.agentSession.update({
            where: { id: session.id },
            data: { status: "completed", completedAt: new Date() },
          });
          await emitEvent({
            runId,
            sessionId: session.id,
            agentName: "SupervisorAgent",
            eventType: "session_completed",
            title: "Run completed",
            message: action.reason,
          });
          return;
        }

        if (action.kind === "blocked") {
          await finalizeWithLimit(
            runId,
            session.id,
            "blocked_by_repeated_failure",
            `${action.agentName}: ${action.reason}`,
          );
          return;
        }

        await maybeCompact(runId, session.id);

        // Honor pending skip if it targets the chosen next agent.
        if (skipBox.current) {
          const skip = skipBox.current;
          skipBox.current = null;
          if (action.kind === "schedule" && (!skip.agentName || skip.agentName === action.agentName)) {
            await emitEvent({
              runId,
              sessionId: session.id,
              agentName: "SupervisorAgent",
              eventType: "step_skipped",
              title: `Skipped ${action.agentName}`,
              message: `User requested skip${skip.agentName ? ` for ${skip.agentName}` : ""} (${action.phase}).`,
              payload: { agentName: action.agentName, phase: action.phase },
            });
            continue;
          }
        }

        // Build an AbortController for this step.
        currentController = new AbortController();

        if (action.kind === "assess_completion") {
          await advanceIteration(session.id, "completion_assessment");
          await runAndCommit(
            fresh,
            session,
            "CompletionAssessorAgent",
            "completion_assessment",
            action.reason,
            currentController.signal,
            async (ctx) => runAssessment(ctx),
          );
          session = await refresh(session.id);
          currentController = null;
          continue;
        }

        if (action.kind === "produce_final_report") {
          await advanceIteration(session.id, "final_report");
          await runAndCommit(
            fresh,
            session,
            "MetaReviewAgent",
            "final_report",
            action.reason,
            currentController.signal,
            async (ctx) => runAgentByName("MetaReviewAgent", ctx),
          );
          session = await refresh(session.id);
          currentController = null;
          continue;
        }

        // action.kind === "schedule"
        await advanceIteration(session.id, action.phase);
        await runAndCommit(
          fresh,
          session,
          action.agentName,
          action.phase,
          action.reason,
          currentController.signal,
          async (ctx) => runAgentByName(action.agentName, ctx),
        );
        session = await refresh(session.id);
        currentController = null;
      }
    } finally {
      clearInterval(heartbeat);
    }
  } catch (err) {
    logger.error({ err, runId }, "runSession error");
    if (session) {
      await prisma.agentSession.update({
        where: { id: session.id },
        data: { status: "failed", completedAt: new Date() },
      });
      await emitEvent({
        runId,
        sessionId: session.id,
        agentName: "SupervisorAgent",
        eventType: "session_failed",
        title: "Session failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    await prisma.researchRun.update({
      where: { id: runId },
      data: {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        completedAt: new Date(),
      },
    });
  } finally {
    if (controlSub) {
      try {
        await controlSub.unsubscribe();
      } catch {
        // ignore
      }
    }
    await lock.release();
  }
}

async function ensureSession(run: ResearchRun): Promise<AgentSession> {
  const existing = await prisma.agentSession.findFirst({
    // "failed" belongs in this allow-list, and its absence was a budget hole.
    //
    // runSession's catch sets the session to `failed`, and the BullMQ job then
    // retries (attempts: 3). A failed session was not reusable, so every retry
    // minted a fresh one with iterationCount = 0 — maxIterations is enforced
    // per session, so three retries bought three full iteration budgets, each
    // paid for. Reusing it carries the count forward, which is what the limit
    // is supposed to mean.
    where: { runId: run.id, status: { in: ["active", "paused", "failed"] } },
    orderBy: { createdAt: "desc" },
  });
  if (existing) {
    return prisma.agentSession.update({
      where: { id: existing.id },
      data: { status: "active", lastHeartbeatAt: new Date() },
    });
  }
  const created = await prisma.agentSession.create({
    data: {
      runId: run.id,
      status: "active",
      maxIterations: run.maxIterations,
      currentPhase: "initializing",
    },
  });
  await writeCheckpoint({
    runId: run.id,
    sessionId: created.id,
    checkpointType: "initialization",
    summary: "Session created.",
    state: { iterationCount: 0 },
  });
  return created;
}

async function advanceIteration(sessionId: string, phase: string) {
  await prisma.agentSession.update({
    where: { id: sessionId },
    data: {
      iterationCount: { increment: 1 },
      currentPhase: phase,
      lastHeartbeatAt: new Date(),
    },
  });
}

async function refresh(sessionId: string): Promise<AgentSession> {
  const s = await prisma.agentSession.findUnique({ where: { id: sessionId } });
  if (!s) throw new Error("session vanished");
  return s;
}

async function runAndCommit(
  run: ResearchRun,
  session: AgentSession,
  agentName: string,
  phase: string,
  reason: string,
  signal: AbortSignal,
  fn: (ctx: AgentInvocationCtx) => Promise<{
    output?: unknown;
    summary?: string;
    // `queries` carries concrete follow-up searches an agent wants run; it
    // reaches literature.ts through this event's payload. Dropping it here
    // would silently re-open the inquiry loop.
    recommendations?: { kind: string; target: string; rationale: string; fromAgent: string; queries?: string[] }[];
  } | void>,
) {
  const task = await createTask({
    runId: run.id,
    sessionId: session.id,
    agentName,
    title: `${agentName} • ${phase}`,
    description: reason,
    input: { phase, reason },
  });
  await startTask(task.id);
  await emitEvent({
    runId: run.id,
    sessionId: session.id,
    taskId: task.id,
    agentName: "SupervisorAgent",
    eventType: "task_started",
    title: `Started ${agentName}`,
    message: reason,
  });

  try {
    const result = await fn({
      run,
      session,
      task: { id: task.id, runId: run.id, sessionId: session.id },
      signal,
    });
    const verifier = await verifyTask(run.id, task.id, agentName, result as { output?: unknown } | undefined);
    if (!verifier.passed) {
      const classified = classifyVerificationFailure(verifier.reason, agentName);
      await failTask(task.id, verifier.reason, {
        verificationResult: verifier as unknown as Record<string, unknown>,
        failureKind: classified.kind,
        failureFingerprint: classified.fingerprint,
      });
      await emitEvent({
        runId: run.id,
        sessionId: session.id,
        taskId: task.id,
        agentName,
        eventType: "task_failed",
        title: `${agentName} failed verification`,
        message: verifier.reason,
      });
      await writeMemory({
        runId: run.id,
        sessionId: session.id,
        memoryType: "blocker",
        title: `${agentName} verification failure`,
        content: verifier.reason,
        importanceScore: 0.7,
      });
      return;
    }
    await completeTask({
      taskId: task.id,
      output: result?.output,
      verificationResult: verifier as unknown as Record<string, unknown>,
    });
    await emitEvent({
      runId: run.id,
      sessionId: session.id,
      taskId: task.id,
      agentName,
      eventType: "task_completed",
      title: `${agentName} completed`,
      message: result?.summary ?? `Phase ${phase} completed.`,
    });
    if (Array.isArray(result?.recommendations) && result!.recommendations!.length > 0) {
      for (const rec of result!.recommendations!) {
        await emitEvent({
          runId: run.id,
          sessionId: session.id,
          taskId: task.id,
          agentName,
          eventType: "recommendation",
          title: `Recommendation: ${rec.target}`,
          message: rec.rationale,
          payload: rec,
        });
      }
    }
    await writeCheckpoint({
      runId: run.id,
      sessionId: session.id,
      checkpointType: "phase_transition",
      summary: `${agentName} completed (${phase})`,
      state: {
        phase,
        taskId: task.id,
        iteration: (session.iterationCount ?? 0) + 1,
      },
    });
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      // Two different things arrive here and used to be recorded as one: a
      // user interrupt/skip, which is a deliberate successful action, and the
      // loss of this worker's Redis run lock, which is infrastructure failure.
      // See describeAbort() — the second was being logged as "Step aborted by
      // user" and stamped ABORTED_KIND, which the circuit breaker skips.
      const reasonStr = signal.reason instanceof Error ? signal.reason.message : (signal.reason as string | undefined) ?? "interrupted";
      const abort = describeAbort(reasonStr);
      await failTask(task.id, abort.taskReason, {
        failureKind: abort.failureKind,
        // A fingerprint only for the countable kind: ABORTED_KIND rows are
        // skipped by the breaker anyway, and isCircuitOpen() ignores a null
        // fingerprint, so a lost lock needs one to be counted at all.
        failureFingerprint:
          abort.failureKind === ABORTED_KIND ? undefined : [agentName, "abort", reasonStr].join("|"),
      });
      await emitEvent({
        runId: run.id,
        sessionId: session.id,
        taskId: task.id,
        agentName,
        eventType: "task_aborted",
        title: abort.eventTitle(agentName),
        message: abort.eventMessage,
        payload: { reason: reasonStr, failureKind: abort.failureKind },
      });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    const classified = classifyError(err, agentName);
    await failTask(task.id, message, {
      failureKind: classified.kind,
      failureFingerprint: classified.fingerprint,
      failureDiagnostics: classified.diagnostics as unknown as Record<string, unknown> | undefined,
    });
    await emitEvent({
      runId: run.id,
      sessionId: session.id,
      taskId: task.id,
      agentName,
      eventType: "task_failed",
      title: `${agentName} threw`,
      message,
      payload: { failureKind: classified.kind, failureFingerprint: classified.fingerprint },
    });
    await writeMemory({
      runId: run.id,
      sessionId: session.id,
      memoryType: "blocker",
      title: `${agentName} error`,
      content: message,
      importanceScore: 0.7,
    });
    await writeCheckpoint({
      runId: run.id,
      sessionId: session.id,
      checkpointType: "failure_recovery",
      summary: `${agentName} failure recovery`,
      state: { phase, error: message },
    });
  }
}

function describeAction(action: SupervisorAction): string {
  if (action.kind === "schedule") return `schedule ${action.agentName} (${action.phase})`;
  if (action.kind === "assess_completion") return "assess_completion";
  if (action.kind === "produce_final_report") return "produce_final_report";
  if (action.kind === "blocked") return `blocked: ${action.agentName}`;
  return `stop ${action.status}`;
}

type FinalizeReason = "max_iterations" | "max_runtime" | "max_cost" | "blocked_by_repeated_failure";

/**
 * How far past the configured budget the *partial report* alone may push a run
 * before it is skipped. Not a budget increase: normal task dispatch is gated
 * strictly at 1.0x by canAffordTask(). This bounds only the deliberate
 * end-of-run report, which previously had no ceiling at all.
 */
const PARTIAL_REPORT_OVERSHOOT_FACTOR = 1.25;

// Exported for tests/partial-report-verification.test.ts: this path writes the
// run's final artifact and is otherwise reachable only through a full
// runSession loop, which is why the fabricated `passed: true` below survived.
export async function finalizeWithLimit(runId: string, sessionId: string, reason: FinalizeReason, detail?: string) {
  const isBlocked = reason === "blocked_by_repeated_failure";
  const errorValue = isBlocked ? `blocked_by_repeated_failure:${detail ?? "unknown"}` : `budget_limit:${reason}`;
  const title = isBlocked ? "Run blocked: repeated failure" : `Budget limit hit: ${reason}`;
  const message = isBlocked
    ? `Stopping — ${detail ?? "an agent failed the same way repeatedly"}; producing partial report.`
    : `Stopping with ${reason}; producing partial report.`;

  await emitEvent({
    runId,
    sessionId,
    agentName: "SupervisorAgent",
    eventType: "budget_limit",
    title,
    message,
  });
  await writeCheckpoint({
    runId,
    sessionId,
    checkpointType: "budget_limit",
    summary: title,
    state: { reason, detail },
  });

  // Try to produce a partial final report regardless.
  //
  // This is a deliberate, bounded overshoot: a run that stops with no report at
  // all is far less useful than one that spends a little more to explain what
  // it found. But it was previously *unbounded* — the budget-limit handler
  // itself dispatched a paid MetaReview call with no cost check whatsoever,
  // which is the second half of the 2026-08-25 overshoot (Q9). Cap it: past a
  // hard multiple of the configured budget, skip the paid call entirely.
  try {
    const { runMetaReview } = await import("@/lib/agents/scientist/meta-review");
    const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
    if (run.maxModelCostUsd != null) {
      const spent = await getModelCostUsd(runId);
      const hardReportCeiling = run.maxModelCostUsd * PARTIAL_REPORT_OVERSHOOT_FACTOR;
      if (spent >= hardReportCeiling) {
        await emitEvent({
          runId,
          sessionId,
          agentName: "SupervisorAgent",
          eventType: "budget_limit",
          title: "Partial report skipped: hard cost ceiling reached",
          message: `Spend $${spent.toFixed(4)} is at or past ${PARTIAL_REPORT_OVERSHOOT_FACTOR}x the $${run.maxModelCostUsd.toFixed(4)} budget; skipping the paid partial report rather than overshooting further.`,
        });
        await prisma.researchRun.update({
          where: { id: runId },
          data: { status: "completed_with_limit", error: errorValue, completedAt: new Date() },
        });
        await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "completed", completedAt: new Date() } });
        return;
      }
    }
    const session = await prisma.agentSession.findUniqueOrThrow({ where: { id: sessionId } });
    const task = await createTask({
      runId,
      sessionId,
      agentName: "MetaReviewAgent",
      title: isBlocked ? "Partial meta-review (blocked)" : "Partial meta-review (budget limit)",
      description: `Producing partial final report because ${errorValue}.`,
      input: { reason, detail, partial: true },
    });
    await startTask(task.id);
    const ac = new AbortController();
    const metaResult = await runMetaReview({
      run,
      session,
      task: { id: task.id, runId, sessionId },
      signal: ac.signal,
      partial: true,
      limitReason: errorValue,
    });
    // Verified, not asserted.
    //
    // This wrote `{ passed: true }` unconditionally, without ever calling
    // verifyTask. runMetaReview returning normally is not evidence a report
    // exists: it can persist nothing and still resolve. The partial report is
    // the artifact a human actually reads at the end of a limit-stopped run, so
    // a hardcoded pass here is a fabricated verification on the run's single
    // most load-bearing output — and it is the one MetaReview dispatch that the
    // real verifier never saw. MetaReviewAgent's verifier counts FinalReport
    // rows created since this task started; it is a cheap local query.
    const verifier = await verifyTask(runId, task.id, "MetaReviewAgent", metaResult);
    if (verifier.passed) {
      await completeTask({
        taskId: task.id,
        output: { partial: true, reason, detail },
        verificationResult: verifier as unknown as Record<string, unknown>,
      });
    } else {
      await failTask(task.id, verifier.reason, {
        verificationResult: verifier as unknown as Record<string, unknown>,
      });
      await emitEvent({
        runId,
        sessionId,
        taskId: task.id,
        agentName: "MetaReviewAgent",
        eventType: "task_failed",
        title: "Partial report produced nothing",
        message: verifier.reason,
      });
    }
  } catch (err) {
    logger.error({ err, runId }, "partial report failed");
  }

  await prisma.researchRun.update({
    where: { id: runId },
    data: { status: "completed_with_limit", completedAt: new Date(), error: errorValue },
  });
  await prisma.agentSession.update({
    where: { id: sessionId },
    data: { status: "completed", completedAt: new Date() } as { status: SessionStatus; completedAt: Date },
  });
  await emitEvent({
    runId,
    sessionId,
    agentName: "SupervisorAgent",
    eventType: "session_completed",
    title: "Run completed with limit",
    message: `Status: completed_with_limit (${reason}).`,
  });
}
