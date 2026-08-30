/**
 * Does the real .env still parse?
 *
 * The env schema was just tightened so malformed values throw instead of
 * silently degrading — `RESEARCH_MEMORY_ENABLED=TRUE` used to parse as OFF,
 * and an empty `RESEARCH_WORKER_CONCURRENCY=` used to configure a worker that
 * processes nothing. Both are right to be loud.
 *
 * But a schema that throws is a schema that can refuse to start the app, and
 * unit tests exercise it with synthetic values. This runs it against the file
 * the worker will actually load. It is the cheapest possible way to find out
 * that today's hardening bricked tomorrow's run.
 */
import "dotenv/config";
import { env, isMemoryEnabled, hasActiveProviderKey } from "@/lib/utils/env";

function main() {
  try {
    const e = env();
    console.log("env() parsed OK");
    // Print only shape, never values — this output goes into a transcript.
    const keys = Object.keys(e).sort();
    console.log(`${keys.length} keys resolved`);
    for (const k of keys) {
      const v = (e as unknown as Record<string, unknown>)[k];
      const shown =
        typeof v === "boolean" || typeof v === "number"
          ? String(v)
          : v == null
            ? "(unset)"
            : `<${typeof v}, ${String(v).length} chars>`;
      console.log(`  ${k.padEnd(32)} ${shown}`);
    }
    console.log(`\nisMemoryEnabled()      = ${isMemoryEnabled()}`);
    console.log(`hasActiveProviderKey() = ${hasActiveProviderKey()}`);
  } catch (err) {
    console.error("env() THREW — the app would not start with this .env:");
    console.error(String(err));
    process.exit(1);
  }
}

main();
