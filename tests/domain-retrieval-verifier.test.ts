import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { verifyTask } from "@/lib/agents/core/verification";

/**
 * The DomainRetrievalAgent predicate had no test, and could not fail.
 *
 * Every branch of it returned `passed: true` — the zero-work branch as
 * "Domain retrieval skipped (no relevant tools)", everything else as "ok". So a
 * pass in which ChEMBL, UniProt and AlphaFold each returned HTTP 500 for every
 * query verified as a success with docCount 0: the circuit breaker never saw
 * the outage, the supervisor advanced, and the run's durable record said the
 * domain databases had been searched and held nothing.
 *
 * That is the same shape LiteratureRetrievalAgent was fixed for (an all-failed
 * pass reported as successful because the failures were "captured"), in the one
 * retrieval agent nobody had checked. Source adapters handle their own
 * transport errors and return them in `failures` rather than throwing, and
 * logToolCall writes those into ToolCall.error — so an all-failed pass is
 * visible here as `calls === callFailures`.
 */

let userId: string;
let projectId: string;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `domain-verify-${Date.now()}@researchos.local`, passwordHash, name: "DomainVerifyTester" },
  });
  userId = u.id;
  const p = await prisma.project.create({
    data: { userId, title: "domain retrieval verifier test", domain: "General biology" },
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

async function domainTask(iso: { runId: string; sessionId: string }, title: string, startedAt: Date) {
  return prisma.agentTask.create({
    data: {
      runId: iso.runId,
      sessionId: iso.sessionId,
      agentName: "DomainRetrievalAgent",
      title,
      description: title,
      status: "running",
      startedAt,
    },
  });
}

async function failedCall(iso: { runId: string; sessionId: string }, taskId: string, i: number) {
  await prisma.toolCall.create({
    data: {
      runId: iso.runId,
      sessionId: iso.sessionId,
      taskId,
      agentName: "DomainRetrievalAgent",
      toolName: "chembl.search",
      input: { query: `q${i}` },
      error: "HTTP 500: upstream failure",
    },
  });
}

describe("DomainRetrievalAgent verification", () => {
  it("fails a pass whose every domain source call failed and stored nothing", async () => {
    const iso = await isolatedRun("domain: every call failed");
    const task = await domainTask(iso, "domain-all-failed", new Date());
    for (let i = 0; i < 4; i++) await failedCall(iso, task.id, i);

    const res = await verifyTask(iso.runId, task.id, "DomainRetrievalAgent");

    expect(res.passed, "a total domain-provider outage must not verify as successful").toBe(false);
    expect(res.reason).toContain("4");
    expect(res.details).toMatchObject({ calls: 4, callFailures: 4 });

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("fails an all-failed pass even when an EARLIER pass stored domain documents", async () => {
    // The document count guarding the branch above must be scoped to THIS
    // task. Counting run-wide would make it unreachable the moment any earlier
    // pass had stored a single ChEMBL/UniProt/AlphaFold document — the exact
    // way the same branch was unreachable in LiteratureRetrievalAgent.
    const iso = await isolatedRun("domain: all-failed after an earlier successful pass");
    for (let i = 0; i < 3; i++) {
      await prisma.sourceDocument.create({
        data: { runId: iso.runId, sourceType: "chembl", title: `earlier molecule ${i}`, authors: [], raw: {} },
      });
    }
    const task = await domainTask(iso, "domain-500-after-success", new Date(Date.now() + 1000));
    for (let i = 0; i < 6; i++) await failedCall(iso, task.id, i);

    const res = await verifyTask(iso.runId, task.id, "DomainRetrievalAgent");

    expect(
      res.passed,
      "a pass whose every call failed verified as successful, on the strength of another task's documents",
    ).toBe(false);
    expect(res.details).toMatchObject({ calls: 6, callFailures: 6 });

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("fails a pass that issued no calls and gave no reason", async () => {
    // A bare zero. Under the old predicate this was the explicit
    // "Domain retrieval skipped (no relevant tools)" pass — an absence of any
    // signal recorded as a successful completion.
    const iso = await isolatedRun("domain: no calls, no sentinel");
    const task = await domainTask(iso, "domain-silent-noop", new Date());

    const res = await verifyTask(iso.runId, task.id, "DomainRetrievalAgent");

    expect(res.passed).toBe(false);
    expect(res.reason).toMatch(/no source calls/i);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("passes a no-call pass that declared why it declined", async () => {
    // The counterpart that stops the assertion above from being true of any
    // input: only the exact sentinel earns the pass.
    const iso = await isolatedRun("domain: declined, no sources enabled");
    const task = await domainTask(iso, "domain-declined", new Date());

    const declinedSources = await verifyTask(iso.runId, task.id, "DomainRetrievalAgent", {
      output: { attempted: [], stored: 0, failures: [], queriesIssued: 0, declinedReason: "no_domain_sources" },
    });
    const declinedEntities = await verifyTask(iso.runId, task.id, "DomainRetrievalAgent", {
      output: { attempted: [], stored: 0, failures: [], queriesIssued: 0, declinedReason: "no_domain_entities" },
    });
    const madeUpSentinel = await verifyTask(iso.runId, task.id, "DomainRetrievalAgent", {
      output: { attempted: [], stored: 0, failures: [], queriesIssued: 0, declinedReason: "felt_like_it" },
    });

    expect(declinedSources.passed).toBe(true);
    expect(declinedEntities.passed).toBe(true);
    expect(madeUpSentinel.passed, "only the exact sentinels count").toBe(false);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });

  it("passes a pass where a provider answered, even with nothing to return", async () => {
    // A provider that was reached and genuinely holds nothing is a real,
    // successful negative — the distinction the all-failed branch exists to
    // preserve.
    const iso = await isolatedRun("domain: provider answered with zero hits");
    const task = await domainTask(iso, "domain-empty-but-ok", new Date());
    await prisma.toolCall.create({
      data: {
        runId: iso.runId,
        sessionId: iso.sessionId,
        taskId: task.id,
        agentName: "DomainRetrievalAgent",
        toolName: "uniprot.search",
        input: { query: "TP53" },
        error: null,
      },
    });

    const res = await verifyTask(iso.runId, task.id, "DomainRetrievalAgent");
    expect(res.passed).toBe(true);

    await prisma.researchRun.deleteMany({ where: { id: iso.runId } });
  });
});
