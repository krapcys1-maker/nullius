import "dotenv/config";
import { describe, it, expect, afterAll, vi } from "vitest";
import { redisClient } from "@/lib/agents/core/locks";
import { checkRateLimit } from "@/lib/utils/rate-limit";

/**
 * [9] The rate-limit window must not be able to become permanent.
 *
 * The limiter used to issue INCR and then, only when the counter came back as
 * 1, a separate EXPIRE. Anything that dropped that second round trip — a reset
 * connection, the process dying between the two, a failover — left a counter
 * with no TTL. It then climbs past the limit and stays there forever: that user
 * can never create a run again, and nothing anywhere reports it, because from
 * the endpoint's side the limiter is simply answering "no".
 *
 * Runs against the real Redis, like advisory-lock.test.ts: a mocked client
 * proves nothing about atomicity.
 */

const key = `test-rl-${process.pid}-${Date.now()}`;
const fullKey = `researchos:rl:${key}`;

afterAll(async () => {
  await redisClient().del(fullKey);
});

describe("checkRateLimit", () => {
  it("sets the counter and its expiry in one round trip", async () => {
    const redis = redisClient();
    const incr = vi.spyOn(redis, "incr");
    const expire = vi.spyOn(redis, "expire");
    try {
      const first = await checkRateLimit({ key, limit: 3, windowSeconds: 60 });

      expect(first).toMatchObject({ ok: true, remaining: 2 });
      // A separate INCR/EXPIRE pair is the defect itself: there is a moment
      // where the key exists with no expiry.
      expect(incr).not.toHaveBeenCalled();
      expect(expire).not.toHaveBeenCalled();
      // The key never exists without a TTL. -1 means "no expiry" — the
      // permanently rate-limited user.
      expect(await redis.ttl(fullKey)).toBeGreaterThan(0);
    } finally {
      incr.mockRestore();
      expire.mockRestore();
    }
  });

  it("repairs a key that somehow has no expiry instead of locking the user out forever", async () => {
    const redis = redisClient();
    // Exactly the state the old two-call version could leave behind: a counter
    // over the limit, with no TTL.
    await redis.del(fullKey);
    await redis.set(fullKey, "99");
    expect(await redis.ttl(fullKey)).toBe(-1);

    const result = await checkRateLimit({ key, limit: 3, windowSeconds: 60 });

    expect(result.ok).toBe(false);
    expect(await redis.ttl(fullKey)).toBeGreaterThan(0);
    expect(result.retryAfter).toBeGreaterThan(0);
  });

  it("still counts and still refuses past the limit", async () => {
    const redis = redisClient();
    await redis.del(fullKey);

    const results = [];
    for (let i = 0; i < 4; i++) {
      results.push(await checkRateLimit({ key, limit: 3, windowSeconds: 60 }));
    }

    expect(results.map((r) => r.ok)).toEqual([true, true, true, false]);
    expect(results[3].retryAfter).toBeGreaterThan(0);
    expect(results[3].remaining).toBe(0);
  });
});
