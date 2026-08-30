import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchWithRetry } from "@/lib/sources/http";

/**
 * Two properties of fetchWithRetry that adapters depend on and that no test
 * covered.
 *
 * 1. A 4xx is not retried. The expectOk branch says so in a comment and then
 *    threw from inside the `try`, so its own `catch` retried it: one GitHub
 *    403 ("API rate limit exceeded") became three requests 1.8s apart,
 *    spending three of the ten-per-minute budget we had already exhausted.
 *
 * 2. The abort deadline covers the BODY, not just the headers. fetch()
 *    resolves when headers arrive, so clearing the timer at that point would
 *    leave every `await res.json()` in the adapters running with no timeout at
 *    all — a provider that sends 200 headers and then stalls would hang the
 *    retrieval loop with no error thrown and no failure recorded.
 */

afterEach(() => vi.unstubAllGlobals());

function response(status: number, body: string) {
  return { ok: status < 400, status, text: async () => body, json: async () => ({}) };
}

describe("fetchWithRetry — which failures are worth repeating", () => {
  it("does not retry a 4xx: one request, one failure the caller can record", async () => {
    const fetchMock = vi.fn(async () => response(403, "API rate limit exceeded"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchWithRetry("https://api.example.com/x", { method: "GET" }, { baseDelayMs: 1 })).rejects.toThrow(
      /403/,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 404 either", async () => {
    const fetchMock = vi.fn(async () => response(404, "not found"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchWithRetry("https://api.example.com/x", { method: "GET" }, { baseDelayMs: 1 })).rejects.toThrow(
      /404/,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still retries a 5xx and a 429 — those are transient", async () => {
    const server = vi.fn(async () => response(503, "unavailable"));
    vi.stubGlobal("fetch", server);
    await expect(
      fetchWithRetry("https://api.example.com/x", { method: "GET" }, { baseDelayMs: 1 }),
    ).rejects.toThrow(/503/);
    expect(server).toHaveBeenCalledTimes(3);

    const limited = vi.fn(async () => response(429, "slow down"));
    vi.stubGlobal("fetch", limited);
    await expect(
      fetchWithRetry("https://api.example.com/x", { method: "GET" }, { baseDelayMs: 1 }),
    ).rejects.toThrow(/429/);
    expect(limited).toHaveBeenCalledTimes(3);
  });

  it("still retries a network error, and returns the eventual success", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        if (calls < 3) throw new Error("ECONNRESET");
        return response(200, "ok");
      }),
    );

    const res = await fetchWithRetry("https://api.example.com/x", { method: "GET" }, { baseDelayMs: 1 });
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
  });

  /**
   * [2026-08-30] The deadline is deliberately left armed past the success path
   * (the test below pins that), which also left it holding the Node event loop
   * open for the full timeoutMs — 25s per request by default, and
   * inspectRepository issues 14 requests per repository. unref keeps the
   * deadline exactly as armed and removes only its claim on the loop.
   */
  it("unrefs the abort timer, so a still-armed deadline does not pin the event loop", async () => {
    const unrefed: unknown[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: () => void, ms?: number) => {
      const handle = realSetTimeout(fn, ms) as unknown as { unref?: () => unknown };
      const native = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefed.push(handle);
        return native?.();
      };
      return handle;
    }) as unknown as typeof setTimeout);
    vi.stubGlobal("fetch", vi.fn(async () => response(200, "ok")));

    const res = await fetchWithRetry("https://api.example.com/x", { method: "GET" }, { maxAttempts: 1, timeoutMs: 50 });

    expect(res.status).toBe(200);
    expect(unrefed).toHaveLength(1);
  });

  it("keeps the abort deadline armed after headers arrive, so a stalled body still fails", async () => {
    // The response resolves immediately (headers), then the body never
    // settles. Only a timer that outlives the fetch() resolution can end this.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const signal = init.signal!;
        return {
          ok: true,
          status: 200,
          text: () =>
            new Promise<string>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("The operation was aborted.")));
            }),
          json: async () => ({}),
        };
      }),
    );

    const res = await fetchWithRetry(
      "https://api.example.com/x",
      { method: "GET" },
      { timeoutMs: 50, maxAttempts: 1, baseDelayMs: 1 },
    );

    await expect(res.text()).rejects.toThrow(/abort/i);
  });
});
