import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * [3] The control channel must not report a delivery it did not make.
 *
 * publishControl used to wrap the PUBLISH in try/catch and return void, and
 * subscribeControl used to warn on a failed SUBSCRIBE and then hand back a
 * well-formed subscription object. So `interruptRun` answered 200 whether the
 * worker got the abort or the Redis connection was dead, and the harness held a
 * subscription that could never fire while believing the run was interruptible.
 * An interrupt has no durable half — the message is the entire mechanism.
 *
 * Redis is mocked here because the failures under test are transport failures;
 * a live Redis cannot be made to fail on demand.
 */

const { redisMock } = vi.hoisted(() => ({
  redisMock: {
    // publishControl waits for the socket before its first command (the pub
    // client runs with enableOfflineQueue: false, so a command issued before
    // the connection is writable is rejected outright). These cases are about
    // failures on an ALREADY-ESTABLISHED connection, which is what "ready" is.
    status: "ready",
    publish: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
  },
}));

vi.mock("ioredis", () => ({ default: vi.fn().mockImplementation(() => redisMock) }));
vi.mock("@/lib/utils/env", () => ({ env: () => ({ REDIS_URL: "redis://127.0.0.1:56379" }) }));

import { publishControl, subscribeControl, _resetLocalControlBus } from "@/lib/realtime/control";

beforeEach(() => {
  _resetLocalControlBus();
  redisMock.publish.mockReset().mockResolvedValue(0);
  redisMock.subscribe.mockReset().mockResolvedValue(undefined);
  redisMock.on.mockClear();
  redisMock.off.mockClear();
});

describe("publishControl reports delivery", () => {
  it("returns the subscriber count Redis actually reached", async () => {
    redisMock.publish.mockResolvedValue(3);

    const delivery = await publishControl("run-1", { type: "interrupt" });

    expect(delivery.redisSubscribers).toBe(3);
    expect(delivery.localListeners).toBe(0);
  });

  it("counts in-process listeners so single-process runs are not reported as undelivered", async () => {
    const sub = await subscribeControl("run-2", () => {});
    try {
      const delivery = await publishControl("run-2", { type: "interrupt" });
      expect(delivery.localListeners).toBe(1);
    } finally {
      await sub.unsubscribe();
    }
  });

  it("rejects when the publish itself failed, instead of warning and returning", async () => {
    redisMock.publish.mockRejectedValue(new Error("connection reset"));

    await expect(publishControl("run-3", { type: "interrupt" })).rejects.toThrow("connection reset");
  });
});

describe("subscribeControl reports failure to subscribe", () => {
  it("rejects instead of returning a subscription that can never receive anything", async () => {
    redisMock.subscribe.mockRejectedValue(new Error("SUBSCRIBE failed"));

    await expect(subscribeControl("run-4", () => {})).rejects.toThrow("SUBSCRIBE failed");
  });

  it("leaves no half-built subscription behind when it fails", async () => {
    redisMock.subscribe.mockRejectedValue(new Error("SUBSCRIBE failed"));

    await subscribeControl("run-5", () => {}).catch(() => undefined);

    // The local handler is registered before the remote SUBSCRIBE is attempted;
    // if it survived the failure, later publishes would report a listener that
    // is attached to a subscription the caller never received.
    const delivery = await publishControl("run-5", { type: "interrupt" });
    expect(delivery.localListeners).toBe(0);
    expect(redisMock.off).toHaveBeenCalledWith("message", expect.any(Function));
  });
});
