/**
 * Worker startup preconditions.
 *
 * Kept in its own module so it can be exercised without importing
 * `workers/index.ts`, which opens a Redis connection and starts consuming the
 * queue the moment it is imported.
 */
import { env, hasActiveProviderKey } from "@/lib/utils/env";

/**
 * Refuse to run without a key for the selected provider.
 *
 * A worker with no key still accepts jobs. Every model call then throws
 * "<PROVIDER>_API_KEY is not set", the circuit breaker trips on the repeated
 * failures, the supervisor returns `blocked`, and finalizeWithLimit writes the
 * run as `completed_with_limit` with a partial report — byte-for-byte the same
 * status, event type and artefact a run produces when it legitimately exhausts
 * its budget. The durable record cannot distinguish "this machine was
 * misconfigured" from "this research question was expensive", and the run has
 * consumed its iteration budget to record that.
 *
 * `hasActiveProviderKey()` was already being called at startup — its answer
 * went into a log line and was discarded.
 */
export function assertWorkerPreflight(): void {
  const cfg = env();
  if (!hasActiveProviderKey()) {
    const keyName = cfg.LLM_PROVIDER === "deepseek" ? "DEEPSEEK_API_KEY" : "ANTHROPIC_API_KEY";
    throw new Error(
      `${keyName} is not configured for LLM_PROVIDER=${cfg.LLM_PROVIDER}. ` +
        "Refusing to start: a worker without a provider key accepts jobs it cannot complete and " +
        "records the resulting failures as completed_with_limit runs.",
    );
  }
}
