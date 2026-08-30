import { describe, it, expect, vi } from "vitest";

/**
 * The failure that made every "surface it" path unreachable.
 *
 * Both Redis clients were built with `maxRetriesPerRequest: null` (BullMQ
 * requires it) and `enableOfflineQueue` left at its default `true`. ioredis
 * only flushes its pending command queue with an error when
 * `maxRetriesPerRequest` is a NUMBER — so with Redis down, a command issued on
 * such a client is buffered and retried forever: it neither resolves nor
 * rejects.
 *
 * Every recently-added error path is built on that rejection, and every one of
 * them was therefore dead code:
 *
 *  - interruptRun hangs instead of returning its 503, so pressing Stop reports
 *    nothing at all rather than reporting that nothing was aborted;
 *  - publishBestEffort's catch — the one place that records "the change is
 *    committed but no worker was signalled" — never runs;
 *  - createRun's / resumeRun's / appendRunMessage's enqueue compensations never
 *    execute, because `queue.add` never settles either.
 *
 * A request that hangs forever is worse than one that fails, because nothing
 * downstream can tell the difference between it and slow work.
 */

const { ioredisCtor } = vi.hoisted(() => ({
  ioredisCtor: vi.fn().mockImplementation(() => ({
    // publishControl waits for the socket before its first command; "ready" is
    // an established connection. See tests/control-publish-readiness.test.ts,
    // which exercises the not-yet-ready case against a real Redis.
    status: "ready",
    on: vi.fn(),
    off: vi.fn(),
    publish: vi.fn().mockResolvedValue(0),
  })),
}));

vi.mock("ioredis", () => ({ default: ioredisCtor }));
vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation(() => ({ add: vi.fn(), getJob: vi.fn() })),
  QueueEvents: vi.fn().mockImplementation(() => ({})),
}));
vi.mock("@/lib/utils/env", () => ({ env: () => ({ REDIS_URL: "redis://127.0.0.1:56379" }) }));

import { bullConnection } from "@/lib/jobs/queue";
import { publishControl } from "@/lib/realtime/control";

function optionsOfLastConstruction(): Record<string, unknown> {
  const call = ioredisCtor.mock.calls.at(-1);
  return (call?.[1] ?? {}) as Record<string, unknown>;
}

describe("Redis clients whose commands must be able to fail", () => {
  it("builds the BullMQ connection with the offline queue disabled", () => {
    bullConnection();
    const opts = optionsOfLastConstruction();
    // Both matter together: null retries is what disables ioredis's own
    // error-flush, so the offline queue becomes an unbounded buffer.
    expect(opts.maxRetriesPerRequest).toBeNull();
    expect(opts.enableOfflineQueue).toBe(false);
  });

  it("builds the control pub client with the offline queue disabled", async () => {
    await publishControl("run-offline-probe", { type: "interrupt", reason: "probe" });
    const opts = optionsOfLastConstruction();
    expect(opts.maxRetriesPerRequest).toBeNull();
    expect(opts.enableOfflineQueue).toBe(false);
  });

  it(
    "characterisation: the old option pair really does hang, and the new one really does reject",
    async () => {
      // Against the real ioredis, not the mock above — the whole finding is a
      // claim about that library's behaviour, and a mock cannot corroborate it.
      // Port 1 has nothing listening, so neither client ever reaches `ready`.
      const { default: RealIORedis } = await vi.importActual<typeof import("ioredis")>("ioredis");

      const settlesWithin = (p: Promise<unknown>, ms: number) =>
        Promise.race([
          p.then(
            () => "settled",
            () => "settled",
          ),
          new Promise<string>((resolve) => setTimeout(() => resolve("pending"), ms)),
        ]);

      const oldWay = new RealIORedis({
        host: "127.0.0.1",
        port: 1,
        maxRetriesPerRequest: null,
        enableOfflineQueue: true,
        retryStrategy: () => 50,
      });
      const newWay = new RealIORedis({
        host: "127.0.0.1",
        port: 1,
        maxRetriesPerRequest: null,
        enableOfflineQueue: false,
        retryStrategy: () => 50,
      });
      oldWay.on("error", () => {});
      newWay.on("error", () => {});

      try {
        expect(await settlesWithin(oldWay.publish("c", "m"), 600)).toBe("pending");
        expect(await settlesWithin(newWay.publish("c", "m"), 600)).toBe("settled");
      } finally {
        oldWay.disconnect();
        newWay.disconnect();
      }
    },
    15_000,
  );
});
