import { describe, it, expect, vi } from "vitest";

/**
 * [4] A queue that connected somewhere else entirely, and said nothing.
 *
 * REDIS_URL is optional in the env schema, and `bullConnection()` did
 * `new IORedis(env().REDIS_URL!)`. ioredis does not reject `undefined` — it
 * falls back to localhost:6379. So a process started without REDIS_URL built a
 * working-looking queue against the wrong Redis (or against nothing, retrying
 * forever), every enqueue reported success, the run row said `queued`, and the
 * intended queue never saw a single job. agents/core/locks.ts already refuses
 * this exact case; the queue did not.
 */

const { ioredisCtor } = vi.hoisted(() => ({ ioredisCtor: vi.fn().mockImplementation(() => ({})) }));

vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation(() => ({ add: vi.fn(), getJob: vi.fn() })),
  QueueEvents: vi.fn().mockImplementation(() => ({})),
}));
vi.mock("ioredis", () => ({ default: ioredisCtor }));
vi.mock("@/lib/utils/env", () => ({ env: () => ({}) }));

import { bullConnection, researchQueue } from "@/lib/jobs/queue";

describe("bullConnection without REDIS_URL", () => {
  it("throws instead of silently connecting to localhost:6379", () => {
    expect(() => bullConnection()).toThrow(/REDIS_URL/);
    // The point of the fix: no client is constructed at all. A constructed
    // client is a connection to somewhere nobody asked for.
    expect(ioredisCtor).not.toHaveBeenCalled();
  });

  it("refuses to build a queue on that connection", () => {
    expect(() => researchQueue()).toThrow(/REDIS_URL/);
  });
});
