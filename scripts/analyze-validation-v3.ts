/**
 * Read-only forensic report for validation run #3.
 *
 * Every number the final report quotes must come from durable execution
 * state — ToolCall rows, AgentTask outputs, Evidence rows, AgentEvents — not
 * from any agent's prose about what it did. That distinction is the whole
 * point of the run: a previous report claimed GitHub search "ran 0 times"
 * because a log file was grepped instead of the database.
 *
 * Usage: pnpm tsx scripts/analyze-validation-v3.ts <runId>
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

function h(title: string) {
  console.log("\n" + "=".repeat(64) + "\n" + title + "\n" + "=".repeat(64));
}

async function main() {
  const runId = process.argv[2];
  if (!runId) {
    console.error("usage: pnpm tsx scripts/analyze-validation-v3.ts <runId>");
    process.exit(1);
  }

  const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: runId } });
  const spend = await prisma.modelCall.aggregate({
    where: { runId },
    _sum: { estimatedCostUsd: true, promptTokens: true, completionTokens: true },
    _count: true,
  });

  h("1-3. RUN / SPEND / STATUS");
  console.log("runId:", run.id);
  console.log("status:", run.status);
  console.log("error:", run.error ?? "(none)");
  console.log("started:", run.startedAt?.toISOString(), "completed:", run.completedAt?.toISOString());
  const mins =
    run.startedAt && run.completedAt
      ? ((run.completedAt.getTime() - run.startedAt.getTime()) / 60000).toFixed(1)
      : "(running)";
  console.log("runtime(min):", mins, "/ cap", run.maxRuntimeMinutes);
  console.log(
    "spend: $" + (spend._sum.estimatedCostUsd ?? 0).toFixed(4),
    "/ cap $" + run.maxModelCostUsd,
    `(${spend._count} model calls, ${spend._sum.promptTokens ?? 0} in / ${spend._sum.completionTokens ?? 0} out)`,
  );

  const sessions = await prisma.agentSession.findMany({ where: { runId }, select: { id: true, iterationCount: true, status: true } });
  console.log("sessions:", JSON.stringify(sessions), "/ maxIterations", run.maxIterations);

  h("5-6. PLANNED vs EXECUTED QUERIES (durable ToolCall log)");
  const planned = ((run.constraints as any)?.retrievalPlan?.queries ?? []) as string[];
  const toolCalls = await prisma.toolCall.findMany({
    where: { runId },
    select: { toolName: true, input: true, output: true, error: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  const searches = toolCalls.filter((t) => t.toolName.endsWith(".search"));
  const byProvider = new Map<string, { ok: number; fail: number; queries: Set<string>; errors: string[] }>();
  for (const t of searches) {
    const p = t.toolName.split(".")[0];
    if (!byProvider.has(p)) byProvider.set(p, { ok: 0, fail: 0, queries: new Set(), errors: [] });
    const e = byProvider.get(p)!;
    if (!t.error) e.ok++;
    else {
      e.fail++;
      e.errors.push(t.error.slice(0, 120));
    }
    const q = (t.input as any)?.query;
    if (typeof q === "string") e.queries.add(q.toLowerCase().trim());
  }
  console.log("planned queries in frozen plan:", planned.length);
  planned.forEach((q, i) => console.log(`  P${i + 1}. ${q}`));
  console.log("\nexecuted search calls (total):", searches.length);
  for (const [p, e] of byProvider) {
    console.log(`  ${p}: ${e.ok} ok / ${e.fail} failed, ${e.queries.size} distinct queries`);
    for (const err of [...new Set(e.errors)].slice(0, 3)) console.log(`      ! ${err}`);
  }
  const executedNorm = new Set([...byProvider.values()].flatMap((e) => [...e.queries]));
  const plannedRun = planned.filter((q) => executedNorm.has(q.toLowerCase().trim()));
  console.log(`\nplanned queries actually issued: ${plannedRun.length}/${planned.length}`);
  const unplanned = [...executedNorm].filter((q) => !planned.some((p) => p.toLowerCase().trim() === q));
  console.log(`queries issued that were NOT in the frozen plan (follow-ups/variants): ${unplanned.length}`);
  unplanned.slice(0, 25).forEach((q) => console.log("  +", q));

  h("9-10. INQUIRY LOOP: follow-ups requested vs executed");
  const recos = await prisma.agentEvent.findMany({
    where: { runId, eventType: "recommendation" },
    select: { agentName: true, message: true, payload: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  let requested = 0,
    executedFollowUps = 0;
  for (const r of recos) {
    const qs = ((r.payload as any)?.queries ?? []) as unknown[];
    const list = qs.filter((q): q is string => typeof q === "string");
    const done = list.filter((q) => executedNorm.has(q.toLowerCase().trim()));
    requested += list.length;
    executedFollowUps += done.length;
    console.log(
      `  [${r.agentName}] target=${(r.payload as any)?.target} queries=${list.length} executed=${done.length}`,
    );
    list.forEach((q) => console.log(`      ${executedNorm.has(q.toLowerCase().trim()) ? "✓" : "·"} ${q}`));
  }
  console.log(`\nfollow-up queries requested: ${requested}, executed: ${executedFollowUps}`);

  h("7. PROVIDER COVERAGE (as recorded by retrieval passes)");
  const litTasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "LiteratureRetrievalAgent" },
    select: { status: true, output: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  litTasks.forEach((t, i) => {
    const o = (t.output ?? {}) as any;
    console.log(
      `  pass ${i + 1} [${t.status}]: retrieved=${o.retrieved} storedNew=${o.storedNew} dup=${o.duplicateCount} irrelevant=${o.irrelevantCount} skippedAsCovered=${JSON.stringify(o.skippedAsCovered ?? [])}`,
    );
    if (o.providerCoverage) console.log("      coverage:", JSON.stringify(o.providerCoverage));
    if (o.sourceFailures?.length) console.log("      failures:", JSON.stringify(o.sourceFailures).slice(0, 300));
  });

  h("8. EVIDENCE DEPTH — sources stored, content actually read");
  const docs = await prisma.sourceDocument.findMany({
    where: { runId },
    select: { sourceType: true, title: true, abstract: true, url: true, doi: true },
  });
  const depth = new Map<string, { total: number; withContent: number }>();
  for (const d of docs) {
    const k = d.sourceType;
    if (!depth.has(k)) depth.set(k, { total: 0, withContent: 0 });
    const e = depth.get(k)!;
    e.total++;
    if ((d.abstract ?? "").trim().length >= 120) e.withContent++;
  }
  console.log("SOURCE_SEARCHED / stored by provider (withContent = readable, >=120 chars):");
  for (const [k, v] of depth) console.log(`  ${k}: ${v.total} stored, ${v.withContent} with readable content`);
  const ghDocs = docs.filter((d) => d.sourceType === "github");
  console.log("\nREPO_DISCOVERED (github docs):", ghDocs.length);
  ghDocs.slice(0, 20).forEach((d) => console.log(`  - ${d.title} | readme=${(d.abstract ?? "").trim().length >= 120} | ${d.url}`));

  h("19. CODE INSPECTION (SOURCE_FILE_INSPECTED)");
  const verTasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "VerificationAgent" },
    select: { status: true, output: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  verTasks.forEach((t, i) => {
    const o = (t.output ?? {}) as any;
    console.log(
      `  verification pass ${i + 1} [${t.status}]: evidence=${o.evidenceCreated} contradictions=${o.contradictions} unsupported=${o.unsupported} downgraded=${o.downgradedClaims}`,
    );
    for (const ci of (o.codeInspections ?? []) as any[]) {
      console.log(`      inspect ${ci.repo}: outcome=${ci.outcome} depth=${ci.depth} matches=${ci.matches?.length ?? 0}`);
      for (const m of (ci.matches ?? []).slice(0, 4)) console.log(`         ${m.file}:${m.line} symbol=${m.symbol} term=${m.matchedTerm}`);
      if (ci.error) console.log(`         ! ${ci.error}`);
    }
  });
  const inspectCalls = toolCalls.filter((t) => t.toolName.includes("inspect"));
  console.log("  inspection tool calls logged:", inspectCalls.length);

  h("11-12. RE-VERIFICATION / RE-RANKING (freshness-driven)");
  console.log("VerificationAgent passes:", verTasks.length);
  const rankTasks = await prisma.agentTask.count({ where: { runId, agentName: "RankingAgent", status: "completed" } });
  console.log("RankingAgent completed passes:", rankTasks);
  const staleEvents = await prisma.agentEvent.findMany({
    where: { runId, OR: [{ title: { contains: "Re-verif" } }, { title: { contains: "Re-rank" } }, { eventType: "circuit_warn" }, { eventType: "circuit_reset" }] },
    select: { eventType: true, title: true, message: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  staleEvents.forEach((e) => console.log(`  [${e.eventType}] ${e.title} — ${(e.message ?? "").slice(0, 120)}`));

  h("15-17. HYPOTHESES / EVIDENCE / CLAIM STATUS");
  const hyps = await prisma.hypothesis.findMany({
    where: { runId },
    select: { id: true, title: true, status: true, overallScore: true },
    orderBy: { overallScore: "desc" },
  });
  hyps.forEach((x) => console.log(`  [${x.status}] ${x.overallScore.toFixed(2)} ${x.title}`));
  const ev = await prisma.evidence.findMany({
    where: { runId },
    select: { claim: true, supportType: true, confidence: true, explanation: true, quote: true, source: { select: { sourceType: true, title: true, abstract: true, url: true } } },
  });
  console.log("\nevidence rows:", ev.length);
  const bySupport = new Map<string, number>();
  for (const e of ev) bySupport.set(e.supportType, (bySupport.get(e.supportType) ?? 0) + 1);
  console.log("by supportType:", JSON.stringify(Object.fromEntries(bySupport)));
  const guarded = ev.filter((e) => e.explanation.startsWith("[evidence guard]"));
  console.log("downgraded by deterministic evidence guard:", guarded.length);
  ev.slice(0, 25).forEach((e) =>
    console.log(
      `  (${e.supportType}, conf=${e.confidence.toFixed(2)}) ${e.claim.slice(0, 90)} <- ${e.source?.sourceType ?? "no source"} "${(e.source?.title ?? "").slice(0, 60)}" readable=${(e.source?.abstract ?? "").trim().length >= 120}`,
    ),
  );

  h("4, 18, 20-22. FINAL REPORT / VERDICT / MECHANISM PROFILES");
  const report = await prisma.finalReport.findFirst({ where: { runId }, orderBy: { createdAt: "desc" } });
  if (!report) console.log("(no final report)");
  else {
    const j = report.json as any;
    console.log("candidateVerdict:", j.candidateVerdict);
    console.log("verdictOverride:", JSON.stringify(j.verdictOverride));
    console.log("sourceCoverage:", JSON.stringify(j.sourceCoverage)?.slice(0, 700));
    const led = (j.claimLedger?.entries ?? j.claimLedger ?? []) as any[];
    console.log("claimLedger entries:", led.length, "| corroborated:", j.claimLedger?.corroborated, "contested:", j.claimLedger?.contested);
    for (const c of led.slice(0, 12))
      console.log(`   [${c.stance}] ${String(c.claim).slice(0, 78)} (sup=${c.support?.length ?? 0} contra=${c.contradict?.length ?? 0} best=${c.bestEvidenceClass})`);
    console.log("mechanismProfiles:", (j.mechanismProfiles ?? []).length);
    for (const m of j.mechanismProfiles ?? []) {
      console.log(`   WHAT: ${m.what}`);
      console.log(`   HOW: ${JSON.stringify(m.how)}`);
      console.log(`   WHY: ${m.whyItMayHelp}`);
      console.log(`   WHEN: ${m.whenItApplies}`);
      console.log(`   HURT: ${JSON.stringify(m.whenItMayHurt)}`);
    }
    console.log("\nunsupportedClaims:", JSON.stringify(j.unsupportedClaims)?.slice(0, 400));
    console.log("contradictoryEvidence:", JSON.stringify(j.contradictoryEvidence)?.slice(0, 400));
    console.log("limitations:", JSON.stringify(j.limitations)?.slice(0, 400));
  }

  h("24. TASK FAILURES / INFRASTRUCTURE");
  const failed = await prisma.agentTask.findMany({
    where: { runId, status: "failed" },
    select: { agentName: true, failureReason: true, failureKind: true, failureFingerprint: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  if (!failed.length) console.log("(no failed tasks)");
  failed.forEach((t) => console.log(`  ${t.agentName} [${t.failureKind}/${t.failureFingerprint}]: ${(t.failureReason ?? "").slice(0, 200)}`));

  h("13-14. HELD-OUT RECALL — raw material (score manually vs frozen set)");
  const allTitles = docs.map((d) => `${d.sourceType}|${d.title}|${d.url ?? ""}`);
  console.log("all retrieved source titles (score against the frozen expectation set):");
  allTitles.forEach((t) => console.log("  ", t.slice(0, 160)));

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
