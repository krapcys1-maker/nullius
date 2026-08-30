import { fetchWithRetry, httpErrorStatus } from "./http";
import type { NormalizedDocument, SourceHealth, SourceSearchInput, SourceSearchResult } from "./types";

/**
 * AlphaFold DB entries by UniProt accession.
 * Docs: https://alphafold.ebi.ac.uk/api/docs
 *
 * For broader queries (e.g. "TP53"), we first need a UniProt accession. This
 * module exposes a lookup-by-accession path and a convenience search that
 * accepts a comma-separated list of accessions in the query string.
 */
const BASE = "https://alphafold.ebi.ac.uk/api/prediction";

export async function alphafoldSearch(input: SourceSearchInput): Promise<SourceSearchResult> {
  const failures: SourceSearchResult["failures"] = [];
  const documents: NormalizedDocument[] = [];
  const accessions = input.query
    .split(/[\s,]+/)
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^[A-Z][0-9][A-Z0-9]{3}[0-9]$|^[A-NR-Z][0-9]([A-Z][A-Z0-9]{2}[0-9]){1,2}$/.test(s) || /^[A-Z0-9]{6,10}$/.test(s));
  if (accessions.length === 0) {
    // No network call was made at all. Returning a clean empty success here
    // made the run record "AlphaFold: searched, 0 results" for a query this
    // provider is structurally unable to search — AlphaFold DB is addressable
    // only by UniProt accession, and a plan query is natural language. The
    // provider then counted as covered, so nothing ever went looking for the
    // accession that would have made it searchable.
    failures.push({
      source: "alphafold.query",
      message:
        `no UniProt accession found in the query, and AlphaFold DB can only be looked up by accession — ` +
        `this query was never searched, which is not the same as finding nothing. ` +
        `Query: "${input.query.slice(0, 120)}"`,
    });
    return { documents, failures };
  }
  const maxAccessions = Math.min(input.limit ?? 5, 10);
  const looked = accessions.slice(0, maxAccessions);
  if (looked.length < accessions.length) {
    // The cut is silent otherwise: the caller asked about N proteins, got
    // answers about the first 5, and had no way to tell the difference between
    // "the rest have no AlphaFold entry" and "the rest were never requested".
    failures.push({
      source: "alphafold.truncated",
      message:
        `query named ${accessions.length} accessions; only the first ${looked.length} were looked up ` +
        `(limit ${maxAccessions}). Not looked up: ${accessions.slice(maxAccessions).join(", ")}`,
    });
  }
  /**
   * Accessions AlphaFold answered about with a 404: it holds no predicted
   * structure for them. Kept separate from `failures` on purpose — see below.
   */
  const notFound: string[] = [];
  for (const acc of looked) {
    try {
      const res = await fetchWithRetry(`${BASE}/${acc}`, { method: "GET" }, { acceptHeader: "application/json" });
      // No `if (!res.ok)` branch: expectOk defaults to true, so any non-2xx has
      // already thrown and is classified in the catch below. The branch had
      // been unreachable since that default landed.
      const json = (await res.json()) as any;
      const entry = Array.isArray(json) ? json[0] : json;
      if (!entry) continue;
      const organismScientificName = entry.organismScientificName as string | undefined;
      const proteinName = (entry.uniprotDescription || entry.uniprotId || acc) as string;
      documents.push({
        sourceType: "alphafold",
        title: `AlphaFold prediction: ${proteinName} (${acc})`,
        abstract:
          [
            organismScientificName ? `Organism: ${organismScientificName}.` : "",
            entry.modelCreatedDate ? `Created: ${entry.modelCreatedDate}.` : "",
            entry.uniprotSequence ? `Length: ${String(entry.uniprotSequence).length} aa.` : "",
          ]
            .filter(Boolean)
            .join(" ") || undefined,
        url: `https://alphafold.ebi.ac.uk/entry/${acc}`,
        raw: entry,
      });
    } catch (err) {
      // A 404 for a well-formed accession is a definitive answer — AlphaFold
      // has no predicted structure for that protein — not a provider failure.
      //
      // expectOk now throws on every non-2xx, so this arrived in `failures`,
      // and literature.ts marks a provider failed (and reschedules it) if it
      // produces even one failure entry. One protein without a model therefore
      // took the whole AlphaFold provider down for the run and had it retried
      // — the same conflation of "we could not look" with "we looked and there
      // is nothing" that the no-accession branch above exists to prevent,
      // running the other way.
      if (httpErrorStatus(err) === 404) {
        notFound.push(acc);
        continue;
      }
      failures.push({
        source: `alphafold.${acc}`,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { documents, failures, ...(notFound.length > 0 ? { notFound } : {}) };
}

export async function alphafoldHealth(): Promise<SourceHealth> {
  const t0 = Date.now();
  try {
    const res = await fetchWithRetry(
      `${BASE}/P04637`,
      { method: "GET" },
      { acceptHeader: "application/json", expectOk: false },
    );
    return { ok: res.ok, message: res.ok ? "ok" : `HTTP ${res.status}`, latencyMs: Date.now() - t0 };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - t0 };
  }
}
