import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SourceSearchInput, SourceSearchResult } from "@/lib/sources/types";

/**
 * Offline replay of real provider responses.
 *
 * Until this existed, the only way to learn anything about retrieval was a
 * live 45-minute run costing real money, which yields about one discovered
 * defect per run — twelve runs, eight defects. Worse, the defects that matter
 * most are the ones you cannot summon on demand: an expired token, a rate
 * limit, a query the provider rejects as too long. Those only appear when the
 * world happens to produce them, which is how an expired GitHub token made two
 * entire runs meaningless before anyone noticed.
 *
 * runLiteratureRetrieval() calls no model — it is pure I/O plus filtering — so
 * replaying recorded provider responses through it is exact, not an
 * approximation. Recordings come from the ToolCall audit table of runs already
 * paid for; see scripts/record-fixtures.ts.
 */

export interface Recording {
  tool: string;
  query: string;
  limit: number | null;
  kind: "ok" | "failed";
  output: SourceSearchResult;
}

let cache: Recording[] | null = null;

export function loadRecordings(): Recording[] {
  if (!cache) {
    const path = resolve(__dirname, "../fixtures/provider-recordings.json");
    cache = (JSON.parse(readFileSync(path, "utf-8")) as { recordings: Recording[] }).recordings;
  }
  return cache;
}

/** Every distinct failure shape captured from real runs, by provider. */
export function recordedFailures(tool: string): Recording[] {
  return loadRecordings().filter((r) => r.tool === tool && r.kind === "failed");
}

/**
 * The recorded GitHub 401. This is the exact response that made runs
 * cmtf8woru (35 calls) and cmtfahu4h (39 calls) unable to reach any
 * CODE_VERIFIED evidence while both reported having looked.
 */
export function recordedBadCredentials(): SourceSearchResult {
  const rec = recordedFailures("github.search").find((r) =>
    JSON.stringify(r.output).includes("Bad credentials"),
  );
  if (!rec) throw new Error("fixture missing: github 401 Bad credentials");
  return rec.output;
}

export interface ReplayOptions {
  /**
   * Force a provider to return this result for every query, regardless of
   * what was recorded — for asking "what does the pipeline do when this
   * provider is broken?".
   */
  force?: Partial<Record<string, SourceSearchResult>>;
  /** Providers that should behave as if they returned nothing, without failing. */
  empty?: string[];
}

export interface ReplayHandle {
  /** Every (tool, query) pair the pipeline actually dispatched, in order. */
  dispatched: { tool: string; query: string; limit: number }[];
  queriesFor(tool: string): string[];
  registry: Record<string, { label: string; description: string; search: (i: SourceSearchInput) => Promise<SourceSearchResult>; health: () => Promise<unknown> }>;
}

const EMPTY: SourceSearchResult = { documents: [], failures: [] } as SourceSearchResult;

/**
 * Builds a stand-in for SOURCE_REGISTRY.
 *
 * An unrecorded query returns an empty result rather than throwing: a test
 * about failure handling should not also have to own a recording for every
 * query the planner happens to generate. `dispatched` is the real assertion
 * surface — it is what actually reached a provider.
 */
export function replayRegistry(ids: string[], opts: ReplayOptions = {}): ReplayHandle {
  const recordings = loadRecordings();
  const dispatched: { tool: string; query: string; limit: number }[] = [];

  const registry: ReplayHandle["registry"] = {};
  for (const id of ids) {
    const tool = `${id}.search`;
    registry[id] = {
      label: id,
      description: `replayed ${id}`,
      health: async () => ({ ok: true }),
      search: async (input: SourceSearchInput) => {
        dispatched.push({ tool, query: input.query, limit: input.limit ?? 0 });
        if (opts.force?.[id]) return opts.force[id]!;
        if (opts.empty?.includes(id)) return EMPTY;
        const hit = recordings.find(
          (r) => r.tool === tool && r.kind === "ok" && r.query.toLowerCase() === input.query.toLowerCase(),
        );
        return hit ? hit.output : EMPTY;
      },
    };
  }

  return {
    dispatched,
    queriesFor: (tool: string) => dispatched.filter((d) => d.tool === tool).map((d) => d.query),
    registry,
  };
}
