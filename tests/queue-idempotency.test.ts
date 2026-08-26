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

import { enqueueRun } from "@/lib/jobs/queue";

function fakeJob(state: string) {
  return {
    id: "run-r1",
    getState: vi.fn().mockResolvedValue(state),
    retry: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  addMock.mockClear();
  getJobMock.mockReset();
});

describe("enqueueRun idempotency", () => {
  it("adds a new job when none exists for this run", async () => {
    getJobMock.mockResolvedValue(null);

    await enqueueRun({ runId: "r1", reason: "user_created" });

    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock.mock.calls[0][2]).toMatchObject({ jobId: "run-r1" });
  });

  it("[4] retries a COMPLETED job rather than silently no-opping", async () => {
    const job = fakeJob("completed");
    getJobMock.mockResolvedValue(job);

    await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.retry).toHaveBeenCalledWith("completed");
    // Must NOT call add(): that is the silent no-op that caused the incident.
    expect(addMock).not.toHaveBeenCalled();
  });

  it("[4] retries a FAILED job too", async () => {
    const job = fakeJob("failed");
    getJobMock.mockResolvedValue(job);

    await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.retry).toHaveBeenCalledWith("failed");
    expect(addMock).not.toHaveBeenCalled();
  });

  it("leaves an already-waiting job alone — no duplicate, no needless retry", async () => {
    const job = fakeJob("waiting");
    getJobMock.mockResolvedValue(job);

    await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.retry).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it("leaves an ACTIVE job alone — never interrupts work in flight", async () => {
    const job = fakeJob("active");
    getJobMock.mockResolvedValue(job);

    await enqueueRun({ runId: "r1", reason: "user_resumed" });

    expect(job.retry).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });
});
