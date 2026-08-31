/**
 * Latency and outcome of every model call in a run.
 *
 * Written to test a specific hypothesis with data rather than reasoning: that
 * GenerationAgent's "terminated" errors are a connection dying on a long
 * non-streamed completion, not a bad request. If that is right, the failures
 * cluster at a suspiciously round wall-clock ceiling and the successes sit
 * well under it. If the failures are fast, the hypothesis is wrong and the
 * cause is something else entirely.
 *
 * Read-only. Runs safely against a live run.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  if (!runId) {
    console.error("usage: tsx scripts/audit-model-call-latency.ts <runId>");
    process.exit(2);
  }

  const calls = await prisma.modelCall.findMany({
    where: { runId },
    orderBy: { createdAt: "asc" },
    select: {
      agentName: true, model: true, status: true, latencyMs: true,
      promptTokens: true, completionTokens: true, error: true,
    },
  });

  if (calls.length === 0) {
    console.log("no model calls recorded for this run — a zero, not a filtered-out result");
    await prisma.$disconnect();
    return;
  }

  console.log(`${calls.length} model call(s)\n`);
  console.log(`  ${"agent".padEnd(24)} ${"status".padEnd(8)} ${"latency".padStart(9)}  in/out       error`);
  for (const c of calls) {
    const lat = c.latencyMs != null ? `${(c.latencyMs / 1000).toFixed(1)}s` : "?";
    console.log(
      `  ${c.agentName.padEnd(24)} ${c.status.padEnd(8)} ${lat.padStart(9)}  ` +
        `${String(c.promptTokens ?? "?").padStart(5)}/${String(c.completionTokens ?? "?").padEnd(6)} ` +
        `${c.error ? c.error.slice(0, 60) : ""}`,
    );
  }

  const ok = calls.filter((c) => c.status === "ok" && c.latencyMs != null);
  const bad = calls.filter((c) => c.status !== "ok" && c.latencyMs != null);
  const stat = (xs: typeof calls) =>
    xs.length === 0
      ? "(none)"
      : `n=${xs.length} min=${(Math.min(...xs.map((x) => x.latencyMs!)) / 1000).toFixed(1)}s ` +
        `max=${(Math.max(...xs.map((x) => x.latencyMs!)) / 1000).toFixed(1)}s`;

  console.log(`\nsucceeded: ${stat(ok)}`);
  console.log(`failed:    ${stat(bad)}`);
  if (ok.length > 0 && bad.length > 0) {
    const maxOk = Math.max(...ok.map((x) => x.latencyMs!));
    const minBad = Math.min(...bad.map((x) => x.latencyMs!));
    console.log(
      minBad > maxOk
        ? `\nEvery failure took longer than every success (${(minBad / 1000).toFixed(1)}s vs ${(maxOk / 1000).toFixed(1)}s).` +
          `\nConsistent with a wall-clock limit on the connection, not with a malformed request.`
        : `\nFailures are NOT uniformly slower than successes. A timeout does not explain this; look elsewhere.`,
    );
  }

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
