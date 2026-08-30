import { z } from "zod";

/**
 * Research Memory Lab — its own, deliberately separate env schema.
 *
 * NOT part of src/lib/utils/env.ts on purpose: every Memory Lab flag lives
 * here so the production env schema (and therefore Memory A / the rest of
 * ResearchOS) has a zero-line diff from this whole track of work. Values
 * are read lazily, same caching pattern as env().
 */
/**
 * Same contract as env.ts's strictBool: an unrecognised value is a config
 * error, not a false. It matters more here than in env.ts, because
 * MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC gates an unbounded recurring PAID
 * cost — `=TRUE` reading as off is the harmless direction, but `=Off` /
 * `=disabled` / `=no ` reading as off while the operator believes they
 * turned something specific on is how a flag stops meaning anything.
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
        message: `${name} must be one of true/false/1/0/yes/no/on/off (got ${JSON.stringify(v)})`,
      });
      return z.NEVER;
    });
}

const schema = z.object({
  // Master switch — if false, no Memory Lab code path does anything with
  // side effects (scripts remain directly runnable regardless; this only
  // gates the shadow hook inside pipeline-bridge.ts, the one place this
  // track touches a Memory-A-adjacent production file).
  MEMORY_LAB_ENABLED: strictBool("MEMORY_LAB_ENABLED"),

  // Shadow mode (docs/memory-lab/SHADOW_MODE.md). Independently gated from
  // MEMORY_LAB_ENABLED so it can never turn on by accident — both must be
  // true for the shadow hook to do anything.
  SHADOW_MEMORY_B: strictBool("SHADOW_MEMORY_B"),

  // B1 associative graph overlay — off by default even when Memory Lab is
  // enabled, per the contract's "one component at a time" instruction.
  MEMORY_LAB_B1_GRAPH_ENABLED: strictBool("MEMORY_LAB_B1_GRAPH_ENABLED"),

  // Continuous Hindsight-index sync for Memory B (src/lib/memory-lab/hindsight-sync.ts)
  // — deliberately a THIRD, independent flag from MEMORY_LAB_ENABLED and
  // SHADOW_MEMORY_B. Unlike the free canonical mirror (sync.ts), this one
  // calls a real, billed Hindsight retain() on every new canonical record
  // going forward — an open-ended recurring cost, not a bounded one-time
  // spend, so it gets its own explicit, off-by-default switch rather than
  // riding along with MEMORY_LAB_ENABLED.
  MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC: strictBool("MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC"),

  // Same physical Hindsight container as Memory A (docker-compose.memory.yml)
  // — isolation comes from a separate *bank*, not a separate container.
  // Reuses HINDSIGHT_BASE_URL's own default rather than importing env.ts.
  MEMORY_LAB_HINDSIGHT_BASE_URL: z.string().url().default("http://127.0.0.1:8888"),

  MEMORY_LAB_B_VARIANT: z.enum(["B0", "B1"]).default("B0"),
});

export type MemoryLabEnv = z.infer<typeof schema>;

let _env: MemoryLabEnv | undefined;

function memoryLabEnv(): MemoryLabEnv {
  if (_env) return _env;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error("Invalid Memory Lab env:", parsed.error.flatten().fieldErrors);
    throw new Error("Invalid Memory Lab environment variables");
  }
  _env = parsed.data;
  return _env;
}

/** Test-only: clears the cached env, mirroring env.ts's own lack of a reset (Memory Lab tests set process.env before first import instead, same convention as tests/research-memory.test.ts). Exists so a future test file that needs to flip flags mid-run can. */
export function resetMemoryLabEnvForTests() {
  _env = undefined;
}

export function isMemoryLabEnabled(): boolean {
  return memoryLabEnv().MEMORY_LAB_ENABLED;
}

export function isShadowModeEnabled(): boolean {
  return memoryLabEnv().MEMORY_LAB_ENABLED && memoryLabEnv().SHADOW_MEMORY_B;
}

export function isGraphOverlayEnabled(): boolean {
  return memoryLabEnv().MEMORY_LAB_ENABLED && memoryLabEnv().MEMORY_LAB_B1_GRAPH_ENABLED;
}

export function isHindsightIndexSyncEnabled(): boolean {
  return memoryLabEnv().MEMORY_LAB_ENABLED && memoryLabEnv().MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC;
}

export function getHindsightBaseUrl(): string {
  return memoryLabEnv().MEMORY_LAB_HINDSIGHT_BASE_URL;
}

export function getDefaultBVariant(): "B0" | "B1" {
  return memoryLabEnv().MEMORY_LAB_B_VARIANT;
}

/**
 * Deterministic bank-id naming — one Hindsight bank per experimental
 * variant, all on the same container as Memory A's "researchos" bank but
 * never that bank. See docs/memory-lab/ARCHITECTURE.md §Isolation.
 */
export function bankIdForVariant(variant: "B0" | "B1"): string {
  return `researchos_memlab_${variant.toLowerCase()}`;
}

export const MEMORY_LAB_VERSION = "0.1.0";
