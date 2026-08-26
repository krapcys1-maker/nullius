/**
 * External cost-guard for a single research run — defense in depth on top of
 * the in-process maxModelCostUsd budget gate in harness.ts.
 *
 * The in-process gate only checks between supervisor ticks, so a single
 * multi-call agent step (e.g. RankingAgent's debate rounds) could in theory
 * push spend past maxModelCostUsd before the next check fires. This script
 * polls actual DB cost independently and force-cancels the run if spend ever
 * reaches a hard ceiling, regardless of what the harness is doing.
 *
 * Usage: pnpm tsx scripts/cost-guard.ts <runId> [hardCeilingUsd] [pollMs]
 * Not part of the app — a standalone babysitting script for supervised runs.
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { getModelCostUsd, cancelRun } from "../src/lib/runs/service";

const TERMINAL_STATUSES = ["completed", "completed_with_limit", "failed", "cancelled"];
const MAX_POLLS = 400; // safety valve so this can't poll forever if something's wrong

async function main() {
  const runId = process.argv[2];
  const hardCeiling = Number(process.argv[3] ?? "0.5");
  const pollMs = Number(process.argv[4] ?? "20000");
  if (!runId) {
    console.error("usage: tsx scripts/cost-guard.ts <runId> [hardCeilingUsd] [pollMs]");
    process.exit(1);
  }

  console.log(
    `[cost-guard] watching run ${runId} — hard ceiling $${hardCeiling.toFixed(2)}, polling every ${pollMs}ms`,
  );

  for (let poll = 0; poll < MAX_POLLS; poll++) {
    const run = await prisma.researchRun.findUnique({ where: { id: runId } });
    if (!run) {
      console.log("[cost-guard] run not found — exiting.");
      return;
    }

    const spent = await getModelCostUsd(runId);
    console.log(
      `[cost-guard] poll ${poll + 1} status=${run.status} spent=$${spent.toFixed(4)} / $${hardCeiling.toFixed(2)}`,
    );

    if (TERMINAL_STATUSES.includes(run.status)) {
      console.log(`[cost-guard] run reached terminal status '${run.status}' at $${spent.toFixed(4)}. Exiting.`);
      return;
    }

    if (spent >= hardCeiling) {
      console.log(
        `[cost-guard] HARD CEILING HIT ($${spent.toFixed(4)} >= $${hardCeiling.toFixed(2)}) — force-cancelling run.`,
      );
      await cancelRun(runId, run.userId);
      console.log("[cost-guard] cancelled. Exiting.");
      return;
    }

    await new Promise((r) => setTimeout(r, pollMs));
  }

  console.warn("[cost-guard] hit MAX_POLLS safety valve without the run reaching a terminal state — exiting.");
}

main().catch((e) => {
  console.error("[cost-guard] ERROR", e);
  process.exit(1);
});
