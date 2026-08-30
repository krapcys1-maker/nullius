/**
 * Audits one completed run against its own database rows.
 *
 * Usage: tsx scripts/audit-run.ts <runId> [--all]
 *
 * WHY THIS EXISTS. A five-agent audit of all 19,319 lines found ~60 defects.
 * It could not have found the one that mattered most in run cmtfoj5cy: the
 * claim ledger promoted eighteen architectural descriptions to
 * EXTERNAL_MEASURED, because a repository containing benchmark files was
 * treated as a measurement of every claim citing it. In the source that logic
 * reads correctly. It is only wrong against the data it produced.
 *
 * That defect was found by reading the run's output by hand and noticing the
 * report disagreed with itself — the model's per-target rationales said "no
 * EXTERNAL_MEASURED result was extracted" while the ledger beside them showed
 * eighteen. Hand-reading only happens when something prompts it, which means
 * the check that catches the most expensive class of defect ran by luck.
 *
 * Every check below is a consistency question the database can answer for
 * free: does what the run CLAIMED match what it DID? Runs cost money;
 * this costs nothing and should run after every one of them.
 *
 * Exit code 1 if any check fails, so it can gate acceptance of a run.
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { isProcessWork } from "../src/lib/agents/core/mechanism-terms";
import { repoFullNameOf } from "../src/lib/sources/code-inspection";
// The same number both budget guards use — the raw sum counts unknown-cost
// calls as free, so the audit and the gate would disagree about what a run cost.
import { getModelCostUsd } from "../src/lib/runs/service";

export interface Finding {
  check: string;
  severity: "CRITICAL" | "HIGH" | "INFO";
  detail: string;
  examples: string[];
}

export const findings: Finding[] = [];
const notes: string[] = [];

/** For tests that exercise a single check in isolation. */
export function _resetAuditFindings(): void {
  findings.length = 0;
  notes.length = 0;
}

function fail(check: string, severity: Finding["severity"], detail: string, examples: string[] = []) {
  findings.push({ check, severity, detail, examples });
}

/**
 * A claim graded above REPO_CLAIM must trace to a repository this run actually
 * opened deeply enough to justify it. This is the check that would have caught
 * the EXTERNAL_MEASURED inflation the day it happened.
 */
async function checkEvidenceClassIsEarned(runId: string) {
  const report = await prisma.finalReport.findFirst({
    where: { runId },
    orderBy: { createdAt: "desc" },
    select: { json: true },
  });
  if (!report) return notes.push("no final report — evidence-class check skipped");

  const ledger = (report.json as { claimLedger?: { entries?: { claim: string; bestEvidenceClass: string | null }[] } })
    ?.claimLedger?.entries ?? [];
  if (ledger.length === 0) return notes.push("claim ledger empty — evidence-class check skipped");

  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "VerificationAgent" },
    select: { output: true },
  });
  const depths = new Set<string>();
  for (const t of tasks) {
    const ins = (t.output as { codeInspections?: { depth?: string }[] } | null)?.codeInspections;
    if (Array.isArray(ins)) for (const i of ins) if (i?.depth) depths.add(i.depth);
  }

  // Nothing in the pipeline extracts a measured result and ties it to a claim,
  // so EXTERNAL_MEASURED cannot currently be earned at all.
  const measured = ledger.filter((e) => e.bestEvidenceClass === "EXTERNAL_MEASURED");
  if (measured.length > 0) {
    fail(
      "evidence-class-earned",
      "CRITICAL",
      `${measured.length} claim(s) graded EXTERNAL_MEASURED. Nothing in this pipeline extracts a measured ` +
        `result and ties it to a claim; a repository containing benchmark files is not a measurement of ` +
        `every claim citing it.`,
      measured.slice(0, 5).map((e) => e.claim.slice(0, 110)),
    );
  }

  const codeVerified = ledger.filter((e) => e.bestEvidenceClass === "CODE_VERIFIED");
  if (codeVerified.length > 0 && !depths.has("CODE_INSPECTED") && !depths.has("BENCHMARK_FOUND")) {
    fail(
      "evidence-class-earned",
      "CRITICAL",
      `${codeVerified.length} claim(s) graded CODE_VERIFIED, but no inspection in this run reached ` +
        `CODE_INSPECTED or deeper. The class asserts code was read; nothing read any.`,
      codeVerified.slice(0, 5).map((e) => e.claim.slice(0, 110)),
    );
  }
}

/**
 * The report's prose and the ledger built beside it must agree. Their
 * disagreement is what exposed the inflation above, and it is checkable.
 */
async function checkReportAgreesWithLedger(runId: string) {
  const report = await prisma.finalReport.findFirst({
    where: { runId },
    orderBy: { createdAt: "desc" },
    select: { json: true, markdown: true },
  });
  if (!report) return;

  const j = report.json as {
    claimLedger?: { entries?: { bestEvidenceClass: string | null }[] };
    targetFindings?: { target: string; rationale: string }[];
  };
  const classes = new Set((j?.claimLedger?.entries ?? []).map((e) => e.bestEvidenceClass).filter(Boolean) as string[]);

  for (const t of j?.targetFindings ?? []) {
    for (const cls of ["CODE_VERIFIED", "EXTERNAL_MEASURED"]) {
      const deniesIt = new RegExp(`no\\s[^.]{0,60}${cls}`, "i").test(t.rationale);
      if (deniesIt && classes.has(cls)) {
        fail(
          "report-self-consistency",
          "CRITICAL",
          `Target "${t.target}" states no ${cls} was obtained, but the claim ledger in the same report ` +
            `contains ${cls} entries. One of the two is wrong and a reader cannot tell which.`,
          [t.rationale.slice(0, 160)],
        );
      }
    }
  }
}

/** A provider reported as searched must have actually issued queries that were answered. */
async function checkCoverageMatchesToolCalls(runId: string) {
  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "LiteratureRetrievalAgent" },
    select: { output: true },
  });

  const completed = new Set<string>();
  for (const t of tasks) {
    const cov = (t.output as { providerCoverage?: { provider: string; completed?: boolean }[] } | null)?.providerCoverage;
    if (Array.isArray(cov)) for (const c of cov) if (c.completed) completed.add(c.provider);
  }

  for (const provider of completed) {
    const answered = await prisma.toolCall.count({
      where: { runId, toolName: `${provider}.search`, error: null },
    });
    if (answered === 0) {
      const total = await prisma.toolCall.count({ where: { runId, toolName: `${provider}.search` } });
      fail(
        "coverage-vs-reality",
        "CRITICAL",
        `Provider "${provider}" is recorded as completed, but not one of its ${total} call(s) returned ` +
          `without an error. A no-candidates conclusion resting on this coverage is unsupportable.`,
      );
    }
  }
}

/** A failed provider call recorded as a clean one is invisible to every audit query. */
async function checkNoSilentToolFailures(runId: string) {
  const calls = await prisma.toolCall.findMany({
    where: { runId, error: null },
    select: { toolName: true, output: true },
  });
  const silent = calls.filter((c) => {
    const f = (c.output as { failures?: unknown } | null)?.failures;
    return Array.isArray(f) && f.length > 0;
  });
  if (silent.length > 0) {
    fail(
      "silent-tool-failure",
      "CRITICAL",
      `${silent.length} tool call(s) carry a failure in their output but have error = NULL. ` +
        `"How many calls failed" answers zero for these.`,
      [...new Set(silent.map((c) => c.toolName))].slice(0, 5),
    );
  }
}

/** Repositories retrieved and never opened are why a claim stays at REPO_CLAIM. */
async function checkRetrievedReposWereOpened(runId: string) {
  const sources = await prisma.sourceDocument.findMany({
    where: { runId, sourceType: "github" },
    select: { title: true, url: true },
  });
  if (sources.length === 0) return;

  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "VerificationAgent" },
    select: { output: true },
  });
  const opened = new Set<string>();
  for (const t of tasks) {
    const ins = (t.output as { codeInspections?: { repo?: string }[] } | null)?.codeInspections;
    if (Array.isArray(ins)) for (const i of ins) if (i?.repo) opened.add(i.repo);
  }

  const unopened = sources
    .map((s) => repoFullNameOf(s.url, s.title))
    .filter((r): r is string => Boolean(r) && !opened.has(r as string));

  if (unopened.length > 0) {
    const pct = Math.round((unopened.length / sources.length) * 100);
    fail(
      "unopened-repositories",
      unopened.length === sources.length ? "CRITICAL" : "INFO",
      `${unopened.length} of ${sources.length} retrieved repositories (${pct}%) were never opened. ` +
        `An unopened repository can support REPO_CLAIM and nothing more, so any statement about what its ` +
        `code does or does not do is unfounded.`,
      unopened.slice(0, 6),
    );
  }
}

/** Process prose reaching a provider wastes the search budget and pollutes the corpus. */
async function checkNoProcessWorkDispatched(runId: string) {
  const calls = await prisma.toolCall.findMany({
    where: { runId },
    select: { input: true },
  });
  const queries = [
    ...new Set(
      calls
        .map((c) => (c.input as { query?: unknown } | null)?.query)
        .filter((q): q is string => typeof q === "string"),
    ),
  ];
  const leaked = queries.filter((q) => isProcessWork(q));
  if (leaked.length > 0) {
    fail(
      "process-work-dispatched",
      "HIGH",
      `${leaked.length} of ${queries.length} distinct queries are pipeline todo items, not search topics. ` +
        `(A zero here is weak evidence: the same filter runs before dispatch, so it can only catch a bypass.)`,
      leaked.slice(0, 5),
    );
  }
}

/** Spend that was never recorded is spend both budget guards are blind to. */
export async function checkCostIsFullyAccounted(runId: string) {
  const unknown = await prisma.modelCall.count({ where: { runId, estimatedCostUsd: null } });
  const total = await prisma.modelCall.count({ where: { runId } });
  if (unknown === 0) return;

  // Any unaccounted call on a capped run is HIGH, not INFO.
  //
  // The 10% band graded a run with 9% of its calls carrying no cost as INFO,
  // and the exit code counts only critical + high — so a run whose budget gate
  // was blind to nearly a tenth of its own spend gated clean and was accepted.
  // The cap is the promise this run cost at most $X; the promise is only as
  // good as the sum it is checked against, and every one of these calls is
  // missing from that sum. On an uncapped run nothing is being violated, so the
  // band still applies there.
  const run = await prisma.researchRun.findUnique({ where: { id: runId }, select: { maxModelCostUsd: true } });
  const capped = run?.maxModelCostUsd != null;
  fail(
    "cost-accounting",
    capped || unknown > total * 0.1 ? "HIGH" : "INFO",
    `${unknown} of ${total} model call(s) recorded no cost. Each still consumed input tokens on the ` +
      `provider's side; both the in-run gate and the external guard read the same sum.` +
      (capped ? ` This run is capped at $${run!.maxModelCostUsd!.toFixed(4)}, so that cap was enforced against an incomplete total.` : ""),
  );
}

/**
 * A source cited in support of a claim must have had its content retrieved.
 *
 * A title tells you a work exists and what its authors called it. Inferring
 * what it measured or implemented from the title alone is how a paper became
 * EXTERNAL_MEASURED with `abstract: null` in an earlier run — right by luck.
 */
async function checkCitedSourcesWereRead(runId: string) {
  const rows = await prisma.evidence.findMany({
    where: { runId, supportType: { in: ["supports", "contradicts"] } },
    select: { claim: true, source: { select: { title: true, abstract: true } } },
  });
  const titleOnly = rows.filter((r) => r.source && (r.source.abstract ?? "").trim().length < 120);
  if (titleOnly.length > 0) {
    fail(
      "cited-source-unread",
      titleOnly.length > rows.length / 2 ? "HIGH" : "INFO",
      `${titleOnly.length} of ${rows.length} supporting/contradicting claim(s) cite a source whose text was ` +
        `never retrieved. Nothing in a title can support or contradict a claim.`,
      [...new Set(titleOnly.map((r) => r.source!.title))].slice(0, 5),
    );
  }
}

/** Every hypothesis and source the report names must exist in this run. */
async function checkReportCitesRealRows(runId: string) {
  const report = await prisma.finalReport.findFirst({
    where: { runId },
    orderBy: { createdAt: "desc" },
    select: { json: true },
  });
  if (!report) return;
  const j = report.json as { bestHypothesis?: { id?: string } };
  const bestId = j?.bestHypothesis?.id;
  if (!bestId) return;

  const exists = await prisma.hypothesis.count({ where: { id: bestId, runId } });
  if (exists === 0) {
    fail(
      "report-cites-phantom-row",
      "CRITICAL",
      `The report's best hypothesis id "${bestId}" does not exist in this run. The database's "selected" ` +
        `hypothesis and the report's headline answer are then two different things, with nothing saying so.`,
    );
  }
}

/** One run must produce one final report; more than one means a paid re-run. */
async function checkSingleFinalReport(runId: string) {
  const n = await prisma.finalReport.count({ where: { runId } });
  if (n > 1) {
    fail(
      "duplicate-final-report",
      "HIGH",
      `${n} final reports for one run. Each is a separate paid MetaReview call, and a reader has no way to ` +
        `know which is current.`,
    );
  }
}

/**
 * Ranking rows accumulate across passes and are never superseded, so a report
 * reading "rank 1..10" can be splicing three mutually obsolete tournaments.
 */
async function checkRankingsAreOnePass(runId: string) {
  const rows = await prisma.ranking.findMany({ where: { runId }, select: { rank: true } });
  if (rows.length === 0) return;
  const rank1 = rows.filter((r) => r.rank === 1).length;
  if (rank1 > 1) {
    fail(
      "rankings-from-multiple-passes",
      "HIGH",
      `${rows.length} ranking rows contain ${rank1} separate rank-1 entries, i.e. ${rank1} different ` +
        `tournaments. A report reading them in rank order mixes superseded results as one list.`,
    );
  }
}

/**
 * A run that produced a report while a required provider had failed is making
 * claims about a corpus it could not assemble.
 */
async function checkNoConclusionOnFailedProvider(runId: string) {
  const report = await prisma.finalReport.findFirst({
    where: { runId },
    orderBy: { createdAt: "desc" },
    select: { json: true },
  });
  if (!report) return;
  const cov = (report.json as { sourceCoverage?: { complete?: boolean; failedProviders?: string[]; verdict?: string } })
    ?.sourceCoverage;
  if (!cov) return notes.push("report has no sourceCoverage block — provider check skipped");

  const verdict = (report.json as { candidateVerdict?: string })?.candidateVerdict ?? "";
  const negative = ["ZERO_QUALIFYING_CANDIDATES", "NO_CANDIDATES_IN_SEARCHED_SOURCES"].includes(verdict);
  if (negative && cov.complete === false) {
    fail(
      "negative-verdict-on-incomplete-coverage",
      "CRITICAL",
      `Verdict "${verdict}" asserts something about the world, but coverage is incomplete ` +
        `(failed: ${(cov.failedProviders ?? []).join(", ") || "none listed"}). That claim is about our search.`,
    );
  }
}

/** An iteration that produced no durable row bought nothing. */
export async function checkIterationsDidWork(runId: string) {
  // Every session, summed — and ordered, like every other query here.
  //
  // This used to be `findFirst` with no `orderBy`, comparing ONE session's
  // iterationCount against ALL of the run's tasks. A run is resumed by pausing,
  // by a follow-up message, and by the stale-session scan, and each resume can
  // mint a session. So on any resumed run the denominator was one session's
  // iterations while the numerator was every session's tasks: the ratio was
  // inflated by exactly the factor that makes this check interesting, and it
  // could not fire on the runs it was written for. Which session `findFirst`
  // returned was also unspecified, so the number moved on its own.
  const sessions = await prisma.agentSession.findMany({
    where: { runId },
    orderBy: { createdAt: "desc" },
    select: { iterationCount: true },
  });
  const iterations = sessions.reduce((sum, s) => sum + s.iterationCount, 0);
  const tasks = await prisma.agentTask.count({ where: { runId, status: { in: ["completed", "failed"] } } });
  if (iterations === 0) return;
  if (tasks < iterations * 0.5) {
    fail(
      "iterations-without-work",
      "HIGH",
      `${iterations} iterations across ${sessions.length} session(s) produced only ${tasks} finished tasks. ` +
        `Iterations that dispatch nothing still count against the budget that ends the run.`,
    );
  }
}

/**
 * The audit must prove there is something to audit before it says anything is fine.
 *
 * Every other check here is a FALSIFIER: it looks for a contradiction and stays
 * quiet when it finds none. Nine of them return early on absent data, three of
 * those without even a note. So a run that died at iteration 1, or is still
 * running, or produced no report at all, tripped nothing — and the script
 * printed "All checks passed. This run's conclusions are consistent with its
 * own record." and exited 0.
 *
 * That is this project's own disease in the tool built to detect it, and it is
 * the worst possible place for it: this is the gate on whether real money gets
 * spent, so a false clean is the most expensive output it can produce.
 *
 * These are PRECONDITIONS, not falsifiers. They assert presence.
 */
async function checkThereIsSomethingToAudit(runId: string, status: string) {
  const TERMINAL = ["completed", "completed_with_limit", "failed", "cancelled"];
  if (!TERMINAL.includes(status)) {
    fail(
      "run-not-terminal",
      "CRITICAL",
      `Run status is "${status}". An audit of a run that has not finished says nothing about the run that ` +
        `will finish; do not read a clean result here as clearance to trust it.`,
    );
  }

  const [reports, tasks, sources] = await Promise.all([
    prisma.finalReport.count({ where: { runId } }),
    prisma.agentTask.count({ where: { runId, status: { in: ["completed", "failed"] } } }),
    prisma.sourceDocument.count({ where: { runId } }),
  ]);

  if (reports === 0) {
    fail(
      "no-final-report",
      "CRITICAL",
      `No final report. Seven of the checks below read the report and silently pass without it, so their ` +
        `silence is absence of data, not absence of problems.`,
    );
  }
  if (tasks === 0) {
    fail("no-work-done", "CRITICAL", `No task finished. There is nothing here to be consistent with.`);
  }
  if (sources === 0) {
    fail(
      "no-sources-retrieved",
      "CRITICAL",
      `Zero source documents. Any conclusion this run reached was reached over an empty corpus.`,
    );
  }
}

async function auditRun(runId: string) {
  const run = await prisma.researchRun.findUnique({
    where: { id: runId },
    select: { status: true, error: true, createdAt: true },
  });
  if (!run) {
    console.error(`run ${runId} not found`);
    process.exit(2);
  }

  findings.length = 0;
  notes.length = 0;

  await checkThereIsSomethingToAudit(runId, run.status);
  await checkEvidenceClassIsEarned(runId);
  await checkReportAgreesWithLedger(runId);
  await checkCoverageMatchesToolCalls(runId);
  await checkNoSilentToolFailures(runId);
  await checkRetrievedReposWereOpened(runId);
  await checkNoProcessWorkDispatched(runId);
  await checkCostIsFullyAccounted(runId);
  await checkCitedSourcesWereRead(runId);
  await checkReportCitesRealRows(runId);
  await checkSingleFinalReport(runId);
  await checkRankingsAreOnePass(runId);
  await checkNoConclusionOnFailedProvider(runId);
  await checkIterationsDidWork(runId);

  const cost = await getModelCostUsd(runId);
  console.log(`\n${"=".repeat(72)}`);
  console.log(`run ${runId}  ${run.status}  ${run.error ?? "-"}  ${cost.toFixed(3)}`);
  console.log("=".repeat(72));

  const critical = findings.filter((f) => f.severity === "CRITICAL");
  const high = findings.filter((f) => f.severity === "HIGH");

  for (const f of findings) {
    console.log(`\n[${f.severity}] ${f.check}`);
    console.log(`  ${f.detail}`);
    for (const e of f.examples) console.log(`    - ${e}`);
  }
  for (const n of notes) console.log(`\n[note] ${n}`);

  if (findings.length === 0) {
    console.log("\nAll checks passed. This run's conclusions are consistent with its own record.");
  } else {
    console.log(`\n${critical.length} critical, ${high.length} high, ${findings.length} total.`);
  }
  return critical.length + high.length;
}

async function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error("usage: tsx scripts/audit-run.ts <runId> | --all");
    process.exit(1);
  }

  let ids: string[];
  if (arg === "--all") {
    const runs = await prisma.researchRun.findMany({
      where: { finalReports: { some: {} } },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { id: true },
    });
    ids = runs.map((r) => r.id);
  } else {
    ids = [arg];
  }

  let bad = 0;
  for (const id of ids) bad += await auditRun(id);
  process.exit(bad > 0 ? 1 : 0);
}

// Only when executed as a script: tests import the individual checks, and an
// unconditional main() with no argv calls process.exit(1) and takes the test
// runner down with it. Same guard scripts/cost-guard.ts already uses.
const entry = (process.argv[1] ?? "").replace(/\\/g, "/");
if (/\/audit-run\.[cm]?ts$/.test(entry)) {
  main()
    .catch((e) => {
      console.error(e);
      process.exit(2);
    })
    .finally(() => prisma.$disconnect());
}
