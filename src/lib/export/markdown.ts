import { prisma } from "@/lib/db/prisma";

export interface MarkdownBundle {
  filename: string;
  markdown: string;
}

/**
 * The state of a run and its report AT EXPORT TIME, as opposed to at report-
 * generation time.
 *
 * FinalReport.markdown is frozen when MetaReviewAgent writes it. Its own
 * "## Completion status — Run status: `running`" line is therefore whatever
 * the run's status was at that instant, and the export shipped it verbatim
 * however long afterwards. A run that generated a report at the budget limit
 * and then went on to `failed` or `cancelled` exported a document asserting
 * it was still running — and a reader has no way to tell a stale status line
 * from a current one, because both render identically.
 *
 * These are also the fields written to FinalReport as structured columns and
 * never rendered into the markdown at all: `completionCriteriaPassed` has no
 * read path in either exporter, exactly like `rejectionReason` had no read
 * path out of the Hindsight metadata index.
 */
export interface ExportProvenance {
  runId: string;
  reportCreatedAt: Date;
  reportCount: number;
  runStatusAtExport: string;
  runCompletedAt: Date | null;
  completionCriteriaPassed: boolean;
  completionConfidence: number;
  /** True when the run reached a terminal state after this report was written — the report's own status lines are stale. */
  runChangedAfterReport: boolean;
  /** True when a newer FinalReport row exists for this run than the one being exported. */
  supersededByNewerReport: boolean;
}

const TERMINAL_CLEAN = new Set(["completed"]);

export async function collectExportProvenance(runId: string): Promise<{
  provenance: ExportProvenance;
  report: { id: string; title: string; markdown: string; createdAt: Date };
}> {
  const [report, run, reportCount] = await Promise.all([
    prisma.finalReport.findFirst({ where: { runId }, orderBy: { createdAt: "desc" } }),
    prisma.researchRun.findUnique({
      where: { id: runId },
      select: { status: true, completedAt: true, completionConfidence: true },
    }),
    prisma.finalReport.count({ where: { runId } }),
  ]);
  if (!report) throw new Error("No final report exists for this run yet.");
  if (!run) throw new Error(`Run ${runId} no longer exists — refusing to export a report with no run to attribute it to.`);

  return {
    report,
    provenance: {
      runId,
      reportCreatedAt: report.createdAt,
      reportCount,
      runStatusAtExport: run.status,
      runCompletedAt: run.completedAt,
      completionCriteriaPassed: report.completionCriteriaPassed,
      completionConfidence: report.completionConfidence,
      runChangedAfterReport: run.completedAt !== null && run.completedAt.getTime() > report.createdAt.getTime(),
      // findFirst takes the newest, so this exporter never ships a superseded
      // one; the flag records that earlier reports exist and are not in here.
      supersededByNewerReport: false,
    },
  };
}

/**
 * The banner prepended to every export. Always present, in every state —
 * a warning that only appears when something is wrong is a warning a reader
 * learns to stop looking for, and its absence then reads as reassurance
 * rather than as "this build did not check".
 */
export function renderExportProvenance(p: ExportProvenance): string {
  const lines: string[] = [];
  lines.push("> **Export provenance** — read this before the report below.");
  lines.push(">");
  lines.push(`> - Exported: \`${new Date().toISOString()}\``);
  lines.push(`> - Report written: \`${p.reportCreatedAt.toISOString()}\`${p.reportCount > 1 ? ` (newest of ${p.reportCount} reports for this run; the others are not included)` : ""}`);
  lines.push(`> - **Run status at export time: \`${p.runStatusAtExport}\`**${p.runCompletedAt ? ` (ended \`${p.runCompletedAt.toISOString()}\`)` : ""}`);
  lines.push(
    `> - Completion criteria passed: \`${p.completionCriteriaPassed}\` · completion confidence: \`${(p.completionConfidence * 100).toFixed(0)}%\``,
  );
  if (!TERMINAL_CLEAN.has(p.runStatusAtExport)) {
    lines.push(
      `> - ⚠️ This run did not reach a clean \`completed\` state. Its conclusions describe what this run managed to do, ` +
        `not what is true — any statement reading as "nothing exists for X" is a statement about this run's coverage.`,
    );
  }
  if (!p.completionCriteriaPassed) {
    lines.push(
      `> - ⚠️ The run's own completion criteria were **not** met. This field is stored on the report and has never been ` +
        `rendered into the report body, so a reader of the markdown alone could not see it.`,
    );
  }
  if (p.runChangedAfterReport) {
    lines.push(
      `> - ⚠️ The run reached its terminal state **after** this report was written. Any "Run status" or "Completion status" ` +
        `line inside the report body is stale; the line above is the current one.`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Build the markdown export for a run. Uses the most recent FinalReport row's
 * markdown (already authored by MetaReviewAgent with full structure), prefixed
 * with the export-time provenance banner — see ExportProvenance.
 */
export async function buildRunMarkdown(runId: string): Promise<MarkdownBundle> {
  const { report, provenance } = await collectExportProvenance(runId);
  const filename = `researchos-run-${runId.slice(0, 10)}.md`;
  return { filename, markdown: `${renderExportProvenance(provenance)}\n${report.markdown}` };
}
