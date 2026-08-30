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
  if (run.status === "queued") {
    // Writing `paused` is enough for a *running* run — the supervisor loop
    // re-reads the run row every iteration and yields on `paused` — but it is
    // not enough for a queued one, and this returned 200 as though it were:
    //
    //  - not yet claimed: the job is still in the queue, and the worker's
    //    start-of-session terminal check knows only `cancelled` and
    //    `completed`, so it picks the job up and runs the paused run anyway;
    //  - already claimed: runSession has read the run row and is about to
    //    write `running` over our `paused`, erasing the pause completely.
    //
    // Removing the job closes the first case. BullMQ refuses to remove a job a
    // worker currently holds, which is how we detect the second — and a pause
    // we cannot honour has to be refused, not reported as done.
    const removal = await removeRunFromQueue(runId);
    if (removal.outcome === "locked") {
      throw new HttpError(409, "cannot_pause_claimed_run");
    }
    if (removal.outcome === "error") {
      throw new HttpError(503, `cannot_pause_queue_unreachable:${removal.error ?? "unknown"}`);
    }
    // "absent" is fine: no job means nothing will pick this run up, so the
    // status write alone genuinely pauses it.
  }
  await prisma.researchRun.update({ where: { id: runId }, data: { status: "paused" } });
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
  await enqueueRun({ runId, reason: "user_resumed" });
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
    maxModelCostUsd: run.maxModelCostUsd ?? undefined,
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
      if (session && !["active", "paused"].includes(session.status)) {
        await prisma.agentSession.update({
          where: { id: session.id },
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
      await enqueueRun({ runId, reason: "follow_up_message" });
    }
  }
  await publishBestEffort(runId, { type: "user_message", preview: trimmed.slice(0, 80) });
  return msg;
}
