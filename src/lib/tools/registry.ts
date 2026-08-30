import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/utils/logger";

export interface ToolCallContext {
  runId: string;
  sessionId?: string | null;
  taskId?: string | null;
  agentName: string;
}

/**
 * A source adapter's result when it handled its own transport failure.
 *
 * Every search adapter catches its own HTTP/network errors and returns them in
 * `failures` alongside an empty `documents`, rather than throwing. That is
 * deliberate — one dead provider must not abort a multi-provider pass — but it
 * means the call never reaches logToolCall's catch block.
 */
interface MaybeFailing {
  failures?: unknown;
  documents?: unknown;
}

/**
 * Pulls a recorded-but-not-thrown provider failure out of a tool result.
 *
 * Returns null for anything that is not a source-adapter result, so wrapping a
 * tool with a different return shape is unaffected.
 */
function handledFailure(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const failures = (output as MaybeFailing).failures;
  if (!Array.isArray(failures) || failures.length === 0) return null;
  return failures
    .map((f) => {
      if (f && typeof f === "object") {
        const { source, message } = f as { source?: unknown; message?: unknown };
        return [source, message].filter((x) => typeof x === "string").join(": ");
      }
      return String(f);
    })
    .filter(Boolean)
    .join(" | ")
    .slice(0, 2000);
}

/**
 * Wraps a side-effecting tool call (typically an HTTP fetch to a scientific
 * source) so that every invocation is recorded into the ToolCall audit table,
 * even if it throws.
 *
 * A handled failure is recorded in `error` too, not just inside `output`.
 * Without this, an adapter that caught its own HTTP 401 and returned zero
 * documents was stored as a successful call with `error = NULL`, so
 * `SELECT count(*) ... WHERE error IS NOT NULL` answered "no failures" for a
 * provider that had failed every single time.
 *
 * That is not a reporting nicety. Run cmtfahu4h (V12, 2026-08-30) made all 39
 * of its GitHub searches against an expired token; every one returned
 * "HTTP 401: Bad credentials" and every one was logged as a clean call.
 * GitHub is the only source that can yield CODE_VERIFIED evidence, so the run
 * reported "no code-verified candidates found" when the truthful statement was
 * "the only source that could have produced one was never reachable". Run
 * cmtf8woru (V11) had already done the same thing 35 times, unnoticed.
 *
 * The call still returns normally — callers keep their own failure handling,
 * and one provider's outage must not abort a multi-provider pass. Only the
 * audit row changes.
 */
export async function logToolCall<T>(
  ctx: ToolCallContext,
  toolName: string,
  input: unknown,
  fn: () => Promise<T>,
): Promise<T> {
  const t0 = Date.now();
  let output: T | null = null;
  let error: string | null = null;
  try {
    output = await fn();
    error = handledFailure(output);
    return output;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    try {
      await prisma.toolCall.create({
        data: {
          runId: ctx.runId,
          sessionId: ctx.sessionId ?? null,
          taskId: ctx.taskId ?? null,
          agentName: ctx.agentName,
          toolName,
          input: (input ?? {}) as any,
          // Keyed on whether the call returned, NOT on whether `error` is set.
          // Those were the same thing until handled failures started setting
          // `error`; testing `error` here would blank the output of exactly
          // the calls whose output holds the failure detail worth keeping.
          output: output === null ? null : (output as any),
          error,
          latencyMs: Date.now() - t0,
        },
      });
    } catch (logErr) {
      logger.warn({ logErr }, "failed to log toolCall");
    }
  }
}
