import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { SafeJsonError, type SafeJsonDiagnostics } from "@/lib/models/safe-json";
import {classifyError,
  classifyVerificationFailure,
  getConsecutiveFailureInfo,
  isCircuitOpen,
  isCircuitWarn,
  resetCircuitBreaker,
  CIRCUIT_OPEN_THRESHOLD,
  CIRCUIT_WARN_THRESHOLD,
  STAGE_FAILURE_BUDGET,
} from "@/lib/agents/core/circuit-breaker";

describe("classifyError", () => {
  const diagnostics: SafeJsonDiagnostics = {
    classification: "TRUNCATED_BEFORE_JSON",
    finishReason: "length",
    maxTokens: 3000,
    completionTokens: 3000,
    wasEmpty: true,
    containedExtractableJson: false,
    attempts: 2,
  };

  it("classifies SafeJsonError as deterministic, fingerprinted by agent+classification+maxTokens", () => {
    const err = new SafeJsonError("bad json", "", undefined, diagnostics);
    const c = classifyError(err, "GenerationAgent");
    expect(c.kind).toBe("deterministic");
    expect(c.fingerprint).toBe("GenerationAgent|schema|TRUNCATED_BEFORE_JSON|3000");
    expect(c.diagnostics).toBe(diagnostics);
  });

  it("gives two SafeJsonErrors with the same shape the same fingerprint", () => {
    const a = classifyError(new SafeJsonError("m1", "", undefined, diagnostics), "GenerationAgent");
    const b = classifyError(new SafeJsonError("m2 (different message)", "", undefined, diagnostics), "GenerationAgent");
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it("gives a SafeJsonError with a different maxTokens a different fingerprint", () => {
    const a = classifyError(new SafeJsonError("m", "", undefined, diagnostics), "GenerationAgent");
    const b = classifyError(
      new SafeJsonError("m", "", undefined, { ...diagnostics, maxTokens: 6000 }),
      "GenerationAgent",
    );
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it("classifies a generic Error as transient", () => {
    const c = classifyError(new Error("socket hang up"), "GenerationAgent");
    expect(c.kind).toBe("transient");
    expect(c.fingerprint).toContain("GenerationAgent");
    expect(c.diagnostics).toBeUndefined();
  });

  it("gives two unrelated transient errors different fingerprints", () => {
    const a = classifyError(new Error("timeout"), "GenerationAgent");
    const b = classifyError(new TypeError("cannot read property of undefined"), "GenerationAgent");
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
});

describe("classifyVerificationFailure", () => {
  // Pilot v1b regression (docs/postmortems/2026-08-24-pilot-v1b.md §5):
  // task-verification failures (VERIFIERS in verification.ts) never threw,
  // so they never went through classifyError() and were persisted with
  // failureKind/failureFingerprint both null — which isCircuitOpen() treats
  // as "never open" (see below), regardless of how many times it repeats.

  it("[J] classifies as deterministic, fingerprinted by agent+reason", () => {
    const c = classifyVerificationFailure("Generation produced only 0 hypotheses; minimum 3 expected.", "GenerationAgent");
    expect(c.kind).toBe("deterministic");
    expect(c.fingerprint).toBe("GenerationAgent|verification|Generation produced only 0 hypotheses; minimum 3 expected.");
  });

  it("[J] never returns a null fingerprint (the actual v1b bug)", () => {
    const c = classifyVerificationFailure("No evidence rows were produced.", "VerificationAgent");
    expect(c.fingerprint).not.toBeNull();
    expect(c.kind).not.toBeNull();
  });

  it("gives the same reason on the same agent an identical fingerprint", () => {
    const a = classifyVerificationFailure("No hypotheses to cluster.", "ProximityAgent");
    const b = classifyVerificationFailure("No hypotheses to cluster.", "ProximityAgent");
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it("gives different reasons different fingerprints", () => {
    const a = classifyVerificationFailure("No hypotheses to cluster.", "ProximityAgent");
    const b = classifyVerificationFailure("Proximity agent did not assign any clusterIds.", "ProximityAgent");
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
});

describe("isCircuitOpen / isCircuitWarn", () => {
  it("is never open or warn with no failure history", () => {
    expect(isCircuitOpen({ count: 0, kind: null, fingerprint: null })).toBe(false);
    expect(isCircuitWarn({ count: 0, kind: null, fingerprint: null })).toBe(false);
  });

  it("warns at exactly the warn threshold, regardless of kind", () => {
    expect(isCircuitWarn({ count: CIRCUIT_WARN_THRESHOLD, kind: "deterministic", fingerprint: "f" })).toBe(true);
    expect(isCircuitWarn({ count: CIRCUIT_WARN_THRESHOLD, kind: "transient", fingerprint: "f" })).toBe(true);
    expect(isCircuitWarn({ count: CIRCUIT_WARN_THRESHOLD + 1, kind: "deterministic", fingerprint: "f" })).toBe(false);
  });

  it("opens deterministic failures at a lower count than transient ones", () => {
    expect(CIRCUIT_OPEN_THRESHOLD.deterministic).toBeLessThan(CIRCUIT_OPEN_THRESHOLD.transient);

    const justBelowDeterministic = CIRCUIT_OPEN_THRESHOLD.deterministic - 1;
    expect(isCircuitOpen({ count: justBelowDeterministic, kind: "deterministic", fingerprint: "f" })).toBe(false);
    expect(isCircuitOpen({ count: CIRCUIT_OPEN_THRESHOLD.deterministic, kind: "deterministic", fingerprint: "f" })).toBe(
      true,
    );

    // Same count that opens a deterministic circuit must NOT open a transient one.
    expect(isCircuitOpen({ count: CIRCUIT_OPEN_THRESHOLD.deterministic, kind: "transient", fingerprint: "f" })).toBe(
      false,
    );
    expect(isCircuitOpen({ count: CIRCUIT_OPEN_THRESHOLD.transient, kind: "transient", fingerprint: "f" })).toBe(true);
  });
});

// Integration tests against real Postgres — matches tests/run-service.test.ts's pattern.
describe("getConsecutiveFailureInfo (real DB)", () => {
  let userId: string;
  let projectId: string;
  let runId: string;

  beforeAll(async () => {
    const passwordHash = await bcrypt.hash("password123", 4);
    const u = await prisma.user.create({
      data: { email: `test-circuit-${Date.now()}@researchos.local`, passwordHash, name: "CircuitTest" },
    });
    userId = u.id;
    const p = await prisma.project.create({ data: { userId, title: "Circuit breaker test project" } });
    projectId = p.id;
  });

  afterAll(async () => {
    await prisma.researchRun.deleteMany({ where: { projectId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  async function freshRun(): Promise<string> {
    const run = await prisma.researchRun.create({
      data: { userId, projectId, researchGoal: "circuit breaker fixture run", sourceConfig: {} },
    });
    return run.id;
  }

  async function seedTask(
    rid: string,
    status: "completed" | "failed",
    failureKind?: "deterministic" | "transient",
    failureFingerprint?: string,
  ) {
    const session = await prisma.agentSession.upsert({
      where: { id: `${rid}-session` },
      update: {},
      create: { id: `${rid}-session`, runId: rid },
    });
    await prisma.agentTask.create({
      data: {
        runId: rid,
        sessionId: session.id,
        agentName: "GenerationAgent",
        title: "GenerationAgent • generation",
        description: "fixture",
        status,
        failureKind: failureKind ?? null,
        failureFingerprint: failureFingerprint ?? null,
      },
    });
  }

  it("returns count 0 for an agent with no task history", async () => {
    runId = await freshRun();
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");
    expect(info).toEqual({ count: 0, kind: null, fingerprint: null, totalConsecutive: 0 });
  });

  it("counts consecutive same-fingerprint failures", async () => {
    runId = await freshRun();
    for (let i = 0; i < 3; i++) {
      await seedTask(runId, "failed", "deterministic", "fp-a");
    }
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");
    expect(info).toEqual({ count: 3, kind: "deterministic", fingerprint: "fp-a", totalConsecutive: 3 });
  });

  it("stops counting at the first differing fingerprint", async () => {
    runId = await freshRun();
    await seedTask(runId, "failed", "deterministic", "fp-old");
    await seedTask(runId, "failed", "deterministic", "fp-new");
    await seedTask(runId, "failed", "deterministic", "fp-new");
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");
    expect(info).toEqual({ count: 2, kind: "deterministic", fingerprint: "fp-new", totalConsecutive: 3 });
  });

  it("a completed task resets the streak", async () => {
    runId = await freshRun();
    await seedTask(runId, "failed", "deterministic", "fp-a");
    await seedTask(runId, "failed", "deterministic", "fp-a");
    await seedTask(runId, "failed", "deterministic", "fp-a");
    await seedTask(runId, "completed");
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");
    expect(info.count).toBe(0);
  });

  it("only counts tasks for the specified agent", async () => {
    runId = await freshRun();
    const session = await prisma.agentSession.upsert({
      where: { id: `${runId}-session` },
      update: {},
      create: { id: `${runId}-session`, runId },
    });
    await prisma.agentTask.create({
      data: {
        runId,
        sessionId: session.id,
        agentName: "ReflectionAgent",
        title: "ReflectionAgent • reflection",
        description: "fixture",
        status: "failed",
        failureKind: "deterministic",
        failureFingerprint: "fp-reflection",
      },
    });
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");
    expect(info.count).toBe(0);
  });

  it("[J] end-to-end: repeated verification failures (classifyVerificationFailure output) DO open the circuit", async () => {
    // Reproduces pilot v1b's exact scenario: GenerationAgent verification
    // failing identically, over and over, because the run was already at
    // maxHypotheses. Before the fix these were seeded with
    // failureKind/failureFingerprint both null (isCircuitOpen always false,
    // regardless of count) — the run only stopped via the unrelated
    // max_iterations budget after 22 instant failures.
    runId = await freshRun();
    const classified = classifyVerificationFailure(
      "Generation produced only 0 hypotheses; minimum 3 expected.",
      "GenerationAgent",
    );
    for (let i = 0; i < CIRCUIT_OPEN_THRESHOLD.deterministic; i++) {
      await seedTask(runId, "failed", classified.kind, classified.fingerprint);
    }
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");
    expect(isCircuitOpen(info)).toBe(true);
  });

  it("unclassified failures still open the circuit once the stage budget is spent", async () => {
    // Previously this asserted the opposite: with failureKind/fingerprint both
    // null the fingerprint-keyed counter never fired, so an agent could fail
    // indefinitely. That was the bug, not the contract. STAGE_FAILURE_BUDGET
    // is the fingerprint-independent backstop, so an agent failing 10 times in
    // a row now stops regardless of how its failures were classified.
    runId = await freshRun();
    for (let i = 0; i < 10; i++) {
      await seedTask(runId, "failed", undefined, undefined);
    }
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");
    expect(info.totalConsecutive).toBeGreaterThanOrEqual(STAGE_FAILURE_BUDGET);
    expect(isCircuitOpen(info)).toBe(true);
  });

  // [2026-08-25] Validation run #3 (cmt8rlp5u): the InitializerAgent defect
  // alternated between TRUNCATED_BEFORE_JSON|1800 and SCHEMA_MISMATCH|1800 —
  // two symptoms of one root cause. The fingerprint-keyed counter reset on
  // every flip, so four consecutive failed tasks produced two separate
  // "failed 2x in a row" warnings and the breaker never opened.
  it("opens on an alternating-fingerprint defect that never trips the same-fingerprint counter", async () => {
    runId = await freshRun();
    for (const fp of ["fp-truncated", "fp-schema", "fp-truncated", "fp-schema"]) {
      await seedTask(runId, "failed", "deterministic", fp);
    }
    const info = await getConsecutiveFailureInfo(runId, "GenerationAgent");

    // The same-fingerprint counter is still below its own threshold...
    expect(info.count).toBeLessThan(CIRCUIT_OPEN_THRESHOLD.deterministic);
    // ...but the run has burned its stage budget, so the circuit opens anyway.
    expect(info.totalConsecutive).toBe(4);
    expect(isCircuitOpen(info)).toBe(true);
  });
});

// [2026-08-25] resetCircuitBreaker(): built to resume run
// cmt8artz60001wwojguqdzky1 after fixing the ReflectionAgent
// verifier bug (see verification.ts / verification-predicates.test.ts) —
// the 3 failed ReflectionAgent tasks from before the fix are real,
// correctly-recorded history, but re-scheduling ReflectionAgent for a
// genuine retry must not immediately see them as "still open."
describe("resetCircuitBreaker (real DB)", () => {
  let userId: string;
  let projectId: string;
  let runId: string;

  beforeAll(async () => {
    const passwordHash = await bcrypt.hash("password123", 4);
    const u = await prisma.user.create({
      data: { email: `test-circuit-reset-${Date.now()}@researchos.local`, passwordHash, name: "CircuitResetTest" },
    });
    userId = u.id;
    const p = await prisma.project.create({ data: { userId, title: "Circuit breaker reset test project" } });
    projectId = p.id;
  });

  afterAll(async () => {
    await prisma.researchRun.deleteMany({ where: { projectId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  async function freshRun(): Promise<string> {
    const run = await prisma.researchRun.create({
      data: { userId, projectId, researchGoal: "circuit breaker reset fixture run", sourceConfig: {} },
    });
    return run.id;
  }

  async function seedTask(
    rid: string,
    agentName: string,
    status: "completed" | "failed",
    failureKind?: "deterministic" | "transient",
    failureFingerprint?: string,
  ) {
    const session = await prisma.agentSession.upsert({
      where: { id: `${rid}-session` },
      update: {},
      create: { id: `${rid}-session`, runId: rid },
    });
    await prisma.agentTask.create({
      data: {
        runId: rid,
        sessionId: session.id,
        agentName,
        title: `${agentName} • fixture`,
        description: "fixture",
        status,
        failureKind: failureKind ?? null,
        failureFingerprint: failureFingerprint ?? null,
      },
    });
  }

  it("clears an open circuit: failures before the reset no longer count", async () => {
    runId = await freshRun();
    for (let i = 0; i < CIRCUIT_OPEN_THRESHOLD.deterministic; i++) {
      await seedTask(runId, "ReflectionAgent", "failed", "deterministic", "ReflectionAgent|verification|No hypotheses to critique.");
    }
    expect(isCircuitOpen(await getConsecutiveFailureInfo(runId, "ReflectionAgent"))).toBe(true);

    await resetCircuitBreaker(runId, "ReflectionAgent", "verifier allowlist fix, see verification.ts");

    const info = await getConsecutiveFailureInfo(runId, "ReflectionAgent");
    expect(info).toEqual({ count: 0, kind: null, fingerprint: null, totalConsecutive: 0 });
    expect(isCircuitOpen(info)).toBe(false);
  });

  it("does not delete or alter the original failed AgentTask rows", async () => {
    runId = await freshRun();
    for (let i = 0; i < CIRCUIT_OPEN_THRESHOLD.deterministic; i++) {
      await seedTask(runId, "ReflectionAgent", "failed", "deterministic", "fp-old");
    }
    await resetCircuitBreaker(runId, "ReflectionAgent", "test reset");

    const stillThere = await prisma.agentTask.count({
      where: { runId, agentName: "ReflectionAgent", status: "failed", failureFingerprint: "fp-old" },
    });
    expect(stillThere).toBe(CIRCUIT_OPEN_THRESHOLD.deterministic);
  });

  it("a fresh failure after the reset counts again from 1, and can re-open the circuit if it keeps recurring", async () => {
    runId = await freshRun();
    for (let i = 0; i < CIRCUIT_OPEN_THRESHOLD.deterministic; i++) {
      await seedTask(runId, "ReflectionAgent", "failed", "deterministic", "fp-old");
    }
    await resetCircuitBreaker(runId, "ReflectionAgent", "test reset");

    await seedTask(runId, "ReflectionAgent", "failed", "deterministic", "fp-old");
    let info = await getConsecutiveFailureInfo(runId, "ReflectionAgent");
    expect(info).toEqual({ count: 1, kind: "deterministic", fingerprint: "fp-old", totalConsecutive: 1 });
    expect(isCircuitOpen(info)).toBe(false);

    for (let i = 0; i < CIRCUIT_OPEN_THRESHOLD.deterministic - 1; i++) {
      await seedTask(runId, "ReflectionAgent", "failed", "deterministic", "fp-old");
    }
    info = await getConsecutiveFailureInfo(runId, "ReflectionAgent");
    expect(isCircuitOpen(info)).toBe(true);
  });

  it("a reset for one agent does not affect another agent's circuit on the same run", async () => {
    runId = await freshRun();
    for (let i = 0; i < CIRCUIT_OPEN_THRESHOLD.deterministic; i++) {
      await seedTask(runId, "ReflectionAgent", "failed", "deterministic", "fp-reflection");
      await seedTask(runId, "GenerationAgent", "failed", "deterministic", "fp-generation");
    }
    await resetCircuitBreaker(runId, "ReflectionAgent", "test reset");

    expect(isCircuitOpen(await getConsecutiveFailureInfo(runId, "ReflectionAgent"))).toBe(false);
    expect(isCircuitOpen(await getConsecutiveFailureInfo(runId, "GenerationAgent"))).toBe(true);
  });

  it("resetting a circuit that was never open is a harmless no-op", async () => {
    runId = await freshRun();
    await resetCircuitBreaker(runId, "ReflectionAgent", "test reset with no prior history");
    const info = await getConsecutiveFailureInfo(runId, "ReflectionAgent");
    expect(info).toEqual({ count: 0, kind: null, fingerprint: null, totalConsecutive: 0 });
  });
});
