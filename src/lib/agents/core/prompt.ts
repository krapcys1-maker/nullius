import type { ZodTypeAny } from "zod";
import { safeGenerateJSON, type SafeJsonResult } from "@/lib/models/safe-json";
import type { ModelProvider, ModelCallContext } from "@/lib/models/provider";
import { composeSystem } from "./skills";

export interface RunAgentJsonOptions<TSchema extends ZodTypeAny> {
  provider: ModelProvider;
  schema: TSchema;
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  runId: string;
  ctx: ModelCallContext;
}

/**
 * runAgentJson — every scientist agent's single LLM entry point.
 *
 * Composes the agent's local SYSTEM prompt with the run-level skills block
 * and recent user follow-up instructions, plumbs the AbortSignal down to the
 * Anthropic SDK, and persists model-call rows via safeGenerateJSON.
 *
 * This is the seam that makes "skills" + "interrupt" + "follow-up" work for
 * every agent without each file having to know about either feature.
 */
export async function runAgentJson<TSchema extends ZodTypeAny>(
  opts: RunAgentJsonOptions<TSchema>,
): Promise<SafeJsonResult<import("zod").infer<TSchema>>> {
  const system = await composeSystem(opts.systemPrompt, opts.runId);
  return safeGenerateJSON({
    provider: opts.provider,
    schema: opts.schema,
    systemPrompt: system,
    userPrompt: opts.userPrompt,
    maxTokens: opts.maxTokens,
    temperature: opts.temperature,
    signal: opts.signal,
    // ModelCallContext.runId is optional (calibration scripts call providers
    // with no run), and both providers skip writing the ModelCall row entirely
    // when it is absent — `if (ctx?.runId)`. An agent that passed a ctx without
    // it would therefore spend real money that never appears in ModelCall at
    // all: not as an unknown cost, not as a zero, but as no row, so neither
    // getModelCostUsd() nor scripts/cost-guard.ts could ever see it. Every
    // agent call has a runId by construction (it is a required option here);
    // this makes the model-call log inherit it rather than depend on each
    // caller remembering to repeat it.
    ctx: { ...opts.ctx, runId: opts.ctx.runId ?? opts.runId },
  });
}
