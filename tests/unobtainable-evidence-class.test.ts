import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import {
  assessSourceCoverage,
  gateTargetFindings,
  unobtainableRequiredClasses,
  CLASS_PRODUCING_ACT,
  type RetrievalPassRecord,
  type TargetFinding,
} from "@/lib/agents/core/source-coverage";

/**
 * A run may not report a negative against a bar this pipeline cannot clear.
 *
 * Coverage used to ask only "was every required provider searched". Requiring
 * CODE_VERIFIED obliges searching github, and github having been searched
 * discharged the obligation — but a github search returns repository
 * metadata, which is REPO_CLAIM and nothing more. The strongest obligation in
 * the system was satisfied by an act incapable of meeting it.
 *
 * Run cmtg7821u (V17) is the demonstration. It required CODE_VERIFIED and
 * EXTERNAL_MEASURED, was told COVERAGE_COMPLETE and "all required sources were
 * searched", and on that basis gateTargetFindings passed three
 * NO_CANDIDATE_FOUND verdicts through untouched — three conclusions about the
 * world resting on a check that had confirmed only that some HTTP requests
 * succeeded. Zero repositories had been read.
 *
 * These tests are about the two things that check now has to distinguish:
 * a class nothing can produce, and a class whose producing act did not happen.
 */

const RUN_IDS: string[] = [];
let userId: string;
let projectId: string;

beforeAll(async () => {
  const user = await prisma.user.upsert({
    where: { email: "unobtainable-class@test.local" },
    update: {},
    create: {
      email: "unobtainable-class@test.local",
      name: "unobtainable class fixture",
      passwordHash: await bcrypt.hash("x", 4),
    },
  });
  userId = user.id;
  const project = await prisma.project.create({
    data: { userId, title: "unobtainable-class", description: "fixture" },
  });
  projectId = project.id;
});

afterAll(async () => {
  await prisma.agentTask.deleteMany({ where: { runId: { in: RUN_IDS } } });
  await prisma.agentSession.deleteMany({ where: { runId: { in: RUN_IDS } } });
  await prisma.researchRun.deleteMany({ where: { id: { in: RUN_IDS } } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

const ALL_ENABLED = {
  github: { enabled: true },
  pubmed: { enabled: true },
  openalex: { enabled: true },
  crossref: { enabled: true },
};

async function makeRun(requiredEvidenceClasses: string[]) {
  const run = await prisma.researchRun.create({
    data: {
      projectId,
      userId,
      researchGoal: "fixture goal",
      status: "running",
      constraints: { requiredEvidenceClasses } as object,
      sourceConfig: ALL_ENABLED as object,
    },
  });
  RUN_IDS.push(run.id);
  return run;
}

/** Every enabled provider reports a clean, completed search. */
async function recordCleanRetrieval(runId: string) {
  const session = await prisma.agentSession.upsert({
    where: { id: `${runId}-s` },
    update: {},
    create: { id: `${runId}-s`, runId },
  });
  const providerCoverage: RetrievalPassRecord[] = (["github", "pubmed", "openalex", "crossref"] as const).map(
    (provider) => ({ provider, attempted: true, completed: true, documentsFound: 5 }) as RetrievalPassRecord,
  );
  await prisma.agentTask.create({
    data: {
      runId,
      sessionId: session.id,
      agentName: "LiteratureRetrievalAgent",
      title: "retrieval",
      description: "fixture",
      status: "completed",
      output: { providerCoverage } as object,
    },
  });
  return session.id;
}

/** A VerificationAgent pass that actually read code, at the given depth. */
async function recordInspection(runId: string, sessionId: string, depth: string) {
  await prisma.agentTask.create({
    data: {
      runId,
      sessionId,
      agentName: "VerificationAgent",
      title: "verify",
      description: "fixture",
      status: "completed",
      output: { codeInspections: [{ repo: "owner/repo", depth, outcome: "ok" }] } as object,
    },
  });
}

describe("a required evidence class the pipeline cannot produce", () => {
  it("names EXTERNAL_MEASURED and REPO_ARTIFACT_VERIFIED as unobtainable", () => {
    expect(unobtainableRequiredClasses(["EXTERNAL_MEASURED"])).toEqual(["EXTERNAL_MEASURED"]);
    expect(unobtainableRequiredClasses(["REPO_ARTIFACT_VERIFIED"])).toEqual(["REPO_ARTIFACT_VERIFIED"]);
  });

  it("does not call the producible classes unobtainable", () => {
    // Guard against over-correction. These have real producing acts and a run
    // requiring them must still be able to reach COVERAGE_COMPLETE.
    expect(unobtainableRequiredClasses(["CODE_VERIFIED", "REPO_CLAIM", "PAPER_CLAIM"])).toEqual([]);
    expect(CLASS_PRODUCING_ACT.CODE_VERIFIED).toBe("code_inspection");
    expect(CLASS_PRODUCING_ACT.PAPER_CLAIM).toBe("provider_search");
  });

  it("refuses COVERAGE_COMPLETE even when every provider searched cleanly", async () => {
    const run = await makeRun(["EXTERNAL_MEASURED"]);
    await recordCleanRetrieval(run.id);

    const a = await assessSourceCoverage(run);

    expect(a.complete).toBe(false);
    expect(a.verdict).toBe("UNOBTAINABLE_EVIDENCE_CLASS");
    expect(a.gapSummary).toContain("EXTERNAL_MEASURED");
  });

  it("downgrades a NO_CANDIDATE_FOUND reported against that bar", async () => {
    const run = await makeRun(["EXTERNAL_MEASURED"]);
    await recordCleanRetrieval(run.id);
    const a = await assessSourceCoverage(run);

    const findings: TargetFinding[] = [
      { target: "SOME_FAILURE_MODE", outcome: "NO_CANDIDATE_FOUND", rationale: "nothing found" } as unknown as TargetFinding,
    ];
    const gated = gateTargetFindings(findings, a);

    expect(gated[0].outcome).toBe("INCONCLUSIVE_COVERAGE");
    expect(gated[0].gatedFrom).toBe("NO_CANDIDATE_FOUND");
  });
});

describe("CODE_VERIFIED required but no code actually read", () => {
  it("refuses COVERAGE_COMPLETE when github was searched and nothing was inspected", async () => {
    const run = await makeRun(["CODE_VERIFIED"]);
    await recordCleanRetrieval(run.id);

    const a = await assessSourceCoverage(run);

    expect(a.complete).toBe(false);
    expect(a.verdict).toBe("REQUIRED_CLASS_NOT_OBTAINED");
    expect(a.gapSummary).toContain("CODE_INSPECTED");
  });

  it("still refuses when an inspection ran but never got past README_READ", async () => {
    // README_READ is what code-inspection.ts records when it read source files
    // and found no qualifying match. It is a verdict, not a depth — and either
    // way it is not evidence that code was verified.
    const run = await makeRun(["CODE_VERIFIED"]);
    const sessionId = await recordCleanRetrieval(run.id);
    await recordInspection(run.id, sessionId, "README_READ");

    const a = await assessSourceCoverage(run);

    expect(a.complete).toBe(false);
    expect(a.verdict).toBe("REQUIRED_CLASS_NOT_OBTAINED");
  });

  it("reports COVERAGE_COMPLETE once a repository was inspected to CODE_INSPECTED", async () => {
    // The other half of the guard: this must not become permanently
    // unsatisfiable. A run that did the producing act passes.
    const run = await makeRun(["CODE_VERIFIED"]);
    const sessionId = await recordCleanRetrieval(run.id);
    await recordInspection(run.id, sessionId, "CODE_INSPECTED");

    const a = await assessSourceCoverage(run);

    expect(a.complete).toBe(true);
    expect(a.verdict).toBe("COVERAGE_COMPLETE");
  });

  it("accepts a deeper inspection than the minimum", async () => {
    const run = await makeRun(["CODE_VERIFIED"]);
    const sessionId = await recordCleanRetrieval(run.id);
    await recordInspection(run.id, sessionId, "BENCHMARK_FOUND");

    const a = await assessSourceCoverage(run);

    expect(a.complete).toBe(true);
  });
});

describe("classes with a provider-search producing act are unaffected", () => {
  it("a run requiring PAPER_CLAIM completes on a clean provider search alone", async () => {
    // No inspection, and none needed. If this fails, the fix has made the
    // ordinary literature run unsatisfiable, which would be the same defect
    // pointing the other way.
    const run = await makeRun(["PAPER_CLAIM"]);
    await recordCleanRetrieval(run.id);

    const a = await assessSourceCoverage(run);

    expect(a.complete).toBe(true);
    expect(a.verdict).toBe("COVERAGE_COMPLETE");
  });
});
