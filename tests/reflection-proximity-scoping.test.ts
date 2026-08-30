import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { verifyTask } from "@/lib/agents/core/verification";

/**
 * The ReflectionAgent and ProximityAgent predicates asked the wrong question.
 *
 * Both re-derived their verdict from a RUN-WIDE count of hypothesis rows:
 * Reflection counted hypotheses in a status allowlist covering every status a
 * hypothesis can hold after Generation (`generated`, `rejected`, `debated`,
 * `selected`, …), and Proximity counted hypotheses carrying any clusterId. So
 * neither answered "did THIS pass do any work?" — they answered "does this run
 * contain hypotheses?", which stays true forever once Generation has run.
 *
 * Concretely: a second ReflectionAgent dispatch over a run whose hypotheses had
 * all been rejected by the first pass finds nothing eligible, makes no model
 * call, writes nothing — and verified as plain "ok" on the first pass's rows.
 * The supervisor counted another completed reflection pass and the run went on
 * believing its hypotheses had been critiqued twice.
 *
 * Both agents write through prisma updates, so `updatedAt` is what moves for
 * exactly the rows a pass touched, and scoping to `updatedAt >= taskStartTime`
 * is what makes the count mean what it claims.
 */

let userId: string;
let projectId: string;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `scope-verify-${Date.now()}@researchos.local`, passwordHash, name: "ScopeVerifyTester" },
  });
  userId = u.id;
  const p = await prisma.project.create({
    data: { userId, title: "verifier scoping test", domain: "General biology" },
  });
  projectId = p.id;
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function isolatedRun(goal: string) {
  const run = await prisma.researchRun.create({
    data: {
      userId,
      projectId,
      researchGoal: goal,
      status: "running",
      maxIterations: 5,
      maxRuntimeMinutes: 5,
      maxSources: 10,
      maxHypotheses: 5,
    },
  });
  const session = await prisma.agentSession.create({
    data: { runId: run.id, status: "active", maxIterations: 5 },
  });
  return { runId: run.id, sessionId: session.id };
}

async function makeHypotheses(runId: string, n: number, data: Record<string, unknown> = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(
      await prisma.hypothesis.create({
        data: {
          runId,
          title: `H${i + 1}`,
          summary: "...",
          mechanism: "...",
          noveltyRationale: "...",
          testability: "...",
          proposedExperimentHighLevel: "...",
          createdByAgent: "GenerationAgent",
          ...data,
        },
      }),
    );
  }
  return out;
}

async function task(
  iso: { runId: string; sessionId: string },
  agentName: string,
  title: string,
  startedAt: Date,
) {
  return prisma.agentTask.create({
    data: {
      runId: iso.runId,
      sessionId: iso.sessionId,
      agentName,
      title,
      description: title,
      status: "running",
      startedAt,
    },
  });
}

describe("ReflectionAgent verification is scoped to the pass that ran", () => {
  it("fails a pass that critiqued nothing, even though an earlier pass left rejected hypotheses", async () => {
    const iso = await isolatedRun("reflection: no-op second pass over an already-rejected corpus");
    // What the FIRST reflection pass left behind: four hypotheses it correctly
    // rejected. Every one is in the verifier's status allowlist.
    await makeHypotheses(iso.runId, 4, { status: "rejected" });

    // A moment later, so those rows are strictly older than this task.
    const reflTask = await task(iso, "ReflectionAgent", "refl-noop", new Date(Date.now() + 1000));

    // What runReflection returns for a pass with nothing eligible and no
    // sentinel earned — a bare zero.
    const res = await verifyTask(iso.runId, reflTask.id, "ReflectionAgent", {
      output: { critiqued: 0, revisions: 0 },
    });

    expect(
      res.passed,
      "a reflection pass that critiqued nothing verified as successful on an earlier pass's rows",
    ).toBe(false);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("fails a pass whose every critique cited a hypothesis id absent from the run", async () => {
    // The model DID produce output; none of it could be applied, because every
    // hypothesisId it returned is absent from this run and reflection.ts's
    // validIds guard skipped all of them. Same shape EvolutionAgent already
    // names invalid_parent_ids. Under the run-wide count this verified as "ok"
    // and the run recorded four hypotheses as critiqued with not one score
    // changed.
    const iso = await isolatedRun("reflection: every critique cited an unknown id");
    await makeHypotheses(iso.runId, 4, { status: "rejected" });
    const reflTask = await task(iso, "ReflectionAgent", "refl-bad-ids", new Date(Date.now() + 1000));

    const res = await verifyTask(iso.runId, reflTask.id, "ReflectionAgent", {
      output: { critiqued: 4, revisions: 0, declinedReason: "invalid_hypothesis_ids" },
    });

    expect(res.passed).toBe(false);
    expect(res.reason).toMatch(/absent from this run/i);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("passes a pass that declined because nothing was eligible any more", async () => {
    const iso = await isolatedRun("reflection: legitimate decline");
    await makeHypotheses(iso.runId, 4, { status: "rejected" });
    const reflTask = await task(iso, "ReflectionAgent", "refl-declined", new Date(Date.now() + 1000));

    const res = await verifyTask(iso.runId, reflTask.id, "ReflectionAgent", {
      output: { critiqued: 0, revisions: 0, declinedReason: "no_eligible_hypotheses" },
    });

    expect(res.passed).toBe(true);
    expect(res.details).toMatchObject({ declined: "no_eligible_hypotheses" });

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("passes a pass that actually critiqued the hypotheses", async () => {
    // The counterpart that stops the assertions above from being true of any
    // input: real work done by THIS pass still verifies.
    const iso = await isolatedRun("reflection: a pass that did the work");
    const hyps = await makeHypotheses(iso.runId, 4, { status: "generated" });
    const reflTask = await task(iso, "ReflectionAgent", "refl-real", new Date(Date.now() - 1000));
    await prisma.hypothesis.updateMany({
      where: { id: { in: hyps.map((h) => h.id) } },
      data: { status: "rejected" },
    });

    const res = await verifyTask(iso.runId, reflTask.id, "ReflectionAgent", {
      output: { critiqued: 4, revisions: 4 },
    });

    expect(res.passed).toBe(true);
    expect(res.details).toMatchObject({ reflected: 4 });

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("fails when the task row cannot be read, instead of widening the window to 24h", async () => {
    // taskStartTime's missing-row fallback used to be `now - 24h`, which turns
    // every scoped count in verification.ts back into a run-wide count — the
    // defect the scoping exists to prevent, sitting in the helper the scoping
    // depends on.
    const iso = await isolatedRun("reflection: task row missing");
    await makeHypotheses(iso.runId, 4, { status: "rejected" });

    const res = await verifyTask(iso.runId, "task-that-does-not-exist", "ReflectionAgent", {
      output: { critiqued: 4, revisions: 4 },
    });

    expect(res.passed).toBe(false);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });
});

describe("ProximityAgent verification is scoped to the pass that ran", () => {
  it("fails a pass that clustered nothing, even though an earlier pass had assigned clusterIds", async () => {
    const iso = await isolatedRun("proximity: no-op pass over an already-clustered corpus");
    await makeHypotheses(iso.runId, 4, { status: "clustered", clusterId: "earlier-cluster" });
    const proxTask = await task(iso, "ProximityAgent", "prox-noop", new Date(Date.now() + 1000));

    const res = await verifyTask(iso.runId, proxTask.id, "ProximityAgent", {
      output: { clusters: [], underexplored: [], droppedForBadIds: 0 },
    });

    expect(
      res.passed,
      "a clustering pass that assigned nothing verified as successful on an earlier pass's clusterIds",
    ).toBe(false);
    expect(res.reason).toMatch(/did not assign any clusterIds/i);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("names invalid hypothesis ids as the cause instead of reporting an idle agent", async () => {
    const iso = await isolatedRun("proximity: every cluster cited an unknown id");
    await makeHypotheses(iso.runId, 4, { status: "clustered", clusterId: "earlier-cluster" });
    const proxTask = await task(iso, "ProximityAgent", "prox-bad-ids", new Date(Date.now() + 1000));

    const res = await verifyTask(iso.runId, proxTask.id, "ProximityAgent", {
      output: { clusters: [], underexplored: [], declinedReason: "invalid_hypothesis_ids", droppedForBadIds: 3 },
    });

    expect(res.passed).toBe(false);
    expect(res.reason).toMatch(/3 cluster\(s\), all citing hypothesis ids absent from this run/i);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("passes a pass that actually assigned the clusterIds", async () => {
    const iso = await isolatedRun("proximity: a pass that did the work");
    const hyps = await makeHypotheses(iso.runId, 4);
    const proxTask = await task(iso, "ProximityAgent", "prox-real", new Date(Date.now() - 1000));
    await prisma.hypothesis.updateMany({
      where: { id: { in: hyps.map((h) => h.id) } },
      data: { clusterId: "fresh-cluster", status: "clustered" },
    });

    const res = await verifyTask(iso.runId, proxTask.id, "ProximityAgent", {
      output: { clusters: [{ label: "c", size: 4 }], underexplored: [] },
    });

    expect(res.passed).toBe(true);
    expect(res.details).toMatchObject({ clustered: 4, total: 4 });

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("passes an empty-input decline only with its sentinel, never on a bare zero", async () => {
    const iso = await isolatedRun("proximity: no hypotheses at all");
    const proxTask = await task(iso, "ProximityAgent", "prox-empty", new Date());

    const declined = await verifyTask(iso.runId, proxTask.id, "ProximityAgent", {
      output: { clusters: [], underexplored: [], declinedReason: "no_candidates" },
    });
    const bare = await verifyTask(iso.runId, proxTask.id, "ProximityAgent", undefined);

    expect(declined.passed).toBe(true);
    expect(bare.passed).toBe(false);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });
});
