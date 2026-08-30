import { describe, it, expect } from "vitest";
import { classifyResearchTarget, buildHandoffRequestLinkage } from "@/lib/campaign/research-target-filter";
import type { AamrContract, CandidateTarget } from "@/lib/campaign/types";

const BASE_CONTRACT: AamrContract = {
  schemaVersion: "1",
  generatedAt: new Date().toISOString(),
  aamrCommit: "abc123",
  // Real, per-capability testability model (confirmed 2026-08-25 against
  // AAMR's actual published contract) — CAN_TEST_NOW / CANNOT_TEST_NOW are
  // the two states classifyResearchTarget treats as decisive; the other
  // two (CAN_TEST_WITH_PRECONDITION, UNKNOWN) are exercised in the
  // "uncertain capability" test below via a capability this list omits.
  testabilityEnvelope: {
    entries: [
      { capability: "retrieval", status: "CAN_TEST_NOW", reason: "dominant tested category" },
      { capability: "embeddings", status: "CAN_TEST_NOW", reason: "local, free" },
      { capability: "self-consistency-sampling", status: "CAN_TEST_NOW", reason: "API-visible" },
      { capability: "model-fine-tuning", status: "CANNOT_TEST_NOW", reason: "scope.md: out of scope during research phase" },
      { capability: "model-internal-activation-access", status: "CANNOT_TEST_NOW", reason: "scope.md system boundary" },
    ],
  },
  openTestableGaps: [
    { gapId: "gap-1", title: "context-sufficiency gate for compact-vs-raw escalation", status: "OPEN", priority: "high" },
    { gapId: "gap-2", title: "second-hop provenance search", status: "OPEN", priority: "medium", dependsOn: ["experiment-3"] },
  ],
  doNotRediscover: [
    {
      mechanismId: "mech-1",
      canonicalName: "Raw Provenance Expansion",
      aliases: ["verbatim fallback", "raw recovery", "compact-to-raw escalation"],
      status: "DROP_UNSUPPORTED_PENDING_RETEST",
      reopenCondition: "AAMR's own Experiment #3 (arena-provenance-clean-v2) completes",
    },
  ],
  researchRequests: [
    { requestId: "req-1", status: "OPEN", gapId: "gap-1", description: "cheap proxy signal for escalation gate" },
    { requestId: "req-2", status: "CLOSED", gapId: "gap-2", description: "already answered" },
  ],
};

function target(overrides: Partial<CandidateTarget> = {}): CandidateTarget {
  return {
    description: "some research direction",
    atomicMechanism: "some novel mechanism",
    requiredCapabilities: [],
    ...overrides,
  };
}

describe("classifyResearchTarget", () => {
  it("[2] PRECONDITION_UNAVAILABLE candidate cannot become the current test candidate", () => {
    const result = classifyResearchTarget(
      target({ atomicMechanism: "graph-to-parametric consolidation", requiredCapabilities: ["model-fine-tuning"] }),
      BASE_CONTRACT,
    );
    expect(result.status).toBe("PRECONDITION_UNAVAILABLE");
    // The two statuses allowed to become the current run's target, per the campaign contract §4:
    expect(result.status).not.toBe("TESTABLE_NOW");
    expect(result.status).not.toBe("TESTABLE_WITH_PRECONDITION");
  });

  it("[3] DO_NOT_REDISCOVER blocks an alias duplicate, not just an exact canonical-name match", () => {
    // Same family as the user's own example: "verbatim fallback" / "raw provenance escalation" / "raw recovery"
    const result = classifyResearchTarget(target({ atomicMechanism: "Verbatim Fallback" }), BASE_CONTRACT);
    expect(result.status).toBe("DO_NOT_REDISCOVER");
    expect(result.matchedDoNotRediscover?.canonicalName).toBe("Raw Provenance Expansion");
  });

  it("[3] DO_NOT_REDISCOVER match is case/punctuation-insensitive but does not fuzzy-guess an unrelated mechanism", () => {
    const unrelated = classifyResearchTarget(target({ atomicMechanism: "confidence-guided working memory eviction" }), BASE_CONTRACT);
    expect(unrelated.status).not.toBe("DO_NOT_REDISCOVER");
  });

  it("[3] a DO_NOT_REDISCOVER match with a reopen condition is still blocked (condition is never auto-evaluated)", () => {
    const result = classifyResearchTarget(target({ atomicMechanism: "raw recovery" }), BASE_CONTRACT);
    expect(result.status).toBe("DO_NOT_REDISCOVER");
    expect(result.reason).toContain("reopen condition");
  });

  it("[4] an OPEN request with no unresolved dependency and confirmed capabilities can enter the next run as TESTABLE_NOW", () => {
    const result = classifyResearchTarget(
      // requiredCapabilities is stated, and every entry is CAN_TEST_NOW in the
      // contract. TESTABLE_NOW must be earned by capabilities the envelope
      // actually confirms — it used to be reachable with `[]`, i.e. by naming
      // no capabilities at all (see the empty-set test below).
      target({ atomicMechanism: "semantic entropy escalation gate", targetsRequestId: "req-1", requiredCapabilities: ["retrieval", "embeddings"] }),
      BASE_CONTRACT,
    );
    expect(result.status).toBe("TESTABLE_NOW");
    expect(result.matchedResearchRequest?.requestId).toBe("req-1");
  });

  it("an OPEN request whose target names NO capabilities is never TESTABLE_NOW — an empty requirement list is not a satisfied one", () => {
    const result = classifyResearchTarget(
      target({ atomicMechanism: "semantic entropy escalation gate", targetsRequestId: "req-1", requiredCapabilities: [] }),
      BASE_CONTRACT,
    );
    expect(result.status).toBe("TESTABLE_WITH_PRECONDITION");
    expect(result.status).not.toBe("TESTABLE_NOW");
    expect(result.reason).toContain("no requiredCapabilities were stated");
  });

  it("a contract with an empty testability envelope confirms nothing, and says so as the reason", () => {
    // The generic per-capability path already reaches UNCERTAIN here (an
    // absent entry is treated as unconfirmed), so this is a diagnostics fix,
    // not a behaviour fix: the reason now names the empty envelope instead of
    // reporting a per-capability lookup that never had anything to look in.
    const emptyEnvelope: AamrContract = { ...BASE_CONTRACT, testabilityEnvelope: { entries: [] } };
    const result = classifyResearchTarget(
      target({ atomicMechanism: "semantic entropy escalation gate", targetsRequestId: "req-1", requiredCapabilities: ["retrieval"] }),
      emptyEnvelope,
    );
    expect(result.status).toBe("TESTABLE_WITH_PRECONDITION");
    expect(result.uncertainCapabilities).toContain("retrieval");
    expect(result.reason).toContain("testability envelope has no entries");
  });

  it("[5] WAITING_FOR_EXPERIMENT does not launch a run for a gap with an unresolved dependency", () => {
    const result = classifyResearchTarget(target({ atomicMechanism: "second-hop search design", targetsGapId: "gap-2" }), BASE_CONTRACT);
    expect(result.status).toBe("WAITING_FOR_EXPERIMENT");
    expect(result.reason).toContain("experiment-3");
  });

  it("a CLOSED request is not treated as an active priority", () => {
    const result = classifyResearchTarget(target({ atomicMechanism: "already answered thing", targetsRequestId: "req-2" }), BASE_CONTRACT);
    expect(result.status).not.toBe("TESTABLE_NOW");
  });

  it("uncertain (neither confirmed nor excluded) capability yields TESTABLE_WITH_PRECONDITION, not TESTABLE_NOW", () => {
    const result = classifyResearchTarget(
      target({ atomicMechanism: "semantic entropy escalation gate", targetsRequestId: "req-1", requiredCapabilities: ["frozen-local-embedding-model"] }),
      BASE_CONTRACT,
    );
    expect(result.status).toBe("TESTABLE_WITH_PRECONDITION");
    expect(result.uncertainCapabilities).toContain("frozen-local-embedding-model");
  });

  it("no contract opinion at all yields UNKNOWN, not a guessed status", () => {
    const result = classifyResearchTarget(target({ atomicMechanism: "something entirely unrelated" }), BASE_CONTRACT);
    expect(result.status).toBe("UNKNOWN");
  });

  it("capability uncertainty on a target with no matched gap/request stays UNKNOWN — it must not be upgraded to a runnable status", () => {
    // TESTABLE_WITH_PRECONDITION is one of the two statuses allowed to become
    // a run's target (see [2]). Capability uncertainty alone must not confer
    // it on a target the contract has no opinion about.
    const result = classifyResearchTarget(
      target({ atomicMechanism: "something entirely unrelated", requiredCapabilities: ["frozen-local-embedding-model"] }),
      BASE_CONTRACT,
    );
    expect(result.status).toBe("UNKNOWN");
    expect(result.uncertainCapabilities).toContain("frozen-local-embedding-model");
  });
});

describe("buildHandoffRequestLinkage", () => {
  it("[9] a handoff response retains source_request_id (and matched gap) through to its frontmatter fields", () => {
    const t = target({ atomicMechanism: "semantic entropy escalation gate", targetsRequestId: "req-1" });
    const classification = classifyResearchTarget(t, BASE_CONTRACT);
    const linkage = buildHandoffRequestLinkage(t, classification, "cmt7lcdfd0001lfzjs2bl5j8d");

    expect(linkage.source_request_id).toBe("req-1");
    expect(linkage.source_gap_id).toBe("gap-1"); // resolved from the matched request, not just echoed from the target
    expect(linkage.researchos_run_id).toBe("cmt7lcdfd0001lfzjs2bl5j8d");
  });

  it("falls back to the target's own explicit ids when the contract had no opinion (e.g. UNKNOWN classification)", () => {
    const t = target({ atomicMechanism: "something entirely unrelated", targetsGapId: "gap-99-not-in-contract" });
    const classification = classifyResearchTarget(t, BASE_CONTRACT);
    expect(classification.status).toBe("UNKNOWN");
    const linkage = buildHandoffRequestLinkage(t, classification);
    expect(linkage.source_gap_id).toBe("gap-99-not-in-contract"); // preserved even though the contract didn't resolve it
  });
});
