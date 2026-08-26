import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import {
  isVerificationStale,
  isRankingStale,
  MAX_VERIFICATION_PASSES,
  MAX_RANKING_PASSES,
} from "@/lib/agents/core/evidence-freshness";

/**
 * Closing the inquiry loop only half worked without this. Agents could request
 * follow-up evidence and the search would run, but the supervisor gates
 * verification on `verificationPasses === 0`, so the new sources landed after
 * verification was already shut and nothing consumed them:
 *
 *     identify gap -> search gap -> evidence arrives -> nobody uses it
 *
 * These run against real Postgres because the whole mechanism is timestamp
 * ordering between tables — mocking it would test the mock.
 */

let userId: string;
let projectId: string;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `freshness-${Date.now()}@researchos.local`, passwordHash, name: "FreshnessTest" },
  });
  userId = u.id;
  const p = await prisma.project.create({ data: { userId, title: "evidence freshness test" } });
  projectId = p.id;
});

afterAll(async () => {
  await prisma.researchRun.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function freshRun() {
  const run = await prisma.researchRun.create({
    data: { userId, projectId, researchGoal: "freshness fixture", sourceConfig: {} },
  });
  const session = await prisma.agentSession.create({ data: { runId: run.id } });
  return { runId: run.id, sessionId: session.id };
}

async function completedTask(runId: string, sessionId: string, agentName: string, completedAt: Date) {
  return prisma.agentTask.create({
    data: {
      runId,
      sessionId,
      agentName,
      title: agentName,
      description: "fixture",
      status: "completed",
      completedAt,
    },
  });
}

async function addSource(runId: string, createdAt: Date, title = "s") {
  return prisma.sourceDocument.create({
    data: { runId, sourceType: "openalex", title, authors: [], raw: {}, createdAt },
  });
}

async function addEvidence(runId: string, hypothesisId: string, createdAt: Date) {
  return prisma.evidence.create({
    data: {
      runId,
      hypothesisId,
      claim: "c",
      supportType: "background",
      explanation: "e",
      confidence: 0.5,
      createdAt,
    },
  });
}

async function addHypothesis(runId: string) {
  return prisma.hypothesis.create({
    data: {
      runId,
      title: "H",
      summary: "s",
      mechanism: "m",
      noveltyRationale: "n",
      testability: "t",
      proposedExperimentHighLevel: "p",
      createdByAgent: "GenerationAgent",
    },
  });
}

const T0 = new Date("2026-08-25T10:00:00Z");
const T1 = new Date("2026-08-25T11:00:00Z");

describe("verification freshness", () => {
  it("is not stale before verification has ever run — the first-pass gate owns that", async () => {
    const { runId } = await freshRun();
    await addSource(runId, T1);
    const r = await isVerificationStale(runId);
    expect(r.stale).toBe(false);
    expect(r.reason).toContain("has not run yet");
  });

  it("is not stale when no sources arrived after the last verification", async () => {
    const { runId, sessionId } = await freshRun();
    await addSource(runId, T0);
    await completedTask(runId, sessionId, "VerificationAgent", T1);
    const r = await isVerificationStale(runId);
    expect(r.stale).toBe(false);
    expect(r.newSourcesSince).toBe(0);
  });

  it("[core] IS stale when follow-up sources landed after verification closed", async () => {
    const { runId, sessionId } = await freshRun();
    await addSource(runId, T0, "seen by verification");
    await completedTask(runId, sessionId, "VerificationAgent", T0);
    // The follow-up search the inquiry loop now performs:
    await addSource(runId, T1, "found by a requested follow-up");

    const r = await isVerificationStale(runId);

    expect(r.stale).toBe(true);
    expect(r.newSourcesSince).toBe(1);
    expect(r.reason).toContain("after the last verification");
  });

  it("stops re-verifying once the pass budget is spent, so new sources cannot loop it forever", async () => {
    const { runId, sessionId } = await freshRun();
    for (let i = 0; i < MAX_VERIFICATION_PASSES; i++) {
      await completedTask(runId, sessionId, "VerificationAgent", T0);
    }
    await addSource(runId, T1);

    const r = await isVerificationStale(runId);

    expect(r.stale).toBe(false);
    expect(r.withinPassBudget).toBe(false);
    expect(r.reason).toContain(`budget ${MAX_VERIFICATION_PASSES}`);
  });
});

describe("ranking freshness", () => {
  it("keys on new EVIDENCE, not merely on retrieval", async () => {
    const { runId, sessionId } = await freshRun();
    await completedTask(runId, sessionId, "RankingAgent", T0);
    // Sources alone must not force a re-rank — only evidence changes the order.
    await addSource(runId, T1);

    const r = await isRankingStale(runId);
    expect(r.stale).toBe(false);
    expect(r.reason).toContain("no new evidence");
  });

  it("IS stale when verification produced evidence after the ranking was decided", async () => {
    const { runId, sessionId } = await freshRun();
    const h = await addHypothesis(runId);
    await completedTask(runId, sessionId, "RankingAgent", T0);
    await addEvidence(runId, h.id, T1);

    const r = await isRankingStale(runId);

    expect(r.stale).toBe(true);
    expect(r.reason).toContain("predates them");
  });

  it("respects its own pass budget", async () => {
    const { runId, sessionId } = await freshRun();
    const h = await addHypothesis(runId);
    for (let i = 0; i < MAX_RANKING_PASSES; i++) {
      await completedTask(runId, sessionId, "RankingAgent", T0);
    }
    await addEvidence(runId, h.id, T1);

    const r = await isRankingStale(runId);
    expect(r.stale).toBe(false);
    expect(r.withinPassBudget).toBe(false);
  });
});
