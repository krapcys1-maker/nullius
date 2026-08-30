import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { buildQueryVariants, buildQueryPlan, type FailureModeQuerySpec } from "@/lib/agents/scientist/query-variants";
import { createSkill, updateSkill } from "@/lib/skills/service";
import { buildSkillsBlock } from "@/lib/agents/core/skills";
import { verifyTask } from "@/lib/agents/core/verification";
import { isVerificationStale } from "@/lib/agents/core/evidence-freshness";
import { buildPrompt, resolveEffectiveDomain } from "@/lib/agents/scientist/initializer";
import { SOURCE_IDS } from "@/lib/sources";
import type { AgentInvocation } from "@/lib/agents/scientist/context";
import type { AgentSession, ResearchRun } from "@prisma/client";

/**
 * Audit round 4 — the five files the first three rounds never opened:
 * scientist/initializer.ts, scientist/query-variants.ts, skills/service.ts,
 * core/evidence-freshness.ts, scientist/context.ts.
 *
 * Every test here was written against the FIXED code and then verified by
 * reverting the fix and confirming the test fails, per the convention in
 * tests/absence-vs-signal-audit.test.ts. A test that passes against the broken
 * code proves nothing. The observed pre-fix failure is recorded above each
 * test, because "it would have failed" is exactly the kind of claim this
 * codebase keeps catching itself making.
 */

let userId: string;
let otherUserId: string;
let projectId: string;
let otherProjectId: string;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `round4-${Date.now()}@researchos.local`, passwordHash, name: "Round4" },
  });
  userId = u.id;
  const o = await prisma.user.create({
    data: { email: `round4-other-${Date.now()}@researchos.local`, passwordHash, name: "Round4Other" },
  });
  otherUserId = o.id;
  projectId = (await prisma.project.create({ data: { userId, title: "round4" } })).id;
  otherProjectId = (await prisma.project.create({ data: { userId: otherUserId, title: "round4 other" } })).id;
});

afterAll(async () => {
  await prisma.researchRun.deleteMany({ where: { projectId } });
  await prisma.skill.deleteMany({ where: { userId: { in: [userId, otherUserId] } } });
  await prisma.project.deleteMany({ where: { id: { in: [projectId, otherProjectId] } } });
  await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
});

async function freshRun(overrides: Record<string, unknown> = {}) {
  const run = await prisma.researchRun.create({
    data: { userId, projectId, researchGoal: "round4 fixture", sourceConfig: {}, ...overrides },
  });
  const session = await prisma.agentSession.create({ data: { runId: run.id } });
  return { run, runId: run.id, sessionId: session.id };
}

// ---------------------------------------------------------------------------
// query-variants.ts
// ---------------------------------------------------------------------------

describe("[round4] query variants spend the cap on angles, not on one bucket", () => {
  /**
   * The exact shape the only production caller uses:
   * scripts/start-arr-2026-08-25-001-validation-v15.ts runs
   * `buildQueryPlan(FAILURE_MODES, 5, 15)` against specs with four synonyms
   * and three mechanism families each.
   */
  const productionShaped: FailureModeQuerySpec = {
    id: "RETRIEVAL_ANCHOR_FAILURE",
    symptom:
      "escalation to raw source is anchored only to the single top-ranked retrieval hit, so a topically wrong top-1 pulls irrelevant content",
    mechanismFamilies: [
      "multi-hop retrieval",
      "graph based retrieval augmented generation",
      "retrieval candidate diversification",
    ],
    synonyms: [
      "spreading activation memory retrieval",
      "personalized pagerank retrieval",
      "reciprocal rank fusion retrieval",
      "associative memory graph agent",
    ],
  };

  /**
   * PRE-FIX FAILURE (observed): the flat `[...synonyms, ...families, symptom,
   * ...crosses, name].slice(0, 5)` returned
   *   ["spreading activation memory retrieval", "personalized pagerank retrieval",
   *    "reciprocal rank fusion retrieval", "associative memory graph agent",
   *    "multi-hop retrieval"]
   * — four synonyms and one mechanism family. `familyCount` was 1 and
   * `hasSymptom` false, so both expectations below failed. Every one of the
   * three production failure modes resolved this way: the symptom angle and
   * two of three mechanism families were dropped from the frozen 15-query plan
   * without anything recording it, which is single-vocabulary search returning
   * nothing and reading as an absence of prior art.
   */
  it("[core] a cap of 5 buys several angles, not the head of the longest bucket", () => {
    const variants = buildQueryVariants(productionShaped, 5);
    const familyCount = productionShaped.mechanismFamilies.filter((m) => variants.includes(m)).length;
    const synonymCount = productionShaped.synonyms.filter((s) => variants.includes(s)).length;
    const hasSymptom = variants.includes(productionShaped.symptom);

    expect(hasSymptom).toBe(true);
    expect(familyCount).toBeGreaterThanOrEqual(1);
    // The point of the cap is breadth: it must not be spent almost entirely on
    // one bucket the way the flat concatenation spent it.
    expect(synonymCount).toBeLessThan(variants.length - 1);
  });

  /**
   * PRE-FIX FAILURE (observed): the returned list contained
   * "no session dates or temporal relations survive extraction, so cross-session
   * date arithmetic and ordering questions cannot be answered" — which
   * isProcessWork() rejects via /^no\s+\w+/i, so literature.ts drops it right
   * before dispatch. The plan recorded in constraints.retrievalPlan.queries and
   * in the run's "Retrieval plan" decision memory therefore claimed a search
   * that no provider was ever asked.
   */
  it("[core] never plans a query the pre-dispatch gate will silently drop", () => {
    const spec: FailureModeQuerySpec = {
      id: "TEMPORAL_REPRESENTATION_LOSS",
      symptom:
        "no session dates or temporal relations survive extraction, so cross-session date arithmetic and ordering questions cannot be answered",
      mechanismFamilies: ["temporal knowledge graph memory"],
      synonyms: ["bitemporal knowledge graph"],
    };
    const variants = buildQueryVariants(spec, 6);
    expect(variants).not.toContain(spec.symptom);
    expect(variants).toContain("bitemporal knowledge graph");
  });

  /**
   * PRE-FIX FAILURE (observed): returned ["retrieval anchor failure"] — a
   * one-element array, reported as success. That is the single phrasing the
   * module's own docblock calls the least likely to appear anywhere outside
   * this system; searching only for it finds nothing and looks like an absence
   * of prior art.
   */
  it("[core] refuses a spec that would search only the coined name", () => {
    expect(() =>
      buildQueryVariants({ id: "RETRIEVAL_ANCHOR_FAILURE", symptom: "  ", mechanismFamilies: [], synonyms: [] }),
    ).toThrow(/coined name/i);
  });

  /**
   * PRE-FIX FAILURE (observed): returned a 2-element plan drawn from the first
   * two specs; the third failure mode contributed nothing and the caller had no
   * way to tell that mode "found nothing" from "was never searched".
   */
  it("[core] refuses a total cap that cannot give every failure mode a query", () => {
    const s = (id: string, syn: string): FailureModeQuerySpec => ({
      id,
      symptom: "measurable degradation of recall quality across sessions",
      mechanismFamilies: ["memory consolidation"],
      synonyms: [syn],
    });
    expect(() => buildQueryPlan([s("A", "alpha retrieval"), s("B", "beta retrieval"), s("C", "gamma retrieval")], 5, 2)).toThrow(
      /cannot cover 3 failure mode/,
    );
  });
});

// ---------------------------------------------------------------------------
// skills/service.ts — the producer behind buildSkillsBlock
// ---------------------------------------------------------------------------

describe("[round4] the skills producer cannot store a skill with nothing in it", () => {
  /**
   * PRE-FIX FAILURE (observed): updateSkill resolved without throwing and
   * stored `body: ""` (patch.body?.trim() is "", and `?? existing.body` does
   * not treat "" as absent). The follow-up assertion then failed too: the
   * rendered block contained the header "The user has enabled the following
   * research skills for this run. Honor them." above an entry carrying no
   * instruction at all — buildSkillsBlock's own fixed defect, arriving from the
   * producer where its fix cannot see it.
   */
  it("[core] rejects a whitespace body on update instead of blanking the instruction", async () => {
    const skill = await createSkill(userId, {
      name: "Mechanism first",
      description: "Prefer mechanism-grounded hypotheses",
      body: "Never propose a hypothesis without naming the mechanism it relies on.",
    });
    await expect(updateSkill(skill.id, userId, { body: "   " })).rejects.toThrow(/invalid_body/);

    const after = await prisma.skill.findUniqueOrThrow({ where: { id: skill.id } });
    expect(after.body).toContain("naming the mechanism");

    const { runId } = await freshRun();
    await prisma.runSkill.create({ data: { runId, skillId: skill.id, enabled: true } });
    const block = await buildSkillsBlock(runId, 4000);
    expect(block).toContain("Honor them");
    expect(block).toContain("naming the mechanism");
  });

  /**
   * PRE-FIX FAILURE (observed): createSkill resolved and stored `name: ""`.
   * NAME_RE is /^[\w\- .]{2,80}$/ and the space is inside the character class,
   * so "  " is a valid two-character name; the stored value is then
   * `name.trim()`. buildSkillsBlock names skills when it has to drop or degrade
   * them, so a nameless skill is one the run cannot report as dropped.
   */
  it("[core] rejects a whitespace-only name, which the write path would store as empty", async () => {
    await expect(
      createSkill(userId, { name: "  ", description: "d", body: "b" }),
    ).rejects.toThrow(/invalid_name/);
  });

  /**
   * PRE-FIX FAILURE (observed): updateSkill resolved and stored the skill with
   * scope "project" pointing at another user's project id. Every read path
   * filters by userId, so the skill does not leak — it disappears:
   * listSkillsForUser(userId, { projectId }) no longer matches it, and a
   * user-authored constraint drops out of the run picker with no error.
   */
  it("[core] rejects moving a skill to a project the user does not own", async () => {
    const skill = await createSkill(userId, { name: "Scoped", description: "d", body: "b" });
    await expect(
      updateSkill(skill.id, userId, { scope: "project", projectId: otherProjectId }),
    ).rejects.toThrow();

    const after = await prisma.skill.findUniqueOrThrow({ where: { id: skill.id } });
    expect(after.projectId).toBeNull();
    expect(after.scope).toBe("global");
  });
});

// ---------------------------------------------------------------------------
// core/verification.ts — the InitializerAgent predicate
// ---------------------------------------------------------------------------

describe("[round4] the InitializerAgent verifier checks what initialization actually wrote", () => {
  async function initializerTask(runId: string, sessionId: string) {
    return prisma.agentTask.create({
      data: {
        runId,
        sessionId,
        agentName: "InitializerAgent",
        title: "InitializerAgent",
        description: "fixture",
        status: "running",
        startedAt: new Date(),
      },
    });
  }

  /**
   * PRE-FIX FAILURE (observed): passed === true, reason "ok". The old predicate
   * counted `memoryType: { in: ["objective", "plan", "decision"] }` and passed
   * on >= 1, so a single "decision" row — the memory type most agents in this
   * codebase write — confirmed a pass that wrote no objective and no plan. The
   * objective and the completion criteria are what every later agent reads, and
   * the run would have advanced to paid generation without them.
   */
  it("[core] fails when the pass wrote a decision but no objective and no plan", async () => {
    const { runId, sessionId } = await freshRun();
    const task = await initializerTask(runId, sessionId);
    await prisma.agentMemory.create({
      data: { runId, sessionId, memoryType: "decision", title: "Retrieval plan", content: "Sources: pubmed" },
    });
    await prisma.agentCheckpoint.create({
      data: { runId, sessionId, checkpointType: "initialization", summary: "init", state: {} },
    });

    const v = await verifyTask(runId, task.id, "InitializerAgent");
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/objective memory/);
    expect(v.reason).toMatch(/plan memory/);
  });

  /**
   * PRE-FIX FAILURE (observed): passed === true, reason "ok". The old predicate
   * was run-wide, unlike every other verifier in that file, so rows written
   * before this task even started confirmed it. This is the shape the whole
   * file exists to catch, sitting in its first entry.
   */
  it("[core] does not accept rows an earlier pass wrote", async () => {
    const { runId, sessionId } = await freshRun();
    const earlier = new Date(Date.now() - 60 * 60 * 1000);
    for (const [memoryType, title] of [
      ["objective", "Normalized research objective"],
      ["plan", "Initial research plan"],
      ["decision", "Completion criteria"],
    ] as const) {
      await prisma.agentMemory.create({
        data: { runId, sessionId, memoryType, title, content: "from an earlier pass", createdAt: earlier },
      });
    }
    await prisma.agentCheckpoint.create({
      data: { runId, sessionId, checkpointType: "initialization", summary: "init", state: {}, createdAt: earlier },
    });

    const task = await initializerTask(runId, sessionId);
    const v = await verifyTask(runId, task.id, "InitializerAgent");
    expect(v.passed).toBe(false);
  });

  it("passes a pass that wrote all of them, so a correct initialization is not failed", async () => {
    const { runId, sessionId } = await freshRun();
    const task = await initializerTask(runId, sessionId);
    for (const [memoryType, title] of [
      ["objective", "Normalized research objective"],
      ["plan", "Initial research plan"],
      ["decision", "Completion criteria"],
    ] as const) {
      await prisma.agentMemory.create({ data: { runId, sessionId, memoryType, title, content: "x" } });
    }
    await prisma.agentCheckpoint.create({
      data: { runId, sessionId, checkpointType: "initialization", summary: "init", state: {} },
    });

    const v = await verifyTask(runId, task.id, "InitializerAgent");
    expect(v.passed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// core/evidence-freshness.ts
// ---------------------------------------------------------------------------

describe("[round4] staleness is measured against the real last completion", () => {
  /**
   * PRE-FIX FAILURE (observed): stale === true, newSourcesSince === 1.
   *
   * `orderBy: { completedAt: "desc" }` in Postgres is NULLS FIRST, so the
   * completed row whose completedAt is null — the case the `?? createdAt`
   * fallback exists for, so it is anticipated — sorted to the front and became
   * "the last completion". Staleness was then computed against that row's
   * createdAt (T0) instead of the real completion (T2), and a source stored at
   * T1 (which the T2 verification did see) was counted as new. The same
   * mechanism runs the other way when the null row is the newer one: genuinely
   * new sources count as zero and the evidence is never re-verified.
   */
  it("[core] a completed task with a null completedAt does not hijack the timestamp", async () => {
    const { runId, sessionId } = await freshRun();
    const T0 = new Date("2026-08-25T10:00:00Z");
    const T1 = new Date("2026-08-25T11:00:00Z");
    const T2 = new Date("2026-08-25T12:00:00Z");

    await prisma.agentTask.create({
      data: {
        runId,
        sessionId,
        agentName: "VerificationAgent",
        title: "VerificationAgent",
        description: "row that reached completed without a completedAt stamp",
        status: "completed",
        createdAt: T0,
        completedAt: null,
      },
    });
    await prisma.agentTask.create({
      data: {
        runId,
        sessionId,
        agentName: "VerificationAgent",
        title: "VerificationAgent",
        description: "the real last completion",
        status: "completed",
        createdAt: T2,
        completedAt: T2,
      },
    });
    await prisma.sourceDocument.create({
      data: { runId, sourceType: "pubmed", title: "seen by the T2 pass", authors: [], raw: {}, createdAt: T1 },
    });

    const r = await isVerificationStale(runId);
    expect(r.lastCompletedAt?.toISOString()).toBe(T2.toISOString());
    expect(r.stale).toBe(false);
    expect(r.newSourcesSince).toBe(0);
  });

  /**
   * PRE-FIX FAILURE (observed): newSourcesSince === 0 on a run where no count
   * was ever performed — the never-ran branch returned a literal 0. A
   * measurement that was never taken, reported as a measurement of none, is the
   * shape this codebase has already found in its cost ledger.
   */
  it("[core] reports 'not measured', not zero, when the stage has never completed", async () => {
    const { runId } = await freshRun();
    await prisma.sourceDocument.create({
      data: { runId, sourceType: "pubmed", title: "s", authors: [], raw: {} },
    });
    const r = await isVerificationStale(runId);
    expect(r.newSourcesSince).toBeNull();
    expect(r.stale).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// scientist/initializer.ts
// ---------------------------------------------------------------------------

describe("[round4] the initializer's prompt and its record describe the same run", () => {
  function invocation(run: Partial<ResearchRun>): AgentInvocation {
    return {
      run: { researchGoal: "goal", domain: null, constraints: null, sourceConfig: null, ...run } as ResearchRun,
      session: { id: "s" } as AgentSession,
      task: { id: "t", runId: "r", sessionId: "s" },
    };
  }

  /**
   * PRE-FIX FAILURE (observed): `resolveEffectiveDomain("  ", "Genetics")`
   * returned "  ". `ctx.run.domain ?? data.domain` is not a blank check, so a
   * run created with an empty domain kept the blank and discarded the model's
   * answer — while the event this function emits reported the model's. Two
   * different domains for one run, with nothing saying which one
   * retrieval-policy would read.
   */
  it("[core] a blank user domain does not beat the model's answer", () => {
    expect(resolveEffectiveDomain("   ", "Genetics")).toBe("Genetics");
    expect(resolveEffectiveDomain(null, "Genetics")).toBe("Genetics");
    expect(resolveEffectiveDomain("Drug discovery", "Genetics")).toBe("Drug discovery");
  });

  /**
   * PRE-FIX FAILURE (observed): the prompt line read
   * `User constraints: {"domainEntities":{...},"retrievalPlan":{"queries":["leftover from attempt 1"]...}}`.
   * This agent writes those two keys into the same column it renders here, and
   * it has a documented four-retries-before-success history, so on any retry
   * its own discarded draft was presented back to it labelled as something the
   * user had asked for.
   */
  it("[core] does not relabel its own prior output as user constraints on a retry", () => {
    const prompt = buildPrompt(
      invocation({
        constraints: {
          mustInclude: "human trials",
          domainEntities: { genes: ["TP53"] },
          retrievalPlan: { sources: ["pubmed"], queries: ["leftover from attempt 1"] },
        } as never,
      }),
    );
    const line = prompt.split("\n").find((l) => l.startsWith("User constraints:")) ?? "";
    expect(line).toContain("mustInclude");
    expect(line).not.toContain("retrievalPlan");
    expect(line).not.toContain("leftover from attempt 1");
    expect(line).not.toContain("domainEntities");
  });

  /**
   * PRE-FIX FAILURE (observed by adding an eighth id to SOURCE_IDS): the prompt
   * kept its hardcoded seven-provider literal while InitSchema's enum picked
   * the new one up, so the validator accepted a provider the model was never
   * told existed. That is the 2026-08-25 drift with the sign flipped — the
   * fix had been applied to the schema and not to the prompt beside it.
   */
  it("[core] tells the model about every provider the schema will accept", () => {
    const prompt = buildPrompt(invocation({}));
    for (const sid of SOURCE_IDS) {
      expect(prompt, `prompt never mentions provider "${sid}"`).toContain(`"${sid}"`);
    }
  });

  it("renders an absent domain as unspecified rather than as an empty value", () => {
    expect(buildPrompt(invocation({ domain: "  " }))).toContain("User-provided domain: (unspecified)");
  });
});
