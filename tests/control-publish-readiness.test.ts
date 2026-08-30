import { describe, it, expect, afterAll, vi } from "vitest";

/**
 * The regression `enableOfflineQueue: false` introduced, and the reason both
 * halves of this behaviour need a real Redis to be checked at all.
 *
 * Disabling the offline queue is what stops a publish against a dead Redis from
 * hanging forever (see tests/redis-offline-queue.test.ts). But it also makes
 * ioredis reject any command issued before the socket is writable — and ioredis
 * connects asynchronously, so the FIRST publishControl in a fresh process,
 * against a perfectly healthy Redis, threw "Stream isn't writeable and
 * enableOfflineQueue options is false". Every Stop, cancel and config update
 * after a deploy would have failed once, for no reason.
 *
 * That was found by running a cold-start probe by hand, not by a test: the
 * existing control tests delete REDIS_URL to use the in-process fallback, and
 * the option test mocks ioredis, so neither could ever see it. These two run
 * against the real client — one healthy, one unreachable — because the whole
 * question is what the socket does.
 */

const ORIGINAL_REDIS_URL = process.env.REDIS_URL;
const HEALTHY_REDIS_URL = ORIGINAL_REDIS_URL ?? "redis://127.0.0.1:56379";

afterAll(() => {
  if (ORIGINAL_REDIS_URL === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = ORIGINAL_REDIS_URL;
});

async function freshControlModule(redisUrl: string) {
  vi.resetModules();
  process.env.REDIS_URL = redisUrl;
  return import("@/lib/realtime/control");
}

describe("publishControl on a connection that is not warm yet", () => {
  it("publishes on the first call after process start, against a healthy Redis", async () => {
    const control = await freshControlModule(HEALTHY_REDIS_URL);
    try {
      // No warm-up, no sleep: exactly what an API route does when the process
      // has just started and someone presses Stop.
      const delivery = await control.publishControl("readiness-probe", { type: "config_updated" });
      expect(typeof delivery.redisSubscribers).toBe("number");
    } finally {
      control._resetControlRedisClients();
    }
  }, 15_000);

  it("rejects within a bounded wait when Redis is unreachable, rather than hanging", async () => {
    const control = await freshControlModule("redis://127.0.0.1:1");
    try {
      const started = Date.now();
      await expect(
        control.publishControl("readiness-probe", { type: "interrupt" }),
      ).rejects.toThrow(/not ready|Stream isn't writeable|ended before it was ready|closed/);
      // The bound is the point. Waiting for `ready` without one reintroduces the
      // original hang: with Redis down ioredis reconnects forever and never
      // emits `end`, so interruptRun would never reach its 503.
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      control._resetControlRedisClients();
    }
  }, 20_000);
});
