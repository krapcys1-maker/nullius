import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { latestTournamentOnly } from "@/lib/agents/core/ranking-tournament";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory } from "@/lib/agents/core/memory";
import { emitEvent } from "@/lib/agents/core/events";
import { retainRunOutputs } from "@/lib/research-memory/pipeline-bridge";
import {
  assessSourceCoverage,
  gateTargetFindings,
  maxEvidenceClassForSource,
  type TargetFinding,
} from "@/lib/agents/core/source-coverage";
import { repoFullNameOf } from "@/lib/sources/code-inspection";
import {
  buildClaimLedger,
  renderClaimLedger,
  inspectionDepthByRepo,
  promotedDepthFor,
} from "@/lib/agents/core/claim-ledger";
import type { AgentInvocation, AgentExecResult } from "./context";

const ReportSchema = z.object({
  title: z.string().min(8),
  executiveSummary: z.string().min(50),
  topHypothesesNarrative: z.string().min(50),
  bestHypothesis: z.object({
    id: z.string(),
    title: z.string(),
    rationale: z.string(),
  }),
  evidenceTable: z
    .array(
      z.object({
        hypothesisId: z.string(),
        claim: z.string(),
        supportType: z.string(),
        sourceTitle: z.string().optional(),
        sourceLink: z.string().optional(),
      }),
    )
    .default([]),
  contradictoryEvidence: z.array(z.string()).default([]),
  unsupportedClaims: z.array(z.string()).default([]),
  nextExperimentsHighLevel: z.array(z.string()).min(1),
  falsificationCriteria: z.array(z.string()).min(1),
  limitations: z.array(z.string()).min(1),
  openQuestions: z.array(z.string()).min(1),
  unresolvedGaps: z.array(z.string()).default([]),
  /**
   * The model's proposed verdict. Advisory only — `runMetaReview` overrides it
   * whenever source coverage is incomplete, so a coverage hole can never be
   * reported as a research conclusion regardless of what the model writes.
   */
  /**
   * Causal account of each reported candidate, not a description of it.
   *
   * `Hypothesis.mechanism` is one free-text field answering "what is this",
   * which is enough to decide whether a system exists and useless for deciding
   * whether to test it. AAMR needs to extract an atomic mechanism — the single
   * operator responsible for the effect — rather than transplant a whole
   * system, and it needs to know in advance where the mechanism should fail.
   * A candidate whose boundary conditions are unknown cannot have a cheap
   * causal contrast designed for it.
   */
  mechanismProfiles: z
    .array(
      z.object({
        hypothesisId: z.string(),
        /** The operator itself, minimal — not the surrounding system. */
        what: z.string().min(4),
        /** Ordered causal steps from input to effect. */
        how: z.array(z.string()).min(2),
        /** Why those steps would produce the effect — the causal claim. */
        whyItMayHelp: z.string().min(10),
        /** The regime where it should apply. */
        whenItApplies: z.string().min(4),
        /** Where it should degrade or backfire. Falsification starts here. */
        whenItMayHurt: z.array(z.string()).min(1),
      }),
    )
    .default([]),
  candidateVerdict: z
    .enum([
      "CANDIDATES_FOUND",
      "ZERO_QUALIFYING_CANDIDATES",
      "NO_CANDIDATES_IN_SEARCHED_SOURCES",
      "INCOMPLETE_SOURCE_COVERAGE",
      "RETRIEVAL_FAILED",
      "EVIDENCE_NOT_VERIFIED",
    ])
    .default("NO_CANDIDATES_IN_SEARCHED_SOURCES"),
  /**
   * One conclusion per thing the goal actually asked about.
   *
   * candidateVerdict is a single run-level value, so a run that found one
   * candidate reports CANDIDATES_FOUND and the coverage gate — which only
   * fires on run-level no-candidate verdicts — stands down. Any per-target
   * negatives then ride along unexamined inside unresolvedGaps prose, which
   * is exactly what happened in run cmtfahu4h. Asking for them as data is
   * what lets gateTargetFindings() apply the same rule to each one.
   */
  targetFindings: z
    .array(
      z.object({
        target: z.string().min(3),
        outcome: z.enum(["CANDIDATE_FOUND", "NO_CANDIDATE_FOUND"]),
        rationale: z.string().min(10),
      }),
    )
    .default([]),
});

export type CandidateVerdict = z.infer<typeof ReportSchema>["candidateVerdict"];

export async function runMetaReview(
  ctx: AgentInvocation,
): Promise<AgentExecResult<{ reportId: string; partial: boolean }>> {
  const partial = Boolean(ctx.partial);
  // Built once: injected into the prompt AND persisted. Validation run #3
  // computed a correct ledger (7 SINGLE_SOURCE claims with honest
  // REPO_CLAIM/PAPER_CLAIM classes), fed it to the model, then threw it away —
  // no claimLedger key in the report JSON, no section in the markdown. A
  // source-vs-source ledger that leaves no artifact cannot be audited.
  const claimLedger = await buildClaimLedger(ctx.run.id);
  const provider = ModelRouter.for("finalReport");

  const [
    run,
    topHyps,
    debates,
    rankings,
    evidence,
    sources,
    latestAssessment,
    userInstructions,
    unresolvedNotes,
  ] = await Promise.all([
    prisma.researchRun.findUniqueOrThrow({ where: { id: ctx.run.id } }),
    prisma.hypothesis.findMany({
      where: { runId: ctx.run.id, status: { not: "rejected" } },
      orderBy: { overallScore: "desc" },
      take: 8,
    }),
    prisma.debateRound.findMany({
      where: { runId: ctx.run.id },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    // Scoped to the LATEST tournament. Unscoped, a run that ranked three times
    // handed this prompt 1,1,1,2,2,2,3,3,3,4 — three superseded tournaments
    // spliced into one ordered list, with one hypothesis appearing at four
    // different ranks in the same ten lines.
    // Fetched newest-first and narrowed to the latest tournament below, not
    // ordered by rank here. Ranked unscoped, a run that ranked three times
    // handed this prompt 1,1,1,2,2,2,3,3,3,4 — three superseded tournaments
    // spliced into one ordered list, with one hypothesis appearing at four
    // different ranks in the same ten lines.
    prisma.ranking.findMany({
      where: { runId: ctx.run.id },
      orderBy: { createdAt: "desc" },
    }),
    prisma.evidence.findMany({
      where: { runId: ctx.run.id },
      orderBy: { createdAt: "desc" },
      take: 40,
      include: { source: true },
    }),
    prisma.sourceDocument.findMany({
      where: { runId: ctx.run.id },
      orderBy: { createdAt: "desc" },
      take: 40,
    }),
    prisma.completionAssessment.findFirst({
      where: { runId: ctx.run.id },
      orderBy: { createdAt: "desc" },
    }),
    prisma.agentMemory.findMany({
      where: { runId: ctx.run.id, memoryType: "user_instruction" },
      orderBy: { createdAt: "desc" },
      take: 8,
    }),
    prisma.agentMemory.findMany({
      where: { runId: ctx.run.id, memoryType: { in: ["blocker", "finding"] } },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
  ]);

  const promptCoverage = await assessSourceCoverage(run);

  const userPrompt = [
    `Research goal: ${run.researchGoal}`,
    `Normalized goal: ${run.normalizedGoal ?? "(not normalized)"}`,
    `Domain: ${run.domain ?? "unspecified"}`,
    partial ? `Note: PARTIAL report — the run stopped early (${ctx.limitReason ?? "unknown"}). Be explicit.` : "",
    "",
    "Top hypotheses (with current scores):",
    topHyps
      .map(
        (h, i) =>
          `${i + 1}. id=${h.id} score=${h.overallScore.toFixed(2)} status=${h.status} risk=${h.riskLevel}\n   title: ${h.title}\n   summary: ${h.summary.slice(0, 320)}\n   mechanism: ${h.mechanism.slice(0, 320)}\n   testability: ${h.testability.slice(0, 240)}`,
      )
      .join("\n"),
    "",
    "Rankings (Elo):",
    latestTournamentOnly(rankings)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, 10)
      .map((r) => `  rank=${r.rank} hypId=${r.hypothesisId} elo=${r.eloScore.toFixed(0)}`)
      .join("\n"),
    "",
    "Recent debate rounds (high-level):",
    debates.slice(0, 6).map((d) => `  ${d.hypothesisAId.slice(0, 6)} vs ${d.hypothesisBId.slice(0, 6)} → winner=${d.winnerHypothesisId?.slice(0, 6) ?? "tie"}: ${d.verdict.slice(0, 180)}`).join("\n"),
    "",
    "Evidence rows:",
    evidence
      .slice(0, 20)
      .map(
        (e) =>
          `  - hypId=${e.hypothesisId.slice(0, 6)} support=${e.supportType} src=${e.source?.title?.slice(0, 80) ?? "(none)"}${e.source?.doi ? ` doi:${e.source.doi}` : ""}${e.source?.pmid ? ` pmid:${e.source.pmid}` : ""}\n    claim: ${e.claim.slice(0, 220)}`,
      )
      .join("\n"),
    "",
    userInstructions.length
      ? "Recent user follow-up instructions (honor these):\n" +
        userInstructions.map((m) => `  - ${m.title}: ${m.content.slice(0, 240)}`).join("\n")
      : "",
    "",
    "Sources used (with identifiers; cite by number S1..Sn in the report):",
    sources
      .slice(0, 25)
      .map(
        (s, i) =>
          `  [S${i + 1}] (${s.sourceType}) ${s.title}${s.year ? ` (${s.year})` : ""}${
            s.doi ? ` doi:${s.doi}` : ""
          }${s.pmid ? ` pmid:${s.pmid}` : ""}${s.url ? ` ${s.url}` : ""}`,
      )
      .join("\n"),
    "",
    // What the corpus jointly says about each claim, including disagreement
    // between sources. Evidence rows alone are per-source and could not express
    // "two sources measure this, one shows a regression".
    renderClaimLedger(claimLedger),
    "",
    "Source coverage (authoritative — this is where we actually looked):",
    promptCoverage.coverage.length === 0
      ? "  (no provider coverage recorded)"
      : promptCoverage.coverage
          .map(
            (c) =>
              `  - ${c.provider}: required=${c.required} enabled=${c.enabled} attempted=${c.attempted} completed=${c.completed} failed=${c.failed}${c.failureReason ? ` (${c.failureReason.slice(0, 100)})` : ""} docs=${c.documentsFound} verifiedArtifacts=${c.verifiedArtifacts}`,
          )
          .join("\n"),
    promptCoverage.requiredClasses.length > 0
      ? `Required evidence class(es) for this request: ${promptCoverage.requiredClasses.join(", ")}`
      : "No specific evidence class was required for this request.",
    promptCoverage.complete
      ? "Coverage status: COMPLETE — every required source was searched."
      : `Coverage status: INCOMPLETE — ${promptCoverage.gapSummary}. You MUST NOT claim ZERO_QUALIFYING_CANDIDATES.`,
    "",
    latestAssessment
      ? `Latest completion assessment: complete=${latestAssessment.isComplete} confidence=${latestAssessment.confidenceScore.toFixed(2)} rationale=${latestAssessment.rationale.slice(0, 240)}`
      : "(no completion assessment)",
    "",
    unresolvedNotes.length
      ? "Outstanding blockers / findings:\n" + unresolvedNotes.map((m) => `  - ${m.title}: ${m.content.slice(0, 200)}`).join("\n")
      : "",
    "",
    "Schema for JSON output:",
    `{
  "title": "report title",
  "executiveSummary": "2-3 paragraph summary",
  "topHypothesesNarrative": "prose discussion of top hypotheses",
  "bestHypothesis": { "id": "...", "title": "...", "rationale": "..." },
  "evidenceTable": [
    { "hypothesisId": "...", "claim": "...", "supportType": "...", "sourceTitle": "...", "sourceLink": "..." }
  ],
  "contradictoryEvidence": ["..."],
  "unsupportedClaims": ["..."],
  "nextExperimentsHighLevel": ["high-level direction 1", "..."],
  "falsificationCriteria": ["how each top hypothesis could be falsified, conceptually"],
  "limitations": ["..."],
  "openQuestions": ["..."],
  "unresolvedGaps": ["..."],
  "mechanismProfiles": [
    {
      "hypothesisId": "...",
      "what": "the single operator, minimal — not the surrounding system",
      "how": ["step 1", "step 2", "step 3"],
      "whyItMayHelp": "why those steps produce the effect",
      "whenItApplies": "the regime where it should work",
      "whenItMayHurt": ["where it should degrade or backfire"]
    }
  ],
  "candidateVerdict": "CANDIDATES_FOUND | NO_CANDIDATES_IN_SEARCHED_SOURCES | ZERO_QUALIFYING_CANDIDATES | INCOMPLETE_SOURCE_COVERAGE | RETRIEVAL_FAILED | EVIDENCE_NOT_VERIFIED",
  "targetFindings": [
    { "target": "the specific thing asked about", "outcome": "CANDIDATE_FOUND | NO_CANDIDATE_FOUND", "rationale": "..." }
  ]
}`,
    "",
    "Return ONLY the JSON object.",
  ]
    .filter(Boolean)
    .join("\n");

  const { data } = await runAgentJson({
    provider,
    schema: ReportSchema,
    systemPrompt: META_SYSTEM,
    userPrompt,
    // Pilot v0's single (partial/improvised) call used 4716/5500 = 86% —
    // already tight for a short fallback report; a real, complete 19-section
    // report has more content to write. Raised as a precaution pending real
    // observed usage on a non-partial report. See docs/postmortems/2026-08-24-pilot-v0-remediation.md.
    maxTokens: 11000,
    temperature: 0.25,
    signal: ctx.signal,
    runId: ctx.run.id,
    ctx: { runId: ctx.run.id, sessionId: ctx.session.id, taskId: ctx.task.id, agentName: "MetaReviewAgent" },
  });

  // Hard verdict gate. The model may propose a verdict, but a claim of
  // "no qualifying candidates" asserts something about the world that is only
  // supportable if we actually looked. When a required provider was never
  // searched (or failed), the honest verdict is about *our coverage*, not
  // about the candidates — so the gate overrides the model here rather than
  // trusting prose. See docs/postmortems/2026-08-25-incomplete-source-coverage.md.
  const coverage = await assessSourceCoverage(run);
  const proposedVerdict = data.candidateVerdict;
  const NO_CANDIDATE_VERDICTS = new Set(["ZERO_QUALIFYING_CANDIDATES", "NO_CANDIDATES_IN_SEARCHED_SOURCES"]);
  const verdictOverridden = !coverage.complete && NO_CANDIDATE_VERDICTS.has(proposedVerdict);
  const finalVerdict = verdictOverridden
    ? coverage.verdict === "RETRIEVAL_FAILED"
      ? "RETRIEVAL_FAILED"
      : "INCOMPLETE_SOURCE_COVERAGE"
    : proposedVerdict;

  // The same coverage rule, applied per target. The run-level gate above
  // cannot reach these: it only fires on a run-level no-candidate verdict,
  // and a run holding one candidate does not have one.
  // `?? []` because the schema default only applies to parsed model output;
  // anything constructing this data by hand (tests, a replayed report, an
  // older persisted payload) can legitimately omit the field.
  const targetFindings = gateTargetFindings(data.targetFindings ?? [], coverage);

  // The gate is only as good as the data it is given, and `targetFindings`
  // defaults to []. Nothing requires the model to fill it, or to fill it with
  // as many entries as the goal names targets — so a report that simply omits
  // it is gated on nothing at all, and its per-target negatives ride along in
  // `unresolvedGaps` prose exactly as they did in run cmtfahu4h, which is the
  // run this whole mechanism was built for. An empty list plus incomplete
  // coverage is the reproduction, not an edge case.
  //
  // The caveat is attached to the rendered gaps rather than suppressing them:
  // the gaps themselves are real and worth reading, and deleting them would
  // trade one silent distortion for another. What is not supportable is
  // reading them as conclusions about the world.
  const gapsUngated = !coverage.complete && targetFindings.length === 0 && data.unresolvedGaps.length > 0;
  if (gapsUngated) {
    await emitEvent({
      runId: run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "MetaReviewAgent",
      eventType: "warning",
      title: "Unresolved gaps rendered without per-target coverage gating",
      message:
        `Source coverage is incomplete (${coverage.gapSummary}) and the report returned no targetFindings, ` +
        `so the ${data.unresolvedGaps.length} unresolved gap(s) could not be checked against coverage. Any ` +
        `"no candidate for X" statement among them is INCONCLUSIVE_COVERAGE, not a negative result.`,
      payload: { gapSummary: coverage.gapSummary, unresolvedGaps: data.unresolvedGaps },
    });
  }

  const gatedTargets = targetFindings.filter((t) => t.gatedFrom);
  if (gatedTargets.length > 0) {
    await emitEvent({
      runId: run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "MetaReviewAgent",
      eventType: "info",
      title: `${gatedTargets.length} per-target negative(s) downgraded to inconclusive`,
      message:
        `Source coverage is incomplete (${coverage.gapSummary}), so "no candidate found" could not be ` +
        `supported for: ${gatedTargets.map((t) => t.target).join("; ")}.`,
      payload: { gatedTargets, gapSummary: coverage.gapSummary },
    });
  }

  if (verdictOverridden) {
    await emitEvent({
      runId: run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "MetaReviewAgent",
      eventType: "info",
      title: `Verdict overridden: ${proposedVerdict} → ${finalVerdict}`,
      message: `MetaReview proposed "${proposedVerdict}", but source coverage is incomplete: ${coverage.gapSummary}. A no-candidates verdict requires that every required source was actually searched.`,
      payload: {
        proposedVerdict,
        finalVerdict,
        missingProviders: coverage.missingProviders,
        failedProviders: coverage.failedProviders,
        requiredClasses: coverage.requiredClasses,
      },
    });
  }

  const md = renderMarkdown({
    claimLedger,
    run,
    data,
    sources,
    partial,
    limitReason: ctx.limitReason,
    coverage,
    finalVerdict,
    verdictOverridden,
    proposedVerdict,
    targetFindings,
    gapsUngated,
  });

  const report = await prisma.finalReport.create({
    data: {
      runId: run.id,
      title: data.title.slice(0, 280),
      executiveSummary: data.executiveSummary.slice(0, 4000),
      markdown: md,
      json: {
        ...data,
        candidateVerdict: finalVerdict,
        // The gated list, never the model's raw one — persisting what it
        // proposed would put ungated negatives back into the record.
        targetFindings,
        verdictOverride: verdictOverridden ? { proposedVerdict, reason: coverage.gapSummary } : null,
        sourceCoverage: coverage,
        claimLedger,
      } as any,
      completionCriteriaPassed: !partial && (latestAssessment?.isComplete ?? false),
      completionConfidence: latestAssessment?.confidenceScore ?? (partial ? 0.4 : 0.6),
      unresolvedGaps: data.unresolvedGaps as any,
    },
  });

  // Promote the chosen best hypothesis to status=selected.
  const selectedId = topHyps.find((h) => h.id === data.bestHypothesis.id)?.id ?? topHyps[0]?.id;
  if (selectedId) {
    await prisma.hypothesis.update({
      where: { id: selectedId },
      data: { status: "selected" },
    });
  }

  await writeMemory({
    runId: run.id,
    sessionId: ctx.session.id,
    memoryType: "final_summary",
    title: partial ? "Partial final report" : "Final report",
    content: data.executiveSummary,
    payload: { reportId: report.id },
    importanceScore: 1.0,
  });
  await emitEvent({
    runId: run.id,
    sessionId: ctx.session.id,
    taskId: ctx.task.id,
    agentName: "MetaReviewAgent",
    eventType: "final_report_ready",
    title: partial ? "Partial final report ready" : "Final report ready",
    message: data.title,
    payload: { reportId: report.id, partial },
  });

  // Research memory retain — no-op when disabled. Runs even for a partial
  // report: whatever real hypotheses/evidence/open-questions exist by this
  // point are still genuine, write-gate-eligible outputs.
  const inspectionDepths = await inspectionDepthByRepo(run.id);
  const retention = await retainRunOutputs({
    runId: run.id,
    researchGoal: run.researchGoal,
    reportSummary: data.executiveSummary,
    topHypotheses: topHyps.map((h) => ({
      id: h.id,
      status: h.status,
      title: h.title,
      summary: h.summary,
      mechanism: h.mechanism,
    })),
    // The evidence class travels with the row. Without it, buildRunOutputRecords
    // falls back to REPO_CLAIM/PAPER_CLAIM/HYPOTHESIS for every record, so
    // `isVerifiedClass` is never true — and after the write gate was tightened
    // to require a verifying class for NEGATIVE_EVIDENCE, that made BOTH
    // NEGATIVE_EVIDENCE and VERIFIED_EVIDENCE unreachable. The memory bank's
    // "PRIOR VERIFIED RESEARCH MEMORY" heading was permanently empty for
    // anything this pipeline writes, and its negative-results heading likewise.
    //
    // The class needs no schema column: it is exactly what claim-ledger.ts
    // already derives per evidence row from the source plus how deeply this run
    // inspected that source's repository. Deriving it here uses the same two
    // inputs meta-review has already loaded.
    evidence: evidence.map((e) => ({
      hypothesisId: e.hypothesisId,
      supportType: e.supportType,
      claim: e.claim,
      source: e.source ? { title: e.source.title, doi: e.source.doi, pmid: e.source.pmid, url: e.source.url } : null,
      epistemicClass: e.source
        ? maxEvidenceClassForSource(
            e.source,
            (() => {
              const repo = e.source.sourceType === "github" ? repoFullNameOf(e.source.url, e.source.title) : null;
              // Same per-claim rule the ledger applies: an inspection promotes
              // only the claims whose text names something it actually
              // matched. Without it, retained memory records inherit the same
              // repository-wide inflation the ledger was fixed for.
              return promotedDepthFor(repo ? inspectionDepths.get(repo) : undefined, e.claim);
            })(),
          )
        : undefined,
    })),
    openQuestions: data.openQuestions,
  });
  if (retention.attempted > 0) {
    await emitEvent({
      runId: run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "MetaReviewAgent",
      eventType: "info",
      title: "Research memory retention",
      message: `Retained ${retention.retained}/${retention.attempted} eligible records.`,
    });
  }

  return {
    output: { reportId: report.id, partial },
    summary: `Generated ${partial ? "partial" : "final"} report: ${data.title}`,
  };
}

const META_SYSTEM = `You are the ResearchOS MetaReviewAgent. You synthesize the entire research run into a
publication-quality final report focused on high-level research planning.

Strict rules:
- Each top hypothesis must include a mechanism, falsification criteria, and a high-level next step.
- Always include references with DOI/PMID/URL.
- Always include limitations, open questions, and unresolved gaps.
- Always cite supporting sources by their S-number; refer to identifiers (DOI, PMID) where available.
- If the run was a partial report, say so plainly in the executive summary.
- Honor any "Recent user follow-up instructions" provided in the prompt.

Evidence-class discipline (strict):
- A repository existing, or its README describing what it does, is the repository's own
  claim about itself: REPO_CLAIM. It is NOT CODE_VERIFIED.
- CODE_VERIFIED requires that the code itself was actually read and tied to the mechanism.
- EXTERNAL_MEASURED requires a real measured result (benchmark/ablation), not an architectural description.
- Popularity signals (stars, forks, downloads) are NOT evidence that a mechanism works. Never cite them as support.
- Report each candidate at the class its evidence actually supports. Never inflate.

Verdict discipline (candidateVerdict):
- CANDIDATES_FOUND — at least one candidate meets the request's bar.
- NO_CANDIDATES_IN_SEARCHED_SOURCES — nothing qualified in the sources actually searched.
- ZERO_QUALIFYING_CANDIDATES — a strong claim that nothing qualifies anywhere. Only use it when
  every required source was genuinely searched.
- INCOMPLETE_SOURCE_COVERAGE — a required source was never searched or was skipped.
- RETRIEVAL_FAILED — a required source errored (rate limit, auth, network).
- EVIDENCE_NOT_VERIFIED — candidates exist but their evidence was not verified to the required class.
Never claim absence of evidence of a class you did not search for. The "Source coverage" block in
the prompt tells you exactly which providers ran; respect it.

Per-target findings (targetFindings):
- One entry per distinct thing the goal asks about — each failure mode, each sub-question. If the
  goal names three, return three entries, even when the answer is the same for all of them.
- outcome is CANDIDATE_FOUND or NO_CANDIDATE_FOUND for that target alone. Judge each target on its
  own evidence; a candidate for one target says nothing about the others.
- Do NOT put "no candidate for X" statements in unresolvedGaps. That list is for gaps in the work
  itself. A conclusion about a target belongs here, where coverage can be checked against it —
  a negative you assert here is downgraded automatically to INCONCLUSIVE_COVERAGE if the sources
  that would have decided it never ran.

Mechanism discipline (mechanismProfiles):
- Produce one profile per candidate you actually report. Skip it when the verdict is a
  no-candidates or coverage verdict — there is nothing to profile.
- "what" is the ATOMIC operator, not the system containing it. "Personalized PageRank over a
  document graph" — not "the BRIDGE system".
- "how" is the causal chain in order, each step a concrete transformation.
- "whyItMayHelp" must be a causal claim, not a restatement of what it does.
- "whenItMayHurt" is required and must be specific. A mechanism with no stated failure regime has
  not been understood, and no cheap falsifying test can be designed for it.

Claim ledger discipline:
- The ledger states what the corpus JOINTLY says about each claim. Use it rather than counting
  sources yourself.
- A CONTESTED claim has sources disagreeing. Report the disagreement explicitly — never present a
  contested claim as settled by citing only its supporting side.
- SINGLE_SOURCE means exactly one source supports it. Say so; one source is not a consensus.
- "[title only]" next to a source means its text was never retrieved. It cannot corroborate anything.

Return strict JSON.`;

function renderMarkdown({
  run,
  data,
  sources,
  partial,
  limitReason,
  coverage,
  finalVerdict,
  verdictOverridden,
  proposedVerdict,
  claimLedger,
  targetFindings,
  gapsUngated,
}: {
  run: any;
  data: z.infer<typeof ReportSchema>;
  sources: any[];
  partial: boolean;
  limitReason?: string;
  coverage: Awaited<ReturnType<typeof assessSourceCoverage>>;
  finalVerdict: string;
  verdictOverridden: boolean;
  proposedVerdict: string;
  claimLedger: Awaited<ReturnType<typeof buildClaimLedger>>;
  targetFindings: TargetFinding[];
  /** Coverage is incomplete and no per-target findings existed to gate. */
  gapsUngated: boolean;
}): string {
  const lines: string[] = [];
  lines.push(`# ${data.title}`);
  lines.push("");
  lines.push(`> _ResearchOS final report — generated ${new Date().toISOString()}_`);
  if (partial) {
    lines.push(
      `>\n> **This is a partial report.** The run stopped before full completion${
        limitReason ? ` (\`${limitReason}\`)` : ""
      }. Unresolved work is listed in the **Limitations** and **Open Questions** sections.`,
    );
  }
  lines.push("");

  lines.push("## Verdict");
  lines.push(`- **Outcome:** \`${finalVerdict}\``);
  if (verdictOverridden) {
    lines.push(
      `- ⚠️ **Overridden by the source-coverage gate.** The model proposed \`${proposedVerdict}\`, which asserts that no qualifying candidate exists. That claim is only supportable once every required source has actually been searched — and it had not been. Gap: ${coverage.gapSummary}.`,
    );
  }
  if (coverage.requiredClasses.length > 0) {
    lines.push(`- Required evidence class(es): ${coverage.requiredClasses.map((c) => `\`${c}\``).join(", ")}`);
  }
  lines.push("");

  // Per target, because the single Outcome above cannot carry three different
  // answers — and when it carried one positive, two unexamined negatives used
  // to travel with it as prose.
  if (targetFindings.length > 0) {
    lines.push("## Findings by target");
    lines.push("");
    lines.push("| Target | Outcome | Notes |");
    lines.push("|---|---|---|");
    for (const t of targetFindings) {
      const clip = (s: string) => s.replace(/\|/g, "\\|").slice(0, 160);
      const note = t.gatedFrom
        ? `Reported as \`${t.gatedFrom}\`; downgraded because ${clip(t.gatedReason ?? "source coverage was incomplete")}`
        : clip(t.rationale);
      lines.push(`| ${clip(t.target)} | \`${t.outcome}\` | ${note} |`);
    }
    lines.push("");
    if (targetFindings.some((t) => t.gatedFrom)) {
      lines.push(
        "> `INCONCLUSIVE_COVERAGE` is not a negative result. It means the sources that would have " +
          "decided this target were never successfully searched, so nothing was established about it " +
          "either way.",
      );
      lines.push("");
    }
  }

  // The source-vs-source ledger is a durable artifact, not just prompt input.
  // Contested claims lead, because a claim the sources disagree about is the
  // one a reader most needs to see before treating anything as settled.
  if (claimLedger.entries.length > 0) {
    lines.push("## Claim ledger");
    lines.push("");
    lines.push("| Claim | Stance | Supporting | Contradicting | Best evidence class |");
    lines.push("|---|---|---|---|---|");
    for (const c of claimLedger.entries.slice(0, 25)) {
      // `"\\|"`, not `"\|"`. In a JS string literal "\|" collapses to "|", so
      // this replaced every pipe with itself and escaped nothing: one claim
      // containing a pipe shifted every cell in the row after it, silently
      // misattributing stance, source counts and evidence class. Its siblings
      // (the targetFindings clip above, escapeMd below) had it right.
      const clip = (t: string) => t.replace(/\|/g, "\\|").slice(0, 110);
      lines.push(
        `| ${clip(c.claim)} | \`${c.stance}\` | ${c.support.length} | ${c.contradict.length} | \`${c.bestEvidenceClass}\` |`,
      );
    }
    lines.push("");
  }

  lines.push("## Source coverage");
  if (coverage.coverage.length === 0) {
    lines.push("_No provider coverage was recorded for this run._");
  } else {
    lines.push("| Provider | Required | Enabled | Attempted | Completed | Failed | Docs | Verified artifacts |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const c of coverage.coverage) {
      lines.push(
        `| \`${c.provider}\` | ${c.required ? "yes" : "no"} | ${c.enabled ? "yes" : "no"} | ${c.attempted ? "yes" : "no"} | ${c.completed ? "yes" : "**no**"} | ${c.failed ? `**yes** (${escapeMd(c.failureReason ?? "unknown")})` : "no"} | ${c.documentsFound} | ${c.verifiedArtifacts} |`,
      );
    }
  }
  lines.push("");
  lines.push("## Executive summary");
  lines.push(data.executiveSummary);
  lines.push("");
  lines.push("## Research goal");
  lines.push(run.researchGoal);
  if (run.normalizedGoal) {
    lines.push("");
    lines.push("**Normalized goal:** " + run.normalizedGoal);
  }
  lines.push("");
  lines.push("## Completion status");
  lines.push(
    `- Run status: \`${run.status}\``,
  );
  if (run.completionConfidence != null) {
    lines.push(`- Completion confidence: ${(run.completionConfidence * 100).toFixed(0)}%`);
  }
  lines.push("");
  lines.push("## Top hypotheses");
  lines.push(data.topHypothesesNarrative);
  lines.push("");
  lines.push("### Best hypothesis");
  lines.push(`- **${data.bestHypothesis.title}** (id: \`${data.bestHypothesis.id}\`)`);
  lines.push(`- Rationale: ${data.bestHypothesis.rationale}`);
  lines.push("");

  if (data.mechanismProfiles.length) {
    lines.push("## Mechanism profiles");
    lines.push(
      "_The atomic operator behind each candidate, and where it should fail. This is what a tester needs to design a cheap causal contrast — a mechanism with no stated failure regime cannot be falsified cheaply._",
    );
    lines.push("");
    for (const m of data.mechanismProfiles) {
      lines.push(`### \`${m.hypothesisId.slice(0, 8)}\` — ${escapeMd(m.what)}`);
      lines.push("");
      lines.push("**How:**");
      m.how.forEach((step, i) => lines.push(`${i + 1}. ${escapeMd(step)}`));
      lines.push("");
      lines.push(`**Why it may help:** ${escapeMd(m.whyItMayHelp)}`);
      lines.push(`**When it applies:** ${escapeMd(m.whenItApplies)}`);
      lines.push("**When it may hurt:**");
      for (const w of m.whenItMayHurt) lines.push(`- ${escapeMd(w)}`);
      lines.push("");
    }
  }

  if (data.evidenceTable.length) {
    lines.push("## Evidence table");
    lines.push("| Hypothesis | Support | Claim | Source |");
    lines.push("|---|---|---|---|");
    for (const row of data.evidenceTable.slice(0, 40)) {
      lines.push(
        `| \`${row.hypothesisId.slice(0, 8)}\` | ${row.supportType} | ${escapeMd(row.claim)} | ${
          row.sourceLink ? `[${escapeMd(row.sourceTitle ?? "source")}](${row.sourceLink})` : escapeMd(row.sourceTitle ?? "—")
        } |`,
      );
    }
    lines.push("");
  }

  if (data.contradictoryEvidence.length) {
    lines.push("## Contradictory evidence");
    for (const c of data.contradictoryEvidence) lines.push(`- ${c}`);
    lines.push("");
  }
  if (data.unsupportedClaims.length) {
    lines.push("## Unsupported claims");
    for (const c of data.unsupportedClaims) lines.push(`- ${c}`);
    lines.push("");
  }

  lines.push("## High-level next experiments");
  for (const n of data.nextExperimentsHighLevel) lines.push(`- ${n}`);
  lines.push("");

  lines.push("## Falsification criteria");
  for (const f of data.falsificationCriteria) lines.push(`- ${f}`);
  lines.push("");

  lines.push("## Limitations");
  for (const l of data.limitations) lines.push(`- ${l}`);
  lines.push("");

  lines.push("## Open questions");
  for (const q of data.openQuestions) lines.push(`- ${q}`);
  lines.push("");

  if (data.unresolvedGaps.length) {
    lines.push("## Unresolved gaps");
    // Run cmtfahu4h asserted "No candidate for assistant-turn representation
    // loss (A) with required evidence" here, in prose, while every one of its
    // 39 GitHub searches had returned HTTP 401. targetFindings exists so that
    // per-target claim can be gated as data — but it defaults to [], and when
    // it is empty nothing gates anything and this list renders verbatim. The
    // caveat is the gate's verdict for the one case the gate cannot reach.
    if (gapsUngated) {
      lines.push(
        `> ⚠️ **\`INCONCLUSIVE_COVERAGE\`.** This report returned no per-target findings, and source ` +
          `coverage is incomplete (${escapeMd(coverage.gapSummary)}). Any statement below that reads as ` +
          `"nothing exists for X" is a statement about this run's coverage, not about the world — the ` +
          `sources that would have decided it were never successfully searched.`,
      );
      lines.push("");
    }
    for (const g of data.unresolvedGaps) lines.push(`- ${g}`);
    lines.push("");
  }

  lines.push("## References");
  if (sources.length === 0) {
    lines.push("_No external sources were retrieved during this run._");
  } else {
    sources.forEach((s, i) => {
      const idx = i + 1;
      const author = Array.isArray(s.authors) && s.authors.length > 0 ? `${s.authors.slice(0, 3).join(", ")}${s.authors.length > 3 ? " et al." : ""}` : "";
      const yearStr = s.year ? `(${s.year}) ` : "";
      const id = s.doi ? `doi:${s.doi}` : s.pmid ? `PMID:${s.pmid}` : "";
      const linkPart = s.url ? `<${s.url}>` : id ? `<https://doi.org/${s.doi ?? ""}>` : "";
      lines.push(`S${idx}. ${author ? `${author}. ` : ""}${yearStr}${escapeMd(s.title)}. ${id} ${linkPart}`.trim());
    });
  }
  lines.push("");
  return lines.join("\n");
}

function escapeMd(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}
