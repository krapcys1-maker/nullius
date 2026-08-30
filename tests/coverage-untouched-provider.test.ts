import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { assessSourceCoverage, getProviderCoverage, type RetrievalPassRecord } from "@/lib/agents/core/source-coverage";

/**
 * A provider that was enabled and never searched at all must be visible to the
 * coverage check.
 *
 * getProviderCoverage used to build its provider list as
 * `required ∪ merged.keys()`, where merged.keys() holds only providers some
 * retrieval pass wrote a record for. A provider that was enabled and never
 * touched therefore appeared nowhere in the returned array — and
 * assessSourceCoverage's enabled-provider fallback filters that same array, so
 * it could not see the one thing it was written to catch.
 *
 * The fallback exists because `requiredEvidenceClasses` is optional in the API
 * schema and set nowhere in product code, so for every run created through the
 * UI the required set is empty and the enabled set is the only honest reading
 * of "what this run committed to searching". Leaving the never-searched
 * provider out of the array made that fallback silently vacuous in exactly the
 * case it mattered: the 2026-08-25 shape, where a conclusion of absence is
 * drawn from a corpus that never included the source most able to refute it.
 *
 * These tests use the enabled-provider path (no requiredEvidenceClasses) on
 * purpose. Setting required classes would route through `required`, which
 * always contained the provider, and would pass against the defect.
 */

const RUN_IDS: string[] = [];
let userId: string;
let projectId: string;

beforeAll(async () => {
  const user = await prisma.user.upsert({
    where: { email: "coverage-untouched@test.local" },
    update: {},
    create: {
      email: "coverage-untouched@test.local",
      name: "coverage untouched fixture",
      passwordHash: await bcrypt.hash("x", 4),
    },
  });
  userId = user.id;
  const project = await prisma.project.create({
    data: { userId, title: "coverage-untouched", description: "fixture" },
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

async function makeRun(sourceConfig: Record<string, { enabled: boolean }>) {
  const run = await prisma.researchRun.create({
    data: {
      projectId,
      userId,
      researchGoal: "fixture goal",
      status: "running",
      constraints: {} as object,
      sourceConfig: sourceConfig as object,
    },
  });
  RUN_IDS.push(run.id);
  return run;
}

/** Records one retrieval pass exactly as runLiteratureRetrieval persists it. */
async function recordPass(runId: string, providerCoverage: RetrievalPassRecord[]) {
  const session = await prisma.agentSession.upsert({
    where: { id: `${runId}-session` },
    update: {},
    create: { id: `${runId}-session`, runId },
  });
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
}

describe("a provider enabled but never searched", () => {
  it("appears in the coverage array even with no retrieval record", async () => {
    const run = await makeRun({
      pubmed: { enabled: true },
      github: { enabled: true },
      openalex: { enabled: false },
      crossref: { enabled: false },
    });
    // Only pubmed reports. github is enabled and was never reached — the pass
    // hit its source budget first, which is the ordinary way this happens.
    await recordPass(run.id, [
      { provider: "pubmed", attempted: true, completed: true, documentsFound: 9 } as RetrievalPassRecord,
    ]);

    const coverage = await getProviderCoverage(run.id, [], run.sourceConfig);
    const github = coverage.find((c) => c.provider === "github");

    expect(github, "github was enabled; it must be listed even with no pass record").toBeDefined();
    expect(github!.enabled).toBe(true);
    expect(github!.attempted).toBe(false);
    expect(github!.completed).toBe(false);
  });

  it("keeps coverage INCOMPLETE rather than reporting a corpus it never had", async () => {
    const run = await makeRun({
      pubmed: { enabled: true },
      github: { enabled: true },
      openalex: { enabled: false },
      crossref: { enabled: false },
    });
    await recordPass(run.id, [
      { provider: "pubmed", attempted: true, completed: true, documentsFound: 9 } as RetrievalPassRecord,
    ]);

    const assessment = await assessSourceCoverage(run);

    expect(assessment.complete).toBe(false);
    expect(assessment.verdict).toBe("INCOMPLETE_SOURCE_COVERAGE");
    expect(assessment.missingProviders).toContain("github");
  });

  it("still reports COMPLETE when every enabled provider actually completed", async () => {
    // The guard against over-correction: a run that genuinely searched
    // everything it enabled must not be held back. Without this, the fix above
    // would trade a false COMPLETE for a permanent false INCOMPLETE.
    const run = await makeRun({
      pubmed: { enabled: true },
      github: { enabled: true },
      openalex: { enabled: false },
      crossref: { enabled: false },
    });
    await recordPass(run.id, [
      { provider: "pubmed", attempted: true, completed: true, documentsFound: 9 } as RetrievalPassRecord,
      { provider: "github", attempted: true, completed: true, documentsFound: 4 } as RetrievalPassRecord,
    ]);

    const assessment = await assessSourceCoverage(run);

    expect(assessment.complete).toBe(true);
    expect(assessment.verdict).toBe("COVERAGE_COMPLETE");
  });

  it("does not let a disabled provider block completion", async () => {
    // Only *enabled* evidence-capable providers are added. A run that switched
    // github off has not committed to searching it, and must still complete.
    const run = await makeRun({
      pubmed: { enabled: true },
      github: { enabled: false },
      openalex: { enabled: false },
      crossref: { enabled: false },
    });
    await recordPass(run.id, [
      { provider: "pubmed", attempted: true, completed: true, documentsFound: 9 } as RetrievalPassRecord,
    ]);

    const assessment = await assessSourceCoverage(run);

    expect(assessment.complete).toBe(true);
    expect(assessment.missingProviders).not.toContain("github");
  });

  it("does not let an enabled domain source block completion", async () => {
    // chembl/uniprot/alphafold can produce no evidence class, and
    // DomainRetrievalAgent legitimately declines when the goal names no entity
    // to look up. Gating coverage on them would make any run with one enabled
    // permanently INCOMPLETE for correctly doing nothing.
    const run = await makeRun({
      pubmed: { enabled: true },
      github: { enabled: false },
      openalex: { enabled: false },
      crossref: { enabled: false },
      chembl: { enabled: true },
      uniprot: { enabled: true },
    });
    await recordPass(run.id, [
      { provider: "pubmed", attempted: true, completed: true, documentsFound: 9 } as RetrievalPassRecord,
    ]);

    const assessment = await assessSourceCoverage(run);

    expect(assessment.complete).toBe(true);
    expect(assessment.missingProviders).not.toContain("chembl");
    expect(assessment.missingProviders).not.toContain("uniprot");
  });
});
