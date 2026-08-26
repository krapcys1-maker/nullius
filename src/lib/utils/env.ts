import { z } from "zod";

/**
 * Environment validation.
 * Values are read lazily so this module is safe to import from the client (env will be empty there).
 */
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
  RESEARCH_WORKER_CONCURRENCY: z.coerce.number().default(2),
  RESEARCH_HEARTBEAT_INTERVAL_MS: z.coerce.number().default(15000),
  RESEARCH_STALE_SESSION_AGE_MS: z.coerce.number().default(120000),

  // --- Research Memory (local, self-hosted Hindsight) ---
  // z.coerce.boolean() is a footgun here: JS `Boolean("false")` is `true`
  // (any non-empty string is truthy), so it would parse the literal string
  // "false" as enabled. Explicit string match instead.
  RESEARCH_MEMORY_ENABLED: z
    .string()
    .optional()
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  RESEARCH_MEMORY_PROVIDER: z.enum(["hindsight"]).default("hindsight"),
  HINDSIGHT_BASE_URL: z.string().url().default("http://127.0.0.1:8888"),
  HINDSIGHT_DATA_PATH: z.string().default("./data/hindsight"),
  RESEARCH_MEMORY_RECALL_LIMIT: z.coerce.number().int().min(1).max(100).default(20),
  RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET: z.coerce.number().int().min(200).default(2000),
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

/** True iff Anthropic provider has a key configured. */
export function hasAnthropicKey(): boolean {
  const k = env().ANTHROPIC_API_KEY;
  return Boolean(k && k.length > 10);
}

/** True iff DeepSeek provider has a key configured. */
export function hasDeepseekKey(): boolean {
  const k = env().DEEPSEEK_API_KEY;
  return Boolean(k && k.length > 10);
}

/** True iff the currently selected LLM_PROVIDER has its key configured. */
export function hasActiveProviderKey(): boolean {
  return env().LLM_PROVIDER === "deepseek" ? hasDeepseekKey() : hasAnthropicKey();
}

/** True iff Research Memory is turned on. False for Pilot V1 and by default. */
export function isMemoryEnabled(): boolean {
  return env().RESEARCH_MEMORY_ENABLED;
}
