import type { SourceType } from "@prisma/client";

export interface NormalizedDocument {
  sourceType: SourceType;
  title: string;
  authors?: string[];
  abstract?: string;
  url?: string;
  doi?: string;
  pmid?: string;
  year?: number;
  raw: Record<string, unknown>;
}

export interface SourceSearchInput {
  query: string;
  limit?: number;
  yearFrom?: number;
  yearTo?: number;
}

export interface SourceSearchResult {
  documents: NormalizedDocument[];
  failures: { source: string; message: string }[];
  totalFound?: number;
  /**
   * Identifiers the provider answered about definitively in the negative — it
   * was asked, it replied, and it holds nothing.
   *
   * Not a failure: literature.ts marks a provider failed (and reschedules it)
   * on any entry in `failures`, so an AlphaFold 404 for a protein with no
   * predicted structure used to take the whole provider down. Not silence
   * either — dropping it would make "no entry exists" and "never asked"
   * indistinguishable, which is the defect this codebase keeps finding.
   */
  notFound?: string[];
}

export interface SourceHealth {
  ok: boolean;
  message: string;
  latencyMs?: number;
}
