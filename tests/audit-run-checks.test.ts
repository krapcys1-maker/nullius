import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import {
  checkIterationsDidWork,
  checkCostIsFullyAccounted,
  findings,
  _resetAuditFindings,
} from "../scripts/audit-run";

/**
 * Two checks in the acceptance gate that could not fail on the runs they were
 * written for. Both run against the real database, because both are claims
 * about what a query returns, and a mocked query returns whatever the test says.
 *
 *  [8] checkIterationsDidWork compared ONE session's iterationCount against ALL
 *      of the run's tasks. Every resume (pause, follow-up message, stale-session
 *      scan) can mint a session, so on a resumed run the denominator was a
 *      fraction of the truth and the ratio was inflated by exactly the factor
 *      that makes the check interesting. `findFirst` also had no `orderBy`, so
 *      which session it happened to be was unspecified.
 *
 * [12] checkCostIsFullyAccounted graded up to 10% unaccounted calls as INFO,
 *      and the exit code counts only critical + high — so a run enforcing a
 *      dollar cap against a total missing 9% of its own calls gated clean.
 */

let userId: string;
let projectId: string;
const runIds: string[] = [];

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `audit-${Date.now()}@researchos.local`, passwordHash, name: "A" },
  });
  userId = u.id;
  const p = await prisma.project.create({ data: { userId, title: "Audit test", domain: "General biology" } });
  projectId = p.id;
});

afterAll(async () => {
  const ids = { in: runIds };
  await prisma.modelCall.deleteMany({ where: { runId: ids } });
  await prisma.agentTask.deleteMany({ where: { runId: ids } });
  await prisma.agentSession.deleteMany({ where: { runId: ids } });
  await prisma.researchRun.deleteMany({ where: { id: ids } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

beforeEach(() => {
  _resetAuditFindings();
});

async function insertRun(overrides: Record<string, unknown> = {}): Promise<string> {
  const row = await prisma.researchRun.create({
    data: {
      userId,
      projectId,
      researchGoal: "Audit check fixture.",
      maxIterations: 25,
      maxRuntimeMinutes: 60,
      maxSources: 10,
      maxHypotheses: 5,
      status: "completed",
      sourceConfig: {},
      ...overrides,
    },
  });
  runIds.push(row.id);
  return row.id;
}

async function addSession(runId: string, iterationCount: number, createdAt: Date) {
  return prisma.agentSession.create({
    data: { runId, status: "completed", maxIterations: 25, iterationCount, createdAt, completedAt: createdAt },
  });
}

async function addTasks(runId: string, sessionId: string, n: number) {
  if (n === 0) return;
  await prisma.agentTask.createMany({
    data: Array.from({ length: n }, (_, i) => ({
      runId,
      sessionId,
      title: `task ${i}`,
      description: "fixture",
      agentName: "GenerationAgent",
      status: "completed" as const,
    })),
  });
}

const finding = (check: string) => findings.find((f) => f.check === check);

describe("[8] iterations-without-work counts every session's iterations", () => {
  it("fires on a resumed run whose sessions together bought almost nothing", async () => {
    const runId = await insertRun();
    // A run resumed once: 6 iterations in each session, 12 in total, and five
    // finished tasks to show for them.
    const s1 = await addSession(runId, 6, new Date("2026-08-28T10:00:00Z"));
    const s2 = await addSession(runId, 6, new Date("2026-08-29T10:00:00Z"));
    await addTasks(runId, s1.id, 3);
    await addTasks(runId, s2.id, 2);

    await checkIterationsDidWork(runId);

    // Against one session's 6 iterations, 5 tasks looks like healthy work and
    // the check stays silent — which is what it did on every resumed run.
    const f = finding("iterations-without-work");
    expect(f).toBeDefined();
    expect(f!.severity).toBe("HIGH");
    expect(f!.detail).toContain("12 iterations");
    expect(f!.detail).toContain("2 session(s)");
  });

  it("stays silent when the run's iterations did produce work", async () => {
    const runId = await insertRun();
    const s1 = await addSession(runId, 4, new Date("2026-08-28T10:00:00Z"));
    const s2 = await addSession(runId, 4, new Date("2026-08-29T10:00:00Z"));
    await addTasks(runId, s1.id, 5);
    await addTasks(runId, s2.id, 5);

    await checkIterationsDidWork(runId);
    expect(finding("iterations-without-work")).toBeUndefined();
  });

  it("says nothing about a run with no sessions at all", async () => {
    const runId = await insertRun();
    await checkIterationsDidWork(runId);
    expect(findings).toHaveLength(0);
  });
});

describe("[12] unaccounted spend on a capped run is HIGH, not INFO", () => {
  async function addCalls(runId: string, withCost: number, withoutCost: number) {
    await prisma.modelCall.createMany({
      data: [
        ...Array.from({ length: withCost }, () => ({
          runId,
          agentName: "GenerationAgent",
          provider: "deepseek",
          model: "deepseek-v4-pro",
          status: "ok",
          estimatedCostUsd: 0.01,
        })),
        ...Array.from({ length: withoutCost }, () => ({
          runId,
          agentName: "GenerationAgent",
          provider: "deepseek",
          model: "deepseek-v4-pro",
          status: "error",
          estimatedCostUsd: null,
        })),
      ],
    });
  }

  it("grades a single unaccounted call HIGH when the run carries a cost cap", async () => {
    const runId = await insertRun({ maxModelCostUsd: 2.0 });
    // 1 of 20 = 5%: comfortably under the old 10% band, so this gated clean
    // while the cap it enforces was checked against an incomplete total.
    await addCalls(runId, 19, 1);

    await checkCostIsFullyAccounted(runId);

    const f = finding("cost-accounting");
    expect(f).toBeDefined();
    expect(f!.severity).toBe("HIGH");
    expect(f!.detail).toContain("capped at");
  });

  it("keeps the proportional band for an uncapped run, where no promise is being broken", async () => {
    const runId = await insertRun({ maxModelCostUsd: null });
    await addCalls(runId, 19, 1);

    await checkCostIsFullyAccounted(runId);

    const f = finding("cost-accounting");
    expect(f).toBeDefined();
    expect(f!.severity).toBe("INFO");
  });

  it("still reports HIGH on an uncapped run once the proportion is large", async () => {
    const runId = await insertRun({ maxModelCostUsd: null });
    await addCalls(runId, 5, 5);

    await checkCostIsFullyAccounted(runId);
    expect(finding("cost-accounting")!.severity).toBe("HIGH");
  });

  it("says nothing when every call recorded its cost", async () => {
    const runId = await insertRun({ maxModelCostUsd: 2.0 });
    await addCalls(runId, 5, 0);

    await checkCostIsFullyAccounted(runId);
    expect(findings).toHaveLength(0);
  });
});
