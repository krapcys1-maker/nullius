import { describe, it, expect } from "vitest";
import { checkMemoryHealth, checkSourceHealth } from "@/components/settings/health-check";

/**
 * Both settings health checks rendered failure as a normal result.
 *
 * MemoryHealthCheck never consulted `res.ok`: it parsed the body and branched
 * on `!j.enabled`, so any error response whose body lacks that field took the
 * "disabled" branch and drew the grey badge — identical to memory being
 * intentionally switched off.
 *
 * SourceHealthCheck had no status check either, and its `catch` set state to
 * "done" WITHOUT touching `results`, so a re-check that failed outright kept
 * displaying the previous run's green badges as freshly measured.
 */

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

const responding = (res: FakeResponse | (() => never)) =>
  (async () => (typeof res === "function" ? res() : res)) as unknown as typeof fetch;

const json = (status: number, body: unknown): FakeResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe("checkMemoryHealth", () => {
  it("reports a 500 as an unreachable check, never as 'disabled'", async () => {
    // The exact defect: a 500 whose body has no `enabled` field.
    const r = await checkMemoryHealth(responding(json(500, { error: "provider blew up" })));
    expect(r.state, "an outage was reported as an intentional configuration").toBe("unreachable");
    expect(r.message).toContain("500");
  });

  it("reports a proxy error carrying enabled:false as unreachable too", async () => {
    // A body that positively asserts "disabled" still cannot be trusted when
    // the request it came from failed.
    const r = await checkMemoryHealth(responding(json(502, { enabled: false })));
    expect(r.state).toBe("unreachable");
  });

  it("still reports genuinely switched-off memory as disabled", async () => {
    const r = await checkMemoryHealth(responding(json(200, { enabled: false, status: "disabled" })));
    expect(r.state).toBe("disabled");
  });

  it("reports healthy and unhealthy from a successful response", async () => {
    const ok = await checkMemoryHealth(responding(json(200, { enabled: true, status: "healthy", message: "12ms" })));
    expect(ok.state).toBe("ok");
    expect(ok.message).toBe("12ms");

    const bad = await checkMemoryHealth(
      responding(json(200, { enabled: true, status: "unhealthy", message: "store unreachable" })),
    );
    expect(bad.state).toBe("fail");
    expect(bad.message).toBe("store unreachable");
  });

  it("reports a network failure as unreachable", async () => {
    const r = await checkMemoryHealth(
      responding(() => {
        throw new Error("fetch failed");
      }),
    );
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("fetch failed");
  });

  it("reports an unparseable body as unreachable, not as disabled", async () => {
    const r = await checkMemoryHealth(
      responding({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token < in JSON");
        },
      }),
    );
    expect(r.state).toBe("unreachable");
  });
});

describe("checkSourceHealth", () => {
  const HEALTHY = { pubmed: { ok: true, message: "" }, github: { ok: true, message: "" } };

  it("returns the per-source grid on success", async () => {
    const r = await checkSourceHealth(responding(json(200, { ok: true, sources: HEALTHY })));
    expect(r.state).toBe("done");
    expect(Object.keys(r.results)).toEqual(["pubmed", "github"]);
  });

  it("returns no results at all when the endpoint errors", async () => {
    const r = await checkSourceHealth(responding(json(503, { error: "unavailable" })));
    expect(r.state).toBe("unreachable");
    expect(r.results).toEqual({});
    expect(r.message).toContain("503");
  });

  it("returns no results when the request itself fails", async () => {
    const r = await checkSourceHealth(
      responding(() => {
        throw new Error("network down");
      }),
    );
    expect(r.state).toBe("unreachable");
    expect(r.results).toEqual({});
  });

  it("a failed re-check carries no trace of the previous successful one", async () => {
    // The stale-badge defect. Every outcome carries its own `results`, and the
    // component assigns it unconditionally, so there is no path on which the
    // last successful grid survives a failed check.
    const first = await checkSourceHealth(responding(json(200, { sources: HEALTHY })));
    expect(Object.keys(first.results)).toHaveLength(2);

    const second = await checkSourceHealth(
      responding(() => {
        throw new Error("network down");
      }),
    );
    expect(second.results).toEqual({});
    expect(second.state).not.toBe("done");
  });
});
