import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { abortForLostLock, describeAbort, LOCK_LOST_ABORT_REASON } from "@/lib/agents/core/harness";
import {
  ABORTED_KIND,
  getConsecutiveFailureInfo,
  isCircuitOpen,
  STAGE_FAILURE_BUDGET,
} from "@/lib/agents/core/circuit-breaker";

/**
 * The heartbeat aborts the in-flight step when this worker's Redis run lock is
 * lost — which is the case where a SECOND worker may already be executing the
 * same run, paying for the same model calls twice. It called
 * `currentController?.abort()` with no reason, so runAndCommit's catch could
 * not tell it from a user pressing skip: the task was recorded as
 * `aborted: interrupted` with ABORTED_KIND, the event read "Step aborted by
 * user", and getConsecutiveFailureInfo() skips ABORTED_KIND rows outright.
 *
 * Infrastructure loss was therefore invisible to both the operator reading the
 * log and the breaker counting failures, and it was invisible by being
 * mislabelled as a deliberate human action.
 */

describe("a lost run lock is not a user pressing skip", () => {
  it("aborts with a reason the catch can actually distinguish", () => {
    const ac = new AbortController();
    abortForLostLock(ac);

    expect(ac.signal.aborted).toBe(true);
    const reasonStr =
      ac.signal.reason instanceof Error ? ac.signal.reason.message : (ac.signal.reason as string | undefined) ?? "interrupted";
    expect(reasonStr, "the abort carried no reason, so it read as a bare interrupt").toBe(LOCK_LOST_ABORT_REASON);
  });

  it("records it as a countable failure, not as an excluded user action", () => {
    const ac = new AbortController();
    abortForLostLock(ac);
    const reasonStr = (ac.signal.reason as Error).message;

    const lockLost = describeAbort(reasonStr);

    expect(lockLost.failureKind, "the breaker skips ABORTED_KIND, so this would never be counted").not.toBe(
      ABORTED_KIND,
    );
    expect(lockLost.eventMessage).not.toContain("by user");
    expect(lockLost.eventMessage.toLowerCase()).toContain("lock");
    expect(lockLost.taskReason.toLowerCase()).toContain("lock");
  });

  it("still records a genuine user interrupt or skip as excluded", () => {
    // The counterpart. Four skips on one agent used to trip the breaker's
    // fingerprint-independent backstop and end a run nobody's code broke;
    // that exclusion must survive.
    for (const reason of ["interrupt", "skip", "interrupted"]) {
      const d = describeAbort(reason);
      expect(d.failureKind).toBe(ABORTED_KIND);
      expect(d.eventMessage).toContain("by user");
    }
  });
});

// The end of the same wire: rows stamped the way describeAbort() says have to
// actually reach the breaker's tally. Asserting on the label alone would prove
// nothing about the thing the label exists for.
describe("the breaker counts lost locks and keeps ignoring skips", () => {
  let userId: string;
  let projectId: string;

  beforeAll(async () => {
    const passwordHash = await bcrypt.hash("password123", 4);
    const u = await prisma.user.create({
      data: { email: `lockloss-${Date.now()}@researchos.local`, passwordHash, name: "LockLossTest" },
    });
    userId = u.id;
    const p = await prisma.project.create({ data: { userId, title: "lock loss test" } });
    projectId = p.id;
  });

  afterAll(async () => {
    await prisma.researchRun.deleteMany({ where: { projectId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  /** Records `n` aborted tasks exactly as runAndCommit's catch would. */
  async function recordAborts(reasonStr: string, n: number) {
    const run = await prisma.researchRun.create({
      data: { userId, projectId, researchGoal: "lock loss fixture", status: "running" },
    });
    const session = await prisma.agentSession.create({ data: { runId: run.id } });
    const abort = describeAbort(reasonStr);
    for (let i = 0; i < n; i++) {
      await prisma.agentTask.create({
        data: {
          runId: run.id,
          sessionId: session.id,
          agentName: "GenerationAgent",
          title: `t${i}`,
          description: "d",
          status: "failed",
          failureKind: abort.failureKind,
          failureFingerprint:
            abort.failureKind === ABORTED_KIND ? null : ["GenerationAgent", "abort", reasonStr].join("|"),
        },
      });
    }
    return run.id;
  }

  it("opens the circuit when a worker keeps losing the lock", async () => {
    const runId = await recordAborts(LOCK_LOST_ABORT_REASON, STAGE_FAILURE_BUDGET);
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");

    expect(info.totalConsecutive).toBe(STAGE_FAILURE_BUDGET);
    expect(isCircuitOpen(info), "repeated infrastructure loss never reached the breaker").toBe(true);
  });

  it("leaves the circuit shut for the same number of user skips", async () => {
    const runId = await recordAborts("skip", STAGE_FAILURE_BUDGET);
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");

    expect(info.totalConsecutive).toBe(0);
    expect(isCircuitOpen(info)).toBe(false);
  });
});
