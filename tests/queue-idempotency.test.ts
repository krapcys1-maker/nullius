import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * [4] Resuming a run whose BullMQ job already finished must actually enqueue work.
 *
 * enqueueRun() uses a deterministic jobId (`run-<runId>`), and BullMQ treats a
 * job ID as unique forever: `queue.add()` with an existing ID is a silent no-op
 * *even when that job sits in a terminal state*. On 2026-08-25 that meant a
 * resumed run showed `queued` in Postgres while BullMQ had nothing runnable —
 * it idled for 76+ minutes while the worker drained unrelated jobs.
 *
 * The queue is mocked here rather than driving real Redis: forcing a job into
 * `completed` requires taking a BullMQ lock with a worker token, which makes an
 * integration test fragile and slow without testing more of the actual fix.
 * What matters is the branch — given an existing job in each state, does
 * enqueueRun retry it, leave it alone, or add a new one?
 */

const { addMock, getJobMock } = vi.hoisted(() => ({
  addMock: vi.fn().mockResolvedValue({ id: "added" }),
  getJobMock: vi.fn(),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation(() => ({ add: addMock, getJob: getJobMock })),
  QueueEvents: vi.fn().mockImplementation(() => ({})),
}));
vi.mock("ioredis", () => ({ default: vi.fn().mockImplementation(() => ({})) }));
vi.mock("@/lib/utils/env", () => ({ env: () => ({ REDIS_URL: "redis://127.0.0.1:56379" }) }));

import { enqueueRun, removeRunFromQueue } from "@/lib/jobs/queue";

function fakeJob(state: string) {
  return {
    id: "run-r1",
    getState: vi.fn().mockResolvedValue(state),
    retry: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  addMock.mockClear();
  getJobMock.mockReset();
});

describe("enqueueRun idempotency", () => {
  it("adds a new job when none exists for this run", async () => {
    getJobMock.mockResolvedValue(null);

    const result = await enqueueRun({ runId: "r1", reason: "user_created" });

    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock.mock.calls[0][2]).toMatchObject({ jobId: "run-r1" });
    expect(result.outcome).toBe("added");
  });

  it("[4] retries a COMPLETED job rather than silently no-opping", async () => {
    const job = fakeJob("completed");
    getJobMock.mockResolvedValue(job);

    const result = await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.retry).toHaveBeenCalledWith("completed");
    // Must NOT call add(): that is the silent no-op that caused the incident.
    expect(addMock).not.toHaveBeenCalled();
    expect(result.outcome).toBe("retried");
  });

  it("[4] retries a FAILED job too", async () => {
    const job = fakeJob("failed");
    getJobMock.mockResolvedValue(job);

    const result = await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.retry).toHaveBeenCalledWith("failed");
    expect(addMock).not.toHaveBeenCalled();
    expect(result.outcome).toBe("retried");
  });

  it("leaves an already-waiting job alone — no duplicate, no needless retry", async () => {
    const job = fakeJob("waiting");
    getJobMock.mockResolvedValue(job);

    const result = await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.retry).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
    expect(result.outcome).toBe("existing");
  });

  it("leaves an ACTIVE job alone — never interrupts work in flight", async () => {
    const job = fakeJob("active");
    getJobMock.mockResolvedValue(job);

    const result = await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.retry).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
    expect(result.outcome).toBe("existing");
  });

  /**
   * [7] The caller has to be able to tell "I queued this run" from "something
   * else already had it". workers/index.ts logged "resumed stale session" for
   * both, so a worker that resumed nothing produced logs identical to a worker
   * resuming a run every scan interval.
   */
  it("[7] distinguishes added, retried and already-queued to its caller", async () => {
    getJobMock.mockResolvedValue(null);
    expect((await enqueueRun({ runId: "r1" })).outcome).toBe("added");

    getJobMock.mockResolvedValue(fakeJob("failed"));
    expect((await enqueueRun({ runId: "r1" })).outcome).toBe("retried");

    getJobMock.mockResolvedValue(fakeJob("delayed"));
    const existing = await enqueueRun({ runId: "r1" });
    expect(existing.outcome).toBe("existing");
    expect(existing.state).toBe("delayed");
  });

  /**
   * [4] BullMQ reports `unknown` for a job hash that belongs to no list: it is
   * in no state that will ever run, and no state that `retry()` accepts. The
   * old `else return existing` swept it in with waiting/active and reported the
   * run as queued — the same silent no-op the completed/failed branch exists to
   * prevent, one state further out.
   */
  it("[4] replaces a job stuck in an UNKNOWN state instead of reporting it as queued", async () => {
    const job = fakeJob("unknown");
    getJobMock.mockResolvedValue(job);

    const result = await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.remove).toHaveBeenCalled();
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe("added");
    expect(result.state).toBe("unknown");
  });

  it("[4] surfaces a failure to clear an unrunnable job rather than claiming an enqueue", async () => {
    const job = fakeJob("unknown");
    job.remove.mockRejectedValue(new Error("could not remove"));
    getJobMock.mockResolvedValue(job);

    await expect(enqueueRun({ runId: "r1" })).rejects.toThrow("could not remove");
    expect(addMock).not.toHaveBeenCalled();
  });
});

/**
 * [2] pauseRun asks this function a question it could not previously answer:
 * "is a worker holding this job right now?". BullMQ refuses to remove a locked
 * job, and that refusal used to disappear into a bare `catch {}`, so a caller
 * removing a job to stop it from running could not tell that it is running.
 */
describe("removeRunFromQueue reports what it did", () => {
  it("reports 'absent' when there is no job", async () => {
    getJobMock.mockResolvedValue(null);
    expect(await removeRunFromQueue("r1")).toEqual({ outcome: "absent" });
  });

  it("reports 'removed' on success", async () => {
    getJobMock.mockResolvedValue(fakeJob("waiting"));
    expect(await removeRunFromQueue("r1")).toEqual({ outcome: "removed" });
  });

  it("reports 'locked' when a worker holds the job", async () => {
    const job = fakeJob("active");
    job.remove.mockRejectedValue(
      new Error("Job run-r1 could not be removed because it is locked by another worker"),
    );
    getJobMock.mockResolvedValue(job);

    const result = await removeRunFromQueue("r1");
    expect(result.outcome).toBe("locked");
  });

  it("reports 'error' for any other failure rather than swallowing it", async () => {
    const job = fakeJob("waiting");
    job.remove.mockRejectedValue(new Error("connection reset"));
    getJobMock.mockResolvedValue(job);

    const result = await removeRunFromQueue("r1");
    expect(result.outcome).toBe("error");
    expect(result.error).toContain("connection reset");
  });
});
