import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * [6] A worker with no provider key must not accept work.
 *
 * Every model call throws "<PROVIDER>_API_KEY is not set", the circuit breaker
 * trips, the supervisor returns `blocked`, and finalizeWithLimit writes the run
 * as `completed_with_limit` with a partial report — the same status, the same
 * event type and the same artefact a run produces when it legitimately runs out
 * of budget. The record of "this machine was misconfigured" is written as "this
 * research question was expensive", and the run burned its iteration budget
 * producing it. `hasActiveProviderKey()` was already being computed at startup;
 * its answer went into a log line and was discarded.
 */

const { envMock, hasActiveProviderKeyMock } = vi.hoisted(() => ({
  envMock: vi.fn(),
  hasActiveProviderKeyMock: vi.fn(),
}));

vi.mock("@/lib/utils/env", () => ({
  env: envMock,
  hasActiveProviderKey: hasActiveProviderKeyMock,
}));

import { assertWorkerPreflight } from "@/workers/preflight";

beforeEach(() => {
  envMock.mockReturnValue({ LLM_PROVIDER: "deepseek" });
  hasActiveProviderKeyMock.mockReturnValue(true);
});

describe("worker preflight", () => {
  it("refuses to start when the selected provider has no key", () => {
    hasActiveProviderKeyMock.mockReturnValue(false);
    expect(() => assertWorkerPreflight()).toThrow(/DEEPSEEK_API_KEY is not configured/);
  });

  it("names the key the configured provider actually needs", () => {
    envMock.mockReturnValue({ LLM_PROVIDER: "anthropic" });
    hasActiveProviderKeyMock.mockReturnValue(false);
    expect(() => assertWorkerPreflight()).toThrow(/ANTHROPIC_API_KEY/);
  });

  it("starts normally when the key is present", () => {
    expect(() => assertWorkerPreflight()).not.toThrow();
  });

  /**
   * Static, because importing workers/index.ts starts consuming the queue. What
   * matters is not only that the check exists but that it runs before the
   * worker is able to claim a job.
   */
  it("is asserted by the worker before it creates the BullMQ Worker", () => {
    const src = readFileSync(join(__dirname, "..", "src", "workers", "index.ts"), "utf-8");
    const assertAt = src.indexOf("assertWorkerPreflight()");
    const workerAt = src.indexOf("new Worker(");
    expect(assertAt).toBeGreaterThan(-1);
    expect(workerAt).toBeGreaterThan(-1);
    expect(assertAt).toBeLessThan(workerAt);
  });
});
