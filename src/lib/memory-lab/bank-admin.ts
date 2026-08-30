/**
 * Hindsight bank lifecycle admin (create/list/delete) — the primitive the
 * rebuild/portability test (contract §26) and isolation tests build on.
 *
 * Deliberately separate from HindsightResearchMemoryProvider: these are
 * container-admin operations (PUT/DELETE /v1/default/banks/{bank_id}, GET
 * /v1/default/banks), not retain/recall traffic, and — confirmed against
 * the live container's own OpenAPI schema — none of them invoke Hindsight's
 * internal LLM. Bank create/delete/list are genuinely $0; only retain()
 * (fact extraction) and reflect() cost anything. See
 * docs/memory-lab/ARCHITECTURE.md §Isolation.
 */
import { getHindsightBaseUrl } from "./config";

const API_PREFIX = "/v1/default";

export interface BankSummary {
  bank_id: string;
  name: string;
  fact_count?: number;
  created_at?: string;
  updated_at?: string;
}

function baseUrl(): string {
  return getHindsightBaseUrl().replace(/\/$/, "");
}

/**
 * GET /v1/default/banks — never mutates anything, $0.
 *
 * `body.banks ?? []` used to stand here. That turned "the response has no
 * `banks` key at all" — an API shape change, a proxy error page, an auth
 * redirect returning JSON — into "this container hosts zero banks", which
 * every caller then reads as a fact about the world: bankExists() returns
 * false for a bank that exists, and the coverage script reports both
 * fact_counts as null with no error. An unrecognised response shape is an
 * unanswered question, not an empty answer.
 */
export async function listBanks(): Promise<BankSummary[]> {
  const res = await fetch(`${baseUrl()}${API_PREFIX}/banks`);
  if (!res.ok) throw new Error(`listBanks failed: HTTP ${res.status}`);
  const body = (await res.json()) as { banks?: unknown };
  if (!Array.isArray(body?.banks)) {
    throw new Error(
      `listBanks: response had no "banks" array (got ${body === null || body === undefined ? String(body) : typeof body?.banks}) — refusing to report an unreadable response as an empty bank list`,
    );
  }
  return body.banks as BankSummary[];
}

export async function bankExists(bankId: string): Promise<boolean> {
  const banks = await listBanks();
  return banks.some((b) => b.bank_id === bankId);
}

/**
 * PUT /v1/default/banks/{bank_id} — creates the bank if absent, otherwise
 * updates it (idempotent). No LLM call. `name` is display-only per the
 * live OpenAPI schema ("Deprecated: display label only, not advertised").
 */
export async function createOrUpdateBank(bankId: string, name?: string): Promise<void> {
  const res = await fetch(`${baseUrl()}${API_PREFIX}/banks/${encodeURIComponent(bankId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name ?? bankId }),
  });
  if (!res.ok) throw new Error(`createOrUpdateBank(${bankId}) failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
}

/**
 * DELETE /v1/default/banks/{bank_id} — "Delete an entire memory bank
 * including all memories, entities, documents, and the bank profile
 * itself. This is a destructive operation that cannot be undone." (live
 * OpenAPI description). Scoped to exactly one bank_id — deleting
 * "researchos_memlab_b0" cannot touch "researchos" (Memory A) or any other
 * bank; confirmed by this file never accepting more than one bankId per
 * call and by tests/memory-lab-isolation.test.ts.
 */
export async function deleteBank(bankId: string): Promise<void> {
  const res = await fetch(`${baseUrl()}${API_PREFIX}/banks/${encodeURIComponent(bankId)}`, { method: "DELETE" });
  // 404 is fine here (idempotent destroy — nothing to delete).
  if (!res.ok && res.status !== 404) {
    throw new Error(`deleteBank(${bankId}) failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

/**
 * GET .../memories/list?tags=dedup:<hash>&tags_match=all — the same
 * dedup-tag lookup HindsightResearchMemoryProvider's own (private)
 * findByDedupTag() uses internally, exposed here for coverage
 * verification: "did this specific canonical record actually make it into
 * this bank's real index," not just its canonical-metadata mirror. A
 * plain tag-filtered list lookup — $0, no LLM involved (unlike recall(),
 * which reranks).
 */
export type BankProbeResult = "PRESENT" | "ABSENT" | "UNKNOWN";

/**
 * Three-valued probe. Only an HTTP 200 carrying a real `items` array can
 * answer PRESENT/ABSENT; a transport failure, a non-200, or an
 * unrecognised body shape is UNKNOWN — the bank was not asked, so nothing
 * about the record was established either way.
 */
export async function probeBankForDedupHash(bankId: string, dedupHash: string): Promise<BankProbeResult> {
  let res: Response;
  try {
    res = await fetch(
      `${baseUrl()}${API_PREFIX}/banks/${encodeURIComponent(bankId)}/memories/list?tags=${encodeURIComponent(`dedup:${dedupHash}`)}&tags_match=all&limit=1`,
    );
  } catch {
    return "UNKNOWN";
  }
  if (!res.ok) return "UNKNOWN";
  let body: { items?: unknown };
  try {
    body = (await res.json()) as { items?: unknown };
  } catch {
    return "UNKNOWN";
  }
  if (!Array.isArray(body?.items)) return "UNKNOWN";
  return body.items.length > 0 ? "PRESENT" : "ABSENT";
}

/**
 * Boolean convenience wrapper kept for callers that only need "is it
 * definitely there". UNKNOWN reads as false here — fail closed — but a
 * caller that will act on the answer (re-seeding a bank costs real money)
 * should use probeBankForDedupHash() or checkBankCoverage()'s `unknown`
 * bucket instead, so "we could not ask" is not spent as "it is missing".
 */
export async function bankHasDedupHash(bankId: string, dedupHash: string): Promise<boolean> {
  return (await probeBankForDedupHash(bankId, dedupHash)) === "PRESENT";
}

export type BankCoverageVerdict =
  /** Every requested hash was confirmed present by a real 200 response. */
  | "COVERAGE_COMPLETE"
  /** Every hash was answered, and at least one is genuinely absent from the bank. */
  | "COVERAGE_INCOMPLETE"
  /** At least one hash could not be answered at all — the bank was unreachable or answered in an unrecognised shape. */
  | "COVERAGE_UNKNOWN"
  /** Nothing was asked. Not a pass. */
  | "NOTHING_CHECKED";

export interface BankCoverageResult {
  bankId: string;
  checked: number;
  present: string[];
  missing: string[];
  /** Hashes the bank could not be asked about. Never counted as present OR missing. */
  unknown: string[];
  verdict: BankCoverageVerdict;
}

/**
 * Checks a list of dedupHashes against one bank's real index, one dedup-tag
 * lookup at a time. $0 — see probeBankForDedupHash().
 *
 * `verdict` exists because `missing.length === 0` is not a coverage pass.
 * It is also true when the caller passed an empty hash list — a mistyped
 * snapshot id, an empty snapshot table, a filter that matched nothing — and
 * both consumers of this function then printed a PASS and wrote it into the
 * MemoryLabExperiment ledger for a bank that had never been checked at all.
 * That is the same shape as the audit script in docs/postmortems that
 * printed "All checks passed" for a run with no report, no tasks and no
 * sources: every check was a falsifier, none was a precondition.
 */
export async function checkBankCoverage(bankId: string, dedupHashes: string[]): Promise<BankCoverageResult> {
  const present: string[] = [];
  const missing: string[] = [];
  const unknown: string[] = [];
  for (const hash of dedupHashes) {
    const probe = await probeBankForDedupHash(bankId, hash);
    if (probe === "PRESENT") present.push(hash);
    else if (probe === "ABSENT") missing.push(hash);
    else unknown.push(hash);
  }

  const verdict: BankCoverageVerdict =
    dedupHashes.length === 0
      ? "NOTHING_CHECKED"
      : unknown.length > 0
        ? "COVERAGE_UNKNOWN"
        : missing.length > 0
          ? "COVERAGE_INCOMPLETE"
          : "COVERAGE_COMPLETE";

  return { bankId, checked: dedupHashes.length, present, missing, unknown, verdict };
}
