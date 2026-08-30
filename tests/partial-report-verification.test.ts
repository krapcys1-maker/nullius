import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";

/**
 * finalizeWithLimit's partial report was completed with a hardcoded
 * `verificationResult: { passed: true }`, without ever calling verifyTask.
 *
 * runMetaReview resolving is not evidence that a FinalReport exists — it can
 * return normally having persisted nothing. This is the run's terminal
 * artifact, the one a human reads, and it was the single MetaReview dispatch
 * the real verifier never saw. A run that produced no report at all closed with
 * a task row asserting its report had passed verification.
 */

const { runMetaReviewMock } = vi.hoisted(() => ({ runMetaReviewMock: vi.fn() }));
vi.mock("@/lib/agents/scientist/meta-review", () => ({ runMetaReview: runMetaReviewMock }));

let userId: string;
let projectId: string;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `partial-report-${Date.now()}@researchos.local`, passwordHash, name: "PartialReport" },
  });
  userId = u.id;
  const p = await prisma.project.create({ data: { userId, title: "partial report test project" } });
  projectId = p.id;
});

afterAll(async () => {
  await prisma.researchRun.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function fixture() {
  const run = await prisma.researchRun.create({
    data: {
      userId,
      projectId,
      researchGoal: "partial report fixture",
      status: "running",
      maxIterations: 5,
      maxRuntimeMinutes: 5,
      maxSources: 10,
      maxHypotheses: 5,
    },
  });
  const session = await prisma.agentSession.create({ data: { runId: run.id } });
  return { run, session };
}

describe("the partial final report is verified, not asserted", () => {
  it("a MetaReview that persisted no report does not close as a passed task", async () => {
    const { finalizeWithLimit } = await import("@/lib/agents/core/harness");
    const { run, session } = await fixture();
    // Returns normally, writes nothing.
    runMetaReviewMock.mockResolvedValue({ output: { reportId: "none", partial: true }, summary: "s" });

    await finalizeWithLimit(run.id, session.id, "max_iterations");

    const task = await prisma.agentTask.findFirstOrThrow({
      where: { runId: run.id, agentName: "MetaReviewAgent" },
      orderBy: { createdAt: "desc" },
    });
    const vr = task.verificationResult as { passed?: boolean } | null;

    expect(await prisma.finalReport.count({ where: { runId: run.id } })).toBe(0);
    expect(
      vr?.passed === true,
      "no report exists, yet the task claims its verification passed",
    ).toBe(false);
    expect(task.status, "a report-less meta-review closed as completed").toBe("failed");

    // The run still terminates cleanly — this changes what the record says, not
    // whether the run stops.
    const after = await prisma.researchRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.status).toBe("completed_with_limit");
  });

  it("a MetaReview that did persist a report closes as verified", async () => {
    const { finalizeWithLimit } = await import("@/lib/agents/core/harness");
    const { run, session } = await fixture();
    runMetaReviewMock.mockImplementation(async () => {
      await prisma.finalReport.create({
        data: {
          runId: run.id,
          title: "Partial report",
          executiveSummary: "summary",
          markdown: "# report",
          json: {},
        },
      });
      return { output: { partial: true }, summary: "s" };
    });

    await finalizeWithLimit(run.id, session.id, "max_cost");

    const task = await prisma.agentTask.findFirstOrThrow({
      where: { runId: run.id, agentName: "MetaReviewAgent" },
      orderBy: { createdAt: "desc" },
    });
    expect(task.status).toBe("completed");
    expect((task.verificationResult as { passed?: boolean }).passed).toBe(true);
  });
});
