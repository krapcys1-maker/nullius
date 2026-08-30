import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { verifyTask } from "@/lib/agents/core/verification";

let userId: string;
let projectId: string;
let runId: string;
let sessionId: string;
const createdTaskIds: string[] = [];

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `verify-${Date.now()}@researchos.local`, passwordHash, name: "VerifyTester" },
  });
  userId = u.id;
  const p = await prisma.project.create({
    data: { userId, title: "verification test", domain: "General biology" },
  });
  projectId = p.id;
  const r = await prisma.researchRun.create({
    data: {
      userId,
      projectId,
      researchGoal: "test verification predicates",
      status: "running",
      maxIterations: 5,
      maxRuntimeMinutes: 5,
      maxSources: 10,
      maxHypotheses: 5,
    },
  });
  runId = r.id;
  const s = await prisma.agentSession.create({
    data: { runId, status: "active", maxIterations: 5 },
  });
  sessionId = s.id;
});

afterAll(async () => {
  await prisma.researchRun.deleteMany({ where: { id: runId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

describe("verifyTask predicates", () => {
  it("GenerationAgent fails when fewer than 3 hypotheses created since start", async () => {
    const task = await prisma.agentTask.create({
      data: {
        runId,
        sessionId,
        agentName: "GenerationAgent",
        title: "gen",
        description: "gen",
        status: "running",
        startedAt: new Date(),
      },
    });
    createdTaskIds.push(task.id);
    const res = await verifyTask(runId, task.id, "GenerationAgent");
    expect(res.passed).toBe(false);
  });

  it("GenerationAgent passes when at least 3 hypotheses exist since task start", async () => {
    const task = await prisma.agentTask.create({
      data: {
        runId,
        sessionId,
        agentName: "GenerationAgent",
        title: "gen-2",
        description: "gen-2",
        status: "running",
        startedAt: new Date(Date.now() - 1000),
      },
    });
    createdTaskIds.push(task.id);
    for (let i = 0; i < 3; i++) {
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
        },
      });
    }
    const res = await verifyTask(runId, task.id, "GenerationAgent");
    expect(res.passed).toBe(true);
  });

  // [2026-08-25 fix] Live run cmt8artz60001wwojguqdzky1: GenerationAgent
  // persisted 4 hypotheses (status "generated"), ReflectionAgent critiqued
  // all 4 and correctly rejected every one for lacking measured evidence
  // (reflection.ts writes status "rejected" on a "reject" recommendation),
  // but the verifier's status allowlist did not include "rejected" — so it
  // reported "No hypotheses to critique" 3x on an identical fingerprint and
  // the circuit breaker stopped the run, even though ReflectionAgent had
  // done exactly what it should. These tests reproduce that sequence
  // end-to-end (persist as GenerationAgent would, transition as
  // reflection.ts would, then verify) rather than asserting on the
  // allowlist directly, so they keep failing if the same class of bug is
  // reintroduced under a different shape.
  //
  // Each test below uses its OWN isolated run rather than the shared
  // runId/sessionId fixture above: the ReflectionAgent verifier counts
  // hypotheses across the WHOLE run with no createdAt/taskStartTime
  // scoping (unlike most other verifiers in this file), so it would
  // otherwise pick up the 3 leftover "generated" hypotheses the
  // GenerationAgent test above leaves behind in the shared run — which
  // stay in the allowlist regardless of this fix and would make these
  // tests pass even without it. (Caught by deliberately reverting the fix
  // and re-running before trusting this test.)
  async function createIsolatedRun(goal: string) {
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

  it("ReflectionAgent passes when every hypothesis it critiqued was rejected", async () => {
    const iso = await createIsolatedRun("isolated run: reflection all-reject case");
    await prisma.agentTask.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        agentName: "GenerationAgent",
        title: "gen-refl-reject",
        description: "gen-refl-reject",
        status: "completed",
        startedAt: new Date(Date.now() - 2000),
      },
    });
    const hyps = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        prisma.hypothesis.create({
          data: {
            runId: iso.runId,
            title: `Weak-H${i}`,
            summary: "...",
            mechanism: "...",
            noveltyRationale: "...",
            testability: "...",
            proposedExperimentHighLevel: "...",
            createdByAgent: "GenerationAgent",
            status: "generated",
          },
        }),
      ),
    );

    const reflTask = await prisma.agentTask.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        agentName: "ReflectionAgent",
        title: "refl-reject",
        description: "refl-reject",
        status: "running",
        startedAt: new Date(),
      },
    });
    // Mirrors reflection.ts's own write-back: every critique recommended
    // "reject", so every hypothesis transitions to status "rejected".
    await prisma.hypothesis.updateMany({
      where: { id: { in: hyps.map((h) => h.id) } },
      data: { status: "rejected" },
    });

    const res = await verifyTask(iso.runId, reflTask.id, "ReflectionAgent");
    expect(res.passed).toBe(true);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  // [2026-08-30] The LiteratureRetrievalAgent predicate had no test at all —
  // it is the one verifier whose behaviour was deliberately reversed (it used
  // to return passed:true for an all-failed pass, on the reasoning that the
  // failures were captured and the supervisor could decide), and nothing in
  // the suite invoked it. The 39-call HTTP 401 pass that made two runs
  // meaningless satisfies `toolCalls === toolFailures` exactly, so under the
  // old rule it verified as a successful retrieval: the circuit breaker never
  // tripped and the run went on to conclude things about a corpus it never
  // retrieved. These two cases pin both sides of that branch.
  it("LiteratureRetrievalAgent fails when every source call errored and nothing was stored", async () => {
    const iso = await createIsolatedRun("isolated run: retrieval all-calls-failed case");
    const task = await prisma.agentTask.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        agentName: "LiteratureRetrievalAgent",
        title: "retrieval-all-failed",
        description: "retrieval-all-failed",
        status: "running",
        startedAt: new Date(),
      },
    });
    // N calls, every one of them an error, and zero SourceDocuments — the
    // shape logToolCall writes when a provider returns 401/403 for the whole
    // pass. `error` non-null is what makes them failures.
    for (let i = 0; i < 5; i++) {
      await prisma.toolCall.create({
        data: {
          runId: iso.runId,
          sessionId: iso.sessionId,
          taskId: task.id,
          agentName: "LiteratureRetrievalAgent",
          toolName: "github_search",
          input: { query: `q${i}` },
          error: "HTTP 401: Bad credentials",
        },
      });
    }
    expect(await prisma.sourceDocument.count({ where: { runId: iso.runId } })).toBe(0);

    const res = await verifyTask(iso.runId, task.id, "LiteratureRetrievalAgent");

    expect(res.passed, "an all-failed retrieval pass must not verify as successful").toBe(false);
    expect(res.reason).toContain("5");
    expect(res.details).toMatchObject({ toolCalls: 5, toolFailures: 5 });

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  // [2026-08-30] The all-failed branch above was guarded by a RUN-WIDE
  // document count while every other verifier in the file scopes to the task
  // with `createdAt: { gte: taskStartTime(taskId) }`. So the branch was
  // reachable exactly once: as soon as a run had stored any document at all, a
  // later pass whose every call returned HTTP 401 read `sources = 12` from a
  // different task's documents, skipped the branch, and verified as
  // successful. The circuit breaker never saw the outage.
  it("LiteratureRetrievalAgent fails an all-failed pass even when EARLIER passes stored documents", async () => {
    const iso = await createIsolatedRun("isolated run: all-calls-failed after an earlier successful pass");
    // What the earlier, successful pass left behind. It is not this task's.
    for (let i = 0; i < 12; i++) {
      await prisma.sourceDocument.create({
        data: {
          runId: iso.runId,
          sourceType: "openalex",
          title: `earlier pass doc ${i}`,
          authors: [],
          raw: {},
        },
      });
    }
    // A moment later, so the documents above are strictly older than this task.
    const task = await prisma.agentTask.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        agentName: "LiteratureRetrievalAgent",
        title: "retrieval-401-after-success",
        description: "retrieval-401-after-success",
        status: "running",
        startedAt: new Date(Date.now() + 1000),
      },
    });
    for (let i = 0; i < 39; i++) {
      await prisma.toolCall.create({
        data: {
          runId: iso.runId,
          sessionId: iso.sessionId,
          taskId: task.id,
          agentName: "LiteratureRetrievalAgent",
          toolName: "github.search",
          input: { query: `q${i}` },
          error: "HTTP 401: Bad credentials",
        },
      });
    }

    const res = await verifyTask(iso.runId, task.id, "LiteratureRetrievalAgent");

    expect(
      res.passed,
      "a pass whose every call returned 401 verified as successful, on the strength of another task's documents",
    ).toBe(false);
    expect(res.details).toMatchObject({ toolCalls: 39, toolFailures: 39 });

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("LiteratureRetrievalAgent passes a no-call pass when the run already holds documents", async () => {
    // The counterpart that stops the scoping above from being applied
    // everywhere: a pass that issues no calls at all is a legitimate
    // completion (source budget already met, or every enabled provider covered
    // by an earlier pass), and must not be failed for storing nothing new.
    const iso = await createIsolatedRun("isolated run: retrieval no-op pass over an existing corpus");
    await prisma.sourceDocument.create({
      data: { runId: iso.runId, sourceType: "openalex", title: "already stored", authors: [], raw: {} },
    });
    const task = await prisma.agentTask.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        agentName: "LiteratureRetrievalAgent",
        title: "retrieval-noop",
        description: "retrieval-noop",
        status: "running",
        startedAt: new Date(Date.now() + 1000),
      },
    });

    const res = await verifyTask(iso.runId, task.id, "LiteratureRetrievalAgent");
    expect(res.passed).toBe(true);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("LiteratureRetrievalAgent still passes when some calls succeeded, even with no documents", async () => {
    // The counterpart: this is what stops the assertion above from being true
    // of any input at all. A pass where a provider answered — and genuinely
    // had nothing to return — is not a failed pass.
    const iso = await createIsolatedRun("isolated run: retrieval partial-failure case");
    const task = await prisma.agentTask.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        agentName: "LiteratureRetrievalAgent",
        title: "retrieval-partial",
        description: "retrieval-partial",
        status: "running",
        startedAt: new Date(),
      },
    });
    await prisma.toolCall.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        taskId: task.id,
        agentName: "LiteratureRetrievalAgent",
        toolName: "openalex_search",
        input: { query: "ok" },
        error: null,
      },
    });
    await prisma.toolCall.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        taskId: task.id,
        agentName: "LiteratureRetrievalAgent",
        toolName: "github_search",
        input: { query: "boom" },
        error: "HTTP 403: rate limited",
      },
    });

    const res = await verifyTask(iso.runId, task.id, "LiteratureRetrievalAgent");
    expect(res.passed).toBe(true);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("ReflectionAgent still fails when there are no hypotheses in the run at all", async () => {
    const iso = await createIsolatedRun("isolated run: reflection no-hypotheses case");
    const reflTask = await prisma.agentTask.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        agentName: "ReflectionAgent",
        title: "refl-empty",
        description: "refl-empty",
        status: "running",
        startedAt: new Date(),
      },
    });

    const res = await verifyTask(iso.runId, reflTask.id, "ReflectionAgent");
    expect(res.passed).toBe(false);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });
});
