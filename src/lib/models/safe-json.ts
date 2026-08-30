import { z, type ZodTypeAny } from "zod";
import type { GenerateJSONOptions, ModelCallContext, ModelProvider } from "./provider";
import { logger } from "@/lib/utils/logger";

export interface SafeJsonOptions<TSchema extends ZodTypeAny> {
  provider: ModelProvider;
  schema: TSchema;
  systemPrompt?: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
  repairOnFailure?: boolean;
  maxRetries?: number;
  signal?: AbortSignal;
  ctx?: ModelCallContext;
}

export interface SafeJsonResult<T> {
  data: T;
  raw: string;
  attempts: number;
  /** Usage from the successful attempt — the underlying ModelCall row (when ctx.runId is set) has this too, but callers that don't pass ctx (e.g. calibration scripts) still need it. */
  promptTokens?: number;
  completionTokens?: number;
}

/**
 * Coarse classification of why the final attempt didn't produce valid,
 * schema-conforming JSON. Used by the circuit breaker (see
 * src/lib/agents/core/circuit-breaker.ts) to decide retry policy — a run
 * hitting the same TRUNCATED_BEFORE_JSON wall repeatedly needs a config fix
 * (bigger maxTokens), not more retries at the same config.
 *
 * - TRUNCATED_BEFORE_JSON: the response was cut off at max_tokens before
 *   valid JSON could complete (no JSON found, or found-but-unparseable, AND
 *   the provider's stop reason indicates a length ceiling).
 * - MODEL_IGNORED_FORMAT: the model finished normally (not length-capped)
 *   but produced no JSON-shaped text at all.
 * - JSON_INVALID: JSON-shaped text was found but doesn't parse, and it
 *   wasn't a length-ceiling cutoff (e.g. genuinely malformed JSON).
 * - SCHEMA_MISMATCH: valid JSON, wrong shape per the Zod schema.
 */
export type SafeJsonFailureClass =
  | "TRUNCATED_BEFORE_JSON"
  | "JSON_INVALID"
  | "SCHEMA_MISMATCH"
  | "MODEL_IGNORED_FORMAT";

export interface SafeJsonDiagnostics {
  classification: SafeJsonFailureClass;
  finishReason?: string;
  maxTokens: number;
  completionTokens?: number;
  wasEmpty: boolean;
  containedExtractableJson: boolean;
  parseError?: string;
  validationIssues?: string[];
  attempts: number;
}

export class SafeJsonError extends Error {
  constructor(
    message: string,
    public readonly raw: string,
    public readonly cause?: unknown,
    public readonly diagnostics?: SafeJsonDiagnostics,
  ) {
    super(message);
  }
}

/** Provider-reported stop/finish reasons that indicate a max-tokens cutoff. DeepSeek uses "length", Anthropic uses "max_tokens". */
const LENGTH_STOP_REASONS = new Set(["length", "max_tokens"]);

/**
 * How much more room a retry gets after the previous attempt was cut off at
 * the ceiling, and the hard stop on that escalation.
 *
 * Retrying a length-truncation at the same ceiling cannot succeed: the model
 * needed more room than it had, and nothing about asking again changes that.
 * The repair path made it strictly worse — it prepends the truncated output to
 * the prompt, so the retry has *more* input and the same output budget.
 *
 * Observed in run cmtfahu4h (V12, 2026-08-30): VerificationAgent,
 * finishReason "length", completionTokens 9000/9000, attempts 2. Both attempts
 * hit exactly the ceiling and the task failed, costing two of the run's
 * twenty-five iterations to a retry that was decided before it was sent.
 *
 * The cap keeps a genuinely runaway generation from escalating without bound —
 * an agent that cannot finish at 2x its calibrated budget has a prompt problem,
 * not a ceiling problem, and should fail so that shows up.
 */
const LENGTH_RETRY_MULTIPLIER = 1.6;
const LENGTH_RETRY_CEILING_FACTOR = 2;

/**
 * safeGenerateJSON
 *
 * 1) Asks the provider for JSON.
 * 2) If JSON.parse fails, optionally asks the model to repair the JSON once.
 * 3) Validates the parsed object with the provided Zod schema.
 * 4) On schema failure, optionally repairs again.
 * 5) Throws SafeJsonError if it still cannot validate, so the harness can fail
 *    the task cleanly with a persisted error — including structured
 *    diagnostics on *why*, so callers don't have to re-derive it from a raw
 *    message string.
 */
export async function safeGenerateJSON<TSchema extends ZodTypeAny>(
  opts: SafeJsonOptions<TSchema>,
): Promise<SafeJsonResult<z.infer<TSchema>>> {
  const maxRetries = opts.maxRetries ?? 1;
  const repair = opts.repairOnFailure ?? true;
  const maxTokens = opts.maxTokens ?? 2048;

  let attempts = 0;
  let lastRaw = "";
  let lastError: unknown;
  let lastFinishReason: string | undefined;
  let lastCompletionTokens: number | undefined;
  let lastExtracted: string | null = null;

  const baseOpts: GenerateJSONOptions = {
    systemPrompt: opts.systemPrompt,
    userPrompt: opts.userPrompt,
    maxTokens,
    temperature: opts.temperature ?? 0.3,
    jsonOnly: true,
    signal: opts.signal,
  };

  let currentMaxTokens = maxTokens;

  while (attempts <= maxRetries) {
    attempts++;
    let userPrompt = baseOpts.userPrompt;

    const truncatedLastTime = lastFinishReason ? LENGTH_STOP_REASONS.has(lastFinishReason) : false;

    if (attempts > 1 && truncatedLastTime) {
      // Give it the room it ran out of, and send the ORIGINAL prompt. The
      // repair prompt would append the truncated output, spending input tokens
      // to re-describe a failure whose only cause was insufficient output
      // budget — the one retry shape guaranteed not to help.
      currentMaxTokens = Math.min(
        Math.ceil(currentMaxTokens * LENGTH_RETRY_MULTIPLIER),
        maxTokens * LENGTH_RETRY_CEILING_FACTOR,
      );
      logger.warn(
        { attempts, agent: opts.ctx?.agentName, from: maxTokens, to: currentMaxTokens },
        "safeJSON: previous attempt hit the length ceiling; retrying with more room",
      );
    } else if (attempts > 1 && repair) {
      // Ask the model to repair its previous attempt.
      userPrompt = repairPrompt(opts.userPrompt, lastRaw, lastError);
    }

    const res = await opts.provider.generateJSON(
      { ...baseOpts, userPrompt, maxTokens: currentMaxTokens },
      opts.ctx,
    );
    lastRaw = res.text;
    lastFinishReason = res.stopReason;
    lastCompletionTokens = res.completionTokens;

    const extracted = extractJsonObject(res.text);
    lastExtracted = extracted;
    if (!extracted) {
      lastError = new Error("Provider did not return JSON.");
      logger.warn({ attempts, agent: opts.ctx?.agentName }, "safeJSON: extract failed");
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(extracted);
    } catch (err) {
      lastError = err;
      logger.warn({ err, attempts, agent: opts.ctx?.agentName }, "safeJSON: parse failed");
      continue;
    }

    const validated = opts.schema.safeParse(parsed);
    if (validated.success) {
      return {
        data: validated.data,
        raw: res.text,
        attempts,
        promptTokens: res.promptTokens,
        completionTokens: res.completionTokens,
      };
    }
    lastError = validated.error;
    logger.warn(
      { issues: validated.error.issues.slice(0, 6), attempts, agent: opts.ctx?.agentName },
      "safeJSON: schema validation failed",
    );
  }

  const diagnostics = classifyFailure({
    finishReason: lastFinishReason,
    // The ceiling actually in force on the final attempt, not the one
    // originally configured. Reporting the configured value would say
    // "9000/9000" for an attempt that ran at 14400 and still overflowed,
    // pointing the next reader at the wrong number to raise.
    maxTokens: currentMaxTokens,
    completionTokens: lastCompletionTokens,
    raw: lastRaw,
    extracted: lastExtracted,
    lastError,
    attempts,
  });

  throw new SafeJsonError(
    `safeGenerateJSON: model output did not match schema after ${attempts} attempts`,
    lastRaw,
    lastError,
    diagnostics,
  );
}

function classifyFailure(args: {
  finishReason?: string;
  maxTokens: number;
  completionTokens?: number;
  raw: string;
  extracted: string | null;
  lastError: unknown;
  attempts: number;
}): SafeJsonDiagnostics {
  const hitLengthCeiling = args.finishReason ? LENGTH_STOP_REASONS.has(args.finishReason) : false;
  const wasEmpty = args.raw.trim().length === 0;

  let classification: SafeJsonFailureClass;
  let parseError: string | undefined;
  let validationIssues: string[] | undefined;

  if (!args.extracted) {
    classification = hitLengthCeiling ? "TRUNCATED_BEFORE_JSON" : "MODEL_IGNORED_FORMAT";
  } else {
    try {
      JSON.parse(args.extracted);
      // Extracted text parses, so the recorded lastError (if the final
      // attempt reached validation) is a Zod error — a schema mismatch.
      classification = "SCHEMA_MISMATCH";
      if (args.lastError instanceof z.ZodError) {
        validationIssues = args.lastError.issues.slice(0, 6).map((i) => `${i.path.join(".")}: ${i.message}`);
      }
    } catch (err) {
      classification = hitLengthCeiling ? "TRUNCATED_BEFORE_JSON" : "JSON_INVALID";
      parseError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    classification,
    finishReason: args.finishReason,
    maxTokens: args.maxTokens,
    completionTokens: args.completionTokens,
    wasEmpty,
    containedExtractableJson: Boolean(args.extracted),
    parseError,
    validationIssues,
    attempts: args.attempts,
  };
}

/**
 * Pull the first balanced top-level JSON object/array out of free-form text.
 * Handles common cases like leading ```json fences, prose, multiple objects.
 */
export function extractJsonObject(text: string): string | null {
  if (!text) return null;
  // Strip code fences
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const cleaned = fenceMatch ? fenceMatch[1] : text;
  const trimmed = cleaned.trim();

  // Quick path: pure JSON
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return trimmed;
  }

  // Find balanced object
  const start = trimmed.indexOf("{");
  const startArr = trimmed.indexOf("[");
  const startIdx = pickFirst(start, startArr);
  if (startIdx < 0) return null;

  const open = trimmed[startIdx];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = startIdx; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return trimmed.slice(startIdx, i + 1);
    }
  }
  return null;
}

function pickFirst(a: number, b: number): number {
  if (a < 0) return b;
  if (b < 0) return a;
  return Math.min(a, b);
}

function repairPrompt(originalUserPrompt: string, lastRaw: string, lastError: unknown): string {
  const errStr =
    lastError instanceof z.ZodError
      ? JSON.stringify(lastError.issues.slice(0, 8), null, 2)
      : lastError instanceof Error
        ? lastError.message
        : String(lastError);
  return [
    "Your previous reply could not be parsed as the required JSON object.",
    "",
    "Original request:",
    originalUserPrompt,
    "",
    "Your previous (invalid) reply was:",
    lastRaw.slice(0, 4000),
    "",
    "Parser/validator complained:",
    errStr,
    "",
    "Reply ONLY with a single JSON object that matches the schema. No markdown. No prose.",
  ].join("\n");
}
