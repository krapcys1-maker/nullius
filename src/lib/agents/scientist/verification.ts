import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory } from "@/lib/agents/core/memory";
import { emitEvent } from "@/lib/agents/core/events";
import { hasReadableContent, readRequiredEvidenceClasses } from "@/lib/agents/core/source-coverage";
import { inspectRepository, describeInspection, type CodeInspectionResult } from "@/lib/sources/code-inspection";
import { deriveMechanismTerms } from "@/lib/agents/core/mechanism-terms";
import { extractTopicTerms } from "./relevance-gate";
import type { AgentInvocation, AgentExecResult } from "./context";

/** Bounds GitHub API usage per verification pass. */
const MAX_REPOS_INSPECTED = 3;

/**
 * Extracts "owner/name" from a GitHub URL, falling back to the stored title.
 *
 * Exported because the claim ledger has to resolve a SourceDocument back to
 * the repository an inspection reported on, and both sides must agree on that
 * mapping or an inspection silently fails to reach the claim it supports.
 */
export function repoFullName(url: string | null | undefined, title: string): string | null {
  const fromUrl = url?.match(/github\.com\/([^/]+\/[^/#?]+)/)?.[1];
  if (fromUrl) return fromUrl.replace(/\.git$/, "");
  return /^[\w.-]+\/[\w.-]+$/.test(title) ? title : null;
}

const EvidenceSchema = z.object({
  perHypothesis: z.array(
    z.object({
      hypothesisId: z.string(),
      claims: z.array(
        z.object({
          claim: z.string().min(8),
          supportType: z.enum(["supports", "contradicts", "mixed", "background", "unsupported"]),
          sourceIndex: z.number().int().nullable(),
          quote: z.string().nullable(),
          explanation: z.string().min(8),
          confidence: z.number().min(0).max(1),
        }),
      ),
    }),
  ),
});

export async function runVerification(
  ctx: AgentInvocation,
): Promise<
  AgentExecResult<{
    evidenceCreated: number;
    contradictions: number;
    unsupported: number;
    /** Claims the evidence guard demoted for citing a source with no retrieved content. */
    downgradedClaims: number;
    /**
     * Per-repository code inspection outcomes. `CODE_NOT_VERIFIED` means we
     * looked and did not find it — never that no implementation exists.
     */
    codeInspections: {
      repo: string;
      outcome: string;
      depth: string;
      matches: { file: string; line: number; symbol: string | null }[];
      failureReason?: string;
    }[];
  }>
> {
  const hyps = await prisma.hypothesis.findMany({
    where: { runId: ctx.run.id, status: { in: ["clustered", "generated", "evolved", "selected", "debated"] } },
    orderBy: { overallScore: "desc" },
    take: 15,
  });
  if (hyps.length === 0) {
    return { output: { evidenceCreated: 0, contradictions: 0, unsupported: 0, downgradedClaims: 0, codeInspections: [] }, summary: "No hypotheses to verify." };
  }
  const sources = await prisma.sourceDocument.findMany({
    where: { runId: ctx.run.id },
    take: 30,
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      title: true,
      abstract: true,
      year: true,
      doi: true,
      pmid: true,
      sourceType: true,
      // Needed to resolve "owner/name" for code inspection.
      url: true,
    },
  });

  if (sources.length === 0) {
    return {
      output: { evidenceCreated: 0, contradictions: 0, unsupported: 0, downgradedClaims: 0, codeInspections: [] },
      summary: "No sources available to verify against.",
      recommendations: [
        {
          kind: "phase",
          target: "literature_retrieval",
          rationale: "Verification needs source documents to compare against; corpus is empty.",
          fromAgent: "VerificationAgent",
          // Without queries this recommendation would re-run the opening plan
          // that already returned nothing. The goal's own vocabulary is the
          // best available starting point when there is no corpus to learn from.
          queries: extractTopicTerms(ctx.run.normalizedGoal ?? ctx.run.researchGoal, 4),
        },
      ],
    };
  }

  const provider = ModelRouter.for("claimVerification");
  const userPrompt = [
    `Goal: ${ctx.run.normalizedGoal ?? ctx.run.researchGoal}`,
    "",
    "Hypotheses:",
    hyps
      .map(
        (h) =>
          `id=${h.id}\n  title: ${h.title}\n  summary: ${h.summary.slice(0, 360)}\n  mechanism: ${h.mechanism.slice(0, 360)}`,
      )
      .join("\n"),
    "",
    `Source corpus (use sourceIndex starting at 0):`,
    sources
      .map((s, i) =>
        hasReadableContent(s)
          ? `[${i}] (${s.sourceType}) ${s.title}\n  ${(s.abstract ?? "").slice(0, 700)}`
          : // Absence of content must look different from brevity. Rendering a
            // null abstract as "" made a title-only record indistinguishable
            // from one whose text we actually hold, which is how a paper got
            // cited as measured evidence on the strength of its title alone.
            `[${i}] (${s.sourceType}) ${s.title}\n  [NO CONTENT RETRIEVED — title only. Its text was never fetched, so nothing in it can support or contradict a claim.]`,
      )
      .join("\n"),
    "",
    "For each hypothesis, identify 2-4 major claims it depends on. For each claim, find supporting,",
    "contradicting, mixed, or unsupported evidence from the source corpus, citing sourceIndex (or null if",
    "no source). Use short, exact-ish quotes when supportType is supports/contradicts/mixed.",
    "",
    "A source marked [NO CONTENT RETRIEVED] may only ever be cited as \"background\" — you are seeing its",
    "title, not its findings. Never infer what a work measured, concluded, or implemented from its title.",
    "",
    "Schema:",
    `{
  "perHypothesis": [
    {
      "hypothesisId": "...",
      "claims": [
        {
          "claim": "claim text",
          "supportType": "supports" | "contradicts" | "mixed" | "background" | "unsupported",
          "sourceIndex": number | null,
          "quote": "short quote" | null,
          "explanation": "why this support type",
          "confidence": 0-1
        }
      ]
    }
  ]
}`,
    "Return ONLY the JSON object.",
  ].join("\n");

  const { data } = await runAgentJson({
    provider,
    schema: EvidenceSchema,
    systemPrompt:
      "You are the ResearchOS VerificationAgent. Cross-check each claim against the corpus and produce labeled evidence rows.",
    userPrompt,
    // Not yet exercised by a real run — output scales with claim count
    // (potentially larger than GenerationAgent's fixed 3-8 hypotheses), so
    // given the same reasoning-overhead risk, applying more headroom than
    // GenerationAgent's calibrated 8000 as a precaution pending real
    // observed usage. See docs/postmortems/2026-08-24-pilot-v0-remediation.md.
    maxTokens: 9000,
    temperature: 0.2,
    signal: ctx.signal,
    runId: ctx.run.id,
    ctx: { runId: ctx.run.id, sessionId: ctx.session.id, taskId: ctx.task.id, agentName: "VerificationAgent" },
  });

  const validHyp = new Set(hyps.map((h) => h.id));
  let evidenceCount = 0;
  let contradictions = 0;
  let unsupported = 0;
  let downgradedClaims = 0;
  const hypEvidenceScores = new Map<string, { num: number; pos: number; neg: number }>();
  for (const block of data.perHypothesis) {
    if (!validHyp.has(block.hypothesisId)) continue;
    for (const claim of block.claims) {
      const citedSource =
        claim.sourceIndex != null && claim.sourceIndex >= 0 && claim.sourceIndex < sources.length
          ? sources[claim.sourceIndex]
          : null;
      const sourceId = citedSource?.id ?? null;

      // Deterministic guard, not just a prompt instruction: a claim cannot be
      // supported or contradicted by a source whose text we never retrieved.
      // The prompt above asks for this; this enforces it, because an
      // instruction the model may quietly ignore is not a guarantee. Downgrade
      // to "background" (the source is topically related, nothing more) and
      // record why, so the downgrade is auditable rather than silent.
      const citesUnreadSource = citedSource != null && !hasReadableContent(citedSource);
      const assertsContent =
        claim.supportType === "supports" || claim.supportType === "contradicts" || claim.supportType === "mixed";
      const downgraded = citesUnreadSource && assertsContent;
      const supportType = downgraded ? "background" : claim.supportType;
      if (downgraded) downgradedClaims++;

      await prisma.evidence.create({
        data: {
          runId: ctx.run.id,
          hypothesisId: block.hypothesisId,
          sourceDocumentId: sourceId,
          claim: claim.claim.slice(0, 2000),
          supportType,
          // A quote cannot exist for a source we never read.
          quote: downgraded ? null : (claim.quote?.slice(0, 2000) ?? null),
          explanation: (downgraded
            ? `[evidence guard] Downgraded "${claim.supportType}" → "background": cited source has no retrieved content (title only), so it cannot support or contradict this claim. Original reasoning: ${claim.explanation}`
            : claim.explanation
          ).slice(0, 2000),
          // Confidence in an unverifiable attribution is not the model's
          // original confidence in the claim.
          confidence: downgraded ? Math.min(claim.confidence, 0.3) : claim.confidence,
        },
      });
      evidenceCount++;
      if (supportType === "contradicts") contradictions++;
      if (supportType === "unsupported") unsupported++;
      const agg = hypEvidenceScores.get(block.hypothesisId) ?? { num: 0, pos: 0, neg: 0 };
      agg.num++;
      if (supportType === "supports") agg.pos++;
      if (supportType === "contradicts" || supportType === "unsupported") agg.neg++;
      hypEvidenceScores.set(block.hypothesisId, agg);
    }
    await emitEvent({
      runId: ctx.run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "VerificationAgent",
      eventType: "evidence_created",
      title: `Evidence for ${block.hypothesisId.slice(0, 8)}`,
      message: `${block.claims.length} claim(s) labeled.`,
    });
  }

  // Update hypothesis evidence scores based on aggregate.
  for (const [hid, agg] of hypEvidenceScores) {
    if (agg.num === 0) continue;
    const evScore = Math.max(0, Math.min(1, (agg.pos - 0.5 * agg.neg) / agg.num + 0.5 - 0.5));
    const hyp = await prisma.hypothesis.findUnique({ where: { id: hid } });
    if (!hyp) continue;
    const overall =
      0.25 * hyp.noveltyScore +
      0.2 * hyp.feasibilityScore +
      0.25 * hyp.impactScore +
      0.15 * evScore +
      0.15 * hyp.confidenceScore;
    await prisma.hypothesis.update({
      where: { id: hid },
      data: { evidenceScore: evScore, overallScore: overall },
    });
  }

  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "finding",
    title: `Verification: ${evidenceCount} claim rows`,
    content:
      `Contradictions: ${contradictions}. Unsupported: ${unsupported}.` +
      (downgradedClaims > 0
        ? ` Evidence guard downgraded ${downgradedClaims} claim(s) to background: cited a source whose content was never retrieved.`
        : ""),
    importanceScore: 0.65,
  });

  // Code inspection: the only path from REPO_CLAIM to CODE_VERIFIED.
  //
  // Wired here deliberately rather than left as a library. query-variants.ts
  // was written for a real defect and then reachable only from a one-off
  // script, so the defect survived; a capability nothing calls is not a
  // capability. Runs only when the request actually demands code-grade
  // evidence, so ordinary literature runs pay nothing for it.
  const requiredClasses = readRequiredEvidenceClasses(ctx.run.constraints);
  const needsCodeEvidence = requiredClasses.some((c) => c === "CODE_VERIFIED" || c === "REPO_ARTIFACT_VERIFIED");
  const inspections: CodeInspectionResult[] = [];
  if (needsCodeEvidence) {
    const repoSources = sources.filter((s) => s.sourceType === "github").slice(0, MAX_REPOS_INSPECTED);
    // Mechanism vocabulary, NOT goal prose. extractTopicTerms(normalizedGoal)
    // returns the task description's most frequent words — validation run #3
    // searched code for ["failure","exactly","loss","remedy","temporal",
    // "evidence"] and CODE_VERIFIED a literature-search engine on "exactly".
    // The retrieval plan's queries are already mechanism-shaped, and the
    // hypotheses under verification state their own mechanisms.
    const planQueries =
      (((ctx.run.constraints as Record<string, unknown> | null)?.retrievalPlan as { queries?: string[] } | undefined)
        ?.queries ?? []);
    const vocabulary = deriveMechanismTerms(
      planQueries,
      hyps.map((h) => h.mechanism ?? "").filter(Boolean),
    );
    for (const s of repoSources) {
      const repo = repoFullName(s.url, s.title);
      if (!repo) continue;
      const result = await inspectRepository(repo, vocabulary);
      inspections.push(result);
      await emitEvent({
        runId: ctx.run.id,
        sessionId: ctx.session.id,
        taskId: ctx.task.id,
        agentName: "VerificationAgent",
        eventType: "info",
        title: `Code inspection: ${repo} → ${result.outcome}`,
        message: describeInspection(result),
        payload: {
          repo,
          outcome: result.outcome,
          depth: result.depth,
          filesExamined: result.filesExamined.length,
          filesEnumerated: result.filesEnumerated,
          searchedTerms: result.searchedTerms,
          // Concrete, human-checkable locations — this is the actual evidence.
          verdictReason: result.verdictReason,
          matches: result.matches.slice(0, 5).map((m) => ({
            file: m.file, line: m.line, symbol: m.symbol, term: m.matchedTerm, snippet: m.snippet,
          })),
          failureReason: result.failureReason,
        },
      });
    }
  }

  if (downgradedClaims > 0) {
    await emitEvent({
      runId: ctx.run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "VerificationAgent",
      eventType: "info",
      title: `Evidence guard: ${downgradedClaims} claim(s) downgraded`,
      message: `${downgradedClaims} claim(s) asserted support/contradiction against a source with no retrieved content (title only) and were downgraded to background.`,
      payload: { downgradedClaims, sourcesWithoutContent: sources.filter((s) => !hasReadableContent(s)).length },
    });
  }

  return {
    output: {
      evidenceCreated: evidenceCount,
      contradictions,
      unsupported,
      downgradedClaims,
      // Full provenance in the DURABLE record, not only in the event payload.
      // Validation run #3 persisted {file,line,symbol} and dropped matchedTerm
      // and snippet, so the stored verdict could not justify itself: an
      // evidence class nobody can later trace to "where exactly I saw this" is
      // not auditable, and must not be relied on.
      codeInspections: inspections.map((r) => ({
        repo: r.repo,
        outcome: r.outcome,
        depth: r.depth,
        verdictReason: r.verdictReason,
        searchedTerms: r.searchedTerms,
        matches: r.matches.slice(0, 5).map((m) => ({
          file: m.file, line: m.line, symbol: m.symbol, matchedTerm: m.matchedTerm, snippet: m.snippet,
        })),
        failureReason: r.failureReason,
      })),
    },
    summary:
      `Created ${evidenceCount} evidence rows (${contradictions} contradictions, ${unsupported} unsupported)` +
      (downgradedClaims > 0 ? `; ${downgradedClaims} downgraded by the evidence guard.` : "."),
  };
}
