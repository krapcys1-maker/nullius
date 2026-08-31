import { z } from "zod";

/**
 * Environment validation.
 * Values are read lazily so this module is safe to import from the client (env will be empty there).
 */

/**
 * A boolean flag that refuses to guess.
 *
 * `(v) => v === "true" || v === "1"` was the previous shape. It correctly
 * avoided the `Boolean("false") === true` footgun, but it introduced the
 * opposite one: `RESEARCH_MEMORY_ENABLED=TRUE`, `=yes`, `=on`, or a value
 * with a stray trailing space parses as DISABLED, silently. The run then
 * proceeds with no prior memory and reports nothing unusual — which is
 * exactly "the run had no prior context" being indistinguishable from "the
 * flag was mistyped". An unrecognised value is a configuration error, not a
 * false.
 */
function strictBool(name: string) {
  return z
    .string()
    .optional()
    .default("false")
    .transform((v, ctx) => {
      const normalized = v.trim().toLowerCase();
      if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") return true;
      if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off" || normalized === "") return false;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${name} must be one of true/false/1/0/yes/no/on/off (got ${JSON.stringify(v)}) — refusing to read an unrecognised value as "off"`,
      });
      return z.NEVER;
    });
}

/**
 * A positive-integer setting that treats an empty or blank value as absent
 * rather than as zero. `z.coerce.number()` turns `""` into `0`, and
 * `.default()` never fires because `""` is not `undefined` — so
 * `RESEARCH_WORKER_CONCURRENCY=` (a common result of a templated .env)
 * silently configured a worker that processes nothing, which looks exactly
 * like an idle queue.
 */
function positiveInt(defaultValue: number, max?: number) {
  let n = z.coerce.number().int().min(1);
  if (max !== undefined) n = n.max(max);
  return z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? String(defaultValue) : v))
    .pipe(n);
}

const schema = z.object({
  DATABASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().min(1).optional(),
  NEXTAUTH_SECRET: z.string().min(8).optional(),
  NEXTAUTH_URL: z.string().url().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-4-5"),
  ANTHROPIC_FLASH_MODEL: z.string().default("claude-haiku-4-5-20251001"),
  LLM_PROVIDER: z.enum(["anthropic", "deepseek"]).default("anthropic"),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_BASE_URL: z.string().url().default("https://api.deepseek.com"),
  DEEPSEEK_MODEL: z.string().default("deepseek-v4-pro"),
  DEEPSEEK_FLASH_MODEL: z.string().default("deepseek-v4-flash"),
  NCBI_EMAIL: z.string().optional(),
  NCBI_API_KEY: z.string().optional(),
  OPENALEX_EMAIL: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  APP_BASE_URL: z.string().url().default("http://localhost:3000"),
  RESEARCH_WORKER_CONCURRENCY: positiveInt(2),
  RESEARCH_HEARTBEAT_INTERVAL_MS: positiveInt(15000),
  RESEARCH_STALE_SESSION_AGE_MS: positiveInt(120000),

  // --- Research Memory (local, self-hosted Hindsight) ---
  // z.coerce.boolean() is a footgun here: JS `Boolean("false")` is `true`
  // (any non-empty string is truthy), so it would parse the literal string
  // "false" as enabled. strictBool() rejects anything it does not recognise
  // rather than falling back to either polarity.
  RESEARCH_MEMORY_ENABLED: strictBool("RESEARCH_MEMORY_ENABLED"),
  RESEARCH_MEMORY_PROVIDER: z.enum(["hindsight"]).default("hindsight"),
  HINDSIGHT_BASE_URL: z.string().url().default("http://127.0.0.1:8888"),
  HINDSIGHT_DATA_PATH: z.string().default("./data/hindsight"),
  RESEARCH_MEMORY_RECALL_LIMIT: positiveInt(20, 100),
  // 6000, raised from 2000 on measurement rather than taste.
  //
  // At 2000 the block came out at exactly 8043 characters on three
  // consecutive runs — 2000 x 4 plus the truncation marker — because it was
  // saturated every time. Of the 18 records run cmtg7821u wrote, ONE reached
  // the next run's context. The bank was accumulating knowledge the runs could
  // not read back.
  //
  // 6000 tokens is roughly 24000 characters, against agent prompts that now
  // carry up to 20000 tokens of their own budget, so prior memory stays a
  // minority of the context rather than crowding out the task. This is a
  // starting point chosen to clear the observed saturation, not a proven
  // optimum: the next revision should come from measuring how much of a real
  // run's block is actually consumed.
  RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? "6000" : v))
    .pipe(z.coerce.number().int().min(200)),
});

export type Env = z.infer<typeof schema>;

let _env: Env | undefined;

export function env(): Env {
  if (_env) return _env;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    // Use console here because logger imports env — would cycle.
    // eslint-disable-next-line no-console
    console.error("Invalid env:", parsed.error.flatten().fieldErrors);
    throw new Error("Invalid environment variables");
  }
  _env = parsed.data;
  return _env;
}

/**
 * Values that are obviously a template rather than a credential. `length >
 * 10` alone reported `ANTHROPIC_API_KEY=your-api-key-here` (17 chars) as a
 * configured provider, so every readiness surface said the provider was
 * ready and the failure surfaced only on the first paid call.
 */
const PLACEHOLDER_KEY_PATTERN = /(your[-_ ]?|replace|changeme|change[-_ ]?me|placeholder|example|xxxx|\.\.\.|<|>)/i;

function looksLikeRealKey(k: string | undefined): boolean {
  if (!k) return false;
  const trimmed = k.trim();
  if (trimmed.length <= 10) return false;
  return !PLACEHOLDER_KEY_PATTERN.test(trimmed);
}

/** True iff Anthropic provider has a key configured that is not an obvious placeholder. */
export function hasAnthropicKey(): boolean {
  return looksLikeRealKey(env().ANTHROPIC_API_KEY);
}

/** True iff DeepSeek provider has a key configured that is not an obvious placeholder. */
export function hasDeepseekKey(): boolean {
  return looksLikeRealKey(env().DEEPSEEK_API_KEY);
}

/** True iff the currently selected LLM_PROVIDER has its key configured. */
export function hasActiveProviderKey(): boolean {
  return env().LLM_PROVIDER === "deepseek" ? hasDeepseekKey() : hasAnthropicKey();
}

/** True iff Research Memory is turned on. False for Pilot V1 and by default. */
export function isMemoryEnabled(): boolean {
  return env().RESEARCH_MEMORY_ENABLED;
}
