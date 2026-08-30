import { describe, it, expect, vi, beforeEach } from "vitest";

// Must be set before the first `env()` call in this file's module graph —
// same lazy-singleton gotcha documented in deepseek-provider.test.ts.
process.env.ANTHROPIC_API_KEY = "test-anthropic-key-0000000000";
process.env.ANTHROPIC_MODEL = "claude-sonnet-4-5";
process.env.ANTHROPIC_FLASH_MODEL = "claude-haiku-4-5-20251001";
process.env.DEEPSEEK_API_KEY = "test-deepseek-key-0000000000";
process.env.DEEPSEEK_MODEL = "deepseek-v4-pro";
process.env.DEEPSEEK_FLASH_MODEL = "deepseek-v4-flash";

const h = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    modelCall: {
      create: async (args: { data: Record<string, unknown> }) => {
        h.rows.push(args.data);
        return args.data;
      },
    },
  },
}));

import { AnthropicProvider } from "@/lib/models/anthropic";
import { DeepSeekProvider } from "@/lib/models/deepseek";

/**
 * estimateCostUsd used to hardcode one pair of per-1k rates and never look at
 * `this.model`, in both providers. ModelRouter instantiates two providers per
 * vendor at once — the reasoning tier on ANTHROPIC_MODEL/DEEPSEEK_MODEL and the
 * flash tier on *_FLASH_MODEL — so every tier was priced as the one whose rates
 * happened to be written into the file.
 *
 * The over-charge (Haiku billed at Sonnet's price) only wastes budget headroom.
 * The under-charge is the one that matters: an Opus-tier reasoning model billed
 * at Sonnet's rate reports roughly 60% of its real spend, and getModelCostUsd()
 * plus the budget gate are the only things between a misconfigured run and an
 * unbounded bill.
 */
describe("AnthropicProvider — cost is priced per model", () => {
  it("prices the flash tier as Haiku, resolving the dated snapshot to its family", () => {
    const haiku = new AnthropicProvider("claude-haiku-4-5-20251001");
    // $1 / $5 per 1M.
    expect(haiku.estimateCostUsd(1000, 1000)).toBeCloseTo(0.001 + 0.005, 9);
  });

  it("prices the configured reasoning tier as Sonnet", () => {
    const sonnet = new AnthropicProvider("claude-sonnet-4-5");
    // $3 / $15 per 1M — the rate that used to be applied to everything.
    expect(sonnet.estimateCostUsd(1000, 1000)).toBeCloseTo(0.003 + 0.015, 9);
  });

  it("charges an Opus-tier model more than a Sonnet-tier one, and Haiku least", () => {
    const opus = new AnthropicProvider("claude-opus-5").estimateCostUsd(1000, 1000);
    const sonnet = new AnthropicProvider("claude-sonnet-4-5").estimateCostUsd(1000, 1000);
    const haiku = new AnthropicProvider("claude-haiku-4-5-20251001").estimateCostUsd(1000, 1000);

    // The whole point: three tiers, three prices. With the hardcoded rate these
    // were all the same number.
    expect(opus).toBeGreaterThan(sonnet);
    expect(sonnet).toBeGreaterThan(haiku);
    // $5 / $25 per 1M.
    expect(opus).toBeCloseTo(0.005 + 0.025, 9);
  });

  it("bills an unrecognised model id at the most expensive known rate, never the cheapest", () => {
    // An unknown id means we do not know what the call cost. Recording that as
    // a low number is how a budget gate stops being a gate; recording it high
    // stops a run early and visibly, which is recoverable.
    const unknown = new AnthropicProvider("claude-some-model-we-have-not-priced").estimateCostUsd(1000, 1000);
    const known = ["claude-opus-5", "claude-sonnet-5", "claude-sonnet-4-5", "claude-haiku-4-5"].map((m) =>
      new AnthropicProvider(m).estimateCostUsd(1000, 1000),
    );

    for (const k of known) expect(unknown).toBeGreaterThanOrEqual(k);
  });

  it("still scales linearly with token counts", () => {
    const p = new AnthropicProvider("claude-sonnet-4-5");
    expect(p.estimateCostUsd(2000, 2000)).toBeCloseTo(p.estimateCostUsd(1000, 1000) * 2, 9);
    expect(p.estimateCostUsd(0, 0)).toBe(0);
  });
});

describe("DeepSeekProvider — cost is looked up by model id", () => {
  it("prices deepseek-v4-pro at its published off-peak cache-miss rates", () => {
    // $0.66 / $1.98 per 1M — the figure DEEPSEEK_MIGRATION.md §10 verified.
    expect(new DeepSeekProvider("deepseek-v4-pro").estimateCostUsd(1000, 1000)).toBeCloseTo(0.00066 + 0.00198, 9);
  });

  it("bills an id with no verified rate at the most expensive known rate", () => {
    // DEEPSEEK_FLASH_MODEL deliberately has no entry: this repository has never
    // verified a flash rate against the price list, and inventing one would be
    // a fabricated number in the budget guard. Charging it the pro rate
    // over-states flash spend (flash is cheaper), which is the safe direction.
    const flash = new DeepSeekProvider("deepseek-v4-flash").estimateCostUsd(1000, 1000);
    const pro = new DeepSeekProvider("deepseek-v4-pro").estimateCostUsd(1000, 1000);
    expect(flash).toBeGreaterThanOrEqual(pro);
  });
});

/**
 * Regression pin, not a new behaviour.
 *
 * A ModelCall written on the error/abort path carries `estimatedCostUsd = NULL`
 * because no usage was ever reported. It is tempting to "fix" that by recording
 * 0 so the row carries a non-null cost — and that would be the same defect this
 * whole file is about, facing the other way: it converts "we do not know what
 * this call cost" into "this call cost nothing".
 *
 * getModelCostUsd() in src/lib/runs/service.ts depends on the NULL. It counts
 * null-cost rows separately and charges each UNKNOWN_CALL_COST_FLOOR_USD,
 * precisely because "charging it zero is the one answer guaranteed to be
 * wrong". Writing 0 here would silently delete that floor — and aborted calls
 * are exactly what the Stop button produces.
 */
describe("an aborted call records an unknown cost, not a zero one", () => {
  beforeEach(() => {
    h.rows.length = 0;
  });

  it("writes the ModelCall row with no estimatedCostUsd when usage was never reported", async () => {
    const provider = new AnthropicProvider("claude-sonnet-4-5");
    (provider as unknown as { client: unknown }).client = {
      messages: {
        create: async () => {
          throw Object.assign(new Error("Request was aborted."), { name: "AbortError" });
        },
      },
    };

    await expect(
      provider.generateText({ userPrompt: "x" }, { runId: "run-1", agentName: "GenerationAgent" }),
    ).rejects.toThrow(/aborted/i);

    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].status).toBe("aborted");
    // undefined => the column is left NULL, which is what the floor keys on.
    expect(h.rows[0].estimatedCostUsd).toBeUndefined();
    expect(h.rows[0].promptTokens).toBeUndefined();
  });

  it("does record a cost when usage was reported", async () => {
    const provider = new AnthropicProvider("claude-sonnet-4-5");
    (provider as unknown as { client: unknown }).client = {
      messages: {
        create: async () => ({
          content: [{ type: "text", text: "hi" }],
          usage: { input_tokens: 1000, output_tokens: 1000 },
          stop_reason: "end_turn",
        }),
      },
    };

    await provider.generateText({ userPrompt: "x" }, { runId: "run-1", agentName: "GenerationAgent" });

    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].estimatedCostUsd).toBeCloseTo(0.018, 9);
  });
});
