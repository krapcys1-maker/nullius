import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import {
  assessSourceCoverage,
  planRequiredSources,
  providersNeedingRetrieval,
  readRequiredEvidenceClasses,
  ceilingForDepth,
  meetsClass,
  EVIDENCE_CLASSES,
  EVIDENCE_CLASS_PROVIDERS,
  type RetrievalPassRecord,
} from "@/lib/agents/core/source-coverage";
import { ALL_SOURCE_IDS, DEFAULT_SOURCE_CONFIG, SOURCE_REGISTRY, type SourceId } from "@/lib/sources";
import { allocateSourceQuotas } from "@/lib/agents/scientist/retrieval-policy";
import { estimateTaskCostUsd, canAffordTask } from "@/lib/agents/core/budget-reservation";
import { buildQueryVariants, buildQueryPlan } from "@/lib/agents/scientist/query-variants";

/**
 * Regression suite for the 2026-08-25 incident: a run demanded CODE_VERIFIED
 * evidence, never searched a code host, then declared ZERO_QUALIFYING_CANDIDATES.
 * See docs/postmortems/2026-08-25-incomplete-source-coverage.md.
 *
 * These test general ResearchOS behavior — evidence classes, provider coverage,
 * verdict gating — never specific repository names. A fix that only recognized
 * particular projects would pass a name-based test while leaving the actual
 * defect (searching nothing and concluding absence) fully intact.
 */

let userId: string;
let projectId: string;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `coverage-${Date.now()}@researchos.local`, passwordHash, name: "CoverageTest" },
  });
  userId = u.id;
  const p = await prisma.project.create({ data: { userId, title: "source coverage test project" } });
  projectId = p.id;
});

afterAll(async () => {
  await prisma.researchRun.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function makeRun(opts: {
  requiredEvidenceClasses?: string[];
  sourceConfig?: Record<string, { enabled: boolean }>;
  maxModelCostUsd?: number;
}) {
  return prisma.researchRun.create({
    data: {
      userId,
      projectId,
      researchGoal: "coverage fixture run",
      status: "running",
      constraints: (opts.requiredEvidenceClasses
        ? { requiredEvidenceClasses: opts.requiredEvidenceClasses }
        : {}) as object,
      sourceConfig: (opts.sourceConfig ?? {}) as object,
      maxModelCostUsd: opts.maxModelCostUsd ?? null,
    },
  });
}

/** Records one retrieval pass exactly as runLiteratureRetrieval persists it. */
async function recordRetrievalPass(runId: string, providerCoverage: RetrievalPassRecord[]) {
  const session = await prisma.agentSession.upsert({
    where: { id: `${runId}-session` },
    update: {},
    create: { id: `${runId}-session`, runId },
  });
  return prisma.agentTask.create({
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

/**
 * Records a VerificationAgent pass that actually read code.
 *
 * Needed since coverage stopped treating "github was searched" as satisfying a
 * CODE_VERIFIED requirement. Searching a code host returns repository
 * metadata — REPO_CLAIM; reading the code is a separate act, and run cmtg7821u
 * (V17) did the first, skipped the second, and was told its coverage was
 * complete. Three NO_CANDIDATE_FOUND verdicts passed the gate on that basis.
 *
 * Several tests below were written under the old rule and asserted
 * `complete: true` for exactly that situation. Their subjects — a failure
 * superseded by a later pass, an empty-but-real search — are still valid, so
 * they now perform the producing act rather than being deleted.
 */
async function recordCodeInspection(runId: string, depth = "CODE_INSPECTED") {
  const session = await prisma.agentSession.upsert({
    where: { id: `${runId}-session` },
    update: {},
    create: { id: `${runId}-session`, runId },
  });
  return prisma.agentTask.create({
    data: {
      runId,
      sessionId: session.id,
      agentName: "VerificationAgent",
      title: "verify",
      description: "fixture",
      status: "completed",
      output: { codeInspections: [{ repo: "owner/repo", depth, outcome: "ok" }] } as object,
    },
  });
}

describe("provider-list drift guards", () => {
  // The 2026-08-25 validation run exposed a second instance of the original
  // defect: "github" was added to SourceId, SOURCE_REGISTRY,
  // DEFAULT_SOURCE_CONFIG and the SourceType enum, but NOT to the
  // InitializerAgent's Zod enum — so the agent rejected its own valid plan.
  // tsc cannot catch this: a z.enum of string literals is not exhaustiveness-
  // checked the way Record<SourceId, ...> is. These tests are that missing
  // check, and they compare against ALL_SOURCE_IDS rather than a hardcoded
  // list so they keep working when the next provider is added.

  it("InitializerAgent's source enum covers every SourceId", async () => {
    const { InitSchema } = await import("@/lib/agents/scientist/initializer");
    const sourcesSchema = InitSchema.shape.retrievalPlan.shape.sources;
    const allowed = (sourcesSchema.element as unknown as { options: string[] }).options;
    for (const sid of ALL_SOURCE_IDS) {
      expect(allowed, `InitializerAgent enum is missing "${sid}"`).toContain(sid);
    }
  });

  it("every SourceId has an entry in DEFAULT_SOURCE_CONFIG and SOURCE_REGISTRY", () => {
    for (const sid of ALL_SOURCE_IDS) {
      expect(DEFAULT_SOURCE_CONFIG[sid], `missing DEFAULT_SOURCE_CONFIG.${sid}`).toBeDefined();
      expect(SOURCE_REGISTRY[sid], `missing SOURCE_REGISTRY.${sid}`).toBeDefined();
      expect(typeof SOURCE_REGISTRY[sid].search).toBe("function");
    }
  });

  it("the LiteratureRetrievalAgent verifier counts every literature provider", async () => {
    // This asserts the query the predicate actually ISSUES, not the text of
    // its source. It used to read VERIFIERS.LiteratureRetrievalAgent
    // .toString() and expect each provider name to appear somewhere in it —
    // but Function.prototype.toString() returns comments too, and the comment
    // above that query names "github" while explaining why omitting it was a
    // bug. Deleting "github" from the `sourceType: { in: [...] }` array
    // therefore left the guard green: the string it searched still contained
    // the word, in prose, one line above the list that no longer did. So the
    // predicate is invoked, and the `where` it hands to prisma is inspected.
    const { VERIFIERS } = await import("@/lib/agents/core/verification");

    const observedWheres: { sourceType?: { in?: unknown } }[] = [];
    // Saved and reassigned by hand rather than with vi.spyOn: a prisma model
    // delegate is proxy-backed, and mockRestore() deletes the property instead
    // of putting the original method back, leaving prisma.sourceDocument.count
    // undefined for every later test in this file.
    const docs = prisma.sourceDocument as unknown as Record<string, unknown>;
    const calls = prisma.toolCall as unknown as Record<string, unknown>;
    const realDocCount = docs.count;
    const realToolCount = calls.count;
    docs.count = async (args: { where?: { sourceType?: { in?: unknown } } }) => {
      if (args?.where) observedWheres.push(args.where);
      return 0;
    };
    // Kept at 0 so the predicate takes its "no tool calls" branch and never
    // touches the database; only the sourceType allowlist is under test here.
    calls.count = async () => 0;
    try {
      await VERIFIERS.LiteratureRetrievalAgent("drift-guard-run", "drift-guard-task");
    } finally {
      docs.count = realDocCount;
      calls.count = realToolCount;
    }

    expect(observedWheres, "the verifier never counted source documents at all").toHaveLength(1);
    const counted = observedWheres[0].sourceType?.in;
    expect(Array.isArray(counted), "the verifier no longer filters by sourceType").toBe(true);
    for (const sid of ["pubmed", "openalex", "crossref", "github"]) {
      expect(counted, `LiteratureRetrievalAgent verifier omits "${sid}"`).toContain(sid);
    }
  });

  // ------------------------------------------------------------------
  // Retrieval weight coverage.
  //
  // retrieval-policy.ts keys its quota weights off `Partial<Record<SourceId,
  // number>>` and falls back to `weights[id] ?? 1` for anything missing. Both
  // tables list only pubmed/openalex/crossref, and the fallback of 1 is TWICE
  // the largest explicit weight (openalex 0.5) and 6.7x the smallest (pubmed
  // 0.15 on a general-domain run). So every provider added since — chembl,
  // uniprot, alphafold, github — silently outranks every provider anyone
  // actually weighted: enabling github on a general-domain run gives it
  // 1/(1+0.15+0.5+0.35) = 50% of maxSources.
  //
  // `Partial<Record<…>>` is why tsc says nothing; tests/retrieval-policy.test.ts
  // is why nothing else did — it declares its own
  // `const ALL: SourceId[] = ["pubmed","openalex","crossref"]` and never
  // allocates to any other provider, so the fallback path has no coverage.
  //
  // The tables are module-private, so this is expressed behaviourally: a
  // provider with an explicit weight can never out-allocate the heaviest
  // provider in that domain mode (both are 0.5), while an unweighted one
  // always does.
  //
  // The tripwire fired as designed. This was written as `it.fails` because
  // the assertion was true of the fix and false of the code, and the agent
  // that wrote it was not permitted to touch src/lib/. Both weight tables are
  // now total `Record<SourceId, number>` with the `?? 1` fallback removed, so
  // the assertion holds and this is an ordinary guard again. A new SourceId
  // without a weight is now a compile error as well.
  it("every SourceId has an explicit retrieval weight", () => {
    // Heaviest explicitly-weighted provider in each mode, both 0.5.
    const reference: { biomedical: boolean; against: SourceId }[] = [
      { biomedical: true, against: "pubmed" },
      { biomedical: false, against: "openalex" },
    ];
    const BUDGET = 1000;
    for (const { biomedical, against } of reference) {
      for (const sid of ALL_SOURCE_IDS) {
        if (sid === against) continue;
        const q = allocateSourceQuotas([sid, against], BUDGET, biomedical);
        expect(
          q[sid],
          `"${sid}" has no entry in the ${biomedical ? "BIOMEDICAL" : "GENERAL"}_WEIGHTS table, so it falls back ` +
            `to weight 1 and takes ${q[sid]}/${BUDGET} slots against "${against}"'s ${q[against]} — an unweighted ` +
            `provider outranking every weighted one`,
        ).toBeLessThanOrEqual(q[against]);
      }
    }
  });

  it("every provider named by an evidence class is a real SourceId", () => {
    for (const cls of EVIDENCE_CLASSES) {
      for (const provider of EVIDENCE_CLASS_PROVIDERS[cls]) {
        expect(ALL_SOURCE_IDS, `evidence class ${cls} names unknown provider "${provider}"`).toContain(provider);
      }
    }
  });
});

describe("evidence class → provider planning", () => {
  it("requiring CODE_VERIFIED forces a code host into the plan", () => {
    expect(planRequiredSources(["CODE_VERIFIED"])).toContain("github");
  });

  it("requiring EXTERNAL_MEASURED plans literature indexes, not a code host alone", () => {
    const planned = planRequiredSources(["EXTERNAL_MEASURED"]);
    expect(planned).toEqual(expect.arrayContaining(["pubmed", "openalex", "crossref"]));
    expect(planned).not.toContain("github");
  });

  it("requiring both classes unions their providers", () => {
    const planned = planRequiredSources(["CODE_VERIFIED", "EXTERNAL_MEASURED"]);
    expect(planned).toContain("github");
    expect(planned).toContain("openalex");
  });

  it("reasoning-only classes impose no retrieval obligation", () => {
    expect(planRequiredSources(["INFERENCE", "HYPOTHESIS"])).toEqual([]);
  });

  it("reads required classes off run constraints, ignoring malformed values", () => {
    expect(readRequiredEvidenceClasses({ requiredEvidenceClasses: ["CODE_VERIFIED", "NOT_A_CLASS"] })).toEqual([
      "CODE_VERIFIED",
    ]);
    expect(readRequiredEvidenceClasses({})).toEqual([]);
    expect(readRequiredEvidenceClasses(null)).toEqual([]);
  });
});

describe("[5][6] retrieval depth caps evidence class", () => {
  it("a repo found, or its README read, is REPO_CLAIM — never CODE_VERIFIED", () => {
    expect(ceilingForDepth("REPO_FOUND")).toBe("REPO_CLAIM");
    expect(ceilingForDepth("README_READ")).toBe("REPO_CLAIM");
    expect(meetsClass(ceilingForDepth("README_READ"), "CODE_VERIFIED")).toBe(false);
  });

  it("only actually inspecting the code reaches CODE_VERIFIED", () => {
    expect(ceilingForDepth("CODE_INSPECTED")).toBe("CODE_VERIFIED");
    expect(meetsClass(ceilingForDepth("CODE_INSPECTED"), "CODE_VERIFIED")).toBe(true);
  });

  it("a found benchmark reaches EXTERNAL_MEASURED; local reproduction is strongest", () => {
    expect(ceilingForDepth("BENCHMARK_FOUND")).toBe("EXTERNAL_MEASURED");
    expect(meetsClass(ceilingForDepth("LOCALLY_REPRODUCED"), "REPO_ARTIFACT_VERIFIED")).toBe(true);
  });
});

describe("[1] provider added after a completed retrieval pass", () => {
  it("runs ONLY the newly-required provider, not the already-covered ones", async () => {
    const run = await makeRun({
      requiredEvidenceClasses: ["CODE_VERIFIED", "EXTERNAL_MEASURED"],
      sourceConfig: { github: { enabled: true }, openalex: { enabled: true }, pubmed: { enabled: true }, crossref: { enabled: true } },
    });
    // First pass predates github: literature providers completed, github absent.
    await recordRetrievalPass(run.id, [
      { provider: "pubmed", attempted: true, completed: true, failed: false, documentsFound: 5 },
      { provider: "openalex", attempted: true, completed: true, failed: false, documentsFound: 7 },
      { provider: "crossref", attempted: true, completed: true, failed: false, documentsFound: 3 },
    ]);

    const assessment = await assessSourceCoverage(run);
    expect(assessment.complete).toBe(false);
    expect(assessment.missingProviders).toEqual(["github"]);

    const needed = providersNeedingRetrieval(assessment.coverage);
    expect(needed).toEqual(["github"]);
    expect(needed).not.toContain("pubmed");
    expect(needed).not.toContain("openalex");
  });
});

describe("[2] required provider never run", () => {
  it("coverage is INCOMPLETE_SOURCE_COVERAGE and names the exact gap", async () => {
    const run = await makeRun({
      requiredEvidenceClasses: ["CODE_VERIFIED"],
      sourceConfig: { github: { enabled: true } },
    });
    const assessment = await assessSourceCoverage(run);
    expect(assessment.verdict).toBe("INCOMPLETE_SOURCE_COVERAGE");
    expect(assessment.complete).toBe(false);
    expect(assessment.missingProviders).toContain("github");
    expect(assessment.gapSummary).toContain("github");
    expect(assessment.gapSummary).toContain("CODE_VERIFIED");
  });
});

describe("[3] required provider rate-limited / errored", () => {
  it("is RETRIEVAL_FAILED, never mistaken for 'searched and found nothing'", async () => {
    const run = await makeRun({
      requiredEvidenceClasses: ["CODE_VERIFIED"],
      sourceConfig: { github: { enabled: true } },
    });
    await recordRetrievalPass(run.id, [
      {
        provider: "github",
        attempted: true,
        completed: false,
        failed: true,
        failureReason: "HTTP 403: API rate limit exceeded",
        documentsFound: 0,
      },
    ]);

    const assessment = await assessSourceCoverage(run);
    expect(assessment.verdict).toBe("RETRIEVAL_FAILED");
    expect(assessment.complete).toBe(false);
    expect(assessment.failedProviders).toContain("github");
    expect(assessment.gapSummary).toContain("rate limit");
    // The provider still needs retrieval — a failure must not mark it covered.
    expect(providersNeedingRetrieval(assessment.coverage)).toContain("github");
  });

  // [2026-08-30] `completed` was deliberately sticky across passes and `failed`
  // was not — it was read off the LAST pass alone. The retry the supervisor
  // schedules after a 401 pass issues zero queries (every query is already in
  // the ToolCall log) and therefore observes no failure, so the merge produced
  // failed:false / completed:false: github moved from failedProviders to
  // missingProviders, the verdict flipped from RETRIEVAL_FAILED to
  // INCOMPLETE_SOURCE_COVERAGE, gapSummary claimed a provider searched 15
  // times was "never searched", and the 401 disappeared from the report
  // entirely because failureReason only prints when `c.failed`.
  it("a later ZERO-QUERY pass does not erase the earlier failure", async () => {
    const run = await makeRun({
      requiredEvidenceClasses: ["CODE_VERIFIED"],
      sourceConfig: { github: { enabled: true } },
    });
    await recordRetrievalPass(run.id, [
      {
        provider: "github",
        attempted: true,
        completed: false,
        failed: true,
        failureReason: "HTTP 401: Bad credentials",
        documentsFound: 0,
        queriesIssued: 15,
      },
    ]);
    // The retry: nothing left to ask, so nothing failed either. This pass
    // learned nothing and must not be allowed to overwrite what pass 1 learned.
    await recordRetrievalPass(run.id, [
      { provider: "github", attempted: true, completed: false, failed: false, documentsFound: 0, queriesIssued: 0 },
    ]);

    const assessment = await assessSourceCoverage(run);

    expect(assessment.failedProviders, "the 401 was forgotten by the next pass").toContain("github");
    expect(assessment.missingProviders, "a provider searched 15 times reported as never searched").not.toContain(
      "github",
    );
    expect(assessment.verdict).toBe("RETRIEVAL_FAILED");
    expect(assessment.gapSummary).toContain("401");
  });

  it("a later successful pass supersedes the earlier failure", async () => {
    const run = await makeRun({
      requiredEvidenceClasses: ["CODE_VERIFIED"],
      sourceConfig: { github: { enabled: true } },
    });
    await recordRetrievalPass(run.id, [
      { provider: "github", attempted: true, completed: false, failed: true, failureReason: "rate limit", documentsFound: 0 },
    ]);
    await recordRetrievalPass(run.id, [
      { provider: "github", attempted: true, completed: true, failed: false, documentsFound: 4 },
    ]);
    // The subject here is the superseded failure, not the evidence class, so
    // the run performs the act CODE_VERIFIED requires. Without it this asserted
    // completeness for a run that never read a line of code.
    await recordCodeInspection(run.id);

    const assessment = await assessSourceCoverage(run);
    expect(assessment.complete).toBe(true);
    expect(assessment.verdict).toBe("COVERAGE_COMPLETE");
  });
});

describe("[9] all required sources genuinely searched", () => {
  it("coverage is complete, which is the only state permitting a no-candidates verdict", async () => {
    const run = await makeRun({
      // EXTERNAL_MEASURED deliberately dropped from this fixture: no path in
      // this pipeline produces it, so a run requiring it can never reach
      // COVERAGE_COMPLETE and this test would be asserting the impossible.
      // That it previously passed WITH it required is the defect — the run was
      // told it had satisfied a class the code refuses to award.
      requiredEvidenceClasses: ["CODE_VERIFIED"],
      sourceConfig: { github: { enabled: true }, pubmed: { enabled: true }, openalex: { enabled: true }, crossref: { enabled: true } },
    });
    await recordRetrievalPass(run.id, [
      { provider: "github", attempted: true, completed: true, failed: false, documentsFound: 2 },
      { provider: "pubmed", attempted: true, completed: true, failed: false, documentsFound: 5 },
      { provider: "openalex", attempted: true, completed: true, failed: false, documentsFound: 6 },
      { provider: "crossref", attempted: true, completed: true, failed: false, documentsFound: 1 },
    ]);
    await recordCodeInspection(run.id);

    const assessment = await assessSourceCoverage(run);
    expect(assessment.complete).toBe(true);
    expect(assessment.verdict).toBe("COVERAGE_COMPLETE");
    expect(assessment.missingProviders).toEqual([]);
    expect(providersNeedingRetrieval(assessment.coverage)).toEqual([]);
  });

  it("finding zero documents is still complete coverage — searched and genuinely empty", async () => {
    // PAPER_CLAIM, not CODE_VERIFIED. This test is about provider coverage:
    // a search that ran and honestly returned nothing is complete. That
    // remains true for classes whose producing act IS the search. Asserting
    // it under CODE_VERIFIED conflated the two and is what let a run with zero
    // documents and zero inspections report complete coverage.
    const run = await makeRun({
      requiredEvidenceClasses: ["PAPER_CLAIM"],
      sourceConfig: { pubmed: { enabled: true }, openalex: { enabled: true }, crossref: { enabled: true } },
    });
    // Every provider PAPER_CLAIM requires, each searched, each honestly empty.
    await recordRetrievalPass(run.id, [
      { provider: "pubmed", attempted: true, completed: true, failed: false, documentsFound: 0 },
      { provider: "openalex", attempted: true, completed: true, failed: false, documentsFound: 0 },
      { provider: "crossref", attempted: true, completed: true, failed: false, documentsFound: 0 },
    ]);
    const assessment = await assessSourceCoverage(run);
    expect(assessment.complete).toBe(true);
  });
});

describe("[7] query variants search by symptom and mechanism, not the coined hypothesis name", () => {
  const spec = {
    id: "RETRIEVAL_ANCHOR_FAILURE",
    symptom: "remedy anchored only to the top-1 retrieval hit pulls irrelevant content",
    mechanismFamilies: ["graph traversal retrieval", "multi-hop retrieval"],
    synonyms: ["spreading activation", "personalized pagerank", "reciprocal rank fusion"],
  };

  it("produces several distinct angles, not one restatement of the name", () => {
    const variants = buildQueryVariants(spec);
    expect(variants.length).toBeGreaterThanOrEqual(4);
    expect(new Set(variants).size).toBe(variants.length);
  });

  it("includes mechanism synonyms the literature actually uses", () => {
    const joined = buildQueryVariants(spec).join(" | ").toLowerCase();
    expect(joined).toContain("spreading activation");
    expect(joined).toContain("multi-hop");
  });

  it("does not rely solely on the failure-mode identifier", () => {
    const variants = buildQueryVariants(spec);
    const nonNameVariants = variants.filter((v) => !v.toLowerCase().includes("retrieval anchor failure"));
    expect(nonNameVariants.length).toBeGreaterThanOrEqual(3);
  });

  it("prioritizes real-literature synonyms over the coined name when the cap is tight", () => {
    // A tight budget must spend itself on terms prior art actually uses, not
    // on a name only this system uses.
    const tight = buildQueryVariants(spec, 2);
    expect(tight.join(" | ").toLowerCase()).not.toContain("retrieval anchor failure");
    expect(tight).toContain("spreading activation");
  });

  it("round-robins across failure modes so none starves", () => {
    const plan = buildQueryPlan([
      spec,
      { id: "TEMPORAL_REPRESENTATION_LOSS", symptom: "no session dates survive extraction", mechanismFamilies: ["temporal knowledge graph"], synonyms: ["bitemporal", "event time"] },
    ], 3, 6);
    const joined = plan.join(" | ").toLowerCase();
    expect(joined).toContain("bitemporal");
    expect(joined).toMatch(/spreading activation|graph traversal|anchor/);
  });
});

describe("[8] pre-dispatch budget reservation", () => {
  it("blocks a task whose estimate exceeds the remaining budget", async () => {
    const run = await makeRun({ maxModelCostUsd: 0.13 });
    // Mirrors the real incident: $0.1299 spent against a $0.13 cap, then a
    // MetaReview dispatch that historically costs ~$0.02.
    const check = await canAffordTask(run.id, "MetaReviewAgent", 0.13, 0.1299);
    expect(check.allowed).toBe(false);
    expect(check.reason).toContain("MetaReviewAgent");
    expect(check.remainingUsd).toBeLessThan(check.estimate.estimateUsd);
  });

  it("allows a task that comfortably fits", async () => {
    const run = await makeRun({ maxModelCostUsd: 1.0 });
    const check = await canAffordTask(run.id, "MetaReviewAgent", 1.0, 0.05);
    expect(check.allowed).toBe(true);
  });

  it("allows everything when no cap is configured", async () => {
    const run = await makeRun({});
    const check = await canAffordTask(run.id, "MetaReviewAgent", null, 999);
    expect(check.allowed).toBe(true);
  });

  it("prefers this run's observed cost over the static default", async () => {
    const run = await makeRun({ maxModelCostUsd: 1.0 });
    const session = await prisma.agentSession.create({ data: { runId: run.id } });
    const task = await prisma.agentTask.create({
      data: { runId: run.id, sessionId: session.id, agentName: "RankingAgent", title: "t", description: "d", status: "completed" },
    });
    // One expensive prior dispatch is direct evidence it can cost that again.
    await prisma.modelCall.create({
      data: { runId: run.id, sessionId: session.id, taskId: task.id, agentName: "RankingAgent", provider: "deepseek", model: "m", status: "ok", estimatedCostUsd: 0.4 },
    });

    const estimate = await estimateTaskCostUsd(run.id, "RankingAgent");
    expect(estimate.basis).toBe("observed");
    expect(estimate.estimateUsd).toBeGreaterThanOrEqual(0.4);

    const check = await canAffordTask(run.id, "RankingAgent", 1.0, 0.75);
    expect(check.allowed).toBe(false);
  });

  it("sums multi-call agents per dispatch, not per individual model call", async () => {
    const run = await makeRun({ maxModelCostUsd: 1.0 });
    const session = await prisma.agentSession.create({ data: { runId: run.id } });
    const task = await prisma.agentTask.create({
      data: { runId: run.id, sessionId: session.id, agentName: "RankingAgent", title: "t", description: "d", status: "completed" },
    });
    for (let i = 0; i < 4; i++) {
      await prisma.modelCall.create({
        data: { runId: run.id, sessionId: session.id, taskId: task.id, agentName: "RankingAgent", provider: "deepseek", model: "m", status: "ok", estimatedCostUsd: 0.05 },
      });
    }
    // 4 calls x $0.05 within ONE task = $0.20 per dispatch, not $0.05.
    const estimate = await estimateTaskCostUsd(run.id, "RankingAgent");
    expect(estimate.estimateUsd).toBeGreaterThanOrEqual(0.2);
  });
});
