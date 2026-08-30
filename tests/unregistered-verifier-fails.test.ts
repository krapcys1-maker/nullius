import { describe, it, expect } from "vitest";
import { verifyTask, VERIFIERS } from "@/lib/agents/core/verification";

/**
 * An agent with no registered verifier must fail verification, not pass it.
 *
 * `verifyTask` used to end with
 *   `if (!fn) return { passed: true, reason: "no verifier registered" }`
 * — this project's recurring defect (an absence of checking recorded as a
 * successful check) sitting inside the one function written to catch it. The
 * harness marks a task completed on `passed`, so an agent nobody had written a
 * verifier for advanced the run on work nothing confirmed.
 *
 * Failing closed is safe rather than disruptive because the path is
 * unreachable today: every dispatchable agent has a verifier, and the
 * exhaustive Record type on VERIFIERS is what keeps that true. The only way to
 * reach it is to add an agent and forget its verifier, which is exactly the
 * case that should stop a run.
 */
describe("verifyTask with no registered verifier", () => {
  it("fails, and says what to do about it", async () => {
    const result = await verifyTask("run-id", "task-id", "AgentNobodyRegistered");

    expect(result.passed).toBe(false);
    expect(result.reason).toContain("AgentNobodyRegistered");
    expect(result.reason).toContain("VERIFIERS");
  });

  it("still dispatches to a registered verifier", async () => {
    // The guard against over-correction: failing closed must not break the
    // normal path. InitializerAgent's verifier queries the database and will
    // fail for a run id that does not exist — the point here is that it RAN,
    // which the distinct reason string proves.
    const result = await verifyTask("run-that-does-not-exist", "task-id", "InitializerAgent");

    expect(result.reason).not.toContain("No verifier is registered");
  });

  it("registers a verifier for every agent the supervisor can dispatch", async () => {
    // The runtime half of the compile-time guarantee. If someone widens the
    // agent union and the Record type is loosened rather than satisfied, this
    // still catches it.
    const DISPATCHABLE = [
      "InitializerAgent",
      "LiteratureRetrievalAgent",
      "DomainRetrievalAgent",
      "GenerationAgent",
      "ProximityAgent",
      "ReflectionAgent",
      "VerificationAgent",
      "RankingAgent",
      "EvolutionAgent",
      "MetaReviewAgent",
      "CompletionAssessorAgent",
    ];
    const registered = Object.keys(VERIFIERS);
    const missing = DISPATCHABLE.filter((a) => !registered.includes(a));

    expect(missing, `agents dispatchable with no verifier: ${missing.join(", ")}`).toEqual([]);
  });
});
