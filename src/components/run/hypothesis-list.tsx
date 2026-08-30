"use client";
import { Badge } from "@/components/ui/badge";

interface UiHypothesis {
  id: string;
  title: string;
  summary: string;
  mechanism: string;
  testability: string;
  status: string;
  overallScore: number;
  noveltyScore: number;
  feasibilityScore: number;
  impactScore: number;
  evidenceScore: number;
  confidenceScore: number;
  parentHypothesisIds?: unknown;
  riskLevel: string;
  latestRanking?: { eloScore: number; rank: number } | null;
}

/**
 * Every score column on Hypothesis is `Float @default(0.5)`. A hypothesis
 * that no agent has scored therefore renders as
 * "overall 0.50 · novelty 0.50 · feasibility 0.50 · impact 0.50 · evidence 0.50",
 * which is indistinguishable from a hypothesis the ranking agent examined
 * and rated 0.50 on every axis. The database cannot express "not scored", so
 * the only signal available is that the row still holds the exact default on
 * every axis at once — a scored hypothesis landing on 0.5 five times over is
 * possible but vanishingly unlikely, and calling that "unscored" is a far
 * smaller error than presenting a default as a measurement.
 */
const DEFAULT_SCORE = 0.5;

export function looksUnscored(h: Pick<UiHypothesis, "overallScore" | "noveltyScore" | "feasibilityScore" | "impactScore" | "evidenceScore">): boolean {
  return (
    h.overallScore === DEFAULT_SCORE &&
    h.noveltyScore === DEFAULT_SCORE &&
    h.feasibilityScore === DEFAULT_SCORE &&
    h.impactScore === DEFAULT_SCORE &&
    h.evidenceScore === DEFAULT_SCORE
  );
}

export function HypothesisList({ hypotheses, runIsTerminal }: { hypotheses: UiHypothesis[]; runIsTerminal?: boolean }) {
  if (hypotheses.length === 0) {
    // "No hypotheses yet." reads as "still working on it". For a run that has
    // already ended, zero hypotheses is a result — and the two used to render
    // with the same words.
    return runIsTerminal ? (
      <div className="text-xs text-amber-400/80 p-4">
        This run ended without producing any hypotheses. That is an outcome, not a pending state — check the inspector for failed tasks.
      </div>
    ) : (
      <div className="text-xs text-muted-foreground p-4">No hypotheses yet.</div>
    );
  }
  const sorted = [...hypotheses].sort((a, b) => {
    const ra = a.latestRanking?.rank ?? 99999;
    const rb = b.latestRanking?.rank ?? 99999;
    if (ra !== rb) return ra - rb;
    // An unscored hypothesis sits at the 0.50 default and would otherwise
    // outrank every genuinely-scored hypothesis below 0.50 on the strength of
    // a number nobody computed.
    const ua = looksUnscored(a);
    const ub = looksUnscored(b);
    if (ua !== ub) return ua ? 1 : -1;
    return b.overallScore - a.overallScore;
  });
  return (
    <div className="space-y-2">
      {sorted.map((h) => (
        <div key={h.id} className="border border-border rounded-md p-3 bg-card">
          <div className="flex items-start justify-between gap-2 mb-1">
            <div className="text-sm font-medium tracking-tight">{h.title}</div>
            <div className="flex items-center gap-2">
              {h.latestRanking && (
                <Badge variant="outline" className="mono">
                  rank {h.latestRanking.rank} · elo {h.latestRanking.eloScore.toFixed(0)}
                </Badge>
              )}
              <Badge variant={h.status === "selected" ? "primary" : h.status === "evolved" ? "success" : "muted"}>
                {h.status}
              </Badge>
              <Badge variant={h.riskLevel === "high" ? "danger" : h.riskLevel === "medium" ? "warning" : "outline"}>
                risk: {h.riskLevel}
              </Badge>
            </div>
          </div>
          <div className="text-xs text-muted-foreground">{h.summary}</div>
          <div className="text-xs text-muted-foreground mt-1.5">
            <span className="text-foreground/70 mono uppercase tracking-wider">mechanism: </span>
            {h.mechanism}
          </div>
          <div className="text-xs text-muted-foreground mt-1.5">
            <span className="text-foreground/70 mono uppercase tracking-wider">testability: </span>
            {h.testability}
          </div>
          <div className="mt-2 flex items-center gap-3 mono text-[10px] text-muted-foreground">
            {looksUnscored(h) ? (
              <span
                className="text-amber-400/80"
                title="Every score column is still at its 0.50 database default — no agent has scored this hypothesis. Shown as unscored rather than as five 0.50 measurements."
              >
                not scored yet — all axes still at the 0.50 default
              </span>
            ) : (
              <>
                <span>overall {h.overallScore.toFixed(2)}</span>
                <span>·</span>
                <span>novelty {h.noveltyScore.toFixed(2)}</span>
                <span>·</span>
                <span>feasibility {h.feasibilityScore.toFixed(2)}</span>
                <span>·</span>
                <span>impact {h.impactScore.toFixed(2)}</span>
                <span>·</span>
                <span>evidence {h.evidenceScore.toFixed(2)}</span>
              </>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
