import { describe, it, expect, vi } from "vitest";
import { guardRun, type GuardedRun } from "../scripts/cost-guard";

/**
 * [8] The external cost ceiling must not stop watching before the run can stop.
 *
 * The loop was bounded by `MAX_POLLS = 400`, a count with no relationship to
 * anything the run was permitted to do: at the default 20s poll that is 133
 * minutes, against a default maxRuntimeMinutes of 180. The guard exited 47
 * minutes early, printed a warning, and returned 0 — so the run it exists to
 * bound kept spending with no external ceiling, and the console log of a guard
 * that gave up was indistinguishable from one that watched to the end.
 *
 * A virtual clock drives these: `sleep` advances it, so a 370-minute watch runs
 * in milliseconds.
 */

function clockDeps() {
  let clock = 0;
  const lines: string[] = [];
  return {
    lines,
    elapsed: () => clock,
    deps: {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      log: (line: string) => {
        lines.push(line);
      },
    },
  };
}

const runningRun: GuardedRun = { status: "running", userId: "u1", maxRuntimeMinutes: 180 };

describe("cost-guard watch window", () => {
  it("fails loudly instead of returning when it can no longer guard the run", async () => {
    const { deps, elapsed } = clockDeps();
    let polls = 0;

    const err = await guardRun(
      { runId: "r1", hardCeilingUsd: 0.5, pollMs: 20_000 },
      {
        ...deps,
        readRun: async () => {
          polls++;
          return runningRun;
        },
        readSpend: async () => 0,
      },
    ).catch((e) => e as Error);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/UNGUARDED/);
    // The old bound gave up here, while the run still had 47 minutes of paid
    // life left under its own limit.
    expect(polls).toBeGreaterThan(400);
    expect(elapsed()).toBeGreaterThan(180 * 60_000);
  });

  it("keeps watching for the whole runtime the run is entitled to", async () => {
    const { deps } = clockDeps();
    // Terminal only after the old 400-poll horizon has passed.
    let polls = 0;
    const result = await guardRun(
      { runId: "r1", hardCeilingUsd: 0.5, pollMs: 20_000 },
      {
        ...deps,
        readRun: async () => {
          polls++;
          return polls > 500 ? { ...runningRun, status: "completed" } : runningRun;
        },
        readSpend: async () => 0.01,
      },
    );

    expect(result).toMatchObject({ outcome: "terminal", status: "completed" });
    expect(result.polls).toBe(501);
  });

  it("force-cancels the run when spend reaches the hard ceiling", async () => {
    const { deps } = clockDeps();
    const cancel = vi.fn().mockResolvedValue(undefined);
    let polls = 0;

    const result = await guardRun(
      { runId: "r1", hardCeilingUsd: 0.5, pollMs: 20_000 },
      {
        ...deps,
        readRun: async () => runningRun,
        readSpend: async () => (++polls >= 3 ? 0.51 : 0.1),
        cancel,
      },
    );

    expect(cancel).toHaveBeenCalledWith("r1", "u1");
    expect(result).toMatchObject({ outcome: "cancelled" });
  });

  it("exits when the run no longer exists", async () => {
    const { deps } = clockDeps();
    const result = await guardRun(
      { runId: "gone", hardCeilingUsd: 0.5, pollMs: 20_000 },
      { ...deps, readRun: async () => null, readSpend: async () => 0 },
    );
    expect(result.outcome).toBe("run_missing");
  });
});
