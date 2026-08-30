import Anthropic from "@anthropic-ai/sdk";
import { prisma } from "@/lib/db/prisma";
import { env } from "@/lib/utils/env";
import { logger } from "@/lib/utils/logger";
import type {
  GenerateJSONOptions,
  GenerateTextOptions,
  GenerateTextResult,
  HealthCheckResult,
  ModelCallContext,
  ModelProvider,
} from "./provider";

/**
 * Real Anthropic provider.
 *
 * Wraps the official SDK, logs every call to ModelCall, and exposes a JSON-mode
 * helper that asks Claude to return a single JSON object (we extract it
 * defensively in safeGenerateJSON).
 *
 * Default model comes from ANTHROPIC_MODEL env (spec: claude-sonnet-4-5).
 */
export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic" as const;
  readonly model: string;
  private client: Anthropic;

  constructor(model?: string) {
    const e = env();
    if (!e.ANTHROPIC_API_KEY) {
      throw new Error("ANTHROPIC_API_KEY is not set");
    }
    this.client = new Anthropic({ apiKey: e.ANTHROPIC_API_KEY });
    this.model = model ?? e.ANTHROPIC_MODEL;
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
    return this.invoke({ ...opts, systemPrompt: system }, ctx);
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const t0 = Date.now();
    try {
      const res = await this.client.messages.create({
        model: this.model,
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply with 'ok'." }],
      });
      const text = textFromContent(res.content);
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
   * Per-model estimate. Every tier used to be billed at one hardcoded rate
   * (0.003/0.015 per 1k — Sonnet's), with no reference to `this.model` at all,
   * although the router runs two different models at once: ANTHROPIC_MODEL for
   * the reasoning tier and ANTHROPIC_FLASH_MODEL for the flash tier. So Haiku
   * calls were billed at 3x their real price and an Opus-tier reasoning model
   * at roughly 60% of its own — and the under-count is the one that matters,
   * because getModelCostUsd() and the budget gate are the only things standing
   * between a misconfigured run and an unbounded bill.
   */
  estimateCostUsd(promptTokens: number, completionTokens: number): number {
    const rate = anthropicRateFor(this.model);
    return (promptTokens / 1000) * rate.promptUsdPerK + (completionTokens / 1000) * rate.completionUsdPerK;
  }

  // ---- internals ----

  private async invoke(
    opts: GenerateTextOptions,
    ctx?: ModelCallContext,
  ): Promise<GenerateTextResult> {
    const t0 = Date.now();
    let status = "ok";
    let error: string | null = null;
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let stopReason: string | undefined;
    let text = "";

    try {
      const res = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: opts.maxTokens ?? 2048,
          temperature: opts.temperature ?? 0.4,
          system: opts.systemPrompt,
          stop_sequences: opts.stopSequences,
          messages: [{ role: "user", content: opts.userPrompt }],
        },
        opts.signal ? { signal: opts.signal } : undefined,
      );
      text = textFromContent(res.content);
      promptTokens = res.usage?.input_tokens;
      completionTokens = res.usage?.output_tokens;
      stopReason = res.stop_reason ?? undefined;
    } catch (err) {
      status = isAbortError(err) ? "aborted" : "error";
      error = err instanceof Error ? err.message : String(err);
      if (status !== "aborted") {
        logger.error({ err: error, ctx }, "anthropic.invoke failed");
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
 * Published list prices, USD per 1k tokens, keyed by model id.
 *
 * Keys are matched as PREFIXES of the configured model id, longest first, so a
 * dated snapshot resolves to its family: ANTHROPIC_FLASH_MODEL defaults to
 * "claude-haiku-4-5-20251001", which is Haiku pricing and must not fall
 * through to the unknown-model rate.
 *
 * Rates are list prices for the first-party API (per 1M: input/output). They
 * ignore prompt caching (cache reads are ~10% of the input rate) and the batch
 * discount, so an estimate here is an upper bound on a cached workload — the
 * safe direction for a budget gate.
 */
const ANTHROPIC_RATES_USD_PER_K: Record<string, ModelRate> = {
  // $10 / $50 per 1M
  "claude-fable-5": { promptUsdPerK: 0.01, completionUsdPerK: 0.05 },
  "claude-mythos-5": { promptUsdPerK: 0.01, completionUsdPerK: 0.05 },
  // $5 / $25 per 1M
  "claude-opus-5": { promptUsdPerK: 0.005, completionUsdPerK: 0.025 },
  "claude-opus-4-8": { promptUsdPerK: 0.005, completionUsdPerK: 0.025 },
  "claude-opus-4-7": { promptUsdPerK: 0.005, completionUsdPerK: 0.025 },
  "claude-opus-4-6": { promptUsdPerK: 0.005, completionUsdPerK: 0.025 },
  "claude-opus-4-5": { promptUsdPerK: 0.005, completionUsdPerK: 0.025 },
  // $2 / $10 per 1M
  "claude-sonnet-5": { promptUsdPerK: 0.002, completionUsdPerK: 0.01 },
  // $3 / $15 per 1M
  "claude-sonnet-4-6": { promptUsdPerK: 0.003, completionUsdPerK: 0.015 },
  "claude-sonnet-4-5": { promptUsdPerK: 0.003, completionUsdPerK: 0.015 },
  // $1 / $5 per 1M
  "claude-haiku-4-5": { promptUsdPerK: 0.001, completionUsdPerK: 0.005 },
};

/**
 * What an id we do not recognise costs.
 *
 * Deliberately the most expensive rate in the table above, not an average and
 * not the previous hardcoded default. An unknown model id means we do not know
 * what the call cost; the only two ways to record that are to over-state it or
 * to under-state it, and under-stating spend is how a budget gate stops being
 * a gate. A new model appearing here should be added to the table rather than
 * left to this rate.
 */
const UNKNOWN_MODEL_RATE: ModelRate = { promptUsdPerK: 0.01, completionUsdPerK: 0.05 };

/** Longest-prefix lookup, so dated snapshots resolve to their family rate. */
export function anthropicRateFor(model: string): ModelRate {
  const id = model.trim().toLowerCase();
  let best: { key: string; rate: ModelRate } | undefined;
  for (const [key, rate] of Object.entries(ANTHROPIC_RATES_USD_PER_K)) {
    if (!id.startsWith(key)) continue;
    if (!best || key.length > best.key.length) best = { key, rate };
  }
  return best?.rate ?? UNKNOWN_MODEL_RATE;
}

function textFromContent(content: Anthropic.Messages.ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") parts.push(block.text);
  }
  return parts.join("\n").trim();
}

export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error) {
    if (err.name === "AbortError") return true;
    if (/abort/i.test(err.message)) return true;
  }
  return false;
}
