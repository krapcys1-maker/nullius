import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import bcrypt from "bcryptjs";

/**
 * Every case here is the same defect wearing a different hat: an operation that
 * did not happen, reported to the caller as an operation that did.
 *
 *  [1] a follow-up message on a finished run silently granted it a fresh
 *      iteration budget, because the per-run limit is enforced against a
 *      per-session counter and the re-queued run got a brand-new session;
 *  [2] pausing a `queued` run returned 200 while the worker went on to run it;
 *  [3] Stop reported success whether or not anything received the interrupt;
 *  [5] a run whose enqueue failed was returned as a 201 `queued` run that
 *      nothing would ever start and nothing would ever reconcile.
 *
 * The BullMQ queue is mocked so these assertions are about the service layer's
 * contract and never race a real worker.
 */

const { enqueueRunMock, removeRunFromQueueMock } = vi.hoisted(() => ({
  enqueueRunMock: vi.fn(),
  removeRunFromQueueMock: vi.fn(),
}));

vi.mock("@/lib/jobs/queue", () => ({
  enqueueRun: enqueueRunMock,
  removeRunFromQueue: removeRunFromQueueMock,
}));

import { prisma } from "@/lib/db/prisma";
import {
  appendRunMessage,
  createRun,
  interruptRun,
  pauseRun,
} from "@/lib/runs/service";
import { subscribeControl, _resetLocalControlBus } from "@/lib/realtime/control";
import { HttpError } from "@/lib/auth/errors";

// Force the control bus onto its in-process fallback so "who received this
// interrupt" is exactly countable. (Imports are hoisted, so the Prisma client
// has already loaded .env by the time this runs.)
delete process.env.REDIS_URL;

let userId: string;
let projectId: string;
const runIds: string[] = [];

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `honesty-${Date.now()}@researchos.local`, passwordHash, name: "H" },
  });
  userId = u.id;
  const p = await prisma.project.create({
    data: { userId, title: "Honesty test", domain: "General biology" },
  });
  projectId = p.id;
});

afterAll(async () => {
  const ids = { in: runIds };
  await prisma.agentEvent.deleteMany({ where: { runId: ids } });
  await prisma.agentMemory.deleteMany({ where: { runId: ids } });
  await prisma.runMessage.deleteMany({ where: { runId: ids } });
  await prisma.modelCall.deleteMany({ where: { runId: ids } });
  await prisma.agentSession.deleteMany({ where: { runId: ids } });
  await prisma.researchRun.deleteMany({ where: { id: ids } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

beforeEach(() => {
  enqueueRunMock.mockReset().mockResolvedValue({ outcome: "added", job: { id: "job" } });
  removeRunFromQueueMock.mockReset().mockResolvedValue({ outcome: "removed" });
  _resetLocalControlBus();
});

async function insertRun(overrides: Record<string, unknown> = {}): Promise<string> {
  const row = await prisma.researchRun.create({
    data: {
      userId,
      projectId,
      researchGoal: "Identify mechanism-grounded hypotheses about cellular aging.",
      maxIterations: 10,
      maxRuntimeMinutes: 60,
      maxSources: 10,
      maxHypotheses: 5,
      status: "queued",
      sourceConfig: {},
      ...overrides,
    },
  });
  runIds.push(row.id);
  return row.id;
}

/**
 * harness.ts ensureSession(), copied verbatim (harness.ts:477): the session the
 * worker will pick up on the next run is the newest one whose status is active
 * or paused. Anything else and it creates a fresh session with iterationCount 0.
 */
function sessionTheWorkerWouldReuse(runId: string) {
  return prisma.agentSession.findFirst({
    where: { runId, status: { in: ["active", "paused"] } },
    orderBy: { createdAt: "desc" },
  });
}

describe("[1] a follow-up message does not mint a new iteration budget", () => {
  it("hands the terminal session back so its iteration count carries into the resumed run", async () => {
    const runId = await insertRun({ status: "completed_with_limit", error: "max_runtime", maxIterations: 10 });
    await prisma.agentSession.create({
      data: { runId, status: "completed", maxIterations: 10, iterationCount: 4, completedAt: new Date() },
    });

    await appendRunMessage(runId, userId, "Please also look at mitochondrial mechanisms.");

    const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("queued");
    expect(enqueueRunMock).toHaveBeenCalledTimes(1);

    const reusable = await sessionTheWorkerWouldReuse(runId);
    // 4 iterations already spent stay spent. Without this there is no session
    // for the worker to reuse, so it starts a second one at 0 and the run gets
    // all 10 iterations again — once per message, indefinitely.
    expect(reusable).not.toBeNull();
    expect(reusable!.iterationCount).toBe(4);
    expect(await prisma.agentSession.count({ where: { runId } })).toBe(1);

    // The reason the run stopped is over; leaving it set describes a failure
    // that is no longer happening and survives into the next completion.
    expect(run.error).toBeNull();
  });

  it("refuses to resume a run that has already spent its cost budget", async () => {
    const runId = await insertRun({
      status: "completed_with_limit",
      error: "max_cost",
      maxModelCostUsd: 0.05,
    });
    await prisma.agentSession.create({
      data: { runId, status: "completed", maxIterations: 10, iterationCount: 2, completedAt: new Date() },
    });
    await prisma.modelCall.create({
      data: {
        runId,
        agentName: "MetaReviewAgent",
        provider: "deepseek",
        model: "deepseek-v4-pro",
        status: "ok",
        estimatedCostUsd: 0.06,
      },
    });

    await appendRunMessage(runId, userId, "One more thing: check human cohorts too.");

    // Re-entering here is not free: the supervisor re-hits the cost gate on its
    // first tick and finalizeWithLimit pays for another partial MetaReview.
    const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("completed_with_limit");
    expect(enqueueRunMock).not.toHaveBeenCalled();

    const event = await prisma.agentEvent.findFirst({ where: { runId, eventType: "budget_limit" } });
    expect(event?.title).toContain("not resumed");
    // The message itself is still recorded — it is only the paid re-entry that
    // is refused.
    expect(await prisma.runMessage.count({ where: { runId } })).toBe(1);
  });

  it("refuses to resume a run that has already spent its iteration budget", async () => {
    const runId = await insertRun({ status: "completed_with_limit", error: "max_iterations", maxIterations: 5 });
    await prisma.agentSession.create({
      data: { runId, status: "completed", maxIterations: 5, iterationCount: 5, completedAt: new Date() },
    });

    await appendRunMessage(runId, userId, "Keep going please.");

    const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("completed_with_limit");
    expect(enqueueRunMock).not.toHaveBeenCalled();
  });
});

describe("[2] pausing a queued run", () => {
  it("refuses when a worker already holds the job, instead of writing a status that will be overwritten", async () => {
    const runId = await insertRun({ status: "queued" });
    // BullMQ refuses to remove a job a worker currently holds. That refusal is
    // the only evidence available that runSession has already read this run and
    // is about to write `running` over our `paused`.
    removeRunFromQueueMock.mockResolvedValue({ outcome: "locked", error: "locked by another worker" });

    const err = await pauseRun(runId, userId).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    expect((err as HttpError).message).toBe("cannot_pause_claimed_run");

    const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("queued");
  });

  it("takes the job out of the queue when it pauses an unclaimed one, so nothing picks it up later", async () => {
    const runId = await insertRun({ status: "queued" });

    await pauseRun(runId, userId);

    // The worker's start-of-session terminal check knows only `cancelled` and
    // `completed`; a paused job left in the queue is simply run.
    expect(removeRunFromQueueMock).toHaveBeenCalledWith(runId);
    const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("paused");
  });

  it("still pauses a running run without touching the queue", async () => {
    const runId = await insertRun({ status: "running" });
    await pauseRun(runId, userId);
    expect(removeRunFromQueueMock).not.toHaveBeenCalled();
    const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("paused");
  });
});

describe("[3] Stop reports what was actually delivered", () => {
  it("fails when no worker is subscribed, and records that nothing was aborted", async () => {
    const runId = await insertRun({ status: "running" });

    const err = await interruptRun(runId, userId, "stop it").catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(503);

    const events = await prisma.agentEvent.findMany({ where: { runId } });
    // The old order emitted "User pressed Stop" (task_aborted) *before*
    // publishing and regardless of delivery, so the durable log recorded a stop
    // that never happened.
    expect(events.some((e) => e.eventType === "task_aborted")).toBe(false);
    expect(events.some((e) => e.eventType === "error" && e.title.includes("no worker"))).toBe(true);
  });

  it("succeeds and records task_aborted when a subscriber receives it", async () => {
    const runId = await insertRun({ status: "running" });
    const received: unknown[] = [];
    const sub = await subscribeControl(runId, (m) => received.push(m));
    try {
      const delivery = await interruptRun(runId, userId, "stop it");
      expect(delivery.localListeners).toBe(1);
      expect(received).toHaveLength(1);
    } finally {
      await sub.unsubscribe();
    }
    const event = await prisma.agentEvent.findFirst({ where: { runId, eventType: "task_aborted" } });
    expect(event).not.toBeNull();
  });
});

describe("[5] createRun does not return a queued run it failed to queue", () => {
  it("marks the run failed and rejects when the enqueue throws", async () => {
    enqueueRunMock.mockRejectedValue(new Error("redis unreachable"));
    const goal = `Enqueue failure probe ${Date.now()} — must not read as queued.`;

    const err = await createRun({ userId, projectId, researchGoal: goal }).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(503);

    const run = await prisma.researchRun.findFirstOrThrow({ where: { researchGoal: goal } });
    runIds.push(run.id);
    // findStaleSessions only reconciles `running` runs that own an active
    // session, so a `queued` row with no job is invisible forever.
    expect(run.status).toBe("failed");
    expect(run.error).toContain("enqueue_failed");
  });
});
