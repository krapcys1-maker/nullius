import { describe, it, expect, vi } from "vitest";
import { guardRun, parseGuardArgs, type GuardedRun } from "../scripts/cost-guard";
import { DEFAULTS } from "@/lib/runs/service";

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

/**
 * Three further ways the guard stopped guarding while the run kept spending.
 *
 * Two of them are the same failure the deadline rewrite above was written to
 * prevent, reached by different doors: the guard goes away, the run does not,
 * and the console output of a guard that quit is indistinguishable from one
 * that watched to the end.
 */
describe("cost-guard survives what the run survives", () => {
  it("keeps watching through a transient database error instead of exiting the process", async () => {
    const { deps } = clockDeps();
    let polls = 0;

    // One dropped Postgres connection used to propagate out of the loop,
    // through main().catch, into process.exit(1) — killing the only external
    // ceiling over a run that is still running and still spending.
    const result = await guardRun(
      { runId: "r1", hardCeilingUsd: 2.0, pollMs: 20_000 },
      {
        ...deps,
        readRun: async () => {
          polls++;
          if (polls === 2) throw new Error("Can't reach database server at localhost:55432");
          return polls > 5 ? { ...runningRun, status: "completed" } : runningRun;
        },
        readSpend: async () => 0.01,
      },
    );

    expect(result).toMatchObject({ outcome: "terminal", status: "completed" });
  });

  it("still force-cancels after a read failure, because the ceiling is the point", async () => {
    const { deps } = clockDeps();
    const cancel = vi.fn().mockResolvedValue(undefined);
    let spendReads = 0;

    const result = await guardRun(
      { runId: "r1", hardCeilingUsd: 0.5, pollMs: 20_000 },
      {
        ...deps,
        readRun: async () => runningRun,
        readSpend: async () => {
          spendReads++;
          if (spendReads === 1) throw new Error("connection reset");
          return 0.9;
        },
        cancel,
      },
    );

    expect(cancel).toHaveBeenCalledWith("r1", "u1");
    expect(result).toMatchObject({ outcome: "cancelled" });
  });

  it("gives up loudly when it cannot read at all — a guard that cannot read cannot cancel", async () => {
    const { deps } = clockDeps();
    const err = (await guardRun(
      { runId: "r1", hardCeilingUsd: 2.0, pollMs: 20_000 },
      { ...deps, readRun: async () => { throw new Error("db down"); }, readSpend: async () => 0 },
    ).catch((e) => e)) as Error;

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/UNGUARDED/);
    expect(err.message).toMatch(/consecutive failed reads/);
  });

  it("follows a runtime limit the user raised mid-run instead of expiring against the old one", async () => {
    const { deps } = clockDeps();
    let polls = 0;

    // The run starts with a 10-minute limit — the guard's original deadline is
    // 10*2 + 10 grace = 30 minutes, i.e. poll 90. At poll 20 the user grants
    // more runtime via PATCH /config (updateRunConfig / addRuntimeMinutes),
    // which is the sanctioned way to let a run continue. With the deadline
    // frozen at the first poll the guard threw "THE RUN IS NOW UNGUARDED" and
    // exited 1 over a run that was entitled to keep going: the guard reporting
    // its own staleness as the run's fault.
    const result = await guardRun(
      { runId: "r1", hardCeilingUsd: 2.0, pollMs: 20_000 },
      {
        ...deps,
        readRun: async () => {
          polls++;
          if (polls > 200) return { ...runningRun, status: "completed", maxRuntimeMinutes: 600 };
          return { ...runningRun, maxRuntimeMinutes: polls < 20 ? 10 : 600 };
        },
        readSpend: async () => 0.01,
      },
    );

    expect(result).toMatchObject({ outcome: "terminal", status: "completed" });
    expect(result.polls).toBe(201);
  });
});

describe("cost-guard default hard ceiling", () => {
  it("defaults to the run budget the app actually sanctions, not a quarter of it", () => {
    // The literal was 0.5 while DEFAULTS.maxModelCostUsd is 2.0, so
    // `tsx scripts/cost-guard.ts <runId>` — the documented invocation —
    // force-cancelled healthy runs at a quarter of their budget and announced
    // it as HARD CEILING HIT. A guard whose default kills good runs gets
    // switched off, which costs more than the guard ever saved.
    const parsed = parseGuardArgs(["node", "scripts/cost-guard.ts", "run-1"]);
    expect(parsed.runId).toBe("run-1");
    expect(parsed.hardCeilingUsd).toBe(DEFAULTS.maxModelCostUsd);
    expect(parsed.pollMs).toBe(20_000);
  });

  it("still honours an explicit ceiling and poll interval", () => {
    const parsed = parseGuardArgs(["node", "scripts/cost-guard.ts", "run-1", "0.25", "5000"]);
    expect(parsed.hardCeilingUsd).toBe(0.25);
    expect(parsed.pollMs).toBe(5000);
  });
});
