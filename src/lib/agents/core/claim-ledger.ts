import { prisma } from "@/lib/db/prisma";
import {
  hasReadableContent,
  maxEvidenceClassForSource,
  classRank,
  ARTIFACT_DEPTHS,
  type ArtifactDepth,
  type EvidenceClass,
} from "./source-coverage";
import { repoFullNameOf } from "@/lib/sources/code-inspection";

/**
 * What an inspection of one repository actually established: how deep it got,
 * and which terms it matched to get there.
 *
 * The terms are not decoration. Keyed by repository alone, a single match
 * anywhere in a repo promoted EVERY claim citing that repo — see
 * `promotedDepthFor` below.
 */
export interface RepoInspection {
  depth: ArtifactDepth;
  /** Terms the inspection matched IN the repository, lowercased. */
  matchedTerms: string[];
}

/** Pulls the terms an inspection record reports having matched. */
function matchedTermsOf(inspection: object): string[] {
  const { matches } = inspection as { matches?: unknown };
  if (!Array.isArray(matches)) return [];
  return matches
    .map((m) => (m && typeof m === "object" ? (m as { matchedTerm?: unknown }).matchedTerm : undefined))
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map((t) => t.toLowerCase());
}

/**
 * The deepest inspection each repository received in this run, keyed by
 * "owner/name".
 *
 * VerificationAgent stores its inspections in its own task output. Nothing
 * read them back: the ledger derived an evidence class from the stored
 * SourceDocument alone, which for a code host is capped at REPO_CLAIM however
 * much of the repository was actually read. That is issue #2 — a successful
 * code inspection did not raise the evidence class of the claim it supported.
 *
 * Deepest wins: several verification passes may inspect the same repository
 * with different vocabularies, and one pass finding the mechanism is not
 * undone by another that did not. Terms accumulate only across inspections
 * that reached the SAME winning depth — a shallow look's vocabulary must not
 * be able to authorise a promotion a deeper look earned.
 */
export async function inspectionDepthByRepo(runId: string): Promise<Map<string, RepoInspection>> {
  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "VerificationAgent" },
    select: { output: true },
  });

  const deepest = new Map<string, RepoInspection>();
  for (const t of tasks) {
    const inspections = (t.output as { codeInspections?: unknown } | null)?.codeInspections;
    if (!Array.isArray(inspections)) continue;
    for (const i of inspections) {
      if (!i || typeof i !== "object") continue;
      const { repo, depth } = i as { repo?: unknown; depth?: unknown };
      if (typeof repo !== "string" || typeof depth !== "string") continue;
      if (!ARTIFACT_DEPTHS.includes(depth as ArtifactDepth)) continue;
      const d = depth as ArtifactDepth;
      const terms = matchedTermsOf(i);
      const prev = deepest.get(repo);
      if (!prev || ARTIFACT_DEPTHS.indexOf(d) > ARTIFACT_DEPTHS.indexOf(prev.depth)) {
        deepest.set(repo, { depth: d, matchedTerms: [...new Set(terms)] });
      } else if (ARTIFACT_DEPTHS.indexOf(d) === ARTIFACT_DEPTHS.indexOf(prev.depth)) {
        prev.matchedTerms = [...new Set([...prev.matchedTerms, ...terms])];
      }
    }
  }
  return deepest;
}

/** Whitespace-and-punctuation-normalised, space-padded, for whole-word tests. */
function wordSpace(text: string): string {
  return ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
}

/**
 * The depth that may be used to promote THIS claim — the inspection's depth
 * when the claim's own text names something the inspection actually matched,
 * and undefined otherwise.
 *
 * Repository-keyed promotion was the EXTERNAL_MEASURED inflation of run
 * cmtfoj5cy surviving, one class lower, the fix written for it. The depth was
 * looked up by repository alone, so a single match on "personalized pagerank"
 * in one file of a repo promoted every claim citing that repo to
 * CODE_VERIFIED — including "SeCom uses prompt compression to denoise memory
 * retrieval", which the inspection said nothing about. An inspection is
 * evidence for the mechanism it found, not for everything else in the same
 * repository.
 *
 * Deliberately strict: no matched terms recorded means no promotion. An
 * inspection whose provenance was not persisted cannot justify a class, and
 * "we probably read something relevant" is exactly the reasoning this module
 * exists to refuse.
 */
export function promotedDepthFor(
  inspection: RepoInspection | undefined,
  claim: string,
): ArtifactDepth | undefined {
  if (!inspection || inspection.matchedTerms.length === 0) return undefined;
  const hay = wordSpace(claim);
  const cites = inspection.matchedTerms.some((t) => {
    const needle = wordSpace(t).trim();
    if (!needle) return false;
    // A plural in the claim ("pageranks", "graphs") is the same word; anything
    // beyond that is stemming, and stemming is how one generic word starts
    // carrying a verdict.
    return hay.includes(` ${needle} `) || hay.includes(` ${needle}s `);
  });
  return cites ? inspection.depth : undefined;
}

/**
 * Claim ledger: what does the corpus, taken together, say about each claim?
 *
 * Evidence rows are stored per (hypothesis, claim, source) — one row per
 * source. So the system held "claim X, source A, supports" and "claim X,
 * source B, contradicts" as two unrelated facts and never put them side by
 * side. A report could therefore say "3 papers support this" while a fourth
 * row contradicted it, because nothing aggregated across sources for the same
 * claim. Sources were compared to hypotheses, never to each other.
 *
 * This is deliberately a deterministic aggregation, not another judging agent.
 * "Two sources measure this, one shows a regression, none of it is code-backed"
 * is arithmetic over rows we already have; asking a model to re-read and
 * re-decide would add cost and a second chance to hallucinate, for a fact the
 * database already knows.
 */

export type ClaimStance = "CORROBORATED" | "CONTESTED" | "SINGLE_SOURCE" | "UNSUPPORTED";

export interface ClaimSourceRef {
  sourceId: string | null;
  title: string;
  sourceType: string;
  /** False when only the title was ever retrieved — see the evidence guard. */
  contentRead: boolean;
  quote: string | null;
  confidence: number;
}

export interface ClaimLedgerEntry {
  claim: string;
  /** Hypotheses that depend on this claim; the same claim can serve several. */
  hypothesisIds: string[];
  support: ClaimSourceRef[];
  contradict: ClaimSourceRef[];
  /** Mixed or background: related, but settling nothing either way. */
  unresolved: ClaimSourceRef[];
  /** Asserted with no source at all. */
  unsupportedCount: number;
  stance: ClaimStance;
  /**
   * Strongest class any single source could justify for this claim, capped by
   * what was actually read. Never exceeds REPO_CLAIM/PAPER_CLAIM without code
   * inspection, which is a separate step.
   */
  bestEvidenceClass: EvidenceClass | null;
  /** True when at least one supporting source's content was actually read. */
  anyContentRead: boolean;
}

export interface ClaimLedger {
  entries: ClaimLedgerEntry[];
  corroborated: number;
  contested: number;
  singleSource: number;
  unsupported: number;
}

/** Groups claims that differ only in wording, so the ledger aggregates rather than fragments. */
function normalizeClaim(claim: string): string {
  return claim.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function stanceOf(entry: Omit<ClaimLedgerEntry, "stance">): ClaimStance {
  if (entry.support.length === 0 && entry.contradict.length === 0) return "UNSUPPORTED";
  if (entry.contradict.length > 0) return "CONTESTED";
  return entry.support.length >= 2 ? "CORROBORATED" : "SINGLE_SOURCE";
}

export async function buildClaimLedger(runId: string): Promise<ClaimLedger> {
  const [rows, depthByRepo] = await Promise.all([
    prisma.evidence.findMany({
      where: { runId },
      orderBy: { createdAt: "asc" },
      // `url` is needed to resolve a source back to the repository an
      // inspection reported on — the two are matched on "owner/name".
      include: { source: { select: { id: true, title: true, sourceType: true, abstract: true, url: true } } },
    }),
    inspectionDepthByRepo(runId),
  ]);

  const grouped = new Map<string, ClaimLedgerEntry>();

  for (const r of rows) {
    const key = normalizeClaim(r.claim);
    if (!key) continue;

    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        claim: r.claim,
        hypothesisIds: [],
        support: [],
        contradict: [],
        unresolved: [],
        unsupportedCount: 0,
        stance: "UNSUPPORTED",
        bestEvidenceClass: null,
        anyContentRead: false,
      };
      grouped.set(key, entry);
    }
    if (!entry.hypothesisIds.includes(r.hypothesisId)) entry.hypothesisIds.push(r.hypothesisId);

    if (!r.source) {
      // No source at all: an assertion, not evidence, regardless of its label.
      entry.unsupportedCount++;
      continue;
    }

    const contentRead = hasReadableContent(r.source);
    const ref: ClaimSourceRef = {
      sourceId: r.source.id,
      title: r.source.title,
      sourceType: r.source.sourceType,
      contentRead,
      quote: r.quote,
      confidence: r.confidence,
    };

    if (r.supportType === "supports") {
      entry.support.push(ref);
      if (contentRead) entry.anyContentRead = true;
      // A repository this run actually opened and read counts as what was
      // read, not as what its README asserts about itself — but only for the
      // claims the reading actually bears on. See promotedDepthFor.
      const repo = r.source.sourceType === "github" ? repoFullNameOf(r.source.url, r.source.title) : null;
      const inspection = repo ? depthByRepo.get(repo) : undefined;
      const cls = maxEvidenceClassForSource(r.source, promotedDepthFor(inspection, r.claim));
      if (entry.bestEvidenceClass == null || classRank(cls) < classRank(entry.bestEvidenceClass)) {
        entry.bestEvidenceClass = cls;
      }
    } else if (r.supportType === "contradicts") {
      entry.contradict.push(ref);
    } else {
      entry.unresolved.push(ref);
    }
  }

  const entries = [...grouped.values()].map((e) => ({ ...e, stance: stanceOf(e) }));

  return {
    entries,
    corroborated: entries.filter((e) => e.stance === "CORROBORATED").length,
    contested: entries.filter((e) => e.stance === "CONTESTED").length,
    singleSource: entries.filter((e) => e.stance === "SINGLE_SOURCE").length,
    unsupported: entries.filter((e) => e.stance === "UNSUPPORTED").length,
  };
}

/**
 * Renders the ledger for a prompt or report. States what the corpus jointly
 * says about a claim — including disagreement, which the previous
 * hypothesis-vs-hypothesis view could not express at all.
 */
export function renderClaimLedger(ledger: ClaimLedger, limit = 12): string {
  if (ledger.entries.length === 0) return "(no claims recorded)";

  const lines: string[] = [
    `Claim ledger — ${ledger.corroborated} corroborated, ${ledger.contested} contested, ${ledger.singleSource} single-source, ${ledger.unsupported} unsupported:`,
  ];
  // Contested first: disagreement between sources is the most informative and
  // the easiest thing for a narrative summary to quietly drop.
  const ordered = [...ledger.entries].sort((a, b) => {
    const rank = (s: ClaimStance) => (s === "CONTESTED" ? 0 : s === "CORROBORATED" ? 1 : s === "SINGLE_SOURCE" ? 2 : 3);
    return rank(a.stance) - rank(b.stance);
  });

  for (const e of ordered.slice(0, limit)) {
    lines.push("");
    lines.push(`CLAIM [${e.stance}]: ${e.claim.slice(0, 220)}`);
    if (e.support.length) {
      lines.push(
        `  SUPPORT (${e.support.length}): ` +
          e.support.map((s) => `${s.title.slice(0, 60)}${s.contentRead ? "" : " [title only]"}`).join("; "),
      );
    }
    if (e.contradict.length) {
      lines.push(`  CONTRADICT (${e.contradict.length}): ` + e.contradict.map((s) => s.title.slice(0, 60)).join("; "));
    }
    if (e.unresolved.length) {
      lines.push(`  UNRESOLVED (${e.unresolved.length}): ` + e.unresolved.map((s) => s.title.slice(0, 60)).join("; "));
    }
    if (e.unsupportedCount) lines.push(`  ASSERTED WITHOUT SOURCE: ${e.unsupportedCount}`);
    lines.push(
      `  BEST EVIDENCE CLASS: ${e.bestEvidenceClass ?? "none"}${e.anyContentRead ? "" : " (no supporting source's content was read)"}`,
    );
  }
  if (ordered.length > limit) lines.push(`\n… and ${ordered.length - limit} more claim(s).`);
  return lines.join("\n");
}
