import { prisma } from "@/lib/db/prisma";
import { DEFAULT_SOURCE_CONFIG } from "@/lib/sources";
import { enqueueRun, removeRunFromQueue } from "@/lib/jobs/queue";
import { emitEvent } from "@/lib/agents/core/events";
import { writeMemory } from "@/lib/agents/core/memory";
import { cancelPendingTasksForSession } from "@/lib/agents/core/task-ledger";
import { HttpError, notFound, forbidden, badRequest } from "@/lib/auth/errors";
import { logger } from "@/lib/utils/logger";
import { publishControl, type ControlDelivery, type ControlMessage } from "@/lib/realtime/control";

export interface CreateRunInput {
  userId: string;
  projectId: string;
  researchGoal: string;
  domain?: string | null;
  constraints?: Record<string, unknown>;
  sourceConfig?: Record<string, unknown>;
  modelConfig?: Record<string, unknown>;
  maxIterations?: number;
  maxRuntimeMinutes?: number;
  maxSources?: number;
  maxHypotheses?: number;
  maxModelCostUsd?: number | null;
  skillIds?: string[];
}

export const DEFAULTS = {
  maxIterations: 25,
  maxRuntimeMinutes: 180,
  maxSources: 100,
  maxHypotheses: 40,
  minFinalHypotheses: 3,
  minEvidencePerTopHypothesis: 3,
  /**
   * The only limit denominated in money used to be the only one with no
   * default: `maxModelCostUsd: input.maxModelCostUsd ?? null`. `null` means
   * "unlimited" at every one of the four places that read it — the spend gate
   * and the pre-dispatch reservation in harness.ts, canAffordTask, and the
   * partial-report ceiling — so a run created from the UI without that field
   * filled in executed with every financial guard disabled, bounded only by
   * iterations and runtime, both of which reset on resume.
   *
   * A conservative default is the right failure mode: a run that stops early
   * costs a re-launch, a run that never stops costs whatever it costs. An
   * explicitly uncapped run is still expressible by passing null on purpose.
   */
  maxModelCostUsd: 2.0,
};

export async function createRun(input: CreateRunInput) {
  const project = await prisma.project.findUnique({ where: { id: input.projectId } });
  if (!project) throw notFound();
  if (project.userId !== input.userId) throw forbidden();

  const sourceConfig = mergeSourceConfig(input.sourceConfig);

  const run = await prisma.researchRun.create({
    data: {
      projectId: input.projectId,
      userId: input.userId,
      status: "queued",
      researchGoal: input.researchGoal.trim().slice(0, 4000),
      domain: input.domain ?? project.domain ?? null,
      constraints: (input.constraints ?? {}) as object,
      sourceConfig: sourceConfig as object,
      modelConfig: (input.modelConfig ?? {}) as object,
      maxIterations: input.maxIterations ?? DEFAULTS.maxIterations,
      maxRuntimeMinutes: input.maxRuntimeMinutes ?? DEFAULTS.maxRuntimeMinutes,
      maxSources: input.maxSources ?? DEFAULTS.maxSources,
      maxHypotheses: input.maxHypotheses ?? DEFAULTS.maxHypotheses,
      // `undefined` takes the default; an explicit `null` still means uncapped,
      // so a caller that means it can say so.
      maxModelCostUsd: input.maxModelCostUsd === undefined ? DEFAULTS.maxModelCostUsd : input.maxModelCostUsd,
    },
  });

  // Optional: attach skills to the run on creation.
  if (input.skillIds && input.skillIds.length > 0) {
    const owned = await prisma.skill.findMany({
      where: { id: { in: input.skillIds }, userId: input.userId },
      select: { id: true },
    });
    if (owned.length > 0) {
      await prisma.runSkill.createMany({
        data: owned.map((s) => ({ runId: run.id, skillId: s.id, enabled: true })),
        skipDuplicates: true,
      });
    }
  }

  await emitEvent({
    runId: run.id,
    agentName: "SupervisorAgent",
    eventType: "info",
    title: "Run created",
    message: `Queued run for project '${project.title}'.`,
  });

  try {
    await enqueueRun({ runId: run.id, reason: "user_created" });
  } catch (err) {
    // A `queued` run with no job is a run that nothing will ever start, and
    // nothing will ever notice: findStaleSessions only reconciles runs with
    // status `running` that own an active session, and this row has neither.
    // Logging the failure and returning 201 with a queued run made a dead row
    // indistinguishable from a live one in the UI, for as long as anyone cared
    // to wait. Record what actually happened and fail the request.
    logger.error({ err, runId: run.id }, "failed to enqueue run");
    // A rejected promise is not proof the Redis write never landed. `queue.add`
    // can time out, or the socket can drop, after the command reached Redis —
    // in which case a real job exists. harness.ts's start-of-session guard
    // honours only `cancelled`, `completed` and `paused`; `failed` is not in
    // that list, so the worker would claim that job and execute a full paid run
    // for a request this function answered with 503. Removing the job is what
    // makes the 503 true. removeRunFromQueue swallows a locked/errored
    // *removal*, but its getJob can still throw, so it gets its own guard: the
    // enqueue failure is the error worth reporting.
    try {
      await removeRunFromQueue(run.id);
    } catch (removeErr) {
      logger.error({ err: removeErr, runId: run.id }, "could not remove the job of a run whose enqueue failed");
    }
    await prisma.researchRun.update({
      where: { id: run.id },
      data: {
        status: "failed",
        error: `enqueue_failed: ${String(err)}`.slice(0, 1000),
        completedAt: new Date(),
      },
    });
    await emitEvent({
      runId: run.id,
      agentName: "SupervisorAgent",
      eventType: "error",
      title: "Run could not be queued",
      message: `The run was created but could not be handed to the worker queue: ${String(err)}`,
    });
    throw new HttpError(503, "enqueue_failed");
  }

  return run;
}

function mergeSourceConfig(input?: Record<string, unknown>) {
  const merged: Record<string, { enabled: boolean; maxResults: number }> = {};
  for (const [k, v] of Object.entries(DEFAULT_SOURCE_CONFIG)) {
    const override = (input?.[k] ?? {}) as Partial<{ enabled: boolean; maxResults: number }>;
    merged[k] = {
      enabled: override.enabled ?? v.enabled,
      maxResults: clamp(override.maxResults ?? v.maxResults, 1, 100),
    };
  }
  return merged;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/**
 * Cost floor for a model call whose usage was never reported.
 *
 * An aborted or errored call still consumed input tokens on the provider's
 * side; the only thing missing is our record of how many. Charging it zero is
 * the one answer guaranteed to be wrong. This is deliberately a flat, modest
 * floor rather than an estimate: it is a statement that *something* was spent,
 * sized so that a handful of failures nudges the budget while a storm of them
 * stops the run.
 */
const UNKNOWN_CALL_COST_FLOOR_USD = 0.002;

/**
 * Sum of model-call cost recorded so far for a run.
 *
 * Calls whose usage was never reported — aborted mid-flight by a user
 * interrupt or a skip, or errored after the provider had already read the
 * prompt — are written with `estimatedCostUsd = NULL`. Summing only the
 * non-null rows counted every one of them as free, and the previous docstring
 * stated that as if it were the specification.
 *
 * It is not a gate that merely under-fires. scripts/cost-guard.ts, the
 * "independent" external ceiling, calls this same function — so a run whose
 * calls are being aborted was invisible to both guards at once, and aborting
 * calls is exactly what the Stop button does.
 */
export async function getModelCostUsd(runId: string): Promise<number> {
  const [agg, unknown] = await Promise.all([
    prisma.modelCall.aggregate({ where: { runId }, _sum: { estimatedCostUsd: true } }),
    prisma.modelCall.count({ where: { runId, estimatedCostUsd: null } }),
  ]);
  return (agg._sum.estimatedCostUsd ?? 0) + unknown * UNKNOWN_CALL_COST_FLOOR_USD;
}

export async function getRunForUser(runId: string, userId: string) {
  const run = await prisma.researchRun.findUnique({
    where: { id: runId },
    include: { project: true },
  });
  if (!run) throw notFound();
  if (run.userId !== userId) throw forbidden();
  return run;
}

export async function pauseRun(runId: string, userId: string) {
  const run = await getRunForUser(runId, userId);
  if (!["queued", "running"].includes(run.status)) {
    throw new HttpError(409, `cannot_pause_status:${run.status}`);
  }
  // Status first, queue second.
  //
  // The old order removed the job and *then* wrote `paused`. Between the two,
  // a failed or lost update left the job gone and the row still `queued`:
  // nothing would ever start that run, and findStaleSessions cannot see it
  // either — it only reconciles runs whose status is `running` and that own an
  // active session. The run was simply lost, with a 500 as the only trace.
  //
  // Writing the status first inverts the risk: if the update fails nothing has
  // been removed and the run is exactly as it was, and harness.ts:133 now
  // returns without starting a session whose run reads `paused`, so a job left
  // behind in the queue is no longer a run that executes.
  await prisma.researchRun.update({ where: { id: runId }, data: { status: "paused" } });
  if (run.status === "queued") {
    // The removal is now belt-and-braces rather than the mechanism — but its
    // *refusal* still carries information nothing else does. BullMQ refuses to
    // remove a job a worker currently holds, and a worker that holds this job
    // may already have read the run row (harness.ts:121) before we wrote
    // `paused` and be about to write `running` over it (harness.ts:139). That
    // pause would vanish, so it has to be refused rather than reported as done.
    const removal = await removeRunFromQueue(runId);
    if (removal.outcome === "locked" || removal.outcome === "error") {
      // Nothing was removed in either case, so putting the status back restores
      // the run exactly — job included — instead of leaving a `paused` row the
      // caller was told was not paused.
      await prisma.researchRun.update({ where: { id: runId }, data: { status: run.status } });
      if (removal.outcome === "locked") throw new HttpError(409, "cannot_pause_claimed_run");
      throw new HttpError(503, `cannot_pause_queue_unreachable:${removal.error ?? "unknown"}`);
    }
    // "absent" and "removed" are both fine: no job means nothing will pick this
    // run up, so the status write alone genuinely pauses it.
  }
  await emitEvent({
    runId,
    agentName: "SupervisorAgent",
    eventType: "session_paused",
    title: "Run paused",
    message: "User paused the run.",
  });
}

export async function resumeRun(runId: string, userId: string) {
  const run = await getRunForUser(runId, userId);
  if (run.status !== "paused") {
    throw new HttpError(409, `cannot_resume_status:${run.status}`);
  }
  await prisma.researchRun.update({ where: { id: runId }, data: { status: "queued" } });
  try {
    await enqueueRun({ runId, reason: "user_resumed" });
  } catch (err) {
    // enqueueRun now throws — on a missing REDIS_URL, on a rejected
    // `existing.remove()`, on an unreachable queue. Leaving the row `queued`
    // after that turns a safely paused run into a permanently queued one: no
    // job will ever start it, and findStaleSessions cannot reconcile it either
    // (it requires status `running` plus an active session). In the UI it is
    // indistinguishable from a run that is about to start, forever.
    //
    // Restoring `paused` is enough on its own — no removeRunFromQueue here,
    // unlike createRun's compensation. If the Redis write did land despite the
    // rejection, harness.ts:133 returns without starting a session whose run
    // reads `paused`, so a surviving job is inert. (createRun's row says
    // `failed`, which that guard does not honour, which is why it must remove.)
    logger.error({ err, runId }, "failed to enqueue resumed run");
    await prisma.researchRun.update({ where: { id: runId }, data: { status: "paused" } });
    await emitEvent({
      runId,
      agentName: "SupervisorAgent",
      eventType: "error",
      title: "Run could not be resumed",
      message: `The run stays paused: the worker queue could not be reached: ${String(err)}`,
    });
    throw new HttpError(503, "enqueue_failed");
  }
  await emitEvent({
    runId,
    agentName: "SupervisorAgent",
    eventType: "session_resumed",
    title: "Run resumed",
    message: "User resumed the run.",
  });
}

export async function cancelRun(runId: string, userId: string) {
  const run = await getRunForUser(runId, userId);
  if (["completed", "completed_with_limit", "failed", "cancelled"].includes(run.status)) {
    return;
  }
  await prisma.researchRun.update({
    where: { id: runId },
    data: { status: "cancelled", completedAt: new Date() },
  });
  const sessions = await prisma.agentSession.findMany({ where: { runId } });
  for (const s of sessions) await cancelPendingTasksForSession(s.id);
  await removeRunFromQueue(runId);
  const delivery = await publishBestEffort(runId, { type: "interrupt", reason: "cancelled" });
  await emitEvent({
    runId,
    agentName: "SupervisorAgent",
    eventType: "session_cancelled",
    title: "Run cancelled",
    message:
      delivery && delivery.localListeners + (delivery.redisSubscribers ?? 0) > 0
        ? "User cancelled the run."
        : // The `cancelled` status is already committed and the supervisor loop
          // checks it every iteration, so the cancellation itself is real. What
          // did not happen is the immediate abort of the in-flight model call —
          // the run stops at the next iteration boundary instead, and that costs
          // money. Say so in the log rather than letting it read as a clean stop.
          "User cancelled the run. No live worker received the abort signal; an in-flight step will not be aborted until the next supervisor check.",
  });
}

/**
 * Publish a control message whose primary effect is already durable in
 * Postgres (cancel, config update, skip).
 *
 * publishControl no longer swallows transport errors, and it must not: for an
 * interrupt, the message *is* the whole effect. But for these three the DB
 * write is authoritative and the supervisor picks it up on its next iteration,
 * so a Redis failure is a loss of immediacy, not a failed operation — reporting
 * it as a failed cancel would be the same lie in the other direction. Record it
 * where it can be seen and carry on. Returns null when nothing was published.
 */
async function publishBestEffort(runId: string, msg: ControlMessage): Promise<ControlDelivery | null> {
  try {
    return await publishControl(runId, msg);
  } catch (err) {
    logger.error({ err: String(err), runId, type: msg.type }, "control publish failed");
    await emitEvent({
      runId,
      agentName: "SupervisorAgent",
      eventType: "error",
      title: `Control signal '${msg.type}' was not delivered`,
      message: `The change is committed, but the live worker could not be signalled: ${String(err)}. It will take effect at the next supervisor iteration.`,
    });
    return null;
  }
}

export async function duplicateRun(runId: string, userId: string) {
  const run = await getRunForUser(runId, userId);
  return createRun({
    userId,
    projectId: run.projectId,
    researchGoal: run.researchGoal,
    domain: run.domain,
    constraints: run.constraints as Record<string, unknown>,
    sourceConfig: run.sourceConfig as Record<string, unknown>,
    modelConfig: run.modelConfig as Record<string, unknown>,
    maxIterations: run.maxIterations,
    maxRuntimeMinutes: run.maxRuntimeMinutes,
    maxSources: run.maxSources,
    maxHypotheses: run.maxHypotheses,
    // Pass the value through, `null` included. `?? undefined` collapsed
    // "deliberately uncapped" into "unspecified", and createRun turns
    // unspecified into DEFAULTS.maxModelCostUsd — so duplicating an uncapped
    // run silently produced a $2.00-capped one, erasing the exact distinction
    // createRun's own comment exists to preserve.
    maxModelCostUsd: run.maxModelCostUsd,
  });
}

// ---------------------------------------------------------------------------
// Live controls: config, interrupt, skip, messages.
// ---------------------------------------------------------------------------

export interface UpdateRunConfigPatch {
  maxIterations?: number;
  maxRuntimeMinutes?: number;
  maxSources?: number;
  maxHypotheses?: number;
  /** Convenience deltas: add to current run config. */
  addRuntimeMinutes?: number;
  addIterations?: number;
  /** Sentinel to "finish now": flip maxIterations down to the current iteration. */
  finishNow?: boolean;
}

export async function updateRunConfig(runId: string, userId: string, patch: UpdateRunConfigPatch) {
  const run = await getRunForUser(runId, userId);
  const data: Record<string, number> = {};
  if (patch.maxIterations !== undefined) {
    if (patch.maxIterations < 1 || patch.maxIterations > 500) throw badRequest("max_iterations_out_of_range");
    data.maxIterations = patch.maxIterations;
  }
  if (patch.addIterations !== undefined) {
    if (patch.addIterations < 1 || patch.addIterations > 200) throw badRequest("add_iterations_out_of_range");
    data.maxIterations = Math.min(500, run.maxIterations + patch.addIterations);
  }
  if (patch.maxRuntimeMinutes !== undefined) {
    if (patch.maxRuntimeMinutes < 1 || patch.maxRuntimeMinutes > 60 * 24) throw badRequest("max_runtime_out_of_range");
    data.maxRuntimeMinutes = patch.maxRuntimeMinutes;
  }
  if (patch.addRuntimeMinutes !== undefined) {
    if (patch.addRuntimeMinutes < 1 || patch.addRuntimeMinutes > 60 * 12) throw badRequest("add_runtime_out_of_range");
    data.maxRuntimeMinutes = Math.min(60 * 24, run.maxRuntimeMinutes + patch.addRuntimeMinutes);
  }
  if (patch.maxSources !== undefined) {
    if (patch.maxSources < 5 || patch.maxSources > 1000) throw badRequest("max_sources_out_of_range");
    data.maxSources = patch.maxSources;
  }
  if (patch.maxHypotheses !== undefined) {
    if (patch.maxHypotheses < 3 || patch.maxHypotheses > 500) throw badRequest("max_hypotheses_out_of_range");
    data.maxHypotheses = patch.maxHypotheses;
  }
  if (patch.finishNow) {
    const session = await prisma.agentSession.findFirst({ where: { runId }, orderBy: { createdAt: "desc" } });
    const iter = session?.iterationCount ?? 0;
    data.maxIterations = Math.max(1, iter);
    data.maxRuntimeMinutes = Math.max(1, Math.ceil(((Date.now() - (run.startedAt?.getTime() ?? Date.now())) / 60_000) + 1));
  }
  if (Object.keys(data).length === 0) throw badRequest("no_changes");
  await prisma.researchRun.update({ where: { id: runId }, data });
  await emitEvent({
    runId,
    agentName: "SupervisorAgent",
    eventType: "config_updated",
    title: "Run config updated",
    message: summarizeConfig(data, patch),
    payload: data,
  });
  await publishBestEffort(runId, { type: "config_updated" });
  return prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
}

function summarizeConfig(data: Record<string, number>, patch: UpdateRunConfigPatch): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(data)) parts.push(`${k}=${v}`);
  if (patch.finishNow) parts.unshift("finishNow");
  return parts.join(", ");
}

export interface SkipStepInput {
  agentName?: string;
  /** Skip just the currently-running step (without disabling the agent). */
  currentOnly?: boolean;
  /** Re-enable an agent the user previously disabled. */
  enable?: boolean;
}

export async function skipStep(runId: string, userId: string, opts: SkipStepInput) {
  const run = await getRunForUser(runId, userId);
  let disabled = [...(run.disabledAgents ?? [])];
  let message = "";
  if (opts.agentName) {
    const target = opts.agentName.trim();
    if (!target) throw badRequest("invalid_agent_name");
    if (opts.enable) {
      disabled = disabled.filter((a) => a !== target);
      message = `Re-enabled ${target}.`;
    } else if (!disabled.includes(target)) {
      disabled.push(target);
      message = `Disabled ${target} for the rest of this run.`;
    } else {
      message = `${target} is already disabled.`;
    }
  } else if (opts.currentOnly !== false) {
    message = "Skipped current step.";
  }
  await prisma.researchRun.update({
    where: { id: runId },
    data: {
      disabledAgents: disabled,
      skipCurrent: opts.agentName ? false : true,
    },
  });
  await emitEvent({
    runId,
    agentName: "SupervisorAgent",
    eventType: "step_skipped",
    title: message || "Skip requested",
    message,
    payload: { agentName: opts.agentName, currentOnly: opts.currentOnly, enable: opts.enable, disabledAgents: disabled },
  });
  await publishBestEffort(runId, { type: "skip", agentName: opts.agentName, reason: message });
  return prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
}

/**
 * Stop the in-flight step.
 *
 * Unlike pause/cancel/config, an interrupt writes nothing to Postgres: the
 * pubsub message is the entire mechanism. If it reaches no subscriber, nothing
 * whatsoever happened — the model call keeps streaming and keeps billing. This
 * used to emit "User pressed Stop" *before* publishing and then swallow any
 * delivery failure, so the durable event log recorded a stop that never
 * occurred. Publish first, record what was actually delivered, and fail loudly
 * when it was delivered to nobody.
 */
export async function interruptRun(
  runId: string,
  userId: string,
  reason?: string,
): Promise<ControlDelivery> {
  await getRunForUser(runId, userId);
  const delivery = await publishControl(runId, { type: "interrupt", reason });
  const reached = delivery.localListeners + (delivery.redisSubscribers ?? 0);
  await emitEvent({
    runId,
    agentName: "SupervisorAgent",
    eventType: reached > 0 ? "task_aborted" : "error",
    title: reached > 0 ? "User pressed Stop" : "Stop request reached no worker",
    message:
      reached > 0
        ? (reason ?? "User requested interrupt.")
        : `Interrupt was published but no worker is subscribed to this run's control channel; nothing was aborted. ${reason ?? ""}`.trim(),
    payload: { reason, ...delivery },
  });
  if (reached === 0) {
    throw new HttpError(503, "interrupt_not_delivered");
  }
  return delivery;
}

export async function appendRunMessage(runId: string, userId: string, content: string) {
  const trimmed = content.trim();
  if (!trimmed) throw badRequest("empty_message");
  if (trimmed.length > 8000) throw badRequest("message_too_long");
  const run = await getRunForUser(runId, userId);
  const msg = await prisma.runMessage.create({
    data: {
      runId,
      userId,
      content: trimmed.slice(0, 8000),
    },
  });
  await emitEvent({
    runId,
    agentName: "User",
    eventType: "user_message",
    title: trimmed.slice(0, 80),
    message: trimmed,
    payload: { messageId: msg.id },
  });
  // Write as a high-importance memory so every downstream agent surfaces it.
  const session = await prisma.agentSession.findFirst({
    where: { runId },
    orderBy: { createdAt: "desc" },
  });
  if (session) {
    await writeMemory({
      runId,
      sessionId: session.id,
      memoryType: "user_instruction",
      title: `User follow-up (${msg.createdAt.toISOString()})`,
      content: trimmed,
      importanceScore: 0.95,
    });
  }
  // If the run has terminated, re-enqueue so the agent can act on the message.
  if (["completed", "completed_with_limit", "failed", "cancelled"].includes(run.status)) {
    // maxIterations is documented as a per-run limit but is enforced against
    // `session.iterationCount`, and harness.ts's ensureSession only reuses a
    // session whose status is active/paused. A terminal run's session is
    // `completed`, so re-queuing minted a fresh session with iterationCount = 0
    // and the run received a whole second iteration budget for the price of one
    // chat message — repeatable as often as the user cared to type. Hand the
    // terminal session back (status `paused`, which is what ensureSession
    // looks for) so the count carries forward and the limit means what it says.
    const carriedIterations = session?.iterationCount ?? 0;

    // Re-entering with the budget already spent is not free. The supervisor's
    // first act would be to re-hit the same gate, and finalizeWithLimit
    // dispatches a paid partial MetaReview — the most expensive single call a
    // run makes — producing a second report of the same kind as the first. So a
    // follow-up message must not be a way to spend money on a run that has
    // stopped: raising maxIterations or maxModelCostUsd (PATCH /config) is the
    // explicit act that grants more budget, and typing a message is not.
    const spentUsd = run.maxModelCostUsd == null ? 0 : await getModelCostUsd(runId);
    const outOfCost = run.maxModelCostUsd != null && spentUsd >= run.maxModelCostUsd;
    const outOfIterations = carriedIterations >= run.maxIterations;

    if (outOfCost || outOfIterations) {
      await emitEvent({
        runId,
        agentName: "SupervisorAgent",
        eventType: "budget_limit",
        title: "Follow-up message stored, run not resumed",
        message: outOfCost
          ? `Run has spent $${spentUsd.toFixed(4)} of its $${run.maxModelCostUsd!.toFixed(4)} budget; resuming would immediately re-hit the cost limit and pay for another partial report. Raise maxModelCostUsd to continue.`
          : `Run has used ${carriedIterations} of ${run.maxIterations} iterations; resuming would immediately re-hit the iteration limit. Raise maxIterations to continue.`,
        payload: { spentUsd, maxModelCostUsd: run.maxModelCostUsd, carriedIterations, maxIterations: run.maxIterations },
      });
    } else {
      // Everything below destroys the terminal record BEFORE an enqueue that
      // can now throw (missing REDIS_URL, a rejected `existing.remove()`, an
      // unreachable queue). Without compensation the failure left the run in
      // the worst state this system has: the completion record gone
      // (completedAt and error nulled, session reopened), status `queued`, and
      // no job — which nothing starts and findStaleSessions cannot see, since
      // it only reconciles runs whose status is `running` and that own an
      // active session. A finished run would simply disappear into limbo
      // because a chat message arrived while Redis was down.
      //
      // Same shape as createRun's compensation: remember what was true, and
      // put it back if the enqueue does not happen.
      const priorRun = { status: run.status, completedAt: run.completedAt, error: run.error };
      const reopenedSession =
        session && !["active", "paused"].includes(session.status)
          ? { id: session.id, status: session.status, completedAt: session.completedAt }
          : null;

      if (reopenedSession) {
        await prisma.agentSession.update({
          where: { id: reopenedSession.id },
          data: { status: "paused", completedAt: null },
        });
      }
      await prisma.researchRun.update({
        where: { id: runId },
        // `error` holds the reason the run stopped (e.g. "max_cost"). Leaving it
        // set on a run that is queued and running again describes a failure that
        // is no longer happening, and survives into the next completion.
        data: { status: "queued", completedAt: null, error: null },
      });
      try {
        await enqueueRun({ runId, reason: "follow_up_message" });
      } catch (err) {
        logger.error({ err, runId }, "failed to enqueue run for follow-up message");
        await prisma.researchRun.update({ where: { id: runId }, data: priorRun });
        if (reopenedSession) {
          await prisma.agentSession.update({
            where: { id: reopenedSession.id },
            data: { status: reopenedSession.status, completedAt: reopenedSession.completedAt },
          });
        }
        await emitEvent({
          runId,
          agentName: "SupervisorAgent",
          eventType: "error",
          title: "Follow-up message stored, run could not be resumed",
          message:
            `The message was recorded, but the worker queue could not be reached: ${String(err)}. ` +
            `The run has been left in its previous '${priorRun.status}' state rather than queued with no job.`,
        });
        throw new HttpError(503, "enqueue_failed");
      }
    }
  }
  await publishBestEffort(runId, { type: "user_message", preview: trimmed.slice(0, 80) });
  return msg;
}
