/**
 * Realtime control channel.
 *
 * Uses Redis Pub/Sub to deliver low-latency control signals (interrupt,
 * skip, config-updated) from API routes into the worker process so it can
 * abort an in-flight LLM call mid-stream.
 *
 * In-process emitter fallback: when REDIS_URL is unset (tests), control
 * messages are delivered locally via a Node EventEmitter so unit tests can
 * exercise the path without spinning up Redis.
 */
import IORedis, { type Redis } from "ioredis";
import { EventEmitter } from "events";
import { env } from "@/lib/utils/env";
import { logger } from "@/lib/utils/logger";

export type ControlMessage =
  | { type: "interrupt"; reason?: string }
  | { type: "skip"; agentName?: string; reason?: string }
  | { type: "config_updated" }
  | { type: "user_message"; preview?: string };

export interface ControlSubscription {
  unsubscribe: () => Promise<void>;
}

const RUN_PREFIX = "researchos:control:run:";
const channelFor = (runId: string) => `${RUN_PREFIX}${runId}`;

const localEmitter = new EventEmitter();
localEmitter.setMaxListeners(1000);

let _pub: Redis | null = null;
let _sub: Redis | null = null;

function pubClient(): Redis | null {
  const url = env().REDIS_URL;
  if (!url) return null;
  if (_pub) return _pub;
  // `enableOfflineQueue: false` is what makes publishControl's contract real.
  //
  // ioredis only flushes its pending command queue with an error when
  // `maxRetriesPerRequest` is a NUMBER. With it null and the offline queue at
  // its default `true`, `await r.publish(...)` against a Redis that is down
  // neither resolves nor rejects — it is buffered and retried forever. Every
  // caller written to surface that failure was therefore dead code:
  // interruptRun hung instead of returning its 503 (so the user's Stop reported
  // nothing at all, rather than reporting that nothing was aborted), and
  // publishBestEffort's catch — the one place that records "the change is
  // committed but the worker was not signalled" — never ran.
  //
  // Failing fast is the whole point here: an interrupt that cannot leave the
  // process has already failed; hanging only hides it.
  //
  // It also means the FIRST publish after this client is constructed must wait
  // for the socket — see awaitPubReady below. Found by running a cold-start
  // probe against a healthy Redis rather than by a test: the very first
  // publishControl in a fresh process threw "Stream isn't writeable and
  // enableOfflineQueue options is false", because ioredis connects
  // asynchronously and this call arrives microseconds later. BullMQ's Queue
  // does not have that problem — it awaits its connection's ready state before
  // every command — and neither may this.
  _pub = new IORedis(url, { maxRetriesPerRequest: null, enableReadyCheck: true, enableOfflineQueue: false });
  _pub.on("error", (e) => logger.warn({ err: String(e) }, "control pub redis error"));
  return _pub;
}

/**
 * How long a publish will wait for a connection that is not yet writable.
 *
 * Bounded on purpose, and the bound is the whole design. With Redis down,
 * ioredis's default retry strategy reconnects forever and never emits `end`, so
 * waiting for `ready` without a deadline reintroduces exactly the hang that
 * `enableOfflineQueue: false` exists to remove. Two seconds is far longer than
 * a healthy connect (single-digit milliseconds locally) and far shorter than a
 * user's patience with a Stop button.
 */
const PUB_READY_TIMEOUT_MS = 2_000;

async function awaitPubReady(r: Redis): Promise<void> {
  if (r.status === "ready") return;
  if (r.status === "end") throw new Error("control pub redis connection is closed");
  await new Promise<void>((resolve, reject) => {
    const settle = (err?: Error) => {
      clearTimeout(timer);
      r.off("ready", onReady);
      r.off("end", onEnd);
      if (err) reject(err);
      else resolve();
    };
    const onReady = () => settle();
    const onEnd = () => settle(new Error("control pub redis connection ended before it was ready"));
    const timer = setTimeout(
      () => settle(new Error(`control pub redis was not ready within ${PUB_READY_TIMEOUT_MS}ms`)),
      PUB_READY_TIMEOUT_MS,
    );
    timer.unref?.();
    r.on("ready", onReady);
    r.on("end", onEnd);
  });
}

function subClient(): Redis | null {
  const url = env().REDIS_URL;
  if (!url) return null;
  if (_sub) return _sub;
  // Deliberately NOT `enableOfflineQueue: false`, unlike the pub client above.
  // This is the worker's long-lived subscriber: it holds a subscription across
  // reconnects rather than issuing request/response commands whose caller is
  // waiting on an answer, and re-subscribing on reconnect is exactly the case
  // the offline queue exists for.
  _sub = new IORedis(url, { maxRetriesPerRequest: null, enableReadyCheck: true });
  _sub.on("error", (e) => logger.warn({ err: String(e) }, "control sub redis error"));
  return _sub;
}

/**
 * Who a control message actually reached.
 *
 * `publishControl` used to return `void` and swallow every publish error into a
 * warning, so interruptRun and cancelRun told the user "done" whether the
 * signal reached the worker, reached nobody, or never left the process. An
 * interrupt has no durable effect at all — it exists only as this message — so
 * "delivered to nobody" and "delivered" have to be distinguishable by the
 * caller, not just by whoever is reading logs.
 */
export interface ControlDelivery {
  /** Handlers on this process's in-memory bus (tests, dev, same-process worker). */
  localListeners: number;
  /** Subscribers the Redis PUBLISH reached, or null when Redis is not configured. */
  redisSubscribers: number | null;
}

export async function publishControl(runId: string, msg: ControlMessage): Promise<ControlDelivery> {
  const channel = channelFor(runId);
  // Always emit locally so single-process scenarios (tests, dev) work even
  // if Redis hasn't connected yet.
  const localListeners = localEmitter.listenerCount(channel);
  localEmitter.emit(channel, msg);
  const r = pubClient();
  if (!r) return { localListeners, redisSubscribers: null };
  // No try/catch: a publish that never reached Redis delivered nothing, and the
  // caller is the only place that knows whether that is fatal (interrupt) or a
  // degradation of something already durable in Postgres (cancel, config).
  // Both of these throw rather than hang, which is what makes those callers
  // reachable at all.
  await awaitPubReady(r);
  const redisSubscribers = await r.publish(channel, JSON.stringify(msg));
  return { localListeners, redisSubscribers };
}

export async function subscribeControl(
  runId: string,
  onMessage: (m: ControlMessage) => void,
): Promise<ControlSubscription> {
  const channel = channelFor(runId);
  const localHandler = (m: ControlMessage) => {
    try {
      onMessage(m);
    } catch (err) {
      logger.warn({ err: String(err), runId }, "control local handler threw");
    }
  };
  localEmitter.on(channel, localHandler);

  const r = subClient();
  let remoteHandler: ((ch: string, msg: string) => void) | null = null;
  if (r) {
    remoteHandler = (ch, msg) => {
      if (ch !== channel) return;
      try {
        const parsed = JSON.parse(msg) as ControlMessage;
        onMessage(parsed);
      } catch (err) {
        logger.warn({ err: String(err), msg }, "control remote parse failed");
      }
    };
    r.on("message", remoteHandler);
    try {
      await r.subscribe(channel);
    } catch (err) {
      // A failed SUBSCRIBE used to be warned about and then followed by a
      // well-formed subscription object, so the harness held a handle that
      // could never receive an interrupt and believed the run was
      // interruptible. Undo the half-built subscription and let the caller
      // fail: a worker that cannot hear Stop must not start the run.
      localEmitter.off(channel, localHandler);
      r.off("message", remoteHandler);
      throw err;
    }
  }

  return {
    unsubscribe: async () => {
      localEmitter.off(channel, localHandler);
      if (r && remoteHandler) {
        try {
          r.off("message", remoteHandler);
          await r.unsubscribe(channel);
        } catch {
          // ignore
        }
      }
    },
  };
}

/** For tests that want to drain the in-process bus. */
export function _resetLocalControlBus(): void {
  localEmitter.removeAllListeners();
}

/**
 * For tests: drop and disconnect the cached Redis clients.
 *
 * Without this, a test that points REDIS_URL at an unreachable host leaves a
 * client reconnecting forever and holding the process open.
 */
export function _resetControlRedisClients(): void {
  _pub?.disconnect();
  _sub?.disconnect();
  _pub = null;
  _sub = null;
}
