/**
 * Audits one run's actually-executed search queries for process-work leakage.
 *
 * Usage: tsx scripts/audit-query-leak.ts <runId>
 *
 * Every validation run from V6 onward has been checked for this by hand, by
 * eyeballing a `SELECT DISTINCT input->>'query'` dump. That is how the V7
 * leak was undercounted and how V10's five leaked strings were nearly missed:
 * a process-work string reads as a plausible research topic unless you are
 * looking for it specifically.
 *
 * This imports the SHIPPED isProcessWork() rather than restating its rules,
 * so it reports what the filter actually does, not what the filter was
 * intended to do. A query flagged here either predates the current filter
 * (the run executed before the fix) or reached the provider through a path
 * that does not call the filter — the second case is a live bug and the whole
 * reason this script exists.
 *
 * READ THIS BEFORE TRUSTING A CLEAN REPORT.
 *
 * literature.ts:138 filters candidates through isProcessWork() *before*
 * dispatch. So for a run executed on the current build, "FILTER-FLAGGED: 0"
 * is a tautology — no such query could have reached a provider in the first
 * place. On its own it is not evidence that the run searched cleanly; it is
 * evidence of nothing at all. The count is only meaningful when the filter
 * has been strengthened *since* the run executed (retrospective check), or
 * when it is non-zero (which proves a bypass path exists).
 *
 * That is the same conflation this whole project keeps re-learning: "we did
 * not detect X" is not "there is no X". A first version of this script
 * printed "No process-work strings reached a provider in this run." on a run
 * that leaked six of them.
 *
 * Hence the second, independent SUSPECT pass below. It does not consult the
 * phrase list at all, so it can flag exactly the leaks the filter is blind
 * to. It is a heuristic and will both over- and under-report — its output is
 * a review queue, not a verdict. The only ground truth is reading the full
 * query list, which is why --all prints it.
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { isProcessWork } from "../src/lib/agents/core/mechanism-terms";

async function main() {
  const runId = process.argv[2];
  if (!runId) {
    console.error("usage: tsx scripts/audit-query-leak.ts <runId>");
    process.exit(1);
  }

  const calls = await prisma.toolCall.findMany({
    where: { runId },
    select: { input: true, toolName: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  const seen = new Map<string, { count: number; tools: Set<string> }>();
  for (const c of calls) {
    const q = (c.input as { query?: unknown } | null)?.query;
    if (typeof q !== "string" || !q.trim()) continue;
    const entry = seen.get(q) ?? { count: 0, tools: new Set<string>() };
    entry.count += 1;
    entry.tools.add(c.toolName);
    seen.set(q, entry);
  }

  const distinct = [...seen.keys()];
  const flagged = distinct.filter((q) => isProcessWork(q));
  const suspects = distinct.filter((q) => !isProcessWork(q) && looksLikeInstruction(q));

  const wasted = (qs: string[]) => qs.reduce((n, q) => n + (seen.get(q)?.count ?? 0), 0);

  console.log(`run:              ${runId}`);
  console.log(`search calls:     ${calls.length}`);
  console.log(`distinct queries: ${distinct.length}`);
  console.log(
    `\nFILTER-FLAGGED:   ${flagged.length} distinct / ${wasted(flagged)} calls` +
      `  ${flagged.length === 0 ? "(0 is a tautology on the current build — see header)" : "(BYPASS PATH or pre-fix run)"}`,
  );
  for (const q of flagged) {
    const e = seen.get(q)!;
    console.log(`  [x${e.count} via ${[...e.tools].join(",")}] ${q}`);
  }

  console.log(
    `\nSUSPECT (filter blind to these): ${suspects.length} distinct / ${wasted(suspects)} calls` +
      `  — heuristic, review by hand`,
  );
  for (const q of suspects) {
    const e = seen.get(q)!;
    console.log(`  [x${e.count}] ${q}`);
  }

  if (process.argv.includes("--all")) {
    console.log("\nALL DISTINCT QUERIES (ground truth — read them):");
    for (const q of distinct.sort()) {
      const mark = isProcessWork(q) ? "F" : looksLikeInstruction(q) ? "?" : " ";
      console.log(`  ${mark} [x${seen.get(q)!.count}] ${q}`);
    }
  }

  process.exit(flagged.length > 0 || suspects.length > 0 ? 1 : 0);
}

/**
 * Structural instruction-detector, deliberately sharing NO vocabulary with
 * isProcessWork()'s phrase list — otherwise it would inherit the same blind
 * spots and confirm rather than challenge it.
 *
 * The signal is shape, not wording: a search topic is a noun phrase
 * ("bitemporal knowledge graph"), while an instruction to the pipeline is a
 * sentence or clause with a finite verb and terminal punctuation. Checked
 * against V11's real queries — it flags "Complete evolution passes and final
 * ranking according to the evidence hierarchy." and leaves
 * "Code-verified implementations of assistant-turn role-tagging and
 * dual-granularity retrieval" alone.
 */
export function looksLikeInstruction(q: string): boolean {
  const t = q.trim();
  // A search box entry does not end in a full stop.
  if (/[.!]$/.test(t)) return true;

  const words = t.split(/\s+/).length;

  // Nouns naming this run's own bookkeeping, not anything in the literature.
  // "candidate" and "evidence" alone are excluded — both occur in genuine
  // topics — so each entry here is a compound specific to the pipeline.
  const internalArtifact =
    /\b(final report|candidate list|source corpus|stored sources|evidence class|evidence hierarch|evidence rows?|falsification criteria|open questions|next steps|failure-mode mapping)\b/i;
  const candidateVerificationCriterion =
    /\bverification\b.*\bcandidate\b.*\b(existing|measured|code-verified|code verified)\b.*\b(proposed )?design\b/i;

  // The keyword-extracted twin of every leaked sentence loses its period and
  // half its words ("Complete evolution passes and final ranking according to
  // the evidence hierarchy." -> "complete evolution passes final ranking
  // according evidence hierarchy"), so the period test alone catches only one
  // of each pair. A leading imperative aimed at the pipeline survives that
  // transformation intact.
  if (/^(complete|exclude|expand|resolve|deduplicate|dedupe|reduce|finalize|assign|document|ensure|verify|confirm|produce|select)\b/i.test(t)) {
    return true;
  }

  return words >= 6 && (internalArtifact.test(t) || candidateVerificationCriterion.test(t));
}

// Only run when invoked as a script. tests/audit-query-leak.test.ts imports
// looksLikeInstruction() from here; without this guard that import also
// executes main(), which hits the database and calls process.exit() out from
// under the test runner.
const invokedDirectly = process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/audit-query-leak.ts");
if (invokedDirectly) {
  main().catch((e) => {
    console.error(e);
    process.exit(2);
  });
}
