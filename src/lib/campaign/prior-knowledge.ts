import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AAMR_TO_RESEARCHOS_BRIDGE_PATH } from "./aamr-contract-reader";

/**
 * What the tester already knows — read into the researcher's own reasoning.
 *
 * Validation run #3 proposed a query-entity-seeded Personalized PageRank
 * mechanism without any idea that AAMR's ledger already contains Entry L
 * (`SECOND_HOP_ASSOCIATIVE_EXPANSION`, status DROP), whose failure was
 * specifically *top-1-text-seeded* expansion and whose `reopen_condition`
 * reads "query-seeded (not top-1-seeded) second hop — untested, explicitly
 * suggested as an alternative". The run also had no idea GAP-002 and GAP-003
 * were open and HIGH priority against exactly its three failure modes.
 *
 * That gap had to be closed by a human reading the ledger by hand. A system
 * that cannot tell "already refuted" from "explicitly reopened" is searching,
 * not doing research: it will either re-propose dead designs or fail to
 * notice when it has landed on a live question.
 *
 * DELIBERATE OMISSION: `source_system` and repository names are parsed but
 * never exposed to prompts. Entry L names A-MEM as its source; injecting that
 * would hand a system name to the generator and quietly destroy the held-out
 * recall measurement. Statuses, do-not-retry designs and reopen conditions
 * carry the epistemic value without leaking any name to search for.
 *
 * Read-only. This module never writes to the AAMR bridge.
 */

export type LedgerStatus =
  | "VALIDATED" | "REPLICATED_VALIDATED" | "FAILED" | "FAILED_REPLICATION"
  | "DROP" | "PAUSED" | "PRECONDITION_UNAVAILABLE" | "PRECONDITION_ABSENT"
  | "REGIME_DEPENDENT" | "ALREADY_OWNED" | "EXTERNAL_ONLY" | "UNKNOWN";

export interface LedgerEntry {
  entryId: string;
  canonicalName: string;
  status: LedgerStatus;
  /** The design that must not be repeated as-is. */
  doNotRetry: string | null;
  /** What would make this worth testing again — the reopen path. */
  reopenCondition: string | null;
  failureReason: string | null;
}

export interface OpenGap {
  id: string;
  title: string;
  status: string;
  priority: string;
}

export interface PriorKnowledge {
  entries: LedgerEntry[];
  gaps: OpenGap[];
  available: boolean;
  reason?: string;
}

const DO_NOT_REDISCOVER = "DO_NOT_REDISCOVER.md";
const OPEN_GAPS = "OPEN_TESTABLE_GAPS.md";

function field(block: string, name: string): string | null {
  const m = block.match(new RegExp(`\\*\\*${name}:\\*\\*\\s*(.+)`, "i"));
  if (!m) return null;
  const v = m[1].replace(/`/g, "").trim();
  return v === "—" || v === "n/a" || v === "" ? null : v;
}

function parseStatus(raw: string | null): LedgerStatus {
  if (!raw) return "UNKNOWN";
  const m = raw.match(/^([A-Z_]+)/);
  const s = (m?.[1] ?? "UNKNOWN") as LedgerStatus;
  return s;
}

export function loadPriorKnowledge(bridgePath: string = AAMR_TO_RESEARCHOS_BRIDGE_PATH): PriorKnowledge {
  const ledgerPath = join(bridgePath, DO_NOT_REDISCOVER);
  const gapsPath = join(bridgePath, OPEN_GAPS);
  if (!existsSync(ledgerPath)) {
    return { entries: [], gaps: [], available: false, reason: `no ${DO_NOT_REDISCOVER} at ${bridgePath}` };
  }

  let entries: LedgerEntry[] = [];
  try {
    const raw = readFileSync(ledgerPath, "utf-8");
    const blocks = raw.split(/^### /m).slice(1);
    entries = blocks.map((b) => {
      const header = b.split("\n")[0];
      const entryId = (header.match(/^Entry\s+([A-Z/]+)/) ?? [])[1] ?? header.slice(0, 12).trim();
      return {
        entryId,
        canonicalName: (field(b, "canonical_name") ?? "").replace(/\s*\(.*$/, "").trim(),
        status: parseStatus(field(b, "status")),
        doNotRetry: field(b, "do_not_retry"),
        reopenCondition: field(b, "reopen_condition"),
        failureReason: field(b, "failure_reason"),
      };
    }).filter((e) => e.canonicalName.length > 0);
  } catch (err) {
    return { entries: [], gaps: [], available: false, reason: `unreadable ledger: ${String(err)}` };
  }

  let gaps: OpenGap[] = [];
  if (existsSync(gapsPath)) {
    try {
      const raw = readFileSync(gapsPath, "utf-8");
      const blocks = raw.split(/^#+\s*(?=GAP-\d)/m).filter((b) => /^GAP-\d/.test(b));
      gaps = blocks.map((b) => ({
        id: (b.match(/^(GAP-\d+)/) ?? [])[1] ?? "GAP-?",
        title: (field(b, "title") ?? b.split("\n")[0]).slice(0, 200),
        status: field(b, "status") ?? "UNKNOWN",
        priority: (field(b, "priority") ?? "UNKNOWN").split(" ")[0],
      }));
    } catch {
      /* gaps are optional context; a missing file is not fatal */
    }
  }

  return { entries, gaps, available: true };
}

export type PriorKnowledgeVerdict =
  /**
   * The ledger could not be read, so no comparison happened at all.
   *
   * This case used to return NOVEL — the same verdict as "we checked every
   * entry and this matches none of them". A missing file thereby certified
   * originality, which is the one thing this module exists to stop: the
   * absence of a comparison reported as the result of one.
   */
  | "UNKNOWN"
  /** Matches a settled entry that offers no reopen path — repeating it is waste. */
  | "LIKELY_DUPLICATE"
  /**
   * Sits next to a settled entry that DOES name a reopen path. Deliberately
   * not auto-resolved: deciding whether a proposal repeats the failed design
   * or takes the reopen path is a judgement about mechanism identity, and a
   * bag-of-words comparison cannot make it. An early version of this module
   * tried, and filed a query-seeded PPR proposal as a duplicate of a
   * top-1-seeded failure — the exact confusion the ledger warns against —
   * partly because the proposal named the failed design in order to negate
   * it ("...not an inline prose instruction"). Surfacing both criteria and
   * asking for a deliberate call is honest; guessing is not.
   */
  | "NEAR_SETTLED_WITH_REOPEN_PATH"
  /** Matches nothing settled in the ledger. */
  | "NOVEL";

export interface PriorKnowledgeAssessment {
  verdict: PriorKnowledgeVerdict;
  entryId?: string;
  canonicalName?: string;
  status?: LedgerStatus;
  reopenCondition?: string | null;
  doNotRetry?: string | null;
  rationale: string;
}

/** Tokens shared between a proposal and a ledger entry's canonical name. */
function overlapScore(text: string, canonicalName: string): number {
  const norm = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const a = new Set(norm(text));
  const b = norm(canonicalName);
  if (b.length === 0) return 0;
  return b.filter((w) => a.has(w)).length / b.length;
}

/**
 * Places a proposed mechanism against what has already been tested.
 *
 * The distinction that matters, and the one a naive name-similarity check
 * gets wrong: a mechanism resembling a DROPPED entry is only a duplicate if
 * it repeats the *design* that failed. When it differs in the way the entry's
 * own `reopen_condition` names, it is the explicitly-suggested next
 * experiment — the opposite of a rediscovery.
 */
export function assessAgainstPriorKnowledge(
  mechanismText: string,
  prior: PriorKnowledge,
  minOverlap = 0.5,
): PriorKnowledgeAssessment {
  // "We could not look" and "we looked and found nothing" are different facts
  // and must not share a verdict.
  if (!prior.available) {
    return {
      verdict: "UNKNOWN",
      rationale:
        `no prior-knowledge ledger was available to compare against (${prior.reason ?? "reason not recorded"}), ` +
        `so this proposal has not been checked against anything. Its novelty is unknown, not established.`,
    };
  }
  if (prior.entries.length === 0) {
    return { verdict: "NOVEL", rationale: "the ledger was read and holds no entries to compare against" };
  }

  let best: { entry: LedgerEntry; score: number } | null = null;
  for (const entry of prior.entries) {
    const score = overlapScore(mechanismText, entry.canonicalName);
    if (score >= minOverlap && (!best || score > best.score)) best = { entry, score };
  }
  if (!best) {
    return { verdict: "NOVEL", rationale: "no ledger entry shares enough mechanism vocabulary" };
  }

  const { entry } = best;
  const settled: LedgerStatus[] = ["DROP", "FAILED", "FAILED_REPLICATION"];
  if (!settled.includes(entry.status)) {
    return {
      verdict: "NOVEL",
      entryId: entry.entryId,
      canonicalName: entry.canonicalName,
      status: entry.status,
      rationale: `resembles ${entry.entryId} (${entry.canonicalName}), whose status ${entry.status} does not close the question`,
    };
  }

  // It resembles something already settled. If the entry names a reopen path,
  // the proposal may be either the repeat or the alternative — and that call
  // needs the two criteria placed side by side, not a similarity score.
  if (entry.reopenCondition) {
    return {
      verdict: "NEAR_SETTLED_WITH_REOPEN_PATH",
      entryId: entry.entryId,
      canonicalName: entry.canonicalName,
      status: entry.status,
      reopenCondition: entry.reopenCondition,
      doNotRetry: entry.doNotRetry,
      rationale:
        `sits next to ${entry.entryId} (${entry.canonicalName}, ${entry.status}). ` +
        `That entry is settled ONLY for the design it names — do_not_retry: ${entry.doNotRetry ?? "(unspecified)"}. ` +
        `It explicitly names a reopen path: ${entry.reopenCondition}. ` +
        `Decide deliberately which of the two this proposal is; do not treat mere resemblance as duplication.`,
    };
  }

  return {
    verdict: "LIKELY_DUPLICATE",
    entryId: entry.entryId,
    canonicalName: entry.canonicalName,
    status: entry.status,
    reopenCondition: null,
    rationale:
      `repeats ${entry.entryId} (${entry.canonicalName}), already ${entry.status}, and that entry names no reopen path` +
      (entry.doNotRetry ? `; do_not_retry: ${entry.doNotRetry}` : ""),
  };
}

/**
 * Donor-system and product names that appear inside ledger prose.
 *
 * Omitting the `source_system` field was not enough: the real ledger names
 * systems inside `do_not_retry` and `reopen_condition` too ("naiwny
 * (równoległy do Mem0's reconciliation) design", "patrz Entry M's HYDE"). One
 * of those is a system deliberately excluded from the held-out expectation
 * set precisely because it is already known — handing it to the generator
 * would give it a name to echo back and quietly inflate recall.
 *
 * The brief exists to carry *mechanism-level* knowledge. Canonical names
 * (HYDE_QUERY_REFORMULATION, SECOND_HOP_ASSOCIATIVE_EXPANSION) already say
 * what was tested; the product that donated it adds nothing a researcher
 * needs and everything a measurement does not.
 */
const DONOR_SYSTEM_NAMES = [
  "mem0", "a-mem", "amem", "hipporag", "secom", "graphiti", "zep", "hindsight",
  "gravity", "tiermem", "fluxmem", "letta", "memgpt", "hyde", "langgraph",
  "raptor", "graphrag", "lightrag", "memorybank",
];

function redactSystemNames(text: string): string {
  let out = text;
  for (const name of DONOR_SYSTEM_NAMES) {
    out = out.replace(new RegExp(`\\b${name.replace(/[-]/g, "[-]?")}\\b('s)?`, "gi"), "[a donor system]");
  }
  return out;
}

/**
 * Prompt block for the generator: what is already settled and what is open.
 * Names of systems and repositories are deliberately absent — see the module
 * comment and DONOR_SYSTEM_NAMES. Only canonical mechanism names, statuses
 * and reopen paths.
 */
export function renderPriorKnowledgeBrief(prior: PriorKnowledge, maxEntries = 12): string {
  // An unreadable ledger used to return "", making the generator prompt
  // byte-identical to one produced where nothing has ever been settled — no
  // marker, no trace, nothing for the run's own report to inherit. The
  // generator then proposed against a blank slate and no one could tell
  // afterwards whether the slate was blank or merely unread.
  //
  // `prior.reason` is deliberately NOT interpolated here: it carries the
  // bridge filesystem path, and this string goes into a model prompt. The
  // reason stays on the returned object for logs.
  if (!prior.available) {
    return [
      "PRIOR KNOWLEDGE UNAVAILABLE — the tester's settled-work ledger could not be read on this run.",
      "Nothing below has been checked against what is already settled or already refuted. Do not read the",
      "absence of a warning here as evidence that a mechanism is untested; it is evidence of nothing.",
    ].join("\n");
  }
  const lines: string[] = [];
  const settled = prior.entries.filter((e) => ["DROP", "FAILED", "FAILED_REPLICATION"].includes(e.status));
  if (settled.length > 0) {
    lines.push("ALREADY TESTED AND SETTLED — do not propose these designs again as-is:");
    for (const e of settled.slice(0, maxEntries)) {
      lines.push(`- ${e.canonicalName} [${e.status}]${e.doNotRetry ? ` — do not retry: ${e.doNotRetry}` : ""}`);
      if (e.reopenCondition) lines.push(`    REOPEN PATH (this variant is NOT excluded): ${e.reopenCondition}`);
    }
  }
  const open = prior.gaps.filter((g) => /OPEN/i.test(g.status));
  if (open.length > 0) {
    lines.push("", "OPEN QUESTIONS the tester considers worth answering:");
    for (const g of open.slice(0, maxEntries)) lines.push(`- ${g.id} [${g.priority}]: ${g.title}`);
  }
  // Same distinction one level down: a ledger that was read and genuinely
  // holds nothing must not render as the empty string either, or it becomes
  // indistinguishable from the unavailable case above.
  if (lines.length === 0) {
    return "PRIOR KNOWLEDGE: the tester's ledger was read and currently records nothing settled and no open gaps.";
  }
  return redactSystemNames(lines.join("\n"));
}
