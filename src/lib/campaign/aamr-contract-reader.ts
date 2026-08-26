/**
 * Reads the AAMR -> ResearchOS research contract (2026-08-24). AAMR
 * publishes (or has not yet published) a machine-readable snapshot at a
 * well-known path in its own repo; this module only ever reads it —
 * ResearchOS has no write access to AAMR's outbox
 * ("Dokumenty dla Resherchera/"), enforced here simply by this module
 * never importing a write function for that path at all.
 *
 * Deliberately does not use an LLM to parse the contract: JSON.parse +
 * explicit shape/field validation only, so a malformed or not-yet-existing
 * contract fails safely and deterministically (NOT_READY / INVALID),
 * never silently guessed at.
 *
 * JSON is authoritative; the parallel Markdown files (TESTABILITY_ENVELOPE.md
 * etc.) are for human readers only — checkBridgeArtifactsPresence() reports
 * whether they exist, but their content is never parsed here.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type {
  AamrContract,
  AamrTestabilityStatus,
  ContractLoadResult,
  DoNotRediscoverEntry,
  OpenTestableGap,
  ResearchRequest,
  TestabilityCapabilityEntry,
} from "./types";

/**
 * Filesystem bridge to a paired experiment-runner project, if one is
 * configured. Both are optional: with neither set, every consumer of this
 * module degrades to "no prior knowledge available" rather than failing,
 * which is the correct behaviour for a standalone install.
 *
 * These were absolute developer-machine paths until 2026-08-26. Beyond making
 * the project unusable by anyone else, a hardcoded absolute path is a silent
 * correctness bug: the code reads whatever happens to sit at that location on
 * whichever machine runs it.
 */

/** The partner project's outbox — READ-ONLY from here. Never import a write helper alongside this constant. */
export const AAMR_TO_RESEARCHOS_BRIDGE_PATH = process.env.RESEARCH_BRIDGE_INBOX ?? "";

/** This project's outbox to the partner — this module never writes here either; see handoff.ts for the (separate, write-capable) module that does. */
export const RESEARCHOS_TO_AAMR_BRIDGE_PATH = process.env.RESEARCH_BRIDGE_OUTBOX ?? "";

const CONTRACT_FILENAME = "researchos_contract_v1.json";
// "1" is AAMR's real published value (confirmed against researchos_contract_v1.json,
// generatedAt 2026-08-24T21:15:02Z); "1.0.0" kept in case AAMR later moves to semver.
const SUPPORTED_SCHEMA_VERSIONS = ["1", "1.0.0"];
/** This bridge is a same-day, fast-moving artifact — a contract older than this is presumptively stale until AAMR regenerates it. Not a claim about how often AAMR *should* regenerate it. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

// Field names match AAMR's real raw wire format (confirmed 2026-08-24
// against the actual researchos_contract_v1.json AAMR published) — snake_case,
// not ResearchOS's own internal camelCase. validateContractShape() below
// normalizes into the internal AamrContract shape from types.ts.
const REQUIRED_TOP_LEVEL_FIELDS = ["schemaVersion", "generatedAt", "testability", "openGaps", "doNotRediscover", "researchRequests"] as const;

const VALID_TESTABILITY_STATUSES: AamrTestabilityStatus[] = ["CAN_TEST_NOW", "CAN_TEST_WITH_PRECONDITION", "CANNOT_TEST_NOW", "UNKNOWN"];

const BRIDGE_MARKDOWN_ARTIFACTS = ["TESTABILITY_ENVELOPE.md", "OPEN_TESTABLE_GAPS.md", "DO_NOT_REDISCOVER.md"] as const;

export function loadAamrContract(bridgePath: string = AAMR_TO_RESEARCHOS_BRIDGE_PATH): ContractLoadResult {
  const contractPath = join(bridgePath, CONTRACT_FILENAME);
  if (!existsSync(contractPath)) {
    return { status: "NOT_READY" };
  }

  let raw: string;
  try {
    raw = readFileSync(contractPath, "utf-8");
  } catch (err) {
    return { status: "INVALID", reason: `failed to read contract file: ${err instanceof Error ? err.message : String(err)}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { status: "INVALID", reason: `contract is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }

  const validation = validateContractShape(parsed);
  if (!validation.ok) {
    return { status: "INVALID", reason: validation.reason };
  }
  const contract = validation.contract;

  if (!SUPPORTED_SCHEMA_VERSIONS.includes(contract.schemaVersion)) {
    return {
      status: "INVALID",
      reason: `unsupported schemaVersion "${contract.schemaVersion}" — ResearchOS supports: ${SUPPORTED_SCHEMA_VERSIONS.join(", ")}`,
    };
  }

  const contractHash = createHash("sha256").update(raw).digest("hex");

  const generatedAtMs = Date.parse(contract.generatedAt);
  if (Number.isNaN(generatedAtMs)) {
    return { status: "INVALID", reason: `generatedAt "${contract.generatedAt}" is not a parseable timestamp` };
  }
  const ageMs = Date.now() - generatedAtMs;
  if (ageMs > STALE_AFTER_MS) {
    return { status: "STALE", contract, ageMs, contractHash };
  }

  return { status: "OK", contract, contractHash };
}

/**
 * Presence-only check for the human-readable Markdown bridge artifacts and
 * the RESEARCH_REQUESTS/ directory — informational for the archaeology
 * report, never parsed into structured data (that's the JSON contract's
 * job). Read-only; touches nothing.
 */
export function checkBridgeArtifactsPresence(bridgePath: string = AAMR_TO_RESEARCHOS_BRIDGE_PATH): {
  bridgeFolderExists: boolean;
  markdownArtifacts: Record<string, boolean>;
  researchRequestsDirExists: boolean;
  jsonContractExists: boolean;
} {
  const bridgeFolderExists = existsSync(bridgePath);
  const markdownArtifacts: Record<string, boolean> = {};
  for (const name of BRIDGE_MARKDOWN_ARTIFACTS) {
    markdownArtifacts[name] = existsSync(join(bridgePath, name));
  }
  return {
    bridgeFolderExists,
    markdownArtifacts,
    researchRequestsDirExists: existsSync(join(bridgePath, "RESEARCH_REQUESTS")),
    jsonContractExists: existsSync(join(bridgePath, CONTRACT_FILENAME)),
  };
}

function validateContractShape(value: unknown): { ok: true; contract: AamrContract } | { ok: false; reason: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "contract root is not a JSON object" };
  }
  const obj = value as Record<string, unknown>;
  for (const field of REQUIRED_TOP_LEVEL_FIELDS) {
    if (!(field in obj)) {
      return { ok: false, reason: `missing required field: ${field}` };
    }
  }
  if (typeof obj.schemaVersion !== "string") return { ok: false, reason: "schemaVersion must be a string" };
  if (typeof obj.generatedAt !== "string") return { ok: false, reason: "generatedAt must be a string" };
  if (!Array.isArray(obj.testability)) return { ok: false, reason: "testability must be an array" };
  if (!Array.isArray(obj.openGaps)) return { ok: false, reason: "openGaps must be an array" };
  if (!Array.isArray(obj.doNotRediscover)) return { ok: false, reason: "doNotRediscover must be an array" };
  if (!Array.isArray(obj.researchRequests)) return { ok: false, reason: "researchRequests must be an array" };

  // Per-entry mapping is defensive — a malformed individual entry is
  // silently dropped from its array rather than rejecting an otherwise
  // well-formed contract wholesale (same stance as before this rewrite);
  // this function's real job now is snake_case-raw -> camelCase-internal
  // normalization, not just a pass-through cast, since AAMR's real
  // published shape (confirmed 2026-08-24) differs from a flat cast.
  const contract: AamrContract = {
    schemaVersion: obj.schemaVersion,
    generatedAt: obj.generatedAt,
    aamrCommit: typeof obj.aamrCommit === "string" ? obj.aamrCommit : undefined,
    note: typeof obj.note === "string" ? obj.note : undefined,
    testabilityEnvelope: {
      entries: (obj.testability as unknown[]).map(mapTestabilityEntry).filter((x): x is TestabilityCapabilityEntry => x !== null),
    },
    openTestableGaps: (obj.openGaps as unknown[]).map(mapGap).filter((x): x is OpenTestableGap => x !== null),
    doNotRediscover: (obj.doNotRediscover as unknown[]).map(mapDoNotRediscover).filter((x): x is DoNotRediscoverEntry => x !== null),
    researchRequests: (obj.researchRequests as unknown[]).map(mapResearchRequest).filter((x): x is ResearchRequest => x !== null),
  };
  return { ok: true, contract };
}

function mapTestabilityEntry(raw: unknown): TestabilityCapabilityEntry | null {
  if (!isPlainObject(raw) || typeof raw.capability !== "string") return null;
  const status = VALID_TESTABILITY_STATUSES.includes(raw.status as AamrTestabilityStatus) ? (raw.status as AamrTestabilityStatus) : "UNKNOWN";
  return {
    capability: raw.capability,
    status,
    reason: typeof raw.reason === "string" ? raw.reason : "",
    source: typeof raw.source === "string" ? raw.source : undefined,
    reopenCondition: typeof raw.reopen_condition === "string" ? raw.reopen_condition : null,
  };
}

function mapGap(raw: unknown): OpenTestableGap | null {
  if (!isPlainObject(raw) || typeof raw.gap_id !== "string") return null;
  return {
    gapId: raw.gap_id,
    title: typeof raw.title === "string" ? raw.title : "",
    status: typeof raw.status === "string" ? raw.status : "UNKNOWN",
    priority: typeof raw.priority === "string" ? raw.priority : undefined,
    testabilityStatus: VALID_TESTABILITY_STATUSES.includes(raw.testability_status as AamrTestabilityStatus)
      ? (raw.testability_status as AamrTestabilityStatus)
      : undefined,
    source: typeof raw.source === "string" ? raw.source : undefined,
    dependsOn: Array.isArray(raw.blocked_by) ? raw.blocked_by.filter((x): x is string => typeof x === "string") : [],
  };
}

function mapDoNotRediscover(raw: unknown): DoNotRediscoverEntry | null {
  if (!isPlainObject(raw) || typeof raw.canonical_name !== "string") return null;
  const ledgerEntry = typeof raw.ledger_entry === "string" ? raw.ledger_entry : undefined;
  return {
    mechanismId: ledgerEntry ?? raw.canonical_name,
    canonicalName: raw.canonical_name,
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((x): x is string => typeof x === "string") : [],
    status: typeof raw.status === "string" ? raw.status : "UNKNOWN",
    ledgerEntry,
    source: typeof raw.source === "string" ? raw.source : undefined,
    reopenCondition: typeof raw.reopen_condition === "string" ? raw.reopen_condition : undefined,
  };
}

function mapResearchRequest(raw: unknown): ResearchRequest | null {
  if (!isPlainObject(raw) || typeof raw.id !== "string") return null;
  if (raw.status !== "OPEN" && raw.status !== "CLOSED") return null;
  return {
    requestId: raw.id,
    status: raw.status,
    priority: typeof raw.priority === "string" ? raw.priority : undefined,
    gapId: typeof raw.linked_gap === "string" ? raw.linked_gap : undefined,
    standalone: typeof raw.standalone === "boolean" ? raw.standalone : undefined,
    requiredCapabilities: Array.isArray(raw.requires_capabilities)
      ? raw.requires_capabilities.filter((x): x is string => typeof x === "string")
      : undefined,
    source: typeof raw.source === "string" ? raw.source : undefined,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
