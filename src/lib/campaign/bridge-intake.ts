/**
 * AAMR -> ResearchOS intake pipeline (2026-08-24). Classifies a file found
 * in Dokumenty dla Resherchera/ by path/filename only (never content
 * sniffing, never LLM), and — for RESEARCH_REQUEST files specifically —
 * runs the 10 deterministic gates before a request may be considered
 * "ready" for the Campaign Supervisor. No model call anywhere in this
 * file. The gate evaluator (evaluateIntakeGates) is a pure function so it
 * can be unit-tested without a real Postgres connection; bridge-watcher.ts
 * supplies the real DB-backed numbers when running for real.
 */
import { basename, dirname } from "node:path";
import { checkCapabilities, findDoNotRediscoverMatch } from "./research-target-filter";
import type { AamrContract, AamrDocumentKind, AamrTestabilityStatus, IntakeGateResult, IntakeResult, ResearchRequest } from "./types";

const CONTRACT_FILENAME = "researchos_contract_v1.json";
const NAMED_MARKDOWN: Record<string, AamrDocumentKind> = {
  "TESTABILITY_ENVELOPE.md": "TESTABILITY_ENVELOPE",
  "OPEN_TESTABLE_GAPS.md": "OPEN_TESTABLE_GAPS",
  "DO_NOT_REDISCOVER.md": "DO_NOT_REDISCOVER",
};

export function classifyAamrDocument(filePath: string): AamrDocumentKind {
  const name = basename(filePath);
  if (name === CONTRACT_FILENAME) return "CONTRACT_SNAPSHOT";
  if (name in NAMED_MARKDOWN) return NAMED_MARKDOWN[name];
  if (basename(dirname(filePath)) === "RESEARCH_REQUESTS" && (name.endsWith(".json") || name.endsWith(".md"))) {
    return "RESEARCH_REQUEST";
  }
  return "UNKNOWN";
}

/** Only JSON request files are structurally parsed — Markdown is for human readers, per the same "JSON preferred, no LLM parsing" rule as the contract itself. A Markdown-only request is classified but cannot be gated from structured data alone. */
export function parseResearchRequestFile(content: string): { ok: true; request: ResearchRequest } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    return { ok: false, reason: `not valid JSON (Markdown-only requests cannot be structurally gated): ${err instanceof Error ? err.message : String(err)}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "request root is not a JSON object" };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.requestId !== "string") return { ok: false, reason: "missing/invalid requestId" };
  if (obj.status !== "OPEN" && obj.status !== "CLOSED") return { ok: false, reason: `status must be OPEN or CLOSED, got "${String(obj.status)}"` };
  if (typeof obj.description !== "string") return { ok: false, reason: "missing/invalid description" };
  return {
    ok: true,
    request: {
      requestId: obj.requestId,
      status: obj.status,
      description: obj.description,
      gapId: typeof obj.gapId === "string" ? obj.gapId : undefined,
      dependsOn: Array.isArray(obj.dependsOn) ? (obj.dependsOn as string[]) : undefined,
      atomicMechanism: typeof obj.atomicMechanism === "string" ? obj.atomicMechanism : undefined,
      requiredCapabilities: Array.isArray(obj.requiredCapabilities) ? (obj.requiredCapabilities as string[]) : undefined,
    },
  };
}

export interface IntakeGateInput {
  request: ResearchRequest;
  contract: AamrContract;
  /** From loadAamrContract()'s result — "OK" is required for CONTRACT_CURRENT to pass. */
  contractStatus: "OK" | "STALE" | "INVALID" | "NOT_READY";
  /** From bridge state: has this exact (path, contentHash) already been fully processed? */
  alreadyProcessedThisVersion: boolean;
  /** From bridge state: has this requestId already reached PROCESSED with a *different* contentHash (i.e. mutated after publication)? */
  mutatedAfterPublication: boolean;
  /** From Postgres: any run currently running/queued right now. */
  activeRunCount: number;
  /** From Postgres: today's ResearchOS model spend so far. */
  todaySpendUsd: number;
  budgetCapUsd: number;
}

/**
 * Pure gate evaluation — no I/O. Runs all 10 gates and stops reporting
 * further gates once one fails (later gates are moot if the request is
 * already blocked), but always returns the full list attempted so far for
 * a legible audit trail, plus the specific `blockedBy` gate.
 *
 * A gate that could not be evaluated is recorded UNCHECKED, never PASS, and
 * any UNCHECKED gate downgrades the whole result to READY_NEEDS_REVIEW. The
 * two gates this affects are exactly the two that need fields AAMR's real
 * published requests do not carry, so the previous behavior meant the request
 * shape ResearchOS actually receives could reach `ready: true` with the
 * DO_NOT_REDISCOVER check never run — a full paid run launchable against a
 * mechanism sitting in the do-not-repeat ledger, with an audit trail saying
 * every gate passed.
 */
export function evaluateIntakeGates(input: IntakeGateInput): IntakeResult {
  const gates: IntakeGateResult[] = [];
  const uncheckedGates = () => gates.filter((g) => g.status === "UNCHECKED").map((g) => g.gate);
  const fail = (gate: IntakeGateResult["gate"], reason: string): IntakeResult => {
    gates.push({ gate, status: "FAIL", reason });
    return { ready: false, readiness: "BLOCKED", gates, uncheckedGates: uncheckedGates(), blockedBy: gate };
  };
  const pass = (gate: IntakeGateResult["gate"], reason: string) => gates.push({ gate, status: "PASS", reason });
  /** Could not be evaluated from the data available — the honest third state. */
  const unchecked = (gate: IntakeGateResult["gate"], reason: string) => gates.push({ gate, status: "UNCHECKED", reason });

  // 1. SCHEMA_VALID — by the time this function is called the request was
  // already successfully parsed by parseResearchRequestFile(), so this
  // gate is about the *contract's* shape being usable, which loadAamrContract()
  // already validated. Recorded here for a complete, linear audit trail.
  pass("SCHEMA_VALID", "request and contract both parsed successfully");

  // 2. CONTRACT_CURRENT
  if (input.contractStatus !== "OK") {
    return fail("CONTRACT_CURRENT", `contract status is ${input.contractStatus}, not OK — do not act on a stale or invalid contract`);
  }
  pass("CONTRACT_CURRENT", "contract is fresh (OK)");

  // 3. NOT_ALREADY_PROCESSED
  if (input.alreadyProcessedThisVersion) {
    return fail("NOT_ALREADY_PROCESSED", "this exact file version was already processed — idempotent no-op");
  }
  pass("NOT_ALREADY_PROCESSED", "not previously processed at this contentHash");

  // 4. NOT_DUPLICATE_ID (mutation-after-publication guard)
  if (input.mutatedAfterPublication) {
    return fail("NOT_DUPLICATE_ID", `requestId "${input.request.requestId}" was already processed under a different contentHash — flagged as MESSAGE_MUTATED_AFTER_PUBLICATION, not silently reprocessed as new`);
  }
  pass("NOT_DUPLICATE_ID", "requestId not seen before under a different content version");

  // 5. GAP_EXISTS_OR_STANDALONE
  const gap = input.request.gapId ? input.contract.openTestableGaps.find((g) => g.gapId === input.request.gapId) : undefined;
  if (input.request.gapId && !gap) {
    return fail("GAP_EXISTS_OR_STANDALONE", `request references gapId "${input.request.gapId}" which does not exist in the current contract`);
  }
  pass("GAP_EXISTS_OR_STANDALONE", gap ? `references existing gap "${gap.gapId}"` : "standalone request, no gap reference");

  // 6. DEPENDENCY_READY
  const dependsOn = input.request.dependsOn ?? gap?.dependsOn ?? [];
  if (dependsOn.length > 0) {
    return fail("DEPENDENCY_READY", `unresolved dependency: ${dependsOn.join(", ")}`);
  }
  pass("DEPENDENCY_READY", "no unresolved dependency");

  // 7. NOT_DO_NOT_REDISCOVER and 8. TESTABILITY_COMPATIBLE run
  // independently of each other — confirmed 2026-08-25 against AAMR's real
  // published request that a request can carry requiredCapabilities
  // without atomicMechanism (structured capability data, but the atomic
  // mechanism itself only described in prose in the linked .md), so gating
  // both behind atomicMechanism's presence would silently skip a real,
  // checkable capability check. Both reuse the exact same pure helpers
  // research-target-filter.ts's own classifyResearchTarget uses
  // internally, so neither gate can silently drift from that logic.
  if (input.request.atomicMechanism) {
    const dnrMatch = findDoNotRediscoverMatch(input.request.atomicMechanism, input.contract.doNotRediscover);
    if (dnrMatch) {
      return fail(
        "NOT_DO_NOT_REDISCOVER",
        dnrMatch.reopenCondition
          ? `matches DO_NOT_REDISCOVER "${dnrMatch.canonicalName}" — has a reopen condition ("${dnrMatch.reopenCondition}") not auto-evaluated here`
          : `matches DO_NOT_REDISCOVER "${dnrMatch.canonicalName}", no reopen condition on record`,
      );
    }
    pass("NOT_DO_NOT_REDISCOVER", "no DO_NOT_REDISCOVER match");
  } else {
    // UNCHECKED, not PASS. This was "passed-with-caveat", with the caveat
    // living only in this string — and this is the gate whose entire purpose
    // is refusing to re-research a settled mechanism. AAMR's real published
    // requests carry the atomic mechanism in prose in the linked .md, not in
    // the contract JSON, so this branch is the normal path, not an edge case.
    unchecked("NOT_DO_NOT_REDISCOVER", "request has no atomicMechanism field — could not be checked structurally; needs human/LLM review before acting");
  }

  if (input.request.requiredCapabilities && input.request.requiredCapabilities.length > 0) {
    const capCheck = checkCapabilities(input.request.requiredCapabilities, input.contract);
    if (capCheck.status === "PRECONDITION_UNAVAILABLE") {
      return fail("TESTABILITY_COMPATIBLE", capCheck.reason);
    }
    pass("TESTABILITY_COMPATIBLE", capCheck.reason);
  } else {
    unchecked("TESTABILITY_COMPATIBLE", "request has no requiredCapabilities field — could not be checked structurally; needs human/LLM review before acting");
  }

  // 9. BUDGET_AVAILABLE
  if (input.todaySpendUsd >= input.budgetCapUsd) {
    return fail("BUDGET_AVAILABLE", `today's spend $${input.todaySpendUsd.toFixed(4)} already at/over the $${input.budgetCapUsd.toFixed(2)} backstop cap`);
  }
  pass("BUDGET_AVAILABLE", `today's spend $${input.todaySpendUsd.toFixed(4)} under the $${input.budgetCapUsd.toFixed(2)} backstop cap`);

  // 10. NO_ACTIVE_CONFLICTING_RUN
  if (input.activeRunCount > 0) {
    return fail("NO_ACTIVE_CONFLICTING_RUN", `${input.activeRunCount} run(s) already running/queued — this request becomes PENDING_AFTER_ACTIVE_RUN, never interrupts the active one`);
  }
  pass("NO_ACTIVE_CONFLICTING_RUN", "no active or queued run");

  const unevaluated = uncheckedGates();
  return {
    ready: unevaluated.length === 0,
    readiness: unevaluated.length === 0 ? "READY" : "READY_NEEDS_REVIEW",
    gates,
    uncheckedGates: unevaluated,
    blockedBy: null,
  };
}

export interface ContractDiffSummary {
  newGapIds: string[];
  closedGapIds: string[];
  newDoNotRediscoverIds: string[];
  newResearchRequestIds: string[];
  closedResearchRequestIds: string[];
  capabilitiesAdded: string[];
  capabilitiesRemoved: string[];
  excludedCapabilitiesAdded: string[];
  excludedCapabilitiesRemoved: string[];
}

/** Pure diff — used to populate a CONTRACT_UPDATED event's details. Never triggers any action by itself; the Campaign Supervisor decides what (if anything) to do with it. */
export function diffAamrContract(previous: AamrContract, next: AamrContract): ContractDiffSummary {
  const gapIds = (c: AamrContract) => new Set(c.openTestableGaps.map((g) => g.gapId));
  const dnrIds = (c: AamrContract) => new Set(c.doNotRediscover.map((d) => d.mechanismId));
  const openRequestIds = (c: AamrContract) => new Set(c.researchRequests.filter((r) => r.status === "OPEN").map((r) => r.requestId));

  // AAMR's real testability model is per-capability with four states (see
  // types.ts's AamrTestabilityStatus doc comment) — the diff tracks the two
  // most decision-relevant transitions (newly CAN_TEST_NOW / newly
  // CANNOT_TEST_NOW) under the same field names as before, rather than
  // growing a full per-status transition matrix nothing currently needs.
  const capsWithStatus = (c: AamrContract, status: AamrTestabilityStatus) =>
    new Set(c.testabilityEnvelope.entries.filter((e) => e.status === status).map((e) => e.capability));

  return {
    newGapIds: setDiff(gapIds(next), gapIds(previous)),
    closedGapIds: setDiff(gapIds(previous), gapIds(next)),
    newDoNotRediscoverIds: setDiff(dnrIds(next), dnrIds(previous)),
    newResearchRequestIds: setDiff(openRequestIds(next), openRequestIds(previous)),
    closedResearchRequestIds: setDiff(openRequestIds(previous), openRequestIds(next)),
    capabilitiesAdded: setDiff(capsWithStatus(next, "CAN_TEST_NOW"), capsWithStatus(previous, "CAN_TEST_NOW")),
    capabilitiesRemoved: setDiff(capsWithStatus(previous, "CAN_TEST_NOW"), capsWithStatus(next, "CAN_TEST_NOW")),
    excludedCapabilitiesAdded: setDiff(capsWithStatus(next, "CANNOT_TEST_NOW"), capsWithStatus(previous, "CANNOT_TEST_NOW")),
    excludedCapabilitiesRemoved: setDiff(capsWithStatus(previous, "CANNOT_TEST_NOW"), capsWithStatus(next, "CANNOT_TEST_NOW")),
  };
}

function setDiff<T>(a: Set<T>, b: Set<T>): T[] {
  return [...a].filter((x) => !b.has(x));
}
