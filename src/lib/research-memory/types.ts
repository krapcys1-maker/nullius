/**
 * Research Memory — local, persistent, cross-run knowledge store.
 *
 * NOT the same thing as `@/lib/agents/core/memory` (AgentMemory): that's a
 * short-term, per-run, Postgres-only context-compaction mechanism scoped to
 * a single ResearchRun. This module is the opposite in every dimension:
 * long-term, cross-run, backed by a separate self-hosted service (Hindsight),
 * and deliberately write-gated so it only accumulates high-confidence
 * knowledge instead of every intermediate draft.
 *
 * See docs/RESEARCH_MEMORY_ARCHITECTURE.md for the full design rationale.
 *
 * Nothing in this module is wired into any ResearchOS agent yet — Pilot V1
 * runs with RESEARCH_MEMORY_ENABLED=false and this code is inert unless a
 * future task explicitly enables and calls it.
 */

/** What kind of durable claim this record represents. Only these are ever written — see write-gate.ts. */
export type MemoryType =
  | "VERIFIED_EVIDENCE"
  /**
   * A source describing itself, or a paper asserting its own abstract, stored
   * as what it is. Added 2026-08-26 after reading every row in the production
   * bank: all 77 VERIFIED_EVIDENCE records carried PAPER_CLAIM or REPO_CLAIM,
   * and every run since had been handed them under the heading "PRIOR VERIFIED
   * RESEARCH MEMORY". They were not junk — they were mislabelled, and there
   * was no correct label to give them.
   */
  | "SOURCE_CLAIM"
  | "NEGATIVE_EVIDENCE"
  | "FINAL_HYPOTHESIS"
  | "REJECTED_HYPOTHESIS"
  | "OPEN_QUESTION"
  | "RUN_SUMMARY"
  | "AAMR_VALID_RESULT";

export const ALL_MEMORY_TYPES: readonly MemoryType[] = [
  "VERIFIED_EVIDENCE",
  "SOURCE_CLAIM",
  "NEGATIVE_EVIDENCE",
  "FINAL_HYPOTHESIS",
  "REJECTED_HYPOTHESIS",
  "OPEN_QUESTION",
  "RUN_SUMMARY",
  "AAMR_VALID_RESULT",
];

/** What kind of thing the record traces back to. */
export type MemorySourceType =
  | "PAPER"
  | "REPOSITORY"
  | "CODE"
  | "BENCHMARK_ARTIFACT"
  | "ISSUE"
  | "EXPERIMENT"
  | "RESEARCHOS_RUN"
  | "UNKNOWN";

/**
 * How strong the underlying evidence actually is. This is the field that
 * stops memory from flattening "a README says X" into the same bucket as "we
 * measured X" — see docs/RESEARCH_MEMORY_ARCHITECTURE.md §Epistemic status.
 */
export type EpistemicStatus =
  | "PAPER_CLAIM"
  | "EXTERNAL_MEASURED"
  | "REPO_CLAIM"
  | "REPO_ARTIFACT_VERIFIED"
  | "CODE_VERIFIED"
  | "AAMR_MEASURED"
  | "INFERENCE"
  | "HYPOTHESIS"
  | "NEGATIVE_RESULT"
  | "UNKNOWN";

/** Logical namespace, expressed as a tag (see §Banks/namespaces) rather than a separate Hindsight bank. */
export type MemoryNamespace =
  | "research_verified"
  | "research_source_claims"
  | "research_negative"
  | "research_hypotheses"
  | "research_open_questions"
  | "research_runs"
  | "aamr_valid_results";

/**
 * Input to `retain()`. Every domain-specific field is optional — "UNKNOWN
 * pozostaje UNKNOWN": callers must never fabricate a value ResearchOS
 * doesn't actually know just to fill in a field. Only `memoryType` and
 * `content` are required.
 */
export interface MemoryRecordInput {
  memoryType: MemoryType;
  /** The claim/finding/summary itself. Required, non-empty. */
  content: string;

  sourceType?: MemorySourceType;
  sourceId?: string;
  sourceUrl?: string;
  /** ResearchOS ResearchRun.id, when this record originated from a run. Not a foreign key — Hindsight doesn't know about Postgres. */
  runId?: string;

  mechanism?: string;
  regime?: string;
  failureMode?: string;
  /** e.g. "supports" | "contradicts" | "mixed" | "unsupported" — free text, mirrors Evidence.supportType loosely but isn't forced into that enum. */
  evidenceStatus?: string;
  /** e.g. "verified" | "unverified" — free text. */
  verificationStatus?: string;
  epistemicStatus?: EpistemicStatus;
  /** 0-1. Omit rather than guess. */
  confidence?: number;

  /** Required when memoryType === "REJECTED_HYPOTHESIS" — enforced by the write gate. */
  rejectionReason?: string;

  /**
   * What would overturn this negative. Required for NEGATIVE_EVIDENCE and
   * REJECTED_HYPOTHESIS, enforced by the write gate.
   *
   * `rejectionReason` says why something was dropped. That is backward-looking
   * and, on its own, a dead end: a later run recalls "this was tried and it
   * failed" with no way to tell whether it is still true. The field that makes
   * a negative actionable is the forward-looking one.
   *
   * The asymmetry that prompted this: AAMR publishes `reopen_condition` on its
   * DO_NOT_REDISCOVER entries and our bridge has read it since 2026-08-24
   * (aamr-contract-reader.ts, bridge-intake.ts) — we consumed the concept from
   * a partner project for days without producing it ourselves.
   *
   * Must be mechanically checkable, not an LLM's paraphrase. See
   * `reopenConditionForRefutation` in pipeline-bridge.ts: it is derived from
   * the source and evidence class the refutation actually rests on, so a later
   * run can evaluate it against retrieved documents rather than re-reading
   * prose.
   */
  reopenCondition?: string;

  /** Required when memoryType === "AAMR_VALID_RESULT" — enforced by the write gate, so an AAMR result can only enter memory via an explicit, documented import, never automatically. */
  provenance?: string;

  /** id of an older record this one conflicts with, qualifies, or replaces. The older record is never deleted — see §Stale/conflicting memory. */
  supersedes?: string;

  tags?: string[];
  timestamp?: string; // ISO 8601; defaults to retain-time if omitted
}

/** A record as returned by the store — adds server-assigned fields. */
export interface MemoryRecord extends MemoryRecordInput {
  /** The indexing engine's own id for this memory. Opaque, engine-specific, and NOT joinable to anything in Postgres. */
  id: string;
  /**
   * This project's stable identity for the record — the canonical store's
   * dedupHash. Added 2026-08-26: ResearchRunMemoryContext.recordIds had been
   * storing `id` above, so across every run ever executed, 260 stored ids
   * joined to 0 canonical rows. The column looked like provenance and could
   * not answer the one question it existed for: which memories was this run
   * actually given?
   */
  canonicalId?: string;
  timestamp: string;
  /** Filled in later, if some other record supersedes this one. Never set at write time by the author. */
  supersededBy?: string;
  /** Other record ids this one has been flagged as conflicting with. */
  conflictsWith?: string[];
}

export interface RecallOptions {
  /** Defaults to RESEARCH_MEMORY_RECALL_LIMIT (20). */
  limit?: number;
  /** Restrict to these namespaces/memoryTypes. Omit to search everything. */
  namespaces?: MemoryNamespace[];
  memoryTypes?: MemoryType[];
  /** Soft token budget for the *caller* to truncate against — the provider reports usage, doesn't enforce this itself. */
  tokenBudget?: number;
}

export interface RecallResultItem {
  record: MemoryRecord;
  /** Relevance score, provider-defined scale (Hindsight: 0-1 similarity-ish). */
  score?: number;
}

export interface RecallResult {
  items: RecallResultItem[];
  /** Wall-clock time for the recall call. */
  latencyMs: number;
  /** True if a healthy provider responded but found nothing — distinct from a failed/degraded recall. */
  empty: boolean;
  /**
   * True when the recall could not be performed at all: connection refused,
   * HTTP 500, a timeout, or a bank a rebuild has just deleted.
   *
   * `empty` promised this distinction and safeRecall broke it, returning
   * `{ items: [], empty: true }` from its catch — so an unreachable memory
   * service was indistinguishable from a bank that genuinely holds nothing on
   * the topic. A run then produced its report as though hundreds of records of
   * prior research did not exist, with one `warn` line as the only trace.
   *
   * Callers must branch on this before treating an empty result as a fact
   * about the bank's contents.
   */
  degraded?: boolean;
  /** Why the recall failed, when `degraded` is true. */
  error?: string;
}

export interface MemoryStats {
  /** Total record count, if the provider can report it cheaply (Hindsight bank stats). */
  totalRecords?: number;
  byMemoryType?: Partial<Record<MemoryType, number>>;
  providerName: string;
}

export interface MemoryHealthCheckResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
}

/**
 * The abstraction every agent (in the future) and every test depends on —
 * never the concrete Hindsight client directly. Swapping backends later
 * means writing a new class against this interface, not touching callers.
 */
export interface ResearchMemoryProvider {
  readonly name: string;

  healthCheck(): Promise<MemoryHealthCheckResult>;

  /** Write-gated: throws WriteGateError if `record` isn't one of the allowed categories (see write-gate.ts). Deduped: a record with the same dedup identity as an existing one is skipped, not re-written. */
  retain(record: MemoryRecordInput): Promise<{ id: string; deduped: boolean }>;
  retainMany(records: MemoryRecordInput[]): Promise<{ id: string; deduped: boolean }[]>;

  recall(query: string, options?: RecallOptions): Promise<RecallResult>;

  getStats(): Promise<MemoryStats>;

  close?(): Promise<void>;
}
