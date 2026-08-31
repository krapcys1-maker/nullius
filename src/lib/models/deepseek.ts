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
      // Streamed for the same reason invoke() is, and for one more: a health
      // check that exercises a different transport from the calls it vouches
      // for is not a health check. Buffered, this probe would have passed
      // happily throughout V16 while eleven real calls were being torn down
      // at sixty seconds — reporting the provider healthy on the strength of
      // a code path production no longer uses.
      const stream = await this.client.chat.completions.create({
        model: this.model,
        max_tokens: 64,
        messages: [{ role: "user", content: "Reply with 'ok'." }],
        stream: true,
      });
      const parts: string[] = [];
      for await (const chunk of stream) {
        const delta = chunk.choices?.[0]?.delta?.content;
        if (delta) parts.push(delta);
      }
      const text = parts.join("").trim();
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
      // Streamed, not buffered — because a buffered call dies at 60 seconds.
      //
      // Run cmtg563e7 (V16, 2026-08-30) made 28 model calls. Seventeen
      // succeeded, spanning 23.7s to 117.1s. Eleven failed, and every single
      // one of them failed between 60.4s and 60.7s — zero variance, across
      // five different agents. One "failure" at 120.7s is the SDK's own retry
      // of a 60s failure.
      //
      // A total-duration limit is ruled out by the 117.1s success. What fits
      // is an idle timeout of about sixty seconds somewhere between this
      // process and DeepSeek: with `stream: false` the socket carries no bytes
      // at all while the model reasons, and deepseek-v4-pro reasons before it
      // answers. Cross that minute of silence and the connection is torn down
      // with undici's `TypeError: terminated`, which reaches the harness as a
      // *transient* failure — so the agent retries, reasons for over a minute
      // again, and dies again. Four in a row opened the circuit breaker on
      // VerificationAgent, which is the agent that inspects code, so the run
      // reached its report with zero repositories opened and no claim above
      // REPO_CLAIM.
      //
      // Streaming fixes the cause rather than the symptom: chunks arrive as
      // they are produced, the idle timer keeps resetting, and a long answer
      // is no longer distinguishable from a hung one by any intermediary.
      // Lowering max_tokens would NOT have worked — the silence is reasoning
      // time, which scales with prompt difficulty, not with output length.
      // That was this author's first hypothesis and the latency data refuted
      // it: a call returning 8592 completion tokens succeeded at 117.1s.
      const stream = await this.client.chat.completions.create(
        {
          model: this.model,
          max_tokens: opts.maxTokens ?? 2048,
          temperature: opts.temperature ?? 0.4,
          stop: opts.stopSequences,
          messages,
          stream: true,
          // Without this the final chunk carries no usage block, both token
          // counts stay undefined, and the cost is recorded as NULL. V16 has
          // 11 of 28 calls with no cost for exactly that reason, and the
          // budget cap was therefore enforced against an incomplete sum.
          stream_options: { include_usage: true },
          ...(extra?.jsonMode ? { response_format: { type: "json_object" as const } } : {}),
        },
        opts.signal ? { signal: opts.signal } : undefined,
      );

      const parts: string[] = [];
      let reasoningChars = 0;
      for await (const chunk of stream) {
        const choice = chunk.choices?.[0];
        const delta = choice?.delta?.content;
        if (delta) parts.push(delta);
        // deepseek-v4-pro emits its chain of thought on a separate
        // `reasoning_content` delta, and that text is billed out of the SAME
        // max_tokens budget as the answer. Measured, not assumed: not part of
        // the OpenAI types, so it is read defensively.
        const reasoning = (choice?.delta as { reasoning_content?: unknown } | undefined)?.reasoning_content;
        if (typeof reasoning === "string") reasoningChars += reasoning.length;
        // finish_reason arrives on the last content chunk; usage arrives on a
        // final chunk that has no choices at all. Read both wherever they land
        // rather than assuming one shape.
        if (choice?.finish_reason) stopReason = choice.finish_reason;
        if (chunk.usage) {
          promptTokens = chunk.usage.prompt_tokens;
          completionTokens = chunk.usage.completion_tokens;
        }
      }
      text = parts.join("").trim();

      // An empty answer that cost a full budget is a failure, and it must not
      // be returned as a successful call with an empty string.
      //
      // Observed live on 2026-08-30 immediately after the streaming fix: a
      // hard prompt at max_tokens 8000 returned finish_reason "length",
      // completion_tokens 8000, and ZERO characters of visible content. The
      // whole budget went to reasoning_content. The connection was healthy —
      // 151.9s, no termination — so every signal this provider previously
      // reported said success.
      //
      // Downstream that empty string reaches generateJSON, fails to parse, and
      // surfaces as a schema error that sends whoever reads it looking for a
      // bad prompt. The truth is arithmetic: the budget was too small for this
      // model to think AND answer. Throwing with that sentence attached is the
      // difference between a fixable report and a mystery.
      if (text.length === 0 && stopReason === "length") {
        throw new Error(
          `deepseek returned no visible content: the entire max_tokens budget ` +
            `(${opts.maxTokens ?? 2048}) was consumed by internal reasoning ` +
            `(${reasoningChars} chars of reasoning_content, ${completionTokens ?? "?"} completion tokens billed). ` +
            `Raise maxTokens for this call or simplify the prompt; the connection was healthy.`,
        );
      }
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

// textFromChoice() was removed with the buffered code path. It read
// `choices[0].message.content`, a shape no call in this file receives any
// more, and leaving it would have offered the next reader a ready-made way to
// reintroduce the sixty-second failure.
