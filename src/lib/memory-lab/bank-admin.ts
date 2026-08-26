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

/** GET /v1/default/banks — never mutates anything, $0. */
export async function listBanks(): Promise<BankSummary[]> {
  const res = await fetch(`${baseUrl()}${API_PREFIX}/banks`);
  if (!res.ok) throw new Error(`listBanks failed: HTTP ${res.status}`);
  const body = (await res.json()) as { banks?: BankSummary[] };
  return body.banks ?? [];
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
export async function bankHasDedupHash(bankId: string, dedupHash: string): Promise<boolean> {
  const res = await fetch(
    `${baseUrl()}${API_PREFIX}/banks/${encodeURIComponent(bankId)}/memories/list?tags=${encodeURIComponent(`dedup:${dedupHash}`)}&tags_match=all&limit=1`,
  );
  if (!res.ok) return false; // fail closed for a coverage check — an unreachable bank should read as "not covered," not silently pass
  const body = (await res.json()) as { items?: unknown[] };
  return (body.items?.length ?? 0) > 0;
}

export interface BankCoverageResult {
  bankId: string;
  checked: number;
  present: string[];
  missing: string[];
}

/** Checks a list of dedupHashes against one bank's real index, one dedup-tag lookup at a time. $0 — see bankHasDedupHash(). */
export async function checkBankCoverage(bankId: string, dedupHashes: string[]): Promise<BankCoverageResult> {
  const present: string[] = [];
  const missing: string[] = [];
  for (const hash of dedupHashes) {
    if (await bankHasDedupHash(bankId, hash)) present.push(hash);
    else missing.push(hash);
  }
  return { bankId, checked: dedupHashes.length, present, missing };
}
