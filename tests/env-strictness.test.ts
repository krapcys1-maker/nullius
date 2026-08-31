/**
 * env.ts must fail loudly on a malformed value rather than defaulting to
 * something plausible (2026-08-30 audit).
 *
 * env() caches its parse in a module-level singleton with no reset hook, so
 * each case here re-imports the module in isolation with vi.resetModules().
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const KEYS = [
  "RESEARCH_MEMORY_ENABLED",
  "RESEARCH_WORKER_CONCURRENCY",
  "RESEARCH_HEARTBEAT_INTERVAL_MS",
  "RESEARCH_STALE_SESSION_AGE_MS",
  "RESEARCH_MEMORY_RECALL_LIMIT",
  "RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "LLM_PROVIDER",
] as const;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  vi.resetModules();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.resetModules();
});

async function freshEnv() {
  vi.resetModules();
  return (await import("@/lib/utils/env")) as typeof import("@/lib/utils/env");
}

describe("boolean flags: an unrecognised value is a config error, never a silent false", () => {
  it("throws on a value it does not recognise instead of quietly disabling memory", async () => {
    process.env.RESEARCH_MEMORY_ENABLED = "enabled";
    const { env } = await freshEnv();
    expect(() => env()).toThrow(/Invalid environment variables/);
  });

  it("accepts the obvious spellings a human actually writes, case-insensitively", async () => {
    for (const v of ["true", "TRUE", "True", "1", "yes", "on", " true "]) {
      process.env.RESEARCH_MEMORY_ENABLED = v;
      const { env } = await freshEnv();
      expect(env().RESEARCH_MEMORY_ENABLED, `for ${JSON.stringify(v)}`).toBe(true);
    }
    for (const v of ["false", "FALSE", "0", "no", "off", ""]) {
      process.env.RESEARCH_MEMORY_ENABLED = v;
      const { env } = await freshEnv();
      expect(env().RESEARCH_MEMORY_ENABLED, `for ${JSON.stringify(v)}`).toBe(false);
    }
  });

  it("defaults to false only when the variable is genuinely absent", async () => {
    const { env } = await freshEnv();
    expect(env().RESEARCH_MEMORY_ENABLED).toBe(false);
  });
});

describe("numeric settings: an empty value is absent, not zero", () => {
  it("an empty RESEARCH_WORKER_CONCURRENCY uses the default rather than configuring a worker that processes nothing", async () => {
    // z.coerce.number() turns "" into 0, and .default() never fires because
    // "" is not undefined — so a templated .env line silently produced a
    // worker with concurrency 0, indistinguishable from an idle queue.
    process.env.RESEARCH_WORKER_CONCURRENCY = "";
    const { env } = await freshEnv();
    expect(env().RESEARCH_WORKER_CONCURRENCY).toBe(2);
  });

  it("an explicit 0 is rejected outright — it is not a usable concurrency", async () => {
    process.env.RESEARCH_WORKER_CONCURRENCY = "0";
    const { env } = await freshEnv();
    expect(() => env()).toThrow(/Invalid environment variables/);
  });

  it("an empty heartbeat/stale-age uses its default rather than 0ms", async () => {
    process.env.RESEARCH_HEARTBEAT_INTERVAL_MS = "";
    process.env.RESEARCH_STALE_SESSION_AGE_MS = "  ";
    const { env } = await freshEnv();
    expect(env().RESEARCH_HEARTBEAT_INTERVAL_MS).toBe(15000);
    expect(env().RESEARCH_STALE_SESSION_AGE_MS).toBe(120000);
  });

  it("an empty recall limit / context budget uses its default rather than 0", async () => {
    process.env.RESEARCH_MEMORY_RECALL_LIMIT = "";
    process.env.RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET = "";
    const { env } = await freshEnv();
    expect(env().RESEARCH_MEMORY_RECALL_LIMIT).toBe(20);
    // 6000 since 2026-08-31, raised from 2000 on measurement. At 2000 the
    // prior-context block came out at exactly 8043 characters on three
    // consecutive runs — the budget times four, plus the truncation marker —
    // because it was saturated every time. Of the 18 records run cmtg7821u
    // wrote to memory, ONE reached the following run's block. The point of
    // this assertion is unchanged: an empty value must fall back to the
    // default rather than to 0, which would disable memory injection entirely
    // while looking like configuration.
    expect(env().RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET).toBe(6000);
  });

  it("still honours a real value", async () => {
    process.env.RESEARCH_WORKER_CONCURRENCY = "5";
    const { env } = await freshEnv();
    expect(env().RESEARCH_WORKER_CONCURRENCY).toBe(5);
  });
});

describe("provider keys: a placeholder is not a configured provider", () => {
  it("rejects a template value long enough to pass a length check", async () => {
    process.env.ANTHROPIC_API_KEY = "your-api-key-here";
    const { hasAnthropicKey } = await freshEnv();
    expect(hasAnthropicKey()).toBe(false);
  });

  it("rejects the other common placeholder shapes", async () => {
    for (const v of ["<your key>", "REPLACE_ME_WITH_REAL_KEY", "sk-ant-xxxxxxxxxxxx", "changeme-please-1234"]) {
      process.env.ANTHROPIC_API_KEY = v;
      const { hasAnthropicKey } = await freshEnv();
      expect(hasAnthropicKey(), `for ${v}`).toBe(false);
    }
  });

  it("accepts a value that looks like a real key", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-9f2b7c1d4e6a8b0c2d4e6f8a";
    const { hasAnthropicKey } = await freshEnv();
    expect(hasAnthropicKey()).toBe(true);
  });

  it("hasActiveProviderKey follows the selected provider", async () => {
    process.env.LLM_PROVIDER = "deepseek";
    process.env.DEEPSEEK_API_KEY = "your_deepseek_key";
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-9f2b7c1d4e6a8b0c2d4e6f8a";
    const { hasActiveProviderKey } = await freshEnv();
    expect(hasActiveProviderKey()).toBe(false);
  });
});
