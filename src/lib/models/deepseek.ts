import OpenAI from "openai";
import { prisma } from "@/lib/db/prisma";
import { env } from "@/lib/utils/env";
import { logger } from "@/lib/utils/logger";
import { isAbortError } from "./anthropic";
import type {
  GenerateJSONOptions,
  GenerateTextOptions,
  GenerateTextResult,
  HealthCheckResult,
  ModelCallContext,
  ModelProvider,
} from "./provider";

/**
 * DeepSeek provider — talks to DeepSeek's OpenAI-compatible chat-completions
 * endpoint via the official `openai` SDK with a custom `baseURL`. This is
 * DeepSeek's primary documented integration path (as opposed to guessing at
 * Anthropic-format compatibility), so translation is limited to shape
 * differences the OpenAI-style API always has vs. the Anthropic Messages API:
 *
 *  - system prompt is a `{ role: "system" }` message, not a top-level field
 *  - response text lives at `choices[0].message.content`, not `content[]` blocks
 *  - usage fields are `prompt_tokens` / `completion_tokens`, not `input_tokens` / `output_tokens`
 *  - `finish_reason` instead of `stop_reason`; `stop` instead of `stop_sequences`
 *
 * Mirrors AnthropicProvider's logging/health-check/cost-estimate shape so it
 * is a drop-in alternative behind the same ModelProvider interface.
 */
export class DeepSeekProvider implements ModelProvider {
  readonly name = "deepseek" as const;
  readonly model: string;
  private client: OpenAI;

  constructor(model?: string) {
    const e = env();
    if (!e.DEEPSEEK_API_KEY) {
      throw new Error("DEEPSEEK_API_KEY is not set");
    }
    this.client = new OpenAI({ apiKey: e.DEEPSEEK_API_KEY, baseURL: e.DEEPSEEK_BASE_URL });
    this.model = model ?? e.DEEPSEEK_MODEL;
  }

  async generateText(
    opts: GenerateTextOptions,
    ctx?: ModelCallContext,
  ): Promise<GenerateTextResult> {
    return this.invoke(opts, ctx);
  }

  async generateJSON(
    opts: GenerateJSONOptions,
    ctx?: ModelCallContext,
  ): Promise<GenerateTextResult> {
    const system = [
      opts.systemPrompt ?? "",
      "You MUST reply with a single JSON object. No markdown. No prose. No code fences. Just the JSON.",
    ]
      .filter(Boolean)
      .join("\n\n");
    return this.invoke({ ...opts, systemPrompt: system }, ctx, { jsonMode: true });
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const t0 = Date.now();
    try {
      // deepseek-v4-pro spends part of max_tokens on an internal
      // reasoning_content field before the visible content (see
      // DEEPSEEK_MIGRATION.md §10) — 16 tokens can be entirely consumed by
      // reasoning, leaving an empty visible reply. 64 leaves headroom for both.
      const res = await this.client.chat.completions.create({
        model: this.model,
        max_tokens: 64,
        messages: [{ role: "user", content: "Reply with 'ok'." }],
      });
      const text = textFromChoice(res);
      return {
        ok: text.toLowerCase().includes("ok"),
        message: text.slice(0, 60),
        latencyMs: Date.now() - t0,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - t0,
      };
    }
  }

  /**
   * Per-model estimate, keyed by model id (see DEEPSEEK_RATES_USD_PER_K).
   *
   * This used to hardcode deepseek-v4-pro's rates with no reference to
   * `this.model`, while the router instantiates two providers at once — one on
   * DEEPSEEK_MODEL, one on DEEPSEEK_FLASH_MODEL — so both tiers were billed at
   * the reasoning tier's price whatever was configured.
   *
   * Still an upper bound rather than an exact figure: the rates below are the
   * off-peak, cache-miss listed prices, ignoring the peak-hour surcharge and
   * the much cheaper cache-hit input rate. Confirm against DeepSeek's current
   * pricing page before relying on this for hard budget alerts.
   */
  estimateCostUsd(promptTokens: number, completionTokens: number): number {
    const rate = deepseekRateFor(this.model);
    return (promptTokens / 1000) * rate.promptUsdPerK + (completionTokens / 1000) * rate.completionUsdPerK;
  }

  // ---- internals ----

  private async invoke(
    opts: GenerateTextOptions,
    ctx?: ModelCallContext,
    extra?: { jsonMode?: boolean },
  ): Promise<GenerateTextResult> {
    const t0 = Date.now();
    let status = "ok";
    let error: string | null = null;
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let stopReason: string | undefined;
    let text = "";

    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    if (opts.systemPrompt) messages.push({ role: "system", content: opts.systemPrompt });
    messages.push({ role: "user", content: opts.userPrompt });

    try {
      const res = await this.client.chat.completions.create(
        {
          model: this.model,
          max_tokens: opts.maxTokens ?? 2048,
          temperature: opts.temperature ?? 0.4,
          stop: opts.stopSequences,
          messages,
          ...(extra?.jsonMode ? { response_format: { type: "json_object" as const } } : {}),
        },
        opts.signal ? { signal: opts.signal } : undefined,
      );
      text = textFromChoice(res);
      promptTokens = res.usage?.prompt_tokens;
      completionTokens = res.usage?.completion_tokens;
      stopReason = res.choices?.[0]?.finish_reason ?? undefined;
    } catch (err) {
      status = isAbortError(err) ? "aborted" : "error";
      error = err instanceof Error ? err.message : String(err);
      if (status !== "aborted") {
        logger.error({ err: error, ctx }, "deepseek.invoke failed");
      }
      throw err;
    } finally {
      const latencyMs = Date.now() - t0;
      if (ctx?.runId) {
        try {
          const estimatedCostUsd =
            promptTokens != null && completionTokens != null
              ? this.estimateCostUsd(promptTokens, completionTokens)
              : undefined;
          await prisma.modelCall.create({
            data: {
              runId: ctx.runId,
              sessionId: ctx.sessionId ?? null,
              taskId: ctx.taskId ?? null,
              agentName: ctx.agentName,
              provider: this.name,
              model: this.model,
              status,
              promptTokens,
              completionTokens,
              estimatedCostUsd,
              latencyMs,
              error,
            },
          });
        } catch (logErr) {
          logger.warn({ logErr }, "failed to log modelCall");
        }
      }
    }

    return {
      text,
      promptTokens,
      completionTokens,
      latencyMs: Date.now() - t0,
      model: this.model,
      provider: this.name,
      stopReason,
    };
  }
}

interface ModelRate {
  promptUsdPerK: number;
  completionUsdPerK: number;
}

/**
 * USD per 1k tokens, keyed by model id, matched as a prefix (longest wins) so
 * a dated or suffixed variant resolves to its family.
 *
 * Only deepseek-v4-pro's rates are recorded here because they are the only
 * ones this repository has ever verified against the published price list
 * (DEEPSEEK_MIGRATION.md §"estimateCostUsd is an approximation": $0.66 / $1.98
 * per M input/output, off-peak, cache-miss). DEEPSEEK_FLASH_MODEL is
 * deliberately absent rather than guessed — see UNKNOWN_MODEL_RATE.
 */
const DEEPSEEK_RATES_USD_PER_K: Record<string, ModelRate> = {
  "deepseek-v4-pro": { promptUsdPerK: 0.00066, completionUsdPerK: 0.00198 },
};

/**
 * What an unrecognised model id costs: the most expensive rate we know about.
 *
 * The flash tier is cheaper than the pro tier, so billing it here over-states
 * its spend — which is the direction a budget gate must err in. Recording an
 * unknown price as a low one would let a misconfigured model run past the cap
 * unnoticed; recording it high, at worst, stops a run early and visibly. When
 * a flash rate is confirmed against the pricing page, add it to the table
 * above instead of relying on this.
 */
const UNKNOWN_MODEL_RATE: ModelRate = { promptUsdPerK: 0.00066, completionUsdPerK: 0.00198 };

export function deepseekRateFor(model: string): ModelRate {
  const id = model.trim().toLowerCase();
  let best: { key: string; rate: ModelRate } | undefined;
  for (const [key, rate] of Object.entries(DEEPSEEK_RATES_USD_PER_K)) {
    if (!id.startsWith(key)) continue;
    if (!best || key.length > best.key.length) best = { key, rate };
  }
  return best?.rate ?? UNKNOWN_MODEL_RATE;
}

function textFromChoice(res: OpenAI.Chat.ChatCompletion): string {
  return (res.choices?.[0]?.message?.content ?? "").trim();
}
