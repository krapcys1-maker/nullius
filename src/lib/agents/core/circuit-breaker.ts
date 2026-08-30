import { prisma } from "@/lib/db/prisma";
import { SafeJsonError, type SafeJsonDiagnostics } from "@/lib/models/safe-json";
import { emitEvent } from "./events";

/**
 * Marks a task that a user interrupted or skipped, so the consecutive-failure
 * tally can tell a deliberate user action from an agent that broke.
 */
export const ABORTED_KIND = "aborted";

export type FailureKind = "transient" | "deterministic";

export interface ClassifiedFailure {
  kind: FailureKind;
  fingerprint: string;
  diagnostics?: SafeJsonDiagnostics;
}

/**
 * Classifies a thrown error for circuit-breaker purposes.
 *
 * SafeJsonError (schema mismatch, truncation, malformed JSON, model ignoring
 * the JSON instruction) is DETERMINISTIC: given the same agent/model/config,
 * it will almost certainly fail the same way again, so it gets a low retry
 * budget. Anything else (network errors, provider 5xx, timeouts, unexpected
 * exceptions) is treated as TRANSIENT and gets a higher retry budget, since
 * it might genuinely resolve on its own.
 *
 * This is intentionally coarse — it does not attempt to parse provider SDK
 * error shapes for HTTP status codes. Extend if a specific transient class
 * (e.g. 429 rate limits) needs its own policy.
 */
export function classifyError(err: unknown, agentName: string): ClassifiedFailure {
  if (err instanceof SafeJsonError) {
    const d = err.diagnostics;
    const fingerprint = [agentName, "schema", d?.classification ?? "UNKNOWN", d?.maxTokens ?? "?"].join("|");
    return { kind: "deterministic", fingerprint, diagnostics: d };
  }
  const errorName = err instanceof Error ? err.constructor.name : "UnknownError";
  const shortMessage = (err instanceof Error ? err.message : String(err)).slice(0, 80);
  const fingerprint = [agentName, "transient", errorName, shortMessage].join("|");
  return { kind: "transient", fingerprint };
}

/**
 * Classifies a task-verification failure (VERIFIERS in verification.ts
 * returning passed=false) for circuit-breaker purposes. Distinct from
 * classifyError() because these never throw — the agent call itself
 * succeeded, but its own output didn't meet the task's completion predicate.
 * Without this, such failures were persisted with failureKind/fingerprint
 * both null, which isCircuitOpen() treats as "never open" regardless of
 * count (see docs/postmortems/2026-08-24-pilot-v1b.md §5 — 22 consecutive
 * identical failures never opened the circuit, only the unrelated
 * max_iterations budget stopped the run).
 *
 * Treated as deterministic: a verifier predicate checks run *state* (e.g.
 * hypothesis count), not transient network/provider behavior, so given the
 * same state it will almost certainly fail identically again.
 */
export function classifyVerificationFailure(reason: string, agentName: string): ClassifiedFailure {
  const fingerprint = [agentName, "verification", reason.slice(0, 80)].join("|");
  return { kind: "deterministic", fingerprint };
}

export interface ConsecutiveFailureInfo {
  /** Consecutive failures sharing the SAME fingerprint. */
  count: number;
  kind: FailureKind | null;
  fingerprint: string | null;
  /**
   * Consecutive failures of this agent regardless of fingerprint. A defect
   * with two symptoms must not evade the breaker by alternating between them.
   */
  totalConsecutive?: number;
}

/**
 * Walks the most recent AgentTask rows for this run+agent, most-recent-first,
 * counting how many in a row are `failed` with the *same* failureFingerprint.
 * Stops at the first completed task, the first differing fingerprint, or the
 * most recent `circuit_reset` event for this run+agent — whichever comes
 * first. The reset boundary lets a deliberately-resumed run (see
 * resetCircuitBreaker()) get a clean retry after the underlying bug is
 * fixed, without erasing the original failure history: those AgentTask rows
 * stay exactly as recorded, only the *count* stops crossing the boundary.
 *
 * Derived from persisted task/event history (not in-memory counters) so
 * it's correct across worker restarts — the whole point of ResearchOS's
 * durability story shouldn't have an exception for circuit-breaker state.
 */
export async function getConsecutiveFailureInfo(runId: string, agentName: string): Promise<ConsecutiveFailureInfo> {
  const [recent, lastReset] = await Promise.all([
    prisma.agentTask.findMany({
      where: { runId, agentName, status: { in: ["completed", "failed"] } },
      orderBy: { createdAt: "desc" },
      take: 12,
      select: { status: true, failureKind: true, failureFingerprint: true, createdAt: true },
    }),
    prisma.agentEvent.findFirst({
      where: { runId, agentName, eventType: "circuit_reset" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    }),
  ]);

  let count = 0;
  let fingerprint: string | null = null;
  let kind: FailureKind | null = null;
  // Fingerprint-INDEPENDENT tally of consecutive failures for this agent.
  // Validation run #3 (cmt8rlp5u): the InitializerAgent defect alternated
  // between TRUNCATED_BEFORE_JSON|1800 and SCHEMA_MISMATCH|1800 — two symptoms
  // of one root cause (maxTokens too small). Because the counter below resets
  // whenever the fingerprint changes, four consecutive failed tasks produced
  // two separate "failed 2x in a row" warnings and the breaker never opened.
  // Two symptoms of the same defect must not buy each other fresh attempts.
  let totalConsecutive = 0;
  let sameFingerprintRunEnded = false;
  for (const t of recent) {
    if (lastReset && t.createdAt <= lastReset.createdAt) break;
    if (t.status !== "failed") break;
    // A user interrupt or skip is a deliberate, successful user action, not an
    // agent failing. Four skips on one agent used to trip the
    // fingerprint-independent backstop and end the run with "1 consecutive
    // null failures with fingerprint \"null\"" — a nonsense record of a run
    // nobody's code broke.
    //
    // Keyed on the explicit "aborted" kind, NOT on a missing classification:
    // a genuinely unclassified failure must still spend the stage budget and
    // eventually open the circuit, which is what that backstop is for.
    if (t.failureKind === ABORTED_KIND) continue;
    totalConsecutive++;
    if (sameFingerprintRunEnded) continue;
    if (count === 0) {
      fingerprint = t.failureFingerprint;
      kind = (t.failureKind as FailureKind | null) ?? null;
      count = 1;
    } else if (t.failureFingerprint === fingerprint) {
      count++;
    } else {
      // The same-fingerprint streak ends here, but the loop must keep going:
      // totalConsecutive counts failures however they are fingerprinted, and
      // breaking out would make it stop at exactly the point an alternating
      // defect flips — which is the evasion this budget exists to catch.
      sameFingerprintRunEnded = true;
    }
  }
  return { count, kind, fingerprint, totalConsecutive };
}

/**
 * Deliberately clears an open (or warming) circuit for one run+agent by
 * recording a `circuit_reset` event: getConsecutiveFailureInfo() stops
 * counting at this boundary, so the next attempt starts from count=0
 * regardless of how many same-fingerprint failures preceded it.
 *
 * This is NOT a blind retry mechanism — it exists for the specific case
 * where the failures were caused by a bug in ResearchOS's own code (not the
 * agent's task) that has since been fixed, so retrying is expected to
 * behave differently. `reason` should name the fix (e.g. a commit or a
 * one-line description) so the event log stays self-explanatory. Original
 * failed AgentTask rows are never modified or deleted — this only moves
 * where the circuit-breaker's count starts from.
 */
export async function resetCircuitBreaker(runId: string, agentName: string, reason: string): Promise<void> {
  await emitEvent({
    runId,
    agentName,
    eventType: "circuit_reset",
    title: `Circuit breaker reset for ${agentName}`,
    message: reason,
  });
}

/** After this many consecutive same-fingerprint failures, emit a warning (but still allow the next attempt). */
export const CIRCUIT_WARN_THRESHOLD = 2;

/**
 * After this many consecutive same-fingerprint failures, stop scheduling the
 * action. Deterministic failures get a tight budget since retrying an
 * identical doomed call is pure waste (this is exactly what burned 95% of
 * pilot v0's budget — see docs/postmortems/2026-08-24-pilot-v0.md). Transient
 * failures get more slack since they may resolve without any config change.
 */
export const CIRCUIT_OPEN_THRESHOLD: Record<FailureKind, number> = {
  deterministic: 3,
  transient: 5,
};

/**
 * Independent of fingerprint: however a stage keeps failing, it does not get
 * unlimited attempts inside one run. This is the backstop for a defect that
 * presents with more than one signature.
 */
export const STAGE_FAILURE_BUDGET = 4;

export function isCircuitOpen(info: ConsecutiveFailureInfo): boolean {
  if ((info.totalConsecutive ?? 0) >= STAGE_FAILURE_BUDGET) return true;
  if (info.count === 0 || !info.kind) return false;
  return info.count >= CIRCUIT_OPEN_THRESHOLD[info.kind];
}

export function isCircuitWarn(info: ConsecutiveFailureInfo): boolean {
  return info.count === CIRCUIT_WARN_THRESHOLD;
}
