import { redisClient } from "@/lib/agents/core/locks";

/**
 * Sliding-window-ish per-user rate limiter using a single Redis round trip.
 *
 * INCR and EXPIRE used to be two separate calls, with the EXPIRE issued only
 * when the counter came back as 1. Anything that dropped the second call — a
 * connection reset between the two, the process dying, a Redis failover — left
 * the counter at 1 with no TTL, i.e. a key that never expires. The counter then
 * climbs past the limit and stays there: that user can never create a run
 * again, and nothing reports it, because from the endpoint's point of view the
 * limiter is simply answering "no". A window that silently becomes permanent is
 * the failure this script exists to prevent, not a mild one.
 *
 * The Lua below is one atomic operation: the counter and its expiry are always
 * written together, and a key found without a TTL (one stranded by the old
 * two-call version, or by a manual SET) is repaired rather than trusted.
 */
const RATE_LIMIT_SCRIPT = `
local current = redis.call("INCR", KEYS[1])
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

export async function checkRateLimit(opts: {
  key: string;
  limit: number;
  windowSeconds: number;
}): Promise<{ ok: boolean; remaining: number; retryAfter?: number }> {
  const redis = redisClient();
  const fullKey = `researchos:rl:${opts.key}`;
  const [current, ttl] = (await redis.eval(
    RATE_LIMIT_SCRIPT,
    1,
    fullKey,
    String(opts.windowSeconds),
  )) as [number, number];
  const ok = current <= opts.limit;
  return {
    ok,
    remaining: Math.max(0, opts.limit - current),
    retryAfter: ok ? undefined : ttl > 0 ? ttl : opts.windowSeconds,
  };
}
