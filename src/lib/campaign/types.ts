/**
 * Types for the ResearchOS <-> AAMR research contract bridge (2026-08-24).
 * AAMR = tester, ResearchOS = researcher. The contract is authored and
 * published by AAMR (or an AAMR-side agent) as JSON at a well-known path;
 * ResearchOS only ever reads it. This file has no dependency on
 * research-memory/* — the contract bridge is campaign orchestration, not
 * part of the frozen recall/retain/Hindsight system.
 */

/** How a candidate research target currently stands against the loaded AAMR contract. */
export type TestabilityStatus =
  | "TESTABLE_NOW"
  | "TESTABLE_WITH_PRECONDITION"
  | "WAITING_FOR_EXPERIMENT"
  | "PRECONDITION_UNAVAILABLE"
  | "DO_NOT_REDISCOVER"
  | "FUTURE_DIRECTION"
  | "UNKNOWN";

/**
 * AAMR's own per-capability testability vocabulary (confirmed against the
 * real researchos_contract_v1.json AAMR published 2026-08-24 — richer than
 * a binary include/exclude split: CAN_TEST_WITH_PRECONDITION and UNKNOWN
 * are each distinct, meaningful states, not just "not excluded").
 */
export type AamrTestabilityStatus = "CAN_TEST_NOW" | "CAN_TEST_WITH_PRECONDITION" | "CANNOT_TEST_NOW" | "UNKNOWN";

export interface TestabilityCapabilityEntry {
  capability: string;
  status: AamrTestabilityStatus;
  reason: string;
  source?: string;
  /** Free-text condition under which a CANNOT_TEST_NOW/UNKNOWN capability might later flip — never auto-evaluated. */
  reopenCondition?: string | null;
}

export interface TestabilityEnvelope {
  entries: TestabilityCapabilityEntry[];
}

export interface OpenTestableGap {
  gapId: string;
  title: string;
  /** AAMR's own gap-status vocabulary (OPEN/CLOSED/BLOCKED/SATURATED/WAITING_FOR_EXPERIMENT/...) — free text, AAMR-owned, same stance as DoNotRediscoverEntry.status. */
  status: string;
  priority?: string;
  testabilityStatus?: AamrTestabilityStatus;
  source?: string;
  /** Ids (of gaps or experiments) this gap's testing is blocked on. Mapped from AAMR's raw `blocked_by`. Empty/absent = no known dependency. */
  dependsOn?: string[];
}

export interface DoNotRediscoverEntry {
  /** AAMR has no separate id field for these — derived from ledgerEntry (falling back to canonicalName) at parse time, purely as a stable display key; matching logic never reads it. */
  mechanismId: string;
  canonicalName: string;
  /** Alternate names for the same atomic mechanism — matched exactly (normalized), never fuzzy-guessed. */
  aliases: string[];
  /** AAMR's own status vocabulary for this mechanism — free text, not validated against a ResearchOS-side enum (AAMR owns this vocabulary). */
  status: string;
  ledgerEntry?: string;
  source?: string;
  /** Free-text condition under which this may be reopened. Never auto-evaluated by ResearchOS — presence alone does not lift DO_NOT_REDISCOVER. */
  reopenCondition?: string;
}

export interface ResearchRequest {
  requestId: string;
  status: "OPEN" | "CLOSED";
  priority?: string;
  gapId?: string;
  /** True when this request is not tied to any gapId (AAMR's own `standalone` field). */
  standalone?: boolean;
  /** Optional — real AAMR requests carry their full prose in the linked .md (see `source`), not in the contract JSON itself. Human-readable summary when available. */
  description?: string;
  dependsOn?: string[];
  /** Optional, AAMR-supplied: the atomic mechanism this request is about, for DO_NOT_REDISCOVER alias matching. If absent, the intake pipeline cannot run that gate from contract data alone. */
  atomicMechanism?: string;
  /** Optional, AAMR-supplied: capabilities this request would need if pursued. Mapped from AAMR's raw `requires_capabilities`. If absent, the intake pipeline cannot run the testability gate from contract data alone. */
  requiredCapabilities?: string[];
  /** Path (relative to the AAMR bridge folder) to the human-readable .md with the full request — AAMR's raw `source` field. */
  source?: string;
}

export interface AamrContract {
  schemaVersion: string;
  /** ISO 8601 timestamp of when AAMR generated this contract snapshot. */
  generatedAt: string;
  aamrCommit?: string;
  /** AAMR's own disclaimer field, e.g. "Snapshot only, not source of truth — see X" — informational, never parsed for meaning. */
  note?: string;
  testabilityEnvelope: TestabilityEnvelope;
  openTestableGaps: OpenTestableGap[];
  doNotRediscover: DoNotRediscoverEntry[];
  researchRequests: ResearchRequest[];
}

export type ContractLoadResult =
  | { status: "NOT_READY" }
  | { status: "INVALID"; reason: string }
  | { status: "STALE"; contract: AamrContract; ageMs: number; contractHash: string }
  | { status: "OK"; contract: AamrContract; contractHash: string };

export interface CandidateTarget {
  /** Human-readable description of the research direction under consideration. */
  description: string;
  /** ResearchOS's own atomic-mechanism identifier, used for exact (normalized) matching against DO_NOT_REDISCOVER canonicalName/aliases — not fuzzy semantic matching, which stays a human/LLM judgment call made before constructing this object. */
  atomicMechanism: string;
  /** Capabilities this direction would require if pursued (e.g. "model-fine-tuning"). Empty if not yet assessed. */
  requiredCapabilities: string[];
  /** Explicit reference to a specific contract gap this target addresses — supplied by whoever decided to pursue it, never inferred from free-text similarity. */
  targetsGapId?: string;
  /** Explicit reference to a specific OPEN AAMR research request this target responds to. */
  targetsRequestId?: string;
}

export interface TargetClassification {
  status: TestabilityStatus;
  reason: string;
  matchedDoNotRediscover?: DoNotRediscoverEntry;
  matchedResearchRequest?: ResearchRequest;
  matchedGap?: OpenTestableGap;
  /** Capabilities that are neither confirmed present nor confirmed excluded — present only when status is TESTABLE_WITH_PRECONDITION. */
  uncertainCapabilities?: string[];
}

// ---------------------------------------------------------------------------
// ResearchBridgeWatcher (2026-08-24) — persistent state, event queue, and
// intake-gate types. The watcher observes both bridge folders as plain
// files; none of this depends on research-memory/* either.
// ---------------------------------------------------------------------------

export type BridgeDirection = "AAMR_TO_RESEARCHOS" | "RESEARCHOS_TO_AAMR";

export type BridgeItemStatus =
  | "PENDING"
  | "PROCESSED"
  | "INVALID_SCHEMA"
  | "CONTRACT_STALE"
  | "DEPENDENCY_BLOCKED"
  | "PRECONDITION_UNAVAILABLE"
  | "DUPLICATE"
  | "CONFLICT"
  | "TEMPORARILY_UNAVAILABLE"
  | "PROCESSING_FAILED";

/** Persistent, per-file record — the whole point of this is surviving a watcher restart/crash without reprocessing or losing track of anything. */
export interface BridgeItemState {
  path: string;
  direction: BridgeDirection;
  contentHash: string;
  firstSeenAt: string;
  lastSeenAt: string;
  processedAt: string | null;
  status: BridgeItemStatus;
  messageId: string | null;
  sourceId: string | null;
  contractVersion: string | null;
  attemptCount: number;
  error: string | null;
}

export interface BridgeState {
  schemaVersion: string;
  lastScanAt: string | null;
  watcherStartedAt: string | null;
  /** Keyed by absolute file path. */
  items: Record<string, BridgeItemState>;
  /**
   * The last AamrContract successfully parsed from a CONTRACT_SNAPSHOT file,
   * persisted (not just cached in memory) so a watcher restart doesn't lose
   * the diff baseline — without this, restarting right after a real contract
   * change would misreport it as an "initial load" instead of a real diff.
   */
  lastKnownContract: AamrContract | null;
}

export type BridgeEventType =
  | "AAMR_CONTRACT_UPDATED"
  | "AAMR_RESEARCH_REQUEST_NEW"
  | "AAMR_RESEARCH_REQUEST_READY"
  | "AAMR_RESEARCH_REQUEST_BLOCKED"
  | "RESEARCHOS_RUN_QUEUED"
  | "RESEARCHOS_RUN_STARTED"
  | "RESEARCHOS_RUN_COMPLETED"
  | "RESEARCH_HANDOFF_PUBLISHED"
  | "AAMR_RESULT_AVAILABLE"
  | "BRIDGE_CONFLICT"
  | "BRIDGE_ERROR";

/** Append-only — never edited or removed after being written. */
export interface BridgeEvent {
  eventId: string;
  timestamp: string;
  direction: BridgeDirection | "INTERNAL";
  eventType: BridgeEventType;
  messageId: string | null;
  path: string | null;
  contentHash: string | null;
  status: string | null;
  details: Record<string, unknown>;
}

/** Technical classification of a file found in Dokumenty dla Resherchera/ — never semantic, never LLM-assisted. */
export type AamrDocumentKind =
  | "TESTABILITY_ENVELOPE"
  | "OPEN_TESTABLE_GAPS"
  | "DO_NOT_REDISCOVER"
  | "RESEARCH_REQUEST"
  | "CONTRACT_SNAPSHOT"
  | "UNKNOWN";

export type IntakeGateName =
  | "SCHEMA_VALID"
  | "CONTRACT_CURRENT"
  | "NOT_ALREADY_PROCESSED"
  | "NOT_DUPLICATE_ID"
  | "GAP_EXISTS_OR_STANDALONE"
  | "DEPENDENCY_READY"
  | "TESTABILITY_COMPATIBLE"
  | "NOT_DO_NOT_REDISCOVER"
  | "BUDGET_AVAILABLE"
  | "NO_ACTIVE_CONFLICTING_RUN";

/**
 * Three states, not two.
 *
 * This was `passed: boolean`, and a gate that could not be evaluated at all
 * was recorded as `passed: true` with the caveat only in the prose `reason`.
 * Two of the ten gates are unevaluable for the exact request shape AAMR
 * actually publishes (no `atomicMechanism`, no `requiredCapabilities`), so the
 * audit trail for those requests read "10/10 gates passed" while the
 * DO_NOT_REDISCOVER check — the one that exists to stop a paid run
 * re-investigating a mechanism already settled in the ledger — had never run.
 * An unevaluated gate is not a passed gate.
 */
export type IntakeGateStatus = "PASS" | "FAIL" | "UNCHECKED";

export interface IntakeGateResult {
  gate: IntakeGateName;
  status: IntakeGateStatus;
  reason: string;
}

/**
 * READY: every gate was actually evaluated and every one passed.
 * READY_NEEDS_REVIEW: nothing failed, but at least one gate could not be
 *   evaluated — a human/LLM reviewer must close that gap before spending.
 * BLOCKED: a gate failed.
 */
export type IntakeReadiness = "READY" | "READY_NEEDS_REVIEW" | "BLOCKED";

export interface IntakeResult {
  /** True ONLY for readiness === "READY". Deliberately conservative: an existing `if (result.ready)` caller must not treat an unchecked gate as a passed one. */
  ready: boolean;
  readiness: IntakeReadiness;
  gates: IntakeGateResult[];
  /** Gates that could not be evaluated from the available structured data. Non-empty implies READY_NEEDS_REVIEW (unless something also failed). */
  uncheckedGates: IntakeGateName[];
  /** The first failed gate's name, if any — the blocking reason at a glance. */
  blockedBy: IntakeGateName | null;
}
