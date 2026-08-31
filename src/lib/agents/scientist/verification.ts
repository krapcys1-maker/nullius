import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory } from "@/lib/agents/core/memory";
import { emitEvent } from "@/lib/agents/core/events";
import { hasReadableContent, readRequiredEvidenceClasses } from "@/lib/agents/core/source-coverage";
import {
  inspectRepository,
  describeInspection,
  selectReposForInspection,
  type CodeInspectionResult,
} from "@/lib/sources/code-inspection";
import { deriveMechanismTerms } from "@/lib/agents/core/mechanism-terms";
import { extractTopicTerms } from "./relevance-gate";
import type { AgentInvocation, AgentExecResult } from "./context";

/** Bounds GitHub API usage per verification pass. */
/**
 * Repositories opened per verification pass.
 *
 * Raised from 3 after the audit of 2026-08-30. The cap was never the whole
 * problem — selection took the three most recently *retrieved* repositories
 * rather than the most relevant, so the cap fell on an arbitrary ordering. But
 * 3 is also simply too few when a run retrieves a dozen candidates and the goal
 * names three distinct failure modes; six lets each mode get a look even when
 * one mode's candidates dominate the ranking.
 */
const MAX_REPOS_INSPECTED = 6;

/**
 * Repositories any earlier verification pass in this run already opened.
 *
 * Read back from the durable task record rather than kept in memory, so a
 * resumed run does not re-open what a previous session already read.
 */
async function inspectedReposForRun(runId: string): Promise<Set<string>> {
  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "VerificationAgent" },
    select: { output: true },
  });
  const seen = new Set<string>();
  for (const t of tasks) {
    const inspections = (t.output as { codeInspections?: unknown } | null)?.codeInspections;
    if (!Array.isArray(inspections)) continue;
    for (const i of inspections) {
      const repo = (i as { repo?: unknown } | null)?.repo;
      if (typeof repo === "string") seen.add(repo);
    }
  }
  return seen;
}

// "owner/name" resolution lives in code-inspection.ts as repoFullNameOf().
// It was briefly duplicated here; the selector, the claim ledger and the
// inspection must agree on that mapping exactly, and two copies of it is two
// chances for an inspection to stop reaching the claim it supports.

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
    /** Set when this pass correctly had nothing to do — never inferred from a zero count. */
    declinedReason?: "no_candidates" | "no_sources";
    /**
     * Per-repository code inspection outcomes. `CODE_NOT_VERIFIED` means we
     * looked and did not find it — never that no implementation exists.
     */
    codeInspections: {
      repo: string;
      outcome: string;
      depth: string;
      verdictReason?: string;
      searchedTerms?: string[];
      matches: { file: string; line: number; symbol: string | null }[];
      failureReason?: string;
      /**
       * What made this search partial rather than exhaustive.
       *
       * Declared here because the type previously described less than the code
       * actually stored — `verdictReason` and `searchedTerms` were written and
       * absent from the signature, and the caveats were neither. A return type
       * that understates its own payload is how a consumer ends up unable to
       * see a field that was there all along.
       */
      filesExamined: number;
      filesEnumerated: number;
      treeTruncated: boolean;
      readFailures: string[];
      matchesTruncatedIn: string[];
      oversizeSkipped: string[];
      /** True when any of the above fired: this negative is not exhaustive. */
      negativeIsPartial: boolean;
    }[];
  }>
> {
  const hyps = await prisma.hypothesis.findMany({
    where: { runId: ctx.run.id, status: { in: ["clustered", "generated", "evolved", "selected", "debated"] } },
    orderBy: { overallScore: "desc" },
    take: 15,
  });
  if (hyps.length === 0) {
    // A correct completion, not a malfunction: ReflectionAgent legitimately
    // writes "rejected" for every hypothesis when none has measured evidence,
    // and "rejected" is excluded from the query above. Without a sentinel this
    // produced zero evidence rows, the verifier failed with "No evidence rows
    // were produced.", and three identical fingerprints opened the circuit
    // breaker — exactly how RankingAgent and EvolutionAgent killed runs V7 and
    // V8 before they were given the same sentinel. VerificationAgent was left
    // without one.
    return {
      output: {
        evidenceCreated: 0,
        contradictions: 0,
        unsupported: 0,
        downgradedClaims: 0,
        codeInspections: [],
        declinedReason: "no_candidates",
      },
      summary: "No hypotheses to verify.",
    };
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
      output: {
        evidenceCreated: 0,
        contradictions: 0,
        unsupported: 0,
        downgradedClaims: 0,
        codeInspections: [],
        declinedReason: "no_sources",
      },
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
    // 20000, set from measurement rather than judgement.
    //
    // deepseek-v4-pro bills its chain of thought and its answer out of ONE
    // max_tokens budget. At 9000, run cmtg7821u (V17) put 22 of this agent's
    // 35 calls AT the ceiling and lost four of them outright: 9000 tokens
    // billed, zero characters of visible content, because reasoning consumed
    // the whole allowance before the answer began. Observed completion tokens
    // peaked at 11558 — 128% of the cap it was given.
    //
    // This agent is the one that opens and reads repository code, so its
    // failures are not local. All three repositories V17 retrieved stopped at
    // README_READ, nothing reached CODE_INSPECTED, and with no code read no
    // claim could rise above REPO_CLAIM — which is exactly why that run's two
    // failed predictions failed.
    //
    // 20000 clears the observed peak with room for the answer on top. It is a
    // measured floor plus headroom, not a round number: the next revision
    // should come from the same table (scripts/audit-token-headroom.ts), not
    // from a hunch.
    maxTokens: 20000,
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

    // Which repositories has this run already opened? Selection prefers ones
    // it has not, because re-reading a repository with the same vocabulary
    // cannot produce a new verdict — and used not to: run cmtfhykdq performed
    // 75 inspections across 5 repositories while 7 others went untouched.
    const alreadyInspected = await inspectedReposForRun(ctx.run.id);

    // Every github source in the run, NOT the `sources` list above.
    //
    // That list is `take: 30, orderBy createdAt desc` — chosen to bound the
    // verification prompt, which is the right constraint for a prompt and the
    // wrong one for choosing what to open. It is the same recency truncation
    // the ranked selector was written to remove, one layer higher and across
    // all providers at once: with maxSources at 100, a run that retrieves more
    // than 30 documents can never present an early-retrieved repository to the
    // selector at all, however relevant. Ranking the tail is pointless if the
    // tail was already discarded.
    const repoCandidates = await prisma.sourceDocument.findMany({
      where: { runId: ctx.run.id, sourceType: "github" },
      select: { id: true, title: true, abstract: true, sourceType: true, url: true },
    });
    const selected = selectReposForInspection(repoCandidates, vocabulary, alreadyInspected, MAX_REPOS_INSPECTED);

    await emitEvent({
      runId: ctx.run.id,
      sessionId: ctx.session.id,
      taskId: ctx.task.id,
      agentName: "VerificationAgent",
      eventType: "info",
      title: `Selected ${selected.length} repo(s) to inspect`,
      // Naming what was NOT opened, and why, is the whole point: an unopened
      // repository is why a claim stays at REPO_CLAIM, and that must be
      // visible rather than inferred from a missing row.
      message:
        selected.map((r) => `${r.repo} (score ${r.score}${r.seenBefore ? ", re-read" : ""})`).join("; ") ||
        "no github sources available",
      payload: {
        selected: selected.map((r) => ({ repo: r.repo, score: r.score, seenBefore: r.seenBefore })),
        githubSourcesAvailable: repoCandidates.length,
        cap: MAX_REPOS_INSPECTED,
      },
    });

    for (const { repo } of selected) {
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
        // Everything that makes a negative PARTIAL rather than exhaustive.
        //
        // inspectRepository computes all of these, each added to fix a
        // specific way a search can quietly stop short, and every one of them
        // was dropped here — surviving only inside the English prose of an
        // AgentEvent message that nothing parses. So a repository whose tree
        // was truncated by GitHub, whose 336 KB implementation file was
        // skipped by the size cap, and of whose 48 source files only 12 were
        // opened, stored a verdict identical to one produced by reading
        // everything.
        //
        // That is the defect class at its most consequential: a give-up
        // recorded as a genuine negative, feeding a NO_CANDIDATE_FOUND that
        // reads as a statement about the world. Run cmtg7821u hit three of
        // these caveats at once and the durable record showed none of them.
        // Read directly, with no `?.` or `?? 0`. Every one of these is a
        // required field on CodeInspectionResult, so the optional chaining an
        // earlier version of this block used could never fire — but it would
        // have turned a missing value into 0, and `0 < 0` is false, so absent
        // data would have reported the search as exhaustive. Defensive
        // defaults that mean "fine" are the whole defect. Direct access makes
        // tsc the guarantee instead.
        filesExamined: r.filesExamined.length,
        filesEnumerated: r.filesEnumerated,
        treeTruncated: r.treeTruncated,
        readFailures: r.readFailures,
        matchesTruncatedIn: r.matchesTruncatedIn,
        oversizeSkipped: r.oversizeSkipped,
        // One boolean the rest of the pipeline can gate on without re-deriving
        // the rule. A negative carrying this must not support a target-level
        // "no candidate exists".
        negativeIsPartial:
          r.treeTruncated ||
          r.readFailures.length > 0 ||
          r.matchesTruncatedIn.length > 0 ||
          r.oversizeSkipped.length > 0 ||
          r.filesExamined.length < r.filesEnumerated,
      })),
    },
    summary:
      `Created ${evidenceCount} evidence rows (${contradictions} contradictions, ${unsupported} unsupported)` +
      (downgradedClaims > 0 ? `; ${downgradedClaims} downgraded by the evidence guard.` : "."),
  };
}
