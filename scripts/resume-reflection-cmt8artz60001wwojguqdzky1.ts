/**
 * Resume-from-stage for run cmt8artz60001wwojguqdzky1 (arr-2026-08-25-001
 * continuation), after fixing the ReflectionAgent verifier bug (see
 * src/lib/agents/core/verification.ts, resetCircuitBreaker() in
 * circuit-breaker.ts).
 *
 * What actually stopped this run: GenerationAgent persisted 4 hypotheses;
 * ReflectionAgent critiqued all 4 and legitimately rejected every one
 * (status -> "rejected") for lacking measured evidence -- but the
 * verifier's status allowlist didn't recognize "rejected" as valid output,
 * so it reported "No hypotheses to critique" 3x on the same fingerprint and
 * the circuit breaker stopped the run. The verifier bug is now fixed and
 * covered by regression tests (tests/verification-predicates.test.ts).
 *
 * That first critique pass, however, ran without any GitHub/code-search
 * capability or source-relevance gate (neither existed yet), so an
 * all-reject verdict reached without real evidence-gathering tools
 * shouldn't be treated as final. This script resets the 4 hypotheses back
 * to their pre-reflection status so a genuine critique pass can run once
 * those tools exist, WITHOUT re-running GenerationAgent (supervisor.ts's
 * pickNextAction is state-driven off hypothesis/task counts and will
 * naturally skip straight to ReflectionAgent once they're at "generated"
 * again -- no code change needed there).
 *
 * Safety: defaults to a dry run that only prints what it would do. Pass
 * --execute to actually mutate anything. --execute also re-queues the run
 * via appendRunMessage() (runs/service.ts) -- status -> "queued" and a real
 * BullMQ job enqueued -- so the moment a worker is running, that WILL
 * trigger a real, paid ReflectionAgent LLM call. Do not pass --execute
 * until (a) the GitHub/code search + relevance gate work is done, and (b)
 * spending money on this run again has been explicitly authorized.
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { resetCircuitBreaker } from "../src/lib/agents/core/circuit-breaker";
import { appendRunMessage } from "../src/lib/runs/service";

const RUN_ID = "cmt8artz60001wwojguqdzky1";
const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local, owner of RUN_ID
const EXPECTED_FINGERPRINT = "ReflectionAgent|verification|No hypotheses to critique.";

const RESUME_NOTE =
  'Resuming after a ResearchOS-side bug fix, not new input: the ReflectionAgent verifier ' +
  'previously failed to recognize "rejected" as valid output, so your prior critique of these ' +
  "4 hypotheses (which correctly rejected all of them for lacking measured evidence) was " +
  'misreported as "no hypotheses to critique." That verifier bug is now fixed. The 4 ' +
  "hypotheses have been reset to their pre-reflection status so you can critique them again " +
  "-- this time with a GitHub/code-search capability and a source-relevance gate that did not " +
  "exist during the first pass. Do not regenerate new hypotheses; critique exactly these 4 " +
  "using the now-available evidence tools.";

async function main() {
  const execute = process.argv.includes("--execute");

  const run = await prisma.researchRun.findUnique({ where: { id: RUN_ID } });
  if (!run) throw new Error(`Run ${RUN_ID} not found.`);
  if (run.userId !== USER_ID) {
    throw new Error(`Refusing: run.userId (${run.userId}) does not match expected owner (${USER_ID}).`);
  }
  if (run.status !== "completed_with_limit") {
    throw new Error(`Refusing: run.status is "${run.status}", expected "completed_with_limit".`);
  }
  if (!run.error?.startsWith("blocked_by_repeated_failure:ReflectionAgent")) {
    throw new Error(`Refusing: run.error does not match the known ReflectionAgent circuit-open signature. Got: ${run.error}`);
  }

  const activeSession = await prisma.agentSession.findFirst({
    where: { runId: RUN_ID, status: { in: ["active", "paused"] } },
  });
  if (activeSession) {
    throw new Error(`Refusing: session ${activeSession.id} is still "${activeSession.status}" -- this run looks live.`);
  }

  const hyps = await prisma.hypothesis.findMany({ where: { runId: RUN_ID } });
  if (hyps.length !== 4) {
    throw new Error(`Refusing: expected exactly 4 hypotheses, found ${hyps.length}.`);
  }
  const notAsExpected = hyps.filter((h) => h.status !== "rejected" || h.createdByAgent !== "GenerationAgent");
  if (notAsExpected.length > 0) {
    throw new Error(
      `Refusing: ${notAsExpected.length} hypothesis(es) are not in the expected pre-resume state ` +
        `(status="rejected", createdByAgent="GenerationAgent"): ${notAsExpected.map((h) => h.id).join(", ")}`,
    );
  }

  const reflectionTasks = await prisma.agentTask.findMany({
    where: { runId: RUN_ID, agentName: "ReflectionAgent" },
    orderBy: { createdAt: "desc" },
    take: 3,
  });
  const mismatch = reflectionTasks.find((t) => t.status !== "failed" || t.failureFingerprint !== EXPECTED_FINGERPRINT);
  if (reflectionTasks.length < 3 || mismatch) {
    throw new Error("Refusing: the last 3 ReflectionAgent tasks don't match the known failure signature.");
  }

  console.log(`Preconditions OK. Would reset ${hyps.length} hypotheses to status "generated":`);
  for (const h of hyps) console.log(`  - ${h.id}  ${h.title}`);
  console.log(`Would reset the circuit breaker for (${RUN_ID}, ReflectionAgent).`);
  console.log("Would re-queue the run via appendRunMessage (status -> queued, BullMQ job enqueued).");

  if (!execute) {
    console.log("\nDRY RUN ONLY (no --execute flag). Nothing was changed. No job was queued.");
    return;
  }

  console.log("\n--execute passed. Applying changes...");
  await prisma.hypothesis.updateMany({
    where: { id: { in: hyps.map((h) => h.id) } },
    data: { status: "generated" },
  });
  await resetCircuitBreaker(
    RUN_ID,
    "ReflectionAgent",
    'verification.ts ReflectionAgent verifier allowlist fix (added "rejected") -- prior 3 ' +
      "failures were caused by the verifier bug, not the agent. 4 hypotheses reset from " +
      "rejected -> generated for a genuine re-critique.",
  );
  await appendRunMessage(RUN_ID, USER_ID, RESUME_NOTE);
  console.log("Done. Run re-queued -- the next worker poll will pick it up and call ReflectionAgent again.");
  console.log("WARNING: if a worker is already running, this WILL start incurring real model cost now.");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
