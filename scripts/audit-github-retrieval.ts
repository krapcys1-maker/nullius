/**
 * Why did a code-evidence run retrieve almost no repositories?
 *
 * CODE_VERIFIED can only come from reading repository code, so a run that
 * requires it and holds one repo out of sixteen sources has already lost —
 * regardless of how good the inspection pipeline is. This asks where the
 * repositories went: how many github calls were issued, what each returned,
 * and what quota github was given in the first place.
 *
 * Read-only.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];

  const calls = await prisma.toolCall.findMany({
    where: { runId },
    select: { toolName: true, input: true, output: true, error: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  const gh = calls.filter((c) => /github/i.test(c.toolName) || /github/i.test(JSON.stringify(c.input ?? {})));

  console.log(`wywolan narzedzi lacznie: ${calls.length}, z tego dotyczacych github: ${gh.length}`);
  if (gh.length === 0) console.log("  ZERO wywolan github — to zero, nie brak danych");

  for (const c of gh) {
    const inp = JSON.stringify(c.input ?? {});
    const out = c.output as { documents?: unknown[]; count?: number } | null;
    const n = Array.isArray(out?.documents) ? out.documents.length : (out?.count ?? "?");
    const q = inp.match(/"quer(?:y|ies)"\s*:\s*("[^"]{0,90}"|\[[^\]]{0,90}\])/)?.[1] ?? inp.slice(0, 90);
    console.log(`  zwrocil=${String(n).padStart(3)}  ${c.error ? `BLAD: ${c.error.slice(0, 70)}` : ""}  ${q}`);
  }

  const run = await prisma.researchRun.findUnique({
    where: { id: runId },
    select: { sourceConfig: true, maxSources: true },
  });
  console.log(`\nmaxSources runu: ${run?.maxSources}`);
  console.log(`sourceConfig: ${JSON.stringify(run?.sourceConfig)}`);

  // What the retrieval passes recorded per provider.
  const tasks = await prisma.agentTask.findMany({
    where: { runId, agentName: "LiteratureRetrievalAgent" },
    select: { output: true },
    orderBy: { createdAt: "asc" },
  });
  console.log("\nprzebiegi retrievalu (co zapisal kazdy):");
  for (const [i, t] of tasks.entries()) {
    const cov = (t.output as { providerCoverage?: unknown } | null)?.providerCoverage;
    if (!Array.isArray(cov)) { console.log(`  pass ${i + 1}: brak providerCoverage`); continue; }
    const line = cov
      .map((c) => {
        const r = c as { provider?: string; documentsFound?: number; completed?: boolean; failed?: boolean; failureReason?: string };
        return `${r.provider}=${r.documentsFound ?? 0}${r.failed ? "(FAIL)" : ""}${r.completed ? "" : "(niedokonczony)"}`;
      })
      .join("  ");
    console.log(`  pass ${i + 1}: ${line}`);
    for (const c of cov) {
      const r = c as { provider?: string; failureReason?: string };
      if (r.failureReason) console.log(`      ${r.provider}: ${r.failureReason.slice(0, 120)}`);
    }
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
