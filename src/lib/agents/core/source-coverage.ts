import { prisma } from "@/lib/db/prisma";
import { DEFAULT_SOURCE_CONFIG, type SourceId } from "@/lib/sources";

/**
 * Source coverage: makes "where we looked" first-class data.
 *
 * Root cause of the 2026-08-25 incident (see
 * docs/postmortems/2026-08-25-incomplete-source-coverage.md): retrieval
 * completeness was a bare count of completed LiteratureRetrievalAgent tasks,
 * and required evidence classes existed only as free text inside a prompt.
 * Nothing connected "this request needs CODE_VERIFIED evidence" to "we must
 * therefore search a code host", and nothing could observe that a provider was
 * never queried. A run consequently rejected every hypothesis for lacking
 * CODE_VERIFIED evidence without ever searching for code.
 *
 * Every layer that could have caught it was blind the same way: the system
 * tracked what it *found*, never where it *looked*.
 */

/**
 * Evidence classes, strongest first. Mirrors the vocabulary AAMR's handoff
 * protocol uses; ordering matters for `strongestClass()`.
 */
export const EVIDENCE_CLASSES = [
  "REPO_ARTIFACT_VERIFIED",
  "CODE_VERIFIED",
  "EXTERNAL_MEASURED",
  "REPO_CLAIM",
  "PAPER_CLAIM",
  "INFERENCE",
  "HYPOTHESIS",
] as const;

export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];

/**
 * Which providers are *capable* of producing each evidence class.
 *
 * This is the link that did not exist before: a required evidence class now
 * mechanically implies a set of providers that must be searched. A literature
 * index cannot yield CODE_VERIFIED evidence no matter how many papers it
 * returns, so requiring that class must force a code host into the plan.
 *
 * Classes below REPO_CLAIM are deliberately absent: INFERENCE and HYPOTHESIS
 * are reasoning outputs, not retrieval outputs, so no provider can supply them
 * and requiring them implies no coverage obligation.
 */
export const EVIDENCE_CLASS_PROVIDERS: Record<EvidenceClass, SourceId[]> = {
  REPO_ARTIFACT_VERIFIED: ["github"],
  CODE_VERIFIED: ["github"],
  EXTERNAL_MEASURED: ["pubmed", "openalex", "crossref"],
  REPO_CLAIM: ["github"],
  PAPER_CLAIM: ["pubmed", "openalex", "crossref"],
  INFERENCE: [],
  HYPOTHESIS: [],
};

/**
 * Retrieval-depth steps, weakest first. Kept distinct so a repo that was merely
 * *found* can never be reported at the same strength as one whose code was
 * actually read: finding a repository, reading its README, inspecting its code,
 * locating a benchmark, and reproducing it locally are five different claims.
 */
export const ARTIFACT_DEPTHS = [
  "REPO_FOUND",
  "README_READ",
  "CODE_INSPECTED",
  "BENCHMARK_FOUND",
  "LOCALLY_REPRODUCED",
] as const;

export type ArtifactDepth = (typeof ARTIFACT_DEPTHS)[number];

/**
 * The maximum evidence class each retrieval depth can justify on its own.
 *
 * A repository existing, and its README describing what it does, are the
 * repository's own claims about itself — REPO_CLAIM, never CODE_VERIFIED.
 * Popularity signals (stars, forks, watchers) are deliberately not inputs here:
 * adoption is not evidence of a mechanism working.
 */
export const DEPTH_EVIDENCE_CEILING: Record<ArtifactDepth, EvidenceClass> = {
  REPO_FOUND: "REPO_CLAIM",
  README_READ: "REPO_CLAIM",
  CODE_INSPECTED: "CODE_VERIFIED",
  BENCHMARK_FOUND: "EXTERNAL_MEASURED",
  LOCALLY_REPRODUCED: "REPO_ARTIFACT_VERIFIED",
};

/**
 * Below this many characters, a source's stored text cannot support a claim
 * about what the work actually found. A one-line description is a label, not
 * content.
 */
const MIN_READABLE_CONTENT_CHARS = 120;

/** True when we hold enough of a source's own text to check a claim against it. */
export function hasReadableContent(source: { abstract?: string | null }): boolean {
  return (source.abstract ?? "").trim().length >= MIN_READABLE_CONTENT_CHARS;
}

/**
 * The strongest evidence class a source can justify given what we actually
 * stored of it.
 *
 * The 2026-08-25 validation run classified a paper as EXTERNAL_MEASURED with
 * `abstract: null` — the pipeline held its title and nothing else, and inferred
 * "reports multi-hop benchmark results" from the words in that title. The
 * conclusion happened to be correct (the paper does report Recall@2 on HotpotQA
 * and MuSiQue) but the pipeline had no way to know that, so it was right by
 * luck. A title tells you a work exists and what its authors called it; that is
 * a claim about the work, never a measured result.
 */
export function maxEvidenceClassForSource(
  source: {
    abstract?: string | null;
    sourceType?: string | null;
  },
  /**
   * How deeply this source's artifact was actually examined, when a code
   * inspection ran against it.
   *
   * Without this the function saw only the stored README and the provider
   * name, so a GitHub source was capped at REPO_CLAIM no matter what had been
   * read from it. Run cmtff3izu (V13, 2026-08-30) inspected
   * artemMprokhorov/hippograph-pro to depth BENCHMARK_FOUND, matching
   * reciprocal rank fusion in real code at src/rrf_fusion.py:22 — and the
   * report still concluded "no code was read" and returned no qualifying
   * candidate for the retrieval-anchor failure mode. The evidence had been
   * obtained and could not reach the claim it supported.
   *
   * Only a depth that required reading code can raise the class:
   * code-inspection.ts assigns CODE_INSPECTED / BENCHMARK_FOUND exclusively
   * when its own verification passed (a mechanism phrase outside a comment, a
   * comment corroborated by code beside it, or two distinct mechanistic terms
   * in code). REPO_FOUND and README_READ both map to REPO_CLAIM, so a shallow
   * inspection cannot promote anything.
   */
  inspectedDepth?: ArtifactDepth,
): EvidenceClass {
  // Title-only is the source describing itself; so is holding its full
  // README or abstract. A measured result may be *reported* there, but
  // reporting it is not the same as it having been checked.
  const fromSource: EvidenceClass = source.sourceType === "github" ? "REPO_CLAIM" : "PAPER_CLAIM";
  if (!inspectedDepth) return fromSource;

  // Only a depth that required reading the artifact may promote. REPO_FOUND
  // and README_READ both ceiling at REPO_CLAIM, which outranks PAPER_CLAIM on
  // this ladder — so comparing ranks alone would let a shallow, unverified
  // look promote a paper to a repository claim. The rule is not "take the
  // stronger of the two"; it is "reading the code is worth more than the
  // README, and nothing else here is worth anything".
  let fromDepth = ceilingForDepth(inspectedDepth);
  if (classRank(fromDepth) >= classRank("REPO_CLAIM")) return fromSource;

  // A per-claim promotion caps at CODE_VERIFIED, even when the inspection
  // reached BENCHMARK_FOUND.
  //
  // ceilingForDepth maps BENCHMARK_FOUND to EXTERNAL_MEASURED, and that is
  // right for the REPOSITORY: eval and result artifacts are present, so a
  // measured result exists somewhere in it. It is wrong for an arbitrary
  // CLAIM that happens to cite that repository. Run cmtfoj5cy (V15,
  // 2026-08-30) promoted eighteen claims to EXTERNAL_MEASURED on this path,
  // including "INITE Brain persists typed facts on a graph with two clocks
  // per fact" and "SeCom uses prompt compression to denoise memory retrieval"
  // — architectural descriptions, not measurements. The model's own
  // per-target rationales said "no EXTERNAL_MEASURED result was extracted",
  // disagreeing with the ledger built beside them, which is how this surfaced.
  //
  // EXTERNAL_MEASURED means a measured result was read and tied to this
  // claim. Nothing in the pipeline extracts one yet, so nothing may award it:
  // "the repo contains a benchmark" and "this claim was benchmarked" are
  // different statements, and collapsing them is the same conflation
  // everything else here guards against.
  // Only EXTERNAL_MEASURED is withheld. REPO_ARTIFACT_VERIFIED, which
  // LOCALLY_REPRODUCED earns, means we ran the artifact ourselves — that is a
  // stronger claim and a justified one, and must not be dragged down here.
  if (fromDepth === "EXTERNAL_MEASURED") fromDepth = "CODE_VERIFIED";

  return classRank(fromDepth) < classRank(fromSource) ? fromDepth : fromSource;
}

export function classRank(cls: EvidenceClass): number {
  return EVIDENCE_CLASSES.indexOf(cls);
}

/** True when `actual` is at least as strong as `required` (lower rank = stronger). */
export function meetsClass(actual: EvidenceClass, required: EvidenceClass): boolean {
  return classRank(actual) <= classRank(required);
}

/** The strongest evidence class a given retrieval depth can justify. */
export function ceilingForDepth(depth: ArtifactDepth): EvidenceClass {
  return DEPTH_EVIDENCE_CEILING[depth];
}

export interface ProviderCoverage {
  provider: SourceId;
  required: boolean;
  enabled: boolean;
  attempted: boolean;
  completed: boolean;
  failed: boolean;
  failureReason?: string;
  documentsFound: number;
  verifiedArtifacts: number;
}

/**
 * One retrieval pass's own record of what it actually did, persisted into the
 * LiteratureRetrievalAgent task's `output` JSON. Append-only by construction:
 * each pass writes its own row, and coverage is the merge of all passes.
 */
export interface RetrievalPassRecord {
  provider: SourceId;
  attempted: boolean;
  completed: boolean;
  failed: boolean;
  failureReason?: string;
  documentsFound: number;
  verifiedArtifacts?: number;
  /**
   * How many searches this pass actually sent to the provider.
   *
   * `completed` used to be true whenever no failure was observed, which a pass
   * that issued zero queries satisfies trivially. Recording the count makes
   * "we searched and found nothing" checkable against "we sent nothing".
   */
  queriesIssued?: number;
}

/**
 * Reads required evidence classes off the run's `constraints`. Absent or
 * malformed means "no class requirement", which imposes no coverage obligation
 * beyond the run's own enabled providers.
 */
export function readRequiredEvidenceClasses(constraints: unknown): EvidenceClass[] {
  const raw = (constraints as { requiredEvidenceClasses?: unknown } | null)?.requiredEvidenceClasses;
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is EvidenceClass => EVIDENCE_CLASSES.includes(c as EvidenceClass));
}

/**
 * The providers that must be searched to satisfy the required evidence classes.
 * Union across classes: requiring both CODE_VERIFIED and EXTERNAL_MEASURED
 * obliges searching both a code host and the literature indexes.
 */
export function planRequiredSources(requiredClasses: EvidenceClass[]): SourceId[] {
  const out = new Set<SourceId>();
  for (const cls of requiredClasses) {
    for (const p of EVIDENCE_CLASS_PROVIDERS[cls] ?? []) out.add(p);
  }
  return [...out];
}

function isEnabled(sourceConfig: unknown, sid: SourceId): boolean {
  const cfg = (sourceConfig as Record<string, { enabled?: boolean }> | null) ?? {};
  return cfg?.[sid]?.enabled ?? DEFAULT_SOURCE_CONFIG[sid]?.enabled ?? false;
}

/**
 * Merges every completed retrieval pass's own record into current per-provider
 * coverage. A provider counts as covered only when some pass recorded it as
 * genuinely completed — a pass that failed (rate limit, network, auth) leaves
 * it uncovered, so a rate-limited provider can never be mistaken for one that
 * legitimately found nothing.
 */
export async function getProviderCoverage(
  runId: string,
  requiredClasses: EvidenceClass[],
  sourceConfig: unknown,
): Promise<ProviderCoverage[]> {
  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "LiteratureRetrievalAgent" },
    select: { output: true },
    orderBy: { createdAt: "asc" },
  });

  const merged = new Map<SourceId, RetrievalPassRecord>();
  for (const t of tasks) {
    const records = (t.output as { providerCoverage?: RetrievalPassRecord[] } | null)?.providerCoverage;
    if (!Array.isArray(records)) continue;
    for (const r of records) {
      if (!r || typeof r.provider !== "string") continue;
      const prev = merged.get(r.provider);
      merged.set(r.provider, {
        provider: r.provider,
        attempted: Boolean(prev?.attempted) || Boolean(r.attempted),
        // Completion is sticky across passes: once a provider genuinely
        // completed, a later failed pass doesn't un-cover it.
        completed: Boolean(prev?.completed) || Boolean(r.completed),
        // Failure is sticky for exactly the same reason, and the asymmetry was
        // a live defect. `failed` used to be read off the LAST pass alone, so:
        // pass 1 sends 15 github searches, all HTTP 401, and records
        // {failed: true, failureReason: "HTTP 401"}; the supervisor schedules
        // a retry; pass 2 issues zero queries (every query already in the
        // ToolCall log), observes no failure, and records {failed: false}. The
        // merge then yielded failed:false with completed:false, so github
        // landed in missingProviders instead of failedProviders, the verdict
        // was INCOMPLETE_SOURCE_COVERAGE rather than RETRIEVAL_FAILED, and
        // gapSummary said "never searched" about a provider searched 15 times.
        // The 401 vanished from the report too, since failureReason only
        // prints when `c.failed`.
        //
        // A pass that genuinely completed still clears it — that is what the
        // `!(prev?.completed || r.completed)` guard is for, and it is what
        // makes "a later successful pass supersedes the earlier failure" hold.
        failed: (Boolean(prev?.failed) || Boolean(r.failed)) && !(prev?.completed || r.completed),
        failureReason: r.failed ? r.failureReason : prev?.failureReason,
        documentsFound: (prev?.documentsFound ?? 0) + (r.documentsFound ?? 0),
        verifiedArtifacts: (prev?.verifiedArtifacts ?? 0) + (r.verifiedArtifacts ?? 0),
      });
    }
  }

  const required = new Set(planRequiredSources(requiredClasses));

  // Enabled evidence-capable providers belong in this list even when no pass
  // ever recorded them.
  //
  // The set used to be `required ∪ merged.keys()`, and merged.keys() holds
  // only providers some pass actually wrote a record for. So a provider that
  // was enabled and never searched at all was absent from the returned array
  // entirely — and assessSourceCoverage's fallback, `coverage.filter(c =>
  // c.enabled)`, cannot see a provider that is not in `coverage`. That
  // fallback exists precisely to catch "the run enabled a source and drew a
  // conclusion without it", and the one case it most needed to catch was the
  // one case structurally unable to reach it: pubmed completes, github is
  // enabled but the pass hit its source budget before reaching it, github
  // appears nowhere, missingProviders is empty, and coverage reads COMPLETE
  // about a corpus that never included a line of code. That is the
  // 2026-08-25 incident's exact shape, inside the function written to
  // prevent it.
  //
  // Scoped to evidence-capable providers — the union of
  // EVIDENCE_CLASS_PROVIDERS — rather than every enabled source. Domain
  // sources (chembl, uniprot, alphafold) can produce no evidence class, and
  // DomainRetrievalAgent legitimately declines when the goal names no entity
  // to look up. Including them would leave any run with a domain source
  // enabled permanently INCOMPLETE for correctly doing nothing, which is the
  // same defect pointing the other way.
  const evidenceCapable = new Set<SourceId>(Object.values(EVIDENCE_CLASS_PROVIDERS).flat());
  const enabledCapable = [...evidenceCapable].filter((sid) => isEnabled(sourceConfig, sid));

  const all = new Set<SourceId>([...required, ...enabledCapable, ...merged.keys()]);

  return [...all].map((sid) => {
    const rec = merged.get(sid);
    return {
      provider: sid,
      required: required.has(sid),
      enabled: isEnabled(sourceConfig, sid),
      attempted: Boolean(rec?.attempted),
      completed: Boolean(rec?.completed),
      failed: Boolean(rec?.failed),
      failureReason: rec?.failureReason,
      documentsFound: rec?.documentsFound ?? 0,
      verifiedArtifacts: rec?.verifiedArtifacts ?? 0,
    };
  });
}

/**
 * Verdict vocabulary. Before this existed, all of these rendered as
 * indistinguishable prose in a free-text executive summary — which is how a
 * coverage hole was reported as a research conclusion.
 */
export type CoverageVerdict =
  | "COVERAGE_COMPLETE"
  | "INCOMPLETE_SOURCE_COVERAGE"
  | "RETRIEVAL_FAILED"
  /**
   * A required evidence class has no path in this pipeline that could produce
   * it. Distinct from INCOMPLETE_SOURCE_COVERAGE, which means "the search that
   * could have produced it did not happen": this means no such search exists.
   */
  | "UNOBTAINABLE_EVIDENCE_CLASS"
  /**
   * Every required provider was searched, but the act that actually produces
   * the required class never occurred — searching a code host is not reading
   * code.
   */
  | "REQUIRED_CLASS_NOT_OBTAINED";

/**
 * Classes this pipeline can actually produce, and what has to happen for each.
 *
 * `EVIDENCE_CLASS_PROVIDERS` answers "where would you look", and coverage used
 * that alone: requiring CODE_VERIFIED obliged searching github, and github
 * having been searched discharged the obligation. But github search yields
 * repository metadata — REPO_CLAIM and nothing more, as github.ts says in its
 * own header. So the obligation created by requiring the strongest class was
 * satisfied by an act that cannot produce it.
 *
 * Run cmtg7821u (V17) is the demonstration. It required CODE_VERIFIED and
 * EXTERNAL_MEASURED, was told `COVERAGE_COMPLETE` and "all required sources
 * were searched", and on that basis `gateTargetFindings` passed three
 * NO_CANDIDATE_FOUND verdicts through untouched — conclusions about the world,
 * resting on a check that had confirmed only that some HTTP requests
 * succeeded.
 *
 *  - PAPER_CLAIM / REPO_CLAIM: a completed provider search is the producing
 *    act. Coverage by provider is the right question for these.
 *  - CODE_VERIFIED: requires an inspection that actually read code, i.e. a
 *    recorded depth of CODE_INSPECTED or deeper. Searching github is not it.
 *  - EXTERNAL_MEASURED: NOT PRODUCIBLE. maxEvidenceClassForSource deliberately
 *    demotes it to CODE_VERIFIED at claim level, because a benchmark existing
 *    in a repository is not a measurement tied to a claim.
 *  - REPO_ARTIFACT_VERIFIED: NOT PRODUCIBLE. Its only route is the artifact
 *    depth LOCALLY_REPRODUCED, which no code path assigns.
 *  - INFERENCE / HYPOTHESIS: reasoning outputs, no retrieval obligation.
 */
export const CLASS_PRODUCING_ACT: Record<EvidenceClass, "provider_search" | "code_inspection" | "none"> = {
  REPO_ARTIFACT_VERIFIED: "none",
  CODE_VERIFIED: "code_inspection",
  EXTERNAL_MEASURED: "none",
  REPO_CLAIM: "provider_search",
  PAPER_CLAIM: "provider_search",
  INFERENCE: "none",
  HYPOTHESIS: "none",
};

/**
 * Classes a run may legitimately require. INFERENCE and HYPOTHESIS are absent
 * from the obligation set by design (they imply no retrieval), so requiring
 * them is not an error — but requiring a class whose producing act is "none"
 * AND which sits above REPO_CLAIM on the ladder is asking for something this
 * pipeline cannot deliver, and must be said out loud rather than reported as
 * satisfied.
 */
export function unobtainableRequiredClasses(required: EvidenceClass[]): EvidenceClass[] {
  return required.filter(
    (c) => CLASS_PRODUCING_ACT[c] === "none" && classRank(c) < classRank("REPO_CLAIM"),
  );
}

export interface CoverageAssessment {
  verdict: CoverageVerdict;
  complete: boolean;
  /** Required providers that were never successfully searched. */
  missingProviders: SourceId[];
  /** Required providers whose search errored (rate limit, network, auth). */
  failedProviders: SourceId[];
  requiredClasses: EvidenceClass[];
  coverage: ProviderCoverage[];
  /** Human-readable statement of the exact gap, for reports and handoffs. */
  gapSummary: string;
}

export async function assessSourceCoverage(run: {
  id: string;
  constraints: unknown;
  sourceConfig: unknown;
}): Promise<CoverageAssessment> {
  const requiredClasses = readRequiredEvidenceClasses(run.constraints);
  const coverage = await getProviderCoverage(run.id, requiredClasses, run.sourceConfig);

  // A run that declares no required evidence classes still has to have
  // searched SOMETHING before its coverage can be called complete.
  //
  // `required` derives from readRequiredEvidenceClasses(constraints), which
  // returns [] when the field is absent — and the field is optional in the API
  // schema and set nowhere in product code, only in validation scripts. So for
  // every run created through the UI, requiredEntries was empty, `complete`
  // was unconditionally true, and gapSummary read "all required sources were
  // searched" no matter what happened. Every GitHub and PubMed call could
  // return 401 with zero documents stored and MetaReview would still be told
  // "Coverage status: COMPLETE"; the verdict override stood down because
  // coverage.complete, and gateTargetFindings returned its input untouched.
  // A total retrieval failure became a confident claim that nothing exists.
  //
  // Falling back to the enabled providers is the honest reading of "required":
  // if the run enabled a source, a conclusion drawn without it is a conclusion
  // about our search, not about the world.
  const requiredEntries = coverage.filter((c) => c.required);
  const scoredEntries = requiredEntries.length > 0 ? requiredEntries : coverage.filter((c) => c.enabled);

  const missingProviders = scoredEntries.filter((c) => !c.completed && !c.failed).map((c) => c.provider);
  const failedProviders = scoredEntries.filter((c) => c.failed).map((c) => c.provider);

  // Requiring a class the pipeline cannot produce is its own failure, and it
  // outranks every provider question below: no amount of searching satisfies
  // it. V17 required EXTERNAL_MEASURED, which maxEvidenceClassForSource
  // deliberately never awards, and was told its coverage was complete.
  const unobtainable = unobtainableRequiredClasses(requiredClasses);

  // CODE_VERIFIED is obtained by READING CODE, not by searching a code host.
  //
  // Counted from the same rows claim-ledger.ts reads, queried directly rather
  // than imported, because claim-ledger imports this module and a cycle here
  // would be worse than one small duplicated query.
  const needsInspection = requiredClasses.some((c) => CLASS_PRODUCING_ACT[c] === "code_inspection");
  let inspectionsAtDepth = 0;
  let inspectionsTotal = 0;
  let partialInspections = 0;
  if (needsInspection) {
    const tasks = await prisma.agentTask.findMany({
      where: { runId: run.id, agentName: "VerificationAgent" },
      select: { output: true },
    });
    const MIN = ARTIFACT_DEPTHS.indexOf("CODE_INSPECTED");
    for (const t of tasks) {
      const inspections = (t.output as { codeInspections?: unknown } | null)?.codeInspections;
      if (!Array.isArray(inspections)) continue;
      for (const i of inspections) {
        const rec = i as { depth?: unknown; negativeIsPartial?: unknown };
        inspectionsTotal += 1;
        if (rec.negativeIsPartial === true) partialInspections += 1;
        if (typeof rec.depth === "string" && ARTIFACT_DEPTHS.indexOf(rec.depth as ArtifactDepth) >= MIN) {
          inspectionsAtDepth += 1;
        }
      }
    }
  }
  const classNotObtained = needsInspection && inspectionsAtDepth === 0;

  // An empty scored set means the run enabled no providers at all — which is
  // never a searched corpus, and must not read as one.
  const complete =
    scoredEntries.length > 0 &&
    missingProviders.length === 0 &&
    failedProviders.length === 0 &&
    unobtainable.length === 0 &&
    !classNotObtained;
  // Ordered by which fact a reader most needs. "You asked for something this
  // system cannot produce" outranks "a provider failed", because no retry
  // changes it.
  // Ordered by which fact is most actionable for whoever reads it.
  //
  // UNOBTAINABLE first: no retry, no extra provider and no deeper search
  // changes it, so every other diagnosis below would send the reader chasing
  // something that cannot help.
  //
  // REQUIRED_CLASS_NOT_OBTAINED LAST, deliberately. It is the residual case —
  // every provider searched cleanly and the producing act still did not
  // happen. When a provider is also missing or failed, that is the nearer
  // cause and the one worth naming: "github was never searched" is better
  // guidance than "no code was read", because the second follows from the
  // first. V17 is the residual case exactly: four providers complete, zero
  // repositories read.
  const verdict: CoverageVerdict = complete
    ? "COVERAGE_COMPLETE"
    : unobtainable.length > 0
      ? "UNOBTAINABLE_EVIDENCE_CLASS"
      : missingProviders.length > 0
        ? "INCOMPLETE_SOURCE_COVERAGE"
        : failedProviders.length > 0
          ? "RETRIEVAL_FAILED"
          : classNotObtained
            ? "REQUIRED_CLASS_NOT_OBTAINED"
            : "INCOMPLETE_SOURCE_COVERAGE";

  const parts: string[] = [];
  if (unobtainable.length > 0) {
    parts.push(
      `evidence class(es) ${unobtainable.join(", ")} were required, and this pipeline has no path that ` +
        `produces them: EXTERNAL_MEASURED is deliberately withheld at claim level, and ` +
        `REPO_ARTIFACT_VERIFIED needs the artifact depth LOCALLY_REPRODUCED, which no code path assigns. ` +
        `A negative result reported against this bar says nothing about the world`,
    );
  }
  if (classNotObtained) {
    parts.push(
      `CODE_VERIFIED was required and no repository was inspected to depth CODE_INSPECTED or deeper. ` +
        `Searching a code host yields repository metadata (REPO_CLAIM); reading its code is a separate act ` +
        `and it did not happen`,
    );
  }
  // Stated, deliberately NOT gated on.
  //
  // A partial inspection is one that gave up somewhere: GitHub truncated the
  // file tree, a file was skipped for exceeding the size cap, a read failed,
  // or the file budget stopped it before the end. Run cmtg7821u opened 12 of
  // 48 files in its best candidate and skipped that repository's 336 KB store
  // implementation, and the durable record showed none of it.
  //
  // Not gated because partiality is the NORM, not the exception — a twelve-file
  // budget against repositories of forty-odd source files means almost every
  // inspection is partial, and failing coverage on it would leave every run
  // permanently INCOMPLETE, which is the same defect pointing the other way.
  // What was actually missing is that nobody could see it. So it is reported,
  // in the summary a human and MetaReview both read, and the per-inspection
  // flag is on the record for anything that wants to weigh a negative by how
  // thoroughly it was earned.
  if (partialInspections > 0) {
    parts.push(
      `${partialInspections} of ${inspectionsTotal} code inspection(s) stopped short of an exhaustive read ` +
        `(truncated file tree, size-capped file, failed read, or file budget). A negative from a partial ` +
        `search is weaker evidence of absence than one from a complete search`,
    );
  }
  if (missingProviders.length > 0) {
    parts.push(
      `required provider(s) never searched: ${missingProviders.join(", ")} (needed for evidence class(es): ${requiredClasses.join(", ")})`,
    );
  }
  if (failedProviders.length > 0) {
    const detail = requiredEntries
      .filter((c) => c.failed)
      .map((c) => `${c.provider} (${c.failureReason ?? "unknown error"})`)
      .join(", ");
    parts.push(`required provider(s) failed: ${detail}`);
  }

  return {
    verdict,
    complete,
    missingProviders,
    failedProviders,
    requiredClasses,
    coverage,
    gapSummary: parts.length > 0 ? parts.join("; ") : "all required sources were searched",
  };
}

/**
 * Providers that still need a retrieval pass: required, enabled, and not yet
 * completed. Deliberately excludes already-completed providers so a resume
 * runs only the missing work instead of re-paying for the whole corpus.
 */
export function providersNeedingRetrieval(coverage: ProviderCoverage[]): SourceId[] {
  return coverage.filter((c) => c.required && c.enabled && !c.completed).map((c) => c.provider);
}

/**
 * What the run concluded about one specific target — a single failure mode,
 * sub-question, or whatever the goal enumerates.
 *
 * The run-level verdict gate above only fires on a run-level no-candidate
 * verdict, and a run that found something anywhere does not have one. Run
 * cmtfahu4h (V12, 2026-08-30) proposed CANDIDATES_FOUND on the strength of a
 * single candidate for failure mode B, so the gate stood down — and the report
 * went on to assert, in its unresolvedGaps prose, "No candidate for
 * assistant-turn representation loss (A) with required evidence" and the same
 * for C. Those are two no-candidate claims about the world. Every GitHub
 * search in that run had returned HTTP 401, so nothing had actually been
 * determined about A or C at all.
 *
 * One positive finding was laundering two unexamined negatives. Making the
 * per-target conclusions structured, rather than prose inside a gap list, is
 * what lets the same coverage rule apply to each of them — the fix that
 * worked for the query leak, applied here: ask for the distinction as data
 * instead of trying to detect it in a sentence.
 */
export const TARGET_OUTCOMES = [
  "CANDIDATE_FOUND",
  "NO_CANDIDATE_FOUND",
  /** Assigned by the gate, never proposed by the model. */
  "INCONCLUSIVE_COVERAGE",
] as const;

export type TargetOutcome = (typeof TARGET_OUTCOMES)[number];

export interface TargetFinding {
  /** The specific thing asked about, e.g. "A: assistant-turn representation loss". */
  target: string;
  outcome: TargetOutcome;
  rationale: string;
  /** Set by the gate when it downgrades a negative it could not support. */
  gatedFrom?: TargetOutcome;
  /** Why the gate downgraded it — the concrete coverage gap. */
  gatedReason?: string;
}

/**
 * Downgrades every "we found nothing for this target" to "we could not
 * determine this" when the sources that would have decided it were never
 * successfully searched.
 *
 * Positive findings pass through untouched: finding something despite a
 * coverage hole is still a genuine finding, and the hole can only have cost
 * us more, not invented what we already hold. Only the negatives are
 * unsupportable, and only they are rewritten.
 *
 * Pure, so it is tested directly rather than by running a 45-minute pipeline.
 */
export function gateTargetFindings(findings: TargetFinding[], coverage: CoverageAssessment): TargetFinding[] {
  if (coverage.complete) return findings;
  return findings.map((f) =>
    f.outcome === "NO_CANDIDATE_FOUND"
      ? {
          ...f,
          outcome: "INCONCLUSIVE_COVERAGE" as const,
          gatedFrom: "NO_CANDIDATE_FOUND" as const,
          gatedReason: coverage.gapSummary,
        }
      : f,
  );
}
