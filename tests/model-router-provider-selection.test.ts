import { describe, it, expect, vi, afterAll } from "vitest";

const ORIGINAL_ENV = { ...process.env };

afterAll(() => {
  process.env = { ...ORIGINAL_ENV };
});

/**
 * env() (src/lib/utils/env.ts) is a lazy singleton cached for the lifetime of
 * the module instance, so exercising more than one LLM_PROVIDER configuration
 * requires a fresh module graph per scenario.
 *
 * `router.ts`/`deepseek.ts` transitively import `@/lib/db/prisma`, and the
 * Prisma Client runtime auto-loads the on-disk `.env` file as an import-time
 * side effect (a documented Prisma behavior, independent of this app's own
 * `dotenv` usage) — which re-populates any key we deleted *before* importing.
 * So overrides must be (re)applied *after* the dynamic imports resolve and
 * right before the first call that actually reads env() (`ModelRouter.for`/
 * `.status()`), not before.
 */
const PROVIDER_ENV_KEYS = ["LLM_PROVIDER", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY"];

function applyEnv(envOverrides: Record<string, string | undefined>) {
  for (const k of PROVIDER_ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function freshRouter(envOverrides: Record<string, string | undefined>) {
  applyEnv(envOverrides);
  vi.resetModules();
  const { ModelRouter } = await import("@/lib/models/router");
  const { AnthropicProvider } = await import("@/lib/models/anthropic");
  const { DeepSeekProvider } = await import("@/lib/models/deepseek");
  applyEnv(envOverrides);
  return { ModelRouter, AnthropicProvider, DeepSeekProvider };
}

describe("ModelRouter provider selection", () => {
  it("defaults to Anthropic when LLM_PROVIDER is unset (backward compatible)", async () => {
    const { ModelRouter, AnthropicProvider } = await freshRouter({
      LLM_PROVIDER: undefined,
      ANTHROPIC_API_KEY: "anthropic-test-key-0000000000",
      DEEPSEEK_API_KEY: undefined,
    });
    const provider = ModelRouter.for("supervisorPlanning");
    expect(provider).toBeInstanceOf(AnthropicProvider);
    expect(ModelRouter.status().active).toBe("anthropic");
  });

  it("selects DeepSeek for every purpose when LLM_PROVIDER=deepseek", async () => {
    const { ModelRouter, DeepSeekProvider } = await freshRouter({
      LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "deepseek-test-key-0000000000",
      ANTHROPIC_API_KEY: undefined,
    });
    expect(ModelRouter.for("hypothesisGeneration")).toBeInstanceOf(DeepSeekProvider);
    expect(ModelRouter.for("finalReport")).toBeInstanceOf(DeepSeekProvider);
    expect(ModelRouter.status().active).toBe("deepseek");
    // One flash-tier instance + one reasoning-tier instance, both DeepSeek.
    expect(ModelRouter.listProviders()).toHaveLength(2);
  });

  it("does not require an Anthropic key when provider=deepseek", async () => {
    const { ModelRouter } = await freshRouter({
      LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "deepseek-test-key-0000000000",
      ANTHROPIC_API_KEY: undefined,
    });
    expect(() => ModelRouter.for("supervisorPlanning")).not.toThrow();
  });

  it("status() reports configured:false for unconfigured providers without throwing", async () => {
    const { ModelRouter } = await freshRouter({
      LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
    });
    const status = ModelRouter.status();
    expect(status.deepseek.configured).toBe(false);
    expect(status.anthropic.configured).toBe(false);
  });

  it("throws a clear error when selecting deepseek without a key configured", async () => {
    const { ModelRouter } = await freshRouter({
      LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: undefined,
    });
    expect(() => ModelRouter.for("finalReport")).toThrow(/DEEPSEEK_API_KEY/);
  });

  it("rejects an invalid LLM_PROVIDER value via env validation", async () => {
    const { ModelRouter } = await freshRouter({ LLM_PROVIDER: "not-a-real-provider" });
    expect(() => ModelRouter.status()).toThrow();
  });

  it("picks up a changed LLM_PROVIDER on the next process start (matches the documented restart requirement)", async () => {
    // env() caches on first read for the lifetime of the module instance, so
    // switching providers live requires a fresh module graph — i.e. exactly
    // the "restart the worker after editing .env" behavior the Settings UI
    // documents. Two independent freshRouter() loads stand in for two
    // independent process lifetimes.
    const first = await freshRouter({
      LLM_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "anthropic-test-key-0000000000",
    });
    expect(first.ModelRouter.for("supervisorPlanning")).toBeInstanceOf(first.AnthropicProvider);

    const second = await freshRouter({
      LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "deepseek-test-key-0000000000",
    });
    expect(second.ModelRouter.for("supervisorPlanning")).toBeInstanceOf(second.DeepSeekProvider);
  });
});

describe("ModelRouter purpose->tier routing", () => {
  it("routes a flash-tier purpose to the flash model and a reasoning-tier purpose to the main model (DeepSeek)", async () => {
    const { ModelRouter } = await freshRouter({
      LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "deepseek-test-key-0000000000",
    });
    // literatureSynthesis is the one purpose mapped to "flash" (see PURPOSE_TIER).
    expect(ModelRouter.for("literatureSynthesis").model).toBe("deepseek-v4-flash");
    // hypothesisGeneration is "reasoning".
    expect(ModelRouter.for("hypothesisGeneration").model).toBe("deepseek-v4-pro");
  });

  it("routes a flash-tier purpose to the flash model and a reasoning-tier purpose to the main model (Anthropic)", async () => {
    const { ModelRouter } = await freshRouter({
      LLM_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "anthropic-test-key-0000000000",
    });
    expect(ModelRouter.for("literatureSynthesis").model).toBe("claude-haiku-4-5-20251001");
    expect(ModelRouter.for("hypothesisGeneration").model).toBe("claude-sonnet-4-5");
  });

  it("caches flash and reasoning instances independently — same-tier calls return the same instance, different-tier calls don't", async () => {
    const { ModelRouter } = await freshRouter({
      LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "deepseek-test-key-0000000000",
    });
    const a = ModelRouter.for("hypothesisGeneration"); // reasoning
    const b = ModelRouter.for("finalReport"); // reasoning
    const c = ModelRouter.for("literatureSynthesis"); // flash
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("PURPOSE_TIER assigns every declared ModelPurpose exactly one tier", async () => {
    const { PURPOSE_TIER } = await import("@/lib/models/router");
    const values = Object.values(PURPOSE_TIER);
    expect(values.length).toBeGreaterThan(0);
    for (const tier of values) {
      expect(["flash", "reasoning"]).toContain(tier);
    }
  });
});
