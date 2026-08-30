import type { AgentTask, TaskStatus } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { emitEvent } from "./events";

export interface CreateTaskInput {
  runId: string;
  sessionId: string;
  agentName: string;
  title: string;
  description: string;
  input?: Record<string, unknown>;
  completionCriteria?: Record<string, unknown>;
  verificationCriteria?: Record<string, unknown>;
  priority?: number;
  parentTaskId?: string;
}

export async function createTask(t: CreateTaskInput): Promise<AgentTask> {
  const task = await prisma.agentTask.create({
    data: {
      runId: t.runId,
      sessionId: t.sessionId,
      agentName: t.agentName,
      title: t.title,
      description: t.description,
      priority: t.priority ?? 0,
      parentTaskId: t.parentTaskId ?? null,
      input: (t.input ?? {}) as any,
      completionCriteria: (t.completionCriteria ?? {}) as any,
      verificationCriteria: (t.verificationCriteria ?? {}) as any,
    },
  });
  await emitEvent({
    runId: t.runId,
    sessionId: t.sessionId,
    taskId: task.id,
    agentName: t.agentName,
    eventType: "task_created",
    title: `Task created: ${t.title}`,
    message: t.description,
  });
  return task;
}

export async function startTask(taskId: string): Promise<AgentTask> {
  return prisma.agentTask.update({
    where: { id: taskId },
    data: { status: "running" satisfies TaskStatus, startedAt: new Date() },
  });
}

export interface CompleteTaskInput {
  taskId: string;
  output?: unknown;
  verificationResult?: Record<string, unknown>;
}

/**
 * Marks a task `completed`.
 *
 * `verificationResult` is the only durable record of whether anything checked
 * this task's work, and it was optional: omitting it left the column NULL, and
 * a NULL is what a task that was never verified and a task whose verifier row
 * simply wasn't passed through both look like. Every audit script in this repo
 * reads exactly this kind of column to answer "was this checked?", and a NULL
 * answers "no idea" while reading as "nothing to report".
 *
 * A caller that supplies nothing now gets an explicit `verified: false` record
 * instead of a hole. Nothing in production reads this field to make a decision,
 * so this is a change to what the run can prove afterwards, not to control flow.
 */
export async function completeTask({ taskId, output, verificationResult }: CompleteTaskInput) {
  const verification =
    verificationResult ??
    ({
      verified: false,
      reason: "completeTask was called without a verification result — this task's work was never checked",
    } satisfies Record<string, unknown>);
  return prisma.agentTask.update({
    where: { id: taskId },
    data: {
      status: "completed",
      completedAt: new Date(),
      output: (output ?? undefined) as any,
      verificationResult: verification as any,
    },
  });
}

export interface FailTaskOptions {
  verificationResult?: Record<string, unknown>;
  /** Circuit-breaker classification — see src/lib/agents/core/circuit-breaker.ts. */
  failureKind?: string;
  failureFingerprint?: string;
  failureDiagnostics?: Record<string, unknown>;
}

export async function failTask(taskId: string, reason: string, opts?: FailTaskOptions) {
  return prisma.agentTask.update({
    where: { id: taskId },
    data: {
      status: "failed",
      completedAt: new Date(),
      failureReason: reason,
      verificationResult: (opts?.verificationResult ?? undefined) as any,
      failureKind: opts?.failureKind ?? null,
      failureFingerprint: opts?.failureFingerprint ?? null,
      failureDiagnostics: (opts?.failureDiagnostics ?? undefined) as any,
    },
  });
}

/**
 * NOTE on `completedAt` in this file: `failTask`, `blockTask` and
 * `cancelPendingTasksForSession` all stamp it, so on an AgentTask row it means
 * "reached a terminal state at", NOT "finished its work at". Every query that
 * treats it as the latter must also filter `status: "completed"` — as
 * `evidence-freshness.ts` and `stagnation.ts` correctly do. A query that orders
 * or counts on `completedAt` alone will count failures, blocks and
 * cancellations as completed work.
 */
export async function blockTask(taskId: string, reason: string) {
  return prisma.agentTask.update({
    where: { id: taskId },
    data: { status: "blocked", completedAt: new Date(), failureReason: reason },
  });
}

export async function cancelPendingTasksForSession(sessionId: string) {
  return prisma.agentTask.updateMany({
    where: { sessionId, status: { in: ["pending", "running"] } },
    data: { status: "cancelled", completedAt: new Date() },
  });
}
