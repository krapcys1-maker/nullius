import { logger } from "@/lib/utils/logger";

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  userAgent?: string;
  acceptHeader?: string;
  /**
   * Throw on any non-2xx response. Defaults to TRUE, and that default is the
   * point.
   *
   * This function used to throw only on 5xx and 429; every 4xx was returned as
   * an ordinary Response. Five of the seven source adapters — openalex,
   * crossref, pubmed, uniprot, chembl, i.e. three of the enabled-by-default
   * providers — then went straight to `await res.json()` and read the field
   * they wanted out of an error body:
   *
   *     const results = Array.isArray(json?.results) ? json.results : [];
   *
   * So an OpenAlex 403 (daily limit, rejected mailto) produced `documents: []`
   * and `failures: []` — a clean "searched, found nothing". registry.ts then
   * wrote the audit row with error = NULL, and literature.ts marked the
   * provider `completed` and skipped it for the rest of the run. One rate-limit
   * response permanently removed a provider and was recorded as a successful
   * empty search.
   *
   * Opt-out is for callers that deliberately inspect the status themselves —
   * the health() probes, which report reachability rather than consume a body.
   */
  expectOk?: boolean;
}

/**
 * Marks the errors the retry loop must not retry.
 *
 * The expectOk branch below already said, in a comment, that a 4xx "is not a
 * transient condition and must not be retried" — and then threw from inside
 * the `try`, so its own `catch` retried it anyway. Observed directly: one
 * GitHub 403 ("API rate limit exceeded") produced three requests, 1.8s apart,
 * spending three of the ten requests per minute we were already out of. The
 * comment described the intended behaviour; the control flow did the opposite.
 *
 * 429 and 5xx keep their own retry path above and are unaffected.
 */
class NonRetryableHttpError extends Error {
  readonly retryable = false;
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isRetryable(err: unknown): boolean {
  return !(err instanceof NonRetryableHttpError);
}

/**
 * The status behind a thrown non-2xx, for the callers that must tell a
 * definitive answer from a provider failure.
 *
 * Not every 4xx means "we failed to ask". An AlphaFold 404 for a well-formed
 * accession is the database answering: there is no predicted structure for that
 * protein. Recording that as a failure made literature.ts mark the entire
 * provider failed and reschedule it — a real answer turned into an outage.
 * Callers must not re-parse the message string to find this out.
 */
export function httpErrorStatus(err: unknown): number | undefined {
  return err instanceof NonRetryableHttpError ? err.status : undefined;
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<Response> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 600;
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const expectOk = opts.expectOk ?? true;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    // The timer is deliberately left armed past the success path (see below),
    // which also meant it held the Node event loop open for the full timeoutMs
    // — 25s per request, and inspectRepository issues 14 requests per repo, so
    // a finished worker sat idle waiting on deadlines nobody was waiting for.
    // unref keeps the deadline exactly as armed while removing its claim on the
    // loop: if the process has nothing else to do, the pending abort is not a
    // reason to stay alive.
    timer.unref?.();
    try {
      const res = await fetch(url, {
        ...init,
        signal: ctrl.signal,
        headers: {
          "User-Agent": opts.userAgent ?? "ResearchOS/0.1 (+mailto:research@example.com)",
          ...(opts.acceptHeader ? { Accept: opts.acceptHeader } : {}),
          ...(init.headers ?? {}),
        },
      });
      // Deliberately NOT cleared here. fetch() resolves once headers arrive,
      // so clearing at this point disarmed the deadline for every body read —
      // `await res.json()` in all seven adapters ran with no timeout at all,
      // and a provider that sent 200 headers then stalled would hang the
      // retrieval loop forever, with no error thrown and no failure recorded.
      // Letting the timer stand makes timeoutMs a total deadline; firing it
      // after the caller has finished is a no-op.
      if (res.status >= 500 || res.status === 429) {
        const text = await res.text().catch(() => "");
        clearTimeout(timer);
        lastErr = new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
        if (attempt < maxAttempts) {
          await sleep(baseDelayMs * Math.pow(2, attempt - 1));
          continue;
        }
        throw lastErr;
      }
      if (expectOk && !res.ok) {
        const text = await res.text().catch(() => "");
        clearTimeout(timer);
        // 4xx is the provider telling us it did not answer the question. It is
        // not a transient condition and must not be retried, but it must reach
        // the caller's catch so it lands in `failures` rather than becoming an
        // empty result set. NonRetryableHttpError is what makes the first half
        // of that sentence true — thrown as a plain Error, it was caught below
        // and retried like a network blip.
        throw new NonRetryableHttpError(res.status, `HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      logger.warn({ err: String(err), url, attempt }, "http retry");
      if (isRetryable(err) && attempt < maxAttempts) {
        await sleep(baseDelayMs * Math.pow(2, attempt - 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error(`fetchWithRetry exhausted for ${url}`);
}

export function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}
