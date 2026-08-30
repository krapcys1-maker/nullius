import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { writeMemory, readMemory, buildContextBlock, buildContextBlockDetailed } from "@/lib/agents/core/memory";
import { buildSkillsBlock, buildUserInstructionsBlock } from "@/lib/agents/core/skills";
import { estimateTaskCostUsd, canAffordTask } from "@/lib/agents/core/budget-reservation";
import { maybeCompact } from "@/lib/agents/core/compaction";
import { scanSessionRecovery } from "@/lib/agents/core/resume";
import { completeTask } from "@/lib/agents/core/task-ledger";

/**
 * Regression suite for the "absence of signal recorded as a signal of absence"
 * class in src/lib/agents/core/*.
 *
 * Every test here asserts on a *negative*: that something the code could not
 * deliver is visibly reported as undelivered, rather than rendered as an empty
 * success. Each one was confirmed to FAIL against the pre-fix implementation.
 */

let userId: string;
let projectId: string;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `signal-absence-${Date.now()}@researchos.local`, passwordHash, name: "SignalAbsence" },
  });
  userId = u.id;
  const p = await prisma.project.create({ data: { userId, title: "signal absence test project" } });
  projectId = p.id;
});

afterAll(async () => {
  await prisma.researchRun.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function makeRun(opts: { status?: string } = {}) {
  return prisma.researchRun.create({
    data: {
      userId,
      projectId,
      researchGoal: "signal absence fixture run",
      status: (opts.status ?? "running") as never,
      maxIterations: 5,
      maxRuntimeMinutes: 5,
      maxSources: 10,
      maxHypotheses: 5,
    },
  });
}

async function makeSession(runId: string, heartbeatAgeMs = 0, status = "active") {
  return prisma.agentSession.create({
    data: {
      runId,
      status: status as never,
      lastHeartbeatAt: new Date(Date.now() - heartbeatAgeMs),
    },
  });
}

// ---------------------------------------------------------------------------
// memory.ts — buildContextBlock
// ---------------------------------------------------------------------------

describe("buildContextBlock does not report a budget shortfall as an absence of memory", () => {
  it("one oversized entry does not erase the whole block", async () => {
    // The exact shape observed in production: MetaReviewAgent writes its
    // executiveSummary as a `final_summary` memory at importanceScore 1.0, the
    // highest value written anywhere, so readMemory returns it FIRST. If it is
    // longer than maxChars, the old `break` fired on iteration one, returned "",
    // and generation.ts rendered the literal string "(empty)" — asserting to the
    // model that the run had no objective, no plan, no completion criteria and
    // no recorded blockers.
    const run = await makeRun();
    const session = await makeSession(run.id);
    await writeMemory({
      runId: run.id,
      sessionId: session.id,
      memoryType: "final_summary",
      title: "Final report",
      content: "X".repeat(9000),
      importanceScore: 1.0,
    });
    await writeMemory({
      runId: run.id,
      sessionId: session.id,
      memoryType: "objective",
      title: "Normalized research objective",
      content: "Characterise bitemporal memory consolidation in multi-agent systems.",
      importanceScore: 0.95,
    });
    await writeMemory({
      runId: run.id,
      sessionId: session.id,
      memoryType: "blocker",
      title: "VerificationAgent verification failure",
      content: "No source documents retrieved.",
      importanceScore: 0.7,
    });

    const block = await buildContextBlock(run.id, 4000);

    expect(block, "an oversized first entry emptied the entire memory block").not.toBe("");
    expect(block, "the objective was dropped because a larger entry sorted ahead of it").toContain(
      "Characterise bitemporal memory consolidation",
    );
    expect(block, "a recorded blocker was dropped").toContain("No source documents retrieved");
    expect(block.length).toBeLessThanOrEqual(4000);
  });

  it("states its own incompleteness instead of truncating silently", async () => {
    const run = await makeRun();
    const session = await makeSession(run.id);
    for (let i = 0; i < 12; i++) {
      await writeMemory({
        runId: run.id,
        sessionId: session.id,
        memoryType: "finding",
        title: `Finding ${i}`,
        content: "Y".repeat(900),
        importanceScore: 0.9 - i * 0.01,
      });
    }

    const detailed = await buildContextBlockDetailed(run.id, 4000);

    expect(detailed.totalItems).toBe(12);
    expect(
      detailed.omittedItems + detailed.truncatedItems,
      "12 x 900 chars cannot fit in 4000 — something must have been dropped",
    ).toBeGreaterThan(0);
    expect(detailed.text, "the block does not say it is incomplete").toContain("INCOMPLETE CONTEXT");
    expect(detailed.text.length).toBeLessThanOrEqual(4000);
  });

  it("no single entry may consume the whole budget", async () => {
    const run = await makeRun();
    const session = await makeSession(run.id);
    await writeMemory({
      runId: run.id,
      sessionId: session.id,
      memoryType: "progress",
      title: "Compaction (60 events folded)",
      content: "Z".repeat(20000),
      importanceScore: 1.0,
    });
    for (let i = 0; i < 3; i++) {
      await writeMemory({
        runId: run.id,
        sessionId: session.id,
        memoryType: "decision",
        title: `Decision ${i}`,
        content: `decision body ${i}`,
        importanceScore: 0.9,
      });
    }

    const detailed = await buildContextBlockDetailed(run.id, 4000);
    expect(detailed.includedItems, "one huge entry monopolised the block").toBeGreaterThanOrEqual(4);
    for (let i = 0; i < 3; i++) expect(detailed.text).toContain(`decision body ${i}`);
  });

  it("returns the empty string only when the run genuinely has no memory", async () => {
    const run = await makeRun();
    expect(await buildContextBlock(run.id, 4000)).toBe("");
  });

  it("readMemory treats an empty type list as 'no type qualifies', not 'all types'", async () => {
    const run = await makeRun();
    const session = await makeSession(run.id);
    await writeMemory({
      runId: run.id,
      sessionId: session.id,
      memoryType: "finding",
      title: "t",
      content: "c",
    });
    expect(await readMemory({ runId: run.id, types: [] })).toEqual([]);
    expect(await readMemory({ runId: run.id, types: ["finding"] })).toHaveLength(1);
    expect(await readMemory({ runId: run.id })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// skills.ts
// ---------------------------------------------------------------------------

describe("skills blocks never claim compliance with instructions they did not carry", () => {
  it("does not emit 'Honor them' over an empty skill list", async () => {
    const run = await makeRun();
    const skill = await prisma.skill.create({
      data: {
        userId,
        name: "No drug discovery",
        description: "Never propose drug-discovery directions for this project.",
        body: "D".repeat(9000),
      },
    });
    await prisma.runSkill.create({ data: { runId: run.id, skillId: skill.id, enabled: true } });

    const block = await buildSkillsBlock(run.id, 4000);

    expect(block, "an enabled skill vanished from the prompt entirely").toContain("No drug discovery");
    expect(
      block.includes("Honor them") && !block.includes("No drug discovery"),
      "the prompt asserted skills were being honored while listing none",
    ).toBe(false);

    await prisma.runSkill.deleteMany({ where: { runId: run.id } });
    await prisma.skill.delete({ where: { id: skill.id } });
  });

  it("one oversized skill does not discard the skills after it", async () => {
    const run = await makeRun();
    // Sized so the first skill fits the raw 4000-char budget but leaves less
    // room than the second skill needs: the old loop `break`s there and every
    // later skill is discarded, however small.
    const big = await prisma.skill.create({
      data: { userId, name: "Bulky", description: "big", body: "B".repeat(3965) },
    });
    const small = await prisma.skill.create({
      data: { userId, name: "Cite PMIDs", description: "cite", body: "Every claim needs a PMID." },
    });
    await prisma.runSkill.createMany({
      data: [
        { runId: run.id, skillId: big.id, enabled: true },
        { runId: run.id, skillId: small.id, enabled: true },
      ],
    });

    const block = await buildSkillsBlock(run.id, 4000);
    expect(block, "a later, smaller skill was discarded by an earlier oversized one").toContain("Cite PMIDs");

    await prisma.runSkill.deleteMany({ where: { runId: run.id } });
    await prisma.skill.deleteMany({ where: { id: { in: [big.id, small.id] } } });
  });

  it("says so when follow-up instructions were dropped for space", async () => {
    const run = await makeRun();
    const session = await makeSession(run.id);
    for (let i = 0; i < 10; i++) {
      await writeMemory({
        runId: run.id,
        sessionId: session.id,
        memoryType: "user_instruction",
        title: "user message",
        content: `instruction ${i}: ` + "I".repeat(400),
        importanceScore: 0.95,
      });
    }

    const block = await buildUserInstructionsBlock(run.id, 2000);
    expect(block).not.toBe("");
    expect(block, "instructions were dropped with nothing said about it").toContain("NOT shown above");
  });
});

// ---------------------------------------------------------------------------
// budget-reservation.ts
// ---------------------------------------------------------------------------

describe("cost estimation does not read unrecorded usage as zero cost", () => {
  it("counts unpriced calls instead of dropping them from the observation set", async () => {
    const run = await makeRun();
    const session = await makeSession(run.id);
    const task = await prisma.agentTask.create({
      data: {
        runId: run.id,
        sessionId: session.id,
        agentName: "MetaReviewAgent",
        title: "t",
        description: "d",
        status: "failed",
      },
    });
    // Every call aborted mid-flight: usage never returned, estimatedCostUsd NULL.
    // getModelCostUsd() bills these at $0.002 each; the estimator used to filter
    // them out entirely and report `basis: "default"` as if the agent had never
    // run at all.
    for (let i = 0; i < 3; i++) {
      await prisma.modelCall.create({
        data: {
          runId: run.id,
          sessionId: session.id,
          taskId: task.id,
          agentName: "MetaReviewAgent",
          provider: "deepseek",
          model: "m",
          status: "aborted",
        },
      });
    }

    const estimate = await estimateTaskCostUsd(run.id, "MetaReviewAgent");
    expect(estimate.observedCalls, "aborted calls were invisible to the estimator").toBe(3);
    expect(estimate.unpricedCalls).toBe(3);
    // Never cheaper than the conservative static default just because nothing
    // was measured.
    expect(estimate.estimateUsd).toBeGreaterThanOrEqual(0.025);
  });

  it("a mostly-unpriced history does not produce a cheap 'observed' estimate", async () => {
    const run = await makeRun();
    const session = await makeSession(run.id);
    const mk = async (agentName: string, cost: number | null) => {
      const t = await prisma.agentTask.create({
        data: { runId: run.id, sessionId: session.id, agentName, title: "t", description: "d", status: "completed" },
      });
      await prisma.modelCall.create({
        data: {
          runId: run.id,
          sessionId: session.id,
          taskId: t.id,
          agentName,
          provider: "deepseek",
          model: "m",
          status: cost == null ? "aborted" : "ok",
          estimatedCostUsd: cost,
        },
      });
    };
    // Four dispatches, three of them aborted before usage came back, one cheap
    // repair attempt that did report tokens.
    await mk("RankingAgent", null);
    await mk("RankingAgent", null);
    await mk("RankingAgent", null);
    await mk("RankingAgent", 0.0001);

    const estimate = await estimateTaskCostUsd(run.id, "RankingAgent");
    expect(estimate.observedCalls).toBe(4);
    expect(estimate.unpricedCalls).toBe(3);
    expect(
      estimate.estimateUsd,
      "three unaccounted dispatches were dropped, leaving an estimate built from one cheap call",
    ).toBeGreaterThan(0.0002);
  });

  it("still prefers a genuinely observed expensive dispatch", async () => {
    const run = await makeRun();
    const session = await makeSession(run.id);
    const task = await prisma.agentTask.create({
      data: {
        runId: run.id,
        sessionId: session.id,
        agentName: "RankingAgent",
        title: "t",
        description: "d",
        status: "completed",
      },
    });
    await prisma.modelCall.create({
      data: {
        runId: run.id,
        sessionId: session.id,
        taskId: task.id,
        agentName: "RankingAgent",
        provider: "deepseek",
        model: "m",
        status: "ok",
        estimatedCostUsd: 0.4,
      },
    });
    const check = await canAffordTask(run.id, "RankingAgent", 1.0, 0.75);
    expect(check.allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// compaction.ts
// ---------------------------------------------------------------------------

describe("compaction does not record work it did not do", () => {
  async function seedEvents(runId: string, sessionId: string, n: number) {
    const base = Date.now() - 60 * 60_000;
    await prisma.agentEvent.createMany({
      data: Array.from({ length: n }, (_, i) => ({
        runId,
        sessionId,
        agentName: "SupervisorAgent",
        eventType: "info",
        title: `event ${i}`,
        message: "m",
        createdAt: new Date(base + i * 10),
      })),
    });
  }

  it("a fold that clears the backlog is not immediately repeated", async () => {
    // 240 pending: one 60-event fold drops it to 181 (plus compaction's own
    // event), below MAX_EVENTS_KEPT, so there is genuinely nothing left to do.
    // Nothing deletes an AgentEvent anywhere in this codebase, so the old
    // implementation counted all 241 again, folded the same oldest 60 again,
    // and wrote a second "Folded 60 earlier events into durable memory"
    // checkpoint for work already recorded.
    const run = await makeRun();
    const session = await makeSession(run.id);
    await seedEvents(run.id, session.id, 240);

    expect((await maybeCompact(run.id, session.id)).compacted).toBe(true);
    expect(
      (await maybeCompact(run.id, session.id)).compacted,
      "the same events were folded again, and a second checkpoint claimed the work was done",
    ).toBe(false);

    expect(
      await prisma.agentMemory.count({ where: { runId: run.id, memoryType: "progress" } }),
      "a duplicate compaction memory row was written",
    ).toBe(1);
    expect(
      await prisma.agentCheckpoint.count({ where: { runId: run.id, checkpointType: "compaction" } }),
    ).toBe(1);
  });

  it("successive folds cover disjoint event ranges and terminate", async () => {
    // A backlog larger than one FOLD_BATCH legitimately needs several passes.
    // What must never happen is two passes folding the same event.
    const run = await makeRun();
    const session = await makeSession(run.id);
    await seedEvents(run.id, session.id, 400);

    let folds = 0;
    for (let i = 0; i < 12; i++) {
      const r = await maybeCompact(run.id, session.id);
      if (!r.compacted) break;
      folds++;
    }
    expect(folds, "compaction never stopped").toBeGreaterThan(0);
    expect(folds).toBeLessThan(12);

    const memories = await prisma.agentMemory.findMany({
      where: { runId: run.id, memoryType: "progress" },
      orderBy: { createdAt: "asc" },
      select: { content: true },
    });
    const seen = new Set<string>();
    for (const m of memories) {
      for (const line of m.content.split("\n")) {
        expect(seen.has(line), `event line folded twice: ${line}`).toBe(false);
        seen.add(line);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// resume.ts
// ---------------------------------------------------------------------------

describe("session recovery reports what it examined, not only what it found", () => {
  let ownRunIds: string[] = [];

  beforeEach(() => {
    ownRunIds = [];
  });

  it("names running runs that no recovery path can ever see", async () => {
    const stuck = await makeRun({ status: "running" });
    ownRunIds.push(stuck.id);
    // The harness writes the session status and the run status in two separate
    // statements; a crash between them leaves exactly this. It is not stale (no
    // active session), not finished, and nothing else in the system looks at it.
    await makeSession(stuck.id, 10 * 60_000, "failed");

    const scan = await scanSessionRecovery();
    const found = scan.unrecoverable.find((u) => u.runId === stuck.id);
    expect(found, "a run stuck in `running` with no active session went unreported").toBeDefined();
    expect(found!.sessionStatuses).toContain("failed");
    expect(scan.stale.some((s) => s.runId === stuck.id), "it must not be auto-resumed").toBe(false);

    await prisma.researchRun.update({ where: { id: stuck.id }, data: { status: "completed" } });
  });

  it("still finds a genuinely stale active session, and counts healthy ones", async () => {
    const staleRun = await makeRun({ status: "running" });
    const staleSession = await makeSession(staleRun.id, 10 * 60_000, "active");
    const liveRun = await makeRun({ status: "running" });
    await makeSession(liveRun.id, 0, "active");

    const scan = await scanSessionRecovery();
    expect(scan.stale.some((s) => s.sessionId === staleSession.id)).toBe(true);
    expect(scan.stale.some((s) => s.runId === liveRun.id)).toBe(false);
    expect(scan.runningRuns).toBeGreaterThanOrEqual(2);
    expect(scan.healthy).toBeGreaterThanOrEqual(1);

    await prisma.researchRun.updateMany({
      where: { id: { in: [staleRun.id, liveRun.id] } },
      data: { status: "completed" },
    });
  });
});

// ---------------------------------------------------------------------------
// task-ledger.ts
// ---------------------------------------------------------------------------

describe("a completed task records whether anything checked it", () => {
  it("an unverified completion is stored as unverified, not as a null", async () => {
    const run = await makeRun();
    const session = await makeSession(run.id);
    const task = await prisma.agentTask.create({
      data: {
        runId: run.id,
        sessionId: session.id,
        agentName: "GenerationAgent",
        title: "t",
        description: "d",
        status: "running",
      },
    });

    await completeTask({ taskId: task.id, output: { created: 3 } });

    const row = await prisma.agentTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(
      row.verificationResult,
      "a completed task carried no record of whether it was ever verified",
    ).not.toBeNull();
    expect((row.verificationResult as { verified?: boolean }).verified).toBe(false);
  });
});
