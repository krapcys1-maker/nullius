import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/utils/logger";
import { env } from "@/lib/utils/env";
import { validateWriteGate, WriteGateError } from "./write-gate";
import { computeDedupKey, dedupTag } from "./dedup";
import {
  ALL_MEMORY_TYPES,
  type MemoryHealthCheckResult,
  type MemoryNamespace,
  type MemoryRecord,
  type MemoryRecordInput,
  type MemoryStats,
  type RecallOptions,
  type RecallResult,
  type RecallResultItem,
  type ResearchMemoryProvider,
} from "./types";

/**
 * HindsightResearchMemoryProvider — talks to a self-hosted Hindsight
 * instance (https://github.com/vectorize-io/hindsight, MIT) over its HTTP
 * API. Never Hindsight Cloud — HINDSIGHT_BASE_URL always points at a local
 * container (see docker-compose.memory.yml).
 *
 * Design decisions (see docs/RESEARCH_MEMORY_ARCHITECTURE.md for the full
 * rationale):
 *  - One Hindsight *bank* for all of ResearchOS's memory, not one bank per
 *    namespace. Banks carry real overhead (own config/profile/entity graph)
 *    and fragmenting them would also fragment the semantic index, hurting
 *    cross-namespace recall. Logical namespace separation instead uses
 *    Hindsight *tags* (`namespace:research_verified` etc.) — the spec's own
 *    documented fallback when banks are heavier than needed.
 *  - `reflect` is never called — only retain/recall/list/stats, per the
 *    explicit "disable reflect for now" instruction.
 *  - Dedup and the write gate are enforced *in this class*, not left to
 *    callers, so they can't be bypassed by a careless call site.
 *
 * Request/response shapes below were verified against the live OpenAPI
 * schema of a running container (GET /openapi.json), not just the docs —
 * several docs-based assumptions turned out wrong and are corrected here:
 *  - POST .../memories takes `{ items: [...], async }`, not a flat object.
 *  - A `MemoryItem.context` is a plain string (extraction hint), NOT an
 *    opaque metadata bag — that's `metadata: Record<string,string>`
 *    (string values only). Domain fields go in `metadata`.
 *  - retain's response never carries a created memory id synchronously
 *    (fact extraction can yield 0..N nodes from one item) — only
 *    `operation_id` (async only) and `usage`. The dedup key is this
 *    provider's own stable identity for the `{id, deduped}` return value.
 *  - `tags_match: "exact"` means set-equality on a memory's *entire* tag
 *    scope, not "has this tag" — using it for a single-tag dedup lookup
 *    would never match anything once a record carries its other namespace/
 *    memoryType tags. Dedup lookups use `"all"` (AND) instead.
 *  - recall has no result-count field (`budget` is a low/mid/high effort
 *    level, not a count) — `RecallOptions.limit` is applied client-side.
 *  - list/recall responses use `items`/`results` with `text`/`metadata`/
 *    `scores.final`, not `content`/`context`/`score`.
 */

const DEFAULT_BANK_ID = "researchos";
const API_PREFIX = "/v1/default";

const NAMESPACE_BY_MEMORY_TYPE: Record<(typeof ALL_MEMORY_TYPES)[number], MemoryNamespace> = {
  VERIFIED_EVIDENCE: "research_verified",
  // Its own namespace, not folded into research_verified: the whole point is
  // that a recall can ask for one without silently getting the other.
  SOURCE_CLAIM: "research_source_claims",
  NEGATIVE_EVIDENCE: "research_negative",
  FINAL_HYPOTHESIS: "research_hypotheses",
  REJECTED_HYPOTHESIS: "research_hypotheses",
  OPEN_QUESTION: "research_open_questions",
  RUN_SUMMARY: "research_runs",
  AAMR_VALID_RESULT: "aamr_valid_results",
};

/**
 * The field shape both CanonicalMemoryRecord (Memory A) and
 * MemoryLabExperimentalRecord (Memory B, src/lib/memory-lab/) share — a
 * structural type, not imported from either Prisma model, so this file
 * doesn't need to know Memory B's table exists.
 */
export interface CanonicalRecordRow {
  dedupHash: string;
  memoryId: string;
  content: string;
  contentHash: string;
  memoryType: string;
  epistemicStatus: string | null;
  sourceType: string | null;
  sourceId: string | null;
  sourceUrl: string | null;
  runId: string | null;
  mechanism: string | null;
  regime: string | null;
  failureMode: string | null;
  evidenceStatus: string | null;
  verificationStatus: string | null;
  provenance: string | null;
  rejectionReason: string | null;
  reopenCondition: string | null;
  confidence: number | null;
  supersedes: string | null;
  supersededBy: string | null;
  createdAt: Date;
}

/**
 * The fields writeCanonicalMetadata() builds per record — every field
 * CanonicalRecordRow has except server-assigned ones (createdAt), the
 * upsert key (dedupHash), and supersededBy, which is deliberately never
 * written by this path (see the call site) and so must stay optional here
 * rather than forced to an explicit `null` that would overwrite it.
 */
export type CanonicalRecordWriteData = Omit<CanonicalRecordRow, "dedupHash" | "createdAt" | "supersededBy"> & {
  supersededBy?: string | null;
};

/**
 * The subset of `prisma.canonicalMemoryRecord`'s CRUD surface this class
 * actually calls. Defaults to the real Prisma delegate (Memory A's
 * unmodified behavior). Research Memory Lab's experimental provider
 * (src/lib/memory-lab/experimental-provider.ts) injects a delegate backed by
 * `MemoryLabExperimentalRecord` instead — a *different table* — so nothing
 * an experimental bank writes can ever land in Memory A's production
 * canonical store. This interface is the only reason that's possible
 * without duplicating this class.
 */
export interface CanonicalRecordStore {
  upsert(args: {
    where: { dedupHash: string };
    create: CanonicalRecordWriteData & { dedupHash: string };
    update: CanonicalRecordWriteData;
  }): Promise<unknown>;
  findMany(args: { where: { dedupHash: { in: string[] } } }): Promise<CanonicalRecordRow[]>;
}

const defaultCanonicalStore: CanonicalRecordStore = {
  upsert: (args) => prisma.canonicalMemoryRecord.upsert(args),
  findMany: (args) => prisma.canonicalMemoryRecord.findMany(args),
};

export interface HindsightProviderOptions {
  baseUrl?: string;
  /**
   * Hindsight bank id. Defaults to "researchos" — Memory A, unchanged.
   * Research Memory Lab passes an isolated bank id (e.g.
   * "researchos_memlab_b0") for Memory B so semantic indices never mix.
   */
  bankId?: string;
  /** Defaults to the real `prisma.canonicalMemoryRecord` delegate. See `CanonicalRecordStore`. */
  canonicalStore?: CanonicalRecordStore;
  /** Distinguishes this instance in MemoryOperation rows. Defaults to "hindsight" (Memory A's existing value, unchanged). */
  providerName?: string;
}

export class HindsightResearchMemoryProvider implements ResearchMemoryProvider {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly bankId: string;
  private readonly canonicalStore: CanonicalRecordStore;

  constructor(options?: string | HindsightProviderOptions) {
    // Back-compat: the original signature was `constructor(baseUrl?: string)`.
    const opts: HindsightProviderOptions = typeof options === "string" ? { baseUrl: options } : (options ?? {});
    this.baseUrl = (opts.baseUrl ?? env().HINDSIGHT_BASE_URL).replace(/\/$/, "");
    this.bankId = opts.bankId ?? DEFAULT_BANK_ID;
    this.canonicalStore = opts.canonicalStore ?? defaultCanonicalStore;
    this.name = opts.providerName ?? "hindsight";
  }

  async healthCheck(): Promise<MemoryHealthCheckResult> {
    const t0 = Date.now();
    try {
      const res = await this.request("GET", "/health", undefined, 5000);
      const latencyMs = Date.now() - t0;
      await this.logOperation({ operation: "healthCheck", status: res.ok ? "ok" : "error", latencyMs });
      return { ok: res.ok, message: res.ok ? "healthy" : `HTTP ${res.status}`, latencyMs };
    } catch (err) {
      const latencyMs = Date.now() - t0;
      const message = err instanceof Error ? err.message : String(err);
      await this.logOperation({ operation: "healthCheck", status: "error", latencyMs, error: message });
      return { ok: false, message, latencyMs };
    }
  }

  async retain(record: MemoryRecordInput): Promise<{ id: string; deduped: boolean }> {
    const gate = validateWriteGate(record);
    if (!gate.allowed) throw new WriteGateError(gate);

    const t0 = Date.now();
    const dedupKey = computeDedupKey(record);
    const namespace = NAMESPACE_BY_MEMORY_TYPE[record.memoryType];
    const tags = [
      dedupTag(dedupKey),
      `namespace:${namespace}`,
      `memoryType:${record.memoryType}`,
      ...(record.sourceType ? [`sourceType:${record.sourceType}`] : []),
      ...(record.runId ? [`runId:${record.runId}`] : []),
      ...(record.tags ?? []),
    ];

    try {
      const existingId = await this.findByDedupTag(dedupTag(dedupKey));
      if (existingId) {
        // Upsert even on a dedup hit — ensures canonical metadata exists for
        // records retained before this fix (2026-08-24) or by any other path.
        await this.writeCanonicalMetadata(dedupKey, record);
        await this.logOperation({ operation: "retain", status: "ok", latencyMs: Date.now() - t0, recordsWritten: 0 });
        return { id: existingId, deduped: true };
      }

      const res = await this.request(
        "POST",
        `${API_PREFIX}/banks/${this.bankId}/memories`,
        {
          items: [
            {
              content: record.content,
              timestamp: record.timestamp ?? new Date().toISOString(),
              tags,
              metadata: this.buildMetadata(record),
            },
          ],
          async: false,
        },
        // Observed live (seeding real run summaries/evidence): retain's own
        // fact-extraction LLM call alone took 12.7s under load, and
        // Hindsight's background consolidation (a separate process,
        // competing for the same DeepSeek capacity) logged one call at
        // 22.0s. The 15s default was tuned against the smoke test's
        // one-sentence content, not real content under concurrent
        // consolidation load — 60s gives real headroom instead of an
        // arbitrary bump.
        60000,
      );
      if (!res.ok) throw new Error(`Hindsight retain failed: HTTP ${res.status} ${await safeText(res)}`);
      const body = (await res.json()) as { items_count?: number; usage?: { total_tokens?: number } };
      // Canonical metadata is the authority recall() resolves against — see
      // the class-level fix-B note. Written from the same input record that
      // produced dedupKey/tags above, never from anything Hindsight echoes
      // back, so it can't be corrupted by consolidation merging facts.
      await this.writeCanonicalMetadata(dedupKey, record);
      await this.logOperation({
        operation: "retain",
        status: "ok",
        latencyMs: Date.now() - t0,
        recordsWritten: body.items_count ?? 1,
        tokensInjected: body.usage?.total_tokens,
      });
      // No memory id comes back synchronously — dedupKey is our own stable
      // identity; findByDedupTag() is the real lookup path if one is needed later.
      return { id: dedupKey, deduped: false };
    } catch (err) {
      await this.logOperation({
        operation: "retain",
        status: "error",
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async retainMany(records: MemoryRecordInput[]): Promise<{ id: string; deduped: boolean }[]> {
    const out: { id: string; deduped: boolean }[] = [];
    for (const r of records) out.push(await this.retain(r));
    return out;
  }

  async recall(query: string, options?: RecallOptions): Promise<RecallResult> {
    const t0 = Date.now();
    const limit = options?.limit ?? env().RESEARCH_MEMORY_RECALL_LIMIT;
    const tagFilters = [
      ...(options?.namespaces ?? []).map((n) => `namespace:${n}`),
      ...(options?.memoryTypes ?? []).map((t) => `memoryType:${t}`),
    ];

    try {
      const res = await this.request("POST", `${API_PREFIX}/banks/${this.bankId}/memories/recall`, {
        query,
        ...(tagFilters.length > 0 ? { tags: tagFilters, tags_match: "any" } : {}),
      });
      if (!res.ok) throw new Error(`Hindsight recall failed: HTTP ${res.status} ${await safeText(res)}`);
      const body = (await res.json()) as { results?: unknown[] };
      const raw = body.results ?? [];
      // Confirmed empirically: each retained item yields (at least) two
      // Hindsight nodes — a raw "observation" and a derived "world" fact.
      // Both come back from recall. Epistemic classification (memoryType
      // etc.) is resolved from CanonicalMemoryRecord via each item's own
      // `dedup:<hash>` tag (confirmed to survive reliably), never trusted
      // from Hindsight's own `metadata` field (confirmed UNreliable — see
      // the class-level fix-B note and docs/postmortems/2026-08-24-pilot-v2-memory.md).
      const dedupHashes = raw.map((r) => extractDedupHash(r)).filter((h): h is string => h !== null);
      const canonicalRows = dedupHashes.length
        ? await this.canonicalStore.findMany({ where: { dedupHash: { in: dedupHashes } } })
        : [];
      const canonicalByHash = new Map(canonicalRows.map((c) => [c.dedupHash, c]));

      let droppedNoCanonical = 0;
      let collapsedDuplicates = 0;
      /**
       * `limit` counts DISTINCT records, not raw Hindsight nodes.
       *
       * The two-nodes-per-record split documented above is not a curiosity:
       * it halved every recall. `limit` used to be applied to the raw node
       * list, so a limit of 20 returned roughly the top 10 distinct records,
       * each of them twice — and formatPriorContext() then spent the
       * character budget rendering each one twice as well. parity.ts already
       * corrects for exactly this when comparing two banks
       * (distinctInOrder(), added after a live run produced jaccard=3);
       * recall() itself did not, so the production prompt paid the cost on
       * every run. That is a mechanical explanation for recall reliably
       * surfacing broad mechanism families while missing specific systems:
       * half the retrieval depth was spent on duplicates.
       *
       * Collapse happens BEFORE the slice, keyed on the canonical dedupHash —
       * the same identity retain() writes and dedup.ts's canonicalRecordId()
       * recovers. Map.set on an existing key keeps the original insertion
       * position, so the surviving item stays at the rank of its
       * best-ranked node while carrying the highest score seen for it.
       */
      const byCanonical = new Map<string, RecallResultItem>();
      for (const r of raw) {
        const hash = extractDedupHash(r);
        const canonical = hash ? canonicalByHash.get(hash) : undefined;
        if (!canonical) {
          droppedNoCanonical++;
          continue; // no silent guessing — excluded per explicit policy, not mislabeled
        }
        const item = toRecallItem(r, canonical);
        if (!item) continue;
        const existing = byCanonical.get(canonical.dedupHash);
        if (!existing) {
          byCanonical.set(canonical.dedupHash, item);
          continue;
        }
        collapsedDuplicates++;
        if ((item.score ?? -Infinity) > (existing.score ?? -Infinity)) byCanonical.set(canonical.dedupHash, item);
      }
      const items = [...byCanonical.values()].slice(0, limit);
      if (droppedNoCanonical > 0) {
        logger.warn(
          { droppedNoCanonical, totalRaw: raw.length },
          "recall: dropped items with no resolvable canonical metadata (UNKNOWN_METADATA policy)",
        );
      }
      if (collapsedDuplicates > 0) {
        logger.info(
          { collapsedDuplicates, totalRaw: raw.length, distinctRecords: byCanonical.size, limit },
          "recall: collapsed duplicate Hindsight nodes into distinct canonical records before applying the limit",
        );
      }
      const latencyMs = Date.now() - t0;
      await this.logOperation({ operation: "recall", status: "ok", latencyMs, recordsReturned: items.length });
      return { items, latencyMs, empty: items.length === 0 };
    } catch (err) {
      const latencyMs = Date.now() - t0;
      await this.logOperation({
        operation: "recall",
        status: "error",
        latencyMs,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async getStats(): Promise<MemoryStats> {
    const t0 = Date.now();
    try {
      const res = await this.request("GET", `${API_PREFIX}/banks/${this.bankId}/stats`);
      if (!res.ok) throw new Error(`Hindsight stats failed: HTTP ${res.status}`);
      const body = (await res.json()) as { total_nodes?: number };
      await this.logOperation({ operation: "getStats", status: "ok", latencyMs: Date.now() - t0 });
      // Hindsight's own nodes_by_fact_type taxonomy doesn't correspond to our
      // MemoryType enum, so byMemoryType is left unset rather than guessed.
      return { totalRecords: body.total_nodes, providerName: this.name };
    } catch (err) {
      await this.logOperation({
        operation: "getStats",
        status: "error",
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      });
      return { providerName: this.name };
    }
  }

  // ---- internals ----

  private buildMetadata(record: MemoryRecordInput): Record<string, string> {
    // Hindsight's MemoryItem.metadata is Record<string,string> (string
    // values only) — everything not modeled as a tag travels here, coerced
    // to strings, and comes back verbatim on recall. `context` is a
    // different field (a plain-string extraction hint), not used for this.
    const entries: [string, unknown][] = [
      ["memoryType", record.memoryType],
      ["sourceType", record.sourceType],
      ["sourceId", record.sourceId],
      ["sourceUrl", record.sourceUrl],
      ["runId", record.runId],
      ["mechanism", record.mechanism],
      ["regime", record.regime],
      ["failureMode", record.failureMode],
      ["evidenceStatus", record.evidenceStatus],
      ["verificationStatus", record.verificationStatus],
      ["epistemicStatus", record.epistemicStatus],
      ["confidence", record.confidence],
      ["rejectionReason", record.rejectionReason],
      // Persisted alongside rejectionReason, not merged into it: a later run
      // reads why a thing was dropped and what would bring it back as separate
      // facts, and a single field would let one stand in for the other.
      ["reopenCondition", record.reopenCondition],
      ["provenance", record.provenance],
      ["supersedes", record.supersedes],
    ];
    const metadata: Record<string, string> = {};
    for (const [key, value] of entries) {
      if (value === undefined || value === null) continue;
      metadata[key] = String(value);
    }
    return metadata;
  }

  /**
   * Fix B (2026-08-24): the canonical source of truth recall() resolves
   * epistemic fields from — never Hindsight's own metadata. Also the
   * canonical source of truth for the record's actual text (added
   * 2026-08-24): Hindsight is one retrieval/indexing engine among possibly
   * several future ones, not the owner of the research itself — losing or
   * replacing it must never mean losing the underlying content.
   */
  private async writeCanonicalMetadata(dedupHash: string, record: MemoryRecordInput): Promise<void> {
    try {
      const data = {
        memoryId: dedupHash,
        content: record.content,
        contentHash: createHash("sha256").update(record.content).digest("hex"),
        memoryType: record.memoryType,
        epistemicStatus: record.epistemicStatus ?? null,
        sourceType: record.sourceType ?? null,
        sourceId: record.sourceId ?? null,
        sourceUrl: record.sourceUrl ?? null,
        runId: record.runId ?? null,
        mechanism: record.mechanism ?? null,
        regime: record.regime ?? null,
        failureMode: record.failureMode ?? null,
        evidenceStatus: record.evidenceStatus ?? null,
        verificationStatus: record.verificationStatus ?? null,
        provenance: record.provenance ?? null,
        rejectionReason: record.rejectionReason ?? null,
        reopenCondition: record.reopenCondition ?? null,
        confidence: record.confidence ?? null,
        supersedes: record.supersedes ?? null,
        // supersededBy deliberately omitted: never set at write time by the
        // author (see MemoryRecord.supersededBy's docblock, types.ts) — and
        // omitting it from `update` (unlike an explicit `null`) leaves an
        // existing value untouched on a dedup-hit upsert instead of erasing it.
      };
      await this.canonicalStore.upsert({
        where: { dedupHash },
        create: { dedupHash, ...data },
        update: data,
      });
    } catch (err) {
      // A canonical-metadata write failure must not fail the whole retain —
      // the Hindsight write already succeeded (or was already a dedup hit)
      // by the time this is called. Logged, not swallowed silently: a
      // missing canonical row surfaces later as an UNKNOWN_METADATA drop on
      // recall, which is the honest, visible failure mode, not a crash here.
      logger.warn({ err, dedupHash }, "writeCanonicalMetadata failed — recall will drop this record until repaired");
    }
  }

  private async findByDedupTag(tag: string): Promise<string | null> {
    try {
      // tags_match="all" (AND on the given tags), not "exact" — "exact" is
      // set-equality on a memory's *entire* tag scope, which would never
      // match once a record also carries its namespace/memoryType tags.
      const res = await this.request(
        "GET",
        `${API_PREFIX}/banks/${this.bankId}/memories/list?tags=${encodeURIComponent(tag)}&tags_match=all&limit=1`,
      );
      if (!res.ok) return null; // fail open on the dedup *check* — worst case, a rare duplicate; never blocks a legitimate write.
      const body = (await res.json()) as { items?: { id?: string }[] };
      const first = body.items?.[0];
      return first?.id ?? null;
    } catch {
      return null;
    }
  }

  private async request(method: string, path: string, body?: unknown, timeoutMs = 15000): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async logOperation(input: {
    operation: string;
    status: "ok" | "error";
    latencyMs?: number;
    recordsWritten?: number;
    recordsReturned?: number;
    tokensInjected?: number;
    error?: string;
  }) {
    try {
      await prisma.memoryOperation.create({
        data: {
          operation: input.operation,
          provider: this.name,
          status: input.status,
          latencyMs: input.latencyMs,
          recordsWritten: input.recordsWritten,
          recordsReturned: input.recordsReturned,
          tokensInjected: input.tokensInjected,
          costUsd: 0, // local self-hosted retain/recall — no per-call API billing
          error: input.error,
        },
      });
    } catch (logErr) {
      logger.warn({ logErr }, "failed to log memory operation");
    }
  }
}

const DEDUP_TAG_PREFIX = "dedup:";

/** Extracts the dedupHash from a raw recall item's own `dedup:<hash>` tag — confirmed to survive Hindsight's node split/consolidation reliably, unlike `metadata`. */
function extractDedupHash(raw: unknown): string | null {
  const r = raw as Record<string, unknown>;
  const tags = Array.isArray(r.tags) ? (r.tags as string[]) : [];
  const tag = tags.find((t) => t.startsWith(DEDUP_TAG_PREFIX));
  return tag ? tag.slice(DEDUP_TAG_PREFIX.length) : null;
}

/**
 * Fix B (2026-08-24): epistemic fields come from `canonical`
 * (CanonicalMemoryRecord, resolved by the caller via the item's dedup
 * tag), never from Hindsight's own `metadata` — confirmed unreliable (a
 * positive hypothesis summary recalled back mislabeled as a negative
 * result after consolidation, see docs/postmortems/2026-08-24-pilot-v2-memory.md).
 * Content also prefers `canonical` (added 2026-08-24) over Hindsight's own
 * echo, for the same reason — Hindsight's background consolidation can
 * restate text, and canonical is the ground truth the echo is checked
 * against, never the other way around. Hindsight's own text is only a
 * fallback for any pre-migration row that predates content backfill.
 * timestamp/score still come from Hindsight's own response — those are
 * relevance ranking and recency, not content or classification.
 */
function toRecallItem(raw: unknown, canonical: CanonicalRecordRow): RecallResultItem | null {
  const r = raw as Record<string, unknown>;
  if (!ALL_MEMORY_TYPES.includes(canonical.memoryType as (typeof ALL_MEMORY_TYPES)[number])) return null;

  const tags = Array.isArray(r.tags) ? (r.tags as string[]) : [];
  const scores = r.scores as { final?: number } | undefined;
  const record: MemoryRecord = {
    id: String(r.id ?? ""),
    canonicalId: canonical.dedupHash,
    content: canonical.content ?? String(r.text ?? r.content ?? ""),
    memoryType: canonical.memoryType as MemoryRecord["memoryType"],
    timestamp: String(r.occurred_start ?? r.mentioned_at ?? new Date().toISOString()),
    sourceType: (canonical.sourceType ?? undefined) as MemoryRecord["sourceType"],
    sourceId: canonical.sourceId ?? undefined,
    sourceUrl: canonical.sourceUrl ?? undefined,
    runId: canonical.runId ?? undefined,
    mechanism: canonical.mechanism ?? undefined,
    regime: canonical.regime ?? undefined,
    failureMode: canonical.failureMode ?? undefined,
    evidenceStatus: canonical.evidenceStatus ?? undefined,
    verificationStatus: canonical.verificationStatus ?? undefined,
    epistemicStatus: (canonical.epistemicStatus ?? undefined) as MemoryRecord["epistemicStatus"],
    confidence: canonical.confidence ?? undefined,
    provenance: canonical.provenance ?? undefined,
    rejectionReason: canonical.rejectionReason ?? undefined,
    reopenCondition: canonical.reopenCondition ?? undefined,
    supersedes: canonical.supersedes ?? undefined,
    tags,
  };
  return { record, score: scores?.final };
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}
