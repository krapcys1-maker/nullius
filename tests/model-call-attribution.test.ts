import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ModelProvider } from "@/lib/models/provider";

/**
 * A paid call that never reaches the ModelCall table is worse than one priced
 * wrongly: getModelCostUsd() charges a NULL-cost row an unknown-cost floor, and
 * scripts/cost-guard.ts reads the same table — but neither can charge a row
 * that was never written. Both providers skip the write entirely when
 * `ctx.runId` is absent (`if (ctx?.runId)`), and ModelCallContext.runId is
 * optional because calibration scripts call providers with no run at all.
 *
 * runAgentJson is every scientist agent's single LLM entry point and already
 * takes `runId` as a required option. Deriving the model-call context's runId
 * from it removes the possibility that an agent spends real money invisibly by
 * passing a ctx that forgot it.
 */

const h = vi.hoisted(() => ({ calls: [] as { ctx?: { runId?: string; agentName: string } }[] }));

vi.mock("@/lib/models/safe-json", () => ({
  safeGenerateJSON: vi.fn(async (opts: { ctx?: { runId?: string; agentName: string } }) => {
    h.calls.push({ ctx: opts.ctx });
    return { data: {}, raw: "{}", attempts: 1 };
  }),
}));
vi.mock("@/lib/agents/core/skills", () => ({
  composeSystem: vi.fn(async (s: string) => s),
}));

import { z } from "zod";
import { runAgentJson } from "@/lib/agents/core/prompt";

beforeEach(() => {
  h.calls.length = 0;
});

describe("every agent model call is attributed to its run", () => {
  it("supplies runId to the model-call context even when the caller's ctx omits it", async () => {
    await runAgentJson({
      provider: {} as ModelProvider,
      schema: z.object({}),
      systemPrompt: "sys",
      userPrompt: "user",
      runId: "run-abc",
      // A ctx without runId: the provider would skip writing the ModelCall row
      // altogether, so the spend gate would never see this call.
      ctx: { agentName: "ReflectionAgent" },
    });

    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].ctx?.runId).toBe("run-abc");
  });

  it("leaves an explicitly supplied runId alone", async () => {
    await runAgentJson({
      provider: {} as ModelProvider,
      schema: z.object({}),
      systemPrompt: "sys",
      userPrompt: "user",
      runId: "run-abc",
      ctx: { runId: "run-explicit", agentName: "ReflectionAgent" },
    });

    expect(h.calls[0].ctx?.runId).toBe("run-explicit");
  });
});

/**
 * Compile-time pin, checked by `tsc --noEmit` rather than at runtime.
 *
 * `estimateCostUsd` used to be an optional member of ModelProvider. Optional
 * means every call site reaches it as `provider.estimateCostUsd?.(p, c)`, whose
 * natural completion is `?? 0` — pricing an unpriceable call at nothing, which
 * is the one number the budget gate accepts as fact. A provider that simply
 * forgot to implement it was a valid ModelProvider.
 *
 * If the member is made optional again, the @ts-expect-error below becomes
 * unused and tsc fails on it.
 */
describe("a provider with no cost estimator is not a ModelProvider", () => {
  it("is rejected by the type checker", () => {
    // @ts-expect-error — missing estimateCostUsd
    const incomplete: ModelProvider = {
      name: "no-prices",
      model: "no-prices-1",
      generateText: async () => {
        throw new Error("unused");
      },
      generateJSON: async () => {
        throw new Error("unused");
      },
      healthCheck: async () => ({ ok: false, message: "unused" }),
    };
    expect(incomplete.name).toBe("no-prices");
  });
});
