/**
 * Free empirical audit: push the REAL rows of past runs through today's
 * deterministic evidence logic and report where it disagrees with what those
 * runs actually recorded.
 *
 * Why this exists
 * ---------------
 * Every audit so far has been a code-reading audit, and this project's whole
 * failure mode is code that reads correctly and behaves otherwise. The one
 * defect that mattered most — rejectionReason written to an index that recall
 * never reads — was invisible to inspection and to a fully green test suite,
 * and surfaced only when real data was pushed through the real path.
 *
 * So: no model calls, no network, no writes. Pure functions over rows that
 * already exist. The question is not "does the fix look right" but "would the
 * fix have changed the answer the run gave me".
 *
 * A disagreement is not automatically good news. A claim demoted from
 * EXTERNAL_MEASURED to REPO_CLAIM is the inflation fix working. A claim
 * promoted with nothing new behind it is a fresh bug wearing the fix's coat.
 *
 * Note on what is comparable: `epistemicClass` is never stored on
 * SourceDocument — meta-review computes it at report time and hands it to
 * retainRunOutputs, which persists it as CanonicalMemoryRecord.epistemicStatus.
 * So the honest comparison is recomputed-source-class against the memory rows
 * the run actually wrote, not against a field on the source itself. Anything
 * else would be comparing today's code to today's code.
 */
import { prisma } from "@/lib/db/prisma";
import { maxEvidenceClassForSource, type ArtifactDepth, type EvidenceClass } from "@/lib/agents/core/source-coverage";
import { inspectionDepthByRepo } from "@/lib/agents/core/claim-ledger";

async function summarise() {
  const runs = await prisma.researchRun.findMany({
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { id: true, status: true, researchGoal: true },
  });
  const out = [];
  for (const r of runs) {
    const [sources, hypotheses, evidence, reports, memories] = await Promise.all([
      prisma.sourceDocument.count({ where: { runId: r.id } }),
      prisma.hypothesis.count({ where: { runId: r.id } }),
      prisma.evidence.count({ where: { runId: r.id } }),
      prisma.finalReport.count({ where: { runId: r.id } }),
      prisma.canonicalMemoryRecord.count({ where: { runId: r.id } }),
    ]);
    out.push({ ...r, sources, hypotheses, evidence, reports, memories });
  }
  return out;
}

/** What today's rules would assign to every source this run stored. */
async function recomputeClasses(runId: string) {
  const sources = await prisma.sourceDocument.findMany({
    where: { runId },
    select: { id: true, url: true, title: true, abstract: true, sourceType: true },
  });
  const depths = await inspectionDepthByRepo(runId);

  const histogram = new Map<EvidenceClass, number>();
  const promoted: { url: string; cls: EvidenceClass; depth: ArtifactDepth }[] = [];

  for (const s of sources) {
    // `depths` is a Map, not a plain object. The first version of this script
    // used Object.entries() on it, which yields [] for every Map, so it
    // reported "0 inspected repos" for every run in the database — a zero that
    // was structurally incapable of being anything else. It read as a finding
    // about the pipeline and was a bug in the audit tool: the same
    // absence-recorded-as-signal defect this script exists to hunt, committed
    // by the script itself. Left documented rather than silently corrected,
    // because the lesson is that writing the checker does not exempt you.
    let depth: ArtifactDepth | undefined;
    for (const [repo, insp] of depths) {
      if ((s.url ?? "").toLowerCase().includes(repo.toLowerCase())) {
        depth = insp.depth;
        break;
      }
    }
    const cls = maxEvidenceClassForSource(s, depth);
    histogram.set(cls, (histogram.get(cls) ?? 0) + 1);
    if (depth && (cls === "CODE_VERIFIED" || cls === "EXTERNAL_MEASURED" || cls === "REPO_ARTIFACT_VERIFIED")) {
      promoted.push({ url: s.url ?? s.title ?? s.id, cls, depth });
    }
  }
  return { total: sources.length, histogram, promoted, depths };
}

/** What the run actually wrote into the memory bank at the time. */
async function storedClasses(runId: string) {
  const rows = await prisma.canonicalMemoryRecord.findMany({
    where: { runId },
    select: { epistemicStatus: true, rejectionReason: true, reopenCondition: true },
  });
  const histogram = new Map<string, number>();
  for (const r of rows) {
    const k = r.epistemicStatus ?? "(null)";
    histogram.set(k, (histogram.get(k) ?? 0) + 1);
  }
  const negatives = rows.filter((r) => r.rejectionReason).length;
  const reopenable = rows.filter((r) => r.reopenCondition).length;
  return { total: rows.length, histogram, negatives, reopenable };
}

function fmt(h: Map<string, number>): string {
  const e = [...h.entries()].sort((a, b) => b[1] - a[1]);
  return e.length === 0 ? "(empty)" : e.map(([k, v]) => `${k}=${v}`).join("  ");
}

async function main() {
  const runs = await summarise();

  console.log("=== RUNS ON DISK ===");
  for (const r of runs) {
    console.log(
      `${r.id}  ${r.status.padEnd(22)} src=${String(r.sources).padStart(3)} ` +
        `hyp=${String(r.hypotheses).padStart(3)} ev=${String(r.evidence).padStart(3)} ` +
        `rep=${r.reports} mem=${String(r.memories).padStart(3)}  ${(r.researchGoal ?? "").slice(0, 40)}`,
    );
  }

  // A run with zero sources recomputing to zero changes is not a passing
  // check — it is an empty one, and it must not read as a pass. This is the
  // exact defect this whole audit exists to hunt, so the script refuses to
  // exit 0 on no data.
  const withData = runs.filter((r) => r.sources > 0);
  console.log(`\n=== ${withData.length} RUN(S) HAVE SOURCES TO REPLAY ===`);
  if (withData.length === 0) {
    console.log("NO RUN HAS ANY STORED SOURCE. This check proved nothing — it did not pass.");
    await prisma.$disconnect();
    process.exit(2);
  }

  for (const r of withData) {
    const now = await recomputeClasses(r.id);
    const then = await storedClasses(r.id);
    console.log(`\n--- ${r.id}  (${now.total} sources, ${now.depths.size} inspected repos)`);
    console.log(`    TODAY over sources : ${fmt(now.histogram as Map<string, number>)}`);
    console.log(`    THEN in memory bank: ${fmt(then.histogram)}   (${then.total} records)`);
    console.log(`    negatives with a rejectionReason: ${then.negatives}/${then.total}` +
      `   with a reopenCondition: ${then.reopenable}/${then.total}`);
    if (now.promoted.length > 0) {
      console.log(`    ${now.promoted.length} source(s) promoted above REPO_CLAIM by inspection depth:`);
      for (const p of now.promoted.slice(0, 15)) {
        console.log(`      ${p.cls.padEnd(24)} depth=${p.depth.padEnd(16)} ${p.url.slice(0, 60)}`);
      }
    } else if (now.depths.size > 0) {
      console.log(`    NO source promoted, despite ${now.depths.size} inspected repo(s).`);
      console.log(`    Inspected: ${JSON.stringify([...now.depths].map(([k,v])=>[k,v.depth]))}`);
      console.log(`    Either the inspection never reached CODE_INSPECTED, or the url match below failed.`);
    }
  }

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error("FAILED:", err);
  await prisma.$disconnect();
  process.exit(1);
});
