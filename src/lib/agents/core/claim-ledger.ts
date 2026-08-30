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
 * undone by another that did not.
 */
export async function inspectionDepthByRepo(runId: string): Promise<Map<string, ArtifactDepth>> {
  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "VerificationAgent" },
    select: { output: true },
  });

  const deepest = new Map<string, ArtifactDepth>();
  for (const t of tasks) {
    const inspections = (t.output as { codeInspections?: unknown } | null)?.codeInspections;
    if (!Array.isArray(inspections)) continue;
    for (const i of inspections) {
      if (!i || typeof i !== "object") continue;
      const { repo, depth } = i as { repo?: unknown; depth?: unknown };
      if (typeof repo !== "string" || typeof depth !== "string") continue;
      if (!ARTIFACT_DEPTHS.includes(depth as ArtifactDepth)) continue;
      const d = depth as ArtifactDepth;
      const prev = deepest.get(repo);
      if (!prev || ARTIFACT_DEPTHS.indexOf(d) > ARTIFACT_DEPTHS.indexOf(prev)) deepest.set(repo, d);
    }
  }
  return deepest;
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
      // read, not as what its README asserts about itself.
      const repo = r.source.sourceType === "github" ? repoFullNameOf(r.source.url, r.source.title) : null;
      const cls = maxEvidenceClassForSource(r.source, repo ? depthByRepo.get(repo) : undefined);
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
