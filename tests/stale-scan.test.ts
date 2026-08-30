import { describe, it, expect, vi } from "vitest";
import { scanForStaleSessions } from "@/workers/stale-scan";
import type { EnqueueRunResult } from "@/lib/jobs/queue";

/**
 * [7] "resumed stale session" was logged for every stale row the scan looked
 * at, unconditionally — including the case enqueueRun exists to handle, where a
 * live job already covers the run and nothing is done. A worker that resumed
 * nothing therefore produced the same log stream as one resuming a run on every
 * scan, for as long as the run took, and that log stream was the evidence that
 * stale-session recovery worked.
 */

function log() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const enqueued = (outcome: EnqueueRunResult["outcome"], state?: string): EnqueueRunResult =>
  ({ outcome, state, job: { id: "j" } }) as unknown as EnqueueRunResult;

describe("stale session scan", () => {
  it("does not claim to have resumed a run whose job was already live", async () => {
    const l = log();
    const result = await scanForStaleSessions("periodic", {
      findStale: async () => [{ runId: "r-live", sessionId: "s1" }],
      enqueue: async () => enqueued("existing", "active"),
      log: l,
    });

    expect(result).toMatchObject({ resumed: [], alreadyQueued: ["r-live"], failed: [] });
    const lines = l.info.mock.calls.map((c) => c[1]);
    expect(lines).not.toContain("resumed stale session");
    expect(lines.some((m) => typeof m === "string" && m.includes("nothing to resume"))).toBe(true);
  });

  it("reports the runs it actually put back on the queue", async () => {
    const l = log();
    const result = await scanForStaleSessions("boot", {
      findStale: async () => [
        { runId: "r-added", sessionId: "s1" },
        { runId: "r-retried", sessionId: "s2" },
        { runId: "r-live", sessionId: "s3" },
      ],
      enqueue: async ({ runId }) =>
        runId === "r-live" ? enqueued("existing", "waiting") : enqueued(runId === "r-added" ? "added" : "retried"),
      log: l,
    });

    expect(result.resumed).toEqual(["r-added", "r-retried"]);
    expect(result.alreadyQueued).toEqual(["r-live"]);
    expect(l.info.mock.calls.filter((c) => c[1] === "resumed stale session")).toHaveLength(2);
  });

  it("keeps scanning after one run fails to enqueue, and says which one failed", async () => {
    const l = log();
    const result = await scanForStaleSessions("periodic", {
      findStale: async () => [
        { runId: "r-bad", sessionId: "s1" },
        { runId: "r-good", sessionId: "s2" },
      ],
      enqueue: async ({ runId }) => {
        if (runId === "r-bad") throw new Error("redis unreachable");
        return enqueued("added");
      },
      log: l,
    });

    expect(result.failed).toEqual(["r-bad"]);
    expect(result.resumed).toEqual(["r-good"]);
    expect(l.error).toHaveBeenCalled();
  });

  it("reports a scan that could not even list stale sessions", async () => {
    const l = log();
    const result = await scanForStaleSessions("boot", {
      findStale: async () => {
        throw new Error("db down");
      },
      log: l,
    });

    // Not an empty list of stale sessions — an unknown one.
    expect(result.scanError).toContain("db down");
    expect(result.resumed).toEqual([]);
  });
});
