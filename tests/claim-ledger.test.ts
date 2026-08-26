import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db/prisma";
import { buildClaimLedger, renderClaimLedger } from "@/lib/agents/core/claim-ledger";

/**
 * Sources were only ever compared to hypotheses, never to each other. Evidence
 * rows are stored one per (claim, source), so "claim X supported by A" and
 * "claim X contradicted by B" sat in the database as unrelated facts and
 * nothing put them side by side — a report could say "3 papers support this"
 * while a fourth row disagreed.
 */

let userId: string;
let projectId: string;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("password123", 4);
  const u = await prisma.user.create({
    data: { email: `ledger-${Date.now()}@researchos.local`, passwordHash, name: "LedgerTest" },
  });
  userId = u.id;
  const p = await prisma.project.create({ data: { userId, title: "claim ledger test" } });
  projectId = p.id;
});

afterAll(async () => {
  await prisma.researchRun.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

const LONG_ABSTRACT = "x".repeat(400);

async function fixture() {
  const run = await prisma.researchRun.create({
    data: { userId, projectId, researchGoal: "ledger fixture", sourceConfig: {} },
  });
  const hyp = await prisma.hypothesis.create({
    data: {
      runId: run.id,
      title: "H",
      summary: "s",
      mechanism: "m",
      noveltyRationale: "n",
      testability: "t",
      proposedExperimentHighLevel: "p",
      createdByAgent: "GenerationAgent",
    },
  });
  return { runId: run.id, hypothesisId: hyp.id };
}

async function addSource(runId: string, title: string, opts: { abstract?: string | null; type?: any } = {}) {
  return prisma.sourceDocument.create({
    data: {
      runId,
      sourceType: opts.type ?? "openalex",
      title,
      authors: [],
      raw: {},
      abstract: opts.abstract === undefined ? LONG_ABSTRACT : opts.abstract,
    },
  });
}

async function addEvidence(
  runId: string,
  hypothesisId: string,
  claim: string,
  supportType: any,
  sourceDocumentId: string | null,
) {
  return prisma.evidence.create({
    data: { runId, hypothesisId, claim, supportType, sourceDocumentId, explanation: "e", confidence: 0.7 },
  });
}

describe("claim ledger aggregates across sources", () => {
  it("marks a claim CONTESTED when sources disagree, instead of hiding the dissent", async () => {
    const { runId, hypothesisId } = await fixture();
    const a = await addSource(runId, "Source A");
    const b = await addSource(runId, "Source B");
    const c = await addSource(runId, "Source C");
    const CLAIM = "Graph expansion improves multi-hop recall";
    await addEvidence(runId, hypothesisId, CLAIM, "supports", a.id);
    await addEvidence(runId, hypothesisId, CLAIM, "supports", b.id);
    await addEvidence(runId, hypothesisId, CLAIM, "contradicts", c.id);

    const ledger = await buildClaimLedger(runId);

    expect(ledger.entries).toHaveLength(1);
    const e = ledger.entries[0];
    expect(e.stance).toBe("CONTESTED");
    expect(e.support).toHaveLength(2);
    expect(e.contradict).toHaveLength(1);
    expect(ledger.contested).toBe(1);
  });

  it("distinguishes CORROBORATED (2+ sources) from SINGLE_SOURCE", async () => {
    const { runId, hypothesisId } = await fixture();
    const a = await addSource(runId, "A");
    const b = await addSource(runId, "B");
    await addEvidence(runId, hypothesisId, "claim two sources", "supports", a.id);
    await addEvidence(runId, hypothesisId, "claim two sources", "supports", b.id);
    await addEvidence(runId, hypothesisId, "claim one source", "supports", a.id);

    const ledger = await buildClaimLedger(runId);

    expect(ledger.entries.find((e) => e.claim.includes("two"))!.stance).toBe("CORROBORATED");
    expect(ledger.entries.find((e) => e.claim.includes("one"))!.stance).toBe("SINGLE_SOURCE");
  });

  it("groups claims that differ only in wording so the ledger aggregates rather than fragments", async () => {
    const { runId, hypothesisId } = await fixture();
    const a = await addSource(runId, "A");
    const b = await addSource(runId, "B");
    await addEvidence(runId, hypothesisId, "PPR improves recall.", "supports", a.id);
    await addEvidence(runId, hypothesisId, "ppr improves recall", "supports", b.id);

    const ledger = await buildClaimLedger(runId);

    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0].support).toHaveLength(2);
    expect(ledger.entries[0].stance).toBe("CORROBORATED");
  });

  it("counts a claim with no source as asserted, never as supported", async () => {
    const { runId, hypothesisId } = await fixture();
    await addEvidence(runId, hypothesisId, "asserted with nothing behind it", "unsupported", null);

    const ledger = await buildClaimLedger(runId);

    expect(ledger.entries[0].stance).toBe("UNSUPPORTED");
    expect(ledger.entries[0].unsupportedCount).toBe(1);
    expect(ledger.entries[0].support).toEqual([]);
    expect(ledger.entries[0].bestEvidenceClass).toBeNull();
  });

  it("flags support that rests only on unread sources", async () => {
    const { runId, hypothesisId } = await fixture();
    const titleOnly = await addSource(runId, "Title-only paper", { abstract: null });
    await addEvidence(runId, hypothesisId, "claim backed by a title", "supports", titleOnly.id);

    const ledger = await buildClaimLedger(runId);

    expect(ledger.entries[0].anyContentRead).toBe(false);
    expect(ledger.entries[0].support[0].contentRead).toBe(false);
    expect(renderClaimLedger(ledger)).toContain("[title only]");
  });

  it("never reports a repository README as better than REPO_CLAIM", async () => {
    const { runId, hypothesisId } = await fixture();
    const repo = await addSource(runId, "owner/repo", { type: "github" });
    await addEvidence(runId, hypothesisId, "the repo implements it", "supports", repo.id);

    const ledger = await buildClaimLedger(runId);
    expect(ledger.entries[0].bestEvidenceClass).toBe("REPO_CLAIM");
  });

  it("puts contested claims first, so disagreement cannot be quietly dropped", async () => {
    const { runId, hypothesisId } = await fixture();
    const a = await addSource(runId, "A");
    const b = await addSource(runId, "B");
    await addEvidence(runId, hypothesisId, "settled claim here", "supports", a.id);
    await addEvidence(runId, hypothesisId, "settled claim here", "supports", b.id);
    await addEvidence(runId, hypothesisId, "disputed claim here", "supports", a.id);
    await addEvidence(runId, hypothesisId, "disputed claim here", "contradicts", b.id);

    const rendered = renderClaimLedger(await buildClaimLedger(runId));

    expect(rendered.indexOf("disputed claim here")).toBeLessThan(rendered.indexOf("settled claim here"));
    expect(rendered).toContain("CONTRADICT");
  });

  it("treats mixed and background as unresolved, settling nothing either way", async () => {
    const { runId, hypothesisId } = await fixture();
    const a = await addSource(runId, "A");
    await addEvidence(runId, hypothesisId, "ambiguous claim", "mixed", a.id);
    await addEvidence(runId, hypothesisId, "ambiguous claim", "background", a.id);

    const ledger = await buildClaimLedger(runId);

    expect(ledger.entries[0].unresolved).toHaveLength(2);
    expect(ledger.entries[0].stance).toBe("UNSUPPORTED");
  });
});
