/**
 * Classifies a candidate research target against a loaded AAMR contract
 * (2026-08-24). Pure function, no I/O, no LLM. Only mechanical, exact
 * (normalized) matching — DO_NOT_REDISCOVER aliases, explicit gap/request
 * ids, capability set membership. Anything requiring real semantic
 * judgment ("is this new idea actually the same mechanism as that
 * free-text gap description") is a human/LLM decision made *before*
 * constructing the CandidateTarget (by choosing to set targetsGapId /
 * targetsRequestId / atomicMechanism in the first place), not something
 * this module guesses at.
 */
import type { AamrContract, CandidateTarget, TargetClassification } from "./types";

export function classifyResearchTarget(target: CandidateTarget, contract: AamrContract): TargetClassification {
  // 1. DO_NOT_REDISCOVER — highest-priority exclusion, checked first regardless of any other match.
  const dnrMatch = findDoNotRediscoverMatch(target.atomicMechanism, contract.doNotRediscover);
  if (dnrMatch) {
    return {
      status: "DO_NOT_REDISCOVER",
      reason: dnrMatch.reopenCondition
        ? `matches DO_NOT_REDISCOVER "${dnrMatch.canonicalName}" (alias match) — has a reopen condition ("${dnrMatch.reopenCondition}") not auto-evaluated here; treat as DO_NOT_REDISCOVER until a human/agent explicitly confirms the condition is met`
        : `matches DO_NOT_REDISCOVER "${dnrMatch.canonicalName}" (alias match), no reopen condition on record`,
      matchedDoNotRediscover: dnrMatch,
    };
  }

  // 2. Hard precondition failure — shared with bridge-intake.ts's
  // TESTABILITY_COMPATIBLE gate via checkCapabilities() below, so the two
  // call sites (general target classification vs. the AAMR request intake
  // gate) can never silently drift from each other.
  const capCheck = checkCapabilities(target.requiredCapabilities, contract);
  if (capCheck.status === "PRECONDITION_UNAVAILABLE") {
    return { status: "PRECONDITION_UNAVAILABLE", reason: capCheck.reason };
  }

  // 3. Resolve an explicit request/gap reference, if given.
  const request = target.targetsRequestId
    ? contract.researchRequests.find((r) => r.requestId === target.targetsRequestId)
    : undefined;
  if (target.targetsRequestId && !request) {
    return { status: "UNKNOWN", reason: `targetsRequestId "${target.targetsRequestId}" not found in the loaded contract` };
  }
  if (request && request.status !== "OPEN") {
    return {
      status: "DO_NOT_REDISCOVER",
      reason: `request "${request.requestId}" is no longer OPEN (status: ${request.status}) — do not treat as an active priority`,
      matchedResearchRequest: request,
    };
  }

  const gapId = target.targetsGapId ?? request?.gapId;
  const gap = gapId ? contract.openTestableGaps.find((g) => g.gapId === gapId) : undefined;
  if (gapId && !gap) {
    return { status: "UNKNOWN", reason: `targetsGapId "${gapId}" not found in the loaded contract's openTestableGaps` };
  }

  if (gap?.dependsOn && gap.dependsOn.length > 0) {
    return {
      status: "WAITING_FOR_EXPERIMENT",
      reason: `gap "${gap.gapId}" depends on unresolved: ${gap.dependsOn.join(", ")} — do not spend a full research run on this until the dependency is confirmed closed`,
      matchedGap: gap,
      matchedResearchRequest: request,
    };
  }

  // 4. Soft precondition uncertainty — CAN_TEST_WITH_PRECONDITION and
  // UNKNOWN are each a real, distinct AAMR status (not just "not
  // excluded"), and a capability AAMR's envelope never mentions at all is
  // treated the same conservative way: needs a cheap check first, never
  // silently assumed available.
  //
  // Gated on there actually being a matched request or gap. TESTABLE_WITH_-
  // PRECONDITION is one of the two statuses allowed to become a run's target
  // (campaign contract §4), so returning it for a target the contract has no
  // opinion on at all would promote "we know nothing about this" into "this
  // is runnable pending a cheap check" — the exact upgrade-by-default this
  // filter exists to prevent.
  if (capCheck.status === "UNCERTAIN" && (request || gap)) {
    return {
      status: "TESTABLE_WITH_PRECONDITION",
      reason: capCheck.reason,
      matchedGap: gap,
      matchedResearchRequest: request,
      uncertainCapabilities: capCheck.uncertainCapabilities,
    };
  }

  if (capCheck.status === "AVAILABLE" && (request || gap)) {
    return {
      status: "TESTABLE_NOW",
      reason: request
        ? `matches OPEN AAMR research request "${request.requestId}"${gap ? ` targeting gap "${gap.gapId}"` : ""}, no unresolved dependency, no capability uncertainty`
        : `matches open gap "${gap!.gapId}", no unresolved dependency, no capability uncertainty`,
      matchedGap: gap,
      matchedResearchRequest: request,
    };
  }

  return {
    status: "UNKNOWN",
    reason:
      "no DO_NOT_REDISCOVER match, no precondition conflict, and no specific gap/request reference given — the contract has no direct opinion on this target; classify via independent judgment" +
      (capCheck.status === "UNCERTAIN" ? ` (also: ${capCheck.reason})` : ""),
    uncertainCapabilities: capCheck.status === "UNCERTAIN" ? capCheck.uncertainCapabilities : undefined,
  };
}

/** Exported so bridge-intake.ts's NOT_DO_NOT_REDISCOVER gate can run independently of TESTABILITY_COMPATIBLE — a real AAMR request can supply requiredCapabilities without atomicMechanism (confirmed 2026-08-25), so the two checks must not be gated behind the same field. */
export function findDoNotRediscoverMatch(atomicMechanism: string, entries: AamrContract["doNotRediscover"]) {
  const needle = normalize(atomicMechanism);
  for (const entry of entries) {
    const names = [entry.canonicalName, ...entry.aliases].map(normalize);
    if (names.includes(needle)) return entry;
  }
  return null;
}

export interface CapabilityCheckResult {
  status: "AVAILABLE" | "PRECONDITION_UNAVAILABLE" | "UNCERTAIN";
  reason: string;
  missingCapabilities?: string[];
  uncertainCapabilities?: string[];
}

/**
 * Checks a set of required capabilities against AAMR's real per-capability
 * testability model — CANNOT_TEST_NOW is the only hard block;
 * CAN_TEST_WITH_PRECONDITION, UNKNOWN, and a capability AAMR's envelope
 * never mentions at all are each treated the same conservative way (needs
 * a cheap check first, never silently assumed available). Shared by
 * classifyResearchTarget's own precondition steps and bridge-intake.ts's
 * TESTABILITY_COMPATIBLE gate, so the two can never silently drift.
 */
export function checkCapabilities(requiredCapabilities: string[], contract: AamrContract): CapabilityCheckResult {
  const statusForCapability = (cap: string) => contract.testabilityEnvelope.entries.find((e) => e.capability === cap)?.status;

  // An empty requirement list is not a satisfied one. Every filter below is
  // vacuously true over [], so this returned AVAILABLE with the reason "all
  // required capabilities confirmed CAN_TEST_NOW" for a target that named no
  // capabilities at all — a confident statement about AAMR's testability
  // envelope derived from never consulting it. classifyResearchTarget then
  // reported TESTABLE_NOW "no capability uncertainty" and a paid research run
  // could be spent on a target whose preconditions were never stated.
  if (requiredCapabilities.length === 0) {
    return {
      status: "UNCERTAIN",
      uncertainCapabilities: [],
      reason:
        "no requiredCapabilities were stated on this target, so nothing was checked against AAMR's testability envelope — " +
        "needs the capabilities named (or a cheap check) before this can be called testable",
    };
  }

  // An envelope with no entries answers nothing about any capability; every
  // lookup below would come back undefined and fall into UNCERTAIN anyway,
  // but say so explicitly rather than as a coincidence of the filters.
  if (contract.testabilityEnvelope.entries.length === 0) {
    return {
      status: "UNCERTAIN",
      uncertainCapabilities: [...requiredCapabilities],
      reason: `the loaded contract's testability envelope has no entries, so none of ${requiredCapabilities.join(", ")} could be checked`,
    };
  }

  const missingCapabilities = requiredCapabilities.filter((cap) => statusForCapability(cap) === "CANNOT_TEST_NOW");
  if (missingCapabilities.length > 0) {
    return {
      status: "PRECONDITION_UNAVAILABLE",
      missingCapabilities,
      reason: `requires capabilities AAMR's testability envelope marks CANNOT_TEST_NOW: ${missingCapabilities.join(", ")}`,
    };
  }

  const uncertainCapabilities = requiredCapabilities.filter((cap) => {
    const status = statusForCapability(cap);
    return status === undefined || status === "CAN_TEST_WITH_PRECONDITION" || status === "UNKNOWN";
  });
  if (uncertainCapabilities.length > 0) {
    return {
      status: "UNCERTAIN",
      uncertainCapabilities,
      reason: `capabilities not confirmed CAN_TEST_NOW by AAMR's testability envelope, needs a cheap check first: ${uncertainCapabilities.join(", ")}`,
    };
  }

  return { status: "AVAILABLE", reason: "all required capabilities confirmed CAN_TEST_NOW" };
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * The three optional handoff frontmatter fields (source_request_id,
 * source_gap_id, researchos_run_id) a candidate file should carry when it
 * responds to a specific AAMR request — derived from the same target/
 * classification objects used for the testability decision, so the link
 * back to the originating request can never silently drop between
 * classification and the written handoff file.
 */
export function buildHandoffRequestLinkage(
  target: CandidateTarget,
  classification: TargetClassification,
  researchosRunId?: string,
): { source_request_id?: string; source_gap_id?: string; researchos_run_id?: string } {
  return {
    source_request_id: classification.matchedResearchRequest?.requestId ?? target.targetsRequestId,
    source_gap_id: classification.matchedGap?.gapId ?? target.targetsGapId,
    researchos_run_id: researchosRunId,
  };
}
